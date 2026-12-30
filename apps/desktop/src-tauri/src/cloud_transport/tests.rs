// 传输层隔离测试：本地模拟 HTTP 响应，覆盖成员校验、刷新并发、退出取消和原图幂等回读。
use super::*;
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, mpsc};
use std::thread;

struct Reply {
    status: u16,
    body: String,
    delay: Duration,
    extra_headers: String,
}

impl Reply {
    fn json(value: Value) -> Self {
        Self {
            status: 200,
            body: value.to_string(),
            delay: Duration::ZERO,
            extra_headers: String::new(),
        }
    }
    fn status(code: u16, value: Value) -> Self {
        Self {
            status: code,
            ..Self::json(value)
        }
    }
}

struct Wire {
    path: String,
    body: Value,
    raw: Vec<u8>,
    headers: String,
}

struct Server {
    url: String,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

// 公司认证测试复用本机回环服务，不读取本机配置和凭据。
#[cfg(feature="company-nas-client")]
pub(super) fn company_fixture(handler:impl Fn(&str,&str)->Value+Send+'static)->(String,impl Drop){
    company_status_fixture(move |path,headers|(200,handler(path,headers)))
}

// 测试真实传输层收到拒权、短票拒绝和上游故障时的行为。
#[cfg(feature="company-nas-client")]
pub(super) fn company_status_fixture(handler:impl Fn(&str,&str)->(u16,Value)+Send+'static)->(String,impl Drop){
    let server=Server::new(move |wire|{
        let (status,body)=handler(&wire.path,&wire.headers.to_ascii_lowercase());
        let mut reply=Reply::status(status,body);
        reply.extra_headers="x-workbench-deployment: test-nas\r\n".into();
        reply
    });
    (server.url.clone(),server)
}

impl Server {
    fn new(handler: impl Fn(Wire) -> Reply + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let worker = thread::spawn(move || {
            while !stopped.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if let Some(wire) = read_request(&mut stream) {
                            let reply = handler(wire);
                            thread::sleep(reply.delay);
                            let text = format!(
                                "HTTP/1.1 {} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{}\r\n{}",
                                reply.status,
                                reply.body.len(),
                                reply.extra_headers,
                                reply.body
                            );
                            let _ = stream.write_all(text.as_bytes());
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(1))
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            url,
            stop,
            worker: Some(worker),
        }
    }
    fn transport(&self) -> CloudTransport {
        // Only tests can pass this localhost URL. Production new() fixes HTTPS/env.
        CloudTransport::build(self.url.clone(), Duration::from_secs(2), MAX_RESPONSE).unwrap()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(worker) = self.worker.take() {
            worker.join().unwrap();
        }
    }
}

fn read_request(stream: &mut TcpStream) -> Option<Wire> {
    stream.set_nonblocking(false).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let mut bytes = Vec::new();
    let mut buffer = [0; 2048];
    loop {
        let count = stream.read(&mut buffer).ok()?;
        if count == 0 {
            return None;
        }
        bytes.extend_from_slice(&buffer[..count]);
        if let Some(position) = bytes.windows(4).position(|chunk| chunk == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&bytes[..position]).to_string();
            let length = headers
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .and_then(|v| v.trim().parse::<usize>().ok())
                })
                .unwrap_or(0);
            if bytes.len() >= position + 4 + length {
                return Some(Wire {
                    path: headers.lines().next()?.split_whitespace().nth(1)?.into(),
                    body: serde_json::from_slice(&bytes[position + 4..position + 4 + length])
                        .unwrap_or(Value::Null),
                    raw: bytes[position + 4..position + 4 + length].to_vec(),
                    headers,
                });
            }
        }
    }
}

fn token(access: &str) -> Value {
    json!({"token_type":"Bearer","access_token":access,"refresh_token":"test-refresh-secret","expires_in":3600,"sub":"member-1"})
}

#[test]
fn formal_nas_never_sends_account_headers_to_an_unrecognized_endpoint() {
    let account=Server::new(|wire| if wire.path=="/api/v1/auth/login"{Reply::json(token("synthetic-access"))}else{Reply::json(member())});
    let mut transport=account.transport();
    transport.login("synthetic","synthetic-password").unwrap();
    // 本地 HTTP 夹具单独注入测试客户端；正式装配只有专用 CA 的 HTTPS。
    transport = transport.with_nas_system_ca().unwrap();
    let transport=transport.with_nas_deployment("intel-production-v1".into()).unwrap();
    let hits=Arc::new(AtomicUsize::new(0));let observed=Arc::clone(&hits);
    let legacy=Server::new(move |wire|{
        observed.fetch_add(1,Ordering::SeqCst);
        assert_eq!(wire.path,"/healthz");assert!(!wire.headers.to_ascii_lowercase().contains("authorization:"));
        Reply::json(json!({"ok":true,"checks":{"process":true}}))
    });
    let guard=transport.nas_request(reqwest::Url::parse(&format!("{}/api/v1/me",legacy.url)).unwrap(),reqwest::Method::GET,None,None);
    assert_eq!(guard.unwrap_err().into_response(),(409,json!({"ok":false,"error":"NAS_DEPLOYMENT_MISMATCH"})));
    assert_eq!(hits.load(Ordering::SeqCst),1);
    let good=Server::new(|wire|{
        let mut reply=if wire.path=="/healthz"{Reply::json(json!({"ok":true,"deployment_id":"intel-production-v1"}))}else{
            assert!(wire.headers.to_ascii_lowercase().contains("x-workbench-deployment: intel-production-v1"));
            assert!(wire.headers.to_ascii_lowercase().contains("authorization: bearer synthetic-access"));
            Reply::json(json!({"ok":true,"deployment_id":"intel-production-v1"}))
        };
        reply.extra_headers="x-workbench-deployment: intel-production-v1\r\n".into();reply
    });
    assert_eq!(transport.nas_request(reqwest::Url::parse(&format!("{}/api/v1/me",good.url)).unwrap(),reqwest::Method::GET,None,None).unwrap().0,200);
    // 启动专用路径同样必须先确认部署，且只有通过后才携带账号。
    let startup = |server: &Server| {
        let (_hold, cancel) = tokio::sync::oneshot::channel();
        let url = reqwest::Url::parse(&format!("{}/api/v1/me", server.url)).unwrap();
        transport.nas_startup_get(url, None, cancel)
    };
    assert_eq!(startup(&legacy).unwrap_err().code, "NAS_DEPLOYMENT_MISMATCH");
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    assert_eq!(startup(&good).unwrap().0, 200);
}

