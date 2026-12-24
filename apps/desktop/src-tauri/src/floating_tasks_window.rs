//! 主窗推送只读任务摘要；浮窗只负责呈现和回传用户动作。
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

pub const LABEL: &str = "floating-tasks";
type Result<T> = std::result::Result<T, String>;

pub fn command_allowed(cmd: &str) -> bool {
    matches!(
        cmd,
        "floating_tasks_ready"
            | "floating_tasks_set_mode"
            | "floating_tasks_focus_main"
            | "floating_tasks_dismiss"
            | "floating_tasks_save_position"
    )
}
pub fn allowed(label: &str, cmd: &str) -> bool {
    if label == LABEL {
        command_allowed(cmd)
    } else if cmd.starts_with("floating_tasks_") {
        label == "main" && cmd == "floating_tasks_sync"
    } else {
        true
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Task {
    source_id: String,
    task_id: String,
    kind: String,
    title: String,
    #[serde(default)]
    subtitle: String,
    #[serde(default)]
    badge: String,
    progress: Option<u8>,
    #[serde(default)]
    count_text: String,
    #[serde(default)]
    action_label: String,
    #[serde(default)]
    dismissible: bool,
    #[serde(default)]
    updated_at: f64,
}
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    theme: String,
    signature: String,
    #[serde(default)]
    attention_signature: String,
    tasks: Vec<Task>,
}
fn id(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 128 && !s.chars().any(char::is_control)
}
impl Snapshot {
    fn valid(&self) -> bool {
        matches!(self.theme.as_str(), "light" | "dark")
            && self.tasks.len() <= 8
            && self.signature.chars().count() <= 8192
            && self.attention_signature.chars().count() <= 8192
            && (self.tasks.is_empty() || !self.signature.is_empty())
            && self.tasks.iter().all(|t| {
                id(&t.source_id)
                    && id(&t.task_id)
                    && matches!(t.kind.as_str(), "running" | "attention" | "done")
                    && !t.title.trim().is_empty()
                    && t.progress.unwrap_or(0) <= 100
                    && t.updated_at.is_finite()
                    && [
                        &t.title,
                        &t.subtitle,
                        &t.badge,
                        &t.count_text,
                        &t.action_label,
                    ]
                    .iter()
                    .all(|s| s.chars().count() <= 256)
            })
    }
    fn done(&self) -> bool {
        !self.tasks.is_empty() && self.tasks.iter().all(|t| t.kind == "done")
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    schema: u8,
    mode: String,
    x: i32,
    y: i32,
    monitor_name: Option<String>,
    scale_factor: f64,
}
#[derive(Default)]
struct Inner {
    path: PathBuf,
    saved: Saved,
    snapshot: Snapshot,
    dismissed: Option<String>,
    ready: bool,
    opening: bool,
    generation: u64,
    save_generation: u64,
    session: u64,
}
impl Inner {
    fn view(&self) -> Value {
        json!({"mode":self.saved.mode,"snapshot":self.snapshot})
    }
    fn wanted(&self) -> bool {
        !self.snapshot.tasks.is_empty() && self.dismissed.as_ref() != Some(&self.snapshot.signature)
    }
    fn update(&mut self, s: Snapshot) {
        if self.snapshot.signature != s.signature
            || self.snapshot.attention_signature != s.attention_signature
            || s.tasks.is_empty()
        {
            self.dismissed = None;
        }
        self.snapshot = s;
    }
    fn foreground(&mut self) {
        self.generation += 1;
        if !self.snapshot.done() {
            self.dismissed = None;
        }
    }
    fn clear(&mut self) {
        self.session += 1;
        self.generation += 1;
        self.save_generation += 1;
        self.ready = false;
        self.update(Snapshot::default());
    }
}
#[derive(Default)]
pub struct FloatingTasksState(Mutex<Inner>);
impl FloatingTasksState {
    pub fn configure(&self, folder: &Path) {
        let mut s = self.0.lock().unwrap();
        s.path = folder.join("floating-tasks-window.json");
        s.saved = std::fs::read(&s.path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Saved>(&b).ok())
            .filter(|p| p.schema == 1 && matches!(p.mode.as_str(), "compact" | "expanded"))
            .unwrap_or_else(|| Saved {
                mode: "expanded".into(),
                ..Saved::default()
            });
    }
}
fn state<T>(app: &AppHandle, f: impl FnOnce(&mut Inner) -> T) -> T {
    let managed = app.state::<FloatingTasksState>();
    let mut s = managed.0.lock().unwrap();
    f(&mut s)
}

#[cfg(windows)]
fn show_no_activate(w: &WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::*;
    if let Ok(h) = w.hwnd() {
        unsafe {
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(
                h,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
    }
}
#[cfg(not(windows))]
fn show_no_activate(w: &WebviewWindow) {
    let _ = w.show();
}
fn hide(w: &WebviewWindow) {
    #[cfg(windows)]
    if let Ok(h) = w.hwnd() {
        unsafe {
            let _ = windows::Win32::UI::WindowsAndMessaging::ShowWindow(
                h,
                windows::Win32::UI::WindowsAndMessaging::SW_HIDE,
            );
        }
    }
    #[cfg(not(windows))]
    let _ = w.hide();
}
fn background(main: &WebviewWindow) -> bool {
    if main.is_minimized().unwrap_or(false) {
        return true;
    }
    if main.is_focused().unwrap_or(true) {
        return false;
    }
    #[cfg(windows)]
    if let Ok(h) = main.hwnd() {
        use windows::Win32::UI::WindowsAndMessaging::*;
        // 文件选择器和确认对话框可能有多层 owner，均视为主窗仍在前台。
        unsafe {
            let fg = GetForegroundWindow();
            if fg == h || GetAncestor(fg, GA_ROOTOWNER) == h {
                return false;
            }
        }
    }
    true
}

fn dimensions(mode: &str, w: f64, h: f64) -> Result<(f64, f64)> {
    if !matches!(mode, "compact" | "expanded") || !w.is_finite() || !h.is_finite() {
        return Err("浮窗尺寸或模式无效".into());
    }
    Ok((w.clamp(220., 380.), h.clamp(44., 360.)))
}
// 坐标和工作区都用物理像素。高度变化保留底边，小屏幕优先保证完整可见。
fn clamp_axis(start: i32, span: u32, size: u32, scale: f64, anchor: Option<i64>) -> i32 {
    let slack = i64::from(span.saturating_sub(size));
    let pad = ((20. * scale).round() as i64).min(slack / 2);
    let end = start as i64 + slack - pad;
    anchor.unwrap_or(end).clamp(start as i64 + pad, end) as i32
}
fn place(w: &WebviewWindow, initial: bool, width: f64, height: f64) -> tauri::Result<()> {
    let saved = state(w.app_handle(), |s| s.saved.clone());
    let pos = w.outer_position()?;
    let size = w.outer_size()?;
    let (x, y) = if initial {
        (saved.x, saved.y)
    } else {
        (pos.x, pos.y)
    };
    let monitors = w.available_monitors()?;
    let known = if initial && saved.schema != 1 {
        None
    } else {
        monitors
            .iter()
            .find(|m| {
                let a = m.work_area();
                let dx = x as i64 + size.width as i64 / 2 - a.position.x as i64;
                let dy = y as i64 + size.height as i64 / 2 - a.position.y as i64;
                dx >= 0 && dy >= 0 && dx < a.size.width as i64 && dy < a.size.height as i64
            })
            .or_else(|| {
                monitors
                    .iter()
                    .find(|m| m.name().is_some() && m.name() == saved.monitor_name.as_ref())
            })
    };
    let primary = w.primary_monitor()?;
    let Some(m) = known.or(primary.as_ref()).or(monitors.first()) else {
        return Ok(());
    };
    let a = m.work_area();
    let scale = m.scale_factor();
    let new = PhysicalSize::new(
        ((width * scale).round() as u32).min(a.size.width),
        ((height * scale).round() as u32).min(a.size.height),
    );
    let left = clamp_axis(
        a.position.x,
        a.size.width,
        new.width,
        scale,
        known.map(|_| x as i64),
    );
    let top = clamp_axis(
        a.position.y,
        a.size.height,
        new.height,
        scale,
        known.map(|_| {
            y as i64
                + if initial {
                    0
                } else {
                    size.height as i64 - new.height as i64
                }
        }),
    );
    w.set_position(PhysicalPosition::new(left, top))?;
    w.set_size(new)
}
fn save(w: &WebviewWindow) -> Result<()> {
    let pos = w.outer_position().map_err(|e| e.to_string())?;
    let m = w
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("未找到浮窗屏幕")?;
    state(w.app_handle(), |s| {
        s.saved = Saved {
            schema: 1,
            mode: s.saved.mode.clone(),
            x: pos.x,
            y: pos.y,
            monitor_name: m.name().cloned(),
            scale_factor: m.scale_factor(),
        };
        let bytes = serde_json::to_vec(&s.saved).map_err(|_| "无法保存浮窗状态")?;
        std::fs::write(&s.path, bytes).map_err(|_| "无法保存浮窗位置".to_owned())
    })
}
fn defer_save(app: AppHandle) {
    let ticket = state(&app, |s| {
        s.save_generation += 1;
        s.save_generation
    });
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        if state(&app, |s| s.save_generation == ticket) {
            if let Some(w) = app.get_webview_window(LABEL) {
                let _ = save(&w);
            }
        }
    });
}

fn observe_child(w: &WebviewWindow, app: AppHandle) {
    w.on_window_event(move |event| match event {
        WindowEvent::Moved(_) => defer_save(app.clone()),
        WindowEvent::CloseRequested { api, .. } if app.get_webview_window("main").is_some() => {
            api.prevent_close();
            state(&app, |s| s.dismissed = Some(s.snapshot.signature.clone()));
            if let Some(win) = app.get_webview_window(LABEL) {
                hide(&win);
            }
        }
        WindowEvent::Destroyed => state(&app, |s| s.ready = false),
        _ => {}
    });
}
fn create(app: &AppHandle) -> Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(
        app,
        LABEL,
        WebviewUrl::App("index.html?view=floating-tasks".into()),
    );
    #[cfg(all(
        windows,
        any(feature = "dingtalk-project-test", feature = "company-nas-client")
    ))]
    let builder = crate::dingtalk_preview::local_view(builder).map_err(|e| e.to_string())?;
    let compact = state(app, |s| s.saved.mode == "compact");
    let (width, height) = if compact { (320., 64.) } else { (340., 180.) };
    let w = builder
        .title("后台任务进度")
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .focused(false)
        .inner_size(width, height)
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| e.to_string())?;
    observe_child(&w, app.clone());
    let _ = place(&w, true, width, height);
    Ok(w)
}

