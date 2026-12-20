//! 双端同步命令（设置页与后台定时共用 `sync_center`）。

use tauri::State;

use crate::host_runtime::SharedHost;
use crate::sync_center::{
    self, FirstAlignPreview, SyncConfigInput, SyncRunResult, SyncStatusView,
};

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

#[tauri::command(async)]
pub(crate) fn sync_first_align_preview(
    state: State<'_, SharedHost>,
) -> Result<FirstAlignPreview, String> {
    sync_center::first_align_preview(&paths_from(&state))
}

#[tauri::command(async)]
pub(crate) fn sync_first_align_apply(
    state: State<'_, SharedHost>,
    mode: String,
) -> Result<SyncRunResult, String> {
    sync_center::first_align_apply(&paths_from(&state), &mode)
}

#[tauri::command(async)]
pub(crate) fn sync_set_local_root(
    state: State<'_, SharedHost>,
    domain: String,
    path: String,
) -> Result<SyncStatusView, String> {
    let authorized = crate::host_runtime::authorize_selected_path(&path)?;
    sync_center::set_local_root(&paths_from(&state), &domain, &authorized.display().to_string())
}
