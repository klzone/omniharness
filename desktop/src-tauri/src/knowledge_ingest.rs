//! 知识库整理工作流（OD-ARCH-141）。
//!
//! 只负责三件确定性的宿主动作：初始化目录、校验模型返回的结构化结果、逐卡落盘并
//! 更新索引/归档原文。模型没有文件通道；所有路径、标题、长度和来源都在这里复核。

use std::fs;
use std::collections::{BTreeMap, BTreeSet};
use crate::time_fmt::rfc3339_local;
use std::io::Write;
use std::path::{Component, Path};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::knowledge_governance::{self, GovernanceEntry, SourceRegistryRecord};
use crate::knowledge_vault::{self, VaultFile, VaultScan};
use crate::profile_rules::RulePolicy;
use crate::vault_note;
use crate::vault_search::{self, SearchQuery};
use crate::vault_write;

pub const KNOWLEDGE_DIR: &str = "知识库";
pub const CONCEPT_DIR: &str = "知识库/概念";
pub const METHOD_DIR: &str = "知识库/方法";
pub const CASE_DIR: &str = "知识库/案例";
pub const SUMMARY_DIR: &str = "知识库/总结";
pub const TOPIC_DIR: &str = "知识库/主题";
pub const CARD_DIRS: &[(&str, &str)] = &[
    (CONCEPT_DIR, "概念"),
    (METHOD_DIR, "方法"),
    (CASE_DIR, "案例"),
    (SUMMARY_DIR, "总结"),
    (TOPIC_DIR, "主题"),
];
pub const ORIGINAL_DIR: &str = "知识库/原文";
pub const INBOX_DIR: &str = "inbox";
/// 原始资料目录（OD-KB-201 S1）。相对知识库根，可存 PDF 等任意文件。
pub const RAW_DIR: &str = "raw";
pub const RAW_SECTION: &str = "原始资料";
/// 单个 raw 上传文件的读取上限；超限拒绝，不静默截断。
pub const RAW_MAX_INPUT_BYTES: u64 = 64 * 1024 * 1024;
/// 文本类资料的解析状态；空文档仍准入，只做标记，不当作失败。
pub const PARSE_STATUS_EXTRACTED: &str = "extracted";
pub const PARSE_STATUS_EMPTY: &str = "empty";
/// PDF/DOCX 保留既有提取链路，准入时只做容器结构检查。
pub const PARSE_STATUS_DEFERRED: &str = "deferred";
pub const PARSE_STATUS_FAILED: &str = "failed";
pub const INDEX_REL: &str = "知识库/索引.md";
/// 卡片正文上限（不含 frontmatter）。
/// 建卡规范按内容密度弹性控制（简单概念 200–400 字，复杂案例/排查/总结 800–1500 字），
/// 宿主硬上限设为 2000 字，避免机械拆成「（上）（下）」碎片卡。
pub const CARD_MAX_CHARS: usize = 2_000;
pub const INDEX_TEMPLATE: &str =
    "# 知识库索引\n\n## 概念\n\n## 方法\n\n## 案例\n\n## 总结\n\n## 主题\n\n## 原始资料\n\n## Wiki 页\n";
/// 单批最多整理的材料份数。
pub const INGEST_BATCH_MAX_FILES: usize = 5;

/// Plan 2：原子知识暂存目录（vault 根相对路径）。
pub const ATOM_SCHEMA: &str = "omnidesk.atom.v1";
pub const ATOM_STAGING_DIR: &str = "staging/kb-extract";
/// 单批材料字数上限。按字符计数，切批在行边界优先。
pub const ATOM_BATCH_MAX_CHARS: usize = 12_000;
pub const ATOM_SOURCE_MISSING: &str = "source_missing";
pub const ATOM_INFERRED_MARK: &str = "AI推断";

pub const ATOM_TYPES: &[&str] = &[
    "fact",
    "concept",
    "opinion",
    "method",
    "case",
    "experience",
    "evidence",
    "risk",
    "question",
    "trend",
];

pub const ATOM_EVIDENCE: &[&str] = &["source", "stated", "inferred", "user"];

/// 一次 raw 准入请求中的单个文件。
///
/// `name` 只接受一个普通文件名；`bytes` 原样写入 `raw/`。允许非 Markdown
/// 文件（PDF、图片等），因此这里不设扩展名白名单。
#[derive(Debug, Clone, Deserialize)]
pub struct RawFileInput {
    pub name: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdmittedRawFile {
    /// IPC 送来的原始文件名；换名保存时索引行记录实际名，治理记录保留原名。
    pub original_name: String,
    pub relative_path: String,
    pub sha256: String,
    pub bytes: u64,
    /// 同名不同内容时是否以「原名-哈希前12位」换名保存。
    pub renamed: bool,
    /// Plan 1：稳定 Source 标识（sha256 前 12 位，冲突时用前 16 位）。
    #[serde(default)]
    pub source_id: String,
    /// 版本对里的旧 Source；首版为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    /// 文本类资料提取出的字符数；PDF/DOCX 由既有提取链路负责，此处为 0。
    #[serde(default)]
    pub extracted_chars: u64,
    #[serde(default)]
    pub empty_document: bool,
    #[serde(default)]
    pub parse_status: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct RawAdmitReport {
    pub ok: bool,
    pub admitted: Vec<AdmittedRawFile>,
    pub rejected: Vec<IngestRejection>,
    /// 重复 sha256 被拒时回填已有 Source 的标识，便于前端提示（幂等）。
    #[serde(default)]
    pub source_id: String,
    /// 已准入但解析会失败的资料；不中断批次，也不改准入结果。
    #[serde(default)]
    pub parse_failed: Vec<IngestRejection>,
    pub index_updated: bool,
    pub index_path: String,
    pub errors: Vec<String>,
    /// Plan 7：准入成功后与索引.md 的轻量对账（additive，不改变准入结果）。
    #[serde(default)]
    pub audit_issues: Vec<crate::knowledge_quality::AuditIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IngestInit {
    pub root: String,
    pub index_path: String,
    pub created_dirs: Vec<String>,
    pub index_created: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IngestPayload {
    #[serde(default)]
    pub cards: Vec<IngestCard>,
    #[serde(default)]
    pub index_lines: Vec<String>,
    #[serde(default)]
    pub archive_moves: Vec<ArchiveMove>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IngestCard {
    pub relative_path: String,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub sources: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ArchiveMove {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IngestRejection {
    pub relative_path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ValidatedCard {
    pub relative_path: String,
    pub title: String,
    pub content: String,
    pub sources: Vec<String>,
    pub index_line: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct IngestValidation {
    pub ok: bool,
    pub cards: Vec<ValidatedCard>,
    pub rejected_cards: Vec<IngestRejection>,
    pub index_lines: Vec<String>,
    pub archive_moves: Vec<ArchiveMove>,
    pub rejected_moves: Vec<IngestRejection>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CreatedCard {
    pub relative_path: String,
    pub title: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ApplyReport {
    pub ok: bool,
    pub created: Vec<CreatedCard>,
    pub rejected_cards: Vec<IngestRejection>,
    pub index_updated: bool,
    pub moved: Vec<ArchiveMove>,
    pub move_errors: Vec<IngestRejection>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PrepareFile {
    pub relative_path: String,
    pub chars: usize,
    /// 修改时间（Unix 秒），供界面按新到旧展示。
    pub modified: Option<u64>,
}

/// 整理队列的一项；`status` = selected / queued / pending_review。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IngestCandidate {
    pub relative_path: String,
    pub status: String,
    pub modified: Option<u64>,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PrepareResult {
    pub prompt: String,
    pub files: Vec<PrepareFile>,
    /// 收件箱材料正文（红线扫描对象），与 prompt 来自同一批文件。
    pub user_input_text: String,
    pub index_path: String,
    /// 已有 approve_raw 且哈希未变的 raw 文件数量（不再进入批次）。
    pub skipped_processed: usize,
    /// 已在待审核批次中、本次不重复选入的材料数量。
    pub skipped_pending: usize,
    /// 每批最多材料份数。
    pub batch_limit: usize,
    /// 全部可读候选（含本批、排队与待审核），按修改时间新→旧。
    pub candidates: Vec<IngestCandidate>,
}

/// 原子知识记录（`omnidesk.atom.v1`）。字段与 engine 提示词输出一一对应。
/// `type` 是 JSON 字段名，Rust 里用 `kind` 承载，避免关键字冲突。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct AtomRecord {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub locator: String,
    #[serde(default)]
    pub topics: Vec<String>,
    #[serde(default)]
    pub entities: Vec<String>,
    #[serde(default)]
    pub evidence: String,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AtomRejection {
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct AtomValidation {
    pub ok: bool,
    pub atoms: Vec<AtomRecord>,
    pub rejected: Vec<AtomRejection>,
    pub errors: Vec<String>,
}

/// 一次切批结果。`content_sha256` 是材料内容指纹，配合 batch_id 做幂等。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AtomBatchFile {
    pub relative_path: String,
    pub content: String,
    pub chars: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AtomBatch {
    pub batch_id: String,
    pub content_sha256: String,
    pub chars: usize,
    pub files: Vec<AtomBatchFile>,
    /// 本批材料实际绑定到的 Source。由 `prepare_atom_plan` 填充，单独切批时为空。
    #[serde(default)]
    pub source_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AtomSourceBinding {
    pub relative_path: String,
    pub source_id: String,
}

/// prepare 选材 → 切批后的提取计划。`unbound_files` 是扫描到但没有
/// source_registry 记录的选材（通常是仅存在于 inbox/ 的材料），调用方需自行
/// 决定是否补准入，本模块不编造 source_id。
#[derive(Debug, Clone, Default, Serialize)]
pub struct AtomPreparePlan {
    pub ok: bool,
    pub batches: Vec<AtomBatch>,
    pub source_ids: Vec<String>,
    pub bindings: Vec<AtomSourceBinding>,
    pub unbound_files: Vec<String>,
    pub skipped_processed: usize,
    pub index: String,
    pub index_path: String,
}

/// 暂存文件结构：`staging/kb-extract/<batch_id>.json`。
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct AtomStagingBatch {
    #[serde(default)]
    pub schema: String,
    #[serde(default)]
    pub batch_id: String,
    #[serde(default)]
    pub content_sha256: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub atoms: Vec<AtomRecord>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct AtomStageOutcome {
    pub ok: bool,
    pub skipped: bool,
    pub path: String,
    pub batch_id: String,
    pub content_sha256: String,
    pub atoms: usize,
    pub errors: Vec<String>,
}

fn join_inbox_text(files: &[(String, String)]) -> String {
    files
        .iter()
        .map(|(_, content)| content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn clean_rel(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("路径为空".to_string());
    }
    let path = Path::new(text);
    if path.is_absolute() {
        return Err(format!("只接受知识库内相对路径：{text}"));
    }
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => {
                let name = name.to_string_lossy().to_string();
                if name.starts_with('.') {
                    return Err(format!("不能写入隐藏路径：{text}"));
                }
                parts.push(name);
            }
            _ => return Err(format!("路径包含非法片段：{text}")),
        }
    }
    Ok(parts.join("/"))
}

fn is_card_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    parts.len() == 3
        && parts[0] == KNOWLEDGE_DIR
        && CARD_DIRS.iter().any(|(_, section)| *section == parts[1])
        && parts[2].ends_with(".md")
}

pub(crate) fn normalized_card_body(content: &str) -> String {
    vault_note::parse_note(content)
        .body
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect()
}

fn section_of(path: &str) -> &'static str {
    for (dir, section) in CARD_DIRS {
        if path.starts_with(dir) {
            return section;
        }
    }
    "概念"
}

fn card_file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn title_key(value: &str) -> String {
    value.trim().to_lowercase()
}

fn index_titles(index: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in index.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("- [") {
            continue;
        }
        let start = 3;
        if let Some(end) = trimmed[start..].find(']') {
            out.push(title_key(&trimmed[start..start + end]));
        }
    }
    out
}

fn existing_card_titles(scan: &VaultScan) -> Vec<String> {
    let mut out = Vec::new();
    for file in &scan.files {
        if is_card_path(&file.relative_path) {
            if let Some(stem) = file.file_name.strip_suffix(".md") {
                out.push(title_key(stem));
            }
        }
    }
    out
}

pub fn init_vault(root: &Path) -> Result<IngestInit, String> {
    let mut created = Vec::new();
    for rel in [
        KNOWLEDGE_DIR,
        CONCEPT_DIR,
        METHOD_DIR,
        CASE_DIR,
        SUMMARY_DIR,
        TOPIC_DIR,
        ORIGINAL_DIR,
        INBOX_DIR,
        RAW_DIR,
    ] {
        let path = root.join(rel);
        if !path.is_dir() {
            fs::create_dir_all(&path)
                .map_err(|e| format!("创建目录失败（{}）：{}", path.display(), e))?;
            created.push(rel.to_string());
        }
    }
    let index = root.join(INDEX_REL);
    let index_created = if index.is_file() {
        false
    } else {
        fs::write(&index, INDEX_TEMPLATE)
            .map_err(|e| format!("写入索引失败（{}）：{}", index.display(), e))?;
        true
    };
    Ok(IngestInit {
        root: root.display().to_string(),
        index_path: index.display().to_string(),
        created_dirs: created,
        index_created,
    })
}


fn now_unix_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 校验 raw 文件名：只许一个普通文件名，拒绝路径、隐藏名、空名与会破坏
/// 索引 Markdown 链接的字符。
fn validate_raw_name(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("文件名不能为空".to_string());
    }
    if text != raw {
        return Err(format!("文件名首尾不能有空白：{raw:?}"));
    }
    if text == "." || text == ".." || text.starts_with('.') {
        return Err(format!("不能使用隐藏文件名：{text}"));
    }
    if text.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '/' | '\\' | ':' | '<' | '>' | '|' | '?' | '*' | '[' | ']' | '(' | ')'
            )
    }) {
        return Err(format!("文件名含非法字符：{text}"));
    }
    let path = Path::new(text);
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) if name.to_string_lossy() == text => Ok(text.to_string()),
        _ => Err(format!("只接受单个普通文件名：{text}")),
    }
}

fn raw_section_range(index: &str) -> Option<(usize, usize)> {
    let lines: Vec<&str> = index.lines().collect();
    let heading = format!("## {RAW_SECTION}");
    let start = lines
        .iter()
        .position(|line| line.trim() == heading.as_str())?;
    let end = lines[start + 1..]
        .iter()
        .position(|line| line.trim_start().starts_with("## "))
        .map(|offset| start + 1 + offset)
        .unwrap_or(lines.len());
    Some((start, end))
}

fn line_sha256(line: &str) -> Option<String> {
    let rest = line
        .split_once("sha256：")
        .or_else(|| line.split_once("sha256:"))
        .map(|(_, rest)| rest)?;
    let token: String = rest
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_hexdigit())
        .collect();
    (token.len() == 64).then(|| token.to_ascii_lowercase())
}

/// 索引「原始资料」小节里的一行解析结果（Plan 1 补建注册表用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawIndexEntry {
    pub name: String,
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
    pub source_id: String,
}

pub(crate) fn raw_index_entries(index: &str) -> Vec<RawIndexEntry> {
    let Some((start, end)) = raw_section_range(index) else {
        return Vec::new();
    };
    index
        .lines()
        .skip(start + 1)
        .take(end.saturating_sub(start + 1))
        .filter_map(parse_raw_index_entry)
        .collect()
}

/// 按 sha256 找回已登记 Source 的标识；注册表优先，索引为旧库兜底。
fn known_source_id(
    hash: &str,
    registry: &[SourceRegistryRecord],
    pending: &[SourceRegistryRecord],
    entries: &[RawIndexEntry],
) -> Option<String> {
    if let Some(id) = registry
        .iter()
        .chain(pending.iter())
        .find(|record| record.sha256 == hash)
        .map(|record| record.source_id.clone())
    {
        return Some(id);
    }
    // 旧库补建可能只拿到 12 位前缀；同哈希再次准入时仍应返回那个 id。
    if let Some(id) = registry
        .iter()
        .chain(pending.iter())
        .find(|record| {
            record.sha256.len() >= 12 && hash.starts_with(record.sha256.as_str())
        })
        .map(|record| record.source_id.clone())
    {
        return Some(id);
    }
    entries
        .iter()
        .find(|entry| entry.sha256 == hash && !entry.source_id.is_empty())
        .map(|entry| entry.source_id.clone())
}

fn parse_raw_index_entry(line: &str) -> Option<RawIndexEntry> {
    let trimmed = line.trim();
    let rest = trimmed.strip_prefix("- [")?;
    let (name, after) = rest.split_once("](")?;
    let close = after.find(')')?;
    let path = after[..close]
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_string();
    if name.trim().is_empty() || !path.starts_with(&format!("{RAW_DIR}/")) {
        return None;
    }
    let sha256 = line_sha256(trimmed)?;
    let bytes = trimmed
        .split('|')
        .find_map(|part| {
            let part = part.trim();
            if !part.ends_with("字节") {
                return None;
            }
            let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u64>().ok()
        })
        .unwrap_or(0);
    let source_id = trimmed
        .split_once("source_id：")
        .or_else(|| trimmed.split_once("source_id:"))
        .map(|(_, rest)| {
            rest.trim()
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                .collect::<String>()
        })
        .unwrap_or_default();
    Some(RawIndexEntry {
        name: name.to_string(),
        path,
        sha256,
        bytes,
        source_id,
    })
}

/// 按扩展名给出 Source 的 kind；没有扩展名时记 other。
pub fn source_kind_from_name(name: &str) -> String {
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.trim().to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "md" | "markdown" => "markdown".to_string(),
        "txt" => "text".to_string(),
        "pdf" => "pdf".to_string(),
        "docx" => "docx".to_string(),
        "" => "other".to_string(),
        other => other.to_string(),
    }
}

/// 一次准入时的解析完整性检查结果。
#[derive(Debug, Clone, PartialEq, Eq)]
struct ParseInspection {
    extracted_chars: u64,
    empty_document: bool,
    parse_status: String,
    failure_note: String,
}

fn parse_failed(reason: &str) -> ParseInspection {
    ParseInspection {
        extracted_chars: 0,
        empty_document: false,
        parse_status: PARSE_STATUS_FAILED.to_string(),
        failure_note: reason.to_string(),
    }
}

/// 文本类资料在准入时提取字符数并标记空文档；PDF/DOCX 不改既有提取链路，
/// 只做容器结构检查，结构损坏时记录 parse_failed 而不中断批次。
fn inspect_source_parse(name: &str, bytes: &[u8]) -> ParseInspection {
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if crate::knowledge_vault::VAULT_NOTE_EXTS.contains(&ext.as_str()) {
        return match std::str::from_utf8(bytes) {
            Ok(text) => {
                let extracted_chars = text.chars().count() as u64;
                let empty = text.trim().is_empty();
                ParseInspection {
                    extracted_chars,
                    empty_document: empty,
                    parse_status: if empty {
                        PARSE_STATUS_EMPTY.to_string()
                    } else {
                        PARSE_STATUS_EXTRACTED.to_string()
                    },
                    failure_note: String::new(),
                }
            }
            Err(_) => parse_failed("文本不是合法 UTF-8，无法提取正文"),
        };
    }
    if ext == "pdf" {
        let head = bytes
            .get(..bytes.len().min(1024))
            .map(|head| head.windows(5).any(|window| window == b"%PDF-"))
            .unwrap_or(false);
        return ParseInspection {
            extracted_chars: 0,
            empty_document: false,
            parse_status: if head {
                PARSE_STATUS_DEFERRED.to_string()
            } else {
                PARSE_STATUS_FAILED.to_string()
            },
            failure_note: if head {
                String::new()
            } else {
                "PDF 缺少 %PDF- 文件头，现有提取链路会失败".to_string()
            },
        };
    }
    if ext == "docx" {
        let ok = bytes.starts_with(b"PK\x03\x04");
        return ParseInspection {
            extracted_chars: 0,
            empty_document: false,
            parse_status: if ok {
                PARSE_STATUS_DEFERRED.to_string()
            } else {
                PARSE_STATUS_FAILED.to_string()
            },
            failure_note: if ok {
                String::new()
            } else {
                "DOCX 不是有效 ZIP 容器，现有提取链路会失败".to_string()
            },
        };
    }
    ParseInspection {
        extracted_chars: 0,
        empty_document: false,
        parse_status: PARSE_STATUS_DEFERRED.to_string(),
        failure_note: String::new(),
    }
}

/// 准入批次编号：`b-YYYYMMDD-HHMMSS`（本地时间），同一调用内所有 Source 共用。
fn batch_id_from_at(at: &str) -> String {
    let digits = |slice: &str| -> String {
        slice
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect()
    };
    if at.len() >= 19 {
        format!("b-{}-{}", digits(&at[..10]), digits(&at[11..19]))
    } else {
        "b-unknown".to_string()
    }
}

fn raw_section_hashes(index: &str) -> Vec<String> {
    let Some((start, end)) = raw_section_range(index) else {
        return Vec::new();
    };
    index
        .lines()
        .skip(start + 1)
        .take(end.saturating_sub(start + 1))
        .filter_map(line_sha256)
        .collect()
}

fn renamed_raw_name(name: &str, hash: &str) -> String {
    let short = &hash[..hash.len().min(12)];
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem}-{short}.{ext}"),
        _ => format!("{name}-{short}"),
    }
}

