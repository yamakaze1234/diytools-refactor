// 开发验证用标准输入输出宿主，调用真实 Rust 存储逻辑；不创建 WebView 或操作用户窗口。
//! Development-only stdio adapter for exercising the real Rust store from browser tests.
use crate::workbench_store;
use std::io::{BufRead, Write};

#[cfg(feature = "nas-acceptance")]
fn nas_index_probe(review: &std::path::Path, input: &serde_json::Value) -> Result<workbench_store::ApiResponse,String> {
    use crate::cloud_native::{nas_base, nas_route};
    use crate::cloud_transport::{CloudTransport, NasRequestError};

    // 只允许访问合成回环 HTTPS 的索引。复用原生路由白名单、成员绑定、部署校验与响应上限。
    let base=input["base"].as_str().and_then(nas_base)
        .filter(|url|url.host_str()==Some("127.0.0.1")).ok_or("需要回环 HTTPS 验收地址")?;
    let (method,url)=nas_route(&base,"GET",input["route"].as_str().unwrap_or(""))
        .filter(|(_,url)|url.path()=="/api/v1/operations/workspace-index").ok_or("探针只允许读取 NAS 索引")?;
    let ca=review.join("test-cert.pem").canonicalize().map_err(|e|e.to_string())?;
    if !ca.starts_with(review.canonicalize().map_err(|e|e.to_string())?) {return Err("验收证书不在隔离目录".into());}
    let pem=std::fs::read(ca).map_err(|e|e.to_string())?;
    let token=input["token"].as_str().ok_or("缺少合成令牌")?;
    let transport=CloudTransport::acceptance(base.as_str(),token)?.with_nas_ca(&pem)?
        .with_nas_deployment("intel-production-acceptance".into())?;
    let expected=serde_json::from_value(input["expectedActor"].clone()).map_err(|_|"验收成员格式无效")?;
    let (status,body)=transport.nas_request(url,method,None,expected)
        .unwrap_or_else(NasRequestError::into_response);
    Ok(workbench_store::ApiResponse {status,body:body.to_string()})
}

// 逐行处理测试请求并输出对应回执，用于隔离验证真实存储而无需桌面操作。
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../sandbox");
    let initialize_workbench = std::env::args().nth(1).as_deref() == Some("--initialize-workbench");
    let review = if initialize_workbench {
        root.clone()
    } else if let Some(directory) = std::env::var_os("DIYTOOLS_REVIEW_DIRECTORY") {
        let directory = std::path::PathBuf::from(directory).canonicalize()?;
        let sandbox = root.canonicalize()?;
        if directory == sandbox || !directory.starts_with(&sandbox) || !directory.is_dir() {
            return Err(
                "Review directory must be an existing isolated directory inside sandbox".into(),
            );
        }
        directory
    } else {
        root.join("validation/workbench-ui")
    };
    let assets = if review.join("workbench-assets").is_dir() {
        review.join("workbench-assets")
    } else {
        root.join("workbench-assets")
    };
    let store = workbench_store::initialize(
        &review.join("workbench.sqlite"),
        &if review.join("source.json").is_file() { review.join("source.json") } else { root.join("migration-review/20261011/source-state.json") },
        &assets,
    )
    .map_err(std::io::Error::other)?;
    if initialize_workbench {
        return Ok(());
    }
    let stdin = std::io::stdin();
    // 浏览器验收沿用生产 Excel 转换、指纹和备份实现；路径限定为隔离工作区。
    let maintenance = crate::lite_maintenance::Runtime::new(review.clone());
    let mut stdout = std::io::BufWriter::new(std::io::stdout());
    for line in stdin.lock().lines() {
        let line = line?;
        let input: serde_json::Value = serde_json::from_str(&line)?;
        // Development-only local checkpoint probe; no transport, member login or
        // network. The directory gate above prevents using a production store.
        let result = match input["probe"].as_str() {
            #[cfg(feature = "nas-acceptance")]
            Some("nas-index") => nas_index_probe(&review, &input),
            Some("lite-maintenance") => maintenance.review(input["command"].as_str().unwrap_or(""), &input["args"], &review.join("workbooks"))
                .map(|value| workbench_store::ApiResponse {status:200, body:value.to_string()}),
            Some("version-hashes") => {
                let file=review.join(input["file"].as_str().ok_or("Missing isolated database file")?).canonicalize()?;
                if !file.starts_with(review.canonicalize()?) || file.extension().and_then(|v|v.to_str())!=Some("sqlite") {
                    return Err("Version audit must stay inside the isolated review directory".into());
                }
                workbench_store::review_version_hashes(&file,&input["ids"])
            }
            Some("cloud-load") => workbench_store::cloud_checkpoint_load(&store),
            Some("cloud-commit") => workbench_store::cloud_checkpoint_commit(&store, &input["payload"]),
            Some("cloud-status") => workbench_store::cloud_checkpoint_status(&store).map(|value| workbench_store::ApiResponse { status: 200, body: value.to_string() }),
            Some(_) => Err("Unknown isolated probe".to_string()),
            None => workbench_store::request(
                &store,
                input["method"].as_str().unwrap_or("GET"),
                input["path"].as_str().unwrap_or("/"),
                input["body"].as_str(),
            ),
        };
        let output = match result {
            Ok(value) => serde_json::to_value(value)?,
            Err(error) => {
                serde_json::json!({"status":500,"body":serde_json::json!({"error":error}).to_string()})
            }
        };
        serde_json::to_writer(&mut stdout, &output)?;
        stdout.write_all(b"\n")?;
        stdout.flush()?;
    }
    Ok(())
}
