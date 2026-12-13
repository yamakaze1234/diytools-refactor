//! Office LTSC 可能保留线索批注 XML 却不提供 CommentsThreaded 自动化接口。
//! 在打开前记录主表批注位置，保存后逐条按 id 核对；只修正未随行列移动的 ref。
use super::{Result, file_error, xlsb_reader::*};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::Write,
    path::Path,
};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};
const BAD: &str = "无法核对线索批注，未替换原表。请保留原表并检查批注。";
#[derive(Default)]
pub(super) struct Threads {
    name: String,
    xml: String,
    cells: BTreeMap<String, (usize, usize, std::ops::Range<usize>)>,
}
impl Threads {
    pub fn rows(&self) -> std::collections::HashSet<usize> {
        self.cells.values().map(|v| v.0).collect()
    }
    pub fn read(path: &Path, shop: &str) -> Result<Self> {
        let mut zip = ZipArchive::new(File::open(path).map_err(file_error)?).map_err(|_| BAD)?;
        if !zip
            .file_names()
            .any(|s| s.to_ascii_lowercase().contains("threadedcomment"))
        {
            return Ok(Self::default());
        }
        let targets = sheet_targets(&part(&mut zip, "xl/_rels/workbook.bin.rels")?)?;
        let names = sheet_names(&part(&mut zip, "xl/workbook.bin")?, &targets)?;
        let main = names
            .get(if shop == "jonsbo" {
                "抖音 综合表"
            } else {
                "综合表"
            })
            .ok_or(BAD)?;
        let (parent, file) = main.rsplit_once('/').ok_or(BAD)?;
        let rel = format!("{parent}/_rels/{file}.rels");
        if zip.index_for_name(&rel).is_none() {
            return Ok(Self::default());
        }
        let links = relationship_targets(&part(&mut zip, &rel)?, "/threadedComment", parent)?;
        if links.len() > 1 {
            return Err(BAD.into());
        }
        let Some(name) = links.into_values().next() else {
            return Ok(Self::default());
        };
        let xml = String::from_utf8(part(&mut zip, &name)?).map_err(|_| BAD)?;
        let mut cells = BTreeMap::new();
        for (offset, _) in xml.match_indices('<') {
            let tag = xml[offset + 1..].split_once('>').ok_or(BAD)?.0;
            if tag
                .split_whitespace()
                .next()
                .unwrap_or("")
                .rsplit(':')
                .next()
                != Some("ThreadedComment")
                || tag.starts_with('/')
            {
                continue;
            }
            let attr = |key: &str| -> Result<(&str, std::ops::Range<usize>)> {
                let start = tag
                    .match_indices(key)
                    .find_map(|(i, _)| {
                        if i > 0 && tag.as_bytes()[i - 1].is_ascii_whitespace() {
                            Some(i + key.len())
                        } else {
                            None
                        }
                    })
                    .ok_or(BAD)?;
                let tail = tag[start..]
                    .trim_start()
                    .strip_prefix('=')
                    .ok_or(BAD)?
                    .trim_start();
                let quote = tail
                    .chars()
                    .next()
                    .filter(|c| matches!(c, '\'' | '"'))
                    .ok_or(BAD)?;
                let value = tail[1..].split_once(quote).ok_or(BAD)?.0;
                let begin = offset + 2 + tag.len() - tail.len();
                Ok((value, begin..begin + value.len()))
            };
            let (reference, span) = attr("ref")?;
            let split = reference.find(|c: char| c.is_ascii_digit()).ok_or(BAD)?;
            let row = reference[split..].parse::<usize>().map_err(|_| BAD)?;
            let mut col = 0;
            for ch in reference[..split].bytes() {
                if !ch.is_ascii_uppercase() || col > 16384 {
                    return Err(BAD.into());
                }
                col = col * 26 + (ch - b'A' + 1) as usize;
            }
            if col == 0
                || col > 16384
                || row == 0
                || row > 1048576
                || cells
                    .insert(attr("id")?.0.to_ascii_lowercase(), (row, col, span))
                    .is_some()
            {
                return Err(BAD.into());
            }
        }
        if cells.is_empty() && xml.contains("ThreadedComment ") {
            return Err(BAD.into());
        }
        Ok(Self { name, xml, cells })
    }
    pub fn reconcile(
        &self,
        path: &Path,
        shop: &str,
        moves: &HashMap<usize, usize>,
        old: &[String],
        new: &[String],
    ) -> Result<()> {
        if self.cells.is_empty() {
            return Ok(());
        }
        let saved = Self::read(path, shop)?;
        let before = inspect_controlled_layout(old)?;
        let after = inspect_controlled_layout(new)?;
        let mut edits = vec![];
        for (id, (r, c, _)) in &self.cells {
            let (row, col, span) = saved.cells.get(id).ok_or(BAD)?;
            let expected_row = if *r <= 2 {
                *r
            } else {
                *moves.get(r).ok_or(BAD)?
            };
            let expected_col = if *c > before.end {
                after.end + (*c - before.end)
            } else if *c >= before.right {
                new[..after.end]
                    .iter()
                    .position(|h| h == &old[c - 1])
                    .ok_or(BAD)?
                    + 1
            } else if *c >= after.right {
                return Err("待收回的 BOM 列含线索批注，请先移至右侧扩展列。".into());
            } else {
                *c
            };
            if (*row, *col) != (expected_row, expected_col) {
                edits.push((
                    span.clone(),
                    format!("{}{}", column_label(expected_col), expected_row),
                ));
            }
        }
        if edits.is_empty() {
            return Ok(());
        }
        let mut xml = saved.xml;
        edits.sort_by_key(|(span, _)| std::cmp::Reverse(span.start));
        for (span, reference) in edits {
            xml.replace_range(span, &reference)
        }
        // 仅在临时副本更新批注坐标。其余 ZIP 部件原封复制，再由发布层重新检查。
        let target = path.with_extension("adjusted.xlsb");
        let mut input = ZipArchive::new(File::open(path).map_err(file_error)?).map_err(|_| BAD)?;
        let mut out = ZipWriter::new(File::create(&target).map_err(file_error)?);
        for i in 0..input.len() {
            let f = input.by_index(i).map_err(|_| BAD)?;
            if f.name() == saved.name {
                out.start_file(&saved.name, SimpleFileOptions::default())
                    .map_err(|_| BAD)?;
                out.write_all(xml.as_bytes()).map_err(file_error)?;
            } else {
                out.raw_copy_file(f).map_err(|_| BAD)?;
            }
        }
        out.finish()
            .map_err(|_| BAD)?
            .sync_all()
            .map_err(file_error)?;
        drop(input);
        fs::rename(target, path).map_err(file_error)?;
        Ok(())
    }
}
