//! 合成运营成员、独立命名管道和内存 SQLite，不启动安装目录的工作台。
use super::*;
use diytools_agent_core::transport;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn member() -> Value {
    json!({"shops":[{"shop_id":"intel","role":"operations"}],"shop_capabilities":{
        "intel":{"data_source":"intel_live","workspace_writes":true,"configuration_writes":true}
    }})
}

#[test]
fn categories_need_separate_permission_and_shop_writes() {
    let mut flags = Flags {
        write_configs: true,
        ..Default::default()
    };
    let mut me = member();
    assert!(
        gate(
            true,
            &flags,
            &me,
            "categories.list",
            Some("intel"),
            false,
            false
        )
        .is_ok()
    );
    for method in ["categories.preview", "categories.apply"] {
        assert!(!flags.permits(method));
    }
    flags.write_configs = false;
    flags.write_link_categories = true;
    assert!(!flags.permits("changes.apply"));
    for claimed in [false, true] {
        assert!(
            gate(
                true,
                &flags,
                &me,
                "categories.apply",
                Some("intel"),
                false,
                claimed
            )
            .is_ok()
        );
        assert!(
            gate(
                true,
                &flags,
                &me,
                "categories.apply",
                Some("jonsbo"),
                false,
                claimed
            )
            .is_err()
        );
        assert!(
            gate(
                false,
                &flags,
                &me,
                "categories.apply",
                Some("intel"),
                false,
                claimed
            )
            .is_err()
        );
    }
    me["shop_capabilities"]["intel"]["configuration_writes"] = json!(false);
    assert!(
        gate(
            true,
            &flags,
            &me,
            "categories.preview",
            Some("intel"),
            false,
            false
        )
        .is_err()
    );
    me["shops"][0]["role"] = json!("viewer");
    assert!(
        gate(
            true,
            &flags,
            &me,
            "categories.list",
            Some("intel"),
            false,
            false
        )
        .is_err()
    );
}

