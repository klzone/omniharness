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

export interface WorklogAppendReceipt {
  ok: boolean;
  path: string | null;
  week: string;
  date: string;
  appended: boolean;
  was_new_file: boolean;
  continued: boolean;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
  /** 新建的正式记录编号（wr-…）；旧文件路径可能为空。 */
  record_id?: string;
  /** 这条记录在该日期段内的第几条（0 起）；改日期时用它定位。 */
  entry_index: number;
  /** 实际落盘的正文（可能已掩码）；改日期时原样带回做一致性校验。 */
  entry_text: string;
  error: string | null;
}

export interface WorklogRedateReceipt {
  ok: boolean;
  path: string | null;
  week: string;
  from_date: string;
  to_date: string;
  index: number;
  new_index: number;
  backup: string | null;
  error: string | null;
}

export interface WorklogMovedEntry {
  from_date: string;
  to_date: string;
  /** 原日期段里的序号（0 起）。 */
  index: number;
  /** 目标日期段里的序号（0 起）。 */
  new_index: number;
  text: string;
}

export interface WorklogMoveManyReceipt {
  ok: boolean;
  path: string | null;
  week: string;
  moves: WorklogMovedEntry[];
  backup: string | null;
  error: string | null;
}

export interface WorklogMergeReceipt {
  ok: boolean;
  path: string | null;
  week: string;
  date: string;
  index: number;
  /** 合并后的完整条目正文（原句 + 补充）。 */
  entry_text: string;
  /** 本次并入的补充文本（可能已掩码）。 */
  added: string;
  merged: boolean;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
  backup: string | null;
  error: string | null;
}

export interface WorklogDestinationReceipt {
  ok: boolean;
  path: string | null;
  week: string;
  date: string;
  index: number;
  destination: string;
  previous: string | null;
  backup: string | null;
  error: string | null;
}

export interface WorklogWeekRead {
  ok: boolean;
  exists: boolean;
  week: string;
  path: string | null;
  content: string;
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

export interface WorklogWeekFile {
  /** 归一后的 ISO 周，形如 `2026-W44`。 */
  week: string;
  file_name: string;
  path: string;
  bytes: number;
  modified_at: number;
}

export interface WorklogArchiveList {
  ok: boolean;
  library_root: string | null;
  /** 宿主按当前时区与偏移算出的当周标签。 */
  current_week: string;
  weeks: WorklogWeekFile[];
  reports: WorklogWeekFile[];
  /** 因文件名不合约定而被跳过的文件数（两份目录合计）。 */
  skipped: number;
  error: string | null;
}

export interface WorklogReportRead {
  ok: boolean;
  exists: boolean;
  file_name: string;
  path: string | null;
  content: string;
  error: string | null;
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
