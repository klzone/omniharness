//! 写作素材与个人写作风格卡命令（OD-KM-506 / OD-KM-509 / OD-WT-708 / OD-WT-709）。

use tauri::State;

use crate::{
    knowledge_vault,
    material_store,
    profile_rules,
    project_store,
    style_card,
    task_shell,
    task_store,
    worklog_records,
};
use crate::host_runtime::{
    SharedHost,
    gate_user_text,
    work_root,
};
use crate::commands::tasks::{
    current_rule_policy,
};
use crate::commands::knowledge::configured_vault_root;

//
// 薄封装 material_store.rs（501）。所有用户文本（标题/正文/来源引用/标签/
// 编辑理由/审核理由）落盘前过统一闸门；查询条件不落盘，只做白名单与形状校验。
// AI 只能经既有分析链路暂存素材候选，正式素材与审核状态没有 AI 写通道。
// ---------------------------------------------------------------------------

/// 来源追溯中的单个实体：记录 / 任务 / 项目 / 知识条目。
#[derive(Debug, Clone, serde::Serialize)]
pub struct MaterialTraceEntity {
    pub id: String,
    /// 文件是否读到；false 时 note 说明原因，不静默丢掉。
    pub found: bool,
    pub title: Option<String>,
    /// work/ 内相对路径或知识库内相对路径；读不到时为可推断的位置。
    pub location: Option<String>,
    pub note: Option<String>,
}

/// 素材来源追溯：来源实体 + 素材保存的原始引用。
#[derive(Debug, Clone, serde::Serialize)]
pub struct MaterialSourceTrace {
    pub source_type: String,
    pub source_id: String,
    /// 素材保存的原始引用原文。
    pub quote: String,
    /// 引用是否能按原文在来源实体里定位。
    pub quote_found: bool,
    /// 素材自带的 source_location 优先，否则用来源实体位置。
    pub location: Option<String>,
    pub entity: MaterialTraceEntity,
    /// 引用前后的原文片段（有界），供界面展示来源上下文。
    pub excerpt: Option<String>,
}

/// material_get 回执：素材本身 + 来源与关联实体定位。
#[derive(Debug, Clone, serde::Serialize)]
pub struct MaterialDetail {
    pub material: material_store::WritingMaterial,
    pub source: MaterialSourceTrace,
    pub related_tasks: Vec<MaterialTraceEntity>,
    pub related_project: Option<MaterialTraceEntity>,
    pub related_knowledge: Vec<MaterialTraceEntity>,
}

fn gate_material_text(
    value: &str,
    policy: &profile_rules::RulePolicy,
    target: &str,
) -> Result<String, String> {
    Ok(gate_user_text(value, policy, target)?.0)
}

fn gate_material_tags(
    tags: &[String],
    policy: &profile_rules::RulePolicy,
) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(tags.len());
    for tag in tags {
        out.push(gate_material_text(tag, policy, "素材标签")?);
    }
    Ok(out)
}

pub(crate) fn material_create_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut draft: material_store::MaterialDraft,
    now: f64,
) -> Result<material_store::WritingMaterial, String> {
    draft.title = gate_material_text(&draft.title, policy, "素材标题")?;
    draft.content = gate_material_text(&draft.content, policy, "素材正文")?;
    if draft.source_type.trim().is_empty() {
        // 用户主动收藏不指定来源时按 user 收藏落盘；source_quote 仍必填（501 R1）。
        draft.source_type = material_store::SOURCE_USER.to_string();
    }
    draft.source_quote = gate_material_text(&draft.source_quote, policy, "素材来源引用")?;
    if let Some(location) = draft.source_location.clone() {
        draft.source_location = Some(gate_material_text(&location, policy, "素材来源定位")?);
    }
    draft.tags = gate_material_tags(&draft.tags, policy)?;
    // user 来源的 source_quote 仍必填（501 裁决 R1）；界面可把正文作为引用传入。
    material_store::create_material(root, &draft, now)
}

fn normalize_material_review_action(action: &str) -> Result<String, String> {
    let action = action.trim();
    let mapped = match action {
        "confirm" | material_store::ACTION_CONFIRM => material_store::ACTION_CONFIRM,
        "return" | material_store::ACTION_RETURN => material_store::ACTION_RETURN,
        "reject" | material_store::ACTION_REJECT => material_store::ACTION_REJECT,
        "defer" | material_store::ACTION_DEFER => material_store::ACTION_DEFER,
        "archive" | material_store::ACTION_ARCHIVE => material_store::ACTION_ARCHIVE,
        other => return Err(format!("审核动作不认识：{other}")),
    };
    Ok(mapped.to_string())
}

