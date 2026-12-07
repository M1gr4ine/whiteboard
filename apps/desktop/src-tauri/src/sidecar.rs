use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 4318;
const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(50);
const HEALTH_STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_LOG_LINES: usize = 48;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
struct JobObjectGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for JobObjectGuard {}
#[cfg(windows)]
unsafe impl Sync for JobObjectGuard {}

#[cfg(windows)]
impl JobObjectGuard {
    fn create_kill_on_close() -> Result<Self, String> {
        use std::mem::{size_of, zeroed};
        use std::ptr::null;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        unsafe {
            let handle = CreateJobObjectW(null(), null());
            if handle.is_null() {
                return Err("CreateJobObjectW failed".to_string());
            }

            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(handle);
                return Err("SetInformationJobObject(KILL_ON_JOB_CLOSE) failed".to_string());
            }

            Ok(Self { handle })
        }
    }

    fn assign_child(&self, child: &Child) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

        let proc_handle = child.as_raw_handle() as HANDLE;
        let ok = unsafe { AssignProcessToJobObject(self.handle, proc_handle) };
        if ok == 0 {
            return Err("AssignProcessToJobObject failed".to_string());
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for JobObjectGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedPaths {
    pub exe_dir: PathBuf,
    pub node_exe: PathBuf,
    pub server_script: PathBuf,
    pub web_dist_dir: PathBuf,
    pub db_path: PathBuf,
    plugins_dir: PathBuf,
    release_layout: bool,
}

// The helper owns the cross-process startup lease. EOF releases it even if spawning fails.
struct StartupProbe(Child);

enum StartPlan {
    Attached(u16),
    Spawn(StartupProbe),
}

impl Drop for StartupProbe {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}

#[derive(Default)]
struct SidecarInner {
    owned_child: Option<Child>,
    startup_probe: Option<StartupProbe>,
    #[cfg(windows)]
    job: Option<JobObjectGuard>,
    port: Option<u16>,
    recent_logs: Arc<Mutex<VecDeque<String>>>,
}

pub struct SidecarManager {
    shutting_down: AtomicBool,
    inner: Mutex<SidecarInner>,
}

impl SidecarManager {
    pub fn new() -> Self {
        Self {
            shutting_down: AtomicBool::new(false),
            inner: Mutex::new(SidecarInner::default()),
        }
    }

    pub fn port(&self) -> Option<u16> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).port
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    /// Starts the embedded Node.js Whiteboard server and returns the bound loopback port.
    pub fn start(&self) -> Result<(u16, ResolvedPaths), String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("应用正在退出，已取消启动本地服务。".to_string());
        }

        let paths = resolve_paths()?;
        ensure_db_parent_dir(&paths.db_path)?;

        let port = pick_loopback_port()?;
        let probe = match prepare_start(&paths, port)? {
            StartPlan::Spawn(probe) => probe,
            StartPlan::Attached(existing) => {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if self.is_shutting_down() {
                    return Err("应用正在退出。".to_string());
                }
                guard.port = Some(existing);
                return Ok((existing, paths));
            }
        };

        let mut cmd = Command::new(&paths.node_exe);
        cmd.arg(&paths.server_script)
            .env("WHITEBOARD_HOST", "127.0.0.1")
            .env("WHITEBOARD_STARTED_BY", "desktop")
            .env("WHITEBOARD_APP_DATA_DIR", app_data_dir()?)
            .env("WHITEBOARD_PORT", port.to_string())
            .env("WHITEBOARD_DB_PATH", &paths.db_path)
            .env("WHITEBOARD_WEB_DIST", &paths.web_dist_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(work_dir) = paths.server_script.parent() {
            cmd.current_dir(work_dir);
        } else {
            cmd.current_dir(&paths.exe_dir);
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|err| {
            format!(
                "无法启动内置 Node.js 服务进程 ({}): {}\n脚本路径: {}",
                paths.node_exe.display(),
                err,
                paths.server_script.display()
            )
        })?;

        let recent_logs = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES)));
        if let Some(stdout) = child.stdout.take() {
            spawn_log_drainer(stdout, recent_logs.clone(), "stdout");
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_drainer(stderr, recent_logs.clone(), "stderr");
        }

        #[cfg(windows)]
        let job = match JobObjectGuard::create_kill_on_close() {
            Ok(guard) => {
                if let Err(assign_err) = guard.assign_child(&child) {
                    push_log_line(
                        &recent_logs,
                        format!(
                            "[desktop] warning: {assign_err} (fallback to explicit exit cleanup)"
                        ),
                    );
                }
                Some(guard)
            }
            Err(job_err) => {
                push_log_line(
                    &recent_logs,
                    format!("[desktop] warning: {job_err} (fallback to explicit exit cleanup)"),
                );
                None
            }
        };

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if self.shutting_down.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("应用已关闭。".to_string());
        }

        guard.owned_child = Some(child);
        guard.startup_probe = Some(probe);
        #[cfg(windows)]
        {
            guard.job = job;
        }
        guard.port = Some(port);
        guard.recent_logs = recent_logs;

        Ok((port, paths))
    }

    /// Wait for publication and a DB-matched health check; attached servers already passed both.
    pub fn wait_until_healthy(&self, port: u16) -> Result<(), String> {
        let deadline = Instant::now() + HEALTH_STARTUP_TIMEOUT;
        let probe = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .startup_probe
            .take();
        let Some(mut probe) = probe else {
            return Ok(());
        };

        while Instant::now() < deadline {
            if self.shutting_down.load(Ordering::SeqCst) {
                return Err("应用正在退出。".to_string());
            }

            if let Some(exit_summary) = self.check_child_exited() {
                let logs = self.recent_logs_snapshot();
                return Err(format_startup_error(
                    &format!("内置服务进程在就绪前意外退出 ({exit_summary})。"),
                    &logs,
                ));
            }

            if let Some(status) = probe.0.try_wait().map_err(|e| e.to_string())? {
                if status.success() {
                    return Ok(());
                }
                return Err(format_startup_error(
                    "本地实例未通过目标数据库健康检查。",
                    &self.recent_logs_snapshot(),
                ));
            }

            thread::sleep(HEALTH_POLL_INTERVAL);
        }

        let logs = self.recent_logs_snapshot();
        Err(format_startup_error(
            &format!(
                "等待本地服务 127.0.0.1:{port}/api/health 就绪超时 ({} 秒)。",
                HEALTH_STARTUP_TIMEOUT.as_secs()
            ),
            &logs,
        ))
    }

    /// Explicitly terminates the embedded Node.js child and drops the Windows Job Object.
    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());

        drop(guard.startup_probe.take());
        if let Some(mut child) = guard.owned_child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }

        #[cfg(windows)]
        {
            // Dropping the Job Object handle closes it and enforces KILL_ON_JOB_CLOSE
            // for any descendant processes spawned under the job.
            guard.job = None;
        }
    }

    fn check_child_exited(&self) -> Option<String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let child = guard.owned_child.as_mut()?;
        match child.try_wait() {
            Ok(Some(status)) => Some(status.to_string()),
            Ok(None) => None,
            Err(err) => Some(format!("try_wait error: {err}")),
        }
    }

    fn recent_logs_snapshot(&self) -> String {
        let logs_arc = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.recent_logs.clone()
        };
        let lines = logs_arc.lock().unwrap_or_else(|e| e.into_inner());
        lines.iter().cloned().collect::<Vec<_>>().join("\n")
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn spawn_log_drainer<R: Read + Send + 'static>(
    stream: R,
    ring: Arc<Mutex<VecDeque<String>>>,
    label: &'static str,
) {
    thread::spawn(move || {
        let reader = BufReader::new(stream);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                push_log_line(&ring, format!("[{label}] {trimmed}"));
            }
        }
    });
}

