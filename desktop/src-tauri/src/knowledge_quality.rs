//! 知识库质量检查（OD-KB-201 S4 / Plan 7 审计扩展）。
//!
//! 只做确定性检查，不调用模型：
//!   * 索引行里的 YYYY-MM-DD 日期；
//!   * raw 准入治理记录里的准入日期；
//!   * 超过可配置天数阈值的条目标记为「可能过期」。
//!   * Plan 7 审计清单：无来源、主题孤立、Wiki 页过时、evidence 缺失、
//!     CONFLICT 标记、检索缺口、断链/歧义/孤儿/超长页、索引轻量对账。
//!
//! Plan 7 的检查全部从既有 LinkIndex、Frontmatter 与 `.history` 记录派生，
//! 不新增存储、不评分、不排序权重。报告按 `kind` 分组计数，供 UI 与
//! 整合报告直接消费。
//!
//! 阈值配置在 `<应用数据根>/config/knowledge-quality.v1.json`：
//! `{"schema":"omnidesk.knowledge-quality.v1","expiry_days":180}`；
//! 文件缺失时使用 180 天默认值，损坏时明确报错（不静默放宽）。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::knowledge_governance::{self, GovernanceRecord};
use crate::knowledge_ingest::INDEX_REL;
use crate::time_fmt::rfc3339_local;
use crate::vault_index::{self, LinkIndex};
use crate::vault_note::{parse_note, ParsedNote, PropertyValue};
use crate::wiki_page;

pub const QUALITY_CONFIG_FILE: &str = "knowledge-quality.v1.json";
pub const QUALITY_SCHEMA: &str = "omnidesk.knowledge-quality.v1";
pub const DEFAULT_EXPIRY_DAYS: i64 = 180;
const MAX_EXPIRY_DAYS: i64 = 3650;

/// 审计触发点。
pub const AUDIT_TRIGGER_FULL: &str = "manual_full";
pub const AUDIT_TRIGGER_CONSOLIDATION: &str = "consolidation";
pub const AUDIT_TRIGGER_INGEST: &str = "ingest_partial";

/// 审计 issue 类别。
pub const AUDIT_KIND_NO_SOURCE: &str = "no_source";
pub const AUDIT_KIND_TOPIC_ISOLATED: &str = "topic_isolated";
pub const AUDIT_KIND_STALE: &str = "stale";
pub const AUDIT_KIND_EVIDENCE_MISSING: &str = "evidence_missing";
pub const AUDIT_KIND_SOURCE_CONFLICT: &str = "source_conflict";
pub const AUDIT_KIND_RETRIEVAL_GAP: &str = "retrieval_gap";
pub const AUDIT_KIND_BROKEN_LINK: &str = "broken_link";
pub const AUDIT_KIND_AMBIGUOUS_LINK: &str = "ambiguous_link";
pub const AUDIT_KIND_ORPHAN: &str = "orphan";
pub const AUDIT_KIND_OVER_LONG: &str = "over_long";
pub const AUDIT_KIND_INDEX_DRIFT: &str = "index_drift";
pub const AUDIT_KIND_INDEX_MISMATCH: &str = "index_mismatch";
pub const AUDIT_KIND_INDEX_ISSUE: &str = "index_issue";

pub const AUDIT_SEVERITY_INFO: &str = "info";
pub const AUDIT_SEVERITY_WARN: &str = "warn";

/// 索引.md 行数与索引笔记数的允许差异。少量未入索引的草稿不报，避免噪声。
pub const INDEX_DRIFT_TOLERANCE: usize = 5;
/// 检索缺口关键词达到该次数才作为「高频缺口」列出。
pub const RETRIEVAL_GAP_MIN_COUNT: usize = 2;
/// 单类检索缺口最多列出的关键词数。
const RETRIEVAL_GAP_MAX_ITEMS: usize = 10;
const RETRIEVAL_GAPS_REL: &str = "知识库/.history/retrieval-gaps.jsonl";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QualityConfig {
    pub schema: String,
    pub expiry_days: i64,
}

