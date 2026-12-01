//! 正式 Wiki 写入的唯一宿主入口（Plan 4：单写入器、版本、Diff、回滚）。
//!
//! 边界与职责：
//!   * 目标只允许五类 Wiki 目录（`wiki_page::WIKI_TYPES`）内的 Markdown 页；
//!     `raw/` 与 `inbox/` 永远拒绝，路径穿越、隐藏目录与符号链接逐层拒绝；
//!   * 已存在的目标必须带 `expected_sha256`，沿用 `vault_write` 的冲突语义拒写；
//!   * 每次更新先把旧文复制到
//!     `知识库/.history/<相对路径>/<unixts>-<旧sha8>.md`，再走 `vault_write` 的
//!     原子替换，写入后重新读取校验；
//!   * `知识库/.history/history.jsonl` 一行一操作，记录新旧 sha、快照、Diff 摘要、
//!     任务 id 与幂等键 `op_id`；
//!   * 回滚 = 用历史快照经同一入口写回，`action=rollback`，形成新版本而不抹历史。
//!
//! 串行化：`WIKI_WRITE_LOCK` 保证同一进程内所有 Wiki 写入依次执行。多 Agent 可以
//! 并行分析、产出更新计划，但写文件统一经 `apply_wiki_update` 这一个通道。
//!
//! 已知边界：普通文件系统没有跨文件事务。任一步返回错误时本模块会撤销已做的
//! 写入并恢复旧正文；进程在“正文已替换、台账尚未追加”之间崩溃的窗口仍存在，
//! 与 `vault_write` 的跨进程窗口一样如实保留，不宣称已消除。

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::app_paths::resolve_real_path;
use crate::knowledge_vault::{
    assert_vault_root_allowed, is_excluded_dir_name, read_vault_note, resolve_vault_file,
    VaultNote, VAULT_MAX_NOTE_BYTES,
};
use crate::wiki_page;
use crate::vault_write::{self, CONFLICT_PREFIX};
use crate::writing_diff;

/// 版本历史根目录（相对知识库根）。
pub const HISTORY_DIR: &str = "知识库/.history";
/// 版本台账（JSONL，一行一操作）。
pub const HISTORY_LOG_REL: &str = "知识库/.history/history.jsonl";

pub const ACTION_CREATE: &str = "create";
pub const ACTION_UPDATE: &str = "update";
pub const ACTION_ROLLBACK: &str = "rollback";
/// 幂等命中时返回的动作名：没有发生新的写入。
pub const ACTION_ALREADY_APPLIED: &str = "already_applied";

/// 进程内唯一写入闸门。
///
/// 多 Agent 可以并行调查与规划，但正式 Wiki 写入永远经本模块排队串行；
/// 这样版本快照、台账与索引刷新不会互相穿插。
static WIKI_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn lock_writes() -> std::sync::MutexGuard<'static, ()> {
    // 单测里断言 panic 会毒化互斥锁；毒化后仍继续串行，不把一次失败扩散成永久拒写。
    WIKI_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 一次 Wiki 写入请求。字段名即计划（Plan 5 kplan）与宿主之间的契约。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WikiUpdateOperation {
    /// 知识库根内相对路径，必须落在五类 Wiki 目录白名单内。
    pub path: String,
    /// 新的完整正文（含 Frontmatter）。
    pub content: String,
    /// 目标已存在时必须提供：写入前读到的 sha256。
    #[serde(default)]
    pub expected_sha256: Option<String>,
    /// 来源任务 id（Plan 5 整合批次等），没有时为空。
    #[serde(default)]
    pub task_id: Option<String>,
    /// 幂等键。同 op_id + 同新内容重复请求返回 already_applied。
    #[serde(default)]
    pub op_id: Option<String>,
}

/// 写入结果。`already_applied` 为 true 时没有发生新的磁盘写入。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WikiWriteResult {
    pub action: String,
    pub path: String,
    pub old_sha256: String,
    pub new_sha256: String,
    pub old_snapshot: Option<String>,
    pub diff_summary: String,
    pub op_id: String,
    pub already_applied: bool,
    /// 写入后索引刷新是否成功。失败只记 issue，不掩盖写入结果。
    pub index_refreshed: bool,
    pub index_issue: Option<String>,
}

/// history.jsonl 的一行。全部字段带 serde default，手改或损坏行在读取时跳过。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WikiHistoryEntry {
    #[serde(default)]
    pub at: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub old_sha256: String,
    #[serde(default)]
    pub new_sha256: String,
    #[serde(default)]
    pub old_snapshot: Option<String>,
    #[serde(default)]
    pub diff_summary: String,
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub op_id: String,
}

/// 一节的变化类型（用于 Diff 摘要）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WikiSectionChange {
    pub title: String,
    /// added / removed / changed
    pub kind: String,
}

fn allowed_dirs_text() -> String {
    wiki_page::WIKI_DIRS
        .iter()
        .filter(|(_, kind)| wiki_page::WIKI_TYPES.contains(kind))
        .map(|(dir, _)| *dir)
        .collect::<Vec<_>>()
        .join("、")
}

