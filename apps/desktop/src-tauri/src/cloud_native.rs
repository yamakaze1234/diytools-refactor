// 云同步原生入口：隔离登录凭据，协调本机绑定、原图缓存、取消状态与持久队列授权。
//! Native IPC boundary for cloud access. No credentials are returned to the renderer.

use crate::{
    cloud_transport::{CLOUD_NOT_CONFIGURED, CloudTransport},
    workbench_store::{self, ApiResponse, WorkbenchStore},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    io::{Read, Write},
    sync::{
        Arc, Mutex, OnceLock, RwLock,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

mod startup_reads;

// 启动器决定进程边界；即使 IPC 在运行时装配完成前收到请求，也应用同一限制。
pub(crate) fn saved_sku_audit_requested() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        cfg!(all(feature="formal-nas-client",not(any(feature="nas-acceptance",feature="company-nas-client"))))
            && std::env::var_os("DIYTOOLS_SAVED_SKU_AUDIT_READ_ONLY").is_some_and(|value| value == "1")
    })
}

pub struct CloudRuntime {
    startup_reads: startup_reads::StartupReads,
    transport: Arc<CloudTransport>,
    nas: Option<reqwest::Url>,
    nas_deployment: Option<String>,
    nas_main: bool,
    plan: Mutex<Option<CachedPlan>>,
    legacy: Mutex<Option<(u64, workbench_store::PreparedLegacyMigration)>>,
    identity_gate: RwLock<()>,
    assets_gate: Mutex<()>,
    connect_gate: Mutex<()>,
    epoch: AtomicU64,
    asset_cancel_epoch: AtomicU64,
    cancelled_assets: Mutex<BTreeSet<String>>,
    #[cfg(any(feature="company-shipment-sync",feature="ff07-company-trial"))]
    ff07: crate::cloud_transport::ff07::Trial,
    #[cfg(all(feature="dingtalk-project-test",not(feature="company-inventory-test")))]
    dingtalk_attempt: Mutex<Option<String>>,
}

pub(crate) type NasSalesScope = (String, (String, String));
struct CachedPlan {
    token: String,
    bytes: Vec<u8>,
    document: Value,
    epoch: u64,
}
// 本人明确要求联验时才运行。沿用试验程序自身会话，只回报项目编号与授权布尔值。
#[cfg(all(test,feature="ff07-company-trial",windows))]
#[test]
#[ignore = "仅本人已登录的独立试验目录，需联网验证本人权限"]
fn check_company_project_membership() {
    let exe=std::env::current_exe().unwrap();
    let folder=exe.parent().unwrap().parent().unwrap().join("ff07-private");
    assert!(folder.is_dir(),"请先在原试验入口登录");
    let runtime=CloudRuntime::new(&folder).expect("试验工作区不可用");
    let result=runtime.transport.check_project_scope().expect("公司项目组核验未完成");
    println!("scope={result}");
}

impl CloudRuntime {
    // 仅用于本机回环核验，不加载任何现用启动配置。
    #[cfg(all(test,any(feature="company-nas-client",feature="local-erp-sql"),feature="detail-lab"))]
    pub(crate) fn detail_fixture(transport:CloudTransport,base:reqwest::Url)->Self {
        Self {
            transport:Arc::new(transport),startup_reads:Default::default(),nas:Some(base),
            nas_deployment:Some("test-nas".into()),nas_main:true,
            plan:Mutex::new(None),legacy:Mutex::new(None),identity_gate:RwLock::new(()),
            assets_gate:Mutex::new(()),connect_gate:Mutex::new(()),epoch:AtomicU64::new(0),
            asset_cancel_epoch:AtomicU64::new(0),cancelled_assets:Mutex::new(BTreeSet::new()),
            #[cfg(any(feature="company-shipment-sync",feature="ff07-company-trial"))]
            ff07:crate::cloud_transport::ff07::Trial::new(tempfile::tempdir().unwrap().path()).unwrap(),
            #[cfg(all(feature="dingtalk-project-test",not(feature="company-inventory-test")))]
            dingtalk_attempt:Mutex::new(None),
        }
    }
    // 创建共享传输会话及身份、原图、首次绑定的独立互斥门，避免任务相互覆盖。
    pub fn new(data_dir: &std::path::Path) -> Result<Self, String> {
        #[cfg(feature="nas-acceptance")]
        let transport = crate::nas_acceptance::transport()?;
        #[cfg(not(feature="nas-acceptance"))]
        // 旧配置文件仍供 ERP 使用，工作台身份只取配对的 NAS 或公司扫码。
        let transport = CloudTransport::unconfigured()?;
        let ff07=cfg!(feature="ff07-company-trial");
        let nas=(!ff07).then(||std::env::var("DIYTOOLS_NAS_API_URL").ok().and_then(|s| nas_base(&s))).flatten();
        let nas_main=!ff07&&std::env::var_os("DIYTOOLS_NAS_MAIN").is_some_and(|value| value == "1");
        let nas_deployment=(!ff07).then(||std::env::var_os("DIYTOOLS_NAS_DEPLOYMENT_ID")).flatten().map(|value|{
            value.into_string().ok().filter(|id|valid_nas_deployment(id)).ok_or("正式服务端部署标识无效")
        }).transpose()?;
        // 试点客户端不得切到正式部署，正式客户端也不使用本次试点标识。
        if cfg!(feature="company-nas-pilot") && nas_deployment.as_deref()!=Some("intel-production-pilot346"){
            return Err("请使用三店内网试点连接配置".into());
        }
        if cfg!(feature="formal-nas-client")&&nas.is_some()&&nas_deployment.is_none(){
            return Err("正式服务端连接配置缺失，请检查程序旁的 nas-launch.json".into());
        }
        let valid_endpoint=nas.as_ref().is_some_and(|url|{
            if cfg!(feature="nas-acceptance") {url.host_str()==Some("127.0.0.1")} else {production_nas_endpoint(url)}
        });
        if nas_deployment.is_some()&&(!nas_main||!valid_endpoint){
            return Err("正式服务端需要独立的局域网 HTTPS 地址，不能使用试验端口".into());
        }
        // 虚拟路径仅作凭据管理器的命名范围，不创建目录，也不轮换原本机工作区的登录记录。
        #[cfg(not(feature="nas-acceptance"))]
        let scope=if nas_main {
            let nas_scope=nas.as_ref().map(|u|nas_endpoint_id(u,nas_deployment.as_deref()));
            data_dir.join(".nas-sessions").join(nas_scope.as_deref().unwrap_or("unconfigured"))
        } else {data_dir.to_path_buf()};
        let mut transport=transport;
        if nas_main&&nas.is_some(){
            if let Ok(pem)=std::env::var("DIYTOOLS_NAS_CA_PEM") {
                transport=transport.with_nas_ca(pem.as_bytes())?;
            } else if std::env::var("DIYTOOLS_NAS_SYSTEM_CA").ok().as_deref()==Some("1") {
                transport=transport.with_nas_system_ca()?;
            } else { match fs::File::open(data_dir.join("nas-ca.pem")){
                Ok(file)=>{
                    let mut pem=Vec::new();
                    file.take(16*1024+1).read_to_end(&mut pem).map_err(|_|"无法读取服务端局域网根证书")?;
                    transport=transport.with_nas_ca(&pem)?;
                }
                Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},
                Err(_)=>return Err("无法打开服务端局域网根证书".into()),
            }}
        }
        if let Some(id)=&nas_deployment {transport=transport.with_nas_deployment(id.clone())?;}
        if cfg!(all(feature="formal-nas-client",not(feature="nas-acceptance"))) {
            if let Some(base)=&nas {
                transport=transport.with_local_nas_auth(base)?;
            }
        }
        #[cfg(feature="dingtalk-project-test")]
        let transport=transport.with_local_nas_auth(nas.as_ref().ok_or("模拟服务未就绪")?)?
            .stable_test_auth().with_personal_persistence(data_dir)?;
        #[cfg(feature="company-inventory-test")]
        let transport=transport.with_company_auth()?;
        #[cfg(all(not(feature="nas-acceptance"),not(feature="company-nas-client")))]
        let transport=transport.with_persistence(&scope)?;
        #[cfg(feature="company-nas-client")]
        let transport=if ff07 {
            transport.with_company_auth()?.with_personal_persistence(&scope)?
        } else if let Some(base)=nas.as_ref(){
            transport.with_formal_company(base)?.with_personal_persistence(&scope)?
        }else{transport};
        Ok(Self {
            transport: Arc::new(transport.with_saved_sku_audit_read_only(saved_sku_audit_requested())),
            startup_reads: Default::default(),
            nas,
            nas_deployment,
            nas_main,
            plan: Mutex::new(None),
            legacy: Mutex::new(None),
            identity_gate: RwLock::new(()),
            assets_gate: Mutex::new(()),
            connect_gate: Mutex::new(()),
            epoch: AtomicU64::new(0),
            asset_cancel_epoch: AtomicU64::new(0),
            cancelled_assets: Mutex::new(BTreeSet::new()),
            #[cfg(any(feature="company-shipment-sync",feature="ff07-company-trial"))]
            ff07: crate::cloud_transport::ff07::Trial::new(data_dir)?,
            #[cfg(all(feature="dingtalk-project-test",not(feature="company-inventory-test")))]
            dingtalk_attempt: Mutex::new(None),
        })
    }
}

#[cfg(feature = "detail-lab")]
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifiedNasOperator {
    pub uid: String,
    pub workspace_id: String,
    pub display_name: String,
    pub role: String,
    pub active_shop_id: String,
    pub active_shop_name: String,
    pub writable_shops: Vec<String>,
    pub deployment_id: Option<String>,
}

#[cfg(feature = "detail-lab")]
fn nas_shop_display_name(shop: &str) -> &'static str {
    match shop {
        "intel" => "英特尔官方旗舰店",
        "gigabyte" => "技嘉旗舰店",
        "jonsbo" => "乔思伯官方旗舰店",
        _ => "未知店铺",
    }
}

#[cfg(all(test, feature = "detail-lab"))]
#[test]
fn jonsbo_nas_operator_uses_official_shop_name() {
    assert_eq!(nas_shop_display_name("jonsbo"), "乔思伯官方旗舰店");
}

