use super::*;
use std::os::windows::fs::OpenOptionsExt;

#[test]
fn workbook_stages_are_private_and_cleaned_on_failure() {
    let root = tempfile::tempdir().unwrap();
    let exe = root.path().join("工作台.exe");
    let first = workbook_stage(&exe).unwrap();
    let second = workbook_stage(&exe).unwrap();
    assert_eq!(first.path().parent(), Some(root.path()));
    assert_ne!(first.path(), second.path());
    let base = first.path().join("base.xlsb");
    fs::write(&base, b"editing").unwrap();
    // 用普通文件阻断目录创建，确保失败时没有静默回退到其他位置。
    assert!(workbook_stage(&base.join("desktop.exe")).is_err());
    drop(first);
    assert!(!base.exists());
    assert!(second.path().is_dir());
}

#[test]
fn verified_result_preserves_original_on_mismatch_or_failed_rename() {
    let stage = workbook_stage(&std::env::current_exe().unwrap()).unwrap();
    let result = stage.path().join("result.xlsb");
    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("维护表.xlsb");
    fs::write(&target, b"old").unwrap();
    fs::write(&result, b"new").unwrap();
    let hash = digest(&result).unwrap();
    assert!(stage_verified_result(&result, &target, "wrong").is_err());
    let prepare = || stage_verified_result(&result, &target, &hash).unwrap();
    assert!(prepare().persist_noclobber(&target).is_err());
    // 模拟暂存完成后目标突然被占用，替换失败也必须保留旧文件并清理暂存。
    let copy = prepare();
    assert_eq!(copy.parent(), Some(root.path()));
    let lock = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&target)
        .unwrap();
    assert!(fs::rename(&copy, &target).is_err());
    drop(copy);
    drop(lock);
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    let original = verified_file(&target, Some(&digest(&target).unwrap())).unwrap();
    fs::rename(prepare(), &target).unwrap();
    drop(original);
    assert_eq!(digest(&target).unwrap(), hash);
    use std::os::windows::fs::MetadataExt;
    assert_eq!(target.metadata().unwrap().file_attributes() & 0x100, 0);
}

#[test]
fn sales_install_stays_verified_under_drive_reader() {
    let root = tempfile::tempdir().unwrap();
    let rt = Runtime::new(root.path().join("data"));
    let path = root.path().join("合成维护表.xlsb");
    rt.bind("intel", &path).unwrap();
    let path = rt.load().unwrap().shops["intel"].clone();
    let src = root.path().join("result.xlsb");
    fs::write(&src, b"candidate").unwrap();
    fs::write(&path, b"before").unwrap();
    let hash = digest(&src).unwrap();
    let old = digest(&path).unwrap();
    let mut wait = Duration::from_millis(500);
    let tmp = stage_verified_result(&src, &path, &hash).unwrap();
    fs::write(&tmp, b"changed").unwrap();
    assert!(protect_candidate(&tmp, &hash, &mut wait).is_err());
    assert_eq!(digest(&path).unwrap(), old);
    let tmp = stage_verified_result(&src, &path, &hash).unwrap();
    let held = protect_candidate(&tmp, &hash, &mut wait).unwrap();
    assert!(fs::write(&tmp, b"changed").is_err());
    // 首次写入不能覆盖突然出现的文件，原表版本改变也必须拒绝。
    assert!(install_candidate(&tmp, &held, &path, None, &mut wait).is_err());
    fs::write(&path, b"edited").unwrap();
    assert!(verified_open(&path, Some(&old), &mut wait).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"edited");
    let original = verified_open(&path, Some(&digest(&path).unwrap()), &mut wait).unwrap();
    install_candidate(&tmp, &held, &path, original.as_ref(), &mut wait).unwrap();
    drop(original);
    // 模拟 Drive 立刻打开并持有读句柄，旧的独占回读此时必定失败。
    let drive = File::open(&path).unwrap();
    assert!(guard_file(&path).is_err());
    rt.sales_guards.lock().unwrap().insert(path.clone(), held);
    let operation = uuid::Uuid::new_v4().to_string();
    let mut bindings = rt.load().unwrap();
    bindings.histories.entry(path.clone()).or_default().pending = Some(Pending {
        digest: hash.clone(), time: "fixture".into(), direction: "工作台 → 表格".into(),
        summary: "销售核验".into(), backup: None, sales_operation: Some(operation.clone()), sales_scope: None,
    });
    rt.save(&bindings).unwrap();
    assert_eq!(rt.sales_settle("intel", &operation, "inspect", |_| Ok(())).unwrap()["installed"], true);
    assert!(fs::write(&path, b"changed").is_err());
    rt.sales_settle("intel", &operation, "commit", |_| Ok(())).unwrap();
    assert!(!rt.status("intel").unwrap()["lastSync"].is_null());
    drop(drive);
    assert_eq!(digest(&path).unwrap(), hash);
}

#[test]
fn shared_lock_budget_is_bounded_and_does_not_hide_other_errors() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("lock.xlsb");
    fs::write(&path, b"old").unwrap();
    let lock = File::open(&path).unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(80));
        drop(lock);
    });
    let mut wait = Duration::from_millis(600);
    assert!(guarded_open(&path, &mut wait).unwrap().is_some());
    release.join().unwrap();
    let _held = File::open(&path).unwrap();
    assert!(guarded_open(&path, &mut wait).is_err());
    assert!(wait.is_zero());
    let mut attempts = 0;
    let mut wait = Duration::from_millis(50);
    let result: io::Result<()> = retry_sharing(&mut wait, || {
        attempts += 1;
        Err(io::Error::from_raw_os_error(if attempts == 1 { 33 } else { 5 }))
    });
    assert_eq!(result.unwrap_err().raw_os_error(), Some(5));
    assert_eq!(attempts, 2);
}

