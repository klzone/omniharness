//! 知识库人工治理记录（OD-KB-201 S2）。
//!
//! 治理记录只保存在 vault 根下的 `governance/` 目录，与 `raw/` 平级；不是仓库
//! 自身的 `knowledge/` 目录。前四类文件均为 Markdown + 单行元数据，不上数据库：
//!   * `raw_admissions.v1.md`：原始资料准入记录；
//!   * `review-decisions.v1.md`：审核与冲突裁决记录；
//!   * `admission-rules.v1.md`：准入规则记录。
//!   * `source_registry.v1.jsonl`：Source 注册表（Plan 1，JSONL 一行一 Source）。
//!   * `consolidation.v1.md`：每批整合的执行摘要（Plan 5）。
//!
//! 写入只经宿主函数 `append_record`，没有对模型或前端的写命令。每行在落盘前
//! 都经过 `profile_rules::mask_privacy`，与工作记录链路使用同一隐私口径。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::knowledge_ingest::rfc3339_local;
use crate::profile_rules::{mask_privacy, RulePolicy};
use crate::vault_write;

/// vault 根下的治理目录，与 `raw/` 平级。
pub const GOVERNANCE_DIR: &str = "governance";

pub const KIND_RAW_ADMISSIONS: &str = "raw_admissions";
pub const KIND_REVIEW_DECISIONS: &str = "review_decisions";
pub const KIND_ADMISSION_RULES: &str = "admission_rules";
pub const KIND_SOURCE_REGISTRY: &str = "source_registry";
/// 整合执行记录（Plan 5）：每批一条，不记录逐 op 正文。
pub const KIND_CONSOLIDATION: &str = "consolidation";

pub const RAW_ADMISSIONS_FILE: &str = "raw_admissions.v1.md";
pub const REVIEW_DECISIONS_FILE: &str = "review-decisions.v1.md";
pub const ADMISSION_RULES_FILE: &str = "admission-rules.v1.md";
pub const SOURCE_REGISTRY_FILE: &str = "source_registry.v1.jsonl";
pub const CONSOLIDATION_FILE: &str = "consolidation.v1.md";

pub const SOURCE_ACTION_ADMIT: &str = "admit";
pub const SOURCE_ACTION_REPLACE: &str = "replace";
pub const SOURCE_STATUS_ADMITTED: &str = "admitted";
pub const SOURCE_STATUS_PARTIAL: &str = "partial";

/// 一条待追加的治理记录。`sha256` 缺省时索引行写 `sha256:-`。
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct GovernanceEntry {
    pub action: String,
    pub subject: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub note: String,
}

/// 从治理文件读回的一条记录。`sha256` 是行内保存的哈希前缀。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct GovernanceRecord {
    pub at: String,
    pub action: String,
    pub subject: String,
    pub sha256: String,
    pub note: String,
}

/// Source 注册表的一行（`governance/source_registry.v1.jsonl`）。
///
/// 一行一 Source；`source_id` 由 [`make_source_id`] 生成，规则见其注释。
/// `replaces` 指向版本对里的旧 Source。新增字段全部带 serde default，兼容
/// 早期结构或缺字段的手工记录。
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct SourceRegistryRecord {
    #[serde(default)]
    pub at: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub original_name: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub batch_id: String,
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    #[serde(default)]
    pub extracted_chars: u64,
    #[serde(default)]
    pub empty_document: bool,
    #[serde(default)]
    pub parse_status: String,
}

