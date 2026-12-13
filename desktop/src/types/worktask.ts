import type { KnowledgeLink, WorkRecord } from "./workrecord";

// Work task, candidate, scheduling & project types (OD-QS-4xx / OD-KM-508).

export type ProjectStatus = "进行中" | "已完成" | "已搁置";

export interface ProjectInfo {
  schema: string;
  project_id: string;
  name: string;
  goal: string;
  status: ProjectStatus;
  /** YYYY-MM-DD；未设置时为 null。 */
  start: string | null;
  /** YYYY-MM-DD；未设置时为 null。 */
  end: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectDraftInput {
  project_id?: string | null;
  name: string;
  goal?: string;
  status?: ProjectStatus | null;
  start?: string | null;
  end?: string | null;
}

export interface ProjectPatchInput {
  name?: string;
  goal?: string;
  status?: ProjectStatus;
  start?: string;
  end?: string;
}

export interface ProjectListing {
  items: ProjectInfo[];
  /** 读不出或 frontmatter 不合法的文件数。 */
  broken: number;
}

export interface ProjectRefItem {
  project_id: string | null;
  id: string;
  title: string;
}

export interface ProjectKnowledgeReference {
  /** task / record。 */
  source_kind: "task" | "record";
  source_id: string;
  source_title: string;
  reason: string;
  linked_at: string;
}

export interface ProjectKnowledgeRef {
  knowledge_id: string;
  references: ProjectKnowledgeReference[];
}

export interface ProjectOverview {
  project: ProjectInfo;
  tasks: ProjectRefItem[];
  records: ProjectRefItem[];
  materials: ProjectRefItem[];
  knowledge: ProjectKnowledgeRef[];
  task_count: number;
  record_count: number;
  material_count: number;
  knowledge_count: number;
  broken_tasks: number;
  broken_records: number;
  broken_materials: number;
}

export interface ProjectReviewRead {
  exists: boolean;
  path: string;
  project_id: string;
  task_ids: string[];
  generated_at: string | null;
  status: string | null;
  confirmed_at: string | null;
  body: string;
}

export interface ProjectReviewReceipt {
  ok: boolean;
  path: string;
  project_id: string;
  task_ids: string[];
  generated_at: string;
  status: string;
  confirmed_at: string | null;
  backup: string | null;
}

export type WorkTaskState =
  | "待确认"
  | "待开始"
  | "进行中"
  | "已完成"
  | "已取消"
  | "暂停";

export const WORK_TASK_STATES: readonly WorkTaskState[] = [
  "待确认",
  "待开始",
  "进行中",
  "已完成",
  "已取消",
  "暂停",
];

export interface ProgressEntry {
  at: string;
  text: string;
}

export interface StateChange {
  at: string;
  from: WorkTaskState;
  to: WorkTaskState;
  note: string | null;
}

export interface TaskAdjustment {
  at: string;
  field: string;
  action: string;
  reason: string | null;
}

export type TaskImportance = "高" | "中" | "低" | "待评估";

export type TaskImportanceSource = "ai" | "user" | "rule";

export type TaskDueKind = "hard" | "target";

export type TaskQuadrant = "Q1" | "Q2" | "Q3" | "Q4";

export type TaskUrgency = "高" | "中" | "低" | "待评估";

export interface TaskQuadrantView {
  task_id: string;
  title: string;
  quadrant: TaskQuadrant | "待评估";
  importance: TaskImportance;
  urgency: TaskUrgency;
  importance_reason: string | null;
  urgency_reason: string;
  evaluated_at: string;
  is_override: boolean;
  active: boolean;
}

export interface WorkTask {
  id: string;
  title: string;
  state: WorkTaskState;
  created_at: string;
  updated_at: string;
  source_record_id: string | null;
  source_quote: string | null;
  /** 与该任务关联过的记录（OD-WR-307 双向回写）。 */
  linked_record_ids: string[];
  category: string | null;
  due_date: string | null;
  /** 模糊时间解析输入（402 启用）。 */
  hint: string | null;
  importance: TaskImportance;
  importance_source: TaskImportanceSource | null;
  importance_reason: string | null;
  due_kind: TaskDueKind;
  depends_on: string[];
  estimated_minutes: number | null;
  parent_id: string | null;
  quadrant_override: TaskQuadrant | null;
  /** 所属项目编号（OD-KM-508）；为空表示未挂接项目。 */
  project_id: string | null;
  /** 关联的知识条目（OD-KM-503）；旧文件缺该字段时为空。 */
  related_knowledge: KnowledgeLink[];
  progress: ProgressEntry[];
  history: StateChange[];
  adjustments: TaskAdjustment[];
}

export interface TaskDraft {
  id?: string | null;
  title: string;
  initial_state?: WorkTaskState | null;
  source_record_id?: string | null;
  source_quote?: string | null;
  category?: string | null;
  due_date?: string | null;
  hint?: string | null;
  /** 所属项目编号（OD-KM-508）；宿主校验项目存在。 */
  project_id?: string | null;
}

export interface TaskPatch {
  title?: string;
  category?: string;
  due_date?: string;
  hint?: string;
  /** 所属项目编号；空字符串 = 取消挂接，宿主校验存在性。 */
  project_id?: string;
}

export interface TaskFilter {
  state?: WorkTaskState;
  category?: string;
  keyword?: string;
  source_record_id?: string;
}

export interface TaskListing {
  items: WorkTask[];
  broken: number;
}

export interface TaskSaved {
  task: WorkTask;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface TaskDeleted {
  id: string;
  path: string;
}

export type TaskCandidateStatus = "pending" | "confirmed" | "linked" | "rejected";

export interface CandidateVerdictCheck {
  id: string;
  pass: boolean;
}

export interface CandidateVerdict {
  schema: string;
  validator: string;
  conclusion: "pass" | "needs_review";
  checks: CandidateVerdictCheck[];
}

export interface TaskCandidate {
  schema: string;
  id: string;
  record_id: string;
  source_quote: string;
  title: string;
  category: string | null;
  due_date: string | null;
  note: string | null;
  confidence: number | null;
  uncertainty: string | null;
  /** 模型建议关联的已有任务（OD-WR-307）。 */
  match_task_id: string | null;
  match_confidence: number | null;
  match_reason: string | null;
  /** AI 建议的目标状态；只作建议，不自动应用。 */
  suggested_state: WorkTaskState | null;
  /** AI 重要性建议（OD-QS-404）；确认后写入 source=ai。 */
  importance: TaskImportance | null;
  importance_reason: string | null;
  /** 宿主确定性验收结论（OD-HAR-201）；旧候选为 null。 */
  verdict?: CandidateVerdict | null;
  /** (record_id, quote 哈希) 去重键。 */
  dedup_key: string;
  status: TaskCandidateStatus;
  created_at: string;
  decided_at: string | null;
  confirmed_task_id: string | null;
  decision_note: string | null;
}

export interface CandidateListing {
  items: TaskCandidate[];
  broken: number;
}

export interface LinkReport {
  ok: boolean;
  task: WorkTask | null;
  record: WorkRecord | null;
  candidate: TaskCandidate | null;
  progress_added: boolean;
  task_linked: boolean;
  record_linked: boolean;
  candidate_archived: boolean;
  partial: boolean;
  warnings: string[];
  error: string | null;
}

export type KnowledgeLinkSubjectKind = "record" | "task";

export type KnowledgeLinkReason = "实体关联" | "AI 主题建议" | "记录关键词检索";

export interface KnowledgeLinkCandidate {
  schema: string;
  id: string;
  subject_kind: KnowledgeLinkSubjectKind;
  subject_id: string;
  subject_title: string;
  /** 知识库内相对路径，可直接写成 KnowledgeLink.id。 */
  knowledge_id: string;
  title: string;
  reason: KnowledgeLinkReason;
  reason_text: string;
  path: string;
  /** 原始文件行号，1 起。 */
  line: number;
  dedup_key: string;
  status: "pending" | "confirmed";
  created_at: string;
  decided_at: string | null;
  decision_note: string | null;
}

export interface KnowledgeLinkStageReport {
  subject_kind: KnowledgeLinkSubjectKind;
  subject_id: string;
  staged: KnowledgeLinkCandidate[];
  /** 已关联、已有待处理候选等被跳过的键。 */
  skipped_duplicates: string[];
}

export interface KnowledgeLinkReport {
  ok: boolean;
  partial: boolean;
  warnings: string[];
  error: string | null;
  subject_kind: KnowledgeLinkSubjectKind;
  subject_id: string;
  link: KnowledgeLink | null;
  record: WorkRecord | null;
  task: WorkTask | null;
  candidate: KnowledgeLinkCandidate | null;
  candidate_archived: boolean;
  removed: boolean;
}

export interface KnowledgeReference {
  source_kind: "record" | "task" | "material";
  source_id: string;
  source_title: string;
  /** 素材的 related_knowledge_ids 没有理由与时间，返回 null。 */
  reason: string | null;
  linked_at: string | null;
}

export interface KnowledgeLinkReferences {
  knowledge_id: string;
  records: KnowledgeReference[];
  tasks: KnowledgeReference[];
  materials: KnowledgeReference[];
  broken_records: number;
  broken_tasks: number;
  broken_materials: number;
}

export interface AvailabilityWindow {
  start: string;
  end: string;
}

export interface AvailabilityUnavailable {
  date: string;
  start: string;
  end: string;
  reason: string;
}

export interface AvailabilityConfig {
  schema: string;
  /** 1=周一 … 7=周日。 */
  workdays: number[];
  daily_windows: AvailabilityWindow[];
  breaks: AvailabilityWindow[];
  unavailable: AvailabilityUnavailable[];
  daily_capacity_hours: number;
  timezone: string;
}

export type ScheduleStatus = "已建议" | "已确认" | "已调整" | "已取消" | "已完成";

export type ScheduleEffectiveStatus = ScheduleStatus | "已失效";

export interface ScheduleAdjustmentRecord {
  at: string;
  action: string;
  reason: string;
}

export interface ScheduleEntry {
  schema: string;
  id: string;
  task_id: string;
  start_at: string;
  end_at: string;
  duration: number;
  status: ScheduleStatus;
  is_locked: boolean;
  created_at: string;
  updated_at: string;
  adjustment_reason: string | null;
  adjustments: ScheduleAdjustmentRecord[];
}

export interface ScheduleEntryView extends ScheduleEntry {
  effective_status: ScheduleEffectiveStatus;
}

export interface ScheduleListing {
  items: ScheduleEntryView[];
  broken: number;
  generated_at: string | null;
  stale: boolean;
}

export interface SchedulingConflict {
  kind: string;
  task_ids: string[];
  message: string;
}

export interface UnscheduledTask {
  task_id: string;
  title: string;
  reason: string;
}

export interface ScheduleGenerateReport {
  created: ScheduleEntry[];
  expired: string[];
  conflicts: SchedulingConflict[];
  unscheduled: UnscheduledTask[];
  stale: boolean;
  warnings: string[];
  generated_at: string | null;
}

export interface ScheduleAdjustmentReport {
  old: ScheduleEntry;
  new: ScheduleEntry;
}

export interface ConfirmEdits {
  title?: string;
  category?: string;
  due_date?: string;
  note?: string;
}

// OD-HAR-221/222：业务事件与引用体检（只读，不含正文）。
export interface BusinessEventRef {
  kind: string;
  id: string;
}

export interface BusinessEventRow {
  schema: string;
  seq: number;
  ts: string;
  type: string;
  actor: string;
  entity: BusinessEventRef;
  refs: BusinessEventRef[];
  status: string;
  detail?: string | null;
}

export interface RecentEventListing {
  items: BusinessEventRow[];
  skipped_invalid: number;
  limit: number;
}

export interface IntegrityIssue {
  entity: string;
  id: string;
  field: string;
  target: string;
}

export interface IntegrityReport {
  schema: string;
  checked: number;
  issues: IntegrityIssue[];
  issue_count: number;
  truncated: boolean;
  skipped: number;
}
