use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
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
}

#[derive(Default)]
struct SidecarInner {
    child: Option<Child>,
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
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .port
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

        let mut cmd = Command::new(&paths.node_exe);
        cmd.arg(&paths.server_script)
            .env("WHITEBOARD_HOST", "127.0.0.1")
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
                        format!("[desktop] warning: {assign_err} (fallback to explicit exit cleanup)"),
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

        guard.child = Some(child);
        #[cfg(windows)]
        {
            guard.job = job;
        }
        guard.port = Some(port);
        guard.recent_logs = recent_logs;

        Ok((port, paths))
    }

    /// Polls `GET /api/health` on `127.0.0.1:<port>` until HTTP 200 OK (up to 15 seconds).
    pub fn wait_until_healthy(&self, port: u16) -> Result<(), String> {
        let deadline = Instant::now() + HEALTH_STARTUP_TIMEOUT;
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();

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

            if probe_health(addr, port) {
                return Ok(());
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

        if let Some(mut child) = guard.child.take() {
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
        let child = guard.child.as_mut()?;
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

fn probe_health(addr: SocketAddr, port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };

    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));

    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut buf = [0u8; 512];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    if n == 0 {
        return false;
    }

    let response = String::from_utf8_lossy(&buf[..n]);
    response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200")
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
    let db_path = resolve_db_path(&exe_dir);

    Ok(ResolvedPaths {
        exe_dir,
        node_exe,
        server_script,
        web_dist_dir,
        db_path,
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

fn resolve_db_path(exe_dir: &Path) -> PathBuf {
    if let Ok(raw) = std::env::var("WHITEBOARD_DB_PATH") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            if !local_app_data.is_empty() {
                return PathBuf::from(local_app_data)
                    .join("Whiteboard")
                    .join("whiteboard.sqlite");
            }
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile)
                    .join("AppData")
                    .join("Local")
                    .join("Whiteboard")
                    .join("whiteboard.sqlite");
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg)
                    .join("Whiteboard")
                    .join("whiteboard.sqlite");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home)
                    .join(".local")
                    .join("share")
                    .join("Whiteboard")
                    .join("whiteboard.sqlite");
            }
        }
    }

    exe_dir.join("data").join("whiteboard.sqlite")
}

fn ensure_db_parent_dir(db_path: &Path) -> Result<(), String> {
    if db_path.as_os_str() == ":memory:" {
        return Ok(());
    }
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| {
                format!(
                    "无法创建本地数据库目录 ({}): {}",
                    parent.display(),
                    err
                )
            })?;
        }
    }
    Ok(())
}
