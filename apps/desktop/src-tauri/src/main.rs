#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod drops;
mod plans;
mod prefs;
mod sidecar;
mod single_instance;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::window::Color;
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, Url,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::prefs::{load_desktop_prefs, save_desktop_prefs, DesktopPrefs};
use crate::sidecar::SidecarManager;
use crate::single_instance::SingleInstanceGuard;

const MAIN_WINDOW_LABEL: &str = "main";
const HUD_WINDOW_LABEL: &str = "hud";

const TRAY_ID: &str = "whiteboard-tray";
const MENU_SHOW_MAIN_ID: &str = "tray-show-main";
const MENU_TOGGLE_HUD_ID: &str = "tray-toggle-hud";
const MENU_CLOSE_TO_TRAY_ID: &str = "tray-close-to-tray";
const MENU_QUIT_ID: &str = "tray-quit";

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
#[cfg(not(windows))]
const PROGRAMMATIC_MOVE_GUARD_MS: u64 = 220;
#[cfg(not(windows))]
const DRAG_SETTLE_DEBOUNCE_MS: u64 = 180;
#[cfg(windows)]
const DRAG_POLL_INTERVAL_MS: u64 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum HudEdge {
    #[default]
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

    fn as_str(self) -> &'static str {
        match self {
            Self::Top => "top",
            Self::Bottom => "bottom",
            Self::Left => "left",
            Self::Right => "right",
        }
    }

    fn is_vertical(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }
}

#[derive(Default)]
struct HudModeInner {
    in_hud: bool,
    edge: HudEdge,
    last_placed_pos: Option<(i32, i32)>,
    last_placed_size: Option<(i32, i32)>,
    pending_drag_center: Option<(i32, i32)>,
}

struct HudModeState {
    inner: Mutex<HudModeInner>,
    last_programmatic_move_ms: AtomicU64,
    #[cfg(not(windows))]
    move_gen: AtomicU64,
    is_dragging: AtomicBool,
}

impl HudModeState {
    fn new() -> Self {
        Self {
            inner: Mutex::new(HudModeInner::default()),
            last_programmatic_move_ms: AtomicU64::new(0),
            #[cfg(not(windows))]
            move_gen: AtomicU64::new(0),
            is_dragging: AtomicBool::new(false),
        }
    }

    fn is_dragging(&self) -> bool {
        self.is_dragging.load(Ordering::SeqCst)
    }

    fn stamp_programmatic_move(&self) {
        self.last_programmatic_move_ms
            .store(now_epoch_ms(), Ordering::SeqCst);
    }

    #[cfg(not(windows))]
    fn is_within_programmatic_guard(&self, window_ms: u64) -> bool {
        let last = self.last_programmatic_move_ms.load(Ordering::SeqCst);
        now_epoch_ms().saturating_sub(last) < window_ms
    }
}

struct DesktopPrefsState {
    settings: Mutex<DesktopPrefs>,
    quitting: AtomicBool,
    tray_toggle_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
}

impl DesktopPrefsState {
    fn new(initial: DesktopPrefs) -> Self {
        Self {
            settings: Mutex::new(initial),
            quitting: AtomicBool::new(false),
            tray_toggle_item: Mutex::new(None),
        }
    }

    fn close_to_tray(&self) -> bool {
        self.settings().close_to_tray
    }

    fn settings(&self) -> DesktopPrefs {
        self.settings.lock().map(|prefs| *prefs).unwrap_or_default()
    }

    fn update(&self, change: impl FnOnce(&mut DesktopPrefs)) -> Result<(), String> {
        let mut prefs = self.settings.lock().map_err(|_| "桌面配置不可用")?;
        let mut next = *prefs;
        change(&mut next);
        save_desktop_prefs(next)?;
        *prefs = next;
        Ok(())
    }

    fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    fn set_tray_toggle_item(&self, item: CheckMenuItem<tauri::Wry>) {
        if let Ok(mut guard) = self.tray_toggle_item.lock() {
            *guard = Some(item);
        }
    }

    fn sync_tray_checked(&self, enabled: bool) {
        if let Ok(guard) = self.tray_toggle_item.lock() {
            if let Some(item) = guard.as_ref() {
                let _ = item.set_checked(enabled);
            }
        }
    }
}

