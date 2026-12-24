#[cfg(any(feature="dingtalk-project-test",feature="company-nas-client",feature="detail-lab"))]
use std::{fs::OpenOptions, io::Write, sync::Mutex, time::SystemTime};

#[cfg(any(feature="dingtalk-project-test",feature="company-nas-client",feature="detail-lab"))]
static LOG_LOCK: Mutex<()> = Mutex::new(());

/// 只接受固定阶段、固定事件和数字状态。认证地址、请求内容和身份都不写入。
pub(crate) fn record(stage: &'static str, event: &'static str, status: Option<u16>) {
    #[cfg(not(any(feature="dingtalk-project-test",feature="company-nas-client",feature="detail-lab")))]
    let _=(stage,event,status);
    #[cfg(any(feature="dingtalk-project-test",feature="company-nas-client",feature="detail-lab"))]
    let _ = (|| -> Option<()> {
        let _guard = LOG_LOCK.lock().ok()?;
        let exe = std::env::current_exe().ok()?;
        #[cfg(feature="dingtalk-project-test")]
        let dir=crate::nas_acceptance::DATA_DIR;
        // 正式版与内网试点只保留脱敏阶段，便于区分扫码、公司核验与本机建档失败。
        #[cfg(not(feature="dingtalk-project-test"))]
        let dir="data";
        let log = exe.parent()?.join(dir).join("login-diagnostics.jsonl");
        let mut file = OpenOptions::new().create(true).append(true).open(log).ok()?;
        if file.metadata().ok()?.len() >= 128 * 1024 {
            file.set_len(0).ok()?;
        }
        let time = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).ok()?.as_millis();
        let row = serde_json::json!({"unix_ms": time, "stage": stage, "event": event, "status": status});
        writeln!(file, "{row}").ok()
    })();
}

pub(crate) fn network_error(stage: &'static str, error: &reqwest::Error) {
    let event = if error.is_timeout() { "timeout" }
        else if error.is_connect() { "connect_failed" }
        else { "request_failed" };
    record(stage, event, None);
}
