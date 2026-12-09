// OmniDesk 桌面 UI 与 Rust 宿主之间的归一化类型（IPC-1）。
//
// 重要：这些类型的取值必须与 engine/omnidesk_engine/contract.py 一致。
// 本文件**不得**出现任何 ACP / DSH 内部字段名（sessionId、stopReason、
// session/update 等），那些字段封在 Python 引擎适配层内，不越过 IPC-2。

export type TaskState =
  | "queued"
  | "starting"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown";

export const TERMINAL_STATES: readonly TaskState[] = [
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
  "unknown",
];

export type EventType =
  | "task_started"
  | "text_delta"
  | "progress"
  | "tool_activity"
  | "task_completed"
  | "task_failed"
  | "cancel_requested"
  | "task_cancelled"
  | "task_interrupted"
  | "protocol_error";

/** 契约 §4.6：取消的五个阶段。只有 confirmed_cancelled 是取消成功的可靠证据。 */
export type CancelPhase =
  | "not_requested"
  | "request_sent"
  | "acknowledged"
  | "confirmed_cancelled"
  | "timeout_unknown";

export type ResultForm = "complete" | "partial" | "not_ready" | "unrecoverable";
export type ResultIntegrity = "complete" | "partial";

/** 与 Rust 侧 serde 序列化字段对应的任务事件（IPC-1 的 omni://task-event）。 */
export interface TaskEvent {
  omni_task_id: string;
  seq: number;
  occurred_at: number;
  type: EventType;
  payload: Record<string, unknown>;
}

export interface TaskStatus {
  omni_task_id: string;
  status: TaskState;
  state_since: number;
  cancel_phase: CancelPhase;
  note: string;
  /** OD-ARCH-066：提交到首个文本增量的秒数；未到达为 null。 */
  ttfb_seconds?: number | null;
  /** 等待人工审批的请求数；>0 时界面显示「等待审批中」。 */
  pending_approvals?: number;
  /** OD-ARCH-079：本轮 turn/end 的会话事件序号，DSH 原生 session/fork 的切点。 */
  engine_turn_end_seq?: number | null;
  /** 最近事件序号与发生时间：用于识别宿主快照落后。 */
  last_event_seq?: number | null;
  last_event_at?: number | null;
}

/** OD-ARCH-079：DSH 原生 session/fork 的结果。 */
export interface SessionFork {
  parent_session_id: string;
  engine_session_id: string;
  at_seq: number | null;
  note: string;
}

/** 审批请求（归一化自引擎事件，见 OD-ARCH-066）。 */
export interface ApprovalRequest {
  approvalId: string;
  omniTaskId: string;
  toolName: string;
  callId: string;
  reason: string;
  /** pending=等待决定；allowed/rejected=已回传；cancelled=引擎撤回；error=回传失败。 */
  status: "pending" | "allowed" | "rejected" | "cancelled" | "error";
  error?: string;
}

export interface ApprovalRespondReceipt {
  omni_task_id: string;
  approval_id: string;
  decision: "allowed" | "rejected";
  pending_approvals: number;
}

/** 提问选项（OD-ARCH-088）：label 是回传值，description 只用于展示。 */
export interface QuestionOption {
  label: string;
  description?: string;
}

/** 一道可问作答的题目；multi_select 为 true 时可多选。 */
export interface QuestionItem {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: QuestionOption[];
  multi_select: boolean;
}

/**
 * 待答提问卡（归一化自 `PROGRESS kind="question_request"`）。
 * pending=等待作答；submitting=已提交待宿主确认；answered=宿主确认送达；
 * failed=回传失败可重试；closed=引擎撤回/超时或任务已终态，不可再答。
 */
export interface QuestionRequest {
  questionId: string;
  omniTaskId: string;
  callId: string;
  questions: QuestionItem[];
  answerable: boolean;
  violations: string[];
  status: "pending" | "submitting" | "answered" | "failed" | "closed";
  /** closed 的原因：cancelled（引擎撤回/超时）或 task_terminal（任务已结束）。 */
  closedReason?: "cancelled" | "task_terminal" | string;
  error?: string;
  /** 取消任务请求本身的失败原因（提问仍在等，不代表已关闭）。 */
  cancelError?: string;
  note?: string;
}

/** 一条答案；selected 为选项 label，custom 为自定义补充文本。 */
export interface QuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export interface QuestionAnswerReceipt {
  omni_task_id: string;
  question_id: string;
  answered_at: number;
  pending_questions: number;
}

export interface TaskResult {
  omni_task_id: string;
  form: ResultForm;
  integrity: ResultIntegrity;
  content: string;
  content_omitted?: boolean;
  content_length?: number;
  sources: Array<Record<string, unknown>>;
  persisted_at: number | null;
  stop_reason?: string | null;
  note: string;
}

export interface SubmitTaskReceipt {
  omni_task_id: string;
  status: TaskState;
  accepted_at: number;
  note: string;
  /** 引擎会话号：续接既有会话时与传入的一致；新建时是新号。 */
  engine_session_id?: string | null;
  /**
   * 本轮取得会话的方式（OD-ARCH-034）：new=新建；continued=在同一活会话内继续；
   * resumed=重开已落盘会话；degraded=续接失败、已降级为新建会话（本轮没有继承旧上文）。
   */
  session_mode?: "new" | "continued" | "resumed" | "degraded" | string;
  /**
   * 本次出站文本被自动掩码的类别计数（OD-ARCH-068）；只回传数量，不回显原文。
   * 本地线程仍保留用户原文，只有送往引擎的提示词被替换。
   */
  privacy_masked?: {
    id_card: number;
    phone: number;
    /** OD-ARCH-142：DataMasker 出站统计；只含类别计数与提示，不含原文。 */
    masker?: {
      enabled: boolean;
      found: number;
      replaced: number;
      by_type: Record<string, number>;
      warn: string[];
      chars_before: number;
      chars_after: number;
    } | null;
  } | null;
  /** 本次提交是否加载了 Profile 规则（false = 纯净底座，零关键词零铁律）。 */
  profile_rules_loaded?: boolean | null;
}

export interface CancelOutcome {
  omni_task_id: string;
  phase: CancelPhase;
  requested_at: number | null;
  settled_at: number;
  final_state: TaskState | null;
  evidence: string;
  note: string;
}

export interface EngineDescriptor {
  engine_kind: string;
  engine_version: string;
  protocol_version: string;
  compatibility: string;
  healthy: boolean;
  capabilities: Record<string, string>;
  detail: Record<string, unknown>;
}

/** 宿主侧结构化错误：Rust 把 EngineError 归一化成这个形状后交给 UI。 */
export interface HostError {
  engine_error_code: string;
  message: string;
  retryable?: string;
  needs_human?: string;
  degradable?: string;
  may_duplicate_execution?: string;
  may_lose_output?: string;
  omni_task_id?: string | null;
  detail?: Record<string, unknown>;
}

export interface EngineHealth {
  running: boolean;
  initialized?: boolean;
  engine_version: string | null;
  protocol_version: string | null;
  compatibility: string | null;
  app_data_root: string;
  dsh_home: string | null;
  dsh_agents_home: string | null;
  engine_pid: number | null;
  note: string;
  /** 引擎子进程最后几行 stderr（OD-ARCH-050：启动失败时用于定位真实原因）。 */
  stderr_tail?: string[];
}

// ---------------------------------------------------------------------------
// 模型权限与端点事实（OD-ARCH-021）
//
// 这些值全部由宿主从实际 DSH 配置与本地设置读出，界面只负责显示与开启/撤销。
// 真正的放行由 Rust 宿主在其判定入口强制执行；前端不具备放行能力。
// ---------------------------------------------------------------------------

// 端点类别只回答“是不是本机回环”，**不作**组织归属承诺：地址特征无法证明端点
// 属于哪个组织，也无法证明数据是否离开所在组织。
export type ModelCategory = "local" | "private" | "public" | "unknown";

export interface ModelPermissions {
  local: boolean;
  private: boolean;
  public: boolean;
}

export interface AdmissionFacts {
  provider: string;
  model: string;
  endpoint: string | null;
  endpoint_host: string | null;
  category: ModelCategory;
  category_reason: string;
  basis: string[];
  leaves_device: boolean | null;
  configurable: boolean;
  permissions: ModelPermissions;
  allowed: boolean;
}

export interface AdmissionStatusResponse {
  ok: boolean;
  facts: AdmissionFacts | null;
  error: HostError | null;
  /** OD-ARCH-022：权限变更未确认停止旧引擎时为 true，此时宿主拒绝新提交。 */
  blocked?: boolean;
  block_reason?: string | null;
}

export interface PermissionChangeResponse {
  ok: boolean;
  permissions: ModelPermissions;
  engine_stopped: boolean;
  blocked?: boolean;
  note: string;
}

// ---------------------------------------------------------------------------
// 任务外壳（omnidesk-task-shell/1）
//
// 这些类型对应 desktop/src-tauri/src/task_shell.rs 的对外结构。
// 数值由本地确定性代码计算，UI 只展示，绝不自行统计或补齐。
// ---------------------------------------------------------------------------

/** 任务类型状态：只有 implemented 可执行；reserved 仅保留边界。 */
export type TaskTypeStatus = "implemented" | "reserved";

export interface TaskTypeInfo {
  task_type: string;
  title: string;
  status: TaskTypeStatus;
  data_scope: string;
  rule_asset: string | null;
  note: string;
}

export interface TaskTypeCatalog {
  shell_version: string;
  analysis_schema: string;
  types: TaskTypeInfo[];
}

export interface SampleInfo {
  sample_id: string;
  title: string;
  note: string;
  content: string;
}

export interface SampleCatalog {
  samples: SampleInfo[];
}

export interface CategoryStat {
  category: string;
  count: number;
  sum: number;
  mean: number;
  min: number;
  max: number;
}

export interface AnalysisResult {
  schema: string;
  rows: number;
  distinct_categories: number;
  total: number;
  mean: number;
  min: number;
  max: number;
  top_category: string | null;
  by_category: CategoryStat[];
  fingerprint: string;
}

/** 红线命中只含类别与计数，不回显命中原文。 */
export interface RedLineHit {
  kind: string;
  count: number;
  label: string;
}

export interface AnalysisRunResponse {
  ok: boolean;
  result: AnalysisResult | null;
  red_line_hits: RedLineHit[];
  error: string | null;
}

/**
 * 解释来源。只保留调用方可如实自证的两种：
 *   * user —— 使用者手写；
 *   * model_unverified —— 模型输出，但本阶段无法在代码层复核其成功终态。
 * 可伪造的 model（凭调用方传入的 task_state 字符串判定）已移除；
 * 可信模型来源需另行设计，不在当前范围。
 */
export type ExplanationSource = "user" | "model_unverified";

export interface SaveArtifactReceipt {
  path: string;
  fingerprint: string;
  bytes: number;
  written_at: number;
}

export interface LocalRootInfo {
  resolved: boolean;
  artifact_root: string | null;
  /** env_override = 开发/测试隔离变量覆盖；user = 用户在设置里选的；default = 默认目录 */
  source: "env_override" | "user" | "default" | null;
  configured_root: string | null;
  env_override: string | null;
  settings_path: string;
  usage_log: string;
  app_data_root: string;
  error: string | null;
}

/** 知识库根状态（OD-KB-001 P1）：只描述已保存的选择与目录是否可用，不含文件内容。 */
export interface KnowledgeVaultRootStatus {
  configured: boolean;
  root: string | null;
  exists: boolean;
  is_dir: boolean;
  error: string | null;
}

/** 知识库内一个文件的元数据。note = 可读正文；attachment = 只列元数据。 */
export interface KnowledgeVaultFile {
  relative_path: string;
  file_name: string;
  extension: string;
  bytes: number;
  modified: number | null;
  kind: "note" | "attachment";
}

export interface KnowledgeVaultSkipped {
  relative_path: string;
  reason: string;
}

export interface KnowledgeVaultError {
  relative_path: string;
  message: string;
}

/** 一次只读扫描的统计。每次扫描都在内存里，不落盘、不建索引。 */
export interface KnowledgeVaultScanStats {
  visited_entries: number;
  visited_dirs: number;
  files: number;
  notes: number;
  attachments: number;
  total_bytes: number;
  skipped_hidden: number;
  skipped_excluded: number;
  skipped_symlink: number;
  skipped_non_file: number;
  /** 超过深度上限而跳过的目录子树（只跳过该子树）。 */
  skipped_depth: number;
  errors: number;
  truncated: boolean;
  details_truncated: boolean;
}

export interface KnowledgeVaultScan {
  root: string;
  files: KnowledgeVaultFile[];
  skipped: KnowledgeVaultSkipped[];
  errors: KnowledgeVaultError[];
  stats: KnowledgeVaultScanStats;
}

/** 单篇笔记正文（只读）。sha256 供界面显示来源事实，不保存副本。 */
export interface KnowledgeVaultNote {
  relative_path: string;
  file_name: string;
  bytes: number;
  chars: number;
  extension: string;
  sha256: string;
  content: string;
}

/** P2-S01：Frontmatter 属性值。数字保留 YAML 原文形态，避免展示时变形。 */
export type KnowledgeVaultPropertyValue =
  | { kind: "text" | "number"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "null" }
  | { kind: "list"; value: string[] };

export interface KnowledgeVaultProperty {
  key: string;
  value: KnowledgeVaultPropertyValue;
}

export interface KnowledgeVaultParseWarning {
  code: string;
  message: string;
  key?: string | null;
}

export interface KnowledgeVaultFrontmatterSlice {
  raw: string;
  start_byte: number;
  end_byte: number;
  start_line: number;
  end_line: number;
  status: string;
}

/** 一篇笔记的只读解析结果；`raw` 与 `body` 都是原文切片，不做规范化。 */
export interface KnowledgeVaultParsedNote {
  raw: string;
  has_frontmatter: boolean;
  frontmatter: KnowledgeVaultFrontmatterSlice | null;
  body: string;
  body_start_byte: number;
  body_start_line: number;
  properties: KnowledgeVaultProperty[];
  tags: string[];
  aliases: string[];
  warnings: KnowledgeVaultParseWarning[];
}

