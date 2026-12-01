#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod sidecar;

use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, RunEvent, State, Url};

use crate::sidecar::SidecarManager;

const NORMAL_WIDTH: f64 = 1360.0;
const NORMAL_HEIGHT: f64 = 860.0;
const NORMAL_MIN_WIDTH: f64 = 960.0;
const NORMAL_MIN_HEIGHT: f64 = 620.0;

const HUD_WIDTH: f64 = 440.0;
const HUD_COLLAPSED_HEIGHT: f64 = 68.0;
const HUD_EXPANDED_HEIGHT: f64 = 436.0;
const HUD_MIN_WIDTH: f64 = 320.0;
const HUD_MIN_HEIGHT: f64 = 56.0;
const HUD_TOP_MARGIN_LOGICAL: f64 = 14.0;

struct HudModeState {
    in_hud: Mutex<bool>,
}

impl HudModeState {
    fn new() -> Self {
        Self {
            in_hud: Mutex::new(false),
        }
    }
}

#[tauri::command]
fn set_hud_mode(
    window: tauri::WebviewWindow,
    hud_state: State<'_, HudModeState>,
    hud: bool,
    expanded: bool,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    let mut in_hud = hud_state.in_hud.lock().unwrap_or_else(|e| e.into_inner());

    if hud {
        let target_w = width
            .filter(|v| v.is_finite() && *v >= HUD_MIN_WIDTH)
            .unwrap_or(HUD_WIDTH);
        let default_h = if expanded {
            HUD_EXPANDED_HEIGHT
        } else {
            HUD_COLLAPSED_HEIGHT
        };
        let target_h = height
            .filter(|v| v.is_finite() && *v >= HUD_MIN_HEIGHT)
            .unwrap_or(default_h);

        let entering_hud = !*in_hud;

        if entering_hud && window.is_maximized().unwrap_or(false) {
            let _ = window.unmaximize();
        }

        // Lower minimum size BEFORE shrinking the window so Win32 never clamps to 960x620.
        window
            .set_min_size(Some(LogicalSize::new(HUD_MIN_WIDTH, HUD_MIN_HEIGHT)))
            .map_err(|err| format!("set_min_size failed: {err}"))?;

        if entering_hud {
            window
                .set_decorations(false)
                .map_err(|err| format!("set_decorations(false) failed: {err}"))?;
            window
                .set_always_on_top(true)
                .map_err(|err| format!("set_always_on_top(true) failed: {err}"))?;
            window
                .set_resizable(false)
                .map_err(|err| format!("set_resizable(false) failed: {err}"))?;
        }

        window
            .set_size(LogicalSize::new(target_w, target_h))
            .map_err(|err| format!("set_size(hud) failed: {err}"))?;

        let active_monitor = window
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| window.primary_monitor().ok().flatten());

        if let Some(monitor) = active_monitor {
            let scale = monitor.scale_factor();
            let work = monitor.work_area();
            let phys_w = (target_w * scale).round() as i32;
            let phys_h = (target_h * scale).round() as i32;

            if entering_hud {
                let x = work.position.x + ((work.size.width as i32 - phys_w) / 2).max(0);
                let y = work.position.y + (HUD_TOP_MARGIN_LOGICAL * scale).round() as i32;
                let _ = window.set_position(PhysicalPosition::new(x, y));
            } else if let Ok(pos) = window.outer_position() {
                // Keep user's dragged HUD position, clamping gently if expanding past work-area bottom.
                let work_bottom = work.position.y + work.size.height as i32;
                let margin = (HUD_TOP_MARGIN_LOGICAL * scale).round() as i32;
                if pos.y + phys_h > work_bottom - margin {
                    let clamped_y = (work_bottom - phys_h - margin).max(work.position.y + margin);
                    let _ = window.set_position(PhysicalPosition::new(pos.x, clamped_y));
                }
            }
        }

        *in_hud = true;
    } else {
        window
            .set_always_on_top(false)
            .map_err(|err| format!("set_always_on_top(false) failed: {err}"))?;
        window
            .set_decorations(true)
            .map_err(|err| format!("set_decorations(true) failed: {err}"))?;
        window
            .set_resizable(true)
            .map_err(|err| format!("set_resizable(true) failed: {err}"))?;
        window
            .set_min_size(Some(LogicalSize::new(NORMAL_MIN_WIDTH, NORMAL_MIN_HEIGHT)))
            .map_err(|err| format!("set_min_size(normal) failed: {err}"))?;
        window
            .set_size(LogicalSize::new(NORMAL_WIDTH, NORMAL_HEIGHT))
            .map_err(|err| format!("set_size(normal) failed: {err}"))?;
        window
            .center()
            .map_err(|err| format!("center failed: {err}"))?;

        *in_hud = false;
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
    let Some(window) = app_handle.get_webview_window("main") else {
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

                if let Some(window) = app_handle.get_webview_window("main") {
                    if let Err(err) = window.navigate(parsed_url) {
                        show_splash_error(
                            &app_handle,
                            "无法加载白板界面",
                            &format!("WebView2 跳转 {target} 失败: {err}"),
                        );
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Whiteboard desktop application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            sidecar_for_exit.shutdown();
        }
    });
}
