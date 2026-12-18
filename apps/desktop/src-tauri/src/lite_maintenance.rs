//! 三店轻量维护表只使用本机绑定和独立 Excel，状态文件与工作簿均采用同卷原子替换。
use crate::cloud_native::{CloudRuntime, NasSalesScope, require_lite_maintenance_operator, require_lite_sales_operator};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::State;
use tauri_plugin_opener::OpenerExt;
use tempfile::{NamedTempFile, TempDir};

const BUSY: &str = "轻量维护表正由其他程序占用，请先保存并关闭后再同步";
const CHANGED: &str = "表格或绑定路径已更改，请重新读取调价差异";
const BACKUP_FOLDER: &str = "lite-maintenance-backups";
#[cfg(all(test, windows))]
const EXCEL_SCRIPT: &str = include_str!("../../tests/fixtures/lite_maintenance_excel.ps1");
#[cfg(all(test, windows))]
use std::process::{Command, Output};
#[cfg(windows)]
mod excel_writer;
#[cfg(not(windows))]
mod excel_writer {
    use super::*;
    pub(super) fn publish_inplace(_: &Path, _: &Path, _: &plan::LiteWorkbookPlan) -> Result<Value> {
        Err("轻量维护表写入需要 Windows 版 Microsoft Excel".into())
    }
    pub(super) fn publish(_: &Path, _: &Path, _: &str) -> Result<Value> {
        Err("轻量维护表写入需要 Windows 版 Microsoft Excel".into())
    }
}
mod plan;
mod xlsb_reader;
type Result<T> = std::result::Result<T, String>;

#[derive(Clone)]
pub struct Runtime {
    folder: PathBuf,
    // 只接受本进程确实读取并验证过格式的文件指纹；手选正式表也不能借发布覆盖。
    read_proofs: Arc<Mutex<BTreeMap<(String, PathBuf), String>>>,
    // 从原子安装或恢复核验到回执处理，阻止其他程序写入或替换本轮候选表。
    sales_guards: Arc<Mutex<BTreeMap<PathBuf, File>>>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bindings {
    shops: BTreeMap<String, PathBuf>,
    // 换绑后保留各文件的本机记录，以便重新选择原文件时恢复轮换。
    histories: BTreeMap<PathBuf, History>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct History {
    last_sync: Option<String>,
    backups: Vec<Backup>,
    #[serde(default)]
    records: Vec<Value>,
    pending: Option<Pending>,
    #[serde(default)]
    backup_warning: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    digest: String,
    time: String,
    #[serde(default)]
    direction: String,
    #[serde(default)]
    summary: String,
    backup: Option<Backup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sales_operation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sales_scope: Option<NasSalesScope>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SalesCheck {
    operation_id: String,
    deployment: String,
    versions: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(skip)]
    scope: Option<NasSalesScope>,
}

impl SalesCheck {
    fn verify(&self, saved: &Value) -> Result<()> {
        uuid::Uuid::parse_str(&self.operation_id).map_err(|_| "销售同步操作号无效")?;
        let rows = saved["rows"].as_array().ok_or("维护表缺少配置行")?;
        let mut verified = self
            .versions
            .keys()
            .cloned()
            .map(|link| (link, BTreeMap::new()))
            .collect::<BTreeMap<_, _>>();
        for row in rows {
            if let Some(link) = row["link"].as_str().and_then(|link| verified.get_mut(link)) {
                let key = row["key"].as_str().ok_or("维护表缺少配置身份")?;
                let version = row["version"].as_str().ok_or("维护表缺少配置版本")?;
                if link.insert(key.to_owned(), version.to_owned()).is_some() {
                    return Err("维护表配置身份重复，原表已保留".into());
                }
            }
        }
        if self.versions.is_empty()
            || saved["deployment"] != self.deployment
            || verified != self.versions
        {
            return Err("维护表副本回读版本与本次销售候选不一致，原表已保留".into());
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Backup {
    name: String,
    digest: String,
    time: String,
    direction: String,
    summary: String,
}

fn shop_name(shop: &str) -> Result<&'static str> {
    match shop {
        "intel" => Ok("英特尔官方旗舰店"),
        "gigabyte" => Ok("技嘉旗舰店"),
        "jonsbo" => Ok("乔思伯官方旗舰店"),
        _ => Err("请选择英特尔、技嘉或乔思伯店铺".into()),
    }
}

fn file_error(err: io::Error) -> String {
    if matches!(err.raw_os_error(), Some(32 | 33)) {
        BUSY.into()
    } else {
        err.to_string()
    }
}

// Windows 命名互斥体随进程退出释放，不在业务目录留下锁文件。
#[cfg(windows)]
struct PathLock(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl PathLock {
    fn acquire(path: &Path) -> Result<Self> {
        use windows_sys::Win32::{Foundation::*, System::Threading::*};
        let key = format!(
            "{:x}",
            Sha256::digest(path.to_string_lossy().to_lowercase().as_bytes())
        );
        let name: Vec<u16> = format!("Local\\DiytoolsLiteMaintenance-{key}")
            .encode_utf16()
            .chain([0])
            .collect();
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            if handle.is_null() {
                return Err(io::Error::last_os_error().to_string());
            }
            match WaitForSingleObject(handle, 0) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Self(handle)),
                _ => {
                    CloseHandle(handle);
                    Err("轻量维护表正在同步，请稍后重试".into())
                }
            }
        }
    }
}
#[cfg(windows)]
impl Drop for PathLock {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::System::Threading::ReleaseMutex(self.0);
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}
#[cfg(not(windows))]
struct PathLock;
#[cfg(not(windows))]
impl PathLock {
    fn acquire(_: &Path) -> Result<Self> {
        Err("轻量维护表需要 Windows 版 Microsoft Excel".into())
    }
}

fn plain_metadata(path: &Path) -> Result<Option<fs::Metadata>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(file_error(e)),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("请选择真实文件或目录，不能使用重定向链接".into());
        }
    }
    if meta.is_symlink() {
        return Err("请选择真实文件或目录，不能使用符号链接".into());
    }
    Ok(Some(meta))
}

fn binding_path(path: &Path, folder: &Path) -> Result<PathBuf> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("文件名无效")?;
    if !path.is_absolute()
        || !name.to_lowercase().ends_with(".xlsb")
        || name.contains([':', '/', '\\'])
        || name.contains("主机维护表")
        || name.starts_with("~$")
    {
        return Err("请选择独立的轻量维护表 .xlsb 文件，旧主机维护表受保护".into());
    }
    let parent = path.parent().ok_or("文件目录无效")?;
    if in_legacy_backup_folder(parent) {
        return Err("请选择工作表路径，备份目录中的文件仅供查看".into());
    }
    // 解析已存在的父目录，消除相对分量和目录别名；展示时使用 Office 支持的普通 Win32 路径。
    let parent = fs::canonicalize(parent).map_err(file_error)?;
    let in_current_backup_dir = fs::canonicalize(folder.join(BACKUP_FOLDER)).is_ok_and(|dir| {
        parent
            .ancestors()
            .any(|path| path.as_os_str().eq_ignore_ascii_case(dir.as_os_str()))
    });
    // 实际目录也需验证，防止通过目录别名进入备份目录后误绑。
    if in_legacy_backup_folder(&parent) || in_current_backup_dir {
        return Err("请选择工作表路径，备份目录中的文件仅供查看".into());
    }
    #[cfg(windows)]
    let parent = {
        let text = parent.to_str().ok_or("文件目录不是有效的 Unicode 路径")?;
        PathBuf::from(if let Some(name) = text.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{name}")
        } else {
            text.trim_start_matches(r"\\?\").to_string()
        })
    };
    let target = parent.join(name);
    if plain_metadata(&target)?.is_some_and(|m| !m.is_file()) {
        return Err("请选择普通 .xlsb 文件".into());
    }
    Ok(target)
}

