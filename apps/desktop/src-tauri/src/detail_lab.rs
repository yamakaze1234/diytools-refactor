//! 详情图定位与自动换图测试版原生模块。支持正式工作台 NAS 存储、脚本双向核验配对与配套读取器调度。
use base64::Engine as _;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::process::{ChildStdin, ChildStdout};
use std::sync::{
    Arc,
    mpsc,
};
use std::{
    future::{Future, poll_fn},
    io::{Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    pin::{Pin, pin},
    process::Stdio,
    sync::Mutex,
    task::Poll,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader as AsyncReader},
    process::{Child, ChildStdin as AsyncInput, ChildStdout as AsyncOutput, Command},
    sync::{
        Mutex as AsyncMutex, MutexGuard, OwnedSemaphorePermit, Semaphore, mpsc as async_mpsc,
        oneshot,
    },
};

const LIMIT: usize = 2 * 1024 * 1024;
const WORKBENCH_APP_NAME: &str = "DIY 配置工作台";
const WORKBENCH_APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const BRIDGE_PROTOCOL_VERSION: u64 = 2;
#[path="detail_bridge.rs"]
pub(crate) mod bridge;
const MIN_SCRIPT_VERSION_DETAIL_MAP: &str = "0.3.0";
const ACCEPTED_BRIDGE_SCHEMAS: &[&str] = &["doudian.detail-map.v1"];
const STAGING_IMAGE_LIMIT: usize = 5 * 1024 * 1024;
const EXTERNAL_MANIFEST_LIMIT: usize = 4 * 1024 * 1024;
const EXTERNAL_SCAN_MAX_FILES: usize = 2500;
const EXTERNAL_SCAN_MAX_DEPTH: usize = 4;
const EXTERNAL_FOLDER_CACHE_MAX: usize = 8;
const PROGRESS_PREFIX: &str = "@@PROGRESS@@";
const READER_BUSY: &str = "请先完成当前读取或手动关闭原窗口";
const PROBE_LIMIT: Duration = Duration::from_secs(20);
const BATCH_IDLE: Duration = Duration::from_secs(30);
const READ_LIMIT: Duration = Duration::from_secs(70);
const THUMB_MAX_BYTES: usize = 12 * 1024 * 1024;
const THUMB_CACHE_MAX_ENTRIES: usize = 96;
const THUMB_CACHE_MAX_BYTES: usize = 48 * 1024 * 1024;
const THUMB_CACHE_TTL: Duration = Duration::from_secs(600);
static READER: ReaderState = ReaderState::new();
#[path="detail_external.rs"]
mod external;
use external::{scan_and_register_external_folder, stage_external_replace_asset};
static LOCAL_STORE_LOCKS: [Mutex<()>; 3] = [const { Mutex::new(()) }; 3];
static THUMB_SEMAPHORE: Semaphore = Semaphore::const_new(8);
static THUMB_CACHE: Mutex<ThumbCache> = Mutex::new(ThumbCache::new());

struct CachedThumb {
    url: String,
    mime: &'static str,
    bytes: Vec<u8>,
    cached_at: Instant,
}

struct ThumbCache {
    entries: Vec<CachedThumb>,
    total_bytes: usize,
}

impl ThumbCache {
    const fn new() -> Self {
        Self {
            entries: Vec::new(),
            total_bytes: 0,
        }
    }

    fn get(&mut self, url: &str, now: Instant) -> Option<(&'static str, Vec<u8>)> {
        let mut i = 0;
        while i < self.entries.len() {
            if now.saturating_duration_since(self.entries[i].cached_at) >= THUMB_CACHE_TTL {
                let removed = self.entries.remove(i);
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
            } else {
                i += 1;
            }
        }
        self.entries
            .iter()
            .find(|entry| entry.url == url)
            .map(|entry| (entry.mime, entry.bytes.clone()))
    }

    fn insert(&mut self, url: String, mime: &'static str, bytes: Vec<u8>, now: Instant) {
        if bytes.len() > THUMB_CACHE_MAX_BYTES {
            return;
        }
        if let Some(pos) = self.entries.iter().position(|e| e.url == url) {
            let removed = self.entries.remove(pos);
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
        }
        while self.entries.len() >= THUMB_CACHE_MAX_ENTRIES
            || self.total_bytes.saturating_add(bytes.len()) > THUMB_CACHE_MAX_BYTES
        {
            if self.entries.is_empty() {
                break;
            }
            let removed = self.entries.remove(0);
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        self.entries.push(CachedThumb {
            url,
            mime,
            bytes,
            cached_at: now,
        });
    }
}

fn is_allowed_doudian_image_host(host: &str) -> bool {
    // 只允许实测商品素材主机，禁止任意子域和通用业务域。
    matches!(host, "p3-aio.ecombdimg.com" | "p6-aio.ecombdimg.com" | "p9-aio.ecombdimg.com")
}

/// 严格校验抖店详情缩略图地址：仅允许标准 443 端口 HTTPS 且命中已知抖店图片 CDN 白名单域名。
fn validate_doudian_thumb_url(raw: &str) -> Result<reqwest::Url, u16> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err(400);
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| 400u16)?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port_or_known_default() != Some(443)
    {
        return Err(403);
    }
    let host = parsed.host_str().ok_or(403u16)?;
    if !is_allowed_doudian_image_host(host) {
        return Err(403);
    }
    Ok(parsed)
}

fn parse_thumb_query_url(query: Option<&str>) -> Result<String, u16> {
    let q = query.ok_or(400u16)?;
    let synthetic = format!("http://detail-lab-img.localhost/thumb?{q}");
    let parsed = reqwest::Url::parse(&synthetic).map_err(|_| 400u16)?;
    for (k, v) in parsed.query_pairs() {
        if k == "url" {
            return Ok(v.into_owned());
        }
    }
    Err(400)
}

/// 按真实文件头魔数识别图片类型，拒绝 HTML/脚本等非图片响应体。
fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && matches!(&bytes[8..12], b"avif" | b"avis")
    {
        Some("image/avif")
    } else {
        None
    }
}

fn thumbnail_http_client() -> Result<&'static reqwest::Client, u16> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            // 不跟随跳转，不借用系统代理、浏览器 Cookie 或登录凭据。
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(15))
                .user_agent("Mozilla/5.0")
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|_| 502u16)
}

async fn fetch_doudian_thumb(url: reqwest::Url) -> Result<(&'static str, Vec<u8>), u16> {
    let key = url.as_str().to_owned();
    if let Ok(mut cache) = THUMB_CACHE.lock() {
        if let Some(hit) = cache.get(&key, Instant::now()) {
            return Ok(hit);
        }
    }
    let _permit = THUMB_SEMAPHORE.acquire().await.map_err(|_| 503u16)?;
    if let Ok(mut cache) = THUMB_CACHE.lock() {
        if let Some(hit) = cache.get(&key, Instant::now()) {
            return Ok(hit);
        }
    }
    let client = thumbnail_http_client()?;
    let mut response = client.get(url).send().await.map_err(|err| {
        if err.is_timeout() { 504u16 } else { 502u16 }
    })?;
    if !response.status().is_success() {
        return Err(502);
    }
    if let Some(len) = response.content_length() {
        if len > THUMB_MAX_BYTES as u64 {
            return Err(413);
        }
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| 502u16)? {
        if body.len().saturating_add(chunk.len()) > THUMB_MAX_BYTES {
            return Err(413);
        }
        body.extend_from_slice(&chunk);
    }
    let mime = sniff_image_mime(&body).ok_or(415u16)?;
    if let Ok(mut cache) = THUMB_CACHE.lock() {
        cache.insert(key, mime, body.clone(), Instant::now());
    }
    Ok((mime, body))
}

fn thumb_error_response(status: u16) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(Vec::new())
        .unwrap()
}

/// 正式主窗口 WebView2 网络隔离时，通过受限原生协议按白名单代理加载抖店缩略图。
pub(crate) fn handle_thumbnail_protocol(
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    if request.method() != tauri::http::Method::GET {
        responder.respond(thumb_error_response(405));
        return;
    }
    if request.uri().path() != "/thumb" {
        responder.respond(thumb_error_response(404));
        return;
    }
    let raw_url = match parse_thumb_query_url(request.uri().query()) {
        Ok(u) => u,
        Err(status) => {
            responder.respond(thumb_error_response(status));
            return;
        }
    };
    let validated = match validate_doudian_thumb_url(&raw_url) {
        Ok(u) => u,
        Err(status) => {
            responder.respond(thumb_error_response(status));
            return;
        }
    };
    tauri::async_runtime::spawn(async move {
        let response = match fetch_doudian_thumb(validated).await {
            Ok((mime, bytes)) => tauri::http::Response::builder()
                .status(200)
                .header("Content-Type", mime)
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(bytes)
                .unwrap(),
            Err(status) => thumb_error_response(status),
        };
        responder.respond(response);
    });
}

/// 由桌面启动阶段注入的数据目录（便携模式为 `<exe_dir>/data`，验收模式为 `acceptance-data`）。
pub struct DetailLabDataDir(pub PathBuf);

type CancelAck = oneshot::Sender<Option<u64>>;

struct ReaderState {
    busy: AsyncMutex<()>,
    profiles: [AsyncMutex<()>; 6],
    hidden: Mutex<Option<(uuid::Uuid, oneshot::Sender<CancelAck>)>>,
    batch: Mutex<Option<BatchHandle>>,
}

impl ReaderState {
    const fn new() -> Self {
        Self {
            busy: AsyncMutex::const_new(()),
            profiles: [const { AsyncMutex::const_new(()) }; 6],
            hidden: Mutex::new(None),
            batch: Mutex::new(None),
        }
    }

    fn stop(&self, id: Option<uuid::Uuid>) -> Option<oneshot::Receiver<Option<u64>>> {
        let (ack, released) = oneshot::channel();
        let mut hidden = self.hidden.lock().unwrap();
        // 带身份的旧关闭请求不能拿走当前批次或可见窗口的管道。
        if !hidden
            .as_ref()
            .is_some_and(|(current, _)| id.is_none() || id == Some(*current))
        {
            return None;
        }
        hidden.take()?.1.send(ack).ok()?;
        Some(released)
    }

    async fn stop_result(&self, id: Option<uuid::Uuid>, key: &str) -> Value {
        if let Some(done) = self.stop(id) {
            if let Ok(exit) = done.await {
                let mut result = json!({ (key): true });
                if let Some(ms) = exit {
                    result["exitMs"] = json!(ms);
                }
                return result;
            }
        }
        json!({ (key): false })
    }

    #[cfg(test)]
    async fn cancel(&self) -> bool {
        self.stop_result(None, "cancelled").await["cancelled"] == true
    }
}

struct HiddenRun<'a> {
    state: &'a ReaderState,
    id: uuid::Uuid,
}

impl<'a> HiddenRun<'a> {
    fn register(state: &'a ReaderState) -> (Self, oneshot::Receiver<CancelAck>) {
        let (signal, cancelled) = oneshot::channel();
        let id = uuid::Uuid::new_v4();
        *state.hidden.lock().unwrap() = Some((id, signal));
        (Self { state, id }, cancelled)
    }
}

impl Drop for HiddenRun<'_> {
    fn drop(&mut self) {
        let mut hidden = self.state.hidden.lock().unwrap();
        // 已取消的旧任务即使稍后才清理，也不能摘掉新任务的取消信号。
        if hidden.as_ref().is_some_and(|(id, _)| *id == self.id) {
            hidden.take();
        }
        let mut batch = self.state.batch.lock().unwrap();
        if batch.as_ref().is_some_and(|handle| handle.id == self.id) {
            batch.take();
        }
    }
}
type OperatorProvider =
    Arc<dyn Fn(Option<&str>) -> Result<crate::cloud_native::VerifiedNasOperator, String> + Send + Sync>;

fn digits(s: &str) -> bool {
    !s.is_empty() && s.len() <= 40 && s.bytes().all(|b| b.is_ascii_digit())
}

fn shop_display_name(shop: &str) -> &'static str {
    match shop {
        "intel" => "英特尔官方旗舰店",
        "gigabyte" => "技嘉旗舰店",
        "jonsbo" => "乔思伯官方旗舰店",
        _ => "未知店铺",
    }
}

fn has_acceptance_channel() -> bool {
    CHANNEL
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false)
}

fn min_script_version_for(script_id: &str) -> Option<&'static str> {
    match script_id {
        "doudian.detail-map" => Some(MIN_SCRIPT_VERSION_DETAIL_MAP),
        _ => None,
    }
}

fn write_http_json(sock: &mut std::net::TcpStream, status: &str, body: &Value) {
    let payload = body.to_string();
    let _ = write!(
        sock,
        "HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = sock.flush();
}

fn read_http_request(
    sock: &mut std::net::TcpStream,
    deadline: Instant,
) -> Result<(String, String, std::collections::HashMap<String, String>, Vec<u8>), (&'static str, &'static str, String)> {
    let host = sock
        .local_addr()
        .map_err(|_| ("400 Bad Request", "BAD_HOST", "地址无效".into()))?
        .to_string();
    sock.set_nonblocking(false)
        .map_err(|_| ("500 Internal Server Error", "SOCKET_ERROR", "连接不可用".into()))?;
    let mut bytes = Vec::new();
    let mut buf = [0u8; 8192];
    let mut parsed: Option<(String, String, std::collections::HashMap<String, String>, usize, usize)> = None;
    loop {
        let left = deadline
            .checked_duration_since(Instant::now())
            .ok_or(("408 Request Timeout", "TIMEOUT", "连接超时".into()))?;
        sock.set_read_timeout(Some(left.min(Duration::from_secs(1))))
            .map_err(|_| ("500 Internal Server Error", "SOCKET_ERROR", "连接不可用".into()))?;
        let n = sock
            .read(&mut buf)
            .map_err(|_| ("408 Request Timeout", "READ_TIMEOUT", "传输中断或超时".into()))?;
        if n == 0 {
            if let Some((method, path, headers, start, end)) = parsed {
                if bytes.len() == end {
                    return Ok((method, path, headers, bytes[start..end].to_vec()));
                }
            }
            return Err(("400 Bad Request", "INCOMPLETE", "数据不完整或超时".into()));
        }
        bytes.extend_from_slice(&buf[..n]);
        if parsed.is_none() {
            let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else {
                if bytes.len() > 8192 {
                    return Err(("431 Request Header Fields Too Large", "HEADER_TOO_LARGE", "请求头过长".into()));
                }
                continue;
            };
            if end > 8192 {
                return Err(("431 Request Header Fields Too Large", "HEADER_TOO_LARGE", "请求头过长".into()));
            }
            let head = std::str::from_utf8(&bytes[..end])
                .map_err(|_| ("400 Bad Request", "BAD_HEADER", "请求头无效".into()))?;
            let mut lines = head.split("\r\n");
            let req_line = lines
                .next()
                .ok_or(("400 Bad Request", "BAD_REQUEST", "缺少请求行".into()))?;
            let mut parts = req_line.split(' ');
            let method = parts
                .next()
                .ok_or(("400 Bad Request", "BAD_REQUEST", "缺少请求方法".into()))?
                .to_owned();
            let path = parts
                .next()
                .ok_or(("400 Bad Request", "BAD_REQUEST", "缺少请求路径".into()))?
                .to_owned();
            let version = parts
                .next()
                .ok_or(("400 Bad Request", "BAD_REQUEST", "缺少 HTTP 版本".into()))?;
            if version != "HTTP/1.1" || parts.next().is_some() {
                return Err(("400 Bad Request", "BAD_HTTP_VERSION", "仅支持 HTTP/1.1".into()));
            }
            let mut headers = std::collections::HashMap::new();
            for line in lines {
                let (name, value) = line
                    .split_once(':')
                    .ok_or(("400 Bad Request", "BAD_HEADER", "无效请求头".into()))?;
                if name.is_empty()
                    || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    || value.chars().any(char::is_control)
                    || headers
                        .insert(name.to_ascii_lowercase(), value.trim_matches(' ').to_owned())
                        .is_some()
                {
                    return Err(("400 Bad Request", "BAD_HEADER", "异常或重复请求头".into()));
                }
            }
            let h = |k: &str| headers.get(k).map(String::as_str).unwrap_or("");
            if h("host") != host
                || headers.contains_key("transfer-encoding")
                || headers.contains_key("content-encoding")
                || (headers.contains_key("origin") && h("origin") != "https://fxg.jinritemai.com")
                || (headers.contains_key("referer")
                    && !h("referer").starts_with("https://fxg.jinritemai.com/"))
            {
                return Err(("403 Forbidden", "FORBIDDEN_ORIGIN", "来源、Host 或编码不被允许".into()));
            }
            let content_len = if method == "GET" {
                let raw_len = h("content-length");
                if !raw_len.is_empty() && raw_len != "0" {
                    return Err(("400 Bad Request", "BAD_CONTENT_LENGTH", "GET 请求不允许携带消息体".into()));
                }
                0usize
            } else if method == "POST" {
                if !matches!(
                    h("content-type").to_ascii_lowercase().as_str(),
                    "application/json"
                        | "application/json; charset=utf-8"
                        | "application/json;charset=utf-8"
                ) {
                    return Err(("415 Unsupported Media Type", "INVALID_CONTENT_TYPE", "仅接受 application/json 请求".into()));
                }
                let raw_len = h("content-length");
                if !digits(raw_len) || raw_len.starts_with('0') {
                    return Err(("411 Length Required", "INVALID_CONTENT_LENGTH", "请求长度无效".into()));
                }
                raw_len
                    .parse::<usize>()
                    .ok()
                    .filter(|n| *n <= LIMIT)
                    .ok_or(("413 Payload Too Large", "PAYLOAD_TOO_LARGE", "提交数据超过 2 MiB 上限".into()))?
            } else {
                return Err(("405 Method Not Allowed", "METHOD_NOT_ALLOWED", "仅支持 GET 与 POST".into()));
            };
            parsed = Some((method, path, headers, end + 4, end + 4 + content_len));
        }
        let Some((_, _, _, _start, end)) = parsed.as_ref() else {
            continue;
        };
        if bytes.len() < *end {
            continue;
        }
        if bytes.len() != *end {
            return Err(("400 Bad Request", "LENGTH_MISMATCH", "请求体长度不符".into()));
        }
        let (method, path, headers, start, end) = parsed.unwrap();
        return Ok((method, path, headers, bytes[start..end].to_vec()));
    }
}

fn validate_bridge_ingest(
    data: &Value,
    mode: &str,
    active_shop_id: &str,
    provider: &OperatorProvider,
) -> Result<(Value, Value, DetailActor), (&'static str, &'static str, String)> {
    let req_str = |field: &str, max_len: usize, label: &str| -> Result<String, (&'static str, &'static str, String)> {
        let s = data[field]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty() && v.len() <= max_len)
            .ok_or_else(|| ("400 Bad Request", "MISSING_FIELD", format!("缺少或无效字段：{label}")))?;
        Ok(s.to_owned())
    };
    let script_id = req_str("scriptId", 64, "脚本标识")?;
    let script_name = req_str("scriptName", 128, "脚本名称")?;
    let script_version_raw = req_str("scriptVersion", 64, "脚本版本")?;
    let min_wb_raw = req_str("minWorkbenchVersion", 64, "最低工作台版本")?;
    let confirmed_uid = req_str("confirmedAccountUid", 128, "已确认登录账号")?;
    let confirmed_wb_ver = req_str("confirmedWorkbenchVersion", 64, "已确认工作台版本")?;
    let schema = req_str("schema", 64, "数据协议类型")?;

    let Some(min_script_ver_raw) = min_script_version_for(&script_id) else {
        return Err(("400 Bad Request", "UNSUPPORTED_SCRIPT", format!("未受支持的浏览器脚本：{script_id}")));
    };
    if !ACCEPTED_BRIDGE_SCHEMAS.contains(&schema.as_str()) {
        return Err(("400 Bad Request", "UNSUPPORTED_SCHEMA", format!("未受支持的数据协议：{schema}")));
    }
    let script_ver = semver::Version::parse(&script_version_raw)
        .map_err(|_| ("400 Bad Request", "INVALID_SCRIPT_VERSION", "脚本版本号格式无效".into()))?;
    let min_script_ver = semver::Version::parse(min_script_ver_raw)
        .map_err(|_| ("500 Internal Server Error", "INTERNAL_VERSION", "工作台脚本门槛配置无效".into()))?;
    if script_ver < min_script_ver {
        return Err((
            "426 Upgrade Required",
            "SCRIPT_VERSION_TOO_OLD",
            format!("浏览器脚本版本过低（当前 {script_ver}，最低要求 {min_script_ver}），请先更新脚本"),
        ));
    }
    let min_wb_ver = semver::Version::parse(&min_wb_raw)
        .map_err(|_| ("400 Bad Request", "INVALID_MIN_WB_VERSION", "脚本声明的最低工作台版本格式无效".into()))?;
    let current_wb_ver = semver::Version::parse(WORKBENCH_APP_VERSION)
        .map_err(|_| ("500 Internal Server Error", "INTERNAL_VERSION", "工作台版本号无效".into()))?;
    if current_wb_ver < min_wb_ver {
        return Err((
            "426 Upgrade Required",
            "WORKBENCH_VERSION_TOO_OLD",
            format!("当前工作台版本过低（当前 {current_wb_ver}，脚本要求 >= {min_wb_ver}），请先更新工作台"),
        ));
    }
    if confirmed_wb_ver != WORKBENCH_APP_VERSION {
        return Err((
            "409 Conflict",
            "WORKBENCH_VERSION_MISMATCH",
            format!("工作台版本不匹配：脚本确认的是 {confirmed_wb_ver}，当前为 {WORKBENCH_APP_VERSION}，请重新握手确认"),
        ));
    }

    let operator = provider(Some(active_shop_id))
        .map_err(|err| ("401 Unauthorized", "AUTH_REQUIRED", err))?;
    if confirmed_uid != operator.uid {
        return Err((
            "409 Conflict",
            "ACCOUNT_MISMATCH",
            format!("工作台登录账号已变化或不一致（当前：{}），请重新握手确认后再发送", operator.display_name),
        ));
    }
    if !operator.writable_shops.iter().any(|s| s == &operator.active_shop_id) {
        return Err((
            "403 Forbidden",
            "SHOP_NOT_WRITABLE",
            format!("当前账号对目标店铺（{}）无写入权限", operator.active_shop_name),
        ));
    }

    let Some(payload) = data.get("payload").filter(|v| v.is_object()) else {
        return Err(("400 Bad Request", "INVALID_PAYLOAD", "缺少有效业务数据 payload".into()));
    };
    if payload["schema"].as_str() != Some(schema.as_str()) {
        return Err(("400 Bad Request", "SCHEMA_MISMATCH", "payload 内协议类型与外层声明不一致".into()));
    }
    if schema == "doudian.detail-map.v1" {
        let payload_shop = payload["shop"].as_str().map(str::trim).unwrap_or("");
        let payload_shop_id = payload["shopId"].as_str().map(str::trim).unwrap_or("");
        if operator.active_shop_id != active_shop_id || (!payload_shop_id.is_empty() && payload_shop_id != operator.active_shop_id) {
            return Err((
                "409 Conflict",
                "SHOP_MISMATCH",
                format!("脚本数据店铺与工作台当前店铺（{}）不一致，请切换店铺后重试", operator.active_shop_name),
            ));
        }
        if !payload_shop.is_empty() && payload_shop != operator.active_shop_name {
            return Err((
                "409 Conflict",
                "SHOP_MISMATCH",
                format!("脚本采集店铺（{payload_shop}）与工作台当前店铺（{}）不一致，请切换店铺后重试", operator.active_shop_name),
            ));
        }
    }

    let received_at = chrono::Utc::now().to_rfc3339();
    let account_json = json!({
        "uid": operator.uid,
        "displayName": operator.display_name,
        "role": operator.role,
        "activeShopId": operator.active_shop_id,
        "activeShopName": operator.active_shop_name,
        "writableShops": operator.writable_shops,
    });
    let wrapped = json!({
        "payload": payload,
        "bridgeMeta": {
            "protocolVersion": BRIDGE_PROTOCOL_VERSION,
            "receivedAt": received_at,
            "scriptId": script_id,
            "scriptName": script_name,
            "scriptVersion": script_version_raw,
            "workbenchVersion": WORKBENCH_APP_VERSION,
            "mode": mode,
            "deploymentId": operator.deployment_id,
            "account": account_json,
        }
    });
    let receipt = json!({
        "ok": true,
        "receivedAt": received_at,
        "workbenchVersion": WORKBENCH_APP_VERSION,
        "account": account_json,
        "script": {
            "id": script_id,
            "name": script_name,
            "version": script_version_raw,
        }
    });
    Ok((wrapped, receipt, operator))
}

