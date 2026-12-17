import { useEffect, useMemo, useRef, useState } from "react";

import { getCurrentWindow } from "@tauri-apps/api/window";

import { host, shell } from "../api";
import {
  DEFAULT_EFFORT_KEY,
  effortEvidenceFromLoaded,
} from "../modelEffortEvidence";
import type { SceneThread } from "../sceneThreads";
import type {
  EngineModelCatalog,
  WritingModelPreference,
  WritingOutlineConfirmed,
  WritingSectionState,
  WritingTask,
  WritingTaskStatus,
  WritingVersionSummary,
  WritingReviewApplied,
} from "../types";
import { ModelPicker, type ModelRouteGroup } from "./ModelPicker";
import { WritingArchivePanel } from "./WritingArchivePanel";
import { Icon } from "../components/Icon";
import { ConfirmDialog } from "./ConfirmDialog";
import { WritingCollectPanel } from "./WritingCollectPanel";
import { WritingExportPanel } from "./WritingExportPanel";
import { WritingFactCheckPanel } from "./WritingFactCheckPanel";
import { WritingMaterialBasket } from "./WritingMaterialBasket";
import { WritingOutlineEditor } from "./WritingOutlineEditor";
import { WritingReviewPanel } from "./WritingReviewPanel";
import { WritingReviewWorkspace } from "./WritingReviewWorkspace";
import { WritingSectionEditor } from "./WritingSectionEditor";
import { WritingVersionPanel } from "./WritingVersionPanel";
import { WritingThinkPanel } from "./WritingWorkbench";
import { runWritingPrompt, WritingAssistantRail } from "./WritingAssistantRail";
import type { SelectionAnchor } from "./selectionAnchor";
import {
  WritingSubmitSettingsContext,
  type WritingSubmitSettings,
} from "./writingModelContext";
import {
  CanvasStatusBar,
  OutlineRail,
  WritingCanvas,
  saveLabel,
  writingCanvasWords,
  type CanvasSelectionRange,
  type WritingSaveState,
} from "./WritingCanvas";
import {
  defaultWritingMode,
  firstSentence,
  readingMinutes,
  relativeTime,
  type WritingMode,
} from "../writingStudioModel";

import {
  PENDING_SOURCE_KEY,
  type WritingModelScope,
  WRITING_MODEL_SCOPE_LABELS,
  WRITING_MODEL_SCOPE_NOTES,
  type LibraryTab,
  type DrawerState,
  type Notice,
  type WritingDeskProps,
  errText,
  selectionInstruction,
  verificationInstruction,
  type SelectionEdit,
  cleanSuggestion,
  parseVerification,
  SelectionVerifyCard,
  SelectionPreviewCard,
  shortTime,
  countWords,
  paragraphsOf,
  isMissingOutline,
  FLOW_STEPS,
  FLOW_STATUSES,
  stepOf,
  stageOf,
  MORE_MENU_GROUPS,
  WritingBriefPanel,
  WritingStylePanel,
  cnNumber,
  readActiveId,
  writeActiveId,
  Drawer,
  threadSourceText,
  WritingSourcePanel,
  LibraryDrawer,
} from "./WritingDeskPanels";

/**
 * 写作台（OD-WD-001）：文档居中，左边大纲，右边当前章节上下文。
 * 大纲/本章/核验/审阅/版本/归档继续复用既有编辑器，放进独立抽屉，
 * 主画布只保留已确认正文和下一步动作。
 */
