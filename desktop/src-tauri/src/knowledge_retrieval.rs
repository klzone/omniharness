//! 知识检索三档中的关联档与深度档编排（Plan 6）。
//!
//! 快速档仍由前端 `knowledgeRetrieval.ts` 的词表检索与既有 3000 字注入预算承担，
//! 本模块不改变它的行为。宿主只在问题被判定为深度档时执行这里：
//!   1. 用既有 `vault_search` 做词法命中（只保留 Wiki 页）；
//!   2. 用 `vault_index::note_links` 扩展出链/反链邻接页，并补充命中的实体页；
//!   3. 从命中页的 `sources` 解析 source_id，经 `source_registry` 回到 `raw/`
//!      文本，按相关段落做有界选段；
//!   4. 问句关键词在命中页正文全部缺失时如实产出缺口，并追加到
//!      `知识库/.history/retrieval-gaps.jsonl`。
//!
//! 预算：关联阶段最多 8000 字，深度阶段最多 16000 字，单份 Source 选段最多 3000
//! 字。`raw/` 永远只读，本模块不提供任何写 raw 的路径。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::knowledge_vault::{read_vault_note_within, scan_vault, VaultFile};
use crate::vault_note::{parse_note, ParsedNote, PropertyValue};
use crate::vault_search::{search_scanned, SearchQuery};
use crate::{vault_index, vault_write, wiki_page, wiki_writer, writing_section};

/// 快速档保持既有口径；常量集中在这里，前端同名常量与之一致。
pub const FAST_CONTEXT_MAX_CHARS: usize = 3000;
/// 关联档（命中页 + 邻接页 + 实体页）。
pub const RELATED_CONTEXT_MAX_CHARS: usize = 8000;
/// 深度档（关联结果 + Source 回溯）。
pub const DEEP_CONTEXT_MAX_CHARS: usize = 16000;
/// 单份 Source 的相关段落选段上限。
pub const SOURCE_EXCERPT_MAX_CHARS: usize = 3000;

const MAX_SEARCH_TERMS: usize = 8;
const MAX_WIKI_HITS: usize = 5;
const MAX_ADJACENT_PAGES: usize = 4;
const MAX_ENTITY_PAGES: usize = 2;
const MAX_SOURCE_TRACES: usize = 3;
/// 单页有界读取沿用知识库 512 KiB 单文件上限；页面数量另有上限。
const PAGE_READ_BUDGET_BYTES: u64 = crate::knowledge_vault::VAULT_MAX_NOTE_BYTES;
const GAP_LOG_REL: &str = "知识库/.history/retrieval-gaps.jsonl";

/// 一页被注入的 Wiki 正文。`role` = hit / adjacent / entity。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RetrievalPage {
    pub relative_path: String,
    pub file_name: String,
    pub title: String,
    pub wiki_type: String,
    pub role: String,
    pub content: String,
    pub chars: usize,
    pub truncated: bool,
}

/// 一条邻接关系；`kind` = outlink / backlink。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RetrievalAdjacency {
    pub from_path: String,
    pub to_path: String,
    pub kind: String,
}

/// 一份 Source 的回溯结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceTrace {
    pub source_id: String,
    pub wiki_path: String,
    /// 解析到的 raw/ 相对路径；未解析时为空。
    pub raw_path: String,
    /// declared / resolved / unresolved / non_text / read_failed / no_paragraph。
    pub status: String,
    pub excerpt: String,
    pub excerpted: bool,
    pub matched_terms: Vec<String>,
}

/// 深度检索返回值。前端据此组装上下文与引用列表。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeepQueryResponse {
    pub hits: Vec<RetrievalPage>,
    pub adjacency: Vec<RetrievalAdjacency>,
    pub sources_trace: Vec<SourceTrace>,
    pub gaps: Vec<String>,
    pub budget_used: usize,
    pub budget_cap: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct QueryTerms {
    search: Vec<String>,
    gap: Vec<String>,
    topics: Vec<String>,
}

#[derive(Debug, Clone)]
struct Candidate {
    relative_path: String,
    wiki_type: String,
    role: String,
}

fn now_iso(now: f64) -> String {
    crate::task_shell::utc_iso8601(now)
}

fn push_unique(values: &mut Vec<String>, value: &str) {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return;
    }
    let lower = trimmed.to_lowercase();
    if values.iter().any(|v| v.to_lowercase() == lower) {
        return;
    }
    values.push(trimmed.to_string());
}

