//! 分章节写作 IPC（OD-WT-607）。
//!
//! 照 606 writing_outline 模式：宿主组提示词（确认大纲该节 + 该章素材 +
//! 知识正文节选 + 上下章摘要），模型调用仍在界面侧；模型输出只是候选，
//! 由本模块做宿主校验，用户经 confirm 才写入正文与引用记录。
//!
//! 正文.md 仍只走 602 document_store::save_with_snapshot 唯一写入口；每次
//! 章节确认都保留完整正文版本快照。未确认章节不写占位，全文组合时才显式
//! 标注「（本章待写作）」，避免把占位当成已确认内容。
//!
//! 证据等级：源码事实 + 模块内 cargo test。

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::document_store::{self, SnapshotSpec, VersionScope, VersionSource};
use crate::material_store::{self, WritingMaterial, REVIEW_CONFIRMED};
use crate::writing_outline::{self, OutlineSection, WritingOutline};
use crate::writing_records::{self, CitationDraft, CitationSourceKind};
use crate::writing_store::{self, WritingTask};

/// material-writing Skill 四分法，顺序固定，供提示词与校验共用。
pub const SEGMENT_KINDS: &[&str] = &["事实", "分析", "判断", "建议"];
/// 修订指令类型白名单。
pub const REVISE_KINDS: &[&str] = &["精简", "扩展", "语气", "术语统一", "消除重复"];
/// 未确认章节在全文组合中的显式占位。
pub const SECTION_PLACEHOLDER: &str = "（本章待写作）";

pub const MAX_CONTENT_CHARS: usize = 60_000;
pub const MAX_CITATIONS: usize = 200;
pub const MAX_SEGMENTS: usize = 400;
pub const MAX_SOURCE_ID_CHARS: usize = 200;
pub const MAX_QUOTE_CHARS: usize = 20_000;
pub const MAX_SEGMENT_TEXT_CHARS: usize = 20_000;
pub const MAX_NOTE_CHARS: usize = 200;
pub const MAX_INSTRUCTION_CHARS: usize = 500;
pub const MAX_PROMPT_MATERIAL_CHARS: usize = 2_000;
/// 单条素材正文进入章节提示词的字数上限（长素材按章节关键词选段）。
pub const MAX_SECTION_MATERIAL_CHARS: usize = 4_000;
/// 单条知识正文进入提示词的字数上限。
pub const MAX_PROMPT_KNOWLEDGE_CHARS: usize = 3_000;
/// 一次提示词内所有知识正文合计的字数上限。
pub const MAX_PROMPT_KNOWLEDGE_TOTAL_CHARS: usize = 15_000;
pub const MAX_PROMPT_QUOTE_CHARS: usize = 300;
pub const MAX_SUMMARY_CHARS: usize = 200;

/// 章节稿引用：来源只允许任务已选素材或知识。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SectionCitation {
    pub source_kind: CitationSourceKind,
    pub source_id: String,
    pub quote: String,
}

/// 四分法标注。kind 由宿主按白名单校验，避免模型自造标签。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SectionSegment {
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub quote: Option<String>,
}

/// 章节稿候选。字段名直接作为模型输出契约。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SectionDraft {
    pub section_no: u32,
    pub content: String,
    #[serde(default)]
    pub citations: Vec<SectionCitation>,
    #[serde(default)]
    pub segments: Vec<SectionSegment>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SectionGenerateRequest {
    pub writing_id: String,
    pub section_no: u32,
}

/// 生成提示词回执。本命令不写任何文件。
#[derive(Debug, Clone, Serialize)]
pub struct WritingSectionPrompt {
    pub prompt: String,
    pub section_no: u32,
    pub heading: String,
    pub material_count: usize,
    pub knowledge_count: usize,
    pub previous_summary: String,
    pub next_summary: String,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SectionConfirmRequest {
    pub writing_id: String,
    pub draft: SectionDraft,
    #[serde(default)]
    pub note: Option<String>,
    /// 界面预览过的 AI 原稿（纯正文）；提供时先以 VersionSource::Ai 保存快照。
    #[serde(default)]
    pub ai_draft_text: Option<String>,
}

/// 章节确认/读取回执。
#[derive(Debug, Clone, Serialize)]
pub struct WritingSectionState {
    pub writing_id: String,
    pub section_no: u32,
    pub heading: String,
    pub content: Option<String>,
    pub confirmed: bool,
    pub status: String,
    pub version: u64,
    pub updated_at: String,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct WritingSectionConfirmed {
    pub writing_id: String,
    pub section_no: u32,
    pub heading: String,
    pub content: String,
    pub status: String,
    pub version: u64,
    pub updated_at: String,
    pub citations_added: usize,
    pub all_sections_confirmed: bool,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SectionReviseRequest {
    pub writing_id: String,
    pub section_no: u32,
    #[serde(default)]
    pub paragraph_no: Option<u32>,
    pub instruction_kind: String,
    #[serde(default)]
    pub instruction: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct WritingSectionRevisePrompt {
    pub prompt: String,
    pub section_no: u32,
    pub heading: String,
    pub paragraph_no: Option<u32>,
    pub instruction_kind: String,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}

fn normalize_ids(values: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for value in values {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn normalized_text(value: &str) -> String {
    value.chars().filter(|c| !c.is_whitespace()).collect()
}

fn clip_chars(value: &str, limit: usize) -> String {
    let chars: Vec<char> = value.trim().chars().collect();
    if chars.len() <= limit {
        return chars.iter().collect();
    }
    let mut out: String = chars[..limit].iter().collect();
    out.push('…');
    out
}

fn find_section<'a>(
    outline: &'a WritingOutline,
    section_no: u32,
) -> Result<&'a OutlineSection, String> {
    outline
        .sections
        .iter()
        .find(|section| section.no == section_no)
        .ok_or_else(|| format!("大纲中没有第 {section_no} 章。"))
}

fn validate_note(note: Option<&str>) -> Result<Option<String>, String> {
    let Some(note) = note else { return Ok(None) };
    let trimmed = note.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_NOTE_CHARS {
        return Err(format!("章节确认说明最多 {MAX_NOTE_CHARS} 字。"));
    }
    if trimmed.chars().any(char::is_control) {
        return Err("章节确认说明含控制字符。".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_source_id(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("引用来源编号不能为空。".to_string());
    }
    if trimmed.chars().count() > MAX_SOURCE_ID_CHARS {
        return Err(format!("引用来源编号最多 {MAX_SOURCE_ID_CHARS} 字符。"));
    }
    if trimmed.chars().any(char::is_control) {
        return Err("引用来源编号含控制字符。".to_string());
    }
    Ok(trimmed.to_string())
}

fn validate_quote(value: &str, field: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{field}不能为空。"));
    }
    if trimmed.chars().count() > MAX_QUOTE_CHARS {
        return Err(format!("{field}最多 {MAX_QUOTE_CHARS} 字符。"));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(format!("{field}含控制字符。"));
    }
    Ok(trimmed.to_string())
}

fn validate_segment_kind(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if !SEGMENT_KINDS.contains(&trimmed) {
        return Err(format!(
            "四分法标注类型「{trimmed}」不在允许范围（{}）。",
            SEGMENT_KINDS.join(" / ")
        ));
    }
    Ok(trimmed.to_string())
}

/// 宿主校验并规范化章节稿。
///
/// 关键防线：正文不能是引用原文的拼接；引用来源必须存在于任务已选集合；
/// 四分法标签只允许白名单；正文不得夹带 Markdown 一级/二级标题，以免破坏
/// 正文.md 的章节定位。
pub fn validate_section_draft(
    draft: &SectionDraft,
    task: &WritingTask,
    outline: &WritingOutline,
) -> Result<SectionDraft, String> {
    let section = find_section(outline, draft.section_no)?;
    let content = draft.content.trim();
    if content.is_empty() {
        return Err(format!("第 {} 章正文不能为空。", draft.section_no));
    }
    if content.chars().count() > MAX_CONTENT_CHARS {
        return Err(format!("章节正文最多 {MAX_CONTENT_CHARS} 字符。"));
    }
    if content.chars().any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t') {
        return Err("章节正文含不允许的控制字符。".to_string());
    }
    for line in content.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with('#') {
            return Err(
                "章节正文不得包含 Markdown 标题行；章节标题由大纲固定。".to_string(),
            );
        }
    }
    if draft.citations.len() > MAX_CITATIONS {
        return Err(format!("单章引用最多 {MAX_CITATIONS} 条。"));
    }
    if draft.segments.len() > MAX_SEGMENTS {
        return Err(format!("单章四分法标注最多 {MAX_SEGMENTS} 条。"));
    }
    let mut citations = Vec::with_capacity(draft.citations.len());
    let mut quote_join = String::new();
    let mut quote_values: Vec<String> = Vec::new();
    for (index, citation) in draft.citations.iter().enumerate() {
        let source_id = validate_source_id(&citation.source_id)
            .map_err(|e| format!("citations[{index}].source_id：{e}"))?;
        let quote = validate_quote(&citation.quote, "引用原文")?;
        match citation.source_kind {
            CitationSourceKind::Material => {
                if !task
                    .selected_material_ids
                    .iter()
                    .any(|value| value == &source_id)
                {
                    return Err(format!(
                        "citations[{index}] 引用了未加入素材包的素材编号：{source_id}"
                    ));
                }
            }
            CitationSourceKind::Knowledge => {
                if !task
                    .selected_knowledge_ids
                    .iter()
                    .any(|value| value == &source_id)
                {
                    return Err(format!(
                        "citations[{index}] 引用了未加入素材包的知识编号：{source_id}"
                    ));
                }
            }
        }
        quote_values.push(quote.clone());
        quote_join.push_str(&quote);
        citations.push(SectionCitation {
            source_kind: citation.source_kind,
            source_id,
            quote,
        });
    }
    let mut segments = Vec::with_capacity(draft.segments.len());
    for (index, segment) in draft.segments.iter().enumerate() {
        let kind = validate_segment_kind(&segment.kind)
            .map_err(|e| format!("segments[{index}].kind：{e}"))?;
        let text = segment.text.trim();
        if text.is_empty() {
            return Err(format!("segments[{index}].text 不能为空。"));
        }
        if text.chars().count() > MAX_SEGMENT_TEXT_CHARS {
            return Err(format!(
                "segments[{index}].text 最多 {MAX_SEGMENT_TEXT_CHARS} 字符。"
            ));
        }
        if text.chars().any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t') {
            return Err(format!("segments[{index}].text 含控制字符。"));
        }
        let quote = match segment.quote.as_deref() {
            Some(value) if !value.trim().is_empty() => {
                let quote = validate_quote(value, "标注引用")?;
                quote_values.push(quote.clone());
                quote_join.push_str(&quote);
                Some(quote)
            }
            _ => None,
        };
        segments.push(SectionSegment {
            kind,
            text: text.to_string(),
            quote,
        });
    }
    let content_normalized = normalized_text(content);
    let single_quote_copy = quote_values
        .iter()
        .any(|quote| content_normalized == normalized_text(quote));
    if single_quote_copy
        || (!quote_join.is_empty() && content_normalized == normalized_text(&quote_join))
    {
        return Err(
            "章节正文只是引用原文的拼接，没有形成自己的表述；请改写后再确认。".to_string(),
        );
    }
    Ok(SectionDraft {
        section_no: section.no,
        content: content.to_string(),
        citations,
        segments,
    })
}

/// 校验模型输出的章节稿 JSON。允许 Markdown 代码块包裹；失败不落盘。
pub fn parse_section_draft_json(
    result_text: &str,
    task: &WritingTask,
    outline: &WritingOutline,
) -> Result<SectionDraft, String> {
    let text = result_text.trim();
    if text.is_empty() {
        return Err("章节稿生成结果为空。".to_string());
    }
    let value = crate::knowledge_ingest::parse_result_text(text)
        .map_err(|e| format!("章节稿生成结果不是合法 JSON：{e}"))?;
    let raw: SectionDraft = serde_json::from_value(value)
        .map_err(|e| format!("章节稿生成结果不符合约定结构：{e}"))?;
    validate_section_draft(&raw, task, outline)
}

pub(crate) fn parse_body_sections(body: &str) -> Result<BTreeMap<u32, String>, String> {
    let mut sections = BTreeMap::new();
    let mut current: Option<(u32, Vec<String>)> = None;
    let mut saw_title = false;
    for raw_line in body.lines() {
        let line = raw_line.trim_end();
        if let Some(rest) = line.trim_start().strip_prefix("## ") {
            if let Some((no, lines)) = current.take() {
                let content = lines.join("\n").trim().to_string();
                if sections.insert(no, content).is_some() {
                    return Err(format!("正文.md 中章节 {no} 重复出现。"));
                }
            }
            let (no_text, _heading) = rest
                .split_once(". ")
                .ok_or_else(|| format!("正文.md 章节标题格式不正确：{line}"))?;
            let no: u32 = no_text
                .trim()
                .parse()
                .map_err(|_| format!("正文.md 章节编号不是正整数：{no_text}"))?;
            current = Some((no, Vec::new()));
            continue;
        }
        if line.trim_start().starts_with("# ") {
            if current.is_none() && !saw_title {
                saw_title = true;
                continue;
            }
            return Err("正文.md 出现大纲章节之外的标题行。".to_string());
        }
        if let Some((_, lines)) = current.as_mut() {
            lines.push(line.to_string());
        }
    }
    if let Some((no, lines)) = current.take() {
        if sections.insert(no, lines.join("\n").trim().to_string()).is_some() {
            return Err(format!("正文.md 中章节 {no} 重复出现。"));
        }
    }
    Ok(sections)
}

fn render_section_heading(section: &OutlineSection) -> String {
    format!("## {}. {}", section.no, section.heading.trim())
}

/// 把已确认章节按大纲顺序渲染为正文.md。未确认章节不写入文件。
pub(crate) fn render_body(outline: &WritingOutline, sections: &BTreeMap<u32, String>) -> String {
    let mut out = format!("# {}\n", outline.title.trim());
    for section in &outline.sections {
        let Some(content) = sections.get(&section.no) else {
            continue;
        };
        if content.trim().is_empty() {
            continue;
        }
        let _ = writeln!(out);
        let _ = writeln!(out, "{}", render_section_heading(section));
        let _ = writeln!(out);
        let _ = writeln!(out, "{}", content.trim());
    }
    out.trim_end().to_string()
}

/// 全文组合：按大纲顺序拼接已确认章节，未确认章节显式占位。
pub fn compose_full_text(outline: &WritingOutline, body: Option<&str>) -> String {
    let sections = body
        .map(parse_body_sections)
        .and_then(|result| result.ok())
        .unwrap_or_default();
    let mut out = format!("# {}\n", outline.title.trim());
    for section in &outline.sections {
        let _ = writeln!(out);
        let _ = writeln!(out, "{}", render_section_heading(section));
        let _ = writeln!(out);
        let content = sections
            .get(&section.no)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or(SECTION_PLACEHOLDER);
        let _ = writeln!(out, "{content}");
    }
    out.trim_end().to_string()
}

/// 读取并组合全文，供 613 导出与 609 核验调用。
pub fn compose_full_text_for(root: &Path, writing_id: &str) -> Result<String, String> {
    let writing_id = writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    let outline = writing_outline::read_confirmed_outline(root, writing_id)?.outline;
    let body = document_store::read_body(root, writing_id)?;
    if let Some(body) = body.as_deref() {
        parse_body_sections(body)?;
    }
    Ok(compose_full_text(&outline, body.as_deref()))
}

fn section_paragraphs(content: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let normalized = content.replace("\r\n", "\n");
    for line in normalized.lines() {
        if line.trim().is_empty() {
            if !current.is_empty() {
                out.push(current.join("\n").trim().to_string());
                current.clear();
            }
            continue;
        }
        current.push(line);
    }
    if !current.is_empty() {
        out.push(current.join("\n").trim().to_string());
    }
    out.into_iter().filter(|value| !value.is_empty()).collect()
}

fn paragraph_for_quote(content: &str, quote: &str) -> u32 {
    let normalized_quote = normalized_text(quote);
    section_paragraphs(content)
        .iter()
        .position(|paragraph| {
            let normalized = normalized_text(paragraph);
            normalized.contains(&normalized_quote)
        })
        .map(|index| index as u32 + 1)
        .unwrap_or(1)
}

fn section_summary(
    outline: &WritingOutline,
    sections: &BTreeMap<u32, String>,
    index: isize,
) -> String {
    if index < 0 || index as usize >= outline.sections.len() {
        return "（无）".to_string();
    }
    let section = &outline.sections[index as usize];
    match sections.get(&section.no) {
        Some(content) if !content.trim().is_empty() => format!(
            "{}：{}",
            section.heading.trim(),
            clip_chars(content, MAX_SUMMARY_CHARS)
        ),
        _ => format!(
            "{}（尚未写作；大纲重点：{}）",
            section.heading.trim(),
            clip_chars(&section.focus, MAX_SUMMARY_CHARS)
        ),
    }
}

/// 可注入提示词的知识条目正文。
///
/// `body` 已去掉 frontmatter；`updated_at` 取 frontmatter 的 `updated_at` 或
/// `date` 一行，取不到时为 None（提示词标注「时效未知」）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeSource {
    pub id: String,
    pub relative_path: String,
    pub body: String,
    pub updated_at: Option<String>,
}

/// 一条知识正文的选段结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeExcerpt {
    pub text: String,
    /// true = 只选入部分段落，或末尾被预算截断。
    pub excerpted: bool,
}

