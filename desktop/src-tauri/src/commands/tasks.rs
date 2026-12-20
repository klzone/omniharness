//! 任务管理、候选审定、离线工作流、待确认写回与场景总览命令。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{Manager, State};

use crate::{
    action_gate,
    admission,
    artifact_open,
    engine_supervisor,
    event_log,
    flow_pack,
    model_routes,
    pending_writes,
    platform,
    priority_rules,
    profile_rules,
    route_classifier,
    scene_overview,
    settings,
    task_shell::{self, SaveArtifactRequest, UsageRecordInput},
    task_store,
};
use crate::host_runtime::{
    SharedHost,
    add_counts,
    authorize_selected_or_known_root,
    authorize_selected_path,
    gate_user_text,
    stop_engine,
    sync_model_overlay,
    with_call_gate,
    work_root,
};
use crate::project_store::ensure_project_exists;
use crate::commands::profiles::profile_asset_dir;

/// 列出已登记任务类型（含 reserved 边界，但只有 implemented 可执行）。
/// 任务保存回执（IPC 返回形状，lib.rs 对外 re-export）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct TaskSaved {
    pub task: task_store::Task,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}

/// 任务删除回执。
#[derive(Debug, Clone, serde::Serialize)]
pub struct TaskDeleted {
    pub id: String,
    pub path: String,
}

#[tauri::command(async)]
pub(crate) fn task_types() -> serde_json::Value {
    serde_json::json!({
        "shell_version": task_shell::SHELL_VERSION,
        "analysis_schema": task_shell::ANALYSIS_SCHEMA,
        "types": task_shell::task_types(),
    })
}

/// 返回编译期嵌入的合成样例（纯虚构数据）。
#[tauri::command(async)]
pub(crate) fn task_samples() -> serde_json::Value {
    serde_json::json!({ "samples": task_shell::samples() })
}

/// 返回解释阶段规则正文（只读展示，帮助使用者了解约束）。
#[tauri::command(async)]
pub(crate) fn task_explanation_rules() -> serde_json::Value {
    serde_json::json!({ "rules": task_shell::explanation_rules() })
}

/// 本地数据根信息（产物与使用记录的落盘位置）。
#[tauri::command(async)]
pub(crate) fn task_local_root_info(state: State<'_, SharedHost>) -> serde_json::Value {
    let host = state.lock().unwrap();
    let app_root = host.paths.root.display().to_string();
    let usage_path = host.paths.logs.join("usage.jsonl").display().to_string();
    let config_dir = host.paths.config.clone();
    let settings_path = settings::settings_path(&config_dir).display().to_string();
    match settings::effective_root(&config_dir) {
        Ok(eff) => serde_json::json!({
            "resolved": true,
            "artifact_root": eff.root.display().to_string(),
            "source": eff.source,
            "configured_root": eff.configured_root.as_ref().map(|p| p.display().to_string()),
            "env_override": eff.env_override.as_ref().map(|p| p.display().to_string()),
            "settings_path": settings_path,
            "usage_log": usage_path,
            "app_data_root": app_root,
            "error": null,
        }),
        Err(message) => serde_json::json!({
            "resolved": false,
            "artifact_root": null,
            "source": null,
            "configured_root": null,
            "env_override": null,
            "settings_path": settings_path,
            "usage_log": usage_path,
            "app_data_root": app_root,
            "error": message,
        }),
    }
}

/// 库根信息（OD-ARCH-086）：当前生效路径、来源、已保存选择。
/// 与成果目录分开读，避免一次命令失败同时抹掉两块状态。
#[tauri::command(async)]
pub(crate) fn task_library_root_info(state: State<'_, SharedHost>) -> serde_json::Value {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    match settings::effective_library_root(&config_dir) {
        Ok(eff) => serde_json::json!({
            "resolved": true,
            "library_root": eff.root.display().to_string(),
            "source": eff.source,
            "configured_root": eff.configured_root.as_ref().map(|p| p.display().to_string()),
            "env_override": eff.env_override.as_ref().map(|p| p.display().to_string()),
            "default_root": default_library_root_display(),
            "settings_path": settings::settings_path(&config_dir).display().to_string(),
            "error": null,
        }),
        Err(message) => serde_json::json!({
            "resolved": false,
            "library_root": null,
            "source": null,
            "configured_root": null,
            "env_override": null,
            "default_root": default_library_root_display(),
            "settings_path": settings::settings_path(&config_dir).display().to_string(),
            "error": message,
        }),
    }
}

fn default_library_root_display() -> Option<String> {
    platform::home_dir().map(|home| {
        home
            .join(task_shell::DEFAULT_LIBRARY_SUBDIR)
            .display()
            .to_string()
    })
}


