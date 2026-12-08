//! 只解析同步需要的 MS-XLSB 记录和列。公式读取 Excel 保存的缓存，不在工作台执行公式。
use super::{Result, file_error};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::Read,
    path::Path,
};
use zip::ZipArchive;

const INVALID: &str = "轻量维护表的 XLSB 记录不完整或格式无效";
const BAD_KEYS: &str = "同步键或版本与基线不符，请恢复完整的同步行";
const HEADERS: [&str; 11] = [
    "SPU",
    "SKU",
    "简称",
    "到手价",
    "运营费率",
    "分期",
    "_配置键",
    "_链接键",
    "_版本",
    "_特价差额",
    "_基线摘要",
];

// MS-XLSB §2.1.4：记录类型和记录长度分别使用最多两个、四个七位字节。
fn next_record<'a>(data: &mut &'a [u8]) -> Result<Option<(u16, &'a [u8])>> {
    if data.is_empty() {
        return Ok(None);
    }
    let first = take(data, 1)?[0];
    let kind = if first & 128 == 0 {
        first as u16
    } else {
        let high = take(data, 1)?[0];
        if high & 128 != 0 {
            return Err(INVALID.into());
        }
        (first & 127) as u16 | ((high as u16) << 7)
    };
    let mut size = 0;
    for shift in [0, 7, 14, 21] {
        let byte = take(data, 1)?[0];
        size |= ((byte & 127) as usize) << shift;
        if byte & 128 == 0 {
            return Ok(Some((kind, take(data, size)?)));
        }
    }
    Err(INVALID.into())
}

fn take<'a>(data: &mut &'a [u8], n: usize) -> Result<&'a [u8]> {
    let (part, rest) = data.split_at_checked(n).ok_or(INVALID)?;
    *data = rest;
    Ok(part)
}
fn word(data: &[u8]) -> Result<u16> {
    Ok(u16::from_le_bytes(
        data.get(..2).ok_or(INVALID)?.try_into().unwrap(),
    ))
}
fn dword(data: &[u8]) -> Result<u32> {
    Ok(u32::from_le_bytes(
        data.get(..4).ok_or(INVALID)?.try_into().unwrap(),
    ))
}
fn wide(data: &mut &[u8]) -> Result<String> {
    let count = dword(take(data, 4)?)? as usize;
    let bytes = take(data, count.checked_mul(2).ok_or(INVALID)?)?;
    let units = bytes
        .chunks_exact(2)
        .map(|b| u16::from_le_bytes([b[0], b[1]]));
    char::decode_utf16(units)
        .collect::<std::result::Result<String, _>>()
        .map_err(|_| INVALID.into())
}

// BrtSSTItem/BrtCellRString 的字面字符串在标志字节之后；富文本及注音信息在正文之后，
// 与下一条记录有明确长度边界，不参与 Value2 或同步基线的解码。
fn rich(data: &[u8]) -> Result<String> {
    wide(&mut data.get(1..).ok_or(INVALID)?)
}

fn part(archive: &mut ZipArchive<File>, name: &str) -> Result<Vec<u8>> {
    let entry = archive
        .by_name(name)
        .map_err(|_| format!("缺少工作簿部件：{name}"))?;
    // 容量随实际解压数据增长，避免按未经验证的 ZIP 声明一次预分配内存。
    const LIMIT: u64 = 512 * 1024 * 1024;
    if entry.size() > LIMIT {
        return Err("工作簿部件超过读取上限".into());
    }
    let mut bytes = Vec::new();
    entry
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(file_error)?;
    if bytes.len() as u64 > LIMIT {
        return Err("工作簿部件超过读取上限".into());
    }
    Ok(bytes)
}

