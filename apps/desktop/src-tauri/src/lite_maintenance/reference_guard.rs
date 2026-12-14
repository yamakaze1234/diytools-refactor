//! 维护用户公式与名称的旧坐标。静态依赖用于保护被引用行；动态引用在 Excel 全量重算后复核。
use super::{com_array::col, main_sheet_inplace::matrix, *};
use regex::Regex;
use std::{collections::HashMap, sync::LazyLock};

type Address = (String, usize, usize);

#[derive(Default)]
pub(super) struct References {
    // 键为实际工作表和单元格位置，值区分公式中的断链和计算结果中的断链。
    cells: HashMap<Address, (bool, bool)>,
    names: HashMap<String, bool>,
    dependencies: Vec<(String, String, bool)>,
}

fn label(object: &Object, key: &str) -> Result<String> {
    string_value(&object.get(key)?).ok_or_else(|| format!("无法读取引用属性 {key}，原表未改动。"))
}

fn broken(s: &str) -> bool {
    s.to_ascii_uppercase().contains("#REF!")
}

// Excel 的 Formula 使用 A1 坐标。忽略字符串常量，只收集指向主表的单格、范围、整列及整行。
fn dependencies(
    text: &str,
    local: bool,
    main: &str,
    mut found: impl FnMut(usize, usize, usize, usize),
) {
    static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?i)"(?:[^"]|"")*"|(?:(?P<sheet>'(?:[^']|'')+'|[\p{L}\d_.]+)!)?(?P<range>\$?[A-Z]{1,3}\$?[1-9][0-9]{0,6}(?::\$?[A-Z]{1,3}\$?[1-9][0-9]{0,6})?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?[1-9][0-9]{0,6}:\$?[1-9][0-9]{0,6})"#).unwrap()
    });
    let coord = |part: &str| {
        let split = part.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
        let c = part[..split].bytes().fold(0usize, |x, b| {
            x * 26 + usize::from(b.to_ascii_uppercase() - b'A' + 1)
        });
        (c, part[split..].parse::<usize>().unwrap_or(0))
    };
    for caps in TOKENS.captures_iter(text) {
        let Some(range) = caps.name("range") else {
            continue;
        };
        let token = caps.get(0).unwrap();
        let ident = |c: char| c.is_alphanumeric() || c == '_' || c == '.';
        if text[..token.start()].chars().next_back().is_some_and(ident)
            || text[token.end()..]
                .chars()
                .next()
                .is_some_and(|c| ident(c) || c == '(' || c == '!')
        {
            continue;
        }
        if !caps.name("sheet").map_or(local, |s| {
            s.as_str()
                .trim_matches('\'')
                .replace("''", "'")
                .eq_ignore_ascii_case(main)
        }) {
            continue;
        }
        let reference = range.as_str().replace('$', "");
        let (a, b) = reference
            .split_once(':')
            .unwrap_or((&reference, &reference));
        let ((c, r), (d, s)) = (coord(a), coord(b));
        found(c.min(d), c.max(d), r.min(s), r.max(s));
    }
}

impl References {
    pub(super) fn snapshot(book: &Object, plan: &LiteWorkbookPlan, end: usize) -> Result<Self> {
        let mut result = Self::default();
        let names = book.prop("Names")?;
        for i in 1..=names.number("Count")? {
            let item = names.object(
                "Item",
                DISPATCH_METHOD | DISPATCH_PROPERTYGET,
                &mut [(i as i32).into()],
            )?;
            let name = label(&item, "Name")?;
            let formula = label(&item, "RefersTo")?;
            // Excel 的筛选名称由 AutoFilter 自动重建，不属于用户定义。
            if name.to_ascii_lowercase().ends_with("!_filterdatabase")
                || name.ends_with("!_xlnm._FilterDatabase")
            {
                continue;
            }
            result.names.insert(name.clone(), broken(&formula));
            result
                .dependencies
                .push((format!("名称「{name}」"), formula, true));
        }
        let pages = book.prop("Worksheets")?;
        for i in 1..=pages.number("Count")? {
            let sheet = pages.item((i as i32).into())?;
            let name = label(&sheet, "Name")?;
            let main = name == plan.main_sheet.name;
            // 辅助页受控列右侧同样可能存在用户公式，按实际列边界保护。
            let controlled = if main {
                end
            } else {
                plan.aux()
                    .into_iter()
                    .find(|p| p.name == name)
                    .map_or(0, |p| p.widths.len())
            };
            let used = sheet.prop("UsedRange")?;
            let x = used.number("Column")?;
            let y = used.number("Row")?;
            let width = used.prop("Columns")?.number("Count")?;
            let height = used.prop("Rows")?.number("Count")?;
            // 分块控制 SAFEARRAY 峰值。大片空白格式导致范围异常时主动拒绝，不跳过核验。
            if width.saturating_mul(height) > 20_000_000 || width == 0 {
                return Err(format!(
                    "「{name}」使用区域异常，无法完整核验公式，请清理空白格式后重试。"
                ));
            }
            let batch = (65536 / width).clamp(1, 4096);
            for first in (y..y + height).step_by(batch) {
                let count = batch.min(y + height - first);
                let area = sheet.area(first, x, first + count - 1, x + width - 1)?;
                let formulas = matrix(&area, "Formula", count, width)?;
                let values = matrix(&area, "Value2", count, width)?;
                for (j, row) in formulas.iter().enumerate() {
                    for (k, f) in row.iter().enumerate() {
                        let (r, c) = (first + j, x + k);
                        let user = c > controlled;
                        let formula = f.starts_with('=');
                        let bad = (formula && broken(f), values[j][k] == "#REF!");
                        if (user && formula) || bad.0 || bad.1 {
                            result.cells.insert((name.clone(), r, c), bad);
                        }
                        if user && formula {
                            result.dependencies.push((
                                format!("「{name}」{}{}", col(c), r),
                                f.clone(),
                                main,
                            ));
                        }
                    }
                }
            }
        }
        Ok(result)
    }

