// 桌面可执行文件入口；辅助命令先行处理，普通启动才创建 Tauri 工作台。
// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(any(not(debug_assertions), feature="detail-lab"), windows_subsystem = "windows")]

#[cfg(not(debug_assertions))]
const _: () = assert!(!tauri::is_dev(), "Release desktop must embed frontend assets: use pnpm build:desktop --no-bundle or --features custom-protocol");

// 先执行资源探针和辅助命令，未命中时才进入工作台主生命周期。
fn main() {
    // 仅在单商品试验的主线程启动阶段清除全局覆盖，主窗和扫码页各自使用独立目录。
    #[cfg(all(windows,feature="ff07-company-trial"))]
    unsafe {
        std::env::remove_var("WEBVIEW2_USER_DATA_FOLDER");
        std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
        std::env::remove_var("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER");
    }
    #[cfg(feature="company-inventory-test")]
    {
        let args: Vec<_> = std::env::args_os().collect();
        if args.len()==4 && args[1]=="--company-product-capture" {
            std::process::exit(desktop_lib::capture_company_products(
                std::path::Path::new(&args[2]), std::path::Path::new(&args[3])));
        }
    }
    // 独立测试版禁止通过参数进入正式更新助手或 ERP 启动器。
    #[cfg(feature="dingtalk-project-test")]
    if std::env::args_os().len()>1 {
        std::process::exit(desktop_lib::run_embedded_asset_probe().unwrap_or(2));
    }
    // 普通双击入口在任何运行时/线程创建前读取旁置配置；辅助探针保留原有参数语义。
    #[cfg(all(feature = "formal-nas-client",not(any(feature = "nas-acceptance", feature = "ff07-company-trial"))))]
    if std::env::args_os().len()==1 {
        // 安全：这是 main 首个执行步骤，尚未调用任何会创建后台线程的组件。
        if let Err(message)=unsafe { desktop_lib::prepare_formal_launch() } {
            rfd::MessageDialog::new().set_title("DIY 配置工作台无法启动")
                .set_description(&message).set_level(rfd::MessageLevel::Error).show();
            std::process::exit(1);
        }
    }
    // NAS 启动配置会覆盖全部 WebView 的目录。公司扫码页和主窗必须分别使用自己的目录与参数。
    #[cfg(all(windows,feature="company-nas-client",not(feature="ff07-company-trial")))]
    unsafe {
        std::env::remove_var("WEBVIEW2_USER_DATA_FOLDER");
        std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
        std::env::remove_var("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER");
    }
    if let Some(code) = desktop_lib::run_embedded_asset_probe() {
        std::process::exit(code);
    }
    if let Some(code) = desktop_lib::run_nas_tls_probe() {
        std::process::exit(code);
    }
    if let Some(code) = desktop_lib::run_update_helper() {
        std::process::exit(code);
    }
    #[cfg(feature="nas-acceptance")]
    let _acceptance=desktop_lib::nas_acceptance::start().unwrap_or_else(|message| {
        rfd::MessageDialog::new().set_title("DIY 配置工作台完整测试版").set_description(&message)
            .set_level(rfd::MessageLevel::Error).show();
        std::process::exit(1);
    });
    #[cfg(feature="dingtalk-project-test")]
    desktop_lib::nas_acceptance::retain_test_process(_acceptance);
    desktop_lib::run()
}
