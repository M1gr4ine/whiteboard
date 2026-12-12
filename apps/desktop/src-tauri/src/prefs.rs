use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

const PREFS_FILENAME: &str = "desktop-prefs.json";

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ArchiveLocation {
    #[default]
    App,
    Documents,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveOptions {
    pub enabled: bool,
    pub location: ArchiveLocation,
    pub retention_days: u16,
}

impl ArchiveOptions {
    pub fn valid(&self) -> bool {
        matches!(self.retention_days, 0 | 7 | 30 | 90)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DesktopPrefs {
    pub close_to_tray: bool,
    pub plan_archive: ArchiveOptions,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            close_to_tray: true,
            plan_archive: ArchiveOptions::default(),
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
                return PathBuf::from(xdg).join("Whiteboard").join(PREFS_FILENAME);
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
            fs::create_dir_all(parent)
                .map_err(|err| format!("无法创建配置目录 ({}): {}", parent.display(), err))?;
        }
    }

    let payload = serde_json::to_string_pretty(&prefs).map_err(|err| err.to_string())?;

    let tmp_path = path.with_extension(format!("json.tmp.{}", std::process::id()));
    fs::write(&tmp_path, payload.as_bytes())
        .map_err(|err| format!("写入桌面配置临时文件失败 ({}): {}", tmp_path.display(), err))?;

    if fs::rename(&tmp_path, path).is_err() {
        let write_res = fs::write(path, payload.as_bytes());
        let _ = fs::remove_file(&tmp_path);
        write_res.map_err(|err| format!("保存桌面配置失败 ({}): {}", path.display(), err))?;
    }

    Ok(())
}

fn parse_desktop_prefs(raw: &str) -> DesktopPrefs {
    let mut prefs = serde_json::from_str::<DesktopPrefs>(raw).unwrap_or_default();
    if !prefs.plan_archive.valid() {
        prefs.plan_archive = ArchiveOptions::default();
    }
    prefs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_close_to_tray_true() {
        assert_eq!(parse_desktop_prefs(""), DesktopPrefs::default());
        assert_eq!(parse_desktop_prefs("{}"), DesktopPrefs::default());
        assert_eq!(
            parse_desktop_prefs(r#"{"closeToTray": true}"#),
            DesktopPrefs::default()
        );
        assert_eq!(
            parse_desktop_prefs(r#"{ "closeToTray" : false }"#),
            DesktopPrefs {
                close_to_tray: false,
                ..Default::default()
            }
        );
    }

    #[test]
    fn invalid_archive_settings_never_enable_automatic_writes_or_cleanup() {
        for raw in [
            r#"{"planArchive":{"enabled":true,"location":"app","retentionDays":1}}"#,
            r#"{"planArchive":{"enabled":true,"location":"../other","retentionDays":7}}"#,
            r#"{"planArchive":{"enabled":true,"location":"documents","retentionDays":7,"path":"/"}}"#,
        ] {
            assert_eq!(
                parse_desktop_prefs(raw).plan_archive,
                ArchiveOptions::default()
            );
        }
    }

    #[test]
    fn roundtrips_prefs_file() {
        let dir = std::env::temp_dir().join(format!("wb-prefs-test-{}", std::process::id()));
        let path = dir.join(PREFS_FILENAME);
        let _ = fs::remove_dir_all(&dir);

        assert!(load_desktop_prefs_from(&path).close_to_tray);
        let mut prefs = DesktopPrefs {
            close_to_tray: false,
            plan_archive: ArchiveOptions {
                enabled: true,
                location: ArchiveLocation::Documents,
                retention_days: 30,
            },
        };
        save_desktop_prefs_to(&path, prefs).unwrap();
        assert_eq!(load_desktop_prefs_from(&path), prefs);
        prefs.close_to_tray = true;
        save_desktop_prefs_to(&path, prefs).unwrap();
        assert_eq!(load_desktop_prefs_from(&path), prefs);

        let _ = fs::remove_dir_all(&dir);
    }
}