/// 目标路径校验（不触碰文件系统）。
///
/// 只接受五类 Wiki 目录内的 Markdown 页；`raw/` 与 `inbox/` 显式拒绝，
/// `..`、绝对路径、反斜杠、隐藏/排除目录与旧概念目录一律拒绝。
fn validate_wiki_path(relative: &str) -> Result<String, String> {
    let raw = relative.trim();
    if raw.is_empty() {
        return Err("请提供 Wiki 页相对路径。".to_string());
    }
    if raw.contains('\\') {
        return Err(format!("路径必须使用 / 分隔：{raw}"));
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        return Err(format!("只接受知识库内的相对路径：{raw}"));
    }
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => {
                let name = name.to_string_lossy().to_string();
                if name.is_empty() || name.starts_with('.') || is_excluded_dir_name(&name) {
                    return Err(format!("目标不能落在隐藏或被排除的目录内：{raw}"));
                }
                parts.push(name);
            }
            _ => return Err(format!("路径包含非法片段（..、绝对路径或根前缀）：{raw}")),
        }
    }
    let normalized = parts.join("/");
    if normalized == "raw" || normalized.starts_with("raw/") {
        return Err(format!("raw/ 是只读原始资料，不能由 Wiki 写入器修改：{normalized}"));
    }
    if normalized == "inbox" || normalized.starts_with("inbox/") {
        return Err(format!("inbox/ 是待整理材料，不是正式 Wiki 页：{normalized}"));
    }
    let Some(kind) = wiki_page::infer_wiki_type(&normalized) else {
        return Err(format!(
            "目标不在 Wiki 目录白名单内：{normalized}；允许目录：{}",
            allowed_dirs_text()
        ));
    };
    if !wiki_page::WIKI_TYPES.contains(&kind) {
        return Err(format!(
            "目标目录不是五类 Wiki 页目录（{kind}）：{normalized}"
        ));
    }
    let extension = Path::new(&normalized)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !vault_write::VAULT_WRITE_EXTS.contains(&extension.as_str()) {
        return Err(format!(
            "只能写入 {} 文件：{normalized}",
            vault_write::VAULT_WRITE_EXTS.join(" / ")
        ));
    }
    Ok(normalized)
}

/// 供整合计划（Plan 5）校验目标路径的只读入口。
///
/// 语义与写入前的 `validate_wiki_path` 完全一致：五类 Wiki 目录、Markdown
/// 扩展名、拒绝 raw/ 与 inbox/、拒绝穿越与隐藏目录。这里只暴露校验结果，
/// 不改变写入流程本身。
pub fn validate_wiki_target(relative: &str) -> Result<String, String> {
    validate_wiki_path(relative)
}

fn normalize_sha256(value: &str) -> Result<String, String> {
    let normalized = value.trim().to_ascii_lowercase();
    if normalized.len() != 64 || !normalized.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("版本标识必须是 64 位 sha256 十六进制字符串。".to_string());
    }
    Ok(normalized)
}

/// 历史路径校验（不触碰文件系统）：必须正好落在 `知识库/.history/` 下。
fn assert_history_rel(relative: &str) -> Result<PathBuf, String> {
    let path = Path::new(relative);
    if path.is_absolute() {
        return Err(format!("版本历史只能使用相对路径：{relative}"));
    }
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => parts.push(name.to_string_lossy().to_string()),
            _ => return Err(format!("版本历史路径包含非法片段：{relative}")),
        }
    }
    if parts.len() < 2
        || parts[0] != "知识库"
        || parts[1] != wiki_page::WIKI_HISTORY_DIR_NAME
    {
        return Err(format!("版本历史只能写入 {HISTORY_DIR}/ 下：{relative}"));
    }
    for part in parts.iter().skip(2) {
        if part.starts_with('.') || is_excluded_dir_name(part) {
            return Err(format!("版本历史路径不能进入隐藏或被排除目录：{relative}"));
        }
    }
    Ok(path.to_path_buf())
}

/// 逐层确认父目录存在且不是符号链接；缺失的目录只在白名单链内创建。
///
/// `allow_history` 只放行 `知识库/.history` 这一层，其他隐藏/排除目录仍拒绝。
fn ensure_dir_chain(
    root_real: &Path,
    relative_dir: &Path,
    allow_history: bool,
) -> Result<PathBuf, String> {
    let mut current = root_real.to_path_buf();
    for component in relative_dir.components() {
        let Component::Normal(name) = component else {
            return Err(format!("目录路径包含非法片段：{}", relative_dir.display()));
        };
        let name_text = name.to_string_lossy().to_string();
        let is_history = allow_history && name_text == wiki_page::WIKI_HISTORY_DIR_NAME;
        if !is_history && (name_text.starts_with('.') || is_excluded_dir_name(&name_text)) {
            return Err(format!(
                "拒绝在隐藏或被排除的目录内创建目录：{}",
                relative_dir.display()
            ));
        }
        current.push(name);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("拒绝写入符号链接目录：{}", current.display()));
                }
                if !meta.is_dir() {
                    return Err(format!("上级路径不是目录：{}", current.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current)
                    .map_err(|e| format!("创建目录失败（{}）：{}", current.display(), e))?;
            }
            Err(e) => {
                return Err(format!(
                    "无法确认目录状态（{}）：{}",
                    current.display(),
                    e
                ));
            }
        }
    }
    let resolved = resolve_real_path(&current)?;
    if !resolved.starts_with(root_real) {
        return Err(format!("拒绝写入知识库根之外：{}", current.display()));
    }
    Ok(resolved)
}

/// 读取目标当前状态：不存在返回 None；存在时逐层拒绝符号链接并读出正文。
fn read_existing(root: &Path, relative: &str) -> Result<Option<VaultNote>, String> {
    let lexical = root.join(relative);
    match fs::symlink_metadata(&lexical) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("无法确认目标是否存在（{relative}）：{e}")),
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("目标位置是符号链接，拒绝写入：{relative}"));
            }
            if !meta.is_file() {
                return Err(format!("目标不是普通文件，拒绝写入：{relative}"));
            }
            resolve_vault_file(root, relative)?;
            read_vault_note(root, relative).map(Some)
        }
    }
}

fn now_unix_secs() -> i64 {
    crate::task_shell::now_secs() as i64
}

fn now_rfc3339() -> String {
    // 版本台账统一用 UTC 记录时刻；页面快照文件名另用 Unix 秒，便于排序。
    crate::knowledge_ingest::rfc3339_local(now_unix_secs(), 0)
}

fn generate_op_id(prefix: &str, new_sha256: &str) -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{prefix}-{nanos}-{}", &new_sha256[..8.min(new_sha256.len())])
}

fn history_rel_for(page_rel: &str) -> String {
    format!("{HISTORY_DIR}/{page_rel}")
}

