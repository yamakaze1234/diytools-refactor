//! 七张受控页共享同一单元格协议。传输层和解压层分别限制大小。
use super::*;
use flate2::read::GzDecoder;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(
    tag = "t",
    content = "v",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum PlanCellValue {
    #[default]
    Empty,
    Num(f64),
    Str(String),
    Bool(bool),
    Formula(String),
}
impl PlanCellValue {
    pub fn text(&self) -> &str {
        if let Self::Str(s) = self { s } else { "" }
    }
}
pub type Row = Vec<PlanCellValue>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuxTableSheetPlan {
    pub name: String,
    pub widths: Vec<f64>,
    pub rows: Vec<Row>,
}
pub type SettingsSheetPlan = AuxTableSheetPlan;
pub type MatchingSettingsPlan = AuxTableSheetPlan;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MainSheetPlan {
    pub name: String,
    pub widths: Vec<f64>,
    pub rows: Vec<Row>,
    pub link_names: Vec<String>,
    pub bom_slots: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiteWorkbookPlan {
    #[serde(skip)]
    pub thread_rows: std::collections::HashSet<usize>,
    protocol_version: u32,
    pub shop_id: String,
    shop_name: String,
    pub deployment: String,
    schema: String,
    sync_time: String,
    pub direction: String,
    pub summary: String,
    pub main_sheet: MainSheetPlan,
    pub catalog_sheet: AuxTableSheetPlan,
    pub settings_sheet: SettingsSheetPlan,
    pub cost_details_sheet: AuxTableSheetPlan,
    pub instructions_sheet: AuxTableSheetPlan,
    pub addon_details_sheet: AuxTableSheetPlan,
    pub matching_settings: MatchingSettingsPlan,
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub thread_moves: std::collections::HashMap<usize, usize>,
    pub preserved_extra_sheets: Vec<String>,
    pub updated: usize,
    pub inserted: usize,
    pub deleted: usize,
    pub archived: usize,
    pub bom_added: usize,
    pub bom_removed: usize,
    pub user_columns: usize,
}

impl LiteWorkbookPlan {
    pub fn aux(&self) -> [&AuxTableSheetPlan; 6] {
        [
            &self.catalog_sheet,
            &self.settings_sheet,
            &self.cost_details_sheet,
            &self.instructions_sheet,
            &self.addon_details_sheet,
            &self.matching_settings,
        ]
    }
    fn validate(&self) -> Result<()> {
        let bad = "轻量表写入计划与店铺或七表结构不一致";
        let main = &self.main_sheet;
        if self.protocol_version != 1
            || self.schema != "workbench-lite-maintenance-v3"
            || self.deployment.trim().is_empty()
            || self.shop_name != shop_name(&self.shop_id)?
            || main.name
                != if self.shop_id == "jonsbo" {
                    "抖音 综合表"
                } else {
                    "综合表"
                }
            || main.rows.len() < 2
            || main.link_names.len() != main.rows.len()
            || main.bom_slots.len() < 14
            || main.widths.len() != 32 + 3 * main.bom_slots.len()
            || main.rows[1].len() != main.widths.len()
        {
            return Err(bad.into());
        }
        let check = |rows: &[Row], widths: &[f64]| -> Result<()> {
            if rows.is_empty()
                || rows.len() > 1048576
                || widths.len() > 16384
                || widths.iter().any(|v| *v <= 0. || *v > 255.)
                || rows.iter().any(|r| r.len() > widths.len())
            {
                return Err(bad.into());
            }
            for cell in rows.iter().flatten() {
                match cell {
                    PlanCellValue::Str(s) if s.encode_utf16().count() > 32767 => {
                        return Err("单元格超出 Excel 文本长度上限".into());
                    }
                    PlanCellValue::Formula(expr) => validate_formula(expr)?,
                    _ => {}
                }
            }
            Ok(())
        };
        check(&main.rows, &main.widths)?;
        for (sheet, (name, n)) in self.aux().into_iter().zip([
            ("配件成本库", 10),
            ("店铺参数", 2),
            ("成本明细", 14),
            ("同步记录与使用说明", 2),
            ("加购明细", 19),
            ("禁止编辑", 9),
        ]) {
            if sheet.name != name || sheet.widths.len() != n {
                return Err(bad.into());
            }
            check(&sheet.rows, &sheet.widths)?;
        }
        let settings = &self.settings_sheet.rows;
        if settings.len() != 20
            || settings.iter().any(|r| r.len() != 2)
            || settings[1][1].text() != self.shop_id
            || settings[15][1].text() != self.sync_time
            || settings[17][1].text() != self.schema
            || settings[19][1].text() != self.deployment
        {
            return Err(bad.into());
        }
        Ok(())
    }
}

// 只接收投影使用的内置函数与受控工作表引用。引号中的原样文本不作为公式执行。
fn validate_formula(expr: &str) -> Result<()> {
    let bad = "维护表含非标准公式或外部引用";
    if expr.len() > 32768 || expr.encode_utf16().count() > 8192 {
        return Err(bad.into());
    }
    let mut quoted = false;
    let mut code = String::new();
    for c in expr.chars() {
        if c == '"' {
            quoted = !quoted;
        } else if !quoted && !c.is_whitespace() {
            code.push(c);
        }
    }
    let code = code
        .replace("'店铺参数'!", "")
        .replace("'成本明细'!", "")
        .replace("'配件成本库'!", "");
    if quoted || code.contains(['!', '[', ']', '\'', '|', '\\', '@', ';']) {
        return Err(bad.into());
    }
    for (i, _) in code.match_indices('(') {
        let name = code[..i]
            .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '.')
            .next()
            .unwrap_or("");
        if !matches!(
            name,
            "" | "IF"
                | "AND"
                | "OR"
                | "NOT"
                | "ROUND"
                | "ISNUMBER"
                | "INT"
                | "SUM"
                | "COUNT"
                | "COUNTIF"
                | "COUNTIFS"
                | "MAX"
                | "ROUNDUP"
                | "CEILING"
                | "SUBSTITUTE"
                | "EXACT"
                | "SUMPRODUCT"
        ) {
            return Err(bad.into());
        }
    }
    Ok(())
}

pub fn decode_plan_gzip_base64(encoded: &str) -> Result<LiteWorkbookPlan> {
    decode_limited(encoded, 128 * 1024 * 1024)
}
fn decode_limited(encoded: &str, limit: u64) -> Result<LiteWorkbookPlan> {
    let too_large = "轻量维护表写入计划超过 128 MiB";
    if encoded.len() as u64 > limit * 2 {
        return Err(too_large.into());
    }
    let packed = STANDARD.decode(encoded).map_err(|_| "维护表计划编码无效")?;
    let mut bytes = Vec::new();
    GzDecoder::new(packed.as_slice())
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "维护表计划压缩流无效")?;
    if bytes.len() as u64 > limit {
        return Err(too_large.into());
    }
    let plan: LiteWorkbookPlan =
        serde_json::from_slice(&bytes).map_err(|e| format!("维护表计划格式无效：{e}"))?;
    plan.validate()?;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn gzip_limit_guard() {
        use std::io::Write;
        let mut gz = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
        gz.write_all(&[0u8; 65536]).unwrap();
        let payload = STANDARD.encode(gz.finish().unwrap());
        assert!(
            decode_limited(&payload, 1024)
                .err()
                .unwrap()
                .contains("128 MiB")
        );
        assert!(validate_formula("WEBSERVICE(\"https://example.invalid\")").is_err());
        assert!(validate_formula("'[other.xlsb]综合表'!D3").is_err());
        assert!(validate_formula("\"=原样文本_x0041_\"").is_ok());
    }
}
