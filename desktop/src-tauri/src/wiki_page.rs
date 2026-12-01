//! Topic Wiki 页规范与 Frontmatter 读取（Plan 3）。
//!
//! 这一层只定义规范与读取口径，不写文件、不迁移存量卡片：
//!   * 五类 Wiki 页（topic / entity / method / case / question）与目录白名单；
//!   * `omnidesk.wiki.v1` Frontmatter；缺失字段按目录推断，解析失败按默认值处理；
//!   * 旧概念卡 / 方法卡继续按原目录读取，分别视为 concept / method；
//!   * 超长页只给出拆页提示，不阻止读取。
//!
//! 选择独立小模块而不是塞进 `knowledge_vault.rs`：目录与 Frontmatter 口径同时被
//! 索引、搜索和索引.md 生成复用，独立文件让这三处引用同一份常量，也避免把
//! 1700 行的库访问模块继续撑大。

use crate::vault_note::{normalize_tag, ParsedNote};

/// Wiki 页 Frontmatter 的 schema 标识。
pub const WIKI_SCHEMA: &str = "omnidesk.wiki.v1";

pub const WIKI_TYPE_TOPIC: &str = "topic";
pub const WIKI_TYPE_ENTITY: &str = "entity";
pub const WIKI_TYPE_METHOD: &str = "method";
pub const WIKI_TYPE_CASE: &str = "case";
pub const WIKI_TYPE_QUESTION: &str = "question";
/// 旧概念卡的类型；它不在五类新页里，但永久保留读取能力。
pub const WIKI_TYPE_CONCEPT: &str = "concept";

/// 五类新 Wiki 页（概念是旧类型，兼容读取但不在白名单内）。
pub const WIKI_TYPES: &[&str] = &[
    WIKI_TYPE_TOPIC,
    WIKI_TYPE_ENTITY,
    WIKI_TYPE_METHOD,
    WIKI_TYPE_CASE,
    WIKI_TYPE_QUESTION,
];

pub const WIKI_DIR_TOPIC: &str = "知识库/主题";
pub const WIKI_DIR_ENTITY: &str = "知识库/实体";
pub const WIKI_DIR_METHOD: &str = "知识库/方法";
pub const WIKI_DIR_CASE: &str = "知识库/案例";
pub const WIKI_DIR_QUESTION: &str = "知识库/问题";
/// 旧概念目录：继续合法读取，不要求迁移到新目录。
pub const WIKI_DIR_LEGACY_CONCEPT: &str = "知识库/概念";

/// 目录 → 缺省类型。方法目录同时是旧方法卡目录与新方法页目录。
pub const WIKI_DIRS: &[(&str, &str)] = &[
    (WIKI_DIR_TOPIC, WIKI_TYPE_TOPIC),
    (WIKI_DIR_ENTITY, WIKI_TYPE_ENTITY),
    (WIKI_DIR_METHOD, WIKI_TYPE_METHOD),
    (WIKI_DIR_CASE, WIKI_TYPE_CASE),
    (WIKI_DIR_QUESTION, WIKI_TYPE_QUESTION),
    (WIKI_DIR_LEGACY_CONCEPT, WIKI_TYPE_CONCEPT),
];

/// 进入「Wiki 页」索引小节的目录。
///
/// 概念 / 方法目录的页面已经在「概念」「方法」小节里，不重复列出。
pub const WIKI_INDEX_DIRS: &[&str] = &[
    WIKI_DIR_TOPIC,
    WIKI_DIR_ENTITY,
    WIKI_DIR_CASE,
    WIKI_DIR_QUESTION,
];

/// 索引.md 的 Wiki 小节标题。
pub const WIKI_INDEX_HEADING: &str = "Wiki 页";

/// Wiki Writer 的版本历史目录名（Plan 4）。
///
/// 目录位于 `知识库/.history`，以 `.` 开头本就会被扫描跳过；这里显式命名，
/// 让 `knowledge_vault` 的排除口径、写入器的路径校验与审计共用同一常量。
pub const WIKI_HISTORY_DIR_NAME: &str = ".history";