#[test]
fn sales_recovery_only_restores_the_exact_installed_workbook() {
    let root = tempfile::tempdir().unwrap();
    let rt = Runtime::new(root.path().join("data"));
    let path = root.path().join("合成维护表.xlsb");
    rt.bind("intel", &path).unwrap();
    let path = rt.load().unwrap().shops["intel"].clone();
    let operation = uuid::Uuid::new_v4().to_string();
    let name = format!("合成维护表.lite-{}.xlsb", uuid::Uuid::new_v4());
    let backup = checked_backup_dir(&rt.folder, true).unwrap().join(&name);
    fs::write(&backup, b"old worksheet").unwrap();
    fs::write(&path, b"sales candidate").unwrap();
    let mut bindings = rt.load().unwrap();
    bindings.histories.entry(path.clone()).or_default().pending = Some(Pending {
        digest: digest(&path).unwrap(),
        time: "fixture".into(),
        direction: "工作台 → 表格".into(),
        summary: "合成销售核验".into(),
        backup: Some(Backup {
            name,
            digest: digest(&backup).unwrap(),
            time: "fixture".into(),
            direction: String::new(),
            summary: String::new(),
        }),
        sales_operation: Some(operation.clone()),
        sales_scope: None,
    });
    rt.save(&bindings).unwrap();
    assert!(rt.status("intel").unwrap()["lastSync"].is_null());
    assert_eq!(
        rt.sales_settle("intel", &operation, "inspect", |_| Ok(())).unwrap()["installed"],
        true
    );
    // 收尾期间原生读锁阻止外部写入。断线释放句柄时保留磁盘恢复记录。
    assert!(fs::write(&path, b"must stay locked").is_err());
    assert!(rt.sales_settle("intel", &uuid::Uuid::new_v4().to_string(), "release", |_| Ok(())).is_err());
    assert!(fs::write(&path, b"must still be locked").is_err());
    rt.sales_settle("intel", &operation, "release", |_| unreachable!()).unwrap();
    fs::write(&path, b"changed while confirming").unwrap();
    drop(rt);
    let rt = Runtime::new(root.path().join("data"));
    assert!(rt.sales_settle("intel", &operation, "rollback", |_| Ok(())).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"changed while confirming");
    fs::write(&path, b"sales candidate").unwrap();
    assert!(rt.sales_settle("intel", &operation, "rollback", |_| Err("尚无撤销证明".into())).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"sales candidate");
    rt.sales_settle("intel", &operation, "rollback", |_| Ok(())).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"old worksheet");
    assert_eq!(
        rt.sales_settle("intel", &operation, "inspect", |_| Ok(())).unwrap()["pending"],
        false
    );
}

#[test]
fn v1_checks_original_python_checksum_before_converting_numeric_fields() {
    // 固定摘要来自旧版 Python json.dumps(..., ensure_ascii=False, separators=(',', ':'))。
    let raw = r#"{"fields":{"fee_rate":"4.125","installment":"6","price":"122.00"},"key":"配置①","link":"link","version":"7"}"#;
    let fixture = json!({"schema":"lite-maintenance-v1","deployment":"fixture",
        "baselineDigest":"d25b4ab60b69f077a23b95bf494a424e43d58eabb6a323ca023d596b7520ecf7",
        "rows":[{"key":"配置①","link":"link","version":"7","baseline":raw}]});
    let mut valid = fixture.clone();
    convert_legacy_rows(&mut valid, "jonsbo").unwrap();
    let converted: Value =
        serde_json::from_str(valid["rows"][0]["baseline"].as_str().unwrap()).unwrap();
    assert_eq!(converted["shopId"], "jonsbo");
    assert_eq!(converted["fields"]["overviewFeeRate"], 4.125);
    assert_eq!(converted["fields"]["price"], 122.0);
    for (pointer, value) in [
        ("/rows", json!([])),
        ("/rows/0/version", json!("8")),
        ("/deployment", json!("")),
    ] {
        let mut broken = fixture.clone();
        *broken.pointer_mut(pointer).unwrap() = value;
        assert!(convert_legacy_rows(&mut broken, "jonsbo").is_err());
    }
}

