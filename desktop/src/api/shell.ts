// 平台命令客户端（IPC-1）：工作记录、任务、知识库、读书、写作、Profile、模型设置等。
//
// 模型路由方法用到的档位预检见 ./modelRoute；端点事实缓存见 ./engineFactsCache。

import { invoke } from "@tauri-apps/api/core";
import type {
  AnalyzeApplied,
  AnalyzePrompt,
  AvailabilityConfig,
  CandidateListing,
  CapabilityReceipt,
  CapabilityView,
  AnySearchInstallReceipt,
  CategoryInitReceipt,
  CategorySettingsPayload,
  CleanupPreview,
  CleanupReport,
  SpaceCleanupPreview,
  SpaceCleanupReport,
  ConfirmEdits,
  DiagnosticsMetadata,
  EngineModelCatalog,
  IntegrityReport,
  KnowledgeAuditReport,
  KnowledgeDeepQueryResponse,
  KnowledgeGovernanceRecord,
  KnowledgeIngestInit,
  KnowledgeIngestPrepare,
  KnowledgeLinkReport,
  KnowledgeLinkStageReport,
  KnowledgeLinkSubjectKind,
  KnowledgeQualityReport,
  KnowledgeRawAdmitReport,
  KnowledgeReviewDecision,
  KnowledgeReviewItem,
  KnowledgeReviewListing,
  KnowledgeVaultIndex,
  KnowledgeVaultNote,
  KnowledgeVaultNoteLinks,
  KnowledgeVaultParsedNote,
  KnowledgeVaultRootStatus,
  KnowledgeVaultSaveOutcome,
  KnowledgeVaultScan,
  KnowledgeVaultSearchQuery,
  KnowledgeVaultSearchResponse,
  LibraryRootInfo,
  LinkReport,
  LocalRootInfo,
  MaterialDetail,
  MaterialDraftInput,
  MaterialFilter,
  MaterialListing,
  MaterialRead,
  MaterialReviewAction,
  MigrationPreview,
  MigrationReport,
  ModelProbeReceipt,
  ModelRouteListing,
  ModelSettings,
  ModelSettingsSaveReceipt,
  ModelSettingsView,
  OfflineArtifactContent,
  OfflineArtifactEntry,
  OfflineFlowPackResponse,
  ParkedSkillView,
  PeriodReviewCollect,
  PeriodReviewListing,
  PeriodReviewRead,
  PeriodReviewReceipt,
  ProfileAssemblyPrefs,
  ProfileAssetsRepairReceipt,
  ProfileAssetsView,
  ProfileBundleListing,
  ProfileChoiceReceipt,
  ProfileChoiceView,
  ProfileCreateReceipt,
  ProfileDeclOpenReceipt,
  ProfileDeclPayload,
  ProfileDeclSaveReceipt,
  ProfileDeclStarter,
  ProfileExportReceipt,
  ProfileImportReceipt,
  ProfilePluginAddReceipt,
  ProfilePluginInstallReceipt,
  ProfilePluginsEnsureReceipt,
  ProfileRemoveReceipt,
  ProfileRenameReceipt,
  ProfileRulesSaveReceipt,
  ProfileRulesView,
  ProfileTrashEntry,
  ProfileTrashRestoreReceipt,
  ProjectDraftInput,
  ProjectInfo,
  ProjectListing,
  ProjectOverview,
  ProjectPatchInput,
  ProjectReviewRead,
  ProjectReviewReceipt,
  ReadingAnnotation,
  ReadingAnnotationDraft,
  ReadingAnnotationPatch,
  ReadingBook,
  ReadingBookMeta,
  ReadingImportResult,
  ReadingLibrary,
  ReadingMediaPayload,
  ReadingNoteFile,
  ReadingProgress,
  ReadingRefreshResult,
  ReadingSavedNote,
  ReadingStats,
  RecentEventListing,
  RecordBacklinks,
  RecordDraft,
  RecordFilter,
  RecordListing,
  RecordPatch,
  ReferenceCandidate,
  ReferenceRoot,
  RssArticleMeta,
  RssArticleRefreshResult,
  RssFetchReport,
  RssPresetSource,
  RssSubscription,
  SampleCatalog,
  ScheduleListing,
  SensitiveBlockTerm,
  SensitiveDictEntry,
  SensitiveDictSaveReceipt,
  SensitiveDictView,
  AppSoftwareInfo,
  AppUpdateInfo,
  FirstAlignPreview,
  SyncConfigInput,
  SyncRunResult,
  SyncStatusView,
  SkillBindingChoice,
  TaskCandidate,
  TaskDeleted,
  TaskDraft,
  TaskDueKind,
  TaskFilter,
  TaskImportance,
  TaskListing,
  TaskPatch,
  TaskQuadrant,
  TaskQuadrantView,
  TaskSaved,
  TrashMove,
  WikiConsolidationFailureSummary,
  WikiHistoryEntry,
  WorkRecord,
  WorkRecordRevision,
  WorkRecordSaved,
  WorkTask,
  WorkTaskState,
  WorkingRootInfo,
  WorklogWeekView,
  WritingArchiveInput,
  WritingArchiveOutcome,
  WritingAssistantHistory,
  WritingAssistantMessageDraft,
  WritingAssistantParsed,
  WritingAssistantPrompt,
  WritingCollectInput,
  WritingCollectResponse,
  WritingDraftCommitInput,
  WritingDraftCommitResult,
  WritingDraftSaveInput,
  WritingDraftSaveResult,
  WritingDraftState,
  WritingExportInput,
  WritingExportOutcome,
  WritingExportTemplateCatalog,
  WritingKnowledgeFeedbackInput,
  WritingKnowledgeFeedbackOutcome,
  WritingMaterial,
  WritingOutlineConfirmInput,
  WritingOutlineConfirmed,
  WritingOutlineGenerateInput,
  WritingOutlinePrompt,
  WritingQuickStartInput,
  WritingResearchApplied,
  WritingResearchPrompt,
  WritingSectionGenerateInput,
  WritingSectionPrompt,
  WritingSectionReviseInput,
  WritingSectionRevisePrompt,
  WritingSectionState,
  WritingSelectInput,
  WritingSelectResult,
  WritingStatusTransitionInput,
  WritingStyleCard,
  WritingStyleCardDeleted,
  WritingStyleCardDraft,
  WritingStyleCardList,
  WritingTask,
  WritingTaskCandidates,
  WritingUpdateInput,
  WritingVersionDiff,
  WritingVersionDiffInput,
  WritingVersionList,
  WritingVersionRestoreInput,
  WritingVersionRestored,
  WritingWebExtractOutcome,
  WritingWebSearchOutcome,
  WritingWorklogCandidates,
} from "../types";
import { engineFactsCache } from "./engineFactsCache";
import { planModelRouteEffort } from "./modelRoute";
import { effortEvidenceFromLoaded } from "../modelEffortEvidence";
import type { ModelRouteEffortEvidence } from "./modelRoute";
import type { KnowledgeStagingDiscardReport, KnowledgeStagingList, KnowledgeSyncReport } from "./modelRoute";
import { normalizeError } from "./shared";

/**
 * 读取切换所需的档位证据：先看引擎目录，空/缺失时再看 Profile 的显式声明。
 * 只读非机密元数据，不发网络请求，不接触凭据。
 */
