//! 写作助手后端（OD-WT-810）。
//!
//! 宿主负责三件事：
//!   * 按评估 4.3 的上下文预算组装助手提示词，只发送节选并与全文分离；
//!   * 校验模型输出（reply + 可选 action），动作名与必要参数必须命中白名单；
//!   * 追加与读取 写作/<writing_id>/assistant.jsonl，作为对话上下文真源。
//!
//! 另提供只读一致性检查：字数偏离、空章节、相邻重复段落、引用原文失配、
//! 引用来源停用与中文句末标点缺失。检查只调用 writing_records 的读取函数，
//! 不写任何文件，也不修改正文或引用记录。
//!
//! 证据等级：本文件为 static（源码事实）；模块内测试为 script（cargo test）。

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::material_store::{self, WritingMaterial};
use crate::style_card;
use crate::worklog_records::{is_safe_id, write_replace_atomically};
use crate::writing_outline::WritingOutline;
use crate::writing_records;
use crate::writing_section::{self, KnowledgeSource};
use crate::writing_store::{self, WritingTask};

/// 助手消息日志文件名（与评估 4.4 一致）。
pub const ASSISTANT_FILE: &str = "assistant.jsonl";
/// 日志文件大小上限：2MB。
pub const LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// 日志读取与保留的最大条数。
pub const LOG_MAX_MESSAGES: usize = 200;
/// 进入提示词的最近对话轮数（一轮为用户 + 助手两条）。
pub const HISTORY_ROUNDS: usize = 6;
pub const HISTORY_MESSAGES: usize = HISTORY_ROUNDS * 2;
/// 单条助手回复上限，防止把整篇正文塞回对话。
pub const MAX_REPLY_CHARS: usize = 20_000;
/// 本轮用户消息上限。
pub const MAX_USER_TEXT_CHARS: usize = 4_000;
/// 选中文字入参上限；真正注入提示词的预算仍是 3000 字。
pub const MAX_SELECTION_INPUT_CHARS: usize = 12_000;

pub const BUDGET_TOTAL: usize = 180_000;
pub const BUDGET_BRIEF: usize = 1_200;
pub const BUDGET_OUTLINE: usize = 3_000;
pub const BUDGET_CURRENT_SECTION: usize = 24_000;
pub const BUDGET_NEIGHBOR: usize = 800;
pub const BUDGET_SELECTION: usize = 6_000;
pub const BUDGET_MATERIAL_LIST: usize = 120_000;
pub const MAX_SINGLE_MATERIAL_CHARS: usize = 20_000;
pub const BUDGET_STYLE: usize = 3_000;
pub const BUDGET_HISTORY: usize = 8_000;

/// 动作白名单：动作名与必要参数。新增动作必须同步更新这里与测试。
pub const ASSISTANT_ACTIONS: &[(&str, &[&str])] = &[
    ("search_knowledge", &["keywords"]),
    ("search_worklog", &["keyword"]),
    ("search_tasks", &["keyword"]),
    ("search_web", &["query"]),
    ("save_material", &["material_id"]),
    ("generate_outline", &[]),
    ("generate_section", &["section_no"]),
    ("revise_selection", &["section_no", "instruction"]),
];

pub const ROLE_USER: &str = "user";
pub const ROLE_ASSISTANT: &str = "assistant";

pub const SEVERITY_MUST: &str = "必须处理";
pub const SEVERITY_IMPORTANT: &str = "重要";
pub const SEVERITY_OPTIONAL: &str = "可选";

/// 日志中的一行。读取时容忍旧行缺少可选字段，写出时六个键齐全。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AssistantMessage {
    pub at: String,
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub action: Option<Value>,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub model: Option<String>,
}

/// 追加消息的输入。at 由宿主补，不接受界面伪造时间。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AssistantMessageDraft {
    pub role: String,
    pub text: String,
    pub action: Option<Value>,
    pub result: Option<Value>,
    pub model: Option<String>,
}

/// 消息列表回执；truncated 表示磁盘上还有更早的记录被读取上限截掉。
#[derive(Debug, Clone, Serialize)]
pub struct AssistantHistory {
    pub messages: Vec<AssistantMessage>,
    pub truncated: bool,
}

/// 消息日志命令入参。带 message 时先追加再读取，保持命令基线只增六项。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AssistantMessagesRequest {
    pub writing_id: String,
    pub message: Option<AssistantMessageDraft>,
}

