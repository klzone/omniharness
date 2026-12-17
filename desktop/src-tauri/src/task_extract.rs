//! 工作记录到任务与素材候选的宿主校验与提示词组装（OD-WR-304 / OD-KM-504）。
//!
//! 分工：
//!   * Python 只组装提示词（engine/omnidesk_engine/task_extract.py），不落盘；
//!   * 模型输出先由这里校验，任务候选交给 task_store 暂存，素材候选落
//!     `素材篮/.candidates/`；两者搭同一次分析调用，不新增外发通道；
//!   * 校验失败时把记录的 ai_analysis_status 置为 failed，正文逐字节不动；
//!   * 已解析过的记录拒绝重复解析。
//!
//! 证据等级：源码事实 + 模块内 cargo test。

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::material_store;
use crate::task_store;
use crate::worklog_records::{
    self, assert_record_id, assert_work_root, is_safe_id, new_file_id, write_new_atomically,
    RecordPatch, WorkRecord, AI_ANALYZED, AI_FAILED,
};

pub const EXTRACT_SCHEMA: &str = "omnidesk.task-candidates.v1";
pub const MAX_RESULT_BYTES: usize = 1024 * 1024;
pub const MAX_CANDIDATES: usize = 20;
pub const MATERIAL_CANDIDATE_SCHEMA: &str = "omnidesk.material-candidates.v1";
/// 素材候选暂存目录：work/素材篮/.candidates/。
/// 素材篮整体已由 work_cleanup 排除；正式素材只读取顶层 .md，不会误读本目录。
pub const MATERIAL_CANDIDATES_DIR: &str = ".candidates";
pub const MATERIAL_CANDIDATE_PENDING: &str = "pending";
pub const MAX_MATERIAL_CANDIDATES: usize = 20;
const MAX_CONTEXT_TASKS: usize = 30;
const MAX_CONTEXT_MATERIALS: usize = 50;
const MAX_TITLE_CHARS: usize = 200;
const MAX_QUOTE_CHARS: usize = 500;
const MAX_CATEGORY_CHARS: usize = 32;
const MAX_NOTE_CHARS: usize = 500;
const MAX_UNCERTAINTY_CHARS: usize = 200;
const MAX_IMPORTANCE_REASON_CHARS: usize = 100;
const MAX_MATERIAL_CONTENT_CHARS: usize = 20_000;
const MAX_MATERIAL_QUOTE_CHARS: usize = 500;
const MAX_MATERIAL_HINTS: usize = 8;
const MAX_MATERIAL_HINT_CHARS: usize = 24;
const MAX_MATERIAL_MATCH_REASON_CHARS: usize = 200;

/// 解析准备结果：提示词与送模型前的原文（已过红线与掩码）。
#[derive(Debug, Clone, Serialize)]
pub struct AnalyzePrompt {
    pub record_id: String,
    pub prompt: String,
    pub user_input_text: String,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}

/// 解析落地结果：暂存了哪些候选、去重跳过了哪些键。
#[derive(Debug, Clone, Serialize)]
pub struct AnalyzeApplied {
    pub staged: Vec<task_store::TaskCandidate>,
    pub skipped_duplicates: Vec<String>,
    pub material_staged: Vec<MaterialCandidate>,
    pub material_skipped_duplicates: Vec<String>,
    pub material_duplicates: Vec<MaterialDuplicateLink>,
    pub record: WorkRecord,
}

/// 校验后的素材候选入参（尚未落盘）。
#[derive(Debug, Clone, PartialEq)]
pub struct MaterialCandidateInput {
    pub material_type: String,
    pub content: String,
    pub source_quote: String,
    pub event_date: Option<String>,
    pub match_material_id: Option<String>,
    pub match_reason: Option<String>,
    pub knowledge_hints: Vec<String>,
    pub confidence: Option<f64>,
}

