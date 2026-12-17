//! 写作工作台命令：需求解析、素材收集、大纲、章节生成、审校、事实核验、草稿、搭档对话、导出与知识回流（OD-WT-601 ~ OD-WT-900）。

use serde::Deserialize;
use tauri::State;

use crate::{
    document_store,
    export_engine,
    fact_check,
    knowledge_examples,
    knowledge_ingest,
    knowledge_quality,
    knowledge_vault,
    material_store,
    profile_rules,
    task_shell,
    vault_archive,
    worklog_records,
    writing_assistant,
    writing_collect,
    writing_draft,
    writing_outline,
    writing_parse,
    writing_records,
    writing_research,
    writing_review,
    writing_section,
    writing_store,
    writing_think,
    writing_websearch,
};
use crate::host_runtime::{
    SharedHost,
    add_counts,
    gate_user_text,
    work_root,
};
use crate::commands::tasks::{
    current_rule_policy,
};
use crate::commands::knowledge::configured_vault_root;
use crate::commands::worklog::worklog_offset_minutes;
use crate::engine_supervisor::EngineConfig;

// ---------------------------------------------------------------------------
// 第四阶段：智能素材收集 IPC（OD-WT-605）
//
// 组合 509 material_query、知识库词法检索与 508 项目概览的只读查询，不落盘。
// `writing_id` 是用户可见编号，过统一闸门；过滤条件不落盘，按 506 R5 口径
// 只做白名单与形状校验，不进入红线扫描。用户选择走 601 写作任务更新，
// 采纳/排除/重点说明写进追加状态记录。
// ---------------------------------------------------------------------------

pub(crate) fn writing_collect_materials_impl(
    root: &std::path::Path,
    vault: Option<&std::path::Path>,
    policy: &profile_rules::RulePolicy,
    request: writing_collect::CollectRequest,
) -> Result<writing_collect::CollectedMaterials, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    writing_collect::collect_materials_from(
        root,
        vault,
        &request.filter,
        &writing_id,
        &request.knowledge_hints,
        request.include_pending,
    )
}

/// 选材候选检索：主题词过红线与掩码后，只读检索工作记录。
pub(crate) fn writing_worklog_candidates_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    keyword: &str,
) -> Result<writing_collect::WorklogCandidates, String> {
    let (keyword, _) = gate_user_text(keyword, policy, "素材候选检索词")?;
    writing_collect::worklog_candidates(root, &keyword)
}

/// 选材候选检索：主题词过红线与掩码后，只读检索工作任务。
pub(crate) fn writing_task_candidates_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    keyword: &str,
) -> Result<writing_collect::TaskCandidates, String> {
    let (keyword, _) = gate_user_text(keyword, policy, "素材候选检索词")?;
    writing_collect::task_candidates(root, &keyword)
}

pub(crate) fn writing_select_materials_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_collect::SelectionRequest,
    now: f64,
) -> Result<writing_collect::SelectionOutcome, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    if let Some(note) = request.note.clone() {
        if !note.trim().is_empty() {
            let (masked, _) = gate_user_text(&note, policy, "素材选择说明")?;
            request.note = Some(masked);
        }
    }
    writing_collect::apply_selection(root, &request, now)
}

#[tauri::command(async)]
pub(crate) fn writing_collect_materials(
    state: State<'_, SharedHost>,
    request: writing_collect::CollectRequest,
) -> Result<writing_collect::CollectedMaterials, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let vault = configured_vault_root(&paths).ok();
    writing_collect_materials_impl(&root, vault.as_deref(), &policy, request)
}

/// 从工作记录带入选材候选：只读检索，用户确认后才经 material_create 落盘。
#[tauri::command(async)]
pub(crate) fn writing_worklog_candidates(
    state: State<'_, SharedHost>,
    keyword: String,
) -> Result<writing_collect::WorklogCandidates, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_worklog_candidates_impl(&root, &policy, &keyword)
}

/// 从工作任务带入选材候选：只读检索，用户确认后才经 material_create 落盘。
#[tauri::command(async)]
pub(crate) fn writing_task_candidates(
    state: State<'_, SharedHost>,
    keyword: String,
) -> Result<writing_collect::TaskCandidates, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_task_candidates_impl(&root, &policy, &keyword)
}

/// OD-WT-605 扩展：写作素材联网检索。检索词过红线与掩码后调用本机
/// AnySearch CLI；结果只返回界面不落盘，用户确认后才经 material_create
/// 的既有闸门写入素材篮。CLI 缺失时如实报错，不静默降级。
#[derive(Debug, Deserialize)]
pub(crate) struct WritingWebSearchRequest {
    pub(crate) query: String,
    #[serde(default)]
    pub(crate) max_results: u32,
}

#[tauri::command(async)]
pub(crate) fn writing_web_search(
    state: State<'_, SharedHost>,
    request: WritingWebSearchRequest,
) -> Result<writing_websearch::WebSearchOutcome, String> {
    let policy = current_rule_policy(&state)?;
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    let (masked_query, counts) = gate_user_text(&request.query, &policy, "素材检索词")?;
    let config = EngineConfig::from_env(&app_root)?;
    writing_websearch::web_search(
        &writing_websearch::WebSearchRequest {
            query: masked_query,
            max_results: request.max_results,
        },
        &config.python,
        &app_root,
        counts.any(),
    )
}

/// 检索结果的正文抽取：只接受公网 http/https 地址，结果不落盘。
/// 用户确认后才把正文经 material_create 写入素材篮（见 0.2.66 的界面流程）。
#[tauri::command(async)]
pub(crate) fn writing_web_extract(
    state: State<'_, SharedHost>,
    request: writing_websearch::WebExtractRequest,
) -> Result<writing_websearch::WebExtractOutcome, String> {
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    let config = EngineConfig::from_env(&app_root)?;
    writing_websearch::extract_page(&request, &config.python, &app_root)
}

#[tauri::command(async)]
pub(crate) fn writing_select_materials(
    state: State<'_, SharedHost>,
    request: writing_collect::SelectionRequest,
) -> Result<writing_collect::SelectionOutcome, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_select_materials_impl(&root, &policy, request, task_shell::now_secs())
}

// ---------------------------------------------------------------------------
// 第四阶段：大纲生成与确认 IPC（OD-WT-606）
//
// 宿主组提示词，模型调用仍在界面侧；生成命令不写文件。确认命令先把用户
// 可编辑的大纲文本全部过红线与掩码，再由 602 写 outline.md 与快照，最后经
// 601 状态表迁移到「写作中」（必须带 is_outline_confirmed=true）。
// 类型模板从应用数据根 config/ 读取；文件不存在时使用内嵌默认，零写入。
// ---------------------------------------------------------------------------

pub(crate) fn writing_outline_generate_impl(
    root: &std::path::Path,
    config_dir: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_outline::OutlineGenerateRequest,
) -> Result<writing_outline::WritingOutlinePrompt, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let mut prompt = writing_outline::generate_outline_prompt(
        root,
        config_dir,
        &writing_outline::OutlineGenerateRequest {
            writing_id,
            start_no: request.start_no,
        },
    )?;
    prompt.masked = counts.any();
    prompt.masked_id_card = counts.id_card;
    prompt.masked_phone = counts.phone;
    Ok(prompt)
}

fn gate_outline_text(
    outline: &mut writing_outline::WritingOutline,
    policy: &profile_rules::RulePolicy,
) -> Result<profile_rules::MaskCounts, String> {
    let mut total = profile_rules::MaskCounts::default();
    let mut apply = |value: &mut String, target: &str| -> Result<(), String> {
        let (masked, extra) = gate_user_text(value, policy, target)?;
        *value = masked;
        add_counts(&mut total, extra);
        Ok(())
    };
    apply(&mut outline.title, "大纲标题")?;
    apply(&mut outline.writing_purpose, "大纲写作目的")?;
    for point in outline.core_points.iter_mut() {
        apply(point, "大纲核心观点")?;
    }
    for section in outline.sections.iter_mut() {
        apply(&mut section.heading, "大纲章节标题")?;
        apply(&mut section.focus, "大纲章节写作重点")?;
        for value in section.sub_headings.iter_mut() {
            apply(value, "大纲小节标题")?;
        }
    }
    Ok(total)
}

pub(crate) fn writing_outline_confirm_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_outline::OutlineConfirmRequest,
    now: f64,
) -> Result<writing_outline::WritingOutlineConfirmed, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    let mut total = counts;
    if let Some(note) = request.note.clone() {
        if !note.trim().is_empty() {
            let (masked, extra) = gate_user_text(&note, policy, "大纲确认说明")?;
            request.note = Some(masked);
            add_counts(&mut total, extra);
        }
    }
    let outline_counts = gate_outline_text(&mut request.outline, policy)?;
    add_counts(&mut total, outline_counts);
    let mut confirmed = writing_outline::confirm_outline(root, &request, now)?;
    confirmed.masked = total.any();
    confirmed.masked_id_card = total.id_card;
    confirmed.masked_phone = total.phone;
    Ok(confirmed)
}

pub(crate) fn writing_outline_get_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    writing_id: &str,
) -> Result<writing_outline::WritingOutlineConfirmed, String> {
    let (writing_id, counts) = gate_user_text(writing_id, policy, "写作任务编号")?;
    let mut confirmed = writing_outline::read_confirmed_outline(root, &writing_id)?;
    confirmed.masked = counts.any();
    confirmed.masked_id_card = counts.id_card;
    confirmed.masked_phone = counts.phone;
    Ok(confirmed)
}

