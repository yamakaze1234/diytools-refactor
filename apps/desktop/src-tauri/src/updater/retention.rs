//! 只清理已成功更新的历史目录；最新回退材料、未知及失败状态均保留。
use super::{MAX_BINARY, MAX_METADATA, plain_path, read_bounded};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::{fs, path::Path};
static CLEANUP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn json(path: &Path) -> Option<serde_json::Value> {
    plain_path(path).ok()?;
    let bytes = read_bounded(fs::File::open(path).ok()?, MAX_METADATA).ok()?;
    serde_json::from_slice(&bytes).ok()
}

// 先检查整棵树，拒绝目录联接、符号链接及其他特殊文件。
fn check_tree(path: &Path) -> Result<(), String> {
    plain_path(path)?;
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if metadata.is_dir() {
        for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
            check_tree(&entry.map_err(|e| e.to_string())?.path())?;
        }
    } else if !metadata.is_file() {
        return Err("更新目录含特殊文件".into());
    }
    Ok(())
}

pub(super) fn run(root: &Path) {
    if let Err(error) = cleanup(root) {
        eprintln!("历史更新清理未完成，将在下次启动重试：{error}");
    }
}

pub(crate) fn lock_cleanup() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    CLEANUP_LOCK.lock().map_err(|_| "更新清理锁不可用".into())
}

// 摘要也可能恰好匹配截断件。先核实头部和所有节的文件范围，再让备份参与回滚排序。
fn check_binary(path: &Path) -> Option<()> {
    fn word(data: &[u8], at: usize) -> Option<u16> {
        Some(u16::from_le_bytes(*data.get(at..)?.first_chunk()?))
    }
    fn dword(data: &[u8], at: usize) -> Option<u64> {
        Some(u32::from_le_bytes(*data.get(at..)?.first_chunk()?).into())
    }
    let file = fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if !(64 + 24..=MAX_BINARY).contains(&size) {
        return None;
    }
    let mut file = std::io::BufReader::new(file);
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos).ok()?;
    let offset = dword(&dos, 60)?;
    let optional_start = offset.checked_add(24)?;
    if &dos[..2] != b"MZ" || offset < 64 || optional_start > size {
        return None;
    }
    file.seek(SeekFrom::Start(offset)).ok()?;
    // PE 签名后是 20 字节 COFF 头，只接受可执行程序，排除 DLL。
    let mut pe = [0u8; 24];
    file.read_exact(&mut pe).ok()?;
    let sections = u64::from(word(&pe, 6)?);
    let optional_size = word(&pe, 20)?;
    let flags = word(&pe, 22)?;
    if &pe[..4] != b"PE\0\0" || sections == 0 || flags & 0x0002 == 0 || flags & 0x2000 != 0 {
        return None;
    }
    let table = optional_start.checked_add(u64::from(optional_size))?;
    let table_end = table.checked_add(sections.checked_mul(40)?)?;
    if table_end > size {
        return None;
    }
    let mut optional = vec![0; usize::from(optional_size)];
    file.read_exact(&mut optional).ok()?;
    // 固定部分末尾是 NumberOfRvaAndSizes，后面每条数据目录占 8 字节。
    let fixed = match (word(&pe, 4)?, word(&optional, 0)?) {
        (0x014c, 0x010b) => 96,
        (0x8664 | 0xaa64, 0x020b) => 112,
        _ => return None,
    };
    let directory_table = optional.get(fixed..)?;
    let directories = dword(&optional, fixed - 4)?;
    if dword(&optional, 56)? == 0
        || !(table_end..=size).contains(&dword(&optional, 60)?)
        || directories.checked_mul(8)? > directory_table.len() as u64
    {
        return None;
    }
    // 第五项目录的地址是证书表文件偏移，不是内存中的相对虚拟地址。未签名时两项均为零。
    if directories > 4 {
        let start = dword(directory_table, 32)?;
        let length = dword(directory_table, 36)?;
        if (start == 0) != (length == 0) || start.checked_add(length)? > size {
            return None;
        }
    }
    let mut has_data = false;
    let mut section = [0u8; 40];
    for _ in 0..sections {
        file.read_exact(&mut section).ok()?;
        let length = dword(&section, 16)?;
        if length != 0 {
            let start = dword(&section, 20)?;
            if start == 0 || start.checked_add(length)? > size {
                return None;
            }
            has_data = true;
        }
    }
    has_data.then_some(())
}

