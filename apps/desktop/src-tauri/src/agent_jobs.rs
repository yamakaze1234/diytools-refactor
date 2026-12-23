//! 原生 Agent 只持久化排队回执；业务操作交给已连接的工作台界面。
use crate::workbench_store::WorkbenchStore;
use diytools_agent_core::AgentError;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const MAX_JOBS: usize = 1000;
pub(crate) const DATA_EXPORT_NAS_REQUIRED: &str = "全量数据导出需要三店工作台";
mod categories;
mod inventory;
pub(crate) mod steps;
// 批量配置计划包含完整前后快照及导图上下文，32MiB 无法容纳真实批次的完成回执。
// 仍保留有界容量和全部幂等回执，不以删除旧任务绕过限制。
const MAX_BYTES: usize = 256 * 1024 * 1024;
const UI_LEASE: Duration = Duration::from_secs(30);
const PLAN_TTL_MS: u64 = 30 * 60 * 1000;
type Result<T> = std::result::Result<T, AgentError>;
fn error(code: &str, message: impl Into<String>) -> AgentError {
    AgentError::new(code, message)
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Job {
    id: String,
    operation_id: String,
    method: String,
    params: Value,
    status: String,
    created_at: u64,
    updated_at: u64,
    result: Option<Value>,
    error: Option<Value>,
    plan: Option<Value>,
    #[serde(default)]
    export_context: Option<Value>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    claim_token: Option<String>,
    #[serde(default)]
    completion_hash: Option<String>,
    // 请求获得提交前放行后可能已经到达 NAS；重试先按原编号查证。
    #[serde(default)]
    nas_may_have_saved: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    steps: Vec<steps::Step>,
    // 未显式传店铺的导出和刷新也固定到入队时所在的工作台店铺。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nas_shop: Option<String>,
    // 逐张图进度只驻留内存，不为每张图重写任务日志。
    #[serde(skip)]
    progress: Option<Value>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    version: u32,
    jobs: Vec<Job>,
}
struct Runtime {
    journal: Journal,
    ready: Option<Instant>,
    session_id: Option<String>,
    active_shop: Option<String>,
    retired_sessions: std::collections::HashSet<String>,
}
pub struct AgentJobs {
    path: PathBuf,
    export_path: Option<PathBuf>,
    store: Option<WorkbenchStore>,
    runtime: Mutex<Runtime>,
}

impl AgentJobs {
    pub fn new(folder: PathBuf, store: WorkbenchStore) -> Result<Self> {
        Self::open(folder.join("agent").join("jobs.json"), Some(store))
    }

    pub fn open_nas(folder: &Path) -> Result<Self> {
        Self::open(folder.join("jobs.json"), None)
    }

    fn open(path: PathBuf, store: Option<WorkbenchStore>) -> Result<Self> {
        let mut journal = load_journal(&path)?;
        // 旧客户端会拒绝未知任务类型。普通任务日志继续保留原格式供回退使用。
        let export_path = store.is_none().then(|| path.with_file_name("data-export-jobs.json"));
        let mut migrate_exports = false;
        if let Some(exports) = &export_path {
            let export_journal = load_journal(exports)?;
            if export_journal.jobs.iter().any(|job| !is_data_export(job)) {
                return Err(error("JOBS_CORRUPT", "数据导出日志包含其他任务"));
            }
            migrate_exports = journal.jobs.iter().any(is_data_export);
            if migrate_exports {
                // 兼容开发期间的混合日志，也兼容上次迁移只完成第一份文件的情况。
                let exported: std::collections::HashSet<_> = export_journal.jobs.iter()
                    .map(|job| (&job.id, &job.operation_id))
                    .collect();
                journal.jobs.retain(|job| {
                    !is_data_export(job) || !exported.contains(&(&job.id, &job.operation_id))
                });
            }
            journal.jobs.extend(export_journal.jobs);
        }
        check_journal(&journal)?;

        let mut other_interrupted = false;
        let mut export_interrupted = false;
        for job in &mut journal.jobs {
            if job.status == "queued" || job.status == "running" {
                job.status = "interrupted".into();
                job.updated_at = now();
                job.error = Some(
                    json!({"code":"JOB_INTERRUPTED","message":"应用退出时任务未完成，可用原 operationId 重试"}),
                );
                if export_path.is_some() && is_data_export(job) {
                    export_interrupted = true;
                } else {
                    other_interrupted = true;
                }
            }
        }
        if let Some(exports) = &export_path {
            if export_interrupted || migrate_exports {
                persist(exports, &journal, is_data_export)?;
            }
            if other_interrupted || migrate_exports {
                persist(&path, &journal, |job| !is_data_export(job))?;
            }
        } else if other_interrupted {
            persist(&path, &journal, |_| true)?;
        }
        Ok(Self {
            path,
            export_path,
            store,
            runtime: Mutex::new(Runtime {
                journal,
                ready: None,
                session_id: None,
                active_shop: None,
                retired_sessions: std::collections::HashSet::new(),
            }),
        })
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Runtime>> {
        self.runtime
            .lock()
            .map_err(|_| error("JOBS_LOCK_FAILED", "任务状态锁不可用"))
    }
    fn commit(&self, runtime: &mut Runtime, journal: Journal) -> Result<()> {
        persist(&self.path, &journal, |job| self.export_path.is_none() || !is_data_export(job))?;
        runtime.journal = journal;
        Ok(())
    }
    fn commit_data_export(&self, runtime: &mut Runtime, journal: Journal) -> Result<()> {
        let path = self.export_path.as_deref()
            .ok_or_else(|| error("NAS_MODE_REQUIRED", DATA_EXPORT_NAS_REQUIRED))?;
        persist(path, &journal, is_data_export)?;
        runtime.journal = journal;
        Ok(())
    }
    pub fn dispatch(&self, method: &str, params: &Value) -> Result<Value> {
        self.dispatch_at(method, params, None)
    }
    pub fn dispatch_at(&self, method: &str, params: &Value, shop: Option<&str>) -> Result<Value> {
        // SQLite 模式只接受本机任务，全量数据导出依赖 NAS 保存快照。
        if self.store.is_some() && method == "data.export" {
            return Err(error("NAS_MODE_REQUIRED", DATA_EXPORT_NAS_REQUIRED));
        }
        if self.store.is_some() && (method == "categories.list" || steps::stepped(method) || steps::preview(method)) {
            return Err(error(
                "NAS_MODE_REQUIRED",
                "链接分类、草稿与输出源操作需要三店工作台",
            ));
        }
        validate(method, params)?;
        if self.store.is_some() && matches!(params["request"]["action"]["type"].as_str(), Some("appendActual" | "rematchActual" | "removePart" | "updateBoundErp")) {
            return Err(error("NAS_MODE_REQUIRED", "实际配件操作仅支持服务端已保存配置"));
        }
        if method == "inventory.check" {
            if self.store.is_some() {
                return Err(error("NAS_MODE_REQUIRED", "库存巡检需要三店工作台"));
            }
            if let Some(id) = params["jobId"].as_str() {
                return self.inventory_page(id, params);
            }
        }
        if self.store.is_some() && method == "export.start" && params.get("shopId").is_some() {
            return Err(error("INVALID_PARAMS", "旧版工作台导出不接收 shopId"));
        }
        let mut runtime = self.lock()?;
        if method == "jobs.status" {
            let job = runtime
                .journal
                .jobs
                .iter()
                .find(|j| {
                    params.get("jobId").and_then(Value::as_str) == Some(j.id.as_str())
                        || params
                            .get("operationId")
                            .and_then(Value::as_str)
                            .map(|s| canonical_uuid(s).ok())
                            .flatten()
                            .as_deref()
                            == Some(j.operation_id.as_str())
                })
                .ok_or_else(|| error("JOB_NOT_FOUND", "未找到任务"))?;
            return Ok(public(job));
        }
        let operation = canonical_uuid(params["operationId"].as_str().unwrap())?;
        let mut params = params.clone();
        params["operationId"] = json!(operation);
        if method == "data.export" {
            let selected = data_selection(&params)?;
            params["include"] = json!(selected.kinds());
            params["includeDeleted"] = json!(selected.deleted);
            // 默认 JSON 继续沿用旧任务的参数，允许同一 operationId 跨版本复查。
            if selected.format == DataFormat::Json {
                params.as_object_mut().unwrap().remove("format");
            }
        }
        let existing = runtime
            .journal
            .jobs
            .iter()
            .position(|j| j.operation_id == operation);
        let mut has_saved_receipt = false;
        if let Some(index) = existing {
            let job = &runtime.journal.jobs[index];
            if job.method != method || job.params != params {
                return Err(error("OPERATION_ID_CONFLICT", "operationId 已用于不同请求"));
            }
            if ["queued", "running", "succeeded"].contains(&job.status.as_str()) {
                return Ok(public(job));
            }
            // 只有 apply 可用本机保存回执恢复，导出和同步不能被本地保存误判成功。
            if method == "changes.apply" {
                if let Some(receipt) = self.receipt(&operation)? {
                    let same_live_session = job.status == "failed"
                        && runtime.session_id.is_some()
                        && job.session_id == runtime.session_id
                        && runtime.ready.is_some_and(|at| at.elapsed() < UI_LEASE);
                    if same_live_session {
                        // 原页面可能仍持有 batchPending；交给 UI 确认或只回传既有回执，不重复应用。
                        has_saved_receipt = true;
                    } else {
                        let mut journal = runtime.journal.clone();
                        let snapshot =
                            recovered_snapshot(&journal, &journal.jobs[index].params, &receipt);
                        let job = &mut journal.jobs[index];
                        job.status = "succeeded".into();
                        job.error = None;
                        job.updated_at = now();
                        job.result = Some(json!({"localSave":"saved","receipt":receipt}));
                        if let Some(result) = job.result.as_mut() {
                            result["revision"] = result["receipt"]["revision"].clone();
                            if let Some(snapshot) = snapshot {
                                result["snapshot"] = snapshot;
                            }
                        }
                        let result = public(job);
                        self.commit(&mut runtime, journal)?;
                        return Ok(result);
                    }
                }
            }
        }
        if method != "data.export" && !runtime.ready.is_some_and(|at| at.elapsed() < UI_LEASE) {
            return Err(error("UI_UNAVAILABLE", "工作台界面未连接或已停止响应"));
        }
        if method == "changes.apply" && !has_saved_receipt {
            let plan = find_plan(&runtime.journal, params["planId"].as_str().unwrap(), self.store.is_none() && existing.is_some())?;
            // 一份直接匹配计划只允许一个操作号；即使原任务已被替换也不能再次下发。
            if plan["erp"]["direct"] == true && existing.is_none() && runtime.journal.jobs.iter().any(|job|
                job.method == "changes.apply" && job.params["planId"] == params["planId"]) {
                return Err(error("OPERATION_CONFLICT", "请按原操作号查询或恢复 ERP 任务"));
            }
        }
        // 逐链保存可能已部分完成，同一计划只能以原操作号继续核对。
        if method == "categories.apply" && existing.is_none() && runtime.journal.jobs.iter().any(|j|
            j.method == method && j.params["planId"] == params["planId"]) {
            return Err(error("OPERATION_CONFLICT", "请按原操作号查询或恢复链接分类任务"));
        }
        let initial_steps = if steps::stepped(method) {
            let recovering = existing.is_some_and(|i| steps::started(&runtime.journal.jobs[i].steps));
            let plan = steps::frozen(&runtime.journal, method, &params, recovering)?;
            steps::initial(method, &operation, plan)
        } else {
            vec![]
        };
        if method == "export.start" {
            export_snapshot(&runtime.journal, &params)?;
        }
        let mut journal = runtime.journal.clone();
        let index = if let Some(index) = existing {
            index
        } else {
            if journal.jobs.len() >= MAX_JOBS {
                return Err(error(
                    "JOBS_CAPACITY",
                    "任务记录已达 1000 条；未自动删除任何回执",
                ));
            }
            journal.jobs.push(Job {
                id: Uuid::new_v4().to_string(),
                operation_id: operation,
                method: method.into(),
                params,
                status: "queued".into(),
                created_at: now(),
                updated_at: now(),
                result: None,
                error: None,
                plan: None,
                export_context: None,
                session_id: None,
                claim_token: None,
                completion_hash: None,
                nas_may_have_saved: false,
                steps: initial_steps,
                nas_shop: shop.map(str::to_owned),
                progress: None,
            });
            journal.jobs.len() - 1
        };
        let job = &mut journal.jobs[index];
        job.status = "queued".into();
        job.updated_at = now();
        job.error = None;
        job.result = None;
        job.plan = None;
        if method != "data.export" {
            job.export_context = None;
        }
        job.progress = None;
        // NAS 排队也绑定当前页面，换店或退出时不得跨页面自动执行。
        job.session_id = if self.store.is_none() && method != "data.export" {
            runtime.session_id.clone()
        } else {
            None
        };
        job.claim_token = None;
        job.completion_hash = None;
        let result = public(job);
        if method == "data.export" {
            self.commit_data_export(&mut runtime, journal)?;
        } else {
            self.commit(&mut runtime, journal)?;
        }
        Ok(result)
    }
    #[cfg(any(test, feature = "review-host"))]
    pub fn ready(&self) -> Result<()> {
        self.lock()?.ready = Some(Instant::now());
        Ok(())
    }
    // 首次握手代表新的页面会话；旧任务只标记中断，绝不自动重新执行。
    #[cfg(any(test, feature = "review-host"))]
    pub fn ready_session(&self, session: &str, connect: bool) -> Result<()> {
        self.ready_in_shop(session, connect, None)
    }
    pub fn ready_in_shop(&self, session: &str, connect: bool, shop: Option<&str>) -> Result<()> {
        let session = canonical_uuid(session)?;
        let mut runtime = self.lock()?;
        if runtime.session_id.as_deref() != Some(session.as_str()) {
            if !connect || runtime.retired_sessions.contains(&session) {
                return Err(error(
                    "UI_SESSION_STALE",
                    "工作台页面会话已变化，请重新加载",
                ));
            }
            let mut journal = runtime.journal.clone();
            let mut changed = false;
            for job in &mut journal.jobs {
                if job.method != "data.export"
                    && (job.status == "running" || (self.store.is_none() && job.status == "queued"))
                {
                    job.status = "interrupted".into();
                    job.updated_at = now();
                    job.progress = None;
                    job.error = Some(
                        json!({"code":"UI_RELOADED","message":"工作台页面已重新加载；请用原 operationId 显式重试，不会自动重放操作"}),
                    );
                    changed = true;
                }
            }
            if changed {
                self.commit(&mut runtime, journal)?;
            }
            if let Some(old) = runtime.session_id.replace(session) {
                runtime.retired_sessions.insert(old);
            }
        }
        runtime.active_shop = shop.map(str::to_owned);
        runtime.ready = Some(Instant::now());
        Ok(())
    }
    pub fn verify_claim(&self, session: &str, id: &str, token: &str) -> Result<()> {
        let runtime = self.lock()?;
        verify_claim(&runtime, session, id, token)
    }
    /// 目标店和可否仅查原回执取自已冻结计划，调用方不能用新参数改变作用域。
    pub fn nas_target(&self, method: &str, params: &Value) -> Result<(Option<String>, bool)> {
        let runtime = self.lock()?;
        let input_shop = || {
            params["shopId"]
                .as_str()
                .or(params["request"]["shopId"].as_str())
                .map(str::to_owned)
        };
        let operation = params["operationId"]
            .as_str()
            .and_then(|v| canonical_uuid(v).ok());
        let existing = runtime
            .journal
            .jobs
            .iter()
            .find(|j| j.method == method && Some(&j.operation_id) == operation.as_ref());
        if steps::stepped(method) {
            let plan = steps::frozen(&runtime.journal, method, params, true)?;
            let recover = existing
                .is_some_and(|j| j.params["planId"] == params["planId"] && steps::started(&j.steps));
            // 分类恢复含业务回读，撤权后只允许经 jobs.status 查看裁剪后的步骤状态。
            return Ok((plan["shop"].as_str().map(str::to_owned), recover && method != "categories.apply"));
        }
        if method == "changes.apply" {
            let id = params["planId"]
                .as_str()
                .ok_or_else(|| error("INVALID_PARAMS", "需要 planId"))?;
            let plan = find_plan(&runtime.journal, id, true)?;
            let recovery = !plan["erp"].is_object() &&
                existing.is_some_and(|j| j.params["planId"] == id && j.nas_may_have_saved);
            let target = plan["shop"]
                .as_str()
                .ok_or_else(|| error("INVALID_PLAN", "计划缺少目标店铺"))?;
            return Ok((Some(target.to_owned()), recovery));
        }
        if method == "export.start" {
            if let Some(snapshot) = export_snapshot(&runtime.journal, params)? {
                return Ok((snapshot["shopId"].as_str().map(str::to_owned), false));
            }
        }
        if matches!(method, "export.start" | "sync.run") {
            let target = existing
                .and_then(|job| job.nas_shop.clone())
                .or_else(input_shop)
                .or_else(|| runtime.active_shop.clone());
            return target
                .map(|shop| (Some(shop), false))
                .ok_or_else(|| error("UI_UNAVAILABLE", "工作台尚未提供当前店铺，请稍后重试"));
        }
        Ok((input_shop(), false))
    }
    pub fn nas_status_shop(&self, id: &str) -> Result<Option<String>> {
        let runtime = self.lock()?;
        let job = runtime
            .journal
            .jobs
            .iter()
            .find(|job| job.id == id)
            .ok_or_else(|| error("JOB_NOT_FOUND", "未找到任务"))?;
        // 兼容存量日志，找不到原目标时只展示任务元数据。
        Ok(job.nas_shop.clone().or_else(|| {
            job.params["shopId"]
                .as_str()
                .or(job.params["request"]["shopId"].as_str())
                .or_else(|| {
                    job.result
                        .as_ref()?
                        .get("snapshot")?
                        .get("shopId")?
                        .as_str()
                })
                .map(str::to_owned)
        }))
    }
    pub fn claim_context(&self, session: &str, id: &str, token: &str) -> Result<(String, Value)> {
        let runtime = self.lock()?;
        verify_claim(&runtime, session, id, token)?;
        let job = runtime
            .journal
            .jobs
            .iter()
            .find(|row| row.id == id)
            .ok_or_else(|| error("JOB_NOT_FOUND", "未找到任务"))?;
        Ok((job.method.clone(), job.params.clone()))
    }
    pub fn mark_nas_submission(&self, session: &str, id: &str, token: &str) -> Result<()> {
        let mut runtime = self.lock()?;
        verify_claim(&runtime, session, id, token)?;
        let mut journal = runtime.journal.clone();
        let job = journal
            .jobs
            .iter_mut()
            .find(|row| row.id == id && row.method == "changes.apply")
            .ok_or_else(|| error("INVALID_ACTION", "不是配置提交任务"))?;
        if job.nas_may_have_saved {
            return Ok(());
        }
        job.nas_may_have_saved = true;
        self.commit(&mut runtime, journal)
    }
    pub fn progress(&self, id: &str, value: Value) -> Result<()> {
        let p = fields(
            &value,
            &["phase", "completed", "total", "name"],
            &["phase", "completed", "total"],
        )?;
        let valid_text = |v: &Value, max: usize| {
            v.as_str().is_some_and(|s| {
                !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control)
            })
        };
        let completed = p["completed"].as_u64();
        let total = p["total"].as_u64();
        if !valid_text(&p["phase"], 64)
            || p.get("name").is_some_and(|v| !valid_text(v, 1024))
            || !matches!((completed,total), (Some(done),Some(total)) if done<=total && total<=100_000)
        {
            return Err(error("INVALID_PARAMS", "任务进度字段或范围无效"));
        }
        let mut runtime = self.lock()?;
        let job = runtime
            .journal
            .jobs
            .iter_mut()
            .find(|job| job.id == id)
            .ok_or_else(|| error("JOB_NOT_FOUND", "未找到任务"))?;
        if job.status != "running" {
            return Err(error("JOB_NOT_RUNNING", "任务尚未领取或已完成"));
        }
        job.progress = Some(value);
        job.updated_at = now();
        Ok(())
    }
    #[cfg(any(test, feature = "review-host"))]
    pub fn claim(&self) -> Result<Option<Value>> {
        self.claim_inner(None)
    }
    pub fn claim_session(&self, session: &str) -> Result<Option<Value>> {
        self.claim_inner(Some(session))
    }
    /// 领取后先用正式成员权限复核，撤权任务只留下失败回执，不将正文交给界面。
    pub fn claim_checked(
        &self,
        session: &str,
        check: impl FnOnce(&Value) -> Result<()>,
    ) -> Result<Value> {
        let Some(job) = self.claim_session(session)? else {
            return Ok(Value::Null);
        };
        if let Err(error) = check(&job) {
            self.complete_session(
                session,
                job["id"].as_str().unwrap_or(""),
                job["claimToken"].as_str().unwrap_or(""),
                None,
                Some(json!(error)),
            )?;
            return Ok(Value::Null);
        }
        Ok(job)
    }
    fn claim_inner(&self, session: Option<&str>) -> Result<Option<Value>> {
        let mut runtime = self.lock()?;
        if let Some(session) = session {
            if runtime.session_id.as_deref() != Some(session) {
                return Err(error("UI_SESSION_STALE", "工作台页面会话已变化"));
            }
        } else if runtime.session_id.is_some() {
            return Err(error("UI_SESSION_REQUIRED", "领取任务必须指定页面会话"));
        }
        runtime.ready = Some(Instant::now());
        let Some(index) = runtime
            .journal
            .jobs
            .iter()
            .position(|j| j.status == "queued" && j.method != "data.export")
        else {
            return Ok(None);
        };
        let mut journal = runtime.journal.clone();
        let mut params = journal.jobs[index].params.clone();
        let method = &journal.jobs[index].method;
        if steps::stepped(method) {
            params["plan"] = steps::frozen(&journal, method, &params, true)?.clone();
            params["stepStates"] = json!(journal.jobs[index].steps);
        }
        if matches!(journal.jobs[index].method.as_str(), "export.start" | "sync.run") {
            if let Some(shop) = &journal.jobs[index].nas_shop {params["shopId"] = json!(shop);}
        }
        if journal.jobs[index].method == "export.start" {
            if let Some(snapshot) = export_snapshot(&journal, &params)? {
                params["snapshot"] = snapshot;
            }
        }
        if journal.jobs[index].method == "changes.apply" {
            let receipt = self.receipt(&journal.jobs[index].operation_id)?;
            if let Some(receipt) = receipt {
                params["savedReceipt"] = receipt.clone();
                if let Some(snapshot) = recovered_snapshot(&journal, &params, &receipt) {
                    params["savedSnapshot"] = snapshot;
                }
                if let Some(plan) = journal
                    .jobs
                    .iter()
                    .find(|job| Some(job.id.as_str()) == params["planId"].as_str())
                    .and_then(|job| job.plan.clone())
                {
                    params["plan"] = plan;
                }
            } else {
                // NAS 已排队的操作用原计划查正式回执，不能因领取稍晚而丢失核对入口。
                match find_plan(&journal, params["planId"].as_str().unwrap(), self.store.is_none()) {
                    Ok(plan) => {
                        params["plan"] = plan;
                    }
                    Err(e) => {
                        let job = &mut journal.jobs[index];
                        job.status = "failed".into();
                        job.error = Some(json!({"code":e.code,"message":e.message}));
                        job.updated_at = now();
                        self.commit(&mut runtime, journal)?;
                        return Err(e);
                    }
                }
            }
        }
        let job = &mut journal.jobs[index];
        if self.store.is_none() && job.method == "changes.apply" {
            params["nasRetry"] = json!(job.nas_may_have_saved);
        }
        job.status = "running".into();
        job.updated_at = now();
        job.session_id = session.map(str::to_owned);
        job.claim_token = Some(Uuid::new_v4().to_string());
        let result =
            json!({"id":job.id,"method":job.method,"params":params,"claimToken":job.claim_token});
        self.commit(&mut runtime, journal)?;
        Ok(Some(result))
    }
    #[cfg(any(test, feature = "review-host"))]
    pub fn complete(&self, id: &str, result: Option<Value>, failure: Option<Value>) -> Result<()> {
        self.complete_inner(id, result, failure, None)
    }
    pub fn complete_session(
        &self,
        session: &str,
        id: &str,
        token: &str,
        result: Option<Value>,
        failure: Option<Value>,
    ) -> Result<()> {
        self.complete_inner(id, result, failure, Some((session, token)))
    }
    fn complete_inner(
        &self,
        id: &str,
        result: Option<Value>,
        failure: Option<Value>,
        auth: Option<(&str, &str)>,
    ) -> Result<()> {
        if result.is_some() == failure.is_some() {
            return Err(error(
                "INVALID_PARAMS",
                "result 与 error 必须且只能提供一个",
            ));
        }
        let mut runtime = self.lock()?;
        if let Some((session, token)) = auth {
            if runtime.session_id.as_deref() != Some(session) {
                return Err(error("UI_SESSION_STALE", "工作台页面会话已变化"));
            }
            let job = runtime
                .journal
                .jobs
                .iter()
                .find(|job| job.id == id)
                .ok_or_else(|| error("JOB_NOT_FOUND", "未找到任务"))?;
            if job.session_id.as_deref() != Some(session)
                || job.claim_token.as_deref() != Some(token)
                || token.is_empty()
            {
                return Err(error("JOB_CLAIM_STALE", "任务领取已失效"));
            }
            if job.status == "succeeded" || job.status == "failed" {
                return if job.completion_hash.as_deref()
                    == Some(completion_hash(&result, &failure).as_str())
                {
                    Ok(())
                } else {
                    Err(error(
                        "JOB_COMPLETION_CONFLICT",
                        "同一领取标识的完成回执内容不同",
                    ))
                };
            }
            verify_claim(&runtime, session, id, token)?;
        } else if runtime.session_id.is_some() {
            return Err(error(
                "UI_SESSION_REQUIRED",
                "完成任务必须指定页面会话与领取标识",
            ));
        }
        let index = runtime
            .journal
            .jobs
            .iter()
            .position(|j| j.id == id)
            .ok_or_else(|| error("JOB_NOT_FOUND", "未找到任务"))?;
        if runtime.journal.jobs[index].status != "running" {
            return Err(error("JOB_NOT_RUNNING", "任务尚未领取或已完成"));
        }
        let mut journal = runtime.journal.clone();
        let category_result = match (&journal.jobs[index], &result) {
            (job, Some(value)) if job.method == "categories.apply" => {
                let plan = steps::frozen(&journal, &job.method, &job.params, true)?;
                categories::check_result(plan, value)
            }
            _ => Ok(()),
        };
        let job = &mut journal.jobs[index];
        job.completion_hash = Some(completion_hash(&result, &failure));
        // 界面生成了越界计划或漏记正式回执时应终结任务，否则桥接会永久重传同一份无效结果。
        if let Some(value) = &result {
            let checked = if steps::preview(&job.method) {
                steps::validate_plan(job, &value["plan"])
            } else if steps::stepped(&job.method) && !steps::confirmed(&job.steps) {
                Err(error(
                    "SAVE_UNCONFIRMED",
                    "尚有未确认的服务端步骤，不能标记任务成功",
                ))
            } else {
                category_result
            };
            if let Err(reason) = checked {
                job.status = "failed".into();
                job.error = Some(json!(reason));
                job.result = result.filter(|_| job.method == "categories.apply");
                job.updated_at = now();
                return self.commit(&mut runtime, journal);
            }
        }
        if let Some(value) = result {
            if !value.is_object() {
                return Err(error("INVALID_RESULT", "result 必须为对象"));
            }
            if job.method == "changes.apply"
                && !matches!(value["localSave"].as_str(), Some("saved" | "unchanged"))
            {
                return Err(error(
                    "INVALID_RESULT",
                    "apply 成功必须具有 localSave=saved 或 unchanged 保存回执",
                ));
            }
            if job.method == "changes.preview" || steps::preview(&job.method) {
                let plan = value
                    .get("plan")
                    .filter(|v| v.is_object())
                    .ok_or_else(|| error("INVALID_RESULT", "预览必须返回 plan 对象"))?;
                job.plan = Some(plan.clone());
                if steps::preview(&job.method) {
                    job.plan.as_mut().unwrap()["request"] = job.params["request"].clone();
                }
                if let Some(context) = value.get("exportContext") {
                    if !context["configs"].is_array() || context["revision"].as_u64().is_none() {
                        return Err(error("INVALID_RESULT", "预览导出上下文无效"));
                    }
                    job.export_context = Some(context.clone());
                }
                job.result = Some(
                    json!({"planId":job.id,"summary":value.get("summary").cloned().unwrap_or_else(|| json!({}))}),
                );
            } else {
                job.result = Some(value);
            }
            job.status = "succeeded".into();
            job.error = None;
        } else {
            let failure = failure.unwrap();
            if !failure.is_object() {
                return Err(error("INVALID_RESULT", "error 必须为对象"));
            }
            if matches!(failure["code"].as_str(), Some("OPERATION_REUSED")) {
                job.nas_may_have_saved = false;
            }
            job.status = "failed".into();
            job.error = Some(failure);
            job.result = None;
        }
        job.updated_at = now();
        self.commit(&mut runtime, journal)
    }
    // 数据导出由 Rust 串行领取，同一账户的任务共享日志和 operationId。
    pub(crate) fn claim_data_export(&self) -> Result<Option<(String, Value, Option<Value>)>> {
        let mut runtime = self.lock()?;
        if runtime
            .journal
            .jobs
            .iter()
            .any(|job| job.method == "data.export" && job.status == "running")
        {
            return Ok(None);
        }
        let Some(index) = runtime
            .journal
            .jobs
            .iter()
            .position(|job| job.method == "data.export" && job.status == "queued")
        else {
            return Ok(None);
        };
        let mut journal = runtime.journal.clone();
        let job = &mut journal.jobs[index];
        job.status = "running".into();
        job.updated_at = now();
        let result = (
            job.id.clone(),
            job.params.clone(),
            job.export_context.clone(),
        );
        self.commit_data_export(&mut runtime, journal)?;
        Ok(Some(result))
    }

    // 先保存预期摘要，进程在公布和结束回执之间退出时可用原任务号查证文件。
    pub(crate) fn stage_data_export(&self, id: &str, receipt: &Value) -> Result<()> {
        let mut runtime = self.lock()?;
        let mut journal = runtime.journal.clone();
        let job = journal
            .jobs
            .iter_mut()
            .find(|job| job.method == "data.export" && job.id == id && job.status == "running")
            .ok_or_else(|| error("JOB_NOT_RUNNING", "数据导出任务已结束"))?;
        job.export_context = Some(receipt.clone());
        self.commit_data_export(&mut runtime, journal)
    }

    pub(crate) fn finish_data_export(&self, id: &str, result: Result<Value>) -> Result<()> {
        let mut runtime = self.lock()?;
        let mut journal = runtime.journal.clone();
        let job = journal
            .jobs
            .iter_mut()
            .find(|job| job.method == "data.export" && job.id == id && job.status == "running")
            .ok_or_else(|| error("JOB_NOT_RUNNING", "数据导出任务已结束"))?;
        job.updated_at = now();
        match result {
            Ok(receipt) => {
                job.status = "succeeded".into();
                job.result = Some(receipt);
            }
            Err(failure) => {
                job.status = "failed".into();
                job.error = Some(json!(failure));
            }
        }
        if self.commit_data_export(&mut runtime, journal.clone()).is_err() {
            // 公布前检查点已持久化。尾部磁盘故障仍可在本次会话查询，重启后按摘要恢复。
            runtime.journal = journal;
        }
        Ok(())
    }

    pub(crate) fn export_selection(&self, id: &str) -> Result<DataSelection> {
        let runtime = self.lock()?;
        let job = runtime
            .journal
            .jobs
            .iter()
            .find(|job| job.method == "data.export" && job.id == id)
            .ok_or_else(|| error("JOB_NOT_FOUND", "未找到数据导出任务"))?;
        data_selection(&job.params)
    }

    pub fn export_params(&self, id: &str) -> Result<Value> {
        let runtime = self.lock()?;
        let job = runtime
            .journal
            .jobs
            .iter()
            .find(|j| j.id == id && j.method == "export.start" && j.status == "running")
            .ok_or_else(|| error("JOB_NOT_RUNNING", "导出任务不存在、未领取或已结束"))?;
        Ok(json!({"outputDir":job.params["outputDir"],"operationId":job.operation_id}))
    }
    fn receipt(&self, operation: &str) -> Result<Option<Value>> {
        // NAS 回执按店铺和账号在服务端核对，完全跳过旧本机库。
        let Some(store) = &self.store else { return Ok(None); };
        let connection = Connection::open_with_flags(
            &store.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| error("RECEIPT_READ_FAILED", e.to_string()))?;
        connection
            .busy_timeout(Duration::from_millis(500))
            .map_err(|e| error("RECEIPT_READ_FAILED", e.to_string()))?;
        let document: Option<String> = connection
            .query_row(
                "SELECT document FROM workbench_receipts WHERE operation=?1",
                [operation],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| error("RECEIPT_READ_FAILED", e.to_string()))?;
        document
            .map(|text| {
                serde_json::from_str(&text).map_err(|e| error("RECEIPT_READ_FAILED", e.to_string()))
            })
            .transpose()
    }
}
// SQL 已保存而 UI 回执尚未落盘时，从预览私有上下文恢复原链接的配置顺序。
fn recovered_snapshot(journal: &Journal, params: &Value, receipt: &Value) -> Option<Value> {
    let plan_id = params["planId"].as_str()?;
    let preview = journal.jobs.iter().find(|job| {
        job.id == plan_id && job.method == "changes.preview" && job.status == "succeeded"
    })?;
    let context = preview.export_context.as_ref()?;
    let baseline = context["configs"].as_array()?;
    let saved = receipt["configs"].as_array()?;
    let revision = receipt["revision"].as_u64()?;
    let mut replacements = std::collections::HashMap::new();
    let mut ids = Vec::new();
    for config in saved {
        let id = config["id"].as_str()?;
        if !baseline.iter().any(|row| row["id"].as_str() == Some(id))
            || replacements.insert(id, config).is_some()
        {
            return None;
        }
        ids.push(id);
    }
    let configs: Vec<Value> = baseline
        .iter()
        .map(|row| {
            replacements
                .get(row["id"].as_str().unwrap_or(""))
                .map_or_else(|| row.clone(), |saved| (*saved).clone())
        })
        .collect();
    Some(json!({"configs":configs,"revision":revision,"configIds":ids}))
}
fn verify_claim(runtime: &Runtime, session: &str, id: &str, token: &str) -> Result<()> {
    if runtime.session_id.as_deref() != Some(session) {
        return Err(error("UI_SESSION_STALE", "工作台页面会话已变化"));
    }
    let job = runtime
        .journal
        .jobs
        .iter()
        .find(|job| job.id == id)
        .ok_or_else(|| error("JOB_NOT_FOUND", "未找到任务"))?;
    if job.status != "running"
        || job.session_id.as_deref() != Some(session)
        || job.claim_token.as_deref() != Some(token)
        || token.is_empty()
    {
        return Err(error(
            "JOB_CLAIM_STALE",
            "任务领取已失效，旧页面不能完成或继续写入此任务",
        ));
    }
    Ok(())
}
// 完成回执仅保留摘要，避免把私有计划和快照重复存入日志；键顺序不影响幂等性。
fn completion_hash(result: &Option<Value>, failure: &Option<Value>) -> String {
    fn ordered(value: &Value) -> Value {
        match value {
            Value::Object(fields) => {
                let mut keys: Vec<_> = fields.keys().collect();
                keys.sort();
                Value::Object(
                    keys.into_iter()
                        .map(|key| (key.clone(), ordered(&fields[key])))
                        .collect(),
                )
            }
            Value::Array(values) => Value::Array(values.iter().map(ordered).collect()),
            _ => value.clone(),
        }
    }
    format!(
        "{:x}",
        Sha256::digest(
            ordered(&json!({"result":result,"error":failure}))
                .to_string()
                .as_bytes()
        )
    )
}
fn export_snapshot(journal: &Journal, params: &Value) -> Result<Option<Value>> {
    let Some(operation) = params.get("sourceOperationId").and_then(Value::as_str) else {
        return Ok(None);
    };
    let operation = canonical_uuid(operation)?;
    let job = journal
        .jobs
        .iter()
        .find(|j| {
            j.operation_id == operation && j.method == "changes.apply" && j.status == "succeeded"
        })
        .ok_or_else(|| error("SOURCE_NOT_SAVED", "来源操作尚未成功保存"))?;
    let result = job
        .result
        .as_ref()
        .ok_or_else(|| error("SOURCE_NOT_SAVED", "来源操作缺少保存回执"))?;
    if !matches!(result["localSave"].as_str(), Some("saved" | "unchanged")) {
        return Err(error("SOURCE_NOT_SAVED", "来源操作尚未保存"));
    }
    result
        .get("snapshot")
        .filter(|s| (s["configs"].is_array() || (s["shopId"].is_string() && s["configIds"].is_array()))
            && s["revision"].as_u64().is_some())
        .cloned()
        .map(Some)
        .ok_or_else(|| {
            error(
                "SOURCE_SNAPSHOT_UNAVAILABLE",
                "来源已保存但缺少导出快照，请指定配置和版本重新导出",
            )
        })
}
fn find_plan(journal: &Journal, id: &str, allow_expired: bool) -> Result<Value> {
    let job = journal
        .jobs
        .iter()
        .find(|j| j.id == id && j.method == "changes.preview" && j.status == "succeeded")
        .ok_or_else(|| error("PLAN_NOT_FOUND", "预览计划不存在或未成功"))?;
    if !allow_expired && now().saturating_sub(job.updated_at) >= PLAN_TTL_MS {
        return Err(error("PLAN_EXPIRED", "预览计划已过期，请重新预览"));
    }
    job.plan
        .clone()
        .ok_or_else(|| error("PLAN_NOT_FOUND", "预览计划正文缺失"))
}
fn public(job: &Job) -> Value {
    let result = job.result.as_ref().map(|value| {
        if job.method == "inventory.check" {
            inventory::summary(value)
        } else if steps::stepped(&job.method) {
            steps::public_result(job, value)
        } else if job.method == "changes.apply" {
            let mut result = serde_json::Map::new();
            for key in ["localSave", "nasSave", "revision", "uiRefreshed", "actualReadback", "removalReadback", "erpResult"] {
                if let Some(value) = value.get(key) {
                    result.insert(key.into(), value.clone());
                }
            }
            if let Some(receipt) = value.get("receipt") {
                let mut metadata = serde_json::Map::new();
                for key in [
                    "operationId",
                    "revision",
                    "updatedAt",
                    "rebased",
                    "unchanged",
                    "operation_id",
                    "shop_id",
                    "kind",
                    "changes",
                ] {
                    if let Some(value) = receipt.get(key) {
                        metadata.insert(key.into(), value.clone());
                    }
                }
                result.insert("receipt".into(), Value::Object(metadata));
            }
            Value::Object(result)
        } else {
            value.clone()
        }
    });
    let mut result = result;
    if steps::stepped(&job.method) {
        let mut receipt = result.unwrap_or_else(|| json!({}));
        if let Some(fields) = steps::progress(job).as_object() {
            for (key, value) in fields {
                receipt[key] = value.clone();
            }
        }
        if job.method == "categories.apply" && job.status == "failed" {
            // 已有回执却回读失败时，只展示 confirmedSteps，不能把它算作已核实成功。
            receipt["partialSuccess"] = json!(receipt["items"].as_array()
                .is_some_and(|items| items.iter().any(|row| row["status"] == "saved")));
        }
        result = Some(receipt);
    }
    json!({"jobId":job.id,"operationId":job.operation_id,"method":job.method,"status":job.status,"createdAt":job.created_at,"updatedAt":job.updated_at,"result":result,"error":job.error,"progress":job.progress})
}
fn canonical_uuid(value: &str) -> Result<String> {
    if value.len() != 36 {
        return Err(error("INVALID_PARAMS", "operationId 必须为 UUID"));
    }
    Uuid::parse_str(value)
        .map(|id| id.to_string())
        .map_err(|_| error("INVALID_PARAMS", "operationId 必须为 UUID"))
}
fn fields<'a>(
    value: &'a Value,
    allowed: &[&str],
    required: &[&str],
) -> Result<&'a serde_json::Map<String, Value>> {
    let object = value
        .as_object()
        .ok_or_else(|| error("INVALID_PARAMS", "参数必须为对象"))?;
    if object.keys().any(|key| !allowed.contains(&key.as_str()))
        || required.iter().any(|key| !object.contains_key(*key))
    {
        return Err(error("INVALID_PARAMS", "存在未知参数或缺少必填参数"));
    }
    Ok(object)
}
fn text(value: &Value, key: &str) -> Result<()> {
    if !value[key]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty() && s.len() <= 32768)
    {
        return Err(error("INVALID_PARAMS", format!("{key} 必须为非空字符串")));
    }
    Ok(())
}
fn validate(method: &str, params: &Value) -> Result<()> {
    match method {
        "categories.list" | "categories.preview" => return categories::validate(method, params),
        "draft.preview" | "sources.preview" => return steps::validate_request(method, params),
        "inventory.check" => return inventory::validate_params(params),
        "jobs.status" => {
            let object = fields(params, &["jobId", "operationId"], &[])?;
            if object.len() != 1 {
                return Err(error(
                    "INVALID_PARAMS",
                    "jobId 与 operationId 必须且只能提供一个",
                ));
            }
            if object.contains_key("jobId") {
                text(params, "jobId")?;
            } else {
                text(params, "operationId")?;
                canonical_uuid(params["operationId"].as_str().unwrap())?;
            }
            return Ok(());
        }
        "changes.preview" => {
            fields(
                params,
                &["request", "operationId"],
                &["request", "operationId"],
            )?;
            let request = &params["request"];
            fields(
                request,
                &["shopId", "targets", "action", "holdSales", "batchLabel"],
                &["shopId", "targets", "action"],
            )?;
            text(request, "shopId")?;
            // 可选的销售冻结参数对所有变更类型生效，与 JS 预览使用同一 UTF-16 长度口径。
            if request.get("holdSales").is_some_and(|value| !value.is_boolean()) {
                return Err(error("INVALID_PARAMS", "holdSales 必须为布尔值"));
            }
            if request.get("batchLabel").is_some_and(|value| {
                !value.as_str().is_some_and(|s| {
                    !s.trim().is_empty() && !s.contains('\0') && s.encode_utf16().count() <= 200
                })
            }) {
                return Err(error("INVALID_PARAMS", "batchLabel 必须为 200 字以内的非空字符串"));
            }
            let targets = request["targets"]
                .as_array()
                .filter(|a| !a.is_empty() && a.len() <= 10000)
                .ok_or_else(|| error("INVALID_PARAMS", "targets 必须包含 1 至 10000 项"))?;
            // 删除只接受明确的单侧槽位，原套餐更新只接受身份，禁止调用方传入 BOM 或创建选项。
            if matches!(request["action"]["type"].as_str(), Some("removePart" | "updateBoundErp")) {
                let keys = &["shopId", "targets", "action"];
                fields(request, keys, keys)?;
                fields(&request["action"], &["type"], &["type"])?;
                let remove = request["action"]["type"] == "removePart";
                let mut ids = std::collections::HashSet::new();
                let mut skus = std::collections::HashSet::new();
                if targets.len() > 50 {
                    return Err(error("INVALID_PARAMS", "每批最多 50 套"));
                }
                for target in targets {
                    let mut keys = vec!["configId", "nasVersion", "spu", "skuId"];
                    if remove {
                        keys.extend(["side", "slot", "expectedGoodsId", "expectedQty"]);
                        if !matches!(target["side"].as_str(), Some("actualParts" | "parts"))
                            || !target["expectedQty"].as_u64().is_some_and(|v| (1..=1000000).contains(&v)) {
                            return Err(error("INVALID_PARAMS", "请指定展示或实际配件和预期数量"));
                        }
                    }
                    fields(target, &keys, &keys)?;
                    for key in keys {
                        if key != "expectedQty" { text(target, key)?; }
                    }
                    if !ids.insert(target["configId"].as_str().unwrap()) || !skus.insert(target["skuId"].as_str().unwrap()) {
                        return Err(error("INVALID_PARAMS", "同批配置或 SKU 重复"));
                    }
                }
                text(params, "operationId")?;
                canonical_uuid(params["operationId"].as_str().unwrap())?;
                return Ok(());
            }
            // 追加与重配都必须逐项绑定正式版本和完整的 SKU，拒绝扩展目标字段。
            if matches!(request["action"]["type"].as_str(), Some("appendActual" | "rematchActual")) {
                fields(request, &["shopId", "targets", "action"], &["shopId", "targets", "action"])?;
                let action = &request["action"];
                let keys = &["type", "sourceId", "goodsId", "quantity"];
                fields(action, keys, keys)?;
                text(action, "sourceId")?;
                text(action, "goodsId")?;
                let mut ids = std::collections::HashSet::new();
                if targets.len() > 50 || !action["quantity"].as_u64().is_some_and(|v| (1..=10000).contains(&v)) {
                    return Err(error("INVALID_PARAMS", "最多 50 套，数量须为 1 至 10000"));
                }
                for target in targets {
                    let keys = &["configId", "nasVersion", "spu", "skuId"];
                    fields(target, keys, keys)?;
                    for key in keys { text(target, key)?; }
                    if !ids.insert(target["configId"].as_str().unwrap()) {
                        return Err(error("INVALID_PARAMS", "不能重复指定配置"));
                    }
                }
                text(params, "operationId")?;
                canonical_uuid(params["operationId"].as_str().unwrap())?;
                return Ok(());
            }
            for target in targets {
                if request["action"]["type"] == "configFields" {
                    fields(target, &["configId", "expected", "changes"], &["configId", "expected", "changes"])?;
                    text(target, "configId")?;
                    let expected = &target["expected"];
                    let changes = &target["changes"];
                    fields(expected, &["spu", "shortName", "price", "skuId", "overviewFeeRate"], &["spu", "shortName"])?;
                    text(expected, "spu")?;
                    text(expected, "shortName")?;
                    fields(changes, &["price", "skuId", "overviewFeeRate"], &[])?;
                    if changes.as_object().unwrap().is_empty() || targets.len() > 64 {
                        return Err(error("INVALID_PARAMS", "变更不能为空，每批最多 64 个配置"));
                    }
                    for key in changes.as_object().unwrap().keys() {
                        if expected.get(key).is_none() {
                            return Err(error("INVALID_PARAMS", "缺少待修改字段原值"));
                        }
                    }
                    if let Some(value) = changes.get("price") {
                        if !value.as_f64().is_some_and(|v| v.is_finite() && v >= 0.0 && v * 100.0 <= 9007199254740991.0 && (v * 100.0 - (v * 100.0).round()).abs() <= 1e-7) {
                            return Err(error("INVALID_PARAMS", "到手价必须是非负金额，最多两位小数"));
                        }
                    }
                    if let Some(value) = changes.get("skuId") {
                        if !value.as_str().is_some_and(|v| !v.is_empty() && v.len() <= 64 && v.bytes().all(|b| b.is_ascii_digit())) {
                            return Err(error("INVALID_PARAMS", "SKU 必须是 1 至 64 位数字字符串"));
                        }
                    }
                    if changes.get("overviewFeeRate").is_some_and(|value| !crate::workbench_store::valid_overview_fee_rate(value)) {
                        return Err(error("INVALID_PARAMS", "运营费率须为 0–30 的数值，最多四位小数"));
                    }
                    continue;
                }
                fields(
                    target,
                    &[
                        "configId",
                        "partIndex",
                        "expectedGoodsId",
                        "expectedSourceId",
                    ],
                    &["configId", "partIndex"],
                )?;
                text(target, "configId")?;
                if !target["partIndex"].as_u64().is_some_and(|n| n <= 10000) {
                    return Err(error("INVALID_PARAMS", "partIndex 必须为非负整数"));
                }
                for key in ["expectedGoodsId", "expectedSourceId"] {
                    if target.get(key).is_some() {
                        text(target, key)?;
                    }
                }
            }
            let action = &request["action"];
            fields(
                action,
                &["type", "value", "sourceId", "quantity", "displayName"],
                &["type"],
            )?;
            match action["type"].as_str() {
                Some("configFields") => {
                    fields(action, &["type"], &["type"])?;
                }
                Some("displayName" | "upgrade") => {
                    fields(action, &["type", "value"], &["type", "value"])?;
                    if !action["value"].as_str().is_some_and(|s| s.len() <= 4096) {
                        return Err(error(
                            "INVALID_PARAMS",
                            "value 必须为字符串且不超过 4096 字节",
                        ));
                    }
                }
                Some("replace") => {
                    fields(
                        action,
                        &["type", "sourceId", "quantity", "displayName"],
                        &["type", "sourceId"],
                    )?;
                    text(action, "sourceId")?;
                    // 与工作台展示名输入框、预览校验使用相同的 UTF-16 长度口径。
                    if action.get("displayName").is_some_and(|name| {
                        !name.as_str().is_some_and(|s| s.encode_utf16().count() <= 200)
                    }) {
                        return Err(error("INVALID_PARAMS", "displayName 必须为 200 字以内的字符串"));
                    }
                    if action.get("quantity").is_some()
                        && !action["quantity"]
                            .as_u64()
                            .is_some_and(|n| n > 0 && n <= 10000)
                    {
                        return Err(error("INVALID_PARAMS", "quantity 必须为 1 至 10000 的整数"));
                    }
                }
                Some("quantity") => {
                    fields(action, &["type", "quantity"], &["type", "quantity"])?;
                    if !action["quantity"]
                        .as_u64()
                        .is_some_and(|n| n > 0 && n <= 10000)
                    {
                        return Err(error("INVALID_PARAMS", "quantity 必须为 1 至 10000 的整数"));
                    }
                }
                _ => return Err(error("INVALID_PARAMS", "未知变更类型")),
            }
        }
        "changes.apply" | "draft.apply" | "sources.apply" | "categories.apply" => {
            fields(
                params,
                &["planId", "operationId"],
                &["planId", "operationId"],
            )?;
            text(params, "planId")?;
        }
        "export.start" => {
            fields(
                params,
                &[
                    "operationId",
                    "sourceOperationId",
                    "configIds",
                    "shopId",
                    "revision",
                    "images",
                    "report",
                    "outputDir",
                ],
                &["operationId", "images", "report", "outputDir"],
            )?;
            if !matches!(params["images"].as_str(), Some("both" | "long" | "square"))
                || !params["report"].is_boolean()
            {
                return Err(error("INVALID_PARAMS", "images 或 report 无效"));
            }
            text(params, "outputDir")?;
            if !Path::new(params["outputDir"].as_str().unwrap()).is_absolute() {
                return Err(error("INVALID_PARAMS", "outputDir 必须为绝对路径"));
            }
            if let Some(ids) = params.get("configIds") {
                let ids = ids
                    .as_array()
                    .filter(|a| !a.is_empty() && a.len() <= 10000)
                    .ok_or_else(|| error("INVALID_PARAMS", "configIds 数量无效"))?;
                if ids
                    .iter()
                    .any(|v| !v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 256))
                {
                    return Err(error("INVALID_PARAMS", "configIds 必须为字符串数组"));
                }
            }
            if params.get("shopId").is_some() {
                text(params, "shopId")?;
            }
            if params.get("revision").is_some() && params["revision"].as_u64().is_none() {
                return Err(error("INVALID_PARAMS", "revision 必须为非负整数"));
            }
            if let Some(value) = params.get("sourceOperationId") {
                canonical_uuid(
                    value
                        .as_str()
                        .ok_or_else(|| error("INVALID_PARAMS", "sourceOperationId 必须为 UUID"))?,
                )?;
            }
        }
        "data.export" => {
            fields(
                params,
                &[
                    "shopId",
                    "outputDir",
                    "operationId",
                    "include",
                    "includeDeleted",
                    "format",
                ],
                &["shopId", "outputDir", "operationId"],
            )?;
            data_export_shops(params["shopId"].as_str().unwrap_or_default())?;
            text(params, "outputDir")?;
            if !Path::new(params["outputDir"].as_str().unwrap()).is_absolute() {
                return Err(error("INVALID_PARAMS", "outputDir 必须为绝对目录"));
            }
            data_selection(params)?;
        }
        "sync.run" => {
            fields(params, &["operationId"], &["operationId"])?;
        }
        _ => return Err(error("METHOD_NOT_FOUND", "未知任务方法")),
    }
    text(params, "operationId")?;
    canonical_uuid(params["operationId"].as_str().unwrap())?;
    Ok(())
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum DataFormat {
    Json,
    Csv,
    Both,
}
impl DataFormat {
    pub fn name(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Csv => "csv",
            Self::Both => "both",
        }
    }
}