/// OD-WT-606：生成大纲提示词。只读任务与素材包，不写任何文件。
#[tauri::command(async)]
pub(crate) fn writing_outline_generate(
    state: State<'_, SharedHost>,
    request: writing_outline::OutlineGenerateRequest,
) -> Result<writing_outline::WritingOutlinePrompt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    writing_outline_generate_impl(&root, &config_dir, &policy, request)
}

/// 章节素材映射调整：只改本章 material_ids，不改大纲结构与任务状态。
#[tauri::command(async)]
pub(crate) fn writing_outline_set_section_materials(
    state: State<'_, SharedHost>,
    request: writing_outline::SectionMaterialsRequest,
) -> Result<writing_outline::WritingOutlineConfirmed, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let (writing_id, _) = gate_user_text(&request.writing_id, &policy, "写作任务编号")?;
    let mut request = request;
    request.writing_id = writing_id;
    writing_outline::set_section_materials(&root, &request, task_shell::now_secs())
}

/// OD-WT-606：用户确认可编辑大纲 → outline.md + 快照 → 写作中。
#[tauri::command(async)]
pub(crate) fn writing_outline_confirm(
    state: State<'_, SharedHost>,
    request: writing_outline::OutlineConfirmRequest,
) -> Result<writing_outline::WritingOutlineConfirmed, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_outline_confirm_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-606：读取已确认大纲；未确认时明确报错。
#[tauri::command(async)]
pub(crate) fn writing_outline_get(
    state: State<'_, SharedHost>,
    writing_id: String,
) -> Result<writing_outline::WritingOutlineConfirmed, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_outline_get_impl(&root, &policy, &writing_id)
}

// ---------------------------------------------------------------------------
// 第四阶段：分章节写作 IPC（OD-WT-607）
//
// 照 606 模式：宿主组提示词，模型调用仍在界面侧；生成/修订命令不写文件。
// 确认命令先把章节稿正文、引用原文、四分法文本与说明全部过红线与掩码，
// 再由 602 写正文.md 与完整正文快照，由 603 追加本章引用。AI 没有直接
// 定稿写通道，章节稿只有用户调用 confirm 才会落盘。
// ---------------------------------------------------------------------------

fn gate_section_draft(
    draft: &mut writing_section::SectionDraft,
    policy: &profile_rules::RulePolicy,
) -> Result<profile_rules::MaskCounts, String> {
    let mut total = profile_rules::MaskCounts::default();
    let (content, extra) = gate_user_text(&draft.content, policy, "章节稿正文")?;
    draft.content = content;
    add_counts(&mut total, extra);
    for citation in draft.citations.iter_mut() {
        let (quote, extra) = gate_user_text(&citation.quote, policy, "章节引用原文")?;
        citation.quote = quote;
        add_counts(&mut total, extra);
    }
    for segment in draft.segments.iter_mut() {
        let (text, extra) = gate_user_text(&segment.text, policy, "四分法标注文本")?;
        segment.text = text;
        add_counts(&mut total, extra);
        if let Some(quote) = segment.quote.clone() {
            let (masked, extra) = gate_user_text(&quote, policy, "四分法标注引用")?;
            segment.quote = Some(masked);
            add_counts(&mut total, extra);
        }
    }
    Ok(total)
}

pub(crate) fn writing_section_generate_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_section::SectionGenerateRequest,
) -> Result<writing_section::WritingSectionPrompt, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let mut prompt = writing_section::generate_section_prompt(
        root,
        &writing_section::SectionGenerateRequest {
            writing_id,
            section_no: request.section_no,
        },
    )?;
    prompt.masked = counts.any();
    prompt.masked_id_card = counts.id_card;
    prompt.masked_phone = counts.phone;
    Ok(prompt)
}

#[allow(dead_code)]
pub(crate) fn writing_section_confirm_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_section::SectionConfirmRequest,
    now: f64,
) -> Result<writing_section::WritingSectionConfirmed, String> {
    writing_section_confirm_impl_with_stage(root, policy, request, now, |_| Ok(()))
}

fn writing_section_confirm_impl_with_stage<F>(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_section::SectionConfirmRequest,
    now: f64,
    stage_examples: F,
) -> Result<writing_section::WritingSectionConfirmed, String>
where
    F: FnOnce(&writing_section::WritingSectionConfirmed) -> Result<(), String>,
{
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    let mut total = counts;
    if let Some(note) = request.note.clone() {
        if !note.trim().is_empty() {
            let (masked, extra) = gate_user_text(&note, policy, "章节确认说明")?;
            request.note = Some(masked);
            add_counts(&mut total, extra);
        }
    }
    if let Some(text) = request.ai_draft_text.clone() {
        if !text.trim().is_empty() {
            let (masked, extra) = gate_user_text(&text, policy, "AI 原稿")?;
            request.ai_draft_text = Some(masked);
            add_counts(&mut total, extra);
        }
    }
    let draft_counts = gate_section_draft(&mut request.draft, policy)?;
    add_counts(&mut total, draft_counts);
    let mut confirmed =
        writing_section::confirm_section_with_stage(root, &request, now, stage_examples)?;
    confirmed.masked = total.any();
    confirmed.masked_id_card = total.id_card;
    confirmed.masked_phone = total.phone;
    Ok(confirmed)
}

pub(crate) fn writing_section_get_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    writing_id: &str,
    section_no: u32,
) -> Result<writing_section::WritingSectionState, String> {
    let (writing_id, counts) = gate_user_text(writing_id, policy, "写作任务编号")?;
    let mut state = writing_section::read_section_state(root, &writing_id, section_no)?;
    state.masked = counts.any();
    state.masked_id_card = counts.id_card;
    state.masked_phone = counts.phone;
    Ok(state)
}

pub(crate) fn writing_section_revise_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_section::SectionReviseRequest,
) -> Result<writing_section::WritingSectionRevisePrompt, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    let mut total = counts;
    if !request.instruction.trim().is_empty() {
        let (instruction, extra) = gate_user_text(&request.instruction, policy, "修订补充说明")?;
        request.instruction = instruction;
        add_counts(&mut total, extra);
    }
    let mut prompt = writing_section::revise_section_prompt(root, &request)?;
    prompt.masked = total.any();
    prompt.masked_id_card = total.id_card;
    prompt.masked_phone = total.phone;
    Ok(prompt)
}

/// OD-WT-607：生成章节提示词。只读任务、大纲与本章素材，不写任何文件。
#[tauri::command(async)]
pub(crate) fn writing_section_generate(
    state: State<'_, SharedHost>,
    request: writing_section::SectionGenerateRequest,
) -> Result<writing_section::WritingSectionPrompt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_section_generate_impl(&root, &policy, request)
}

/// OD-WT-607：用户确认章节稿 → 正文.md + 快照 + 本章引用。
#[tauri::command(async)]
pub(crate) fn writing_section_confirm(
    state: State<'_, SharedHost>,
    request: writing_section::SectionConfirmRequest,
) -> Result<writing_section::WritingSectionConfirmed, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    writing_section_confirm_impl_with_stage(&root, &policy, request, task_shell::now_secs(), |confirmed| {
        knowledge_examples::stage_confirmed_examples(&paths, &policy, offset, confirmed).map(|_| ())
    })
}

/// OD-WT-607：读取当前正文中的指定章节。
#[tauri::command(async)]
pub(crate) fn writing_section_get(
    state: State<'_, SharedHost>,
    writing_id: String,
    section_no: u32,
) -> Result<writing_section::WritingSectionState, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_section_get_impl(&root, &policy, &writing_id, section_no)
}

/// OD-WT-607：构建章节修订提示词；应用修订仍走 writing_section_confirm。
#[tauri::command(async)]
pub(crate) fn writing_section_revise(
    state: State<'_, SharedHost>,
    request: writing_section::SectionReviseRequest,
) -> Result<writing_section::WritingSectionRevisePrompt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_section_revise_impl(&root, &policy, request)
}

// ---------------------------------------------------------------------------
// 第四阶段：事实核验 IPC（OD-WT-609）
//
// 确定性引擎在 fact_check.rs（纯函数、无 IO）；本组命令只负责闸门、读取
// 已选素材/知识依据、调用 603 追加核验记录与用户处理单条结论。无法核实
// 只落「无法找到来源」，不删除来源、不编造依据；口径冲突只提示不合并。
// ---------------------------------------------------------------------------

fn knowledge_subject_matches(subject: &str, source_id: &str) -> bool {
    let subject = subject.trim().trim_start_matches("知识库/");
    let source_id = source_id.trim();
    !subject.is_empty()
        && !source_id.is_empty()
        && (subject == source_id || subject.ends_with(source_id) || source_id.ends_with(subject))
}

