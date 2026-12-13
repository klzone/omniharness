import type { TaskCandidate, WorkTask } from "./worktask";
import type { WorkRecordAiStatus, WorkRecord } from "./common";
import type { WritingMaterialType } from "./common";

// Work record & period review types (OD-WR-302/5xx).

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