/// 暂存的素材候选。确认后才会由后续素材流生成正式 WritingMaterial。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MaterialCandidate {
    pub schema: String,
    pub id: String,
    pub record_id: String,
    pub material_type: String,
    pub content: String,
    pub source_quote: String,
    pub source_location: Option<String>,
    pub event_date: Option<String>,
    pub match_material_id: Option<String>,
    pub match_reason: Option<String>,
    pub knowledge_hints: Vec<String>,
    pub confidence: Option<f64>,
    pub fingerprint: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MaterialStageReport {
    pub staged: Vec<MaterialCandidate>,
    /// 因同记录同引用指纹已存在而跳过的指纹。
    pub skipped_duplicates: Vec<String>,
    /// 跳过的候选当前对应的既有素材或候选。
    pub duplicates: Vec<MaterialDuplicateLink>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MaterialDuplicateLink {
    pub source_quote: String,
    pub fingerprint: String,
    pub existing_id: String,
    /// material = 正式素材；candidate = 尚未处理的候选。
    pub existing_kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MaterialCandidateListing {
    pub items: Vec<MaterialCandidate>,
    pub broken: usize,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawPayload {
    candidates: Vec<RawCandidate>,
    #[serde(default)]
    material_candidates: Vec<RawMaterialCandidate>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawCandidate {
    title: String,
    source_quote: String,
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    due_date: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    confidence: Option<f64>,
    #[serde(default)]
    uncertainty: Option<String>,
    #[serde(default)]
    match_task_id: Option<String>,
    #[serde(default)]
    match_confidence: Option<f64>,
    #[serde(default)]
    match_reason: Option<String>,
    #[serde(default)]
    suggested_state: Option<String>,
    #[serde(default)]
    importance: Option<String>,
    // 模型偶发把字段名写成 importance_reason_note（2026-12 实测）。
    // 兼容处理在 parse_payload 解析前统一归一化，避免 serde alias 在两个
    // 字段同时出现时误报 duplicate field。
    #[serde(default)]
    importance_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawMaterialCandidate {
    material_type: String,
    content: String,
    source_quote: String,
    #[serde(default)]
    event_date: Option<String>,
    #[serde(default)]
    match_material_id: Option<String>,
    #[serde(default)]
    match_reason: Option<String>,
    #[serde(default)]
    knowledge_hints: Vec<String>,
    #[serde(default)]
    confidence: Option<f64>,
}

fn trim_opt(value: Option<String>) -> Option<String> {
    value.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

/// 已解析的记录不再重复发起解析；失败或未解析可以重试。
pub fn assert_analysis_allowed(record: &WorkRecord) -> Result<(), String> {
    if record.ai_analysis_status == AI_ANALYZED {
        return Err("这条记录已经解析过，不重复发起解析。".to_string());
    }
    Ok(())
}

/// 调用 Python 组装任务提取提示词。入参文本必须已经过红线与掩码。
pub fn build_prompt(
    python: &str,
    engine_dir: &Path,
    record: &WorkRecord,
    tasks: &[task_store::Task],
    title: &str,
    body: &str,
) -> Result<String, String> {
    build_prompt_with_materials(python, engine_dir, record, tasks, &[], &[], title, body)
}

/// 与 `build_prompt` 相同，额外把既有素材 id+title 注入提示词（OD-KM-506）。
///
/// 只传编号、标题与类型，不传正文；模型据此判断候选是否与既有素材重复，
/// 最终仍由宿主按素材篮里的真实编号校验 match_material_id。
pub fn build_prompt_with_materials(
    python: &str,
    engine_dir: &Path,
    record: &WorkRecord,
    tasks: &[task_store::Task],
    materials: &[material_store::WritingMaterial],
    history: &[crate::worklog_search::HistoryHit],
    title: &str,
    body: &str,
) -> Result<String, String> {
    let task_rows: Vec<serde_json::Value> = tasks
        .iter()
        .take(MAX_CONTEXT_TASKS)
        .map(|task| {
            serde_json::json!({
                "id": task.id,
                "title": task.title,
                "state": task.state,
            })
        })
        .collect();
    let material_rows: Vec<serde_json::Value> = materials
        .iter()
        .take(MAX_CONTEXT_MATERIALS)
        .map(|material| {
            serde_json::json!({
                "id": material.material_id,
                "title": material.title,
                "material_type": material.material_type,
            })
        })
        .collect();
    let payload = serde_json::json!({
        "schema": EXTRACT_SCHEMA,
        "record": {
            "id": record.id,
            "title": title,
            "record_date": record.record_date,
            "category": record.category,
            "tags": record.tags,
            "body": body,
        },
        "tasks": task_rows,
        "materials": material_rows,
        "history": history,
    });
    let mut child = Command::new(python)
        .arg("-m")
        .arg("omnidesk_engine.task_extract")
        .current_dir(engine_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动任务提取提示词组装失败（{}）：{}", python, e))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.to_string().as_bytes())
            .map_err(|e| format!("写入任务提取提示词请求失败：{e}"))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("等待任务提取提示词组装失败：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: String = stderr
            .lines()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" | ");
        return Err(format!("任务提取提示词组装失败：{tail}"));
    }
    let value: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("任务提取提示词组装返回的不是 JSON：{e}"))?;
    let prompt = value
        .get("prompt")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "任务提取提示词组装结果缺少 prompt".to_string())?;
    Ok(prompt.to_string())
}

fn validate_candidate(
    raw: RawCandidate,
    record: &WorkRecord,
    tasks: &[task_store::Task],
    ordinal: usize,
) -> Result<task_store::CandidateInput, String> {
    let title = raw.title.trim().to_string();
    if title.is_empty() {
        return Err(format!("第 {ordinal} 条候选缺少标题。"));
    }
    if title.chars().count() > MAX_TITLE_CHARS || title.contains('\n') {
        return Err(format!("第 {ordinal} 条候选的标题过长或含换行。"));
    }
    let quote = raw.source_quote.trim().to_string();
    if quote.is_empty() {
        return Err(format!("第 {ordinal} 条候选缺少来源片段。"));
    }
    if quote.chars().count() > MAX_QUOTE_CHARS {
        return Err(format!("第 {ordinal} 条候选的来源片段过长。"));
    }
    if !quote_matches_record(&record.body, &quote) {
        return Err(format!(
            "第 {ordinal} 条候选的来源片段不是记录正文的连续原文，已拒绝。"
        ));
    }
    let category = trim_opt(raw.category);
    if let Some(value) = category.as_deref() {
        if value.chars().count() > MAX_CATEGORY_CHARS || value.contains('\n') {
            return Err(format!("第 {ordinal} 条候选的分类不合法。"));
        }
    }
    let due_date = trim_opt(raw.due_date);
    if let Some(date) = due_date.as_deref() {
        if !worklog_records::is_date_shape(date) {
            return Err(format!(
                "第 {ordinal} 条候选的截止日期形状不正确（应为 YYYY-MM-DD）。"
            ));
        }
        // D-065：模糊时间不得落精确日期。正文里没有这个字面日期就拒绝。
        if !record.body.contains(date) {
            return Err(format!(
                "第 {ordinal} 条候选的截止日期不在正文里，模糊时间不得落精确日期。"
            ));
        }
    }
    let note = trim_opt(raw.note);
    if let Some(value) = note.as_deref() {
        if value.chars().count() > MAX_NOTE_CHARS {
            return Err(format!("第 {ordinal} 条候选的备注过长。"));
        }
    }
    let uncertainty = trim_opt(raw.uncertainty);
    if let Some(value) = uncertainty.as_deref() {
        if value.chars().count() > MAX_UNCERTAINTY_CHARS {
            return Err(format!("第 {ordinal} 条候选的不确定说明过长。"));
        }
    }
    if let Some(confidence) = raw.confidence {
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err(format!("第 {ordinal} 条候选的置信度必须落在 0 到 1 之间。"));
        }
    }
    let match_task_id = trim_opt(raw.match_task_id);
    if let Some(task_id) = match_task_id.as_deref() {
        let matched = tasks.iter().find(|task| task.id == task_id).ok_or_else(|| {
            format!("第 {ordinal} 条候选建议的关联任务不存在或已完成。")
        })?;
        if !task_store::is_unfinished_state(&matched.state) {
            return Err(format!("第 {ordinal} 条候选建议的关联任务已完成。"));
        }
    }
    if raw.match_confidence.is_some() && match_task_id.is_none() {
        return Err(format!("第 {ordinal} 条候选给了关联置信度，却没有关联任务编号。"));
    }
    if let Some(value) = raw.match_confidence {
        if !value.is_finite() || !(0.0..=1.0).contains(&value) {
            return Err(format!("第 {ordinal} 条候选的关联置信度必须落在 0 到 1 之间。"));
        }
    }
    let match_reason = trim_opt(raw.match_reason);
    if let Some(reason) = match_reason.as_deref() {
        if reason.chars().count() > 200 {
            return Err(format!("第 {ordinal} 条候选的关联理由过长。"));
        }
    }
    let suggested_state = trim_opt(raw.suggested_state);
    if let Some(state) = suggested_state.as_deref() {
        if !task_store::is_task_state(state) {
            return Err(format!("第 {ordinal} 条候选建议的状态不认识。"));
        }
        let task_id = match_task_id.as_deref().ok_or_else(|| {
            format!("第 {ordinal} 条候选建议了状态，却没有关联任务编号。")
        })?;
        let matched = tasks.iter().find(|task| task.id == task_id).ok_or_else(|| {
            format!("第 {ordinal} 条候选建议的关联任务不存在或已完成。")
        })?;
        if !task_store::is_allowed_transition(&matched.state, state) {
            return Err(format!(
                "第 {ordinal} 条候选建议的状态迁移不合法：{} → {}。",
                matched.state, state
            ));
        }
    }
    let importance = trim_opt(raw.importance);
    let importance_reason = trim_opt(raw.importance_reason);
    match importance.as_deref() {
        Some(level) => {
            if !matches!(level, "高" | "中" | "低") {
                return Err(format!(
                    "第 {ordinal} 条候选的重要性只能是 高 / 中 / 低 或 null。"
                ));
            }
            let reason = importance_reason.as_deref().ok_or_else(|| {
                format!("第 {ordinal} 条候选给了重要性，却没有一句话依据。")
            })?;
            if reason.chars().count() > MAX_IMPORTANCE_REASON_CHARS || reason.contains('\n') {
                return Err(format!(
                    "第 {ordinal} 条候选的重要性依据过长或含换行（最多 {MAX_IMPORTANCE_REASON_CHARS} 字）。"
                ));
            }
        }
        None => {
            if importance_reason.is_some() {
                return Err(format!(
                    "第 {ordinal} 条候选没有重要性判断，却给了依据。"
                ));
            }
        }
    }
    // OD-HAR-201：把宿主已经执行的确定性检查固化成验收结论。
    // 硬校验不过的候选不会走到这里（已在上面 return Err）；
    // 这里记录「过了哪些检查」与需要人工留意的软信号。
    let confidence = raw.confidence;
    let checks = vec![
        task_store::VerdictCheck {
            id: "quote_in_source".to_string(),
            pass: true,
        },
        task_store::VerdictCheck {
            id: "date_shape".to_string(),
            pass: true,
        },
        task_store::VerdictCheck {
            id: "due_date_grounded".to_string(),
            pass: true,
        },
        task_store::VerdictCheck {
            id: "confidence_band".to_string(),
            pass: confidence.map_or(true, |value| value >= 0.6),
        },
        task_store::VerdictCheck {
            id: "inference_declared".to_string(),
            pass: confidence.map_or(true, |value| value >= 0.7) || uncertainty.is_some(),
        },
        task_store::VerdictCheck {
            id: "match_consistent".to_string(),
            pass: raw.match_confidence.is_none() || match_task_id.is_some(),
        },
    ];
    let verdict = task_store::CandidateVerdict::new("task-candidate.v1", checks);
    Ok(task_store::CandidateInput {
        title,
        source_quote: quote,
        category,
        due_date,
        note,
        confidence: raw.confidence,
        uncertainty,
        match_task_id,
        match_confidence: raw.match_confidence,
        match_reason,
        suggested_state,
        importance,
        importance_reason,
        verdict: Some(verdict),
    })
}

fn validate_material_candidate(
    raw: RawMaterialCandidate,
    record: &WorkRecord,
    materials: &[material_store::WritingMaterial],
    ordinal: usize,
) -> Result<MaterialCandidateInput, String> {
    let material_type = raw.material_type.trim().to_string();
    if !material_store::MATERIAL_TYPES.contains(&material_type.as_str()) {
        return Err(format!(
            "第 {ordinal} 条素材候选的类型不在十类白名单内。"
        ));
    }
    let content = raw.content.trim().to_string();
    if content.is_empty() {
        return Err(format!("第 {ordinal} 条素材候选缺少正文。"));
    }
    if content.chars().count() > MAX_MATERIAL_CONTENT_CHARS {
        return Err(format!("第 {ordinal} 条素材候选正文过长。"));
    }
    let quote = raw.source_quote.trim().to_string();
    if quote.is_empty() {
        return Err(format!("第 {ordinal} 条素材候选缺少来源片段。"));
    }
    if quote.chars().count() > MAX_MATERIAL_QUOTE_CHARS {
        return Err(format!("第 {ordinal} 条素材候选的来源片段过长。"));
    }
    if !quote_matches_record(&record.body, &quote) {
        return Err(format!(
            "第 {ordinal} 条素材候选的来源片段不是记录正文的连续原文，已拒绝。"
        ));
    }
    // 防复制冒充提炼：折叠空白或去掉全部空白后仍与原文相同即拒绝。
    if content_repeats_quote(&content, &quote) {
        return Err(format!(
            "第 {ordinal} 条素材候选的 content 与 source_quote 相同，未形成提炼。"
        ));
    }
    let event_date = trim_opt(raw.event_date);
    if let Some(date) = event_date.as_deref() {
        if !worklog_records::is_date_shape(date) {
            return Err(format!(
                "第 {ordinal} 条素材候选的事件日期形状不正确（应为 YYYY-MM-DD）。"
            ));
        }
        // 「今天上午做了 X」「12月7日去了 Y」这类记录：模型会解析出正确的
        // ISO 日期，但正文可能是相对指代或中文日期。真实性判断交给
        // event_date_grounded 统一处理（ISO 字面量 / 中文日期 / 记录当天）。
        if !event_date_grounded(date, &record.body, &record.record_date) {
            return Err(format!(
                "第 {ordinal} 条素材候选的事件日期不在正文里，不得凭空生成日期。"
            ));
        }
    }
    let match_material_id = trim_opt(raw.match_material_id);
    let match_reason = trim_opt(raw.match_reason);
    if let Some(material_id) = match_material_id.as_deref() {
        if !materials.iter().any(|material| material.material_id == material_id) {
            return Err(format!(
                "第 {ordinal} 条素材候选建议关联的素材不存在。"
            ));
        }
        let reason = match_reason.as_deref().ok_or_else(|| {
            format!("第 {ordinal} 条素材候选给了关联素材编号，却没有关联理由。")
        })?;
        if reason.chars().count() > MAX_MATERIAL_MATCH_REASON_CHARS || reason.contains('\n') {
            return Err(format!(
                "第 {ordinal} 条素材候选的关联理由过长或含换行（最多 {MAX_MATERIAL_MATCH_REASON_CHARS} 字）。"
            ));
        }
    } else if match_reason.is_some() {
        return Err(format!(
            "第 {ordinal} 条素材候选没有关联素材编号，却给了关联理由。"
        ));
    }
    let mut hints: Vec<String> = Vec::new();
    for hint in raw.knowledge_hints {
        let trimmed = hint.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_MATERIAL_HINT_CHARS
            || trimmed.chars().any(char::is_control)
        {
            return Err(format!(
                "第 {ordinal} 条素材候选的主题关键词过长或含控制字符（最多 {MAX_MATERIAL_HINT_CHARS} 字）。"
            ));
        }
        if !hints.iter().any(|existing| existing == &trimmed) {
            hints.push(trimmed);
        }
    }
    if hints.len() > MAX_MATERIAL_HINTS {
        return Err(format!(
            "第 {ordinal} 条素材候选的主题关键词过多（最多 {MAX_MATERIAL_HINTS} 个）。"
        ));
    }
    if let Some(confidence) = raw.confidence {
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err(format!(
                "第 {ordinal} 条素材候选的置信度必须落在 0 到 1 之间。"
            ));
        }
    }
    Ok(MaterialCandidateInput {
        material_type,
        content,
        source_quote: quote,
        event_date,
        match_material_id,
        match_reason,
        knowledge_hints: hints,
        confidence: raw.confidence,
    })
}

fn normalize_candidate_field_aliases(value: &mut serde_json::Value) {
    let Some(candidates) = value.get_mut("candidates").and_then(|v| v.as_array_mut()) else {
        return;
    };
    for candidate in candidates {
        let Some(object) = candidate.as_object_mut() else {
            continue;
        };
        let Some(alias) = object.remove("importance_reason_note") else {
            continue;
        };
        let canonical_is_empty = match object.get("importance_reason") {
            None | Some(serde_json::Value::Null) => true,
            Some(serde_json::Value::String(text)) => text.trim().is_empty(),
            Some(_) => false,
        };
        if canonical_is_empty {
            object.insert("importance_reason".to_string(), alias);
        }
    }
}

fn parse_payload(result_text: &str) -> Result<RawPayload, String> {
    let text = result_text.trim();
    if text.is_empty() {
        return Err("任务提取结果为空。".to_string());
    }
    if text.len() > MAX_RESULT_BYTES {
        return Err(format!(
            "任务提取结果 {} 字节，超过 {} 字节上限。",
            text.len(),
            MAX_RESULT_BYTES
        ));
    }
    let mut value = crate::knowledge_ingest::parse_result_text(text)
        .map_err(|e| format!("任务提取结果不是合法 JSON：{e}"))?;
    normalize_candidate_field_aliases(&mut value);
    let payload: RawPayload = serde_json::from_value(value)
        .map_err(|e| format!("任务提取结果不符合约定结构：{e}"))?;
    Ok(payload)
}

fn content_repeats_quote(content: &str, quote: &str) -> bool {
    let normalized_content = material_store::normalize_quote(content);
    let normalized_quote = material_store::normalize_quote(quote);
    if normalized_content == normalized_quote {
        return true;
    }
    let compact = |value: &str| -> String {
        value.chars().filter(|ch| !ch.is_whitespace()).collect()
    };
    compact(&normalized_content) == compact(&normalized_quote)
}

/// 事件日期真实性判断：正文是否「写出了」这个日期。
/// 接受三种形态：ISO 字面量（2026-12-09）、中文日期（12月9日 / 12月09日，
/// 年份按记录日期归属）、以及等于记录日期（「今天/上午」类指代词的标准解析）。
fn event_date_grounded(date: &str, body: &str, record_date: &str) -> bool {
    if body.contains(date) || date == record_date {
        return true;
    }
    if date.len() != 10 || date.as_bytes()[4] != b'-' || date.as_bytes()[7] != b'-' {
        return false;
    }
    let month: u32 = match date[5..7].parse() {
        Ok(m) => m,
        Err(_) => return false,
    };
    let day: u32 = match date[8..10].parse() {
        Ok(d) => d,
        Err(_) => return false,
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return false;
    }
    body.contains(&format!("{month}月{day:02}日")) || body.contains(&format!("{month}月{day}日"))
}

fn validate_task_candidates(
    payload: RawPayload,
    record: &WorkRecord,
    tasks: &[task_store::Task],
) -> Result<Vec<task_store::CandidateInput>, String> {
    if payload.candidates.len() > MAX_CANDIDATES {
        return Err(format!(
            "候选过多：{} 条，超过 {} 条上限。",
            payload.candidates.len(),
            MAX_CANDIDATES
        ));
    }
    let mut out = Vec::new();
    for (index, raw) in payload.candidates.into_iter().enumerate() {
        out.push(validate_candidate(raw, record, tasks, index + 1)?);
    }
    Ok(out)
}

fn validate_material_candidates(
    payload: RawPayload,
    record: &WorkRecord,
    materials: &[material_store::WritingMaterial],
) -> Result<Vec<MaterialCandidateInput>, String> {
    if payload.material_candidates.len() > MAX_MATERIAL_CANDIDATES {
        return Err(format!(
            "素材候选过多：{} 条，超过 {} 条上限。",
            payload.material_candidates.len(),
            MAX_MATERIAL_CANDIDATES
        ));
    }
    let mut out = Vec::new();
    for (index, raw) in payload.material_candidates.into_iter().enumerate() {
        out.push(validate_material_candidate(raw, record, materials, index + 1)?);
    }
    Ok(out)
}

/// 校验模型输出：结构、枚举、原文片段与日期都必须对得上记录正文。
pub fn validate_task_payload(
    result_text: &str,
    record: &WorkRecord,
    tasks: &[task_store::Task],
) -> Result<Vec<task_store::CandidateInput>, String> {
    let payload = parse_payload(result_text)?;
    validate_task_candidates(payload, record, tasks)
}

/// 校验模型输出中的素材候选：类型白名单、原文连续性、content ≠ quote、
/// 日期真实性、关联素材存在性与主题关键词形状。
pub fn validate_material_payload(
    result_text: &str,
    record: &WorkRecord,
    materials: &[material_store::WritingMaterial],
) -> Result<Vec<MaterialCandidateInput>, String> {
    let payload = parse_payload(result_text)?;
    validate_material_candidates(payload, record, materials)
}

fn validate_analysis_payload(
    result_text: &str,
    record: &WorkRecord,
    tasks: &[task_store::Task],
    materials: &[material_store::WritingMaterial],
) -> Result<(Vec<task_store::CandidateInput>, Vec<MaterialCandidateInput>), String> {
    let payload = parse_payload(result_text)?;
    // 先校验任务，再校验素材；两者共用一次解析，错误时一律不落任何候选。
    let task_inputs = {
        let payload = RawPayload {
            candidates: payload.candidates,
            material_candidates: Vec::new(),
        };
        validate_task_candidates(payload, record, tasks)?
    };
    let material_inputs = {
        let payload = RawPayload {
            candidates: Vec::new(),
            material_candidates: payload.material_candidates,
        };
        validate_material_candidates(payload, record, materials)?
    };
    Ok((task_inputs, material_inputs))
}

pub fn material_candidates_dir(root: &Path) -> std::path::PathBuf {
    material_store::material_dir(root).join(MATERIAL_CANDIDATES_DIR)
}

pub fn material_candidate_path(root: &Path, id: &str) -> Result<std::path::PathBuf, String> {
    if !is_safe_id(id) {
        return Err(format!("素材候选编号不合法：{id:?}"));
    }
    Ok(material_candidates_dir(root).join(format!("{id}.json")))
}

/// 来源片段在记录正文中的起始位置；正文逐字未被改写时才有值。
fn quote_location(body: &str, quote: &str) -> Option<String> {
    let index = body.find(quote)?;
    let line = body[..index].matches('\n').count() + 1;
    let line_start = body[..index].rfind('\n').map(|pos| pos + 1).unwrap_or(0);
    let column = body[line_start..index].chars().count() + 1;
    Some(format!("记录正文第 {line} 行第 {column} 列"))
}

fn material_effective_quote(material: &material_store::WritingMaterial) -> &str {
    if material.source_quote.trim().is_empty() {
        &material.content
    } else {
        &material.source_quote
    }
}

fn existing_material_fingerprints(root: &Path) -> Result<HashMap<String, String>, String> {
    let listing = material_store::list_materials(root, &material_store::MaterialFilter::default())?;
    let mut out = HashMap::new();
    for material in listing.items {
        let fingerprint = material_store::material_fingerprint(
            &material.source_id,
            material_effective_quote(&material),
        );
        out.entry(fingerprint).or_insert(material.material_id);
    }
    Ok(out)
}

fn pending_material_candidate_fingerprints(
    root: &Path,
) -> Result<HashMap<String, String>, String> {
    let dir = material_candidates_dir(root);
    let mut out = HashMap::new();
    if !dir.exists() {
        return Ok(out);
    }
    let entries = fs::read_dir(&dir)
        .map_err(|e| format!("读取素材候选目录失败（{}）：{}", dir.display(), e))?;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(_) => continue,
        };
        if let Ok(candidate) = serde_json::from_str::<MaterialCandidate>(&raw) {
            if candidate.status == MATERIAL_CANDIDATE_PENDING {
                out.entry(candidate.fingerprint).or_insert(candidate.id);
            }
        }
    }
    Ok(out)
}