fn fact_check_knowledge_evidence(
    root: &std::path::Path,
    task: &writing_store::WritingTask,
    request_evidence: &[fact_check::KnowledgeEvidenceInput],
    vault: Option<&std::path::Path>,
    config_dir: &std::path::Path,
    now: f64,
    offset_minutes: i32,
    warnings: &mut Vec<String>,
) -> Result<Vec<fact_check::FactEvidence>, String> {
    let mut evidence: Vec<fact_check::FactEvidence> = Vec::new();
    for item in request_evidence {
        let source_id = item.source_id.trim();
        if source_id.is_empty() {
            return Err("知识核验依据编号不能为空。".to_string());
        }
        let quote = item.quote.trim();
        if quote.is_empty() {
            continue;
        }
        if quote.chars().count() > 200_000 {
            return Err(format!("知识核验依据 {source_id} 的引用原文过长。"));
        }
        evidence.push(fact_check::FactEvidence {
            source_kind: writing_records::CitationSourceKind::Knowledge,
            source_id: source_id.to_string(),
            quote: quote.to_string(),
            outdated: item.outdated,
        });
    }
    let citations = writing_records::list_citations(root, &task.writing_id)?;
    let mut knowledge_ids: Vec<String> = task.selected_knowledge_ids.clone();
    for citation in &citations {
        if citation.source_kind == writing_records::CitationSourceKind::Knowledge {
            knowledge_ids.push(citation.source_id.clone());
            evidence.push(fact_check::FactEvidence {
                source_kind: writing_records::CitationSourceKind::Knowledge,
                source_id: citation.source_id.clone(),
                quote: citation.quote.clone(),
                outdated: false,
            });
        }
    }
    knowledge_ids.retain(|id| !id.trim().is_empty());
    knowledge_ids.sort();
    knowledge_ids.dedup();
    let expired_subjects: Vec<String> = match vault {
        Some(vault) => match knowledge_quality::load_config(config_dir) {
            Ok(config) => knowledge_quality::check_expiry(
                vault,
                now as i64,
                offset_minutes,
                config.expiry_days,
            )
            .map(|report| report.expired.into_iter().map(|item| item.subject).collect())
            .unwrap_or_default(),
            Err(error) => {
                warnings.push(format!("知识过期配置读取失败：{error}"));
                Vec::new()
            }
        },
        None => Vec::new(),
    };
    if let Some(vault) = vault {
        for id in &knowledge_ids {
            if evidence
                .iter()
                .any(|item| item.source_id == *id && !item.quote.trim().is_empty())
            {
                continue;
            }
            match knowledge_vault::read_vault_note(vault, id) {
                Ok(note) => evidence.push(fact_check::FactEvidence {
                    source_kind: writing_records::CitationSourceKind::Knowledge,
                    source_id: id.clone(),
                    quote: note.content,
                    outdated: false,
                }),
                Err(error) => warnings.push(format!("知识条目 {id} 读取失败：{error}")),
            }
        }
    }
    let mut merged: Vec<fact_check::FactEvidence> = Vec::new();
    for item in evidence {
        if let Some(existing) = merged.iter_mut().find(|existing| {
            existing.source_kind == item.source_kind
                && existing.source_id == item.source_id
                && existing.quote == item.quote
        }) {
            existing.outdated |= item.outdated;
        } else {
            merged.push(item);
        }
    }
    for item in merged.iter_mut() {
        if item.source_kind == writing_records::CitationSourceKind::Knowledge
            && expired_subjects
                .iter()
                .any(|subject| knowledge_subject_matches(subject, &item.source_id))
        {
            item.outdated = true;
        }
    }
    Ok(merged)
}

pub(crate) fn writing_factcheck_run_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: fact_check::FactCheckRunRequest,
    now: f64,
    vault: Option<&std::path::Path>,
    config_dir: &std::path::Path,
    offset_minutes: i32,
) -> Result<fact_check::FactCheckRunResponse, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let task = writing_store::read_writing_task(root, &writing_id)?;
    let allowed = task.status == writing_store::STATUS_WRITING
        || task.status == writing_store::STATUS_FACT_CHECKING
        || task.status == writing_store::STATUS_PENDING_REVIEW;
    if !allowed {
        return Err(format!(
            "写作任务当前状态为「{}」；只有「{}」「{}」或「{}」可以运行事实核验。",
            task.status,
            writing_store::STATUS_WRITING,
            writing_store::STATUS_FACT_CHECKING,
            writing_store::STATUS_PENDING_REVIEW
        ));
    }
    let full_text = writing_section::compose_full_text_for(root, &writing_id)?;
    let mut warnings = Vec::new();
    let mut evidence = Vec::new();
    for id in &task.selected_material_ids {
        let material = material_store::read_material(root, id)
            .map_err(|error| format!("读取已选素材 {id} 失败：{error}"))?;
        let quote = if material.source_quote.trim().is_empty() {
            material.content.clone()
        } else {
            material.source_quote.clone()
        };
        if quote.trim().is_empty() {
            warnings.push(format!("素材 {id} 没有可核验的来源原文。"));
            continue;
        }
        evidence.push(fact_check::FactEvidence {
            source_kind: writing_records::CitationSourceKind::Material,
            source_id: id.clone(),
            quote,
            outdated: false,
        });
    }
    evidence.extend(fact_check_knowledge_evidence(
        root,
        &task,
        &request.knowledge_evidence,
        vault,
        config_dir,
        now,
        offset_minutes,
        &mut warnings,
    )?);
    let outcome = fact_check::run_fact_check(&full_text, &evidence, &request.annotations)?;
    let existing_ids: Vec<String> = writing_records::list_fact_checks(root, &writing_id)?
        .into_iter()
        .map(|record| record.record_id)
        .collect();
    let mut appended = 0usize;
    let mut skipped_existing = 0usize;
    for finding in &outcome.findings {
        if existing_ids
            .iter()
            .any(|record_id| record_id == &finding.record_id)
        {
            skipped_existing += 1;
            continue;
        }
        writing_records::append_fact_check(
            root,
            &writing_id,
            &writing_records::FactCheckDraft {
                record_id: Some(finding.record_id.clone()),
                section_no: finding.section_no,
                paragraph_no: finding.paragraph_no,
                check_object: finding.check_object,
                conclusion: finding.conclusion,
                basis: finding.basis.clone(),
                fact_text: Some(finding.fact_text.clone()),
            },
            now,
        )?;
        appended += 1;
    }
    let records = writing_records::list_fact_checks(root, &writing_id)?;
    Ok(fact_check::FactCheckRunResponse {
        writing_id: task.writing_id,
        status: task.status,
        records,
        conflicts: outcome.conflicts,
        stats: outcome.stats,
        appended,
        skipped_existing,
        warnings,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

pub(crate) fn writing_factcheck_resolve_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: fact_check::FactCheckResolveRequest,
) -> Result<fact_check::FactCheckResolveResponse, String> {
    let (writing_id, mut counts) =
        gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let resolution = writing_records::ResolutionStatus::from_label(&request.resolution)?;
    if resolution == writing_records::ResolutionStatus::Unresolved {
        return Err("核验处理状态只能由用户改为「已接受」「已修改」或「已删除来源项」。"
            .to_string());
    }
    let note = match request.note {
        Some(note) if !note.trim().is_empty() => {
            if note.chars().count() > 500 {
                return Err("核验处理备注最多 500 字符。".to_string());
            }
            let (masked, extra) = gate_user_text(&note, policy, "核验处理备注")?;
            add_counts(&mut counts, extra);
            Some(masked)
        }
        _ => None,
    };
    let record = writing_records::update_resolution(
        root,
        &writing_id,
        &request.record_id,
        &request.resolution,
    )?;
    Ok(fact_check::FactCheckResolveResponse {
        record,
        note,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

/// OD-WT-609：运行事实核验。只读正文与已选依据，结论经 603 追加落盘。
#[tauri::command(async)]
pub(crate) fn writing_factcheck_run(
    state: State<'_, SharedHost>,
    request: fact_check::FactCheckRunRequest,
) -> Result<fact_check::FactCheckRunResponse, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let vault = configured_vault_root(&paths).ok();
    let offset = worklog_offset_minutes(&state);
    writing_factcheck_run_impl(
        &root,
        &policy,
        request,
        task_shell::now_secs(),
        vault.as_deref(),
        &paths.config,
        offset,
    )
}

/// OD-WT-609：用户处理单条核验结论，走 603 按行重写。
#[tauri::command(async)]
pub(crate) fn writing_factcheck_resolve(
    state: State<'_, SharedHost>,
    request: fact_check::FactCheckResolveRequest,
) -> Result<fact_check::FactCheckResolveResponse, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_factcheck_resolve_impl(&root, &policy, request)
}

// ---------------------------------------------------------------------------
// 第四阶段：审阅修改与版本 IPC（OD-WT-608）
//
// 架构契合：薄封装 607 的修订确认通道 + 602 版本存储 + 603 记录；十维审阅
// 检查单只作为宿主组提示词，模型调用仍在界面侧，零新增模型通道。审阅结果
// 只是问题清单，不写正文；用户应用某条问题后，修订稿仍经 607 confirm_section
// 同一路径写入正文与快照，再经 601 追加应用留痕。版本恢复必须显式确认，
// 状态不变、只追加「恢复 vX」状态记录。
// ---------------------------------------------------------------------------

pub(crate) fn writing_review_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_review::ReviewRequest,
) -> Result<writing_review::WritingReviewPrompt, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let mut total = counts;
    let mut instruction = request.instruction;
    if !instruction.trim().is_empty() {
        let (masked, extra) = gate_user_text(&instruction, policy, "审阅补充说明")?;
        instruction = masked;
        add_counts(&mut total, extra);
    }
    let mut prompt = writing_review::build_review_prompt(
        root,
        &writing_review::ReviewRequest {
            writing_id,
            instruction,
        },
    )?;
    prompt.masked = total.any();
    prompt.masked_id_card = total.id_card;
    prompt.masked_phone = total.phone;
    Ok(prompt)
}