fn raw_index_line(name: &str, hash: &str, bytes: u64, admitted_at: &str, source_id: &str) -> String {
    // 用尖括号包住链接目标，文件名含空格时仍是合法 Markdown 链接。
    format!(
        "- [{name}](<{RAW_DIR}/{name}>) | 准入时间：{admitted_at} | sha256：{hash} | {bytes} 字节 | source_id：{source_id}"
    )
}

fn append_raw_index_lines(index: &str, additions: &[String]) -> String {
    let mut lines: Vec<String> = index.lines().map(str::to_string).collect();
    if lines.is_empty() {
        lines.extend(INDEX_TEMPLATE.lines().map(str::to_string));
    }
    let fresh: Vec<String> = additions
        .iter()
        .filter(|line| !lines.iter().any(|existing| existing.trim() == line.trim()))
        .cloned()
        .collect();
    if fresh.is_empty() {
        let mut unchanged = lines.join("\n");
        if !unchanged.ends_with('\n') {
            unchanged.push('\n');
        }
        return unchanged;
    }
    let heading = format!("## {RAW_SECTION}");
    if let Some(pos) = lines.iter().position(|line| line.trim() == heading) {
        let mut insert = pos + 1;
        while insert < lines.len() && !lines[insert].trim_start().starts_with("## ") {
            insert += 1;
        }
        // 追加到本节最后一个非空行之后，避免每条资料之间被空行隔开。
        while insert > pos + 1 && lines[insert - 1].trim().is_empty() {
            insert -= 1;
        }
        lines.splice(insert..insert, fresh);
    } else {
        if lines.last().map(|line| !line.trim().is_empty()).unwrap_or(false) {
            lines.push(String::new());
        }
        lines.push(heading);
        lines.extend(fresh);
    }
    let mut out = lines.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

static RAW_TEMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn raw_temp_path(dir: &Path, name: &str) -> std::path::PathBuf {
    use std::sync::atomic::Ordering;
    let stamp = format!(
        "{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
        RAW_TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    dir.join(format!(".{name}.{stamp}.tmp"))
}

/// raw 专用新建写入：临时文件 + fsync + 硬链接发布；目标已存在时硬链接原子失败，
/// 绝不覆盖。失败会清理临时文件。
fn write_raw_atomically(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = target
        .parent()
        .ok_or_else(|| format!("raw 目标没有父目录：{}", target.display()))?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "raw".to_string());
    let temp = raw_temp_path(dir, &name);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| format!("无法创建 raw 临时文件（{}）：{}", temp.display(), e))?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&temp);
        return Err(format!("写入 raw 临时文件失败（{}）：{}", temp.display(), e));
    }
    // Windows 下已打开的文件不能被删除；发布/清理临时文件前先关闭句柄。
    drop(file);
    let result = match fs::hard_link(&temp, target) {
        Ok(()) => {
            let _ = fs::File::open(dir).and_then(|dir| dir.sync_all());
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(format!("目标已存在，raw 新建不会覆盖：{}", target.display()))
        }
        Err(e) => Err(format!(
            "发布 raw 文件失败（{}）：{}；目标未被改动",
            target.display(),
            e
        )),
    };
    let _ = fs::remove_file(&temp);
    result
}

fn existing_file_hash(path: &Path) -> Result<String, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("无法确认 raw 目标状态（{}）：{}", path.display(), e))?;
    if meta.file_type().is_symlink() {
        return Err(format!("raw 目标位置是符号链接，拒绝写入：{}", path.display()));
    }
    if !meta.is_file() {
        return Err(format!("raw 目标位置不是普通文件：{}", path.display()));
    }
    let bytes = fs::read(path)
        .map_err(|e| format!("读取既有 raw 文件失败（{}）：{}", path.display(), e))?;
    Ok(crate::sha256::sha256_hex(&bytes))
}

/// 把一批原始资料准入到 `raw/`，并记录到索引「原始资料」小节。
///
/// 规则：同哈希拒绝；同名不同内容换名为「原名-哈希前12位」；目标永不覆盖。
/// 索引保存失败时回滚本轮新建的 raw 文件。
pub fn admit_raw_files(
    root: &Path,
    files: &[RawFileInput],
    utc_offset_minutes: i32,
) -> RawAdmitReport {
    admit_raw_files_with_policy(root, files, &RulePolicy::clean(), utc_offset_minutes)
}

/// 从文件选择框给出的绝对路径读取 raw 输入字节。只读普通文件，超限拒绝。
pub fn read_raw_file(path: &Path) -> Result<RawFileInput, String> {
    if !path.is_absolute() {
        return Err(format!("raw 上传只接受绝对路径：{}", path.display()));
    }
    let meta = fs::metadata(path)
        .map_err(|e| format!("无法读取文件信息（{}）：{}", path.display(), e))?;
    if !meta.is_file() {
        return Err(format!("不是普通文件，拒绝上传：{}", path.display()));
    }
    if meta.len() > RAW_MAX_INPUT_BYTES {
        return Err(format!(
            "文件 {} 字节，超过 raw 上传上限 {} 字节：{}",
            meta.len(),
            RAW_MAX_INPUT_BYTES,
            path.display()
        ));
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| format!("路径没有文件名：{}", path.display()))?;
    let bytes = fs::read(path)
        .map_err(|e| format!("读取上传文件失败（{}）：{}", path.display(), e))?;
    Ok(RawFileInput { name, bytes })
}

/// 带 Profile 隐私策略的准入入口；`knowledge_raw_admit` 走这一条，使治理记录
/// 与工作记录使用同一套 mask_privacy 约束。
pub fn admit_raw_files_with_policy(
    root: &Path,
    files: &[RawFileInput],
    policy: &RulePolicy,
    utc_offset_minutes: i32,
) -> RawAdmitReport {
    let index_path = root.join(INDEX_REL);
    let mut report = RawAdmitReport {
        index_path: index_path.display().to_string(),
        ..Default::default()
    };
    let raw_dir = root.join(RAW_DIR);
    match fs::symlink_metadata(&raw_dir) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
        Ok(_) => {
            report.errors.push(format!(
                "raw 目录不是普通目录（{}）；请先初始化知识库",
                raw_dir.display()
            ));
            return report;
        }
        Err(e) => {
            report.errors.push(format!(
                "raw 目录不存在（{}）：{}；请先初始化知识库",
                raw_dir.display(),
                e
            ));
            return report;
        }
    }
    match fs::symlink_metadata(&index_path) {
        Ok(meta) if meta.file_type().is_file() && !meta.file_type().is_symlink() => {}
        Ok(_) => {
            report.errors.push(format!(
                "索引不是普通文件（{}）",
                index_path.display()
            ));
            return report;
        }
        Err(e) => {
            report.errors.push(format!(
                "读取索引失败（{}）：{}",
                index_path.display(),
                e
            ));
            return report;
        }
    }
    let index = match fs::read_to_string(&index_path) {
        Ok(index) => index,
        Err(e) => {
            report.errors.push(format!(
                "读取索引失败（{}）：{}",
                index_path.display(),
                e
            ));
            return report;
        }
    };
    let mut known_hashes = raw_section_hashes(&index);
    let now = now_unix_seconds();
    let admitted_at = rfc3339_local(now, utc_offset_minutes);
    let batch_id = batch_id_from_at(&admitted_at);

    // Plan 1：首次准入前从既有 raw_admissions 推导补建 Source 注册表。
    // 补建失败只记错误，不阻塞本次准入。
    if let Err(e) = knowledge_governance::ensure_source_registry(root) {
        report
            .errors
            .push(format!("Source 注册表补建失败（继续准入）：{e}"));
    }
    let registry = match knowledge_governance::list_source_records(root) {
        Ok(records) => records,
        Err(e) => {
            report.errors.push(format!("读取 Source 注册表失败：{e}"));
            Vec::new()
        }
    };
    let index_entries = raw_index_entries(&index);
    let mut taken_ids: Vec<String> = registry
        .iter()
        .map(|record| record.source_id.clone())
        .chain(
            index_entries
                .iter()
                .map(|entry| entry.source_id.clone())
                .filter(|id| !id.is_empty()),
        )
        .collect();
    let mut name_history: Vec<(String, String)> = registry
        .iter()
        .map(|record| (record.original_name.clone(), record.source_id.clone()))
        .collect();
    let mut index_additions = Vec::new();
    let mut created_paths = Vec::new();
    let mut pending_registry: Vec<SourceRegistryRecord> = Vec::new();

    for file in files {
        let name = match validate_raw_name(&file.name) {
            Ok(name) => name,
            Err(reason) => {
                report.rejected.push(IngestRejection {
                    relative_path: file.name.clone(),
                    reason,
                });
                continue;
            }
        };
        let hash = crate::sha256::sha256_hex(&file.bytes);
        if known_hashes.iter().any(|existing| existing == &hash) {
            let existing_id = known_source_id(&hash, &registry, &pending_registry, &index_entries)
                .or_else(|| knowledge_governance::make_source_id(&hash, &taken_ids).ok())
                .unwrap_or_default();
            if report.source_id.is_empty() {
                report.source_id = existing_id.clone();
            }
            report.rejected.push(IngestRejection {
                relative_path: format!("{RAW_DIR}/{name}"),
                reason: format!(
                    "重复资料：sha256 已登记（已有 source_id：{existing_id}），拒绝重复写入"
                ),
            });
            continue;
        }

        let original = raw_dir.join(&name);
        let mut final_name = name.clone();
        let mut renamed = false;
        if original.exists() || fs::symlink_metadata(&original).is_ok() {
            match existing_file_hash(&original) {
                Ok(existing) if existing == hash => {
                    let existing_id =
                        known_source_id(&hash, &registry, &pending_registry, &index_entries)
                        .or_else(|| knowledge_governance::make_source_id(&hash, &taken_ids).ok())
                        .unwrap_or_default();
                    if report.source_id.is_empty() {
                        report.source_id = existing_id.clone();
                    }
                    report.rejected.push(IngestRejection {
                        relative_path: format!("{RAW_DIR}/{name}"),
                        reason: format!(
                            "重复资料：raw 里已有相同内容的同名文件（已有 source_id：{existing_id}）"
                        ),
                    });
                    continue;
                }
                Ok(_) => {
                    final_name = renamed_raw_name(&name, &hash);
                    renamed = true;
                }
                Err(reason) => {
                    report.rejected.push(IngestRejection {
                        relative_path: format!("{RAW_DIR}/{name}"),
                        reason,
                    });
                    continue;
                }
            }
        }

        // Source 标识只依赖 sha256 与已占用前缀；写盘失败时不占用该标识。
        let source_id = match knowledge_governance::make_source_id(&hash, &taken_ids) {
            Ok(id) => id,
            Err(reason) => {
                report.rejected.push(IngestRejection {
                    relative_path: format!("{RAW_DIR}/{final_name}"),
                    reason,
                });
                continue;
            }
        };
        let target = raw_dir.join(&final_name);
        if fs::symlink_metadata(&target).is_ok() {
            report.rejected.push(IngestRejection {
                relative_path: format!("{RAW_DIR}/{final_name}"),
                reason: "换名后的 raw 目标已存在，拒绝覆盖".to_string(),
            });
            continue;
        }
        if let Err(reason) = write_raw_atomically(&target, &file.bytes) {
            report.rejected.push(IngestRejection {
                relative_path: format!("{RAW_DIR}/{final_name}"),
                reason,
            });
            continue;
        }

        // 版本对：同名不同内容；replaces 指向最近一次同名的既有 Source。
        let replaces = name_history
            .iter()
            .rev()
            .find(|(known_name, _)| known_name == &name)
            .map(|(_, id)| id.clone());
        let action = if replaces.is_some() {
            knowledge_governance::SOURCE_ACTION_REPLACE
        } else {
            knowledge_governance::SOURCE_ACTION_ADMIT
        };
        let inspection = inspect_source_parse(&name, &file.bytes);
        if inspection.parse_status == PARSE_STATUS_FAILED {
            report.parse_failed.push(IngestRejection {
                relative_path: format!("{RAW_DIR}/{name}"),
                reason: format!(
                    "{}；文件仍准入 raw/，但后续提取会失败",
                    inspection.failure_note
                ),
            });
        }
        let bytes = file.bytes.len() as u64;
        taken_ids.push(source_id.clone());
        name_history.push((name.clone(), source_id.clone()));
        created_paths.push(target);
        known_hashes.push(hash.clone());
        index_additions.push(raw_index_line(
            &final_name,
            &hash,
            bytes,
            &admitted_at,
            &source_id,
        ));
        pending_registry.push(SourceRegistryRecord {
            at: admitted_at.clone(),
            action: action.to_string(),
            source_id: source_id.clone(),
            path: format!("{RAW_DIR}/{final_name}"),
            original_name: name.clone(),
            sha256: hash.clone(),
            bytes,
            kind: source_kind_from_name(&name),
            batch_id: batch_id.clone(),
            status: knowledge_governance::SOURCE_STATUS_ADMITTED.to_string(),
            replaces: replaces.clone(),
            extracted_chars: inspection.extracted_chars,
            empty_document: inspection.empty_document,
            parse_status: inspection.parse_status.clone(),
        });
        report.admitted.push(AdmittedRawFile {
            original_name: name,
            relative_path: format!("{RAW_DIR}/{final_name}"),
            sha256: hash,
            bytes,
            renamed,
            source_id,
            replaces,
            extracted_chars: inspection.extracted_chars,
            empty_document: inspection.empty_document,
            parse_status: inspection.parse_status,
        });
    }

    if !index_additions.is_empty() {
        let next = append_raw_index_lines(&index, &index_additions);
        let expected = vault_write::content_sha256(&index);
        match vault_write::save_note(root, INDEX_REL, &next, &expected) {
            Ok(_) => report.index_updated = true,
            Err(e) => {
                report.errors.push(format!("索引更新失败：{e}"));
                for path in &created_paths {
                    let _ = fs::remove_file(path);
                }
                report.admitted.clear();
                pending_registry.clear();
            }
        }
    }
    for record in &pending_registry {
        if let Err(e) = knowledge_governance::append_source_record(root, record) {
            report.errors.push(format!(
                "Source 注册表写入失败（{}）：{}",
                record.path, e
            ));
        }
    }
    for admitted in &report.admitted {
        let entry = GovernanceEntry {
            action: "admit".to_string(),
            subject: admitted.relative_path.clone(),
            sha256: admitted.sha256.clone(),
            note: format!(
                "原名：{}；{} 字节；source_id：{}",
                admitted.original_name, admitted.bytes, admitted.source_id
            ),
        };
        if let Err(e) = knowledge_governance::append_record_at(
            root,
            knowledge_governance::KIND_RAW_ADMISSIONS,
            &entry,
            policy,
            now,
            utc_offset_minutes,
        ) {
            report.errors.push(format!(
                "治理准入记录写入失败（{}）：{}",
                admitted.relative_path, e
            ));
        }
    }
    report.audit_issues = crate::knowledge_quality::reconcile_admitted_with_index(root, &report.admitted);
    report.ok = report.errors.is_empty() && !report.admitted.is_empty();
    report
}

