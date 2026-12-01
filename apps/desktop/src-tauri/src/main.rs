#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod sidecar;

use std::sync::Arc;
use std::thread;
use tauri::{AppHandle, Manager, RunEvent, Url};

use crate::sidecar::SidecarManager;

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