fn xml_value(raw: &str) -> Result<String> {
    let mut rest = raw;
    let mut out = String::new();
    while let Some((prefix, entity)) = rest.split_once('&') {
        out.push_str(prefix);
        let (key, suffix) = entity.split_once(';').ok_or(INVALID)?;
        out.push(match key {
            "amp" => '&',
            "apos" => '\'',
            "quot" => '"',
            "lt" => '<',
            "gt" => '>',
            _ => {
                let number = if let Some(hex) = key.strip_prefix("#x") {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    key.strip_prefix('#').and_then(|s| s.parse().ok())
                };
                number.and_then(char::from_u32).ok_or(INVALID)?
            }
        });
        rest = suffix;
    }
    out.push_str(rest);
    Ok(out)
}

// OPC 的关系部件是一个仅含 Relationship 子元素的 XML 文档。仅解析包内目标，
// 不解析 DTD、不加载外部实体，也不把目标字符串作为操作系统路径。
fn sheet_targets(bytes: &[u8]) -> Result<HashMap<String, String>> {
    let mut xml = std::str::from_utf8(bytes)
        .map_err(|_| INVALID)?
        .trim_start_matches('\u{feff}');
    let mut targets = HashMap::new();
    let mut stack = Vec::new();
    let mut root_seen = false;
    while let Some((text, after)) = xml.split_once('<') {
        if !text.trim().is_empty() {
            return Err(INVALID.into());
        }
        if let Some(comment) = after.strip_prefix("!--") {
            xml = comment.split_once("-->").ok_or(INVALID)?.1;
            continue;
        }
        if let Some(pi) = after.strip_prefix('?') {
            xml = pi.split_once("?>").ok_or(INVALID)?.1;
            continue;
        }
        if after.starts_with('!') {
            return Err(INVALID.into());
        }
        if let Some(closing) = after.strip_prefix('/') {
            let (name, rest) = closing.split_once('>').ok_or(INVALID)?;
            if stack.pop() != Some(name.trim_end()) {
                return Err(INVALID.into());
            }
            xml = rest;
            continue;
        }
        let end = after
            .find(|c: char| c.is_ascii_whitespace() || matches!(c, '/' | '>'))
            .ok_or(INVALID)?;
        let tag = after[..end].rsplit(':').next().unwrap_or("");
        match (stack.len(), tag) {
            (0, "Relationships") if !root_seen => root_seen = true,
            (1, "Relationship") => {}
            _ => return Err(INVALID.into()),
        }
        let mut attrs = HashMap::new();
        let mut body = &after[end..];
        loop {
            body = body.trim_start();
            if let Some(rest) = body.strip_prefix("/>").or_else(|| body.strip_prefix('>')) {
                if body.starts_with('>') {
                    stack.push(&after[..end]);
                }
                xml = rest;
                break;
            }
            let (name, value) = body.split_once('=').ok_or(INVALID)?;
            let value = value.trim_start();
            let q = value.as_bytes().first().copied().ok_or(INVALID)?;
            if !matches!(q, b'"' | b'\'') {
                return Err(INVALID.into());
            }
            let (raw, rest) = value[1..].split_once(q as char).ok_or(INVALID)?;
            if raw.contains('<')
                || name
                    .trim_end()
                    .contains(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '/' | '='))
            {
                return Err(INVALID.into());
            }
            if attrs.insert(name.trim_end(), xml_value(raw)?).is_some() {
                return Err(INVALID.into());
            }
            body = rest;
        }
        if tag != "Relationship" {
            continue;
        }
        if attrs
            .get("TargetMode")
            .is_some_and(|s| s.eq_ignore_ascii_case("external"))
        {
            return Err("轻量维护表不能包含外部链接".into());
        }
        if !attrs.get("Type").is_some_and(|s| s.ends_with("/worksheet")) {
            continue;
        }
        let id = attrs.remove("Id").ok_or(INVALID)?;
        let target = attrs.remove("Target").ok_or(INVALID)?;
        let mut segments = if target.starts_with('/') {
            vec![]
        } else {
            vec!["xl"]
        };
        for seg in target.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    segments.pop().ok_or(INVALID)?;
                }
                s if s.contains(['\\', ':', '#', '?']) => return Err(INVALID.into()),
                s => segments.push(s),
            }
        }
        if targets.insert(id, segments.join("/")).is_some() {
            return Err(INVALID.into());
        }
    }
    if !root_seen || !stack.is_empty() || !xml.trim().is_empty() {
        return Err(INVALID.into());
    }
    Ok(targets)
}