pub(crate) fn material_review_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    id: &str,
    action: &str,
    reason: Option<String>,
    now: f64,
) -> Result<material_store::WritingMaterial, String> {
    let action = normalize_material_review_action(action)?;
    let reason = match reason {
        Some(value) if !value.trim().is_empty() => {
            Some(gate_material_text(&value, policy, "素材审核理由")?)
        }
        _ => None,
    };
    // 退回/拒绝的理由必填由 501 流转函数统一强制。
    material_store::review_material(root, id, &action, reason.as_deref(), now)
}

fn relative_work_path(root: &std::path::Path, path: &std::path::Path) -> String {
    path.strip_prefix(root)
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_string_lossy().into_owned())
}

fn truncate_chars(value: &str, limit: usize) -> String {
    let count = value.chars().count();
    if count <= limit {
        return value.to_string();
    }
    let head: String = value.chars().take(limit).collect();
    format!("{head}…")
}

/// 在原文里围绕引用位置截取有界上下文；引用不在原文里时返回 None。
fn excerpt_around(text: &str, quote: &str, radius: usize) -> Option<String> {
    let needle = quote.trim();
    if needle.is_empty() {
        return None;
    }
    let start = text.find(needle)?;
    let match_start = text[..start].chars().count();
    let match_len = needle.chars().count();
    let chars: Vec<char> = text.chars().collect();
    let begin = match_start.saturating_sub(radius);
    let end = (match_start + match_len + radius).min(chars.len());
    let slice: String = chars[begin..end].iter().collect();
    let mut out = String::new();
    if begin > 0 {
        out.push('…');
    }
    out.push_str(&slice);
    if end < chars.len() {
        out.push('…');
    }
    Some(out)
}

fn trace_work_record(root: &std::path::Path, id: &str) -> MaterialTraceEntity {
    let location = worklog_records::record_path(root, id)
        .ok()
        .map(|path| relative_work_path(root, &path));
    match worklog_records::read_record(root, id) {
        Ok(record) => MaterialTraceEntity {
            id: id.to_string(),
            found: true,
            title: Some(record.title),
            location,
            note: None,
        },
        Err(error) => MaterialTraceEntity {
            id: id.to_string(),
            found: false,
            title: None,
            location,
            note: Some(error),
        },
    }
}

fn trace_task(root: &std::path::Path, id: &str) -> MaterialTraceEntity {
    let location = task_store::task_path(root, id)
        .ok()
        .map(|path| relative_work_path(root, &path));
    match task_store::read_task(root, id) {
        Ok(task) => MaterialTraceEntity {
            id: id.to_string(),
            found: true,
            title: Some(task.title),
            location,
            note: None,
        },
        Err(error) => MaterialTraceEntity {
            id: id.to_string(),
            found: false,
            title: None,
            location,
            note: Some(error),
        },
    }
}

fn trace_project(root: &std::path::Path, id: &str) -> MaterialTraceEntity {
    let location = project_store::project_path(root, id)
        .ok()
        .map(|path| relative_work_path(root, &path));
    match project_store::read_project(root, id) {
        Ok(project) => MaterialTraceEntity {
            id: id.to_string(),
            found: true,
            title: Some(project.name),
            location,
            note: None,
        },
        Err(error) => MaterialTraceEntity {
            id: id.to_string(),
            found: false,
            title: None,
            location,
            note: Some(error),
        },
    }
}

/// 知识条目只读定位；vault 未配置时如实返回未找到，不让整条素材详情失败。
fn trace_knowledge(
    vault: Option<&std::path::Path>,
    id: &str,
) -> (MaterialTraceEntity, Option<String>) {
    let Some(vault) = vault else {
        return (
            MaterialTraceEntity {
                id: id.to_string(),
                found: false,
                title: None,
                location: Some(id.to_string()),
                note: Some("知识库未配置或不可读，无法定位知识条目。".to_string()),
            },
            None,
        );
    };
    match knowledge_vault::read_vault_note(vault, id) {
        Ok(note) => (
            MaterialTraceEntity {
                id: id.to_string(),
                found: true,
                title: Some(note.file_name),
                // 以调用方引用的知识编号为准；不依赖 VaultNote 在符号链接根下
                // 可能退化成的绝对路径。
                location: Some(id.to_string()),
                note: None,
            },
            Some(note.content),
        ),
        Err(error) => (
            MaterialTraceEntity {
                id: id.to_string(),
                found: false,
                title: None,
                location: Some(id.to_string()),
                note: Some(error),
            },
            None,
        ),
    }
}