/// 生成 Source 标识：`src-` + sha256 前 12 位十六进制。
///
/// 若 `taken` 里已有相同的前 12 位（说明另一个 Source 占用了该前缀），
/// 改用前 16 位消歧。sha256 不足 16 位时无法消歧，返回错误由调用方标记
/// partial，绝不猜测一个可能重复的标识。
pub fn make_source_id(sha256: &str, taken: &[String]) -> Result<String, String> {
    let hex: String = sha256
        .trim()
        .to_ascii_lowercase()
        .chars()
        .take_while(|c| c.is_ascii_hexdigit())
        .collect();
    if hex.len() < 12 {
        return Err(format!(
            "sha256 不足 12 位十六进制，无法生成 source_id：{sha256:?}"
        ));
    }
    let short = format!("src-{}", &hex[..12]);
    if !taken.iter().any(|id| id == &short) {
        return Ok(short);
    }
    if hex.len() < 16 {
        return Err(format!(
            "source_id 前 12 位冲突且 sha256 不足 16 位，无法消歧：{short}"
        ));
    }
    Ok(format!("src-{}", &hex[..16]))
}

fn is_source_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("src-") else {
        return false;
    };
    matches!(rest.len(), 12 | 16) && rest.chars().all(|c| c.is_ascii_hexdigit())
}

fn note_original_name(note: &str) -> Option<String> {
    let rest = note.split_once("原名：")?.1;
    let name = rest.split_once('；').map(|(name, _)| name).unwrap_or(rest).trim();
    (!name.is_empty()).then(|| name.to_string())
}

fn note_bytes(note: &str) -> Option<u64> {
    let after_name = note.split_once("原名：")?.1.split_once('；')?.1;
    let digits: String = after_name
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

fn kind_meta(kind: &str) -> Result<(&'static str, &'static str), String> {
    match kind.trim().to_ascii_lowercase().as_str() {
        KIND_RAW_ADMISSIONS => Ok((RAW_ADMISSIONS_FILE, "原始资料准入记录")),
        KIND_REVIEW_DECISIONS => Ok((REVIEW_DECISIONS_FILE, "知识审核与裁决记录")),
        KIND_ADMISSION_RULES => Ok((ADMISSION_RULES_FILE, "准入规则")),
        KIND_SOURCE_REGISTRY => Ok((SOURCE_REGISTRY_FILE, "Source 注册表")),
        KIND_CONSOLIDATION => Ok((CONSOLIDATION_FILE, "知识整合记录")),
        other => Err(format!(
            "未知的治理记录类型：{other}；只接受 raw_admissions / review_decisions / admission_rules / source_registry / consolidation"
        )),
    }
}

fn ensure_governance_dir(root: &Path) -> Result<PathBuf, String> {
    let dir = root.join(GOVERNANCE_DIR);
    if !dir.exists() {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("创建治理目录失败（{}）：{}", dir.display(), e))?;
    }
    let meta = fs::symlink_metadata(&dir)
        .map_err(|e| format!("无法确认治理目录（{}）：{}", dir.display(), e))?;
    if meta.file_type().is_symlink() {
        return Err(format!("治理目录不能是符号链接：{}", dir.display()));
    }
    if !meta.is_dir() {
        return Err(format!("治理目录不是普通目录：{}", dir.display()));
    }
    Ok(dir)
}

/// 字段清洗：换行/控制字符转空格，竖线改全角，避免破坏单行记录格式。
fn clean_field(value: &str) -> String {
    value
        .chars()
        .map(|c| match c {
            '|' => '｜',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect::<String>()
        .trim()
        .to_string()
}

fn masked_field(value: &str, policy: &RulePolicy) -> String {
    let cleaned = clean_field(value);
    mask_privacy(&cleaned, policy).0
}

fn short_hash(raw: &str) -> Result<String, String> {
    let hash = raw.trim().to_ascii_lowercase();
    if hash.is_empty() || hash == "-" {
        return Ok("-".to_string());
    }
    if !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("治理记录的 sha256 只能包含十六进制字符".to_string());
    }
    Ok(hash.chars().take(12).collect())
}

fn render_line(at: &str, action: &str, subject: &str, sha: &str, note: &str) -> String {
    format!("- {at} | {action} | {subject} | sha256:{sha} | {note}")
}

fn looks_like_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    value.len() >= 20
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
}

