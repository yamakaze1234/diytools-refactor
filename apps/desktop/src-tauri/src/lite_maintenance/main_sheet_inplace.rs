//! 主表只覆盖工作台拥有的列。列移位、行插入、迁移均交给 Excel，保留原生引用、批注和格式。
use super::{com_array::*, *};
use PlanCellValue::{self as Cell, Empty, Num, Str};
use std::collections::{BTreeMap, HashMap};
const ARCHIVED: &str = "已归档(保留备注)";
const SEPARATOR: &str = "已归档／待核对";
use super::super::xlsb_reader::{ControlledLayout, inspect_controlled_layout};
fn sync_controlled_columns(
    sheet: &Object,
    old: &ControlledLayout,
    cols: usize,
    report: &mut SyncReport,
) -> Result<()> {
    sheet.set("AutoFilterMode", false.into())?;
    let columns = sheet.area(1, 1, 1, old.end)?.prop("EntireColumn")?;
    columns.method("ClearOutline")?;
    columns.set("Hidden", false.into())?;
    columns.prop("FormatConditions")?.method("Delete")?;
    columns.prop("Validation")?.method("Delete")?;
    let change = |start: usize, count: usize, insert: bool| -> Result<()> {
        sheet
            .area(1, start, 1, start + count - 1)?
            .prop("EntireColumn")?
            .invoke(
                if insert { "Insert" } else { "Delete" },
                DISPATCH_METHOD,
                &mut [(if insert { -4161 } else { -4159 }).into()],
            )
            .map(drop)
    };
    // 先从右向左补齐旧表尾列，避免改变后续列操作使用的旧坐标。
    if !old.archived {
        change(old.end + 1, 1, true)?
    }
    if !old.addons {
        change(old.right + 11, 3, true)?
    }
    let new_right = cols - 19;
    report.user_columns = old.ext;
    if old.right < new_right {
        report.bom_added = new_right - old.right;
        change(old.right, report.bom_added, true)?
    }
    if old.right > new_right {
        report.bom_removed = old.right - new_right;
        change(new_right, report.bom_removed, false)?
    }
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
// 必须先检查旧坐标。先删列再枚举会漏掉失去宿主单元格的传统批注。
fn protected_rows(
    sheet: &Object,
    threads: &HashSet<usize>,
    old_right: usize,
    new_right: usize,
) -> Result<HashSet<usize>> {
    let mut protected = threads.clone();
    for name in ["Comments", "CommentsThreaded"] {
        let collection = match sheet.prop(name) {
            Ok(v) => v,
            Err(e)
                if name == "CommentsThreaded"
                    && (e.contains("0x80020006")
                        || e.contains("不支持")
                        || e.contains("not support")) =>
            {
                continue;
            }
            Err(e) => return Err(e),
        };
        for i in 1..=collection.number("Count")? {
            let comment = collection.object(
                "Item",
                DISPATCH_METHOD | DISPATCH_PROPERTYGET,
                &mut [(i as i32).into()],
            )?;
            let parent = comment.prop("Parent")?;
            let column = parent.number("Column")?;
            let row = parent.number("Row")?;
            if (new_right..old_right).contains(&column) {
                return Err(format!(
                    "待收回的 BOM 列 {}{} 含批注，请先将批注移至右侧扩展列，原表未改动。",
                    col(column),
                    row
                ));
            }
            protected.insert(row);
        }
    }
    Ok(protected)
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
    let batch = (200000 / (extra + 14)).clamp(1, 4096);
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
// 先生成目标顺序，再用原生整行操作落实。手排的在售行不参与重排。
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
        if key.is_empty() || planned.insert(key, i).is_some() {
            return Err("计划中配置键为空或重复".into());
        }
    }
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
    // 成段迁移，整行剪切插入让 Excel 跟踪批注、跨工作表引用和用户公式。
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
        sheet
            .area(start + 3, 1, i + 2, end)?
            .prop("Interior")?
            .set("ColorIndex", (-4142).into())?;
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

fn write_main_sheet_blocks(
    sheet: &Object,
    main: &MainSheetPlan,
    targets: Vec<Target>,
    last_live: usize,
) -> Result<Vec<String>> {
    let end = main.widths.len();
    let right = end - 19;
    set_widths(sheet, &main.widths)?;
    let merged = sheet.area(1, 7, 1, 12)?;
    merged.method("UnMerge")?;
    let head = sheet.area(1, 1, 2, end)?;
    head.set("NumberFormat", "General".into())?;
    write_block(sheet, 1, &main.rows[..2], 1, end, false)?;
    merged.method("Merge")?;
    let title = sheet.area(1, 1, 1, end - 6)?;
    title.set("RowHeight", 27.into())?;
    title.prop("Interior")?.set("Color", 0xd9d9d9.into())?;
    sheet
        .area(1, 6, 1, 6)?
        .prop("Interior")?
        .set("Color", 0x00c0ff.into())?;
    sheet.area(2, 1, 2, end)?.set("RowHeight", 29.into())?;
    for (a, b, color) in [
        (1, 6, 0x78542f),
        (7, 11, 0x784830),
        (12, 12, 0x695f4e),
        (13, right - 1, 0x808080),
        (right, right + 10, 0xa6a6a6),
        (right + 4, right + 4, 0x00ffff),
        (right + 8, right + 8, 0xcc00cc),
        (right + 9, right + 10, 0xc47244),
        (right + 11, end, 0x595959),
    ] {
        header(&sheet.area(2, a, 2, b)?, color)?;
    }
    sheet
        .area(2, right + 4, 2, right + 4)?
        .prop("Font")?
        .set("Color", 255.into())?;
    for c in (13..right).step_by(3) {
        sheet
            .area(2, c, 2, c)?
            .prop("Interior")?
            .set("Color", rgb_to_excel_color(0, 176, 240).into())?;
    }
    let last = targets.len() + 2;
    if last == 2 {
        return Ok(vec![]);
    }
    let area = sheet.area(3, 1, last, end)?;
    area.set("RowHeight", 19.5.into())?;
    area.set("NumberFormat", "General".into())?;
    area.set("HorizontalAlignment", (-4108).into())?;
    area.set("VerticalAlignment", (-4108).into())?;
    let font = area.prop("Font")?;
    font.set("Name", "微软雅黑".into())?;
    font.set("Size", 10.into())?;
    let border = area.prop("Borders")?;
    border.set("LineStyle", 1.into())?;
    border.set("Weight", 2.into())?;
    border.set("Color", 0xbfbfbf.into())?;
    for (a, b, fmt) in [
        (4, 5, "@"),
        (6, 6, "@"),
        (7, 10, "#,##0"),
        (11, 11, "0.00%"),
        (right, right + 2, "#,##0"),
        (right + 3, right + 3, "0.00##%"),
        (right + 5, right + 5, "0.00##%"),
        (right + 6, right + 6, "#,##0"),
        (right + 7, right + 7, "0.00%"),
        (right + 8, right + 9, "#,##0"),
        (right + 12, end - 3, "@"),
        (end - 2, end - 2, "#,##0.00"),
        (end - 1, end, "@"),
    ] {
        sheet.area(3, a, last, b)?.set("NumberFormat", fmt.into())?;
    }
    for c in (13..right).step_by(3) {
        sheet
            .area(3, c, last, c + 1)?
            .set("NumberFormat", "@".into())?
    }
    let mut baselines = Vec::new();
    let mut rows = Vec::new();
    for (i, target) in targets.into_iter().enumerate() {
        let mut row = target.cells;
        if row.len() == end {
            build_main_row_formulas(&mut row, i + 3, last_live);
            baselines.push(row[end - 2].text().to_owned());
        } else {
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

fn rebuild_main_table_features(
    book: &Object,
    sheet: &Object,
    end: usize,
    last: usize,
    extra: usize,
) -> Result<()> {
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
            let rule = rules.object(
                "Add",
                DISPATCH_METHOD,
                &mut [2.into(), 1.into(), expr.as_str().into()],
            )?;
            let font = rule.prop("Font")?;
            font.set("Bold", true.into())?;
            font.set("Color", color.into())?;
            if a == 9 {
                rule.prop("Interior")?.set("Color", 0xcec7ff.into())?
            }
        }
        let validation = sheet
            .area(3, right + 4, last, right + 4)?
            .prop("Validation")?;
        validation.invoke(
            "Add",
            DISPATCH_METHOD,
            &mut [3.into(), 1.into(), 1.into(), "0,6,12,24".into()],
        )?;
        validation.set("ShowError", true.into())?;
    }
    sheet
        .prop("Outline")?
        .set("SummaryColumn", (-4131).into())?;
    for (first, last) in [(13, right - 1), (right + 11, right + 13)] {
        let columns = sheet.area(1, first, 1, last)?.prop("EntireColumn")?;
        columns.method("Group")?;
        columns.set("Hidden", true.into())?;
    }
    sheet
        .area(1, end - 5, 1, end)?
        .prop("EntireColumn")?
        .set("Hidden", true.into())?;
    sheet.area(2, 1, last, end + extra)?.method("AutoFilter")?;
    let window = book.prop("Windows")?.item(1.into())?;
    window.set("FreezePanes", false.into())?;
    window.set("SplitColumn", 6.into())?;
    window.set("SplitRow", 2.into())?;
    window.set("FreezePanes", true.into())
}

pub(super) fn update_main_sheet(
    book: &Object,
    sheet: &Object,
    plan: &LiteWorkbookPlan,
    report: &mut SyncReport,
) -> Result<(Vec<String>, reference_guard::References)> {
    let used = sheet.prop("UsedRange")?;
    let n = used.number("Row")? + used.prop("Rows")?.number("Count")? - 1;
    let cols = used.number("Column")? + used.prop("Columns")?.number("Count")? - 1;
    let headers = matrix(&sheet.area(2, 1, 2, cols)?, "Value2", 1, cols)?;
    let old = inspect_controlled_layout(&headers[0])?;
    let main = &plan.main_sheet;
    let end = main.widths.len();
    let projected = inspect_controlled_layout(
        &main.rows[1]
            .iter()
            .map(|v| v.text().to_string())
            .collect::<Vec<_>>(),
    )?;
    if projected.end != end || !projected.archived || !projected.addons || end + old.ext > 16384 {
        return Err("受控区计划列数异常".into());
    }
    let mut protected = protected_rows(sheet, &plan.thread_rows, old.right, projected.right)?;
    let mut guard = reference_guard::References::snapshot(book, plan, old.end)?;
    guard.protect(&main.name, n, projected.right, old.right, &mut protected)?;
    sync_controlled_columns(sheet, &old, end, report)?;
    let inventory = scan_existing_rows(sheet, n, end, old.ext, &protected)?;
    let (targets, last_live) = reconcile_and_mutate_rows(sheet, &inventory, plan, report)?;
    let last = targets.len() + 2;
    for (i, target) in targets.iter().enumerate() {
        if let Some(pos) = target.old.filter(|p| plan.thread_rows.contains(p)) {
            report.thread_moves.insert(pos, i + 3);
        }
    }
    let moves = targets
        .iter()
        .enumerate()
        .filter_map(|(i, t)| t.old.map(|pos| (pos, i + 3)))
        .collect();
    guard.remap(&main.name, old.end, end, &moves);
    let baselines = write_main_sheet_blocks(sheet, main, targets, last_live)?;
    rebuild_main_table_features(book, sheet, end, last, old.ext)?;
    Ok((baselines, guard))
}

#[cfg(test)]
mod tests {
    use super::*;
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