/// 从知识文件原文构建注入源：分离 frontmatter 正文并读取更新时间。
pub fn knowledge_source_from_content(id: &str, content: &str) -> KnowledgeSource {
    let (body, updated_at) = split_knowledge_frontmatter(content);
    KnowledgeSource {
        id: id.to_string(),
        relative_path: id.to_string(),
        body,
        updated_at,
    }
}

/// 只读读取已选知识条目；读取失败或文件不存在的条目直接跳过，由提示词回退为编号。
pub fn load_knowledge_sources(vault_root: &Path, ids: &[String]) -> Vec<KnowledgeSource> {
    let mut sources = Vec::new();
    for id in ids {
        if let Ok(note) = crate::knowledge_vault::read_vault_note(vault_root, id) {
            let mut source = knowledge_source_from_content(id, &note.content);
            source.relative_path = note.relative_path;
            sources.push(source);
        }
    }
    sources
}

/// frontmatter 与正文分离。只认首行 `---` 的闭围栏写法，未闭合时按无 frontmatter 处理。
fn split_knowledge_frontmatter(content: &str) -> (String, Option<String>) {
    let normalized = content.replace("\r\n", "\n");
    let mut lines = normalized.lines();
    let Some(first) = lines.next() else {
        return (String::new(), None);
    };
    if first.trim_start_matches('\u{feff}').trim() != "---" {
        return (normalized, None);
    }
    let mut updated_at: Option<String> = None;
    let mut date: Option<String> = None;
    let mut close_line: Option<usize> = None;
    for (index, line) in normalized.lines().enumerate().skip(1) {
        if line.trim() == "---" {
            close_line = Some(index);
            break;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        if key != "updated_at" && key != "date" {
            continue;
        }
        let value = value.trim().trim_matches('"').trim_matches('\'').trim();
        if value.is_empty() || value == "null" || value == "~" {
            continue;
        }
        if key == "updated_at" {
            if updated_at.is_none() {
                updated_at = Some(value.to_string());
            }
        } else if date.is_none() {
            date = Some(value.to_string());
        }
    }
    let Some(close_line) = close_line else {
        return (normalized, None);
    };
    let body = normalized
        .lines()
        .skip(close_line + 1)
        .collect::<Vec<_>>()
        .join("\n");
    (body, updated_at.or(date))
}

/// 关键词拆成可做字面子串匹配的词项：整词、按标点/空白切出的块，以及较长块的二字窗。
fn knowledge_terms(keywords: &[String]) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for keyword in keywords {
        let trimmed = keyword.trim();
        if trimmed.is_empty() {
            continue;
        }
        let chunks = std::iter::once(trimmed).chain(trimmed.split(|c: char| !c.is_alphanumeric()));
        for chunk in chunks {
            let chars: Vec<char> = chunk.trim().chars().collect();
            if chars.len() < 2 {
                continue;
            }
            let whole: String = chars.iter().collect();
            let whole_lower = whole.to_lowercase();
            if seen.insert(whole_lower.clone()) {
                terms.push(whole_lower);
            }
            if chars.len() >= 3 {
                for window in chars.windows(2) {
                    let term: String = window.iter().collect();
                    let term_lower = term.to_lowercase();
                    if seen.insert(term_lower.clone()) {
                        terms.push(term_lower);
                    }
                }
            }
        }
    }
    terms
}

fn knowledge_paragraph_score(paragraph: &str, terms: &[String]) -> usize {
    let lower = paragraph.to_lowercase();
    terms
        .iter()
        .filter(|term| lower.contains(term.as_str()))
        .map(|term| term.chars().count())
        .sum()
}

