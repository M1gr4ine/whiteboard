#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod sidecar;

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::window::Color;
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, Url,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::sidecar::SidecarManager;

const MAIN_WINDOW_LABEL: &str = "main";
const HUD_WINDOW_LABEL: &str = "hud";

const HUD_MIN_WIDTH: f64 = 64.0;
const HUD_MIN_HEIGHT: f64 = 52.0;

const HUD_HORIZ_DEFAULT_WIDTH: f64 = 440.0;
const HUD_HORIZ_COLLAPSED_HEIGHT: f64 = 68.0;
const HUD_HORIZ_EXPANDED_HEIGHT: f64 = 428.0;

const HUD_VERT_COLLAPSED_WIDTH: f64 = 76.0;
const HUD_VERT_EXPANDED_WIDTH: f64 = 452.0;
const HUD_VERT_COLLAPSED_HEIGHT: f64 = 332.0;
const HUD_VERT_EXPANDED_HEIGHT: f64 = 416.0;

const HUD_TOP_BOTTOM_MARGIN_LOGICAL: f64 = 10.0;
const HUD_LEFT_RIGHT_MARGIN_LOGICAL: f64 = 8.0;
const DRAG_TOLERANCE_PX: i32 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HudEdge {
    Top,
    Bottom,
    Left,
    Right,
}

impl HudEdge {
    fn from_opt(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("bottom") => Self::Bottom,
            Some("left") => Self::Left,
            Some("right") => Self::Right,
            _ => Self::Top,
        }
    }

    fn is_vertical(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }
}

#[derive(Default)]
struct HudModeInner {
    in_hud: bool,
    edge: Option<HudEdge>,
    last_placed_pos: Option<(i32, i32)>,
    last_placed_size: Option<(i32, i32)>,
}

struct HudModeState {
    inner: Mutex<HudModeInner>,
}

impl HudModeState {
    fn new() -> Self {
        Self {
            inner: Mutex::new(HudModeInner::default()),
        }
    }
}

fn ensure_hud_window(app: &AppHandle, port: u16) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(HUD_WINDOW_LABEL) {
        return Ok(existing);
    }

    let hud_url_str = format!("http://127.0.0.1:{port}/?mode=hud");
    let hud_url = Url::parse(&hud_url_str)
        .map_err(|err| format!("invalid HUD URL ({hud_url_str}): {err}"))?;

    WebviewWindowBuilder::new(app, HUD_WINDOW_LABEL, WebviewUrl::External(hud_url))
        .title("白板 · HUD")
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .transparent(true)
        .background_color(Color(0, 0, 0, 0))
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .inner_size(HUD_HORIZ_DEFAULT_WIDTH, HUD_HORIZ_COLLAPSED_HEIGHT)
        .min_inner_size(HUD_MIN_WIDTH, HUD_MIN_HEIGHT)
        .visible(false)
        .build()
        .map_err(|err| format!("failed to build transparent HUD window: {err}"))
}

fn apply_hud_bounds(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    phys_w: i32,
    phys_h: i32,
) -> Result<(), String> {
    let clamped_w = phys_w.max(1);
    let clamped_h = phys_h.max(1);

    #[cfg(windows)]
    {
        use std::ptr::null_mut;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
        };

        if let Ok(hwnd) = window.hwnd() {
            let ok = unsafe {
                SetWindowPos(
                    hwnd.0 as _,
                    null_mut(),
                    x,
                    y,
                    clamped_w,
                    clamped_h,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                )
            };
            if ok != 0 {
                return Ok(());
            }
        }
    }

    window
        .set_size(PhysicalSize::new(clamped_w as u32, clamped_h as u32))
        .map_err(|err| format!("set_size(hud) failed: {err}"))?;
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|err| format!("set_position(hud) failed: {err}"))?;
    Ok(())
}

fn compute_docked_pos(
    edge: HudEdge,
    work_x: i32,
    work_y: i32,
    work_w: i32,
    work_h: i32,
    phys_w: i32,
    phys_h: i32,
    scale: f64,
) -> (i32, i32) {
    let tb_margin = (HUD_TOP_BOTTOM_MARGIN_LOGICAL * scale).round() as i32;
    let lr_margin = (HUD_LEFT_RIGHT_MARGIN_LOGICAL * scale).round() as i32;

    match edge {
        HudEdge::Top => {
            let x = work_x + ((work_w - phys_w) / 2).max(0);
            let y = work_y + tb_margin;
            (x, y)
        }
        HudEdge::Bottom => {
            let x = work_x + ((work_w - phys_w) / 2).max(0);
            let y = (work_y + work_h - phys_h - tb_margin).max(work_y + tb_margin);
            (x, y)
        }
        HudEdge::Left => {
            let x = work_x + lr_margin;
            let y = work_y + ((work_h - phys_h) / 2).max(0);
            (x, y)
        }
        HudEdge::Right => {
            let x = (work_x + work_w - phys_w - lr_margin).max(work_x + lr_margin);
            let y = work_y + ((work_h - phys_h) / 2).max(0);
            (x, y)
        }
    }
}

