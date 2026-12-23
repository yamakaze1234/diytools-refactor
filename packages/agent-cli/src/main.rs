use clap::{error::ErrorKind, Args, Parser, Subcommand};
use diytools_agent_core::{AgentError, Request, Response, MAX_FRAME_BYTES, PROTOCOL_VERSION};
use serde_json::{json, Map, Value};
use std::{fs::File, io::Read, path::PathBuf, process::ExitCode};

mod mcp;
mod queries;
mod wait;

#[derive(Debug, Parser)]
#[command(
    name = "diytools-agent",
    version,
    about = "DIY 配置工作台本机 Agent CLI"
)]
struct Cli {
    /// 输出稳定 JSON envelope，适合脚本调用
    #[arg(long, global = true)]
    json: bool,
    /// 桌面实例标识，例如 desktop-12345；必须显式指定
    #[arg(long, global = true)]
    instance: Option<String>,
    /// 入队后最多等待的毫秒数；到期保留原任务编号
    #[arg(long, global = true, value_parser = clap::value_parser!(u64).range(0..=10000))]
    wait_ms: Option<u64>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// 以标准输入输出提供 MCP 工具，复用当前用户的本机 Agent 接口
    Mcp(mcp::Options),
    /// 查询实例与已保存快照状态
    Status,
    /// 通过 status 检查连接并说明当前能力边界
    Doctor,
    Shops {
        #[command(subcommand)]
        command: ShopsCommand,
    },
    Configs {
        #[command(subcommand)]
        command: ConfigsCommand,
    },
    /// 查询商品链接分类、预览和按整条链接保存
    Categories {
        #[command(subcommand)]
        command: CategoriesCommand,
    },
    /// 按店铺查询输出源、预览维护计划和保存
    Sources {
        #[command(subcommand)]
        command: queries::Sources,
    },
    /// 基于已保存的实际 BOM 计算库存
    Inventory {
        #[command(subcommand)]
        command: queries::Inventory,
    },
    /// 分页查询服务端操作记录
    Activity {
        #[command(subcommand)]
        command: queries::Activity,
    },
    /// 预览、应用配置变更，含定点删除 removePart、补件 appendActual、补件重配 rematchActual、仅更新原套餐 updateBoundErp
    Changes {
        #[command(subcommand)]
        command: PlanCommand,
    },
    /// 预览并新建三店 NAS 草稿链接
    Draft {
        #[command(subcommand)]
        command: PlanCommand,
    },
    Export {
        #[arg(long)]
        input: PathBuf,
        #[arg(long, value_parser = operation_id)]
        operation_id: String,
    },
    /// 将全店已保存业务数据导出为本机 JSON 文件
    Data {
        #[command(subcommand)]
        command: queries::Data,
    },
    Jobs {
        #[command(subcommand)]
        command: JobsCommand,
    },
    Sync {
        #[command(subcommand)]
        command: SyncCommand,
    },
    /// 发起只读协议请求，input 必须是 JSON 对象文件
    Request {
        #[arg(long, value_parser = ["status", "shops.list", "configs.find", "configs.get", "sources.find", "sources.get", "inventory.check", "activity.list", "jobs.status"])]
        method: String,
        #[arg(long)]
        input: Option<PathBuf>,
    },
}

fn operation_id(value: &str) -> Result<String, String> {
    if value.len() != 36 {
        return Err("operationId 必须为 UUID".into());
    }
    uuid::Uuid::parse_str(value)
        .map(|id| id.to_string())
        .map_err(|_| "operationId 必须为 UUID".into())
}

#[derive(Debug, Subcommand)]
pub enum PlanCommand {
    Preview {
        #[arg(long)]
        input: PathBuf,
        #[arg(long, value_parser = operation_id)]
        operation_id: Option<String>,
    },
    Apply {
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        plan_id: String,
        #[arg(long, value_parser = operation_id)]
        operation_id: String,
    },
}