/// 提示词请求。section_no、selection 可选；user_text 为本轮用户消息。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AssistantPromptRequest {
    pub writing_id: String,
    pub section_no: Option<u32>,
    pub selection: Option<String>,
    pub user_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextSegment {
    pub key: String,
    pub label: String,
    pub chars: usize,
    pub limit: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextDigest {
    pub budget: usize,
    pub total_chars: usize,
    pub truncated: bool,
    pub segments: Vec<ContextSegment>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AssistantPrompt {
    pub prompt: String,
    pub context_digest: ContextDigest,
    pub writing_id: String,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}

/// 动作参数使用 JSON 对象，便于前端原样执行白名单动作。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AssistantAction {
    pub name: String,
    pub params: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AssistantReply {
    pub reply: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<AssistantAction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsistencyIssue {
    pub kind: String,
    pub section_no: u32,
    /// 段落序号，1 起；0 表示章节级问题。
    pub paragraph_no: u32,
    pub description: String,
    pub severity: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConsistencyReport {
    pub writing_id: String,
    pub issues: Vec<ConsistencyIssue>,
    pub must_count: usize,
    pub important_count: usize,
    pub optional_count: usize,
}

/// 组装提示词所需数据。纯函数入参，便于用合成数据验证预算与裁剪。
pub struct PromptInputs<'a> {
    pub task: &'a WritingTask,
    pub outline: Option<&'a WritingOutline>,
    pub sections: &'a BTreeMap<u32, String>,
    pub current_section_no: Option<u32>,
    pub selection: Option<&'a str>,
    pub style: Option<&'a str>,
    pub materials: &'a [WritingMaterial],
    pub knowledge: &'a [KnowledgeSource],
    pub history: &'a [AssistantMessage],
    pub user_text: &'a str,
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

fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalized_text(value: &str) -> String {
    value.chars().filter(|c| !c.is_whitespace()).collect()
}

fn non_whitespace_chars(value: &str) -> usize {
    value.chars().filter(|c| !c.is_whitespace()).count()
}

fn clip_with_notice(value: &str, limit: usize) -> (String, bool) {
    let chars: Vec<char> = value.trim().chars().collect();
    if chars.len() <= limit {
        return (chars.iter().collect(), false);
    }
    const NOTICE: &str = "\n（内容有节选）";
    let notice_chars = NOTICE.chars().count();
    let keep = limit.saturating_sub(notice_chars);
    if keep < 20 {
        return (chars.iter().take(limit).collect(), true);
    }
    let mut out: String = chars[..keep].iter().collect();
    out.push_str(NOTICE);
    (out, true)
}

struct BudgetAllocator {
    remaining: usize,
    truncated: bool,
    segments: Vec<ContextSegment>,
}

impl BudgetAllocator {
    fn new() -> Self {
        Self {
            remaining: BUDGET_TOTAL,
            truncated: false,
            segments: Vec::new(),
        }
    }

    fn take(&mut self, key: &str, label: &str, cap: usize, raw: Option<String>) -> Option<String> {
        let raw = raw.filter(|value| !value.trim().is_empty())?;
        let limit = cap.min(self.remaining);
        if limit < 40 {
            self.truncated = true;
            self.segments.push(ContextSegment {
                key: key.to_string(),
                label: label.to_string(),
                chars: 0,
                limit: cap,
                truncated: true,
            });
            return Some("（本段超出上下文预算，已省略）".to_string());
        }
        let (text, truncated) = clip_with_notice(&raw, limit);
        let used = text.chars().count();
        self.remaining = self.remaining.saturating_sub(used);
        if truncated {
            self.truncated = true;
        }
        self.segments.push(ContextSegment {
            key: key.to_string(),
            label: label.to_string(),
            chars: used,
            limit: cap,
            truncated,
        });
        Some(text)
    }

    fn digest(&self) -> ContextDigest {
        ContextDigest {
            budget: BUDGET_TOTAL,
            total_chars: BUDGET_TOTAL - self.remaining,
            truncated: self.truncated,
            segments: self.segments.clone(),
        }
    }
}

fn brief_summary(task: &WritingTask) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "标题：{}", task.title.trim());
    let _ = writeln!(out, "类型：{}", task.document_type.trim());
    let _ = writeln!(out, "目的：{}", task.writing_purpose.trim());
    let _ = writeln!(out, "受众：{}", task.audience.trim());
    let _ = writeln!(out, "时间范围：{}", task.writing_period.trim());
    let _ = writeln!(out, "主题：{}", task.topic.trim());
    let _ = writeln!(out, "预计篇幅：{}", task.expected_length.trim());
    let _ = writeln!(out, "写作风格：{}", task.writing_style.trim());
    let requirements: Vec<&str> = task
        .requirements
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if requirements.is_empty() {
        let _ = writeln!(out, "写作要求：（未填写）");
    } else {
        let _ = writeln!(out, "写作要求：");
        for line in requirements {
            let _ = writeln!(out, "- {line}");
        }
    }
    out
}

fn outline_summary(outline: &WritingOutline) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "标题：{}", outline.title.trim());
    for section in &outline.sections {
        let focus = one_line(&section.focus);
        let _ = writeln!(
            out,
            "第{}章 {}（重点：{}；预计 {} 字）",
            section.no,
            section.heading.trim(),
            clip_chars(&focus, 120),
            section.expected_words
        );
    }
    out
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

fn expand_selection(content: &str, selection: &str) -> String {
    let paragraphs = section_paragraphs(content);
    let target = normalized_text(selection);
    if target.is_empty() {
        return selection.trim().to_string();
    }
    let Some(index) = paragraphs
        .iter()
        .position(|paragraph| normalized_text(paragraph).contains(&target))
    else {
        return selection.trim().to_string();
    };
    let start = index.saturating_sub(1);
    let end = (index + 2).min(paragraphs.len());
    paragraphs[start..end].join("\n\n")
}

fn neighbor_block(
    outline: Option<&WritingOutline>,
    sections: &BTreeMap<u32, String>,
    current_no: u32,
    label: &str,
    offset: isize,
) -> Option<String> {
    let outline = outline?;
    let index = outline.sections.iter().position(|section| section.no == current_no)?;
    let target = index as isize + offset;
    if target < 0 || target as usize >= outline.sections.len() {
        return Some(format!("{label}：（无）"));
    }
    let section = &outline.sections[target as usize];
    let body = match sections.get(&section.no) {
        Some(content) if !content.trim().is_empty() => clip_chars(content, BUDGET_NEIGHBOR),
        _ => format!("尚未写作；大纲重点：{}", clip_chars(&section.focus, 160)),
    };
    Some(format!(
        "{label}（第{}章 {}）：{}",
        section.no,
        section.heading.trim(),
        body
    ))
}

fn material_content_blocks(materials: &[WritingMaterial]) -> String {
    let mut out = String::new();
    for (idx, material) in materials.iter().enumerate() {
        let date = material.event_date.as_deref().unwrap_or("日期未知");
        let loc = material
            .source_location
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or("来源未知");
        let body = if !material.content.trim().is_empty() {
            material.content.trim()
        } else {
            material.source_quote.trim()
        };
        let _ = writeln!(
            out,
            "### [S{}] {}（{} · {} · {}）\n{}\n",
            idx + 1,
            clip_chars(&material.title, 120),
            material.material_id,
            date,
            clip_chars(loc, 120),
            clip_chars(body, MAX_SINGLE_MATERIAL_CHARS)
        );
    }
    out
}

fn knowledge_title_list(sources: &[KnowledgeSource]) -> String {
    let mut out = String::new();
    for source in sources {
        let updated = source.updated_at.as_deref().unwrap_or("时效未知");
        let _ = writeln!(
            out,
            "- {}｜{}｜{}",
            source.id,
            clip_chars(&source.relative_path, 80),
            updated
        );
    }
    out
}

fn role_label(role: &str) -> &str {
    match role {
        ROLE_ASSISTANT => "助手",
        _ => "用户",
    }
}

fn format_history(messages: &[AssistantMessage]) -> Option<String> {
    let start = messages.len().saturating_sub(HISTORY_MESSAGES);
    let recent = &messages[start..];
    let lines: Vec<String> = recent
        .iter()
        .map(|message| {
            format!(
                "{}：{}",
                role_label(&message.role),
                clip_chars(&one_line(&message.text), 600)
            )
        })
        .collect();
    if lines.is_empty() {
        return None;
    }
    let mut selected: Vec<&str> = Vec::new();
    let mut used = 0usize;
    for line in lines.iter().rev() {
        let cost = line.chars().count() + 1;
        if used + cost > BUDGET_HISTORY && !selected.is_empty() {
            break;
        }
        used += cost;
        selected.push(line);
        if used >= BUDGET_HISTORY {
            break;
        }
    }
    selected.reverse();
    Some(selected.join("\n"))
}

fn render_block(prompt: &mut String, heading: &str, body: Option<&str>) {
    let Some(body) = body else {
        return;
    };
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## {heading}");
    prompt.push_str(body.trim_end());
    prompt.push('\n');
}

fn action_contract() -> String {
    let mut names = String::new();
    for (name, required) in ASSISTANT_ACTIONS {
        let keys = if required.is_empty() {
            "无必填参数".to_string()
        } else {
            required.join("、")
        };
        let _ = writeln!(names, "- {name}：{keys}");
    }
    format!(
        "只输出 JSON，不输出解释性文字。结构固定为：\n{{\"reply\":\"给用户看的回答\",\"action\":{{\"name\":\"动作名\",\"params\":{{}}}}}}\n\
action 可省略或为 null，表示纯回答。动作名只能是以下八项之一：\n{names}\
参数必须是 JSON 对象；检索词、编号与修改要求按上面列出的必要键填写。\
调用 search_web 时，params.query 必须提炼为 2–5 个紧凑的核心实词（含年份、事件或产品名，如「2026年12月 大模型 Agent 发布」），严禁照抄用户原话、吐槽、反问句或「根据上下文/帮我找」等口语指令。\
不要声称已执行动作；生成、检索与预览都由前端在用户侧触发。\
改写或替换选中文字时，reply 只包含替换选区的新文字本身，不要输出说明、前缀、引导语，也不要用引号包裹。\
不得虚构事实、数字、机构、人名或文号；缺少资料就直说。"
    )
}

/// 按预算表组装提示词。返回提示词与分段统计。
pub fn assemble_assistant_prompt(inputs: PromptInputs<'_>) -> (String, ContextDigest) {
    let current_no = inputs
        .current_section_no
        .or_else(|| inputs.outline.and_then(|outline| outline.sections.first().map(|s| s.no)))
        .or_else(|| inputs.sections.keys().next().copied())
        .unwrap_or(1);

    let mut allocator = BudgetAllocator::new();
    let brief = allocator.take(
        "brief",
        "简报摘要",
        BUDGET_BRIEF,
        Some(brief_summary(inputs.task)),
    );
    let outline = allocator.take(
        "outline",
        "已确认大纲",
        BUDGET_OUTLINE,
        inputs.outline.map(outline_summary),
    );
    let current_body = inputs.sections.get(&current_no).cloned();
    let current = allocator.take(
        "current_section",
        "当前章节",
        BUDGET_CURRENT_SECTION,
        current_body,
    );

    let selection_raw = inputs
        .selection
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|selection| {
            let exact = format!(
                "用户选中：『{selection}』（{} 字）——只改写这部分，其余上下文仅用于理解，不得改写。",
                non_whitespace_chars(selection)
            );
            match inputs.sections.get(&current_no) {
                Some(content) => {
                    let context = expand_selection(content, selection);
                    format!(
                        "{exact}\n\n选中部分所在段落及前后段（仅供理解，不得整体改写）：\n\n{context}"
                    )
                }
                None => exact,
            }
        });
    let selection = allocator.take("selection", "选中文字", BUDGET_SELECTION, selection_raw);
    let style = allocator.take(
        "style",
        "风格段",
        BUDGET_STYLE,
        inputs.style.map(str::to_string),
    );

    let mut material_list = material_content_blocks(inputs.materials);
    let knowledge_list = knowledge_title_list(inputs.knowledge);
    if !knowledge_list.trim().is_empty() {
        if !material_list.trim().is_empty() {
            material_list.push('\n');
        }
        material_list.push_str("#### 关联知识库\n");
        material_list.push_str(&knowledge_list);
    }
    let materials = allocator.take(
        "materials",
        "本稿已选来源正文",
        BUDGET_MATERIAL_LIST,
        Some(material_list),
    );

    let prev = allocator.take(
        "prev_section",
        "上一章摘要",
        BUDGET_NEIGHBOR,
        neighbor_block(inputs.outline, inputs.sections, current_no, "上一章", -1),
    );
    let next = allocator.take(
        "next_section",
        "下一章摘要",
        BUDGET_NEIGHBOR,
        neighbor_block(inputs.outline, inputs.sections, current_no, "下一章", 1),
    );
    let history = allocator.take(
        "history",
        "最近对话",
        BUDGET_HISTORY,
        format_history(inputs.history),
    );

    let is_free_writing =
        inputs.task.document_type.trim() == crate::writing_store::TYPE_FREE_WRITING;
    let mut prompt = String::new();
    if is_free_writing {
        prompt.push_str(
            "你是 OmniDesk 的中文深度写作搭档。请认真通读下面提供的简报、大纲、当前章节、\
相邻章节摘要、选中文字与「本稿已选来源正文」后协作写作；未在来源里出现的事实或数字不得编造。\
回答要像真人搭档一样自然、简短、有主见，说人话，避免公文腔和「一是/二是/三是」套话。\n",
        );
    } else {
        prompt.push_str(
            "你是 OmniDesk 的中文写作助手。只依据下面提供的简报、已确认大纲、当前章节、\
相邻章节摘要、选中文字与「本稿已选来源正文」回答；未提供的事实不得猜测。\
回答要具体、简短，先给结论再给依据。\n",
        );
    }
    render_block(&mut prompt, "一、简报摘要", brief.as_deref());
    render_block(&mut prompt, "二、已确认大纲", outline.as_deref());
    if let Some(body) = current.as_deref() {
        let heading = inputs
            .outline
            .and_then(|outline| {
                outline
                    .sections
                    .iter()
                    .find(|section| section.no == current_no)
                    .map(|section| {
                        format!(
                            "三、当前章节（第{}章 {}）",
                            section.no,
                            section.heading.trim()
                        )
                    })
            })
            .unwrap_or_else(|| format!("三、当前章节（第{current_no}章）"));
        render_block(&mut prompt, &heading, Some(body));
    }
    if prev.is_some() || next.is_some() {
        let mut block = String::new();
        if let Some(prev) = prev {
            block.push_str(&prev);
            block.push('\n');
        }
        if let Some(next) = next {
            block.push_str(&next);
            block.push('\n');
        }
        render_block(&mut prompt, "四、相邻章节摘要", Some(&block));
    }
    render_block(
        &mut prompt,
        "五、用户精确选中的文字（含前后段作为理解上下文）",
        selection.as_deref(),
    );
    render_block(&mut prompt, "六、本稿已选来源正文", materials.as_deref());
    render_block(&mut prompt, "七、风格要求", style.as_deref());
    render_block(&mut prompt, "八、最近对话", history.as_deref());

    let user_text = inputs.user_text.trim();
    if !user_text.is_empty() {
        render_block(&mut prompt, "九、用户消息", Some(user_text));
    }

    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 十、输出契约");
    prompt.push_str(&action_contract());
    prompt.push('\n');
    (prompt, allocator.digest())
}