pub(crate) fn data_export_shops(shop_id: &str) -> Result<Vec<&'static str>> {
    let shops: Vec<_> = crate::agent_queries::SHOPS
        .iter()
        .map(|&(id, _)| id)
        .filter(|&id| shop_id == "all" || id == shop_id)
        .collect();
    if shops.is_empty() {
        return Err(error("INVALID_PARAMS", "shopId 必须为有效店铺或 all"));
    }
    Ok(shops)
}

#[derive(Clone, Copy)]
pub(crate) struct DataSelection {
    pub sources: bool,
    pub configs: bool,
    pub deleted: bool,
    pub format: DataFormat,
}
impl DataSelection {
    pub fn kinds(self) -> Vec<&'static str> {
        [(self.sources, "sources"), (self.configs, "configs")]
            .into_iter()
            .filter_map(|(selected, name)| selected.then_some(name))
            .collect()
    }
    pub fn allowed(self, flags: &crate::agent_permissions::Flags) -> bool {
        (!self.sources || flags.read_sources) && (!self.configs || flags.read_configs)
    }
}
pub(crate) fn data_selection(params: &Value) -> Result<DataSelection> {
    let bad = || {
        error(
            "INVALID_PARAMS",
            "include 必须为 sources、configs 的非空子集，includeDeleted 必须为布尔值",
        )
    };
    let mut selection = DataSelection {
        sources: true,
        configs: true,
        deleted: false,
        format: match params.get("format").map(Value::as_str) {
            None | Some(Some("json")) => DataFormat::Json,
            Some(Some("csv")) => DataFormat::Csv,
            Some(Some("both")) => DataFormat::Both,
            _ => return Err(error("INVALID_PARAMS", "format 必须为 json、csv 或 both")),
        },
    };
    if let Some(include) = params.get("include") {
        selection.sources = false;
        selection.configs = false;
        for kind in include
            .as_array()
            .filter(|rows| !rows.is_empty())
            .ok_or_else(bad)?
        {
            match kind.as_str() {
                Some("sources") if !selection.sources => selection.sources = true,
                Some("configs") if !selection.configs => selection.configs = true,
                _ => return Err(bad()),
            }
        }
    }
    selection.deleted = params
        .get("includeDeleted")
        .map(|value| value.as_bool().ok_or_else(bad))
        .transpose()?
        .unwrap_or(false);
    Ok(selection)
}

