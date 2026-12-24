//! 独立价格窗与主窗共用 NAS 原生通道，跨窗关闭须由子窗验证编辑状态。
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use tokio::sync::oneshot;

type CloseReply = (String, oneshot::Sender<Option<String>>);

pub const LABEL: &str = "price-profit";
#[derive(Default)]
pub struct PriceWindowState {
    shop: Mutex<Option<String>>,
    opening: Arc<tokio::sync::Mutex<()>>,
    generation: AtomicU64,
    close_reply: Mutex<Option<CloseReply>>,
}

fn valid_shop(shop: &str) -> bool {
    matches!(shop, "intel" | "gigabyte" | "jonsbo")
}
fn valid_id(id: &str) -> bool {
    // NAS 使用 JavaScript 字符串长度（UTF-16 码元）；合法中文链接键不能按 UTF-8 字节截断。
    !id.is_empty()
        && id.encode_utf16().count() <= 256
        && !matches!(id, "." | "..")
        && !id.bytes().any(|b| b.is_ascii_control())
}

// WebView 的 capability 限制插件调用；业务命令还须单独按窗口收窄。
pub fn child_command_allowed(command: &str) -> bool {
    if cfg!(feature="dingtalk-project-test") && command=="cq360_inventory_page" { return true; }
    matches!(
        command,
        "price_window_shop" | "focus_main_and_locate" | "price_window_close_reply"
            | "broadcast_workbench_updated" | "nas_native_request" | "nas_cancel_startup" | "nas_upload_request"
            | "nas_erp_read" | "erp_session_request" | "erp_runtime_check" | "erp_runtime_install"
            | "workbench_save_file" | "workbench_export_folder"
            | "lite_maintenance_status" | "lite_maintenance_pick_file" | "lite_maintenance_read"
            | "lite_maintenance_verify" | "lite_maintenance_publish" | "lite_maintenance_sales_settle" | "lite_maintenance_open"
    )
}

// 核对实例只保留原生 NAS 读取、认证、取消与关窗。其上传入口返回传输层的明确只读错误。
fn saved_sku_audit_command_allowed(command: &str) -> bool {
    matches!(command, "nas_native_request" | "nas_cancel_startup" | "nas_identity_request"
        | "nas_upload_request" | "nas_connection_settings" | "close_price_profit_window")
}

pub fn guard_commands(
    handler: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        #[cfg(all(windows, any(feature="dingtalk-project-test",feature="company-nas-client")))]
        if crate::dingtalk_preview::is_employee_view(invoke.message.webview().label()) {
            invoke.resolver.reject("公司入口预览无本机业务权限");
            return true;
        }
        // 员工预览的拒绝规则优先。浮窗不得借用主窗业务命令，其他子窗不得操纵浮窗。
        if !crate::floating_tasks_window::allowed(invoke.message.webview().label(), invoke.message.command()) {
            invoke.resolver.reject("当前窗口不支持此原生操作");
            return true;
        }
        // FF07 专用宿主只开放员工认证和单次试验；启动设置由原生入口单独校验。
        #[cfg(feature="ff07-company-trial")]
        if !matches!(invoke.message.command(), "company_employee_auth"|"nas_native_request") {
            invoke.resolver.reject("FF07_NO_WORKBENCH_ACCESS");
            return true;
        }
        #[cfg(feature="dingtalk-project-test")]
        if matches!(invoke.message.command(),
            "updater_check"|"updater_download"|"updater_install"|"updater_recovery_status"|
            "updater_access_status"|"updater_access_save"|"updater_access_clear"|
            "erp_runtime_check"|"erp_runtime_install"|"erp_session_request"|
            "lite_maintenance_pick_file"|"lite_maintenance_open"|"lite_maintenance_read"|
            "lite_maintenance_verify"|"lite_maintenance_publish"){
            invoke.resolver.reject("钉钉测试版只使用独立样本，外部连接和正式表格入口已停用");
            return true;
        }
        if crate::cloud_native::saved_sku_audit_requested()
            && !saved_sku_audit_command_allowed(invoke.message.command())
        {
            invoke.resolver.reject("SAVED_SKU_AUDIT_READ_ONLY");
            return true;
        }
        if invoke.message.webview().label() == LABEL
            && !child_command_allowed(invoke.message.command())
        {
            invoke.resolver.reject("独立价格窗不支持此原生操作");
            return true;
        }
        handler(invoke)
    }
}

