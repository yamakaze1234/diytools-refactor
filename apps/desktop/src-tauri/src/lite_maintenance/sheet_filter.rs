//! 整行剪切不能在筛选状态下执行。暂存原生条件（含多选数组），按迁移后的字段重新应用。
use super::*;

// WPS 重开单条件筛选时也会报告 xlAnd，缺失的第二条件可能是空字符串。
// 原样传回会在 XLSB 中新增“等于空白”，下一轮隐藏所有正数。显式 "=" 仍须保留。
fn has_second(value: &VARIANT) -> bool {
    !matches!(value.vt().0, 0 | 1) && string_value(value).as_deref() != Some("")
}

#[derive(Default)]
pub(super) struct SheetFilter {
    criteria: Vec<(usize, VARIANT, VARIANT, Option<VARIANT>)>,
    bounds: Option<(usize, usize, usize, usize)>,
}

impl SheetFilter {
    pub(super) fn take(sheet: &Object) -> Result<Self> {
        let mut saved = Self::default();
        if !bool::try_from(&sheet.get("AutoFilterMode")?).map_err(|_| "读取筛选状态失败")? {
            return Ok(saved);
        }
        let filter = sheet.prop("AutoFilter")?;
        let area = filter.prop("Range")?;
        let left = area.number("Column")?;
        let top = area.number("Row")?;
        saved.bounds = Some((
            top,
            left,
            top + area.prop("Rows")?.number("Count")? - 1,
            left + area.prop("Columns")?.number("Count")? - 1,
        ));
        let fields = filter.prop("Filters")?;
        for i in 1..=fields.number("Count")? {
            let f = fields.item((i as i32).into())?;
            if bool::try_from(&f.get("On")?).map_err(|_| "读取筛选条件失败")? {
                let mut op = f.get("Operator")?;
                let second = match i32::try_from(&op).unwrap_or_default() {
                    1 | 2 => {
                        let value = f.get("Criteria2")?;
                        if has_second(&value) {
                            Some(value)
                        } else {
                            op = 0.into();
                            None
                        }
                    }
                    _ => None,
                };
                saved
                    .criteria
                    .push((left + i - 1, f.get("Criteria1")?, op, second));
            }
        }
        sheet.set("AutoFilterMode", false.into())?;
        Ok(saved)
    }

    pub(super) fn restore(
        self,
        sheet: &Object,
        header: usize,
        last: usize,
        width: usize,
        old_width: usize,
        default_filter: bool,
        map: impl Fn(usize) -> Result<usize>,
    ) -> Result<()> {
        // 标准筛选覆盖新增行和扩展列。独立的局部筛选保留原起点和终点。
        let (top, left, bottom, right) = match self.bounds {
            Some((t, l, b, r)) if t != header || l != 1 => (t, map(l)?, b, map(r)?),
            // 从首列开始的部分字段筛选，列宽保持不变，记录数随表格扩缩。
            Some((_, _, _, r)) if r < old_width => (header, 1, last, map(r)?),
            Some((_, _, _, r)) => (header, 1, last, width.max(map(r)?)),
            None if default_filter => (header, 1, last, width),
            None => return Ok(()),
        };
        let area = sheet.area(top, left, bottom, right)?;
        area.method("AutoFilter")?;
        for (field, first, op, second) in self.criteria {
            let mut args = vec![((map(field)? + 1 - left) as i32).into(), first];
            if i32::try_from(&op).unwrap_or_default() != 0 {
                args.push(op)
            }
            if let Some(v) = second {
                args.push(v)
            }
            area.invoke("AutoFilter", DISPATCH_METHOD, &mut args)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_second_is_not_an_explicit_blank_filter() {
        assert!(!has_second(&VARIANT::default()));
        assert!(!has_second(&"".into()));
        for condition in ["=", "<>", "<25"] {
            assert!(has_second(&condition.into()));
        }
        assert!(has_second(&0.into()));
    }
}