pub fn validate_payload(result: &Value, index: &str, scan: &VaultScan) -> IngestValidation {
    let mut report = IngestValidation::default();
    let payload: IngestPayload = match serde_json::from_value(result.clone()) {
        Ok(value) => value,
        Err(e) => {
            report.errors.push(format!("整理结果不是约定的 JSON：{e}"));
            return report;
        }
    };
    let mut known_titles = index_titles(index);
    known_titles.extend(existing_card_titles(scan));
    let mut existing_bodies: BTreeMap<String, String> = BTreeMap::new();
    for file in scan.files.iter().filter(|file| {
        file.kind == "note" && is_card_path(&file.relative_path)
    }) {
        if let Ok(note) = knowledge_vault::read_vault_note(Path::new(&scan.root), &file.relative_path) {
            let body = normalized_card_body(&note.content);
            if !body.is_empty() {
                existing_bodies
                    .entry(body)
                    .or_insert_with(|| file.relative_path.clone());
            }
        }
    }
    let source_paths: Vec<&str> = scan
        .files
        .iter()
        .filter(|f: &&VaultFile| {
            f.relative_path.starts_with("inbox/") || f.relative_path.starts_with("raw/")
        })
        .map(|f| f.relative_path.as_str())
        .collect();
    let mut seen_titles = Vec::new();
    let mut used_index_lines = Vec::new();

    for card in payload.cards {
        let path = match clean_rel(&card.relative_path) {
            Ok(path) => path,
            Err(reason) => {
                report.rejected_cards.push(IngestRejection {
                    relative_path: card.relative_path,
                    reason,
                });
                continue;
            }
        };
        if !is_card_path(&path) {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: "卡片只能落在 知识库/概念/、方法/、案例/、总结/ 或 主题/".to_string(),
            });
            continue;
        }
        let title = card.title.trim().to_string();
        if title.is_empty() {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: "标题不能为空".to_string(),
            });
            continue;
        }
        let key = title_key(&title);
        if known_titles.iter().any(|t| t == &key) || seen_titles.iter().any(|t| t == &key) {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: format!("标题重复：{title}"),
            });
            continue;
        }
        let body_key = normalized_card_body(&card.content);
        if !body_key.is_empty() {
            if let Some(existing) = existing_bodies.get(&body_key) {
                report.rejected_cards.push(IngestRejection {
                    relative_path: path,
                    reason: format!("正文与现有卡片重复：{existing}"),
                });
                continue;
            }
        }
        let body_chars = vault_note::parse_note(&card.content).body.chars().count();
        if body_chars > CARD_MAX_CHARS {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: format!("正文 {body_chars} 字，超过 {CARD_MAX_CHARS} 字上限"),
            });
            continue;
        }
        if card.sources.is_empty() {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: "sources 不能为空".to_string(),
            });
            continue;
        }
        let mut missing = Vec::new();
        for source in &card.sources {
            let source = match clean_rel(source) {
                Ok(value) => value,
                Err(_) => {
                    missing.push(source.clone());
                    continue;
                }
            };
            if !source_paths.iter().any(|p| p == &source) {
                missing.push(source);
            }
        }
        if !missing.is_empty() {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: format!("来源不存在：{}", missing.join(", ")),
            });
            continue;
        }
        let file_name = card_file_name(&path);
        let index_line = payload
            .index_lines
            .iter()
            .find(|line| line.contains(&title) && line.contains(file_name))
            .cloned();
        let Some(index_line) = index_line else {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: "缺少与卡片标题/文件名对应的索引行".to_string(),
            });
            continue;
        };
        if used_index_lines.iter().any(|line| line == &index_line) {
            report.rejected_cards.push(IngestRejection {
                relative_path: path,
                reason: "索引行被多张卡重复使用".to_string(),
            });
            continue;
        }
        seen_titles.push(key);
        used_index_lines.push(index_line.clone());
        report.cards.push(ValidatedCard {
            relative_path: path,
            title,
            content: card.content,
            sources: card.sources,
            index_line: index_line.clone(),
        });
        report.index_lines.push(index_line);
    }

    for mv in payload.archive_moves {
        let from = clean_rel(&mv.from);
        let to = clean_rel(&mv.to);
        match (from, to) {
            (Ok(from), Ok(to))
                if from.starts_with("inbox/")
                    && to.starts_with("知识库/原文/")
                    && (from.ends_with(".md") || from.ends_with(".txt"))
                    && !source_paths.iter().any(|p| p == &to) =>
            {
                if source_paths.iter().any(|p| p == &from) {
                    report.archive_moves.push(ArchiveMove { from, to });
                } else {
                    report.rejected_moves.push(IngestRejection {
                        relative_path: mv.from,
                        reason: "待归档文件不在扫描结果里".to_string(),
                    });
                }
            }
            (from, to) => report.rejected_moves.push(IngestRejection {
                relative_path: mv.from,
                reason: format!(
                    "归档路径不合法（{} → {}）",
                    from.unwrap_or_else(|e| e),
                    to.unwrap_or_else(|e| e)
                ),
            }),
        }
    }

    report.ok = report.errors.is_empty()
        && !report.cards.is_empty()
        && report.rejected_cards.is_empty()
        && report.rejected_moves.is_empty();
    report
}

fn append_index_lines(index: &str, entries: &[(String, String)]) -> String {
    let mut lines: Vec<String> = index.lines().map(str::to_string).collect();
    if lines.is_empty() {
        lines.extend(INDEX_TEMPLATE.lines().map(str::to_string));
    }
    for &(_, section) in CARD_DIRS {
        let heading = format!("## {section}");
        let additions: Vec<String> = entries
            .iter()
            .filter(|(s, _)| s == section)
            .map(|(_, line)| line.clone())
            .filter(|line| !lines.iter().any(|existing| existing.trim() == line.trim()))
            .collect();
        if additions.is_empty() {
            continue;
        }
        if let Some(pos) = lines.iter().position(|line| line.trim() == heading) {
            let mut insert = pos + 1;
            while insert < lines.len() && !lines[insert].trim_start().starts_with("## ") {
                insert += 1;
            }
            let mut block = Vec::new();
            if insert > pos + 1 && !lines[insert - 1].trim().is_empty() {
                block.push(String::new());
            }
            block.extend(additions);
            lines.splice(insert..insert, block);
        } else {
            if lines.last().map(|l| !l.trim().is_empty()).unwrap_or(false) {
                lines.push(String::new());
            }
            lines.push(heading);
            lines.extend(additions);
        }
    }
    let mut out = lines.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

/// 一次「Wiki 页」小节同步的结果。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct WikiIndexSync {
    /// 是否有文件写入。内容未变化时不重写，避免无意义的 mtime 变化。
    pub changed: bool,
    /// 本次列入小节的 Wiki 页数。
    pub pages: usize,
    pub index_path: String,
}

/// 从当前库文件重建索引.md 的「Wiki 页」小节。
///
/// 只列 知识库/主题、实体、案例、问题 下的页面；概念/方法卡已经在既有小节，
/// 不重复。Frontmatter 缺失或解析失败时按目录推断类型，sources 缺失不影响。
/// 其余小节原样保留，写入走同一原子写入通道并带旧版本哈希校验。
pub fn sync_wiki_index(root: &Path) -> Result<WikiIndexSync, String> {
    let scan = knowledge_vault::scan_vault(root, None)?;
    let mut pages: Vec<(String, String)> = Vec::new();
    for file in &scan.files {
        if file.kind != "note" || !crate::wiki_page::in_wiki_index_section(&file.relative_path) {
            continue;
        }
        let note = knowledge_vault::read_vault_note(root, &file.relative_path)
            .map_err(|e| format!("读取 Wiki 页失败（{}）：{}", file.relative_path, e))?;
        let doc = vault_note::parse_note(&note.content);
        let frontmatter = crate::wiki_page::parse_wiki_frontmatter(&doc);
        let title = if frontmatter.title.trim().is_empty() {
            file.file_name
                .rsplit_once('.')
                .map(|(stem, _)| stem.to_string())
                .unwrap_or_else(|| file.file_name.clone())
        } else {
            frontmatter.title.clone()
        };
        let kind = crate::wiki_page::resolve_wiki_type(&file.relative_path, &doc);
        if kind.is_empty() {
            continue;
        }
        let line = crate::wiki_page::wiki_index_line(
            &title,
            &kind,
            &doc.tags,
            &crate::wiki_page::summary_from_body(&doc.body),
            &file.relative_path,
        );
        pages.push((file.relative_path.clone(), line));
    }
    pages.sort_by(|a, b| a.0.cmp(&b.0));
    let rows: Vec<String> = pages.into_iter().map(|(_, line)| line).collect();

    let index_path = root.join(INDEX_REL);
    let exists = index_path.is_file();
    let original = if exists {
        fs::read_to_string(&index_path)
            .map_err(|e| format!("读取知识库索引失败（{}）：{}", index_path.display(), e))?
    } else {
        INDEX_TEMPLATE.to_string()
    };
    let next = crate::wiki_page::apply_wiki_section(&original, &rows);
    let changed = next != original;
    if changed {
        if exists {
            let expected = vault_write::content_sha256(&original);
            vault_write::save_note(root, INDEX_REL, &next, &expected)?;
        } else {
            vault_write::create_note(root, INDEX_REL, &next)?;
        }
    }
    Ok(WikiIndexSync {
        changed,
        pages: rows.len(),
        index_path: index_path.display().to_string(),
    })
}

pub fn apply_payload(root: &Path, result: &Value, scan: &VaultScan) -> ApplyReport {
    let index = fs::read_to_string(root.join(INDEX_REL)).unwrap_or_else(|_| INDEX_TEMPLATE.to_string());
    let validation = validate_payload(result, &index, scan);
    let mut report = ApplyReport {
        rejected_cards: validation.rejected_cards.clone(),
        errors: validation.errors.clone(),
        ..Default::default()
    };
    let mut entries: Vec<(String, String)> = Vec::new();
    for card in &validation.cards {
        // 审核通过后的归档会把 inbox/ 原文移到 知识库/原文/；卡片 frontmatter 里的
        // sources 同步改写，避免刚建好的卡片引用指向不存在的 inbox 路径。
        let content = rewrite_archived_sources(&card.content, &validation.archive_moves);
        match vault_write::create_note(root, &card.relative_path, &content) {
            Ok(note) => {
                report.created.push(CreatedCard {
                    relative_path: card.relative_path.clone(),
                    title: card.title.clone(),
                    bytes: note.bytes,
                });
                entries.push((section_of(&card.relative_path).to_string(), card.index_line.clone()));
            }
            Err(e) => report.rejected_cards.push(IngestRejection {
                relative_path: card.relative_path.clone(),
                reason: e,
            }),
        }
    }
    if !entries.is_empty() {
        let next = append_index_lines(&index, &entries);
        let expected = vault_write::content_sha256(&index);
        match vault_write::save_note(root, INDEX_REL, &next, &expected) {
            Ok(_) => {
                report.index_updated = true;
                if let Err(e) = sync_wiki_index(root) {
                    report.errors.push(format!("Wiki 索引小节更新失败：{e}"));
                }
            }
            Err(e) => {
                report.errors.push(format!("索引更新失败：{e}"));
                for card in &report.created {
                    let _ = fs::remove_file(root.join(&card.relative_path));
                }
                report.created.clear();
            }
        }
    }
    if !entries.is_empty() && !report.index_updated {
        for mv in &validation.archive_moves {
            report.move_errors.push(IngestRejection {
                relative_path: mv.from.clone(),
                reason: "索引未更新，原文未归档".to_string(),
            });
        }
    } else {
    for mv in &validation.archive_moves {
        let source = match knowledge_vault::resolve_vault_file(root, &mv.from) {
            Ok(path) => path,
            Err(e) => {
                report.move_errors.push(IngestRejection {
                    relative_path: mv.from.clone(),
                    reason: e,
                });
                continue;
            }
        };
        let target = root.join(&mv.to);
        if target.exists() {
            report.move_errors.push(IngestRejection {
                relative_path: mv.from.clone(),
                reason: format!("归档目标已存在：{}", mv.to),
            });
            continue;
        }
        if let Some(parent) = target.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                report.move_errors.push(IngestRejection {
                    relative_path: mv.from.clone(),
                    reason: format!("创建归档目录失败：{e}"),
                });
                continue;
            }
        }
        match fs::rename(&source, &target) {
            Ok(_) => report.moved.push(mv.clone()),
            Err(e) => report.move_errors.push(IngestRejection {
                relative_path: mv.from.clone(),
                reason: format!("移动原文失败：{e}"),
            }),
        }
    }
    }
    report.ok = report.errors.is_empty() && !report.created.is_empty();
    report
}

fn rewrite_archived_sources(content: &str, moves: &[ArchiveMove]) -> String {
    let mut out = content.to_string();
    for mv in moves {
        out = out.replace(&mv.from, &mv.to);
    }
    out
}

#[derive(Debug, Clone, Default)]
struct IngestSelection {
    selected: Vec<VaultFile>,
    queued: Vec<VaultFile>,
    pending_review: Vec<VaultFile>,
    skipped_processed: usize,
}

fn ingest_priority(a: &VaultFile, b: &VaultFile) -> std::cmp::Ordering {
    b.modified
        .unwrap_or(0)
        .cmp(&a.modified.unwrap_or(0))
        .then_with(|| a.relative_path.cmp(&b.relative_path))
}

/// 整理批次选材：inbox/ 与 raw/ 的可读文本统一按修改时间新→旧；
/// 已在待审核批次中的材料不重复选入；raw 排除已 approve 且哈希未变的文件；
/// 最多 `INGEST_BATCH_MAX_FILES` 份，其余留在队列。
fn select_ingest_notes(
    root: &Path,
    scan: &VaultScan,
    pending_sources: &BTreeSet<String>,
) -> Result<IngestSelection, String> {
    let admissions = knowledge_governance::list_records(root, knowledge_governance::KIND_RAW_ADMISSIONS)
        .map_err(|e| format!("读取 raw 准入台账失败：{e}"))?;
    let decisions = knowledge_governance::list_records(root, knowledge_governance::KIND_REVIEW_DECISIONS)
        .map_err(|e| format!("读取审核台账失败：{e}"))?;
    let mut admitted: std::collections::BTreeMap<String, (String, String)> =
        std::collections::BTreeMap::new();
    for record in admissions.iter() {
        if record.action == "admit" {
            admitted.insert(
                record.subject.clone(),
                (record.sha256.to_ascii_lowercase(), record.at.clone()),
            );
        }
    }
    let mut approved: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for record in decisions.iter().filter(|record| record.action == "approve_raw") {
        approved.insert(record.subject.clone(), record.sha256.to_ascii_lowercase());
    }
    // 兼容旧版：从 approve_card 对应的卡片 frontmatter.sources 里回收 raw 来源。
    let mut approved_card_sources: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    for record in decisions.iter() {
        if record.action != "approve_card" {
            continue;
        }
        let Ok(note) = knowledge_vault::read_vault_note(root, &record.subject) else {
            continue;
        };
        let parsed = vault_note::parse_note(&note.content);
        for property in &parsed.properties {
            if !property.key.eq_ignore_ascii_case("sources") {
                continue;
            }
            let values: Vec<String> = match &property.value {
                vault_note::PropertyValue::List(items) => items.clone(),
                vault_note::PropertyValue::Text(text) => text
                    .split(',')
                    .map(|item| item.trim().to_string())
                    .collect(),
                _ => Vec::new(),
            };
            for value in values {
                if value.starts_with("raw/") {
                    approved_card_sources
                        .entry(value)
                        .and_modify(|current| {
                            if record.at > *current {
                                *current = record.at.clone();
                            }
                        })
                        .or_insert_with(|| record.at.clone());
                }
            }
        }
    }
    let mut pending_review: Vec<VaultFile> = Vec::new();
    let mut candidates: Vec<VaultFile> = Vec::new();
    let mut skipped_processed = 0usize;
    for file in scan.files.iter().filter(|file| {
        file.kind == "note"
            && (file.relative_path.starts_with("inbox/")
                || file.relative_path.starts_with("raw/"))
    }) {
        if pending_sources.contains(&file.relative_path) {
            pending_review.push(file.clone());
            continue;
        }
        if file.relative_path.starts_with("raw/") {
            if let Some((admission_hash, admission_at)) = admitted.get(&file.relative_path) {
                if let Ok(bytes) = fs::read(root.join(&file.relative_path)) {
                    let current = crate::sha256::sha256_hex(&bytes);
                    let prefix: String = current.chars().take(12).collect();
                    if admission_hash == &prefix {
                        let approved_hash = approved
                            .get(&file.relative_path)
                            .map(|value| value.as_str() == prefix)
                            .unwrap_or(false);
                        let approved_card = approved_card_sources
                            .get(&file.relative_path)
                            .map(|approved_at| approved_at > admission_at)
                            .unwrap_or(false);
                        if approved_hash || approved_card {
                            skipped_processed += 1;
                            continue;
                        }
                    }
                }
            }
        }
        candidates.push(file.clone());
    }
    candidates.sort_by(ingest_priority);
    pending_review.sort_by(ingest_priority);
    let selected_len = candidates.len().min(INGEST_BATCH_MAX_FILES);
    let queued = candidates.split_off(selected_len);
    Ok(IngestSelection {
        selected: candidates,
        queued,
        pending_review,
        skipped_processed,
    })
}