#[allow(dead_code)]
pub(crate) fn writing_review_apply_finding_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_review::ReviewApplyRequest,
    now: f64,
) -> Result<writing_review::ReviewFindingApplied, String> {
    writing_review_apply_finding_impl_with_stage(root, policy, request, now, |_, _| Ok(()))
}

fn writing_review_apply_finding_impl_with_stage<F>(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_review::ReviewApplyRequest,
    now: f64,
    stage_examples: F,
) -> Result<writing_review::ReviewFindingApplied, String>
where
    F: FnOnce(&writing_review::ReviewFindingApplied, &str) -> Result<(), String>,
{
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    let mut total = counts;
    if let Some(note) = request.note.clone() {
        if !note.trim().is_empty() {
            let (masked, extra) = gate_user_text(&note, policy, "审阅修订说明")?;
            request.note = Some(masked);
            add_counts(&mut total, extra);
        }
    }
    let (finding_id, extra) =
        gate_user_text(&request.finding.finding_id, policy, "审阅问题编号")?;
    request.finding.finding_id = finding_id;
    add_counts(&mut total, extra);
    let (description, extra) =
        gate_user_text(&request.finding.description, policy, "审阅问题描述")?;
    request.finding.description = description;
    add_counts(&mut total, extra);
    if !request.finding.suggestion.trim().is_empty() {
        let (suggestion, extra) =
            gate_user_text(&request.finding.suggestion, policy, "审阅修改建议")?;
        request.finding.suggestion = suggestion;
        add_counts(&mut total, extra);
    }
    let draft_counts = gate_section_draft(&mut request.draft, policy)?;
    add_counts(&mut total, draft_counts);
    let mut applied = writing_review::apply_finding(root, &request, now)?;
    applied.masked = total.any();
    applied.masked_id_card = total.id_card;
    applied.masked_phone = total.phone;
    if let Err(error) = stage_examples(&applied, &request.draft.content) {
        eprintln!("写作范例暂存失败（审阅修订已保留）：{error}");
    }
    Ok(applied)
}

pub(crate) fn writing_version_list_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    writing_id: &str,
) -> Result<writing_review::WritingVersionList, String> {
    let (writing_id, _) = gate_user_text(writing_id, policy, "写作任务编号")?;
    writing_review::list_version_summaries(root, &writing_id)
}

pub(crate) fn writing_version_diff_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_review::VersionDiffRequest,
) -> Result<writing_review::WritingVersionDiff, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    writing_review::diff_versions(root, &request)
}

pub(crate) fn writing_version_restore_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_review::VersionRestoreRequest,
    now: f64,
) -> Result<writing_review::WritingVersionRestored, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    writing_review::restore_version(root, &request, now)
}

/// OD-WT-608：构建十维审阅提示词。只读任务、大纲与正文，不写任何文件。
#[tauri::command(async)]
pub(crate) fn writing_review(
    state: State<'_, SharedHost>,
    request: writing_review::ReviewRequest,
) -> Result<writing_review::WritingReviewPrompt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_review_impl(&root, &policy, request)
}

/// OD-WT-608：用户应用某条审阅问题 → 607 确认通道写正文/快照 + 状态记录留痕。
#[tauri::command(async)]
pub(crate) fn writing_review_apply_finding(
    state: State<'_, SharedHost>,
    request: writing_review::ReviewApplyRequest,
) -> Result<writing_review::ReviewFindingApplied, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    writing_review_apply_finding_impl_with_stage(
        &root,
        &policy,
        request,
        task_shell::now_secs(),
        |applied, content| {
            knowledge_examples::stage_text_examples(
                &paths,
                &policy,
                offset,
                &applied.writing_id,
                applied.section_no,
                applied.version,
                content,
            )
            .map(|_| ())
        },
    )
}

/// OD-WT-608：版本列表（含每版说明与段落差异摘要）。
#[tauri::command(async)]
pub(crate) fn writing_version_list(
    state: State<'_, SharedHost>,
    writing_id: String,
) -> Result<writing_review::WritingVersionList, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_version_list_impl(&root, &policy, &writing_id)
}

/// OD-WT-608：两份历史版本的段落级对比。
#[tauri::command(async)]
pub(crate) fn writing_version_diff(
    state: State<'_, SharedHost>,
    request: writing_review::VersionDiffRequest,
) -> Result<writing_review::WritingVersionDiff, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_version_diff_impl(&root, &policy, request)
}

/// OD-WT-608：恢复历史版本（须用户确认；状态不变，追加「恢复 vX」留痕）。
#[tauri::command(async)]
pub(crate) fn writing_version_restore(
    state: State<'_, SharedHost>,
    request: writing_review::VersionRestoreRequest,
) -> Result<writing_review::WritingVersionRestored, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_version_restore_impl(&root, &policy, request, task_shell::now_secs())
}


#[tauri::command(async)]
pub(crate) fn writing_parse_requirement(
    state: State<'_, SharedHost>,
    text: String,
) -> Result<writing_parse::WritingParsePrompt, String> {
    let policy = current_rule_policy(&state)?;
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    let (masked_text, counts) = gate_user_text(&text, &policy, "写作需求")?;
    let config = EngineConfig::from_env(&app_root)?;
    let prompt = writing_parse::build_requirement_prompt(
        &config.python,
        &config.engine_dir,
        &masked_text,
    )?;
    Ok(writing_parse::WritingParsePrompt {
        prompt,
        user_input_text: masked_text,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

/// OD-WT-604：解析落地。校验模型输出并返回草稿；本命令不落盘，
/// 用户确认后才经 writing_create_from_requirement 创建任务。
#[tauri::command(async)]
pub(crate) fn writing_parse_requirement_apply(
    result_text: String,
) -> Result<writing_parse::WritingRequirementApplied, String> {
    writing_parse::validate_requirement_payload(&result_text)
}

/// 用户确认草稿后的创建路径：所有字段再过一次红线与掩码，
/// 再交给 writing_store 落盘，初始状态固定为「需求待整理」。
pub(crate) fn writing_create_from_requirement_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut draft: writing_parse::WritingRequirementDraft,
    now: f64,
) -> Result<writing_parse::WritingTaskCreated, String> {
    let mut counts = profile_rules::MaskCounts::default();
    for (value, target) in [
        (&mut draft.title, "写作标题"),
        (&mut draft.topic, "写作主题"),
        (&mut draft.writing_purpose, "写作目的"),
        (&mut draft.audience, "目标受众"),
        (&mut draft.writing_period, "写作周期"),
        (&mut draft.expected_length, "预计篇幅"),
        (&mut draft.writing_style, "写作风格"),
    ] {
        if let Some(text) = value.as_mut() {
            let (masked, extra) = gate_user_text(text, policy, target)?;
            *text = masked;
            add_counts(&mut counts, extra);
        }
    }
    for item in draft.requirements.iter_mut() {
        let (masked, extra) = gate_user_text(item, policy, "写作要求")?;
        *item = masked;
        add_counts(&mut counts, extra);
    }
    let task = writing_parse::create_writing_task_from_requirement(root, &draft, now)?;
    Ok(writing_parse::WritingTaskCreated {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

/// OD-WT-604：用户确认后创建写作任务（调 601 writing_store create）。
#[tauri::command(async)]
pub(crate) fn writing_create_from_requirement(
    state: State<'_, SharedHost>,
    draft: writing_parse::WritingRequirementDraft,
) -> Result<writing_parse::WritingTaskCreated, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_create_from_requirement_impl(&root, &policy, draft, task_shell::now_secs())
}

/// OD-WT-610：写作任务列表（只读）。
///
/// 604-609 提供了解析、素材、大纲与章节命令，但没有把 601 的
/// list_writing_tasks 暴露给界面；工作台需要按状态/类型分组展示任务，
/// 因此补一条只读命令。过滤条件不落盘，排序与白名单校验沿用 601。
#[tauri::command(async)]
pub(crate) fn writing_list(
    state: State<'_, SharedHost>,
    filter: Option<writing_store::WritingTaskFilter>,
) -> Result<writing_store::WritingTaskListing, String> {
    let root = work_root(&state)?;
    writing_store::list_writing_tasks(&root, &filter.unwrap_or_default())
}

/// OD-WT-702：需求简报编辑请求。patch 复用 601 的 WritingTaskPatch；
/// 已归档/已取消任务由 store 层拒绝。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WritingUpdateRequest {
    pub(crate) writing_id: String,
    #[serde(default)]
    pub(crate) patch: writing_store::WritingTaskPatch,
}

pub(crate) fn writing_update_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: WritingUpdateRequest,
    now: f64,
) -> Result<writing_store::WritingTask, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let mut patch = request.patch;
    if patch.selected_material_ids.is_some()
        || patch.selected_knowledge_ids.is_some()
        || patch.document_id.is_some()
    {
        return Err(
            "简报编辑只能修改类型、标题、主题、目的、受众、周期、篇幅、风格与要点。".to_string(),
        );
    }
    for (value, target) in [
        (&mut patch.title, "写作标题"),
        (&mut patch.document_type, "文稿类型"),
        (&mut patch.writing_purpose, "写作目的"),
        (&mut patch.audience, "目标受众"),
        (&mut patch.writing_period, "写作周期"),
        (&mut patch.topic, "写作主题"),
        (&mut patch.requirements, "写作要点"),
        (&mut patch.expected_length, "预计篇幅"),
        (&mut patch.writing_style, "写作风格"),
        (&mut patch.document_id, "文稿编号"),
    ] {
        if let Some(text) = value.as_mut() {
            let (masked, _) = gate_user_text(text, policy, target)?;
            *text = masked;
        }
    }
    if let Some(reason) = patch.reason.as_mut() {
        let (masked, _) = gate_user_text(reason, policy, "简报修改说明")?;
        *reason = masked;
    }
    let title_changed = patch.title.is_some();
    let updated = writing_store::update_writing_brief(root, &writing_id, &patch, now)?;
    if title_changed {
        writing_outline::sync_title(root, &writing_id, &updated.title, now)?;
    }
    Ok(updated)
}

/// OD-WT-702：用户编辑需求简报，写入 frontmatter 并追加「更新简报」记录。
#[tauri::command(async)]
pub(crate) fn writing_update(
    state: State<'_, SharedHost>,
    request: WritingUpdateRequest,
) -> Result<writing_store::WritingTask, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_update_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-812：任务级模型偏好。provider/model/effort/scope 全部可选；
/// provider 与 model 必须同时给出，两者都空表示清除偏好。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WritingModelPreferenceRequest {
    pub(crate) writing_id: String,
    #[serde(default)]
    pub(crate) provider: Option<String>,
    #[serde(default)]
    pub(crate) model: Option<String>,
    #[serde(default)]
    pub(crate) effort: Option<String>,
    #[serde(default)]
    pub(crate) scope: Option<String>,
}

