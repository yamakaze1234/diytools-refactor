//! 公司员工入口只读预览。远程页面与随包业务编辑器使用不同的 WebView2 配置和用户数据目录。
use std::{io, path::PathBuf, sync::{Arc, atomic::{AtomicBool, AtomicU8, Ordering}}, time::Duration};
use tauri::{
    App, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, WebviewUrl, WebviewWindowBuilder, Wry,
    webview::{NewWindowResponse, WebviewBuilder, PlatformWebview},
};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::*, CoTaskMemPWSTR, ExecuteScriptCompletedHandler,
    LaunchingExternalUriSchemeEventHandler,
    NavigationCompletedEventHandler, WebResourceRequestedEventHandler, WebResourceResponseReceivedEventHandler,
};
use windows::core::{BOOL, Interface, HSTRING, PWSTR, w};
use crate::company_login_diagnostics::record;

use crate::cloud_native::CloudRuntime;

static VIEW_OPERATIONS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const EVENT: &str = "dingtalk-employee-preview";
const ENTRY: &str = "https://supabase.cq360.top:33333/functions/v1/get-key";
const QR_CREATE: &str = "/oauth2/generate_qrcode";
const QR_POLL: &str = "/oauth2/login_with_qr";
const QR_CONFIRM: &str = "/oauth2/confirm_auth";
const PREVIEW_ARGS: &str = "--disable-background-networking --disable-component-update --disable-sync --disable-features=AutofillServerCommunication";

fn profile(name: &str) -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    #[cfg(feature="dingtalk-project-test")]
    let data=crate::nas_acceptance::data_dir();
    #[cfg(not(feature="dingtalk-project-test"))]
    let data="data";
    Ok(exe.parent().ok_or_else(|| io::Error::other("程序目录不可用"))?.join(data).join(name))
}

pub(crate) fn local_view<'a, M: Manager<Wry>>(builder: WebviewWindowBuilder<'a,Wry,M>)
    -> io::Result<WebviewWindowBuilder<'a,Wry,M>> {
    let mut args = format!("{PREVIEW_ARGS} --proxy-server=http://127.0.0.1:9 --proxy-bypass-list=localhost;127.0.0.1 --host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE localhost\"");
    if let Some(port) = diagnostic_port() {
        args.push_str(&format!(" --remote-debugging-port={port} --remote-debugging-address=127.0.0.1"));
    }
    Ok(builder.data_directory(profile("webview2")?).additional_browser_args(&args))
}

fn diagnostic_port() -> Option<u16> {
    std::env::var("DIYTOOLS_COMPANY_TEST_CDP_PORT").ok()
        .and_then(|value| value.parse::<u16>().ok()).filter(|port| *port >= 1024)
}

pub(crate) fn open_main(app: &App) -> Result<(),Box<dyn std::error::Error>> {
    let config=app.config().app.windows.iter().find(|window|window.label=="main").ok_or("主窗口配置缺失")?;
    let window=local_view(WebviewWindowBuilder::from_config(app,config)?)?.build()?;
    crate::floating_tasks_window::attach_main_window(&window, app.handle().clone());
    let runtime=Arc::clone(app.state::<Arc<CloudRuntime>>().inner());
    window.on_window_event(move |event| {
        if matches!(event,tauri::WindowEvent::CloseRequested{..}|tauri::WindowEvent::Destroyed) {
            let _=runtime.company_cancel(None);
        }
    });
    Ok(())
}

fn allowed_navigation(url: &reqwest::Url) -> bool {
    if url.as_str()=="about:blank" { return true; }
    if url.scheme()!="https" || !url.username().is_empty() || url.password().is_some() { return false; }
    match (url.host_str(),url.port_or_known_default()) {
        (Some("supabase.cq360.top"),Some(33333))=>url.as_str()==ENTRY,
        (Some("login.dingtalk.com"),Some(443))=>matches!(url.path(),"/oauth2/auth"|"/oauth2/challenge.htm"),
        _=>false,
    }
}