async function collectModelEffortEvidence(input: {
  sourceProfile: string;
  provider: string;
  model: string;
}): Promise<ModelRouteEffortEvidence> {
  const catalog = await shell.listEngineModels().catch(() => null);
  const catalogLevels =
    catalog?.available === true
      ? (catalog.models ?? [])
          .find((m) => m.provider === input.provider && m.id === input.model)
          ?.efforts?.map((e) => e.id) ?? null
      : null;
  // 目录给出非空声明时无需再读 Profile；与提交侧/选择器共用同一份解析。
  const listing =
    catalogLevels && catalogLevels.length > 0
      ? null
      : await shell.listModelRoutes().catch(() => null);
  return effortEvidenceFromLoaded({
    catalog,
    routes: listing?.profiles ?? null,
    sourceProfile: input.sourceProfile,
    provider: input.provider,
    model: input.model,
  });
}export const shell = {
  /**
   * 当前登录用户的显示名（只用于首页问候）。
   *
   * 宿主只读系统信息：macOS 取 `id -F`，其他平台回退 USER/USERNAME；
   * 读不到返回空串，界面就不带称呼，不编造名字。
   */
  desktopUserName(): Promise<string> {
    return invoke<string>("desktop_user_name").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  samples(): Promise<SampleCatalog> {
    return invoke<SampleCatalog>("task_samples").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  localRootInfo(): Promise<LocalRootInfo> {
    return invoke<LocalRootInfo>("task_local_root_info").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** OD-HAR-221：最近业务事件（只读，只含编号与枚举）。 */
  eventLogRecent(limit?: number): Promise<RecentEventListing> {
    return invoke<RecentEventListing>("event_log_recent", { limit }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** OD-HAR-222：跨实体引用体检（只读，不修复）。 */
  workIntegrityCheck(): Promise<IntegrityReport> {
    return invoke<IntegrityReport>("work_integrity_check").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 库根信息（OD-ARCH-086）：当前生效路径、来源与已保存选择。 */
  libraryRootInfo(): Promise<LibraryRootInfo> {
    return invoke<LibraryRootInfo>("task_library_root_info").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },







  /** 结构化周视图（OD-WR-311）：按记录库 ISO 周过滤，不解析 Markdown。 */
  worklogWeekView(week?: string): Promise<WorklogWeekView> {
    return invoke<WorklogWeekView>("worklog_week_view", { week: week ?? null }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 周期复盘：汇集正式记录、任务统计与既往复盘标题（OD-WR-505）。 */
  worklogPeriodReviewCollect(
    period: string,
    start: string,
    end: string,
  ): Promise<PeriodReviewCollect> {
    return invoke<PeriodReviewCollect>("worklog_period_review_collect", {
      period,
      start,
      end,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 周期复盘草稿：模型正文交宿主校验后落盘。 */
  worklogPeriodReviewGenerate(
    period: string,
    start: string,
    end: string,
    content: string,
  ): Promise<PeriodReviewReceipt> {
    return invoke<PeriodReviewReceipt>("worklog_period_review_generate", {
      period,
      start,
      end,
      content,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取周期复盘；不存在时 exists=false，不建文件。 */
  worklogPeriodReviewRead(
    period: string,
    start: string,
    end: string,
  ): Promise<PeriodReviewRead> {
    return invoke<PeriodReviewRead>("worklog_period_review_read", {
      period,
      start,
      end,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 确认周期复盘草稿（草稿 → 已确认）；已确认不可被重新生成覆盖。 */
  worklogPeriodReviewConfirm(
    period: string,
    start: string,
    end: string,
  ): Promise<PeriodReviewReceipt> {
    return invoke<PeriodReviewReceipt>("worklog_period_review_confirm", {
      period,
      start,
      end,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 复盘档案清单（OD-WR-506）：只读扫描复盘目录，坏文件计数返回。 */
  worklogPeriodReviewList(): Promise<PeriodReviewListing> {
    return invoke<PeriodReviewListing>("worklog_period_review_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 记录的反向引用（OD-WR-506）：只读扫描复盘文档与写作任务。 */
  worklogRecordBacklinks(recordId: string): Promise<RecordBacklinks> {
    return invoke<RecordBacklinks>("worklog_record_backlinks", {
      recordId,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },





  /** 临时层清理预览：只读，不写盘（OD-WR-313）。 */
  workCleanupPreview(): Promise<CleanupPreview> {
    return invoke<CleanupPreview>("work_cleanup_preview").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 临时层清理执行：必须 confirm；只移动到 .trash/。 */
  workCleanupApply(confirm: boolean): Promise<CleanupReport> {
    return invoke<CleanupReport>("work_cleanup_apply", { confirm }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 空间与碎片扫描：只读统计各域回收站、同步备份、旧导出/暂存、旧版本快照。 */
  spaceCleanupScan(): Promise<SpaceCleanupPreview> {
    return invoke<SpaceCleanupPreview>("space_cleanup_scan").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 空间与碎片按类清理：只删除用户勾选的分类。 */
  spaceCleanupApply(categories: string[]): Promise<SpaceCleanupReport> {
    return invoke<SpaceCleanupReport>("space_cleanup_apply", { categories }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 工作时间配置（OD-QS-406）：没有文件时返回默认值，不写盘。 */
  availabilityGet(): Promise<AvailabilityConfig> {
    return invoke<AvailabilityConfig>("availability_get").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存工作时间配置：宿主校验后原子替换，失败时旧文件保持不变。 */
  availabilitySet(config: AvailabilityConfig): Promise<AvailabilityConfig> {
    return invoke<AvailabilityConfig>("availability_set", { config }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  // -------------------------------------------------------------------------
  // 工作记录 / 任务 / 候选（OD-WR-302）
  //
  // 红线扫描与 mask_privacy 由宿主执行：命中红线时 invoke 直接 reject，
  // 错误里不回显原文；成功时回执带 masked 计数。
  // -------------------------------------------------------------------------

  workRecordCreate(draft: RecordDraft): Promise<WorkRecordSaved> {
    return invoke<WorkRecordSaved>("work_record_create", { draft }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  workRecordRead(id: string): Promise<WorkRecord> {
    return invoke<WorkRecord>("work_record_read", { id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 记录修订历史（OD-WR-502）：宿主只读 revisions.jsonl，缺失文件返回空列表。 */
  workRecordRevisions(id: string): Promise<WorkRecordRevision[]> {
    return invoke<WorkRecordRevision[]>("worklog_revisions", { recordId: id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  workRecordUpdate(id: string, patch: RecordPatch): Promise<WorkRecordSaved> {
    return invoke<WorkRecordSaved>("work_record_update", { id, patch }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 解析准备：宿主校验门禁、过红线与掩码后返回提示词。 */
  workRecordAnalyzePrepare(recordId: string): Promise<AnalyzePrompt> {
    return invoke<AnalyzePrompt>("worklog_record_analyze", { recordId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 解析落地：校验模型输出并暂存候选；失败时宿主把记录置为解析失败。 */
  workRecordAnalyzeApply(recordId: string, resultText: string): Promise<AnalyzeApplied> {
    return invoke<AnalyzeApplied>("worklog_record_analyze_apply", {
      recordId,
      resultText,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 模型调用失败或超时：只把记录置为解析失败，正文不动。 */
  workRecordAnalyzeFailed(recordId: string): Promise<WorkRecord> {
    return invoke<WorkRecord>("worklog_record_analyze_failed", { recordId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  workRecordDelete(id: string): Promise<TrashMove> {
    return invoke<TrashMove>("work_record_delete", { id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  workRecordList(filter: RecordFilter = {}): Promise<RecordListing> {
    return invoke<RecordListing>("work_record_list", { filter }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskCreate(draft: TaskDraft): Promise<TaskSaved> {
    return invoke<TaskSaved>("task_create", { draft }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskRead(id: string): Promise<WorkTask> {
    return invoke<WorkTask>("task_read", { id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskUpdate(id: string, patch: TaskPatch): Promise<TaskSaved> {
    return invoke<TaskSaved>("task_update", { id, patch }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskTransition(
    id: string,
    toState: WorkTaskState,
    note?: string,
  ): Promise<TaskSaved> {
    return invoke<TaskSaved>("task_transition", {
      id,
      toState,
      note: note ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 用户调整重要性（OD-QS-405）：source 固定 user，理由必填。 */
  taskSetImportance(id: string, importance: TaskImportance, reason: string): Promise<TaskSaved> {
    return invoke<TaskSaved>("task_set_importance", { id, importance, reason }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 用户指定或清除象限；quadrant 为 null 表示回到规则派生。 */
  taskSetQuadrant(
    id: string,
    quadrant: TaskQuadrant | null,
    reason?: string,
  ): Promise<TaskSaved> {
    return invoke<TaskSaved>("task_set_quadrant", {
      id,
      quadrant,
      reason: reason ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 用户调整截止日期与性质；理由必填。 */
  taskSetDue(
    id: string,
    dueDate: string | null,
    dueKind: TaskDueKind,
    reason: string,
  ): Promise<TaskSaved> {
    return invoke<TaskSaved>("task_set_due", {
      id,
      dueDate,
      dueKind,
      reason,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },



  /** 任务四象限视图（OD-QS-410）：只读派生，不落盘。 */
  taskQuadrantViews(utcOffsetMinutes?: number): Promise<TaskQuadrantView[]> {
    return invoke<TaskQuadrantView[]>("task_quadrant_views", {
      utcOffsetMinutes: utcOffsetMinutes ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },






  /** 列出排期条目及派生状态；任务完成/取消后显示「已失效」。 */
  scheduleList(): Promise<ScheduleListing> {
    return invoke<ScheduleListing>("schedule_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskDelete(id: string): Promise<TaskDeleted> {
    return invoke<TaskDeleted>("task_delete", { id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskList(filter: TaskFilter = {}): Promise<TaskListing> {
    return invoke<TaskListing>("task_list", { filter }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskCandidateList(): Promise<CandidateListing> {
    return invoke<CandidateListing>("task_candidate_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskCandidateConfirm(
    candidateId: string,
    edits: ConfirmEdits = {},
  ): Promise<TaskSaved> {
    return invoke<TaskSaved>("task_candidate_confirm", {
      candidateId,
      edits,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskCandidateReject(candidateId: string, note?: string): Promise<TaskCandidate> {
    return invoke<TaskCandidate>("task_candidate_reject", {
      candidateId,
      note: note ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 采纳关联建议：追加进展并双向回写任务/记录 ID（OD-WR-307）。 */
  taskCandidateLink(
    candidateId: string,
    progressText?: string,
    note?: string,
  ): Promise<LinkReport> {
    return invoke<LinkReport>("task_candidate_link", {
      candidateId,
      progressText: progressText ?? null,
      note: note ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 拒绝关联建议：清空匹配字段，候选继续留在待审核。 */
  taskCandidateDismissMatch(candidateId: string): Promise<TaskCandidate> {
    return invoke<TaskCandidate>("task_candidate_dismiss_match", {
      candidateId,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 知识关联推荐（OD-KM-507）：只产生候选，落 work/知识关联/.candidates/。
   * knowledgeHints 来自 504 的 knowledge_hints（字符串数组，最多 8 条）。
   */
  knowledgeLinkSuggest(
    subjectKind: KnowledgeLinkSubjectKind,
    subjectId: string,
    knowledgeHints: string[] = [],
  ): Promise<KnowledgeLinkStageReport> {
    return invoke<KnowledgeLinkStageReport>("knowledge_link_suggest", {
      subjectKind,
      subjectId,
      knowledgeHints,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 用户确认候选：理由必填并过宿主闸门，写入 related_knowledge。 */
  knowledgeLinkConfirm(
    candidateId: string,
    reason: string,
  ): Promise<KnowledgeLinkReport> {
    return invoke<KnowledgeLinkReport>("knowledge_link_confirm", {
      candidateId,
      reason,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 移除记录/任务的一条知识关联；不移除时原文件字节不变。 */
  knowledgeLinkRemove(
    subjectKind: KnowledgeLinkSubjectKind,
    subjectId: string,
    knowledgeId: string,
  ): Promise<KnowledgeLinkReport> {
    return invoke<KnowledgeLinkReport>("knowledge_link_remove", {
      subjectKind,
      subjectId,
      knowledgeId,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /**
   * 对话分类（OD-ARCH-062 S1）：读宿主持久化的分类表。
   *
   * 这是唯一的分类来源；显示名、归档文件夹与 vault 绑定都以这里为准。
   * 读取失败时调用方必须显式提示，不能悄悄回退到固定四类。
   */
  categorySettingsLoad(): Promise<CategorySettingsPayload> {
    return invoke<CategorySettingsPayload>("category_settings_load").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 改一个分类：只传要改的字段；folder/vault 传空字符串表示清除映射。 */
  categoryUpdate(patch: {
    key: string;
    label?: string;
    folder?: string;
    vault?: string;
  }): Promise<{ ok: boolean; count: number }> {
    return invoke<{ ok: boolean; count: number }>("category_update", { ...patch }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 新增自定义分类：内部键由宿主生成，新增分类不会出现在 Dock。 */
  categoryAdd(input: { label: string; folder?: string }): Promise<{ ok: boolean; key: string }> {
    return invoke<{ ok: boolean; key: string }>("category_add", { ...input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 删除自定义分类。内置四类会被宿主拒绝。 */
  categoryRemove(key: string): Promise<{ ok: boolean }> {
    return invoke<{ ok: boolean }>("category_remove", { key }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 只创建尚不存在的分类目录；已有目录与文件原样保留。 */
  categoryInitFolders(): Promise<CategoryInitReceipt> {
    return invoke<CategoryInitReceipt>("category_init_folders").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：当前 Profile 的场景声明（OD-ARCH-051 S3，OD-ARCH-106 改为随 Profile 挂载）。
   *
   * 决定 Dock 上显示哪些业务场景入口。**返回 null 表示这个 Profile 没有场景声明**——
   * 基础标准（干净 DSH 底座）下这是正常状态，不是错误；宿主不会自动创建文件。
   * 只有解析/校验失败才 reject，调用方必须显式提示并回退内置入口，不能静默吞掉。
   */
  profileDecl(): Promise<ProfileDeclPayload | null> {
    return invoke<ProfileDeclPayload | null>("profile_decl_load").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：声明文件当前的内容指纹（OD-ARCH-052 第 2 步）。
   *
   * 与启动时载入的 `content_sha256` 比对，即可知道用户是否已在磁盘上改过声明。
   * 只返回指纹或 null（文件不存在），不创建文件、不改配置。
   */
  profileDeclDigest(): Promise<string | null> {
    return invoke<string | null>("profile_decl_digest").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：引擎 Profile 可选清单与本次启动实际使用的 Profile（OD-ARCH-072）。
   *
   * 只列隔离数据根里真实存在（含 package.json）的目录；标准 Profile 即使缺失也列出，
   * 由界面按存在性说明。不会创建目录、不装依赖、不改配置。
   */
  profileChoiceView(): Promise<ProfileChoiceView> {
    return invoke<ProfileChoiceView>("profile_choice_view").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 切换 Profile（null = 回到标准模式，OD-ARCH-110）。
   *
   * 写设置 → 装配资产 → 立即停止旧引擎，下一条任务按新 Profile 启动。
   * 返回的 engine_stopped 为 false 时表示旧引擎未确认停止，界面须如实提示。
   */
  profileChoiceSet(profile: string | null): Promise<ProfileChoiceReceipt> {
    return invoke<ProfileChoiceReceipt>("profile_choice_set", { profile }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 新建 / 复制自定义 Profile（OD-ARCH-109 补充）。
   *
   * `copyFrom = null` 从基础标准起手；否则复制那个 Profile 的配置与场景规则。
   * 只写隔离数据根，不装插件、不覆盖已有目录。
   */
  profileCreate(
    name: string,
    label: string,
    copyFrom: string | null,
  ): Promise<ProfileCreateReceipt> {
    return invoke<ProfileCreateReceipt>("profile_create", {
      name,
      label,
      copyFrom,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 移除自定义 Profile：移入回收目录（可恢复），出厂/当前 Profile 会被拒绝。 */
  profileRemove(name: string): Promise<ProfileRemoveReceipt> {
    return invoke<ProfileRemoveReceipt>("profile_remove", { name }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 改自定义 Profile 的显示名（OD-ARCH-126）。
   *
   * 只改登记表的 label 与场景声明的 display_name；目录名与 --profile 标识不变，
   * 因此 Skill 绑定、插件清单、线程分类与会话目录都不受影响。
   */
  profileRename(name: string, label: string): Promise<ProfileRenameReceipt> {
    return invoke<ProfileRenameReceipt>("profile_rename", { name, label }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：回收站里可恢复的自定义 Profile（OD-ARCH-125）。
   *
   * 与「已停放 Skill」同口径，只列清单，不建目录、不改文件、不联网。
   */
  profileTrashList(): Promise<ProfileTrashEntry[]> {
    return invoke<ProfileTrashEntry[]>("profile_trash_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 从回收站恢复一个 Profile：两次本地改名加一次登记写回。
   *
   * 同名已存在时拒绝且不动任何文件；不联网、不装插件。
   */
  profileTrashRestore(id: string): Promise<ProfileTrashRestoreReceipt> {
    return invoke<ProfileTrashRestoreReceipt>("profile_trash_restore", { id }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /**
   * 把一个自定义 Profile 导出成单文件迁移包（OD-ARCH-127）。
   *
   * 纯本地读写：不联网、不装插件；包里不含 `node_modules`。
   * `destDir` 省略时落到应用数据根下的 `exports/`。
   */
  profileExport(
    name: string,
    destDir?: string | null,
  ): Promise<ProfileExportReceipt> {
    return invoke<ProfileExportReceipt>("profile_export", {
      name,
      destDir: destDir ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 从迁移包导入一个自定义 Profile（OD-ARCH-127）。
   *
   * 先校验后落盘，同名一律拒绝；插件本体不进包，导入后按清单提示安装。
   */
  profileImport(
    path: string,
    renameTo?: string | null,
    label?: string | null,
  ): Promise<ProfileImportReceipt> {
    return invoke<ProfileImportReceipt>("profile_import", {
      path,
      renameTo: renameTo ?? null,
      label: label ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 只读：导出目录里已有的迁移包，供设置页一键导入。 */
  profileExportList(): Promise<ProfileBundleListing[]> {
    return invoke<ProfileBundleListing[]>("profile_export_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 在系统文件管理器里打开导出目录（不存在时先建）。 */
  profileExportOpen(): Promise<{ ok: boolean; opened: string }> {
    return invoke<{ ok: boolean; opened: string }>("profile_export_open").catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /**
   * 只读：某个 Profile 的出厂资产就绪情况（OD-ARCH-109）。
   *
   * 不传 `profile` 时看当前运行中的实例；传了就预览该 Profile。只判定不写盘，
   * 写动作只发生在切换 Profile 与启动引擎时。
   */
  profileAssetsView(profile?: string | null): Promise<ProfileAssetsView> {
    return invoke<ProfileAssetsView>("profile_assets_view", {
      profile: profile ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 就地修复某个 Profile 的资产（OD-ARCH-113）。
   *
   * 只在用户点「修复缺失 / 恢复出厂内容」时调用：补齐缺失项，被用户改过的文件
   * 先备份成 \`.bak-<epoch>\` 再按出厂内容写回。不联网、不装插件。
   */
  profileAssetsRepair(
    profile?: string | null,
  ): Promise<ProfileAssetsRepairReceipt> {
    return invoke<ProfileAssetsRepairReceipt>("profile_assets_repair", {
      profile: profile ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：停在 `profiles/.parked-skills/` 里的 Skill（OD-ARCH-117）。
   *
   * 切换 Profile 时不属于目标的 Skill 会被移入停放区（不删除），切回时自动归位。
   * 这个调用只列清单，不建目录、不改文件。
   */
  profileAssetsParked(): Promise<ParkedSkillView[]> {
    return invoke<ParkedSkillView[]>("profile_assets_parked").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：Profile 装配偏好（OD-ARCH-121）。目前只有「切换时自动补齐缺失插件」。
   *
   * 读不出来时宿主按默认「开启」返回，不会因为坏文件悄悄退回「只提示」。
   */
  profileAssemblyPrefs(): Promise<ProfileAssemblyPrefs> {
    return invoke<ProfileAssemblyPrefs>("profile_assembly_prefs").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存「切换时自动补齐缺失插件」开关；其余设置原样保留。 */
  profileAssemblyPrefsSet(autoInstallPlugins: boolean): Promise<ProfileAssemblyPrefs> {
    return invoke<ProfileAssemblyPrefs>("profile_assembly_prefs_set", {
      autoInstallPlugins,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 通过 DSH 官方插件通道安装某个 Profile 缺的插件（OD-ARCH-109）。
   *
   * 会联网、会写 profile 目录，只由用户点「安装」触发；失败时回执里带原样输出。
   */
  profilePluginInstall(
    profile: string,
    pkg: string,
  ): Promise<ProfilePluginInstallReceipt> {
    return invoke<ProfilePluginInstallReceipt>("profile_plugin_install", {
      profile,
      package: pkg,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 一次补齐某个 Profile 缺失的插件（OD-ARCH-114）。
   *
   * 只装探测为缺失/版本不符的包，单个失败不中断其余；安装后重新探测并回报
   * 仍然缺的项。会联网、只由用户点「安装」触发。
   */
  profilePluginsEnsure(
    profile?: string | null,
  ): Promise<ProfilePluginsEnsureReceipt> {
    return invoke<ProfilePluginsEnsureReceipt>("profile_plugins_ensure", {
      profile: profile ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 给自建 Profile 声明一个插件（OD-ARCH-128）。
   *
   * 本地已就绪就只补登记；缺件才走 DSH 插件通道联网装，装成功才写登记表。
   * 基础标准与出厂 Profile 都会被宿主拒绝，理由放在错误文案里。
   */
  profilePluginsAdd(
    profile: string | null,
    pkg: string,
  ): Promise<ProfilePluginAddReceipt> {
    return invoke<ProfilePluginAddReceipt>("profile_plugins_add", {
      profile,
      package: pkg,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存新的成果目录。只影响之后新建的成果，不迁移、不覆盖既有文件。 */
  setArtifactRoot(path: string): Promise<{
    ok: boolean;
    artifact_root: string;
    note: string;
  }> {
    return invoke<{ ok: boolean; artifact_root: string; note: string }>(
      "task_set_artifact_root",
      { path },
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存新的库根。只影响之后的 @ 引用与技能写入，不迁移、不覆盖既有文件。 */
  setLibraryRoot(path: string): Promise<{
    ok: boolean;
    library_root: string;
    note: string;
  }> {
    return invoke<{ ok: boolean; library_root: string; note: string }>(
      "task_set_library_root",
      { path },
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 工作记录根信息（OD-WR-315）：当前生效路径、来源与已保存选择。 */
  workRootInfo(): Promise<WorkingRootInfo> {
    return invoke<WorkingRootInfo>("work_root_info").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 存量周文件迁移预览：只解析、不写盘（OD-WR-309）。 */
  worklogMigratePreview(): Promise<MigrationPreview> {
    return invoke<MigrationPreview>("worklog_migrate_preview").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 执行存量周文件迁移；confirm 必须为 true。 */
  worklogMigrateApply(confirm: boolean): Promise<MigrationReport> {
    return invoke<MigrationReport>("worklog_migrate_apply", { confirm }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存工作记录根。只影响之后新建的记录与任务。 */
  setWorkingRoot(path: string): Promise<{
    ok: boolean;
    working_root: string;
    note: string;
  }> {
    return invoke<{ ok: boolean; working_root: string; note: string }>(
      "task_set_working_root",
      { path },
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 在系统文件管理器中打开当前成果目录（只读）。 */
  /** 知识库根状态（OD-KB-001 P1）：只读，不扫描、不读正文。 */
  knowledgeVaultStatus(): Promise<KnowledgeVaultRootStatus> {
    return invoke<KnowledgeVaultRootStatus>("knowledge_vault_status").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存知识库根。宿主只写设置文件，不创建目录、不做写入探针。 */
  setKnowledgeVaultRoot(path: string): Promise<{
    ok: boolean;
    knowledge_vault_root: string;
    note: string;
  }> {
    return invoke<{ ok: boolean; knowledge_vault_root: string; note: string }>(
      "knowledge_vault_set_root",
      { path },
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 清除知识库根选择；不动知识库内任何文件。 */
  clearKnowledgeVaultRoot(): Promise<{ ok: boolean }> {
    return invoke<{ ok: boolean }>("knowledge_vault_clear_root").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 只读扫描或刷新已保存的知识库根；结果只在内存，不建立索引。 */
  knowledgeVaultScan(): Promise<KnowledgeVaultScan> {
    return invoke<KnowledgeVaultScan>("knowledge_vault_scan").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取知识库内一篇 Markdown/纯文本笔记；附件只列元数据，不读正文。 */
  knowledgeVaultReadNote(relativePath: string): Promise<KnowledgeVaultNote> {
    return invoke<KnowledgeVaultNote>("knowledge_vault_read_note", {
      relativePath,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 解析 Frontmatter、标签与正文边界（只读）。 */
  knowledgeVaultParseNote(
    relativePath: string,
  ): Promise<KnowledgeVaultParsedNote> {
    return invoke<KnowledgeVaultParsedNote>("knowledge_vault_parse_note", {
      relativePath,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 保存已有笔记；expectedSha256 来自打开时读取，冲突时宿主不写入。 */
  knowledgeVaultSaveNote(
    relativePath: string,
    content: string,
    expectedSha256: string,
  ): Promise<KnowledgeVaultSaveOutcome> {
    return invoke<KnowledgeVaultSaveOutcome>("knowledge_vault_save_note", {
      relativePath,
      content,
      expectedSha256,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 在已扫描笔记上按关键词、标签与属性筛选；不建立持久索引。 */
  knowledgeVaultSearch(
    query: KnowledgeVaultSearchQuery,
  ): Promise<KnowledgeVaultSearchResponse> {
    return invoke<KnowledgeVaultSearchResponse>("knowledge_vault_search", {
      query,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** Plan 6 深度档检索：词法命中 + 邻接/实体扩展 + Source 回溯 + 缺口。 */
  knowledgeDeepQuery(
    question: string,
    topicHints: string[] = [],
  ): Promise<KnowledgeDeepQueryResponse> {
    return invoke<KnowledgeDeepQueryResponse>("knowledge_deep_query", {
      question,
      topicHints,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 用系统处理程序打开已校验的根内附件；不读取附件正文。 */
  knowledgeVaultOpenAttachment(relativePath: string): Promise<string> {
    return invoke<string>("knowledge_vault_open_attachment", {
      relativePath,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 显式重建内存链接索引（P3-S04）；不写知识库、不启动后台监听。 */
  knowledgeVaultRebuildIndex(): Promise<KnowledgeVaultIndex> {
    return invoke<KnowledgeVaultIndex>("knowledge_vault_rebuild_index").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取当前已发布索引；没有索引时为 null，不触发重建。 */
  knowledgeVaultIndexStatus(): Promise<KnowledgeVaultIndex | null> {
    return invoke<KnowledgeVaultIndex | null>("knowledge_vault_index_status").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 只读当前索引里一篇笔记的正向链接与反向链接。 */
  knowledgeVaultNoteLinks(relativePath: string): Promise<KnowledgeVaultNoteLinks> {
    return invoke<KnowledgeVaultNoteLinks>("knowledge_vault_note_links", {
      relativePath,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** Plan 4：读取一页 Wiki 的版本链（只读 .history 台账）。 */
  wikiHistoryList(path: string): Promise<WikiHistoryEntry[]> {
    return invoke<WikiHistoryEntry[]>("wiki_history_list", { path }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** Plan 8：读取最近的知识库写入台账（新到旧，默认 10 条）。 */
  wikiRecentUpdates(limit = 10): Promise<WikiHistoryEntry[]> {
    return invoke<WikiHistoryEntry[]>("wiki_recent_updates", { limit }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** Plan 8：汇总 .history/consolidation-*.json 的失败计数（只读，不写文件）。 */
  wikiConsolidationFailures(): Promise<WikiConsolidationFailureSummary> {
    return invoke<WikiConsolidationFailureSummary>("wiki_consolidation_failures").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读书书架（OD-READ-001）：只列书目摘要与阅读目录，不读正文。 */
  readingLibrary(): Promise<ReadingLibrary> {
    return invoke<ReadingLibrary>("reading_library").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 导入用户显式选择的阅读文件；重复内容返回已有书，不覆盖。 */
  readingImportBook(path: string): Promise<ReadingImportResult> {
    return invoke<ReadingImportResult>("reading_import_book", { path }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取整本书（正文、章节、批注与已保存整理稿摘要）。 */
  readingBook(bookId: string): Promise<ReadingBook> {
    return invoke<ReadingBook>("reading_book", { bookId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  readingAnnotationAdd(
    bookId: string,
    draft: ReadingAnnotationDraft,
  ): Promise<ReadingAnnotation> {
    return invoke<ReadingAnnotation>("reading_annotation_add", { bookId, draft }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  readingAnnotationUpdate(
    bookId: string,
    annotationId: string,
    patch: ReadingAnnotationPatch,
  ): Promise<ReadingAnnotation> {
    return invoke<ReadingAnnotation>("reading_annotation_update", {
      bookId,
      annotationId,
      patch,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  readingAnnotationDelete(
    bookId: string,
    annotationId: string,
  ): Promise<ReadingBookMeta> {
    return invoke<ReadingBookMeta>("reading_annotation_delete", {
      bookId,
      annotationId,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  readingProgressSet(bookId: string, percent: number): Promise<ReadingBookMeta> {
    return invoke<ReadingBookMeta>("reading_progress_set", { bookId, percent }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 记录真实阅读时长（单次最多 3600 秒，按 UTC 日期累计）。 */
  readingTimeAdd(bookId: string, seconds: number): Promise<ReadingProgress> {
    return invoke<ReadingProgress>("reading_time_add", { bookId, seconds }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存用户确认的 AI 整理稿；不自动写知识库。 */
  readingNoteSave(
    bookId: string,
    title: string,
    markdown: string,
    annotationIds: string[],
  ): Promise<ReadingSavedNote> {
    return invoke<ReadingSavedNote>("reading_note_save", {
      bookId,
      title,
      markdown,
      annotationIds,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  readingNoteRead(bookId: string, noteId: string): Promise<string> {
    return invoke<string>("reading_note_read", { bookId, noteId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 确定性导出当前书的划线/标记/想法；不调用模型。 */
  readingExportNotes(bookId: string): Promise<ReadingNoteFile> {
    return invoke<ReadingNoteFile>("reading_export_notes", { bookId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 首页阅读统计：本地书籍 + RSS 文章篇数；失败原样抛出。 */
  readingStats(): Promise<ReadingStats> {
    return invoke<ReadingStats>("reading_stats").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** EPUB 包内媒体（odmedia: 标记）按 zip 路径取 base64。 */
  readingMediaExtract(bookId: string, mediaRef: string): Promise<ReadingMediaPayload> {
    return invoke<ReadingMediaPayload>("reading_media_extract", { bookId, mediaRef }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 导入时缓存的 EPUB 封面。 */
  readingCoverImage(bookId: string): Promise<ReadingMediaPayload> {
    return invoke<ReadingMediaPayload>("reading_cover_image", { bookId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 删除一本本地书籍；后端保留 exports/，订阅文章会被拒绝。 */
  readingDeleteBook(bookId: string): Promise<void> {
    return invoke<void>("reading_delete_book", { bookId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 本地书籍改名：后端同步更新 books/ 与 meta/ 的 title，订阅文章会被拒绝。 */
  readingRenameBook(bookId: string, title: string): Promise<ReadingBookMeta> {
    return invoke<ReadingBookMeta>("reading_rename_book", { bookId, title }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 重新抽取 EPUB/MOBI 正文，补齐媒体标记与作者，并按引文重定位批注。 */
  readingRefreshContent(bookId: string): Promise<ReadingRefreshResult> {
    return invoke<ReadingRefreshResult>("reading_refresh_content", { bookId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** RSS 正文远程图片：后端只允许 http/https 图片并转成 base64。 */
  readingRemoteMedia(url: string): Promise<ReadingMediaPayload> {
    return invoke<ReadingMediaPayload>("reading_remote_media", { url }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 健脑室订阅清单；首次调用会把预置源写入本机阅读目录。 */
  rssSubscriptionsList(): Promise<RssSubscription[]> {
    return invoke<RssSubscription[]>("rss_subscriptions_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 健脑室空态用的内置精选作者清单。 */
  rssPresetSources(): Promise<RssPresetSource[]> {
    return invoke<RssPresetSource[]>("rss_preset_sources").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 「允许内网订阅源」开关，默认关；只影响订阅源拉取。 */
  rssSettingsGet(): Promise<boolean> {
    return invoke<boolean>("rss_settings_get").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存「允许内网订阅源」开关；返回保存后的值。 */
  rssSettingsSetAllowPrivateFeeds(allow: boolean): Promise<boolean> {
    return invoke<boolean>("rss_settings_set_allow_private_feeds", { allow }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  rssSubscriptionAdd(url: string, name?: string): Promise<RssSubscription> {
    return invoke<RssSubscription>("rss_subscription_add", { url, name }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  rssSubscriptionRemove(id: string): Promise<void> {
    return invoke<void>("rss_subscription_remove", { id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 拉取指定订阅或全部订阅；失败项在 report.errors 里逐条返回。 */
  rssFetch(subscriptionId?: string): Promise<RssFetchReport> {
    return invoke<RssFetchReport>("rss_fetch", { subscriptionId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  rssArticlesList(): Promise<RssArticleMeta[]> {
    return invoke<RssArticleMeta[]>("rss_articles_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  rssArticleMarkRead(bookId: string): Promise<RssArticleMeta> {
    return invoke<RssArticleMeta>("rss_article_mark_read", { bookId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 收藏/取消收藏订阅文章；只更新 articles/ 元数据。 */
  rssArticleSetFavorite(bookId: string, favorite: boolean): Promise<RssArticleMeta> {
    return invoke<RssArticleMeta>("rss_article_set_favorite", { bookId, favorite }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 单篇订阅文章重新抓取所属 feed，回填旧图片占位；有批注时后端不改文件。 */
  rssRefreshArticle(bookId: string): Promise<RssArticleRefreshResult> {
    return invoke<RssArticleRefreshResult>("rss_refresh_article", { bookId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 建立收件箱/概念/方法/原文骨架与空索引（幂等）。 */
  knowledgeIngestInit(): Promise<KnowledgeIngestInit> {
    return invoke<KnowledgeIngestInit>("knowledge_ingest_init").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 收件箱前 5 份材料脱敏后组装整理提示词。 */
  knowledgeIngestPrepare(): Promise<KnowledgeIngestPrepare> {
    return invoke<KnowledgeIngestPrepare>("knowledge_ingest_prepare").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 把文件字节列表准入 raw/（S1 宿主命令；前端通常走路径版本）。 */
  knowledgeRawAdmit(
    files: Array<{ name: string; bytes: number[] }>,
  ): Promise<KnowledgeRawAdmitReport> {
    return invoke<KnowledgeRawAdmitReport>("knowledge_raw_admit", { files }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 从系统文件选择框给出的绝对路径读取并准入 raw/。 */
  knowledgeRawAdmitPaths(paths: string[]): Promise<KnowledgeRawAdmitReport> {
    return invoke<KnowledgeRawAdmitReport>("knowledge_raw_admit_paths", { paths }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 只读治理记录。写治理文件没有前端命令。 */
  knowledgeGovernanceList(kind: string): Promise<KnowledgeGovernanceRecord[]> {
    return invoke<KnowledgeGovernanceRecord[]>("knowledge_governance_list", { kind }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 整理结果先进入待审核队列，不直接写知识库。 */
  knowledgeReviewStage(resultText: string, sourcePaths: string[] = []): Promise<KnowledgeReviewItem> {
    return invoke<KnowledgeReviewItem>("knowledge_review_stage", { resultText, sourcePaths }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  knowledgeReviewList(): Promise<KnowledgeReviewListing> {
    return invoke<KnowledgeReviewListing>("knowledge_review_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  knowledgeReviewDecide(id: string, decision: string): Promise<KnowledgeReviewDecision> {
    return invoke<KnowledgeReviewDecision>("knowledge_review_decide", { id, decision }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** OD-ARCH-152：把模型写在 workspace/staging/kb/ 的卡同步进知识库根。 */
  knowledgeSyncToVault(): Promise<KnowledgeSyncReport> {
    return invoke<KnowledgeSyncReport>("knowledge_sync_to_vault").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** OD-KB-202：列出 workspace 暂存区待审卡片（只读）。 */
  knowledgeStagingList(): Promise<KnowledgeStagingList> {
    return invoke<KnowledgeStagingList>("knowledge_staging_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 审核通过：只落库勾选的暂存卡。 */
  knowledgeStagingSync(relativePaths: string[]): Promise<KnowledgeSyncReport> {
    return invoke<KnowledgeSyncReport>("knowledge_staging_sync", { relativePaths }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 审核拒绝：删除勾选的暂存卡。 */
  knowledgeStagingDiscard(relativePaths: string[]): Promise<KnowledgeStagingDiscardReport> {
    return invoke<KnowledgeStagingDiscardReport>("knowledge_staging_discard", {
      relativePaths,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  knowledgeConflictResolve(
    subject: string,
    decision: "resolved" | "deferred" | "needs_more",
    note = "",
  ): Promise<KnowledgeGovernanceRecord> {
    return invoke<KnowledgeGovernanceRecord>("knowledge_conflict_resolve", {
      subject,
      decision,
      note,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 确定性过期检查；不调用模型。 */
  knowledgeQualityReport(): Promise<KnowledgeQualityReport> {
    return invoke<KnowledgeQualityReport>("knowledge_quality_report").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** Plan 7：手动全库审计；只派生既有索引与 Frontmatter 数据。 */
  knowledgeAuditRun(): Promise<KnowledgeAuditReport> {
    return invoke<KnowledgeAuditReport>("knowledge_audit_run").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 在系统文件管理器中打开当前成果目录（只读）。 */
  openArtifactRoot(): Promise<{ ok: boolean; opened: string }> {
    return invoke<{ ok: boolean; opened: string }>(
      "task_open_artifact_root",
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 列出本轮任务时间窗内生成的成果文件（只读元数据，不读正文）。 */
  listGeneratedFiles(
    sinceMs: number,
    untilMs: number,
  ): Promise<{
    root: string;
    items: Array<{ relative_path: string; file_name: string; modified_at: number }>;
  }> {
    return invoke<{
      root: string;
      items: Array<{ relative_path: string; file_name: string; modified_at: number }>;
    }>("task_list_generated_files", { sinceMs, untilMs }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 用系统默认处理程序打开对话里提到的成果文件（只允许成果目录内的普通文件）。 */
  openLocalFile(path: string): Promise<{ ok: boolean; opened: string }> {
    return invoke<{ ok: boolean; opened: string }>("task_open_local_file", { path }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 列出各 DSH Profile 生效的 provider / 模型（只取非机密字段；不读凭证值）。
   *
   * 不同 Profile 的**模型选择互不相通**（只有凭据共享），所以这里把各 Profile 的候选都列出来。
   *
   * 带缓存（OD-ARCH-041）。
   *
   * 宿主侧同样要起 node 进程（~1-2 秒）；候选只在改选模型时变化，
   * 因此缓存到下次 invalidateEngineFactsCache 为止。
   */
  listModelRoutes(refresh = false): Promise<ModelRouteListing> {
    if (refresh) {
      // 设置页保存前要按磁盘上的最新配置做档位预检：缓存可能还是上一次保存前的。
      return invoke<ModelRouteListing>("task_list_model_routes")
        .catch((e) => {
          throw new Error(normalizeError(e));
        })
        .then((value) => {
          if (value.ok) engineFactsCache.setModelRoutes(value);
          return value;
        });
    }
    const cachedRoutes = engineFactsCache.getModelRoutes();
    if (cachedRoutes) return Promise.resolve(cachedRoutes);
    let routesInflight = engineFactsCache.getModelRoutesInflight();
    if (!routesInflight) {
      routesInflight = invoke<ModelRouteListing>("task_list_model_routes")
        .catch((e) => {
          throw new Error(normalizeError(e));
        })
        .finally(() => {
          engineFactsCache.setModelRoutesInflight(null);
        })
        .then((value) => {
          engineFactsCache.setModelRoutes(value);
          return value;
        });
    }

    engineFactsCache.setModelRoutesInflight(routesInflight);

    return routesInflight;
  },

  /**
   * 选定模型：把该 Profile 的 provider 配置 + 选中的模型写成 OmniDesk 自己的覆盖文件
   * （只含非机密字段），并重启引擎、重新判定端点。
   */
  setModelRoute(input: {
    sourceProfile: string;
    provider: string;
    model: string;
    /** 思考等级（对应 DSH 的 reasoningEffort）；默认 "default"＝不传该参数。 */
    reasoningEffort?: string;
  }): Promise<{
    ok: boolean;
    route: { provider: string; model: string; endpoint: string | null; category: string };
    note: string;
    /** 实际提交给宿主的思考档位；情形 3 为 "default"。 */
    reasoningEffort: string;
    /** 需要一句话告知用户的档位调整；null 表示无需提示。 */
    advisory: string | null;
  }> {
    const requested = input.reasoningEffort ?? "default";
    return (async () => {
      // OD-ARCH-175：预检不再 throw。目录不可用/未声明时照所选档位提交；本地能
      // 确证必败时改发 default，并把一句话 advisory 交还调用方展示。
      const evidence =
        requested === "default" ? null : await collectModelEffortEvidence(input);
      const decision = planModelRouteEffort(evidence, requested);
      const result = await invoke<{
        ok: boolean;
        route: { provider: string; model: string; endpoint: string | null; category: string };
        note: string;
      }>("task_set_model_route", {
        sourceProfile: input.sourceProfile,
        provider: input.provider,
        model: input.model,
        reasoningEffort: decision.submit,
      }).catch((e) => {
        throw new Error(normalizeError(e));
      });
      return {
        ...result,
        reasoningEffort: decision.submit,
        advisory: decision.advisory,
      };
    })();
  },

  /**
   * 模型目录（OD-ARCH-048）。
   *
   * web-api 通道直读 DSH `session/modelCatalog`；ACP 通道不支持时返回
   * `available: false` 并带上真实原因，界面回退到 Profile 候选列表。
   *
   * 不读、不转发任何凭证：目录只有 provider/模型标识/思考等级。
   */
  listEngineModels(refresh = false): Promise<EngineModelCatalog> {
    const cachedCatalog = engineFactsCache.getCatalog();
    if (!refresh && cachedCatalog) return Promise.resolve(cachedCatalog);
    const catalogInflight = engineFactsCache.getCatalogInflight();
    if (!refresh && catalogInflight) return catalogInflight;
    const request = invoke<{
      channel?: string;
      default?: { provider?: string | null; model?: string | null; effort?: string | null };
      routable_providers?: string[];
      groups?: EngineModelCatalog["groups"];
      models?: EngineModelCatalog["models"];
      failures?: Array<Record<string, unknown>>;
    }>("engine_list_models", { refresh })
      .then((value) => ({
        available: true,
        channel: value.channel ?? "web-api",
        default: value.default,
        routable_providers: value.routable_providers,
        groups: value.groups ?? [],
        models: value.models ?? [],
        failures: value.failures ?? [],
      }) as EngineModelCatalog)
      .catch((e) => {
        const reason = normalizeError(e);
        // 通道不支持是「正常的回退」，不是故障：如实标注并让界面用 Profile 候选。
        const unsupported = /unsupported|only available on the web-api/i.test(reason);
        return {
          available: false,
          channel: unsupported ? "acp" : "web-api",
          reason: unsupported
            ? "当前通道不支持直读模型目录（ACP）：已回退到 Profile 候选列表。"
            : reason,
        } as EngineModelCatalog;
      });

    // refresh=true 视为强制重取：结果直接返回，不写共享缓存。
    if (refresh) return request;
    const inflight = request.finally(() => {
      engineFactsCache.setCatalogInflight(null);
    });
    engineFactsCache.setCatalogInflight(inflight);
    void inflight.then(
      (value) => {
        // 失败结果不缓存：下次挂载应能重新尝试（例如引擎当时还没起来）。
        if (value.available) engineFactsCache.setCatalog(value);
      },
      () => undefined,
    );
    return inflight;
  },


  // -------------------------------------------------------------------------
  // 原生设置页（OD-ARCH-053）。密钥只在保存时单向传入，永不回读。
  // -------------------------------------------------------------------------

  /** 读取模型配置与非机密凭据状态（已配置 / 来源 / 是否可写）。 */
  modelSettingsLoad(): Promise<ModelSettingsView> {
    return invoke<ModelSettingsView>("model_settings_load").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 保存模型配置；`apiKey` 非空时同时写入 DSH 凭据服务。
   * 宿主返回体只有 `key_written` 与错误原因，不含密钥本身。
   */
  modelSettingsSave(input: {
    settings: ModelSettings;
    /** 密钥要写进哪个凭据引用；留空或不属于本配置时宿主拒绝写密钥。 */
    apiKeyRef?: string | null;
    apiKey?: string | null;
  }): Promise<ModelSettingsSaveReceipt> {
    return invoke<ModelSettingsSaveReceipt>("model_settings_save", {
      settings: input.settings,
      apiKeyRef: input.apiKeyRef ?? null,
      apiKey: input.apiKey ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 在系统编辑器里打开场景声明文件。宿主不接受任何路径参数。 */
  /**
   * 测试连接并顺带拉模型列表（OD-ARCH-054 S1/S2）。
   *
   * 由 DSH 发真实请求；`apiKey` 只用于这一次探测，不落盘。失败也返回结构化结果
   * （分类 + 原因），网络/鉴权错误不算异常抛出。
   */
  modelSettingsProbe(input: {
    /** 已保存的提供商名：端点与它一致时 DSH 才会沿用该路由的凭据。 */
    provider?: string | null;
    baseUrl: string;
    api: string;
    apiKey?: string | null;
  }): Promise<ModelProbeReceipt> {
    return invoke<ModelProbeReceipt>("model_settings_probe", {
      provider: input.provider ?? null,
      baseUrl: input.baseUrl,
      api: input.api,
      apiKey: input.apiKey ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  profileDeclOpen(): Promise<ProfileDeclOpenReceipt> {
    return invoke<ProfileDeclOpenReceipt>("profile_decl_open").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存场景声明：宿主先校验，失败拒绝写；通过则备份旧文件后原子写。 */
  profileDeclSave(text: string): Promise<ProfileDeclSaveReceipt> {
    return invoke<ProfileDeclSaveReceipt>("profile_decl_save", { text }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：取一份起步场景声明模板（OD-ARCH-122）。
   *
   * 只在内存里生成文本，不写盘。用户还要在声明页点「校验并保存」才会落文件。
   * `has_existing` 为真表示当前 Profile 已有声明，保存会覆盖（旧文件先备份）。
   */
  profileDeclStarter(label?: string): Promise<ProfileDeclStarter> {
    return invoke<ProfileDeclStarter>("profile_decl_starter", {
      label: label ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },
  /**
   * 只读：Profile 规则资产（OD-ARCH-068）。
   *
   * 文件不存在时 `loaded=false` 且无 error（纯净底座）；文件损坏时 `error` 有值，
   * 此时提交会被宿主拒绝——界面必须显式提示，不能当作“没有规则”继续跑。
   */
  profileRules(): Promise<ProfileRulesView> {
    return invoke<ProfileRulesView>("profile_rules_load").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存规则资产：宿主先完整校验，失败整次拒绝、旧文件保留；通过则备份并原子写。 */
  profileRulesSave(text: string): Promise<ProfileRulesSaveReceipt> {
    return invoke<ProfileRulesSaveReceipt>("profile_rules_save", { text }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 恢复出厂默认规则包（同样先备份旧文件）。 */
  profileRulesRestoreDefault(): Promise<ProfileRulesSaveReceipt> {
    return invoke<ProfileRulesSaveReceipt>("profile_rules_restore_default").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取出站敏感词典（OD-MASK-160e）。文件不存在时宿主返回空模板视图。 */
  sensitiveDictGet(): Promise<SensitiveDictView> {
    return invoke<SensitiveDictView>("sensitive_dict_get").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存敏感词典：宿主校验字段/数量/大小，旧文件先备份再原子写回。 */
  sensitiveDictSave(
    entries: SensitiveDictEntry[],
    blocklist: SensitiveBlockTerm[],
  ): Promise<SensitiveDictSaveReceipt> {
    return invoke<SensitiveDictSaveReceipt>("sensitive_dict_save", { entries, blocklist }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /**
   * 保存「场景 → Skill」绑定（OD-ARCH-129）。
   *
   * 只替换规则包里的 skill_bindings，其余规则内容由宿主原样保留；
   * 基础标准会被宿主拒绝，界面据此禁用入口。
   */
  profileSkillBindingsSave(
    bindings: SkillBindingChoice[],
  ): Promise<ProfileRulesSaveReceipt> {
    return invoke<ProfileRulesSaveReceipt>("profile_skill_bindings_save", { bindings }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /**
   * 打开当前 Profile 自带的 Skill 源目录（OD-ARCH-131）。
   * 首次点才创建目录；基础标准由宿主拒绝。
   */
  profileSkillSourceOpen(): Promise<{
    ok: boolean;
    opened?: string;
    path?: string;
    note: string;
  }> {
    return invoke<{
      ok: boolean;
      opened?: string;
      path?: string;
      note: string;
    }>("profile_skill_source_open").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 按名字生成一份 Profile 自带 Skill 的起步模板（已存在不覆盖）。 */
  profileSkillScaffold(name: string): Promise<{
    ok: boolean;
    created: boolean;
    path: string;
    note: string;
  }> {
    return invoke<{
      ok: boolean;
      created: boolean;
      path: string;
      note: string;
    }>("profile_skill_scaffold", { name }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 能力管理（OD-ARCH-072）：只读读取 Skill 与插件清单。
   *
   * 读的是隔离实例自己的 `~/OmniDesk/runtime/dsh-home/`，不碰原版 DSH 数据根。
   */
  capabilities(): Promise<CapabilityView> {
    return invoke<CapabilityView>("capability_view").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 配置解释（OD-ARCH-173 阶段 5）：只读返回路由、提示词分段字符、
   * 预设工具声明与最近会话计数。不返回提示词正文、用户对话或凭据。
   */
  diagnosticsMetadata(): Promise<DiagnosticsMetadata> {
    return invoke<DiagnosticsMetadata>("diagnostics_metadata").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 插件启停：只改 profile 的 bundles，写前宿主自动备份；重启后生效。 */
  capabilitySetPlugin(input: {
    name: string;
    enabled: boolean;
  }): Promise<CapabilityReceipt> {
    return invoke<CapabilityReceipt>("capability_set_plugin", input).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 在系统文件管理器打开 Skill 目录（固定路径，无参数）。 */
  capabilityOpenSkills(): Promise<{ ok: boolean; opened: string; note: string }> {
    return invoke<{ ok: boolean; opened: string; note: string }>(
      "capability_open_skills",
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 一键安装/重装本机 AnySearch Skill（固定上游版本，保留已有 .env）。 */
  capabilityInstallAnysearch(): Promise<AnySearchInstallReceipt> {
    return invoke<AnySearchInstallReceipt>("capability_install_anysearch").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },



  /**
   * 幂等准备引擎任务的隔离工作目录（本地数据根），并返回其绝对路径。
   * 只创建空目录；不做任何写入，也不改变任何配置。
   */
  prepareWorkspaceDir(): Promise<{
    ok: boolean;
    workspace_dir: string | null;
    error: string | null;
  }> {
    return invoke<{ ok: boolean; workspace_dir: string | null; error: string | null }>(
      "task_prepare_workspace_dir",
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },







  /** 读取仓库外流程包；失败时整次拒绝，界面不得退回看似成功的默认文案。 */
  offlineFlowPack(): Promise<OfflineFlowPackResponse> {
    return invoke<OfflineFlowPackResponse>("offline_flow_pack").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },






  /** 新建项目（OD-KM-508）：名称与目标过宿主闸门后才落盘。 */
  projectCreate(draft: ProjectDraftInput): Promise<ProjectInfo> {
    return invoke<ProjectInfo>("project_create", { draft }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  projectUpdate(id: string, patch: ProjectPatchInput): Promise<ProjectInfo> {
    return invoke<ProjectInfo>("project_update", { id, patch }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  projectList(): Promise<ProjectListing> {
    return invoke<ProjectListing>("project_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 项目概览：任务/记录/素材/知识全部反向派生，素材计数来自素材篮只读查询。 */
  projectOverview(projectId: string): Promise<ProjectOverview> {
    return invoke<ProjectOverview>("project_overview", { projectId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取项目复盘草稿/已确认稿；不存在返回 exists=false，不建文件。 */
  projectReviewRead(projectId: string): Promise<ProjectReviewRead> {
    return invoke<ProjectReviewRead>("project_review_read", { projectId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存项目复盘正文；宿主校验五段标题与 #t-… 引用，草稿覆盖前留 .bak。 */
  projectReviewSave(
    projectId: string,
    taskIds: string[],
    content: string,
  ): Promise<ProjectReviewReceipt> {
    return invoke<ProjectReviewReceipt>("project_review_save", {
      projectId,
      taskIds,
      content,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 确认项目复盘草稿；已确认稿拒绝再次生成覆盖。 */
  projectReviewConfirm(projectId: string): Promise<ProjectReviewReceipt> {
    return invoke<ProjectReviewReceipt>("project_review_confirm", { projectId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  // -------------------------------------------------------------------------
  // 写作素材（OD-KM-506）。AI 只经既有分析链路暂存候选，审核状态只由用户动作推进。
  // -------------------------------------------------------------------------


  /** 用户主动收藏；标题、正文、来源引用与标签过宿主闸门后才落盘。 */
  materialCreate(draft: MaterialDraftInput): Promise<WritingMaterial> {
    return invoke<WritingMaterial>("material_create", { draft }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  materialList(filter: MaterialFilter = {}): Promise<MaterialListing> {
    return invoke<MaterialListing>("material_list", { filter }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 素材详情：带来源追溯（源记录/任务/知识定位与引用原文）。 */
  materialGet(id: string): Promise<MaterialDetail> {
    return invoke<MaterialDetail>("material_get", { id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 审核：confirm / return / reject / defer / archive；退回与拒绝必须给理由。 */
  materialReview(
    id: string,
    action: MaterialReviewAction,
    reason?: string | null,
  ): Promise<WritingMaterial> {
    return invoke<WritingMaterial>("material_review", { id, action, reason }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },




  /**
   * 智能素材收集（OD-WT-605）：默认只返回已确认素材；待审核需显式打开。
   * 查询条件不落盘、不外发；写作任务编号在宿主侧过闸门。
   */
  writingCollectMaterials(input: WritingCollectInput): Promise<WritingCollectResponse> {
    return invoke<WritingCollectResponse>("writing_collect_materials", { request: input }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /** 从工作记录选材：只读检索，返回 200 字以内摘要；不落盘、不采纳。 */
  writingWorklogCandidates(keyword: string): Promise<WritingWorklogCandidates> {
    return invoke<WritingWorklogCandidates>("writing_worklog_candidates", { keyword }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /** 从工作任务选材：只读检索；用户勾选后才经素材创建通道进入待审核。 */
  writingTaskCandidates(keyword: string): Promise<WritingTaskCandidates> {
    return invoke<WritingTaskCandidates>("writing_task_candidates", { keyword }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 用户采纳/排除/标注重点：写回素材包，状态记录只追加。 */
  writingSelectMaterials(input: WritingSelectInput): Promise<WritingSelectResult> {
    return invoke<WritingSelectResult>("writing_select_materials", { request: input }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /**
   * 写作素材联网检索（anysearch 薄封装）：检索词过宿主红线与掩码后调用本机
   * AnySearch CLI；结果只返回界面，不落盘。CLI 缺失时如实报错。
   */
  writingWebSearch(input: { query: string; max_results?: number }): Promise<WritingWebSearchOutcome> {
    return invoke<WritingWebSearchOutcome>("writing_web_search", {
      request: { query: input.query, max_results: input.max_results ?? 6 },
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 单页正文抽取：只接受公网 http/https；结果不落盘，用户确认后才写入素材库。 */
  writingWebExtract(url: string): Promise<WritingWebExtractOutcome> {
    return invoke<WritingWebExtractOutcome>("writing_web_extract", { request: { url } }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },




  /** 写作任务列表（OD-WT-610 只读）：排序与状态/类型白名单由 601 宿主校验。 */
  writingList(
    filter: {
      status?: string;
      document_type?: string;
      date_from?: string;
      date_to?: string;
    } = {},
  ): Promise<{ items: WritingTask[]; broken: number }> {
    return invoke<{ items: WritingTask[]; broken: number }>("writing_list", {
      filter,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 需求简报编辑（OD-WT-702）：宿主校验字段与状态，写 frontmatter 并追加
   * 「更新简报」记录；已归档/已取消任务会被拒绝。
   */
  writingUpdate(input: WritingUpdateInput): Promise<WritingTask> {
    return invoke<WritingTask>("writing_update", { request: input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /**
   * 保存或清除本稿件的模型偏好（OD-WT-812）。
   *
   * provider/model 由宿主白名单校验（字母、数字与 - _ / .）；
   * 两者都留空表示清除偏好。effort 为空表示跟随模型默认。
   * 只写任务 JSON，不重启引擎。
   */
  writingModelPreferenceSave(input: {
    writing_id: string;
    provider?: string | null;
    model?: string | null;
    effort?: string | null;
    scope?: string | null;
  }): Promise<WritingTask> {
    return invoke<WritingTask>("writing_model_preference_save", {
      request: {
        writing_id: input.writing_id,
        provider: input.provider ?? null,
        model: input.model ?? null,
        effort: input.effort ?? null,
        scope: input.scope ?? null,
      },
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 大纲生成准备（OD-WT-606）：宿主校验任务状态与素材包后返回提示词。
   * 模型调用仍由界面侧提交；本命令不写文件。
   */
  writingOutlineGenerate(input: WritingOutlineGenerateInput): Promise<WritingOutlinePrompt> {
    return invoke<WritingOutlinePrompt>("writing_outline_generate", { request: input }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /** 确认可编辑大纲：写 outline.md + 版本快照，并迁移到写作中。 */
  writingOutlineConfirm(input: WritingOutlineConfirmInput): Promise<WritingOutlineConfirmed> {
    return invoke<WritingOutlineConfirmed>("writing_outline_confirm", { request: input }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /** 读取已确认大纲；未确认时返回明确错误。 */
  writingOutlineGet(writingId: string): Promise<WritingOutlineConfirmed> {
    return invoke<WritingOutlineConfirmed>("writing_outline_get", { writingId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /**
   * 章节生成准备（OD-WT-607）：宿主校验任务状态、已确认大纲与本章素材后返回
   * 提示词。模型调用仍由界面侧提交；本命令不写文件。
   */
  writingSectionGenerate(input: WritingSectionGenerateInput): Promise<WritingSectionPrompt> {
    return invoke<WritingSectionPrompt>("writing_section_generate", { request: input }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },


  /** 读取当前正文中的指定章节；未确认时 content 为 null。 */
  writingSectionGet(writingId: string, sectionNo: number): Promise<WritingSectionState> {
    return invoke<WritingSectionState>("writing_section_get", { writingId, sectionNo }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /**
   * 草稿层读取（OD-WT-802）：正文画布打开时先取草稿，再回退到已确认正文。
   * 宿主尚未提供该命令时如实抛错，界面据此降级到只读纸面。
   */
  writingDraftGet(writingId: string): Promise<WritingDraftState> {
    return invoke<WritingDraftState>("writing_draft_get", {
      writingId,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 草稿自动保存：base_version 由宿主比对，冲突时返回 has_conflict，界面不覆盖远端。 */
  writingDraftSave(input: WritingDraftSaveInput): Promise<WritingDraftSaveResult> {
    return invoke<WritingDraftSaveResult>("writing_draft_save", {
      request: input,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 提交草稿为正式版本（Cmd+S）；版本快照由宿主写入。 */
  writingDraftCommit(input: WritingDraftCommitInput): Promise<WritingDraftCommitResult> {
    return invoke<WritingDraftCommitResult>("writing_draft_commit", {
      request: input,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 三入口之一「直接开始写」：无简报也能建任务，首句进入草稿层。 */
  writingQuickStart(input: WritingQuickStartInput = {}): Promise<WritingTask> {
    return invoke<WritingTask>("writing_quick_start", {
      request: input,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 构建章节修订提示词；应用修订仍走 writingSectionConfirm。 */
  writingSectionRevise(input: WritingSectionReviseInput): Promise<WritingSectionRevisePrompt> {
    return invoke<WritingSectionRevisePrompt>("writing_section_revise", { request: input }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /**
   * 助手提示词（OD-WT-811）：宿主按 4.3 预算裁剪当前文稿上下文并注入风格。
   * 宿主未提供该命令时界面显示「助手需要新宿主」降级。
   */
  writingAssistantPrompt(input: {
    writing_id: string;
    section_no?: number | null;
    selection?: string | null;
    user_text: string;
  }): Promise<WritingAssistantPrompt> {
    return invoke<WritingAssistantPrompt>("writing_assistant_prompt", { request: input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 校验助手模型输出（reply/action JSON），动作白名单由宿主强制。 */
  writingAssistantParse(resultText: string): Promise<WritingAssistantParsed> {
    return invoke<WritingAssistantParsed>("writing_assistant_parse", { resultText }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取 assistant.jsonl 对话记录；前端只读展示，不本地持久化。 */
  writingAssistantMessages(
    writingId: string,
    message?: WritingAssistantMessageDraft,
  ): Promise<WritingAssistantHistory> {
    return invoke<WritingAssistantHistory>("writing_assistant_messages", {
      request: { writing_id: writingId, message: message ?? null },
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 专题研究提示词；stage 由宿主校验。 */
  writingResearchPrompt(input: {
    writing_id: string;
    topic: string;
    stage: string;
  }): Promise<WritingResearchPrompt> {
    return invoke<WritingResearchPrompt>("writing_research_prompt", { request: input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 研究简报落地（用户明确保存时调用）。 */
  writingResearchApply(
    resultText: string,
    stage = "synthesize",
  ): Promise<WritingResearchApplied> {
    return invoke<WritingResearchApplied>("writing_research_apply", {
      request: { stage, result_text: resultText },
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },








  /**
   * 个人写作风格卡（OD-WT-708/709）：列表、保存候选、确认、停用、删除。
   * 候选卡不会注入提示词；只有 styleCardConfirm 之后才生效。
   */
  styleCardList(): Promise<WritingStyleCardList> {
    return invoke<WritingStyleCardList>("style_card_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  styleCardSave(input: WritingStyleCardDraft): Promise<WritingStyleCard> {
    return invoke<WritingStyleCard>("style_card_save", { request: input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  styleCardConfirm(documentType: string): Promise<WritingStyleCard> {
    return invoke<WritingStyleCard>("style_card_confirm", { documentType }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  styleCardDisable(documentType: string): Promise<WritingStyleCard> {
    return invoke<WritingStyleCard>("style_card_disable", { documentType }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  styleCardDelete(documentType: string): Promise<WritingStyleCardDeleted> {
    return invoke<WritingStyleCardDeleted>("style_card_delete", { documentType }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 版本列表：manifest 每版说明 note + 相对上一同类型版本的段落差异摘要。 */
  writingVersionList(writingId: string): Promise<WritingVersionList> {
    return invoke<WritingVersionList>("writing_version_list", { writingId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 两份历史版本的段落级对比；不同文稿类型（大纲/正文）会被拒绝。 */
  writingVersionDiff(input: WritingVersionDiffInput): Promise<WritingVersionDiff> {
    return invoke<WritingVersionDiff>("writing_version_diff", { request: input }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /** 恢复历史版本（须显式确认）：新增快照，历史保留，状态不变并追加「恢复 vX」。 */
  writingVersionRestore(
    input: WritingVersionRestoreInput,
  ): Promise<WritingVersionRestored> {
    return invoke<WritingVersionRestored>("writing_version_restore", {
      request: input,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 用户触发的写作状态迁移（OD-WT-613）：合法迁移表由 601 宿主校验；
   * 待审核→已定稿先写 label=final 的正文快照。AI 无调用通道。
   */
  writingStatusTransition(
    input: WritingStatusTransitionInput,
  ): Promise<WritingTask> {
    return invoke<WritingTask>("writing_status_transition", { request: input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /**
   * 文稿导出（OD-WT-613）：MD 三态 / 公文 DOCX / 阅读 PDF / 公众号 HTML。
   * 导出前宿主做敏感词扫描，产物只写本地目标目录并追加 manifest 回执。
   */
  writingExport(input: WritingExportInput): Promise<WritingExportOutcome> {
    return invoke<WritingExportOutcome>("writing_export", { request: input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  writingExportTemplatesList(): Promise<WritingExportTemplateCatalog> {
    return invoke<WritingExportTemplateCatalog>("writing_export_templates_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  writingExportTemplatesOpen(): Promise<{ ok: boolean; opened: string }> {
    return invoke<{ ok: boolean; opened: string }>("writing_export_templates_open").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 文稿归档（OD-WT-614）：preview 只读清单；执行时宿主校验已定稿、敏感扫描、
   * 写知识库「报告/」、追加 manifest archive 回执并推进到已归档。AI 无调用通道。
   */
  writingArchive(input: WritingArchiveInput): Promise<WritingArchiveOutcome> {
    return invoke<WritingArchiveOutcome>("writing_archive", { request: input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 删除写作任务：移到 work/.trash/写作/（原文件字节保留，可手动找回）。
   * 只删用户显式确认的条目；列表随后重读即不再出现。
   */
  writingDelete(writingId: string): Promise<{ ok: boolean; writing_id: string; trashed_to: string }> {
    return invoke<{ ok: boolean; writing_id: string; trashed_to: string }>("writing_delete", {
      writingId,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 知识回流（OD-WT-614）：只提交用户勾选内容，进既有 raw 收件待审队列；
   * 不自动生成知识条目，也不自动定稿。
   */
  writingKnowledgeFeedback(
    input: WritingKnowledgeFeedbackInput,
  ): Promise<WritingKnowledgeFeedbackOutcome> {
    return invoke<WritingKnowledgeFeedbackOutcome>("writing_knowledge_feedback", {
      request: input,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 已保存的离线成果（只读元数据，按时间倒序）。 */
  offlineArtifacts(includeSubdirs = false): Promise<{ items: OfflineArtifactEntry[] }> {
    return invoke<{ items: OfflineArtifactEntry[] }>(
      "task_list_offline_artifacts",
      { includeSubdirs },
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 重新打开一条已保存成果；只读，不改写原文件。 */
  readOfflineArtifact(fileName: string): Promise<OfflineArtifactContent> {
    return invoke<OfflineArtifactContent>("task_read_offline_artifact", {
      fileName,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },


  /** 可引用来源根（成果目录 + 知识库）；由宿主解析，前端不指定根（OD-ARCH-077）。 */
  referenceRoots(): Promise<{ roots: ReferenceRoot[] }> {
    return invoke<{ roots: ReferenceRoot[] }>("task_reference_roots").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 列出可引用文件（有界遍历，只列宿主白名单内的文本类型）。 */
  listReferences(
    query?: string,
    limit?: number,
  ): Promise<{ items: ReferenceCandidate[]; limit: number; roots: string[] }> {
    return invoke<{ items: ReferenceCandidate[]; limit: number; roots: string[] }>(
      "task_list_references",
      { query: query ?? null, limit: limit ?? null },
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 读取一个允许根内的附件正文；越界路径由宿主拒绝，不在此处放宽。 */
  readReference(path: string): Promise<MaterialRead> {
    return invoke<MaterialRead>("task_read_reference", { path }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 读取用户在系统文件框里显式挑出的附件（OD-ARCH-078 S1）。
   * 来源不限数据根（桌面等也可以）；禁区、仓库内、大小与「是否真文本」仍由宿主判定。
   */
  readAttachment(path: string): Promise<MaterialRead> {
    return invoke<MaterialRead>("task_read_attachment", { path }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 双端同步状态：只含配置摘要与上次同步结果，永不返回密钥。 */
  syncStatus(): Promise<SyncStatusView> {
    return invoke<SyncStatusView>("sync_status").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 保存双端同步设置（Service Token 只写本机应用配置，不回显）。 */
  syncConfigSave(input: SyncConfigInput): Promise<SyncStatusView> {
    return invoke<SyncStatusView>("sync_config_save", { input }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 立即执行一次同步；dryRun 只计算变更计划，不写本地或远端。 */
  syncRunNow(dryRun = false): Promise<SyncRunResult> {
    return invoke<SyncRunResult>("sync_run_now", { dryRun }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 首次对齐预检：只对比 Mac 与本机文件，不写盘。 */
  syncFirstAlignPreview(): Promise<FirstAlignPreview> {
    return invoke<FirstAlignPreview>("sync_first_align_preview").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 首次对齐：mode = "mac"（以 Mac 为准，先备份）或 "merge"（合并两端）。 */
  syncFirstAlignApply(mode: "mac" | "merge"): Promise<SyncRunResult> {
    return invoke<SyncRunResult>("sync_first_align_apply", { mode }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 更改某个同步域的本机目录（路径必须在系统选择框中选中并已授权）。 */
  syncSetLocalRoot(domain: string, path: string): Promise<SyncStatusView> {
    return invoke<SyncStatusView>("sync_set_local_root", { domain, path }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 软件信息：当前版本、平台与 GitHub 地址。 */
  appSoftwareInfo(): Promise<AppSoftwareInfo> {
    return invoke<AppSoftwareInfo>("app_software_info").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 检查 GitHub 最新发布版本。 */
  appCheckUpdate(): Promise<AppUpdateInfo> {
    return invoke<AppUpdateInfo>("app_check_update").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },
};
