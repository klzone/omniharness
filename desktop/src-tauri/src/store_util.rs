//! 临时层存储的通用文件工具（从 worklog_records 迁出；task_store 等共用，避免 store 模块互环）。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// id 形状：非空、不超过 80 字符、只含 ASCII 字母数字与 - / _。
pub fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().count() <= MAX_ID_CHARS
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn assert_record_id(id: &str) -> Result<(), String> {
    if !is_safe_id(id) {
        return Err(format!(
            "记录编号不合法（只允许字母、数字、- 与 _，最多 {MAX_ID_CHARS} 字符）：{id:?}"
        ));
    }
    Ok(())
}

/// 工作目录必须是绝对路径，避免相对路径把文件落到进程当前目录。
pub(crate) fn assert_work_root(root: &Path) -> Result<(), String> {
    if root.as_os_str().is_empty() {
        return Err("工作目录为空，无法读写工作记录。".to_string());
    }
    if !root.is_absolute() {
        return Err(format!("工作目录必须是绝对路径：{}", root.display()));
    }
    Ok(())
}

/// 日期形状 YYYY-MM-DD，并校验月/日范围（不做跨月日数校验）。
pub fn is_date_shape(date: &str) -> bool {
    let bytes = date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    if !date[0..4].bytes().all(|b| b.is_ascii_digit())
        || !date[5..7].bytes().all(|b| b.is_ascii_digit())
        || !date[8..10].bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let month: u32 = date[5..7].parse().unwrap_or(0);
    let day: u32 = date[8..10].parse().unwrap_or(0);
    (1..=12).contains(&month) && (1..=31).contains(&day)
}

/// 新建写入：临时文件 + fsync + 硬链接发布；目标已存在时硬链接原子失败，绝不覆盖。
pub(crate) fn write_new_atomically(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = target
        .parent()
        .ok_or_else(|| format!("目标没有父目录：{}", target.display()))?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "record".to_string());
    let temp = temp_path(dir, &name);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| format!("无法创建临时文件（{}）：{}", temp.display(), e))?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&temp);
        return Err(format!("写入临时文件失败（{}）：{}", temp.display(), e));
    }
    drop(file);
    let result = match fs::hard_link(&temp, target) {
        Ok(()) => {
            let _ = fs::File::open(dir).and_then(|dir| dir.sync_all());
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(format!(
            "目标已存在，新建不会覆盖：{}",
            target.display()
        )),
        Err(e) => Err(format!(
            "发布文件失败（{}）：{}；目标未被改动",
            target.display(),
            e
        )),
    };
    let _ = fs::remove_file(&temp);
    result
}

/// 改写：临时文件 + fsync + rename；失败清理临时文件，原文件不动。
pub(crate) fn write_replace_atomically(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = target
        .parent()
        .ok_or_else(|| format!("目标没有父目录：{}", target.display()))?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "record".to_string());
    let temp = temp_path(dir, &name);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| format!("无法创建临时文件（{}）：{}", temp.display(), e))?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&temp);
        return Err(format!("写入临时文件失败（{}）：{}", temp.display(), e));
    }
    drop(file);
    match fs::rename(&temp, target) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&temp);
            Err(format!(
                "替换文件失败（{}）：{}；原文件保持不变",
                target.display(),
                e
            ))
        }
    }
}

