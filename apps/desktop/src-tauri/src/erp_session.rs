// 常驻 ERP 进程的请求会话：串行交换带编号的 JSON，凭据交给辅助进程处理，退出时回收进程。
use crate::erp_runtime::{self, ProcessGuard};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    sync::Mutex,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionInput {
    action: String,
    domain: Option<String>,
    username: Option<String>,
    password: Option<String>,
    cookie: Option<String>,
    sku: Option<String>,
    settings: Option<Value>,
    remember: Option<bool>,
    payload: Option<Value>,
}

#[derive(Default)]
pub struct ErpSessionState {
    worker: Mutex<Option<Worker>>,
    cost_worker: Mutex<Option<Worker>>,
    nas_read: Mutex<()>,
    vault: std::sync::OnceLock<std::path::PathBuf>,
}

struct Worker {
    _guard: ProcessGuard,
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Worker {
    // 启动常驻 worker 并建立独立管道；凭据文件位置仅由宿主初始化传入。
    async fn spawn(vault: Option<&std::path::PathBuf>, cost: bool, selected_read_vault: Option<&std::path::Path>) -> Result<Self, String> {
        let data_dir = vault
            .and_then(|path| path.parent())
            .ok_or("ERP_RUNTIME_UNAVAILABLE: 本机数据目录尚未配置")?;
        // 在阻塞线程读取签名通道，避免下载占住异步请求线程；匹配、回执和 Excel 保持原运行时。
        #[cfg(feature = "local-erp-sql")]
        let inventory = selected_read_vault.is_some();
        #[cfg(not(feature = "local-erp-sql"))]
        let inventory = false;
        let root = data_dir.to_owned();
        let mut command = tokio::task::spawn_blocking(move || {
            #[cfg(feature = "local-erp-sql")]
            if inventory {
                return erp_runtime::nas_inventory_command(&root);
            }
            let _ = inventory;
            if cost { erp_runtime::cost_command(&root) } else { erp_runtime::command(&root) }
        }).await.map_err(|_| "ERP 组件准备未完成")??;
        // 所有 ERP worker 共用本机操作锁和回执；路径由宿主固定，页面不得指定。
        command.env("DIYTOOLS_ERP_OPERATIONS",data_dir.join("runtime").join("erp-matching"));
        command.env_remove("DIYTOOLS_SQL_VAULT");
        if let Some(vault) = selected_read_vault.or_else(||vault.filter(|_|!cost).map(|path|path.as_path())) {
            command.env("DIYTOOLS_SQL_VAULT", vault);
        }
        let mut child = command
            .arg("--serve")
            .spawn()
            .map_err(|_| "无法启动 ERP 辅助程序")?;
        let guard = ProcessGuard::attach(&child)?;
        let input = child.stdin.take().ok_or("无法建立 ERP 请求通道")?;
        let output = BufReader::new(child.stdout.take().ok_or("无法建立 ERP 响应通道")?);
        Ok(Self {
            _guard: guard,
            _child: child,
            input,
            output,
        })
    }

    // 按换行交换单条响应并限制字节数，截断或未结束响应不能当作成功结果。
    async fn exchange(&mut self, bytes: &[u8], maximum: usize) -> Result<Value, String> {
        self.input
            .write_all(bytes)
            .await
            .map_err(|_| "ERP 请求通道已关闭")?;
        self.input.flush().await.map_err(|_| "ERP 请求通道已关闭")?;
        let mut response = Vec::new();
        (&mut self.output)
            .take(maximum as u64 + 1)
            .read_until(b'\n', &mut response)
            .await
            .map_err(|_| "ERP 响应通道已关闭")?;
        if response.len() > maximum || response.last() != Some(&b'\n') {
            return Err("ERP 响应超出限制或连接已断开".into());
        }
        serde_json::from_slice(&response).map_err(|_| "ERP 返回格式无效".into())
    }
}

impl ErpSessionState {
    // 凭据存储路径只允许初始化一次，不能由后续页面请求切换。
    pub fn configure_vault(&self, path: std::path::PathBuf) -> Result<(), String> {
        self.vault
            .set(path)
            .map_err(|_| "本机凭据目录已经配置".into())
    }