export interface KnowledgeVaultSaveOutcome {
  relative_path: string;
  bytes: number;
  sha256: string;
  content: string;
  race_window: string;
}

export interface KnowledgeVaultPropertyFilter {
  key: string;
  value: string;
}

export interface KnowledgeVaultSearchQuery {
  keyword: string;
  tags: string[];
  properties: KnowledgeVaultPropertyFilter[];
  /** Plan 3：Wiki 页类型过滤（topic/entity/method/case/question/concept）；空串不过滤。 */
  wiki_type?: string;
}

export interface KnowledgeVaultSearchHit {
  relative_path: string;
  file_name: string;
  bytes: number;
  sha256: string;
  match_areas: string[];
  tags: string[];
  /** Plan 3：该笔记解析出的 Wiki 类型；非 Wiki 页为空串。 */
  wiki_type: string;
  property_count: number;
  warning_count: number;
  snippet: string | null;
  /** 原文件行号（1 起），包含 Frontmatter 占用的行数。 */
  snippet_line: number | null;
  keyword_hits: number;
}

export interface KnowledgeVaultSearchSkip {
  relative_path: string;
  reason: string;
}

export interface KnowledgeVaultSearchResponse {
  hits: KnowledgeVaultSearchHit[];
  notes_available: number;
  notes_examined: number;
  bytes_read: number;
  budget_bytes: number;
  budget_exhausted: boolean;
  hits_truncated: boolean;
  skipped: KnowledgeVaultSearchSkip[];
  query: KnowledgeVaultSearchQuery;
}

/** Plan 6 深度档返回的一页 Wiki 正文。 */
export interface KnowledgeDeepRetrievalPage {
  relative_path: string;
  file_name: string;
  title: string;
  wiki_type: string;
  role: "hit" | "adjacent" | "entity" | string;
  content: string;
  chars: number;
  truncated: boolean;
}

export interface KnowledgeDeepAdjacency {
  from_path: string;
  to_path: string;
  kind: "outlink" | "backlink" | string;
}

export interface KnowledgeDeepSourceTrace {
  source_id: string;
  wiki_path: string;
  raw_path: string;
  status: "resolved" | "unresolved" | "non_text" | "read_failed" | "no_paragraph" | string;
  excerpt: string;
  excerpted: boolean;
  matched_terms: string[];
}

/** knowledge_deep_query 返回值（Plan 6）。 */
export interface KnowledgeDeepQueryResponse {
  hits: KnowledgeDeepRetrievalPage[];
  adjacency: KnowledgeDeepAdjacency[];
  sources_trace: KnowledgeDeepSourceTrace[];
  gaps: string[];
  budget_used: number;
  budget_cap: number;
}

/** OD-ARCH-141：整理收件箱的宿主动作。 */
export interface KnowledgeIngestInit {
  root: string;
  index_path: string;
  created_dirs: string[];
  index_created: boolean;
}

export interface KnowledgeIngestPrepareFile {
  relative_path: string;
  chars: number;
}

export interface KnowledgeIngestPrepare {
  prompt: string;
  files: KnowledgeIngestPrepareFile[];
  /** OD-ARCH-144：inbox 原文，提交时作为红线扫描对象；与 prompt 同批。 */
  user_input_text: string;
  index_path: string;
  /** S5 补充三：已 approve 且哈希未变、已从 raw/ 批次排除的数量。 */
  skipped_processed: number;
}

export interface KnowledgeIngestApplyReport {
  ok: boolean;
  created: Array<{ relative_path: string; title: string; bytes: number }>;
  rejected_cards: Array<{ relative_path: string; reason: string }>;
  index_updated: boolean;
  moved: Array<{ from: string; to: string }>;
  move_errors: Array<{ relative_path: string; reason: string }>;
  errors: string[];
}

/** OD-KB-201 S1/S3：raw 准入回执与上传结果。 */
export interface KnowledgeRawAdmittedFile {
  original_name: string;
  relative_path: string;
  sha256: string;
  bytes: number;
  renamed: boolean;
  /** Plan 1：稳定 Source 标识（sha256 前 12 位，冲突时前 16 位）。 */
  source_id?: string;
  /** 同名不同内容时指向旧版本 Source。 */
  replaces?: string | null;
  extracted_chars?: number;
  empty_document?: boolean;
  parse_status?: string;
}

export interface KnowledgeRawAdmitReport {
  ok: boolean;
  admitted: KnowledgeRawAdmittedFile[];
  rejected: Array<{ relative_path: string; reason: string }>;
  /** 重复 sha256 被拒时回填已有 Source 标识。 */
  source_id?: string;
  /** 已准入但解析会失败的资料（不中断批次）。 */
  parse_failed?: Array<{ relative_path: string; reason: string }>;
  index_updated: boolean;
  index_path: string;
  errors: string[];
}

/** OD-KB-201 S2：治理文件中的一行。 */
export interface KnowledgeGovernanceRecord {
  at: string;
  action: string;
  subject: string;
  sha256: string;
  note: string;
}

/** OD-KB-201 S3：待审核的模型整理结果。 */
export interface KnowledgeReviewCard {
  relative_path: string;
  title: string;
  content: string;
  sources: string[];
}

export interface KnowledgeReviewItem {
  id: string;
  status: "pending" | "approved" | "request_changes" | "rejected" | string;
  created_at: number;
  decided_at: number | null;
  /** cards（普通整理卡）或 consolidation（Plan 5 的 critical 整合操作）。 */
  kind: "cards" | "consolidation" | string;
  /** 整合审核项所属批次；卡片审核为空串。 */
  batch_id: string;
  /** 整合审核项的幂等键（kplan op_id）；卡片审核为空串。 */
  source_op_id: string;
  /** 整合审核项包含的操作数；卡片审核为 0。 */
  operation_count: number;
  /** 整合审核项自包含的 kplan 摘要；卡片审核为 null。 */
  kplan: KnowledgeReviewKplan | null;
  card_count: number;
  cards: KnowledgeReviewCard[];
  source_paths: string[];
  parse_error: string | null;
  /** 阶段校验中未进入审核的卡片（如超长/重复），不落盘。 */
  rejected_cards: Array<{ relative_path: string; reason: string }>;
  warnings: string[];
}

/** Plan 5 kplan 里的一个操作；审核详情与批量确认直接消费。 */
export interface KnowledgeReviewKplanOperation {
  op_id: string;
  op: string;
  target: string;
  risk: "low" | "normal" | "critical" | string;
  atom_ids: string[];
  content: string;
  reason: string;
  replaces: string | null;
}

export interface KnowledgeReviewKplan {
  schema: string;
  batch_id: string;
  created_at: string;
  plan_id: string;
  operations: KnowledgeReviewKplanOperation[];
  source_atoms_file: string;
}

export interface KnowledgeReviewListing {
  items: KnowledgeReviewItem[];
  broken: number;
}

export interface KnowledgeReviewDecision {
  review: KnowledgeReviewItem;
  apply: KnowledgeIngestApplyReport | null;
  /** 整合审核项通过后单个 op 的执行结果；卡片审核为空。 */
  consolidation?: {
    ok: boolean;
    op_id: string;
    target: string;
    action: string;
    already_applied: boolean;
    new_sha256: string;
    diff_summary: string;
  } | null;
  governance_errors: string[];
}

/** Plan 7：统一审计报告的一条问题。 */
export interface KnowledgeAuditIssue {
  kind: string;
  severity: "info" | "warn" | string;
  subject: string;
  detail: string;
  /** 文件路径，必要时带行号，供界面直接定位。 */
  location: string;
}

export interface KnowledgeAuditReport {
  checked_at: number;
  trigger: string;
  issues: KnowledgeAuditIssue[];
  counts: Record<string, number>;
}

/** Plan 4：history.jsonl 的一行。 */
export interface WikiHistoryEntry {
  at: string;
  action: string;
  path: string;
  old_sha256: string;
  new_sha256: string;
  old_snapshot: string | null;
  diff_summary: string;
  task_id: string;
  op_id: string;
}

/** Plan 4：写入或回滚结果。 */
export interface WikiWriteResult {
  action: string;
  path: string;
  old_sha256: string;
  new_sha256: string;
  old_snapshot: string | null;
  diff_summary: string;
  op_id: string;
  already_applied: boolean;
  index_refreshed: boolean;
  index_issue: string | null;
}

/** Plan 8：.history/consolidation-*.json 的只读失败摘要。 */
export interface WikiConsolidationFailureItem {
  op_id: string;
  target: string;
  reason: string;
}

export interface WikiConsolidationFailureBatch {
  batch_id: string;
  created_at: string;
  failed: number;
  failures: WikiConsolidationFailureItem[];
}

export interface WikiConsolidationFailureSummary {
  reports: number;
  failed_batches: number;
  failed_operations: number;
  latest: WikiConsolidationFailureBatch[];
}

/** OD-KB-201 S4：确定性过期检查结果。 */
export interface KnowledgeExpiredItem {
  kind: "card" | "raw" | string;
  subject: string;
  date: string;
  age_days: number;
  source: string;
}

export interface KnowledgeQualityReport {
  threshold_days: number;
  scanned_at: number;
  expired: KnowledgeExpiredItem[];
  index_lines: number;
  raw_records: number;
}

/** P3-S02：索引里的一个笔记节点。orphan = 没有其他笔记指向它。 */
export interface KnowledgeVaultIndexNote {
  relative_path: string;
  file_name: string;
  sha256: string;
  bytes: number;
  backlink_count: number;
  outlink_count: number;
  orphan: boolean;
  lines: number;
  /** Frontmatter 标签（小写、去重）；P4 图谱按标签筛选使用。 */
  tags: string[];
  /** Frontmatter 别名（保留原始大小写）。 */
  aliases: string[];
  /** Plan 3：Wiki 页类型；非 Wiki 页为空串。旧索引快照缺该字段时为空串。 */
  wiki_type: string;
  /** Plan 3：Frontmatter sources 声明的 source_id 列表。 */
  sources: string[];
}

/** 一条引用的解析状态。只有 resolved 且 target_path 非空时才能跳转。 */
export type KnowledgeVaultLinkStatus =
  | "resolved"
  | "unresolved"
  | "ambiguous"
  | "external"
  | "attachment";

export type KnowledgeVaultAnchorStatus = "exact" | "unlocated";

export interface KnowledgeVaultIndexLink {
  id: string;
  source_path: string;
  /** wikilink / embed / markdown_link / markdown_image / autolink */
  kind: string;
  target_raw: string;
  display: string | null;
  anchor: string | null;
  block_anchor: boolean;
  status: KnowledgeVaultLinkStatus;
  /** 只有 resolved 时有值；其余状态不得作为跳转目标。 */
  target_path: string | null;
  /** attachment 时的根内路径；仅用于说明，不打开正文。 */
  attachment_path: string | null;
  candidates: string[];
  start_byte: number;
  end_byte: number;
  line: number;
  context: string;
  anchor_status: KnowledgeVaultAnchorStatus | null;
  anchor_line: number | null;
}

export interface KnowledgeVaultIndexIssue {
  relative_path: string;
  code: string;
  message: string;
}

export interface KnowledgeVaultIndexStats {
  notes: number;
  notes_scanned: number;
  bytes_read: number;
  budget_bytes: number;
  links: number;
  resolved: number;
  unresolved: number;
  ambiguous: number;
  external: number;
  attachments: number;
  orphans: number;
  warnings: number;
}

/** 内存索引快照；complete=false 时界面必须显式提示不完整。 */
export interface KnowledgeVaultIndex {
  generation: number;
  built_at: number;
  root: string;
  complete: boolean;
  incomplete_reason: string | null;
  notes: KnowledgeVaultIndexNote[];
  links: KnowledgeVaultIndexLink[];
  issues: KnowledgeVaultIndexIssue[];
  stats: KnowledgeVaultIndexStats;
  fingerprint: string;
}

export interface KnowledgeVaultNoteLinks {
  generation: number;
  note: KnowledgeVaultIndexNote;
  outgoing: KnowledgeVaultIndexLink[];
  backlinks: KnowledgeVaultIndexLink[];
}

/** 库根信息（OD-ARCH-086）：周报、工作记录与 @ 引用的共同根。
 *  知识库另由独立的 knowledge_vault_root 配置（OD-KB-001 P1）。 */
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

/** 工作记录临时层根（OD-WR-315）：工作记录、任务与回收目录的共同根。 */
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

/**
 * 随手记追加回执（OD-ARCH-089 S2）。
 *
 * 写入由宿主确定性完成，界面按回执显示真实结果：`ok=false` 时不能假装已记录。
 * `masked` 只报类别与数量，不回显原文。
 */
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

/**
 * 改日期回执（OD-ARCH-103 S3）。
 *
 * 只在本周文件内把一条记录从原日期段挪到目标日期段，正文不改写。
 * 失败时 `ok=false` 且文件一字未动。
 */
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

/**
 * 批量改日期里的一条结果（OD-ARCH-104）。
 *
 * 正文原样搬过去，不改写；回执逐条给出原日期 → 目标日期与目标段里的序号，
 * 界面照它显示「实际移动了哪几条」，用户能一眼核对。
 */
export interface WorklogMovedEntry {
  from_date: string;
  to_date: string;
  /** 原日期段里的序号（0 起）。 */
  index: number;
  /** 目标日期段里的序号（0 起）。 */
  new_index: number;
  text: string;
}

/**
 * 批量改日期回执（OD-ARCH-104）。
 *
 * 任一条对不上就整批拒绝、文件一字不动：此时 `ok=false`、`moves` 为空、
 * `error` 原样显示给用户。
 */
export interface WorklogMoveManyReceipt {
  ok: boolean;
  path: string | null;
  week: string;
  moves: WorklogMovedEntry[];
  backup: string | null;
  error: string | null;
}

/**
 * 并入上一条回执（OD-ARCH-132）。
 *
 * 只改目标条目的那一行：原句后面以「；」接上补充。其余行逐字节不变；
 * 定位不上、正文对不上或写入失败时 ok=false 且文件一字未动。
 */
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