#[test]
fn saved_sku_audit_blocks_business_writes_before_network_and_keeps_nas_auth() {
    const DEPLOYMENT: &str = "intel-production-audit-fixture";
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let fixture = Server::new(move |wire| {
        let method = wire.headers.split_whitespace().next().unwrap().to_owned();
        recorded.lock().unwrap().push((method.clone(), wire.path.clone()));
        let headers = wire.headers.to_ascii_lowercase();
        let value = match wire.path.as_str() {
            "/healthz" => json!({"ok":true,"deployment_id":DEPLOYMENT,"auth_mode":"local"}),
            "/api/v1/auth/login" => {
                assert_eq!(method, "POST");
                token("fixture-first-access")
            }
            "/api/v1/auth/refresh" => {
                assert_eq!(method, "POST");
                token("fixture-renewed-access")
            }
            "/api/v1/auth/session" => member(),
            "/api/v1/auth/logout" => json!({"ok":true}),
            _ => {
                assert_eq!(method, "GET");
                assert!(headers.contains("authorization: bearer fixture-renewed-access"));
                json!({"ok":true,"data":{"path":wire.path}})
            }
        };
        let mut reply = Reply::json(value);
        reply.extra_headers = format!("x-workbench-deployment: {DEPLOYMENT}\r
");
        reply
    });
    let base = reqwest::Url::parse(&fixture.url).unwrap();
    let mut transport = CloudTransport::unconfigured().unwrap();
    transport.nas_client = Some(Client::builder().no_proxy().build().unwrap());
    transport.startup_client = Some(reqwest::Client::builder().no_proxy().build().unwrap());
    let transport = transport.with_nas_deployment(DEPLOYMENT.into()).unwrap()
        .with_local_nas_auth(&base).unwrap().with_saved_sku_audit_read_only(true);

    assert_eq!(transport.login("fixture-member", "fixture-only").unwrap()["member"]["uid"], "member-1");
    let actor = transport.nas_actor();
    transport.state().unwrap().session.as_mut().unwrap().tokens.expires = Instant::now();

    let before = requests.lock().unwrap().len();
    for (verb, path) in [
        ("POST", "/api/v1/operations/configurations?shop_id=intel"),
        ("PUT", "/api/v1/operations/configurations/fixture?shop_id=intel"),
        ("PUT", "/api/v1/operations/configurations/fixture/design?shop_id=intel"),
        ("POST", "/api/v1/operations/workspace/configurations?shop_id=jonsbo"),
        ("POST", "/api/v1/operations/workspace/costs?shop_id=intel"),
        ("POST", "/api/v1/operations/workspace/settings?shop_id=intel"),
        ("POST", "/api/v1/operations/workspace/sales-publish?shop_id=intel"),
        ("PUT", "/api/v1/operations/catalog/sources/fixture?shop_id=gigabyte"),
        ("POST", "/api/v1/operations/catalog/assets?shop_id=gigabyte"),
        ("GET", "/api/v1/operations/workspace-index?shop_id=intel"),
        ("POST", "/api/v1/auth/refresh"),
    ] {
        // 上传复用同一传输函数；给 GET 加正文也不进入 GET 例外。
        let url = base.join(path).unwrap();
        let method = reqwest::Method::from_bytes(verb.as_bytes()).unwrap();
        let err = transport.nas_request(url, method,
            Some(("application/json".into(), b"{}".to_vec())), actor.clone()).unwrap_err();
        assert_eq!(err.into_response(), (403, json!({"ok":false,"error":"SAVED_SKU_AUDIT_READ_ONLY"})));
    }
    assert_eq!(requests.lock().unwrap().len(), before, "禁止路径连健康检查和续期都未触发");

    let (_hold, cancel) = tokio::sync::oneshot::channel();
    assert_eq!(transport.nas_startup_get(base.join("/api/v1/me").unwrap(), actor.clone(), cancel).unwrap().0, 200);
    for shop in ["intel", "gigabyte", "jonsbo"] {
        for route in ["workspace-index", "workspace-catalog", "configurations/fixture"] {
            let path = format!("/api/v1/operations/{route}?shop_id={shop}");
            let (method, url) = crate::cloud_native::nas_route(&base, "GET", &path).unwrap();
            let (status, body) = transport.nas_request(url, method, None, actor.clone()).unwrap();
            assert_eq!(status, 200);
            assert_eq!(body["data"]["path"], path);
        }
    }
    assert_eq!(transport.logout().unwrap()["nas_session_revoked"], true);
    let wire = requests.lock().unwrap();
    assert_eq!(wire.iter().filter(|(method, path)| method == "POST" && path == "/api/v1/auth/refresh").count(), 1);
    assert_eq!(wire.iter().filter(|(method, path)| method == "GET" && path.starts_with("/api/v1/operations/")).count(), 9);
    assert!(!wire.iter().any(|(method, path)| method != "GET" && path.starts_with("/api/v1/operations/")));
}

#[test]
fn legacy_nas_login_reads_complete_eight_mib_workspace_catalog() {
    const CATALOG: &str = "/api/v1/operations/workspace-catalog?shop_id=jonsbo";
    const ROWS: usize = 8192;
    let name = "x".repeat(1024) + "配件";
    let server_name = name.clone();
    // 模拟尚未升级的 NAS，仅实现既有登录协议和整份目录读取。
    let legacy = Server::new(move |wire| {
        let headers = wire.headers.to_ascii_lowercase();
        let reply = match wire.path.as_str() {
            "/healthz" => json!({"ok":true,"deployment_id":"legacy-nas-fixture","auth_mode":"local"}),
            "/api/v1/auth/login" => token("legacy-fixture-access"),
            "/api/v1/auth/session" => member(),
            CATALOG => {
                assert!(headers.contains("authorization: bearer legacy-fixture-access"));
                assert!(headers.contains("x-workbench-deployment: legacy-nas-fixture"));
                let costs: Vec<_> = (0..ROWS).map(|i| json!({"goodsId":i.to_string(),"name":server_name})).collect();
                json!({"ok":true,"data":{"shopSettings":{"jonsbo":{}},"costSource":costs,"sourceCatalog":[],"caseGallery":[]},"request_id":"old-nas"})
            }
            _ => panic!("旧 NAS 收到未知路由 {}", wire.path),
        };
        let mut reply = Reply::json(reply);
        reply.extra_headers = "x-workbench-deployment: legacy-nas-fixture\r\n".into();
        reply
    });
    let base = reqwest::Url::parse(&legacy.url).unwrap();
    let mut transport = CloudTransport::unconfigured().unwrap();
    transport.nas_client = Some(Client::builder().no_proxy().build().unwrap());
    let transport = transport.with_nas_deployment("legacy-nas-fixture".into()).unwrap()
        .with_local_nas_auth(&base).unwrap();
    let login = transport.login("fixture", "fixture-only").unwrap();
    assert_eq!(login["member"]["uid"], "member-1");
    let (method, endpoint) = crate::cloud_native::nas_route(&base, "GET", CATALOG).unwrap();
    let (status, body) = transport.nas_request(endpoint, method, None, transport.nas_actor()).unwrap();
    assert_eq!(status, 200);
    assert_eq!(body["ok"], true);
    assert_eq!(body["request_id"], "old-nas");
    let costs = body["data"]["costSource"].as_array().unwrap();
    assert_eq!(costs.len(), ROWS);
    for (i, row) in costs.iter().enumerate() {
        assert_eq!(row["goodsId"], i.to_string());
        assert_eq!(row["name"], name);
    }
}

#[test]
fn nas_chunked_response_stops_at_sixty_four_mib_without_waiting_for_end() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = reqwest::Url::parse(&format!(
        "http://{}/api/v1/operations/workspace-catalog?shop_id=jonsbo",
        listener.local_addr().unwrap(),
    )).unwrap();
    let (release, hold_open) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        assert!(read_request(&mut stream).is_some());
        stream.set_write_timeout(Some(Duration::from_secs(5))).unwrap();
        stream.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n").unwrap();
        let chunk = vec![b' '; 1024 * 1024];
        for _ in 0..64 {
            write!(stream, "{:x}\r\n", chunk.len()).unwrap();
            stream.write_all(&chunk).unwrap();
            stream.write_all(b"\r\n").unwrap();
        }
        // 超限一字节后故意不发送结束块，客户端须在服务端结束正文前返回。
        stream.write_all(b"1\r\n \r\n").unwrap();
        hold_open.recv_timeout(Duration::from_secs(8)).is_ok()
    });
    let account = Server::new(|wire| if wire.path == "/api/v1/auth/login" {
        Reply::json(token("fixture-access"))
    } else {
        Reply::json(member())
    });
    let mut transport = account.transport();
    transport.client = Client::builder().no_proxy().build().unwrap();
    transport.login("fixture", "fixture-only").unwrap();
    let result = transport.nas_request(endpoint, reqwest::Method::GET, None, None);
    let _ = release.send(());
    assert!(server.join().unwrap(), "客户端应在分块响应仍未结束时返回");
    assert_eq!(result.unwrap_err().into_response(), (503, json!({
        "ok":false,"error":"RESPONSE_TOO_LARGE","details":{"limitBytes":67108864}
    })));
}

