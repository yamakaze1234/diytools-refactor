//! FF07 单次商品试验。固定文件、商品和原生公司会话，不开放通用公司写入。
use super::*;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

// 固定试验仅使用合成标识验证，不携带本机授权资料。
const SHA256: &str = "disabled";
const SPU: &str = "9900000000000000001";
const TITLE: &str = "合成试验商品";
const SHOP: &str = "DY-英特尔官方旗舰店";
const PRODUCT_PATH: &str = "/rest/v1/商品管理";
const MAX_BODY: usize = 2 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct Scope {
    epoch: u64,
    subject: String,
    project_groups: Vec<String>,
    all_groups: bool,
    writable: Vec<String>,
}

// 原生入口全局最多三路。相同 SPU 跨店也不能重叠，货号补查同样占用名额。
#[derive(Default)]
struct ShipmentGate {
    active: Mutex<Vec<String>>,
    available: std::sync::Condvar,
}
struct ShipmentPermit<'a>(&'a ShipmentGate, String);
impl ShipmentGate {
    fn enter(&self, key: String) -> Result<ShipmentPermit<'_>, String> {
        let mut active = self.active.lock().map_err(|_| "同步状态不可用")?;
        loop {
            if active.contains(&key) { return Err("同一商品正在核对，请勿重复提交".into()); }
            if active.len() < 3 { break; }
            active = self.available.wait(active).map_err(|_| "同步状态不可用")?;
        }
        active.push(key.clone());
        Ok(ShipmentPermit(self, key))
    }
}
impl Drop for ShipmentPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.active.lock() {
            active.retain(|key| key != &self.1);
            self.0.available.notify_all();
        }
    }
}
#[cfg(test)]
#[test]
fn shipment_gate_limits_parallel_and_releases_on_exit() {
    // 不接公司接口，验证同件互斥、三路上限以及异常退出后的名额释放。
    let gate = ShipmentGate::default();
    let a = gate.enter("1".into()).unwrap();
    assert!(gate.enter("1".into()).is_err());
    let _b = gate.enter("2".into()).unwrap();
    let _c = gate.enter("3".into()).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let _d = gate.enter("4".into()).unwrap();
            tx.send(()).unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(40)).is_err());
        drop(a);
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
    });
    assert!(gate.enter("1".into()).is_ok());
}

pub(crate) struct Trial {
    shipments: ShipmentGate,
    attempt: PathBuf,
    client: Client,
    preflight: Mutex<Option<Scope>>,
    batch_hash: Mutex<Option<String>>,
}

struct CompanyRequest<'a> {
    client: &'a Client,
    origin: &'a str,
    jwt: &'a str,
    apikey: &'a str,
}

fn covered_scope(me: &Value, subject: &str, epoch: u64) -> Result<Scope, String> {
    scope_for(me,subject,epoch,SHOP)
}

fn scope_for(me:&Value,subject:&str,epoch:u64,store:&str)->Result<Scope,String>{
    let p = &me["permissions"];
    if me["user"]["id"].as_str() != Some(subject) || !valid_field(subject, 256) {
        return Err("FF07_COMPANY_IDENTITY_CHANGED".into());
    }
    // 商品合同中，只有全权限与运营职位提供全局商品读取；店铺列表只约束写入。
    let roles =
        exact_names(&me["user"]["positions"]).map_err(|_| "FF07_GLOBAL_VISIBILITY_UNKNOWN")?;
    if p["products"]["read"] != true
        || !roles
            .iter()
            .any(|role| matches!(role.as_str(), "全权限" | "运营"))
    {
        return Err("FF07_GLOBAL_VISIBILITY_UNKNOWN".into());
    }
    let project_groups =
        exact_names(&p["project_groups"]).map_err(|_| "FF07_PROJECT_GROUP_SCOPE_UNKNOWN")?;
    let all_groups = p["all_project_groups"]
        .as_bool()
        .ok_or("FF07_PROJECT_GROUP_SCOPE_UNKNOWN")?;
    if (project_groups.is_empty() && !all_groups)
        || all_groups != roles.iter().any(|role| role == "全权限")
    {
        return Err("FF07_PROJECT_GROUP_SCOPE_UNKNOWN".into());
    }
    let stores = exact_names(&p["store_names"]).map_err(|_| "FF07_COMPANY_STORE_SCOPE_UNKNOWN")?;
    let writable = exact_names(&p["products"]["write_stores"])
        .map_err(|_| "FF07_COMPANY_STORE_SCOPE_UNKNOWN")?;
    if p["module_levels"]["商品管理"].as_u64() != Some(2)
        || !writable.iter().any(|name| name == store)
        || writable.iter().any(|name| !stores.contains(name))
    {
        return Err("FF07_COMPANY_WRITE_NOT_GRANTED".into());
    }
    Ok(Scope {
        epoch,
        subject: subject.into(),
        project_groups,
        all_groups,
        writable,
    })
}

fn code(value: &str) -> bool {
    (1..=30).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_digit())
        && value.bytes().any(|b| b != b'0')
}

fn exact_fields(value: &Value, fields: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
    })
}

fn candidate(bytes: &[u8], digest: &str) -> Result<Value, String> {
    if bytes.len() > MAX_BODY || format!("{:x}", sha2::Sha256::digest(bytes)) != digest {
        return Err("FF07_PAYLOAD_DIGEST_MISMATCH".into());
    }
    let doc: Value = serde_json::from_slice(bytes).map_err(|_| "FF07_PAYLOAD_INVALID")?;
    if !exact_fields(&doc, &["店铺名称", "SPU编码", "SPU名称", "SKU信息"])
        || doc["店铺名称"] != SHOP
        || doc["SPU编码"] != SPU
        || doc["SPU名称"] != TITLE
    {
        return Err("FF07_PAYLOAD_IDENTITY_MISMATCH".into());
    }
    validate_product(&doc,SHOP,SPU)?;
    Ok(doc)
}