/// 把旧文复制为不可变快照。返回（快照相对路径，是否本次新建）。
fn write_snapshot(
    root: &Path,
    page_rel: &str,
    old_sha256: &str,
    old_content: &str,
) -> Result<(String, bool), String> {
    let dir_rel_text = history_rel_for(page_rel);
    let dir_rel = assert_history_rel(&dir_rel_text)?;
    ensure_dir_chain(root, &dir_rel, true)?;
    let short: String = old_sha256.chars().take(8).collect();
    let file_rel = format!("{dir_rel_text}/{}-{short}.md", now_unix_secs());
    assert_history_rel(&file_rel)?;
    let target = root.join(&file_rel);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!("快照位置不是普通文件：{file_rel}"));
            }
            let existing = fs::read_to_string(&target)
                .map_err(|e| format!("读取既有快照失败（{file_rel}）：{e}"))?;
            if existing == old_content {
                Ok((file_rel, false))
            } else {
                Err(format!(
                    "同一秒内出现同名快照且内容不一致（{file_rel}）；请重试。"
                ))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            vault_write::write_new_atomically(&target, old_content.as_bytes())?;
            Ok((file_rel, true))
        }
        Err(e) => Err(format!("无法确认快照状态（{file_rel}）：{e}")),
    }
}

fn append_history(root: &Path, entry: &WikiHistoryEntry) -> Result<(), String> {
    let target_rel = assert_history_rel(HISTORY_LOG_REL)?;
    let parent = target_rel
        .parent()
        .ok_or_else(|| "版本台账路径没有父目录".to_string())?;
    ensure_dir_chain(root, parent, true)?;
    let target = root.join(HISTORY_LOG_REL);
    let line = serde_json::to_string(entry)
        .map_err(|e| format!("版本台账记录无法序列化：{e}"))?
        + "\n";
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("版本台账不能是符号链接：{HISTORY_LOG_REL}"));
            }
            if !meta.is_file() {
                return Err(format!("版本台账不是普通文件：{HISTORY_LOG_REL}"));
            }
            let mut text = fs::read_to_string(&target)
                .map_err(|e| format!("读取版本台账失败：{e}"))?;
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&line);
            vault_write::write_atomically(&target, text.as_bytes())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            vault_write::write_new_atomically(&target, line.as_bytes())
        }
        Err(e) => Err(format!("无法确认版本台账状态：{e}")),
    }
}

/// 读取全部有效台账行；损坏行与空行跳过。
fn read_history_entries(root: &Path) -> Result<Vec<WikiHistoryEntry>, String> {
    assert_history_rel(HISTORY_LOG_REL)?;
    let target = root.join(HISTORY_LOG_REL);
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("版本台账不能是符号链接：{HISTORY_LOG_REL}"));
            }
            if !meta.is_file() {
                return Err(format!("版本台账不是普通文件：{HISTORY_LOG_REL}"));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("无法确认版本台账状态：{e}")),
    }
    let text = fs::read_to_string(&target).map_err(|e| format!("读取版本台账失败：{e}"))?;
    Ok(text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter_map(|line| serde_json::from_str::<WikiHistoryEntry>(line).ok())
        .collect())
}

fn find_op_record(root: &Path, op_id: &str) -> Result<Option<WikiHistoryEntry>, String> {
    Ok(read_history_entries(root)?
        .into_iter()
        .find(|entry| entry.op_id == op_id))
}

// ---------------------------------------------------------------------------
// Diff：复用 writing_diff::section_diffs 的逐句比较，把 Wiki 的 `## 标题` 映射成
// 带编号的临时小节（section_diffs 契约要求 `## n. 标题`），再映射回标题。
// ---------------------------------------------------------------------------

fn split_wiki_sections(body: &str) -> Vec<(String, String)> {
    let normalized = body.replace("\r\n", "\n").replace('\r', "\n");
    let mut sections: Vec<(String, String)> = Vec::new();
    let mut current: Option<(String, Vec<String>)> = None;
    for line in normalized.split('\n') {
        if let Some(rest) = line.strip_prefix("## ") {
            if let Some((title, lines)) = current.take() {
                sections.push((title, lines.join("\n").trim().to_string()));
            }
            current = Some((rest.trim().to_string(), Vec::new()));
        } else if let Some((_, lines)) = current.as_mut() {
            lines.push(line.to_string());
        }
    }
    if let Some((title, lines)) = current.take() {
        sections.push((title, lines.join("\n").trim().to_string()));
    }
    // 规范里节标题唯一；遇到重复标题保留首次出现，避免摘要重复计数。
    let mut unique: Vec<(String, String)> = Vec::new();
    for (title, content) in sections {
        if title.is_empty() || unique.iter().any(|(known, _)| known == &title) {
            continue;
        }
        unique.push((title, content));
    }
    unique
}

fn section_content<'a>(sections: &'a [(String, String)], title: &str) -> &'a str {
    sections
        .iter()
        .find(|(known, _)| known == title)
        .map(|(_, content)| content.as_str())
        .unwrap_or("")
}

fn union_titles(old: &[(String, String)], new: &[(String, String)]) -> Vec<String> {
    let mut titles: Vec<String> = Vec::new();
    for (title, _) in old {
        titles.push(title.clone());
    }
    for (title, _) in new {
        if !titles.iter().any(|known| known == title) {
            titles.push(title.clone());
        }
    }
    titles
}

fn numbered_text(sections: &[(String, String)], order: &[String]) -> String {
    let mut out = String::from("# 合成 Wiki 页\n");
    for (index, title) in order.iter().enumerate() {
        out.push_str(&format!(
            "\n## {}. {}\n\n{}\n",
            index + 1,
            title,
            section_content(sections, title)
        ));
    }
    out
}