// 数据库副本可能比安装包大，按恢复流程的流式摘要逐一核对，不将整个库载入内存。
fn verify_snapshots(dir: &Path, required: bool) -> Option<()> {
    let db = dir.join("database-backup");
    if !db.try_exists().ok()? && !required {
        return Some(());
    }
    let manifest = json(&db.join("manifest.json"))?;
    if manifest["schema"] != 1 || manifest["complete"] != true {
        return None;
    }
    let mut names = std::collections::HashSet::new();
    for pair in manifest["files"].as_array()? {
        let [name, expected] = pair.as_array()?.as_slice() else {
            return None;
        };
        let name = name.as_str()?;
        if !super::recovery::DATABASES.contains(&name)
            || !names.insert(name)
            || !super::recovery::digest(&db.join(name))
                .ok()?
                .eq_ignore_ascii_case(expected.as_str()?)
        {
            return None;
        }
    }
    // 清单漏列的快照同样不可证明完整。
    for name in super::recovery::DATABASES {
        if db.join(name).try_exists().ok()? != names.contains(name) {
            return None;
        }
    }
    Some(())
}

fn verify_digests(path: &Path, fields: &[(&Value, &str)]) -> Option<()> {
    let mut actual = None;
    for &(source, key) in fields {
        if let Some(expected) = source.get(key) {
            if actual.is_none() {
                actual = Some(super::hash_file(path).ok()?);
            }
            if !actual.as_ref()?.eq_ignore_ascii_case(expected.as_str()?) {
                return None;
            }
        }
    }
    Some(())
}

struct Package {
    path: PathBuf,
    rollback: Option<chrono::DateTime<chrono::FixedOffset>>,
    version: semver::Version,
}

// 两个入口只使用这一个元数据解析器。存在的 plan 必须完整可读，禁止回退到别的版本字段绕过异常。
fn inspect(dir: PathBuf, require_db: bool) -> Option<Package> {
    check_tree(&dir).ok()?;
    let status = json(&dir.join("status.json"))?;
    let installed = match status["phase"].as_str()? {
        "installed" => true,
        "download-failed" => false,
        _ => return None,
    };
    let at = chrono::DateTime::parse_from_rfc3339(status["at"].as_str()?).ok()?;
    let mut version = match status.get("version") {
        Some(v) => Some(semver::Version::parse(v.as_str()?).ok()?),
        None => None,
    };
    let mut plan = Value::Null;
    let mut payload = Value::Null;
    let path = dir.join("plan.json");
    if path.try_exists().ok()? {
        plan = json(&path)?;
        payload = serde_json::from_slice(
            &STANDARD
                .decode(plan["envelope"]["payload"].as_str()?)
                .ok()?,
        )
        .ok()?;
        let signed = semver::Version::parse(payload["version"].as_str()?).ok()?;
        if version.as_ref().is_some_and(|v| v != &signed) {
            return None;
        }
        version = Some(signed);
    }
    let backup = dir.join("backup.exe");
    let artifact = dir.join("artifact.exe");
    let has_backup = backup.try_exists().ok()?;
    if has_backup {
        if !installed {
            return None;
        }
        check_binary(&backup)?;
        verify_snapshots(&dir, require_db)?;
    }
    // currentSha256 指向旧程序，签名负载里的 artifact 则指向新程序。安装后新程序可能已被移走。
    verify_digests(
        &backup,
        &[
            (&plan, "currentSha256"),
            (&status, "currentSha256"),
            (&plan, "backupSha256"),
            (&status, "backupSha256"),
            (&status["backup"], "sha256"),
            (&plan["backup"], "sha256"),
        ],
    )?;
    if artifact.try_exists().ok()? {
        let metadata = fs::metadata(&artifact).ok()?;
        if !metadata.is_file() {
            return None;
        }
        for source in [&status, &plan, &payload] {
            if let Some(size) = source["artifact"].get("size") {
                if size.as_u64()? != metadata.len() {
                    return None;
                }
            }
            verify_digests(
                &artifact,
                &[(source, "artifactSha256"), (&source["artifact"], "sha256")],
            )?;
        }
    }
    Some(Package {
        path: dir,
        version: version?,
        rollback: has_backup.then_some(at),
    })
}