fn configured_knowledge_root(config_dir: &Path) -> Option<PathBuf> {
    let root = crate::settings::configured_knowledge_vault_root(config_dir).ok()??;
    crate::knowledge_vault::assert_vault_root_allowed(&root, config_dir.parent()).ok()
}

fn load_knowledge(config_dir: &Path, ids: &[String]) -> Vec<KnowledgeSource> {
    match configured_knowledge_root(config_dir) {
        Some(root) => writing_section::load_knowledge_sources(&root, ids),
        None => Vec::new(),
    }
}

/// 读取任务、正文、引用与风格，组装本轮助手提示词。不写文件。
pub fn build_assistant_prompt(
    root: &Path,
    config_dir: &Path,
    request: &AssistantPromptRequest,
) -> Result<AssistantPrompt, String> {
    let writing_id = request.writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    if !is_safe_id(writing_id) {
        return Err(format!("写作任务编号不合法：{writing_id:?}"));
    }
    let task = writing_store::read_writing_task(root, writing_id)?;

    let outline = match crate::document_store::read_outline(root, writing_id)? {
        Some(markdown) => Some(crate::writing_outline::parse_outline_markdown(&markdown)?),
        None => None,
    };

    let sections = match crate::document_store::read_body(root, writing_id)? {
        Some(body) => writing_section::parse_body_sections(&body)?,
        None => BTreeMap::new(),
    };

    if let (Some(section_no), Some(outline)) = (request.section_no, outline.as_ref()) {
        if !outline
            .sections
            .iter()
            .any(|section| section.no == section_no)
        {
            return Err(format!("章节 {section_no} 不在已确认大纲内。"));
        }
    }

    let selection = request
        .selection
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(selection) = selection {
        if selection.chars().count() > MAX_SELECTION_INPUT_CHARS {
            return Err(format!(
                "选中文字过长（最多 {MAX_SELECTION_INPUT_CHARS} 字）。"
            ));
        }
    }

    let user_text = request.user_text.trim();
    if user_text.chars().count() > MAX_USER_TEXT_CHARS {
        return Err(format!(
            "助手消息过长（最多 {MAX_USER_TEXT_CHARS} 字）。"
        ));
    }

    let mut materials = Vec::new();
    for id in &task.selected_material_ids {
        if let Ok(material) = material_store::read_material(root, id) {
            materials.push(material);
        }
    }
    let knowledge = load_knowledge(config_dir, &task.selected_knowledge_ids);
    let style = style_card::style_section_for(root, &task.document_type)?;
    let history = list_assistant_messages(root, writing_id)?.messages;

    let (prompt, context_digest) = assemble_assistant_prompt(PromptInputs {
        task: &task,
        outline: outline.as_ref(),
        sections: &sections,
        current_section_no: request.section_no,
        selection,
        style: style.as_deref(),
        materials: &materials,
        knowledge: &knowledge,
        history: &history,
        user_text,
    });

    Ok(AssistantPrompt {
        prompt,
        context_digest,
        writing_id: task.writing_id,
        masked: false,
        masked_id_card: 0,
        masked_phone: 0,
    })
}

