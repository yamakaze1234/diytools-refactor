// 手动清理只接收程序自己推导的路径：历史安装包进回收站，浏览器仅清纯缓存。
#[cfg(test)]
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub recycled_files: usize,
    pub recycled_bytes: u64,
    pub matching_files: usize,
    pub matching_bytes: u64,
    pub retained: usize,
    pub browser_cache_cleared: bool,
    pub warnings: Vec<String>,
}
fn plain(path: &Path) -> bool {
    path.ancestors()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .all(|p| {
            fs::symlink_metadata(p).is_ok_and(|m| {
                if m.file_type().is_symlink() {
                    return false;
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if m.file_attributes() & 0x400 != 0 {
                        return false;
                    }
                }
                true
            })
        })
}
// 不遍历 data/WebView2；保留当前版本、待安装、阶段未知及最新回滚目录的安装包。
pub fn recycle_old_packages(
    root: &Path,
    current: &str,
    pending: Option<&Path>,
    mut recycle: impl FnMut(&Path) -> Result<(), String>,
) -> Result<CleanupReport, String> {
    let mut report = CleanupReport::default();
    if !root.is_absolute() || !plain(root) {
        return Err("程序目录无效，未清理任何文件。".into());
    }
    let updates = root.join(".updates");
    if !updates.exists() {
        return Ok(report);
    }
    if !plain(&updates) {
        return Err("更新缓存目录含链接，未执行清理。".into());
    }
    let selection = crate::updater::retention::select(
        &updates,
        current,
        !cfg!(feature = "formal-nas-client"),
        true,
        pending,
    )?;
    report.retained = selection.retained;
    if selection.invalid > 0 {
        report
            .warnings
            .push("部分更新目录正在使用或未通过回滚核验，已保留。".into());
    }
    for dir in selection.paths {
        let files = ["artifact.exe", "backup.exe"].map(|name| dir.join(name));
        for file in files {
            if !file.exists() {
                continue;
            }
            if !plain(&file)
                || !file.is_file()
                || file.parent().and_then(Path::parent) != Some(updates.as_path())
            {
                report
                    .warnings
                    .push("有更新文件未通过路径或回滚材料核验，已保留。".into());
                continue;
            }
            let bytes = fs::metadata(&file)
                .map_err(|_| "无法核对历史更新文件大小")?
                .len();
            match recycle(&file) {
                Ok(()) => {
                    report.recycled_files += 1;
                    report.recycled_bytes += bytes;
                }
                Err(_) => report
                    .warnings
                    .push("有历史更新文件无法移入回收站，已保留。".into()),
            }
        }
    }
    Ok(report)
}

use std::time::{Duration, SystemTime};
const RECEIPT_AGE: Duration = Duration::from_secs(7 * 86400);

fn expired(path: &Path, now: SystemTime) -> Option<u64> {
    let name = path.file_name()?.to_str()?;
    if !name.starts_with("job-") || !name.ends_with(".json") || name.len() <= 9 || !plain(path) {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.is_file()
        && meta.len() <= 32 * 1024 * 1024
        && meta.modified().ok()? < now.checked_sub(RECEIPT_AGE)?)
    .then_some(meta.len())
}

// 启动仅查目录和时间，不触发操作锁，也不创建空目录。
fn has_expired_receipts(data: &Path, now: SystemTime) -> bool {
    let dir = data.join("runtime/erp-matching");
    plain(&dir)
        && fs::read_dir(dir)
            .is_ok_and(|rows| rows.flatten().any(|e| expired(&e.path(), now).is_some()))
}

fn settled(value: &serde_json::Value) -> bool {
    value.is_object()
        && ["pendingStep", "step", "activeStep"]
            .iter()
            .all(|k| value[*k].is_null())
        && (value["orderRepair"].is_null() || value["orderRepair"] == "confirmed")
        && !matches!(
            value["status"].as_str(),
            Some("pending" | "running" | "needs_review" | "unknown")
        )
        && [
            "active",
            "needsReview",
            "needs_review",
            "pending",
            "requiresReview",
        ]
        .iter()
        .all(|k| value[*k].is_null() || value[*k] == false)
}