fn bring_window_to_front(window: &WebviewWindow) {
    let _ = window.unminimize();
    apply_native_window_icon(window);
    let _ = window.show();

    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
        };
        if let Ok(hwnd) = window.hwnd() {
            let raw = hwnd.0 as windows_sys::Win32::Foundation::HWND;
            unsafe {
                if IsIconic(raw) != 0 {
                    ShowWindow(raw, SW_RESTORE);
                } else {
                    ShowWindow(raw, SW_SHOW);
                }
                let _ = SetForegroundWindow(raw);
            }
        }
    }

    let _ = window.set_focus();
}

pub(crate) fn require_main_window(
    window: &WebviewWindow,
    sidecar: &SidecarManager,
) -> Result<(), String> {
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
        return Err("仅允许白板主窗口执行该操作".into());
    }
    Ok(())
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(windows)]
fn apply_native_window_icon(window: &WebviewWindow) {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{LPARAM, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, LoadImageW, SendMessageW, ICON_BIG, ICON_SMALL, IDI_APPLICATION,
        IMAGE_ICON, LR_DEFAULTCOLOR, LR_SHARED, SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON,
        WM_SETICON,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };

    unsafe {
        let hinstance = GetModuleHandleW(null());
        if hinstance.is_null() {
            return;
        }

        let big_w = GetSystemMetrics(SM_CXICON);
        let big_h = GetSystemMetrics(SM_CYICON);
        let small_w = GetSystemMetrics(SM_CXSMICON);
        let small_h = GetSystemMetrics(SM_CYSMICON);

        let hicon_big = LoadImageW(
            hinstance,
            IDI_APPLICATION,
            IMAGE_ICON,
            big_w,
            big_h,
            LR_DEFAULTCOLOR | LR_SHARED,
        );
        if !hicon_big.is_null() {
            SendMessageW(
                hwnd.0 as _,
                WM_SETICON,
                ICON_BIG as WPARAM,
                hicon_big as LPARAM,
            );
        }

        let hicon_small = LoadImageW(
            hinstance,
            IDI_APPLICATION,
            IMAGE_ICON,
            small_w,
            small_h,
            LR_DEFAULTCOLOR | LR_SHARED,
        );
        if !hicon_small.is_null() {
            SendMessageW(
                hwnd.0 as _,
                WM_SETICON,
                ICON_SMALL as WPARAM,
                hicon_small as LPARAM,
            );
        }
    }
}

#[cfg(not(windows))]
fn apply_native_window_icon(_window: &WebviewWindow) {}

fn ensure_hud_window(app: &AppHandle, port: u16) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(HUD_WINDOW_LABEL) {
        return Ok(existing);
    }

    let hud_url_str = format!("http://127.0.0.1:{port}/?mode=hud");
    let hud_url = Url::parse(&hud_url_str)
        .map_err(|err| format!("invalid HUD URL ({hud_url_str}): {err}"))?;

    let mut builder = WebviewWindowBuilder::new(app, HUD_WINDOW_LABEL, WebviewUrl::External(hud_url))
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
        .disable_drag_drop_handler()
        .visible(false);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone()).map_err(|err| format!("icon(hud) failed: {err}"))?;
    }

    let window = builder
        .build()
        .map_err(|err| format!("failed to build transparent HUD window: {err}"))?;
    apply_native_window_icon(&window);
    Ok(window)
}