fn assert_material_candidate_input(
    root: &Path,
    input: &MaterialCandidateInput,
    record: &WorkRecord,
    ordinal: usize,
) -> Result<(), String> {
    if !material_store::MATERIAL_TYPES.contains(&input.material_type.as_str()) {
        return Err(format!("第 {ordinal} 条素材候选的类型不在十类白名单内。"));
    }
    if input.content.trim().is_empty() {
        return Err(format!("第 {ordinal} 条素材候选缺少正文。"));
    }
    if input.content.chars().count() > MAX_MATERIAL_CONTENT_CHARS {
        return Err(format!("第 {ordinal} 条素材候选正文过长。"));
    }
    let quote = input.source_quote.trim();
    if quote.is_empty() {
        return Err(format!("第 {ordinal} 条素材候选缺少来源片段。"));
    }
    if quote.chars().count() > MAX_MATERIAL_QUOTE_CHARS {
        return Err(format!("第 {ordinal} 条素材候选的来源片段过长。"));
    }
    if !record.body.contains(quote) {
        return Err(format!("第 {ordinal} 条素材候选的来源片段不在记录正文里。"));
    }
    if content_repeats_quote(&input.content, quote) {
        return Err(format!(
            "第 {ordinal} 条素材候选的 content 与 source_quote 相同，未形成提炼。"
        ));
    }
    if let Some(date) = input.event_date.as_deref() {
        if !worklog_records::is_date_shape(date)
            || !event_date_grounded(date, &record.body, &record.record_date)
        {
            return Err(format!(
                "第 {ordinal} 条素材候选的事件日期形状不正确或不在正文里。"
            ));
        }
    }
    if let Some(material_id) = input.match_material_id.as_deref() {
        if material_store::read_material(root, material_id).is_err() {
            return Err(format!("第 {ordinal} 条素材候选建议关联的素材不存在。"));
        }
        let reason = input.match_reason.as_deref().ok_or_else(|| {
            format!("第 {ordinal} 条素材候选给了关联素材编号，却没有关联理由。")
        })?;
        if reason.chars().count() > MAX_MATERIAL_MATCH_REASON_CHARS || reason.contains('\n') {
            return Err(format!(
                "第 {ordinal} 条素材候选的关联理由过长或含换行（最多 {MAX_MATERIAL_MATCH_REASON_CHARS} 字）。"
            ));
        }
    } else if input.match_reason.is_some() {
        return Err(format!(
            "第 {ordinal} 条素材候选没有关联素材编号，却给了关联理由。"
        ));
    }
    if input.knowledge_hints.len() > MAX_MATERIAL_HINTS {
        return Err(format!(
            "第 {ordinal} 条素材候选的主题关键词过多（最多 {MAX_MATERIAL_HINTS} 个）。"
        ));
    }
    for hint in &input.knowledge_hints {
        let trimmed = hint.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_MATERIAL_HINT_CHARS
            || trimmed.chars().any(char::is_control)
        {
            return Err(format!(
                "第 {ordinal} 条素材候选的主题关键词过长或含控制字符（最多 {MAX_MATERIAL_HINT_CHARS} 字）。"
            ));
        }
    }
    if let Some(confidence) = input.confidence {
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err(format!(
                "第 {ordinal} 条素材候选的置信度必须落在 0 到 1 之间。"
            ));
        }
    }
    Ok(())
}

