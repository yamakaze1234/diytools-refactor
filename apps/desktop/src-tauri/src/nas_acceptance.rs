//! 完整桌面验收包仅连接本包启动的合成服务。正式构建不编入本入口。
use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::{OnceLock, mpsc},
    time::{Duration, Instant},
};

const DEPLOYMENT: &str = if cfg!(feature="dingtalk-project-test") {
    "intel-production-dingtalk-test"
} else { "intel-production-acceptance" };
pub(crate) const DATA_DIR: &str = if cfg!(feature="company-workbench-acceptance") {
    "cq360-workbench-data"
} else if cfg!(feature="company-inventory-test") {
    "cq360-readonly-data"
} else if cfg!(feature="dingtalk-project-test") {
    "dingtalk-test-data"
} else { "acceptance-data" };
pub(crate) fn data_dir()->&'static str { DATA_DIR }
static SESSION: OnceLock<(String,String)> = OnceLock::new();

#[cfg(feature="dingtalk-project-test")]
pub(crate) fn launch_secret()->Result<&'static str,String>{
    SESSION.get().map(|(_,secret)|secret.as_str()).ok_or("测试服务未就绪".into())
}

// 合成货号只出现在 ERP 候选中，首次选择时由本机验收服务创建当前店输出源。
pub(crate) fn erp_catalog() -> [serde_json::Value; 2] {
    [
        serde_json::json!({"goodsId":"990112901","name":"演示新品 X870M 主板 白色（DDR5 Wi-Fi 7）","erp":1680,"stockAvailable":8}),
        serde_json::json!({"goodsId":"990112902","name":"演示新品 ZE-120B 风扇 黑色 正叶（ARGB）","erp":29,"stockAvailable":16}),
    ]
}

pub struct LocalAcceptance {
    child: Child,
    _guard: File,
}
impl Drop for LocalAcceptance {
    fn drop(&mut self) {
        // 关闭管道让服务先完成持久化，之后才释放目录独占锁。
        #[cfg(feature="detail-lab")]
        crate::detail_lab::disconnect();
        self.child.stdin.take();
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) { return; }
            std::thread::sleep(Duration::from_millis(40));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(feature="dingtalk-project-test")]
static TEST_PROCESS: std::sync::Mutex<Option<LocalAcceptance>> = std::sync::Mutex::new(None);

#[cfg(feature="dingtalk-project-test")]
pub fn retain_test_process(process: LocalAcceptance) {
    *TEST_PROCESS.lock().expect("测试服务生命周期状态异常") = Some(process);
}

#[cfg(feature="dingtalk-project-test")]
pub(crate) fn stop_test_process() {
    // 内部锁只转移生命周期所有权，等待子进程结束时不持锁。
    let process = TEST_PROCESS.lock().expect("测试服务生命周期状态异常").take();
    drop(process);
}

#[cfg(feature="dingtalk-project-test")]
pub(crate) async fn close_dingtalk_test_workbench(app: tauri::AppHandle) -> Result<(),String> {
    // 前端已完成草稿保全。先停验收子进程，再交给应用退出，避免依赖第二次窗口投递。
    tauri::async_runtime::spawn_blocking(stop_test_process).await.map_err(|_|"测试服务未能退出")?;
    app.exit(0);
    Ok(())
}

pub(crate) fn transport() -> Result<crate::cloud_transport::CloudTransport,String> {
    let (url,_token)=SESSION.get().ok_or("完整测试服务尚未启动")?;
    #[cfg(feature="dingtalk-project-test")]
    return crate::cloud_transport::CloudTransport::dingtalk_test(url);
    #[cfg(not(feature="dingtalk-project-test"))]
    crate::cloud_transport::CloudTransport::acceptance(url,_token)
}

