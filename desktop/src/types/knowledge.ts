// Knowledge vault types (OD-KB-001 etc).

export interface KnowledgeVaultRootStatus {
  configured: boolean;
  root: string | null;
  exists: boolean;
  is_dir: boolean;
  error: string | null;
}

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

export interface KnowledgeVaultNote {
  relative_path: string;
  file_name: string;
  bytes: number;
  chars: number;
  extension: string;
  sha256: string;
  content: string;
}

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

export interface KnowledgeDeepQueryResponse {
  hits: KnowledgeDeepRetrievalPage[];
  adjacency: KnowledgeDeepAdjacency[];
  sources_trace: KnowledgeDeepSourceTrace[];
  gaps: string[];
  budget_used: number;
  budget_cap: number;
}

export interface KnowledgeIngestInit {
  root: string;
  index_path: string;
  created_dirs: string[];
  index_created: boolean;
}

export interface KnowledgeIngestPrepareFile {
  relative_path: string;
  chars: number;
  modified?: number | null;
}

export interface KnowledgeIngestCandidate {
  relative_path: string;
  status: "selected" | "queued" | "pending_review" | string;
  modified: number | null;
  bytes: number;
}

export interface KnowledgeIngestPrepare {
  prompt: string;
  files: KnowledgeIngestPrepareFile[];
  /** OD-ARCH-144：inbox 原文，提交时作为红线扫描对象；与 prompt 同批。 */
  user_input_text: string;
  index_path: string;
  /** S5 补充三：已 approve 且哈希未变、已从 raw/ 批次排除的数量。 */
  skipped_processed: number;
  /** 已在待审核批次中、本次不重复选入的材料数量。 */
  skipped_pending: number;
  /** 每批最多材料份数。 */
  batch_limit: number;
  /** 全部可读候选（selected / queued / pending_review），按新→旧。 */
  candidates: KnowledgeIngestCandidate[];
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

export interface KnowledgeGovernanceRecord {
  at: string;
  action: string;
  subject: string;
  sha256: string;
  note: string;
}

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