#[test]
fn reports_the_stalled_auth_stage_without_replaying_requests_or_exposing_credentials() {
    // 分别延迟认证链的三段，确认只暴露固定阶段提示，且不重复发送账号或续期请求。
    for (blocked, stage) in [
        ("/api/v1/auth/login", "云端账号认证"),
        ("/api/v1/auth/refresh", "云端登录续期"),
        ("/fixture/business", "云端成员权限核验"),
    ] {
        let requests=Arc::new(Mutex::new(Vec::new()));
        let observed=Arc::clone(&requests);
        let server=Server::new(move |wire|{
            observed.lock().unwrap().push(wire.path.clone());
            let stalled=wire.path==blocked;
            let mut reply=if matches!(wire.path.as_str(), "/api/v1/auth/login"|"/api/v1/auth/refresh") {
                Reply::json(token("test-access-secret"))
            } else { Reply::json(member()) };
            if stalled { reply.delay=Duration::from_millis(450); }
            reply
        });
        let mut transport=CloudTransport::build(server.url.clone(),Duration::from_millis(300),MAX_RESPONSE).unwrap();
        // 测试专用回环服务器独立于所在电脑的代理配置。
        transport.client=Client::builder().no_proxy().timeout(Duration::from_millis(300)).build().unwrap();
        let error=if blocked=="/api/v1/auth/refresh" {
            transport.login("test-account","test-password-secret").unwrap();
            transport.state().unwrap().session.as_mut().unwrap().tokens.expires=Instant::now();
            transport.call(pull()).unwrap_err()
        } else { transport.login("test-account","test-password-secret").unwrap_err() };
        assert!(error.starts_with(stage) && error.contains("超时"),"{error}");
        assert!(!error.contains("secret")&&!error.contains(&server.url));
        drop(server);
        assert_eq!(requests.lock().unwrap().iter().filter(|path|path.as_str()==blocked).count(),1);
    }
    // 服务已明确拒绝账号时仍显示原认证错误，且不会继续核验成员。
    let server=Server::new(|wire|{
        assert_eq!(wire.path,"/api/v1/auth/login");
        Reply::status(401,json!({"error":"invalid_grant"}))
    });
    let mut transport=server.transport();
    transport.client=Client::builder().no_proxy().timeout(Duration::from_secs(2)).build().unwrap();
    assert_eq!(transport.login("test-account","test-password-secret").unwrap_err(),"用户名或密码错误，或登录方式不可用");
}

// 三个用例都操作当前 Windows 用户的系统凭据库。隔离用例间读写，
// 仍保留每个用例自身的并发续期、退出和撤权验证。
#[cfg(windows)]
static VAULT_TEST: Mutex<()> = Mutex::new(());

#[cfg(windows)]
struct VaultCleanup(session_vault::SessionVault);
#[cfg(windows)]
impl Drop for VaultCleanup { fn drop(&mut self) { let _ = self.0.clear(); } }