/// 暂存素材候选：落「素材篮/.candidates/」，不生成正式素材、不改审核状态。
/// 同记录同引用指纹已存在于正式素材或待处理候选时跳过并回报关联对象。
pub fn stage_material_candidates(
    root: &Path,
    record_id: &str,
    inputs: &[MaterialCandidateInput],
    now: f64,
) -> Result<MaterialStageReport, String> {
    if inputs.is_empty() {
        return Ok(MaterialStageReport::default());
    }
    assert_work_root(root)?;
    assert_record_id(record_id)?;
    let record = worklog_records::read_record(root, record_id)?;
    let dir = material_candidates_dir(root);
    fs::create_dir_all(&dir)
        .map_err(|e| format!("创建素材候选目录失败（{}）：{}", dir.display(), e))?;
    let materials = existing_material_fingerprints(root)?;
    let mut pending = pending_material_candidate_fingerprints(root)?;
    let mut report = MaterialStageReport::default();
    for (index, input) in inputs.iter().enumerate() {
        assert_material_candidate_input(root, input, &record, index + 1)?;
        let fingerprint = material_store::material_fingerprint(record_id, &input.source_quote);
        let duplicate = materials
            .get(&fingerprint)
            .map(|id| (id.clone(), "material"))
            .or_else(|| pending.get(&fingerprint).map(|id| (id.clone(), "candidate")));
        if let Some((existing_id, existing_kind)) = duplicate {
            report.skipped_duplicates.push(fingerprint.clone());
            report.duplicates.push(MaterialDuplicateLink {
                source_quote: input.source_quote.clone(),
                fingerprint,
                existing_id,
                existing_kind: existing_kind.to_string(),
            });
            continue;
        }
        let id = new_file_id("mc", now);
        let candidate = MaterialCandidate {
            schema: MATERIAL_CANDIDATE_SCHEMA.to_string(),
            id: id.clone(),
            record_id: record_id.to_string(),
            material_type: input.material_type.clone(),
            content: input.content.clone(),
            source_quote: input.source_quote.clone(),
            source_location: quote_location(&record.body, &input.source_quote),
            event_date: input.event_date.clone(),
            match_material_id: input.match_material_id.clone(),
            match_reason: input.match_reason.clone(),
            knowledge_hints: input.knowledge_hints.clone(),
            confidence: input.confidence,
            fingerprint: fingerprint.clone(),
            status: MATERIAL_CANDIDATE_PENDING.to_string(),
            created_at: crate::task_shell::utc_iso8601(now),
        };
        let bytes = serde_json::to_string_pretty(&candidate)
            .map_err(|e| format!("序列化素材候选失败：{e}"))?;
        write_new_atomically(&material_candidate_path(root, &id)?, bytes.as_bytes())?;
        pending.insert(fingerprint, id);
        report.staged.push(candidate);
    }
    Ok(report)
}

pub fn read_material_candidate(root: &Path, id: &str) -> Result<MaterialCandidate, String> {
    assert_work_root(root)?;
    let path = material_candidate_path(root, id)?;
    let raw = fs::read_to_string(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("素材候选不存在或已处理：{id}")
        } else {
            format!("读取素材候选失败（{}）：{}", path.display(), e)
        }
    })?;
    serde_json::from_str(&raw).map_err(|e| format!("素材候选不是约定 JSON：{e}"))
}

pub fn list_material_candidates(root: &Path) -> Result<MaterialCandidateListing, String> {
    assert_work_root(root)?;
    let dir = material_candidates_dir(root);
    let mut items = Vec::new();
    let mut broken = 0usize;
    if dir.exists() {
        let entries = fs::read_dir(&dir)
            .map_err(|e| format!("读取素材候选目录失败（{}）：{}", dir.display(), e))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("读取素材候选目录项失败：{e}"))?;
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            match fs::read_to_string(&path)
                .map_err(|e| format!("读取素材候选失败：{e}"))
                .and_then(|raw| {
                    serde_json::from_str::<MaterialCandidate>(&raw)
                        .map_err(|e| format!("素材候选不是约定 JSON：{e}"))
                })
            {
                Ok(candidate) => {
                    if candidate.status == MATERIAL_CANDIDATE_PENDING {
                        items.push(candidate);
                    }
                }
                Err(_) => broken += 1,
            }
        }
    }
    items.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(MaterialCandidateListing { items, broken })
}

/// 模型调用失败或超时时由界面调用：只把状态置为 failed，正文不动。
pub fn mark_analysis_failed(
    root: &Path,
    record_id: &str,
    now: f64,
) -> Result<WorkRecord, String> {
    let record = worklog_records::read_record(root, record_id)?;
    if record.ai_analysis_status == AI_ANALYZED {
        return Err("这条记录已经解析过，不能回退为失败。".to_string());
    }
    worklog_records::update_record(
        root,
        record_id,
        &RecordPatch {
            ai_analysis_status: Some(AI_FAILED.to_string()),
            ..Default::default()
        },
        now,
    )
}

fn mark_failed(root: &Path, record_id: &str, now: f64) {
    let _ = mark_analysis_failed(root, record_id, now);
}

/// 解析落地：校验 → 暂存候选 → 记录标记为已解析；任何失败只改状态。
/// 出站脱敏会把人名换成「张** / 张**2」，模型会原样引用这段来源片段。
/// 校验时把这类掩码当作姓名通配，其余字符仍必须逐字一致。
fn quote_matches_record(body: &str, quote: &str) -> bool {
    if body.contains(quote) {
        return true;
    }
    let tokens = mask_tokens(quote);
    if tokens.is_empty() {
        return false;
    }
    let body_chars: Vec<char> = body.chars().collect();
    match_tokens(&body_chars, &tokens)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum QuoteToken {
    Literal(char),
    NameMask(char),
}

fn is_cjk(ch: char) -> bool {
    ('一'..='龥').contains(&ch)
}

fn mask_tokens(quote: &str) -> Vec<QuoteToken> {
    let chars: Vec<char> = quote.chars().collect();
    let mut tokens = Vec::with_capacity(chars.len());
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        if is_cjk(ch) && index + 2 < chars.len() && chars[index + 1] == '*' && chars[index + 2] == '*' {
            tokens.push(QuoteToken::NameMask(ch));
            index += 3;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
            continue;
        }
        tokens.push(QuoteToken::Literal(ch));
        index += 1;
    }
    tokens
}

fn match_tokens(body: &[char], tokens: &[QuoteToken]) -> bool {
    fn walk(body: &[char], bi: usize, tokens: &[QuoteToken], ti: usize) -> bool {
        if ti == tokens.len() {
            return true;
        }
        match tokens[ti] {
            QuoteToken::Literal(ch) => {
                bi < body.len() && body[bi] == ch && walk(body, bi + 1, tokens, ti + 1)
            }
            QuoteToken::NameMask(ch) => {
                if bi >= body.len() || body[bi] != ch {
                    return false;
                }
                if bi + 1 < body.len() && is_cjk(body[bi + 1]) && walk(body, bi + 2, tokens, ti + 1) {
                    return true;
                }
                if bi + 2 < body.len()
                    && is_cjk(body[bi + 1])
                    && is_cjk(body[bi + 2])
                    && walk(body, bi + 3, tokens, ti + 1)
                {
                    return true;
                }
                false
            }
        }
    }
    walk(body, 0, tokens, 0)
}

