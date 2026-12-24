//! 主表只覆盖工作台拥有的列。列移位、行插入、迁移均交给 Excel，保留原生引用和格式。
use super::{com_array::*, *};
use PlanCellValue::{self as Cell, Empty, Num, Str};
use std::collections::{BTreeMap, HashMap};
const ARCHIVED: &str = "已归档(保留备注)";
const SEPARATOR: &str = "已归档／待核对";
use super::super::xlsb_reader::{ControlledLayout, inspect_controlled_layout};
// 前十四组固定。配件6/7与扩展组可以同时变化，按字段名找差集，不能只比较总宽。
struct ColumnChanges {
    removed: Vec<usize>,
    added: Vec<usize>,
}
fn spans(columns: &[usize]) -> Vec<(usize, usize)> {
    let mut blocks = Vec::new();
    for &c in columns {
        match blocks.last_mut() {
            Some((_, end)) if *end + 1 == c => *end = c,
            _ => blocks.push((c, c)),
        }
    }
    blocks
}
impl ColumnChanges {
    fn new(old: &[String], new: &[String]) -> Self {
        let difference = |a: &[String], b: &[String]| {
            let keys: HashSet<_> = b[54..].iter().collect();
            a.iter()
                .enumerate()
                .skip(54)
                .filter_map(|(i, key)| (!keys.contains(key)).then_some(i + 1))
                .collect()
        };
        Self {
            removed: difference(old, new),
            added: difference(new, old),
        }
    }
    fn map(&self, c: usize) -> Result<usize> {
        if self.removed.contains(&c) {
            return Err(format!(
                "待收回的 BOM 列 {} 含筛选条件，请先取消该列筛选。",
                col(c)
            ));
        }
        let mut pos = c - self.removed.partition_point(|&k| k < c);
        for &i in &self.added {
            if i <= pos {
                pos += 1
            }
        }
        Ok(pos)
    }
    fn apply(
        &self,
        sheet: &Object,
        main: &MainSheetPlan,
        old: &ControlledLayout,
        report: &mut SyncReport,
    ) -> Result<()> {
        let right = main.widths.len() - 19;
        report.user_columns = old.ext;
        report.bom_added = self.added.iter().filter(|&&c| c < right).count();
        report.bom_removed = self.removed.len();
        for (a, b) in spans(&self.removed).into_iter().rev() {
            sheet.area(1, a, 1, b)?.prop("EntireColumn")?.invoke(
                "Delete",
                DISPATCH_METHOD,
                &mut [(-4159).into()],
            )?;
        }
        for (a, b) in spans(&self.added) {
            let range = || sheet.area(1, a, 1, b)?.prop("EntireColumn");
            range()?.invoke("Insert", DISPATCH_METHOD, &mut [(-4161).into()])?;
            // 只设新增列宽度与分组，沿用已有 BOM 的展开状态；旧版补加购时建立独立折叠组。
            for c in a..=b {
                sheet
                    .area(1, c, 1, c)?
                    .set("ColumnWidth", main.widths[c - 1].into())?;
            }
            if a < right {
                let left = sheet.area(1, a - 1, 1, a - 1)?.prop("EntireColumn")?;
                let hidden = bool::try_from(&left.get("Hidden")?)
                    .map_err(|_| "无法读取相邻 BOM 列的隐藏状态")?;
                restore_column_outline(sheet, a, b, left.number("OutlineLevel")?, hidden)?;
            } else if a == right + 11 {
                restore_column_outline(sheet, a, b, 2, true)?;
            }
        }
        Ok(())
    }
}

