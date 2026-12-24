//! 外部图片仅由原生选目录建立引用。页面传回的相对路径只用于一致性检查。
use super::*;
use std::fs::{File, OpenOptions};
use std::io::Seek;
use uuid::Uuid;

#[derive(Clone)]
struct Asset {
    rel: String,
    sha: String,
    size: usize,
    dim: (u32, u32, &'static str),
}
struct Selection {
    shop: String,
    root: PathBuf,
    assets: BTreeMap<Uuid, Asset>,
}
type Selections = Vec<(Uuid, Selection)>;
static SELECTIONS: Mutex<Selections> = Mutex::new(Vec::new());
// 任务独立于选择缓存，淘汰目录后已暂存文件仍能接管和清理。
struct Job {
    shop: String,
    product: String,
    selection: Uuid,
}
static JOBS: Mutex<BTreeMap<Uuid, Job>> = Mutex::new(BTreeMap::new());

fn register(table: &mut Selections, selection: Selection) -> Uuid {
    let id = Uuid::new_v4();
    if table.len() >= EXTERNAL_FOLDER_CACHE_MAX {
        table.remove(0);
    }
    table.push((id, selection));
    id
}

// 在 Windows 上逐层固定目录句柄，禁止重命名和删除。打开重解析点本身，绝不跟随。
fn pin_directory(dir: &Path) -> Result<Vec<File>, String> {
    #[allow(unused_mut)]
    let mut pins = Vec::new();
    for p in dir
        .ancestors()
        .filter(|p| p.is_absolute())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let m = std::fs::symlink_metadata(p).map_err(|_| "图片目录不可访问")?;
        if !m.is_dir() || is_reparse_or_symlink(&m) {
            return Err("禁止符号链接、联接点或重解析目录".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::*;
            let handle = OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(p)
                .map_err(|_| "无法固定图片目录")?;
            let meta = handle.metadata().map_err(|_| "目录状态不可用")?;
            if !meta.is_dir() || is_reparse_or_symlink(&meta) {
                return Err("目录已变化".into());
            }
            pins.push(handle);
        }
    }
    Ok(pins)
}

#[cfg(windows)]
fn verify_handle(file: &File, expected: &Path) -> Result<(), String> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::*;
    let mut path = vec![0u16; 32768];
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // 句柄在调用期间保持打开，缓冲区长度按 UTF-16 单元传递。
    let n = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            path.as_mut_ptr(),
            path.len() as u32,
            0,
        )
    } as usize;
    if n == 0
        || n >= path.len()
        || PathBuf::from(std::ffi::OsString::from_wide(&path[..n])) != expected
        || unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || info.nNumberOfLinks != 1
    {
        return Err("实际打开的图片路径不一致或存在硬链接".into());
    }
    Ok(())
}

// root 是登记的规范路径，rel 只来自原生枚举。读取长度和摘要均以这个句柄为准。
fn read_checked(root: &Path, rel: &str, limit: usize) -> Result<Vec<u8>, String> {
    if rel.is_empty()
        || rel.len() > 512
        || rel.split('/').count() > EXTERNAL_SCAN_MAX_DEPTH + 1
        || rel.split('/').any(|s| {
            s.is_empty()
                || s == "."
                || s == ".."
                || s.contains(['\\', ':'])
                || s.chars().any(char::is_control)
        })
    {
        return Err("外部图片路径无效".into());
    }
    let path = rel.split('/').fold(root.to_path_buf(), |p, s| p.join(s));
    let _pins = pin_directory(path.parent().ok_or("缺少图片目录")?)?;
    let meta = std::fs::symlink_metadata(&path).map_err(|_| "图片已移除")?;
    if !meta.is_file()
        || is_reparse_or_symlink(&meta)
        || std::fs::canonicalize(&path).map_err(|_| "图片路径无效")? != path
        || !path.starts_with(root)
    {
        return Err("图片越界或不是普通文件".into());
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ);
    }
    let file = opts.open(&path).map_err(|_| "无法读取外部文件")?;
    let actual = file.metadata().map_err(|_| "无法核对外部文件")?;
    if !actual.is_file()
        || is_reparse_or_symlink(&actual)
        || actual.len() == 0
        || actual.len() > limit as u64
    {
        return Err("文件类型或大小无效".into());
    }
    #[cfg(windows)]
    verify_handle(&file, &path)?;
    let mut data = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| "读取外部文件失败")?;
    if data.len() as u64 != actual.len() {
        return Err("读取期间文件大小变化".into());
    }
    Ok(data)
}

