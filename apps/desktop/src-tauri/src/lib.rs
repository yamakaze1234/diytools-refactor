// 桌面宿主装配入口：选择本机数据目录，注册存储、ERP、云同步和导出命令，并管理退出收尾。
#[cfg(feature = "formal-nas-client")]
mod nas_launch;
#[cfg(feature = "formal-nas-client")]
pub use nas_launch::prepare_formal_launch;
// 正式原账号版不允许混入公司凭据或模拟扫码路径。
#[cfg(all(feature="local-erp-sql",any(feature="nas-acceptance",feature="company-employee-auth",feature="review-host")))]
compile_error!("正式原账号 SQL 客户端不能与验收库、公司票据或评审宿主混装");
#[cfg(feature = "nas-acceptance")]
pub mod nas_acceptance;
#[cfg(feature = "detail-lab")]
mod detail_lab;
mod asset_protocol;
mod cloud_transport;
mod cloud_native;
mod nas_connection;
mod erp_environment;
mod erp_runtime;
mod erp_session;
mod component_policy;
mod sql_sync;
mod workbench_store;
pub mod lite_maintenance;
mod updater;
mod cache_cleanup;
mod embedded_assets;
mod price_window;
mod floating_tasks_window;
mod agent_commands;
#[cfg(feature = "agent-tools")]
mod agent_jobs;
#[cfg(feature = "agent-tools")]
mod agent_permissions;
#[cfg(feature = "agent-tools")]
mod agent_files;
#[cfg(feature = "agent-tools")]
mod agent_entry;
#[cfg(all(windows, feature = "agent-tools"))]
mod agent_bootstrap;
#[cfg(feature = "agent-tools")]
mod agent_queries;
#[cfg(feature = "agent-tools")]
mod nas_agent;
#[cfg(all(feature = "agent-tools", feature = "review-host"))]
mod agent_review_host;
#[cfg(all(feature = "agent-tools", feature = "review-host"))]
pub use agent_review_host::run as run_agent_review_host;
use tauri::Manager;

pub use embedded_assets::run_embedded_asset_probe;
pub use cloud_native::run_nas_tls_probe;

// 优先处理离线 ERP 检查与更新助手命令，命中时不启动普通业务窗口。
pub fn run_update_helper() -> Option<i32> {
    if std::env::args().nth(1).as_deref() == Some("--check-erp") {
        let result = tauri::async_runtime::block_on(async {
            // 无窗口探针复用便携/开发数据目录，只查离线环境，不初始化业务库。
            let executable = std::env::current_exe().map_err(|_| "程序目录不可用")?;
            let directory = executable.parent().ok_or("程序目录不可用")?;
            let folder = if directory.join("diytools-portable.json").is_file() {
                directory.join("data")
            } else if cfg!(debug_assertions) {
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../sandbox")
            } else {
                std::path::PathBuf::from(std::env::var_os("APPDATA").ok_or("本机数据目录不可用")?).join("io.diytools.refactor")
            };
            let environment = erp_environment::check_erp_environment_at(&folder).await?;
            let state = erp_session::ErpSessionState::default();
            state.configure_vault(folder.join("sql-credentials.dpapi.json"))?;
            let session = state.offline_probe().await?;
            Ok::<_, String>(serde_json::json!({"environment":environment,"session":session}))
        });
        return Some(match result {
            Ok(report) => { println!("{report}"); 0 }
            Err(error) => { println!("{}", serde_json::json!({"error":error})); 1 }
        });
    }
    updater::helper_entry()
}

#[cfg(all(windows, any(feature="dingtalk-project-test",feature="company-nas-client")))]
mod dingtalk_preview;
#[cfg(any(feature="dingtalk-project-test",feature="company-nas-client"))]
mod company_login_diagnostics;
#[cfg(feature="company-employee-auth")]
mod company_runtime;

#[cfg(feature="company-inventory-test")]
pub fn capture_company_products(remembered_data: &std::path::Path, output: &std::path::Path) -> i32 {
    cloud_transport::capture_products(remembered_data, output)
}