pub(crate) fn task_create_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut draft: task_store::TaskDraft,
    now: f64,
) -> Result<TaskSaved, String> {
    let (title, counts) = gate_user_text(&draft.title, policy, "任务标题")?;
    draft.title = title;
    if let Some(project_id) = draft.project_id.as_deref() {
        ensure_project_exists(root, project_id)?;
    }
    let task = task_store::create_task(root, &draft, now)?;
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

pub(crate) fn task_update_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    id: &str,
    mut patch: task_store::TaskPatch,
    now: f64,
) -> Result<TaskSaved, String> {
    let mut counts = profile_rules::MaskCounts::default();
    if let Some(title) = patch.title.clone() {
        if !title.trim().is_empty() {
            let (masked, extra) = gate_user_text(&title, policy, "任务标题")?;
            add_counts(&mut counts, extra);
            patch.title = Some(masked);
        }
    }
    if let Some(project_id) = patch.project_id.as_deref() {
        ensure_project_exists(root, project_id)?;
    }
    let task = task_store::update_task(root, id, &patch, now)?;
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

pub(crate) fn task_transition_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    id: &str,
    to_state: &str,
    note: Option<String>,
    now: f64,
) -> Result<TaskSaved, String> {
    let mut counts = profile_rules::MaskCounts::default();
    let note = match note {
        Some(raw) => {
            let (masked, extra) = gate_user_text(&raw, policy, "状态备注")?;
            add_counts(&mut counts, extra);
            Some(masked)
        }
        None => None,
    };
    let task = task_store::transition_task(root, id, to_state, note.as_deref(), now)?;
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

pub(crate) fn task_append_progress_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    id: &str,
    text: &str,
    now: f64,
) -> Result<TaskSaved, String> {
    let (masked, counts) = gate_user_text(text, policy, "任务进展")?;
    let task = task_store::append_progress(root, id, &masked, now)?;
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

pub(crate) fn task_candidate_confirm_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    candidate_id: &str,
    mut edits: task_store::ConfirmEdits,
    now: f64,
) -> Result<TaskSaved, String> {
    let mut counts = profile_rules::MaskCounts::default();
    // 候选标题来自模型；确认落盘前同样要过红线与掩码，不能因为「用户没改」就跳过。
    let final_title = match edits.title.clone() {
        Some(title) => title,
        None => task_store::read_pending_candidate(root, candidate_id)?.title,
    };
    if !final_title.trim().is_empty() {
        let (masked, extra) = gate_user_text(&final_title, policy, "任务标题")?;
        add_counts(&mut counts, extra);
        edits.title = Some(masked);
    }
    if let Some(note) = edits.note.clone() {
        let (masked, extra) = gate_user_text(&note, policy, "确认备注")?;
        add_counts(&mut counts, extra);
        edits.note = Some(masked);
    }
    let task = task_store::confirm_candidate(root, candidate_id, &edits, now)?;
    // OD-HAR-202：候选确认与任务创建各记一条，交接可追溯。
    let _ = event_log::append(
        root,
        "task_candidate.confirmed",
        "user",
        ("task_candidate", candidate_id),
        &[("task", &task.id)],
        Some("confirmed"),
    );
    let _ = event_log::append(
        root,
        "task.confirmed",
        "user",
        ("task", &task.id),
        &[("task_candidate", candidate_id)],
        None,
    );
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

pub(crate) fn task_candidate_reject_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    candidate_id: &str,
    note: Option<String>,
    now: f64,
) -> Result<task_store::TaskCandidate, String> {
    let note = match note {
        Some(raw) => Some(gate_user_text(&raw, policy, "拒绝备注")?.0),
        None => None,
    };
    let candidate = task_store::reject_candidate(root, candidate_id, note.as_deref(), now)?;
    let _ = event_log::append(
        root,
        "task_candidate.rejected",
        "user",
        ("task_candidate", candidate_id),
        &[],
        Some("rejected"),
    );
    Ok(candidate)
}

/// OD-WT-604：写作需求解析准备。宿主过红线与掩码后组装提示词；
/// 模型调用仍由界面侧 submitTask 提交，本命令不写任何文件。