fn required_param_present(key: &str, params: &Map<String, Value>) -> Result<(), String> {
    let Some(value) = params.get(key) else {
        return Err(format!("动作参数缺少必要键「{key}」。"));
    };
    if value.is_null() {
        return Err(format!("动作参数「{key}」不能为 null。"));
    }
    if key == "section_no" {
        let number = value
            .as_u64()
            .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
            .ok_or_else(|| "动作参数 section_no 必须是正整数。".to_string())?;
        if number == 0 {
            return Err("动作参数 section_no 必须是正整数。".to_string());
        }
        return Ok(());
    }
    if key == "keywords" {
        let ok = match value {
            Value::String(text) => !text.trim().is_empty(),
            Value::Array(items) => {
                !items.is_empty()
                    && items.iter().all(|item| {
                        item.as_str()
                            .map(|text| !text.trim().is_empty())
                            .unwrap_or(false)
                    })
            }
            _ => false,
        };
        if !ok {
            return Err("动作参数 keywords 必须是非空字符串或非空字符串数组。".to_string());
        }
        return Ok(());
    }
    let ok = value
        .as_str()
        .map(|text| !text.trim().is_empty())
        .unwrap_or(false);
    if !ok {
        return Err(format!("动作参数「{key}」必须是非空字符串。"));
    }
    Ok(())
}

/// 校验模型输出。允许 Markdown 围栏与前后解释文字，但结构必须符合契约。
pub fn validate_assistant_result(result_text: &str) -> Result<AssistantReply, String> {
    let text = result_text.trim();
    if text.is_empty() {
        return Err("助手结果为空。".to_string());
    }
    let value = crate::knowledge_ingest::parse_result_text(text)
        .map_err(|error| format!("助手结果不是合法 JSON：{error}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "助手结果必须是 JSON 对象。".to_string())?;
    for key in object.keys() {
        if key != "reply" && key != "action" {
            return Err(format!("助手结果含未约定字段「{key}」。"));
        }
    }
    let reply = object
        .get("reply")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "助手结果缺少非空 reply。".to_string())?;
    if reply.chars().count() > MAX_REPLY_CHARS {
        return Err(format!("助手回复过长（最多 {MAX_REPLY_CHARS} 字）。"));
    }

    let action = match object.get("action") {
        None | Some(Value::Null) => None,
        Some(Value::Object(action)) => {
            for key in action.keys() {
                if key != "name" && key != "params" {
                    return Err(format!("action 含未约定字段「{key}」。"));
                }
            }
            let name = action
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "action 缺少非空 name。".to_string())?;
            let Some((_, required)) = ASSISTANT_ACTIONS.iter().find(|(known, _)| *known == name)
            else {
                return Err(format!("动作「{name}」不在宿主白名单内。"));
            };
            let required: &[&str] = *required;
            let params = match action.get("params") {
                None | Some(Value::Null) => Map::new(),
                Some(Value::Object(params)) => params.clone(),
                Some(_) => return Err("action.params 必须是 JSON 对象。".to_string()),
            };
            for &key in required {
                required_param_present(key, &params)?;
            }
            Some(AssistantAction {
                name: name.to_string(),
                params,
            })
        }
        Some(_) => return Err("action 必须是 JSON 对象或 null。".to_string()),
    };

    Ok(AssistantReply {
        reply: reply.to_string(),
        action,
    })
}