// 在阻塞池创建 WebView2，避免在主消息循环内同步等待创建完成。状态锁不跨窗口调用。
fn reconcile(app: &AppHandle, generation: u64) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    if !state(app, |s| s.generation == generation && s.wanted()) || !background(&main) {
        return;
    }
    if let Some(w) = app.get_webview_window(LABEL) {
        if state(app, |s| s.ready && s.generation == generation && s.wanted()) {
            show_no_activate(&w);
        }
        return;
    }
    let Some(session) = state(app, |s| {
        if s.opening || s.generation != generation || !s.wanted() {
            return None;
        }
        s.opening = true;
        s.ready = false;
        Some(s.session)
    }) else {
        return;
    };
    let child = create(app);
    let stale = state(app, |s| {
        s.opening = false;
        s.session != session
    });
    if let Ok(w) = child {
        if stale || app.get_webview_window("main").is_none() {
            let _ = w.destroy();
        }
    }
}
fn schedule(app: AppHandle) {
    let generation = state(&app, |s| {
        s.generation += 1;
        s.generation
    });
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        if state(&app, |s| s.generation == generation && s.wanted()) {
            tauri::async_runtime::spawn_blocking(move || reconcile(&app, generation));
        }
    });
}
pub fn attach_main_window(main: &WebviewWindow, app: AppHandle) {
    main.on_window_event(move |event| match event {
        WindowEvent::Destroyed => destroy(&app),
        WindowEvent::Focused(true) => {
            state(&app, Inner::foreground);
            if let Some(w) = app.get_webview_window(LABEL) {
                hide(&w);
            }
        }
        WindowEvent::Focused(false) | WindowEvent::Resized(_) => schedule(app.clone()),
        _ => {}
    });
}
pub fn destroy(app: &AppHandle) {
    state(app, Inner::clear);
    if let Some(w) = app.get_webview_window(LABEL) {
        hide(&w);
        let _ = w.destroy();
    }
}