pub fn apply_analysis(
    root: &Path,
    record_id: &str,
    result_text: &str,
    now: f64,
) -> Result<AnalyzeApplied, String> {
    let record = worklog_records::read_record(root, record_id)?;
    assert_analysis_allowed(&record)?;
    let tasks = task_store::unfinished_tasks(root)?;
    let materials = material_store::list_materials(root, &material_store::MaterialFilter::default())?
        .items;
    let (task_inputs, material_inputs) =
        match validate_analysis_payload(result_text, &record, &tasks, &materials) {
        Ok(validated) => validated,
        Err(message) => {
            mark_failed(root, record_id, now);
            return Err(format!(
                "{message} 已标记为解析失败，记录正文未改动。"
            ));
        }
    };
    let staged = match task_store::stage_candidates(root, record_id, &task_inputs, now) {
        Ok(report) => report,
        Err(message) => {
            mark_failed(root, record_id, now);
            return Err(format!("暂存候选失败：{message}。已标记为解析失败，记录正文未改动。"));
        }
    };
    let material_report = match stage_material_candidates(root, record_id, &material_inputs, now) {
        Ok(report) => report,
        Err(message) => {
            mark_failed(root, record_id, now);
            return Err(format!(
                "暂存素材候选失败：{message}。已标记为解析失败，记录正文未改动。"
            ));
        }
    };
    let updated = worklog_records::update_record(
        root,
        record_id,
        &RecordPatch {
            ai_analysis_status: Some(AI_ANALYZED.to_string()),
            ..Default::default()
        },
        now,
    )
    .map_err(|e| format!("候选已暂存，但记录状态写入失败：{e}"))?;
    Ok(AnalyzeApplied {
        staged: staged.staged,
        skipped_duplicates: staged.skipped_duplicates,
        material_staged: material_report.staged,
        material_skipped_duplicates: material_report.skipped_duplicates,
        material_duplicates: material_report.duplicates,
        record: updated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worklog_records::{create_record, read_record, RecordDraft};
    use std::sync::atomic::{AtomicU64, Ordering};

    const NOW: f64 = 1_780_100_000.0;
    const OFFSET: i32 = 480;
    const BODY: &str = "今天整理周报。2026-11-30 前交总结。会议纪要发给项目组。";

    struct TempRoot {
        path: std::path::PathBuf,
    }

    impl TempRoot {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "omnidesk-wr304-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn root(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn seed(temp: &TempRoot) -> WorkRecord {
        create_record(
            temp.root(),
            &RecordDraft {
                title: Some("工作记录".to_string()),
                body: BODY.to_string(),
                ..Default::default()
            },
            NOW,
            OFFSET,
        )
        .unwrap()
    }

    fn seed_task(temp: &TempRoot) -> task_store::Task {
        task_store::create_task(
            temp.root(),
            &task_store::TaskDraft {
                title: "推进周报".to_string(),
                ..Default::default()
            },
            NOW,
        )
        .unwrap()
    }

    fn payload(quote: &str, due: Option<&str>) -> String {
        serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": quote,
                "category": null,
                "due_date": due,
                "note": null,
                "confidence": 0.8,
                "uncertainty": null,
            }]
        })
        .to_string()
    }

    fn material_candidate(
        material_type: &str,
        content: &str,
        quote: &str,
    ) -> serde_json::Value {
        serde_json::json!({
            "material_type": material_type,
            "content": content,
            "source_quote": quote,
            "event_date": null,
            "match_material_id": null,
            "match_reason": null,
            "knowledge_hints": ["周报", "复盘"],
            "confidence": 0.7,
        })
    }

    fn material_payload(material_type: &str, content: &str, quote: &str) -> String {
        serde_json::json!({
            "candidates": [],
            "material_candidates": [material_candidate(material_type, content, quote)],
        })
        .to_string()
    }

    fn seed_material(
        temp: &TempRoot,
        record: &WorkRecord,
        quote: &str,
    ) -> material_store::WritingMaterial {
        material_store::create_material(
            temp.root(),
            &material_store::MaterialDraft {
                title: "已有素材".to_string(),
                content: "已有素材正文".to_string(),
                material_type: material_store::TYPE_WORK_FACT.to_string(),
                source_type: material_store::SOURCE_WORK_RECORD.to_string(),
                source_id: record.id.clone(),
                source_quote: quote.to_string(),
                confidence: Some(0.5),
                ..Default::default()
            },
            NOW,
        )
        .unwrap()
    }

    #[test]
    fn validate_accepts_fenced_payload() {
        let temp = TempRoot::new("valid");
        let record = seed(&temp);
        let fence = "\u{60}\u{60}\u{60}";
        let text = format!(
            "{fence}json\n{}\n{fence}",
            payload("今天整理周报", Some("2026-11-30"))
        );
        let candidates = validate_task_payload(&text, &record, &[]).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].source_quote, "今天整理周报");
        assert_eq!(candidates[0].due_date.as_deref(), Some("2026-11-30"));
    }

    #[test]
    fn validate_rejects_quote_not_in_body() {
        let temp = TempRoot::new("quote");
        let record = seed(&temp);
        let err =
            validate_task_payload(&payload("记录里没有这句话", None), &record, &[]).unwrap_err();
        assert!(err.contains("连续原文"), "{err}");
    }

    // OD-HAR-201：宿主校验通过后，候选必须带确定性验收结论；
    // 低置信度且没有不确定说明时结论为 needs_review，而不是直接放行。
    #[test]
    fn validate_attaches_verdict_checks() {
        let temp = TempRoot::new("verdict");
        let record = seed(&temp);
        let candidates = validate_task_payload(&payload("今天整理周报", None), &record, &[]).unwrap();
        let verdict = candidates[0].verdict.as_ref().expect("候选必须带验收结论");
        assert_eq!(verdict.schema, "omnidesk.verdict.v1");
        assert_eq!(verdict.validator, "task-candidate.v1");
        assert!(verdict.checks.iter().all(|check| check.pass));
        assert_eq!(verdict.conclusion, "pass");
        assert!(verdict.checks.iter().any(|check| check.id == "quote_in_source"));

        let low = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "category": null,
                "due_date": null,
                "note": null,
                "confidence": 0.4,
                "uncertainty": null,
                "match_task_id": null,
                "match_confidence": null,
                "match_reason": null,
                "suggested_state": null,
                "importance": null,
                "importance_reason": null,
            }],
            "material_candidates": [],
        })
        .to_string();
        let low_candidates = validate_task_payload(&low, &record, &[]).unwrap();
        let low_verdict = low_candidates[0].verdict.as_ref().unwrap();
        assert_eq!(low_verdict.conclusion, "needs_review");
        assert!(low_verdict
            .checks
            .iter()
            .any(|check| check.id == "confidence_band" && !check.pass));
    }

    #[test]
    fn validate_rejects_due_date_not_explicit_in_body() {
        let temp = TempRoot::new("due");
        let record = seed(&temp);
        let err =
            validate_task_payload(&payload("今天整理周报", Some("2026-11-29")), &record, &[])
                .unwrap_err();
        assert!(err.contains("模糊时间"), "{err}");
    }

    #[test]
    fn validate_rejects_bad_due_date_shape() {
        let temp = TempRoot::new("due-shape");
        let record = seed(&temp);
        let err =
            validate_task_payload(&payload("今天整理周报", Some("11月30日")), &record, &[])
                .unwrap_err();
        assert!(err.contains("形状不正确"), "{err}");
    }

    #[test]
    fn validate_rejects_bad_confidence() {
        let temp = TempRoot::new("confidence");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "confidence": 1.5,
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("置信度"), "{err}");
    }

    #[test]
    fn validate_rejects_unknown_fields() {
        let temp = TempRoot::new("unknown");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "extra": 1,
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("约定结构"), "{err}");
    }

    #[test]
    fn validate_rejects_empty_title() {
        let temp = TempRoot::new("title");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "   ",
                "source_quote": "今天整理周报",
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("缺少标题"), "{err}");
    }

    #[test]
    fn validate_rejects_too_many_candidates() {
        let temp = TempRoot::new("many");
        let record = seed(&temp);
        let mut candidates = Vec::new();
        for _ in 0..=MAX_CANDIDATES {
            candidates.push(serde_json::json!({
                "title": "整理周报",
                "source_quote": "今天整理周报",
            }));
        }
        let text = serde_json::json!({ "candidates": candidates }).to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("候选过多"), "{err}");
    }

    #[test]
    fn analysis_gate_allows_unanalyzed_and_failed() {
        let temp = TempRoot::new("gate");
        let mut record = seed(&temp);
        assert!(assert_analysis_allowed(&record).is_ok());
        record.ai_analysis_status = AI_FAILED.to_string();
        assert!(assert_analysis_allowed(&record).is_ok());
        record.ai_analysis_status = AI_ANALYZED.to_string();
        assert!(assert_analysis_allowed(&record).is_err());
    }

    #[test]
    fn apply_stages_candidates_and_marks_analyzed() {
        let temp = TempRoot::new("apply");
        let record = seed(&temp);
        let report =
            apply_analysis(temp.root(), &record.id, &payload("今天整理周报", None), NOW).unwrap();
        assert_eq!(report.staged.len(), 1);
        assert_eq!(report.record.ai_analysis_status, AI_ANALYZED);
        let candidates = task_store::list_candidates(temp.root()).unwrap();
        assert_eq!(candidates.items.len(), 1);
    }

    #[test]
    fn apply_marks_failed_without_touching_body() {
        let temp = TempRoot::new("failed");
        let record = seed(&temp);
        let err = apply_analysis(
            temp.root(),
            &record.id,
            &payload("这句不在正文里", None),
            NOW,
        )
        .unwrap_err();
        assert!(err.contains("解析失败"), "{err}");
        let after = read_record(temp.root(), &record.id).unwrap();
        assert_eq!(after.ai_analysis_status, AI_FAILED);
        assert_eq!(after.body, BODY);
        let candidates = task_store::list_candidates(temp.root()).unwrap();
        assert!(candidates.items.is_empty());
    }

    #[test]
    fn apply_rejects_second_run_after_analyzed() {
        let temp = TempRoot::new("repeat");
        let record = seed(&temp);
        apply_analysis(temp.root(), &record.id, &payload("今天整理周报", None), NOW).unwrap();
        let err =
            apply_analysis(temp.root(), &record.id, &payload("今天整理周报", None), NOW + 60.0)
                .unwrap_err();
        assert!(err.contains("已经解析过"), "{err}");
    }

    #[test]
    fn apply_allows_retry_after_failed() {
        let temp = TempRoot::new("retry");
        let record = seed(&temp);
        let err = apply_analysis(
            temp.root(),
            &record.id,
            &payload("这句不在正文里", None),
            NOW,
        )
        .unwrap_err();
        assert!(err.contains("解析失败"), "{err}");
        let report =
            apply_analysis(temp.root(), &record.id, &payload("今天整理周报", None), NOW + 60.0)
                .unwrap();
        assert_eq!(report.record.ai_analysis_status, AI_ANALYZED);
        assert_eq!(report.staged.len(), 1);
    }

    #[test]
    fn model_failure_marks_failed_only() {
        let temp = TempRoot::new("model-failed");
        let record = seed(&temp);
        let after = mark_analysis_failed(temp.root(), &record.id, NOW).unwrap();
        assert_eq!(after.ai_analysis_status, AI_FAILED);
        assert_eq!(after.body, BODY);
        assert_eq!(after.title, record.title);
    }

    #[test]
    fn empty_candidates_marks_analyzed() {
        let temp = TempRoot::new("empty");
        let record = seed(&temp);
        let report = apply_analysis(
            temp.root(),
            &record.id,
            "{\"candidates\": []}",
            NOW,
        )
        .unwrap();
        assert!(report.staged.is_empty());
        assert_eq!(report.record.ai_analysis_status, AI_ANALYZED);
    }

    #[test]
    fn validate_accepts_match_and_legal_state_suggestion() {
        let temp = TempRoot::new("match");
        let record = seed(&temp);
        let task = seed_task(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "推进周报",
                "source_quote": "今天整理周报",
                "confidence": 0.8,
                "match_task_id": task.id,
                "match_confidence": 0.7,
                "match_reason": "同一件事",
                "suggested_state": "进行中",
            }]
        })
        .to_string();
        let candidates = validate_task_payload(&text, &record, &[task.clone()]).unwrap();
        assert_eq!(candidates[0].match_task_id.as_deref(), Some(task.id.as_str()));
        assert_eq!(candidates[0].suggested_state.as_deref(), Some("进行中"));
    }

    #[test]
    fn validate_rejects_unknown_match_task() {
        let temp = TempRoot::new("match-unknown");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "推进周报",
                "source_quote": "今天整理周报",
                "match_task_id": "t-missing",
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("不存在或已完成"), "{err}");
    }

    #[test]
    fn validate_rejects_illegal_state_suggestion() {
        let temp = TempRoot::new("state-suggest");
        let record = seed(&temp);
        let task = seed_task(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "推进周报",
                "source_quote": "今天整理周报",
                "match_task_id": task.id,
                "suggested_state": "已完成",
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[task]).unwrap_err();
        assert!(err.contains("迁移不合法"), "{err}");
    }

    #[test]
    fn validate_rejects_match_confidence_without_task() {
        let temp = TempRoot::new("match-confidence");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "推进周报",
                "source_quote": "今天整理周报",
                "match_confidence": 0.6,
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("没有关联任务编号"), "{err}");
    }

    #[test]
    fn apply_stages_match_suggestion() {
        let temp = TempRoot::new("apply-match");
        let record = seed(&temp);
        let task = seed_task(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "推进周报",
                "source_quote": "今天整理周报",
                "match_task_id": task.id,
                "match_confidence": 0.9,
                "match_reason": "同一件事",
            }]
        })
        .to_string();
        let report = apply_analysis(temp.root(), &record.id, &text, NOW).unwrap();
        assert_eq!(report.staged.len(), 1);
        assert_eq!(report.staged[0].match_task_id.as_deref(), Some(task.id.as_str()));
        let stored = task_store::read_task(temp.root(), &task.id).unwrap();
        assert!(stored.progress.is_empty(), "阶段化候选不得自动改任务");
    }

    #[test]
    fn validate_accepts_importance_with_reason() {
        let temp = TempRoot::new("importance");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": "高",
                "importance_reason": "本周评审要用",
            }]
        })
        .to_string();
        let candidates = validate_task_payload(&text, &record, &[]).unwrap();
        assert_eq!(candidates[0].importance.as_deref(), Some("高"));
        assert_eq!(candidates[0].importance_reason.as_deref(), Some("本周评审要用"));
    }

    #[test]
    fn validate_accepts_importance_reason_note_alias() {
        // 模型偶发把 importance_reason 写成 importance_reason_note；
        // 别名容错后候选应正常通过校验，不再整包拒绝。
        let temp = TempRoot::new("importance-alias");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": "中",
                "importance_reason_note": "例行事务",
            }]
        })
        .to_string();
        let candidates = validate_task_payload(&text, &record, &[]).unwrap();
        assert_eq!(candidates[0].importance.as_deref(), Some("中"));
        assert_eq!(candidates[0].importance_reason.as_deref(), Some("例行事务"));
    }

    #[test]
    fn validate_accepts_both_importance_reason_and_alias() {
        let temp = TempRoot::new("importance-alias-both");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": "高",
                "importance_reason": "本周评审要用",
                "importance_reason_note": "模型重复输出的旧字段",
            }]
        })
        .to_string();
        let candidates = validate_task_payload(&text, &record, &[]).unwrap();
        assert_eq!(candidates[0].importance_reason.as_deref(), Some("本周评审要用"));
    }

    #[test]
    fn validate_prefers_alias_when_canonical_is_empty() {
        let temp = TempRoot::new("importance-alias-fallback");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": "中",
                "importance_reason": null,
                "importance_reason_note": "例行事务",
            }]
        })
        .to_string();
        let candidates = validate_task_payload(&text, &record, &[]).unwrap();
        assert_eq!(candidates[0].importance_reason.as_deref(), Some("例行事务"));
    }

    #[test]
    fn validate_still_rejects_other_unknown_fields() {
        // 别名只救 importance_reason_note；其他未知字段维持严格拒绝。
        let temp = TempRoot::new("unknown-field");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "priority_level": "高",
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("不符合约定结构"), "{err}");
    }

    #[test]
    fn validate_rejects_unknown_importance_level() {
        let temp = TempRoot::new("importance-level");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": "待评估",
                "importance_reason": "不确定",
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("只能是 高 / 中 / 低"), "{err}");
    }

    #[test]
    fn validate_rejects_importance_without_reason_or_too_long() {
        let temp = TempRoot::new("importance-reason");
        let record = seed(&temp);
        let mut value = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": "中",
            }]
        });
        let text = value.to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("没有一句话依据"), "{err}");
        value["candidates"][0]["importance_reason"] =
            serde_json::json!("这句依据写得过长".repeat(20));
        let err = validate_task_payload(&value.to_string(), &record, &[]).unwrap_err();
        assert!(err.contains("过长"), "{err}");
    }

    #[test]
    fn validate_rejects_reason_without_importance() {
        let temp = TempRoot::new("importance-orphan");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": null,
                "importance_reason": "多余依据",
            }]
        })
        .to_string();
        let err = validate_task_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("没有重要性判断"), "{err}");
    }

    #[test]
    fn confirm_candidate_writes_ai_importance_source() {
        let temp = TempRoot::new("importance-confirm");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
                "importance": "高",
                "importance_reason": "本周评审要用",
            }]
        })
        .to_string();
        let report = apply_analysis(temp.root(), &record.id, &text, NOW).unwrap();
        let candidate = &report.staged[0];
        let confirmed = task_store::confirm_candidate(
            temp.root(),
            &candidate.id,
            &task_store::ConfirmEdits::default(),
            NOW + 60.0,
        )
        .unwrap();
        assert_eq!(confirmed.importance, task_store::IMPORTANCE_HIGH);
        assert_eq!(
            confirmed.importance_source.as_deref(),
            Some(task_store::IMPORTANCE_SOURCE_AI)
        );
        assert_eq!(confirmed.importance_reason.as_deref(), Some("本周评审要用"));
    }

    #[test]
    fn validate_material_payload_accepts_candidate_and_hints() {
        let temp = TempRoot::new("mc-valid");
        let record = seed(&temp);
        let text = material_payload("工作事实", "周报整理已完成并归档", "今天整理周报");
        let candidates = validate_material_payload(&text, &record, &[]).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].material_type, "工作事实");
        assert_eq!(candidates[0].source_quote, "今天整理周报");
        assert_eq!(
            candidates[0].knowledge_hints,
            vec!["周报".to_string(), "复盘".to_string()]
        );
        assert_eq!(candidates[0].confidence, Some(0.7));
    }

    #[test]
    fn validate_material_payload_rejects_non_whitelist_type() {
        let temp = TempRoot::new("mc-type");
        let record = seed(&temp);
        let text = material_payload("新闻稿", "周报整理已完成并归档", "今天整理周报");
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("十类白名单"), "{err}");
    }

    #[test]
    fn validate_material_payload_rejects_empty_or_missing_quote() {
        let temp = TempRoot::new("mc-quote-empty");
        let record = seed(&temp);
        let text = material_payload("工作事实", "周报整理已完成并归档", "   ");
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("缺少来源片段"), "{err}");
    }

    #[test]
    fn validate_material_payload_rejects_quote_not_in_body() {
        let temp = TempRoot::new("mc-quote-body");
        let record = seed(&temp);
        let text = material_payload("工作事实", "周报整理已完成并归档", "记录里没有这句话");
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("连续原文"), "{err}");
    }

    #[test]
    fn validate_material_payload_rejects_content_equal_to_quote() {
        let temp = TempRoot::new("mc-copy");
        let record = seed(&temp);
        let text = material_payload("工作事实", "今天整理周报", "今天整理周报");
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("content 与 source_quote 相同"), "{err}");
        let text = material_payload("工作事实", "今天 整理 周报", "今天整理周报");
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("content 与 source_quote 相同"), "{err}");
    }

    #[test]
    fn validate_material_payload_rejects_bad_or_unstated_event_date() {
        let temp = TempRoot::new("mc-date");
        let record = seed(&temp);
        let mut item = material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报");
        item["event_date"] = serde_json::json!("11月30日");
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("形状不正确"), "{err}");
        let mut item = material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报");
        item["event_date"] = serde_json::json!("2026-11-29");
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("不在正文里"), "{err}");
    }

    #[test]
    fn validate_material_payload_accepts_event_date_equal_to_record_date() {
        // 「今天上午做了 X」类记录：模型把指代词解析成记录当天日期，
        // 语义正确，不应整包拒绝。
        let temp = TempRoot::new("mc-date-today");
        let record = seed(&temp);
        let mut item = material_candidate(
            "工作事实",
            "周报已按期整理完成",
            "今天整理周报",
        );
        item["event_date"] = serde_json::json!(record.record_date.clone());
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        validate_material_payload(&text, &record, &[]).unwrap();
    }

    #[test]
    fn validate_material_payload_still_rejects_unrelated_event_date() {
        // 放宽只针对记录当天；其他不认识的日期仍然拒绝。
        let temp = TempRoot::new("mc-date-other");
        let record = seed(&temp);
        let mut item = material_candidate(
            "工作事实",
            "周报已按期整理完成",
            "今天整理周报",
        );
        item["event_date"] = serde_json::json!("2026-01-01");
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("不在正文里"), "{err}");
    }

    #[test]
    fn validate_material_payload_accepts_chinese_date_in_body() {
        // 「11月30日整理周报」：模型解析成 2026-11-30，正文是中文日期，
        // 应通过而不是拒绝。记录当天是 2026-05-30，不会撞「等于记录日期」分支。
        let temp = TempRoot::new("mc-date-cn");
        let record = seed(&temp);
        let mut item = material_candidate(
            "工作事实",
            "赴广西分行交流学习",
            "今天整理周报。",
        );
        item["event_date"] = serde_json::json!("2026-06-15");
        let err = validate_material_payload(&text_of(&item), &record, &[]).unwrap_err();
        assert!(err.contains("不在正文里"), "{err}");
        let record_cn = WorkRecord {
            body: "6月15日整理周报。".to_string(),
            ..record.clone()
        };
        let mut item_cn = material_candidate(
            "工作事实",
            "赴广西分行交流学习",
            "6月15日整理周报。",
        );
        item_cn["event_date"] = serde_json::json!("2026-06-15");
        validate_material_payload(&text_of(&item_cn), &record_cn, &[]).unwrap();
        let mut item2 = material_candidate(
            "工作事实",
            "赴广西分行交流学习",
            "今天整理周报。",
        );
        item2["event_date"] = serde_json::json!("2026-06-15");
        let record_padded = WorkRecord {
            body: "06月15日整理周报。".to_string(),
            ..record.clone()
        };
        let mut item_padded = material_candidate(
            "工作事实",
            "赴广西分行交流学习",
            "06月15日整理周报。",
        );
        item_padded["event_date"] = serde_json::json!("2026-06-15");
        validate_material_payload(&text_of(&item_padded), &record_padded, &[]).unwrap();
    }

    fn text_of(item: &serde_json::Value) -> String {
        serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string()
    }

    #[test]
    fn validate_material_payload_accepts_existing_match_with_reason() {
        let temp = TempRoot::new("mc-match");
        let record = seed(&temp);
        let existing = seed_material(&temp, &record, "今天整理周报");
        let mut item = material_candidate("工作事实", "周报整理已完成并归档", "会议纪要发给项目组");
        item["match_material_id"] = serde_json::json!(existing.material_id);
        item["match_reason"] = serde_json::json!("同一周工作事项的后续进展");
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let candidates =
            validate_material_payload(&text, &record, std::slice::from_ref(&existing)).unwrap();
        assert_eq!(
            candidates[0].match_material_id.as_deref(),
            Some(existing.material_id.as_str())
        );
    }

    #[test]
    fn validate_material_payload_rejects_unknown_match_and_orphan_reason() {
        let temp = TempRoot::new("mc-match-bad");
        let record = seed(&temp);
        let mut item = material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报");
        item["match_material_id"] = serde_json::json!("m-missing");
        item["match_reason"] = serde_json::json!("同一事项");
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("素材不存在"), "{err}");
        let mut item = material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报");
        item["match_reason"] = serde_json::json!("多余理由");
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("没有关联素材编号"), "{err}");
    }

    #[test]
    fn validate_material_payload_rejects_bad_hints() {
        let temp = TempRoot::new("mc-hints");
        let record = seed(&temp);
        let mut item = material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报");
        item["knowledge_hints"] = serde_json::json!([
            "一", "二", "三", "四", "五", "六", "七", "八", "九"
        ]);
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("主题关键词过多"), "{err}");
        let mut item = material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报");
        item["knowledge_hints"] =
            serde_json::json!(["这个主题关键词写得太长了已经超过二十四个汉字的限制"]);
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": [item] }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("主题关键词过长"), "{err}");
    }

    #[test]
    fn validate_material_payload_rejects_too_many_candidates() {
        let temp = TempRoot::new("mc-many");
        let record = seed(&temp);
        let mut items = Vec::new();
        for _ in 0..=MAX_MATERIAL_CANDIDATES {
            items.push(material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报"));
        }
        let text =
            serde_json::json!({ "candidates": [], "material_candidates": items }).to_string();
        let err = validate_material_payload(&text, &record, &[]).unwrap_err();
        assert!(err.contains("素材候选过多"), "{err}");
    }

    #[test]
    fn apply_stages_material_candidate_under_basket_staging() {
        let temp = TempRoot::new("mc-apply");
        let record = seed(&temp);
        let report = apply_analysis(
            temp.root(),
            &record.id,
            &material_payload("工作事实", "周报整理已完成并归档", "今天整理周报"),
            NOW,
        )
        .unwrap();
        assert_eq!(report.material_staged.len(), 1);
        assert_eq!(report.material_staged[0].status, MATERIAL_CANDIDATE_PENDING);
        assert_eq!(
            report.material_staged[0].source_location.as_deref(),
            Some("记录正文第 1 行第 1 列")
        );
        assert!(report.staged.is_empty());
        let staging = material_candidates_dir(temp.root());
        assert!(staging.exists());
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 1);
        let basket = material_store::material_dir(temp.root());
        for entry in fs::read_dir(&basket).unwrap() {
            let path = entry.unwrap().path();
            assert_eq!(
                path.extension().and_then(|ext| ext.to_str()),
                None,
                "正式素材篮顶层不应出现候选 md：{}",
                path.display()
            );
        }
    }

    #[test]
    fn apply_stages_task_and_material_candidates_in_one_run() {
        let temp = TempRoot::new("mc-mixed");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
            }],
            "material_candidates": [
                material_candidate("工作事实", "周报整理已完成并归档", "今天整理周报")
            ],
        })
        .to_string();
        let report = apply_analysis(temp.root(), &record.id, &text, NOW).unwrap();
        assert_eq!(report.staged.len(), 1);
        assert_eq!(report.material_staged.len(), 1);
        assert_eq!(task_store::list_candidates(temp.root()).unwrap().items.len(), 1);
        assert_eq!(
            list_material_candidates(temp.root()).unwrap().items.len(),
            1
        );
        assert_eq!(report.record.ai_analysis_status, AI_ANALYZED);
    }

    #[test]
    fn material_staging_skips_duplicate_pending_candidate() {
        let temp = TempRoot::new("mc-dup-pending");
        let record = seed(&temp);
        let inputs = vec![MaterialCandidateInput {
            material_type: "工作事实".to_string(),
            content: "周报整理已完成并归档".to_string(),
            source_quote: "今天整理周报".to_string(),
            event_date: None,
            match_material_id: None,
            match_reason: None,
            knowledge_hints: vec!["周报".to_string()],
            confidence: Some(0.7),
        }];
        let first = stage_material_candidates(temp.root(), &record.id, &inputs, NOW).unwrap();
        assert_eq!(first.staged.len(), 1);
        let second =
            stage_material_candidates(temp.root(), &record.id, &inputs, NOW + 60.0).unwrap();
        assert!(second.staged.is_empty());
        assert_eq!(second.skipped_duplicates.len(), 1);
        assert_eq!(second.duplicates[0].existing_kind, "candidate");
        assert_eq!(second.duplicates[0].existing_id, first.staged[0].id);
        assert_eq!(
            fs::read_dir(material_candidates_dir(temp.root())).unwrap().count(),
            1
        );
    }

    #[test]
    fn material_staging_links_existing_material_by_fingerprint() {
        let temp = TempRoot::new("mc-dup-material");
        let record = seed(&temp);
        let existing = seed_material(&temp, &record, "今天整理周报");
        let report = apply_analysis(
            temp.root(),
            &record.id,
            &material_payload("工作事实", "周报整理已完成并归档", "今天整理周报"),
            NOW,
        )
        .unwrap();
        assert!(report.material_staged.is_empty());
        assert_eq!(report.material_skipped_duplicates.len(), 1);
        assert_eq!(report.material_duplicates[0].existing_kind, "material");
        assert_eq!(report.material_duplicates[0].existing_id, existing.material_id);
        assert_eq!(
            material_store::list_materials(temp.root(), &Default::default())
                .unwrap()
                .items
                .len(),
            1
        );
        assert!(list_material_candidates(temp.root()).unwrap().items.is_empty());
    }

    #[test]
    fn invalid_material_candidate_fails_before_task_staging() {
        let temp = TempRoot::new("mc-invalid-atomic");
        let record = seed(&temp);
        let text = serde_json::json!({
            "candidates": [{
                "title": "整理周报",
                "source_quote": "今天整理周报",
            }],
            "material_candidates": [
                material_candidate("新闻稿", "周报整理已完成并归档", "今天整理周报")
            ],
        })
        .to_string();
        let err = apply_analysis(temp.root(), &record.id, &text, NOW).unwrap_err();
        assert!(err.contains("十类白名单"), "{err}");
        assert!(err.contains("解析失败"), "{err}");
        let after = read_record(temp.root(), &record.id).unwrap();
        assert_eq!(after.ai_analysis_status, AI_FAILED);
        assert_eq!(after.body, BODY);
        assert!(task_store::list_candidates(temp.root()).unwrap().items.is_empty());
        assert!(!material_candidates_dir(temp.root()).exists());
    }

    #[test]
    fn list_material_candidates_hides_broken_json_and_keeps_pending() {
        let temp = TempRoot::new("mc-list");
        let record = seed(&temp);
        let input = MaterialCandidateInput {
            material_type: "工作事实".to_string(),
            content: "周报整理已完成并归档".to_string(),
            source_quote: "今天整理周报".to_string(),
            event_date: None,
            match_material_id: None,
            match_reason: None,
            knowledge_hints: vec![],
            confidence: None,
        };
        stage_material_candidates(temp.root(), &record.id, &[input], NOW).unwrap();
        let dir = material_candidates_dir(temp.root());
        fs::write(dir.join("broken.json"), "{not json").unwrap();
        let listing = list_material_candidates(temp.root()).unwrap();
        assert_eq!(listing.items.len(), 1);
        assert_eq!(listing.broken, 1);
        let read = read_material_candidate(temp.root(), &listing.items[0].id).unwrap();
        assert_eq!(read.fingerprint, listing.items[0].fingerprint);
    }

    #[test]
    fn quote_allows_masked_names() {
        assert!(quote_matches_record("与张瑞山同志谈话，记录要点。", "与张**同志谈话，记录要点。"));
        assert!(quote_matches_record("涉案人员张瑞山及张伟。", "涉案人员张**及张**2。"));
        assert!(quote_matches_record("原句完全一致。", "原句完全一致。"));
        assert!(!quote_matches_record("与张瑞山同志谈话。", "与李**同志谈话。"));
        assert!(!quote_matches_record("与张瑞山同志谈话。", "与张**开会。"));
    }

}


