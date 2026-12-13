"""只在开发验收中读取合成工作簿，桌面打包与实际运行均不使用本文件。"""
import ast
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import sys
import time
from zipfile import ZipFile

from openpyxl import load_workbook
from pyxlsb import open_workbook


def original_functions(source):
    # 只载入大象源码中的原始函数，数据库、商品基础数据均指向合成测试数据。
    names = {"src_fields", "default_src_map", "_rule_cols", "_src_hdr", "_pick_cols", "_pick_col", "_qty_col",
             "_write_configs", "_cell", "read_xlsb", "config_import"}
    constants = {"SRC_FIELDS_COMBO", "SRC_OPTIONAL", "TARGETS", "PRICE_HEADER_SPECIAL"}
    tree = ast.parse(source.read_text(encoding="utf-8-sig"), filename=str(source))
    nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names
             or isinstance(n, ast.Assign) and any(getattr(t, "id", "") in constants for t in n.targets)]
    ns = {"time": time, "re": re, "json": json, "target_kind": lambda _: "combo"}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), "exec"), ns)
    assert all(name in ns for name in names)
    ns.update(src_map=ns["default_src_map"], _wb_sheet=lambda _: False, settings_all=dict, sheet_shop_name=str,
              _goods_by_gid=lambda gid: {"name": gid, "cat1": "显卡" if gid == "58" else "配件"})
    return ns


def verify_style(path):
    book = load_workbook(path, read_only=False)
    try:
        main = book.worksheets[0]
        assert main.freeze_panes == "G3" and main.row_dimensions[1].height == 27 and main.row_dimensions[2].height == 29
        assert (main["A1"].fill.fgColor.rgb, main["F1"].fill.fgColor.rgb) == ("FFD9D9D9", "FFFFC000")
        colors = {"SPU": "2F5478", "售价": "304878", "可销": "4E5F69", "CPU_id": "00B0F0",
                  "CPU_数量": "808080", "含税成本": "A6A6A6", "分期": "FFFF00", "满减": "CC00CC", "状态": "4472C4"}
        for c in main[2]:
            if c.value in colors:
                assert c.fill.fgColor.rgb == "FF" + colors[c.value] and c.font.bold, c.coordinate
            if c.value.endswith("_id"):
                group = main.column_dimensions[c.column_letter]
                assert group.hidden and group.outlineLevel == 1
        assert main["F3"].font.color.rgb == "FF2F75B5" and main["F3"].font.bold
        assert main["G3"].font.color.rgb == "FFFF0000" and main["H3"].font.color.rgb == "FF757171"
        assert book["成本明细"].sheet_state == "hidden"
        assert {"同步记录与使用说明", "配件成本库", "店铺参数", "加购明细", "禁止编辑"}.issubset(book.sheetnames)
        columns = {c.value: c.column_letter for c in main[2]}
        for title in ("加购项数", "配件加购", "加购包"):
            group = main.column_dimensions[columns[title]]
            assert group.hidden and group.outlineLevel == 1
        for title in ("可销", "状态"):
            group = main.column_dimensions[columns[title]]
            assert group.collapsed and not group.hidden
        assert main.sheet_properties.outlinePr.summaryRight is False
    finally:
        book.close()


