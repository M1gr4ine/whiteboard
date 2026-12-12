use super::{now_epoch_ms, SidecarManager, MAIN_WINDOW_LABEL};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use tauri::{Manager, State, WebviewWindow};

fn write_plan(dir: &Path, seq: u64, markdown: &str) -> Result<std::path::PathBuf, String> {
    if seq == 0 || markdown.is_empty() || markdown.len() > 8 * 1024 * 1024 {
        return Err("方案内容为空或超出 8 MiB".into());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let meta = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.is_symlink() {
        return Err("方案目录无效".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("不支持重解析目录".into());
        }
    }
    let path = dir.join(format!("Whiteboard-{seq}-{}.md", now_epoch_ms()));
    let mut file = OpenOptions::new().write(true).create_new(true)
        .open(&path).map_err(|e| e.to_string())?;
    file.write_all(markdown.as_bytes()).map_err(|e| e.to_string())?;
    Ok(path)
}

#[tauri::command]
pub fn export_plan(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
    seq: u64,
    markdown: String,
    open: bool,
) -> Result<String, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if window.label() != MAIN_WINDOW_LABEL || url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1") || sidecar.port().is_none()
        || url.port_or_known_default() != sidecar.port() || url.path() != "/" || url.query().is_some()
    {
        return Err("仅允许白板主窗口导出方案".into());
    }
    let dir = window.app_handle().path().app_local_data_dir().map_err(|e| e.to_string())?.join("Plans");
    let file = write_plan(&dir, seq, &markdown)?;
    let display = file.display().to_string();
    if open {
        #[cfg(windows)]
        {
            let root = std::env::var_os("SystemRoot").ok_or_else(|| format!("已保存到 {display}，未找到系统编辑器"))?;
            let editor = Path::new(&root).join("System32").join("notepad.exe");
            std::process::Command::new(editor).arg(&file).spawn()
                .map_err(|e| format!("已保存到 {display}，打开编辑器失败 {e}"))?;
        }
        #[cfg(not(windows))]
        return Err(format!("已保存到 {display}，当前系统请手动打开"));
    }
    Ok(display)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_writes_new_markdown() {
        let dir = std::env::temp_dir().join(format!("whiteboard-plan-{}-{}", std::process::id(), now_epoch_ms()));
        assert!(write_plan(&dir, 0, "invalid").is_err());
        let file = write_plan(&dir, 7, "# 测试\n\n正文").unwrap();
        assert_eq!(file.parent(), Some(dir.as_path()));
        assert_eq!(file.extension().unwrap(), "md");
        assert_eq!(fs::read_to_string(&file).unwrap(), "# 测试\n\n正文");
        fs::remove_file(file).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