#[cfg(test)]
mod host_chain_tests {
    use super::*;
    use crate::commands::worklog::{
        worklog_record_analyze_apply_impl, worklog_record_analyze_with_engine,
    };
    use crate::engine_supervisor::EngineConfig;
    use crate::event_log;
    use crate::material_store;
    use crate::profile_rules::{self, parse_rules, RulePolicy, DEFAULT_RULES_JSON};
    use crate::task_store;
    use crate::worklog_records::{self, AI_ANALYZED, AI_FAILED, RecordDraft};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    const NOW: f64 = 1_780_100_000.0;
    const OFFSET: i32 = 480;

    struct TempRoot {
        path: PathBuf,
    }

    impl TempRoot {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "omnidesk-host-chain-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn root(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn engine_config(temp: &TempRoot) -> EngineConfig {
        let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("desktop dir")
            .parent()
            .expect("repo root");
        EngineConfig {
            python: "python3".to_string(),
            engine_dir: repo_root.join("engine"),
            dsh_cli: repo_root
                .join("runtime/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"),
            dsh_home: temp.root().join("dsh-home"),
            agents_home: temp.root().join("agents-home"),
            engine_state_dir: temp.root().join("engine-state"),
            result_dir: temp.root().join("engine-state/results"),
            profile: "web".to_string(),
            channel: "web-api".to_string(),
            patch_files: Vec::new(),
        }
    }