/// 日志路径 写作/<writing_id>/assistant.jsonl。
pub fn assistant_log_path(root: &Path, writing_id: &str) -> Result<PathBuf, String> {
    Ok(writing_records::writing_records_dir(root, writing_id)?.join(ASSISTANT_FILE))
}

fn ensure_log_dir(path: &Path) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("日志路径没有父目录：{}", path.display()))?;
    match fs::symlink_metadata(parent) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!("日志目录不是普通目录：{}", parent.display()));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建日志目录失败（{}）：{e}", parent.display()))?;
        }
        Err(error) => {
            return Err(format!(
                "无法确认日志目录（{}）：{error}",
                parent.display()
            ))
        }
    }
    Ok(())
}

fn trim_log_file(path: &Path) -> Result<(), String> {
    let raw = fs::read(path).map_err(|e| format!("读取助手日志失败：{e}"))?;
    let mut lines: Vec<&[u8]> = raw
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .collect();
    let mut changed = false;
    if lines.len() > LOG_MAX_MESSAGES {
        lines = lines.split_off(lines.len() - LOG_MAX_MESSAGES);
        changed = true;
    }
    let mut kept: Vec<&[u8]> = Vec::new();
    let mut used = 0usize;
    for line in lines.iter().rev() {
        let cost = line.len() + 1;
        if used + cost > LOG_MAX_BYTES as usize && !kept.is_empty() {
            changed = true;
            break;
        }
        used += cost;
        kept.push(line);
    }
    kept.reverse();
    if !changed {
        return Ok(());
    }
    let mut rebuilt: Vec<u8> = Vec::with_capacity(used);
    for line in kept {
        rebuilt.extend_from_slice(line);
        rebuilt.push(b'\n');
    }
    write_replace_atomically(path, &rebuilt)
}

/// 追加一条消息，并在超过 200 条或 2MB 时保留最新记录。
pub fn append_assistant_message(
    root: &Path,
    writing_id: &str,
    message: &AssistantMessage,
) -> Result<usize, String> {
    if message.role != ROLE_USER && message.role != ROLE_ASSISTANT {
        return Err(format!("消息角色不合法：{:?}", message.role));
    }
    if message.text.trim().is_empty() {
        return Err("消息内容不能为空。".to_string());
    }
    if message.at.trim().is_empty() {
        return Err("消息时间不能为空。".to_string());
    }
    let path = assistant_log_path(root, writing_id)?;
    ensure_log_dir(&path)?;

    if path.exists() {
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("无法确认助手日志（{}）：{e}", path.display()))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!("助手日志不是普通文件：{}", path.display()));
        }
    }
    let line = serde_json::to_string(message).map_err(|e| format!("序列化消息失败：{e}"))?;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("打开助手日志失败（{}）：{e}", path.display()))?;
    file.write_all(line.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_data())
        .map_err(|e| format!("写入助手日志失败：{e}"))?;
    drop(file);
    trim_log_file(&path)?;
    Ok(list_assistant_messages(root, writing_id)?.messages.len())
}

/// 读取最近 200 条且不超过 2MB 的消息，保持时间顺序。
pub fn list_assistant_messages(root: &Path, writing_id: &str) -> Result<AssistantHistory, String> {
    let path = assistant_log_path(root, writing_id)?;
    if !path.exists() {
        return Ok(AssistantHistory {
            messages: Vec::new(),
            truncated: false,
        });
    }
    let meta = fs::symlink_metadata(&path)
        .map_err(|e| format!("无法确认助手日志（{}）：{e}", path.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!("助手日志不是普通文件：{}", path.display()));
    }
    let length = meta.len();
    let start = length.saturating_sub(LOG_MAX_BYTES);
    let mut bytes = Vec::new();
    {
        let mut file = fs::File::open(&path)
            .map_err(|e| format!("读取助手日志失败（{}）：{e}", path.display()))?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| format!("定位助手日志失败：{e}"))?;
        file.read_to_end(&mut bytes)
            .map_err(|e| format!("读取助手日志失败：{e}"))?;
    }
    let mut truncated = start > 0;
    if start > 0 {
        if let Some(index) = bytes.iter().position(|byte| *byte == b'\n') {
            bytes.drain(..=index);
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    let total_lines = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count();
    let mut messages: Vec<AssistantMessage> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<AssistantMessage>(line).ok())
        .collect();
    if messages.len() > LOG_MAX_MESSAGES {
        let keep = messages.len() - LOG_MAX_MESSAGES;
        messages.drain(..keep);
        truncated = true;
    }
    if total_lines > messages.len() {
        truncated = true;
    }
    Ok(AssistantHistory {
        messages,
        truncated,
    })
}

fn severity_for(kind: &str) -> &'static str {
    match kind {
        "empty_section" | "citation_mismatch" => SEVERITY_MUST,
        "length_deviation" | "citation_superseded" => SEVERITY_IMPORTANT,
        _ => SEVERITY_OPTIONAL,
    }
}

fn issue(
    kind: &str,
    section_no: u32,
    paragraph_no: u32,
    description: String,
) -> ConsistencyIssue {
    ConsistencyIssue {
        kind: kind.to_string(),
        section_no,
        paragraph_no,
        description,
        severity: severity_for(kind).to_string(),
    }
}

fn is_terminal_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '。' | '！'
            | '？'
            | '…'
            | '.'
            | '!'
            | '?'
            | '”'
            | '』'
            | '」'
            | '）'
            | '】'
            | '》'
            | '’'
            | '"'
            | ')'
            | ']'
            | '\''
    )
}

fn needs_terminal_punctuation(paragraph: &str) -> bool {
    let Some(last) = paragraph.chars().rev().find(|c| !c.is_whitespace()) else {
        return false;
    };
    if is_terminal_punctuation(last) {
        return false;
    }
    let code = last as u32;
    if last.is_ascii_alphanumeric()
        || (0x4E00..=0x9FFF).contains(&code)
        || (0x3400..=0x4DBF).contains(&code)
    {
        return true;
    }
    // 段落以逗号、分号或顿号等非终止标点收尾，同样算缺少句末标点。
    !last.is_whitespace()
}

