use super::{now_epoch_ms, require_main_window, SidecarManager, MAIN_WINDOW_LABEL};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Response;
use tauri::{AppHandle, DragDropEvent, Manager, State, WebviewWindow};

const MAX_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;
const DROP_TTL: Duration = Duration::from_secs(120);
const MAX_PENDING_DROPS: usize = 16;
const MAX_PATHS_PER_DROP: usize = 64;

struct DropEntry {
    paths: Vec<PathBuf>,
    created_at: Instant,
}

pub struct DropRegistry {
    is_hovering: AtomicBool,
    next_seq: AtomicU64,
    entries: Mutex<HashMap<String, DropEntry>>,
}

impl DropRegistry {
    pub fn new() -> Self {
        Self {
            is_hovering: AtomicBool::new(false),
            next_seq: AtomicU64::new(1),
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn set_hovering(&self, active: bool) -> bool {
        self.is_hovering.swap(active, Ordering::SeqCst)
    }

    pub fn register(&self, mut paths: Vec<PathBuf>) -> String {
        if paths.len() > MAX_PATHS_PER_DROP {
            paths.truncate(MAX_PATHS_PER_DROP);
        }
        let now = Instant::now();
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let mut hasher = Sha256::new();
        hasher.update(std::process::id().to_le_bytes());
        hasher.update(now_epoch_ms().to_le_bytes());
        hasher.update(seq.to_le_bytes());
        for p in paths.iter().take(4) {
            hasher.update(p.to_string_lossy().as_bytes());
            hasher.update([0u8]);
        }
        let digest = format!("{:x}", hasher.finalize());
        let drop_id = format!("drop_{}", &digest[..20]);

        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        evict_stale(&mut guard, now);
        while guard.len() >= MAX_PENDING_DROPS {
            let oldest_key = guard
                .iter()
                .min_by_key(|(_, entry)| entry.created_at)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest_key {
                guard.remove(&key);
            } else {
                break;
            }
        }
        guard.insert(
            drop_id.clone(),
            DropEntry {
                paths,
                created_at: now,
            },
        );
        drop_id
    }

    fn get_paths(&self, drop_id: &str) -> Option<Vec<PathBuf>> {
        let now = Instant::now();
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        evict_stale(&mut guard, now);
        guard.get(drop_id).map(|entry| entry.paths.clone())
    }

    fn get_path(&self, drop_id: &str, index: usize) -> Option<PathBuf> {
        let now = Instant::now();
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        evict_stale(&mut guard, now);
        guard
            .get(drop_id)
            .and_then(|entry| entry.paths.get(index))
            .cloned()
    }

    pub fn discard(&self, drop_id: &str) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(drop_id);
    }
}

fn evict_stale(entries: &mut HashMap<String, DropEntry>, now: Instant) {
    entries.retain(|_, entry| now.saturating_duration_since(entry.created_at) <= DROP_TTL);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DragEventPayload<'a> {
    phase: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    drop_id: Option<String>,
}

fn emit_drag_event(window: &WebviewWindow, payload: &DragEventPayload<'_>) {
    if let Ok(json) = serde_json::to_string(payload) {
        let script = format!(
            "window.dispatchEvent(new CustomEvent('whiteboard-desktop-drag', {{ detail: {json} }}));"
        );
        let _ = window.eval(&script);
    }
}

pub fn handle_main_window_drag_drop(app: &AppHandle, event: DragDropEvent) {
    let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let sidecar = app.state::<Arc<SidecarManager>>();
    let registry = app.state::<Arc<DropRegistry>>();

    if require_main_window(&main_window, &sidecar).is_err() {
        registry.set_hovering(false);
        return;
    }

    match event {
        DragDropEvent::Enter { paths, .. } => {
            if paths.is_empty() {
                return;
            }
            registry.set_hovering(true);
            emit_drag_event(
                &main_window,
                &DragEventPayload {
                    phase: "enter",
                    count: Some(paths.len()),
                    drop_id: None,
                },
            );
        }
        DragDropEvent::Over { .. } => {
            // Avoid spamming eval() on every cursor move; only emit if Enter was missed.
            if !registry.set_hovering(true) {
                emit_drag_event(
                    &main_window,
                    &DragEventPayload {
                        phase: "enter",
                        count: Some(0),
                        drop_id: None,
                    },
                );
            }
        }
        DragDropEvent::Leave => {
            if registry.set_hovering(false) {
                emit_drag_event(
                    &main_window,
                    &DragEventPayload {
                        phase: "leave",
                        count: None,
                        drop_id: None,
                    },
                );
            }
        }
        DragDropEvent::Drop { paths, .. } => {
            registry.set_hovering(false);
            if paths.is_empty() {
                emit_drag_event(
                    &main_window,
                    &DragEventPayload {
                        phase: "leave",
                        count: None,
                        drop_id: None,
                    },
                );
                return;
            }
            let count = paths.len();
            let drop_id = registry.register(paths);
            let _ = main_window.set_focus();
            emit_drag_event(
                &main_window,
                &DragEventPayload {
                    phase: "drop",
                    count: Some(count),
                    drop_id: Some(drop_id),
                },
            );
        }
        _ => {}
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InspectedDropItem {
    #[serde(rename_all = "camelCase")]
    WorkspaceFile {
        index: usize,
        label: String,
        rel_path: String,
        size_bytes: u64,
    },
    #[serde(rename_all = "camelCase")]
    WorkspaceImage {
        index: usize,
        label: String,
        rel_path: String,
        size_bytes: u64,
        mime_type: String,
    },
    #[serde(rename_all = "camelCase")]
    WorkspaceDir {
        index: usize,
        label: String,
        rel_path: String,
        full_path: String,
    },
    #[serde(rename_all = "camelCase")]
    ExternalFile {
        index: usize,
        label: String,
        size_bytes: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ExternalDir {
        index: usize,
        label: String,
        full_path: String,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        index: usize,
        label: String,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectDropResult {
    pub drop_id: String,
    pub items: Vec<InspectedDropItem>,
}

fn display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

fn label_for_path(path: &Path) -> String {
    let raw = path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| display_path(path));
    let sanitized: String = raw
        .chars()
        .filter(|&ch| ch != '\0' && ch != '\r' && ch != '\n')
        .take(240)
        .collect();
    if sanitized.trim().is_empty() {
        "attachment".to_string()
    } else {
        sanitized
    }
}

fn detect_image_mime(head: &[u8]) -> Option<&'static str> {
    if head.len() >= 8 && head[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if head.len() >= 3 && head[..3] == [0xFF, 0xD8, 0xFF] {
        return Some("image/jpeg");
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if head.len() >= 6 && (&head[..6] == b"GIF87a" || &head[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    None
}

fn read_head_bytes(path: &Path) -> Option<Vec<u8>> {
    let mut file = File::open(path).ok()?;
    let mut buf = [0u8; 12];
    let n = file.read(&mut buf).ok()?;
    Some(buf[..n].to_vec())
}

fn components_match(left: &Component<'_>, right: &Component<'_>) -> bool {
    #[cfg(windows)]
    {
        left.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// Checks whether `canon_target` lies inside `canon_ws_root` without traversing
/// symlinks, `.git`, `.whiteboard`, or invalid POSIX path characters.
fn strip_workspace_prefix(canon_ws_root: &Path, canon_target: &Path) -> Option<Vec<String>> {
    let ws_comps: Vec<_> = canon_ws_root.components().collect();
    let target_comps: Vec<_> = canon_target.components().collect();
    if target_comps.len() < ws_comps.len() {
        return None;
    }
    for (ws, tgt) in ws_comps.iter().zip(target_comps.iter()) {
        if !components_match(ws, tgt) {
            return None;
        }
    }

    let mut rel_segments = Vec::with_capacity(target_comps.len() - ws_comps.len());
    let mut current = canon_ws_root.to_path_buf();
    for comp in &target_comps[ws_comps.len()..] {
        let Component::Normal(os_seg) = comp else {
            return None;
        };
        let seg = os_seg.to_str()?;
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.eq_ignore_ascii_case(".git")
            || seg.eq_ignore_ascii_case(".whiteboard")
            || seg.contains(':')
            || seg.contains('\\')
            || seg.contains('/')
            || seg.contains('\0')
        {
            return None;
        }
        current.push(os_seg);
        let sym_meta = fs::symlink_metadata(&current).ok()?;
        if sym_meta.is_symlink() {
            return None;
        }
        rel_segments.push(seg.to_string());
    }

    Some(rel_segments)
}

fn classify_path(index: usize, path: &Path, ws_root: Option<&Path>) -> InspectedDropItem {
    let label = label_for_path(path);
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => {
            return InspectedDropItem::Error {
                index,
                label,
                message: "文件不存在或无法读取".to_string(),
            };
        }
    };

    if let Some(root) = ws_root {
        if let Ok(canon) = fs::canonicalize(path) {
            if let Some(rel_segs) = strip_workspace_prefix(root, &canon) {
                if meta.is_dir() {
                    let rel_path = if rel_segs.is_empty() {
                        ".".to_string()
                    } else {
                        rel_segs.join("/")
                    };
                    return InspectedDropItem::WorkspaceDir {
                        index,
                        label,
                        rel_path,
                        full_path: display_path(&canon),
                    };
                }
                if meta.is_file() && !rel_segs.is_empty() {
                    let rel_path = rel_segs.join("/");
                    let size_bytes = meta.len();
                    if size_bytes > 0 && size_bytes <= MAX_ATTACHMENT_BYTES {
                        if let Some(head) = read_head_bytes(&canon) {
                            if let Some(mime) = detect_image_mime(&head) {
                                return InspectedDropItem::WorkspaceImage {
                                    index,
                                    label,
                                    rel_path,
                                    size_bytes,
                                    mime_type: mime.to_string(),
                                };
                            }
                        }
                    }
                    return InspectedDropItem::WorkspaceFile {
                        index,
                        label,
                        rel_path,
                        size_bytes,
                    };
                }
            }
        }
    }

    if meta.is_dir() {
        let full_path = fs::canonicalize(path)
            .map(|p| display_path(&p))
            .unwrap_or_else(|_| display_path(path));
        return InspectedDropItem::ExternalDir {
            index,
            label,
            full_path,
        };
    }

    if !meta.is_file() {
        return InspectedDropItem::Error {
            index,
            label,
            message: "不支持该文件类型".to_string(),
        };
    }

    let size_bytes = meta.len();
    if size_bytes == 0 {
        return InspectedDropItem::Error {
            index,
            label,
            message: "为空文件，无法添加".to_string(),
        };
    }
    if size_bytes > MAX_ATTACHMENT_BYTES {
        return InspectedDropItem::Error {
            index,
            label,
            message: "超过 10 MB 大小限制".to_string(),
        };
    }

    let mime_type = read_head_bytes(path)
        .and_then(|head| detect_image_mime(&head))
        .map(str::to_string);

    InspectedDropItem::ExternalFile {
        index,
        label,
        size_bytes,
        mime_type,
    }
}

fn inspect_paths(
    drop_id: String,
    paths: &[PathBuf],
    workspace_cwd: Option<&str>,
) -> InspectDropResult {
    let ws_root = workspace_cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|cwd| fs::canonicalize(cwd).ok())
        .filter(|canon| canon.is_dir());

    let items = paths
        .iter()
        .enumerate()
        .map(|(index, path)| classify_path(index, path, ws_root.as_deref()))
        .collect();

    InspectDropResult { drop_id, items }
}

fn read_file_bounded(path: &Path) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|err| format!("读取文件失败: {err}"))?;
    let meta = file
        .metadata()
        .map_err(|err| format!("读取文件信息失败: {err}"))?;
    if !meta.is_file() {
        return Err("仅支持读取普通文件".to_string());
    }
    let mut buf = Vec::with_capacity((meta.len().min(MAX_ATTACHMENT_BYTES)) as usize);
    file.take(MAX_ATTACHMENT_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|err| format!("读取文件内容失败: {err}"))?;
    if buf.is_empty() {
        return Err("无法添加空文件".to_string());
    }
    if buf.len() as u64 > MAX_ATTACHMENT_BYTES {
        return Err("单个附件不能超过 10 MB".to_string());
    }
    Ok(buf)
}

#[tauri::command]
pub async fn inspect_dropped_paths(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
    registry: State<'_, Arc<DropRegistry>>,
    drop_id: String,
    workspace_cwd: Option<String>,
) -> Result<InspectDropResult, String> {
    require_main_window(&window, &sidecar)?;
    let paths = registry
        .get_paths(&drop_id)
        .ok_or_else(|| "拖入文件已过期，请重新拖入".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        inspect_paths(drop_id, &paths, workspace_cwd.as_deref())
    })
    .await
    .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn read_dropped_file(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
    registry: State<'_, Arc<DropRegistry>>,
    drop_id: String,
    index: usize,
) -> Result<Response, String> {
    require_main_window(&window, &sidecar)?;
    let path = registry
        .get_path(&drop_id, index)
        .ok_or_else(|| "拖入文件已失效，请重新拖入".to_string())?;
    let bytes = tauri::async_runtime::spawn_blocking(move || read_file_bounded(&path))
        .await
        .map_err(|err| err.to_string())??;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub fn discard_dropped_paths(
    window: WebviewWindow,
    sidecar: State<'_, Arc<SidecarManager>>,
    registry: State<'_, Arc<DropRegistry>>,
    drop_id: String,
) -> Result<(), String> {
    require_main_window(&window, &sidecar)?;
    registry.discard(&drop_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "whiteboard-drop-{name}-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn classifies_workspace_and_external_files_and_dirs() {
        let ws = temp_dir("ws");
        let ext = temp_dir("ext");

        let src_dir = ws.join("src");
        fs::create_dir_all(&src_dir).unwrap();
        let ws_code = src_dir.join("app.ts");
        fs::write(&ws_code, b"export const ok = true;\n").unwrap();

        let png_bytes = [0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        let ws_img = src_dir.join("mock.png");
        fs::write(&ws_img, png_bytes).unwrap();

        let git_dir = ws.join(".git");
        fs::create_dir_all(&git_dir).unwrap();
        let git_cfg = git_dir.join("config");
        fs::write(&git_cfg, b"[core]\n").unwrap();

        let ext_doc = ext.join("notes.txt");
        fs::write(&ext_doc, b"hello external").unwrap();
        let ext_empty = ext.join("empty.txt");
        fs::write(&ext_empty, b"").unwrap();
        let ext_img = ext.join("shot.png");
        fs::write(&ext_img, png_bytes).unwrap();
        let ext_sub = ext.join("folder");
        fs::create_dir_all(&ext_sub).unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let paths = vec![
            ws_code.clone(),
            ws_img.clone(),
            src_dir.clone(),
            git_cfg.clone(),
            ext_doc.clone(),
            ext_empty.clone(),
            ext_img.clone(),
            ext_sub.clone(),
        ];

        let result = inspect_paths("drop_test".to_string(), &paths, Some(&ws_str));
        assert_eq!(result.items.len(), 8);

        assert_eq!(
            result.items[0],
            InspectedDropItem::WorkspaceFile {
                index: 0,
                label: "app.ts".to_string(),
                rel_path: "src/app.ts".to_string(),
                size_bytes: 24,
            }
        );
        assert_eq!(
            result.items[1],
            InspectedDropItem::WorkspaceImage {
                index: 1,
                label: "mock.png".to_string(),
                rel_path: "src/mock.png".to_string(),
                size_bytes: 12,
                mime_type: "image/png".to_string(),
            }
        );
        assert!(matches!(
            &result.items[2],
            InspectedDropItem::WorkspaceDir { index: 2, label, rel_path, .. }
            if label == "src" && rel_path == "src"
        ));
        // .git files must never become workspace references
        assert!(matches!(
            &result.items[3],
            InspectedDropItem::ExternalFile { index: 3, label, .. } if label == "config"
        ));
        assert_eq!(
            result.items[4],
            InspectedDropItem::ExternalFile {
                index: 4,
                label: "notes.txt".to_string(),
                size_bytes: 14,
                mime_type: None,
            }
        );
        assert!(matches!(
            &result.items[5],
            InspectedDropItem::Error { index: 5, label, .. } if label == "empty.txt"
        ));
        assert_eq!(
            result.items[6],
            InspectedDropItem::ExternalFile {
                index: 6,
                label: "shot.png".to_string(),
                size_bytes: 12,
                mime_type: Some("image/png".to_string()),
            }
        );
        assert!(matches!(
            &result.items[7],
            InspectedDropItem::ExternalDir { index: 7, label, .. } if label == "folder"
        ));

        assert_eq!(read_file_bounded(&ext_doc).unwrap(), b"hello external");
        assert!(read_file_bounded(&ext_empty).is_err());

        let _ = fs::remove_dir_all(&ws);
        let _ = fs::remove_dir_all(&ext);
    }

    #[test]
    fn registry_bounds_entries_and_discards_tickets() {
        let reg = DropRegistry::new();
        let mut ids = Vec::new();
        for i in 0..(MAX_PENDING_DROPS + 4) {
            ids.push(reg.register(vec![PathBuf::from(format!("file-{i}.txt"))]));
        }
        let guard = reg.entries.lock().unwrap();
        assert_eq!(guard.len(), MAX_PENDING_DROPS);
        drop(guard);

        let last = ids.last().unwrap().clone();
        assert_eq!(
            reg.get_path(&last, 0),
            Some(PathBuf::from(format!("file-{}.txt", MAX_PENDING_DROPS + 3)))
        );
        reg.discard(&last);
        assert_eq!(reg.get_paths(&last), None);
    }

    #[test]
    fn detects_bitmap_magic_bytes_only() {
        assert_eq!(
            detect_image_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            Some("image/png")
        );
        assert_eq!(detect_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(detect_image_mime(b"RIFF1234WEBP"), Some("image/webp"));
        assert_eq!(detect_image_mime(b"GIF89a"), Some("image/gif"));
        assert_eq!(detect_image_mime(b"<svg></svg>"), None);
    }
}
