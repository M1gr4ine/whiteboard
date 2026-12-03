use std::fs;
use std::path::{Path, PathBuf};

const PREFS_FILENAME: &str = "desktop-prefs.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopPrefs {
    pub close_to_tray: bool,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            close_to_tray: true,
        }
    }
}

pub fn resolve_prefs_path() -> PathBuf {
    if let Ok(raw) = std::env::var("WHITEBOARD_DESKTOP_PREFS_PATH") {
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
                    .join(PREFS_FILENAME);
            }
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile)
                    .join("AppData")
                    .join("Local")
                    .join("Whiteboard")
                    .join(PREFS_FILENAME);
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg)
                    .join("Whiteboard")
                    .join(PREFS_FILENAME);
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home)
                    .join(".local")
                    .join("share")
                    .join("Whiteboard")
                    .join(PREFS_FILENAME);
            }
        }
    }

    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|dir| dir.join("data").join(PREFS_FILENAME)))
        .unwrap_or_else(|| PathBuf::from(PREFS_FILENAME))
}

pub fn load_desktop_prefs() -> DesktopPrefs {
    load_desktop_prefs_from(&resolve_prefs_path())
}

pub fn load_desktop_prefs_from(path: &Path) -> DesktopPrefs {
    let Ok(raw) = fs::read_to_string(path) else {
        return DesktopPrefs::default();
    };
    parse_desktop_prefs(&raw)
}

pub fn save_desktop_prefs(prefs: DesktopPrefs) -> Result<(), String> {
    save_desktop_prefs_to(&resolve_prefs_path(), prefs)
}

pub fn save_desktop_prefs_to(path: &Path, prefs: DesktopPrefs) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| {
                format!("无法创建配置目录 ({}): {}", parent.display(), err)
            })?;
        }
    }

    let payload = format!(
        "{{\n  \"closeToTray\": {}\n}}\n",
        if prefs.close_to_tray { "true" } else { "false" }
    );

    let tmp_path = path.with_extension(format!("json.tmp.{}", std::process::id()));
    fs::write(&tmp_path, payload.as_bytes()).map_err(|err| {
        format!("写入桌面配置临时文件失败 ({}): {}", tmp_path.display(), err)
    })?;

    if fs::rename(&tmp_path, path).is_err() {
        let write_res = fs::write(path, payload.as_bytes());
        let _ = fs::remove_file(&tmp_path);
        write_res.map_err(|err| format!("保存桌面配置失败 ({}): {}", path.display(), err))?;
    }

    Ok(())
}

fn parse_desktop_prefs(raw: &str) -> DesktopPrefs {
    let mut prefs = DesktopPrefs::default();
    let Some(key_pos) = raw.find("\"closeToTray\"") else {
        return prefs;
    };
    let rest = &raw[key_pos + "\"closeToTray\"".len()..];
    let Some(colon_pos) = rest.find(':') else {
        return prefs;
    };
    let val = rest[colon_pos + 1..].trim_start();
    if val.starts_with("false") {
        prefs.close_to_tray = false;
    } else if val.starts_with("true") {
        prefs.close_to_tray = true;
    }
    prefs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_close_to_tray_true() {
        assert_eq!(parse_desktop_prefs(""), DesktopPrefs { close_to_tray: true });
        assert_eq!(parse_desktop_prefs("{}"), DesktopPrefs { close_to_tray: true });
        assert_eq!(
            parse_desktop_prefs(r#"{"closeToTray": true}"#),
            DesktopPrefs { close_to_tray: true }
        );
        assert_eq!(
            parse_desktop_prefs(r#"{ "closeToTray" : false }"#),
            DesktopPrefs { close_to_tray: false }
        );
    }

    #[test]
    fn roundtrips_prefs_file() {
        let dir = std::env::temp_dir().join(format!("wb-prefs-test-{}", std::process::id()));
        let path = dir.join(PREFS_FILENAME);
        let _ = fs::remove_dir_all(&dir);

        assert!(load_desktop_prefs_from(&path).close_to_tray);
        save_desktop_prefs_to(&path, DesktopPrefs { close_to_tray: false }).unwrap();
        assert!(!load_desktop_prefs_from(&path).close_to_tray);
        save_desktop_prefs_to(&path, DesktopPrefs { close_to_tray: true }).unwrap();
        assert!(load_desktop_prefs_from(&path).close_to_tray);

        let _ = fs::remove_dir_all(&dir);
    }
}
