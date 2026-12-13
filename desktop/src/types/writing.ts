import type { WorkTaskState, WritingMaterialType } from "./common";
import type { HabitCheckReport } from "./habit";
import type { ArchiveReceipt } from "./common";
import type { KnowledgeRawAdmittedFile } from "./knowledge";

// Writing desk types (OD-WT-6xx/7xx/8xx).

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

export interface MaterialDetail {
  material: WritingMaterial;
  source: MaterialSourceTrace;
  related_tasks: MaterialTraceEntity[];
  related_project: MaterialTraceEntity | null;
  related_knowledge: MaterialTraceEntity[];
}

export interface MaterialDeleteOutcome {
  material_id: string;
  trashed_path: string;
  tasks_updated: number;
  outlines_updated: number;
  /** 被标记为已停用的历史引用 / 核验记录行数（OD-WT-718）。 */
  references_superseded?: number;
}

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

export interface MaterialQueryMatch {
  title_hit: boolean;
  content_hit: boolean;
  keyword_hits: number;
  snippet: string | null;
}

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

export type WritingCollectClass =
  | "confirmed_fact"
  | "ai_recommended"
  | "pending_review"
  | "reference_only"
  | "user_external";

export type WritingRecommendationBasis =
  | "已确认匹配"
  | "主题相关"
  | "项目关联"
  | "知识支撑";

export interface WritingCollectReason {
  basis: WritingRecommendationBasis;
  detail: string;
}

export interface WritingCollectConflict {
  left_id: string;
  left_title: string;
  left_period: string;
  right_id: string;
  right_title: string;
  right_period: string;
  hint: string;
}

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

export interface WritingWebExtractOutcome {
  url: string;
  title: string | null;
  text: string;
  chars: number;
  source: string;
}

export type WritingDocumentType =
  | "自由写作"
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

export interface WritingModelPreference {
  provider: string;
  model: string;
  effort?: string | null;
  scope?: string | null;
}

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

export interface WritingRequirementPrompt {
  prompt: string;
  user_input_text: string;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

export interface WritingRequirementApplied {
  draft: WritingRequirementDraft;
  ready_to_create: boolean;
}

export interface WritingTaskCreated {
  task: WritingTask;
  masked: boolean;
  masked_id_card: number;
  masked_phone: number;
}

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

export interface WritingSectionCitation {
  source_kind: "material" | "knowledge";
  source_id: string;
  quote: string;
}

export type WritingSectionSegmentKind = "事实" | "分析" | "判断" | "建议";

export interface WritingSectionSegment {
  kind: WritingSectionSegmentKind;
  text: string;
  quote?: string | null;
}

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

export interface WritingDraftSection {
  section_no: number;
  content: string;
}

export interface WritingDraftGetInput {
  writing_id: string;
}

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

export interface WritingAssistantPrompt {
  prompt: string;
  context_digest?: unknown;
}

export interface WritingAssistantParsed {
  reply: string;
  action?: WritingAssistantAction | null;
}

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

export interface WritingAssistantHistory {
  messages: WritingAssistantMessage[];
  truncated?: boolean;
}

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

export type WritingStyleCardStatus = "candidate" | "active" | "disabled";

export interface WritingStyleDimension {
  summary: string;
  rules: string[];
}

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

export type WritingExportFormat = "md" | "docx" | "pdf" | "html";

export type WritingExportMode = "formal" | "review" | "working";

export interface WritingExportInput {
  writing_id: string;
  format: WritingExportFormat;
  mode?: WritingExportMode;
  /** 绝对路径；缺省时写入应用数据根 exports/写作/<writing_id>/。 */
  target_dir?: string | null;
  /** 排版模板 ID（magazine-ailaiiqu / minimal-reading / formal-doc / custom:<name>）。 */
  template?: string | null;
  /** PDF 正文字号（pt，范围 11–18，缺省 14.5）。 */
  font_size_pt?: number | null;
}

export interface WritingExportTemplateInfo {
  id: string;
  label: string;
  description: string;
  builtin: boolean;
  path: string | null;
}

export interface WritingExportTemplateCatalog {
  templates_dir: string;
  items: WritingExportTemplateInfo[];
}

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

export interface WritingFactCheckCount {
  conclusion: FactCheckConclusion;
  count: number;
}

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

export interface WritingStatusTransitionInput {
  writing_id: string;
  to: WritingTaskStatus;
  reason?: string | null;
}

export interface WritingSupersededSource {
  at: string;
  material_id: string;
  reason: string;
}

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

export type MaterialReviewAction =
  | "confirm"
  | "return"
  | "reject"
  | "defer"
  | "archive";
