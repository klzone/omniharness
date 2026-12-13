import type { TaskCandidate, WorkTask } from "./worktask";
import type { WritingMaterialType } from "./writing";

// Work record & period review types (OD-WR-302/5xx).

export type WorkRecordAiStatus = "unanalyzed" | "analyzed" | "failed";

export interface KnowledgeLink {
  id: string;
  reason: string;
  /** 宿主写入时的 UTC ISO8601。 */
  linked_at: string;
}

export interface WorkRecord {
  id: string;
  title: string;
  /** 本地日期，YYYY-MM-DD。 */
  record_date: string;
  /** UTC ISO8601。 */
  created_at: string;
  updated_at: string;
  category: string | null;
  tags: string[];
  source: string | null;
  /** 创建时的原始素材（OD-WR-501）；只读，修订不会改写。 */
  raw_input: string | null;
  /** 原始素材的来源描述，例如「首页对话 2026-11-11 09:30」。 */
  raw_source: string | null;
  /** 随手记的去向标签（OD-WR-310）；普通记录为 null。 */
  destination: string | null;
  ai_analysis_status: WorkRecordAiStatus;
  linked_task_ids: string[];
  draft: boolean;
  /** 关联的知识条目（OD-KM-503）；旧文件缺该字段时为空。 */
  related_knowledge: KnowledgeLink[];
  body: string;
}

export interface RecordDraft {
  id?: string | null;
  title?: string | null;
  record_date?: string | null;
  category?: string | null;
  tags?: string[];
  source?: string | null;
  raw_input?: string | null;
  raw_source?: string | null;
  destination?: string | null;
  draft?: boolean;
  body?: string;
  linked_task_ids?: string[];
}

export interface RecordPatch {
  title?: string;
  record_date?: string;
  category?: string;
  tags?: string[];
  source?: string;
  destination?: string;
  ai_analysis_status?: WorkRecordAiStatus;
  linked_task_ids?: string[];
  draft?: boolean;
  body?: string;
}

export interface RecordFilter {
  from_date?: string;
  to_date?: string;
  category?: string;
  keyword?: string;
  ai_analysis_status?: WorkRecordAiStatus;
  draft?: boolean;
}

export interface RecordListing {
  items: WorkRecord[];
  /** 读不出或 frontmatter 不合法的文件数。 */
  broken: number;
}

export interface WorkRecordSaved {
  record: WorkRecord;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface WorkRecordRevision {
  /** UTC ISO8601。 */
  at: string;
  /** 本次实际变化的字段名（snake_case）。 */
  changed_fields: string[];
  note: string;
}

export type PeriodReviewPeriod = "weekly" | "monthly" | "quarterly" | "annual";

export interface PeriodReviewTaskStats {
  completed: number;
  uncompleted: number;
  overdue: number;
}

export interface PeriodReviewCollect {
  period: PeriodReviewPeriod;
  start: string;
  end: string;
  range: string;
  records: WorkRecord[];
  tasks: WorkTask[];
  task_stats: PeriodReviewTaskStats;
  prior_reviews: string[];
  material: string;
  record_count: number;
  task_count: number;
}

export interface PeriodReviewReceipt {
  ok: boolean;
  path: string;
  period: PeriodReviewPeriod;
  range: string;
  record_ids: string[];
  task_ids: string[];
  generated_at: string;
  status: string;
  confirmed_at: string | null;
  backup: string | null;
  records: number;
  tasks: number;
}

export interface PeriodReviewRead {
  exists: boolean;
  path: string;
  period: PeriodReviewPeriod;
  range: string;
  status: string | null;
  record_ids: string[];
  task_ids: string[];
  generated_at: string | null;
  confirmed_at: string | null;
  body: string;
  missing_record_ids: string[];
  missing_task_ids: string[];
  stale: boolean;
}

export interface ReviewArchiveItem {
  path: string;
  period: PeriodReviewPeriod;
  start: string;
  end: string;
  range: string;
  status: string | null;
  generated_at: string | null;
  confirmed_at: string | null;
  record_ids: string[];
  task_ids: string[];
}

export interface PeriodReviewListing {
  items: ReviewArchiveItem[];
  broken: number;
}

export interface RecordBacklink {
  kind: "review" | "writing";
  id: string;
  path: string;
  period: PeriodReviewPeriod | null;
  start: string | null;
  end: string | null;
  range: string | null;
  status: string | null;
  title: string | null;
}

export interface RecordBacklinks {
  record_id: string;
  items: RecordBacklink[];
  broken: number;
}

export interface AnalyzePrompt {
  record_id: string;
  prompt: string;
  user_input_text: string;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface AnalyzeApplied {
  staged: TaskCandidate[];
  skipped_duplicates: string[];
  /** AI 素材候选（OD-KM-504/506）：只落暂存，不写正式素材。 */
  material_staged: MaterialCandidate[];
  material_skipped_duplicates: string[];
  material_duplicates: MaterialDuplicateLink[];
  record: WorkRecord;
}

export interface MaterialCandidate {
  schema: string;
  id: string;
  record_id: string;
  material_type: WritingMaterialType;
  content: string;
  source_quote: string;
  source_location: string | null;
  event_date: string | null;
  match_material_id: string | null;
  match_reason: string | null;
  knowledge_hints: string[];
  confidence: number | null;
  fingerprint: string;
  status: string;
  created_at: string;
}

export interface MaterialDuplicateLink {
  source_quote: string;
  fingerprint: string;
  existing_id: string;
  /** material = 正式素材；candidate = 尚未处理的候选。 */
  existing_kind: "material" | "candidate";
}

export interface TrashMove {
  id: string;
  path: string;
}

export interface ArchiveReceipt {
  ok: boolean;
  target_path: string;
  bytes: number;
  source_sha256: string;
  source_period: string | null;
  already_archived: boolean;
  error: string | null;
}
