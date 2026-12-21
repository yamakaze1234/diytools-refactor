//! 独立的公司适用核算成本点查。库存、成本表同步和人工价操作均不调用。
use super::*;

fn accounting_endpoint(goods_id: &str) -> Result<reqwest::Url, NasRequestError> {
    if goods_id.len() > 20
        || !goods_id.bytes().all(|byte| byte.is_ascii_digit())
        || !goods_id.parse::<i64>().is_ok_and(|id| id > 0)
    {
        return Err((400, "INVALID_ACCOUNTING_GOODS_ID").into());
    }
    let mut endpoint: reqwest::Url = ORIGIN.parse().map_err(|_| (503, "INVALID_API_RESPONSE"))?;
    endpoint.set_path("/rest/v1/库存_核算成本视图");
    // 核算成本列对维护人员可表示通用价，点查统一使用当前授权口径的适用成本。
    endpoint
        .query_pairs_mut()
        .append_pair("select", "goods_id::text,适用成本,同步时间")
        .append_pair("goods_id", &format!("eq.{goods_id}"))
        .append_pair("limit", "2");
    Ok(endpoint)
}

fn accounting_result(
    body: &Value,
    range: Option<&str>,
    goods_id: &str,
) -> Result<Value, NasRequestError> {
    let rows = body.as_array().ok_or((503, "INVALID_API_RESPONSE"))?;
    match (range, rows.as_slice()) {
        (Some("*/0"), []) => Ok(json!({"row": null})),
        (Some("0-0/1"), [row]) if row["goods_id"].as_str() == Some(goods_id) => {
            // 金额保持接口的 JSON 数值。零是有效价，空值独立保留。
            let cost = row
                .get("适用成本")
                .filter(|value| value.is_null() || value.as_f64().is_some_and(|n| n >= 0.0))
                .ok_or((503, "INVALID_API_RESPONSE"))?;
            let updated_at = row["同步时间"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .ok_or((503, "INVALID_API_RESPONSE"))?;
            Ok(
                json!({"row": {"goodsId": goods_id, "accountingCost": cost, "updatedAt": updated_at}}),
            )
        }
        _ => Err((503, "INVALID_API_RESPONSE").into()),
    }
}

impl CloudTransport {
    fn accounting_group(
        &self,
        epoch: u64,
        shop: &str,
        requested: Option<&str>,
    ) -> Result<Option<String>, NasRequestError> {
        let group = self.personal_inventory_group(epoch, shop, requested)?;
        let state = self
            .state()
            .map_err(|_| (503, "EMPLOYEE_PERMISSION_UNVERIFIED"))?;
        if state.epoch != epoch || state.personal.blocked {
            return Err((503, "EMPLOYEE_PERMISSION_UNVERIFIED").into());
        }
        let can_view_cost = state
            .personal
            .access
            .as_ref()
            .and_then(|access| access["shops"][shop].as_array())
            .is_some_and(|rights| rights.iter().any(|right| right == "cost"));
        if !can_view_cost {
            return Err((403, "FORBIDDEN").into());
        }
        Ok(group)
    }

    pub(crate) fn company_accounting_cost(
        &self,
        shop: &str,
        goods_id: &str,
        group: Option<&str>,
    ) -> Result<(u16, Value), NasRequestError> {
        let endpoint = accounting_endpoint(goods_id)?;
        let (epoch, jwt, apikey) = self.personal_access(None)?;
        let scoped_group = self.accounting_group(epoch, shop, group)?;
        let company = self
            .company
            .as_ref()
            .ok_or((503, "NETWORK_OR_RESPONSE_ERROR"))?;
        let mut request = company
            .http
            .get(endpoint)
            .bearer_auth(&jwt)
            .header("apikey", apikey.ok_or((401, "UNAUTHENTICATED"))?)
            .header("prefer", "count=exact")
            .timeout(Duration::from_secs(8));
        if let Some(group) = scoped_group {
            request = request.header("X-Project-Group", project_group_header(&group));
        }
        let reply = request.send().map_err(nas_send_error)?;
        if !reply.status().is_success() {
            return Err(inventory_http_error(reply.status()));
        }
        let range = reply
            .headers()
            .get("content-range")
            .and_then(|header| header.to_str().ok())
            .map(str::to_owned);
        let body = read_nas_json(reply, 64 * 1024)?;
        // 响应返回后再次检查员工会话及项目组权限，拒绝已撤回的访问。
        self.accounting_group(epoch, shop, group)?;
        let result = accounting_result(&body, range.as_deref(), goods_id)?;
        self.finish_nas_response(epoch, &jwt, reqwest::StatusCode::OK, result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accounting_request_uses_its_own_view_and_project_group_scope() {
        let url = accounting_endpoint("62998").unwrap();
        assert_eq!(url.origin().ascii_serialization(), ORIGIN);
        let mut expected = reqwest::Url::parse(ORIGIN).unwrap();
        expected.set_path("/rest/v1/库存_核算成本视图");
        assert_eq!(url.path(), expected.path());
        assert_eq!(
            url.query_pairs().into_owned().collect::<Vec<_>>(),
            vec![
                (
                    "select".to_owned(),
                    "goods_id::text,适用成本,同步时间".to_owned()
                ),
                ("goods_id".to_owned(), "eq.62998".to_owned()),
                ("limit".to_owned(), "2".to_owned()),
            ]
        );
        assert_eq!(
            project_group_header("试用组"),
            "%E8%AF%95%E7%94%A8%E7%BB%84"
        );
        for invalid in ["", "0", "62998&select=*", "9223372036854775808"] {
            assert!(accounting_endpoint(invalid).is_err());
        }
        assert!(!INVENTORY_FIELDS
            .split(',')
            .any(|name| matches!(name, "核算成本" | "适用成本")));
        assert!(INVENTORY_FIELDS.split(',').any(|name| name == "单价成本"));
    }

    #[test]
    fn accounting_response_preserves_zero_and_distinguishes_empty_result() {
        let record = |cost: Value| json!([{"goods_id":"62998","适用成本":cost,"同步时间":"2026-12-18T10:00:00"}]);
        let zero = accounting_result(&record(json!(0.0)), Some("0-0/1"), "62998").unwrap();
        assert_eq!(zero["row"]["accountingCost"].as_f64(), Some(0.0));
        let unknown = accounting_result(&record(Value::Null), Some("0-0/1"), "62998").unwrap();
        assert_eq!(unknown["row"]["goodsId"], "62998");
        assert!(unknown["row"]["accountingCost"].is_null());
        assert!(accounting_result(&json!([]), Some("*/0"), "62998").unwrap()["row"].is_null());
        assert!(accounting_result(&record(json!(200)), Some("0-0/1"), "062998").is_err());
        assert!(accounting_result(&record(json!(200)), Some("0-0/2"), "62998").is_err());
        assert!(accounting_result(&record(json!(-1)), Some("0-0/1"), "62998").is_err());
    }

    #[test]
    fn accounting_requires_cost_permission_in_addition_to_inventory_and_group() {
        let transport = CloudTransport::unconfigured()
            .unwrap()
            .with_company_auth()
            .unwrap();
        {
            let mut state = transport.state().unwrap();
            state.personal.access = Some(json!({
                "shops": {"intel": ["read"], "gigabyte": ["read", "cost"]},
                "inventoryGroups": {"intel": ["试用组"], "gigabyte": ["试用组"]},
            }));
        }
        let epoch = transport.state().unwrap().epoch;
        assert!(transport
            .accounting_group(epoch, "intel", Some("试用组"))
            .is_err());
        assert!(transport
            .accounting_group(epoch, "gigabyte", Some("未授权组"))
            .is_err());
        assert_eq!(
            transport
                .accounting_group(epoch, "gigabyte", Some("试用组"))
                .unwrap()
                .as_deref(),
            Some("试用组")
        );
        assert!(transport
            .accounting_group(epoch.wrapping_add(1), "gigabyte", Some("试用组"))
            .is_err());
    }
}