/**
 * 改去向回执（OD-ARCH-099 S02）。
 *
 * 界面点选「进周报」只改这一条记录在周文件里的去向字段；不写周报正文。
 * 失败时 `ok=false` 且文件一字未动，`error` 原样显示给用户。
 */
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

/** 读当周工作记录（周报「有米」用）。文件不存在时 `exists=false`、`content` 为空。 */
export interface WorklogWeekRead {
  ok: boolean;
  exists: boolean;
  week: string;
  path: string | null;
  content: string;
  error: string | null;
}

/** 结构化周视图（OD-WR-311）：直接来自记录库的条目。 */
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

/**
 * 一份周文件 / 周报文件的元数据（OD-ARCH-091 W3）。
 *
 * 只有宿主扫描目录得出的事实：文件名、字节数、修改时间。文件名不合约定的一律跳过，
 * 由宿主统计进 `skipped`，前端不猜、不改名。
 */
export interface WorklogWeekFile {
  /** 归一后的 ISO 周，形如 `2026-W44`。 */
  week: string;
  file_name: string;
  path: string;
  bytes: number;
  modified_at: number;
}

/** 归档清单（OD-ARCH-091 W3）：周记录与周报两份文件列表，均按周倒序、新在前。 */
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

/** 读一份周报正文（OD-ARCH-091）。文件名必须是 `2026-W44-周报.md` 形状。 */
export interface WorklogReportRead {
  ok: boolean;
  exists: boolean;
  file_name: string;
  path: string | null;
  content: string;
  error: string | null;
}

/**
 * 对话分类（OD-ARCH-062 S1）：由宿主 `settings.v1` 持久化，界面只读这份列表。
 *
 * `key` 是内部键（plain/weekly/writing/project，或 `custom:...`），换显示名不改键，
 * 既有线程标签与成果目录因此零迁移。`resolved_dir` 只在映射可用时给出；
 * 映射越界或不存在时 `resolve_error` 必须显式展示，界面不得静默降级。
 */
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

export interface UsageRecord {
  record_id: string;
  schema: string;
  task_type: string;
  recorded_at: number;
  completed: boolean;
  usable: boolean;
  rework_kind: string;
  blocker: string;
  duration_bucket: string | null;
  reuse_willingness: boolean;
}

export interface UsageReadResult {
  records: UsageRecord[];
  unparsable_lines: number;
  path: string;
}

// ---------------------------------------------------------------------------
// 离线工作场景（合成数据，不调用模型）
// ---------------------------------------------------------------------------

export type OfflineScenario = "weekly_report" | "material_writing" | "project_management";

export interface WeeklyItem {
  date: string;
  item: string;
  status: "done" | "pending" | "blocked";
}

export interface WeeklySummary {
  schema: string;
  total: number;
  done: number;
  pending: number;
  blocked: number;
  items: WeeklyItem[];
  notes: string[];
}

export interface WritingPlan {
  schema: string;
  purpose: string;
  audience: string;
  sections: string[];
  missing: string[];
  template_used: string | null;
}

export interface ProjectItem {
  item: string;
  owner: string;
  due: string;
  /** 可选开始日期（OD-ARCH-098）。旧式五列行没有这一列，宿主返回 null。 */
  start: string | null;
  status: "not_started" | "in_progress" | "blocked" | "done";
  next_step: string;
  overdue: boolean;
}

export interface ProjectSummary {
  schema: string;
  total: number;
  done: number;
  in_progress: number;
  blocked: number;
  not_started: number;
  overdue: number;
  items: ProjectItem[];
  notes: string[];
}

/**
 * 项目事项的本地记录（OD-ARCH-102 S01）：应用数据根下的 project-items.v1.json。
 * 与 `ProjectItem` 的差别是不含 `overdue`（按当天现算），并带创建/更新时间。
 */
export type ProjectItemStatus = ProjectItem["status"];

export interface ProjectItemRecord {
  item: string;
  owner: string;
  due: string;
  start: string | null;
  status: ProjectItemStatus;
  next_step: string;
  created_at: number;
  updated_at: number;
}

export interface ProjectItemsListing {
  /** 实际存储文件（绝对路径；用于如实显示与排障）。 */
  path: string;
  items: ProjectItemRecord[];
  /** 首次使用或从 `.bak` 读回等情况的说明；正常时为 null。 */
  note: string | null;
  recovered_from_backup: boolean;
}

export interface ProjectItemsSaveReceipt {
  path: string;
  bytes: number;
  items: ProjectItemRecord[];
}

/** 项目实体（OD-KM-508）：work/项目/<project_id>.md。 */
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

/** 新建项目入参；project_id 省略由宿主生成。 */
export interface ProjectDraftInput {
  project_id?: string | null;
  name: string;
  goal?: string;
  status?: ProjectStatus | null;
  start?: string | null;
  end?: string | null;
}

/** 更新补丁；undefined = 不修改，空字符串 = 清空可选项。 */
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

/** 反向派生出的单个关联条目；project_id 为空表示不关联项目。 */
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

/** 项目概览（OD-KM-508）：关联全部反向派生，不存项目文件。 */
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

/** 项目复盘存档（OD-PRJ-601）：work/复盘/项目/<project_id>.md。 */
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

/** 素材十类（OD-KM-501 白名单）。 */
export type WritingMaterialType =
  | "工作事实"
  | "工作成果"
  | "数据素材"
  | "经验做法"
  | "典型案例"
  | "问题不足"
  | "制度依据"
  | "工作计划"
  | "领导部署"
  | "特色亮点";

export type WritingMaterialReviewStatus =
  | "待审核"
  | "已确认"
  | "已退回"
  | "已拒绝"
  | "已归档";

export type WritingMaterialSourceType =
  | "work_record"
  | "task"
  | "project"
  | "knowledge"
  | "user";

export interface WritingMaterialReviewRecord {
  at: string;
  action: string;
  reason: string;
}

/** 写作素材实体（OD-KM-501）：work/素材篮/<material_id>.md。 */
export interface WritingMaterial {
  schema: string;
  material_id: string;
  title: string;
  content: string;
  material_type: WritingMaterialType;
  source_type: WritingMaterialSourceType;
  source_id: string;
  /** 来源原文引用；user 来源收藏时可把正文作为引用传入。 */
  source_quote: string;
  source_location: string | null;
  related_task_ids: string[];
  related_project_id: string | null;
  related_knowledge_ids: string[];
  /** YYYY-MM-DD；未设置时为 null。 */
  event_date: string | null;
  created_at: string;
  updated_at: string;
  confidence: number;
  review_status: WritingMaterialReviewStatus;
  confirmation_status: "未确认" | "已确认";
  tags: string[];
  /** 审核记录只追加；不落 frontmatter。 */
  review_records: WritingMaterialReviewRecord[];
}

/** 用户主动收藏入参；source_id 省略时 user 来源自动记为 user。 */
export interface MaterialDraftInput {
  material_id?: string | null;
  title: string;
  content: string;
  material_type: WritingMaterialType;
  /** 省略时按 user 收藏落盘；指定其他来源时 source_id 应同时给出。 */
  source_type?: WritingMaterialSourceType;
  source_id?: string;
  /** source_type 为 user 时仍必填；可传 content。 */
  source_quote: string;
  source_location?: string | null;
  related_task_ids?: string[];
  related_project_id?: string | null;
  related_knowledge_ids?: string[];
  event_date?: string | null;
  confidence?: number | null;
  tags?: string[];
}

/** 编辑补丁；undefined = 不修改，空字符串 = 清空可选项。 */
export interface MaterialPatchInput {
  title?: string;
  content?: string;
  material_type?: WritingMaterialType;
  source_id?: string;
  source_quote?: string;
  source_location?: string;
  related_task_ids?: string[];
  related_project_id?: string;
  related_knowledge_ids?: string[];
  event_date?: string;
  confidence?: number;
  tags?: string[];
  /** 写入审核记录的一句话理由。 */
  reason?: string;
}

/** 素材列表过滤；日期按事件日期闭区间。 */
export interface MaterialFilter {
  material_type?: WritingMaterialType;
  review_status?: WritingMaterialReviewStatus;
  date_from?: string;
  date_to?: string;
  project_id?: string;
  task_id?: string;
}

export interface MaterialListing {
  items: WritingMaterial[];
  /** 读不出或 frontmatter 不合法的文件数。 */
  broken: number;
}

/** 来源追溯中的单个实体；found=false 时 note 说明原因。 */
export interface MaterialTraceEntity {
  id: string;
  found: boolean;
  title: string | null;
  location: string | null;
  note: string | null;
}

export interface MaterialSourceTrace {
  source_type: WritingMaterialSourceType;
  source_id: string;
  quote: string;
  quote_found: boolean;
  location: string | null;
  entity: MaterialTraceEntity;
  excerpt: string | null;
}

/** material_get 回执：素材 + 来源与关联实体定位。 */
export interface MaterialDetail {
  material: WritingMaterial;
  source: MaterialSourceTrace;
  related_tasks: MaterialTraceEntity[];
  related_project: MaterialTraceEntity | null;
  related_knowledge: MaterialTraceEntity[];
}

/** 素材删除回执：移入回收目录，并同步移除任务素材包与大纲映射。 */
export interface MaterialDeleteOutcome {
  material_id: string;
  trashed_path: string;
  tasks_updated: number;
  outlines_updated: number;
  /** 被标记为已停用的历史引用 / 核验记录行数（OD-WT-718）。 */
  references_superseded?: number;
}

/** 第四阶段素材查询入参（OD-KM-509）。审核状态省略时只返回已确认素材。 */
export interface MaterialQueryInput {
  keyword?: string;
  material_type?: WritingMaterialType;
  date_from?: string;
  date_to?: string;
  project_id?: string;
  review_status?: WritingMaterialReviewStatus;
}

export interface MaterialQuerySource {
  source_type: WritingMaterialSourceType;
  source_id: string;
  source_quote: string;
  source_location: string | null;
}

/** 关联实体定位；found=false 时 note 说明原因。 */
export interface MaterialQueryEntity {
  id: string;
  found: boolean;
  title: string | null;
  location: string | null;
  note: string | null;
}

export interface MaterialQueryRelations {
  tasks: MaterialQueryEntity[];
  project: MaterialQueryEntity | null;
  knowledge: MaterialQueryEntity[];
}

/** 关键词命中事实；关键词为空时全部为默认值。 */
export interface MaterialQueryMatch {
  title_hit: boolean;
  content_hit: boolean;
  keyword_hits: number;
  snippet: string | null;
}

/** 单条素材查询结果，含正文、来源、审核状态与关联实体。 */
export interface MaterialQueryItem {
  material_id: string;
  title: string;
  content: string;
  material_type: WritingMaterialType;
  source: MaterialQuerySource;
  review_status: WritingMaterialReviewStatus;
  confirmation_status: "未确认" | "已确认";
  event_date: string | null;
  tags: string[];
  related: MaterialQueryRelations;
  match_info: MaterialQueryMatch;
}

export interface MaterialQueryResponse {
  /** 归一化后的生效条件；review_status 已填入默认「已确认」。 */
  query: MaterialQueryInput & { review_status: WritingMaterialReviewStatus };
  items: MaterialQueryItem[];
  matched: number;
  /** 读不出或 frontmatter 不合法的素材文件数。 */
  broken: number;
}

/** 智能素材收集的五类区分标注（OD-WT-605）。 */
export type WritingCollectClass =
  | "confirmed_fact"
  | "ai_recommended"
  | "pending_review"
  | "reference_only"
  | "user_external";

/** 推荐依据类型（D-079 组合口径）。 */
export type WritingRecommendationBasis =
  | "已确认匹配"
  | "主题相关"
  | "项目关联"
  | "知识支撑";

export interface WritingCollectReason {
  basis: WritingRecommendationBasis;
  detail: string;
}

/** 同一标题关键词、不同年月的事件日期冲突对；只提示不合并。 */
export interface WritingCollectConflict {
  left_id: string;
  left_title: string;
  left_period: string;
  right_id: string;
  right_title: string;
  right_period: string;
  hint: string;
}

/** 一条推荐候选：素材（kind=material）或知识支撑（kind=knowledge）。 */
export interface WritingCollectItem {
  kind: "material" | "knowledge";
  class: WritingCollectClass;
  class_label: string;
  material_id: string | null;
  knowledge_id: string | null;
  title: string;
  content_summary: string;
  source: MaterialQuerySource;
  event_date: string | null;
  updated_at: string | null;
  review_status: string;
  related: MaterialQueryRelations;
  reasons: WritingCollectReason[];
  reason_text: string;
  conflict_ids: string[];
  conflict_hint: string | null;
  /** 仅「已确认」且正文与引用原文不同时为 true。 */
  suitable_for_direct_quote: boolean;
  pending_review: boolean;
  selected: boolean;
}

export interface WritingCollectInput {
  writing_id: string;
  filter?: MaterialFilter;
  /** 504/604 主题提示词；只在宿主本地词法检索。 */
  knowledge_hints?: string[];
  /** 默认 false：待审核素材不进推荐列表。 */
  include_pending?: boolean;
}

export interface WritingCollectResponse {
  writing_id: string;
  writing_title: string;
  topic: string;
  filter: MaterialFilter;
  include_pending: boolean;
  items: WritingCollectItem[];
  conflicts: WritingCollectConflict[];
  selected_material_ids: string[];
  selected_knowledge_ids: string[];
  material_count: number;
  knowledge_count: number;
  pending_count: number;
  conflict_count: number;
  broken_materials: number;
  knowledge_note: string | null;
}

/** 从工作记录带入选材候选：只读摘要，正文在勾选后按编号读取。 */
export interface WritingWorklogCandidate {
  record_id: string;
  title: string;
  record_date: string;
  /** 正文前 200 字以内摘要。 */
  summary: string;
}

export interface WritingWorklogCandidates {
  keyword: string;
  items: WritingWorklogCandidate[];
  broken: number;
}

/** 从工作任务带入选材候选：标题、状态与最近进展摘要。 */
export interface WritingTaskCandidate {
  task_id: string;
  title: string;
  state: WorkTaskState;
  progress_summary: string;
}

export interface WritingTaskCandidates {
  keyword: string;
  items: WritingTaskCandidate[];
  broken: number;
}