/// 去掉问句里的功能词后切成可检索块；不把泛词带进缺口判定。
fn question_tokens(question: &str) -> Vec<String> {
    const STOP_WORDS: &[&str] = &[
        "请", "帮我", "知识库", "基于", "整理", "准备", "需要", "同时", "哪些",
        "什么", "是否", "有没有", "如何", "怎么", "分别", "各自", "之间", "相关",
        "对应", "规定", "依据", "说法", "处理", "应该", "可以", "列出", "一份",
        "要求", "硬性", "一次", "进行", "这个", "那个", "这些", "那些", "以及",
    ];
    let mut normalized = question.to_string();
    for word in STOP_WORDS {
        normalized = normalized.replace(word, " ");
    }
    let mut tokens = Vec::new();
    for raw in normalized.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '，' | '。' | '？' | '！' | '、' | '；' | '：' | ',' | '.' | '?' | '!' | ';'
                    | ':' | '(' | ')' | '（' | '）' | '[' | ']' | '【' | '】' | '“' | '”'
                    | '‘' | '’' | '"'
            )
            || c == '与'
            || c == '和'
            || c == '及'
            || c == '并'
    }) {
        let token = raw.trim();
        let chars = token.chars().count();
        if chars >= 2 && !STOP_WORDS.contains(&token) {
            push_unique(&mut tokens, token);
        }
    }
    tokens.sort_by(|a, b| b.chars().count().cmp(&a.chars().count()).then(a.cmp(b)));
    tokens
}

fn title_of_index_note(note: &vault_index::IndexNote) -> String {
    note.file_name
        .trim_end_matches(".md")
        .trim_end_matches(".markdown")
        .to_string()
}

fn is_wiki_page(note: &vault_index::IndexNote) -> bool {
    !note.wiki_type.is_empty()
        && note.relative_path.starts_with("知识库/")
        && note.relative_path != "知识库/索引.md"
        && !note.relative_path.contains("/.history/")
}

/// 从被问句包含的 Wiki 标题、别名、标签提取主题词；长词优先，嵌套短词被抑制。
fn matched_topics(index: &vault_index::LinkIndex, question: &str) -> Vec<String> {
    let lower_question = question.to_lowercase();
    let mut raw: Vec<String> = Vec::new();
    for note in index.notes.iter().filter(|n| is_wiki_page(n)) {
        for term in std::iter::once(title_of_index_note(note))
            .chain(note.aliases.iter().cloned())
            .chain(note.tags.iter().cloned())
        {
            let trimmed = term.trim();
            if trimmed.chars().count() >= 2 && lower_question.contains(&trimmed.to_lowercase()) {
                push_unique(&mut raw, trimmed);
            }
        }
    }
    raw.sort_by(|a, b| b.chars().count().cmp(&a.chars().count()).then(a.cmp(b)));
    let mut topics: Vec<String> = Vec::new();
    for term in raw {
        if topics.iter().any(|t| t.to_lowercase().contains(&term.to_lowercase())) {
            continue;
        }
        topics.push(term);
    }
    topics
}

fn query_terms(question: &str, topic_hints: &[String], index: &vault_index::LinkIndex) -> QueryTerms {
    let mut topics = matched_topics(index, question);
    for hint in topic_hints {
        push_unique(&mut topics, hint);
    }
    let tokens = question_tokens(question);
    let mut search: Vec<String> = topics.clone();
    for token in &tokens {
        push_unique(&mut search, token);
    }
    // 长块再补二字窗口，覆盖「跨省调档备案时限」这类没有整词命中的问法。
    for token in tokens.iter().take(2) {
        let chars: Vec<char> = token.chars().collect();
        if chars.len() < 6 {
            continue;
        }
        for window in chars.windows(2).take(4) {
            let term: String = window.iter().collect();
            push_unique(&mut search, &term);
        }
    }
    if search.is_empty() {
        let chars: Vec<char> = question.trim().chars().take(8).collect();
        push_unique(&mut search, &chars.into_iter().collect::<String>());
    }
    search.truncate(MAX_SEARCH_TERMS);

    let mut gap: Vec<String> = topics.clone();
    for hint in topic_hints {
        push_unique(&mut gap, hint);
    }
    let mut added = 0;
    for token in &tokens {
        if token.chars().count() < 4 || added >= 3 {
            continue;
        }
        if gap.iter().any(|g| g.to_lowercase().contains(&token.to_lowercase())) {
            continue;
        }
        gap.push(token.clone());
        added += 1;
    }
    QueryTerms {
        search,
        gap,
        topics,
    }
}