fn allowed_resource(url: &reqwest::Url, method: &str, company:bool) -> bool {
    if matches!(method,"GET"|"HEAD") && allowed_navigation(url) { return true; }
    if url.scheme()!="https" || url.port_or_known_default()!=Some(443) ||
        !url.username().is_empty() || url.password().is_some() { return false; }
    match url.host_str() {
        // 只读预览仅初始化二维码。联调页还需轮询和官方授权确认，公司回调仍由原生单独处理。
        Some("login.dingtalk.com")=>url.path()==QR_CREATE && matches!(method,"GET"|"POST")
            || company && (dingtalk_post(url,method,QR_POLL) || dingtalk_post(url,method,QR_CONFIRM)),
        Some("d.alicdn.com"|"g.alicdn.com"|"gw.alicdn.com"|"o.alicdn.com"|"img.alicdn.com"|"at.alicdn.com")=>
            matches!(method,"GET"|"HEAD"),
        _=>false,
    }
}

const LABEL_PREFIX: &str = "employee-entry-preview-";
fn label(id:uuid::Uuid)->String { format!("{LABEL_PREFIX}{id}") }
pub(crate) fn is_employee_view(label: &str) -> bool { label.starts_with(LABEL_PREFIX) }
fn emit(app:&AppHandle,id:uuid::Uuid,stage:&str,error:Option<&str>) {
    let _=app.emit_to("main",EVENT,serde_json::json!({"scanId":id,"stage":stage,"error":error}));
}


fn set_theme(view: &PlatformWebview, dark: bool) -> windows::core::Result<()> {
    let scheme = if dark { COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK }
        else { COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT };
    let background = if dark { 27 } else { 255 };
    unsafe {
        let controller = view.controller();
        controller.CoreWebView2()?.cast::<ICoreWebView2_13>()?.Profile()?.SetPreferredColorScheme(scheme)?;
        controller.cast::<ICoreWebView2Controller2>()?.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR {
            A: 255, R: background, G: background, B: if dark {26} else {background},
        })
    }
}

fn paint_document(core: &ICoreWebView2, dark: bool) -> windows::core::Result<()> {
    // 首选配色是配置文件级设置，已加载页面还需收到工作台的显示偏好。
    let theme = if dark { "dark" } else { "light" };
    let script = format!(
        "if(self===top&&location.origin==='https://login.dingtalk.com'&&location.pathname==='/oauth2/challenge.htm'){{document.documentElement.dataset.workbenchPreviewTheme='{theme}';}}"
    );
    unsafe {
        core.ExecuteScript(&HSTRING::from(script), &ExecuteScriptCompletedHandler::create(Box::new(|_, _| Ok(()))))
    }
}

fn dingtalk_post(url: &reqwest::Url, method: &str, path: &str) -> bool {
    method == "POST" && url.origin().ascii_serialization() == "https://login.dingtalk.com"
        && url.username().is_empty() && url.password().is_none() && url.path() == path
}

// 只返回几何/可见性分类。二维码的像素、链接、内容、表单与认证参数不离开子页。
const QR_GEOMETRY:&str=r#"
(() => {
 if(self!==top||location.origin!=='https://login.dingtalk.com'||location.pathname!=='/oauth2/challenge.htm')return 0;
 const active=document.querySelector('.app-qr-login-page.app-page-curr');
 const box=active?.querySelector('.module-qrcode-code');
 const shown=(node)=>node?.getClientRects().length&&getComputedStyle(node).visibility==='visible';
 if(shown(active?.querySelector('.module-qrcode-expired-new-action')))return 2;
 const code=box?.querySelector('canvas,img,svg');
 if(!shown(code)||!shown(box))return 0;
 const r=code.getBoundingClientRect(),b=box.getBoundingClientRect();
 if(r.width<100||r.height<100||b.left<0||b.top<0||b.right>innerWidth||b.bottom>innerHeight)return 0;
 if(Math.min(r.left-b.left,b.right-r.right,r.top-b.top,b.bottom-r.bottom)<12)return 0;
 if(getComputedStyle(box).backgroundColor!=='rgb(255, 255, 255)')return 0;
 const hit=(x,y)=>[code,box].includes(document.elementFromPoint(x,y));
 return [[r.left+2,r.top+2],[r.right-2,r.top+2],[r.left+2,r.bottom-2],[r.right-2,r.bottom-2],
  [(r.left+r.right)/2,(r.top+r.bottom)/2]].every(([x,y])=>hit(x,y))?(document.documentElement.dataset.workbenchPreviewTheme==='dark'?3:1):0;
})()
"#;

