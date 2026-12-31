//! 主窗常驻配对。HTTP 线程持有写入权，页面只返回匹配建议，过期建议不能落盘。
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
type Failure = (&'static str, &'static str, String);
type Decide = Arc<dyn Fn(Value, Instant) -> Result<Value, String> + Send + Sync>;
type Reply = std::sync::mpsc::Sender<Value>;
static WAITING: Mutex<Option<(String, Reply)>> = Mutex::new(None);
// 待核对只留在当前进程，按账号与店铺隔离，不写入正式定位。
static REVIEWS: Mutex<Vec<Value>> = Mutex::new(Vec::new());
// 页签只取当前操作人本店快照。读取不轮转、不删除，旧入口继续兼容逐项查询。
pub(super) fn pending_snapshot(uid: &str, shop: &str) -> Result<Value, String> {
    let list = REVIEWS.lock().map_err(|_| "暂存不可用")?;
    Ok(Value::Array(list.iter().filter(|v| v["uid"] == uid && v["shop"] == shop).cloned().collect()))
}

// 只保留识别冲突所需的枚举和版本。旧内部键仅供本机复核，不传给网页。
fn review_conflict(raw: &Value) -> (&'static str, Value) {
    let (code, reason) = match raw["code"].as_str() {
        Some("VERSION_CONFLICT") => ("VERSION_CONFLICT", "定位版本已变化，请刷新核对"),
        Some("EXTERNAL_ID_CONFLICT") if raw["details"]["pending_review"] == true =>
            ("EXTERNAL_ID_CONFLICT", "商品曾绑定其他链接，请复核归属"),
        Some("EXTERNAL_ID_CONFLICT") => ("EXTERNAL_ID_CONFLICT", "商品编号已由本店其他链接占用"),
        Some("EXTERNAL_ID_MISMATCH") => ("EXTERNAL_ID_MISMATCH", "当前链接的商品编号已变化"),
        _ => ("DETAIL_REVIEW_CHANGED", "定位记录或商品绑定已变化，请重新核对"),
    };
    let mut safe = json!({"status":409,"code":code});
    if code == "EXTERNAL_ID_CONFLICT" {
        safe["details"] = json!({"pending_review":raw["details"]["pending_review"] == true,
            "internal_id":raw["internalId"].as_str().filter(|id| valid_internal_id(id))});
    } else if code == "VERSION_CONFLICT" {
        safe["current"] = json!({"version":raw["current"]["version"].as_str()
            .filter(|s| s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()))});
    }
    (reason, safe)
}
pub(super) fn pending(uid: &str, shop: &str) -> Result<Value, String> {
    let mut list = REVIEWS.lock().map_err(|_| "暂存不可用")?;
    let Some(i) = list
        .iter()
        .position(|v| v["uid"] == uid && v["shop"] == shop)
    else {
        return Ok(Value::Null);
    };
    let value = list.remove(i);
    list.push(value.clone());
    Ok(value)
}
pub(super) fn clear_review(uid: &str, shop: &Value, id: &Value) {
    clear_at(uid,shop,id,None);
}
pub(super) fn review_time(uid: &str, shop: &Value, id: &Value) -> Option<u64> {
    REVIEWS.lock().ok()?.iter().find(|v| v["uid"] == uid && &v["shop"] == shop &&
        &v["payload"]["productId"] == id)?["receivedAtMs"].as_u64()
}
pub(super) fn clear_at(uid: &str, shop: &Value, id: &Value, time: Option<u64>) {
    REVIEWS.lock().unwrap().retain(|v| v["uid"] != uid || &v["shop"] != shop ||
        &v["payload"]["productId"] != id || time.is_some_and(|t| v["receivedAtMs"] != t));
}
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
pub(super) struct Bridge {
    remote: Option<Arc<DetailRemote>>,
    root: PathBuf,
    port: u16,
    token: Mutex<String>,
    provider: OperatorProvider,
    decide: Decide,
    busy: Mutex<()>,
}
fn fresh() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
fn config(root: &Path) -> Result<PathBuf, String> {
    ensure_non_symlink_dir(root)?;
    let dir = root.join("detail-lab");
    ensure_non_symlink_dir(&dir)?;
    let path = dir.join("bridge-config.json");
    if let Ok(m) = std::fs::symlink_metadata(&path) {
        if !m.is_file() || is_reparse_or_symlink(&m) {
            return Err("配对文件不是普通文件".into());
        }
    }
    Ok(path)
}
pub(super) fn bind(
    root: PathBuf,
    provider: OperatorProvider,
    decide: Decide,
) -> Result<(Arc<Bridge>, TcpListener), String> {
    let path = config(&root)?;
    let prev = read_json_file_if_exists(&path)?.unwrap_or(Value::Null);
    let port = prev["port"]
        .as_u64()
        .filter(|v| (1024..=65535).contains(v))
        .unwrap_or(0) as u16;
    let token = prev["token"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .unwrap_or_else(fresh);
    let listen = |port| TcpListener::bind(("127.0.0.1", port));
    let socket = listen(port)
        .or_else(|_| listen(0))
        .map_err(|_| "本机端口不可用")?;
    let port = socket.local_addr().map_err(|_| "无本机端口")?.port();
    let next = json!({"port":port,"token":token});
    if prev != next {
        atomic_write_json(&path, &next)?;
    }
    Ok((
        Arc::new(Bridge {
            remote:None,
            root,
            port,
            token: Mutex::new(token),
            provider,
            decide,
            busy: Mutex::new(()),
        }),
        socket,
    ))
}
fn denied(msg: String) -> Failure {
    ("403 Forbidden", "DENIED", msg)
}
fn timeout() -> Failure {
    (
        "504 Gateway Timeout",
        "TIMEOUT",
        "处理超时，请核对工作台记录后再操作".into(),
    )
}
impl Bridge {
    pub(super) fn code(&self, reset: bool) -> Result<String, String> {
        let mut key = self.token.lock().map_err(|_| "配对状态异常")?;
        if reset {
            let next = fresh();
            atomic_write_json(
                &config(&self.root)?,
                &json!({"port":self.port,"token":next}),
            )?;
            *key = next;
        }
        Ok(format!("{}:{}", self.port, *key))
    }
    fn check(&self, key: &str, end: Instant) -> Result<std::sync::MutexGuard<'_, String>, Failure> {
        let guard = self.token.lock().map_err(|_| timeout())?;
        if Instant::now() >= end {
            return Err(timeout());
        }
        if *guard != key {
            return Err(denied("配对码已失效，请更换配对码".into()));
        }
        Ok(guard)
    }
    fn process(
        &self,
        method: &str,
        path: &str,
        bytes: &[u8],
        end: Instant,
    ) -> Result<Value, Failure> {
        let upgrade = || {
            (
                "426 Upgrade Required",
                "UPGRADE",
                "请升级详情图定位脚本至 v0.3.0 并重新绑定".into(),
            )
        };
        if path.starts_with("/detail/") {
            return Err(upgrade());
        }
        let get = method == "GET";
        // 查询和提交共用认证信封，但查询只读、不占用待核对队列。
        let lookup = method == "POST" && path == "/bridge/lookup";
        let query = if lookup {
            Some(
                serde_json::from_slice::<Value>(bytes)
                    .map_err(|_| denied("查询格式无效".into()))?,
            )
        } else {
            None
        };
        let key = if let Some(v) = query.as_ref() {
            v["token"]
                .as_str()
                .ok_or_else(|| denied("配对码无效".into()))?
        } else {
            path.strip_prefix(if get {
                "/bridge/handshake/"
            } else {
                "/bridge/ingest/"
            })
            .ok_or_else(|| denied("无效的配对地址".into()))?
        };
        drop(self.check(key, end)?);
        if get {
            let op = (self.provider)(None).map_err(denied)?;
            let _guard = self.check(key, end)?;
            return Ok(json!({"ok":true,"protocolVersion":BRIDGE_PROTOCOL_VERSION,
    "workbench":{"appName":WORKBENCH_APP_NAME,"appVersion":WORKBENCH_APP_VERSION,"mode":"formal-local-beta","deploymentId":op.deployment_id},
    "account":{"uid":op.uid,"displayName":op.display_name,"role":op.role,"writableShops":op.writable_shops},
    "acceptedSchemas":ACCEPTED_BRIDGE_SCHEMAS,"minScriptVersions":{"doudian.detail-map":MIN_SCRIPT_VERSION_DETAIL_MAP}}));
        }
        let data: Value = match query {
            Some(ref v) => v.clone(),
            None => serde_json::from_slice(bytes)
                .map_err(|_| ("400 Bad Request", "JSON", "无效 JSON".into()))?,
        };
        if data["protocolVersion"] != 2
            || ["confirmedAccountUid", "confirmedWorkbenchVersion"]
                .iter()
                .any(|k| data[*k].as_str().is_none_or(|v| v.trim().is_empty()))
        {
            return Err(upgrade());
        }
        let _busy = self
            .busy
            .try_lock()
            .map_err(|_| ("409 Conflict", "BUSY", "上一条仍在处理，请稍后再传".into()))?;
        let shop = ["intel", "gigabyte", "jonsbo"]
            .into_iter()
            .find(|s| data["payload"]["shop"] == shop_display_name(s))
            .ok_or_else(|| denied("无法识别目标店铺，请核对店铺全名".into()))?;
        if lookup {
            // 仅允许原始数字串，防止 JS 数值舍入后误命中其他商品。
            let payload = &data["payload"];
            let mut found = false;
            for field in ["productId", "spu"] {
                if let Some(v) = payload.get(field) {
                    let id = v.as_str().ok_or_else(|| denied("查询身份无效".into()))?;
                    if id.len() > 40 || !id.bytes().all(|c| c.is_ascii_digit()) {
                        return Err(denied("查询身份无效".into()));
                    }
                    found |= !id.is_empty();
                }
            }
            if !found {
                return Err(denied("缺少查询身份".into()));
            }
        }
        let (wrapped, _, actor) = validate_bridge_ingest(&data, "formal-local-beta", shop, &self.provider)
            .map_err(|(status, code, msg)| {
                (
                    status,
                    code,
                    if lookup {
                        "无法核验查询权限或版本".into()
                    } else {
                        msg
                    },
                )
            })?;
        drop(self.check(key, end)?);
        // 只有隔离模式才访问旧目录，正式 lookup 与 ingest 共用一次 full 快照。
        // 权限已先核验。NAS 断联时不得退回本机旧索引或绕过待核队列。
        let mut unavailable=false;
        let (records,presets,uncertain)=if let Some(remote)=&self.remote {
            nas_index(remote.as_ref(),&actor).unwrap_or_else(|_| {
                unavailable=true;
                (BTreeMap::new(),BTreeMap::new(),json!([]))
            })
        }else{
            if !lookup {
                ensure_local_store_dir(&self.root, shop, "maps").map_err(denied)?;
            }
            let mut records = BTreeMap::new();
            let mut presets = BTreeMap::new();
            // 只读检查每一层路径，查无定位时不创建店铺目录。
            for (bucket, output) in [("maps", &mut records), ("presets", &mut presets)] {
                let mut dir = self.root.clone();
                for part in ["detail-lab", shop, bucket] {
                    dir.push(part);
                    match std::fs::symlink_metadata(&dir) {
                        Ok(m) if m.is_dir() && !is_reparse_or_symlink(&m) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                        _ => return Err(denied("定位目录不可读".into())),
                    }
                }
                if !dir.ends_with(bucket) || !dir.exists() {
                    continue;
                }
                for entry in std::fs::read_dir(dir).map_err(|_| denied("定位目录不可读".into()))?
                {
                    let p = entry.map_err(|_| denied("定位文件不可读".into()))?.path();
                    if p.extension().and_then(|v| v.to_str()) != Some("json") {
                        continue;
                    }
                    if let Some(id) = p
                        .file_stem()
                        .and_then(|v| v.to_str())
                        .filter(|id| valid_internal_id(id))
                    {
                        if let Some(map) = read_json_file_if_exists(&p).map_err(denied)? {
                            output.insert(id.to_owned(), map);
                        }
                    }
                }
            }
            (records,presets,json!([]))
        };
        drop(self.check(key, end)?);
        let mut decision = if unavailable {
            if lookup { json!({"status":"ambiguous"}) }
            else { json!({"status":"pending_review","reason":"NAS 定位索引不可用，请核对归属"}) }
        } else { (self.decide)(
            json!({"lookup":lookup,"shopId":shop,"payload":wrapped["payload"],"records":records,"presets":presets,"uncertain":uncertain.as_array().cloned().unwrap_or_default()}),
            end,
        )
        .map_err(|_| timeout())? };
        drop(self.check(key, end)?);
        let op = (self.provider)(Some(shop)).map_err(|_| denied("权限已变化".into()))?;
        if op.active_shop_id != shop || !op.writable_shops.iter().any(|id| id == shop) {
            return Err(denied("权限已变化".into()));
        }
        if op.workspace_id!=actor.workspace_id || op.uid != data["confirmedAccountUid"] {
            return Err(denied("账号已变化，请重新握手".into()));
        }
        // 重置与最终 CAS 串行，防止已撤销的任务在新配对生效后写入。
        let _guard = self.check(key, end)?;
        let mut status = decision["status"].as_str().unwrap_or("").to_owned();
        if lookup {
            return match status.as_str() {
                "unique" => Ok(
                    json!({"ok":true,"status":"unique","productName":decision["productName"],"spu":decision["spu"],"configs":decision["configs"],"counts":decision["counts"],"autoSkippedConfigIds":decision["autoSkippedConfigIds"],"savedMap":decision["savedMap"],"preset":decision["preset"]}),
                ),
                "unmatched" | "ambiguous" => Ok(json!({"ok":true,"status":status})),
                _ => Err(denied("查询身份不一致".into())),
            };
        }
        if status=="saved" {
                let map = &decision["map"];
                let id = map["workbenchProductId"]
                    .as_str()
                    .ok_or_else(|| denied("缺少内部链接".into()))?;
                if map["productId"] != data["payload"]["productId"]
                    || map["shop"] != shop_display_name(shop)
                {
                    return Err(denied("定位身份不符".into()));
                }
                if let Some(remote)=&self.remote {
                    // 比较决策前读到的版本，冲突保留原始载荷，绝不取最新版本重试。
                    let expected=records.get(id).map(|v|&v["nasVersion"]);
                    let request=json!({"action":"save","shopId":shop,"workbenchProductId":id,
                        "map":map,"sourceKind":"script_bridge","expectedVersion":expected});
                    let result=nas_execute(remote.as_ref(),&op,&request);
                    match result {
                        Ok(stored)=>{
                            // 只在同一身份、同一版本的定位正文回读一致后清理待核，回读失败绝不重发写入。
                            let read = json!({"action":"read","shopId":shop,"workbenchProductId":id});
                            let fresh = nas_execute(remote.as_ref(), &op, &read)
                                .map_err(|_| denied("定位已提交，回读失败，请刷新定位检查结果".into()))?;
                            if fresh != stored || map.as_object().is_none_or(|fields| {
                                fields.iter().any(|(key, value)| {
                                    !matches!(key.as_str(), "updatedAt" | "updatedByName" | "previousSnapshot" | "version" | "nasVersion" | "backfill")
                                        && fresh.get(key) != Some(value)
                                })
                            }) {
                                return Err(denied("定位已提交，回读结果有变化，请刷新定位检查结果".into()));
                            }
                            decision["map"] = fresh;
                        },
                        Err(e)=>{
                            let conflict=detail_error(e.clone());
                            if conflict["status"]!=409{return Err(denied(e))}
                            status="pending_review".into();
                            let (reason, conflict)=review_conflict(&conflict);
                            decision["reason"]=json!(reason);
                            decision["conflict"]=conflict;
                            decision["map"]=Value::Null;
                        }
                    }
                }else{
                    store_before(&self.root,&json!({"action":"save","shopId":shop,"workbenchProductId":id,"map":map,"bridgeExpected":records.get(id)}),Some(end)).map_err(denied)?;
                }
        }
        // 时间在响应该次回传时生成，页面重开补拉也保留原时间。
        let received = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default().as_millis() as u64;
        match status.as_str() {
            "saved"=>clear_review(&op.uid,&json!(shop),&data["payload"]["productId"]),
            "pending_review" => {
                let mut list = REVIEWS.lock().map_err(|_| timeout())?;
                list.retain(|v| {
                    v["uid"] != op.uid
                        || v["shop"] != shop
                        || v["payload"]["productId"] != data["payload"]["productId"]
                });
                if list.len() >= 32 {
                    return Err(denied("待核对列表已满，请先处理".into()));
                }
                list.push(json!({"uid":op.uid,"shop":shop,"receivedAtMs":received,
                    "scriptVersion":data["scriptVersion"],"workbenchVersion":WORKBENCH_APP_VERSION,
                    "matchedProductName":decision["matchedProductName"],"configCount":decision["configCount"],
                    "payload":data["payload"],"id":decision["id"],"reason":decision["reason"],"conflict":decision["conflict"]}));
            }
            "unmatched" => {}
            _ => return Err(denied("未能读取店铺商品索引，请检查登录和连接".into())),
        }
        Ok(
            json!({"receivedAtMs":received,"scriptVersion":data["scriptVersion"],
                "productId":data["payload"]["productId"],"storage":if self.remote.is_some() {"nas"} else {"local"},
                "local":{"accountUid":op.uid,"shopId":shop,"payload":data["payload"],"id":decision["id"],"map":decision["map"]},"ok":status!="unmatched","status":status,"reason":decision["reason"],"conflict":decision["conflict"],"matchedProductName":decision["matchedProductName"],"shopName":shop_display_name(shop),"configCount":decision["configCount"],"imageCount":data["payload"]["detail"].as_array().map(Vec::len),"workbenchVersion":WORKBENCH_APP_VERSION,"accountDisplayName":op.display_name}),
        )
    }
}
pub(super) fn serve(
    socket: TcpListener,
    bridge: Arc<Bridge>,
    notify: Arc<dyn Fn(Value) + Send + Sync>,
) {
    std::thread::spawn(move || {
        for stream in socket.incoming() {
            let Ok(mut sock) = stream else { break };
            let _ = sock.set_write_timeout(Some(Duration::from_millis(500)));
            if ACTIVE.load(Ordering::SeqCst) >= 8 {
                write_http_json(
                    &mut sock,
                    "503 Busy",
                    &json!({"ok":false,"error":"接收繁忙"}),
                );
                continue;
            }
            ACTIVE.fetch_add(1, Ordering::SeqCst);
            let b = bridge.clone();
            let notify = notify.clone();
            std::thread::spawn(move || {
                let end = Instant::now() + Duration::from_secs(9);
                let parsed = read_http_request(&mut sock, end);
                if parsed.is_err() {
                    ACTIVE.fetch_sub(1, Ordering::SeqCst);
                }
                let result = parsed.and_then(|(method, path, _, body)| {
                    let (tx, rx) = mpsc::channel();
                    // NAS 请求可能耗时超过 HTTP 时限，超时后后台核验也不能提交。
                    std::thread::spawn(move || {
                        let mut res = b.process(&method, &path, &body, end);
                        if let Ok(v) = &mut res {
                            if method == "POST" && path.starts_with("/bridge/ingest/") {
                                notify(v.clone());
                                v.as_object_mut().unwrap().remove("local");
                                // 网页只需脱敏原因、时间和类型，禁止带出本机归属键或更新人。
                                if v["conflict"].is_object() {
                                    v["conflict"] = json!({"status":409,"code":v["conflict"]["code"]});
                                }
                            }
                        }
                        let _ = tx.send(res);
                        ACTIVE.fetch_sub(1, Ordering::SeqCst);
                    });
                    rx.recv_timeout(end.saturating_duration_since(Instant::now()))
                        .unwrap_or_else(|_| Err(timeout()))
                });
                match result {
                    Ok(v) => write_http_json(&mut sock, "200 OK", &v),
                    Err((status, code, msg)) => write_http_json(
                        &mut sock,
                        status,
                        &json!({"ok":false,"errorCode":code,"error":msg}),
                    ),
                }
            });
        }
    });
}
pub(crate) fn start(
    app: tauri::AppHandle,
    root: PathBuf,
    cloud: Arc<crate::cloud_native::CloudRuntime>,
) {
    let main = app.clone();
    let decide: Decide = Arc::new(move |mut v, end| {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        v["requestId"] = json!(id);
        *WAITING.lock().unwrap() = Some((id, tx));
        let result = main
            .emit_to("main", "detail-bridge-request", v)
            .map_err(|_| "主窗不可用".to_owned())
            .and_then(|_| {
                rx.recv_timeout(end.saturating_duration_since(Instant::now()))
                    .map_err(|_| "主窗未响应".into())
            });
        WAITING.lock().unwrap().take();
        result
    });
    let nas=cloud.nas_main().then(||cloud.clone());
    let result = bind(
        root,
        Arc::new(move |s| cloud.verify_nas_operator(s)),
        decide,
    );
    match result {
        Ok((mut b, socket)) => {
            if let Some(cloud)=nas {
                Arc::get_mut(&mut b).expect("桥接尚未共享").remote=Some(Arc::new(move |a,p,v|cloud.detail_request(a,p,v)));
            }
            app.manage(b.clone());
            serve(
                socket,
                b,
                Arc::new(move |v| {
                    let _ = app.emit_to("main", "detail-bridge-result", v);
                }),
            );
        }
        Err(_) => {}
    }
}
pub(super) fn reply(input: &Value) -> Result<Value, String> {
    let guard = WAITING.lock().unwrap();
    let (_, tx) = guard
        .as_ref()
        .filter(|(id, _)| input["requestId"] == *id)
        .ok_or("接收请求已过期")?;

    tx.send(input["decision"].clone()).map_err(|_| "已超时")?;
    Ok(Value::Null)
}
pub(super) fn info(app: &tauri::AppHandle, reset: bool) -> Result<Value, String> {
    let bridge = app
        .try_state::<Arc<Bridge>>()
        .ok_or("监听未启动，请检查本机配对目录")?;
    let op = (bridge.provider)(None)?;
    Ok(
        json!({"code":bridge.code(reset)?,"displayName":op.display_name,"version":WORKBENCH_APP_VERSION,"listening":true}),
    )
}

