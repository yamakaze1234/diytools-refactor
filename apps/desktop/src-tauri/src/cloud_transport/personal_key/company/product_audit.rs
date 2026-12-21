//! 已记住的员工会话只用于换票和产品查询。本入口不启动工作台、回环服务或业务写入能力。
use super::*;
use std::{collections::BTreeSet, io::Write, path::Path};

const PRODUCT_PATH: &str = "/rest/v1/商品管理";
const PAGE: usize = 64;
type AuditError = (&'static str, Option<u16>);
type Page = (Vec<Value>, String, Option<String>, u16);

fn stamp() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn scope(me: &Value) -> Result<Vec<&'static str>, AuditError> {
    let p = &me["permissions"];
    let stores = exact_names(&p["store_names"]).map_err(|_| ("INVALID_STORE_SCOPE", None))?;
    if p["products"]["read"] != true {
        return Err(("PRODUCT_READ_NOT_GRANTED", None));
    }
    Ok(COMPANY_SHOPS.iter().filter_map(|(id, name)|
        stores.iter().any(|value| value == name).then_some(*id)).collect())
}

fn expected_page(range: &str, offset: usize, length: usize) -> Option<usize> {
    let (span, total) = range.split_once('/')?;
    let total: usize = total.parse().ok()?;
    if length == 0 {
        return (offset == 0 && span == "*" && total == 0).then_some(total);
    }
    let (start, end) = span.split_once('-')?;
    let end: usize = end.parse().ok()?;
    (start.parse::<usize>().ok()? == offset && offset.checked_add(length-1)? == end &&
        end < total && length <= PAGE).then_some(total)
}

fn scan(store: &str, mut fetch: impl FnMut(usize) -> Result<Page, AuditError>) -> Result<Value, AuditError> {
    let mut rows = Vec::new();
    let mut pages = Vec::new();
    let mut seen = BTreeSet::new();
    let mut duplicates = BTreeSet::new();
    let mut total = None;
    let mut company_ids = BTreeSet::new();
    loop {
        let offset = rows.len();
        let (page, range, date, status) = fetch(offset)?;
        let count = expected_page(&range, offset, page.len()).ok_or(("INCOMPLETE_CONTENT_RANGE", Some(status)))?;
        if count > 25_000 || total.is_some_and(|prior| prior != count) {
            return Err(("COUNT_CHANGED_OR_TOO_LARGE", Some(status)));
        }
        total = Some(count);
        for row in &page {
            if row["店铺名称"].as_str() != Some(store) {
                return Err(("STORE_FILTER_MISMATCH", Some(status)));
            }
            let spu = row["SPU编码"].as_str().filter(|value|
                (1..=30).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit()) &&
                value.bytes().any(|byte| byte != b'0')).ok_or(("INVALID_SPU_CODE", Some(status)))?;
            let shop_id = row["店铺ID"].as_u64().filter(|id| *id>0)
                .ok_or(("INVALID_COMPANY_STORE_ID", Some(status)))?;
            company_ids.insert(shop_id);
            if !seen.insert(spu.to_owned()) {
                duplicates.insert(spu.to_owned());
            }
        }
        if company_ids.len()>1 {
            return Err(("COMPANY_STORE_ID_CONFLICT", Some(status)));
        }
        pages.push(json!({"range":range,"rows":page.len(),"date":date,"http":status}));
        rows.extend(page);
        if rows.len()==count {
            return Ok(json!({"total":count,"pages":pages,"rows":rows,"unique":seen.len(),"duplicateSpu":duplicates}));
        }
    }
}

fn page(company: &CompanyAuth, store: &str, offset: usize, jwt: &str, apikey: &str) -> Result<Page, AuditError> {
    let mut url: reqwest::Url = ORIGIN.parse().map_err(|_|("INVALID_ENDPOINT", None))?;
    url.set_path(PRODUCT_PATH);
    url.query_pairs_mut().append_pair("店铺名称", &format!("eq.{store}"))
        .append_pair("order", "店铺名称,SPU编码")
        .append_pair("offset", &offset.to_string()).append_pair("limit", &PAGE.to_string());
    let response = company.http.get(url).bearer_auth(jwt).header("apikey",apikey)
        .header("Prefer","count=exact").header(reqwest::header::ACCEPT_ENCODING,"gzip")
        .timeout(Duration::from_secs(30)).send().map_err(|_|("PRODUCT_NETWORK_ERROR", None))?;
    let status=response.status().as_u16();
    if !matches!(status,200|206) {
        return Err(("PRODUCT_HTTP_ERROR",Some(status)));
    }
    let get = |name: &str| response.headers().get(name).and_then(|v|v.to_str().ok()).map(str::to_owned);
    let range=get("content-range").ok_or(("MISSING_CONTENT_RANGE",Some(status)))?;
    let date=get("date");
    let encoding=get("content-encoding").unwrap_or_default().to_ascii_lowercase();
    let limit=24*1024*1024;
    let bytes=read_nas_bytes(response,limit).map_err(|_|("PRODUCT_PAGE_TOO_LARGE_OR_INCOMPLETE",Some(status)))?;
    let result=decode_inventory(&bytes,&encoding,limit).map_err(|_|("INVALID_PRODUCT_RESPONSE",Some(status)))?;
    let Value::Array(rows)=result else {return Err(("INVALID_PRODUCT_RESPONSE",Some(status)));};
    Ok((rows,range,date,status))
}

