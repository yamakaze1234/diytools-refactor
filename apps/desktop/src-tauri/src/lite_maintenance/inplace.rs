//! 只在绑定表的本次副本上刷新七张受控表，绝不删除或替换已有 Worksheet。
use super::super::xlsb_reader::AuxFormats;
use super::{com_array::*, *};
use std::collections::HashMap;
fn ensure_controlled_sheets(
    book: &Object,
    plan: &LiteWorkbookPlan,
    report: &mut SyncReport,
) -> Result<(Object, HashSet<String>)> {
    let sheets = book.prop("Sheets")?;
    let mut names = HashSet::new();
    for i in 1..=sheets.number("Count")? {
        let name = string_value(&sheets.item((i as i32).into())?.get("Name")?)
            .ok_or("读取工作表名失败")?;
        if name != plan.main_sheet.name && !plan.aux().iter().any(|s| s.name == name) {
            report.preserved_extra_sheets.push(name.clone())
        }
        names.insert(name);
    }
    let worksheets = book.prop("Worksheets")?;
    for target in plan.aux() {
        if !names.contains(&target.name) {
            let added = worksheets.object("Add", DISPATCH_METHOD, &mut [])?;
            added.set("Name", target.name.as_str().into())?;
        }
    }
    Ok((worksheets, names))
}
// 按相同预设的连续行批量操作。行高单独判断，预设一个格不妨碍同一行其余新格。
fn seed_aux_rows(
    sheet: &Object,
    model: &AuxTableSheetPlan,
    text: &[usize],
    preset: &AuxFormats,
) -> Result<()> {
    let last = model.rows.len();
    let n = model.widths.len();
    let flags = |r: usize| {
        preset
            .rows
            .get(r - 1)
            .copied()
            .unwrap_or((preset.columns, false))
    };
    // 旧尾行之前也可能有空洞。跳过有内容或已有预设的格子。
    let mut top = 1;
    while top <= last {
        let (mask, keep_height) = flags(top);
        let mut bottom = top;
        while bottom < last && flags(bottom + 1) == (mask, keep_height) {
            bottom += 1
        }
        if !keep_height {
            sheet.area(top, 1, bottom, n)?.set("RowHeight", 20.into())?;
        }
        let blank = |c: usize| mask & (1u32 << (c - 1)) == 0;
        let mut c = 1;
        while c <= n {
            if !blank(c) {
                c += 1;
                continue;
            }
            let first = c;
            while c < n && blank(c + 1) {
                c += 1
            }
            basic_style(&sheet.area(top, first, bottom, c)?)?;
            c += 1;
        }
        for &c in text {
            if blank(c) {
                sheet
                    .area(top, c, bottom, c)?
                    .set("NumberFormat", "@".into())?;
            }
        }
        if model.name == "店铺参数" && top <= 19 && bottom >= 19 && blank(2) {
            sheet.area(19, 2, 19, 2)?.set("NumberFormat", "@".into())?;
        }
        if model.name == "加购明细" && bottom > 1 && blank(9) {
            sheet
                .area(top.max(2), 9, bottom, 9)?
                .set("NumberFormat", "#,##0.00".into())?;
        }
        top = bottom + 1;
    }
    Ok(())
}
fn refresh_aux(
    sheet: &Object,
    model: &AuxTableSheetPlan,
    fresh: bool,
    preset: &AuxFormats,
) -> Result<()> {
    let (rows, n) = (&model.rows, model.widths.len());
    let last = rows.len();
    let kind = model.name.as_str();
    let filter = sheet_filter::SheetFilter::take(sheet)?;
    // 格式和批注可能延伸到末尾之外。只查受控列的内容边界，扩展列不参与清尾。
    if fresh {
        set_widths(sheet, &model.widths)?;
    } else if preset.last_content > last {
        sheet
            .area(last + 1, 1, preset.last_content, n)?
            .method("ClearContents")?;
    }
    let (text, blocks): (&[usize], &[(usize, usize, bool)]) = match kind {
        "配件成本库" => (
            &[1, 2, 3, 4],
            &[(1, 6, false), (7, 7, true), (8, 9, false), (10, 10, true)],
        ),
        "成本明细" => (
            &[9, 10, 11, 12, 13],
            &[
                (1, 1, false),
                (2, 3, true),
                (4, 4, false),
                (5, 6, true),
                (7, 13, false),
                (14, 14, true),
            ],
        ),
        "加购明细" => (
            &[1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 14, 15, 17],
            &[(1, 19, false)],
        ),
        "禁止编辑" => (&[7, 9], &[(1, 9, false)]),
        "同步记录与使用说明" => (&[1, 2], &[(1, 2, false)]),
        _ => (&[1], &[(1, 2, false)]),
    };
    seed_aux_rows(sheet, model, text, preset)?;
    for &(first, end, formula) in blocks {
        write_block(sheet, 1, rows, first, end, formula)?;
    }
    if fresh && kind != "禁止编辑" {
        header(&sheet.area(1, 1, 1, n)?, rgb_to_excel_color(47, 84, 120))?;
    }
    filter.restore(
        sheet,
        1,
        last,
        n,
        n,
        fresh && matches!(kind, "配件成本库" | "加购明细"),
        Ok,
    )?;
    // 只对机器读取页强制隐藏，保留用户主动隐藏的其他页。
    if matches!(kind, "成本明细" | "禁止编辑")
        && i32::try_from(&sheet.get("Visible")?).unwrap_or(-1) == -1
    {
        sheet.set("Visible", 0.into())?;
    }
    Ok(())
}

fn refresh_pivots(book: &Object) -> Result<()> {
    let caches = book.object("PivotCaches", DISPATCH_METHOD, &mut [])?;
    for i in 1..=caches.number("Count")? {
        let cache = caches.item((i as i32).into())?;
        if cache.number("SourceType")? == 1 {
            let _ = cache.method("Refresh");
        }
    }
    Ok(())
}

pub(super) fn update(
    book: &Object,
    plan: &LiteWorkbookPlan,
    presets: &HashMap<String, AuxFormats>,
) -> Result<(SyncReport, reference_guard::References)> {
    let mut report = SyncReport::default();
    let (sheets, existing) = ensure_controlled_sheets(book, plan, &mut report)?;
    let main = &plan.main_sheet;
    let sheet = sheets.item(main.name.as_str().into())?;
    sheet.method("Activate")?;
    // 在任何整行、整列操作及辅助页刷新前记录原引用。
    let (baselines, guard) =
        main_sheet_inplace::update_main_sheet(book, &sheet, plan, &mut report)?;
    for model in plan.aux() {
        let page = sheets.item(model.name.as_str().into())?;
        refresh_aux(
            &page,
            model,
            !existing.contains(&model.name),
            presets.get(&model.name).unwrap_or(&AuxFormats::default()),
        )
        .map_err(|e| format!("刷新「{}」失败：{e}", model.name))?;
    }
    let settings = sheets.item("店铺参数".into())?;
    settings
        .area(17, 2, 17, 2)?
        .set("Value2", (baselines.len() as i32).into())?;
    let digest =
        super::super::xlsb_reader::baseline_digest(baselines.iter().map(|s| s.as_str()).collect());
    settings
        .area(19, 2, 19, 2)?
        .set("Value2", format!("'{digest}").as_str().into())?;
    let _ = refresh_pivots(book);
    Ok((report, guard))
}
