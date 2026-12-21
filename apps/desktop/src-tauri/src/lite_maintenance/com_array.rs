//! 独立 STA 内按列主序构造 Excel 的二维 VARIANT。由外层 VARIANT 统一释放数组及 BSTR。
use super::*;
use windows::Win32::System::{
    Com::SAFEARRAYBOUND,
    Ole::{SafeArrayAccessData, SafeArrayCreate, SafeArrayUnaccessData},
    Variant::VARENUM,
};
pub(super) const fn rgb_to_excel_color(r: u8, g: u8, b: u8) -> i32 {
    (r as i32) | ((g as i32) << 8) | ((b as i32) << 16)
}
pub(super) fn col(mut n: usize) -> String {
    let mut s = String::new();
    while n > 0 {
        n -= 1;
        s.insert(0, (b'A' + (n % 26) as u8) as char);
        n /= 26;
    }
    s
}
impl Object {
    pub(super) fn prop(&self, name: &str) -> Result<Object> {
        self.object(name, DISPATCH_PROPERTYGET, &mut [])
    }
    pub(super) fn item(&self, index: VARIANT) -> Result<Object> {
        self.object("Item", DISPATCH_PROPERTYGET, &mut [index])
    }
    pub(super) fn number(&self, name: &str) -> Result<usize> {
        i32::try_from(&self.get(name)?)
            .map(|n| n as usize)
            .map_err(|_| format!("无法读取 Excel {name}"))
    }
    pub(super) fn area(&self, r: usize, c: usize, end: usize, last: usize) -> Result<Object> {
        let a = format!("{}{}:{}{}", col(c), r, col(last), end);
        self.object("Range", DISPATCH_PROPERTYGET, &mut [a.as_str().into()])
            .map_err(|e| format!("{a}: {e}"))
    }
    pub(super) fn method(&self, name: &str) -> Result<()> {
        self.invoke(name, DISPATCH_METHOD, &mut []).map(drop)
    }
}
struct SafeArray2D(VARIANT);
impl SafeArray2D {
    fn new(rows: usize, cols: usize, cell: impl Fn(usize, usize) -> VARIANT) -> Result<Self> {
        let bounds = [rows, cols].map(|n| SAFEARRAYBOUND {
            cElements: n as u32,
            lLbound: 1,
        });
        unsafe {
            let a = SafeArrayCreate(VT_VARIANT, 2, bounds.as_ptr());
            if a.is_null() {
                return Err("无法分配维护表写入矩阵".into());
            }
            let mut v = VARIANT::default();
            let inner = &mut *v.Anonymous.Anonymous;
            inner.vt = VARENUM(VT_ARRAY.0 | VT_VARIANT.0);
            inner.Anonymous.parray = a;
            let mut raw = std::ptr::null_mut();
            SafeArrayAccessData(a, &mut raw).map_err(|e| e.to_string())?;
            // 整段内存由 Excel SAFEARRAY 分配，每个槽位只初始化一次。
            for c in 0..cols {
                for r in 0..rows {
                    raw.cast::<VARIANT>().add(c * rows + r).write(cell(r, c));
                }
            }
            SafeArrayUnaccessData(a).map_err(|e| e.to_string())?;
            Ok(Self(v))
        }
    }
}
fn value(v: &PlanCellValue, formula: bool) -> VARIANT {
    match v {
        PlanCellValue::Empty => VARIANT::default(),
        PlanCellValue::Bool(x) => (*x).into(),
        PlanCellValue::Num(x) => (*x).into(),
        PlanCellValue::Str(x) if x.is_empty() => VARIANT::default(),
        // 引号前缀防止混合数值列把文本解释成数字或公式，Excel 不把前缀存入 Value2。
        PlanCellValue::Str(x) => format!("'{x}").as_str().into(),
        PlanCellValue::Formula(expr) if formula => format!("={expr}").as_str().into(),
        PlanCellValue::Formula(_) => VARIANT::default(),
    }
}
// 文本格式的公式单元格会被 Excel 当作字面量。仅暂时切换这些区域，
// 混合格式二分定位，整块同格式只需一次查询。写入后恢复用户数字格式。
fn unlock_formula_cells(
    sheet: &Object,
    top: usize,
    left: usize,
    bottom: usize,
    right: usize,
    restore: &mut Vec<Object>,
) -> Result<()> {
    let range = sheet.area(top, left, bottom, right)?;
    if let Some(fmt) = string_value(&range.get("NumberFormat")?) {
        if fmt == "@" {
            range.set("NumberFormat", "General".into())?;
            restore.push(range);
        }
    } else if left < right {
        let mid = (left + right) / 2;
        unlock_formula_cells(sheet, top, left, bottom, mid, restore)?;
        unlock_formula_cells(sheet, top, mid + 1, bottom, right, restore)?;
    } else if top < bottom {
        let mid = (top + bottom) / 2;
        unlock_formula_cells(sheet, top, left, mid, right, restore)?;
        unlock_formula_cells(sheet, mid + 1, left, bottom, right, restore)?;
    }
    Ok(())
}
pub(super) fn write_block(
    sheet: &Object,
    start: usize,
    rows: &[Row],
    first: usize,
    last: usize,
    formula: bool,
) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let range = sheet.area(start, first, start + rows.len() - 1, last)?;
    let build = || {
        SafeArray2D::new(rows.len(), last - first + 1, |r, c| {
            rows[r]
                .get(c + first - 1)
                .map_or_else(VARIANT::default, |v| value(v, formula))
        })
    };
    let data = build()?.0;
    let mut restore = Vec::new();
    if formula {
        // 主表的公式块仅含公式和空格。先整块写，按实际公式数验证 Excel 是否
        // 把公式误存为文本。若不符或无法核实，仍走原来的逐段格式保护路径。
        if start == 3 && rows.len() > 1 {
            let expected = rows
                .iter()
                .flat_map(|row| row.iter().take(last).skip(first - 1))
                .filter(|v| matches!(v, PlanCellValue::Formula(_)))
                .count();
            if expected > 0 && range.set("Formula2", data.clone()).is_ok() {
                let count = range.object("SpecialCells", DISPATCH_METHOD, &mut [(-4123).into()]);
                if count.and_then(|cells| cells.number("Count")).ok() == Some(expected) {
                    return Ok(());
                }
            }
        }
        unlock_formula_cells(
            sheet,
            start,
            first,
            start + rows.len() - 1,
            last,
            &mut restore,
        )?;
        if range.set("Formula2", data).is_err() {
            range.set("Formula", build()?.0)?;
        }
    } else {
        range.set("Value2", data)?;
        // 编号非文本待核对时，只恢复投影中的常量公式，禁止读取或执行原表公式。
        for (i, row) in rows.iter().enumerate() {
            for j in first..=last {
                if let Some(v @ PlanCellValue::Formula(_)) = row.get(j - 1) {
                    let cell = sheet.area(start + i, j, start + i, j)?;
                    unlock_formula_cells(sheet, start + i, j, start + i, j, &mut restore)?;
                    cell.set("Formula", value(v, true))?;
                }
            }
        }
    }
    for cell in restore {
        cell.set("NumberFormat", "@".into())?;
    }
    Ok(())
}
// 主表和辅助表新增区域共用普通数据样式，不复制已有行。
pub(super) fn basic_style(area: &Object) -> Result<()> {
    area.set("Style", "Normal".into())?;
    area.set("HorizontalAlignment", (-4108).into())?;
    area.set("VerticalAlignment", (-4108).into())?;
    let font = area.prop("Font")?;
    font.set("Name", "微软雅黑".into())?;
    font.set("Size", 10.into())?;
    let border = area.prop("Borders")?;
    border.set("LineStyle", 1.into())?;
    border.set("Weight", 2.into())?;
    border.set("Color", 0xbfbfbf.into())?;
    Ok(())
}
pub(super) fn set_widths(sheet: &Object, widths: &[f64]) -> Result<()> {
    let mut i = 0;
    while i < widths.len() {
        let mut j = i + 1;
        while j < widths.len() && widths[j] == widths[i] {
            j += 1;
        }
        sheet
            .area(1, i + 1, 1, j)?
            .set("ColumnWidth", widths[i].into())?;
        i = j;
    }
    Ok(())
}
pub(super) fn header(range: &Object, color: i32) -> Result<()> {
    range.prop("Interior")?.set("Color", color.into())?;
    let font = range.prop("Font")?;
    font.set("Bold", true.into())?;
    font.set("Color", 0xffffff.into())?;
    range.set("HorizontalAlignment", (-4108).into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn safearray_column_major_and_colorref() {
        let v = SafeArray2D::new(2, 3, |r, c| {
            format!("=原样文本_x0041_{r}{c}").as_str().into()
        })
        .unwrap()
        .0;
        let a = unsafe { v.Anonymous.Anonymous.Anonymous.parray };
        let mut item = VARIANT::default();
        unsafe { SafeArrayGetElement(a, [2, 3].as_ptr(), (&mut item as *mut VARIANT).cast()) }
            .unwrap();
        assert_eq!(string_value(&item).unwrap(), "=原样文本_x0041_12");
        assert_eq!(rgb_to_excel_color(47, 84, 120), 0x78542f);
    }
}
