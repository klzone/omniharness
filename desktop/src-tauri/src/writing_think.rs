//! 写前思考（OD-WT-712 / GPT Phase 4-1～4-4）。
//!
//! 需求确认后、大纲生成前，模型先输出一份结构化思考：核心问题、观点候选、
//! 材料缺口与 2-3 个大纲方案。它与 604/606 同一条既有通道：宿主组提示词，
//! 模型调用在界面侧 submitTask，本模块只负责提示词组装与输出校验。
//!
//! 边界：
//!   * 思考结果不落盘，只在界面展示；
//!   * 用户勾选后由 writing_think_adopt 把采纳文本追加进需求要点；
//!   * 不自动改大纲、不自动写正文；AI 输出始终只作建议。
//!
//! 证据等级：源码事实 + 模块内 cargo test（全部虚构数据，只写系统临时目录）。

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::material_store::{self, WritingMaterial, REVIEW_CONFIRMED};
use crate::writing_section::{self, KnowledgeSource};
use crate::writing_store::{self, WritingTask};

/// 输出契约上限。与界面提示文案共用同一组数字，避免两侧漂移。
pub const MAX_CORE_QUESTIONS: usize = 4;
pub const MAX_CORE_QUESTION_CHARS: usize = 120;
pub const MAX_VIEWPOINTS: usize = 6;
pub const MAX_VIEWPOINT_CHARS: usize = 160;
pub const MAX_MATERIAL_GAPS: usize = 6;
pub const MAX_GAP_CHARS: usize = 120;
pub const MAX_SUGGESTION_CHARS: usize = 120;
pub const MIN_OUTLINE_OPTIONS: usize = 2;
pub const MAX_OUTLINE_OPTIONS: usize = 3;
pub const MAX_OPTION_TITLE_CHARS: usize = 80;
pub const MAX_APPROACH_CHARS: usize = 200;
pub const MAX_OPTION_SECTIONS: usize = 8;
pub const MAX_OPTION_HEADING_CHARS: usize = 60;
pub const MAX_OPTION_FOCUS_CHARS: usize = 120;
pub const MAX_INSTRUCTION_CHARS: usize = 500;
/// 单条素材进入思考提示词的摘要上限。
pub const MAX_PROMPT_MATERIAL_CHARS: usize = 200;
/// 单条采纳文本上限与一次采纳条数上限。
pub const MAX_ADOPT_ITEM_CHARS: usize = 300;
pub const MAX_ADOPT_ITEMS: usize = 12;
/// 采纳写回需求要点时使用的标记行。
pub const ADOPT_MARKER: &str = "——写前思考采纳";
/// 观点依据白名单。
pub const BASES: &[&str] = &["事实", "分析", "判断"];

/// 观点候选。basis 由宿主按白名单校验；support_material_ids 只能来自
/// 提示词里列出的素材编号，供界面显示支撑关系。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThinkViewpoint {
    pub text: String,
    pub basis: String,
    #[serde(default)]
    pub support_material_ids: Vec<String>,
}

/// 材料缺口：缺什么 + 建议怎么补。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThinkMaterialGap {
    pub gap: String,
    pub suggestion: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThinkOutlineSection {
    pub heading: String,
    pub focus: String,
}

/// 一个可选的大纲方案。只作建议，不进入 outline.md。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThinkOutlineOption {
    pub title: String,
    pub approach: String,
    #[serde(default)]
    pub sections: Vec<ThinkOutlineSection>,
}

/// 写前思考的完整输出契约。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThinkPayload {
    pub core_questions: Vec<String>,
    pub viewpoints: Vec<ThinkViewpoint>,
    pub material_gaps: Vec<ThinkMaterialGap>,
    pub outline_options: Vec<ThinkOutlineOption>,
}

/// 提示词请求。instruction 是用户的补充关注点（可选）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ThinkPromptRequest {
    pub writing_id: String,
    pub instruction: Option<String>,
}