/// 纯函数：根据大纲、正文与引用记录生成确定性问题列表。
pub fn check_consistency(
    outline: &WritingOutline,
    sections: &BTreeMap<u32, String>,
    citations: &[writing_records::CitationRecord],
) -> Vec<ConsistencyIssue> {
    let mut issues = Vec::new();

    for section in &outline.sections {
        let content = sections
            .get(&section.no)
            .map(|value| value.trim())
            .unwrap_or("");
        if content.is_empty() {
            issues.push(issue(
                "empty_section",
                section.no,
                0,
                format!("第{}章「{}」还没有正文。", section.no, section.heading.trim()),
            ));
            continue;
        }
        let actual = non_whitespace_chars(content);
        let expected = section.expected_words as usize;
        if expected > 0 {
            let deviation = (actual as f64 - expected as f64).abs() / expected as f64;
            if deviation > 0.4 {
                issues.push(issue(
                    "length_deviation",
                    section.no,
                    0,
                    format!(
                        "第{}章实际约 {} 字，预计 {} 字，偏离 {:.0}%（超过 40%）。",
                        section.no,
                        actual,
                        expected,
                        deviation * 100.0
                    ),
                ));
            }
        }

        let paragraphs = section_paragraphs(content);
        let mut previous: Option<String> = None;
        for (index, paragraph) in paragraphs.iter().enumerate() {
            let normalized = normalized_text(paragraph);
            if let Some(prev) = previous.as_ref() {
                if normalized.chars().count() >= 4 && *prev == normalized {
                    issues.push(issue(
                        "duplicate_paragraph",
                        section.no,
                        index as u32 + 1,
                        format!(
                            "第{}章第 {} 段与上一段完全相同，请合并或改写。",
                            section.no,
                            index + 1
                        ),
                    ));
                }
            }
            previous = Some(normalized);
            if needs_terminal_punctuation(paragraph) {
                issues.push(issue(
                    "punctuation_missing",
                    section.no,
                    index as u32 + 1,
                    format!(
                        "第{}章第 {} 段结尾缺少中文句末标点。",
                        section.no,
                        index + 1
                    ),
                ));
            }
        }
    }

    for citation in citations {
        let paragraphs = sections
            .get(&citation.section_no)
            .map(|content| section_paragraphs(content))
            .unwrap_or_default();
        let paragraph = citation
            .paragraph_no
            .checked_sub(1)
            .and_then(|index| paragraphs.get(index as usize));
        let matched = paragraph
            .map(|text| normalized_text(text).contains(&normalized_text(&citation.quote)))
            .unwrap_or(false);
        if !matched {
            issues.push(issue(
                "citation_mismatch",
                citation.section_no,
                citation.paragraph_no,
                format!(
                    "第{}章第 {} 段的引用原文「{}」已不在当前正文中。",
                    citation.section_no,
                    citation.paragraph_no,
                    clip_chars(&citation.quote, 40)
                ),
            ));
        }
        if let Some(superseded) = citation.superseded.as_ref() {
            issues.push(issue(
                "citation_superseded",
                citation.section_no,
                citation.paragraph_no,
                format!(
                    "第{}章第 {} 段引用的来源 {} 已停用（{}）。",
                    citation.section_no,
                    citation.paragraph_no,
                    superseded.material_id,
                    superseded.reason
                ),
            ));
        }
    }

    issues
}

/// 只读一致性检查包装：读取任务、大纲、正文与引用后调用纯函数。
pub fn consistency_check(root: &Path, writing_id: &str) -> Result<ConsistencyReport, String> {
    let writing_id = writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    if !is_safe_id(writing_id) {
        return Err(format!("写作任务编号不合法：{writing_id:?}"));
    }
    let task = writing_store::read_writing_task(root, writing_id)?;
    let markdown = crate::document_store::read_outline(root, &task.writing_id)?
        .ok_or_else(|| "尚未确认大纲：当前没有 outline.md。".to_string())?;
    let outline = crate::writing_outline::parse_outline_markdown(&markdown)?;
    let sections = match crate::document_store::read_body(root, &task.writing_id)? {
        Some(body) => writing_section::parse_body_sections(&body)?,
        None => BTreeMap::new(),
    };
    let citations = writing_records::list_citations(root, &task.writing_id)?;
    let issues = check_consistency(&outline, &sections, &citations);
    let must_count = issues
        .iter()
        .filter(|issue| issue.severity == SEVERITY_MUST)
        .count();
    let important_count = issues
        .iter()
        .filter(|issue| issue.severity == SEVERITY_IMPORTANT)
        .count();
    let optional_count = issues
        .iter()
        .filter(|issue| issue.severity == SEVERITY_OPTIONAL)
        .count();
    Ok(ConsistencyReport {
        writing_id: task.writing_id,
        issues,
        must_count,
        important_count,
        optional_count,
    })
}

#[cfg(test)]
mod tests {
    //! 全部虚构数据；落盘测试只写系统临时目录。

    use super::*;
    use crate::writing_outline::OutlineSection;
    use crate::writing_records::{CitationRecord, CitationSourceKind, SupersededSource};
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    const NOW: f64 = 1_782_000_000.0;