#[tauri::command]
async fn company_employee_auth(
    app:tauri::AppHandle,webview:tauri::Webview,action:String,bounds:Option<[f64;4]>,scan_id:Option<uuid::Uuid>,dark:Option<bool>,
)->Result<serde_json::Value,String>{
    #[cfg(all(windows,feature="company-employee-auth"))]
    {
        use tauri::Manager;
        // 挂上子页后主宿主变为多 WebView 窗口。用调用者的 WebView 和宿主双重校验，
        // 避免 WebviewWindow 参数在此时拒绝主页面发出的关闭命令。
        if webview.label()!="main"||webview.window().label()!="main"{
            return Err("公司员工认证只能从本机主窗口进入".into());
        }
        let runtime=std::sync::Arc::clone(app.state::<std::sync::Arc<cloud_native::CloudRuntime>>().inner());
        // 员工直登的退号不经过旧的身份命令。
        if action == "logout" { floating_tasks_window::destroy(&app); }
        let id=||scan_id.ok_or("缺少本机扫码操作编号");
        match action.as_str(){
            "begin"=>{
                runtime.company_begin(id()?)?;
                Ok(serde_json::json!({"status":"waiting"}))
            }
            "open"=>{
                let id=id()?;
                let bounds=dingtalk_preview::bounds(bounds)?;
                let transport=runtime.clone();
                let start=tauri::async_runtime::spawn_blocking(move||transport.company_start(id)).await
                    .map_err(|_|"公司授权启动失败")??;
                dingtalk_preview::open(app,runtime,id,start,bounds,dark.unwrap_or(false)).await?;
                Ok(serde_json::json!({"status":"waiting"}))
            }
            "resize"|"theme"=>{
                dingtalk_preview::update(&app,id()?,bounds,dark)?;
                Ok(serde_json::json!({"status":"waiting"}))
            }
            "close"=>{
                let id=id()?;
                // 先撤销该代请求和回调准入，再等待 WebView2 控制器实际关闭。
                let verified=runtime.company_cancel(Some(id))?;
                dingtalk_preview::close(&app,id).await?;
                Ok(verified.unwrap_or_else(||serde_json::json!({"status":"idle"})))
            }
            _=>tauri::async_runtime::spawn_blocking(move||runtime.company_login_status(&action)).await
                .map_err(|_|"公司身份核验异常")?,
        }
    }
    #[cfg(not(all(windows,feature="company-employee-auth")))]
    {
        let _=(app,webview,action,bounds,scan_id,dark);
        Err("当前程序未装配公司员工验证".into())
    }
}