fn push_log_line(ring: &Arc<Mutex<VecDeque<String>>>, line: String) {
    let mut guard = ring.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= MAX_LOG_LINES {
        guard.pop_front();
    }
    guard.push_back(line);
}

fn format_startup_error(headline: &str, logs: &str) -> String {
    if logs.trim().is_empty() {
        headline.to_string()
    } else {
        format!("{headline}\n\n最近服务日志:\n{logs}")
    }
}

fn prepare_start(paths: &ResolvedPaths, port: u16) -> Result<StartPlan, String> {
    let script = paths
        .plugins_dir
        .join("shared")
        .join("desktop-discovery.mjs");
    let mut cmd = Command::new(&paths.node_exe);
    cmd.arg(&script)
        .arg(if paths.release_layout {
            "release"
        } else {
            "dev"
        })
        .arg(&paths.server_script)
        .arg(&paths.web_dist_dir)
        .arg(&paths.plugins_dir)
        .arg(std::env::current_exe().map_err(|e| e.to_string())?)
        .arg(env!("CARGO_PKG_VERSION"))
        .arg(port.to_string())
        .env("WHITEBOARD_DB_PATH", &paths.db_path)
        .env("WHITEBOARD_APP_DATA_DIR", app_data_dir()?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut probe = StartupProbe(
        cmd.spawn()
            .map_err(|e| format!("无法运行实例检查 {}: {e}", script.display()))?,
    );
    let mut answer = String::new();
    BufReader::new(probe.0.stdout.take().unwrap())
        .read_line(&mut answer)
        .map_err(|e| e.to_string())?;
    match answer.trim().parse::<u16>() {
        Ok(0) => Ok(StartPlan::Spawn(probe)),
        Ok(port) => Ok(StartPlan::Attached(port)),
        Err(_) => {
            drop(probe.0.stdin.take());
            let mut reason = String::new();
            probe
                .0
                .stderr
                .take()
                .unwrap()
                .read_to_string(&mut reason)
                .map_err(|e| e.to_string())?;
            Err(format!("Whiteboard 实例检查失败：{reason}"))
        }
    }
}

fn pick_loopback_port() -> Result<u16, String> {
    let preferred = std::env::var("WHITEBOARD_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_PORT);

    if let Ok(listener) = TcpListener::bind(("127.0.0.1", preferred)) {
        drop(listener);
        return Ok(preferred);
    }

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|err| format!("无法在 127.0.0.1 分配可用本地端口: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("读取本地监听端口失败: {err}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn resolve_paths() -> Result<ResolvedPaths, String> {
    let exe_path = std::env::current_exe()
        .map_err(|err| format!("无法确定 Whiteboard.exe 所在路径: {err}"))?;
    let exe_dir = exe_path
        .parent()
        .ok_or_else(|| "无法确定 Whiteboard.exe 所在目录".to_string())?
        .to_path_buf();

    let repo_root = find_repo_root(&exe_dir).or_else(|| {
        std::env::current_dir()
            .ok()
            .and_then(|cwd| find_repo_root(&cwd))
    });

    let server_script = resolve_server_script(&exe_dir, repo_root.as_deref())?;
    let web_dist_dir = resolve_web_dist_dir(&exe_dir, repo_root.as_deref());
    let node_exe = resolve_node_exe(&exe_dir, repo_root.as_deref())?;
    let db_path = match std::env::var_os("WHITEBOARD_DB_PATH").filter(|p| !p.is_empty()) {
        Some(configured) => std::path::absolute(configured).map_err(|e| e.to_string())?,
        None => app_data_dir()?.join("whiteboard.sqlite"),
    };
    let bundled = exe_dir.join("resources").join("plugins");
    let release_layout = bundled.is_dir();
    let plugins_dir = if release_layout {
        bundled
    } else {
        repo_root
            .ok_or("未找到 Whiteboard 插件资源，请检查 resources/plugins 目录。")?
            .join("packages/plugins")
    };

    Ok(ResolvedPaths {
        exe_dir,
        node_exe,
        server_script,
        web_dist_dir,
        db_path,
        plugins_dir,
        release_layout,
    })
}

fn find_repo_root(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    for _ in 0..10 {
        let dir = cur?;
        if dir.join("pnpm-workspace.yaml").is_file() {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

fn resolve_server_script(exe_dir: &Path, repo_root: Option<&Path>) -> Result<PathBuf, String> {
    let mut candidates = vec![exe_dir
        .join("resources")
        .join("server")
        .join("whiteboard-server.mjs")];

    if let Some(root) = repo_root {
        candidates.push(
            root.join("apps")
                .join("desktop")
                .join("src-tauri")
                .join("resources")
                .join("server")
                .join("whiteboard-server.mjs"),
        );
        candidates.push(
            root.join("packages")
                .join("server")
                .join("dist")
                .join("index.js"),
        );
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    let tried = candidates
        .iter()
        .map(|p| format!("  - {}", p.display()))
        .collect::<Vec<_>>()
        .join("\n");
    Err(format!(
        "未找到内置后端服务文件 whiteboard-server.mjs。\n已检查路径:\n{tried}\n\n请确认完整复制了 Whiteboard.exe 同级的 resources/ 目录，或先运行 pnpm.cmd run build:exe。"
    ))
}

fn resolve_web_dist_dir(exe_dir: &Path, repo_root: Option<&Path>) -> PathBuf {
    let mut candidates = vec![exe_dir.join("resources").join("web")];

    if let Some(root) = repo_root {
        candidates.push(
            root.join("apps")
                .join("desktop")
                .join("src-tauri")
                .join("resources")
                .join("web"),
        );
        candidates.push(root.join("packages").join("web").join("dist"));
    }

    for candidate in &candidates {
        if candidate.join("index.html").is_file() {
            return candidate.clone();
        }
    }

    candidates
        .into_iter()
        .next()
        .unwrap_or_else(|| exe_dir.join("resources").join("web"))
}

fn resolve_node_exe(exe_dir: &Path, repo_root: Option<&Path>) -> Result<PathBuf, String> {
    #[cfg(windows)]
    let bin_name = "node.exe";
    #[cfg(not(windows))]
    let bin_name = "node";

    let mut candidates = vec![exe_dir.join("resources").join("runtime").join(bin_name)];

    if let Some(root) = repo_root {
        candidates.push(
            root.join("apps")
                .join("desktop")
                .join("src-tauri")
                .join("resources")
                .join("runtime")
                .join(bin_name),
        );
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    #[cfg(windows)]
    {
        let known_windows_candidates = [
            PathBuf::from(r"F:\DevTools\nodejs\node-v24.21.0-win-x64\node.exe"),
            PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
        ];
        for candidate in known_windows_candidates {
            if candidate.is_file() {
                return Ok(candidate);
            }
        }

        if let Ok(entries) = fs::read_dir(r"F:\DevTools\nodejs") {
            for entry in entries.flatten() {
                let candidate = entry.path().join("node.exe");
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
    }

    Err(format!(
        "未找到可用的 Node.js v24 运行时 ({bin_name})。\n请确认 resources/runtime/{bin_name} 存在，或将 Node.js 24 加入系统 PATH。"
    ))
}

fn app_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os("WHITEBOARD_APP_DATA_DIR").filter(|p| !p.is_empty()) {
        return std::path::absolute(dir).map_err(|e| e.to_string());
    }
    #[cfg(windows)]
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("AppData/Local"))
        });
    #[cfg(not(windows))]
    let base = std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/share"));
    Ok(base.ok_or("无法定位用户数据目录。")?.join("Whiteboard"))
}

fn ensure_db_parent_dir(db_path: &Path) -> Result<(), String> {
    if db_path.as_os_str() == ":memory:" {
        return Ok(());
    }
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("无法创建本地数据库目录 ({}): {}", parent.display(), err))?;
        }
    }
    Ok(())
}