#[derive(Default)]
struct Scan {
    manifests: Vec<Value>,
    images: Vec<Value>,
    assets: BTreeMap<Uuid, Asset>,
    seen: usize,
    skipped: usize,
    truncated: bool,
    manifest_bytes: usize,
}
impl Scan {
    fn visit(&mut self, root: &Path, dir: &Path, prefix: &str, depth: usize) -> Result<(), String> {
        let _pins = pin_directory(dir)?;
        if !dir.starts_with(root) || std::fs::canonicalize(dir).map_err(|_| "无法核验目录")? != dir
        {
            return Err("目录越界".into());
        }
        let entries = std::fs::read_dir(dir).map_err(|_| "无法扫描目录")?;
        let mut items: Vec<_> = entries
            .flatten()
            .take(EXTERNAL_SCAN_MAX_FILES + 1)
            .collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            if self.seen >= EXTERNAL_SCAN_MAX_FILES {
                self.truncated = true;
                break;
            }
            self.seen += 1;
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                self.skipped += 1;
                continue;
            };
            if is_reparse_or_symlink(&meta) {
                self.skipped += 1;
                continue;
            }
            let Ok(name) = entry.file_name().into_string() else {
                self.skipped += 1;
                continue;
            };
            let rel = format!("{prefix}{name}");
            if meta.is_dir() {
                if depth < EXTERNAL_SCAN_MAX_DEPTH {
                    self.visit(root, &path, &format!("{rel}/"), depth + 1)?
                } else {
                    self.truncated = true;
                }
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if name.starts_with("导出清单") && lower.ends_with(".json") {
                if self.manifest_bytes + meta.len().min(EXTERNAL_MANIFEST_LIMIT as u64) as usize
                    > EXTERNAL_MANIFEST_LIMIT * 4
                {
                    self.truncated = true;
                    continue;
                }
                if let Ok(bytes) = read_checked(root, &rel, EXTERNAL_MANIFEST_LIMIT) {
                    self.manifest_bytes += bytes.len();
                    if let Ok(data) = serde_json::from_slice::<Value>(&bytes) {
                        self.manifests.push(json!({"relPath":rel,"data":data}));
                        continue;
                    }
                }
                self.skipped += 1;
            } else if lower.ends_with(".png") || lower.ends_with(".jpg") || lower.ends_with(".jpeg")
            {
                let Ok(bytes) = read_checked(root, &rel, STAGING_IMAGE_LIMIT - 1) else {
                    self.skipped += 1;
                    continue;
                };
                let Some(dim) = parse_image_dimensions(&bytes) else {
                    self.skipped += 1;
                    continue;
                };
                if lower.ends_with(".png") != (dim.2 == "image/png") {
                    self.skipped += 1;
                    continue;
                }
                let sha = format!("{:x}", Sha256::digest(&bytes));
                let id = Uuid::new_v4();
                self.images.push(json!({"assetId":id.to_string(),"relPath":rel,"sha256":sha,"bytes":bytes.len(),"width":dim.0,"height":dim.1,"mime":dim.2}));
                self.assets.insert(
                    id,
                    Asset {
                        rel,
                        sha,
                        size: bytes.len(),
                        dim,
                    },
                );
            }
        }
        Ok(())
    }
}
pub(super) fn scan_and_register_external_folder(
    folder: &Path,
    shop: &str,
) -> Result<Value, String> {
    shop_index(shop)?;
    let _pins = pin_directory(folder)?;
    let root = std::fs::canonicalize(folder).map_err(|_| "所选目录不可用")?;
    let mut scan = Scan::default();
    scan.visit(&root, &root, "", 0)?;
    let mut table = SELECTIONS.lock().map_err(|_| "目录登记不可用")?;
    let id = register(
        &mut table,
        Selection {
            shop: shop.into(),
            root,
            assets: scan.assets,
        },
    )
    .to_string();
    Ok(json!({"cancelled":false,"selectionId":id,"folderToken":id,
        "folderName":folder.file_name().unwrap_or(folder.as_os_str()).to_string_lossy(),
        "folderPath":folder.to_string_lossy(),"manifests":scan.manifests,"images":scan.images,
        "skippedInvalid":scan.skipped,"truncated":scan.truncated}))
}
fn resolve_asset(
    table: &Selections,
    shop: &str,
    selection: Uuid,
    id: Uuid,
) -> Result<(PathBuf, Asset), String> {
    let entry = table
        .iter()
        .find(|(k, s)| *k == selection && s.shop == shop)
        .ok_or("所选目录已失效，请重新选择")?;
    let asset = entry.1.assets.get(&id).ok_or("图片未在本次选择中登记")?;
    Ok((entry.1.root.clone(), asset.clone()))
}
fn valid_target(name: &str, dim: (u32, u32, &str)) -> bool {
    if !valid_staging_file_name(name) || name.ends_with(".png") != (dim.2 == "image/png") {
        return false;
    }
    let Some((stem, _)) = name.rsplit_once('.') else {
        return false;
    };
    let (tail, is_sku) = if let Some(v) = stem.strip_prefix("detail_slot") {
        (v, false)
    } else if let Some(v) = stem.strip_prefix("sku_") {
        (v, true)
    } else {
        return false;
    };
    let Some((num, suffix)) = tail.split_once('_') else {
        return false;
    };
    digits(num)
        && !suffix.is_empty()
        && suffix.len() <= 6
        && !suffix.contains('.')
        && if is_sku {
            dim.0 == dim.1
        } else {
            (620..=1600).contains(&dim.0)
                && num.parse::<u32>().is_ok_and(|n| (1..=500).contains(&n))
        }
}