fn terminal_matching_receipt(path: &Path) -> Option<()> {
    let bytes = crate::updater::read_bounded(fs::File::open(path).ok()?, 32 * 1024 * 1024).ok()?;
    let job: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let phase = job["phase"].as_str()?;
    if !settled(&job)
        || !matches!(phase, "done" | "failed" | "stopped" | "preview")
        || !job["steps"].is_null() && job["steps"] != serde_json::json!([])
        || !job["state"].is_null() && job["state"] != phase
    {
        return None;
    }
    // 父级终态并不代表所有 SKU 都已核实。只接受协议明确的配对，未知状态留待人工核验。
    for item in job["items"].as_array()? {
        let state = item["state"].as_str()?;
        if !settled(item)
            || !matches!(
                (phase, state),
                ("done", "verified")
                    | ("preview", "previewed" | "conflict")
                    | ("failed", "failed" | "skipped" | "not_run" | "verified")
                    | ("stopped", "stopped" | "skipped" | "not_run" | "verified")
            )
            || !item["phase"].is_null() && item["phase"] != phase
        {
            return None;
        }
        if let Some(steps) = item.get("steps") {
            for step in steps.as_array()? {
                if state != "verified"
                    || !settled(step)
                    || ["state", "phase", "status"].iter().any(|k| {
                        !step[*k].is_null()
                            && !matches!(step[*k].as_str(), Some("verified" | "confirmed" | "done"))
                    })
                    || !matches!(
                        step["operation"].as_str(),
                        Some(
                            "get_code"
                                | "create_package"
                                | "save_bom"
                                | "set_bom_type"
                                | "link_sku"
                                | "repair_link"
                                | "repair_orders"
                        )
                    )
                    || step["result"]["confirmed"] != true
                    || !settled(&step["result"])
                {
                    return None;
                }
            }
        }
    }
    Some(())
}

fn recycle_job(report: &mut CleanupReport, bytes: u64, result: Result<(), String>) {
    match result {
        Ok(()) => {
            report.matching_files += 1;
            report.matching_bytes += bytes;
            report.recycled_files += 1;
            report.recycled_bytes += bytes;
        }
        Err(_) => report
            .warnings
            .push("有 ERP 匹配回执无法移入回收站，已保留。".into()),
    }
}

pub fn matching_receipts(
    data: &Path,
    report: &mut CleanupReport,
    mut recycle: impl FnMut(&Path) -> Result<(), String>,
) -> Result<(), String> {
    collect_receipts(data, SystemTime::now(), report, &mut recycle)
}

fn collect_receipts(
    data: &Path,
    now: SystemTime,
    report: &mut CleanupReport,
    mut recycle: impl FnMut(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let dir = data.join("runtime/erp-matching");
    if !plain(&dir) {
        return Ok(());
    }
    // 操作锁内重查文件时间与内容。手动和启动使用同一七日边界，不设份数门槛。
    for entry in fs::read_dir(dir).map_err(|_| "无法读取本机 ERP 回执目录")? {
        let path = entry.map_err(|_| "无法核对 ERP 回执")?.path();
        let Some(bytes) = expired(&path, now) else {
            continue;
        };
        if terminal_matching_receipt(&path).is_some() && expired(&path, now) == Some(bytes) {
            recycle_job(report, bytes, recycle(&path));
        }
    }
    Ok(())
}

#[cfg(windows)]
pub fn schedule_receipts(handle: tauri::AppHandle, data: PathBuf) {
    use tauri::Manager;
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
    };
    std::thread::spawn(move || {
        unsafe {
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
        }
        std::thread::sleep(Duration::from_secs(3));
        if !has_expired_receipts(&data, SystemTime::now()) {
            return;
        }
        let state = handle.state::<crate::erp_session::ErpSessionState>();
        let result = tauri::async_runtime::block_on(state.when_idle(false, |root| {
            let mut report = CleanupReport::default();
            matching_receipts(root, &mut report, recycle)?;
            Ok(report)
        }));
        match result {
            Err(error) => eprintln!("ERP 回执轮换已跳过：{error}"),
            Ok(report) if !report.warnings.is_empty() => {
                eprintln!("ERP 回执部分保留：{}", report.warnings.len())
            }
            _ => {}
        }
    });
}

