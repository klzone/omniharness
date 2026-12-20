// 双端文件同步（Mac 主存储 + Windows 备份/日常使用）。

export interface SyncScopeStatus {
  name: string;
  label: string;
  path: string;
  exists: boolean;
  files: number;
}

export interface SyncConflictItem {
  scope: string;
  rel_path: string;
  at: number;
}

export interface SyncLastResult {
  at: number;
  ok: boolean;
  exit_code: number;
  message: string;
}

export interface SyncProgress {
  phase: string;
  scope: string;
  message: string;
  completed: number;
  total: number;
  pulled: number;
  pushed: number;
  backed_up: number;
  deleted: number;
  conflicts: number;
  updated_at: number;
  started_at: number;
}

export interface SyncStatusView {
  config_path: string;
  state_file: string;
  configured: boolean;
  enabled: boolean;
  server_url: string;
  cf_client_id: string;
  has_secret: boolean;
  has_bearer: boolean;
  interval_minutes: number;
  scopes: SyncScopeStatus[];
  last_sync: number | null;
  conflicts: SyncConflictItem[];
  last_result: SyncLastResult | null;
  config_error: string | null;
  running: boolean;
  progress: SyncProgress | null;
  needs_first_align: boolean;
  changed_roots: string[];
}

export interface SyncConfigInput {
  enabled: boolean;
  server_url: string;
  cf_client_id: string;
  cf_client_secret: string;
  interval_minutes: number;
}

export interface SyncRunResult {
  ok: boolean;
  exit_code: number;
  output: string;
  status: SyncStatusView;
}

export interface FirstAlignScopeCount {
  name: string;
  label: string;
  local_root: string;
  mac_root: string;
  local_files: number;
  mac_files: number;
  identical: number;
  mac_only: number;
  local_only: number;
  differ: number;
  progress_files: number;
}

export interface FirstAlignTotals {
  local_files: number;
  mac_files: number;
  identical: number;
  mac_only: number;
  local_only: number;
  differ: number;
  progress_files: number;
}

export interface FirstAlignPreview {
  scopes: FirstAlignScopeCount[];
  totals: FirstAlignTotals;
  warnings: string[];
}

export interface AppSoftwareInfo {
  version: string;
  platform: string;
  arch: string;
  repo_url: string;
  releases_url: string;
  issues_url: string;
}

export interface AppUpdateInfo {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_url: string;
  published_at: string;
  notes: string;
  checked_at: number;
  message: string;
}