/// 按关键词对知识正文做空行分段选段：命中段落按得分取用，累计不超过 `budget` 字。
///
/// 没有任何命中段落时返回 None，由调用方回退为只列编号。
pub fn select_knowledge_excerpt(
    body: &str,
    keywords: &[String],
    budget: usize,
) -> Option<KnowledgeExcerpt> {
    let terms = knowledge_terms(keywords);
    if budget == 0 || terms.is_empty() {
        return None;
    }
    let paragraphs = section_paragraphs(body);
    if paragraphs.is_empty() {
        return None;
    }
    let mut scored: Vec<(usize, usize)> = paragraphs
        .iter()
        .enumerate()
        .filter_map(|(index, paragraph)| {
            let score = knowledge_paragraph_score(paragraph, &terms);
            (score > 0).then_some((index, score))
        })
        .collect();
    if scored.is_empty() {
        return None;
    }
    scored.sort_by(|left, right| right.1.cmp(&left.1).then(left.0.cmp(&right.0)));

    let mut picked: Vec<usize> = Vec::new();
    let mut remaining = budget;
    for (index, _) in &scored {
        if remaining == 0 {
            break;
        }
        let separator = if picked.is_empty() { 0 } else { 2 };
        if separator >= remaining {
            break;
        }
        picked.push(*index);
        remaining -= separator;
        let chars = paragraphs[*index].chars().count();
        if chars >= remaining {
            break;
        }
        remaining -= chars;
    }
    picked.sort_unstable();
    let (text, truncated) = join_knowledge_paragraphs(&paragraphs, &picked, budget);
    Some(KnowledgeExcerpt {
        excerpted: truncated || picked.len() < paragraphs.len(),
        text,
    })
}

fn join_knowledge_paragraphs(
    paragraphs: &[String],
    indices: &[usize],
    budget: usize,
) -> (String, bool) {
    let mut out = String::new();
    let mut remaining = budget;
    let mut truncated = false;
    for (position, index) in indices.iter().enumerate() {
        let separator = if position == 0 { 0 } else { 2 };
        if separator >= remaining {
            truncated = true;
            break;
        }
        remaining -= separator;
        if separator > 0 {
            out.push_str("\n\n");
        }
        let paragraph = &paragraphs[*index];
        let chars = paragraph.chars().count();
        if chars <= remaining {
            out.push_str(paragraph);
            remaining -= chars;
        } else {
            out.extend(paragraph.chars().take(remaining));
            truncated = true;
            break;
        }
    }
    (out.trim_end().to_string(), truncated)
}

/// 写入知识正文块；返回是否至少注入了一条正文。
///
/// 命中段落按条目注入并标注时效与「内容有节选」；未命中或读取失败只保留编号，
/// 由调用方补一句回退说明。
pub fn write_knowledge_sources(
    prompt: &mut String,
    ids: &[String],
    sources: &[KnowledgeSource],
    keywords: &[String],
) -> bool {
    let mut prepared: Vec<(String, Option<(usize, KnowledgeExcerpt)>)> = Vec::new();
    let mut budget = MAX_PROMPT_KNOWLEDGE_TOTAL_CHARS;
    for id in ids {
        let entry = sources
            .iter()
            .position(|source| &source.id == id)
            .and_then(|index| {
                select_knowledge_excerpt(
                    &sources[index].body,
                    keywords,
                    budget.min(MAX_PROMPT_KNOWLEDGE_CHARS),
                )
                .map(|excerpt| (index, excerpt))
            });
        if let Some((_, excerpt)) = &entry {
            budget = budget.saturating_sub(excerpt.text.chars().count());
        }
        prepared.push((id.clone(), entry));
    }
    let injected = prepared.iter().any(|(_, entry)| entry.is_some());
    for (id, entry) in prepared {
        match entry {
            Some((index, excerpt)) => {
                let source = &sources[index];
                let _ = writeln!(prompt);
                let _ = writeln!(prompt, "### 知识 {id}");
                match source.updated_at.as_deref() {
                    Some(date) => {
                        let _ = writeln!(prompt, "（依据更新于 {date}）");
                    }
                    None => {
                        let _ = writeln!(prompt, "（时效未知）");
                    }
                }
                let label = if excerpt.excerpted {
                    "内容有节选"
                } else {
                    "内容完整"
                };
                let _ = writeln!(prompt, "{label} · 依据条目 {}", source.relative_path);
                let _ = writeln!(prompt, "正文：{}", excerpt.text);
            }
            None if injected => {
                let _ = writeln!(prompt, "- {id}（正文未展开，仅编号引用）");
            }
            None => {
                let _ = writeln!(prompt, "- {id}");
            }
        }
    }
    injected
}

/// 章节素材正文：短素材全文注入；长素材按本章关键词选段，无命中回退截断。
///
/// 第二个返回值表示注入正文是否经过节选或截断，供提示词标注「内容有节选」。
fn section_material_excerpt(content: &str, keywords: &[String]) -> (String, bool) {
    let trimmed = content.trim();
    if trimmed.chars().count() <= MAX_PROMPT_MATERIAL_CHARS {
        return (trimmed.to_string(), false);
    }
    if let Some(excerpt) = select_knowledge_excerpt(trimmed, keywords, MAX_SECTION_MATERIAL_CHARS)
    {
        return (excerpt.text, true);
    }
    (clip_chars(trimmed, MAX_PROMPT_MATERIAL_CHARS), true)
}

/// 组章节提示词：确认大纲该节 + 该章素材 + 知识正文节选 + 上下章摘要。
pub fn build_section_prompt(
    task: &WritingTask,
    outline: &WritingOutline,
    section: &OutlineSection,
    materials: &[WritingMaterial],
    knowledge_ids: &[String],
    knowledge_sources: &[KnowledgeSource],
    body: Option<&str>,
) -> String {
    build_section_prompt_with_style(
        task,
        outline,
        section,
        materials,
        knowledge_ids,
        knowledge_sources,
        body,
        None,
    )
}

/// 同 `build_section_prompt`，额外注入风格段（生效风格卡或默认底稿）。
pub fn build_section_prompt_with_style(
    task: &WritingTask,
    outline: &WritingOutline,
    section: &OutlineSection,
    materials: &[WritingMaterial],
    knowledge_ids: &[String],
    knowledge_sources: &[KnowledgeSource],
    body: Option<&str>,
    style: Option<&str>,
) -> String {
    let sections = body
        .map(parse_body_sections)
        .and_then(|result| result.ok())
        .unwrap_or_default();
    let index = outline
        .sections
        .iter()
        .position(|value| value.no == section.no)
        .map(|value| value as isize)
        .unwrap_or(-1);
    let previous = section_summary(outline, &sections, index - 1);
    let next = section_summary(outline, &sections, index + 1);
    let mut prompt = String::new();
    let _ = writeln!(
        prompt,
        "你是中文公文写作助手。请根据已确认的大纲和本章素材撰写第 {} 章正文。只输出 JSON，不输出解释性文字。",
        section.no
    );
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 一、写作任务");
    let _ = writeln!(prompt, "- 文稿类型：{}", task.document_type);
    let _ = writeln!(prompt, "- 标题：{}", task.title);
    let _ = writeln!(prompt, "- 写作目的：{}", task.writing_purpose);
    let _ = writeln!(prompt, "- 目标受众：{}", task.audience);
    let _ = writeln!(prompt, "- 时间范围：{}", task.writing_period);
    let _ = writeln!(prompt, "- 预计篇幅：{}", task.expected_length);
    let _ = writeln!(prompt, "- 写作风格：{}", task.writing_style);
    if !task.requirements.trim().is_empty() {
        let _ = writeln!(prompt, "- 写作要求：");
        for line in task
            .requirements
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
        {
            let _ = writeln!(prompt, "  - {line}");
        }
    }
    if let Some(style) = style.map(str::trim).filter(|value| !value.is_empty()) {
        let _ = writeln!(prompt);
        prompt.push_str(style);
        prompt.push('\n');
    }
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 二、本章大纲（已确认）");
    let _ = writeln!(prompt, "- 章节号：{}", section.no);
    let _ = writeln!(prompt, "- 章节标题：{}", section.heading.trim());
    let _ = writeln!(prompt, "- 写作重点：{}", section.focus.trim());
    let _ = writeln!(prompt, "- 预计字数：{}", section.expected_words);
    if !section.sub_headings.is_empty() {
        let _ = writeln!(prompt, "- 小节：{}", section.sub_headings.join("、"));
    }
    let _ = writeln!(prompt, "- 上一章摘要：{previous}");
    let _ = writeln!(prompt, "- 下一章摘要：{next}");
    let _ = writeln!(
        prompt,
        "上下章摘要只用于衔接，不要复述或扩写其他章节的全文。"
    );
    let mut keywords = vec![section.heading.clone(), section.focus.clone()];
    keywords.extend(section.sub_headings.iter().cloned());
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 三、本章素材");
    if materials.is_empty() {
        let _ = writeln!(
            prompt,
            "本章没有映射素材，只能使用下面列出的知识依据编号；不得编造事实。"
        );
    }
    for material in materials {
        let _ = writeln!(prompt);
        let _ = writeln!(prompt, "### 素材 {}", material.material_id);
        let _ = writeln!(prompt, "标题：{}", material.title);
        let _ = writeln!(prompt, "类型：{}", material.material_type);
        if let Some(date) = material.event_date.as_deref() {
            let _ = writeln!(prompt, "事件日期：{date}");
        }
        if !material.source_quote.trim().is_empty() {
            let _ = writeln!(
                prompt,
                "来源原文：{}",
                clip_chars(&material.source_quote, MAX_PROMPT_QUOTE_CHARS)
            );
        }
        let (body, excerpted) = section_material_excerpt(&material.content, &keywords);
        if excerpted {
            let _ = writeln!(prompt, "正文（内容有节选）：{body}");
        } else {
            let _ = writeln!(prompt, "正文：{body}");
        }
    }
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 四、本章知识依据编号");
    if knowledge_ids.is_empty() {
        let _ = writeln!(prompt, "（无）");
    } else {
        let injected = write_knowledge_sources(
            &mut prompt,
            knowledge_ids,
            knowledge_sources,
            &keywords,
        );
        if injected {
            let _ = writeln!(
                prompt,
                "未展开的知识条目只能按编号引用，不得编造内容。"
            );
        } else {
            let _ = writeln!(
                prompt,
                "知识正文未在本提示词内展开，只能作为编号引用，不得编造内容。"
            );
        }
    }
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 五、四分法标注");
    prompt.push_str(
        "每一段都要判断它在文中的性质，并在 segments 中标注：\n\
- 事实：素材或知识中有直接依据的客观信息；\n\
- 分析：对事实的归纳、比较或原因推断；\n\
- 判断：对工作成效、问题性质或趋势的评价；\n\
- 建议：下一步措施、改进方向或请求事项。\n\
事实必须配 quote（引用素材原文或知识片段），分析与判断不得伪装成事实。\n",
    );
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 六、禁止清单");
    prompt.push_str(
        "1. 不虚构工作成果、领导讲话、政策文件、文号、数据、机构名或人名。\n\
2. 计划、打算、拟办事项不得写成已经完成。\n\
3. 相关性不得写成因果关系。\n\
4. 不得空洞凑篇幅，不得重复堆砌同一意思。\n\
5. 不得把素材里的个别情况扩大为普遍结论。\n\
6. 引用只能来自上面列出的素材编号与知识编号，不得自造来源。\n",
    );
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 七、输出要求");
    prompt.push_str(
        "只输出一个 JSON 对象，字段固定如下，不得增加字段：\n\
{\"section_no\":1,\"content\":\"本章正文\",\"citations\":[{\"source_kind\":\"material\",\"source_id\":\"素材编号\",\"quote\":\"引用原文\"}],\"segments\":[{\"kind\":\"事实\",\"text\":\"对应正文片段\",\"quote\":\"引用原文\"}]}\n",
    );
    let _ = writeln!(
        prompt,
        "规则：section_no 必须为 {}；content 不得为空，不得是引用原文的简单拼接；",
        section.no
    );
    let _ = writeln!(
        prompt,
        "citations.source_kind 只能是 material 或 knowledge，source_id 必须来自上面列出的编号；"
    );
    let _ = writeln!(
        prompt,
        "知识引用用 source_kind=knowledge，source_id 用知识编号，quote 必须是上面知识正文里的连续片段；"
    );
    let _ = writeln!(
        prompt,
        "segments.kind 只能是 {}；quote 可省略。",
        SEGMENT_KINDS.join(" / ")
    );
    let _ = writeln!(
        prompt,
        "content 内不要写 Markdown 标题行；章节标题由大纲固定。"
    );
    prompt
}