fn parse_line(line: &str) -> Option<GovernanceRecord> {
    let rest = line.trim().strip_prefix("- ")?;
    let mut parts = rest.splitn(5, '|');
    let at = parts.next()?.trim();
    let action = parts.next()?.trim();
    let subject = parts.next()?.trim();
    let hash_part = parts.next()?.trim();
    let note = parts.next()?.trim();
    if !looks_like_timestamp(at) || action.is_empty() || subject.is_empty() {
        return None;
    }
    let sha256 = hash_part.strip_prefix("sha256:")?.trim().to_string();
    Some(GovernanceRecord {
        at: at.to_string(),
        action: action.to_string(),
        subject: subject.to_string(),
        sha256,
        note: note.to_string(),
    })
}

/// 追加一条治理记录。目录幂等创建；记录以原子写入落盘，失败不留下半截行。
/// 所有文本字段在写入前都经过 `mask_privacy`。
pub fn append_record(
    root: &Path,
    kind: &str,
    entry: &GovernanceEntry,
    policy: &RulePolicy,
    utc_offset_minutes: i32,
) -> Result<GovernanceRecord, String> {
    append_record_at(
        root,
        kind,
        entry,
        policy,
        crate::task_shell::now_secs() as i64,
        utc_offset_minutes,
    )
}

/// 固定时间戳入口，便于测试；生产路径由 `append_record` 调用。
pub(crate) fn append_record_at(
    root: &Path,
    kind: &str,
    entry: &GovernanceEntry,
    policy: &RulePolicy,
    unix_seconds: i64,
    utc_offset_minutes: i32,
) -> Result<GovernanceRecord, String> {
    if kind.trim().eq_ignore_ascii_case(KIND_SOURCE_REGISTRY) {
        return Err(
            "source_registry 是 JSONL 记录，请调用 append_source_record".to_string(),
        );
    }
    let (file_name, heading) = kind_meta(kind)?;
    let dir = ensure_governance_dir(root)?;
    let at = rfc3339_local(unix_seconds, utc_offset_minutes);
    let action = masked_field(&entry.action, policy);
    let subject = masked_field(&entry.subject, policy);
    let note = masked_field(&entry.note, policy);
    if action.is_empty() {
        return Err("治理记录的 action 不能为空".to_string());
    }
    if subject.is_empty() {
        return Err("治理记录的 subject 不能为空".to_string());
    }
    let sha = short_hash(&entry.sha256)?;
    let line = render_line(&at, &action, &subject, &sha, &note);
    let relative = format!("{GOVERNANCE_DIR}/{file_name}");
    let target = dir.join(file_name);

    if target.exists() {
        let meta = fs::symlink_metadata(&target)
            .map_err(|e| format!("无法确认治理文件（{}）：{}", target.display(), e))?;
        if meta.file_type().is_symlink() {
            return Err(format!("治理文件不能是符号链接：{}", target.display()));
        }
        if !meta.is_file() {
            return Err(format!("治理文件不是普通文件：{}", target.display()));
        }
        let current = fs::read_to_string(&target)
            .map_err(|e| format!("读取治理文件失败（{}）：{}", target.display(), e))?;
        let expected = vault_write::content_sha256(&current);
        let mut next = if current.trim().is_empty() {
            format!("# {heading}\n\n")
        } else {
            current
        };
        if !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(&line);
        next.push('\n');
        vault_write::save_note(root, &relative, &next, &expected)
            .map_err(|e| format!("追加治理记录失败：{e}"))?;
    } else {
        let initial = format!("# {heading}\n\n{line}\n");
        vault_write::create_note(root, &relative, &initial)
            .map_err(|e| format!("创建治理记录失败：{e}"))?;
    }

    Ok(GovernanceRecord {
        at,
        action,
        subject,
        sha256: sha,
        note,
    })
}