impl CloudRuntime {
    // 详情图定位与自动换图正式模式执行前，实时回查 /api/v1/me 确认登录有效且具备目标店铺写权限。
    #[cfg(feature = "detail-lab")]
    pub(crate) fn verify_nas_operator(
        &self,
        target_shop: Option<&str>,
    ) -> Result<VerifiedNasOperator, String> {
        let _gate = self.identity_gate.read().map_err(|_| "登录状态异常，请稍后重试")?;
        if self.saved_sku_audit_read_only() {
            return Err("当前为只读核对模式，禁止执行定位或换图操作".into());
        }
        let Some(base) = self.nas.as_ref().filter(|_| self.nas_main) else {
            return Err("当前未连接正式工作台服务端".into());
        };
        #[cfg(feature="company-nas-client")]
        self.transport.recover_detail_actor()?;
        let actor = self
            .transport
            .nas_actor()
            .ok_or_else(|| "请先登录工作台账号后再继续".to_owned())?;
        let url = base
            .join("/api/v1/me")
            .map_err(|_| "服务端身份核验地址无效")?;
        // 仅重查本人身份一次。拒权、账号变化和业务操作均不重试。
        let query = || self
            .transport
            .nas_request(url.clone(), reqwest::Method::GET, None, Some(actor.clone()))
            .inspect(|(status,_)| {
                #[cfg(feature="company-nas-client")]
                crate::company_login_diagnostics::record("detail_me","http",Some(*status));
                let _=status;
            })
            .map_err(|error| -> String {
                match error.code {
                    "NAS_AUTH_REQUIRED" | "AUTH_REQUIRED" | "UNAUTHENTICATED" => "登录已过期，请重新登录工作台".to_owned(),
                    "FORBIDDEN" => "当前账号无工作台访问权限".to_owned(),
                    "MEMBER_CHANGED" => "公司身份不一致，请重新核验".to_owned(),
                    "EMPLOYEE_PERMISSION_UNVERIFIED" => "暂时无法核验公司授权，请稍后重试".to_owned(),
                    "NAS_DEPLOYMENT_MISMATCH" => {
                        "服务端部署标识不匹配，请核对工作台连接配置".to_owned()
                    }
                    _ => "无法实时核验当前登录账号，请检查网络连接".to_owned(),
                }
            });
        let (status, body) = match query()? {
            (503,body) if body["error"]=="COMPANY_VERIFIER_UNAVAILABLE" => {
                std::thread::sleep(std::time::Duration::from_millis(350));
                query()?
            }
            #[cfg(feature="company-nas-client")]
            (401,body) if body["error"]=="COMPANY_SESSION_REJECTED" => query()?,
            reply => reply,
        };
        if status == 401 {
            return Err("登录已过期，请重新登录工作台".into());
        }
        if status == 403 {
            if body["error"]=="MEMBER_CHANGED" {return Err("公司身份不一致，请重新核验".into());}
            return Err("当前账号无工作台访问权限".into());
        }
        if status>=500 || status==429 {
            return Err(format!("身份服务暂不可用（HTTP {status}），请稍后重试"));
        }
        if status != 200 || body["ok"] != true {
            return Err(format!("身份服务响应异常（HTTP {status}），请稍后重试"));
        }
        if self.nas_deployment.as_ref().is_some_and(|id|body["deployment_id"]!=*id) {
            return Err("服务端部署标识不一致，请核对工作台连接配置".into());
        }
        let uid = body["uid"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("服务端未返回有效账号标识")?;
        let workspace_id = body["workspace_id"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("服务端未返回有效工作区标识")?;
        if uid != actor.1 || workspace_id != actor.0 {
            return Err("当前登录账号已切换，请重新核验后再继续".into());
        }
        let shop_caps = body.get("shop_capabilities").and_then(Value::as_object);
        let mut writable_shops: Vec<String> = Vec::new();
        let mut role_by_shop: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        if let Some(shops) = body["shops"].as_array() {
            for row in shops {
                let Some(sid) = row["shop_id"].as_str() else {
                    continue;
                };
                if !matches!(sid, "intel" | "gigabyte" | "jonsbo") {
                    continue;
                }
                let role = row["role"].as_str().unwrap_or("").trim().to_owned();
                role_by_shop.insert(sid.to_owned(), role.clone());
                let cap_blocks_write = shop_caps
                    .and_then(|caps| caps.get(sid))
                    .is_some_and(|cap| {
                        cap["viewer"] == true || cap.get("operations") == Some(&Value::Bool(false))
                            || cap.get("configuration_writes")==Some(&Value::Bool(false))
                    });
                if role == "operations"
                    && !cap_blocks_write
                    && !writable_shops.iter().any(|existing| existing == sid)
                {
                    writable_shops.push(sid.to_owned());
                }
            }
        }
        if writable_shops.is_empty() {
            return Err("当前账号为只读访客或无运营写权限，无法使用详情图定位与自动换图".into());
        }
        let active_shop_id = if let Some(shop) = target_shop {
            if !writable_shops.iter().any(|s| s == shop) {
                return Err(format!(
                    "当前账号对目标店铺（{}）无写入权限",
                    nas_shop_display_name(shop)
                ));
            }
            shop.to_owned()
        } else {
            writable_shops[0].clone()
        };
        let role = role_by_shop
            .get(&active_shop_id)
            .cloned()
            .unwrap_or_else(|| "operations".into());
        let display_name = self
            .transport
            .current_member()
            .ok()
            .flatten()
            .and_then(|member| {
                (member["uid"] == actor.1 && member["workspaceId"] == actor.0)
                    .then(|| member["name"].as_str().map(str::trim).map(str::to_owned))
                    .flatten()
            })
            .filter(|name| !name.is_empty())
            .or_else(|| {
                body["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| uid.to_owned());
        let deployment_id = body["deployment_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| self.nas_deployment.clone());
        Ok(VerifiedNasOperator {
            uid: uid.to_owned(),
            workspace_id: workspace_id.to_owned(),
            display_name,
            role,
            active_shop_name: nas_shop_display_name(&active_shop_id).to_owned(),
            active_shop_id,
            writable_shops,
            deployment_id,
        })
    }

    // 详情业务只传原生已核验的主体，切换账号后旧操作不能借用新票。
    #[cfg(feature="detail-lab")]
    pub(crate) fn detail_request(&self, actor:&VerifiedNasOperator, route:&str, body:Option<Value>) -> Result<(u16,Value),String> {
        let _gate=self.identity_gate.read().map_err(|_|"登录状态异常")?;
        let base=self.nas.as_ref().filter(|_|self.nas_main).ok_or("未连接工作台服务")?;
        let (method,url)=nas_route(base,if body.is_some(){"PUT"}else{"GET"},route).ok_or("定位路径无效")?;
        if self.saved_sku_audit_read_only() || !url.query_pairs().any(|(k,v)|k=="shop_id"&&v==actor.active_shop_id)
            || !actor.writable_shops.contains(&actor.active_shop_id) {return Err("目标店铺不可操作".into())}
        let body=body.map(|v|("application/json".into(),v.to_string().into_bytes()));
        Ok(self.transport.nas_request(url,method,body,Some((actor.workspace_id.clone(),actor.uid.clone())))
            .unwrap_or_else(|e|e.into_response()))
    }

    pub(crate) fn nas_main(&self) -> bool { self.nas_main }

    pub(crate) fn saved_sku_audit_read_only(&self) -> bool {
        self.transport.saved_sku_audit_read_only()
    }

    #[cfg(feature = "agent-tools")]
    pub(crate) fn nas_agent_scope(&self) -> Option<(String, (String, String))> {
        self.nas_sales_scope()
    }

    pub(crate) fn nas_sales_scope(&self) -> Option<NasSalesScope> {
        let url = self.nas.as_ref().filter(|_| self.nas_main)?;
        Some((nas_endpoint_id(url, self.nas_deployment.as_deref()), self.transport.nas_actor()?))
    }

    pub(crate) fn with_nas_sales_scope<T>(
        &self, scope: &NasSalesScope, run: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _gate = self.identity_gate.read().map_err(|_| "登录状态异常")?;
        if self.nas_sales_scope().as_ref() != Some(scope) {
            return Err("请使用原账号连接原服务端，核对同店铺的销售操作".into());
        }
        run()
    }

    pub(crate) fn verify_nas_sales_outcome(
        &self, scope: &NasSalesScope, shop: &str, operation: &str, action: &str, legacy: bool,
    ) -> Result<(), String> {
        let route = if legacy { "receipts" } else { "sales-recovery" };
        let mut url = self.nas.as_ref().ok_or("服务端地址未配置")?
            .join(&format!("/api/v1/operations/workspace/{route}/{operation}"))
            .map_err(|_| "服务端销售恢复地址无效")?;
        url.query_pairs_mut().append_pair("shop_id", shop);
        // 用锁定后的原账号直接查服务端，终态由服务端事务裁决。
        let unknown = "服务端尚未确认原销售操作状态，已保留维护表，请稍后核对";
        let (status, body) = self.transport.nas_request(url, reqwest::Method::GET, None, Some(scope.1.clone()))
            .map_err(|_| unknown)?;
        let data = &body["data"];
        if status != 200 || body["ok"] != true || data["operation_id"] != operation || data["shop_id"] != shop {
            return Err(unknown.into());
        }
        let verified = if legacy {
            data["action"] == "sales_publish" && data["results"].as_array().is_some_and(|rows| {
                let allowed = |row: &Value| matches!(row["status"].as_str(), Some("ready" | "failed" | "advanced"));
                !rows.is_empty() && match action {
                    "commit" => rows.iter().all(|row| row["status"] == "complete"),
                    "rollback" => rows.iter().all(allowed) && rows.iter().any(|row| row["status"] != "ready"),
                    _ => false,
                }
            })
        } else {
            matches!((action, data["outcome"].as_str()),
                ("inspect" | "publish", Some("prepared")) |
                ("commit", Some("complete")) |
                ("rollback", Some("rejected" | "canceled")))
        };
        if verified { Ok(()) } else { Err(unknown.into()) }
    }
    #[cfg(feature = "agent-tools")]
    pub(crate) fn nas_agent_with_actor<T>(
        &self,
        actor: &(String, String),
        publish: impl FnOnce() -> Result<T, diytools_agent_core::AgentError>,
    ) -> Result<T, diytools_agent_core::AgentError> {
        self.transport.with_nas_actor(actor, publish)
    }
    #[cfg(feature = "agent-tools")]
    pub(crate) fn nas_agent_name(&self, actor: &(String,String)) -> Option<String> {
        let member=self.transport.current_member().ok()??;
        (member["uid"]==actor.1&&member["workspaceId"]==actor.0).then(||member["name"].as_str().map(str::to_owned)).flatten()
    }

    #[cfg(feature = "agent-tools")]
    pub(crate) fn nas_agent_read(
        &self,
        route: &str,
        actor: &(String, String),
        source_usage: Option<&Value>,
    ) -> Result<Value, diytools_agent_core::AgentError> {
        use diytools_agent_core::AgentError;
        let base = self.nas.as_ref().ok_or_else(|| AgentError::new("NAS_NOT_CONFIGURED", "服务端地址未配置"))?;
        let (method, url) = nas_route(base, if source_usage.is_some() { "POST" } else { "GET" }, route)
            .ok_or_else(|| AgentError::new("INVALID_PARAMS", "服务端查询路径无效"))?;
        let (status, body) = self.transport.nas_request(url, method,
            source_usage.map(|value| ("application/json".into(), value.to_string().into_bytes())), Some(actor.clone()))
            .map_err(|error| AgentError::new(error.code, "服务端查询失败"))?;
        if status == 200 && body["ok"] == true {
            return Ok(body);
        }
        let code = body["error"].as_str().filter(|s| !s.is_empty() && s.len() <= 64
            && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')).unwrap_or("INVALID_API_RESPONSE");
        Err(AgentError::new(code, "服务端查询失败，请检查账号、店铺权限或服务端连接"))
    }

    fn check_nas_profile(&self) -> Result<(),String>{
        if self.nas_deployment.is_none(){return Ok(());}
        let base=self.nas.as_ref().ok_or("正式服务端地址未配置")?;
        self.transport.check_nas_deployment(base).map_err(|(_,code)|match code{
            "NAS_DEPLOYMENT_MISMATCH"=>"正式服务端部署标识不匹配，请核对独立测试程序的连接配置".into(),
            _=>"暂时无法建立到正式服务端的可信 HTTPS 连接".into(),
        })
    }

    // 原图只能走已配置服务的摘要入口。店铺仅供服务器核权。
    pub(crate) fn nas_image(&self, path: &str, query:Option<&str>) -> Result<(&'static str, Vec<u8>), u16> {
        let base = self.nas.as_ref().filter(|_| self.nas_main).ok_or(404u16)?;
        let name = path.strip_prefix("/images/").ok_or(404u16)?;
        let (hash, extension) = name.split_once('.').ok_or(404u16)?;
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(404);
        }
        let mime = match extension {"png"=>"image/png","jpg"|"jpeg"=>"image/jpeg",_=>return Err(404)};
        let mut url = base.join(path).map_err(|_|404u16)?;
        if let Some(query)=query{
            let (shop,nonce)=query.split_once("&image_request=").map_or((query,None),|(shop,nonce)|(shop,Some(nonce)));
            if !matches!(shop,"shop_id=intel"|"shop_id=gigabyte"|"shop_id=jonsbo")||
                nonce.is_some_and(|nonce|nonce.len()!=36||uuid::Uuid::parse_str(nonce).is_err()){return Err(403);}
            url.set_query(Some(shop));
        }else if cfg!(any(feature="company-nas-client",feature="local-erp-sql")){return Err(403);}
        self.transport.check_nas_deployment(base).map_err(|(status,_)|status)?;
        let bytes = self.transport.nas_image(url, mime)?;
        let signature = if mime=="image/png" { &b"\x89PNG\r\n\x1a\n"[..] } else { &b"\xff\xd8\xff"[..] };
        if !bytes.starts_with(signature) || format!("{:x}",Sha256::digest(&bytes)) != hash { return Err(502); }
        Ok((mime,bytes))
    }
}

pub(crate) fn valid_nas_deployment(id:&str)->bool{
    id.strip_prefix("intel-production-").is_some_and(|value|{
        !value.is_empty()&&value.len()<=31&&!value.starts_with('-')&&!value.ends_with('-')&&
        value.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'-')
    })
}

pub(crate) fn production_nas_endpoint(url:&reqwest::Url)->bool{
    url.port().is_some_and(|port|port>=1024&&port!=18443)&&url.host_str().and_then(|ip|ip.parse::<std::net::Ipv4Addr>().ok()).is_some_and(|ip|ip.is_private())
}

// 试验仍沿用原 URL 作用域，否则旧草稿会丢失。正式同时按端点和服务代号隔离。
fn nas_endpoint_id(url:&reqwest::Url,deployment:Option<&str>)->String{
    let source=match deployment{Some(value)=>format!("{}\0{}",url.as_str(),value),None=>url.as_str().to_owned()};
    format!("{:x}",Sha256::digest(source.as_bytes()))
}

pub(crate) fn nas_base(raw: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(raw).ok()?;
    // 禁止渲染器传入服务器地址；只接受启动时设置的固定 HTTPS 服务入口。
    (url.scheme() == "https" && url.host_str().is_some() && url.username().is_empty() &&
        url.password().is_none() && url.path() == "/" && url.query().is_none() && url.fragment().is_none())
        .then_some(url)
}

// 无窗口原生探针：使用正式相同的证书信任，只访问公开健康路由，不读取账号和工作区。
pub fn run_nas_tls_probe()->Option<i32>{
    let mut args=std::env::args_os().skip(1);
    if args.next().as_deref()!=Some(std::ffi::OsStr::new("--verify-nas-lan-tls")){return None;}
    let result=(||{
        let output=args.next().ok_or("缺少探针输出位置")?;
        if args.next().is_some(){return Err("探针参数无效");}
        let exe=std::env::current_exe().map_err(|_|"无法定位独立程序")?;
        let dir=exe.parent().ok_or("无法定位测试目录")?;
        let pem=fs::read(dir.join("data/nas-ca.pem")).map_err(|_|"缺少独立服务端根证书")?;
        let url=std::env::var("DIYTOOLS_NAS_API_URL").ok().and_then(|value|nas_base(&value)).ok_or("服务端 HTTPS 地址无效")?;
        let probe=crate::cloud_transport::nas_tls_client(&pem).map_err(|_|"CA 无效")?;
        let response=probe.get(url.join("/healthz").map_err(|_|"健康地址无效")?).send();
        let (status,passed)=match response{
            Ok(value)=>{
                let status=value.status().as_u16();
                let body=value.take(4097).bytes().collect::<Result<Vec<_>,_>>().unwrap_or_default();
                let health=serde_json::from_slice::<Value>(&body).unwrap_or_default();
                (Some(status),status==200&&health["ok"]==true&&health["checks"]["process"]==true)
            }
            Err(_)=>(None,false),
        };
        let report=json!({"endpoint":url.as_str(),"caSha256":format!("{:x}",Sha256::digest(&pem)),"httpStatus":status,
            "trustedHttps":passed,"windowCreated":false,"databaseOpened":false,"credentialsRead":false});
        let mut file=fs::OpenOptions::new().create_new(true).write(true).open(output).map_err(|_|"不能新建探针结果")?;
        file.write_all(report.to_string().as_bytes()).map_err(|_|"不能输出探针结果")?;
        Ok(if passed{0}else{2})
    })();
    Some(result.unwrap_or(1))
}

pub(crate) fn nas_route(base: &reqwest::Url, method: &str, route: &str) -> Option<(reqwest::Method, reqwest::Url)> {
    if route.len() > 4096 || route.contains(['\\', '#']) ||
        !route.starts_with("/api/v1/") || route.bytes().any(|x| x.is_ascii_control()) {
        return None;
    }
    let url = base.join(route).ok()?;
    let path = url.path().strip_prefix("/api/v1/")?;
    let parts = path.split('/').collect::<Vec<_>>();
    // 页面只可使用试验业务入口，不能用这个原生命令发送任意同源请求。
    // 详情开关关闭时不开放 IPC，限定店铺、内部键和方法。
    let detail=cfg!(feature="detail-lab") && route.split('?').next()==Some(url.path()) &&
        url.query_pairs().filter(|(k,_)|k=="shop_id").count()==1 &&
        url.query_pairs().any(|(k,v)|k=="shop_id"&&matches!(v.as_ref(),"intel"|"gigabyte"|"jonsbo")) &&
        match (method,parts.as_slice()){
            ("GET",["operations","workspace","detail-maps"])=>true,
            // 只开放同源的人工核验三步，仍由 NAS 每次核权。
            ("PUT",["operations","workspace","detail-maps",id,"inspect"|"approve"|"takeover"])=>
                !id.is_empty() && id.len()<=128 && id.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-')),
            ("GET"|"PUT",["operations","workspace","detail-maps",id] | ["operations","workspace","detail-maps",id,"preset"])=>
                id.len()<=128 && id.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-')),
            _=>false,
        };
    let valid = detail || matches!((method, parts.as_slice()),
        ("GET", ["me"]) |
        ("GET", ["operations", "workspace-index" | "workspace-catalog" | "workspace-source-refs" | "workspace-export-snapshot"]) |
        ("POST", ["operations", "workspace", "configurations" | "link-zone" | "sales-publish" | "import-preview" | "costs" | "settings" | "quotations" | "source-usage"]) |
        ("GET", ["operations", "workspace", "activity"]) |
        ("POST", ["operations", "workspace", "activity", "purge"]) |
        ("GET", ["operations", "workspace", "costs", "sync-preview"]) |
        ("POST", ["operations", "workspace", "profit", "start" | "status" | "history" | "reset"]) |
        ("POST", ["operations", "workspace", "price-history", "list" | "detail" | "day" | "handle"]) |
        ("GET", ["operations", "workspace", "receipts" | "quotations", _]) |
        ("GET", ["operations", "catalog", "sources" | "addons" | "gallery" | "templates" | "shared-sources"]) |
        ("GET", ["operations", "catalog", "sources" | "addons" | "gallery" | "templates" | "receipts" | "shared-sources", _]) |
        // 彻底删除仅开放输出源专用接口，仍由服务端验证归档状态、引用及版本。
        ("POST", ["operations", "catalog", "sources", _, "purge"]) |
        ("POST", ["operations", "catalog", "sources" | "gallery" | "templates" | "shared-sources"]) |
        ("POST", ["operations", "catalog", "sources" | "gallery" | "templates", _, "archive" | "restore" | "copy" | "apply"]) |
        ("PUT", ["operations", "catalog", "sources" | "addons" | "gallery" | "templates" | "shared-sources", _]) |
        ("GET", ["operations", "save-receipts" | "sources" | "costs" | "templates" | "gallery", _]) |
        ("GET", ["operations" | "sales", "configurations"]) |
        ("GET", ["operations" | "sales", "configurations", _]) |
        ("GET", ["operations" | "sales", "configurations", _, "addons"]) |
        ("POST", ["operations", "configurations"]) |
        ("POST", ["operations", "configurations", _, "archive" | "restore"]) |
        ("PUT", ["operations", "configurations", _]) |
        ("PUT", ["operations", "configurations", _, "design"]))
        || matches!((method, parts.as_slice()), ("GET" | "POST", ["operations", "workspace", "sales-recovery", id])
            if uuid::Uuid::parse_str(id).is_ok())
        || (cfg!(feature="dingtalk-project-test") && matches!((method, parts.as_slice()),
            ("GET", ["operations", "workspace", "company-preview"])))
        || (cfg!(feature="dingtalk-project-test") && base.host_str()==Some("127.0.0.1") &&
            matches!((method, parts.as_slice()), ("POST", ["operations", "workspace", "company-sync-simulation"])));
    (valid && url.origin() == base.origin() && parts.iter().all(|p| !p.is_empty()))
        .then(|| (reqwest::Method::from_bytes(method.as_bytes()).ok(), url))
        .and_then(|(method,url)| Some((method?,url)))
}

#[cfg(test)]
#[test]
fn nas_native_routes_only_allow_configured_https_business_methods() {
    assert!(nas_base("http://nas.example/").is_none());
    assert!(nas_base("https://a:b@nas.example/").is_none());
    assert!(nas_base("https://nas.example/path").is_none());
    let base = nas_base("https://nas.example:18443/").unwrap();
    let route = nas_route(&base, "PUT", "/api/v1/operations/configurations/id/design?shop_id=intel").unwrap();
    assert_eq!(route.1.origin(), base.origin());
    let maps="/api/v1/operations/workspace/detail-maps";
    for (suffix,method) in [("","GET"),("/a","GET"),("/a","PUT"),("/a/preset","GET"),("/a/preset","PUT")] {
        assert_eq!(nas_route(&base,method,&format!("{maps}{suffix}?shop_id=intel")).is_some(),cfg!(feature="detail-lab"));
    }
    for (suffix,method) in [("","PUT"),("/a","POST"),("/a/preset/x","GET"),("/a/b","PUT"),("/a%2Fb","GET")] {
        assert!(nas_route(&base,method,&format!("{maps}{suffix}?shop_id=intel")).is_none());
    }
    assert!(nas_route(&base, "GET", "/api/v1/operations/workspace/costs/sync-preview?shop_id=intel").is_some());
    assert!(nas_route(&base, "POST", "/api/v1/operations/workspace/costs/sync-preview").is_none());
    // 只有整链写入口允许通过原生桥。
    assert!(nas_route(&base, "POST", "/api/v1/operations/workspace/link-zone?shop_id=intel").is_some());
    assert!(nas_route(&base, "GET", "/api/v1/operations/workspace/link-zone").is_none());
    // 整链发布只开放精确的 POST 路径。
    assert!(nas_route(&base, "POST", "/api/v1/operations/workspace/sales-publish?shop_id=intel").is_some());
    assert!(nas_route(&base, "GET", "/api/v1/operations/workspace/sales-publish").is_none());
    assert!(nas_route(&base, "POST", "/api/v1/operations/workspace/sales-publish/extra").is_none());
    let recovery = "/api/v1/operations/workspace/sales-recovery/12345678-1234-4123-8123-123456789abc?shop_id=intel";
    assert!(nas_route(&base, "GET", recovery).is_some());
    assert!(nas_route(&base, "POST", recovery).is_some());
    assert!(nas_route(&base, "PUT", recovery).is_none());
    assert!(nas_route(&base, "POST", "/api/v1/operations/workspace/sales-recovery/extra").is_none());
    assert!(nas_route(&base, "POST", "/api/v1/operations/workspace/activity/purge?shop_id=jonsbo").is_some());
    assert!(nas_route(&base, "GET", "/api/v1/operations/workspace/activity/purge").is_none());
    assert!(nas_route(&base, "PUT", "/api/v1/sales/configurations/id").is_none());
    assert!(nas_route(&base, "PUT", "/api/v1/operations/configurations/%2e%2e/me").is_none());
    assert!(nas_route(&base, "POST", "https://outside.example/api/v1/operations/configurations").is_none());
    assert!(nas_route(&base, "GET", "/api/v1//outside.example").is_none());
    assert!(nas_route(&base, "POST", "/api/v1/operations/catalog/sources/id/purge?shop_id=intel").is_some());
    assert!(nas_route(&base, "POST", "/api/v1/operations/catalog/gallery/id/purge").is_none());
    // 模拟商品同步只能使用本机验收服务，正式或远程地址不能运行该入口。
    let sync = "/api/v1/operations/workspace/company-sync-simulation?shop_id=intel";
    let local = nas_base("https://127.0.0.1:18443/").unwrap();
    assert!(nas_route(&base, "POST", sync).is_none());
    assert_eq!(nas_route(&local, "POST", sync).is_some(), cfg!(feature="dingtalk-project-test"));
    assert!(nas_route(&local, "GET", sync).is_none());
}

#[cfg(test)]
#[test]
fn production_nas_endpoint_and_recovery_keys_do_not_overlap_trial() {
    let trial=nas_base("https://192.168.201.10:18443/").unwrap();
    let formal=nas_base("https://192.168.201.10:19443/").unwrap();
    let wrong=nas_base("https://example.invalid:19443/").unwrap();
    assert!(!production_nas_endpoint(&trial)&&!production_nas_endpoint(&wrong)&&production_nas_endpoint(&formal));
    assert_eq!(nas_endpoint_id(&trial,None),format!("{:x}",Sha256::digest(trial.as_str().as_bytes())));
    assert!(valid_nas_deployment("intel-production-v1")&&!valid_nas_deployment("intel-production-v1\n"));
    assert_ne!(nas_endpoint_id(&formal,Some("intel-production-v1")),nas_endpoint_id(&formal,Some("intel-production-v2")));
    assert_ne!(nas_endpoint_id(&formal,Some("intel-production-v1")),nas_endpoint_id(&trial,None));
}

// 窗口身份由 Tauri 提供；取消命令不能等待业务请求持有的身份锁。
#[tauri::command]
pub fn nas_cancel_startup(
    window: tauri::WebviewWindow,
    startup_id: String,
    runtime: tauri::State<'_, Arc<CloudRuntime>>,
) {
    if let Ok(id) = uuid::Uuid::parse_str(&startup_id) {
        runtime.startup_reads.cancel(window.label(), id);
    }
}

fn startup_read_allowed(method: &reqwest::Method, path: &str) -> bool {
    method == reqwest::Method::GET && matches!(path,
        "/api/v1/me" | "/api/v1/operations/workspace-index" | "/api/v1/operations/workspace-catalog")
}

#[test]
fn nas_startup_only_allows_three_gets() {
    for path in ["/api/v1/me", "/api/v1/operations/workspace-index", "/api/v1/operations/workspace-catalog"] {
        assert!(startup_read_allowed(&reqwest::Method::GET, path));
        assert!(!startup_read_allowed(&reqwest::Method::POST, path));
    }
    assert!(!startup_read_allowed(&reqwest::Method::GET, "/api/v1/operations/workspace/activity"));
    assert!(!startup_read_allowed(&reqwest::Method::PUT, "/api/v1/operations/configurations/1"));
}

#[tauri::command]
// 由固定 NAS 入口承接试验配置操作，响应、凭据和异常经过原生边界。
pub async fn nas_native_request(
    window: tauri::WebviewWindow,
    startup_id: Option<String>,
    method: String,
    route: String,
    body: Option<String>,
    expected_actor: Option<(String, String)>,
    runtime: tauri::State<'_, Arc<CloudRuntime>>,
) -> Result<ApiResponse, String> {
    let runtime = Arc::clone(runtime.inner());
    if cfg!(feature="ff07-company-trial") {
        return Ok(if startup_id.is_none() && method=="GET" && route=="/settings" && body.is_none() {
            response(200,json!({"ff07_trial":true}))
        } else { response(403,json!({"error":"FF07_NO_NAS_ACCESS"})) });
    }
    if startup_id.is_none() && method == "GET" && route == "/settings" {
        let endpoint_id = runtime.nas.as_ref().map(|url|if cfg!(feature="company-inventory-test") {
            "cq360-inventory-readonly-local".into()
        } else if cfg!(feature="dingtalk-project-test") {
            "dingtalk-project-test-local".into()
        } else {nas_endpoint_id(url,runtime.nas_deployment.as_deref())});
        let settings=json!({"configured":runtime.nas.is_some(),"endpoint_id":endpoint_id,"main_editor":runtime.nas_main,"deployment_id":runtime.nas_deployment,"local_erp_sql":cfg!(feature="local-erp-sql"),"acceptance":cfg!(any(feature="nas-acceptance",feature="company-nas-pilot")),"dingtalk_test":cfg!(feature="dingtalk-project-test"),"company_erp":cfg!(all(feature="company-shipment-sync",not(any(feature="company-nas-pilot",feature="ff07-company-trial",feature="dingtalk-project-test")))),"company_inventory":cfg!(feature="company-inventory-test"),"company_local_edits":cfg!(feature="company-workbench-acceptance"),"company_nas":cfg!(feature="company-nas-client")});
        #[cfg(feature="company-inventory-test")]
        let settings={
            let mut isolated=settings;
            isolated["shop_short_names"]=crate::company_runtime::labels();
            isolated
        };
        let settings=if runtime.saved_sku_audit_read_only() {
            let mut read_only=settings;
            read_only["saved_sku_audit_read_only"]=true.into();
            read_only
        } else { settings };
        return Ok(response(200,settings));
    }
    #[cfg(feature="company-inventory-test")]
    if startup_id.is_none() && method=="GET" && route=="/test-company-groups" && body.is_none() {
        return tauri::async_runtime::spawn_blocking(move||match runtime.transport.company_visible_groups(){
            Ok(value)=>response(200,value),
            Err(error)=>{let (status,value)=error.into_response();response(status,value)}
        }).await.map_err(|_|"未能读取授权项目组".into());
    }
    #[cfg(feature="dingtalk-project-test")]
    if let Some(value)=route.strip_prefix("/test-permission/") {
        let Some((shop,right))=value.split_once('/') else {return Ok(response(400,json!({"error":"INVALID_REQUEST"})));};
        let right=match right {"cost"=>"cost","export"=>"export","sync"=>"sync",_=>""};
        if method!="GET"||right.is_empty()||!matches!(shop,"intel"|"gigabyte"|"jonsbo"){
            return Ok(response(400,json!({"error":"INVALID_REQUEST"})));
        }
        return Ok(match require_test_permission(runtime,shop.into(),right).await{
            Ok(())=>response(200,json!({"ok":true})),
            Err(_)=>response(403,json!({"error":"FORBIDDEN"})),
        });
    }
    let rejected = |status, code| Ok(response(status, json!({"ok":false,"error":code})));
    if startup_id.is_none() && method == "GET" && route == "/sales-recovery-context" && body.is_none() {
        // 供启动页定位本人本机记录，不授予店铺权限。查询原操作仍须经 NAS 鉴权。
        let Some((endpoint_id, actor)) = runtime.nas_sales_scope() else {
            return rejected(401, "UNAUTHENTICATED");
        };
        return Ok(response(200, json!({"endpoint_id":endpoint_id,"deployment_id":runtime.nas_deployment,"actor":actor})));
    }
    let Some(base) = &runtime.nas else { return rejected(400, "NAS_NOT_CONFIGURED"); };
    let Some((method, url)) = nas_route(base, &method, &route) else { return rejected(400, "INVALID_REQUEST"); };
    if let Err(error) = runtime.transport.check_saved_sku_audit_request(&method, body.is_some()) {
        let (status, value) = error.into_response();
        return Ok(response(status, value));
    }
    if (method == reqwest::Method::GET) != body.is_none() ||
        body.as_ref().is_some_and(|s| s.len() > 1024 * 1024) ||
        ((method != reqwest::Method::GET || url.path().starts_with("/api/v1/operations/workspace/sales-recovery/"))
            && expected_actor.is_none()) {
        return rejected(400, "INVALID_REQUEST");
    }
    // 入队前即登记，取消可早于阻塞线程取得身份锁；守卫随线程结束自动释放。
    let startup = if let Some(id) = startup_id {
        if !startup_read_allowed(&method, url.path()) { return rejected(400, "INVALID_REQUEST"); }
        let Ok(id) = uuid::Uuid::parse_str(&id) else { return rejected(400, "INVALID_REQUEST"); };
        match runtime.startup_reads.register(window.label(), id) {
            Ok(entry) => Some(entry),
            Err("REQUEST_CANCELLED") => return rejected(499, "REQUEST_CANCELLED"),
            Err(code) => return rejected(400, code),
        }
    } else { None };
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(_identity) = runtime.identity_gate.read() else {
            return response(503, json!({"ok":false,"error":"NETWORK_OR_RESPONSE_ERROR"}));
        };
        let result = if let Some((_registration, cancel)) = startup {
            runtime.transport.nas_startup_get(url, expected_actor, cancel)
        } else {
            runtime.transport.nas_request(url, method, body.map(|s|("application/json".into(),s.into_bytes())), expected_actor)
        };
        match result {
            Ok((status, value)) => response(status, value),
            Err(error) => {
                let (status, value) = error.into_response();
                response(status, value)
            }
        }
    }).await.map_err(|_| "服务端原生请求异常".into())
}

#[tauri::command]
// 原图通过固定 NAS 上传路由发送原始字节；登录令牌和目标地址不交给前端。
pub async fn nas_upload_request(
    mime: String,
    shop_id: Option<String>,
    operation_id: String,
    base64: String,
    expected_actor: (String,String),
    sample_scope: Option<String>,
    runtime: tauri::State<'_, Arc<CloudRuntime>>,
) -> Result<ApiResponse, String> {
    use base64::Engine;
    const LIMIT: usize=24*1024*1024;
    let runtime=Arc::clone(runtime.inner());
    if let Err(error) = runtime.transport.check_saved_sku_audit_request(&reqwest::Method::POST, true) {
        let (status, value) = error.into_response();
        return Ok(response(status, value));
    }
    let Some(base)=runtime.nas.as_ref().filter(|_|runtime.nas_main) else {
        return Ok(response(403,json!({"ok":false,"error":"NAS_NOT_CONFIGURED"})));
    };
    // 本机只允许固定店铺；当前账号能否上传仍由 NAS 服务核验。
    let shop = shop_id.as_deref().unwrap_or("intel");
    if !matches!(shop,"intel"|"gigabyte"|"jonsbo") || !matches!(mime.as_str(),"image/png"|"image/jpeg") || operation_id.len()!=36||
        uuid::Uuid::parse_str(&operation_id).is_err() || base64.len()>LIMIT.div_ceil(3)*4 {
        return Ok(response(400,json!({"ok":false,"error":"INVALID_IMAGE"})));
    }
    let mut url=base.join("/api/v1/operations/catalog/assets").map_err(|_|"服务端图片地址无效")?;
    url.query_pairs_mut().append_pair("shop_id",shop).append_pair("operation_id",&operation_id);
    if let Some(scope)=sample_scope {
        // 只有完整试用版的回环上传可携带副本范围，正式服务不能收到这个参数。
        if !cfg!(feature="company-workbench-acceptance")||url.host_str()!=Some("127.0.0.1")||scope.len()!=64||
            !scope.bytes().all(|c| c.is_ascii_digit()||(b'a'..=b'f').contains(&c)) {
            return Ok(response(400,json!({"ok":false,"error":"INVALID_REQUEST"})));
        }
        url.query_pairs_mut().append_pair("sample_scope",&scope);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(_identity)=runtime.identity_gate.read() else {
            return response(503,json!({"ok":false,"error":"NETWORK_OR_RESPONSE_ERROR"}));
        };
        let Ok(bytes)=base64::engine::general_purpose::STANDARD.decode(base64) else {
            return response(400,json!({"ok":false,"error":"INVALID_IMAGE"}));
        };
        if bytes.is_empty()||bytes.len()>LIMIT {return response(400,json!({"ok":false,"error":"INVALID_IMAGE"}));}
        match runtime.transport.nas_request(url,reqwest::Method::POST,Some((mime,bytes)),Some(expected_actor)){
            Ok((status,value))=>response(status,value),
            Err(error)=>{
                let (status,value)=error.into_response();
                response(status,value)
            },
        }
    }).await.map_err(|_|"服务端图片请求异常".into())
}

#[tauri::command]
// 独立 NAS 启动的账号入口只保留原认证动作，不装配或调用本机工作区和旧同步检查点。
pub async fn nas_identity_request(
    app: tauri::AppHandle,
    action: String,
    payload_json: String,
    runtime: tauri::State<'_, Arc<CloudRuntime>>,
) -> Result<ApiResponse, String> {
    let _price_window = if matches!(action.as_str(),"login"|"resume"|"logout"|"dingtalk.logout") {
        let guard = crate::price_window::prepare_close(&app).await?;
        // 清除旧账号的任务和未执行的浮出请求。
        if matches!(action.as_str(), "logout" | "dingtalk.logout" | "login") {
            crate::floating_tasks_window::destroy(&app);
        }
        Some(guard)
    } else { None };
    let runtime = Arc::clone(runtime.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let authenticate = || -> Result<Value,String> {
            if !runtime.nas_main { return Err("当前不是服务端主工作区".into()); }
            if payload_json.len()>16*1024 { return Err("登录请求过大".into()); }
            let payload = parse_payload(&payload_json)?;
            #[cfg(feature="dingtalk-project-test")]
            if action.starts_with("dingtalk.") {
                return runtime.dingtalk(&app,&action,&payload);
            }
            if cfg!(feature="company-inventory-test") {
                return Err("本联调版仅接受本次公司员工授权".into());
            }
            #[cfg(feature="company-nas-client")]
            if !matches!(action.as_str(),"status"|"logout"){
                return Err("当前内网程序使用公司员工扫码".into());
            }
            match action.as_str() {
                "status"=>Ok(json!({"session":runtime.transport.status()?})),
                "login"=>{
                    let _gate = runtime.identity_gate.write().map_err(|_|"登录状态异常")?;
                    runtime.check_nas_profile()?;
                    runtime.transport.login_with_remember(payload["username"].as_str().ok_or("请输入账号")?,
                        payload["password"].as_str().ok_or("请输入密码")?,payload["remember"].as_bool().unwrap_or(false))
                }
                "resume"=>{
                    let _gate = runtime.identity_gate.write().map_err(|_|"登录状态异常")?;
                    runtime.check_nas_profile()?;
                    runtime.transport.resume()
                }
                "logout"=>{
                    // 等原账号的维护表终态核验完成后再切换会话。
                    let _gate = runtime.identity_gate.write().map_err(|_|"登录状态异常")?;
                    #[cfg(feature="company-nas-client")]
                    runtime.transport.company_cancel(None)?;
                    runtime.transport.logout()
                },
                _=>Err("服务端模式不允许旧同步操作".into()),
            }
        };
        match authenticate(){Ok(value)=>response(200,value),Err(message)=>response(400,json!({"error":message}))}
    }).await.map_err(|_| "服务端登录请求异常".into())
}

// 定位用的货号必须与建源规则一致。游标沿用原分页协议，两种过滤不能混用。
#[cfg(all(feature="company-shipment-sync",not(any(feature="company-nas-pilot",feature="ff07-company-trial",feature="dingtalk-project-test"))))]
fn valid_formal_inventory_query(after: Option<&str>, goods_id: Option<&str>, full: bool) -> bool {
    let digits = |id: &str| (1..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit());
    match (after, goods_id) {
        (None, None) => true,
        (Some(cursor), None) => !full && digits(cursor),
        (None, Some(id)) => !full && digits(id) && !id.starts_with('0'),
        (Some(_), Some(_)) => false,
    }
}

// 正式版仅开放授权店铺的 ERP 预览。前端不接触令牌、证书或主机地址。
#[tauri::command]
pub async fn cq360_inventory_page(
    runtime: tauri::State<'_, Arc<CloudRuntime>>, shop: String, after: Option<String>, goods_id: Option<String>, group: Option<String>, full: Option<bool>,
    erp_preview: Option<bool>,
) -> Result<ApiResponse, String> {
    #[cfg(feature = "dingtalk-project-test")]
    {
        let runtime = Arc::clone(runtime.inner());
        tauri::async_runtime::spawn_blocking(move || {
            let full=full.unwrap_or(false);
            if full && (after.is_some()||goods_id.is_some()) || after.is_some()&&goods_id.is_some(){
                return response(400,json!({"error":"INVALID_INVENTORY_REQUEST"}));
            }
            let filter = goods_id.as_deref().map(|id|("eq",id)).or_else(||after.as_deref().map(|id|("gt",id)));
            let reply = runtime.transport.test_inventory_page(&shop, filter, group.as_deref(), full, erp_preview.unwrap_or(false));
            let (status, body) = reply.unwrap_or_else(|error| error.into_response());
            response(status, body)
        }).await.map_err(|_| "库存请求未完成".into())
    }
    // 正式工作台的货号点查沿用 ERP 预览投影和前后核权，不接受自选项目组或组合过滤。
    #[cfg(all(feature="company-shipment-sync",not(any(feature="company-nas-pilot",feature="ff07-company-trial",feature="dingtalk-project-test"))))]
    {
        if erp_preview != Some(true) || group.is_some()
            || !matches!(shop.as_str(),"intel"|"gigabyte"|"jonsbo")
            || !valid_formal_inventory_query(after.as_deref(), goods_id.as_deref(), full.unwrap_or(false)) {
            return Ok(response(400,json!({"error":"INVALID_INVENTORY_REQUEST"})));
        }
        let runtime=Arc::clone(runtime.inner());
        if runtime.saved_sku_audit_read_only() || !runtime.nas_main {
            return Ok(response(403,json!({"error":"FORBIDDEN"})));
        }
        tauri::async_runtime::spawn_blocking(move || {
            let filter=goods_id.as_deref().map(|id|("eq",id)).or_else(||after.as_deref().map(|id|("gt",id)));
            let reply=runtime.transport.company_inventory_page(&shop,filter,None,full.unwrap_or(false),true);
            let (status,body)=reply.unwrap_or_else(|error|error.into_response());
            response(status,body)
        }).await.map_err(|_|"公司库存读取失败".into())
    }
    #[cfg(not(any(feature="dingtalk-project-test",all(feature="company-shipment-sync",not(any(feature="company-nas-pilot",feature="ff07-company-trial",feature="dingtalk-project-test"))))))]
    {
        let _ = (runtime, shop, after, goods_id, group, full, erp_preview);
        Ok(response(404, json!({"error":"NOT_FOUND"})))
    }
}

// 独立预留的点查入口。默认构建在检查会话前结束，不会触发换票或公司请求。
#[tauri::command]
pub async fn cq360_accounting_cost(
    runtime: tauri::State<'_, Arc<CloudRuntime>>, shop: String, goods_id: String, group: Option<String>,
) -> Result<ApiResponse, String> {
    #[cfg(feature = "company-accounting-interface")]
    {
        let runtime = Arc::clone(runtime.inner());
        tauri::async_runtime::spawn_blocking(move || {
            let reply = runtime.transport.company_accounting_cost(&shop, &goods_id, group.as_deref());
            let (status, body) = reply.unwrap_or_else(|error| error.into_response());
            response(status, body)
        }).await.map_err(|_| "公司核算成本请求未完成".into())
    }
    #[cfg(not(feature = "company-accounting-interface"))]
    {
        let _ = (runtime, shop, goods_id, group);
        Ok(response(404, json!({"error":"NOT_FOUND"})))
    }
}

fn response(status: u16, value: Value) -> ApiResponse {
    ApiResponse {
        status,
        body: value.to_string(),
    }
}

#[cfg(feature="dingtalk-project-test")]
pub(crate) async fn require_test_permission(runtime: Arc<CloudRuntime>,shop:String,right:&'static str)->Result<(),String>{
    if cfg!(all(feature="company-inventory-test", not(feature="company-workbench-acceptance"))) {
        return Err("公司联调仅提供库存只读查询".into());
    }
    tauri::async_runtime::spawn_blocking(move||{
        let _read=runtime.identity_gate.read().map_err(|_|"权限核验状态异常")?;
        #[cfg(feature="company-workbench-acceptance")]
        {
            let (_, token, _) = runtime.transport.company_sample_access(None)
                .map_err(|_| "员工权限暂无法核验")?;
            return runtime.transport.test_request("capability",&json!({"shop":shop,"right":right}),Some(&token)).map(|_|());
        }
        #[cfg(not(feature="company-workbench-acceptance"))]
        runtime.transport.test_request("capability",&json!({"shop":shop,"right":right}),None).map(|_|())
    }).await.map_err(|_|"权限核验异常")?
}

#[cfg(feature="company-employee-auth")]
impl CloudRuntime {
    pub(crate) fn company_begin(&self,id:uuid::Uuid)->Result<(),String>{
        self.transport.company_begin(id)
    }
    pub(crate) fn company_start(&self,id:uuid::Uuid)->Result<reqwest::Url,String>{
        #[cfg(feature="company-nas-client")]
        self.check_nas_profile()?;
        self.transport.company_start(id)
    }
    pub(crate) fn company_cancel(&self,id:Option<uuid::Uuid>)->Result<Option<Value>,String>{
        self.transport.company_cancel(id)
    }
    pub(crate) fn company_view_active(&self,id:uuid::Uuid)->bool{
        self.transport.company_view_active(id)
    }
    pub(crate) fn company_current(&self,id:uuid::Uuid)->bool{
        self.transport.company_current(id)
    }
    pub(crate) fn company_callback(&self,id:uuid::Uuid,url:reqwest::Url)->Result<Option<Value>,String>{
        self.transport.company_complete(id,url)
    }
    pub(crate) fn company_login_status(&self,action:&str)->Result<Value,String>{
        // 只读补查本轮异常的十个货号。跨店同货号逐店核权，不返回库存、成本或凭据。
        #[cfg(feature="ff07-company-trial")]
        if action=="shipment-names" {
            let mut results=Vec::new();
            for (shop,id) in [
                ("intel","399658"),("intel","143909"),("intel","143910"),
                ("intel","437454"),("intel","194328"),("intel","194329"),("intel","436142"),
                ("gigabyte","423466"),("jonsbo","143909"),("jonsbo","170423"),("jonsbo","438234")
            ] {
                let reply=self.transport.company_inventory_page(shop,Some(("eq",id)),None,false,false);
                let (status,body)=reply.unwrap_or_else(|e|e.into_response());
                let rows=body["rows"].as_array();
                let name=match rows.map(Vec::as_slice) {
                    Some([row]) if status==200 && row["goods_id"]==id && body["range"]=="0-0/1" =>
                        row["商品名称"].as_str().unwrap_or_default(),
                    _=>""
                };
                results.push(json!([shop,id,status,body["range"],name,body["rows"][0]["同步时间"],body["error"]]));
            }
            if let Some(dir)=std::env::var_os("DIYTOOLS_SHIPMENT_DIR"){
                std::fs::write(std::path::PathBuf::from(dir).join("erp.json"),json!(results).to_string()).map_err(|_|"原名结果未保存")?;
            }
            return Ok(json!({"names":results}));
        }
        #[cfg(feature="ff07-company-trial")]
        if matches!(action,"shipment-check"|"shipment-submit"|"check-spus"|"ff07-preflight"|"ff07-submit"|"ff07-readback") {
            return self.ff07.run(&self.transport,action);
        }
        match action{
            "verify"=>self.transport.personal_verify(),
            "logout"=>{
                self.transport.company_cancel(None)?;
                self.transport.logout()?;
                #[cfg(feature="company-inventory-test")]
                self.transport.clear_company_sample();
                Ok(json!({"status":"idle"}))
            }
            _=>Err("无效的公司员工操作".into()),
        }
    }

}

#[cfg(feature="dingtalk-project-test")]
impl CloudRuntime {
    fn dingtalk(&self,app:&tauri::AppHandle,action:&str,payload:&Value)->Result<Value,String>{
        #[cfg(not(feature="company-inventory-test"))]
        use tauri::Manager;
        #[cfg(feature="company-inventory-test")]
        {
            let _ = (app,payload);
            return match action {
                "dingtalk.verify"=>self.transport.personal_verify(),
                "dingtalk.cancel"=>{ self.transport.company_cancel(None)?; Ok(json!({"status":"idle"})) },
                "dingtalk.logout"=>{
                    self.transport.company_cancel(None)?;
                    self.transport.logout()?;
                    self.transport.clear_company_sample();
                    Ok(json!({"status":"idle"}))
                }
                _=>Err("公司联调版没有模拟授权操作".into()),
            };
        }
        #[cfg(not(feature="company-inventory-test"))]
        {
        // 定时核权不占独占写锁。业务请求可并发进入，由换票门合并续期。
        let _gate=if matches!(action,"dingtalk.verify"|"dingtalk.metrics"|"dingtalk.certificate") {None}
            else {Some(self.identity_gate.write().map_err(|_|"登录状态异常")?)};
        let secret=crate::nas_acceptance::launch_secret()?;
        let status=|value:&str|json!({"status":value});
        let cancel=|id:&str|self.transport.test_request("cancel",&json!({"id":id}),Some(secret));
        let permissions=||self.transport.personal_verify();
        match action {
            "dingtalk.start"=>{
                let mut attempt=self.dingtalk_attempt.lock().map_err(|_|"授权状态异常")?;
                if self.transport.status()?["remembered"]==true { return Err("请先退出当前会话".into()); }
                if let Some(id)=attempt.as_ref(){cancel(id)?;}
                *attempt=None;
                let channel=payload["channel"].as_str().unwrap_or("scan");
                let mut reply=self.transport.test_request("start",&json!({"channel":channel}),Some(secret))?;
                let id=reply.as_object_mut().and_then(|object|object.remove("id"))
                    .and_then(|value|value.as_str().map(str::to_owned)).ok_or("模拟授权请求无效")?;
                *attempt=Some(id);
                Ok(reply)
            }
            "dingtalk.scan"|"dingtalk.confirm"|"dingtalk.cancel"|"dingtalk.fail"=>{
                // 页面只能操作原生当前尝试。凭据和尝试 ID 均不返回页面。
                let mut attempt=self.dingtalk_attempt.lock().map_err(|_|"授权状态异常")?;
                let Some(id)=attempt.as_ref() else{return Ok(status("idle"));};
                let command=action.trim_start_matches("dingtalk.");
                let value=self.transport.test_request(command,&json!({"id":id,"employee":payload["employee"]}),Some(secret))?;
                let phase=value["status"].as_str().ok_or("授权状态无效")?;
                if !matches!(phase,"waiting"|"scanned"|"desktop-confirm"){*attempt=None;}
                if phase=="verified" {
                    return self.transport.personal_accept(&value);
                }
                Ok(value)
            }
            "dingtalk.verify"=>{
                let result=permissions();
                if let Some(window)=app.get_webview_window("price-profit") {
                    let shop=crate::price_window::price_window_shop(app.state()).ok().flatten();
                    let allowed=shop.is_some_and(|id|result.as_ref().ok().and_then(|access|
                        access["shops"][id].as_array()).is_some_and(|rights|rights.iter().any(|right|right=="cost")));
                    if !allowed {
                        use tauri::Emitter;
                        // 先遮住失权窗口，给已排队的本机草稿写入留出时间。
                        let _=window.hide();
                        let _=window.emit_to("price-profit","price-profit:permission-lost",());
                        tauri::async_runtime::spawn(async move{
                            tokio::time::sleep(Duration::from_millis(1200)).await;
                            let _=window.destroy();
                        });
                    }
                }
                result
            }
            "dingtalk.trace"=>self.transport.test_request("trace",&json!({}),None),
            "dingtalk.metrics"=>self.transport.test_request("metrics",&json!({}),Some(secret)),
            "dingtalk.certificate"=>self.transport.test_request("certificate",&json!({}),Some(secret)),
            "dingtalk.employee-status"=>self.transport.test_request("employee-status",payload,None),
            "dingtalk.scenario"=>{
                if matches!(payload["kind"].as_str(),Some("revoke"|"expire"|"group"|"disable"))&&
                    permissions()?["employeeId"]!=payload["employee"] {
                    return Err("只能演练本人会话和店铺权限".into());
                }
                self.transport.test_request("scenario",payload,Some(secret))
            }
            "dingtalk.logout"=>{
                let id=self.dingtalk_attempt.lock().map_err(|_|"授权状态异常")?.take();
                self.transport.logout()?;
                if let Some(id)=id{let _=cancel(&id);}
                if let Some(window)=app.get_webview_window("price-profit") {let _=window.destroy();}
                Ok(status("idle"))
            }
            _=>Err("无法识别的模拟授权操作".into()),
        }
        }
    }
}
fn nas_workbench_operator(me: &Value, shop: Option<&str>, configuration_writes: bool) -> bool {
    me["shops"].as_array().is_some_and(|rows| rows.iter().any(|row| {
        let Some(id) = row["shop_id"].as_str() else { return false; };
        if !matches!(id, "intel" | "gigabyte" | "jonsbo") || shop.is_some_and(|expected| id != expected)
            || row["role"] != "operations" {
            return false;
        }
        let capabilities = match me.get("shop_capabilities") {
            Some(map) => &map[id],
            None if id == "intel" => me,
            None => return false,
        };
        capabilities[if configuration_writes { "configuration_writes" } else { "workspace_writes" }] == true
    }))
}

// 原生业务命令按当前会话核验身份、目标店铺和所需权限，不信任页面自报角色。
async fn verify_nas_operator(runtime: Arc<CloudRuntime>, actor: Option<(String,String)>, shop: Option<String>, configuration_writes: bool) -> Result<(),String>{
    tauri::async_runtime::spawn_blocking(move ||{
        let _gate=runtime.identity_gate.read().map_err(|_|"登录状态异常")?;
        let actor=actor.or_else(||runtime.transport.nas_actor()).ok_or("请先登录工作台运营账号")?;
        let target=runtime.nas.as_ref().filter(|_|runtime.nas_main).ok_or("当前不是服务端工作区")?.join("/api/v1/me")
            .map_err(|_|"服务端地址无效")?;
        let (status,me)=runtime.transport.nas_request(target,reqwest::Method::GET,None,Some(actor.clone()))
            .map_err(|_|"请核对当前服务端运营身份")?;
        if status!=200||me["uid"].as_str()!=Some(actor.1.as_str())||me["workspace_id"].as_str()!=Some(actor.0.as_str())||
            !nas_workbench_operator(&me,shop.as_deref(),configuration_writes) {
            return Err("原账号已变化或没有工作台运营权限".into());
        }
        Ok(())
    }).await.map_err(|_|"服务端身份核验异常")?
}

async fn verify_nas_reader(runtime: Arc<CloudRuntime>, actor: (String,String), shop: String) -> Result<(),String>{
    verify_nas_operator(runtime,Some(actor),Some(shop),false).await
}

pub(crate) async fn require_erp_matching_operator(runtime: Arc<CloudRuntime>) -> Result<(),String>{
    if runtime.nas_main {
        verify_nas_operator(runtime,None,None,false).await?;
    }
    Ok(())
}

pub(crate) async fn require_lite_maintenance_operator(runtime: Arc<CloudRuntime>, shop: &str) -> Result<(),String>{
    if cfg!(feature = "company-workbench-acceptance") {
        return Err("完整测试版不绑定或写入正式维护表".into());
    }
    if runtime.nas_main {
        verify_nas_operator(runtime,None,Some(shop.to_owned()),true).await?;
    }
    Ok(())
}

pub(crate) async fn require_lite_sales_operator(
    runtime: Arc<CloudRuntime>, shop: &str,
) -> Result<NasSalesScope, String> {
    if cfg!(feature = "company-workbench-acceptance") {
        return Err("完整测试版不连接销售端".into());
    }
    let scope = runtime.nas_sales_scope().ok_or("请先登录服务端工作台运营账号")?;
    verify_nas_operator(runtime, Some(scope.1.clone()), Some(shop.to_owned()), true).await?;
    Ok(scope)
}

#[tauri::command]
pub async fn nas_erp_read(
    kind: String,
    shop_id: Option<String>,
    goods_ids: Vec<String>,
    connection: Option<Value>,
    require_sync_snapshot: Option<bool>,
    expected_actor: (String,String),
    runtime: tauri::State<'_, Arc<CloudRuntime>>,
    worker: tauri::State<'_, crate::erp_session::ErpSessionState>,
) -> Result<ApiResponse,String>{
    read_erp_for_actor(kind,shop_id,goods_ids,connection,require_sync_snapshot,expected_actor,
        Arc::clone(runtime.inner()),worker.inner()).await
}

// 登录、范围和读后复核与 IPC 共用同一入口，隔离验收不注入固定身份或伪造查询结果。
async fn read_erp_for_actor(
    kind:String,shop_id:Option<String>,goods_ids:Vec<String>,connection:Option<Value>,
    require_sync_snapshot:Option<bool>,expected_actor:(String,String),
    runtime:Arc<CloudRuntime>,worker:&crate::erp_session::ErpSessionState,
)->Result<ApiResponse,String>{
    // 只开放固定只读查询和原生文件选择；英特尔对外报价表不用于其他店铺。
    let shop=shop_id.unwrap_or_else(||"intel".into());
    // 共用同步用三店成本并集，本机读取器仍按明确货号过滤结果。
    let max_goods=if matches!(kind.as_str(),"erp"|"erp-saved"|"erp-form"|"tax-read"){100000}else{5000};
    if !matches!(shop.as_str(),"intel"|"gigabyte"|"jonsbo")||(kind=="quote-file"&&shop!="intel")||
        !matches!(kind.as_str(),"erp"|"erp-saved"|"erp-status"|"erp-clear"|"erp-form"|"erp-catalog"|"tax-file"|"tax-status"|"tax-choose"|"tax-read"|"tax-current"|"quote-file")||
        matches!(kind.as_str(),"erp-form"|"tax-read")!=connection.is_some()||goods_ids.len()>max_goods||
        (kind=="erp-catalog"&&!goods_ids.is_empty())||
        goods_ids.iter().any(|id|id.is_empty()||id.len()>20||!id.bytes().all(|c|c.is_ascii_digit())) {
        return Err("ERP 查询范围无效".into());
    }
    #[cfg(feature="company-workbench-acceptance")]
    {
        // 验收版真实 ERP 走独立库存桥接。原生成本表入口仅启动只读文件读取器。
        if !matches!(kind.as_str(),"tax-status"|"tax-choose"|"tax-current"|"tax-read"|"quote-file") {
            return Err("测试版 ERP 库存通过公司视图读取".into());
        }
        require_test_permission(Arc::clone(&runtime),shop.clone(),"cost").await?;
    }
    #[cfg(all(feature="dingtalk-project-test", not(feature="company-workbench-acceptance")))]
    if kind!="erp-catalog" {
        // 测试版所有 ERP 快照来自合成数据，禁止选择正式凭据或启动外部工作进程。
        let transport=runtime.transport.clone();
        let actor=expected_actor.clone();
        let read_shop=shop.clone();
        return tauri::async_runtime::spawn_blocking(move||{
            if transport.nas_actor().as_ref()!=Some(&actor){return Err("测试登录已切换".into());}
            transport.test_request("capability",&json!({"shop":read_shop,"right":"sync"}),None)?;
            let rows=crate::nas_acceptance::erp_catalog().into_iter()
                .filter(|row|goods_ids.is_empty()||row["goodsId"].as_str().is_some_and(|id|goods_ids.iter().any(|x|x==id)))
                .collect::<Vec<_>>();
            Ok(response(200,json!({"ok":true,"complete":true,"total":rows.len(),"rows":rows,"saved":true})))
        }).await.map_err(|_|"模拟 ERP 查询失败")?;
    }
    verify_nas_reader(Arc::clone(&runtime),expected_actor.clone(),shop.clone()).await?;
    #[cfg(feature="nas-acceptance")]
    if kind=="erp-catalog" {
        // 独立验收版的候选来自合成 ERP，实际建源仍提交本包的 NAS 事务。
        let rows=crate::nas_acceptance::erp_catalog();
        return Ok(response(200,json!({"ok":true,"complete":true,"total":rows.len(),"rows":rows})));
    }
    let scope_data=(runtime.nas.as_ref().map(|url|url.as_str()),runtime.nas_deployment.as_deref(),&expected_actor);
    // 英特尔保留既有连接范围；新店独立存储连接与所选工作簿。
    let scope_bytes=if shop=="intel" { serde_json::to_vec(&scope_data) } else { serde_json::to_vec(&(scope_data,&shop)) };
    let scope=format!("{:x}",Sha256::digest(scope_bytes.map_err(|_|"本机连接范围无效")?));
    if matches!(kind.as_str(),"erp-status"|"erp-clear") {
        let action=if kind=="erp-status"{"sql_credentials_status"}else{"sql_credentials_clear"};
        let value=worker.nas_form_request(&scope,json!({"action":action})).await?;
        verify_nas_reader(runtime,expected_actor,shop.clone()).await?;
        return Ok(response(200,json!({"ok":true,"saved":value["saved"]==true,"settings":value["settings"]})));
    }
    let tax_preference=||worker.nas_scope_dir(&scope).map(|directory|directory.join("cost-workbook.json"));
    let local_book = || -> Result<NasCostWorkbook,String> {
        let preference=tax_preference()?;
        let mut book=nas_cost_preference(&preference)?;
        if cfg!(feature="company-workbench-acceptance") && book.path.is_none() {
            // 装包时从正式成本表只读拷贝；默认从包内读取，使用现有 M/Z 列。
            let root=std::env::current_exe().map_err(|_|"找不到测试程序")?;
            let file=root.parent().ok_or("找不到测试目录")?
                .join("验收服务/fixture/主机成本表V2新_修复版.xlsb");
            // 仅使用验收目录中配套的成本样本。
            if file.is_file(){book.path=Some(file);}
        }
        Ok(book)
    };
    if kind=="tax-status" {
        let settings=local_book()?;
        verify_nas_reader(runtime,expected_actor,shop.clone()).await?;
        return Ok(response(200,json!({"ok":true,"settings":settings})));
    }
    let mut workbook_info=Value::Null;
    let result=if kind=="erp-saved"{
        // 只能从原生文件对话框选择，页面不能提交凭据或磁盘路径。
        let file=tauri::async_runtime::spawn_blocking(||rfd::FileDialog::new()
            .set_title("选择原工作台保存的 ERP 只读连接（sql-credentials.dpapi.json）")
            .add_filter("加密连接文件",&["json"]).pick_file()).await.map_err(|_|"打开文件选择器失败")?;
        let Some(path)=file else{return Ok(response(200,json!({"ok":true,"cancelled":true})));};
        verify_nas_reader(Arc::clone(&runtime),expected_actor.clone(),shop.clone()).await?;
        worker.nas_read_selected_vault(&path).await?
    } else if matches!(kind.as_str(),"erp"|"erp-catalog"){worker.nas_form_request(&scope,json!({"action":"sql_read_nas"})).await?}
    else if kind=="erp-form"{
        let input=nas_erp_form(connection.as_ref().ok_or("请填写公司数据库连接")?)?;
        worker.nas_form_request(&scope,input).await?
    }else{
        let quote=kind=="quote-file";
        let mut workbook=match kind.as_str(){
            "tax-current" if !cfg!(feature="company-workbench-acceptance")=>nas_current_cost_workbook(&tax_preference()?)?,
            "tax-current"|"tax-read"=>local_book()?,
            _=>NasCostWorkbook::default(),
        };
        let read_existing=matches!(kind.as_str(),"tax-read"|"tax-current");
        let file=if read_existing{workbook.path.clone()}else{tauri::async_runtime::spawn_blocking(move||if quote{
            rfd::FileDialog::new().set_title("选择英特尔主机维护表").add_filter("维护表",&["xlsb"]).pick_file()
        }else{rfd::FileDialog::new().set_title("选择当前店铺含税成本表").add_filter("Excel 表格",&["xlsb","xlsx"]).pick_file()})
            .await.map_err(|_|"打开文件选择器失败")?};
        if read_existing&&file.is_none(){return Err("请在 ERP 资料中选择主机成本表".into());}
        let Some(path)=file else{return Ok(response(200,json!({"ok":true,"cancelled":true})));};
        verify_nas_reader(Arc::clone(&runtime),expected_actor.clone(),shop.clone()).await?;
        if kind=="tax-choose" {
            workbook.path=Some(path);
            save_nas_cost_preference(&tax_preference()?,&workbook)?;
            return Ok(response(200,json!({"ok":true,"settings":workbook})));
        }
        let input=if quote{json!({"action":"nas_quotation_file","settings":{"path":path.to_string_lossy()}})}
        // 修复版以 M 列商品 ID 匹配 Z 列主机含税成本，不能读取 AA 列单品含税。
        else{
            if let Some(layout)=connection.as_ref(){workbook.apply_layout(layout)?;}
            if path.file_name().is_some_and(|name|name=="主机成本表V2新_修复版.xlsb")&&(workbook.sheet!="库存数据"||workbook.goods_column!=13||workbook.tax_column!=26){return Err("修复版请使用库存数据工作表和 M / Z 列".into());}
            json!({"action":"sql_cost_file","settings":{"mode":"nas","path":path.to_string_lossy(),"sheet":workbook.sheet,"goodsColumn":workbook.goods_column,"taxColumn":workbook.tax_column}})
        };
        let rows=worker.sql_request(input).await?;
        #[cfg(feature="company-workbench-acceptance")]
        require_test_permission(Arc::clone(&runtime),shop.clone(),"cost").await?;
        if kind=="tax-current"{
            let modified=fs::metadata(&path).and_then(|file|file.modified()).ok()
                .and_then(|time|time.duration_since(std::time::UNIX_EPOCH).ok()).map(|elapsed|elapsed.as_millis() as u64);
            workbook_info=json!({"name":path.file_name().and_then(|name|name.to_str()),"modified":modified});
        }
        if kind=="tax-read"{save_nas_cost_preference(&tax_preference()?,&workbook)?;}
        rows
    };
    verify_nas_reader(runtime,expected_actor,shop.clone()).await?;
    if kind=="erp-catalog"{
        // 搜索只取经过同店授权校验的 ERP 观察，不传凭据或原始连接信息。
        let rows=result["rows"].as_array().ok_or("ERP 查询返回无效")?;
        // SQL worker 成功时已通过全量快照的行数哨兵；旧 worker 仅返回 rows。
        if rows.is_empty()||rows.len()>100000{
            return Err("ERP 查询结果不完整".into());
        }
        return Ok(response(200,json!({"ok":true,"complete":true,"total":rows.len(),"rows":rows})));
    }
    if kind=="quote-file"{
        return Ok(response(200,json!({"ok":true,"rows":result["rows"],"workbook_sha256":result["workbook_sha256"],
            "invalidCount":result["invalidCount"].as_u64().unwrap_or(0)})));
    }
    let wanted=goods_ids.into_iter().collect::<BTreeSet<_>>();
    let rows=result["rows"].as_array().ok_or("ERP 查询返回无效")?;
    // 三店同步整批校验旧字段，商品查询和独立 Excel 读取保留各自契约。
    if require_sync_snapshot == Some(true) && !crate::sql_sync::has_current_observations(rows) {
        return Ok(response(
            409,
            json!({"ok":false,"error":"ERP_WORKER_OUTDATED"}),
        ));
    }
    let rows=rows.iter().filter(|row|
        row[if matches!(kind.as_str(),"erp"|"erp-saved"|"erp-form"){"goodsId"}else{"goods_id"}].as_str().is_some_and(|id|wanted.contains(id))).collect::<Vec<_>>();
    Ok(response(200,json!({"ok":true,"rows":rows,"settings":result["settings"],"workbook":workbook_info,"invalidCount":result["invalidCount"].as_u64().unwrap_or(0)})))
}

// 设置白名单避免把未知字段、路径、SQL 或原始校验错误带进凭据存储。
fn nas_erp_form(value:&Value)->Result<Value,String>{
    let form=value.as_object().ok_or("请填写公司数据库连接")?;
    let settings=value["settings"].as_object().ok_or("请填写公司数据库连接")?;
    let keys=["server","port","database","user","encrypt","trustServerCertificate"];
    if form.len()!=3||form.keys().any(|key|!matches!(key.as_str(),"settings"|"password"|"remember"))||
       settings.len()!=keys.len()||settings.keys().any(|key|!keys.contains(&key.as_str()))||
       ["server","database","user"].iter().any(|key|!settings[*key].as_str().is_some_and(|text|!text.trim().is_empty()&&text.len()<=800&&!text.contains('\0')))||
       !value["password"].as_str().is_some_and(|text|!text.is_empty()&&text.len()<=4096&&!text.contains('\0'))||
       !value["remember"].is_boolean(){return Err("公司数据库连接参数无效".into());}
    Ok(json!({"action":"sql_read_nas_form","settings":value["settings"],"password":value["password"],"remember":value["remember"]}))
}

// 文件路径只来自原生选择；用户可为其他模板调整读取列，修复版继续采用 M/Z。
#[derive(serde::Deserialize,serde::Serialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct NasCostWorkbook { path:Option<std::path::PathBuf>,sheet:String,goods_column:u64,tax_column:u64 }
impl Default for NasCostWorkbook {
    fn default()->Self{Self{path:None,sheet:"库存数据".into(),goods_column:13,tax_column:26}}
}
impl NasCostWorkbook {
    fn apply_layout(&mut self,value:&Value)->Result<(),String>{
        let fields=value.as_object().ok_or("成本表列设置无效")?;
        if fields.len()!=3||fields.keys().any(|name|!matches!(name.as_str(),"sheet"|"goodsColumn"|"taxColumn")){return Err("成本表列设置无效".into());}
        let sheet=value["sheet"].as_str().filter(|v|!v.trim().is_empty()&&v.chars().count()<=31).ok_or("工作表名称无效")?;
        let col=|name|value[name].as_u64().filter(|n|(1..=16384).contains(n)).ok_or("成本表列超出 Excel 范围");
        let goods=col("goodsColumn")?;let tax=col("taxColumn")?;
        if goods==tax{return Err("商品编号和含税成本不能在同一列".into());}
        self.sheet=sheet.trim().into();self.goods_column=goods;self.tax_column=tax;Ok(())
    }
}
fn nas_cost_preference(preference:&std::path::Path)->Result<NasCostWorkbook,String>{
    let file=match fs::File::open(preference){Ok(file)=>file,Err(error) if error.kind()==std::io::ErrorKind::NotFound=>return Ok(NasCostWorkbook::default()),Err(_)=>return Err("读取本机成本表设置失败".into())};
    let mut data=Vec::new();file.take(8193).read_to_end(&mut data).map_err(|_|"读取本机成本表设置失败")?;
    if data.len()>8192{return Err("本机成本表设置无效".into());}
    let settings:NasCostWorkbook=serde_json::from_slice(&data).map_err(|_|"本机成本表设置无效")?;
    if settings.path.as_deref().is_some_and(|path|!valid_nas_cost_path(path)){return Err("原成本表路径不可用，请重新选择 Excel 文件".into());}
    Ok(settings)
}
// 共用文件路径来自本机配置。每次打开都读取已保存的工作簿，摘要有变化即重新解析。
fn nas_current_cost_workbook(preference:&std::path::Path)->Result<NasCostWorkbook,String>{
    let root=preference.ancestors().nth(3).ok_or("找不到本机成本表目录")?;
    let settings=nas_cost_preference(&root.join("nas-host-cost-workbook.json"))?;
    if settings.path.is_some(){return Ok(settings);}
    nas_cost_preference(preference)
}
fn valid_nas_cost_path(path:&std::path::Path)->bool{
    path.is_absolute()&&path.extension().and_then(|x|x.to_str()).is_some_and(|ext|["xlsb","xlsx"].iter().any(|a|ext.eq_ignore_ascii_case(a)))
}
fn save_nas_cost_preference(preference:&std::path::Path,settings:&NasCostWorkbook)->Result<(),String>{
    if !settings.path.as_deref().is_some_and(|path|valid_nas_cost_path(path)&&path.is_file()){return Err("请选择可读 Excel 文件".into());}
    let directory=preference.parent().ok_or("没有本机成本表目录")?;
    fs::create_dir_all(directory).map_err(|_|"无法建立成本表设置目录")?;
    let staged=directory.join(format!("cost-workbook.{}.tmp",uuid::Uuid::new_v4()));
    let data=serde_json::to_vec(settings).map_err(|_|"成本表路径无效")?;
    fs::write(&staged,data).map_err(|_|"保存成本表设置失败")?;
    fs::rename(staged,preference).map_err(|_|"保存成本表设置失败".into())
}
// 仅使用原生传输层已验证的成员身份，不能以页面传入值替代。
fn member(runtime: &CloudRuntime) -> Result<Value, String> {
    // 本地模式不能通过加载或绑定入口间接触发云操作。
    if runtime.transport.status()?["configured"] == false {
        return Err(CLOUD_NOT_CONFIGURED.into());
    }
    runtime
        .transport
        .current_member()?
        .ok_or_else(|| "请先登录成员账号".into())
}

// 原图必须使用 SHA-256 文件名和允许的扩展名，不能接受任意路径或地址。
fn asset_name(url: &str) -> Result<&str, String> {
    let name = url.strip_prefix("/uploads/").ok_or("原图路径无效")?;
    let (hash, ext) = name.split_once('.').ok_or("原图路径无效")?;
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || !["png", "jpg"].contains(&ext)
    {
        return Err("原图路径无效".into());
    }
    Ok(name)
}
// 验证非空原图、大小上限和内容摘要，命名一致才可复用已有缓存。
fn verified(name: &str, bytes: &[u8]) -> bool {
    !bytes.is_empty()
        && bytes.len() <= 24 * 1024 * 1024
        && name.split('.').next() == Some(format!("{:x}", Sha256::digest(bytes)).as_str())
}
// 先校验再暂存并同步落盘；同名文件只有内容正确时可复用，不覆盖异常文件。
fn cache_bytes(store: &WorkbenchStore, name: &str, bytes: &[u8]) -> Result<(), String> {
    if !verified(name, bytes) {
        return Err("原图内容校验失败".into());
    }
    let root = store.assets.join("uploads");
    fs::create_dir_all(&root).map_err(|_| "无法创建原图缓存目录")?;
    let target = root.join(name);
    if target.exists() {
        let current = fs::read(&target).map_err(|_| "无法读取已有原图")?;
        if verified(name, &current) {
            return Ok(());
        }
        return Err("本机已有同名原图校验失败，请检查；未覆盖原文件".into());
    }
    let temporary = root.join(format!(".cloud-{}.partial", uuid::Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| "无法暂存原图")?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| "原图暂存失败，未替换已有图片")?;
    drop(file);
    // MoveFileW is atomic and never replaces a concurrently created destination.
    // Failed staging files remain available for recoverable cleanup.
    if install_staged(&temporary, &target).is_err()
        && !fs::read(&target).is_ok_and(|current| verified(name, &current))
    {
        return Err("原图缓存安装未完成，请重试；已保留暂存文件".into());
    }
    Ok(())
}

// Windows 原子安装暂存图且不覆盖并发创建的目标；失败时保留暂存内容。
fn install_staged(source: &std::path::Path, destination: &std::path::Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn MoveFileW(existing: *const u16, new: *const u16) -> i32;
        }
        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        // Both paths are generated under the validated content-addressed cache root.
        if unsafe { MoveFileW(source.as_ptr(), destination.as_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        fs::rename(source, destination)
    }
}
// 按环境、工作区和文件名记录已验证的云端原图，避免跨账号复用上传确认。
fn asset_db(store: &WorkbenchStore) -> Result<Connection, String> {
    let c = Connection::open(&store.path).map_err(|e| e.to_string())?;
    c.busy_timeout(Duration::from_secs(30))
        .map_err(|e| e.to_string())?;
    c.execute_batch("CREATE TABLE IF NOT EXISTS workbench_cloud_assets(environment TEXT NOT NULL,workspace TEXT NOT NULL,name TEXT NOT NULL,verified_at TEXT NOT NULL,PRIMARY KEY(environment,workspace,name))").map_err(|e|e.to_string())?;
    Ok(c)
}
// 本机有合格原图时直接复用；上传确认只在云端可用且成员身份未变化后登记。
fn ensure_one(
    runtime: &CloudRuntime,
    store: &WorkbenchStore,
    owner: &Value,
    url: &str,
    upload: bool,
    check_cancel: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    check_cancel()?;
    let name = asset_name(url)?;
    let workspace = owner["workspaceId"].as_str().ok_or("成员工作区无效")?;
    let file = store.assets.join("uploads").join(name);
    let local = if file.exists() {
        if fs::metadata(&file).map_err(|_| "无法读取本机原图")?.len() > 24 * 1024 * 1024 {
            return Err("本机原图超过24MiB".into());
        }
        let bytes = fs::read(&file).map_err(|_| "无法读取本机原图")?;
        if !verified(name, &bytes) {
            return Err("本机原图摘要与文件名不一致".into());
        }
        Some(bytes)
    } else {
        None
    };
    if !upload && local.is_some() {
        return Ok(());
    }
    if upload {
        let c = asset_db(store)?;
        let cached:Option<i64>=c.query_row("SELECT 1 FROM workbench_cloud_assets WHERE environment=?1 AND workspace=?2 AND name=?3",params![runtime.transport.environment(),workspace,name],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
        if cached.is_some() && local.is_some() {
            return Ok(());
        }
    }
    check_cancel()?;
    match runtime.transport.storage_get(name) {
        Ok(bytes) => cache_bytes(store, name, &bytes)?,
        Err(error) if upload && error.starts_with("STORAGE_NOT_FOUND:") => {
            check_cancel()?;
            let bytes = local.ok_or("本机和云端均缺少原图，已停止提交配置")?;
            runtime.transport.storage_upload(
                name,
                &bytes,
                if name.ends_with(".png") {
                    "image/png"
                } else {
                    "image/jpeg"
                },
            )?;
        }
        Err(error) => return Err(error),
    }
    if runtime
        .transport
        .current_member()?
        .as_ref()
        .is_none_or(|current| {
            current["uid"] != owner["uid"] || current["workspaceId"] != owner["workspaceId"]
        })
    {
        return Err("登录成员已变化，未确认原图上传".into());
    }
    if upload {
        check_cancel()?;
        asset_db(store)?
            .execute(
                "INSERT OR REPLACE INTO workbench_cloud_assets VALUES(?1,?2,?3,?4)",
                params![
                    runtime.transport.environment(),
                    workspace,
                    name,
                    chrono::Utc::now().to_rfc3339()
                ],
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
// 去重并校验原图列表，绑定当前成员与取消代次，再以最多四路并发补齐图片。
fn ensure_assets(
    runtime: &CloudRuntime,
    store: &WorkbenchStore,
    payload: &Value,
    upload: bool,
) -> Result<Value, String> {
    let operation = asset_operation(payload)?;
    let epoch = runtime.asset_cancel_epoch.load(Ordering::SeqCst);
    let check_cancel = || check_asset_operation(runtime, &operation, epoch);
    check_cancel()?;
    let _assets = runtime.assets_gate.lock().map_err(|_| "原图任务状态异常")?;
    check_cancel()?;
    let owner = member(runtime)?;
    workbench_store::cloud_checkpoint_authorize(store, &owner, None)?;
    let urls = payload["urls"].as_array().ok_or("原图列表无效")?;
    if urls.len() > 20000 {
        return Err("原图列表超过允许上限".into());
    }
    let urls: Vec<String> = urls
        .iter()
        .map(|v| {
            let s = v.as_str().ok_or("原图路径无效")?;
            asset_name(s)?;
            Ok(s.to_string())
        })
        .collect::<Result<BTreeSet<_>, String>>()?
        .into_iter()
        .collect();
    bounded_assets(&urls, |url| {
        check_cancel()?;
        ensure_one(runtime, store, &owner, url, upload, &check_cancel)
    })?;
    check_cancel()?;
    Ok(json!({"ok":true,"images":urls.len(),"concurrency":4}))
}

fn asset_operation(payload: &Value) -> Result<String, String> {
    let value = payload["operationId"].as_str().ok_or("原图任务ID无效")?;
    Ok(uuid::Uuid::parse_str(value)
        .map_err(|_| "原图任务ID无效".to_string())?
        .to_string())
}

// 全局取消代次与单任务取消记录任一变化都停止后续工作，已验证缓存仍保留。
fn check_asset_operation(
    runtime: &CloudRuntime,
    operation: &str,
    epoch: u64,
) -> Result<(), String> {
    if runtime.asset_cancel_epoch.load(Ordering::SeqCst) != epoch
        || runtime
            .cancelled_assets
            .lock()
            .map_err(|_| "原图任务状态异常")?
            .contains(operation)
    {
        return Err("原图任务已暂停，已验证并缓存的图片保留在本机".into());
    }
    Ok(())
}

// 四个线程共享任务游标；遇错停止领取新图片，并等待已经开始的任务收尾。
fn bounded_assets(
    urls: &[String],
    task: impl Fn(&str) -> Result<(), String> + Sync,
) -> Result<(), String> {
    let next = AtomicUsize::new(0);
    let stopped = AtomicBool::new(false);
    let error = Mutex::new(None);
    std::thread::scope(|scope| {
        for _ in 0..urls.len().min(4) {
            let task = &task;
            let next = &next;
            let stopped = &stopped;
            let error = &error;
            scope.spawn(move || {
                while !stopped.load(Ordering::SeqCst) {
                    let position = next.fetch_add(1, Ordering::SeqCst);
                    let Some(url) = urls.get(position) else {
                        break;
                    };
                    if let Err(message) = task(url) {
                        stopped.store(true, Ordering::SeqCst);
                        if let Ok(mut error) = error.lock() {
                            *error = Some(message);
                        }
                        break;
                    }
                }
            });
        }
    });
    match error.into_inner().map_err(|_| "原图任务状态异常")? {
        Some(message) => Err(message),
        None => Ok(()),
    }
}

/// First connection is local only: use the verified migration seed when present,
/// otherwise bind only a factory-empty workspace for downloading existing records.
/// Never derive publish records from unbound business data or renderer paths/tokens.
// 有准备文件时保留迁移流程；无准备文件只允许全新空库从当前成员下载云端已有数据。
fn connect_seed(
    store: &WorkbenchStore,
    owner: &Value,
    check_session: impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    check_session()?;
    let status = workbench_store::cloud_checkpoint_status(store)?;
    if status["initialized"] == true {
        workbench_store::cloud_checkpoint_authorize(store, owner, None)?;
        return Ok(
            json!({"ok":true,"connected":true,"initialized":true,"imported":false,"checkpoint":status}),
        );
    }
    let path = store
        .path
        .parent()
        .ok_or("本机数据目录无效")?
        .join("cloud-bootstrap.json");
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let status = workbench_store::cloud_checkpoint_bind_empty(store, owner, check_session)?;
            return Ok(json!({"ok":true,"connected":true,"initialized":true,"imported":false,"checkpoint":status}));
        }
        Err(_) => return Err("无法读取本机同步准备信息，数据已保留。".into()),
    };
    let mut bytes = Vec::new();
    file.take(512 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取本机同步准备信息")?;
    if bytes.len() > 512 * 1024 * 1024 {
        return Err("本机同步准备信息超过大小限制".into());
    }
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let plan: Value =
        serde_json::from_slice(&bytes).map_err(|_| "本机同步准备信息无效，数据已保留。")?;
    drop(bytes);
    workbench_store::cloud_checkpoint_preview_plan(store, &plan, owner).map_err(connect_error)?;
    check_session()?;
    // apply rechecks member, raw local-state hash and revision under IMMEDIATE
    // transaction, then backs up before changing state/queue atomically.
    workbench_store::cloud_checkpoint_apply_plan(store, &plan, owner, &hash)
        .map_err(connect_error)?;
    drop(plan);
    let status = workbench_store::cloud_checkpoint_status(store)?;
    Ok(json!({"ok":true,"connected":true,"initialized":true,"imported":true,"checkpoint":status}))
}

fn connect_error(message: String) -> String {
    if message.contains("成员不一致") {
        return "当前账号与本机数据所属成员不一致，请登录原成员账号。".into();
    }
    if message.contains("对应的数据已变化") {
        return "本机数据已更新，同步准备信息已过期；修改已保留，请更新工作台后重试。".into();
    }
    message.replace("接入计划", "同步准备信息")
}

// 登录独占身份门，普通操作共享身份门；退出只推进取消代次，不等待慢网络返回。
fn dispatch(
    runtime: &CloudRuntime,
    store: &WorkbenchStore,
    action: &str,
    payload: Value,
) -> Result<ApiResponse, String> {
    if action == "assetsCancel" {
        let operation = asset_operation(&payload)?;
        let mut cancelled = runtime
            .cancelled_assets
            .lock()
            .map_err(|_| "原图任务状态异常")?;
        if cancelled.len() >= 10000 && !cancelled.contains(&operation) {
            return Err("原图取消记录达到上限，请重新登录后继续".into());
        }
        cancelled.insert(operation.clone());
        return Ok(response(
            200,
            json!({"ok":true,"cancelled":true,"operationId":operation}),
        ));
    }
    let epoch = runtime.epoch.load(Ordering::SeqCst);
    if action == "logout" {
        // Never wait for an identity reader/network or an in-flight SQLite transaction.
        runtime.epoch.fetch_add(1, Ordering::SeqCst);
        runtime.asset_cancel_epoch.fetch_add(1, Ordering::SeqCst);
        runtime
            .cancelled_assets
            .lock()
            .map_err(|_| "原图任务状态异常")?
            .clear();
        let value = runtime.transport.logout()?;
        if let Ok(mut plan) = runtime.plan.try_lock() {
            *plan = None;
        }
        if let Ok(mut legacy) = runtime.legacy.try_lock() { *legacy = None; }
        return Ok(response(200, value));
    }
    if action == "login" {
        let _identity = runtime.identity_gate.write().map_err(|_| "登录状态异常")?;
        if runtime.epoch.load(Ordering::SeqCst) != epoch {
            return Err("登录已取消，请重新登录".into());
        }
        let value = runtime.transport.login_with_remember(
            payload["username"].as_str().ok_or("请输入账号")?,
            payload["password"].as_str().ok_or("请输入密码")?,
            payload.get("remember").and_then(Value::as_bool).unwrap_or(false),
        )?;
        if runtime.epoch.load(Ordering::SeqCst) != epoch {
            return Err("登录已取消，请重新登录".into());
        }
        runtime.epoch.fetch_add(1, Ordering::SeqCst);
        *runtime.plan.lock().map_err(|_| "接入计划状态异常")? = None;
        *runtime.legacy.lock().map_err(|_| "迁移状态异常")? = None;
        return Ok(response(200, value));
    }
    let _identity = runtime.identity_gate.read().map_err(|_| "登录状态异常")?;
    if runtime.epoch.load(Ordering::SeqCst) != epoch {
        return Err("云同步操作已取消".into());
    }
    let result = dispatch_bound(runtime, store, action, payload, epoch)?;
    if runtime.epoch.load(Ordering::SeqCst) != epoch {
        return Err("登录状态已变化，本机数据已保留".into());
    }
    Ok(result)
}

// 在固定登录代次下路由云业务和本机检查点，持久请求校验通过后才允许发送。
fn dispatch_bound(
    runtime: &CloudRuntime,
    store: &WorkbenchStore,
    action: &str,
    payload: Value,
    epoch: u64,
) -> Result<ApiResponse, String> {
    let value = match action {
        "firstUseStatus" => {
            if payload.as_object().is_none_or(|object| !object.is_empty()) {
                return Err("首次使用检查不接受其他参数".into());
            }
            member(runtime)?;
            workbench_store::cloud_first_use_status(store)?
        }
        "migrateLegacy" => {
            if payload.as_object().is_none_or(|object| !object.is_empty()) {
                return Err("迁移仅接受本机目录选择，不接受路径参数".into());
            }
            let _connect = runtime.connect_gate.lock().map_err(|_| "同步连接状态异常")?;
            *runtime.legacy.lock().map_err(|_| "迁移状态异常")? = None;
            let owner = member(runtime)?;
            if workbench_store::cloud_first_use_status(store)?["required"] != true {
                return Err("当前目录已包含数据或同步准备信息，不能再次迁移".into());
            }
            let Some(path) = rfd::FileDialog::new().set_title("选择旧版程序的 data 目录（请先退出旧版程序）").pick_folder() else {
                return Ok(response(200, json!({"cancelled":true})));
            };
            let prepared = workbench_store::cloud_prepare_legacy(store, &path, &owner, || {
                if runtime.epoch.load(Ordering::SeqCst) != epoch { return Err("迁移已取消，原数据保持不变".into()); }
                let current = member(runtime)?;
                if current["uid"] != owner["uid"] || current["workspaceId"] != owner["workspaceId"] { return Err("登录成员已变化，迁移未提交".into()); }
                Ok(())
            })?;
            let preview = prepared.preview();
            *runtime.legacy.lock().map_err(|_| "迁移状态异常")? = Some((epoch, prepared));
            preview
        }
        "migrateLegacyApply" => {
            let _connect = runtime.connect_gate.lock().map_err(|_| "同步连接状态异常")?;
            let mut guard = runtime.legacy.lock().map_err(|_| "迁移状态异常")?;
            let (prepared_epoch, prepared) = guard.as_ref().ok_or("迁移准备已过期，请重新选择旧版目录")?;
            if *prepared_epoch != epoch { return Err("登录状态已变化，请重新选择旧版目录".into()); }
            let owner = member(runtime)?;
            let result = workbench_store::cloud_apply_legacy(store, prepared, &payload, &owner, || {
                if runtime.epoch.load(Ordering::SeqCst) != epoch { return Err("迁移已取消，原数据保持不变".into()); }
                let current = member(runtime)?;
                if current["uid"] != owner["uid"] || current["workspaceId"] != owner["workspaceId"] { return Err("登录成员已变化，迁移未提交".into()); }
                Ok(())
            })?;
            *guard = None;
            result
        }
        "connect" => {
            if payload.as_object().is_none_or(|object| !object.is_empty()) {
                return Err("连接同步不接受路径或其他参数".into());
            }
            let _connect = runtime
                .connect_gate
                .lock()
                .map_err(|_| "同步连接状态异常")?;
            let owner = member(runtime)?;
            connect_seed(store, &owner, || {
                if runtime.epoch.load(Ordering::SeqCst) != epoch {
                    return Err("同步连接已取消，本机数据已保留".into());
                }
                let current = member(runtime)?;
                if current["uid"] != owner["uid"] || current["workspaceId"] != owner["workspaceId"]
                {
                    return Err("登录成员已变化，请重新连接同步".into());
                }
                Ok(())
            })?
        }
        "resume" => runtime.transport.resume()?,
        "status" => {
            json!({"session":runtime.transport.status()?,"checkpoint":workbench_store::cloud_checkpoint_status(store)?})
        }
        "load" => {
            let owner = member(runtime)?;
            workbench_store::cloud_checkpoint_authorize(store, &owner, None)?;
            // 先转换旧上传引用，再给同步引擎建立基线；不改写已生成的云 mutation。
            workbench_store::normalize_upload_references(store)?;
            return workbench_store::cloud_checkpoint_load(store);
        }
        "commit" => {
            let owner = member(runtime)?;
            workbench_store::cloud_checkpoint_authorize(store, &owner, None)?;
            return workbench_store::cloud_checkpoint_commit(store, &payload);
        }
        "call" => {
            let owner = member(runtime)?;
            workbench_store::cloud_checkpoint_authorize(store, &owner, Some(&payload))?;
            runtime.transport.call(payload)?
        }
        "assetsEnsure" => ensure_assets(runtime, store, &payload, true)?,
        "assetsDownload" => ensure_assets(runtime, store, &payload, false)?,
        "planPreview" => {
            let owner = member(runtime)?;
            // Invoked only by the user's explicit button, never by background work.
            let Some(path) = rfd::FileDialog::new()
                .set_title("选择已核验的云同步接入计划")
                .add_filter("JSON 接入计划", &["json"])
                .pick_file()
            else {
                return Ok(response(200, json!({"cancelled":true})));
            };
            if fs::metadata(&path).map_err(|_| "无法读取接入计划")?.len() > 512 * 1024 * 1024
            {
                return Err("接入计划过大".into());
            }
            let mut bytes = Vec::new();
            fs::File::open(path)
                .map_err(|_| "无法读取接入计划")?
                .take(512 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "无法读取接入计划")?;
            if bytes.len() > 512 * 1024 * 1024 {
                return Err("接入计划过大".into());
            }
            let plan: Value = serde_json::from_slice(&bytes).map_err(|_| "接入计划JSON格式无效")?;
            let summary = workbench_store::cloud_checkpoint_preview_plan(store, &plan, &owner)?;
            let token = format!("{:x}", Sha256::digest(&bytes));
            *runtime.plan.lock().map_err(|_| "接入计划状态异常")? = Some(CachedPlan {
                token: token.clone(),
                bytes,
                document: plan,
                epoch,
            });
            json!({"token":token,"summary":summary})
        }
        "planApply" => {
            let owner = member(runtime)?;
            let mut guard = runtime.plan.lock().map_err(|_| "接入计划状态异常")?;
            let plan = guard.as_ref().ok_or("请先选择并预览接入计划")?;
            if payload["token"].as_str() != Some(plan.token.as_str())
                || plan.epoch != epoch
                || plan.token != format!("{:x}", Sha256::digest(&plan.bytes))
            {
                return Err("接入计划已变化，请重新预览".into());
            }
            let result = workbench_store::cloud_checkpoint_apply_plan(
                store,
                &plan.document,
                &owner,
                &plan.token,
            )?;
            *guard = None;
            return Ok(result);
        }
        _ => return Err("未知云同步操作".into()),
    };
    Ok(response(200, value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[cfg(all(feature="company-shipment-sync",not(any(feature="company-nas-pilot",feature="ff07-company-trial",feature="dingtalk-project-test"))))]
    #[test]
    fn formal_inventory_query_separates_exact_id_from_paging() {
        let id = Some("438496");
        assert!(valid_formal_inventory_query(None, id, false));
        assert!(valid_formal_inventory_query(id, None, false));
        assert!(valid_formal_inventory_query(None, None, true));
        assert!(!valid_formal_inventory_query(id, id, false));
        assert!(!valid_formal_inventory_query(None, id, true));
        assert!(!valid_formal_inventory_query(id, None, true));
        for bad in ["", "0", "0438496", "438496 ", "438496,1", "1&limit=2", "123456789012345678901"] {
            assert!(!valid_formal_inventory_query(None, Some(bad), false));
        }
    }

    #[test]
    fn nas_erp_matching_rejects_viewers_and_respects_shop_scope() {
        let mut member = json!({
            "shops": [{"shop_id": "intel", "role": "viewer"}],
            "shop_capabilities": {"intel": {"workspace_writes": true}}
        });
        // 即使误报了写能力，浏览角色也不能进入独立的 ERP 匹配通道。
        assert!(!nas_workbench_operator(&member, None, false));
        assert!(!nas_workbench_operator(&member, Some("intel"), true));
        member["shops"][0]["role"] = json!("operations");
        assert!(nas_workbench_operator(&member, None, false));
        assert!(nas_workbench_operator(&member, Some("intel"), false));
        assert!(!nas_workbench_operator(&member, Some("jonsbo"), false));
        member["shop_capabilities"]["intel"]["configuration_writes"] = json!(false);
        assert!(!nas_workbench_operator(&member, Some("intel"), true));
        member["shop_capabilities"]["intel"]["configuration_writes"] = json!(true);
        assert!(nas_workbench_operator(&member, Some("intel"), true));
        member["shop_capabilities"]["intel"]["workspace_writes"] = json!(false);
        assert!(!nas_workbench_operator(&member, None, false));
        assert!(nas_workbench_operator(&member, Some("intel"), true));
    }
    // 未配置时 status 与 resume 都保持本地模式，接入动作在身份核验前被拒绝。
    // 旧版仅在外部文件存在时启用传统云接入。
    #[cfg(not(feature = "formal-nas-client"))]
    #[test]
    fn absent_config_status_resume_and_connect_are_local_only() {
        let (store, _, _) = connect_fixture();
        let runtime = CloudRuntime::new(store.path.parent().unwrap()).unwrap();
        for action in ["status", "resume"] {
            let result = dispatch(&runtime, &store, action, json!({})).unwrap();
            let document: Value = serde_json::from_str(&result.body).unwrap();
            let session = if action == "status" {
                &document["session"]
            } else {
                &document
            };
            assert_eq!(session["configured"], false);
            assert_eq!(session["authenticated"], false);
        }
        assert_eq!(
            dispatch(&runtime, &store, "connect", json!({})).unwrap_err(),
            CLOUD_NOT_CONFIGURED
        );
    }

    fn connect_fixture() -> (WorkbenchStore, Value, Value) {
        let empty = store();
        let root = empty.path.parent().unwrap();
        let initial = root.join("initial.json");
        fs::write(&initial,json!({"revision":7,"configs":[{"id":"a","name":"old","parts":[]}],"templates":[],"sourceCatalog":[],"costSource":[],"caseGallery":[],"shopSettings":{},"logs":[]}).to_string()).unwrap();
        let store = workbench_store::initialize(&empty.path, &initial, &empty.assets).unwrap();
        let c = Connection::open(&store.path).unwrap();
        let raw: String = c
            .query_row(
                "SELECT document FROM workbench_state WHERE id=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let mut after: Value = serde_json::from_str(&raw).unwrap();
        after["configs"][0]["name"] = json!("old-pending-kept");
        let mut records = vec![
            json!({"type":"configuration","id":"a","version":2,"base":{"id":"a","name":"old"},"draft":{"id":"a","name":"old-pending-kept"},"conflict":null}),
        ];
        for n in 0..30 {
            let row = json!({"id":format!("old-deleted-{n}"),"name":"old deleted fixture","parts":[],"deletedAt":"2026-10-12T00:00:00Z"});
            after["configs"].as_array_mut().unwrap().push(row.clone());
            records.push(json!({"type":"configuration","id":row["id"],"version":2,"base":row,"draft":row,"conflict":null}));
        }
        let owner =
            json!({"uid":"fixture-member","workspaceId":"fixture-workspace","name":"测试成员"});
        let outbox = json!([{"protocolVersion":2,"action":"sync.push","requestId":"original-request","payload":{"mutationId":"original-mutation","deviceId":"original-device","entityType":"configuration","entityId":"a","baseVersion":2,"after":{"id":"a","name":"old-pending-kept"}}}]);
        let plan = json!({"format":1,"ready":true,"origin":"cutover-preflight","nativeTargetStateSha256":format!("{:x}",Sha256::digest(raw.as_bytes())),"nativeBaseRevision":7,
            "member":{"uid":owner["uid"],"workspaceId":owner["workspaceId"],"deviceId":"new-device"},"state":after,"cursor":5,"records":records,"outbox":outbox,"materializedProjection":[],
            "oldSourceSnapshotSha256":"frozen-fixture-only","resolutionPolicy":{"kind":"keep-old-deleted-record","authorizedByUser":true}});
        (store, owner, plan)
    }
    fn write_connect_seed(store: &WorkbenchStore, plan: &Value) -> Vec<u8> {
        let bytes = serde_json::to_vec_pretty(plan).unwrap();
        fs::write(
            store.path.parent().unwrap().join("cloud-bootstrap.json"),
            &bytes,
        )
        .unwrap();
        bytes
    }

    // 与 lib.rs 出厂初始化一致，不能用“删掉所有配置”冒充全新工作区。
    fn factory_fixture() -> WorkbenchStore {
        let empty = store();
        let initial = empty.path.parent().unwrap().join("initial.json");
        fs::write(&initial, r#"{"revision":0,"configs":[],"templates":[],"sourceCatalog":[],"costSource":[],"caseGallery":[],"shopSettings":{},"logs":[]}"#).unwrap();
        workbench_store::initialize(&empty.path, &initial, &empty.assets).unwrap()
    }

    #[test]
    fn factory_connect_without_seed_binds_empty_checkpoint_idempotently_and_isolates_owner() {
        let store = factory_fixture();
        let owner = json!({"uid":"fresh-member","workspaceId":"team"});
        assert_eq!(connect_seed(&store, &owner, || Ok(())).unwrap()["connected"], true);
        let first: Value = serde_json::from_str(&workbench_store::cloud_checkpoint_load(&store).unwrap().body).unwrap();
        let document = &first["document"];
        assert_eq!(document["cursor"], 0);
        assert_eq!(document["records"], json!([]));
        assert_eq!(document["outbox"], json!([]));
        assert_eq!(document["materializedProjection"], json!([]));
        assert!(uuid::Uuid::parse_str(document["deviceId"].as_str().unwrap()).is_ok());
        connect_seed(&store, &owner, || Ok(())).unwrap();
        let second: Value = serde_json::from_str(&workbench_store::cloud_checkpoint_load(&store).unwrap().body).unwrap();
        assert_eq!(first, second);
        assert!(connect_seed(&store, &json!({"uid":"other","workspaceId":"team"}), || Ok(())).is_err());
        assert!(connect_seed(&store, &json!({"uid":"fresh-member","workspaceId":"other"}), || Ok(())).is_err());
        let other = factory_fixture();
        connect_seed(&other, &owner, || Ok(())).unwrap();
        let third: Value = serde_json::from_str(&workbench_store::cloud_checkpoint_load(&other).unwrap().body).unwrap();
        assert_ne!(third["document"]["deviceId"], document["deviceId"]);
    }

    #[test]
    fn factory_connect_rejects_each_business_collection_unknown_fields_and_archived_data() {
        let owner = json!({"uid":"u","workspaceId":"w"});
        for key in ["configs","templates","sourceCatalog","costSource","caseGallery","shopSettings","unknownBusiness"] {
            let store = factory_fixture();
            let c = Connection::open(&store.path).unwrap();
            let raw: String = c.query_row("SELECT document FROM workbench_state", [], |r| r.get(0)).unwrap();
            let mut doc: Value = serde_json::from_str(&raw).unwrap();
            doc[key] = json!([{"id":"preserved-config","preserve":true}]);
            workbench_store::replace_fixture(&c, &doc);
            assert!(connect_seed(&store, &owner, || Ok(())).is_err(), "{key}");
            assert_eq!(workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"], false);
        }
        for sql in ["UPDATE workbench_log_archive SET document='[{\"old\":true}]'", "CREATE TABLE future_business(value TEXT); INSERT INTO future_business VALUES('kept')", "INSERT INTO workbench_recovery VALUES('draft','now','{}')", "INSERT INTO workbench_history(at,revision,document) VALUES('old',1,'{}')"] {
            let store = factory_fixture();
            Connection::open(&store.path).unwrap().execute_batch(sql).unwrap();
            assert!(connect_seed(&store, &owner, || Ok(())).is_err());
            assert_eq!(workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"], false);
        }
    }

    #[test]
    fn factory_connect_rechecks_state_session_and_rolls_back_failed_binding() {
        use std::cell::Cell;
        let owner = json!({"uid":"u","workspaceId":"w"});
        let store = factory_fixture();
        let calls = Cell::new(0);
        assert!(connect_seed(&store, &owner, || {
            calls.set(calls.get() + 1);
            // connect首次检查、存储事务前、插入前、提交前：最后一次模拟退出。
            if calls.get() == 4 { Err("session cancelled".into()) } else { Ok(()) }
        }).is_err());
        assert_eq!(workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"], false);
        let c = Connection::open(&store.path).unwrap();
        c.execute_batch("CREATE TRIGGER reject_empty_binding BEFORE INSERT ON workbench_cloud_meta BEGIN SELECT RAISE(ABORT,'fixture failure'); END;").unwrap();
        assert!(connect_seed(&store, &owner, || Ok(())).is_err());
        assert_eq!(workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"], false);
        c.execute_batch("DROP TRIGGER reject_empty_binding").unwrap();
        let calls = Cell::new(0);
        assert!(connect_seed(&store, &owner, || {
            calls.set(calls.get() + 1);
            if calls.get() == 2 { c.execute("UPDATE workbench_metadata SET document=json_set(document,'$.unknownBusiness','concurrent')", []).unwrap(); }
            Ok(())
        }).is_err());
        assert_eq!(workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"], false);
    }
    #[test]
    fn automatic_connect_uses_fixed_seed_preserves_deletions_outbox_and_is_idempotent() {
        let (store, owner, plan) = connect_fixture();
        let raw = write_connect_seed(&store, &plan);
        let result = connect_seed(&store, &owner, || Ok(())).unwrap();
        assert_eq!(result["connected"], true);
        assert_eq!(result["imported"], true);
        assert!(result.to_string().len() < 2000);
        let snapshot: Value =
            serde_json::from_str(&workbench_store::cloud_checkpoint_load(&store).unwrap().body)
                .unwrap();
        assert_eq!(snapshot["state"]["revision"], 8);
        assert_eq!(snapshot["document"]["outbox"], plan["outbox"]);
        assert_eq!(snapshot["document"]["records"], plan["records"]);
        assert_eq!(
            snapshot["state"]["configs"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| !row["deletedAt"].is_null())
                .count(),
            30
        );
        let backup_path = fs::read_dir(store.path.parent().unwrap().join("cloud-cutover-backups"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let backup: Value = serde_json::from_slice(&fs::read(&backup_path).unwrap()).unwrap();
        assert_eq!(backup["planHash"], format!("{:x}", Sha256::digest(&raw)));
        assert_eq!(backup["state"]["revision"], 7);
        assert_eq!(
            fs::read(store.path.parent().unwrap().join("cloud-bootstrap.json")).unwrap(),
            raw
        );
        // Once bound, reconnect never reconsumes the seed or overwrites local state.
        fs::write(
            store.path.parent().unwrap().join("cloud-bootstrap.json"),
            b"invalid-after-initial-connect",
        )
        .unwrap();
        let again = connect_seed(&store, &owner, || Ok(())).unwrap();
        assert_eq!(again["imported"], false);
        assert_eq!(again["checkpoint"]["cloudVersion"], 1);
        assert_eq!(again["checkpoint"]["workspaceRevision"], 8);
        assert!(
            connect_seed(
                &store,
                &json!({"uid":"other","workspaceId":owner["workspaceId"]}),
                || Ok(())
            )
            .is_err()
        );
    }
    #[test]
    fn automatic_connect_rejects_missing_stale_or_wrong_member_seed_without_changes() {
        let (store, owner, plan) = connect_fixture();
        let missing = connect_seed(&store, &owner, || Ok(())).unwrap_err();
        assert!(missing.contains("准备信息缺失"));
        write_connect_seed(&store, &plan);
        let wrong = connect_seed(
            &store,
            &json!({"uid":"other","workspaceId":owner["workspaceId"]}),
            || Ok(()),
        )
        .unwrap_err();
        assert!(wrong.contains("原成员账号"));
        let mut stale = plan.clone();
        stale["nativeBaseRevision"] = json!(6);
        write_connect_seed(&store, &stale);
        let error = connect_seed(&store, &owner, || Ok(())).unwrap_err();
        assert!(error.contains("过期"));
        assert!(!error.contains("接入计划"));
        assert_eq!(
            workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"],
            false
        );
        let c = Connection::open(&store.path).unwrap();
        assert_eq!(
            c.query_row::<i64, _, _>(
                "SELECT json_extract(document,'$.revision') FROM workbench_state WHERE id=1",
                [],
                |row| row.get(0)
            )
            .unwrap(),
            7
        );
        assert!(
            !store
                .path
                .parent()
                .unwrap()
                .join("cloud-cutover-backups")
                .exists()
        );
        let runtime = CloudRuntime::new(std::path::Path::new("unused-cloud-test-data")).unwrap();
        assert!(
            dispatch(
                &runtime,
                &store,
                "connect",
                json!({"path":"arbitrary.json"})
            )
            .unwrap_err()
            .contains("不接受路径")
        );
    }
    #[test]
    fn automatic_connect_checks_session_after_preflight_and_rolls_back_failed_apply() {
        let (store, owner, plan) = connect_fixture();
        write_connect_seed(&store, &plan);
        let checks = AtomicUsize::new(0);
        assert!(
            connect_seed(&store, &owner, || {
                if checks.fetch_add(1, Ordering::SeqCst) == 0 {
                    Ok(())
                } else {
                    Err("fixture logout".into())
                }
            })
            .is_err()
        );
        assert_eq!(
            workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"],
            false
        );
        assert!(
            !store
                .path
                .parent()
                .unwrap()
                .join("cloud-cutover-backups")
                .exists()
        );
        let c = Connection::open(&store.path).unwrap();
        c.execute_batch("CREATE TRIGGER reject_auto_connect BEFORE INSERT ON workbench_cloud_meta BEGIN SELECT RAISE(ABORT,'fixture failure'); END;").unwrap();
        assert!(connect_seed(&store, &owner, || Ok(())).is_err());
        assert_eq!(
            workbench_store::cloud_checkpoint_status(&store).unwrap()["initialized"],
            false
        );
        assert_eq!(
            c.query_row::<i64, _, _>(
                "SELECT json_extract(document,'$.revision') FROM workbench_state WHERE id=1",
                [],
                |row| row.get(0)
            )
            .unwrap(),
            7
        );
        assert_eq!(
            c.query_row::<i64, _, _>("SELECT count(*) FROM workbench_activity", [], |row| row
                .get(0))
                .unwrap(),
            0
        );
        c.execute_batch("DROP TRIGGER reject_auto_connect").unwrap();
        assert_eq!(
            connect_seed(&store, &owner, || Ok(())).unwrap()["connected"],
            true
        );
    }
    #[test]
    fn cancel_before_asset_dispatch_remains_recorded_without_waiting_for_gates() {
        let runtime = CloudRuntime::new(std::path::Path::new("unused-cloud-test-data")).unwrap();
        let store = store();
        let operation = uuid::Uuid::new_v4().to_string();
        let _identity = runtime.identity_gate.read().unwrap();
        let _assets = runtime.assets_gate.lock().unwrap();
        let result = dispatch(
            &runtime,
            &store,
            "assetsCancel",
            json!({"operationId":operation}),
        )
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&result.body).unwrap()["cancelled"],
            true
        );
        // The late job is rejected before trying either gate or requiring login.
        let error = ensure_assets(
            &runtime,
            &store,
            &json!({"operationId":operation,"urls":[]}),
            false,
        )
        .unwrap_err();
        assert!(error.contains("暂停"));
        assert!(asset_operation(&json!({"operationId":"invalid"})).is_err());
    }
    #[test]
    fn cancel_leaves_current_four_assets_and_does_not_start_the_next_image() {
        let runtime =
            Arc::new(CloudRuntime::new(std::path::Path::new("unused-cloud-test-data")).unwrap());
        let store = store();
        let operation = uuid::Uuid::new_v4().to_string();
        let epoch = runtime.asset_cancel_epoch.load(Ordering::SeqCst);
        let started = Arc::new(AtomicUsize::new(0));
        let completed = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(std::sync::Barrier::new(5));
        let (sender, receiver) = mpsc::channel();
        let other = runtime.clone();
        let other_operation = operation.clone();
        let other_started = started.clone();
        let other_completed = completed.clone();
        let other_barrier = barrier.clone();
        let worker = std::thread::spawn(move || {
            let urls: Vec<String> = (0..20).map(|n| n.to_string()).collect();
            bounded_assets(&urls, |_| {
                check_asset_operation(&other, &other_operation, epoch)?;
                other_started.fetch_add(1, Ordering::SeqCst);
                sender.send(()).unwrap();
                other_barrier.wait();
                other_completed.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        });
        for _ in 0..4 {
            receiver.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        dispatch(
            &runtime,
            &store,
            "assetsCancel",
            json!({"operationId":operation}),
        )
        .unwrap();
        barrier.wait();
        assert!(worker.join().unwrap().is_err());
        assert_eq!(started.load(Ordering::SeqCst), 4);
        assert_eq!(completed.load(Ordering::SeqCst), 4);
        let previous_epoch = runtime.asset_cancel_epoch.load(Ordering::SeqCst);
        dispatch(&runtime, &store, "logout", json!({})).unwrap();
        assert!(runtime.cancelled_assets.lock().unwrap().is_empty());
        assert!(check_asset_operation(&runtime, &operation, previous_epoch).is_err());
    }
    #[test]
    fn serialized_payload_parse_errors_never_echo_credentials() {
        assert!(parse_payload("{}").unwrap().is_object());
        for input in ["[1]", "null", "{\"password\":\"test-secret\", invalid"] {
            let error = parse_payload(input).unwrap_err();
            assert!(!error.contains("test-secret"));
            assert!(!error.contains(input));
        }
    }
    fn store() -> WorkbenchStore {
        // 使用短暂存根，避免源码在深层验收副本时使 Win32 测试文件名超过 MAX_PATH。
        let root = std::env::temp_dir()
            .join("diy-cloud-native-tests")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&root).unwrap();
        WorkbenchStore {
            path: root.join("workbench.sqlite"),
            assets: root.join("assets"),
        }
    }
    #[test]
    fn content_cache_is_verified_atomic_and_preserves_wrong_existing_bytes() {
        let store = store();
        let bytes = b"test-native-image";
        let name = format!("{:x}.png", Sha256::digest(bytes));
        assert!(asset_name(&format!("/uploads/{name}")).is_ok());
        assert!(asset_name("/uploads/../secret.png").is_err());
        cache_bytes(&store, &name, bytes).unwrap();
        let path = store.assets.join("uploads").join(&name);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        cache_bytes(&store, &name, bytes).unwrap();
        fs::write(&path, b"wrong-existing-owned-fixture").unwrap();
        assert!(cache_bytes(&store, &name, bytes).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"wrong-existing-owned-fixture");
        assert!(cache_bytes(&store, &name, b"bad-hash").is_err());
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }
    #[test]
    fn four_asset_lanes_finish_each_independent_image_and_stop_on_failure() {
        let urls: Vec<String> = (0..24).map(|n| n.to_string()).collect();
        let active = AtomicUsize::new(0);
        let high = AtomicUsize::new(0);
        let done = AtomicUsize::new(0);
        bounded_assets(&urls, |_| {
            let count = active.fetch_add(1, Ordering::SeqCst) + 1;
            high.fetch_max(count, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(3));
            active.fetch_sub(1, Ordering::SeqCst);
            done.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();
        assert_eq!(done.load(Ordering::SeqCst), 24);
        assert_eq!(high.load(Ordering::SeqCst), 4);
        let calls = AtomicUsize::new(0);
        assert!(
            bounded_assets(&urls, |_| {
                calls.fetch_add(1, Ordering::SeqCst);
                Err("fixture failure".into())
            })
            .is_err()
        );
        assert!(calls.load(Ordering::SeqCst) <= 4);
    }
    #[test]
    fn logout_invalidates_epoch_without_waiting_for_identity_reader() {
        let runtime =
            Arc::new(CloudRuntime::new(std::path::Path::new("unused-cloud-test-data")).unwrap());
        let store = store();
        let (started, ready) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let other = runtime.clone();
        let worker = std::thread::spawn(move || {
            let _guard = other.identity_gate.read().unwrap();
            started.send(()).unwrap();
            wait.recv().unwrap();
        });
        ready.recv().unwrap();
        let result = dispatch(&runtime, &store, "logout", json!({})).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&result.body).unwrap()["authenticated"],
            false
        );
        assert_eq!(runtime.epoch.load(Ordering::SeqCst), 1);
        release.send(()).unwrap();
        worker.join().unwrap();
    }
}

/// Large controller documents stay serialized until the blocking thread, keeping
/// the renderer's main thread free of whole-checkpoint parse/stringify work.
#[tauri::command]
// 接收序列化请求体后走相同原生边界，避免绕过成员和队列校验。
pub async fn cloud_native_json_request(
    action: String,
    payload_json: String,
    store: tauri::State<'_, WorkbenchStore>,
    runtime: tauri::State<'_, Arc<CloudRuntime>>,
) -> Result<ApiResponse, String> {
    let store = store.inner().clone();
    let runtime = Arc::clone(runtime.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let result = parse_payload(&payload_json)
            .and_then(|payload| dispatch(&runtime, &store, &action, payload));
        match result {
            Ok(result) => result,
            Err(message) => response(400, json!({"error":message})),
        }
    })
    .await
    .map_err(|_| "云同步任务异常，本机数据已保留".into())
}

fn parse_payload(raw: &str) -> Result<Value, String> {
    if raw.len() > 512 * 1024 * 1024 {
        return Err("云同步请求过大".into());
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| "云同步请求JSON格式无效")?;
    if !value.is_object() {
        return Err("云同步请求须为对象".into());
    }
    Ok(value)
}

// 正式版忽略旧云接入文件，兼容构建仍按文件显式配置旧认证。
#[cfg(all(test,not(feature="nas-acceptance")))]
#[test]
fn nas_local_auth_ignores_legacy_cloud_configuration(){
    let dir=std::env::temp_dir().join(format!("diy-auth-{}",uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let file=dir.join("integrations.json");
    assert_eq!(CloudRuntime::new(&dir).unwrap().transport.status().unwrap()["configured"],false);
    std::fs::write(&file,br#"{"version":1,"cloud":{"envId":"override-demo","endpoint":"https://example.invalid/"}}"#).unwrap();
    let runtime=CloudRuntime::new(&dir).unwrap();
    if cfg!(feature="formal-nas-client"){
        assert_eq!(runtime.transport.status().unwrap()["configured"],false);
    }else{
        assert!(runtime.transport.environment().starts_with("override-demo@"));
    }
    std::fs::write(&file,b"invalid-json").unwrap();
    assert_eq!(CloudRuntime::new(&dir).is_ok(),cfg!(feature="formal-nas-client"));
}

// 只允许正式工作台主窗口调用；只读核对模式始终拒绝。
#[tauri::command]
pub async fn company_saved_product(runtime:tauri::State<'_,Arc<CloudRuntime>>,webview:tauri::Webview,shop:String,actor:[String;2],input:Value)->Result<Value,String>{
    #[cfg(all(feature="company-shipment-sync",not(feature="ff07-company-trial")))]
    {
        if webview.label()!="main"||webview.window().label()!="main"||runtime.saved_sku_audit_read_only()||!runtime.nas_main{return Err("当前窗口不允许商品同步".into())}
        let runtime=Arc::clone(runtime.inner());
        tauri::async_runtime::spawn_blocking(move||runtime.ff07.publish_saved(&runtime.transport,&shop,&actor,input)).await.map_err(|_|"请核对商品同步结果".to_string())?
    }
    #[cfg(not(all(feature="company-shipment-sync",not(feature="ff07-company-trial"))))]
    {let _=(runtime,webview,shop,actor,input);Err("当前版本未开启公司同步".into())}
}

// 仅手工指定正式工作台目录时使用正常登录走完整只读链路，不输出身份、价格或商品内容。
#[cfg(all(test,feature="company-shipment-sync",not(feature="company-nas-pilot")))]
#[test]
#[ignore = "需本机工作台已登录，读取正式库存，仅报告行数"]
fn formal_erp_readonly_roundtrip() {
    let folder=std::path::PathBuf::from(std::env::var_os("DIYTOOLS_ERP_PREVIEW_DATA").expect("需指定工作台数据目录"));
    let runtime=CloudRuntime::new(&folder).expect("工作台连接初始化失败");
    assert!(runtime.nas_main && !runtime.saved_sku_audit_read_only());
    let transport=&runtime.transport;
    transport.personal_verify().expect("登录未完成");
    assert!(transport.nas_actor().is_some(),"需要扫码");
    for shop in ["intel","gigabyte","jonsbo"] {
        // 与界面一致：整批读取若超时则从头分页，续读时核对余量、标记与货号顺序。
        let started=std::time::Instant::now();
        let mut last=None::<String>;
        let mut total=None;
        let mut stamp=None::<String>;
        let (mut count,mut usable)=(0usize,0usize);
        loop {
            let response=if last.is_none(){
                transport.company_inventory_page(shop,None,None,true,true).or_else(|e|{
                    if e.code!="REQUEST_TIMEOUT" {return Err(e);}
                    println!("{shop} full timeout, retry by cursor");
                    transport.company_inventory_page(shop,None,None,false,true)
                })
            }else{
                transport.company_inventory_page(shop,last.as_deref().map(|id|("gt",id)),None,false,true)
            };
            let (status,body)=response.unwrap_or_else(|err|panic!("{shop}: {}",err.code));
            assert_eq!(status,200);
            let rows=body["rows"].as_array().expect("缺少库存");
            assert!(!rows.is_empty());
            let remaining=body["range"].as_str().unwrap().split_once('/').unwrap().1.parse::<usize>().unwrap();
            assert_eq!(*total.get_or_insert(remaining),count+remaining);
            for row in rows {
                let id=row["i"].as_str().expect("货号缺失");
                assert!(last.as_ref().is_none_or(|old|old.parse::<u128>().unwrap()<id.parse::<u128>().unwrap()));
                last=Some(id.into());
                assert!(row["t"].as_str()==Some(stamp.get_or_insert_with(||row["t"].as_str().unwrap().to_owned()).as_str()));
                if row["c"].is_number()&&row["a"].is_number()&&row["q"].is_number(){usable+=1;}
            }
            count+=rows.len();
            if count==total.unwrap(){break;}
        }
        println!("{shop} rows={count} usable={usable} elapsed={:?}",started.elapsed());
        assert!(usable>0);
    }
}

// 仅在独立测试目录用回环 HTTPS、合成成员与 TDS 服务验证正式账号路径，不访问真实凭据。
#[cfg(all(test,windows,feature="local-erp-sql"))]
#[test]
#[ignore="需要合成 NAS、只读 SQL 样本及签名组件通道"]
fn operations_native_sql_contract() {
    let exe=std::env::current_exe().unwrap();
    let root=exe.parent().unwrap();
    assert!(root.ends_with("ops-local-fixture") && root.join("local-fixture-only").is_file());
    let port=std::env::var("MOCK_AUTH_PORT").unwrap().parse::<u16>().unwrap();
    let sql=std::env::var("TRIAL_TEST_SQL_PORT").unwrap().parse::<u16>().unwrap();
    let base=reqwest::Url::parse(&format!("https://127.0.0.1:{port}/")).unwrap();
    let transport=CloudTransport::unconfigured().unwrap()
        .with_nas_ca(&std::fs::read(root.join("test-ca.pem")).unwrap()).unwrap()
        .with_nas_deployment("test-nas".into()).unwrap().with_local_nas_auth(&base).unwrap();
    let cloud=Arc::new(CloudRuntime::detail_fixture(transport,base.clone()));
    let temp=tempfile::tempdir().unwrap();
    let worker=crate::erp_session::ErpSessionState::default();
    worker.configure_vault(temp.path().join("sql-credentials.dpapi.json")).unwrap();
    let auth=&cloud.transport;
    let secret=uuid::Uuid::new_v4().to_string();
    auth.login("simulation",&secret).unwrap();
    let actor=auth.nas_actor().unwrap();
    let call=|kind:&str,shop:&str,input:Option<Value>|{
        let ids=if matches!(kind,"erp"|"erp-form"){vec!["100001".into()]}else{vec![]};
        tauri::async_runtime::block_on(read_erp_for_actor(kind.into(),Some(shop.into()),ids,input,
            Some(true),actor.clone(),cloud.clone(),&worker)).map(|res|{
            assert_eq!(res.status,200);
            let body:Value=serde_json::from_str(&res.body).unwrap();
            assert!(body.get("password").is_none() && body["settings"].get("password").is_none());
            body
        })
    };
    cloud.check_nas_profile().unwrap();
    assert!(auth.check_nas_deployment(&reqwest::Url::parse("https://127.0.0.1:1/").unwrap()).is_err());
    let (_,me)=auth.nas_request(base.join("/api/v1/me").unwrap(),reqwest::Method::GET,None,Some(actor.clone())).unwrap();
    assert_eq!(me["name"],"样本运营");
    let png=b"\x89PNG\r\n\x1a\n";
    let path=format!("/images/{:x}.png",Sha256::digest(png));
    assert!(cloud.nas_image(&path,None).is_err());
    assert_eq!(cloud.nas_image(&path,Some("shop_id=intel")).unwrap().1,png);
    assert!(call("erp-catalog","gigabyte",None).is_err());
    assert!(call("erp-status","jonsbo",None).is_err());
    assert_eq!(call("erp-status","intel",None).unwrap()["saved"],false);
    let form=json!({"settings":{"server":"127.0.0.1","user":"fixture","port":sql,"database":"fixture",
        "encrypt":false,"trustServerCertificate":false},"password":uuid::Uuid::new_v4().to_string(),"remember":true});
    let data=call("erp-form","intel",Some(form)).unwrap();
    assert_eq!(data["rows"][0]["stockAvailable"].as_f64(),Some(-2.0));
    assert_eq!(data["rows"][0]["stockIncomingAvailable"].as_f64(),Some(4.0));
    assert_eq!(data["rows"][0]["erp"].as_f64(),Some(101.25));
    assert_eq!(call("erp-status","intel",None).unwrap()["saved"],true);
    assert_eq!(call("erp","intel",None).unwrap()["rows"],data["rows"]);
    assert_eq!(call("erp-catalog","intel",None).unwrap()["total"],2);
    // 夹具在下一次查询发出后撤回本店运营权限，不能交付成本，也不能清除连接。
    assert!(call("erp","intel",None).is_err());
    assert!(call("erp-clear","intel",None).is_err());
    auth.logout().unwrap();
    assert!(call("erp-catalog","intel",None).is_err());
}
