import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { host, shell } from "../api";
import { Icon } from "../components/Icon";
import type {
  KnowledgeAuditReport,
  KnowledgeGovernanceRecord,
  KnowledgeQualityReport,
  KnowledgeRawAdmitReport,
  KnowledgeReviewItem,
  KnowledgeVaultFile,
  KnowledgeVaultIndex,
  KnowledgeVaultIndexLink,
  KnowledgeVaultNote,
  KnowledgeVaultNoteLinks,
  KnowledgeVaultParsedNote,
  KnowledgeVaultRootStatus,
  KnowledgeVaultSaveOutcome,
  KnowledgeVaultScan,
  WikiConsolidationFailureSummary,
  WikiHistoryEntry,
} from "../types";
import { buildHistoryTimeline, type HistoryTimelineRow } from "../knowledgeWikiView";
import { ConfirmDialog } from "./ConfirmDialog";
import { KnowledgeGraphView } from "./KnowledgeGraphView";
import { KnowledgeIngestPanel } from "./KnowledgeIngestPanel";
import { KnowledgeStagingInbox } from "./KnowledgeStagingInbox";
import { KnowledgeOverview } from "./KnowledgeOverview";
import { KnowledgeExplorer } from "./KnowledgeExplorer";
import { NoteEditorDrawer } from "./NoteEditorDrawer";
import { KnowledgeGovernance } from "./KnowledgeGovernance";
import { buildKnowledgeConflicts } from "./knowledgeHub";
import { classifyWork } from "../knowledgeGovernanceView";
import { knowledgeContextStore } from "../knowledgeContextStore";
import { KNOWLEDGE_FOCUS_EVENT, takeKnowledgeFocus } from "../knowledgeNavigation";
import type { Scene } from "./Dock";

type EditorMode = "edit" | "preview" | "raw";
// AI-First 知识库精简为 2 个核心视图：资料库（默认，投递+浏览）与维护（低频，图谱/回滚/体检）。
type HubPage = "explorer" | "governance";

type VaultConfirm = {
  title: string;
  description: string;
  confirmLabel: string;
  action: () => void;
  onCancel?: () => void;
};

type VaultFocus = { path: string; line: number };

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 未构建关系索引时按目录给出徽标；Frontmatter 声明的类型优先见索引节点。 */
function wikiTypeFromPath(relativePath: string): string {
  for (const [dir, kind] of [
    ["知识库/主题/", "topic"],
    ["知识库/实体/", "entity"],
    ["知识库/方法/", "method"],
    ["知识库/案例/", "case"],
    ["知识库/问题/", "question"],
    ["知识库/概念/", "concept"],
  ] as const) {
    if (relativePath.startsWith(dir)) return kind;
  }
  return "";
}

/**
 * 知识库分页（OD-KB-001 P2-S04/P2-S05）。
 *
 * 设计参考（screenshots-design-inspiration，2026-10-26）：Evernote 的左列表、
 * 中正文、右辅助信息三栏，以及 Notion 的轻量页面树与低装饰行内操作。
 * Plan 3 类型筛选（screenshots-design-inspiration，2026-12-01）：参考 Wonder 的知识库检索条
 * 与 Clay 的三栏知识浏览，类型筛选用紧凑下拉贴在标签筛选旁，资产行只用低装饰小徽标承载类型。
 *
 * 只调用宿主已校验的知识库命令；不访问网络、不读附件正文、不写本地缓存。
 * 草稿只保存在组件内存里：切换笔记或离开页面必须先确认，重启不会恢复草稿。
 * 保存后一律重新读取宿主文件，界面不拿本地草稿冒充已落盘内容。
 */
