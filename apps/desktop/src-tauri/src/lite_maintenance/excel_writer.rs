//! 仅在独立 STA 内控制新建的 Excel 实例，把通过包检查的临时 XLSX 重算为 XLSB。
use super::{Result, plan::*};
#[path = "com_array.rs"]
mod com_array;
#[path = "inplace.rs"]
mod inplace;
#[path = "main_sheet_inplace.rs"]
mod main_sheet_inplace;
#[path = "reference_guard.rs"]
mod reference_guard;
#[path = "sheet_filter.rs"]
mod sheet_filter;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    sync::Arc,
    time::Instant,
};
use windows::{
    Win32::{
        Foundation::HWND,
        System::{
            Com::{
                CLSCTX_LOCAL_SERVER, CLSIDFromProgID, COINIT_APARTMENTTHREADED, CoCreateInstance,
                CoInitializeEx, CoUninitialize, DISPATCH_FLAGS, DISPATCH_METHOD,
                DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS, IDispatch,
            },
            Ole::{
                DISPID_PROPERTYPUT, SafeArrayGetDim, SafeArrayGetElement, SafeArrayGetLBound,
                SafeArrayGetUBound,
            },
            Variant::{VARIANT, VT_ARRAY, VT_BSTR, VT_VARIANT},
        },
        UI::WindowsAndMessaging::GetWindowThreadProcessId,
    },
    core::{BSTR, GUID, PCWSTR, w},
};
use windows_sys::Win32::{
    Foundation::{ERROR_NO_MORE_FILES, GetLastError, INVALID_HANDLE_VALUE, WAIT_TIMEOUT},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
            TerminateProcess, WaitForSingleObject,
        },
    },
};

struct Apartment;
impl Apartment {
    fn new() -> Result<Self> {
        // 本模块的所有接口都在同一个专用线程创建、使用和释放。
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok() }
            .map_err(|e| format!("初始化 Excel COM 失败：{e}"))?;
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

struct Object(IDispatch);
impl Object {
    fn invoke(&self, name: &str, flags: DISPATCH_FLAGS, args: &mut [VARIANT]) -> Result<VARIANT> {
        let member: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let mut id = 0;
        let mut prop_id = DISPID_PROPERTYPUT;
        // IDispatch 参数由右向左排列，属性写入必须提供 DISPID_PROPERTYPUT 命名参数。
        args.reverse();
        let mut params = DISPPARAMS {
            rgvarg: args.as_mut_ptr(),
            cArgs: args.len() as u32,
            ..Default::default()
        };
        if flags == DISPATCH_PROPERTYPUT {
            params.rgdispidNamedArgs = &mut prop_id;
            params.cNamedArgs = 1;
        }
        let mut output = VARIANT::default();
        let result = unsafe {
            self.0
                .GetIDsOfNames(&GUID::zeroed(), &PCWSTR(member.as_ptr()), 1, 0x409, &mut id)
                .and_then(|()| {
                    self.0.Invoke(
                        id,
                        &GUID::zeroed(),
                        0x409,
                        flags,
                        &params,
                        Some(&mut output),
                        None,
                        None,
                    )
                })
        };
        result.map_err(|e| format!("Excel {name} 失败：{e}"))?;
        Ok(output)
    }
    fn object(&self, name: &str, flags: DISPATCH_FLAGS, args: &mut [VARIANT]) -> Result<Self> {
        let value = self.invoke(name, flags, args)?;
        IDispatch::try_from(&value)
            .map(Self)
            .map_err(|_| format!("Excel 未返回 {name} 对象"))
    }
    fn get(&self, name: &str) -> Result<VARIANT> {
        self.invoke(name, DISPATCH_PROPERTYGET, &mut [])
    }
    fn set(&self, name: &str, value: VARIANT) -> Result<()> {
        self.invoke(name, DISPATCH_PROPERTYPUT, &mut [value])
            .map(drop)
    }
}

fn process_snapshot() -> Result<HashSet<u32>> {
    // 记录所有已存在的 PID。快照出错时拒绝接管任何 Excel。
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error().to_string());
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut row: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    row.dwSize = std::mem::size_of_val(&row) as u32;
    let mut ids = HashSet::new();
    if unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut row) } == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    loop {
        ids.insert(row.th32ProcessID);
        if unsafe { Process32NextW(snapshot.as_raw_handle(), &mut row) } == 0 {
            if unsafe { GetLastError() } != ERROR_NO_MORE_FILES {
                return Err(io::Error::last_os_error().to_string());
            }
            return Ok(ids);
        }
    }
}