impl Default for QualityConfig {
    fn default() -> Self {
        Self {
            schema: QUALITY_SCHEMA.to_string(),
            expiry_days: DEFAULT_EXPIRY_DAYS,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct QualityConfigFile {
    schema: String,
    #[serde(default = "default_expiry_days")]
    expiry_days: i64,
}

fn default_expiry_days() -> i64 {
    DEFAULT_EXPIRY_DAYS
}

pub fn load_config(config_dir: &Path) -> Result<QualityConfig, String> {
    let path = config_dir.join(QUALITY_CONFIG_FILE);
    if !path.exists() {
        return Ok(QualityConfig::default());
    }
    let text = fs::read_to_string(&path)
        .map_err(|e| format!("读取质量配置失败（{}）：{}", path.display(), e))?;
    let file: QualityConfigFile = serde_json::from_str(&text)
        .map_err(|e| format!("质量配置格式错误（{}）：{}", path.display(), e))?;
    if file.schema != QUALITY_SCHEMA {
        return Err(format!(
            "不支持的质量配置版本：{:?}；只接受 {:?}",
            file.schema, QUALITY_SCHEMA
        ));
    }
    if file.expiry_days < 1 || file.expiry_days > MAX_EXPIRY_DAYS {
        return Err(format!(
            "过期阈值必须在 1–{MAX_EXPIRY_DAYS} 天之间，实际是 {}",
            file.expiry_days
        ));
    }
    Ok(QualityConfig {
        schema: file.schema,
        expiry_days: file.expiry_days,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExpiredItem {
    /// card = 索引里的知识条目；raw = 原始资料。
    pub kind: String,
    pub subject: String,
    pub date: String,
    pub age_days: i64,
    pub source: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct QualityReport {
    pub threshold_days: i64,
    pub scanned_at: i64,
    pub expired: Vec<ExpiredItem>,
    pub index_lines: usize,
    pub raw_records: usize,
}

/// Howard Hinnant 的 days-from-civil；输入非法日期返回 None。
fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if day > max_day {
        return None;
    }
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

fn date_of(text: &str) -> Option<(String, i64)> {
    let bytes = text.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    for start in 0..=bytes.len() - 10 {
        let slice = &bytes[start..start + 10];
        if slice[4] != b'-' || slice[7] != b'-' {
            continue;
        }
        if !slice
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
        {
            continue;
        }
        let year = text[start..start + 4].parse::<i64>().ok()?;
        let month = text[start + 5..start + 7].parse::<i64>().ok()?;
        let day = text[start + 8..start + 10].parse::<i64>().ok()?;
        if let Some(days) = days_from_civil(year, month, day) {
            return Some((text[start..start + 10].to_string(), days));
        }
    }
    None
}

fn link_target(line: &str) -> Option<String> {
    let start = line.find("](")? + 2;
    let end = line[start..].find(')')? + start;
    let raw = line[start..end].trim();
    let target = raw
        .strip_prefix('<')
        .and_then(|value| value.strip_suffix('>'))
        .unwrap_or(raw)
        .trim();
    if target.is_empty() || target.starts_with("http://") || target.starts_with("https://") {
        return None;
    }
    if target.starts_with("概念/")
        || target.starts_with("方法/")
        || target.starts_with("原文/")
        || target.starts_with("主题/")
        || target.starts_with("实体/")
        || target.starts_with("案例/")
        || target.starts_with("问题/")
    {
        return Some(format!("知识库/{target}"));
    }
    if target.starts_with("raw/") || target.starts_with("知识库/") {
        return Some(target.to_string());
    }
    Some(target.to_string())
}

fn subject_kind(subject: &str) -> &'static str {
    if subject.starts_with("raw/") { "raw" } else { "card" }
}

fn collect_index_dates(
    index: &str,
    dates: &mut BTreeMap<(String, String), (i64, String, String)>,
) -> usize {
    let mut count = 0;
    for line in index.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("- [") {
            continue;
        }
        let Some(subject) = link_target(trimmed) else {
            continue;
        };
        let Some((date, days)) = date_of(trimmed) else {
            continue;
        };
        count += 1;
        let kind = subject_kind(&subject);
        let key = (kind.to_string(), subject);
        let entry = dates.entry(key).or_insert((days, date.clone(), "索引".to_string()));
        if days < entry.0 {
            entry.0 = days;
            entry.1 = date;
        }
    }
    count
}

fn collect_raw_records(
    records: &[GovernanceRecord],
    dates: &mut BTreeMap<(String, String), (i64, String, String)>,
) -> usize {
    let mut count = 0;
    for record in records {
        if record.action != "admit" || !record.subject.starts_with("raw/") {
            continue;
        }
        let Some((date, days)) = date_of(&record.at) else {
            continue;
        };
        count += 1;
        let key = ("raw".to_string(), record.subject.clone());
        let entry = dates.entry(key).or_insert((days, date.clone(), "治理准入".to_string()));
        if days < entry.0 {
            entry.0 = days;
            entry.1 = date;
            entry.2 = "治理准入".to_string();
        }
    }
    count
}

/// 固定时间注入的过期检查；阈值按自然日计算，未来日期不算过期。
pub fn check_expiry(
    root: &Path,
    now_unix: i64,
    utc_offset_minutes: i32,
    threshold_days: i64,
) -> Result<QualityReport, String> {
    if threshold_days < 1 || threshold_days > MAX_EXPIRY_DAYS {
        return Err(format!(
            "过期阈值必须在 1–{MAX_EXPIRY_DAYS} 天之间，实际是 {threshold_days}"
        ));
    }
    let local = rfc3339_local(now_unix, utc_offset_minutes);
    let Some((_, today)) = date_of(&local) else {
        return Err("无法计算当前本地日期".to_string());
    };
    let index = fs::read_to_string(root.join(INDEX_REL)).unwrap_or_default();
    let mut dates: BTreeMap<(String, String), (i64, String, String)> = BTreeMap::new();
    let index_lines = collect_index_dates(&index, &mut dates);
    let raw = knowledge_governance::list_records(root, knowledge_governance::KIND_RAW_ADMISSIONS)
        .unwrap_or_default();
    let raw_records = collect_raw_records(&raw, &mut dates);

    let mut expired: Vec<ExpiredItem> = dates
        .into_iter()
        .filter_map(|((kind, subject), (days, date, source))| {
            let age_days = today - days;
            if age_days > threshold_days {
                Some(ExpiredItem {
                    kind,
                    subject,
                    date,
                    age_days,
                    source,
                })
            } else {
                None
            }
        })
        .collect();
    expired.sort_by(|a, b| b.age_days.cmp(&a.age_days).then_with(|| a.subject.cmp(&b.subject)));
    Ok(QualityReport {
        threshold_days,
        scanned_at: now_unix,
        expired,
        index_lines,
        raw_records,
    })
}

// ---------------------------------------------------------------------------
// Plan 7：统一审计报告与检查项
// ---------------------------------------------------------------------------

/// 一条审计问题。`location` 用于界面直接定位（文件路径，必要时带行号）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditIssue {
    pub kind: String,
    pub severity: String,
    pub subject: String,
    pub detail: String,
    pub location: String,
}

/// 统一审计报告。不评分、不排序权重，只按 kind 分组计数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeAuditReport {
    pub checked_at: i64,
    pub trigger: String,
    pub issues: Vec<AuditIssue>,
    pub counts: BTreeMap<String, usize>,
}

fn audit_issue(
    kind: &str,
    severity: &str,
    subject: impl Into<String>,
    detail: impl Into<String>,
    location: impl Into<String>,
) -> AuditIssue {
    AuditIssue {
        kind: kind.to_string(),
        severity: severity.to_string(),
        subject: subject.into(),
        detail: detail.into(),
        location: location.into(),
    }
}

fn finish_report(trigger: &str, now_unix: i64, mut issues: Vec<AuditIssue>) -> KnowledgeAuditReport {
    issues.sort_by(|a, b| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| a.subject.cmp(&b.subject))
            .then_with(|| a.location.cmp(&b.location))
    });
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for issue in &issues {
        *counts.entry(issue.kind.clone()).or_insert(0) += 1;
    }
    KnowledgeAuditReport {
        checked_at: now_unix,
        trigger: trigger.to_string(),
        issues,
        counts,
    }
}

/// 是否属于知识库页面（卡片 / Wiki 页），排除索引本身。
fn is_knowledge_page(relative_path: &str) -> bool {
    relative_path.starts_with("知识库/")
        && relative_path != INDEX_REL
        && !relative_path.starts_with("知识库/.history/")
}

fn is_note_path(target: &str) -> bool {
    let extension = target
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(extension.as_str(), "md" | "markdown" | "txt")
}

fn is_indexed_note_target(target: &str) -> bool {
    is_knowledge_page(target) || (target.starts_with("raw/") && is_note_path(target))
}

fn property_text(doc: &ParsedNote, key: &str) -> Option<String> {
    let property = doc
        .properties
        .iter()
        .find(|property| property.key.eq_ignore_ascii_case(key))?;
    match &property.value {
        PropertyValue::Text(text) | PropertyValue::Number(text) => {
            let text = text.trim();
            if text.is_empty() { None } else { Some(text.to_string()) }
        }
        PropertyValue::List(items) => {
            let items: Vec<&str> = items.iter().map(String::as_str).filter(|item| !item.trim().is_empty()).collect();
            if items.is_empty() { None } else { Some(items.join(", ")) }
        }
        PropertyValue::Bool(value) => Some(value.to_string()),
        PropertyValue::Null => None,
    }
}

fn read_page(root: &Path, relative_path: &str) -> Option<ParsedNote> {
    let read = crate::knowledge_vault::read_vault_note_within(
        root,
        relative_path,
        crate::knowledge_vault::VAULT_MAX_NOTE_BYTES,
    );
    let note = read.note.ok()?;
    Some(parse_note(&note.content))
}

/// 页面日期：frontmatter updated → frontmatter date → 文件 mtime。
fn page_date(
    root: &Path,
    relative_path: &str,
    doc: &ParsedNote,
    utc_offset_minutes: i32,
) -> Option<(String, i64)> {
    for key in ["updated", "date"] {
        if let Some(text) = property_text(doc, key) {
            if let Some((date, days)) = date_of(&text) {
                return Some((date, days));
            }
        }
    }
    let modified = fs::metadata(root.join(relative_path))
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs() as i64;
    let local = rfc3339_local(modified, utc_offset_minutes);
    date_of(&local)
}

/// 无来源知识：知识库页面 frontmatter `sources` 为空。新旧卡片同一口径。
pub fn check_no_source(index: &LinkIndex) -> Vec<AuditIssue> {
    index
        .notes
        .iter()
        .filter(|note| is_knowledge_page(&note.relative_path) && note.sources.is_empty())
        .map(|note| {
            audit_issue(
                AUDIT_KIND_NO_SOURCE,
                AUDIT_SEVERITY_WARN,
                &note.relative_path,
                "frontmatter sources 为空；旧卡与新 Wiki 页均按同一口径提示",
                &note.relative_path,
            )
        })
        .collect()
}

/// 主题孤立：topic 页没有任何入链与出链。
pub fn check_isolated_topics(index: &LinkIndex) -> Vec<AuditIssue> {
    index
        .notes
        .iter()
        .filter(|note| {
            note.wiki_type == wiki_page::WIKI_TYPE_TOPIC
                && note.backlink_count == 0
                && note.outlink_count == 0
        })
        .map(|note| {
            audit_issue(
                AUDIT_KIND_TOPIC_ISOLATED,
                AUDIT_SEVERITY_INFO,
                &note.relative_path,
                "主题页没有入链也没有出链，建议补充相关页或合并到已有主题",
                &note.relative_path,
            )
        })
        .collect()
}

/// 既有过期检查转成审计问题，保留原 check_expiry 语义。
pub fn check_stale_expiry(
    root: &Path,
    now_unix: i64,
    utc_offset_minutes: i32,
    threshold_days: i64,
) -> Result<Vec<AuditIssue>, String> {
    let report = check_expiry(root, now_unix, utc_offset_minutes, threshold_days)?;
    Ok(report
        .expired
        .into_iter()
        .map(|item| {
            audit_issue(
                AUDIT_KIND_STALE,
                AUDIT_SEVERITY_INFO,
                &item.subject,
                format!(
                    "{} 为 {}，已 {} 天，超过 {} 天阈值（来源：{}）",
                    if item.kind == "raw" { "准入日期" } else { "索引日期" },
                    item.date,
                    item.age_days,
                    threshold_days,
                    item.source,
                ),
                &item.subject,
            )
        })
        .collect())
}

/// Wiki 页过时：updated 缺失回退 frontmatter date，再回退文件 mtime。
pub fn check_stale_wiki_pages(
    root: &Path,
    index: &LinkIndex,
    now_unix: i64,
    utc_offset_minutes: i32,
    threshold_days: i64,
    already_flagged: &BTreeSet<String>,
) -> Vec<AuditIssue> {
    let local = rfc3339_local(now_unix, utc_offset_minutes);
    let Some((_, today)) = date_of(&local) else {
        return Vec::new();
    };
    let mut issues = Vec::new();
    for note in index.notes.iter().filter(|note| is_knowledge_page(&note.relative_path)) {
        if already_flagged.contains(&note.relative_path) {
            continue;
        }
        let Some(doc) = read_page(root, &note.relative_path) else {
            continue;
        };
        let Some((date, days)) = page_date(root, &note.relative_path, &doc, utc_offset_minutes) else {
            continue;
        };
        let age_days = today - days;
        if age_days > threshold_days {
            issues.push(audit_issue(
                AUDIT_KIND_STALE,
                AUDIT_SEVERITY_INFO,
                &note.relative_path,
                format!("页面日期 {}，已 {} 天，超过 {} 天阈值（updated → date → mtime）", date, age_days, threshold_days),
                &note.relative_path,
            ));
        }
    }
    issues
}

/// 事实观点混淆提示：只检查 Plan 3 新 Wiki 页（schema=omnidesk.wiki.v1）。
/// 旧卡没有 evidence 字段规范，跳过并在提示里注明口径。
pub fn check_evidence_missing(root: &Path, index: &LinkIndex) -> Vec<AuditIssue> {
    let mut issues = Vec::new();
    for note in index.notes.iter().filter(|note| is_knowledge_page(&note.relative_path)) {
        let Some(doc) = read_page(root, &note.relative_path) else {
            continue;
        };
        let frontmatter = wiki_page::parse_wiki_frontmatter(&doc);
        if frontmatter.schema != wiki_page::WIKI_SCHEMA {
            continue;
        }
        if property_text(&doc, "evidence").is_none() {
            issues.push(audit_issue(
                AUDIT_KIND_EVIDENCE_MISSING,
                AUDIT_SEVERITY_INFO,
                &note.relative_path,
                "新 Wiki 页缺少 evidence（source/stated/inferred/user），事实与观点难以区分；旧卡按目录类型跳过",
                &note.relative_path,
            ));
        }
    }
    issues
}

/// 来源冲突标记：正文含 `CONFLICT：`（兼容半角冒号）的页面，仅供人工裁决入口。
pub fn check_source_conflicts(root: &Path, index: &LinkIndex) -> Vec<AuditIssue> {
    let mut issues = Vec::new();
    for note in index.notes.iter().filter(|note| is_knowledge_page(&note.relative_path)) {
        let Some(doc) = read_page(root, &note.relative_path) else {
            continue;
        };
        for (offset, line) in doc.body.lines().enumerate() {
            if line.contains("CONFLICT：") || line.contains("CONFLICT:") {
                let line_number = doc.body_start_line + offset;
                issues.push(audit_issue(
                    AUDIT_KIND_SOURCE_CONFLICT,
                    AUDIT_SEVERITY_INFO,
                    &note.relative_path,
                    "正文存在 CONFLICT 标记，待用户裁决；审计不自动处理",
                    format!("{}:{}", note.relative_path, line_number),
                ));
                break;
            }
        }
    }
    issues
}

/// 检索失败聚合：只读 Plan 6 已落盘的缺口记录，按关键词计数。
pub fn check_retrieval_gaps(root: &Path, min_count: usize) -> Vec<AuditIssue> {
    let path = root.join(RETRIEVAL_GAPS_REL);
    let Ok(text) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut buckets: BTreeMap<String, (usize, usize, Vec<String>)> = BTreeMap::new();
    for (offset, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let question = value.get("question").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let Some(keywords) = value.get("keywords").and_then(|v| v.as_array()) else {
            continue;
        };
        for keyword in keywords.iter().filter_map(|v| v.as_str()) {
            let keyword = keyword.trim();
            if keyword.is_empty() {
                continue;
            }
            let entry = buckets.entry(keyword.to_string()).or_insert((0, offset + 1, Vec::new()));
            entry.0 += 1;
            if !question.is_empty() && entry.2.len() < 3 && !entry.2.iter().any(|known| known == &question) {
                entry.2.push(question.clone());
            }
        }
    }
    let mut items: Vec<(String, usize, usize, Vec<String>)> = buckets
        .into_iter()
        .filter(|(_, (count, _, _))| *count >= min_count.max(1))
        .map(|(keyword, (count, line, questions))| (keyword, count, line, questions))
        .collect();
    items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    items.truncate(RETRIEVAL_GAP_MAX_ITEMS);
    items
        .into_iter()
        .map(|(keyword, count, line, questions)| {
            let samples = if questions.is_empty() {
                String::new()
            } else {
                format!("；示例问题：{}", questions.join(" / "))
            };
            audit_issue(
                AUDIT_KIND_RETRIEVAL_GAP,
                AUDIT_SEVERITY_INFO,
                &keyword,
                format!("关键词出现 {} 次仍无知识支撑{}", count, samples),
                format!("{}:{}", RETRIEVAL_GAPS_REL, line),
            )
        })
        .collect()
}

/// 断链与歧义：复用既有 LinkIndex 的 unresolved / ambiguous 状态。
pub fn check_link_issues(index: &LinkIndex) -> Vec<AuditIssue> {
    let mut issues = Vec::new();
    for link in index.links.iter() {
        if !is_knowledge_page(&link.source_path) {
            continue;
        }
        match link.status.as_str() {
            vault_index::UNRESOLVED => issues.push(audit_issue(
                AUDIT_KIND_BROKEN_LINK,
                AUDIT_SEVERITY_WARN,
                &link.target_raw,
                "双链目标无法解析",
                format!("{}:{}", link.source_path, link.line),
            )),
            vault_index::AMBIGUOUS => issues.push(audit_issue(
                AUDIT_KIND_AMBIGUOUS_LINK,
                AUDIT_SEVERITY_WARN,
                &link.target_raw,
                format!("双链目标存在多个候选：{}", link.candidates.join(" / ")),
                format!("{}:{}", link.source_path, link.line),
            )),
            _ => {}
        }
    }
    issues
}

/// 孤立页：复用 LinkIndex 的 orphan 标记，只报告知识库页面。
pub fn check_orphan_pages(index: &LinkIndex) -> Vec<AuditIssue> {
    index
        .notes
        .iter()
        .filter(|note| is_knowledge_page(&note.relative_path) && note.orphan)
        .map(|note| {
            audit_issue(
                AUDIT_KIND_ORPHAN,
                AUDIT_SEVERITY_INFO,
                &note.relative_path,
                "页面没有被其他页面引用",
                &note.relative_path,
            )
        })
        .collect()
}

/// 超长页与其他索引构建问题；超长页复用既有 wiki_page_too_long 判定。
pub fn check_index_page_issues(index: &LinkIndex) -> Vec<AuditIssue> {
    let mut issues = Vec::new();
    for issue in &index.issues {
        if !is_knowledge_page(&issue.relative_path) {
            continue;
        }
        let kind = if issue.code == "wiki_page_too_long" {
            AUDIT_KIND_OVER_LONG
        } else {
            AUDIT_KIND_INDEX_ISSUE
        };
        let severity = if kind == AUDIT_KIND_OVER_LONG {
            AUDIT_SEVERITY_INFO
        } else {
            AUDIT_SEVERITY_WARN
        };
        issues.push(audit_issue(
            kind,
            severity,
            &issue.relative_path,
            &issue.message,
            &issue.relative_path,
        ));
    }
    if !index.complete {
        let reason = index.incomplete_reason.clone().unwrap_or_else(|| "索引快照不完整".to_string());
        issues.push(audit_issue(
            AUDIT_KIND_INDEX_ISSUE,
            AUDIT_SEVERITY_WARN,
            INDEX_REL,
            format!("链接索引构建不完整：{}", reason),
            INDEX_REL,
        ));
    }
    issues
}

fn index_target_count(index: &str) -> usize {
    index
        .lines()
        .filter(|line| line.trim_start().starts_with("- ["))
        .filter_map(link_target)
        .filter(|target| is_indexed_note_target(target))
        .count()
}

/// 索引失效：索引.md 的笔记行数与 LinkIndex 笔记数差异超过阈值。
pub fn check_index_drift(root: &Path, index: &LinkIndex, tolerance: usize) -> Vec<AuditIssue> {
    let text = fs::read_to_string(root.join(INDEX_REL)).unwrap_or_default();
    let index_lines = index_target_count(&text);
    let note_count = index
        .notes
        .iter()
        .filter(|note| is_indexed_note_target(&note.relative_path))
        .count();
    let drift = index_lines.abs_diff(note_count);
    if drift <= tolerance {
        return Vec::new();
    }
    vec![audit_issue(
        AUDIT_KIND_INDEX_DRIFT,
        AUDIT_SEVERITY_WARN,
        INDEX_REL,
        format!(
            "索引笔记行数 {} 与 LinkIndex 笔记数 {} 差异 {}，超过阈值 {}；建议重建索引",
            index_lines, note_count, drift, tolerance
        ),
        INDEX_REL,
    )]
}

/// 手动全库审计入口。
pub fn audit_vault(
    root: &Path,
    now_unix: i64,
    utc_offset_minutes: i32,
    threshold_days: i64,
) -> Result<KnowledgeAuditReport, String> {
    let index = vault_index::build_from_vault(
        root,
        None,
        vault_index::IndexBuildOptions::default(),
        now_unix.max(0) as u64,
    )?;
    let mut issues: Vec<AuditIssue> = Vec::new();
    let expired = check_stale_expiry(root, now_unix, utc_offset_minutes, threshold_days)?;
    let expired_subjects: BTreeSet<String> = expired.iter().map(|issue| issue.subject.clone()).collect();
    issues.extend(expired);
    issues.extend(check_stale_wiki_pages(
        root,
        &index,
        now_unix,
        utc_offset_minutes,
        threshold_days,
        &expired_subjects,
    ));
    issues.extend(check_no_source(&index));
    issues.extend(check_isolated_topics(&index));
    issues.extend(check_evidence_missing(root, &index));
    issues.extend(check_source_conflicts(root, &index));
    issues.extend(check_link_issues(&index));
    issues.extend(check_orphan_pages(&index));
    issues.extend(check_index_page_issues(&index));
    issues.extend(check_index_drift(root, &index, INDEX_DRIFT_TOLERANCE));
    issues.extend(check_retrieval_gaps(root, RETRIEVAL_GAP_MIN_COUNT));
    Ok(finish_report(AUDIT_TRIGGER_FULL, now_unix, issues))
}

/// 整合后关联审计：只检查本次 target 页及其一跳邻接，避免全库噪声。
pub fn audit_targets(
    root: &Path,
    targets: &[String],
    now_unix: i64,
    utc_offset_minutes: i32,
    threshold_days: i64,
) -> Result<KnowledgeAuditReport, String> {
    let index = vault_index::build_from_vault(
        root,
        None,
        vault_index::IndexBuildOptions::default(),
        now_unix.max(0) as u64,
    )?;
    let mut scope: BTreeSet<String> = targets.iter().cloned().collect();
    for link in index.links.iter().filter(|link| {
        link.status == vault_index::RESOLVED
            && (targets.contains(&link.source_path)
                || link.target_path.as_ref().is_some_and(|target| targets.contains(target)))
    }) {
        scope.insert(link.source_path.clone());
        if let Some(target) = &link.target_path {
            scope.insert(target.clone());
        }
    }
    let scoped = LinkIndex {
        notes: index
            .notes
            .iter()
            .filter(|note| scope.contains(&note.relative_path))
            .cloned()
            .collect(),
        links: index
            .links
            .iter()
            .filter(|link| scope.contains(&link.source_path))
            .cloned()
            .collect(),
        issues: index
            .issues
            .iter()
            .filter(|issue| scope.contains(&issue.relative_path))
            .cloned()
            .collect(),
        ..index
    };
    let mut issues: Vec<AuditIssue> = Vec::new();
    let expired = check_stale_expiry(root, now_unix, utc_offset_minutes, threshold_days)?;
    let expired_subjects: BTreeSet<String> = expired
        .iter()
        .filter(|issue| scope.contains(&issue.subject))
        .map(|issue| issue.subject.clone())
        .collect();
    issues.extend(expired.into_iter().filter(|issue| scope.contains(&issue.subject)));
    issues.extend(check_stale_wiki_pages(
        root,
        &scoped,
        now_unix,
        utc_offset_minutes,
        threshold_days,
        &expired_subjects,
    ));
    issues.extend(check_no_source(&scoped));
    issues.extend(check_isolated_topics(&scoped));
    issues.extend(check_evidence_missing(root, &scoped));
    issues.extend(check_source_conflicts(root, &scoped));
    issues.extend(check_link_issues(&scoped));
    issues.extend(check_orphan_pages(&scoped));
    issues.extend(check_index_page_issues(&scoped));
    Ok(finish_report(AUDIT_TRIGGER_CONSOLIDATION, now_unix, issues))
}

/// 导入后最小对账：准入成功的文件必须在索引.md 的原始资料行里，且哈希一致。
/// 索引刷新失败由既有 errors 负责；这里只补「写进去了但索引行不对」的检查。
pub fn reconcile_admitted_with_index(
    root: &Path,
    admitted: &[crate::knowledge_ingest::AdmittedRawFile],
) -> Vec<AuditIssue> {
    if admitted.is_empty() {
        return Vec::new();
    }
    let index = fs::read_to_string(root.join(INDEX_REL)).unwrap_or_default();
    let mut hashes: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for line in index.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("- [") {
            continue;
        }
        let Some(target) = link_target(trimmed) else {
            continue;
        };
        if let Some(hash) = line_sha256_from_line(trimmed) {
            hashes.entry(target).or_default().push(hash);
        }
    }
    admitted
        .iter()
        .filter_map(|file| {
            let indexed = hashes.get(&file.relative_path);
            match indexed {
                Some(indexed)
                    if indexed
                        .iter()
                        .all(|hash| hash.eq_ignore_ascii_case(&file.sha256)) =>
                {
                    None
                }
                Some(indexed) => Some(audit_issue(
                    AUDIT_KIND_INDEX_MISMATCH,
                    AUDIT_SEVERITY_WARN,
                    &file.relative_path,
                    format!("索引行 sha256 为 {}，准入文件为 {}", indexed.join(" / "), file.sha256),
                    INDEX_REL,
                )),
                None => Some(audit_issue(
                    AUDIT_KIND_INDEX_MISMATCH,
                    AUDIT_SEVERITY_WARN,
                    &file.relative_path,
                    "准入成功但索引.md 没有对应原始资料行",
                    INDEX_REL,
                )),
            }
        })
        .collect()
}