impl PlanCommand {
    // 预览只收业务正文，保存只收已冻结的 planId。协议方法由子命令决定。
    fn request(&self, preview: &str, apply: &str) -> Result<Request, AgentError> {
        Ok(match self {
            Self::Preview {
                input,
                operation_id,
            } => request(
                preview,
                json!({
                    "request":input_object(input)?,
                    "operationId":operation_id.clone().unwrap_or_else(||uuid::Uuid::new_v4().to_string())
                }),
            ),
            Self::Apply {
                plan_id,
                operation_id,
            } => request(apply, json!({"planId":plan_id,"operationId":operation_id})),
        })
    }
}

#[derive(Debug, Subcommand)]
enum CategoriesCommand {
    /// 不传 product-id 时仅列出本店可选分类，可重复传入精确 ID
    List {
        #[arg(long)]
        shop_id: String,
        #[arg(long = "product-id")]
        product_ids: Vec<String>,
    },
    #[command(flatten)]
    Plan(PlanCommand),
}

#[derive(Debug, Subcommand)]
enum JobsCommand {
    Status {
        #[arg(long, conflicts_with = "operation_id", required_unless_present = "operation_id", value_parser = clap::builder::NonEmptyStringValueParser::new())]
        job_id: Option<String>,
        #[arg(long, conflicts_with = "job_id", required_unless_present = "job_id", value_parser = operation_id)]
        operation_id: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum SyncCommand {
    Run {
        #[arg(long, value_parser = operation_id)]
        operation_id: String,
    },
}

#[derive(Debug, Subcommand)]
enum ShopsCommand {
    List,
}

#[derive(Debug, Subcommand)]
enum ConfigsCommand {
    Find(FindArgs),
    Get {
        #[arg(long)]
        config_id: String,
        /// 三店 NAS 中配置 ID 可能跨店重名
        #[arg(long)]
        shop_id: Option<String>,
    },
}

#[derive(Debug, Args)]
struct FindArgs {
    /// 在链接名称、配置名称和维护表简称中查找
    #[arg(long)]
    query: Option<String>,
    #[arg(long)]
    shop_id: Option<String>,
    #[arg(long)]
    goods_id: Option<String>,
    #[arg(long)]
    sku: Option<String>,
    #[arg(long)]
    spu: Option<String>,
    #[arg(long, default_value_t = 20, value_parser = clap::value_parser!(u32).range(1..=100))]
    limit: u32,
    #[arg(long, default_value_t = 0)]
    offset: u64,
    #[arg(long)]
    revision: Option<u64>,
}

fn request(method: &str, params: Value) -> Request {
    Request {
        protocol_version: PROTOCOL_VERSION,
        request_id: uuid::Uuid::new_v4().to_string(),
        method: method.to_owned(),
        params,
    }
}

fn input_object(path: &PathBuf) -> Result<Value, AgentError> {
    let file = File::open(path)
        .map_err(|e| AgentError::new("INPUT_READ_FAILED", format!("无法读取 input 文件：{e}")))?;
    let mut bytes = Vec::new();
    // 有界读取同样约束预览与导出输入，不依赖可能在读取时变化的 metadata。
    file.take((MAX_FRAME_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| AgentError::new("INPUT_READ_FAILED", format!("无法读取 input 文件：{e}")))?;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(AgentError::new(
            "INPUT_TOO_LARGE",
            "input 文件不能超过 1 MiB",
        ));
    }
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|e| AgentError::new("INVALID_JSON", format!("input 不是有效 JSON：{e}")))?;
    if !value.is_object() {
        return Err(AgentError::new("INVALID_INPUT", "input 必须是 JSON 对象"));
    }
    Ok(value)
}

#[test]
fn data_export_cli_accepts_selection_and_uses_background_method() {
    let output = std::env::temp_dir().to_string_lossy().into_owned();
    let cli = Cli::try_parse_from([
        "diytools-agent",
        "data",
        "export",
        "--shop-id",
        "intel",
        "--output-dir",
        &output,
        "--operation-id",
        "00000000-0000-4000-8000-000000000001",
        "--include",
        "sources,configs",
        "--include-deleted",
        "--wait-ms",
        "2500",
    ])
    .unwrap();
    let request = command_request(&cli.command).unwrap();
    assert_eq!(request.method, "data.export");
    assert_eq!(request.params["include"], json!(["sources", "configs"]));
    assert_eq!(request.params["includeDeleted"], true);
    assert_eq!(cli.wait_ms, Some(2500));
    assert!(wait::supported(&request.method));
    assert!(request.params.get("format").is_none());
    let mut args = vec!["diytools-agent", "data", "export", "--shop-id", "all",
        "--output-dir", &output, "--operation-id", "00000000-0000-4000-8000-000000000002"];
    args.extend(["--format","both"]);
    let cli = Cli::try_parse_from(args.clone()).unwrap();
    let request = command_request(&cli.command).unwrap();
    assert_eq!(request.params["shopId"], "all");
    assert_eq!(request.params["format"], "both");
    *args.last_mut().unwrap() = "xlsx";
    assert!(Cli::try_parse_from(args).is_err());
}

fn command_request(command: &Command) -> Result<Request, AgentError> {
    match command {
        Command::Mcp(_) => Err(AgentError::new("INVALID_ARGUMENT", "MCP 使用独立会话入口")),
        Command::Categories { command } => match command {
            CategoriesCommand::List { shop_id, product_ids } => Ok(request(
                "categories.list",
                json!({"shopId":shop_id,"productIds":product_ids,"operationId":uuid::Uuid::new_v4().to_string()}),
            )),
            CategoriesCommand::Plan(plan) => plan.request("categories.preview", "categories.apply"),
        },
        Command::Changes { command } => command.request("changes.preview", "changes.apply"),
        Command::Draft { command } => command.request("draft.preview", "draft.apply"),
        Command::Export {
            input,
            operation_id: operation,
        } => {
            let mut params = input_object(input)?;
            if params.get("operationId").is_some() {
                return Err(AgentError::new(
                    "INVALID_INPUT",
                    "operationId 只通过 --operation-id 提供",
                ));
            }
            if let Some(source) = params.get("sourceOperationId") {
                let source = source.as_str().ok_or_else(|| {
                    AgentError::new("INVALID_INPUT", "sourceOperationId 必须为 UUID")
                })?;
                params["sourceOperationId"] =
                    json!(operation_id(source).map_err(|e| AgentError::new("INVALID_INPUT", e))?);
            }
            params["operationId"] = json!(operation);
            Ok(request("export.start", params))
        }
        Command::Jobs {
            command:
                JobsCommand::Status {
                    job_id,
                    operation_id,
                },
        } => Ok(request(
            "jobs.status",
            match job_id {
                Some(id) => json!({"jobId":id}),
                None => json!({"operationId":operation_id}),
            },
        )),
        Command::Sync {
            command: SyncCommand::Run { operation_id },
        } => Ok(request("sync.run", json!({"operationId":operation_id}))),
        Command::Status | Command::Doctor => Ok(request("status", json!({}))),
        Command::Shops { .. } => Ok(request("shops.list", json!({}))),
        Command::Sources { command } => command.request(),
        Command::Data { command } => command.request(),
        Command::Inventory { command } => command.request(),
        Command::Activity { command } => command.request(),
        Command::Configs {
            command: ConfigsCommand::Get { config_id, shop_id },
        } => {
            let mut params = json!({"configId": config_id});
            if let Some(shop) = shop_id {
                params["shopId"] = json!(shop);
            }
            Ok(request("configs.get", params))
        }
        Command::Configs {
            command: ConfigsCommand::Find(args),
        } => {
            if args.offset > 0 && args.revision.is_none() {
                return Err(AgentError::new(
                    "INVALID_ARGUMENT",
                    "offset 大于 0 时必须提供 --revision，确保分页来自同一已保存快照",
                ));
            }
            let mut params = Map::new();
            for (key, value) in [
                ("shopId", &args.shop_id),
                ("query", &args.query),
                ("goodsId", &args.goods_id),
                ("sku", &args.sku),
                ("spu", &args.spu),
            ] {
                if let Some(value) = value {
                    params.insert(key.into(), json!(value));
                }
            }
            params.insert("limit".into(), json!(args.limit));
            params.insert("offset".into(), json!(args.offset));
            if let Some(revision) = args.revision {
                params.insert("revision".into(), json!(revision));
            }
            queries::checked("configs.find", Value::Object(params))
        }
        Command::Request { method, input } => {
            let params = match input {
                Some(path) => input_object(path)?,
                None => json!({}),
            };
            queries::checked(method, params)
        }
    }
}

fn print_response(response: &Response, json_mode: bool, doctor: bool) {
    // 错误始终使用同一种 envelope；stdout 不混入日志或帮助提示。
    if json_mode || !response.ok {
        println!(
            "{}",
            serde_json::to_string(response).expect("response is serializable")
        );
        return;
    }
    if doctor {
        println!(
            "本机实例连接正常。读取范围和权限见 status。长任务排队后请通过 jobs status 查询终态。"
        );
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&response.data).expect("data is serializable")
    );
}

