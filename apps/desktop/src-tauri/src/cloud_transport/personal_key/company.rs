//! 公司 OAuth 由原生持有本次 Cookie，WebView 仅承载钉钉授权交互。
use super::*;
use crate::company_login_diagnostics::{network_error, record};
use reqwest::header::{CONTENT_TYPE, COOKIE, LOCATION, SET_COOKIE};
use sha2::Digest;
#[cfg(feature = "company-accounting-interface")]
mod accounting;
use crate::company_runtime::{START, WORKSPACE, INVENTORY_VIEW};
pub(crate) use crate::company_runtime::{ORIGIN, CALLBACK};
#[cfg(feature="company-inventory-test")]
mod product_audit;
#[cfg(any(feature="ff07-company-trial",feature="company-shipment-sync"))]
pub(crate) mod ff07;
#[cfg(feature="company-inventory-test")]
pub(crate) use product_audit::capture_products;
// 库存只取数量及有权看到的 ERP 单价，核算价走独立接口。
const INVENTORY_FIELDS: &str = "goods_id::text,商品名称,商品编码,大分类,总数量,可销数,最终可销,待入可销,单价成本,同步时间";
// ERP 预览的 SQL 投影与普通库存字段相同，缩短逐行重复的 JSON 键。
const ERP_PREVIEW_FIELDS: &str = "i:goods_id::text,n:商品名称,s:商品编码,k:大分类,o:总数量,v:可销数,a:最终可销,q:待入可销,c:单价成本,t:同步时间";

fn inventory_field_names(fields: &str) -> Vec<&str> {
    fields.split(',').map(|field| {
        let name = field.split_once("::").map_or(field, |(name,_)| name);
        name.split_once(':').map_or(name, |(alias,_)| alias)
    }).collect()
}

fn decode_inventory(raw: &[u8], encoding: &str, limit: usize) -> Result<Value, NasRequestError> {
    let parse = |bytes:&[u8]| serde_json::from_slice(bytes).map_err(|_| (503,"INVALID_API_RESPONSE").into());
    match encoding {
        ""|"identity" => parse(raw),
        // 压缩响应和解压净数据分别限制大小，旧网关忽略压缩协商时仍能正常读取。
        "gzip" => parse(&read_nas_bounded(flate2::read::MultiGzDecoder::new(raw),limit)?),
        _ => Err((503,"INVALID_API_RESPONSE").into()),
    }
}

// 仅 ERP 整批预览使用并行窗口。首包响应头先给出精确总量，避免盲发空页。
const ERP_PAGE: usize = 5000;
fn inventory_window(range: Option<&str>) -> Option<(usize, usize)> {
    let (first, total) = range?.strip_prefix("0-")?.split_once('/')?;
    let size = first.parse::<usize>().ok()?.checked_add(1)?;
    let total = total.parse::<usize>().ok()?;
    if !(1000..=ERP_PAGE).contains(&size) || total <= size || total > 100_000 {
        return None;
    }
    Some((size, total))
}

// 额外页与首页共享同一授权及字段投影，必须逐页满足区间、总数、快照和行数。
fn inventory_tail(
    request: reqwest::blocking::RequestBuilder, start: usize, size: usize,
    total: usize, revision: Option<&str>, limit: usize,
) -> Result<(Vec<Value>, usize), NasRequestError> {
    let reply = request.query(&[("offset", start)]).send().map_err(nas_send_error)?;
    if !reply.status().is_success() {
        return Err(inventory_http_error(reply.status()));
    }
    let end = (start + size).min(total);
    let expected = format!("{start}-{}/{total}", end - 1);
    let header = |name: &str| reply.headers().get(name).and_then(|v| v.to_str().ok());
    if header("content-range") != Some(expected.as_str()) ||
        header("x-workbench-inventory-snapshot") != revision {
        return Err((503, "INVALID_API_RESPONSE").into());
    }
    let encoding = header("content-encoding").unwrap_or("").to_ascii_lowercase();
    let raw = read_nas_bytes(reply, limit)?;
    match decode_inventory(&raw, &encoding, limit)? {
        Value::Array(rows) if rows.len() == end - start => Ok((rows, raw.len())),
        _ => Err((503, "INVALID_API_RESPONSE").into()),
    }
}

fn inventory_http_error(status: reqwest::StatusCode) -> NasRequestError {
    match status.as_u16() {
        401 => (401, "UNAUTHENTICATED"),
        403 => (403, "FORBIDDEN"),
        504 => (504, "REQUEST_TIMEOUT"),
        _ => (503, "NETWORK_OR_RESPONSE_ERROR"),
    }.into()
}

fn project_group_header(group: &str) -> String {
    group.bytes().map(|byte| format!("%{byte:02X}")).collect()
}
const ORG: &str = "cq360";
// 左侧为工作台稳定标识，右侧为公司权限接口返回的线上店完整名称。线下店不在映射中。
const COMPANY_SHOPS: [(&str, &str); 3] = [
    ("intel", "DY-英特尔官方旗舰店"),
    ("gigabyte", "DY-技嘉旗舰店"),
    ("jonsbo", "DY-乔思伯官旗"),
];

struct Attempt {
    id: uuid::Uuid,
    state: String,
    cookie: HeaderValue,
    deadline: Instant,
    epoch: u64,
}

pub(super) fn exchange_request(
    http: &Client,
    key: &str,
    endpoint: &str,
) -> Result<reqwest::blocking::RequestBuilder, Failure> {
    let mut header = HeaderValue::from_str(key).map_err(|_| Failure::Identity)?;
    header.set_sensitive(true);
    // 兼容已签发的员工密钥，重开和续票统一使用当前的公司请求头。
    Ok(http
        .post(endpoint)
        .timeout(Duration::from_secs(8))
        .header("X-ACCESS-KEY", header))
}

pub(crate) struct CompanyAuth {
    pub(super) http: Client,
    flow: Mutex<Flow>,
    #[cfg(test)]
    pub(super) fixture_origin: Option<String>,
}

enum Flow {
    Idle,
    Starting(uuid::Uuid),
    Browsing(Attempt),
    Completing(uuid::Uuid),
    Complete(uuid::Uuid),
}

impl Flow {
    fn id(&self) -> Option<uuid::Uuid> {
        match self {
            Self::Idle => None,
            Self::Browsing(attempt) => Some(attempt.id),
            Self::Starting(id) | Self::Completing(id) | Self::Complete(id) => Some(*id),
        }
    }
}

fn opaque(value: &str, upper: usize) -> bool {
    valid_field(value, upper)
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'~'))
}

pub(crate) fn company_callback(url: &reqwest::Url) -> bool {
    url.origin().ascii_serialization() == ORIGIN
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == CALLBACK
}

fn ordinary_start(location: &str) -> Option<(reqwest::Url, String)> {
    let url: reqwest::Url = location.parse().ok()?;
    if url.origin().ascii_serialization() != "https://login.dingtalk.com"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/oauth2/auth"
        || url.fragment().is_some()
    {
        return None;
    }
    let mut pairs = std::collections::BTreeMap::new();
    for (key, value) in url.query_pairs() {
        if pairs.insert(key.into_owned(), value.into_owned()).is_some() {
            return None;
        }
    }
    if pairs.get("redirect_uri")? != &format!("{ORIGIN}{CALLBACK}")
        || pairs.get("response_type")? != "code"
        || pairs.contains_key("next")
    {
        return None;
    }
    let state = pairs.remove("state").filter(|value| opaque(value, 128))?;
    Some((url, state))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CallbackRejection {
    Endpoint,
    Fragment,
    QueryEncoding,
    UnknownParameter,
    DuplicateParameter,
    MissingState,
    MissingCode,
    StateMismatch,
    InvalidCode,
    ConflictingAliases,
    NoActiveAttempt,
    AttemptChanged,
    AttemptExpired,
    LockUnavailable,
}

impl CallbackRejection {
    fn report(self) -> String {
        // 只写固定事件名，授权码、状态值和完整回调地址始终留在本机内存。
        let (event, message) = match self {
            Self::Endpoint => ("endpoint_rejected", "授权回调地址未通过校验，请重新扫码。"),
            Self::Fragment => ("fragment_rejected", "授权回调地址带有异常片段，请重新扫码。"),
            Self::QueryEncoding => ("invalid_query_encoding", "授权回调参数编码有误，请重新扫码。"),
            Self::UnknownParameter => ("unexpected_parameter", "授权回调含有未预期的参数，请重新扫码。"),
            Self::DuplicateParameter => ("duplicate_parameter", "授权回调含有重复参数，请重新扫码。"),
            Self::MissingState => ("missing_state", "授权回调缺少会话状态，请重新扫码。"),
            Self::MissingCode => ("missing_code", "授权回调缺少授权码，请重新扫码。"),
            Self::StateMismatch => ("state_mismatch", "授权回调与当前登录会话不一致，请重新扫码。"),
            Self::InvalidCode => ("invalid_code", "授权回调中的授权码格式无效，请重新扫码。"),
            Self::ConflictingAliases => ("code_alias_conflict", "授权回调中的两种授权码不一致，请重新扫码。"),
            Self::NoActiveAttempt => ("attempt_missing_or_consumed", "本次授权已关闭或处理过，请重新扫码。"),
            Self::AttemptChanged => ("attempt_changed", "当前登录尝试已变更，请重新扫码。"),
            Self::AttemptExpired => ("attempt_expired", "本次授权已过期，请刷新二维码后重试。"),
            Self::LockUnavailable => ("attempt_lock_unavailable", "本机授权状态暂时不可用，请重新扫码。"),
        };
        record("callback", "rejected_before_request", None);
        record("callback", event, None);
        message.into()
    }
}

fn validate_callback(url: &reqwest::Url, expected: &str) -> Result<bool, CallbackRejection> {
    use CallbackRejection::*;
    if !company_callback(url) { return Err(Endpoint); }
    if url.fragment().is_some() { return Err(Fragment); }
    let query = url.query().unwrap_or_default();
    if !query.split('%').skip(1).all(|part| {
        part.as_bytes().get(..2).is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    }) {
        return Err(QueryEncoding);
    }
    let mut state = None;
    let mut code = None;
    let mut auth_code = None;
    for (name, value) in url.query_pairs() {
        let field = match name.as_ref() {
            "state" => &mut state,
            "code" => &mut code,
            "authCode" => &mut auth_code,
            _ => return Err(UnknownParameter),
        };
        if field.replace(value).is_some() { return Err(DuplicateParameter); }
    }
    let state = state.as_deref().filter(|value| !value.is_empty()).ok_or(MissingState)?;
    if code.is_none() && auth_code.is_none() { return Err(MissingCode); }
    for value in [&code, &auth_code].into_iter().flatten() {
        // 按 OAuth 表单编码解码一次。允许合法转义的可打印授权码，拒绝空串、空格和控制字符。
        if !valid_field(value, 2048) || !value.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(InvalidCode);
        }
    }
    // 钉钉可能同时回传现代与兼容别名。各自只出现一次，并且只能指向同一个授权码。
    let matching_aliases = match (code, auth_code) {
        (Some(code), Some(auth_code)) if code != auth_code => return Err(ConflictingAliases),
        (Some(_), Some(_)) => true,
        _ => false,
    };
    if state != expected { return Err(StateMismatch); }
    Ok(matching_aliases)
}