pub(crate) struct Selection {
    pub paths: Vec<PathBuf>,
    pub retained: usize,
    pub invalid: usize,
}

pub(crate) fn select(
    updates: &Path,
    current: &str,
    require_db: bool,
    manual: bool,
    pending: Option<&Path>,
) -> Result<Selection, String> {
    let current = semver::Version::parse(current).map_err(|_| "程序版本无效")?;
    plain_path(updates)?;
    let mut entries = Vec::new();
    let mut invalid = 0;
    for item in fs::read_dir(updates).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let name = item.file_name();
        if !name
            .to_str()
            .is_some_and(|n| n.len() == 36 && uuid::Uuid::parse_str(n).is_ok())
        {
            continue;
        }
        if pending == Some(item.path().as_path()) {
            invalid += 1;
            continue;
        }
        match inspect(item.path(), require_db) {
            Some(pkg) => entries.push(pkg),
            None => invalid += 1,
        }
    }
    // 先剔除不可验证的目录再选最新。并列最新全部保护，无完整备份时禁止清理任何备份。
    let latest = entries.iter().filter_map(|p| p.rollback).max();
    let total = entries.len() + invalid;
    let paths: Vec<_> = entries
        .into_iter()
        .filter(|p| {
            p.version < current
                && match p.rollback {
                    Some(at) => Some(at) < latest,
                    None => manual,
                }
        })
        .map(|p| p.path)
        .collect();
    Ok(Selection {
        retained: total - paths.len(),
        paths,
        invalid,
    })
}
fn candidates(root: &Path, current: &str, require_db: bool) -> Result<Vec<PathBuf>, String> {
    let updates = root.join(".updates");
    if !updates.try_exists().map_err(|e| e.to_string())? {
        return Ok(vec![]);
    }
    let selection = select(&updates, current, require_db, false, None)?;
    Ok(selection.paths)
}

fn tree_bytes(path: &Path) -> Result<u64, String> {
    check_tree(path)?;
    let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
    if metadata.is_file() {
        return Ok(metadata.len());
    }
    let mut bytes = 0;
    for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
        bytes += tree_bytes(&entry.map_err(|e| e.to_string())?.path())?;
    }
    Ok(bytes)
}

fn cleanup(root: &Path) -> Result<(), String> {
    execute(root).map(|_| ())
}

fn execute(root: &Path) -> Result<serde_json::Value, String> {
    cleanup_with_policy(root, super::CURRENT, !cfg!(feature = "formal-nas-client"))
}

fn cleanup_with_policy(
    root: &Path,
    current_version: &str,
    require_db_backup: bool,
) -> Result<serde_json::Value, String> {
    let _guard = lock_cleanup()?;
    let paths = candidates(root, current_version, require_db_backup)?;
    let mut count = 0;
    let mut bytes = 0;
    let mut errors = Vec::new();
    for path in &paths {
        let result = (|| {
            let size = tree_bytes(path)?;
            let updates = root
                .join(".updates")
                .canonicalize()
                .map_err(|e| e.to_string())?;
            let resolved = path.canonicalize().map_err(|e| e.to_string())?;
            if resolved.parent() != Some(updates.as_path()) {
                return Err("历史更新路径越界".into());
            }
            // 整目录移入回收站；失败不降级为永久删除，保留状态用于下次重试。
            #[cfg(windows)]
            crate::cache_cleanup::recycle(&resolved)?;
            #[cfg(not(windows))]
            Err::<(), String>("此平台不支持回收站清理".into())?;
            count += 1;
            bytes += size;
            Ok::<(), String>(())
        })();
        if let Err(error) = result {
            errors.push(format!("{}: {error}", path.display()));
        }
    }
    if errors.is_empty() {
        Ok(serde_json::json!({"count":count,"bytes":bytes}))
    } else {
        Err(format!(
            "已清理 {count} 个历史更新目录（{bytes} 字节），其余未完成：{}",
            errors.join("; ")
        ))
    }
}

