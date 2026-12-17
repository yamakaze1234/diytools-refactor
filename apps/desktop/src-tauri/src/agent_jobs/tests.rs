use super::*;

#[test]
fn data_export_recovers_a_published_directory_if_the_process_restarts_before_receipt() {
    use crate::agent_files::PreparedDataExport;
    let root = tempfile::tempdir().unwrap();
    let records = root.path().join("jobs");
    let output = root.path().join("exports");
    fs::create_dir_all(&records).unwrap();
    fs::create_dir_all(&output).unwrap();
    let queue = AgentJobs::open_nas(&records).unwrap();
    let input = json!({"shopId":"intel","outputDir":output,"operationId":Uuid::new_v4()});
    queue
        .dispatch_at("data.export", &input, Some("intel"))
        .unwrap();
    let (id, _, _) = queue.claim_data_export().unwrap().unwrap();
    let prepared=PreparedDataExport::prepare(&output,&id,json!({"revision":"fixture","counts":{"sources":1,"configs":0},"stockRedacted":true,"warnings":[]}),
        vec![("sources.json",json!([{"goodsId":"90"}]))],DataFormat::Json).unwrap();
    assert!(!Path::new(prepared.receipt()["directory"].as_str().unwrap()).exists());
    queue.stage_data_export(&id, prepared.receipt()).unwrap();
    let receipt = prepared.publish().unwrap();
    assert_eq!(receipt["files"].as_array().unwrap().len(), 2);
    assert!(PreparedDataExport::prepare(&output, &id, json!({}), vec![], DataFormat::Json).is_err());
    drop(queue);
    let queue = AgentJobs::open_nas(&records).unwrap();
    queue
        .dispatch_at("data.export", &input, Some("intel"))
        .unwrap();
    let (restarted, _, checkpoint) = queue.claim_data_export().unwrap().unwrap();
    assert_eq!(restarted, id);
    let recovered = PreparedDataExport::verify_published(&output, &id, &checkpoint.unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(recovered, receipt);
    queue.finish_data_export(&id, Ok(recovered)).unwrap();
    assert_eq!(
        queue.dispatch("jobs.status", &json!({"jobId":id})).unwrap()["status"],
        "succeeded"
    );
}

#[test]
fn data_export_is_claimed_in_background_and_replays_the_same_receipt() {
    let root = tempfile::tempdir().unwrap();
    let jobs = AgentJobs::open_nas(root.path()).unwrap();
    let input = json!({"shopId":"intel","outputDir":root.path(),"operationId":Uuid::new_v4()});
    let queued = jobs
        .dispatch_at("data.export", &input, Some("intel"))
        .unwrap();
    assert_eq!(queued["status"], "queued");
    assert!(jobs.claim().unwrap().is_none());
    let (id, args, checkpoint) = jobs.claim_data_export().unwrap().unwrap();
    assert!(checkpoint.is_none());
    assert_eq!(queued["jobId"], id);
    assert_eq!(args["include"], json!(["sources", "configs"]));
    assert!(jobs.claim_data_export().unwrap().is_none());
    assert_eq!(
        jobs.dispatch("jobs.status", &json!({"jobId":id})).unwrap()["status"],
        "running"
    );
    let receipt = json!({"directory":"fixture","files":[]});
    jobs.finish_data_export(&id, Ok(receipt.clone())).unwrap();
    drop(jobs);
    let jobs = AgentJobs::open_nas(root.path()).unwrap();
    let result = jobs
        .dispatch_at("data.export", &input, Some("intel"))
        .unwrap();
    assert_eq!(result["status"], "succeeded");
    assert_eq!(result["result"], receipt);
    assert!(jobs.claim_data_export().unwrap().is_none());
}

#[test]
fn nas_export_journal_preserves_the_legacy_queue_and_recovers_mixed_logs() {
    let root = tempfile::tempdir().unwrap();
    let queue = AgentJobs::open_nas(root.path()).unwrap();
    queue.ready().unwrap();
    let ordinary = queue.dispatch_at("sync.run", &json!({"operationId":operation()}), Some("intel")).unwrap();
    let input = json!({"shopId":"all","outputDir":root.path(),"operationId":operation(),"format":"both"});
    let export = queue.dispatch_at("data.export", &input, Some("all")).unwrap();
    let legacy_path = root.path().join("jobs.json");
    let export_path = root.path().join("data-export-jobs.json");
    assert_eq!(load_journal(&legacy_path).unwrap().jobs[0].id, ordinary["jobId"]);
    assert_eq!(load_journal(&export_path).unwrap().jobs[0].id, export["jobId"]);
    assert_eq!(load_journal(&legacy_path).unwrap().jobs.len(), 1);
    let conflict = json!({"operationId":input["operationId"]});
    assert_eq!(queue.dispatch_at("sync.run", &conflict, Some("intel")).unwrap_err().code, "OPERATION_ID_CONFLICT");

    // 模拟迁移中断在写出新版导出日志之后，旧日志仍有同一任务。
    {
        let runtime = queue.lock().unwrap();
        persist(&legacy_path, &runtime.journal, |_| true).unwrap();
    }
    drop(queue);
    let reopened = AgentJobs::open_nas(root.path()).unwrap();
    let regular = load_journal(&legacy_path).unwrap();
    assert_eq!(regular.jobs.len(), 1);
    assert_eq!(regular.jobs[0].method, "sync.run");
    assert_eq!(load_journal(&export_path).unwrap().jobs.len(), 1);
    assert_eq!(reopened.dispatch("jobs.status", &json!({"jobId":export["jobId"]})).unwrap()["status"], "interrupted");
    assert_eq!(reopened.dispatch_at("data.export", &input, Some("all")).unwrap()["jobId"], export["jobId"]);
}

#[test]
fn data_export_freezes_cross_shop_scope_and_format_for_retries() {
    let root = tempfile::tempdir().unwrap();
    let queue = AgentJobs::open_nas(root.path()).unwrap();
    let input = json!({"shopId":"all","outputDir":root.path(),"operationId":operation(),"format":"both"});
    let job = queue.dispatch_at("data.export", &input, Some("all")).unwrap();
    let (id, args, _) = queue.claim_data_export().unwrap().unwrap();
    assert_eq!(args["shopId"], "all");
    assert_eq!(args["format"], "both");
    assert_eq!(queue.nas_status_shop(&id).unwrap().as_deref(), Some("all"));
    assert_eq!(queue.dispatch_at("data.export", &input, Some("all")).unwrap()["jobId"], job["jobId"]);
    let mut conflicting = input.clone();
    conflicting["format"] = json!("csv");
    assert_eq!(queue.dispatch_at("data.export", &conflicting, Some("all")).unwrap_err().code, "OPERATION_ID_CONFLICT");
    conflicting["format"] = json!("xlsx");
    assert_eq!(queue.dispatch_at("data.export", &conflicting, Some("all")).unwrap_err().code, "INVALID_PARAMS");

    let previous = json!({"shopId":"intel","outputDir":root.path(),"operationId":operation()});
    let before = queue.dispatch_at("data.export", &previous, Some("intel")).unwrap();
    let mut explicit = previous;
    explicit["format"] = json!("json");
    assert_eq!(queue.dispatch_at("data.export", &explicit, Some("intel")).unwrap()["jobId"], before["jobId"]);
}

#[test]
fn offline_mode_rejects_full_data_export_before_creating_a_job() {
    let (_, _, offline) = fixture();
    let error = offline.dispatch("data.export", &json!({})).unwrap_err();
    assert_eq!(error.code, "NAS_MODE_REQUIRED");
    assert_eq!(error.message, "全量数据导出需要三店 NAS 工作台");
    assert!(offline.claim_data_export().unwrap().is_none());
}

#[test]
fn nas_inventory_pages_survive_restart_and_do_not_expose_items_in_status() {
    let (folder, _, offline) = fixture();
    let input = json!({"shopId":"intel","operationId":operation(),"limit":1});
    assert_eq!(offline.dispatch("inventory.check", &input).unwrap_err().code, "NAS_MODE_REQUIRED");
    let directory = folder.join("member-a");
    let jobs = AgentJobs::open_nas(&directory).unwrap();
    jobs.ready().unwrap();
    let record = jobs.dispatch("inventory.check", &input).unwrap();
    let id = record["jobId"].as_str().unwrap();
    assert_eq!(jobs.inventory_shop(id).unwrap(), "intel");
    assert_eq!(jobs.claim().unwrap().unwrap()["id"], id);
    // 同一次巡检的汇总和切片保存在原任务内，重开工作台也不能重新取数。
    let snapshot = json!({"shopId":"intel","checkedAt":"2026-01-01T00:00:00Z","counts":{"out":2},
        "threshold":5,"linkCount":2,"configCount":3,"total":2,"items":[{"goodsId":"11"},{"goodsId":"22"}]});
    jobs.complete(id, Some(snapshot), None).unwrap();
    let reloaded = AgentJobs::open_nas(&directory).unwrap();
    let status = reloaded.dispatch("jobs.status", &json!({"jobId":id})).unwrap();
    assert_eq!(status["result"]["configCount"], 3);
    assert!(status["result"].get("items").is_none());
    let first = reloaded.dispatch("inventory.check", &json!({"jobId":id})).unwrap();
    let second = reloaded.dispatch("inventory.check", &json!({"jobId":id,"offset":1})).unwrap();
    assert_eq!(first["result"]["items"], json!([{"goodsId":"11"}]));
    assert_eq!(first["result"]["nextOffset"], 1);
    assert_eq!(second["result"]["items"], json!([{"goodsId":"22"}]));
    assert!(second["result"]["nextOffset"].is_null());
    assert_eq!(first["result"]["checkedAt"],second["result"]["checkedAt"]);
    let isolated = AgentJobs::open_nas(&folder.join("member-b")).unwrap();
    assert_eq!(isolated.inventory_shop(id).unwrap_err().code, "JOB_NOT_FOUND");
    for bad in [json!({"jobId":id,"limit":0}), json!({"jobId":id,"shopId":"intel"}),
        json!({"shopId":"intel","operationId":operation(),"threshold":-1})] {
        assert_eq!(reloaded.dispatch("inventory.check", &bad).unwrap_err().code, "INVALID_PARAMS");
    }
}

#[test]
fn config_fields_protocol_validates_prices_skus_and_guards() {
    let valid = json!({"operationId":operation(),"request":{"shopId":"intel","action":{"type":"configFields"},"targets":[{"configId":"c1","expected":{"spu":"123","shortName":"配置1","price":100,"skuId":""},"changes":{"price":99.99,"skuId":"90071992547409931234"}}]}});
    assert!(validate("changes.preview", &valid).is_ok());
    for changes in [json!({"price":-1}),json!({"price":1.001}),json!({"price":"1"}),json!({"skuId":123}),json!({"skuId":""}),json!({"skuId":"abc"}),json!({"name":"x"}),json!({})] {
        let mut bad=valid.clone();bad["request"]["targets"][0]["changes"]=changes;
        assert!(validate("changes.preview", &bad).is_err());
    }
    let mut bad=valid.clone();bad["request"]["targets"][0]["expected"].as_object_mut().unwrap().remove("price");
    assert!(validate("changes.preview", &bad).is_err());
    let mut bad=valid.clone();bad["request"]["targets"]=json!(vec![valid["request"]["targets"][0].clone();65]);
    assert!(validate("changes.preview", &bad).is_err());
}

#[test]
fn changes_preview_accepts_sales_hold_fields_for_every_action() {
    let config_target = json!({"configId":"c1","expected":{"spu":"123","shortName":"配置1","price":100},"changes":{"price":99.99}});
    let part_target = json!({"configId":"c1","partIndex":0});
    // 五类变更共用经 UTF-16 计数的标签校验，也接受明确关闭冻结。
    for (action, target) in [
        (json!({"type":"configFields"}), &config_target),
        (json!({"type":"replace","sourceId":"src"}), &part_target),
        (json!({"type":"quantity","quantity":2}), &part_target),
        (json!({"type":"displayName","value":"新名称"}), &part_target),
        (json!({"type":"upgrade","value":"+100 元"}), &part_target),
    ] {
        let mut params = json!({"operationId":operation(),"request":{
            "shopId":"intel","action":action,"targets":[target],"holdSales":true,"batchLabel":"🚀".repeat(100)
        }});
        assert!(validate("changes.preview", &params).is_ok());
        params["request"]["holdSales"] = json!(false);
        assert!(validate("changes.preview", &params).is_ok());
        for value in [Value::Null, json!("true"), json!(1), json!([])] {
            let mut invalid = params.clone();
            invalid["request"]["holdSales"] = value;
            assert_eq!(validate("changes.preview", &invalid).unwrap_err().code, "INVALID_PARAMS");
        }
        for value in [Value::Null, json!(false), json!(""), json!(" \t"), json!("🚀".repeat(101))] {
            let mut invalid = params.clone();
            invalid["request"]["batchLabel"] = value;
            assert_eq!(validate("changes.preview", &invalid).unwrap_err().code, "INVALID_PARAMS");
        }
    }
}

#[test]
fn config_fields_protocol_checks_fee_rate_and_requires_its_baseline() {
    let mut params = json!({"operationId":operation(),"request":{"shopId":"intel","action":{"type":"configFields"},
        "targets":[{"configId":"c1","expected":{"spu":"123","shortName":"配置1","overviewFeeRate":null},"changes":{"overviewFeeRate":4}}]}});
    for rate in [json!(0), json!(2), json!(4), json!(30), json!(2.1234)] {
        params["request"]["targets"][0]["changes"]["overviewFeeRate"] = rate;
        assert!(validate("changes.preview", &params).is_ok());
    }
    for rate in [json!(-0.1), json!(30.0001), json!(1.12345), json!("4"), Value::Null] {
        params["request"]["targets"][0]["changes"]["overviewFeeRate"] = rate;
        let rejected = validate("changes.preview", &params).unwrap_err();
        assert_eq!(rejected.code, "INVALID_PARAMS");
        assert!(rejected.message.contains("运营费率"));
    }
    let target = &mut params["request"]["targets"][0];
    target["changes"] = json!({"price":99.99,"skuId":"0007","overviewFeeRate":4});
    target["expected"] = json!({"spu":"123","shortName":"配置1","price":100,"skuId":"","overviewFeeRate":2});
    assert!(validate("changes.preview", &params).is_ok());
    params["request"]["targets"][0]["expected"].as_object_mut().unwrap().remove("overviewFeeRate");
    assert_eq!(validate("changes.preview", &params).unwrap_err().code, "INVALID_PARAMS");
}

#[test]
fn completion_ack_can_be_retried_after_persist_without_blocking_next_task() {
    let (folder, _, jobs) = fixture();
    let session = operation();
    jobs.ready_session(&session, true).unwrap();
    jobs.dispatch("changes.preview", &preview(&operation()))
        .unwrap();
    let claimed = jobs.claim_session(&session).unwrap().unwrap();
    let id = claimed["id"].as_str().unwrap();
    let token = claimed["claimToken"].as_str().unwrap();
    let result = json!({"plan":{"changes":[]},"summary":{"a":1,"b":2},"localSave":"unchanged"});
    // 第一次 complete 已经落盘，但将 IPC 响应视为丢失；两次重传仅确认原回执。
    jobs.complete_session(&session, id, token, Some(result.clone()), None)
        .unwrap();
    let before = fs::read(folder.join("agent/jobs.json")).unwrap();
    for _ in 0..2 {
        jobs.complete_session(&session, id, token, Some(result.clone()), None)
            .unwrap();
    }
    assert_eq!(fs::read(folder.join("agent/jobs.json")).unwrap(), before);
    let reordered: Value = serde_json::from_str(
        r#"{"localSave":"unchanged","summary":{"b":2,"a":1},"plan":{"changes":[]}}"#,
    )
    .unwrap();
    jobs.complete_session(&session, id, token, Some(reordered), None)
        .unwrap();
    assert_eq!(
        jobs.complete_session(
            &session,
            id,
            token,
            Some(json!({"plan":{},"summary":{}})),
            None
        )
        .unwrap_err()
        .code,
        "JOB_COMPLETION_CONFLICT"
    );
    jobs.dispatch("sync.run", &json!({"operationId":operation()}))
        .unwrap();
    let next = jobs.claim_session(&session).unwrap().unwrap();
    let next_id = next["id"].as_str().unwrap();
    let next_token = next["claimToken"].as_str().unwrap();
    let failure = json!({"code":"SYNC_INCOMPLETE","message":"pending"});
    jobs.complete_session(&session, next_id, next_token, None, Some(failure.clone()))
        .unwrap();
    jobs.complete_session(&session, next_id, next_token, None, Some(failure))
        .unwrap();
    assert!(jobs.claim_session(&session).unwrap().is_none());
    jobs.ready_session(&operation(), true).unwrap();
    assert_eq!(
        jobs.complete_session(&session, id, token, Some(result), None)
            .unwrap_err()
            .code,
        "UI_SESSION_STALE"
    );
}

#[test]
fn failed_apply_with_saved_receipt_reconciles_original_live_ui_but_new_session_recovers_directly() {
    for new_session in [false, true] {
        let (_, store, jobs) = fixture();
        let plan = successful_preview(&jobs);
        let session = operation();
        jobs.ready_session(&session, true).unwrap();
        let op = operation();
        let params = json!({"operationId":op,"planId":plan});
        let submitted = jobs.dispatch("changes.apply", &params).unwrap();
        let claimed = jobs.claim_session(&session).unwrap().unwrap();
        let id = claimed["id"].as_str().unwrap();
        let token = claimed["claimToken"].as_str().unwrap();
        let receipt =
            json!({"operationId":op,"revision":9,"configs":[{"id":"config","name":"SQL已保存"}]});
        let c = Connection::open(&store.path).unwrap();
        c.execute(
            "INSERT INTO workbench_receipts VALUES(?1,'synthetic',?2)",
            rusqlite::params![op, receipt.to_string()],
        )
        .unwrap();
        jobs.complete_session(
            &session,
            id,
            token,
            None,
            Some(json!({"code":"HTTP_503","message":"保存响应丢失"})),
        )
        .unwrap();
        // 已保存操作的恢复不应因原预览 TTL 到期而被阻止。
        jobs.lock()
            .unwrap()
            .journal
            .jobs
            .iter_mut()
            .find(|job| job.id == plan)
            .unwrap()
            .updated_at = now() - PLAN_TTL_MS - 1;
        let active = if new_session {
            let next = operation();
            jobs.ready_session(&next, true).unwrap();
            next
        } else {
            session.clone()
        };
        let retry = jobs.dispatch("changes.apply", &params).unwrap();
        assert_eq!(retry["jobId"], submitted["jobId"]);
        if new_session {
            assert_eq!(retry["status"], "succeeded");
            assert!(jobs.claim_session(&active).unwrap().is_none());
        } else {
            assert_eq!(retry["status"], "queued");
            let reconciled = jobs.claim_session(&active).unwrap().unwrap();
            assert_eq!(reconciled["params"]["savedReceipt"], receipt);
            assert!(reconciled["params"]["plan"].is_object());
            assert_eq!(
                jobs.complete_session(&active, id, token, Some(json!({"localSave":"saved"})), None)
                    .unwrap_err()
                    .code,
                "JOB_CLAIM_STALE"
            );
            jobs.complete_session(
                &active,
                id,
                reconciled["claimToken"].as_str().unwrap(),
                Some(json!({"localSave":"saved","revision":9,"receipt":receipt})),
                None,
            )
            .unwrap();
        }
        assert_eq!(
            c.query_row::<i64, _, _>("SELECT count(*) FROM workbench_receipts", [], |r| r.get(0))
                .unwrap(),
            1
        );
    }
}

#[test]
fn new_ui_session_interrupts_without_replaying_and_stale_completions_cannot_win() {
    let (_, _, jobs) = fixture();
    let plan = successful_preview(&jobs);
    let first = operation();
    let second = operation();
    jobs.ready_session(&first, true).unwrap();
    let params = json!({"operationId":operation(),"planId":plan});
    let submitted = jobs.dispatch("changes.apply", &params).unwrap();
    let id = submitted["jobId"].as_str().unwrap();
    let old = jobs.claim_session(&first).unwrap().unwrap();
    let old_token = old["claimToken"].as_str().unwrap();
    jobs.ready_session(&second, true).unwrap();
    assert_eq!(
        jobs.dispatch("jobs.status", &json!({"jobId":id})).unwrap()["status"],
        "interrupted"
    );
    assert!(jobs.claim_session(&second).unwrap().is_none());
    assert_eq!(
        jobs.ready_session(&first, false).unwrap_err().code,
        "UI_SESSION_STALE"
    );
    assert_eq!(
        jobs.ready_session(&first, true).unwrap_err().code,
        "UI_SESSION_STALE"
    );
    assert_eq!(
        jobs.claim_session(&first).unwrap_err().code,
        "UI_SESSION_STALE"
    );
    assert_eq!(
        jobs.complete_session(
            &first,
            id,
            old_token,
            Some(json!({"localSave":"saved"})),
            None
        )
        .unwrap_err()
        .code,
        "UI_SESSION_STALE"
    );
    // 只有显式重试同 operationId 才排队，且新领取标识永不复用旧标识。
    let retry = jobs.dispatch("changes.apply", &params).unwrap();
    assert_eq!(retry["jobId"], id);
    let current = jobs.claim_session(&second).unwrap().unwrap();
    let token = current["claimToken"].as_str().unwrap();
    assert_ne!(token, old_token);
    assert_eq!(
        jobs.complete_session(
            &second,
            id,
            old_token,
            Some(json!({"localSave":"saved"})),
            None
        )
        .unwrap_err()
        .code,
        "JOB_CLAIM_STALE"
    );
    assert_eq!(
        jobs.complete(id, Some(json!({"localSave":"saved"})), None)
            .unwrap_err()
            .code,
        "UI_SESSION_REQUIRED"
    );
    assert_eq!(jobs.claim().unwrap_err().code, "UI_SESSION_REQUIRED");
    jobs.verify_claim(&second, id, token).unwrap();
    jobs.complete_session(
        &second,
        id,
        token,
        Some(json!({"localSave":"saved","revision":8})),
        None,
    )
    .unwrap();
    assert_eq!(
        jobs.verify_claim(&second, id, token).unwrap_err().code,
        "JOB_CLAIM_STALE"
    );
}

#[test]
fn explicit_retry_after_ui_reload_recovers_sql_receipt_without_new_claim_or_write() {
    let (_, store, jobs) = fixture();
    let plan = successful_preview(&jobs);
    let session = operation();
    jobs.ready_session(&session, true).unwrap();
    let op = operation();
    let params = json!({"operationId":op,"planId":plan});
    jobs.dispatch("changes.apply", &params).unwrap();
    jobs.claim_session(&session).unwrap();
    let c = Connection::open(&store.path).unwrap();
    c.execute(
        "INSERT INTO workbench_receipts VALUES(?1,'synthetic',?2)",
        rusqlite::params![
            op,
            json!({"operationId":op,"revision":9,"configs":[{"id":"config"}]}).to_string()
        ],
    )
    .unwrap();
    let next = operation();
    jobs.ready_session(&next, true).unwrap();
    assert!(jobs.claim_session(&next).unwrap().is_none());
    let recovered = jobs.dispatch("changes.apply", &params).unwrap();
    assert_eq!(recovered["status"], "succeeded");
    assert_eq!(recovered["result"]["localSave"], "saved");
    assert!(jobs.claim_session(&next).unwrap().is_none());
    assert_eq!(
        c.query_row::<i64, _, _>("SELECT count(*) FROM workbench_receipts", [], |r| r.get(0))
            .unwrap(),
        1
    );
}

#[test]
fn recovered_apply_retains_private_preview_link_order_and_overlays_saved_targets() {
    let (folder, store, jobs) = fixture();
    jobs.ready().unwrap();
    let submitted = jobs
        .dispatch("changes.preview", &preview(&operation()))
        .unwrap();
    let plan = submitted["jobId"].as_str().unwrap().to_owned();
    jobs.claim().unwrap();
    let context = json!({"revision":7,"configIds":["config"],"configs":[{"id":"first","name":"原链接第一套","private":"context-only"},{"id":"config","name":"原第二套"},{"id":"last","name":"原链接第三套"}]});
    jobs.complete(&plan,Some(json!({"plan":{"changes":[{"id":"config"}]},"exportContext":context,"summary":{"count":1}})),None).unwrap();
    let visible = jobs
        .dispatch("jobs.status", &json!({"jobId":plan}))
        .unwrap();
    assert!(!visible.to_string().contains("context-only"));
    assert!(!visible.to_string().contains("exportContext"));
    let op = operation();
    let params = json!({"planId":plan,"operationId":op});
    jobs.dispatch("changes.apply", &params).unwrap();
    jobs.claim().unwrap();
    drop(jobs);
    let c = Connection::open(&store.path).unwrap();
    c.execute("INSERT INTO workbench_receipts VALUES(?1,'synthetic',?2)",rusqlite::params![op,json!({"operationId":op,"revision":8,"configs":[{"id":"config","name":"已保存第二套"}]}).to_string()]).unwrap();
    let jobs = AgentJobs::new(folder, store).unwrap();
    let result = jobs.dispatch("changes.apply", &params).unwrap();
    assert_eq!(result["status"], "succeeded");
    assert_eq!(result["result"]["revision"], 8);
    assert!(result["result"].get("snapshot").is_none());
    jobs.ready().unwrap();
    jobs.dispatch("export.start",&json!({"operationId":operation(),"sourceOperationId":op,"images":"both","report":true,"outputDir":std::env::temp_dir()})).unwrap();
    let claim = jobs.claim().unwrap().unwrap();
    let snapshot = &claim["params"]["snapshot"];
    assert_eq!(
        snapshot["configs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["first", "config", "last"]
    );
    assert_eq!(snapshot["configs"][1]["name"], "已保存第二套");
    assert_eq!(snapshot["configIds"], json!(["config"]));
    assert_eq!(snapshot["revision"], 8);
    assert_eq!(
        c.query_row::<i64, _, _>("SELECT count(*) FROM workbench_receipts", [], |r| r.get(0))
            .unwrap(),
        1
    );
}

#[test]
fn progress_is_bounded_running_only_public_and_never_writes_journal() {
    let (folder, _, jobs) = fixture();
    jobs.ready().unwrap();
    let submitted = jobs
        .dispatch("sync.run", &json!({"operationId":operation()}))
        .unwrap();
    let id = submitted["jobId"].as_str().unwrap();
    let valid = json!({"phase":"rendering","completed":1,"total":2,"name":"主机/2_配置.png"});
    assert_eq!(
        jobs.progress(id, valid.clone()).unwrap_err().code,
        "JOB_NOT_RUNNING"
    );
    jobs.claim().unwrap();
    let before = fs::read(folder.join("agent/jobs.json")).unwrap();
    jobs.progress(id, valid.clone()).unwrap();
    assert_eq!(
        jobs.dispatch("jobs.status", &json!({"jobId":id})).unwrap()["progress"],
        valid
    );
    assert_eq!(fs::read(folder.join("agent/jobs.json")).unwrap(), before);
    for bad in [
        json!({}),
        json!({"phase":"x","completed":1,"total":2,"sql":"x"}),
        json!({"phase":true,"completed":1,"total":2}),
        json!({"phase":"x","completed":-1,"total":2}),
        json!({"phase":"x","completed":3,"total":2}),
        json!({"phase":"x","completed":1.5,"total":2}),
        json!({"phase":"x","completed":1,"total":100001}),
        json!({"phase":"x","completed":1,"total":2,"name":"x".repeat(1025)}),
        json!({"phase":"x\n","completed":1,"total":2}),
    ] {
        assert_eq!(jobs.progress(id, bad).unwrap_err().code, "INVALID_PARAMS");
    }
    assert_eq!(
        jobs.progress("missing", valid.clone()).unwrap_err().code,
        "JOB_NOT_FOUND"
    );
    jobs.complete(id, Some(json!({"cloudSync":"completed"})), None)
        .unwrap();
    assert_eq!(
        jobs.progress(id, valid).unwrap_err().code,
        "JOB_NOT_RUNNING"
    );
    let persisted: Value =
        serde_json::from_slice(&fs::read(folder.join("agent/jobs.json")).unwrap()).unwrap();
    assert!(persisted["jobs"][0].get("progress").is_none());
}

#[test]
fn old_journal_without_export_context_still_loads_and_running_ui_lease_does_not_reclaim() {
    let (folder, store, jobs) = fixture();
    jobs.ready().unwrap();
    let submitted = jobs
        .dispatch("sync.run", &json!({"operationId":operation()}))
        .unwrap();
    jobs.claim().unwrap();
    {
        jobs.lock().unwrap().ready = Some(Instant::now() - UI_LEASE - Duration::from_secs(1));
    }
    assert!(jobs.claim().unwrap().is_none());
    assert_eq!(
        jobs.dispatch("jobs.status", &json!({"jobId":submitted["jobId"]}))
            .unwrap()["status"],
        "running"
    );
    drop(jobs);
    let path = folder.join("agent/jobs.json");
    let mut raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    raw["jobs"][0]
        .as_object_mut()
        .unwrap()
        .remove("exportContext");
    fs::write(&path, raw.to_string()).unwrap();
    let jobs = AgentJobs::new(folder, store).unwrap();
    assert_eq!(
        jobs.dispatch("jobs.status", &json!({"jobId":submitted["jobId"]}))
            .unwrap()["status"],
        "interrupted"
    );
}
fn fixture() -> (PathBuf, WorkbenchStore, AgentJobs) {
    let folder = std::env::temp_dir().join(format!("diy-agent-jobs-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&folder).unwrap();
    let store = WorkbenchStore {
        path: folder.join("synthetic.sqlite"),
        assets: folder.join("assets"),
    };
    let connection = Connection::open(&store.path).unwrap();
    connection.execute_batch("CREATE TABLE workbench_receipts(operation TEXT PRIMARY KEY,hash TEXT NOT NULL,document TEXT NOT NULL)").unwrap();
    let jobs = AgentJobs::new(folder.clone(), store.clone()).unwrap();
    (folder, store, jobs)
}
fn operation() -> String {
    Uuid::new_v4().to_string()
}
fn preview(op: &str) -> Value {
    json!({"operationId":op,"request":{"shopId":"shop","targets":[{"configId":"config","partIndex":0}],"action":{"type":"displayName","value":"test"}}})
}
fn successful_preview(jobs: &AgentJobs) -> String {
    jobs.ready().unwrap();
    let submitted = jobs
        .dispatch("changes.preview", &preview(&operation()))
        .unwrap();
    let claim = jobs.claim().unwrap().unwrap();
    jobs.complete(
        claim["id"].as_str().unwrap(),
        Some(json!({"plan":{"secret":"internal","configs":[{}]},"summary":{"count":1}})),
        None,
    )
    .unwrap();
    submitted["jobId"].as_str().unwrap().into()
}
#[test]
fn strict_params_ui_and_idempotency() {
    let (_, _, jobs) = fixture();
    let op = operation();
    let params = preview(&op);
    assert_eq!(
        jobs.dispatch("changes.preview", &params).unwrap_err().code,
        "UI_UNAVAILABLE"
    );
    jobs.ready().unwrap();
    let first = jobs.dispatch("changes.preview", &params).unwrap();
    assert_eq!(
        jobs.dispatch("changes.preview", &params).unwrap()["jobId"],
        first["jobId"]
    );
    let mut changed = params.clone();
    changed["request"]["action"]["value"] = json!("other");
    assert_eq!(
        jobs.dispatch("changes.preview", &changed).unwrap_err().code,
        "OPERATION_ID_CONFLICT"
    );
    let mut extra = params.clone();
    extra["sql"] = json!("DROP TABLE");
    assert_eq!(
        jobs.dispatch("changes.preview", &extra).unwrap_err().code,
        "INVALID_PARAMS"
    );
    assert!(
        jobs.dispatch(
            "jobs.status",
            &json!({"jobId":first["jobId"],"operationId":op})
        )
        .is_err()
    );
    assert!(
        jobs.dispatch("sync.run", &json!({"operationId":"bad"}))
            .is_err()
    );
    assert!(
        jobs.complete(first["jobId"].as_str().unwrap(), Some(json!({})), None)
            .is_err()
    );
}
#[test]
fn preview_plan_is_private_apply_claim_injects_and_export_snapshot_is_private() {
    let (_, _, jobs) = fixture();
    let plan = successful_preview(&jobs);
    let status = jobs
        .dispatch("jobs.status", &json!({"jobId":plan}))
        .unwrap();
    assert_eq!(status["result"]["summary"]["count"], 1);
    assert!(!status.to_string().contains("secret"));
    let apply_op = operation();
    let apply = jobs
        .dispatch(
            "changes.apply",
            &json!({"planId":plan,"operationId":apply_op}),
        )
        .unwrap();
    let claim = jobs.claim().unwrap().unwrap();
    assert_eq!(claim["params"]["plan"]["secret"], "internal");
    jobs.complete(apply["jobId"].as_str().unwrap(),Some(json!({"localSave":"saved","revision":7,"receipt":{"operationId":apply_op,"configs":[{"secret":"config"}]},"snapshot":{"configs":[{"id":"config"}],"revision":7}})),None).unwrap();
    let status = jobs
        .dispatch("jobs.status", &json!({"operationId":apply_op}))
        .unwrap();
    assert!(status["result"].get("snapshot").is_none());
    assert!(status["result"]["receipt"].get("configs").is_none());
    let export=jobs.dispatch("export.start",&json!({"operationId":operation(),"sourceOperationId":apply_op,"images":"both","report":true,"outputDir":std::env::temp_dir()})).unwrap();
    assert!(
        jobs.export_params(export["jobId"].as_str().unwrap())
            .is_err()
    );
    let claim = jobs.claim().unwrap().unwrap();
    assert_eq!(claim["params"]["snapshot"]["revision"], 7);
    assert_eq!(
        jobs.export_params(export["jobId"].as_str().unwrap())
            .unwrap()
            .as_object()
            .unwrap()
            .len(),
        2
    );
}
#[test]
fn restart_interrupted_apply_recovers_receipt_without_ui_or_second_save() {
    let (folder, store, jobs) = fixture();
    let plan = successful_preview(&jobs);
    let op = operation();
    let params = json!({"planId":plan,"operationId":op});
    let job = jobs.dispatch("changes.apply", &params).unwrap();
    jobs.claim().unwrap();
    drop(jobs);
    let connection = Connection::open(&store.path).unwrap();
    connection
        .execute(
            "INSERT INTO workbench_receipts VALUES(?1,'synthetic',?2)",
            rusqlite::params![
                op,
                json!({"operationId":op,"revision":9,"configs":[{"id":"config"}]}).to_string()
            ],
        )
        .unwrap();
    let jobs = AgentJobs::new(folder, store).unwrap();
    assert_eq!(
        jobs.dispatch("jobs.status", &json!({"jobId":job["jobId"]}))
            .unwrap()["status"],
        "interrupted"
    );
    let recovered = jobs.dispatch("changes.apply", &params).unwrap();
    assert_eq!(recovered["status"], "succeeded");
    assert_eq!(recovered["result"]["localSave"], "saved");
    assert_eq!(
        connection
            .query_row::<i64, _, _>("SELECT count(*) FROM workbench_receipts", [], |r| r.get(0))
            .unwrap(),
        1
    );
}
#[test]
fn restart_sync_does_not_use_save_receipt_and_retries_same_job() {
    let (folder, store, jobs) = fixture();
    jobs.ready().unwrap();
    let op = operation();
    let params = json!({"operationId":op});
    let first = jobs.dispatch("sync.run", &params).unwrap();
    jobs.claim().unwrap();
    drop(jobs);
    let connection = Connection::open(&store.path).unwrap();
    connection
        .execute("INSERT INTO workbench_receipts VALUES(?1,'x','{}')", [&op])
        .unwrap();
    let jobs = AgentJobs::new(folder, store).unwrap();
    assert_eq!(
        jobs.dispatch("sync.run", &params).unwrap_err().code,
        "UI_UNAVAILABLE"
    );
    jobs.ready().unwrap();
    let retried = jobs.dispatch("sync.run", &params).unwrap();
    assert_eq!(retried["jobId"], first["jobId"]);
    assert_eq!(retried["status"], "queued");
}
#[test]
fn capacity_expiry_and_persist_failure_preserve_receipts() {
    let (_, _, jobs) = fixture();
    let plan = successful_preview(&jobs);
    {
        let mut runtime = jobs.lock().unwrap();
        let job = runtime
            .journal
            .jobs
            .iter_mut()
            .find(|j| j.id == plan)
            .unwrap();
        job.updated_at = now() - PLAN_TTL_MS - 1;
    }
    assert_eq!(
        jobs.dispatch(
            "changes.apply",
            &json!({"planId":plan,"operationId":operation()})
        )
        .unwrap_err()
        .code,
        "PLAN_EXPIRED"
    );
    {
        let mut runtime = jobs.lock().unwrap();
        let template = runtime.journal.jobs[0].clone();
        while runtime.journal.jobs.len() < MAX_JOBS {
            let mut next = template.clone();
            next.id = operation();
            next.operation_id = operation();
            runtime.journal.jobs.push(next);
        }
    }
    assert_eq!(
        jobs.dispatch("sync.run", &json!({"operationId":operation()}))
            .unwrap_err()
            .code,
        "JOBS_CAPACITY"
    );
    assert_eq!(jobs.lock().unwrap().journal.jobs.len(), MAX_JOBS);
    let (_, store, _) = fixture();
    let folder = std::env::temp_dir().join(format!("diy-agent-jobs-test-blocked-{}", operation()));
    fs::write(&folder, "file prevents directory creation").unwrap();
    let jobs = AgentJobs::new(folder, store).unwrap();
    jobs.ready().unwrap();
    assert_eq!(
        jobs.dispatch("sync.run", &json!({"operationId":operation()}))
            .unwrap_err()
            .code,
        "JOBS_PERSIST_FAILED"
    );
    assert!(jobs.lock().unwrap().journal.jobs.is_empty());
}
#[test]
fn action_contract_allows_blank_upgrade_and_optional_replace_quantity() {
    let mut params = preview(&operation());
    params["request"]["action"] = json!({"type":"upgrade","value":""});
    assert!(validate("changes.preview", &params).is_ok());
    params["request"]["action"] = json!({"type":"upgrade","sourceId":"wrong"});
    assert!(validate("changes.preview", &params).is_err());
    params["request"]["action"] = json!({"type":"replace","sourceId":"source","quantity":2});
    assert!(validate("changes.preview", &params).is_ok());
    params["request"]["action"]["quantity"] = json!(0);
    assert!(validate("changes.preview", &params).is_err());
}
#[test]
fn replace_display_name_matches_workbench_limit() {
    let mut params = preview(&operation());
    params["request"]["action"] = json!({"type":"replace","sourceId":"source"});
    for name in [json!(""), json!("手工型号"), json!("😀".repeat(100))] {
        params["request"]["action"]["displayName"] = name;
        assert!(validate("changes.preview", &params).is_ok());
    }
    for invalid in [Value::Null, json!(1), json!("😀".repeat(101))] {
        params["request"]["action"]["displayName"] = invalid;
        assert!(validate("changes.preview", &params).is_err());
    }
}
#[test]
fn concurrent_duplicate_submit_and_claim_only_execute_one_job() {
    let (_, _, jobs) = fixture();
    let jobs = std::sync::Arc::new(jobs);
    jobs.ready().unwrap();
    let params = preview(&operation());
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let jobs = jobs.clone();
            let params = params.clone();
            std::thread::spawn(move || {
                jobs.dispatch("changes.preview", &params).unwrap()["jobId"].clone()
            })
        })
        .collect();
    let ids: Vec<_> = workers.into_iter().map(|w| w.join().unwrap()).collect();
    assert!(ids.iter().all(|id| *id == ids[0]));
    assert_eq!(jobs.lock().unwrap().journal.jobs.len(), 1);
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let jobs = jobs.clone();
            std::thread::spawn(move || jobs.claim().unwrap().is_some())
        })
        .collect();
    assert_eq!(
        workers
            .into_iter()
            .map(|w| w.join().unwrap() as usize)
            .sum::<usize>(),
        1
    );
}
#[test]
fn no_change_apply_can_export_and_completion_cannot_overwrite_success() {
    let (_, _, jobs) = fixture();
    let plan = successful_preview(&jobs);
    let op = operation();
    let apply = jobs
        .dispatch("changes.apply", &json!({"operationId":op,"planId":plan}))
        .unwrap();
    jobs.claim().unwrap();
    jobs.complete(
        apply["jobId"].as_str().unwrap(),
        Some(json!({"localSave":"unchanged","snapshot":{"configs":[],"revision":11}})),
        None,
    )
    .unwrap();
    assert_eq!(
        jobs.complete(
            apply["jobId"].as_str().unwrap(),
            None,
            Some(json!({"code":"late"}))
        )
        .unwrap_err()
        .code,
        "JOB_NOT_RUNNING"
    );
    assert!(jobs.dispatch("export.start",&json!({"operationId":operation(),"sourceOperationId":op,"images":"long","report":false,"outputDir":std::env::temp_dir()})).is_ok());
}