// 内外部任务争用同一 UUID 时，检查归属与创建目录必须串行，避免先检查后被另一方占用。
pub(super) fn internal_dir(root: &Path, id: Uuid) -> Result<PathBuf, String> {
    let jobs = JOBS.lock().map_err(|_| "暂存任务不可用")?;
    if jobs.contains_key(&id) {
        return Err("外部暂存任务已占用该目录".into());
    }
    let dir = staging_job_dir(root, id)?;
    ensure_non_symlink_dir(&dir)?;
    Ok(dir)
}

pub(super) fn check_job(id: Uuid, input: &Value) -> Result<(), String> {
    if let Some(j) = JOBS.lock().map_err(|_| "暂存任务不可用")?.get(&id) {
        if input["shopId"] != j.shop || input["workbenchProductId"] != j.product {
            return Err("暂存任务与商品不符".into());
        }
    }
    Ok(())
}
pub(super) fn cleanup(id: Uuid, input: &Value, dir: &Path) -> Result<(), String> {
    let mut jobs = JOBS.lock().map_err(|_| "暂存任务不可用")?;
    if let Some(j) = jobs.get(&id) {
        if input["shopId"] != j.shop
            || input
                .get("workbenchProductId")
                .is_some_and(|v| *v != j.product)
        {
            return Err("不能跨店或跨商品清理暂存任务".into());
        }
    }
    let _parents = pin_directory(dir.parent().ok_or("暂存父目录无效")?)?;
    if dir.exists() {
        let meta = std::fs::symlink_metadata(dir).map_err(|_| "暂存目录不可访问")?;
        if !meta.is_dir() || is_reparse_or_symlink(&meta) {
            return Err("暂存目标存在符号链接或目录联接，已拒绝清理".into());
        }
        std::fs::remove_dir_all(dir).map_err(|_| "暂存任务清理失败")?;
    }
    jobs.remove(&id);
    Ok(())
}