fn in_legacy_backup_folder(path: &Path) -> bool {
    path.components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case("_backup"))
}

fn checked_backup_dir(folder: &Path, create: bool) -> Result<PathBuf> {
    let directory = folder.join(BACKUP_FOLDER);
    if create {
        fs::create_dir_all(&directory).map_err(file_error)?;
    }
    if plain_metadata(&directory)?.is_some_and(|m| !m.is_dir()) {
        return Err("备份目录不可用".into());
    }
    Ok(directory)
}

fn backup_path(folder: &Path, target: &Path, record: &Backup) -> Result<PathBuf> {
    let prefix = format!(
        "{}.lite-",
        target
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or("表名无效")?
    );
    let suffix = record
        .name
        .strip_prefix(&prefix)
        .and_then(|s| s.strip_suffix(".xlsb"))
        .ok_or("备份文件名无效")?;
    if uuid::Uuid::parse_str(suffix).is_err() || suffix.len() != 36 {
        return Err("备份文件名无效".into());
    }
    Ok(checked_backup_dir(folder, false)?.join(&record.name))
}

// 已登记的旧备份通过摘要核验后复制到 data。原目录中已有文件保留，便于旧版回退。
fn existing_backup(folder: &Path, target: &Path, record: &Backup) -> Result<PathBuf> {
    let file = backup_path(folder, target, record)?;
    if plain_metadata(&file)?.is_some() {
        return Ok(file);
    }
    let legacy_dir = target.parent().unwrap().join("_backup");
    if !matches!(plain_metadata(&legacy_dir), Ok(Some(meta)) if meta.is_dir()) {
        return Ok(file);
    }
    let legacy = legacy_dir.join(&record.name);
    if !matches!(plain_metadata(&legacy), Ok(Some(meta)) if meta.is_file()) {
        return Ok(file);
    }
    let mut original = File::open(legacy).map_err(file_error)?;
    let dir = checked_backup_dir(folder, true)?;
    let mut copy = NamedTempFile::new_in(dir).map_err(file_error)?;
    io::copy(&mut original, &mut copy).map_err(file_error)?;
    if hash_file(copy.as_file_mut())? == record.digest {
        copy.as_file().sync_all().map_err(file_error)?;
        copy.persist_noclobber(&file)
            .map_err(|e| file_error(e.error))?;
    }
    Ok(file)
}

fn hash_file(file: &mut File) -> Result<String> {
    file.rewind().map_err(file_error)?;
    let mut hash = Sha256::new();
    io::copy(file, &mut hash).map_err(file_error)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn digest(path: &Path) -> Result<String> {
    hash_file(&mut File::open(path).map_err(file_error)?)
}

// 每次写表独占一个程序旁的随机目录，禁止回退到绑定目录让同步软件介入 Excel 编辑。
fn workbook_stage(exe: &Path) -> Result<TempDir> {
    let dir = exe.parent().ok_or("无法定位工作台程序目录")?;
    tempfile::Builder::new()
        .prefix(".lite-maintenance-")
        .tempdir_in(dir)
        .map_err(|e| {
            format!(
                "无法在工作台程序目录 {} 创建维护表临时副本，请检查写入权限和剩余空间：{e}",
                dir.display()
            )
        })
}

// 盘符相同也可能跨挂载卷。只让已回读的成品进入目标目录，落盘核对后再同目录原子改名。
fn stage_verified_result(result: &Path, target: &Path, expected: &str) -> Result<tempfile::TempPath> {
    let mut source = File::open(result).map_err(file_error)?;
    // 普通文件独占创建，避免 Windows 改名后成品继承 FILE_ATTRIBUTE_TEMPORARY。
    let mut copy = tempfile::Builder::new()
        .make_in(target.parent().ok_or(CHANGED)?, |path| File::create_new(path))
        .map_err(file_error)?;
    io::copy(&mut source, &mut copy).map_err(file_error)?;
    copy.as_file().sync_all().map_err(file_error)?;
    if hash_file(copy.as_file_mut())? != expected {
        return Err("维护表成品暂存校验失败，未替换原表".into());
    }
    Ok(copy.into_temp_path())
}

// 先关闭写入句柄，再以只读和改名权限锁住同目录副本，防止校验后被换掉。
fn protect_candidate(path: &Path, expected: &str, wait: &mut Duration) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::{Foundation::GENERIC_READ, Storage::FileSystem::DELETE};
        options.access_mode(GENERIC_READ | DELETE).share_mode(1);
    }
    let mut file = retry_sharing(wait, || options.open(path)).map_err(file_error)?;
    if hash_file(&mut file)? != expected {
        return Err("维护表暂存副本已变化，未替换原表".into());
    }
    Ok(file)
}

#[cfg(windows)]
fn same_original(path: &Path, held: &File) -> io::Result<bool> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    // 旧表允许共享删除，以便原子改名。备份期间如果路径被换成另一份文件，拒绝覆盖。
    let identity = |file: &File| {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
    };
    let current = OpenOptions::new().access_mode(0).open(path)?;
    Ok(identity(held)? == identity(&current)?)
}

#[cfg(windows)]
fn install_candidate(_: &tempfile::TempPath, file: &File, path: &Path, original: Option<&File>, wait: &mut Duration) -> Result<()> {
    use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{FILE_RENAME_INFO, FileRenameInfoEx, SetFileInformationByHandle};
    let name: Vec<u16> = path.as_os_str().encode_wide().collect();
    let bytes = std::mem::size_of_val(name.as_slice());
    let size = size_of::<FILE_RENAME_INFO>() + bytes;
    // 按原生结构对齐，末尾为不含终止符的 UTF-16 绝对路径。首次创建禁止覆盖。
    let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    unsafe {
        // Windows 10+ 的 REPLACE_IF_EXISTS | POSIX_SEMANTICS 支持持有旧表共享删除句柄时替换。
        (*info).Anonymous.Flags = if original.is_some() { 0x01 | 0x02 } else { 0 };
        (*info).FileNameLength = bytes as u32;
        std::ptr::copy_nonoverlapping(name.as_ptr(), std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(), name.len());
    }
    retry_sharing(wait, || {
        if let Some(held) = original {
            if !same_original(path, held)? {
                return Err(io::Error::new(io::ErrorKind::AlreadyExists, CHANGED));
            }
        }
        // 仅按已验证句柄执行同卷原子改名，失败时保留原件和恢复记录。
        let ok = unsafe { SetFileInformationByHandle(file.as_raw_handle(), FileRenameInfoEx, info.cast(), size as u32) };
        if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }).map_err(|e| if e.kind() == io::ErrorKind::AlreadyExists { CHANGED.into() } else { file_error(e) })
}

