use super::*;

#[test]
fn invalid_headers_identities_hashes_and_missing_keys_are_rejected() {
    // 模拟最小的 SheetData，逐项篡改同步列，检验校验失败时不会交出读表证明。
    fn record(out: &mut Vec<u8>, id: u16, bytes: &[u8]) {
        if id >= 128 {
            out.extend([(id as u8 & 127) | 128, (id >> 7) as u8]);
        } else {
            out.push(id as u8);
        }
        let mut size = bytes.len();
        while size >= 128 {
            out.push((size as u8 & 127) | 128);
            size >>= 7;
        }
        out.push(size as u8);
        out.extend(bytes);
    }
    fn row(out: &mut Vec<u8>, n: u32, values: &[&str]) {
        let mut hdr = [0; 17];
        hdr[..4].copy_from_slice(&n.to_le_bytes());
        record(out, 0, &hdr);
        for (i, s) in values.iter().enumerate() {
            if s.is_empty() {
                continue;
            }
            let mut cell = (i as u32).to_le_bytes().to_vec();
            cell.extend([0; 4]);
            cell.extend((s.encode_utf16().count() as u32).to_le_bytes());
            cell.extend(s.encode_utf16().flat_map(u16::to_le_bytes));
            record(out, 6, &cell);
        }
    }
    let base = r#"{"shopId":"intel","key":"a","link":"x","version":"1"}"#;
    let good = ["spu", "sku", "配置", "", "", "", "a", "x", "1", "", base];
    let check = |header: &[&str], rows: &[&[&str]], hash: &str| {
        let params = HashMap::from([
            ("同步格式".into(), "workbench-lite-maintenance-v2".into()),
            ("部署标识".into(), "fixture".into()),
            ("基线校验".into(), hash.into()),
        ]);
        let mut data = vec![];
        // 运营费率空白格沿用整列的百分比格式。
        let mut info = [0; 18];
        info[..4].copy_from_slice(&4u32.to_le_bytes());
        info[4..8].copy_from_slice(&4u32.to_le_bytes());
        info[12..16].copy_from_slice(&1u32.to_le_bytes());
        record(&mut data, 60, &info);
        record(&mut data, 145, &[]);
        row(&mut data, 1, header);
        for (i, v) in rows.iter().enumerate() {
            row(&mut data, i as u32 + 2, v);
        }
        record(&mut data, 146, &[]);
        sync_rows(&data, &[], &[false, true], &params, "intel")
    };
    let hash = format!("{:x}", Sha256::digest(base.as_bytes()));
    assert_eq!(
        check(&HEADERS, &[&good], &hash).unwrap()["rows"][0]["feeIsPercent"],
        true
    );
    let mut duplicate = HEADERS;
    duplicate[1] = "SPU";
    assert!(check(&duplicate, &[&good], &hash).is_err());
    assert!(check(&HEADERS[1..], &[&good], &hash).is_err());
    assert!(check(&HEADERS, &[&good, &good], &hash).is_err());
    for (col, value) in [
        (6, ""),
        (6, "b"),
        (7, "other"),
        (8, "2"),
        (10, "invalid"),
        (
            10,
            r#"{"shopId":"jonsbo","key":"a","link":"x","version":"1"}"#,
        ),
    ] {
        let mut changed = good;
        changed[col] = value;
        assert!(check(&HEADERS, &[&changed], &hash).is_err());
    }
    assert!(check(&HEADERS, &[], &hash).is_err());
}