#[cfg(windows)]
#[test]
fn remembered_session_rotates_across_restarts_and_logout_clears_system_credential() {
    let _guard = VAULT_TEST.lock().unwrap_or_else(|e| e.into_inner());
    let rotations = Arc::new(AtomicUsize::new(0));
    let count = rotations.clone();
    let devices = Arc::new(Mutex::new(Vec::new()));
    let captured = devices.clone();
    let server = Server::new(move |wire| {
        captured.lock().unwrap().push(wire.headers.clone());
        if wire.path == "/api/v1/auth/login" { return Reply::json(token("access-one")); }
        if wire.path == "/api/v1/auth/refresh" {
            let i = count.fetch_add(1, Ordering::SeqCst);
            assert_eq!(wire.body["refresh_token"], if i == 0 { "test-refresh-secret".to_owned() } else { format!("rotated-{i}") });
            let mut result = token("access-next"); result["refresh_token"] = format!("rotated-{}", i+1).into();
            return Reply::json(result);
        }
        Reply::json(if wire.body["action"] == "session.get" { member() } else { json!({"ok":true}) })
    });
    let scope = std::path::PathBuf::from(format!("synthetic-session-{}", uuid::Uuid::new_v4()));
    let _cleanup = VaultCleanup(SessionVault::new(&scope, &server.url));
    let first = server.transport().with_persistence(&scope).unwrap();
    first.login_with_remember("synthetic-account", "password-not-saved", true).unwrap();
    let saved = first.vault.as_ref().unwrap().load().unwrap().unwrap();
    let serialized = serde_json::to_string(&saved).unwrap();
    assert!(!serialized.contains("password-not-saved") && !serialized.contains("access-one") && !serialized.contains("synthetic-account"));
    let device = saved.device_id.clone(); drop(first);
    for cycle in 0..2 {
        let restored = server.transport().with_persistence(&scope).unwrap();
        assert_eq!(restored.status().unwrap()["authenticated"], false);
        assert_eq!(restored.status().unwrap()["remembered"], true);
        assert_eq!(restored.device_id, device);
        let status = restored.resume().unwrap(); assert_eq!(status["authenticated"], true);
        assert!(!status.to_string().contains("rotated"));
        if cycle == 0 {
            restored.state().unwrap().session.as_mut().unwrap().tokens.expires = Instant::now();
            restored.call(pull()).unwrap();
            assert_eq!(restored.vault.as_ref().unwrap().load().unwrap().unwrap().refresh,"rotated-2");
        }
    }
    assert_eq!(rotations.load(Ordering::SeqCst), 3);
    assert!(devices.lock().unwrap().iter().all(|h| h.contains(&device)));
    let other = server.transport().with_persistence(&scope.with_extension("other")).unwrap();
    assert_eq!(other.status().unwrap()["remembered"], false);
    let unchecked = server.transport().with_persistence(&scope).unwrap();
    unchecked.login_with_remember("synthetic-account", "password-not-saved", false).unwrap();
    assert!(unchecked.vault.as_ref().unwrap().load().unwrap().is_none());
    unchecked.login_with_remember("synthetic-account", "password-not-saved", true).unwrap();
    unchecked.logout().unwrap();assert!(unchecked.vault.as_ref().unwrap().load().unwrap().is_none());
    assert_eq!(server.transport().with_persistence(&scope).unwrap().status().unwrap()["remembered"], false);
}

#[cfg(windows)]
#[test]
fn remembered_session_keeps_offline_retry_but_clears_revoked_or_changed_identity() {
    let _guard = VAULT_TEST.lock().unwrap_or_else(|e| e.into_inner());
    for failure in ["offline", "revoked", "member-offline", "workspace"] {
        let mode = failure.to_owned();
        let server = Server::new(move |wire| {
            if wire.path == "/api/v1/auth/login" { return Reply::json(token("synthetic-access")); }
            if wire.path == "/api/v1/auth/refresh" {
                if mode == "offline" { return Reply::status(503,json!({})); }
                if mode == "revoked" { return Reply::status(401,json!({})); }
                let mut next = token("restored-access"); next["refresh_token"] = "rotated-synthetic".into();return Reply::json(next);
            }
            if wire.headers.contains("restored-access") {
                if mode == "member-offline" { return Reply::status(503,json!({})); }
                if mode == "workspace" { let mut changed=member();changed["workspaceId"]="other-workspace".into();return Reply::json(changed); }
            }
            Reply::json(member())
        });
        let scope = std::path::PathBuf::from(format!("synthetic-session-{}",uuid::Uuid::new_v4()));
        let _cleanup=VaultCleanup(SessionVault::new(&scope,&server.url));
        server.transport().with_persistence(&scope).unwrap().login_with_remember("synthetic","synthetic-password",true).unwrap();
        let restored=server.transport().with_persistence(&scope).unwrap();assert!(restored.resume().is_err(), "场景 {failure} 未拒绝恢复");
        assert_eq!(restored.status().unwrap()["authenticated"],false);
        let saved=restored.vault.as_ref().unwrap().load().unwrap();
        assert_eq!(saved.is_some(),failure=="offline"||failure=="member-offline");
        if failure=="member-offline" { assert_eq!(saved.unwrap().refresh,"rotated-synthetic"); }
    }
}

#[cfg(windows)]
#[test]
fn logout_during_remembered_restore_never_recreates_credential() {
    let _guard = VAULT_TEST.lock().unwrap_or_else(|e| e.into_inner());
    let (entered,started)=mpsc::channel();
    let (release,wait)=mpsc::channel();let wait=Mutex::new(wait);
    let server=Server::new(move |wire| {
        if wire.path=="/api/v1/auth/refresh" { entered.send(()).unwrap();wait.lock().unwrap().recv().unwrap();return Reply::json(token("late-access")); }
        Reply::json(if wire.path=="/api/v1/auth/login" { token("initial-access") } else { member() })
    });
    let scope=std::path::PathBuf::from(format!("synthetic-session-{}",uuid::Uuid::new_v4()));
    let _cleanup=VaultCleanup(SessionVault::new(&scope,&server.url));
    server.transport().with_persistence(&scope).unwrap().login_with_remember("synthetic","synthetic-password",true).unwrap();
    let transport=Arc::new(server.transport().with_persistence(&scope).unwrap());let pending=transport.clone();
    let worker=thread::spawn(move ||pending.resume());started.recv_timeout(Duration::from_secs(2)).unwrap();
    transport.logout().unwrap();let cleared=transport.vault.as_ref().unwrap().load().unwrap().is_none();
    release.send(()).unwrap();let restored=worker.join().unwrap();assert!(cleared);assert!(restored.is_err());
    assert!(transport.vault.as_ref().unwrap().load().unwrap().is_none());
    assert_eq!(transport.status().unwrap()["authenticated"],false);
}
fn member() -> Value {
    json!({"ok":true,"uid":"member-1","workspaceId":"workspace-1","memberId":"m1","name":"成员","protocolVersion":2,"ready":true})
}
fn pull() -> Value {
    json!({"protocolVersion":2,"action":"sync.pull","requestId":"fixed-request","payload":{"cursor":0,"limit":100}})
}

#[test]
fn login_native_only_and_history_rpc_contract() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let server = Server::new(move |wire| {
        let response = if wire.path == "/api/v1/auth/login" {
            assert_eq!(wire.body["username"], "test-user");
            token("test-access-secret")
        } else if wire.body["action"] == "session.get" {
            member()
        } else {
            json!({"ok":true,"records":[],"accessToken":"test-access-secret","message":"test-access-secret/test-refresh-secret"})
        };
        captured.lock().unwrap().push(wire);
        Reply::json(response)
    });
    let transport = server.transport();
    assert!(
        !transport.resume().unwrap()["authenticated"]
            .as_bool()
            .unwrap()
    );
    let login = transport
        .login("test-user", "test-password-secret")
        .unwrap();
    assert_eq!(login["member"]["memberId"], "m1");
    assert_eq!(transport.status().unwrap()["authenticated"], true);
    assert!(!login.to_string().contains("secret"));
    let result = transport
        .call(json!({"action":"records.commits","requestId":"history-id","payload":{"before":123}}))
        .unwrap();
    assert!(result.get("accessToken").is_none());
    assert!(!result.to_string().contains("secret"));
    let captured = requests.lock().unwrap();
    let history = captured.last().unwrap();
    assert_eq!(history.path, "/fixture/history");
    assert_eq!(history.body["request"]["requestId"], "history-id");
    assert!(history.body.get("accessToken").is_none());
    assert!(
        history
            .headers
            .to_ascii_lowercase()
            .contains("authorization: bearer test-access-secret")
    );
    drop(captured);
    assert_eq!(transport.logout().unwrap()["authenticated"], false);
    assert!(transport.call(pull()).is_err());
}