// 必须在 Tauri 初始化前调用。启动参数只由本包的回环服务产生。
pub fn start() -> Result<LocalAcceptance,String> {
    #[cfg(feature="company-inventory-test")]
    crate::company_runtime::load()?;
    let exe = std::env::current_exe().map_err(|_|"无法定位完整测试版")?;
    let dir = exe.parent().ok_or("无法定位完整测试版")?;
    let engine = dir.join("验收服务");
    let data = dir.join(DATA_DIR);
    std::fs::create_dir_all(&data).map_err(|_|"请将完整测试包解压到可写目录")?;
    let guard=OpenOptions::new().read(true).write(true).create(true).truncate(false).open(data.join("run.lock"))
        .map_err(|_|"无法打开独立验收目录")?;
    guard.try_lock().map_err(|_|"这一份完整测试版已运行，请返回已打开的窗口")?;
    let ca = std::fs::read_to_string(engine.join("fixture/test-ca.pem")).map_err(|_|"请完整解压测试包，缺少验收证书")?;
    let log = File::create(data.join("startup.log")).map_err(|_|"无法写入测试启动日志")?;
    let token=uuid::Uuid::new_v4().to_string();
    let mut command=Command::new(engine.join("node.exe"));
    command.env_remove("DIYTOOLS_DETAIL_LAB");
    #[cfg(feature="detail-lab")]
    command.env("DIYTOOLS_DETAIL_LAB","1");
    let runner = if cfg!(feature="dingtalk-project-test") { "dingtalk-project-acceptance.mjs" } else { "shared-sources-acceptance.mjs" };
    command.arg(engine.join("services/nas-api/tools").join(runner)).arg(engine.join("fixture")).arg(&data)
        .current_dir(&engine).env_remove("NODE_OPTIONS").env_remove("NODE_PATH").env("DIYTOOLS_ACCEPTANCE_TOKEN",&token)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log);
    if cfg!(feature="company-workbench-acceptance"){
        // 公开构建不加载本机业务样本。
        command.env_remove("DIYTOOLS_APPROVED_SAMPLE");
    }
    command.env("DIYTOOLS_COMPANY_SAMPLE_READONLY", if cfg!(feature="company-inventory-test") {"1"} else {"0"});
    command.env("DIYTOOLS_COMPANY_LOCAL_EDITS", if cfg!(feature="company-workbench-acceptance") {"1"} else {"0"});
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let child=command.spawn().map_err(|_|"无法启动验收服务，请完整解压测试包")?;
    let mut process=LocalAcceptance{child,_guard:guard};
    let stdout=process.child.stdout.take().ok_or("验收服务启动输出不可用")?;
    #[cfg(feature="detail-lab")]
    let input=process.child.stdin.take().ok_or("缺少测试数据管道")?;
    let (tx,rx)=mpsc::channel();
    std::thread::spawn(move||{
        let mut result=String::new();
        let mut output=BufReader::new(stdout);
        if output.read_line(&mut result).is_ok(){
            #[cfg(feature="detail-lab")]
            crate::detail_lab::connect(input,output);
            let _=tx.send(result);
        }
    });
    let line=rx.recv_timeout(Duration::from_secs(40)).map_err(|_|"验收服务未就绪，请查看 acceptance-data/startup.log")?;
    let url=crate::cloud_native::nas_base(line.trim())
        .filter(|url|url.host_str()==Some("127.0.0.1")&&url.port().is_some_and(|port|port>=1024))
        .ok_or("验收服务未返回回环地址，请查看 acceptance-data/startup.log")?;
    let client=crate::cloud_transport::nas_tls_client(ca.as_bytes())?;
    let health=url.join("/healthz").map_err(|_|"验收服务地址无效")?;
    let response=client.get(health).send().map_err(|_|"验收服务的 HTTPS 证书核验失败")?;
    if !response.status().is_success()||response.headers().get("x-workbench-deployment").and_then(|h|h.to_str().ok())!=Some(DEPLOYMENT) {
        return Err("验收服务未通过启动核对".into());
    }
    let _=SESSION.set((url.to_string(),token));
    // 子进程已启动，仍在主线程装配 Tauri；下面变量只给当前验收版读取。
    unsafe {
        std::env::set_var("DIYTOOLS_NAS_MAIN","1");
        std::env::set_var("DIYTOOLS_NAS_API_URL",url.as_str());
        std::env::set_var("DIYTOOLS_NAS_DEPLOYMENT_ID",DEPLOYMENT);
        std::env::set_var("DIYTOOLS_NAS_CA_PEM",ca);
        std::env::set_var("DIYTOOLS_NAS_SYSTEM_CA","0");
        std::env::remove_var("DIYTOOLS_CONNECTION_ERROR");
        #[cfg(not(feature="dingtalk-project-test"))]
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER",data.join("webview2"));
        #[cfg(feature="dingtalk-project-test")]
        {
            // 两类 WebView 分别传入专有目录和网络参数，禁止进程级覆盖误用外部浏览器个人资料。
            std::env::remove_var("WEBVIEW2_USER_DATA_FOLDER");
            std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
            std::env::remove_var("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER");
        }
    }
    Ok(process)
}