#[cfg(not(windows))]
fn install_candidate(temp: &tempfile::TempPath, _: &File, path: &Path, original: Option<&File>, _: &mut Duration) -> Result<()> {
    if original.is_some() { fs::rename(temp, path) } else { fs::hard_link(temp, path) }.map_err(file_error)
}

// 仅查询占用者，不注册关闭回调，不访问用户的 Excel 自动化对象。
#[cfg(windows)]
fn detect_locking_process(path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        Win32::System::RestartManager::*,
        core::{PCWSTR, PWSTR},
    };
    struct Session(u32);
    impl Drop for Session {
        fn drop(&mut self) {
            unsafe {
                let _ = RmEndSession(self.0);
            }
        }
    }
    let filename: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut key = [0u16; 33];
    let mut handle = 0;
    unsafe {
        RmStartSession(&mut handle, None, PWSTR(key.as_mut_ptr()))
            .ok()
            .ok()?;
        let session = Session(handle);
        RmRegisterResources(session.0, Some(&[PCWSTR(filename.as_ptr())]), None, None)
            .ok()
            .ok()?;
        let (mut required, mut count, mut reasons) = (0, 0, 0);
        let _ = RmGetList(session.0, &mut required, &mut count, None, &mut reasons);
        if required == 0 || required > 4096 {
            return None;
        }
        count = required;
        let mut list = vec![RM_PROCESS_INFO::default(); count as usize];
        RmGetList(
            session.0,
            &mut required,
            &mut count,
            Some(list.as_mut_ptr()),
            &mut reasons,
        )
        .ok()
        .ok()?;
        let mut other = None;
        for info in list.iter().take(count as usize) {
            let label = String::from_utf16_lossy(&info.strAppName)
                .trim_end_matches('\0')
                .to_owned();
            if let Some(app) = office_name(&label) {
                return Some(app.into());
            }
            if !label.is_empty() {
                other = Some(label)
            }
        }
        other
    }
}

fn office_name(label: &str) -> Option<&'static str> {
    let name = label.to_lowercase();
    if name.contains("excel") {
        Some("Excel")
    } else if name.contains("wps") || name.contains("金山") || name == "et.exe" {
        Some("WPS")
    } else {
        None
    }
}

fn busy_error(path: &Path) -> String {
    #[cfg(windows)]
    if let Some(app) = detect_locking_process(path) {
        return format!("轻量维护表正由 {app} 打开，请先保存并关闭后再同步");
    }
    BUSY.into()
}

// 原表读写共享一次等待额度，只重试 Windows 文件共享冲突，不重复提交业务请求。
const LOCK_WAIT_MS: u64 = 15_000;
fn retry_sharing<T>(remaining: &mut Duration, mut open: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let started = Instant::now();
    loop {
        let result = open();
        let left = remaining.saturating_sub(started.elapsed());
        if !matches!(&result, Err(e) if matches!(e.raw_os_error(), Some(32 | 33))) || left.is_zero() {
            *remaining = left;
            return result;
        }
        std::thread::sleep(left.min(Duration::from_millis(200)));
    }
}

fn guard_file(path: &Path) -> Result<Option<File>> {
    guarded_open(path, &mut Duration::default())
}

fn guarded_open(path: &Path, wait: &mut Duration) -> Result<Option<File>> {
    // 仅共享删除以便原子 rename；持有期间 Excel 无法打开读写，已有 Excel 会话则返回占用提示。
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(4);
    }
    match retry_sharing(wait, || options.open(path)) {
        Ok(file) => Ok(Some(file)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) if matches!(e.raw_os_error(), Some(32 | 33)) => Err(busy_error(path)),
        Err(e) => Err(file_error(e)),
    }
}

fn verified_file(path: &Path, expected: Option<&str>) -> Result<Option<File>> {
    verified_open(path, expected, &mut Duration::default())
}

fn verified_open(path: &Path, expected: Option<&str>, wait: &mut Duration) -> Result<Option<File>> {
    let mut file = guarded_open(path, wait)?;
    let actual = file.as_mut().map(hash_file).transpose()?;
    if actual.as_deref() != expected {
        return Err(CHANGED.into());
    }
    Ok(file)
}

impl Runtime {
    // 隔离验收宿主复用正式读写，仅将人工选择路径固定在本次测试目录。
    #[cfg(feature = "review-host")]
    pub fn review(&self, command: &str, args: &Value, directory: &Path) -> Result<Value> {
        let shop = args["shop"].as_str().ok_or("缺少测试店铺")?;
        let name = shop_name(shop)?;
        fs::create_dir_all(directory).map_err(file_error)?;
        let path = binding_path(
            &directory.join(format!("{name}--轻量维护表.xlsb")),
            &self.folder,
        )?;
        match command {
            "lite_maintenance_pick_file" => {
                self.bind(shop, &path)?;
                self.status(shop)
            }
            "lite_maintenance_status" => self.status(shop),
            "lite_maintenance_sales_settle" => self.sales_settle(
                shop,
                args["operationId"].as_str().ok_or("缺少销售操作号")?,
                args["action"].as_str().ok_or("缺少恢复操作")?,
                |_| Ok(()),
            ),
            "lite_maintenance_read" | "lite_maintenance_verify" | "lite_maintenance_publish" => {
                if args["expectedPath"].as_str().map(Path::new) != Some(path.as_path()) {
                    return Err(CHANGED.into());
                }
                if command == "lite_maintenance_read" {
                    return self.read(
                        shop,
                        &path,
                        serde_json::from_value(args["draftKeys"].clone()).map_err(|_| CHANGED)?,
                    );
                }
                if command == "lite_maintenance_verify" {
                    let left = self.verify_wait(
                        shop,
                        &path,
                        args["expectedFingerprint"].as_str().ok_or("缺少文件指纹")?,
                        args["lockWaitMs"].as_u64(),
                    )?;
                    return Ok(json!(left));
                }
                let bytes = match args["bytesBase64"].as_str() {
                    Some(data) => STANDARD.decode(data).map_err(|_| "工作簿字节编码无效")?,
                    None if args["planGzipBase64"].is_string() => vec![],
                    None => {
                        serde_json::from_value(args["bytes"].clone()).map_err(|e| e.to_string())?
                    }
                };
                let sales = if args["salesCheck"].is_null() {
                    None
                } else {
                    Some(
                        serde_json::from_value(args["salesCheck"].clone())
                            .map_err(|e| e.to_string())?,
                    )
                };
                self.publish_with_sales(
                    shop,
                    &path,
                    args["expectedFingerprint"].as_str(),
                    &bytes,
                    args["planGzipBase64"].as_str(),
                    args["forceRebuild"].as_bool().unwrap_or(false),
                    args["direction"].as_str().ok_or("缺少同步方向")?,
                    args["summary"].as_str().ok_or("缺少摘要")?,
                    sales.as_ref(),
                    args["lockWaitMs"].as_u64(),
                )
            }
            _ => Err("不支持此验收命令".into()),
        }
    }