fn apply_hud_bounds(
    window: &WebviewWindow,
    hud_state: &HudModeState,
    x: i32,
    y: i32,
    phys_w: i32,
    phys_h: i32,
) -> Result<(), String> {
    let clamped_w = phys_w.max(1);
    let clamped_h = phys_h.max(1);

    hud_state.stamp_programmatic_move();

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
            hud_state.stamp_programmatic_move();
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
    hud_state.stamp_programmatic_move();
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

fn compute_edge_snapped_pos(
    edge: HudEdge,
    anchor_cx: i32,
    anchor_cy: i32,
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

    let min_x = work_x + lr_margin;
    let max_x = (work_x + work_w - phys_w - lr_margin).max(min_x);
    let min_y = work_y + tb_margin;
    let max_y = (work_y + work_h - phys_h - tb_margin).max(min_y);

    match edge {
        HudEdge::Top => ((anchor_cx - phys_w / 2).clamp(min_x, max_x), min_y),
        HudEdge::Bottom => ((anchor_cx - phys_w / 2).clamp(min_x, max_x), max_y),
        HudEdge::Left => (min_x, (anchor_cy - phys_h / 2).clamp(min_y, max_y)),
        HudEdge::Right => (max_x, (anchor_cy - phys_h / 2).clamp(min_y, max_y)),
    }
}

fn pick_nearest_edge(
    pos_x: i32,
    pos_y: i32,
    phys_w: i32,
    phys_h: i32,
    work_x: i32,
    work_y: i32,
    work_w: i32,
    work_h: i32,
    current_edge: HudEdge,
) -> HudEdge {
    let dist_left = (pos_x - work_x).max(0);
    let dist_right = ((work_x + work_w) - (pos_x + phys_w)).max(0);
    let dist_top = (pos_y - work_y).max(0);
    let dist_bottom = ((work_y + work_h) - (pos_y + phys_h)).max(0);

    let candidates = [
        (HudEdge::Top, dist_top),
        (HudEdge::Bottom, dist_bottom),
        (HudEdge::Left, dist_left),
        (HudEdge::Right, dist_right),
    ];

    let mut best_edge = current_edge;
    let mut best_dist = match current_edge {
        HudEdge::Top => dist_top,
        HudEdge::Bottom => dist_bottom,
        HudEdge::Left => dist_left,
        HudEdge::Right => dist_right,
    };

    for (edge, dist) in candidates {
        if dist < best_dist {
            best_dist = dist;
            best_edge = edge;
        }
    }

    best_edge
}

fn snap_hud_to_nearest_edge_on_main(app: &AppHandle, should_snap: bool) {
    let hud_state = app.state::<HudModeState>();
    let Some(hud_window) = app.get_webview_window(HUD_WINDOW_LABEL) else {
        hud_state.is_dragging.store(false, Ordering::SeqCst);
        return;
    };

    let mut edge_change_script: Option<String> = None;

    if should_snap && hud_window.is_visible().unwrap_or(false) {
        if let (Ok(pos), Ok(size)) = (hud_window.outer_position(), hud_window.outer_size()) {
            let monitor = hud_window
                .current_monitor()
                .ok()
                .flatten()
                .or_else(|| hud_window.primary_monitor().ok().flatten());

            if let Some(mon) = monitor {
                let scale = mon.scale_factor();
                let work = mon.work_area();
                let work_x = work.position.x;
                let work_y = work.position.y;
                let work_w = work.size.width as i32;
                let work_h = work.size.height as i32;
                let phys_w = size.width as i32;
                let phys_h = size.height as i32;
                let drag_cx = pos.x + phys_w / 2;
                let drag_cy = pos.y + phys_h / 2;

                let mut state = hud_state.inner.lock().unwrap_or_else(|e| e.into_inner());
                if state.in_hud {
                    let prev_edge = state.edge;
                    let nearest_edge = pick_nearest_edge(
                        pos.x, pos.y, phys_w, phys_h, work_x, work_y, work_w, work_h, prev_edge,
                    );

                    let (snap_x, snap_y) = compute_edge_snapped_pos(
                        nearest_edge,
                        drag_cx,
                        drag_cy,
                        work_x,
                        work_y,
                        work_w,
                        work_h,
                        phys_w,
                        phys_h,
                        scale,
                    );

                    let _ = apply_hud_bounds(&hud_window, &hud_state, snap_x, snap_y, phys_w, phys_h);

                    state.edge = nearest_edge;
                    state.last_placed_pos = Some((snap_x, snap_y));
                    state.last_placed_size = Some((phys_w, phys_h));

                    if nearest_edge != prev_edge {
                        if nearest_edge.is_vertical() != prev_edge.is_vertical() {
                            state.pending_drag_center = Some((drag_cx, drag_cy));
                        } else {
                            state.pending_drag_center = None;
                        }
                        let edge_str = nearest_edge.as_str();
                        edge_change_script = Some(format!(
                            "window.dispatchEvent(new CustomEvent('whiteboard-hud-edge-changed', {{ detail: {{ edge: '{edge_str}', preserveAxis: true }} }}));"
                        ));
                    }
                }
            }
        }
    }

    // Release the drag gate BEFORE notifying JS so the post-drag size/edge sync runs cleanly.
    hud_state.is_dragging.store(false, Ordering::SeqCst);

    if let Some(script) = edge_change_script {
        let _ = hud_window.eval(&script);
    }
    let _ = hud_window.eval("window.dispatchEvent(new CustomEvent('whiteboard-hud-drag-ended'));");
}

#[cfg(not(windows))]
fn handle_hud_drag_settled(app: &AppHandle, expected_gen: u64) {
    let hud_state = app.state::<HudModeState>();
    if hud_state.move_gen.load(Ordering::SeqCst) != expected_gen {
        return;
    }
    if hud_state.is_within_programmatic_guard(DRAG_SETTLE_DEBOUNCE_MS) {
        return;
    }
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        snap_hud_to_nearest_edge_on_main(&app_clone, true);
    });
}

