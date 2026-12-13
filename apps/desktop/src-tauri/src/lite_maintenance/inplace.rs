//! 只在绑定表的本次副本上刷新七张受控表，绝不删除或替换已有 Worksheet。
use super::{com_array::*, *};
fn ensure_controlled_sheets(
    book: &Object,
    plan: &LiteWorkbookPlan,
    report: &mut SyncReport,
) -> Result<Object> {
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
    Ok(worksheets)
}
fn refresh_aux(sheet: &Object, model: &AuxTableSheetPlan) -> Result<()> {
    let (rows, n) = (&model.rows, model.widths.len());
    let last = rows.len();
    let kind = model.name.as_str();
    sheet.set("AutoFilterMode", false.into())?;
    sheet.prop("UsedRange")?.method("Clear")?;
    set_widths(sheet, &model.widths)?;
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
    for &c in text {
        sheet.area(1, c, last, c)?.set("NumberFormat", "@".into())?;
    }
    // 纯数字摘要同样必须按文本保存，禁止 Excel 将其转换成科学计数值。
    if kind == "店铺参数" {
        sheet.area(19, 2, 19, 2)?.set("NumberFormat", "@".into())?;
    }
    if kind == "加购明细" && last > 1 {
        sheet
            .area(2, 9, last, 9)?
            .set("NumberFormat", "#,##0.00".into())?
    }
    for &(first, end, formula) in blocks {
        write_block(sheet, 1, rows, first, end, formula)?;
    }
    if kind != "禁止编辑" {
        header(&sheet.area(1, 1, 1, n)?, rgb_to_excel_color(47, 84, 120))?;
    }
    if matches!(kind, "配件成本库" | "加购明细") {
        sheet.area(1, 1, last, n)?.method("AutoFilter")?
    }
    sheet.set(
        "Visible",
        (if matches!(kind, "成本明细" | "禁止编辑") {
            0
        } else {
            -1
        })
        .into(),
    )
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
) -> Result<(SyncReport, reference_guard::References)> {
    let mut report = SyncReport::default();
    let sheets = ensure_controlled_sheets(book, plan, &mut report)?;
    let main = &plan.main_sheet;
    let sheet = sheets.item(main.name.as_str().into())?;
    sheet.method("Activate")?;
    // 在任何整行、整列操作及辅助页刷新前记录原引用。
    let (baselines, guard) =
        main_sheet_inplace::update_main_sheet(book, &sheet, plan, &mut report)?;
    for model in plan.aux() {
        let page = sheets.item(model.name.as_str().into())?;
        refresh_aux(&page, model).map_err(|e| format!("刷新「{}」失败：{e}", model.name))?;
    }
    let settings = sheets.item("店铺参数".into())?;
    settings
        .area(17, 2, 17, 2)?
        .set("Value2", (baselines.len() as i32).into())?;
    let digest =
        super::super::xlsb_reader::baseline_digest(baselines.iter().map(|s| s.as_str()).collect());
    settings
        .area(19, 2, 19, 2)?
        .set("Value2", digest.as_str().into())?;
    let _ = refresh_pivots(book);
    Ok((report, guard))
}