fn sheet_names(
    mut data: &[u8],
    targets: &HashMap<String, String>,
) -> Result<HashMap<String, String>> {
    let mut sheets = HashMap::new();
    while let Some((id, row)) = next_record(&mut data)? {
        if id != 156 {
            continue;
        } // BrtBundleSh
        let mut tail = row.get(8..).ok_or(INVALID)?;
        let rid = wide(&mut tail)?;
        let name = wide(&mut tail)?;
        if let Some(target) = targets.get(&rid) {
            if sheets.insert(name, target.clone()).is_some() {
                return Err(INVALID.into());
            }
        }
    }
    Ok(sheets)
}

fn shared_strings(mut data: &[u8]) -> Result<Vec<String>> {
    let mut strings = Vec::new();
    while let Some((id, record)) = next_record(&mut data)? {
        if id == 19 {
            strings.push(rich(record)?);
        }
    }
    Ok(strings)
}

fn is_percent(code: &str) -> bool {
    let mut quoted = false;
    let mut chars = code.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => quoted = !quoted,
            '\\' | '_' | '*' if !quoted => {
                chars.next();
            }
            '%' if !quoted => return true,
            _ => {}
        }
    }
    false
}

fn percent_styles(mut data: &[u8]) -> Result<Vec<bool>> {
    let mut in_cell_xfs = false;
    let mut formats = HashMap::new();
    let mut xfs = Vec::new();
    while let Some((id, rec)) = next_record(&mut data)? {
        match id {
            44 => {
                let format = word(rec)?;
                let code = wide(&mut &rec[2..])?;
                formats.insert(format, is_percent(&code));
            }
            617 => in_cell_xfs = true,
            618 => in_cell_xfs = false,
            47 if in_cell_xfs => xfs.push(word(rec.get(2..).ok_or(INVALID)?)?),
            _ => {}
        }
    }
    Ok(xfs
        .into_iter()
        .map(|fmt| matches!(fmt, 9 | 10) || formats.get(&fmt) == Some(&true))
        .collect())
}

#[derive(Clone, Copy)]
struct Cell<'a> {
    column: usize,
    style: usize,
    kind: u16,
    bytes: &'a [u8],
}
impl Cell<'_> {
    fn value(&self, sst: &[String]) -> Result<Value> {
        let bytes = self.bytes;
        Ok(match self.kind {
            1 => Value::Null,
            2 => {
                // RK 的低两位指示“除以 100”和“有符号 30 位整数”；浮点形式占 IEEE 高位。
                let rk = dword(bytes)?;
                let value = if rk & 2 != 0 {
                    ((rk as i32) >> 2) as f64
                } else {
                    f64::from_bits(((rk & !3) as u64) << 32)
                };
                number(if rk & 1 != 0 { value / 100.0 } else { value })?
            }
            3 | 11 => {
                // 对齐 COM 的 VT_ERROR (0x800A0000 + xlErrNull + BIFF 错误编号)。
                json!((0x800A07D0u32 as i32) + i32::from(*bytes.first().ok_or(INVALID)?))
            }
            4 | 10 => json!(*bytes.first().ok_or(INVALID)? != 0),
            5 | 9 => number(f64::from_le_bytes(
                bytes.get(..8).ok_or(INVALID)?.try_into().unwrap(),
            ))?,
            6 | 8 => Value::String(wide(&mut &bytes[..])?),
            7 => Value::String(sst.get(dword(bytes)? as usize).ok_or(INVALID)?.clone()),
            62 => Value::String(rich(bytes)?),
            _ => return Err(INVALID.into()),
        })
    }
}
fn number(n: f64) -> Result<Value> {
    if !n.is_finite() {
        return Err(INVALID.into());
    }
    Ok(json!(n))
}
fn scalar_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n
            .as_f64()
            .map(|x| x.to_string())
            .unwrap_or_else(|| n.to_string()),
        Value::Bool(b) => if *b { "True" } else { "False" }.into(),
        _ => String::new(),
    }
}

