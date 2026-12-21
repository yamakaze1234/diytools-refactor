//! 仅供首屏白名单 GET。保留外层阻塞线程的身份读锁，在 HTTP 等待点可撤销请求。
use super::*;
use std::future::{Future, poll_fn};
use std::task::Poll;
use tokio::sync::oneshot;

type Cancel = oneshot::Receiver<()>;
const CANCELLED: (u16, &str) = (499, "REQUEST_CANCELLED");
const MISMATCH: (u16, &str) = (409, "NAS_DEPLOYMENT_MISMATCH");

// 和原 NAS 客户端保持相同的证书、代理及连接策略，不借用系统代理访问内网。
pub(super) fn client(pem: Option<&[u8]>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15));
    if let Some(pem) = pem {
        let ca = reqwest::Certificate::from_pem(pem).map_err(|_| "服务端局域网根证书无效")?;
        builder = builder
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca);
    }
    builder
        .build()
        .map_err(|_| "无法初始化服务端启动连接".into())
}

// 取消优先。直接丢弃发送或读取中的 future，不留下继续等待网络的后台任务。
fn interruptible<T>(
    cancel: &mut Cancel,
    operation: impl Future<Output = Result<T, NasRequestError>>,
) -> Result<T, NasRequestError> {
    let mut operation = std::pin::pin!(operation);
    tauri::async_runtime::block_on(poll_fn(|cx| {
        if std::pin::Pin::new(&mut *cancel).poll(cx).is_ready() {
            return Poll::Ready(Err(CANCELLED.into()));
        }
        operation.as_mut().poll(cx)
    }))
}

async fn bounded_body(
    mut reply: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, NasRequestError> {
    if reply
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(NasRequestError::response_too_large(limit));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await.map_err(nas_send_error)? {
        if chunk.len() > limit - bytes.len() {
            return Err(NasRequestError::response_too_large(limit));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

impl CloudTransport {
    pub(crate) fn nas_startup_get(
        &self,
        endpoint: reqwest::Url,
        expected: Option<(String, String)>,
        mut cancel: Cancel,
    ) -> Result<(u16, Value), NasRequestError> {
        self.require_configured()
            .map_err(|_| (401, "UNAUTHENTICATED"))?;
        let fallback;
        let client = if let Some(client) = &self.startup_client {
            client
        } else {
            // 无专用 CA 的旧试验环境沿用普通客户端的信任和代理规则。
            if self.nas_deployment.is_some() {
                return Err(MISMATCH.into());
            }
            fallback = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .build()
                .map_err(nas_send_error)?;
            &fallback
        };
        if let Some(deployment) = &self.nas_deployment {
            self.check_formal_target(&endpoint)?;
            interruptible(&mut cancel, async {
                let health = endpoint.join("/healthz").map_err(|_| MISMATCH)?;
                let reply = client
                    .get(health)
                    .timeout(Duration::from_secs(4))
                    .send()
                    .await
                    .map_err(nas_send_error)?;
                if reply.status().as_u16() != 200
                    || reply
                        .headers()
                        .get("x-workbench-deployment")
                        .and_then(|v| v.to_str().ok())
                        != Some(deployment.as_str())
                {
                    return Err(MISMATCH.into());
                }
                let bytes = bounded_body(reply, 4096).await.map_err(|e| {
                    if e.code == "RESPONSE_TOO_LARGE" {
                        MISMATCH.into()
                    } else {
                        e
                    }
                })?;
                self.validate_nas_health(deployment, &bytes)?;
                Ok(())
            })?;
        }
        // 登录续期由原会话独占执行，不中断令牌轮换；取消后不再发业务 GET。
        if !matches!(cancel.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
            return Err(CANCELLED.into());
        }
        let (epoch, access, apikey) = self.nas_access(expected)?;
        let limit = nas_response_limit(&reqwest::Method::GET, endpoint.path());
        let (status, bytes) = interruptible(&mut cancel, async {
            let mut request = client
                .get(endpoint)
                .header(
                    AUTHORIZATION,
                    super::secret_header(&format!("Bearer {access}"))
                        .ok_or((401, "UNAUTHENTICATED"))?,
                )
                .header(reqwest::header::ACCEPT, "application/json")
                .timeout(Duration::from_secs(14));
            if let Some(apikey) = &apikey { request = request.header("apikey",super::secret_header(apikey).ok_or((401,"UNAUTHENTICATED"))?); }
            if let Some(deployment) = &self.nas_deployment {
                request = request.header("x-workbench-deployment", deployment);
            }
            let reply = request.send().await.map_err(nas_send_error)?;
            if let Some(deployment) = &self.nas_deployment {
                if reply
                    .headers()
                    .get("x-workbench-deployment")
                    .and_then(|v| v.to_str().ok())
                    != Some(deployment.as_str())
                {
                    return Err(MISMATCH.into());
                }
            }
            let status = reply.status();
            if status.is_redirection() {
                return Err((503, "NETWORK_OR_RESPONSE_ERROR").into());
            }
            Ok((status, bounded_body(reply, limit).await?))
        })?;
        let output = serde_json::from_slice(&bytes).map_err(|_| (503, "INVALID_API_RESPONSE"))?;
        if !matches!(cancel.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
            return Err(CANCELLED.into());
        }
        self.finish_nas_response(epoch, &access, status, output)
    }
}