fn valid_internal_id(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn replace_image_key_rs(url: &str) -> String {
    let mut s = url.trim().to_owned();
    if s.is_empty() {
        return String::new();
    }
    if s.starts_with("//") {
        s = format!("https:{s}");
    }
    if !s.get(..8).is_some_and(|v|v.eq_ignore_ascii_case("https://")) {
        return String::new();
    }
    let Ok(u) = reqwest::Url::parse(&s) else {
        return String::new();
    };
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() || u.port().is_some() {
        return String::new();
    }
    let Some(host_raw) = u.host_str() else {
        return String::new();
    };
    let path_raw = u.path();
    if path_raw == "/" {
        return String::new();
    }
    let host = host_raw.to_ascii_lowercase();
    let mut path = path_raw.to_owned();
    let is_ecom = host == "ecombdimg.com" || host.ends_with(".ecombdimg.com");
    if is_ecom {
        if let Some(rest) = path.strip_prefix("/obj/ecom-shop-material/") {
            path = format!("/ecom-shop-material/{rest}");
        }
        if path.starts_with("/ecom-shop-material/") {
            if let Some(idx) = path.rfind("~tplv-") {
                if !path[idx..].contains('/') {
                    path.truncate(idx);
                }
            }
        }
    }
    let is_p_aio = host
        .strip_prefix('p')
        .and_then(|rest| rest.strip_suffix("-aio.ecombdimg.com"))
        .is_some_and(|digits_part| !digits_part.is_empty() && digits_part.bytes().all(|b| b.is_ascii_digit()));
    if is_p_aio && path.starts_with("/ecom-shop-material/") {
        format!("https://ecombdimg.com{path}")
    } else {
        format!("https://{host}{path}")
    }
}

fn stable_digest_value(v: &Value) -> String {
    match v {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(v).unwrap_or_else(|_| "null".into())
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(stable_digest_value).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut sorted: BTreeMap<&str, &Value> = BTreeMap::new();
            for (k, val) in map {
                sorted.insert(k.as_str(), val);
            }
            let parts: Vec<String> = sorted
                .into_iter()
                .map(|(k, val)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_else(|_| "\"\"".into()),
                        stable_digest_value(val)
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn clean_text_value(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.trim().to_owned(),
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else {
                String::new()
            }
        }
        _ => String::new(),
    }
}

/// 与前端 detail-replace-model.js 的 computeRecordVersion 同口径，确保本机 CAS 指纹完全一致。
fn compute_record_version(record: &Value) -> String {
    if !record.is_object() {
        return String::new();
    }
    let doudian_id = {
        let primary = clean_text_value(record.get("doudianProductId"));
        if primary.is_empty() {
            clean_text_value(record.get("productId"))
        } else {
            primary
        }
    };
    let counts = record
        .get("counts")
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or(Value::Null);
    let skipped = record
        .get("skippedConfigIds")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let detail_keys: Vec<Value> = record
        .get("detail")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|row| {
                    let key = row
                        .get("url")
                        .and_then(Value::as_str)
                        .map(replace_image_key_rs)
                        .unwrap_or_default();
                    Value::String(key)
                })
                .collect()
        })
        .unwrap_or_default();
    let mut obj = serde_json::Map::new();
    obj.insert("version".into(), Value::String(clean_text_value(record.get("version"))));
    obj.insert("confirmedAt".into(), Value::String(clean_text_value(record.get("confirmedAt"))));
    obj.insert("updatedAt".into(), Value::String(clean_text_value(record.get("updatedAt"))));
    obj.insert("doudianProductId".into(), Value::String(doudian_id));
    obj.insert("start".into(), record.get("start").cloned().unwrap_or(Value::Null));
    obj.insert("counts".into(), counts);
    // 与前端 computeRecordVersion 对齐。单段也有几何含义，旧记录空数组仍按无分段处理。
    if let Some(bands) = record.get("layoutBands").and_then(Value::as_array) {
        if !bands.is_empty() {
            obj.insert("layoutBands".into(), Value::Array(bands.clone()));
        }
    }
    obj.insert("skippedConfigIds".into(), Value::Array(skipped));
    if let Some(mb) = record.get("manualBindings").and_then(Value::as_array) {
        if !mb.is_empty() {
            obj.insert("manualBindings".into(), Value::Array(mb.clone()));
        }
    }
    obj.insert("detailKeys".into(), Value::Array(detail_keys));
    stable_digest_value(&Value::Object(obj))
}

fn ensure_local_store_dir(data_dir: &Path, shop: &str, bucket: &str) -> Result<PathBuf, String> {
    ensure_non_symlink_dir(data_dir)?;
    let lab = data_dir.join("detail-lab");
    ensure_non_symlink_dir(&lab)?;
    let shop_dir = lab.join(shop);
    ensure_non_symlink_dir(&shop_dir)?;
    let dir = shop_dir.join(bucket);
    ensure_non_symlink_dir(&dir)?;
    Ok(dir)
}

fn atomic_write_json(target: &Path, value: &Value) -> Result<(), String> {
    let parent = target.parent().ok_or("本机定位存储目录不可用")?;
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| "无法序列化定位数据")?;
    let temp = parent.join(format!(".tmp-{}.json", uuid::Uuid::new_v4()));
    let write_res = (|| -> Result<(), String> {
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp)
            .map_err(|_| "本机定位目录不可写")?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| "本机定位写入失败")?;
        drop(file);
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            #[link(name = "kernel32")]
            unsafe extern "system" {
                fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
            }
            let from: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
            let to: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
            if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 1 | 8) } == 0 {
                return Err("无法原子替换本机定位文件".into());
            }
        }
        #[cfg(not(windows))]
        {
            std::fs::rename(&temp, target).map_err(|_| "无法原子替换本机定位文件")?;
        }
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    write_res
}

fn read_json_file_if_exists(path: &Path) -> Result<Option<Value>, String> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取本机定位文件".into()),
    };
    if !meta.file_type().is_file() || is_reparse_or_symlink(&meta) {
        return Err("本机定位文件不能是符号链接".into());
    }
    let raw = std::fs::read(path).map_err(|_| "读取本机定位文件失败")?;
    let val: Value = serde_json::from_slice(&raw).map_err(|_| "本机定位文件 JSON 已损坏")?;
    Ok(Some(val))
}

// 业务正文与服务端版本分离，历史脚本的字符串 ID 和详情图顺序保持原样。
type DetailActor = crate::cloud_native::VerifiedNasOperator;
type DetailRemote =
    dyn Fn(&DetailActor, &str, Option<Value>) -> Result<(u16, Value), String> + Send + Sync;

fn nas_data(
    remote: &DetailRemote,
    actor: &DetailActor,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let (status, mut reply) = remote(actor, path, body)?;
    if status != 200 || reply["ok"] != true || reply.get("data").is_none() {
        let details = &reply["details"];
        return Err(json!({"status":status,"code":reply["error"].as_str().unwrap_or("INVALID_API_RESPONSE"),
   "details":details,"current":details["current"],"internalId":details["internal_id"]}).to_string());
    }
    Ok(reply["data"].take())
}

fn nas_record(row: &Value, meta: bool) -> Result<Value, String> {
    if !row["body"].is_object() || !(row["version"].is_string() || row["version"].is_number()) {
        return Err("定位回执无效".into());
    }
    let mut result = row["body"].clone();
    if meta {
        result["nasVersion"] = row["version"].clone();
        result["version"] = row["version"].clone();
        result["updatedByName"] = row["updated_by_name"].clone();
        result["updatedAt"] = row["updated_at"].clone();
        result["previousSnapshot"] = row["previous_snapshot"].clone();
    }
    Ok(result)
}

fn nas_index(
    remote: &DetailRemote,
    actor: &DetailActor,
) -> Result<(BTreeMap<String, Value>, BTreeMap<String, Value>, Value), String> {
    let shop = &actor.active_shop_id;
    let data = nas_data(
        remote,
        actor,
        &format!("/api/v1/operations/workspace/detail-maps?shop_id={shop}&view=full"),
        None,
    )?;
    let rows = |key: &str, meta| -> Result<BTreeMap<String, Value>, String> {
        data[key]
            .as_array()
            .ok_or("定位列表无效")?
            .iter()
            .map(|row| {
                let id = row["internal_id"]
                    .as_str()
                    .filter(|s| valid_internal_id(s))
                    .ok_or("定位链接无效")?;
                if row["shop_id"] != *shop {
                    return Err("定位店铺不匹配".into());
                }
                Ok((id.to_owned(), nas_record(row, meta)?))
            })
            .collect()
    };
    Ok((rows("records", true)?, rows("presets", false)?, data["uncertain"].clone()))
}

fn nas_execute(remote: &DetailRemote, actor: &DetailActor, input: &Value) -> Result<Value, String> {
    let action = input["action"].as_str().ok_or("缺少操作")?;
    let shop = input["shopId"].as_str().ok_or("缺少店铺")?;
    if actor.active_shop_id != shop || !actor.writable_shops.iter().any(|s| s == shop) {
        return Err("目标店铺不可操作".into());
    }
    if input.to_string().len() > LIMIT {
        return Err("数据超过 2 MiB".into());
    }
    if action == "read-many" {
        let keys = many_keys(input)?;
        let (mut records, _, _) = nas_index(remote, actor)?;
        records.retain(|k, _| keys.contains(k));
        return Ok(json!({"records":records}));
    }
    let id = input["workbenchProductId"]
        .as_str()
        .map(str::trim)
        .filter(|s| valid_internal_id(s))
        .ok_or("定位链接无效")?;
    if action == "relations" {
        return Ok(json!([]));
    }
    let preset = matches!(action, "read-preset" | "save-preset");
    let transfer=matches!(action,"transfer-inspect"|"transfer-approve"|"transfer-takeover");
    let suffix = match action {
        "transfer-inspect"=>"/inspect",
        "transfer-approve"=>"/approve",
        "transfer-takeover"=>"/takeover",
        _ if preset=>"/preset",
        _=>""
    };
    let path = format!("/api/v1/operations/workspace/detail-maps/{id}{suffix}?shop_id={shop}");
    // 冻结版预设只接受 counts 和 skippedConfigIds。新调用可显式取版本。
    let meta = !preset
        || input["includeNasMeta"] == true
        || input.get("expectedVersion").is_some()
        || input.get("nasVersion").is_some()
        || input["preset"].get("nasVersion").is_some();
    if matches!(action, "read" | "read-preset") {
        let row = nas_data(remote, actor, &path, None)?;
        if row.is_null() {
            return Ok(Value::Null);
        }
        return nas_record(&row, meta);
    }
    if !transfer && !matches!(action, "save" | "save-preset") {
        return Err("未知操作".into());
    }
    let mut body = input[if preset { "preset" } else { "map" }].clone();
    let expected = input
        .get("expectedVersion")
        .or(input.get("nasVersion"))
        .or(body.get("nasVersion"))
        .cloned();
    let mut version = expected.clone().unwrap_or(Value::Null);
    // 老换图命令只有摘要，先核对原记录，再用同一条返回的版本做 CAS。
    if let Some(digest) = input["expectedRecordVersion"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        let row = nas_data(remote, actor, &path, None)?;
        if row.is_null() || compute_record_version(&nas_record(&row, true)?) != digest {
            let current = if row.is_null() {
                Value::Null
            } else {
                json!({"version":row["version"],"updated_by_name":row["updated_by_name"],"updated_at":row["updated_at"]})
            };
            return Err(json!({"status":409,"code":"VERSION_CONFLICT","current":current,"details":{"current":current}}).to_string());
        }
        if expected.is_none() {
            version = row["version"].clone()
        }
    }
    let obj = body.as_object_mut().ok_or("定位或预设数据无效")?;
    for k in [
        "previousSnapshot",
        "backfill",
        "nasVersion",
        "updatedByName",
    ] {
        obj.remove(k);
    }
    if preset {
        for k in ["updatedAt", "version"] {
            obj.remove(k);
        }
    }
    let request = json!({
        "expected_version":version,"body":body,
        "source_kind":input["sourceKind"].as_str().unwrap_or("manual_ui"),
        "record_version":if preset{String::new()}else{compute_record_version(&body)}
    });
    let mut request=request;
    if transfer { request["review"]=input["review"].clone(); }
    let row = nas_data(remote, actor, &path, Some(request))?;
    if transfer && action!="transfer-takeover" { return Ok(row); }
    let stored = nas_record(&row, meta)?;
    if input["includeBackfill"] == true {
        return Ok(
            json!({"stored":stored,"backfill":{"urlUpdated":false,"spuUpdated":false,"urlSkipped":"local-only","spuSkipped":"local-only"}}),
        );
    }
    Ok(stored)
}
// 仅按约定层级读普通文件，不递归、不回到选定目录的上级、不创建目录。
fn scan_import(root: Option<PathBuf>, shop: &str) -> Result<Value, String> {
    shop_index(shop)?;
    let mut result =
        json!({"cancelled":root.is_none(),"rootDir":"","maps":[],"presets":[],"invalidFiles":[]});
    let Some(root) = root else { return Ok(result) };
    if !root.is_absolute()
        || root.ancestors().any(|p| {
            std::fs::symlink_metadata(p).map_or(true, |m| !m.is_dir() || is_reparse_or_symlink(&m))
        })
    {
        return Err("请选择不含链接的本机目录".into());
    }
    result["rootDir"] = json!(root);
    #[cfg(windows)]
    let canonical=root.canonicalize().map_err(|_|"无法核实根目录")?;
    let mut invalid = Vec::new();
    let mut budget = 64 * 1024 * 1024usize;
    let mut total = 0usize;
    for bucket in ["maps", "presets"] {
        let paths = if root.ends_with("maps") || root.ends_with("presets") {
            if !root.ends_with(bucket) {
                continue;
            }
            vec![vec![]]
        } else {
            vec![
                vec![bucket],
                vec![shop, bucket],
                vec!["detail-lab", shop, bucket],
            ]
        };
        'dirs: for parts in paths {
            let mut dir = root.clone();
            for part in parts {
                dir.push(part);
                match std::fs::symlink_metadata(&dir) {
                    Ok(m) if m.is_dir() && !is_reparse_or_symlink(&m) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue 'dirs,
                    _ => {
                        invalid.push(json!({"path":dir,"reason":"目录不可读或包含链接"}));
                        continue 'dirs;
                    }
                }
            }
            for entry in std::fs::read_dir(dir).map_err(|_| "目录不可读")? {
                let path = entry.map_err(|_| "文件不可读")?.path();
                if !path
                    .extension()
                    .is_some_and(|s| s.eq_ignore_ascii_case("json"))
                {
                    continue;
                }
                total += 1;
                if total > 4096 {
                    return Err("文件数超过 4096".into());
                }
                let mut parse = || -> Result<Value, &'static str> {
                    let id = path
                        .file_stem()
                        .and_then(|v| v.to_str())
                        .filter(|s| valid_internal_id(s))
                        .ok_or("链接键无效")?;
                    let m = std::fs::symlink_metadata(&path).map_err(|_| "无法读取属性")?;
                    if !m.is_file() || is_reparse_or_symlink(&m) || m.len() > LIMIT as u64 {
                        return Err("非普通文件或超过 2 MiB");
                    }
                    let mut options = std::fs::OpenOptions::new();
                    options.read(true);
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::OpenOptionsExt;
                        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
                    }
                    let file = options.open(&path).map_err(|_| "打开失败")?;
                    let m = file.metadata().map_err(|_| "文件不可读")?;
                    if !m.is_file() || is_reparse_or_symlink(&m) {
                        return Err("不允许链接");
                    }
                    #[cfg(windows)]
                    {
                        use std::os::windows::{ffi::OsStringExt,io::AsRawHandle};
                        use windows_sys::Win32::Storage::FileSystem::*;
                        let mut actual=vec![0u16;32768];
                        let mut info=BY_HANDLE_FILE_INFORMATION::default();
                        // 打开后按实际句柄复核全路径，防止中途替换目录或用硬链接引用根外文件。
                        let n=unsafe{GetFinalPathNameByHandleW(file.as_raw_handle(),actual.as_mut_ptr(),actual.len() as u32,0)} as usize;
                        if n==0||n>=actual.len()||unsafe{GetFileInformationByHandle(file.as_raw_handle(),&mut info)}==0
                            ||info.nNumberOfLinks!=1||PathBuf::from(std::ffi::OsString::from_wide(&actual[..n]))
                              !=canonical.join(path.strip_prefix(&root).map_err(|_|"文件超出选择范围")?){
                            return Err("文件路径已变化或存在硬链接")
                        }
                    }
                    let mut bytes = Vec::new();
                    file.take(LIMIT as u64 + 1)
                        .read_to_end(&mut bytes)
                        .map_err(|_| "读取失败")?;
                    if bytes.len() > LIMIT {
                        return Err("超过 2 MiB");
                    }
                    budget = budget.checked_sub(bytes.len()).ok_or("超出扫描容量")?;
                    let v: Value = serde_json::from_slice(&bytes).map_err(|_| "JSON 无效")?;
                    if !v.is_object()
                        || v.get("shopId").is_some_and(|x| x != shop)
                        || v.get("workbenchProductId").is_some_and(|x| x != id)
                    {
                        return Err("店铺或链接不符");
                    }
                    if bucket == "maps" {
                        if v["schema"] != "doudian.detail-map.v1"
                            || v["shopId"] != shop
                            || v["workbenchProductId"] != id
                            || !v["productId"].as_str().is_some_and(digits)
                            || !v["detail"].as_array().is_some_and(|a| {
                                !a.is_empty()
                                    && a.iter()
                                        .all(|r| r["url"].as_str().is_some_and(|u| !u.is_empty()))
                            })
                        {
                            return Err("定位格式无效");
                        }
                    } else if !v["counts"].as_array().is_some_and(|a| {
                        a.len() == 2 && a[0].as_u64().is_some_and(|n| n > 0) && a[1].is_u64()
                    }) {
                        return Err("预设格式无效");
                    }
                    Ok(json!({"path":path,"shopId":shop,"workbenchProductId":id,"body":v}))
                };
                match parse() {
                    Ok(v) => result[bucket].as_array_mut().unwrap().push(v),
                    Err(reason) => invalid.push(json!({"path":path,"reason":reason})),
                }
            }
        }
    }
    result["invalidFiles"] = Value::Array(invalid);
    Ok(result)
}