/// 超长页阈值：100 KiB 或 1200 行，任一满足即在索引里提示拆页。
/// 读取不受影响，阈值只用于 issue 提示。
pub const WIKI_MAX_BYTES: u64 = 100 * 1024;
pub const WIKI_MAX_LINES: usize = 1_200;

/// 页首一句话定义（正文第一段，不强制写成标题）。
pub const WIKI_DEFINITION_LABEL: &str = "一句话定义";

/// 人读分节约定（不强制解析）。顺序固定，缺节允许。
pub const WIKI_SECTIONS: &[&str] = &[
    "要点",
    "不同观点",
    "历史",
    "待研究",
    "相关",
    "来源",
];

/// Frontmatter 字段名规范（读取时对大小写宽容，写出时按此顺序）。
pub const WIKI_FRONTMATTER_FIELDS: &[&str] = &[
    "schema",
    "type",
    "title",
    "tags",
    "updated",
    "sources",
];

/// 新 Wiki 页的可复制模板。宿主不强制按此改写存量页，只给人读与模型参考。
pub const WIKI_PAGE_TEMPLATE: &str = "---
schema: omnidesk.wiki.v1
type: topic
title: 页面标题
tags: []
updated: YYYY-MM-DD
sources: []
---

一句话定义。

## 要点
- 事实与出处。

## 不同观点
- CONFLICT：甲来源说……；乙来源说……（并列，不裁决）

## 历史
- was「旧说法」until 日期，per source_id

## 待研究
- 知识缺口与推断标记。

## 相关
- [[相关页面]]

## 来源
- source_id = 原始资料路径
";
/// 「不同观点」里并列不裁决的标记。
pub const WIKI_CONFLICT_MARK: &str = "CONFLICT";
/// 「历史」里记录旧说法的标记。
pub const WIKI_HISTORY_MARK: &str = "was";

/// Wiki Frontmatter 的读取结果。缺失或解析失败一律给默认值。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WikiFrontmatter {
    pub schema: String,
    /// `type` 字段原值（小写）；为空表示未声明。
    pub declared_type: String,
    pub title: String,
    pub updated: String,
    /// 规范里的 tags 与 `vault_note` 一致，统一小写去重。
    pub tags: Vec<String>,
    /// source_id 列表；缺失为空。
    pub sources: Vec<String>,
}