fn clamp_pos_to_work_area(
    x: i32,
    y: i32,
    phys_w: i32,
    phys_h: i32,
    work_x: i32,
    work_y: i32,
    work_w: i32,
    work_h: i32,
) -> (i32, i32) {
    let max_x = (work_x + work_w - phys_w).max(work_x);
    let max_y = (work_y + work_h - phys_h).max(work_y);
    (x.clamp(work_x, max_x), y.clamp(work_y, max_y))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn set_hud_mode(
    app: AppHandle,
    sidecar: State<'_, Arc<SidecarManager>>,
    hud_state: State<'_, HudModeState>,
    hud: bool,
    expanded: bool,
    edge: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
    anchor_reset: Option<bool>,
) -> Result<(), String> {
    let mut state = hud_state.inner.lock().unwrap_or_else(|e| e.into_inner());

    if hud {
        let port = sidecar
            .port()
            .ok_or_else(|| "本地服务尚未就绪，暂时无法切换 HUD 模式。".to_string())?;
        let hud_window = ensure_hud_window(&app, port)?;
        let main_window = app.get_webview_window(MAIN_WINDOW_LABEL);

        let target_edge = HudEdge::from_opt(edge.as_deref());
        let (default_w, default_h) = if target_edge.is_vertical() {
            if expanded {
                (HUD_VERT_EXPANDED_WIDTH, HUD_VERT_EXPANDED_HEIGHT)
            } else {
                (HUD_VERT_COLLAPSED_WIDTH, HUD_VERT_COLLAPSED_HEIGHT)
            }
        } else if expanded {
            (HUD_HORIZ_DEFAULT_WIDTH, HUD_HORIZ_EXPANDED_HEIGHT)
        } else {
            (HUD_HORIZ_DEFAULT_WIDTH, HUD_HORIZ_COLLAPSED_HEIGHT)
        };

        let target_w = width
            .filter(|v| v.is_finite() && *v >= HUD_MIN_WIDTH)
            .unwrap_or(default_w);
        let target_h = height
            .filter(|v| v.is_finite() && *v >= HUD_MIN_HEIGHT)
            .unwrap_or(default_h);

        let entering_hud = !state.in_hud;
        let edge_changed = state.edge != Some(target_edge);
        let reset_anchor = entering_hud || edge_changed || anchor_reset.unwrap_or(false);

        let monitor = if entering_hud {
            main_window
                .as_ref()
                .and_then(|w| w.current_monitor().ok().flatten())
                .or_else(|| hud_window.current_monitor().ok().flatten())
                .or_else(|| hud_window.primary_monitor().ok().flatten())
        } else {
            hud_window
                .current_monitor()
                .ok()
                .flatten()
                .or_else(|| hud_window.primary_monitor().ok().flatten())
        };

        let _ = hud_window.set_min_size(Some(LogicalSize::new(HUD_MIN_WIDTH, HUD_MIN_HEIGHT)));

        if let Some(mon) = monitor {
            let scale = mon.scale_factor();
            let work = mon.work_area();
            let work_x = work.position.x;
            let work_y = work.position.y;
            let work_w = work.size.width as i32;
            let work_h = work.size.height as i32;

            let phys_w = (target_w * scale).round() as i32;
            let phys_h = (target_h * scale).round() as i32;

            let current_pos = hud_window.outer_position().ok();
            let user_dragged = match (current_pos, state.last_placed_pos) {
                (Some(cur), Some((lx, ly))) => {
                    (cur.x - lx).abs() > DRAG_TOLERANCE_PX
                        || (cur.y - ly).abs() > DRAG_TOLERANCE_PX
                }
                _ => false,
            };

            let (next_x, next_y) = if reset_anchor || !user_dragged {
                compute_docked_pos(
                    target_edge,
                    work_x,
                    work_y,
                    work_w,
                    work_h,
                    phys_w,
                    phys_h,
                    scale,
                )
            } else {
                let cur = current_pos.unwrap_or(PhysicalPosition::new(work_x, work_y));
                let (prev_w, prev_h) = state.last_placed_size.unwrap_or((phys_w, phys_h));
                let (raw_x, raw_y) = match target_edge {
                    HudEdge::Top => (cur.x + (prev_w - phys_w) / 2, cur.y),
                    HudEdge::Bottom => (cur.x + (prev_w - phys_w) / 2, cur.y + prev_h - phys_h),
                    HudEdge::Left => (cur.x, cur.y + (prev_h - phys_h) / 2),
                    HudEdge::Right => (cur.x + prev_w - phys_w, cur.y + (prev_h - phys_h) / 2),
                };
                clamp_pos_to_work_area(
                    raw_x, raw_y, phys_w, phys_h, work_x, work_y, work_w, work_h,
                )
            };

            apply_hud_bounds(&hud_window, next_x, next_y, phys_w, phys_h)?;
            state.last_placed_pos = Some((next_x, next_y));
            state.last_placed_size = Some((phys_w, phys_h));
        } else {
            hud_window
                .set_size(LogicalSize::new(target_w, target_h))
                .map_err(|err| format!("set_size(hud) failed: {err}"))?;
        }

        if entering_hud {
            let _ = hud_window.set_always_on_top(true);
            let _ = hud_window.set_skip_taskbar(false);
            let _ = hud_window.eval(
                "window.dispatchEvent(new CustomEvent('whiteboard-hud-enter'));",
            );
            hud_window
                .show()
                .map_err(|err| format!("show(hud) failed: {err}"))?;
            let _ = hud_window.set_focus();

            if let Some(main_win) = main_window {
                let _ = main_win.hide();
            }
        } else if !hud_window.is_visible().unwrap_or(true) {
            let _ = hud_window.set_skip_taskbar(false);
            let _ = hud_window.show();
        }

        state.in_hud = true;
        state.edge = Some(target_edge);
    } else {
        if let Some(hud_window) = app.get_webview_window(HUD_WINDOW_LABEL) {
            let _ = hud_window.hide();
            let _ = hud_window.set_skip_taskbar(true);
        }

        if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let _ = main_window.unminimize();
            main_window
                .show()
                .map_err(|err| format!("show(main) failed: {err}"))?;
            let _ = main_window.set_focus();
            let _ = main_window.eval(
                "window.dispatchEvent(new CustomEvent('whiteboard-main-enter'));",
            );
        }

        state.in_hud = false;
    }

    Ok(())
}