fn many_keys(input:&Value)->Result<std::collections::BTreeSet<String>,String>{
    let ids = input["workbenchProductIds"].as_array().ok_or("工作台链接键列表格式无效")?;
    let mut keys = std::collections::BTreeSet::new();
    for id in ids {
        // 与单条 read 一样，先限制原串长度，再校验去除首尾空白后的内部键。
        let key = id.as_str().filter(|s| s.len() < 256).map(str::trim)
            .filter(|s| valid_internal_id(s)).ok_or("工作台链接键格式无效")?;
        keys.insert(key.to_owned());
    }
    Ok(keys)
}

// 批量请求只核验一次目标店铺。拿到授权目录前不检查本地记录是否存在。
async fn read_many<F, Fut>(input: &Value, authorize: F) -> Result<Value, String>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<PathBuf, String>>,
{
    if input.to_string().len() > LIMIT {
        return Err("数据超过 2 MiB".into());
    }
    let shop = input["shopId"].as_str().ok_or("缺少店铺")?.to_owned();
    let idx = shop_index(&shop)?;
    let keys=many_keys(input)?;
    let root = authorize(shop.clone()).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = LOCAL_STORE_LOCKS[idx].lock().map_err(|_| "本机定位存储锁不可用")?;
        let mut records = serde_json::Map::new();
        // 只读路径不创建目录，缺店铺或缺定位均为正常空结果，拒绝联接和重解析点。
        let mut dir = root;
        for part in ["", "detail-lab", &shop, "maps"] {
            if !part.is_empty() {
                dir.push(part);
            }
            match std::fs::symlink_metadata(&dir) {
                Ok(meta) if meta.is_dir() && !is_reparse_or_symlink(&meta) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(json!({"records": {}}));
                }
                _ => return Err("本机定位目录不可访问".to_owned()),
            }
        }
        for key in keys {
            if let Some(record) = read_json_file_if_exists(&dir.join(format!("{key}.json")))? {
                records.insert(key, record);
            }
        }
        Ok(json!({"records": records}))
    })
    .await
    .map_err(|_| "批量读取本机定位中断")?
}

/// 隔离非 NAS 模式，定位记录与预设按店铺原子落在 `<data_dir>/detail-lab/<shop>/`。
fn local_store_execute(data_dir: &Path, input: &Value) -> Result<Value, String> {
    store_before(data_dir,input,None)
}
// 过期任务即使刚拿到同店写锁，也不能再修改定位。
fn store_before(data_dir:&Path,input:&Value,deadline:Option<Instant>)->Result<Value,String>{

    let action = input["action"].as_str().unwrap_or("");
    let (shop, idx) = request_shop(input)?;
    let key = input["workbenchProductId"]
        .as_str()
        .map(str::trim)
        .filter(|s| valid_internal_id(s))
        .ok_or("工作台链接键格式无效")?;
    if action == "relations" {
        return Ok(json!([]));
    }
    let _guard = LOCAL_STORE_LOCKS[idx]
        .lock()
        .map_err(|_| "本机定位存储锁不可用")?;
    match action {
        "read" => {
            let dir = ensure_local_store_dir(data_dir, shop, "maps")?;
            let path = dir.join(format!("{key}.json"));
            Ok(read_json_file_if_exists(&path)?.unwrap_or(Value::Null))
        }
        "read-preset" => {
            let dir = ensure_local_store_dir(data_dir, shop, "presets")?;
            let path = dir.join(format!("{key}.json"));
            Ok(read_json_file_if_exists(&path)?.unwrap_or(Value::Null))
        }
        "save-preset" => {
            let Some(preset) = input.get("preset").filter(|v| v.is_object()) else {
                return Err("预设数据格式无效".into());
            };
            let dir = ensure_local_store_dir(data_dir, shop, "presets")?;
            let path = dir.join(format!("{key}.json"));
            atomic_write_json(&path, preset)?;
            let stored = read_json_file_if_exists(&path)?
                .ok_or("本机预设回读失败")?;
            if &stored != preset {
                return Err("本机预设回读不一致".into());
            }
            Ok(stored)
        }
        "save" => {
            let Some(raw_map) = input.get("map").and_then(Value::as_object) else {
                return Err("定位数据格式无效".into());
            };
            let mut clean_map = raw_map.clone();
            clean_map.remove("backfill");
            let data = Value::Object(clean_map);
            if data["schema"].as_str() != Some("doudian.detail-map.v1") {
                return Err("定位协议格式无效".into());
            }
            if data["workbenchProductId"].as_str() != Some(key)
                || data["shopId"].as_str() != Some(shop)
            {
                return Err("定位记录的店铺或工作台链接与请求不一致".into());
            }
            let product_id = data["productId"]
                .as_str()
                .map(str::trim)
                .filter(|s| digits(s))
                .ok_or("抖店商品 ID 无效")?;
            if let Some(dd_id) = data["doudianProductId"].as_str().map(str::trim) {
                if !dd_id.is_empty() && dd_id != product_id {
                    return Err("定位记录中的抖店商品 ID 不一致".into());
                }
            }
            if data["confirmedAt"]
                .as_str()
                .map(str::trim)
                .is_none_or(str::is_empty)
            {
                return Err("定位记录缺少确认时间".into());
            }
            if !data["detail"]
                .as_array()
                .is_some_and(|arr| !arr.is_empty())
            {
                return Err("定位记录缺少详情图列表".into());
            }

            let dir = ensure_local_store_dir(data_dir, shop, "maps")?;
            let path = dir.join(format!("{key}.json"));
            let existing = read_json_file_if_exists(&path)?;

            // 入站快照为 null 表示只准新建，校验覆盖整个旧记录。
            if let Some(expected)=input.get("bridgeExpected") {
                if existing.as_ref().unwrap_or(&Value::Null)!=expected {return Err("本机定位已变化，请重新核对".into())}
            }
            if let Some(expected_val) = input.get("expectedRecordVersion") {
                if !expected_val.is_null() {
                    let expected = expected_val
                        .as_str()
                        .map(str::trim)
                        .ok_or("本地定位记录已变化，已取消覆盖，请重新核对定位")?;
                    if !expected.is_empty() {
                        let current = existing
                            .as_ref()
                            .map(compute_record_version)
                            .unwrap_or_default();
                        if current.is_empty() || current != expected {
                            return Err("本地定位记录已变化，已取消覆盖，请重新核对定位".into());
                        }
                    }
                }
            }

            if let Some(prev) = existing.as_ref() {
                let prev_pid = prev["productId"].as_str().map(str::trim).unwrap_or("");
                if !prev_pid.is_empty() && prev_pid != product_id {
                    return Err("该工作台链接已绑定其他抖店商品 ID，禁止直接覆盖".into());
                }
            }

            let entries = std::fs::read_dir(&dir).map_err(|_| "无法扫描本机定位目录")?;
            for entry in entries {
                let entry=entry.map_err(|_|"无法核验同店定位归属")?;
                let entry_path = entry.path();
                if entry_path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let Some(stem) = entry_path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if stem.starts_with('.') || stem == key {
                    continue;
                }
                if let Some(other) = read_json_file_if_exists(&entry_path)? {
                    let other_pid = other["productId"].as_str().map(str::trim).unwrap_or("");
                    let other_dd = other["doudianProductId"].as_str().map(str::trim).unwrap_or("");
                    if other_pid == product_id || other_dd == product_id {
                        return Err("同店抖店 ID 已绑定其他商品".into());
                    }
                }
            }

            if deadline.is_some_and(|end| Instant::now()>=end){return Err("接收超时，未写入".into())}
            atomic_write_json(&path, &data)?;
            let stored = read_json_file_if_exists(&path)?.ok_or("本机定位回读失败")?;
            if stored != data {
                return Err("本地定位回读不一致".into());
            }
            let backfill = json!({
                "urlUpdated": false,
                "spuUpdated": false,
                "urlSkipped": "local-only",
                "spuSkipped": "local-only"
            });
            if input["includeBackfill"] == true {
                Ok(json!({ "stored": stored, "backfill": backfill }))
            } else {
                Ok(stored)
            }
        }
        _ => Err("未知操作".into()),
    }
}

#[cfg(test)]
fn acceptance_operator(shop: Option<&str>) -> crate::cloud_native::VerifiedNasOperator {
    let active = shop
        .filter(|s| matches!(*s, "intel" | "gigabyte" | "jonsbo"))
        .unwrap_or("intel");
    crate::cloud_native::VerifiedNasOperator {
        uid: "acceptance-operator".into(),
        workspace_id: "acceptance-workspace".into(),
        display_name: "隔离验收账号".into(),
        role: "operations".into(),
        active_shop_id: active.to_owned(),
        active_shop_name: shop_display_name(active).to_owned(),
        writable_shops: vec!["intel".into(), "gigabyte".into(), "jonsbo".into()],
        deployment_id: Some("acceptance-local".into()),
    }
}

async fn verify_formal_operator_if_needed(
    app: &tauri::AppHandle,
    target_shop: Option<&str>,
) -> Result<Option<crate::cloud_native::VerifiedNasOperator>, String> {
    if has_acceptance_channel() {
        return Ok(None);
    }
    let cloud = std::sync::Arc::clone(
        app.try_state::<std::sync::Arc<crate::cloud_native::CloudRuntime>>()
            .ok_or("工作台登录状态服务未初始化")?
            .inner(),
    );
    let shop_owned = target_shop.map(str::to_owned);
    let verified = tauri::async_runtime::spawn_blocking(move || {
        cloud.verify_nas_operator(shop_owned.as_deref())
    })
    .await
    .map_err(|_| "核验当前登录账号中断")??;
    Ok(Some(verified))
}

#[tauri::command]
pub async fn detail_lab(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    input: Value,
) -> Result<Value, Value> {
    // 旧命令继续返回字符串错误，NAS 冲突通过 Tauri 的拒绝值保留结构。
    detail_command(app,webview,input).await.map_err(detail_error)
}

fn detail_error(error:String)->Value{
    serde_json::from_str::<Value>(&error).ok().filter(|v|v["status"].is_number()&&v["code"].is_string())
        .unwrap_or(Value::String(error))
}

async fn detail_command(app:tauri::AppHandle,webview:tauri::Webview,input:Value)->Result<Value,String>{
    if webview.label() != "main" || webview.window().label() != "main" {
        return Err("仅限工作台主窗口调用".into());
    }
    let action = input["action"].as_str().unwrap_or("");
    let runtime=app.try_state::<Arc<crate::cloud_native::CloudRuntime>>().map(|s|s.inner().clone());
    let nas=runtime.filter(|c|c.nas_main()&&!(cfg!(feature="nas-acceptance")&&has_acceptance_channel()));
    if action == "runtime-info" {
        let acceptance = has_acceptance_channel();
        return Ok(json!({
            "mode": if acceptance { "acceptance" } else { "formal-local-beta" },
            "storage": if acceptance { "acceptance" } else if nas.is_some() { "nas" } else { "local" },
            "acceptance": acceptance,
            "appVersion": WORKBENCH_APP_VERSION,
        }));
    }
    if action == "bridge-reply" { return bridge::reply(&input); }
    if matches!(action,"bridge-info"|"bridge-reset") {
        let reset=action=="bridge-reset";
        return tauri::async_runtime::spawn_blocking(move||bridge::info(&app,reset)).await.map_err(|_|"读取配对信息中断")?;
    }
    if action == "cancel-reader" {
        let id = input.get("batchId").map(parse_batch_id).transpose()?;
        return Ok(READER.stop_result(id, "cancelled").await);
    }
    if action == "close-reader-batch" {
        let id = parse_batch_id(&input["batchId"])?;
        return Ok(READER.stop_result(Some(id), "closed").await);
    }

    if action=="scan-local-import-dir" {
        let shop=input["shopId"].as_str().ok_or("缺少店铺")?.to_owned();
        shop_index(&shop)?;
        verify_formal_operator_if_needed(&app,Some(&shop)).await?;
        return tauri::async_runtime::spawn_blocking(move||{
            let root=rfd::FileDialog::new().set_title("选择旧定位目录（只读）").pick_folder();
            scan_import(root,&shop)
        }).await.map_err(|_|"扫描中断")?;
    }
    // 选定正式服务后，包括拒绝、断线及未装表在内的错误都原路返回。
    if matches!(action,"read"|"read-many"|"save"|"read-preset"|"save-preset"|"relations"|"transfer-inspect"|"transfer-approve"|"transfer-takeover") {
        if let Some(cloud)=nas {
            let shop=input["shopId"].as_str().ok_or("缺少店铺")?.to_owned();
            shop_index(&shop)?;
            return tauri::async_runtime::spawn_blocking(move||{
                let actor=cloud.verify_nas_operator(Some(&shop))?;
                // 普通保存和归属接管成功后只消费提交前的那一条，保留并发到达的新回传。
                let pending=if matches!(input["action"].as_str(),Some("save"|"transfer-takeover")) {
                    bridge::review_time(&actor.uid,&input["shopId"],&input["map"]["productId"])
                } else { None };
                let result=nas_execute(&move|a,p,b|cloud.detail_request(a,p,b),&actor,&input)?;
                if let Some(time)=pending {
                    bridge::clear_at(&actor.uid,&input["shopId"],&input["map"]["productId"],Some(time));
                }
                Ok(result)
            }).await.map_err(|_|"定位服务中断")?;
        }
    }
    if action == "read-many" {
        // 验收管道没有本机库权限，交由前端沿旧管道串行读取。
        if has_acceptance_channel() {
            return Err("验收服务不支持批量定位读取".into());
        }
        return read_many(&input, |shop| async move {
            verify_formal_operator_if_needed(&app, Some(&shop)).await?.ok_or("请先登录")?;
            Ok(app.try_state::<DetailLabDataDir>().ok_or("本机数据目录未初始化")?.0.clone())
        }).await;
    }

    // 正式模式下，所有业务读写、采集与换图操作均实时核验登录账号及目标店铺写权限。
    let requested_shop = input["shopId"].as_str().map(str::trim).filter(|s| !s.is_empty());
    if let Some(s) = requested_shop {
        shop_index(s)?;
    }
    let op=verify_formal_operator_if_needed(&app, requested_shop).await?;
    if action=="bridge-pending" {
        let actor=op.ok_or("请先登录")?;
        let shop=requested_shop.ok_or("请选择店铺")?;
        if input["all"]==true {
            // 防止异步切号或切店时将另一操作人的队列带回旧窗口。
            if input["accountUid"]!=actor.uid || actor.active_shop_id!=shop || !actor.writable_shops.iter().any(|id|id==shop) {
                return Err("账号、店铺或权限已变化，请重新打开".into());
            }
            return bridge::pending_snapshot(&actor.uid,shop);
        }
        return bridge::pending(&actor.uid,shop);
    }

    if action == "open-reader-batch" {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return open_batch(&READER, root, &input, BATCH_IDLE, reader_command);
    }
    if action == "replace-stage-asset" {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return tauri::async_runtime::spawn_blocking(move || stage_replace_asset(&root, &input))
            .await
            .map_err(|_| "暂存图片任务中断")?;
    }
    if action == "replace-pick-external-folder" {
        // 仅本特性的主窗口，沿用上方实时店铺权限校验；目录只能来自系统选择器。
        let shop = input["shopId"].as_str().ok_or("缺少店铺")?;
        shop_index(shop)?;
        let shop = shop.to_owned();
        return tauri::async_runtime::spawn_blocking(move || {
            let Some(folder) = rfd::FileDialog::new()
                .set_title("选择正式工作台导出的图片文件夹")
                .pick_folder()
            else {
                return Ok(json!({ "cancelled": true }));
            };
            scan_and_register_external_folder(&folder, &shop)
        })
        .await
        .map_err(|_| "选择图片文件夹中断")?;
    }
    if action == "replace-stage-external-asset" {
        request_shop(&input)?;
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return tauri::async_runtime::spawn_blocking(move || {
            stage_external_replace_asset(&root, &input)
        })
        .await
        .map_err(|_| "读取外部图片中断")?;
    }
    if action == "replace-cleanup-staging" {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return tauri::async_runtime::spawn_blocking(move || cleanup_replace_staging(&root, &input))
            .await
            .map_err(|_| "清理暂存目录中断")?;
    }
    if action == "replace-reconcile" {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return replace_reconcile(&READER, &root, input, reader_command).await;
    }
    if action == "replace-takeover" {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        let emit_webview = webview.clone();
        return replace_takeover_with_progress(
            &READER,
            &root,
            input,
            reader_command,
            move |payload| {
                let _ = emit_webview.emit("detail-replace-progress", &payload);
            },
        )
        .await;
    }
    if action == "replace-read-intents" {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return tauri::async_runtime::spawn_blocking(move || read_replace_intents(&root, &input))
            .await
            .map_err(|_| "读取提交凭证中断")?;
    }
    if action == "replace-clear-intent" {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return tauri::async_runtime::spawn_blocking(move || clear_replace_intent(&root, &input))
            .await
            .map_err(|_| "清理提交凭证中断")?;
    }
    if matches!(
        action,
        "manual"
            | "manual-maintain"
            | "manual-publish"
            | "background"
            | "mock"
            | "login"
            | "probe-login"
    ) {
        let root = std::env::current_exe()
            .map_err(|_| "程序目录不可用")?
            .parent()
            .ok_or("缺少目录")?
            .to_owned();
        return read_product(&READER, &root, input, PROBE_LIMIT, reader_command).await;
    }

    // 定位与预设操作：验收模式沿用本机验收管道，隔离离线模式落盘本机 data/detail-lab 原子存储。
    if !matches!(
        action,
        "save" | "read" | "relations" | "read-preset" | "save-preset" | "transfer-inspect" | "transfer-approve" | "transfer-takeover"
    ) {
        return Err("未知操作".into());
    }
    request_shop(&input)?;
    if input.to_string().len() > LIMIT {
        return Err("数据超过 2 MiB".into());
    }
    if !has_acceptance_channel() {
        if action.starts_with("transfer-") {return Err("接管必须在线核验".into());}
        let data_dir = app
            .try_state::<DetailLabDataDir>()
            .ok_or("本机数据目录未初始化")?
            .0
            .clone();
        return tauri::async_runtime::spawn_blocking(move || {
            let result=local_store_execute(&data_dir,&input)?;
            if input["action"]=="save" {
                if let Some(actor)=op{bridge::clear_review(&actor.uid,&input["shopId"],&input["map"]["productId"]);}
            }
            Ok(result)
        }).await.map_err(|_| "本机定位存储任务中断")?;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    CHANNEL
        .lock()
        .map_err(|_| "测试服务不可用")?
        .as_ref()
        .ok_or("未连接测试服务")?
        .send((input, tx))
        .map_err(|_| "测试库管道已关闭")?;
    let response = tokio::time::timeout(Duration::from_secs(10), rx)
        .await
        .map_err(|_| "测试库响应超时，请回读核实")?
        .map_err(|_| "测试服务异常退出")?;
    if response["ok"] != true {
        return Err(response["error"]
            .as_str()
            .unwrap_or("定位操作失败")
            .to_owned());
    }
    Ok(response["value"].clone())
}

fn probe_has_profile(root: &Path, shop: &str) -> Result<bool, String> {
    // 每层都拒绝链接和 Windows junction，避免探测重定向后的真实会话目录。
    let mut path = root.to_owned();
    for part in ["reader", "LabData", &format!("shop-{shop}")] {
        path.push(part);
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(_) => return Err("店铺会话目录不可用".into()),
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err("店铺会话目录不能是目录链接".into());
            }
        }
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err("店铺会话目录无效".into());
        }
    }
    Ok(true)
}

fn request_shop(input: &Value) -> Result<(&str, usize), String> {
    let shop = input["shopId"].as_str().ok_or("缺少店铺")?;
    input["workbenchProductId"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() < 256)
        .ok_or("缺少工作台链接键")?;
    Ok((shop, shop_index(shop)?))
}