#[tauri::command]
async fn close_dingtalk_test_workbench(app: tauri::AppHandle) -> Result<(),String> {
    #[cfg(feature="dingtalk-project-test")]
    {
        return nas_acceptance::close_dingtalk_test_workbench(app).await;
    }
    #[cfg(not(feature="dingtalk-project-test"))]
    {
        let _ = app;
        Err("仅独立钉钉测试版可使用".into())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
// 按便携标记或应用目录初始化独立本机库，再装配 IPC 和资源协议。
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(floating_tasks_window::FloatingTasksState::default())
        .manage(price_window::PriceWindowState::default())
        .manage(updater::UpdaterState::default())
        .manage(erp_session::ErpSessionState::default())
        .setup(|app| {
            let executable_dir = std::env::current_exe()?.parent().map(std::path::Path::to_path_buf)
                .ok_or_else(|| std::io::Error::other("程序目录不可用"))?;
            #[cfg(feature="ff07-company-trial")]
            {
                // 专用窗口只有实时公司认证和固定商品试验，不装配工作台库、CLI 或更新器。
                if std::env::var_os("DIYTOOLS_FF07_COMPANY_TRIAL").as_deref()!=Some(std::ffi::OsStr::new("1")) {
                    return Err(std::io::Error::other("请使用 FF07 独立启动器").into());
                }
                let folder = executable_dir.join("ff07-private");
                std::fs::create_dir_all(&folder)?;
                let cloud=cloud_native::CloudRuntime::new(&folder).map_err(std::io::Error::other)?;
                app.manage(std::sync::Arc::new(cloud));
                // 扫码页和本地主窗各用独立的 WebView2 目录，退出时同时结束扫码。
                #[cfg(windows)]
                dingtalk_preview::open_main(app)?;
                return Ok(());
            }
            #[cfg(not(feature="ff07-company-trial"))]
            {
            let portable = executable_dir.join("diytools-portable.json");
            // 便携数据跟随当前程序目录；开发模式使用 sandbox，避免误用正式安装目录。
            let folder = if cfg!(feature="nas-acceptance") {
                #[cfg(feature="nas-acceptance")]
                { executable_dir.join(nas_acceptance::DATA_DIR) }
                #[cfg(not(feature="nas-acceptance"))]
                unreachable!()
            } else if portable.is_file() {
                let marker: serde_json::Value = serde_json::from_slice(&std::fs::read(portable)?)?;
                if marker["mode"] != "portable" { return Err(std::io::Error::other("便携版标记格式无效").into()); }
                executable_dir.join("data")
            } else if cfg!(debug_assertions) {
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../sandbox")
            } else {
                app.path().app_data_dir()?
            };
            app.state::<floating_tasks_window::FloatingTasksState>().configure(&folder);
            if let Some(main) = app.get_webview_window("main") {
                floating_tasks_window::attach_main_window(&main, app.handle().clone());
            }
            let cloud=std::sync::Arc::new(cloud_native::CloudRuntime::new(&folder).map_err(std::io::Error::other)?);
            let nas_main=cloud.nas_main();
            // 轻量表绑定只保存在本机，两种运行模式共用同一个原生命令入口。
            app.manage(lite_maintenance::Runtime::new(folder.clone()));
            #[cfg(feature = "detail-lab")]
            app.manage(detail_lab::DetailLabDataDir(folder.clone()));
            app.manage(cloud.clone());
            // 只向查询 worker 给出系统加密凭据位置；NAS 不打开任何本机业务库。
            app.state::<erp_session::ErpSessionState>().configure_vault(folder.join("sql-credentials.dpapi.json"))
                .map_err(std::io::Error::other)?;
            if nas_main {
                // 只随主工作台启动一次，不依赖定位弹窗的开关。
                #[cfg(feature="detail-lab")]
                detail_lab::bridge::start(app.handle().clone(),folder.clone(),cloud.clone());
                #[cfg(all(windows, feature = "agent-tools"))]
                if !cloud.saved_sku_audit_read_only() &&
                    agent_bootstrap::enabled(std::env::var_os("DIYTOOLS_AGENT_ENABLED").as_deref()) {
                    let result = (|| -> std::io::Result<_> {
                        let agent = std::sync::Arc::new(nas_agent::NasAgent::new(cloud, &folder)?);
                        let cli = agent_bootstrap::prepare(&executable_dir)?;
                        let service = agent.clone();
                        let entry = agent_entry::AgentEntry::serve(move |instance, request| service.dispatch(instance, request))
                            .map_err(|error| std::io::Error::other(error.message))?;
                        if let Err(error) = agent_bootstrap::publish(&executable_dir, &cli, &std::env::current_exe()?, std::process::id()) {
                            entry.stop();
                            return Err(error);
                        }
                        Ok((agent, entry))
                    })();
                    match result {
                        Ok((agent, entry)) => { app.manage(agent); app.manage(entry); }
                        Err(error) => agent_bootstrap::report_failure(&executable_dir, &error),
                    }
                }
                #[cfg(all(windows, any(feature="dingtalk-project-test",feature="company-nas-client")))]
                dingtalk_preview::open_main(app)?;
                // 服务端模式没有本机业务库，完成身份/运行时装配后仍须确认更新启动成功。
                if !cfg!(feature="nas-acceptance") {
                    updater::acknowledge_startup().map_err(std::io::Error::other)?;
                    #[cfg(windows)]
                    cache_cleanup::schedule_receipts(app.handle().clone(),folder.clone());
                }
                return Ok(());
            }
            let captured = folder.join("migration-review/20261011/source-state.json");
            // 只有主库和迁移源都不存在时才生成空种子，已有保存数据不能被初始化覆盖。
            let seed = if !cfg!(debug_assertions) && !folder.join("workbench.sqlite").exists() && !captured.exists() {
                let initial = folder.join("initial-state.json");
                if !initial.exists() {
                    use std::io::Write;
                    let mut file = std::fs::OpenOptions::new().create_new(true).write(true).open(&initial)?;
                    file.write_all(br#"{"revision":0,"configs":[],"templates":[],"sourceCatalog":[],"costSource":[],"caseGallery":[],"shopSettings":{},"logs":[]}"#)?;
                    file.sync_all()?;
                }
                initial
            } else { captured };
            let workbench = workbench_store::initialize(
                &folder.join("workbench.sqlite"),
                &seed,
                &folder.join("workbench-assets"),
            )
            .map_err(std::io::Error::other)?;
            // Windows 发行版自备 CLI，旧更新器只替换主 EXE 也可直接启用。
            #[cfg(all(windows, feature = "agent-tools"))]
            if agent_bootstrap::enabled(std::env::var_os("DIYTOOLS_AGENT_ENABLED").as_deref()) {
                let agent = (|| -> Result<_, std::io::Error> {
                    let cli = agent_bootstrap::prepare(&executable_dir)?;
                    let jobs = std::sync::Arc::new(agent_jobs::AgentJobs::new(folder.clone(), workbench.clone())
                        .map_err(|error| std::io::Error::other(error.message))?);
                    let entry = agent_entry::AgentEntry::start(workbench.clone(), Some(jobs.clone()))
                        .map_err(|error| std::io::Error::other(error.message))?;
                    if let Err(error) = agent_bootstrap::publish(&executable_dir, &cli, &std::env::current_exe()?, std::process::id()) {
                        entry.stop();
                        return Err(error);
                    }
                    Ok((jobs, entry))
                })();
                match agent {
                    Ok((jobs, entry)) => { app.manage(jobs); app.manage(entry); }
                    Err(error) => agent_bootstrap::report_failure(&executable_dir, &error),
                }
            }
            app.manage(workbench);
            app.manage(asset_protocol::AssetRoot(folder.join("workbench-assets")));
            // 初始化和数据库迁移成功才确认更新，助手不能将进程存活误判为就绪。
            updater::acknowledge_startup().map_err(std::io::Error::other)?;
            Ok(())
            }
        })
        .plugin(tauri_plugin_opener::init())
        .register_uri_scheme_protocol("workbench-asset", |context, request| {
            if let Some(root)=context.app_handle().try_state::<asset_protocol::AssetRoot>() {
                asset_protocol::serve(&root.0,request)
            } else {
                tauri::http::Response::builder().status(404).body(Vec::<u8>::new()).unwrap()
            }
        })
        .register_asynchronous_uri_scheme_protocol("nas-workbench-asset", |context, request, responder| {
            #[cfg(all(windows,any(feature="dingtalk-project-test",feature="company-nas-client")))]
            if dingtalk_preview::is_employee_view(context.webview_label()){
                responder.respond(tauri::http::Response::builder().status(403).body(Vec::new()).unwrap());
                return;
            }
            let runtime=context.app_handle().state::<std::sync::Arc<cloud_native::CloudRuntime>>().inner().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let result=if request.method()=="GET" {
                    runtime.nas_image(request.uri().path(),request.uri().query())
                }else{ Err(405) };
                let (status,mime,bytes)=match result {
                    Ok((mime,body))=>(200,mime,body),
                    Err(status)=>(status,"text/plain",Vec::new()),
                };
                responder.respond(tauri::http::Response::builder().status(status).header("Content-Type",mime)
                    .header("Access-Control-Allow-Origin","*").header("X-Content-Type-Options","nosniff")
                    .header("Cache-Control","no-store").body(bytes).unwrap());
            });
        });
    #[cfg(feature = "detail-lab")]
    let builder = builder.register_asynchronous_uri_scheme_protocol("detail-lab-img", |context, request, responder| {
        // 仅允许工作台主窗口，员工与独立价格窗口均不得访问。
        if context.webview_label() != "main" {
            responder.respond(tauri::http::Response::builder().status(403).body(Vec::new()).unwrap());
            return;
        }
        detail_lab::handle_thumbnail_protocol(request, responder);
    });
    let builder = builder
        .invoke_handler(price_window::guard_commands(tauri::generate_handler![
            #[cfg(feature = "detail-lab")]
            detail_lab::detail_lab,
            floating_tasks_window::floating_tasks_sync,
            floating_tasks_window::floating_tasks_ready,
            floating_tasks_window::floating_tasks_set_mode,
            floating_tasks_window::floating_tasks_focus_main,
            floating_tasks_window::floating_tasks_dismiss,
            floating_tasks_window::floating_tasks_save_position,
            price_window::open_price_profit_window,
            price_window::price_window_shop,
            price_window::close_price_profit_window,
            price_window::price_window_close_reply,
            price_window::focus_main_and_locate,
            price_window::broadcast_workbench_updated,
            lite_maintenance::lite_maintenance_status,
            lite_maintenance::lite_maintenance_pick_file,
            lite_maintenance::lite_maintenance_read,
            lite_maintenance::lite_maintenance_verify,
            lite_maintenance::lite_maintenance_publish,
            lite_maintenance::lite_maintenance_sales_settle,
            lite_maintenance::lite_maintenance_open,
            agent_commands::agent_ui,
            agent_commands::agent_permissions_get,
            agent_commands::agent_permissions_set,
            updater::updater_check,
            updater::updater_download,
            updater::updater_install,
            updater::updater_recovery_status,
            updater::workbench_clear_cache,
            updater::component::erp_runtime_check,
            updater::component::erp_runtime_install,
            updater::access::updater_access_status,
            updater::access::updater_access_save,
            updater::access::updater_access_clear,
            erp_session::erp_session_request,
            sql_sync::sql_sync_request,
            cloud_native::cloud_native_json_request,
            nas_connection::nas_connection_settings,
            nas_connection::nas_connection_certificate,
            nas_connection::nas_connection_test,
            nas_connection::nas_connection_save,
            nas_connection::nas_connection_restart,
            cloud_native::nas_native_request,
            cloud_native::nas_cancel_startup,
            cloud_native::nas_upload_request,
            cloud_native::nas_identity_request,
            cloud_native::cq360_inventory_page,
            cloud_native::cq360_accounting_cost,
            close_dingtalk_test_workbench,
            company_employee_auth,
            // 专用 FF07 试验独立于日常配置工作台，后者不再注册公司商品命令。
            #[cfg(feature="ff07-company-trial")]
            cloud_native::company_saved_product,
            cloud_native::nas_erp_read,
            workbench_store::workbench_request,
            workbench_store::workbench_read_asset,
            workbench_store::workbench_export_folder,
            workbench_store::workbench_save_file
        ]))
        .build({
            let context = embedded_assets::context();
            // 公司登录由 setup 显式创建独立主窗，避免框架提前创建同名窗口。
            #[cfg(all(windows,feature="company-nas-client"))]
            let context = {
                let mut ctx = context;
                if let Some(main) = ctx.config_mut().app.windows.iter_mut().find(|w| w.label=="main") {
                    main.create = false;
                }
                ctx
            };
            context
        })
        .expect("error while building tauri application");
    let on_event = |app: &tauri::AppHandle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            floating_tasks_window::destroy(app);
            #[cfg(feature = "dingtalk-project-test")]
            nas_acceptance::stop_test_process();
            #[cfg(feature = "agent-tools")]
            if let Some(entry) = app.try_state::<agent_entry::AgentEntry>() {
                entry.stop();
            }
            tauri::async_runtime::block_on(async {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(6),
                    app.state::<erp_session::ErpSessionState>().shutdown()).await;
            });
        }
    };
    // Tauri 的 run 直接结束进程。测试版让 main 返回并先关闭随包服务，释放数据目录锁。
    #[cfg(feature = "dingtalk-project-test")]
    let _ = builder.run_return(on_event);
    #[cfg(not(feature = "dingtalk-project-test"))]
    builder.run(on_event);
}

#[cfg(feature = "review-host")]
mod workbench_review_host;
#[cfg(feature = "review-host")]
pub use workbench_review_host::run as run_workbench_review_host;
