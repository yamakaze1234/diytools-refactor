//! 分批导出仅使用本进程选定目录的会话令牌，避免整批 Base64 触发 IPC 字符串上限。
use super::*;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

struct Session {
    folder: PathBuf,
    direct: bool,
    batch_name: Option<String>,
    saved: Vec<String>,
    names: HashSet<String>,
    parents: HashSet<String>,
    error: Option<String>,
    touched: Instant,
}
static SESSIONS: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
fn sessions() -> &'static Mutex<HashMap<String, Session>> { SESSIONS.get_or_init(|| Mutex::new(HashMap::new())) }
fn receipt(session: &Session) -> Value {
    json!({"ok":session.error.is_none(),"cancelled":false,"directory":session.folder,"files":session.saved,"error":session.error})
}
pub(super) fn begin(payload: &Value, directory: &Path) -> Result<Value> {
    let name=payload["name"].as_str().filter(|name|export_segment_valid(name)).ok_or("导出文件夹名称无效")?;
    let mut all=sessions().lock().map_err(|e|e.to_string())?;
    all.retain(|_,session|session.touched.elapsed()<Duration::from_secs(3600));
    if all.len()>=16 { return Err("同时导出的任务过多，请等待已有任务完成".into()); }
    // 原生选择器传入可信目录；前端只持有本进程的会话令牌。
    let direct=payload["direct"]==true;
    ensure_directory(directory)?;
    let folder=if direct {directory.to_path_buf()} else {create_export_folder(directory,name)?};
    let token=uuid::Uuid::new_v4().to_string();
    all.insert(token.clone(),Session{folder:folder.clone(),direct,batch_name:None,saved:Vec::new(),names:HashSet::new(),parents:HashSet::new(),error:None,touched:Instant::now()});
    Ok(json!({"ok":true,"token":token,"directory":folder,"files":[]}))
}
pub(super) fn dispatch(payload: &Value) -> Result<Value> {
    let token=payload["token"].as_str().ok_or("缺少导出会话")?;
    let mut all=sessions().lock().map_err(|e|e.to_string())?;
    if payload["phase"]=="finish" {
        let session=all.remove(token).ok_or("导出会话已结束，请重新导出")?;
        return Ok(receipt(&session));
    }
    let session=all.get_mut(token).ok_or("导出会话已结束，请重新导出")?;
    session.touched=Instant::now();
    if payload["phase"]=="subfolder" {
        let name=payload["name"].as_str().filter(|name|export_segment_valid(name)).ok_or("导出文件夹名称无效")?;
        // 只在开始导出时，从用户已选的父目录创建独立批次；同令牌重读返回原目录。
        if session.batch_name.as_deref()==Some(name) {
            return Ok(receipt(session));
        }
        if !session.direct || session.batch_name.is_some() || !session.saved.is_empty() {
            return Err("该导出会话不能新建批次文件夹".into());
        }
        ensure_directory(&session.folder)?;
        session.folder=create_export_folder(&session.folder,name)?;
        session.batch_name=Some(name.to_owned());
        return Ok(receipt(session));
    }
    if payload["phase"]!="append" {return Err("未知导出阶段".into());}
    // 直出逐张记录失败，后续图片和结果回执仍可继续写入；旧批量保留中止语义。
    if session.direct { session.error=append(session,payload).err(); }
    else if session.error.is_none() {
        if let Err(error)=append(session,payload) { session.error=Some(error); }
    }
    Ok(receipt(session))
}
fn append(session: &mut Session, payload: &Value) -> Result<()> {
    let rows=payload["files"].as_array().filter(|rows|!rows.is_empty()&&rows.len()<=64).ok_or("分批导出文件列表无效")?;
    if session.saved.len()+rows.len()>3000 {return Err("导出文件超过3000个，请缩小范围".into());}
    let mut encoded=0usize;
    let mut names=session.names.clone();
    let mut decoded=Vec::new();
    for row in rows {
        let name=row["name"].as_str().ok_or("导出文件名无效")?;
        let segments=name.split('/').collect::<Vec<_>>();
        if segments.len()>3 || !segments.iter().all(|s|export_segment_valid(s)) || !names.insert(name.to_lowercase()) {return Err("导出文件名重复或包含路径".into());}
        let data=row["base64"].as_str().ok_or("导出文件编码无效")?;
        encoded=encoded.checked_add(data.len()).ok_or("导出编码大小无效")?;
        if encoded>180*1024*1024 {return Err("单批导出数据过大，请拆分后重试".into());}
        decoded.push((name.to_owned(),decode_limited(data,MAX_GENERATED_IMAGE_BYTES)?));
    }
    for (name,_) in &decoded {
        let lower=name.to_lowercase();
        if session.parents.contains(&lower) || lower.match_indices('/').any(|(pos,_)|names.contains(&lower[..pos])) {
            return Err("导出目录与文件同名".into());
        }
    }
    ensure_directory(&session.folder)?;
    for (name,raw) in decoded {
        for (pos,_) in name.match_indices('/') {
            let parent=&name[..pos];
            let path=session.folder.join(parent);
            if !session.parents.contains(&parent.to_lowercase()) {
                match fs::create_dir(&path) {
                    Ok(())=>(),
                    Err(error) if session.direct && error.kind()==std::io::ErrorKind::AlreadyExists=>(),
                    Err(error)=>return Err(error.to_string()),
                }
            }
            ensure_directory(&path)?;
            session.parents.insert(parent.to_lowercase());
        }
        let saved=write_export(&session.folder,&name,&raw,session.direct)?;
        session.names.insert(name.to_lowercase());
        session.names.insert(saved.to_lowercase());
        session.saved.push(saved);
    }
    Ok(())
}