    pub(super) fn protect(
        &mut self,
        main: &str,
        last: usize,
        removed: &[usize],
        rows: &mut HashSet<usize>,
    ) -> Result<()> {
        for (source, formula, local) in self.dependencies.drain(..) {
            let mut overlap = None;
            dependencies(&formula, local, main, |c, d, r, s| {
                // 按实际收回的字段检查，保留中间插列后右移的扩展配件引用。
                if let Some(&column) = removed.iter().find(|&&k| c <= k && k <= d) {
                    overlap = Some(col(column));
                }
                // 整列汇总允许正常增删行；指向具体行的引用必须随原行剪切到归档区。
                if r > 0 {
                    rows.extend(r.max(3)..=s.min(last))
                }
            });
            if let Some(column) = overlap {
                return Err(format!(
                    "{source} 引用了综合表待收回的 BOM 列 {column}，请调整引用后重试，原表未改动。"
                ));
            }
        }
        Ok(())
    }

    pub(super) fn remap(
        &mut self,
        main: &str,
        old_end: usize,
        end: usize,
        moves: &HashMap<usize, usize>,
    ) {
        self.cells = std::mem::take(&mut self.cells)
            .into_iter()
            .filter_map(|((name, mut r, mut c), flag)| {
                if name == main {
                    if c > old_end {
                        c = c - old_end + end
                    }
                    if r >= 3 {
                        r = *moves.get(&r)?;
                    }
                }
                Some(((name, r, c), flag))
            })
            .collect();
    }

    pub(super) fn verify(&self, book: &Object, plan: &LiteWorkbookPlan) -> Result<()> {
        let now = Self::snapshot(book, plan, plan.main_sheet.widths.len())?;
        for (name, bad) in &now.names {
            if *bad && self.names.get(name) != Some(&true) {
                return Err(format!("名称「{name}」出现新增 #REF!，原表未改动。"));
            }
        }
        for name in self.names.keys() {
            if !now.names.contains_key(name) {
                return Err(format!("名称「{name}」丢失，原表未改动。"));
            }
        }
        for (key, (formula, value)) in &now.cells {
            let old = self.cells.get(key).copied().unwrap_or_default();
            if (*formula && !old.0) || (*value && !old.1) {
                return Err(format!(
                    "「{}」{}{} 出现新增 #REF!，请核对公式引用，原表未改动。",
                    key.0,
                    col(key.2),
                    key.1
                ));
            }
        }
        for (key, flag) in &self.cells {
            if *flag == (false, false) && !now.cells.contains_key(key) {
                return Err(format!(
                    "「{}」{}{} 的用户公式丢失，原表未改动。",
                    key.0,
                    col(key.2),
                    key.1
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a1_references_are_scoped_and_ranges_do_not_expand_whole_columns() {
        let mut refs = vec![];
        dependencies(
            r#"=IF(A3="BK99",'综合表'!$BK$3,综合表!H4:H7)+其他!G4+SUM(综合表!I:I)+LOG10(5)"#,
            false,
            "综合表",
            |a, b, c, d| refs.push((a, b, c, d)),
        );
        assert_eq!(refs, [(63, 63, 3, 3), (8, 8, 4, 7), (9, 9, 0, 0)]);
        let mut guard = References::default();
        guard
            .dependencies
            .push(("核对".into(), "=SUM($H5:H7)+I3".into(), true));
        let mut rows = HashSet::new();
        guard
            .protect("综合表", 8, &[61, 62, 63], &mut rows)
            .unwrap();
        assert_eq!(rows, HashSet::from([3, 5, 6, 7]));
    }
}