fn normalized_body(text: &str) -> String {
    text.replace("\r\n", "\n")
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 计算两版正文的节级变化。新增/删除按标题集合判定，修改交给 section_diffs。
pub fn wiki_section_changes(old: &str, new: &str) -> Vec<WikiSectionChange> {
    let old_sections = split_wiki_sections(old);
    let new_sections = split_wiki_sections(new);
    let order = union_titles(&old_sections, &new_sections);
    let mut changes: Vec<WikiSectionChange> = Vec::new();

    for title in order.iter() {
        let in_old = old_sections.iter().any(|(known, _)| known == title);
        let in_new = new_sections.iter().any(|(known, _)| known == title);
        if !in_old && in_new {
            changes.push(WikiSectionChange {
                title: title.clone(),
                kind: "added".to_string(),
            });
        } else if in_old && !in_new {
            changes.push(WikiSectionChange {
                title: title.clone(),
                kind: "removed".to_string(),
            });
        }
    }

    // 两版都存在的节交给 writing_diff::section_diffs 判定逐句变化。
    let old_numbered = numbered_text(&old_sections, &order);
    let new_numbered = numbered_text(&new_sections, &order);
    let mut changed_titles: Vec<String> = Vec::new();
    for diff in writing_diff::section_diffs(&old_numbered, &new_numbered) {
        if let Some(title) = order.get(diff.section_no.saturating_sub(1) as usize) {
            changed_titles.push(title.clone());
        }
    }
    // 合成文本解析失败（例如正文里有意外的一级标题）时 section_diffs 返回空；
    // 此时退回整节文本比较，保证摘要不会漏报明显变化。
    if changed_titles.is_empty() {
        for title in order.iter() {
            let in_old = old_sections.iter().any(|(known, _)| known == title);
            let in_new = new_sections.iter().any(|(known, _)| known == title);
            if in_old
                && in_new
                && normalized_body(section_content(&old_sections, title))
                    != normalized_body(section_content(&new_sections, title))
            {
                changed_titles.push(title.clone());
            }
        }
    }
    for title in changed_titles {
        if !changes.iter().any(|change| change.title == title) {
            changes.push(WikiSectionChange {
                title,
                kind: "changed".to_string(),
            });
        }
    }
    changes
}

fn short_title(title: &str) -> String {
    let chars: Vec<char> = title.chars().take(30).collect();
    if chars.len() < title.chars().count() {
        format!("{}…", chars.into_iter().collect::<String>())
    } else {
        chars.into_iter().collect()
    }
}

/// 生成人读 Diff 摘要：增/删/改节数与每节标题。
pub fn summarize_diff(old: Option<&str>, new: &str) -> String {
    match old {
        None => {
            let sections = split_wiki_sections(new);
            if sections.is_empty() {
                "新建整页（无分节）".to_string()
            } else {
                format!(
                    "新建 {} 节：{}",
                    sections.len(),
                    sections
                        .iter()
                        .map(|(title, _)| short_title(title))
                        .collect::<Vec<_>>()
                        .join("、")
                )
            }
        }
        Some(old) => {
            if normalized_body(old) == normalized_body(new) {
                return "无变化".to_string();
            }
            let changes = wiki_section_changes(old, new);
            if changes.is_empty() {
                return "正文整体修改（无分节变化）".to_string();
            }
            let mut parts: Vec<String> = Vec::new();
            for kind in ["added", "removed", "changed"] {
                let titles: Vec<String> = changes
                    .iter()
                    .filter(|change| change.kind == kind)
                    .map(|change| short_title(&change.title))
                    .collect();
                if titles.is_empty() {
                    continue;
                }
                let label = match kind {
                    "added" => "新增",
                    "removed" => "删除",
                    _ => "修改",
                };
                parts.push(format!("{label} {} 节：{}", titles.len(), titles.join("、")));
            }
            parts.join("；")
        }
    }
}

/// 索引刷新失败只记 issue，不回滚正文。
fn refresh_index(root: &Path) -> (bool, Option<String>) {
    match crate::knowledge_ingest::sync_wiki_index(root) {
        Ok(_) => (true, None),
        Err(e) => (false, Some(format!("索引刷新失败：{e}"))),
    }
}

fn restore_old_content(root: &Path, relative: &str, old_content: &str) {
    let target = root.join(relative);
    let _ = vault_write::write_atomically(&target, old_content.as_bytes());
}

/// 正式 Wiki 写入入口。所有整合链路都走这里，进程内串行。
pub fn apply_wiki_update(
    root: &Path,
    operation: &WikiUpdateOperation,
) -> Result<WikiWriteResult, String> {
    let _guard = lock_writes();
    let root_real = assert_vault_root_allowed(root, None)?;
    apply_locked(&root_real, operation, None)
}

fn apply_locked(
    root: &Path,
    operation: &WikiUpdateOperation,
    forced_action: Option<&str>,
) -> Result<WikiWriteResult, String> {
    let relative = validate_wiki_path(&operation.path)?;
    if operation.content.len() as u64 > VAULT_MAX_NOTE_BYTES {
        return Err(format!(
            "正文 {} 字节，超过单文件上限 {VAULT_MAX_NOTE_BYTES} 字节；请拆分后再写入。",
            operation.content.len()
        ));
    }
    let new_sha256 = vault_write::content_sha256(&operation.content);
    let requested_op_id = operation
        .op_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    // 幂等：同 op_id 且同新内容直接返回，不重复写、不重复记账。
    if let Some(op_id) = requested_op_id.as_deref() {
        if let Some(record) = find_op_record(root, op_id)? {
            if record.path != relative {
                return Err(format!(
                    "op_id {op_id} 已用于其它目标（{}），拒绝复用。",
                    record.path
                ));
            }
            if record.new_sha256 != new_sha256 {
                return Err(format!(
                    "op_id {op_id} 已用于不同内容（{}），拒绝复用。",
                    record.new_sha256
                ));
            }
            return Ok(WikiWriteResult {
                action: ACTION_ALREADY_APPLIED.to_string(),
                path: relative,
                old_sha256: record.old_sha256,
                new_sha256: record.new_sha256,
                old_snapshot: record.old_snapshot,
                diff_summary: record.diff_summary,
                op_id: record.op_id,
                already_applied: true,
                index_refreshed: false,
                index_issue: None,
            });
        }
    }

    let existing = read_existing(root, &relative)?;
    let action = forced_action
        .map(str::to_string)
        .unwrap_or_else(|| {
            if existing.is_none() {
                ACTION_CREATE.to_string()
            } else {
                ACTION_UPDATE.to_string()
            }
        });
    if forced_action == Some(ACTION_ROLLBACK) && existing.is_none() {
        return Err(format!("要回滚的 Wiki 页当前不存在：{relative}"));
    }
    let task_id = operation
        .task_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string();
    let op_id = requested_op_id
        .clone()
        .unwrap_or_else(|| generate_op_id(&action, &new_sha256));

    match existing {
        None => {
            let parent = Path::new(&relative)
                .parent()
                .ok_or_else(|| format!("目标路径没有父目录：{relative}"))?;
            ensure_dir_chain(root, parent, false)?;
            let target = root.join(&relative);
            vault_write::write_new_atomically(&target, operation.content.as_bytes())?;
            let after = read_vault_note(root, &relative)?;
            if after.sha256 != new_sha256 || after.content != operation.content {
                let _ = fs::remove_file(&target);
                return Err("写入后重新读取的内容与请求不一致，新建已撤销。".to_string());
            }
            let diff_summary = summarize_diff(None, &operation.content);
            let entry = WikiHistoryEntry {
                at: now_rfc3339(),
                action: action.clone(),
                path: relative.clone(),
                old_sha256: String::new(),
                new_sha256: new_sha256.clone(),
                old_snapshot: None,
                diff_summary: diff_summary.clone(),
                task_id,
                op_id: op_id.clone(),
            };
            if let Err(e) = append_history(root, &entry) {
                let _ = fs::remove_file(&target);
                return Err(format!("写入后记录版本历史失败，已撤销新建：{e}"));
            }
            let (index_refreshed, index_issue) = refresh_index(root);
            Ok(WikiWriteResult {
                action,
                path: relative,
                old_sha256: String::new(),
                new_sha256,
                old_snapshot: None,
                diff_summary,
                op_id,
                already_applied: false,
                index_refreshed,
                index_issue,
            })
        }
        Some(old) => {
            let expected = operation
                .expected_sha256
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    format!("目标已存在，更新必须带 expected_sha256（写入前读到的版本）：{relative}")
                })?;
            let expected = normalize_sha256(expected)?;
            if old.sha256 != expected {
                return Err(format!(
                    "{CONFLICT_PREFIX} 文件已在写入期间被改动，写入已取消。路径：{relative}；当前版本：{}；期望版本：{expected}",
                    old.sha256
                ));
            }
            if old.sha256 == new_sha256 {
                return Ok(WikiWriteResult {
                    action: ACTION_ALREADY_APPLIED.to_string(),
                    path: relative,
                    old_sha256: old.sha256,
                    new_sha256,
                    old_snapshot: None,
                    diff_summary: "无变化".to_string(),
                    op_id,
                    already_applied: true,
                    index_refreshed: false,
                    index_issue: None,
                });
            }
            let (snapshot_rel, snapshot_new) =
                write_snapshot(root, &relative, &old.sha256, &old.content)?;
            let diff_summary = summarize_diff(Some(&old.content), &operation.content);
            let target = root.join(&relative);
            if let Err(e) = vault_write::write_atomically(&target, operation.content.as_bytes()) {
                if snapshot_new {
                    let _ = fs::remove_file(root.join(&snapshot_rel));
                }
                return Err(e);
            }
            let after = match read_vault_note(root, &relative) {
                Ok(note) => note,
                Err(e) => {
                    restore_old_content(root, &relative, &old.content);
                    return Err(format!("写入后重新读取失败，已恢复旧内容：{e}"));
                }
            };
            if after.sha256 != new_sha256 || after.content != operation.content {
                restore_old_content(root, &relative, &old.content);
                return Err("写入后重新读取的内容与请求不一致，已恢复旧内容。".to_string());
            }
            let entry = WikiHistoryEntry {
                at: now_rfc3339(),
                action: action.clone(),
                path: relative.clone(),
                old_sha256: old.sha256.clone(),
                new_sha256: new_sha256.clone(),
                old_snapshot: Some(snapshot_rel.clone()),
                diff_summary: diff_summary.clone(),
                task_id,
                op_id: op_id.clone(),
            };
            if let Err(e) = append_history(root, &entry) {
                restore_old_content(root, &relative, &old.content);
                if snapshot_new {
                    let _ = fs::remove_file(root.join(&snapshot_rel));
                }
                return Err(format!("写入后记录版本历史失败，已恢复旧内容：{e}"));
            }
            let (index_refreshed, index_issue) = refresh_index(root);
            Ok(WikiWriteResult {
                action,
                path: relative,
                old_sha256: old.sha256,
                new_sha256,
                old_snapshot: Some(snapshot_rel),
                diff_summary,
                op_id,
                already_applied: false,
                index_refreshed,
                index_issue,
            })
        }
    }
}