fn shop_index(shop: &str) -> Result<usize, String> {
    match shop {
        "intel" => Ok(0),
        "gigabyte" => Ok(1),
        "jonsbo" => Ok(2),
        _ => Err("店铺无效".into()),
    }
}

fn parse_batch_id(value: &Value) -> Result<uuid::Uuid, String> {
    value
        .as_str()
        .and_then(|text| uuid::Uuid::parse_str(text).ok())
        .ok_or("批次身份无效".into())
}

struct BatchHandle {
    id: uuid::Uuid,
    shop: String,
    mock: bool,
    jobs: async_mpsc::Sender<BatchJob>,
    slot: std::sync::Arc<Semaphore>,
}

type BatchJob = (
    Value,
    oneshot::Sender<Result<Value, String>>,
    OwnedSemaphorePermit,
);

fn open_batch(
    state: &'static ReaderState,
    root: PathBuf,
    input: &Value,
    idle: Duration,
    build: impl FnOnce(&Path, bool) -> Command,
) -> Result<Value, String> {
    let shop = input["shopId"].as_str().ok_or("缺少店铺")?;
    let mock = match input.get("mode") {
        None => false,
        Some(mode) if mode == "background" => false,
        Some(mode) if mode == "mock" => true,
        _ => return Err("无效的后台批次模式".into()),
    };
    let index = shop_index(shop)? + if mock { 3 } else { 0 };
    let reader = state.busy.try_lock().map_err(|_| READER_BUSY)?;
    let profile = state.profiles[index].try_lock().map_err(|_| READER_BUSY)?;
    let (run, signal) = HiddenRun::register(state);
    let id = run.id;
    let (jobs, receiver) = async_mpsc::channel(1);
    *state.batch.lock().unwrap() = Some(BatchHandle {
        id,
        shop: shop.to_owned(),
        mock,
        jobs,
        slot: std::sync::Arc::new(Semaphore::new(1)),
    });
    tauri::async_runtime::spawn(run_batch(
        build(&root, true),
        idle,
        receiver,
        run,
        signal,
        reader,
        profile,
    ));
    Ok(json!({"batchId": id.to_string(), "idleTtlMs": idle.as_millis() as u64}))
}

async fn read_batch(
    state: &'static ReaderState,
    id: uuid::Uuid,
    shop: &str,
    mock: bool,
    input: Value,
) -> Result<Value, String> {
    if input.to_string().len() > LIMIT - 128 {
        return Err("数据超过 2 MiB".into());
    }
    let (reply, response) = oneshot::channel();
    {
        let batch = state.batch.lock().unwrap();
        let handle = batch
            .as_ref()
            .filter(|batch| batch.id == id)
            .ok_or("后台批次已结束，请重新开启")?;
        if handle.shop != shop || handle.mock != mock {
            return Err("后台批次与店铺或读取模式不符".into());
        }
        let permit = handle
            .slot
            .clone()
            .try_acquire_owned()
            .map_err(|_| READER_BUSY)?;
        handle
            .jobs
            .try_send((input, reply, permit))
            .map_err(|_| "后台批次已结束，请重新开启")?;
    }
    response.await.map_err(|_| "后台批次已结束，请重新开启")?
}

struct BatchProcess {
    process: Child,
    input: AsyncInput,
    output: AsyncReader<AsyncOutput>,
}

impl BatchProcess {
    fn spawn(cmd: &mut Command) -> Result<Self, String> {
        let mut process = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动配套 WebView2")?;
        let input = process.stdin.take().ok_or("读取器管道不可用")?;
        let output = AsyncReader::new(process.stdout.take().ok_or("读取器管道不可用")?);
        Ok(Self {
            process,
            input,
            output,
        })
    }

    async fn read(
        &mut self,
        id: uuid::Uuid,
        sequence: u64,
        mut request: Value,
    ) -> Result<Value, String> {
        request["readerBatchId"] = json!(id.to_string());
        request["sequence"] = json!(sequence);
        self.input
            .write_all(format!("{request}\n").as_bytes())
            .await
            .map_err(|_| "无法传递链接")?;
        self.input.flush().await.map_err(|_| "无法传递链接")?;
        let mut output = Vec::new();
        (&mut self.output)
            .take(LIMIT as u64 + 1)
            .read_until(b'\n', &mut output)
            .await
            .map_err(|_| "读取器异常退出")?;
        if output.len() > LIMIT || output.last() != Some(&b'\n') {
            return Err("读取器批次回包缺失或过大".into());
        }
        let frame: Value = serde_json::from_slice(&output).map_err(|_| "读取器批次回包无效")?;
        if frame["sequence"] != sequence || !frame["value"].is_object() {
            return Err("读取器批次回包身份不符".into());
        }
        interpret_result(frame["value"].clone())
    }

    async fn close(self) -> Result<(Option<u64>, bool), String> {
        let Self {
            mut process,
            input,
            mut output,
        } = self;
        let active = process
            .try_wait()
            .map_err(|_| "无法核验读取器退出")?
            .is_none();
        let start = Instant::now();
        // 先断本批次的 stdin，同步排空剩余回包，避免旧进程卡在写管道而无法正常刷盘。
        drop(input);
        let _ = tokio::io::copy(&mut output, &mut tokio::io::sink()).await;
        let exit = process.wait().await.map_err(|_| "无法核验读取器退出")?;
        Ok((
            active.then(|| start.elapsed().as_millis() as u64),
            exit.success(),
        ))
    }
}

async fn run_batch(
    mut cmd: Command,
    idle: Duration,
    mut jobs: async_mpsc::Receiver<BatchJob>,
    run: HiddenRun<'static>,
    mut signal: oneshot::Receiver<CancelAck>,
    reader: MutexGuard<'static, ()>,
    profile: MutexGuard<'static, ()>,
) {
    let mut process = None;
    let mut sequence = 0;
    let mut ack = None;
    let mut terminal = None;
    loop {
        let job = {
            let mut receive = pin!(tokio::time::timeout(idle, jobs.recv()));
            poll_fn(|cx| {
                if let Poll::Ready(stop) = Pin::new(&mut signal).poll(cx) {
                    ack = stop.ok();
                    return Poll::Ready(None);
                }
                receive
                    .as_mut()
                    .poll(cx)
                    .map(|result| result.ok().flatten())
            })
            .await
        };
        let Some((request, reply, permit)) = job else {
            break;
        };
        sequence += 1;
        let result = {
            let mut io = pin!(tokio::time::timeout(READ_LIMIT, async {
                if process.is_none() {
                    process = Some(BatchProcess::spawn(&mut cmd)?);
                }
                process
                    .as_mut()
                    .unwrap()
                    .read(run.id, sequence, request)
                    .await
            }));
            poll_fn(|cx| {
                if let Poll::Ready(stop) = Pin::new(&mut signal).poll(cx) {
                    ack = stop.ok();
                    return Poll::Ready(Ok(json!({"cancelled":true})));
                }
                io.as_mut()
                    .poll(cx)
                    .map(|result| result.unwrap_or_else(|_| Err("后台读取超时，请手动查看".into())))
            })
            .await
        };
        let finished = ack.is_some()
            || result.as_ref().map_or(true, |value| {
                value["errorCode"].is_string() || value["cancelled"] == true
            });
        if finished {
            if ack.is_some() {
                terminal = Some((reply, result, permit));
            } else {
                // 登录或读取异常立即回传。显式关闭仍会等到旧进程退出再回执。
                jobs.close();
                drop(permit);
                let _ = reply.send(result.map(|mut value| {
                    value["batchClosed"] = json!(true);
                    value
                }));
            }
            break;
        }
        drop(permit);
        let _ = reply.send(result);
    }
    jobs.close();
    let exit = match process {
        Some(process) => process.close().await,
        None => Ok((None, true)),
    };
    drop(run);
    // 只在已确认退出再释放本店目录。收尾失败时避免新读取器接管仍在释放的配置目录。
    if exit.is_err() {
        std::mem::forget(profile);
    } else {
        drop(profile);
    }
    drop(reader);
    let ack = ack.or_else(|| signal.try_recv().ok());
    if let (Some(ack), Ok((exit, true))) = (ack, &exit) {
        let _ = ack.send(*exit);
    }
    if let Some((reply, result, permit)) = terminal {
        drop(permit);
        let result = result.and_then(|mut value| {
            value["batchClosed"] = json!(true);
            let (elapsed, clean) = exit?;
            if !clean {
                return Err("读取器有序退出失败".into());
            }
            if let Some(ms) = elapsed {
                value["batchExitMs"] = json!(ms);
            }
            Ok(value)
        });
        let _ = reply.send(result);
    }
}

async fn read_product(
    state: &'static ReaderState,
    root: &Path,
    mut input: Value,
    probe_limit: Duration,
    build: impl FnOnce(&Path, bool) -> Command,
) -> Result<Value, String> {
    let action = input["action"].as_str().unwrap_or("").to_owned();
    let action = action.as_str();
    let (shop, index) = request_shop(&input)?;
    let probe = action == "probe-login";
    // 探测不依赖商品 ID，空值只对探测接受 JSON null。
    let id = match input.get("doudianProductId") {
        None => "",
        Some(Value::Null) if probe => "",
        Some(value) => value.as_str().ok_or("请核对抖店商品 ID")?,
    };
    let allow_empty = probe || matches!(action, "manual-publish" | "login");
    if !(allow_empty && id.is_empty()) && !digits(id) {
        return Err("请核对抖店商品 ID".into());
    }
    validate_manual_context(&input, action)?;
    let batch_id = input.get("batchId").map(parse_batch_id).transpose()?;
    if let Some(id) = batch_id {
        if !matches!(action, "background" | "mock") {
            return Err("批次仅用于隐藏读取".into());
        }
        return read_batch(state, id, shop, action == "mock", input.clone()).await;
    }
    if probe && !probe_has_profile(root, shop)? {
        return Ok(json!({ "logged": false, "hasProfile": false }));
    }
    input.as_object_mut().unwrap().remove("readerBatchId");
    input.as_object_mut().unwrap().remove("sequence");
    let request = format!("{input}\n");
    if request.len() - 1 > LIMIT {
        return Err("数据超过 2 MiB".into());
    }
    let busy = || {
        if probe {
            Ok(json!({ "busy": true, "hasProfile": true }))
        } else {
            Err(READER_BUSY.into())
        }
    };
    let Ok(reader) = state.busy.try_lock() else {
        return busy();
    };
    let mock = action == "mock";
    let Ok(profile) = state.profiles[index + if mock { 3 } else { 0 }].try_lock() else {
        return busy();
    };
    let hidden = probe || action == "background" || mock;
    let mut cmd = build(root, hidden);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if hidden {
        let (run, signal) = if mock {
            // 隔离模拟没有取消通道，异步读等待期间也不轮询已关闭的接收端。
            (None, None)
        } else {
            let (run, signal) = HiddenRun::register(state);
            (Some(run), Some(signal))
        };
        let timeout = if probe { probe_limit } else { READ_LIMIT };
        // 任务持有本次管道和占位，调用方的等待与有序退场互不影响。
        return tauri::async_runtime::spawn(run_hidden(
            cmd, request, probe, timeout, run, signal, reader, profile,
        ))
        .await
        .map_err(|_| "读取器异常退出")?;
    }

    let mut child = cmd.spawn().map_err(|_| "无法启动配套 WebView2")?;
    let mut pipe = child.stdin.take().ok_or("读取器管道不可用")?;
    pipe.write_all(request.as_bytes())
        .await
        .map_err(|_| "无法传递链接")?;
    // 手动窗口独立运行，关闭主窗或调用 cancel-reader 不会关闭用户的页面。
    drop(pipe);
    let output = child
        .wait_with_output()
        .await
        .map_err(|_| "读取器异常退出")?;
    reader_result(&output.stdout)
}

fn validate_manual_context(input: &Value, action: &str) -> Result<(), String> {
    const MAX_NAME: usize = 512;
    const MAX_ROWS: usize = 4096;
    const FIELDS: [&str; 4] = [
        "workbenchName",
        "expectedSkuIds",
        "skippedBlankCount",
        "takenProducts",
    ];
    if !matches!(action, "manual-publish" | "manual-maintain") {
        return if FIELDS.iter().any(|key| input.get(key).is_some()) {
            Err("校验上下文仅用于手动抖店窗口".into())
        } else {
            Ok(())
        };
    }
    // 只接受有界字符串和数组，空 SKU 占位原样透传。
    let name_ok = |value: &Value| {
        value.as_str().is_some_and(|name| {
            name.chars().count() <= MAX_NAME && !name.chars().any(char::is_control)
        })
    };
    if input
        .get("workbenchName")
        .is_some_and(|value| !name_ok(value))
    {
        return Err("工作台商品名称无效".into());
    }
    let mut blank = 0;
    if let Some(value) = input.get("expectedSkuIds") {
        let ids = value
            .as_array()
            .filter(|ids| ids.len() <= MAX_ROWS)
            .ok_or("工作台 SKU 列表无效")?;
        for id in ids {
            match id.as_str() {
                Some("") => blank += 1,
                Some(id) if digits(id) => {}
                _ => return Err("工作台 SKU 无效".into()),
            }
        }
    }
    if input
        .get("skippedBlankCount")
        .is_some_and(|value| !value.as_u64().is_some_and(|count| count <= blank))
    {
        return Err("已跳过的空 SKU 数量无效".into());
    }
    if let Some(value) = input.get("takenProducts") {
        let products = value
            .as_array()
            .filter(|items| items.len() <= MAX_ROWS)
            .ok_or("本店已占用商品列表无效")?;
        if products.iter().any(|item| {
            !item.as_object().is_some_and(|fields| {
                fields.len() == 2
                    && fields.get("id").and_then(Value::as_str).is_some_and(digits)
                    && fields.get("name").is_some_and(name_ok)
            })
        }) {
            return Err("本店已占用商品无效".into());
        }
    }
    Ok(())
}

async fn run_hidden(
    mut cmd: Command,
    request: String,
    probe: bool,
    timeout: Duration,
    run: Option<HiddenRun<'static>>,
    mut signal: Option<oneshot::Receiver<CancelAck>>,
    reader: MutexGuard<'static, ()>,
    profile: MutexGuard<'static, ()>,
) -> Result<Value, String> {
    let mut child = None;
    let mut control = None;
    let mut stdout = None;
    let mut ack = None;
    let result = {
        let mut io = pin!(async {
            let process = child.insert(cmd.spawn().map_err(|_| "无法启动配套 WebView2")?);
            let pipe = control.insert(process.stdin.take().ok_or("读取器管道不可用")?);
            pipe.write_all(request.as_bytes())
                .await
                .map_err(|_| "无法传递链接")?;
            pipe.flush().await.map_err(|_| "无法传递链接")?;
            let output_pipe = stdout.insert(AsyncReader::new(
                process.stdout.take().ok_or("读取器管道不可用")?,
            ));
            let mut output = Vec::new();
            output_pipe
                .take(LIMIT as u64 + 1)
                .read_until(b'\n', &mut output)
                .await
                .map_err(|_| "读取器异常退出")?;
            reader_result(output.strip_suffix(b"\n").unwrap_or(&output))
        });
        tokio::time::timeout(
            timeout,
            poll_fn(|cx| {
                if let Some(receiver) = signal.as_mut() {
                    match Pin::new(receiver).poll(cx) {
                        Poll::Ready(Ok(receipt)) => {
                            ack = Some(receipt);
                            return Poll::Ready(None);
                        }
                        Poll::Ready(Err(_)) => signal = None,
                        Poll::Pending => {}
                    }
                }
                io.as_mut().poll(cx).map(Some)
            }),
        )
        .await
    };
    drop(control);
    // 摘除登记后再取一次回执，兼顾读取结果和取消命令同时到达的情况。
    drop(run);
    let ack = ack.or_else(|| signal.and_then(|mut receiver| receiver.try_recv().ok()));
    if let Some(mut child) = child {
        if !matches!(child.try_wait(), Ok(Some(_))) {
            // 第一行即可回传。管道和店铺目录锁留给后台收尾，避免新窗口接管刷盘中的目录。
            tauri::async_runtime::spawn(async move {
                if let Some(mut output) = stdout {
                    let _ = tokio::io::copy(&mut output, &mut tokio::io::sink()).await;
                }
                if child.wait().await.is_err() {
                    // 无法确认旧进程退出时，停用该会话目录直到工作台退出。
                    std::mem::forget(profile);
                }
            });
        }
    }
    drop(reader);
    if let Some(ack) = ack {
        let _ = ack.send(None);
        return Ok(json!({ "cancelled": true }));
    }
    match result {
        Ok(Some(result)) => result,
        _ if probe => Ok(json!({ "logged": false, "hasProfile": true })),
        _ => Err("后台读取超时，请手动查看".into()),
    }
}

fn valid_staging_file_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 120 || name.contains("..") {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    if !(lower.ends_with(".png") || lower.ends_with(".jpg") || lower.ends_with(".jpeg")) {
        return false;
    }
    name.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & 0x400) != 0 {
            return true;
        }
    }
    false
}

fn ensure_non_symlink_dir(path: &Path) -> Result<(), String> {
    if path.exists() {
        let meta = std::fs::symlink_metadata(path).map_err(|_| "暂存目录不可访问")?;
        if !meta.file_type().is_dir() || is_reparse_or_symlink(&meta) {
            return Err("暂存目录不能是符号链接或目录联接".into());
        }
    } else {
        std::fs::create_dir_all(path).map_err(|_| "无法创建暂存目录")?;
        let meta = std::fs::symlink_metadata(path).map_err(|_| "暂存目录校验失败")?;
        if !meta.file_type().is_dir() || is_reparse_or_symlink(&meta) {
            return Err("暂存目录不能是符号链接或目录联接".into());
        }
    }
    Ok(())
}

fn staging_job_dir(root: &Path, job_id: uuid::Uuid) -> Result<PathBuf, String> {
    let reader_dir = root.join("reader");
    let lab_data = reader_dir.join("LabData");
    let staging_root = lab_data.join("replace-staging");
    ensure_non_symlink_dir(&reader_dir)?;
    ensure_non_symlink_dir(&lab_data)?;
    ensure_non_symlink_dir(&staging_root)?;
    Ok(staging_root.join(job_id.to_string()))
}

fn intents_root_dir(root: &Path) -> Result<PathBuf, String> {
    let reader_dir = root.join("reader");
    let lab_data = reader_dir.join("LabData");
    let intents_root = lab_data.join("replace-intents");
    ensure_non_symlink_dir(&reader_dir)?;
    ensure_non_symlink_dir(&lab_data)?;
    ensure_non_symlink_dir(&intents_root)?;
    Ok(intents_root)
}

fn intent_file_path(root: &Path, shop: &str, job_id: uuid::Uuid) -> Result<PathBuf, String> {
    shop_index(shop)?;
    let dir = intents_root_dir(root)?;
    Ok(dir.join(format!("intent-{shop}-{job_id}.json")))
}

fn read_replace_intents(root: &Path, input: &Value) -> Result<Value, String> {
    let shop = input["shopId"].as_str().ok_or("缺少店铺")?;
    shop_index(shop)?;
    let dir = intents_root_dir(root)?;
    let prefix = format!("intent-{shop}-");
    let mut intents: Vec<Value> = Vec::new();
    let entries = std::fs::read_dir(&dir).map_err(|_| "无法读取提交凭证目录")?;
    // 人工接管必须能证明本机凭证可读。旧任务列表仍允许显示其余完好的凭证。
    let strict=input["strict"]==true;
    for entry in entries {
        let entry=match entry { Ok(v)=>v,Err(_) if strict=>return Err("读取提交凭证失败".into()),Err(_)=>continue };
        let name=entry.file_name();
        let text=name.to_string_lossy();
        if !text.starts_with(&prefix) || !text.ends_with(".json") { continue; }
        let job=&text[prefix.len()..text.len()-5];
        let load=||->Option<Value>{
            if uuid::Uuid::parse_str(job).ok()?.to_string()!=job {return None;}
            let path=entry.path();
            let meta=std::fs::symlink_metadata(&path).ok()?;
            if !meta.file_type().is_file()||is_reparse_or_symlink(&meta)||meta.len()>LIMIT as u64 {return None;}
            let mut val:Value=serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
            if val["schema"]!="doudian.replace-intent.v1"||val["shopId"]!=shop {return None;}
            val.as_object_mut()?.insert("jobId".into(),Value::String(job.to_owned()));
            Some(val)
        };
        if let Some(val)=load(){intents.push(val);}
        else if strict {return Err("提交凭证内容不完整，禁止接管".into());}
    }
    intents.sort_by(|a, b| {
        let ta = a["exposedAt"].as_str().unwrap_or("");
        let tb = b["exposedAt"].as_str().unwrap_or("");
        tb.cmp(ta)
    });
    Ok(json!({ "intents": intents }))
}