export function KnowledgeVaultPage({
  onOpenSettings,
  onDirtyChange,
  onNavigate,
}: {
  onOpenSettings: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onNavigate?: (scene: Scene) => void;
}) {
  const [status, setStatus] = useState<KnowledgeVaultRootStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [scan, setScan] = useState<KnowledgeVaultScan | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanBusy, setScanBusy] = useState(false);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [note, setNote] = useState<KnowledgeVaultNote | null>(null);
  const [parsed, setParsed] = useState<KnowledgeVaultParsedNote | null>(null);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>("edit");
  const [draft, setDraft] = useState("");

  const [saveBusy, setSaveBusy] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** KUI-01：把当前笔记显式设为 AI 检索范围后的一次性提示。 */
  const [contextMessage, setContextMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [rereadBusy, setRereadBusy] = useState(false);
  // 草稿丢弃一律先走应用内确认：WebKitGTK 下 window.confirm 不阻塞，会静默丢草稿。
  const [confirm, setConfirm] = useState<VaultConfirm | null>(null);

  const [newPath, setNewPath] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newBusy, setNewBusy] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);
  const [newMessage, setNewMessage] = useState<string | null>(null);

  const [attachmentBusy, setAttachmentBusy] = useState<string | null>(null);
  const [attachmentMessage, setAttachmentMessage] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  // P3：内存关系索引。只由显式刷新触发，离开页面不保留。
  const [index, setIndex] = useState<KnowledgeVaultIndex | null>(null);
  const [indexBusy, setIndexBusy] = useState(false);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [relations, setRelations] = useState<KnowledgeVaultNoteLinks | null>(null);
  const [relationsBusy, setRelationsBusy] = useState(false);
  const [relationsError, setRelationsError] = useState<string | null>(null);
  // 已解析链接的跳转定位：行号在目标笔记加载后滚动并显示。
  const [focus, setFocus] = useState<VaultFocus | null>(null);
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
  // 默认直接落到「资料库」主视图（投递 + 检索浏览），不再展示沉重的 BI 全景页。
  const [hubPage, setHubPage] = useState<HubPage>("explorer");
  // 上传 raw 后「去治理整理」用它自动打开整理弹窗。
  const [ingestOpenSignal, setIngestOpenSignal] = useState(0);
  const [quickDropOpen, setQuickDropOpen] = useState(false);
  const [quickDropTitle, setQuickDropTitle] = useState("");
  const [quickDropInput, setQuickDropInput] = useState("");
  const [quickDropBusy, setQuickDropBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);
  const [reviewItems, setReviewItems] = useState<KnowledgeReviewItem[]>([]);
  const [reviewBroken, setReviewBroken] = useState(0);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewMessage, setReviewMessage] = useState<string | null>(null);
  const [reviewDecisions, setReviewDecisions] = useState<KnowledgeGovernanceRecord[]>([]);
  const [governanceError, setGovernanceError] = useState<string | null>(null);
  const [quality, setQuality] = useState<KnowledgeQualityReport | null>(null);
  const [qualityError, setQualityError] = useState<string | null>(null);
  const [audit, setAudit] = useState<KnowledgeAuditReport | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [recentUpdates, setRecentUpdates] = useState<WikiHistoryEntry[]>([]);
  const [recentUpdatesError, setRecentUpdatesError] = useState<string | null>(null);
  const [consolidationFailures, setConsolidationFailures] =
    useState<WikiConsolidationFailureSummary | null>(null);
  const [consolidationFailuresError, setConsolidationFailuresError] = useState<string | null>(null);
  const [stagingCount, setStagingCount] = useState(0);
  const [stagingCountError, setStagingCountError] = useState<string | null>(null);
  const [rawUploadBusy, setRawUploadBusy] = useState(false);
  const [rawUploadReport, setRawUploadReport] = useState<KnowledgeRawAdmitReport | null>(null);
  const [rawUploadError, setRawUploadError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<WikiHistoryEntry[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyMessage, setHistoryMessage] = useState<string | null>(null);

  const dirty = note !== null && draft !== note.content;
  const loadSeq = useRef(0);
  const selectedPathRef = useRef<string | null>(null);
  selectedPathRef.current = selectedPath;
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const stagingRef = useRef<HTMLDivElement | null>(null);
  // 保存请求是异步的：用 ref 读取「此刻」的草稿，避免闭包里拿到提交瞬间的旧值。
  const draftRef = useRef("");

  const updateDraft = (value: string) => {
    draftRef.current = value;
    setDraft(value);
  };

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    return () => onDirtyChange?.(false);
  }, [onDirtyChange]);

  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);

  const loadNote = useCallback(
    async (
      relativePath: string,
      options?: {
        force?: boolean;
        focusLine?: number | null;
        anchorMissing?: boolean;
        openDrawer?: boolean;
        editAtFocus?: boolean;
      },
    ) => {
      if (!options?.force && dirty && relativePath !== selectedPath) {
        setConfirm({
          title: "切换笔记？",
          description: "当前笔记有未保存的修改。切换会丢弃这些修改，但不会改动磁盘文件。",
          confirmLabel: "切换并丢弃",
          action: () => void loadNote(relativePath, { ...options, force: true }),
        });
        return;
      }
      if (options?.openDrawer) setDrawerOpen(true);
      const seq = ++loadSeq.current;
      setSelectedPath(relativePath);
      setNoteBusy(true);
      setNoteError(null);
      setSaveMessage(null);
      setContextMessage(null);
      setSaveError(null);
      setConflict(null);
      setHistoryOpen(false);
      setHistory([]);
      setHistoryError(null);
      setHistoryMessage(null);
      setFocusNotice(null);
      setNote(null);
      setParsed(null);
      try {
        const [loaded, doc] = await Promise.all([
          shell.knowledgeVaultReadNote(relativePath),
          shell.knowledgeVaultParseNote(relativePath),
        ]);
        if (seq !== loadSeq.current) return;
        setNote(loaded);
        setParsed(doc);
        updateDraft(loaded.content);
        // OD-KB-201 S3：默认只读预览；搜索定位到具体行时直接进入编辑以便滚动。
        setMode(options?.editAtFocus && options?.focusLine ? "edit" : "preview");
        setFocus(
          options?.focusLine
            ? { path: relativePath, line: Math.max(1, options.focusLine) }
            : null,
        );
        if (options?.focusLine) {
          setFocusNotice(
            options.anchorMissing
              ? "已打开目标笔记顶部，但链接里的标题或块锚点不存在。"
              : `已定位到第 ${Math.max(1, options.focusLine)} 行。`,
          );
        }
      } catch (error) {
        if (seq !== loadSeq.current) return;
        setNoteError(errText(error));
      } finally {
        if (seq === loadSeq.current) setNoteBusy(false);
      }
    },
    [dirty, selectedPath],
  );

  /**
   * KUI-01 引用定位：HomeChat 点击引用后切到本页，挂载时取走待处理路径并打开笔记。
   * 图谱已打开时保留图谱；selectedPath 已由 loadNote 写入，图谱据此高亮。
   */
  useEffect(() => {
    const pending = takeKnowledgeFocus();
    if (!pending) return;
    setHubPage("explorer");
    void loadNote(pending.relativePath, {
      focusLine: pending.line ?? null,
      editAtFocus: Boolean(pending.line) && pending.edit !== false,
      openDrawer: true,
    });
  }, [loadNote]);

  /** 页面已挂载时，顶栏搜索仍可继续定位到新的笔记。 */
  useEffect(() => {
    const onExternalFocus = () => {
      const pending = takeKnowledgeFocus();
      if (!pending) return;
      setGraphOpen(false);
      setHubPage("explorer");
      void loadNote(pending.relativePath, {
        focusLine: pending.line ?? null,
        editAtFocus: Boolean(pending.line) && pending.edit !== false,
        openDrawer: true,
      });
    };
    window.addEventListener(KNOWLEDGE_FOCUS_EVENT, onExternalFocus);
    return () => window.removeEventListener(KNOWLEDGE_FOCUS_EVENT, onExternalFocus);
  }, [loadNote]);

  /** 把当前选中笔记写成显式 AI 范围：主题页用 topic，其余用 knowledge 路径。 */
  const setSelectedNoteAsAiScope = useCallback(() => {
    if (!selectedPath) return;
    const normalized = selectedPath.replace(/\\/g, "/");
    const isTopic = normalized.startsWith("知识库/主题/");
    knowledgeContextStore.setContext({
      scope: isTopic ? "topic" : "knowledge",
      topic_paths: isTopic ? [selectedPath] : [],
      knowledge_paths: isTopic ? [] : [selectedPath],
      filters: { tags: [], wiki_types: [] },
      locked: true,
    });
    setContextMessage(
      (isTopic ? "已设为 AI 主题范围：" : "已设为 AI 知识点范围：") + selectedPath,
    );
  }, [selectedPath]);

  /** 治理页定位：取走本页刚写入的待处理 focus，直接打开 Explorer 与笔记详情。 */
  const locateFromGovernance = useCallback(
    (relativePath: string) => {
      const pending = takeKnowledgeFocus();
      setGraphOpen(false);
      setHubPage("explorer");
      void loadNote(pending?.relativePath ?? relativePath, {
        focusLine: pending?.line ?? null,
        openDrawer: true,
      });
    },
    [loadNote],
  );

  /** Explorer 打开详情：已选笔记直接复用内存状态；换笔记时仍走 loadNote 的 dirty 拦截。 */
  const openExplorerDetail = useCallback(
    (
      relativePath: string,
      options?: { focusLine?: number | null; editAtFocus?: boolean },
    ) => {
      if (relativePath === selectedPath && note) {
        setDrawerOpen(true);
        if (options?.focusLine) {
          const line = Math.max(1, options.focusLine);
          setMode("edit");
          setFocus({ path: relativePath, line });
          setFocusNotice(`已定位到第 ${line} 行。`);
        }
        return;
      }
      void loadNote(relativePath, {
        focusLine: options?.focusLine ?? null,
        editAtFocus: options?.editAtFocus,
        openDrawer: true,
      });
    },
    [selectedPath, note, loadNote],
  );

  /** 关闭抽屉不丢草稿；dirty 时先确认，草稿继续留在内存里。 */
  const requestCloseDrawer = useCallback(() => {
    if (confirm !== null) return;
    if (!dirty) {
      setDrawerOpen(false);
      return;
    }
    setConfirm({
      title: "关闭详情抽屉？",
      description:
        "当前笔记有未保存的修改。关闭抽屉不会丢弃草稿，也不会改动磁盘文件；再次打开可继续编辑。",
      confirmLabel: "关闭抽屉",
      action: () => setDrawerOpen(false),
    });
  }, [confirm, dirty]);

  const loadScan = useCallback(async () => {
    setScanBusy(true);
    setScanError(null);
    try {
      const result = await shell.knowledgeVaultScan();
      setScan(result);
    } catch (error) {
      setScanError(errText(error));
    } finally {
      setScanBusy(false);
    }
  }, []);

  const rebuildIndex = useCallback(async () => {
    setIndexBusy(true);
    setIndexError(null);
    try {
      const built = await shell.knowledgeVaultRebuildIndex();
      setIndex(built);
      return built;
    } catch (error) {
      setIndexError(errText(error));
      return null;
    } finally {
      setIndexBusy(false);
    }
  }, []);

  const loadReview = useCallback(async () => {
    setReviewBusy(true);
    setReviewError(null);
    try {
      const listing = await shell.knowledgeReviewList();
      setReviewItems(listing.items);
      setReviewBroken(listing.broken);
    } catch (error) {
      setReviewError(errText(error));
    } finally {
      setReviewBusy(false);
    }
  }, []);

  const loadGovernance = useCallback(async () => {
    setGovernanceError(null);
    try {
      const decisions = await shell.knowledgeGovernanceList("review_decisions");
      setReviewDecisions(decisions);
    } catch (error) {
      setGovernanceError(errText(error));
    }
  }, []);

  const loadQuality = useCallback(async () => {
    setQualityError(null);
    try {
      const report = await shell.knowledgeQualityReport();
      setQuality(report);
    } catch (error) {
      setQualityError(errText(error));
    }
  }, []);

  const loadAudit = useCallback(async () => {
    setAuditError(null);
    try {
      const report = await shell.knowledgeAuditRun();
      setAudit(report);
    } catch (error) {
      setAuditError(errText(error));
    }
  }, []);

  const loadRecentUpdates = useCallback(async () => {
    setRecentUpdatesError(null);
    try {
      const entries = await shell.wikiRecentUpdates(10);
      setRecentUpdates(entries);
    } catch (error) {
      setRecentUpdatesError(errText(error));
    }
  }, []);

  const loadConsolidationFailures = useCallback(async () => {
    setConsolidationFailuresError(null);
    try {
      const summary = await shell.wikiConsolidationFailures();
      setConsolidationFailures(summary);
    } catch (error) {
      setConsolidationFailuresError(errText(error));
    }
  }, []);

  const loadStagingCount = useCallback(async () => {
    setStagingCountError(null);
    try {
      const listing = await shell.knowledgeStagingList();
      setStagingCount(listing.cards.length);
    } catch (error) {
      setStagingCountError(errText(error));
    }
  }, []);

  const loadHistory = useCallback(async (relativePath: string) => {
    setHistoryBusy(true);
    setHistoryError(null);
    try {
      const entries = await shell.wikiHistoryList(relativePath);
      setHistory(entries);
      setHistoryOpen(true);
    } catch (error) {
      setHistoryError(errText(error));
      setHistoryOpen(true);
    } finally {
      setHistoryBusy(false);
    }
  }, []);

  const refreshHubData = useCallback(async () => {
    await Promise.all([
      loadScan(),
      loadReview(),
      loadGovernance(),
      loadQuality(),
      loadAudit(),
      loadRecentUpdates(),
      loadConsolidationFailures(),
      loadStagingCount(),
    ]);
  }, [
    loadScan,
    loadReview,
    loadGovernance,
    loadQuality,
    loadAudit,
    loadRecentUpdates,
    loadConsolidationFailures,
    loadStagingCount,
  ]);

  const decideReview = useCallback(
    async (id: string, decision: "approve" | "request_changes" | "reject") => {
      setReviewBusy(true);
      setReviewError(null);
      setReviewMessage(null);
      try {
        const result = await shell.knowledgeReviewDecide(id, decision);
        const label =
          decision === "approve" ? "已通过并纳入" : decision === "reject" ? "已驳回" : "已标记需要修改";
        setReviewMessage(
          `${label}：${result.review.cards[0]?.title ?? result.review.id}` +
            (result.governance_errors.length > 0
              ? `；治理记录部分失败：${result.governance_errors.join("；")}`
              : ""),
        );
        await Promise.all([
          loadReview(),
          loadScan(),
          loadGovernance(),
          loadQuality(),
          loadAudit(),
          loadRecentUpdates(),
          loadConsolidationFailures(),
        ]);
        if (result.apply && result.apply.created.length > 0) {
          await rebuildIndex();
        }
      } catch (error) {
        setReviewError(errText(error));
      } finally {
        setReviewBusy(false);
      }
    },
    [
      loadReview,
      loadScan,
      loadGovernance,
      loadQuality,
      loadAudit,
      loadRecentUpdates,
      loadConsolidationFailures,
      rebuildIndex,
    ],
  );

  const decideReviewBatch = useCallback(
    async (ids: string[], decision: "approve" | "reject") => {
      if (ids.length === 0) return;
      setReviewBusy(true);
      setReviewError(null);
      setReviewMessage(null);
      const failures: string[] = [];
      let decided = 0;
      for (const id of ids) {
        try {
          await shell.knowledgeReviewDecide(id, decision);
          decided += 1;
        } catch (error) {
          failures.push(`${id}：${errText(error)}`);
        }
      }
      const label = decision === "approve" ? "通过" : "驳回";
      setReviewMessage(
        `批量${label} ${decided} 项` +
          (failures.length > 0 ? `；${failures.length} 项失败：${failures.join("；")}` : ""),
      );
      if (failures.length > 0) setReviewError(failures.join("；"));
      await Promise.all([
        loadReview(),
        loadScan(),
        loadGovernance(),
        loadQuality(),
        loadAudit(),
        loadRecentUpdates(),
        loadConsolidationFailures(),
      ]);
      setReviewBusy(false);
    },
    [
      loadReview,
      loadScan,
      loadGovernance,
      loadQuality,
      loadAudit,
      loadRecentUpdates,
      loadConsolidationFailures,
    ],
  );

  const resolveConflict = useCallback(
    async (subject: string, decision: "resolved" | "deferred" | "needs_more") => {
      setReviewBusy(true);
      setReviewError(null);
      try {
        await shell.knowledgeConflictResolve(subject, decision);
        setReviewMessage(
          decision === "resolved" ? "冲突已标记处理" : decision === "deferred" ? "冲突已保留待定" : "冲突已标记需要更多依据",
        );
        await loadGovernance();
      } catch (error) {
        setReviewError(errText(error));
      } finally {
        setReviewBusy(false);
      }
    },
    [loadGovernance],
  );

  const uploadRawFiles = useCallback(async () => {
    if (rawUploadBusy) return;
    setRawUploadError(null);
    setRawUploadReport(null);
    try {
      const paths = await host.pickFiles({
        title: "上传原始资料到 raw/",
        multiple: true,
      });
      if (paths.length === 0) return;
      setRawUploadBusy(true);
      const report = await shell.knowledgeRawAdmitPaths(paths);
      setRawUploadReport(report);
      await Promise.all([loadScan(), loadGovernance(), loadQuality()]);
      setHubPage("explorer");
    } catch (error) {
      setRawUploadError(errText(error));
    } finally {
      setRawUploadBusy(false);
    }
  }, [rawUploadBusy, loadScan, loadGovernance, loadQuality]);

  /** 只跳转宿主已解析出目标路径的引用；未解析/歧义/外部/附件都不提供跳转。 */
  const openIndexLink = (link: KnowledgeVaultIndexLink, fromBacklink = false) => {
    if (link.status !== "resolved" || !link.target_path) return;
    const hasAnchor = Boolean(link.anchor);
    // 回链跳到来源行，锚点是目标笔记里的位置，与来源笔记无关，不能拿来判缺失。
    const anchorMissing = !fromBacklink && hasAnchor && link.anchor_status !== "exact";
    // 反向链接要定位到来源笔记里写下这条引用的那一行，而不是目标笔记。
    const line = fromBacklink ? link.line : hasAnchor ? link.anchor_line ?? 1 : null;
    // 反向链接的目标是这条引用的来源笔记；正向链接才跳到解析出的目标。
    const path = fromBacklink ? link.source_path : link.target_path;
    const nextFocus = line ? { path, line: Math.max(1, line) } : null;
    if (path === selectedPath && note) {
      setMode("edit");
      setFocus(nextFocus);
      setFocusNotice(
        nextFocus
          ? anchorMissing
            ? "已停留在当前笔记顶部，但链接里的标题或块锚点不存在。"
            : `已定位到第 ${nextFocus.line} 行。`
          : null,
      );
      return;
    }
    void loadNote(path, { focusLine: line, anchorMissing });
  };

  // 目标笔记渲染完成后滚动到锚点行；只滚动编辑器，不选中或改动草稿。
  useEffect(() => {
    if (!focus || mode !== "edit" || focus.path !== selectedPath) return;
    const el = editorRef.current;
    if (!el) return;
    const lineHeight = Number.parseFloat(window.getComputedStyle(el).lineHeight) || 18;
    el.scrollTop = Math.max(0, (focus.line - 3) * lineHeight);
    el.focus({ preventScroll: true });
  }, [focus, mode, selectedPath]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setStatusError(null);
      try {
        const current = await shell.knowledgeVaultStatus();
        if (cancelled) return;
        setStatus(current);
        if (current.configured && !current.error) {
          await loadScan();
        }
      } catch (error) {
        if (!cancelled) setStatusError(errText(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadScan]);

  useEffect(() => {
    if (!status?.configured || status.error) return;
    void Promise.all([
      loadReview(),
      loadGovernance(),
      loadQuality(),
      loadAudit(),
      loadRecentUpdates(),
      loadConsolidationFailures(),
      loadStagingCount(),
    ]);
  }, [
    status?.configured,
    status?.error,
    loadReview,
    loadGovernance,
    loadQuality,
    loadAudit,
    loadRecentUpdates,
    loadConsolidationFailures,
    loadStagingCount,
  ]);

  // 打开页面时读取已发布快照；没有就等用户显式刷新，不在后台自动扫描。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const current = await shell.knowledgeVaultIndexStatus();
        if (!cancelled) setIndex(current);
      } catch (error) {
        if (!cancelled) setIndexError(errText(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 索引或当前笔记变化时刷新关系视图；只读当前快照，不再访问磁盘。
  useEffect(() => {
    if (!selectedPath || !index) {
      setRelations(null);
      setRelationsError(null);
      return;
    }
    let cancelled = false;
    (async () => {
      setRelationsBusy(true);
      setRelationsError(null);
      try {
        const view = await shell.knowledgeVaultNoteLinks(selectedPath);
        if (!cancelled) setRelations(view);
      } catch (error) {
        if (!cancelled) {
          setRelations(null);
          setRelationsError(errText(error));
        }
      } finally {
        if (!cancelled) setRelationsBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedPath, index]);

  /** 放弃草稿：说明写的是「恢复成磁盘版本」，所以必须回到宿主重新读取。 */
  const discardDraftToDisk = async () => {
    if (!note) return;
    const seq = loadSeq.current;
    try {
      const [loaded, doc] = await Promise.all([
        shell.knowledgeVaultReadNote(note.relative_path),
        shell.knowledgeVaultParseNote(note.relative_path),
      ]);
      if (seq !== loadSeq.current) return;
      setNote(loaded);
      setParsed(doc);
      updateDraft(loaded.content);
      setSaveError(null);
      setConflict(null);
      setSaveMessage("已放弃本次草稿，并重新读取磁盘版本；磁盘文件未改动。");
    } catch (error) {
      setSaveError(`放弃修改后重新读取失败：${errText(error)}；草稿仍保留在内存中。`);
    }
  };

  const discardDraft = () => {
    if (!note || !dirty) return;
    setConfirm({
      title: "放弃未保存的修改？",
      description: "草稿会丢弃，并重新读取磁盘上的当前版本；磁盘文件不会被改动。",
      confirmLabel: "确认放弃",
      action: () => void discardDraftToDisk(),
    });
  };

  /** 回到新建表单：始终从页面头部可达，不必先清空当前选择。 */
  const openNewForm = () => {
    loadSeq.current += 1;
    setDrawerOpen(false);
    setSelectedPath(null);
    setNote(null);
    setParsed(null);
    updateDraft("");
    setNoteBusy(false);
    setNoteError(null);
    setSaveMessage(null);
    setSaveError(null);
    setConflict(null);
    setMode("edit");
    setFocus(null);
    setFocusNotice(null);
  };

  const startNew = () => {
    if (dirty) {
      setConfirm({
        title: "新建笔记？",
        description: "当前笔记有未保存的修改。新建会丢弃这些修改，但不会改动磁盘文件。",
        confirmLabel: "新建并丢弃",
        action: openNewForm,
      });
      return;
    }
    openNewForm();
  };

  const saveNote = async () => {
    if (!note || !dirty || saveBusy) return;
    const editingPath = note.relative_path;
    const submitted = draft;
    const seq = loadSeq.current;
    setSaveBusy(true);
    setSaveError(null);
    setConflict(null);
    setSaveMessage(null);
    try {
      const outcome: KnowledgeVaultSaveOutcome = await shell.knowledgeVaultSaveNote(
        editingPath,
        submitted,
        note.sha256,
      );
      const [loaded, doc] = await Promise.all([
        shell.knowledgeVaultReadNote(editingPath),
        shell.knowledgeVaultParseNote(editingPath),
      ]);
      // 保存期间若已切到别的笔记，不能把旧笔记的结果写回当前页面。
      if (seq !== loadSeq.current) return;
      setNote(loaded);
      setParsed(doc);
      // 保存请求发出后仍可能收到新的输入（例如键盘事件已在队列里）。只有草稿仍是
      // 提交的那一份时才用落盘内容替换；否则保留更新的草稿，并明确说明磁盘版本。
      const replaced = draftRef.current === submitted;
      if (replaced) updateDraft(loaded.content);
      setSaveMessage(
        replaced
          ? `已保存 ${outcome.relative_path}（${outcome.bytes} 字节，sha256 ${outcome.sha256.slice(0, 12)}…）；` +
              "下方内容来自宿主保存后的重新读取。"
          : `已保存提交时的版本 ${outcome.relative_path}；保存期间又有新的输入，已保留在草稿里，尚未落盘。`,
      );
      await loadScan();
    } catch (error) {
      const message = errText(error);
      if (message.includes("[conflict]")) {
        setConflict(message);
        setSaveError("未写入：文件已被外部修改。当前草稿仍在内存中，磁盘文件没有被覆盖。");
      } else {
        setSaveError(`未写入：${message}`);
      }
    } finally {
      setSaveBusy(false);
    }
  };

  const rereadExternal = async () => {
    if (!note || rereadBusy) return;
    setConfirm({
      title: "重新读取外部版本？",
      description: "磁盘上的外部版本会替换当前草稿；磁盘文件不会被改动。",
      confirmLabel: "重新读取",
      action: () => void applyExternalReread(),
    });
  };

  const applyExternalReread = async () => {
    if (!note || rereadBusy) return;
    setRereadBusy(true);
    setSaveError(null);
    setConflict(null);
    try {
      const [loaded, doc] = await Promise.all([
        shell.knowledgeVaultReadNote(note.relative_path),
        shell.knowledgeVaultParseNote(note.relative_path),
      ]);
      setNote(loaded);
      setParsed(doc);
      updateDraft(loaded.content);
      setSaveMessage("已重新读取磁盘版本；当前内容来自宿主读取结果。");
      await loadScan();
    } catch (error) {
      setSaveError(`重新读取失败：${errText(error)}`);
    } finally {
      setRereadBusy(false);
    }
  };

  const createNote = async () => {
    if (newBusy) return;
    const relativePath = newPath.trim();
    if (!relativePath) {
      setNewError("请填写知识库内的 Markdown 相对路径，例如 笔记/新想法.md。");
      return;
    }
    if (dirty) {
      setConfirm({
        title: "新建并打开这篇笔记？",
        description: "当前笔记有未保存的修改。新建并切换会丢弃这些修改，但不会改动磁盘文件。",
        confirmLabel: "新建并丢弃",
        action: () => void createNoteNow(relativePath),
      });
      return;
    }
    await createNoteNow(relativePath);
  };

  const createNoteNow = async (relativePath: string) => {
    if (newBusy) return;
    setNewBusy(true);
    setNewError(null);
    setNewMessage(null);
    try {
      const created = await shell.knowledgeVaultCreateNote(relativePath, newContent);
      setNewPath("");
      setNewContent("");
      setNewMessage(`已新建 ${created.relative_path}；内容来自宿主返回。`);
      await loadScan();
      await loadNote(created.relative_path, { force: true });
      // loadNote 会清空保存提示；新建结果必须继续可见，不能静默消失。
      setSaveMessage(`已新建 ${created.relative_path}；内容来自宿主返回。`);
    } catch (error) {
      setNewError(`新建失败：${errText(error)}`);
    } finally {
      setNewBusy(false);
    }
  };

  const openAttachment = async (file: KnowledgeVaultFile) => {
    if (attachmentBusy) return;
    setAttachmentBusy(file.relative_path);
    setAttachmentMessage(null);
    setAttachmentError(null);
    try {
      const opened = await shell.knowledgeVaultOpenAttachment(file.relative_path);
      setAttachmentMessage(`已交给系统处理程序：${opened}`);
    } catch (error) {
      setAttachmentError(`打开失败：${errText(error)}`);
    } finally {
      setAttachmentBusy(null);
    }
  };

  const openHistory = async () => {
    if (!selectedPath || historyBusy) return;
    await loadHistory(selectedPath);
  };

  /**
   * Explorer 演进视图的回滚入口。确认框仍由本页统一渲染；成功后的扫描、
   * 索引刷新与当前笔记重读在这里完成，时间线刷新交给调用方。
   */
  const requestEvolutionRollback = useCallback(
    (
      relativePath: string,
      row: HistoryTimelineRow,
      handlers: { onDone: (message: string) => void; onCancel: () => void },
    ) => {
      setConfirm({
        title: `回滚到 ${row.shortSha}？`,
        description:
          `将 ${relativePath} 恢复为这次操作后的历史版本 ${row.shortSha}。` +
          `${row.diffSummary ? `变更摘要：${row.diffSummary}。` : ""}` +
          "当前内容会先存档为历史快照，回滚后刷新扫描与索引。" +
          (dirty && relativePath === selectedPath
            ? " 当前未保存草稿会丢弃，磁盘上的当前版本不会丢失。"
            : ""),
        confirmLabel: "回滚到此版本",
        onCancel: handlers.onCancel,
        action: () => {
          void (async () => {
            try {
              const result = await shell.wikiRollback(relativePath, row.targetSha);
              await Promise.all([loadScan(), rebuildIndex()]);
              // 用户可能在回滚请求期间切走：只重读仍然选中的那篇，避免把选择拉回去。
              if (relativePath === selectedPathRef.current) {
                await loadNote(relativePath, { force: true });
              }
              const indexText = result.index_refreshed
                ? result.index_issue
                  ? `索引刷新警告：${result.index_issue}`
                  : "索引已刷新"
                : "索引刷新失败，请手动重建";
              handlers.onDone(`已回滚 ${result.path} 到 ${row.shortSha}；${indexText}。`);
            } catch (error) {
              handlers.onDone(`回滚失败：${errText(error)}`);
            }
          })();
        },
      });
    },
    [dirty, selectedPath, loadScan, rebuildIndex, loadNote],
  );

  const historyTimeline = useMemo(
    () => buildHistoryTimeline(history, note?.sha256 ?? ""),
    [history, note?.sha256],
  );
  const wikiTypeByPath = useMemo(
    () =>
      new Map(
        (index?.notes ?? []).map((note) => [
          note.relative_path,
          note.wiki_type || wikiTypeFromPath(note.relative_path),
        ]),
      ),
    [index],
  );
  const historyAvailable = Boolean(
    selectedPath && (wikiTypeByPath.get(selectedPath) || wikiTypeFromPath(selectedPath)),
  );
  const conflicts = useMemo(
    () => buildKnowledgeConflicts(scan, index, reviewDecisions),
    [scan, index, reviewDecisions],
  );
  const governanceWork = useMemo(
    () =>
      classifyWork({
        items: reviewItems,
        conflicts,
        failures: consolidationFailures,
        staging: [],
        audit,
        expired: quality?.expired ?? [],
        recentUpdates,
        governance: reviewDecisions,
      }),
    [reviewItems, conflicts, consolidationFailures, audit, quality, recentUpdates, reviewDecisions],
  );
  const governanceDataError = [
    qualityError,
    auditError,
    recentUpdatesError,
    consolidationFailuresError,
    governanceError,
    stagingCountError,
  ]
    .filter((value): value is string => Boolean(value))
    .join("；");
  const skippedCount = scan
    ? scan.stats.skipped_hidden +
      scan.stats.skipped_excluded +
      scan.stats.skipped_symlink +
      scan.stats.skipped_non_file +
      scan.stats.skipped_depth
    : 0;

  const navSections = [
    { id: "explorer", label: "资料库", icon: "search" },
    { id: "governance", label: "维护", icon: "shield-check" },
  ] as const;
  const activeSection = graphOpen
    ? "governance"
    : hubPage === "governance"
      ? "governance"
      : "explorer";
  const selectSection = (section: (typeof navSections)[number]["id"]) => {
    setGraphOpen(false);
    if (section === "explorer") setHubPage("explorer");
    if (section === "governance") setHubPage("governance");
  };

  return (
    <main
      className="mx-auto w-full max-w-[1320px] flex-1 min-h-0 flex gap-2.5 px-6 md:pl-28 md:pr-10 pb-5"
      data-testid="knowledge-vault-page"
    >
      <aside
        className="hidden md:flex w-14 flex-none self-start flex-col gap-1 rounded-[16px] bg-[color:var(--od-neu-surface)] p-1.5 shadow-[var(--od-neu-raise-1)]"
        aria-label="知识库导航"
        data-testid="knowledge-nav-rail"
      >
        {navSections.map((item) => {
          const active = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={
                "flex w-11 flex-col items-center gap-0.5 rounded-lg px-1 py-2 text-[9.5px] transition-colors " +
                (active
                  ? "bg-[color:var(--od-neu-accent-soft)] text-[color:var(--od-neu-accent-ink)]"
                  : "text-[color:var(--od-neu-ink-3)] hover:text-primary")
              }
              onClick={() => selectSection(item.id)}
              aria-current={active ? "page" : undefined}
              title={item.label}
              data-testid={`knowledge-nav-${item.id}`}
            >
              <Icon name={item.icon} className="h-4 w-4" />
              <span className="w-full truncate text-center">{item.label}</span>
            </button>
          );
        })}
      </aside>
      <div className="flex-1 min-w-0 min-h-0 flex flex-col gap-2.5">
      <header className="flex-none rounded-[16px] bg-[color:var(--od-neu-surface)] px-5 py-3.5 shadow-[var(--od-neu-raise-1)]">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-baseline gap-2.5">
            <h1 className="font-headline-md text-[22px] font-bold text-[color:var(--od-neu-ink)]">知识库</h1>
            {status?.configured && !status.error && scan ? (
              <span className="text-[11.5px] text-outline" data-testid="vault-root-status">
                {scan.stats.notes} 篇笔记
                {scan.stats.attachments > 0 ? ` · ${scan.stats.attachments} 个附件` : ""}
                {" · AI 对话与写作自动调阅"}
              </span>
            ) : status?.configured && status.error ? (
              <span className="text-[11.5px] text-error" data-testid="vault-root-status">
                目录不可用：{status.error}
              </span>
            ) : status !== null ? (
              <span className="text-[11.5px] text-outline" data-testid="vault-root-status">
                未设置目录
              </span>
            ) : null}
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {contextMessage ? (
              <span
                className="mono max-w-[260px] truncate text-[10px] text-primary"
                role="status"
                data-testid="vault-ai-scope-message"
              >
                {contextMessage}
              </span>
            ) : null}
            <button
              className="rounded-lg border border-outline-variant/60 px-3 py-1.5 text-[11.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
              onClick={() => setQuickDropOpen((v) => !v)}
              disabled={quickDropBusy || !status?.configured || !!status?.error}
              data-testid="vault-quick-drop-toggle"
            >
              {quickDropOpen ? "收起投递" : "+ 贴文字/链接"}
            </button>
            <button
              className="rounded-lg border border-outline-variant/60 px-3 py-1.5 text-[11.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
              onClick={() => void uploadRawFiles()}
              disabled={rawUploadBusy || !status?.configured || !!status?.error}
              data-testid="vault-raw-upload"
            >
              {rawUploadBusy ? "上传中…" : "上传文件"}
            </button>
            {status?.configured && !status?.error ? (
              <KnowledgeIngestPanel
                reviewItems={reviewItems}
                openSignal={ingestOpenSignal}
                onApplied={() => {
                  void loadScan();
                  void loadReview();
                  void loadGovernance();
                }}
              />
            ) : null}
            {hubPage === "explorer" ? (
              <button
                className="rounded-lg px-2.5 py-1.5 text-[11.5px] text-on-surface-variant hover:text-primary disabled:opacity-45"
                onClick={startNew}
                disabled={!status?.configured || !!status?.error}
                data-testid="vault-new-start"
              >
                新建笔记
              </button>
            ) : null}
            <button
              className="rounded-lg px-2.5 py-1.5 text-[11.5px] text-on-surface-variant hover:text-primary"
              onClick={onOpenSettings}
            >
              设置
            </button>
          </div>
        </div>
        <div className="mt-2 flex gap-1 md:hidden" role="tablist" aria-label="知识库页面">
          {navSections.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={item.label}
                className={
                  "flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[10.5px] " +
                  (active
                    ? "bg-[color:var(--od-neu-accent-soft)] text-[color:var(--od-neu-accent-ink)]"
                    : "text-[color:var(--od-neu-ink-2)]")
                }
                onClick={() => selectSection(item.id)}
                data-testid={`knowledge-nav-mobile-${item.id}`}
              >
                <Icon name={item.icon} className="h-3.5 w-3.5" />
                {item.label}
                {item.id === "governance" && governanceWork.manual.length > 0 ? (
                  <span className="rounded-full bg-amber-100 px-1.5 mono text-[9px] text-amber-800">
                    {governanceWork.manual.length}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        {statusError ? (
          <p className="mt-2 text-[11.5px] text-error" role="alert">
            无法读取知识库状态：{statusError}
          </p>
        ) : null}
        {scanError ? (
          <p className="mt-2 text-[11.5px] text-error" role="alert">
            扫描失败：{scanError}
          </p>
        ) : null}
        {quickDropOpen ? (
          <div
            className="mt-2 rounded-xl bg-surface-container-low p-3 text-[11.5px] space-y-2 ring-1 ring-outline-variant/40"
            data-testid="vault-quick-drop-box"
          >
            <input
              type="text"
              value={quickDropTitle}
              onChange={(e) => setQuickDropTitle(e.target.value)}
              placeholder="标题（可选，留空自动提取）"
              className="w-full rounded-lg border border-outline-variant/50 bg-white px-2.5 py-1.5 text-[11.5px] text-on-surface focus:outline-none focus:ring-1 focus:ring-primary/30"
            />
            <textarea
              rows={3}
              value={quickDropInput}
              onChange={(e) => setQuickDropInput(e.target.value)}
              placeholder="直接粘贴文章正文、工作总结、灵感，或粘贴一个 https:// 网页链接（自动抓正文投递到 raw/）…"
              className="w-full rounded-lg border border-outline-variant/50 bg-white px-2.5 py-1.5 text-[11.5px] leading-relaxed text-on-surface focus:outline-none focus:ring-1 focus:ring-primary/30"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-lg px-2.5 py-1 text-[11px] text-outline hover:text-on-surface"
                onClick={() => setQuickDropOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                disabled={quickDropBusy || !quickDropInput.trim()}
                onClick={() => {
                  const raw = quickDropInput.trim();
                  if (!raw || quickDropBusy) return;
                  void (async () => {
                    setQuickDropBusy(true);
                    setRawUploadError(null);
                    setRawUploadReport(null);
                    try {
                      let title = quickDropTitle.trim();
                      let markdown = raw;
                      if (/^https?:\/\/\S+$/i.test(raw)) {
                        const page = await shell.writingWebExtract(raw);
                        const text = page.text?.trim() || "";
                        if (!text) throw new Error("该网页未能提取出正文，请直接复制正文粘贴。");
                        title = title || page.title?.trim() || raw.replace(/^https?:\/\//i, "").slice(0, 40);
                        markdown = `---\nsource_url: ${raw}\ncaptured_at: ${new Date().toISOString().slice(0, 10)}\n---\n\n# ${title}\n\n${text}\n`;
                      } else {
                        const firstLine = raw.split("\n").find((line) => line.trim())?.trim() || "快速投递笔记";
                        title = title || firstLine.replace(/^#+\s*/, "").slice(0, 40);
                        if (!raw.startsWith("#")) {
                          markdown = `# ${title}\n\n${raw}\n`;
                        }
                      }
                      const safeName =
                        title
                          .replace(/[\\/:*?"<>|\r\n]+/g, "-")
                          .replace(/\s+/g, "-")
                          .replace(/^-+|-+$/g, "")
                          .slice(0, 60) || `note-${Date.now()}`;
                      const bytes = Array.from(new TextEncoder().encode(markdown));
                      const report = await shell.knowledgeRawAdmit([{ name: `${safeName}.md`, bytes }]);
                      setRawUploadReport(report);
                      setQuickDropTitle("");
                      setQuickDropInput("");
                      setQuickDropOpen(false);
                      void loadScan();
                      void loadGovernance();
                    } catch (e) {
                      setRawUploadError(e instanceof Error ? e.message : String(e));
                    } finally {
                      setQuickDropBusy(false);
                    }
                  })();
                }}
                className="rounded-lg bg-primary px-3 py-1 text-[11px] text-on-primary disabled:opacity-50"
                data-testid="vault-quick-drop-submit"
              >
                {quickDropBusy ? "投递中…" : "投递到知识库"}
              </button>
            </div>
          </div>
        ) : null}
        {rawUploadError ? (
          <p className="mt-2 text-[11.5px] text-error" role="alert" data-testid="raw-upload-error">
            上传失败：{rawUploadError}
          </p>
        ) : null}
        {rawUploadReport ? (
          <div className="mt-2 rounded-xl bg-surface-container-low px-3 py-2 text-[10.5px] leading-relaxed text-on-surface-variant" data-testid="raw-upload-report">
            <p>
              raw 准入：新增 {rawUploadReport.admitted.length} 份；拒绝 {rawUploadReport.rejected.length} 份；索引
              {rawUploadReport.index_updated ? "已更新" : "未更新"}。
            </p>
            <p className="text-outline">
              已投递到 raw/；点下方按钮即可让 AI 自动整理分类并直接入库。
            </p>
            <p className="mt-1">
              <button
                type="button"
                data-testid="raw-upload-goto-ingest"
                className="rounded-md bg-primary px-2.5 py-0.5 text-[10.5px] text-on-primary"
                onClick={() => {
                  setGraphOpen(false);
                  setIngestOpenSignal((value) => value + 1);
                }}
              >
                去 AI 整理
              </button>
            </p>
            {rawUploadReport.admitted.slice(0, 5).map((file) => (
              <p key={file.relative_path} className="truncate text-primary">✓ {file.relative_path} · {file.bytes} 字节</p>
            ))}
            {rawUploadReport.rejected.slice(0, 5).map((item) => (
              <p key={item.relative_path} className="text-error">× {item.relative_path}：{item.reason}</p>
            ))}
            {rawUploadReport.errors.map((error) => (
              <p key={error} className="text-error">× {error}</p>
            ))}
          </div>
        ) : null}
        {attachmentMessage || attachmentError ? (
          <p
            className={"mt-2 text-[11px] " + (attachmentError ? "text-error" : "text-on-surface-variant")}
            role={attachmentError ? "alert" : "status"}
            data-testid="attachment-open-message"
          >
            {attachmentError ?? attachmentMessage}
          </p>
        ) : null}
      </header>

      {status && !status.configured ? (
        <section
          className="flex-1 min-h-0 flex items-center justify-center"
          role="note"
          aria-label="未设置知识库目录：去设置选择目录"
          data-testid="vault-unset-hint"
        >
          <div className="max-w-lg rounded-2xl bg-white/85 border border-white/90 px-6 py-8 text-center shadow-[0_8px_28px_-12px_rgba(15,23,42,0.12)]">
            <p className="text-[14px] font-semibold text-on-surface">还没有选择知识库目录</p>
            <p className="mt-2 text-[12px] leading-relaxed text-on-surface-variant">
              知识库使用一个已有的 Markdown 或 Obsidian 目录。OmniDesk 只读取笔记正文，
              不会创建、移动或删除其中的文件。
            </p>
            <button
              className="mt-4 rounded-lg bg-primary px-4 py-2 text-[12px] text-on-primary"
              onClick={onOpenSettings}
            >
              去设置选择目录
            </button>
          </div>
        </section>
      ) : status?.configured && status.error ? (
        <section className="flex-1 min-h-0 flex items-center justify-center">
          <div className="max-w-lg rounded-2xl bg-white/85 border border-white/90 px-6 py-8 text-center shadow-[0_8px_28px_-12px_rgba(15,23,42,0.12)]">
            <p className="text-[14px] font-semibold text-on-surface">知识库目录不可用</p>
            <p className="mt-2 text-[12px] leading-relaxed text-error">{status.error}</p>
            <p className="mt-2 text-[11.5px] text-on-surface-variant">
              请到设置页重新选择目录；这里不会访问该路径或改动任何文件。
            </p>
            <button className="mt-4 rounded-lg bg-primary px-4 py-2 text-[12px] text-on-primary" onClick={onOpenSettings}>
              去设置
            </button>
          </div>
        </section>
      ) : status?.configured ? (
        graphOpen ? (
          <section className="flex-1 min-h-0 flex flex-col gap-2" data-testid="knowledge-graph-view">
            <div className="flex items-center gap-2 rounded-xl bg-white/75 px-3 py-2">
              <p className="text-[11.5px] text-on-surface-variant">知识关联索引图 · 只读</p>
              <button
                type="button"
                className="ml-auto rounded-lg border border-outline-variant/60 px-3 py-1.5 text-[11px] text-on-surface-variant hover:border-primary hover:text-primary"
                onClick={() => setGraphOpen(false)}
                data-testid="graph-back-overview"
              >
                返回维护页
              </button>
            </div>
            <div className="min-h-0 flex-1">
              <KnowledgeGraphView
                index={index}
                selectedPath={selectedPath}
                indexBusy={indexBusy}
                indexError={indexError}
                onRequestIndex={() => void rebuildIndex()}
                onOpenNote={(relativePath) => {
                  setGraphOpen(false);
                  setHubPage("explorer");
                  void loadNote(relativePath, { openDrawer: true });
                }}
              />
            </div>
          </section>
        ) : hubPage === "governance" ? (
          <div className="flex-1 min-h-0 flex flex-col gap-2.5 overflow-y-auto">
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-surface-container-low/80 px-3.5 py-2.5 text-[11px] text-on-surface-variant ring-1 ring-outline-variant/30">
              <span className="text-outline">本地仓库（兼容 Obsidian）</span>
              <span className="mono break-all text-on-surface">
                {status?.root ?? "未设置"}
              </span>
              {scan ? (
                <span className="text-outline">
                  · {scan.stats.files} 文件 · {formatBytes(scan.stats.total_bytes)}
                  {skippedCount > 0 ? ` · 跳过 ${skippedCount}` : ""}
                </span>
              ) : null}
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  className="rounded-lg border border-outline-variant/60 px-2.5 py-1 text-[11px] text-on-surface hover:border-primary hover:text-primary"
                  onClick={() => setGraphOpen(true)}
                  data-testid="vault-open-graph"
                >
                  查看关系图谱
                </button>
                <button
                  type="button"
                  className="rounded-lg border border-outline-variant/60 px-2.5 py-1 text-[11px] text-on-surface hover:border-primary hover:text-primary"
                  disabled={indexBusy}
                  onClick={() => void rebuildIndex()}
                >
                  {indexBusy ? "重建中…" : "重建索引"}
                </button>
              </div>
            </div>
            <div ref={stagingRef} className="shrink-0">
              <KnowledgeStagingInbox
                onChanged={() => {
                  void loadScan();
                  void loadReview();
                  void loadGovernance();
                  void loadStagingCount();
                }}
              />
            </div>
            <KnowledgeGovernance
              work={governanceWork}
              items={reviewItems}
              conflicts={conflicts}
              failures={consolidationFailures}
              stagingCount={stagingCount}
              busy={reviewBusy}
              error={reviewError}
              message={reviewMessage}
              dataError={governanceDataError || null}
              reviewBroken={reviewBroken}
              onDecide={decideReview}
              onBatchDecide={decideReviewBatch}
              onResolveConflict={resolveConflict}
              onRefresh={() => void refreshHubData()}
              onOpenStaging={() => stagingRef.current?.scrollIntoView({ block: "nearest" })}
              onNavigateKnowledge={() => onNavigate?.("knowledge")}
              onLocateKnowledge={locateFromGovernance}
            />
            <details className="rounded-xl bg-surface-container-low/60 px-3.5 py-2.5 ring-1 ring-outline-variant/30">
              <summary className="cursor-pointer text-[11.5px] font-medium text-on-surface-variant">
                知识库全景统计与质量体检（低频折叠）
              </summary>
              <div className="mt-3">
                <KnowledgeOverview
                  scan={scan}
                  index={index}
                  reviewItems={reviewItems}
                  conflicts={conflicts}
                  quality={quality}
                  qualityError={qualityError}
                  audit={audit}
                  auditError={auditError}
                  recentUpdates={recentUpdates}
                  recentUpdatesError={recentUpdatesError}
                  consolidationFailures={consolidationFailures}
                  consolidationFailuresError={consolidationFailuresError}
                  loadingError={governanceError}
                  indexBusy={indexBusy}
                  scanBusy={scanBusy}
                  onOpenReview={() => setHubPage("governance")}
                  onOpenAsset={(path) => {
                    setHubPage("explorer");
                    const file = scan?.files.find((entry) => entry.relative_path === path);
                    if (file && file.kind === "attachment") {
                      void openAttachment(file);
                    } else {
                      void loadNote(path, { openDrawer: true });
                    }
                  }}
                  onOpenGraph={() => setGraphOpen(true)}
                  onRebuildIndex={() => void rebuildIndex()}
                  onRefresh={() => void refreshHubData()}
                />
              </div>
            </details>
          </div>
        ) : (
          <KnowledgeExplorer
            scan={scan}
            scanBusy={scanBusy}
            scanError={scanError}
            index={index}
            indexBusy={indexBusy}
            indexError={indexError}
            audit={audit}
            auditError={auditError}
            selectedPath={selectedPath}
            note={note}
            noteError={noteError}
            attachmentBusy={attachmentBusy}
            newNotePath={newPath}
            newNoteContent={newContent}
            newNoteBusy={newBusy}
            newNoteError={newError}
            newNoteMessage={newMessage}
            onSelectPath={(path) => {
              if (path === selectedPath) return;
              void loadNote(path);
            }}
            onOpenDetail={(path, options) =>
              void openExplorerDetail(path, options)
            }
            onRefreshScan={() => void loadScan()}
            onRebuildIndex={() => void rebuildIndex()}
            onOpenAttachment={(file) => void openAttachment(file)}
            onSetAiScope={setSelectedNoteAsAiScope}
            onNewNotePathChange={setNewPath}
            onNewNoteContentChange={setNewContent}
            onCreateNote={() => void createNote()}
            onRollbackVersion={requestEvolutionRollback}
          />
        )
      ) : (
        <section className="flex-1 min-h-0 flex items-center justify-center">
          <p className="text-[11.5px] text-outline">正在读取知识库设置…</p>
        </section>
      )}

      <NoteEditorDrawer
        open={drawerOpen}
        relativePath={selectedPath}
        note={note}
        parsed={parsed}
        draft={draft}
        mode={mode}
        dirty={dirty}
        noteBusy={noteBusy}
        noteError={noteError}
        saveBusy={saveBusy}
        saveMessage={saveMessage}
        saveError={saveError}
        conflict={conflict}
        rereadBusy={rereadBusy}
        historyOpen={historyOpen}
        historyTimeline={historyTimeline}
        historyBusy={historyBusy}
        historyError={historyError}
        historyMessage={historyMessage}
        historyAvailable={historyAvailable}
        relations={relations}
        relationsBusy={relationsBusy}
        relationsError={relationsError}
        focusNotice={focusNotice}
        editorRef={editorRef}
        onClose={requestCloseDrawer}
        onModeChange={setMode}
        onDraftChange={updateDraft}
        onSave={() => void saveNote()}
        onDiscard={discardDraft}
        onRereadExternal={() => void rereadExternal()}
        onHistory={() => void openHistory()}
        onCloseHistory={() => setHistoryOpen(false)}
        onOpenLink={openIndexLink}
        onSetAiScope={setSelectedNoteAsAiScope}
      />

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ""}
        description={confirm?.description ?? ""}
        confirmLabel={confirm?.confirmLabel ?? "继续"}
        onCancel={() => {
          const cancel = confirm?.onCancel;
          setConfirm(null);
          cancel?.();
        }}
        onConfirm={() => {
          const action = confirm?.action;
          setConfirm(null);
          action?.();
        }}
        testId="vault-confirm"
      />
      </div>
    </main>
  );
}