fn restore_column_outline(
    sheet: &Object,
    first: usize,
    last: usize,
    target_level: usize,
    hidden: bool,
) -> Result<()> {
    let columns = |a, b| sheet.area(1, a, 1, b)?.prop("EntireColumn");
    let read_level = |c| columns(c, c)?.number("OutlineLevel");
    // 插列可能已继承分组。WPS 拒绝直接赋值 OutlineLevel，只对需要调整的新列按原生方法逐级分组。
    let levels = (first..=last).map(read_level).collect::<Result<Vec<_>>>()?;
    let mut start = first;
    for run in levels.chunk_by(|left, right| left == right) {
        let end = start + run.len() - 1;
        let current = run[0];
        if current != target_level {
            let block = columns(start, end)?;
            let (method, steps) = if current < target_level {
                ("Group", target_level - current)
            } else {
                ("Ungroup", current - target_level)
            };
            for _ in 0..steps {
                block.method(method)?;
            }
        }
        start = end + 1;
    }
    // 先核对分组真实生效，再恢复隐藏状态，避免把仅隐藏的列误当作已分组。
    for c in first..=last {
        if read_level(c)? != target_level {
            return Err(format!("新增列 {} 的分组层级未应用", col(c)));
        }
    }
    columns(first, last)?.set("Hidden", hidden.into())?;
    Ok(())
}
// Formula 返回公式原文，即使公式结果是空串也属于用户内容，不能随下架删除。
pub(super) fn matrix(
    range: &Object,
    property: &str,
    rows: usize,
    cols: usize,
) -> Result<Vec<Vec<String>>> {
    let values = range.get(property)?;
    let read = |v: &VARIANT| -> String {
        // Excel 的 VT_ERROR 返回 CVErr 或 HRESULT；BIFF12 的断链错误码是 0x17。
        if v.vt().0 == 10
            && matches!(
                unsafe { v.Anonymous.Anonymous.Anonymous.scode },
                0x17 | 2023 | -2146826265
            )
        {
            "#REF!".into()
        } else if v.vt().0 == 0 {
            String::new()
        } else {
            string_value(v).unwrap_or_else(|| "#".into())
        }
    };
    if rows == 1 && cols == 1 {
        return Ok(vec![vec![read(&values)]]);
    }
    let bad = "无法完整读取维护表单元格矩阵";
    if values.vt().0 != VT_ARRAY.0 | VT_VARIANT.0 {
        return Err(bad.into());
    }
    let a = unsafe { values.Anonymous.Anonymous.Anonymous.parray };
    if a.is_null() || unsafe { SafeArrayGetDim(a) } != 2 {
        return Err(bad.into());
    }
    let mut result = vec![vec![String::new(); cols]; rows];
    for (r, row) in result.iter_mut().enumerate() {
        for (c, cell) in row.iter_mut().enumerate() {
            let mut v = VARIANT::default();
            unsafe {
                SafeArrayGetElement(
                    a,
                    [(r + 1) as i32, (c + 1) as i32].as_ptr(),
                    (&mut v as *mut VARIANT).cast(),
                )
            }
            .map_err(|_| bad)?;
            *cell = read(&v);
        }
    }
    Ok(result)
}
struct ExistingRowInventory {
    pos: usize,
    key: String,
    link: String,
    baseline: String,
    name: String,
    spu: String,
    sku: String,
    protected: bool,
    archived: bool,
}
fn scan_existing_rows(
    sheet: &Object,
    n: usize,
    end: usize,
    extra: usize,
    protected: &HashSet<usize>,
) -> Result<Vec<ExistingRowInventory>> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    // 仅扫描实际用区，按批取数，避免远端格式或整列样式造成单次超大分配。
    let batch = (200000 / (extra + end + 14)).clamp(1, 4096);
    for first in (3..=n).step_by(batch) {
        let last = n.min(first + batch - 1);
        let get = |a, b, property| {
            matrix(
                &sheet.area(first, a, last, b)?,
                property,
                last - first + 1,
                b - a + 1,
            )
        };
        let meta = get(end - 9, end, "Value2")?;
        let ids = get(4, 6, "Value2")?;
        // 无配置键的受控区域只允许空行或模板分隔行，避免把手填内容当成空白覆盖。
        // 连续空行一次读取，避免远端格式扩大 UsedRange 后逐行调用 Excel。
        let unkeyed: Vec<_> = meta
            .iter()
            .enumerate()
            .filter_map(|(i, m)| m[4].is_empty().then_some(first + i))
            .collect();
        for (top, bottom) in spans(&unkeyed) {
            let lines = matrix(
                &sheet.area(top, 1, bottom, end)?,
                "Formula",
                bottom - top + 1,
                end,
            )?;
            for (offset, line) in lines.iter().enumerate() {
                if line[1] != line[5]
                    || line[1].starts_with('=')
                    || line
                        .iter()
                        .enumerate()
                        .any(|(j, v)| !matches!(j, 1 | 5) && !v.is_empty())
                {
                    return Err(format!(
                        "第 {} 行缺少配置键且有人工内容，请先核对",
                        top + offset
                    ));
                }
            }
        }
        let ext = if extra > 0 {
            get(end + 1, end + extra, "Formula")?
        } else {
            vec![]
        };
        for (i, m) in meta.into_iter().enumerate() {
            let pos = first + i;
            let key = m[4].clone();
            if !key.is_empty() && !seen.insert(key.clone()) {
                return Err(format!("第 {pos} 行配置键重复，请恢复原配置键"));
            }
            entries.push(ExistingRowInventory {
                pos,
                key,
                link: m[5].clone(),
                baseline: m[8].clone(),
                name: ids[i][2].clone(),
                spu: ids[i][0].clone(),
                sku: ids[i][1].clone(),
                protected: protected.contains(&pos)
                    || ext.get(i).is_some_and(|r| r.iter().any(|s| !s.is_empty())),
                archived: matches!(m[0].as_str(), ARCHIVED | "版本冲突"),
            });
        }
    }
    Ok(entries)
}
struct Target {
    old: Option<usize>,
    cells: Row,
}
impl Target {
    fn sep(label: &str, old: Option<usize>) -> Self {
        let mut cells = vec![Empty; 6];
        cells[1] = Str(label.into());
        cells[5] = Str(label.into());
        Self { old, cells }
    }
    fn link(&self, end: usize) -> &str {
        self.cells.get(end - 5).map(Cell::text).unwrap_or_default()
    }
}
fn protected_row(row: &ExistingRowInventory, end: usize, shop: &str) -> Result<Row> {
    let bad = "已归档配置的基线不完整，请恢复备份后重试";
    let mut base: Value = serde_json::from_str(&row.baseline).map_err(|_| bad)?;
    if base["key"] != row.key || base["link"] != row.link || base["shopId"] != shop {
        return Err(bad.into());
    }
    let fields = base["fields"].as_object_mut().ok_or(bad)?;
    if fields.len() == 3 && !fields.contains_key("spu") && !fields.contains_key("skuId") {
        fields.insert("spu".into(), json!(row.spu));
        fields.insert("skuId".into(), json!(row.sku));
    }
    let number = |k: &str, factor: f64| -> Result<Cell> {
        match fields.get(k) {
            Some(Value::Null) => Ok(Empty),
            Some(v) => v
                .as_f64()
                .map(|x| Num(x / factor))
                .ok_or_else(|| bad.into()),
            None => Err(bad.into()),
        }
    };
    let mut out = vec![Empty; end];
    out[4] = Str(fields["skuId"].as_str().ok_or(bad)?.into());
    out[5] = Str(row.name.clone());
    out[7] = number("price", 1.)?;
    out[end - 17] = number("overviewFeeRate", 100.)?;
    out[end - 16] = number("installment", 1.)?;
    out[end - 10] = Str(ARCHIVED.into());
    out[end - 6] = Str(row.key.clone());
    out[end - 5] = Str(row.link.clone());
    out[end - 1] = Str(fields["spu"].as_str().ok_or(bad)?.into());
    out[end - 4] = Str(base["version"].as_str().ok_or(bad)?.into());
    out[end - 2] = Str(base.to_string());
    Ok(out)
}
// 保留原表的链接块顺序，块内以工作台计划中的配置键顺序为准。
fn reconcile_and_mutate_rows(
    sheet: &Object,
    old: &[ExistingRowInventory],
    plan: &LiteWorkbookPlan,
    report: &mut SyncReport,
) -> Result<(Vec<Target>, usize)> {
    let main = &plan.main_sheet;
    let end = main.widths.len();
    let mut planned = HashMap::new();
    for (i, row) in main.rows.iter().enumerate().skip(2) {
        if row.len() < end {
            continue;
        }
        let key = row[end - 6].text();
        if row[end - 5].text().is_empty() {
            return Err("计划中链接键为空".into());
        }
        if key.is_empty() || planned.insert(key, i).is_some() {
            return Err("计划中配置键为空或重复".into());
        }
    }
    let rank = planned.clone();
    let mut live = Vec::new();
    let mut archived = Vec::new();
    let mut restored = HashMap::new();
    let mut separator = None;
    let mut archive_sep = None;
    for item in old {
        if item.key.is_empty() {
            if item.name == SEPARATOR {
                archive_sep = Some(item.pos);
            } else if item.protected {
                live.push(Target::sep(&item.name, Some(item.pos)));
            } else if !item.name.is_empty() {
                separator = Some(item)
            }
            continue;
        }
        if let Some(&i) = planned.get(item.key.as_str()) {
            let row = &main.rows[i];
            if row[end - 10].text() == "版本冲突" {
                archived.push(Target {
                    old: Some(item.pos),
                    cells: row.clone(),
                });
            } else if item.archived {
                restored.insert(item.key.as_str(), item.pos);
                continue;
            } else {
                if let Some(sep) = separator.take() {
                    if !live.is_empty() {
                        live.push(Target::sep(&sep.name, Some(sep.pos)))
                    }
                }
                live.push(Target {
                    old: Some(item.pos),
                    cells: row.clone(),
                });
                report.updated += 1;
            }
            planned.remove(item.key.as_str());
        } else if item.protected {
            archived.push(Target {
                old: Some(item.pos),
                cells: protected_row(item, end, &plan.shop_id)?,
            });
            report.archived += 1;
        } else {
            report.deleted += 1
        }
    }
    // 不跨分隔行或其他链接搬动配置。相同链接出现多个区段时无法唯一确定插入位置。
    let mut blocks = HashSet::new();
    for block in live.chunk_by(|a, b| a.link(end) == b.link(end)) {
        let link = block[0].link(end);
        if !link.is_empty() && !blocks.insert(link) {
            return Err("同一链接分散在多个区域，请先核对分隔行和配置顺序".into());
        }
    }
    let mut additions = BTreeMap::new();
    let mut new_groups = Vec::<(&str, Vec<Target>)>::new();
    let positions: HashMap<_, _> = live
        .iter()
        .enumerate()
        .map(|(i, r)| (r.link(end), i))
        .collect();
    for (i, row) in main.rows.iter().enumerate().skip(2) {
        if row.len() < end || !planned.contains_key(row[end - 6].text()) {
            continue;
        }
        let link = row[end - 5].text();
        let old = restored.get(row[end - 6].text()).copied();
        let target = Target {
            old,
            cells: row.clone(),
        };
        if row[end - 10].text() == "版本冲突" {
            archived.push(target);
            continue;
        }
        if old.is_some() {
            report.updated += 1
        } else {
            report.inserted += 1
        }
        if let Some(&index) = positions.get(link) {
            additions.entry(index).or_insert_with(Vec::new).push(target);
        } else {
            if new_groups.last().is_none_or(|(k, _)| *k != link) {
                let mut rows = Vec::new();
                if !live.is_empty() || !new_groups.is_empty() {
                    rows.push(Target::sep(&main.link_names[i], None))
                }
                new_groups.push((link, rows));
            }
            new_groups.last_mut().unwrap().1.push(target);
        }
    }
    for (index, rows) in additions.into_iter().rev() {
        live.splice(index + 1..index + 1, rows);
    }
    for (_, rows) in new_groups {
        live.extend(rows);
    }
    // 计划已按店铺恢复 workspaceOrder。只移动整个 Target，让旧行号、扩展列和引用一起迁移。
    for block in live.chunk_by_mut(|a, b| a.link(end) == b.link(end)) {
        if block.len() < 2 || block[0].link(end).is_empty() {
            continue;
        }
        let spu = block[0].cells[3].text();
        if block.iter().any(|t| t.cells[3].text() != spu) {
            return Err("同一链接包含不同 SPU，请先核对配置归属".into());
        }
        block.sort_by_key(|t| rank[t.cells[end - 6].text()]);
    }
    let last_live = live.len() + 2;
    if !archived.is_empty()
        || old
            .iter()
            .any(|r| Some(r.pos) == archive_sep && r.protected)
    {
        live.push(Target::sep(SEPARATOR, archive_sep));
        live.extend(archived)
    }
    if live.len() > 1048574 {
        return Err("主表数据超出 Excel 行数上限".into());
    }
    let desired: Vec<_> = live.iter().filter_map(|r| r.old).collect();
    let kept: HashSet<_> = desired.iter().copied().collect();
    let rows = |first, count| {
        sheet
            .area(first, 1, first + count - 1, 1)?
            .prop("EntireRow")
    };
    let mut current: Vec<_> = old
        .iter()
        .map(|v| v.pos)
        .filter(|n| kept.contains(n))
        .collect();
    let mut i = old.len();
    while i > 0 {
        if kept.contains(&old[i - 1].pos) {
            i -= 1;
            continue;
        }
        let last = i;
        while i > 0 && !kept.contains(&old[i - 1].pos) {
            i -= 1
        }
        rows(i + 3, last - i)?.invoke("Delete", DISPATCH_METHOD, &mut [(-4162).into()])?;
    }
    // 成段迁移，整行剪切插入让 Excel 跟踪跨工作表引用和用户公式。
    let mut i = 0;
    while i < desired.len() {
        if current[i] == desired[i] {
            i += 1;
            continue;
        }
        let pos = current
            .iter()
            .position(|v| *v == desired[i])
            .ok_or("原表行序已变化")?;
        let mut count = 1;
        while pos + count < current.len() && current[pos + count] == desired[i + count] {
            count += 1
        }
        rows(pos + 3, count)?.method("Cut")?;
        rows(i + 3, 1)?.invoke("Insert", DISPATCH_METHOD, &mut [(-4121).into()])?;
        current[i..pos + count].rotate_right(count);
        i += count;
    }
    let mut i = 0;
    while i < live.len() {
        if live[i].old.is_some() {
            i += 1;
            continue;
        }
        let start = i;
        while i < live.len() && live[i].old.is_none() {
            i += 1
        }
        rows(start + 3, i - start)?.invoke("Insert", DISPATCH_METHOD, &mut [(-4121).into()])?;
    }
    Ok((live, last_live))
}