pub(crate) fn writing_model_preference_save_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: WritingModelPreferenceRequest,
    now: f64,
) -> Result<writing_store::WritingTask, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    // provider/model 不接受自由文本：writing_store 的白名单只放行
    // 字母、数字与 - _ / .，等价于一条格式闸门。
    let provider = request
        .provider
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let model = request
        .model
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let preference = match (provider, model) {
        (Some(provider), Some(model)) => Some(writing_store::WritingModelPreference {
            provider,
            model,
            effort: request.effort,
            scope: request.scope,
        }),
        (None, None) => None,
        _ => {
            return Err("模型偏好需要同时提供 provider 与 model；清除时两者都留空。".to_string())
        }
    };
    writing_store::save_model_preference(root, &writing_id, preference, now)
}

pub(crate) fn writing_model_preference_get_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    writing_id: &str,
) -> Result<Option<writing_store::WritingModelPreference>, String> {
    let (writing_id, _) = gate_user_text(writing_id, policy, "写作任务编号")?;
    writing_store::read_model_preference(root, &writing_id)
}

/// OD-WT-812：读取本稿件模型偏好；没有偏好时返回 null。
#[tauri::command(async)]
pub(crate) fn writing_model_preference_get(
    state: State<'_, SharedHost>,
    writing_id: String,
) -> Result<Option<writing_store::WritingModelPreference>, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_model_preference_get_impl(&root, &policy, &writing_id)
}

/// OD-WT-812：保存或清除本稿件模型偏好；不重启引擎、不新增状态记录。
#[tauri::command(async)]
pub(crate) fn writing_model_preference_save(
    state: State<'_, SharedHost>,
    request: WritingModelPreferenceRequest,
) -> Result<writing_store::WritingTask, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_model_preference_save_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-712：写前思考提示词。只读任务、素材摘要、知识节选与风格段，
/// 模型调用仍由界面侧 submitTask 提交；本命令不写任何文件。
pub(crate) fn writing_think_impl(
    root: &std::path::Path,
    config_dir: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_think::ThinkPromptRequest,
) -> Result<writing_think::WritingThinkPrompt, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let mut total = counts;
    let mut instruction = request.instruction;
    if let Some(text) = instruction.clone() {
        if !text.trim().is_empty() {
            let (masked, extra) = gate_user_text(&text, policy, "写前思考补充关注点")?;
            instruction = Some(masked);
            add_counts(&mut total, extra);
        }
    }
    let mut prompt = writing_think::generate_think_prompt(
        root,
        config_dir,
        &writing_think::ThinkPromptRequest {
            writing_id,
            instruction,
        },
    )?;
    prompt.masked = total.any();
    prompt.masked_id_card = total.id_card;
    prompt.masked_phone = total.phone;
    Ok(prompt)
}

#[tauri::command(async)]
pub(crate) fn writing_think(
    state: State<'_, SharedHost>,
    request: writing_think::ThinkPromptRequest,
) -> Result<writing_think::WritingThinkPrompt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    writing_think_impl(&root, &config_dir, &policy, request)
}

/// 写前思考落地：只校验模型文本，返回结构化结果；用户勾选前不落盘。
#[tauri::command(async)]
pub(crate) fn writing_think_apply(result_text: String) -> Result<writing_think::ThinkPayload, String> {
    writing_think::validate_think_payload(&result_text)
}

/// 用户勾选后才把观点/要点追加进需求要点，带标记行并留「写前思考采纳」记录。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WritingThinkAdoptRequest {
    pub(crate) writing_id: String,
    #[serde(default)]
    pub(crate) viewpoints: Vec<String>,
    #[serde(default)]
    pub(crate) key_points: Vec<String>,
}

pub(crate) fn writing_think_adopt_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: WritingThinkAdoptRequest,
    now: f64,
) -> Result<writing_store::WritingTask, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let task = writing_store::read_writing_task(root, &writing_id)?;
    if !writing_think::status_allows_think(&task.status) {
        return Err(format!(
            "写作任务当前状态为「{}」；只有「{}」「{}」或「{}」可以采纳写前思考。",
            task.status,
            writing_store::STATUS_NEEDS_ORGANIZING,
            writing_store::STATUS_COLLECTING_MATERIALS,
            writing_store::STATUS_OUTLINE_PENDING
        ));
    }
    let mut total = counts;
    let mut items: Vec<String> = Vec::new();
    for (list, target) in [
        (&request.viewpoints, "写前思考采纳观点"),
        (&request.key_points, "写前思考采纳要点"),
    ] {
        for item in list {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.chars().count() > writing_think::MAX_ADOPT_ITEM_CHARS {
                return Err(format!(
                    "{target}单条最多 {} 字。",
                    writing_think::MAX_ADOPT_ITEM_CHARS
                ));
            }
            let (masked, extra) = gate_user_text(trimmed, policy, target)?;
            add_counts(&mut total, extra);
            items.push(masked);
        }
    }
    let requirements = writing_think::merge_requirements(&task.requirements, &items)?;
    let patch = writing_store::WritingTaskPatch {
        requirements: Some(requirements),
        reason: Some("写前思考采纳".to_string()),
        ..Default::default()
    };
    let _ = total;
    writing_store::update_writing_brief(root, &writing_id, &patch, now)
}

/// OD-WT-712：采纳写前思考观点/要点，只更新需求要点，不碰大纲与正文。
#[tauri::command(async)]
pub(crate) fn writing_think_adopt(
    state: State<'_, SharedHost>,
    request: WritingThinkAdoptRequest,
) -> Result<writing_store::WritingTask, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_think_adopt_impl(&root, &policy, request, task_shell::now_secs())
}

// ---------------------------------------------------------------------------
// 6B：写作助手后端（OD-WT-810）
//
// 助手提示词按 4.3 预算组装，模型输出只校验不执行；动作由前端按白名单执行。
// assistant.jsonl 是对话真源，messages 命令可在同一调用里先追加再读取，避免
// 为写日志额外增加命令。所有用户文本仍先过红线扫描与隐私掩码。
// ---------------------------------------------------------------------------

pub(crate) fn writing_assistant_prompt_impl(
    root: &std::path::Path,
    config_dir: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_assistant::AssistantPromptRequest,
) -> Result<writing_assistant::AssistantPrompt, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    if !crate::worklog_records::is_safe_id(&writing_id) {
        return Err(format!("写作任务编号不合法：{writing_id:?}"));
    }
    let mut total = counts;
    let selection = match request.selection {
        Some(text) if !text.trim().is_empty() => {
            let (masked, extra) = gate_user_text(&text, policy, "写作助手选中文字")?;
            add_counts(&mut total, extra);
            Some(masked)
        }
        _ => None,
    };
    let (user_text, extra) = gate_user_text(&request.user_text, policy, "写作助手消息")?;
    add_counts(&mut total, extra);
    let mut prompt = writing_assistant::build_assistant_prompt(
        root,
        config_dir,
        &writing_assistant::AssistantPromptRequest {
            writing_id,
            section_no: request.section_no,
            selection,
            user_text,
        },
    )?;
    prompt.masked = total.any();
    prompt.masked_id_card = total.id_card;
    prompt.masked_phone = total.phone;
    Ok(prompt)
}

/// OD-WT-810：按预算组装助手提示词。只读任务、大纲、正文、资料与风格。
#[tauri::command(async)]
pub(crate) fn writing_assistant_prompt(
    state: State<'_, SharedHost>,
    request: writing_assistant::AssistantPromptRequest,
) -> Result<writing_assistant::AssistantPrompt, String> {
    let root = work_root(&state)?;
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let policy = current_rule_policy(&state)?;
    writing_assistant_prompt_impl(&root, &config_dir, &policy, request)
}