#[test]
fn member_failure_does_not_establish_session() {
    let server = Server::new(|wire| {
        Reply::json(if wire.path == "/api/v1/auth/login" {
            token("test-access-secret")
        } else {
            json!({"ok":false,"code":"NOT_MEMBER","message":"test-password-secret"})
        })
    });
    let transport = server.transport();
    let error = transport
        .login("test-user", "test-password-secret")
        .unwrap_err();
    assert!(!error.contains("secret"));
    assert_eq!(transport.resume().unwrap()["authenticated"], false);
}

#[test]
fn reject_anonymous_scope_claims_and_wrong_member_subject() {
    let mut anonymous = token("opaque");
    anonymous["scope"] = json!("profile anonymous");
    assert!(parse_tokens(&anonymous).is_err());
    use base64::Engine;
    let claim =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"is_anonymous":true}"#);
    anonymous["scope"] = json!("profile");
    anonymous["access_token"] = json!(format!("header.{claim}.signature"));
    assert!(parse_tokens(&anonymous).is_err());
    assert!(parse_member(&member(), "other-member").is_err());
    let mut anonymous_member = member();
    anonymous_member["isAnonymous"] = json!(true);
    assert!(parse_member(&anonymous_member, "member-1").is_err());
}

#[test]
fn reject_invalid_action_protocol_and_renderer_url() {
    // 旧成本读取协议不再允许从页面发起。
    assert!(validate_request(json!({"action":"costs.page"})).is_err());
    assert!(validate_request(json!({"action":"assets.prepare"})).is_err());
    assert!(validate_request(json!({"action":"admin.delete"})).is_err());
    for protocol in [json!(1), json!("2"), json!(null)] {
        assert!(
            validate_request(json!({"action":"session.get","protocolVersion":protocol})).is_err()
        );
    }
    assert!(validate_request(json!({"action":"session.get","url":"http://evil"})).is_err());
    assert!(validate_request(json!({"action":"session.get","accessToken":"secret"})).is_err());
    assert!(validate_request(json!({"action":"session.get","payload":[]})).is_err());
}

#[test]
fn fresh_access_and_obsolete_epochs_do_not_wait_for_refresh_gate() {
    let server = Server::new(|wire| match wire.path.as_str() {
        "/api/v1/auth/login" => Reply::json(token("fresh-access")),
        _ => Reply::json(member()),
    });
    let transport = Arc::new(server.transport());
    transport.login("test-user", "test-password").unwrap();
    let epoch = transport.state().unwrap().epoch;
    let gate = transport.gate().unwrap();
    let worker = transport.clone();
    let (tx, rx) = mpsc::channel();
    let thread = thread::spawn(move || {
        // 即使续期门被占用，新令牌也可复用，旧代次则须立即拒绝。
        let fresh = worker.ensure_fresh(epoch, "fresh-access", false);
        let rotated = worker.ensure_fresh(epoch, "previous-access", true);
        let stale = worker.ensure_fresh(epoch.wrapping_sub(1), "fresh-access", false);
        tx.send((fresh, rotated, stale)).unwrap();
    });
    let received = rx.recv_timeout(Duration::from_secs(2));
    drop(gate);
    thread.join().unwrap();
    let (fresh, rotated, stale) = received.unwrap();
    assert_eq!(fresh.unwrap(), "fresh-access");
    assert_eq!(rotated.unwrap(), "fresh-access");
    assert!(stale.unwrap_err().contains("已取消"));
}

#[test]
fn near_expiry_refresh_is_single_flight() {
    let refreshes = Arc::new(AtomicUsize::new(0));
    let count = refreshes.clone();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("initial-access-secret"))
        } else if wire.path == "/api/v1/auth/refresh" {
            assert_eq!(wire.body["grant_type"], "refresh_token");
            assert_eq!(wire.body["refresh_token"], "test-refresh-secret");
            count.fetch_add(1, Ordering::SeqCst);
            Reply::json(token("renewed-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else {
            Reply::json(json!({"ok":true}))
        }
    });
    let transport = Arc::new(server.transport());
    transport.login("test-user", "test-password").unwrap();
    transport
        .state()
        .unwrap()
        .session
        .as_mut()
        .unwrap()
        .tokens
        .expires = Instant::now();
    let barrier = Arc::new(Barrier::new(8));
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let transport = transport.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                transport.call(pull()).unwrap();
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
}

#[test]
fn unauthorized_refresh_preserves_entire_mutation_envelope() {
    let submissions = Arc::new(Mutex::new(Vec::new()));
    let captured = submissions.clone();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("initial-access-secret"))
        } else if wire.path == "/api/v1/auth/refresh" {
            Reply::json(token("renewed-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else {
            let mut requests = captured.lock().unwrap();
            let mut envelope = wire.body;
            envelope.as_object_mut().unwrap().remove("accessToken");
            requests.push(envelope);
            if requests.len() == 1 {
                Reply::status(401, json!({"message":"secret"}))
            } else {
                Reply::json(json!({"ok":true,"results":[]}))
            }
        }
    });
    let transport = server.transport();
    transport.login("test-user", "test-password").unwrap();
    let request = json!({"protocolVersion":2,"action":"sync.pushBatch","requestId":"same-batch-id","payload":{"requests":[{"protocolVersion":2,"action":"sync.push","requestId":"same-item-id","payload":{"mutationId":"immutable-mutation","deviceId":"device1","after":{"name":"unchanged"}}}]}});
    transport.call(request.clone()).unwrap();
    let requests = submissions.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0], request);
    assert_eq!(requests[1], request);
}

#[test]
fn unsafe_mutation_is_not_automatically_replayed() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = attempts.clone();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("initial-access-secret"))
        } else if wire.path == "/api/v1/auth/refresh" {
            Reply::json(token("renewed-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else {
            count.fetch_add(1, Ordering::SeqCst);
            Reply::status(401, json!({}))
        }
    });
    let transport = server.transport();
    transport.login("user", "password").unwrap();
    assert!(
        transport
            .call(json!({"action":"sync.push","payload":{"after":{}}}))
            .unwrap_err()
            .contains("未自动重发")
    );
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

