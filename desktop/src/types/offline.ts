// Offline flows, pending writes & scheduler view types (OD-ARCH-046/093).

export interface OfflineFlowCopy {
  tab_label: string;
  input_label?: string;
  input_placeholder?: string;
  today_label?: string;
  today_placeholder?: string;
  purpose_label?: string;
  audience_label?: string;
  requirements_label?: string;
  facts_label?: string;
  sample_label: string;
  result_title: string;
  details_heading?: string;
  structure_heading?: string;
  pending_heading?: string;
  confirm_heading?: string;
  /** 可编辑的场景模型规则（OD-ARCH-026）；缺省时界面使用内置默认规则。 */
  draft?: { rules?: string; sections?: string } | null;
}

export interface MaterialRead {
  path: string;
  file_name: string;
  bytes: number;
  chars: number;
  extension: string;
  sha256: string;
  content: string;
  /** text = 正文已提取；metadata_only = 只引用路径与哈希，正文留给引擎按路径读取。 */
  content_kind: "text" | "metadata_only";
  note: string | null;
}

export interface ReferenceCandidate {
  path: string;
  file_name: string;
  bytes: number;
  extension: string;
  /** 该文件所属来源根（成果目录或知识库）。 */
  source_root: string;
}

export interface ReferenceRoot {
  kind: "artifacts" | "library" | "knowledge";
  label: string;
  path: string;
  exists: boolean;
}

export interface OfflineFlowPack {
  schema: string;
  weekly: OfflineFlowCopy;
  writing: OfflineFlowCopy;
  project: OfflineFlowCopy;
}

export interface OfflineFlowPackResponse {
  ok: boolean;
  pack: OfflineFlowPack | null;
  path: string;
  created: boolean;
  error: string | null;
}

export interface OfflineArtifactEntry {
  /** 相对数据根的路径，子目录成果会带目录前缀。 */
  relative_path: string;
  file_name: string;
  bytes: number;
  modified_at: number;
  scenario: string;
  /** 目录行只用于展示层级，不能打开。 */
  is_dir: boolean;
  /** 相对数据根的层级，顶层为 0。 */
  depth: number;
  /**
   * 写作成果的创作状态（OD-ARCH-094 S03）：`draft` / `finished` / `published`。
   * 只有 `material-writing` 场景会由宿主解析 frontmatter；其它场景为 null。
   */
  status?: string | null;
  /** 写作成果的内容类型：`insight` / `ai` / `blog` / `website` / `uncategorized`。 */
  artifact_type?: string | null;
}

export interface OfflineArtifactContent {
  file_name: string;
  content: string;
}

export interface PendingWriteView {
  id: string;
  action: string;
  /** model / scheduler：只有这两类来源需要用户确认。 */
  source: string;
  scenario: string;
  title: string;
  summary: string;
  impact: string;
  chars: number;
  created_at: number;
  expires_at: number;
  /** pending / consumed / rejected / expired */
  status: string;
}

export interface PendingWriteListing {
  items: PendingWriteView[];
  /** 无法解析的记录数（只计数，不伪造内容）。 */
  broken: number;
}

export interface SceneOverview {
  scenario: string;
  pending: number;
  pending_expired: number;
  pending_broken: number;
  artifacts_total: number;
  artifacts_this_week: number;
  artifacts_this_month: number;
  latest_artifact_at: number | null;
  week_start: string;
  week_deadline: string;
}

export interface SceneOverviewResponse {
  ok: boolean;
  now: number;
  items: SceneOverview[];
}

export interface PendingWriteConfirmReceipt {
  ok: boolean;
  id: string;
  status: string;
  path: string;
  bytes: number;
  written_at: number;
}

export type SchedulerCadence = "daily" | "weekly" | "once";

export interface SchedulerConfig {
  schema: string;
  review_enabled: boolean;
  cadence: SchedulerCadence;
  hour: number;
  once_at: number | null;
  utc_offset_minutes: number;
  heartbeat_enabled: boolean;
  heartbeat_minutes: number;
  last_review_at: number;
  last_heartbeat_at: number;
}

export interface SchedulerSnapshot {
  config: SchedulerConfig;
  hint: string;
}

export interface SchedulerTick extends SchedulerSnapshot {
  now: number;
  review_due: boolean;
  heartbeat_due: boolean;
}

export interface HeartbeatScan {
  ok: boolean;
  markdown: string | null;
  overdue: number;
  total: number;
  error: string | null;
}
