//! CSV 与 JSON 共用已经过权限裁剪的业务行，复杂字段以 JSON 文本保留。
use serde_json::Value;
use std::io::{self, Write};

const SOURCES: &[&str] = &[
    "shopId", "sourceId", "goodsId", "name", "erpName", "category", "tax", "erp",
    "referenceCount", "hasUpgrade", "upgradeText", "addons", "hasStoreDiff", "deletedAt",
    "stockAvailable", "stockIncomingAvailable", "stockStatus", "stockUpdatedAt", "stockRedacted",
];
const CONFIGS: &[&str] = &[
    "shopId", "id", "productId", "product", "productUrl", "spu", "productCategory", "name",
    "version", "shortName", "skuId", "price", "shopCoupon", "listPrice", "installment", "updatedAt",
    "isTemplate", "productDraft", "emptyLinkDraft", "nasVersion", "parts", "actualParts",
];

pub(super) fn write_csv(out: &mut impl Write, name: &str, rows: &Value) -> io::Result<()> {
    let columns = match name {
        "sources.csv" => SOURCES,
        "configs.csv" => CONFIGS,
        _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, "未知数据表")),
    };
    let rows = rows
        .as_array()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "CSV 数据必须为行数组"))?;
    // BOM 便于 Windows Excel 按 UTF-8 识别中文，分隔和转义遵循 CSV 规则。
    out.write_all("\u{feff}".as_bytes())?;
    writeln!(out, "{}\r", columns.join(","))?;
    for row in rows {
        for (index, column) in columns.iter().enumerate() {
            if index > 0 {
                out.write_all(b",")?;
            }
            match &row[column] {
                Value::Null => {}
                Value::String(value) => {
                    // 文案可能来自用户输入，避免电子表格打开时把文字解释为公式。
                    let starts_formula = value
                        .trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
                        .starts_with(['=', '+', '-', '@'])
                        || value.starts_with(['\t', '\r', '\n']);
                    let prefix = if starts_formula { "'" } else { "" };
                    write!(out, "\"{prefix}{}\"", value.replace('"', "\"\""))?;
                }
                scalar @ (Value::Number(_) | Value::Bool(_)) => write!(out, "{scalar}")?,
                nested => write!(out, "\"{}\"", nested.to_string().replace('"', "\"\""))?,
            }
        }
        out.write_all(b"\r\n")?;
    }
    Ok(())
}