// Excel 有时不为整行/整列格式化后的空单元格存储 Cell 记录。此时按行、列、默认样式回退。
#[derive(Default)]
struct SheetFormats {
    width: usize,
    row: Option<usize>,
    columns: Vec<usize>,
}
impl SheetFormats {
    fn style_of(&self, cells: &[Cell], column: usize) -> usize {
        find_cell(cells, column)
            .map(|c| c.style)
            .or(self.row)
            .or_else(|| self.columns.get(column).copied())
            .unwrap_or(0)
    }
}

// 逐行按需解码；大表中绝大多数 BOM 单元格和公式无需构建 JSON 值。
fn visit_rows<'a>(
    mut data: &'a [u8],
    mut visit: impl FnMut(usize, &[Cell<'a>], &SheetFormats) -> Result<()>,
) -> Result<()> {
    let mut cells: Vec<Cell> = Vec::new();
    let mut index = None;
    let mut formats = SheetFormats::default();
    let mut in_data = false;
    while let Some((id, rec)) = next_record(&mut data)? {
        match id {
            148 => {
                formats.width = dword(rec.get(12..).ok_or(INVALID)?)? as usize + 1;
                if formats.width > 16384 {
                    return Err(INVALID.into());
                }
            }
            60 => {
                let first = dword(rec)? as usize;
                let last = dword(rec.get(4..).ok_or(INVALID)?)? as usize;
                let style = dword(rec.get(12..).ok_or(INVALID)?)? as usize;
                if first > last || last >= 16384 {
                    return Err(INVALID.into());
                }
                if formats.columns.len() <= last {
                    formats.columns.resize(last + 1, 0);
                }
                formats.columns[first..=last].fill(style);
            }
            145 => in_data = true,
            146 => {
                if let Some(n) = index.take() {
                    visit(n, &cells, &formats)?;
                }
                in_data = false;
            }
            0 if in_data => {
                let next = dword(rec)? as usize;
                if next >= 1048576 || index.is_some_and(|i| i >= next) {
                    return Err(INVALID.into());
                }
                if let Some(n) = index.replace(next) {
                    visit(n, &cells, &formats)?;
                }
                cells.clear();
                formats.row = if rec.get(11).ok_or(INVALID)? & 0x40 != 0 {
                    Some(dword(rec.get(4..).ok_or(INVALID)?)? as usize)
                } else {
                    None
                };
            }
            1..=11 | 62 if in_data => {
                let column = dword(rec)? as usize;
                if index.is_none()
                    || column >= 16384
                    || cells.last().is_some_and(|c| c.column >= column)
                {
                    return Err(INVALID.into());
                }
                let style = (dword(rec.get(4..).ok_or(INVALID)?)? & 0x00ff_ffff) as usize;
                cells.push(Cell {
                    column,
                    style,
                    kind: id,
                    bytes: &rec[8..],
                });
            }
            _ => {}
        }
    }
    if in_data {
        return Err(INVALID.into());
    }
    Ok(())
}

fn find_cell<'a>(cells: &[Cell<'a>], column: usize) -> Option<Cell<'a>> {
    cells
        .binary_search_by_key(&column, |c| c.column)
        .ok()
        .map(|i| cells[i])
}
fn value_at(cells: &[Cell], col: usize, sst: &[String]) -> Result<Value> {
    find_cell(cells, col).map_or(Ok(Value::Null), |c| c.value(sst))
}

