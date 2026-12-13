//! 写作提示词的知识注入源（从 writing_section 迁出；outline 与 section 共用，避免互环）。

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::path::Path;

pub const MAX_PROMPT_MATERIAL_CHARS: usize = 2_000;

/// 单条知识正文进入提示词的字数上限。
pub const MAX_PROMPT_KNOWLEDGE_CHARS: usize = 3_000;

/// 一次提示词内所有知识正文合计的字数上限。
pub const MAX_PROMPT_KNOWLEDGE_TOTAL_CHARS: usize = 15_000;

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

/// frontmatter 与正文分离。只认首行 `---` 的闭围栏写法，未闭合时按无 frontmatter 处理。
pub(crate) fn split_knowledge_frontmatter(content: &str) -> (String, Option<String>) {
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
pub(crate) fn knowledge_terms(keywords: &[String]) -> Vec<String> {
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
pub(crate) fn section_paragraphs(content: &str) -> Vec<String> {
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
pub(crate) fn knowledge_paragraph_score(paragraph: &str, terms: &[String]) -> usize {
    let lower = paragraph.to_lowercase();
    terms
        .iter()
        .filter(|term| lower.contains(term.as_str()))
        .map(|term| term.chars().count())
        .sum()
}
pub(crate) fn join_knowledge_paragraphs(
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