    pub fn new(folder: PathBuf) -> Self {
        Self {
            folder,
            read_proofs: Arc::default(),
            sales_guards: Arc::default(),
        }
    }
    fn state_path(&self) -> PathBuf {
        self.folder.join("lite-maintenance-state.json")
    }

    fn load(&self) -> Result<Bindings> {
        match fs::read(self.state_path()) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| format!("本机轻量表状态文件无法读取：{e}")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Bindings::default()),
            Err(e) => Err(file_error(e)),
        }
    }
    fn save(&self, bindings: &Bindings) -> Result<()> {
        fs::create_dir_all(&self.folder).map_err(file_error)?;
        let mut tmp = NamedTempFile::new_in(&self.folder).map_err(file_error)?;
        serde_json::to_writer_pretty(&mut tmp, bindings).map_err(|e| e.to_string())?;
        tmp.as_file().sync_all().map_err(file_error)?;
        tmp.persist(self.state_path())
            .map_err(|e| file_error(e.error))?;
        Ok(())
    }
    fn bind(&self, shop: &str, path: &Path) -> Result<()> {
        shop_name(shop)?;
        let path = binding_path(path, &self.folder)?;
        let _lock = PathLock::acquire(&self.state_path())?;
        let mut bindings = self.load()?;
        if bindings
            .shops
            .get(shop)
            .and_then(|old| bindings.histories.get(old))
            .and_then(|old| old.pending.as_ref())
            .is_some_and(|pending| pending.sales_operation.is_some())
        {
            return Err("请先在待同步清单核对原销售操作，再更换维护表绑定".into());
        }
        if bindings.shops.iter().any(|(id, p)| {
            id != shop
                && p.to_string_lossy()
                    .eq_ignore_ascii_case(&path.to_string_lossy())
        }) {
            return Err("此路径已经绑定其他店铺，请选择当前店铺的独立轻量表".into());
        }
        bindings.shops.insert(shop.into(), path);
        self.save(&bindings)
    }
    fn bound(&self, shop: &str, expected: &Path) -> Result<PathBuf> {
        shop_name(shop)?;
        let path = self
            .load()?
            .shops
            .remove(shop)
            .ok_or("请先选择或新建表格路径")?;
        if path != expected || binding_path(&path, &self.folder)? != path {
            return Err(CHANGED.into());
        }
        Ok(path)
    }
    fn status(&self, shop: &str) -> Result<Value> {
        shop_name(shop)?;
        let _lock = PathLock::acquire(&self.state_path())?;
        let mut bindings = self.load()?;
        let path = bindings.shops.get(shop).cloned();
        let mut backups = Vec::new();
        let mut records = Vec::new();
        let mut last_sync = None;
        let mut backup_warning = None;
        if let Some(path) = &path {
            if let Some(history) = bindings.histories.get_mut(path) {
                // 程序在替换后退出时，用已写入的摘要恢复同步时间及备份历史。
                if history
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.sales_operation.is_none())
                {
                    settle_pending(&self.folder, path, history)?;
                    self.save(&bindings)?;
                }
            }
            if let Some(history) = bindings.histories.get(path) {
                last_sync = history.last_sync.clone();
                backup_warning = history.backup_warning.clone();
                records = history.records.clone();
                for backup in &history.backups {
                    let file = existing_backup(&self.folder, path, backup)?;
                    if let Some(meta) = plain_metadata(&file)?.filter(|m| m.is_file()) {
                        backups.push(json!({"path":file,"name":backup.name,"time":backup.time,"direction":backup.direction,
                            "summary":backup.summary,"size":meta.len()}));
                        if backups.len() == 3 {
                            break;
                        }
                    }
                }
            }
        }
        Ok(
            json!({"shop":shop,"path":path,"exists":path.as_deref().is_some_and(Path::is_file),
            "backupDir":self.folder.join(BACKUP_FOLDER),"lastSync":last_sync,"backups":backups,"records":records,
            "backupWarning":backup_warning}),
        )
    }

    fn sales_settle(
        &self, shop: &str, operation: &str, action: &str,
        prove: impl FnOnce(Option<&NasSalesScope>) -> Result<()>,
    ) -> Result<Value> {
        shop_name(shop)?;
        uuid::Uuid::parse_str(operation).map_err(|_| "销售同步操作号无效")?;
        if !matches!(action, "inspect" | "release" | "commit" | "rollback") {
            return Err("未知的销售同步恢复操作".into());
        }
        let Some(path) = self.load()?.shops.remove(shop) else {
            return Ok(json!({"installed":false,"pending":false}));
        };
        let _book_lock = PathLock::acquire(&path)?;
        let _state_lock = PathLock::acquire(&self.state_path())?;
        self.bound(shop, &path)?;
        let mut bindings = self.load()?;
        let Some(history) = bindings.histories.get_mut(&path) else {
            return Ok(json!({"installed":false,"pending":false}));
        };
        let Some(pending) = history
            .pending
            .as_ref()
            .filter(|pending| pending.sales_operation.is_some())
        else {
            return Ok(json!({"installed":false,"pending":false}));
        };
        if pending.sales_operation.as_deref() != Some(operation) {
            return Err("当前维护表还有另一笔销售同步待核对".into());
        }
        if action == "release" {
            // 状态未知时只释放自己的文件句柄，原路径和恢复记录留待下次核验。
            self.sales_guards.lock().map_err(|_| "销售同步文件锁异常")?.remove(&path);
            return Ok(json!({"pending":true}));
        }
        prove(pending.sales_scope.as_ref())?;
        let mut guards = self.sales_guards.lock().map_err(|_| "销售同步文件锁异常")?;
        let previous = guards.remove(&path);
        let witnessed = previous.is_some() && matches!(action, "inspect" | "commit");
        let mut original = match (action, previous) {
            ("inspect" | "commit", Some(held)) => Some(held),
            ("inspect" | "commit", None) => {
                let mut options = OpenOptions::new();
                options.read(true);
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    options.share_mode(1);
                }
                match options.open(&path) {
                    Ok(file) => Some(file),
                    Err(err) if err.kind() == io::ErrorKind::NotFound => None,
                    Err(err) if matches!(err.raw_os_error(), Some(32 | 33)) => {
                        return Err(busy_error(&path));
                    }
                    Err(err) => return Err(file_error(err)),
                }
            }
            (_, held) => {
                drop(held);
                guard_file(&path)?
            }
        };
        // 正常收尾沿用安装时锁住的已验句柄。只有重启、释放或回退后才从磁盘重新取证。
        let actual = if witnessed {
            Some(pending.digest.clone())
        } else {
            original.as_mut().map(hash_file).transpose()?
        };
        let installed = actual.as_deref() == Some(pending.digest.as_str());
        let base = pending.backup.as_ref().map(|b| b.digest.as_str());
        match action {
            "inspect" => {
                if installed {
                    if let Some(file) = original {
                        guards.insert(path, file);
                    }
                }
                return Ok(json!({"installed":installed,"pending":true}));
            }
            "commit" if installed => {
                // 沿用刚核验的文件句柄直到登记完成，期间其他程序无法改写候选表。
                if let Some(pending) = history.pending.take() {
                    record_pending_install(history, pending, true);
                }
                #[cfg(windows)]
                trim_backups(&self.folder, &path, history, crate::cache_cleanup::recycle)?;
            }
            "rollback" if installed || actual.as_deref() == base => {
                if installed {
                    if let Some(backup) = pending.backup.as_ref() {
                        let old = existing_backup(&self.folder, &path, backup)?;
                        let mut before =
                            verified_file(&old, Some(&backup.digest))?.ok_or(CHANGED)?;
                        before.rewind().map_err(file_error)?;
                        let mut replacement = NamedTempFile::new_in(path.parent().ok_or(CHANGED)?)
                            .map_err(file_error)?;
                        io::copy(&mut before, replacement.as_file_mut()).map_err(file_error)?;
                        replacement.as_file().sync_all().map_err(file_error)?;
                        // 与正式写表使用同一个 Windows 原子替换入口，保留原件的回退句柄。
                        let replacement = replacement.into_temp_path();
                        fs::rename(&replacement, &path).map_err(file_error)?;
                    } else {
                        // 首次同步没有旧表。保留刚生成的文件副本，同时恢复原绑定路径未创建的状态。
                        let rejected = path.with_file_name(format!(
                            ".lite-sales-recovery-{}.xlsb",
                            uuid::Uuid::new_v4()
                        ));
                        fs::rename(&path, rejected).map_err(file_error)?;
                    }
                }
                if let Some(pending) = history.pending.take() {
                    record_pending_install(history, pending, false);
                }
                #[cfg(windows)]
                trim_backups(&self.folder, &path, history, crate::cache_cleanup::recycle)?;
            }
            "commit" | "rollback" => {
                return Err("维护表在核对期间已被更改，已保留现有文件与恢复记录".into());
            }
            _ => return Err("未知的销售同步恢复操作".into()),
        }
        self.save(&bindings)?;
        Ok(json!({"installed":installed,"pending":false}))
    }
}