// 单件和全店共用相同的出货字段约束。
fn validate_product(doc:&Value,shop:&str,id:&str)->Result<(),String>{
    if !exact_fields(doc,&["店铺名称","SPU编码","SPU名称","SKU信息"]) || doc["店铺名称"]!=shop || doc["SPU编码"]!=id || !doc["SPU名称"].as_str().is_some_and(|x|!x.trim().is_empty()){return Err("商品字段不完整".into())}
    let text = |v: &Value| {
        v.as_str()
            .is_some_and(|s| !s.trim().is_empty() && valid_field(s, 1024))
    };
    let skus = doc["SKU信息"]
        .as_object()
        .filter(|skus| (1..=500).contains(&skus.len()))
        .ok_or("FF07_COMPLETE_SKUS_REQUIRED")?;
    for (sku, row) in skus {
        if !code(sku)
            || !exact_fields(row, &["SKU名称", "到手价", "分期", "SKU明细"])
            || !text(&row["SKU名称"])
            || !text(&row["分期"])
            || !row["到手价"]
                .as_f64()
                .is_some_and(|price| price.is_finite() && price >= 0.0)
        {
            return Err("FF07_INVALID_SAVED_SKU".into());
        }
        let parts = row["SKU明细"]
            .as_array()
            .filter(|parts| !parts.is_empty())
            .ok_or("FF07_ACTUAL_BOM_REQUIRED")?;
        for part in parts {
            let base = &["goods_id", "n", "商品名称", "展示名称"];
            // 固定原件不含赠品列。若有明确标记，仍仅接受现有商品字段的布尔值。
            let fields = &["goods_id", "n", "商品名称", "展示名称", "是否赠品"];
            if !(exact_fields(part, base)
                || exact_fields(part, fields) && part["是否赠品"].is_boolean())
                || !part["goods_id"].as_str().is_some_and(code)
                || !part["n"].as_u64().is_some_and(|n| n > 0)
                || !text(&part["商品名称"])
                // 展示名称允许工作台手工分行，原样传输；货号和 ERP 名称仍使用单行校验。
                || !part["展示名称"].as_str().is_some_and(|v| !v.trim().is_empty() && v.len()<=1024 && !v.chars().any(|c|c.is_control() && c!='\n' && c!='\r'))
            {
                return Err("FF07_INVALID_ACTUAL_BOM".into());
            }
        }
    }
    Ok(())
}

impl CompanyRequest<'_> {
    fn endpoint(&self) -> Result<reqwest::Url, String> {
        let mut url: reqwest::Url = self
            .origin
            .parse()
            .map_err(|_| "FF07_PRODUCT_ENDPOINT_INVALID")?;
        url.set_path(PRODUCT_PATH);
        Ok(url)
    }

    // 仅核对本地清单中的商品。公司端按全局 SPU 查重，避免店铺过滤漏掉异店记录。
    fn duplicates(&self, ids: &[String]) -> Result<Vec<Value>,String> {
        self.read_many(ids,"店铺名称,SPU编码")
    }

    // 多件核对仍要求精确总数，禁止把截断的结果当成商品不存在。
    fn read_many(&self,ids:&[String],fields:&str)->Result<Vec<Value>,String>{
        let mut url=self.endpoint()?;
        url.query_pairs_mut().append_pair("select",fields)
            .append_pair("SPU编码",&format!("in.({})",ids.join(",")))
            .append_pair("order","SPU编码");
        let reply=self.client.get(url).bearer_auth(self.jwt).header("apikey",self.apikey)
            .header("Prefer","count=exact").send().map_err(|_|"查询中断")?;
        if reply.status().as_u16()!=200 {return Err(format!("查询 HTTP {}",reply.status().as_u16()));}
        let range=reply.headers().get("content-range").and_then(|v|v.to_str().ok()).unwrap_or("").to_owned();
        let bytes=read_nas_bytes(reply,MAX_BODY).map_err(|_|"查询结果不完整")?;
        let rows:Vec<Value>=serde_json::from_slice(&bytes).map_err(|_|"结果格式异常")?;
        let n=rows.len();
        let required=if n==0 {"*/0".to_owned()} else {format!("0-{}/{n}",n-1)};
        if required!=range || rows.iter().any(|r| !ids.iter().any(|id|r["SPU编码"]==id.as_str())
            || !r["店铺名称"].as_str().is_some_and(|s|!s.is_empty())) {return Err("查询范围或总数不符".into());}
        Ok(rows)
    }

    fn exact_rows(&self, selection: &str) -> Result<Vec<Value>, String> {
        self.rows_for(SPU,selection)
    }
    fn rows_for(&self,id:&str,selection:&str)->Result<Vec<Value>,String>{
        let mut url = self.endpoint()?;
        // 不按店铺过滤。最多读两条以辨别歧义，任何截断或非精确总数均不作空处理。
        url.query_pairs_mut()
            .append_pair("select", selection)
            .append_pair("SPU编码", &format!("eq.{id}"))
            .append_pair("limit", "2");
        let reply = self
            .client
            .get(url)
            .bearer_auth(self.jwt)
            .header("apikey", self.apikey)
            .header("Prefer", "count=exact")
            .send()
            .map_err(|_| "FF07_GLOBAL_GET_FAILED")?;
        let status = reply.status().as_u16();
        if !matches!(status, 200 | 206) {
            return Err(format!("FF07_GLOBAL_GET_HTTP_{status}"));
        }
        let range = reply
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
            .ok_or("FF07_GLOBAL_GET_COUNT_UNKNOWN")?;
        let raw = read_nas_bytes(reply, MAX_BODY).map_err(|_| "FF07_GLOBAL_GET_INCOMPLETE")?;
        let rows: Vec<Value> =
            serde_json::from_slice(&raw).map_err(|_| "FF07_GLOBAL_GET_INVALID_RESPONSE")?;
        match (status, range.as_str(), rows.as_slice()) {
            (200, "*/0", []) => Ok(rows),
            (_, "0-0/1", [row])
                if row["SPU编码"] == id
                    && row["店铺名称"].as_str().is_some_and(|v| !v.is_empty()) =>
            {
                Ok(rows)
            }
            _ => Err("FF07_GLOBAL_GET_AMBIGUOUS".into()),
        }
    }

    fn require_empty(&self) -> Result<(), String> {
        if self.exact_rows("店铺名称,SPU编码")?.is_empty() {
            Ok(())
        } else {
            Err("FF07_ALREADY_EXISTS".into())
        }
    }

    fn receipt(&self, expected: &Value) -> Value {
        match self.exact_rows("店铺名称,SPU编码,SPU名称,SKU信息") {
            Ok(rows) => match rows.first() {
                None => json!({"readback":"not_found"}),
                Some(row) if matches_saved(expected, row) => json!({"readback":"verified"}),
                Some(_) => json!({"readback":"field_mismatch"}),
            },
            Err(error) => json!({"readback":"unverified","reason":error}),
        }
    }

    fn send_once(&self, source: Vec<u8>, expected: &Value) -> Value {
        let post = self.endpoint().and_then(|url| {
            self.client
                .post(url)
                .bearer_auth(self.jwt)
                .header("apikey", self.apikey)
                .header(CONTENT_TYPE, "application/json")
                .header("Prefer", "return=minimal")
                .body(source)
                .send()
                .map_err(|_| "FF07_POST_OUTCOME_UNKNOWN".into())
        });
        let mut report = self.receipt(expected);
        report["writeAttempted"] = true.into();
        report["http"] = post
            .as_ref()
            .ok()
            .map(|reply| reply.status().as_u16())
            .into();
        report["postStatus"] = match post {
            Ok(reply) if reply.status().is_success() => "accepted",
            Ok(_) | Err(_) => "unverified",
        }
        .into();
        report
    }
}