#[cfg(windows)]
fn start_windows_non_modal_drag(app: AppHandle, window: WebviewWindow) -> Result<bool, String> {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{POINT, RECT};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    };

    let hud_state = app.state::<HudModeState>();
    if hud_state
        .is_dragging
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(false);
    }

    // Confirm left mouse button is still pressed before spawning the tracker.
    let left_down = unsafe { (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 };
    if !left_down {
        hud_state.is_dragging.store(false, Ordering::SeqCst);
        let _ = window.eval("window.dispatchEvent(new CustomEvent('whiteboard-hud-drag-ended'));");
        return Ok(false);
    }

    let hwnd_raw = match window.hwnd() {
        Ok(hwnd) => hwnd.0 as isize,
        Err(err) => {
            hud_state.is_dragging.store(false, Ordering::SeqCst);
            let _ = window.eval("window.dispatchEvent(new CustomEvent('whiteboard-hud-drag-ended'));");
            return Err(format!("hwnd(hud) failed: {err}"));
        }
    };

    let mut start_cursor = POINT { x: 0, y: 0 };
    let mut start_rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok_cursor = unsafe { GetCursorPos(&mut start_cursor) };
    let ok_rect = unsafe { GetWindowRect(hwnd_raw as _, &mut start_rect) };
    if ok_cursor == 0 || ok_rect == 0 {
        hud_state.is_dragging.store(false, Ordering::SeqCst);
        let _ = window.eval("window.dispatchEvent(new CustomEvent('whiteboard-hud-drag-ended'));");
        return Err("failed to read initial cursor/window rect for HUD drag".to_string());
    }

    let start_win_x = start_rect.left;
    let start_win_y = start_rect.top;
    let frame_pending = Arc::new(AtomicBool::new(false));
    let app_for_thread = app.clone();

    thread::spawn(move || {
        let mut last_x = start_win_x;
        let mut last_y = start_win_y;
        let mut cancelled = false;

        loop {
            let hud_state = app_for_thread.state::<HudModeState>();
            let active = hud_state
                .inner
                .lock()
                .map(|g| g.in_hud)
                .unwrap_or(false);
            if !active || !hud_state.is_dragging() {
                cancelled = true;
                break;
            }

            let lbutton_down =
                unsafe { (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 };
            if !lbutton_down {
                break;
            }
            let esc_down = unsafe { (GetAsyncKeyState(VK_ESCAPE as i32) as u16 & 0x8000) != 0 };
            if esc_down {
                cancelled = true;
                break;
            }

            let mut cur = POINT { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut cur) } != 0 {
                let next_x = start_win_x + (cur.x - start_cursor.x);
                let next_y = start_win_y + (cur.y - start_cursor.y);
                if (next_x != last_x || next_y != last_y)
                    && frame_pending
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                {
                    last_x = next_x;
                    last_y = next_y;
                    let pending_flag = frame_pending.clone();
                    let app_move = app_for_thread.clone();
                    let res = app_for_thread.run_on_main_thread(move || {
                        let hs = app_move.state::<HudModeState>();
                        if hs.is_dragging() {
                            hs.stamp_programmatic_move();
                            unsafe {
                                SetWindowPos(
                                    hwnd_raw as _,
                                    null_mut(),
                                    next_x,
                                    next_y,
                                    0,
                                    0,
                                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                                );
                            }
                            hs.stamp_programmatic_move();
                        }
                        pending_flag.store(false, Ordering::SeqCst);
                    });
                    if res.is_err() {
                        frame_pending.store(false, Ordering::SeqCst);
                        cancelled = true;
                        break;
                    }
                }
            }

            thread::sleep(Duration::from_millis(DRAG_POLL_INTERVAL_MS));
        }

        let app_finish = app_for_thread.clone();
        let dispatch_res = app_for_thread.run_on_main_thread(move || {
            snap_hud_to_nearest_edge_on_main(&app_finish, !cancelled);
        });
        if dispatch_res.is_err() {
            let hs = app_for_thread.state::<HudModeState>();
            hs.is_dragging.store(false, Ordering::SeqCst);
        }
    });

    Ok(true)
}