fn clear_replace_intent(root: &Path, input: &Value) -> Result<Value, String> {
    let shop = input["shopId"].as_str().ok_or("缺少店铺")?;
    shop_index(shop)?;
    let wb_pid = input["workbenchProductId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let job_id = input.get("jobId").and_then(|v| {
        v.as_str()
            .filter(|s| !s.trim().is_empty())
            .and_then(|s| uuid::Uuid::parse_str(s).ok())
    });
    let cutoff = match input.get("clearOlderThan") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_str().map(str::trim) {
            Some("") => None,
            Some(ts) => Some(
                chrono::DateTime::parse_from_rfc3339(ts)
                    .map(|dt| dt.with_timezone(&chrono::Utc))
                    .map_err(|_| "无效的清理时间边界")?,
            ),
            None => return Err("无效的清理时间边界".into()),
        },
    };
    if job_id.is_none() && (wb_pid.is_none() || cutoff.is_none()) {
        return Err("缺少有效的凭证 jobId，或缺少工作台商品键与合法时间边界".into());
    }
    let mut cleared = 0usize;
    if let Some(jid) = job_id {
        let path = intent_file_path(root, shop, jid)?;
        if path.exists() {
            let meta = std::fs::symlink_metadata(&path).map_err(|_| "凭证文件不可访问")?;
            if !meta.file_type().is_file() || is_reparse_or_symlink(&meta) {
                return Err("凭证文件类型无效或为符号链接".into());
            }
            std::fs::remove_file(&path).map_err(|_| "删除提交凭证失败")?;
            cleared += 1;
        }
    }
    // 仅当调用方显式携带合法 RFC3339 clearOlderThan 且提供 workbenchProductId 时，才清理同店同商品下更早的历史残留凭证；
    // 缺失 exposedAt、格式非法或 exposedAt > clearOlderThan 的更新凭证严禁删除。
    if let (Some(target_pid), Some(cutoff_utc)) = (wb_pid, cutoff) {
        let dir = intents_root_dir(root)?;
        let prefix = format!("intent-{shop}-");
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if !name_str.starts_with(&prefix) || !name_str.ends_with(".json") {
                    continue;
                }
                let job_part = &name_str[prefix.len()..name_str.len() - 5];
                let Ok(parsed_uuid) = uuid::Uuid::parse_str(job_part) else { continue };
                if parsed_uuid.to_string() != job_part {
                    continue;
                }
                let path = entry.path();
                let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
                if !meta.file_type().is_file() || is_reparse_or_symlink(&meta) || meta.len() > LIMIT as u64 {
                    continue;
                }
                if let Ok(bytes) = std::fs::read(&path) {
                    if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                        if val["schema"].as_str() == Some("doudian.replace-intent.v1")
                            && val["shopId"].as_str() == Some(shop)
                            && val["workbenchProductId"].as_str() == Some(target_pid)
                        {
                            let Some(exposed_str) = val["exposedAt"].as_str().map(str::trim) else {
                                continue;
                            };
                            let Ok(exposed_dt) = chrono::DateTime::parse_from_rfc3339(exposed_str) else {
                                continue;
                            };
                            if exposed_dt.with_timezone(&chrono::Utc) <= cutoff_utc {
                                std::fs::remove_file(&path).map_err(|_| "删除同链历史提交凭证失败")?;
                                cleared += 1;
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(json!({ "cleared": true, "count": cleared }))
}

fn stage_replace_asset(root: &Path, input: &Value) -> Result<Value, String> {
    request_shop(input)?;
    let job_id = parse_batch_id(&input["jobId"])?;
    let file_name = input["fileName"]
        .as_str()
        .filter(|s| valid_staging_file_name(s))
        .ok_or("暂存图片文件名无效")?;
    let expected_sha = input["sha256"]
        .as_str()
        .filter(|s| valid_sha256_hex(s))
        .ok_or("缺少有效 SHA-256 摘要")?;
    let b64 = input["base64"].as_str().ok_or("缺少图片数据")?;
    if b64.len() > 7 * 1024 * 1024 {
        return Err("图片超过 5MB 上限".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| "图片 Base64 解码失败")?;
    if bytes.is_empty() || bytes.len() >= STAGING_IMAGE_LIMIT {
        return Err("图片为空或达到/超过 5MB 上限".into());
    }
    let is_png = bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let is_jpeg = bytes.starts_with(&[0xFF, 0xD8, 0xFF]);
    if !is_png && !is_jpeg {
        return Err("暂存图片必须是合法 PNG 或 JPEG 文件".into());
    }
    let actual_sha = format!("{:x}", Sha256::digest(&bytes));
    if actual_sha != expected_sha {
        return Err("暂存图片 SHA-256 校验不一致，已拒绝落盘".into());
    }
    let dir = external::internal_dir(root, job_id)?;
    let dest = dir.join(file_name);
    if dest.exists() {
        let meta = std::fs::symlink_metadata(&dest).map_err(|_| "暂存文件状态异常")?;
        if !meta.file_type().is_file() || is_reparse_or_symlink(&meta) {
            return Err("暂存目标不能是符号链接或目录".into());
        }
    }
    std::fs::write(&dest, &bytes).map_err(|_| "暂存图片写入失败")?;
    Ok(json!({
        "ok": true,
        "fileName": file_name,
        "sha256": actual_sha,
        "bytes": bytes.len()
    }))
}

fn parse_image_dimensions(bytes: &[u8]) -> Option<(u32, u32, &'static str)> {
    // PNG: 8-byte signature + IHDR chunk (length 13 + "IHDR" + 4-byte width + 4-byte height)
    if bytes.len() >= 29
        && bytes[8..12] == 13u32.to_be_bytes()
        && bytes[26] == 0 && bytes[27] == 0 && bytes[28] <= 1
        && matches!((bytes[25],bytes[24]), (0,1|2|4|8|16)|(2|4|6,8|16)|(3,1|2|4|8))
        && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
        && &bytes[12..16] == b"IHDR"
    {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h, "image/png"));
        }
        return None;
    }
    // JPEG: SOI (FF D8) + scan markers until SOF0..SOF15 (excluding DHT C4, JPG C8, DAC CC)
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut i = 2usize;
        while i + 1 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xFF {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if marker == 0x00 || marker == 0x01 || (0xD0..=0xD9).contains(&marker) {
                if marker == 0xD9 {
                    break;
                }
                continue;
            }
            if i + 1 >= bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            let is_sof = matches!(
                marker,
                0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
            );
            if is_sof {
                if seg_len >= 11 && bytes[i+7] > 0 && seg_len == 8 + 3 * bytes[i+7] as usize {
                    let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
                    let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                    if w > 0 && h > 0 {
                        return Some((w, h, "image/jpeg"));
                    }
                }
                return None;
            }
            i += seg_len;
        }
    }
    None
}

fn cleanup_replace_staging(root: &Path, input: &Value) -> Result<Value, String> {
    let job_id = parse_batch_id(&input["jobId"])?;
    let mut cur = root.to_owned();
    for part in ["reader", "LabData", "replace-staging"] {
        cur.push(part);
        if !cur.exists() {
            return Ok(json!({ "ok": true }));
        }
        let meta = std::fs::symlink_metadata(&cur).map_err(|_| "暂存父目录不可访问")?;
        if !meta.file_type().is_dir() || is_reparse_or_symlink(&meta) {
            return Err("暂存父目录存在符号链接或目录联接，已拒绝清理".into());
        }
    }
    let dir = cur.join(job_id.to_string());
    external::cleanup(job_id, input, &dir)?;
    Ok(json!({ "ok": true }))
}

async fn replace_reconcile<F>(
    state: &'static ReaderState,
    root: &Path,
    mut input: Value,
    build: F,
) -> Result<Value, String>
where
    F: Fn(&Path, bool) -> Command,
{
    let (_shop, index) = request_shop(&input)?;
    let id = input["doudianProductId"]
        .as_str()
        .filter(|s| digits(s))
        .ok_or("请核对抖店商品 ID")?;
    if id.is_empty() {
        return Err("缺少抖店商品 ID".into());
    }
    input.as_object_mut().unwrap().remove("readerBatchId");
    input.as_object_mut().unwrap().remove("sequence");
    let request = format!("{input}\n");
    if request.len() - 1 > LIMIT {
        return Err("数据超过 2 MiB".into());
    }
    let Ok(reader) = state.busy.try_lock() else {
        return Err(READER_BUSY.into());
    };
    let Ok(profile) = state.profiles[index].try_lock() else {
        return Err(READER_BUSY.into());
    };
    let mut cmd = build(root, true);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let (run, signal) = HiddenRun::register(state);
    tauri::async_runtime::spawn(run_hidden(
        cmd,
        request,
        false,
        READ_LIMIT,
        Some(run),
        Some(signal),
        reader,
        profile,
    ))
    .await
    .map_err(|_| "只读核对进程异常退出")?
}

fn validate_replace_takeover_target(input: &Value) -> Result<(&str, usize, String, bool), String> {
    let (shop, index) = request_shop(input)?;
    let id = input["doudianProductId"]
        .as_str()
        .filter(|s| digits(s))
        .ok_or("请核对抖店商品 ID")?
        .to_owned();
    if input.get("mock").and_then(Value::as_bool) == Some(true) {
        return Err("真机换图禁止模拟模式".into());
    }
    if input["submitMode"].as_str() != Some("manual-takeover") {
        return Err("当前仅允许受控接管模式（manual-takeover），拒绝其他提交模式".into());
    }
    let auto_publish = match input.get("autoPublish") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(v)) => *v,
        Some(_) => return Err("autoPublish 参数必须为布尔值".into()),
    };
    Ok((shop, index, id, auto_publish))
}

#[cfg(test)]
async fn replace_takeover<F>(
    state: &'static ReaderState,
    root: &Path,
    input: Value,
    build: F,
) -> Result<Value, String>
where
    F: Fn(&Path, bool) -> Command,
{
    replace_takeover_with_progress(state, root, input, build, |_| {}).await
}

async fn replace_takeover_with_progress<F, P>(
    state: &'static ReaderState,
    root: &Path,
    mut input: Value,
    build: F,
    mut on_progress: P,
) -> Result<Value, String>
where
    F: Fn(&Path, bool) -> Command,
    P: FnMut(Value),
{
    let (shop, index, _id, auto_publish) = validate_replace_takeover_target(&input)?;
    let shop = shop.to_owned();
    let job_id = parse_batch_id(&input["jobId"])?;
    let job_id_str = job_id.to_string();
    external::check_job(job_id, &input)?;
    let staging_dir = staging_job_dir(root, job_id)?;
    let validate_ops = |key: &str| -> Result<usize, String> {
        let Some(arr) = input.get(key).and_then(Value::as_array) else {
            return Ok(0);
        };
        if arr.len() > 50 {
            return Err("单链换图指令数量超限".into());
        }
        for op in arr {
            let fname = op["fileName"]
                .as_str()
                .filter(|s| valid_staging_file_name(s))
                .ok_or("换图指令包含非法文件名")?;
            let sha = op["sha256"]
                .as_str()
                .filter(|s| valid_sha256_hex(s))
                .ok_or("换图指令缺少有效 SHA-256")?;
            let path = staging_dir.join(fname);
            let meta = std::fs::symlink_metadata(&path).map_err(|_| "找不到对应暂存图片文件")?;
            if !meta.file_type().is_file() || is_reparse_or_symlink(&meta) {
                return Err("暂存图片文件类型无效".into());
            }
            let _ = sha;
        }
        Ok(arr.len())
    };
    let d_count = validate_ops("detailOps")?;
    let s_count = validate_ops("skuOps")?;
    if d_count == 0 && s_count == 0 {
        return Err("没有待执行的配置图或 SKU 图指令".into());
    }

    let intent_path = intent_file_path(root, &shop, job_id)?;
    let obj = input.as_object_mut().ok_or("请求格式无效")?;
    obj.insert(
        "stagingDir".into(),
        Value::String(staging_dir.to_string_lossy().into_owned()),
    );
    obj.insert(
        "commitIntentPath".into(),
        Value::String(intent_path.to_string_lossy().into_owned()),
    );
    obj.insert("autoPublish".into(), Value::Bool(auto_publish));
    let request = format!("{input}\n");
    if request.len() - 1 > LIMIT {
        return Err("数据超过 2 MiB".into());
    }

    let Ok(_reader) = state.busy.try_lock() else {
        return Err(READER_BUSY.into());
    };
    let Ok(_profile) = state.profiles[index].try_lock() else {
        return Err(READER_BUSY.into());
    };

    let mut cmd = build(root, false);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| "无法启动配套 WebView2")?;
    let mut pipe = child.stdin.take().ok_or("读取器管道不可用")?;
    pipe.write_all(request.as_bytes())
        .await
        .map_err(|_| "无法传递换图指令")?;
    drop(pipe);

    let mut child_stdout = child.stdout.take().ok_or("读取器标准输出不可用")?;
    let child_stderr = child.stderr.take().ok_or("读取器进度通道不可用")?;

    let stdout_task = tauri::async_runtime::spawn(async move {
        let mut buf = Vec::new();
        let mut limited = (&mut child_stdout).take(LIMIT as u64 + 1);
        limited
            .read_to_end(&mut buf)
            .await
            .map_err(|_| "读取换图结果失败".to_owned())?;
        // 若超过上限则继续抽干防止子进程阻塞
        if buf.len() > LIMIT {
            let _ = tokio::io::copy(&mut child_stdout, &mut tokio::io::sink()).await;
        }
        Ok::<Vec<u8>, String>(buf)
    });

    let mut reader = AsyncReader::new(child_stderr);
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = match (&mut reader).take(8192).read_until(b'\n', &mut line).await {
            Ok(n) => n,
            Err(_) => break,
        };
        if n == 0 {
            break;
        }
        if let Ok(text) = std::str::from_utf8(&line) {
            let trimmed = text.trim();
            if let Some(json_part) = trimmed.strip_prefix(PROGRESS_PREFIX) {
                if let Ok(payload) = serde_json::from_str::<Value>(json_part) {
                    if payload["jobId"].as_str() == Some(job_id_str.as_str()) {
                        on_progress(payload);
                    }
                }
            }
        }
    }

    let stdout_bytes = stdout_task
        .await
        .map_err(|_| "换图结果读取任务中断".to_owned())??;
    let _ = child.wait().await.map_err(|_| "换图窗口异常退出")?;
    reader_result(&stdout_bytes)
}

fn reader_result(output: &[u8]) -> Result<Value, String> {
    if output.len() > LIMIT {
        return Err("采集过大".into());
    }
    let value: Value = serde_json::from_slice(output).map_err(|_| "窗口已关闭，未返回采集结果")?;
    interpret_result(value)
}

fn interpret_result(value: Value) -> Result<Value, String> {
    // 暂停原因与文案原样透传，界面可按登录、过期和安全验证分别提示。
    if value["errorCode"] != "NOT_LOGGED_IN" {
        if let Some(error) = value["error"].as_str() {
            return Err(error.to_owned());
        }
    }
    Ok(value)
}