fn parse_snapshot_name(name: &str) -> Option<(i64, String)> {
    let stem = name.strip_suffix(".md")?;
    let (timestamp, sha8) = stem.split_once('-')?;
    let timestamp: i64 = timestamp.parse().ok()?;
    if sha8.len() != 8 || !sha8.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some((timestamp, sha8.to_ascii_lowercase()))
}

/// 在版本历史目录里找目标 sha 的快照正文；找不到时明确报错。
fn read_snapshot_content(root: &Path, page_rel: &str, target_sha256: &str) -> Result<String, String> {
    let dir_rel_text = history_rel_for(page_rel);
    let dir_rel = assert_history_rel(&dir_rel_text)?;
    let dir = root.join(&dir_rel);
    let meta = fs::symlink_metadata(&dir).map_err(|e| {
        format!("找不到该页的版本历史（{dir_rel_text}）：{e}")
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!("版本历史目录不是普通目录：{dir_rel_text}"));
    }
    let mut best: Option<(i64, String)> = None;
    for entry in fs::read_dir(&dir)
        .map_err(|e| format!("读取版本历史目录失败（{dir_rel_text}）：{e}"))?
    {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        let Some((timestamp, sha8)) = parse_snapshot_name(&name) else {
            continue;
        };
        if !target_sha256.starts_with(&sha8) {
            continue;
        }
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let Ok(content) = fs::read_to_string(entry.path()) else {
            continue;
        };
        if vault_write::content_sha256(&content) != target_sha256 {
            continue;
        }
        if best
            .as_ref()
            .map(|(known, _)| timestamp > *known)
            .unwrap_or(true)
        {
            best = Some((timestamp, content));
        }
    }
    best.map(|(_, content)| content).ok_or_else(|| {
        format!("版本历史里找不到 sha256={target_sha256} 的快照：{page_rel}")
    })
}