#[tauri::command]
fn start_hud_drag(
    app: AppHandle,
    window: WebviewWindow,
    hud_state: State<'_, HudModeState>,
) -> Result<bool, String> {
    hud_state.last_programmatic_move_ms.store(0, Ordering::SeqCst);

    #[cfg(windows)]
    {
        return start_windows_non_modal_drag(app, window);
    }

    #[cfg(not(windows))]
    {
        let _ = app;
        hud_state.is_dragging.store(true, Ordering::SeqCst);
        window
            .start_dragging()
            .map(|_| true)
            .map_err(|err| {
                hud_state.is_dragging.store(false, Ordering::SeqCst);
                format!("start_dragging failed: {err}")
            })
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_hud_mode_inner(
    app: &AppHandle,
    sidecar: &SidecarManager,
    hud_state: &HudModeState,
    hud: bool,
    expanded: bool,
    edge: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
    anchor_reset: Option<bool>,
    preserve_axis: Option<bool>,
) -> Result<(), String> {
    if hud {
        // Strict mutual exclusion: never mutate HUD bounds/size while a user drag is active.
        if hud_state.is_dragging() {
            return Ok(());
        }
        let mut state = hud_state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let port = sidecar
            .port()
            .ok_or_else(|| "本地服务尚未就绪，暂时无法切换 HUD 模式。".to_string())?;
        let hud_window = ensure_hud_window(app, port)?;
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
        let edge_changed = state.edge != target_edge;
        let preserve = preserve_axis.unwrap_or(false);
        let reset_anchor = entering_hud
            || anchor_reset.unwrap_or(false)
            || (edge_changed && !preserve);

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

            let (next_x, next_y) = if reset_anchor {
                state.pending_drag_center = None;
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
                let (anchor_cx, anchor_cy) = if let Some(center) = state.pending_drag_center.take()
                {
                    center
                } else if let Ok(cur) = hud_window.outer_position() {
                    let (prev_w, prev_h) = state.last_placed_size.unwrap_or_else(|| {
                        hud_window
                            .outer_size()
                            .map(|s| (s.width as i32, s.height as i32))
                            .unwrap_or((phys_w, phys_h))
                    });
                    (cur.x + prev_w / 2, cur.y + prev_h / 2)
                } else {
                    (work_x + work_w / 2, work_y + work_h / 2)
                };

                compute_edge_snapped_pos(
                    target_edge,
                    anchor_cx,
                    anchor_cy,
                    work_x,
                    work_y,
                    work_w,
                    work_h,
                    phys_w,
                    phys_h,
                    scale,
                )
            };

            apply_hud_bounds(&hud_window, hud_state, next_x, next_y, phys_w, phys_h)?;
            state.last_placed_pos = Some((next_x, next_y));
            state.last_placed_size = Some((phys_w, phys_h));
        } else {
            hud_state.stamp_programmatic_move();
            hud_window
                .set_size(LogicalSize::new(target_w, target_h))
                .map_err(|err| format!("set_size(hud) failed: {err}"))?;
            hud_state.stamp_programmatic_move();
        }

        if entering_hud {
            let _ = hud_window.set_always_on_top(true);
            let _ = hud_window.set_skip_taskbar(false);
            apply_native_window_icon(&hud_window);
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
            apply_native_window_icon(&hud_window);
            let _ = hud_window.show();
        }

        state.in_hud = true;
        state.edge = target_edge;
    } else {
        hud_state.is_dragging.store(false, Ordering::SeqCst);
        let mut state = hud_state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hud_window) = app.get_webview_window(HUD_WINDOW_LABEL) {
            let _ = hud_window.hide();
            let _ = hud_window.set_skip_taskbar(true);
        }

        if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            bring_window_to_front(&main_window);
            let _ = main_window.eval(
                "window.dispatchEvent(new CustomEvent('whiteboard-main-enter'));",
            );
        }

        state.in_hud = false;
        state.pending_drag_center = None;
    }

    Ok(())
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
    preserve_axis: Option<bool>,
) -> Result<(), String> {
    apply_hud_mode_inner(
        &app,
        &sidecar,
        &hud_state,
        hud,
        expanded,
        edge,
        width,
        height,
        anchor_reset,
        preserve_axis,
    )
}

