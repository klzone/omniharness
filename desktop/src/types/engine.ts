// Engine task/session/model-catalog types (IPC-1 normalized shapes).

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

export type CancelPhase =
  | "not_requested"
  | "request_sent"
  | "acknowledged"
  | "confirmed_cancelled"
  | "timeout_unknown";

export type ResultForm = "complete" | "partial" | "not_ready" | "unrecoverable";

export type ResultIntegrity = "complete" | "partial";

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

export interface SessionFork {
  parent_session_id: string;
  engine_session_id: string;
  at_seq: number | null;
  note: string;
}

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

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: QuestionOption[];
  multi_select: boolean;
}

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

export interface SessionRecovery {
  engine_session_id: string;
  resumed: boolean;
  workspace_label: string;
  workspace_token: string;
  config_option_count: number;
  evidence: string;
  note: string;
}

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

export interface TaskRecovery {
  omni_task_id: string;
  status: RecoveredTaskStatus;
  replayed: boolean;
  evidence: string;
  note: string;
}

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

export interface ModelCatalogEffort {
  id: string;
  name: string;
  description: string;
}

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

export interface ModelCatalogGroup {
  id: string;
  name: string;
  models: ModelCatalogEntry[];
}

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