#[tauri::command]
pub async fn open_price_profit_window(
    app: AppHandle,
    shop: String,
    state: State<'_, PriceWindowState>,
) -> Result<(), String> {
    if !valid_shop(&shop) {
        return Err("店铺无效".into());
    }
    #[cfg(feature="dingtalk-project-test")]
    {
        let runtime=app.state::<std::sync::Arc<crate::cloud_native::CloudRuntime>>().inner().clone();
        crate::cloud_native::require_test_permission(runtime,shop.clone(),"cost").await?;
    }
    let generation = state.generation.load(Ordering::SeqCst);
    let _opening = state.opening.try_lock().map_err(|_| "工作台正在处理窗口或账号切换，请稍后再打开价格窗。")?;
    if generation != state.generation.load(Ordering::SeqCst)
        || app.get_webview_window("main").is_none()
    {
        return Err("主窗已退出或账号已切换".into());
    }
    // 窗口创建依赖 UI 线程；不跨构造调用持有读取店铺用的同步锁。
    *state.shop.lock().map_err(|_| "独立价格窗状态不可用")? = Some(shop.clone());
    if let Some(window) = app.get_webview_window(LABEL) {
        window
            .unminimize()
            .and_then(|_| window.set_focus())
            .map_err(|e| e.to_string())?;
        return window
            .emit_to(LABEL, "price-profit:shop", shop)
            .map_err(|e| e.to_string());
    }
    let url = WebviewUrl::App(format!("index.html?view=price-profit&shop={shop}").into());
    let builder = WebviewWindowBuilder::new(&app, LABEL, url);
    #[cfg(all(windows, feature="dingtalk-project-test"))]
    let builder = crate::dingtalk_preview::local_view(builder).map_err(|error|error.to_string())?;
    let child = builder.title("价格与利润 · 独立窗口")
        .inner_size(1360., 860.)
        .min_inner_size(960., 640.)
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| e.to_string())?;
    if generation != state.generation.load(Ordering::SeqCst) {
        child.destroy().map_err(|e| e.to_string())?;
        return Err("主窗已退出或账号已切换".into());
    }
    Ok(())
}

