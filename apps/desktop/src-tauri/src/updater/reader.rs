// 仅处理编译进 EXE 的固定相对路径。逐层检查目录，绝不遍历、替换或复制 LabData。
use super::plain_path;
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

fn ensure_parent(root: &Path, name: &str) -> io::Result<PathBuf> {
    let mut dir = root.join("reader");
    for part in name.split('/') {
        match fs::create_dir(&dir) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
        plain_path(&dir).map_err(io::Error::other)?;
        dir.push(part);
    }
    Ok(dir)
}

pub(super) fn install(
    root: &Path,
    update: &Path,
    files: &[(&str, &[u8])],
    receipt: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let stage = update.join("reader-backup");
    fs::create_dir(&stage).map_err(|e| e.to_string())?;
    let mut changes = Vec::new();
    let apply = (|| -> io::Result<()> {
        for (i, &(name, bytes)) in files.iter().enumerate() {
            let dest = ensure_parent(root, name)?;
            let old = stage.join(format!("{i}.old"));
            let new = stage.join(format!("{i}.new"));
            let exists = match fs::symlink_metadata(&dest) {
                Ok(meta) => {
                    plain_path(&dest).map_err(io::Error::other)?;
                    if !meta.is_file() {
                        return Err(io::Error::other("运行文件路径异常"));
                    }
                    if meta.len() == bytes.len() as u64 && fs::read(&dest)? == bytes {
                        continue;
                    }
                    true
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => false,
                Err(e) => return Err(e),
            };
            let mut file = fs::File::create_new(&new)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            if exists {
                fs::rename(&dest, &old)?;
            }
            changes.push((dest.clone(), old, exists, false));
            fs::rename(&new, &dest)?;
            changes.last_mut().unwrap().3 = true;
            if fs::read(&dest)? != bytes {
                return Err(io::Error::other("reader 回读不一致"));
            }
        }
        receipt().map_err(io::Error::other)
    })();
    if let Err(e) = apply {
        // 文件被占用或回执失败时按相反顺序还原，不终止任何进程。
        let mut errors = vec![e.to_string()];
        for (i, (dest, old, exists, written)) in changes.into_iter().enumerate().rev() {
            let restore = (|| -> io::Result<()> {
                if written {
                    fs::rename(&dest, stage.join(format!("{i}.failed")))?;
                }
                if exists {
                    fs::rename(old, &dest)?;
                }
                Ok(())
            })();
            if let Err(err) = restore {
                errors.push(format!("恢复 {} 失败：{err}", dest.display()));
            }
        }
        let message = errors.join("；");
        let _ = fs::write(stage.join("error.txt"), &message);
        return Err(message);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_receipt_restores_old_and_missing_files() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path();
        fs::create_dir(path.join("reader")).unwrap();
        fs::write(path.join("reader/a"), b"old").unwrap();
        assert!(
            install(path, path, &[("a", b"new"), ("sub/b", b"new")], || Err(
                "回执失败".into()
            ))
            .is_err()
        );
        assert_eq!(fs::read(path.join("reader/a")).unwrap(), b"old");
        assert!(!path.join("reader/sub/b").exists());
    }
}