fn material_source_trace(
    root: &std::path::Path,
    vault: Option<&std::path::Path>,
    material: &material_store::WritingMaterial,
) -> MaterialSourceTrace {
    let id = material.source_id.clone();
    let quote = material.source_quote.clone();
    let mut quote_found = false;
    let mut excerpt: Option<String> = None;
    let entity = match material.source_type.as_str() {
        material_store::SOURCE_WORK_RECORD => {
            match worklog_records::read_record(root, &id) {
                Ok(record) => {
                    quote_found = record.body.contains(&quote);
                    excerpt = excerpt_around(&record.body, &quote, 60);
                }
                Err(_) => {}
            }
            trace_work_record(root, &id)
        }
        material_store::SOURCE_TASK => {
            match task_store::read_task(root, &id) {
                Ok(task) => {
                    quote_found = task
                        .source_quote
                        .as_deref()
                        .map(|value| value.contains(&quote) || quote.contains(value))
                        .unwrap_or(false);
                    excerpt = task.source_quote.as_deref().map(|value| truncate_chars(value, 400));
                }
                Err(_) => {}
            }
            trace_task(root, &id)
        }
        material_store::SOURCE_PROJECT => {
            match project_store::read_project(root, &id) {
                Ok(project) => {
                    quote_found = project.goal.contains(&quote);
                    excerpt = excerpt_around(&project.goal, &quote, 60);
                }
                Err(_) => {}
            }
            trace_project(root, &id)
        }
        material_store::SOURCE_KNOWLEDGE => {
            let (entity, content) = trace_knowledge(vault, &id);
            if let Some(content) = content.as_deref() {
                quote_found = content.contains(&quote);
                excerpt = excerpt_around(content, &quote, 60);
            }
            entity
        }
        material_store::SOURCE_USER => {
            quote_found = true;
            MaterialTraceEntity {
                id: if id.trim().is_empty() {
                    material_store::SOURCE_USER.to_string()
                } else {
                    id.clone()
                },
                found: true,
                title: Some("用户收藏".to_string()),
                location: None,
                note: None,
            }
        }
        _ => MaterialTraceEntity {
            id,
            found: false,
            title: None,
            location: None,
            note: Some("未知来源类型。".to_string()),
        },
    };
    MaterialSourceTrace {
        source_type: material.source_type.clone(),
        source_id: material.source_id.clone(),
        quote,
        quote_found,
        location: material
            .source_location
            .clone()
            .or_else(|| entity.location.clone()),
        entity,
        excerpt,
    }
}

pub(crate) fn material_get_impl(
    root: &std::path::Path,
    vault: Option<&std::path::Path>,
    id: &str,
) -> Result<MaterialDetail, String> {
    let material = material_store::read_material(root, id)?;
    let source = material_source_trace(root, vault, &material);
    let related_tasks = material
        .related_task_ids
        .iter()
        .map(|task_id| trace_task(root, task_id))
        .collect();
    let related_project = material
        .related_project_id
        .as_deref()
        .map(|project_id| trace_project(root, project_id));
    let related_knowledge = material
        .related_knowledge_ids
        .iter()
        .map(|knowledge_id| trace_knowledge(vault, knowledge_id).0)
        .collect();
    Ok(MaterialDetail {
        material,
        source,
        related_tasks,
        related_project,
        related_knowledge,
    })
}