fn build_main_row_formulas(row: &mut Row, n: usize, last_live: usize) {
    // 只替换受控公式中的行号标记。常量型待核对编号保留全部字符。
    let end = row.len();
    for (i, v) in row.iter_mut().enumerate() {
        if matches!(i, 3 | 4) || i == end - 1 {
            continue;
        }
        if let Cell::Formula(expr) = v {
            *expr = expr
                .replace("{row}", &n.to_string())
                .replace("{last}", &last_live.to_string());
        }
    }
}

// Excel 插入会继承相邻行列的直接格式。只给新增交叉区域套用常规样式，
// 不用 ClearFormats（会连带用户条件格式），也不复制相邻行的个别标记。
fn seed_data(
    sheet: &Object,
    top: usize,
    bottom: usize,
    left: usize,
    last_col: usize,
    end: usize,
) -> Result<()> {
    let right = end - 19;
    let area = sheet.area(top, left, bottom, last_col)?;
    basic_style(&area)?;
    let format = |a: usize, b: usize, fmt: &str| -> Result<()> {
        if a <= last_col && b >= left {
            sheet
                .area(top, a.max(left), bottom, b.min(last_col))?
                .set("NumberFormat", fmt.into())?;
        }
        Ok(())
    };
    for (a, b, fmt) in [
        (4, 5, "@"),
        (7, 8, r"0_);[Red]\(0\)"),
        (9, 10, r"0_ ;[Red]\-0\ "),
        (11, 11, "0.00%"),
        (right, right + 2, r"0_ ;[Red]\-0\ "),
        (right + 3, right + 3, "0.00##%"),
        (right + 5, right + 5, "0.00##%"),
        (right + 6, right + 6, r"0_ ;[Red]\-0\ "),
        (right + 7, right + 7, "0.00%"),
        (right + 8, right + 8, r"0_);[Red]\(0\)"),
        (right + 12, end - 3, "@"),
        (end - 2, end - 2, "#,##0.00;[Red]-#,##0.00"),
        (end, end, "@"),
    ] {
        format(a, b, fmt)?;
    }
    // 与首次导出的 dataStyle 一致。只格式化新增区域，避免复制相邻行的人工标记。
    let style = |a: usize, b: usize, left_align: bool, color: Option<i32>| -> Result<()> {
        if a > last_col || b < left {
            return Ok(());
        }
        let cells = sheet.area(top, a.max(left), bottom, b.min(last_col))?;
        if left_align {
            cells.set("HorizontalAlignment", (-4131).into())?;
        }
        if let Some(rgb) = color {
            let font = cells.prop("Font")?;
            font.set("Bold", true.into())?;
            font.set("Color", rgb.into())?;
        }
        Ok(())
    };
    for (a, b) in [(1, 1), (4, 5), (end - 5, end - 3), (end, end)] {
        style(a, b, false, Some(0))?;
    }
    style(6, 6, true, Some(0xb5752f))?;
    style(7, 7, false, Some(0x0000ff))?;
    style(8, 8, false, Some(0x717175))?;
    style(right + 12, right + 13, true, None)?;
    for c in (13..right).step_by(3) {
        format(c, c + 1, "@")?;
        style(c, c + 1, true, None)?;
    }
    Ok(())
}

