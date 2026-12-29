import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  host,
  habits,
  invalidateEngineFactsCache,
  onTaskEvent,
  shell,
} from "../api";
import {
  listThreadsByTag,
  type ChatMessage,
  type ForkOrigin,
  type SceneThread,
} from "../sceneThreads";
import {
  ATTACHMENT_MAX_FILES,
  attachmentScanText,
  checkAttachments,
  composeWithAttachments,
  type AttachmentInput,
} from "../attachmentPrompt";
import { composeConversationPrompt } from "../conversationPrompt";
import { injectHabits, recordHabitInjection } from "../habitInjection";
import {
  buildKnowledgeContext,
  citationsFromHits,
  classifyQueryMode,
  detectKnowledgeIntent,
  filterKnowledgeHits,
  KNOWLEDGE_MAX_CARDS,
  knowledgeContextFor,
  knowledgeNoticeText,
  knowledgeSearchKeyword,
  knowledgeTierNoticeText,
  type KnowledgeCitation,
} from "../knowledgeRetrieval";
import { HomeChatComposer } from "./HomeChatComposer";
import { HomeChatMessages } from "./HomeChatMessages";
import { currentEngineSubmitDecision } from "../engineAdmission";
import { verdictDisplayText } from "../workRecordVerdict";
import {
  describeEngineCancelOutcome,
  engineCancelButtonState,
  runEngineCancelRequest,
} from "../engineCancelModel";
import {
  TERMINAL_STATES,
  type ApprovalRequest,
  type AdmissionFacts,
  type CancelOutcome,
  type KnowledgeVaultNote,
  type QuestionAnswerItem,
  type QuestionRequest,
  type ReferenceCandidate,
  type ReferenceRoot,
  type TaskState,
  type TaskStatus,
  type WritingTask,
} from "../types";

import {
  enabledCategories,
  STATE_LABEL,
} from "./HomeChatTimeline";
const WRITING_ACTIVE_KEY = "omnidesk.writing.active.v1";
const WRITING_PENDING_SOURCE_KEY = "omnidesk.writing.pending-source.v1";

/** 首页写作场景带入的对话只保留可见消息，并沿用写作页的最近十轮与来源首行约定。 */
function homeThreadSourceText(thread: SceneThread): string {
  const messages = thread.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .filter((message) => message.text.trim().length > 0);
  const firstUser = messages.find((message) => message.role === "user");
  const recent = messages.slice(-10);
  if (firstUser && !recent.includes(firstUser)) recent.unshift(firstUser);
  const lines = recent.map((message) => {
    const limit = message.role === "user" ? 600 : 900;
    const body = message.text.trim();
    const clipped = body.length > limit ? body.slice(0, limit) + "…" : body;
    return (message.role === "user" ? "【我】" : "【AI】") + " " + clipped;
  });
  return ("来源：对话《" + thread.title + "》\n对话主题：" + thread.title + "\n\n" + lines.join("\n\n")).slice(0, 6000);
}
import { Icon } from "../components/Icon";
import { StatusToast, type StatusToastMessage, type StatusToastTone } from "./StatusToast";
import {
  addUnknownChunk,
  appendThoughtDelta,
  appendToolActivity,
} from "./timelineModel";
import { SCENES, isSceneKey } from "../scenes";
import type { EngineModelCatalog, ModelRouteListing } from "../types";
import { useChatInputFocus } from "./SceneScaffold";
import type { Scene } from "./Dock";
import {
  workIntentDisplayText,
  type WorkIntentEffortEvidence,
} from "../workIntentDecision";
import {
  effortEvidenceFromLoaded,
  effortLabelFor,
  gatedReasoningEffort,
  resolveModelEffortDeclaration,
} from "../modelEffortEvidence";

/** OD-GROW-301 G6：提交前读生效习惯卡并注入提示词；读取失败不阻塞对话。 */
async function withHabitInjection(promptText: string, scene: string): Promise<string> {
  try {
    const applied = injectHabits(promptText, (await habits.active()).items, scene);
    recordHabitInjection(applied.injected);
    if (applied.injected.length > 0) {
      // G6 统计落盘：追加失败不影响本轮提交。
      habits.appendStatInject(applied.injected).catch((error: unknown) => {
        console.warn("习惯注入统计未写入宿主：", error);
      });
    }
    return applied.prompt;
  } catch (error) {
    console.warn("习惯卡读取失败，本轮不注入：", error);
    return promptText;
  }
}

/**
 * 首页 AI 对话（OD-ARCH-026）—— 首页的主要工作入口。
 *
 * 与 UI v2 候选实现的关键差别：这里**不再**用一个恒为 false 的前端常量把提交永久关闭，
 * 而是以宿主报告的准入事实为准（`engine_admission_status`）：
 *   * 宿主在任务提交时强制执行权限判定；首次使用严格关闭，用户可在设置中逐项开启；
 *   * 界面只显示宿主回报的真实类别与已开启项，不自行复制一套会与宿主不一致的开关；
 *   * 未开启时提交按钮关闭并说明原因，不把本地文案伪装成模型输出。
 *
 * 诚实性约束：
 *   * 助手输出一律标注为「模型输出 · 未复核」；
 *   * 状态轮询与结果读取失败都有可见、有界的结果，不静默、不无限「生成中」；
 *   * 本入口只承载公开或合成内容；案件、线索与未公开调查信息不得输入。
 */
/**
 * 对话开场预设（OD-ARCH-031 Part B）：三场景不再是向导表单，而是**带进对话的规则**。
 */
export interface ChatPreset {
  key: string;
  label: string;
  /** 来自可编辑流程包的场景规则；缺省时由提示词组装回落内置默认。 */
  rules: string | null;
  /** 期望输出章节（每行一个）。 */
  sections: string | null;
  /** Profile 规则资产里的写作铁律；null/空 = 不输出该段（OD-ARCH-068）。 */
  writingRules?: string[] | null;
  /** 场景默认思考档；用户手动选档优先，且只在引擎空闲时应用。 */
  thinking?: string | null;
  /** 是否真的加载到 Profile 规则资产（false/undefined = 纯净底座）。 */
  rulesLoaded?: boolean;
  /** 场景绑定的 Skill 清单（OD-ARCH-082 S4 注入链路）。 */
  skills?: Array<{ id: string; content: string }> | null;
  /**
   * 按流程分开的绑定（OD-ARCH-108）。
   *
   * 同一场景可以有一条以上流程：工作记录既有随手记也有周报，两份底线技能不同。
   * 意图在提交时才判定，所以 preset 把两组都带出来，由提示词组装按 mode 各取一组；
   * 缺省（未提供或该流程没有单独配置）时回落到 skills。
   */
  skillsByFlow?: {
    note?: Array<{ id: string; content: string }> | null;
    report?: Array<{ id: string; content: string }> | null;
    summary?: Array<{ id: string; content: string }> | null;
    periodReview?: Array<{ id: string; content: string }> | null;
  } | null;
  /** 知识检索流程的专用绑定（OD-ARCH-174 A2），不混入场景级绑定。 */
  knowledgeSkills?: Array<{ id: string; content: string }> | null;
}

/** 重放进下一轮提示的上文上限（字符）。超出时保留最近的部分。 */

/** 对话滚动区是否已经贴近底部。用于决定是否显示「跳到最新」箭头。 */
function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 48;
}

const CATEGORY_LABEL: Record<string, string> = {
  local: "本机",
  private: "内网/私有",
  public: "外部",
  unknown: "未知",
};

/** 轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 300;
/** 连续失败多少次后停止自动轮询，避免界面永久停在「生成中」。 */
const MAX_POLL_FAILURES = 5;
/** 终态后读取结果的重试次数。 */
const RESULT_RETRIES = 3;
/** OD-SYS-703：任务结束后静默多久再提示「引擎闲置中」，避免刚完成就打扰。 */
const ENGINE_IDLE_HINT_DELAY_MS = 30_000;
/** OD-SYS-703：提示出现后多久核对一次引擎是否仍在运行（只提示，不自动停止）。 */
const ENGINE_IDLE_RECHECK_MS = 60_000;

type AdmissionState = "checking" | "ready" | "blocked";

let seq = 0;
// 开发版热重载会重置模块级 seq；用时间前缀避免新消息与旧档案里的 m1/m2 撞 key。
const nextId = () => `m${Date.now().toString(36)}-${++seq}`;

/** 旧档案里可能已有重复 id（历史热重载累积）；载入时只给重复项换新 key。 */
function normalizeLoadedMessages(messages: ChatMessage[]): ChatMessage[] {
  const seen = new Set<string>();
  const stamp = Date.now().toString(36);
  return messages.map((message, index) => {
    if (message.id && !seen.has(message.id)) {
      seen.add(message.id);
      return message;
    }
    const id = `load-${stamp}-${index}`;
    seen.add(id);
    return { ...message, id };
  });
}

export interface HomeChatProps {
  onNavigate: (scene: Scene) => void;
  /**
   * 分支到新对话（OD-ARCH-079）：引擎侧已用 DSH 原生 session/fork 建好子会话，
   * 回调只负责把截至切点的消息带到新线程，并保存子会话号。
   * 第三个参数是分支来源（父会话号 + 切点序号），供新对话顶部显示「本对话由分支创建」。
   */
  onBranchNewThread?: (
    messages: ChatMessage[],
    childSessionId: string,
    origin: ForkOrigin,
  ) => void;
  /**
   * 场景选择（OD-ARCH-057）：首页是唯一的对话入口，场景在这里选。
   * 传入即显示场景 chip；选项由 Profile 声明联动（隐藏的入口不出现）。
   */
  sceneOptions?: Array<{ key: string; label: string }> | null;
  activeTag?: string;
  onChangeTag?: (tag: string) => void;
  /** 本机对话列表（同一行显示，可切回旧对话）。 */
  onNewThread?: () => void;
  /** 开场预设：把场景规则、期望章节与材料位置约定带进对话（OD-ARCH-031）。 */
  preset?: ChatPreset | null;
  /**
   * 知识检索专用绑定（OD-ARCH-174 A2）：普通对话没有 preset 时由宿主单独透传，
   * 命中知识库检索上下文时只追加一条检索指针。
   */
  knowledgeSkills?: Array<{ id: string; content: string }> | null;
  /** 项目工作目录（绝对路径）；缺省时用宿主准备的工作区。 */
  projectDir?: string | null;
  /** 线程标识：变化时重置对话（切换会话）。 */
  threadKey?: string;
  /** 线程的初始消息（从本地存储恢复）。 */
  initialMessages?: ChatMessage[];
  /**
   * 本线程的分支来源（OD-ARCH-079 补充）：非空时在对话顶部显示「本对话由分支创建」，
   * 让用户一眼确认分支成功；普通新建线程为 null。
   */
  forkOrigin?: ForkOrigin | null;
  /** 消息变化回调（用于本地持久化）。 */
  onMessagesChange?: (messages: ChatMessage[]) => void;
  /** 引擎产生了新的 DSH 会话（第一轮提交后）时回调，供模块把它关联到引擎会话。 */
  onTaskCreated?: (omniTaskId: string) => void;
  /** 本线程在途任务号（OD-ARCH-146 S1）：非空 = 有未收尾的任务，挂载时恢复等待。 */
  inflightTaskId?: string | null;
  /** 在途任务号变化（拿到任务号 / 终态清空）时回调，供上层写线程档案。 */
  onInflightTaskChange?: (taskId: string | null) => void;
  /**
   * 既有引擎会话号（OD-ARCH-034）：给出即续接同一会话（真多轮，引擎自己持有上文）。
   * 没有时本组件在本次运行内自行记住第一轮拿到的会话号。
   */
  engineSessionId?: string | null;
  /** 拿到（新建或续接后的）引擎会话号时回调；null 表示启动取消后清除旧会话。 */
  onEngineSessionId?: (engineSessionId: string | null) => void;
  /** 当前会话搜索（OD-ARCH-082 S8） */
  searchQuery?: string;
  searchCurrentIndex?: number;
  onSearchMatchesChange?: (count: number) => void;
  /**
   * 预填到输入框的草稿（OD-ARCH-091）：从场景页「转周报」过来时带上，
   * 只填不发，用户仍要自己按发送。
   */
  initialInput?: string;
  /** 从其他分页带入到本轮的初始引用内容（如复盘全文、工作记录正文）。 */
  initialAttachments?: AttachmentInput[];
  /** 空对话时输入框下方的附加内容（首页的底部快捷入口）。 */
  emptyFooter?: ReactNode;
}