/// OD-WT-810：校验助手输出；命中白名单动作才返回可执行 action。
#[tauri::command(async)]
pub(crate) fn writing_assistant_parse(
    state: State<'_, SharedHost>,
    result_text: String,
) -> Result<writing_assistant::AssistantReply, String> {
    let policy = current_rule_policy(&state)?;
    let (masked, _) = gate_user_text(&result_text, &policy, "写作助手结果")?;
    writing_assistant::validate_assistant_result(&masked)
}

pub(crate) fn writing_assistant_messages_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_assistant::AssistantMessagesRequest,
    now: f64,
) -> Result<writing_assistant::AssistantHistory, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    if !crate::worklog_records::is_safe_id(&writing_id) {
        return Err(format!("写作任务编号不合法：{writing_id:?}"));
    }
    if let Some(draft) = request.message {
        let role = draft.role.trim();
        if role != writing_assistant::ROLE_USER && role != writing_assistant::ROLE_ASSISTANT {
            return Err("消息角色只能是 user 或 assistant。".to_string());
        }
        let (text, _) = gate_user_text(&draft.text, policy, "写作助手消息内容")?;
        if text.trim().is_empty() {
            return Err("消息内容不能为空。".to_string());
        }
        let model = match draft.model {
            Some(model) if !model.trim().is_empty() => {
                let (masked, _) = gate_user_text(&model, policy, "写作助手模型名")?;
                Some(masked)
            }
            _ => None,
        };
        let message = writing_assistant::AssistantMessage {
            at: task_shell::utc_iso8601(now),
            role: role.to_string(),
            text,
            action: draft.action,
            result: draft.result,
            model,
        };
        writing_assistant::append_assistant_message(root, &writing_id, &message)?;
    }
    writing_assistant::list_assistant_messages(root, &writing_id)
}

/// OD-WT-810：追加（可选）并读取最近对话；日志上限 200 条或 2MB。
#[tauri::command(async)]
pub(crate) fn writing_assistant_messages(
    state: State<'_, SharedHost>,
    request: writing_assistant::AssistantMessagesRequest,
) -> Result<writing_assistant::AssistantHistory, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_assistant_messages_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-810：只读一致性检查，不修改正文或引用。
#[tauri::command(async)]
pub(crate) fn writing_consistency_check(
    state: State<'_, SharedHost>,
    writing_id: String,
) -> Result<writing_assistant::ConsistencyReport, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let (writing_id, _) = gate_user_text(&writing_id, &policy, "写作任务编号")?;
    if !crate::worklog_records::is_safe_id(&writing_id) {
        return Err(format!("写作任务编号不合法：{writing_id:?}"));
    }
    writing_assistant::consistency_check(&root, &writing_id)
}

pub(crate) fn writing_research_prompt_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: writing_research::ResearchPromptRequest,
) -> Result<writing_research::ResearchPrompt, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    if !crate::worklog_records::is_safe_id(&writing_id) {
        return Err(format!("写作任务编号不合法：{writing_id:?}"));
    }
    let _task = writing_store::read_writing_task(root, &writing_id)?;
    let (topic, _) = gate_user_text(&request.topic, policy, "研究主题")?;
    let stage = writing_research::ResearchStage::parse(
        &gate_user_text(&request.stage, policy, "研究阶段")?.0,
    )?;
    let prompt = writing_research::build_research_prompt(&topic, stage)?;
    let schema = match stage {
        writing_research::ResearchStage::Plan => writing_research::PLAN_SCHEMA,
        writing_research::ResearchStage::Synthesize => writing_research::BRIEF_SCHEMA,
    };
    Ok(writing_research::ResearchPrompt {
        prompt,
        stage: stage.as_str().to_string(),
        schema: schema.to_string(),
    })
}

/// OD-WT-810：专题研究提示词。plan 出检索词，synthesize 出研究简报契约。
#[tauri::command(async)]
pub(crate) fn writing_research_prompt(
    state: State<'_, SharedHost>,
    request: writing_research::ResearchPromptRequest,
) -> Result<writing_research::ResearchPrompt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_research_prompt_impl(&root, &policy, request)
}

/// OD-WT-810：按阶段校验研究输出；不写 research.json。
#[tauri::command(async)]
pub(crate) fn writing_research_apply(
    state: State<'_, SharedHost>,
    request: writing_research::ResearchApplyRequest,
) -> Result<writing_research::ResearchApplied, String> {
    let policy = current_rule_policy(&state)?;
    let (stage, _) = gate_user_text(&request.stage, &policy, "研究阶段")?;
    let stage = writing_research::ResearchStage::parse(&stage)?;
    let (result_text, _) = gate_user_text(&request.result_text, &policy, "研究结果")?;
    writing_research::validate_research_result(stage, &result_text)
}

// ---------------------------------------------------------------------------
// 6A：写作草稿层与空白快速起稿（OD-WT-801）
//
// 草稿正文可连续编辑，draft_save 只写 写作/<id>/draft.json；提交时按已确认
// 大纲顺序渲染正文，再走 602 save_with_snapshot 生成完整版本。快速起稿不调
// 模型，只创建任务与单节大纲。所有用户文本仍先过红线扫描与隐私掩码。
// ---------------------------------------------------------------------------

pub(crate) fn writing_draft_get_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    writing_id: &str,
) -> Result<writing_draft::DraftReadOutcome, String> {
    let (writing_id, _) = gate_user_text(writing_id, policy, "写作任务编号")?;
    writing_draft::draft_get(root, &writing_id)
}

pub(crate) fn writing_draft_save_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_draft::DraftSaveRequest,
    now: f64,
) -> Result<writing_draft::DraftSaveReceipt, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    for section in request.sections.iter_mut() {
        let (masked, _) = gate_user_text(&section.content, policy, "草稿章节正文")?;
        section.content = masked;
    }
    writing_draft::draft_save(root, &request, now)
}

pub(crate) fn writing_draft_commit_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_draft::DraftCommitRequest,
    now: f64,
) -> Result<document_store::VersionEntry, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    request.writing_id = writing_id;
    if let Some(note) = request.note.clone() {
        if !note.trim().is_empty() {
            let (masked, _) = gate_user_text(&note, policy, "草稿提交说明")?;
            request.note = Some(masked);
        }
    }
    writing_draft::draft_commit(root, &request, now)
}

pub(crate) fn writing_draft_discard_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    writing_id: &str,
    now: f64,
) -> Result<writing_draft::DraftDiscardOutcome, String> {
    let (writing_id, _) = gate_user_text(writing_id, policy, "写作任务编号")?;
    writing_draft::draft_discard(root, &writing_id, now)
}

pub(crate) fn writing_quick_start_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut request: writing_draft::QuickStartRequest,
    now: f64,
) -> Result<writing_store::WritingTask, String> {
    if let Some(title) = request.title.clone() {
        if !title.trim().is_empty() {
            let (masked, _) = gate_user_text(&title, policy, "文稿标题")?;
            request.title = Some(masked);
        }
    }
    if let Some(document_type) = request.document_type.clone() {
        if !document_type.trim().is_empty() {
            let (masked, _) = gate_user_text(&document_type, policy, "文稿类型")?;
            request.document_type = Some(masked);
        }
    }
    if let Some(seed) = request.seed_text.clone() {
        if !seed.trim().is_empty() {
            let (masked, _) = gate_user_text(&seed, policy, "起稿首句")?;
            request.seed_text = Some(masked);
        }
    }
    writing_draft::quick_start(root, &request, now)
}

/// OD-WT-801：读取草稿与当前版本，标记是否与 manifest 冲突。
#[tauri::command(async)]
pub(crate) fn writing_draft_get(
    state: State<'_, SharedHost>,
    writing_id: String,
) -> Result<writing_draft::DraftReadOutcome, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_draft_get_impl(&root, &policy, &writing_id)
}

/// OD-WT-801：保存草稿；base_version 与 current_version 不一致时拒绝覆盖。
#[tauri::command(async)]
pub(crate) fn writing_draft_save(
    state: State<'_, SharedHost>,
    request: writing_draft::DraftSaveRequest,
) -> Result<writing_draft::DraftSaveReceipt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_draft_save_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-801：提交草稿为完整版本并删除 draft.json。
#[tauri::command(async)]
pub(crate) fn writing_draft_commit(
    state: State<'_, SharedHost>,
    request: writing_draft::DraftCommitRequest,
) -> Result<document_store::VersionEntry, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_draft_commit_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-801：丢弃草稿，不产生版本。
#[tauri::command(async)]
pub(crate) fn writing_draft_discard(
    state: State<'_, SharedHost>,
    writing_id: String,
) -> Result<writing_draft::DraftDiscardOutcome, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_draft_discard_impl(&root, &policy, &writing_id, task_shell::now_secs())
}

/// OD-WT-801：空白快速起稿；不调用模型，创建单节大纲并进入写作中。
#[tauri::command(async)]
pub(crate) fn writing_quick_start(
    state: State<'_, SharedHost>,
    request: writing_draft::QuickStartRequest,
) -> Result<writing_store::WritingTask, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_quick_start_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-613：用户触发的写作状态迁移。
///
/// 状态迁移只接受 601 的合法表；从「待审核」进入「已定稿」时先写
/// label=final 的正文快照，再推进状态。AI 与本命令无调用通道。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WritingStatusTransitionRequest {
    pub(crate) writing_id: String,
    pub(crate) to: String,
    #[serde(default)]
    pub(crate) reason: Option<String>,
}