#[tauri::command(async)]
pub(crate) fn material_create(
    state: State<'_, SharedHost>,
    draft: material_store::MaterialDraft,
) -> Result<material_store::WritingMaterial, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    material_create_impl(&root, &policy, draft, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn material_list(
    state: State<'_, SharedHost>,
    filter: material_store::MaterialFilter,
) -> Result<material_store::MaterialListing, String> {
    let root = work_root(&state)?;
    material_store::list_materials(&root, &filter)
}

#[tauri::command(async)]
pub(crate) fn material_get(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<MaterialDetail, String> {
    let root = work_root(&state)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let vault = configured_vault_root(&paths).ok();
    material_get_impl(&root, vault.as_deref(), &id)
}

#[tauri::command(async)]
pub(crate) fn material_review(
    state: State<'_, SharedHost>,
    id: String,
    action: String,
    reason: Option<String>,
) -> Result<material_store::WritingMaterial, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    material_review_impl(&root, &policy, &id, &action, reason, task_shell::now_secs())
}


// ---------------------------------------------------------------------------
// 个人写作风格卡（OD-WT-708/709 · GPT Phase 3-1/3-2）
//
// 存储与生命周期在 style_card 模块；命令层只做取根目录、红线扫描与掩码。
// 用户显式确认前卡片停在候选状态，不注入任何提示词。
// ---------------------------------------------------------------------------

/// 风格卡所有文本字段过红线与隐私掩码；命中红线整卡拒绝写入。
fn gate_style_draft(
    draft: &mut style_card::StyleCardDraft,
    policy: &profile_rules::RulePolicy,
) -> Result<(), String> {
    let (document_type, _) = gate_user_text(&draft.document_type, policy, "风格卡文稿类型")?;
    draft.document_type = document_type;
    for (label, dimension) in draft.dimensions.named_mut() {
        let target = format!("风格卡「{label}」概述");
        let (summary, _) = gate_user_text(&dimension.summary, policy, &target)?;
        dimension.summary = summary;
        let target = format!("风格卡「{label}」规则");
        for rule in dimension.rules.iter_mut() {
            let (masked, _) = gate_user_text(rule, policy, &target)?;
            *rule = masked;
        }
    }
    for example in draft.examples.iter_mut() {
        let (quote, _) = gate_user_text(&example.quote, policy, "风格卡正例原文")?;
        example.quote = quote;
        let (note, _) = gate_user_text(&example.source_note, policy, "风格卡正例来源说明")?;
        example.source_note = note;
    }
    for example in draft.anti_examples.iter_mut() {
        let (quote, _) = gate_user_text(&example.quote, policy, "风格卡反例原文")?;
        example.quote = quote;
        let (note, _) = gate_user_text(&example.note, policy, "风格卡反例说明")?;
        example.note = note;
    }
    Ok(())
}

pub(crate) fn style_card_save_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut draft: style_card::StyleCardDraft,
    now: f64,
) -> Result<style_card::StyleCard, String> {
    gate_style_draft(&mut draft, policy)?;
    let store = style_card::StyleStore::resolve(root)?;
    store.save_candidate(draft, now)
}

pub(crate) fn style_card_confirm_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    document_type: &str,
    now: f64,
) -> Result<style_card::StyleCard, String> {
    let (document_type, _) = gate_user_text(document_type, policy, "风格卡文稿类型")?;
    let store = style_card::StyleStore::resolve(root)?;
    store.confirm(&document_type, now)
}

pub(crate) fn style_card_disable_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    document_type: &str,
    now: f64,
) -> Result<style_card::StyleCard, String> {
    let (document_type, _) = gate_user_text(document_type, policy, "风格卡文稿类型")?;
    let store = style_card::StyleStore::resolve(root)?;
    store.disable(&document_type, now)
}

pub(crate) fn style_card_delete_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    document_type: &str,
) -> Result<style_card::StyleCardDeleted, String> {
    let (document_type, _) = gate_user_text(document_type, policy, "风格卡文稿类型")?;
    let store = style_card::StyleStore::resolve(root)?;
    store.delete(&document_type)
}

/// OD-WT-708：列出全部风格卡与状态；损坏文件在 broken/issues 里明示。
#[tauri::command(async)]
pub(crate) fn style_card_list(state: State<'_, SharedHost>) -> Result<style_card::StyleCardList, String> {
    let root = work_root(&state)?;
    let store = style_card::StyleStore::resolve(&root)?;
    store.list()
}

/// OD-WT-708：保存风格卡候选；已有卡被覆盖后也必须重新确认才生效。
#[tauri::command(async)]
pub(crate) fn style_card_save(
    state: State<'_, SharedHost>,
    request: style_card::StyleCardDraft,
) -> Result<style_card::StyleCard, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    style_card_save_impl(&root, &policy, request, task_shell::now_secs())
}

/// OD-WT-709：候选 → 生效。用户显式确认是唯一生效途径。
#[tauri::command(async)]
pub(crate) fn style_card_confirm(
    state: State<'_, SharedHost>,
    document_type: String,
) -> Result<style_card::StyleCard, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    style_card_confirm_impl(&root, &policy, &document_type, task_shell::now_secs())
}

/// OD-WT-709：生效 → 停用；停用卡不再注入提示词。
#[tauri::command(async)]
pub(crate) fn style_card_disable(
    state: State<'_, SharedHost>,
    document_type: String,
) -> Result<style_card::StyleCard, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    style_card_disable_impl(&root, &policy, &document_type, task_shell::now_secs())
}

/// OD-WT-708：删除风格卡文件；没有卡时明确报错。
#[tauri::command(async)]
pub(crate) fn style_card_delete(
    state: State<'_, SharedHost>,
    document_type: String,
) -> Result<style_card::StyleCardDeleted, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    style_card_delete_impl(&root, &policy, &document_type)
}