    pub(crate) fn data_dir(&self) -> Result<&std::path::Path, String> {
        self.vault.get().and_then(|path| path.parent()).ok_or_else(|| "本机数据目录尚未就绪".into())
    }

    // 先阻止本进程新请求，再取得 Python 同一文件的操作系统锁，覆盖后台任务和其他宿主进程。
    pub(crate) async fn when_idle<T>(&self, stop: bool, operation: impl FnOnce(&std::path::Path) -> Result<T, String>) -> Result<T, String> {
        let busy = "ERP 正在处理匹配或读取任务，请等待完成后重试。";
        let _nas = self.nas_read.try_lock().map_err(|_| busy)?;
        let mut worker = self.worker.try_lock().map_err(|_| busy)?;
        let mut cost_worker = self.cost_worker.try_lock().map_err(|_| busy)?;
        let data = self.data_dir()?;
        let _gate = crate::updater::component::operation_lock(data)?;
        if stop {
            Self::finish_worker(worker.take()).await;
            Self::finish_worker(cost_worker.take()).await;
        }
        operation(data)
    }

    // 关闭输入通知 PyInstaller 正常卸载文件，超时由作业对象兜底。
    async fn finish_worker(worker: Option<Worker>) {
        if let Some(Worker { _guard, mut _child, input, output }) = worker {
            drop(input);
            drop(output);
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), _child.wait()).await;
            drop(_guard);
        }
    }

    // 独立主程序同一数据目录下按部署及成员分开保存；页面不能提供路径。
    pub(crate) fn nas_scope_dir(&self, scope: &str) -> Result<std::path::PathBuf, String> {
        if scope.len()!=64||!scope.bytes().all(|byte|byte.is_ascii_hexdigit()) {return Err("本机连接范围无效".into());}
        let root=self.vault.get().and_then(|path|path.parent()).ok_or("本机数据目录尚未配置")?.join("nas-erp-connections");
        let directory=root.join(scope);
        for path in [&root,&directory] {
            if let Ok(entry)=std::fs::symlink_metadata(path) {
                if !entry.file_type().is_dir() {return Err("独立连接目录无效".into());}
                #[cfg(windows)]
                { use std::os::windows::fs::MetadataExt; if entry.file_attributes()&0x400!=0{return Err("独立连接目录不能是链接".into());} }
            }
        }
        Ok(directory)
    }

    pub(crate) async fn nas_form_request(&self, scope:&str, mut input:Value) -> Result<Value,String> {
        let action=input["action"].as_str().ok_or("本机连接操作无效")?;
        if !matches!(action,"sql_read_nas"|"sql_read_nas_form"|"sql_credentials_status"|"sql_credentials_clear") {
            return Err("本机连接操作无效".into());
        }
        let maximum=if action.starts_with("sql_read_"){32*1024*1024}else{64*1024};
        let _slot=self.nas_read.try_lock().map_err(|_|"ERP 正在处理请求，请稍后重试")?;
        let id=uuid::Uuid::new_v4().to_string();input["id"]=json!(id);
        let mut bytes=serde_json::to_vec(&input).map_err(|_|"ERP 请求格式无效")?;
        if bytes.len()>64*1024{return Err("ERP 请求超过 64 KiB 限制".into());}
        bytes.push(b'\n');
        let vault=self.nas_scope_dir(scope)?.join("sql-credentials.dpapi.json");
        if std::fs::symlink_metadata(&vault).is_ok_and(|value|value.file_type().is_symlink()){
            return Err("独立连接文件不能是链接".into());
        }
        let mut worker=Worker::spawn(self.vault.get(),false,Some(&vault)).await?;
        let reply=tokio::time::timeout(std::time::Duration::from_secs(75),worker.exchange(&bytes,maximum))
            .await.map_err(|_|"ERP 只读查询超时，请检查公司网络后重试。")??;
        unpack_response(reply,&id)
    }

    // SQL 入口只开放读取和本机凭据管理，拒绝辅助程序的其他动作。
    pub(crate) async fn sql_request(&self, input: Value) -> Result<Value, String> {
        let input: SessionInput = serde_json::from_value(input).map_err(|_| "SQL 请求字段无效")?;
        if !["sql_cost_file", "nas_quotation_file", "sql_read", "sql_read_nas", "sql_credentials_load", "sql_credentials_clear"]
            .contains(&input.action.as_str())
        {
            return Err("不支持此 SQL 操作".into());
        }
        self.request(input).await
    }

    // 被显式选中的封套只交给一个短期只读查询进程，普通 SQL 保存/清除仍使用本程序路径。
    pub(crate) async fn nas_read_selected_vault(&self, path: &std::path::Path) -> Result<Value, String> {
        if !path.is_absolute() || path.file_name().and_then(|name|name.to_str()) != Some("sql-credentials.dpapi.json") || !path.is_file() {
            return Err("请选择工作台已保存的 sql-credentials.dpapi.json。".into());
        }
        let _slot=self.nas_read.try_lock().map_err(|_|"ERP 正在处理请求，请稍后重试")?;
        let id=uuid::Uuid::new_v4().to_string();
        let mut bytes=serde_json::to_vec(&json!({"id":id,"action":"sql_read_nas"})).map_err(|_|"ERP 请求格式无效")?;
        bytes.push(b'\n');
        let mut worker=Worker::spawn(self.vault.get(),false,Some(path)).await?;
        let response=tokio::time::timeout(std::time::Duration::from_secs(75),worker.exchange(&bytes,32*1024*1024))
            .await.map_err(|_|"ERP 只读查询超时，请检查公司网络后重试。")??;
        unpack_response(response,&id)
    }
    // 用状态与断开动作验证 worker 协议，完成后释放辅助进程。
    pub async fn offline_probe(&self) -> Result<Value, String> {
        let status = self
            .request(serde_json::from_value(json!({"action":"status"})).unwrap())
            .await?;
        let disconnected = self
            .request(serde_json::from_value(json!({"action":"disconnect"})).unwrap())
            .await?;
        self.shutdown().await;
        Ok(json!({"status": status, "disconnected": disconnected}))
    }

    // 先关闭管道让 Python 正常收尾，超时后依靠进程保护回收后代。
    pub async fn shutdown(&self) {
        for slot in [&self.worker, &self.cost_worker] {
            let mut state = slot.lock().await;
            Self::finish_worker(state.take()).await;
        }
    }
    // 串行发送带唯一编号的请求；超时、协议错误或管道失败都丢弃旧 worker。
    async fn request(&self, input: SessionInput) -> Result<Value, String> {
        if ![
            "status",
            "connect",
            "query_goods",
            "match_status", "match_detail", "match_direct", "match_preview", "match_execute", "match_recover", "match_stop", "match_clear", "match_search",
            "disconnect",
            "sql_cost_file",
            "nas_quotation_file",
            "sql_read",
            "sql_read_nas",
            "sql_credentials_load",
            "sql_credentials_clear",
        ]
        .contains(&input.action.as_str())
        {
            return Err("不支持此 ERP 操作".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let maximum = if matches!(input.action.as_str(), "sql_read" | "sql_read_nas" | "sql_cost_file" | "nas_quotation_file") {
            32 * 1024 * 1024
        } else {
            2 * 1024 * 1024
        };
        let mut request = json!({"id":id,"action":input.action});
        if let Some(payload)=input.payload {request["payload"]=payload;}
        if let Some(settings) = input.settings {
            request["settings"] = settings;
        }
        if let Some(remember) = input.remember {
            request["remember"] = Value::Bool(remember);
        }
        for (key, value) in [
            ("domain", input.domain),
            ("username", input.username),
            ("password", input.password),
            ("cookie", input.cookie),
            ("sku", input.sku),
        ] {
            if let Some(value) = value {
                request[key] = Value::String(value);
            }
        }
        let mut bytes = serde_json::to_vec(&request).map_err(|_| "ERP 请求格式无效")?;
        bytes.push(b'\n');
        if bytes.len() > if input.action.starts_with("match_"){2*1024*1024}else{64*1024} {
            return Err("ERP 请求超过 64 KiB 限制".into());
        }
        // 已有请求占用 worker 时立即返回忙碌提示，不能把两条响应交错读入同一管道。
        let file_action=matches!(input.action.as_str(),"sql_cost_file"|"nas_quotation_file");
        let mut state = (if file_action {&self.cost_worker} else {&self.worker})
            .try_lock()
            .map_err(|_| "ERP 正在处理请求，请稍后重试")?;
        if state.is_none() {
            *state = Some(Worker::spawn(self.vault.get(),file_action,None).await?);
        }
        let response = tokio::time::timeout(
            std::time::Duration::from_secs(75),
            state.as_mut().unwrap().exchange(&bytes, maximum),
        )
        .await;
        let response = match response {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                *state = None;
                return Err(error);
            }
            Err(_) => {
                *state = None;
                return Err("ERP 请求超时，连接已断开，请重新登录。".into());
            }
        };
        // 请求编号和成功标记必须同时匹配，否则断开会话以免把旧响应当成本次结果。
        if response["id"] != id || !response["ok"].is_boolean() {
            *state = None;
            return Err("ERP 响应校验失败，连接已断开。".into());
        }
        unpack_response(response,&id)
    }
}

