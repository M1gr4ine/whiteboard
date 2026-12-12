use super::prefs::{ArchiveLocation, ArchiveOptions};
use super::{now_epoch_ms, DesktopPrefsState, SidecarManager, MAIN_WINDOW_LABEL};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tauri::{Manager, State, WebviewWindow};

const MAX_BYTES: usize = 8 * 1024 * 1024;

fn validate_plan(seq: u64, markdown: &str) -> Result<(), String> {
    if seq == 0 || markdown.is_empty() || markdown.len() > MAX_BYTES {
        return Err("方案内容为空或超出 8 MiB".into());
    }
    Ok(())
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

fn check_directory(dir: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
    if !meta.is_dir() || is_link(&meta) {
        return Err(format!("方案目录无效或包含链接：{}", dir.display()));
    }
    Ok(())
}

fn write_new(path: &Path, content: &str) -> std::io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    if let Err(error) = file.write_all(content.as_bytes()) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(())
}

fn write_plan(dir: &Path, seq: u64, markdown: &str) -> Result<PathBuf, String> {
    validate_plan(seq, markdown)?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    check_directory(dir)?;
    let path = dir.join(format!("Whiteboard-{seq}-{}.md", now_epoch_ms()));
    write_new(&path, markdown).map_err(|e| e.to_string())?;
    Ok(path)
}

fn require_main(window: &WebviewWindow, sidecar: &SidecarManager) -> Result<(), String> {
    let url = window.url().map_err(|e| e.to_string())?;
    let port = sidecar.port();
    if window.label() != MAIN_WINDOW_LABEL
        || url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || port.is_none()
        || url.port_or_known_default() != port
        || url.path() != "/"
        || url.query().is_some()
    {
        return Err("仅允许白板主窗口管理方案".into());
    }
    Ok(())
}

#[tauri::command]
pub fn export_plan(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
    seq: u64,
    markdown: String,
    open: bool,
) -> Result<String, String> {
    require_main(&window, &sidecar)?;
    let dir = window
        .app_handle()
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("Plans");
    let file = write_plan(&dir, seq, &markdown)?;
    let display = file.display().to_string();
    if open {
        #[cfg(windows)]
        {
            let root = std::env::var_os("SystemRoot")
                .ok_or_else(|| format!("已保存到 {display}，未找到系统编辑器"))?;
            let editor = Path::new(&root).join("System32").join("notepad.exe");
            std::process::Command::new(editor)
                .arg(&file)
                .spawn()
                .map_err(|e| format!("已保存到 {display}，打开编辑器失败 {e}"))?;
        }
        #[cfg(not(windows))]
        return Err(format!("已保存到 {display}，当前系统请手动打开"));
    }
    Ok(display)
}

#[derive(Serialize)]
pub struct ArchiveSettings {
    #[serde(flatten)]
    options: ArchiveOptions,
    directory: PathBuf,
}

fn settings(window: &WebviewWindow, options: ArchiveOptions) -> Result<ArchiveSettings, String> {
    if !options.valid() {
        return Err("不支持的归档保留时间".into());
    }
    // Only native, single-level destinations are writable. Neither location
    // overlaps the directory used for user-initiated exports.
    let paths = window.app_handle().path();
    let directory = match options.location {
        ArchiveLocation::App => paths.app_local_data_dir().map(|p| p.join("AutoPlans")),
        ArchiveLocation::Documents => paths.document_dir().map(|p| p.join("Whiteboard-AutoPlans")),
    }
    .map_err(|e| e.to_string())?;
    Ok(ArchiveSettings { options, directory })
}

fn prepare_archive(dir: &Path) -> Result<(), String> {
    let parent = dir.parent().ok_or("归档目录无效")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    check_directory(parent)?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    check_directory(dir)
}

// Content-addressed names make reconnects idempotent, keep edits separate
// and let cleanup verify the exact bytes without a second index.
fn archive_name(key: &str, content: &[u8]) -> String {
    let hash = format!("{:x}", Sha256::digest(content));
    format!("Whiteboard-Auto-{key}-{}.md", &hash[..32])
}

fn write_archive(dir: &Path, run_id: &str, seq: u64, markdown: &str) -> Result<(), String> {
    validate_plan(seq, markdown)?;
    if run_id.is_empty()
        || run_id.len() > 80
        || !run_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err("归档会话标识无效".into());
    }
    prepare_archive(dir)?;
    let key = format!("{run_id}-{seq}");
    let content = format!("<!-- Whiteboard auto-archive {key} -->\n\n{markdown}");
    let path = dir.join(archive_name(&key, content.as_bytes()));
    match write_new(&path, &content) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn cleanup(dir: &Path, days: u16, now: SystemTime) -> Result<usize, String> {
    if days == 0 || !dir.try_exists().map_err(|e| e.to_string())? {
        return Ok(0);
    }
    check_directory(dir.parent().ok_or("归档目录无效")?)?;
    check_directory(dir)?;
    let retention = Duration::from_secs(u64::from(days) * 86400);
    let mut count = 0;
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("Whiteboard-Auto-") || !name.ends_with(".md") {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !meta.is_file() || is_link(&meta) || meta.len() > (MAX_BYTES + 256) as u64 {
            continue;
        }
        let modified = meta.modified().map_err(|e| e.to_string())?;
        if now.duration_since(modified).unwrap_or_default() < retention {
            continue;
        }
        let bytes = fs::read(&path).map_err(|e| e.to_string())?;
        let Some(key) = bytes
            .strip_prefix(b"<!-- Whiteboard auto-archive ")
            .and_then(|s| s.split(|&b| b == b'\n').next())
            .and_then(|line| line.strip_suffix(b" -->"))
            .and_then(|key| std::str::from_utf8(key).ok())
        else {
            continue;
        };
        if name == archive_name(key, &bytes) {
            fs::remove_file(path).map_err(|e| e.to_string())?;
            count += 1;
        }
    }
    Ok(count)
}