/// 提示词回执。本命令不写任何文件。
#[derive(Debug, Clone, Serialize)]
pub struct WritingThinkPrompt {
    pub prompt: String,
    pub writing_id: String,
    pub title: String,
    pub material_count: usize,
    pub knowledge_count: usize,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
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

fn prompt_material_summary(material: &WritingMaterial) -> String {
    let text = one_line(&material.content);
    if text.is_empty() {
        clip_chars(&one_line(&material.source_quote), MAX_PROMPT_MATERIAL_CHARS)
    } else {
        clip_chars(&text, MAX_PROMPT_MATERIAL_CHARS)
    }
}

/// 组写前思考提示词：写作需求 + 素材摘要 + 知识节选 + 风格段 + 输出契约。
pub fn build_think_prompt(
    task: &WritingTask,
    materials: &[WritingMaterial],
    knowledge_ids: &[String],
    knowledge_sources: &[KnowledgeSource],
    style: Option<&str>,
    instruction: Option<&str>,
) -> String {
    let mut prompt = String::new();
    let _ = writeln!(
        prompt,
        "你是中文公文写作助手。请先做写前思考，只给建议，不写正文、不生成最终大纲。只输出 JSON，不输出解释性文字。"
    );
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 一、写作任务");
    let _ = writeln!(prompt, "- 文稿类型：{}", task.document_type);
    let _ = writeln!(prompt, "- 标题：{}", task.title);
    let _ = writeln!(prompt, "- 写作目的：{}", task.writing_purpose);
    let _ = writeln!(prompt, "- 目标受众：{}", task.audience);
    let _ = writeln!(prompt, "- 时间范围：{}", task.writing_period);
    let _ = writeln!(prompt, "- 主题：{}", task.topic);
    let _ = writeln!(prompt, "- 预计篇幅：{}", task.expected_length);
    let _ = writeln!(prompt, "- 写作风格：{}", task.writing_style);
    let requirements: Vec<&str> = task
        .requirements
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if requirements.is_empty() {
        let _ = writeln!(prompt, "- 写作要求：（未填写）");
    } else {
        let _ = writeln!(prompt, "- 写作要求：");
        for line in &requirements {
            let _ = writeln!(prompt, "  - {line}");
        }
    }
    if let Some(style) = style.map(str::trim).filter(|value| !value.is_empty()) {
        let _ = writeln!(prompt);
        prompt.push_str(style);
        prompt.push('\n');
    }
    let _ = writeln!(prompt);
    let _ = writeln!(
        prompt,
        "## 二、素材摘要（每条不超过 {MAX_PROMPT_MATERIAL_CHARS} 字）"
    );
    if materials.is_empty() {
        let _ = writeln!(
            prompt,
            "素材包为空：只能依据上面的写作需求做分析，缺什么写进 material_gaps，不得编造事实。"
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
        let _ = writeln!(prompt, "摘要：{}", prompt_material_summary(material));
    }
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 三、知识依据编号");
    if knowledge_ids.is_empty() {
        let _ = writeln!(prompt, "（无）");
    } else {
        let mut keywords = vec![task.topic.clone(), task.title.clone()];
        keywords.extend(requirements.iter().take(4).map(|line| (*line).to_string()));
        let injected = writing_section::write_knowledge_sources(
            &mut prompt,
            knowledge_ids,
            knowledge_sources,
            &keywords,
        );
        if injected {
            let _ = writeln!(
                prompt,
                "知识正文可能只是节选；未展开的条目只能按编号引用，不得编造内容。"
            );
        } else {
            let _ = writeln!(
                prompt,
                "知识正文未在本提示词内展开，只能作为编号引用，不得编造内容。"
            );
        }
    }
    if let Some(instruction) = instruction.map(str::trim).filter(|value| !value.is_empty()) {
        let _ = writeln!(prompt);
        let _ = writeln!(prompt, "## 四、补充关注点");
        let _ = writeln!(prompt, "{instruction}");
    }
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 五、思考要求");
    prompt.push_str(
        "1. core_questions：这份文稿必须回答的核心问题，1-4 条，每条不超过 120 字。\n\
2. viewpoints：候选观点，1-6 条，每条不超过 160 字；basis 只能是 事实 / 分析 / 判断。\n\
   标为「事实」的观点必须在 support_material_ids 里列出支撑素材编号；分析与判断可留空数组。\n\
3. material_gaps：写下去还缺哪些材料，最多 6 条；gap 与 suggestion 各不超过 120 字，建议要具体到可补什么。\n\
4. outline_options：2-3 个结构明显不同的大纲方案；title 不超过 80 字，approach 不超过 200 字；\n\
   每个方案最多 8 节，每节 heading 不超过 60 字、focus 不超过 120 字。\n\
5. 全部内容只作建议。不得虚构工作成果、数据、机构、人名、文号；缺材料就写进 material_gaps。\n\
6. 不写正文段落，不复述素材原文，不把计划写成已完成，不把相关性写成因果。\n",
    );
    let _ = writeln!(prompt);
    let _ = writeln!(prompt, "## 六、输出契约");
    prompt.push_str(
        "{\"core_questions\":[\"核心问题\"],\"viewpoints\":[{\"text\":\"观点\",\"basis\":\"事实\",\"support_material_ids\":[\"素材编号\"]}],\"material_gaps\":[{\"gap\":\"缺什么\",\"suggestion\":\"怎么补\"}],\"outline_options\":[{\"title\":\"方案标题\",\"approach\":\"结构思路\",\"sections\":[{\"heading\":\"章节标题\",\"focus\":\"本节重点\"}]}]}\n",
    );
    let _ = writeln!(
        prompt,
        "规则：字段固定，不得增加字段；数组不得为 null；support_material_ids 只能取上面列出的素材编号。"
    );
    prompt
}

/// 校验模型输出。允许 Markdown 代码块包裹；任何失败都不返回可用结果，也不落盘。
pub fn validate_think_payload(result_text: &str) -> Result<ThinkPayload, String> {
    let text = result_text.trim();
    if text.is_empty() {
        return Err("写前思考结果为空。".to_string());
    }
    let value = crate::knowledge_ingest::parse_result_text(text)
        .map_err(|e| format!("写前思考结果不是合法 JSON：{e}"))?;
    let raw: ThinkPayload = serde_json::from_value(value)
        .map_err(|e| format!("写前思考结果不符合约定结构：{e}"))?;

    let mut payload = raw;
    for question in payload.core_questions.iter_mut() {
        let trimmed = question.trim();
        if trimmed.is_empty() {
            return Err("core_questions 不能包含空条目。".to_string());
        }
        ensure_chars(trimmed, MAX_CORE_QUESTION_CHARS, "核心问题")?;
        *question = trimmed.to_string();
    }
    if payload.core_questions.is_empty() {
        return Err("core_questions 至少 1 条。".to_string());
    }
    if payload.core_questions.len() > MAX_CORE_QUESTIONS {
        return Err(format!("core_questions 最多 {MAX_CORE_QUESTIONS} 条。"));
    }

    if payload.viewpoints.is_empty() {
        return Err("viewpoints 至少 1 条。".to_string());
    }
    if payload.viewpoints.len() > MAX_VIEWPOINTS {
        return Err(format!("viewpoints 最多 {MAX_VIEWPOINTS} 条。"));
    }
    for viewpoint in payload.viewpoints.iter_mut() {
        let text = viewpoint.text.trim();
        if text.is_empty() {
            return Err("viewpoints 不能包含空观点。".to_string());
        }
        ensure_chars(text, MAX_VIEWPOINT_CHARS, "观点")?;
        viewpoint.text = text.to_string();
        let basis = viewpoint.basis.trim();
        if !BASES.contains(&basis) {
            return Err(format!(
                "viewpoints 的 basis 只能是 {}；收到「{basis}」。",
                BASES.join(" / ")
            ));
        }
        viewpoint.basis = basis.to_string();
        let mut ids: Vec<String> = Vec::new();
        for id in viewpoint.support_material_ids.drain(..) {
            let trimmed = id.trim();
            if trimmed.is_empty() {
                continue;
            }
            ensure_chars(trimmed, 200, "支撑素材编号")?;
            if !ids.iter().any(|value| value == trimmed) {
                ids.push(trimmed.to_string());
            }
        }
        viewpoint.support_material_ids = ids;
    }

    if payload.material_gaps.len() > MAX_MATERIAL_GAPS {
        return Err(format!("material_gaps 最多 {MAX_MATERIAL_GAPS} 条。"));
    }
    for gap in payload.material_gaps.iter_mut() {
        let gap_text = gap.gap.trim();
        let suggestion = gap.suggestion.trim();
        if gap_text.is_empty() || suggestion.is_empty() {
            return Err("material_gaps 的 gap 与 suggestion 都不能为空。".to_string());
        }
        ensure_chars(gap_text, MAX_GAP_CHARS, "材料缺口")?;
        ensure_chars(suggestion, MAX_SUGGESTION_CHARS, "补充建议")?;
        gap.gap = gap_text.to_string();
        gap.suggestion = suggestion.to_string();
    }

    if payload.outline_options.len() < MIN_OUTLINE_OPTIONS
        || payload.outline_options.len() > MAX_OUTLINE_OPTIONS
    {
        return Err(format!(
            "outline_options 需要 {MIN_OUTLINE_OPTIONS}-{MAX_OUTLINE_OPTIONS} 个方案。"
        ));
    }
    for option in payload.outline_options.iter_mut() {
        let title = option.title.trim();
        let approach = option.approach.trim();
        if title.is_empty() || approach.is_empty() {
            return Err("outline_options 的 title 与 approach 都不能为空。".to_string());
        }
        ensure_chars(title, MAX_OPTION_TITLE_CHARS, "大纲方案标题")?;
        ensure_chars(approach, MAX_APPROACH_CHARS, "大纲方案思路")?;
        option.title = title.to_string();
        option.approach = approach.to_string();
        if option.sections.is_empty() {
            return Err("outline_options 的 sections 不能为空。".to_string());
        }
        if option.sections.len() > MAX_OPTION_SECTIONS {
            return Err(format!(
                "outline_options 每个方案最多 {MAX_OPTION_SECTIONS} 节。"
            ));
        }
        for section in option.sections.iter_mut() {
            let heading = section.heading.trim();
            let focus = section.focus.trim();
            if heading.is_empty() || focus.is_empty() {
                return Err("大纲方案的 heading 与 focus 都不能为空。".to_string());
            }
            ensure_chars(heading, MAX_OPTION_HEADING_CHARS, "大纲方案章节标题")?;
            ensure_chars(focus, MAX_OPTION_FOCUS_CHARS, "大纲方案章节重点")?;
            section.heading = heading.to_string();
            section.focus = focus.to_string();
        }
    }
    Ok(payload)
}

fn ensure_chars(value: &str, limit: usize, label: &str) -> Result<(), String> {
    if value.chars().count() > limit {
        return Err(format!("{label}超过 {limit} 字：{}", clip_chars(value, 20)));
    }
    Ok(())
}

/// 把用户勾选的文本追加到需求要点末尾，带「写前思考采纳」标记行。
///
/// 已存在于需求里的条目会跳过；全部重复时报错，避免反复点击产生空记录。
pub fn merge_requirements(existing: &str, items: &[String]) -> Result<String, String> {
    let base = existing.trim_end();
    let mut fresh: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for item in items {
        let text = item.trim();
        if text.is_empty() {
            continue;
        }
        ensure_chars(text, MAX_ADOPT_ITEM_CHARS, "采纳要点")?;
        if base.contains(text) || !seen.insert(text.to_string()) {
            continue;
        }
        fresh.push(text.to_string());
    }
    if fresh.is_empty() {
        return Err("勾选的观点与要点都已经在需求里，无需重复写入。".to_string());
    }
    if fresh.len() > MAX_ADOPT_ITEMS {
        return Err(format!("一次最多采纳 {MAX_ADOPT_ITEMS} 条。"));
    }
    let block = format!(
        "{ADOPT_MARKER}\n{}",
        fresh
            .iter()
            .map(|text| format!("- {text}"))
            .collect::<Vec<_>>()
            .join("\n")
    );
    Ok(if base.is_empty() {
        block
    } else {
        format!("{base}\n\n{block}")
    })
}

fn configured_knowledge_root(config_dir: &Path) -> Option<std::path::PathBuf> {
    let root = crate::settings::configured_knowledge_vault_root(config_dir).ok()??;
    crate::knowledge_vault::assert_vault_root_allowed(&root, config_dir.parent()).ok()
}

fn load_knowledge(config_dir: &Path, ids: &[String]) -> Vec<KnowledgeSource> {
    match configured_knowledge_root(config_dir) {
        Some(root) => writing_section::load_knowledge_sources(&root, ids),
        None => Vec::new(),
    }
}

/// 写前思考允许的任务状态：需求阶段先理清思路，素材与大纲阶段仍可补充。
pub fn status_allows_think(status: &str) -> bool {
    matches!(
        status,
        writing_store::STATUS_NEEDS_ORGANIZING
            | writing_store::STATUS_COLLECTING_MATERIALS
            | writing_store::STATUS_OUTLINE_PENDING
    )
}

/// 组装提示词前的宿主校验：只允许需求、素材与大纲阶段。
pub fn generate_think_prompt(
    root: &Path,
    config_dir: &Path,
    request: &ThinkPromptRequest,
) -> Result<WritingThinkPrompt, String> {
    let writing_id = request.writing_id.trim();
    if writing_id.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    let task = writing_store::read_writing_task(root, writing_id)?;
    if !status_allows_think(&task.status) {
        return Err(format!(
            "写作任务当前状态为「{}」；只有「{}」「{}」或「{}」可以做写前思考。",
            task.status,
            writing_store::STATUS_NEEDS_ORGANIZING,
            writing_store::STATUS_COLLECTING_MATERIALS,
            writing_store::STATUS_OUTLINE_PENDING
        ));
    }
    let instruction = request
        .instruction
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(text) = instruction.as_deref() {
        ensure_chars(text, MAX_INSTRUCTION_CHARS, "补充关注点")?;
    }
    let mut materials = Vec::new();
    for id in &task.selected_material_ids {
        let material = material_store::read_material(root, id)
            .map_err(|error| format!("读取素材包中的素材 {id} 失败：{error}"))?;
        if material.review_status != REVIEW_CONFIRMED {
            return Err(format!(
                "素材「{}」当前审核状态为「{}」，不属于可信素材包；请重新确认或移出素材包。",
                id, material.review_status
            ));
        }
        materials.push(material);
    }
    let knowledge_sources = if task.selected_knowledge_ids.is_empty() {
        Vec::new()
    } else {
        load_knowledge(config_dir, &task.selected_knowledge_ids)
    };
    // OD-WT-813：写前思考取结构、论述与禁忌维度。
    let style = crate::style_card::style_layers_for(
        root,
        &task.document_type,
        &task.writing_style,
        &task.requirements,
        crate::style_card::StylePurpose::Think,
    )?;
    let prompt = build_think_prompt(
        &task,
        &materials,
        &task.selected_knowledge_ids,
        &knowledge_sources,
        style.as_deref(),
        instruction.as_deref(),
    );
    Ok(WritingThinkPrompt {
        prompt,
        writing_id: task.writing_id.clone(),
        title: task.title.clone(),
        material_count: materials.len(),
        knowledge_count: task.selected_knowledge_ids.len(),
        masked: false,
        masked_id_card: 0,
        masked_phone: 0,
    })
}

#[cfg(test)]
mod tests {
    //! 全部虚构数据；落盘测试只写系统临时目录。

    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    const NOW: f64 = 1_781_000_000.0;

    struct Fixture {
        base: PathBuf,
        work: PathBuf,
        config: PathBuf,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let base = std::env::temp_dir().join(format!(
                "omnidesk-writing-think-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&base);
            let work = base.join("work");
            let config = base.join("config");
            fs::create_dir_all(&work).unwrap();
            fs::create_dir_all(&config).unwrap();
            Self { base, work, config }
        }

        fn work(&self) -> &Path {
            &self.work
        }

        fn config(&self) -> &Path {
            &self.config
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn confirmed_material(root: &Path, id: &str, title: &str, content: &str) -> String {
        let material = material_store::create_material(
            root,
            &material_store::MaterialDraft {
                material_id: Some(id.to_string()),
                title: title.to_string(),
                content: content.to_string(),
                material_type: material_store::TYPE_WORK_FACT.to_string(),
                source_type: material_store::SOURCE_WORK_RECORD.to_string(),
                source_id: format!("src-{id}"),
                source_quote: "虚构来源原文。".to_string(),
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

    fn writing_task(
        root: &Path,
        material_ids: Vec<String>,
        knowledge_ids: Vec<String>,
    ) -> WritingTask {
        writing_store::create_writing_task(
            root,
            &writing_store::WritingTaskDraft {
                writing_id: Some("w-712".to_string()),
                title: "虚构试点年度总结".to_string(),
                document_type: writing_store::TYPE_ANNUAL_SUMMARY.to_string(),
                writing_purpose: "向上级汇报虚构试点进展".to_string(),
                audience: "虚构部门同事".to_string(),
                writing_period: "2026 年度".to_string(),
                topic: "试点推进".to_string(),
                requirements: "只写已确认事实".to_string(),
                expected_length: "1500 字".to_string(),
                writing_style: "简洁平实".to_string(),
                selected_material_ids: material_ids,
                selected_knowledge_ids: knowledge_ids,
                ..Default::default()
            },
            NOW,
        )
        .unwrap()
    }

    fn sample_payload() -> ThinkPayload {
        ThinkPayload {
            core_questions: vec!["虚构试点推进到什么程度？".to_string()],
            viewpoints: vec![
                ThinkViewpoint {
                    text: "虚构试点已覆盖三个部门。".to_string(),
                    basis: "事实".to_string(),
                    support_material_ids: vec!["m-712".to_string()],
                },
                ThinkViewpoint {
                    text: "虚构流程仍有优化空间。".to_string(),
                    basis: "分析".to_string(),
                    support_material_ids: Vec::new(),
                },
            ],
            material_gaps: vec![ThinkMaterialGap {
                gap: "缺少虚构试点的群众反馈。".to_string(),
                suggestion: "补一条虚构访谈记录。".to_string(),
            }],
            outline_options: vec![
                ThinkOutlineOption {
                    title: "按进展写".to_string(),
                    approach: "从总体进展到问题与下一步。".to_string(),
                    sections: vec![
                        ThinkOutlineSection {
                            heading: "总体进展".to_string(),
                            focus: "写清虚构试点覆盖范围。".to_string(),
                        },
                        ThinkOutlineSection {
                            heading: "下一步".to_string(),
                            focus: "写虚构改进安排。".to_string(),
                        },
                    ],
                },
                ThinkOutlineOption {
                    title: "按问题写".to_string(),
                    approach: "先写问题，再写原因与措施。".to_string(),
                    sections: vec![ThinkOutlineSection {
                        heading: "主要问题".to_string(),
                        focus: "只写素材有据的问题。".to_string(),
                    }],
                },
            ],
        }
    }

    #[test]
    fn prompt_injects_task_material_summary_knowledge_and_instruction() {
        let fixture = Fixture::new("prompt");
        let long_content = "虚构素材正文".to_string() + &"补充说明".repeat(80);
        let material_id =
            confirmed_material(fixture.work(), "m-712", "虚构试点素材", &long_content);
        let task = writing_task(
            fixture.work(),
            vec![material_id.clone()],
            vec!["k-712".to_string()],
        );
        let source = writing_section::knowledge_source_from_content(
            "k-712",
            "试点推进覆盖三个虚构部门，形成统一流程。",
        );
        let prompt = build_think_prompt(
            &task,
            &[material_store::read_material(fixture.work(), &material_id).unwrap()],
            &task.selected_knowledge_ids,
            &[source],
            Some("## 风格参考（默认底稿）\n合成风格：先结论后事实\n"),
            Some("虚构补充关注点：写清范围"),
        );
        assert!(prompt.contains("虚构试点年度总结"), "缺少任务标题");
        assert!(prompt.contains("只写已确认事实"), "缺少写作要求");
        assert!(prompt.contains(&material_id), "缺少素材编号");
        assert!(prompt.contains("虚构试点素材"), "缺少素材标题");
        assert!(prompt.contains("摘要："), "缺少素材摘要");
        assert!(!prompt.contains(&"补充说明".repeat(80)), "素材摘要未截断");
        assert!(prompt.contains("### 知识 k-712"), "缺少知识正文");
        assert!(prompt.contains("试点推进覆盖三个虚构部门"), "缺少知识节选");
        assert!(prompt.contains("合成风格：先结论后事实"), "缺少风格段");
        assert!(prompt.contains("虚构补充关注点：写清范围"), "缺少补充关注点");
        assert!(prompt.contains("material_gaps"), "缺少输出契约");
    }

    #[test]
    fn prompt_marks_empty_material_package_instead_of_inventing() {
        let fixture = Fixture::new("empty");
        let task = writing_task(fixture.work(), Vec::new(), Vec::new());
        let prompt = build_think_prompt(&task, &[], &[], &[], None, None);
        assert!(prompt.contains("素材包为空"), "{}", prompt);
        assert!(prompt.contains("不得编造事实"), "{}", prompt);
        assert!(
            prompt.contains("知识依据编号\n（无）"),
            "{}",
            prompt
        );
    }

    #[test]
    fn prompt_empty_materials_keeps_requirements_and_knowledge_only() {
        let fixture = Fixture::new("empty-knowledge");
        let task = writing_task(fixture.work(), Vec::new(), vec!["k-720".to_string()]);
        let source = writing_section::knowledge_source_from_content(
            "k-720",
            "虚构知识节选：需求阶段先确认问题边界。",
        );
        let prompt = build_think_prompt(
            &task,
            &[],
            &task.selected_knowledge_ids,
            &[source],
            None,
            None,
        );
        assert!(prompt.contains("素材包为空"), "{}", prompt);
        assert!(prompt.contains("只写已确认事实"), "{}", prompt);
        assert!(prompt.contains("### 知识 k-720"), "{}", prompt);
        assert!(prompt.contains("需求阶段先确认问题边界"), "{}", prompt);
        assert!(!prompt.contains("### 素材 "), "{}", prompt);
    }

    #[test]
    fn generate_allows_demand_stage_and_rejects_later_statuses() {
        let fixture = Fixture::new("status");
        let task = writing_task(fixture.work(), Vec::new(), Vec::new());
        let prompt = generate_think_prompt(
            fixture.work(),
            fixture.config(),
            &ThinkPromptRequest {
                writing_id: task.writing_id.clone(),
                instruction: None,
            },
        )
        .unwrap();
        assert!(prompt.prompt.contains("素材包为空"), "{}", prompt.prompt);
        assert!(
            prompt.prompt.contains("只写已确认事实"),
            "{}",
            prompt.prompt
        );
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_COLLECTING_MATERIALS,
            false,
            None,
            NOW + 2.0,
        )
        .unwrap();
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_OUTLINE_PENDING,
            false,
            None,
            NOW + 3.0,
        )
        .unwrap();
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_WRITING,
            true,
            None,
            NOW + 4.0,
        )
        .unwrap();
        let error = generate_think_prompt(
            fixture.work(),
            fixture.config(),
            &ThinkPromptRequest {
                writing_id: task.writing_id.clone(),
                instruction: None,
            },
        )
        .unwrap_err();
        assert!(
            error.contains("只有「需求待整理」「素材收集中」或「大纲待确认」可以做写前思考"),
            "{error}"
        );
    }

    #[test]
    fn generate_rejects_overlong_instruction() {
        let fixture = Fixture::new("instruction");
        let task = writing_task(fixture.work(), Vec::new(), Vec::new());
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_COLLECTING_MATERIALS,
            false,
            None,
            NOW + 2.0,
        )
        .unwrap();
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_OUTLINE_PENDING,
            false,
            None,
            NOW + 3.0,
        )
        .unwrap();
        let error = generate_think_prompt(
            fixture.work(),
            fixture.config(),
            &ThinkPromptRequest {
                writing_id: task.writing_id.clone(),
                instruction: Some("虚构".repeat(600)),
            },
        )
        .unwrap_err();
        assert!(error.contains("补充关注点超过 500 字"), "{error}");
    }

    #[test]
    fn validate_accepts_fenced_payload_and_trims_text() {
        let mut payload = sample_payload();
        payload.core_questions[0] = format!("  {}  ", payload.core_questions[0]);
        let json = serde_json::to_string(&payload).unwrap();
        let tick = "\u{60}";
        let fenced = format!("{tick}{tick}{tick}json\n{json}\n{tick}{tick}{tick}");
        let parsed = validate_think_payload(&fenced).unwrap();
        assert_eq!(parsed.core_questions[0], "虚构试点推进到什么程度？");
        assert_eq!(parsed.viewpoints.len(), 2);
        assert_eq!(parsed.viewpoints[0].basis, "事实");
    }

    #[test]
    fn validate_rejects_missing_fields() {
        let json = serde_json::json!({
            "core_questions": ["虚构核心问题"],
            "viewpoints": [],
            "material_gaps": [],
        });
        let error = validate_think_payload(&json.to_string()).unwrap_err();
        assert!(error.contains("不符合约定结构"), "{error}");
    }

    #[test]
    fn validate_rejects_overlong_and_excess_entries() {
        let mut payload = sample_payload();
        payload.core_questions[0] = "核".repeat(MAX_CORE_QUESTION_CHARS + 1);
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("核心问题超过 120 字"), "{error}");

        let mut payload = sample_payload();
        payload.viewpoints = (0..MAX_VIEWPOINTS + 1)
            .map(|index| ThinkViewpoint {
                text: format!("虚构观点 {index}"),
                basis: "判断".to_string(),
                support_material_ids: Vec::new(),
            })
            .collect();
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("viewpoints 最多 6 条"), "{error}");

        let mut payload = sample_payload();
        payload.material_gaps = (0..MAX_MATERIAL_GAPS + 1)
            .map(|index| ThinkMaterialGap {
                gap: format!("虚构缺口 {index}"),
                suggestion: "虚构建议".to_string(),
            })
            .collect();
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("material_gaps 最多 6 条"), "{error}");
    }