enum EntryFailure { Connect, Timeout, Request }

// 只补一次快速建连失败，共用原预算。取消后丢弃迟到的结果，不重放扫码回调。
fn open_entry<T>(active: impl Fn() -> Result<(),String>,
                 mut send: impl FnMut(Duration) -> Result<T,EntryFailure>) -> Result<T,String> {
    let started = Instant::now();
    let mut retried = false;
    loop {
        active()?;
        let remaining = Duration::from_secs(8).checked_sub(started.elapsed())
            .ok_or("连接公司扫码入口超时，请重试。")?;
        let result = send(remaining);
        active()?;
        match result {
            Ok(reply) => return Ok(reply),
            Err(EntryFailure::Connect) if !retried && started.elapsed() < Duration::from_millis(1500) => {
                retried = true;
                record("bootstrap", "retry", None);
                std::thread::sleep(Duration::from_millis(250));
            }
            Err(EntryFailure::Timeout) => return Err("连接公司扫码入口超时，请重试。".into()),
            Err(_) => return Err("公司扫码入口连接失败，请检查网络后重试。".into()),
        }
    }
}

impl CompanyAuth {
    pub(super) fn employee_url(&self,path:&str)->String{
        #[cfg(test)]
        if let Some(base)=&self.fixture_origin{return format!("{base}{path}");}
        format!("{ORIGIN}{path}")
    }
    fn claim_callback(&self, id: uuid::Uuid, url: &reqwest::Url) -> Result<(Attempt, bool), CallbackRejection> {
        use CallbackRejection::*;
        let mut flow = self.flow.lock().map_err(|_| LockUnavailable)?;
        let Flow::Browsing(attempt) = &*flow else { return Err(NoActiveAttempt); };
        if attempt.id != id { return Err(AttemptChanged); }
        if Instant::now() >= attempt.deadline { return Err(AttemptExpired); }
        let matching_aliases = validate_callback(url, &attempt.state)?;
        // 同一把锁内领取回调，旧代和重复回调不能推进当前授权。
        let Flow::Browsing(attempt) = std::mem::replace(&mut *flow, Flow::Completing(id)) else { unreachable!() };
        Ok((attempt, matching_aliases))
    }

    fn starting(&self, id: uuid::Uuid) -> Result<(), String> {
        let flow = self.flow.lock().map_err(|_| "授权状态异常")?;
        if matches!(*flow, Flow::Starting(current) if current == id) { return Ok(()); }
        Err("本次授权已取消".into())
    }

    fn completing(&self, id: uuid::Uuid) -> Result<(), String> {
        let flow = self.flow.lock().map_err(|_| CallbackRejection::LockUnavailable.report())?;
        if matches!(*flow, Flow::Completing(current) if current == id) { return Ok(()); }
        Err(CallbackRejection::AttemptChanged.report())
    }
}

