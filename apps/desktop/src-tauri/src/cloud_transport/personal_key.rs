//! 员工密钥留在原生凭据管理器；正式公司模式只向配置的 NAS 转交短票。
use super::*;
use serde::{Deserialize, Serialize};
use std::path::Path;
#[cfg(feature="company-employee-auth")]
pub(crate) mod company;

const EXCHANGE: &str = "/functions/v1/get-key/exchange";
const ME: &str = "/rest/v1/rpc/me";
const RECHECK: &str = "暂时无法核验员工权限，请恢复连接后重新核验";
const IDENTITY: &str = "员工身份或工作区已变化，请退出后重新授权";
const LIMIT: usize = 64 * 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PersonalCredential {
    environment: String,
    workspace: String,
    subject: String,
    personal_key: String,
}

impl Drop for PersonalCredential {
    fn drop(&mut self) {
        for byte in unsafe { self.personal_key.as_mut_vec() } {
            unsafe { std::ptr::write_volatile(byte, 0) };
        }
    }
}

impl PersonalCredential {
    fn valid(&self, environment: &str) -> bool {
        self.environment == environment
            && uuid::Uuid::parse_str(&self.subject).is_ok()
            && valid_field(&self.workspace, 128)
            && valid_field(&self.personal_key, 256)
    }
}