// 只接受固定协议和白名单错误；不回传辅助程序的任意错误正文。
fn unpack_response(response: Value, id: &str) -> Result<Value,String> {
        if response["id"] != id || !response["ok"].is_boolean() {
            return Err("ERP 响应校验失败，连接已断开。".into());
        }
        if response["ok"] == true {
            return response
                .get("result")
                .filter(|value| value.is_object())
                .cloned()
                .ok_or("ERP 返回结果无效".into());
        }
        // The worker's error code is trusted; never forward arbitrary exception/message text.
        Err(match response["error"]["code"].as_str().unwrap_or("") {
            // 旧组件不认识清理动作时，页面按任务编号在本机忽略旧回执。
            "UNKNOWN_ACTION" => "不支持此 ERP 操作",
            "AUTH_FAILED" => "ERP 登录失败，请核对账号密码或 Cookie。",
            "NOT_CONNECTED" => "请先连接 ERP。",
            "ERP_NOT_CONFIGURED" => "本机尚未配置 ERP 服务，请先完成本机接入配置。",
            "AMBIGUOUS" => "同一 SKU 对应多个 ERP 商品，无法唯一确定。",
            "NOT_LINKED" => "该 SKU 尚未关联 ERP 商品。",
            "MISSING_CREDENTIALS" => "请填写完整账号密码或单个 _wdb Cookie。",
            "SESSION_EXPIRED" => "ERP 会话已失效，请重新登录。",
            "NETWORK_ERROR" => "ERP 网络连接失败，连接已断开，请检查公司网络并重新登录。",
            "QUERY_FAILED" => "ERP 查询失败，连接已断开，请重新登录后查询。",
            "INVALID_RESPONSE" | "INCOMPLETE_RESULTS" => "ERP 返回数据不完整，未展示不确定的结果。",
            "PACKAGE_UNAVAILABLE" => "公司 ERP 依赖不可用，请检查本机环境。",
            "ERP_OPERATION_BUSY" => "ERP 正在同步库存、读成本或匹配套餐，请等待当前操作结束。",
            "MATCH_ACTIVE" => "后台 ERP 匹配未结束，请先确认停止任务，再退出或切换账号。",
            "PREVIEW_EXPIRED" | "PREVIEW_STALE" => "匹配预览已过期或 ERP 状态已变化，请重新预览。",
            "UNSAVED_DRAFT" => "存在未保存的本地草稿，请先保存到服务端后再执行 ERP 匹配。",
            "IDENTITY_CONFLICT" | "SKU_UNAVAILABLE" => "平台店铺、SPU 或 SKU 无法唯一核验，未执行匹配。",
            "ERP_READ_FAILED" => "ERP 读取失败，请检查连接后重新预览。",
            "RECEIPT_INVALID" => "本机匹配回执无法读取，请保留文件并人工核对。",
            "INVALID_REQUEST" | "INVALID_DOMAIN" => "ERP 输入无效，请核对填写内容。",
            "TOO_MANY_RESULTS" | "OUTPUT_TOO_LARGE" => "ERP 返回结果超出本次查询限制。",
            "SQL_CONNECTION" => "数据库连接失败，请核对公司网络和连接设置。本机数据未改动。",
            "SQL_TIMEOUT" => "数据库查询超时，请稍后重新读取。本机数据未改动。",
            "SQL_CERTIFICATE" => "数据库证书校验失败；公司使用自签证书时可选择信任服务器证书。",
            "SQL_DATABASE" => "数据库不存在或无权打开，请填写实际数据库名。",
            "SQL_LOGIN" => "数据库登录失败，请核对只读账号和密码。",
            "SQL_SCHEMA" => "缺少库存视图、字段或只读查询权限。",
            "SQL_SETTINGS" => "请填写有效的服务器、端口、数据库、只读账号和密码。",
            "SQL_INVALID_DATA" | "SQL_INVALID_RESPONSE" => {
                "数据库返回数据不完整或存在无效字段，原数据已保留。"
            }
            "SQL_TOO_MANY_RESULTS" => "数据库返回超过 100000 行，已拒收截断结果。",
            "SQL_CREDENTIALS" | "SQL_CREDENTIALS_FAILED" => {
                "无法读取或保存本机加密连接，请重新填写后重试。"
            }
            "SQL_CREDENTIALS_UNAVAILABLE" => "当前环境无法使用本机加密连接存储。",
            "SQL_CREDENTIALS_NOT_SAVED" => "这个程序没有保存 ERP 连接。可点“选用已保存的 ERP 连接”，选择当前 Windows 用户在原工作台保存的连接。",
            "QUOTATION_FILE_ERROR" => "无法读取英特尔维护表，请核对文件与综合表列。",
            "COST_FILE_ERROR" => "无法读取含税成本表，请核对文件与库存数据列。",
            _ => "ERP 请求未完成，请检查输入和公司网络后重试。",
        }
        .into())
}