fn watch_geometry(app:AppHandle,runtime:Arc<CloudRuntime>,id:uuid::Uuid,created:Arc<AtomicBool>) {
    tauri::async_runtime::spawn(async move {
        let observed=Arc::new(AtomicU8::new(0));
        while runtime.company_view_active(id) && observed.load(Ordering::Acquire)!=2 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if !runtime.company_view_active(id) { break; }
            if !created.load(Ordering::Acquire) { continue; }
            let Some(view)=app.get_webview(&label(id)) else { break; };
            let (app,runtime,observed)=(app.clone(),runtime.clone(),observed.clone());
            let _=view.with_webview(move |platform| {
                if !runtime.company_view_active(id) { return; }
                let done=ExecuteScriptCompletedHandler::create(Box::new(move |result,value| {
                    if result.is_ok()&&runtime.company_view_active(id) {
                        let state=match value.as_str() { "1"=>1, "2"=>2, "3"=>3, _=>0 };
                        if state!=0 && observed.swap(state,Ordering::AcqRel)!=state {
                            if state==2 { emit(&app,id,"expired",None); }
                            else {
                                record("webview",if state==3 {"qr_geometry_dark"} else {"qr_geometry_light"},None);
                                emit(&app,id,"qr-ready",None);
                            }
                        }
                    }
                    Ok(())
                }));
                unsafe {
                    if let Ok(core)=platform.controller().CoreWebView2() {
                        let _=core.ExecuteScript(&HSTRING::from(QR_GEOMETRY),&done);
                    }
                }
            });
        }
    });
}