    fn default_policy() -> RulePolicy {
        let rules = parse_rules(DEFAULT_RULES_JSON).expect("default rules");
        RulePolicy::from_rules(&rules)
    }

    #[test]
    fn analyze_prompt_masks_pii_and_injects_context() {
        let temp = TempRoot::new("context");
        let root = temp.root();
        let record = worklog_records::create_record(
            root,
            &RecordDraft {
                title: Some("合成周例会记录".to_string()),
                body: "今天整理合成周报。联系人电话 13800138000，身份证 110101199001011234。请在 2026-12-20 前提交合成总结。".to_string(),
                category: Some("综合".to_string()),
                tags: vec!["合成".to_string(), "周报".to_string()],
                ..Default::default()
            },
            NOW,
            OFFSET,
        )
        .unwrap();
        let history = worklog_records::create_record(
            root,
            &RecordDraft {
                title: Some("合成周报历史记录".to_string()),
                record_date: Some("2026-11-30".to_string()),
                body: "上一周也整理了合成周报并归档。".to_string(),
                category: Some("综合".to_string()),
                tags: vec!["合成".to_string(), "周报".to_string()],
                ..Default::default()
            },
            NOW - 86_400.0,
            OFFSET,
        )
        .unwrap();
        let task = task_store::create_task(
            root,
            &task_store::TaskDraft {
                title: "推进合成周报".to_string(),
                initial_state: Some(task_store::STATE_NOT_STARTED.to_string()),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        let material = material_store::create_material(
            root,
            &material_store::MaterialDraft {
                title: "合成总结素材".to_string(),
                content: "合成周报总结素材".to_string(),
                material_type: material_store::TYPE_WORK_FACT.to_string(),
                source_type: material_store::SOURCE_WORK_RECORD.to_string(),
                source_id: record.id.clone(),
                source_quote: "今天整理合成周报".to_string(),
                confidence: Some(0.7),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();

        let analysis = worklog_record_analyze_with_engine(
            root,
            &default_policy(),
            &record.id,
            &engine_config(&temp),
        )
        .expect("analyze prompt");
        assert!(analysis.masked);
        assert_eq!(analysis.masked_id_card, 1);
        assert_eq!(analysis.masked_phone, 1);
        assert!(!analysis.prompt.contains("13800138000"));
        assert!(!analysis.prompt.contains("110101199001011234"));
        assert!(analysis.prompt.contains("138******00"));
        assert!(!analysis.user_input_text.contains("13800138000"));
        assert!(analysis.prompt.contains(&format!(
            "- id={} | 标题：推进合成周报 | 状态：待开始",
            task.id
        )));
        assert!(analysis.prompt.contains(&format!(
            "- id={} | 标题：合成总结素材 | 类型：{}",
            material.material_id, material.material_type
        )));
        assert!(analysis.prompt.contains(&format!("- id={} |", history.id)));
        assert!(analysis.prompt.contains("相关历史记录"));
    }

    #[test]
    fn analyze_prompt_rejects_redline_without_echoing_keyword() {
        let temp = TempRoot::new("redline");
        let mut value: serde_json::Value = serde_json::from_str(DEFAULT_RULES_JSON).unwrap();
        value["global"]["redline_keywords"] = serde_json::json!(["合成禁入词"]);
        let rules = parse_rules(&value.to_string()).unwrap();
        let policy = RulePolicy::from_rules(&rules);
        let record = worklog_records::create_record(
            temp.root(),
            &RecordDraft {
                title: Some("合成记录".to_string()),
                body: "这一段包含合成禁入词，不进入模型。".to_string(),
                ..Default::default()
            },
            NOW,
            OFFSET,
        )
        .unwrap();
        let err = worklog_record_analyze_with_engine(
            temp.root(),
            &policy,
            &record.id,
            &engine_config(&temp),
        )
        .unwrap_err();
        assert!(err.contains("红线"), "{err}");
        assert!(!err.contains("合成禁入词"), "错误信息不得回显命中词");
    }

    #[test]
    fn apply_chain_stages_verdicts_events_and_confirm() {
        let temp = TempRoot::new("apply");
        let root = temp.root();
        let record = worklog_records::create_record(
            root,
            &RecordDraft {
                title: Some("合成周报记录".to_string()),
                body: "今天整理合成周报。请在 2026-12-20 前提交合成总结。整理合成培训签到表并归档。".to_string(),
                category: Some("综合".to_string()),
                tags: vec!["合成".to_string(), "周报".to_string()],
                ..Default::default()
            },
            NOW,
            OFFSET,
        )
        .unwrap();
        let seed_record = worklog_records::create_record(
            root,
            &RecordDraft {
                title: Some("合成历史记录".to_string()),
                body: "已有合成培训签到表记录。".to_string(),
                ..Default::default()
            },
            NOW - 3_600.0,
            OFFSET,
        )
        .unwrap();
        let task = task_store::create_task(
            root,
            &task_store::TaskDraft {
                title: "推进合成周报".to_string(),
                initial_state: Some(task_store::STATE_NOT_STARTED.to_string()),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        let material = material_store::create_material(
            root,
            &material_store::MaterialDraft {
                title: "合成培训签到表".to_string(),
                content: "已有合成培训签到表记录".to_string(),
                material_type: material_store::TYPE_WORK_FACT.to_string(),
                source_type: material_store::SOURCE_WORK_RECORD.to_string(),
                source_id: seed_record.id.clone(),
                source_quote: "已有合成培训签到表记录".to_string(),
                confidence: Some(0.7),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        let result = serde_json::json!({
            "candidates": [
                {
                    "title": "整理合成周报",
                    "source_quote": "今天整理合成周报",
                    "category": null,
                    "due_date": null,
                    "note": null,
                    "confidence": 0.8,
                    "uncertainty": null,
                    "match_task_id": task.id,
                    "match_confidence": 0.9,
                    "match_reason": "同一事项",
                    "suggested_state": null,
                    "importance": "高",
                    "importance_reason": "本周评审要用"
                },
                {
                    "title": "提交合成总结",
                    "source_quote": "请在 2026-12-20 前提交合成总结",
                    "category": null,
                    "due_date": "2026-12-20",
                    "note": null,
                    "confidence": 0.4,
                    "uncertainty": "缺少负责人",
                    "match_task_id": null,
                    "match_confidence": null,
                    "match_reason": null,
                    "suggested_state": null,
                    "importance": null,
                    "importance_reason": null
                }
            ],
            "material_candidates": [
                {
                    "material_type": "工作事实",
                    "content": "将合成培训签到表归档入台账",
                    "source_quote": "整理合成培训签到表并归档",
                    "event_date": null,
                    "match_material_id": material.material_id,
                    "match_reason": "同一份素材的补充",
                    "knowledge_hints": ["合成", "周报"],
                    "confidence": 0.7
                }
            ]
        })
        .to_string();
        let applied =
            worklog_record_analyze_apply_impl(root, &record.id, &result, NOW).expect("apply chain");
        assert_eq!(applied.staged.len(), 2);
        assert_eq!(applied.material_staged.len(), 1);
        assert_eq!(applied.record.ai_analysis_status, AI_ANALYZED);
        let first = &applied.staged[0];
        let first_verdict = first.verdict.as_ref().expect("verdict");
        assert_eq!(first_verdict.schema, "omnidesk.verdict.v1");
        assert_eq!(first_verdict.conclusion, "pass");
        assert!(first_verdict
            .checks
            .iter()
            .any(|c| c.id == "quote_in_source" && c.pass));
        assert_eq!(first.match_task_id.as_deref(), Some(task.id.as_str()));
        assert_eq!(first.importance.as_deref(), Some("高"));
        let second = &applied.staged[1];
        assert_eq!(second.verdict.as_ref().unwrap().conclusion, "needs_review");
        assert_eq!(second.due_date.as_deref(), Some("2026-12-20"));
        assert_eq!(
            applied.material_staged[0].match_material_id.as_deref(),
            Some(material.material_id.as_str())
        );
        assert_eq!(applied.material_staged[0].status, MATERIAL_CANDIDATE_PENDING);
        assert_eq!(task_store::list_candidates(root).unwrap().items.len(), 2);
        assert_eq!(
            super::list_material_candidates(root).unwrap().items.len(),
            1
        );
        let events = event_log::recent(root, 50);
        assert_eq!(events.skipped_invalid, 0);
        let kinds: Vec<&str> = events.items.iter().map(|e| e.kind.as_str()).collect();
        assert!(kinds.contains(&"work_record.analyzed"), "{kinds:?}");
        assert_eq!(
            kinds
                .iter()
                .filter(|kind| **kind == "task_candidate.created")
                .count(),
            2
        );
        let confirmed = task_store::confirm_candidate(
            root,
            &first.id,
            &task_store::ConfirmEdits::default(),
            NOW + 60.0,
        )
        .expect("confirm candidate");
        assert_eq!(confirmed.title, "整理合成周报");
        assert_eq!(confirmed.source_record_id.as_deref(), Some(record.id.as_str()));
        assert_eq!(
            confirmed.importance_source.as_deref(),
            Some(task_store::IMPORTANCE_SOURCE_AI)
        );
    }

    #[test]
    fn apply_chain_rejects_bad_quote_without_touching_body() {
        let temp = TempRoot::new("bad-quote");
        let root = temp.root();
        let record = worklog_records::create_record(
            root,
            &RecordDraft {
                title: Some("合成周报记录".to_string()),
                body: "今天整理合成周报。".to_string(),
                ..Default::default()
            },
            NOW,
            OFFSET,
        )
        .unwrap();
        let result = serde_json::json!({
            "candidates": [
                {
                    "title": "整理合成周报",
                    "source_quote": "这句不在正文里",
                    "confidence": 0.8
                }
            ],
            "material_candidates": []
        })
        .to_string();
        let err = worklog_record_analyze_apply_impl(root, &record.id, &result, NOW).unwrap_err();
        assert!(err.contains("解析失败"), "{err}");
        let after = worklog_records::read_record(root, &record.id).unwrap();
        assert_eq!(after.ai_analysis_status, AI_FAILED);
        assert_eq!(after.body, record.body);
        assert_eq!(task_store::list_candidates(root).unwrap().items.len(), 0);
        assert_eq!(
            super::list_material_candidates(root).unwrap().items.len(),
            0
        );
        assert!(event_log::recent(root, 50).items.is_empty());
    }
}