// 从当前业务库的标准便携布局定位更新目录，不接受前端提供任意路径。
pub(crate) fn cache_category(database: &Path, clear: bool) -> Result<serde_json::Value, String> {
    let mut result = serde_json::json!({"id":"update-backups","label":"历史更新备份","count":0,"bytes":0,
        "storageEffect":"recycle-bin","rebuildOnDemand":false});
    let Some(data) = database
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == "data"))
    else {
        return Ok(result);
    };
    let Some(root) = data.parent() else {
        return Ok(result);
    };
    if super::portable_marker(root).is_err() {
        return Ok(result);
    }
    plain_path(data)?;
    if clear {
        let cleared = execute(root)?;
        result["count"] = cleared["count"].clone();
        result["bytes"] = cleared["bytes"].clone();
    } else {
        let _guard = lock_cleanup()?;
        let paths = candidates(root, super::CURRENT, !cfg!(feature = "formal-nas-client"))?;
        let mut bytes = 0;
        for path in &paths {
            bytes += tree_bytes(path)?;
        }
        result["count"] = paths.len().into();
        result["bytes"] = bytes.into();
    }
    Ok(result)
}

#[cfg(test)]
pub(crate) fn sample_pe() -> Vec<u8> {
    // 模拟终审中的六节 PE32+ 布局，节表结束于 760，首节含 512 字节原始数据。
    let mut bytes = vec![0; 1536];
    bytes[..2].copy_from_slice(b"MZ");
    bytes[60..64].copy_from_slice(&256u32.to_le_bytes());
    bytes[256..260].copy_from_slice(b"PE\0\0");
    bytes[260..262].copy_from_slice(&0x8664u16.to_le_bytes());
    bytes[262..264].copy_from_slice(&6u16.to_le_bytes());
    bytes[276..278].copy_from_slice(&240u16.to_le_bytes());
    bytes[278..280].copy_from_slice(&0x22u16.to_le_bytes());
    bytes[280..282].copy_from_slice(&0x20bu16.to_le_bytes());
    bytes[336..340].copy_from_slice(&8192u32.to_le_bytes());
    bytes[340..344].copy_from_slice(&1024u32.to_le_bytes());
    bytes[388..392].copy_from_slice(&16u32.to_le_bytes());
    bytes[536..540].copy_from_slice(&512u32.to_le_bytes());
    bytes[540..544].copy_from_slice(&1024u32.to_le_bytes());
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    fn stage(root: &Path, phase: &str, day: u8) -> std::path::PathBuf {
        let dir = root.join(".updates").join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(dir.join("database-backup")).unwrap();
        fs::write(dir.join("backup.exe"), sample_pe()).unwrap();
        fs::write(
            dir.join("database-backup/manifest.json"),
            br#"{"schema":1,"complete":true,"files":[]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("status.json"),
            serde_json::to_vec(
                &serde_json::json!({"phase":phase,"version":"0.1.0","at":format!("2026-10-{day:02}T00:00:00Z")}),
            )
            .unwrap(),
        )
        .unwrap();
        dir
    }
    #[test]
    fn retains_latest_and_unconfirmed_and_business_data() {
        let root = super::super::tests::fixture();
        let old = stage(&root, "installed", 10);
        let latest = stage(&root, "installed", 12);
        let failed = stage(&root, "failed", 13);
        let unknown = stage(&root, "started-unconfirmed", 14);
        fs::create_dir(root.join("data")).unwrap();
        fs::write(root.join("data/workbench.sqlite"), b"business").unwrap();
        cleanup(&root).unwrap();
        cleanup(&root).unwrap();
        assert!(!old.exists());
        for path in [latest, failed, unknown] {
            assert_eq!(fs::read(path.join("backup.exe")).unwrap(), sample_pe());
        }
        assert_eq!(
            fs::read(root.join("data/workbench.sqlite")).unwrap(),
            b"business"
        );
    }
    #[test]
    fn incomplete_latest_preserves_older_backup() {
        let root = super::super::tests::fixture();
        let old = stage(&root, "installed", 10);
        let latest = stage(&root, "installed", 12);
        fs::write(latest.join("database-backup/manifest.json"), b"{}").unwrap();
        assert_eq!(execute(&root).unwrap()["count"], 0);
        assert!(old.join("backup.exe").exists());
    }
    #[test]
    fn missing_snapshot_preserves_older_backup() {
        let root = super::super::tests::fixture();
        let old = stage(&root, "installed", 10);
        let latest = stage(&root, "installed", 12);
        fs::write(
            latest.join("database-backup/manifest.json"),
            br#"{"schema":1,"complete":true,"files":[["workbench.sqlite","hash"]]}"#,
        )
        .unwrap();
        assert_eq!(execute(&root).unwrap()["count"], 0);
        assert!(old.exists());
    }
    #[cfg(windows)]
    #[test]
    fn locked_backup_is_retried_without_losing_status() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = super::super::tests::fixture();
        let old = stage(&root, "installed", 10);
        let latest = stage(&root, "installed", 12);
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(old.join("backup.exe"))
            .unwrap();
        assert_eq!(execute(&root).unwrap()["count"], 0);
        assert!(old.join("status.json").exists());
        assert!(latest.join("backup.exe").exists());
        drop(locked);
        cleanup(&root).unwrap();
        assert!(!old.exists());
    }
    #[cfg(windows)]
    #[test]
    fn junction_in_old_directory_preserves_external_files() {
        let root = super::super::tests::fixture();
        let old = stage(&root, "installed", 10);
        stage(&root, "installed", 12);
        let external = root.join("data");
        fs::create_dir(&external).unwrap();
        fs::write(external.join("protected"), b"business").unwrap();
        let output = std::process::Command::new("pwsh.exe")
            .args([
                "-NoProfile",
                "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:DIYTOOLS_TEST_LINK -Target $env:DIYTOOLS_TEST_TARGET | Out-Null",
            ])
            .env("DIYTOOLS_TEST_LINK", old.join("link"))
            .env("DIYTOOLS_TEST_TARGET", &external)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(execute(&root).unwrap()["count"], 0);
        assert!(old.join("backup.exe").exists());
        assert_eq!(fs::read(external.join("protected")).unwrap(), b"business");
    }

    // 合成正式目录没有数据库快照，回滚材料只含原程序与安装回执。
    fn formal(root: &Path, phase: &str, day: u8, version: &str) -> std::path::PathBuf {
        let dir = root.join(".updates").join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("backup.exe"), sample_pe()).unwrap();
        fs::write(dir.join("status.json"),serde_json::json!({"phase":phase,"version":version,"at":format!("2026-10-{day:02}T00:00:00Z")}).to_string()).unwrap();
        dir
    }
    #[test]
    fn formal_nas_without_database_backup_rotates_old_and_keeps_latest() {
        let root = super::super::tests::fixture();
        let old = [
            formal(&root, "installed", 10, "0.1.0"),
            formal(&root, "installed", 11, "0.1.1"),
        ];
        let keep = [
            formal(&root, "installed", 12, "0.1.2"),
            formal(&root, "failed", 13, "0.1.3"),
            formal(&root, "started-unconfirmed", 14, "0.1.4"),
        ];
        assert_eq!(
            cleanup_with_policy(&root, "0.2.0", true).unwrap()["count"],
            0
        );
        assert_eq!(
            cleanup_with_policy(&root, "0.2.0", false).unwrap()["count"],
            2
        );
        assert!(old.iter().all(|p| !p.exists()));
        assert!(keep.iter().all(|p| p.join("backup.exe").exists()));
    }
    #[test]
    fn formal_nas_missing_latest_backup_exe_preserves_older() {
        let root = super::super::tests::fixture();
        let old = formal(&root, "installed", 10, "0.1.0");
        let latest = formal(&root, "installed", 11, "0.1.1");
        fs::rename(latest.join("backup.exe"), latest.join("partial")).unwrap();
        assert_eq!(
            cleanup_with_policy(&root, "0.2.0", false).unwrap()["count"],
            0
        );
        assert!(old.exists());
    }
    #[test]
    fn formal_nas_corrupt_present_database_backup_preserves_older() {
        let root = super::super::tests::fixture();
        let old = formal(&root, "installed", 10, "0.1.0");
        let latest = stage(&root, "installed", 11);
        fs::write(latest.join("database-backup/manifest.json"), b"{}").unwrap();
        assert_eq!(
            cleanup_with_policy(&root, "0.2.0", false).unwrap()["count"],
            0
        );
        assert!(old.exists());
    }
    #[test]
    fn current_or_newer_installed_version_is_never_removed() {
        let root = super::super::tests::fixture();
        let current = formal(&root, "installed", 10, "0.2.0");
        let future = formal(&root, "installed", 11, "0.3.0");
        formal(&root, "installed", 12, "0.1.0");
        assert_eq!(
            cleanup_with_policy(&root, "0.2.0", false).unwrap()["count"],
            0
        );
        assert!(current.exists() && future.exists());
    }

    #[test]
    fn review_regression_reject_bad_rollback() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let older = formal(root, "installed", 10, "0.1.0");
        let bad = formal(root, "installed", 11, "0.1.1");
        fs::write(bad.join("backup.exe"), []).unwrap();
        assert!(
            candidates(root, "0.2.0", false)
                .unwrap_or_default()
                .is_empty()
        );
        crate::cache_cleanup::recycle_old_packages(root, "0.2.0", None, |file| {
            assert!(!file.starts_with(&older));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn incomplete_pe_never_displaces_last_rollback() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let old = stage(root, "installed", 10);
        let latest = stage(root, "installed", 11);
        let backup = latest.join("backup.exe");
        let previous = old.join("backup.exe");
        // 仅复制本轮测试宿主作完整回滚对照，不启动样本，不操作实际安装目录。
        #[cfg(windows)]
        fs::copy(std::env::current_exe().unwrap(), &previous).unwrap();
        let mut failures = Vec::new();
        let mut check = |case: &str, valid: bool| {
            let auto = candidates(root, "0.2.73", !cfg!(feature = "formal-nas-client")).unwrap();
            let mut manual = vec![];
            crate::cache_cleanup::recycle_old_packages(root, "0.2.73", None, |path| {
                manual.push(path.to_owned());
                Ok(())
            })
            .unwrap();
            println!("{case}: 自动目录 {auto:?}，手动文件 {manual:?}");
            let expected = if valid {
                auto == [old.clone()] && manual == [previous.clone()]
            } else {
                auto.is_empty() && manual.is_empty()
            };
            if !expected {
                failures.push(case.to_owned());
            }
        };
        let pe = sample_pe();
        fs::copy(&previous, &backup).unwrap();
        check("完整 PE", true);
        fs::write(&backup, &pe[..280]).unwrap();
        check("280 字节，无摘要", false);
        let mut empty = pe[..760].to_vec();
        empty[340..344].copy_from_slice(&760u32.to_le_bytes());
        empty[520..].fill(0);
        for (case, bytes) in [
            ("280 字节，摘要匹配", &pe[..280]),
            ("760 字节空节表", &empty[..]),
            ("节体缺最后一字节", &pe[..pe.len() - 1]),
        ] {
            fs::write(&backup, bytes).unwrap();
            let hash = super::super::hash_file(&backup).unwrap();
            let payload = STANDARD.encode(br#"{"version":"0.1.0"}"#);
            fs::write(
                latest.join("plan.json"),
                serde_json::json!({
                    "currentSha256":hash, "envelope":{"payload":payload}
                })
                .to_string(),
            )
            .unwrap();
            check(case, false);
        }
        assert!(failures.is_empty(), "{failures:?}");
    }

    #[test]
    fn pe_machine_directories_and_each_section_must_fit() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("backup.exe");
        let accepts = |bytes: &[u8]| {
            fs::write(&path, bytes).unwrap();
            check_binary(&path).is_some()
        };
        // 两种可选头均允许恰好放下固定字段，节表随可选头长度移动。
        for (machine, magic, fixed) in [
            (0x014cu16, 0x010bu16, 96u16),
            (0x8664, 0x020b, 112),
            (0xaa64, 0x020b, 112),
        ] {
            let mut bytes = sample_pe();
            bytes[260..262].copy_from_slice(&machine.to_le_bytes());
            bytes[276..278].copy_from_slice(&fixed.to_le_bytes());
            bytes[280..282].copy_from_slice(&magic.to_le_bytes());
            bytes[344..520].fill(0);
            bytes.copy_within(520..760, 280 + usize::from(fixed));
            assert!(accepts(&bytes));
            bytes[276..278].copy_from_slice(&(fixed - 1).to_le_bytes());
            assert!(!accepts(&bytes));
        }
        for (at, value) in [
            (260, 0u16),
            (260, 0x14c),
            (262, 0),
            (262, u16::MAX),
            (278, 0),
            (278, 0x2002),
            (280, 0x010b),
        ] {
            let mut bytes = sample_pe();
            bytes[at..at + 2].copy_from_slice(&value.to_le_bytes());
            assert!(!accepts(&bytes), "COFF/魔数 {at}={value}");
        }
        for (at, value) in [
            (336, 0u32),
            (340, 759),
            (340, 1537),
            (388, 17),
            (388, u32::MAX),
            (424, 1024),
            (428, 8),
            (540, 0),
            (540, u32::MAX),
            (536, u32::MAX),
        ] {
            let mut bytes = sample_pe();
            bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
            assert!(!accepts(&bytes), "可选头或节表 {at}={value}");
        }
        // 证书表和最后一节分别卡在文件末端，首节有效也不能跳过后续节。
        let mut bytes = sample_pe();
        bytes.extend([0; 8]);
        bytes[424..428].copy_from_slice(&1536u32.to_le_bytes());
        bytes[428..432].copy_from_slice(&8u32.to_le_bytes());
        assert!(accepts(&bytes));
        bytes[428] = 9;
        assert!(!accepts(&bytes));
        bytes[428] = 8;
        bytes[736..740].copy_from_slice(&1u32.to_le_bytes());
        bytes[740..744].copy_from_slice(&1544u32.to_le_bytes());
        assert!(!accepts(&bytes));
    }

    #[test]
    fn broken_headers_hashes_and_metadata_never_replace_valid_backup() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let old = stage(root, "installed", 1);
        let valid = stage(root, "installed", 2);
        let extras = stage(root, "installed", 3);
        fs::rename(&extras, root.join(".updates/not-an-id")).unwrap();
        let base = stage(root, "installed", 4);
        let backup = base.join("backup.exe");
        let status = base.join("status.json");
        let plan = base.join("plan.json");
        let db = base.join("database-backup");
        let manifest = db.join("manifest.json");
        let meta = fs::read_to_string(&status).unwrap();
        let hash = super::super::hash_file(&backup).unwrap();
        let payload = STANDARD.encode(br#"{"version":"0.1.0"}"#);
        let check = |ok: bool| {
            for manual in [true, false] {
                let result = select(&root.join(".updates"), "0.2.0", true, manual, None).unwrap();
                assert!(result.paths.contains(&old));
                assert_eq!(result.paths.contains(&valid), ok);
                assert_eq!(result.paths.len(), 1 + usize::from(ok));
            }
        };
        check(true);
        for i in [0, 1, 60, 63, 256, 257, 258, 259] {
            let mut b = sample_pe();
            b[i] = 255;
            fs::write(&backup, b).unwrap();
            check(false);
        }
        fs::write(&backup, sample_pe()).unwrap();
        for key in ["backupSha256", "currentSha256"] {
            let mut info: Value = serde_json::from_str(&meta).unwrap();
            info[key] = "0".repeat(64).into();
            fs::write(&status, info.to_string()).unwrap();
            check(false);
        }
        for bad in [
            "{".to_owned(),
            meta.replace("0.1.0", "x"),
            meta.clone() + &" ".repeat(MAX_METADATA as usize),
        ] {
            fs::write(&status, bad).unwrap();
            check(false);
        }
        fs::write(
            &status,
            meta.replace("\"version\":\"0.1.0\"", "\"note\":\"v\""),
        )
        .unwrap();
        check(false);
        let signed =
            serde_json::json!({"currentSha256":hash,"envelope":{"payload":payload}}).to_string();
        for bad in [
            "{".to_owned(),
            signed.replace(&hash, &"1".repeat(64)),
            signed.clone() + &" ".repeat(MAX_METADATA as usize),
        ] {
            fs::write(&plan, bad).unwrap();
            check(false);
        }
        fs::write(
            &plan,
            signed.clone() + &" ".repeat(MAX_METADATA as usize - signed.len()),
        )
        .unwrap();
        check(true);
        let snapshot = db.join("workbench.sqlite");
        fs::write(&snapshot, b"snapshot").unwrap();
        let digest = super::super::recovery::digest(&snapshot).unwrap();
        fs::write(
            &manifest,
            serde_json::json!({"schema":1,"complete":true,"files":[["workbench.sqlite",digest]]})
                .to_string(),
        )
        .unwrap();
        check(true);
        fs::write(&snapshot, b"modified").unwrap();
        check(false);
    }
}