fn text_of(value: &serde_yaml::Value) -> Option<String> {
    match value {
        serde_yaml::Value::String(s) => Some(s.trim().to_string()),
        serde_yaml::Value::Number(n) => Some(n.to_string()),
        serde_yaml::Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// 标量或标量列表 → 字符串列表。逗号与空白都当作标量内的分隔符，
/// 与旧 Frontmatter 的 tags 读法保持一致。
fn list_of(value: &serde_yaml::Value) -> Option<Vec<String>> {
    match value {
        serde_yaml::Value::String(s) => Some(
            s.split(',')
                .flat_map(|part| part.split_whitespace())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
        ),
        serde_yaml::Value::Sequence(items) => {
            let mut out = Vec::new();
            for item in items {
                match text_of(item) {
                    Some(text) if !text.is_empty() => out.push(text),
                    Some(_) => {}
                    None => return None,
                }
            }
            Some(out)
        }
        _ => None,
    }
}

/// 读取 Wiki Frontmatter。坏 YAML、非映射或缺失都返回默认值，不报错、不改原文。
pub fn parse_wiki_frontmatter(doc: &ParsedNote) -> WikiFrontmatter {
    let mut out = WikiFrontmatter::default();
    let Some(slice) = doc.frontmatter.as_ref() else {
        return out;
    };
    if slice.status != "yaml" {
        return out;
    }
    let Ok(serde_yaml::Value::Mapping(map)) = serde_yaml::from_str::<serde_yaml::Value>(&slice.raw)
    else {
        return out;
    };
    for (key, value) in map {
        let serde_yaml::Value::String(key) = key else {
            continue;
        };
        let key = key.to_ascii_lowercase();
        match key.as_str() {
            "schema" => out.schema = text_of(&value).unwrap_or_default(),
            "type" => {
                out.declared_type = text_of(&value)
                    .map(|text| text.to_ascii_lowercase())
                    .unwrap_or_default()
            }
            "title" => out.title = text_of(&value).unwrap_or_default(),
            "updated" => out.updated = text_of(&value).unwrap_or_default(),
            "tags" | "tag" => {
                if let Some(items) = list_of(&value) {
                    for item in items {
                        let tag = normalize_tag(&item);
                        if !tag.is_empty() && !out.tags.iter().any(|known| known == &tag) {
                            out.tags.push(tag);
                        }
                    }
                }
            }
            "sources" | "source" => {
                if let Some(items) = list_of(&value) {
                    for item in items {
                        let source = item.trim().to_string();
                        if !source.is_empty()
                            && !out.sources.iter().any(|known| known == &source)
                        {
                            out.sources.push(source);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// 类型名是否可识别：五类新页 + 旧概念。
pub fn is_known_wiki_type(value: &str) -> bool {
    let value = value.trim().to_ascii_lowercase();
    WIKI_TYPES.contains(&value.as_str()) || value == WIKI_TYPE_CONCEPT
}

/// 按目录推断类型；不在白名单目录内返回 None。
pub fn infer_wiki_type(relative_path: &str) -> Option<&'static str> {
    for (dir, kind) in WIKI_DIRS {
        if let Some(rest) = relative_path.strip_prefix(dir) {
            if let Some(rest) = rest.strip_prefix('/') {
                if !rest.is_empty() {
                    return Some(kind);
                }
            }
        }
    }
    None
}

/// 解析最终类型：Frontmatter 声明优先，其次目录推断，都不是则为空（非 Wiki 页）。
pub fn resolve_wiki_type(relative_path: &str, doc: &ParsedNote) -> String {
    let declared = parse_wiki_frontmatter(doc).declared_type;
    if is_known_wiki_type(&declared) {
        return declared;
    }
    infer_wiki_type(relative_path).unwrap_or("").to_string()
}

/// 索引与搜索共用的一次性读取：类型 + source_id 列表。
pub fn wiki_meta(relative_path: &str, doc: &ParsedNote) -> (String, Vec<String>) {
    let frontmatter = parse_wiki_frontmatter(doc);
    let kind = if is_known_wiki_type(&frontmatter.declared_type) {
        frontmatter.declared_type
    } else {
        infer_wiki_type(relative_path).unwrap_or("").to_string()
    };
    (kind, frontmatter.sources)
}

/// 是否进入索引.md 的「Wiki 页」小节（概念 / 方法目录不重复列出）。
pub fn in_wiki_index_section(relative_path: &str) -> bool {
    WIKI_INDEX_DIRS.iter().any(|dir| {
        relative_path
            .strip_prefix(dir)
            .and_then(|rest| rest.strip_prefix('/'))
            .is_some_and(|rest| !rest.is_empty())
    })
}

/// 是否达到拆页提示阈值。
pub fn is_over_long_page(bytes: u64, lines: usize) -> bool {
    bytes > WIKI_MAX_BYTES || lines > WIKI_MAX_LINES
}

/// 索引小节的一行。标题与摘要里的分隔符替换为全角符号，避免破坏表格语义。
pub fn wiki_index_line(
    title: &str,
    wiki_type: &str,
    tags: &[String],
    summary: &str,
    relative_path: &str,
) -> String {
    let path = relative_path
        .strip_prefix("知识库/")
        .unwrap_or(relative_path);
    let tags = if tags.is_empty() {
        "未分类".to_string()
    } else {
        tags.join(", ")
    };
    format!(
        "- [{}](<{}>) | type：{} | 标签：{} | {}",
        sanitize_cell(title),
        path,
        wiki_type,
        sanitize_cell(&tags),
        sanitize_cell(summary),
    )
}

fn sanitize_cell(text: &str) -> String {
    text.replace(['\n', '\r'], " ")
        .replace('|', "／")
        .replace('[', "【")
        .replace(']', "】")
}

/// 从正文取第一段非空文字作为「一句话说明」，最多 60 字。
pub fn summary_from_body(body: &str) -> String {
    for line in body.lines() {
        let text = line.trim().trim_start_matches('#').trim();
        if text.is_empty() {
            continue;
        }
        let chars: Vec<char> = text.chars().take(60).collect();
        return chars.into_iter().collect();
    }
    "待补充摘要".to_string()
}

/// 替换或追加「Wiki 页」小节，其余内容原样保留。
///
/// 幂等：输入已经与目标一致时返回同一字符串；没有 Wiki 页且原本没有该小节时
/// 不新增空小节。
pub fn apply_wiki_section(index: &str, rows: &[String]) -> String {
    let mut lines: Vec<String> = index.lines().map(str::to_string).collect();
    let heading = format!("## {WIKI_INDEX_HEADING}");
    let existing = lines.iter().position(|line| line.trim() == heading);
    if let Some(start) = existing {
        let end = lines[start + 1..]
            .iter()
            .position(|line| line.trim_start().starts_with("## "))
            .map(|offset| start + 1 + offset)
            .unwrap_or(lines.len());
        let mut block: Vec<String> = rows.to_vec();
        if end < lines.len() {
            block.push(String::new());
        }
        lines.splice(start + 1..end, block);
    } else {
        if rows.is_empty() {
            return index.to_string();
        }
        if lines.last().map(|line| !line.trim().is_empty()).unwrap_or(false) {
            lines.push(String::new());
        }
        lines.push(heading);
        lines.extend(rows.iter().cloned());
    }
    ensure_trailing_newline(&lines.join("\n"))
}

fn ensure_trailing_newline(text: &str) -> String {
    let mut out = text.to_string();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault_note::parse_note;

    const TOPIC: &str = "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: 专项检查\ntags: [监督, 专项检查]\nupdated: 2026-12-01\nsources: [src-ab12cdef3456, src-9876fedc]\n---\n\n一类单位专项检查频次、程序与档案要求。\n\n## 要点\n- 季度检查不得少于 7 次。\n";

    #[test]
    fn full_frontmatter_parses_all_fields() {
        let fm = parse_wiki_frontmatter(&parse_note(TOPIC));
        assert_eq!(fm.schema, WIKI_SCHEMA);
        assert_eq!(fm.declared_type, "topic");
        assert_eq!(fm.title, "专项检查");
        assert_eq!(fm.updated, "2026-12-01");
        assert_eq!(fm.tags, vec!["监督", "专项检查"]);
        assert_eq!(fm.sources, vec!["src-ab12cdef3456", "src-9876fedc"]);
    }

    #[test]
    fn missing_fields_fall_back_to_directory_and_empty_sources() {
        let doc = parse_note("---\ntags: [监督]\n---\n\n正文。\n");
        let (kind, sources) = wiki_meta("知识库/主题/专项检查.md", &doc);
        assert_eq!(kind, WIKI_TYPE_TOPIC);
        assert!(sources.is_empty());
        assert_eq!(parse_wiki_frontmatter(&doc).title, "");
    }

    #[test]
    fn broken_yaml_does_not_lose_directory_inference() {
        let doc = parse_note("---\ntype: [未闭合\n---\n\n正文仍可读。\n");
        assert_eq!(doc.frontmatter.as_ref().unwrap().status, "invalid");
        let (kind, sources) = wiki_meta("知识库/实体/市档案馆.md", &doc);
        assert_eq!(kind, WIKI_TYPE_ENTITY);
        assert!(sources.is_empty());
    }

    #[test]
    fn declared_type_wins_over_directory() {
        let doc = parse_note("---\ntype: case\n---\n\n正文。\n");
        assert_eq!(resolve_wiki_type("知识库/主题/某页.md", &doc), "case");
        let doc = parse_note("---\ntype: 未知\n---\n\n正文。\n");
        assert_eq!(resolve_wiki_type("知识库/主题/某页.md", &doc), "topic");
        assert_eq!(resolve_wiki_type("notes/普通笔记.md", &doc), "");
    }

    #[test]
    fn nested_paths_inherit_directory_type() {
        let doc = parse_note("---\ntitle: 子目录页\n---\n\n正文。\n");
        assert_eq!(resolve_wiki_type("知识库/主题/子目录/页.md", &doc), WIKI_TYPE_TOPIC);
        assert!(in_wiki_index_section("知识库/主题/子目录/页.md"));
    }

    #[test]
    fn legacy_concept_and_method_directories_stay_readable() {
        let doc = parse_note("---\ntags: [监督]\ndate: 2026-11-19\n---\n\n旧卡正文。\n");
        let (kind, sources) = wiki_meta("知识库/概念/留痕管理.md", &doc);
        assert_eq!(kind, WIKI_TYPE_CONCEPT);
        assert!(sources.is_empty());
        let (kind, _) = wiki_meta("知识库/方法/三审三校.md", &doc);
        assert_eq!(kind, WIKI_TYPE_METHOD);
    }

    #[test]
    fn scalar_sources_and_duplicates_are_normalized() {
        let doc = parse_note("---\nsources: src-a, src-b\n---\n\n正文。\n");
        let sources = parse_wiki_frontmatter(&doc).sources;
        assert_eq!(sources, vec!["src-a", "src-b"]);
        let doc = parse_note("---\nsources: [src-a, src-a, \"\"]\n---\n\n正文。\n");
        assert_eq!(parse_wiki_frontmatter(&doc).sources, vec!["src-a"]);
    }

    #[test]
    fn index_section_is_rebuilt_and_idempotent() {
        let rows = vec![
            wiki_index_line("专项检查", "topic", &["监督".into()], "一类单位检查要求。", "知识库/主题/专项检查.md"),
            wiki_index_line("市档案馆", "entity", &[], "市域档案保存主体。", "知识库/实体/市档案馆.md"),
        ];
        let base = "# 知识库索引\n\n## 概念\n- [旧卡](概念/旧卡.md) | 标签：监督 | 旧卡\n\n## 方法\n\n## 原始资料\n";
        let once = apply_wiki_section(base, &rows);
        assert!(once.contains("## 概念\n- [旧卡](概念/旧卡.md)"));
        assert!(once.contains("## Wiki 页"));
        assert!(once.contains("type：topic"));
        assert!(!once.contains("概念/旧卡.md) | type"));
        let twice = apply_wiki_section(&once, &rows);
        assert_eq!(once, twice);
        // 更新小节时只替换节内容。
        let changed = apply_wiki_section(&once, &rows[..1]);
        assert!(changed.contains("## 概念") && changed.contains("## 原始资料"));
        assert!(!changed.contains("市档案馆"));
    }

    #[test]
    fn empty_rows_do_not_add_a_new_section() {
        let base = "# 知识库索引\n\n## 概念\n\n## 方法\n";
        assert_eq!(apply_wiki_section(base, &[]), base);
        let no_trailing_newline = "# 知识库索引\n\n## 概念";
        assert_eq!(apply_wiki_section(no_trailing_newline, &[]), no_trailing_newline);
        let with_section = apply_wiki_section("# 知识库索引\n\n## Wiki 页\n", &[]);
        assert!(with_section.contains("## Wiki 页"));
    }

    #[test]
    fn long_page_threshold_is_inclusive_only_above() {
        assert!(!is_over_long_page(WIKI_MAX_BYTES, WIKI_MAX_LINES));
        assert!(is_over_long_page(WIKI_MAX_BYTES + 1, 10));
        assert!(is_over_long_page(10, WIKI_MAX_LINES + 1));
    }

    #[test]
    fn template_carries_schema_and_all_sections() {
        assert!(WIKI_PAGE_TEMPLATE.contains(&format!("schema: {WIKI_SCHEMA}")));
        for field in WIKI_FRONTMATTER_FIELDS {
            assert!(WIKI_PAGE_TEMPLATE.contains(&format!("{field}:")), "{field}");
        }
        for section in WIKI_SECTIONS {
            assert!(
                WIKI_PAGE_TEMPLATE.contains(&format!("## {section}")),
                "{section}"
            );
        }
        assert!(WIKI_PAGE_TEMPLATE.contains(WIKI_DEFINITION_LABEL));
        assert!(WIKI_PAGE_TEMPLATE.contains(WIKI_CONFLICT_MARK));
        assert!(WIKI_PAGE_TEMPLATE.contains(WIKI_HISTORY_MARK));
    }
}
