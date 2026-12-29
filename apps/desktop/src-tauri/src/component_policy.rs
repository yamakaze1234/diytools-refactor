// 与 JS trimEnd 保持一致：包含 BOM，排除 Rust 额外认作空白的 NEL。
pub(crate) fn disabled_name(name: &str) -> bool {
    name.trim_end_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .ends_with(['*', '＊'])
}

#[test]
fn only_terminal_star_disables() {
    for name in ["*前缀", "＊前缀", "1920*462", "16＊2", "正常"] {
        assert!(!disabled_name(name));
    }
    for name in ["型号*", "型号＊", "型号* \t", "型号＊　\u{feff}"] {
        assert!(disabled_name(name));
    }
}