/// 读取某类治理记录；文件不存在返回空列表，损坏行跳过而不 panic。
pub fn list_records(root: &Path, kind: &str) -> Result<Vec<GovernanceRecord>, String> {
    if kind.trim().eq_ignore_ascii_case(KIND_SOURCE_REGISTRY) {
        return Err("source_registry 是 JSONL 记录，请调用 list_source_records".to_string());
    }
    let (file_name, _) = kind_meta(kind)?;
    let path = root.join(GOVERNANCE_DIR).join(file_name);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("治理文件不能是符号链接：{}", path.display()));
            }
            if !meta.is_file() {
                return Err(format!("治理文件不是普通文件：{}", path.display()));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(format!("无法确认治理文件（{}）：{}", path.display(), e));
        }
    }
    let text = fs::read_to_string(&path)
        .map_err(|e| format!("读取治理文件失败（{}）：{}", path.display(), e))?;
    Ok(text.lines().filter_map(parse_line).collect())
}

/// 追加一行 Source 注册记录（JSONL，一行一 Source）。
///
/// 路径与原名只清洗控制字符，不做隐私掩码：它们必须与索引「原始资料」小节
/// 的路径逐字一致，否则三处无法对齐；治理侧的手机号掩码只作用于说明性 notes。
pub fn append_source_record(
    root: &Path,
    record: &SourceRegistryRecord,
) -> Result<SourceRegistryRecord, String> {
    let dir = ensure_governance_dir(root)?;
    if !looks_like_timestamp(record.at.trim()) {
        return Err(format!("Source 注册记录的 at 不是 RFC3339 时间：{}", record.at));
    }
    let action = clean_field(&record.action);
    if action != SOURCE_ACTION_ADMIT && action != SOURCE_ACTION_REPLACE {
        return Err(format!(
            "Source 注册记录的 action 只接受 admit / replace，实际是：{}",
            record.action
        ));
    }
    let source_id = clean_field(&record.source_id);
    if !is_source_id(&source_id) {
        return Err(format!("Source 注册记录的 source_id 格式不合法：{source_id}"));
    }
    let sha256 = record.sha256.trim().to_ascii_lowercase();
    if sha256.is_empty() || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Source 注册记录的 sha256 只能包含十六进制字符".to_string());
    }
    let status = clean_field(&record.status);
    if status != SOURCE_STATUS_ADMITTED && status != SOURCE_STATUS_PARTIAL {
        return Err(format!(
            "Source 注册记录的 status 只接受 admitted / partial，实际是：{}",
            record.status
        ));
    }
    let path = clean_field(&record.path);
    if path.is_empty() || !path.starts_with(&format!("{}/", crate::knowledge_ingest::RAW_DIR)) {
        return Err(format!("Source 注册记录的 path 必须是 raw/ 下的相对路径：{path}"));
    }
    let original_name = clean_field(&record.original_name);
    if original_name.is_empty() {
        return Err("Source 注册记录的 original_name 不能为空".to_string());
    }
    let replaces = match &record.replaces {
        Some(value) => {
            let cleaned = clean_field(value);
            if !is_source_id(&cleaned) {
                return Err(format!("Source 注册记录的 replaces 格式不合法：{cleaned}"));
            }
            Some(cleaned)
        }
        None => None,
    };
    let written = SourceRegistryRecord {
        at: clean_field(&record.at),
        action,
        source_id,
        path,
        original_name,
        sha256,
        bytes: record.bytes,
        kind: clean_field(&record.kind),
        batch_id: clean_field(&record.batch_id),
        status,
        replaces,
        extracted_chars: record.extracted_chars,
        empty_document: record.empty_document,
        parse_status: clean_field(&record.parse_status),
    };
    let line = serde_json::to_string(&written)
        .map_err(|e| format!("序列化 Source 注册记录失败：{e}"))?;
    let relative = format!("{GOVERNANCE_DIR}/{SOURCE_REGISTRY_FILE}");
    let target = dir.join(SOURCE_REGISTRY_FILE);

    if target.exists() {
        let meta = fs::symlink_metadata(&target)
            .map_err(|e| format!("无法确认 Source 注册表（{}）：{}", target.display(), e))?;
        if meta.file_type().is_symlink() {
            return Err(format!("Source 注册表不能是符号链接：{}", target.display()));
        }
        if !meta.is_file() {
            return Err(format!("Source 注册表不是普通文件：{}", target.display()));
        }
        let current = fs::read_to_string(&target)
            .map_err(|e| format!("读取 Source 注册表失败（{}）：{}", target.display(), e))?;
        let expected = vault_write::content_sha256(&current);
        let mut next = current;
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(&line);
        next.push('\n');
        vault_write::save_data_file(root, &relative, &next, &expected)
            .map_err(|e| format!("追加 Source 注册记录失败：{e}"))?;
    } else {
        let initial = format!("{line}\n");
        vault_write::create_data_file(root, &relative, &initial)
            .map_err(|e| format!("创建 Source 注册表失败：{e}"))?;
    }
    Ok(written)
}