#[test]
fn logout_cancels_late_login_without_waiting_for_network() {
    let (sender, receiver) = mpsc::channel();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            sender.send(()).unwrap();
            Reply {
                delay: Duration::from_millis(120),
                ..Reply::json(token("test-access-secret"))
            }
        } else {
            Reply::json(member())
        }
    });
    let transport = Arc::new(server.transport());
    let other = transport.clone();
    let login = thread::spawn(move || other.login("test-user", "test-password"));
    receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    let start = Instant::now();
    transport.logout().unwrap();
    assert!(start.elapsed() < Duration::from_millis(80));
    assert!(login.join().unwrap().is_err());
    assert_eq!(transport.resume().unwrap()["authenticated"], false);
}

#[test]
fn logout_cancels_late_business_response() {
    let (sender, receiver) = mpsc::channel();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("test-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else {
            sender.send(()).unwrap();
            Reply {
                delay: Duration::from_millis(120),
                ..Reply::json(json!({"ok":true}))
            }
        }
    });
    let transport = Arc::new(server.transport());
    transport.login("test-user", "test-password").unwrap();
    let other = transport.clone();
    let call = thread::spawn(move || other.call(pull()));
    receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    transport.logout().unwrap();
    assert!(call.join().unwrap().is_err());
}

#[test]
fn failed_refresh_invalidates_native_session() {
    let server = Server::new(|wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("test-access-secret"))
        } else if wire.path == "/api/v1/auth/refresh" {
            Reply::status(
                400,
                json!({"error":"invalid_grant","error_description":"test-refresh-secret"}),
            )
        } else {
            Reply::json(member())
        }
    });
    let transport = server.transport();
    transport.login("test-user", "test-password").unwrap();
    transport
        .state()
        .unwrap()
        .session
        .as_mut()
        .unwrap()
        .tokens
        .expires = Instant::now();
    let error = transport.call(pull()).unwrap_err();
    assert!(!error.contains("secret"));
    assert_eq!(transport.resume().unwrap()["authenticated"], false);
}

#[test]
fn timeout_oversize_invalid_json_and_redirect_errors_are_sanitized() {
    for mode in ["timeout", "oversize", "invalid", "redirect", "server-error"] {
        let server = Server::new(move |_| match mode {
            "timeout" => Reply {
                delay: Duration::from_millis(100),
                ..Reply::json(token("test-access-secret"))
            },
            "oversize" => Reply::json(json!({"error":"test-password-secret".repeat(100)})),
            "invalid" => Reply {
                body: "test-password-secret invalid json".into(),
                ..Reply::json(json!({}))
            },
            "redirect" => Reply {
                extra_headers: "Location: http://127.0.0.1:1/leak\r\n".into(),
                ..Reply::status(302, json!({"error":"test-password-secret"}))
            },
            _ => Reply::status(500, json!({"error":"test-password-secret"})),
        });
        let transport =
            CloudTransport::build(server.url.clone(), Duration::from_millis(35), 1000).unwrap();
        let error = transport
            .login("test-user", "test-password-secret")
            .unwrap_err();
        assert!(!error.contains("secret"));
        assert!(!error.contains("127.0.0.1"));
        assert_eq!(transport.resume().unwrap()["authenticated"], false);
    }
}

#[test]
fn private_asset_targets_hash_mime_and_not_found() {
    use sha2::Digest;
    let bytes = b"test-image-bytes";
    let name = format!("{:x}.png", sha2::Sha256::digest(bytes));
    let captured = Arc::new(Mutex::new(Vec::new()));
    let requests = captured.clone();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("test-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else {
            assert!(
                wire.path
                    .starts_with("/fixture/assets/workspace-1/")
            );
            let post = wire.headers.starts_with("POST ");
            if post {
                assert!(
                    wire.headers
                        .to_ascii_lowercase()
                        .contains("x-upsert: false")
                );
                assert!(
                    wire.headers
                        .to_ascii_lowercase()
                        .contains("content-type: image/png")
                );
                assert_eq!(wire.raw, bytes);
            }
            requests.lock().unwrap().push(wire.path);
            if post {
                Reply::json(json!({"ok":true}))
            } else {
                Reply {
                    body: String::from_utf8_lossy(bytes).into(),
                    ..Reply::json(json!({}))
                }
            }
        }
    });
    let transport = server.transport();
    transport.login("test-user", "test-password").unwrap();
    assert_eq!(
        transport.current_member().unwrap().unwrap()["uid"],
        "member-1"
    );
    assert!(
        transport
            .storage_upload(&name, bytes, "image/jpeg")
            .is_err()
    );
    assert!(
        transport
            .storage_upload(&name, b"different", "image/png")
            .is_err()
    );
    assert!(transport.storage_get("../../evil.png").is_err());
    transport.storage_upload(&name, bytes, "image/png").unwrap();
    assert_eq!(transport.storage_get(&name).unwrap(), bytes);
    assert_eq!(captured.lock().unwrap().len(), 2);

    let missing = Server::new(|wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("test-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else {
            Reply::status(404, json!({"message":"test-access-secret"}))
        }
    });
    let transport = missing.transport();
    transport.login("test-user", "test-password").unwrap();
    assert!(
        transport
            .storage_get(&name)
            .unwrap_err()
            .starts_with("STORAGE_NOT_FOUND:")
    );
}

#[test]
fn conflicted_immutable_upload_is_confirmed_by_readback() {
    use sha2::Digest;
    let bytes = b"existing-image";
    let name = format!("{:x}.jpg", sha2::Sha256::digest(bytes));
    let posts = Arc::new(AtomicUsize::new(0));
    let count = posts.clone();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("test-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else if wire.headers.starts_with("POST ") {
            count.fetch_add(1, Ordering::SeqCst);
            Reply::status(409, json!({"message":"test-access-secret"}))
        } else {
            Reply {
                body: String::from_utf8_lossy(bytes).into(),
                ..Reply::json(json!({}))
            }
        }
    });
    let transport = server.transport();
    transport.login("test-user", "test-password").unwrap();
    assert_eq!(
        transport
            .storage_upload(&name, bytes, "image/jpeg")
            .unwrap()["ok"],
        true
    );
    assert_eq!(posts.load(Ordering::SeqCst), 1);
}