#[test]
fn three_bindings_survive_restart_and_only_allow_the_selected_paths() {
    let root = tempfile::tempdir().unwrap();
    let rt = Runtime::new(root.path().join("data"));
    assert_eq!(
        rt.allowed_open("intel", "backupDir").unwrap(),
        rt.folder.join(BACKUP_FOLDER)
    );
    for shop in ["intel", "gigabyte", "jonsbo"] {
        let path = root
            .path()
            .join(format!("{}--轻量维护表.xlsb", shop_name(shop).unwrap()));
        rt.bind(shop, &path).unwrap();
        assert_eq!(rt.status(shop).unwrap()["exists"], false);
        fs::write(&path, shop).unwrap();
    }
    let reopened = Runtime::new(rt.folder);
    let bound = reopened.allowed_open("intel", "file").unwrap();
    assert!(bound.ends_with("英特尔官方旗舰店--轻量维护表.xlsb"));
    let dir = reopened.allowed_open("intel", "backupDir").unwrap();
    assert_eq!(dir, reopened.folder.join(BACKUP_FOLDER));
    assert_eq!(reopened.status("jonsbo").unwrap()["backupDir"], json!(dir));
    assert!(reopened.bind("jonsbo", &bound).is_err());
    assert!(
        reopened
            .bind("intel", &root.path().join("英特尔--主机维护表.xlsb"))
            .is_err()
    );
    assert!(reopened.bind("intel", &dir.join("backup.xlsb")).is_err());
    let nested = dir.join("nested");
    let legacy = root.path().join("_backup").join("nested");
    for backup_dir in [nested, legacy] {
        fs::create_dir_all(&backup_dir).unwrap();
        assert!(
            reopened
                .bind("intel", &backup_dir.join("backup.xlsb"))
                .is_err()
        );
    }
    assert!(
        reopened
            .allowed_open("gigabyte", bound.to_str().unwrap())
            .is_err()
    );
    assert!(
        reopened
            .allowed_open("intel", "C:\\Windows\\System32\\cmd.exe")
            .is_err()
    );
    assert!(reopened.state_path().is_file());
}