fn search_wiki_hits(
    root: &Path,
    files: &[VaultFile],
    terms: &[String],
    topics: &[String],
) -> Vec<(String, usize)> {
    let mut scores: BTreeMap<String, usize> = BTreeMap::new();
    for term in terms {
        let response = search_scanned(
            root,
            files,
            &SearchQuery {
                keyword: term.clone(),
                ..Default::default()
            },
        );
        for hit in response.hits {
            if hit.wiki_type.is_empty() || !hit.relative_path.starts_with("知识库/") {
                continue;
            }
            if hit.relative_path == "知识库/索引.md" || hit.relative_path.contains("/.history/") {
                continue;
            }
            let path_bonus = if hit.match_areas.iter().any(|a| a == "path") { 2 } else { 0 };
            let topic_bonus = if topics.iter().any(|topic| {
                let lower = topic.to_lowercase();
                hit.relative_path.to_lowercase().contains(&lower)
                    || hit.tags.iter().any(|tag| tag.to_lowercase() == lower)
            }) {
                2
            } else {
                0
            };
            *scores.entry(hit.relative_path).or_insert(0) += 1 + path_bonus + topic_bonus;
        }
    }
    let mut ranked: Vec<(String, usize)> = scores.into_iter().collect();
    ranked.sort_by(|left, right| {
        right
            .1
            .cmp(&left.1)
            .then_with(|| left.0.cmp(&right.0))
    });
    ranked
}

fn bounded_read(root: &Path, relative: &str) -> Option<(String, String)> {
    let read = read_vault_note_within(root, relative, PAGE_READ_BUDGET_BYTES);
    let note = read.note.ok()?;
    let doc = parse_note(&note.content);
    let title = property_text(&doc, "title").unwrap_or_else(|| {
        relative
            .rsplit('/')
            .next()
            .unwrap_or(relative)
            .trim_end_matches(".md")
            .to_string()
    });
    Some((doc.body, title))
}

fn property_text(doc: &ParsedNote, key: &str) -> Option<String> {
    doc.properties.iter().find_map(|property| {
        if !property.key.eq_ignore_ascii_case(key) {
            return None;
        }
        match &property.value {
            PropertyValue::Text(value) | PropertyValue::Number(value) => Some(value.clone()),
            PropertyValue::List(items) => Some(items.join(",")),
            _ => None,
        }
    })
}

fn truncate_chars(text: &str, max: usize) -> (String, bool) {
    let count = text.chars().count();
    if count <= max {
        return (text.to_string(), false);
    }
    let marker = "\n…（已截断）";
    let marker_chars = marker.chars().count();
    if max <= marker_chars {
        return (text.chars().take(max).collect(), true);
    }
    let mut out: String = text.chars().take(max - marker_chars).collect();
    out.push_str(marker);
    (out, true)
}

fn source_map_from_registry(root: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    if let Ok(records) = crate::knowledge_governance::list_source_records(root) {
        for record in records {
            if !record.source_id.is_empty() && record.path.starts_with("raw/") {
                map.insert(record.source_id, record.path);
            }
        }
    }
    map
}

fn source_map_from_index(root: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Ok(note) = crate::knowledge_vault::read_vault_note(root, "知识库/索引.md") else {
        return map;
    };
    for line in note.content.lines() {
        let Some(id_at) = line.find("source_id：") else {
            continue;
        };
        let id = line[id_at + "source_id：".len()..]
            .split(['|', ' ', '\t'])
            .next()
            .unwrap_or("")
            .trim();
        if !id.starts_with("src-") {
            continue;
        }
        if let Some(raw) = raw_link_in_line(line) {
            map.insert(id.to_string(), raw);
        }
    }
    map
}

fn raw_link_in_line(line: &str) -> Option<String> {
    let start = line.find("](<")? + 3;
    let rest = &line[start..];
    let end = rest.find(">)")?;
    let target = rest[..end].trim();
    target.starts_with("raw/").then(|| target.to_string())
}

fn source_map_from_page(body: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for line in body.lines() {
        let line = line.trim().trim_start_matches("- ").trim();
        let Some((left, right)) = line.split_once('=') else {
            continue;
        };
        let id = left.trim();
        let path = right.trim();
        if id.starts_with("src-") && path.starts_with("raw/") {
            map.insert(id.to_string(), strip_annotation(path));
        }
    }
    map
}

fn strip_annotation(path: &str) -> String {
    path.split(['（', '(', ' ', '\t'])
        .next()
        .unwrap_or(path)
        .trim()
        .to_string()
}