fn show_main_window(app: &AppHandle) {
    let hud_state = app.state::<HudModeState>();
    // Respect Win32 HUD drag safety: never mutate HUD state/window during an active drag.
    if hud_state.is_dragging() {
        return;
    }
    let sidecar = app.state::<Arc<SidecarManager>>();
    let _ = apply_hud_mode_inner(
        app,
        &sidecar,
        &hud_state,
        false,
        false,
        None,
        None,
        None,
        None,
        None,
    );
}

fn toggle_hud_from_tray(app: &AppHandle) {
    let hud_state = app.state::<HudModeState>();
    if hud_state.is_dragging() {
        return;
    }
    let (in_hud, edge) = {
        let state = hud_state.inner.lock().unwrap_or_else(|e| e.into_inner());
        (state.in_hud, state.edge)
    };
    let hud_visible = app
        .get_webview_window(HUD_WINDOW_LABEL)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);

    if in_hud && hud_visible {
        show_main_window(app);
        return;
    }

    let sidecar = app.state::<Arc<SidecarManager>>();
    if apply_hud_mode_inner(
        app,
        &sidecar,
        &hud_state,
        true,
        false,
        Some(edge.as_str().to_string()),
        None,
        None,
        Some(false),
        Some(false),
    )
    .is_err()
    {
        // Sidecar is still warming up or errored: bring main window to front instead.
        show_main_window(app);
    }
}

fn set_close_to_tray_inner(
    app: &AppHandle,
    prefs: &DesktopPrefsState,
    enabled: bool,
) -> Result<bool, String> {
    if let Err(err) = prefs.update(|settings| settings.close_to_tray = enabled) {
        prefs.sync_tray_checked(prefs.close_to_tray());
        return Err(err);
    }

    prefs.sync_tray_checked(enabled);

    let enabled_js = if enabled { "true" } else { "false" };
    let script = format!(
        "(function(){{ var d = {{ detail: {{ enabled: {enabled_js} }} }}; \
         window.dispatchEvent(new CustomEvent('whiteboard-tray-prefs-changed', d)); \
         window.dispatchEvent(new CustomEvent('whiteboard-close-to-tray-changed', d)); }})();"
    );
    if let Some(main_win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = main_win.eval(&script);
    }
    let hud_state = app.state::<HudModeState>();
    if !hud_state.is_dragging() {
        if let Some(hud_win) = app.get_webview_window(HUD_WINDOW_LABEL) {
            let _ = hud_win.eval(&script);
        }
    }

    Ok(enabled)
}

fn perform_full_quit(app: &AppHandle) {
    let prefs = app.state::<Arc<DesktopPrefsState>>();
    prefs.mark_quitting();
    let hud_state = app.state::<HudModeState>();
    hud_state.is_dragging.store(false, Ordering::SeqCst);
    let single_instance = app.state::<Arc<SingleInstanceGuard>>();
    single_instance.shutdown();
    let sidecar = app.state::<Arc<SidecarManager>>();
    sidecar.shutdown();
    app.exit(0);
}

#[tauri::command]
fn get_close_to_tray(prefs: State<'_, Arc<DesktopPrefsState>>) -> bool {
    prefs.close_to_tray()
}

#[tauri::command]
fn set_close_to_tray(
    app: AppHandle,
    prefs: State<'_, Arc<DesktopPrefsState>>,
    enabled: bool,
) -> Result<bool, String> {
    set_close_to_tray_inner(&app, &prefs, enabled)
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    perform_full_quit(&app);
}