fn fail(request: &Request, error: AgentError) -> ExitCode {
    print_response(&Response::failure(request, error), true, false);
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) =>
        {
            print!("{error}");
            return ExitCode::SUCCESS;
        }
        Err(error) => {
            return fail(
                &request("cli", json!({})),
                AgentError::new("INVALID_ARGUMENT", error.to_string()),
            );
        }
    };
    // MCP 的 stdout 只能包含 JSON-RPC；连接错误在工具结果中返回。
    if let Command::Mcp(options) = &cli.command {
        if cli.wait_ms.is_some() {
            eprintln!("MCP 请在具体工具的参数中提供 waitMs");
            return ExitCode::from(2);
        }
        return mcp::run(options, cli.instance.as_deref());
    }
    let diagnostic_request = request("cli", json!({}));
    let instance = match cli
        .instance
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        Some(instance) => instance,
        None => {
            return fail(
                &diagnostic_request,
                AgentError::new(
                    "INSTANCE_REQUIRED",
                    "必须通过 --instance desktop-PID 指定已启用 Agent 入口的桌面实例",
                ),
            );
        }
    };
    let request = match command_request(&cli.command) {
        Ok(request) => request,
        Err(error) => return fail(&diagnostic_request, error),
    };
    let doctor = matches!(cli.command, Command::Doctor);
    if cli.wait_ms.is_some() && !wait::supported(&request.method) {
        return fail(
            &request,
            AgentError::new("INVALID_ARGUMENT", "只有异步任务支持 --wait-ms"),
        );
    }
    let mut response = match wait::call(instance, &request, cli.wait_ms.unwrap_or(0)) {
        Ok(response) => response,
        Err(error) => return fail(&request, error),
    };
    if doctor && response.ok {
        let capabilities = response
            .data
            .as_ref()
            .and_then(|status| status.get("capabilities"))
            .cloned()
            .unwrap_or_else(|| json!([]));
        let supports = |method: &str| {
            capabilities
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(method)))
        };
        let nas = response
            .data
            .as_ref()
            .is_some_and(|status| status["snapshot"] == "nasSaved");
        response.data = Some(json!({
            "status": response.data,
            "authorization": if nas { "currentWindowsUserAndWorkbenchLogin" } else { "currentWindowsUser" },
            "dataScope": "savedSnapshotOnly",
            "writesSupported": supports("categories.apply") || supports("changes.apply") || supports("draft.apply") || supports("sources.apply"),
            "syncSupported": supports("sync.run"),
            "capabilities": capabilities
        }));
    }
    let success = response.ok;
    print_response(&response, cli.json, doctor);
    if success {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}