#[test]
#[ignore = "显式指定本工作树构建的 DIYTOOLS_AGENT_CLI_PATH，使用 Node 24 运行隔离工作台"]
fn categories_cli_roundtrip() {
    let cli = std::env::var_os("DIYTOOLS_AGENT_CLI_PATH").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let session = uuid::Uuid::new_v4().to_string();
    let instance = format!("categories-{session}");
    let queue = Arc::new(AgentJobs::open_nas(dir.path()).unwrap());
    queue.ready_in_shop(&session, true, Some("intel")).unwrap();
    let policy = Arc::new(Policy::open(dir.path()).unwrap());
    let check = {
        let policy = policy.clone();
        move |method: &str, shop: Option<&str>, claimed| {
            let (enabled, flags) = policy.get("fixture")?;
            gate(enabled, &flags, &member(), method, shop, false, claimed)
        }
    };
    let _pipe = transport::serve(
        &instance,
        Arc::new({
            let jobs = queue.clone();
            let gate = check.clone();
            move |req| {
                let run = || {
                    req.validate()?;
                    assert!(METHODS.contains(&req.method.as_str()));
                    let (shop, _) = jobs.nas_target(&req.method, &req.params)?;
                    gate(&req.method, shop.as_deref(), false)?;
                    jobs.dispatch_at(&req.method, &req.params, shop.as_deref())
                };
                match run() {
                    Ok(data) => Response::success(&req, data),
                    Err(e) => Response::failure(&req, e),
                }
            }
        }),
    )
    .unwrap();
    let mut worker = Command::new("node")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args(["../tests/agent-categories-fixture.mjs", "--category-bridge"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let mut output = BufReader::new(worker.stdout.take().unwrap());
    let call = |args: &[&str]| {
        let raw = Command::new(&cli)
            .args(["--json", "--instance", &instance])
            .args(args)
            .output()
            .unwrap();
        let reply: Value = serde_json::from_slice(&raw.stdout).unwrap();
        println!("{reply}");
        reply
    };
    let mut execute = |args: &[&str]| {
        let job = call(args);
        assert_eq!(job["data"]["status"], "queued");
        let claim = queue
            .claim_checked(&session, |job| {
                let method = job["method"].as_str().unwrap();
                let (shop, _) = queue.nas_target(method, &job["params"])?;
                check(method, shop.as_deref(), true)
            })
            .unwrap();
        let id = claim["id"].as_str().unwrap();
        let token = claim["claimToken"].as_str().unwrap();
        writeln!(input, "{claim}").unwrap();
        loop {
            let mut line = String::new();
            output.read_line(&mut line).unwrap();
            let reply: Value = serde_json::from_str(&line).unwrap();
            if let Some(action) = reply["action"].as_str() {
                let p = &reply["payload"];
                let shop = p["shopId"].as_str();
                if action == "preflight" {
                    check("categories.apply", shop, true).unwrap();
                } else {
                    assert_eq!(action, "step.confirm");
                }
                queue
                    .record_step(
                        &session,
                        id,
                        token,
                        p["stepIndex"].as_u64().unwrap() as usize,
                        shop,
                        p.get("receipt"),
                    )
                    .unwrap();
                writeln!(input, "ok").unwrap();
            } else {
                queue
                    .complete_session(
                        &session,
                        id,
                        token,
                        reply.get("result").cloned(),
                        reply.get("error").cloned(),
                    )
                    .unwrap();
                break;
            }
        }
        call(&["jobs", "status", "--job-id", id])["data"].clone()
    };
    let list = [
        "categories",
        "list",
        "--shop-id",
        "intel",
        "--product-id",
        "A",
        "--product-id",
        "B",
        "--product-id",
        "X",
    ];
    let initial = execute(&list);
    assert_eq!(initial["result"]["items"][0]["currentCategory"], "");
    assert_eq!(initial["result"]["items"][2]["code"], "NOT_FOUND");
    let options = initial["result"]["categories"].as_array().unwrap();
    assert!(options.contains(&json!("本店专区")) && !options.contains(&json!("外店专区")));
    assert_eq!(
        call(&["categories", "list", "--shop-id", "jonsbo"])["error"]["code"],
        "FORBIDDEN"
    );
    let file = dir.path().join("request.json");
    let preview = ["categories", "preview", "--input", file.to_str().unwrap()];
    let target = |id: &str, from: &str, to: &str| json!({"productId":id,"expectedCategory":from,"category":to});
    let save = |targets: Value| {
        fs::write(
            &file,
            json!({"shopId":"intel","targets":targets}).to_string(),
        )
        .unwrap()
    };
    let a = target("A", "", "日常主推链接");
    save(json!([a]));
    assert_eq!(call(&preview)["error"]["code"], "PERMISSION_DENIED");
    policy
        .update("fixture", &json!({"writeLinkCategories":true}), false, true)
        .unwrap();
    for invalid in [
        json!([a, a]),
        json!([{"productId":"*","category":"x","expectedCategory":""}]),
        json!([{"productId":"A","expectedCategory":"","category":"本店专区","spu":"x"}]),
    ] {
        save(invalid);
        assert_eq!(call(&preview)["error"]["code"], "INVALID_PARAMS");
    }
    save(json!([
        a,
        target("B", "本店专区", "24期主机专区"),
        target("C", "日常主推链接", "日常主推链接")
    ]));
    let p = execute(&preview);
    let apply = |p: &Value| {
        [
            "categories".to_owned(),
            "apply".into(),
            "--plan-id".into(),
            p["result"]["planId"].as_str().unwrap().to_owned(),
            "--operation-id".into(),
            uuid::Uuid::new_v4().to_string(),
        ]
    };
    let args = apply(&p);
    let result = execute(&args.each_ref().map(String::as_str));
    assert_eq!(result["status"], "succeeded");
    assert_eq!(result["result"]["items"][0]["verifiedCount"], 2);
    assert_eq!(result["result"]["items"][2]["status"], "unchanged");
    let after = execute(&list);
    assert_eq!(
        after["result"]["items"][0]["currentCategory"],
        "日常主推链接"
    );
    assert_eq!(
        after["result"]["items"][1]["currentCategory"],
        "24期主机专区"
    );
    save(json!([
        target("A", "日常主推链接", "24期主机专区"),
        target("D", "", "日常主推链接"),
        target("X", "", "日常主推链接"),
        target("B", "24期主机专区", "外店专区")
    ]));
    let args = apply(&execute(&preview));
    let result = execute(&args.each_ref().map(String::as_str));
    assert_eq!(result["status"], "failed");
    assert_eq!(result["result"]["partialSuccess"], true);
    assert_eq!(result["result"]["items"][1]["code"], "UNSAVED_DRAFT");
    assert_eq!(result["result"]["items"][2]["code"], "NOT_FOUND");
    assert_eq!(result["result"]["items"][3]["code"], "INVALID_CATEGORY");
    drop(input);
    assert!(worker.wait().unwrap().success());
}