fn js_string_literal(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn show_splash_error(app_handle: &AppHandle, title: &str, detail: &str) {
    let Some(window) = app_handle.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };

    let title_js = js_string_literal(title);
    let detail_js = js_string_literal(detail);
    let script = format!(
        "(function(){{\
            var title={title_js}, detail={detail_js};\
            function apply(){{\
                if (typeof window.__WHITEBOARD_SHOW_ERROR__ === 'function') {{\
                    window.__WHITEBOARD_SHOW_ERROR__(title, detail);\
                }} else {{\
                    var s = document.getElementById('stage'); if (s) s.classList.add('is-error');\
                    var t = document.getElementById('status-text'); if (t) t.textContent = title;\
                    var d = document.getElementById('error-detail'); if (d) d.textContent = detail;\
                }}\
            }}\
            if (document.readyState === 'loading') {{\
                document.addEventListener('DOMContentLoaded', apply, {{ once: true }});\
            }} else {{\
                apply();\
            }}\
        }})();"
    );

    let _ = window.eval(&script);
}

fn main() {
    let sidecar = Arc::new(SidecarManager::new());
    let sidecar_for_setup = sidecar.clone();
    let sidecar_for_exit = sidecar.clone();

    let app = tauri::Builder::default()
        .manage(sidecar)
        .manage(HudModeState::new())
        .invoke_handler(tauri::generate_handler![set_hud_mode])
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let manager = sidecar_for_setup.clone();

            thread::spawn(move || {
                let (port, _paths) = match manager.start() {
                    Ok(started) => started,
                    Err(err) => {
                        show_splash_error(&app_handle, "白板本地服务启动失败", &err);
                        return;
                    }
                };

                if let Err(err) = manager.wait_until_healthy(port) {
                    show_splash_error(&app_handle, "白板本地服务未就绪", &err);
                    return;
                }

                let target = format!("http://127.0.0.1:{port}/");
                let parsed_url = match Url::parse(&target) {
                    Ok(url) => url,
                    Err(err) => {
                        show_splash_error(
                            &app_handle,
                            "无法解析本地服务地址",
                            &format!("目标 URL ({target}) 无效: {err}"),
                        );
                        return;
                    }
                };

                if let Some(window) = app_handle.get_webview_window(MAIN_WINDOW_LABEL) {
                    if let Err(err) = window.navigate(parsed_url) {
                        show_splash_error(
                            &app_handle,
                            "无法加载白板界面",
                            &format!("WebView2 跳转 {target} 失败: {err}"),
                        );
                        return;
                    }
                }

                // Pre-warm the dedicated transparent HUD window hidden after main paint settles
                // so toggling into HUD mode is instantaneous with zero WebView2 cold-start flash.
                thread::sleep(Duration::from_millis(350));
                if !manager.is_shutting_down() {
                    let handle_for_hud = app_handle.clone();
                    let _ = app_handle.run_on_main_thread(move || {
                        let _ = ensure_hud_window(&handle_for_hud, port);
                    });
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Whiteboard desktop application");

    app.run(move |app_handle, event| match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { .. },
            ..
        } if label == MAIN_WINDOW_LABEL || label == HUD_WINDOW_LABEL => {
            sidecar_for_exit.shutdown();
            app_handle.exit(0);
        }
        RunEvent::Exit => {
            sidecar_for_exit.shutdown();
        }
        _ => {}
    });
}