/// YAML 双引号标量：用 JSON 转义保证引号、换行、控制字符都能稳定往返。
pub(crate) fn yaml_scalar(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

pub(crate) fn yaml_opt(value: &Option<String>) -> String {
    match value {
        Some(text) => yaml_scalar(text),
        None => "null".to_string(),
    }
}

/// 可选文本归一化：去空白；空白视作未设置。
pub(crate) fn normalize_opt(value: Option<String>) -> Option<String> {
    value.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

/// 生成带前缀的 id：<prefix>-<秒>-<进程号>-<序号>。
pub(crate) fn new_file_id(prefix: &str, now: f64) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    format!(
        "{prefix}-{}-{}-{}",
        now.floor() as i64,
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

/// 拆出 frontmatter 原文与正文。正文去掉一个分隔空行和尾部换行。
pub fn split_frontmatter(raw: &str) -> Result<(String, String), String> {
    let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let mut lines = text.split_inclusive('\n');
    let first = lines.next().ok_or_else(|| "文件为空".to_string())?;
    let first_text = first.trim_end_matches(|c: char| c == '\r' || c == '\n');
    if first_text != "---" {
        return Err("缺少 frontmatter 起始围栏".to_string());
    }
    let mut offset = first.len();
    let mut inner = String::new();
    for line in lines {
        let line_text = line.trim_end_matches(|c: char| c == '\r' || c == '\n');
        if line_text == "---" {
            let rest = &text[offset + line.len()..];
            let mut body = rest.to_string();
            if let Some(stripped) = body.strip_prefix('\n') {
                body = stripped.to_string();
            }
            let body = body
                .trim_end_matches(|c: char| c == '\n' || c == '\r')
                .to_string();
            return Ok((inner, body));
        }
        inner.push_str(line);
        offset += line.len();
    }
    Err("frontmatter 没有闭合围栏".to_string())
}

/// 记录/任务编号的最大字符数（is_safe_id / assert_record_id 共用）。
pub(crate) const MAX_ID_CHARS: usize = 80;

use std::sync::atomic::{AtomicU64, Ordering};

pub(crate) static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn temp_path(dir: &Path, name: &str) -> PathBuf {
    let stamp = format!(
        "{}-{}",
        std::process::id(),
        TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    dir.join(format!(".{name}.{stamp}.tmp"))
}

/// 限制同目录 `<base_name>.bak-*` 备份数量，按修改时间倒序保留最近 `keep` 份，淘汰更早的备份。
pub(crate) fn prune_timestamped_backups(dir: &Path, base_name: &str, keep: usize) {
    let prefix = format!("{base_name}.bak-");
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<(std::time::SystemTime, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with(&prefix) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let modified = meta
            .modified()
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        items.push((modified, name, path));
    }
    if items.len() <= keep {
        return;
    }
    items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, _, path) in items.into_iter().skip(keep) {
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_dir() {
                let _ = fs::remove_dir_all(&path);
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

/// 当日志文件达到 `max_bytes` 时执行轮转（`<path>.1` .. `<path>.<backups>`）。
pub(crate) fn rotate_log_if_needed(path: &Path, max_bytes: u64, backups: usize) {
    if backups == 0 || max_bytes == 0 {
        return;
    }
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if !meta.file_type().is_file() || meta.len() < max_bytes {
        return;
    }
    let base = path.as_os_str().to_string_lossy().to_string();
    for idx in (1..=backups).rev() {
        let dst = PathBuf::from(format!("{base}.{idx}"));
        if idx == backups {
            let _ = fs::remove_file(&dst);
        }
        let src = if idx == 1 {
            path.to_path_buf()
        } else {
            PathBuf::from(format!("{base}.{}", idx - 1))
        };
        if src.exists() {
            let _ = fs::rename(&src, &dst);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prune_timestamped_backups_keeps_newest_n() {
        let dir = std::env::temp_dir().join(format!(
            "omnidesk-prune-bak-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        for i in 1..=5 {
            let p = dir.join(format!("item.md.bak-{i:04}"));
            fs::write(&p, format!("v{i}")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        // 不应误删固定 .bak 或主文件
        fs::write(dir.join("item.md"), "main").unwrap();
        fs::write(dir.join("item.md.bak"), "fixed").unwrap();

        prune_timestamped_backups(&dir, "item.md", 3);

        assert!(dir.join("item.md").exists());
        assert!(dir.join("item.md.bak").exists());
        let mut kept: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("item.md.bak-"))
            .collect();
        kept.sort();
        assert_eq!(
            kept,
            vec!["item.md.bak-0003", "item.md.bak-0004", "item.md.bak-0005"]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotate_log_if_needed_rotates_and_caps_backups() {
        let dir = std::env::temp_dir().join(format!(
            "omnidesk-rot-log-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("test.log");
        for round in 1..=5 {
            fs::write(&log, vec![b'a'; 64]).unwrap();
            rotate_log_if_needed(&log, 32, 3);
            assert!(!log.exists(), "round {round} rotated");
        }
        assert!(dir.join("test.log.1").exists());
        assert!(dir.join("test.log.2").exists());
        assert!(dir.join("test.log.3").exists());
        assert!(!dir.join("test.log.4").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
