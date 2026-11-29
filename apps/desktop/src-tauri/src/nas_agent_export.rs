//! 全量业务导出在 Rust 后台读取一致快照，只向 CLI/MCP 回传文件回执。
use super::*;
use crate::{
    agent_files::PreparedDataExport,
    agent_jobs::{DataSelection, data_export_shops, data_selection},
    agent_permissions::Flags,
};

impl NasAgent {
    pub(super) fn start_data_exports(
        self: &Arc<Self>,
        queue: Arc<AgentJobs>,
        endpoint: String,
        actor: Actor,
    ) -> Result<()> {
        let agent = self.clone();
        std::thread::Builder::new()
            .name("workbench-data-export".into())
            .spawn(move || {
                while let Ok(Some((id, params, checkpoint))) = queue.claim_data_export() {
                    let result = agent
                        .export_data(&queue, &endpoint, &actor, &id, &params, checkpoint.as_ref())
                        .map_err(|error| {
                            if agent.cloud.nas_agent_scope().as_ref()
                                != Some(&(endpoint.clone(), actor.clone()))
                            {
                                AgentError::new("MEMBER_CHANGED", "工作台成员已变化")
                            } else {
                                error
                            }
                        });
                    if queue.finish_data_export(&id, result).is_err() {
                        break;
                    }
                }
            })
            .map_err(|_| AgentError::new("JOB_UNAVAILABLE", "无法启动数据导出任务"))?;
        Ok(())
    }

    fn export_data(
        &self,
        queue: &AgentJobs,
        endpoint: &str,
        actor: &Actor,
        id: &str,
        params: &Value,
        checkpoint: Option<&Value>,
    ) -> Result<Value> {
        let shop = params["shopId"].as_str().ok_or_else(bad_response)?;
        let directory = params["outputDir"].as_str().ok_or_else(bad_response)?;
        let selection = data_selection(params)?;
        let key = scope_key(endpoint, actor);
        if self.scope().ok().as_ref() != Some(&(endpoint.to_owned(), actor.clone())) {
            return Err(AgentError::new("MEMBER_CHANGED", "工作台成员已变化"));
        }
        let me = self.cloud.nas_agent_read("/api/v1/me", actor, None)?;
        let (enabled, flags) = self.policy.get(&key)?;
        export_gate(enabled, &flags, &me, shop, selection, true)?;
        let file_error = |message| AgentError::new("DATA_EXPORT_IO", message);
        let directory = Path::new(directory);
        if let Some(checkpoint) = checkpoint {
            if let Some(previous) = PreparedDataExport::verify_published(directory, id, checkpoint)
                .map_err(file_error)?
            {
                // 回执只说明原授权下已经落盘的路径与摘要，无需再次读取或覆写数据。
                return Ok(previous);
            }
        }
        let operating = operating_shops(&me);
        let shops = operating.iter().map(|(id, _)| *id).collect::<Vec<_>>();
        let mut batches = Vec::new();
        for target in data_export_shops(shop)? {
            let shared = operating
                .iter()
                .any(|(id, cap)| *id == target && cap["shared_sources"] == true);
            let (snapshot, warning) = self.read_shop_export(actor, target, selection, shared)?;
            let (files, counts) = project_snapshot(
                target,
                &snapshot,
                selection,
                flags.read_inventory_activity,
                &shops,
            )?;
            let meta = json!({
                "shopId":target,
                "revision":snapshot["revision"],
                "shopCoupon":query::money_cents(&snapshot["shopCoupon"]).map(|cents|cents as f64/100.),
                "counts":counts,
            });
            batches.push((meta, files, warning));
        }
        let (manifest, files) = combine_shops(shop, selection, flags.read_inventory_activity, batches);
        let staged = PreparedDataExport::prepare(directory, id, manifest, files, selection.format)
            .map_err(file_error)?;
        queue.stage_data_export(id, staged.receipt())?;
        // 重新核对正式账号与本机开关，再以单次改名公布同一批文件。
        let latest = self.cloud.nas_agent_read("/api/v1/me", actor, None)?;
        if !shops
            .iter()
            .all(|shop| operating_shops(&latest).iter().any(|(id, _)| id == shop))
        {
            return Err(AgentError::new(
                "PERMISSION_REVOKED",
                "导出期间 NAS 店铺权限已变化",
            ));
        }
        self.cloud.nas_agent_with_actor(actor, || {
            self.policy.with_flags(&key, |enabled, current| {
                export_gate(enabled, current, &latest, shop, selection, true)?;
                if flags.read_inventory_activity && !current.read_inventory_activity {
                    return Err(AgentError::new(
                        "PERMISSION_REVOKED",
                        "导出期间库存读取权限已关闭",
                    ));
                }
                staged.publish().map_err(file_error)
            })
        })
    }
    fn read_shop_export(
        &self,
        actor: &Actor,
        shop: &str,
        selection: DataSelection,
        shared_sources: bool,
    ) -> Result<(Value, Option<&'static str>)> {
        let kinds = selection.kinds().join(",");
        let read = |path: &str, query: &str| {
            self.cloud
                .nas_agent_read(
                    &format!("/api/v1/operations/{path}?shop_id={shop}{query}"),
                    actor,
                    None,
                )
                .map(|mut response| response["data"].take())
        };
        let mut warning = None;
        let snapshot = match read_export_snapshot(
            &read,
            &format!("&include={kinds}&include_deleted={}", selection.deleted),
        ) {
            Ok(snapshot) => {
                if snapshot["shopId"] != shop
                    || snapshot.get("shopCoupon").is_none()
                    || !snapshot["revision"].as_str().is_some_and(|value| {
                        value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
                    })
                    || (selection.sources && snapshot["references"].is_null())
                {
                    return Err(bad_response());
                }
                snapshot
            }
            Err(failure) if failure.code == "NOT_FOUND" => {
                if selection.configs {
                    return Err(AgentError::new(
                        "UNSUPPORTED_SERVER_VERSION",
                        "请升级 NAS API 后再导出全量配置和实际 BOM",
                    ));
                }
                let mut catalog = read("workspace-catalog", "")?;
                if selection.deleted {
                    catalog["sourceResources"] = read("catalog/sources", "")?;
                }
                catalog["sharedSources"] = if shared_sources {
                    read("catalog/shared-sources", "")?
                } else {
                    json!([])
                };
                catalog["shopCoupon"] = catalog["shopSettings"][shop]
                    .get("coupon")
                    .filter(|value| !value.is_null())
                    .cloned()
                    .unwrap_or(json!(0));
                catalog["revision"] = json!(format!(
                    "{:x}",
                    Sha256::digest(catalog.to_string().as_bytes())
                ));
                warning = Some("旧版 NAS 缺少一致快照和完整引用统计，referenceCount 为 null。");
                catalog
            }
            Err(error) => return Err(error),
        };
        Ok((snapshot, warning))
    }

}