#[test]
fn five_backup_rotations_keep_three_and_leave_unrelated_files() {
    let root = tempfile::tempdir().unwrap();
    let rt = Runtime::new(root.path().join("data"));
    let documents = root.path().join("documents");
    let other_documents = root.path().join("other");
    fs::create_dir_all(&documents).unwrap();
    fs::create_dir_all(&other_documents).unwrap();
    let target = documents.join("test.xlsb");
    rt.bind("gigabyte", &other_documents.join("test.xlsb"))
        .unwrap();
    rt.bind("intel", &target).unwrap();
    let target = rt.load().unwrap().shops["intel"].clone();
    let dir = checked_backup_dir(&rt.folder, true).unwrap();
    assert_eq!(dir, rt.folder.join(BACKUP_FOLDER));
    let unrelated_name = "test.lite-12345678-1234-1234-1234-123456789abc.xlsb";
    let unrelated = dir.join(unrelated_name);
    fs::write(&unrelated, "另一店铺同名绑定表的备份").unwrap();
    let mut bindings = rt.load().unwrap();
    bindings
        .histories
        .entry(bindings.shops["gigabyte"].clone())
        .or_default()
        .backups
        .push(Backup {
            name: unrelated_name.into(),
            digest: digest(&unrelated).unwrap(),
            time: "0".into(),
            direction: "pull".into(),
            summary: "另一店铺".into(),
        });
    let history = bindings.histories.entry(target.clone()).or_default();
    for seq in 1..=5 {
        let name = format!("test.lite-{}.xlsb", uuid::Uuid::new_v4());
        let file = dir.join(&name);
        fs::write(&file, seq.to_string()).unwrap();
        history.backups.insert(
            0,
            Backup {
                name,
                digest: digest(&file).unwrap(),
                time: seq.to_string(),
                direction: "pull".into(),
                summary: format!("同步 {seq}"),
            },
        );
        // 用隔离的回收目录验证轮换，测试不向用户回收站投递测试文件。
        trim_backups(&rt.folder, &target, history, |p| {
            fs::rename(p, root.path().join(p.file_name().unwrap())).map_err(file_error)
        })
        .unwrap();
    }
    // 回收站拒绝旧备份时仍登记成功的同步，下一轮可重新尝试清理。
    let extra = Backup {
        name: format!("test.lite-{}.xlsb", uuid::Uuid::new_v4()),
        digest: history.backups[2].digest.clone(),
        time: "2".into(),
        direction: "pull".into(),
        summary: "当前无法轮换".into(),
    };
    let extra_path = dir.join(&extra.name);
    fs::copy(dir.join(&history.backups[2].name), &extra_path).unwrap();
    history.backups.push(extra);
    trim_backups(&rt.folder, &target, history, |_| {
        Err("测试回收站拒绝".into())
    })
    .unwrap();
    assert_eq!(history.backups.len(), 4);
    assert!(extra_path.is_file());
    assert!(
        history
            .backup_warning
            .as_deref()
            .unwrap()
            .contains("文件仍保留")
    );
    trim_backups(&rt.folder, &target, history, |p| {
        fs::rename(p, root.path().join(p.file_name().unwrap())).map_err(file_error)
    })
    .unwrap();
    assert!(history.backup_warning.is_none());
    rt.save(&bindings).unwrap();
    let records = rt.status("intel").unwrap()["backups"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(
        records
            .iter()
            .map(|r| r["time"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["5", "4", "3"]
    );
    assert_eq!(records[0]["size"], 1);
    assert!(
        records
            .iter()
            .all(|r| Path::new(r["path"].as_str().unwrap()).parent() == Some(&dir))
    );
    assert!(!documents.join("_backup").exists());
    assert!(!other_documents.join("_backup").exists());
    assert!(
        rt.allowed_open("intel", records[0]["path"].as_str().unwrap())
            .unwrap()
            .is_file()
    );
    assert!(
        rt.allowed_open("intel", unrelated.to_str().unwrap())
            .is_err()
    );
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 4);
    assert_eq!(
        rt.allowed_open("gigabyte", unrelated.to_str().unwrap())
            .unwrap(),
        unrelated
    );
    assert_eq!(
        fs::read_to_string(unrelated).unwrap(),
        "另一店铺同名绑定表的备份"
    );
}

#[test]
fn existing_registered_backup_is_available_from_data_after_upgrade() {
    let root = tempfile::tempdir().unwrap();
    let rt = Runtime::new(root.path().join("data"));
    let path = root.path().join("test.xlsb");
    rt.bind("intel", &path).unwrap();
    let legacy = root.path().join("_backup");
    fs::create_dir(&legacy).unwrap();
    let name = format!("test.lite-{}.xlsb", uuid::Uuid::new_v4());
    let old = legacy.join(&name);
    fs::write(&old, "旧版备份").unwrap();
    let mut bindings = rt.load().unwrap();
    let target = bindings.shops["intel"].clone();
    bindings
        .histories
        .entry(target)
        .or_default()
        .backups
        .push(Backup {
            name: name.clone(),
            digest: digest(&old).unwrap(),
            time: "0".into(),
            direction: "pull".into(),
            summary: "旧版记录".into(),
        });
    rt.save(&bindings).unwrap();
    let dir = rt.allowed_open("intel", "backupDir").unwrap();
    let status = rt.status("intel").unwrap();
    assert_eq!(status["backups"][0]["path"], json!(dir.join(&name)));
    assert_eq!(digest(&dir.join(name)).unwrap(), digest(&old).unwrap());
    assert!(rt.allowed_open("intel", old.to_str().unwrap()).is_err());
}

#[test]
fn verify_requires_the_same_binding_contents_and_completed_read() {
    let root = tempfile::tempdir().unwrap();
    let rt = Runtime::new(root.path().join("data"));
    let path = root.path().join("test.xlsb");
    fs::write(&path, b"first").unwrap();
    rt.bind("intel", &path).unwrap();
    let path = rt.load().unwrap().shops["intel"].clone();
    let fingerprint = digest(&path).unwrap();
    // 单有文件摘要不足以写回；必须有同店、同路径的已读证明。
    assert!(rt.verify("intel", &path, &fingerprint).is_err());
    rt.read_proofs
        .lock()
        .unwrap()
        .insert(("intel".into(), path.clone()), fingerprint.clone());
    rt.verify("intel", &path, &fingerprint).unwrap();
    fs::write(&path, b"second").unwrap();
    assert!(rt.verify("intel", &path, &fingerprint).is_err());
    fs::write(&path, b"first").unwrap();
    rt.bind("intel", &root.path().join("another.xlsb")).unwrap();
    assert!(rt.verify("intel", &path, &fingerprint).is_err());
}

#[test]
fn fingerprint_and_excel_share_lock_stop_concurrent_changes() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("test.xlsb");
    assert!(verified_file(&path, None).unwrap().is_none());
    fs::write(&path, "first").unwrap();
    let original = digest(&path).unwrap();
    assert!(verified_file(&path, Some(&original)).unwrap().is_some());
    fs::write(&path, "second").unwrap();
    assert_eq!(verified_file(&path, Some(&original)).unwrap_err(), CHANGED);
    assert_eq!(verified_file(&path, None).unwrap_err(), CHANGED);
    let opened = OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(1)
        .open(&path)
        .unwrap();
    assert!(
        verified_file(&path, Some(&original))
            .unwrap_err()
            .contains("请先保存并关闭")
    );
    drop(opened);
    let _lock = PathLock::acquire(&path).unwrap();
    assert!(
        std::thread::spawn(move || PathLock::acquire(&path).is_err())
            .join()
            .unwrap()
    );
}

// 真实 Excel 测试只使用临时目录和 JS 合成配置，测试可在装有 Office 的桌面开发机单独运行。
pub(super) fn fixture(root: &Path) -> PathBuf {
    let xlsx = root.join("fixture.xlsx");
    let source = r#"
        import {buildLiteWorkbook} from './lite-maintenance-workbook.js';
        import {writeFileSync} from 'node:fs';
        const bytes = await buildLiteWorkbook({shopId:'intel', configs:[
          {id:'synthetic',shopId:'intel',productId:'g',spu:'0001',skuId:'0002',name:'配置一',actualParts:[],price:500,overviewFeeRate:4,installment:0}]});
        writeFileSync(process.argv[1], bytes);
    "#;
    let result = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../public/workbench"))
        .args(["--input-type=module", "-e", source])
        .arg(&xlsx)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    xlsx
}

#[test]
#[ignore = "需要 Windows Microsoft Excel 与 Node；单独运行真实工作簿验收"]
fn real_excel_publish_read_republish_and_recover_history() {
    let root = tempfile::tempdir().unwrap();
    let rt = Runtime::new(root.path().join("data"));
    let path = root.path().join("英特尔官方旗舰店--轻量维护表.xlsb");
    let bytes = fs::read(fixture(root.path())).unwrap();
    rt.bind("intel", &path).unwrap();
    let path = rt.load().unwrap().shops["intel"].clone();
    let status = rt
        .publish(
            "intel",
            &path,
            None,
            &bytes,
            None,
            false,
            "工作台 → 表格",
            "首次同步",
        )
        .unwrap();
    assert_eq!(status["exists"], true);
    assert_eq!(status["records"][0]["summary"], "首次同步");
    assert!(status["records"][0]["backup"].is_null());
    assert!(!root.path().join("_backup").exists());
    let read = rt.read("intel", &path, None).unwrap();
    let fingerprint = read["fingerprint"].as_str().unwrap();
    assert_eq!(fingerprint, digest(&path).unwrap());
    assert_eq!(read["rows"][0]["key"], "synthetic");
    assert_eq!(read["rows"][0]["price"].as_f64(), Some(500.0));
    assert_eq!(read["rows"][0]["overviewFeeRate"].as_f64(), Some(0.04));
    assert_eq!(read["rows"][0]["feeIsPercent"], true);
    let status = rt
        .publish(
            "intel",
            &path,
            Some(fingerprint),
            &bytes,
            None,
            true,
            "表格 → 工作台",
            "回读",
        )
        .unwrap();
    let backup = &status["backups"][0];
    assert_eq!(backup["summary"], "回读");
    let dir = rt.folder.join(BACKUP_FOLDER);
    assert_eq!(status["backupDir"], json!(dir));
    assert_eq!(rt.allowed_open("intel", "backupDir").unwrap(), dir);
    assert_eq!(
        Path::new(backup["path"].as_str().unwrap()).parent(),
        Some(dir.as_path())
    );
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    assert!(!root.path().join("_backup").exists());
    assert!(fs::read_dir(root.path()).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".lite-maintenance-")
    }));
    assert_eq!(
        digest(Path::new(backup["path"].as_str().unwrap())).unwrap(),
        fingerprint
    );
    // 写入回执额外带本次成品指纹，独立核对后再比较重启可恢复的状态。
    let mut receipt = status;
    assert_eq!(
        receipt.as_object_mut().unwrap().remove("fingerprint"),
        Some(json!(digest(&path).unwrap()))
    );
    // 核对随写入返回的预览，不把大表内容写进本机历史。
    let verified = receipt.as_object_mut().unwrap().remove("verifiedSheet").unwrap();
    let latest = digest(&path).unwrap();
    assert_eq!(verified["fingerprint"], latest);
    assert_eq!(verified["rows"], rt.read("intel", &path, None).unwrap()["rows"]);
    assert_eq!(Runtime::new(rt.folder.clone()).status("intel").unwrap(), receipt);
    let mut check = SalesCheck {
        operation_id: uuid::Uuid::new_v4().to_string(), deployment: "local".into(), scope: None,
        versions: BTreeMap::from([("g".into(), BTreeMap::from([("synthetic".into(), "wrong".into())]))]),
    };
    let publish = |proof: &SalesCheck| rt.publish_with_sales("intel", &path, Some(&latest), &bytes,
        None, true, "工作台 → 表格", "隔离销售", Some(proof), None);
    assert!(publish(&check).unwrap_err().contains("销售候选不一致"));
    assert_eq!(digest(&path).unwrap(), latest);
    assert!(rt.load().unwrap().histories[&path].pending.is_none());
    check.versions.get_mut("g").unwrap().insert("synthetic".into(), verified["rows"][0]["version"].as_str().unwrap().into());
    let installed = publish(&check).unwrap();
    let _drive = File::open(&path).unwrap();
    assert_eq!(installed["fingerprint"], installed["verifiedSheet"]["fingerprint"]);
    assert_eq!(rt.sales_settle("intel", &check.operation_id, "inspect", |_| Ok(())).unwrap()["installed"], true);
    rt.sales_settle("intel", &check.operation_id, "commit", |_| Ok(())).unwrap();
    assert!(rt.load().unwrap().histories[&path].pending.is_none());
}