fn protect(view:PlatformWebview,app:&AppHandle,runtime:Arc<CloudRuntime>,id:uuid::Uuid,
    initial_dark:bool,start:reqwest::Url,callback_seen:Arc<AtomicBool>)->windows::core::Result<()> {
    set_theme(&view,initial_dark)?;
    unsafe {
        let core=view.controller().CoreWebView2()?;
        let settings=core.Settings()?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        core.cast::<ICoreWebView2_22>()?.AddWebResourceRequestedFilterWithRequestSourceKinds(
            w!("*"),COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL)?;
        let environment=core.cast::<ICoreWebView2_2>()?.Environment()?;
        let created=Arc::new(AtomicBool::new(false));
        let before_create=created.clone();
        let after_create=created.clone();
        let gate=runtime.clone();
        core.add_WebResourceRequested(&WebResourceRequestedEventHandler::create(Box::new(move |_,args|{
            let Some(args)=args else { return Ok(()) };
            let request=args.Request()?;
            let (mut raw,mut method)=(PWSTR::null(),PWSTR::null());
            request.Uri(&mut raw)?;
            request.Method(&mut method)?;
            let url=reqwest::Url::parse(&CoTaskMemPWSTR::from(raw).to_string());
            let method=CoTaskMemPWSTR::from(method).to_string();
            let stage=url.as_ref().ok().and_then(|url|qr_stage(url,&method));
            // 停止和控制器关闭前也有防线：已取消的子页不能发出下一条请求。
            let active=gate.company_view_active(id);
            if !active||!url.as_ref().is_ok_and(|url|allowed_resource(url,&method,true)) {
                let blocked=environment.CreateWebResourceResponse(None,403,w!("Blocked"),w!("Cache-Control: no-store\r\n"))?;
                args.SetResponse(&blocked)?;
                if !active { if let Some(stage)=stage { record(stage,"blocked_inactive",None); } }
            } else if let Some(stage)=stage {
                if stage=="qr_create" {before_create.store(false,Ordering::Release);}
                record(stage,"started",None);
            }
            Ok(())
        })),&mut 0)?;
        let gate=runtime.clone();
        let response_app=app.clone();
        core.cast::<ICoreWebView2_2>()?.add_WebResourceResponseReceived(
            &WebResourceResponseReceivedEventHandler::create(Box::new(move |_,args|{
                let Some(args)=args else { return Ok(()) };
                let request=args.Request()?;
                let (mut raw,mut method)=(PWSTR::null(),PWSTR::null());
                request.Uri(&mut raw)?;
                request.Method(&mut method)?;
                let Ok(url)=reqwest::Url::parse(&CoTaskMemPWSTR::from(raw).to_string()) else { return Ok(()) };
                let Some(stage)=qr_stage(&url,&CoTaskMemPWSTR::from(method).to_string()) else {return Ok(())};
                let mut status=0;
                args.Response()?.StatusCode(&mut status)?;
                let active=gate.company_view_active(id);
                record(stage,if active {"http"} else {"late_http"},u16::try_from(status).ok());
                if active&&stage=="qr_create"&&status==200 {after_create.store(true,Ordering::Release);}
                if active&&status>=400 {
                    let message=match stage {
                        "qr_poll"=>"钉钉扫码状态查询失败，请重试。",
                        "qr_confirm"=>"钉钉授权确认失败，请重试。",
                        _=>"钉钉二维码生成失败，请重试。",
                    };
                    emit(&response_app,id,"failed",Some(message));
                }
                Ok(())
            })),&mut 0)?;
        core.cast::<ICoreWebView2_18>()?.add_LaunchingExternalUriScheme(
            &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_,args|{
                if let Some(args)=args { args.SetCancel(true)?; }
                Ok(())
            })),&mut 0)?;
        let observer_app=app.clone();
        let mut watching=false;
        core.add_NavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(move |sender,args|{
            // 原生接管回调时主动取消浏览器导航。取消通知可能比后台验票先到，不能据此关闭扫码会话。
            if callback_seen.load(Ordering::Acquire) {
                record("webview","navigation_after_callback",None);
                return Ok(());
            }
            if !runtime.company_view_active(id) {return Ok(());}
            let (Some(sender),Some(args))=(sender,args) else {return Ok(())};
            let mut raw=PWSTR::null();
            sender.Source(&mut raw)?;
            let url=CoTaskMemPWSTR::from(raw).to_string();
            let mut success=BOOL(0);
            args.IsSuccess(&mut success)?;
            if success.as_bool() && reqwest::Url::parse(&url).is_ok_and(|url|
                url.host_str()==Some("login.dingtalk.com")&&url.path()=="/oauth2/challenge.htm") {
                if let Some(view)=observer_app.get_webview(&label(id)) { let _=view.show(); }
                if !watching {
                    watching=true;
                    record("webview","challenge_loaded",None);
                    emit(&observer_app,id,"loaded",None);
                    watch_geometry(observer_app.clone(),runtime.clone(),id,created.clone());
                }
            } else if !success.as_bool() && url!="about:blank" {
                let mut status=COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                args.WebErrorStatus(&mut status)?;
                record("webview","navigation_failed",u16::try_from(status.0).ok());
                emit(&observer_app,id,"failed",Some("钉钉授权页面无法加载，请重试。"));
            }
            Ok(())
        })),&mut 0)?;
        core.Navigate(&HSTRING::from(start.as_str()))
    }
}

fn qr_stage(url:&reqwest::Url,method:&str)->Option<&'static str> {
    if dingtalk_post(url,method,QR_POLL){Some("qr_poll")}
    else if dingtalk_post(url,method,QR_CONFIRM){Some("qr_confirm")}
    else if url.origin().ascii_serialization()=="https://login.dingtalk.com"
        && url.path()==QR_CREATE&&allowed_resource(url,method,true){Some("qr_create")}
    else{None}
}

pub(crate) fn bounds(seen:Option<[f64;4]>)->Result<[f64;4],String> {
    seen.filter(|dims|dims.iter().all(|n|n.is_finite()&&*n>=0.&&*n<10000.)&&dims[2]>0.&&dims[3]>0.)
        .ok_or_else(||"无效的扫码区域".into())
}