#[cfg(windows)]
#[test]
#[ignore = "需要本机 Excel 和 Node，逐行对照三店、v2、v1 五份隔离工作簿的真实 COM Value2"]
fn excel_saved_three_shops_sorted_formulas_mixed_formats_and_legacy_match_com() {
    use std::{ffi::OsStr, os::windows::process::CommandExt, process::Command};
    let root = tempfile::tempdir().unwrap();
    let js = r#"
      import {buildLiteWorkbook} from './lite-maintenance-workbook.js';
      import {writeFileSync} from 'node:fs'; import {join} from 'node:path';
      for(const shopId of ['intel','gigabyte','jonsbo']){
        const configs=[1,2,3].map(i=>({id:'cfg-'+i,shopId,productId:'same-link',spu:'0012',skuId:'000'+i,
          name:'配置'+i,shortName:'特价中文①',actualParts:[],price:1200.45+i,overviewFeeRate:4.125,
          nasVersion:'7',installment:6,workspaceOrder:i}));
        writeFileSync(join(process.argv[1],shopId+'.xlsx'),await buildLiteWorkbook({shopId,configs,mode:'nas',deployment:'synthetic-xlsb'}));
      }"#;
    let generate = Command::new("node")
        .creation_flags(0x08000000)
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../public/workbench"))
        .args(["--input-type=module", "-e", js])
        .arg(root.path())
        .output()
        .unwrap();
    assert!(
        generate.status.success(),
        "{}",
        String::from_utf8_lossy(&generate.stderr)
    );
    let ps = |script: &Path, args: &[&OsStr]| {
        let output = Command::new("pwsh.exe")
            .creation_flags(0x08000000)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(script)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    };
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    ps(
        &src.join("lite_maintenance/xlsb_reader_fixture.ps1"),
        &["-Folder".as_ref(), root.path().as_os_str()],
    );
    for name in ["intel", "gigabyte", "jonsbo", "v2", "legacy"] {
        let shop = if matches!(name,"v2"|"legacy") { "intel" } else { name };
        let file = root.path().join(format!("{name}.xlsb"));
        let mut expected = super::super::excel(root.path(), "read", shop, &file, &file).unwrap();
        expected.as_object_mut().unwrap().remove("excelPid");
        super::super::inspect_package(&file, true).unwrap();
        let mut actual = read(&file, shop).unwrap();
        assert_eq!(actual["rows"][0]["key"], "cfg-3");
        assert_eq!(actual["rows"][0]["price"], Value::Null);
        assert_eq!(actual["rows"][1]["feeIsPercent"], false);
        assert_eq!(actual["rows"][2]["overviewFeeRate"].as_f64(), Some(0.04125));
        assert_eq!(actual["rows"][2]["price"].as_f64(), Some(5299.0));
        if matches!(name,"v2"|"legacy"){
            assert!(actual["rows"][0].get("sku").is_none());
        }else{
            let r=&actual["rows"];
            assert_eq!(r[2]["sku"],"000000000000000000000000123456");
            assert_eq!(r[2]["skuIsText"],true);
            assert_eq!(r[1]["sku"],"00019");
            assert_eq!(r[1]["skuIsText"],false);
            assert_eq!(r[1]["spu"].as_f64(),Some(1234.0));
            assert_eq!(r[1]["spuIsText"],false);
            assert_eq!(r[0]["spuIsText"],false);
            assert_eq!(r[0]["skuIsText"],true);
            assert!(r[0]["sku"].is_null());
        }
        // PowerShell 和 serde_json 输出 7/7.0 的文本形式不同，按 JSON 数值语义比较。
        fn compare(a: &Value, b: &Value) {
            match (a, b) {
                (Value::Number(x), Value::Number(y)) => assert_eq!(x.as_f64(), y.as_f64()),
                (Value::Array(xs), Value::Array(ys)) => {
                    assert_eq!(xs.len(), ys.len());
                    for (x, y) in xs.iter().zip(ys) {
                        compare(x, y);
                    }
                }
                (Value::Object(xs), Value::Object(ys)) => {
                    assert_eq!(xs.len(), ys.len());
                    for (k, v) in xs {
                        compare(v, ys.get(k).unwrap());
                    }
                }
                _ => assert_eq!(a, b),
            }
        }
        compare(&actual, &expected);
        if name == "legacy" {
            super::super::convert_legacy_rows(&mut actual, shop).unwrap();
            assert!(
                actual["rows"][0]["baseline"]
                    .as_str()
                    .unwrap()
                    .contains("overviewFeeRate")
            );
        }
    }
}

#[test]
fn numeric_records_and_percent_literals() {
    let value = |kind, bytes: &[u8]| {
        Cell {
            kind,
            column: 0,
            style: 0,
            bytes,
        }
        .value(&[])
        .unwrap()
    };
    // RK 高位代表浮点或有符号整数，最低位表示除以 100。
    for (bits, expected) in [
        (0xFFFFFFFAu32, -2.0),
        ((12345 << 2) | 3, 123.45),
        ((1.25f64.to_bits() >> 32) as u32, 1.25),
        (((8.0f64.to_bits() >> 32) as u32) | 1, 0.08),
    ] {
        assert_eq!(value(2, &bits.to_le_bytes()).as_f64(), Some(expected));
    }
    assert_eq!(value(11, &[7]), json!(-2146826281i32));
    assert_eq!(value(10, &[1]), true);
    assert_eq!(
        value(9, &1234.567f64.to_le_bytes()).as_f64(),
        Some(1234.567)
    );
    for format in ["0.00##%", "[Red]0.0%;0%"] {
        assert!(is_percent(format));
    }
    for format in [r#"0.0"%" "#, r"0.0\%", "0_%", "0*%"] {
        assert!(!is_percent(format));
    }
    let mut string = vec![2, 0, 0, 0];
    string.extend_from_slice(&[0x4D, 0x91, 0x3C, 0]);
    assert_eq!(value(8, &string), "配<");
    for flags in 0..4 {
        let mut item = vec![flags];
        item.extend_from_slice(&string);
        item.extend_from_slice(&[0; 16]);
        assert_eq!(rich(&item).unwrap(), "配<");
    }
}

#[test]
fn rejects_duplicate_ids_and_truncated_records() {
    let r=br#"<Relationships><Relationship Id='s' Type='/worksheet' Target='../xl/worksheets/sheet1.bin'/></Relationships>"#;
    assert_eq!(sheet_targets(r).unwrap()["s"], "xl/worksheets/sheet1.bin");
    let duplicate = String::from_utf8(r.to_vec()).unwrap().replace(
        "</Relationships>",
        "<Relationship Id='s' Type='/worksheet' Target='sheet2.bin'/></Relationships>",
    );
    assert!(sheet_targets(duplicate.as_bytes()).is_err());
    assert!(next_record(&mut &[0x80, 0x80][..]).is_err());
    assert!(next_record(&mut &[1, 3, 0][..]).is_err());
}