// 手动同步以已核验的整条 SPU 为准，旧 SKU 和旧升级项允许随整件替换消失。
// 仍拦截无法识别的旧明细及全权限账号可能清空的利润字段。
fn check_replacement(old:&Value,all_groups:bool,id:&str)->Result<(),String>{
    let prev=old["SKU信息"].as_object().ok_or("原商品明细不可用")?;
    for sku in prev.values(){
        if all_groups && ["当前ERP利润","当前核算利润"].iter().any(|key| !sku[*key].is_null()){
            return Err(format!("{id} 含已有利润，已暂停全权限覆盖，请使用运营账号同步"));
        }
        let parts=sku["SKU明细"].as_array().ok_or("原商品 SKU 明细格式异常")?;
        if parts.iter().any(|p|!p.is_object()||(!p["升级项"].is_null()&&!p["升级项"].is_array())){
            return Err("原商品升级项格式异常，请核对公司数据".into());
        }
    }
    Ok(())
}

// 无升级项可表示为省略、null 或空数组。非空项残留时绝不能确认覆盖成功。
fn same_shipment_parts(expected:&Value,actual:&Value)->bool{
    let (Some(left),Some(right))=(expected.as_array(),actual.as_array()) else{return false};
    left.len()==right.len()&&left.iter().zip(right).all(|(a,b)|{
        if a==b{return true}
        if a.get("升级项").is_some() || !(b["升级项"].is_null()||b["升级项"].as_array().is_some_and(Vec::is_empty)){return false}
        let mut normalized=b.clone();
        if let Some(part)=normalized.as_object_mut(){part.remove("升级项");}
        a==&normalized
    })
}

fn matches_saved(expected: &Value, actual: &Value) -> bool {
    if ["店铺名称", "SPU编码", "SPU名称"]
        .iter()
        .any(|key| expected[*key] != actual[*key])
    {
        return false;
    }
    let Some(expected_skus) = expected["SKU信息"].as_object() else {
        return false;
    };
    let Some(actual_skus) = actual["SKU信息"].as_object() else {
        return false;
    };
    expected_skus.len() == actual_skus.len()
        && expected_skus.iter().all(|(sku, expected)| {
            actual_skus.get(sku).is_some_and(|actual| {
                same_shipment_parts(&expected["SKU明细"],&actual["SKU明细"])
                    && ["SKU名称", "分期"]
                    .iter()
                    .all(|key| expected[*key] == actual[*key])
                    && expected["到手价"].as_f64() == actual["到手价"].as_f64()
            })
        })
}