export function HomeChat({
  onNavigate,
  preset = null,
  knowledgeSkills = null,
  searchQuery = "",
  searchCurrentIndex = 0,
  onSearchMatchesChange,
  sceneOptions = null,
  activeTag = "plain",
  onChangeTag,
  onNewThread,
  projectDir = null,
  threadKey = "default",
  initialMessages = [],
  forkOrigin = null,
  onMessagesChange,
  onTaskCreated,
  inflightTaskId = null,
  onInflightTaskChange,
  onBranchNewThread,
  engineSessionId = null,
  onEngineSessionId,
  initialInput = "",
  initialAttachments = [],
  emptyFooter = null,
}: HomeChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    normalizeLoadedMessages(initialMessages),
  );

  // 记录上一次真正触发滚动的检索目标 (query + index) 与上一次查询词，避免流式输出时反复抢视口
  const lastScrollTargetRef = useRef<{ query: string; index: number }>({ query: "", index: -1 });
  const lastSearchQueryRef = useRef("");

  // OD-ARCH-084 S2, S3：DOM 命中计数与活跃命中项标注（messages 变化时只重算，不触发视口滚动）
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    const q = searchQuery.trim();
    if (!q) {
      onSearchMatchesChange?.(0);
      const activeHits = scroller.querySelectorAll<HTMLElement>("[data-search-active]");
      activeHits.forEach((el) => {
        el.removeAttribute("data-search-active");
        el.removeAttribute("data-search-flash");
      });
      return;
    }

    const hits = Array.from(scroller.querySelectorAll<HTMLElement>("[data-search-hit]"));
    const count = hits.length;
    onSearchMatchesChange?.(count);

    if (count === 0) return;

    const activeIdx = Math.max(0, Math.min(searchCurrentIndex, count - 1));

    // S3: 标记当前活跃项独占 data-search-active；其余非当前项必须清空，严格保证 [data-search-active=true] 恒为 1
    hits.forEach((el, idx) => {
      if (idx === activeIdx) {
        el.setAttribute("data-search-active", "true");
      } else {
        el.removeAttribute("data-search-active");
        el.removeAttribute("data-search-flash");
      }
    });
  }, [searchQuery, searchCurrentIndex, messages, onSearchMatchesChange]);

  // OD-ARCH-084 S4, S5：命中词滚动定位与短强调（仅在 searchQuery 或 searchCurrentIndex 变化时触发，与 messages 隔离）
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    const q = searchQuery.trim();
    if (!q) {
      lastScrollTargetRef.current = { query: "", index: -1 };
      lastSearchQueryRef.current = "";
      return;
    }

    const hits = Array.from(scroller.querySelectorAll<HTMLElement>("[data-search-hit]"));
    const count = hits.length;
    if (count === 0) return;

    const activeIdx = Math.max(0, Math.min(searchCurrentIndex, count - 1));
    const activeHit = hits[activeIdx];
    if (!activeHit) return;

    const lastTarget = lastScrollTargetRef.current;
    // 只有当查询词或索引真正改变时才执行滚动判断与定位
    const isNewQuery = lastSearchQueryRef.current !== q;
    const isTargetChanged = lastTarget.query !== q || lastTarget.index !== activeIdx;
    if (!isTargetChanged && !isNewQuery) return;

    lastSearchQueryRef.current = q;
    lastScrollTargetRef.current = { query: q, index: activeIdx };

    const cRect = scroller.getBoundingClientRect();
    const mRect = activeHit.getBoundingClientRect();
    const vH = scroller.clientHeight;

    const inSafeZone =
      mRect.top >= cRect.top + 24 &&
      mRect.bottom <= cRect.bottom - 24;

    // 新检索词必须将首个命中词滚动至 32% 阅读舒适区；后续逐处切换（按键/点击）若超出安全区则平滑滚入 32%
    if (isNewQuery || !inSafeZone) {
      const targetScrollTop =
        scroller.scrollTop +
        (mRect.top - cRect.top) -
        (vH * 0.32 - mRect.height / 2);
      const clampedScroll = Math.max(
        0,
        Math.min(targetScrollTop, scroller.scrollHeight - scroller.clientHeight)
      );

      const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      scroller.scrollTo({ top: scroller.scrollTop, behavior: "instant" });
      if (prefersReduced) {
        scroller.scrollTo({ top: clampedScroll, behavior: "instant" });
      } else {
        scroller.scrollTo({ top: clampedScroll, behavior: "smooth" });
      }
    }

    // S5: 滚动停稳后给予约 700ms 单次强调，可被用户交互即刻打断
    let flashTimer: number | undefined;

    const triggerFlash = () => {
      activeHit.setAttribute("data-search-flash", "true");
      flashTimer = window.setTimeout(() => {
        activeHit.removeAttribute("data-search-flash");
      }, 700);
    };

    let scrollSettleTimer = window.setTimeout(triggerFlash, 150);
    const onScroll = () => {
      window.clearTimeout(scrollSettleTimer);
      scrollSettleTimer = window.setTimeout(triggerFlash, 150);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });

    const cancelFlash = () => {
      window.clearTimeout(scrollSettleTimer);
      window.clearTimeout(flashTimer);
      activeHit.removeAttribute("data-search-flash");
    };

    const userInterruptEvents = ["wheel", "touchstart", "pointerdown", "keydown"];
    userInterruptEvents.forEach((evt) =>
      scroller.addEventListener(evt, cancelFlash, { passive: true, once: true })
    );

    return () => {
      cancelFlash();
      scroller.removeEventListener("scroll", onScroll);
      userInterruptEvents.forEach((evt) =>
        scroller.removeEventListener(evt, cancelFlash)
      );
    };
  }, [searchQuery, searchCurrentIndex]);
  // 没有上层按线程传入时（例如首页），本组件自己持有本轮运行内的会话号。
  const [localEngineSessionId, setLocalEngineSessionId] = useState<string | null>(null);
  // 续接失败被降级为新建会话后，下一轮要补一次窗口化重放（把历史接回新会话）。
  const [replayNextTurn, setReplayNextTurn] = useState(false);
  const effectiveEngineSessionId = engineSessionId ?? localEngineSessionId;
  const engineSessionIdRef = useRef<string | null>(effectiveEngineSessionId ?? null);
  engineSessionIdRef.current = effectiveEngineSessionId ?? null;
  // 输入框是否有焦点：上报给骨架（输入框有焦点时不把顶部卡片放回来，OD-ARCH-042）。
  const reportInputFocus = useChatInputFocus();
  const [input, setInput] = useState(initialInput);
  /** 输入框引用（OD-ARCH-146 S2）：内容变化时自适应高度，最多 4 行后内部滚动。 */
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // 首页「开始对话」卡片：聚焦输入框，不新建线程、不改当前对话。
  useEffect(() => {
    const onFocusRequest = () => {
      inputRef.current?.focus();
    };
    window.addEventListener("od:focus-composer", onFocusRequest as EventListener);
    return () => {
      window.removeEventListener("od:focus-composer", onFocusRequest as EventListener);
    };
  }, []);
  const [busy, setBusy] = useState(Boolean(inflightTaskId));
  /** 在途任务号回调的最新引用（避免轮询 effect 因父组件内联函数反复重订阅）。 */
  const inflightCbRef = useRef(onInflightTaskChange);
  useEffect(() => {
    inflightCbRef.current = onInflightTaskChange;
  }, [onInflightTaskChange]);
  /** 本组件自己提交的任务号：恢复 effect 不覆盖它正在维护的实时状态。 */
  const ownInflightRef = useRef<string | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(inflightTaskId);
  /**
   * OD-ARCH-062 S2：取消入口与任务工作台页面共用同一套取消状态模型
   * （src/engineCancelModel.ts）。首页不再自己拼取消文案与放行条件。
   */
  const [activeTaskStatus, setActiveTaskStatus] = useState<string | null>(null);
  /** 取消结果文案（只保留阶段与说明，不伪造任务号）。 */
  const [engineCancel, setEngineCancel] = useState<{
    phase: string;
    final_state: string | null;
    note: string;
  } | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const cancelInFlightRef = useRef(false);
  /** 新一轮提交/重试时清空取消态：旧任务的取消结果不能贴到新任务上。 */
  const resetCancelState = useCallback(() => {
    cancelInFlightRef.current = false;
    setCancelBusy(false);
    setCancelRequested(false);
    setEngineCancel(null);
    setActiveTaskStatus(null);
  }, []);
  /** 收到真实流事件即认为任务已进入运行态，即使宿主状态快照还停在 starting。 */
  const markLiveTask = useCallback((taskId: string) => {
    liveEventAtRef.current.set(taskId, Date.now());
    setMessages((prev) =>
      prev.map((m) =>
        m.taskId === taskId && (!m.state || m.state === "starting" || m.state === "queued")
          ? { ...m, state: "running" }
          : m,
      ),
    );
  }, []);
  const [workspaceDir, setWorkspaceDir] = useState<string | null>(null);
  /** 引擎上报的上下文用量（ACP `usage_update` → progress/usage 的 used/size）；未上报时为 null。 */
  const [usage, setUsage] = useState<{ used: number; size: number } | null>(null);
  const [admission, setAdmission] = useState<AdmissionState>("checking");
  const [facts, setFacts] = useState<AdmissionFacts | null>(null);
  const [admissionError, setAdmissionError] = useState<string | null>(null);
  /** OD-ARCH-034：各 DSH Profile 生效的模型候选（不同 Profile 的模型选择互不相通）。 */
  const [modelRoutes, setModelRoutes] = useState<ModelRouteListing["profiles"]>([]);
  /**
   * 引擎当前实际加载的 Profile（OD-ARCH-095 S02）。
   * 模型目录是按 provider 分组的，目录 id 是 provider 而不是 Profile；
   * 切换时必须用这个真实 Profile 作为写入来源，否则 DSH 会以「profile 不存在」退出码 1 失败。
   */
  const [engineProfile, setEngineProfile] = useState("");
  /**
   * 模型路由的提示（OD-ARCH-096）：原先常驻在输入框下方，切完模型一直挂着。
   * 现在改成右下角提示条，60 秒自动消失、可手动关闭；tone 决定配色与读屏语义。
   */
  const [modelNote, setModelNoteRaw] = useState<StatusToastMessage | null>(null);
  const modelNoteSeqRef = useRef(0);
  const setModelNote = useCallback((next: string | null, tone: StatusToastTone = "info") => {
    if (next === null) {
      setModelNoteRaw(null);
      return;
    }
    modelNoteSeqRef.current += 1;
    setModelNoteRaw({ key: modelNoteSeqRef.current, text: next, tone });
  }, []);
  /**
   * OD-ARCH-048：web-api 通道直读的模型目录。
   * 取得真实目录时用它渲染选择器；ACP 或读取失败时回退到 Profile 候选（groups）。
   */
  const [modelCatalog, setModelCatalog] = useState<EngineModelCatalog | null>(null);
  // 稳定读取最近一次已加载元数据：终态回调与输入提交共用同一份档位证据。
  const modelCatalogRef = useRef<EngineModelCatalog | null>(null);
  modelCatalogRef.current = modelCatalog;
  const modelRoutesRef = useRef<ModelRouteListing["profiles"]>([]);
  modelRoutesRef.current = modelRoutes;
  const engineProfileRef = useRef("");
  engineProfileRef.current = engineProfile;
  /** 已收到过真实 `text_delta` 的任务（这些任务的正文不再做本地打字机降级）。 */
  const streamedTasksRef = useRef<Set<string>>(new Set());
  const [, forceStreamRender] = useState(0);
  const [modelBusy, setModelBusy] = useState(false);
  /**
   * 思考等级（对应 DSH 的 reasoningEffort）：default＝不传该参数。
   * OD-ARCH-178 阶段 C：启动时不再默认拿一个未经验证的 off 下发；只有用户
   * 在目录声明过的档位里选过，或场景默认档被证据证明支持时，才写具体档位。
   */
  const [modelEffort, setModelEffort] = useState("default");
  /** 最新渲染值的只读镜像：终态回调里提交后续轮次时不再依赖易变的闭包。 */
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const modelEffortRef = useRef(modelEffort);
  modelEffortRef.current = modelEffort;
  /**
   * 用户是否手动选过思考档（OD-ARCH-068）。
   * 只有「没手动选过 + 引擎空闲」时才按场景默认切档；手动选档永远优先。
   */
  const effortTouchedRef = useRef(false);
  /**
   * 本轮引用的文件（OD-ARCH-077 S1）：正文只在内存里，随这一轮提示词下发。
   * 不写盘、不进日志；发送后清空，避免下一轮误带上一轮的文件。
   */
  const [attachments, setAttachments] = useState<AttachmentInput[]>(() => [...initialAttachments]);
  /**
   * 附件列表的同步镜像（OD-ARCH-077）。
   * 拖拽一次会并发触发多个 addAttachment；只读 state 闭包会让每个调用都看到旧数组，
   * 于是能突破 5 个上限或重复加入同一个文件。这里用 ref 作为当前事实，读写同一份。
   */
  const attachmentsRef = useRef<AttachmentInput[]>([...initialAttachments]);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  /** 允许引用的根（成果目录 / 库根），只用于把候选标成来源，不参与路径校验。 */
  const [referenceRoots, setReferenceRoots] = useState<ReferenceRoot[]>([]);
  /** @ 引用选择器：查询词 + 候选（只列宿主允许根内的白名单文本）。 */
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionItems, setMentionItems] = useState<ReferenceCandidate[]>([]);
  const [mentionBusy, setMentionBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  /** 生成中再次发送时的可见提示（不再静默丢弃）。 */
  const [sendNote, setSendNote] = useState<string | null>(null);
  /** OD-ARCH-142：回程有未识别占位符时，页面顶部提示一次。 */
  const [maskerWarning, setMaskerWarning] = useState<string | null>(null);
  /** 消息操作条的一次性反馈（复制成功、朗读不可用、分支已建等），按消息 id 显示。 */
  const [tipNote, setTipNote] = useState<{ id: string; text: string } | null>(null);
  /**
   * 旧请求失效：每次发送递增 seq；检索返回后与当前线程一起校验，
   * 不一致就丢弃这次 knowledgeContext/citations，避免旧返回盖到新回答。
   */
  const sendSeqRef = useRef(0);
  const threadKeyRef = useRef(threadKey);
  threadKeyRef.current = threadKey;
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  /** 已提交到宿主、引擎尚未返回任务号（冷启动可能数秒）。 */
  const [starting, setStarting] = useState(false);
  /** OD-ARCH-145 B：启动超过 2 分钟仍无任务时提示，不自动杀任务。 */
  const [slowStarting, setSlowStarting] = useState(false);
  /**
   * 本轮提交的放弃标记（OD-ARCH-045 第 3 步）。
   * 冷启动期间还没有任务号，宿主无法按任务号取消失败的提交；这里只能撤销
   * 界面上这次等待，并**在任务号返回后立即请求取消**。绝不把「已放弃」写成「引擎已终止」。
   */
  const submitTokenRef = useRef<{ aborted: boolean; noteId: string | null } | null>(null);
  /** 已等待秒数（让「慢」可见，而不是像卡死）。 */
  const [elapsed, setElapsed] = useState(0);
  const startingTooLong =
    slowStarting || (activeTaskStatus === "starting" && elapsed >= 120);
  /**
   * OD-SYS-703：本轮真实起点取当前活跃任务消息上的 startedAtMs。
   * 切页回来组件重建时，消息从线程档案恢复，这里读到的是真实提交时刻，而不是挂载时刻。
   */
  const activeStartedAtMs = useMemo(() => {
    if (!activeTaskId) return null;
    const hit = messages.find(
      (m) => m.taskId === activeTaskId && typeof m.startedAtMs === "number",
    );
    return hit?.startedAtMs ?? null;
  }, [activeTaskId, messages]);
  /** 成果目录（本地数据根）：只用于把回复里的文件路径变成可点击链接。 */
  const [artifactRoot, setArtifactRoot] = useState("");
  useEffect(() => {
    let cancelled = false;
    void shell
      .localRootInfo()
      .then((info) => {
        if (!cancelled && info.artifact_root) setArtifactRoot(info.artifact_root);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  /** 引擎闲置提示：只提示，不自动停止；停不停由用户在设置页决定。 */
  const [engineIdleHint, setEngineIdleHint] = useState(false);
  /** 最近一次 taskStatus 轮询到达终态的时刻：作为「引擎此刻空闲」的界面侧证据。 */
  const lastTerminalPollRef = useRef<number | null>(null);
  /**
   * OD-ARCH-066：需要人工决定的工具审批。按任务号分组，只保存归一化字段
   * （工具名/原因/编号），不保存工具参数正文。
   */
  const [approvals, setApprovals] = useState<Record<string, ApprovalRequest[]>>({});
  /** 正在回传决定的审批编号，用于禁用按钮并显示等待。 */
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  /**
   * OD-ARCH-088：引擎的结构化提问，按任务号分组。题干与答案只在本机内存与界面，
   * 不写任务状态文件、不进日志。
   */
  const [questions, setQuestions] = useState<Record<string, QuestionRequest[]>>({});
  /** 已发出取消请求的提问编号（只表示请求已发出，等引擎确认关闭）。 */
  const [questionCancelRequested, setQuestionCancelRequested] = useState<Record<string, boolean>>({});
  /** 本会话已经提示过「技能未预注入」的场景键，避免反复刷屏。 */
  const skillHintShownRef = useRef<Set<string>>(new Set());
  const [skillHint, setSkillHint] = useState<string | null>(null);
  /** OD-ARCH-079：分支请求进行中，防止连点建出多条子会话。 */
  const [branchBusy, setBranchBusy] = useState(false);
  const branchBusyRef = useRef(false);
  /** OD-ARCH-066：任务台账里的首字延迟（秒），用于显示「首字 x.xs」。 */
  const [ttfb, setTtfb] = useState<Record<string, number>>({});
  /** 宿主报告的本任务待审批数量（与事件里的卡片互为佐证）。 */
  const [pendingApprovals, setPendingApprovals] = useState<Record<string, number>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** 用户是否在对话底部；不在底部时显示「跳到最新」箭头。 */
  const [atBottom, setAtBottom] = useState(true);
  /** 每个任务最近一次收到真实事件的本地时间；用于避免状态轮询失败时误报“未知”。 */
  const liveEventAtRef = useRef<Map<string, number>>(new Map());
  /** OD-ARCH-079：每条用户问句的锚点，供右侧索引条跳转与高亮。 */
  const turnAnchors = useRef<Record<string, HTMLDivElement | null>>({});
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  /** 宿主拒绝准备工作目录时的真实原因（供提交失败时原样带出）。 */
  const workspaceNoteRef = useRef<string | null>(null);

  // 切换会话（threadKey 变化）时载入该会话的消息与跨页预填内容。
  useEffect(() => {
    setMessages(normalizeLoadedMessages(initialMessages));
    setSkillHint(null);
    if (initialInput) setInput(initialInput);
    if (initialAttachments.length > 0) {
      attachmentsRef.current = [...initialAttachments];
      setAttachments([...initialAttachments]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey]);

  /**
   * OD-ARCH-146 S1：切页回来恢复在途任务。
   *
   * 任务从未因卸载而取消；这里只把线程档案里的任务号接回轮询。卸载期间
   * 错过的流式事件不重放，终态结果由 task_result 兜底取回。
   */
  useEffect(() => {
    if (!inflightTaskId) return;
    const taskId = inflightTaskId;
    setMessages((prev) =>
      prev.some((m) => m.taskId === taskId)
        ? prev
        : [
            ...prev,
            {
              id: nextId(),
              role: "assistant",
              text: "",
              taskId,
              state: "running",
              // 找不到持久化消息时也不伪造挂载时刻；宁可先不显示已等待秒数。
              startedAtMs: null,
              endedAtMs: null,
            },
          ],
    );
    // 自己提交的任务已经在轮询里，不重复接管；只有切页回来才恢复等待状态。
    if (ownInflightRef.current === taskId) return;
    setActiveTaskStatus("running");
    setActiveTaskId(taskId);
    setBusy(true);
  }, [inflightTaskId]);

  /**
   * OD-ARCH-088 S4：场景规则已加载、但该场景没有可注入的 Skill 时，如实说明
   * 「未预注入」不等于「技能不可用」。同一会话只提示一次，不弹窗、不刷屏。
   * 没有规则资产（纯净底座）时不提示——那不是旧版规则包的绑定缺失。
   */
  useEffect(() => {
    if (!preset || !preset.rulesLoaded) return;
    // OD-ARCH-108：场景级绑定可能为空，但按流程拆的绑定仍然有效
    // （工作记录只配了 weekly-note / weekly-report 时就是这种情况）。
    const anyFlow = preset.skillsByFlow
      ? Boolean(
          preset.skillsByFlow.note?.length ||
            preset.skillsByFlow.report?.length ||
            preset.skillsByFlow.summary?.length ||
            preset.skillsByFlow.periodReview?.length,
        )
      : false;
    if (preset.skills !== null || anyFlow) return;
    const key = threadKey + ":" + preset.key;
    if (skillHintShownRef.current.has(key)) return;
    skillHintShownRef.current.add(key);
    setSkillHint(
      "本场景的技能未预注入（规则包未声明场景 Skill 绑定，可能是旧版规则包）。" +
        "模型仍可按需自行加载技能——这不代表技能不可用；可在设置 →「规则资产」点「恢复默认规则包」启用。",
    );
  }, [preset, threadKey]);

  // 消息变化回传给工作区（本地持久化）。
  useEffect(() => {
    onMessagesChange?.(messages);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  const canSubmit = admission === "ready" && !busy && !modelBusy;

  /** OD-ARCH-050：区分「正在读」与「读失败」——刷新期间保留上一次事实，不再闪成「未识别」。 */
  const [factsLoading, setFactsLoading] = useState(false);
  const factsRef = useRef<AdmissionFacts | null>(null);
  useEffect(() => {
    factsRef.current = facts;
  }, [facts]);

  const currentEffortEvidence = useCallback((): WorkIntentEffortEvidence => {
    const factsNow = factsRef.current;
    return effortEvidenceFromLoaded({
      catalog: modelCatalogRef.current,
      routes: modelRoutesRef.current,
      sourceProfile: engineProfileRef.current,
      provider: factsNow?.provider ?? null,
      model: factsNow?.model ?? null,
    });
  }, []);

  const pickRoutedEffort = useCallback((): string | null => {
    const selected = (modelEffortRef.current ?? "").trim();
    if (!selected || selected === "default") return null;
    const gated = gatedReasoningEffort(selected, currentEffortEvidence());
    return !gated || gated === "default" ? null : gated;
  }, [currentEffortEvidence]);

  const refreshAdmission = useCallback(async () => {
    setFactsLoading(true);
    if (!factsRef.current) setAdmission("checking");
    try {
      const status = await host.admissionStatus();
      if (!status.ok || !status.facts) {
        // 读取失败时保留上一次已知事实（如果有），只把原因记下来。
        setAdmission("blocked");
        setAdmissionError(status.error?.message ?? "无法读取模型端点信息。");
        return;
      }
      setFacts(status.facts);
      if (status.blocked) {
        setAdmission("blocked");
        setAdmissionError(status.block_reason ?? "权限变更尚未确认，宿主暂时拒绝新提交。");
        return;
      }
      setAdmission(status.facts.allowed ? "ready" : "blocked");
      setAdmissionError(
        status.facts.allowed ? null : status.facts.category_reason || "模型权限未开启。",
      );
    } catch (e) {
      setAdmission("blocked");
      setAdmissionError(e instanceof Error ? e.message : String(e));
    } finally {
      setFactsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAdmission();
  }, [refreshAdmission]);


  // 可引用的来源根（只用于把候选标成「成果目录」或「库根」）。
  // 路径是否能读，仍由宿主逐次校验；这里不据此放行任何文件。
  useEffect(() => {
    shell
      .referenceRoots()
      .then((r) => setReferenceRoots(r.roots))
      .catch(() => setReferenceRoots([]));
  }, []);

  const rootKindOf = useCallback(
    (sourceRoot: string) =>
      referenceRoots.find((r) => r.path === sourceRoot)?.label ?? "文件",
    [referenceRoots],
  );

  // 列出各 Profile 的模型候选（只取非机密字段）。
  const loadModelRoutes = useCallback(async () => {
    // 两条数据源都要看：目录直读（web-api）优先，Profile 候选作为回退与写覆盖的来源。
    const [catalog, routes] = await Promise.allSettled([
      shell.listEngineModels(),
      shell.listModelRoutes(),
    ]);
    if (catalog.status === "fulfilled") {
      setModelCatalog(catalog.value);
    } else {
      setModelCatalog({ available: false, channel: "web-api", reason: String(catalog.reason) });
    }
    if (routes.status === "fulfilled") {
      setModelRoutes(routes.value.profiles ?? []);
      setEngineProfile(routes.value.engine_profile ?? "");
    } else {
      setModelRoutes([]);
      setEngineProfile("");
    }
  }, []);

  useEffect(() => {
    void loadModelRoutes();
  }, [loadModelRoutes]);

  /**
   * OD-ARCH-178 阶段 C：目录刷新或模型变化后，已选档位若不在当前模型声明集合里，
   * 界面回退到「跟随模型默认」并提示一句。真正写覆盖文件的回退在
   * selectModel / selectEffort 的证据门完成；这里只清掉会误导下一次切换的残留状态。
   */
  useEffect(() => {
    if (!modelCatalog) return;
    if (!facts?.provider || !facts?.model) return;
    const declaration = resolveModelEffortDeclaration({
      catalog: modelCatalog,
      routes: modelRoutes,
      sourceProfile: engineProfile,
      provider: facts.provider,
      model: facts.model,
    });
    // 声明了 off 的模型：用户没主动改过档位时，界面沿用原来的「关闭」默认，
    // 与实际提交侧「证据支持 off 时直出」一致；未声明 off 才停在跟随默认。
    if (
      modelEffort === "default" &&
      !effortTouchedRef.current &&
      declaration.levels.includes("off")
    ) {
      setModelEffort("off");
      return;
    }
    if (modelEffort === "default") return;
    if (declaration.levels.includes(modelEffort)) return;
    setModelEffort("default");
    if (effortTouchedRef.current) {
      setModelNote(
        `该模型未声明或不支持「${effortLabelFor(modelEffort)}」思考档位，已跟随模型默认。`,
        "info",
      );
    }
  }, [
    facts?.provider,
    facts?.model,
    modelCatalog,
    modelRoutes,
    engineProfile,
    modelEffort,
    setModelNote,
  ]);

  /** 切换模型：写 OmniDesk 自己的覆盖文件 → 引擎重启 → 端点重新判定。 */
  const selectModel = useCallback(
    async (
      profile: string,
      provider: string,
      model: string,
      effort?: string,
      byUser = true,
      fallbackNote?: string,
    ): Promise<boolean> => {
      // OD-ARCH-095 S03：没有真实 Profile 就不发切换请求。
      // 之前候选为空时这里会带空串调用宿主，被空值校验拦下，登录后立刻弹出一条失败；
      // 目录分支则把 provider id 当 Profile 传下去，得到「退出码 1」。两者都在前端收口。
      const sourceProfile = (profile ?? "").trim() || engineProfile.trim();
      if (!sourceProfile || !provider.trim() || !model.trim()) {
        // 用户主动点选却说不出该用哪个 Profile，才值得提示；自动应用失败时保持安静，
        // 否则就又回到「一登录就报错」——候选会在下次读取后自然就绪。
        if (byUser) {
          setModelNote(
            "还没有读到可用的 Profile，暂时无法切换模型；候选读取完成后可重试。",
            "error",
          );
        }
        return false;
      }
      setModelBusy(true);
      // 只清用户可见的提示条：切场景时自动套用思考档也会走这里（byUser=false），
      // 它若跟着清屏，会把用户刚看到的「已切到 …」在同一个渲染批次里抹掉（OD-ARCH-096 实测）。
      if (byUser) setModelNote(null);
      try {
        // 改选模型后，路由与端点事实都会变：先让缓存作废（OD-ARCH-041）。
        invalidateEngineFactsCache();
        // OD-ARCH-178 阶段 C：目标模型没有声明（或不含）该档位时，切回
        // 「跟随模型默认」。这条门与提交侧使用同一份目录证据。
        const pickedEffort = (effort ?? modelEffort).trim();
        const targetEvidence = effortEvidenceFromLoaded({
          catalog: modelCatalogRef.current,
          routes: modelRoutesRef.current,
          sourceProfile,
          provider,
          model,
        });
        const requestedEffort =
          gatedReasoningEffort(pickedEffort, targetEvidence) ?? "default";
        const droppedEffort =
          pickedEffort !== "" && pickedEffort !== "default" && requestedEffort === "default";
        const r = await shell.setModelRoute({
          sourceProfile,
          provider,
          model,
          reasoningEffort: requestedEffort,
        });
        // 情形 3：宿主本地确定显式档位必败，已按默认档提交。界面状态同步到实际
        // 生效的档位，避免下一次切换继续拿一个必败档位重试。
        if (r.reasoningEffort) setModelEffort(r.reasoningEffort);
        if (droppedEffort) setModelEffort("default");
        // 只有用户自己点的那次切换才弹提示条；切场景自动套档走的是同一个函数，
        // 它若也写提示，会盖住用户刚看到的成功文案（OD-ARCH-096 窗口实测）。
        if (byUser) {
          if (droppedEffort) {
            setModelNote(
              fallbackNote ??
                `该模型未声明或不支持「${effortLabelFor(pickedEffort)}」思考档位，已跟随模型默认。`,
              "info",
            );
          } else if (r.advisory) {
            // OD-ARCH-175：一句话说明档位调整，不堆端点/类别的次要描述。
            setModelNote(r.advisory, "info");
            // TODO(OD-ARCH-175 阶段 2/4)：运行期回退通知的接口未定；宿主接入后
            // 在这里接收并展示，失败任务仍由用户点现有 retryable 入口重发。
          } else {
            setModelNote(
              `已切到 ${provider} / ${model}` +
                (requestedEffort !== "default" ? `（思考等级：${requestedEffort}）` : "") +
                `，端点 ${r.route.endpoint ?? "未解析"}（类别 ${r.route.category}）。引擎已按新路由重启。`,
              "success",
            );
          }
        }
        await refreshAdmission();
        return true;
      } catch (e) {
        if (byUser) {
          setModelNote("切换失败：" + (e instanceof Error ? e.message : String(e)), "error");
        }
        return false;
      } finally {
        setModelBusy(false);
      }
    },
    [engineProfile, modelEffort, refreshAdmission],
  );

  // 引擎要求 workspace_dir 为绝对路径。宿主在端点未获准时会拒绝准备，
  // 此时如实记录拒绝原因并把工作目录置空，不用「仅解析出的路径」冒充可用目录。
  const resolveWorkspaceDir = useCallback(async (): Promise<string | null> => {
    try {
      const prep = await shell.prepareWorkspaceDir();
      if (prep.ok && prep.workspace_dir) {
        workspaceNoteRef.current = null;
        return prep.workspace_dir;
      }
      const reason = prep.error ?? "宿主未返回可用的工作目录。";
      workspaceNoteRef.current = reason;
      return null;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      workspaceNoteRef.current = reason;
      return null;
    }
  }, []);

  // 订阅任务事件，把流式文本追加到对应助手消息。
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let closed = false;
    onTaskEvent((event) => {
      if (event.omni_task_id && event.omni_task_id !== "unknown") {
        markLiveTask(event.omni_task_id);
      }
      if (event.type === "progress") {
        // 引擎上报的上下文用量（used / size tokens）。只显示宿主转发的真实数值，
        // 不自行估算或累加；未上报时界面显示「—」。
        const p = event.payload as {
          kind?: unknown;
          used?: unknown;
          size?: unknown;
          text?: unknown;
          approval_id?: unknown;
          question_id?: unknown;
          questions?: unknown;
          answerable?: unknown;
          violations?: unknown;
          tool_name?: unknown;
          call_id?: unknown;
          reason?: unknown;
          report?: unknown;
          event?: unknown;
          note?: unknown;
          idle_seconds?: unknown;
        };
        // OD-ARCH-069：引擎在等一项我们没识别出类型的确认。不上自动应答，
        // 只把「它在等什么」如实说出来，免得看起来像死机。
        if (p.kind === "engine_ask") {
          const kind = typeof p.event === "string" && p.event ? p.event : "未命名事件";
          setMessages((prev) =>
            prev.map((m) =>
              m.taskId === event.omni_task_id
                ? {
                    ...m,
                    notice:
                      "引擎在等待一项未被识别的确认（" +
                      kind +
                      "），如长时间无响应请取消后重发。",
                  }
                : m,
            ),
          );
          return;
        }
        // 审批请求（OD-ARCH-066）：工具需要人工决定时，把它挂到对应任务下。
        if (p.kind === "approval_request" && typeof p.approval_id === "string") {
          const approval: ApprovalRequest = {
            approvalId: p.approval_id,
            omniTaskId: event.omni_task_id,
            toolName: typeof p.tool_name === "string" ? p.tool_name : "未知工具",
            callId: typeof p.call_id === "string" ? p.call_id : "",
            reason: typeof p.reason === "string" ? p.reason : "",
            status: "pending",
          };
          setApprovals((prev) => {
            const list = prev[event.omni_task_id] ?? [];
            if (list.some((a) => a.approvalId === approval.approvalId)) return prev;
            return { ...prev, [event.omni_task_id]: [...list, approval] };
          });
          return;
        }
        if (
          (p.kind === "approval_decided" || p.kind === "approval_cancelled") &&
          typeof p.approval_id === "string"
        ) {
          const decided = p.kind === "approval_decided";
          const decision = (event.payload as { decision?: unknown }).decision;
          setApprovals((prev) => {
            const list = prev[event.omni_task_id];
            if (!list) return prev;
            return {
              ...prev,
              [event.omni_task_id]: list.map((a) =>
                a.approvalId === p.approval_id
                  ? {
                      ...a,
                      status: decided
                        ? decision === "rejected"
                          ? "rejected"
                          : "allowed"
                        : "cancelled",
                    }
                  : a,
              ),
            };
          });
          return;
        }
        if (p.kind === "masker_unmask") {
          const report = p.report as
            | { ok?: unknown; unknown_placeholders?: unknown; modified_candidates?: unknown }
            | undefined;
          if (report && report.ok === false) {
            const count = Array.isArray(report.unknown_placeholders)
              ? report.unknown_placeholders.length
              : 0;
            setMaskerWarning(
              count > 0
                ? `有 ${count} 个脱敏占位符未能还原，已原样保留；请回到本地原文核对。`
                : "有脱敏占位符未能完整还原，已原样保留；请回到本地原文核对。",
            );
          }
          return;
        }
        /** OD-ARCH-088：结构化提问到达 —— 登记为可答卡片（同 id 不重复）。 */
        if (p.kind === "question_request" && typeof p.question_id === "string") {
          const rawQuestions = Array.isArray(p.questions) ? p.questions : [];
          const parsed = rawQuestions
            .map((raw) => {
              if (!raw || typeof raw !== "object") return null;
              const item = raw as Record<string, unknown>;
              if (typeof item.id !== "string" || typeof item.question !== "string") return null;
              const options = Array.isArray(item.options)
                ? item.options
                    .map((o) => {
                      if (!o || typeof o !== "object") return null;
                      const opt = o as Record<string, unknown>;
                      if (typeof opt.label !== "string") return null;
                      return {
                        label: opt.label,
                        description:
                          typeof opt.description === "string" ? opt.description : undefined,
                      };
                    })
                    .filter(
                      (o): o is { label: string; description: string | undefined } => o !== null,
                    )
                : [];
              return {
                id: item.id,
                question: item.question,
                multi_select: item.multi_select === true,
                options,
                ...(typeof item.header === "string" ? { header: item.header } : {}),
                ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
              };
            })
            .filter((q): q is NonNullable<typeof q> => q !== null);
          if (parsed.length === 0) {
            // 题目结构不可解析：如实提示，不伪造一张空卡。
            setMessages((prev) =>
              prev.map((m) =>
                m.taskId === event.omni_task_id
                  ? { ...m, notice: "引擎发来一条无法解析的提问，未显示选项；如长时间无响应请取消后重发。" }
                  : m,
              ),
            );
            return;
          }
          const request: QuestionRequest = {
            questionId: p.question_id,
            omniTaskId: event.omni_task_id,
            callId: typeof p.call_id === "string" ? p.call_id : "",
            questions: parsed,
            answerable: p.answerable !== false,
            violations: Array.isArray(p.violations)
              ? p.violations.filter((v): v is string => typeof v === "string")
              : [],
            status: "pending",
            note: typeof p.note === "string" ? p.note : undefined,
          };
          setQuestions((prev) => {
            const list = prev[event.omni_task_id] ?? [];
            if (list.some((q) => q.questionId === request.questionId)) return prev;
            return { ...prev, [event.omni_task_id]: [...list, request] };
          });
          return;
        }
        if (p.kind === "question_answered" && typeof p.question_id === "string") {
          const answeredId = p.question_id;
          setQuestions((prev) => {
            const list = prev[event.omni_task_id];
            if (!list) return prev;
            return {
              ...prev,
              [event.omni_task_id]: list.map((q) =>
                q.questionId === answeredId
                  ? { ...q, status: "answered" as const, error: undefined }
                  : q,
              ),
            };
          });
          return;
        }
        if (p.kind === "question_closed" && typeof p.question_id === "string") {
          const closedId = p.question_id;
          const reason = typeof p.reason === "string" && p.reason ? p.reason : "cancelled";
          setQuestions((prev) => {
            const list = prev[event.omni_task_id];
            if (!list) return prev;
            return {
              ...prev,
              [event.omni_task_id]: list.map((q) =>
                q.questionId === closedId && q.status !== "answered"
                  ? { ...q, status: "closed" as const, closedReason: reason }
                  : q,
              ),
            };
          });
          return;
        }
        if (p.kind === "usage" && typeof p.used === "number" && typeof p.size === "number") {
          setUsage({ used: p.used, size: p.size });
        }
        // 长时间没有新帧时引擎只发提示、不结束任务（2026-10-23）。
        // 用与工具活动同一行的实时状态显示，避免看起来像卡死，也不制造「失败」错觉。
        if (p.kind === "still_running") {
          const idle = typeof p.idle_seconds === "number" ? Math.round(p.idle_seconds) : 0;
          setMessages((prev) =>
            prev.map((m) =>
              m.taskId === event.omni_task_id
                ? {
                    ...m,
                    toolNote:
                      "DSH 仍在运行" +
                      (idle > 0 ? "（已静默 " + idle + " 秒）" : "") +
                      " · 不会自动停止，需要时可点取消",
                  }
                : m,
            ),
          );
          return;
        }
        // 思考过程（模型产出的思考，不计入最终结果）：按任务累积，单独展示。
        if (p.kind === "thought_delta" && typeof p.text === "string" && p.text) {
          setMessages((prev) =>
            prev.map((m) =>
              m.taskId === event.omni_task_id
                ? {
                    ...m,
                    timeline: appendThoughtDelta(m.timeline ?? [], {
                      seq: event.seq,
                      at: event.occurred_at,
                      text: p.text as string,
                    }),
                  }
                : m,
            ),
          );
          return;
        }
        // 未知流块（block-start/end、tool-call-delta 等）频率高，不逐条建条目，
        // 只维护一条聚合计数；正常界面不渲染 note 条目。
        if (p.kind === "unknown_chunk") {
          setMessages((prev) =>
            prev.map((m) =>
              m.taskId === event.omni_task_id
                ? {
                    ...m,
                    timeline: addUnknownChunk(m.timeline ?? [], {
                      seq: event.seq,
                      at: event.occurred_at,
                    }),
                  }
                : m,
            ),
          );
          return;
        }
        return;
      }
      // OD-ARCH-069：工具执行期间显示工具名与状态，让「在干活」和「卡住」可区分。
      // 只显示工具名与状态字符串，不展示工具入参/结果。
      if (event.type === "tool_activity") {
        const tp = event.payload as {
          kind?: unknown;
          tool_name?: unknown;
          title?: unknown;
          status?: unknown;
          call_id?: unknown;
        };
        // OD-ARCH-154：工具名可能为空；toolNote 只在真实的 tool/call 且有名时显示，
        // 避免结果事件把自己补成「未知工具」后还盖住上一条命令的提示。
        const toolName =
          typeof tp.tool_name === "string" && tp.tool_name.trim() ? tp.tool_name.trim() : "";
        const tool = toolName || "未知工具";
        const title = typeof tp.title === "string" && tp.title.trim() ? tp.title : tool;
        const status = typeof tp.status === "string" && tp.status ? tp.status : "";
        const eventKind = typeof tp.kind === "string" && tp.kind ? tp.kind : "";
        const callId = typeof tp.call_id === "string" && tp.call_id ? tp.call_id : "";
        setMessages((prev) =>
          prev.map((m) =>
            m.taskId === event.omni_task_id
              ? {
                  ...m,
                  toolNote:
                    eventKind !== "tool/call" || !toolName
                      ? null
                      : "正在调用工具：" + tool + (status ? "（" + status + "）" : ""),
                  timeline: appendToolActivity(m.timeline ?? [], {
                    seq: event.seq,
                    at: event.occurred_at,
                    eventKind,
                    toolName,
                    title,
                    status,
                    callId,
                  }),
                }
              : m,
          ),
        );
        return;
      }
      if (event.type !== "text_delta") return;
      const delta = String((event.payload as { text?: unknown }).text ?? "");
      if (!delta) return;
      // 记下「这条任务有真实增量」——渲染层据此停用本地打字机降级。
      if (!streamedTasksRef.current.has(event.omni_task_id)) {
        streamedTasksRef.current.add(event.omni_task_id);
        forceStreamRender((n) => n + 1);
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.role === "assistant" && m.taskId === event.omni_task_id
            ? { ...m, text: m.text + delta }
            : m,
        ),
      );
    }).then((fn) => {
      if (closed) fn();
      else unlisten = fn;
    });
    return () => {
      closed = true;
      if (unlisten) unlisten();
    };
  }, []);

  /**
   * 回传审批决定（OD-ARCH-066）。
   *
   * 只有宿主确认送达才把卡片标为已决定；失败时保留待审批态并显示原因，
   * 让用户可以重试——绝不先改界面再等结果。
   */
  const respondApproval = useCallback(
    async (taskId: string, approvalId: string, allow: boolean) => {
      setApprovalBusy(approvalId);
      try {
        await host.approvalRespond(taskId, approvalId, allow);
        setApprovals((prev) => ({
          ...prev,
          [taskId]: (prev[taskId] ?? []).map((a) =>
            a.approvalId === approvalId
              ? { ...a, status: allow ? "allowed" : "rejected", error: undefined }
              : a,
          ),
        }));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setApprovals((prev) => ({
          ...prev,
          [taskId]: (prev[taskId] ?? []).map((a) =>
            a.approvalId === approvalId ? { ...a, status: "pending", error: message } : a,
          ),
        }));
      } finally {
        setApprovalBusy(null);
      }
    },
    [],
  );

  /**
   * 回传结构化提问的答案（OD-ARCH-088）。
   *
   * 先把卡片置 submitting（禁用交互），只有宿主返回收据才置 answered；任何失败都
   * 保留待答并写真实原因。不在这里替用户补默认选项，也不在失败后假装已送达。
   */
  const respondQuestion = useCallback(
    async (taskId: string, questionId: string, answers: QuestionAnswerItem[]) => {
      setQuestions((prev) => {
        const list = prev[taskId];
        if (!list) return prev;
        return {
          ...prev,
          [taskId]: list.map((q) =>
            q.questionId === questionId ? { ...q, status: "submitting" as const, error: undefined } : q,
          ),
        };
      });
      try {
        await host.questionAnswer(taskId, questionId, answers);
        setQuestions((prev) => {
          const list = prev[taskId];
          if (!list) return prev;
          return {
            ...prev,
            [taskId]: list.map((q) =>
              q.questionId === questionId
                ? { ...q, status: "answered" as const, error: undefined }
                : q,
            ),
          };
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setQuestions((prev) => {
          const list = prev[taskId];
          if (!list) return prev;
          return {
            ...prev,
            [taskId]: list.map((q) =>
              q.questionId === questionId
                ? { ...q, status: "failed" as const, error: message }
                : q,
            ),
          };
        });
      }
    },
    [],
  );

  /**
   * 终态后回读结果：有限重试；失败给出可见提示与重试入口。
   */
  const loadResult = useCallback(async (taskId: string, state: TaskState): Promise<string | null> => {
    let lastError = "";
    for (let attempt = 1; attempt <= RESULT_RETRIES; attempt += 1) {
      try {
        const result = await host.taskResult(taskId);
        const partial = result.integrity === "partial" || result.form === "partial";
        setMessages((prev) =>
          prev.map((m) =>
            m.taskId === taskId
              ? {
                  ...m,
                  state,
                  stopReason: result.stop_reason ?? null,
                  // 判定块只给工作台读，不留在对话正文里（复制、朗读、下一轮上下文）。
                  text: verdictDisplayText(m.text || (result.content || "")),
                  notice: partial ? "结果为部分结果（partial），可能不完整，请人工核对。" : null,
                  retryable: partial,
                  // 终态时刻只记一次：重新查询不会把这轮耗时越算越长。
                  endedAtMs: m.endedAtMs ?? Date.now(),
                }
              : m,
          ),
        );
        return result.content || "";
      } catch (e) {
        lastError = String(e);
        if (attempt < RESULT_RETRIES) {
          await new Promise((resolve) => window.setTimeout(resolve, 500 * attempt));
        }
      }
    }
    setMessages((prev) =>
      prev.map((m) =>
        m.taskId === taskId
          ? {
              ...m,
              state,
              endedAtMs: m.endedAtMs ?? Date.now(),
              notice:
                "任务已结束（" +
                STATE_LABEL[state] +
                "），但结果读取失败（已重试 " +
                RESULT_RETRIES +
                " 次）：" +
                lastError,
              retryable: true,
            }
          : m,
      ),
    );
    return null;
  }, []);

  // 轮询终态：有界失败、不静默吞错、不把未知状态写成成功。
  // 2026-10-23：去掉墙钟上限——只要底座还在跑（含插件检索长达十几分钟），
  // 界面就一直跟着真实状态；停止只由用户点「取消」或底座报错决定。
  useEffect(() => {
    if (!activeTaskId) return;
    const taskId = activeTaskId;
    let stopped = false;
    let failures = 0;

    const settle = () => {
      setActiveTaskId(null);
      setBusy(false);
      inflightCbRef.current?.(null);
    };

    const markNotice = (notice: string) => {
      setMessages((prev) =>
        prev.map((m) => (m.taskId === taskId ? { ...m, notice, retryable: true } : m)),
      );
    };

    const timer = window.setInterval(async () => {
      if (stopped) return;
      try {
        const status = await host.taskStatus(taskId);
        if (stopped) return;
        failures = 0;
        setActiveTaskStatus(status.status);
        if (typeof status.ttfb_seconds === "number") {
          setTtfb((prev) =>
            prev[taskId] === status.ttfb_seconds
              ? prev
              : { ...prev, [taskId]: status.ttfb_seconds as number },
          );
        }
        if (typeof status.pending_approvals === "number") {
          setPendingApprovals((prev) =>
            prev[taskId] === status.pending_approvals
              ? prev
              : { ...prev, [taskId]: status.pending_approvals as number },
          );
        }
        setMessages((prev) =>
          prev.map((m) =>
            m.taskId === taskId
              ? {
                  ...m,
                  state: status.status,
                  stopReason: null,
                  // OD-ARCH-079：记下真实切点序号（缺失就保持原值，不猜）。
                  forkSeq:
                    typeof status.engine_turn_end_seq === "number"
                      ? status.engine_turn_end_seq
                      : m.forkSeq,
                  // 任务结束就不再显示「正在调用工具」，避免残留过期的进度。
                  toolNote: TERMINAL_STATES.includes(status.status) ? null : m.toolNote,
                }
              : m,
          ),
        );
        if (TERMINAL_STATES.includes(status.status)) {
          // OD-SYS-703：终态轮询是「引擎此刻没有活跃任务」的界面侧证据。
          lastTerminalPollRef.current = Date.now();
          // 任务已终态：引擎不再需要这些审批。若没收到撤回收到的通知，
          // 也要把仍挂着的卡片标为失效，避免界面一直显示「待决定」。
          setApprovals((prev) => {
            const list = prev[taskId];
            if (!list || !list.some((a) => a.status === "pending")) return prev;
            return {
              ...prev,
              [taskId]: list.map((a) =>
                a.status === "pending"
                  ? { ...a, status: "cancelled" as const, error: undefined }
                  : a,
              ),
            };
          });
          // OD-ARCH-088：任务已终态，仍未答的提问不再可答；取消请求已发出的也算取消。
          setQuestions((prev) => {
            const list = prev[taskId];
            if (!list) return prev;
            if (!list.some((q) => q.status !== "answered" && q.status !== "closed")) return prev;
            const reason = status.status === "cancelled" ? "cancelled" : "task_terminal";
            return {
              ...prev,
              [taskId]: list.map((q) =>
                q.status === "answered" || q.status === "closed"
                  ? q
                  : { ...q, status: "closed" as const, closedReason: reason },
              ),
            };
          });
          settle();
          await loadResult(taskId, status.status);
          if (status.status !== "cancelled" && status.status !== "interrupted") {
            setMessages((prev) =>
              prev.map((m) =>
                m.taskId === taskId && m.role === "assistant"
                  ? { ...m, text: workIntentDisplayText(verdictDisplayText(m.text)) }
                  : m,
              ),
            );
          }
          // OD-ARCH-069：超时（unknown）必须说清楚等了多少秒、没有自动重试，
          // 并留出「重发」入口。引擎的 note 已带秒数；缺省时给一句保守文案。
          if (status.status === "unknown") {
            const note =
              (status.note || "").trim() ||
              "引擎未在等待上限内返回结果，本次未自动重试。可重发一次，或降低工具使用。";
            setMessages((prev) =>
              prev.map((m) =>
                m.taskId === taskId ? { ...m, notice: note, retryable: true, toolNote: null } : m,
              ),
            );
          }
          // OD-ARCH-070：上游模型网关的拒绝（如 HTTP 400 / 内容风险）必须显示
          // 真实原因，不能只留一句「已失败」。引擎把原因放在 note 的 error= 段里。
          if (status.status === "failed" || status.status === "interrupted") {
            const note = (status.note || "").trim();
            if (note) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.taskId === taskId
                    ? { ...m, notice: note, retryable: true, toolNote: null }
                    : m,
                ),
              );
            }
          }
        }
      } catch (e) {
        failures += 1;
        // 如果事件流仍在给出真实增量，状态接口暂时不可用不应被写成“任务未知”。
        const lastLive = liveEventAtRef.current.get(taskId) ?? 0;
        if (Date.now() - lastLive < 30_000) {
          failures = 0;
          return;
        }
        if (failures >= MAX_POLL_FAILURES) {
          settle();
          markNotice(
            "状态查询连续失败 " +
              failures +
              " 次，已停止自动刷新：" +
              String(e) +
              "。任务状态未知，可点『重新查询』。",
          );
        }
      }
    }, POLL_INTERVAL_MS);

    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [activeTaskId, loadResult]);

  // 只在切换线程时落到底部；生成中新增 token 不再强制滚动，保证用户能自由回看历史。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
  }, [threadKey]);

  // 内容增长但用户停留在原位置时，及时显示「跳到最新」箭头，而不是把视口拽走。
  useEffect(() => {
    const el = scrollRef.current;
    if (el) setAtBottom(isNearBottom(el));
  }, [messages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => setAtBottom(isNearBottom(el));
    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [threadKey]);

  const scrollToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReduced ? "auto" : "smooth" });
  }, []);

  // OD-ARCH-146 S2：输入框自适应高度——1 行起，超过 4 行后内部滚动（约 96px）。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 96) + "px";
  }, [input]);

  // 生成中的计时：让等待可见。起点是消息上的真实提交时刻（OD-SYS-703），
  // 这样切页卸载再回来时显示的是真实已等待秒数，而不是从本次挂载重新归零。
  useEffect(() => {
    if (!activeTaskId) {
      setElapsed(0);
      return;
    }
    if (!activeStartedAtMs) {
      setElapsed(0);
      return;
    }
    const tick = () =>
      setElapsed(Math.max(0, Math.floor((Date.now() - activeStartedAtMs) / 1000)));
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [activeTaskId, activeStartedAtMs]);

  // OD-SYS-703：无活跃任务且最近一次状态轮询已到终态时，引擎此刻空闲。
  // 只显示一行提示，不自动停止引擎；释放内存由用户到设置页手动触发。
  useEffect(() => {
    if (activeTaskId) {
      setEngineIdleHint(false);
      return;
    }
    const terminalAt = lastTerminalPollRef.current;
    if (!terminalAt) return;
    let cancelled = false;
    let recheck: number | null = null;
    const check = async () => {
      try {
        const health = await host.health();
        if (!cancelled) setEngineIdleHint(Boolean(health.running));
      } catch {
        if (!cancelled) setEngineIdleHint(false);
      }
    };
    const delay = Math.max(0, ENGINE_IDLE_HINT_DELAY_MS - (Date.now() - terminalAt));
    const start = window.setTimeout(() => {
      void check();
      recheck = window.setInterval(() => void check(), ENGINE_IDLE_RECHECK_MS);
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(start);
      if (recheck !== null) window.clearInterval(recheck);
    };
  }, [activeTaskId]);

  useEffect(() => {
    if (!starting) {
      setSlowStarting(false);
      return;
    }
    const timer = window.setTimeout(() => setSlowStarting(true), 45_000);
    return () => window.clearTimeout(timer);
  }, [starting]);

  const submitText = useCallback(
    async (
      raw: string,
      picked: AttachmentInput[] = [],
    ): Promise<boolean> => {
      const text = raw.trim();
      if (!text || busy || modelBusy) return false;
      const seq = ++sendSeqRef.current;
      const requestThreadKey = threadKey;
      const isCurrentRequest = () =>
        aliveRef.current &&
        seq === sendSeqRef.current &&
        requestThreadKey === threadKeyRef.current;
      const decision = currentEngineSubmitDecision(text);
      if (!decision.allowed) {
        setMessages((prev) => [
          ...prev,
          { id: nextId(), role: "user", text },
          { id: nextId(), role: "assistant", text: "", error: decision.reason },
        ]);
        return false;
      }
      resetCancelState();
      setMaskerWarning(null);
      const startedAtMs = Date.now();
      setMessages((prev) => [...prev, { id: nextId(), role: "user", text }]);
      setBusy(true);
      setStarting(true);
      const turnStartedAtMs = startedAtMs;
      const token = { aborted: false, noteId: null as string | null };
      submitTokenRef.current = token;

      try {
        let dir = workspaceDir;
        if (!dir && projectDir) {
          dir = projectDir;
          setWorkspaceDir(dir);
        }
        if (!dir) {
          dir = await resolveWorkspaceDir();
          setWorkspaceDir(dir);
        }
        if (!dir) {
          throw new Error(
            workspaceNoteRef.current ??
              "无法为引擎提供工作目录（宿主未返回可用目录）。",
          );
        }
        // AI-First 自动调阅知识库：优先按问句意图选择深度/快速检索；普通问句 >= 6 字时自动调阅命中卡片。
        let knowledgeContext: string | null = null;
        let knowledgeCitations: KnowledgeCitation[] = [];
        let knowledgeNotice: string | null = null;
        if (detectKnowledgeIntent(text)) {
          const classification = classifyQueryMode(text);
          if (classification.mode === "deep") {
            try {
              const deep = await shell.knowledgeDeepQuery(text, []);
              const assembled = knowledgeContextFor(null, [], deep);
              knowledgeContext = assembled.context;
              knowledgeCitations = assembled.citations;
              knowledgeNotice = knowledgeTierNoticeText(
                classification,
                knowledgeCitations.length,
                deep.gaps,
                deep.sources_trace.filter((source) => source.excerpt.trim().length > 0).length,
              );
            } catch (e) {
              knowledgeNotice = "知识库深度检索失败：" + String(e) + "；本轮未注入知识库上下文。";
            }
          } else {
            const keyword = knowledgeSearchKeyword(text);
            if (keyword) {
              try {
                const search = await shell.knowledgeVaultSearch({
                  keyword,
                  tags: [],
                  properties: [],
                });
                const cardHits = filterKnowledgeHits(search.hits);
                const hits = cardHits.slice(0, 3);
                if (cardHits.length === 0) {
                  knowledgeNotice = knowledgeNoticeText(search.hits.length, 0, 0);
                } else {
                  const notes: KnowledgeVaultNote[] = [];
                  for (const hit of hits.slice(0, KNOWLEDGE_MAX_CARDS)) {
                    try {
                      notes.push(await shell.knowledgeVaultReadNote(hit.relative_path));
                    } catch {
                      // 单张卡读不到时用命中摘要，不因一张卡失败放弃整轮检索。
                    }
                  }
                  knowledgeContext = buildKnowledgeContext(hits, notes);
                  knowledgeCitations = citationsFromHits(
                    hits.slice(0, KNOWLEDGE_MAX_CARDS),
                    KNOWLEDGE_MAX_CARDS,
                  );
                  knowledgeNotice = knowledgeNoticeText(
                    search.hits.length,
                    cardHits.length,
                    knowledgeCitations.length,
                  );
                }
              } catch (e) {
                knowledgeNotice = "知识库检索失败：" + String(e) + "；本轮未注入知识库上下文。";
              }
            }
          }
        } else if (text.trim().length >= 6) {
          try {
            const deep = await shell.knowledgeDeepQuery(text, []);
            if (deep.hits.length > 0) {
              const assembled = knowledgeContextFor(null, [], deep);
              if (assembled.context) {
                knowledgeContext = assembled.context;
                knowledgeCitations = assembled.citations;
                knowledgeNotice = `已自动调阅知识库 ${knowledgeCitations.length} 篇相关资料`;
              }
            }
          } catch {
            // 未配置知识库或读取失败时静默跳过，不阻断对话
          }
        }
        if (!isCurrentRequest()) {
          knowledgeContext = null;
          knowledgeCitations = [];
          knowledgeNotice = null;
        }
        const continuation = Boolean(effectiveEngineSessionId) && !replayNextTurn;
        let promptText = composeConversationPrompt({
          preset,
          turns: messages.map((m) => ({ role: m.role, text: m.text })),
          current: composeWithAttachments(text, picked),
          continuation,
          mode: "report",
          periodReview: null,
          worklog: null,
          knowledgeContext,
          knowledgeSkills,
        });
        promptText = await withHabitInjection(promptText, activeTag);
        const routedEffort = pickRoutedEffort();
        const factsNow = factsRef.current;
        const submitStartedAt = Date.now();
        const receipt = await host.submitTask({
          promptText,
          workspaceDir: dir,
          intent: isSceneKey(activeTag) ? SCENES[activeTag].scenario : undefined,
          userInputText: picked.length > 0 ? attachmentScanText(text, picked) : text,
          engineSessionId: effectiveEngineSessionId,
          reasoningEffort: routedEffort,
          effortEvidence: currentEffortEvidence(),
          provider: factsNow?.provider ?? null,
          model: factsNow?.model ?? null,
        });
        const submitMs = Date.now() - submitStartedAt;
        if (receipt.engine_session_id) {
          setLocalEngineSessionId(receipt.engine_session_id);
          onEngineSessionId?.(receipt.engine_session_id);
        }
        if (token.aborted) {
          const mark = (notice: string) =>
            setMessages((prev) =>
              prev.map((m) => (m.id === token.noteId ? { ...m, notice } : m)),
            );
          mark("已放弃本次提交，正在请求取消…");
          try {
            const outcome = await host.cancelTask(receipt.omni_task_id);
            mark("已放弃本次提交并请求取消：" + (outcome.note || outcome.phase));
          } catch (e) {
            mark("已放弃本次提交，但取消请求失败：" + String(e));
          }
          return true;
        }
        const degraded = receipt.session_mode === "degraded";
        setReplayNextTurn(degraded);
        const masked = receipt.privacy_masked;
        const maskParts: string[] = [];
        if (masked && masked.id_card > 0) maskParts.push(`身份证号 ${masked.id_card} 处`);
        if (masked && masked.phone > 0) maskParts.push(`手机号 ${masked.phone} 处`);
        const maskerLabels: Record<string, string> = {
          PERSON: "人名",
          BRANCH: "机构",
          ORG: "组织",
          CUSTOM: "自定义词",
          EMAIL: "邮箱",
          BANKCARD: "银行卡",
          IDCARD: "身份证号",
          PHONE: "手机号",
        };
        for (const [kind, count] of Object.entries(masked?.masker?.by_type ?? {})) {
          if (count > 0) maskParts.push(`${maskerLabels[kind] ?? kind} ${count} 处`);
        }
        const maskNotice = maskParts.length > 0
          ? `已自动脱敏（${maskParts.join("、")}），原文只保留在本机对话里。`
          : null;
        setMessages((prev) => [
          ...prev,
          {
            id: nextId(),
            role: "assistant",
            text: "",
            taskId: receipt.omni_task_id,
            state: receipt.status,
            startedAtMs: turnStartedAtMs,
            endedAtMs: null,
            timing: {
              materialMs: Math.max(0, submitStartedAt - turnStartedAtMs),
              submitMs,
            },
            sentText: text,
            citations: isCurrentRequest() ? knowledgeCitations : [],
            notice: [
              degraded ? "引擎会话已失效，这一轮改用新会话；下一轮会把上文补回去。" : null,
              maskNotice,
              knowledgeNotice,
            ]
              .filter(Boolean)
              .join(" ") || null,
          },
        ]);
        setActiveTaskId(receipt.omni_task_id);
        ownInflightRef.current = receipt.omni_task_id;
        inflightCbRef.current?.(receipt.omni_task_id);
        onTaskCreated?.(receipt.omni_task_id);
        return true;
      } catch (e) {
        setBusy(false);
        setMessages((prev) => [
          ...prev,
          {
            id: nextId(),
            role: "assistant",
            text: "",
            error: String(e),
          },
        ]);
        invalidateEngineFactsCache();
        void refreshAdmission();
        return false;
      } finally {
        setStarting(false);
      }
    },
    [busy, modelBusy, workspaceDir, resolveWorkspaceDir, refreshAdmission, messages, preset, projectDir, onTaskCreated, effectiveEngineSessionId, onEngineSessionId, replayNextTurn, activeTag, threadKey, knowledgeSkills, currentEffortEvidence, pickRoutedEffort],
  );

  /** 切换思考等级：沿用当前 provider/model，只改 reasoningEffort。 */
  const selectEffort = useCallback(
    async (effort: string, byUser = true) => {
      // 用户主动选档：之后不再被场景默认覆盖（OD-ARCH-068）。
      if (byUser) effortTouchedRef.current = true;
      if (!facts?.provider || !facts?.model) {
        // 自动应用时端点还没识别属于启动过程中的正常状态，不打扰用户。
        if (byUser) setModelNote("当前端点尚未识别，先选一个模型再设思考等级。", "error");
        return false;
      }
      const route = modelRoutes.find((g) =>
        g.providers.some((p) => p.id === facts.provider && p.models.includes(facts.model!)),
      );
      // OD-ARCH-095 S03：候选里找不到这条路由时，不要退回空 Profile 去调用宿主。
      // `selectModel` 会再用引擎当前 Profile 兜底；两处都没有才真正放弃。
      // OD-ARCH-178 阶段 C：档位由 selectModel 按目标模型的目录证据裁决；
      // 未声明/不在集合内时静默改为「跟随模型默认」，用户主动点时提示一句。
      return selectModel(
        route?.profile ?? "",
        facts.provider,
        facts.model,
        effort,
        byUser,
        byUser
          ? `该模型未声明或不支持「${effortLabelFor(effort)}」思考档位，已跟随模型默认。`
          : undefined,
      );
    },
    [facts, modelRoutes, selectModel],
  );

  /** 上一次按场景应用的思考档（场景键 + 档位），避免重复触发引擎重启。 */
  const appliedSceneThinkingRef = useRef<string | null>(null);

  /**
   * 按场景同步本轮默认思考档（不重启引擎）。
   *
   * `host.submitTask` 已支持按次下发 `reasoningEffort`；切场景只更新本地档位选择，
   * 绝不调用 `setModelRoute` 杀停引擎，从根上消除跨页跳转刚发送就把在途引擎停掉的竞态。
   */
  useEffect(() => {
    const wanted = (preset?.thinking ?? "").trim();
    if (!wanted || wanted === "default") return;
    if (effortTouchedRef.current) return;
    if (!facts?.provider || !facts?.model) return;
    if (!modelCatalog) return;
    const mark = `${preset?.key ?? ""}:${wanted}`;
    if (appliedSceneThinkingRef.current === mark) return;
    appliedSceneThinkingRef.current = mark;
    const gated = gatedReasoningEffort(wanted, currentEffortEvidence());
    if (gated && gated !== "default") {
      setModelEffort(gated);
    }
  }, [
    preset?.key,
    preset?.thinking,
    facts?.provider,
    facts?.model,
    modelCatalog,
    currentEffortEvidence,
  ]);

  /**
   * 把一个文件加入本轮引用（OD-ARCH-077 S1）。
   *
   * 路径校验与正文读取都由宿主完成：越界、非白名单类型、超大、非 UTF-8 都在这里可见地失败，
   * 不静默忽略，也不在前端放宽规则。
   */
  const addAttachment = useCallback(async (path: string, fromPicker = false) => {
    setAttachNote(null);
    const clean = path.trim();
    if (!clean) return;
    if (attachmentsRef.current.some((a) => a.path === clean)) {
      setAttachNote(`${clean.split("/").pop()} 已经引用了。`);
      return;
    }
    if (attachmentsRef.current.length >= ATTACHMENT_MAX_FILES) {
      setAttachNote(`一次最多引用 ${ATTACHMENT_MAX_FILES} 个文件。`);
      return;
    }
    try {
      // 来源分两类（OD-ARCH-078 S1）：
      //   * 文件框/拖拽挑来的：可能在数据根外（桌面、下载目录），走宿主附件读取；
      //   * @ 引用挑来的：一定在成果根或库根内，继续走允许根校验。
      const read = fromPicker
        ? await shell.readAttachment(clean)
        : await shell.readReference(clean);
      // 读取期间可能有别的文件先加进来：读完再按最新列表复核一次。
      if (attachmentsRef.current.some((a) => a.path === read.path)) {
        setAttachNote(`${read.file_name} 已经引用了。`);
        return;
      }
      if (attachmentsRef.current.length >= ATTACHMENT_MAX_FILES) {
        setAttachNote(`一次最多引用 ${ATTACHMENT_MAX_FILES} 个文件，${read.file_name} 没有加入。`);
        return;
      }
      const next = [
        ...attachmentsRef.current,
        {
          path: read.path,
          fileName: read.file_name,
          sha256: read.sha256,
          content: read.content,
          contentKind: read.content_kind,
          note: read.note,
        },
      ];
      attachmentsRef.current = next;
      setAttachments(next);
    } catch (e) {
      setAttachNote(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const removeAttachment = useCallback((path: string) => {
    const next = attachmentsRef.current.filter((a) => a.path !== path);
    attachmentsRef.current = next;
    setAttachments(next);
    setAttachNote(null);
  }, []);

  /**
   * 「+」号：打开系统文件选择框（可多选），挑中的文件逐个加入本轮引用。
   *
   * 取消选择什么都不做；选中的文件逐个读取，单个失败只影响它自己，
   * 失败原因显示在输入框下方（不吞掉、不假装读到了）。
   */
  const pickAttachments = useCallback(async () => {
    if (busy) return;
    setAttachNote(null);
    try {
      const paths = await host.pickFiles({
        multiple: true,
        title: "选择要引用的文件",
      });
      if (paths.length === 0) return;
      for (const p of paths) await addAttachment(p, true);
    } catch (e) {
      setAttachNote(
        "打不开文件选择框：" +
          (e instanceof Error ? e.message : String(e)) +
          "；可以改用拖拽，或输入 @ 引用成果目录与库根里的文件。",
      );
    }
  }, [addAttachment, busy]);

  /** @ 查询：只问宿主允许根里的白名单文本文件。 */
  const loadMentions = useCallback(async (query: string) => {
    setMentionBusy(true);
    try {
      const r = await shell.listReferences(query, 30);
      setMentionItems(r.items);
    } catch (e) {
      setMentionItems([]);
      setAttachNote(e instanceof Error ? e.message : String(e));
    } finally {
      setMentionBusy(false);
    }
  }, []);

  useEffect(() => {
    if (mentionQuery === null) {
      setMentionItems([]);
      return;
    }
    const timer = window.setTimeout(() => void loadMentions(mentionQuery), 180);
    return () => window.clearTimeout(timer);
  }, [mentionQuery, loadMentions]);

  // 拖拽：Tauri v2 的 HTML5 drop 被原生拖放接管，路径只能从 webview 事件拿。
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setDragging(true);
        } else if (event.payload.type === "leave") {
          setDragging(false);
        } else if (event.payload.type === "drop") {
          setDragging(false);
          for (const path of event.payload.paths) void addAttachment(path, true);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // 拿不到原生拖放事件不是致命问题：按钮与 @ 引用仍可用。
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [addAttachment]);

  const send = useCallback(() => {
    const text = input.trim();
    if (!text) return;
    if (busy) {
      // 上一条还在生成：不静默丢弃，明确告诉用户（否则看起来像「没有回复」）。
      setSendNote("上一条还在生成中，这条先没发出去。等它结束（或点「取消生成」）再发。");
      return;
    }
    if (modelBusy) {
      setSendNote("正在切换模型，请稍候一两秒再发送。");
      return;
    }
    setSendNote(null);
    // 附件在提交前统一校验：空文件、数量与总长超限都在这里挡住，不静默截断。
    const check = checkAttachments(attachments);
    if (!check.ok) {
      setSendNote(check.reason);
      return;
    }
    setInput("");
    setMentionQuery(null);
    const picked = attachments;
    // 附件等提交确认受理后再清空：被拒绝或提交失败时，本轮文件仍留在输入区，
    // 用户改一下说法就能直接重发，不用重新挑选。
    void submitText(text, picked).then((accepted) => {
      if (!accepted) return;
      attachmentsRef.current = [];
      setAttachments([]);
    });
  }, [input, busy, modelBusy, attachments, submitText]);

  /** 手动重试：重新进入轮询（已终态的任务会立即走到结果回读）。 */
  const retryQuery = useCallback((taskId: string) => {
    resetCancelState();
    setMessages((prev) =>
      prev.map((m) =>
        m.taskId === taskId
          ? { ...m, notice: "正在重新连接任务状态…", retryable: false }
          : m,
      ),
    );
    setBusy(true);
    setActiveTaskId(taskId);
    // 只重读旧快照不够；先让宿主尝试重建任务状态，再交给轮询/事件流。
    void host
      .recoverTask(taskId)
      .then((recovery) => {
        setMessages((prev) =>
          prev.map((m) =>
            m.taskId === taskId
              ? {
                  ...m,
                  state: recovery.status.status,
                  notice: null,
                }
              : m,
          ),
        );
      })
      .catch(() => {
        // 事件流可能仍在继续；保留轮询，不在这里伪造失败。
      });
  }, []);

  /**
   * 重发（OD-ARCH-069）：把这一轮的原文重新提交一次。
   *
   * 只复用现有发送路径，不改写原文、不自动重试；重发是用户主动动作。
   * 原文只存在于当前对话消息里，不额外落盘。
   */
  const resend = useCallback(
    (text: string) => {
      if (busy) {
        setSendNote("还在生成中，等它结束或点「取消生成」后再重发。");
        return;
      }
      setSendNote(null);
      void submitText(text);
    },
    [busy, submitText],
  );

  /** 一次性提示：同一条消息的后续操作会覆盖上一条提示，避免堆成一片。 */
  const flashTip = useCallback((id: string, text: string) => {
    setTipNote({ id, text });
    window.setTimeout(() => {
      setTipNote((cur) => (cur && cur.id === id && cur.text === text ? null : cur));
    }, 4000);
  }, []);

  /** 复制正文。剪贴板被系统拒绝时如实提示，不假装已复制。 */
  const copyText = useCallback(
    async (id: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        flashTip(id, "已复制");
      } catch (e) {
        flashTip(id, "复制失败（系统未允许剪贴板）：" + String(e));
      }
    },
    [flashTip],
  );

  /** 朗读正文。本机没有可用语音时明确说明，不静默失败。 */
  const speakText = useCallback(
    (id: string, text: string) => {
      const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
      if (!synth || typeof window.SpeechSynthesisUtterance !== "function") {
        flashTip(id, "本机没有可用的语音朗读能力。");
        return;
      }
      if (synth.speaking) {
        synth.cancel();
        flashTip(id, "已停止朗读");
        return;
      }
      const utter = new window.SpeechSynthesisUtterance(text);
      utter.onerror = () => flashTip(id, "朗读失败：本机语音引擎没有开始播放。");
      synth.speak(utter);
      flashTip(id, "开始朗读（再点一次停止）");
    },
    [flashTip],
  );

  /**
   * 分支到新对话（OD-ARCH-079）：与 DSH 原生一致，调用引擎的 session/fork，
   * 以这条回复所在轮次的 turn/end 序号为切点建子会话；子会话已继承切点前的上下文，
   * 新线程只保存消息用于展示，后续消息直接续接子会话，不再重放历史。
   */
  const branchToNewThread = useCallback(
    async (id: string, upto: ChatMessage[], atSeq: number | null | undefined) => {
      if (!onBranchNewThread) {
        flashTip(id, "本页面没有接上「新对话」入口，无法分支。");
        return;
      }
      if (busy) {
        flashTip(id, "还在生成中，等这一轮结束再分支。");
        return;
      }
      if (branchBusyRef.current) return;
      if (!effectiveEngineSessionId) {
        flashTip(id, "这条对话还没有引擎会话号，无法在引擎侧分支。");
        return;
      }
      if (typeof atSeq !== "number") {
        flashTip(id, "引擎没有返回本轮切点序号，暂时无法分支。");
        return;
      }
      branchBusyRef.current = true;
      setBranchBusy(true);
      try {
        const fork = await host.forkSession(effectiveEngineSessionId, atSeq);
        if (!fork.engine_session_id) {
          throw new Error("引擎没有返回子会话号");
        }
        branchBusyRef.current = false;
        setBranchBusy(false);
        // 父会话号取自引擎回执（缺失时退回本次分支所用的会话号），不凭空造。
        onBranchNewThread(upto, fork.engine_session_id, {
          parentSessionId: fork.parent_session_id || effectiveEngineSessionId,
          atSeq: typeof fork.at_seq === "number" ? fork.at_seq : atSeq,
        });
      } catch (e) {
        // 失败就留在原对话，把真实原因说清楚；不退回本地重放。
        flashTip(id, "分支失败：" + String(e instanceof Error ? e.message : e));
      } finally {
        branchBusyRef.current = false;
        setBranchBusy(false);
      }
    },
    [busy, effectiveEngineSessionId, flashTip, onBranchNewThread],
  );

  /** 放弃还没有任务号的提交：只撤销界面等待，拿到任务号后立即请求取消。 */
  const abandonStarting = useCallback(() => {
    const token = submitTokenRef.current;
    if (!token || !starting) return;
    token.aborted = true;
    token.noteId = nextId();
    const noteId = token.noteId;
    setMessages((prev) => [
      ...prev,
      {
        id: noteId,
        role: "assistant",
        text: "",
        notice: "已放弃本次提交（引擎仍在启动，尚未拿到任务号）。拿到任务号后会立即请求取消。",
      },
    ]);
    setEngineCancel({ phase: "starting_abandoned", final_state: null, note: "" });
    setBusy(false);
    setStarting(false);
  }, [starting]);

  /**
   * 取消生成（OD-ARCH-062 S2）：放行判定、防重入与结果解释全部走
   * src/engineCancelModel.ts，与任务工作台页面同一实现；本组件只负责接线。
   */
  const cancel = useCallback(async () => {
    if (!activeTaskId) {
      abandonStarting();
      return;
    }
    await runEngineCancelRequest(
      {
        taskId: activeTaskId,
        status: activeTaskStatus,
        requestInFlight: cancelInFlightRef.current || cancelBusy,
        lastPhase: engineCancel?.phase ?? null,
        requestSent: cancelRequested,
      },
      {
        host,
        onRequestStarted: () => {
          // 同步锁必须早于首个 await，否则快速双击会发出两次取消。
          cancelInFlightRef.current = true;
          setCancelBusy(true);
          setEngineCancel(null);
          setCancelRequested(true);
        },
        onOutcome: (outcome) => {
          setEngineCancel(outcome as CancelOutcome);
          // OD-ARCH-145 C：启动阶段取消后丢弃旧会话号，下一次提交强制新建，
          // 避免再次进入同一旁路卡死的 resumed 通道。
          const finalState = (outcome as CancelOutcome).final_state;
          if (activeTaskStatus === "starting" || finalState === "failed") {
            setLocalEngineSessionId(null);
            onEngineSessionId?.(null);
            setReplayNextTurn(true);
          }
        },
        onStatus: (status) => setActiveTaskStatus((status as TaskStatus).status),
        onError: (message) =>
          setMessages((prev) =>
            prev.map((m) =>
              m.taskId === activeTaskId ? { ...m, notice: message } : m,
            ),
          ),
        onSettled: () => {
          cancelInFlightRef.current = false;
          setCancelBusy(false);
        },
      },
    );
  }, [activeTaskId, activeTaskStatus, cancelBusy, engineCancel, cancelRequested, abandonStarting, onEngineSessionId]);

  /**
   * 从提问卡取消本次任务（OD-ARCH-088）。
   *
   * 只发出取消请求并标记「已发送」；提问的最终状态等引擎的 question_closed
   * 或任务终态确认，绝不在这里先写「已取消」。
   */
  const cancelTaskFromQuestion = useCallback(
    async (taskId: string) => {
      setQuestionCancelRequested((prev) => ({ ...prev, [taskId]: true }));
      setQuestions((prev) => {
        const list = prev[taskId];
        if (!list) return prev;
        return {
          ...prev,
          [taskId]: list.map((q) =>
            q.status === "closed" || q.status === "answered" ? q : { ...q, cancelError: undefined },
          ),
        };
      });
      try {
        if (taskId === activeTaskId) {
          await cancel();
        } else {
          await host.cancelTask(taskId);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setQuestionCancelRequested((prev) => ({ ...prev, [taskId]: false }));
        setQuestions((prev) => {
          const list = prev[taskId];
          if (!list) return prev;
          return {
            ...prev,
            [taskId]: list.map((q) =>
              q.status === "closed" || q.status === "answered" ? q : { ...q, cancelError: message },
            ),
          };
        });
      }
    },
    [activeTaskId, cancel],
  );

  const engineCancelView = engineCancelButtonState({
    hasTask: !!activeTaskId,
    status: activeTaskStatus,
    requestInFlight: cancelBusy,
    lastPhase: engineCancel?.phase ?? null,
    requestSent: cancelRequested,
    starting,
  });
  /** 生成中（含冷启动到拿到任务号之前）：发送按钮此时是取消按钮。 */
  const generating = busy;

  const enabled = facts ? enabledCategories(facts) : [];
  const categoryText = facts ? (CATEGORY_LABEL[facts.category] ?? facts.category) : "类别未知";
  /** 对话头像用当前模型的第一个英文字母；没有模型时回退 provider，再回退 A。 */
  const modelInitial = (
    facts?.model?.match(/[A-Za-z0-9]/)?.[0] ??
    facts?.provider?.match(/[A-Za-z0-9]/)?.[0] ??
    "A"
  ).toUpperCase();
  /**
   * 权限细节：原先是常驻的整块 banner，现压缩为输入框底部一行状态（OD-ARCH-026 版式回归）。
   * 端点类别/主机、已开启类别与「只承载公开或合成内容」的边界说明放在 `title` 提示里，
   * 仍以宿主回报的事实为准，不在界面上伪造或缓存开关。
   */
  const permissionDetail =
    (admission === "ready" && facts
      ? `端点类别：${categoryText}` +
        (facts.endpoint_host ? `（${facts.endpoint_host}）` : "") +
        `；已开启：${enabled.length > 0 ? enabled.map((c) => CATEGORY_LABEL[c] ?? c).join("、") : "无"}。` +
        "首次使用严格关闭，是否开启由你在设置中逐项决定；宿主在提交时强制执行。"
      : admission === "blocked"
        ? admissionError || "模型权限未开启。"
        : "正在读取宿主事实…") +
    " 本入口只承载公开或合成内容；不接收真实工作材料、案件材料、线索或未公开调查信息。";

  /**
   * 对话框落位（OD-ARCH-072）：没有历史时输入框垂直居中，出现历史后落到底部。
   *
   * 用可过渡的 flex-grow 撑开上方留白（WebKit 支持 flex-grow 过渡），
   * 比按像素算位移稳，也不受窗口高度变化影响。200ms 与计划一致。
   */
  const empty = messages.length === 0;

  /** 首页写作场景（OD-WT-816）：从纯对话改成「入口页 + 最近稿件」，对话留在下方。 */
  const writingScene = activeTag === "writing";
  const [writingRecent, setWritingRecent] = useState<WritingTask[]>([]);
  const [writingRecentLoading, setWritingRecentLoading] = useState(false);
  const [writingRecentError, setWritingRecentError] = useState<string | null>(null);
  const [writingHomeBusy, setWritingHomeBusy] = useState(false);
  const [writingHomeError, setWritingHomeError] = useState<string | null>(null);

  useEffect(() => {
    if (!writingScene) return;
    let alive = true;
    setWritingRecentLoading(true);
    shell
      .writingList({})
      .then((listing) => {
        if (!alive) return;
        const sorted = [...listing.items].sort((left, right) =>
          right.updated_at.localeCompare(left.updated_at),
        );
        setWritingRecent(sorted.slice(0, 5));
        setWritingRecentError(null);
      })
      .catch((error) => {
        if (!alive) return;
        setWritingRecent([]);
        setWritingRecentError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (alive) setWritingRecentLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [writingScene, threadKey]);

  function rememberWritingId(writingId: string) {
    try {
      window.localStorage.setItem(WRITING_ACTIVE_KEY, writingId);
    } catch {
      // 缓存不可写时写作页仍会按最近修改打开；不影响任务本身。
    }
  }

  async function startWritingFromHome() {
    if (writingHomeBusy) return;
    setWritingHomeBusy(true);
    setWritingHomeError(null);
    try {
      const created = await shell.writingQuickStart({ title: null, document_type: null, seed_text: null });
      rememberWritingId(created.writing_id);
      onNavigate("writing");
    } catch (error) {
      setWritingHomeError(error instanceof Error ? error.message : String(error));
    } finally {
      setWritingHomeBusy(false);
    }
  }

  function openRecentWriting(writingId: string) {
    rememberWritingId(writingId);
    onNavigate("writing");
  }

  function openWritingEntry(action: "sources" | "research") {
    try {
      window.localStorage.setItem(WRITING_PENDING_SOURCE_KEY, JSON.stringify({ action }));
    } catch {
      // 缓存不可写时写作页仍显示三入口，用户可再点一次。
    }
    onNavigate("writing");
  }

  function useHomeThreadForWriting(thread: SceneThread) {
    try {
      window.localStorage.setItem(
        WRITING_PENDING_SOURCE_KEY,
        JSON.stringify({ text: homeThreadSourceText(thread), title: thread.title, threadId: thread.id }),
      );
    } catch (error) {
      setWritingHomeError(error instanceof Error ? error.message : String(error));
      return;
    }
    onNavigate("writing");
  }

  const writingThreads = writingScene ? listThreadsByTag("writing").slice(0, 4) : [];

  /**
   * 右侧轮次索引条（OD-ARCH-079，参考 DSH 原生对话索引）：
   * 每个用户轮次一根刻度/Chat 圆点，点击跳到该轮开头；不新增依赖，也不影响消息本身。
   */
  const turns = useMemo(
    () =>
      messages
        .map((m, index) => ({ m, index }))
        .filter((item) => item.m.role === "user")
        .map((item) => {
          // 这一轮的回答 = 紧随其后的、在下一个问句之前的回答消息；没有就不编。
          const nextUser = messages.findIndex(
            (x, i) => i > item.index && x.role === "user",
          );
          const end = nextUser < 0 ? messages.length : nextUser;
          const answer = messages
            .slice(item.index + 1, end)
            .find((x) => x.role === "assistant");
          return {
            m: item.m,
            index: item.index,
            answer: answer?.text ?? "",
            answerTaskId: answer?.taskId ?? null,
          };
        }),
    [messages],
  );

  /** 找到当前视口顶部（含少量余量）所在的那一轮，用于高亮。 */
  const syncActiveTurn = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || turns.length === 0) return;
    const top = scroller.getBoundingClientRect().top + 12;
    let current = turns[0].m.id;
    for (const { m } of turns) {
      const el = turnAnchors.current[m.id];
      if (!el) continue;
      if (el.getBoundingClientRect().top <= top) current = m.id;
      else break;
    }
    setActiveTurnId((prev) => (prev === current ? prev : current));
  }, [turns]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    syncActiveTurn();
    scroller.addEventListener("scroll", syncActiveTurn, { passive: true });
    return () => scroller.removeEventListener("scroll", syncActiveTurn);
  }, [syncActiveTurn, threadKey]);

  const jumpToTurn = useCallback((id: string) => {
    const scroller = scrollRef.current;
    const el = turnAnchors.current[id];
    if (!scroller || !el) return;
    const target =
      scroller.scrollTop +
      el.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top -
      8;
    scroller.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  }, []);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {forkOrigin ? (
        <div
          className="mb-1 flex shrink-0 items-center gap-1.5 px-1 text-[10.5px] leading-relaxed text-outline"
          role="status"
          data-testid="fork-origin-banner"
          aria-label="本对话由分支创建"
        >
          <Icon name="branch" className="h-3 w-3 shrink-0" />
          <span className="truncate">由分支创建</span>
        </div>
      ) : null}
      {maskerWarning ? (
        <div
          className="mb-2 flex shrink-0 items-start gap-2 border border-outline-variant/70 bg-surface-container-low px-3 py-2 text-[11.5px] text-on-surface-variant"
          role="status"
          data-testid="masker-warning"
        >
          <Icon name="shield-check" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-error" />
          <p className="min-w-0 flex-1 leading-relaxed">{maskerWarning}</p>
          <button
            type="button"
            onClick={() => setMaskerWarning(null)}
            className="shrink-0 text-outline hover:text-on-surface"
            aria-label="关闭脱敏还原提示"
            data-hover-hint="关闭提示"
          >
            ×
          </button>
        </div>
      ) : null}
      {/* 空对话时的上方留白（有历史时收成 0，输入框自然落底）。
          新对话在这里放一行标语，位置贴近输入区，不占据消息区。 */}
      <div
        className={
          "flex-shrink-0 transition-[flex-grow] duration-200 ease-out flex flex-col items-center pb-3 " +
          (writingScene ? "justify-start pt-1" : "justify-end")
        }
        style={{ flexGrow: empty ? 1 : 0, flexBasis: 0 }}
      >
        {empty ? (
          writingScene ? (
            <div className="w-full max-w-[680px] mx-auto" data-testid="home-writing-entry">
              <div className="home-writing-head">
                <div className="min-w-0">
                  <p className="home-writing-eyebrow">开始新写作</p>
                  <p className="home-writing-copy">直接起稿、从已有来源带入，或先做专题研究。</p>
                </div>
                <button
                  type="button"
                  className="shrink-0 text-[11px] text-primary hover:underline"
                  onClick={() => onNavigate("writing")}
                  data-home-writing-all=""
                >
                  所有稿件
                </button>
              </div>
              <div className="home-writing-entries">
                <button
                  type="button"
                  className="home-writing-entry-card"
                  disabled={writingHomeBusy}
                  onClick={() => void startWritingFromHome()}
                  data-home-writing-entry="quick"
                >
                  <strong>{writingHomeBusy ? "正在创建…" : "直接开始写"}</strong>
                  <span>先写下第一句，结构稍后再补。</span>
                </button>
                <button
                  type="button"
                  className="home-writing-entry-card"
                  onClick={() => openWritingEntry("sources")}
                  data-home-writing-entry="source"
                >
                  <strong>带入内容</strong>
                  <span>对话、工作记录、任务、知识、素材。</span>
                </button>
                <button
                  type="button"
                  className="home-writing-entry-card"
                  onClick={() => openWritingEntry("research")}
                  data-home-writing-entry="research"
                >
                  <strong>专题研究</strong>
                  <span>检索计划、来源与研究简报。</span>
                </button>
              </div>
              {writingHomeError ? (
                <p className="home-writing-error" role="status">
                  打开写作页失败：{writingHomeError}
                </p>
              ) : null}
              <div className="home-writing-recent" data-home-writing-recent="">
                <span className="home-writing-label">最近稿件</span>
                {writingRecentLoading ? (
                  <p className="home-writing-note">正在读取稿件…</p>
                ) : writingRecentError ? (
                  <p className="home-writing-error">读取稿件失败：{writingRecentError}</p>
                ) : writingRecent.length === 0 ? (
                  <p className="home-writing-note">还没有稿件。直接开始写会创建一份空白稿。</p>
                ) : (
                  writingRecent.map((item) => (
                    <button
                      key={item.writing_id}
                      type="button"
                      className="home-writing-recent-item"
                      onClick={() => openRecentWriting(item.writing_id)}
                      data-home-writing-recent-item={item.writing_id}
                    >
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      <span className="shrink-0 text-[10px] text-outline">{item.status}</span>
                    </button>
                  ))
                )}
              </div>
              {writingThreads.length > 0 ? (
                <div className="home-writing-threads" data-home-writing-threads="">
                  <span className="home-writing-label">写作对话</span>
                  {writingThreads.map((thread) => (
                    <div className="home-writing-thread" key={thread.id}>
                      <span className="min-w-0 flex-1 truncate">{thread.title || "未命名对话"}</span>
                      <button
                        type="button"
                        className="shrink-0 text-[10.5px] text-primary hover:underline"
                        onClick={() => useHomeThreadForWriting(thread)}
                        data-use-thread-for-writing={thread.id}
                      >
                        带入写作
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div
              className="w-full max-w-[660px] mx-auto flex items-center gap-5 pb-1"
              data-testid="home-empty-slogan"
            >
              <span className="home-rule flex-1" />
              <p className="font-slogan home-slogan-text whitespace-nowrap select-none">
                坚持学习人生的有无限可能
              </p>
              <span className="home-rule-right flex-1" />
            </div>
          )
        ) : null}
      </div>

      {/* 对话流（=对话历史）与右侧轮次索引条 */}
      <HomeChatMessages
        questions={questions}
        cancelRequested={cancelRequested}
        onBranchNewThread={onBranchNewThread}
        onNavigate={onNavigate}
        cancel={cancel}
        searchQuery={searchQuery}
        messages={messages}
        busy={busy}
        activeTaskId={activeTaskId}
        setSendNote={setSendNote}
        tipNote={tipNote}
        elapsed={elapsed}
        artifactRoot={artifactRoot}
        approvals={approvals}
        approvalBusy={approvalBusy}
        questionCancelRequested={questionCancelRequested}
        branchBusy={branchBusy}
        ttfb={ttfb}
        pendingApprovals={pendingApprovals}
        atBottom={atBottom}
        activeTurnId={activeTurnId}
        effectiveEngineSessionId={effectiveEngineSessionId}
        streamedTasksRef={streamedTasksRef}
        scrollRef={scrollRef}
        turnAnchors={turnAnchors}
        respondApproval={respondApproval}
        respondQuestion={respondQuestion}
        scrollToLatest={scrollToLatest}
        retryQuery={retryQuery}
        resend={resend}
        copyText={copyText}
        speakText={speakText}
        branchToNewThread={branchToNewThread}
        cancelTaskFromQuestion={cancelTaskFromQuestion}
        modelInitial={modelInitial}
        empty={empty}
        turns={turns}
        jumpToTurn={jumpToTurn}
      />

      {/* 指令坞 */}
      {/* 输入框（对话框） */}
      <HomeChatComposer
        activeTag={activeTag}
        sceneOptions={sceneOptions}
        onChangeTag={onChangeTag}
        onNewThread={onNewThread}
        input={input}
        setInput={setInput}
        busy={busy}
        admission={admission}
        facts={facts}
        modelRoutes={modelRoutes}
        engineProfile={engineProfile}
        modelCatalog={modelCatalog}
        modelBusy={modelBusy}
        modelEffort={modelEffort}
        attachments={attachments}
        attachNote={attachNote}
        mentionQuery={mentionQuery}
        setMentionQuery={setMentionQuery}
        mentionItems={mentionItems}
        mentionBusy={mentionBusy}
        dragging={dragging}
        factsLoading={factsLoading}
        reportInputFocus={reportInputFocus}
        inputRef={inputRef}
        canSubmit={canSubmit}
        rootKindOf={rootKindOf}
        selectModel={selectModel}
        selectEffort={selectEffort}
        addAttachment={addAttachment}
        removeAttachment={removeAttachment}
        pickAttachments={pickAttachments}
        send={send}
        cancel={cancel}
        engineCancelView={engineCancelView}
        generating={generating}
        writingScene={writingScene}
      />

      {/* 空态：快捷入口紧跟输入框，整组落在页面中下部；下方留白把输入区托起来。
          下方留白权重高于上方（0.62→1.15），抵消骨架上部问候块的固定高度，
          否则输入框整体偏上、选择模型时弹层会钻进顶部导航栏（2026-11-30 反馈）。 */}
      {empty && emptyFooter ? <div className="shrink-0">{emptyFooter}</div> : null}
      {empty ? <div className="shrink-0" style={{ flexGrow: 1.15, flexBasis: 0 }} /> : null}

      {/* OD-ARCH-096：模型切换结果改走右下角提示条（60 秒自动关闭、可手动关闭）。 */}
      <StatusToast message={modelNote} onDismiss={() => setModelNote(null)} />
      {sendNote ? <p className="text-[10.5px] text-outline pb-1">{sendNote}</p> : null}
      {starting ? (
        <p className="text-[10.5px] text-outline pb-1">
          正在启动引擎并提交（首次启动可能要几秒）…
        </p>
      ) : null}
      {startingTooLong ? (
        <p
          className="pb-1 text-[10.5px] text-error"
          role="status"
          data-testid="starting-timeout-hint"
        >
          启动已超过 2 分钟，可点取消重试；连续两次建议重启应用。
        </p>
      ) : null}

      {/* OD-ARCH-088 S4：Skill 未预注入的低干扰说明（同一会话只出现一次）。 */}
      {skillHint ? (
        <p
          className="text-[10.5px] text-outline pb-1"
          role="status"
          aria-label={skillHint}
          data-testid="skill-not-injected-hint"
        >
          {skillHint}
        </p>
      ) : null}

      {/* 底部只留真正需要用户处理的状态：模型未开启时给出入口，其余不常驻。 */}
      {admission === "blocked" || admission === "checking" ? (
        <div className="mt-1.5 flex items-center justify-center gap-3 px-1 flex-shrink-0">
          <span className="inline-flex items-center gap-1.5 min-w-0" data-hover-hint={permissionDetail}>
            <Icon name="shield-check" className="w-[13px] h-[13px] text-primary/80 flex-shrink-0" />
            <span className="text-[10.5px] text-outline truncate">
              {admission === "checking" ? "正在连接模型…" : "模型未开启"}
            </span>
          </span>
          {admission === "blocked" ? (
            <button
              onClick={() => onNavigate("settings")}
              className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-[4px] bg-surface-container text-primary text-[10.5px] hover:bg-surface-container-high transition-colors"
            >
              去设置
            </button>
          ) : null}
        </div>
      ) : null}
      {/* OD-SYS-703：引擎闲置只提示，不自动停止（状态变更仅用户触发）。 */}
      {engineIdleHint ? (
        <div
          className="mt-1.5 flex items-center justify-center gap-3 px-1 flex-shrink-0"
          data-testid="engine-idle-hint"
        >
          <span className="text-[10.5px] text-outline truncate">
            引擎闲置中，不占用后台计算；可到设置页停止引擎释放内存
          </span>
          <button
            onClick={() => onNavigate("settings")}
            className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-[4px] bg-surface-container text-primary text-[10.5px] hover:bg-surface-container-high transition-colors"
          >
            去设置
          </button>
        </div>
      ) : null}
      {usage && usage.size > 0 && usage.used / usage.size >= 0.8 ? (
        <p className="text-[10.5px] text-amber-700 text-center pb-1 flex-shrink-0">
          上下文接近上限
        </p>
      ) : null}
      {engineCancel !== null ? (
        <p
          className="text-[10.5px] text-outline text-center pb-1 flex-shrink-0"
          data-hover-hint={describeEngineCancelOutcome(engineCancel).message}
        >
          已取消
        </p>
      ) : null}

      {/* 空对话时的下方留白：与上方留白等分，输入区才真正落在竖直中部
          （只留上方一条会把输入框顶到底部——OD-ARCH-072 首轮实测发现）。 */}
      <div
        aria-hidden="true"
        className="flex-shrink-0 transition-[flex-grow] duration-200 ease-out"
        style={{ flexGrow: empty ? 1 : 0, flexBasis: 0 }}
      />
    </div>
  );
}