fn seed_additions(sheet: &Object, targets: &[Target], added: &[usize], end: usize) -> Result<()> {
    let right = end - 19;
    let last = targets.len() + 2;
    for (a, b) in spans(added) {
        sheet.area(1, a, 2, b)?.set("Style", "Normal".into())?;
        sheet
            .area(1, a, 1, b)?
            .prop("Interior")?
            .set("Color", 0xd9d9d9.into())?;
        header(
            &sheet.area(2, a, 2, b)?,
            if a < right { 0x808080 } else { 0x595959 },
        )?;
        if a < right {
            for c in (a..=b).step_by(3) {
                sheet
                    .area(2, c, 2, c)?
                    .prop("Interior")?
                    .set("Color", rgb_to_excel_color(0, 176, 240).into())?;
            }
        }
        if last >= 3 {
            seed_data(sheet, 3, last, a, b, end)?;
            // 旧分隔行只补新增可见字段的交叉格，原列上的个别标记不能随之重刷。
            if a <= end - 6 {
                for (i, target) in targets.iter().enumerate() {
                    if target.old.is_some() && target.cells.len() != end {
                        let row = i + 3;
                        let first = sheet.area(row, 1, row, 1)?.prop("Interior")?;
                        let color = if i32::try_from(&first.get("ColorIndex")?).ok() == Some(-4142)
                        {
                            0xa6a6a6
                        } else {
                            i32::try_from(&first.get("Color")?).unwrap_or(0xa6a6a6)
                        };
                        sheet
                            .area(row, a, row, b.min(end - 6))?
                            .prop("Interior")?
                            .set("Color", color.into())?;
                    }
                }
            }
        }
    }
    let new_rows: Vec<_> = targets
        .iter()
        .enumerate()
        .filter_map(|(i, t)| t.old.is_none().then_some(i + 3))
        .collect();
    for (top, bottom) in spans(&new_rows) {
        seed_data(sheet, top, bottom, 1, end, end)?;
        sheet
            .area(top, 1, bottom, end)?
            .set("RowHeight", 19.5.into())?;
    }
    Ok(())
}