/// 读取 Source 注册表。文件不存在返回空列表；损坏行跳过而不 panic。
pub fn list_source_records(root: &Path) -> Result<Vec<SourceRegistryRecord>, String> {
    let path = root.join(GOVERNANCE_DIR).join(SOURCE_REGISTRY_FILE);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("Source 注册表不能是符号链接：{}", path.display()));
            }
            if !meta.is_file() {
                return Err(format!("Source 注册表不是普通文件：{}", path.display()));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(format!("无法确认 Source 注册表（{}）：{}", path.display(), e));
        }
    }
    let text = fs::read_to_string(&path)
        .map_err(|e| format!("读取 Source 注册表失败（{}）：{}", path.display(), e))?;
    Ok(text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| serde_json::from_str::<SourceRegistryRecord>(line).ok())
        .collect())
}

/// 旧库补建结果。`partial=true` 表示部分 Source 缺完整哈希或写入失败；
/// 读取与后续准入仍可继续，不阻塞知识库使用。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SourceRegistryBackfill {
    pub ok: bool,
    pub partial: bool,
    pub created: usize,
    pub errors: Vec<String>,
}

/// 首次需要时从既有 `raw_admissions` 与索引「原始资料」小节推导补建注册表。
///
/// 索引里有完整 sha256 时补建为 admitted；只有治理记录里的 12 位前缀时
/// 仍登记但标 partial。任何单条失败都只记 partial 与错误，不中断读取。
pub fn ensure_source_registry(root: &Path) -> Result<SourceRegistryBackfill, String> {
    if !list_source_records(root)?.is_empty() {
        return Ok(SourceRegistryBackfill {
            ok: true,
            partial: false,
            created: 0,
            errors: Vec::new(),
        });
    }
    let mut result = SourceRegistryBackfill {
        ok: true,
        ..Default::default()
    };
    let admissions = match list_records(root, KIND_RAW_ADMISSIONS) {
        Ok(records) => records,
        Err(e) => {
            result.ok = false;
            result.partial = true;
            result.errors.push(format!("读取 raw_admissions 失败：{e}"));
            return Ok(result);
        }
    };
    let index_text =
        fs::read_to_string(root.join(crate::knowledge_ingest::INDEX_REL)).unwrap_or_default();
    let entries = crate::knowledge_ingest::raw_index_entries(&index_text);
    let mut taken: Vec<String> = Vec::new();
    let mut name_history: Vec<(String, String)> = Vec::new();
    let mut ordered: Vec<&GovernanceRecord> = admissions
        .iter()
        .filter(|record| record.action == "admit" && record.subject.starts_with("raw/"))
        .collect();
    ordered.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.subject.cmp(&b.subject)));
    for record in ordered {
        let entry = entries.iter().find(|entry| entry.path == record.subject);
        let full_sha = entry
            .map(|entry| entry.sha256.clone())
            .filter(|sha| !sha.is_empty())
            .unwrap_or_else(|| record.sha256.clone());
        let source_id = match make_source_id(&full_sha, &taken) {
            Ok(id) => id,
            Err(e) => {
                result.partial = true;
                result
                    .errors
                    .push(format!("{}：{}", record.subject, e));
                continue;
            }
        };
        let original_name = entry
            .map(|entry| entry.name.clone())
            .filter(|name| !name.is_empty())
            .or_else(|| note_original_name(&record.note))
            .unwrap_or_else(|| {
                record
                    .subject
                    .rsplit('/')
                    .next()
                    .unwrap_or(&record.subject)
                    .to_string()
            });
        let bytes = entry
            .map(|entry| entry.bytes)
            .filter(|bytes| *bytes > 0)
            .or_else(|| note_bytes(&record.note))
            .unwrap_or(0);
        let status = if entry.is_some() && full_sha.len() == 64 {
            SOURCE_STATUS_ADMITTED
        } else {
            result.partial = true;
            SOURCE_STATUS_PARTIAL
        };
        let replaces = name_history
            .iter()
            .rev()
            .find(|(name, _)| name == &original_name)
            .map(|(_, id)| id.clone());
        let action = if replaces.is_some() {
            SOURCE_ACTION_REPLACE
        } else {
            SOURCE_ACTION_ADMIT
        };
        let derived = SourceRegistryRecord {
            at: record.at.clone(),
            action: action.to_string(),
            source_id: source_id.clone(),
            path: record.subject.clone(),
            original_name: original_name.clone(),
            sha256: full_sha,
            bytes,
            kind: crate::knowledge_ingest::source_kind_from_name(&original_name),
            batch_id: "b-legacy".to_string(),
            status: status.to_string(),
            replaces,
            extracted_chars: 0,
            empty_document: false,
            parse_status: "legacy".to_string(),
        };
        match append_source_record(root, &derived) {
            Ok(_) => result.created += 1,
            Err(e) => {
                result.partial = true;
                result
                    .errors
                    .push(format!("补建 {} 失败：{}", record.subject, e));
            }
        }
        taken.push(source_id);
        name_history.push((original_name, derived.source_id));
    }
    result.ok = !result.partial;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile_rules::ProfileRules;

    fn root(tag: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "omnidesk-governance-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        base
    }

    fn entry(action: &str, subject: &str, sign: &str, note: &str) -> GovernanceEntry {
        GovernanceEntry {
            action: action.to_string(),
            subject: subject.to_string(),
            sha256: sign.to_string(),
            note: note.to_string(),
        }
    }

    fn masking_policy() -> RulePolicy {
        let rules: ProfileRules = serde_json::from_str(crate::profile_rules::DEFAULT_RULES_JSON)
            .expect("出厂规则 JSON 必须可解析");
        RulePolicy::from_rules(&rules)
    }

    #[test]
    fn governance_directory_is_created_once() {
        let root = root("dir");
        let first = ensure_governance_dir(&root).unwrap();
        let second = ensure_governance_dir(&root).unwrap();
        assert_eq!(first, second);
        assert!(root.join(GOVERNANCE_DIR).is_dir());
        assert_eq!(
            fs::read_dir(root.join(GOVERNANCE_DIR)).unwrap().count(),
            0
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn append_then_list_returns_the_same_record() {
        let root = root("roundtrip");
        let policy = RulePolicy::clean();
        let first = append_record_at(
            &root,
            KIND_RAW_ADMISSIONS,
            &entry("admit", "raw/report.pdf", "abcdef012345", "原名：report.pdf；5 字节"),
            &policy,
            0,
            480,
        )
        .unwrap();
        let listed = list_records(&root, KIND_RAW_ADMISSIONS).unwrap();
        assert_eq!(listed, vec![first.clone()]);
        assert_eq!(first.at, "1970-01-01T08:00:00+08:00");
        assert_eq!(first.sha256, "abcdef012345");
        assert!(root.join(GOVERNANCE_DIR).join(RAW_ADMISSIONS_FILE).is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn damaged_lines_are_skipped_without_panic() {
        let root = root("damaged");
        ensure_governance_dir(&root).unwrap();
        let text = "# 原始资料准入记录\n\n- broken\n- 2026-11-07T10:00:00+08:00 | admit | raw/a.md | sha256:abc | ok\n- not-a-line | x | y | z | q\n";
        fs::write(root.join(GOVERNANCE_DIR).join(RAW_ADMISSIONS_FILE), text).unwrap();
        let listed = list_records(&root, KIND_RAW_ADMISSIONS).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].subject, "raw/a.md");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn governance_directory_is_not_scanned_as_notes() {
        let root = root("scan");
        let policy = RulePolicy::clean();
        append_record_at(
            &root,
            KIND_REVIEW_DECISIONS,
            &entry("approve", "知识库/概念/x.md", "abcdef012345", "合成审核"),
            &policy,
            0,
            480,
        )
        .unwrap();
        let scan = crate::knowledge_vault::scan_vault(&root, None).unwrap();
        assert!(scan
            .files
            .iter()
            .all(|file| !file.relative_path.starts_with("governance/")));
        assert!(scan.skipped.iter().any(|item| item.reason == "governance"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn append_masks_privacy_before_writing() {
        let root = root("mask");
        let policy = masking_policy();
        append_record_at(
            &root,
            KIND_ADMISSION_RULES,
            &entry("rule", "admission-rules", "abcdef012345", "联系 13800138000"),
            &policy,
            0,
            480,
        )
        .unwrap();
        let listed = list_records(&root, KIND_ADMISSION_RULES).unwrap();
        assert_eq!(listed[0].note, "联系 138******00");
        let text = fs::read_to_string(root.join(GOVERNANCE_DIR).join(ADMISSION_RULES_FILE)).unwrap();
        assert!(!text.contains("13800138000"), "明文手机号不得落盘：{text}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fields_are_sanitized_before_writing() {
        let root = root("sanitize");
        let policy = RulePolicy::clean();
        append_record_at(
            &root,
            KIND_REVIEW_DECISIONS,
            &entry("reject", "raw/a|b.md", "abcdef012345", "第一行\n第二行"),
            &policy,
            0,
            480,
        )
        .unwrap();
        let listed = list_records(&root, KIND_REVIEW_DECISIONS).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].subject, "raw/a｜b.md");
        assert_eq!(listed[0].note, "第一行 第二行");
        let _ = fs::remove_dir_all(&root);
    }

    fn source_record(hash: &str, path: &str, name: &str) -> SourceRegistryRecord {
        SourceRegistryRecord {
            at: "2026-12-01T10:00:00+08:00".to_string(),
            action: SOURCE_ACTION_ADMIT.to_string(),
            source_id: format!("src-{}", &hash[..12]),
            path: path.to_string(),
            original_name: name.to_string(),
            sha256: hash.to_string(),
            bytes: 12,
            kind: "markdown".to_string(),
            batch_id: "b-20261201-100000".to_string(),
            status: SOURCE_STATUS_ADMITTED.to_string(),
            replaces: None,
            extracted_chars: 12,
            empty_document: false,
            parse_status: "extracted".to_string(),
        }
    }

    #[test]
    fn source_registry_append_and_list_roundtrip() {
        let root = root("registry");
        let hash = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        let first = source_record(hash, "raw/report.md", "report.md");
        let written = append_source_record(&root, &first).unwrap();
        assert_eq!(written, first);
        let mut second = source_record(
            "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
            "raw/other.md",
            "other.md",
        );
        second.action = SOURCE_ACTION_REPLACE.to_string();
        second.replaces = Some(first.source_id.clone());
        append_source_record(&root, &second).unwrap();
        let listed = list_source_records(&root).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0], first);
        assert_eq!(listed[1], second);
        assert!(root
            .join(GOVERNANCE_DIR)
            .join(SOURCE_REGISTRY_FILE)
            .is_file());
        // 损坏行跳过而不影响已登记记录。
        let target = root.join(GOVERNANCE_DIR).join(SOURCE_REGISTRY_FILE);
        let text = fs::read_to_string(&target).unwrap();
        fs::write(&target, format!("{text}not-json\n")).unwrap();
        assert_eq!(list_source_records(&root).unwrap().len(), 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unknown_governance_kind_is_rejected() {
        let root = root("unknownkind");
        let policy = RulePolicy::clean();
        assert!(list_records(&root, "source_registry_backup").is_err());
        assert!(append_record_at(
            &root,
            "source_registry_backup",
            &entry("admit", "raw/a.md", "abcdef012345", ""),
            &policy,
            0,
            480,
        )
        .is_err());
        // source_registry 是 JSONL，不能走 Markdown 追加/读取入口。
        assert!(append_record_at(
            &root,
            KIND_SOURCE_REGISTRY,
            &entry("admit", "raw/a.md", "abcdef012345", ""),
            &policy,
            0,
            480,
        )
        .is_err());
        assert!(list_records(&root, KIND_SOURCE_REGISTRY).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn source_id_uses_16_hex_on_prefix_conflict() {
        let first_hash = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        let second_hash = "abcdef0123459999abcdef0123456789abcdef0123456789abcdef0123456789";
        let first = make_source_id(first_hash, &[]).unwrap();
        assert_eq!(first, "src-abcdef012345");
        let second = make_source_id(second_hash, &[first.clone()]).unwrap();
        assert_eq!(second, "src-abcdef0123459999");
        assert!(make_source_id("abcdef012345", &[first]).is_err());
        assert!(make_source_id("short", &[]).is_err());
    }

    #[test]
    fn ensure_source_registry_backfills_from_legacy_admissions() {
        let root = root("registrybackfill");
        fs::create_dir_all(root.join("raw")).unwrap();
        fs::create_dir_all(root.join("知识库")).unwrap();
        fs::write(root.join("raw/legacy.md"), "旧资料").unwrap();
        let hash = crate::sha256::sha256_hex("旧资料".as_bytes());
        let index = format!(
            "# 知识库索引\n\n## 原始资料\n- [legacy.md](<raw/legacy.md>) | 准入时间：2026-01-01T00:00:00+08:00 | sha256：{hash} | 9 字节\n"
        );
        fs::write(root.join("知识库/索引.md"), index).unwrap();
        append_record_at(
            &root,
            KIND_RAW_ADMISSIONS,
            &entry(
                "admit",
                "raw/legacy.md",
                &hash,
                "原名：legacy.md；9 字节",
            ),
            &RulePolicy::clean(),
            0,
            480,
        )
        .unwrap();
        let backfill = ensure_source_registry(&root).unwrap();
        assert!(backfill.ok, "{:?}", backfill.errors);
        assert_eq!(backfill.created, 1);
        let records = list_source_records(&root).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].source_id, format!("src-{}", &hash[..12]));
        assert_eq!(records[0].path, "raw/legacy.md");
        assert_eq!(records[0].original_name, "legacy.md");
        assert_eq!(records[0].status, SOURCE_STATUS_ADMITTED);
        assert_eq!(records[0].kind, "markdown");
        assert_eq!(records[0].bytes, 9);
        // 重复调用幂等，不重复补建。
        let again = ensure_source_registry(&root).unwrap();
        assert_eq!(again.created, 0);
        assert_eq!(list_source_records(&root).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_source_registry_marks_partial_without_index_hash() {
        let root = root("registrypartial");
        append_record_at(
            &root,
            KIND_RAW_ADMISSIONS,
            &entry("admit", "raw/old.pdf", "abcdef012345", "原名：old.pdf；5 字节"),
            &RulePolicy::clean(),
            0,
            480,
        )
        .unwrap();
        let backfill = ensure_source_registry(&root).unwrap();
        assert!(backfill.partial, "{:?}", backfill.errors);
        assert!(!backfill.ok);
        let records = list_source_records(&root).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].status, SOURCE_STATUS_PARTIAL);
        assert_eq!(records[0].source_id, "src-abcdef012345");
        assert_eq!(records[0].bytes, 5);
        let _ = fs::remove_dir_all(&root);
    }
}