#[test]
fn logout_cancels_refresh_and_preserves_logged_out_state() {
    let (sender, receiver) = mpsc::channel();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("initial-access-secret"))
        } else if wire.path == "/api/v1/auth/refresh" {
            sender.send(()).unwrap();
            Reply {
                delay: Duration::from_millis(120),
                ..Reply::json(token("renewed-access-secret"))
            }
        } else {
            Reply::json(member())
        }
    });
    let transport = Arc::new(server.transport());
    transport.login("test-user", "test-password").unwrap();
    transport
        .state()
        .unwrap()
        .session
        .as_mut()
        .unwrap()
        .tokens
        .expires = Instant::now();
    let other = transport.clone();
    let call = thread::spawn(move || other.call(pull()));
    receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    transport.logout().unwrap();
    assert!(call.join().unwrap().is_err());
    assert!(transport.current_member().unwrap().is_none());
}

#[test]
fn revoked_membership_resume_clears_session() {
    let sessions = Arc::new(AtomicUsize::new(0));
    let count = sessions.clone();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("test-access-secret"))
        } else if count.fetch_add(1, Ordering::SeqCst) == 0 {
            Reply::json(member())
        } else {
            Reply::json(json!({"ok":false,"code":"NOT_MEMBER"}))
        }
    });
    let transport = server.transport();
    transport.login("test-user", "test-password").unwrap();
    assert!(transport.resume().is_err());
    assert!(transport.current_member().unwrap().is_none());
}

#[test]
fn uncertain_business_timeout_has_no_automatic_retry() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = attempts.clone();
    let server = Server::new(move |wire| {
        if wire.path == "/api/v1/auth/login" {
            Reply::json(token("test-access-secret"))
        } else if wire.body["action"] == "session.get" {
            Reply::json(member())
        } else {
            count.fetch_add(1, Ordering::SeqCst);
            Reply {
                delay: Duration::from_millis(100),
                ..Reply::json(json!({"ok":true}))
            }
        }
    });
    let transport =
        CloudTransport::build(server.url.clone(), Duration::from_millis(35), MAX_RESPONSE).unwrap();
    transport.login("test-user", "test-password").unwrap();
    assert!(
        transport
            .call(
                json!({"action":"sync.push","payload":{"mutationId":"fixed-mutation","after":{}}})
            )
            .is_err()
    );
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert!(transport.current_member().unwrap().is_some());
}

#[test]
fn private_asset_unauthorized_refreshes_only_once() {
    use sha2::Digest;
    let bytes = b"test-image";
    let name = format!("{:x}.png", sha2::Sha256::digest(bytes));
    for upload in [false, true] {
        let refreshes = Arc::new(AtomicUsize::new(0));
        let count = refreshes.clone();
        let server = Server::new(move |wire| {
            if wire.path == "/api/v1/auth/login" {
                Reply::json(token("initial-access-secret"))
            } else if wire.path == "/api/v1/auth/refresh" {
                count.fetch_add(1, Ordering::SeqCst);
                Reply::json(token("renewed-access-secret"))
            } else if wire.body["action"] == "session.get" {
                Reply::json(member())
            } else {
                Reply::status(401, json!({"message":"test-access-secret"}))
            }
        });
        let transport = server.transport();
        transport.login("test-user", "test-password").unwrap();
        if upload {
            assert!(transport.storage_upload(&name, bytes, "image/png").is_err());
        } else {
            assert!(transport.storage_get(&name).is_err());
        }
        assert_eq!(refreshes.load(Ordering::SeqCst), 1);
        assert!(transport.current_member().unwrap().is_none());
    }
}

// 本机未配置云服务时，状态可读但认证与请求必须在联网前被拒绝。
#[test]
fn missing_configuration_is_local_only() {
    let transport = CloudTransport::unconfigured().unwrap();
    assert_eq!(transport.status().unwrap()["configured"], false);
    assert_eq!(transport.resume().unwrap()["configured"], false);
    assert_eq!(
        transport.login("tester", "placeholder").unwrap_err(),
        CLOUD_NOT_CONFIGURED
    );
    assert_eq!(transport.access().unwrap_err(), CLOUD_NOT_CONFIGURED);
    assert_eq!(transport.logout().unwrap()["authenticated"], false);
}

// 只用回环合成数据，确认原生登录不修剪、截断密码，仍能区分整包超限。
#[test]
fn local_nas_password_round_trip() {
    let samples = ["一".to_string(), " ".repeat(12), format!(" 甲{}乙 ", "A".repeat(4097))];
    let expected = samples.clone();
    let seen = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&seen);
    let server = Server::new(move |wire| {
        let mut reply = match wire.path.as_str() {
            "/healthz" => Reply::json(json!({"ok":true,"deployment_id":"intel-production-v1","auth_mode":"local"})),
            "/api/v1/auth/login" if wire.raw.len() > 16 * 1024 => Reply::status(413,json!({"error":"PAYLOAD_TOO_LARGE"})),
            "/api/v1/auth/login" => {
                let i = count.fetch_add(1,Ordering::SeqCst);
                assert!(wire.body["password"] == expected[i]);
                Reply::json(token("nas-synthetic-access"))
            }
            "/api/v1/auth/session" => Reply::json(member()),
            _ => panic!("非本地认证路径"),
        };
        reply.extra_headers = "x-workbench-deployment: intel-production-v1\r\n".into();
        reply
    });
    let mut transport = CloudTransport::unconfigured().unwrap();
    transport.nas_client = Some(Client::builder().no_proxy().build().unwrap());
    let transport = transport.with_nas_deployment("intel-production-v1".into()).unwrap()
        .with_local_nas_auth(&reqwest::Url::parse(&server.url).unwrap()).unwrap();
    assert!(transport.login("synthetic","").is_err());
    assert!(transport.login(&"a".repeat(193),"x").is_err());
    for sample in &samples {
        assert!(transport.login("synthetic",sample).unwrap()["authenticated"] == true);
    }
    assert_eq!(seen.load(Ordering::SeqCst),samples.len());
    assert!(transport.login("synthetic",&"甲".repeat(6000)).unwrap_err().contains("请求过大"));
}

