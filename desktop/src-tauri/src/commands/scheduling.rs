//! 排程、工作时间配置与应用运行期调度命令（OD-QS-406 / OD-QS-409 / OD-ARCH-046）。

use tauri::State;

use crate::{
    availability,
    schedule_store,
    scheduler,
    task_shell,
};
use crate::host_runtime::{
    SharedHost,
    gate_user_text,
    work_root,
};
use crate::commands::tasks::current_rule_policy;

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

/// 记录一次心跳的实际执行时间。心跳本身不产生文件。
#[tauri::command(async)]
pub(crate) fn scheduler_mark_heartbeat(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let dir = scheduler_config_dir(&state);
    let mut config = scheduler::load(&dir)?;
    config.last_heartbeat_at = task_shell::now_secs();
    scheduler::write(&dir, &config)?;
    scheduler::load(&dir).map(|saved| scheduler_payload(&saved))
}