pub(crate) fn update(app:&AppHandle,id:uuid::Uuid,rect:Option<[f64;4]>,dark:Option<bool>)->Result<(),String>{
    let Some(view)=app.get_webview(&label(id)) else { return Ok(()) };
    if rect.is_some() {
        let [x,y,width,height]=bounds(rect)?;
        view.set_bounds(Rect{position:LogicalPosition::new(x,y).into(),size:LogicalSize::new(width,height).into()})
            .map_err(|_|"无法调整扫码区域")?;
    }
    if let Some(dark)=dark {
        view.with_webview(move |p|{
            let _=set_theme(&p,dark);
            if let Ok(core)=unsafe{p.controller().CoreWebView2()} { let _=paint_document(&core,dark); }
        }).map_err(|_|"无法设置扫码主题")?;
    }
    Ok(())
}

pub(crate) async fn close(app:&AppHandle,id:uuid::Uuid)->Result<(),String> {
    let _operations=VIEW_OPERATIONS.lock().await;
    let Some(view)=app.get_webview(&label(id)) else {
        record("webview","no_child_to_close",None);
        return Ok(());
    };
    let (done,result)=tokio::sync::oneshot::channel();
    view.with_webview(move |platform|{
        // Tauri 的 close 只投递窗口消息。先在 UI 线程关闭真实控制器并取得确认。
        let controller=platform.controller();
        let result=unsafe {
            if let Ok(core)=controller.CoreWebView2() { let _=core.Stop(); }
            let _=controller.SetIsVisible(false);
            controller.Close()
        };
        let _=done.send(result.is_ok());
    }).map_err(|_|"无法停止扫码子页，请关闭工作台后重试")?;
    let closed=tokio::time::timeout(Duration::from_secs(4),result).await
        .ok().and_then(Result::ok).unwrap_or(false);
    if !closed { return Err("未能确认扫码子页关闭，请关闭工作台后重试".into()); }
    view.close().map_err(|_|"无法移除扫码子页，请关闭工作台后重试")?;
    record("webview","controller_closed",None);
    Ok(())
}