#[test]
#[ignore = "需要本机 Microsoft Excel、PowerShell 7 及系统 PowerShell 5.1"]
fn real_excel_releases_only_owned_pid_in_both_powershell_hosts() {
    let root = tempfile::tempdir().unwrap();
    let xlsx = fixture(root.path());
    let script = root.path().join("excel.ps1");
    fs::write(&script, ["\u{feff}", EXCEL_SCRIPT].concat()).unwrap();
    // 先创建一个隔离的陪测 Excel 实例。两个宿主分别使用另外的 PID，结束后陪测工作簿仍可操作。
    let harness = r#"
      $ErrorActionPreference='Stop'
      [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
      Add-Type -Name PidWindow -Namespace TestExcel -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);'
      $before=@(Get-Process EXCEL -ErrorAction SilentlyContinue | ForEach-Object Id)
      $keep=New-Object -ComObject Excel.Application
      [uint32]$keepPid=0
      [void][TestExcel.PidWindow]::GetWindowThreadProcessId([IntPtr]$keep.Hwnd,[ref]$keepPid)
      if (!$keepPid -or $before -contains $keepPid) {throw 'Unverified test instance'}
      try {
        $keep.DisplayAlerts=$false
        foreach($engine in 'pwsh.exe','powershell.exe') {
          $out=Join-Path $env:LITE_TEST_STAGE ($engine+'.xlsb')
          $line=& $engine -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File $env:LITE_TEST_SCRIPT -Mode publish -Shop intel -Source $env:LITE_TEST_SOURCE -Destination $out
          if ($LASTEXITCODE -ne 0) { throw "$engine failed" }
          $result=$line | ConvertFrom-Json
          $readLine=& $engine -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File $env:LITE_TEST_SCRIPT -Mode read -Shop intel -Source $out
          if ($LASTEXITCODE -ne 0) {throw "$engine read failed"}
          $read=$readLine | ConvertFrom-Json
          if ($read.rows[0].price -ne 500 -or !$read.rows[0].feeIsPercent) {throw 'Wrong value or format'}
          foreach($run in $result,$read) {
            if (!$run.excelPid -or $run.excelPid -eq $keepPid -or $before -contains $run.excelPid) {throw 'Reused existing Excel!'}
            $worker=Get-Process -Id $run.excelPid -ErrorAction SilentlyContinue
            if ($worker -and !$worker.WaitForExit(12000)) {throw 'Owned Excel has not exited'}
          }
          if (!$keep.Version -or !(Get-Process -Id $keepPid -ErrorAction SilentlyContinue)) {throw 'Sentinel Excel did not survive'}
        }
      } finally { $keep.Quit(); [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($keep) }
    "#;
    let result = shell_command("pwsh.exe")
        .args(["-Command", harness])
        .env("LITE_TEST_STAGE", root.path())
        .env("LITE_TEST_SCRIPT", script)
        .env("LITE_TEST_SOURCE", xlsx)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn inspect_package_and_lock_messages() {
    use std::io::Write;
    assert_eq!(office_name("Microsoft Excel"), Some("Excel"));
    assert_eq!(office_name("WPS 表格"), Some("WPS"));
    assert_eq!(office_name("et.exe"), Some("WPS"));
    assert_eq!(office_name("PowerShell"), None);
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("test.xlsb");
    let check = |part: &str, kind: &str, target: &str| {
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        for entry in [
            "xl/workbook.bin",
            part,
            "xl/worksheets/_rels/sheet1.bin.rels",
        ] {
            zip.start_file(entry, zip::write::SimpleFileOptions::default())
                .unwrap();
        }
        write!(zip,"<Relationships><Relationship Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/{kind}' TargetMode = 'External' Target='{target}'/></Relationships>").unwrap();
        drop(zip.finish().unwrap());
        inspect_package(&path, true)
    };
    let huge = "a".repeat(16 * 1024 * 1024);
    assert!(
        check("xl/test.bin", "hyperlink", &huge)
            .unwrap_err()
            .contains("16 MiB")
    );
    {
        let mut archive = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();
        assert!(xlsb_reader::part(&mut archive, "xl/worksheets/_rels/sheet1.bin.rels").is_err());
    }
    for part in [
        "xl/pivotTables/pivot.bin",
        "xl/charts/chart.xml",
        "xl/comments1.bin",
    ] {
        assert!(check(part, "hyperlink", "https://example.org").is_ok());
        for target in ["file://disk", "\\\\host\\share", "https&#58;//test\\disk"] {
            assert!(check(part, "hyperlink", target).is_err())
        }
        assert!(check(part, "externalLinkPath", "https://example.org").is_err());
    }
    for part in [
        "xl/vbaProject.bin",
        "xl/activeX/a.bin",
        "xl/externalLinks/a.bin",
        "xl/connections.bin",
        "xl/queryTables/a.bin",
        "xl/embeddings/a.bin",
        "xl/macrosheets/a.bin",
        "xl/intlmacrosheets/a.bin",
    ] {
        assert!(check(part, "hyperlink", "https://example.org").is_err())
    }
}

#[test]
#[ignore = "需要本机 Excel、Node、pwsh 与 Python 3.13，仅使用自建的隔离样本"]
fn real_excel_preserves_custom_formats() {
    // 走绑定、读证明、备份及最终 XLSB 回读完整路径。
    let desktop = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let base = desktop.parent().unwrap().parent().unwrap().join("sandbox");
    fs::create_dir_all(&base).unwrap();
    let root = tempfile::Builder::new()
        .prefix("lite-1b-")
        .tempdir_in(&base)
        .unwrap();
    let dir = root.path();
    println!("样本 {}", dir.display());
    let books = dir.join("workbooks");
    fs::create_dir(&books).unwrap();
    let file = books.join("英特尔官方旗舰店--轻量维护表.xlsb");
    let rt = Runtime::new(dir.join("data"));
    rt.bind("intel", &file).unwrap();
    let path = rt.load().unwrap().shops["intel"].clone();
    let run = |cmd: &mut Command| {
        let out = cmd.current_dir(desktop).output().unwrap();
        assert!(
            out.status.success(),
            "{} {}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        println!("{}", String::from_utf8_lossy(&out.stdout));
    };
    run(Command::new("node").args(["--input-type=module","-e",r#"
        import {fixture} from './tests/fixtures/lite-workbook-sample.mjs';
        import {slots} from './public/workbench/core.js';
        import {buildLiteWorkbook,buildLiteWorkbookPlan} from './public/workbench/lite-maintenance-workbook.js';
        import {writeFileSync} from 'node:fs';
        const legacy={...fixture('jonsbo'),direction:'pull',summary:'格式验收'};
        writeFileSync(process.argv[1]+'/old.xlsx',await buildLiteWorkbook(legacy));
        writeFileSync(process.argv[1]+'/old.plan',await buildLiteWorkbookPlan(legacy));
        const data=fixture('intel'), base=data.configs[0],part=base.actualParts[0];
        data.pending.clear();
        for(let stage=0;stage<=3;stage++){
            const keys=[[0,1,2,3,4,5,6],[2,3,4,6,7,8],[2,3,4,6,7,8],[0,2,3,4,5,6,7,8]][stage];
            data.configs=keys.map(i=>({...base,id:'k'+i,workspaceOrder:i,productId:i===6?'B':i===8?'C':'link-1',
                product:i===6?'组B':i===8?'组C':'组A',skuId:'000076543210987600'+i,price:1000+stage*100+i,
                addons:i===2?base.addons:[],actualParts:i===8&&stage<3?[...slots,'配件8'].map((slot,k)=>({...part,slot,goodsId:String(8100+k)})):[part]}));
            const options={...data,direction:'pull',summary:'格式验收'};
            writeFileSync(process.argv[1]+'/'+stage,await (stage?buildLiteWorkbookPlan:buildLiteWorkbook)(options));
        }
    "#]).arg(dir));
    let probe = |path: &Path, stage: usize| {
        run(Command::new("pwsh.exe")
            .args([
                "-NoProfile",
                "-STA",
                "-File",
                "tests/fixtures/lite_format_probe.ps1",
            ])
            .arg(&path)
            .arg(stage.to_string()))
    };
    let inject_threads = || {
        run(Command::new("py")
            .args([
                "-3.13",
                "-X",
                "utf8",
                "-B",
                "tests/fixtures/lite_threaded_probe.py",
            ])
            .arg(&path)
            .arg("inject"))
    };
    rt.publish(
        "intel",
        &path,
        None,
        &fs::read(dir.join("0")).unwrap(),
        None,
        false,
        "pull",
        "格式验收",
    )
    .unwrap();
    probe(&path, 0);
    inject_threads();
    for stage in 1..=3 {
        fs::copy(&path, dir.join(format!("{}.xlsb", stage - 1))).unwrap();
        let before = rt.read("intel", &path, None).unwrap();
        let plan = STANDARD.encode(fs::read(dir.join(stage.to_string())).unwrap());
        let status = rt
            .publish(
                "intel",
                &path,
                before["fingerprint"].as_str(),
                &[],
                Some(&plan),
                false,
                "pull",
                "格式验收",
            )
            .unwrap();
        println!("第 {stage} 轮 {}", status["syncReport"]);
        let saved = xlsb_reader::read(&path, "intel").unwrap();
        let rows = saved["rows"].as_array().unwrap();
        assert_eq!(rows.len(), if stage == 3 { 8 } else { 7 });
        assert_eq!(rows[0]["key"], "k2");
        assert_eq!(rows[0]["sku"], "0000765432109876002");
        assert_eq!(rows[0]["price"].as_f64(), Some((1002 + stage * 100) as f64));
        // 仅含传统或线程批注的下架行不归档，也不产生迁移报告。
        assert!(!rows.iter().any(|v| v["key"] == "k1"));
        // 第三轮计划重新上架 k5，此时应按新配置插入一次。
        assert_eq!(rows.iter().any(|v| v["key"] == "k5"), stage == 3);
        assert_eq!(status["syncReport"]["archived"], usize::from(stage < 3));
        assert!(status["syncReport"].get("threadMoves").is_none());
        probe(&path, stage);
    }
    // 缺页和缺列只能从模板新增，不能重刷相邻状态列。
    let old = books.join("乔思伯官方旗舰店--轻量维护表.xlsb");
    rt.bind("jonsbo", &old).unwrap();
    let old = rt.load().unwrap().shops["jonsbo"].clone();
    rt.publish(
        "jonsbo",
        &old,
        None,
        &fs::read(dir.join("old.xlsx")).unwrap(),
        None,
        false,
        "pull",
        "格式验收",
    )
    .unwrap();
    probe(&old, 4);
    let before = rt.read("jonsbo", &old, None).unwrap();
    let plan = STANDARD.encode(fs::read(dir.join("old.plan")).unwrap());
    rt.publish(
        "jonsbo",
        &old,
        before["fingerprint"].as_str(),
        &[],
        Some(&plan),
        false,
        "pull",
        "格式验收",
    )
    .unwrap();
    probe(&old, 5);
    if std::env::var_os("DIY_KEEP_LITE_SAMPLE").is_some() {
        let _ = root.keep();
    }
}

#[test]
#[ignore = "独立 Excel 重开，核验用户同公式规则、分隔填充及辅助页新增区域"]
fn real_excel_rule_ownership_and_sparse_aux() {
    use std::io::Write;
    let desktop = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let base = desktop.parent().unwrap().parent().unwrap().join("sandbox");
    fs::create_dir_all(&base).unwrap();
    let root = tempfile::Builder::new()
        .prefix("lite-1b-rules-")
        .tempdir_in(base)
        .unwrap();
    let dir = root.path();
    println!("规则样本 {}", dir.display());
    let run = |cmd: &mut Command| {
        let out = cmd.current_dir(desktop).output().unwrap();
        println!("{}", String::from_utf8_lossy(&out.stdout));
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("probe.log"))
            .unwrap()
            .write_all(&out.stdout)
            .unwrap();
    };
    // 14 基础槽加两组扩展变为 16 槽加一组扩展。插入同组配置，分隔从 5 移至 6。
    run(Command::new("node").args(["--input-type=module","-e",r#"
        import {fixture} from './tests/fixtures/lite-workbook-sample.mjs';
        import {slots} from './public/workbench/core.js';
        import {buildLiteWorkbook,buildLiteWorkbookPlan} from './public/workbench/lite-maintenance-workbook.js';
        import {writeFileSync} from 'node:fs';
        const data=fixture('intel'),base=data.configs[0],cpu=base.actualParts[0];
        data.pending.clear();
        for(const mode of ['single','initial','wide']){
            const wide=mode==='wide';
            const names=wide?[...slots,'其他甲']:[...slots.slice(0,14),'其他甲','其他乙'];
            const parts=names.map((slot,i)=>({...cpu,slot,goodsId:i?String(8100+i):'47538'}));
            const configs=Array.from({length:mode==='single'?1:wide?4:3},(_,i)=>({...base,
                id:'audit'+i,workspaceOrder:i,productId:i===2?'link-2':'link-1',product:i===2?'乙组':'甲组',
                skuId:'000076543210987600'+i,price:i===0?(wide?2600:200):900+i,actualParts:i===1?parts:[cpu],
                addons:i===0||i===3?base.addons:[]}));
            const options={...data,configs,direction:'pull',summary:'规则边界'};
            const path=process.argv[1]+'/'+mode;
            if(!wide)writeFileSync(path+'.xlsx',await buildLiteWorkbook(options));
            writeFileSync(path+'.plan',await buildLiteWorkbookPlan(options));
        }
    "#]).arg(dir));
    for (mode, seed, updates) in [
        ("initial", 6, vec!["initial", "wide", "wide"]),
        ("single", 11, vec!["single"]),
        // 各自新建工作簿，分别验收固定行规则、隐藏末条和辅助页隐藏尾行前的空洞。
        ("initial", 14, vec!["initial", "initial"]),
        ("initial", 18, vec!["initial", "initial"]),
        ("initial", 22, vec!["wide", "wide"]),
    ] {
        let folder = dir.join(format!("{mode}-{seed}"));
        let books = folder.join("workbooks");
        fs::create_dir_all(&books).unwrap();
        let rt = Runtime::new(folder.join("data"));
        rt.bind("intel", &books.join("英特尔官方旗舰店--轻量维护表.xlsb"))
            .unwrap();
        let path = rt.load().unwrap().shops["intel"].clone();
        let probe = |stage: usize| {
            run(Command::new("pwsh.exe")
                .args([
                    "-NoProfile",
                    "-STA",
                    "-File",
                    "tests/fixtures/lite_format_probe.ps1",
                ])
                .arg(&path)
                .arg(stage.to_string()));
            fs::copy(&path, dir.join(format!("stage{stage}.xlsb"))).unwrap();
        };
        let bytes = fs::read(dir.join(format!("{mode}.xlsx"))).unwrap();
        rt.publish(
            "intel",
            &path,
            None,
            &bytes,
            None,
            false,
            "pull",
            "规则边界",
        )
        .unwrap();
        probe(seed);
        probe(seed + 1);
        for (i, next) in updates.iter().enumerate() {
            let before = rt.read("intel", &path, None).unwrap();
            let plan = STANDARD.encode(fs::read(dir.join(format!("{next}.plan"))).unwrap());
            rt.publish(
                "intel",
                &path,
                before["fingerprint"].as_str(),
                &[],
                Some(&plan),
                false,
                "pull",
                "规则边界",
            )
            .unwrap();
            let saved = xlsb_reader::read(&path, "intel").unwrap();
            assert_eq!(
                saved["rows"].as_array().unwrap().len(),
                match *next {
                    "single" => 1,
                    "initial" => 3,
                    _ => 4,
                }
            );
            probe(seed + 2 + i);
        }
    }
    if std::env::var_os("DIY_KEEP_LITE_SAMPLE").is_some() {
        let _ = root.keep();
    }
}

// 用同一份合成表反复模拟少量改价，分开观察打开、写入、重算和保存耗时。
#[test]
#[ignore = "需要 Microsoft Excel 和 Node，仅使用临时生成的工作簿"]
fn benchmark_lite_sheet_update() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let output = Command::new("node").current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .args(["--input-type=module", "-e", r#"
        import {fixture} from './tests/fixtures/lite-workbook-sample.mjs';
        import {buildLiteWorkbook,buildLiteWorkbookPlan} from './public/workbench/lite-maintenance-workbook.js';
        import {writeFileSync} from 'node:fs';
        const data=fixture('intel'), base=data.configs[0];
        data.pending.clear();
        data.configs=Array.from({length:1600},(_,i)=>({...base,id:'k'+i,workspaceOrder:i,
          productId:'link-'+Math.floor(i/16),product:'组'+Math.floor(i/16),skuId:String(1000000000000000000n+BigInt(i)),price:2000+i,addons:[]}));
        const options={...data,direction:'pull',summary:'性能核验'};
        writeFileSync(process.argv[1]+'/base.xlsx',await buildLiteWorkbook(options));
        data.configs[800].price=8888;
        writeFileSync(process.argv[1]+'/next.gz',await buildLiteWorkbookPlan(options));
        "#]).arg(dir).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let base = dir.join("base.xlsb");
    excel_writer::publish(&dir.join("base.xlsx"), &base, "intel").unwrap();
    let plan =
        plan::decode_plan_gzip_base64(&STANDARD.encode(fs::read(dir.join("next.gz")).unwrap()))
            .unwrap();
    for i in 0..2 {
        let dest = dir.join(format!("test{i}.xlsb"));
        let result = excel_writer::publish_inplace(&base, &dest, &plan).unwrap();
        println!("timing {result}");
        let rt = Runtime::new(dir.join("data"));
        rt.bind("intel", &dest).unwrap();
        let read = rt
            .read("intel", &rt.load().unwrap().shops["intel"], None)
            .unwrap();
        let rows = read["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1600);
        // 校验所有业务键与长编号，连同没有修改的价格一起回读。
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let key = row["key"].as_str().unwrap();
            let index = key.strip_prefix('k').unwrap().parse::<usize>().unwrap();
            assert!(index < 1600 && seen.insert(index));
            assert_eq!(row["sku"], (1_000_000_000_000_000_000u64 + index as u64).to_string());
            let price = if index == 800 { 8888 } else { 2000 + index };
            assert_eq!(row["price"].as_f64(), Some(price as f64));
        }
    }
}
