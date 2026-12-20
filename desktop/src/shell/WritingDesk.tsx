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
} from "../types";
import { ModelPicker, type ModelRouteGroup } from "./ModelPicker";
import { WritingArchivePanel } from "./WritingArchivePanel";
import { Icon } from "../components/Icon";
import { ConfirmDialog } from "./ConfirmDialog";
import { WritingExportPanel } from "./WritingExportPanel";
import { WritingVersionPanel } from "./WritingVersionPanel";
import { runWritingPrompt, WritingAssistantRail } from "./WritingAssistantRail";
import type { SelectionAnchor } from "./selectionAnchor";
import {
  WritingSubmitSettingsContext,
  type WritingSubmitSettings,
} from "./writingModelContext";
import {
  CanvasStatusBar,
  WritingCanvas,
  saveLabel,
  writingCanvasWords,
  type CanvasSelectionRange,
  type WritingSaveState,
} from "./WritingCanvas";
import {
  firstSentence,
  readingMinutes,
  relativeTime,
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
  paragraphsOf,
  isMissingOutline,
  cnNumber,
  readActiveId,
  writeActiveId,
  Drawer,
  threadSourceText,
  WritingSourcePanel,
  LibraryDrawer,
} from "./WritingDeskPanels";

/**
 * 文案写作台：画布居中，右侧 AI 助手（对话 + 来源），多模板排版导出。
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
  onOpenSettings,
}: WritingDeskProps) {
  const [tasks, setTasks] = useState<WritingTask[]>([]);
  const [entryOpen, setEntryOpen] = useState(true);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [writingId, setWritingId] = useState<string | null>(() => readActiveId());
  const [task, setTask] = useState<WritingTask | null>(null);
  const [outline, setOutline] = useState<WritingOutlineConfirmed | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const [sectionStates, setSectionStates] = useState<Record<number, WritingSectionState>>({});
  const [sectionsLoading, setSectionsLoading] = useState(false);
  const [activeSectionNo, setActiveSectionNo] = useState<number | null>(null);
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [draftSections, setDraftSections] = useState<Record<number, string>>({});
  const [draftState, setDraftState] = useState<"loading" | "ready" | "missing">("loading");
  const [draftConflict, setDraftConflict] = useState(false);
  const [saveState, setSaveState] = useState<WritingSaveState>({ kind: "idle" });
  const [focusMode, setFocusMode] = useState(false);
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

  // 首页或随记把一段内容交给「带入写作」后，直接新建自由稿件并绑定为本稿来源。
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
      const parsed = JSON.parse(raw) as { text?: unknown; title?: unknown; action?: unknown };
      if (parsed.action === "sources") {
        setDrawer({ kind: "sources" });
        return;
      }
      if (parsed.action === "research") {
        void openResearch();
        return;
      }
      if (typeof parsed.text !== "string" || !parsed.text.trim()) return;
      const titleHint = typeof parsed.title === "string" ? parsed.title : undefined;
      void startDraftWithSource(parsed.text, titleHint);
    } catch {
      // 缓存内容损坏时静默丢弃，不让写作页打不开。
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      setOutlineError(null);
      setSectionStates({});
      setActiveSectionNo(null);
      setOutlineLoading(false);
      setSectionsLoading(false);
      return;
    }
    let alive = true;
    const writingIdForLoad = activeWritingId;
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
  const wordCount = writingCanvasWords(outline, sectionStates, draftSections);
  const readOnly =
    task?.status === "已定稿" || task?.status === "已归档" || task?.status === "已取消";

  function openLibrary(tab: LibraryTab) {
    setDrawer({ kind: "library", tab });
  }

  async function deleteWriting(target: WritingTask) {
    setDeleteBusy(true);
    try {
      await shell.writingDelete(target.writing_id);
      setTasks((previous) => previous.filter((item) => item.writing_id !== target.writing_id));
      setTask((current) => (current?.writing_id === target.writing_id ? null : current));
      setDeleteTarget(null);
      setNotice({ kind: "ok", text: "稿件已移入本地回收站，原文件不会立即丢失。" });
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
    setDrawer(null);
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
    setMoreOpen(false);
    await applyFullscreen(true);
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
        text: "默认模型在设置页配置：保存会重启引擎，并可能中断在途会话。",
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
   * 完成并导出：保存当前草稿并推进至「已定稿」，随后打开多格式排版导出抽屉。
   */
  async function finishLightAndExport() {
    if (!task || finishing) return;
    setFinishing(true);
    try {
      const hasText =
        Object.values(draftRef.current).some((value) => value.trim().length > 0) ||
        Object.values(sectionStates).some((state) => (state.content ?? "").trim().length > 0);
      if (!hasText) throw new Error("正文还是空的，先写一点再定稿导出。");
      const saved = await flushDraft();
      if (!saved) throw new Error("草稿尚未保存，先处理保存冲突再完成。");
      if (Object.values(draftRef.current).some((value) => value.trim().length > 0)) {
        const committed = await shell.writingDraftCommit({
          writing_id: task.writing_id,
          note: "完成并定稿导出",
        });
        draftRef.current = {};
        setDraftSections({});
        dirtyRef.current = false;
        if (typeof committed.version === "number") draftBaseRef.current = committed.version;
      }
      let status: WritingTaskStatus = task.status;
      const route: Array<[WritingTaskStatus, WritingTaskStatus]> = [
        ["需求待整理", "素材收集中"],
        ["素材收集中", "大纲待确认"],
        ["大纲待确认", "写作中"],
        ["写作中", "待核验"],
        ["待核验", "待审核"],
        ["待审核", "已定稿"],
      ];
      for (const [from, to] of route) {
        if (status !== from) continue;
        await shell.writingStatusTransition({
          writing_id: task.writing_id,
          to,
          reason: "完成并导出",
        });
        status = to;
      }
      if (status !== "已定稿" && status !== "已归档") {
        throw new Error("当前稿件状态（" + task.status + "）无法定稿。");
      }
      setFinishExportOpen(false);
      setDrawer({ kind: "archive" });
      setNotice({ kind: "ok", text: "已定稿，选择导出格式。" });
      bump();
    } catch (error) {
      setNotice({ kind: "err", text: "完成定稿失败：" + errText(error) });
    } finally {
      setFinishing(false);
    }
  }

  /** 将一段外部来源（对话/工作记录/知识卡片）直接创建为新稿并挂载进本稿来源。 */
  async function startDraftWithSource(sourceText: string, sourceTitle?: string) {
    const content = sourceText.trim();
    if (!content) return;
    setQuickBusy(true);
    setQuickError(null);
    try {
      const cleanTitle = sourceTitle?.trim()
        || content.match(/^来源：.+?《(.+?)》/m)?.[1]?.trim()
        || content.split(/\r?\n/)[0].trim().slice(0, 40)
        || null;
      const created = await shell.writingQuickStart({
        title: cleanTitle ? cleanTitle.slice(0, 80) : null,
        document_type: null,
        seed_text: null,
      });
      const matTitle = (cleanTitle || "带入来源").slice(0, 180);
      const mat = await shell.materialCreate({
        title: matTitle,
        content,
        material_type: "工作事实",
        source_type: "user",
        source_quote: content.slice(0, 2000),
        source_location: "带入写作来源",
        event_date: new Date().toISOString().slice(0, 10),
        tags: ["带入来源"],
      });
      await shell.materialReview(mat.material_id, "confirm", "带入写作一键入本稿");
      await shell.writingSelectMaterials({
        writing_id: created.writing_id,
        adopt_material_ids: [mat.material_id],
      });
      setTasks((previous) => [
        created,
        ...previous.filter((item) => item.writing_id !== created.writing_id),
      ]);
      setDrawer(null);
      setEntryOpen(false);
      setWritingId(created.writing_id);
      setTask(created);
      writeActiveId(created.writing_id);
      setAssistantCollapsed(false);
      setAssistantSelection(null);
      setAssistantSelectionRange(null);
      bump();
      setNotice({
        kind: "ok",
        text: `已创建新稿并将「${matTitle}」加入本稿来源，可在右侧直接让 AI 基于来源起稿。`,
      });
    } catch (error) {
      setNotice({ kind: "err", text: "带入写作失败：" + errText(error) });
    } finally {
      setQuickBusy(false);
    }
  }

  function useThreadForWriting(thread: SceneThread) {
    void startDraftWithSource(threadSourceText(thread), thread.title || undefined);
  }

  function useSourceText(text: string, title?: string) {
    void startDraftWithSource(text, title);
  }

  /** 为尚未初始化大纲的旧稿件一键展开单章空白画布。 */
  async function ensureBlankCanvasOutline() {
    if (!task) return;
    try {
      let status: WritingTaskStatus = task.status;
      if (status === "需求待整理") {
        await shell.writingStatusTransition({
          writing_id: task.writing_id,
          to: "素材收集中",
          reason: "展开空白画布",
        });
        status = "素材收集中";
      }
      if (status === "素材收集中") {
        await shell.writingStatusTransition({
          writing_id: task.writing_id,
          to: "大纲待确认",
          reason: "展开空白画布",
        });
      }
      await shell.writingOutlineConfirm({
        writing_id: task.writing_id,
        outline: {
          title: task.title || "未命名文稿",
          writing_purpose: task.writing_purpose || task.title || "自由写作",
          core_points: [],
          sections: [
            {
              no: 1,
              heading: "正文",
              sub_headings: [],
              focus: "正文",
              material_ids: [],
              knowledge_ids: [],
              inherit_materials: true,
              expected_words: 1500,
            },
          ],
        },
        note: "展开空白画布",
      });
      bump();
      setNotice({ kind: "ok", text: "已展开空白画布，可直接开始写作。" });
    } catch (error) {
      setNotice({ kind: "err", text: "展开空白画布失败：" + errText(error) });
    }
  }

  function askAssistantGenerateSection(sectionNo: number) {
    selectCanvasSection(sectionNo);
    setAssistantCollapsed(false);
    const sec = outline?.outline.sections.find((s) => s.no === sectionNo);
    const multi = (outline?.outline.sections.length ?? 0) > 1;
    const prompt =
      multi && sec
        ? `请结合本稿已选来源与上下文，直接撰写第 ${sectionNo} 章「${sec.heading}」的正文内容。`
        : "请结合本稿已选来源与上下文，直接开始撰写正文初稿。";
    setSeedPrompt({ text: prompt, nonce: Date.now() });
  }

  function renderDrawer() {
    if (!drawer) return null;
    if (drawer.kind === "library") {
      return (
        <LibraryDrawer
          tab={drawer.tab}
          onTab={(tab) => setDrawer({ kind: "library", tab })}
          onClose={() => setDrawer(null)}
          task={task}
          tasks={tasks}
          tasksLoading={listLoading}
          onOpenTask={selectTask}
          onNewDraft={() => void quickStart(null)}
          onDeleteTask={(item) => setDeleteTarget(item)}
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
          onUseForWriting={useThreadForWriting}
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
      description={deleteTarget ? "「" + deleteTarget.title + "」会移入本地回收站，原文件内容保留，不会立即丢失。" : ""}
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
          <div className="wd-canvas-back-static">文案写作</div>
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
                            {item.status === "已定稿" || item.status === "已归档" ? " · " + item.status : null}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="wd-shelf-delete"
                          aria-label={"删除 " + item.title}
                          data-hover-hint="删除后移入本地回收站，原文件不会立即丢失"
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

  const showFallbackPaper = draftState === "missing" && outline !== null;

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
          {(onOpenSettings ?? onNavigateHome) ? (
            <button
              type="button"
              onClick={() => (onOpenSettings ?? onNavigateHome)()}
              className="shrink-0 rounded-md bg-primary/10 px-2 py-1 text-[10.5px] text-primary"
              data-writing-model-default-home=""
            >
              去设置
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
        busy={modelPreferenceBusy || selectionSeconds !== null || assistantBusy}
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
            void flushDraft();
            setEntryOpen(true);
          }}
        >
          ← 作品
        </button>
        <input
          className="wd-canvas-title"
          value={titleDraft}
          aria-label="稿件标题"
          disabled={task.status === "已归档" || task.status === "已取消"}
          onChange={(event) => setTitleDraft(event.target.value)}
          onBlur={() => void saveTitle()}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <div className="wd-canvas-top-actions">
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
                  <div className="wd-canvas-more-group">
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        openLibrary("tasks");
                      }}
                    >
                      所有稿件
                    </button>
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
                      历史版本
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
          "wd-canvas-shell is-writing-light is-outline-collapsed" +
          (focusMode ? " is-focus" : "") +
          (assistantCollapsed ? " is-assistant-collapsed" : "")
        }
      >
        <main className="wd-canvas-main" aria-label="正文">
          {showFallbackPaper ? (
            <div className="wd-canvas-fallback" data-writing-canvas-fallback="">
              <div className="wd-canvas-fallback-note">
                当前运行环境未加载草稿保存接口，以下显示只读正文。
              </div>
              <article className="wd-paper" data-writing-paper="">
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
              draft={draftSections}
              draftAvailable={draftState === "ready"}
              sectionsLoading={sectionsLoading}
              readOnly={readOnly}
              focusMode={focusMode}
              reviewMode={false}
              locateTarget={null}
              activeSectionNo={activeSectionNo}
              saveState={saveState}
              conflict={draftConflict}
              minimal={true}
              onSelectSection={selectCanvasSection}
              onChange={handleDraftChange}
              onFlush={() => void flushDraft()}
              onOpenSection={(sectionNo) => askAssistantGenerateSection(sectionNo)}
              onOpenOutline={() => void ensureBlankCanvasOutline()}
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
          <WritingAssistantRail
            writingId={task.writing_id}
            sectionNo={activeSectionNo}
            sectionHeading={activeSection?.heading ?? null}
            sectionContent={activeSectionNo ? sectionText(activeSectionNo) : ""}
            selectionText={assistantSelection ?? canvasSelection}
            selectionRange={assistantSelectionRange ?? canvasSelectionRange}
            collapsed={assistantCollapsed}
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
            onNotice={(kind, text) => setNotice({ kind, text })}
            onRefreshWriting={bump}
            onBusyChange={setAssistantBusy}
          />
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
        focusMode={focusMode}
        modelSlot={modelChip(true)}
        reading={readingMinutes(wordCount)}
      />

      {renderDeleteConfirm()}

      <ConfirmDialog
        open={finishExportOpen}
        title="完成定稿并导出"
        description="将保存并定稿当前内容，随后打开多格式排版导出面板（定稿后仍可随时点「重新编辑」修改标题与正文）。"
        confirmLabel={finishing ? "正在定稿…" : "定稿并导出"}
        onConfirm={() => void finishLightAndExport()}
        onCancel={() => setFinishExportOpen(false)}
        testId="writing-finish-export"
      />

      {renderDrawer()}
    </div>
    </WritingSubmitSettingsContext.Provider>
  );
}