fn settings(bytes: &[u8], sst: &[String], shop: &str) -> Result<HashMap<String, String>> {
    let mut result = HashMap::new();
    visit_rows(bytes, |_, cells, _| {
        let key = scalar_text(&value_at(cells, 0, sst)?);
        if matches!(
            key.as_str(),
            "店铺标识 (shopId)" | "同步格式" | "部署标识" | "基线校验"
        ) {
            let value = scalar_text(&value_at(cells, 1, sst)?);
            if result.insert(key, value).is_some() {
                return Err("店铺参数包含重复同步键".into());
            }
        }
        Ok(())
    })?;
    if !matches!(
        result.get("同步格式").map(String::as_str),
        Some("lite-maintenance-v1" | "workbench-lite-maintenance-v2" | "workbench-lite-maintenance-v3")
    ) || result.get("店铺标识 (shopId)").map(String::as_str) != Some(shop)
        || result.get("部署标识").is_none_or(|v| v.trim().is_empty())
    {
        return Err(
            "该文件与当前店铺或轻量维护表格式不匹配，请选择对应店铺的表格或新建路径。".into(),
        );
    }
    Ok(result)
}

fn sync_rows(
    data: &[u8],
    sst: &[String],
    styles: &[bool],
    params: &HashMap<String, String>,
    shop: &str,
) -> Result<Value> {
    let legacy = params["同步格式"] == "lite-maintenance-v1";
    let identifiers = params["同步格式"] == "workbench-lite-maintenance-v3";
    let mut header = Vec::new();
    let mut columns = [usize::MAX; 11];
    let mut archived_spu = None;
    let mut status = None;
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    visit_rows(data, |r, cells, formats| {
        if r == 0 {
            return Ok(());
        }
        if r == 1 {
            let width = formats.width.max(cells.last().map_or(0, |c| c.column + 1));
            header.resize(width, String::new());
            for cell in cells {
                let label = scalar_text(&cell.value(sst)?);
                if identifiers {
                    let optional = match label.as_str() { "_归档SPU" => Some(&mut archived_spu), "状态" => Some(&mut status), _ => None };
                    if optional.is_some_and(|slot| slot.replace(cell.column).is_some()) {
                        return Err(format!("同步表头重复：{label}"));
                    }
                }
                if let Some(slot) = HEADERS.iter().position(|k| k.eq_ignore_ascii_case(&label)) {
                    if columns[slot] != usize::MAX {
                        return Err(format!("同步表头重复：{label}"));
                    }
                    columns[slot] = cell.column;
                }
                header[cell.column] = label;
            }
            if let Some(i) = columns.iter().position(|&c| c == usize::MAX) {
                return Err(format!("缺少同步列：{}", HEADERS[i]));
            }
            return Ok(());
        }
        if header.is_empty() {
            return Err("缺少第 2 行同步表头".into());
        }
        let get = |i: usize| value_at(cells, columns[i], sst);
        let key = scalar_text(&get(6)?);
        if key.is_empty() {
            for i in [0, 1, 3, 4, 5, 10] {
                if !get(i)?.is_null() {
                    return Err(format!("第 {} 行缺少配置键，请恢复完整的同步行。", r + 1));
                }
            }
            return Ok(());
        }
        let link = scalar_text(&get(7)?);
        let version = scalar_text(&get(8)?);
        let raw = scalar_text(&get(10)?);
        let base: Value = serde_json::from_str(&raw).map_err(|_| BAD_KEYS)?;
        if !seen.insert(key.clone())
            || (!legacy && base["shopId"] != shop)
            || base["key"] != key
            || scalar_text(&base["link"]) != link
            || scalar_text(&base["version"]) != version
        {
            return Err(format!("第 {} 行{BAD_KEYS}", r + 1));
        }
        if identifiers && !base["fields"].as_object().is_some_and(|fields| {
            fields.len() == 5
                && ["price","overviewFeeRate","installment"].iter().all(|k| fields.get(*k).is_some_and(|v| v.is_null() || v.is_number()))
                && ["spu","skuId"].iter().all(|k| fields.get(*k).is_some_and(Value::is_string))
        }) {
            return Err(format!("第 {} 行缺少完整的五字段同步基线，请恢复原表。", r + 1));
        }
        let style = formats.style_of(cells, columns[4]);
        let percent = *styles.get(style).ok_or("运营费率单元格样式索引无效")?;
        let mut row=json!({"row":r+1,"key":key,"link":link,"version":version,"name":get(2)?,"taxOverride":get(9)?,
            "baseline":raw,"price":get(3)?,"overviewFeeRate":get(4)?,"installment":get(5)?,"feeIsPercent":percent});
        if identifiers {
            for (index,field,flag) in [(0,"spu","spuIsText"),(1,"sku","skuIsText")] {
                row[field]=get(index)?;
                // 只接受原生文本或空白。公式缓存即使是数字字符串，也不能充当未经舍入的标识。
                row[flag]=json!(find_cell(cells,columns[index]).is_none_or(|c| matches!(c.kind,1|6|7|62)));
            }
            if let Some(backup) = archived_spu {
                let value=value_at(cells,backup,sst)?;
                let text=find_cell(cells,backup).is_none_or(|c| matches!(c.kind,1|6|7|62));
                // 大象按主 SPU 判断是否导入。仅已归档的冲突行可将待留原值放在备用列。
                if !text || (!value.is_null() && value != "") {
                    if row["spuIsText"] != true || (!row["spu"].is_null() && row["spu"] != "")
                        || status.map(|col|value_at(cells,col,sst)).transpose()? != Some(json!("版本冲突")) {
                        return Err(format!("第 {} 行归档 SPU 与主表状态不一致。",r+1));
                    }
                    row["spu"]=value;
                    row["spuIsText"]=json!(text);
                }
            }
        }
        rows.push(row);
        Ok(())
    })?;
    if header.is_empty() {
        return Err("缺少第 2 行同步表头".into());
    }
    if !legacy {
        let mut baselines: Vec<&str> = rows
            .iter()
            .map(|r| r["baseline"].as_str().unwrap())
            .collect();
        // 与 JS 默认排序及 .NET Ordinal 一致；UTF-16 代理对与 BMP 私用字符的相对顺序也须一致。
        baselines.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let mut digest = Sha256::new();
        for (i, line) in baselines.iter().enumerate() {
            if i != 0 {
                digest.update(b"\n");
            }
            digest.update(line.as_bytes());
        }
        if params.get("基线校验") != Some(&format!("{:x}", digest.finalize())) {
            return Err("同步基线或配置行不完整，请恢复完整轻量维护表。".into());
        }
    }
    Ok(
        json!({"headers":header,"rows":rows,"schema":params["同步格式"],"deployment":params["部署标识"],"baselineDigest":params.get("基线校验")}),
    )
}