pub fn prepare_inbox(
    root: &Path,
    dsh_home: &Path,
    python: &str,
    engine_dir: &Path,
    dictionary_path: Option<&Path>,
    pending_sources: &[String],
) -> Result<PrepareResult, String> {
    let scan = knowledge_vault::scan_vault(root, None)?;
    let pending: BTreeSet<String> = pending_sources.iter().cloned().collect();
    let selection = select_ingest_notes(root, &scan, &pending)?;
    if selection.selected.is_empty() {
        let mut reasons = Vec::new();
        if !selection.pending_review.is_empty() {
            reasons.push(format!("{} 份材料已在待审核批次中", selection.pending_review.len()));
        }
        if selection.skipped_processed > 0 {
            reasons.push(format!("{} 份已处理跳过", selection.skipped_processed));
        }
        return Err(if reasons.is_empty() {
            "inbox/ 与 raw/ 没有可整理的 Markdown/文本材料。".to_string()
        } else {
            format!(
                "没有新的可整理材料：{}。请先到「必须人工」处理已有待审核项。",
                reasons.join("，")
            )
        });
    }
    let mut files = Vec::new();
    for file in &selection.selected {
        let note = knowledge_vault::read_vault_note(root, &file.relative_path)?;
        files.push((file.relative_path.clone(), note.content));
    }
    let index_path = root.join(INDEX_REL);
    if !index_path.is_file() {
        init_vault(root)?;
    }
    let index = fs::read_to_string(&index_path)
        .map_err(|e| format!("读取索引失败（{}）：{}", index_path.display(), e))?;
    let mut spec_parts = Vec::new();
    for relative in [
        "knowledge-agent/SKILL.md",
        "knowledge-search/SKILL.md",
    ] {
        let path = dsh_home.join("skills").join(relative);
        if let Ok(text) = fs::read_to_string(&path) {
            spec_parts.push(text);
        }
    }
    if spec_parts.is_empty() {
        return Err(format!(
            "找不到建卡规范：{} / {}（请先完成首次启动的技能播种）",
            dsh_home.join("skills/knowledge-agent/SKILL.md").display(),
            dsh_home.join("skills/knowledge-search/SKILL.md").display()
        ));
    }
    let card_spec = spec_parts.join("\n\n---\n\n");
    let payload = serde_json::json!({
        "files": files.iter().map(|(path, content)| serde_json::json!({
            "relative_path": path,
            "content": content,
        })).collect::<Vec<_>>(),
        "index": index,
        "card_spec": card_spec,
        "dictionary_path": dictionary_path.map(|p| p.display().to_string()),
    });
    let mut child = Command::new(python)
        .arg("-m")
        .arg("omnidesk_engine.knowledge_ingest")
        .current_dir(engine_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动整理提示词组装失败（{}）：{}", python, e))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.to_string().as_bytes())
            .map_err(|e| format!("写入整理提示词请求失败：{}", e))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("等待整理提示词组装失败：{}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: String = stderr.lines().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | ");
        return Err(format!("整理提示词组装失败：{}", tail));
    }
    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("整理提示词组装返回的不是 JSON：{}", e))?;
    let prompt = value
        .get("prompt")
        .and_then(Value::as_str)
        .ok_or_else(|| "整理提示词组装结果缺少 prompt".to_string())?;
    let mut candidates: Vec<IngestCandidate> = Vec::new();
    for (file, status) in selection
        .selected
        .iter()
        .map(|file| (file, "selected"))
        .chain(selection.queued.iter().map(|file| (file, "queued")))
        .chain(selection.pending_review.iter().map(|file| (file, "pending_review")))
    {
        candidates.push(IngestCandidate {
            relative_path: file.relative_path.clone(),
            status: status.to_string(),
            modified: file.modified,
            bytes: file.bytes,
        });
    }
    candidates.sort_by(|a, b| {
        b.modified
            .unwrap_or(0)
            .cmp(&a.modified.unwrap_or(0))
            .then_with(|| a.relative_path.cmp(&b.relative_path))
    });
    Ok(PrepareResult {
        prompt: prompt.to_string(),
        files: files
            .iter()
            .zip(selection.selected.iter())
            .map(|((path, content), file)| PrepareFile {
                relative_path: path.clone(),
                chars: content.chars().count(),
                modified: file.modified,
            })
            .collect(),
        user_input_text: join_inbox_text(&files),
        index_path: index_path.display().to_string(),
        skipped_processed: selection.skipped_processed,
        skipped_pending: selection.pending_review.len(),
        batch_limit: INGEST_BATCH_MAX_FILES,
        candidates,
    })
}

/// 解析模型返回的 JSON 文本。
///
/// 模型输出常见三类偏差：外层多一层代码围栏或前后解释、结构标点写成全角、
/// 对象末尾多一个逗号。这里只做保守修补：先按原样解析，失败后再剥围栏、
/// 截取最外层对象、修正字符串外的标点。不补全截断的 JSON，也不猜内容。
pub fn parse_result_text(text: &str) -> Result<Value, String> {
    let trimmed = text.trim().trim_start_matches('\u{feff}');
    if trimmed.is_empty() {
        return Err("模型返回了空结果。".to_string());
    }
    let body = strip_code_fence(trimmed);
    let direct_error = match serde_json::from_str(body) {
        Ok(value) => return Ok(value),
        Err(error) => error.to_string(),
    };
    let object = outermost_object(body);
    if object.len() != body.len() {
        if let Ok(value) = serde_json::from_str(object) {
            return Ok(value);
        }
    }
    if let Some(value) = first_json_object(body) {
        return Ok(value);
    }
    let repaired = repair_structural_punctuation(object);
    if repaired != object {
        if let Ok(value) = serde_json::from_str(&repaired) {
            return Ok(value);
        }
        if let Some(value) = first_json_object(&repaired) {
            return Ok(value);
        }
    }
    let smart = repair_unescaped_quotes_and_escapes(object);
    if smart != object {
        if let Ok(value) = serde_json::from_str(&smart) {
            return Ok(value);
        }
        if let Some(value) = first_json_object(&smart) {
            return Ok(value);
        }
    }
    Err(format!("整理结果不是合法 JSON：{direct_error}"))
}

/// 针对长中文 Markdown 字符串内常见 LLM 语法偏差做更严格的前瞻修复：
/// 1) 合法 JSON 转义之外的裸反斜杠（如 `\d`、`\s`、`\_`、`C:\Users`）自动转为 `\\`；
/// 2) 仅在引号后紧跟合法 JSON 结构后继时才判定为字符串闭合，其余裸 `"`（如正文里的
///    `"fast"，`、`foo=""`、`"key": 中文`）统一转义为 `\"`；
/// 3) 剥离字符串内裸换行与对象/数组末尾多余逗号。
fn repair_unescaped_quotes_and_escapes(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(text.len() + 32);
    let mut in_string = false;
    let mut comma_at: Option<usize> = None;
    let mut i = 0;

    fn next_non_ws(chars: &[char], mut idx: usize) -> Option<(usize, char)> {
        while idx < chars.len() {
            if !chars[idx].is_whitespace() {
                return Some((idx, chars[idx]));
            }
            idx += 1;
        }
        None
    }

    fn is_valid_json_value_start(ch: char) -> bool {
        matches!(ch, '"' | '{' | '[' | '-' | '0'..='9' | 't' | 'f' | 'n')
    }

    while i < n {
        let ch = chars[i];
        if in_string {
            if ch == '\\' {
                if i + 1 < n {
                    let next = chars[i + 1];
                    let valid_escape = matches!(next, '"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't')
                        || (next == 'u'
                            && i + 5 < n
                            && chars[i + 2..i + 6].iter().all(|c| c.is_ascii_hexdigit()));
                    if valid_escape {
                        out.push('\\');
                        out.push(next);
                        i += 2;
                        continue;
                    }
                }
                out.push_str("\\\\");
                i += 1;
                continue;
            }
            if ch == '"' {
                let closes = match next_non_ws(&chars, i + 1) {
                    None => true,
                    Some((pos, ':')) => match next_non_ws(&chars, pos + 1) {
                        Some((_, val_ch)) => is_valid_json_value_start(val_ch),
                        None => false,
                    },
                    Some((pos, ',')) => match next_non_ws(&chars, pos + 1) {
                        Some((_, after_comma)) => {
                            is_valid_json_value_start(after_comma)
                                || matches!(after_comma, '}' | ']')
                        }
                        None => false,
                    },
                    Some((pos, '}' | ']')) => match next_non_ws(&chars, pos + 1) {
                        None => true,
                        Some((_, after_close)) => matches!(after_close, ',' | '}' | ']'),
                    },
                    Some(_) => false,
                };
                if closes {
                    out.push('"');
                    in_string = false;
                } else {
                    out.push_str("\\\"");
                }
                i += 1;
                continue;
            }
            if ch == '\n' {
                out.push_str("\\n");
                i += 1;
                continue;
            }
            if ch == '\r' {
                i += 1;
                continue;
            }
            if ch == '\t' {
                out.push_str("\\t");
                i += 1;
                continue;
            }
            out.push(ch);
            i += 1;
            continue;
        }

        match ch {
            '"' => {
                out.push('"');
                in_string = true;
                comma_at = None;
            }
            ',' => {
                comma_at = Some(out.len());
                out.push(',');
            }
            '{' | '[' => {
                comma_at = None;
                out.push(ch);
            }
            '}' | ']' => {
                if let Some(at) = comma_at {
                    out.truncate(at);
                }
                comma_at = None;
                out.push(ch);
            }
            other => {
                if !other.is_whitespace() {
                    comma_at = None;
                }
                out.push(other);
            }
        }
        i += 1;
    }
    out
}

/// 从第一个 `{` 起用流式解析读取首个完整 JSON 对象，容忍尾部附带说明或重复输出的第二段 JSON。
fn first_json_object(text: &str) -> Option<Value> {
    let start = text.find('{')?;
    let mut stream = serde_json::Deserializer::from_str(&text[start..]).into_iter::<Value>();
    match stream.next() {
        Some(Ok(value @ Value::Object(_))) => Some(value),
        _ => None,
    }
}

/// 剥掉整段外层代码围栏（``` 或 ~~~，可带 json 之类的语言标记）。
fn strip_code_fence(text: &str) -> &str {
    for marker in ["```", "~~~"] {
        if let Some(rest) = text.strip_prefix(marker) {
            let body = rest.split_once('\n').map_or(rest, |(_, body)| body);
            if let Some(inner) = body.trim_end().strip_suffix(marker) {
                return inner.trim();
            }
            // 围栏没有闭合时保留原文，交给后面的外层对象截取。
            return text;
        }
    }
    text
}

/// 截取第一个 `{` 到最后一个 `}`，去掉前后解释文字。
fn outermost_object(text: &str) -> &str {
    match (text.find('{'), text.rfind('}')) {
        (Some(start), Some(end)) if end >= start => &text[start..=end],
        _ => text,
    }
}

/// 修正常见的全角结构标点、字符串内的裸换行和多余的尾逗号。
/// 字符串内部的内容原样保留，只把裸换行换成空格以便 JSON 能读。
fn repair_structural_punctuation(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    // 当前字符串的结束引号：ASCII 引号或中文右引号。
    let mut closer: Option<char> = None;
    let mut escaped = false;
    // 最近一个逗号的位置，用来删除 `,}` 和 `,]` 这类尾逗号。
    let mut comma_at: Option<usize> = None;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(close) = closer {
            if escaped {
                out.push(ch);
                escaped = false;
                continue;
            }
            if ch == '\\' {
                out.push(ch);
                escaped = true;
                continue;
            }
            if ch == close || (close == '”' && ch == '"') {
                // 字符串结束引号后面必须紧跟结构符号；否则多半是正文里的裸引号，
                // 例如标题写成「关于"从严"治党的决定」。
                let next = chars.clone().find(|next| !next.is_whitespace());
                if close == '"' {
                    match next {
                        // 下一个是引号说明漏了逗号，补上分隔再继续。
                        Some('"') => {
                            out.push('"');
                            closer = None;
                            out.push(',');
                            continue;
                        }
                        Some(next) if matches!(next, ',' | '，' | ':' | '：' | '}' | '｝' | ']' | '］') => {}
                        Some(_) => {
                            out.push_str("\\\"");
                            continue;
                        }
                        None => {}
                    }
                }
                out.push('"');
                closer = None;
                continue;
            }
            if ch == '\n' || ch == '\r' {
                out.push(' ');
                continue;
            }
            out.push(ch);
            continue;
        }
        match ch {
            '"' => {
                out.push('"');
                closer = Some('"');
                comma_at = None;
            }
            '“' | '”' => {
                out.push('"');
                closer = Some('”');
                comma_at = None;
            }
            ',' | '，' => {
                comma_at = Some(out.len());
                out.push(',');
            }
            '{' | '｛' => {
                comma_at = None;
                out.push('{');
            }
            '}' | '｝' => {
                if let Some(at) = comma_at {
                    out.truncate(at);
                }
                comma_at = None;
                out.push('}');
            }
            ']' | '］' => {
                if let Some(at) = comma_at {
                    out.truncate(at);
                }
                comma_at = None;
                out.push(']');
            }
            '[' | '［' => {
                comma_at = None;
                out.push('[');
            }
            ':' | '：' => {
                comma_at = None;
                out.push(':');
            }
            '\u{3000}' => out.push(' '),
            c if c.is_whitespace() => out.push(c),
            c => {
                comma_at = None;
                out.push(c);
            }
        }
    }
    out
}

/// S7 冒烟：只用隔离根与合成材料，验证建卡后能被现有预算检索命中。
pub fn smoke_search(root: &Path, keyword: &str) -> Result<usize, String> {
    let response = vault_search::search_vault(
        root,
        &SearchQuery {
            keyword: keyword.to_string(),
            tags: Vec::new(),
            properties: Vec::new(),
            wiki_type: String::new(),
        },
    )?;
    Ok(response.hits.len())
}

// ---------------------------------------------------------------------------
// Plan 2：Knowledge Extraction 原子知识提取（提示词组装在 engine，宿主负责
// 切批、校验、暂存与幂等。本阶段不接模型调用与落库链路）。
// ---------------------------------------------------------------------------

fn atom_batch_stamp(value: &str) -> String {
    let cleaned: String = value
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(24)
        .collect();
    if cleaned.is_empty() {
        "nodate".to_string()
    } else {
        cleaned
    }
}

fn check_atom_batch_id(batch_id: &str) -> Result<String, String> {
    let cleaned = batch_id.trim();
    if cleaned.is_empty() {
        return Err("batch_id 不能为空".to_string());
    }
    if cleaned.chars().count() > 64 {
        return Err("batch_id 超过 64 字符".to_string());
    }
    if !cleaned
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(format!("batch_id 只能包含字母、数字、-、_、.：{cleaned}"));
    }
    if cleaned.starts_with('.') {
        return Err("batch_id 不能以 . 开头".to_string());
    }
    Ok(cleaned.to_string())
}

fn atom_material_fingerprint(files: &[AtomBatchFile]) -> String {
    let mut canonical = String::new();
    for file in files {
        canonical.push_str(&file.relative_path);
        canonical.push('\n');
        canonical.push_str(&file.content);
        canonical.push_str("\n---\n");
    }
    vault_write::content_sha256(&canonical)
}

/// 把单份材料按行边界切成不超过上限的片段。单行超限时按字符硬切，保证
/// 任何片段都不超过 `max`；切分只用于分批，不改变原文顺序。
fn atom_text_chunks(text: &str, max: usize) -> Vec<String> {
    if max == 0 || text.chars().count() <= max {
        return vec![text.to_string()];
    }
    let mut chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut count = 0usize;
    for piece in text.split_inclusive('\n') {
        let piece_chars = piece.chars().count();
        if piece_chars > max {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
                count = 0;
            }
            for ch in piece.chars() {
                if count == max {
                    chunks.push(std::mem::take(&mut current));
                    count = 0;
                }
                current.push(ch);
                count += 1;
            }
            continue;
        }
        if count + piece_chars > max {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
                count = 0;
            }
        }
        current.push_str(piece);
        count += piece_chars;
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// 把 prepare 选出的材料按字数切批。批间独立，批内文件内容完整保留。
/// `batch_stamp` 用于生成稳定 batch_id（同一 stamp + 同一输入得到同一批号）。
pub fn split_atom_batches(files: &[(String, String)], batch_stamp: &str) -> Vec<AtomBatch> {
    let stamp = atom_batch_stamp(batch_stamp);
    let mut batches: Vec<AtomBatch> = Vec::new();
    let mut batch_files: Vec<AtomBatchFile> = Vec::new();
    let mut batch_chars = 0usize;
    for (relative_path, content) in files {
        for chunk in atom_text_chunks(content, ATOM_BATCH_MAX_CHARS) {
            let chars = chunk.chars().count();
            if !batch_files.is_empty() && batch_chars + chars > ATOM_BATCH_MAX_CHARS {
                let files_out = std::mem::take(&mut batch_files);
                let content_sha256 = atom_material_fingerprint(&files_out);
                batches.push(AtomBatch {
                    batch_id: format!("b-{}-{:02}", stamp, batches.len() + 1),
                    content_sha256,
                    chars: batch_chars,
                    files: files_out,
                    source_ids: Vec::new(),
                });
                batch_chars = 0;
            }
            batch_files.push(AtomBatchFile {
                relative_path: relative_path.clone(),
                content: chunk,
                chars,
            });
            batch_chars += chars;
        }
    }
    if !batch_files.is_empty() {
        let content_sha256 = atom_material_fingerprint(&batch_files);
        batches.push(AtomBatch {
            batch_id: format!("b-{}-{:02}", stamp, batches.len() + 1),
            content_sha256,
            chars: batch_chars,
            files: batch_files,
            source_ids: Vec::new(),
        });
    }
    batches
}

