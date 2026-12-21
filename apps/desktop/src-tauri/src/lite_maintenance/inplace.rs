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
// 将相同操作的离散区域打包给 Excel。地址按 240 字符分批，避开 Range 的长度限制。
// 这里只合并格式操作，绝不向多区域 Range 赋二维数据。
#[derive(Default)]
struct StyleBatch(String);
impl StyleBatch {
    fn add(
        &mut self,
        sheet: &Object,
        address: String,
        apply: fn(&Object) -> Result<()>,
    ) -> Result<()> {
        if self.0.len() + address.len() + 1 > 240 {
            self.flush(sheet, apply)?;
        }
        if !self.0.is_empty() {
            self.0.push(',');
        }
        self.0.push_str(&address);
        Ok(())
    }
    fn flush(&mut self, sheet: &Object, apply: fn(&Object) -> Result<()>) -> Result<()> {
        if !self.0.is_empty() {
            let format = |address: &str| {
                let range = sheet.object("Range", DISPATCH_PROPERTYGET, &mut [address.into()])?;
                apply(&range)
            };
            // 部分 Excel 版本不接受离散区域。只对同一批空格重放相同格式，单段错误仍上报。
            if !self.0.contains(',') {
                format(&self.0)?;
            } else if format(&self.0).is_err() {
                for address in self.0.split(',') {
                    format(address)?;
                }
            }
            self.0.clear();
        }
        Ok(())
    }
}
fn as_text(area: &Object) -> Result<()> {
    area.set("NumberFormat", "@".into())
}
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
    let mut styles = StyleBatch::default();
    let mut texts = StyleBatch::default();
    let mut prices = StyleBatch::default();
    let price = |area: &Object| area.set("NumberFormat", "#,##0.00".into());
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
            styles.add(
                sheet,
                format!("{}{top}:{}{bottom}", col(first), col(c)),
                basic_style,
            )?;
            c += 1;
        }
        // 先应用基础样式再设置数字格式，避免 Normal 覆盖文本编号。
        top = bottom + 1;
    }
    styles.flush(sheet, basic_style)?;
    let mut top = 1;
    while top <= last {
        let (mask, _) = flags(top);
        let mut bottom = top;
        while bottom < last && flags(bottom + 1).0 == mask {
            bottom += 1;
        }
        let blank = |c: usize| mask & (1u32 << (c - 1)) == 0;
        for &c in text {
            if blank(c) {
                let letter = col(c);
                texts.add(sheet, format!("{letter}{top}:{letter}{bottom}"), as_text)?;
            }
        }
        if model.name == "店铺参数" && top <= 19 && bottom >= 19 && blank(2) {
            texts.add(sheet, "B19".to_string(), as_text)?;
        }
        if model.name == "加购明细" && bottom > 1 && blank(9) {
            prices.add(sheet, format!("I{}:I{bottom}", top.max(2)), price)?;
        }
        top = bottom + 1;
    }
    texts.flush(sheet, as_text)?;
    prices.flush(sheet, price)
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
    // 格式可能延伸到末尾之外。只查受控列的内容边界，扩展列不参与清尾。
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
) -> Result<(SyncReport, reference_guard::References, SelectionLimits)> {
    let mut report = SyncReport::default();
    let (sheets, existing) = ensure_controlled_sheets(book, plan, &mut report)?;
    let main = &plan.main_sheet;
    let sheet = sheets.item(main.name.as_str().into())?;
    sheet.method("Activate")?;
    // 在任何整行、整列操作及辅助页刷新前记录原引用。
    let (baselines, guard, selection_limits) =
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
    Ok((report, guard, selection_limits))
}

#[derive(Default)]
pub(super) struct SelectionLimits {
    pub(super) row: Option<usize>,
    pub(super) column: Option<usize>,
}

#[derive(Clone, Copy)]
struct CellPosition {
    row: usize,
    column: usize,
}

impl CellPosition {
    fn read(range: &Object) -> Result<Self> {
        Ok(Self {
            row: range.number("Row")?,
            column: range.number("Column")?,
        })
    }

    fn bounded(self, limits: &SelectionLimits) -> Self {
        Self {
            row: self.row.min(limits.row.unwrap_or(self.row)),
            column: self.column.min(limits.column.unwrap_or(self.column)),
        }
    }
}

struct RangeSelection {
    first: CellPosition,
    last: CellPosition,
    active: Option<CellPosition>,
}

impl RangeSelection {
    fn capture(app: &Object) -> Result<Self> {
        let selection = app.prop("Selection")?;
        // 图形、图表等对象和多区域选区没有单一可重建的矩形，保留原活动页即可。
        if selection.prop("Areas")?.number("Count")? != 1 {
            return Err("选区不是单一矩形".into());
        }
        let first = CellPosition::read(&selection)?;
        let last = CellPosition {
            row: first.row + selection.prop("Rows")?.number("Count")? - 1,
            column: first.column + selection.prop("Columns")?.number("Count")? - 1,
        };
        let active = app
            .prop("ActiveCell")
            .and_then(|r| CellPosition::read(&r))
            .ok();
        Ok(Self {
            first,
            last,
            active: active.filter(|cell| {
                (first.row..=last.row).contains(&cell.row)
                    && (first.column..=last.column).contains(&cell.column)
            }),
        })
    }

    fn restore(self, sheet: &Object, limits: &SelectionLimits) -> Result<()> {
        // 同步后按原坐标恢复，缩减时夹到有效边界。保存坐标可避开 COM Range 随行列删除漂移。
        let first = self.first.bounded(limits);
        let last = self.last.bounded(limits);
        sheet
            .area(first.row, first.column, last.row, last.column)?
            .method("Select")?;
        if let Some(cell) = self.active {
            // Activate 只移动矩形内的活动格。再次 Select 会把多格选区缩成一格。
            let cell = cell.bounded(limits);
            sheet
                .area(cell.row, cell.column, cell.row, cell.column)?
                .method("Activate")?;
        }
        Ok(())
    }
}

pub(super) struct SheetCursor {
    sheet: Object,
    selection: Option<RangeSelection>,
}

impl SheetCursor {
    pub(super) fn capture(app: &Object) -> Option<Self> {
        Some(Self {
            sheet: app.prop("ActiveSheet").ok()?,
            selection: RangeSelection::capture(app).ok(),
        })
    }

    pub(super) fn restore(self, main: &str, limits: SelectionLimits) {
        // 恢复视图属于尽力操作。原页无法激活时不在别的页应用它的选区。
        if self.sheet.method("Activate").is_err() {
            return;
        }
        if let Some(selection) = self.selection {
            let name = self.sheet.get("Name").ok().and_then(|v| string_value(&v));
            let limits = if name.as_deref() == Some(main) {
                limits
            } else {
                SelectionLimits::default()
            };
            let _ = selection.restore(&self.sheet, &limits);
        }
    }
}