fn line_sha256_from_line(line: &str) -> Option<String> {
    line.split_once("sha256：")
        .or_else(|| line.split_once("sha256:"))
        .map(|(_, rest)| {
            rest.trim_start()
                .chars()
                .take_while(|c| c.is_ascii_hexdigit())
                .collect::<String>()
        })
        .filter(|hash| hash.len() == 64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge_governance::{GovernanceEntry, KIND_RAW_ADMISSIONS};
    use std::path::PathBuf;

    fn root(tag: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "omnidesk-quality-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        base
    }

    fn day(year: i64, month: i64, day: i64) -> i64 {
        days_from_civil(year, month, day).unwrap() * 86_400
    }

    fn seed(root: &Path) {
        crate::knowledge_ingest::init_vault(root).unwrap();
        let index = "# 知识库索引\n\n## 概念\n- [Old](概念/old.md) | date: 2020-01-01\n- [Fresh](概念/fresh.md) | date: 2026-10-20\n\n## 原始资料\n- [old.pdf](<raw/old.pdf>) | 准入时间：2020-01-01T00:00:00+00:00 | sha256:abc | 1 字节\n";
        fs::write(root.join(INDEX_REL), index).unwrap();
        let entry = GovernanceEntry {
            action: "admit".to_string(),
            subject: "raw/old.pdf".to_string(),
            sha256: "abcdef012345".to_string(),
            note: "old raw".to_string(),
        };
        knowledge_governance::append_record_at(
            root,
            KIND_RAW_ADMISSIONS,
            &entry,
            &crate::profile_rules::RulePolicy::clean(),
            day(2020, 1, 1),
            0,
        )
        .unwrap();
    }

    #[test]
    fn expiry_threshold_uses_fixed_clock_and_natural_days() {
        let root = root("expiry");
        seed(&root);
        let report = check_expiry(&root, day(2026, 11, 7), 0, 180).unwrap();
        assert_eq!(report.threshold_days, 180);
        assert!(report.expired.iter().any(|item| item.subject == "知识库/概念/old.md"));
        assert!(report.expired.iter().any(|item| item.subject == "raw/old.pdf"));
        assert!(!report.expired.iter().any(|item| item.subject == "知识库/概念/fresh.md"));
        assert!(report.index_lines >= 3);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn exactly_threshold_days_is_not_expired_but_one_more_is() {
        let root = root("boundary");
        crate::knowledge_ingest::init_vault(&root).unwrap();
        let threshold = 30;
        let today = day(2026, 11, 7);
        let exactly = today - threshold * 86_400;
        let over = today - (threshold + 1) * 86_400;
        let exactly_date = rfc3339_local(exactly, 0);
        let over_date = rfc3339_local(over, 0);
        let index = format!(
            "# 知识库索引\n\n## 概念\n- [Exactly](概念/exactly.md) | date: {}\n- [Over](概念/over.md) | date: {}\n",
            &exactly_date[..10],
            &over_date[..10]
        );
        fs::write(root.join(INDEX_REL), index).unwrap();
        let report = check_expiry(&root, today, 0, threshold).unwrap();
        assert!(!report.expired.iter().any(|item| item.subject.contains("exactly")));
        assert!(report.expired.iter().any(|item| item.subject.contains("over")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn invalid_dates_are_ignored() {
        let root = root("invalid");
        crate::knowledge_ingest::init_vault(&root).unwrap();
        let index = "# 知识库索引\n\n## 概念\n- [Bad](概念/bad.md) | date: 2026-13-40\n- [None](概念/none.md) | no-date\n";
        fs::write(root.join(INDEX_REL), index).unwrap();
        let report = check_expiry(&root, day(2026, 11, 7), 0, 30).unwrap();
        assert!(report.expired.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_config_uses_default_and_bad_config_is_error() {
        let root = root("config");
        let config_dir = root.join("config");
        let loaded = load_config(&config_dir).unwrap();
        assert_eq!(loaded.expiry_days, DEFAULT_EXPIRY_DAYS);
        fs::create_dir_all(&config_dir).unwrap();
        fs::write(
            config_dir.join(QUALITY_CONFIG_FILE),
            "{\"schema\":\"omnidesk.knowledge-quality.v1\",\"expiry_days\":0}",
        )
        .unwrap();
        assert!(load_config(&config_dir).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    fn write_note(root: &Path, relative_path: &str, content: &str) {
        let path = root.join(relative_path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn clean_index() -> String {
        "# 知识库索引\n\n## Wiki 页\n- [甲](<主题/甲.md>) | type：topic\n- [乙](<实体/乙.md>) | type：entity\n".to_string()
    }

    fn seed_clean_vault(root: &Path, now: i64) {
        crate::knowledge_ingest::init_vault(root).unwrap();
        let page = |title: &str, kind: &str, link: &str| {
            format!(
                "---\nschema: omnidesk.wiki.v1\ntype: {kind}\ntitle: {title}\nupdated: 2026-11-20\nsources: [src-aaaaaaaaaaaa]\nevidence: source\n---\n\n# {title}\n\n[[{link}]]\n"
            )
        };
        write_note(root, "知识库/主题/甲.md", &page("甲", "topic", "乙"));
        write_note(root, "知识库/实体/乙.md", &page("乙", "entity", "甲"));
        fs::write(root.join(INDEX_REL), clean_index()).unwrap();
        let _ = now;
    }

    fn seed_problem_vault(root: &Path) {
        crate::knowledge_ingest::init_vault(root).unwrap();
        write_note(
            root,
            "知识库/概念/无来源.md",
            "---\ndate: 2020-01-01\n---\n\n# 无来源\n\n旧卡没有 sources。\n",
        );
        write_note(
            root,
            "知识库/主题/孤立主题.md",
            "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 孤立主题\nupdated: 2026-11-20\nsources: [src-bbbbbbbbbbbb]\nevidence: source\n---\n\n# 孤立主题\n\n没有入链也没有出链。\n",
        );
        write_note(
            root,
            "知识库/主题/冲突页.md",
            "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 冲突页\nupdated: 2026-11-20\nsources: [src-cccccccccccc]\nevidence: source\n---\n\n# 冲突页\n\n## 不同观点\n- CONFLICT：甲来源说一，乙来源说二。\n",
        );
        write_note(
            root,
            "知识库/主题/新页.md",
            "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 新页\nupdated: 2026-11-20\nsources: [src-dddddddddddd]\n---\n\n# 新页\n\n[[不存在]] 与 [[重复]]\n",
        );
        write_note(
            root,
            "知识库/主题/重复.md",
            "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 重复一\nupdated: 2026-11-20\nsources: [src-eeeeeeeeeeee]\nevidence: source\n---\n\n# 重复一\n",
        );
        write_note(
            root,
            "知识库/实体/重复.md",
            "---\nschema: omnidesk.wiki.v1\ntype: entity\ntitle: 重复二\nupdated: 2026-11-20\nsources: [src-ffffffffffff]\nevidence: source\n---\n\n# 重复二\n",
        );
        let mut long_page = "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 超长\nupdated: 2026-11-20\nsources: [src-gggggggggggg]\nevidence: source\n---\n\n# 超长\n\n".to_string();
        for index in 0..1_300 {
            long_page.push_str(&format!("- 第 {} 行。\n", index));
        }
        write_note(root, "知识库/主题/超长.md", &long_page);
        let gap_dir = root.join("知识库/.history");
        fs::create_dir_all(&gap_dir).unwrap();
        fs::write(
            gap_dir.join("retrieval-gaps.jsonl"),
            "{\"at\":\"2026-12-01T10:00:00+08:00\",\"question\":\"火星基地要求？\",\"keywords\":[\"火星基地\"],\"tried_paths\":[]}\n{\"at\":\"2026-12-01T10:01:00+08:00\",\"question\":\"火星基地频次？\",\"keywords\":[\"火星基地\"],\"tried_paths\":[]}\n",
        )
        .unwrap();
    }

    #[test]
    fn no_source_and_isolated_topic_are_detected_without_false_positives() {
        let clean = root("audit-page-kinds");
        seed_clean_vault(&clean, day(2026, 12, 1));
        let index = crate::vault_index::build_from_vault(
            &clean,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        assert!(check_no_source(&index).is_empty());
        assert!(check_isolated_topics(&index).is_empty());
        let problem = root("audit-page-kinds-problem");
        seed_problem_vault(&problem);
        let problem_index = crate::vault_index::build_from_vault(
            &problem,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        assert!(check_no_source(&problem_index).iter().any(|issue| issue.subject == "知识库/概念/无来源.md"));
        assert!(check_isolated_topics(&problem_index).iter().any(|issue| issue.subject == "知识库/主题/孤立主题.md"));
        let _ = fs::remove_dir_all(&clean);
        let _ = fs::remove_dir_all(&problem);
    }

    #[test]
    fn stale_wiki_page_uses_updated_then_date_then_mtime() {
        let clean = root("audit-stale");
        seed_clean_vault(&clean, day(2026, 12, 1));
        let stale = root("audit-stale-extra");
        crate::knowledge_ingest::init_vault(&stale).unwrap();
        write_note(&stale, "知识库/主题/旧页.md", "---\ntype: topic\nupdated: 2020-01-01\nsources: [src-x]\nevidence: source\n---\n\n# 旧页\n");
        write_note(&stale, "知识库/主题/日期回退.md", "---\ntype: topic\ndate: 2020-02-02\nsources: [src-y]\nevidence: source\n---\n\n# 日期回退\n");
        let index = crate::vault_index::build_from_vault(
            &stale,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        let issues = check_stale_wiki_pages(
            &stale,
            &index,
            day(2026, 12, 1),
            0,
            DEFAULT_EXPIRY_DAYS,
            &BTreeSet::new(),
        );
        assert!(issues.iter().any(|issue| issue.subject == "知识库/主题/旧页.md" && issue.detail.contains("2020-01-01")));
        assert!(issues.iter().any(|issue| issue.subject == "知识库/主题/日期回退.md" && issue.detail.contains("2020-02-02")));
        let clean_index = crate::vault_index::build_from_vault(
            &clean,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        assert!(check_stale_wiki_pages(&clean, &clean_index, day(2026, 12, 1), 0, DEFAULT_EXPIRY_DAYS, &BTreeSet::new()).is_empty());
        let _ = fs::remove_dir_all(&clean);
        let _ = fs::remove_dir_all(&stale);
    }

    #[test]
    fn stale_expiry_wrapper_keeps_existing_index_and_raw_check() {
        let root = root("audit-expiry-wrapper");
        seed(&root);
        let issues = check_stale_expiry(&root, day(2026, 11, 7), 0, 180).unwrap();
        assert!(issues.iter().any(|issue| issue.kind == AUDIT_KIND_STALE && issue.subject == "知识库/概念/old.md"));
        assert!(issues.iter().any(|issue| issue.kind == AUDIT_KIND_STALE && issue.subject == "raw/old.pdf"));
        assert!(!issues.iter().any(|issue| issue.subject == "知识库/概念/fresh.md"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn evidence_missing_and_conflict_marker_are_detected() {
        let root = root("audit-evidence-conflict");
        seed_problem_vault(&root);
        let index = crate::vault_index::build_from_vault(
            &root,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        let evidence = check_evidence_missing(&root, &index);
        assert!(evidence.iter().any(|issue| issue.subject == "知识库/主题/新页.md"));
        assert!(!evidence.iter().any(|issue| issue.subject == "知识库/概念/无来源.md"));
        let conflicts = check_source_conflicts(&root, &index);
        assert!(conflicts.iter().any(|issue| issue.subject == "知识库/主题/冲突页.md" && issue.location.contains(":")));
        assert_eq!(conflicts.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn retrieval_gaps_aggregate_keywords_by_frequency() {
        let root = root("audit-gaps");
        crate::knowledge_ingest::init_vault(&root).unwrap();
        let gap_dir = root.join("知识库/.history");
        fs::create_dir_all(&gap_dir).unwrap();
        fs::write(
            gap_dir.join("retrieval-gaps.jsonl"),
            "{\"question\":\"甲？\",\"keywords\":[\"火星基地\",\"冷门词\"]}\n{\"question\":\"乙？\",\"keywords\":[\"火星基地\"]}\nnot-json\n",
        )
        .unwrap();
        let issues = check_retrieval_gaps(&root, 2);
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].subject, "火星基地");
        assert!(issues[0].detail.contains("2 次"));
        assert!(check_retrieval_gaps(&root, 1).iter().any(|issue| issue.subject == "冷门词"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn broken_ambiguous_orphan_and_overlong_issues_aggregate() {
        let root = root("audit-link-kinds");
        seed_problem_vault(&root);
        let index = crate::vault_index::build_from_vault(
            &root,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        let links = check_link_issues(&index);
        assert!(links.iter().any(|issue| issue.kind == AUDIT_KIND_BROKEN_LINK));
        assert!(links.iter().any(|issue| issue.kind == AUDIT_KIND_AMBIGUOUS_LINK));
        let orphans = check_orphan_pages(&index);
        assert!(orphans.iter().any(|issue| issue.subject == "知识库/主题/孤立主题.md"));
        let pages = check_index_page_issues(&index);
        assert!(pages.iter().any(|issue| issue.kind == AUDIT_KIND_OVER_LONG && issue.subject == "知识库/主题/超长.md"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn index_drift_is_silent_within_tolerance_and_flags_beyond() {
        let root = root("audit-drift");
        seed_clean_vault(&root, day(2026, 12, 1));
        let index = crate::vault_index::build_from_vault(
            &root,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        assert!(check_index_drift(&root, &index, INDEX_DRIFT_TOLERANCE).is_empty());
        for offset in 0..7 {
            write_note(&root, &format!("知识库/主题/未入索引{offset}.md"), &format!("# 未入索引 {offset}\n"));
        }
        let drifted = crate::vault_index::build_from_vault(
            &root,
            None,
            crate::vault_index::IndexBuildOptions::default(),
            day(2026, 12, 1) as u64,
        )
        .unwrap();
        assert_eq!(check_index_drift(&root, &drifted, INDEX_DRIFT_TOLERANCE).len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ingest_reconciliation_flags_missing_and_wrong_hash_rows() {
        let root = root("audit-ingest-reconcile");
        crate::knowledge_ingest::init_vault(&root).unwrap();
        let hash = "a".repeat(64);
        let other = "b".repeat(64);
        let index = format!(
            "# 知识库索引\n\n## 原始资料\n- [甲.pdf](<raw/甲.pdf>) | sha256：{} | 1 字节\n",
            other
        );
        fs::write(root.join(INDEX_REL), index).unwrap();
        let admitted = vec![
            crate::knowledge_ingest::AdmittedRawFile {
                original_name: "甲.pdf".to_string(),
                relative_path: "raw/甲.pdf".to_string(),
                sha256: hash.clone(),
                bytes: 1,
                renamed: false,
                source_id: String::new(),
                replaces: None,
                extracted_chars: 0,
                empty_document: false,
                parse_status: String::new(),
            },
            crate::knowledge_ingest::AdmittedRawFile {
                original_name: "乙.pdf".to_string(),
                relative_path: "raw/乙.pdf".to_string(),
                sha256: hash,
                bytes: 1,
                renamed: false,
                source_id: String::new(),
                replaces: None,
                extracted_chars: 0,
                empty_document: false,
                parse_status: String::new(),
            },
        ];
        let issues = reconcile_admitted_with_index(&root, &admitted);
        assert_eq!(issues.len(), 2);
        assert!(issues.iter().all(|issue| issue.kind == AUDIT_KIND_INDEX_MISMATCH));
        assert!(issues.iter().any(|issue| issue.subject == "raw/乙.pdf"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn audit_counts_group_by_kind_and_clean_vault_is_empty() {
        let clean = root("audit-clean");
        seed_clean_vault(&clean, day(2026, 12, 1));
        let report = audit_vault(&clean, day(2026, 12, 1), 0, DEFAULT_EXPIRY_DAYS).unwrap();
        assert!(report.issues.is_empty(), "{:?}", report.issues);
        assert!(report.counts.is_empty());
        assert_eq!(report.trigger, AUDIT_TRIGGER_FULL);

        let problem = root("audit-problem");
        seed_problem_vault(&problem);
        let problem_report = audit_vault(&problem, day(2026, 12, 1), 0, DEFAULT_EXPIRY_DAYS).unwrap();
        for kind in [
            AUDIT_KIND_NO_SOURCE,
            AUDIT_KIND_TOPIC_ISOLATED,
            AUDIT_KIND_STALE,
            AUDIT_KIND_EVIDENCE_MISSING,
            AUDIT_KIND_SOURCE_CONFLICT,
            AUDIT_KIND_RETRIEVAL_GAP,
            AUDIT_KIND_BROKEN_LINK,
            AUDIT_KIND_AMBIGUOUS_LINK,
            AUDIT_KIND_ORPHAN,
            AUDIT_KIND_OVER_LONG,
            AUDIT_KIND_INDEX_DRIFT,
        ] {
            assert!(problem_report.counts.get(kind).copied().unwrap_or(0) >= 1, "missing {kind}");
        }
        assert_eq!(
            problem_report.issues.len(),
            problem_report.counts.values().sum::<usize>()
        );
        let _ = fs::remove_dir_all(&clean);
        let _ = fs::remove_dir_all(&problem);
    }

    #[test]
    fn audit_targets_only_checks_target_and_one_hop_neighbors() {
        let root = root("audit-scope");
        crate::knowledge_ingest::init_vault(&root).unwrap();
        write_note(&root, "知识库/主题/甲.md", "---\ntype: topic\nupdated: 2026-11-20\nsources: [src-a]\nevidence: source\n---\n\n[[乙]]\n");
        write_note(&root, "知识库/实体/乙.md", "---\ntype: entity\nupdated: 2026-11-20\nsources: [src-b]\nevidence: source\n---\n\n[[甲]]\n");
        write_note(&root, "知识库/主题/局外.md", "---\ntype: topic\nupdated: 2026-11-20\n---\n\nCONFLICT：局外冲突\n");
        let report = audit_targets(
            &root,
            &["知识库/主题/甲.md".to_string()],
            day(2026, 12, 1),
            0,
            DEFAULT_EXPIRY_DAYS,
        )
        .unwrap();
        assert!(!report.issues.iter().any(|issue| issue.subject == "知识库/主题/局外.md"));
        assert!(!report.issues.iter().any(|issue| issue.kind == AUDIT_KIND_INDEX_DRIFT));
        assert!(!report.issues.iter().any(|issue| issue.kind == AUDIT_KIND_RETRIEVAL_GAP));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn audit_e2e_summary() {
        let clean = root("audit-e2e-clean");
        seed_clean_vault(&clean, day(2026, 12, 1));
        let clean_report = audit_vault(&clean, day(2026, 12, 1), 0, DEFAULT_EXPIRY_DAYS).unwrap();
        let problem = root("audit-e2e-problem");
        seed_problem_vault(&problem);
        let problem_report = audit_vault(&problem, day(2026, 12, 1), 0, DEFAULT_EXPIRY_DAYS).unwrap();
        let summary = serde_json::json!({
            "problem_root": problem.display().to_string(),
            "clean_root": clean.display().to_string(),
            "problem": problem_report,
            "clean": clean_report,
        });
        if let Ok(path) = std::env::var("OMNIDESK_AUDIT_E2E_OUT") {
            fs::write(path, serde_json::to_string_pretty(&summary).unwrap()).unwrap();
            let _ = fs::remove_dir_all(&clean);
            let _ = fs::remove_dir_all(&problem);
        } else {
            let _ = fs::remove_dir_all(&clean);
            let _ = fs::remove_dir_all(&problem);
        }
    }
}