pub(super) fn read(source: &Path, shop: &str) -> Result<Value> {
    // 调用方已检查宏、外链和包类型，并持有此副本的来源指纹。
    let mut zip = ZipArchive::new(File::open(source).map_err(file_error)?).map_err(|_| INVALID)?;
    let targets = sheet_targets(&part(&mut zip, "xl/_rels/workbook.bin.rels")?)?;
    let names = sheet_names(&part(&mut zip, "xl/workbook.bin")?, &targets)?;
    let sst = if zip.index_for_name("xl/sharedStrings.bin").is_some() {
        shared_strings(&part(&mut zip, "xl/sharedStrings.bin")?)?
    } else {
        vec![]
    };
    let styles = percent_styles(&part(&mut zip, "xl/styles.bin")?)?;
    let params = settings(
        &part(&mut zip, names.get("店铺参数").ok_or("缺少轻量表店铺参数")?)?,
        &sst,
        shop,
    )?;
    let sheet = if shop == "jonsbo" {
        "抖音 综合表"
    } else {
        "综合表"
    };
    let main = part(
        &mut zip,
        names
            .get(sheet)
            .ok_or_else(|| format!("缺少主表：{sheet}"))?,
    )?;
    sync_rows(&main, &sst, &styles, &params, shop)
}

#[cfg(test)]
#[path = "xlsb_reader_tests.rs"]
mod tests;