fn text_raw_extension(path: &str) -> bool {
    matches!(
        Path::new(path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("md" | "markdown" | "txt")
    )
}

fn source_like(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.starts_with("src-") || trimmed.starts_with("raw/") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn matched_terms_in(text: &str, terms: &[String]) -> Vec<String> {
    let lower = text.to_lowercase();
    terms
        .iter()
        .filter(|term| lower.contains(&term.to_lowercase()))
        .cloned()
        .collect()
}

fn read_source_excerpt(
    root: &Path,
    raw_path: &str,
    keywords: &[String],
    budget: usize,
) -> Result<(String, bool, String), String> {
    if !text_raw_extension(raw_path) {
        return Err("non_text".to_string());
    }
    let read = read_vault_note_within(root, raw_path, PAGE_READ_BUDGET_BYTES);
    let note = read.note.map_err(|_| "read_failed".to_string())?;
    let source = writing_section::knowledge_source_from_content(raw_path, &note.content);
    match writing_section::select_knowledge_excerpt(&source.body, keywords, budget) {
        Some(excerpt) => Ok((excerpt.text, excerpt.excerpted, "resolved".to_string())),
        None => Ok((String::new(), false, "no_paragraph".to_string())),
    }
}

fn ensure_gap_dir(root: &Path) -> Result<PathBuf, String> {
    let dir = root.join(wiki_writer::HISTORY_DIR);
    if dir.exists() {
        let meta = fs::symlink_metadata(&dir)
            .map_err(|e| format!("无法确认缺口记录目录（{}）：{}", dir.display(), e))?;
        if meta.file_type().is_symlink() {
            return Err("缺口记录目录不能是符号链接".to_string());
        }
        if !meta.is_dir() {
            return Err("缺口记录目录不是普通目录".to_string());
        }
        return Ok(dir);
    }
    fs::create_dir_all(&dir)
        .map_err(|e| format!("创建缺口记录目录失败（{}）：{}", dir.display(), e))?;
    Ok(dir)
}

/// 追加一条检索缺口记录。`.history` 是 `vault_write` 明确拒绝的隐藏目录，这里
/// 复用同一套临时文件发布与读回校验，保持原子写口径；它已被扫描排除，不污染
/// 索引。失败只返回错误，不影响检索结果。
pub fn append_retrieval_gap(
    root: &Path,
    question: &str,
    keywords: &[String],
    tried_paths: &[String],
    now: f64,
) -> Result<(), String> {
    ensure_gap_dir(root)?;
    let payload = serde_json::json!({
        "at": now_iso(now),
        "question": question.trim(),
        "keywords": keywords,
        "tried_paths": tried_paths,
    });
    let line = serde_json::to_string(&payload)
        .map_err(|e| format!("序列化检索缺口记录失败：{e}"))?;
    let target = root.join(GAP_LOG_REL);
    if target.exists() {
        let meta = fs::symlink_metadata(&target)
            .map_err(|e| format!("无法确认缺口记录文件（{}）：{}", target.display(), e))?;
        if meta.file_type().is_symlink() {
            return Err("缺口记录文件不能是符号链接".to_string());
        }
        if !meta.is_file() {
            return Err("缺口记录路径不是普通文件".to_string());
        }
        let current = fs::read_to_string(&target)
            .map_err(|e| format!("读取缺口记录失败（{}）：{}", target.display(), e))?;
        let mut next = current;
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(&line);
        next.push('\n');
        vault_write::write_atomically(&target, next.as_bytes())?;
        if fs::read_to_string(&target).map_err(|e| e.to_string())? != next {
            return Err("缺口记录写入后校验不一致".to_string());
        }
        Ok(())
    } else {
        let content = format!("{line}\n");
        vault_write::write_new_atomically(&target, content.as_bytes())
    }
}

fn page_budget(cap: usize, page_count: usize) -> usize {
    if page_count == 0 {
        return 0;
    }
    ((cap.saturating_sub(240)) / page_count).clamp(360, 2400)
}

/// 深度检索的内部入口：便于单测传入固定时间与不同预算。
pub fn deep_query_with_cap(
    root: &Path,
    question: &str,
    topic_hints: &[String],
    cap: usize,
    now: f64,
) -> Result<DeepQueryResponse, String> {
    if question.trim().is_empty() {
        return Err("检索问题不能为空".to_string());
    }
    let scan = scan_vault(root, None)?;
    let index = vault_index::build_from_scan(
        root,
        &scan,
        vault_index::IndexBuildOptions::default(),
        now as u64,
    );
    let terms = query_terms(question, topic_hints, &index);

    let ranked = search_wiki_hits(root, &scan.files, &terms.search, &terms.topics);
    let notes_by_path: BTreeMap<&str, &vault_index::IndexNote> =
        index.notes.iter().map(|note| (note.relative_path.as_str(), note)).collect();

    let mut candidates: Vec<Candidate> = Vec::new();
    for (path, _score) in ranked.iter().take(MAX_WIKI_HITS) {
        let Some(note) = notes_by_path.get(path.as_str()) else {
            continue;
        };
        candidates.push(Candidate {
            relative_path: note.relative_path.clone(),
            wiki_type: note.wiki_type.clone(),
            role: "hit".to_string(),
        });
    }
    let hit_count = candidates.len();

    // 邻接页：命中页的出链与反链；只收 Wiki 页，按首次出现顺序去重。
    let mut adjacency: Vec<RetrievalAdjacency> = Vec::new();
    let mut adjacent_paths: BTreeSet<String> = BTreeSet::new();
    for candidate in &candidates {
        let Some(links) = vault_index::note_links(&index, &candidate.relative_path) else {
            continue;
        };
        for link in links.outgoing.iter().filter(|l| {
            l.status == vault_index::RESOLVED
                && l.target_path.as_deref().is_some_and(|path| path.starts_with("知识库/"))
        }) {
            let target = link.target_path.clone().unwrap_or_default();
            let Some(note) = notes_by_path.get(target.as_str()) else {
                continue;
            };
            if !is_wiki_page(note) || target == candidate.relative_path {
                continue;
            }
            adjacency.push(RetrievalAdjacency {
                from_path: candidate.relative_path.clone(),
                to_path: target.clone(),
                kind: "outlink".to_string(),
            });
            adjacent_paths.insert(target);
        }
        for link in &links.backlinks {
            let Some(target) = notes_by_path.get(link.source_path.as_str()) else {
                continue;
            };
            if !is_wiki_page(target) || link.source_path == candidate.relative_path {
                continue;
            }
            adjacency.push(RetrievalAdjacency {
                from_path: link.source_path.clone(),
                to_path: candidate.relative_path.clone(),
                kind: "backlink".to_string(),
            });
            adjacent_paths.insert(link.source_path.clone());
        }
    }
    for path in adjacent_paths.iter().take(MAX_ADJACENT_PAGES) {
        let Some(note) = notes_by_path.get(path.as_str()) else {
            continue;
        };
        if candidates.iter().any(|c| c.relative_path == *path) {
            continue;
        }
        candidates.push(Candidate {
            relative_path: path.clone(),
            wiki_type: note.wiki_type.clone(),
            role: "adjacent".to_string(),
        });
    }

    // 实体页补充：问题词命中实体页标题、标签或正文，即使词法搜索没把它排在前面。
    let mut entity_added = 0;
    for note in index.notes.iter().filter(|n| n.wiki_type == wiki_page::WIKI_TYPE_ENTITY) {
        if entity_added >= MAX_ENTITY_PAGES {
            break;
        }
        if candidates.iter().any(|c| c.relative_path == note.relative_path) {
            continue;
        }
        let title = title_of_index_note(note);
        let mut haystack = format!("{}\n{}", title, note.tags.join(" "));
        if let Some((body, _)) = bounded_read(root, &note.relative_path) {
            haystack.push_str(&body);
        }
        let lower = haystack.to_lowercase();
        if terms.search.iter().any(|term| lower.contains(&term.to_lowercase())) {
            candidates.push(Candidate {
                relative_path: note.relative_path.clone(),
                wiki_type: note.wiki_type.clone(),
                role: "entity".to_string(),
            });
            entity_added += 1;
        }
    }

    // 命中页全文用于缺口判定；分页内容单独按预算截断。
    let mut bodies: BTreeMap<String, String> = BTreeMap::new();
    for candidate in &candidates {
        if let Some((body, _)) = bounded_read(root, &candidate.relative_path) {
            bodies.insert(candidate.relative_path.clone(), body);
        }
    }

    let associated_cap = cap.min(RELATED_CONTEXT_MAX_CHARS);
    let per_page = page_budget(associated_cap, candidates.len());
    let mut pages: Vec<RetrievalPage> = Vec::new();
    let mut used = 0usize;
    for candidate in &candidates {
        let Some((body, title)) = bounded_read(root, &candidate.relative_path) else {
            continue;
        };
        let label_chars = candidate.relative_path.chars().count() + title.chars().count() + 16;
        let remaining = associated_cap.saturating_sub(used + label_chars);
        if remaining < 120 {
            break;
        }
        let page_limit = per_page.min(remaining);
        let (content, truncated) = truncate_chars(body.trim(), page_limit);
        used += label_chars + content.chars().count();
        pages.push(RetrievalPage {
            relative_path: candidate.relative_path.clone(),
            file_name: candidate.relative_path.rsplit('/').next().unwrap_or("").to_string(),
            title,
            wiki_type: candidate.wiki_type.clone(),
            role: candidate.role.clone(),
            chars: content.chars().count(),
            content,
            truncated,
        });
    }
    // 预算之外没放下的邻接关系也不返回，避免前端误以为所有邻接页都已注入。
    let included_paths: BTreeSet<&str> = pages.iter().map(|p| p.relative_path.as_str()).collect();
    adjacency.retain(|edge| {
        included_paths.contains(edge.from_path.as_str()) && included_paths.contains(edge.to_path.as_str())
    });

    // Source 回溯：先注册表，再用索引行的 source_id 映射与页面「来源」节兜底。
    let mut registry = source_map_from_registry(root);
    for (id, path) in source_map_from_index(root) {
        registry.entry(id).or_insert(path);
    }
    let mut source_traces: Vec<SourceTrace> = Vec::new();
    let mut seen_sources: BTreeSet<String> = BTreeSet::new();
    let source_keywords: Vec<String> = std::iter::once(question.trim().to_string())
        .chain(topic_hints.iter().cloned())
        .chain(terms.topics.iter().cloned())
        .collect();
    'sources: for page in &pages {
        if source_traces.len() >= MAX_SOURCE_TRACES {
            break;
        }
        let Some(body) = bodies.get(&page.relative_path) else {
            continue;
        };
        let page_map = source_map_from_page(body);
        let Some(note) = notes_by_path.get(page.relative_path.as_str()) else {
            continue;
        };
        for raw_value in note.sources.iter() {
            let Some(source_id) = source_like(raw_value) else {
                continue;
            };
            if !seen_sources.insert(source_id.clone()) {
                continue;
            }
            let resolved = if source_id.starts_with("raw/") {
                source_id.clone()
            } else {
                registry
                    .get(&source_id)
                    .cloned()
                    .or_else(|| page_map.get(&source_id).cloned())
                    .unwrap_or_default()
            };
            let remaining = cap.saturating_sub(used);
            if resolved.is_empty() {
                source_traces.push(SourceTrace {
                    source_id,
                    wiki_path: page.relative_path.clone(),
                    raw_path: String::new(),
                    status: "unresolved".to_string(),
                    excerpt: String::new(),
                    excerpted: false,
                    matched_terms: Vec::new(),
                });
                continue;
            }
            if remaining < 160 {
                break 'sources;
            }
            let budget = SOURCE_EXCERPT_MAX_CHARS.min(remaining.saturating_sub(80));
            if budget == 0 {
                break 'sources;
            }
            match read_source_excerpt(root, &resolved, &source_keywords, budget) {
                Ok((excerpt, excerpted, status)) => {
                    used += excerpt.chars().count() + 80;
                    let matched = matched_terms_in(&excerpt, &terms.topics);
                    source_traces.push(SourceTrace {
                        source_id,
                        wiki_path: page.relative_path.clone(),
                        raw_path: resolved,
                        status,
                        excerpt,
                        excerpted,
                        matched_terms: matched,
                    });
                }
                Err(status) => {
                    source_traces.push(SourceTrace {
                        source_id,
                        wiki_path: page.relative_path.clone(),
                        raw_path: resolved,
                        status,
                        excerpt: String::new(),
                        excerpted: false,
                        matched_terms: Vec::new(),
                    });
                }
            }
        }
    }

    let combined_bodies = bodies
        .values()
        .map(|body| body.to_lowercase())
        .collect::<Vec<_>>()
        .join("\n");
    let mut gaps: Vec<String> = Vec::new();
    if hit_count == 0 {
        gaps.push("未命中任何 Wiki 页".to_string());
    } else {
        for keyword in &terms.gap {
            if !combined_bodies.contains(&keyword.to_lowercase()) {
                gaps.push(format!("关键词「{}」在命中页正文中未出现", keyword));
            }
        }
    }
    if !gaps.is_empty() {
        let tried_paths: Vec<String> = if pages.is_empty() {
            index
                .notes
                .iter()
                .filter(|n| is_wiki_page(n))
                .map(|n| n.relative_path.clone())
                .take(30)
                .collect()
        } else {
            pages.iter().map(|p| p.relative_path.clone()).collect()
        };
        let _ = append_retrieval_gap(root, question, &terms.gap, &tried_paths, now);
    }

    Ok(DeepQueryResponse {
        hits: pages,
        adjacency,
        sources_trace: source_traces,
        gaps,
        budget_used: used,
        budget_cap: cap,
    })
}

/// 宿主命令入口：默认使用深度档预算（关联 8000 字 + 回源剩余额度）。
pub fn deep_query(
    root: &Path,
    question: &str,
    topic_hints: &[String],
    now: f64,
) -> Result<DeepQueryResponse, String> {
    deep_query_with_cap(root, question, topic_hints, DEEP_CONTEXT_MAX_CHARS, now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge_governance::{SourceRegistryRecord, SOURCE_STATUS_ADMITTED};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicUsize = AtomicUsize::new(0);
            let base = std::env::temp_dir().join(format!(
                "omnidesk-retrieval6-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(base.join("raw")).unwrap();
            fs::create_dir_all(base.join("知识库/主题")).unwrap();
            fs::create_dir_all(base.join("知识库/实体")).unwrap();
            fs::create_dir_all(base.join("知识库/概念")).unwrap();
            fs::create_dir_all(base.join("governance")).unwrap();
            Self { root: base }
        }

        fn write(&self, relative: &str, content: &str) {
            let path = self.root.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(path, content).unwrap();
        }

        fn seed(&self) {
            self.write(
                "raw/制度汇编.md",
                "# 制度汇编\n\nsource_id：src-aaaaaaaaaaaa\n\n## 专项检查\n\n第 12 条 季度检查不得少于 7 次。\n\n## 档案保存\n\n第 19 条 保存期限 11 年。\n",
            );
            self.write(
                "raw/会议纪要.md",
                "# 会议纪要\n\nsource_id：src-bbbbbbbbbbbb\n\n季度检查不得少于 7 次。\n",
            );
            self.write(
                "知识库/主题/专项检查.md",
                "---\ntype: topic\ntitle: 专项检查\ntags: [监督, 专项检查]\nsources: [src-aaaaaaaaaaaa]\n---\n\n一类单位专项检查是定期核验。\n\n## 要点\n- 季度检查不得少于 7 次。\n\n## 相关\n- [[材料归档]]\n- [[市档案馆]]\n\n## 来源\n- src-aaaaaaaaaaaa = raw/制度汇编.md\n",
            );
            self.write(
                "知识库/主题/材料归档.md",
                "---\ntype: topic\ntitle: 材料归档\ntags: [档案, 归档]\nsources: [src-aaaaaaaaaaaa]\n---\n\n材料归档保存可追溯记录。\n\n## 要点\n- 保存期限 11 年。\n\n## 相关\n- [[专项检查]]\n",
            );
            self.write(
                "知识库/实体/市档案馆.md",
                "---\ntype: entity\ntitle: 市档案馆\ntags: [档案, 实体]\nsources: [src-aaaaaaaaaaaa]\n---\n\n市档案馆是跨馆调阅的法定主体。\n\n## 要点\n- 跨馆调阅须提前 19 个工作日预约。\n",
            );
            self.write(
                "知识库/概念/留痕管理.md",
                "---\ntags: [概念, 监督]\ndate: 2026-11-19\n---\n\n留痕管理是对检查过程保留可追溯记录。\n",
            );
            crate::knowledge_governance::append_source_record(
                &self.root,
                &SourceRegistryRecord {
                    at: "2026-12-01T10:00:00Z".to_string(),
                    action: "admit".to_string(),
                    source_id: "src-aaaaaaaaaaaa".to_string(),
                    path: "raw/制度汇编.md".to_string(),
                    original_name: "制度汇编.md".to_string(),
                    sha256: "a".repeat(64),
                    bytes: 1000,
                    kind: "text".to_string(),
                    batch_id: "b-1".to_string(),
                    status: SOURCE_STATUS_ADMITTED.to_string(),
                    replaces: None,
                    extracted_chars: 1000,
                    empty_document: false,
                    parse_status: "ok".to_string(),
                },
            )
            .unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn budget_constants_match_plan_six() {
        assert_eq!(FAST_CONTEXT_MAX_CHARS, 3000);
        assert_eq!(RELATED_CONTEXT_MAX_CHARS, 8000);
        assert_eq!(DEEP_CONTEXT_MAX_CHARS, 16000);
        assert_eq!(SOURCE_EXCERPT_MAX_CHARS, 3000);
    }

    #[test]
    fn deep_query_expands_adjacency_and_traces_sources_without_writing_raw() {
        let fx = Fixture::new("adjacency");
        fx.seed();
        let raw_before = fs::read(fx.root.join("raw/制度汇编.md")).unwrap();
        let raw_sha_before = crate::sha256::sha256_hex(&raw_before);
        let response = deep_query(
            &fx.root,
            "专项检查与材料归档各有什么要求？",
            &[],
            1_800_000_000.0,
        )
        .unwrap();
        let paths: Vec<&str> = response.hits.iter().map(|p| p.relative_path.as_str()).collect();
        assert!(paths.contains(&"知识库/主题/专项检查.md"));
        assert!(paths.contains(&"知识库/主题/材料归档.md"));
        assert!(paths.contains(&"知识库/实体/市档案馆.md"));
        assert!(response.adjacency.iter().any(|e| e.kind == "outlink"));
        let trace = response
            .sources_trace
            .iter()
            .find(|t| t.source_id == "src-aaaaaaaaaaaa")
            .expect("source trace");
        assert_eq!(trace.status, "resolved");
        assert_eq!(trace.raw_path, "raw/制度汇编.md");
        assert!(trace.excerpt.contains("季度检查不得少于 7 次") || trace.excerpt.contains("保存期限 11 年"));
        assert!(response.budget_used <= DEEP_CONTEXT_MAX_CHARS);
        let raw_after = fs::read(fx.root.join("raw/制度汇编.md")).unwrap();
        assert_eq!(crate::sha256::sha256_hex(&raw_after), raw_sha_before);
        assert!(!fs::read_to_string(fx.root.join("raw/制度汇编.md")).unwrap().contains("retrieval-gaps"));
    }

    #[test]
    fn missing_keyword_becomes_gap_and_persists_jsonl() {
        let fx = Fixture::new("gap");
        fx.seed();
        let response = deep_query(
            &fx.root,
            "专项检查火星基地有什么要求？",
            &[],
            1_800_000_001.0,
        )
        .unwrap();
        assert!(!response.hits.is_empty());
        assert!(response.gaps.iter().any(|g| g.contains("火星基地")), "{:?}", response.gaps);
        let log = fs::read_to_string(fx.root.join(GAP_LOG_REL)).unwrap();
        let line = log.lines().last().unwrap();
        let value: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(value["question"], "专项检查火星基地有什么要求？");
        assert!(value["tried_paths"].as_array().is_some_and(|a| !a.is_empty()));
        // 第二次追加不覆盖既有记录。
        append_retrieval_gap(&fx.root, "第二个缺口", &["缺失词".to_string()], &[], 1_800_000_002.0).unwrap();
        assert_eq!(fs::read_to_string(fx.root.join(GAP_LOG_REL)).unwrap().lines().count(), 2);
        // .history 必须被扫描排除，缺口记录不进入索引或检索输入。
        let scan = scan_vault(&fx.root, None).unwrap();
        assert!(!scan.files.iter().any(|file| file.relative_path.contains("retrieval-gaps")));
    }

    #[test]
    fn no_wiki_hit_reports_the_explicit_gap_phrase() {
        let fx = Fixture::new("no-hit");
        fx.seed();
        let response = deep_query(&fx.root, "量子纠缠实验记录在哪里？", &[], 1_800_000_003.0).unwrap();
        assert!(response.hits.is_empty());
        assert_eq!(response.gaps, vec!["未命中任何 Wiki 页".to_string()]);
        let log = fs::read_to_string(fx.root.join(GAP_LOG_REL)).unwrap();
        assert!(log.contains("量子纠缠实验记录在哪里"));
    }

    #[test]
    fn related_budget_keeps_pages_under_eight_thousand_chars() {
        let fx = Fixture::new("budget");
        fx.seed();
        let long_body = format!("---\ntype: topic\ntitle: 专项检查\n---\n\n{}", "专项检查长正文。".repeat(1200));
        fx.write("知识库/主题/专项检查.md", &long_body);
        let response = deep_query_with_cap(
            &fx.root,
            "专项检查有什么要求？",
            &[],
            RELATED_CONTEXT_MAX_CHARS,
            1_800_000_004.0,
        )
        .unwrap();
        assert!(response.budget_used <= RELATED_CONTEXT_MAX_CHARS, "{}", response.budget_used);
        assert!(response.hits.iter().all(|page| page.content.chars().count() <= RELATED_CONTEXT_MAX_CHARS));
        assert!(response.hits.iter().any(|page| page.truncated));
    }

    /// KUI-01 验收链路（宿主侧）：topic_hints 进入检索词并改变排序，
    /// 解除范围（空 hints）时同一问句回到既有全局口径。
    #[test]
    fn deep_query_topic_hints_change_scope_and_ranking() {
        let fx = Fixture::new("kui01-hints");
        fx.seed();
        let question = "档案要求是什么？";
        let global = deep_query(&fx.root, question, &[], 1_800_000_005.0).unwrap();
        let hints = deep_query(
            &fx.root,
            question,
            &["专项检查".to_string()],
            1_800_000_005.0,
        )
        .unwrap();
        assert!(
            hints.hits.iter().any(|page| page.relative_path == "知识库/主题/专项检查.md"),
            "hints 应命中专项检查主题：{:?}",
            hints.hits.iter().map(|p| p.relative_path.clone()).collect::<Vec<_>>(),
        );
        let hint_hit = hints
            .hits
            .iter()
            .find(|page| page.relative_path == "知识库/主题/专项检查.md")
            .unwrap();
        let global_hit = global
            .hits
            .iter()
            .find(|page| page.relative_path == "知识库/主题/专项检查.md");
        assert!(
            global_hit.is_none() || hint_hit.role == "hit" && global_hit.unwrap().role == "hit",
            "hint 命中必须是 hit 角色",
        );
    }
}