#[tauri::command(async)]
pub(crate) fn task_create(
    state: State<'_, SharedHost>,
    draft: task_store::TaskDraft,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    task_create_impl(&root, &policy, draft, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn task_read(state: State<'_, SharedHost>, id: String) -> Result<task_store::Task, String> {
    let root = work_root(&state)?;
    task_store::read_task(&root, &id)
}

#[tauri::command(async)]
pub(crate) fn task_update(
    state: State<'_, SharedHost>,
    id: String,
    patch: task_store::TaskPatch,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    task_update_impl(&root, &policy, &id, patch, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn task_transition(
    state: State<'_, SharedHost>,
    id: String,
    to_state: String,
    note: Option<String>,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    task_transition_impl(
        &root,
        &policy,
        &id,
        &to_state,
        note,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn task_append_progress(
    state: State<'_, SharedHost>,
    id: String,
    text: String,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    task_append_progress_impl(&root, &policy, &id, &text, task_shell::now_secs())
}

/// 用户调整重要性（OD-QS-405）：source 固定为 user，理由必填并过统一闸门。
#[tauri::command(async)]
pub(crate) fn task_set_importance(
    state: State<'_, SharedHost>,
    id: String,
    importance: String,
    reason: String,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let mut counts = profile_rules::MaskCounts::default();
    let (reason, extra) = gate_user_text(&reason, &policy, "重要性理由")?;
    add_counts(&mut counts, extra);
    let task = task_store::set_importance(
        &root,
        &id,
        &importance,
        task_store::IMPORTANCE_SOURCE_USER,
        Some(&reason),
        task_shell::now_secs(),
    )?;
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

/// 用户指定或清除象限。quadrant 为 None 表示回到规则派生。
#[tauri::command(async)]
pub(crate) fn task_set_quadrant(
    state: State<'_, SharedHost>,
    id: String,
    quadrant: Option<String>,
    reason: Option<String>,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let mut counts = profile_rules::MaskCounts::default();
    let reason = match reason {
        Some(text) => {
            let (masked, extra) = gate_user_text(&text, &policy, "象限调整理由")?;
            add_counts(&mut counts, extra);
            Some(masked)
        }
        None => None,
    };
    let task = task_store::set_quadrant_override(
        &root,
        &id,
        quadrant.as_deref(),
        reason.as_deref(),
        task_shell::now_secs(),
    )?;
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

/// 用户调整截止日期与性质。理由必填。
#[tauri::command(async)]
pub(crate) fn task_set_due(
    state: State<'_, SharedHost>,
    id: String,
    due_date: Option<String>,
    due_kind: String,
    reason: String,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let mut counts = profile_rules::MaskCounts::default();
    let (reason, extra) = gate_user_text(&reason, &policy, "截止调整理由")?;
    add_counts(&mut counts, extra);
    let task = task_store::set_due(
        &root,
        &id,
        due_date.as_deref(),
        &due_kind,
        &reason,
        task_shell::now_secs(),
    )?;
    Ok(TaskSaved {
        task,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

/// 用户补充预计耗时；None 表示清除。无自由文本入参。
#[tauri::command(async)]
pub(crate) fn task_set_estimated(
    state: State<'_, SharedHost>,
    id: String,
    minutes: Option<u32>,
) -> Result<task_store::Task, String> {
    let root = work_root(&state)?;
    task_store::set_estimated_minutes(&root, &id, minutes, task_shell::now_secs())
}

/// 用户设置前置任务；存在性、无环与不自依赖由存储层校验。
#[tauri::command(async)]
pub(crate) fn task_set_dependency(
    state: State<'_, SharedHost>,
    id: String,
    depends_on: Vec<String>,
) -> Result<task_store::Task, String> {
    let root = work_root(&state)?;
    task_store::set_depends_on(&root, &id, &depends_on, task_shell::now_secs())
}

/// 任务四象限视图（OD-QS-410）：只读派生，不落盘。
#[tauri::command(async)]
pub(crate) fn task_quadrant_views(
    state: State<'_, SharedHost>,
    utc_offset_minutes: Option<i32>,
) -> Result<Vec<priority_rules::QuadrantView>, String> {
    let root = work_root(&state)?;
    priority_rules::list_quadrant_views_at(
        &root,
        task_shell::now_secs(),
        utc_offset_minutes.unwrap_or(0),
    )
}

#[tauri::command(async)]
pub(crate) fn task_delete(state: State<'_, SharedHost>, id: String) -> Result<TaskDeleted, String> {
    let root = work_root(&state)?;
    let path = task_store::delete_task(&root, &id, task_shell::now_secs())?;
    Ok(TaskDeleted { id, path })
}

#[tauri::command(async)]
pub(crate) fn task_list(
    state: State<'_, SharedHost>,
    filter: task_store::TaskFilter,
) -> Result<task_store::TaskListing, String> {
    let root = work_root(&state)?;
    task_store::list_tasks(&root, &filter)
}

#[tauri::command(async)]
pub(crate) fn task_candidate_list(
    state: State<'_, SharedHost>,
) -> Result<task_store::CandidateListing, String> {
    let root = work_root(&state)?;
    task_store::list_candidates(&root)
}

#[tauri::command(async)]
pub(crate) fn task_candidate_confirm(
    state: State<'_, SharedHost>,
    candidate_id: String,
    edits: task_store::ConfirmEdits,
) -> Result<TaskSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    task_candidate_confirm_impl(
        &root,
        &policy,
        &candidate_id,
        edits,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn task_candidate_reject(
    state: State<'_, SharedHost>,
    candidate_id: String,
    note: Option<String>,
) -> Result<task_store::TaskCandidate, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    task_candidate_reject_impl(&root, &policy, &candidate_id, note, task_shell::now_secs())
}

/// 采纳关联建议：追加进展并双向回写；进展文本同样过红线与掩码。
#[tauri::command(async)]
pub(crate) fn task_candidate_link(
    state: State<'_, SharedHost>,
    candidate_id: String,
    progress_text: Option<String>,
    note: Option<String>,
) -> Result<task_store::LinkReport, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let progress = match progress_text {
        Some(raw) => Some(gate_user_text(&raw, &policy, "任务进展")?.0),
        None => None,
    };
    let note = match note {
        Some(raw) => Some(gate_user_text(&raw, &policy, "关联备注")?.0),
        None => None,
    };
    task_store::link_candidate(
        &root,
        &candidate_id,
        progress.as_deref(),
        note.as_deref(),
        task_shell::now_secs(),
    )
}

/// 拒绝关联建议：清空匹配字段，候选继续留在待审核。
#[tauri::command(async)]
pub(crate) fn task_candidate_dismiss_match(
    state: State<'_, SharedHost>,
    candidate_id: String,
) -> Result<task_store::TaskCandidate, String> {
    let root = work_root(&state)?;
    task_store::dismiss_match(&root, &candidate_id, task_shell::now_secs())
}

/// 保存新的库根。只影响之后的 @ 引用：不迁移、不覆盖、不删除旧文件。
#[tauri::command(async)]
pub(crate) fn task_set_library_root(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let authorized = authorize_selected_path(&path)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = settings::set_library_root(&paths, &authorized.display().to_string())?;
    Ok(serde_json::json!({
        "ok": true,
        "library_root": root.display().to_string(),
        "note": "仅影响之后的 @ 引用；既有文件不会移动、覆盖或删除。",
    }))
}

/// 保存工作记录根（OD-WR-315）。只影响之后新建的记录与任务。
#[tauri::command(async)]
pub(crate) fn task_set_working_root(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let authorized = authorize_selected_path(&path)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = settings::set_working_root(&paths, &authorized.display().to_string())?;
    Ok(serde_json::json!({
        "ok": true,
        "working_root": root.display().to_string(),
        "note": "仅影响之后新建的工作记录与任务；既有文件不会移动、覆盖或删除。",
    }))
}

/// 保存用户选择的成果目录。只影响之后新写入的成果：不迁移、不覆盖、不删除旧文件。
///
/// 校验顺序：绝对路径 → 仓库/DSH/应用数据根边界 → 创建目录 → 再次校验真实落点
/// → 一次性写入探针（写完即删）→ 原子替换设置文件。任一步失败都不写入设置。
#[tauri::command(async)]
pub(crate) fn task_set_artifact_root(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let authorized = authorize_selected_path(&path)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = settings::set_artifact_root(&paths, &authorized.display().to_string())?;
    Ok(serde_json::json!({
        "ok": true,
        "artifact_root": root.display().to_string(),
        "note": "仅影响之后新建的成果；既有文件不会移动、覆盖或删除。",
    }))
}


///
/// 只返回相对路径、文件名与修改时间，不读正文；调用方据此把生成文件做成
/// 可点击链接。时间窗来自消息的提交/结束时刻，避免把历史成果当成新产物。
#[tauri::command(async)]
pub(crate) fn task_list_generated_files(
    since_ms: u64,
    until_ms: u64,
) -> Result<serde_json::Value, String> {
    let root = task_shell::resolve_local_data_root()?;
    let since = since_ms as f64 / 1000.0;
    let until = until_ms as f64 / 1000.0 + 2.0;
    let items = artifact_open::list_recent_files(&root, since, until, 8)?;
    let rows: Vec<serde_json::Value> = items
        .into_iter()
        .map(|entry| {
            serde_json::json!({
                "relative_path": entry.relative_path,
                "file_name": entry.file_name,
                "modified_at": entry.modified_at,
            })
        })
        .collect();
    Ok(serde_json::json!({
        "root": root.display().to_string(),
        "items": rows,
    }))
}

/// 打开用户点击的成果文件（OD-UI-713）。
///
/// 用户明确点击对话里的文件链接时才会走到这里：只接受成果目录内的普通文件，
/// 用系统默认处理程序打开，不读取文件内容，也不接受调用方提供的命令。
#[tauri::command(async)]
pub(crate) fn task_open_local_file(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let (config_dir, app_root) = {
        let host = state.lock().unwrap();
        (host.paths.config.clone(), host.paths.root.clone())
    };
    let eff = settings::effective_root(&config_dir)?;
    task_shell::assert_local_root_allowed(&eff.root)?;
    task_shell::assert_outside_repo(&eff.root)?;
    let export_root = app_root.join("exports").join("写作");
    let opened = artifact_open::open_in_roots(&[eff.root, export_root], &path)?;
    Ok(serde_json::json!({
        "ok": true,
        "opened": opened.display().to_string(),
    }))
}

/// 在系统文件管理器中打开当前成果目录（只读入口）。
///
/// 不拼接 shell 命令：只执行固定的 `xdg-open` / `gio open`，目录作为单独参数传入，
/// 且必须通过与保存同一条边界校验。找不到可用的打开器时如实返回错误。
#[tauri::command(async)]
pub(crate) fn task_open_artifact_root(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let eff = settings::effective_root(&config_dir)?;
    task_shell::assert_local_root_allowed(&eff.root)?;
    task_shell::assert_outside_repo(&eff.root)?;
    if !eff.root.is_dir() {
        return Err(format!(
            "成果目录尚不存在：{}（保存第一份成果后会自动创建）",
            eff.root.display()
        ));
    }
    platform::open_target(&eff.root).map_err(|e| format!("无法打开目录（{}）", e))?;
    Ok(serde_json::json!({ "ok": true, "opened": eff.root.display().to_string() }))
}

/// 在系统默认浏览器里打开正文中的 http(s) 链接（OD-ARCH-081）。

///
/// **异步执行（OD-ARCH-041）：** 列出候选同样要起 node 进程（~1-2 秒）；
/// 同步执行会占住主线程，把场景切换卡成整页无响应。改成 async 后不阻塞界面。
#[tauri::command]
pub(crate) async fn task_list_model_routes(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    // OD-ARCH-041：同 engine_admission_status——异步命令用 AppHandle 取状态。
    let app_root = {
        let host = app.state::<SharedHost>();
        let host = host.lock().unwrap();
        host.paths.root.clone()
    };
    let config = engine_supervisor::EngineConfig::from_env(&app_root)?;
    // 与启动路径同口径：模型下拉可能比引擎更早被打开（OD-ARCH-137）。
    config.seed_profile_if_missing()?;
    let profiles = model_routes::discover_profiles(&config.dsh_home, &config.profile);
    let mut result = model_routes::list_routes(&config, &profiles)?;
    if let Some(obj) = result.as_object_mut() {
        obj.insert(
            "engine_profile".to_string(),
            serde_json::Value::String(config.profile.clone()),
        );
        obj.insert(
            "overlay".to_string(),
            serde_json::Value::String(
                model_routes::overlay_path(&app_root).display().to_string(),
            ),
        );
    }
    Ok(result)
}

/// 选定模型：把该 Profile 的 provider 配置 + 选中的模型写成 OmniDesk 自己的覆盖文件，
/// 然后停掉引擎（下次任务按新路由重启）并重新判定端点。
///
/// 只写 OmniDesk 数据根下的那一个文件（只含非机密字段），**不碰用户的 DSH Profile**；
/// key 仍由共享凭据服务按 provider 的 `apiKeyEnv` 提供。
#[tauri::command(async)]
pub(crate) fn task_set_model_route(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    source_profile: String,
    provider: String,
    model: String,
    reasoning_effort: Option<String>,
) -> Result<serde_json::Value, String> {
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    let config = engine_supervisor::EngineConfig::from_env(&app_root)?;
    // 首次选模型时 dsh-home 可能还没初始化，先按包内 seed 补齐（OD-ARCH-137）。
    config.seed_profile_if_missing()?;
    let overlay = model_routes::overlay_path(&app_root);
    // OD-ARCH-048：web-api 通道的模型目录按 provider 列模型，provider 未必定义在
    // 引擎 Profile 里（它可能来自共享凭据层的另一个 Profile）。先试指定 Profile，
    // 只有「该 Profile 没有这个 provider」时才依次尝试其余已知 Profile；
    // 其它错误原样返回，不做猜测性回退。
    let mut candidates = vec![source_profile.clone()];
    for profile in model_routes::discover_profiles(&config.dsh_home, &config.profile) {
        if !candidates.contains(&profile) {
            candidates.push(profile);
        }
    }
    let mut written = None;
    let mut last_error = String::new();
    for candidate in &candidates {
        match model_routes::select_route(
            &config,
            &overlay,
            candidate,
            &provider,
            &model,
            reasoning_effort.as_deref(),
        ) {
            Ok(value) => {
                written = Some(value);
                break;
            }
            Err(message) => {
                let provider_missing = message.contains("没有这个 provider")
                    || message.contains("provider_not_found");
                if !provider_missing {
                    return Err(message);
                }
                last_error = message;
            }
        }
    }
    let written = written.ok_or_else(|| {
        if last_error.is_empty() {
            "没有可写入该模型的 Profile。".to_string()
        } else {
            format!("{}（已尝试 Profile：{}）", last_error, candidates.join(", "))
        }
    })?;

    // 覆盖文件刚写入：先让 supervisor 与事实快照看到它，再停引擎。
    sync_model_overlay(&app, state.inner(), &app_root);

    // 引擎已在跑时旧路由仍在生效：先停掉它，下次任务会按新覆盖文件重启。
    let lifecycle = {
        let host = state.lock().unwrap();
        Arc::clone(&host.lifecycle)
    };
    let change = lifecycle.begin_change();
    match stop_engine(state.inner(), Duration::from_secs(10)) {
        Ok(_) => {
            change.succeed();
        }
        Err(message) => {
            change.fail(message.clone());
            return Err(format!(
                "模型路由已写入，但未能确认引擎停止（{}）；请到设置页手动停止引擎后再试。",
                message
            ));
        }
    }

    // 用新的覆盖文件重新判定端点（配置里已包含该覆盖）。
    let config = engine_supervisor::EngineConfig::from_env(&app_root)?;
    let facts = route_classifier::classify(&config)?;
    Ok(serde_json::json!({
        "ok": true,
        "written": written,
        "route": facts,
        "note": "已切换模型路由：引擎与端点判定现在用同一份路由（OmniDesk 数据根下的覆盖文件，只含非机密字段）。",
    }))
}

/// 改为跟随 DSH 设置（OD-ARCH-050）。
///
/// 归档 OmniDesk 自己的模型覆盖文件（**不删除**，改名留在原地便于回滚），停掉引擎；
/// 下次任务按 DSH Profile 里配置的 provider 与默认模型启动。
#[tauri::command(async)]
pub(crate) fn task_clear_model_route(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
) -> Result<serde_json::Value, String> {
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    let overlay = model_routes::overlay_path(&app_root);
    let archived = if overlay.is_file() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let target = overlay.with_file_name(format!("omnidesk-model.yml.bak-{}", stamp));
        std::fs::rename(&overlay, &target)
            .map_err(|e| format!("归档模型覆盖文件失败（{}）：{}", overlay.display(), e))?;
        if let Some(dir) = overlay.parent() {
            crate::store_util::prune_timestamped_backups(dir, "omnidesk-model.yml", 3);
        }
        Some(target)
    } else {
        None
    };

    // 覆盖文件已归档：先让 supervisor 与事实快照去掉这个补丁，再停引擎。
    sync_model_overlay(&app, state.inner(), &app_root);

    // 引擎已在跑时仍按旧覆盖文件启动：停掉它，下次任务按 DSH 配置重启。
    let lifecycle = {
        let host = state.lock().unwrap();
        Arc::clone(&host.lifecycle)
    };
    let change = lifecycle.begin_change();
    match stop_engine(state.inner(), Duration::from_secs(10)) {
        Ok(_) => change.succeed(),
        Err(message) => {
            change.fail(message.clone());
            return Err(format!(
                "已改为跟随 DSH 设置，但未能确认引擎停止（{}）；请到设置页手动停止引擎后再试。",
                message
            ));
        }
    }

    let note = match &archived {
        Some(path) => format!(
            "已改为跟随 DSH 设置：OmniDesk 的模型覆盖文件已归档到 {}，下次任务将使用 DSH 里配置的 provider 与默认模型。",
            path.display()
        ),
        None => "当前已经是跟随 DSH 设置（没有 OmniDesk 覆盖文件）。".to_string(),
    };
    Ok(serde_json::json!({
        "ok": true,
        "archived": archived.map(|p| p.display().to_string()),
        "note": note,
    }))
}

/// 读取（必要时首次创建）离线流程包。
///
/// 不创建模型会话、不启动引擎；只读一个仓库外的纯文本 JSON。
#[tauri::command(async)]
pub(crate) fn offline_flow_pack(state: State<'_, SharedHost>) -> serde_json::Value {
    let config = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    match flow_pack::load_pack(&config) {
        Ok(loaded) => serde_json::json!({
            "ok": true,
            "pack": loaded.pack,
            "path": loaded.path,
            "created": loaded.created,
            "error": null,
        }),
        Err(message) => serde_json::json!({
            "ok": false,
            "pack": null,
            "path": flow_pack::pack_path(&config).display().to_string(),
            "created": false,
            "error": message,
        }),
    }
}

/// 幂等准备引擎任务的隔离工作目录，并返回其绝对路径。
///
/// 目录取「本地数据根」（与产物落点同一处，边界校验完全一致，界面阶段 5 已展示该路径），
/// 因此不引入用户看不见的新目录。引擎要求工作目录已存在且可解析，这是调用引擎前的必要一步；
/// 只创建空目录本身，不写入内容，也不新增任何下发给引擎的环境变量。
#[tauri::command(async)]
pub(crate) fn task_prepare_workspace_dir(state: State<'_, SharedHost>) -> Result<serde_json::Value, serde_json::Value> {
    // 先准入、后创建目录：拒绝时不得有任何文件系统副作用。
    // OD-ARCH-023：准入与目录创建在生命周期守卫内完成，权限变更无法插入。
    with_call_gate(state.inner(), admission::WORKSPACE_REFUSAL_MESSAGE, |_grant| {
        prepare_workspace_dir()
    })
}

/// 准入通过后创建并返回隔离工作目录。
///
/// 目录取「本地数据根」（与产物落点同一处，边界校验完全一致，界面阶段 5 已展示该路径），
/// 因此不引入用户看不见的新目录。引擎要求工作目录已存在且可解析，这是调用引擎前的必要一步；
/// 只创建空目录本身，不写入内容，也不新增任何下发给引擎的环境变量。
fn prepare_workspace_dir() -> Result<serde_json::Value, serde_json::Value> {
    match task_shell::prepare_local_data_root() {
        Ok(root) => Ok(serde_json::json!({
            "ok": true,
            "workspace_dir": root.display().to_string(),
            "error": null,
        })),
        Err(message) => Ok(serde_json::json!({
            "ok": false,
            "workspace_dir": null,
            "error": message,
        })),
    }
}

/// 解析引擎提交时使用的工作目录。
///
/// 显式传入非空白路径时原样返回，行为与旧调用方一致；缺省或空白时复用
/// task_shell::prepare_local_data_root()，与 task_prepare_workspace_dir
/// 使用同一套数据根目录与边界校验。准备失败直接映射为宿主拒绝错误，调用方
/// 在触达引擎之前返回，因此不会产生引擎侧半途状态。
pub(crate) fn resolve_submit_workspace_dir<F>(
    workspace_dir: Option<&str>,
    prepare: F,
) -> Result<String, serde_json::Value>
where
    F: FnOnce() -> Result<std::path::PathBuf, String>,
{
    if let Some(dir) = workspace_dir {
        if !dir.trim().is_empty() {
            return Ok(dir.to_string());
        }
    }
    prepare()
        .map(|root| root.display().to_string())
        .map_err(|message| {
            serde_json::json!({
                "engine_error_code": "workspace_unavailable",
                "message": format!("准备引擎工作目录失败，已拒绝提交：{message}"),
                "detail": {
                    "reason": "workspace_unavailable",
                    "enforced_by": "host",
                },
            })
        })
}

/// 运行确定性统计（本地代码，不联网、不调用模型）。
///
/// 返回统计结果与红线扫描命中；两者都**不回显命中原文**。
///
/// 先过统一输入闸门：命中红线扫描时不返回统计结果（与解释提示词、保存入口同一道闸门）。
/// 扫描为启发式，仅降低误贴概率，不构成合规判断或完整个人信息检测。
#[tauri::command(async)]
pub(crate) fn task_run_analysis(state: State<'_, SharedHost>, input_text: String) -> serde_json::Value {
    // OD-ARCH-068：规则损坏时整次拒绝，不静默按纯净底座计算。
    let policy = match current_rule_policy(&state) {
        Ok(policy) => policy,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "result": null,
                "red_line_hits": [],
                "error": message,
            })
        }
    };
    let hits = task_shell::red_line_scan_with(&input_text, &policy);
    match task_shell::analyze_input_with(&input_text, &policy) {
        Ok(result) => serde_json::json!({
            "ok": true,
            "result": result,
            "red_line_hits": hits,
            "error": null,
        }),
        Err(message) => serde_json::json!({
            "ok": false,
            "result": null,
            "red_line_hits": hits,
            "error": message,
        }),
    }
}

/// 构造模型解释提示词。内含**冻结统计块**，并在本地复核指纹。
#[tauri::command(async)]
pub(crate) fn task_explanation_prompt(
    state: State<'_, SharedHost>,
    task_type: String,
    input_text: String,
    fingerprint: String,
) -> Result<serde_json::Value, String> {
    let policy = current_rule_policy(&state)?;
    task_shell::build_explanation_prompt_with(&task_type, &input_text, &fingerprint, &policy)
        .map(|prompt| serde_json::json!({ "prompt": prompt }))
}

/// 保存产物到仓库外本地数据目录（不覆盖已有文件）。
#[tauri::command(async)]
pub(crate) fn task_save_artifact(
    state: State<'_, SharedHost>,
    request: SaveArtifactRequest,
) -> Result<serde_json::Value, String> {
    let now = task_shell::now_secs();
    let policy = current_rule_policy(&state)?;
    task_shell::save_artifact_with(&request, now, &policy)
        .map(|receipt| serde_json::json!(receipt))
}

/// 追加一条轻量使用记录（不含输入输出、不含自由文本）。
#[tauri::command(async)]
pub(crate) fn task_usage_record(
    state: State<'_, SharedHost>,
    input: UsageRecordInput,
) -> Result<serde_json::Value, String> {
    let path = {
        let host = state.lock().unwrap();
        host.paths.logs.join("usage.jsonl")
    };
    let record = task_shell::build_usage_record(&input, task_shell::now_secs())?;
    task_shell::append_usage_record(&path, &record)?;
    serde_json::to_value(record).map_err(|e| e.to_string())
}

/// 查看使用记录（本地可读、可删）。
#[tauri::command(async)]
pub(crate) fn task_usage_view(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let path = {
        let host = state.lock().unwrap();
        host.paths.logs.join("usage.jsonl")
    };
    task_shell::read_usage_records(&path).and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
}

/// 删除单条使用记录。
#[tauri::command(async)]
pub(crate) fn task_usage_delete(state: State<'_, SharedHost>, record_id: String) -> Result<serde_json::Value, String> {
    let path = {
        let host = state.lock().unwrap();
        host.paths.logs.join("usage.jsonl")
    };
    task_shell::delete_usage_record(&path, &record_id)
        .map(|deleted| serde_json::json!({ "deleted": deleted }))
}

/// 清空全部使用记录。
#[tauri::command(async)]
pub(crate) fn task_usage_clear(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let path = {
        let host = state.lock().unwrap();
        host.paths.logs.join("usage.jsonl")
    };
    task_shell::clear_usage_records(&path).map(|had_file| serde_json::json!({ "cleared": had_file }))
}

// ---------------------------------------------------------------------------
// 离线工作场景（合成数据，不调用模型）
//
// 三个场景只做确定性校验、统计和 Markdown 渲染。模型撰写步骤一律返回
//「受准入阻塞、未验证」，不得在 UI 上被表述成已生成。
// ---------------------------------------------------------------------------

/// 编译期嵌入的纯虚拟流程样例。
#[tauri::command(async)]
pub(crate) fn workflow_samples() -> serde_json::Value {
    serde_json::json!({
        "samples": [
            {
                "sample_id": "weekly-basic",
                "title": "合成样例 · 一周事项记录",
                "note": "四条虚构事项，含 done / pending / blocked；无真实人员与机构。",
                "content": include_str!("../../../../samples/workflows/synthetic-weekly.txt"),
            },
            {
                "sample_id": "writing-basic",
                "title": "合成样例 · 一般文案要素",
                "note": "虚构目的、受众、要求与事实；不含真实单位与人员，且不提供效率数据。",
                "content": include_str!("../../../../samples/workflows/synthetic-writing.txt"),
            },
            {
                "sample_id": "project-basic",
                "title": "合成样例 · 项目跟进清单",
                "note": "四条虚构事项，负责人只用 P1/P2/P3 代号；含逾期与受阻项。",
                "content": include_str!("../../../../samples/workflows/synthetic-project.txt"),
            },
        ]
    })
}

/// 读取当前流程包；失败时命令必须整次拒绝，不得悄悄用默认文案冒充成功。
pub(crate) fn current_flow_pack(state: &State<'_, SharedHost>) -> Result<flow_pack::LoadedPack, String> {
    let config = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    flow_pack::load_pack(&config)
}

/// 当前生效的 Profile 规则策略（OD-ARCH-068）。
///
/// 文件不存在 → 纯净底座；文件损坏 → 明确报错，由调用方整次拒绝。
pub(crate) fn current_rule_policy(state: &State<'_, SharedHost>) -> Result<profile_rules::RulePolicy, String> {
    let view = profile_rules::load_rules(&profile_asset_dir(state));
    if let Some(error) = view.error {
        return Err(format!(
            "Profile 规则文件无法读取，已拒绝本次操作：{}。请到设置 →「规则资产」修正或恢复默认。",
            error
        ));
    }
    Ok(match view.rules.as_ref() {
        Some(rules) => profile_rules::RulePolicy::from_rules(rules),
        None => profile_rules::RulePolicy::clean(),
    })
}

fn pack_refusal(message: String) -> serde_json::Value {
    serde_json::json!({
        "ok": false,
        "pack_error": true,
        "model_step": task_shell::MODEL_STEP_BLOCKED,
        "error": message,
    })
}

/// 周记录 → 周报（本地确定性汇总）。
#[tauri::command(async)]
pub(crate) fn task_weekly_summary(state: State<'_, SharedHost>, input_text: String) -> serde_json::Value {
    let loaded = match current_flow_pack(&state) {
        Ok(loaded) => loaded,
        Err(message) => return pack_refusal(message),
    };
    let policy = match current_rule_policy(&state) {
        Ok(policy) => policy,
        Err(message) => return pack_refusal(message),
    };
    serde_json::to_value(task_shell::weekly_flow_with_policy(
        &input_text,
        &loaded.pack,
        &policy,
    ))
    .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": format!("序列化结果失败：{}", e) }))
}

/// 一般文案 → 结构建议（缺信息时只列待确认，不强行套模板）。
#[tauri::command(async)]
pub(crate) fn task_writing_plan(
    state: State<'_, SharedHost>,
    purpose: String,
    audience: String,
    requirements: String,
    facts: String,
) -> serde_json::Value {
    let loaded = match current_flow_pack(&state) {
        Ok(loaded) => loaded,
        Err(message) => return pack_refusal(message),
    };
    let policy = match current_rule_policy(&state) {
        Ok(policy) => policy,
        Err(message) => return pack_refusal(message),
    };
    serde_json::to_value(task_shell::writing_flow_with_policy(
        &purpose,
        &audience,
        &requirements,
        &facts,
        &loaded.pack,
        &policy,
    ))
    .unwrap_or_else(|e| {
        serde_json::json!({ "ok": false, "error": format!("序列化结果失败：{}", e) })
    })
}

/// 项目跟进 → 汇总（含逾期判定；today 留空用 UTC 当天）。
#[tauri::command(async)]
pub(crate) fn task_project_summary(
    state: State<'_, SharedHost>,
    input_text: String,
    today: Option<String>,
) -> serde_json::Value {
    let loaded = match current_flow_pack(&state) {
        Ok(loaded) => loaded,
        Err(message) => return pack_refusal(message),
    };
    let policy = match current_rule_policy(&state) {
        Ok(policy) => policy,
        Err(message) => return pack_refusal(message),
    };
    serde_json::to_value(task_shell::project_flow_with_policy(
        &input_text,
        today.as_deref(),
        &loaded.pack,
        &policy,
    ))
    .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": format!("序列化结果失败：{}", e) }))
}

/// 保存离线场景成果（不覆盖已有文件，必须人工确认）。
#[tauri::command(async)]
pub(crate) fn task_save_offline(request: task_shell::SaveOfflineRequest) -> Result<serde_json::Value, String> {
    task_shell::save_offline_artifact(&request, task_shell::now_secs())
        .map(|receipt| serde_json::json!(receipt))
}

/// 列出已保存的离线成果（只读元数据，仓库外数据根）。
#[tauri::command(async)]
pub(crate) fn task_list_offline_artifacts(
    include_subdirs: Option<bool>,
) -> Result<serde_json::Value, String> {
    task_shell::list_offline_artifacts_with(include_subdirs.unwrap_or(false))
        .map(|items| serde_json::json!({ "items": items }))
}

/// 重新打开一条已保存的离线成果（只读，不修改原文件）。
#[tauri::command(async)]
pub(crate) fn task_read_offline_artifact(file_name: String) -> Result<serde_json::Value, String> {
    task_shell::read_offline_artifact(&file_name)
        .map(|item| serde_json::json!(item))
}


/// 只读读取用户**明确给出路径**的一个材料文件（OD-ARCH-026）。
///
/// 一次一个文件，不列目录、不递归、不解析数据库；绝对路径、普通文件、
/// 扩展名白名单、大小上限与 UTF-8 全部由 task_shell::read_material 强制。
#[tauri::command(async)]
pub(crate) fn task_read_material(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let authorized = authorize_selected_or_known_root(&state, &path)?;
    task_shell::read_material(&authorized.display().to_string())
        .map(|item| serde_json::json!(item))
}

// ---------------------------------------------------------------------------
// 对话附件与 @ 引用（OD-ARCH-077 S1）
//
// 只允许两个来源根：当前成果根与库根（OD-ARCH-086）。根路径由宿主解析并校验，
// 不接受前端指定根；列表有上限，读取复用 read_material 的全部校验。
// ---------------------------------------------------------------------------

/// 当前允许引用的来源根（成果根 + 库根），不存在的不列出。
#[tauri::command(async)]
pub(crate) fn task_reference_roots(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let artifact_root = settings::effective_root(&config_dir)?.root;
    let library = settings::effective_library_root(&config_dir).ok().map(|e| e.root);
    let mut roots = vec![serde_json::json!({
        "kind": "artifacts",
        "label": "成果目录",
        "path": artifact_root.display().to_string(),
        "exists": artifact_root.is_dir(),
    })];
    if let Some(library) = library {
        if library != artifact_root {
            roots.push(serde_json::json!({
                "kind": "library",
                "label": "库根",
                "path": library.display().to_string(),
                "exists": library.is_dir(),
            }));
        }
    }
    Ok(serde_json::json!({ "roots": roots }))
}

/// 列出可引用文件（只读；有界遍历，不创建目录）。
#[tauri::command(async)]
pub(crate) fn task_list_references(
    state: State<'_, SharedHost>,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let artifact_root = settings::effective_root(&config_dir)?.root;
    let library_root = settings::effective_library_root(&config_dir)?.root;
    let roots = task_shell::reference_roots(&artifact_root, Some(&library_root));
    let items = task_shell::list_reference_files(
        &roots,
        query.as_deref(),
        limit.unwrap_or(60),
    )?;
    Ok(serde_json::json!({
        "items": items,
        "limit": task_shell::REFERENCE_LIST_LIMIT,
        "roots": roots.iter().map(|p| p.display().to_string()).collect::<Vec<_>>(),
    }))
}

/// 读取一个被引用的附件正文与来源事实；越界路径由宿主拒绝。
#[tauri::command(async)]
pub(crate) fn task_read_reference(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let artifact_root = settings::effective_root(&config_dir)?.root;
    let library_root = settings::effective_library_root(&config_dir)?.root;
    let roots = task_shell::reference_roots(&artifact_root, Some(&library_root));
    task_shell::read_reference_material(&path, &roots).map(|item| serde_json::json!(item))
}

/// 读取用户通过**系统文件选择框**显式挑出的附件（OD-ARCH-078 S1）。
///
/// 与 `task_read_reference` 的区别只在来源范围：这里不要求落在成果根或知识库内，
/// 因为文件是用户在文件框里亲手选的（桌面、下载目录等都合法）。
/// 禁区（DSH / agent / 仓库）、普通文件、大小上限、真实 UTF-8 文本仍由
/// `task_shell::read_attachment` 强制；二进制一律如实报错，不生成假摘要。
#[tauri::command(async)]
pub(crate) fn task_read_attachment(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let authorized = authorize_selected_or_known_root(&state, &path)?;
    task_shell::read_attachment(&authorized.display().to_string())
        .map(|item| serde_json::json!(item))
}

// ---------------------------------------------------------------------------
// 待确认写操作（OD-ARCH-046 写确认制）
//
// 模型 / 定时任务想写文件时，先由前端提交一条“待确认记录”（含动作摘要、影响范围
// 与完整待写正文）。宿主把它存到应用数据根，**不写成果文件**。
// 用户在确认卡片上点“确认”后，宿主重新从磁盘读取该记录、校验未过期未消费、
// 正文与记录一致，才真正落盘；写失败则保留 pending 状态，不会标成成功。
//
// 不做“前端说已确认就放行”：校验只认磁盘上的记录。
// ---------------------------------------------------------------------------

/// 同一时刻只允许一个确认动作在执行，避免双击/重放把同一条记录写两次。
static PENDING_CONFIRM_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn pending_write_dir(state: &State<'_, SharedHost>) -> std::path::PathBuf {
    let host = state.lock().unwrap();
    pending_writes::dir(&host.paths.engine_state)
}

/// 待确认记录目录与审计目录。两者都在引擎状态根下，但用途不同。
fn pending_write_paths(
    state: &State<'_, SharedHost>,
) -> (std::path::PathBuf, std::path::PathBuf) {
    let host = state.lock().unwrap();
    (
        pending_writes::dir(&host.paths.engine_state),
        host.paths.engine_state.clone(),
    )
}

/// 场景状态汇总（OD-ARCH-060 S1/S5）。
///
/// 只读取宿主机自己落盘的两类元数据：待确认写入记录（不含正文）与成果目录列表
/// （只有路径、大小、时间）。不读成果正文、不调模型、不写任何文件。
/// 传入 `scenarios` 时只算这几项；缺省时算三个已知场景。
#[tauri::command(async)]
pub(crate) fn scene_overview(
    state: State<'_, SharedHost>,
    scenarios: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    let now = task_shell::now_secs();
    let dir = pending_write_dir(&state);
    let (records, broken) = pending_writes::list(&dir, now)?;
    let views: Vec<pending_writes::PendingWriteView> =
        records.iter().map(|r| r.view(now)).collect();
    // 成果列表读失败时不能当作「零成果」：如实报错，让界面去显示未知。
    let artifacts = task_shell::list_offline_artifacts_with(true)?;
    let wanted: Vec<String> = scenarios.unwrap_or_else(|| {
        vec![
            "weekly_report".to_string(),
            "material_writing".to_string(),
            "project_management".to_string(),
        ]
    });
    let items: Vec<scene_overview::SceneOverview> = wanted
        .iter()
        .map(|s| {
            let mut one = scene_overview::summarize(s, &views, &artifacts, now);
            one.pending_broken = broken;
            one
        })
        .collect();
    Ok(serde_json::json!({
        "ok": true,
        "now": now,
        "items": items,
    }))
}

/// 登记一条待确认写操作。只有模型 / 定时来源可以登记；人工保存不走这里。
#[tauri::command(async)]
pub(crate) fn pending_write_create(
    state: State<'_, SharedHost>,
    request: pending_writes::CreatePendingWrite,
) -> Result<serde_json::Value, String> {
    let (dir, engine_state) = pending_write_paths(&state);
    let now = task_shell::now_secs();
    match action_gate::authorize_model_write(&dir, &request, now, Some(&engine_state)) {
        action_gate::Decision::Allow(record)
        | action_gate::Decision::NeedConfirm {
            permit: record, ..
        } => Ok(serde_json::json!(record.view(now))),
        action_gate::Decision::Deny { message, .. } => Err(message),
    }
}

/// 列出待确认记录（新的在前）。损坏的记录只计数，不伪造内容。
#[tauri::command(async)]
pub(crate) fn pending_write_list(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let dir = pending_write_dir(&state);
    let now = task_shell::now_secs();
    let (records, broken) = pending_writes::list(&dir, now)?;
    let items: Vec<pending_writes::PendingWriteView> =
        records.iter().map(|record| record.view(now)).collect();
    Ok(serde_json::json!({ "items": items, "broken": broken }))
}

/// 用户确认后执行写入：记录 → 校验 → 落盘 → 标记已消费。
#[tauri::command(async)]
pub(crate) fn pending_write_confirm(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<serde_json::Value, String> {
    let _guard = PENDING_CONFIRM_LOCK
        .lock()
        .map_err(|_| "确认通道不可用（锁已损坏），未执行写入。".to_string())?;
    let (dir, engine_state) = pending_write_paths(&state);
    let now = task_shell::now_secs();
    // 先载入以拿到登记时的正文；随后用同一份正文回校验，任何前端改动都会被拒。
    let validated = match action_gate::authorize_confirmed_write(
        &dir,
        &id,
        now,
        Some(&engine_state),
    ) {
        action_gate::Decision::Allow(record) => record,
        action_gate::Decision::Deny { message, .. } => return Err(message),
        action_gate::Decision::NeedConfirm { .. } => {
            return Err("确认动作不应返回待确认。".to_string())
        }
    };
    let request = task_shell::SaveOfflineRequest::from_record(&validated);
    // 写失败时保持 pending：调用方能看到错误，也能重试或放弃。
    let receipt = task_shell::save_offline_artifact(&request, now)?;
    let settled = pending_writes::mark_resolved(&dir, &id, "consumed", task_shell::now_secs())?;
    Ok(serde_json::json!({
        "ok": true,
        "id": settled.id,
        "status": settled.status,
        "path": receipt.path,
        "bytes": receipt.bytes,
        "written_at": receipt.written_at,
    }))
}

/// 放弃一条待确认写操作：只改记录状态，不产生任何成果文件。
#[tauri::command(async)]
pub(crate) fn pending_write_reject(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<serde_json::Value, String> {
    let dir = pending_write_dir(&state);
    let settled =
        pending_writes::mark_resolved(&dir, &id, "rejected", task_shell::now_secs())?;
    Ok(serde_json::json!({ "ok": true, "id": settled.id, "status": settled.status }))
}