/// 回滚：从 `.history` 找到目标版本，经同一写入入口写回并记一条 rollback。
/// 形成新版本、不抹历史；找不到快照时返回明确错误。
pub fn rollback_wiki_page(
    root: &Path,
    path: &str,
    target_sha256: &str,
) -> Result<WikiWriteResult, String> {
    let _guard = lock_writes();
    let root_real = assert_vault_root_allowed(root, None)?;
    let relative = validate_wiki_path(path)?;
    let target_sha256 = normalize_sha256(target_sha256)?;
    let content = read_snapshot_content(&root_real, &relative, &target_sha256)?;
    let current = read_existing(&root_real, &relative)?
        .ok_or_else(|| format!("当前页面不存在，无法回滚：{relative}"))?;
    let operation = WikiUpdateOperation {
        path: relative,
        content,
        expected_sha256: Some(current.sha256),
        task_id: None,
        op_id: None,
    };
    apply_locked(&root_real, &operation, Some(ACTION_ROLLBACK))
}

/// 查询一页的版本链（按台账行序）。损坏行跳过，不 panic。
pub fn wiki_history(root: &Path, path: &str) -> Result<Vec<WikiHistoryEntry>, String> {
    let root_real = assert_vault_root_allowed(root, None)?;
    let relative = validate_wiki_path(path)?;
    Ok(read_history_entries(&root_real)?
        .into_iter()
        .filter(|entry| entry.path == relative)
        .collect())
}