// Keep filesystem scans off the WebView thread. Serialize them with preference
// changes so a save cannot switch directories midway through a cleanup.
async fn archive_io<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(|_| "归档暂不可用")?;
        work()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_plan_archive_settings(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
) -> Result<ArchiveSettings, String> {
    require_main(&window, &sidecar)?;
    settings(
        &window,
        window
            .state::<Arc<DesktopPrefsState>>()
            .settings()
            .plan_archive,
    )
}

#[tauri::command]
pub async fn set_plan_archive_settings(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
    options: ArchiveOptions,
) -> Result<ArchiveSettings, String> {
    require_main(&window, &sidecar)?;
    archive_io(move || {
        let saved = settings(&window, options)?;
        if options.enabled {
            prepare_archive(&saved.directory)?;
        }
        window
            .state::<Arc<DesktopPrefsState>>()
            .update(|prefs| prefs.plan_archive = options)?;
        Ok(saved)
    })
    .await
}

#[tauri::command]
pub async fn archive_plan(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
    run_id: String,
    seq: u64,
    markdown: String,
) -> Result<(), String> {
    require_main(&window, &sidecar)?;
    archive_io(move || {
        let options = window
            .state::<Arc<DesktopPrefsState>>()
            .settings()
            .plan_archive;
        if !options.enabled {
            return Ok(());
        }
        let dir = settings(&window, options)?.directory;
        write_archive(&dir, &run_id, seq, &markdown)?;
        cleanup(&dir, options.retention_days, SystemTime::now())
            .map_err(|e| format!("方案已归档，清理失败：{e}"))?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn cleanup_plan_archive(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
) -> Result<usize, String> {
    require_main(&window, &sidecar)?;
    archive_io(move || {
        let options = window
            .state::<Arc<DesktopPrefsState>>()
            .settings()
            .plan_archive;
        let dir = settings(&window, options)?.directory;
        cleanup(&dir, options.retention_days, SystemTime::now())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_writes_new_markdown() {
        let dir = std::env::temp_dir().join(format!(
            "whiteboard-plan-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        assert!(write_plan(&dir, 0, "invalid").is_err());
        let file = write_plan(&dir, 7, "# 测试\n\n正文").unwrap();
        assert_eq!(file.parent(), Some(dir.as_path()));
        assert_eq!(file.extension().unwrap(), "md");
        assert_eq!(fs::read_to_string(&file).unwrap(), "# 测试\n\n正文");
        fs::remove_file(file).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn archive_is_scoped_idempotent_and_only_cleans_intact_expired_files() {
        let dir = std::env::temp_dir().join(format!(
            "wb-archives-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        assert_eq!(cleanup(&dir, 7, SystemTime::now()).unwrap(), 0);
        assert!(write_archive(&dir, "../escape", 1, "ignored").is_err());
        assert!(write_archive(&dir, "run_1", 1, &"a".repeat(MAX_BYTES + 1)).is_err());
        assert!(!dir.exists());

        let original = "# 白板记录 #7\n\n确认方案？";
        write_archive(&dir, "run_1", 7, original).unwrap();
        write_archive(&dir, "run_1", 7, original).unwrap();
        write_archive(&dir, "run_2", 7, original).unwrap();
        write_archive(&dir, "run_1", 7, "修订版").unwrap();
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);

        let edited = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
        let before = fs::read_to_string(&edited).unwrap();
        fs::write(&edited, format!("{before}\n我的批注")).unwrap();
        let manual = write_plan(&dir, 7, original).unwrap();
        let other = dir.join("Whiteboard-Auto-run_1-7-00000000000000000000000000000000.md");
        fs::write(&other, &before).unwrap();
        let folder = dir.join("Whiteboard-Auto-example.md");
        fs::create_dir(&folder).unwrap();

        let now = SystemTime::now();
        let later = now + Duration::from_secs(8 * 86400);
        assert_eq!(cleanup(&dir, 7, now).unwrap(), 0);
        assert_eq!(cleanup(&dir, 0, later).unwrap(), 0);
        assert_eq!(cleanup(&dir, 30, later).unwrap(), 0);
        assert_eq!(cleanup(&dir, 7, later).unwrap(), 2);
        assert_eq!(cleanup(&dir, 7, later).unwrap(), 0);
        assert!(fs::read_to_string(&edited).unwrap().ends_with("我的批注"));
        assert_eq!(fs::read_to_string(&manual).unwrap(), original);
        assert_eq!(fs::read_to_string(&other).unwrap(), before);
        for path in [edited, manual, other] {
            fs::remove_file(path).unwrap();
        }
        fs::remove_dir(folder).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn archive_settings_return_the_desktop_bridge_shape() {
        let settings = ArchiveSettings {
            options: ArchiveOptions::default(),
            directory: PathBuf::from("AutoPlans"),
        };
        assert_eq!(
            serde_json::to_value(settings).unwrap(),
            serde_json::json!({
                "enabled":false, "location":"app", "retentionDays":0, "directory":"AutoPlans"
            })
        );
    }
}