#[cfg(windows)]
pub fn recycle(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        Win32::{System::Com::*, UI::Shell::*},
        core::PCWSTR,
    };
    // RECYCLEONDELETE 明确要求进入回收站；失败不退回永久删除。
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let outcome = (|| -> windows::core::Result<()> {
            let operation: IFileOperation =
                CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
            operation.SetOperationFlags(
                FOFX_RECYCLEONDELETE
                    | FOFX_ADDUNDORECORD
                    | FOF_SILENT
                    | FOF_NOCONFIRMATION
                    | FOF_NOERRORUI,
            )?;
            // Shell 解析器不接受 canonicalize / TempDir 产生的本地长路径前缀。
            // 仅转换盘符路径，转换后再次核对同一文件，拒绝名称规范化歧义。
            // join 的相对部分可能使用斜杠，统一成 Windows 分隔符再提交给 Shell。
            let canonical = path.canonicalize().map_err(|_| {
                windows::core::Error::from_hresult(windows::Win32::Foundation::E_INVALIDARG)
            })?;
            let short = canonical
                .to_str()
                .and_then(|v| v.strip_prefix(r"\\?\"))
                .filter(|s| s.as_bytes().get(1) == Some(&b':'))
                .map(Path::new);
            let shell_path = short.unwrap_or(&canonical);
            if !plain(shell_path) || shell_path.canonicalize().ok() != path.canonicalize().ok() {
                return Err(windows::core::Error::from_hresult(
                    windows::Win32::Foundation::E_INVALIDARG,
                ));
            }
            let name = shell_path
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect::<Vec<_>>();
            let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(name.as_ptr()), None)?;
            operation.DeleteItem(&item, None)?;
            operation.PerformOperations()?;
            if operation.GetAnyOperationsAborted()?.as_bool() {
                return Err(windows::core::Error::from_hresult(
                    windows::Win32::Foundation::E_ABORT,
                ));
            }
            Ok(())
        })();
        if initialized {
            CoUninitialize();
        }
        outcome.map_err(|e| format!("无法移入回收站（{}）", e.code().0))
    }
}