fn setup_system_tray(app: &tauri::App, prefs: &Arc<DesktopPrefsState>) -> tauri::Result<()> {
    let show_main = MenuItem::with_id(app, MENU_SHOW_MAIN_ID, "显示白板主窗口", true, None::<&str>)?;
    let toggle_hud = MenuItem::with_id(app, MENU_TOGGLE_HUD_ID, "切换悬浮 HUD", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let close_to_tray = CheckMenuItem::with_id(
        app,
        MENU_CLOSE_TO_TRAY_ID,
        "关闭窗口时最小化到托盘",
        true,
        prefs.close_to_tray(),
        None::<&str>,
    )?;
    prefs.set_tray_toggle_item(close_to_tray.clone());
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "完全退出白板", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&show_main, &toggle_hud, &sep1, &close_to_tray, &sep2, &quit_item],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("白板 · Whiteboard（后台运行中）")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            MENU_SHOW_MAIN_ID => {
                show_main_window(app_handle);
            }
            MENU_TOGGLE_HUD_ID => {
                toggle_hud_from_tray(app_handle);
            }
            MENU_CLOSE_TO_TRAY_ID => {
                let prefs_state = app_handle.state::<Arc<DesktopPrefsState>>();
                let next = !prefs_state.close_to_tray();
                let _ = set_close_to_tray_inner(app_handle, &prefs_state, next);
            }
            MENU_QUIT_ID => {
                perform_full_quit(app_handle);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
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
    let Some(single_instance) = SingleInstanceGuard::acquire_or_notify_existing() else {
        return;
    };
    let single_instance = Arc::new(single_instance);
    let single_instance_for_setup = single_instance.clone();
    let single_instance_for_exit = single_instance.clone();

    let desktop_prefs = Arc::new(DesktopPrefsState::new(load_desktop_prefs()));
    let prefs_for_setup = desktop_prefs.clone();
    let prefs_for_run = desktop_prefs.clone();

    let sidecar = Arc::new(SidecarManager::new());
    let sidecar_for_setup = sidecar.clone();
    let sidecar_for_exit = sidecar.clone();

    let app = tauri::Builder::default()
        .manage(single_instance)
        .manage(desktop_prefs)
        .manage(sidecar)
        .manage(HudModeState::new())
        .manage(Arc::new(drops::DropRegistry::new()))
        .invoke_handler(tauri::generate_handler![
            drops::inspect_dropped_paths,
            drops::read_dropped_file,
            drops::discard_dropped_paths,
            plans::export_plan,
            plans::get_plan_archive_settings,
            plans::set_plan_archive_settings,
            plans::archive_plan,
            plans::cleanup_plan_archive,
            set_hud_mode,
            start_hud_drag,
            get_close_to_tray,
            set_close_to_tray,
            quit_app
        ])
        .setup(move |app| {
            if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                apply_native_window_icon(&main_window);
            }

            setup_system_tray(app, &prefs_for_setup)?;

            let wake_app_handle = app.handle().clone();
            single_instance_for_setup.start_wake_listener(move || {
                let handle = wake_app_handle.clone();
                let _ = wake_app_handle.run_on_main_thread(move || {
                    show_main_window(&handle);
                });
            });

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
        #[cfg(not(windows))]
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Moved(_),
            ..
        } if label == HUD_WINDOW_LABEL => {
            let hud_state = app_handle.state::<HudModeState>();
            if hud_state.is_within_programmatic_guard(PROGRAMMATIC_MOVE_GUARD_MS) {
                return;
            }
            let active = hud_state
                .inner
                .lock()
                .map(|g| g.in_hud)
                .unwrap_or(false);
            if !active {
                return;
            }
            let gen = hud_state.move_gen.fetch_add(1, Ordering::SeqCst) + 1;
            let app_clone = app_handle.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(DRAG_SETTLE_DEBOUNCE_MS));
                handle_hud_drag_settled(&app_clone, gen);
            });
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::DragDrop(drag_event),
            ..
        } if label == MAIN_WINDOW_LABEL => {
            drops::handle_main_window_drag_drop(app_handle, drag_event);
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == MAIN_WINDOW_LABEL || label == HUD_WINDOW_LABEL => {
            if !prefs_for_run.is_quitting() && prefs_for_run.close_to_tray() {
                api.prevent_close();
                if label == HUD_WINDOW_LABEL {
                    let hud_state = app_handle.state::<HudModeState>();
                    hud_state.is_dragging.store(false, Ordering::SeqCst);
                    if let Ok(mut state) = hud_state.inner.lock() {
                        state.in_hud = false;
                        state.pending_drag_center = None;
                    }
                    if let Some(hud_window) = app_handle.get_webview_window(HUD_WINDOW_LABEL) {
                        let _ = hud_window.hide();
                        let _ = hud_window.set_skip_taskbar(true);
                    }
                } else if let Some(main_window) = app_handle.get_webview_window(MAIN_WINDOW_LABEL) {
                    let _ = main_window.hide();
                }
            } else {
                api.prevent_close();
                perform_full_quit(app_handle);
            }
        }
        RunEvent::ExitRequested { api, .. } => {
            if !prefs_for_run.is_quitting() && prefs_for_run.close_to_tray() {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            single_instance_for_exit.shutdown();
            sidecar_for_exit.shutdown();
        }
        _ => {}
    });
}