    #[test]
    fn validate_rejects_outline_option_count_and_section_overflow() {
        let mut payload = sample_payload();
        payload.outline_options = (0..MAX_OUTLINE_OPTIONS + 1)
            .map(|index| ThinkOutlineOption {
                title: format!("虚构方案 {index}"),
                approach: "虚构思路".to_string(),
                sections: vec![ThinkOutlineSection {
                    heading: "虚构章节".to_string(),
                    focus: "虚构重点".to_string(),
                }],
            })
            .collect();
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("outline_options 需要 2-3 个方案"), "{error}");

        let mut payload = sample_payload();
        payload.outline_options.truncate(1);
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("outline_options 需要 2-3 个方案"), "{error}");

        let mut payload = sample_payload();
        payload.outline_options[0].sections = (0..MAX_OPTION_SECTIONS + 1)
            .map(|index| ThinkOutlineSection {
                heading: format!("虚构第 {index} 节"),
                focus: "虚构重点".to_string(),
            })
            .collect();
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("每个方案最多 8 节"), "{error}");
    }

    #[test]
    fn validate_rejects_unknown_basis_and_empty_text() {
        let mut payload = sample_payload();
        payload.viewpoints[0].basis = "猜测".to_string();
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("basis 只能是"), "{error}");

        let mut payload = sample_payload();
        payload.viewpoints[1].text = "   ".to_string();
        let error =
            validate_think_payload(&serde_json::to_string(&payload).unwrap()).unwrap_err();
        assert!(error.contains("不能包含空观点"), "{error}");
    }

    #[test]
    fn merge_requirements_appends_marker_and_skips_duplicates() {
        let merged = merge_requirements(
            "只写已确认事实",
            &[
                "虚构观点甲".to_string(),
                "虚构观点甲".to_string(),
                "只写已确认事实".to_string(),
                " ".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(
            merged,
            "只写已确认事实\n\n——写前思考采纳\n- 虚构观点甲"
        );

        let error = merge_requirements("虚构观点甲", &["虚构观点甲".to_string()]).unwrap_err();
        assert!(error.contains("无需重复写入"), "{error}");

        let error = merge_requirements("", &[]).unwrap_err();
        assert!(error.contains("无需重复写入"), "{error}");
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
    fn generate_reads_vault_knowledge_and_injects_active_style() {
        let fixture = Fixture::new("vault-style");
        let vault = fixture
            .base
            .with_file_name(format!(
                "{}-vault",
                fixture.base.file_name().unwrap().to_string_lossy()
            ));
        fs::create_dir_all(vault.join("概念")).unwrap();
        fs::write(
            vault.join("概念").join("试点.md"),
            "---\nupdated_at: 2026-04-05\n---\n\n本年度试点推进覆盖三个虚构部门。\n\n与主题无关的段落。",
        )
        .unwrap();
        let settings = serde_json::json!({
            "schema": crate::settings::SETTINGS_SCHEMA,
            "knowledge_vault_root": vault.display().to_string(),
        });
        fs::write(
            fixture.config().join(crate::settings::SETTINGS_FILE),
            settings.to_string(),
        )
        .unwrap();
        let material_id = confirmed_material(
            fixture.work(),
            "m-vault",
            "虚构库素材",
            "虚构素材正文。",
        );
        let task = writing_task(
            fixture.work(),
            vec![material_id],
            vec!["概念/试点.md".to_string()],
        );
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_COLLECTING_MATERIALS,
            false,
            None,
            NOW + 2.0,
        )
        .unwrap();
        let task = writing_store::transition_writing_status(
            fixture.work(),
            &task.writing_id,
            writing_store::STATUS_OUTLINE_PENDING,
            false,
            None,
            NOW + 3.0,
        )
        .unwrap();
        activate_style(fixture.work(), "年度总结", "合成思考风格：先结论后依据");
        let prompt = generate_think_prompt(
            fixture.work(),
            fixture.config(),
            &ThinkPromptRequest {
                writing_id: task.writing_id.clone(),
                instruction: None,
            },
        )
        .unwrap();
        assert!(prompt.prompt.contains("### 文稿类型风格：年度总结"), "{}", prompt.prompt);
        assert!(prompt.prompt.contains("合成思考风格：先结论后依据"), "{}", prompt.prompt);
        assert!(prompt.prompt.contains("### 知识 概念/试点.md"), "{}", prompt.prompt);
        assert!(prompt.prompt.contains("（依据更新于 2026-04-05）"), "{}", prompt.prompt);
        assert!(
            prompt.prompt.contains("本年度试点推进覆盖三个虚构部门"),
            "{}",
            prompt.prompt
        );
        assert!(!prompt.prompt.contains("与主题无关的段落"), "{}", prompt.prompt);
        assert_eq!(prompt.material_count, 1);
        assert_eq!(prompt.knowledge_count, 1);
        let _ = fs::remove_dir_all(&vault);
    }
}