// 先取得已核实实例的原始进程句柄。作业对象关闭时只清理该实例，不继承到子进程。
struct ProcessGuard {
    process: OwnedHandle,
    job: Option<OwnedHandle>,
}
impl ProcessGuard {
    fn new(pid: u32) -> Result<Self> {
        use windows_sys::Win32::System::JobObjects::*;
        unsafe {
            let access = PROCESS_SYNCHRONIZE | PROCESS_TERMINATE;
            let mut raw = OpenProcess(access | PROCESS_SET_QUOTA, 0, pid);
            if raw.is_null() {
                raw = OpenProcess(access, 0, pid);
            }
            if raw.is_null() {
                return Err("无法核验新建 Excel 的进程句柄".into());
            }
            let process = OwnedHandle::from_raw_handle(raw);
            let raw_job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            let job = if raw_job.is_null() {
                None
            } else {
                let handle = OwnedHandle::from_raw_handle(raw_job);
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags =
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
                (SetInformationJobObject(
                    raw_job,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&limits) as u32,
                ) != 0
                    && AssignProcessToJobObject(raw_job, raw) != 0)
                    .then_some(handle)
            };
            Ok(Self { process, job })
        }
    }
    fn wait_for_exit(&self) {
        let handle = self.process.as_raw_handle();
        unsafe {
            if WaitForSingleObject(handle, 8000) == WAIT_TIMEOUT && TerminateProcess(handle, 1) != 0
            {
                WaitForSingleObject(handle, 3000);
            }
        }
    }
}