export function WritingDesk({
  artifacts,
  artifactsLoaded,
  artifactsError,
  threads,
  nowSeconds,
  includeSubdirs,
  onToggleSubdirs,
  stalePaths,
  emptyHint,
  onOpenArtifact,
  onOpenThread,
  onNewThread,
  onNavigateHome,
}: WritingDeskProps) {
  const [tasks, setTasks] = useState<WritingTask[]>([]);
  const [entryOpen, setEntryOpen] = useState(true);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [writingId, setWritingId] = useState<string | null>(() => readActiveId());
  const [task, setTask] = useState<WritingTask | null>(null);
  const [outline, setOutline] = useState<WritingOutlineConfirmed | null>(null);
  const [outlineWritingId, setOutlineWritingId] = useState<string | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const [sectionStates, setSectionStates] = useState<Record<number, WritingSectionState>>({});
  const [sectionsLoading, setSectionsLoading] = useState(false);
  const [activeSectionNo, setActiveSectionNo] = useState<number | null>(null);
  const [versions, setVersions] = useState<WritingVersionSummary[]>([]);
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [prefillRequirement, setPrefillRequirement] = useState("");
  const [contextTab, setContextTab] = useState<"materials" | "factcheck" | "versions">("materials");
  const [reloadTick, setReloadTick] = useState(0);
  const [draftSections, setDraftSections] = useState<Record<number, string>>({});
  const [draftState, setDraftState] = useState<"loading" | "ready" | "missing">("loading");
  const [draftConflict, setDraftConflict] = useState(false);
  const [saveState, setSaveState] = useState<WritingSaveState>({ kind: "idle" });
  const [focusMode, setFocusMode] = useState(false);
  const [viewMode, setViewMode] = useState<"write" | "review">("write");
  const [writingMode, setWritingMode] = useState<WritingMode>("light");
  const [reviewBusy, setReviewBusy] = useState(false);
  const [locateTarget, setLocateTarget] = useState<{
    sectionNo: number;
    paragraphNo: number;
    tick: number;
  } | null>(null);
  // 共创默认态（OD-WT-900 W2）：右栏 AI 助手默认展开，左栏目录保持收起；
  // 用户点「专注」或手动收起时才隐藏右栏。
  const [outlineCollapsed, setOutlineCollapsed] = useState(true);
  const [assistantCollapsed, setAssistantCollapsed] = useState(false);
  const [assistantFocusTick, setAssistantFocusTick] = useState(0);
  const [assistantResearchTick, setAssistantResearchTick] = useState(0);
  const [canvasSelection, setCanvasSelection] = useState<string | null>(null);
  const [canvasSelectionRange, setCanvasSelectionRange] = useState<CanvasSelectionRange | null>(null);
  // 划词「问搭档」后，输入框聚焦会让画布失焦并清空实时选区；引用上下文单独保留。
  const [assistantSelection, setAssistantSelection] = useState<string | null>(null);
  const [assistantSelectionRange, setAssistantSelectionRange] =
    useState<CanvasSelectionRange | null>(null);
  const [selectionEdit, setSelectionEdit] = useState<SelectionEdit | null>(null);
  const [selectionSeconds, setSelectionSeconds] = useState<number | null>(null);
  const [selectionStopping, setSelectionStopping] = useState(false);
  const [stageMenuOpen, setStageMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [quickSeed, setQuickSeed] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [finishExportOpen, setFinishExportOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<WritingTask | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [exportTick, setExportTick] = useState(0);
  const [seedPrompt, setSeedPrompt] = useState<{ text: string; nonce: number } | null>(null);
  const [shelfPreviews, setShelfPreviews] = useState<
    Record<string, { excerpt: string; words: number }>
  >({});
  const shelfPreviewCacheRef = useRef<Map<string, { excerpt: string; words: number }>>(new Map());
  const [modelScope, setModelScope] = useState<WritingModelScope>("task");
  const [modelRoutes, setModelRoutes] = useState<ModelRouteGroup[]>([]);
  const [modelCatalog, setModelCatalog] = useState<EngineModelCatalog | null>(null);
  const [engineProfile, setEngineProfile] = useState("");
  const [currentFacts, setCurrentFacts] = useState<{ provider: string; model: string } | null>(
    null,
  );
  const [onceModel, setOnceModel] = useState<WritingModelPreference | null>(null);
  const [modelPreferenceBusy, setModelPreferenceBusy] = useState(false);
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [writingEngineSession, setWritingEngineSession] = useState<string | null>(null);

  const draftRef = useRef<Record<number, string>>({});
  const writingIdRef = useRef<string | null>(null);
  const draftBaseRef = useRef(0);
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const backendRef = useRef<"loading" | "ready" | "missing">("loading");
  const focusRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const commitRef = useRef<() => Promise<void>>(async () => {});
  const toggleFocusRef = useRef<() => Promise<void>>(async () => {});
  const selectionTaskRef = useRef<string | null>(null);
  const selectionStopRef = useRef(false);
  const selectionTimerRef = useRef<number | null>(null);
  /** 每个稿件固定续接同一引擎会话（OD-WT-812）；刷新页面后从空会话重新开始。 */
  const writingSessionRef = useRef<Record<string, string>>({});
  const modeTaskRef = useRef<string | null>(null);
  const modeUserRef = useRef<string | null>(null);

  // 首页写作场景把一段对话交给「带入写作」后，只经本机缓存交接一次来源文本；
  // 后续仍走既有的需求解析与任务创建，不另造会话或任务入口。
  useEffect(() => {
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(PENDING_SOURCE_KEY);
      if (raw) window.localStorage.removeItem(PENDING_SOURCE_KEY);
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as { text?: unknown; action?: unknown };
      if (parsed.action === "sources") {
        setDrawer({ kind: "sources" });
        return;
      }
      if (parsed.action === "research") {
        void openResearch();
        return;
      }
      if (typeof parsed.text !== "string" || !parsed.text.trim()) return;
      setPrefillRequirement(parsed.text);
      setDrawer({ kind: "library", tab: "tasks" });
      setNotice({ kind: "ok", text: "已带入来源内容，正在整理写作需求。" });
    } catch {
      // 缓存内容损坏时静默丢弃，不让写作页打不开。
    }
  }, []);

  useEffect(() => {
    let alive = true;
    setListLoading(true);
    shell
      .writingList({})
      .then((listing) => {
        if (!alive) return;
        setTasks(listing.items);
        setListError(null);
      })
      .catch((error) => {
        if (!alive) return;
        setListError(errText(error));
      })
      .finally(() => {
        if (alive) setListLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [reloadTick]);

  // 写作页模型芯片的数据源（OD-WT-812）：目录优先、Profile 候选回退，
  // 再加一次准入事实读取，用于「当前」作用域的只读展示。
  useEffect(() => {
    let alive = true;
    void Promise.allSettled([
      shell.listEngineModels(),
      shell.listModelRoutes(),
      host.admissionStatus(),
    ]).then(([catalog, routes, admission]) => {
      if (!alive) return;
      if (catalog.status === "fulfilled") {
        setModelCatalog(catalog.value);
      } else {
        setModelCatalog({
          available: false,
          channel: "web-api",
          reason: String(catalog.reason),
        });
      }
      if (routes.status === "fulfilled") {
        setModelRoutes(routes.value.profiles ?? []);
        setEngineProfile(routes.value.engine_profile ?? "");
      } else {
        setModelRoutes([]);
        setEngineProfile("");
      }
      if (admission.status === "fulfilled" && admission.value.facts) {
        setCurrentFacts({
          provider: admission.value.facts.provider,
          model: admission.value.facts.model,
        });
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (entryOpen) return;
    if (tasks.length === 0) {
      if (!listLoading) {
        setTask(null);
        setWritingId(null);
        writeActiveId(null);
      }
      return;
    }
    const remembered = writingId ? tasks.find((item) => item.writing_id === writingId) : null;
    if (remembered) {
      setTask(remembered);
      return;
    }
    const sorted = [...tasks].sort((left, right) => right.updated_at.localeCompare(left.updated_at));
    const candidate =
      sorted.find((item) => item.status !== "已归档" && item.status !== "已取消") ?? sorted[0] ?? null;
    if (!candidate) {
      setTask(null);
      setWritingId(null);
      writeActiveId(null);
      return;
    }
    setWritingId(candidate.writing_id);
    setTask(candidate);
    writeActiveId(candidate.writing_id);
  }, [tasks, writingId, listLoading, entryOpen]);

  const activeWritingId = task?.writing_id ?? null;

  // 双模式默认值：快速起稿默认轻写作；素材包或多章正式稿件默认严肃材料。
  // 同一稿件内只判定一次，之后由用户手动切换，避免刷新时覆盖选择。
  useEffect(() => {
    if (!task) {
      modeTaskRef.current = null;
      modeUserRef.current = null;
      return;
    }
    if (modeUserRef.current === task.writing_id) return;
    const sectionCount =
      outlineWritingId === task.writing_id ? outline?.outline.sections.length ?? 0 : 0;
    const key = task.writing_id + ":" + sectionCount;
    if (modeTaskRef.current === key) return;
    modeTaskRef.current = key;
    setWritingMode(defaultWritingMode(task, sectionCount));
  }, [task, outline, outlineWritingId]);

  // 书房入口的作品书架：只读已打开的稿件正文做首句摘录，不在前端伪造摘要。
  useEffect(() => {
    if (!entryOpen || tasks.length === 0) {
      setShelfPreviews({});
      return;
    }
    let alive = true;
    const recent = [...tasks]
      .sort((left, right) => right.updated_at.localeCompare(left.updated_at))
      .slice(0, 3);
    void (async () => {
      const entries = await Promise.all(
        recent.map(async (item) => {
          const cacheKey = item.writing_id + ":" + item.updated_at;
          const cached = shelfPreviewCacheRef.current.get(cacheKey);
          if (cached) return [item.writing_id, cached] as const;
          let content = "";
          try {
            const result = await shell.writingDraftGet(item.writing_id);
            content = (result.draft?.sections ?? result.sections ?? [])
              .map((section) => section.content)
              .filter(Boolean)
              .join("\n\n");
          } catch {
            // 草稿不存在时继续读已确认正文，书架不显示错误。
          }
          if (!content.trim()) {
            try {
              const confirmed = await shell.writingOutlineGet(item.writing_id);
              const states = await Promise.all(
                confirmed.outline.sections.map((section) =>
                  shell
                    .writingSectionGet(item.writing_id, section.no)
                    .catch(() => null),
                ),
              );
              content = states
                .map((state) => state?.content ?? "")
                .filter(Boolean)
                .join("\n\n");
            } catch {
              // 还没有大纲的稿件按空态轻提示处理。
            }
          }
          const preview = {
            excerpt: firstSentence(content),
            words: content.replace(/\s/g, "").length,
          };
          shelfPreviewCacheRef.current.set(cacheKey, preview);
          return [item.writing_id, preview] as const;
        }),
      );
      if (!alive) return;
      setShelfPreviews(Object.fromEntries(entries));
    })();
    return () => {
      alive = false;
    };
  }, [tasks, entryOpen]);

  useEffect(() => {
    if (!activeWritingId) {
      setWritingEngineSession(null);
      return;
    }
    setWritingEngineSession(writingSessionRef.current[activeWritingId] ?? null);
  }, [activeWritingId]);

  const defaultRoute = useMemo(
    () => modelRoutes.find((group) => group.profile === engineProfile)?.default ?? null,
    [modelRoutes, engineProfile],
  );
  const taskModelPreference = task?.model_preference ?? null;
  const effectiveModelPreference = onceModel ?? taskModelPreference;
  const submitProvider = effectiveModelPreference?.provider ?? null;
  const submitModel = effectiveModelPreference?.model ?? null;
  const submitEffort = effectiveModelPreference?.effort ?? null;
  const submitEffortEvidence = useMemo(
    () =>
      effortEvidenceFromLoaded({
        catalog: modelCatalog,
        routes: modelRoutes,
        sourceProfile: engineProfile,
        provider: submitProvider,
        model: submitModel,
      }),
    [modelCatalog, modelRoutes, engineProfile, submitProvider, submitModel],
  );
  const scopeFallbackProvider = taskModelPreference?.provider ?? currentFacts?.provider ?? null;
  const scopeFallbackModel = taskModelPreference?.model ?? currentFacts?.model ?? null;
  const scopeProvider =
    modelScope === "default"
      ? defaultRoute?.provider ?? null
      : modelScope === "current"
        ? currentFacts?.provider ?? null
        : modelScope === "once"
          ? onceModel?.provider ?? scopeFallbackProvider
          : taskModelPreference?.provider ?? currentFacts?.provider ?? null;
  const scopeModel =
    modelScope === "default"
      ? defaultRoute?.model ?? null
      : modelScope === "current"
        ? currentFacts?.model ?? null
        : modelScope === "once"
          ? onceModel?.model ?? scopeFallbackModel
          : taskModelPreference?.model ?? currentFacts?.model ?? null;
  const scopeEffort =
    modelScope === "task"
      ? taskModelPreference?.effort ?? DEFAULT_EFFORT_KEY
      : modelScope === "once"
        ? onceModel?.effort ?? DEFAULT_EFFORT_KEY
        : DEFAULT_EFFORT_KEY;
  const submitSettings = useMemo<WritingSubmitSettings>(
    () => ({
      provider: submitModel ? submitProvider : null,
      model: submitModel,
      reasoningEffort: submitModel ? submitEffort : null,
      effortEvidence: submitEffortEvidence,
      engineSessionId: writingEngineSession,
      onEngineSession: (sessionId: string) => {
        const id = writingIdRef.current;
        if (!id) return;
        writingSessionRef.current[id] = sessionId;
        setWritingEngineSession(sessionId);
      },
      onSubmitStarted: () => {
        // 「仅本次」只随下一次调用传递，提交开始即用掉。
        setOnceModel((previous) => (previous ? null : previous));
      },
    }),
    [
      submitProvider,
      submitModel,
      submitEffort,
      submitEffortEvidence,
      writingEngineSession,
    ],
  );

  useEffect(() => {
    if (!activeWritingId) {
      setOutline(null);
      setOutlineWritingId(null);
      setOutlineError(null);
      setSectionStates({});
      setActiveSectionNo(null);
      setOutlineLoading(false);
      setSectionsLoading(false);
      return;
    }
    let alive = true;
    const writingIdForLoad = activeWritingId;
    setOutlineWritingId(writingIdForLoad);
    setOutlineLoading(true);
    setOutlineError(null);
    setOutline(null);
    setSectionStates({});
    setSectionsLoading(false);
    setActiveSectionNo(null);
    void (async () => {
      try {
        const confirmed = await shell.writingOutlineGet(writingIdForLoad);
        if (!alive) return;
        setOutline(confirmed);
        setOutlineLoading(false);
        setSectionsLoading(true);
        const results = await Promise.allSettled(
          confirmed.outline.sections.map((section) =>
            shell.writingSectionGet(writingIdForLoad, section.no),
          ),
        );
        if (!alive) return;
        const next: Record<number, WritingSectionState> = {};
        for (const result of results) {
          if (result.status === "fulfilled") next[result.value.section_no] = result.value;
        }
        setSectionStates(next);
        setSectionsLoading(false);
        setActiveSectionNo((previous) => {
          if (previous !== null && confirmed.outline.sections.some((section) => section.no === previous)) {
            return previous;
          }
          const firstOpen = confirmed.outline.sections.find((section) => !next[section.no]?.confirmed);
          return firstOpen?.no ?? confirmed.outline.sections[0]?.no ?? null;
        });
      } catch (error) {
        if (!alive) return;
        const text = errText(error);
        setOutline(null);
        setOutlineError(isMissingOutline(text) ? null : text);
        setOutlineLoading(false);
        setSectionsLoading(false);
        setSectionStates({});
        setActiveSectionNo(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [activeWritingId, reloadTick]);

  useEffect(() => {
    if (!activeWritingId) {
      writingIdRef.current = null;
      draftRef.current = {};
      dirtyRef.current = false;
      setDraftSections({});
      setDraftState("loading");
      backendRef.current = "loading";
      setDraftConflict(false);
      setSaveState({ kind: "idle" });
      return;
    }
    writingIdRef.current = activeWritingId;
    void loadDraft(activeWritingId);
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [activeWritingId]);

  useEffect(() => {
    if (!activeWritingId) {
      setVersions([]);
      return;
    }
    let alive = true;
    shell
      .writingVersionList(activeWritingId)
      .then((result) => {
        if (alive) setVersions(result.versions);
      })
      .catch(() => {
        if (alive) setVersions([]);
      });
    return () => {
      alive = false;
    };
  }, [activeWritingId, reloadTick]);

  useEffect(() => {
    if (activeSectionNo === null) return;
    const target = document.getElementById("wd-section-" + String(activeSectionNo));
    target?.scrollIntoView({ block: "nearest" });
  }, [activeSectionNo]);

  useEffect(() => {
    setCanvasSelection(null);
    setCanvasSelectionRange(null);
    setAssistantSelection(null);
    setAssistantSelectionRange(null);
    setSelectionEdit(null);
    return () => {
      const taskId = selectionTaskRef.current;
      if (!taskId) return;
      selectionStopRef.current = true;
      void host.cancelTask(taskId, 5).catch(() => {
        // 切换章节或离开稿件时尽力取消在途修订；失败不阻塞切换。
      });
    };
  }, [activeSectionNo, activeWritingId]);

  useEffect(() => {
    if (task) setTitleDraft(task.title);
  }, [task?.writing_id, task?.title]);

  useEffect(() => {
    focusRef.current = focusMode;
  }, [focusMode]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      if (meta && !event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void commitRef.current();
        return;
      }
      if (meta && event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        void toggleFocusRef.current();
        return;
      }
      if (meta && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setAssistantCollapsed(false);
        setAssistantFocusTick((value) => value + 1);
        return;
      }
      if (event.key === "Escape" && focusRef.current) {
        event.preventDefault();
        void toggleFocusRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    return () => {
      if (focusRef.current) void applyFullscreen(false);
      if (selectionTimerRef.current !== null) window.clearInterval(selectionTimerRef.current);
    };
  }, []);

  const activeSection = useMemo(
    () => outline?.outline.sections.find((section) => section.no === activeSectionNo) ?? null,
    [outline, activeSectionNo],
  );
  const activeState = activeSectionNo !== null ? sectionStates[activeSectionNo] ?? null : null;
  const draftDiffers = Boolean(
    outline &&
      outline.outline.sections.some(
        (section) =>
          Object.prototype.hasOwnProperty.call(draftSections, section.no) &&
          (draftSections[section.no] ?? "") !== (sectionStates[section.no]?.content ?? ""),
      ),
  );
  const activeWords = countWords(activeState?.content);
  const wordCount = writingCanvasWords(outline, sectionStates, draftSections);
  const confirmedCount = outline
    ? outline.outline.sections.filter((section) => sectionStates[section.no]?.confirmed).length
    : 0;
  const progress = outline && outline.outline.sections.length > 0
    ? Math.round((confirmedCount / outline.outline.sections.length) * 100)
    : 0;
  const currentVersion = versions.find((entry) => entry.current) ?? versions[0] ?? null;
  const readOnly =
    task?.status === "已定稿" || task?.status === "已归档" || task?.status === "已取消";
  const stepNo = stepOf(task?.status);
  const stepInfo = FLOW_STEPS[stepNo - 1];
  const stage = stageOf(task?.status);
  const earlyStage =
    task?.status === "需求待整理" ||
    task?.status === "素材收集中" ||
    task?.status === "大纲待确认";
  const activeSectionLabel = activeSection
    ? "第 " + activeSection.no + " 章 · " + activeSection.heading
    : "未选章节";
  /** 需求首行的来源标记（前端降级关联，不新增任务字段）。 */
  const sourceThreadTitle = task?.requirements.match(/^来源：对话《(.+?)》/m)?.[1] ?? null;

  /** 点步骤回到对应页面；退回时按状态表迁移，向前仍走「下一步」主按钮。 */
  async function goToStep(target: number) {
    if (!task) return;
    // 待审核时第 5 步已经在核验之后，第 6 步「定稿」要可以直接打开，不受步骤序号挡住。
    const reviewLane = task.status === "待审核";
    if (target > stepNo && !(reviewLane && target === 6)) return;
    if (readOnly && target !== 1 && target !== 6) return;
    if (target === 1) {
      setDrawer({ kind: "brief" });
      return;
    }
    if (target === 6) {
      if (task.status === "已定稿" || task.status === "已归档") {
        setDrawer({ kind: "archive" });
      } else if (reviewLane) {
        setDrawer({ kind: "review" });
      } else {
        setDrawer({ kind: "archive" });
      }
      return;
    }
    const to = FLOW_STATUSES[target - 1];
    // 待审核点第 5 步只打开核验记录；FLOW_STATUSES[4] 是待核验，不能把状态退回去。
    const sameLane = task.status === to || (to === "待核验" && reviewLane);
    if (!sameLane) {
      try {
        await shell.writingStatusTransition({
          writing_id: task.writing_id,
          to,
          reason: "用户从写作流程返回：" + FLOW_STEPS[target - 1].label,
        });
        bump();
      } catch (error) {
        setNotice({ kind: "err", text: errText(error) });
        return;
      }
    }
    if (target === 2) setDrawer({ kind: "collect" });
    else if (target === 3) setDrawer({ kind: "outline" });
    else if (target === 4) setDrawer({ kind: "section", sectionNo: activeSectionNo ?? 1 });
    else if (target === 5) setDrawer({ kind: "factcheck" });
  }

  function openLibrary(tab: LibraryTab) {
    setPrefillRequirement("");
    setDrawer({ kind: "library", tab });
  }

  async function deleteWriting(target: WritingTask) {
    setDeleteBusy(true);
    try {
      await shell.writingDelete(target.writing_id);
      setTasks((previous) => previous.filter((item) => item.writing_id !== target.writing_id));
      setTask((current) => (current?.writing_id === target.writing_id ? null : current));
      setDeleteTarget(null);
      setNotice({ kind: "ok", text: "已移入写作回收目录（work/.trash/写作/），可手动找回。" });
    } catch (error) {
      setNotice({ kind: "err", text: "删除失败：" + errText(error) });
    } finally {
      setDeleteBusy(false);
    }
  }

  async function selectTask(writingIdToOpen: string) {
    await flushDraft();
    setEntryOpen(false);
    const local = tasks.find((item) => item.writing_id === writingIdToOpen) ?? null;
    setWritingId(writingIdToOpen);
    writeActiveId(writingIdToOpen);
    setPrefillRequirement("");
    setDrawer(null);
    setViewMode("write");
    setLocateTarget(null);
    setSeedPrompt(null);
    setAssistantSelection(null);
    setAssistantSelectionRange(null);
    setFinishExportOpen(false);
    setAssistantCollapsed(false);
    // 「仅本次」不跨稿件：切稿即清空，避免把上一份的选择带进新任务。
    setOnceModel(null);
    // 创建、确认、生成都可能刚改过状态，打开前先刷新一次列表，避免拿到旧状态。
    try {
      const listing = await shell.writingList({});
      setTasks(listing.items);
      const next = listing.items.find((item) => item.writing_id === writingIdToOpen) ?? null;
      setTask(next);
      setNotice(next ? null : { kind: "err", text: "稿件列表里没有找到这份任务。" });
    } catch (error) {
      setTask(local);
      setNotice({ kind: "err", text: "刷新任务状态失败：" + errText(error) });
    }
  }

  function bump() {
    setReloadTick((value) => value + 1);
  }

  async function loadDraft(writingIdToLoad: string) {
    if (writingIdRef.current !== writingIdToLoad) return;
    setDraftState("loading");
    backendRef.current = "loading";
    try {
      const result = await shell.writingDraftGet(writingIdToLoad);
      // 切稿后旧请求晚到：丢弃，避免 A 的正文覆盖 B 的画布。
      if (writingIdRef.current !== writingIdToLoad) return;
      const next: Record<number, string> = {};
      for (const section of result.draft?.sections ?? result.sections ?? []) {
        next[section.section_no] = section.content;
      }
      draftRef.current = next;
      draftBaseRef.current = Number.isFinite(result.base_version) ? result.base_version : 0;
      dirtyRef.current = false;
      setDraftSections(next);
      setDraftState("ready");
      backendRef.current = "ready";
      setDraftConflict(Boolean(result.has_conflict));
      const savedAt = result.updated_at ? Date.parse(result.updated_at) : Number.NaN;
      setSaveState(
        result.has_conflict
          ? { kind: "error", message: "草稿版本与远端不一致，请重新载入或复制草稿内容。" }
          : Number.isFinite(savedAt)
            ? { kind: "saved", at: savedAt }
            : { kind: "idle" },
      );
    } catch {
      if (writingIdRef.current !== writingIdToLoad) return;
      draftRef.current = {};
      dirtyRef.current = false;
      setDraftSections({});
      setDraftState("missing");
      backendRef.current = "missing";
      setDraftConflict(false);
      setSaveState({ kind: "idle" });
      // 宿主尚未提供草稿命令时，画布降级为只读纸面；失败细节留在降级提示里。
    }
  }

  async function persistDraft(): Promise<boolean> {
    const writingIdForSave = writingIdRef.current;
    if (!writingIdForSave || backendRef.current !== "ready") return false;
    if (writingIdRef.current !== writingIdForSave) return false;
    if (!dirtyRef.current) return true;
    dirtyRef.current = false;
    const snapshot = draftRef.current;
    const sections = outline
      ? outline.outline.sections.map((section) => ({
          section_no: section.no,
          content: Object.prototype.hasOwnProperty.call(snapshot, section.no)
            ? snapshot[section.no]
            : sectionStates[section.no]?.content ?? "",
        }))
      : Object.keys(snapshot).map((key) => ({
          section_no: Number(key),
          content: snapshot[Number(key)],
        }));
    setSaveState({ kind: "saving" });
    try {
      const result = await shell.writingDraftSave({
        writing_id: writingIdForSave,
        base_version: draftBaseRef.current,
        sections,
      });
      if (writingIdRef.current !== writingIdForSave) return false;
      if (result.has_conflict) {
        dirtyRef.current = true;
        setDraftConflict(true);
        setSaveState({ kind: "error", message: "草稿版本冲突，未覆盖远端内容。" });
        return false;
      }
      if (typeof result.base_version === "number") draftBaseRef.current = result.base_version;
      setDraftConflict(false);
      setSaveState({ kind: "saved", at: Date.now() });
      return true;
    } catch (error) {
      if (writingIdRef.current !== writingIdForSave) return false;
      dirtyRef.current = true;
      const message = errText(error);
      if (message.includes("草稿冲突") || message.includes("不一致")) {
        setDraftConflict(true);
      }
      setSaveState({ kind: "error", message });
      return false;
    }
  }

  async function flushDraft(): Promise<boolean> {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    return persistDraft();
  }

  function handleDraftChange(sectionNo: number, value: string) {
    const next = { ...draftRef.current, [sectionNo]: value };
    draftRef.current = next;
    setDraftSections(next);
    dirtyRef.current = true;
    setSaveState({ kind: "dirty" });
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void persistDraft();
    }, 2000);
  }

  function sectionText(sectionNo: number): string {
    if (Object.prototype.hasOwnProperty.call(draftRef.current, sectionNo)) {
      return draftRef.current[sectionNo];
    }
    return sectionStates[sectionNo]?.content ?? "";
  }

  /** 选中替换或局部修订应用：先核对原文仍能匹配，再写回草稿并立即保存。 */
  function replaceInDraft(
    sectionNo: number,
    original: string,
    replacement: string,
    start?: number,
    end?: number,
  ): boolean {
    const content = sectionText(sectionNo);
    let next: string | null = null;
    if (
      start !== undefined &&
      end !== undefined &&
      content.slice(start, end) === original
    ) {
      next = content.slice(0, start) + replacement + content.slice(end);
    } else {
      const index = content.indexOf(original);
      if (index >= 0) {
        next = content.slice(0, index) + replacement + content.slice(index + original.length);
      }
    }
    if (next === null) {
      setNotice({ kind: "err", text: "选区已变化，未应用。请重新选中后再试。" });
      return false;
    }
    setActiveSectionNo(sectionNo);
    handleDraftChange(sectionNo, next);
    void flushDraft();
    return true;
  }

  function applyAssistantSection(sectionNo: number, content: string) {
    setActiveSectionNo(sectionNo);
    handleDraftChange(sectionNo, content);
    void flushDraft();
  }

  async function runSelectionEdit(
    sectionNo: number,
    start: number,
    end: number,
    original: string,
    action: string,
    anchor: SelectionAnchor,
    variant: number,
  ) {
    if (!activeWritingId) return;
    const verifyMode = action === "查证";
    selectionStopRef.current = false;
    selectionTaskRef.current = null;
    setSelectionStopping(false);
    setSelectionSeconds(0);
    setSelectionEdit((previous) =>
      previous && previous.original === original
        ? {
            ...previous,
            sectionNo,
            start,
            end,
            anchor,
            action,
            suggestion: "",
            verify: null,
            error: null,
            variant,
          }
        : {
            sectionNo,
            start,
            end,
            original,
            suggestion: "",
            verify: null,
            action,
            anchor,
            variant,
            error: null,
          },
    );
    if (selectionTimerRef.current !== null) window.clearInterval(selectionTimerRef.current);
    selectionTimerRef.current = window.setInterval(() => {
      setSelectionSeconds((value) => (value === null ? null : value + 1));
    }, 1000);
    try {
      const prepared = await shell.writingAssistantPrompt({
        writing_id: activeWritingId,
        section_no: sectionNo,
        selection: original,
        user_text: verifyMode
          ? verificationInstruction(original, variant)
          : selectionInstruction(action, original) +
            (variant > 0 ? " 换一种写法，避免与上一版重复。" : ""),
      });
      const raw = await runWritingPrompt(prepared.prompt, {
        settings: submitSettings,
        onTask: (taskId) => {
          selectionTaskRef.current = taskId;
        },
        shouldStop: () => selectionStopRef.current,
      });
      if (selectionStopRef.current) throw new Error("已停止生成。");
      if (verifyMode) {
        const verify = parseVerification(raw);
        if (!verify || !verify.explanation.trim()) {
          throw new Error("模型没有返回可用查证结果。");
        }
        setSelectionEdit((previous) =>
          previous ? { ...previous, suggestion: "", verify, error: null } : previous,
        );
        return;
      }
      const suggestion = cleanSuggestion(raw);
      if (!suggestion) throw new Error("模型没有返回可用建议。");
      setSelectionEdit((previous) =>
        previous ? { ...previous, suggestion, error: null } : previous,
      );
    } catch (error) {
      const message = errText(error);
      setSelectionEdit((previous) =>
        previous
          ? {
              ...previous,
              error:
                selectionStopRef.current || message.includes("已停止")
                  ? verifyMode
                    ? "已停止查证，原文未改动。"
                    : "已停止生成，原文未改动。"
                  : message,
            }
          : previous,
      );
    } finally {
      if (selectionTimerRef.current !== null) {
        window.clearInterval(selectionTimerRef.current);
        selectionTimerRef.current = null;
      }
      selectionTaskRef.current = null;
      selectionStopRef.current = false;
      setSelectionSeconds(null);
      setSelectionStopping(false);
    }
  }

  function stopSelectionEdit() {
    selectionStopRef.current = true;
    setSelectionStopping(true);
    const taskId = selectionTaskRef.current;
    if (taskId) {
      void host.cancelTask(taskId, 10).catch(() => {
        // 取消失败时轮询仍按停止标记退出并在预览卡说明未完成。
      });
    }
  }

  function applySelectionEdit() {
    if (
      !selectionEdit ||
      selectionSeconds !== null ||
      selectionEdit.action === "查证" ||
      !selectionEdit.suggestion
    ) {
      return;
    }
    const applied = replaceInDraft(
      selectionEdit.sectionNo,
      selectionEdit.original,
      selectionEdit.suggestion,
      selectionEdit.start,
      selectionEdit.end,
    );
    if (applied) {
      setNotice({ kind: "ok", text: "已替换选区，草稿正在保存。" });
      setSelectionEdit(null);
      setCanvasSelection(null);
    }
  }

  async function copySelectionVerification() {
    const verification = selectionEdit?.verify;
    if (!verification) return;
    const text = [
      verification.verdict,
      verification.explanation,
      verification.sourceHint ? "来源线索：" + verification.sourceHint : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ kind: "ok", text: "查证解释已复制。" });
    } catch (error) {
      setNotice({ kind: "err", text: "复制失败：" + errText(error) });
    }
  }

  function selectCanvasSection(sectionNo: number) {
    if (sectionNo === activeSectionNo) return;
    void flushDraft();
    setActiveSectionNo(sectionNo);
  }

  async function switchWritingMode(next: "write" | "review") {
    if (next === viewMode) return;
    if (!task) return;
    if (next === "review") {
      const wasFocus = focusRef.current;
      if (wasFocus) await toggleFocusMode();
      if (wasFocus) {
        draftRef.current = {};
        setDraftSections({});
        dirtyRef.current = false;
      } else {
        const saved = await flushDraft();
        if (saved && draftDiffers) {
          try {
            const result = await shell.writingDraftCommit({
              writing_id: task.writing_id,
              note: "进入审校前提交草稿",
            });
            draftRef.current = {};
            setDraftSections({});
            dirtyRef.current = false;
            if (typeof result.version === "number") draftBaseRef.current = result.version;
            setSaveState({ kind: "saved", at: Date.now() });
            bump();
            setNotice({
              kind: "ok",
              text: "未提交的草稿已提交为第 " + result.version + " 版，审校基于该版本。",
            });
          } catch (error) {
            setNotice({
              kind: "err",
              text: "草稿暂未提交，审校将基于上次确认的正文：" + errText(error),
            });
          }
        } else if (saved && draftState === "ready" && Object.keys(draftRef.current).length > 0) {
          // 草稿与已确认正文一致时删掉草稿文件，避免审校写入后被旧草稿覆盖显示。
          try {
            await shell.writingDraftDiscard({ writing_id: task.writing_id });
            draftRef.current = {};
            setDraftSections({});
            dirtyRef.current = false;
          } catch {
            // 草稿清理失败不阻断审校；界面仍按已确认正文展示。
          }
        }
      }
      setCanvasSelection(null);
      setSelectionEdit(null);
      setDrawer(null);
    }
    setViewMode(next);
  }

  /** 审校问题定位：写作模式选中对应段落，审校模式滚动到只读段落并高亮。 */
  function locateReviewIssue(sectionNo: number, paragraphNo: number) {
    setActiveSectionNo(sectionNo);
    setLocateTarget({ sectionNo, paragraphNo, tick: Date.now() });
  }

  /** 外部写入（应用审阅问题）已更新章节正文，丢掉旧的草稿覆盖，回落到章节状态。 */
  function dropDraftSection(sectionNo: number) {
    const next = { ...draftRef.current };
    delete next[sectionNo];
    draftRef.current = next;
    setDraftSections(next);
    dirtyRef.current = false;
    setSaveState({ kind: "saved", at: Date.now() });
    const writingIdForDraft = writingIdRef.current;
    if (writingIdForDraft && Object.keys(next).length === 0) {
      void shell.writingDraftDiscard({ writing_id: writingIdForDraft }).catch(() => {
        // 草稿文件清理失败不阻断已成功的审阅写入。
      });
    }
    bump();
  }

  /** 撤销批量后整份正文回到批量前版本，草稿覆盖全部失效。 */
  function resetDraftCache() {
    draftRef.current = {};
    setDraftSections({});
    dirtyRef.current = false;
    setDraftConflict(false);
    setSaveState({ kind: "idle" });
    const writingIdForDraft = writingIdRef.current;
    if (writingIdForDraft) {
      void shell.writingDraftDiscard({ writing_id: writingIdForDraft }).catch(() => {
        // 撤销已恢复正文；残留草稿清理失败只影响下次打开时的显示。
      });
    }
    bump();
  }

  function typewriterScroll(element: HTMLTextAreaElement) {
    if (!focusRef.current) return;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight) || 31;
      const caret = element.selectionStart ?? 0;
      const lines = element.value
        .slice(0, caret)
        .split("\n")
        .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 34)), 0);
      const caretScreenY =
        element.getBoundingClientRect().top + lines * lineHeight - element.scrollTop;
      const target = window.innerHeight * 0.38;
      const viewportBottom = window.innerHeight * 0.42;
      if (caretScreenY < target || caretScreenY > viewportBottom) {
        const delta = caretScreenY - target;
        const scroller = element.closest(".wd-canvas-main");
        if (scroller instanceof HTMLElement) {
          scroller.scrollTop += delta;
        } else {
          window.scrollBy(0, delta);
        }
      }
    });
  }

  async function commitDraft() {
    const saved = await flushDraft();
    if (!saved) {
      setNotice({ kind: "err", text: "草稿尚未保存，版本未提交。处理冲突或保存失败后再试。" });
      return;
    }
    const writingIdForCommit = writingIdRef.current;
    if (!writingIdForCommit || backendRef.current !== "ready") return;
    try {
      const result = await shell.writingDraftCommit({
        writing_id: writingIdForCommit,
        note: "用户提交草稿",
      });
      if (typeof result.version === "number") draftBaseRef.current = result.version;
      dirtyRef.current = false;
      setSaveState({ kind: "saved", at: Date.now() });
      setNotice({
        kind: "ok",
        text: result?.version ? "已提交草稿，生成第 " + result.version + " 版。" : "草稿已提交。",
      });
      bump();
    } catch (error) {
      const message = errText(error);
      if (message.includes("草稿冲突") || message.includes("不一致")) {
        setDraftConflict(true);
      }
      setNotice({ kind: "err", text: "提交草稿失败：" + message });
    }
  }

  async function applyFullscreen(next: boolean) {
    try {
      await getCurrentWindow().setFullscreen(next);
    } catch {
      // 浏览器预览没有窗口 API；专注模式的布局仍可在当前窗口内生效。
    }
  }

  async function toggleFocusMode() {
    if (focusRef.current) {
      await commitDraft();
      focusRef.current = false;
      setFocusMode(false);
      await applyFullscreen(false);
      return;
    }
    focusRef.current = true;
    setFocusMode(true);
    setDrawer(null);
    setStageMenuOpen(false);
    setMoreOpen(false);
    await applyFullscreen(true);
  }

  /** 模式切换只改变视图密度；正文、草稿、素材包与大纲都不动。 */
  function toggleWritingMode() {
    const next: WritingMode = writingMode === "light" ? "formal" : "light";
    modeUserRef.current = task?.writing_id ?? null;
    setWritingMode(next);
    setOutlineCollapsed(next === "light");
    if (next === "light" && viewMode === "review") setViewMode("write");
    setStageMenuOpen(false);
    setMoreOpen(false);
    setNotice({
      kind: "ok",
      text:
        next === "light"
          ? "已切到轻写作模式，正文和草稿都保留。"
          : "已切到严肃材料模式，素材、核验与审校全部保留。",
    });
  }

  async function reloadDraft() {
    const writingIdToReload = writingIdRef.current;
    if (writingIdToReload) await loadDraft(writingIdToReload);
  }

  async function copyDraftContent() {
    if (!outline) return;
    const text = outline.outline.sections
      .map((section) => {
        const content = Object.prototype.hasOwnProperty.call(draftRef.current, section.no)
          ? draftRef.current[section.no]
          : sectionStates[section.no]?.content ?? "";
        return "第 " + cnNumber(section.no) + " 章 " + section.heading + "\n\n" + content;
      })
      .join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      setNotice({ kind: "ok", text: "草稿内容已复制到剪贴板。" });
    } catch (error) {
      setNotice({ kind: "err", text: "复制失败：" + errText(error) });
    }
  }

  async function saveTitle() {
    if (!task) return;
    const next = titleDraft.trim();
    if (!next || next === task.title) return;
    try {
      const updated = await shell.writingUpdate({
        writing_id: task.writing_id,
        patch: { title: next },
      });
      setTask(updated);
      setTasks((previous) =>
        previous.map((item) => (item.writing_id === updated.writing_id ? updated : item)),
      );
    } catch (error) {
      setNotice({ kind: "err", text: "标题保存失败：" + errText(error) });
      setTitleDraft(task.title);
    }
  }

  async function persistWritingModelPreference(next: WritingModelPreference | null) {
    if (!task) return;
    setModelPreferenceBusy(true);
    try {
      const updated = await shell.writingModelPreferenceSave({
        writing_id: task.writing_id,
        provider: next?.provider ?? null,
        model: next?.model ?? null,
        effort: next?.effort ?? null,
        scope: next ? "task" : null,
      });
      setTask(updated);
      setTasks((previous) =>
        previous.map((item) => (item.writing_id === updated.writing_id ? updated : item)),
      );
      setNotice({
        kind: "ok",
        text: next ? "已保存本稿件的模型偏好。" : "已清除本稿件的模型偏好。",
      });
    } catch (error) {
      setNotice({ kind: "err", text: "模型偏好没有保存：" + errText(error) });
    } finally {
      setModelPreferenceBusy(false);
    }
  }

  function selectWritingModel(provider: string, model: string) {
    if (modelScope === "default") {
      setNotice({
        kind: "err",
        text: "默认模型在首页设置：保存会重启引擎，并可能中断在途会话。",
      });
      return;
    }
    if (modelScope === "current") {
      setNotice({
        kind: "ok",
        text: "当前作用域只读。要切换本次写作的模型，请用「本任务」或「仅本次」。",
      });
      return;
    }
    if (modelScope === "once") {
      setOnceModel({ provider, model, effort: null, scope: "once" });
      setNotice({ kind: "ok", text: "已设定仅本次模型，下一次写作调用生效。" });
      return;
    }
    void persistWritingModelPreference({ provider, model, effort: null, scope: "task" });
  }

  function selectWritingEffort(effortKey: string) {
    if (modelScope === "default" || modelScope === "current") {
      setNotice({
        kind: "ok",
        text: "该作用域只读；要调整思考等级，请切到「本任务」或「仅本次」。",
      });
      return;
    }
    const effort = effortKey === DEFAULT_EFFORT_KEY ? null : effortKey;
    if (modelScope === "once") {
      const provider = onceModel?.provider ?? scopeFallbackProvider;
      const model = onceModel?.model ?? scopeFallbackModel;
      if (!provider || !model) {
        setNotice({ kind: "err", text: "先在「仅本次」里选一个模型，再调整思考等级。" });
        return;
      }
      setOnceModel({ provider, model, effort, scope: "once" });
      setNotice({ kind: "ok", text: "已设定仅本次思考等级。" });
      return;
    }
    if (!taskModelPreference?.provider || !taskModelPreference.model) {
      setNotice({ kind: "err", text: "先给本任务选一个模型，再调整思考等级。" });
      return;
    }
    void persistWritingModelPreference({
      provider: taskModelPreference.provider,
      model: taskModelPreference.model,
      effort,
      scope: "task",
    });
  }

  /**
   * 书房起稿：seed 为空就是空白纸，有想法则在稿件打开后交给右栏搭档接话。
   * 传 null 表示「空白纸直接写」，忽略输入框里尚未发送的文字。
   */
  async function quickStart(seedOverride?: string | null) {
    setQuickBusy(true);
    setQuickError(null);
    try {
      const seed = (seedOverride === undefined ? quickSeed : (seedOverride ?? "")).trim();
      const created = await shell.writingQuickStart({
        title: null,
        document_type: null,
        seed_text: seed.length > 0 ? seed : null,
      });
      setTasks((previous) => [
        created,
        ...previous.filter((item) => item.writing_id !== created.writing_id),
      ]);
      setEntryOpen(false);
      setWritingId(created.writing_id);
      setTask(created);
      writeActiveId(created.writing_id);
      setQuickSeed("");
      setOutlineCollapsed(true);
      setAssistantCollapsed(false);
      setAssistantSelection(null);
      setAssistantSelectionRange(null);
      setSeedPrompt(seed ? { text: seed, nonce: Date.now() } : null);
      setNotice({
        kind: "ok",
        text: seed ? "已打开新稿，右侧搭档接着你的想法聊。" : "已打开空白稿纸。",
      });
    } catch (error) {
      setQuickError(errText(error));
    } finally {
      setQuickBusy(false);
    }
  }

  /** 入口页「专题研究」：已有稿件直接切右栏研究页签；没有稿件先无名起稿再切过去。 */
  async function openResearch() {
    if (task) {
      setAssistantCollapsed(false);
      setAssistantResearchTick((value) => value + 1);
      return;
    }
    setQuickBusy(true);
    setQuickError(null);
    try {
      const created = await shell.writingQuickStart({ title: null, document_type: null, seed_text: null });
      setTasks((previous) => [created, ...previous.filter((item) => item.writing_id !== created.writing_id)]);
      setEntryOpen(false);
      setWritingId(created.writing_id);
      setTask(created);
      writeActiveId(created.writing_id);
      setAssistantCollapsed(false);
      setAssistantResearchTick((value) => value + 1);
      setNotice({ kind: "ok", text: "已新建一份稿件，右栏可以开始专题研究。" });
    } catch (error) {
      setQuickError(errText(error));
    } finally {
      setQuickBusy(false);
    }
  }

  commitRef.current = commitDraft;
  toggleFocusRef.current = toggleFocusMode;

  /** 核验完成后的提交审阅：待核验→待审核，直接进入十维审阅面板。 */
  async function submitForReview(): Promise<void> {
    if (!task) return;
    if (task.status === "待审核") {
      setDrawer({ kind: "review" });
      return;
    }
    try {
      await shell.writingStatusTransition({
        writing_id: task.writing_id,
        to: "待审核",
        reason: "用户提交审阅",
      });
      setNotice({ kind: "ok", text: "已提交审阅，可以查看十维问题并按需应用修订。" });
      bump();
      setDrawer({ kind: "review" });
    } catch (error) {
      const text = errText(error);
      setNotice({ kind: "err", text });
      throw error;
    }
  }

  async function finalizeTask() {
    if (!task) return;
    try {
      await shell.writingStatusTransition({
        writing_id: task.writing_id,
        to: "已定稿",
        reason: "用户定稿",
      });
      setNotice({ kind: "ok", text: "已定稿。" });
      bump();
    } catch (error) {
      const text = errText(error);
      setNotice({ kind: "err", text });
      throw error;
    }
  }

  async function reopenFinalizedForEdit() {
    if (!task || task.status !== "已定稿") return;
    try {
      await shell.writingStatusTransition({
        writing_id: task.writing_id,
        to: "写作中",
        reason: "定稿后重新编辑",
      });
      setNotice({ kind: "ok", text: "已解锁为「写作中」，可直接改标题和正文，改完再点导出即可重新定稿。" });
      bump();
    } catch (error) {
      setNotice({ kind: "err", text: "解锁编辑失败：" + errText(error) });
    }
  }

  /**
   * 轻写作完成：提交草稿并按既有状态表走到已定稿，再打开四格式导出。
   * 不做事实核验或十维审校；需要这些能力时用户可切回严肃材料模式。
   */
  async function finishLightAndExport() {
    if (!task || finishing) return;
    setFinishing(true);
    try {
      const hasText =
        Object.values(draftRef.current).some((value) => value.trim().length > 0) ||
        Object.values(sectionStates).some((state) => (state.content ?? "").trim().length > 0);
      if (!hasText) throw new Error("正文还是空的，先写一点再完成。");
      const saved = await flushDraft();
      if (!saved) throw new Error("草稿尚未保存，先处理保存冲突再完成。");
      if (Object.values(draftRef.current).some((value) => value.trim().length > 0)) {
        const committed = await shell.writingDraftCommit({
          writing_id: task.writing_id,
          note: "轻写作完成",
        });
        draftRef.current = {};
        setDraftSections({});
        dirtyRef.current = false;
        if (typeof committed.version === "number") draftBaseRef.current = committed.version;
      }
      let status: WritingTaskStatus = task.status;
      const route: Array<[WritingTaskStatus, WritingTaskStatus]> = [
        ["写作中", "待核验"],
        ["待核验", "待审核"],
        ["待审核", "已定稿"],
      ];
      for (const [from, to] of route) {
        if (status !== from) continue;
        await shell.writingStatusTransition({
          writing_id: task.writing_id,
          to,
          reason: "轻写作完成并导出",
        });
        status = to;
      }
      if (status !== "已定稿" && status !== "已归档") {
        throw new Error(
          "当前状态「" + task.status + "」还不能直接完成；请切到严肃材料模式走核验与审校。",
        );
      }
      setFinishExportOpen(false);
      setViewMode("write");
      setDrawer({ kind: "archive" });
      setNotice({ kind: "ok", text: "已定稿，选择导出格式。" });
      bump();
    } catch (error) {
      setNotice({ kind: "err", text: "完成定稿失败：" + errText(error) });
    } finally {
      setFinishing(false);
    }
  }

  async function confirmDemand() {
    if (!task) return;
    try {
      await shell.writingStatusTransition({
        writing_id: task.writing_id,
        to: "素材收集中",
        reason: "用户确认写作需求",
      });
      setNotice({ kind: "ok", text: "需求已确认，开始收集素材。" });
      bump();
    } catch (error) {
      setNotice({ kind: "err", text: errText(error) });
    }
  }

  function useThreadForWriting(thread: SceneThread) {
    // 首行「来源：对话《标题》」是前端最小可行的双向关联标记（不新增后端字段）：
    // 它会随需求解析进入 requirements，写作页据此显示来源，也能在任务文件里回查。
    setPrefillRequirement(threadSourceText(thread));
    setDrawer({ kind: "library", tab: "tasks" });
  }

  function useSourceText(text: string) {
    setPrefillRequirement(text);
    setDrawer({ kind: "library", tab: "tasks" });
  }

  const selectedPackCount = task
    ? task.selected_material_ids.length + task.selected_knowledge_ids.length
    : 0;

  type NextStep = { title: string; detail: string; label: string; run: () => void };
  let nextStep: NextStep = {
    title: "材料写作",
    detail: "选择一份稿件继续，或从一段写作需求开始。",
    label: "所有稿件",
    run: () => openLibrary("tasks"),
  };
  if (task) {
    switch (task.status) {
      case "需求待整理":
        nextStep = {
          title: "需求待整理",
          detail: "先核对左侧文档简报；可先写前思考理清思路，再确认需求进入素材收集。",
          label: "确认需求，开始收集素材",
          run: () => void confirmDemand(),
        };
        break;
      case "素材收集中":
        nextStep = selectedPackCount > 0
          ? {
              title: "素材收集中",
              detail: "素材包已就绪；也可以继续联网检索或采纳候选，再生成大纲。",
              label: "生成大纲",
              run: () => setDrawer({ kind: "outline" }),
            }
          : {
              title: "素材收集中",
              detail: "在素材收集里联网检索、采纳候选，或先确认素材。",
              label: "收集素材",
              run: () => setDrawer({ kind: "collect" }),
            };
        break;
      case "大纲待确认":
        nextStep = {
          title: "大纲待确认",
          detail: "生成或修改大纲，确认后进入写作。",
          label: "编辑大纲",
          run: () => setDrawer({ kind: "outline" }),
        };
        break;
      case "写作中":
        nextStep = {
          title: "写作中",
          detail: "逐章生成或编辑正文。",
          label: "编辑本章",
          run: () => setDrawer({ kind: "section", sectionNo: activeSectionNo ?? 1 }),
        };
        break;
      case "待核验":
        nextStep = {
          title: "待核验",
          detail: "核验事实与引用，处理冲突后再提交审阅。",
          label: "开始核验",
          run: () => setDrawer({ kind: "factcheck" }),
        };
        break;
      case "待审核":
        nextStep = {
          title: "待审核",
          detail: "审阅建议并定稿。",
          label: "打开审阅",
          run: () => setDrawer({ kind: "review" }),
        };
        break;
      case "已定稿":
        nextStep = {
          title: "已定稿",
          detail: "导出 Word、PDF、Markdown 或公众号 HTML。",
          label: "导出",
          run: () => setDrawer({ kind: "archive" }),
        };
        break;
      case "已归档":
        nextStep = {
          title: "已归档",
          detail: "这份材料已归档，可查看成果或复制为新稿。",
          label: "查看成果",
          run: () => setDrawer({ kind: "archive" }),
        };
        break;
      case "已取消":
        nextStep = {
          title: "已取消",
          detail: "这份任务已取消。",
          label: "查看任务",
          run: () => openLibrary("tasks"),
        };
        break;
      default:
        break;
    }
  }

  function renderDrawer() {
    if (!drawer) return null;
    if (drawer.kind === "library") {
      return (
        <LibraryDrawer
          tab={drawer.tab}
          onTab={(tab) => setDrawer({ kind: "library", tab })}
          onClose={() => {
            setPrefillRequirement("");
            setDrawer(null);
          }}
          task={task}
          onOpenTask={selectTask}
          artifacts={artifacts}
          artifactsLoaded={artifactsLoaded}
          artifactsError={artifactsError}
          emptyHint={emptyHint}
          includeSubdirs={includeSubdirs}
          onToggleSubdirs={onToggleSubdirs}
          stalePaths={stalePaths}
          onOpenArtifact={onOpenArtifact}
          threads={threads}
          nowSeconds={nowSeconds}
          onOpenThread={onOpenThread}
          onNewThread={onNewThread}
          onNavigateHome={onNavigateHome}
          initialRequirement={prefillRequirement}
          onUseForWriting={useThreadForWriting}
          onOpenOutline={() => setDrawer({ kind: "outline" })}
          onOpenSection={() => setDrawer({ kind: "section", sectionNo: activeSectionNo ?? 1 })}
        />
      );
    }
    if (drawer.kind === "sources") {
      return (
        <Drawer title="带入内容" onClose={() => setDrawer(null)}>
          <WritingSourcePanel
            threads={threads}
            onUseText={useSourceText}
            onUseThread={useThreadForWriting}
          />
        </Drawer>
      );
    }
    if (!task) return null;
    const close = () => setDrawer(null);
    switch (drawer.kind) {
      case "think":
        return (
          <Drawer title="写前思考" onClose={close} narrow>
            <WritingThinkPanel
              writingId={task.writing_id}
              onAdopted={() => bump()}
              onOpenOutline={() => setDrawer({ kind: "outline" })}
            />
          </Drawer>
        );
      case "outline":
        return (
          <Drawer title="编辑大纲" onClose={close}>
            <WritingOutlineEditor
              writingId={task.writing_id}
              onOutlineConfirmed={() => {
                bump();
                close();
              }}
            />
          </Drawer>
        );
      case "section":
        return (
          <Drawer title={`编辑本章 · 第 ${drawer.sectionNo} 章`} onClose={close}>
            <WritingSectionEditor
              writingId={task.writing_id}
              initialSectionNo={drawer.sectionNo}
              onSectionConfirmed={() => {
                bump();
                close();
              }}
            />
          </Drawer>
        );
      case "collect":
        return (
          <Drawer title="素材收集" onClose={close}>
            <WritingCollectPanel
              writingId={task.writing_id}
              canNext={task.status === "素材收集中" || task.status === "大纲待确认"}
              nextHint={task.status === "需求待整理" ? "先确认需求，再生成大纲。" : undefined}
              searchTopic={[task.topic, task.title].find((value) => value.trim().length > 0) ?? ""}
              onSelected={() => bump()}
              onNext={() => setDrawer({ kind: "outline" })}
              onOpenMaterials={() => setDrawer({ kind: "materials" })}
            />
          </Drawer>
        );
      case "materials":
        return (
          <Drawer title="素材库" onClose={close}>
            <WritingMaterialBasket />
          </Drawer>
        );
      case "brief":
        return (
          <Drawer title="文档简报" onClose={close}>
            <WritingBriefPanel
              task={task}
              onSaved={bump}
              onOpenCollect={() => setDrawer({ kind: "collect" })}
              onOpenOutline={() => setDrawer({ kind: "outline" })}
              onOpenStyle={() => setDrawer({ kind: "style" })}
            />
          </Drawer>
        );
      case "style":
        return (
          <Drawer title="风格设置" onClose={close}>
            <WritingStylePanel initialType={task.document_type} />
          </Drawer>
        );
      case "context":
        return (
          <Drawer title="本章资料" onClose={close}>
            <div className="flex min-h-0 flex-col">
              <div className="wd-context-tabs" role="tablist" aria-label="章节上下文">
                {(["materials", "factcheck", "versions"] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={contextTab === tab}
                    className={"wd-context-tab " + (contextTab === tab ? "active" : "")}
                    onClick={() => setContextTab(tab)}
                    data-writing-context-tab={tab}
                  >
                    {tab === "materials" ? "资料" : tab === "factcheck" ? "核验" : "版本"}
                  </button>
                ))}
              </div>
              <div className="wd-context-body">
                {contextTab === "materials" ? (
                  <>
                    <div className="flex items-center gap-2 text-[11.5px] text-[color:var(--od-neu-ink-3)]">
                      <span>素材 {task.selected_material_ids.length} · 知识 {task.selected_knowledge_ids.length}</span>
                      <button type="button" className="ml-auto text-[color:var(--od-neu-accent-ink)]" onClick={() => setDrawer({ kind: "collect" })}>
                        管理
                      </button>
                    </div>
                    <div className="wd-context-card">
                      <div className="label">本章映射</div>
                      <div className="value">
                        {activeSection ? "第 " + activeSection.no + " 章 · " + activeSection.heading : "尚未选择章节"}
                      </div>
                      <div className="note">
                        {activeSection
                          ? "大纲映射 " + activeSection.material_ids.length + " 条素材 · " + activeSection.knowledge_ids.length + " 条知识"
                          : "大纲确认后，这里显示本章用的素材与知识。"}
                      </div>
                    </div>
                    <div className="wd-context-card">
                      <div className="label">章节进度</div>
                      <div className="value">
                        {confirmedCount} / {outline?.outline.sections.length ?? "—"} 章已确认
                      </div>
                      <div className="note">本章已写 {activeWords} 字 · 全文进度 {progress}%</div>
                    </div>
                    <div className="wd-context-card">
                      <div className="label">文档简报</div>
                      <div className="value">{task.document_type} · {task.writing_period || "未注周期"}</div>
                      <div className="note">受众 {task.audience || "—"} · 目的 {task.writing_purpose || "—"}</div>
                    </div>
                    <button type="button" className="wr-ghost-button mt-3 w-full" onClick={() => setDrawer({ kind: "materials" })}>
                      打开素材库
                    </button>
                  </>
                ) : contextTab === "factcheck" ? (
                  <>
                    <div className="wd-context-card">
                      <div className="label">事实核验</div>
                      <div className="value">本章与全文引用</div>
                      <div className="note">核验结论在独立面板里逐条处理。冲突左右并列，不自动合并。</div>
                    </div>
                    <button type="button" className="wr-primary-button mt-3 w-full" onClick={() => setDrawer({ kind: "factcheck" })}>
                      打开核验
                    </button>
                  </>
                ) : (
                  <>
                    <div className="wd-context-card">
                      <div className="label">当前版本</div>
                      <div className="value">{currentVersion ? "第 " + currentVersion.version + " 版" : "—"}</div>
                      <div className="note">{currentVersion ? shortTime(currentVersion.at) : "还没有版本记录。"}</div>
                    </div>
                    <button type="button" className="wr-ghost-button mt-3 w-full" onClick={() => setDrawer({ kind: "versions" })}>
                      打开版本
                    </button>
                  </>
                )}
              </div>
              <div className="wd-context-foot">
                <span>{currentVersion ? "第 " + currentVersion.version + " 版" : "—"}</span>
                <span className="ml-auto">{shortTime(task.updated_at)} 保存</span>
              </div>
            </div>
          </Drawer>
        );
      case "factcheck":
        return (
          <Drawer title="事实核验" onClose={close}>
            <WritingFactCheckPanel writingId={task.writing_id} onReviewReady={submitForReview} />
          </Drawer>
        );
      case "versions":
        return (
          <Drawer title="版本" onClose={close}>
            <WritingVersionPanel
              writingId={task.writing_id}
              status={task.status}
              onRestored={() => bump()}
              onFinalize={finalizeTask}
            />
          </Drawer>
        );
      case "review":
        return (
          <Drawer title="十维审阅" onClose={close}>
            <WritingReviewPanel
              writingId={task.writing_id}
              onApplied={() => bump()}
              onOpenVersions={() => setDrawer({ kind: "versions" })}
            />
          </Drawer>
        );
      case "archive":
        return (
          <Drawer title="导出与归档" onClose={close}>
            <div className="flex min-h-0 flex-col gap-3">
              <WritingExportPanel
                writingId={task.writing_id}
                status={task.status}
                onExported={() => {
                  setExportTick((value) => value + 1);
                  bump();
                }}
              />
              <WritingArchivePanel
                key={exportTick}
                writingId={task.writing_id}
                status={task.status}
                onArchived={() => bump()}
              />
              <button
                type="button"
                className="wr-ghost-button"
                onClick={() => setDrawer({ kind: "style" })}
                data-writing-style-open=""
              >
                风格设置
              </button>
            </div>
          </Drawer>
        );
      default:
        return null;
    }
  }

  const renderDeleteConfirm = () => (
    <ConfirmDialog
      open={deleteTarget !== null}
      title="删除这份稿件？"
      description={deleteTarget ? "「" + deleteTarget.title + "」会移入写作回收目录（work/.trash/写作/），原文件内容保留，可手动找回。" : ""}
      confirmLabel={deleteBusy ? "正在删除…" : "删除"}
      onConfirm={() => { if (deleteTarget) void deleteWriting(deleteTarget); }}
      onCancel={() => setDeleteTarget(null)}
      testId="writing-delete-confirm"
    />
  );

  const showStudy = entryOpen || !task;

  if (showStudy || !task) {
    return (
      <WritingSubmitSettingsContext.Provider value={submitSettings}>
      <div className="wd-page wd-canvas-page" data-writing-desk="" data-writing-board="">
        <header className="wd-canvas-top" data-writing-desk-head="">
          <div className="wd-canvas-back-static">材料写作</div>
          <div className="wd-canvas-title-static">开始写作</div>
          <div className="wd-canvas-top-actions">
            <button type="button" className="wr-ghost-button" onClick={() => openLibrary("tasks")}>
              所有稿件
            </button>
          </div>
        </header>
        {notice ? (
          <div className={"wd-notice " + (notice.kind === "err" ? "err" : "")} role="status">
            <div className="flex items-start gap-2">
              <span className="min-w-0 flex-1 break-words">{notice.text}</span>
              <button type="button" className="shrink-0 text-[10px]" onClick={() => setNotice(null)}>
                ×
              </button>
            </div>
          </div>
        ) : null}
        <div className="wd-study" data-writing-study="">
          <div className="wd-study-hero">
            <h1 className="wd-study-title">今天想写点什么？</h1>
            <div className="wd-study-paper">
              <textarea
                className="wd-study-input"
                data-writing-quick-seed=""
                value={quickSeed}
                rows={4}
                autoFocus
                placeholder="随便说说脑子里的念头、几个数字或感触，我们边聊边写…"
                onChange={(event) => setQuickSeed(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (!quickBusy) void quickStart();
                  }
                }}
              />
              <div className="wd-study-paper-foot">
                <span className="wd-study-hint">Enter 开始 · Shift+Enter 换行</span>
                <button
                  type="button"
                  className="wr-primary-button"
                  onClick={() => void quickStart()}
                  disabled={quickBusy}
                  data-writing-quick-start=""
                >
                  {quickBusy ? "正在打开…" : "开始"}
                </button>
              </div>
            </div>
            {quickError ? (
              <p className="wd-empty-error">开始写作失败：{quickError}</p>
            ) : null}
            <div className="wd-study-actions">
              <button
                type="button"
                onClick={() => setDrawer({ kind: "sources" })}
                data-writing-entry="library"
                data-writing-entry-source=""
              >
                从随记 / 对话带入
              </button>
              <span className="wd-study-sep" aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => void openResearch()}
                disabled={quickBusy}
                data-writing-entry="research"
                data-writing-entry-research=""
              >
                联网查资料
              </button>
              <span className="wd-study-sep" aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => void quickStart(null)}
                disabled={quickBusy}
                data-writing-blank-paper=""
              >
                空白纸直接写
              </button>
            </div>
            <div className="wd-study-mode">
              <span>轻写作模式 · 随笔 / 心得 / 复盘</span>
              <button
                type="button"
                onClick={() => openLibrary("tasks")}
                data-writing-formal-entry=""
              >
                切换到严肃材料模式
              </button>
            </div>
          </div>

          {listError ? (
            <p className="wd-empty-error">读取稿件列表失败：{listError}</p>
          ) : null}
          {tasks.length > 0 ? (
            <section className="wd-shelf" data-writing-shelf="" aria-label="最近作品">
              <div className="wd-shelf-head">
                <span>最近作品</span>
                <span className="wd-shelf-count">{tasks.length} 篇</span>
              </div>
              <div className="wd-shelf-grid">
                {[...tasks]
                  .sort((left, right) => right.updated_at.localeCompare(left.updated_at))
                  .slice(0, 3)
                  .map((item) => {
                    const preview = shelfPreviews[item.writing_id];
                    return (
                      <div key={item.writing_id} className="wd-shelf-card-wrap" data-writing-shelf-card={item.writing_id}>
                        <button
                          type="button"
                          className="wd-shelf-card"
                          onClick={() => void selectTask(item.writing_id)}
                        >
                          <span className="wd-shelf-title">{item.title}</span>
                          <span className="wd-shelf-excerpt">
                            {preview?.excerpt || "还没有开头，打开写第一句。"}
                          </span>
                          <span className="wd-shelf-meta">
                            {preview?.words ? preview.words + " 字 · " : ""}
                            {relativeTime(item.updated_at)}
                            {item.quick_start ? null : " · " + item.status}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="wd-shelf-delete"
                          aria-label={"删除 " + item.title}
                          data-hover-hint="移入写作回收目录（work/.trash/写作/），可手动找回"
                          onClick={() => setDeleteTarget(item)}
                        >
                          <Icon name="trash" className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
              </div>
            </section>
          ) : listLoading ? (
            <p className="wd-canvas-recent-note">正在读取稿件…</p>
          ) : null}
        </div>
        {renderDeleteConfirm()}
        {renderDrawer()}
      </div>
      </WritingSubmitSettingsContext.Provider>
    );
  }

  const showFallbackPaper = draftState === "missing" && outline !== null && !earlyStage;

  const writingModelHeader = (
    <div className="pb-2" data-writing-model-scopes="">
      <div className="flex flex-wrap gap-1" role="tablist" aria-label="模型作用域">
        {(Object.keys(WRITING_MODEL_SCOPE_LABELS) as WritingModelScope[]).map((key) => {
          const active = key === modelScope;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setModelScope(key)}
              className={
                "neu-effort-btn px-2.5 py-1 rounded-md text-[11px] font-medium " +
                (active ? "neu-effort-active" : "")
              }
              data-writing-model-scope={key}
              data-writing-model-scope-active={active ? "" : undefined}
            >
              {WRITING_MODEL_SCOPE_LABELS[key]}
            </button>
          );
        })}
      </div>
      <p className="pt-1.5 text-[10px] leading-relaxed text-outline" data-writing-model-scope-note="">
        {WRITING_MODEL_SCOPE_NOTES[modelScope]}
      </p>
      {modelScope === "default" ? (
        <div className="pt-1.5 flex items-center justify-between gap-2">
          <span
            className="min-w-0 flex-1 truncate text-[10px] text-on-surface-variant"
            data-writing-model-default=""
          >
            {defaultRoute?.provider && defaultRoute.model
              ? defaultRoute.provider + " / " + defaultRoute.model
              : "尚未读取默认路由"}
          </span>
          {onNavigateHome ? (
            <button
              type="button"
              onClick={() => onNavigateHome()}
              className="shrink-0 rounded-md bg-primary/10 px-2 py-1 text-[10.5px] text-primary"
              data-writing-model-default-home=""
            >
              去首页设置
            </button>
          ) : null}
        </div>
      ) : null}
      {modelScope === "current" ? (
        <p className="pt-1.5 text-[10px] text-on-surface-variant" data-writing-model-current="">
          {currentFacts
            ? currentFacts.provider + " / " + currentFacts.model
            : "引擎当前路由尚未读取"}
        </p>
      ) : null}
      {modelScope === "task" ? (
        <div className="pt-1.5 flex items-center justify-between gap-2">
          <span
            className="min-w-0 flex-1 truncate text-[10px] text-on-surface-variant"
            data-writing-model-task=""
          >
            {taskModelPreference
              ? taskModelPreference.provider + " / " + taskModelPreference.model
              : "未设置，跟随当前"}
          </span>
          {taskModelPreference ? (
            <button
              type="button"
              onClick={() => void persistWritingModelPreference(null)}
              disabled={modelPreferenceBusy}
              className="shrink-0 rounded-md px-2 py-1 text-[10.5px] text-outline"
            >
              清除
            </button>
          ) : null}
        </div>
      ) : null}
      {modelScope === "once" ? (
        <p className="pt-1.5 text-[10px] text-on-surface-variant" data-writing-model-once="">
          {onceModel
            ? "下一次调用：" + onceModel.provider + " / " + onceModel.model
            : "未设置；下一次调用跟随本任务或当前路由"}
        </p>
      ) : null}
    </div>
  );

  const modelChip = (dropUp: boolean) => (
    <div className="wd-canvas-menu-anchor" data-writing-model-chip="">
      <ModelPicker
        currentProvider={scopeProvider}
        currentModel={scopeModel}
        groups={modelRoutes}
        catalog={modelCatalog}
        engineProfile={engineProfile}
        effort={scopeEffort}
        busy={modelPreferenceBusy || selectionSeconds !== null || assistantBusy || reviewBusy}
        loading={modelRoutes.length === 0 && !modelCatalog}
        dropUp={dropUp}
        panelWidth={304}
        badge={WRITING_MODEL_SCOPE_LABELS[modelScope]}
        readOnly={modelScope === "default" || modelScope === "current"}
        header={writingModelHeader}
        onSelectModel={(_profile, provider, model) => selectWritingModel(provider, model)}
        onSelectEffort={(effort) => selectWritingEffort(effort)}
      />
    </div>
  );

  return (
    <WritingSubmitSettingsContext.Provider value={submitSettings}>
    <div
      className={"wd-page wd-canvas-page" + (focusMode ? " is-focus" : "")}
      data-writing-desk=""
      data-writing-board=""
      data-writing-focus={focusMode ? "" : undefined}
    >
      <header className="wd-canvas-top" data-writing-desk-head="">
        <button
          type="button"
          className="wd-canvas-back"
          onClick={() => {
            if (writingMode === "light") {
              void flushDraft();
              setEntryOpen(true);
              return;
            }
            openLibrary("tasks");
          }}
        >
          {writingMode === "light" ? "← 作品" : "← 稿件库"}
        </button>
        {writingMode === "formal" && sourceThreadTitle ? (
          <span
            className="wd-canvas-source-note"
            data-writing-source-thread={sourceThreadTitle}
            title={"需求首行记录了来源：对话《" + sourceThreadTitle + "》"}
          >
            来自对话《{sourceThreadTitle}》
          </span>
        ) : null}
        <input
          className="wd-canvas-title"
          value={titleDraft}
          aria-label="稿件标题"
          disabled={task.status === "已归档" || task.status === "已取消" || viewMode === "review"}
          onChange={(event) => setTitleDraft(event.target.value)}
          onBlur={() => void saveTitle()}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <div className="wd-canvas-top-actions">
          {writingMode === "light" ? (
            <>
              <span
                className={"wd-canvas-save is-" + saveState.kind}
                title={saveState.kind === "error" ? saveState.message : undefined}
                data-writing-save-state={saveState.kind}
              >
                {saveLabel(saveState)}
              </span>
              {task.status === "已定稿" ? (
                <button
                  type="button"
                  className="wd-canvas-quiet-btn"
                  onClick={() => void reopenFinalizedForEdit()}
                  data-writing-reopen-edit=""
                >
                  重新编辑
                </button>
              ) : null}
              <button
                type="button"
                className="wd-canvas-quiet-btn"
                onClick={() => {
                  if (task.status === "已定稿" || task.status === "已归档") {
                    setDrawer({ kind: "archive" });
                  } else {
                    setFinishExportOpen(true);
                  }
                }}
                data-writing-export=""
              >
                导出
              </button>
            </>
          ) : (
            <>
          <div className="wd-mode-switch" role="tablist" aria-label="写作与审校">
            {(
              [
                ["write", "写作"],
                ["review", "审校"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                className={"wd-mode-switch-btn" + (viewMode === key ? " is-active" : "")}
                aria-selected={viewMode === key}
                onClick={() => void switchWritingMode(key)}
                data-writing-mode={key}
              >
                {label}
              </button>
            ))}
          </div>
          {modelChip(false)}
          <div className="wd-canvas-menu-anchor">
            <button
              type="button"
              className="wd-canvas-stage"
              title={`写作阶段：${stage.label} · ${task.status} · ${task.document_type}`}
              onClick={() => setStageMenuOpen((value) => !value)}
              aria-expanded={stageMenuOpen}
              data-writing-stage={stage.label}
            >
              <span className="wd-canvas-stage-dot" aria-hidden="true" />
              <span className="wd-canvas-stage-label">{stage.label}</span>
            </button>
            {stageMenuOpen ? (
              <>
                <button
                  type="button"
                  className="fixed inset-0 z-30 cursor-default"
                  aria-label="关闭阶段菜单"
                  onClick={() => setStageMenuOpen(false)}
                />
                <div className="wd-canvas-stage-menu" data-writing-steps="" role="group" aria-label="写作流程">
                  {FLOW_STEPS.map((item, index) => {
                    const number = index + 1;
                    const current = number === stepNo;
                    const reachable = number <= stepNo || (task.status === "待审核" && number === 6);
                    return (
                      <button
                        key={item.label}
                        type="button"
                        className={
                          "wd-step-chip " +
                          (number < stepNo ? "done " : "") +
                          (current ? "current" : "")
                        }
                        onClick={() => {
                          setStageMenuOpen(false);
                          void goToStep(number);
                        }}
                        disabled={!reachable || (readOnly && number !== 1 && number !== 6)}
                        aria-current={current ? "step" : undefined}
                        data-writing-step={number}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                  <p className="wd-canvas-stage-note">完整状态：{task.status}</p>
                </div>
              </>
            ) : null}
          </div>
          {task.status === "已定稿" ? (
            <button
              type="button"
              className="wd-canvas-quiet-btn"
              onClick={() => void reopenFinalizedForEdit()}
              data-writing-reopen-edit=""
            >
              重新编辑
            </button>
          ) : null}
          <button
            type="button"
            className="wd-canvas-quiet-btn"
            onClick={() => {
              if (task.status === "已定稿" || task.status === "已归档") {
                setDrawer({ kind: "archive" });
              } else {
                setFinishExportOpen(true);
              }
            }}
            data-writing-direct-finalize=""
          >
            {task.status === "已定稿" || task.status === "已归档"
              ? "导出"
              : viewMode === "review"
                ? "跳过审校，直接定稿"
                : "直接定稿"}
          </button>
            </>
          )}
          <button
            type="button"
            className="wd-canvas-focus-btn"
            onClick={() => void toggleFocusMode()}
            data-writing-focus-toggle=""
            title="Cmd+Shift+F"
          >
            {focusMode ? "退出专注" : "专注"}
          </button>
          <div className="wd-canvas-menu-anchor">
            <button
              type="button"
              className="wr-icon-button"
              title="更多"
              onClick={() => setMoreOpen((value) => !value)}
              aria-expanded={moreOpen}
              data-writing-more=""
            >
              ⋯
            </button>
            {moreOpen ? (
              <>
                <button
                  type="button"
                  className="fixed inset-0 z-30 cursor-default"
                  aria-label="关闭更多菜单"
                  onClick={() => setMoreOpen(false)}
                />
                <div className="wd-canvas-more-menu">
                  {writingMode === "light" ? (
                    <>
                      <div className="wd-canvas-more-group">
                        <button
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            void flushDraft();
                            setDrawer({ kind: "archive" });
                          }}
                        >
                          导出归档
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            setDrawer({ kind: "versions" });
                          }}
                        >
                          版本
                        </button>
                      </div>
                      <div className="wd-canvas-more-sep" aria-hidden="true" />
                      <div className="wd-canvas-more-group">
                        <button type="button" onClick={toggleWritingMode} data-writing-mode-toggle="light">
                          切换到严肃材料
                        </button>
                      </div>
                      <div className="wd-canvas-more-sep" aria-hidden="true" />
                      <div className="wd-canvas-more-group">
                        <button
                          type="button"
                          className="wd-canvas-more-danger"
                          data-writing-delete=""
                          onClick={() => {
                            setMoreOpen(false);
                            setDeleteTarget(task);
                          }}
                        >
                          删除这篇稿件…
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      {MORE_MENU_GROUPS.map((group, groupIndex) => (
                        <div className="wd-canvas-more-group" key={groupIndex}>
                          {groupIndex > 0 ? (
                            <div className="wd-canvas-more-sep" aria-hidden="true" />
                          ) : null}
                          {group.map(([kind, label]) => (
                            <button
                              key={kind}
                              type="button"
                              onClick={() => {
                                setMoreOpen(false);
                                if (kind === "archive") void flushDraft();
                                setDrawer({ kind });
                              }}
                              data-writing-context={kind === "context" ? "" : undefined}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      ))}
                      <div className="wd-canvas-more-sep" aria-hidden="true" />
                      <div className="wd-canvas-more-group">
                        <button type="button" onClick={toggleWritingMode} data-writing-mode-toggle="formal">
                          切换到轻写作
                        </button>
                      </div>
                      <div className="wd-canvas-more-sep" aria-hidden="true" />
                      <div className="wd-canvas-more-group">
                        <button
                          type="button"
                          className="wd-canvas-more-danger"
                          data-writing-delete=""
                          onClick={() => {
                            setMoreOpen(false);
                            setDeleteTarget(task);
                          }}
                        >
                          删除这篇稿件…
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      </header>

      {notice ? (
        <div className={"wd-notice " + (notice.kind === "err" ? "err" : "")} role="status" data-writing-notice={notice.kind}>
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            <button type="button" className="shrink-0 text-[10px]" onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        </div>
      ) : null}

      {outlineLoading ? <p className="wd-rail-note">正在读取大纲…</p> : null}
      {outlineError ? <p className="wd-rail-note err">大纲读取失败：{outlineError}</p> : null}

      <div
        className={
          "wd-canvas-shell" +
          (focusMode ? " is-focus" : "") +
          (writingMode === "light" ? " is-writing-light" : "") +
          (outlineCollapsed ? " is-outline-collapsed" : "") +
          (viewMode !== "review" && assistantCollapsed ? " is-assistant-collapsed" : "")
        }
      >
        {!focusMode && writingMode === "formal" ? (
          <OutlineRail
            outline={outline}
            sectionStates={sectionStates}
            draft={draftSections}
            activeSectionNo={activeSectionNo}
            collapsed={outlineCollapsed}
            onToggle={() => setOutlineCollapsed((value) => !value)}
            onSelect={selectCanvasSection}
            onOpenVersions={() => setDrawer({ kind: "versions" })}
            onOpenOutline={() => setDrawer({ kind: "outline" })}
          />
        ) : null}

        <main className="wd-canvas-main" aria-label="正文">
          {earlyStage && writingMode === "formal" ? (
            <section className="wd-canvas-actionbar" data-writing-actionbar="">
              <span className="wd-canvas-actionbar-status">{task.status}</span>
              <span className="wd-canvas-actionbar-hint">{nextStep.detail}</span>
              <div className="wd-canvas-actionbar-actions">
                {task.status === "需求待整理" ? (
                  <button
                    type="button"
                    className="wr-ghost-button"
                    onClick={() => setDrawer({ kind: "think" })}
                    data-writing-think-open=""
                    title="可选：先让 AI 帮你理清思路，再确认需求"
                  >
                    写前思考
                  </button>
                ) : null}
                <button type="button" className="wr-primary-button" onClick={nextStep.run}>
                  {nextStep.label}
                </button>
                {task.status === "素材收集中" || task.status === "大纲待确认" ? (
                  <button
                    type="button"
                    className="wr-ghost-button"
                    onClick={() => setDrawer({ kind: "think" })}
                    data-writing-think-open=""
                  >
                    写前思考
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}

          {earlyStage && writingMode === "formal" ? (
            <div className="wd-canvas-early-note" data-writing-early="">
              <p>正文画布会在确认大纲后出现。当前先完成「{stepInfo?.label ?? "开始"}」这一步。</p>
              <span>
                素材与知识 {selectedPackCount} 条
                {activeWords > 0 ? " · 本章 " + activeWords + " 字" : ""}
              </span>
            </div>
          ) : showFallbackPaper ? (
            <div className="wd-canvas-fallback" data-writing-canvas-fallback="">
              <div className="wd-canvas-fallback-note">
                画布需要新宿主，当前显示只读纸面。草稿保存与专注编辑在升级宿主后可用。
              </div>
              <article className="wd-paper" data-writing-paper="">
                {writingMode === "light" ? null : (
                  <>
                    <h1>{titleDraft.trim() || task.title}</h1>
                    <div className="sub">{task.writing_period || task.document_type}</div>
                    <div className="rule" />
                  </>
                )}
                {outline?.outline.sections.map((section) => {
                  const state = sectionStates[section.no];
                  const active = section.no === activeSectionNo;
                  const body = state?.content?.trim() ? paragraphsOf(state.content) : [];
                  return (
                    <section
                      key={section.no}
                      id={"wd-section-" + String(section.no)}
                      className={"wd-paper-section " + (active ? "current" : "")}
                      data-writing-paper-section={section.no}
                    >
                      <h2>
                        {cnNumber(section.no)}、{section.heading}
                        {active ? <span className="wd-current-mark">正在写</span> : null}
                      </h2>
                      {body.length > 0 ? (
                        <div className="body">
                          {body.map((paragraph, index) => (
                            <p key={index}>{paragraph}</p>
                          ))}
                        </div>
                      ) : (
                        <div className="wd-empty-section">
                          {sectionsLoading ? "正在读取本章…" : "这一章还没写。"}
                        </div>
                      )}
                    </section>
                  );
                })}
              </article>
            </div>
          ) : draftState === "loading" || (outlineLoading && !outline) ? (
            <p className="wd-canvas-loading">正在打开正文画布…</p>
          ) : (
            <WritingCanvas
              title={titleDraft.trim() || task.title || outline?.outline.title || ""}
              subtitle={task.writing_period || task.document_type}
              outline={outline}
              sectionStates={sectionStates}
              draft={viewMode === "review" ? {} : draftSections}
              draftAvailable={draftState === "ready"}
              sectionsLoading={sectionsLoading}
              readOnly={readOnly || viewMode === "review"}
              focusMode={focusMode}
              reviewMode={viewMode === "review"}
              locateTarget={locateTarget}
              activeSectionNo={activeSectionNo}
              saveState={saveState}
              conflict={draftConflict}
              minimal={writingMode === "light"}
              onSelectSection={selectCanvasSection}
              onChange={handleDraftChange}
              onFlush={() => void flushDraft()}
              onOpenSection={(sectionNo) => setDrawer({ kind: "section", sectionNo })}
              onOpenOutline={() => setDrawer({ kind: "outline" })}
              onReloadDraft={() => void reloadDraft()}
              onCopyDraft={() => void copyDraftContent()}
              onTypewriter={typewriterScroll}
              onSelectionAction={(sectionNo, start, end, text, action, anchor) => {
                setCanvasSelection(text);
                setCanvasSelectionRange({ sectionNo, start, end });
                setAssistantSelection(null);
                setAssistantSelectionRange(null);
                void runSelectionEdit(sectionNo, start, end, text, action, anchor, 0);
              }}
              onSelectionChange={(text, range) => {
                setCanvasSelection(text);
                setCanvasSelectionRange(range ?? null);
                if (text) {
                  setAssistantSelection(null);
                  setAssistantSelectionRange(null);
                }
              }}
              onAskAssistant={(text, range) => {
                setAssistantCollapsed(false);
                setCanvasSelection(text);
                setCanvasSelectionRange(range);
                setAssistantSelection(text);
                setAssistantSelectionRange(range);
                setAssistantFocusTick((value) => value + 1);
              }}
            />
          )}
        </main>

        {!focusMode ? (
          viewMode === "review" && writingMode === "formal" ? (
            <WritingReviewWorkspace
              writingId={task.writing_id}
              status={task.status}
              onLocate={locateReviewIssue}
              onApplied={(result: WritingReviewApplied) => dropDraftSection(result.section_no)}
              onRestored={resetDraftCache}
              onOpenVersions={() => setDrawer({ kind: "versions" })}
              onNotice={(kind, text) => setNotice({ kind, text })}
              onBusyChange={setReviewBusy}
            />
          ) : (
            <WritingAssistantRail
              writingId={task.writing_id}
              sectionNo={activeSectionNo}
              sectionHeading={activeSection?.heading ?? null}
              sectionContent={activeSectionNo ? sectionText(activeSectionNo) : ""}
              selectionText={assistantSelection ?? canvasSelection}
              selectionRange={assistantSelectionRange ?? canvasSelectionRange}
              collapsed={assistantCollapsed}
              writingMode={writingMode}
              onToggle={() => setAssistantCollapsed((value) => !value)}
              focusSignal={assistantFocusTick}
              seedPrompt={seedPrompt}
              onSeedConsumed={() => setSeedPrompt(null)}
              researchSignal={assistantResearchTick}
              onApplySection={applyAssistantSection}
              readSectionText={(sectionNo) => sectionText(sectionNo)}
              onApplySectionRange={(sectionNo, start, end, original, replacement) =>
                replaceInDraft(sectionNo, original, replacement, start, end)
              }
              onApplySectionText={(sectionNo, original, replacement) =>
                replaceInDraft(sectionNo, original, replacement)
              }
              onOpenOutline={() => setDrawer({ kind: "outline" })}
              onOpenReview={() => setDrawer({ kind: "review" })}
              onOpenReviewMode={() => void switchWritingMode("review")}
              onNotice={(kind, text) => setNotice({ kind, text })}
              onRefreshWriting={bump}
              onBusyChange={setAssistantBusy}
            />
          )
        ) : null}
      </div>

      {selectionEdit ? (
        selectionEdit.action === "查证" ? (
          <SelectionVerifyCard
            edit={selectionEdit}
            seconds={selectionSeconds}
            stopping={selectionStopping}
            onCopy={() => void copySelectionVerification()}
            onRegenerate={() => {
              if (!selectionEdit || selectionSeconds !== null) return;
              void runSelectionEdit(
                selectionEdit.sectionNo,
                selectionEdit.start,
                selectionEdit.end,
                selectionEdit.original,
                selectionEdit.action,
                selectionEdit.anchor,
                selectionEdit.variant + 1,
              );
            }}
            onClose={() => {
              setSelectionEdit(null);
              setCanvasSelection(null);
            }}
            onStop={stopSelectionEdit}
          />
        ) : (
          <SelectionPreviewCard
            edit={selectionEdit}
            seconds={selectionSeconds}
            stopping={selectionStopping}
            onApply={applySelectionEdit}
            onRegenerate={() => {
              if (!selectionEdit || selectionSeconds !== null) return;
              void runSelectionEdit(
                selectionEdit.sectionNo,
                selectionEdit.start,
                selectionEdit.end,
                selectionEdit.original,
                selectionEdit.action,
                selectionEdit.anchor,
                selectionEdit.variant + 1,
              );
            }}
            onCancel={() => {
              setSelectionEdit(null);
              setCanvasSelection(null);
            }}
            onStop={stopSelectionEdit}
          />
        )
      ) : null}

      <CanvasStatusBar
        words={wordCount}
        saveState={saveState}
        activeLabel={activeSectionLabel}
        focusMode={focusMode}
        currentVersion={currentVersion?.version ?? outline?.version ?? null}
        mode={writingMode}
        onToggleMode={toggleWritingMode}
        modelSlot={writingMode === "light" ? modelChip(true) : null}
        reading={readingMinutes(wordCount)}
      />

      {renderDeleteConfirm()}

      <ConfirmDialog
        open={finishExportOpen}
        title="直接定稿并导出"
        description="将直接提交当前草稿并定稿，跳过事实核验与 AI 审校，随后打开四格式导出面板。"
        confirmLabel={finishing ? "正在定稿…" : "直接定稿并导出"}
        onConfirm={() => void finishLightAndExport()}
        onCancel={() => setFinishExportOpen(false)}
        testId="writing-finish-export"
      />

      {renderDrawer()}
    </div>
    </WritingSubmitSettingsContext.Provider>
  );
}