fn write_main_sheet_blocks(
    sheet: &Object,
    main: &MainSheetPlan,
    targets: Vec<Target>,
    last_live: usize,
    added: &[usize],
) -> Result<Vec<String>> {
    let end = main.widths.len();
    let right = end - 19;
    seed_additions(sheet, &targets, added, end)?;
    // 合并区只写左上角，拆合会丢失边框和对齐。缺失时才补合并。
    let merged = sheet.area(1, 7, 1, 12)?;
    if !bool::try_from(&merged.get("MergeCells")?).unwrap_or(false) {
        merged.method("Merge")?;
    }
    for (a, b) in [(1, 6), (7, 7), (13, end)] {
        write_block(sheet, 1, &main.rows[..1], a, b, false)?;
    }
    write_block(sheet, 2, &main.rows[1..2], 1, end, false)?;
    let mut baselines = Vec::new();
    let mut rows = Vec::new();
    for (i, target) in targets.into_iter().enumerate() {
        let mut row = target.cells;
        if row.len() == end {
            build_main_row_formulas(&mut row, i + 3, last_live);
            baselines.push(row[end - 2].text().to_owned());
        } else if target.old.is_none() {
            let line = sheet.area(i + 3, 1, i + 3, end - 6)?;
            line.prop("Interior")?.set("Color", 0xa6a6a6.into())?;
            line.set("RowHeight", 19.into())?;
        }
        rows.push(row);
    }
    // 八块 Value2、五块 Formula2。扩展区从未作为赋值目标，原主表不执行 Clear。
    for (a, b, formula) in [
        (1, 6, false),
        (7, 7, true),
        (8, 8, false),
        (9, 11, true),
        (12, 12, false),
        (13, right - 1, false),
        (right, right + 2, true),
        (right + 3, right + 4, false),
        (right + 5, right + 10, true),
        (right + 11, right + 13, false),
        (end - 5, end - 3, false),
        (end - 2, end - 2, true),
        (end - 1, end, false),
    ] {
        write_block(sheet, 3, &rows, a, b, formula)?;
    }
    Ok(baselines)
}