fn effective_material_ids<'a>(task: &'a WritingTask, section: &'a OutlineSection) -> &'a [String] {
    if section.inherit_materials {
        &task.selected_material_ids
    } else {
        &section.material_ids
    }
}

fn effective_knowledge_ids<'a>(
    task: &'a WritingTask,
    section: &'a OutlineSection,
) -> &'a [String] {
    if section.knowledge_ids.is_empty() {
        &task.selected_knowledge_ids
    } else {
        &section.knowledge_ids
    }
}

fn load_section_materials(
    root: &Path,
    task: &WritingTask,
    section: &OutlineSection,
) -> Result<Vec<WritingMaterial>, String> {
    let ids = normalize_ids(effective_material_ids(task, section));
    let mut materials = Vec::with_capacity(ids.len());
    for id in ids {
        let material = material_store::read_material(root, &id)
            .map_err(|error| format!("读取本章素材 {id} 失败：{error}"))?;
        if material.review_status != REVIEW_CONFIRMED {
            return Err(format!(
                "素材「{}」当前审核状态为「{}」，不属于可信素材包；请重新确认或移出本章素材。",
                id, material.review_status
            ));
        }
        materials.push(material);
    }
    Ok(materials)
}

/// 当前配置的知识库根；未配置或校验不通过时返回 None，提示词回退为只列编号。
fn configured_knowledge_root() -> Option<PathBuf> {
    let config_dir = crate::settings::app_config_dir().ok()?;
    let root = crate::settings::configured_knowledge_vault_root(&config_dir).ok()??;
    crate::knowledge_vault::assert_vault_root_allowed(&root, config_dir.parent()).ok()
}

/// 生成章节提示词前的宿主校验：任务必须在写作中，大纲已确认且该节存在。
pub fn generate_section_prompt(
    root: &Path,
    request: &SectionGenerateRequest,
) -> Result<WritingSectionPrompt, String> {
    let writing_id = request.writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    let task = writing_store::read_writing_task(root, writing_id)?;
    if task.status != writing_store::STATUS_WRITING {
        return Err(format!(
            "写作任务当前状态为「{}」；只有「{}」可以生成章节正文。",
            task.status,
            writing_store::STATUS_WRITING
        ));
    }
    let outline = writing_outline::read_confirmed_outline(root, writing_id)?.outline;
    let section = find_section(&outline, request.section_no)?.clone();
    let materials = load_section_materials(root, &task, &section)?;
    let body = document_store::read_body(root, writing_id)?;
    let knowledge_ids = normalize_ids(effective_knowledge_ids(&task, &section));
    let knowledge_sources = if knowledge_ids.is_empty() {
        Vec::new()
    } else {
        match configured_knowledge_root() {
            Some(vault_root) => load_knowledge_sources(&vault_root, &knowledge_ids),
            None => Vec::new(),
        }
    };
    // OD-WT-813：三层风格，正文生成取表达类维度。
    let style = crate::style_card::style_layers_for(
        root,
        &task.document_type,
        &task.writing_style,
        &task.requirements,
        crate::style_card::StylePurpose::Section,
    )?;
    let prompt = build_section_prompt_with_style(
        &task,
        &outline,
        &section,
        &materials,
        &knowledge_ids,
        &knowledge_sources,
        body.as_deref(),
        style.as_deref(),
    );
    let sections = body
        .as_deref()
        .map(parse_body_sections)
        .and_then(|result| result.ok())
        .unwrap_or_default();
    let index = outline
        .sections
        .iter()
        .position(|value| value.no == section.no)
        .map(|value| value as isize)
        .unwrap_or(-1);
    Ok(WritingSectionPrompt {
        prompt,
        section_no: section.no,
        heading: section.heading.clone(),
        material_count: materials.len(),
        knowledge_count: knowledge_ids.len(),
        previous_summary: section_summary(&outline, &sections, index - 1),
        next_summary: section_summary(&outline, &sections, index + 1),
        masked: false,
        masked_id_card: 0,
        masked_phone: 0,
    })
}

fn confirm_allowed(status: &str) -> bool {
    matches!(
        status,
        writing_store::STATUS_WRITING
            | writing_store::STATUS_FACT_CHECKING
            | writing_store::STATUS_PENDING_REVIEW
    )
}