pub(crate) fn writing_status_transition_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: WritingStatusTransitionRequest,
    now: f64,
) -> Result<writing_store::WritingTask, String> {
    let (writing_id, counts) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let _ = counts;
    let reason = match request.reason {
        Some(value) if !value.trim().is_empty() => {
            let (masked, _) = gate_user_text(&value, policy, "状态迁移理由")?;
            Some(masked)
        }
        _ => None,
    };
    let to = request.to.trim().to_string();
    let task = writing_store::read_writing_task(root, &writing_id)?;
    let outline_confirmed = if task.status == writing_store::STATUS_OUTLINE_PENDING
        && to == writing_store::STATUS_WRITING
    {
        writing_outline::read_confirmed_outline(root, &writing_id).is_ok()
    } else {
        false
    };
    if to == writing_store::STATUS_FINALIZED
        && task.status == writing_store::STATUS_PENDING_REVIEW
        && writing_store::is_allowed_transition(&task.status, &to, outline_confirmed)
    {
        export_engine::finalize_snapshot(root, &writing_id, now)?;
    }
    writing_store::transition_writing_status(
        root,
        &writing_id,
        &to,
        outline_confirmed,
        reason.as_deref(),
        now,
    )
}

/// OD-WT-613：用户触发任务状态迁移（600 迁移表门禁）。
#[tauri::command(async)]
pub(crate) fn writing_status_transition(
    state: State<'_, SharedHost>,
    request: WritingStatusTransitionRequest,
) -> Result<writing_store::WritingTask, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    writing_status_transition_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-613：citations / factcheck 只读查询。
#[tauri::command(async)]
pub(crate) fn writing_records_query(
    state: State<'_, SharedHost>,
    request: export_engine::RecordsQueryRequest,
) -> Result<export_engine::RecordsQueryResult, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let (writing_id, _) = gate_user_text(&request.writing_id, &policy, "写作任务编号")?;
    let mut request = request;
    request.writing_id = writing_id;
    export_engine::query_records(&root, &request)
}

/// OD-WT-613：文稿导出。MD 三态、公文 DOCX、阅读 PDF、公众号 HTML。
///
/// 导出前先过当前 Profile 的敏感词扫描；导出只写用户指定目录或默认
/// 导出目录，随后经 602 追加 manifest 回执，不触达网络。
#[tauri::command(async)]
pub(crate) fn writing_export(
    state: State<'_, SharedHost>,
    request: export_engine::ExportRequest,
) -> Result<export_engine::ExportOutcome, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let (writing_id, _) = gate_user_text(&request.writing_id, &policy, "写作任务编号")?;
    let (app_root, config_dir) = {
        let host = state.lock().unwrap();
        (host.paths.root.clone(), host.paths.config.clone())
    };
    let mut request = request;
    request.writing_id = writing_id;
    let tools = export_engine::ExportTools::discover();
    export_engine::export_writing(
        &root,
        &app_root,
        &config_dir,
        &request,
        &policy,
        &tools,
        task_shell::now_secs(),
    )
}

/// 列出可用的写作导出排版模板（3 套内置 + config/export-templates/*.html 自定义模板）。
#[tauri::command(async)]
pub(crate) fn writing_export_templates_list(
    state: State<'_, SharedHost>,
) -> Result<export_engine::ExportTemplateCatalog, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    Ok(export_engine::list_export_templates(&config_dir))
}

/// 初始化并打开写作导出模板目录，方便用户直接放入/编辑自定义 HTML 模板。
#[tauri::command(async)]
pub(crate) fn writing_export_templates_open(
    state: State<'_, SharedHost>,
) -> Result<serde_json::Value, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let dir = export_engine::ensure_export_templates_dir(&config_dir)?;
    crate::platform::open_target(&dir)?;
    Ok(serde_json::json!({
        "ok": true,
        "opened": dir.to_string_lossy().to_string(),
    }))
}

/// OD-WT-614：归档预览/执行入参。preview=true 只读清单，不写知识库。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WritingArchiveRequest {
    pub(crate) writing_id: String,
    #[serde(default)]
    pub(crate) preview: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct WritingFactCheckCount {
    pub conclusion: String,
    pub count: u64,
}

/// 知识回流候选：用户勾选后才提交，未勾选内容不进任何治理通道。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WritingKnowledgeSelection {
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub source_quote: String,
}