// 旧 0.2.58 在判断路由前先校验参数。只有不带新参数的探针明确 404 时才降级。
fn read_export_snapshot(read: impl Fn(&str, &str) -> Result<Value>, query: &str) -> Result<Value> {
    let path = "workspace-export-snapshot";
    match read(path, query) {
        Err(error) if error.code == "INVALID_REQUEST" => match read(path, "") {
            Err(missing) if missing.code == "NOT_FOUND" => Err(missing),
            _ => Err(error),
        },
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(with_references: bool) -> Value {
        let mut data = json!({"shopCoupon":2.675,"configs":[{"id":"fixture","shopId":"intel","nasVersion":"1","price":1.005,
            "parts":[{"slot":"硬盘","qty":1,"goodsId":"90","stockAvailable":5}],"actualParts":[]}],
            "sourceResources":[{"id":"fixture-source","owner_shop":"intel","version":"1","document":{
                "shopId":"intel","sourceId":"fixture-source","goodsId":"90","name":"合成硬盘","addonChoices":[
                    {"goodsId":"91","enabled":true,"label":"样例","priceCents":125},
                    {"goodsId":"92","enabled":false,"label":"禁用","priceCents":20}
                ]
            }}],"costSource":[{"goodsId":"90","erp":100,"stockAvailable":-5,"stockIncomingAvailable":0,
                "stockUpdatedAt":"2026-01-01T00:00:00Z"}],"sharedSources":[]});
        if with_references {
            data["references"] =
                json!({"revision":"test","references":[[["90","fixture-source","硬盘"]]]});
        }
        data
    }

    #[test]
    fn old_http_route_rejects_new_params_before_reporting_not_found() {
        let read = |path: &str, query: &str| {
            assert_eq!(path, "workspace-export-snapshot");
            Err(AgentError::new(
                if query.is_empty() {
                    "NOT_FOUND"
                } else {
                    "INVALID_REQUEST"
                },
                "隔离旧服务",
            ))
        };
        assert_eq!(
            read_export_snapshot(read, "&include=sources")
                .unwrap_err()
                .code,
            "NOT_FOUND"
        );
    }

    #[test]
    fn snapshot_projects_actual_bom_and_redacts_every_stock_field() {
        let selection = DataSelection {
            sources: true,
            configs: true,
            deleted: false,
            format: crate::agent_jobs::DataFormat::Json,
        };
        let (files, counts) =
            project_snapshot("intel", &snapshot(true), selection, false, &["intel"]).unwrap();
        assert_eq!(counts, json!({"sources":1,"configs":1}));
        let source = &files[0].1[0];
        assert_eq!(source["upgradeText"], "【+1.25元样例】");
        assert_eq!(source["referenceCount"], 1);
        assert_eq!(source["stockRedacted"], true);
        for field in [
            "stockAvailable",
            "stockIncomingAvailable",
            "stockStatus",
            "stockUpdatedAt",
        ] {
            assert_eq!(source.get(field), Some(&Value::Null));
        }
        let config = &files[1].1[0];
        assert_eq!(config["actualParts"], json!([]));
        assert!(config["parts"][0].get("stockAvailable").is_none());
        assert_eq!(config["shopCoupon"], 2.68);
        assert_eq!(config["listPrice"], 3.69);
        let (legacy, _) =
            project_snapshot("intel", &snapshot(false), selection, true, &["intel"]).unwrap();
        assert_eq!(legacy[0].1[0]["referenceCount"], Value::Null);
        assert_eq!(legacy[0].1[0]["stockAvailable"].as_f64(), Some(-5.0));
    }

    #[test]
    fn three_shop_export_requires_every_shop_and_keeps_per_shop_versions() {
        let selection = data_selection(&json!({"include":["sources"],"format":"both"})).unwrap();
        let flags = Flags { allow_export: true, ..Flags::default() };
        let mut me = json!({"shops":[],"shop_capabilities":{}});
        let mut batches = Vec::new();
        for (number, shop) in data_export_shops("all").unwrap().into_iter().enumerate() {
            me["shops"].as_array_mut().unwrap().push(json!({"shop_id":shop,"role":"operations"}));
            me["shop_capabilities"][shop] = json!({"data_source":format!("{shop}_live")});
            let meta = json!({"shopId":shop,"revision":format!("rev-{number}"),"counts":{"sources":1,"configs":0}});
            batches.push((meta, vec![("sources.json",vec![json!({"shopId":shop,"goodsId":"90"})])], None));
        }
        assert!(export_gate(true, &flags, &me, "all", selection, false).is_ok());
        let (manifest, files) = combine_shops("all", selection, false, batches);
        assert_eq!(manifest["shops"][1]["revision"], "rev-1");
        assert_eq!(manifest["counts"], json!({"sources":3,"configs":0}));
        assert_eq!(manifest["stockRedacted"], true);
        assert_eq!(files[0].1[2]["shopId"], "jonsbo");

        me["shops"].as_array_mut().unwrap().pop();
        assert_eq!(export_gate(true, &flags, &me, "all", selection, false).unwrap_err().code, "FORBIDDEN");
        assert_eq!(export_gate(true, &flags, &me, "all", selection, true).unwrap_err().code, "PERMISSION_REVOKED");
        assert!(export_gate(true, &flags, &me, "intel", selection, false).is_ok());
    }

    #[test]
    fn revoked_permissions_drop_staged_files_and_allow_only_selected_reads() {
        let me =
            json!({"shops":[{"shop_id":"intel","role":"operations"}],"data_source":"intel_live"});
        let selection = DataSelection {
            sources: true,
            configs: false,
            deleted: false,
            format: crate::agent_jobs::DataFormat::Json,
        };
        let mut flags = Flags {
            allow_export: true,
            read_configs: false,
            ..Flags::default()
        };
        assert!(export_gate(true, &flags, &me, "intel", selection, true).is_ok());
        let root = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let prepared=PreparedDataExport::prepare(root.path(),&id,json!({"revision":"mock","counts":{"sources":1,"configs":0},"stockRedacted":true,"warnings":[]}),
            vec![("sources.json",json!([{"goodsId":"90"}]))],selection.format).unwrap();
        flags.read_sources = false;
        assert_eq!(
            export_gate(true, &flags, &me, "intel", selection, true)
                .unwrap_err()
                .code,
            "PERMISSION_REVOKED"
        );
        drop(prepared);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }
}

pub(super) fn export_gate(
    enabled: bool,
    flags: &Flags,
    me: &Value,
    shop: &str,
    selection: DataSelection,
    claimed: bool,
) -> Result<()> {
    for id in data_export_shops(shop)? {
        gate(enabled, flags, me, "data.export", Some(id), false, claimed)?;
    }
    if !selection.allowed(flags) {
        return Err(AgentError::new(
            if claimed { "PERMISSION_REVOKED" } else { "PERMISSION_DENIED" },
            "请开启导出内容对应的配置或来源查询权限",
        ));
    }
    Ok(())
}

// 各店服务端分别提供一致快照，跨店文件保留 shopId 和各自的版本与条数。
type ExportRows = Vec<(&'static str, Vec<Value>)>;
type ShopExport = (Value, ExportRows, Option<&'static str>);
fn combine_shops(
    scope: &str,
    selection: DataSelection,
    stock: bool,
    batches: Vec<ShopExport>,
) -> (Value, Vec<(&'static str, Value)>) {
    let mut sources = Vec::new();
    let mut configs = Vec::new();
    let mut shops = Vec::new();
    let mut warnings = Vec::new();
    for (meta, files, warning) in batches {
        if let Some(warning) = warning {
            warnings.push(if scope == "all" {
                format!("{}：{warning}", meta["shopId"].as_str().unwrap())
            } else {
                warning.to_owned()
            });
        }
        shops.push(meta);
        for (name, rows) in files {
            match name {
                "sources.json" => sources.extend(rows),
                "configs.json" => configs.extend(rows),
                _ => unreachable!("固定导出类型"),
            }
        }
    }
    let counts = json!({"sources":sources.len(),"configs":configs.len()});
    let mut manifest = json!({"shopId":scope,"exportedAt":chrono::Utc::now().to_rfc3339(),
        "format":selection.format.name(),"stockRedacted":!stock,"counts":counts,"warnings":warnings});
    if scope == "all" {
        let shops = json!(shops);
        manifest["revision"] = json!(format!("{:x}", Sha256::digest(shops.to_string())));
        manifest["shops"] = shops;
    } else {
        manifest["shopCoupon"] = shops[0]["shopCoupon"].take();
        manifest["revision"] = shops[0]["revision"].take();
    }
    let mut files = Vec::new();
    if selection.sources {
        files.push(("sources.json", Value::Array(sources)));
    }
    if selection.configs {
        files.push(("configs.json", Value::Array(configs)));
    }
    (manifest, files)
}

fn project_snapshot(
    shop: &str,
    snapshot: &Value,
    selection: DataSelection,
    stock: bool,
    shops: &[&str],
) -> Result<(ExportRows, Value)> {
    let mut files = Vec::new();
    let mut counts = json!({"sources":0,"configs":0});
    if selection.sources {
        let mut rows = extended::export_sources(shop, snapshot, selection.deleted, stock, shops)?;
        let rows = std::mem::take(rows.as_array_mut().ok_or_else(bad_response)?);
        counts["sources"] = json!(rows.len());
        files.push(("sources.json", rows));
    }
    if selection.configs {
        let rows = snapshot["configs"].as_array().ok_or_else(bad_response)?;
        if rows.iter().any(|row| {
            row["shopId"] != shop
                || !row["id"].is_string()
                || !row["nasVersion"].is_string()
                || !row["parts"].is_array()
                || !row["actualParts"].is_array()
        }) {
            return Err(bad_response());
        }
        let rows = rows
            .iter()
            .map(|row| {
                let mut config = nas_config(row, true);
                // 导出只有 BOM 标识及数量；库存字段一律不进入配置文件。
                for key in ["parts", "actualParts"] {
                    config[key] = json!(
                        row[key]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|part| query::fields(
                                part,
                                &["slot", "name", "goodsId", "sourceId", "qty"]
                            ))
                            .collect::<Vec<_>>()
                    );
                }
                config["nasVersion"] = row["nasVersion"].clone();
                query::with_coupon(config, &snapshot["shopCoupon"])
            })
            .collect::<Vec<_>>();
        counts["configs"] = json!(rows.len());
        files.push(("configs.json", rows));
    }
    Ok((files, counts))
}
