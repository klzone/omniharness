// Worklog / library root / thread-category types.

export interface LibraryRootInfo {
  resolved: boolean;
  library_root: string | null;
  /** env_override = 环境变量覆盖；user = 设置里选的；default = 默认 ~/OmniDesk/库 */
  source: "env_override" | "user" | "default" | null;
  configured_root: string | null;
  env_override: string | null;
  default_root: string | null;
  settings_path: string;
  error: string | null;
}

export interface WorkingRootInfo {
  resolved: boolean;
  working_root: string | null;
  /** env_override = 环境变量覆盖；user = 设置里选的；default = 默认 ~/OmniDesk/work */
  source: "env_override" | "user" | "default" | null;
  configured_root: string | null;
  env_override: string | null;
  default_root: string | null;
  settings_path: string;
  error: string | null;
}

export interface WorklogWeekEntry {
  record_id: string;
  date: string;
  created_at: string;
  text: string;
  destination: string | null;
}

export interface WorklogWeekView {
  week: string;
  entries: WorklogWeekEntry[];
}

export interface ThreadCategoryView {
  key: string;
  label: string;
  folder: string | null;
  vault: string | null;
  builtin: boolean;
  resolved_dir: string | null;
  resolve_error: string | null;
}

export interface CategorySettingsPayload {
  ok: boolean;
  settings_path: string;
  categories: ThreadCategoryView[];
}

export interface CategoryInitReceipt {
  ok: boolean;
  created: number;
  items: Array<{ key: string; path: string; created: boolean }>;
  note: string;
}

export interface PlannedEntry {
  date: string;
  text: string;
  destination: string | null;
}

export interface WeekMigrationPlan {
  week: string;
  source: string;
  entries: PlannedEntry[];
}

export interface MigrationPreview {
  weeks: WeekMigrationPlan[];
  entry_count: number;
  skipped: string[];
  archive_dir: string;
}

export interface MigrationReport {
  ok: boolean;
  records_created: number;
  weeks_archived: number;
  record_paths: string[];
  archived_files: string[];
  skipped: string[];
  error: string | null;
}

export interface CleanupItem {
  kind: "record" | "task";
  id: string;
  title: string;
  /** 记录日期或任务最后更新时间。 */
  date: string;
  reason: string;
}

export interface CleanupPreview {
  retention_days: number;
  records: CleanupItem[];
  tasks: CleanupItem[];
  archived_periods: string[];
  warnings: string[];
}

export interface CleanupMoved {
  kind: "record" | "task";
  id: string;
  path: string;
}

export interface CleanupReport {
  ok: boolean;
  moved: CleanupMoved[];
  failures: string[];
  warnings: string[];
}

export interface SpaceCleanupCategory {
  id: string;
  label: string;
  description: string;
  files: number;
  bytes: number;
  sample_paths: string[];
}

export interface SpaceCleanupPreview {
  total_files: number;
  total_bytes: number;
  categories: SpaceCleanupCategory[];
}

export interface SpaceCleanupReport {
  ok: boolean;
  deleted_files: number;
  freed_bytes: number;
  failures: string[];
}
