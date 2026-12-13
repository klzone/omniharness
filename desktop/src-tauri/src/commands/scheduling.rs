//! 排程、工作时间配置与应用运行期调度命令（OD-QS-406 / OD-QS-409 / OD-ARCH-046）。

use tauri::State;

use crate::{
    availability,
    priority_rules,
    schedule_store,
    scheduler,
    scheduling,
    task_shell,
    task_store,
};
use crate::host_runtime::{
    SharedHost,
    gate_user_text,
    work_root,
};
use crate::commands::tasks::{
    current_flow_pack,
    current_rule_policy,
};

// ---------------------------------------------------------------------------
// 工作时间配置（OD-QS-406）
// ---------------------------------------------------------------------------

/// 读取工作时间配置（OD-QS-406）。没有文件时返回默认值且不写盘。
#[tauri::command(async)]
pub(crate) fn availability_get(
    state: State<'_, SharedHost>,
) -> Result<availability::AvailabilityConfig, String> {
    let work = work_root(&state)?;
    availability::load(&work)
}

/// 保存工作时间配置。先校验后原子替换，失败时旧文件保持不变。
#[tauri::command(async)]
pub(crate) fn availability_set(
    state: State<'_, SharedHost>,
    mut config: availability::AvailabilityConfig,
) -> Result<availability::AvailabilityConfig, String> {
    let work = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    for block in config.unavailable.iter_mut() {
        let (masked, _counts) = gate_user_text(&block.reason, &policy, "不可用原因")?;
        block.reason = masked;
    }
    availability::save(&work, config)
}

// ---------------------------------------------------------------------------
// 排程建议与管理（OD-QS-409）
// ---------------------------------------------------------------------------

#[derive(Debug, serde::Serialize)]
pub struct ScheduleGenerateReport {
    pub created: Vec<schedule_store::ScheduleEntry>,
    pub expired: Vec<String>,
    pub conflicts: Vec<scheduling::SchedulingConflict>,
    pub unscheduled: Vec<scheduling::UnscheduledTask>,
    pub stale: bool,
    pub warnings: Vec<String>,
    pub generated_at: Option<String>,
}

pub(crate) fn schedule_generate_impl(
    root: &std::path::Path,
    now: f64,
    utc_offset_minutes: i32,
) -> Result<ScheduleGenerateReport, String> {
    let tasks = task_store::list_tasks(root, &task_store::TaskFilter::default())?.items;
    let views = priority_rules::list_quadrant_views_at(root, now, utc_offset_minutes)?;
    let availability = availability::load(root)?;
    let expired = schedule_store::expire_stale_suggestions(root, &tasks, now)?;
    let entries = schedule_store::list_entries(root)?;
    let mut occupied: Vec<schedule_store::ScheduleEntry> = entries
        .into_iter()
        .filter(|entry| {
            entry.is_locked
                || matches!(
                    entry.status.as_str(),
                    schedule_store::STATUS_SUGGESTED | schedule_store::STATUS_CONFIRMED
                )
        })
        .collect();
    let mut existing_tasks = std::collections::HashSet::new();
    for entry in &occupied {
        if matches!(
            entry.status.as_str(),
            schedule_store::STATUS_SUGGESTED | schedule_store::STATUS_CONFIRMED
        ) {
            existing_tasks.insert(entry.task_id.clone());
        }
    }
    // 408 只把已确认/锁定当固定层；增量生成时把既有建议也视为已占位，避免新建议重叠。
    for entry in &mut occupied {
        if entry.status == schedule_store::STATUS_SUGGESTED {
            entry.is_locked = true;
        }
    }
    let generated = scheduling::generate_suggestions_at(
        &tasks,
        &views,
        &availability,
        &occupied,
        now,
        utc_offset_minutes,
    );
    let mut created = Vec::new();
    let mut warnings = Vec::new();
    for suggestion in &generated.suggestions {
        if existing_tasks.contains(&suggestion.task_id) {
            continue;
        }
        let draft = schedule_store::ScheduleDraft {
            id: None,
            task_id: suggestion.task_id.clone(),
            start_at: suggestion.start_at.clone(),
            end_at: suggestion.end_at.clone(),
            duration: Some(suggestion.duration),
            is_locked: Some(false),
        };
        match schedule_store::create_entry(root, &draft, now) {
            Ok(entry) => created.push(entry),
            Err(error) => warnings.push(format!("{}：{error}", suggestion.task_id)),
        }
    }
    let generated_at = schedule_store::mark_generated_at(root, now)?;
    let stale = schedule_store::is_stale(root, &tasks)?;
    Ok(ScheduleGenerateReport {
        created,
        expired,
        conflicts: generated.conflicts,
        unscheduled: generated.unscheduled,
        stale,
        warnings,
        generated_at: Some(generated_at),
    })
}