/// 复用现有 `select_ingest_notes` 选材，按 `ATOM_BATCH_MAX_CHARS` 切批，并把
/// 选材与 Source 注册表的 source_id 绑定。只读扫描与 registry，不调模型、
/// 不写暂存；模型编排由宿主后续提交任务承担。
pub fn prepare_atom_plan(root: &Path, batch_stamp: &str) -> Result<AtomPreparePlan, String> {
    let scan = knowledge_vault::scan_vault(root, None)?;
    let selection = select_ingest_notes(root, &scan, &BTreeSet::new())?;
    let selected = selection.selected;
    let skipped_processed = selection.skipped_processed;
    if selected.is_empty() {
        return Err(if skipped_processed > 0 {
            format!("没有新的可提取材料；已处理跳过 {skipped_processed} 份。")
        } else {
            "inbox/ 与 raw/ 没有可提取的 Markdown/文本材料。".to_string()
        });
    }
    let mut files: Vec<(String, String)> = Vec::new();
    for file in &selected {
        let note = knowledge_vault::read_vault_note(root, &file.relative_path)?;
        files.push((file.relative_path.clone(), note.content));
    }
    let index_path = root.join(INDEX_REL);
    if !index_path.is_file() {
        init_vault(root)?;
    }
    let index = fs::read_to_string(&index_path)
        .map_err(|e| format!("读取索引失败（{}）：{}", index_path.display(), e))?;
    let records = knowledge_governance::list_source_records(root)?;
    let mut bindings: Vec<AtomSourceBinding> = Vec::new();
    let mut unbound_files: Vec<String> = Vec::new();
    for (relative_path, _) in &files {
        match records
            .iter()
            .rev()
            .find(|record| record.path == *relative_path && !record.source_id.is_empty())
        {
            Some(record) => bindings.push(AtomSourceBinding {
                relative_path: relative_path.clone(),
                source_id: record.source_id.clone(),
            }),
            None => unbound_files.push(relative_path.clone()),
        }
    }
    let mut source_ids: Vec<String> = bindings
        .iter()
        .map(|binding| binding.source_id.clone())
        .collect();
    source_ids.sort();
    source_ids.dedup();
    let mut batches = split_atom_batches(&files, batch_stamp);
    for batch in &mut batches {
        let mut ids: Vec<String> = batch
            .files
            .iter()
            .filter_map(|file| {
                bindings
                    .iter()
                    .find(|binding| binding.relative_path == file.relative_path)
                    .map(|binding| binding.source_id.clone())
            })
            .collect();
        ids.sort();
        ids.dedup();
        batch.source_ids = ids;
    }
    Ok(AtomPreparePlan {
        ok: !batches.is_empty(),
        batches,
        source_ids,
        bindings,
        unbound_files,
        skipped_processed,
        index,
        index_path: index_path.display().to_string(),
    })
}

/// 校验一批 AtomRecord。与 engine `validate_atoms` 同规则：
/// type/evidence 白名单、locator 必填、source_id 必须在给定清单内、
/// evidence=inferred 的 content 必须带「AI推断」。
pub fn validate_atoms(atoms: &[AtomRecord], allowed_source_ids: &[String]) -> AtomValidation {
    let mut report = AtomValidation::default();
    let allowed: Vec<&str> = allowed_source_ids
        .iter()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .collect();
    if atoms.is_empty() {
        report.errors.push("atoms 为空，本批没有可提取的知识".to_string());
    }
    if allowed.is_empty() {
        report
            .errors
            .push("source_id 白名单为空，本批无法提取原子知识".to_string());
    }
    let mut seen_ids: Vec<String> = Vec::new();
    for (index, atom) in atoms.iter().enumerate() {
        let fallback = format!("atoms[{index}]");
        let id = atom.id.trim();
        if id.is_empty() {
            report.rejected.push(AtomRejection {
                id: fallback,
                reason: "id 不能为空".to_string(),
            });
            continue;
        }
        if seen_ids.iter().any(|seen| seen == id) {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: "id 重复".to_string(),
            });
            continue;
        }
        let kind = atom.kind.trim();
        if !ATOM_TYPES.contains(&kind) {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: format!("type 不在白名单：{kind}"),
            });
            continue;
        }
        let evidence = atom.evidence.trim();
        if !ATOM_EVIDENCE.contains(&evidence) {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: format!("evidence 不在白名单：{evidence}"),
            });
            continue;
        }
        if atom.title.trim().is_empty() {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: "title 不能为空".to_string(),
            });
            continue;
        }
        if atom.content.trim().is_empty() {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: "content 不能为空".to_string(),
            });
            continue;
        }
        if atom.locator.trim().is_empty() {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: "locator 必填".to_string(),
            });
            continue;
        }
        let source_id = atom.source_id.trim();
        if !allowed.iter().any(|value| value == &source_id) {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: format!("source_id 不在本批 registry 清单：{source_id}"),
            });
            continue;
        }
        if evidence == "inferred" && !atom.content.contains(ATOM_INFERRED_MARK) {
            report.rejected.push(AtomRejection {
                id: id.to_string(),
                reason: "evidence=inferred 的 content 必须带「AI推断」标注".to_string(),
            });
            continue;
        }
        seen_ids.push(id.to_string());
        report.atoms.push(atom.clone());
    }
    report.ok = !report.atoms.is_empty() && report.rejected.is_empty() && report.errors.is_empty();
    report
}

/// 解析模型输出 {"atoms":[...]} 并校验。schema 字段出现时必须等于
/// `omnidesk.atom.v1`，避免把旧产卡 JSON 当成 atom 接收。
pub fn validate_atom_payload(result: &Value, allowed_source_ids: &[String]) -> AtomValidation {
    if let Some(schema) = result.get("schema").and_then(Value::as_str) {
        if schema.trim() != ATOM_SCHEMA {
            return AtomValidation {
                errors: vec![format!("schema 不是 {ATOM_SCHEMA}：{schema}")],
                ..Default::default()
            };
        }
    }
    let Some(items) = result.get("atoms").and_then(Value::as_array) else {
        return AtomValidation {
            errors: vec!["模型输出缺少 atoms 数组".to_string()],
            ..Default::default()
        };
    };
    let atoms: Vec<AtomRecord> = match serde_json::from_value(Value::Array(items.clone())) {
        Ok(value) => value,
        Err(e) => {
            return AtomValidation {
                errors: vec![format!("atoms 结构不符合 atom schema：{e}")],
                ..Default::default()
            };
        }
    };
    validate_atoms(&atoms, allowed_source_ids)
}

fn ensure_atom_staging_dir(root: &Path) -> Result<std::path::PathBuf, String> {
    let root = knowledge_vault::assert_vault_root_allowed(root, None)?;
    let mut current = root;
    for name in ["staging", "kb-extract"] {
        let dir = current.join(name);
        match fs::symlink_metadata(&dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("原子知识暂存目录不能是符号链接：{}", dir.display()));
                }
                if !meta.is_dir() {
                    return Err(format!("原子知识暂存路径不是目录：{}", dir.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&dir)
                    .map_err(|e| format!("创建原子知识暂存目录失败（{}）：{}", dir.display(), e))?;
                let meta = fs::symlink_metadata(&dir).map_err(|e| {
                    format!("无法确认原子知识暂存目录（{}）：{}", dir.display(), e)
                })?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(format!("原子知识暂存路径不是普通目录：{}", dir.display()));
                }
            }
            Err(e) => {
                return Err(format!(
                    "无法确认原子知识暂存目录（{}）：{}",
                    dir.display(),
                    e
                ))
            }
        }
        current = dir;
    }
    Ok(current)
}

/// 暂存一批校验通过的 atom。同一 batch_id + 同一材料指纹直接返回 skipped，
/// 不重复写盘；材料内容变化时按新指纹覆盖旧暂存。校验不通过时整批拒写。
pub fn stage_atom_batch(
    root: &Path,
    batch_id: &str,
    content_sha256: &str,
    created_at: &str,
    result: &Value,
    allowed_source_ids: &[String],
) -> AtomStageOutcome {
    let mut outcome = AtomStageOutcome {
        batch_id: batch_id.trim().to_string(),
        content_sha256: content_sha256.trim().to_ascii_lowercase(),
        ..Default::default()
    };
    let batch_id = match check_atom_batch_id(batch_id) {
        Ok(value) => value,
        Err(e) => {
            outcome.errors.push(e);
            return outcome;
        }
    };
    outcome.batch_id = batch_id.clone();
    let sha = outcome.content_sha256.clone();
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        outcome
            .errors
            .push("content_sha256 必须是 64 位十六进制内容指纹".to_string());
        return outcome;
    }
    let validation = validate_atom_payload(result, allowed_source_ids);
    if !validation.ok {
        for rejection in &validation.rejected {
            outcome
                .errors
                .push(format!("{}：{}", rejection.id, rejection.reason));
        }
        outcome.errors.extend(validation.errors);
        if outcome.errors.is_empty() {
            outcome.errors.push("atom 校验未通过".to_string());
        }
        return outcome;
    }
    let relative = format!("{ATOM_STAGING_DIR}/{batch_id}.json");
    outcome.path = relative.clone();
    if let Err(e) = ensure_atom_staging_dir(root) {
        outcome.errors.push(e);
        return outcome;
    }
    let document = AtomStagingBatch {
        schema: ATOM_SCHEMA.to_string(),
        batch_id: batch_id.clone(),
        content_sha256: sha.clone(),
        created_at: created_at.trim().to_string(),
        atoms: validation.atoms.clone(),
    };
    let mut serialized = match serde_json::to_string_pretty(&document) {
        Ok(value) => value,
        Err(e) => {
            outcome.errors.push(format!("序列化 atom 暂存失败：{e}"));
            return outcome;
        }
    };
    serialized.push('\n');
    let target = root.join(&relative);
    if target.exists() {
        let existing = match read_atom_staging(root, &batch_id) {
            Ok(value) => value,
            Err(e) => {
                outcome.errors.push(format!("读取已有暂存失败：{e}"));
                return outcome;
            }
        };
        if existing.content_sha256 == sha {
            outcome.ok = true;
            outcome.skipped = true;
            outcome.atoms = existing.atoms.len();
            return outcome;
        }
        let current = match fs::read_to_string(&target) {
            Ok(value) => value,
            Err(e) => {
                outcome
                    .errors
                    .push(format!("读取已有暂存正文失败：{e}"));
                return outcome;
            }
        };
        let expected = vault_write::content_sha256(&current);
        if let Err(e) = vault_write::save_data_file(root, &relative, &serialized, &expected) {
            outcome.errors.push(format!("更新 atom 暂存失败：{e}"));
            return outcome;
        }
    } else if let Err(e) = vault_write::create_data_file(root, &relative, &serialized) {
        // 并发写入同一批时，后到者可能看到「已存在」。若内容指纹一致，按
        // 幂等成功返回，不把正常的重复执行报成失败。
        if target.exists() {
            if let Ok(existing) = read_atom_staging(root, &batch_id) {
                if existing.content_sha256 == sha {
                    outcome.ok = true;
                    outcome.skipped = true;
                    outcome.atoms = existing.atoms.len();
                    return outcome;
                }
            }
        }
        outcome.errors.push(format!("写入 atom 暂存失败：{e}"));
        return outcome;
    }
    outcome.ok = true;
    outcome.atoms = document.atoms.len();
    outcome
}