#[tauri::command]
pub fn floating_tasks_sync(app: AppHandle, snapshot: Snapshot) -> Result<()> {
    if !snapshot.valid() {
        return Err("后台任务摘要无效".into());
    }
    let (wanted, ready, view) = state(&app, |s| {
        s.update(snapshot);
        (s.wanted(), s.ready, s.view())
    });
    if let Some(w) = app.get_webview_window(LABEL) {
        if !wanted {
            hide(&w);
        }
        if ready {
            app.emit_to(LABEL, "floating-tasks:state", view)
                .map_err(|e| e.to_string())?;
        }
    }
    if wanted {
        schedule(app);
    }
    Ok(())
}
#[tauri::command]
pub fn floating_tasks_ready(app: AppHandle) -> Value {
    let (view, wanted) = state(&app, |s| {
        s.ready = true;
        (s.view(), s.wanted())
    });
    if wanted {
        if let (Some(w), Some(main)) = (
            app.get_webview_window(LABEL),
            app.get_webview_window("main"),
        ) {
            if background(&main) {
                show_no_activate(&w);
            }
        }
    }
    view
}
#[tauri::command]
pub fn floating_tasks_set_mode(
    window: WebviewWindow,
    mode: String,
    width: f64,
    height: f64,
) -> Result<()> {
    let (w, h) = dimensions(&mode, width, height)?;
    place(&window, false, w, h).map_err(|e| e.to_string())?;
    state(window.app_handle(), |s| s.saved.mode = mode);
    defer_save(window.app_handle().clone());
    Ok(())
}
#[tauri::command]
pub fn floating_tasks_focus_main(
    window: WebviewWindow,
    source_id: Option<String>,
    task_id: Option<String>,
) -> Result<()> {
    let app = window.app_handle();
    if !state(app, |s| {
        s.snapshot.tasks.iter().any(|t| {
            source_id.as_ref().is_none_or(|v| v == &t.source_id)
                && task_id.as_ref().is_none_or(|v| v == &t.task_id)
        })
    }) {
        return Err("任务已失效".into());
    }
    let main = app.get_webview_window("main").ok_or("主窗已关闭")?;
    hide(&window);
    main.unminimize()
        .and_then(|_| main.show())
        .and_then(|_| main.set_focus())
        .map_err(|e| e.to_string())?;
    app.emit_to(
        "main",
        "floating-tasks:action",
        json!({"action":"open","sourceId":source_id,"taskId":task_id}),
    )
    .map_err(|e| e.to_string())
}
#[tauri::command]
pub fn floating_tasks_dismiss(
    window: WebviewWindow,
    signature: String,
    clear_done: bool,
) -> Result<()> {
    let app = window.app_handle();
    let clear = state(app, |s| {
        if signature != s.snapshot.signature {
            return Err("任务摘要已变化");
        }
        s.dismissed = Some(signature);
        Ok(clear_done && s.snapshot.done())
    })?;
    hide(&window);
    if clear {
        app.emit_to(
            "main",
            "floating-tasks:action",
            json!({"action":"dismiss","sourceId":null,"taskId":null}),
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
pub fn floating_tasks_save_position(window: WebviewWindow) -> Result<()> {
    save(&window)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Snapshot {
        serde_json::from_value(json!({"theme":"dark","signature":"a","tasks":[{"sourceId":"erp-matching","taskId":"t","kind":"running","title":"合成任务","progress":43}]})).unwrap()
    }
    #[test]
    fn bounded_input() {
        let mut s = sample();
        assert!(s.valid());
        s.tasks[0].progress = Some(101);
        assert!(!s.valid());
        s = sample();
        s.tasks[0].source_id = "a\nb".into();
        assert!(!s.valid());
        s = sample();
        s.tasks[0].title = "图".repeat(257);
        assert!(!s.valid());
        s = sample();
        s.tasks[0].kind = "invalid".into();
        assert!(!s.valid());
        s = sample();
        s.theme = "blue".into();
        assert!(!s.valid());
        s = sample();
        s.tasks = vec![s.tasks[0].clone(); 9];
        assert!(!s.valid());
    }
    #[test]
    fn narrow_commands_and_capability() {
        let c: Value =
            serde_json::from_str(include_str!("../capabilities/floating-tasks.json")).unwrap();
        assert_eq!(c["windows"], json!([LABEL]));
        assert_eq!(
            c["permissions"],
            json!([
                "core:default",
                "core:window:allow-start-dragging",
                "core:window:allow-outer-position",
                "core:window:allow-set-size",
                "core:window:allow-hide",
                "core:window:allow-close",
                "core:window:allow-destroy"
            ])
        );
        for label in ["main", LABEL, "other"] {
            assert_eq!(allowed(label, "floating_tasks_sync"), label == "main");
            for cmd in [
                "ready",
                "set_mode",
                "dismiss",
                "focus_main",
                "save_position",
            ] {
                assert_eq!(
                    allowed(label, &format!("floating_tasks_{cmd}")),
                    label == LABEL
                );
            }
        }
        for cmd in [
            "detail_lab",
            "nas_identity_request",
            "erp_session_request",
            "company_employee_auth",
        ] {
            assert!(!allowed(LABEL, cmd));
        }
    }
    #[test]
    fn geometry() {
        assert_eq!(dimensions("compact", 5., 500.).unwrap(), (220., 360.));
        assert!(dimensions("expanded", f64::NAN, 80.).is_err());
        assert!(dimensions("other", 220., 60.).is_err());
        assert_eq!(clamp_axis(-1920, 1920, 400, 1.5, None), -430);
        assert_eq!(clamp_axis(-1920, 1920, 400, 1.5, Some(-3000)), -1890);
        assert_eq!(clamp_axis(0, 1040, 300, 1., Some(956 + 64 - 300)), 720);
        assert_eq!(clamp_axis(0, 42, 42, 2., None), 0);
    }
    #[test]
    fn focus_dismiss_generation_and_logout() {
        let mut s = Inner::default();
        s.update(sample());
        assert!(s.wanted());
        let ticket = s.generation;
        s.dismissed = Some("a".into());
        assert!(!s.wanted());
        s.foreground();
        assert_ne!(ticket, s.generation);
        assert!(s.wanted());
        s.snapshot.tasks[0].kind = "done".into();
        s.dismissed = Some("a".into());
        s.foreground();
        assert!(!s.wanted());
        let mut attention = sample();
        attention.tasks[0].kind = "attention".into();
        attention.attention_signature = "new".into();
        s.update(attention);
        assert!(s.wanted());
        s.ready = true;
        let epoch = s.session;
        s.clear();
        assert!(!s.ready && !s.wanted());
        assert_ne!(epoch, s.session);
    }
}
