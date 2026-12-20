//! 双端同步命令（设置页与后台定时共用 `sync_center`）。

use tauri::State;

use crate::host_runtime::SharedHost;
use crate::sync_center::{self, SyncConfigInput, SyncRunResult, SyncStatusView};

fn paths_from(state: &State<'_, SharedHost>) -> crate::app_paths::AppPaths {
    let host = state.lock().unwrap();
    host.paths.clone()
}

#[tauri::command(async)]
pub(crate) fn sync_status(state: State<'_, SharedHost>) -> SyncStatusView {
    sync_center::build_status(&paths_from(&state))
}

#[tauri::command(async)]
pub(crate) fn sync_config_save(
    state: State<'_, SharedHost>,
    input: SyncConfigInput,
) -> Result<SyncStatusView, String> {
    sync_center::save_config(&paths_from(&state), input)
}

#[tauri::command(async)]
pub(crate) fn sync_run_now(
    state: State<'_, SharedHost>,
    dry_run: Option<bool>,
) -> Result<SyncRunResult, String> {
    sync_center::run_now(&paths_from(&state), dry_run.unwrap_or(false))
}