// 配置地址仍保持 HTTPS 与单一来源边界，不能将凭据发送至重定向地址。
#[test]
fn local_nas_routes_password_refresh_save_and_logout_to_the_trusted_nas_only() {
    let local_enabled=Arc::new(AtomicBool::new(false));
    let enabled=Arc::clone(&local_enabled);
    let logged_out=Arc::new(AtomicBool::new(false));
    let revoked=Arc::clone(&logged_out);
    let server=Server::new(move |wire|{
        let headers=wire.headers.to_ascii_lowercase();
        let reply=match wire.path.as_str(){
            "/healthz"=>{
                // 匿名部署核验保持在发送任何密码或令牌之前。
                assert!(!headers.contains("authorization:"));
                let mode=if enabled.load(Ordering::SeqCst){"local"}else{"cloud"};
                json!({"ok":true,"deployment_id":"intel-production-v1","auth_mode":mode})
            },
            "/api/v1/auth/login"=>{
                assert_eq!(wire.body,json!({"username":"synthetic","password":"fixture-only"}));
                let mut tokens=token("nas-synthetic-access");
                tokens["expires_in"]=1.into();
                tokens
            },
            "/api/v1/auth/refresh"=>{
                assert_eq!(wire.body["refresh_token"],"test-refresh-secret");
                token("nas-synthetic-renewed")
            },
            "/api/v1/auth/session"=>{
                assert!(headers.contains("authorization: bearer nas-synthetic"));
                member()
            },
            "/api/v1/operations/configurations/test"=>{
                assert!(headers.contains("authorization: bearer nas-synthetic-renewed"));
                json!({"ok":true,"data":{"version":"2"}})
            },
            "/api/v1/auth/logout"=>{
                assert_eq!(wire.body["refresh_token"],"test-refresh-secret");
                revoked.store(true,Ordering::SeqCst);
                json!({"ok":true})
            },
            _=>panic!("非 NAS 认证路径"),
        };
        if wire.path!="/healthz"{
            assert!(headers.contains("x-workbench-deployment: intel-production-v1"));
        }
        let mut reply=Reply::json(reply);
        reply.extra_headers="x-workbench-deployment: intel-production-v1\r\n".into();
        reply
    });
    let base=reqwest::Url::parse(&server.url).unwrap();
    let mut transport=CloudTransport::unconfigured().unwrap();
    // 回环 HTTP 仅用于合成传输夹具，正式装配强制使用固定 NAS HTTPS。
    transport.nas_client=Some(Client::builder().no_proxy().build().unwrap());
    let transport=transport.with_nas_deployment("intel-production-v1".into()).unwrap()
        .with_local_nas_auth(&base).unwrap();
    assert!(transport.login("synthetic","fixture-only").unwrap_err().contains("未启用本地认证"));
    local_enabled.store(true,Ordering::SeqCst);
    let login=transport.login("synthetic","fixture-only").unwrap();
    assert_eq!(login["member"]["uid"],"member-1");
    assert!(!login.to_string().contains("nas-synthetic-access"));
    let endpoint=base.join("/api/v1/operations/configurations/test").unwrap();
    let saved=transport.nas_request(endpoint.clone(),reqwest::Method::PUT,Some(("application/json".into(),b"{}".to_vec())),None).unwrap();
    assert_eq!(saved.1["data"]["version"],"2");
    assert_eq!(transport.logout().unwrap()["nas_session_revoked"],true);
    assert!(logged_out.load(Ordering::SeqCst));
    transport.login("synthetic","fixture-only").unwrap();
    local_enabled.store(false,Ordering::SeqCst);
    let offline=transport.logout().unwrap();
    assert_eq!(offline["authenticated"],false);
    assert_eq!(offline["nas_session_revoked"],false);
}

#[test]
fn nas_timeout_before_headers_during_body_and_at_limit() {
    // 回环服务分别停在响应头前、正文中、上限探测字节前，客户端返回后才断开。
    for prefix in [None, Some("{"), Some("{}")] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let (done, wait) = mpsc::channel::<()>();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            assert!(read_request(&mut socket).is_some());
            if let Some(body) = prefix {
                write!(socket, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{body}").unwrap();
            }
            let _ = wait.recv_timeout(Duration::from_secs(5));
        });
        let result = Client::builder().no_proxy().build().unwrap()
            .get(url).timeout(Duration::from_millis(300)).send();
        let error = match prefix {
            None => nas_send_error(result.unwrap_err()),
            Some(_) => read_nas_json(result.unwrap(), 2).unwrap_err(),
        };
        drop(done);
        server.join().unwrap();
        assert_eq!((error.status, error.code), (504, "REQUEST_TIMEOUT"));
    }
    for (kind, expected) in [
        (std::io::ErrorKind::TimedOut, (504, "REQUEST_TIMEOUT")),
        (std::io::ErrorKind::ConnectionReset, (503, "NETWORK_OR_RESPONSE_ERROR")),
    ] {
        let error = nas_read_error(kind.into());
        assert_eq!((error.status, error.code), expected);
    }
}

#[test]
fn nas_startup_cancel_closes_socket_before_health_headers_or_body_timeout() {
    // 服务端不主动结束响应。必须收到 EOF 或连接重置，不能只让 IPC 提前返回。
    for stage in ["health", "headers", "body"] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let endpoint = reqwest::Url::parse(&format!("{base}/api/v1/me")).unwrap();
        let mut transport = CloudTransport::build(base, Duration::from_secs(2), MAX_RESPONSE)
            .unwrap().with_nas_system_ca().unwrap();
        if stage == "health" {
            transport = transport.with_nas_deployment("test-deployment".into()).unwrap();
        }
        transport.state().unwrap().session = Some(Session {
            tokens: Tokens {
                access: "fixture-access".into(),
                refresh: "fixture-refresh".into(),
                subject: "fixture".into(),
                expires: Instant::now() + Duration::from_secs(3600),
            },
            member: json!({"workspaceId":"test","uid":"fixture"}),
        });
        let (stop, cancel) = tokio::sync::oneshot::channel();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let wire = read_request(&mut socket).unwrap();
            let authenticated = wire.headers.to_lowercase().contains("authorization: bearer fixture-access");
            assert_eq!(authenticated, stage != "health");
            assert_eq!(wire.path, if stage == "health" { "/healthz" } else { "/api/v1/me" });
            if stage == "body" {
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1024\r\n\r\n{").unwrap();
                // 让客户端进入正文读取后再取消。
                thread::sleep(Duration::from_millis(60));
            }
            socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let sent = Instant::now();
            stop.send(()).unwrap();
            match socket.read(&mut [0]) {
                Ok(0) => {}
                Err(error) if matches!(error.kind(), std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted) => {}
                other => panic!("{stage}: 取消后连接仍未关闭 {other:?}"),
            }
            assert!(sent.elapsed() < Duration::from_secs(2));
        });
        let error = transport.nas_startup_get(endpoint, None, cancel).unwrap_err();
        server.join().unwrap();
        assert_eq!((error.status, error.code), (499, "REQUEST_CANCELLED"));
    }
}

#[test]
fn nas_request_timeout_keeps_write_ladder_above_server_timeout() {
    assert_eq!(nas_request_timeout(&reqwest::Method::GET), Duration::from_secs(15));
    assert_eq!(nas_request_timeout(&reqwest::Method::HEAD), Duration::from_secs(15));
    assert_eq!(nas_request_timeout(&reqwest::Method::POST), Duration::from_secs(30));
    assert_eq!(nas_request_timeout(&reqwest::Method::PUT), Duration::from_secs(30));
    assert!(nas_request_timeout(&reqwest::Method::POST) > Duration::from_secs(25));
}