fn staff_cookie(headers: &reqwest::header::HeaderMap) -> Option<HeaderValue> {
    let mut cookies = headers
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter(|value| value.starts_with("__Host-staff="));
    let mut fields = cookies.next()?.split(';');
    let assignment = fields.next()?;
    let options: Vec<_> = fields.map(str::trim).collect();
    if cookies.next().is_some()
        || !opaque(assignment.strip_prefix("__Host-staff=")?, 4096)
        || !["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]
            .iter()
            .all(|field| options.contains(field))
        || options
            .iter()
            .any(|field| field.to_ascii_lowercase().starts_with("domain="))
    {
        return None;
    }
    let mut cookie = HeaderValue::from_str(assignment).ok()?;
    cookie.set_sensitive(true);
    Some(cookie)
}

fn exact_names(value: &Value) -> Result<Vec<String>, Failure> {
    let mut names = std::collections::BTreeSet::new();
    for item in value.as_array().ok_or(Failure::Identity)? {
        let name = item
            .as_str()
            .filter(|name| valid_field(name, 128) && *name == name.trim())
            .ok_or(Failure::Identity)?;
        if !names.insert(name.to_owned()) {
            return Err(Failure::Identity);
        }
    }
    Ok(names.into_iter().collect())
}

pub(super) fn project(
    me: &Value,
    credential: &PersonalCredential,
) -> Result<(Value, Value), Failure> {
    let p = &me["permissions"];
    let user = &me["user"];
    if user["id"] != credential.subject || credential.workspace != WORKSPACE {
        return Err(Failure::Identity);
    }
    let name = user["name"]
        .as_str()
        .filter(|name| valid_field(name, 128))
        .ok_or(Failure::Identity)?;
    let names = exact_names(&p["store_names"])?;
    let writable = exact_names(&p["products"]["write_stores"])?;
    let groups = exact_names(&p["project_groups"])?;
    let all_groups = p["all_project_groups"].as_bool().ok_or(Failure::Identity)?;
    let inventory = p["module_levels"]["库存"]
        .as_u64()
        .ok_or(Failure::Identity)?
        > 0;
    let cost = p["module_levels"]["核算成本"]
        .as_u64()
        .ok_or(Failure::Identity)?
        > 0;
    if writable.iter().any(|name| !names.contains(name))
        || !names.is_empty() && groups.is_empty() && !all_groups
        || !writable.is_empty() && p["module_levels"]["商品管理"].as_u64() != Some(2)
    {
        return Err(Failure::Identity);
    }
    // 查看和商品写入标记共用同一份精确映射。工作台可用范围仍由本轮公司权限和项目组决定。
    let mut shops = serde_json::Map::new();
    let mut inventory_groups = serde_json::Map::new();
    let mut company_writable = Vec::new();
    for (id, official_name) in COMPANY_SHOPS {
        if !names.iter().any(|name| name == official_name) {
            continue;
        }
        let may_edit = writable.iter().any(|name| name == official_name);
        if !inventory && !cfg!(feature = "company-workbench-acceptance") {
            continue;
        }
        let mut rights = vec!["read"];
        if cost {
            rights.push("cost");
        }
        // 公司写权限只决定回环副本角色，真实库存端点始终只读。
        if cfg!(feature = "company-workbench-acceptance") {
            if inventory {
                rights.push("inventory");
            }
            if may_edit {
                rights.extend(["edit", "sync"]);
                if cost {
                    rights.push("export");
                }
            }
        }
        shops.insert(id.into(), json!(rights));
        if inventory {
            inventory_groups.insert(id.into(), json!(groups));
        }
        if may_edit {
            company_writable.push(id);
        }
    }
    let unmapped: Vec<_> = names
        .iter()
        .filter(|name| !COMPANY_SHOPS.iter().any(|(_, official)| *official == *name))
        .collect();
    // 本机样本服务只收到与员工稳定关联的匿名标识，不收到员工姓名或公司员工编号。
    let uid = format!(
        "cq360-local:{:x}",
        sha2::Sha256::digest(credential.subject.as_bytes())
    );
    let member = json!({"uid":uid,"workspaceId":WORKSPACE,"name":name});
    let access = json!({"uid":uid,"name":name,"displayName":name,"orgId":ORG,"employeeId":uid,
        "groups":groups,"allProjectGroups":all_groups,"shops":shops,"inventoryGroups":inventory_groups,
        "companyWritableShops":company_writable,"unmappedStores":unmapped,"company":true});
    Ok((access, member))
}

// 未绑定时只向本次扫码主窗口提供管理员需要的字段，不转发原始回调、票据或部门资料。
fn binding_info(status:u16, reply:&Value)->Option<Value>{
    if status!=403 || reply["status"]!="binding_required" {return None;}
    let who=&reply["who"];
    let field=|key:&str|who[key].as_str().filter(|s|valid_field(s,128)&&s.trim()==*s);
    Some(json!({"name":field("name")?,"corpId":field("corpId")?,
        "userid":field("userid")?,"unionid":field("unionid")?}))
}

impl CloudTransport {
    #[cfg(feature="company-nas-client")]
    pub(crate) fn with_formal_company(mut self, base: &reqwest::Url) -> Result<Self,String> {
        self=self.with_company_auth()?;
        let deployment=self.nas_deployment.as_ref().ok_or("公司登录需要正式内网部署标识")?;
        self.environment=format!("cq360-nas:{deployment}@{base}");
        self.formal_company_nas=Some(base.clone());
        Ok(self)
    }

    pub(super) fn company_workbench_access(&self, me:&Value, credential:&PersonalCredential,
        jwt:&str, apikey:&str)->Result<(Value,Value),Failure>{
        self.company_login_access(Some(me),credential,jwt,apikey,None)
    }

    pub(super) fn company_login_access(&self, checked:Option<&Value>, credential:&PersonalCredential,
        jwt:&str, apikey:&str, attempt:Option<uuid::Uuid>)->Result<(Value,Value),Failure>{
        let base=self.formal_company_nas.as_ref();
        let supports_identity=base.map(|url|self.check_nas_identity_support(url)).transpose()
            .map_err(|(status,_)|{record("nas","health_failed",Some(status));Failure::NasUnavailable})?
            .unwrap_or(false);
        let combined=supports_identity && checked.is_none();
        // 旧 NAS 和独立公司业务仍使用原本人接口。新版只接受同一部署核实的姓名和账号。
        let fetched;
        let checked=if !combined && checked.is_none(){
            fetched=self.employee_http(ME,None,Some((jwt,apikey)),Some(&json!({})))?;
            Some(&fetched)
        }else{checked};
        if let Some(me)=checked {
            if me["user"]["id"]!=credential.subject||!me["permissions"].is_object(){return Err(Failure::Identity);}
            if base.is_none(){return project(me,credential);}
        }
        let base=base.ok_or(Failure::Identity)?;
        // 延续扫码取消检查，健康检查或旧版核权期间结束的尝试不能再发起建档。
        if let Some(id)=attempt {
            self.company.as_ref().ok_or(Failure::Identity)?.completing(id).map_err(|_|Failure::Temporary)?;
        }
        let uid=format!("cq360:{}",credential.subject.to_ascii_lowercase());
        let deployment=self.nas_deployment.as_deref().ok_or(Failure::Identity)?;
        let mut request=self.nas_client.as_ref().ok_or(Failure::Identity)?
            .get(base.join("/api/v1/me").map_err(|_|Failure::Identity)?)
            .header("x-workbench-deployment",deployment).header("apikey",secret_header(apikey).ok_or(Failure::Identity)?);
        // 保留授权重核时已有公司本人信息，仍要求支持该协议的 NAS 在建档前比对主体。
        if supports_identity {request=request.header("x-workbench-company-uid",&uid);}
        let reply=request
            // NAS 上游核验可用满 8 秒，预留网络和本地权限查询时间。
            .bearer_auth(jwt).timeout(Duration::from_secs(if cfg!(feature="detail-lab"){14}else{8})).send().map_err(|error|{
                network_error("nas",&error);
                if error.is_timeout(){Failure::NasTimeout}else{Failure::NasUnavailable}
            })?;
        let status=reply.status().as_u16();
        record("nas","member",Some(status));
        if reply.headers().get("x-workbench-deployment").and_then(|value|value.to_str().ok())!=Some(deployment){
            return Err(Failure::Identity);
        }
        // 拒绝本次准入，下一次显式重试才重新换票。项目权限拒绝不触发换票。
        if status==401{return Err(Failure::Expired);}
        if status==403{return Err(Failure::Forbidden);}
        // 仅按本部署的固定错误码识别上游故障，不能把一般 503 判定为公司超时。
        if status!=200 {
            if status==503 && read_nas_json(reply,LIMIT).is_ok_and(|v|v["error"]=="COMPANY_VERIFIER_UNAVAILABLE"){
                return Err(Failure::CompanyUnavailable);
            }
            return Err(Failure::NasUnavailable);
        }
        let member=read_nas_json(reply,LIMIT).map_err(|_|Failure::NasUnavailable)?;
        let workspace=member["workspace_id"].as_str().filter(|id|valid_field(id,128)).ok_or(Failure::Identity)?;
        if member["uid"]!=uid||member["deployment_id"]!=deployment||member["ok"]!=true{return Err(Failure::Identity);}
        let mut shops=serde_json::Map::new();
        for entry in member["shops"].as_array().ok_or(Failure::Identity)?{
            let shop=entry["shop_id"].as_str().filter(|id|matches!(*id,"intel"|"gigabyte"|"jonsbo")).ok_or(Failure::Identity)?;
            let role=entry["role"].as_str().filter(|role|matches!(*role,"viewer"|"sales"|"operations")).ok_or(Failure::Identity)?;
            if shops.insert(shop.into(),json!(role)).is_some(){return Err(Failure::Identity);}
        }
        if shops.is_empty(){return Err(Failure::Forbidden);}
        let name=checked.map_or(&member["company_name"],|me|&me["user"]["name"])
            .as_str().filter(|name|valid_field(name,128)).ok_or(Failure::Identity)?;
        Ok((json!({"uid":uid,"name":name,"shops":shops}),json!({"uid":uid,"workspaceId":workspace,"name":name})))
    }

    pub(crate) fn with_company_auth(mut self) -> Result<Self, String> {
        self.environment="cq360-company-verification".into();
        self.company = Some(CompanyAuth {
            http: nas_system_tls_client()?,
            flow: Mutex::new(Flow::Idle),
            #[cfg(test)]
            fixture_origin:None,
        });
        Ok(self)
    }

    pub(crate) fn company_begin(&self, id: uuid::Uuid) -> Result<(), String> {
        let mut flow = self.company.as_ref().ok_or("公司授权未配置")?.flow.lock().map_err(|_| "授权状态异常")?;
        if !matches!(*flow, Flow::Idle) { return Err("请先结束上一轮扫码".into()); }
        *flow = Flow::Starting(id);
        Ok(())
    }

    pub(crate) fn company_view_active(&self, id: uuid::Uuid) -> bool {
        self.company.as_ref().and_then(|auth| auth.flow.lock().ok())
            .is_some_and(|flow| matches!(&*flow, Flow::Browsing(attempt) if attempt.id == id))
    }

    pub(crate) fn company_current(&self, id: uuid::Uuid) -> bool {
        self.company.as_ref().and_then(|auth| auth.flow.lock().ok())
            .is_some_and(|flow| flow.id() == Some(id))
    }

    pub(crate) fn company_start(&self, id: uuid::Uuid) -> Result<reqwest::Url, String> {
        let company = self.company.as_ref().ok_or("公司授权未配置")?;
        company.starting(id)?;
        let state = self.state()?;
        if state.personal.remembered() || state.session.is_some() {
            return Err("请先退出当前账号".into());
        }
        let epoch = state.epoch;
        drop(state);
        let _gate = self.gate()?;
        self.check_epoch(epoch)?;
        company.starting(id)?;
        record("bootstrap", "started", None);
        let start = open_entry(
            || { self.check_epoch(epoch)?; company.starting(id) },
            |remaining| company.http.get(company.employee_url(START)).timeout(remaining).send()
                .map_err(|error| {
                    network_error("bootstrap", &error);
                    if error.is_timeout() { EntryFailure::Timeout }
                    else if error.is_connect() { EntryFailure::Connect }
                    else { EntryFailure::Request }
                }),
        )?;
        record("bootstrap", "http", Some(start.status().as_u16()));
        if start.status().as_u16() != 303 {
            return Err("公司入口未返回普通员工授权跳转".into());
        }
        let (url, state) = start
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .and_then(ordinary_start)
            .ok_or_else(|| {
                record("bootstrap", "invalid_redirect", None);
                "公司入口跳转或授权状态不符合协议"
            })?;
        let cookie = staff_cookie(start.headers()).ok_or_else(|| {
            record("bootstrap", "missing_session_cookie", None);
            "公司入口没有返回受信授权会话"
        })?;
        let attempt = Attempt {
            id,
            state,
            cookie,
            deadline: Instant::now() + Duration::from_secs(295),
            epoch,
        };
        self.check_epoch(epoch)?;
        let mut flow = company.flow.lock().map_err(|_| "授权状态异常")?;
        if !matches!(*flow, Flow::Starting(current) if current == id) {
            return Err("本次授权已取消".into());
        }
        *flow = Flow::Browsing(attempt);
        record("bootstrap", "ready", None);
        Ok(url)
    }

    pub(crate) fn company_cancel(&self, expected: Option<uuid::Uuid>) -> Result<Option<Value>, String> {
        // 与回调按相同顺序加锁，仅本轮完成事件可取回一次核验结果。
        let state = self.state()?;
        let mut flow = self.company.as_ref().ok_or("公司授权未配置")?.flow.lock().map_err(|_| "授权状态异常")?;
        if flow.id().is_some_and(|id| expected.is_none_or(|expected| expected == id)) {
            let now = Instant::now();
            let verified = matches!(*flow, Flow::Complete(id) if expected == Some(id))
                && !state.personal.blocked
                && state.personal.renew_at.is_some_and(|at| at > now)
                && state.session.as_ref().is_some_and(|session| session.tokens.expires > now);
            *flow = Flow::Idle;
            record("attempt", "closed", None);
            if verified { return Ok(state.personal.access.clone()); }
        }
        Ok(None)
    }

    pub(crate) fn company_complete(&self, id: uuid::Uuid, url: reqwest::Url) -> Result<Option<Value>, String> {
        let company = self.company.as_ref().ok_or("公司授权未配置")?;
        let (attempt, matching_aliases) = company.claim_callback(id, &url).map_err(CallbackRejection::report)?;
        let _gate = self.gate()?;
        self.check_epoch(attempt.epoch).map_err(|_| CallbackRejection::AttemptChanged.report())?;
        if Instant::now() >= attempt.deadline { return Err(CallbackRejection::AttemptExpired.report()); }
        company.completing(id)?;
        // Cookie 从本机主动请求的原生响应取得，只用于此固定回调。WebView 没有此 Cookie。
        if matching_aliases { record("callback", "matching_code_aliases", None); }
        record("callback", "request_started", None);
        let result = company
            .http
            .get(url)
            .header(COOKIE, attempt.cookie)
            .header(reqwest::header::ACCEPT, "application/json")
            // 扫码授权码仅消费一次，给公司回调留出处理时间，失败后由新一轮扫码重新领取。
            .timeout(Duration::from_secs(if cfg!(feature="detail-lab"){30}else{12}))
            .send()
            .map_err(|error| {
                network_error("callback", &error);
                if error.is_timeout() {"公司授权回调超时，请重新打开扫码。"}
                else {"公司授权回调连接失败，请检查网络后重新扫码。"}
            })?;
        let status = result.status().as_u16();
        record("callback", "http", Some(status));
        if !result
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|h| h.starts_with("application/json"))
        {
            record("callback", "unexpected_content_type", None);
            return Err("公司授权未返回普通员工 JSON，请核对员工入口部署".into());
        }
        let mut issued = read_nas_json(result, LIMIT).map_err(|_| {
            record("callback", "invalid_response", None);
            "公司授权返回内容无效"
        })?;
        if let Some(info)=binding_info(status,&issued){
            company.completing(id)?;
            record("callback","binding_required",None);
            return Ok(Some(info));
        }
        if status != 200 {
            return Err(if issued["status"] == "binding_required" {
                record("callback", "binding_required", None);
                "该钉钉员工还未绑定公司账号，请联系管理员"
            } else {
                "公司未确认员工授权，请重新扫码或联系管理员"
            }
            .into());
        }
        let credential = PersonalCredential {
            environment: self.environment.clone(),
            workspace: WORKSPACE.into(),
            subject: issued["user"]["id"].as_str().unwrap_or_default().into(),
            personal_key: issued
                .as_object_mut()
                .and_then(|fields| fields.remove("ACCESS_KEY"))
                .and_then(|secret| match secret {
                    Value::String(secret) => Some(secret),
                    _ => None,
                })
                .unwrap_or_default(),
        };
        if !credential.valid(&self.environment) {
            record("callback", "invalid_identity_or_key", None);
            return Err("公司签发结果缺少有效员工身份或密钥".into());
        }
        let ticket = Ticket::parse(&issued, &credential.subject).map_err(|_| {
            record("callback", "invalid_ticket", None);
            "公司授权回传的短期会话无效，请重新扫码。"
        })?;
        company.completing(id)?;
        record("permissions", "started", None);
        let (mut access, mut member) = self.company_login_access(None,&credential,&ticket.jwt,&ticket.apikey,Some(id))
            .map_err(|error| format!("公司员工准入：{}",error.message()))?;
        company.completing(id)?;
        if ticket.expires<=Instant::now(){return Err(Failure::Expired.message().into());}
        record("permissions","identity_checked",None);
        scrub_value(&mut access,&[&credential.personal_key,&ticket.jwt,&ticket.apikey]);
        scrub_value(&mut member,&[&credential.personal_key,&ticket.jwt,&ticket.apikey]);
        record("permissions", "verified", None);
        let mut state = self.state()?;
        if state.epoch != attempt.epoch || state.personal.remembered() {
            return Err("本次授权已取消".into());
        }
        // 凭据写入和取消共用状态锁，已取消的回调不能替换新会话。
        let mut flow = company.flow.lock().map_err(|_| "授权状态异常")?;
        if !matches!(*flow, Flow::Completing(current) if current == id) {
            return Err("本次授权已取消".into());
        }
        self.personal_vault
            .as_ref()
            .ok_or("员工凭据存储未配置")?
            .save(&credential)?;
        state.personal.renew_at = Some(ticket.renew_at);
        state.personal.apikey = Some(ticket.apikey);
        state.session = Some(Session {
            member,
            tokens: Tokens {
                access: ticket.jwt,
                refresh: String::new(),
                subject: credential.subject.clone(),
                expires: ticket.expires,
            },
        });
        state.personal.credential = Some(credential);
        state.personal.access = Some(access);
        #[cfg(feature="company-inventory-test")]
        {state.personal.sample = None;}
        *flow = Flow::Complete(id);
        record("callback", "verified", None);
        Ok(None)
    }

    #[cfg(feature="company-inventory-test")]
    pub(super) fn company_sample_for(
        &self,
        access: &Value,
        previous: Option<(Vec<String>, String)>,
        jwt:&str,apikey:&str,
    ) -> Result<Option<(Vec<String>, String)>, Failure> {
        let shop_rights = access["shops"].as_object().ok_or(Failure::Identity)?;
        // 同一家店的编辑权或成本权变动时同样换发本机票据。
        let mut scope: Vec<_> = shop_rights.iter().map(|(shop, rights)|format!("{shop}:{rights}")).collect();
        if !scope.is_empty(){
            scope.push(format!("{:x}",sha2::Sha256::digest(jwt.as_bytes())));
            scope.push(format!("{}:{}",access["groups"],access["allProjectGroups"]));
        }
        if scope.is_empty() {
            if previous.is_some() {
                self.clear_company_sample();
            }
            return Ok(None);
        }
        if previous
            .as_ref()
            .is_some_and(|(existing, _)| *existing == scope)
        {
            return Ok(previous);
        }
        let secret = crate::nas_acceptance::launch_secret().map_err(|_| Failure::Temporary)?;
        let value = self
            .test_request(
                "company-sample",
                &json!({"uid":access["uid"],"shops":shop_rights.keys().collect::<Vec<_>>(),"rights":shop_rights,"ticket":jwt,"apikey":apikey}),
                Some(secret),
            )
            .map_err(|_| Failure::Temporary)?;
        let token = value["sample_access"]
            .as_str()
            .filter(|key| opaque(key, 128))
            .ok_or(Failure::Temporary)?;
        Ok(Some((scope, token.into())))
    }

    #[cfg(feature="company-inventory-test")]
    pub(crate) fn clear_company_sample(&self) {
        if let Ok(secret) = crate::nas_acceptance::launch_secret() {
            let _ = self.test_request("company-sample-clear", &json!({}), Some(secret));
        }
    }

    #[cfg(feature="company-inventory-test")]
    pub(crate) fn company_sample_access(
        &self,
        expected: Option<(String, String)>,
    ) -> Result<(u64, String, Option<String>), NasRequestError> {
        let (epoch, _, _) = self.personal_access(expected)?;
        let state = self
            .state()
            .map_err(|_| (503, "EMPLOYEE_PERMISSION_UNVERIFIED"))?;
        if state.epoch != epoch || state.personal.blocked {
            return Err((503, "EMPLOYEE_PERMISSION_UNVERIFIED").into());
        }
        let (_, token) = state.personal.sample.as_ref().ok_or((403, "FORBIDDEN"))?;
        Ok((epoch, token.clone(), Some("cq360-local-demo".into())))
    }

    pub(crate) fn company_visible_groups(&self) -> Result<Value, NasRequestError> {
        let (epoch, _, _) = self.personal_access(None)?;
        let state = self
            .state()
            .map_err(|_| (503, "EMPLOYEE_PERMISSION_UNVERIFIED"))?;
        if state.epoch != epoch || state.personal.blocked {
            return Err((503, "EMPLOYEE_PERMISSION_UNVERIFIED").into());
        }
        let access = state.personal.access.as_ref().ok_or((403, "FORBIDDEN"))?;
        Ok(json!({"groups":access["groups"]}))
    }

    // 正式 NAS 用角色表示权限；试点用数组。只有公司库存、成本、店铺与 NAS 运营权限同时满足才返回单价。
    fn formal_inventory_permission(me:&Value, access:&Value, shop:&str) -> Result<(),NasRequestError> {
        let p=&me["permissions"];
        let Some((_,store))=COMPANY_SHOPS.iter().find(|(id,_)|*id==shop) else {return Err((403,"ERP_STORE_DENIED").into())};
        if access["shops"][shop]!="operations" {return Err((403,"ERP_OPERATOR_REQUIRED").into());}
        if p["module_levels"]["库存"].as_u64().unwrap_or(0)==0 {return Err((403,"ERP_STOCK_DENIED").into());}
        if p["module_levels"]["核算成本"].as_u64().unwrap_or(0)==0 {return Err((403,"ERP_COST_DENIED").into());}
        if !p["store_names"].as_array().is_some_and(|names|names.iter().any(|v|v.as_str()==Some(*store))) {
            return Err((403,"ERP_STORE_DENIED").into());
        }
        Ok(())
    }

    pub(crate) fn company_inventory_page(
        &self,
        shop: &str,
        filter: Option<(&str, &str)>,
        group: Option<&str>,
        full: bool,
        erp_preview: bool,
    ) -> Result<(u16, Value), NasRequestError> {
        let started = Instant::now();
        let (epoch, jwt, apikey) = self.personal_access(None)?;
        let formal=self.formal_company_nas.is_some() && erp_preview;
        // 请求前和回读后走同一个判断。正式 NAS 的角色不能交给试点的权限数组解析器。
        let verify_scope = |requested:Option<&str>| -> Result<Option<String>,NasRequestError> {
            if !formal {return self.personal_inventory_group(epoch,shop,requested);}
            if requested.is_some(){return Err((403,"INVENTORY_GROUP_FORBIDDEN").into());}
            let key=apikey.as_deref().ok_or((401,"UNAUTHENTICATED"))?;
            let cred=self.state().map_err(|_|(503,"EMPLOYEE_PERMISSION_UNVERIFIED"))?
                .personal.credential.clone().ok_or((401,"UNAUTHENTICATED"))?;
            let me=self.employee_http(ME,None,Some((&jwt,key)),Some(&json!({})))
                .map_err(|_|(503,"EMPLOYEE_PERMISSION_UNVERIFIED"))?;
            let (access,_)=self.company_workbench_access(&me,&cred,&jwt,key)
                .map_err(|_|(503,"ERP_NAS_RECHECK_FAILED"))?;
            Self::formal_inventory_permission(&me,&access,shop)?;
            Ok(None)
        };
        let group=verify_scope(group)?;
        let access_ms = started.elapsed().as_millis();
        let company = self
            .company
            .as_ref()
            .ok_or((503, "NETWORK_OR_RESPONSE_ERROR"))?;
        let mut endpoint: reqwest::Url =
            ORIGIN.parse().map_err(|_| (503, "INVALID_API_RESPONSE"))?;
        endpoint.set_path(INVENTORY_VIEW);
        let fields = if erp_preview { ERP_PREVIEW_FIELDS } else { INVENTORY_FIELDS };
        endpoint.query_pairs_mut().append_pair("order","goods_id").append_pair("select",fields);
        // 点查和游标续读保持原协议，只有 ERP 预览允许分段并行。
        let parallel = full && erp_preview && filter.is_none();
        if parallel { endpoint.query_pairs_mut().append_pair("limit",&ERP_PAGE.to_string()); }
        if !full { endpoint.query_pairs_mut().append_pair("limit","1000"); }
        if let Some((operator, id)) = filter {
            endpoint
                .query_pairs_mut()
                .append_pair("goods_id", &format!("{operator}.{id}"));
        }
        let mut request = company
            .http
            .get(endpoint)
            .bearer_auth(&jwt)
            .header("apikey", apikey.as_deref().ok_or((401, "UNAUTHENTICATED"))?)
            .header("prefer", "count=exact")
            .timeout(Duration::from_secs(if full {20} else {12}));
        if let Some(group) = &group {
            request = request.header("X-Project-Group", project_group_header(group));
        }
        if erp_preview {
            request = request.header(reqwest::header::ACCEPT_ENCODING,"gzip");
        }
        let template = if parallel { request.try_clone() } else { None };
        let sent = Instant::now();
        let result = request.send().map_err(nas_send_error)?;
        let headers_ms = sent.elapsed().as_millis();
        let status = result.status();
        if !status.is_success() {
            return Err(inventory_http_error(status));
        }
        let range = result
            .headers()
            .get("content-range")
            .and_then(|h| h.to_str().ok())
            .map(str::to_owned);
        let revision = result.headers().get("x-workbench-inventory-snapshot")
            .and_then(|h| h.to_str().ok()).map(str::to_owned);
        // 单次读取仍受同一上限。阶段计时只返回毫秒、字节数和编码类别。
        let encoding = result.headers().get(reqwest::header::CONTENT_ENCODING)
            .map(|value| value.to_str().unwrap_or("invalid")).unwrap_or("").to_ascii_lowercase();
        let limit = (if full {32} else {3}) * 1024 * 1024;
        let body_start = Instant::now();
        // 最多四路，按偏移顺序拼接。更大库存继续走末货号游标，不扩大原始总字节上限。
        let window = template.as_ref().and_then(|_| inventory_window(range.as_deref()));
        let (mut rows, wire_bytes, parse_ms, range) = std::thread::scope(|scope| -> Result<_, NasRequestError> {
            let mut tasks = Vec::new();
            if let (Some(base), Some((size, total))) = (template, window) {
                let stamp = revision.as_deref();
                for start in (size..total).step_by(size).take(3) {
                    let page = base.try_clone().ok_or((503, "INVALID_API_RESPONSE"))?;
                    let handle = std::thread::Builder::new().spawn_scoped(scope, move ||
                        inventory_tail(page, start, size, total, stamp, limit / 4)
                    ).map_err(|_| (503, "NETWORK_OR_RESPONSE_ERROR"))?;
                    tasks.push(handle);
                }
            }
            let raw = read_nas_bytes(result, if tasks.is_empty() { limit } else { limit / 4 })?;
            let mut bytes = raw.len();
            let started_parse = Instant::now();
            let mut data = decode_inventory(&raw, &encoding, if tasks.is_empty() { limit } else { limit / 4 })?;
            let parse_ms = started_parse.elapsed().as_millis();
            let mut combined = range;
            if let Some((size, total)) = window {
                let records = data.as_array_mut().ok_or((503, "INVALID_API_RESPONSE"))?;
                if records.len() != size { return Err((503, "INVALID_API_RESPONSE").into()); }
                for task in tasks {
                    let (page, length) = task.join().map_err(|_| (503, "NETWORK_OR_RESPONSE_ERROR"))??;
                    records.extend(page);
                    bytes += length;
                }
                combined = Some(format!("0-{}/{total}", records.len() - 1));
            }
            Ok((data, bytes, parse_ms, combined))
        })?;
        let body_ms = body_start.elapsed().as_millis().saturating_sub(parse_ms);
        // 本页响应在重新核验后才送到界面，补上请求期间撤组或撤店的检查。
        self.personal_access(None)?;
        if verify_scope(group.as_deref())?!=group {return Err((403,"INVENTORY_GROUP_FORBIDDEN").into());}
        let state = self
            .state()
            .map_err(|_| (503, "EMPLOYEE_PERMISSION_UNVERIFIED"))?;
        if state.epoch != epoch || state.personal.blocked {
            return Err((503, "EMPLOYEE_PERMISSION_UNVERIFIED").into());
        }
        // 请求期间若退出、换票或角色改变，丢弃本次结果。
        let access=state.personal.access.as_ref().ok_or((401,"UNAUTHENTICATED"))?;
        let can_view_unit_cost=if formal {
            if access["shops"][shop]!="operations" || !state.session.as_ref().is_some_and(|s|s.tokens.access==jwt) {
                return Err((403,"ERP_SESSION_CHANGED").into());
            }
            true
        } else {
            access["shops"][shop].as_array().ok_or((403,"FORBIDDEN"))?.iter().any(|right|right=="cost")
        };
        let projected_fields = inventory_field_names(fields);
        let cost_field = if erp_preview {"c"} else {"单价成本"};
        for row in rows.as_array_mut().ok_or((503, "INVALID_API_RESPONSE"))? {
            let record = row.as_object_mut().ok_or((503, "INVALID_API_RESPONSE"))?;
            // 即使服务意外返回额外列，普通库存响应也不向页面提供公司核算价。
            record.retain(|key, _| projected_fields.contains(&key.as_str()));
            if !can_view_unit_cost {
                record.remove(cost_field);
            }
        }
        drop(state);
        self.finish_nas_response(
            epoch,
            &jwt,
            reqwest::StatusCode::OK,
            json!({"rows":rows,"range":range,"revision":revision,"companyLive":true,
                "projection":if erp_preview {"erp-preview"} else {"inventory"},
                "timing":{"accessMs":access_ms,"headersMs":headers_ms,"bodyMs":body_ms,
                    "parseMs":parse_ms,"nativeMs":started.elapsed().as_millis(),"wireBytes":wire_bytes,
                    "gzip":encoding=="gzip"}}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formal_erp_requires_inventory_cost_and_exact_online_store(){
        // 线下店、只读角色、缺成本权限均不能借库存接口取价。
        let mut me=json!({"permissions":{"store_names":["DY-英特尔官方旗舰店"],"module_levels":{"库存":1,"核算成本":1}}});
        let access=json!({"shops":{"intel":"operations","gigabyte":"operations"}});
        assert!(CloudTransport::formal_inventory_permission(&me,&access,"intel").is_ok());
        assert!(!CloudTransport::formal_inventory_permission(&me,&access,"gigabyte").is_ok());
        assert!(!CloudTransport::formal_inventory_permission(&me,&json!({"shops":{"intel":"viewer"}}),"intel").is_ok());
        for key in ["库存","核算成本"] {
            me["permissions"]["module_levels"][key]=json!(0);
            assert!(!CloudTransport::formal_inventory_permission(&me,&access,"intel").is_ok());
            me["permissions"]["module_levels"][key]=json!(1);
        }
        me["permissions"]["store_names"]=json!(["DY-英特尔官旗线下"]);
        assert!(!CloudTransport::formal_inventory_permission(&me,&access,"intel").is_ok());
    }

    #[test]
    fn callback_binding_only_exposes_required_fields_for_unbound_staff(){
        let mut reply=json!({"status":"binding_required","ACCESS_KEY":"secret",
            "who":{"name":"测试员工","userid":"000123","corpId":"ding-test","unionid":"u-test","title":"hidden"}});
        assert_eq!(binding_info(403,&reply),Some(json!({"name":"测试员工","userid":"000123","corpId":"ding-test","unionid":"u-test"})));
        assert!(binding_info(200,&reply).is_none());
        reply["status"]=json!("denied");
        assert!(binding_info(403,&reply).is_none());
        reply["status"]=json!("binding_required");
        reply["who"]["userid"]=json!(123);
        assert!(binding_info(403,&reply).is_none());
    }

    #[test]
    fn inventory_parallel_window_requires_exact_first_range() {
        assert_eq!(inventory_window(Some("0-4999/16530")), Some((5000,16530)));
        assert_eq!(inventory_window(Some("0-999/1323")), Some((1000,1323)));
        for range in ["0-1322/1323","*/0","0-4999/*","1-5000/16530","0-4999/100001"] {
            assert_eq!(inventory_window(Some(range)), None);
        }
    }

    #[test]
    fn retry_keeps_permission_denial_distinct_from_network_failure() {
        let t = CloudTransport::unconfigured().unwrap();
        for reason in [Failure::Forbidden, Failure::Temporary] {
            // 模拟工作区退出后，登录页在两秒内再次发起核验。
            {
                let mut st = t.state().unwrap();
                st.personal.credential = Some(credential());
                st.personal.blocked = true;
                st.personal.retry = Some((Instant::now() + Duration::from_secs(2), reason));
            }
            let message = t.personal_verify().unwrap_err();
            assert_eq!(message.contains("没有工作台访问权限"), matches!(reason, Failure::Forbidden));
            assert_eq!(message.contains("恢复连接"), matches!(reason, Failure::Temporary));
        }
    }

    #[cfg(all(feature="company-nas-client",feature="detail-lab"))]
    #[test]
    fn detail_me_recovers_once_and_denies_changed_identity_or_permissions(){
        use std::sync::{Arc,Mutex};
        // 回环服务只接受换票、健康检查、本人查询及明确指定的定位读写。
        let replies=Arc::new(Mutex::new(vec![200,503,200,401,200,200,403,409,404,503,503].into_iter()));
        let queue=replies.clone();
        let (url,_server)=crate::cloud_transport::tests::company_status_fixture(move |path,headers|{
            match path {
                EXCHANGE=>(200,json!({"user":{"id":credential().subject},"permissions":{},
                    "access_token":"a.b.c","apikey":"test-project","expires_in":300,
                    "expires_at":chrono::Utc::now().timestamp()+300})),
                "/healthz"=>(200,json!({"ok":true,"deployment_id":"test-nas","company_login":"short-ticket-v1",
                    "company_identity":"verified-name-v1"})),
                "/api/v1/me"=>{
                    assert!(headers.contains("x-workbench-company-uid: cq360:"));
                    match queue.lock().unwrap().next().unwrap(){
                        401=>(401,json!({"error":"COMPANY_SESSION_REJECTED"})),
                        503=>(503,json!({"error":"COMPANY_VERIFIER_UNAVAILABLE"})),
                        403=>(403,json!({"error":"FORBIDDEN"})),
                        scenario=>(200,json!({"ok":true,"uid":format!("cq360:{}",credential().subject),
                            "workspace_id":if scenario==409{"changed"}else{"test"},
                            "deployment_id":"test-nas","company_name":"验收员工",
                            "shop_capabilities":{"intel":{"configuration_writes":scenario!=404}},
                            "shops":[{"shop_id":"intel","role":"operations"}]}))
                    }
                }
                "/api/v1/operations/workspace/detail-maps/a?shop_id=intel"=>{
                    assert!(headers.contains("authorization: bearer a.b.c"));
                    assert!(headers.contains("x-workbench-deployment: test-nas"));
                    if headers.starts_with("put "){
                        (409,json!({"ok":false,"error":"VERSION_CONFLICT","details":{"current":{"version":"9"}}}))
                    }else{
                        (503,json!({"ok":false,"error":"NAS_DETAIL_MAPS_NOT_INSTALLED"}))
                    }
                }
                _=>panic!("非预期调用"),
            }
        });
        let base=reqwest::Url::parse(&url).unwrap();
        let client=Client::builder().no_proxy().build().unwrap();
        let mut t=CloudTransport::unconfigured().unwrap();
        t.nas_client=Some(client.clone());
        t=t.with_nas_deployment("test-nas".into()).unwrap().with_formal_company(&base).unwrap();
        t.base=url.clone();
        let company=t.company.as_mut().unwrap();
        company.http=client;
        company.fixture_origin=Some(url);
        t.state().unwrap().personal.credential=Some(PersonalCredential{environment:t.environment.clone(),
            workspace:WORKSPACE.into(),subject:credential().subject.clone(),personal_key:"fixture".into()});
        t.personal_verify().unwrap();
        let runtime=crate::cloud_native::CloudRuntime::detail_fixture(t,base);
        let verify=||runtime.verify_nas_operator(Some("intel"));
        // 经过同一真实传输层，断言业务冲突及未安装不被登录补查吞掉。
        let actor=verify().unwrap();
        assert_eq!(actor.active_shop_id,"intel");
        let path="/api/v1/operations/workspace/detail-maps/a?shop_id=intel";
        let (status,body)=runtime.detail_request(&actor,path,None).unwrap();
        assert_eq!(status,503);
        assert_eq!(body["error"],"NAS_DETAIL_MAPS_NOT_INSTALLED");
        let (status,body)=runtime.detail_request(&actor,path,Some(json!({"expected_version":"8"}))).unwrap();
        assert_eq!(status,409);
        assert_eq!(body["details"]["current"]["version"],"9");
        assert_eq!(verify().unwrap().active_shop_id,"intel");
        for reason in ["无工作台访问权限","已切换","无运营写权限","暂不可用"]{
            assert!(verify().unwrap_err().contains(reason));
        }
        assert_eq!(replies.lock().unwrap().len(),0);
    }

    #[cfg(all(feature="company-nas-client",feature="detail-lab"))]
    #[test]
    fn detail_ticket_deadline_and_explicit_revocation(){
        // 相对和绝对期限取较短者，只有明确撤销才丢弃合成凭据。
        let mut ticket=json!({"user":{"id":credential().subject},"permissions":{},
            "access_token":"a.b.c","apikey":"test-project","expires_in":300,
            "expires_at":chrono::Utc::now().timestamp()-1});
        assert!(matches!(Ticket::parse(&ticket,&credential().subject),Err(Failure::Expired)));
        ticket["expires_at"]=json!(chrono::Utc::now().timestamp()+600);
        ticket["expires_in"]=json!(0);
        assert!(matches!(Ticket::parse(&ticket,&credential().subject),Err(Failure::Expired)));
        for (code,revoked) in [("FORBIDDEN",false),("ACCESS_KEY_REVOKED",true)] {
            let (url,_server)=crate::cloud_transport::tests::company_status_fixture(move |path,_|{
                assert_eq!(path,EXCHANGE);
                (403,json!({"error":code}))
            });
            let mut t=CloudTransport::unconfigured().unwrap().with_company_auth().unwrap();
            t.company.as_mut().unwrap().fixture_origin=Some(url);
            t.state().unwrap().personal.credential=Some(credential());
            let result=t.personal_verify();
            if revoked {assert_eq!(result.unwrap()["status"],"expired");}
            else {assert!(result.is_err());}
            assert_eq!(t.state().unwrap().personal.remembered(),!revoked);
        }
    }

    fn credential() -> PersonalCredential {
        PersonalCredential {
            environment: "fixture".into(),
            workspace: WORKSPACE.into(),
            subject: "10000000-0000-4000-8000-000000000001".into(),
            personal_key: "old-fixture-key".into(),
        }
    }

    fn me() -> Value {
        json!({"user":{"id":credential().subject,"name":"验收员工"},"permissions":{
            "store_names":["DY-乔思伯官旗","DY-技嘉旗舰店","DY-英特尔官方旗舰店","DY-英特尔官旗线下"],
            "products":{"write_stores":["DY-英特尔官方旗舰店","DY-英特尔官旗线下"]},
            "project_groups":["公司返回的授权组"],"all_project_groups":false,
            "module_levels":{"商品管理":2,"库存":1,"核算成本":0}
        }})
    }

    #[cfg(feature="company-nas-client")]
    #[test]
    fn login_verifies_once_on_new_nas_and_supports_old_nas(){
        use std::sync::{Arc,Mutex};
        for combined in [true,false] {
            let calls=Arc::new(Mutex::new(Vec::new()));
            let seen=calls.clone();
            let (url,_server)=crate::cloud_transport::tests::company_fixture(move |path,headers|{
                seen.lock().unwrap().push(path.to_string());
                match path {
                    EXCHANGE=>json!({"user":{"id":credential().subject},"permissions":{},
                        "access_token":"a.b.c","apikey":"test-project","expires_in":300,
                        "expires_at":chrono::Utc::now().timestamp()+300}),
                    ME=>me(),
                    "/healthz"=>json!({"ok":true,"deployment_id":"test-nas","company_login":"short-ticket-v1",
                        "company_identity":if combined {"verified-name-v1"}else{""}}),
                    "/api/v1/me"=>{
                        assert_eq!(headers.contains("x-workbench-company-uid: cq360:"),combined);
                        json!({"ok":true,"uid":format!("cq360:{}",credential().subject),"workspace_id":"test",
                            "deployment_id":"test-nas","company_name":if combined {"验收员工"}else{""},
                            "shops":[{"shop_id":"intel","role":"viewer"}]})
                    }
                    _=>panic!("意外请求"),
                }
            });
            let mut t=CloudTransport::unconfigured().unwrap();
            let client=Client::builder().no_proxy().build().unwrap();
            t.nas_client=Some(client.clone());
            t=t.with_nas_deployment("test-nas".into()).unwrap()
                .with_formal_company(&reqwest::Url::parse(&url).unwrap()).unwrap();
            let provider=t.company.as_mut().unwrap();
            provider.fixture_origin=Some(url);
            provider.http=client;
            let mut employee=credential();
            employee.environment=t.environment.clone();
            t.state().unwrap().personal.credential=Some(employee);
            let access=t.personal_verify().unwrap();
            assert_eq!(access["name"],"验收员工");
            assert_eq!(access["shops"],json!({"intel":"viewer"}));
            assert!(t.personal_access(None).is_ok());
            assert!(t.personal_access(Some(("test".into(),"other".into()))).is_err());
            let expected=if combined {vec![EXCHANGE,"/healthz","/api/v1/me"]}
                else {vec![EXCHANGE,"/healthz",ME,"/api/v1/me"]};
            assert_eq!(*calls.lock().unwrap(),expected);
            #[cfg(feature="detail-lab")]
            {
                // 已保留授权随后进入换图，同一个原生主体必须通过新旧 NAS 两种核验。
                t.base=t.formal_company_nas.as_ref().unwrap().to_string();
                let endpoint=t.formal_company_nas.as_ref().unwrap().join("/api/v1/me").unwrap();
                let actor=t.nas_actor().unwrap();
                let (status,body)=t.nas_request(endpoint,reqwest::Method::GET,None,Some(actor.clone())).unwrap();
                assert_eq!(status,200);
                assert_eq!(body["uid"],actor.1);
                assert_eq!(body["workspace_id"],actor.0);
                // 临时失败仅冷却后可恢复，拒权和身份错误不能走自动恢复。
                for reason in [Failure::Forbidden,Failure::Identity,Failure::Temporary] {
                    let mut state=t.state().unwrap();
                    state.personal.blocked=true;
                    state.personal.retry=Some((Instant::now(),reason));
                    drop(state);
                    assert_eq!(t.recover_detail_actor().is_ok(),matches!(reason,Failure::Temporary));
                }
                assert_eq!(t.nas_actor(),Some(actor));
            }
            calls.lock().unwrap().clear();
            assert_eq!(t.personal_verify().unwrap(),access);
            assert_eq!(*calls.lock().unwrap(),expected[1..]);
            calls.lock().unwrap().clear();
            // 错代、重放、过期均不复用，正常关窗不新增请求。
            let id=uuid::Uuid::new_v4();
            let flow=&t.company.as_ref().unwrap().flow;
            *flow.lock().unwrap()=Flow::Complete(id);
            assert!(t.company_cancel(Some(uuid::Uuid::new_v4())).unwrap().is_none());
            assert_eq!(t.company_cancel(Some(id)).unwrap(),Some(access));
            assert!(t.company_cancel(Some(id)).unwrap().is_none());
            assert!(calls.lock().unwrap().is_empty());
            *flow.lock().unwrap()=Flow::Complete(id);
            // 本机到达换票点后，下一次业务必须重新兑换并核权。
            let epoch=t.state().unwrap().epoch;
            let rejected=json!({"error":"COMPANY_SESSION_REJECTED"});
            t.finish_nas_response(epoch,"older",reqwest::StatusCode::UNAUTHORIZED,rejected.clone()).unwrap();
            assert!(t.state().unwrap().personal.renew_at.is_some());
            t.finish_nas_response(epoch,"a.b.c",reqwest::StatusCode::UNAUTHORIZED,rejected).unwrap();
            assert!(t.state().unwrap().personal.renew_at.is_none());
            assert!(t.company_cancel(Some(id)).unwrap().is_none());
            calls.lock().unwrap().clear();
            assert!(t.personal_access(None).is_ok());
            assert_eq!(*calls.lock().unwrap(),expected);
            t.logout().unwrap();
            assert!(t.personal_access(None).is_err());
        }
    }

    #[cfg(feature="company-nas-client")]
    #[test]
    #[ignore = "使用外部合成 HTTPS 夹具，不能调用真实供应商"]
    fn formal_native_bridge_renews_and_keeps_tickets_inside_the_native_boundary() {
        let fixture=std::env::var("DIYTOOLS_NATIVE_FIXTURE_ORIGIN").unwrap();
        let base=crate::cloud_native::nas_base(&fixture).expect("合成 HTTPS 根地址");
        assert_eq!(base.host_str(),Some("127.0.0.1"));
        let pem=std::fs::read(std::env::var_os("DIYTOOLS_NATIVE_FIXTURE_CA").unwrap()).unwrap();
        let mut transport=CloudTransport::unconfigured().unwrap().with_nas_ca(&pem).unwrap()
            .with_nas_deployment("intel-production-native-fixture".into()).unwrap()
            .with_local_nas_auth(&base).unwrap().with_formal_company(&base).unwrap();
        let provider=transport.company.as_mut().unwrap();
        provider.fixture_origin=Some(fixture.trim_end_matches('/').into());
        provider.http=nas_tls_client(&pem).unwrap();
        let mut employee=credential();
        employee.environment=transport.environment.clone();
        transport.state().unwrap().personal.credential=Some(employee);
        let access=transport.personal_verify().unwrap();
        assert_eq!(access["shops"]["intel"],"viewer");
        assert!(!access.to_string().contains("fixture-key"));
        // 模拟断网后冷却、明确拒绝和冷却结束，只有临时失败允许按需重新核验。
        for (reason,deadline) in [(Failure::Temporary,Instant::now()+Duration::from_secs(30)),
                                  (Failure::Forbidden,Instant::now()),(Failure::Identity,Instant::now())] {
            {
                let mut state=transport.state().unwrap();
                state.personal.blocked=true;
                state.personal.retry=Some((deadline,reason));
            }
            assert!(transport.personal_access(None).is_err());
        }
        {
            let mut state=transport.state().unwrap();
            state.personal.retry=Some((Instant::now(),Failure::Temporary));
            state.personal.renew_at=Some(Instant::now());
        }
        let (status,body)=transport.nas_request(base.join("/api/v1/me").unwrap(),reqwest::Method::GET,None,None).unwrap();
        assert_eq!(status,200);
        assert_eq!(body["uid"],"cq360:10000000-0000-4000-8000-000000000001");
        assert!(!body.to_string().contains("fixture.second.jwt"));
        assert!(!body.to_string().contains("fixture-key"));
        let (status,_)=transport.nas_request(base.join("/api/v1/operations/configurations?shop_id=intel").unwrap(),
            reqwest::Method::GET,None,Some(("workbench-fixture".into(),body["uid"].as_str().unwrap().into()))).unwrap();
        assert_eq!(status,200);
        assert!(transport.nas_request(base.join("/api/v1/me").unwrap(),reqwest::Method::GET,None,
            Some(("other-workspace".into(),body["uid"].as_str().unwrap().into()))).is_err());
        let wrong=base.join("https://127.0.0.1:9/api/v1/me").unwrap();
        assert_eq!(transport.check_nas_deployment(&wrong),Err((409,"NAS_DEPLOYMENT_MISMATCH")));
        let bytes=transport.nas_image(base.join("/images/fixture.png?shop_id=intel").unwrap(),"image/png").unwrap();
        assert_eq!(&bytes[..8],b"\x89PNG\r\n\x1a\n");
        assert_eq!(transport.nas_image(base.join("/images/fixture.png?shop_id=jonsbo").unwrap(),"image/png"),Err(403));
    }

    #[test]
    fn entry_connection_failure_recovers_once_and_cancel_stops_retry() {
        let mut budgets=Vec::new();
        let result=open_entry(||Ok(()),|budget|{
            budgets.push(budget);
            if budgets.len()==1 {Err(EntryFailure::Connect)} else {Ok(303)}
        });
        assert_eq!(result,Ok(303));
        assert_eq!(budgets.len(),2);
        assert!(budgets[1]<budgets[0] && budgets[0]<=Duration::from_secs(8));
        let mut calls=0;
        assert!(open_entry::<()>(||Ok(()),|_|{calls+=1;Err(EntryFailure::Timeout)}).unwrap_err().contains("超时"));
        assert_eq!(calls,1);
        let cancelled=std::cell::Cell::new(false);
        let late=open_entry(||if cancelled.get(){Err("取消".into())}else{Ok(())},|_|{
            cancelled.set(true);
            Ok(303)
        });
        assert_eq!(late,Err("取消".into()));
        calls=0;
        assert!(open_entry::<()>(||Ok(()),|_|{calls+=1;Err(EntryFailure::Connect)}).is_err());
        assert_eq!(calls,2);
    }

    #[test]
    fn official_start_and_callback_require_own_state_and_exact_origin() {
        let start = "https://login.dingtalk.com/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fsupabase.cq360.top%3A33333%2Fauth%2Fv1%2Fcallback&state=case_1";
        let Some((_, state)) = ordinary_start(start) else {
            panic!("受信跳转被拒绝")
        };
        assert!(ordinary_start(&format!("{start}&next=docs")).is_none());
        assert!(ordinary_start(&format!("{start}&state=another")).is_none());
        assert!(
            ordinary_start(&start.replace("login.dingtalk.com", "login.dingtalk.com.invalid"))
                .is_none()
        );
        for (tail, result) in [
            ("authCode=fake-code&state=case_1", Ok(false)),
            ("state=case_1&code=fake-code", Ok(false)),
            ("code=fake-code&authCode=fake-code&state=case_1", Ok(true)),
            ("authCode=fake%2Bcode%2f%3d&state=case%5F1&code=fake%2bcode%2F%3D", Ok(true)),
        ] {
            let dest = format!("{ORIGIN}{CALLBACK}?{tail}").parse().unwrap();
            assert_eq!(validate_callback(&dest, &state), result);
        }
        for endpoint in [
            "https://supabase.cq360.top:33333/functions/v1/get-key/callback",
            "https://supabase.cq360.top.invalid:33333/auth/v1/callback",
            "https://supabase.cq360.top/auth/v1/callback",
            "http://supabase.cq360.top:33333/auth/v1/callback",
        ] {
            let dest = format!("{endpoint}?authCode=fake-code&state=case_1").parse().unwrap();
            assert_eq!(validate_callback(&dest, &state), Err(CallbackRejection::Endpoint));
        }
    }

    #[test]
    fn callback_rejects_duplicate_empty_conflicting_and_malformed_fields() {
        use CallbackRejection::*;
        for (tail, reason) in [
            ("authCode=fake-code&state=case_2", StateMismatch),
            ("code=fake-code&authCode=second-code&state=case_1", ConflictingAliases),
            ("code=fake-code&state=case_1&next=docs", UnknownParameter),
            ("code=a&code=a&state=case_1", DuplicateParameter),
            ("authCode=a&%61uthCode=a&state=case_1", DuplicateParameter),
            ("code=a&state=case_1&st%61te=case_1", DuplicateParameter),
            ("authCode=a&code=&state=case_1", InvalidCode),
            ("authCode=a%0A&state=case_1", InvalidCode),
            ("authCode=a+b&state=case_1", InvalidCode),
            ("authCode=a%FF&state=case_1", InvalidCode),
            ("authCode=a%ZZ&state=case_1", QueryEncoding),
            ("authCode=a%&state=case_1", QueryEncoding),
            ("authCode=a&state=", MissingState),
            ("authCode=a", MissingState),
            ("state=case_1", MissingCode),
            ("authCode=a&state=case_1#fixture", Fragment),
        ] {
            let dest = format!("{ORIGIN}{CALLBACK}?{tail}").parse().unwrap();
            assert_eq!(validate_callback(&dest, "case_1"), Err(reason));
        }
    }

    #[test]
    fn callback_claim_accepts_the_current_attempt_once_and_rejects_expired_or_replayed_callbacks() {
        use CallbackRejection::*;
        let id = uuid::Uuid::new_v4();
        let now = Instant::now();
        let company = CompanyAuth {
            http: Client::builder().no_proxy().build().unwrap(),
            fixture_origin:None,
            flow: Mutex::new(Flow::Browsing(Attempt {
                id,
                state: "case_1".into(),
                cookie: HeaderValue::from_static("fixture=synthetic"),
                deadline: now - Duration::from_secs(1),
                epoch: 1,
            })),
        };
        let url = format!("{ORIGIN}{CALLBACK}?code=fixture&authCode=fixture&state=case_1").parse().unwrap();
        assert_eq!(company.claim_callback(id, &url).err(), Some(AttemptExpired));
        if let Flow::Browsing(attempt) = &mut *company.flow.lock().unwrap() {
            attempt.deadline = now + Duration::from_secs(295);
        }
        assert_eq!(company.claim_callback(uuid::Uuid::new_v4(), &url).err(), Some(AttemptChanged));
        let mismatched = format!("{ORIGIN}{CALLBACK}?code=fixture&authCode=fixture&state=older").parse().unwrap();
        assert_eq!(company.claim_callback(id, &mismatched).err(), Some(StateMismatch));
        let claimed = company.claim_callback(id, &url).ok().expect("同别名、同状态的回调应领取一次");
        assert!(claimed.1);
        assert!(matches!(*company.flow.lock().unwrap(), Flow::Completing(current) if current == id));
        assert_eq!(company.claim_callback(id, &url).err(), Some(NoActiveAttempt));
        // 模拟回调发送超时后关闭子页，两端独立重入，迟到的关闭和回调不干扰新扫码。
        let mut trial=CloudTransport::unconfigured().unwrap();
        trial.company=Some(company);
        let formal=CloudTransport::unconfigured().unwrap().with_company_auth().unwrap();
        formal.company_begin(id).unwrap();
        trial.company_cancel(Some(id)).unwrap();
        let next=uuid::Uuid::new_v4();
        trial.company_begin(next).unwrap();
        trial.company_cancel(Some(id)).unwrap();
        assert!(trial.company_current(next)&&formal.company_current(id));
        assert!(trial.company_complete(id,url).is_err());
        assert!(trial.company_current(next)&&formal.company_current(id));
    }

    #[test]
    fn compact_inventory_keys_and_bounded_gzip_preserve_values() {
        use std::io::Write;
        assert_eq!(inventory_field_names(INVENTORY_FIELDS).len(),inventory_field_names(ERP_PREVIEW_FIELDS).len());
        assert_eq!(inventory_field_names(ERP_PREVIEW_FIELDS), ["i","n","s","k","o","v","a","q","c","t"]);
        let plain = br#"[{"i":"000123","s":"one","a":0,"q":null,"c":1.005}]"#;
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(),flate2::Compression::default());
        gzip.write_all(plain).unwrap();
        let compressed = gzip.finish().unwrap();
        let expected = decode_inventory(plain,"identity",plain.len()).unwrap();
        assert_eq!(decode_inventory(&compressed,"gzip",plain.len()).unwrap(),expected);
        assert!(decode_inventory(&compressed,"gzip",plain.len()-1).is_err());
        assert!(decode_inventory(&compressed,"other",plain.len()).is_err());
        assert!(decode_inventory(&compressed[..compressed.len()-2],"gzip",plain.len()).is_err());
    }

    #[test]
    fn company_cookie_stays_host_only_and_sensitive() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.append(
            SET_COOKIE,
            HeaderValue::from_static(
                "__Host-staff=sealed-fixture; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300",
            ),
        );
        assert!(staff_cookie(&headers).is_some_and(|value| value.is_sensitive()));
        headers.append(
            SET_COOKIE,
            HeaderValue::from_static(
                "__Host-staff=duplicate; Path=/; Secure; HttpOnly; SameSite=Lax",
            ),
        );
        assert!(staff_cookie(&headers).is_none());
    }

    #[test]
    fn matches_exact_store_names_and_scopes_local_edits() {
        let Ok((access, member)) = project(&me(), &credential()) else {
            panic!("公司权限没有映射")
        };
        let intel = if cfg!(feature="company-workbench-acceptance") {json!(["read","inventory","edit","sync"])} else {json!(["read"])};
        let viewer = if cfg!(feature="company-workbench-acceptance") {json!(["read","inventory"])} else {json!(["read"])};
        assert_eq!(access["shops"], json!({"intel":intel,"gigabyte":viewer,"jonsbo":viewer}));
        assert_eq!(access["companyWritableShops"], json!(["intel"]));
        assert_eq!(access["unmappedStores"], json!(["DY-英特尔官旗线下"]));
        assert_eq!(
            access["inventoryGroups"]["intel"],
            json!(["公司返回的授权组"])
        );
        assert!(member["uid"].as_str().unwrap().starts_with("cq360-local:"));
        let mut with_cost = me();
        with_cost["permissions"]["module_levels"]["核算成本"] = json!(1);
        let Ok((access, _)) = project(&with_cost, &credential()) else {
            panic!("成本权限没有映射")
        };
        let rights = if cfg!(feature="company-workbench-acceptance") {json!(["read","cost","inventory","edit","sync","export"])} else {json!(["read","cost"])};
        assert_eq!(access["shops"]["intel"], rights);
    }

    #[test]
    fn company_store_subsets_and_offline_only_do_not_grant_another_shop() {
        let fixture = credential();
        let mut subset = me();
        let permissions = &mut subset["permissions"];
        permissions["store_names"] = json!(["DY-技嘉旗舰店", "DY-英特尔官旗线下"]);
        permissions["products"]["write_stores"] = json!(["DY-英特尔官旗线下", "DY-技嘉旗舰店"]);
        let (access, _) = project(&subset, &fixture).ok().expect("指定子集有效");
        let rights = if cfg!(feature="company-workbench-acceptance") {json!(["read","inventory","edit","sync"])} else {json!(["read"])};
        assert_eq!(access["shops"], json!({"gigabyte":rights}));
        assert_eq!(access["inventoryGroups"], json!({"gigabyte":["公司返回的授权组"]}));
        assert_eq!(access["companyWritableShops"], json!(["gigabyte"]));

        subset["permissions"]["store_names"] = json!(["DY-英特尔官旗线下"]);
        subset["permissions"]["products"]["write_stores"] = json!(["DY-英特尔官旗线下"]);
        let (access, _) = project(&subset, &fixture).ok().expect("线下权限应保留为未匹配提示");
        assert_eq!(access["shops"], json!({}));
        assert_eq!(access["inventoryGroups"], json!({}));
        assert_eq!(access["companyWritableShops"], json!([]));
        assert_eq!(access["unmappedStores"], json!(["DY-英特尔官旗线下"]));
    }

    #[test]
    fn company_requires_inventory_permission_and_explicit_store_assignment() {
        let fixture = credential();
        let mut denied = me();
        denied["permissions"]["module_levels"]["库存"] = json!(0);
        let (access, _) = project(&denied, &fixture).ok().expect("无库存权应返回空授权");
        if cfg!(feature="company-workbench-acceptance") {
            assert_eq!(access["shops"]["intel"],json!(["read","edit","sync"]));
        } else {
            assert_eq!(access["shops"], json!({}));
            assert_eq!(access["companyWritableShops"], json!([]));
        }
        assert_eq!(access["inventoryGroups"], json!({}));

        let permissions = &mut denied["permissions"];
        permissions["module_levels"]["库存"] = json!(1);
        permissions["store_names"] = json!([]);
        permissions["products"]["write_stores"] = json!([]);
        permissions["all_project_groups"] = json!(true);
        let (access, _) = project(&denied, &fixture).ok().expect("全项目权限不会分配店铺");
        assert_eq!(access["shops"], json!({}));
        assert_eq!(access["companyWritableShops"], json!([]));
    }

    #[test]
    fn wrong_identity_duplicate_names_wrong_membership_and_write_scope_are_denied() {
        let mut wrong = me();
        wrong["user"]["id"] = json!("10000000-0000-4000-8000-000000000002");
        assert!(project(&wrong, &credential()).is_err());
        let mut duplicate = me();
        duplicate["permissions"]["store_names"] = json!(["DY-英特尔官方旗舰店", "DY-英特尔官方旗舰店"]);
        assert!(project(&duplicate, &credential()).is_err());
        let mut duplicate_write = me();
        duplicate_write["permissions"]["products"]["write_stores"] = json!(["DY-技嘉旗舰店", "DY-技嘉旗舰店"]);
        assert!(project(&duplicate_write, &credential()).is_err());
        let mut wrong_group = me();
        wrong_group["permissions"]["project_groups"] = json!([]);
        assert!(project(&wrong_group, &credential()).is_err());
        let mut wrong_write = me();
        wrong_write["permissions"]["products"]["write_stores"] = json!(["DJ-英特尔官方旗舰店"]);
        assert!(project(&wrong_write, &credential()).is_err());
        wrong_write["permissions"]["store_names"] = json!(["DY-英特尔官旗线下"]);
        wrong_write["permissions"]["products"]["write_stores"] = json!(["DY-英特尔官方旗舰店"]);
        assert!(project(&wrong_write, &credential()).is_err());
        let mut prefix = me();
        prefix["permissions"]["store_names"] = json!(["英特尔官方旗舰店", "dy-技嘉旗舰店", "DY-乔思伯官方旗舰店"]);
        prefix["permissions"]["products"]["write_stores"] = json!([]);
        let Ok((access, _)) = project(&prefix, &credential()) else {
            panic!("未知店铺应返回空授权")
        };
        assert_eq!(access["shops"], json!({}));
    }

    #[cfg(windows)]
    #[cfg(feature="company-inventory-test")]
    #[test]
    fn reopened_employee_scope_uses_latest_verified_shop_assignments() {
        struct FixtureVault(SessionVault);
        impl Drop for FixtureVault {
            fn drop(&mut self) { let _ = self.0.clear(); }
        }

        // 用两个全新数据目录和假密钥走同一个凭据范围。现用目录和凭据不参与测试。
        let original_dir = tempfile::tempdir().expect("创建重开验收目录");
        let new_dir = tempfile::tempdir().expect("创建隔离验收目录");
        let open = |path: &Path| {
            CloudTransport::unconfigured().unwrap().stable_test_auth().with_personal_persistence(path).unwrap()
        };
        let first = open(original_dir.path());
        let mut fixture = credential();
        fixture.environment = first.environment().into();
        let initial = project(&me(), &fixture).ok().expect("首次权限映射").0;
        assert_eq!(initial["shops"].as_object().unwrap().len(), 3);
        let vault = FixtureVault(SessionVault::named(original_dir.path(), first.environment(), "EmployeeAccessKey"));
        vault.0.save(&fixture).expect("保存验收假密钥");
        drop(first);

        let moved = open(new_dir.path());
        assert!(moved.state().unwrap().personal.credential.is_none());
        let reopened = open(original_dir.path());
        let state = reopened.state().unwrap();
        assert!(state.session.is_none() && state.personal.access.is_none());
        let loaded = state.personal.credential.as_ref().expect("同目录应载入验收假密钥");
        let mut latest = me();
        latest["permissions"]["store_names"] = json!(["DY-乔思伯官旗", "DY-英特尔官旗线下"]);
        latest["permissions"]["products"]["write_stores"] = json!([]);
        let (access, _) = project(&latest, loaded).ok().expect("重开后应使用新下发的店铺权限");
        let rights=if cfg!(feature="company-workbench-acceptance"){json!(["read","inventory"])}else{json!(["read"])};
        assert_eq!(access["shops"], json!({"jonsbo":rights}));
        assert_eq!(access["unmappedStores"], json!(["DY-英特尔官旗线下"]));
        vault.0.clear().expect("移除验收假密钥");
    }

    #[test]
    fn existing_key_uses_new_sensitive_exchange_header_and_has_no_body() {
        let transport = nas_system_tls_client().unwrap();
        let key = credential();
        let Ok(builder) = exchange_request(&transport, &key.personal_key,&format!("{ORIGIN}{EXCHANGE}")) else {
            panic!("无法生成兑换请求")
        };
        let request = builder.build().unwrap();
        assert_eq!(request.url().as_str(), format!("{ORIGIN}{EXCHANGE}"));
        assert_eq!(request.method(), reqwest::Method::POST);
        assert!(request.body().is_none());
        assert!(!request.headers().contains_key("X-Personal-Key"));
        assert!(!request.headers().contains_key(AUTHORIZATION));
        let header = &request.headers()["X-ACCESS-KEY"];
        assert!(header.is_sensitive());
        assert_eq!(header.to_str().unwrap(), key.personal_key);
    }
}