/// 归档记录关联：写作任务、素材、知识、核验统计、版本与导出清单。
#[derive(Debug, Clone, serde::Serialize)]
pub struct WritingArchiveAssociation {
    pub writing_id: String,
    pub title: String,
    pub status: String,
    pub version: u64,
    pub selected_material_ids: Vec<String>,
    pub selected_knowledge_ids: Vec<String>,
    pub factcheck_counts: Vec<WritingFactCheckCount>,
    pub export_receipts: Vec<document_store::ExportReceipt>,
    pub already_archived: bool,
    pub archive_path: Option<String>,
    pub knowledge_candidates: Vec<WritingKnowledgeSelection>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct WritingArchiveOutcome {
    pub preview: bool,
    pub can_archive: bool,
    pub blocked_reason: Option<String>,
    pub association: WritingArchiveAssociation,
    pub vault: Option<vault_archive::ArchiveReceipt>,
    pub manifest_receipt: Option<document_store::ExportReceipt>,
    pub status_after: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WritingKnowledgeFeedbackRequest {
    pub(crate) writing_id: String,
    pub(crate) selections: Vec<WritingKnowledgeSelection>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct WritingKnowledgeFeedbackOutcome {
    pub writing_id: String,
    pub ok: bool,
    pub selected_count: usize,
    pub admitted: Vec<knowledge_ingest::AdmittedRawFile>,
    pub rejected: Vec<knowledge_ingest::IngestRejection>,
    pub index_updated: bool,
    pub index_path: String,
    pub errors: Vec<String>,
    pub note: String,
}

fn writing_archive_factcheck_counts(
    root: &std::path::Path,
    writing_id: &str,
) -> Result<Vec<WritingFactCheckCount>, String> {
    let records = writing_records::list_fact_checks(root, writing_id)?;
    Ok(writing_records::CHECK_CONCLUSIONS
        .iter()
        .map(|conclusion| WritingFactCheckCount {
            conclusion: conclusion.as_str().to_string(),
            count: records
                .iter()
                .filter(|record| record.conclusion == *conclusion)
                .count() as u64,
        })
        .collect())
}

fn writing_archive_candidates(
    root: &std::path::Path,
    writing_id: &str,
    outline: &writing_outline::WritingOutline,
) -> Vec<WritingKnowledgeSelection> {
    let mut candidates = Vec::new();
    for section in &outline.sections {
        let Ok(state) = writing_section::read_section_state(root, writing_id, section.no) else {
            continue;
        };
        let Some(content) = state.content else {
            continue;
        };
        let content = export_engine::strip_internal(&content);
        if content.trim().is_empty() {
            continue;
        }
        let quote: String = content
            .split("\n\n")
            .next()
            .unwrap_or_default()
            .trim()
            .chars()
            .take(160)
            .collect();
        candidates.push(WritingKnowledgeSelection {
            title: state.heading,
            content,
            source_quote: quote,
        });
    }
    candidates
}

fn writing_archive_association(
    root: &std::path::Path,
    task: &writing_store::WritingTask,
) -> Result<WritingArchiveAssociation, String> {
    // 预览允许未确认大纲的任务查看归档入口；执行时 status 门禁与正文读取仍会拒绝。
    let confirmed = writing_outline::read_confirmed_outline(root, &task.writing_id).ok();
    let manifest = document_store::read_manifest(root, &task.writing_id)?;
    let version = manifest
        .versions
        .iter()
        .filter(|entry| entry.note.contains("定稿快照"))
        .map(|entry| entry.version)
        .max()
        .unwrap_or(manifest.current_version);
    let exports: Vec<document_store::ExportReceipt> = manifest
        .export_receipts
        .iter()
        .filter(|receipt| receipt.format != "archive")
        .cloned()
        .collect();
    let archive_path = manifest
        .export_receipts
        .iter()
        .rev()
        .find(|receipt| receipt.format == "archive")
        .map(|receipt| receipt.path.clone());
    let title = if task.title.trim().is_empty() {
        confirmed
            .as_ref()
            .map(|outline| outline.outline.title.trim().to_string())
            .unwrap_or_default()
    } else {
        task.title.trim().to_string()
    };
    let knowledge_candidates = confirmed
        .as_ref()
        .map(|outline| writing_archive_candidates(root, &task.writing_id, &outline.outline))
        .unwrap_or_default();
    Ok(WritingArchiveAssociation {
        writing_id: task.writing_id.clone(),
        title,
        status: task.status.clone(),
        version,
        selected_material_ids: task.selected_material_ids.clone(),
        selected_knowledge_ids: task.selected_knowledge_ids.clone(),
        factcheck_counts: writing_archive_factcheck_counts(root, &task.writing_id)?,
        export_receipts: exports,
        already_archived: archive_path.is_some(),
        archive_path,
        knowledge_candidates,
    })
}

pub(crate) fn writing_archive_impl(
    root: &std::path::Path,
    vault: Option<&std::path::Path>,
    policy: &profile_rules::RulePolicy,
    request: WritingArchiveRequest,
    now: f64,
) -> Result<WritingArchiveOutcome, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let task = writing_store::read_writing_task(root, &writing_id)?;
    let association = writing_archive_association(root, &task)?;
    if request.preview {
        let blocked_reason = if association.already_archived {
            Some("该写作任务已有归档回执；归档为终态，不重复写入。".to_string())
        } else if task.status != writing_store::STATUS_FINALIZED {
            Some(format!(
                "只有「{}」的写作任务可以归档；当前状态为「{}」。",
                writing_store::STATUS_FINALIZED,
                task.status
            ))
        } else {
            None
        };
        return Ok(WritingArchiveOutcome {
            preview: true,
            can_archive: blocked_reason.is_none(),
            blocked_reason,
            association,
            vault: None,
            manifest_receipt: None,
            status_after: task.status,
        });
    }
    if task.status == writing_store::STATUS_ARCHIVED {
        return Err("写作任务已归档：归档为终态，不重复写入知识库。".to_string());
    }
    if task.status != writing_store::STATUS_FINALIZED {
        return Err(format!(
            "只有「{}」的写作任务可以归档；当前状态为「{}」。",
            writing_store::STATUS_FINALIZED,
            task.status
        ));
    }
    if !writing_store::is_allowed_transition(
        &task.status,
        writing_store::STATUS_ARCHIVED,
        false,
    ) {
        return Err(format!(
            "601 迁移表不允许 {} → {}。",
            task.status,
            writing_store::STATUS_ARCHIVED
        ));
    }
    let vault = vault.ok_or_else(|| "还没有选择知识库目录；归档前请先在设置里选择知识库。".to_string())?;
    let raw = writing_section::compose_full_text_for(root, &writing_id)?;
    let content = export_engine::strip_internal(&raw);
    if content.trim().is_empty() {
        return Err("文稿正文为空，拒绝归档。".to_string());
    }
    let title = {
        let clean = export_engine::strip_internal(&association.title);
        if clean.trim().is_empty() {
            export_engine::strip_internal(&task.title)
        } else {
            clean
        }
    };
    let hits = task_shell::red_line_scan_with(&format!("{title}\n{content}"), policy);
    if !hits.is_empty() {
        let total: u64 = hits.iter().map(|hit| hit.count).sum();
        return Err(format!(
            "归档前敏感词扫描命中 {total} 处，已拒绝归档（不回显命中原文）。"
        ));
    }
    let meta = vault_archive::WritingArchiveMeta {
        version: association.version,
        selected_material_ids: association.selected_material_ids.clone(),
        selected_knowledge_ids: association.selected_knowledge_ids.clone(),
        factcheck_counts: association
            .factcheck_counts
            .iter()
            .map(|count| (count.conclusion.clone(), count.count))
            .collect(),
        export_receipts: association.export_receipts.len(),
    };
    let vault_receipt =
        vault_archive::archive_writing_final(vault, &writing_id, &title, &content, &meta, now)?;
    let (_manifest, manifest_receipt) = document_store::record_export_receipt(
        root,
        &writing_id,
        "archive",
        &vault_receipt.target_path,
        now,
    )
    .map_err(|error| {
        format!(
            "归档文件已写入 {}，但 manifest 归档回执写入失败：{error}",
            vault_receipt.target_path
        )
    })?;
    let task_after = writing_store::transition_writing_status(
        root,
        &writing_id,
        writing_store::STATUS_ARCHIVED,
        false,
        Some("用户归档"),
        now,
    )?;
    Ok(WritingArchiveOutcome {
        preview: false,
        can_archive: false,
        blocked_reason: None,
        association,
        vault: Some(vault_receipt),
        manifest_receipt: Some(manifest_receipt),
        status_after: task_after.status,
    })
}

fn knowledge_feedback_file_name(title: &str, now: f64, index: usize) -> String {
    let mut cleaned: String = title
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || ch == ' ' || ch == '-' || ch == '_' || ch == '.' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", ".");
    }
    cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() {
        cleaned = "未命名".to_string();
    }
    let cleaned: String = cleaned.chars().take(80).collect();
    let date: String = task_shell::utc_iso8601(now).chars().take(10).collect();
    format!("文稿回流-{cleaned}-{date}-{index}.md")
}

pub(crate) fn writing_knowledge_feedback_impl(
    root: &std::path::Path,
    vault: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    request: WritingKnowledgeFeedbackRequest,
    now: f64,
    utc_offset_minutes: i32,
) -> Result<WritingKnowledgeFeedbackOutcome, String> {
    let (writing_id, _) = gate_user_text(&request.writing_id, policy, "写作任务编号")?;
    let task = writing_store::read_writing_task(root, &writing_id)?;
    if !matches!(
        task.status.as_str(),
        writing_store::STATUS_FINALIZED | writing_store::STATUS_ARCHIVED
    ) {
        return Err(format!(
            "只有「{}」或「{}」的文稿可以回流知识；当前状态为「{}」。",
            writing_store::STATUS_FINALIZED,
            writing_store::STATUS_ARCHIVED,
            task.status
        ));
    }
    if request.selections.is_empty() {
        return Err("没有勾选的可复用内容；未提交任何治理通道。".to_string());
    }
    let mut files = Vec::new();
    for (index, selection) in request.selections.iter().enumerate() {
        if selection.title.trim().is_empty() {
            return Err(format!("第 {} 条知识回流缺少标题。", index + 1));
        }
        let (title, _) = gate_user_text(&selection.title, policy, "知识回流标题")?;
        let (content, _) = gate_user_text(&selection.content, policy, "知识回流内容")?;
        if content.trim().is_empty() {
            return Err(format!("第 {} 条知识回流内容为空。", index + 1));
        }
        let source_quote = if selection.source_quote.trim().is_empty() {
            String::new()
        } else {
            gate_user_text(&selection.source_quote, policy, "知识回流来源原文")?.0
        };
        let note = format!(
            "---\nschema: \"omnidesk.writing-knowledge-feedback.v1\"\ntitle: {}\nsource_writing_id: {}\nsource_quote: {}\n---\n\n{content}\n",
            worklog_records::yaml_scalar(title.trim()),
            worklog_records::yaml_scalar(&writing_id),
            worklog_records::yaml_scalar(source_quote.trim()),
        );
        files.push(knowledge_ingest::RawFileInput {
            name: knowledge_feedback_file_name(title.trim(), now, index + 1),
            bytes: note.into_bytes(),
        });
    }
    knowledge_ingest::init_vault(vault)?;
    let report = knowledge_ingest::admit_raw_files_with_policy(
        vault,
        &files,
        policy,
        utc_offset_minutes,
    );
    if report.admitted.is_empty() {
        let detail = report
            .errors
            .iter()
            .chain(report.rejected.iter().map(|item| &item.reason))
            .cloned()
            .collect::<Vec<_>>()
            .join("；");
        return Err(format!(
            "知识回流未进入治理队列：{}",
            if detail.is_empty() {
                "raw 准入没有接收任何文件".to_string()
            } else {
                detail
            }
        ));
    }
    Ok(WritingKnowledgeFeedbackOutcome {
        writing_id,
        ok: report.ok,
        selected_count: request.selections.len(),
        admitted: report.admitted,
        rejected: report.rejected,
        index_updated: report.index_updated,
        index_path: report.index_path,
        errors: report.errors,
        note: "已入 raw 收件待审队列；不自动生成知识条目，仍须既有审核裁决。".to_string(),
    })
}

/// OD-WT-614：用户触发归档；preview=true 只读归档清单，AI 无调用通道。
#[tauri::command(async)]
pub(crate) fn writing_archive(
    state: State<'_, SharedHost>,
    request: WritingArchiveRequest,
) -> Result<WritingArchiveOutcome, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let vault = if request.preview {
        None
    } else {
        let paths = {
            let host = state.lock().unwrap();
            host.paths.clone()
        };
        Some(configured_vault_root(&paths)?)
    };
    writing_archive_impl(
        &root,
        vault.as_deref(),
        &policy,
        request,
        task_shell::now_secs(),
    )
}

/// OD-WT-614：用户勾选的可复用内容进入既有 raw 收件治理队列；不自动定稿。
#[tauri::command(async)]
pub(crate) fn writing_knowledge_feedback(
    state: State<'_, SharedHost>,
    request: WritingKnowledgeFeedbackRequest,
) -> Result<WritingKnowledgeFeedbackOutcome, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let vault = configured_vault_root(&paths)?;
    let offset = worklog_offset_minutes(&state);
    writing_knowledge_feedback_impl(
        &root,
        &vault,
        &policy,
        request,
        task_shell::now_secs(),
        offset,
    )
}

/// 删除写作任务（OD-WT-601 生命周期收尾）：移到 work/.trash/写作/，不改写字节。
/// 仅删除用户显式确认的条目；已归档任务同样可删（回收目录保留全部内容）。
#[tauri::command(async)]
pub(crate) fn writing_delete(
    state: State<'_, SharedHost>,
    writing_id: String,
) -> Result<serde_json::Value, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let (masked_id, _) = gate_user_text(&writing_id, &policy, "写作任务编号")?;
    let trashed = writing_store::delete_writing_task(&root, &masked_id, task_shell::now_secs())?;
    Ok(serde_json::json!({
        "ok": true,
        "writing_id": masked_id,
        "trashed_to": trashed,
    }))
}
