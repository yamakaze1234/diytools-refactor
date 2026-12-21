//! 第二阶段只接受非秘密配置。认证受信边界由当前构建审核过的协议固定。
use std::{collections::{BTreeMap, BTreeSet}, sync::OnceLock};

pub(crate) const ORIGIN: &str = "https://supabase.cq360.top:33333";
pub(crate) const START: &str = "/functions/v1/get-key";
pub(crate) const CALLBACK: &str = "/auth/v1/callback";
pub(crate) const WORKSPACE: &str = "workbench-main";
pub(crate) const INVENTORY_VIEW: &str = "/rest/v1/库存视图";

static LABELS: OnceLock<BTreeMap<&'static str, String>> = OnceLock::new();

fn parse(read: impl Fn(&str) -> Result<Option<String>, String>) -> Result<BTreeMap<&'static str, String>, String> {
    // 地址和工作区是部署断言。新来源须先审核，环境配置不能改变密钥目的地。
    for (key, trusted) in [
        ("DIYTOOLS_CQ360_ORIGIN", ORIGIN),
        ("DIYTOOLS_CQ360_EMPLOYEE_PATH", START),
        ("DIYTOOLS_CQ360_CALLBACK_PATH", CALLBACK),
        ("DIYTOOLS_CQ360_WORKSPACE", WORKSPACE),
        ("DIYTOOLS_CQ360_INVENTORY_VIEW", INVENTORY_VIEW),
    ] {
        if read(key)?.is_some_and(|value| value != trusted) {
            return Err(format!("{key} 与受信公司协议不一致"));
        }
    }
    let mut result = BTreeMap::new();
    let mut unique = BTreeSet::new();
    for (shop, key) in [
        ("intel", "DIYTOOLS_SHOP_SHORT_INTEL"),
        ("gigabyte", "DIYTOOLS_SHOP_SHORT_GIGABYTE"),
        ("jonsbo", "DIYTOOLS_SHOP_SHORT_JONSBO"),
    ] {
        let Some(raw) = read(key)? else { continue };
        let label = raw.trim();
        if label.is_empty() || label.chars().count() > 24 ||
            label.chars().any(|c| c.is_control() || matches!(c, '<'|'>'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200b}'..='\u{200f}'|'\u{feff}')) ||
            !unique.insert(label.to_lowercase())
        {
            return Err(format!("{key} 的显示简称无效或重复"));
        }
        result.insert(shop, label.to_owned());
    }
    Ok(result)
}

pub(crate) fn load() -> Result<(), String> {
    let labels = parse(|key| match std::env::var(key) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(_) => Err(format!("{key} 的编码无效")),
    })?;
    let _ = LABELS.set(labels);
    Ok(())
}

pub(crate) fn labels() -> serde_json::Value {
    serde_json::json!(LABELS.get())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_change_on_restart_without_changing_protocol() {
        let one = parse(|key| Ok((key=="DIYTOOLS_SHOP_SHORT_INTEL").then(|| "办公组甲".into()))).unwrap();
        let next = parse(|key| Ok((key=="DIYTOOLS_SHOP_SHORT_INTEL").then(|| "办公组乙".into()))).unwrap();
        assert_eq!(one["intel"], "办公组甲");
        assert_eq!(next["intel"], "办公组乙");
        assert!(parse(|_| Ok(None)).unwrap().is_empty());
    }

    #[test]
    fn changed_origin_callback_or_workspace_and_invalid_labels_fail_closed() {
        for (key, value) in [
            ("DIYTOOLS_CQ360_ORIGIN", "https://supabase.cq360.top:33333.evil.invalid"),
            ("DIYTOOLS_CQ360_EMPLOYEE_PATH", "/functions/v1/get-key?next=docs"),
            ("DIYTOOLS_CQ360_CALLBACK_PATH", "/auth/v1/callback#fake"),
            ("DIYTOOLS_CQ360_WORKSPACE", "another-workspace"),
            ("DIYTOOLS_CQ360_INVENTORY_VIEW", "/rest/v1/商品管理"),
            ("DIYTOOLS_SHOP_SHORT_INTEL", " "),
            ("DIYTOOLS_SHOP_SHORT_INTEL", "<script>"),
            ("DIYTOOLS_SHOP_SHORT_INTEL", "混\u{202e}淆"),
        ] {
            let error = parse(|name| Ok((key==name).then(|| value.into()))).unwrap_err();
            assert!(error.contains(key));
            if value.len()>1 { assert!(!error.contains(value)); }
        }
        assert!(parse(|key| Ok(key.starts_with("DIYTOOLS_SHOP_SHORT_").then(|| "同名".into()))).is_err());
    }
}