/** 用户采纳/排除/标注重点。说明会过宿主闸门并写入追加状态记录。 */
export interface WritingSelectInput {
  writing_id: string;
  adopt_material_ids?: string[];
  adopt_knowledge_ids?: string[];
  exclude_material_ids?: string[];
  exclude_knowledge_ids?: string[];
  highlight_material_ids?: string[];
  highlight_knowledge_ids?: string[];
  note?: string | null;
}

export interface WritingSelectStatusRecord {
  at: string;
  action: string;
  reason: string;
}

export interface WritingSelectResult {
  writing_id: string;
  selected_material_ids: string[];
  selected_knowledge_ids: string[];
  status: string;
  updated_at: string;
  status_records: WritingSelectStatusRecord[];
  changed: boolean;
  summary: string;
}

/** 写作素材联网检索的单条结果（anysearch 薄封装，未落盘）。 */
export interface WritingWebSearchItem {
  title: string;
  url: string;
  snippet: string;
  date: string | null;
}

export interface WritingWebSearchOutcome {
  query: string;
  masked: boolean;
  items: WritingWebSearchItem[];
  note: string | null;
}

/** 单页正文抽取结果（anysearch extract；未落盘）。 */
export interface WritingWebExtractOutcome {
  url: string;
  title: string | null;
  text: string;
  chars: number;
  source: string;
}

/** 文稿十二类（OD-WT-601 白名单）。 */
export type WritingDocumentType =
  | "月度总结"
  | "年度总结"
  | "专项汇报"
  | "经验交流"
  | "典型案例"
  | "调研报告"
  | "工作方案"
  | "领导讲话"
  | "工作简报"
  | "专题分析"
  | "会议发言"
  | "个人述职";

/** 写作任务九态（OD-WT-601 白名单）。 */
export type WritingTaskStatus =
  | "需求待整理"
  | "素材收集中"
  | "大纲待确认"
  | "写作中"
  | "待核验"
  | "待审核"
  | "已定稿"
  | "已归档"
  | "已取消";

export interface WritingStatusRecord {
  at: string;
  action: string;
  reason: string;
}

/** 写作任务实体（OD-WT-601）：work/写作/<writing_id>.md。 */
export interface WritingTask {
  schema: string;
  writing_id: string;
  title: string;
  document_type: WritingDocumentType;
  writing_purpose: string;
  audience: string;
  writing_period: string;
  topic: string;
  requirements: string;
  expected_length: string;
  writing_style: string;
  selected_material_ids: string[];
  selected_knowledge_ids: string[];
  document_id: string | null;
  status: WritingTaskStatus;
  created_at: string;
  updated_at: string;
  /** 状态记录只追加；不落 frontmatter。 */
  status_records: WritingStatusRecord[];
  /** 空白快速起稿创建；旧文件缺省 false。 */
  quick_start?: boolean;
  /** 本稿件模型偏好（OD-WT-812）；空表示跟随引擎当前路由。 */
  model_preference?: WritingModelPreference | null;
}

/**
 * 本稿件的模型偏好（OD-WT-812）。
 *
 * provider/model 是选模的必要条件；effort 可选，空表示跟随模型默认。
 * scope 记录偏好的作用域，任务文件里只有「本任务」。
 */
export interface WritingModelPreference {
  provider: string;
  model: string;
  effort?: string | null;
  scope?: string | null;
}

/**
 * 写作需求解析草稿（OD-WT-604）。
 * null = 用户没有说到或无法确定；缺失的关键条件在 questions 里逐条列出。
 */
export interface WritingRequirementDraft {
  document_type: WritingDocumentType | null;
  title: string | null;
  topic: string | null;
  writing_purpose: string | null;
  audience: string | null;
  writing_period: string | null;
  expected_length: string | null;
  writing_style: string | null;
  requirements: string[];
  questions: string[];
  confidence: number | null;
}