fn trim_backups(
    folder: &Path,
    path: &Path,
    history: &mut History,
    mut recycle: impl FnMut(&Path) -> Result<()>,
) -> Result<()> {
    // 仅登记过的 UUID 文件参与轮换；同名文件若已被用户替换也予以保留。
    let mut kept = Vec::new();
    let mut warning = None;
    for backup in &history.backups {
        let file = existing_backup(folder, path, backup)?;
        if !plain_metadata(&file)?.is_some_and(|m| m.is_file()) {
            continue;
        }
        if kept.len() < 3 {
            kept.push(backup.clone());
        } else if digest(&file)? == backup.digest {
            if let Err(error) = recycle(&file) {
                // 备份轮换失败时保留旧备份和登记，下一次可重试；已确认替换的工作簿仍可使用。
                warning = Some(format!("有旧备份无法移入回收站，文件仍保留（{error}）。"));
                kept.push(backup.clone());
            }
        }
    }
    history.backups = kept;
    history.backup_warning = warning;
    Ok(())
}

fn settle_pending(folder: &Path, path: &Path, history: &mut History) -> Result<()> {
    if let Some(pending) = history.pending.take() {
        let installed = match File::open(path) {
            Ok(mut f) => hash_file(&mut f)? == pending.digest,
            Err(e) if e.kind() == io::ErrorKind::NotFound => false,
            Err(e) => return Err(file_error(e)),
        };
        record_pending_install(history, pending, installed);
    }
    #[cfg(windows)]
    trim_backups(folder, path, history, crate::cache_cleanup::recycle)?;
    Ok(())
}

fn record_pending_install(history: &mut History, pending: Pending, installed: bool) {
    if installed {
        // 初次创建没有旧文件可备份，也保留本次同步方向与摘要供页面回看。
        history.records.insert(
            0,
            json!({"time":pending.time,"direction":pending.direction,
            "summary":pending.summary,"backup":pending.backup.as_ref().map(|b| &b.name)}),
        );
        history.records.truncate(3);
        history.last_sync = Some(pending.time);
    }
    if let Some(mut backup) = pending.backup {
        if !installed {
            backup.summary.push_str("（已备份，未确认替换）");
        }
        history.backups.insert(0, backup);
    }
}

// Excel 自动化只接收同卷临时副本，且先检查 ZIP 类型，避免 Office 打开外部连接或宏。
fn inspect_package(path: &Path, binary: bool) -> Result<()> {
    let mut archive = zip::ZipArchive::new(File::open(path).map_err(file_error)?)
        .map_err(|_| "无法识别 Excel 文件，请选择工作台生成的轻量表")?;
    let expected = if binary {
        "xl/workbook.bin"
    } else {
        "xl/workbook.xml"
    };
    if archive.index_for_name(expected).is_none() {
        return Err("工作簿格式与扩展名不匹配".into());
    }
    for i in 0..archive.len() {
        let part = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = part.name().to_ascii_lowercase();
        if [
            "vbaproject",
            "/macrosheets/",
            "/intlmacrosheets/",
            "/externallinks/",
            "/connections.",
            "/querytables/",
            "/embeddings/",
            "/activex/",
        ]
        .iter()
        .any(|key| name.contains(key))
        {
            return Err("轻量维护表不能包含宏、嵌入对象或外部数据连接".into());
        }
        if name.ends_with(".rels") {
            // 同时限制声明长度和实际解压量，避免损坏的 ZIP 头绕过上限。
            const LIMIT: u64 = xlsb_reader::REL_LIMIT;
            let too_big = "轻量维护表关系文件超过 16 MiB，请检查后重试";
            if part.size() > LIMIT {
                return Err(too_big.into());
            }
            let mut xml = String::new();
            part.take(LIMIT + 1)
                .read_to_string(&mut xml)
                .map_err(file_error)?;
            if xml.len() as u64 > LIMIT {
                return Err(too_big.into());
            }
            // 全部关系文件都用原生读取器的无 DTD 解析器，逐个校验外部关系。
            xlsb_reader::sheet_targets(xml.as_bytes())?;
        }
    }
    Ok(())
}

// 旧 Excel COM 脚本仅用于独立对账测试。
#[cfg(all(test, windows))]
fn shell_command(shell: &str) -> Command {
    let mut cmd = Command::new(shell);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
    ]);
    cmd
}
#[cfg(all(test, windows))]
fn excel(stage: &Path, mode: &str, shop: &str, source: &Path, output: &Path) -> Result<Value> {
    let script = stage.join("excel.ps1");
    // UTF-8 BOM 保证 Windows 自带 PowerShell 5.1 正确读取中文列名。
    fs::write(
        &script,
        ["\u{feff}", EXCEL_SCRIPT.trim_start_matches('\u{feff}')].concat(),
    )
    .map_err(file_error)?;
    let run = |shell: &str| -> io::Result<Output> {
        shell_command(shell)
            .arg("-File")
            .arg(&script)
            .args(["-Mode", mode, "-Shop", shop, "-Source"])
            .arg(source)
            .arg("-Destination")
            .arg(output)
            .output()
    };
    let result = match run("pwsh.exe") {
        Err(e) if e.kind() == io::ErrorKind::NotFound => run("powershell.exe"),
        other => other,
    }
    .map_err(|e| format!("无法启动本机 PowerShell：{e}"))?;
    if !result.status.success() {
        return Err(format!(
            "Excel 处理失败：{}",
            String::from_utf8_lossy(&result.stderr).trim()
        ));
    }
    serde_json::from_slice(&result.stdout).map_err(|e| format!("Excel 未返回完整结果：{e}"))
}