/// AI 原稿快照只接受纯章节正文：空文本视为未提供，含 Markdown 标题行会
/// 破坏正文.md 的分节结构，直接拒绝。
fn validate_ai_draft_text(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed
        .lines()
        .any(|line| line.trim_start().starts_with('#'))
    {
        return Err("AI 原稿含 Markdown 标题行；请传入纯章节正文后再确认。".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

/// 用户确认章节稿：校验 → 写正文.md + 快照 → 追加本章引用。
///
/// 全部章节有内容只作为派生状态返回，「写作中 → 待核验」必须由用户显式动作推进。
pub fn confirm_section(
    root: &Path,
    request: &SectionConfirmRequest,
    now: f64,
) -> Result<WritingSectionConfirmed, String> {
    let writing_id = request.writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    let task = writing_store::read_writing_task(root, writing_id)?;
    if !confirm_allowed(&task.status) {
        return Err(format!(
            "写作任务当前状态为「{}」；只有「{}」「{}」或「{}」可以确认章节正文。",
            task.status,
            writing_store::STATUS_WRITING,
            writing_store::STATUS_FACT_CHECKING,
            writing_store::STATUS_PENDING_REVIEW
        ));
    }
    let confirmed_outline = writing_outline::read_confirmed_outline(root, writing_id)?;
    let outline = confirmed_outline.outline;
    let section = find_section(&outline, request.draft.section_no)?.clone();
    let draft = validate_section_draft(&request.draft, &task, &outline)?;
    let note = validate_note(request.note.as_deref())?;
    let body = document_store::read_body(root, writing_id)?;
    let mut sections = match body.as_deref() {
        Some(body) => parse_body_sections(body)?,
        None => BTreeMap::new(),
    };
    let outline_nos: BTreeSet<u32> = outline.sections.iter().map(|section| section.no).collect();
    for no in sections.keys() {
        if !outline_nos.contains(no) {
            return Err(format!(
                "正文.md 中存在大纲之外的章节 {no}；请先修复正文，避免覆盖未知内容。"
            ));
        }
    }
    if let Some(ai_draft_text) = request.ai_draft_text.as_deref() {
        if let Some(ai_text) = validate_ai_draft_text(ai_draft_text)? {
            // AI 原稿作为独立快照保留（文件事实），随后用户确认版覆盖当前正文。
            let mut draft_sections = sections.clone();
            draft_sections.insert(section.no, ai_text);
            let draft_markdown = render_body(&outline, &draft_sections);
            let ai_label = format!("ai-draft-section-{}", section.no);
            let ai_spec = SnapshotSpec {
                scope: VersionScope::Section,
                source: VersionSource::Ai,
                label: &ai_label,
                note: "AI 原稿",
            };
            document_store::save_with_snapshot(root, writing_id, &ai_spec, &draft_markdown, now)
                .map_err(|error| format!("AI 原稿快照写入失败：{error}"))?;
        }
    }
    let content = draft.content.clone();
    sections.insert(section.no, content.clone());
    let markdown = render_body(&outline, &sections);
    let label = format!("section-{}-confirmed", section.no);
    let spec = SnapshotSpec {
        scope: VersionScope::Section,
        source: VersionSource::User,
        label: &label,
        note: note.as_deref().unwrap_or("章节确认"),
    };
    let entry = document_store::save_with_snapshot(root, writing_id, &spec, &markdown, now)
        .map_err(|error| format!("章节正文写入失败：{error}"))?;
    let mut citations_added = 0usize;
    for citation in &draft.citations {
        let paragraph_no = paragraph_for_quote(&content, &citation.quote);
        writing_records::append_citation(
            root,
            writing_id,
            &CitationDraft {
                record_id: None,
                section_no: section.no,
                paragraph_no,
                source_kind: citation.source_kind,
                source_id: citation.source_id.clone(),
                quote: citation.quote.clone(),
            },
            now,
        )
        .map_err(|error| format!("正文已写入，但本章引用记录追加失败：{error}"))?;
        citations_added += 1;
    }
    let all_sections_confirmed = outline
        .sections
        .iter()
        .all(|section| sections.get(&section.no).is_some_and(|value| !value.trim().is_empty()));
    Ok(WritingSectionConfirmed {
        writing_id: task.writing_id.clone(),
        section_no: section.no,
        heading: section.heading.clone(),
        content,
        status: task.status.clone(),
        version: entry.version,
        updated_at: task.updated_at.clone(),
        citations_added,
        all_sections_confirmed,
        masked: false,
        masked_id_card: 0,
        masked_phone: 0,
    })
}

/// 读取当前正文中的指定章节。未确认时 content=None。
pub fn read_section_state(
    root: &Path,
    writing_id: &str,
    section_no: u32,
) -> Result<WritingSectionState, String> {
    let writing_id = writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    let task = writing_store::read_writing_task(root, writing_id)?;
    let outline = writing_outline::read_confirmed_outline(root, writing_id)?.outline;
    let section = find_section(&outline, section_no)?.clone();
    let body = document_store::read_body(root, writing_id)?;
    let sections = match body.as_deref() {
        Some(body) => parse_body_sections(body)?,
        None => BTreeMap::new(),
    };
    let content = sections
        .get(&section_no)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let manifest = document_store::read_manifest(root, writing_id)?;
    Ok(WritingSectionState {
        writing_id: task.writing_id,
        section_no: section.no,
        heading: section.heading,
        confirmed: content.is_some(),
        content,
        status: task.status,
        version: manifest.current_version,
        updated_at: manifest.updated_at,
        masked: false,
        masked_id_card: 0,
        masked_phone: 0,
    })
}

/// 章节确认后执行定稿范例暂存；暂存失败只记录错误，不回滚章节确认。
pub fn confirm_section_with_stage<F>(
    root: &Path,
    request: &SectionConfirmRequest,
    now: f64,
    stage: F,
) -> Result<WritingSectionConfirmed, String>
where
    F: FnOnce(&WritingSectionConfirmed) -> Result<(), String>,
{
    let confirmed = confirm_section(root, request, now)?;
    if let Err(error) = stage(&confirmed) {
        // 暂存失败只放弃范例沉淀，不回滚章节确认；不打印错误原文，
        // 避免 gate 命中的脱敏细节进入通用日志。
        let _ = error;
    }
    Ok(confirmed)
}

fn validate_revise_kind(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if !REVISE_KINDS.contains(&trimmed) {
        return Err(format!(
            "修改指令类型「{trimmed}」不在允许范围（{}）。",
            REVISE_KINDS.join(" / ")
        ));
    }
    Ok(trimmed.to_string())
}

fn build_revise_prompt_with_style(
    task: &WritingTask,
    section: &OutlineSection,
    content: &str,
    paragraph_no: Option<u32>,
    instruction_kind: &str,
    instruction: &str,
    style: Option<&str>,
) -> Result<String, String> {
    let paragraphs = section_paragraphs(content);
    let target = match paragraph_no {
        Some(no) => {
            if no == 0 || no as usize > paragraphs.len() {
                return Err(format!(
                    "第 {} 章只有 {} 个段落，段落序号 {no} 不存在。",
                    section.no,
                    paragraphs.len()
                ));
            }
            format!("第 {no} 段：{}", paragraphs[no as usize - 1])
        }
        None => "整章".to_string(),
    };
    let mut prompt = String::new();
    let _ = writeln!(
        prompt,
        "你是中文公文写作修订助手。请按用户指令修改第 {} 章{}，只输出 JSON，不输出解释性文字。",
        section.no,
        if paragraph_no.is_some() { "指定段落" } else { "整章" }
    );
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 一、写作任务");
    let _ = writeln!(prompt, "- 文稿类型：{}", task.document_type);
    let _ = writeln!(prompt, "- 标题：{}", task.title);
    let _ = writeln!(prompt, "- 写作风格：{}", task.writing_style);
    let _ = writeln!(prompt, "- 时间范围：{}", task.writing_period);
    if let Some(style) = style.map(str::trim).filter(|value| !value.is_empty()) {
        let _ = writeln!(prompt);
        prompt.push_str(style);
        prompt.push('\n');
    }
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 二、章节");
    let _ = writeln!(prompt, "- 章节标题：{}", section.heading.trim());
    let _ = writeln!(prompt, "- 写作重点：{}", section.focus.trim());
    let _ = writeln!(prompt, "- 修改范围：{target}");
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 三、当前章节正文");
    let _ = writeln!(prompt, "{content}");
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 四、修订指令");
    let _ = writeln!(prompt, "- 指令类型：{instruction_kind}");
    if instruction.trim().is_empty() {
        let _ = writeln!(prompt, "- 用户补充说明：（未填写）");
    } else {
        let _ = writeln!(prompt, "- 用户补充说明：{}", instruction.trim());
    }
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 五、修订原则");
    prompt.push_str(
        "1. 只按指令修改，不得新增未提供的事实、数据、机构、人名或政策依据。\n\
2. 计划不得改成已完成，相关性不得改成因果。\n\
3. 保持与上下章衔接，不复述其他章节全文。\n\
4. 事实性表述保留原有引用；不得删掉必要的来源依据。\n\
5. 精简只删冗余，不删事实；扩展只补充已有依据的展开，不编造。\n",
    );
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 六、输出要求");
    prompt.push_str(
        "只输出一个 JSON 对象，字段与章节稿一致：\n\
{\"section_no\":1,\"content\":\"修订后的本章正文\",\"citations\":[{\"source_kind\":\"material\",\"source_id\":\"素材编号\",\"quote\":\"引用原文\"}],\"segments\":[{\"kind\":\"事实\",\"text\":\"对应正文片段\",\"quote\":\"引用原文\"}]}\n",
    );
    let _ = writeln!(
        prompt,
        "section_no 必须为 {}；content 不得为空，不得是引用原文的简单拼接；segments.kind 只能是 {}。",
        section.no,
        SEGMENT_KINDS.join(" / ")
    );
    Ok(prompt)
}

/// 构建修订提示词；应用修订仍走 confirm_section 同路径并保留原文快照。
pub fn revise_section_prompt(
    root: &Path,
    request: &SectionReviseRequest,
) -> Result<WritingSectionRevisePrompt, String> {
    let writing_id = request.writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    let task = writing_store::read_writing_task(root, writing_id)?;
    if !confirm_allowed(&task.status) {
        return Err(format!(
            "写作任务当前状态为「{}」；只有「{}」「{}」或「{}」可以构建章节修订提示词。",
            task.status,
            writing_store::STATUS_WRITING,
            writing_store::STATUS_FACT_CHECKING,
            writing_store::STATUS_PENDING_REVIEW
        ));
    }
    let outline = writing_outline::read_confirmed_outline(root, writing_id)?.outline;
    let section = find_section(&outline, request.section_no)?.clone();
    let instruction_kind = validate_revise_kind(&request.instruction_kind)?;
    if request.instruction.trim().chars().count() > MAX_INSTRUCTION_CHARS {
        return Err(format!("修订补充说明最多 {MAX_INSTRUCTION_CHARS} 字。"));
    }
    if request.instruction.chars().any(char::is_control) {
        return Err("修订补充说明含控制字符。".to_string());
    }
    let body = document_store::read_body(root, writing_id)?;
    let sections = match body.as_deref() {
        Some(body) => parse_body_sections(body)?,
        None => BTreeMap::new(),
    };
    let content = sections
        .get(&section.no)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            format!(
                "第 {} 章尚未确认，不能构建修订提示词；请先生成并确认章节稿。",
                section.no
            )
        })?;
    // OD-WT-813：修订取表达与禁忌维度，本次要求优先。
    let style = crate::style_card::style_layers_for(
        root,
        &task.document_type,
        &task.writing_style,
        &task.requirements,
        crate::style_card::StylePurpose::Revise,
    )?;
    let prompt = build_revise_prompt_with_style(
        &task,
        &section,
        &content,
        request.paragraph_no,
        &instruction_kind,
        &request.instruction,
        style.as_deref(),
    )?;
    Ok(WritingSectionRevisePrompt {
        prompt,
        section_no: section.no,
        heading: section.heading,
        paragraph_no: request.paragraph_no,
        instruction_kind,
        masked: false,
        masked_id_card: 0,
        masked_phone: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    use crate::material_store::{self, MaterialDraft};
    use crate::writing_outline::{
        OutlineConfirmRequest, OutlineSection, TemplateSection, WritingTemplate,
    };
    use crate::writing_store::{self, WritingTaskDraft};

    const NOW: f64 = 1_780_600_000.0;

    struct Fixture {
        base: PathBuf,
        work: PathBuf,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let base = std::env::temp_dir().join(format!(
                "omnidesk-writing-section-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&base);
            let work = base.join("work");
            fs::create_dir_all(&work).unwrap();
            Self { base, work }
        }

        fn work(&self) -> &Path {
            &self.work
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn confirmed_material(root: &Path, id: &str, title: &str) -> String {
        let material = material_store::create_material(
            root,
            &MaterialDraft {
                material_id: Some(id.to_string()),
                title: title.to_string(),
                content: "虚构素材正文：本期完成三处试点，数据仅用于测试。".to_string(),
                material_type: material_store::TYPE_WORK_FACT.to_string(),
                source_type: material_store::SOURCE_WORK_RECORD.to_string(),
                source_id: format!("src-{id}"),
                source_quote: "完成三处试点。".to_string(),
                event_date: Some("2026-10-20".to_string()),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        material_store::review_material(
            root,
            &material.material_id,
            material_store::ACTION_CONFIRM,
            None,
            NOW + 1.0,
        )
        .unwrap();
        material.material_id
    }

    fn writing_task(root: &Path, material_ids: Vec<String>) -> writing_store::WritingTask {
        writing_store::create_writing_task(
            root,
            &WritingTaskDraft {
                writing_id: Some("w-607".to_string()),
                title: "虚构年度工作总结".to_string(),
                document_type: writing_store::TYPE_ANNUAL_SUMMARY.to_string(),
                writing_purpose: "向上级汇报本年度试点进展".to_string(),
                audience: "部门同事".to_string(),
                writing_period: "2026 年度".to_string(),
                topic: "试点推进".to_string(),
                requirements: "只写已确认事实\n三点以内".to_string(),
                expected_length: "1500 字".to_string(),
                writing_style: "简洁平实".to_string(),
                selected_material_ids: material_ids,
                selected_knowledge_ids: vec!["k-607".to_string()],
                ..Default::default()
            },
            NOW,
        )
        .unwrap()
    }

    fn sample_outline(task: &writing_store::WritingTask) -> WritingOutline {
        let material_id = task
            .selected_material_ids
            .first()
            .cloned()
            .unwrap_or_default();
        WritingOutline {
            title: task.title.clone(),
            writing_purpose: task.writing_purpose.clone(),
            core_points: vec!["试点总体平稳".to_string()],
            sections: vec![
                OutlineSection {
                    no: 1,
                    heading: "工作概况".to_string(),
                    sub_headings: vec!["总体进展".to_string()],
                    focus: "概括本年度试点完成情况".to_string(),
                    material_ids: if material_id.is_empty() {
                        vec![]
                    } else {
                        vec![material_id]
                    },
                    knowledge_ids: vec!["k-607".to_string()],
                    inherit_materials: true,
                    expected_words: 300,
                },
                OutlineSection {
                    no: 2,
                    heading: "问题与不足".to_string(),
                    sub_headings: vec![],
                    focus: "只写素材中明确记录的问题".to_string(),
                    material_ids: vec![],
                    knowledge_ids: vec![],
                    inherit_materials: true,
                    expected_words: 200,
                },
            ],
        }
    }

    /// 建任务并确认大纲，返回写作中的任务与大纲。
    fn ready_fixture(tag: &str) -> (Fixture, writing_store::WritingTask, WritingOutline) {
        let fixture = Fixture::new(tag);
        let material_id = confirmed_material(fixture.work(), "m-607", "虚构试点素材");
        let task = writing_task(fixture.work(), vec![material_id]);
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_COLLECTING_MATERIALS,
            false,
            None,
            NOW + 2.0,
        )
        .unwrap();
        let outline = sample_outline(&task);
        writing_outline::confirm_outline(
            fixture.work(),
            &OutlineConfirmRequest {
                writing_id: task.writing_id.clone(),
                outline: outline.clone(),
                note: Some("虚构大纲确认".to_string()),
            },
            NOW + 3.0,
        )
        .unwrap();
        let task = writing_store::read_writing_task(fixture.work(), &task.writing_id).unwrap();
        (fixture, task, outline)
    }

    fn draft(section_no: u32, content: &str) -> SectionDraft {
        SectionDraft {
            section_no,
            content: content.to_string(),
            citations: vec![SectionCitation {
                source_kind: CitationSourceKind::Material,
                source_id: "m-607".to_string(),
                quote: "完成三处试点".to_string(),
            }],
            segments: vec![
                SectionSegment {
                    kind: "事实".to_string(),
                    text: "本期完成三处试点".to_string(),
                    quote: Some("完成三处试点".to_string()),
                },
                SectionSegment {
                    kind: "分析".to_string(),
                    text: "试点推进总体平稳".to_string(),
                    quote: None,
                },
            ],
        }
    }

    fn confirm(
        fixture: &Fixture,
        task: &writing_store::WritingTask,
        draft: SectionDraft,
        at: f64,
    ) -> WritingSectionConfirmed {
        confirm_section(
            fixture.work(),
            &SectionConfirmRequest {
                writing_id: task.writing_id.clone(),
                draft,
                note: Some("虚构章节确认".to_string()),
                ai_draft_text: None,
            },
            at,
        )
        .unwrap()
    }

    #[test]
    fn validate_rejects_empty_content_and_heading_lines() {
        let (fixture, task, outline) = ready_fixture("validate-empty");
        let mut empty = draft(1, "");
        empty.citations.clear();
        empty.segments.clear();
        let error = validate_section_draft(&empty, &task, &outline).unwrap_err();
        assert!(error.contains("不能为空"), "{error}");

        let mut heading = draft(1, "# 自造标题\n\n虚构正文");
        heading.citations.clear();
        heading.segments.clear();
        let error = validate_section_draft(&heading, &task, &outline).unwrap_err();
        assert!(error.contains("Markdown 标题行"), "{error}");
        drop(fixture);
    }

    #[test]
    fn validate_rejects_content_that_is_only_concatenated_quotes() {
        let (fixture, task, outline) = ready_fixture("validate-quotes");
        let copied = SectionDraft {
            section_no: 1,
            content: "完成三处试点".to_string(),
            citations: vec![SectionCitation {
                source_kind: CitationSourceKind::Material,
                source_id: "m-607".to_string(),
                quote: "完成三处试点".to_string(),
            }],
            segments: vec![],
        };
        let error = validate_section_draft(&copied, &task, &outline).unwrap_err();
        assert!(error.contains("引用原文的拼接"), "{error}");
        drop(fixture);
    }

    #[test]
    fn validate_rejects_unselected_material_and_knowledge_citations() {
        let (fixture, task, outline) = ready_fixture("validate-source");
        let mut bad_material = draft(1, "虚构正文段落。");
        bad_material.citations[0].source_id = "m-other".to_string();
        let error = validate_section_draft(&bad_material, &task, &outline).unwrap_err();
        assert!(error.contains("未加入素材包的素材编号"), "{error}");

        let mut bad_knowledge = draft(1, "虚构正文段落。");
        bad_knowledge.citations[0].source_kind = CitationSourceKind::Knowledge;
        bad_knowledge.citations[0].source_id = "k-other".to_string();
        let error = validate_section_draft(&bad_knowledge, &task, &outline).unwrap_err();
        assert!(error.contains("未加入素材包的知识编号"), "{error}");
        drop(fixture);
    }

    #[test]
    fn validate_rejects_segment_kind_outside_whitelist() {
        let (fixture, task, outline) = ready_fixture("validate-kind");
        let mut bad = draft(1, "虚构正文段落。");
        bad.segments[0].kind = "评价".to_string();
        let error = validate_section_draft(&bad, &task, &outline).unwrap_err();
        assert!(error.contains("四分法标注类型"), "{error}");
        assert!(error.contains("评价"), "{error}");
        drop(fixture);
    }

    #[test]
    fn parse_json_rejects_invalid_kind_and_unknown_fields() {
        let (fixture, task, outline) = ready_fixture("parse-json");
        let bad_kind = r#"{"section_no":1,"content":"虚构正文段落。","citations":[],"segments":[{"kind":"评论","text":"虚构"}]}"#;
        let error = parse_section_draft_json(bad_kind, &task, &outline).unwrap_err();
        assert!(error.contains("四分法标注类型"), "{error}");

        let unknown_field =
            r#"{"section_no":1,"content":"虚构正文段落。","citations":[],"segments":[],"extra":1}"#;
        let error = parse_section_draft_json(unknown_field, &task, &outline).unwrap_err();
        assert!(error.contains("不符合约定结构"), "{error}");
        drop(fixture);
    }

    #[test]
    fn body_roundtrip_keeps_sections_and_compose_marks_placeholder() {
        let (_fixture, _task, outline) = ready_fixture("roundtrip");
        let mut sections = BTreeMap::new();
        sections.insert(1, "第一段虚构内容。\n\n第二段虚构内容。".to_string());
        let markdown = render_body(&outline, &sections);
        let parsed = parse_body_sections(&markdown).unwrap();
        assert_eq!(parsed, sections);
        let full = compose_full_text(&outline, Some(&markdown));
        assert!(full.contains("## 1. 工作概况"), "{full}");
        assert!(full.contains("第一段虚构内容"), "{full}");
        assert!(full.contains("## 2. 问题与不足"), "{full}");
        assert!(full.contains(SECTION_PLACEHOLDER), "{full}");
    }

    #[test]
    fn scenario_five_sections_save_independently_and_compose() {
        let (fixture, task, outline) = ready_fixture("scenario5");
        let first = confirm(&fixture, &task, draft(1, "本期完成三处试点。\n\n试点推进总体平稳。"), NOW + 5.0);
        assert_eq!(first.version, 2);
        assert_eq!(first.citations_added, 1);
        assert!(!first.all_sections_confirmed);
        let state1 = read_section_state(fixture.work(), &task.writing_id, 1).unwrap();
        let state2 = read_section_state(fixture.work(), &task.writing_id, 2).unwrap();
        assert!(state1.confirmed);
        assert!(state1.content.unwrap().contains("本期完成三处试点"));
        assert!(!state2.confirmed);
        assert!(state2.content.is_none());

        let body = document_store::read_body(fixture.work(), &task.writing_id)
            .unwrap()
            .unwrap();
        assert!(!body.contains("## 2. 问题与不足"), "未确认章节不得进正文文件");
        let full = compose_full_text_for(fixture.work(), &task.writing_id).unwrap();
        assert!(full.contains("本期完成三处试点"), "{full}");
        assert!(full.contains(SECTION_PLACEHOLDER), "{full}");
        let citations = writing_records::list_citations(fixture.work(), &task.writing_id).unwrap();
        assert_eq!(citations.len(), 1);
        assert_eq!(citations[0].section_no, 1);
        assert_eq!(citations[0].paragraph_no, 1);

        let second = confirm(&fixture, &task, draft(2, "仍有三项试点待补齐。"), NOW + 6.0);
        assert_eq!(second.status, writing_store::STATUS_WRITING, "章节确认不得自动推进状态");
        assert!(second.all_sections_confirmed);
        let full = compose_full_text_for(fixture.work(), &task.writing_id).unwrap();
        assert!(!full.contains(SECTION_PLACEHOLDER), "{full}");
        assert!(full.contains("仍有三项试点待补齐"), "{full}");
        let citations = writing_records::list_citations(fixture.work(), &task.writing_id).unwrap();
        assert_eq!(citations.len(), 2);
        assert_eq!(citations[1].section_no, 2);
        drop(outline);
    }

    #[test]
    fn confirm_keeps_outline_order_when_later_section_confirmed_first() {
        let (fixture, task, _outline) = ready_fixture("order");
        confirm(&fixture, &task, draft(2, "第二章虚构内容。"), NOW + 5.0);
        confirm(&fixture, &task, draft(1, "第一章虚构内容。"), NOW + 6.0);
        let body = document_store::read_body(fixture.work(), &task.writing_id)
            .unwrap()
            .unwrap();
        let first = body.find("## 1. 工作概况").unwrap();
        let second = body.find("## 2. 问题与不足").unwrap();
        assert!(first < second, "{body}");
    }

    #[test]
    fn confirm_saves_ai_draft_snapshot_only_when_provided() {
        let (fixture, task, _outline) = ready_fixture("ai-draft");
        let confirmed = confirm_section(
            fixture.work(),
            &SectionConfirmRequest {
                writing_id: task.writing_id.clone(),
                draft: draft(1, "本期完成三处试点。\n\n试点推进总体平稳。"),
                note: Some("虚构章节确认".to_string()),
                ai_draft_text: Some("AI 虚构原稿第一段。\n\nAI 虚构原稿第二段。".to_string()),
            },
            NOW + 5.0,
        )
        .unwrap();
        assert_eq!(confirmed.version, 3, "大纲 v1、AI 原稿 v2、用户确认 v3");

        let versions = document_store::list_versions(fixture.work(), &task.writing_id).unwrap();
        let ai_entry = versions
            .iter()
            .find(|entry| entry.source == VersionSource::Ai)
            .expect("应有一条 AI 原稿快照");
        assert_eq!(ai_entry.version, 2);
        assert_eq!(ai_entry.scope, VersionScope::Section);
        assert_eq!(ai_entry.note, "AI 原稿");
        let ai_content = document_store::read_version(fixture.work(), &task.writing_id, 2)
            .unwrap()
            .content;
        assert!(ai_content.contains("AI 虚构原稿第一段。"), "{ai_content}");
        assert!(ai_content.contains("AI 虚构原稿第二段。"), "{ai_content}");
        assert!(!ai_content.contains("试点推进总体平稳"), "AI 原稿快照不得混入用户确认内容");

        let body = document_store::read_body(fixture.work(), &task.writing_id)
            .unwrap()
            .unwrap();
        assert!(body.contains("本期完成三处试点"), "{body}");
        assert!(!body.contains("AI 虚构原稿"), "当前正文应保持用户确认内容");

        confirm(&fixture, &task, draft(2, "仍有三项试点待补齐。"), NOW + 6.0);
        confirm_whitespace_ai(&fixture, &task, NOW + 7.0);
        let versions = document_store::list_versions(fixture.work(), &task.writing_id).unwrap();
        assert_eq!(
            versions
                .iter()
                .filter(|entry| entry.source == VersionSource::Ai)
                .count(),
            1,
            "未传 AI 原稿或只传空白时不得新增 AI 快照：{versions:?}"
        );
        drop(fixture);
    }

    fn confirm_whitespace_ai(
        fixture: &Fixture,
        task: &writing_store::WritingTask,
        at: f64,
    ) -> WritingSectionConfirmed {
        confirm_section(
            fixture.work(),
            &SectionConfirmRequest {
                writing_id: task.writing_id.clone(),
                draft: draft(1, "本期完成三处试点。\n\n试点推进总体平稳。"),
                note: None,
                ai_draft_text: Some("   ".to_string()),
            },
            at,
        )
        .unwrap()
    }

    #[test]
    fn all_sections_confirmed_does_not_auto_transition_to_fact_checking() {
        let (fixture, task, _outline) = ready_fixture("transition");
        confirm(&fixture, &task, draft(1, "第一章虚构内容。"), NOW + 5.0);
        confirm(&fixture, &task, draft(2, "第二章虚构内容。"), NOW + 6.0);
        let after = writing_store::read_writing_task(fixture.work(), &task.writing_id).unwrap();
        assert_eq!(after.status, writing_store::STATUS_WRITING);
        let count = after
            .status_records
            .iter()
            .filter(|record| record.action.contains("写作中 → 待核验"))
            .count();
        assert_eq!(count, 0, "不得出现隐式迁移：{:?}", after.status_records);
    }

    #[test]
    fn get_before_any_body_and_unknown_section_is_clear_error() {
        let (fixture, task, _outline) = ready_fixture("get");
        let state = read_section_state(fixture.work(), &task.writing_id, 1).unwrap();
        assert!(!state.confirmed);
        assert!(state.content.is_none());
        assert_eq!(state.version, 1, "只有大纲快照，正文尚未写入");
        let error = read_section_state(fixture.work(), &task.writing_id, 99).unwrap_err();
        assert!(error.contains("大纲中没有第 99 章"), "{error}");
    }

    #[test]
    fn generate_requires_writing_status_and_confirmed_outline() {
        let temp = Fixture::new("generate-status");
        let task = writing_task(temp.work(), vec![]);
        let error = generate_section_prompt(
            temp.work(),
            &SectionGenerateRequest {
                writing_id: task.writing_id.clone(),
                section_no: 1,
            },
        )
        .unwrap_err();
        assert!(
            error.contains("只有「写作中」可以生成章节正文"),
            "{error}"
        );

        let task = writing_store::transition_writing_status(
            temp.work(),
            &task.writing_id,
            writing_store::STATUS_COLLECTING_MATERIALS,
            false,
            None,
            NOW + 2.0,
        )
        .unwrap();
        let error = generate_section_prompt(
            temp.work(),
            &SectionGenerateRequest {
                writing_id: task.writing_id.clone(),
                section_no: 1,
            },
        )
        .unwrap_err();
        assert!(error.contains("只有「写作中」可以生成章节正文"), "{error}");
    }

    #[test]
    fn generate_rejects_unconfirmed_material_in_section_package() {
        let fixture = Fixture::new("generate-pending");
        let material = material_store::create_material(
            fixture.work(),
            &MaterialDraft {
                material_id: Some("m-pending".to_string()),
                title: "虚构待审素材".to_string(),
                content: "虚构正文".to_string(),
                material_type: material_store::TYPE_WORK_FACT.to_string(),
                source_type: material_store::SOURCE_WORK_RECORD.to_string(),
                source_id: "src-pending".to_string(),
                source_quote: "虚构引用".to_string(),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        let task = writing_task(fixture.work(), vec![material.material_id.clone()]);
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_COLLECTING_MATERIALS,
            false,
            None,
            NOW + 2.0,
        )
        .unwrap();
        let outline = sample_outline(&task);
        writing_outline::confirm_outline(
            fixture.work(),
            &OutlineConfirmRequest {
                writing_id: task.writing_id.clone(),
                outline,
                note: None,
            },
            NOW + 3.0,
        )
        .unwrap();
        let error = generate_section_prompt(
            fixture.work(),
            &SectionGenerateRequest {
                writing_id: task.writing_id.clone(),
                section_no: 1,
            },
        )
        .unwrap_err();
        assert!(error.contains("不属于可信素材包"), "{error}");
    }

    #[test]
    fn prompt_contains_section_material_knowledge_summaries_and_prohibitions() {
        let (fixture, task, _outline) = ready_fixture("prompt");
        let prompt = generate_section_prompt(
            fixture.work(),
            &SectionGenerateRequest {
                writing_id: task.writing_id.clone(),
                section_no: 1,
            },
        )
        .unwrap();
        assert_eq!(prompt.section_no, 1);
        assert_eq!(prompt.heading, "工作概况");
        assert_eq!(prompt.material_count, 1);
        assert_eq!(prompt.knowledge_count, 1);
        assert_eq!(prompt.previous_summary, "（无）");
        assert!(prompt.next_summary.contains("问题与不足"));
        let text = prompt.prompt;
        assert!(text.contains("本期完成三处试点"), "缺少本章素材正文");
        assert!(text.contains("m-607"), "缺少素材编号");
        assert!(text.contains("k-607"), "缺少知识编号");
        assert!(text.contains("四分法标注"));
        for kind in SEGMENT_KINDS {
            assert!(text.contains(kind), "缺少四分法标签 {kind}");
        }
        assert!(text.contains("不虚构工作成果、领导讲话、政策文件"));
        assert!(text.contains("计划、打算、拟办事项不得写成已经完成"));
        assert!(text.contains("相关性不得写成因果关系"));
        assert!(text.contains("不得空洞凑篇幅"));
        assert!(text.contains("不得重复堆砌"));
        assert!(text.contains("上一章摘要：（无）"));
        assert!(text.contains("下一章摘要：问题与不足"));
    }

    #[test]
    fn knowledge_excerpt_selects_matching_paragraphs_and_marks_excerpt() {
        let body = "# 试点卡片\n\n本年度试点工作覆盖三个部门，形成统一流程。\n\n与服务保障无关的内容，不应进入提示词。\n\n试点推进中发现审批环节偏慢，需要继续优化流程。\n\n## 其他\n\n这一段同样不含相关关键词。";
        let keywords = vec!["试点推进".to_string()];
        let excerpt = select_knowledge_excerpt(body, &keywords, 3_000).expect("应命中试点段落");
        assert!(excerpt.text.contains("覆盖三个部门"), "{}", excerpt.text);
        assert!(excerpt.text.contains("审批环节偏慢"), "{}", excerpt.text);
        assert!(!excerpt.text.contains("服务保障无关"), "{}", excerpt.text);
        assert!(excerpt.excerpted, "只选入部分段落时应标记节选");
    }

    #[test]
    fn knowledge_excerpt_respects_budget_and_returns_none_without_hits() {
        let long_match = "试点推进内容".repeat(800);
        let excerpt = select_knowledge_excerpt(&long_match, &["试点推进".to_string()], 3_000)
            .expect("超预算段落应被截断而不是丢弃");
        assert!(excerpt.text.chars().count() <= 3_000, "{}", excerpt.text.chars().count());
        assert!(excerpt.excerpted);

        let unrelated = "服务保障工作按既定安排推进，材料已归档。";
        assert!(
            select_knowledge_excerpt(unrelated, &["试点".to_string()], 3_000).is_none(),
            "无命中时应回退为 None"
        );
    }

    #[test]
    fn knowledge_timestamp_reads_frontmatter_or_marks_unknown() {
        let updated = knowledge_source_from_content(
            "概念/甲.md",
            "---\ntitle: 甲\nupdated_at: 2026-05-01\ndate: 2025-01-01\n---\n正文。",
        );
        assert_eq!(updated.updated_at.as_deref(), Some("2026-05-01"));
        assert!(!updated.body.contains("updated_at"), "frontmatter 不应进入正文");

        let dated = knowledge_source_from_content(
            "概念/乙.md",
            "---\ntitle: 乙\ndate: 2025-01-02\n---\n正文。",
        );
        assert_eq!(dated.updated_at.as_deref(), Some("2025-01-02"));

        let unknown = knowledge_source_from_content("概念/丙.md", "没有元数据的知识正文。");
        assert!(unknown.updated_at.is_none(), "无元数据时应标为时效未知");
    }

    #[test]
    fn load_knowledge_sources_reads_note_and_skips_missing() {
        let fixture = Fixture::new("knowledge-load");
        let vault = fixture.base.join("vault");
        fs::create_dir_all(vault.join("概念")).unwrap();
        fs::write(
            vault.join("概念").join("试点.md"),
            "---\nupdated_at: 2026-04-05\n---\n\n试点推进情况。",
        )
        .unwrap();
        let sources = load_knowledge_sources(
            &vault,
            &["概念/试点.md".to_string(), "缺失.md".to_string()],
        );
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].updated_at.as_deref(), Some("2026-04-05"));
        assert!(sources[0].body.contains("试点推进情况"));
        drop(fixture);
    }

    #[test]
    fn section_prompt_injects_knowledge_body_with_timestamp_and_excerpt_label() {
        let (fixture, task, outline) = ready_fixture("knowledge-prompt");
        let section = find_section(&outline, 1).unwrap().clone();
        let material = material_store::read_material(fixture.work(), "m-607").unwrap();
        let knowledge_ids = normalize_ids(effective_knowledge_ids(&task, &section));
        let mut source = knowledge_source_from_content(
            "k-607",
            "---\nupdated_at: 2026-03-02\n---\n# 试点\n\n本章试点工作已完成三处，形成闭环。\n\n完全无关的段落。",
        );
        source.relative_path = "概念/试点推进.md".to_string();
        let prompt = build_section_prompt(
            &task,
            &outline,
            &section,
            &[material],
            &knowledge_ids,
            &[source],
            None,
        );
        assert!(prompt.contains("### 知识 k-607"), "{}", prompt);
        assert!(prompt.contains("（依据更新于 2026-03-02）"), "{}", prompt);
        assert!(
            prompt.contains("内容有节选 · 依据条目 概念/试点推进.md"),
            "{}",
            prompt
        );
        assert!(prompt.contains("本章试点工作已完成三处"), "{}", prompt);
        assert!(!prompt.contains("完全无关的段落"), "{}", prompt);
    }

    #[test]
    fn section_prompt_falls_back_to_ids_without_knowledge_hits() {
        let (fixture, task, outline) = ready_fixture("knowledge-fallback");
        let section = find_section(&outline, 1).unwrap().clone();
        let material = material_store::read_material(fixture.work(), "m-607").unwrap();
        let knowledge_ids = normalize_ids(effective_knowledge_ids(&task, &section));
        let source = knowledge_source_from_content("k-607", "与本章主题无关的卡片正文。");
        let prompt = build_section_prompt(
            &task,
            &outline,
            &section,
            &[material],
            &knowledge_ids,
            &[source],
            None,
        );
        assert!(
            prompt.contains("- k-607\n知识正文未在本提示词内展开"),
            "{}",
            prompt
        );
        assert!(
            prompt.contains("知识正文未在本提示词内展开，只能作为编号引用，不得编造内容。"),
            "{}",
            prompt
        );
        assert!(!prompt.contains("### 知识 k-607"), "{}", prompt);
    }

    #[test]
    fn confirm_records_knowledge_citation_in_citations_jsonl() {
        let (fixture, task, _outline) = ready_fixture("knowledge-citation");
        let citation = SectionDraft {
            section_no: 1,
            content: "知识条目指出试点工作需持续推进。\n\n其余内容由本章自行表述。".to_string(),
            citations: vec![SectionCitation {
                source_kind: CitationSourceKind::Knowledge,
                source_id: "k-607".to_string(),
                quote: "试点工作需持续推进".to_string(),
            }],
            segments: vec![],
        };
        let confirmed = confirm(&fixture, &task, citation, NOW + 5.0);
        assert_eq!(confirmed.citations_added, 1);
        let records = writing_records::list_citations(fixture.work(), &task.writing_id).unwrap();
        let knowledge: Vec<_> = records
            .into_iter()
            .filter(|record| record.source_kind == CitationSourceKind::Knowledge)
            .collect();
        assert_eq!(knowledge.len(), 1);
        assert_eq!(knowledge[0].source_id, "k-607");
        assert_eq!(knowledge[0].section_no, 1);
        assert_eq!(knowledge[0].paragraph_no, 1);
        let path = writing_records::citations_path(fixture.work(), &task.writing_id).unwrap();
        let text = fs::read_to_string(path).unwrap();
        assert!(text.contains("\"source_kind\":\"knowledge\""), "{text}");
        drop(fixture);
    }

    #[test]
    fn revise_prompt_targets_paragraph_and_apply_keeps_original_snapshot() {
        let (fixture, task, _outline) = ready_fixture("revise");
        confirm(
            &fixture,
            &task,
            draft(1, "本期完成三处试点。\n\n仍需补齐三项试点。"),
            NOW + 5.0,
        );
        let prompt = revise_section_prompt(
            fixture.work(),
            &SectionReviseRequest {
                writing_id: task.writing_id.clone(),
                section_no: 1,
                paragraph_no: Some(2),
                instruction_kind: "精简".to_string(),
                instruction: "第二段压缩到一句话".to_string(),
            },
        )
        .unwrap();
        assert_eq!(prompt.section_no, 1);
        assert_eq!(prompt.paragraph_no, Some(2));
        assert_eq!(prompt.instruction_kind, "精简");
        assert!(prompt.prompt.contains("第 2 段：仍需补齐三项试点。"), "{}", prompt.prompt);
        assert!(prompt.prompt.contains("精简"));
        assert!(prompt.prompt.contains("第二段压缩到一句话"));

        let revised = confirm(
            &fixture,
            &task,
            draft(1, "本期完成三处试点。\n\n三项试点仍待补齐。"),
            NOW + 6.0,
        );
        assert_eq!(revised.version, 3);
        let version2 = document_store::read_version(fixture.work(), &task.writing_id, 2)
            .unwrap()
            .content;
        assert!(version2.contains("仍需补齐三项试点。"), "{version2}");
        let current = read_section_state(fixture.work(), &task.writing_id, 1)
            .unwrap()
            .content
            .unwrap();
        assert!(current.contains("三项试点仍待补齐。"));
    }

    #[test]
    fn revise_rejects_bad_kind_missing_section_and_out_of_range_paragraph() {
        let (fixture, task, _outline) = ready_fixture("revise-reject");
        confirm(&fixture, &task, draft(1, "第一段虚构内容。\n\n第二段虚构内容。"), NOW + 5.0);
        let base = SectionReviseRequest {
            writing_id: task.writing_id.clone(),
            section_no: 1,
            paragraph_no: None,
            instruction_kind: "精简".to_string(),
            instruction: String::new(),
        };
        let error = revise_section_prompt(
            fixture.work(),
            &SectionReviseRequest {
                instruction_kind: "重写".to_string(),
                ..base.clone()
            },
        )
        .unwrap_err();
        assert!(error.contains("不在允许范围"), "{error}");

        let error = revise_section_prompt(
            fixture.work(),
            &SectionReviseRequest {
                section_no: 2,
                ..base.clone()
            },
        )
        .unwrap_err();
        assert!(error.contains("尚未确认"), "{error}");

        let error = revise_section_prompt(
            fixture.work(),
            &SectionReviseRequest {
                paragraph_no: Some(99),
                ..base
            },
        )
        .unwrap_err();
        assert!(error.contains("段落序号 99 不存在"), "{error}");
    }

    fn activate_style(work: &Path, document_type: &str, summary: &str) {
        use crate::style_card::{StyleCardDraft, StyleDimension, StyleDimensions, StyleStore};
        let store = StyleStore::for_work_root(work);
        fs::create_dir_all(store.root()).unwrap();
        let dim = || StyleDimension {
            summary: summary.to_string(),
            rules: vec!["合成规则：一句话一层意思。".to_string()],
        };
        let draft = StyleCardDraft {
            document_type: document_type.to_string(),
            dimensions: StyleDimensions {
                wording: dim(),
                sentence: dim(),
                paragraph: dim(),
                argument: dim(),
                format: dim(),
                taboo: dim(),
            },
            examples: Vec::new(),
            anti_examples: Vec::new(),
        };
        store.save_candidate(draft, NOW).unwrap();
        store.confirm(document_type, NOW + 1.0).unwrap();
    }

    #[test]
    fn section_prompt_injects_active_style_card_and_default_reference() {
        let (fixture, task, _outline) = ready_fixture("style-prompt");
        let default_prompt = generate_section_prompt(
            fixture.work(),
            &SectionGenerateRequest {
                writing_id: task.writing_id.clone(),
                section_no: 1,
            },
        )
        .unwrap()
        .prompt;
        assert!(
            default_prompt.contains("## 风格要求（三层组合）"),
            "{}",
            default_prompt
        );
        assert!(
            default_prompt.contains("#### 默认底稿：style-guide.md"),
            "{}",
            default_prompt
        );

        activate_style(fixture.work(), "年度总结", "合成章节风格：首句给结论");
        let styled = generate_section_prompt(
            fixture.work(),
            &SectionGenerateRequest {
                writing_id: task.writing_id.clone(),
                section_no: 1,
            },
        )
        .unwrap()
        .prompt;
        assert!(
            styled.contains("### 文稿类型风格：年度总结"),
            "{}",
            styled
        );
        assert!(
            styled.contains("合成章节风格：首句给结论"),
            "{}",
            styled
        );
        assert!(styled.contains("### 个人通用风格"), "{}", styled);
        assert!(!styled.contains("## 风格参考（默认底稿）"), "{}", styled);
    }

    #[test]
    fn section_prompt_keeps_short_material_full_without_excerpt_label() {
        let (fixture, task, outline) = ready_fixture("material-short");
        let section = find_section(&outline, 1).unwrap().clone();
        let mut material = material_store::read_material(fixture.work(), "m-607").unwrap();
        material.content = format!(
            "{}结尾标记：短素材完整正文。",
            "短素材内容".repeat(300)
        );
        let knowledge_ids = normalize_ids(effective_knowledge_ids(&task, &section));
        let prompt = build_section_prompt(
            &task,
            &outline,
            &section,
            &[material],
            &knowledge_ids,
            &[],
            None,
        );
        assert!(prompt.contains("正文：短素材内容"), "{}", prompt);
        assert!(prompt.contains("结尾标记：短素材完整正文。"), "{}", prompt);
        assert!(!prompt.contains("内容有节选"), "{}", prompt);
    }

    #[test]
    fn section_prompt_selects_long_material_by_keywords_within_budget() {
        let (fixture, task, outline) = ready_fixture("material-excerpt");
        let section = find_section(&outline, 1).unwrap().clone();
        let mut material = material_store::read_material(fixture.work(), "m-607").unwrap();
        let filler = "无关段落内容。".repeat(200);
        material.content = format!(
            "{filler}\n\n试点推进：本章材料记录三处试点已完成，审批环节偏慢。\n\n{filler}\n\n尾部独有标记"
        );
        let knowledge_ids = normalize_ids(effective_knowledge_ids(&task, &section));
        let prompt = build_section_prompt(
            &task,
            &outline,
            &section,
            &[material],
            &knowledge_ids,
            &[],
            None,
        );
        assert!(prompt.contains("三处试点已完成"), "{}", prompt);
        let body_line = prompt
            .lines()
            .find(|line| line.starts_with("正文（内容有节选）："))
            .expect("长素材命中关键词时应标注节选");
        assert!(
            body_line.chars().count() <= MAX_SECTION_MATERIAL_CHARS + 12,
            "{}",
            body_line.chars().count()
        );
        assert!(!prompt.contains("尾部独有标记"), "{}", prompt);
    }

    #[test]
    fn section_prompt_falls_back_to_leading_clip_without_material_hits() {
        let (fixture, task, outline) = ready_fixture("material-fallback");
        let section = find_section(&outline, 1).unwrap().clone();
        let mut material = material_store::read_material(fixture.work(), "m-607").unwrap();
        material.content = format!(
            "{}\n\n尾部独有标记",
            "服务保障按既定安排推进，材料已归档。".repeat(200)
        );
        let knowledge_ids = normalize_ids(effective_knowledge_ids(&task, &section));
        let prompt = build_section_prompt(
            &task,
            &outline,
            &section,
            &[material],
            &knowledge_ids,
            &[],
            None,
        );
        let body_line = prompt
            .lines()
            .find(|line| line.starts_with("正文（内容有节选）："))
            .expect("长素材无命中时仍应标注截断");
        assert!(
            body_line.chars().count() <= MAX_PROMPT_MATERIAL_CHARS + 12,
            "{}",
            body_line.chars().count()
        );
        assert!(!prompt.contains("尾部独有标记"), "{}", prompt);
    }

    #[test]
    fn outline_prompt_keeps_material_budget_at_two_thousand() {
        assert_eq!(MAX_PROMPT_MATERIAL_CHARS, 2_000);
        assert_eq!(MAX_SECTION_MATERIAL_CHARS, 4_000);
        let (fixture, task, _outline) = ready_fixture("outline-material-budget");
        let mut material = material_store::read_material(fixture.work(), "m-607").unwrap();
        material.content = format!("{}尾部独有标记", "开头素材正文".repeat(700));
        let template = WritingTemplate {
            key: "annual_summary".to_string(),
            label: "年度总结".to_string(),
            description: "合成模板".to_string(),
            document_types: vec![task.document_type.clone()],
            sections: vec![TemplateSection {
                heading: "工作概况".to_string(),
                sub_headings: Vec::new(),
                focus: "概括试点进展".to_string(),
            }],
        };
        let prompt =
            writing_outline::build_outline_prompt(&task, &template, &[material], &[]);
        assert!(prompt.contains("开头素材正文"), "{}", prompt);
        assert!(!prompt.contains("尾部独有标记"), "{}", prompt);
    }
}