fn io_error(e: std::io::Error) -> AgentError {
    error("JOBS_PERSIST_FAILED", e.to_string())
}
fn is_data_export(job: &Job) -> bool {
    job.method == "data.export"
}

fn load_journal(path: &Path) -> Result<Journal> {
    if !path.exists() {
        return Ok(Journal { version: 1, jobs: vec![] });
    }
    let metadata = fs::metadata(path).map_err(io_error)?;
    if metadata.len() > MAX_BYTES as u64 {
        return Err(error("JOBS_CAPACITY", "任务记录文件超过容量上限"));
    }
    let journal: Journal = serde_json::from_slice(&fs::read(path).map_err(io_error)?)
        .map_err(|e| error("JOBS_CORRUPT", e.to_string()))?;
    if journal.version != 1 || journal.jobs.len() > MAX_JOBS {
        return Err(error("JOBS_CORRUPT", "任务记录版本或数量无效"));
    }
    Ok(journal)
}

fn check_journal(journal: &Journal) -> Result<()> {
    if journal.jobs.len() > MAX_JOBS {
        return Err(error("JOBS_CORRUPT", "任务记录数量无效"));
    }
    let mut ids = std::collections::HashSet::new();
    let mut operations = std::collections::HashSet::new();
    for job in &journal.jobs {
        if !ids.insert(&job.id) || !operations.insert(&job.operation_id) {
            return Err(error("JOBS_CORRUPT", "任务标识重复"));
        }
        if !["queued", "running", "succeeded", "failed", "interrupted"].contains(&job.status.as_str()) {
            return Err(error("JOBS_CORRUPT", "任务状态无效"));
        }
        validate(&job.method, &job.params)?;
    }
    steps::check_journal(journal)
}