/// 重新生成建议：不动已确认/锁定，过期已结束任务的旧建议，只补新建议。
#[tauri::command(async)]
pub(crate) fn schedule_generate(
    state: State<'_, SharedHost>,
    utc_offset_minutes: Option<i32>,
) -> Result<ScheduleGenerateReport, String> {
    let root = work_root(&state)?;
    schedule_generate_impl(&root, task_shell::now_secs(), utc_offset_minutes.unwrap_or(0))
}

#[tauri::command(async)]
pub(crate) fn schedule_confirm(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<schedule_store::ScheduleEntry, String> {
    let root = work_root(&state)?;
    schedule_store::confirm_entry(&root, &id, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn schedule_adjust(
    state: State<'_, SharedHost>,
    id: String,
    start_at: String,
    end_at: String,
    reason: String,
) -> Result<schedule_store::AdjustmentReport, String> {
    let root = work_root(&state)?;
    schedule_store::adjust_entry(
        &root,
        &id,
        &start_at,
        &end_at,
        &reason,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn schedule_cancel(
    state: State<'_, SharedHost>,
    id: String,
    reason: Option<String>,
) -> Result<schedule_store::ScheduleEntry, String> {
    let root = work_root(&state)?;
    schedule_store::cancel_entry(&root, &id, reason.as_deref(), task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn schedule_lock(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<schedule_store::ScheduleEntry, String> {
    let root = work_root(&state)?;
    schedule_store::lock_entry(&root, &id, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn schedule_list(
    state: State<'_, SharedHost>,
) -> Result<schedule_store::ScheduleListing, String> {
    let root = work_root(&state)?;
    schedule_store::list_entry_views(&root, task_shell::now_secs())
}

// ---------------------------------------------------------------------------
// 应用运行期调度（OD-ARCH-046）
//
// 宿主只做配置与到点判定；触发由前端运行期定时器负责。不常驻、不起系统定时、
// 不开线程。心跳只做本地确定性扫描（与手动逾期扫描同一条代码路径）。
// ---------------------------------------------------------------------------

pub(crate) fn scheduler_config_dir(state: &State<'_, SharedHost>) -> std::path::PathBuf {
    let host = state.lock().unwrap();
    host.paths.config.clone()
}

fn scheduler_payload(config: &scheduler::SchedulerConfig) -> serde_json::Value {
    serde_json::json!({
        "config": config,
        "hint": scheduler::schedule_hint(config),
    })
}

#[tauri::command(async)]
pub(crate) fn scheduler_config_get(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let dir = scheduler_config_dir(&state);
    scheduler::load(&dir).map(|config| scheduler_payload(&config))
}

/// 保存调度配置。校验失败整次拒绝，不写半份文件；不覆盖用户成果。
#[tauri::command(async)]
pub(crate) fn scheduler_config_set(
    state: State<'_, SharedHost>,
    config: scheduler::SchedulerConfig,
) -> Result<serde_json::Value, String> {
    let dir = scheduler_config_dir(&state);
    scheduler::write(&dir, &config)?;
    scheduler::load(&dir).map(|saved| scheduler_payload(&saved))
}

/// 到点判定：一次返回复盘与心跳两种状态，前端据此决定是否触发。
#[tauri::command(async)]
pub(crate) fn scheduler_tick(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let dir = scheduler_config_dir(&state);
    let config = scheduler::load(&dir)?;
    let now = task_shell::now_secs();
    Ok(serde_json::json!({
        "now": now,
        "review_due": scheduler::review_due(&config, now),
        "heartbeat_due": scheduler::heartbeat_due(&config, now),
        "config": config,
        "hint": scheduler::schedule_hint(&config),
    }))
}

/// 记录一次复盘的实际执行时间（用于“错过只补跑一次”与去重）。
#[tauri::command(async)]
pub(crate) fn scheduler_mark_reviewed(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let dir = scheduler_config_dir(&state);
    let mut config = scheduler::load(&dir)?;
    config.last_review_at = task_shell::now_secs();
    scheduler::write(&dir, &config)?;
    scheduler::load(&dir).map(|saved| scheduler_payload(&saved))
}

/// 记录一次心跳的实际执行时间。心跳本身不产生文件。
#[tauri::command(async)]
pub(crate) fn scheduler_mark_heartbeat(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let dir = scheduler_config_dir(&state);
    let mut config = scheduler::load(&dir)?;
    config.last_heartbeat_at = task_shell::now_secs();
    scheduler::write(&dir, &config)?;
    scheduler::load(&dir).map(|saved| scheduler_payload(&saved))
}

/// 心跳扫描：与手动“逾期扫描”共用 project_flow_with，结果必须一致。
#[tauri::command(async)]
pub(crate) fn scheduler_heartbeat_scan(
    state: State<'_, SharedHost>,
    input_text: String,
    today: Option<String>,
) -> Result<serde_json::Value, String> {
    let loaded = current_flow_pack(&state)?;
    let policy = current_rule_policy(&state)?;
    let scan = scheduler::heartbeat_scan_with(
        &input_text,
        today.as_deref(),
        &loaded.pack,
        &policy,
    );
    serde_json::to_value(scan).map_err(|e| format!("序列化心跳结果失败：{}", e))
}