#[tauri::command]
// 页面 ERP 会话入口不接受 SQL 动作，SQL 必须经过专用预览及确认通路。
pub async fn erp_session_request(
    state: tauri::State<'_, ErpSessionState>,
    runtime: tauri::State<'_, std::sync::Arc<crate::cloud_native::CloudRuntime>>,
    input: SessionInput,
) -> Result<Value, String> {
    if !["status","connect","query_goods","disconnect","match_status","match_detail","match_direct","match_preview","match_execute","match_recover","match_stop","match_clear","match_search"].contains(&input.action.as_str()) {
        return Err("SQL 操作请通过 ERP 同步入口使用。".into());
    }
    if cfg!(feature = "company-workbench-acceptance") {
        return Err("完整测试版的 ERP 入口只提供公司库存查询".into());
    }
    // ERP 匹配走独立辅助程序。发起、重跑和清理前核验运营身份，状态和停止保留原离线处理。
    if input.action.starts_with("match_") && !matches!(input.action.as_str(), "match_status" | "match_stop") {
        crate::cloud_native::require_erp_matching_operator(runtime.inner().clone()).await?;
    }
    state.request(input).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires locally installed optional ERP worker"]
    fn worker_status_disconnect_and_forbidden_action() {
        tauri::async_runtime::block_on(async {
            let state = ErpSessionState::default();
            // 离线探针只绑定独立示例目录，不读取当前使用版保存的 SQL 或服务配置。
            state
                .configure_vault(
                    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                        .join("../../../sandbox/erp-portable-tests/sql-test.dpapi.json"),
                )
                .unwrap();
            for action in ["status", "disconnect"] {
                let result = state
                    .request(serde_json::from_value(json!({"action":action})).unwrap())
                    .await
                    .unwrap();
                assert_eq!(result["connected"], false);
                assert_eq!(result["package_version"], "external-adapter");
            }
            assert!(
                state
                    .request(serde_json::from_value(json!({"action":"write"})).unwrap())
                    .await
                    .is_err()
            );
            assert!(
                state
                    .request(
                        serde_json::from_value(
                            json!({"action":"query_goods","sku":"offline-probe"})
                        )
                        .unwrap()
                    )
                    .await
                    .is_err()
            );
            state.shutdown().await;
        });
    }
}
