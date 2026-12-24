// 构建时嵌入独立 CLI，使旧版仅替换主 EXE 的更新方式也能补齐 Agent 入口。
use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=DIYTOOLS_AGENT_CLI_PATH");
    println!("cargo:rerun-if-env-changed=CARGO_TARGET_DIR");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && env::var_os("CARGO_FEATURE_AGENT_TOOLS").is_some()
    {
        let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../..");
        let cli = if let Some(path) = env::var_os("DIYTOOLS_AGENT_CLI_PATH") {
            PathBuf::from(path)
        } else {
            let target = env::var_os("CARGO_TARGET_DIR").map(|path| {
                let path = PathBuf::from(path);
                if path.is_absolute() { path } else { root.join(path) }
            })
                .unwrap_or_else(|| root.join("packages/agent-cli/target"));
            target.join("release/diytools-agent.exe")
        };
        let cli = fs::canonicalize(&cli).unwrap_or_else(|_| panic!(
            "Agent CLI missing: {}. Build packages/agent-cli first, or set DIYTOOLS_AGENT_CLI_PATH.", cli.display()));
        println!("cargo:rerun-if-changed={}", cli.display());
        let bytes = fs::read(&cli).expect("Cannot read Agent CLI");
        let offset = bytes.get(0x3c..0x40).and_then(|v| v.try_into().ok()).map(u32::from_le_bytes).unwrap_or(0) as usize;
        assert!(bytes.starts_with(b"MZ") && offset >= 0x40
            && bytes.get(offset..offset.saturating_add(6)) == Some(&b"PE\0\0\x64\x86"[..]),
            "Agent CLI must be a valid Windows x64 PE executable");
        let optional_size = u16::from_le_bytes(bytes.get(offset + 20..offset + 22).expect("Missing PE header").try_into().unwrap()) as usize;
        let sections = u16::from_le_bytes(bytes.get(offset + 6..offset + 8).expect("Missing PE sections").try_into().unwrap()) as usize;
        assert!(optional_size >= 112 && sections > 0
            && bytes.get(offset + 24..offset + 26) == Some(&[0x0b, 0x02][..])
            && bytes.len() >= offset + 24 + optional_size + sections * 40,
            "Agent CLI must contain complete PE32+ headers and section table");
        // 复制到 OUT_DIR，include_bytes 不依赖路径中的引号或非 ASCII 字符。
        fs::write(PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("diytools-agent.exe"), bytes)
            .expect("Cannot stage embedded Agent CLI");
    }
    println!("cargo:rerun-if-env-changed=DIYTOOLS_COST_READER_PATH");
    let bytes=if let Some(path)=env::var_os("DIYTOOLS_COST_READER_PATH") {
        println!("cargo:rerun-if-changed={}",PathBuf::from(&path).display());
        let bytes=fs::read(path).expect("Cannot read public Excel reader");assert!(bytes.starts_with(b"MZ"),"Invalid Excel reader executable");bytes
    } else {
        assert!(env::var("PROFILE").as_deref()!=Ok("release") || env::var("CARGO_CFG_TARGET_OS").as_deref()!=Ok("windows"),"Build tools/build-cost-reader.ps1 first and set DIYTOOLS_COST_READER_PATH");Vec::new()
    };
    fs::write(PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("cost-reader.exe"),bytes).expect("Cannot embed Excel reader");
    // 防止将未开启 VITE_DETAIL_LAB=1 的正式前端 dist 静默嵌进 detail-lab 隔离测试包。
    if env::var_os("CARGO_FEATURE_DETAIL_LAB").is_some()
        && env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_some()
    {
        // 隔离构建必须核验 Tauri 本次实际嵌入的目录，不能误读旧 dist。
        let override_config=env::var("TAURI_CONFIG").ok()
            .and_then(|raw|serde_json::from_str::<serde_json::Value>(&raw).ok()).unwrap_or_default();
        let frontend=override_config["build"]["frontendDist"].as_str().unwrap_or("../dist");
        let dist = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join(frontend);
        let wb = dist.join("workbench");
        let assets = dist.join("assets");
        for file in ["detail-map-ui.js", "detail-replace-ui.js", "index.html"] {
            println!("cargo:rerun-if-changed={}", wb.join(file).display());
        }
        println!("cargo:rerun-if-changed={}", assets.display());
        let has_ui = wb.join("detail-map-ui.js").is_file() && wb.join("detail-replace-ui.js").is_file();
        let has_csp = fs::read_to_string(wb.join("index.html"))
            .map(|html| html.contains("detail-lab-img.localhost"))
            .unwrap_or(false);
        let has_bridge = fs::read_dir(&assets)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.path().extension().and_then(|s| s.to_str()) == Some("js"))
            .any(|entry| {
                fs::read_to_string(entry.path())
                    .map(|js| {
                        js.contains("detail_lab")
                            && js.contains("detailLabListenProgress")
                            && js.contains("detailLabThumbUrl")
                            && js.contains("detailLabBridgeEvents")
                    })
                    .unwrap_or(false)
            });
        assert!(
            has_ui && has_csp && has_bridge,
            "detail-lab 隔离测试构建缺少隔离前端产物（has_ui={has_ui}, has_csp={has_csp}, has_bridge={has_bridge}）：请先设置 VITE_DETAIL_LAB=1 执行前端 build（并配置 TAURI_CONFIG），严禁复用正式版 dist"
        );
    }
    // 旧助手仅替换签名 EXE，将白名单内的运行文件一起嵌入。
    println!("cargo:rerun-if-env-changed=DIYTOOLS_DETAIL_READER");
    if env::var_os("CARGO_FEATURE_DETAIL_LAB").is_some() && env::var_os("CARGO_FEATURE_FORMAL_NAS_CLIENT").is_some() && env::var_os("CARGO_FEATURE_NAS_ACCEPTANCE").is_none() {
        let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
        let mut entries = String::from("&[");
        if env::var("PROFILE").as_deref() == Ok("release") {
            let reader = PathBuf::from(env::var_os("DIYTOOLS_DETAIL_READER").expect("请指定 Release reader"));
            for name in include_str!("../../../tools/reader-runtime.txt").lines() {
                let file = reader.join(name).canonicalize().expect("缺少 reader 运行文件");
                println!("cargo:rerun-if-changed={}", file.display());
                entries.push_str(&format!("({name:?},include_bytes!({file:?}) as &[u8]),"));
            }
        }
        entries.push(']');
        fs::write(out.join("reader.rs"), entries).unwrap();
    }
    tauri_build::build()
}