pub(crate) async fn open(app:AppHandle,runtime:Arc<CloudRuntime>,id:uuid::Uuid,start:reqwest::Url,
    [x,y,width,height]:[f64;4],dark:bool)->Result<(),String>{
    let _operations=VIEW_OPERATIONS.lock().await;
    if !runtime.company_view_active(id) {return Err("本次授权已取消".into());}
    if app.get_webview(&label(id)).is_some() {return Err("本次扫码子页已经打开".into());}
    let notifier=app.clone();
    let navigation_runtime=runtime.clone();
    let callback_seen=Arc::new(AtomicBool::new(false));
    let callback_gate=callback_seen.clone();
    let theme_bootstrap=format!("({})({dark},true)",include_str!("dingtalk_preview_theme.js"));
    let builder=WebviewBuilder::new(label(id),WebviewUrl::External("about:blank".parse().unwrap()))
        .data_directory(profile("employee-entry-webview").map_err(|_|"无法打开独立扫码配置目录")?)
        .incognito(true).initialization_script(theme_bootstrap).additional_browser_args(PREVIEW_ARGS)
        .on_new_window(|_,_|NewWindowResponse::Deny).on_download(|_,_|false)
        .on_navigation(move |url|{
            if !navigation_runtime.company_view_active(id) {return false;}
            if crate::cloud_transport::company_callback(url) {
                if !callback_seen.swap(true,Ordering::AcqRel) {
                    record("callback","navigation_received",None);
                    emit(&notifier,id,"verifying",None);
                    let (runtime,events,target)=(navigation_runtime.clone(),notifier.clone(),url.clone());
                    let transport=runtime.clone();
                    tauri::async_runtime::spawn(async move {
                        let result=tauri::async_runtime::spawn_blocking(move||transport.company_callback(id,target)).await;
                        if !runtime.company_current(id){record("callback","cancelled_before_delivery",None);return;}
                        match result {
                            // 本人信息只发给主 WebView，未绑定不会触发登录成功事件。
                            Ok(Ok(Some(info)))=>{
                                let _=events.emit_to(tauri::EventTarget::webview("main"),EVENT,serde_json::json!({
                                    "scanId":id,"stage":"failed","error":"钉钉身份尚未绑定公司账号","binding":info
                                }));
                            }
                            Ok(Ok(None))=>emit(&events,id,"complete",None),
                            Ok(Err(error))=>emit(&events,id,"failed",Some(&error)),
                            Err(_)=>emit(&events,id,"failed",Some("公司原生授权回调异常，请重试。")),
                        }
                    });
                }
                return false;
            }
            let allowed=allowed_navigation(url)&&url.host_str()!=Some("supabase.cq360.top");
            if !allowed {record("webview","navigation_blocked",None);emit(&notifier,id,"failed",Some("钉钉授权页面跳转已拒绝。"));}
            allowed
        });
    let window=app.get_window("main").ok_or("主窗口未就绪")?;
    let view=window.add_child(builder,LogicalPosition::new(x,y),LogicalSize::new(width,height))
        .map_err(|_|"无法创建扫码子页")?;
    view.hide().map_err(|_|"无法初始化扫码子页")?;
    let (done,result)=tokio::sync::oneshot::channel();
    view.with_webview(move |platform|{
        let ready=runtime.company_view_active(id)&&protect(platform,&app,runtime,id,dark,start,callback_gate).is_ok();
        if ready {record("webview","controller_opened",None);}
        let _=done.send(ready);
    }).map_err(|_|"无法装配扫码子页")?;
    match tokio::time::timeout(Duration::from_secs(4),result).await {
        Ok(Ok(true))=>Ok(()),
        _=>Err("扫码子页未能加载，请重试。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn employee_page_is_read_only_and_blocks_callback_local_sites_and_external_protocols() {
        let check=|url: &str,method|allowed_resource(&url.parse().unwrap(),method,false);
        assert!(check(ENTRY,"GET"));
        assert!(check("https://login.dingtalk.com/oauth2/challenge.htm?state=example","GET"));
        assert!(check("https://login.dingtalk.com/oauth2/generate_qrcode","GET"));
        assert!(check("https://login.dingtalk.com/oauth2/generate_qrcode","POST"));
        let poll = "https://login.dingtalk.com/oauth2/login_with_qr";
        assert!(allowed_resource(&poll.parse().unwrap(), "POST", true));
        assert!(!check(poll, "POST"));
        assert!(!allowed_resource(&poll.parse().unwrap(), "GET", true));
        assert!(!check("https://login.dingtalk.com/oauth2/local/query_user","GET"));
        assert!(!check(ENTRY,"POST"));
        for url in ["http://tauri.localhost/","https://127.0.0.1:4444/auth",
            "https://supabase.cq360.top:33333/auth/v1/callback?code=example",
            "https://supabase.cq360.top:33333/functions/v1/get-key/callback?code=example",
            "dingtalk://dingtalkclient/action/login","https://login.dingtalk.com.attacker.invalid/oauth2/auth"] {
            assert!(!check(url,"GET"));
        }
    }

    #[test]
    fn company_view_allows_only_exact_official_post_for_auth_confirmation() {
        let official = "https://login.dingtalk.com/oauth2/confirm_auth".parse().unwrap();
        assert!(allowed_resource(&official, "POST", true));
        assert!(!allowed_resource(&official, "POST", false));
        assert!(!allowed_resource(&official, "GET", true));
        assert!(!allowed_navigation(&official));
        for other in [
            "https://login.dingtalk.com:444/oauth2/confirm_auth",
            "https://login.dingtalk.com.example.invalid/oauth2/confirm_auth",
            "https://account@login.dingtalk.com/oauth2/confirm_auth",
            "https://login.dingtalk.com/oauth2/confirm_auth/",
            "https://login.dingtalk.com/oauth2/login_with_pwd",
            "https://supabase.cq360.top:33333/auth/v1/callback",
        ] {
            assert!(!allowed_resource(&other.parse().unwrap(), "POST", true));
        }
    }
}