fn persist(path: &Path, journal: &Journal, keep: impl Fn(&Job) -> bool) -> Result<()> {
    #[derive(Serialize)]
    struct JournalPartition<'a> {
        version: u32,
        jobs: Vec<&'a Job>,
    }
    let partition = JournalPartition {
        version: journal.version,
        jobs: journal.jobs.iter().filter(|job| keep(job)).collect(),
    };
    let bytes =
        serde_json::to_vec(&partition).map_err(|e| error("JOBS_PERSIST_FAILED", e.to_string()))?;
    if bytes.len() > MAX_BYTES {
        return Err(error("JOBS_CAPACITY", "任务记录超过 256MiB；未丢弃任何回执"));
    }
    let parent = path.parent().unwrap();
    fs::create_dir_all(parent).map_err(io_error)?;
    let temporary = parent.join(format!("jobs-{}.tmp", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(io_error)?;
    file.write_all(&bytes).map_err(io_error)?;
    file.sync_all().map_err(io_error)?;
    drop(file);
    replace(&temporary, path).map_err(io_error)
}
#[cfg(windows)]
pub(crate) fn replace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(source: *const u16, target: *const u16, flags: u32) -> i32;
    }
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    // 同目录临时文件 + REPLACE_EXISTING/WRITE_THROUGH，不先删除旧任务记录。
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 1 | 8) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
pub(crate) fn replace(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::rename(source, target)
}

#[cfg(test)]
#[path = "agent_jobs/tests.rs"]
mod tests;