// 只查本人权限，不打印身份、票据及无关业务信息。厂商两列均按项目组编号排序。
#[cfg(all(test,feature="ff07-company-trial",windows))]
impl CloudTransport {
    pub(crate) fn check_project_scope(&self)->Result<Value,String>{
        let (epoch,jwt,key)=self.personal_access(None).map_err(|e|e.code.to_owned())?;
        let key=key.ok_or("需要公司登录")?;
        let me=self.employee_http(ME,None,Some((&jwt,&key)),Some(&json!({}))).map_err(|_|"本人权限读取失败")?;
        let st=self.state()?;
        let cred=st.personal.credential.as_ref().ok_or("需要登录")?;
        if st.epoch!=epoch || st.personal.blocked || cred.workspace!=WORKSPACE || me["user"]["id"]!=cred.subject {
            return Err("登录身份已变化".into())
        }
        let p=&me["permissions"];
        let groups=p["project_groups"].as_array().ok_or("无项目组名称")?;
        let ids=p["project_group_ids"].as_array();
        // 手工联验的目标组由操作者指定，不在源码中保存公司组名。
        let target=std::env::var("DIYTOOLS_TEST_PROJECT_GROUP").ok()
            .filter(|s| !s.trim().is_empty()).ok_or("请指定联验项目组")?;
        let indexes:Vec<_>=groups.iter().enumerate().filter(|(_,v)|v.as_str()==Some(target.as_str())).map(|(i,_)|i).collect();
        let group_id=ids.filter(|v|v.len()==groups.len()&&indexes.len()==1)
            .and_then(|v|v[indexes[0]].as_u64()).filter(|id|*id>0);
        let roles=exact_names(&me["user"]["positions"]).map_err(|_|"职位字段不可用")?;
        let stores=exact_names(&p["store_names"]).map_err(|_|"店铺字段不可用")?;
        let shops:Vec<_>=COMPANY_SHOPS.iter().filter(|(_,name)|stores.iter().any(|s|s==name)).map(|(id,_)|id).collect();
        Ok(json!({"group_id":group_id,"has_ids":ids.is_some(),"member":indexes.len()==1,
          "position_ok":roles.iter().any(|s|matches!(s.as_str(),"运营"|"全权限")),"shops":shops}))
    }
}