/// 读取一批 atom 暂存。文件不存在或结构不符时返回可读错误，不静默补全。
pub fn read_atom_staging(root: &Path, batch_id: &str) -> Result<AtomStagingBatch, String> {
    let batch_id = check_atom_batch_id(batch_id)?;
    let relative = format!("{ATOM_STAGING_DIR}/{batch_id}.json");
    let target = knowledge_vault::resolve_vault_file(root, &relative)?;
    let text = fs::read_to_string(&target)
        .map_err(|e| format!("读取 atom 暂存失败（{}）：{}", target.display(), e))?;
    let document: AtomStagingBatch = serde_json::from_str(&text)
        .map_err(|e| format!("atom 暂存不是约定的 JSON（{}）：{}", target.display(), e))?;
    if document.schema.trim() != ATOM_SCHEMA {
        return Err(format!(
            "atom 暂存 schema 不是 {ATOM_SCHEMA}：{}",
            document.schema
        ));
    }
    if document.batch_id.trim() != batch_id {
        return Err(format!(
            "atom 暂存 batch_id 与文件名不一致：{} / {}",
            document.batch_id, batch_id
        ));
    }
    if document.atoms.is_empty() {
        return Err("atom 暂存没有 atoms".to_string());
    }
    Ok(document)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn root(tag: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "omnidesk-ingest-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        base
    }

    fn seed_source(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn raw(name: &str, bytes: &[u8]) -> RawFileInput {
        RawFileInput {
            name: name.to_string(),
            bytes: bytes.to_vec(),
        }
    }

    fn atom() -> AtomRecord {
        AtomRecord {
            id: "atom-b-20261201-01-01".to_string(),
            kind: "fact".to_string(),
            title: "合成专项检查频次".to_string(),
            content: "一类单位每季度不少于一次。".to_string(),
            source_id: "src-aaaaaaaaaaaa".to_string(),
            locator: "第三章 第12条".to_string(),
            topics: vec!["专项检查".to_string()],
            entities: Vec::new(),
            evidence: "source".to_string(),
            created_at: "2026-12-01T10:00:00+08:00".to_string(),
        }
    }

    #[test]
    fn atom_validation_enforces_whitelist_locator_source_and_inferred_mark() {
        let sources = vec!["src-aaaaaaaaaaaa".to_string()];
        let valid = validate_atoms(&[atom()], &sources);
        assert!(valid.ok, "{:?}", valid.rejected);
        assert_eq!(valid.atoms.len(), 1);

        let mut bad_type = atom();
        bad_type.kind = "policy".to_string();
        let mut bad_evidence = atom();
        bad_evidence.evidence = "fact".to_string();
        let mut missing_locator = atom();
        missing_locator.locator = " ".to_string();
        let mut bad_source = atom();
        bad_source.source_id = "src-bbbbbbbbbbbb".to_string();
        let mut unmarked_inferred = atom();
        unmarked_inferred.evidence = "inferred".to_string();

        let result = validate_atoms(
            &[
                bad_type,
                bad_evidence,
                missing_locator,
                bad_source,
                unmarked_inferred,
            ],
            &sources,
        );
        assert!(!result.ok);
        assert_eq!(result.rejected.len(), 5);
        assert!(result
            .rejected
            .iter()
            .any(|item| item.reason.contains("type 不在白名单")));
        assert!(result
            .rejected
            .iter()
            .any(|item| item.reason.contains("evidence 不在白名单")));
        assert!(result
            .rejected
            .iter()
            .any(|item| item.reason.contains("locator 必填")));
        assert!(result
            .rejected
            .iter()
            .any(|item| item.reason.contains("source_id 不在本批 registry")));
        assert!(result
            .rejected
            .iter()
            .any(|item| item.reason.contains("AI推断")));

        let mut marked = atom();
        marked.evidence = "inferred".to_string();
        marked.content = "AI推断：按材料口径可能每季度一次，需核实。".to_string();
        assert!(validate_atoms(&[marked], &sources).ok);

        let payload = serde_json::json!({
            "schema": "omnidesk.atom.v1",
            "atoms": [serde_json::to_value(atom()).unwrap()]
        });
        assert!(validate_atom_payload(&payload, &sources).ok);
        let old_card_payload = serde_json::json!({"cards": []});
        assert!(!validate_atom_payload(&old_card_payload, &sources).ok);
    }

    #[test]
    fn atom_batches_split_at_char_limit_and_keep_content() {
        let long_line = "甲".repeat(ATOM_BATCH_MAX_CHARS + 1);
        let single = vec![("raw/长文.md".to_string(), long_line.clone())];
        let batches = split_atom_batches(&single, "20261201");
        assert_eq!(batches.len(), 2);
        assert!(batches.iter().all(|batch| batch.chars <= ATOM_BATCH_MAX_CHARS));
        let joined: String = batches
            .iter()
            .flat_map(|batch| batch.files.iter().map(|file| file.content.clone()))
            .collect();
        assert_eq!(joined, long_line);
        assert_eq!(batches[0].batch_id, "b-20261201-01");
        assert_eq!(batches[1].batch_id, "b-20261201-02");

        let a = "乙".repeat(6000);
        let b = "丙".repeat(6001);
        let packed = vec![
            ("raw/甲.md".to_string(), a),
            ("raw/乙.md".to_string(), b),
        ];
        let batches = split_atom_batches(&packed, "20261201");
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].chars, 6000);
        assert_eq!(batches[1].chars, 6001);
        assert_eq!(batches[0].files[0].relative_path, "raw/甲.md");
        assert_eq!(batches[1].files[0].relative_path, "raw/乙.md");

        let newline_heavy = format!("{}\n{}", "丁".repeat(10_000), "戊".repeat(10_000));
        let batches = split_atom_batches(
            &[("raw/分节.md".to_string(), newline_heavy.clone())],
            "20261201",
        );
        assert!(batches.iter().all(|batch| batch.chars <= ATOM_BATCH_MAX_CHARS));
        let joined: String = batches
            .iter()
            .flat_map(|batch| batch.files.iter().map(|file| file.content.clone()))
            .collect();
        assert_eq!(joined, newline_heavy);
    }

    #[test]
    fn atom_staging_write_read_and_idempotent_skip() {
        let root = root("atom-staging");
        init_vault(&root).unwrap();
        let sources = vec!["src-aaaaaaaaaaaa".to_string()];
        let sha = vault_write::content_sha256("合成材料指纹");
        let payload = serde_json::json!({
            "schema": "omnidesk.atom.v1",
            "batch_id": "b-20261201-01",
            "atoms": [serde_json::to_value(atom()).unwrap()]
        });
        let first = stage_atom_batch(
            &root,
            "b-20261201-01",
            &sha,
            "2026-12-01T10:00:00+08:00",
            &payload,
            &sources,
        );
        assert!(first.ok, "{:?}", first.errors);
        assert!(!first.skipped);
        assert_eq!(first.atoms, 1);
        assert_eq!(first.path, "staging/kb-extract/b-20261201-01.json");
        assert!(root.join(&first.path).is_file());

        let read_back = read_atom_staging(&root, "b-20261201-01").unwrap();
        assert_eq!(read_back.schema, ATOM_SCHEMA);
        assert_eq!(read_back.batch_id, "b-20261201-01");
        assert_eq!(read_back.content_sha256, sha);
        assert_eq!(read_back.atoms.len(), 1);

        let mut changed = atom();
        changed.title = "重复执行不应改写".to_string();
        let second_payload = serde_json::json!({
            "schema": "omnidesk.atom.v1",
            "atoms": [serde_json::to_value(changed).unwrap()]
        });
        let second = stage_atom_batch(
            &root,
            "b-20261201-01",
            &sha,
            "2026-12-01T10:05:00+08:00",
            &second_payload,
            &sources,
        );
        assert!(second.ok, "{:?}", second.errors);
        assert!(second.skipped);
        let unchanged = read_atom_staging(&root, "b-20261201-01").unwrap();
        assert_eq!(unchanged.atoms[0].title, "合成专项检查频次");

        let new_sha = vault_write::content_sha256("合成材料指纹 v2");
        let third = stage_atom_batch(
            &root,
            "b-20261201-01",
            &new_sha,
            "2026-12-01T10:10:00+08:00",
            &second_payload,
            &sources,
        );
        assert!(third.ok, "{:?}", third.errors);
        assert!(!third.skipped);
        let rewritten = read_atom_staging(&root, "b-20261201-01").unwrap();
        assert_eq!(rewritten.content_sha256, new_sha);
        assert_eq!(rewritten.atoms[0].title, "重复执行不应改写");

        let invalid = serde_json::json!({"schema": "omnidesk.atom.v1", "atoms": []});
        let rejected = stage_atom_batch(
            &root,
            "b-20261201-02",
            &sha,
            "2026-12-01T10:20:00+08:00",
            &invalid,
            &sources,
        );
        assert!(!rejected.ok);
        assert!(!root.join("staging/kb-extract/b-20261201-02.json").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn atom_prepare_plan_reuses_selection_binds_sources_and_splits() {
        let root = root("atom-plan");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/未登记.md", "合成收件箱材料。");
        let big = "甲".repeat(ATOM_BATCH_MAX_CHARS + 1000);
        let report = admit_raw_files(
            &root,
            &[
                raw("大文件.md", big.as_bytes()),
                raw("小文件.md", b"\xe5\xb0\x8f"),
            ],
            480,
        );
        assert!(report.ok, "{:?}", report.rejected);
        let plan = prepare_atom_plan(&root, "20261201").unwrap();
        assert!(plan.ok);
        assert!(plan.batches.len() >= 2);
        assert!(plan
            .batches
            .iter()
            .all(|batch| batch.chars <= ATOM_BATCH_MAX_CHARS));
        assert_eq!(plan.source_ids.len(), 2);
        assert_eq!(plan.bindings.len(), 2);
        let big_id = report
            .admitted
            .iter()
            .find(|item| item.original_name == "大文件.md")
            .map(|item| item.source_id.clone())
            .unwrap();
        assert!(plan
            .batches
            .iter()
            .any(|batch| batch.source_ids.contains(&big_id)
                && batch
                    .files
                    .iter()
                    .any(|file| file.relative_path == "raw/大文件.md")));
        assert!(plan
            .unbound_files
            .iter()
            .any(|path| path == "inbox/未登记.md"));
        let big_chunks: String = plan
            .batches
            .iter()
            .flat_map(|batch| batch.files.iter())
            .filter(|file| file.relative_path == "raw/大文件.md")
            .map(|file| file.content.clone())
            .collect();
        assert_eq!(big_chunks, big);
        assert_eq!(plan.skipped_processed, 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn atom_extract_e2e_staging() {
        let root = root("atom-e2e");
        init_vault(&root).unwrap();
        let env_input = std::env::var("OMNIDESK_ATOM_E2E_INPUT").ok();
        let (files, sources, model_output, created_at) = if let Some(path) = env_input {
            let text = fs::read_to_string(&path).expect("读取 atom e2e 输入失败");
            let input: Value = serde_json::from_str(&text).expect("atom e2e 输入不是 JSON");
            let mut files: Vec<(String, String)> = Vec::new();
            for item in input["files"].as_array().cloned().unwrap_or_default() {
                files.push((
                    item["relative_path"].as_str().unwrap_or("").to_string(),
                    item["content"].as_str().unwrap_or("").to_string(),
                ));
            }
            let sources: Vec<String> = input["source_ids"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect();
            (
                files,
                sources,
                input["model_output"].clone(),
                input["created_at"].as_str().unwrap_or("").to_string(),
            )
        } else {
            (
                vec![
                    (
                        "raw/合成制度.md".to_string(),
                        "第一章 总则\n合成单位每季度开展一次专项检查。\n".repeat(200),
                    ),
                    (
                        "raw/合成纪要.md".to_string(),
                        "合成纪要：检查组认为台账化管理有效，但复核环节仍需加强。\n".to_string(),
                    ),
                ],
                vec!["src-aaaaaaaaaaaa".to_string()],
                serde_json::json!({
                    "schema": "omnidesk.atom.v1",
                    "atoms": [serde_json::to_value(atom()).unwrap()]
                }),
                "2026-12-01T10:00:00+08:00".to_string(),
            )
        };
        let batches = split_atom_batches(&files, "20261201");
        assert!(!batches.is_empty());
        let batch = &batches[0];
        let staged = stage_atom_batch(
            &root,
            &batch.batch_id,
            &batch.content_sha256,
            &created_at,
            &model_output,
            &sources,
        );
        assert!(staged.ok, "{:?}", staged.errors);
        assert!(!staged.skipped);
        let reread = read_atom_staging(&root, &batch.batch_id).unwrap();
        assert!(reread
            .atoms
            .iter()
            .all(|item| ATOM_TYPES.contains(&item.kind.as_str())));
        let staging_text_before =
            fs::read_to_string(root.join(&staged.path)).expect("读取 atom 暂存失败");
        let staging_sha_before = vault_write::content_sha256(&staging_text_before);
        let repeated = stage_atom_batch(
            &root,
            &batch.batch_id,
            &batch.content_sha256,
            &created_at,
            &model_output,
            &sources,
        );
        assert!(repeated.ok, "{:?}", repeated.errors);
        assert!(repeated.skipped);
        let staging_text_after =
            fs::read_to_string(root.join(&staged.path)).expect("读取 atom 暂存失败");
        let staging_sha_after = vault_write::content_sha256(&staging_text_after);
        assert_eq!(staging_sha_before, staging_sha_after);
        if let Ok(out) = std::env::var("OMNIDESK_ATOM_E2E_OUT") {
            let summary = serde_json::json!({
                "root": root.display().to_string(),
                "staging_path": staged.path,
                "batch_id": batch.batch_id,
                "content_sha256": batch.content_sha256,
                "batches": batches.len(),
                "batch_chars": batch.chars,
                "atoms": reread.atoms.len(),
                "atom_ids": reread.atoms.iter().map(|item| item.id.clone()).collect::<Vec<_>>(),
                "repeated_skipped": repeated.skipped,
                "schema": reread.schema,
                "staging_sha_before": staging_sha_before,
                "staging_sha_after": staging_sha_after,
            });
            fs::write(&out, serde_json::to_string_pretty(&summary).unwrap()).unwrap();
        }
        // 有外部输出请求时保留合成根，便于验证脚本重读暂存文件；
        // 普通单测运行则立即清理。
        if std::env::var("OMNIDESK_ATOM_E2E_OUT").is_err() {
            let _ = fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn inbox_scan_text_is_joined_from_same_batch() {
        let files = vec![
            ("inbox/a.md".to_string(), "合成甲".to_string()),
            ("inbox/b.md".to_string(), "合成乙".to_string()),
        ];
        assert_eq!(join_inbox_text(&files), "合成甲\n\n合成乙");
    }

    #[test]
    fn ingest_batch_includes_inbox_then_raw_text_and_caps_five() {
        let root = root("batch-select");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/a.md", "a");
        seed_source(&root, "inbox/b.md", "b");
        seed_source(&root, "raw/c.md", "c");
        seed_source(&root, "raw/d.txt", "d");
        seed_source(&root, "raw/e.md", "e");
        seed_source(&root, "raw/f.md", "f");
        seed_source(&root, "raw/g.pdf", "g");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let selection = select_ingest_notes(&root, &scan, &BTreeSet::new()).unwrap();
        let selected = selection.selected;
        assert_eq!(selection.skipped_processed, 0);
        assert_eq!(selected.len(), 5);
        assert_eq!(selected[0].relative_path, "inbox/a.md");
        assert_eq!(selected[1].relative_path, "inbox/b.md");
        assert!(selected.iter().any(|file| file.relative_path.starts_with("raw/")));
        assert!(selected.iter().all(|file| !file.relative_path.ends_with(".pdf")));
        assert_eq!(selection.queued.len(), 1);
        assert_eq!(selection.queued[0].relative_path, "raw/f.md");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ingest_batch_skips_approved_raw_until_hash_changes() {
        let root = root("processed-raw");
        init_vault(&root).unwrap();
        let report = admit_raw_files(&root, &[raw("processed.md", b"v1")], 480);
        assert!(report.ok, "{:?}", report.rejected);
        let hash: String = crate::sha256::sha256_hex(b"v1").chars().take(12).collect();
        let approve = GovernanceEntry {
            action: "approve_raw".to_string(),
            subject: "raw/processed.md".to_string(),
            sha256: hash,
            note: "synthetic".to_string(),
        };
        knowledge_governance::append_record_at(
            &root,
            knowledge_governance::KIND_REVIEW_DECISIONS,
            &approve,
            &RulePolicy::clean(),
            crate::task_shell::now_secs() as i64 + 1,
            480,
        )
        .unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let selection = select_ingest_notes(&root, &scan, &BTreeSet::new()).unwrap();
        assert_eq!(selection.skipped_processed, 1);
        assert!(selection.selected.is_empty());

        fs::write(root.join("raw/processed.md"), b"v2").unwrap();
        seed_source(&root, "raw/no-record.md", "fresh");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let selection = select_ingest_notes(&root, &scan, &BTreeSet::new()).unwrap();
        let selected = selection.selected;
        assert_eq!(selection.skipped_processed, 0);
        assert!(selected.iter().any(|file| file.relative_path == "raw/processed.md"));
        assert!(selected.iter().any(|file| file.relative_path == "raw/no-record.md"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ingest_batch_recognizes_approved_card_sources() {
        let root = root("processed-card-source");
        init_vault(&root).unwrap();
        let report = admit_raw_files(&root, &[raw("legacy.md", b"legacy")], 480);
        assert!(report.ok, "{:?}", report.rejected);
        seed_source(
            &root,
            "知识库/概念/旧审核卡.md",
            "---\ntags: [synthetic]\nsources: [raw/legacy.md]\n---\nSynthetic.",
        );
        let approve = GovernanceEntry {
            action: "approve_card".to_string(),
            subject: "知识库/概念/旧审核卡.md".to_string(),
            sha256: crate::sha256::sha256_hex(b"legacy")[..12].to_string(),
            note: "synthetic".to_string(),
        };
        knowledge_governance::append_record_at(
            &root,
            knowledge_governance::KIND_REVIEW_DECISIONS,
            &approve,
            &RulePolicy::clean(),
            crate::task_shell::now_secs() as i64 + 1,
            480,
        )
        .unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let selection = select_ingest_notes(&root, &scan, &BTreeSet::new()).unwrap();
        assert_eq!(selection.skipped_processed, 1);
        assert!(selection.selected.is_empty());
        fs::write(root.join("raw/legacy.md"), b"legacy-v2").unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let selection = select_ingest_notes(&root, &scan, &BTreeSet::new()).unwrap();
        let selected = selection.selected;
        assert_eq!(selection.skipped_processed, 0);
        assert!(selected.iter().any(|file| file.relative_path == "raw/legacy.md"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ingest_batch_prioritizes_newest_and_excludes_pending_review() {
        use std::time::{Duration, SystemTime};
        let root = root("batch-newest-pending");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/old.md", "old");
        seed_source(&root, "raw/new.md", "new");
        let now = SystemTime::now();
        fs::File::options()
            .write(true)
            .open(root.join("inbox/old.md"))
            .unwrap()
            .set_modified(now - Duration::from_secs(3600))
            .unwrap();
        fs::File::options()
            .write(true)
            .open(root.join("raw/new.md"))
            .unwrap()
            .set_modified(now)
            .unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let selection = select_ingest_notes(&root, &scan, &BTreeSet::new()).unwrap();
        assert_eq!(selection.selected.len(), 2);
        assert_eq!(selection.selected[0].relative_path, "raw/new.md");
        assert_eq!(selection.selected[1].relative_path, "inbox/old.md");

        let pending: BTreeSet<String> = ["inbox/old.md".to_string()].into_iter().collect();
        let selection = select_ingest_notes(&root, &scan, &pending).unwrap();
        assert_eq!(selection.selected.len(), 1);
        assert_eq!(selection.selected[0].relative_path, "raw/new.md");
        assert_eq!(selection.pending_review.len(), 1);
        assert_eq!(selection.pending_review[0].relative_path, "inbox/old.md");
        let _ = fs::remove_dir_all(&root);
    }

    fn card_payload(index_line: &str) -> Value {
        serde_json::json!({
            "cards": [{
                "relative_path": "知识库/概念/专项检查频次.md",
                "title": "专项检查频次",
                "content": "---\ntags: [监督, 专项检查]\nsources: [inbox/合成制度.md]\ndate: 2026-11-05\n---\n一类单位每季度不少于一次。",
                "sources": ["inbox/合成制度.md"]
            }],
            "index_lines": [index_line],
            "archive_moves": []
        })
    }

    #[test]
    fn init_creates_skeleton_and_is_idempotent() {
        let root = root("init");
        let first = init_vault(&root).unwrap();
        assert!(root.join(CONCEPT_DIR).is_dir());
        assert!(root.join(METHOD_DIR).is_dir());
        assert!(root.join(CASE_DIR).is_dir());
        assert!(root.join(SUMMARY_DIR).is_dir());
        assert!(root.join(TOPIC_DIR).is_dir());
        assert!(root.join(ORIGINAL_DIR).is_dir());
        assert!(root.join(INBOX_DIR).is_dir());
        assert!(root.join(RAW_DIR).is_dir());
        assert!(root.join(INDEX_REL).is_file());
        assert_eq!(first.created_dirs.len(), 9);
        let template = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        assert!(template.contains("## 案例"), "{template}");
        assert!(template.contains("## 总结"), "{template}");
        assert!(template.contains("## 主题"), "{template}");
        assert!(template.contains("## 原始资料"), "{template}");
        let before = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let second = init_vault(&root).unwrap();
        assert!(second.created_dirs.is_empty());
        assert!(!second.index_created);
        assert_eq!(fs::read_to_string(root.join(INDEX_REL)).unwrap(), before);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_accepts_legal_card_and_sources() {
        let root = root("valid");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let line = "- [专项检查频次](概念/专项检查频次.md) | 标签：监督, 专项检查 | 每季度一次";
        let report = validate_payload(&card_payload(line), &index, &scan);
        assert!(report.ok, "{:?}", report.rejected_cards);
        assert_eq!(report.cards.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_path_outside_card_dirs() {
        let root = root("badpath");
        init_vault(&root).unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        payload["cards"][0]["relative_path"] = serde_json::json!("笔记/专项检查频次.md");
        let report = validate_payload(&payload, &index, &scan);
        assert!(!report.rejected_cards.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_duplicate_title_in_index() {
        let root = root("duptitle");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = "# 知识库索引\n\n## 概念\n- [专项检查频次](概念/旧卡.md) | 标签：监督 | 旧卡\n";
        let report = validate_payload(&card_payload("- [专项检查频次](概念/专项检查频次.md) | x"), index, &scan);
        assert_eq!(report.rejected_cards.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_duplicate_title_within_batch() {
        let root = root("dupbatch");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        let mut second = payload["cards"][0].clone();
        second["relative_path"] = serde_json::json!("知识库/方法/专项检查频次.md");
        payload["cards"].as_array_mut().unwrap().push(second);
        let report = validate_payload(&payload, &index, &scan);
        assert_eq!(report.cards.len(), 1);
        assert_eq!(report.rejected_cards.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_duplicate_body_against_existing_card() {
        let root = root("dupbody");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let body = "---\ntags: [监督]\nsources: [inbox/合成制度.md]\ndate: 2026-11-05\n---\n同一段正文。";
        fs::write(root.join("知识库/概念/旧卡.md"), body).unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let payload = serde_json::json!({
            "cards": [{"relative_path": "知识库/概念/新卡.md", "title": "新卡", "content": body, "sources": ["inbox/合成制度.md"]}],
            "index_lines": ["- [新卡](概念/新卡.md) | x"],
            "archive_moves": []
        });
        let report = validate_payload(&payload, &index, &scan);
        assert!(report.cards.is_empty());
        assert!(report.rejected_cards[0].reason.contains("正文与现有卡片重复"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_body_over_host_limit() {
        let root = root("long");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        payload["cards"][0]["content"] = serde_json::json!(format!("---\ntags: [监督]\n---\n{}", "长".repeat(CARD_MAX_CHARS + 1)));
        let report = validate_payload(&payload, &index, &scan);
        assert_eq!(report.rejected_cards.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_accepts_body_at_host_limit() {
        let root = root("limit-ok");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        payload["cards"][0]["content"] = serde_json::json!(format!("---\ntags: [监督]\n---\n{}", "长".repeat(CARD_MAX_CHARS)));
        let report = validate_payload(&payload, &index, &scan);
        assert!(report.ok, "{:?}", report.rejected_cards);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_accepts_raw_attachment_as_source() {
        let root = root("rawsource");
        init_vault(&root).unwrap();
        seed_source(&root, "raw/合成制度.pdf", "synthetic pdf");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        payload["cards"][0]["sources"] = serde_json::json!(["raw/合成制度.pdf"]);
        payload["cards"][0]["content"] = serde_json::json!("---\ntags: [监督]\nsources: [raw/合成制度.pdf]\n---\nSynthetic.");
        let report = validate_payload(&payload, &index, &scan);
        assert!(report.ok, "{:?}", report.rejected_cards);
        assert_eq!(report.cards[0].sources, vec!["raw/合成制度.pdf"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_accepts_three_split_cards_with_cross_references() {
        let root = root("split-cards");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/拆分来源.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let parts = ["上", "中", "下"];
        let mut cards = Vec::new();
        let mut lines = Vec::new();
        for position in 0..parts.len() {
            let suffix = parts[position];
            let title = format!("拆分主题（{suffix}）");
            let path = format!("知识库/概念/{title}.md");
            let file = format!("{title}.md");
            let see = parts
                .iter()
                .filter(|other| **other != suffix)
                .map(|other| format!("拆分主题（{other}）"))
                .collect::<Vec<_>>()
                .join("、");
            cards.push(serde_json::json!({
                "relative_path": path,
                "title": title,
                "content": format!("---\ntags: [synthetic]\nsources: [inbox/拆分来源.md]\n---\n第 {position} 部分，合成正文。"),
                "sources": ["inbox/拆分来源.md"]
            }));
            lines.push(format!(
                "- [{title}](概念/{file}) | 标签：synthetic | 第 {} 部分 | 参见：{see}",
                position + 1
            ));
        }
        let payload = serde_json::json!({
            "cards": cards,
            "index_lines": lines,
            "archive_moves": []
        });
        let report = validate_payload(&payload, &index, &scan);
        assert!(report.ok, "{:?}", report.rejected_cards);
        assert_eq!(report.cards.len(), 3);
        assert!(report.index_lines.iter().all(|line| line.contains("参见：")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_missing_source() {
        let root = root("missing");
        init_vault(&root).unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let report = validate_payload(&card_payload("- [专项检查频次](概念/专项检查频次.md) | x"), &index, &scan);
        assert_eq!(report.rejected_cards.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_empty_source_list() {
        let root = root("nosources");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        payload["cards"][0]["sources"] = serde_json::json!([]);
        let report = validate_payload(&payload, &index, &scan);
        assert_eq!(report.rejected_cards.len(), 1);
        assert!(report.rejected_cards[0].reason.contains("sources"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_missing_index_line() {
        let root = root("noindex");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let report = validate_payload(&card_payload("- [别的标题](概念/别的.md) | x"), &index, &scan);
        assert_eq!(report.rejected_cards.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validator_rejects_invalid_archive_move() {
        let root = root("movebad");
        init_vault(&root).unwrap();
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        payload["archive_moves"] = serde_json::json!([{"from": "知识库/概念/x.md", "to": "知识库/原文/x.md"}]);
        let report = validate_payload(&payload, &index, &scan);
        assert_eq!(report.rejected_moves.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn apply_creates_card_updates_index_and_moves_source() {
        let root = root("apply");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "专项检查每季度一次");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let line = "- [专项检查频次](概念/专项检查频次.md) | 标签：监督, 专项检查 | 每季度一次";
        let mut payload = card_payload(line);
        payload["cards"][0]["sources"] = serde_json::json!(["inbox/合成制度.md"]);
        payload["archive_moves"] = serde_json::json!([{"from": "inbox/合成制度.md", "to": "知识库/原文/合成制度.md"}]);
        let report = apply_payload(&root, &payload, &scan);
        assert!(report.ok, "{:?} {:?}", report.errors, report.rejected_cards);
        assert!(root.join("知识库/概念/专项检查频次.md").is_file());
        assert!(!root.join("inbox/合成制度.md").exists());
        assert!(root.join("知识库/原文/合成制度.md").is_file());
        let card = fs::read_to_string(root.join("知识库/概念/专项检查频次.md")).unwrap();
        assert!(card.contains("sources: [知识库/原文/合成制度.md]"), "{card}");
        assert!(!card.contains("sources: [inbox/合成制度.md]"), "{card}");
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        assert!(index.contains("专项检查频次"));
        assert!(index.contains("概念/专项检查频次.md"));
        assert!(smoke_search(&root, "专项检查").unwrap() >= 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rfc3339_local_handles_offsets_epoch_and_leap_day() {
        assert_eq!(rfc3339_local(0, 0), "1970-01-01T00:00:00+00:00");
        assert_eq!(rfc3339_local(0, 480), "1970-01-01T08:00:00+08:00");
        assert_eq!(rfc3339_local(0, -330), "1969-12-31T18:30:00-05:30");
        assert_eq!(rfc3339_local(-1, 0), "1969-12-31T23:59:59+00:00");
        assert_eq!(rfc3339_local(1_709_164_800, 0), "2024-02-29T00:00:00+00:00");
        assert_eq!(rfc3339_local(1_709_164_800, 480), "2024-02-29T08:00:00+08:00");
    }

    #[test]
    fn admit_raw_creates_file_and_records_index() {
        let root = root("rawadmit");
        init_vault(&root).unwrap();
        let report = admit_raw_files(&root, &[raw("material.pdf", b"PDF-1")], 480);
        assert!(report.ok, "{:?} {:?}", report.errors, report.rejected);
        assert_eq!(report.admitted.len(), 1);
        let admitted = &report.admitted[0];
        assert_eq!(admitted.relative_path, "raw/material.pdf");
        assert_eq!(admitted.bytes, 5);
        assert_eq!(fs::read(root.join("raw/material.pdf")).unwrap(), b"PDF-1");
        assert!(report.index_updated);
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        assert!(index.contains("## 原始资料"), "{index}");
        assert!(index.contains("raw/material.pdf"), "{index}");
        assert!(index.contains(&admitted.sha256), "{index}");
        assert!(index.contains("5 字节"), "{index}");
        let line = index
            .lines()
            .find(|line| line.contains("raw/material.pdf"))
            .unwrap();
        assert!(line.contains("准入时间："), "{line}");
        assert!(line.contains("+08:00"), "{line}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_raw_writes_governance_admission_record() {
        let root = root("rawgovernance");
        init_vault(&root).unwrap();
        let report = admit_raw_files(&root, &[raw("material.pdf", b"PDF-1")], 480);
        assert!(report.ok, "{:?} {:?}", report.errors, report.rejected);
        let records = knowledge_governance::list_records(
            &root,
            knowledge_governance::KIND_RAW_ADMISSIONS,
        )
        .unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].action, "admit");
        assert_eq!(records[0].subject, "raw/material.pdf");
        assert_eq!(records[0].sha256, report.admitted[0].sha256[..12]);
        assert!(records[0].note.contains("原名：material.pdf"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_raw_file_reads_absolute_regular_file() {
        let root = root("rawpathread");
        let source = root.join("upload.pdf");
        fs::write(&source, b"PDF-2").unwrap();
        let input = read_raw_file(&source).unwrap();
        assert_eq!(input.name, "upload.pdf");
        assert_eq!(input.bytes, b"PDF-2");
        let missing = root.join("missing.pdf");
        assert!(read_raw_file(&missing).is_err());
        assert!(read_raw_file(Path::new("relative.pdf")).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_rejects_duplicate_hash_and_leaves_index_unchanged() {
        let root = root("rawdup");
        init_vault(&root).unwrap();
        let first = admit_raw_files(&root, &[raw("first.md", b"same-content")], 480);
        assert!(first.ok, "{:?}", first.rejected);
        let before = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let second = admit_raw_files(&root, &[raw("second.md", b"same-content")], 480);
        assert!(second.admitted.is_empty());
        assert!(second.rejected[0].reason.contains("重复资料"));
        assert!(!second.index_updated);
        assert_eq!(fs::read_to_string(root.join(INDEX_REL)).unwrap(), before);
        assert!(!root.join("raw/second.md").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_renames_same_name_with_new_content_and_keeps_original() {
        let root = root("rawrename");
        init_vault(&root).unwrap();
        let first = admit_raw_files(&root, &[raw("report.bin", b"old")], 480);
        assert!(first.ok, "{:?}", first.rejected);
        let second = admit_raw_files(&root, &[raw("report.bin", b"new")], 480);
        assert!(second.ok, "{:?}", second.rejected);
        let admitted = &second.admitted[0];
        assert!(admitted.renamed);
        let hash = crate::sha256::sha256_hex(b"new");
        assert_eq!(
            admitted.relative_path,
            format!("raw/report-{}.bin", &hash[..12])
        );
        assert_eq!(fs::read(root.join("raw/report.bin")).unwrap(), b"old");
        assert_eq!(fs::read(root.join(&admitted.relative_path)).unwrap(), b"new");
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        assert!(index.contains(&admitted.relative_path), "{index}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_rejects_path_escape_hidden_and_empty_names() {
        let root = root("rawbadname");
        init_vault(&root).unwrap();
        let report = admit_raw_files(
            &root,
            &[
                raw("../escape.md", b"a"),
                raw("dir/file.md", b"b"),
                raw(".hidden.md", b"c"),
                raw("", b"d"),
            ],
            480,
        );
        assert!(report.admitted.is_empty());
        assert_eq!(report.rejected.len(), 4);
        assert!(!root.join("raw/../escape.md").exists());
        assert_eq!(
            fs::read_dir(root.join(RAW_DIR)).unwrap().count(),
            0
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_rejects_duplicate_hash_within_one_batch() {
        let root = root("rawbatchdup");
        init_vault(&root).unwrap();
        let report = admit_raw_files(
            &root,
            &[raw("a.md", b"batch-same"), raw("b.md", b"batch-same")],
            480,
        );
        assert_eq!(report.admitted.len(), 1);
        assert_eq!(report.rejected.len(), 1);
        assert_eq!(
            fs::read_to_string(root.join(INDEX_REL))
                .unwrap()
                .matches("- [")
                .count(),
            1
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_rolls_back_raw_file_when_index_save_fails() {
        let root = root("rawrollback");
        init_vault(&root).unwrap();
        // 先把索引撑到超过单文件上限；追加准入行时 save_note 必然拒绝整次写入。
        let oversized = format!(
            "# 知识库索引\n\n## 原始资料\n{}\n",
            "x".repeat((crate::knowledge_vault::VAULT_MAX_NOTE_BYTES as usize) + 1)
        );
        fs::write(root.join(INDEX_REL), &oversized).unwrap();
        let report = admit_raw_files(&root, &[raw("rollback.bin", b"rollback")], 480);
        assert!(report.admitted.is_empty());
        assert!(!report.index_updated);
        assert!(!report.errors.is_empty());
        assert!(!root.join("raw/rollback.bin").exists());
        assert_eq!(fs::read_dir(root.join(RAW_DIR)).unwrap().count(), 0);
        assert!(fs::read_to_string(root.join(INDEX_REL)).unwrap().starts_with("# 知识库索引"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn apply_keeps_valid_cards_when_one_is_rejected() {
        let root = root("partial");
        init_vault(&root).unwrap();
        seed_source(&root, "inbox/合成制度.md", "合成材料");
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let mut payload = card_payload("- [专项检查频次](概念/专项检查频次.md) | x");
        let mut bad = payload["cards"][0].clone();
        bad["relative_path"] = serde_json::json!("笔记/坏卡.md");
        bad["title"] = serde_json::json!("坏卡");
        payload["cards"].as_array_mut().unwrap().push(bad);
        let report = apply_payload(&root, &payload, &scan);
        assert_eq!(report.created.len(), 1);
        assert_eq!(report.rejected_cards.len(), 1);
        assert!(report.index_updated);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_new_file_registers_source_and_keeps_three_views_consistent() {
        let root = root("sourcenew");
        init_vault(&root).unwrap();
        let content = "# 合成制度\n专项检查。";
        let report = admit_raw_files(&root, &[raw("制度.md", content.as_bytes())], 480);
        assert!(report.ok, "{:?} {:?}", report.errors, report.rejected);
        let admitted = &report.admitted[0];
        let hash = crate::sha256::sha256_hex(content.as_bytes());
        assert_eq!(admitted.source_id, format!("src-{}", &hash[..12]));
        assert_eq!(admitted.parse_status, PARSE_STATUS_EXTRACTED);
        assert_eq!(
            admitted.extracted_chars,
            content.chars().count() as u64
        );
        assert!(!admitted.empty_document);
        assert!(admitted.replaces.is_none());

        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let line = index
            .lines()
            .find(|line| line.contains(&admitted.relative_path))
            .unwrap();
        assert!(
            line.contains(&format!("source_id：{}", admitted.source_id)),
            "{line}"
        );
        assert!(line.contains(&hash), "{line}");

        let registry = knowledge_governance::list_source_records(&root).unwrap();
        assert_eq!(registry.len(), 1);
        assert_eq!(registry[0].source_id, admitted.source_id);
        assert_eq!(registry[0].path, admitted.relative_path);
        assert_eq!(registry[0].sha256, hash);
        assert_eq!(registry[0].action, knowledge_governance::SOURCE_ACTION_ADMIT);
        assert_eq!(registry[0].status, knowledge_governance::SOURCE_STATUS_ADMITTED);
        assert_eq!(registry[0].kind, "markdown");
        assert_eq!(registry[0].bytes, admitted.bytes);
        assert!(registry[0].batch_id.starts_with("b-"));

        let governance = knowledge_governance::list_records(
            &root,
            knowledge_governance::KIND_RAW_ADMISSIONS,
        )
        .unwrap();
        assert_eq!(governance.len(), 1);
        assert!(governance[0]
            .note
            .contains(&format!("source_id：{}", admitted.source_id)));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_duplicate_sha_returns_existing_source_id() {
        let root = root("sourcedup");
        init_vault(&root).unwrap();
        let first = admit_raw_files(&root, &[raw("甲.md", "同内容".as_bytes())], 480);
        assert!(first.ok, "{:?}", first.rejected);
        let first_id = first.admitted[0].source_id.clone();
        let before = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        let second = admit_raw_files(&root, &[raw("乙.md", "同内容".as_bytes())], 480);
        assert!(second.admitted.is_empty());
        assert_eq!(second.source_id, first_id);
        assert_eq!(second.rejected.len(), 1);
        assert!(second.rejected[0].reason.contains(&first_id), "{:?}", second.rejected);
        assert!(!second.index_updated);
        assert_eq!(fs::read_to_string(root.join(INDEX_REL)).unwrap(), before);
        assert_eq!(
            knowledge_governance::list_source_records(&root).unwrap().len(),
            1
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_same_name_new_content_records_version_pair() {
        let root = root("sourceversion");
        init_vault(&root).unwrap();
        let first = admit_raw_files(&root, &[raw("制度.md", "第一版".as_bytes())], 480);
        assert!(first.ok, "{:?}", first.rejected);
        let old_id = first.admitted[0].source_id.clone();
        let second = admit_raw_files(&root, &[raw("制度.md", "修订版".as_bytes())], 480);
        assert!(second.ok, "{:?}", second.rejected);
        let newer = &second.admitted[0];
        assert!(newer.renamed);
        assert_eq!(newer.replaces.as_deref(), Some(old_id.as_str()));
        let registry = knowledge_governance::list_source_records(&root).unwrap();
        assert_eq!(registry.len(), 2);
        let version = registry
            .iter()
            .find(|record| record.path == newer.relative_path)
            .unwrap();
        assert_eq!(version.action, knowledge_governance::SOURCE_ACTION_REPLACE);
        assert_eq!(version.replaces.as_deref(), Some(old_id.as_str()));
        assert_eq!(version.source_id, newer.source_id);
        let index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        assert!(index.contains(&format!("source_id：{old_id}")), "{index}");
        assert!(index.contains(&format!("source_id：{}", newer.source_id)), "{index}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn admit_records_parse_completeness_without_stopping_batch() {
        let root = root("sourceparse");
        init_vault(&root).unwrap();
        let report = admit_raw_files(
            &root,
            &[
                raw("空.md", b""),
                raw("正文.txt", "合成正文".as_bytes()),
                raw("坏文本.md", &[0xff, 0xfe, 0x00]),
                raw("坏文档.pdf", b"not-a-pdf"),
                raw("好文档.pdf", b"%PDF-1.4\n%%EOF"),
            ],
            480,
        );
        assert!(report.ok, "{:?}", report.errors);
        assert_eq!(report.admitted.len(), 5);
        assert_eq!(report.parse_failed.len(), 2);

        let by_name = |name: &str| {
            report
                .admitted
                .iter()
                .find(|file| file.original_name == name)
                .unwrap()
        };
        let empty = by_name("空.md");
        assert!(empty.empty_document);
        assert_eq!(empty.extracted_chars, 0);
        assert_eq!(empty.parse_status, PARSE_STATUS_EMPTY);
        let text = by_name("正文.txt");
        assert_eq!(
            text.extracted_chars,
            "合成正文".chars().count() as u64
        );
        assert_eq!(text.parse_status, PARSE_STATUS_EXTRACTED);
        let bad_text = by_name("坏文本.md");
        assert_eq!(bad_text.parse_status, PARSE_STATUS_FAILED);
        assert_eq!(bad_text.extracted_chars, 0);
        let bad_pdf = by_name("坏文档.pdf");
        assert_eq!(bad_pdf.parse_status, PARSE_STATUS_FAILED);
        let good_pdf = by_name("好文档.pdf");
        assert_eq!(good_pdf.parse_status, PARSE_STATUS_DEFERRED);

        let registry = knowledge_governance::list_source_records(&root).unwrap();
        assert_eq!(registry.len(), 5);
        let empty_record = registry
            .iter()
            .find(|record| record.path == empty.relative_path)
            .unwrap();
        assert!(empty_record.empty_document);
        assert_eq!(empty_record.parse_status, PARSE_STATUS_EMPTY);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn source_registry_end_to_end_synthetic_vault() {
        let vault_root = root("srce2e");
        init_vault(&vault_root).unwrap();
        let first = admit_raw_files(
            &vault_root,
            &[
                raw("制度.md", "第一版制度".as_bytes()),
                raw("空.md", b""),
                raw("损坏.pdf", b"not-a-pdf"),
                raw("文档.pdf", b"%PDF-1.4\n%%EOF"),
            ],
            480,
        );
        assert!(first.ok, "{:?} {:?}", first.errors, first.rejected);
        assert_eq!(first.admitted.len(), 4);
        let version_one = first
            .admitted
            .iter()
            .find(|file| file.original_name == "制度.md")
            .unwrap()
            .clone();

        let second = admit_raw_files(
            &vault_root,
            &[
                raw("制度.md", "修订版制度".as_bytes()),
                raw("副本.md", "第一版制度".as_bytes()),
            ],
            480,
        );
        assert_eq!(second.admitted.len(), 1);
        assert_eq!(second.rejected.len(), 1);
        let version_two = second.admitted[0].clone();
        assert!(version_two.renamed);
        assert_eq!(
            version_two.replaces.as_deref(),
            Some(version_one.source_id.as_str())
        );
        assert_eq!(second.source_id, version_one.source_id);
        assert!(second.rejected[0].reason.contains(&version_one.source_id));

        let legacy_root = root("srce2elegacy");
        init_vault(&legacy_root).unwrap();
        fs::write(legacy_root.join("raw/旧制度.md"), "旧制度正文").unwrap();
        let old_hash = crate::sha256::sha256_hex("旧制度正文".as_bytes());
        let index = fs::read_to_string(legacy_root.join(INDEX_REL)).unwrap();
        let legacy_line = format!(
            "- [旧制度.md](<raw/旧制度.md>) | 准入时间：2026-01-01T00:00:00+08:00 | sha256：{old_hash} | 15 字节"
        );
        fs::write(
            legacy_root.join(INDEX_REL),
            append_raw_index_lines(&index, &[legacy_line]),
        )
        .unwrap();
        knowledge_governance::append_record_at(
            &legacy_root,
            knowledge_governance::KIND_RAW_ADMISSIONS,
            &GovernanceEntry {
                action: "admit".to_string(),
                subject: "raw/旧制度.md".to_string(),
                sha256: old_hash.clone(),
                note: "原名：旧制度.md；15 字节".to_string(),
            },
            &RulePolicy::clean(),
            0,
            480,
        )
        .unwrap();
        let backfill = knowledge_governance::ensure_source_registry(&legacy_root).unwrap();
        assert!(backfill.ok, "{:?}", backfill.errors);
        let legacy_registry = knowledge_governance::list_source_records(&legacy_root).unwrap();
        assert_eq!(legacy_registry.len(), 1);
        assert_eq!(
            legacy_registry[0].source_id,
            format!("src-{}", &old_hash[..12])
        );
        assert_eq!(legacy_registry[0].status, knowledge_governance::SOURCE_STATUS_ADMITTED);
        // 补建后的旧库重复准入：仍返回补建出来的 source_id，不产生新记录。
        let legacy_duplicate =
            admit_raw_files(&legacy_root, &[raw("旧制度.md", "旧制度正文".as_bytes())], 480);
        assert!(legacy_duplicate.admitted.is_empty());
        assert_eq!(legacy_duplicate.source_id, legacy_registry[0].source_id);

        if let Ok(path) = std::env::var("OMNIDESK_SOURCE_E2E_OUT") {
            let summary = serde_json::json!({
                "root": vault_root.display().to_string(),
                "legacy_root": legacy_root.display().to_string(),
                "first_admitted": first.admitted.iter().map(|file| serde_json::json!({
                    "original_name": file.original_name,
                    "relative_path": file.relative_path,
                    "source_id": file.source_id,
                    "sha256": file.sha256,
                    "parse_status": file.parse_status,
                    "empty_document": file.empty_document,
                    "extracted_chars": file.extracted_chars,
                })).collect::<Vec<_>>(),
                "duplicate_source_id": second.source_id,
                "parse_failed": first.parse_failed.iter().map(|item| serde_json::json!({
                    "relative_path": item.relative_path,
                    "reason": item.reason,
                })).collect::<Vec<_>>(),
                "version_two": serde_json::json!({
                    "relative_path": version_two.relative_path,
                    "source_id": version_two.source_id,
                    "sha256": version_two.sha256,
                    "replaces": version_two.replaces,
                }),
                "legacy_source_id": legacy_registry[0].source_id,
            });
            fs::write(path, serde_json::to_string_pretty(&summary).unwrap()).unwrap();
        } else {
            let _ = fs::remove_dir_all(&vault_root);
            let _ = fs::remove_dir_all(&legacy_root);
        }
    }

    fn index_section<'a>(index: &'a str, heading: &str) -> &'a str {
        let start = index
            .lines()
            .position(|line| line.trim() == heading)
            .map(|line| {
                index
                    .lines()
                    .take(line)
                    .map(|l| l.len() + 1)
                    .sum::<usize>()
            });
        let Some(start) = start else { return "" };
        let rest = &index[start..];
        let end = rest
            .lines()
            .skip(1)
            .position(|line| line.trim_start().starts_with("## "))
            .map(|offset| {
                rest.lines()
                    .take(offset + 1)
                    .map(|line| line.len() + 1)
                    .sum::<usize>()
            })
            .unwrap_or(rest.len());
        &rest[..end]
    }

    #[test]
    fn wiki_index_section_lists_new_pages_and_keeps_legacy_sections() {
        let root = root("wiki-index");
        init_vault(&root).unwrap();
        seed_source(
            &root,
            "知识库/主题/专项检查.md",
            "---\ntype: topic\ntitle: 专项检查\ntags: [监督, 专项检查]\nsources: [src-ab12cdef3456]\n---\n\n一类单位专项检查频次、程序与档案要求。\n",
        );
        seed_source(
            &root,
            "知识库/实体/市档案馆.md",
            "---\ntitle: 市档案馆\n---\n\n档案保存与调阅的主体。\n",
        );
        seed_source(
            &root,
            "知识库/案例/季度迎检案例.md",
            "---\ntype: case\n---\n\n一次合成迎检经历。\n",
        );
        seed_source(
            &root,
            "知识库/问题/异地调档是否需备案.md",
            "---\ntype: question\n---\n\n未找到备案依据。\n",
        );
        // 旧卡：零迁移，仍在既有小节，不重复进 Wiki 页。
        seed_source(
            &root,
            "知识库/概念/留痕管理.md",
            "---\ntags: [监督]\ndate: 2026-11-19\n---\n\n旧概念卡正文。\n",
        );
        seed_source(
            &root,
            "知识库/方法/旧方法卡.md",
            "---\ntags: [方法]\ndate: 2026-11-19\n---\n\n旧方法卡正文。\n",
        );
        // 先把旧索引写成没有 Wiki 小节、但有既有行的形态。
        fs::write(
            root.join(INDEX_REL),
            "# 知识库索引\n\n## 概念\n- [留痕管理](概念/留痕管理.md) | 标签：监督 | 旧卡\n\n## 方法\n\n## 原始资料\n",
        )
        .unwrap();
        let before = fs::read_to_string(root.join(INDEX_REL)).unwrap();

        let sync = sync_wiki_index(&root).unwrap();
        assert!(sync.changed);
        assert_eq!(sync.pages, 4, "{sync:?}");
        let after = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        assert!(after.contains("## 概念\n- [留痕管理](概念/留痕管理.md) | 标签：监督 | 旧卡"));
        assert!(after.contains("## 方法") && after.contains("## 原始资料"));
        let wiki = index_section(&after, "## Wiki 页");
        assert!(wiki.contains("[专项检查](<主题/专项检查.md>) | type：topic"));
        assert!(wiki.contains("type：entity"));
        assert!(wiki.contains("type：case"));
        assert!(wiki.contains("type：question"));
        assert!(wiki.contains("一类单位专项检查频次"));
        assert!(!wiki.contains("概念/留痕管理.md"), "{wiki}");
        assert!(!wiki.contains("方法/旧方法卡.md"), "{wiki}");

        // 幂等：内容一致时不重写、不改原文。
        let second = sync_wiki_index(&root).unwrap();
        assert!(!second.changed);
        assert_eq!(fs::read_to_string(root.join(INDEX_REL)).unwrap(), after);

        // 新增主题页后再次同步只增量替换小节，旧行仍不动。
        seed_source(
            &root,
            "知识库/主题/材料归档.md",
            "---\ntitle: 材料归档\n---\n\n保存期限 11 年。\n",
        );
        let third = sync_wiki_index(&root).unwrap();
        assert!(third.changed && third.pages == 5);
        let final_index = fs::read_to_string(root.join(INDEX_REL)).unwrap();
        assert!(final_index.contains("材料归档"));
        assert!(final_index.contains("## 概念\n- [留痕管理](概念/留痕管理.md)"));
        let _ = fs::remove_dir_all(&root);
        let _ = before;
    }

    #[test]
    fn wiki_types_e2e_summary() {
        let root = root("wiki-types-e2e");
        init_vault(&root).unwrap();
        let long_body = "长页正文。".repeat(8_000);
        seed_source(
            &root,
            "知识库/主题/专项检查.md",
            "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 专项检查\ntags: [监督, 专项检查]\nsources: [src-3fa9c1d02b7e]\n---\n\n一类单位专项检查频次、程序与档案要求。\n\n## 要点\n- 季度检查不得少于 7 次。\n",
        );
        seed_source(
            &root,
            "知识库/主题/材料归档.md",
            "---\ntitle: 材料归档\n---\n\n保存期限 11 年。\n",
        );
        seed_source(
            &root,
            "知识库/主题/超长页.md",
            &format!("---\ntype: topic\ntitle: 超长页\n---\n\n{long_body}\n"),
        );
        seed_source(
            &root,
            "知识库/主题/行数超限.md",
            &format!("---\ntype: topic\ntitle: 行数超限\n---\n\n{}", "一行。\n".repeat(1_250)),
        );
        seed_source(
            &root,
            "知识库/实体/市档案馆.md",
            "---\ntype: entity\ntitle: 市档案馆\nsources: [src-3fa9c1d02b7e]\n---\n\n市域档案保存主体。\n",
        );
        seed_source(
            &root,
            "知识库/方法/材料核对流程.md",
            "---\ntype: method\ntitle: 材料核对流程\n---\n\n逐项核对制度条款。\n",
        );
        seed_source(
            &root,
            "知识库/案例/季度迎检案例.md",
            "---\ntype: case\ntitle: 季度迎检案例\n---\n\n一次合成迎检经历。\n",
        );
        seed_source(
            &root,
            "知识库/问题/异地调档备案.md",
            "---\ntype: question\ntitle: 异地调档备案\n---\n\n未找到备案依据。\n",
        );
        seed_source(
            &root,
            "知识库/概念/留痕管理.md",
            "---\ntags: [概念, 监督]\ndate: 2026-11-19\n---\n\n留痕管理是对检查、审批与修改过程保留可追溯记录的工作方式。\n",
        );
        seed_source(
            &root,
            "知识库/方法/三审三校.md",
            "---\ntags: [方法]\ndate: 2026-11-19\n---\n\n三审三校：初审看事实，复审看依据，终审看表述。\n",
        );
        seed_source(&root, "raw/制度汇编-2025.md", "# 合成制度\n\n季度检查不得少于 7 次。\n");
        seed_source(&root, "notes/普通笔记.md", "不属于 Wiki。\n");
        // 旧索引：保留既有小节，且没有 Wiki 页小节。
        fs::write(
            root.join(INDEX_REL),
            "# 知识库索引\n\n## 概念\n- [留痕管理](概念/留痕管理.md) | 标签：概念, 监督 | 旧卡\n\n## 方法\n- [三审三校](方法/三审三校.md) | 标签：方法 | 旧卡\n\n## 原始资料\n",
        )
        .unwrap();

        let legacy_hash = fs::read(root.join("知识库/概念/留痕管理.md")).unwrap();
        let legacy_sha = crate::sha256::sha256_hex(&legacy_hash);
        let scan = knowledge_vault::scan_vault(&root, None).unwrap();
        let index = crate::vault_index::build_from_scan(
            &root,
            &scan,
            crate::vault_index::IndexBuildOptions::default(),
            1_700_000_000,
        );
        assert!(index.complete, "{:#?}", index.issues);
        let long_issues: Vec<&crate::vault_index::IndexIssue> = index
            .issues
            .iter()
            .filter(|issue| issue.code == "wiki_page_too_long")
            .collect();
        assert_eq!(long_issues.len(), 2, "{:#?}", index.issues);

        let expected: &[(&str, &str)] = &[
            ("知识库/主题/专项检查.md", "topic"),
            ("知识库/主题/材料归档.md", "topic"),
            ("知识库/主题/超长页.md", "topic"),
            ("知识库/主题/行数超限.md", "topic"),
            ("知识库/实体/市档案馆.md", "entity"),
            ("知识库/方法/材料核对流程.md", "method"),
            ("知识库/案例/季度迎检案例.md", "case"),
            ("知识库/问题/异地调档备案.md", "question"),
            ("知识库/概念/留痕管理.md", "concept"),
            ("知识库/方法/三审三校.md", "method"),
        ];
        for &(path, kind) in expected {
            let note = index
                .notes
                .iter()
                .find(|note| note.relative_path == path)
                .unwrap_or_else(|| panic!("缺少 {path}"));
            assert_eq!(note.wiki_type, kind, "{path}");
        }
        let topic = index
            .notes
            .iter()
            .find(|note| note.relative_path == "知识库/主题/专项检查.md")
            .unwrap();
        assert_eq!(topic.sources, vec!["src-3fa9c1d02b7e"]);
        let concept = index
            .notes
            .iter()
            .find(|note| note.relative_path == "知识库/概念/留痕管理.md")
            .unwrap();
        assert!(concept.sources.is_empty());
        assert_eq!(concept.tags, vec!["概念", "监督"]);

        let mut filters = Vec::new();
        for kind in ["topic", "entity", "method", "case", "question", "concept"] {
            let response = vault_search::search_scanned(
                &root,
                &scan.files,
                &SearchQuery {
                    wiki_type: kind.to_string(),
                    ..Default::default()
                },
            );
            filters.push(serde_json::json!({
                "wiki_type": kind,
                "paths": response.hits.iter().map(|hit| hit.relative_path.clone()).collect::<Vec<_>>(),
            }));
        }

        let sync = sync_wiki_index(&root).unwrap();
        assert!(sync.changed);
        assert_eq!(sync.pages, 7, "{sync:?}");
        let second = sync_wiki_index(&root).unwrap();
        assert!(!second.changed);

        if let Ok(path) = std::env::var("OMNIDESK_WIKI_E2E_OUT") {
            let summary = serde_json::json!({
                "root": root.display().to_string(),
                "complete": index.complete,
                "fingerprint": index.fingerprint,
                "notes": index.notes.iter().map(|note| serde_json::json!({
                    "relative_path": note.relative_path,
                    "wiki_type": note.wiki_type,
                    "sources": note.sources,
                    "tags": note.tags,
                    "aliases": note.aliases,
                    "bytes": note.bytes,
                    "lines": note.lines,
                    "sha256": note.sha256,
                })).collect::<Vec<_>>(),
                "issues": index.issues.iter()
                    .filter(|issue| issue.code == "wiki_page_too_long")
                    .map(|issue| issue.relative_path.clone())
                    .collect::<Vec<_>>(),
                "filters": filters,
                "sync": {
                    "changed": sync.changed,
                    "pages": sync.pages,
                    "second_changed": second.changed,
                },
                "legacy": {
                    "relative_path": "知识库/概念/留痕管理.md",
                    "sha256": legacy_sha,
                },
            });
            fs::write(path, serde_json::to_string_pretty(&summary).unwrap()).unwrap();
        } else {
            let _ = fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn parse_result_text_repairs_unescaped_inner_quotes_and_invalid_escapes() {
        let broken = r#"{"cards":[{"relative_path":"知识库/方法/速度排查.md","content":"配置里写成 "fast"，且参数 foo="" 与路径 C:\Users\demo 和正则 \d+ 都未转义。"}],"index_lines":["- [[速度排查]]"]}"#;
        let parsed = parse_result_text(broken).expect("应能自动修复字符串内裸引号与非法转义");
        let cards = parsed["cards"].as_array().unwrap();
        assert_eq!(cards.len(), 1);
        let content = cards[0]["content"].as_str().unwrap();
        assert!(content.contains("\"fast\""), "{content}");
        assert!(content.contains(r"C:\Users\demo"), "{content}");
        assert!(content.contains(r"\d+"), "{content}");
    }
}
