//! 分类计划只冻结链接成员和版本。禁止调用方传入配置正文、任意字段或新的店铺。
use super::*;
use std::collections::HashSet;

fn invalid() -> AgentError {
    error(
        "INVALID_PARAMS",
        "需指定运营店铺、唯一精确链接 ID 和分类原值及目标值",
    )
}

pub(super) fn validate(method: &str, params: &Value) -> Result<()> {
    let list = method == "categories.list";
    let request = if list {
        fields(
            params,
            &["shopId", "productIds", "operationId"],
            &["shopId", "operationId"],
        )?;
        params
    } else {
        fields(
            params,
            &["request", "operationId"],
            &["request", "operationId"],
        )?;
        fields(
            &params["request"],
            &["shopId", "targets"],
            &["shopId", "targets"],
        )?;
        &params["request"]
    };
    canonical_uuid(params["operationId"].as_str().ok_or_else(invalid)?)?;
    if !crate::agent_queries::SHOPS
        .iter()
        .any(|(id, _)| request["shopId"] == *id)
    {
        return Err(invalid());
    }
    if list && request.get("productIds").is_none() {
        return Ok(());
    }
    let rows = request[if list { "productIds" } else { "targets" }]
        .as_array()
        .ok_or_else(invalid)?;
    if rows.len() > 64 || (!list && rows.is_empty()) {
        return Err(invalid());
    }
    let mut seen = HashSet::new();
    for row in rows {
        let id = if list {
            row
        } else {
            let keys = &["productId", "expectedCategory", "category"];
            fields(row, keys, keys)?;
            if !row["expectedCategory"].is_string() || !row["category"].is_string() {
                return Err(invalid());
            }
            &row["productId"]
        };
        if !id.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 256
                && s.trim() == s
                && !matches!(s, "." | ".." | "*")
                && !s.chars().any(char::is_control)
                && seen.insert(s)
        }) {
            return Err(invalid());
        }
    }
    Ok(())
}

pub(super) fn validate_plan(request: &Value, plan: &Value, steps: &[Value]) -> Result<()> {
    let targets = request["targets"].as_array().ok_or_else(invalid)?;
    let items = plan["items"].as_array().ok_or_else(invalid)?;
    let mut iter = steps.iter();
    let mut ids = HashSet::new();
    if items.len() != targets.len() {
        return Err(invalid());
    }
    for (item, target) in items.iter().zip(targets) {
        if item["productId"] != target["productId"] || item["category"] != target["category"] {
            return Err(invalid());
        }
        match item["status"].as_str() {
            Some("rejected" | "failed") => continue,
            Some("unchanged") if target["expectedCategory"] == target["category"] => continue,
            Some("planned")
                if item["currentCategory"] == target["expectedCategory"]
                    && target["expectedCategory"] != target["category"] =>
            {
                ()
            }
            _ => return Err(invalid()),
        }
        let step = iter.next().ok_or_else(invalid)?;
        let keys = &["shopId", "kind", "productId", "members"];
        fields(step, keys, keys)?;
        let members = step["members"].as_array().ok_or_else(invalid)?;
        if step["shopId"] != request["shopId"]
            || step["kind"] != "configurations"
            || step["productId"] != target["productId"]
            || item["configCount"] != members.len()
            || !(1..=100).contains(&members.len())
            || members.iter().any(|m| {
                !m["id"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && ids.insert(id))
                    || version(m).is_none()
            })
        {
            return Err(invalid());
        }
    }
    if iter.next().is_some() {
        return Err(invalid());
    }
    Ok(())
}

fn version(row: &Value) -> Option<u64> {
    row["version"]
        .as_str()?
        .parse::<u64>()
        .ok()
        .filter(|v| *v > 0 && *v < u64::MAX)
}

// 每一步只确认同店、同操作、成员完全一致且逐套版本递增的正式回执。
pub(super) fn check_receipt(step: &Value, receipt: &Value) -> Result<()> {
    let members = step["members"].as_array().ok_or_else(invalid)?;
    let changes = receipt["changes"].as_array().ok_or_else(invalid)?;
    if changes.len() != members.len()
        || changes.iter().zip(members).any(|(row, m)| {
            row["configuration_id"] != m["id"]
                || row["shop_id"] != step["shopId"]
                || row["operation_id"] != receipt["operation_id"]
                || row["archived"] != false
                || version(row) != version(m).map(|v| v + 1)
        })
    {
        return Err(error(
            "SAVE_UNCONFIRMED",
            "分类回执与原链接成员或版本不一致",
        ));
    }
    Ok(())
}

pub(super) fn check_result(plan: &Value, result: &Value) -> Result<()> {
    let targets = plan["request"]["targets"].as_array().ok_or_else(invalid)?;
    let items = result["items"].as_array().ok_or_else(invalid)?;
    if result["shopId"] != plan["shop"]
        || items.len() != targets.len()
        || items.iter().zip(targets).enumerate().any(|(i, (item, t))| {
            item["productId"] != t["productId"]
                || item["currentCategory"] != t["category"]
                || match (plan["items"][i]["status"].as_str(), item["status"].as_str()) {
                    (Some("planned"), Some("saved")) => {
                        item["receiptConfirmed"] != true
                            || item["verifiedCount"] != plan["items"][i]["configCount"]
                    }
                    (Some("unchanged"), Some("unchanged")) => false,
                    _ => true,
                }
        })
    {
        return Err(error(
            "CATEGORY_INCOMPLETE",
            "部分链接被拒绝、失败或未通过回读，请检查逐项结果",
        ));
    }
    Ok(())
}