def verify():
    binary, xlsx, manifest, source = map(Path, sys.argv[1:])
    spec = json.loads(manifest.read_text(encoding="utf-8"))
    shop = spec["shopId"]
    verify_style(xlsx)
    ns = original_functions(source)
    name = {"intel": "英特尔官方旗舰店", "gigabyte": "技嘉官方旗舰店", "jonsbo": "乔思伯官方旗舰店"}[shop]
    target = next(t for t in ns["TARGETS"] if t["key"] == name)
    assert target["kw"] in binary.name
    with ZipFile(binary) as archive:
        assert not any("externallinks" in n.lower() or "vba" in n.lower() for n in archive.namelist())
    with open_workbook(str(binary)) as book:
        for title in book.sheets:
            with book.get_sheet(title) as sheet:
                for row in sheet.rows():
                    for c in row:
                        if isinstance(c.v, str):
                            assert not re.fullmatch(r"0x[0-9a-fA-F]{1,2}|#(?:REF!|NAME\?|VALUE!|N/A|DIV/0!|NUM!|NULL!)", c.v), (title, c)
        with book.get_sheet(target["sheet"]) as sheet:
            rows = [[c.v for c in r] for r in sheet.rows()]
        assert target["sheet"] == ("抖音 综合表" if shop == "jonsbo" else "综合表")
        with book.get_sheet("禁止编辑") as sheet:
            cells = {(c.r + 1, c.c + 1): c.v for row in sheet.rows() for c in row}
            assert cells[2, 7] == spec["robot"]["shopId"]
            assert cells.get((4, 1)) is None
            assert all(cells.get((r, 7)) is None for r in range(26, 36))
            extras = json.loads("[" + cells[6, 9] + "]")
            assert extras == [{"goods_id": goods_id, "n": 1} for goods_id in spec["robot"]["extras"]]
        header = rows[1]
        key_col = header.index("_配置键")
        configs = {r[key_col]: dict(zip(header, r)) for r in rows[2:] if r[key_col]}
        orphan = configs.pop("removed")
        assert orphan["SPU"] is None and orphan["CPU_id"] is None and orphan["到手价"] == 888.88
        assert orphan["_归档SPU"] == "0100000000012345678"
        assert json.loads(orphan["_基线摘要"])["fields"]["price"] == 799.99
        # 线下保护区同样不得参与大象写入，隐藏键仍需完整可恢复。
        if spec.get("protectedKey"):
            protected = configs.pop(spec["protectedKey"])
            assert protected["状态"] == "已归档(保留备注)"
            assert protected["SPU"] is None and protected["CPU_id"] is None
            assert protected["_归档SPU"] == json.loads(protected["_基线摘要"])["fields"]["spu"]
        assert len(configs) == len(spec["expected"])
        assert configs["config-0"]["加购项数"] == 2
        assert "1012345678901234567" in configs["config-0"]["配件加购"]
        with book.get_sheet("加购明细") as sheet:
            entries = ([c.v for c in r] for r in sheet.rows())
            labels = next(entries)
            details = [dict(zip(labels, entry)) for entry in entries]
        offer = next(entry for entry in details if entry["类型"] == "addon")
        assert offer["目标货号"] == "1012345678901234567" and offer["加价(元)"] == 299.5
        payload = json.loads(offer["结构明细JSON"])
        assert payload["items"][0]["goods_id"] == offer["目标货号"] and payload["additional_price_cents"] == 29950
        for exp in spec["expected"]:
            assert configs[exp["key"]]["SPU"] == exp["spu"] and configs[exp["key"]]["SKU"] == exp["skuId"]
            for key, expected in exp["metrics"].items():
                value = configs[exp["key"]][key]
                if expected is None:
                    assert value in ("", None), (shop, exp["key"], key, value, expected)
                elif isinstance(expected, (int, float)):
                    assert isinstance(value, (int, float)) and round(value, 2) == expected, (shop, exp["key"], key, value, expected)
                else:
                    assert value == expected, (shop, exp["key"], key, value, expected)
        assert configs["config-1"]["_特价差额"] == -20.04
        for key, slot in (("config-0", "显卡"), ("config-0", "散热"), ("config-1", "显卡")):
            assert all(configs[key][field] is None for field in (slot + "_id", slot, slot + "_数量"))
        assert "利润" not in header and "核算利润" in header
        assert configs["config-5"]["CPU_id"] in (None, "") and configs["config-5"]["显卡_id"] in (None, "")
        assert configs["config-4"]["简称"] == "=原样文本_x0041_"
        assert configs["config-2"]["内存_数量"] == 5
        if shop == "jonsbo":
            assert configs["config-2"]["配件6_id"] == "47538" and configs["config-2"]["配件7_id"] == "202"
        with book.get_sheet("配件成本库") as sheet:
            values = [[c.v for c in r] for r in sheet.rows()]
            found = next(r for r in values if r[0] == "203")
            assert found[6] == 17.21 and found[8] == 7
    imported = ns["read_xlsb"](str(binary), target["sheet"])
    hdr = imported[1]
    mapping = ns["src_map"](name)
    assert mapping["hdr_row"] == 2
    for rule in ("SPU", "到手价", "简称", "分期"):
        assert ns["_rule_cols"](hdr, rule) == [hdr.index(rule)]
    ids = ns["_rule_cols"](hdr, "ID")
    assert [hdr[i] for i in ids] == [s+"_id" for s in spec["slots"]]
    assert all(ns["_qty_col"](hdr, i, mapping) == i+2 for i in ids)

    def db():
        conn = sqlite3.connect(binary.with_suffix(".sqlite"))
        conn.row_factory = sqlite3.Row
        return conn

    with closing(db()) as conn:
        conn.executescript("CREATE TABLE configs(sheet,row,spu,cells,PRIMARY KEY(sheet,row));"
                           "CREATE TABLE config_meta(sheet PRIMARY KEY,hdr1,hdr2);")
        total, err = ns["_write_configs"](conn, name, imported)
        assert (total, err) == (len(configs), ""), (total, err)
        expected_ids = {e["key"]: (e["spu"], e["skuId"]) for e in spec["expected"]}
        imported_ids = 0
        for n, r in enumerate(imported[2:], 3):
            if not r[key_col] or r[key_col] in ("removed", spec.get("protectedKey")):
                assert r[hdr.index("SPU")] == "" and r[hdr.index("简称")]
                assert conn.execute("SELECT 1 FROM configs WHERE row=?", (n,)).fetchone() is None
            else:
                # 逐字核对原版读取结果和原版导入后存入的行，特别覆盖长编号和前导零。
                expected_spu, expected_sku = expected_ids[r[key_col]]
                assert len(expected_spu) == len(expected_sku) == 19
                assert (r[hdr.index("SPU")], r[hdr.index("SKU")]) == (expected_spu, expected_sku)
                saved_spu, saved_cells = conn.execute("SELECT spu,cells FROM configs WHERE row=?", (n,)).fetchone()
                assert (saved_spu, json.loads(saved_cells)[hdr.index("SKU")]) == (expected_spu, expected_sku)
                imported_ids += 2
        conn.commit()
    ns.update(db=db, _hdrs=lambda _: [hdr])
    output = ns["config_import"](name, 3)
    assert output.get("ok") and any(i["gid"] == "58" and i.get("placeholder") for i in output["items"]), output
    distinct_row = next(n for n, r in enumerate(imported, 1) if r[key_col] == "config-2")
    actual = ns["config_import"](name, distinct_row)
    assert actual.get("ok") and any(i["gid"] == "201" and i["qty"] == "5" for i in actual["items"]), actual
    assert any(i["gid"] == "202" and i["qty"] == "1" for i in actual["items"]), actual
    print(json.dumps({"shopId": shop, "configs": len(configs), "formulasWithErrors": 0,
                      "metrics": sum(len(r["metrics"]) for r in spec["expected"]), "rules": 5, "importedIds": imported_ids}))


if __name__ == "__main__":
    verify()