fn valid_field(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

#[derive(Default)]
pub(super) struct PersonalState {
    credential: Option<PersonalCredential>,
    apikey: Option<String>,
    access: Option<Value>,
    renew_at: Option<Instant>,
    // 冷却期间沿用上一次核验结果，避免把权限拒绝提示成网络故障。
    retry: Option<(Instant, Failure)>,
    blocked: bool,
    load_failed: bool,
    #[cfg(feature="company-inventory-test")]
    sample: Option<(Vec<String>, String)>,
}

impl PersonalState {
    // 只作废短票，不改动本机保留的员工授权。
    #[cfg(feature="company-nas-client")]
    pub(super) fn expire_ticket(&mut self) { self.renew_at=None; }

    pub(super) fn blocked(&self) -> bool { self.blocked }

    pub(super) fn remembered(&self) -> bool {
        self.credential.is_some() || self.load_failed
    }

    pub(super) fn protect_response(&self, value: &mut Value) -> Result<(), NasRequestError> {
        if self.blocked {
            return Err((503, "EMPLOYEE_PERMISSION_UNVERIFIED").into());
        }
        if let Some(credential) = &self.credential {
            scrub_value(value, &[&credential.personal_key]);
        }
        if let Some(apikey)=&self.apikey{
            scrub_value(value, &[apikey]);
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
enum Failure {
    Revoked,
    Expired,
    Temporary,
    CompanyTimeout,
    CompanyUnavailable,
    NasUnavailable,
    NasTimeout,
    Forbidden,
    Identity,
}

impl Failure {
    fn message(&self) -> &'static str {
        match self {
            Self::Revoked => SESSION_EXPIRED,
            Self::Identity => IDENTITY,
            Self::Forbidden => "当前员工没有这项操作权限",
            Self::CompanyTimeout => "公司员工授权服务响应超时，请恢复连接后重新核验",
            Self::CompanyUnavailable => "公司员工授权服务暂不可用，请恢复连接后重新核验",
            Self::NasUnavailable => "NAS 员工准入核验暂不可用，请恢复连接后重新核验",
            Self::NasTimeout => "等待 NAS 员工准入核验超时，请重新核验",
            Self::Temporary | Self::Expired => RECHECK,
        }
    }
}

struct Ticket {
    jwt: String,
    apikey: String,
    expires: Instant,
    renew_at: Instant,
}

impl Ticket {
    fn parse(raw: &Value, subject: &str) -> Result<Self, Failure> {
        if raw["user"]["id"] != subject {
            return Err(Failure::Identity);
        }
        if !raw["permissions"].is_object() {
            return Err(Failure::Temporary);
        }
        let jwt = raw["access_token"].as_str().filter(|s| valid_field(s, 8192) && s.split('.').count()==3)
            .ok_or(Failure::Temporary)?.to_owned();
        let apikey = raw["apikey"].as_str().filter(|s| valid_field(s, 2048))
            .ok_or(Failure::Temporary)?.to_owned();
        let relative = raw["expires_in"].as_u64().ok_or(Failure::Temporary)?;
        let until = raw["expires_at"].as_u64().ok_or(Failure::Temporary)?;
        let utc = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| Failure::Temporary)?.as_secs();
        let remaining = relative.min(until.saturating_sub(utc));
        if remaining == 0 || remaining > 24 * 60 * 60 {
            return Err(Failure::Expired);
        }
        let now = Instant::now();
        // 正式时长至多提前一分钟；短周期演练按剩余时长比例提前，避免每次请求都兑换。
        let advance = (remaining / 4).clamp(1, 60).min(remaining - 1);
        Ok(Self { jwt, apikey, expires: now + Duration::from_secs(remaining),
            renew_at: now + Duration::from_secs(remaining - advance) })
    }
}

impl CloudTransport {
    pub(crate) fn with_personal_persistence(mut self, data_dir: &Path) -> Result<Self, String> {
        let vault = SessionVault::named(data_dir, &self.environment, "EmployeeAccessKey");
        {
            let mut state = self.state()?;
            match vault.load_record::<PersonalCredential>() {
                Ok(Some(record)) if record.valid(&self.environment) => state.personal.credential = Some(record),
                Ok(None) => {},
                _ => state.personal.load_failed = true,
            }
        }
        self.personal_vault = Some(vault);
        Ok(self)
    }

    fn employee_http(&self, path: &str, personal_key: Option<&str>,
        session: Option<(&str, &str)>, body: Option<&Value>) -> Result<Value, Failure> {
        #[cfg(feature="company-employee-auth")]
        if matches!(path,EXCHANGE|ME) {
            if let Some(company)=&self.company {
                use crate::company_login_diagnostics::{network_error, record};
                let stage=if path==EXCHANGE {"exchange"} else {"permissions"};
                let mut request=match personal_key {
                    Some(key) if path==EXCHANGE=>company::exchange_request(&company.http,key,&company.employee_url(path))?,
                    None if path==ME=>company.http.post(company.employee_url(path)).timeout(Duration::from_secs(8)),
                    _=>return Err(Failure::Identity),
                };
                if let Some((jwt,key))=session {
                    request=request.bearer_auth(jwt).header("apikey",key).header("Content-Profile","api");
                }
                if let Some(body)=body {request=request.json(body);}
                // 换票和核权用同一套脱敏标记，重复的正常核权不写进文件。
                if path==EXCHANGE { record(stage,"started",None); }
                let reply=request.send().map_err(|error|{
                    network_error(stage,&error);
                    if error.is_timeout(){Failure::CompanyTimeout}else{Failure::CompanyUnavailable}
                })?;
                let status=reply.status().as_u16();
                if path==EXCHANGE || status!=200 { record(stage,"http",Some(status)); }
                let value=read_nas_json(reply,LIMIT).map_err(|_|{
                    record(stage,"invalid_response",None);
                    Failure::Temporary
                })?;
                if status==200 {return Ok(value);}
                if ["ACCESS_KEY_REVOKED","EMPLOYEE_DISABLED","INVALID_PERSONAL_KEY","无效的个人 Key。"]
                    .iter().any(|code|value["error"].as_str()==Some(*code)) {
                    record(stage,"credential_revoked_or_disabled",None);
                    return Err(Failure::Revoked);
                }
                // 明确的会话失效才允许重兑。公司通用 403 无法证明长效密钥已撤销，保留凭据供重试。
                if status==401 || path==ME && value["code"]=="42501" && value["message"]=="No verified staff session" {
                    return Err(Failure::Expired);
                }
                return Err(if status==403 {Failure::Forbidden} else {Failure::Temporary});
            }
        }
        let endpoint = reqwest::Url::parse(&self.base).map_err(|_| Failure::Temporary)?;
        if endpoint.scheme()!="https" || endpoint.host_str()!=Some("127.0.0.1") {
            return Err(Failure::Temporary);
        }
        let base = endpoint.join(path).map_err(|_| Failure::Temporary)?;
        let client = self.nas_client.as_ref().ok_or(Failure::Temporary)?;
        let deployment = self.nas_deployment.as_deref().ok_or(Failure::Temporary)?;
        let mut request = client.post(base).header("x-workbench-deployment", deployment)
            .timeout(Duration::from_secs(5));
        if let Some(key) = personal_key {
            let mut value = HeaderValue::from_str(key).map_err(|_| Failure::Identity)?;
            value.set_sensitive(true);
            // 换票没有请求体，也不把员工长效密钥当 Bearer。
            request = request.header("X-Personal-Key", value);
        }
        if let Some((jwt, apikey)) = session {
            let mut value = HeaderValue::from_str(&format!("Bearer {jwt}")).map_err(|_| Failure::Temporary)?;
            value.set_sensitive(true);
            request = request.header(AUTHORIZATION, value).header("apikey", apikey);
        }
        if path == ME {
            request = request.header("Content-Profile", "api");
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let reply = request.send().map_err(|_| Failure::Temporary)?;
        if reply.headers().get("x-workbench-deployment").and_then(|header|header.to_str().ok())!=Some(deployment) {
            return Err(Failure::Temporary);
        }
        let status = reply.status();
        let value = read_nas_json(reply, LIMIT).map_err(|_| Failure::Temporary)?;
        if status.is_success() { return Ok(value); }
        if matches!(value["error"].as_str(), Some("ACCESS_KEY_REVOKED"|"EMPLOYEE_DISABLED"|"INVALID_PERSONAL_KEY")) {
            return Err(Failure::Revoked);
        }
        if status.as_u16() == 401 {
            return Err(Failure::Expired);
        }
        if status.as_u16() == 403 { return Err(Failure::Forbidden); }
        Err(Failure::Temporary)
    }

    #[cfg(not(feature="company-inventory-test"))]
    pub(crate) fn personal_accept(&self, issued: &Value) -> Result<Value, String> {
        let epoch = self.state()?.epoch;
        let gate = self.gate()?;
        let credential = PersonalCredential {
            environment: self.environment.clone(),
            workspace: issued["workspace_id"].as_str().unwrap_or_default().into(),
            subject: issued["employee_id"].as_str().unwrap_or_default().into(),
            personal_key: issued["personal_key"].as_str().unwrap_or_default().into(),
        };
        if !credential.valid(&self.environment) {
            return Err("模拟签发结果无效".into());
        }
        {
            let mut state = self.state()?;
            if state.epoch != epoch || state.personal.remembered() || state.session.is_some() {
                return Err("请先退出当前员工账号".into());
            }
            self.personal_vault.as_ref().ok_or("员工密钥存储未配置")?.save(&credential)?;
            state.personal.credential = Some(credential);
        }
        drop(gate);
        self.personal_verify()
    }

    pub(crate) fn personal_verify(&self) -> Result<Value, String> {
        match self.verify_employee(true) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => Ok(json!({"status":"idle"})),
            Err(Failure::Revoked) => Ok(json!({"status":"expired","error":"员工密钥已撤销或账号已停用，请重新授权。"})),
            Err(Failure::Forbidden) => Err("当前账号没有工作台访问权限，请联系管理员核对项目组、职位和店铺授权。".into()),
            Err(error) => Err(error.message().into()),
        }
    }

    fn verify_employee(&self, check_remote: bool) -> Result<Option<Value>, Failure> {
        let epoch = {
            let state=self.state().map_err(|_| Failure::Temporary)?;
            let p=&state.personal;
            if !check_remote && !p.blocked && p.renew_at.is_some_and(|deadline|deadline>Instant::now())
                && state.session.as_ref().is_some_and(|s|s.tokens.expires>Instant::now()) {
                return Ok(p.access.clone());
            }
            state.epoch
        };
        let _gate = self.gate().map_err(|_| Failure::Temporary)?;
        let (credential, current) = {
            let state = self.state().map_err(|_| Failure::Temporary)?;
            if state.epoch != epoch { return Err(Failure::Temporary); }
            let p = &state.personal;
            if p.load_failed { return Err(Failure::Temporary); }
            let Some(credential) = p.credential.clone() else { return Ok(None); };
            if let Some((at, reason)) = p.retry {
                if at > Instant::now() { return Err(reason); }
            }
            let current = state.session.as_ref().zip(p.apikey.as_ref()).filter(|(session, _)| {
                session.tokens.expires > Instant::now() && p.renew_at.is_some_and(|at|at > Instant::now())
            });
            if !check_remote && !p.blocked && current.is_some() {
                return Ok(p.access.clone());
            }
            if !check_remote && p.blocked {
                // 正式端临时失败冷却后，仅在下一次业务请求重新核权，不复用受阻权限，不重放上一次写入。
                #[cfg(feature="company-nas-client")]
                let recoverable = self.formal_company_nas.is_some() && p.access.is_some()
                    && matches!(p.retry, Some((_, Failure::Temporary | Failure::CompanyTimeout | Failure::CompanyUnavailable | Failure::NasUnavailable | Failure::NasTimeout | Failure::Expired)));
                #[cfg(not(feature="company-nas-client"))]
                let recoverable = false;
                if !recoverable { return Err(Failure::Temporary); }
            }
            (credential, current.map(|(session, apikey)|(session.tokens.access.clone(), apikey.clone())))
        };
        let checked = self.exchange_and_check(&credential, current.clone());
        #[cfg(feature="company-inventory-test")]
        let (checked, sample) = match checked {
            Ok((ticket,access,member)) if self.company.is_some() => {
                let previous=self.state().map_err(|_|Failure::Temporary)?.personal.sample.clone();
                let proof=ticket.as_ref().map(|ticket|(ticket.jwt.as_str(),ticket.apikey.as_str()))
                    .or_else(||current.as_ref().map(|(jwt,key)|(jwt.as_str(),key.as_str())));
                let Some((jwt,apikey))=proof else{return Err(Failure::Temporary);};
                match self.company_sample_for(&access,previous,jwt,apikey) {
                    Ok(sample)=>(Ok((ticket,access,member)),sample),
                    Err(error)=>(Err(error),None),
                }
            }
            other=>(other,None),
        };
        let mut state = self.state().map_err(|_| Failure::Temporary)?;
        if state.epoch != epoch { return Err(Failure::Temporary); }
        // 核权期间可能发生网络等待，返回时再次核对票期，不把过期结果写回会话。
        let checked=checked.and_then(|ready|{
            let expires=ready.0.as_ref().map(|ticket|ticket.expires)
                .or_else(||state.session.as_ref().map(|session|session.tokens.expires));
            if expires.is_some_and(|at|at>Instant::now()){Ok(ready)}else{Err(Failure::Expired)}
        });
        let (ticket, access, member) = match checked {
            Ok(ready) => ready,
            Err(error) => {
                state.personal.blocked = true;
                state.personal.retry = Some((Instant::now() + Duration::from_secs(2), error));
                if matches!(error, Failure::Expired) { state.personal.renew_at = None; }
                if matches!(error, Failure::Revoked) {
                    state.epoch = state.epoch.wrapping_add(1);
                    state.session = None;
                    self.forget_saved(&mut state).map_err(|_| Failure::Temporary)?;
                }
                return Err(error);
            }
        };
        if let Some(ticket) = ticket {
            state.personal.renew_at = Some(ticket.renew_at);
            state.personal.apikey = Some(ticket.apikey);
            state.session = Some(Session { member, tokens: Tokens {
                access:ticket.jwt, refresh:String::new(), subject:credential.subject.clone(), expires:ticket.expires,
            }});
        } else if let Some(session) = state.session.as_mut() {
            session.member = member;
        }
        state.personal.access = Some(access.clone());
        #[cfg(feature="company-inventory-test")]
        {state.personal.sample=sample;}
        state.personal.retry = None;
        state.personal.blocked = false;
        Ok(Some(access))
    }

    fn exchange_and_check(&self, credential: &PersonalCredential, current: Option<(String, String)>)
        -> Result<(Option<Ticket>, Value, Value), Failure> {
        // JWT 被服务端提前判为过期时只尝试一次换票，明确撤销及停用直接走清理。
        let mut checked = None;
        if let Some((jwt, key)) = current.as_ref() {
            // 有效短票手动重核与新票共用 NAS 本人核验，不重复直连公司。旧 NAS 在内部回退。
            #[cfg(feature="company-employee-auth")]
            if self.formal_company_nas.is_some() {
                let (mut access,mut member)=self.company_login_access(None,credential,jwt,key,None)?;
                scrub_value(&mut access,&[&credential.personal_key,jwt,key]);
                scrub_value(&mut member,&[&credential.personal_key,jwt,key]);
                return Ok((None,access,member));
            }
            match self.employee_http(ME, None, Some((jwt, key)), Some(&json!({}))) {
                Ok(me) => checked = Some(me),
                Err(Failure::Expired) => {},
                Err(error) => return Err(error),
            }
        }
        let ticket = if checked.is_none() {
            let response = self.employee_http(EXCHANGE, Some(&credential.personal_key), None, None)?;
            let ticket=Ticket::parse(&response,&credential.subject).inspect_err(|_| {
                #[cfg(feature="company-employee-auth")]
                if self.company.is_some() { crate::company_login_diagnostics::record("exchange","invalid_ticket",None); }
            })?;
            Some(ticket)
        } else { None };
        let session=ticket.as_ref().map(|ticket|(ticket.jwt.as_str(),ticket.apikey.as_str()))
            .or_else(||current.as_ref().map(|(jwt,key)|(jwt.as_str(),key.as_str()))).ok_or(Failure::Temporary)?;
        // 新票已核对签发主体，正式 NAS 的本人查询同时完成公司核权及本地准入。
        #[cfg(feature="company-employee-auth")]
        if self.formal_company_nas.is_some() && ticket.is_some() {
            let (mut access,mut member)=self.company_login_access(None,credential,session.0,session.1,None)?;
            scrub_value(&mut access,&[&credential.personal_key,session.0,session.1]);
            scrub_value(&mut member,&[&credential.personal_key,session.0,session.1]);
            return Ok((ticket,access,member));
        }
        let me=match checked {
            Some(me) => me,
            None => self.employee_http(ME, None, Some(session), Some(&json!({})))?,
        };
        if me["user"]["id"] != credential.subject { return Err(Failure::Identity); }
        if !me["permissions"].is_object() { return Err(Failure::Temporary); }
        #[cfg(feature="company-employee-auth")]
        if self.company.is_some() {
            let (mut access,mut member)=self.company_workbench_access(&me,credential,session.0,session.1)?;
            scrub_value(&mut access,&[&credential.personal_key,session.0,session.1]);
            scrub_value(&mut member,&[&credential.personal_key,session.0,session.1]);
            return Ok((ticket,access,member));
        }
        // 公司权限协议本身没有 DIY 店铺映射。隔离服务的映射与 rpc/me 快照同次生成。
        let mapping=&me["workbench"];
        let mut access=mapping["access"].clone();
        let mut member=mapping["member"].clone();
        let inventory=mapping["inventoryGroups"].clone();
        if member["workspaceId"] != credential.workspace || !valid_field(member["uid"].as_str().unwrap_or_default(),256)
            || access["uid"] != member["uid"] || !access["shops"].is_object()
            || !inventory.is_object() || !access["groups"].is_array() {
            return Err(Failure::Identity);
        }
        scrub_value(&mut member,&[&credential.personal_key,session.0,session.1]);
        access["inventoryGroups"]=inventory;
        scrub_value(&mut access,&[&credential.personal_key,session.0,session.1]);
        Ok((ticket,access,member))
    }

    pub(super) fn personal_access(&self, expected: Option<(String,String)>) -> Result<(u64,String,Option<String>), NasRequestError> {
        let epoch=self.state().map_err(|_| (503,"EMPLOYEE_PERMISSION_UNVERIFIED"))?.epoch;
        #[cfg(feature="company-employee-auth")]
        let fresh=self.company.is_some()&&self.formal_company_nas.is_none();
        #[cfg(not(feature="company-employee-auth"))]
        let fresh=false;
        self.verify_employee(fresh).map_err(|error| match error {
            Failure::Revoked=> (401,"UNAUTHENTICATED"),
            Failure::Forbidden=> (403,"FORBIDDEN"),
            Failure::Identity=> (403,"MEMBER_CHANGED"),
            _=> (503,"EMPLOYEE_PERMISSION_UNVERIFIED"),
        })?;
        let state=self.state().map_err(|_| (503,"EMPLOYEE_PERMISSION_UNVERIFIED"))?;
        if state.epoch!=epoch || state.personal.blocked { return Err((503,"EMPLOYEE_PERMISSION_UNVERIFIED").into()); }
        let session=state.session.as_ref().ok_or((401,"UNAUTHENTICATED"))?;
        if expected.as_ref().is_some_and(|(workspace,uid)|session.member["workspaceId"]!=*workspace||session.member["uid"]!=*uid){
            return Err((403,"MEMBER_CHANGED").into());
        }
        Ok((state.epoch,session.tokens.access.clone(),state.personal.apikey.clone()))
    }

    pub(super) fn personal_inventory_group(&self, epoch:u64, shop:&str, requested:Option<&str>)
        -> Result<Option<String>,NasRequestError> {
        let state=self.state().map_err(|_| (503,"EMPLOYEE_PERMISSION_UNVERIFIED"))?;
        if state.epoch!=epoch || state.personal.blocked { return Err((503,"EMPLOYEE_PERMISSION_UNVERIFIED").into()); }
        let access=state.personal.access.as_ref().ok_or((401,"UNAUTHENTICATED"))?;
        if !access["shops"][shop].as_array().is_some_and(|rights| rights.iter().any(|right|right=="read")) {
            return Err((403,"FORBIDDEN").into());
        }
        let allowed=access["inventoryGroups"][shop].as_array().ok_or((403,"INVENTORY_GROUP_FORBIDDEN"))?;
        if let Some(group)=requested {
            if !allowed.iter().any(|value|value.as_str()==Some(group)) {return Err((403,"INVENTORY_GROUP_FORBIDDEN").into());}
            return Ok(Some(group.into()));
        }
        #[cfg(feature="company-inventory-test")]
        if self.company.is_some() { return Ok(None); }
        Ok(allowed.first().and_then(Value::as_str).map(str::to_owned))
    }

    pub(super) fn personal_test_command(&self, action:&str, payload:&Value) -> Result<Value,String> {
        let (epoch,jwt,apikey)=self.personal_access(None).map_err(|_| RECHECK.to_owned())?;
        let apikey=apikey.ok_or(RECHECK)?;
        let reply=self.employee_http(&format!("/api/v1/dingtalk-test/{action}"),None,Some((&jwt,&apikey)),Some(payload))
            .map_err(|error|error.message().to_owned())?;
        self.check_epoch(epoch)?;
        Ok(reply)
    }
}