fn convert_legacy_rows(result: &mut Value, shop: &str) -> Result<()> {
    if result["schema"] != "lite-maintenance-v1" {
        return Ok(());
    }
    let error = "旧版轻量表的部署、基线或配置行不完整，请恢复原表";
    if result["deployment"]
        .as_str()
        .is_none_or(|s| s.trim().is_empty())
    {
        return Err(error.into());
    }
    let rows = result["rows"].as_array().ok_or(error)?;
    let mut raw = rows
        .iter()
        .map(|r| r["baseline"].as_str().ok_or(error))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    // UTF-8 字典序与 Python 按 Unicode 码点排序相同，serde 的紧凑序列化保留中文。
    raw.sort_unstable();
    let digest = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&raw).map_err(|_| error)?)
    );
    if result["baselineDigest"] != digest {
        return Err(error.into());
    }
    for row in result["rows"].as_array_mut().ok_or(error)? {
        let old: Value =
            serde_json::from_str(row["baseline"].as_str().ok_or(error)?).map_err(|_| error)?;
        if ["key", "link", "version"]
            .iter()
            .any(|k| old[k].as_str().is_none_or(str::is_empty) || old[k] != row[k])
            || old["version"]
                .as_str()
                .and_then(|v| v.parse::<i64>().ok())
                .is_none_or(|v| v < 1)
            || old["fields"].as_object().is_none_or(|f| f.len() != 3)
        {
            return Err(error.into());
        }
        let mut fields = json!({});
        for (from, to) in [
            ("price", "price"),
            ("fee_rate", "overviewFeeRate"),
            ("installment", "installment"),
        ] {
            let value = old["fields"].get(from).ok_or(error)?;
            fields[to] = if value.is_null() {
                Value::Null
            } else {
                let number = value
                    .as_str()
                    .and_then(|s| s.parse::<f64>().ok())
                    .filter(|n| n.is_finite())
                    .ok_or(error)?;
                json!(number)
            };
        }
        row["baseline"] = json!(json!({"shopId":shop,"key":old["key"],"link":old["link"],"version":old["version"],"fields":fields}).to_string());
    }
    Ok(())
}

impl Runtime {
    fn require_read_proof(&self, shop: &str, path: &Path, expected: &str) -> Result<()> {
        let proofs = self.read_proofs.lock().map_err(|_| "同步状态锁异常")?;
        if proofs
            .get(&(shop.to_owned(), path.to_owned()))
            .map(String::as_str)
            != Some(expected)
        {
            return Err("请先读取并核验现有轻量表，再执行覆盖".into());
        }
        Ok(())
    }

    #[cfg(test)]
    fn verify(&self, shop: &str, path: &Path, expected: &str) -> Result<()> {
        self.verify_wait(shop, path, expected, None).map(|_| ())
    }

    fn verify_wait(&self, shop: &str, path: &Path, expected: &str, budget: Option<u64>) -> Result<u64> {
        let mut wait = Duration::from_millis(budget.unwrap_or(LOCK_WAIT_MS).min(LOCK_WAIT_MS));
        // 在同一次核验中固定路径和绑定；指纹须来自本进程已验证的完整工作簿。
        let _book_lock = PathLock::acquire(path)?;
        let _state_lock = PathLock::acquire(&self.state_path())?;
        let changed = |err: String| {
            if err == CHANGED {
                "绑定路径或表格已变化，请重新读取调价".into()
            } else {
                err
            }
        };
        self.bound(shop, path).map_err(changed)?;
        verified_open(path, Some(expected), &mut wait).map_err(changed)?;
        self.require_read_proof(shop, path, expected)?;
        Ok(wait.as_millis() as u64)
    }

    fn read(
        &self,
        shop: &str,
        expected_path: &Path,
        draft_keys: Option<Vec<String>>,
    ) -> Result<Value> {
        let path = self.bound(shop, expected_path)?;
        let _lock = PathLock::acquire(&path)?;
        let stage = TempDir::new().map_err(file_error)?;
        let source = stage.path().join("source.xlsb");
        let mut wait = Duration::from_millis(LOCK_WAIT_MS);
        let fingerprint = {
            let mut original = guarded_open(&path, &mut wait)?.ok_or("找不到绑定表格，请先同步配置到表")?;
            let mut copy = File::create(&source).map_err(file_error)?;
            io::copy(&mut original, &mut copy).map_err(file_error)?;
            hash_file(&mut original)?
        };
        inspect_package(&source, true)?;
        #[cfg(feature = "review-host")]
        let started = std::time::Instant::now();
        let mut result =
            xlsb_reader::read_with_drafts(&source, shop, draft_keys.unwrap_or_default())?;
        #[cfg(feature = "review-host")]
        {
            result["nativeReadMs"] = json!(started.elapsed().as_secs_f64() * 1000.0);
        }
        convert_legacy_rows(&mut result, shop)?;
        verified_open(&path, Some(&fingerprint), &mut wait)?;
        result["lockWaitMs"] = json!(wait.as_millis() as u64);
        self.bound(shop, &path)?;
        self.read_proofs
            .lock()
            .map_err(|_| "同步状态锁异常")?
            .insert(
                (shop.into(), path.clone()),
                if result["structureError"].is_string() {
                    format!("repair:{fingerprint}")
                } else {
                    fingerprint.clone()
                },
            );
        result["path"] = json!(path);
        result["fingerprint"] = json!(fingerprint);
        Ok(result)
    }

    #[cfg(test)]
    fn publish(
        &self,
        shop: &str,
        expected_path: &Path,
        expected: Option<&str>,
        bytes: &[u8],
        plan_gzip_base64: Option<&str>,
        force_rebuild: bool,
        direction: &str,
        summary: &str,
    ) -> Result<Value> {
        self.publish_with_sales(
            shop,
            expected_path,
            expected,
            bytes,
            plan_gzip_base64,
            force_rebuild,
            direction,
            summary,
            None,
            None,
        )
    }