    struct Fixture {
        base: PathBuf,
        work: PathBuf,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let base = std::env::temp_dir().join(format!(
                "omnidesk-writing-assistant-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&base);
            let work = base.join("work");
            fs::create_dir_all(&work).unwrap();
            Self { base, work }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn task() -> WritingTask {
        WritingTask {
            schema: writing_store::WRITING_SCHEMA.to_string(),
            writing_id: "w-810".to_string(),
            title: "虚构社区服务年度总结".to_string(),
            document_type: writing_store::TYPE_ANNUAL_SUMMARY.to_string(),
            writing_purpose: "向上级汇报虚构服务进展".to_string(),
            audience: "虚构部门同事".to_string(),
            writing_period: "2026 年度".to_string(),
            topic: "社区服务".to_string(),
            requirements: "只写已确认事实".to_string(),
            expected_length: "1500 字".to_string(),
            writing_style: "简洁平实".to_string(),
            selected_material_ids: Vec::new(),
            selected_knowledge_ids: Vec::new(),
            document_id: None,
            status: writing_store::STATUS_WRITING.to_string(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            status_records: Vec::new(),
            quick_start: false,
            model_preference: None,
        }
    }

    fn outline() -> WritingOutline {
        WritingOutline {
            title: "虚构社区服务年度总结".to_string(),
            writing_purpose: "向上级汇报虚构服务进展".to_string(),
            core_points: vec!["服务覆盖".to_string()],
            sections: vec![
                OutlineSection {
                    no: 1,
                    heading: "总体进展".to_string(),
                    sub_headings: Vec::new(),
                    focus: "写清覆盖范围".to_string(),
                    material_ids: Vec::new(),
                    knowledge_ids: Vec::new(),
                    inherit_materials: true,
                    expected_words: 800,
                },
                OutlineSection {
                    no: 2,
                    heading: "下一步".to_string(),
                    sub_headings: Vec::new(),
                    focus: "写虚构改进安排".to_string(),
                    material_ids: Vec::new(),
                    knowledge_ids: Vec::new(),
                    inherit_materials: true,
                    expected_words: 400,
                },
            ],
        }
    }

    fn message(role: &str, text: &str, at: f64) -> AssistantMessage {
        AssistantMessage {
            at: crate::task_shell::utc_iso8601(at),
            role: role.to_string(),
            text: text.to_string(),
            action: None,
            result: None,
            model: Some("虚构模型".to_string()),
        }
    }

    fn material(id: &str, title: &str) -> WritingMaterial {
        WritingMaterial {
            schema: material_store::MATERIAL_SCHEMA.to_string(),
            material_id: id.to_string(),
            title: title.to_string(),
            content: "虚构来源正文：2026年12月完成三项试点验收。".to_string(),
            material_type: material_store::TYPE_WORK_FACT.to_string(),
            source_type: material_store::SOURCE_WORK_RECORD.to_string(),
            source_id: "src-810".to_string(),
            source_quote: "虚构来源原文。".to_string(),
            source_location: None,
            related_task_ids: Vec::new(),
            related_project_id: None,
            related_knowledge_ids: Vec::new(),
            event_date: Some("2026-10-20".to_string()),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            confidence: 0.5,
            review_status: material_store::REVIEW_CONFIRMED.to_string(),
            confirmation_status: "已确认".to_string(),
            tags: Vec::new(),
            review_records: Vec::new(),
        }
    }

    #[test]
    fn prompt_budget_trims_long_section_and_keeps_style() {
        let task = task();
        let outline = outline();
        let long_body = "虚构正文段落。".repeat(4_000);
        let mut sections = BTreeMap::new();
        sections.insert(1u32, long_body);
        sections.insert(2u32, "虚构收尾段落。".to_string());
        let style = format!(
            "## 风格要求（用户生效风格卡）\n{}",
            "虚构风格规则。".repeat(500)
        );
        let materials = vec![material("m-810", "虚构服务素材")];
        let history: Vec<AssistantMessage> = (0..12)
            .map(|index| {
                let role = if index % 2 == 0 {
                    ROLE_USER
                } else {
                    ROLE_ASSISTANT
                };
                message(
                    role,
                    &format!("第{}条虚构对话。", index + 1),
                    NOW + index as f64,
                )
            })
            .collect();
        let (prompt, digest) = assemble_assistant_prompt(PromptInputs {
            task: &task,
            outline: Some(&outline),
            sections: &sections,
            current_section_no: Some(1),
            selection: Some("虚构正文段落"),
            style: Some(&style),
            materials: &materials,
            knowledge: &[],
            history: &history,
            user_text: "这一章再写实一点。",
        });
        assert!(prompt.contains("虚构社区服务年度总结"), "{prompt}");
        assert!(prompt.contains("虚构风格规则"), "{prompt}");
        assert!(prompt.contains("内容有节选"), "{prompt}");
        assert!(prompt.contains("m-810"), "{prompt}");
        assert!(prompt.contains("虚构来源正文：2026年12月完成三项试点验收。"), "{prompt}");
        assert!(prompt.contains("第12条虚构对话"), "{prompt}");
        assert!(digest.total_chars <= BUDGET_TOTAL, "{}", digest.total_chars);
        assert!(digest.truncated, "长章节与风格应触发裁剪");
        let current = digest
            .segments
            .iter()
            .find(|segment| segment.key == "current_section")
            .unwrap();
        assert_eq!(current.limit, BUDGET_CURRENT_SECTION);
        assert!(current.truncated);
    }

    #[test]
    fn prompt_selection_marks_exact_range_and_output_contract() {
        let task = task();
        let outline = outline();
        let mut sections = BTreeMap::new();
        sections.insert(
            1u32,
            "第一段虚构文字。\n\n第二段提到虚构关键词，继续写。\n\n第三段虚构收尾。".to_string(),
        );
        let (prompt, _) = assemble_assistant_prompt(PromptInputs {
            task: &task,
            outline: Some(&outline),
            sections: &sections,
            current_section_no: Some(1),
            selection: Some("虚构关键词"),
            style: None,
            materials: &[],
            knowledge: &[],
            history: &[],
            user_text: "润色选中的五个字。",
        });
        assert!(
            prompt.contains("五、用户精确选中的文字（含前后段作为理解上下文）"),
            "{prompt}"
        );
        assert!(
            prompt.contains("用户选中：『虚构关键词』（5 字）——只改写这部分，其余上下文仅用于理解，不得改写。"),
            "{prompt}"
        );
        assert!(prompt.contains("第一段虚构文字"), "{prompt}");
        assert!(prompt.contains("第三段虚构收尾"), "{prompt}");
        assert!(
            prompt.contains("reply 只包含替换选区的新文字本身"),
            "{prompt}"
        );
        assert!(
            prompt.contains("不要输出说明、前缀、引导语"),
            "{prompt}"
        );
    }

    #[test]
    fn prompt_history_keeps_recent_six_rounds() {
        let task = task();
        let outline = outline();
        let mut sections = BTreeMap::new();
        sections.insert(1u32, "虚构正文。".to_string());
        let history: Vec<AssistantMessage> = (0..24)
            .map(|index| {
                let role = if index % 2 == 0 {
                    ROLE_USER
                } else {
                    ROLE_ASSISTANT
                };
                message(
                    role,
                    &format!("第{}条虚构对话。", index + 1),
                    NOW + index as f64,
                )
            })
            .collect();
        let (prompt, _) = assemble_assistant_prompt(PromptInputs {
            task: &task,
            outline: Some(&outline),
            sections: &sections,
            current_section_no: Some(1),
            selection: None,
            style: None,
            materials: &[],
            knowledge: &[],
            history: &history,
            user_text: "继续。",
        });
        assert!(!prompt.contains("第1条虚构对话"), "{prompt}");
        assert!(!prompt.contains("第12条虚构对话"), "{prompt}");
        assert!(prompt.contains("第13条虚构对话"), "{prompt}");
        assert!(prompt.contains("第24条虚构对话"), "{prompt}");
    }

    #[test]
    fn parse_accepts_whitelisted_action_and_absent_action() {
        let reply = validate_assistant_result(
            "{\"reply\":\"已找到三条相关资料。\",\"action\":{\"name\":\"search_knowledge\",\"params\":{\"keywords\":[\"社区服务\"]}}}",
        )
        .unwrap();
        let action = reply.action.unwrap();
        assert_eq!(action.name, "search_knowledge");
        assert_eq!(
            action.params.get("keywords").unwrap().as_array().unwrap().len(),
            1
        );

        let fence = "\u{60}".repeat(3);
        let fenced = format!(
            "说明文字\n{fence}json\n{{\"reply\":\"这一章先写覆盖范围。\"}}\n{fence}"
        );
        let plain = validate_assistant_result(&fenced).unwrap();
        assert!(plain.action.is_none());
        assert_eq!(plain.reply, "这一章先写覆盖范围。");
    }

    #[test]
    fn parse_rejects_unknown_action_and_missing_params() {
        let unknown = validate_assistant_result(
            "{\"reply\":\"好的\",\"action\":{\"name\":\"delete_draft\",\"params\":{}}}",
        )
        .unwrap_err();
        assert!(unknown.contains("白名单"), "{unknown}");

        let missing = validate_assistant_result(
            "{\"reply\":\"好的\",\"action\":{\"name\":\"search_web\",\"params\":{}}}",
        )
        .unwrap_err();
        assert!(missing.contains("query"), "{missing}");

        let bad_section = validate_assistant_result(
            "{\"reply\":\"好的\",\"action\":{\"name\":\"generate_section\",\"params\":{\"section_no\":0}}}",
        )
        .unwrap_err();
        assert!(bad_section.contains("section_no"), "{bad_section}");

        let extra = validate_assistant_result("{\"reply\":\"好的\",\"command\":\"rm -rf\"}")
            .unwrap_err();
        assert!(extra.contains("未约定字段"), "{extra}");
    }

    #[test]
    fn message_log_appends_and_keeps_latest_two_hundred() {
        let fixture = Fixture::new("log");
        for index in 0..205 {
            let role = if index % 2 == 0 {
                ROLE_USER
            } else {
                ROLE_ASSISTANT
            };
            append_assistant_message(
                &fixture.work,
                "w-810",
                &message(
                    role,
                    &format!("虚构消息 {}", index + 1),
                    NOW + index as f64,
                ),
            )
            .unwrap();
        }
        let history = list_assistant_messages(&fixture.work, "w-810").unwrap();
        assert_eq!(history.messages.len(), LOG_MAX_MESSAGES);
        assert!(
            !history.truncated,
            "追加时已裁剪到上限，读取不应再报截断"
        );
        assert_eq!(history.messages.first().unwrap().text, "虚构消息 6");
        assert_eq!(history.messages.last().unwrap().text, "虚构消息 205");
        let raw =
            fs::read_to_string(assistant_log_path(&fixture.work, "w-810").unwrap()).unwrap();
        assert_eq!(raw.lines().count(), LOG_MAX_MESSAGES);
        assert!(raw.lines().next().unwrap().contains("\"at\""));
    }

    #[test]
    fn message_log_read_truncates_legacy_overflow() {
        let fixture = Fixture::new("log-legacy");
        let path = assistant_log_path(&fixture.work, "w-810").unwrap();
        let parent = path.parent().unwrap();
        fs::create_dir_all(parent).unwrap();
        let mut raw = String::new();
        for index in 0..205 {
            let message = message(ROLE_USER, &format!("旧消息 {}", index + 1), NOW + index as f64);
            raw.push_str(&serde_json::to_string(&message).unwrap());
            raw.push('\n');
        }
        fs::write(&path, raw).unwrap();
        let history = list_assistant_messages(&fixture.work, "w-810").unwrap();
        assert_eq!(history.messages.len(), LOG_MAX_MESSAGES);
        assert!(history.truncated);
        assert_eq!(history.messages.first().unwrap().text, "旧消息 6");
        assert_eq!(history.messages.last().unwrap().text, "旧消息 205");
    }

    #[test]
    fn message_log_rejects_bad_role_and_empty_text() {
        let fixture = Fixture::new("log-bad");
        let bad_role = message("system", "虚构消息", NOW);
        assert!(append_assistant_message(&fixture.work, "w-810", &bad_role).is_err());
        let empty = message(ROLE_USER, "   ", NOW);
        assert!(append_assistant_message(&fixture.work, "w-810", &empty).is_err());
    }

    #[test]
    fn consistency_flags_all_six_kinds_with_host_severity() {
        let outline = outline();
        let mut sections = BTreeMap::new();
        sections.insert(
            1u32,
            "第一段虚构正文没有句号\n\n第一段虚构正文没有句号".to_string(),
        );
        let citations = vec![
            CitationRecord {
                record_id: "cite-810".to_string(),
                section_no: 1,
                paragraph_no: 1,
                source_kind: CitationSourceKind::Material,
                source_id: "m-810".to_string(),
                quote: "正文里并不存在的引用原文。".to_string(),
                linked_at: "2026-01-01T00:00:00Z".to_string(),
                superseded: None,
            },
            CitationRecord {
                record_id: "cite-811".to_string(),
                section_no: 1,
                paragraph_no: 1,
                source_kind: CitationSourceKind::Material,
                source_id: "m-811".to_string(),
                quote: "第一段虚构正文没有句号".to_string(),
                linked_at: "2026-01-01T00:00:00Z".to_string(),
                superseded: Some(SupersededSource {
                    at: "2026-01-02T00:00:00Z".to_string(),
                    material_id: "m-811".to_string(),
                    reason: "素材已移出素材库".to_string(),
                }),
            },
        ];
        let issues = check_consistency(&outline, &sections, &citations);
        let kinds: Vec<&str> = issues.iter().map(|issue| issue.kind.as_str()).collect();
        for kind in [
            "length_deviation",
            "empty_section",
            "duplicate_paragraph",
            "citation_mismatch",
            "citation_superseded",
            "punctuation_missing",
        ] {
            assert!(kinds.contains(&kind), "缺少 {kind}: {issues:?}");
        }
        for issue in &issues {
            match issue.kind.as_str() {
                "empty_section" | "citation_mismatch" => {
                    assert_eq!(issue.severity, SEVERITY_MUST)
                }
                "length_deviation" | "citation_superseded" => {
                    assert_eq!(issue.severity, SEVERITY_IMPORTANT)
                }
                _ => assert_eq!(issue.severity, SEVERITY_OPTIONAL),
            }
        }
    }

    #[test]
    fn consistency_accepts_clean_section() {
        let mut outline = outline();
        let mut sections = BTreeMap::new();
        sections.insert(
            1u32,
            "第一段虚构正文已经写了覆盖范围。\n\n第二段虚构正文写明下一步安排。".to_string(),
        );
        sections.insert(2u32, "虚构改进安排已经写清。".to_string());
        let section_one = non_whitespace_chars(sections.get(&1).unwrap());
        let section_two = non_whitespace_chars(sections.get(&2).unwrap());
        outline.sections[0].expected_words = section_one as u32;
        outline.sections[1].expected_words = section_two as u32;
        let issues = check_consistency(&outline, &sections, &[]);
        assert!(issues.is_empty(), "{issues:?}");
    }
}