#[tauri::command]
pub fn price_window_shop(state: State<'_, PriceWindowState>) -> Result<Option<String>, String> {
    Ok(state.shop.lock().map_err(|_| "独立价格窗状态不可用")?.clone())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Locate {
    shop: String,
    link_id: String,
    configuration_id: Option<String>,
    actor: (String, String),
}
impl Locate {
    fn valid(&self) -> bool {
        valid_shop(&self.shop)
            && valid_id(&self.link_id)
            && self.configuration_id.as_deref().is_none_or(valid_id)
            && valid_id(&self.actor.0)
            && valid_id(&self.actor.1)
    }
}
#[tauri::command]
pub async fn focus_main_and_locate(
    app: AppHandle,
    window: WebviewWindow,
    payload: Locate,
) -> Result<(), String> {
    if window.label() != LABEL || !payload.valid() {
        return Err("定位目标无效".into());
    }
    let main = app.get_webview_window("main").ok_or("主窗口已关闭")?;
    main.unminimize()
        .and_then(|_| main.set_focus())
        .and_then(|_| main.emit_to("main", "workbench:locate", payload))
        .map_err(|e| e.to_string())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkbenchUpdate {
    shop: String,
    shared: bool,
    kind: String,
    ids: Vec<String>,
    // 旧窗口消息可以只带 ID，接收窗随后读取权威详情。
    #[serde(skip_serializing_if = "Option::is_none")]
    scope: Option<[String; 3]>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    versions: Vec<ConfigurationUpdate>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ConfigurationUpdate {
    configuration_id: String,
    version: String,
}

#[tauri::command]
pub fn broadcast_workbench_updated(
    app: AppHandle,
    window: WebviewWindow,
    update: WorkbenchUpdate,
) -> Result<(), String> {
    if !valid_shop(&update.shop) || !valid_id(&update.kind) || update.ids.len() > 4096
        || !update.ids.iter().all(|id| valid_id(id))
        || update
            .scope
            .as_ref()
            .is_some_and(|scope| !scope.iter().all(|id| valid_id(id)))
        || update.versions.len() > 4096
        || !update.versions.iter().all(|row| {
            valid_id(&row.configuration_id)
                && row.version.len() <= 19
                && !row.version.starts_with('0')
                && !row.version.is_empty()
                && row.version.bytes().all(|byte| byte.is_ascii_digit())
        })
    {
        return Err("工作台变更摘要无效".into());
    }
    let destination = if window.label() == LABEL { "main" } else { LABEL };
    if let Some(other) = app.get_webview_window(destination) {
        other.emit_to(destination, "workbench:data-updated", update)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn price_window_close_reply(
    window: WebviewWindow,
    state: State<'_, PriceWindowState>,
    nonce: String,
    blocked: Option<String>,
) -> Result<bool, String> {
    if window.label() != LABEL {
        return Err("关闭回执必须来自独立价格窗".into());
    }
    let mut reply = state.close_reply.lock().map_err(|_| "价格窗关闭状态不可用")?;
    if reply.as_ref().is_none_or(|(expected, _)| expected != &nonce) {
        return Ok(false);
    }
    let (_, sender) = reply.take().unwrap();
    Ok(sender.send(blocked).is_ok())
}

// 主窗退出、更新或换号之前，请子窗冻结输入并核验草稿；超时保留子窗。
pub async fn prepare_close(app: &AppHandle) -> Result<tokio::sync::OwnedMutexGuard<()>, String> {
    let state = app.state::<PriceWindowState>();
    let lifecycle = state.opening.clone().lock_owned().await;
    state.generation.fetch_add(1, Ordering::SeqCst);
    let Some(child) = app.get_webview_window(LABEL) else { return Ok(lifecycle); };
    let (sender, receiver) = oneshot::channel();
    let nonce = uuid::Uuid::new_v4().to_string();
    let error = "独立价格窗未能确认关闭，请检查该窗口后重试。";
    *state.close_reply.lock().map_err(|_| error)? = Some((nonce.clone(), sender));
    let reply = if child.emit_to(LABEL, "price-profit:before-close", &nonce).is_ok() {
        tokio::time::timeout(std::time::Duration::from_secs(5), receiver)
            .await.ok().and_then(Result::ok)
    } else { None };
    state.close_reply.lock().map_err(|_| error)?.take();
    // 未经当前身份过渡的新开窗请求不能接在本次关闭之后重建旧编辑器。
    state.generation.fetch_add(1, Ordering::SeqCst);
    let Some(child) = app.get_webview_window(LABEL) else { return Ok(lifecycle); };
    match reply {
        Some(None) => {
            let result = child.destroy().map_err(|e| e.to_string());
            if result.is_err() { let _ = child.emit_to(LABEL, "price-profit:close-cancelled", nonce); }
            result.map(|()| lifecycle)
        }
        reason => {
            let _ = child.emit_to(LABEL, "price-profit:close-cancelled", nonce);
            let _ = child.unminimize().and_then(|_| child.set_focus());
            Err(reason.flatten().unwrap_or_else(|| error.into()))
        }
    }
}

#[tauri::command]
pub async fn close_price_profit_window(app: AppHandle) -> Result<(), String> {
    prepare_close(&app).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn data_update_keeps_old_message_and_round_trips_configuration_versions() {
        let legacy = serde_json::json!({"shop":"intel","shared":false,"kind":"configurations","ids":["配置1"]});
        let decoded: WorkbenchUpdate = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), legacy);

        let mut confirmed = legacy;
        confirmed["scope"] = serde_json::json!(["endpoint", "workspace", "operator"]);
        confirmed["versions"] = serde_json::json!([{"configuration_id":"配置1","version":"9007199254740993"}]);
        let decoded: WorkbenchUpdate = serde_json::from_value(confirmed.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), confirmed);
    }

    #[test]
    fn floating_child_is_separate_from_price_editor() {
        use crate::floating_tasks_window::allowed;
        assert!(!allowed(LABEL, "floating_tasks_sync"));
        assert!(!allowed(LABEL, "floating_tasks_ready"));
        assert!(!allowed("floating-tasks", "price_window_shop"));
        assert!(allowed(LABEL, "price_window_shop"));
    }

    #[test]
    fn price_window_has_editor_commands_and_no_identity_or_system_management() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/price-profit.json")).unwrap();
        assert_eq!(cap["windows"], serde_json::json!([LABEL]));
        for permission in ["core:default", "core:window:allow-close", "core:window:allow-destroy", "opener:default"] {
            assert!(cap["permissions"].as_array().unwrap().iter().any(|item| item == permission));
        }
        for command in ["nas_native_request", "nas_cancel_startup", "broadcast_workbench_updated", "lite_maintenance_publish", "focus_main_and_locate"] {
            assert!(child_command_allowed(command));
        }
        for command in ["nas_identity_request", "updater_install", "nas_connection_save", "close_price_profit_window", "workbench_request"] {
            assert!(!child_command_allowed(command));
        }
    }
    #[test]
    fn saved_sku_audit_ipc_only_exposes_nas_identity_read_and_close() {
        for command in ["nas_native_request", "nas_identity_request", "nas_cancel_startup", "close_price_profit_window",
            "nas_upload_request"] {
            assert!(saved_sku_audit_command_allowed(command));
        }
        for command in ["nas_erp_read", "erp_session_request", "sql_sync_request", "cloud_native_json_request",
            "workbench_request", "lite_maintenance_publish", "lite_maintenance_sales_settle", "agent_permissions_set",
            "nas_connection_save", "updater_install", "workbench_save_file"] {
            assert!(!saved_sku_audit_command_allowed(command));
        }
    }

    #[test]
    fn locate_payload_requires_scoped_identifiers() {
        let mut locate = Locate {
            shop: "intel".into(),
            link_id: "链接一".into(),
            configuration_id: None,
            actor: ("ws".into(), "u".into()),
        };
        assert!(locate.valid());
        locate.link_id = "链".repeat(256);
        assert!(locate.valid());
        locate.link_id.push('接');
        assert!(!locate.valid());
        locate.link_id = "链接一".into();
        locate.configuration_id = Some("".into());
        assert!(!locate.valid());
        locate.configuration_id = None;
        locate.shop = "unknown".into();
        assert!(!locate.valid());
    }
}