// 同一字段上的用户规则也要保留。只识别模板的表达式、目标列和数据区，
// 在结构变动前删除，避免 Excel 剪切时把系统规则拆成多段。
fn system_formula(expr: &str, column: usize, row: usize, right: usize) -> bool {
    let compact = expr.trim().trim_start_matches('=').trim();
    let Some((reference, literal)) = compact.split_once('=') else {
        return false;
    };
    // 固定行会让整列引用同一条配置。亏损跨两列，还必须锁定状态列。
    let reference = reference.trim().to_ascii_uppercase();
    match (column, literal.trim()) {
        (3, "\"INTEL\"" | "\"AMD\"") => {
            reference == format!("C{row}") || reference == format!("$C{row}")
        }
        (9, "\"亏损预警\"") => reference == format!("${}{row}", col(right + 10)),
        _ => false,
    }
}
// 条件格式未指定的差异属性通常返回 VT_NULL，部分 Excel 版本返回空值或 xlNone。
fn absent(value: &VARIANT) -> bool {
    matches!(value.vt().0, 0 | 1)
}
fn no_effect(value: &VARIANT) -> bool {
    absent(value) || i32::try_from(value).ok() == Some(-4142)
}
fn template_style(rule: &Object, column: usize, expr: &str) -> Result<bool> {
    let font = rule.prop("Font")?;
    let color = if column == 9 {
        0x06009c
    } else if expr.contains("INTEL") {
        0x965430
    } else {
        0x1159c6
    };
    // WPS 对未设置的规则数字格式返回空 BSTR，非空格式仍属于用户。
    let number_format = rule.get("NumberFormat")?;
    if !bool::try_from(&font.get("Bold")?).unwrap_or(false)
        || i32::try_from(&font.get("Color")?).ok() != Some(color)
        || bool::try_from(&font.get("Italic")?).unwrap_or(false)
        || bool::try_from(&font.get("Strikethrough")?).unwrap_or(false)
        || !no_effect(&font.get("Underline")?)
        || (!absent(&number_format) && string_value(&number_format).as_deref() != Some(""))
    {
        return Ok(false);
    }
    let fill = rule.prop("Interior")?;
    let pattern = fill.get("Pattern")?;
    if column == 9 {
        // 旧 COM 只写 Color，重开后 Pattern 为空且 ColorIndex 为 38；
        // 新模板显式指定 xlSolid。带图案或不同底色的规则都归用户。
        let legacy = absent(&pattern) && i32::try_from(&fill.get("ColorIndex")?).ok() == Some(38);
        if (!legacy && i32::try_from(&pattern).ok() != Some(1))
            || i32::try_from(&fill.get("Color")?).ok() != Some(0xcec7ff)
        {
            return Ok(false);
        }
    } else if !no_effect(&pattern) || !no_effect(&fill.get("ColorIndex")?) {
        return Ok(false);
    }
    let borders = rule.prop("Borders")?;
    // FormatCondition.Borders 接受 xlLeft / Top / Right / Bottom，而不是 Range 的 xlEdge 索引。
    for edge in [-4131, -4160, -4152, -4107] {
        if !no_effect(&borders.item(edge.into())?.get("LineStyle")?) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn remove_system_rules(sheet: &Object, right: usize, last: usize) -> Result<bool> {
    if last < 3 {
        return Ok(false);
    }
    // 原生模板 StopIfTrue 为 false，旧 COM 创建的三条均为 true。
    // 按覆盖的不同规则种类识别模板组，种类相同时优先取排在用户规则之后的一组。
    let mut candidates = Vec::new();
    let mut kinds = [0u8; 2];
    let mut first = [usize::MAX; 2];
    for (a, b) in [(3, 3), (9, 10)] {
        let rules = sheet.area(3, a, last, b)?.prop("FormatConditions")?;
        for i in (1..=rules.number("Count")?).rev() {
            let rule = rules.object(
                "Item",
                DISPATCH_METHOD | DISPATCH_PROPERTYGET,
                &mut [(i as i32).into()],
            )?;
            if rule.number("Type")? != 2 {
                continue;
            }
            // 原模板是从第三行到原数据末行的单个矩形。单行表也按实际行数比较。
            let applies = rule.prop("AppliesTo")?;
            if applies.prop("Areas")?.number("Count")? != 1
                || applies.number("Row")? != 3
                || applies.number("Column")? != a
                || applies.prop("Rows")?.number("Count")? != last - 2
                || applies.prop("Columns")?.number("Count")? != b - a + 1
            {
                continue;
            }
            let expr = string_value(&rule.get("Formula1")?).unwrap_or_default();
            if system_formula(&expr, a, 3, right) && template_style(&rule, a, &expr)? {
                let stop = bool::try_from(&rule.get("StopIfTrue")?)
                    .map_err(|_| "无法读取条件格式停止标记")?;
                let index = usize::from(stop);
                kinds[index] |= if a == 9 {
                    4
                } else if expr.contains("INTEL") {
                    1
                } else {
                    2
                };
                first[index] = first[index].min(rule.number("Priority")?);
                candidates.push((rule, stop));
            }
        }
    }
    let rank = |i: usize| (kinds[i].count_ones(), first[i]);
    let stop = rank(1) > rank(0);
    for (rule, flag) in candidates {
        if flag == stop {
            rule.method("Delete")?;
        }
    }
    Ok(stop)
}
fn rebuild_main_table_features(sheet: &Object, end: usize, last: usize, stop: bool) -> Result<()> {
    let right = end - 19;
    if last > 2 {
        for (a, b, expr, color) in [
            (
                9,
                10,
                format!("=${}3=\"亏损预警\"", col(right + 10)),
                0x06009c,
            ),
            (3, 3, "=C3=\"INTEL\"".into(), 0x965430),
            (3, 3, "=C3=\"AMD\"".into(), 0x1159c6),
        ] {
            let rules = sheet.area(3, a, last, b)?.prop("FormatConditions")?;
            let add = || {
                rules.object(
                    "Add",
                    DISPATCH_METHOD,
                    &mut [2.into(), 1.into(), expr.as_str().into()],
                )
            };
            let mut rule = add()?;
            // WPS 可能按活动格偏移相对引用。只重建本次写歪的规则，
            // 以目标区域左上角重试，工作簿视图统一在保存前恢复。
            let matches = |rule: &Object| -> Result<bool> {
                Ok(string_value(&rule.get("Formula1")?).as_deref() == Some(expr.as_str()))
            };
            if !matches(&rule)? {
                rule.method("Delete")?;
                sheet.area(3, a, 3, a)?.method("Select")?;
                rule = add()?;
                if !matches(&rule)? {
                    return Err("条件格式引用位置异常，未替换原表。".into());
                }
            }
            rule.set("StopIfTrue", stop.into())?;
            rule.method("SetLastPriority")?;
            let font = rule.prop("Font")?;
            font.set("Bold", true.into())?;
            font.set("Color", color.into())?;
            if a == 9 {
                let fill = rule.prop("Interior")?;
                fill.set("Pattern", 1.into())?;
                fill.set("Color", 0xcec7ff.into())?
            }
        }
        let validation = sheet
            .area(3, right + 4, last, right + 4)?
            .prop("Validation")?;
        // 分期是唯一受控验证列。
        validation.method("Delete")?;
        validation.invoke(
            "Add",
            DISPATCH_METHOD,
            &mut [3.into(), 1.into(), 1.into(), "0,6,12,24".into()],
        )?;
        validation.set("ShowError", true.into())?;
    }
    // 不重置窗口冻结、用户分组或手动隐藏。隐藏六列内部键与基线。
    sheet
        .area(1, end - 5, 1, end)?
        .prop("EntireColumn")?
        .set("Hidden", true.into())
}

// End(xlUp) 会略过手动隐藏行。只分块回读名称和键的实值，忽略远处的格式和扩展内容。
fn last_main_row(sheet: &Object, key: usize, mut end: usize) -> Result<usize> {
    while end >= 3 {
        let start = end.saturating_sub(4095).max(3);
        let mut last = 0;
        for c in [6, key] {
            let values = matrix(&sheet.area(start, c, end, c)?, "Value2", end - start + 1, 1)?;
            if let Some(i) = values.iter().rposition(|row| !row[0].is_empty()) {
                last = last.max(start + i);
            }
        }
        if last != 0 {
            return Ok(last);
        }
        end = start - 1;
    }
    Ok(2)
}

pub(super) fn update_main_sheet(
    book: &Object,
    sheet: &Object,
    plan: &LiteWorkbookPlan,
    report: &mut SyncReport,
) -> Result<(
    Vec<String>,
    reference_guard::References,
    inplace::SelectionLimits,
)> {
    let used = sheet.prop("UsedRange")?;
    let n = used.number("Row")? + used.prop("Rows")?.number("Count")? - 1;
    let cols = used.number("Column")? + used.prop("Columns")?.number("Count")? - 1;
    let headers = matrix(&sheet.area(2, 1, 2, cols)?, "Value2", 1, cols)?;
    let old = inspect_controlled_layout(&headers[0])?;
    let main = &plan.main_sheet;
    let end = main.widths.len();
    let labels: Vec<_> = main.rows[1].iter().map(|v| v.text().to_string()).collect();
    let projected = inspect_controlled_layout(&labels)?;
    if projected.end != end || !projected.archived || !projected.addons || end + old.ext > 16384 {
        return Err("受控区计划列数异常".into());
    }
    let changes = ColumnChanges::new(&headers[0][..old.end], &labels);
    // 仅由公式引用补充保护行，扩展列内容在扫描旧行时单独判断。
    let mut protected = HashSet::new();
    let mut guard = reference_guard::References::snapshot(book, plan, old.end)?;
    guard.protect(&main.name, n, &changes.removed, &mut protected)?;
    let filter = sheet_filter::SheetFilter::take(sheet)?;
    // 扩展列及远处空白格式可能撑大 UsedRange，旧规则边界只看受控名称和配置键。
    let key = old.end - 5 + usize::from(!old.archived);
    let old_last = last_main_row(sheet, key, n)?;
    let stop = remove_system_rules(sheet, old.right, old_last)?;
    changes.apply(sheet, main, &old, report)?;
    let inventory = scan_existing_rows(sheet, n, end, old.ext, &protected)?;
    let (targets, last_live) = reconcile_and_mutate_rows(sheet, &inventory, plan, report)?;
    let last = targets.len() + 2;
    let moves = targets
        .iter()
        .enumerate()
        .filter_map(|(i, t)| t.old.map(|pos| (pos, i + 3)))
        .collect();
    guard.remap(&main.name, old.end, end, &moves);
    let baselines = write_main_sheet_blocks(sheet, main, targets, last_live, &changes.added)?;
    rebuild_main_table_features(sheet, end, last, stop)?;
    filter.restore(sheet, 2, last, end + old.ext, old.end, true, |c| {
        changes.map(c)
    })?;
    // 缩减的轴用同步后的边界约束选区。列边界包括仍保留的用户扩展列。
    let selection_limits = inplace::SelectionLimits {
        row: (last < old_last).then_some(last),
        column: (end < old.end).then_some(end + old.ext),
    };
    Ok((baselines, guard, selection_limits))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rules_and_optional_slots_follow_fields() {
        // 不把另一列、另一行或部分匹配的用户规则视作模板。
        assert!(system_formula(" = $bm3 = \"亏损预警\" ", 9, 3, 55));
        assert!(system_formula("=$C3=\"AMD\"", 3, 3, 55));
        for addr in ["$BM$3", "BM$3", "BM3"] {
            assert!(!system_formula(&format!("={addr}=\"亏损预警\""), 9, 3, 55));
        }
        for addr in ["$C$3", "C$3"] {
            assert!(!system_formula(&format!("={addr}=\"INTEL\""), 3, 3, 55));
        }
        assert!(!system_formula(" = $bm$3 = \"亏损预警\" ", 9, 3, 55));
        assert!(system_formula("c3=\"INTEL\"", 3, 3, 55));
        assert!(!system_formula("=C4=\"AMD\"", 3, 3, 55));
        assert!(!system_formula("=C3=\"AMD \"", 3, 3, 55));
        assert!(!system_formula("=$BM3=\"亏损预警\"", 9, 3, 61));
        let mut old = vec![String::new(); 54];
        old.extend(["扩展配件1", "扩展配件2", "成本"].map(String::from));
        let mut new = old[..54].to_vec();
        new.extend(["配件6", "配件7", "扩展配件1", "成本"].map(String::from));
        let changes = ColumnChanges::new(&old, &new);
        assert_eq!(spans(&changes.added), [(55, 56)]);
        assert_eq!(changes.map(55), Ok(57));
        assert!(changes.map(56).is_err());
        assert_eq!(changes.map(58), Ok(59));
    }

    #[test]
    fn formula_parity_with_js() {
        // 实际调用同源生成器，逐字符核验行重排时的 14 条公式和绝对引用。
        let js = r#"import {fixture} from './tests/fixtures/lite-workbook-sample.mjs';
            import {buildLiteWorkbookModel} from './public/workbench/lite-maintenance-workbook.js';
            const input=fixture('intel');input.configs[7].productId='~?*';
            const rows=plan=>buildLiteWorkbookModel({...input,plan}).sheets[0].xml.rows.map(r=>r.values.map(c=>c?.expr??null));
            console.log(JSON.stringify([rows(false),rows(true)]));"#;
        let output = std::process::Command::new("node")
            .args(["--input-type=module", "-e", js])
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let [expected, template]: [Vec<Vec<Option<String>>>; 2] =
            serde_json::from_slice(&output.stdout).unwrap();
        let n = template.len() - 2;
        for (i, row) in template.into_iter().enumerate() {
            let mut actual: Row = row
                .into_iter()
                .map(|f| f.map(Cell::Formula).unwrap_or_default())
                .collect();
            build_main_row_formulas(&mut actual, i + 1, n);
            for (c, cell) in actual.iter().enumerate() {
                if let Cell::Formula(formula) = cell {
                    assert_eq!(expected[i][c].as_ref(), Some(formula));
                }
            }
        }
    }
}