fn reader_command(root: &Path, hidden: bool) -> Command {
    let mut cmd = Command::new(root.join("reader/DoudianLab.exe"));
    cmd.arg(if hidden {
        "--workbench-managed"
    } else {
        "--workbench"
    })
    .env_clear();
    // 只传运行所需环境，禁止继承 WebView2 目录、调试开关和 NAS 设置。
    for name in [
        "SYSTEMROOT",
        "WINDIR",
        "PATH",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "PROGRAMDATA",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "SystemDrive",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    #[cfg(windows)]
    if hidden {
        cmd.creation_flags(0x08000000);
    }
    cmd
}

// 复用测试服务现有的 stdin/stdout，顺序收发，避免同一链接并发保存与回读错位。
type Job = (Value, tokio::sync::oneshot::Sender<Value>);
static CHANNEL: Mutex<Option<mpsc::Sender<Job>>> = Mutex::new(None);
#[allow(dead_code)]
pub fn connect(mut input: ChildStdin, mut output: BufReader<ChildStdout>) {
    let (tx, rx) = mpsc::channel::<Job>();
    *CHANNEL.lock().unwrap() = Some(tx);
    std::thread::spawn(move || {
        for (request, reply) in rx {
            let mut line = String::new();
            if writeln!(input, "{request}").is_err()
                || output.read_line(&mut line).unwrap_or(0) == 0
            {
                break;
            }
            let Ok(value) = serde_json::from_str(&line) else {
                break;
            };
            let _ = reply.send(value);
        }
    });
}
#[allow(dead_code)]
pub fn disconnect() {
    // 主窗退出直接断开隐藏读取器，系统关闭父进程管道时也会触发子进程收尾。
    READER.stop(None);
    if let Ok(mut channel) = CHANNEL.lock() {
        channel.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 真实子进程按相同的行协议收请求，等到控制管道 EOF 才开始延迟退场。
    const MANAGED_FIXTURE: &str = r#"
        const fs = require('node:fs');
        const lines = require('node:readline').createInterface({input: process.stdin});
        const [mode, output, started, closed, release] = process.argv.slice(1);
        lines.once('line', line => {
            const job = JSON.parse(line);
            if (job.action === 'probe-login' && mode !== '--workbench-managed') process.exit(2);
            if (started) fs.writeFileSync(started, line);
            if (output) {
                const reply = () => process.stdout.write(output, () => process.exit(0));
                if (!release) reply();
                else {
                    const timer = setInterval(() => {
                        if (!fs.existsSync(release)) return;
                        clearInterval(timer);
                        reply();
                    }, 10);
                }
            }
        });
        if (!output) {
            process.stdin.once('end', () => {
                fs.writeFileSync(closed, 'EOF');
                setTimeout(() => {}, 650);
            });
        }
    "#;

    fn fixture(hidden: bool, reply: &str, started: &Path, closed: &Path) -> Command {
        let mut cmd = Command::new("node");
        cmd.args(["-e", MANAGED_FIXTURE, "--"])
            .arg(if hidden {
                "--workbench-managed"
            } else {
                "--workbench"
            })
            .arg(reply)
            .arg(started)
            .arg(closed);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        cmd
    }

    #[test]
    fn detail_digest_keeps_nonempty_layout_bands() {
        // 同一条记录仅补图位配置 ID 不应改变版本，调整间隔必须改变版本。
        let mut row = json!({"version":9,"start":9,"counts":[10,0],"productId":"3838185672468987992"});
        let legacy = compute_record_version(&row);
        row["layoutBands"] = json!([]);
        assert_eq!(legacy, compute_record_version(&row));
        row["layoutBands"] = json!([{"gapAfter":0,"count":10}]);
        let single = compute_record_version(&row);
        assert_eq!(single, r#"{"confirmedAt":"","counts":[10,0],"detailKeys":[],"doudianProductId":"3838185672468987992","layoutBands":[{"count":10,"gapAfter":0}],"skippedConfigIds":[],"start":9,"updatedAt":"","version":"9"}"#);
        row["layoutBands"] = json!([{"count":5,"gapAfter":1},{"count":5,"gapAfter":0}]);
        let multi = compute_record_version(&row);
        assert_ne!(single, multi);
        row["layoutBands"][0]["gapAfter"] = json!(2);
        assert_ne!(multi, compute_record_version(&row));
    }

    #[test]
    fn nas_commands_cas_metadata_permissions_and_transport_errors(){
        let op=acceptance_operator(Some("intel"));
        let remote=|_:&DetailActor,path:&str,body:Option<Value>|{
            let row=json!({"internal_id":"a","shop_id":"intel","version":"3","updated_by_name":"验收",
                "updated_at":"now","body":{"counts":[1,0]},"previous_snapshot":{"old":true}});
            if path.ends_with("&view=full"){
                assert!(body.is_none());
                return Ok((200,json!({"ok":true,"data":{"records":[row],"presets":[]}})))
            }
            if let Some(v)=body{
                assert_eq!(v["expected_version"],"2");
                assert_eq!(v["source_kind"],"local_import");
                assert!(v["body"].get("previousSnapshot").is_none());
            }
            Ok((200,json!({"ok":true,"data":row})))
        };
        let many=json!({"shopId":"intel","action":"read-many","workbenchProductIds":["a","a","missing"]});
        let got=nas_execute(&remote,&op,&many).unwrap();
        assert_eq!(got["records"]["a"]["nasVersion"],"3");
        assert_eq!(got["records"].as_object().unwrap().len(),1);
        let mut denied=op.clone();
        denied.writable_shops.clear();
        assert!(nas_execute(&|_,_,_|panic!("无权时不发请求"),&denied,&many).is_err());
        for action in ["save","read","save-preset","read-preset"]{
            let req=json!({"shopId":"intel","workbenchProductId":"a","action":action,"expectedVersion":"2",
                "sourceKind":"local_import","map":{"previousSnapshot":{}},"preset":{}});
            let got=nas_execute(&remote,&op,&req).unwrap();
            assert_eq!(got["updatedByName"],"验收");
            assert_eq!(got["previousSnapshot"]["old"],true);
            for (status,code) in [(403,"FORBIDDEN"),(503,"NAS_DETAIL_MAPS_NOT_INSTALLED"),(503,"NETWORK_OR_RESPONSE_ERROR"),(409,"EXTERNAL_ID_CONFLICT")]{
                let fail=move|_:&DetailActor,_:&str,_:Option<Value>|Ok((status,json!({"error":code,"details":{"internal_id":"other"}})));
                let error=detail_error(nas_execute(&fail,&op,&req).unwrap_err());
                assert_eq!(error["code"],code);
                assert_eq!(error["internalId"],"other");
            }
        }
    }

    #[test]
    fn scan_only_synthetic_files_and_never_escape(){
        let tmp=tempfile::tempdir().unwrap();
        let root=tmp.path();
        let dir=ensure_local_store_dir(root,"intel","maps").unwrap();
        let presets=ensure_local_store_dir(root,"intel","presets").unwrap();
        let record=json!({"schema":"doudian.detail-map.v1","shopId":"intel","workbenchProductId":"abc","productId":"123",
            "detail":[{"url":"https://fixture.invalid/1"}]});
        atomic_write_json(&dir.join("abc.json"),&record).unwrap();
        atomic_write_json(&presets.join("abc.json"),&json!({"counts":[1,0]})).unwrap();
        std::fs::write(dir.join("bad.json"),"{").unwrap();
        std::fs::write(dir.join("wide.json"),vec![0;LIMIT+1]).unwrap();
        assert_eq!(scan_import(None,"intel").unwrap()["cancelled"],true);
        for p in [root,root.join("detail-lab").as_path(),dir.parent().unwrap(),dir.as_path()]{
            let got=scan_import(Some(p.into()),"intel").unwrap();
            assert_eq!(got["maps"][0]["body"],record);
            assert_eq!(got["invalidFiles"].as_array().unwrap().len(),2);
            assert_eq!(got["presets"].as_array().unwrap().len(),usize::from(p!=dir));
        }
        #[cfg(windows)]
        {
            let other=tempfile::tempdir().unwrap();
            atomic_write_json(&other.path().join("outside.json"),&json!({"counts":[1,0]})).unwrap();
            std::fs::hard_link(other.path().join("outside.json"),presets.join("outside.json")).unwrap();
            let got=scan_import(Some(root.into()),"intel").unwrap();
            assert_eq!(got["presets"].as_array().unwrap().len(),1);
            assert_eq!(got["invalidFiles"].as_array().unwrap().len(),3);
        }
        assert_eq!(std::fs::read_to_string(dir.join("bad.json")).unwrap(),"{");
        assert_eq!(scan_import(Some(root.into()),"jonsbo").unwrap()["maps"],json!([]));
    }

    #[test]
    fn read_many_once_scoped_missing_and_legacy() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let dir = ensure_local_store_dir(root.path(), "intel", "maps").unwrap();
            let other = ensure_local_store_dir(root.path(), "jonsbo", "maps").unwrap();
            atomic_write_json(&dir.join("a.json"), &json!({"v":1})).unwrap();
            atomic_write_json(&dir.join("b.json"), &json!({"v":2})).unwrap();
            atomic_write_json(&other.join("c.json"), &json!({"v":3})).unwrap();
            let req = json!({"action":"read-many","shopId":"intel","workbenchProductIds":["a","a"," b ","c","none"]});
            let mut calls = 0;
            let reply = read_many(&req, |shop| {
                calls += 1;
                assert_eq!(shop, "intel");
                std::future::ready(Ok(root.path().to_owned()))
            }).await.unwrap();
            assert_eq!(calls, 1);
            assert_eq!(reply, json!({"records":{"a":{"v":1},"b":{"v":2}}}));
            for id in ["a", "none"] {
                let single = json!({"action":"read","shopId":"intel","workbenchProductId":id});
                assert_eq!(local_store_execute(root.path(), &single).unwrap(), reply["records"][id]);
            }
            let empty = json!({"shopId":"gigabyte","workbenchProductIds":["none"]});
            let out = read_many(&empty, |_| std::future::ready(Ok(root.path().to_owned()))).await.unwrap();
            assert_eq!(out, json!({"records":{}}));
            assert!(!root.path().join("detail-lab/gigabyte").exists());
        });
    }

    #[test]
    fn read_many_denied_before_disk_and_rejects_bad_input() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let dir = ensure_local_store_dir(root.path(), "intel", "maps").unwrap();
            std::fs::write(dir.join("a.json"), b"{").unwrap();
            let mut req = json!({"action":"read-many","shopId":"intel","workbenchProductIds":["a"]});
            // 合成账号仅可写另一店。拒权时不能因本店坏文件泄露记录状态。
            let denied = read_many(&req, |shop| async move {
                assert_ne!(shop, "jonsbo");
                Err("无目标店铺权限".into())
            }).await;
            assert_eq!(denied.unwrap_err(), "无目标店铺权限");
            let permit = |_| std::future::ready(Ok(root.path().to_owned()));
            assert_eq!(read_many(&req, permit).await.unwrap_err(), "本机定位文件 JSON 已损坏");
            for bad in [json!(["a","../x"]), json!([" "]), json!([1]), json!("a"), json!(["x".repeat(129)])] {
                req["workbenchProductIds"] = bad;
                assert!(read_many(&req, permit).await.unwrap_err().contains("链接键"));
            }
            req["workbenchProductIds"] = json!(["a"]);
            req["shopId"] = json!("../intel");
            assert_eq!(read_many(&req, permit).await.unwrap_err(), "店铺无效");
        });
    }

    fn job(action: &str, shop: &str) -> Value {
        let mut input =
            json!({ "action": action, "shopId": shop, "workbenchProductId": "wb-fixture" });
        if matches!(action, "background" | "manual-maintain" | "mock") {
            input["doudianProductId"] = json!("001");
        }
        input
    }

    async fn until(mut ready: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn manual_read_context_enforces_bounds_and_preserves_blanks_and_ownership() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let path = root.path();
            let mut input = job("manual-maintain", "intel");
            input["workbenchName"] = json!("当前商品");
            input["expectedSkuIds"] = json!(["000001", "", ""]);
            input["skippedBlankCount"] = json!(1);
            input["takenProducts"] = json!([{"id":"000025","name":"本店其他链接"}]);
            let received = path.join("received");
            for action in ["manual-maintain", "manual-publish"] {
                input["action"] = json!(action);
                read_product(&STATE, path, input.clone(), PROBE_LIMIT, |_, hidden| {
                    assert!(!hidden);
                    fixture(hidden, "{}", &received, &path.join("end"))
                })
                .await
                .unwrap();
                let captured: Value =
                    serde_json::from_slice(&std::fs::read(&received).unwrap()).unwrap();
                assert_eq!(captured, input);
            }
            for (key, value) in [
                ("workbenchName", Value::Null),
                ("workbenchName", json!("中".repeat(513))),
                ("workbenchName", json!("换\n行")),
                ("expectedSkuIds", json!([231])),
                ("expectedSkuIds", json!(["1".repeat(41)])),
                ("expectedSkuIds", json!(vec![""; 4097])),
                ("skippedBlankCount", json!(-1)),
                ("skippedBlankCount", json!(1.5)),
                ("skippedBlankCount", json!(3)),
                ("takenProducts", json!({})),
                ("takenProducts", json!([{"id":"","name":"无效"}])),
                ("takenProducts", json!([{"id":"1","name":"中".repeat(513)}])),
                (
                    "takenProducts",
                    json!([{"id":"1","name":"多余字段","extra":true}]),
                ),
                (
                    "takenProducts",
                    json!(vec![json!({"id":"1","name":"上限"}); 4097]),
                ),
            ] {
                let mut invalid = input.clone();
                invalid[key] = value;
                assert!(
                    read_product(&STATE, path, invalid, PROBE_LIMIT, |_, _| {
                        panic!("无效校验字段不应启动读窗")
                    })
                    .await
                    .is_err(),
                    "{key}"
                );
            }
            input["action"] = json!("background");
            assert!(validate_manual_context(&input, "background").is_err());
            assert!(
                validate_manual_context(&job("manual-publish", "intel"), "manual-publish").is_ok()
            );
        });
    }

    #[test]
    fn default_batch_idle_receipt_is_thirty_seconds() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let opened = open_batch(
                &STATE,
                PathBuf::new(),
                &json!({"shopId":"intel"}),
                BATCH_IDLE,
                |_, _| Command::new("node"),
            )
            .unwrap();
            assert_eq!(opened["idleTtlMs"], 30_000);
            let id = parse_batch_id(&opened["batchId"]).unwrap();
            assert_eq!(STATE.stop_result(Some(id), "closed").await["closed"], true);
        });
    }

    #[test]
    fn managed_frame_returns_while_same_shop_profile_is_still_locked() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let release = root.path().join("release");
            let command = |_: &Path, _: bool| {
                let mut cmd = Command::new("node");
                // 模拟已 Flush 的 JSON 行，直到测试放行才退出并释放目录。
                cmd.args(["-e", "process.stdin.once('data',()=>{process.stdout.write('{\"loaded\":34}\\n'); const timer=setInterval(()=>{if(require('node:fs').existsSync(process.argv[1]))clearInterval(timer)},10);process.stdin.resume();process.stdin.once('end',()=>process.stdin.pause())})", "--"])
                    .arg(&release);
                cmd
            };
            let actual = tokio::time::timeout(
                Duration::from_secs(3),
                read_product(
                    &STATE,
                    root.path(),
                    job("background", "intel"),
                    PROBE_LIMIT,
                    command,
                ),
            )
            .await;
            let locked = STATE.profiles[0].try_lock().is_err();
            std::fs::write(&release, "release").unwrap();
            until(|| STATE.profiles[0].try_lock().is_ok()).await;
            assert_eq!(actual.unwrap().unwrap()["loaded"], 34);
            assert!(locked);
        });
    }

    #[test]
    fn no_profile_and_busy_probe_never_spawn() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let never = |_: &Path, _: bool| -> Command { panic!("未获准启动读取器") };
            let probe = |shop| {
                read_product(
                    &STATE,
                    root.path(),
                    job("probe-login", shop),
                    PROBE_LIMIT,
                    never,
                )
            };
            let _occupied = STATE.busy.try_lock().unwrap();
            assert_eq!(
                probe("intel").await.unwrap(),
                json!({"logged":false,"hasProfile":false})
            );
            std::fs::create_dir_all(root.path().join("reader/LabData/shop-intel")).unwrap();
            assert_eq!(
                tokio::time::timeout(Duration::from_millis(100), probe("intel"))
                    .await
                    .unwrap()
                    .unwrap(),
                json!({"busy":true,"hasProfile":true})
            );
            assert!(probe("../intel").await.is_err());
            std::fs::write(root.path().join("reader/LabData/shop-jonsbo"), "").unwrap();
            assert!(probe("jonsbo").await.is_err());
            assert!(!STATE.cancel().await);
        });
    }

    #[test]
    fn probe_managed_result_and_deadline() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let folder = root.path();
            std::fs::create_dir_all(folder.join("reader/LabData/shop-intel")).unwrap();
            let mut input = job("probe-login", "intel");
            input["doudianProductId"] = Value::Null;
            let unknown = json!({"logged":false,"hasProfile":true});
            let mut replies = vec![
                json!({"logged":true,"hasProfile":true,"shop":"英特尔官方旗舰店","wrongShop":false}),
                json!({"logged":false,"hasProfile":true,"shop":"技嘉旗舰店","wrongShop":true}),
                unknown.clone(),
            ];
            for reason in ["signed-out", "expired", "security-verification"] {
                replies.push(json!({
                    "logged":false,"hasProfile":true,"errorCode":"NOT_LOGGED_IN","reason":reason,"error":"模拟阻断"
                }));
            }
            for expected in replies {
                let actual =
                    read_product(&STATE, folder, input.clone(), PROBE_LIMIT, |_, hidden| {
                        assert!(hidden);
                        fixture(
                            hidden,
                            &expected.to_string(),
                            &folder.join("start"),
                            &folder.join("end"),
                        )
                    })
                    .await
                    .unwrap();
                assert_eq!(actual, expected);
                until(|| STATE.profiles[0].try_lock().is_ok()).await;
            }
            let deadline = Duration::from_millis(500);
            let result = tokio::time::timeout(
                Duration::from_secs(3),
                read_product(&STATE, folder, input, deadline, |_, hidden| {
                    fixture(
                        hidden,
                        "",
                        &folder.join("timeout-start"),
                        &folder.join("timeout-end"),
                    )
                }),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(result, unknown);
            assert!(STATE.busy.try_lock().is_ok());
            until(|| folder.join("timeout-end").exists()).await;
            until(|| STATE.profiles[0].try_lock().is_ok()).await;
        });
    }

    #[test]
    fn cancel_managed_keeps_profile_until_exit_and_leaves_manual_alone() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let folder = root.path();
            std::fs::create_dir_all(folder.join("reader/LabData/shop-intel")).unwrap();
            for action in [
                "probe-login",
                "background",
                "manual-maintain",
                "manual-publish",
                "login",
            ] {
                let task_root = folder.to_owned();
                let running = tauri::async_runtime::spawn(async move {
                    read_product(
                        &STATE,
                        &task_root,
                        job(action, "intel"),
                        PROBE_LIMIT,
                        |root, hidden| {
                            fixture(
                                hidden,
                                "",
                                &root.join(format!("{action}-started")),
                                &root.join(format!("{action}-closed")),
                            )
                        },
                    )
                    .await
                });
                let started = folder.join(format!("{action}-started"));
                let closed = folder.join(format!("{action}-closed"));
                until(|| started.exists()).await;
                if matches!(action, "probe-login" | "background") {
                    assert!(
                        tokio::time::timeout(Duration::from_millis(500), STATE.cancel())
                            .await
                            .unwrap()
                    );
                    assert_eq!(running.await.unwrap().unwrap(), json!({"cancelled":true}));
                    assert!(STATE.busy.try_lock().is_ok());
                    assert!(!STATE.cancel().await);
                    assert_eq!(
                        read_product(
                            &STATE,
                            folder,
                            job("probe-login", "intel"),
                            PROBE_LIMIT,
                            |_, _| { panic!("旧进程还在释放同店会话") }
                        )
                        .await
                        .unwrap(),
                        json!({"busy":true,"hasProfile":true})
                    );
                    until(|| closed.exists()).await;
                    until(|| STATE.profiles[0].try_lock().is_ok()).await;
                } else {
                    assert!(!STATE.cancel().await);
                    assert!(!running.inner().is_finished());
                    assert!(STATE.busy.try_lock().is_err());
                    assert!(running.await.unwrap().is_err());
                }
            }
        });
    }

    #[test]
    fn mock_reader_completes_delayed_reply_without_cancel_signal() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let folder = root.path().to_owned();
            let started = folder.join("started");
            let release = folder.join("release");
            // 真子进程须等到测试端放行才回包，覆盖管道挂起后再次轮询的路径。
            let running = tauri::async_runtime::spawn(async move {
                read_product(
                    &STATE,
                    &folder,
                    job("mock", "intel"),
                    PROBE_LIMIT,
                    |root, hidden| {
                        assert!(hidden);
                        let mut child = fixture(
                            hidden,
                            r#"{"loaded":34}"#,
                            &root.join("started"),
                            &root.join("closed"),
                        );
                        child.arg(root.join("release"));
                        child
                    },
                )
                .await
            });
            until(|| started.exists()).await;
            assert!(!running.inner().is_finished());
            assert!(!STATE.cancel().await);
            std::fs::write(release, "").unwrap();
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(5), running)
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap(),
                json!({"loaded":34})
            );
        });
    }

    #[test]
    fn stale_managed_cleanup_does_not_clear_new_signal() {
        static STATE: ReaderState = ReaderState::new();
        let (old, _) = HiddenRun::register(&STATE);
        let (next, _) = HiddenRun::register(&STATE);
        drop(old);
        assert_eq!(STATE.hidden.lock().unwrap().as_ref().unwrap().0, next.id);
        drop(next);
        assert!(STATE.hidden.lock().unwrap().is_none());
    }

    #[test]
    fn batch_reuses_serializes_and_rejects_stale_or_cross_shop_requests() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let start = |idle| {
                let open = open_batch(
                    &STATE,
                    PathBuf::new(),
                    &json!({"shopId":"intel"}),
                    idle,
                    |_, _| {
                        let mut cmd = Command::new("node");
                        // 子进程只接受当前序号，管道 EOF 后才开始模拟刷盘。
                        cmd.args([
                            "-e",
                            r#"
                        const lines=require('node:readline').createInterface({input:process.stdin});
                        lines.on('line',line=>{
                          const job=JSON.parse(line);
                          if(job.doudianProductId==='999')return;
                          console.log(JSON.stringify({sequence:job.sequence,value:{pid:process.pid,
                            loaded:34,reused:job.sequence>1}}));
                        });
                        lines.on('close',()=>setTimeout(()=>{},120));
                    "#,
                        ]);
                        #[cfg(windows)]
                        cmd.creation_flags(0x08000000);
                        cmd
                    },
                )
                .unwrap();
                parse_batch_id(&open["batchId"]).unwrap()
            };
            let idle = Duration::from_secs(3);
            let batch = start(idle);
            let request = job("background", "intel");
            assert!(
                read_batch(&STATE, batch, "jonsbo", false, request.clone())
                    .await
                    .is_err()
            );
            assert!(
                read_batch(&STATE, batch, "intel", true, request.clone())
                    .await
                    .is_err()
            );
            let first = read_batch(&STATE, batch, "intel", false, request.clone())
                .await
                .unwrap();
            let second = read_batch(&STATE, batch, "intel", false, request.clone())
                .await
                .unwrap();
            assert_eq!(first["pid"], second["pid"]);
            assert_eq!(first["loaded"], 34);
            assert_eq!(first["reused"], false);
            assert_eq!(second["reused"], true);
            let mut stall = request.clone();
            stall["doudianProductId"] = json!("999");
            let running =
                tauri::async_runtime::spawn(read_batch(&STATE, batch, "intel", false, stall));
            until(|| {
                STATE
                    .batch
                    .lock()
                    .unwrap()
                    .as_ref()
                    .unwrap()
                    .slot
                    .available_permits()
                    == 0
            })
            .await;
            assert!(
                read_batch(&STATE, batch, "intel", false, request.clone())
                    .await
                    .is_err()
            );
            let cancel_started = Instant::now();
            let cancelled = STATE.stop_result(Some(batch), "cancelled").await;
            println!(
                "批次模拟进程取消回执 {} ms, 退出 {} ms",
                cancel_started.elapsed().as_millis(),
                cancelled["exitMs"]
            );
            assert_eq!(cancelled["cancelled"], true);
            assert!(cancelled["exitMs"].as_u64().unwrap() >= 100);
            assert_eq!(running.await.unwrap().unwrap()["cancelled"], true);

            let next = start(idle);
            assert_ne!(batch, next);
            assert_eq!(
                STATE.stop_result(Some(batch), "closed").await,
                json!({"closed":false})
            );
            assert!(
                read_batch(&STATE, batch, "intel", false, request.clone())
                    .await
                    .is_err()
            );
            assert!(
                read_batch(&STATE, next, "intel", false, request)
                    .await
                    .is_ok()
            );
            until(|| STATE.busy.try_lock().is_ok()).await;
            assert_eq!(
                STATE.stop_result(Some(next), "closed").await,
                json!({"closed":false})
            );
        });
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "需指定各自独立的 28c1797 与候选 .NET 读取器，目录仅允许合成 fixture"]
    fn native_fixture_times() {
        use std::path::PathBuf;
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let baseline = PathBuf::from(std::env::var_os("DIYTOOLS_344_BASELINE").unwrap());
            let candidate = PathBuf::from(std::env::var_os("DIYTOOLS_344_CANDIDATE").unwrap());
            for exe in [&baseline, &candidate] {
                // 独立副本不能包含实际店铺会话。整个用例只请求拦截的合成页面。
                let data = exe.parent().unwrap().join("LabData");
                if let Ok(entries) = std::fs::read_dir(data) {
                    assert!(
                        entries
                            .into_iter()
                            .all(|entry| entry.unwrap().file_name() == "fixture-intel")
                    );
                }
            }
            assert_ne!(baseline.parent(), candidate.parent());
            let command = |exe: &Path| {
                let mut cmd = Command::new(exe);
                cmd.arg("--workbench-managed").creation_flags(0x08000000);
                cmd
            };
            let root = Path::new("");
            let mut input = job("mock", "intel");
            input["shop"] = json!("英特尔官方旗舰店");
            input["spu"] = json!("00044");
            input["skuIds"] = json!(["990001", "990002", "990003", "990004"]);
            let compare = |actual: &Value, baseline: &Value| {
                assert_eq!(actual["loaded"], 34);
                assert_eq!(actual["pending"], false);
                for key in ["detail", "specs", "skus", "shared", "detected"] {
                    assert!(actual[key] == baseline[key], "夹具字段 {key} 不一致");
                }
            };
            let start = Instant::now();
            let original = read_product(&STATE, root, input.clone(), PROBE_LIMIT, |_, _| {
                command(&baseline)
            })
            .await
            .unwrap();
            drop(
                tokio::time::timeout(Duration::from_secs(8), STATE.profiles[3].lock())
                    .await
                    .unwrap(),
            );
            println!(
                "{}",
                json!({"run":"baseline","wallMs":start.elapsed().as_millis(),"loaded":original["loaded"]})
            );
            let start = Instant::now();
            let cold = read_product(&STATE, root, input.clone(), PROBE_LIMIT, |_, _| {
                command(&candidate)
            })
            .await
            .unwrap();
            compare(&cold, &original);
            println!(
                "{}",
                json!({"run":"optimized-cold","wallMs":start.elapsed().as_millis(),"loaded":cold["loaded"],"timing":cold["timing"]})
            );
            assert!(cold["timing"].get("exitMs").is_none());
            // WebView2 退出等待最多 5 秒，另留出子进程退场和管道收尾时间。
            drop(
                tokio::time::timeout(Duration::from_secs(8), STATE.profiles[3].lock())
                    .await
                    .unwrap(),
            );

            let open = || {
                let result = open_batch(
                    &STATE,
                    PathBuf::new(),
                    &json!({"shopId":"intel","mode":"mock"}),
                    BATCH_IDLE,
                    |_, _| command(&candidate),
                )
                .unwrap();
                parse_batch_id(&result["batchId"]).unwrap()
            };
            let batch = open();
            for i in 1..=3 {
                let start = Instant::now();
                let actual = read_batch(&STATE, batch, "intel", true, input.clone())
                    .await
                    .unwrap();
                compare(&actual, &original);
                println!(
                    "{}",
                    json!({"run":format!("batch-{i}"),"wallMs":start.elapsed().as_millis(),"loaded":actual["loaded"],"timing":actual["timing"]})
                );
                assert_eq!(actual["timing"]["reused"], i != 1);
                assert!(actual["timing"].get("exitMs").is_none());
            }
            let closed = STATE.stop_result(Some(batch), "closed").await;
            assert_eq!(closed["closed"], true);
            assert!(closed["exitMs"].is_u64());
            println!("{}", json!({"run":"batch-close","receipt":closed}));

            let batch = open();
            input["fixtureLazy"] = json!(true);
            let start = Instant::now();
            let lazy = read_batch(&STATE, batch, "intel", true, input.clone())
                .await
                .unwrap();
            compare(&lazy, &original);
            assert!(lazy["timing"]["navigateMs"].as_u64().unwrap() < 3000);
            assert!(lazy["timing"]["scrollMs"].as_u64().unwrap() >= 90);
            assert_eq!(lazy["timing"]["fixturePageLoading"], true);
            println!(
                "{}",
                json!({"run":"lazy-with-unrelated-resource","wallMs":start.elapsed().as_millis(),"loaded":lazy["loaded"],"timing":lazy["timing"]})
            );
            let running =
                tauri::async_runtime::spawn(read_batch(&STATE, batch, "intel", true, input));
            tokio::time::sleep(Duration::from_millis(150)).await;
            let start = Instant::now();
            let cancelled = STATE.stop_result(Some(batch), "cancelled").await;
            assert_eq!(cancelled["cancelled"], true);
            assert_eq!(running.await.unwrap().unwrap()["cancelled"], true);
            println!(
                "{}",
                json!({"run":"cancel-reader","receiptMs":start.elapsed().as_millis(),"receipt":cancelled})
            );
            assert!(STATE.profiles[3].try_lock().is_ok());
        });
    }

    #[test]
    fn replace_intents_reject_non_uuid_wrong_schema_and_clear_residual_by_product() {
        let root = std::env::temp_dir().join(format!("dd-intents-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let dir = intents_root_dir(&root).unwrap();
        let id1 = uuid::Uuid::new_v4();
        let id2 = uuid::Uuid::new_v4();
        // 合法两份同商品凭证（按 exposedAt 排序）
        std::fs::write(
            dir.join(format!("intent-intel-{id1}.json")),
            serde_json::to_vec(&json!({
                "schema": "doudian.replace-intent.v1",
                "shopId": "intel",
                "workbenchProductId": "wb-1",
                "doudianProductId": "3858180473964593258",
                "recordVersion": "v-old",
                "exposedAt": "2026-12-20T08:00:00Z"
            })).unwrap(),
        ).unwrap();
        std::fs::write(
            dir.join(format!("intent-intel-{id2}.json")),
            serde_json::to_vec(&json!({
                "schema": "doudian.replace-intent.v1",
                "shopId": "intel",
                "workbenchProductId": "wb-1",
                "doudianProductId": "3858180473964593258",
                "recordVersion": "v-new",
                "exposedAt": "2026-12-20T08:05:00Z"
            })).unwrap(),
        ).unwrap();
        // 非法文件：非 UUID、错 schema、错 shopId 必须全部忽略
        std::fs::write(
            dir.join("intent-intel-not-a-uuid.json"),
            serde_json::to_vec(&json!({"schema": "doudian.replace-intent.v1", "shopId": "intel"})).unwrap(),
        ).unwrap();
        let id_bad_schema = uuid::Uuid::new_v4();
        std::fs::write(
            dir.join(format!("intent-intel-{id_bad_schema}.json")),
            serde_json::to_vec(&json!({"schema": "wrong.v1", "shopId": "intel"})).unwrap(),
        ).unwrap();
        let id_bad_shop = uuid::Uuid::new_v4();
        std::fs::write(
            dir.join(format!("intent-intel-{id_bad_shop}.json")),
            serde_json::to_vec(&json!({"schema": "doudian.replace-intent.v1", "shopId": "gigabyte"})).unwrap(),
        ).unwrap();

        let listed = read_replace_intents(&root, &json!({"shopId": "intel"})).unwrap();
        let arr = listed["intents"].as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["jobId"].as_str().unwrap(), id2.to_string());
        assert_eq!(arr[0]["recordVersion"].as_str().unwrap(), "v-new");

        // 按 jobId + workbenchProductId + clearOlderThan 清理应精确删掉目标及更早残留合法凭证
        let cleared = clear_replace_intent(
            &root,
            &json!({
                "shopId": "intel",
                "jobId": id2.to_string(),
                "workbenchProductId": "wb-1",
                "clearOlderThan": "2026-12-20T08:05:00Z"
            }),
        ).unwrap();
        assert_eq!(cleared["cleared"], true);
        assert_eq!(cleared["count"].as_u64().unwrap(), 2);
        let after = read_replace_intents(&root, &json!({"shopId": "intel"})).unwrap();
        assert_eq!(after["intents"].as_array().unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn clear_replace_intent_respects_time_cutoff_and_exact_job_id() {
        let root = std::env::temp_dir().join(format!("dd-intents-cutoff-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let dir = intents_root_dir(&root).unwrap();
        let id_old = uuid::Uuid::new_v4();
        let id_mid = uuid::Uuid::new_v4();
        let id_new = uuid::Uuid::new_v4();
        let id_no_ts = uuid::Uuid::new_v4();
        let id_bad_ts = uuid::Uuid::new_v4();
        let id_exact_only = uuid::Uuid::new_v4();

        let write_intent = |id: uuid::Uuid, exposed: Option<&str>| {
            let mut body = json!({
                "schema": "doudian.replace-intent.v1",
                "shopId": "intel",
                "workbenchProductId": "wb-1",
                "doudianProductId": "3858180473964593258",
                "recordVersion": format!("v-{id}")
            });
            if let Some(ts) = exposed {
                body["exposedAt"] = json!(ts);
            }
            std::fs::write(
                dir.join(format!("intent-intel-{id}.json")),
                serde_json::to_vec(&body).unwrap(),
            )
            .unwrap();
        };

        write_intent(id_old, Some("2026-12-20T08:00:00Z"));
        write_intent(id_mid, Some("2026-12-20T08:05:00Z"));
        write_intent(id_new, Some("2026-12-20T08:10:00Z"));
        write_intent(id_no_ts, None);
        write_intent(id_bad_ts, Some("not-a-timestamp"));
        write_intent(id_exact_only, Some("2026-12-20T07:50:00Z"));

        // 1. 仅传 workbenchProductId 无 jobId 且无 clearOlderThan → 严禁无边界整商品清空，必须拒绝
        assert!(
            clear_replace_intent(
                &root,
                &json!({"shopId": "intel", "workbenchProductId": "wb-1"})
            )
            .is_err()
        );
        // 非法 clearOlderThan → 必须拒绝
        assert!(
            clear_replace_intent(
                &root,
                &json!({
                    "shopId": "intel",
                    "jobId": id_exact_only.to_string(),
                    "workbenchProductId": "wb-1",
                    "clearOlderThan": "invalid-time"
                })
            )
            .is_err()
        );

        // 2. 不传 clearOlderThan 仅传 jobId + workbenchProductId → 仅删精确 jobId，绝不误删同商品其他凭证
        let exact_res = clear_replace_intent(
            &root,
            &json!({
                "shopId": "intel",
                "jobId": id_exact_only.to_string(),
                "workbenchProductId": "wb-1"
            }),
        )
        .unwrap();
        assert_eq!(exact_res["cleared"], true);
        assert_eq!(exact_res["count"].as_u64().unwrap(), 1);
        let after_exact = read_replace_intents(&root, &json!({"shopId": "intel"})).unwrap();
        let exact_ids: Vec<&str> = after_exact["intents"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|x| x["jobId"].as_str())
            .collect();
        assert_eq!(exact_ids.len(), 5);
        assert!(!exact_ids.contains(&id_exact_only.to_string().as_str()));

        // 3. 带合法 RFC3339 clearOlderThan（支持时区偏移）清理 id_mid → 删除 id_mid 与更早的 id_old，
        // 完整保留更新的 id_new、缺失 exposedAt 的 id_no_ts 与非法时间戳的 id_bad_ts
        let cutoff_res = clear_replace_intent(
            &root,
            &json!({
                "shopId": "intel",
                "jobId": id_mid.to_string(),
                "workbenchProductId": "wb-1",
                "clearOlderThan": "2026-12-20T16:05:00+08:00"
            }),
        )
        .unwrap();
        assert_eq!(cutoff_res["cleared"], true);
        assert_eq!(cutoff_res["count"].as_u64().unwrap(), 2);
        let after_cutoff = read_replace_intents(&root, &json!({"shopId": "intel"})).unwrap();
        let remaining_ids: Vec<String> = after_cutoff["intents"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|x| x["jobId"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(remaining_ids.len(), 3);
        assert!(remaining_ids.contains(&id_new.to_string()));
        assert!(remaining_ids.contains(&id_no_ts.to_string()));
        assert!(remaining_ids.contains(&id_bad_ts.to_string()));
        assert!(!remaining_ids.contains(&id_old.to_string()));
        assert!(!remaining_ids.contains(&id_mid.to_string()));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn replace_takeover_allows_any_valid_shop_link_in_manual_takeover_and_rejects_invalid_modes() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let path = root.path();

            // 三店任意合法数字商品 ID + manual-takeover 均放行
            for (shop, pid) in [
                ("intel", "3797540741002166472"),
                ("intel", "3858180473964593258"),
                ("gigabyte", "3800123456789012345"),
                ("jonsbo", "12345678901234567890"),
            ] {
                let job_id = uuid::Uuid::new_v4();
                let png = b"\x89PNG\r\n\x1a\nphase3-test-png";
                let sha = format!("{:x}", Sha256::digest(png));
                let b64 = base64::engine::general_purpose::STANDARD.encode(png);
                stage_replace_asset(
                    path,
                    &json!({
                        "shopId": shop,
                        "workbenchProductId": "wb-p3",
                        "jobId": job_id.to_string(),
                        "fileName": "slot_1.png",
                        "sha256": sha,
                        "base64": b64
                    }),
                )
                .unwrap();
                let req = json!({
                    "action": "replace-takeover",
                    "shopId": shop,
                    "workbenchProductId": "wb-p3",
                    "doudianProductId": pid,
                    "jobId": job_id.to_string(),
                    "submitMode": "manual-takeover",
                    "autoPublish": shop == "intel",
                    "detailOps": [{"fileName": "slot_1.png", "sha256": sha}],
                    "skuOps": []
                });
                let received = path.join(format!("received-{shop}-{pid}.json"));
                let out = replace_takeover(&STATE, path, req, |_, hidden| {
                    assert!(!hidden);
                    fixture(
                        hidden,
                        r#"{"status":"blocked","blockers":["ok-fixture"]}"#,
                        &received,
                        &path.join("end"),
                    )
                })
                .await
                .unwrap();
                assert_eq!(out["status"], "blocked");
                let captured: Value =
                    serde_json::from_slice(&std::fs::read(&received).unwrap()).unwrap();
                assert_eq!(captured["shopId"], shop);
                assert_eq!(captured["doudianProductId"], pid);
                assert_eq!(captured["submitMode"], "manual-takeover");
                assert_eq!(captured["autoPublish"], shop == "intel");
            }

            // 拒绝非法店铺、空/非数字/超长商品 ID、非 manual-takeover 提交模式、mock=true、非布尔 autoPublish
            for bad in [
                json!({"shopId":"unknown","workbenchProductId":"wb-1","doudianProductId":"123","submitMode":"manual-takeover"}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"","submitMode":"manual-takeover"}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"123abc","submitMode":"manual-takeover"}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"1".repeat(41),"submitMode":"manual-takeover"}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"3797540741002166472","submitMode":"auto-submit"}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"3797540741002166472","submitMode":"mock"}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"3797540741002166472"}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"3797540741002166472","submitMode":"manual-takeover","mock":true}),
                json!({"shopId":"intel","workbenchProductId":"wb-1","doudianProductId":"3797540741002166472","submitMode":"manual-takeover","autoPublish":"yes"}),
            ] {
                assert!(
                    replace_takeover(&STATE, path, bad.clone(), |_, _| {
                        panic!("非法请求绝不得启动读取器: {bad}")
                    })
                    .await
                    .is_err(),
                    "应拒绝非法请求: {bad}"
                );
            }
        });
    }

    #[test]
    fn unchanged_and_mixed_receipts_round_trip() {
        for status in ["already_up_to_date", "submitted_by_user", "closed_by_user"] {
            let same = status == "already_up_to_date";
            let receipt = json!({"status":status,"outcome":status,"exposedToUser":!same,
                "noChange":same,"alreadySameDetailCount":2,"alreadySameSkuCount":1,
                "detailReplaced":[],"skuReplaced":[],"beforeDetailKeys":["a"],"afterDetailKeys":["a"]});
            assert_eq!(reader_result(&serde_json::to_vec(&receipt).unwrap()).unwrap(), receipt);
        }
    }

    #[test]
    fn external_folder_scan_and_stage_validates_dimensions_sha_and_paths() {
        let make_png = |w: u32, h: u32| -> Vec<u8> {
            let mut v = Vec::new();
            v.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
            v.extend_from_slice(&13u32.to_be_bytes());
            v.extend_from_slice(b"IHDR");
            v.extend_from_slice(&w.to_be_bytes());
            v.extend_from_slice(&h.to_be_bytes());
            v.extend_from_slice(&[8, 6, 0, 0, 0]);
            v
        };
        let make_jpg = |w: u16, h: u16| -> Vec<u8> {
            let mut v = vec![0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08];
            v.extend_from_slice(&h.to_be_bytes());
            v.extend_from_slice(&w.to_be_bytes());
            v.extend_from_slice(&[0x03, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1, 0xFF, 0xD9]);
            v
        };
        assert_eq!(parse_image_dimensions(&make_png(1000, 1400)), Some((1000, 1400, "image/png")));
        assert_eq!(parse_image_dimensions(&make_jpg(1400, 1400)), Some((1400, 1400, "image/jpeg")));
        assert_eq!(parse_image_dimensions(b"not-an-image"), None);

        let root = tempfile::tempdir().unwrap();
        let ext = tempfile::tempdir().unwrap();
        let detail_dir = ext.path().join("O11M黑3834829632184647903_配置图");
        let sku_dir = ext.path().join("O11M黑3834829632184647903_sku图");
        std::fs::create_dir_all(&detail_dir).unwrap();
        std::fs::create_dir_all(&sku_dir).unwrap();
        let det_bytes = make_png(1000, 1396);
        let sku_bytes = make_png(1400, 1400);
        std::fs::write(detail_dir.join("1_配置1.png"), &det_bytes).unwrap();
        std::fs::write(sku_dir.join("1_配置1.png"), &sku_bytes).unwrap();
        std::fs::write(ext.path().join("导出清单.json"), r#"{"shopId":"intel","success":["O11M黑3834829632184647903_配置图/1_配置1.png"]}"#.as_bytes()).unwrap();
        std::fs::write(detail_dir.join("bad.png"), b"corrupt").unwrap();

        let scanned = scan_and_register_external_folder(ext.path(), "intel").unwrap();
        assert_eq!(scanned["cancelled"], false);
        assert_eq!(scanned["skippedInvalid"], 1);
        assert_eq!(scanned["manifests"].as_array().unwrap().len(), 1);
        let imgs = scanned["images"].as_array().unwrap();
        assert_eq!(imgs.len(), 2);
        let det_entry = imgs.iter().find(|x| x["relPath"] == "O11M黑3834829632184647903_配置图/1_配置1.png").unwrap();
        assert_eq!(det_entry["width"], 1000);
        assert_eq!(det_entry["height"], 1396);

        // 覆盖真实正式导出的嵌套结构：<链接名>/配置图、SKU图 与 <店铺名>/<链接名>/SKU图 及单链根目录
        let nested_ext = tempfile::tempdir().unwrap();
        let nested_detail = nested_ext.path().join("O11M黑3834829632184647903").join("配置图");
        let nested_sku = nested_ext.path().join("英特尔官方旗舰店").join("X400竖装3819294451856179300").join("SKU图");
        let single_detail = nested_ext.path().join("配置图");
        std::fs::create_dir_all(&nested_detail).unwrap();
        std::fs::create_dir_all(&nested_sku).unwrap();
        std::fs::create_dir_all(&single_detail).unwrap();
        std::fs::write(nested_detail.join("1_配置1.png"), &det_bytes).unwrap();
        std::fs::write(nested_sku.join("2_配置2.png"), &sku_bytes).unwrap();
        std::fs::write(single_detail.join("3_配置3.png"), &det_bytes).unwrap();
        let nested_scanned = scan_and_register_external_folder(nested_ext.path(), "intel").unwrap();
        let nested_imgs = nested_scanned["images"].as_array().unwrap();
        assert_eq!(nested_imgs.len(), 3);
        let shop_wrapped = nested_imgs
            .iter()
            .find(|x| x["relPath"] == "英特尔官方旗舰店/X400竖装3819294451856179300/SKU图/2_配置2.png")
            .expect("应扫描到店铺包裹层下的嵌套 SKU图");
        let staged_wrapped = stage_external_replace_asset(
            root.path(),
            &json!({
                "shopId": "intel",
                "workbenchProductId": "wb-ext-nested",
                "jobId": uuid::Uuid::new_v4().to_string(),
                "selectionId": nested_scanned["selectionId"],
                "assetId": shop_wrapped["assetId"],
                "folderToken": nested_scanned["folderToken"].as_str().unwrap(),
                "relPath": shop_wrapped["relPath"],
                "fileName": "sku_123_ext.png",
                "expectedSha256": shop_wrapped["sha256"]
            }),
        )
        .unwrap();
        assert_eq!(staged_wrapped["ok"], true);
        assert_eq!(staged_wrapped["width"], 1400);
        assert_eq!(staged_wrapped["height"], 1400);

        let job_id = uuid::Uuid::new_v4();
        let token = scanned["folderToken"].as_str().unwrap();
        let staged = stage_external_replace_asset(
            root.path(),
            &json!({
                "shopId": "intel",
                "workbenchProductId": "wb-ext",
                "jobId": job_id.to_string(),
                "selectionId": token,
                "assetId": det_entry["assetId"],
                "folderToken": token,
                "relPath": det_entry["relPath"],
                "fileName": "detail_slot10_ext.png",
                "expectedSha256": det_entry["sha256"]
            }),
        )
        .unwrap();
        assert_eq!(staged["ok"], true);
        assert_eq!(staged["width"], 1000);

        // 走选目录登记和受限暂存全路径，确保与页面解码宽度边界一致。
        for width in [619, 620, 1400, 1600, 1601] {
            let dir = tempfile::tempdir().unwrap();
            let bytes = make_png(width, 1396);
            std::fs::write(dir.path().join("sample.png"), &bytes).unwrap();
            let selection = scan_and_register_external_folder(dir.path(), "intel").unwrap();
            let image = &selection["images"][0];
            assert_eq!(image["width"], width);
            let result = stage_external_replace_asset(root.path(), &json!({
                "shopId":"intel", "workbenchProductId":"wb-width", "jobId":uuid::Uuid::new_v4().to_string(),
                "selectionId":selection["selectionId"], "folderToken":selection["folderToken"],
                "assetId":image["assetId"], "relPath":image["relPath"],
                "fileName":"detail_slot1_ext.png", "expectedSha256":image["sha256"]
            }));
            assert_eq!(result.is_ok(), (620..=1600).contains(&width), "{width}: {result:?}");
        }

        // 拒绝路径穿越、错误 SHA-256、非法 token
        assert!(stage_external_replace_asset(
            root.path(),
            &json!({
                "shopId": "intel",
                "workbenchProductId": "wb-ext",
                "jobId": job_id.to_string(),
                "selectionId": token,
                "assetId": det_entry["assetId"],
                "folderToken": token,
                "relPath": "../outside.png",
                "fileName": "detail_slot10_ext.png",
                "expectedSha256": det_entry["sha256"]
            }),
        ).is_err());
        assert!(stage_external_replace_asset(
            root.path(),
            &json!({
                "shopId": "intel",
                "workbenchProductId": "wb-ext",
                "jobId": job_id.to_string(),
                "selectionId": token,
                "assetId": det_entry["assetId"],
                "folderToken": token,
                "relPath": det_entry["relPath"],
                "fileName": "detail_slot10_ext.png",
                "expectedSha256": "0".repeat(64)
            }),
        ).is_err());
        assert!(stage_external_replace_asset(
            root.path(),
            &json!({
                "shopId": "intel",
                "workbenchProductId": "wb-ext",
                "jobId": job_id.to_string(),
                "selectionId": token,
                "assetId": det_entry["assetId"],
                "folderToken": uuid::Uuid::new_v4().to_string(),
                "relPath": det_entry["relPath"],
                "fileName": "detail_slot10_ext.png",
                "expectedSha256": det_entry["sha256"]
            }),
        ).is_err());
    }

    #[test]
    fn replace_takeover_streams_scoped_progress_events() {
        static STATE: ReaderState = ReaderState::new();
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let path = root.path();
            let job_id = uuid::Uuid::new_v4();
            let png = b"\x89PNG\r\n\x1a\nprogress-test";
            let sha = format!("{:x}", Sha256::digest(png));
            stage_replace_asset(
                path,
                &json!({
                    "shopId": "intel",
                    "workbenchProductId": "wb-prog",
                    "jobId": job_id.to_string(),
                    "fileName": "slot_1.png",
                    "sha256": sha,
                    "base64": base64::engine::general_purpose::STANDARD.encode(png)
                }),
            )
            .unwrap();
            let script = r#"
                const rl = require('node:readline').createInterface({input: process.stdin});
                rl.once('line', line => {
                    const req = JSON.parse(line);
                    process.stderr.write('@@PROGRESS@@' + JSON.stringify({jobId: req.jobId, phase: 'detail', detailDone: 1, detailTotal: 2}) + '\n');
                    process.stderr.write('@@PROGRESS@@' + JSON.stringify({jobId: 'other-job', phase: 'detail', detailDone: 99, detailTotal: 99}) + '\n');
                    process.stderr.write('plain debug noise\n');
                    process.stdout.write(JSON.stringify({status: 'blocked', blockers: ['done-ok']}), () => process.exit(0));
                });
            "#;
            let mut received_events = Vec::new();
            let req = json!({
                "action": "replace-takeover",
                "shopId": "intel",
                "workbenchProductId": "wb-prog",
                "doudianProductId": "3834829632184647903",
                "jobId": job_id.to_string(),
                "submitMode": "manual-takeover",
                "detailOps": [{"fileName": "slot_1.png", "sha256": sha}],
                "skuOps": []
            });
            let out = replace_takeover_with_progress(
                &STATE,
                path,
                req,
                |_, _| {
                    let mut c = Command::new("node");
                    c.args(["-e", script]);
                    #[cfg(windows)]
                    c.creation_flags(0x08000000);
                    c
                },
                |ev| received_events.push(ev),
            )
            .await
            .unwrap();
            assert_eq!(out["status"], "blocked");
            assert_eq!(received_events.len(), 1);
            assert_eq!(received_events[0]["phase"], "detail");
            assert_eq!(received_events[0]["detailDone"], 1);
        });
    }

    #[test]
    fn local_store_atomic_crud_cas_and_uniqueness() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path();
        let pid_a = "fd64e21c-2c2b-4541-bf11-c258722c860d";
        let pid_b = "dbbae618-b2ec-4bcb-86f7-3b255bcc195c";

        assert_eq!(
            local_store_execute(
                data_dir,
                &json!({"action":"read","shopId":"intel","workbenchProductId":pid_a})
            )
            .unwrap(),
            Value::Null
        );
        assert_eq!(
            local_store_execute(
                data_dir,
                &json!({"action":"relations","shopId":"intel","workbenchProductId":pid_a})
            )
            .unwrap(),
            json!([])
        );

        let map_v1 = json!({
            "schema": "doudian.detail-map.v1",
            "shop": "英特尔官方旗舰店",
            "shopId": "intel",
            "workbenchProductId": pid_a,
            "productId": "3834829632184647903",
            "doudianProductId": "3834829632184647903",
            "spu": "3834829632184647903",
            "start": 1,
            "counts": [2, 0],
            "confirmedAt": "2026-12-22T12:00:00Z",
            "detail": [
                {"position": 1, "url": "https://p3-aio.ecombdimg.com/obj/ecom-shop-material/abc~tplv-1.png", "role": "config", "number": 1},
                {"position": 2, "url": "https://p3-aio.ecombdimg.com/obj/ecom-shop-material/def~tplv-1.png", "role": "config", "number": 2}
            ]
        });

        // 首次保存返回 local-only 补空回执（不直写 NAS 库）
        let saved = local_store_execute(
            data_dir,
            &json!({
                "action": "save",
                "shopId": "intel",
                "workbenchProductId": pid_a,
                "includeBackfill": true,
                "backfillSpu": true,
                "map": map_v1
            }),
        )
        .unwrap();
        assert_eq!(saved["stored"], map_v1);
        assert_eq!(saved["backfill"]["urlUpdated"], false);
        assert_eq!(saved["backfill"]["spuUpdated"], false);
        assert_eq!(saved["backfill"]["urlSkipped"], "local-only");
        assert_eq!(saved["backfill"]["spuSkipped"], "local-only");

        let read_back = local_store_execute(
            data_dir,
            &json!({"action":"read","shopId":"intel","workbenchProductId":pid_a}),
        )
        .unwrap();
        assert_eq!(read_back, map_v1);

        // CAS 版本匹配允许更新，版本不匹配硬拒绝
        let v1_fp = compute_record_version(&map_v1);
        let mut map_v2 = map_v1.clone();
        map_v2["confirmedAt"] = json!("2026-12-22T12:05:00Z");

        assert!(
            local_store_execute(
                data_dir,
                &json!({
                    "action": "save",
                    "shopId": "intel",
                    "workbenchProductId": pid_a,
                    "expectedRecordVersion": "wrong-version",
                    "map": map_v2
                })
            )
            .unwrap_err()
            .contains("已变化")
        );

        let updated = local_store_execute(
            data_dir,
            &json!({
                "action": "save",
                "shopId": "intel",
                "workbenchProductId": pid_a,
                "expectedRecordVersion": v1_fp,
                "map": map_v2
            }),
        )
        .unwrap();
        assert_eq!(updated["confirmedAt"], "2026-12-22T12:05:00Z");

        // 同店另一商品使用同一抖店 ID 必须拦截
        let mut dup_map = map_v2.clone();
        dup_map["workbenchProductId"] = json!(pid_b);
        assert!(
            local_store_execute(
                data_dir,
                &json!({
                    "action": "save",
                    "shopId": "intel",
                    "workbenchProductId": pid_b,
                    "map": dup_map
                })
            )
            .unwrap_err()
            .contains("已绑定其他商品")
        );

        // 预设原子读写与路径穿越拒绝
        let preset = json!({"skippedConfigIds": ["cfg-1"], "updatedAt": "2026-12-22T12:10:00Z"});
        let saved_preset = local_store_execute(
            data_dir,
            &json!({"action":"save-preset","shopId":"intel","workbenchProductId":pid_a,"preset":preset}),
        )
        .unwrap();
        assert_eq!(saved_preset, preset);
        assert_eq!(
            local_store_execute(
                data_dir,
                &json!({"action":"read-preset","shopId":"intel","workbenchProductId":pid_a})
            )
            .unwrap(),
            preset
        );
        assert!(
            local_store_execute(
                data_dir,
                &json!({"action":"read","shopId":"intel","workbenchProductId":"../escape"})
            )
            .is_err()
        );
    }

    fn raw_http_exchange(port: u16, req: &str) -> (u16, Value) {
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        stream.write_all(req.as_bytes()).unwrap();
        stream.flush().unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).unwrap();
        let (head, body) = resp.split_once("\r\n\r\n").unwrap();
        let status: u16 = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let json_body: Value = serde_json::from_str(body).unwrap();
        (status, json_body)
    }

    #[test]
    fn jonsbo_bridge_checks_full_name_on_lookup_and_ingest() {
        let name = "乔思伯官方旗舰店";
        assert_eq!(shop_display_name("jonsbo"), name);
        // 固定乔思伯账号，避免模拟账号随请求切店而掩盖跨店错误。
        let provider: OperatorProvider = Arc::new(|_| Ok(acceptance_operator(Some("jonsbo"))));
        let dir = tempfile::tempdir().unwrap();
        let (server, socket) = bridge::bind(
            dir.path().to_owned(),
            provider.clone(),
            Arc::new(|v, _| {
                assert_eq!(v["shopId"], "jonsbo");
                Ok(if v["lookup"] == true {
                    json!({"status":"unmatched"})
                } else {
                    json!({"status":"pending_review"})
                })
            }),
        ).unwrap();
        let pair = server.code(false).unwrap();
        let (port, token) = pair.split_once(':').unwrap();
        let port = port.parse::<u16>().unwrap();
        bridge::serve(socket, server, Arc::new(|_| {}));
        let mut data = json!({
            "protocolVersion":2, "scriptId":"doudian.detail-map", "scriptName":"隔离测试",
            "scriptVersion":"0.3.7", "confirmedAccountUid":"acceptance-operator",
            "confirmedWorkbenchVersion":WORKBENCH_APP_VERSION, "minWorkbenchVersion":"0.2.90",
            "schema":"doudian.detail-map.v1",
            "payload":{"schema":"doudian.detail-map.v1","productId":"294445"}
        });
        for (shop, expected) in [(name, 200), ("乔思伯旗舰店", 403), ("英特尔官方旗舰店", 409)] {
            data["payload"]["shop"] = json!(shop);
            let result = validate_bridge_ingest(&data, "formal-local-beta", "jonsbo", &provider);
            if shop == name {
                assert!(result.is_ok());
            } else {
                assert_eq!(result.err().unwrap().1, "SHOP_MISMATCH");
            }
            // 查询在正文中携带配对码，提交使用路径。旧名在路由阶段即被拒绝。
            for lookup in [true, false] {
                let mut body = data.clone();
                let path = if lookup {
                    body["token"] = json!(token);
                    "/bridge/lookup".to_owned()
                } else {
                    format!("/bridge/ingest/{token}")
                };
                let body = body.to_string();
                let req = format!(
                    "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let (status, reply) = raw_http_exchange(port, &req);
                assert_eq!(status, expected, "{reply}");
                assert_eq!(reply["ok"], expected == 200);
                match status {
                    403 => assert_eq!(reply["errorCode"], "DENIED"),
                    409 => assert_eq!(reply["errorCode"], "SHOP_MISMATCH"),
                    _ if lookup => assert_eq!(reply["status"], "unmatched"),
                    _ => {
                        assert_eq!(reply["shopName"], name);
                        assert_eq!(reply["status"], "pending_review");
                        bridge::clear_review("acceptance-operator", &json!("jonsbo"), &data["payload"]["productId"]);
                    }
                }
            }
        }
    }

    #[test]
    fn bridge_v2_handshake_and_ingest_enforces_account_and_version() {
        let operator_state = Arc::new(Mutex::new(crate::cloud_native::VerifiedNasOperator {
            uid: "op-alice".into(),
            workspace_id: "ws-main".into(),
            display_name: "运营小王".into(),
            role: "operations".into(),
            active_shop_id: "intel".into(),
            active_shop_name: "英特尔官方旗舰店".into(),
            writable_shops: vec!["intel".into(), "gigabyte".into()],
            deployment_id: Some("intel-production-r8151".into()),
        }));
        let state_ref = Arc::clone(&operator_state);
        let provider: OperatorProvider = Arc::new(move |_| Ok(state_ref.lock().unwrap().clone()));

        let dir=tempfile::tempdir().unwrap();
        let open=||bridge::bind(dir.path().to_owned(),provider.clone(),Arc::new(|_,_|Ok(json!({"status":"pending_review"})))).unwrap();
        let (first,socket)=open();
        let initial=first.code(false).unwrap();
        drop(socket);
        let (again,occupied)=open();
        assert!(again.code(false).unwrap()==initial);
        let (server,socket)=open();
        let pair_str=server.code(false).unwrap();
        assert!(pair_str!=initial);
        drop(occupied);
        bridge::serve(socket,server.clone(),Arc::new(|_|{}));
        let (port_s, code) = pair_str.split_once(':').unwrap();
        let port: u16 = port_s.parse().unwrap();

        // 1. GET 握手返回完整账号与工作台版本，且不消耗口令
        let hs_req = format!("GET /bridge/handshake/{code} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        let (hs_status, hs_json) = raw_http_exchange(port, &hs_req);
        assert_eq!(hs_status, 200);
        assert_eq!(hs_json["ok"], true);
        assert_eq!(hs_json["protocolVersion"], 2);
        assert_eq!(hs_json["workbench"]["appVersion"], WORKBENCH_APP_VERSION);
        assert_eq!(hs_json["account"]["uid"], "op-alice");
        assert_eq!(hs_json["account"]["displayName"], "运营小王");
        assert_eq!(hs_json["minScriptVersions"]["doudian.detail-map"], "0.3.0");

        let post_json = |path: &str, body: &Value| {
            let s = body.to_string();
            let req = format!(
                "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{s}",
                s.len()
            );
            raw_http_exchange(port, &req)
        };

        let sample_payload = json!({
            "schema": "doudian.detail-map.v1",
            "shop": "英特尔官方旗舰店",
            "productId": "3834829632184647903",
            "detail": [{"position": 1, "url": "https://p3-aio.ecombdimg.com/ecom-shop-material/a.png"}]
        });

        // 2. 旧版脚本直传 /detail/{code} 缺少确认字段 -> 426 明确提示升级
        let (old_status, old_json) = post_json(&format!("/detail/{code}"), &sample_payload);
        assert_eq!(old_status, 426);
        assert_eq!(old_json["errorCode"], "UPGRADE");

        // 3. 账号不一致 -> 409 拦截
        let bad_uid = json!({
            "protocolVersion": 2,
            "scriptId": "doudian.detail-map",
            "scriptName": "抖店详情图定位",
            "scriptVersion": "0.3.0",
            "minWorkbenchVersion": "0.2.90",
            "confirmedAccountUid": "op-other",
            "confirmedWorkbenchVersion": WORKBENCH_APP_VERSION,
            "schema": "doudian.detail-map.v1",
            "payload": sample_payload
        });
        let (uid_status, uid_json) = post_json(&format!("/bridge/ingest/{code}"), &bad_uid);
        assert_eq!(uid_status, 409);
        assert_eq!(uid_json["errorCode"], "ACCOUNT_MISMATCH");

        // 4. 工作台版本不一致 -> 409 拦截
        let mut bad_ver = bad_uid.clone();
        bad_ver["confirmedAccountUid"] = json!("op-alice");
        bad_ver["confirmedWorkbenchVersion"] = json!("0.2.83");
        let (ver_status, ver_json) = post_json(&format!("/bridge/ingest/{code}"), &bad_ver);
        assert_eq!(ver_status, 409);
        assert_eq!(ver_json["errorCode"], "WORKBENCH_VERSION_MISMATCH");

        // 5. 脚本版本过低 -> 426 拦截
        let mut old_script = bad_ver.clone();
        old_script["confirmedWorkbenchVersion"] = json!(WORKBENCH_APP_VERSION);
        old_script["scriptVersion"] = json!("0.1.3");
        let (sv_status, sv_json) = post_json(&format!("/bridge/ingest/{code}"), &old_script);
        assert_eq!(sv_status, 426);
        assert_eq!(sv_json["errorCode"], "SCRIPT_VERSION_TOO_OLD");

        // 6. 店铺不一致 -> 409 拦截
        let mut bad_shop = old_script.clone();
        bad_shop["scriptVersion"] = json!("0.3.0");
        bad_shop["payload"]["shop"] = json!("技嘉旗舰店");
        let (sh_status, sh_json) = post_json(&format!("/bridge/ingest/{code}"), &bad_shop);
        assert_eq!(sh_status, 409);
        assert_eq!(sh_json["errorCode"], "SHOP_MISMATCH");

        // 7. 全部核验通过 -> 回执不消耗口令
        let valid = json!({
            "protocolVersion": 2,
            "scriptId": "doudian.detail-map",
            "scriptName": "抖店详情图定位",
            "scriptVersion": "0.3.0",
            "minWorkbenchVersion": "0.2.90",
            "confirmedAccountUid": "op-alice",
            "confirmedWorkbenchVersion": WORKBENCH_APP_VERSION,
            "schema": "doudian.detail-map.v1",
            "payload": sample_payload
        });
        let (ok_status, ok_json) = post_json(&format!("/bridge/ingest/{code}"), &valid);
        assert_eq!(ok_status,200);
        assert_eq!(ok_json["status"],"pending_review");
        assert_eq!(post_json(&format!("/bridge/ingest/{code}"),&valid).0,200);
        assert_eq!(post_json(&format!("/bridge/ingest/{code}"),&sample_payload).0,426);
        for bad in ["Transfer-Encoding: chunked","Content-Encoding: gzip","Origin: https://fxg.jinritemai.com.evil","Referer: https://fxg.jinritemai.com.evil/"]{
            assert_eq!(raw_http_exchange(port,&hs_req.replace("HTTP/1.1",&format!("HTTP/1.1\r\n{bad}"))).0,403);
        }
        assert_eq!(raw_http_exchange(port,&hs_req.replace("127.0.0.1","localhost")).0,403);
        server.code(true).unwrap();
        assert_eq!(raw_http_exchange(port,&hs_req).0,403);
    }
    #[test]
    fn doudian_thumb_protocol_allowlist_sniffing_and_cache() {
        for good in [
            "https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_abc",
            "https://p6-aio.ecombdimg.com/obj/a.jpg",
            "https://p9-aio.ecombdimg.com/obj/a.jpg",
        ] {
            assert!(validate_doudian_thumb_url(good).is_ok(), "should allow {good}");
        }
        for bad in [
            "https://other.ecombdimg.com/obj/a.png",
            "https://lf1-cdn.byteimg.com/obj/a.jpg",
            "https://p9-sign.douyinpic.com/tos-cn-i-123/x.webp",
            "https://s3.bytedance.com/img/a.png",
            "https://ecombdimg.com/root.png",
            "http://p3-aio.ecombdimg.com/obj/a.png",
            "https://p3-aio.ecombdimg.com:8443/obj/a.png",
            "https://user@p3-aio.ecombdimg.com/obj/a.png",
            "https://evil-ecombdimg.com/a.png",
            "https://ecombdimg.com.evil.com/a.png",
            "https://127.0.0.1/a.png",
            "https://localhost/a.png",
            "https://example.com/a.png",
            "file:///C:/Windows/win.ini",
        ] {
            assert!(validate_doudian_thumb_url(bad).is_err(), "should reject {bad}");
        }

        let encoded = "url=https%3A%2F%2Fp3-aio.ecombdimg.com%2Fobj%2Ftest.png";
        assert_eq!(
            parse_thumb_query_url(Some(encoded)).unwrap(),
            "https://p3-aio.ecombdimg.com/obj/test.png"
        );
        assert!(parse_thumb_query_url(Some("other=1")).is_err());

        assert_eq!(sniff_image_mime(b"\x89PNG\r\n\x1a\n0000"), Some("image/png"));
        assert_eq!(sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(sniff_image_mime(b"RIFF1234WEBPxxxx"), Some("image/webp"));
        assert_eq!(sniff_image_mime(b"GIF89a..."), Some("image/gif"));
        assert_eq!(sniff_image_mime(b"\x00\x00\x00\x1cftypavif"), Some("image/avif"));
        assert_eq!(sniff_image_mime(b"<html>not image</html>"), None);
        assert_eq!(sniff_image_mime(b"<svg></svg>"), None);

        let now = Instant::now();
        let mut cache = ThumbCache::new();
        cache.insert(
            "https://p3-aio.ecombdimg.com/a".into(),
            "image/png",
            b"\x89PNG\r\n\x1a\n".to_vec(),
            now,
        );
        let hit = cache.get("https://p3-aio.ecombdimg.com/a", now).unwrap();
        assert_eq!(hit.0, "image/png");
        assert!(
            cache
                .get("https://p3-aio.ecombdimg.com/a", now + THUMB_CACHE_TTL)
                .is_none()
        );
    }
}