fn collect(transport: &CloudTransport) -> Result<Value, AuditError> {
    let credential = transport.state().map_err(|_|("SESSION_UNAVAILABLE",None))?
        .personal.credential.clone().ok_or(("USER_LOGIN_REQUIRED",None))?;
    let (ticket,_,_) = transport.exchange_and_check(&credential,None).map_err(|failure|
        (match failure {
            Failure::Revoked|Failure::Expired => "USER_LOGIN_REQUIRED",
            Failure::Forbidden => "AUTHORIZATION_DENIED",
            _ => "EMPLOYEE_PERMISSION_UNVERIFIED",
        },None))?;
    let ticket=ticket.ok_or(("EMPLOYEE_PERMISSION_UNVERIFIED",None))?;
    let get_scope=|| {
        let me=transport.employee_http(ME,None,Some((&ticket.jwt,&ticket.apikey)),Some(&json!({})))
            .map_err(|_|("EMPLOYEE_PERMISSION_UNVERIFIED",None))?;
        if me["user"]["id"]!=credential.subject || credential.workspace!=WORKSPACE {
            return Err(("EMPLOYEE_IDENTITY_CHANGED",None));
        }
        scope(&me)
    };
    let allowed=get_scope()?;
    let company=transport.company.as_ref().ok_or(("SESSION_UNAVAILABLE",None))?;
    let mut stores=Vec::new();
    for (id,name) in COMPANY_SHOPS {
        let start=stamp();
        let get=|n| page(company,name,n,&ticket.jwt,&ticket.apikey);
        let mut entry=if !allowed.contains(&id) {
            json!({"status":"not-authorized"})
        }else{
            match scan(name,get) {
                Err((code,http))=>json!({"status":"incomplete","code":code,"http":http}),
                Ok(mut first)=>{
                    match scan(name,get) {
                        Ok(second) if first["rows"]==second["rows"]=>{
                            first["repeatPages"]=second["pages"].clone();
                            first["status"]=json!(
                                if first["total"]==0 {"empty-verified"}
                                else if first["duplicateSpu"].as_array().is_some_and(|v|!v.is_empty()) {"duplicate"}
                                else {"complete"});
                        }
                        Ok(second)=>{
                            first["status"]=json!("changed-on-recheck");
                            first["repeatPages"]=second["pages"].clone();
                        }
                        Err((code,http))=>{
                            first["status"]=json!("recheck-incomplete");
                            first["recheckError"]=json!({"code":code,"http":http});
                        }
                    }
                    first
                }
            }
        };
        entry["shop"]=json!(id);
        entry["storeName"]=json!(name);
        entry["startedAt"]=json!(start);
        entry["finishedAt"]=json!(stamp());
        stores.push(entry);
    }
    if get_scope()?!=allowed {
        return Err(("STORE_SCOPE_CHANGED_DURING_READ",None));
    }
    let mut report=json!({"status":"finished","readAuthorizedStores":allowed,"stores":stores,
        "productMethods":["GET"],"authorizationSeparate":true});
    scrub_value(&mut report,&[&credential.personal_key,&ticket.jwt,&ticket.apikey]);
    Ok(report)
}

pub(crate) fn capture_products(remembered_data: &Path, output: &Path) -> i32 {
    let mut file=match std::fs::OpenOptions::new().write(true).create_new(true).open(output) {
        Ok(file)=>file,
        Err(_)=>return 2,
    };
    let result=CloudTransport::unconfigured().and_then(|transport|transport.stable_test_auth()
        .with_company_auth()?.with_personal_persistence(remembered_data))
        .map_err(|_|("SESSION_UNAVAILABLE",None)).and_then(|transport|collect(&transport));
    let (code,data)=match result {
        Ok(report)=>(0,report),
        Err((error,http))=>(1,json!({"status":"blocked","code":error,"http":http,"time":stamp()})),
    };
    if serde_json::to_writer(&mut file,&data).is_err() || file.flush().is_err() {2} else {code}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_ranges_reject_short_or_shifted_results_and_distinguish_empty() {
        assert_eq!(expected_page("*/0",0,0),Some(0));
        assert_eq!(expected_page("0-1/3",0,2),Some(3));
        assert_eq!(expected_page("2-2/3",2,1),Some(3));
        assert_eq!(expected_page("2-2/*",2,1),None);
        assert_eq!(expected_page("2-2/3",0,1),None);
        assert_eq!(expected_page("0-2/3",0,2),None);
    }

    #[test]
    fn wrong_store_is_rejected_and_duplicate_keys_are_retained_for_audit() {
        let item=json!({"店铺名称":"DY-甲","店铺ID":71,"SPU编码":"00019"});
        assert_eq!(scan("DY-乙", |_| Ok((vec![item.clone()],"0-0/1".into(),None,200))),
            Err(("STORE_FILTER_MISMATCH",Some(200))));
        let captured=scan("DY-甲", |_| Ok((vec![item.clone(),item.clone()],"0-1/2".into(),None,200))).unwrap();
        assert_eq!(captured["duplicateSpu"],json!(["00019"]));
        assert_eq!(captured["rows"].as_array().unwrap().len(),2);
    }
}