/** 解析准备回执：提示词与送模型前的原文（已过红线与掩码）。 */
export interface WritingRequirementPrompt {
  prompt: string;
  user_input_text: string;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 解析落地回执：草稿 + 是否已具备创建任务的最低条件。 */
export interface WritingRequirementApplied {
  draft: WritingRequirementDraft;
  ready_to_create: boolean;
}

/** 用户确认创建后的回执：任务实体 + 掩码计数。 */
export interface WritingTaskCreated {
  task: WritingTask;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 需求简报编辑（OD-WT-702）：只改允许的字段，状态经迁移命令单独处理。 */
export interface WritingBriefPatch {
  title?: string;
  document_type?: WritingDocumentType;
  writing_purpose?: string;
  audience?: string;
  writing_period?: string;
  topic?: string;
  requirements?: string;
  expected_length?: string;
  writing_style?: string;
  /** 写入状态记录的用户说明。 */
  reason?: string;
}

export interface WritingUpdateInput {
  writing_id: string;
  patch: WritingBriefPatch;
}

/** 大纲单章（OD-WT-606）：每章带写作重点、素材映射与预计字数。 */
export interface WritingOutlineSection {
  no: number;
  heading: string;
  sub_headings: string[];
  focus: string;
  material_ids: string[];
  knowledge_ids: string[];
  /** true = 本章沿用任务素材包；false = 只使用 material_ids（可为空）。 */
  inherit_materials?: boolean;
  expected_words: number;
}

/** 可编辑大纲 JSON。确认前由用户核对，确认后成为 outline.md。 */
export interface WritingOutline {
  title: string;
  writing_purpose: string;
  core_points: string[];
  sections: WritingOutlineSection[];
}

export interface WritingOutlineGenerateInput {
  writing_id: string;
  /** 从第 N 章起重新生成；省略 = 整份重写。 */
  start_no?: number | null;
}

export interface WritingOutlineSectionMaterialsInput {
  writing_id: string;
  section_no: number;
  material_ids: string[];
}

/** 大纲提示词回执：宿主过闸门后返回，模型调用由界面侧提交。 */
export interface WritingOutlinePrompt {
  prompt: string;
  template_key: string;
  template_label: string;
  material_count: number;
  knowledge_count: number;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface WritingOutlineConfirmInput {
  writing_id: string;
  outline: WritingOutline;
  note?: string | null;
}

/** 大纲确认/读取回执：结构化大纲、落盘 Markdown 与版本信息。 */
export interface WritingOutlineConfirmed {
  writing_id: string;
  status: WritingTaskStatus;
  outline: WritingOutline;
  markdown: string;
  version: number;
  updated_at: string;
  status_records: WritingStatusRecord[];
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 章节稿引用（OD-WT-607）：来源必须是任务已选素材或知识。 */
export interface WritingSectionCitation {
  source_kind: "material" | "knowledge";
  source_id: string;
  quote: string;
}

/** material-writing Skill 四分法。 */
export type WritingSectionSegmentKind = "事实" | "分析" | "判断" | "建议";

export interface WritingSectionSegment {
  kind: WritingSectionSegmentKind;
  text: string;
  quote?: string | null;
}

/** 章节稿候选：模型输出经宿主校验后才可确认。 */
export interface WritingSectionDraft {
  section_no: number;
  content: string;
  citations: WritingSectionCitation[];
  segments: WritingSectionSegment[];
}

export interface WritingSectionGenerateInput {
  writing_id: string;
  section_no: number;
}

/** 章节提示词回执：宿主过闸门后返回，模型调用由界面侧提交。 */
export interface WritingSectionPrompt {
  prompt: string;
  section_no: number;
  heading: string;
  material_count: number;
  knowledge_count: number;
  previous_summary: string;
  next_summary: string;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface WritingSectionConfirmInput {
  writing_id: string;
  draft: WritingSectionDraft;
  note?: string | null;
  /** 本次界面预览过、尚未确认的 AI 原稿纯正文；提供时宿主先保存 AI 版本快照。 */
  ai_draft_text?: string | null;
}

/** 章节确认/读取回执。content 为 null 表示该章尚未确认。 */
export interface WritingSectionState {
  writing_id: string;
  section_no: number;
  heading: string;
  content: string | null;
  confirmed: boolean;
  status: WritingTaskStatus;
  version: number;
  updated_at: string;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface WritingSectionConfirmed {
  writing_id: string;
  section_no: number;
  heading: string;
  content: string;
  status: WritingTaskStatus;
  version: number;
  updated_at: string;
  citations_added: number;
  all_sections_confirmed: boolean;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 草稿层单章（OD-WT-802）：章节号沿用大纲，正文按空行分段，纯文本。 */
export interface WritingDraftSection {
  section_no: number;
  content: string;
}

export interface WritingDraftGetInput {
  writing_id: string;
}

/** 草稿读取回执：draft 只含已写章节；base_version 用于保存时冲突检测。 */
export interface WritingDraftState {
  writing_id: string;
  base_version: number;
  current_version: number;
  updated_at?: string | null;
  draft: { sections: WritingDraftSection[] } | null;
  sections: WritingDraftSection[];
  has_conflict: boolean;
}

export interface WritingDraftSaveInput {
  writing_id: string;
  base_version: number;
  sections: WritingDraftSection[];
}

/** 保存回执沿用读取口径；has_conflict 为 true 时界面必须让用户重新载入或复制草稿。 */
export interface WritingDraftSaveResult {
  writing_id: string;
  base_version: number;
  current_version: number;
  has_conflict: boolean;
  updated_at: string;
  section_count: number;
}

export interface WritingDraftCommitInput {
  writing_id: string;
  note?: string | null;
}

export interface WritingDraftCommitResult {
  version: number;
  at: string;
  note?: string;
}

export interface WritingDraftDiscardInput {
  writing_id: string;
}

export interface WritingDraftDiscardResult {
  writing_id: string;
  discarded: boolean;
  at: string;
}

export interface WritingQuickStartInput {
  title?: string | null;
  document_type?: WritingDocumentType | null;
  seed_text?: string | null;
}

export type WritingReviseKind = "精简" | "扩展" | "语气" | "术语统一" | "消除重复";

export interface WritingSectionReviseInput {
  writing_id: string;
  section_no: number;
  paragraph_no?: number | null;
  instruction_kind: WritingReviseKind;
  instruction?: string;
}

export interface WritingSectionRevisePrompt {
  prompt: string;
  section_no: number;
  heading: string;
  paragraph_no: number | null;
  instruction_kind: WritingReviseKind;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 助手动作白名单（OD-WT-811）：宿主与前端共用首批八项。 */
export type WritingAssistantActionName =
  | "search_knowledge"
  | "search_worklog"
  | "search_tasks"
  | "search_web"
  | "save_material"
  | "generate_outline"
  | "generate_section"
  | "revise_selection";

export interface WritingAssistantAction {
  name: WritingAssistantActionName;
  params: Record<string, unknown>;
}

/** 助手提示词回执：宿主负责上下文裁剪与风格注入，模型调用由界面提交。 */
export interface WritingAssistantPrompt {
  prompt: string;
  context_digest?: unknown;
}

/** 模型输出落地回执：reply 始终展示，action 只允许白名单动作。 */
export interface WritingAssistantParsed {
  reply: string;
  action?: WritingAssistantAction | null;
}

/** 对话记录（assistant.jsonl）：前端只读展示，不本地持久化。 */
export interface WritingAssistantMessage {
  at?: string | null;
  role: "user" | "assistant" | "system";
  text: string;
  action?: WritingAssistantAction | null;
  result?: unknown;
  model?: string | null;
}

export interface WritingAssistantMessageDraft {
  role: "user" | "assistant";
  text: string;
  action?: WritingAssistantAction | null;
  result?: unknown;
  model?: string | null;
}

/** 消息日志回执；truncated 表示更早的记录被读取上限截掉。 */
export interface WritingAssistantHistory {
  messages: WritingAssistantMessage[];
  truncated?: boolean;
}

/** 一致性检查问题：kind 由宿主定义，界面按 severity 排序展示。 */
export interface WritingConsistencyIssue {
  kind: string;
  section_no: number;
  /** 段落序号，1 起；0 表示章节级问题。 */
  paragraph_no: number;
  description: string;
  severity: string;
}

export interface WritingConsistencyReport {
  writing_id: string;
  issues: WritingConsistencyIssue[];
  must_count?: number;
  important_count?: number;
  optional_count?: number;
}

/** 专题研究提示词与落地回执。 */
export interface WritingResearchPrompt {
  prompt: string;
  stage?: string;
  schema?: string;
}

export interface WritingResearchApplied {
  stage?: string;
  topic?: string;
  brief?: {
    summary: string;
    findings: Array<{ text: string; source_refs?: string[] }>;
    open_questions?: string[];
  } | string;
  plan?: { queries?: string[] };
  sources?: unknown[];
  [key: string]: unknown;
}

/** 写前思考（OD-WT-712）：观点依据只允许三类。 */
export type WritingThinkBasis = "事实" | "分析" | "判断";

export interface WritingThinkViewpoint {
  text: string;
  basis: WritingThinkBasis;
  /** 支撑素材编号；「事实」应有编号，分析与判断可为空。 */
  support_material_ids: string[];
}

export interface WritingThinkMaterialGap {
  gap: string;
  suggestion: string;
}

export interface WritingThinkOutlineSection {
  heading: string;
  focus: string;
}

/** 一个大纲方案，只作建议；不自动写入 outline.md。 */
export interface WritingThinkOutlineOption {
  title: string;
  approach: string;
  sections: WritingThinkOutlineSection[];
}

export interface WritingThinkResult {
  core_questions: string[];
  viewpoints: WritingThinkViewpoint[];
  material_gaps: WritingThinkMaterialGap[];
  outline_options: WritingThinkOutlineOption[];
}

export interface WritingThinkPrompt {
  prompt: string;
  writing_id: string;
  title: string;
  material_count: number;
  knowledge_count: number;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface WritingThinkAdoptInput {
  writing_id: string;
  viewpoints: string[];
  key_points: string[];
}

/** 核验对象十类（D-086，与 603 CheckObject 同口径）。 */
export type FactCheckObject =
  | "时间"
  | "数字"
  | "机构名"
  | "人员职务"
  | "工作事项"
  | "完成情况"
  | "工作成果"
  | "政策依据"
  | "案例事实"
  | "统计口径";

/** 核验结论八类（D-087）。 */
export type FactCheckConclusion =
  | "有直接来源支持"
  | "有间接来源支持"
  | "来源存在冲突"
  | "来源已过期"
  | "无法找到来源"
  | "属于分析判断"
  | "属于工作计划"
  | "属于表达性概括";

export type FactCheckResolution = "未处理" | "已接受" | "已修改" | "已删除来源项";

export interface FactCheckBasis {
  source_kind: "material" | "knowledge";
  source_id: string;
  quote: string;
}

/** factcheck.jsonl 的单条记录（603 结构）。 */
export interface FactCheckRecord {
  record_id: string;
  section_no: number;
  paragraph_no: number;
  check_object: FactCheckObject;
  conclusion: FactCheckConclusion;
  basis: FactCheckBasis[];
  fact_text: string | null;
  resolution: FactCheckResolution;
  checked_at: string;
  /** 依据中有素材被移出素材库时由标记行合并而来。 */
  superseded?: WritingSupersededSource | null;
}

/** 章节生成侧四分法标注；607 未落盘，界面把最近稿件的标注随核验传入。 */
export interface FactCheckAnnotationInput {
  section_no: number;
  paragraph_no?: number | null;
  kind: "事实" | "分析" | "判断" | "建议" | "计划" | "概括";
  text: string;
}

export interface FactCheckKnowledgeEvidenceInput {
  source_id: string;
  quote: string;
  outdated?: boolean;
}

export interface FactCheckRunInput {
  writing_id: string;
  knowledge_evidence?: FactCheckKnowledgeEvidenceInput[];
  annotations?: FactCheckAnnotationInput[];
}

export interface FactCheckConflictSide {
  section_no: number;
  paragraph_no: number;
  fact_text: string;
  value: string;
  time_scope: string | null;
  stat_scope: string | null;
}

/** 同一指标不同时间范围/统计口径/取值的并列提示；只提示，不合并。 */
export interface FactCheckScopeConflict {
  metric: string;
  reason: string;
  left: FactCheckConflictSide;
  right: FactCheckConflictSide;
}

export interface FactCheckStats {
  candidates: number;
  findings: number;
  scope_conflicts: number;
  annotations_used: number;
  annotations_skipped: number;
  direct_source: number;
  indirect_source: number;
  source_conflict: number;
  source_outdated: number;
  source_missing: number;
  analysis_judgment: number;
  work_plan: number;
  expressive_summary: number;
}

export interface FactCheckRunResult {
  writing_id: string;
  status: WritingTaskStatus;
  /** 运行后 factcheck.jsonl 的完整清单（含历史处理状态）。 */
  records: FactCheckRecord[];
  conflicts: FactCheckScopeConflict[];
  stats: FactCheckStats;
  appended: number;
  skipped_existing: number;
  warnings: string[];
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface FactCheckResolveInput {
  writing_id: string;
  record_id: string;
  resolution: "已接受" | "已修改" | "已删除来源项";
  note?: string | null;
}

export interface FactCheckResolveResult {
  record: FactCheckRecord;
  note: string | null;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 十维审阅维度（OD-WT-608 白名单），顺序与宿主一致。 */
export type WritingReviewDimension =
  | "事实准确性"
  | "数据准确性"
  | "政策制度表述"
  | "逻辑结构"
  | "章节衔接"
  | "内容重复"
  | "语言表达"
  | "文字规范"
  | "篇幅"
  | "与写作要求一致性";

/** 一条审阅问题：章节号 + 章节内段落号（从 1 起）。 */
export interface WritingReviewFinding {
  finding_id: string;
  dimension: WritingReviewDimension;
  section_no: number;
  paragraph_no: number;
  description: string;
  suggestion: string;
}

export interface WritingReviewInput {
  writing_id: string;
  /** 用户补充说明：审阅重点、必须核对的口径等。 */
  instruction?: string;
}

/** 十维审阅提示词回执；模型调用仍由界面侧提交，本命令不写文件。 */
export interface WritingReviewPrompt {
  prompt: string;
  writing_id: string;
  status: WritingTaskStatus;
  section_count: number;
  confirmed_section_count: number;
  dimension_count: number;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
  /** 写作审阅顺带执行的习惯检查；命中只附则，不阻断审阅。 */
  habits?: HabitCheckReport;
}

export interface WritingReviewApplyInput {
  writing_id: string;
  finding: WritingReviewFinding;
  /** 修订后的整章稿（用户编辑或经 607 修订通道产生）。 */
  draft: WritingSectionDraft;
  note?: string | null;
}

export interface WritingReviewApplied {
  writing_id: string;
  finding_id: string;
  dimension: WritingReviewDimension;
  section_no: number;
  paragraph_no: number;
  status: WritingTaskStatus;
  version: number;
  updated_at: string;
  citations_added: number;
  all_sections_confirmed: boolean;
  /** 「应用审阅问题 …」状态记录。 */
  trace: string;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 个人写作风格卡（OD-WT-708/709）：每类文稿一张，候选须用户确认才生效。 */
export type WritingStyleCardStatus = "candidate" | "active" | "disabled";

/** 单个风格维度：概述 ≤200 字，规则每条 ≤80 字、最多 8 条。 */
export interface WritingStyleDimension {
  summary: string;
  rules: string[];
}

/** 六类维度键名为契约中文名，与宿主 JSON 一一对应。 */
export interface WritingStyleDimensions {
  "用词": WritingStyleDimension;
  "句式": WritingStyleDimension;
  "段落结构": WritingStyleDimension;
  "论述方式": WritingStyleDimension;
  "格式惯例": WritingStyleDimension;
  "禁忌": WritingStyleDimension;
}

export interface WritingStyleExample {
  quote: string;
  source_note: string;
}

export interface WritingStyleAntiExample {
  quote: string;
  note: string;
}

export interface WritingStyleCard {
  schema: string;
  document_type: WritingDocumentType;
  dimensions: WritingStyleDimensions;
  examples: WritingStyleExample[];
  anti_examples: WritingStyleAntiExample[];
  status: WritingStyleCardStatus;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
}

/** 候选草稿：状态与时间戳由宿主写入。 */
export interface WritingStyleCardDraft {
  document_type: WritingDocumentType;
  dimensions: WritingStyleDimensions;
  examples: WritingStyleExample[];
  anti_examples: WritingStyleAntiExample[];
}

export interface WritingStyleCardIssue {
  file: string;
  reason: string;
}

export interface WritingStyleCardList {
  items: WritingStyleCard[];
  broken: number;
  issues: WritingStyleCardIssue[];
}

export interface WritingStyleCardDeleted {
  document_type: WritingDocumentType;
  slug: string;
}

export type WritingVersionSource = "user" | "ai";
export type WritingVersionScope = "outline" | "section" | "full";

/** manifest.json 的一条版本记录（OD-WT-602）。 */
export interface WritingVersionEntry {
  version: number;
  at: string;
  source: WritingVersionSource;
  scope: WritingVersionScope;
  note: string;
  content_sha256: string;
}

export interface WritingVersionDiffSummary {
  previous_version: number;
  changed_paragraphs: number;
  added: number;
  removed: number;
  modified: number;
  changed_paragraph_nos: number[];
}

/** 版本列表条目：manifest 元数据 + 相对上一同类型版本的段落差异摘要。 */
export interface WritingVersionSummary extends WritingVersionEntry {
  current: boolean;
  diff: WritingVersionDiffSummary | null;
}

export interface WritingVersionList {
  writing_id: string;
  current_version: number;
  updated_at: string;
  versions: WritingVersionSummary[];
}

export type WritingParagraphChangeKind = "新增" | "删除" | "修改";

export interface WritingParagraphChange {
  paragraph_no: number;
  kind: WritingParagraphChangeKind;
  before: string | null;
  after: string | null;
}

export interface WritingParagraphDiff {
  changed_paragraph_nos: number[];
  changes: WritingParagraphChange[];
}

export interface WritingVersionDiffInput {
  writing_id: string;
  from_version: number;
  to_version: number;
}

export interface WritingVersionDiff {
  writing_id: string;
  from: WritingVersionEntry;
  to: WritingVersionEntry;
  diff: WritingParagraphDiff;
}

export interface WritingVersionRestoreInput {
  writing_id: string;
  version: number;
  /** 恢复必须由用户显式确认。 */
  confirmed: boolean;
}

export interface WritingVersionRestored {
  writing_id: string;
  restored_version: number;
  new_version: WritingVersionEntry;
  status: WritingTaskStatus;
  updated_at: string;
  status_records: WritingStatusRecord[];
}

/** 文稿导出格式（OD-WT-613）：Markdown 三态，其余固定正式稿。 */
export type WritingExportFormat = "md" | "docx" | "pdf" | "html";
export type WritingExportMode = "formal" | "review" | "working";

export interface WritingExportInput {
  writing_id: string;
  format: WritingExportFormat;
  mode?: WritingExportMode;
  /** 绝对路径；缺省时写入应用数据根 exports/写作/<writing_id>/。 */
  target_dir?: string | null;
}

/** manifest.json 的 export_receipts 条目（602 结构）。 */
export interface WritingExportReceipt {
  format: string;
  at: string;
  path: string;
}

export interface WritingExportOutcome {
  writing_id: string;
  format: WritingExportFormat;
  mode: WritingExportMode;
  path: string;
  engine: string;
  simplified: boolean;
  receipt: WritingExportReceipt;
  notes: string[];
}

/** 归档回执里的核验统计（OD-WT-614）：八类结论固定全量返回，缺省为 0。 */
export interface WritingFactCheckCount {
  conclusion: FactCheckConclusion;
  count: number;
}

/** 用户勾选的可复用内容；未勾选项不进入治理通道。 */
export interface WritingKnowledgeSelection {
  title: string;
  content: string;
  source_quote?: string;
}

export interface WritingArchiveInput {
  writing_id: string;
  /** true 只读预览归档清单；false 才写知识库并推进状态。 */
  preview?: boolean;
}

/** 归档记录关联：任务、素材、知识、核验统计、版本与导出清单。 */
export interface WritingArchiveAssociation {
  writing_id: string;
  title: string;
  status: WritingTaskStatus;
  version: number;
  selected_material_ids: string[];
  selected_knowledge_ids: string[];
  factcheck_counts: WritingFactCheckCount[];
  export_receipts: WritingExportReceipt[];
  already_archived: boolean;
  archive_path: string | null;
  knowledge_candidates: WritingKnowledgeSelection[];
}

export interface WritingArchiveOutcome {
  preview: boolean;
  can_archive: boolean;
  blocked_reason: string | null;
  association: WritingArchiveAssociation;
  /** 归档执行后的知识库回执；预览时为 null。 */
  vault: ArchiveReceipt | null;
  manifest_receipt: WritingExportReceipt | null;
  status_after: WritingTaskStatus;
}

export interface WritingKnowledgeFeedbackInput {
  writing_id: string;
  selections: WritingKnowledgeSelection[];
}

export interface WritingKnowledgeFeedbackOutcome {
  writing_id: string;
  ok: boolean;
  selected_count: number;
  admitted: KnowledgeRawAdmittedFile[];
  rejected: Array<{ relative_path: string; reason: string }>;
  index_updated: boolean;
  index_path: string;
  errors: string[];
  note: string;
}

/** 用户触发的状态迁移（OD-WT-613）：宿主按 601 合法表校验。 */
export interface WritingStatusTransitionInput {
  writing_id: string;
  to: WritingTaskStatus;
  reason?: string | null;
}

/** 来源停用派生状态（OD-WT-718）：素材移出素材库后按追加标记合并，历史行不改写。 */
export interface WritingSupersededSource {
  at: string;
  material_id: string;
  reason: string;
}

/** citations.jsonl 的单条记录（603 结构）。 */
export interface WritingCitationRecord {
  record_id: string;
  section_no: number;
  paragraph_no: number;
  source_kind: "material" | "knowledge";
  source_id: string;
  quote: string;
  linked_at: string;
  /** 读取时合并出的派生状态；有值时来源已停用。 */
  superseded?: WritingSupersededSource | null;
}

/** citations / factcheck 只读查询（OD-WT-613）。 */
export interface WritingRecordsQueryInput {
  writing_id: string;
  kind?: "citations" | "factcheck" | null;
  section_no?: number | null;
  paragraph_no?: number | null;
  conclusion?: FactCheckConclusion | null;
  resolution?: FactCheckResolution | null;
}

export interface WritingRecordsQueryResult {
  writing_id: string;
  citations: WritingCitationRecord[];
  fact_checks: FactCheckRecord[];
}

/** 审核动作（OD-KM-506）：宿主同时接受英文与中文动作名。 */
export type MaterialReviewAction =
  | "confirm"
  | "return"
  | "reject"
  | "defer"
  | "archive";

/** 三个离线流程共用的响应外壳：model_step 恒为「受准入阻塞、未验证」。 */
export interface OfflineFlowResponse<T> {
  ok: boolean;
  markdown: string | null;
  model_step: string;
  error: string | null;
  summary?: T;
  plan?: WritingPlan;
}

export interface WorkflowSample {
  sample_id: string;
  title: string;
  note: string;
  content: string;
}

/** 离线流程包：只含展示文本，由仓库外的 config/offline-flows.v1.json 提供。 */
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

/** 用户明确选择的材料文件（只读、单文件、有界；不含任何目录扫描结果）。 */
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

/** 可作为 @ 引用的文件（只含元数据；OD-ARCH-077 S1）。 */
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

/** 已保存离线成果的只读摘要；不含正文。 */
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

// ---------------------------------------------------------------------------
// 会话连续性与任务恢复（OD-ARCH-017）
//
// 只含元数据，不含任何会话正文。字段与
// engine/omnidesk_engine/acp_adapter.py 的 SessionListing / TaskLedgerListing
// 一一对应；UI 不得自行推导“可恢复”。
// ---------------------------------------------------------------------------

/** 会话记录结构是否可解析；不代表 resume 一定成功。 */
export interface SessionSummary {
  engine_session_id: string;
  /** 不含路径或目录名的稳定展示标识。 */
  workspace_label: string;
  /** 不透明工作区标识；重开时原样回传，界面不得自行拼路径。 */
  workspace_token: string;
  workspace_exists?: boolean;
  metadata_valid: boolean;
  resume_status: "unverified" | "resumed" | "failed";
}

export interface SessionGroup {
  workspace_label: string;
  workspace_token: string;
  sessions: SessionSummary[];
}

export interface SessionListing {
  groups: SessionGroup[];
  total: number;
  skipped_invalid: number;
  next_cursor: string | null;
  note: string;
}

/** 重开会话的结果。resumed=true 只说明引擎接受了恢复，不表示任务续跑。 */
export interface SessionRecovery {
  engine_session_id: string;
  resumed: boolean;
  workspace_label: string;
  workspace_token: string;
  config_option_count: number;
  evidence: string;
  note: string;
}

/** 任务台账元数据。刻意不含 content / 事件流。 */
export interface TaskRecordSummary {
  omni_task_id: string;
  state: string;
  created_at: number;
  state_since: number;
  engine_session_id: string | null;
  cancel_phase: string;
  persistence: string;
  session_mode: string;
  ttfb_seconds: number | null;
  error_code: string | null;
  error_message: string | null;
}

export interface TaskLedgerListing {
  records: TaskRecordSummary[];
  skipped_invalid: number;
  limit: number;
  note: string;
}

export interface RecoveredTaskStatus {
  omni_task_id: string;
  status: TaskState;
  evidence_source: string;
  since: number;
  engine_session_id?: string | null;
  note: string;
}

/** 重启后的任务状态重建结果；replayed 恒为 false 才符合“不自动重放”。 */
export interface TaskRecovery {
  omni_task_id: string;
  status: RecoveredTaskStatus;
  replayed: boolean;
  evidence: string;
  note: string;
}

/** 各 DSH Profile 的模型候选（只含非机密字段；OD-ARCH-041 提取为具名类型以便缓存）。 */
export interface ModelRouteListing {
  ok: boolean;
  engine_profile: string;
  overlay: string;
  profiles: Array<{
    profile: string;
    error?: string;
    default: { provider: string | null; model: string | null } | null;
    providers: Array<{
      id: string;
      displayName: string;
      api: string | null;
      apiKeyEnv: string | null;
      baseURL: string | null;
      models: string[];
      /**
       * DSH 配置转储里的完整非机密模型条目（含 name / contextWindow /
       * reasoningEfforts 映射 / compat）。`models` 只是 id 列表；保存前的
       * 思考档位预检要读这里。字段可能因 Profile 层不同而缺失。
       */
      modelEntries?: Array<Record<string, unknown>>;
    }>;
  }>;
}

/** 配置解释（OD-ARCH-173 阶段 5）：只含计数与来源，不含正文或凭证。 */
export interface DiagnosticsPromptSegments {
  chars: number;
  segments: number;
  buckets: Record<string, number>;
}

export interface DiagnosticsSession {
  file: string;
  size_bytes: number;
  modified_at: number;
  provider: string | null;
  model: string | null;
  context_window: number | null;
  system_prompt: DiagnosticsPromptSegments;
  injected_chars: Record<string, number>;
  tool_calls: number;
  tool_names: string[];
  approvals: number;
  retries: number;
  assistant_attempts: number;
  compactions: number;
}

export interface DiagnosticsRoute {
  overlay_present: boolean;
  overlay_path: string;
  provider: string | null;
  model: string | null;
  reasoning_effort: string | null;
  provider_api: string | null;
  provider_base_url: string | null;
}

export interface DiagnosticsPreset {
  id: string;
  label: string;
  source: string;
  plugins: Array<{ id: string; name: string }>;
}

export interface DiagnosticsMetadata {
  ok: boolean;
  profile: string | null;
  route: DiagnosticsRoute | null;
  preset: DiagnosticsPreset | null;
  session: DiagnosticsSession | null;
  notes: string[];
}

// ---------------------------------------------------------------------------
// 模型目录（OD-ARCH-048，web-api 通道直读 session/modelCatalog）
// ---------------------------------------------------------------------------

/** 一个模型支持的思考等级（DSH `reasoning.efforts`）。 */
export interface ModelCatalogEffort {
  id: string;
  name: string;
  description: string;
}

/** 目录里的单个模型（非机密：只有标识、名称、描述与思考等级）。 */
export interface ModelCatalogEntry {
  id: string;
  name: string;
  description: string;
  provider: string;
  provider_name: string;
  /**
   * 思考档位。归一化目录通常给空数组；缺省表示当前响应没有这一项，
   * 两种情况都不能单独当作「已声明为空」——切换预检会再看 Profile 声明。
   */
  efforts?: ModelCatalogEffort[] | null;
  default_effort: string | null;
}

/** 按 provider 分组的模型目录。 */
export interface ModelCatalogGroup {
  id: string;
  name: string;
  models: ModelCatalogEntry[];
}

/**
 * 引擎模型目录。
 *
 * `available=false` 表示当前通道不支持（ACP）或目录读取失败，界面必须回退到
 * Profile 候选列表，而不是伪造一份目录。
 */
export interface EngineModelCatalog {
  available: boolean;
  channel: string;
  default?: { provider?: string | null; model?: string | null; effort?: string | null };
  routable_providers?: string[];
  groups?: ModelCatalogGroup[];
  models?: ModelCatalogEntry[];
  failures?: Array<Record<string, unknown>>;
  /** unavailable 时的真实原因（引擎错误码 + 消息），原样展示。 */
  reason?: string;
}

// ---------------------------------------------------------------------------
// 待确认写操作与调度（OD-ARCH-046）
// ---------------------------------------------------------------------------

/** 待确认写操作的展示视图：由宿主生成，**不含正文**。 */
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

/**
 * 场景状态条的聚合数字（OD-ARCH-060 S1/S5）。
 *
 * 全部由宿主机从已落盘的记录与成果元数据数出来：不读正文、不调模型。
 */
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

/** 纪检 Profile 声明里的一个场景入口（OD-ARCH-051 S3）。 */
export interface ProfileSceneEntry {
  id: "home" | "report" | "writing" | "project";
  label: string;
  icon: "brand" | "note" | "book" | "checklist" | "history";
  note?: string;
}

export interface ProfileDecl {
  schema: string;
  display_name: string;
  scenes: ProfileSceneEntry[];
}

/** `profileDecl()` 的返回值：声明本体 + 落盘路径 + 载入指纹。null = 当前 Profile 没有声明。 */
// ---------------------------------------------------------------------------
// Profile 规则资产（OD-ARCH-068）
//
// 平台代码不内置任何行业规则：红线词表、写作铁律、场景规则与思考档、隐私策略
// 全部来自用户可编辑的 `<数据根>/profiles/<Profile 名>/rules.json`（随 Profile 挂载）。
// 结构必须与 Rust `profile_rules::ProfileRules` 对齐（schema 校验在宿主侧）。
// ---------------------------------------------------------------------------

/** 隐私处理方式：mask=掩码后放行；reject=命中即拒绝；off=不处理。 */
export type PrivacyMode = "mask" | "reject" | "off";

/** 场景默认思考档；default 表示不写该参数（跟随模型）。 */
export type ThinkingLevel = "default" | "off" | "low" | "medium" | "high" | "max";

export interface SceneSkillBinding {
  skills: string[];
  max_injected?: number;
}

export interface ProfileSceneRules {
  /** 与 Rust `SceneRules` 对齐：多行文本，不是数组。 */
  rules: string;
  /** 期望输出章节（每行一个）；空串表示不强制章节。 */
  sections: string;
  thinking: ThinkingLevel;
}

/** Agent 角色声明（OD-HAR-203，rules.json v3）。只描述归属，不改变运行行为。 */
export interface ProfileAgentDecl {
  label: string;
  scenes: string[];
  skills: string[];
  permission_profile?: string | null;
}

export interface ProfileRules {
  schema: string;
  profile: string;
  global: {
    writing_rules: string[];
    redline_keywords: string[];
    privacy: { id_card: PrivacyMode; phone: PrivacyMode };
    privacy_keywords: { id_card: string[]; phone: string[] };
  };
  scenes: Record<string, ProfileSceneRules>;
  skill_bindings?: Record<string, SceneSkillBinding>;
  /** 旧规则文件没有该字段。 */
  agents?: Record<string, ProfileAgentDecl>;
}

/**
 * 一次读取规则资产的结果。
 *
 * `loaded=false` 有两种含义，靠 `error` 区分：
 *   无 error  → 文件不存在（纯净底座，零规则）；
 *   有 error  → 文件损坏（提交会被宿主拒绝，界面必须显式提示）。
 */
export interface ProfileRulesView {
  loaded: boolean;
  path: string;
  text: string | null;
  content_sha256: string | null;
  rules: ProfileRules | null;
  error: string | null;
  default_available: boolean;
  /** 可绑定的 Skill 清单，由后端下发（与 Rust ALLOWED_SKILLS 同源，OD-ARCH-129）。 */
  allowed_skills?: string[];
  /** 该 Profile 自带的 Skill（`profiles/<名字>/skills/`，OD-ARCH-131）。 */
  local_skills?: string[];
  /** 当前 Profile 不允许安装出厂规则包时的原因（OD-ARCH-106：只有基础标准会给出）。 */
  default_blocked_reason?: string | null;
  /** 旧单文件规则包迁移到当前 Profile 目录失败的原因（OD-ARCH-106）。
   *  与 `error` 区别：`error` 会拦住模型提交，这个只提示，不影响使用。 */
  migration_warning?: string | null;
  skill_contents?: Record<string, string>;
}

export interface ProfileRulesSaveReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  digest: string;
  note: string;
  /**
   * 保存绑定后立刻收敛运行时 skills/ 的结果（OD-ARCH-130）。
   * 只有「保存 Skill 绑定」这条回执带这个字段；普通规则保存没有。
   * 缺省或 ok=false 时，绑定已经写进 rules.json，但这几个 Skill 还没进运行时目录。
   */
  skills?: BoundSkillSync;
}

// ---------------------------------------------------------------------------
// 出站敏感词典与硬阻断词（OD-MASK-160e）
//
// 文件固定为 <数据根>/config/sensitive-dict.v1.json，内容 schema 为 v2。
// 实体会被换成自然掩码；阻断词命中则整条拒绝，不触达模型。
// ---------------------------------------------------------------------------

export type SensitiveDictType = "PERSON" | "BRANCH" | "ORG" | "CUSTOM";

/** 阻断类别；出厂样例只放虚构词。 */
export type BlockCategory = "political" | "porn" | "leader" | "custom";

export interface SensitiveDictEntry {
  type: SensitiveDictType;
  value: string;
  aliases?: string[];
}

export interface SensitiveBlockTerm {
  term: string;
  category: BlockCategory;
}

export interface SensitiveDictView {
  path: string;
  exists: boolean;
  schema: string;
  entries: SensitiveDictEntry[];
  blocklist: SensitiveBlockTerm[];
  bytes: number;
  /** 文件损坏时的原因；此时界面不能把它当成空词表静默覆盖。 */
  error: string | null;
}

export interface SensitiveDictSaveReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  bytes: number;
  note: string;
}

/** 「保存绑定后立刻收敛 Skill」的回执（OD-ARCH-130）。 */
export interface BoundSkillSync {
  ok?: boolean;
  profile?: string;
  standard?: boolean;
  /** 绑定里点到的 Skill。 */
  wanted?: string[];
  /** 这次新补进运行时目录的。 */
  filled?: string[];
  /** 本来就在运行时目录、这次没动的。 */
  kept?: string[];
  /** 从停放区归位的。 */
  returned?: string[];
  /** 解绑后被移入停放区的。 */
  parked?: string[];
  /** 找不到正文来源的（仓库与内嵌副本都没有）。 */
  missing_source?: string[];
  /** 写盘失败的，逐条带原因。 */
  failed?: string[];
  note?: string;
}

/** 一次「场景 → Skill」绑定的提交项（OD-ARCH-129）。空数组表示该场景不预注入。 */
export interface SkillBindingChoice {
  scene: string;
  skills: string[];
}

/** 能力管理（OD-ARCH-072）：一个 Skill 的只读条目。 */
export interface CapabilitySkill {
  /** 目录名，也就是 rules.json 里 skill_bindings 写的标识。 */
  id: string;
  name: string;
  description: string | null;
  /** Unix 秒；null 表示读不到修改时间。 */
  modified_at: number | null;
  path: string;
  /** 本 Profile 挂在哪几个场景上（OD-ARCH-107）；空 = 只是磁盘上有。 */
  bindings: SkillBinding[];
}

/** 一条「场景 → Skill」绑定。 */
export interface SkillBinding {
  scene: string;
  /** 1 起的绑定顺序。 */
  order: number;
  max_injected: number;
  /** order <= max_injected：真的会进预注入。 */
  effective: boolean;
  /** 宿主读到了 SKILL.md 正文。 */
  resolved: boolean;
}

/** 绑定了却读不到正文的条目。 */
export interface MissingSkillBinding {
  scene: string;
  skill: string;
}

/** 能力管理：一个插件（bundle）的当前状态。 */
export interface CapabilityPlugin {
  name: string;
  version: string | null;
  enabled: boolean;
  builtin: boolean;
  installed: boolean;
}

export interface CapabilityView {
  profile_dir: string;
  manifest_path: string;
  skills_dir: string;
  skills: CapabilitySkill[];
  plugins: CapabilityPlugin[];
  /** 当前是否基础标准（干净底座）。 */
  standard: boolean;
  /** 当前 Profile 的规则包是否加载成功。 */
  rules_loaded: boolean;
  /** 规则包损坏的原因；没有规则文件时为 null。 */
  rules_error: string | null;
  /** 规则包声明的 Profile 名。 */
  rules_profile: string | null;
  /** 会被预注入的 Skill 目录名。 */
  preinjected: string[];
  missing_bindings: MissingSkillBinding[];
  market_installed: boolean;
  market_enabled: boolean;
  market_version: string | null;
  notes: string[];
}

export interface CapabilityReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  note: string;
}

export interface ProfileDeclPayload {
  decl: ProfileDecl;
  path: string;
  /** 载入时文件内容的 SHA-256；用于判断运行期间文件是否被改动（需重启生效）。 */
  content_sha256: string;
  /** 声明原文（设置页编辑框载入用；保存前由宿主重新校验）。 */
  text: string;
}

// ---------------------------------------------------------------------------
// 原生设置页：模型与端点（OD-ARCH-053）
//
// 这里**没有**密钥字段：密钥只经官方凭据接口写入 DSH 凭据服务，
// 宿主从不把它回传给界面。界面只知道「是否已配置 / 来自哪一层」。
// ---------------------------------------------------------------------------

export interface ModelEntry {
  id: string;
  name: string;
  /** 上下文窗口（token）。只写配置；端点是否真支持要另行核实。 */
  contextWindow?: number | null;
  /**
   * 用户逐模型手动声明的思考档位（OD-ARCH-181）。写进 DSH 的 reasoningEfforts：
   * 声明后档位会出现在模型选择器并可通过 selectModel 生效；声明不实会在真实
   * 调用时报错，由用户修正。未声明时沿用 Profile / 宿主已验证清单。
   */
  reasoningEfforts?: Record<string, string> | null;
}

export interface ProviderSettings {
  /** provider 标识，也是 DSH 配置里的键名，必须唯一。 */
  provider: string;
  display_name: string;
  base_url: string;
  api: string;
  /** DSH 配置里的 apiKeyEnv 引用名（非机密），每个提供商必须不同。 */
  api_key_ref: string;
  models: ModelEntry[];
  reasoning_effort?: string | null;
  /** auto 跟随模型；disabled 对支持 thinking 参数的端点显式关闭。 */
  thinking_mode?: string | null;
}

export interface DefaultRoute {
  provider: string;
  model: string;
}

/** 多提供商模型档案（v2）。每个提供商各存模型、地址与凭据引用。 */
export interface ModelSettings {
  schema: string;
  providers: ProviderSettings[];
  default: DefaultRoute;
  /**
   * 旧版遗留字段：任务等待上限（秒）。2026-10-23 起宿主不再向引擎下发等待上限，
   * 任务只在正常完成、底座报错/断流或用户取消时结束。字段保留只为兼容旧配置，
   * 仍需原样回传，否则保存会丢掉旧值。
   */
  task_timeout_seconds?: number;
  /**
   * 旧版遗留字段：联网检索等待上限（秒）。同 task_timeout_seconds，已不再参与
   * 任何收尾判断，仅为兼容旧配置而保留。
   */
  search_task_timeout_seconds?: number;
}

/** 凭据状态。值永不下发，只有这三项事实。 */
export interface ModelKeyStatus {
  configured: boolean;
  source?: string | null;
  writable: boolean;
}

export interface ModelSettingsView {
  ok: boolean;
  settings: ModelSettings | null;
  error: string | null;
  config_path: string;
  overlay_path: string;
  overlay_present: boolean;
  app_root: string;
  /** 凭据引用名 → 状态。只含 configured/source/writable，永不含值。 */
  key_status: Record<string, ModelKeyStatus> | null;
  key_error: string | null;
  /** 旧版单提供商配置文件路径（仅在迁移时用到）。 */
  legacy_config_path?: string;
}

export interface ModelSettingsSaveReceipt {
  ok: boolean;
  config_path: string;
  overlay_path: string;
  key_written: boolean;
  key_error: string | null;
  engine_stopped: boolean;
  route: unknown;
  note: string;
}

/**
 * 「测试连接 / 拉模型列表」的结果（OD-ARCH-054 S1/S2）。
 *
 * 只描述这一次请求的结果，不代表设置已保存。`classification` 是宿主给出的
 * 失败归类；界面据此给出下一步建议，不自行推断原因。
 */
export type ModelProbeClass =
  | "ok"
  | "auth"
  | "network"
  | "format"
  | "unsupported"
  | "local";

export interface DiscoveredModel {
  id: string;
  name: string;
}

export interface ModelProbeReceipt {
  ok: boolean;
  classification: ModelProbeClass;
  message: string;
  models: DiscoveredModel[];
  note: string;
  /** 这次请求用的密钥来源：沿用已保存 / 本次输入 / 未带密钥。 */
  key_source?: "stored" | "input" | "none" | string;
  /** 提供商名命中 DSH 内置目录：返回内置表，未发起真实网络请求。 */
  builtin_catalog?: boolean;
  /** 实际沿用了哪个已保存路由（未沿用时为空）。 */
  provider_route?: string | null;
  /** 表单端点与已保存路由不一致，因此没有沿用已存密钥。 */
  route_mismatch?: boolean;
}

export interface ProfileDeclOpenReceipt {
  ok: boolean;
  opened: string;
  note: string;
}

export interface ProfileDeclSaveReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  digest: string;
  note: string;
}

/**
 * 起步场景声明模板（OD-ARCH-122）。
 *
 * 宿主只在内存里生成，不写盘；`has_existing` 为真表示当前 Profile 已有声明，
 * 保存会覆盖（旧文件先备份为 .bak-<时间戳>）。
 */
export interface ProfileDeclStarter {
  ok: boolean;
  profile: string;
  standard: boolean;
  has_existing: boolean;
  text: string;
  note: string;
}

/** 顶栏 Profile 徽标（OD-ARCH-072）：一个可选的引擎 Profile。 */
export interface ProfileChoiceOption {
  /** 目录名，也是 DSH 的 profile 名。 */
  name: string;
  /** 界面显示名（优先取 package.json 的 name）。 */
  label: string;
  /** 是否当前通道的默认 Profile（「标准模式」）。 */
  standard: boolean;
}

/** 只读视图：隔离数据根里真实存在的 Profile + 本次启动实际使用的那个。 */
export interface ProfileChoiceView {
  ok: boolean;
  channel: string;
  standard: string;
  /** 用户上次保存的选择；null = 标准模式。 */
  saved: string | null;
  /** 保存值是否在白名单之外（OD-ARCH-082 S6：不在白名单时本次回落默认）。 */
  saved_out_of_whitelist?: boolean;
  /** 本次启动实际生效的 Profile。 */
  effective: string;
  options: ProfileChoiceOption[];
  /** 用户自建 Profile（OD-ARCH-109 补充）；只显示这里登记的，不露历史遗留目录。 */
  custom?: ProfileCustomEntry[];
  /** 引擎配置读不出来时的原因；此时 effective 是推算值。 */
  warning: string | null;
  note: string;
}

/** 一个自建 Profile 的登记信息。 */
export interface ProfileCustomEntry {
  name: string;
  label: string;
  /** `standard`（从基础标准起手）或 `copy:<源 Profile>`。 */
  origin: string;
  created_at: number;
}

/** 新建 / 复制自定义 Profile 的回执。 */
export interface ProfileCreateReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  directory: string;
  files: string[];
  note: string;
}

/** 移除自定义 Profile 的回执：移入回收目录，不是永久删除。 */
export interface ProfileRemoveReceipt {
  ok: boolean;
  name: string;
  trashed_dsh: string | null;
  trashed_app: string | null;
  note: string;
}

/** 改显示名的回执（OD-ARCH-126）：只动 label 与 display_name。 */
export interface ProfileRenameReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  previous_label: string;
  /** 是否同时改了场景声明里的 display_name。 */
  decl_updated: boolean;
  /** 声明改写前的备份文件；没改声明时为 null。 */
  backup: string | null;
  note: string;
}

/** 回收站里的一项（`profile_trash_list` 的返回，OD-ARCH-125）。 */
export interface ProfileTrashEntry {
  /** 回收目录名，恢复时原样传回。 */
  id: string;
  name: string;
  label: string;
  origin: string;
  /** 移除时间（Unix 秒）；旧版本留下的条目可能为 0。 */
  trashed_at: number;
  has_dsh: boolean;
  has_app: boolean;
  /** 是否有元数据；没有时只能按目录名恢复名字与登记。 */
  has_meta: boolean;
  note: string;
}

/** 从回收站恢复一个 Profile 的回执。 */
export interface ProfileTrashRestoreReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  directory: string;
  note: string;
}

/**
 * 导出一个自定义 Profile 的回执（OD-ARCH-127）。
 *
 * 包是单文件 JSON，只含配置与声明，不含 `node_modules`；`plugins` 只是
 * 需要在目标机器上安装的清单。
 */
export interface ProfileExportReceipt {
  ok: boolean;
  profile: string;
  label: string;
  /** 迁移包落点的绝对路径。 */
  path: string;
  bytes: number;
  /** 包内成员，形如 `dsh/package.json`、`app/decl.yml`。 */
  files: string[];
  plugins: string[];
  note: string;
}

/** 从迁移包导入一个 Profile 的回执（OD-ARCH-127）。 */
export interface ProfileImportReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  directory: string;
  files: string[];
  /** 包内声明的插件：导入后由「缺件提示 + 自动补装」按清单安装。 */
  plugins: string[];
  /** 导入时改了名字的情况下，包里原本写的名字。 */
  original_name: string | null;
  note: string;
}

/** 导出目录里的一个迁移包（OD-ARCH-127，只读清单）。 */
export interface ProfileBundleListing {
  file: string;
  path: string;
  profile: string;
  label: string;
  exported_at: number;
  bytes: number;
}

export interface ProfileChoiceReceipt {
  ok: boolean;
  saved: string | null;
  effective_next_start: string;
  /** 切换后实际生效的 Profile 名（OD-ARCH-110）。 */
  effective?: string;
  /** 旧引擎是否已确认停止；false 表示宿主仍会拒绝新的引擎调用。 */
  engine_stopped?: boolean;
  note: string;
  /** 切换时按出厂清单补齐的资产明细（OD-ARCH-109）；null = 没有装配（标准模式）。 */
  assembly?: ProfileAssetsView | null;
  /** 本次真正写入/更新的条目数（含被改动过而未覆盖的漂移项）。 */
  assembled_changes?: number;
  /**
   * 切换后仍未就绪的插件（OD-ARCH-114）：配置与 Skill 已写入，但这些包没装上。
   * 基础标准恒为空数组；界面据此在切换回执里给出安装入口。
   */
  plugins_missing?: ProfileMissingPlugin[];
  /**
   * 已在后台启动自动补齐缺失插件（OD-ARCH-121）。
   *
   * 为 true 时切换本身已经生效，安装结果稍后由 `omni://profile-plugins` 事件回报；
   * 基础标准、开关关闭或本来就不缺插件时恒为 false。
   */
  plugins_auto_installing?: boolean;
}

/** 「切换时自动补齐插件」偏好的读写回执（OD-ARCH-121）。 */
export interface ProfileAssemblyPrefs {
  ok: boolean;
  auto_install_plugins: boolean;
  /** 设置文件绝对路径，设置页展示用；写入接口不回传。 */
  settings_path?: string;
  note?: string;
}

/**
 * 后台自动补齐结束的事件（`omni://profile-plugins`，OD-ARCH-121）。
 *
 * `automatic` 恒为 true：手动点「安装」走命令回执，不走这个事件。
 * 安装失败时 `error` 有值，`still_missing` 可能为空——两者都要看。
 */
export interface ProfilePluginsAutofillEvent {
  ok: boolean;
  profile: string;
  attempted: string[];
  results: ProfilePluginInstallReceipt[];
  still_missing: ProfilePluginProbe[];
  note: string;
  automatic: boolean;
  error: string | null;
}

/**
 * 用户在设置页保存场景声明后宿主广播的事件（`omni://profile-decl`，OD-ARCH-123）。
 *
 * 只覆盖「应用内保存」：外部手改文件仍由指纹轮询提示、不热重载。
 */
export interface ProfileDeclSavedEvent {
  /** 保存到哪个 Profile（防止切换后收到过期事件）。 */
  profile: string;
  path: string;
  digest: string;
}

/** 切换回执里一条「缺的插件」。 */
export interface ProfileMissingPlugin {
  package: string;
  status: ProfileAssetStatus;
  detail: string;
}

/** 插件探测结果（安装后重新探测时用，字段与 Rust 的 PluginProbe 一致）。 */
export interface ProfilePluginProbe {
  package: string;
  expected_version: string | null;
  actual_version: string | null;
  path: string;
  status: string;
  detail: string;
}

/** 批量补齐某个 Profile 缺失插件的回执（OD-ARCH-114）。 */
export interface ProfilePluginsEnsureReceipt {
  ok: boolean;
  profile: string;
  /** 安装前判定为缺失/版本不符的包名。 */
  attempted: string[];
  /** 逐项安装回执，顺序与 attempted 一致；单个失败不影响其余。 */
  results: ProfilePluginInstallReceipt[];
  /** 安装后重新探测仍不 ready 的包。 */
  still_missing: ProfilePluginProbe[];
  note: string;
}

/** Profile 资产单项状态（OD-ARCH-109）。 */
export type ProfileAssetStatus =
  | "ready"
  | "stale"
  | "created"
  | "updated"
  | "unchanged"
  | "drift"
  | "missing"
  | "missing_source"
  | "version_mismatch";

export type ProfileAssetKind = "config" | "patch" | "decl" | "rules" | "skill" | "plugin";

export interface ProfileAssetItem {
  key: string;
  kind: ProfileAssetKind;
  label: string;
  path: string;
  status: ProfileAssetStatus;
  detail: string;
}

/**
 * 停在 `profiles/.parked-skills/` 里的一个 Skill（OD-ARCH-117）。
 *
 * 切到不需要它的 Profile 时目录被移入停放区而不是删除；切回需要它的 Profile
 * 会自动归位。这里只给清单，界面不提供删除入口。
 */
export interface ParkedSkillView {
  name: string;
  path: string;
  entries: number;
}

/** 一个 Profile 的资产清单与就绪情况（`profile_assets_view` 的返回）。 */
export interface ProfileAssetsView {
  profile: string;
  label: string;
  /** 这个 Profile 做什么的（副标题）；自定义 Profile 为 null。 */
  summary_note: string | null;
  /** 基础标准：不装配任何资产。 */
  standard: boolean;
  items: ProfileAssetItem[];
  notes: string[];
  /** 仓库根不可用时的提示（Skill 无法补齐）。 */
  repo_missing: string | null;
}

/** 资产就地修复的回执（OD-ARCH-113）。 */
export interface ProfileAssetsRepairReceipt {
  ok: boolean;
  profile: string;
  /** 基础标准：仍然零写入。 */
  standard: boolean;
  /** 本次真正补写 / 更新的条目数。 */
  changed: number;
  /** 修复后仍未就位的条目数（插件需单独安装）。 */
  remaining: number;
  report: ProfileAssetsView;
  note: string;
}

/** 插件安装回执（真实命令输出，失败原样展示）。 */
export interface ProfilePluginInstallReceipt {
  ok: boolean;
  package: string;
  profile: string;
  command: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  note: string;
}

/**
 * 给自建 Profile 声明并安装一个插件的回执（OD-ARCH-128）。
 *
 * 顺序是「先探测、缺才装、装成功才登记」，因此 ok 为 false 时登记表一定没变；
 * installed 为 false 表示本地已就绪、本次只补了登记。
 */
export interface ProfilePluginAddReceipt {
  ok: boolean;
  profile: string;
  /** 归一后的包根，可能带版本号后缀。 */
  package: string;
  /** 加之前登记表里就已经有这一项。 */
  already_registered: boolean;
  /** 本次真的跑了安装命令。 */
  installed: boolean;
  /** 安装后的探测状态；装不上时为 null 或非 ready 值。 */
  status: string | null;
  detail: string;
  note: string;
}

/**
 * 一项运行时依赖的体检结果（OD-ARCH-134）。
 *
 * `ok` 同时要求「找得到」和「版本达标」；`found` 只说明找没找到，
 * 这样界面能区分「没装」和「装了但版本太低」两种修法。
 */
export interface EnvironmentDependency {
  name: "node" | "python" | "assets" | "requests" | "python-docx" | "pypdf";
  ok: boolean;
  found: boolean;
  path: string | null;
  version: string | null;
  requirement: string;
  hint: string;
  download: string;
}

/** 引擎启动前的依赖体检（只读，不安装、不改环境）。 */
export interface EnvironmentReport {
  ok: boolean;
  node: EnvironmentDependency;
  python: EnvironmentDependency;
  /** anysearch 联网检索依赖的 Python 模块；缺失时 ok 为 false，由检查页提示。 */
  python_modules: EnvironmentDependency;
  /** 增量写作/PDF 能力；缺失只提示，不影响整体 ok（OD-DOCX-148d）。 */
  python_docx: EnvironmentDependency;
  python_pypdf: EnvironmentDependency;
  /** 安装完整性：engine/ 与 runtime/ 是否随包就位（OD-ARCH-135）。 */
  assets: EnvironmentDependency;
}

// ---------------------------------------------------------------------------
// OD-WR-302：工作记录 / 任务 / 候选（IPC-1）
//
// 存储层在仓库外的 work/ 临时层；这里只描述宿主返回/接收的形状。
// 红线扫描与 mask_privacy 由宿主执行，界面只看 masked 计数，不看原文。
// ---------------------------------------------------------------------------

export type WorkRecordAiStatus = "unanalyzed" | "analyzed" | "failed";

/** 任务/记录对知识条目的关联（OD-KM-503）。id 为知识库内相对路径。 */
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

/** 新建记录入参；id 省略由宿主生成，title 省略时取正文首行。 */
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

/** 更新补丁；undefined = 不修改，空字符串 = 清空可选项。 */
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

/** 列表过滤；日期为闭区间。 */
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

/** 一条修订摘要（OD-WR-502）：界面只需要时间、变更字段与说明。 */
export interface WorkRecordRevision {
  /** UTC ISO8601。 */
  at: string;
  /** 本次实际变化的字段名（snake_case）。 */
  changed_fields: string[];
  note: string;
}

/** 复盘周期（OD-WR-505）；与 workIntent.ts 的 PeriodReviewPeriod 保持同一组取值。 */
export type PeriodReviewPeriod = "weekly" | "monthly" | "quarterly" | "annual";

export interface PeriodReviewTaskStats {
  completed: number;
  uncompleted: number;
  overdue: number;
}

/** 周期汇集结果：记录与任务都是宿主读出的真实数据；material 已整理成模型材料。 */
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

/** 周期复盘落盘/确认回执。 */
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

/** 周期复盘读取结果；不存在时 exists=false，不建文件。 */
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

/** 复盘档案列表项（OD-WR-506）：只含定位与状态，不含正文。 */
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

/** 复盘档案清单：坏文件计数后跳过，不中断列表。 */
export interface PeriodReviewListing {
  items: ReviewArchiveItem[];
  broken: number;
}

/** 记录详情里的只读反向引用（OD-WR-506）。 */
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

/** 解析准备回执（OD-WR-304/306）：提示词与送模型前的原文。 */
export interface AnalyzePrompt {
  record_id: string;
  prompt: string;
  user_input_text: string;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

/** 解析落地回执：暂存了哪些候选、去重跳过哪些键。 */
export interface AnalyzeApplied {
  staged: TaskCandidate[];
  skipped_duplicates: string[];
  /** AI 素材候选（OD-KM-504/506）：只落暂存，不写正式素材。 */
  material_staged: MaterialCandidate[];
  material_skipped_duplicates: string[];
  material_duplicates: MaterialDuplicateLink[];
  record: WorkRecord;
}

/** 暂存的 AI 素材候选（work/素材篮/.candidates/<id>.json）。 */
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

/** 同指纹命中的既有素材或候选。 */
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

/** 任务六状态。待确认只用于未确认的候选；正式任务从待开始起步。 */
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

/** 用户调整记录（OD-QS-405）；只追加。 */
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

/** 四象限视图（OD-QS-403/410）：读取时派生，不落盘。 */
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

/** 新建任务入参；initial_state 只接受 待确认 / 待开始。 */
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

/** 单条候选验收检查（OD-HAR-201）。只含检查 id 与结果，不含正文。 */
export interface CandidateVerdictCheck {
  id: string;
  pass: boolean;
}

/** 候选验收结论（omnidesk.verdict.v1）。旧候选没有该字段。 */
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

/** 采纳关联建议后的回执。ok=false 时按标志与 warnings 明确告知半完成状态。 */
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

/** 知识关联对象（OD-KM-507）：记录或任务。 */
export type KnowledgeLinkSubjectKind = "record" | "task";

/** 505 推荐候选的依据来源。 */
export type KnowledgeLinkReason = "实体关联" | "AI 主题建议" | "记录关键词检索";

/** 暂存在 work/知识关联/.candidates/ 的知识关联候选。 */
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

/** 确认/移除回执。ok=false 时按 partial 与 warnings 说明半完成状态。 */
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

/** 反向查询：引用某知识条目的记录/任务/素材，全部读取时派生。 */
export interface KnowledgeLinkReferences {
  knowledge_id: string;
  records: KnowledgeReference[];
  tasks: KnowledgeReference[];
  materials: KnowledgeReference[];
  broken_records: number;
  broken_tasks: number;
  broken_materials: number;
}

/** 一条待迁移的周记录（OD-WR-309）。 */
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

/** 报告/成果归档进知识库的回执（OD-WR-312）。 */
export interface ArchiveReceipt {
  ok: boolean;
  target_path: string;
  bytes: number;
  source_sha256: string;
  source_period: string | null;
  already_archived: boolean;
  error: string | null;
}

/** 临时层清理候选（OD-WR-313）。 */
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

/** 一个连续时段，HH:MM。 */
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

/** 工作时间配置（OD-QS-406）；没有配置文件时宿主返回默认值，不写盘。 */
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

/** 排期条目（OD-QS-407/409）；时间均为 ISO 8601 UTC。 */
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

/** 确认候选时可改字段；undefined = 沿用候选原值。 */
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

// ---------------------------------------------------------------------------
// 读书阅读笔记（OD-READ-001）
// ---------------------------------------------------------------------------

export interface ReadingChapter {
  title: string;
  paragraphs: string[];
}

export interface ReadingProgress {
  percent: number;
  updated_at: string;
  /** UTC 日期（YYYY-MM-DD）-> 真实阅读秒数；旧版文件可能缺省。 */
  daily_seconds?: Record<string, number>;
}

/** 一条批注：划线/标记/思考碎片共用一个结构，`start`/`end` 是段落内的 code point 偏移。 */
export interface ReadingAnnotation {
  id: string;
  kind: "highlight" | "bookmark" | "thought";
  chapter_index: number;
  paragraph_index: number;
  start: number;
  end: number;
  quote: string;
  body: string;
  color: string;
  source: "user" | "ai";
  created_at: string;
  updated_at: string;
}

export interface ReadingAnnotationDraft {
  kind: "highlight" | "bookmark" | "thought";
  chapter_index: number;
  paragraph_index: number;
  start?: number | null;
  end?: number | null;
  quote?: string;
  body?: string;
  color?: string;
  source?: "user" | "ai";
}

export interface ReadingAnnotationPatch {
  body?: string;
  color?: string;
}

export interface ReadingSavedNote {
  note_id: string;
  title: string;
  created_at: string;
  relative_path: string;
  bytes: number;
  annotation_ids: string[];
  verified_citations: number;
  unverified_citations: string[];
}

export interface ReadingBookMeta {
  schema: string;
  book_id: string;
  title: string;
  author: string;
  source_name: string;
  source_format: string;
  imported_at: string;
  updated_at: string;
  chapter_count: number;
  paragraph_count: number;
  char_count: number;
  annotation_count: number;
  note_count: number;
  /** thought 批注数（闪记）；旧版 meta 可能缺省。 */
  thought_count?: number | null;
  /** meta/ 下的封面文件名；无封面为 null。 */
  cover?: string | null;
  progress_percent: number;
  /** 0 = 媒体提取上线前的旧正文；1 = 已带媒体标记。 */
  media_version?: number;
}

export interface ReadingBook {
  schema: string;
  book_id: string;
  title: string;
  author: string;
  source_name: string;
  source_format: string;
  source_path: string;
  source_sha256: string;
  cover?: string;
  imported_at: string;
  updated_at: string;
  chapters: ReadingChapter[];
  annotations: ReadingAnnotation[];
  notes: ReadingSavedNote[];
  progress: ReadingProgress;
  media_version?: number;
}

export interface ReadingLibrary {
  root: string;
  books: ReadingBookMeta[];
}

export interface ReadingImportResult {
  book: ReadingBookMeta;
  existing: boolean;
}

export interface ReadingNoteFile {
  file_name: string;
  relative_path: string;
  content: string;
  bytes: number;
}

/** 首页阅读统计（OD-READ-003）。 */
export interface ReadingStats {
  books: number;
  finished: number;
  chars: number;
  annotations: number;
  notes: number;
  thoughts: number;
  rss_articles: number;
  month_minutes: number;
  streak_days: number;
}

export interface ReadingRefreshResult {
  book: ReadingBook;
  unresolved: number;
}

export interface ReadingMediaPayload {
  mime: string;
  bytes: number;
  data_base64: string;
}

// ---------------------------------------------------------------------------
// 健脑室 RSS 订阅（OD-READ-002 阶段 1）
// ---------------------------------------------------------------------------

export interface RssSubscription {
  id: string;
  url: string;
  name: string;
  group: string;
  added_at: string;
  last_fetched_at: string;
  last_error: string;
}

export interface RssPresetSource {
  name: string;
  url: string;
  group: string;
}

export interface RssArticleMeta {
  schema: string;
  book_id: string;
  subscription_id: string;
  feed_url: string;
  guid: string;
  link: string;
  title: string;
  author: string;
  published_at: string;
  published_ts: number;
  fetched_at: string;
  read: boolean;
  /** 收藏的文章不受 30 天显示过滤影响。 */
  favorite: boolean;
  /** 条目附带的非图片媒体（播客音频、视频、文件）；旧数据缺省为空。 */
  attachments?: RssAttachment[];
}

export interface RssAttachment {
  url: string;
  mime: string;
  title: string;
  size_bytes: number;
}

export interface RssArticleRefreshResult {
  updated: boolean;
  reason: string;
}

export interface RssFetchFailure {
  subscription_id: string;
  name: string;
  message: string;
}

export interface RssFetchReport {
  fetched: number;
  failed: number;
  added: number;
  skipped: number;
  errors: RssFetchFailure[];
}

export type HabitScope = { type: "global" } | { type: "scene"; scene: string };
export type HabitCheck =
  | { type: "banned_phrases"; phrases: string[] }
  | { type: "paragraph_max_chars"; limit: number }
  | { type: "required_phrases"; phrases: string[] };

/** 习惯检查命中：只含卡片编号、检查类型与原因代码，不含正文。 */
export interface HabitCheckViolation {
  card_id: string;
  kind: string;
  detail_code: string;
}

/** 习惯检查回执；checked_cards 只列真正参与检查的生效卡编号。 */
export interface HabitCheckReport {
  checked_cards: string[];
  violations: HabitCheckViolation[];
}

export interface HabitEvidence { thread_id: string; message_id: string; date: string; }

export interface HabitCard {
  schema: string; id: string; kind: string; scope: HabitScope; text: string;
  check?: HabitCheck | null; evidence: HabitEvidence; origin: string; status: string;
  created_at: string; confirmed_at?: string | null; last_seen_at: string; expect?: string | null;
}

export interface OpenQuestion {
  schema: string; id: string; text: string; thread_id: string; message_id: string;
  first_seen: string; last_seen: string; status: string; reminded?: number;
}

export interface PendingReviewItem {
  schema: string; id: string; text: string; thread_id: string; message_id?: string;
  reason_code?: string | null; status: string; created_at: string; decided_at?: string | null;
}

export interface HabitIssue { file: string; reason: string; }

export interface HabitListing<T> { items: T[]; broken: number; issues: HabitIssue[]; }

export interface HabitCandidateDecision {
  id: string; action: "accept" | "reject"; scope?: HabitScope | null; reason_code?: string | null;
}

export interface HabitCandidateOutcome {
  id: string; outcome: string; card?: HabitCard | null; rejection_count?: number | null;
}

export interface HabitCandidateDecisionResult {
  items: HabitCandidateOutcome[]; broken: number; issues: HabitIssue[];
}