    fn publish_with_sales(
        &self,
        shop: &str,
        expected_path: &Path,
        expected: Option<&str>,
        bytes: &[u8],
        plan_gzip_base64: Option<&str>,
        force_rebuild: bool,
        direction: &str,
        summary: &str,
        sales: Option<&SalesCheck>,
        lock_wait_ms: Option<u64>,
    ) -> Result<Value> {
        let mut wait = Duration::from_millis(lock_wait_ms.unwrap_or(LOCK_WAIT_MS).min(LOCK_WAIT_MS));
        let path = self.bound(shop, expected_path)?;
        let _book_lock = PathLock::acquire(&path)?;
        if self
            .load()?
            .histories
            .get(&path)
            .and_then(|history| history.pending.as_ref())
            .is_some_and(|pending| pending.sales_operation.is_some())
        {
            return Err("维护表有一笔销售同步待核对，请从待同步清单恢复后再写表".into());
        }
        let mut source = verified_open(&path, expected, &mut wait)?;
        if let Some(expected) = expected {
            if force_rebuild {
                self.require_read_proof(shop, &path, expected)
                    .or_else(|_| {
                        self.require_read_proof(shop, &path, &format!("repair:{expected}"))
                    })?;
            } else {
                self.require_read_proof(shop, &path, expected)?;
            }
        }
        let exe = std::env::current_exe().map_err(|e| format!("无法定位工作台程序：{e}"))?;
        let stage = workbook_stage(&exe)?;
        let xlsx = stage.path().join("source.xlsx");
        let xlsb = stage.path().join("result.xlsb");
        // 仅打开程序旁的临时副本。原件在 Excel 重算后再次独占核对，避免覆盖同期保存。
        let mut previous = None;
        let base = stage.path().join("base.xlsb");
        if let Some(file) = source.as_mut() {
            file.rewind().map_err(file_error)?;
            io::copy(file, &mut File::create(&base).map_err(file_error)?).map_err(file_error)?;
            inspect_package(&base, true)?;
            previous = Some(if force_rebuild {
                xlsb_reader::read_for_sync(&base, shop)?
            } else {
                xlsb_reader::read(&base, shop)?
            });
        }
        drop(source);
        let mut timings = if let Some(encoded) = plan_gzip_base64 {
            let plan = plan::decode_plan_gzip_base64(encoded)?;
            let old = previous.as_ref().ok_or(CHANGED)?;
            if force_rebuild
                || !bytes.is_empty()
                || old["schema"] == "lite-maintenance-v1"
                || plan.shop_id != shop
                || old["deployment"] != plan.deployment
                || plan.summary != summary
                || plan.direction != direction
            {
                return Err("维护表计划与原表店铺、部署或同步任务不符".into());
            }
            excel_writer::publish_inplace(&base, &xlsb, &plan)?
        } else {
            if !force_rebuild
                && previous.as_ref().is_some_and(|old| {
                    old["schema"] != "lite-maintenance-v1"
                        || old["extraSheets"].as_array().is_some_and(|v| !v.is_empty())
                })
            {
                return Err("请原地更新，或明确确认备份旧表并重建干净表".into());
            }
            fs::write(&xlsx, bytes).map_err(file_error)?;
            inspect_package(&xlsx, false)?;
            excel_writer::publish(&xlsx, &xlsb, shop)?
        };
        // 在私有目录固定成品，解析期间不允许写入或换名。
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1);
        }
        let mut sealed = options.open(&xlsb).map_err(file_error)?;
        inspect_package(&xlsb, true)?;
        let saved = xlsb_reader::read(&xlsb, shop)?;
        if let Some(sales) = sales {
            sales.verify(&saved)?;
        }
        if previous.is_some_and(|old| old["deployment"] != saved["deployment"]) {
            return Err("维护表部署标识不匹配".into());
        }
        let new_digest = hash_file(&mut sealed)?;
        let replacement = stage_verified_result(&xlsb, &path, &new_digest)?;
        let candidate = protect_candidate(&replacement, &new_digest, &mut wait)?;
        {
            let _state_lock = PathLock::acquire(&self.state_path())?;
            self.bound(shop, &path)?;
            let mut bindings = self.load()?;
            let history = bindings.histories.entry(path.clone()).or_default();
            settle_pending(&self.folder, &path, history)?;
            let mut original = verified_open(&path, expected, &mut wait)?;
            let time = Local::now().to_rfc3339();
            let mut backup_file = None;
            let backup = if let Some(original) = original.as_mut() {
                let dir = checked_backup_dir(&self.folder, true)?;
                let name = format!(
                    "{}.lite-{}.xlsb",
                    path.file_stem().unwrap().to_string_lossy(),
                    uuid::Uuid::new_v4()
                );
                let record = Backup {
                    name,
                    time: time.clone(),
                    direction: direction.into(),
                    summary: summary.into(),
                    digest: expected.unwrap().into(),
                };
                // 先将内容复制到 data 备份目录的临时文件，再在该目录内原子落盘。
                let mut copy = NamedTempFile::new_in(dir).map_err(file_error)?;
                original.rewind().map_err(file_error)?;
                io::copy(original, &mut copy).map_err(file_error)?;
                copy.as_file().sync_all().map_err(file_error)?;
                backup_file = Some((copy, backup_path(&self.folder, &path, &record)?));
                Some(record)
            } else {
                None
            };
            history.pending = Some(Pending {
                digest: new_digest.clone(),
                time,
                direction: direction.into(),
                summary: summary.into(),
                backup,
                sales_operation: sales.map(|sales| sales.operation_id.clone()),
                sales_scope: sales.and_then(|sales| sales.scope.clone()),
            });
            self.save(&bindings)?;
            if let Some((copy, file)) = backup_file {
                copy.persist_noclobber(file)
                    .map_err(|e| file_error(e.error))?;
            }
            // 同一文件句柄贯穿指纹复核、原子替换和销售回执，避免同步盘抢先打开目标。
            let history = bindings.histories.get_mut(&path).unwrap();
            install_candidate(&replacement, &candidate, &path, original.as_ref(), &mut wait)?;
            drop(original);
            if sales.is_some() {
                self.sales_guards.lock().map_err(|_| "销售同步文件锁异常")?
                    .insert(path.clone(), candidate);
            } else {
                if let Some(pending) = history.pending.take() {
                    record_pending_install(history, pending, true);
                }
                #[cfg(windows)]
                trim_backups(&self.folder, &path, history, crate::cache_cleanup::recycle)?;
            }
            self.save(&bindings)?;
        }
        let mut status = self.status(shop)?;
        // 写回预览与销售复核只使用已安装文件的同源解析结果，避免重开绑定路径。
        self.read_proofs.lock().map_err(|_| "同步状态锁异常")?
            .insert((shop.into(), path.clone()), new_digest.clone());
        if sales.is_some() || direction == "表格 → 工作台" {
            let mut verified = saved;
            verified["path"] = json!(path);
            verified["fingerprint"] = json!(new_digest);
            status["verifiedSheet"] = verified;
        }
        status["fingerprint"] = json!(new_digest);
        if !timings["syncReport"].is_null() {
            status["syncReport"] = timings["syncReport"].take();
        }
        #[cfg(all(feature = "review-host", windows))]
        {
            // 验收宿主单独报告 Excel 阶段耗时，便于定位转换开销。
            let mut status = status;
            status["excelTimings"] = timings;
            return Ok(status);
        }
        #[cfg(not(all(feature = "review-host", windows)))]
        Ok(status)
    }
    fn allowed_open(&self, shop: &str, target: &str) -> Result<PathBuf> {
        if target == "backupDir" {
            shop_name(shop)?;
            return checked_backup_dir(&self.folder, true);
        }
        let status = self.status(shop)?;
        let bound = PathBuf::from(status["path"].as_str().ok_or("请先绑定表格路径")?);
        self.bound(shop, &bound)?;
        let path = match target {
            "file" if bound.is_file() => bound,
            _ => {
                let rows = status["backups"].as_array().ok_or("无法读取备份记录")?;
                let record = rows
                    .iter()
                    .find(|r| r["path"].as_str() == Some(target))
                    .ok_or("只能打开当前绑定表格、最近三份备份或备份目录")?;
                PathBuf::from(record["path"].as_str().unwrap())
            }
        };
        plain_metadata(&path)?.ok_or("文件已移动或删除")?;
        Ok(path)
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lite_maintenance_status(state: State<'_, Runtime>, shop: String) -> Result<Value> {
    let runtime = state.inner().clone();
    blocking(move || runtime.status(&shop)).await
}
#[tauri::command]
pub async fn lite_maintenance_pick_file(
    state: State<'_, Runtime>,
    cloud: State<'_, Arc<CloudRuntime>>,
    shop: String,
) -> Result<Value> {
    require_lite_maintenance_operator(cloud.inner().clone(), &shop).await?;
    let runtime = state.inner().clone();
    blocking(move || {
        let name = shop_name(&shop)?;
        let old = runtime.load()?.shops.remove(&shop);
        let mut dialog = rfd::FileDialog::new()
            .set_title("选择已有轻量维护表或新建路径")
            .add_filter("Excel 二进制工作簿", &["xlsb"])
            .set_file_name(format!("{name}--轻量维护表.xlsb"));
        if let Some(path) = old {
            if let Some(parent) = path.parent() {
                dialog = dialog.set_directory(parent);
            }
            if let Some(name) = path.file_name() {
                dialog = dialog.set_file_name(name.to_string_lossy());
            }
        }
        if let Some(path) = dialog.save_file() {
            runtime.bind(&shop, &path)?;
        }
        runtime.status(&shop)
    })
    .await
}
#[tauri::command]
pub async fn lite_maintenance_read(
    draft_keys: Option<Vec<String>>,
    state: State<'_, Runtime>,
    shop: String,
    expected_path: PathBuf,
) -> Result<Value> {
    let runtime = state.inner().clone();
    blocking(move || runtime.read(&shop, &expected_path, draft_keys)).await
}
#[tauri::command]
pub async fn lite_maintenance_verify(
    state: State<'_, Runtime>,
    shop: String,
    expected_path: PathBuf,
    expected_fingerprint: String,
    lock_wait_ms: Option<u64>,
) -> Result<u64> {
    let runtime = state.inner().clone();
    blocking(move || {
        runtime.verify_wait(&shop, &expected_path, &expected_fingerprint, lock_wait_ms)
    })
    .await
}

#[tauri::command]
pub async fn lite_maintenance_publish(
    state: State<'_, Runtime>,
    cloud: State<'_, Arc<CloudRuntime>>,
    shop: String,
    expected_path: PathBuf,
    expected_fingerprint: Option<String>,
    bytes: Option<Vec<u8>>,
    bytes_base64: Option<String>,
    plan_gzip_base64: Option<String>,
    force_rebuild: Option<bool>,
    direction: String,
    summary: String,
    mut sales_check: Option<SalesCheck>,
    lock_wait_ms: Option<u64>,
) -> Result<Value> {
    let cloud = cloud.inner().clone();
    let scope = if sales_check.is_some() {
        Some(require_lite_sales_operator(cloud.clone(), &shop).await?)
    } else {
        require_lite_maintenance_operator(cloud.clone(), &shop).await?;
        None
    };
    if let Some(check) = sales_check.as_mut() {
        uuid::Uuid::parse_str(&check.operation_id).map_err(|_| "销售同步操作号无效")?;
        check.scope = scope.clone();
    }
    let runtime = state.inner().clone();
    blocking(move || {
        // 大工作簿通过 Base64 传输，避免 JS 数字数组及其 JSON 带来的内存峰值。
        let bytes = match (bytes, bytes_base64) {
            (Some(data), None) => data,
            (None, Some(encoded)) => STANDARD.decode(encoded).map_err(|_| "工作簿字节编码无效")?,
            (None, None) if plan_gzip_base64.is_some() => vec![],
            _ => return Err("请提供一份完整工作簿".into()),
        };
        let publish = || runtime.publish_with_sales(
            &shop,
            &expected_path,
            expected_fingerprint.as_deref(),
            &bytes,
            plan_gzip_base64.as_deref(),
            force_rebuild.unwrap_or(false),
            &direction,
            &summary,
            sales_check.as_ref(),
            lock_wait_ms,
        );
        if let (Some(scope), Some(check)) = (scope.as_ref(), sales_check.as_ref()) {
            cloud.with_nas_sales_scope(scope, || {
                cloud.verify_nas_sales_outcome(scope, &shop, &check.operation_id, "publish", false)?;
                publish()
            })
        } else {
            publish()
        }
    })
    .await
}
#[tauri::command]
pub async fn lite_maintenance_sales_settle(
    state: State<'_, Runtime>,
    cloud: State<'_, Arc<CloudRuntime>>,
    shop: String,
    operation_id: String,
    action: String,
    expected_actor: Option<(String, String)>,
) -> Result<Value> {
    let cloud = cloud.inner().clone();
    let scope = if action == "inspect" {
        Some(require_lite_sales_operator(cloud.clone(), &shop).await?)
    } else {
        cloud.nas_sales_scope()
    };
    let runtime = state.inner().clone();
    blocking(move || {
        if action == "release" {
            return runtime.sales_settle(&shop, &operation_id, &action, |_| Ok(()));
        }
        // 启动恢复页只可沿用刚核对的账号。切换账号后旧页面不能再结清文件。
        if expected_actor.as_ref().is_some_and(|actor| scope.as_ref().map(|scope| &scope.1) != Some(actor)) {
            return Err("当前账号已切换，请使用原账号核对销售操作".into());
        }
        let scope = scope.as_ref().ok_or("请使用原账号连接原 NAS 服务")?;
        cloud.with_nas_sales_scope(scope, || {
            runtime.sales_settle(&shop, &operation_id, &action, |original| {
                if original.is_some_and(|expected| expected != scope) {
                    return Err("请使用原账号连接原 NAS 服务，核对同店铺的销售操作".into());
                }
                cloud.verify_nas_sales_outcome(scope, &shop, &operation_id, &action, original.is_none())
            })
        })
    }).await
}
#[tauri::command]
pub async fn lite_maintenance_open(
    app: tauri::AppHandle,
    state: State<'_, Runtime>,
    shop: String,
    target: String,
) -> Result<()> {
    let runtime = state.inner().clone();
    blocking(move || {
        // 从计算白名单到启动关联程序之间，其他工作台进程不能换绑或轮换备份。
        let _state_lock = PathLock::acquire(&runtime.state_path())?;
        let path = runtime.allowed_open(&shop, &target)?;
        app.opener()
            .open_path(path.to_string_lossy().into_owned(), None::<String>)
            .map_err(|e| e.to_string())
    })
    .await
}

#[cfg(all(test, windows))]
mod tests;