// 显式执行的离线联调。管道只注册测试进程自身，队列、模拟服务和回执都在临时目录中。
#[cfg(windows)]
#[test]
#[ignore = "需先构建 CLI，并准备 Node 与 Python"]
fn isolated_actual_cli() {
    use crate::agent_entry::AgentEntry;
    use diytools_agent_core::Response;
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    use std::sync::Arc;
    let dir = tempfile::tempdir().unwrap();
    let queue = Arc::new(AgentJobs::open_nas(dir.path()).unwrap());
    let session = Uuid::new_v4().to_string();
    queue.ready_in_shop(&session, true, Some("intel")).unwrap();
    let jobs = queue.clone();
    let _pipe = AgentEntry::serve(move |_, req| {
        let result = jobs.dispatch_at(&req.method, &req.params, Some("intel"));
        match result {
            Ok(data) => Response::success(&req, data),
            Err(error) => Response::failure(&req, error),
        }
    }).unwrap();
    let mut child = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .args(["tests/agent-actual.isolated.mjs", &std::process::id().to_string()])
        .arg(dir.path()).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let reply = if message["action"] == "claim" {
            queue.claim_session(&session).unwrap().unwrap()
        } else {
            let id = message["id"].as_str().unwrap();
            let token = message["token"].as_str().unwrap();
            if message["action"] == "preflight" {
                queue.mark_nas_submission(&session, id, token).unwrap();
            } else {
                queue.complete_session(&session, id, token, message.get("result").cloned(),
                    message.get("error").cloned()).unwrap();
            }
            json!(true)
        };
        writeln!(input, "{reply}").unwrap();
    }
    assert!(child.wait().unwrap().success());
}