impl Trial {
    pub(crate) fn new(folder: &Path) -> Result<Self, String> {
        // 保存请求绝不跟随重定向，也禁用 reqwest 自带的安全传输重试。
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| "FF07_HTTPS_CLIENT_UNAVAILABLE")?;
        Ok(Self {
            client,
            attempt: folder.join("ff07-post-attempted"),
            shipments: ShipmentGate::default(),preflight: Mutex::new(None),batch_hash:Mutex::new(None),
        })
    }

    fn consume(&self) -> Result<(), String> {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&self.attempt)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    "FF07_POST_ALREADY_ATTEMPTED"
                } else {
                    "FF07_ATTEMPT_RECORD_UNAVAILABLE"
                }
            })?;
        // 即使网络结果未知或程序退出，下一次打开也只允许独立回读。
        file.write_all(SHA256.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "FF07_ATTEMPT_RECORD_UNAVAILABLE".into())
    }

    pub(crate) fn run(&self, transport: &CloudTransport, action: &str) -> Result<Value, String> {
        // 首轮专用上传仅留原试验工作树，日常同步使用已保存配置。
        if std::env::var_os("DIYTOOLS_SHIPMENT_DIR").is_some(){return Err("首轮专用上传已停用".into())}
        // 查重模式不经过商品保存分支，全部批次完整并再次核验同一用户后才交付结果。
        if let Some(folder)=std::env::var_os("DIYTOOLS_SPU_CHECK_DIR") {
            if action!="check-spus" {return Err("当前仅允许查重".into());}
            let _guard=self.preflight.lock().map_err(|_|"查重状态不可用")?;
            let path=PathBuf::from(folder);
            let data=fs::read(path.join("check-spus.json")).map_err(|_|"未找到查重清单")?;
            let ids:Vec<String>=serde_json::from_slice(&data).map_err(|_|"清单无效")?;
            if ids.is_empty() || ids.len()>1000 || ids.iter().any(|s|!code(s)) || ids.windows(2).any(|p|p[0]>=p[1]){
                return Err("请提供排序且无重复的有效 SPU".into());
            }
            let (epoch,jwt,key)=transport.personal_access(None).map_err(|e|e.code.to_owned())?;
            let key=key.ok_or("需要公司登录")?;
            let check=||->Result<(),String>{
                let me=transport.employee_http(ME,None,Some((&jwt,&key)),Some(&json!({}))).map_err(|_|"权限核验失败")?;
                let st=transport.state()?;
                let cred=st.personal.credential.as_ref().ok_or("需要登录")?;
                let roles=exact_names(&me["user"]["positions"]).map_err(|_|"读取范围不明")?;
                if st.epoch!=epoch || st.personal.blocked || cred.workspace!=WORKSPACE || me["user"]["id"]!=cred.subject
                    || me["permissions"]["products"]["read"]!=true || !roles.iter().any(|r| matches!(r.as_str(),"全权限"|"运营")){
                    return Err("无法确认全局商品读取权限".into());
                }
                Ok(())
            };
            check()?;
            let req=CompanyRequest{client:&self.client,origin:ORIGIN,jwt:&jwt,apikey:&key};
            let mut found=Vec::new();
            for chunk in ids.chunks(40){found.extend(req.duplicates(chunk)?);}
            check()?;
            let report=json!({"checked":ids.len(),"matches":found.len(),"ids":ids,"rows":found});
            let bytes=serde_json::to_vec(&report).map_err(|_|"结果编码失败")?;
            let mut f=fs::OpenOptions::new().create_new(true).write(true).open(path.join("checked-spus.json")).map_err(|_|"请核对输出目录或已有报告")?;
            f.write_all(&bytes).and_then(|_|f.sync_all()).map_err(|_|"写入本地报告失败")?;
            return Ok(json!({"checked":ids.len(),"matches":found.len()}));
        }
        Err("单商品试验已结束".into())
    }

    fn run_with_input(
        &self,
        transport: &CloudTransport,
        action: &str,
        origin: &str,
        digest: &str,
        load: impl FnOnce() -> Result<Vec<u8>, String>,
    ) -> Result<Value, String> {
        let mut approved = self
            .preflight
            .lock()
            .map_err(|_| "FF07_OPERATION_STATE_UNAVAILABLE")?;
        let prior = match action {
            "ff07-preflight" => {
                *approved = None;
                None
            }
            "ff07-submit" => {
                if self.attempt.exists() {
                    return Err("FF07_POST_ALREADY_ATTEMPTED".into());
                }
                Some(approved.take().ok_or("FF07_PREFLIGHT_REQUIRED")?)
            }
            "ff07-readback" => None,
            _ => return Err("FF07_UNSUPPORTED_ACTION".into()),
        };
        let raw = load()?;
        let expected = candidate(&raw, digest)?;
        let (epoch, jwt, key) = transport
            .personal_access(None)
            .map_err(|err| err.code.to_owned())?;
        let key = key.ok_or("FF07_LOGIN_REQUIRED")?;
        let credential = transport
            .state()?
            .personal
            .credential
            .clone()
            .ok_or("FF07_LOGIN_REQUIRED")?;
        if credential.workspace != WORKSPACE {
            return Err("FF07_COMPANY_WORKSPACE_CHANGED".into());
        }
        let verified = transport
            .employee_http(ME, None, Some((&jwt, &key)), Some(&json!({})))
            .map_err(|_| "FF07_COMPANY_PERMISSION_UNVERIFIED")?;
        let scope = covered_scope(&verified, &credential.subject, epoch)?;
        let request = CompanyRequest {
            client: &self.client,
            origin,
            jwt: &jwt,
            apikey: &key,
        };
        let session_unchanged = || -> Result<MutexGuard<'_, State>, String> {
            let state = transport.state()?;
            let valid = state.epoch == epoch
                && !state.personal.blocked
                && state
                    .session
                    .as_ref()
                    .is_some_and(|s| s.tokens.access == jwt && s.tokens.expires > Instant::now());
            if valid {
                Ok(state)
            } else {
                Err("FF07_COMPANY_SESSION_CHANGED".into())
            }
        };
        if let Some(prior) = prior {
            if prior != scope {
                return Err("FF07_PREFLIGHT_SCOPE_CHANGED".into());
            }
            request.require_empty()?;
            let state = session_unchanged()?;
            self.consume()?;
            // 持有原生状态锁直到写请求和独立回读完成，阻止同时退出或换人替换本次快照。
            let report = request.send_once(raw, &expected);
            drop(state);
            return Ok(report);
        }
        if action == "ff07-readback" {
            return Ok(request.receipt(&expected));
        }
        if self.attempt.exists() {
            return Err("FF07_POST_ALREADY_ATTEMPTED".into());
        }
        request.require_empty()?;
        drop(session_unchanged()?);
        *approved = Some(scope);
        Ok(
            json!({"status":"empty_global_view","spu":SPU,"skuCount":expected["SKU信息"].as_object().map(|skus| skus.len()),"sha256":digest}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read},
        net::TcpListener,
    };

    fn sample() -> Value {
        json!({"店铺名称":SHOP,"SPU编码":SPU,"SPU名称":TITLE,"SKU信息":{
            "001":{"SKU名称":"合成 FF07","到手价":99,"分期":"无分期","SKU明细":[
                {"goods_id":"123","n":1,"商品名称":"合成 ERP 名","展示名称":"人工显示","是否赠品":false}
            ]}
        }})
    }

    fn checks(doc: &Value) -> Result<Value, String> {
        let raw = serde_json::to_vec(doc).unwrap();
        candidate(&raw, &format!("{:x}", sha2::Sha256::digest(&raw)))
    }

    #[test]
    fn ff07_scope_and_fixed_actual_shipment_contract() {
        let me = json!({"user":{"id":"fixture","positions":["运营"]},"permissions":{
            "products":{"read":true,"write_stores":[SHOP]},"store_names":[SHOP],"all_project_groups":false,
            "project_groups":["组乙","组甲"],"module_levels":{"商品管理":2}}});
        // 单店员工在其他店没有写权；不强求员工同时拥有英特尔权限。
        for (_,store) in COMPANY_SHOPS {
            let mut actor=me.clone();
            actor["permissions"]["products"]["write_stores"]=json!([store]);
            actor["permissions"]["store_names"]=json!([store]);
            assert!(scope_for(&actor,"fixture",4,store).is_ok());
            for (_,other) in COMPANY_SHOPS {
                if other!=store{assert!(scope_for(&actor,"fixture",4,other).is_err());}
            }
        }
        let mut multi=sample();
        multi["SKU信息"]["001"]["SKU明细"][0]["展示名称"]=json!("显卡\n颜色说明");
        assert!(checks(&multi).is_ok());
        multi["SKU信息"]["001"]["SKU明细"][0]["商品名称"]=json!("显卡\n颜色说明");
        assert!(checks(&multi).is_err());
        let original = covered_scope(&me, "fixture", 4).unwrap();
        let mut changed = me.clone();
        changed["permissions"]["project_groups"] = json!(["组甲", "组乙"]);
        assert_eq!(covered_scope(&changed, "fixture", 4).unwrap(), original);
        changed["permissions"]["project_groups"] = json!(["组甲"]);
        assert_ne!(covered_scope(&changed, "fixture", 4).unwrap(), original);
        assert!(covered_scope(&me, "other", 4).is_err());
        for key in [
            "products",
            "project_groups",
            "all_project_groups",
            "store_names",
        ] {
            let mut invalid = me.clone();
            invalid["permissions"].as_object_mut().unwrap().remove(key);
            assert!(covered_scope(&invalid, "fixture", 4).is_err(), "{key}");
        }
        changed = me;
        changed["user"]["positions"] = json!(["名称未知"]);
        assert!(covered_scope(&changed, "fixture", 4).is_err());
        let expected = sample();
        assert!(checks(&expected).is_ok());
        assert!(candidate(&serde_json::to_vec(&expected).unwrap(), SHA256).is_err());
        let mut invalid = expected.clone();
        invalid["SKU信息"]["001"]["SKU明细"][0]["升级项"] = json!([]);
        assert!(checks(&invalid).is_err());
        let mut actual = expected.clone();
        actual["店铺ID"] = 2.into();
        actual["SKU信息"]["001"]["当前核算利润"] = Value::Null;
        assert!(matches_saved(&expected, &actual));
        actual["SKU信息"]["001"]["SKU明细"][0]["展示名称"] = "不一样".into();
        assert!(!matches_saved(&expected, &actual));
    }

    #[test]
    fn ff07_replace_obsolete_skus_and_upgrades_requires_exact_readback(){
        let new=sample();
        let mut old=new.clone();
        old["SKU信息"]["002"]=old["SKU信息"]["001"].clone();
        old["SKU信息"]["001"]["SKU明细"][0]["升级项"]=json!([{"goods_id":"321"}]);
        assert!(check_replacement(&old,false,SPU).is_ok());
        assert!(!matches_saved(&new,&old));
        old["SKU信息"].as_object_mut().unwrap().remove("002");
        assert!(!matches_saved(&new,&old));
        for empty in [Value::Null,json!([])]{
            old["SKU信息"]["001"]["SKU明细"][0]["升级项"]=empty;
            assert!(matches_saved(&new,&old));
        }
        old["SKU信息"]["001"]["当前核算利润"]=json!(0);
        assert!(check_replacement(&old,true,SPU).is_err());
        old["SKU信息"]["001"]["SKU明细"][0]["升级项"]=json!("异常");
        assert!(check_replacement(&old,false,SPU).is_err());
        assert!(!matches_saved(&new,&old));
    }

    type Reply = (u16, &'static str, Option<&'static str>, Value);
    fn with_http(
        replies: Vec<Reply>,
        run: impl FnOnce(&CompanyRequest<'_>),
    ) -> Vec<(String, Vec<u8>)> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (send, recv) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            for (status, range, redirect, document) in replies {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(&mut socket);
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut raw = vec![0; length];
                reader.read_exact(&mut raw).unwrap();
                send.send((first, raw)).unwrap();
                let body = document.to_string();
                let range = if range.is_empty() {
                    String::new()
                } else {
                    format!("Content-Range: {range}\r\n")
                };
                let redirect = redirect
                    .map(|path| format!("Location: {path}\r\n"))
                    .unwrap_or_default();
                write!(socket,"HTTP/1.1 {status} Fixture\r\nConnection: close\r\n{range}{redirect}Content-Length: {}\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        let fixture = std::env::temp_dir().join(format!("ff07-{}", uuid::Uuid::new_v4()));
        let trial = Trial::new(&fixture).unwrap();
        run(&CompanyRequest {
            client: &trial.client,
            origin: &origin,
            jwt: "placeholder",
            apikey: "placeholder",
        });
        server.join().unwrap();
        recv.into_iter().collect()
    }

    #[test]
    fn ff07_single_post_and_separate_global_get_no_redirect_or_retry() {
        let expected = sample();
        let rows = json!([expected.clone()]);
        for post_http in [201, 307, 503] {
            let trace = with_http(
                vec![
                    (200, "*/0", None, json!([])),
                    (200, "*/0", None, json!([])),
                    (
                        post_http,
                        "",
                        (post_http == 307).then_some("/redirected"),
                        json!([]),
                    ),
                    (200, "0-0/1", None, rows.clone()),
                ],
                |net| {
                    net.require_empty().unwrap();
                    net.require_empty().unwrap();
                    let receipt = net.send_once(serde_json::to_vec(&expected).unwrap(), &expected);
                    assert_eq!(receipt["http"], post_http);
                    assert_eq!(receipt["readback"], "verified");
                    assert_eq!(
                        receipt["postStatus"],
                        if post_http == 201 {
                            "accepted"
                        } else {
                            "unverified"
                        }
                    );
                },
            );
            assert_eq!(
                trace
                    .iter()
                    .map(|(first, _)| first.split_whitespace().next().unwrap())
                    .collect::<Vec<_>>(),
                ["GET", "GET", "POST", "GET"]
            );
            assert!(
                trace
                    .iter()
                    .filter(|(method, _)| method.starts_with("GET"))
                    .all(|(req, _)| req.contains(&format!("=eq.{SPU}&limit=2")))
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&trace[2].1).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn ff07_existing_other_store_unknown_count_and_denied_are_never_empty() {
        let mut row = sample();
        row["店铺名称"] = "合成其他店".into();
        for (http, range, value, reason) in [
            (200, "0-0/1", json!([row]), "FF07_ALREADY_EXISTS"),
            (403, "", json!([]), "FF07_GLOBAL_GET_HTTP_403"),
            (200, "", json!([]), "FF07_GLOBAL_GET_COUNT_UNKNOWN"),
            (206, "0-1/3", json!([{}, {}]), "FF07_GLOBAL_GET_AMBIGUOUS"),
        ] {
            let trace = with_http(vec![(http, range, None, value)], |net| {
                assert_eq!(net.require_empty().unwrap_err(), reason)
            });
            assert_eq!(trace.len(), 1);
            assert!(trace[0].0.starts_with("GET"));
        }
    }

    #[test]
    fn ff07_native_preflight_renews_and_consumes_only_one_submit() {
        let subject = "10000000-0000-4000-8000-000000000001";
        let me = json!({"user":{"id":subject,"name":"合成员工","positions":["运营"]},"permissions":{
            "products":{"read":true,"write_stores":[SHOP]},"store_names":[SHOP],"all_project_groups":false,
            "project_groups":["合成组"],"module_levels":{"商品管理":2,"库存":0,"核算成本":0}}});
        let ticket = |name: &str| {
            json!({"user":me["user"],"permissions":me["permissions"],
            "access_token":format!("fixture.{name}.jwt"),"apikey":"fixture-key","expires_in":300,
            "expires_at":chrono::Utc::now().timestamp()+300})
        };
        let expected = sample();
        let raw = serde_json::to_vec(&expected).unwrap();
        let digest = format!("{:x}", sha2::Sha256::digest(&raw));
        let trace = with_http(
            vec![
                (200, "", None, ticket("first")),
                (200, "", None, me.clone()),
                (200, "", None, me.clone()),
                (200, "*/0", None, json!([])),
                (200, "", None, ticket("second")),
                (200, "", None, me.clone()),
                (200, "", None, me),
                (200, "*/0", None, json!([])),
                (201, "", None, json!([])),
                (200, "0-0/1", None, json!([expected])),
            ],
            |net| {
                let folder = tempfile::tempdir().unwrap();
                let trial = Trial::new(folder.path()).unwrap();
                let mut transport = CloudTransport::unconfigured()
                    .unwrap()
                    .with_company_auth()
                    .unwrap();
                transport.company.as_mut().unwrap().fixture_origin = Some(net.origin.into());
                transport.state().unwrap().personal.credential = Some(PersonalCredential {
                    environment: transport.environment.clone(),
                    workspace: WORKSPACE.into(),
                    subject: subject.into(),
                    personal_key: "fixture-personal-key".into(),
                });
                let run =
                    |action| {
                        trial.run_with_input(&transport, action, net.origin, &digest, || {
                            Ok(raw.clone())
                        })
                    };
                assert_eq!(run("ff07-submit").unwrap_err(), "FF07_PREFLIGHT_REQUIRED");
                assert_eq!(
                    run("ff07-preflight").unwrap()["status"],
                    "empty_global_view"
                );
                transport.state().unwrap().personal.renew_at = Some(Instant::now());
                let result = run("ff07-submit").unwrap();
                assert_eq!(result["readback"], "verified");
                assert!(!result.to_string().contains("fixture"));
                assert_eq!(
                    run("ff07-submit").unwrap_err(),
                    "FF07_POST_ALREADY_ATTEMPTED"
                );
            },
        );
        let first = |i: usize| trace[i].0.as_str();
        for i in [0, 4] {
            assert!(first(i).starts_with("POST /functions/v1/get-key/exchange "));
        }
        for i in [1, 2, 5, 6] {
            assert!(first(i).starts_with("POST /rest/v1/rpc/me "));
        }
        for i in [3, 7, 9] {
            assert!(
                first(i).starts_with("GET ") && first(i).contains(&format!("=eq.{SPU}&limit=2"))
            );
        }
        assert!(
            first(8).starts_with("POST /rest/v1/")
                && serde_json::from_slice::<Value>(&trace[8].1).unwrap() == sample()
        );
    }

    #[test]
    fn ff07_explicit_attempt_marker_prevents_second_post_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        Trial::new(dir.path()).unwrap().consume().unwrap();
        assert_eq!(
            Trial::new(dir.path()).unwrap().consume().unwrap_err(),
            "FF07_POST_ALREADY_ATTEMPTED"
        );
    }
}

// 正式桌面按店同时核实 NAS 运营权限和公司商品权限。试验构建不注册真实日常写入。
#[cfg(all(feature="company-shipment-sync",not(feature="ff07-company-trial")))]
impl Trial {
    pub(crate) fn publish_saved(&self,t:&CloudTransport,shop:&str,actor:&[String;2],input:Value)->Result<Value,String>{
        // 只并行核权、查重和回读。实际 POST 仍持有会话锁，退出或换人不能穿过提交。
        let work = if input.get("compare").is_some(){
            format!("compare:{shop}")
        } else if let Some(id) = input["lookup"].as_str() {
            format!("goods:{id}")
        } else {
            input["SPU编码"].as_str().ok_or("缺少商品编码")?.to_owned()
        };
        let _permit = self.shipments.enter(work)?;
        let store=COMPANY_SHOPS.iter().find(|(id,_)|*id==shop).ok_or("未识别的店铺")?.1;
        let (epoch,jwt,key)=t.personal_access(None).map_err(|_|"请重新核验登录")?;
        let key=key.ok_or("需要员工登录")?;
        let cred=t.state()?.personal.credential.clone().ok_or("需要员工登录")?;
        let me=t.employee_http(ME,None,Some((&jwt,&key)),Some(&json!({}))).map_err(|_|"公司权限核验暂时不可用")?;
        let (access,member)=t.company_workbench_access(&me,&cred,&jwt,&key).map_err(|_|"工作台权限已变化")?;
        if member["workspaceId"]!=actor[0]||member["uid"]!=actor[1]||access["shops"][shop]!="operations"||cred.workspace!=WORKSPACE{
            return Err("当前账号没有本店同步权限".into())
        }
        let scope=scope_for(&me,&cred.subject,epoch,store).map_err(|_|"请核对当前项目组与商品管理权限")?;
        // 本机尚无回执时每组最多核对十二件，只向界面返回一致的货号，绝不在此分支写入。
        #[cfg(not(feature="company-nas-pilot"))]
        if let Some(items)=input["compare"].as_array(){
            if items.is_empty()||items.len()>12{return Err("商品核对数量无效".into())}
            let mut ids=Vec::new();
            for item in items {
                let id=item["SPU编码"].as_str().filter(|s|code(s)).ok_or("缺少商品编码")?;
                validate_product(item,store,id).map_err(|_|format!("{id} 实际出货明细不完整"))?;
                if ids.iter().any(|i:&String|i==id){return Err("同批商品编码重复".into())}
                ids.push(id.to_string());
            }
            let req=CompanyRequest{client:&self.client,jwt:&jwt,apikey:&key,origin:ORIGIN};
            let rows=req.read_many(&ids,"店铺名称,SPU编码,SPU名称,SKU信息")
                .map_err(|e|format!("公司商品批量查重未完成（{e}），本组未提交"))?;
            let mut verified=Vec::new();
            for (id,item) in ids.iter().zip(items){
                let mut hits=rows.iter().filter(|row|row["SPU编码"]==id.as_str());
                if let Some(old)=hits.next(){
                    if hits.next().is_some()||old["店铺名称"]!=store{return Err(format!("{id} 重复或跨店，已停止"))}
                    if matches_saved(item,old){verified.push(id);}
                }
            }
            let state=t.state()?;
            if state.epoch!=epoch||state.personal.blocked||!state.session.as_ref().is_some_and(|s|s.tokens.access==jwt&&s.tokens.expires>Instant::now()){return Err("会话已变化".into())}
            return Ok(json!({"verifiedIds":verified}))
        }
        // 合成货号只在内网试点核对，不向公司库存接口混入虚构货号。
        #[cfg(feature="company-nas-pilot")]
        if input["lookup"]=="995551"{return Ok(json!({"name":"合成配件原名"}))}
        if let Some(id)=input["lookup"].as_str(){
            if !code(id)||me["permissions"]["module_levels"]["库存"].as_u64().unwrap_or(0)==0{return Err("无法核对库存货号".into())}
            let mut url:reqwest::Url=ORIGIN.parse().map_err(|_|"库存地址不可用")?;
            url.set_path(INVENTORY_VIEW);
            // 与库存批查一致，货号按文本回读，避免数字类型导致误判。
            url.query_pairs_mut().append_pair("select","goods_id::text,商品名称").append_pair("goods_id",&format!("eq.{id}")).append_pair("limit","2");
            let mut get=self.client.get(url).bearer_auth(&jwt).header("apikey",&key).header("Prefer","count=exact");
            if let Some(group)=scope.project_groups.first(){get=get.header("X-Project-Group",project_group_header(group));}
            let reply=get.send().map_err(|_|"库存点查未完成")?;
            if reply.status().as_u16()!=200||reply.headers().get("content-range").and_then(|v|v.to_str().ok())!=Some("0-0/1"){return Err(format!("货号 {id} 未唯一命中"))}
            let rows=read_nas_json(reply,MAX_BODY).map_err(|_|"库存原名返回不完整")?;
            if rows.as_array().map(Vec::len)!=Some(1)||rows[0]["goods_id"]!=id{return Err("库存回读货号不一致".into())}
            return Ok(json!({"name":rows[0]["商品名称"]}))
        }
        let id=input["SPU编码"].as_str().filter(|s|code(s)).ok_or("缺少商品编码")?;
        validate_product(&input,store,id).map_err(|_|format!("{id} 实际出货明细不完整"))?;
        // 单独编译的试点不含下方公司商品写入分支。只验证试点本机的落盘回读。
        #[cfg(feature="company-nas-pilot")]
        {
            let path=self.attempt.with_file_name(format!("pilot-{shop}-{id}.json"));
            let bytes=serde_json::to_vec(&input).map_err(|_|"试点商品编码失败")?;
            fs::write(&path,bytes).map_err(|_|"试点写入失败")?;
            let saved:Value=serde_json::from_slice(&fs::read(path).map_err(|_|"试点回读失败")?).map_err(|_|"试点数据不完整")?;
            if saved!=input{return Err("试点回读不一致".into())}
            Ok(json!({"verified":id,"pilot":true}))
        }
        #[cfg(not(feature="company-nas-pilot"))]
        {
        let req=CompanyRequest{client:&self.client,jwt:&jwt,apikey:&key,origin:ORIGIN};
        let read=||req.rows_for(id,"店铺名称,SPU编码,SPU名称,SKU信息");
        // 只展示内部定义的状态和错误类别，不透传响应正文或认证信息。
        if let Some(old)=read().map_err(|code|{
            let reason=match code.as_str(){
                "FF07_GLOBAL_GET_AMBIGUOUS"=>"返回数量或商品身份不唯一",
                "FF07_GLOBAL_GET_COUNT_UNKNOWN"=>"未返回总数",
                "FF07_GLOBAL_GET_INCOMPLETE"=>"响应不完整",
                "FF07_GLOBAL_GET_INVALID_RESPONSE"=>"响应格式异常",
                s if s.starts_with("FF07_GLOBAL_GET_HTTP_")=>s.trim_start_matches("FF07_GLOBAL_GET_"),
                _=>"请求失败",
            };
            format!("公司商品查重未完成（{reason}），该商品尚未提交")
        })?.first(){
            if old["店铺名称"]!=store{return Err(format!("{id} 已在其他店铺登记"))}
            if matches_saved(&input,old){return Ok(json!({"verified":id}))}
            check_replacement(old,scope.all_groups,id)?;
        }
        let bytes=serde_json::to_vec(&input).map_err(|_|"商品无法编码")?;
        if bytes.len()>MAX_BODY{return Err("商品超过单次上传限制".into())}
        let state=t.state()?;
        if state.epoch!=epoch||state.personal.blocked||!state.session.as_ref().is_some_and(|s|s.tokens.access==jwt&&s.tokens.expires>Instant::now()){return Err("会话已变化".into())}
        // 每次显式同步最多提交一次，响应丢失时仅独立回读。
        let response=self.client.post(req.endpoint()?).bearer_auth(&jwt).header("apikey",&key)
            .header(CONTENT_TYPE,"application/json").header("Prefer","return=minimal").body(bytes).send();
        drop(state);
        if read().ok().is_some_and(|rows|rows.first().is_some_and(|v|matches_saved(&input,v))){Ok(json!({"verified":id}))}
        else{
            // 仅提供状态码，不显示服务端正文或身份凭据。
            let status=response.map(|r|format!("HTTP {}",r.status().as_u16())).unwrap_or_else(|_|"未收到响应".into());
            Err(format!("{id} 公司商品结果待核对（{status}），未自动重发"))
        }
        }
    }
}