#[cfg(windows)]
pub fn clear_browser(window: tauri::WebviewWindow) -> Result<(), String> {
    use std::{sync::mpsc, time::Duration};
    use webview2_com::{ClearBrowsingDataCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::core::Interface;
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    window
        .with_webview(move |wv| {
            let callback_tx = tx.clone();
            let start = (|| -> windows::core::Result<()> {
                unsafe {
                    let profile = wv
                        .controller()
                        .CoreWebView2()?
                        .cast::<ICoreWebView2_13>()?
                        .Profile()?
                        .cast::<ICoreWebView2Profile2>()?;
                    let handler =
                        ClearBrowsingDataCompletedHandler::create(Box::new(move |status| {
                            let _ =
                                callback_tx.send(status.map_err(|_| {
                                    "浏览器缓存清理失败，登录与草稿仍保留。".to_owned()
                                }));
                            Ok(())
                        }));
                    profile.ClearBrowsingData(
                        COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE
                            | COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE,
                        &handler,
                    )
                }
            })();
            if start.is_err() {
                let _ = tx.send(Err(
                    "当前 WebView2 不支持安全缓存清理，已保留浏览器数据。".into()
                ));
            }
        })
        .map_err(|_| "无法调度浏览器缓存清理")?;
    rx.recv_timeout(Duration::from_secs(30))
        .map_err(|_| "浏览器缓存清理尚未确认完成，未清除登录与草稿。")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_finished_matching_receipts_without_pending_writes_are_recycled() {
        let data = tempfile::tempdir().unwrap();
        let dir = data.path().join("runtime/erp-matching");
        fs::create_dir_all(&dir).unwrap();
        let mut sizes = 0;
        for phase in [
            "done",
            "failed",
            "stopped",
            "preview",
            "previewing",
            "running",
            "recovering",
            "stopping",
            "needs_review",
            "future",
        ] {
            let bytes = serde_json::to_vec(&serde_json::json!({"phase":phase,"items":[{"state":match phase {"failed"=>"failed","preview"=>"previewed","stopped"=>"stopped",_=>"verified"},"pendingStep":null}]})).unwrap();
            fs::write(dir.join(format!("job-{phase}.json")), &bytes).unwrap();
            if matches!(phase, "done" | "failed" | "stopped" | "preview") {
                sizes += bytes.len() as u64;
            }
        }
        for (name, text) in [
            (
                "job-pending.json",
                r#"{"phase":"done","items":[{"pendingStep":{"operation":"bind"}}]}"#,
            ),
            ("job-corrupt.json", "{"),
            ("job-unknown-items.json", r#"{"phase":"done"}"#),
            ("job-bad-item.json", r#"{"phase":"done","items":[null]}"#),
            (
                "job-review.json",
                r#"{"phase":"failed","items":[{"state":"needs_review"}]}"#,
            ),
            ("operation.lock", "0"),
            ("job-abc.tmp", "{}"),
        ] {
            fs::write(dir.join(name), text).unwrap();
        }
        for entry in fs::read_dir(&dir).unwrap() {
            age(
                &entry.unwrap().path(),
                SystemTime::now() - RECEIPT_AGE - Duration::from_secs(10),
            );
        }
        let mut names = Vec::new();
        let mut report = CleanupReport::default();
        matching_receipts(data.path(), &mut report, |p| {
            names.push(p.file_name().unwrap().to_str().unwrap().to_owned());
            Ok(())
        })
        .unwrap();
        names.sort();
        assert_eq!(
            names,
            [
                "job-done.json",
                "job-failed.json",
                "job-preview.json",
                "job-stopped.json"
            ]
        );
        assert_eq!(
            (
                report.recycled_files,
                report.matching_files,
                report.matching_bytes,
                report.recycled_bytes
            ),
            (4, 4, sizes, sizes)
        );
    }
    // 仅让合成的 UUID 目录进入实际更新包筛选。
    fn package_id(name: &str) -> String {
        let mut id = [0; 16];
        id[..name.len()].copy_from_slice(name.as_bytes());
        uuid::Uuid::from_bytes(id).to_string()
    }
    fn backup(dir: &Path) {
        fs::write(
            dir.join("backup.exe"),
            crate::updater::retention::sample_pe(),
        )
        .unwrap();
        fs::create_dir(dir.join("database-backup")).unwrap();
        fs::write(
            dir.join("database-backup/manifest.json"),
            br#"{"schema":1,"complete":true,"files":[]}"#,
        )
        .unwrap();
    }
    #[test]
    fn only_old_terminal_packages_are_recycled() {
        let root = std::env::temp_dir().join(format!("cache-scope-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".updates")).unwrap();
        for (name, ver, phase) in [
            ("old", "0.2.50", "installed"),
            ("current", "0.2.53", "installed"),
            ("pending", "0.2.49", "installed"),
            ("unknown", "0.2.48", "installing"),
            ("failed", "0.2.51", "download-failed"),
        ] {
            let dir = root.join(".updates").join(package_id(name));
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("artifact.exe"), b"package").unwrap();
            fs::write(
                dir.join("status.json"),
                serde_json::to_vec(
                    &serde_json::json!({"version":ver,"phase":phase,"at":"2026-01-01T00:00:00Z"}),
                )
                .unwrap(),
            )
            .unwrap();
        }
        for name in [
            "data/runtime/erp-adapter.py",
            "data/integrations.json",
            "data/sql-credentials.dpapi",
            "data/session",
            "WebView2/EBWebView/Default/Cookies",
        ] {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"protected").unwrap();
        }
        let mut calls = vec![];
        let pending = root.join(".updates").join(package_id("pending"));
        let report = recycle_old_packages(&root, "0.2.53", Some(&pending), |p| {
            calls.push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert_eq!(report.recycled_files, 2);
        assert_eq!(report.recycled_bytes, 14);
        assert_eq!(report.retained, 3);
        assert!(calls.iter().all(|p| {
            ["old", "failed"]
                .iter()
                .any(|n| p.ends_with(Path::new(&package_id(n)).join("artifact.exe")))
        }));
        assert_eq!(
            fs::read(root.join("data/runtime/erp-adapter.py")).unwrap(),
            b"protected"
        );
        let failed = recycle_old_packages(&root, "0.2.53", Some(&pending), |_| {
            Err("no recycle bin".into())
        })
        .unwrap();
        assert_eq!(failed.recycled_files, 0);
        assert_eq!(failed.warnings.len(), 3);
        // 单测保留系统临时目录，由系统回收；不对真实安装路径执行删除。
    }
    #[test]
    fn signed_plan_version_and_latest_rollback_are_preserved() {
        let root = std::env::temp_dir().join(format!("cache-scope-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".updates")).unwrap();
        for (name, version) in [
            ("historical", "0.2.49"),
            ("rollback", "0.2.50"),
            ("current", "0.2.53"),
            ("future", "0.2.54"),
        ] {
            let dir = root.join(".updates").join(package_id(name));
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("artifact.exe"), b"package").unwrap();
            fs::write(
                dir.join("status.json"),
                br#"{"phase":"installed","at":"2026-01-01T00:00:00Z"}"#,
            )
            .unwrap();
            let payload = STANDARD
                .encode(serde_json::to_vec(&serde_json::json!({"version":version})).unwrap());
            fs::write(
                dir.join("plan.json"),
                serde_json::to_vec(&serde_json::json!({"envelope":{"payload":payload}})).unwrap(),
            )
            .unwrap();
        }
        backup(&root.join(".updates").join(package_id("rollback")));
        let report = recycle_old_packages(&root, "0.2.53", None, |path| {
            assert!(path.ends_with(Path::new(&package_id("historical")).join("artifact.exe")));
            Ok(())
        })
        .unwrap();
        assert_eq!(report.recycled_files, 1);
        assert_eq!(report.retained, 3);
        assert!(
            recycle_old_packages(Path::new("relative"), "0.2.53", None, |_| panic!(
                "不能触及相对路径"
            ))
            .is_err()
        );
    }

    #[test]
    fn old_terminal_directories_recycle_both_artifact_and_backup_exe() {
        let root = tempfile::tempdir().unwrap();
        let updates = root.path().join(".updates");
        for (day, name, phase, version) in [
            (1, "old", "installed", "0.1.0"),
            (2, "residual", "installed", "0.1.1"),
            (3, "pending", "installed", "0.1.2"),
            (4, "busy", "installing", "0.1.3"),
            (5, "current", "installed", "0.2.0"),
            (6, "latest", "installed", "0.1.4"),
        ] {
            let dir = updates.join(package_id(name));
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("status.json"),serde_json::json!({"phase":phase,"version":version,"at":format!("2026-10-{day:02}T00:00:00Z")}).to_string()).unwrap();
            backup(&dir);
            if name != "residual" {
                fs::write(dir.join("artifact.exe"), b"exe").unwrap();
            }
        }
        let report = recycle_old_packages(
            root.path(),
            "0.2.0",
            Some(&updates.join(package_id("pending"))),
            recycle,
        )
        .unwrap();
        assert_eq!((report.recycled_files, report.retained), (3, 4));
        for name in ["pending", "busy", "current", "latest"] {
            assert!(updates.join(package_id(name)).join("backup.exe").is_file());
        }
    }

    fn jobs(data: &Path, count: usize, age: u64) -> PathBuf {
        let dir = data.join("runtime/erp-matching");
        fs::create_dir_all(&dir).unwrap();
        for i in 0..count {
            use std::io::Write;
            let mut file = fs::File::create(dir.join(format!("job-{i:03}.json"))).unwrap();
            file.write_all(br#"{"phase":"done","items":[]}"#).unwrap();
            file.set_modified(SystemTime::now() - Duration::from_secs(age * 86400 + i as u64))
                .unwrap();
        }
        dir
    }
    fn age(path: &Path, stamp: SystemTime) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
    }
    #[test]
    fn preflight_creates_nothing_and_recycles_one_or_two_strictly_over_seven_days() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path();
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000_000);
        assert!(!has_expired_receipts(data, now));
        assert!(!data.join("runtime").exists());
        let dir = jobs(data, 62, 1);
        for i in 0..62 {
            age(&dir.join(format!("job-{i:03}.json")), now - RECEIPT_AGE)
        }
        age(&dir.join("job-000.json"), now + Duration::from_secs(1));
        assert!(!has_expired_receipts(data, now));
        assert!(!dir.join("operation.lock").exists());
        for count in [1, 2] {
            for i in 1..=count {
                let file = dir.join(format!("job-{i:03}.json"));
                fs::write(&file,br#"{"phase":"done","items":[{"state":"verified","steps":[{"operation":"save_bom","result":{"confirmed":true}}]}]}"#).unwrap();
                age(&file, now - RECEIPT_AGE - Duration::from_secs(1));
            }
            assert!(has_expired_receipts(data, now));
            assert!(!dir.join("operation.lock").exists());
            let mut report = CleanupReport::default();
            collect_receipts(data, now, &mut report, recycle).unwrap();
            assert_eq!(report.matching_files, count);
            assert!(!has_expired_receipts(data, now));
        }
    }
    #[test]
    fn rotate_matching_receipts_never_touches_non_terminal_or_lock_files() {
        let root = tempfile::tempdir().unwrap();
        let dir = jobs(root.path(), 0, 60);
        for (name, json) in [
            ("operation.lock", "0"),
            ("job-t.tmp", "{}"),
            ("job-run.json", r#"{"phase":"running","items":[]}"#),
            ("job-bad.json", "{"),
            (
                "job-review.json",
                r#"{"phase":"done","items":[{"state":"needs_review"}]}"#,
            ),
            (
                "job-pending.json",
                r#"{"phase":"failed","items":[{"pendingStep":1}]}"#,
            ),
        ] {
            fs::write(dir.join(name), json).unwrap();
        }
        for entry in fs::read_dir(&dir).unwrap() {
            age(
                &entry.unwrap().path(),
                SystemTime::now() - RECEIPT_AGE - Duration::from_secs(10),
            );
        }
        matching_receipts(root.path(), &mut CleanupReport::default(), |_| panic!()).unwrap();
    }
    #[test]
    fn rotate_matching_receipts_skips_when_operation_lock_held() {
        let root = tempfile::tempdir().unwrap();
        let dir = jobs(root.path(), 51, 60);
        let state = crate::erp_session::ErpSessionState::default();
        state.configure_vault(root.path().join("vault")).unwrap();
        let _lock = crate::updater::component::operation_lock(root.path()).unwrap();
        let result = tauri::async_runtime::block_on(
            state.when_idle(false, |_| -> Result<(), String> { panic!() }),
        );
        assert!(result.is_err() && dir.join("job-050.json").exists());
    }

    #[test]
    fn review_regression_only_expired_verified_jobs() {
        let temp = tempfile::tempdir().unwrap();
        let dir = jobs(temp.path(), 63, 3);
        for (i,item) in [
            serde_json::json!({"state":"running","pendingStep":null,"steps":[{"operation":"save_bom"}]}),
            serde_json::json!({"state":"mystery"}),
            serde_json::json!({"state":"verified","steps":[{"operation":"save_bom","state":"running","result":{"confirmed":true}}]}),
            serde_json::json!({"state":"verified","status":"needs_review"}),
            serde_json::json!({}),
            serde_json::json!({"state":"verified","activeStep":"save_bom"}),
            serde_json::json!({"state":"verified","step":"save_bom"}),
            serde_json::json!({"state":"verified","steps":[{"operation":"save_bom","result":{"confirmed":false}}]}),
            serde_json::json!({"state":"verified","orderRepair":"pending"}),
            serde_json::json!({"state":"conflict"}),
            serde_json::json!({"state":"failed"}),
        ].iter().enumerate() {
            let file=dir.join(format!("job-invalid-{i}.json"));
            fs::write(&file,serde_json::json!({"phase":"done","items":[item]}).to_string()).unwrap();
            fs::File::options().write(true).open(file).unwrap().set_modified(SystemTime::now()-Duration::from_secs(8*86400)).unwrap();
        }
        let expired = dir.join("job-062.json");
        fs::File::options()
            .write(true)
            .open(&expired)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(8 * 86400))
            .unwrap();
        let mut files = vec![];
        matching_receipts(temp.path(), &mut CleanupReport::default(), |p| {
            files.push(p.to_owned());
            Ok(())
        })
        .unwrap();
        assert_eq!(files, vec![expired]);
    }
}