// Windows junction 等重解析点也按链接拒绝。逐级检查到盘符根，不跟随外部路径。
fn ensure_directory(path: &Path) -> Result<()> {
    for parent in path.ancestors().filter(|parent| !parent.as_os_str().is_empty()) {
        let meta=fs::symlink_metadata(parent).map_err(|error|error.to_string())?;
        if !meta.is_dir() || is_link(&meta) {
            return Err("导出目录含链接、重解析点或非目录".into());
        }
    }
    Ok(())
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    let reparse={use std::os::windows::fs::MetadataExt; meta.file_attributes() & 0x400 != 0};
    #[cfg(not(windows))]
    let reparse=false;
    reparse || meta.file_type().is_symlink()
}

// 先在目标目录写完临时文件，再以独占名称落盘，不覆盖同名 PNG 或回执。
fn write_export(folder: &Path, name: &str, raw: &[u8], allow_suffix: bool) -> Result<String> {
    let (relative_dir,leaf)=name.rsplit_once('/').unwrap_or(("",name));
    let parent=folder.join(relative_dir);
    ensure_directory(&parent)?;
    let mut pending=tempfile::NamedTempFile::new_in(&parent).map_err(|e|e.to_string())?;
    pending.write_all(raw).map_err(|e|e.to_string())?;
    pending.as_file().sync_all().map_err(|e|e.to_string())?;
    let (stem,ext)=leaf.rsplit_once('.').map_or((leaf,String::new()),|(stem,ext)|(stem,format!(".{ext}")));
    for ordinal in 1..=1000 {
        ensure_directory(&parent)?;
        let target=if ordinal==1 {leaf.to_string()} else {format!("{stem}_{ordinal}{ext}")};
        let path=parent.join(&target);
        if let Ok(meta)=fs::symlink_metadata(&path) {
            if is_link(&meta) || !meta.is_file() { return Err("导出文件名与链接或目录冲突".into()); }
        }
        match pending.persist_noclobber(path) {
            Ok(_)=>return Ok(if relative_dir.is_empty(){target}else{format!("{relative_dir}/{target}")}),
            Err(failed) if allow_suffix && failed.error.kind()==std::io::ErrorKind::AlreadyExists=>pending=failed.file,
            Err(failed)=>return Err(failed.error.to_string()),
        }
    }
    Err("同名导出文件过多，请选择其他目录".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    // 使用真实导图任务组装清单，仅模拟画布和选择器。字节由正常原生导出会话落盘。
    #[test]
    #[cfg(feature="detail-lab")]
    #[ignore="需本机 Node，单独运行合成导图清单联动"]
    fn detail_lab_export_manifest_v2_roundtrip() {
        let script=r#"
          import {startImageExportTask} from './public/workbench/image-export-tasks.js';
          const files=[];
          const receipt=()=>({ok:true,files:files.map(f=>f.name)});
          const session={append:async({name,bytes})=>{files.push({name,base64:Buffer.from(bytes).toString('base64')});return receipt()},finish:async()=>receipt()};
          const report={shopId:'intel',shop:'英特尔官方旗舰店',revision:419,source:'已保存配置',kind:'long',skuMode:'',width:1};
          const config={id:'config-419',name:'配置1',productId:'wb-419',product:'合成商品',spu:'000419',shopId:'intel',parts:[]};
          const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
          const task=startImageExportTask({name:'合成导出',report,entries:[{name:'配置图/1.png',config}],openFolder:async()=>session,
            renderImage:async()=>({canvas:{width:1,height:1,toBlob:cb=>cb(new Blob([png]))}})});
          await task.done;
          process.stdout.write(JSON.stringify(files));
        "#;
        let output=std::process::Command::new("node").args(["--input-type=module","-e",script])
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).output().unwrap();
        assert!(output.status.success(),"{}",String::from_utf8_lossy(&output.stderr));
        let files:Vec<Value>=serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(files.len(),2);
        let directory=tempfile::tempdir().unwrap();
        let opened=begin(&json!({"name":"合成导出"}),directory.path()).unwrap();
        let token=&opened["token"];
        for file in &files {
            assert_eq!(dispatch(&json!({"phase":"append","token":token,"files":[file]})).unwrap()["ok"],true);
        }
        assert_eq!(dispatch(&json!({"phase":"finish","token":token})).unwrap()["ok"],true);
        let folder=Path::new(opened["directory"].as_str().unwrap());
        let raw=fs::read(folder.join("导出清单.json")).unwrap();
        assert_eq!(raw,STANDARD.decode(files[1]["base64"].as_str().unwrap()).unwrap());
        let v:Value=serde_json::from_slice(&raw).unwrap();
        assert_eq!(v["schemaVersion"],2);
        assert_eq!(v["revision"],419);
        assert_eq!(v["entries"].as_array().unwrap().len(),1);
        let entry=&v["entries"][0];
        assert_eq!(entry["configDigest"].as_str().unwrap().len(),64);
        let bytes=fs::read(folder.join("配置图/1.png")).unwrap();
        use sha2::Digest;
        assert_eq!(entry["sha256"],format!("{:x}",sha2::Sha256::digest(bytes)));
        eprintln!("schemaVersion=2 entries=1 revision=419 configDigest={} sha256={} byte_equal=true",entry["configDigest"],entry["sha256"]);
    }
    #[test]
    fn chunks_share_folder_and_finish_invalidates_token() {
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path();
        let opened=begin(&json!({"name":"分批验证"}),&root).unwrap();
        let token=&opened["token"];
        for name in ["链接_配置图/1_配置1.png","链接_配置图/2_配置2.png"] {
            let result=dispatch(&json!({"phase":"append","token":token,"files":[{"name":name,"base64":STANDARD.encode(b"png")}]})).unwrap();assert_eq!(result["ok"],true);
            assert_eq!(fs::read(Path::new(opened["directory"].as_str().unwrap()).join(name)).unwrap(),b"png");
        }
        let finished=dispatch(&json!({"phase":"finish","token":token})).unwrap();assert_eq!(finished["files"].as_array().unwrap().len(),2);
        assert!(dispatch(&json!({"phase":"append","token":token,"files":[]})).is_err());
    }
    #[test]
    fn collision_preserves_saved_receipt_and_rejects_path_escape() {
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path();
        for invalid in ["1.png","../escape.png","C:/escape.png"] {
            let opened=begin(&json!({"name":"保护验证"}),&root).unwrap();let token=&opened["token"];
            let put=|name:&str|dispatch(&json!({"phase":"append","token":token,"files":[{"name":name,"base64":STANDARD.encode(b"first")}]})).unwrap();
            assert_eq!(put("1.png")["ok"],true);let failed=put(invalid);assert_eq!(failed["ok"],false);assert_eq!(failed["files"],json!(["1.png"]));
            assert_eq!(fs::read(Path::new(opened["directory"].as_str().unwrap()).join("1.png")).unwrap(),b"first");
            dispatch(&json!({"phase":"finish","token":token})).unwrap();
        }
    }
    #[test]
    fn direct_export_rejects_linked_directory() {
        let directory=tempfile::tempdir().unwrap();
        let external=tempfile::tempdir().unwrap();
        let link=directory.path().join("链接");
        #[cfg(windows)]
        let linked=std::os::windows::fs::symlink_dir(external.path(),&link).or_else(|error|{
            if !matches!(error.raw_os_error(),Some(1314|5)) { return Err(error); }
            // Windows 无建符号链接权限时，用目录联接验证同一重解析点边界。
            use std::os::windows::process::CommandExt;
            let status=std::process::Command::new("pwsh.exe")
                .creation_flags(0x08000000)
                .args(["-NoProfile","-NonInteractive","-Command",
                    "New-Item -ItemType Junction -Path $env:DIYTOOLS_EXPORT_TEST_LINK -Target $env:DIYTOOLS_EXPORT_TEST_TARGET -ErrorAction Stop | Out-Null"])
                .env("DIYTOOLS_EXPORT_TEST_LINK",&link)
                .env("DIYTOOLS_EXPORT_TEST_TARGET",external.path())
                .status()?;
            if status.success() { Ok(()) } else { Err(error) }
        });
        #[cfg(unix)]
        let linked=std::os::unix::fs::symlink(external.path(),&link);
        linked.unwrap();
        let opened=begin(&json!({"name":"验证直出","direct":true}),directory.path()).unwrap();
        let token=&opened["token"];
        let result=dispatch(&json!({"phase":"append","token":token,"files":[{"name":"链接/sku图/01.png","base64":STANDARD.encode(b"png")}]})).unwrap();
        assert_eq!(result["ok"],false);
        assert!(external.path().read_dir().unwrap().next().is_none());
        dispatch(&json!({"phase":"finish","token":token})).unwrap();
    }
    #[test]
    fn inventory_export_creates_a_new_batch_and_reuses_it_for_retry() {
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path();
        let parent=begin(&json!({"name":"批量替换","direct":true}),root).unwrap();
        assert!(root.read_dir().unwrap().next().is_none());
        let token=&parent["token"];
        let start=|token:&Value| dispatch(&json!({"phase":"subfolder","token":token,"name":"批量替换_2026-11-30"})).unwrap();
        assert!(dispatch(&json!({"phase":"subfolder","token":token,"name":"../外部"})).is_err());
        let batch=start(token);
        let target=root.join("批量替换_2026-11-30");
        assert_eq!(batch["directory"],json!(target));
        let append=|name:&str|dispatch(&json!({"phase":"append","token":token,"files":[{"name":name,"base64":STANDARD.encode(b"png")}]})).unwrap();
        assert_eq!(append("链接/配置图/01_配置1.png")["ok"],true);
        assert_eq!(append("链接/附加/外部/01_配置1.png")["ok"],false);
        assert_eq!(append("链接/sku图/01_配置1.png")["ok"],true);
        assert_eq!(start(token)["directory"],json!(target));
        let next=begin(&json!({"name":"批量替换","direct":true}),root).unwrap();
        assert_eq!(start(&next["token"])["directory"],json!(root.join("批量替换_2026-11-30_2")));
        assert!(target.join("链接/配置图/01_配置1.png").is_file());
        assert!(target.join("链接/sku图/01_配置1.png").is_file());
        assert!(!root.join("链接").exists());
        for session in [parent,next] {dispatch(&json!({"phase":"finish","token":session["token"]})).unwrap();}
    }
    #[test]
    fn direct_export_reuses_nested_folders_and_keeps_existing_pngs() {
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path();
        let name="链接/sku图/01_配置.png";
        fs::create_dir_all(root.join("链接/sku图")).unwrap();
        fs::write(root.join(name),b"existing").unwrap();
        let opened=begin(&json!({"name":"批量替换","direct":true}),root).unwrap();
        let token=&opened["token"];
        let put=|name:&str|dispatch(&json!({"phase":"append","token":token,"files":[{"name":name,"base64":STANDARD.encode(b"new")}]})).unwrap();
        assert_eq!(put(name)["files"],json!(["链接/sku图/01_配置_2.png"]));
        assert_eq!(fs::read(root.join(name)).unwrap(),b"existing");
        assert_eq!(fs::read(root.join("链接/sku图/01_配置_2.png")).unwrap(),b"new");
        assert_eq!(put("链接/配置图/附加/01.png")["ok"],false);
        assert_eq!(put("导出结果.json")["ok"],true);
        dispatch(&json!({"phase":"finish","token":token})).unwrap();
    }
}