/// 读取最近的知识库写入台账（新到旧）。只读 history.jsonl，损坏行跳过。
pub fn recent_history(root: &Path, limit: usize) -> Result<Vec<WikiHistoryEntry>, String> {
    let root_real = assert_vault_root_allowed(root, None)?;
    let limit = limit.max(1).min(200);
    let mut entries = read_history_entries(&root_real)?;
    entries.reverse();
    entries.truncate(limit);
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const PAGE: &str = "知识库/主题/专项检查.md";

    fn v1() -> String {
        "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 专项检查\ntags: [监督]\nsources: [src-abc]\n---\n\n一类单位专项检查要求。\n\n## 要点\n- 每季度不少于 1 次。\n".to_string()
    }

    fn v2() -> String {
        "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 专项检查\ntags: [监督]\nsources: [src-abc]\n---\n\n一类单位专项检查要求。\n\n## 要点\n- 每季度不少于 2 次。\n\n## 历史\n- was「每季度 1 次」until 2026-11。\n".to_string()
    }

    fn v3() -> String {
        "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 专项检查\n---\n\n另一份合成正文。\n\n## 要点\n- 每季度不少于 3 次。\n".to_string()
    }

    struct Fixture {
        base: PathBuf,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicUsize = AtomicUsize::new(0);
            let base = std::env::temp_dir().join(format!(
                "omnidesk-wiki-writer-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(&base).unwrap();
            crate::knowledge_ingest::init_vault(&base).unwrap();
            Self { base }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn op(path: &str, content: String, expected: Option<String>, op_id: Option<&str>) -> WikiUpdateOperation {
        WikiUpdateOperation {
            path: path.to_string(),
            content,
            expected_sha256: expected,
            task_id: Some("task-synthetic".to_string()),
            op_id: op_id.map(str::to_string),
        }
    }

    fn create(fx: &Fixture, content: String, op_id: &str) -> WikiWriteResult {
        apply_wiki_update(&fx.base, &op(PAGE, content, None, Some(op_id))).unwrap()
    }

    fn update(fx: &Fixture, content: String, expected: &str, op_id: &str) -> WikiWriteResult {
        apply_wiki_update(
            &fx.base,
            &op(PAGE, content, Some(expected.to_string()), Some(op_id)),
        )
        .unwrap()
    }

    #[test]
    fn create_and_update_snapshot_and_readback() {
        let fx = Fixture::new("roundtrip");
        let created = create(&fx, v1(), "op-create");
        assert_eq!(created.action, ACTION_CREATE);
        assert!(created.old_snapshot.is_none());
        assert!(created.index_refreshed);
        let page = fx.base.join(PAGE);
        assert_eq!(fs::read_to_string(&page).unwrap(), v1());
        assert_eq!(created.new_sha256, vault_write::content_sha256(&v1()));

        let updated = update(&fx, v2(), &created.new_sha256, "op-update");
        assert_eq!(updated.action, ACTION_UPDATE);
        assert_eq!(updated.old_sha256, created.new_sha256);
        let snapshot_rel = updated.old_snapshot.clone().expect("更新必须留下旧文快照");
        assert!(snapshot_rel.starts_with(HISTORY_DIR));
        assert_eq!(fs::read_to_string(fx.base.join(&snapshot_rel)).unwrap(), v1());
        assert_eq!(fs::read_to_string(&page).unwrap(), v2());
        assert!(updated.diff_summary.contains("修改"), "{}", updated.diff_summary);
        assert!(updated.diff_summary.contains("要点"), "{}", updated.diff_summary);

        let history = wiki_history(&fx.base, PAGE).unwrap();
        assert_eq!(history.len(), 2, "{history:?}");
        assert_eq!(history[0].action, ACTION_CREATE);
        assert_eq!(history[1].action, ACTION_UPDATE);
        assert_eq!(history[1].old_snapshot.as_deref(), Some(snapshot_rel.as_str()));
        assert_eq!(history[1].task_id, "task-synthetic");
    }

    #[test]
    fn stale_expected_sha_is_rejected_without_writing() {
        let fx = Fixture::new("conflict");
        let created = create(&fx, v1(), "op-create");
        update(&fx, v2(), &created.new_sha256, "op-update");
        let before = fs::read_to_string(fx.base.join(PAGE)).unwrap();
        let err = apply_wiki_update(
            &fx.base,
            &op(PAGE, v3(), Some(created.new_sha256.clone()), Some("op-stale")),
        )
        .unwrap_err();
        assert!(err.contains(CONFLICT_PREFIX), "{err}");
        assert_eq!(fs::read_to_string(fx.base.join(PAGE)).unwrap(), before);
        assert_eq!(wiki_history(&fx.base, PAGE).unwrap().len(), 2);

        // 已存在但完全没带 expected_sha256 也必须拒写。
        let err = apply_wiki_update(&fx.base, &op(PAGE, v1(), None, Some("op-no-expected")))
            .unwrap_err();
        assert!(err.contains("expected_sha256"), "{err}");
    }

    #[test]
    fn paths_outside_whitelist_raw_inbox_and_traversal_are_rejected() {
        let fx = Fixture::new("paths");
        for path in [
            "notes/普通笔记.md",
            "raw/原始资料.md",
            "inbox/待整理.md",
            "知识库/概念/留痕管理.md",
            "知识库/主题/../概念/留痕管理.md",
            "知识库/.history/越界.md",
            "/tmp/越界.md",
            "知识库/主题/无扩展名",
            "知识库/主题/非法.txt",
        ] {
            let err = apply_wiki_update(&fx.base, &op(path, v1(), None, None))
                .expect_err(&format!("应拒绝：{path}"));
            assert!(!err.is_empty());
        }
        assert!(!fx.base.join("知识库/主题/专项检查.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_parent_directory_is_rejected() {
        use std::os::unix::fs::symlink;
        let fx = Fixture::new("symlink");
        let outside = std::env::temp_dir().join(format!("omnidesk-wiki-outside-{}", std::process::id()));
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(fx.base.join("知识库/主题")).unwrap();
        symlink(&outside, fx.base.join("知识库/主题/越界")).unwrap();
        let err = apply_wiki_update(&fx.base, &op("知识库/主题/越界/页.md", v1(), None, None))
            .unwrap_err();
        assert!(err.contains("符号链接"), "{err}");
        assert!(!outside.join("页.md").exists());
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn same_op_id_same_content_is_idempotent() {
        let fx = Fixture::new("idem");
        create(&fx, v1(), "op-fixed");
        let again = apply_wiki_update(&fx.base, &op(PAGE, v1(), None, Some("op-fixed"))).unwrap();
        assert_eq!(again.action, ACTION_ALREADY_APPLIED);
        assert!(again.already_applied);
        assert_eq!(wiki_history(&fx.base, PAGE).unwrap().len(), 1);
        // 同 op_id 但内容不同：拒绝，避免静默覆盖幂等键。
        let err = apply_wiki_update(&fx.base, &op(PAGE, v2(), None, Some("op-fixed"))).unwrap_err();
        assert!(err.contains("op_id"), "{err}");
        assert_eq!(fs::read_to_string(fx.base.join(PAGE)).unwrap(), v1());
    }

    #[test]
    fn rollback_restores_content_and_sha_and_appends_history() {
        let fx = Fixture::new("rollback");
        let created = create(&fx, v1(), "op-create");
        let updated = update(&fx, v2(), &created.new_sha256, "op-update");
        assert_ne!(created.new_sha256, updated.new_sha256);
        let rolled = rollback_wiki_page(&fx.base, PAGE, &created.new_sha256).unwrap();
        assert_eq!(rolled.action, ACTION_ROLLBACK);
        assert_eq!(rolled.new_sha256, created.new_sha256);
        assert_eq!(fs::read_to_string(fx.base.join(PAGE)).unwrap(), v1());
        assert_eq!(vault_write::content_sha256(&fs::read_to_string(fx.base.join(PAGE)).unwrap()), created.new_sha256);
        assert!(rolled.old_snapshot.is_some(), "回滚也要为被替换版本留快照");
        let history = wiki_history(&fx.base, PAGE).unwrap();
        assert_eq!(history.len(), 3, "{history:?}");
        assert_eq!(history.iter().map(|entry| entry.action.as_str()).collect::<Vec<_>>(), vec![ACTION_CREATE, ACTION_UPDATE, ACTION_ROLLBACK]);

        // 找不到快照时明确报错。
        let err = rollback_wiki_page(&fx.base, PAGE, &"0".repeat(64)).unwrap_err();
        assert!(err.contains("找不到"), "{err}");
    }

    #[test]
    fn concurrent_writes_are_serialized_one_success_one_conflict() {
        let fx = Fixture::new("concurrent");
        let created = create(&fx, v1(), "op-create");
        let expected = created.new_sha256.clone();
        let root_a = fx.base.clone();
        let root_b = fx.base.clone();
        let expected_a = expected.clone();
        let expect_b = expected.clone();
        let first = std::thread::spawn(move || {
            apply_wiki_update(&root_a, &op(PAGE, v2(), Some(expected_a), Some("op-thread-a")))
        });
        let second = std::thread::spawn(move || {
            apply_wiki_update(&root_b, &op(PAGE, v3(), Some(expect_b), Some("op-thread-b")))
        });
        let results = [first.join().unwrap(), second.join().unwrap()];
        let successes = results.iter().filter(|result| result.is_ok()).count();
        let conflicts = results
            .iter()
            .filter(|result| result.as_ref().err().is_some_and(|e| e.contains(CONFLICT_PREFIX)))
            .count();
        assert_eq!(successes, 1, "{results:?}");
        assert_eq!(conflicts, 1, "{results:?}");
        assert_eq!(wiki_history(&fx.base, PAGE).unwrap().len(), 2);
    }

    #[test]
    fn corrupt_history_lines_are_skipped() {
        let fx = Fixture::new("corrupt");
        create(&fx, v1(), "op-create");
        let log = fx.base.join(HISTORY_LOG_REL);
        let mut text = fs::read_to_string(&log).unwrap();
        text.push_str("这不是 JSON\n{\"at\": 缺字段}\n");
        fs::write(&log, text).unwrap();
        assert_eq!(wiki_history(&fx.base, PAGE).unwrap().len(), 1);
        let created = wiki_history(&fx.base, PAGE).unwrap().remove(0);
        update(&fx, v2(), &created.new_sha256, "op-update");
        let raw = fs::read_to_string(&log).unwrap();
        assert!(raw.contains("这不是 JSON"), "追加不得抹掉损坏行");
        assert_eq!(wiki_history(&fx.base, PAGE).unwrap().len(), 2);
    }

    #[test]
    fn history_directory_is_not_scanned_or_typed_as_wiki() {
        let fx = Fixture::new("scan");
        let created = create(&fx, v1(), "op-create");
        update(&fx, v2(), &created.new_sha256, "op-update");
        let scan = crate::knowledge_vault::scan_vault(&fx.base, None).unwrap();
        assert!(
            !scan.files.iter().any(|file| file.relative_path.contains(".history")),
            "{:#?}",
            scan.files
        );
        assert_eq!(
            scan.skipped.iter().filter(|item| item.relative_path.ends_with(".history")).count(),
            1
        );
        let snapshot = fx.base.join(HISTORY_DIR).join(PAGE);
        assert!(snapshot.is_dir());
        assert_eq!(wiki_page::infer_wiki_type("知识库/.history/知识库/主题/专项检查.md"), None);
        let index = fs::read_to_string(fx.base.join(crate::knowledge_ingest::INDEX_REL)).unwrap();
        assert!(index.contains("## Wiki 页"));
        assert!(!index.contains(".history"));
    }

    #[test]
    fn recent_history_returns_newest_first_and_respects_limit() {
        let fx = Fixture::new("recent");
        let created = create(&fx, v1(), "op-create");
        let updated = update(&fx, v2(), &created.new_sha256, "op-update");
        let rolled = rollback_wiki_page(&fx.base, PAGE, &created.new_sha256).unwrap();
        assert_eq!(rolled.old_sha256, updated.new_sha256);

        let recent = recent_history(&fx.base, 2).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].action, ACTION_ROLLBACK);
        assert_eq!(recent[1].action, ACTION_UPDATE);
        assert_eq!(recent[0].path, PAGE);

        let all = recent_history(&fx.base, 10).unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().all(|entry| entry.path == PAGE));
    }

    #[test]
    fn wiki_writer_e2e_summary() {
        let base = std::env::temp_dir().join(format!(
            "omnidesk-wiki-writer-e2e-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        crate::knowledge_ingest::init_vault(&base).unwrap();

        let created = apply_wiki_update(&base, &op(PAGE, v1(), None, Some("e2e-create"))).unwrap();
        let page_after_create = fs::read_to_string(base.join(PAGE)).unwrap();
        let updated = apply_wiki_update(
            &base,
            &op(PAGE, v2(), Some(created.new_sha256.clone()), Some("e2e-update")),
        )
        .unwrap();
        let snapshot_rel = updated.old_snapshot.clone().unwrap();
        let snapshot_content = fs::read_to_string(base.join(&snapshot_rel)).unwrap();
        let rolled = rollback_wiki_page(&base, PAGE, &created.new_sha256).unwrap();
        let page_after_rollback = fs::read_to_string(base.join(PAGE)).unwrap();
        let history = wiki_history(&base, PAGE).unwrap();
        let index_text = fs::read_to_string(base.join(crate::knowledge_ingest::INDEX_REL)).unwrap();
        let scan = crate::knowledge_vault::scan_vault(&base, None).unwrap();
        let history_scan_paths: Vec<String> = scan
            .files
            .iter()
            .filter(|file| file.relative_path.contains(".history"))
            .map(|file| file.relative_path.clone())
            .collect();
        let log_lines = fs::read_to_string(base.join(HISTORY_LOG_REL))
            .unwrap()
            .lines()
            .filter(|line| !line.trim().is_empty())
            .count();

        let summary = serde_json::json!({
            "root": base.display().to_string(),
            "create": {
                "action": created.action,
                "old_sha256": created.old_sha256,
                "new_sha256": created.new_sha256,
                "old_snapshot": created.old_snapshot,
                "diff_summary": created.diff_summary,
                "index_refreshed": created.index_refreshed,
                "index_issue": created.index_issue,
            },
            "update": {
                "action": updated.action,
                "old_sha256": updated.old_sha256,
                "new_sha256": updated.new_sha256,
                "old_snapshot": updated.old_snapshot,
                "diff_summary": updated.diff_summary,
                "index_refreshed": updated.index_refreshed,
            },
            "rollback": {
                "action": rolled.action,
                "old_sha256": rolled.old_sha256,
                "new_sha256": rolled.new_sha256,
                "old_snapshot": rolled.old_snapshot,
                "diff_summary": rolled.diff_summary,
            },
            "history": history.iter().map(|entry| serde_json::json!({
                "at": entry.at,
                "action": entry.action,
                "path": entry.path,
                "old_sha256": entry.old_sha256,
                "new_sha256": entry.new_sha256,
                "old_snapshot": entry.old_snapshot,
                "diff_summary": entry.diff_summary,
                "task_id": entry.task_id,
                "op_id": entry.op_id,
            })).collect::<Vec<_>>(),
            "page_after_create": page_after_create,
            "page_after_rollback": page_after_rollback,
            "snapshot_content": snapshot_content,
            "snapshot_rel": snapshot_rel,
            "snapshot_exists": base.join(HISTORY_DIR).join(PAGE).is_dir(),
            "index_has_wiki_section": index_text.contains("## Wiki 页"),
            "index_mentions_page": index_text.contains("主题/专项检查.md"),
            "history_scan_paths": history_scan_paths,
            "log_lines": log_lines,
        });

        if let Ok(path) = std::env::var("OMNIDESK_WIKI_WRITER_E2E_OUT") {
            fs::write(path, serde_json::to_string_pretty(&summary).unwrap()).unwrap();
        } else {
            let _ = fs::remove_dir_all(&base);
        }
    }
}