pub(super) fn stage_external_replace_asset(root: &Path, input: &Value) -> Result<Value, String> {
    let (shop, _) = request_shop(input)?;
    let product = input["workbenchProductId"]
        .as_str()
        .filter(|s| valid_internal_id(s))
        .ok_or("商品键无效")?;
    let job = parse_batch_id(&input["jobId"])?;
    if job.is_nil() {
        return Err("暂存任务标识无效".into());
    }
    let selection = parse_batch_id(&input["selectionId"])?;
    let asset_id = parse_batch_id(&input["assetId"])?;
    if let Some(token) = input.get("folderToken") {
        if parse_batch_id(token)? != selection {
            return Err("选择标识不一致".into());
        }
    }
    let (folder, asset) = {
        let table = SELECTIONS.lock().map_err(|_| "目录登记不可用")?;
        resolve_asset(&table, shop, selection, asset_id)?
    };
    if input.get("relPath").is_some_and(|rel| *rel != asset.rel) {
        return Err("图片路径与登记不符".into());
    }
    let name = input["fileName"]
        .as_str()
        .filter(|n| valid_target(n, asset.dim))
        .ok_or("暂存文件名、类型或尺寸无效")?;
    let expected = input["expectedSha256"]
        .as_str()
        .filter(|s| valid_sha256_hex(s))
        .ok_or("缺少有效摘要")?;
    // 只打开一次源文件。实际字节、选择时登记值与任务期望值必须同时一致。
    let bytes = read_checked(&folder, &asset.rel, STAGING_IMAGE_LIMIT - 1)?;
    let sha = format!("{:x}", Sha256::digest(&bytes));
    if sha != asset.sha
        || sha != expected
        || asset.size != bytes.len()
        || parse_image_dimensions(&bytes) != Some(asset.dim)
    {
        return Err("图片已变化，请重新选择目录".into());
    }
    let mut jobs = JOBS.lock().map_err(|_| "暂存任务不可用")?;
    let _root = pin_directory(root)?;
    let dir = staging_job_dir(root, job)?;
    let _parents = pin_directory(dir.parent().ok_or("缺少暂存父目录")?)?;
    if let Some(j) = jobs.get(&job) {
        if j.shop != shop || j.product != product || j.selection != selection {
            return Err("任务归属与选择不一致".into());
        }
    } else {
        if jobs.len() >= 256 {
            return Err("暂存任务过多，请先清理".into());
        }
        // 不认领旧目录，避免覆盖其他任务或内部出图。
        std::fs::create_dir(&dir).map_err(|_| "暂存目录已占用或无法创建")?;
        jobs.insert(
            job,
            Job {
                shop: shop.into(),
                product: product.into(),
                selection,
            },
        );
    }
    let _pins = pin_directory(&dir)?;
    let canonical = std::fs::canonicalize(&dir).map_err(|_| "暂存目录无效")?;
    if canonical
        != std::fs::canonicalize(root)
            .map_err(|_| "工作台目录无效")?
            .join("reader")
            .join("LabData")
            .join("replace-staging")
            .join(job.to_string())
    {
        return Err("暂存目录越界".into());
    }
    let target = canonical.join(name);
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.share_mode(0);
    }
    let mut file = opts.open(&target).map_err(|_| "暂存文件已占用或不可写")?;
    #[cfg(windows)]
    verify_handle(&file, &target)?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .and_then(|_| file.rewind())
        .map_err(|_| "暂存图片写入失败")?;
    let mut check = Vec::new();
    file.take(STAGING_IMAGE_LIMIT as u64)
        .read_to_end(&mut check)
        .map_err(|_| "暂存回读失败")?;
    if check != bytes {
        return Err("暂存回读不一致".into());
    }
    Ok(
        json!({"ok":true,"fileName":name,"sha256":sha,"bytes":bytes.len(),"width":asset.dim.0,"height":asset.dim.1,"mime":asset.dim.2}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    fn fixture() -> (tempfile::TempDir, tempfile::TempDir, Value, Vec<u8>) {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        fs::create_dir(source.path().join("images")).unwrap();
        // 只构造本入口检查的 PNG 文件头，下面另有真实 PNG 的清单回读测试。
        let bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x03\xe8\0\0\x04\xb0\x08\x06\0\0\0".to_vec();
        fs::write(source.path().join("images/a.png"), &bytes).unwrap();
        let response = scan_and_register_external_folder(source.path(), "intel").unwrap();
        let a = &response["images"][0];
        assert_eq!(response["selectionId"], response["folderToken"]);
        assert_ne!(response["selectionId"], a["assetId"]);
        let request = json!({"shopId":"intel","workbenchProductId":"wb-a","jobId":Uuid::new_v4().to_string(),
     "selectionId":response["selectionId"],"folderToken":response["folderToken"],"assetId":a["assetId"],
     "relPath":"images/a.png","fileName":"detail_slot1_cfg-01.png","expectedSha256":a["sha256"]});
        (root, source, request, bytes)
    }
    #[test]
    fn registered_pair_only_and_job_scope() {
        let (root, source, mut input, bytes) = fixture();
        let stage = |v: &Value| stage_external_replace_asset(root.path(), v);
        for key in [
            "selectionId",
            "assetId",
            "shopId",
            "workbenchProductId",
            "expectedSha256",
        ] {
            let mut v = input.clone();
            v.as_object_mut().unwrap().remove(key);
            assert!(stage(&v).is_err(), "{key}");
        }
        for (key, value) in [
            ("shopId", "gigabyte"),
            ("shopId", "unknown"),
            ("relPath", "../a.png"),
            ("relPath", "images/b.png"),
            ("fileName", "../a.png"),
            ("fileName", "sku_123_abc.png"),
            ("fileName", "detail_slot1_a.jpg"),
            ("workbenchProductId", "../bad"),
        ] {
            let mut v = input.clone();
            v[key] = json!(value);
            assert!(stage(&v).is_err(), "{key}");
        }
        let mut collision = input.clone();
        let taken = Uuid::new_v4();
        collision["jobId"] = json!(taken.to_string());
        let internal = tempfile::tempdir().unwrap();
        internal_dir(internal.path(), taken).unwrap();
        assert!(stage_external_replace_asset(internal.path(), &collision).is_err());
        let mut unknown = input.clone();
        unknown["selectionId"] = json!(Uuid::new_v4().to_string());
        unknown["folderToken"] = unknown["selectionId"].clone();
        assert!(stage(&unknown).is_err());
        let second = scan_and_register_external_folder(source.path(), "intel").unwrap();
        unknown = input.clone();
        unknown["assetId"] = second["images"][0]["assetId"].clone();
        assert!(stage(&unknown).is_err());
        assert!(!root.path().join("reader").exists());
        assert_eq!(stage(&input).unwrap()["bytes"], bytes.len());
        let id = parse_batch_id(&input["jobId"]).unwrap();
        let dir = staging_job_dir(root.path(), id).unwrap();
        let target = dir.join(input["fileName"].as_str().unwrap());
        assert_eq!(fs::read(&target).unwrap(), bytes);
        assert!(stage(&input).is_err());
        input["fileName"] = json!("detail_slot2_b.png");
        input["workbenchProductId"] = json!("wb-b");
        assert!(stage(&input).is_err());
        assert!(check_job(id, &input).is_err());
        input["workbenchProductId"] = json!("wb-a");
        input["shopId"] = json!("jonsbo");
        assert!(cleanup_replace_staging(root.path(), &input).is_err());
        input["shopId"] = json!("intel");
        assert!(internal_dir(root.path(), id).is_err());
        assert!(stage(&input).is_ok());
        // 缓存淘汰只撤销继续读源文件的能力，不删除已验证的暂存图。
        let mut table = Vec::new();
        let make = || Selection {
            shop: "intel".into(),
            root: source.path().into(),
            assets: BTreeMap::new(),
        };
        let first = register(&mut table, make());
        for _ in 0..EXTERNAL_FOLDER_CACHE_MAX {
            register(&mut table, make());
        }
        assert_eq!(table.len(), EXTERNAL_FOLDER_CACHE_MAX);
        assert!(table.iter().all(|(k, _)| *k != first));
        SELECTIONS
            .lock()
            .unwrap()
            .retain(|(k, _)| *k != parse_batch_id(&input["selectionId"]).unwrap());
        input["fileName"] = json!("detail_slot3_c.png");
        assert!(stage(&input).is_err());
        assert!(check_job(id, &input).is_ok());
        assert_eq!(fs::read(target).unwrap(), bytes);
        cleanup_replace_staging(root.path(), &input).unwrap();
    }
    #[test]
    fn altered_bytes_and_unregistered_paths_are_denied() {
        let (root, source, mut input, mut bytes) = fixture();
        let path = source.path().join("images/a.png");
        let canonical = source.path().canonicalize().unwrap();
        for rel in [
            "../a.png",
            "images/../../a.png",
            "C:/bad.png",
            "/bad.png",
            "images/a.png:x",
        ] {
            assert!(read_checked(&canonical, rel, 4096).is_err());
        }
        // 即使调用方提供了被篡改文件的新摘要，也不能绕过登记摘要。
        bytes[25] = 2;
        fs::write(&path, &bytes).unwrap();
        input["expectedSha256"] = json!(format!("{:x}", Sha256::digest(&bytes)));
        assert!(stage_external_replace_asset(root.path(), &input).is_err());
        fs::write(&path, vec![0; STAGING_IMAGE_LIMIT]).unwrap();
        assert!(read_checked(&canonical, "images/a.png", STAGING_IMAGE_LIMIT - 1).is_err());
        assert!(!root.path().join("reader").exists());
    }
    #[cfg(windows)]
    fn junction(link: &Path, dir: &Path) {
        use std::os::windows::process::CommandExt;
        assert!(std::process::Command::new("pwsh.exe").creation_flags(0x08000000)
      .args(["-NoProfile","-NonInteractive","-Command","New-Item -ItemType Junction -Path $env:TEST_LINK -Target $env:TEST_DIR -ErrorAction Stop | Out-Null"])
      .env("TEST_LINK",link).env("TEST_DIR",dir).status().unwrap().success());
    }
    #[cfg(windows)]
    #[test]
    fn junction_substitution_and_reparse_targets_are_denied() {
        let (root, source, input, bytes) = fixture();
        let dir = source.path().join("images");
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("a.png"), &bytes).unwrap();
        let link = source.path().join("link.png");
        match std::os::windows::fs::symlink_file(outside.path().join("a.png"), &link) {
            Ok(()) => {
                assert!(
                    read_checked(&source.path().canonicalize().unwrap(), "link.png", 4096).is_err()
                );
                eprintln!("符号链接拒绝通过");
            }
            Err(e) if matches!(e.raw_os_error(), Some(1314 | 5)) => {
                eprintln!("系统未授予创建符号链接权限，联接点仍实测")
            }
            Err(e) => panic!("{e}"),
        }
        junction(&root.path().join("reader"), outside.path());
        assert!(stage_external_replace_asset(root.path(), &input).is_err());
        assert!(!outside.path().join("LabData").exists());
        fs::rename(&dir, source.path().join("original")).unwrap();
        junction(&dir, outside.path());
        assert!(scan_and_register_external_folder(&dir, "intel").is_err());
        let other = tempfile::tempdir().unwrap();
        assert!(stage_external_replace_asset(other.path(), &input).is_err());
        let scan = scan_and_register_external_folder(source.path(), "intel").unwrap();
        assert_eq!(scan["images"].as_array().unwrap().len(), 1);
        assert_eq!(scan["images"][0]["relPath"], "original/a.png");
    }
}