// 独立验证中只模拟账号提供器、索引和主窗消息运输。真实监听器与落盘代码不使用网络 NAS。
#[cfg(test)]
mod tests {
    use super::*;
    fn envelope() -> Value {
        json!({"protocolVersion":2,"scriptId":"doudian.detail-map","scriptName":"脚本","scriptVersion":"0.3.0",
 "confirmedAccountUid":"acceptance-operator","confirmedWorkbenchVersion":WORKBENCH_APP_VERSION,
 "minWorkbenchVersion":"0.2.90","schema":"doudian.detail-map.v1",
 "payload":{"shop":shop_display_name("intel"),"productId":"123","schema":"doudian.detail-map.v1"}})
    }
    // 模拟 NAS 写入与独立读取；防止成功响应掩盖随后读到的版本冲突。
    #[test]
    fn nas_ingest_checks_saved_record_before_success() {
        for stale in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let map = json!({"workbenchProductId":"a","shopId":"intel","productId":"123",
                "shop":shop_display_name("intel"),"detail":[{"position":1,"configId":"A"}]});
            let expected = map.clone();
            let (mut b, _) = bind(tmp.path().into(), Arc::new(|s| Ok(acceptance_operator(s))),
                Arc::new(move |v,_| {
                    assert_eq!(v["lookup"],false);
                    Ok(json!({"status":"saved","id":"a","map":expected}))
                })).unwrap();
            Arc::get_mut(&mut b).unwrap().remote = Some(Arc::new(move |_,path,body| {
                if path.ends_with("&view=full") {
                    return Ok((200,json!({"ok":true,"data":{"records":[],"presets":[]}})));
                }
                let version = if stale && body.is_none() { "2" } else { "1" };
                Ok((200,json!({"ok":true,"data":{"version":version,"body":map}})))
            }));
            let path = format!("/bridge/ingest/{}", b.token.lock().unwrap());
            let result = b.process("POST",&path,&serde_json::to_vec(&envelope()).unwrap(),
                Instant::now()+Duration::from_secs(5));
            if stale {
                assert!(result.unwrap_err().2.contains("回读"));
            } else {
                let receipt=result.unwrap();
                assert_eq!(receipt["status"],"saved");
                assert_eq!(receipt["storage"],"nas");
                assert_eq!(receipt["productId"],"123");
            }
        }
    }
    #[test]
    fn nas_conflict_keeps_payload_in_review_without_local_save(){
        let tmp=tempfile::tempdir().unwrap();
        let (mut b,_)=bind(tmp.path().into(),Arc::new(|s|Ok(acceptance_operator(s))),Arc::new(|v,_|{
            assert_eq!(v["records"]["a"]["nasVersion"],"8");
            Ok(json!({"status":"saved","id":"a","map":{"workbenchProductId":"a","shopId":"intel",
                "productId":"987654","shop":shop_display_name("intel")}}))
        })).unwrap();
        Arc::get_mut(&mut b).unwrap().remote=Some(Arc::new(|_,path,body|{
            if let Some(body)=body{
                assert_eq!(body["expected_version"],"8");
                assert_eq!(body["source_kind"],"script_bridge");
                return Ok((409,json!({"error":"VERSION_CONFLICT","details":{"current":{"version":"9"}}})))
            }
            assert!(path.ends_with("&view=full"));
            Ok((200,json!({"ok":true,"data":{"records":[{"internal_id":"a","shop_id":"intel","version":"8","body":{}}],"presets":[]}})))
        }));
        let mut data=envelope();
        data["payload"]["productId"]=json!("987654");
        let path=format!("/bridge/ingest/{}",b.token.lock().unwrap());
        let result=b.process("POST",&path,&serde_json::to_vec(&data).unwrap(),Instant::now()+Duration::from_secs(5)).unwrap();
        assert_eq!(result["status"],"pending_review");
        assert_eq!(result["conflict"]["current"]["version"],"9");
        assert!(result["receivedAtMs"].as_u64().unwrap()>0);
        let items=pending_snapshot("acceptance-operator","intel").unwrap();
        assert!(items.as_array().unwrap().iter().any(|v|v["payload"]==data["payload"]&&v["receivedAtMs"]==result["receivedAtMs"]));
        for (who,store) in [("other","intel"),("acceptance-operator","jonsbo")] {
            assert!(!pending_snapshot(who,store).unwrap().as_array().unwrap().iter().any(|v|v["payload"]==data["payload"]));
        }
        let (_,safe)=review_conflict(&json!({"code":"EXTERNAL_ID_CONFLICT","internalId":"from-old",
            "details":{"pending_review":true,"product_name":"private"},"current":{"updated_by_name":"private"}}));
        assert!(!safe.to_string().contains("private"));
        assert_eq!(safe["details"]["internal_id"],"from-old");
        assert!(REVIEWS.lock().unwrap().iter().any(|v|v["payload"]==data["payload"]));
        let key=json!("987654");
        let time=review_time("acceptance-operator",&json!("intel"),&key).unwrap();
        clear_at("acceptance-operator",&json!("intel"),&key,Some(time-1));
        assert_eq!(review_time("acceptance-operator",&json!("intel"),&key),Some(time));
        clear_at("acceptance-operator",&json!("intel"),&key,Some(time));
        assert_eq!(review_time("acceptance-operator",&json!("intel"),&key),None);
        assert!(!tmp.path().join("detail-lab/intel/maps").exists());
    }

    #[test]
    fn lookup_is_scoped_read_only() {
        let tmp = tempfile::tempdir().unwrap();
        let (b, _) = bind(
            tmp.path().into(),
            Arc::new(|_| Ok(acceptance_operator(Some("intel")))),
            Arc::new(|v, _| {
                assert_eq!(v["lookup"], true);
                Ok(json!({"status":"unmatched"}))
            }),
        )
        .unwrap();
        let mut v = envelope();
        v["token"] = json!(b.token.lock().unwrap().clone());
        let call = |v: &Value| {
            b.process(
                "POST",
                "/bridge/lookup",
                &serde_json::to_vec(v).unwrap(),
                Instant::now() + Duration::from_secs(2),
            )
        };
        assert_eq!(call(&v).unwrap()["status"], "unmatched");
        assert!(!tmp.path().join("detail-lab/intel").exists());
        for (field, val) in [
            ("confirmedAccountUid", "other"),
            ("confirmedWorkbenchVersion", "0.2.89"),
            ("token", "bad"),
        ] {
            let mut wrong = v.clone();
            wrong[field] = json!(val);
            assert!(call(&wrong).is_err());
        }
        v["payload"]["shop"] = json!(shop_display_name("gigabyte"));
        assert!(call(&v).is_err());
    }
    #[test]
    fn lookup_denies_before_index_read() {
        for (logged_in, status) in [(false, "401 Unauthorized"), (true, "403 Forbidden")] {
            let tmp = tempfile::tempdir().unwrap();
            let (b, _) = bind(
                tmp.path().into(),
                Arc::new(move |shop| {
                    if !logged_in {
                        return Err("模拟登录失效".into());
                    }
                    let mut op = acceptance_operator(shop);
                    op.writable_shops.clear();
                    Ok(op)
                }),
                Arc::new(|_, _| panic!("未授权不能查询索引")),
            )
            .unwrap();
            let mut v = envelope();
            v["token"] = json!(b.token.lock().unwrap().clone());
            let err = b
                .process(
                    "POST",
                    "/bridge/lookup",
                    &serde_json::to_vec(&v).unwrap(),
                    Instant::now() + Duration::from_secs(2),
                )
                .unwrap_err();
            assert_eq!(err.0, status);
            assert_eq!(err.2, "无法核验查询权限或版本");
        }
    }
    #[test]
    fn late_busy_changed_actor_and_reset_never_commit() {
        let tmp = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel();
        let gate = Arc::new(std::sync::Barrier::new(2));
        let release = gate.clone();
        let (b, _) = bind(
            tmp.path().into(),
            Arc::new(|s| Ok(acceptance_operator(s))),
            Arc::new(move |_, _| {
                tx.send(()).unwrap();
                release.wait();
                Ok(json!({"status":"pending_review"}))
            }),
        )
        .unwrap();
        let path = format!("/bridge/ingest/{}", b.token.lock().unwrap());
        let payload = serde_json::to_vec(&envelope()).unwrap();
        let post = || {
            b.process(
                "POST",
                &path,
                &payload,
                Instant::now() + Duration::from_secs(3),
            )
        };
        std::thread::scope(|scope| {
            let first = scope.spawn(post);
            rx.recv_timeout(Duration::from_secs(2)).unwrap();
            assert_eq!(post().unwrap_err().1, "BUSY");
            b.code(true).unwrap();
            gate.wait();
            assert_eq!(first.join().unwrap().unwrap_err().1, "DENIED");
        });
        let provider: OperatorProvider = Arc::new(|_| Err("已退出登录".into()));
        let (out, _) = bind(tmp.path().into(), provider, Arc::new(|_, _| panic!())).unwrap();
        let path = format!("/bridge/ingest/{}", out.token.lock().unwrap());
        assert_eq!(
            out.process(
                "POST",
                &path,
                &payload,
                Instant::now() + Duration::from_secs(2)
            )
            .unwrap_err()
            .1,
            "AUTH_REQUIRED"
        );
        let (late, _) = bind(
            tmp.path().into(),
            Arc::new(|s| Ok(acceptance_operator(s))),
            Arc::new(|_, _| {
                std::thread::sleep(Duration::from_millis(120));
                Ok(json!({"status":"saved"}))
            }),
        )
        .unwrap();
        assert_eq!(
            late.process(
                "POST",
                &path,
                &payload,
                Instant::now() + Duration::from_millis(60)
            )
            .unwrap_err()
            .1,
            "TIMEOUT"
        );
        assert_eq!(
            std::fs::read_dir(tmp.path().join("detail-lab/intel/maps"))
                .unwrap()
                .count(),
            0
        );
    }
    #[test]
    #[ignore = "需本机脚本和 Playwright 浏览器，显式运行隔离联动"]
    fn real_script_loopback() {
        let tmp = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel::<(Value, mpsc::Sender<Value>)>();
        let (server, socket) = bind(
            tmp.path().into(),
            Arc::new(|s| Ok(acceptance_operator(s))),
            Arc::new(move |v, end| {
                let (reply, result) = mpsc::channel();
                tx.send((v, reply)).map_err(|_| "事件已退出")?;
                result
                    .recv_timeout(end.saturating_duration_since(Instant::now()))
                    .map_err(|_| "事件超时".into())
            }),
        )
        .unwrap();
        serve(socket, server, Arc::new(|_| {}));
        let mut child = std::process::Command::new("node")
            .arg("../tests/detail-persistent.integration.mjs")
            .arg(tmp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        while let Ok((v, reply)) = rx.recv_timeout(Duration::from_secs(12)) {
            writeln!(stdin, "{v}").unwrap();
            stdin.flush().unwrap();
            let mut line = String::new();
            stdout.read_line(&mut line).unwrap();
            reply.send(serde_json::from_str(&line).unwrap()).unwrap();
            if v["lookup"] != true && v["payload"]["productId"] == "999" {
                break;
            }
        }
        drop(stdin);
        assert!(child.wait().unwrap().success());
        let dir = tmp.path().join("detail-lab/intel/maps");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        for id in ["111", "222"] {
            let map = read_json_file_if_exists(&dir.join(format!("wb-{id}.json")))
                .unwrap()
                .unwrap();
            assert_eq!(map["productId"], id);
            assert_eq!(map["start"], if id == "111" { 2 } else { 1 });
            assert_eq!(map["counts"], json!([2, 0]));
            if id == "222" {
                assert_eq!(map["skippedConfigIds"], json!(["extra"]));
                assert_eq!(map["manualBindings"][0]["mode"], "protect");
                assert_eq!(
                    map["manualBindings"][1]["configId"],
                    "22211112222333344445555"
                );
                assert_eq!(map["detail"][0]["protected"], true);
                assert_eq!(map["detail"][2]["number"], 1);
            }
        }
    }
}