struct Excel {
    app: Option<Object>,
    pid: u32,
    process: Arc<ProcessGuard>,
}
impl Excel {
    fn start() -> Result<Self> {
        let before = process_snapshot()?;
        let clsid = unsafe { CLSIDFromProgID(w!("Excel.Application")) }
            .map_err(|e| format!("未找到本机 Microsoft Excel：{e}"))?;
        let app = Object(
            unsafe { CoCreateInstance(&clsid, None, CLSCTX_LOCAL_SERVER) }
                .map_err(|e| format!("启动 Microsoft Excel 失败：{e}"))?,
        );
        let handle = i32::try_from(&app.get("Hwnd")?).map_err(|_| "Excel 窗口标识无效")?;
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(HWND(handle as isize as _), Some(&mut pid)) };
        if pid == 0
            || before.contains(&pid)
            || bool::try_from(&app.get("UserControl")?).unwrap_or(true)
        {
            return Err("未取得独立 Excel 实例，请稍后重试。".into());
        }
        // 固定到原进程对象。即使 PID 随后被复用，清理也不会作用到其他实例。
        let process = ProcessGuard::new(pid)?;
        Ok(Self {
            app: Some(app),
            pid,
            process: Arc::new(process),
        })
    }
    fn app(&self) -> &Object {
        self.app.as_ref().expect("Excel 尚未关闭")
    }
    fn close(&mut self) -> Result<()> {
        let Some(app) = self.app.take() else {
            return Ok(());
        };
        let quit = app.invoke("Quit", DISPATCH_METHOD, &mut []).map(drop);
        drop(app);
        // 文件已关、Quit 已返回、COM 已释放后，只剩 OS 回收。若宿主退出，内核随最后一个
        // 作业句柄关闭清理 Excel。无法获得作业保护时，在此线程确认退出再返回。
        if quit.is_ok() && self.process.job.is_some() {
            let owned = self.process.clone();
            if std::thread::Builder::new()
                .name("lite-excel-exit".into())
                .spawn(move || owned.wait_for_exit())
                .is_ok()
            {
                return Ok(());
            }
        }
        self.process.wait_for_exit();
        quit
    }
}
impl Drop for Excel {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn string_value(value: &VARIANT) -> Option<String> {
    if value.vt() != VT_BSTR {
        return None;
    }
    // 已校验标记，BSTR 由 value 持有并随其释放。
    Some(unsafe { value.Anonymous.Anonymous.Anonymous.bstrVal.to_string() })
}

fn check_workbook(book: &Object, shop: &str) -> Result<()> {
    let sheets = book.object("Worksheets", DISPATCH_PROPERTYGET, &mut [])?;
    let sheet_name = if shop == "jonsbo" {
        "抖音 综合表"
    } else {
        "综合表"
    };
    sheets.object("Item", DISPATCH_PROPERTYGET, &mut [sheet_name.into()])?;
    let settings = sheets.object("Item", DISPATCH_PROPERTYGET, &mut ["店铺参数".into()])?;
    let used = settings.object("UsedRange", DISPATCH_PROPERTYGET, &mut [])?;
    let data = used.get("Value2")?;
    let error = "轻量维护表与当前店铺或同步格式不匹配";
    if data.vt().0 != (VT_ARRAY.0 | VT_VARIANT.0) {
        return Err(error.into());
    }
    // 一次跨进程读取设置矩阵。读取时 data 持有 SAFEARRAY，逐格复制的 VARIANT 自动释放。
    let array = unsafe { data.Anonymous.Anonymous.Anonymous.parray };
    if array.is_null() || unsafe { SafeArrayGetDim(array) } != 2 {
        return Err(error.into());
    }
    let bounds = |dim| unsafe {
        Ok::<_, windows::core::Error>((
            SafeArrayGetLBound(array, dim)?,
            SafeArrayGetUBound(array, dim)?,
        ))
    };
    let (first, last) = bounds(1).map_err(|_| error)?;
    let (col, last_col) = bounds(2).map_err(|_| error)?;
    if last_col <= col {
        return Err(error.into());
    }
    let cell = |row, col| {
        let mut value = VARIANT::default();
        unsafe {
            SafeArrayGetElement(
                array,
                [row, col].as_ptr(),
                (&mut value as *mut VARIANT).cast(),
            )
        }
        .map_err(|_| error)?;
        Ok::<_, &str>(string_value(&value))
    };
    let mut format_ok = false;
    let mut shop_ok = false;
    let mut deployment_ok = false;
    for row in first..=last {
        match cell(row, col)?.as_deref() {
            Some("店铺标识 (shopId)") => shop_ok = cell(row, col + 1)?.as_deref() == Some(shop),
            Some("同步格式") => {
                format_ok = matches!(
                    cell(row, col + 1)?.as_deref(),
                    Some("workbench-lite-maintenance-v2" | "workbench-lite-maintenance-v3")
                )
            }
            Some("部署标识") => {
                deployment_ok = cell(row, col + 1)?.is_some_and(|v| !v.trim().is_empty())
            }
            _ => {}
        }
    }
    if !shop_ok || !format_ok || !deployment_ok {
        return Err(error.into());
    }
    Ok(())
}

fn excel_path(path: &Path) -> VARIANT {
    BSTR::from_wide(&path.as_os_str().encode_wide().collect::<Vec<_>>()).into()
}

fn publish_sta(
    source: &Path,
    destination: &Path,
    shop: &str,
    plan: Option<&LiteWorkbookPlan>,
) -> Result<Value> {
    let start = Instant::now();
    // Excel 打开副本前记录原始预设，避免独占锁和插行改变空白区。
    let presets = plan
        .map(|p| super::xlsb_reader::aux_formats(source, p))
        .transpose()?
        .unwrap_or_default();
    let _apartment = Apartment::new()?;
    let mut excel = Excel::start()?;
    let app = excel.app();
    for property in [
        "Visible",
        "ScreenUpdating",
        "DisplayAlerts",
        "AskToUpdateLinks",
        "EnableEvents",
    ] {
        app.set(property, false.into())?;
    }
    app.set("AutomationSecurity", 3.into())?;
    let books = app.object("Workbooks", DISPATCH_PROPERTYGET, &mut [])?;
    let opened = Instant::now();
    let book = books.object(
        "Open",
        DISPATCH_METHOD,
        &mut [excel_path(source), 0.into(), plan.is_none().into()],
    )?;
    let validated = Instant::now();
    let mut report = Value::Null;
    let result = (|| {
        check_workbook(&book, shop)?;
        let mut references = None;
        if let Some(plan) = plan {
            // 必须在激活主表及修改行列前，读取用户保存的工作簿视图。
            let cursor = inplace::SheetCursor::capture(app);
            app.set("Calculation", (-4135).into())?;
            let (receipt, guard, selection_limits) = inplace::update(&book, plan, &presets)?;
            report = json!(receipt);
            references = Some((guard, plan, cursor, selection_limits));
        }
        let calculated = Instant::now();
        app.set("Calculation", (-4105).into())?;
        app.invoke("CalculateFullRebuild", DISPATCH_METHOD, &mut [])?;
        // 重算才会显露 INDIRECT 等动态断链。任何异常都在保存和替换原表之前返回。
        if let Some((guard, plan, cursor, selection_limits)) = references {
            // 手动计算期间写入的公式没有最终结果，重算后重新应用当前筛选条件。
            let pages = book.prop("Worksheets")?;
            for name in std::iter::once(&plan.main_sheet.name).chain(plan.aux().map(|s| &s.name)) {
                let page = pages.item(name.as_str().into())?;
                if bool::try_from(&page.get("FilterMode")?).unwrap_or(false)
                    && bool::try_from(&page.get("AutoFilterMode")?).unwrap_or(false)
                {
                    page.prop("AutoFilter")?.method("ApplyFilter")?;
                }
            }
            guard.verify(&book, plan)?;
            // 全部工作表刷新、重算及筛选恢复后再切回原页，避免后续操作覆盖选区。
            if let Some(cursor) = cursor {
                cursor.restore(&plan.main_sheet.name, selection_limits);
            }
        }
        let saved = Instant::now();
        book.invoke(
            "SaveAs",
            DISPATCH_METHOD,
            &mut [excel_path(destination), 50.into()],
        )?;
        Ok::<_, String>((calculated, saved, Instant::now()))
    })();
    // 任一阶段出错都先放弃临时工作簿的修改，释放子对象后才退出本次实例。
    let closed = book.invoke("Close", DISPATCH_METHOD, &mut [false.into()]);
    drop(book);
    drop(books);
    let pid = excel.pid;
    let quit = excel.close();
    let (calculated, saved, finished) = result?;
    closed?;
    quit?;
    Ok(
        json!({"syncReport":report,"excelPid":pid,"startupMs":(opened-start).as_millis(),"openMs":(validated-opened).as_millis(),
        "validationMs":(calculated-validated).as_millis(),"calculateMs":(saved-calculated).as_millis(),
        "saveAsMs":(finished-saved).as_millis(),"cleanupMs":finished.elapsed().as_millis()}),
    )
}

pub(super) fn publish(source: &Path, destination: &Path, shop: &str) -> Result<Value> {
    std::thread::scope(|scope| {
        scope
            .spawn(|| publish_sta(source, destination, shop, None))
            .join()
    })
    .map_err(|_| "Excel 自动化线程异常退出".to_owned())?
}

pub(super) fn publish_inplace(
    source: &Path,
    destination: &Path,
    plan: &LiteWorkbookPlan,
) -> Result<Value> {
    std::thread::scope(|scope| {
        scope
            .spawn(|| publish_sta(source, destination, &plan.shop_id, Some(plan)))
            .join()
    })
    .map_err(|_| "Excel 自动化线程异常退出".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "需要本机 Excel 和 Node，使用独立的合成工作簿"]
    fn native_publish_keeps_existing_excel_and_closes_its_own_instance() {
        let root = tempfile::tempdir().unwrap();
        let xlsx = super::super::tests::fixture(root.path());
        let source_before = std::fs::read(&xlsx).unwrap();
        let _apartment = Apartment::new().unwrap();
        let sentinel = Excel::start().unwrap();
        let books = sentinel
            .app()
            .object("Workbooks", DISPATCH_PROPERTYGET, &mut [])
            .unwrap();
        let sentinel_book = books.object("Add", DISPATCH_METHOD, &mut []).unwrap();

        // 失败路径走同一个 Excel 清理守卫。陪测工作簿始终留在原实例。
        let refused = root.path().join("wrong-shop.xlsb");
        assert!(publish(&xlsx, &refused, "gigabyte").is_err());
        assert!(!refused.exists());
        let output = root.path().join("output.xlsb");
        let receipt = publish(&xlsx, &output, "intel").unwrap();
        let worker = receipt["excelPid"].as_u64().unwrap() as u32;
        assert_ne!(worker, sentinel.pid);
        // UI 可先返回，后台守卫只持有已知进程，不再占用工作簿；等待其实际退出。
        let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, worker) };
        if !raw.is_null() {
            let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
            assert_eq!(
                unsafe { WaitForSingleObject(handle.as_raw_handle(), 12000) },
                0
            );
        }
        assert_eq!(i32::try_from(&books.get("Count").unwrap()).unwrap(), 1);
        assert_eq!(std::fs::read(xlsx).unwrap(), source_before);
        assert!(output.is_file());
        sentinel_book
            .invoke("Close", DISPATCH_METHOD, &mut [false.into()])
            .unwrap();
    }
}
