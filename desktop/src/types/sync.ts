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
