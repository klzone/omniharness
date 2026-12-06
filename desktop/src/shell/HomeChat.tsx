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
  scheduler,
  shell,
} from "../api";
import { listThreadsByTag, type ForkOrigin, type SceneThread } from "../sceneThreads";
import {
  ATTACHMENT_MAX_FILES,
  activeMentionQuery,
  applyMentionPick,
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
import { contextToPayload, knowledgeContextStore } from "../knowledgeContextStore";
import { requestKnowledgeFocus } from "../knowledgeNavigation";
import { ContextIndicator } from "./ContextIndicator";
import { currentEngineSubmitDecision } from "../engineAdmission";
import {
  describeWorkIntent,
  detectWorkIntent,
  detectPeriodReviewTarget,
  previousWeekLabel,
  extractEntryDate,
  periodReviewTargetForPeriod,
  todayDateKey,
  type PeriodReviewTarget,
  type WorkIntent,
} from "../workIntent";
import {
  buildWorklogIndex,
  describeIndex,
  shortText,
  validateVerdict,
  verdictDisplayText,
  type WorklogIndex,
  type WorkRecordVerdict,
} from "../workRecordVerdict";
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
import { BrandMark } from "../components/BrandMark";
import { CategoryPicker } from "./CategoryPicker";
import { ModelPicker } from "./ModelPicker";
import { TurnRail } from "./TurnRail";
import { MarkdownText } from "./MarkdownText";
import { QuestionCard } from "./QuestionCard";
import { ConfirmDialog } from "./ConfirmDialog";
import { StatusToast, type StatusToastMessage, type StatusToastTone } from "./StatusToast";
import {
  addUnknownChunk,
  appendThoughtDelta,
  appendToolActivity,
  formatTimelineTime,
  timelineStatusLabel,
  visibleTimelineEntries,
  type TimelineEntry,
} from "./timelineModel";
import { artifactLinksInText, type ArtifactLink } from "./artifactLinks";
import { SCENES, isSceneKey } from "../scenes";
import type { EngineModelCatalog, ModelRouteListing } from "../types";
import { useChatInputFocus } from "./SceneScaffold";
import type { Scene } from "./Dock";
import {
  decideWorkIntentRoute,
  parseWorkIntentContract,
  pickWorkIntentEffort,
  workIntentDisplayText,
  type WorkIntentEffortEvidence,
  type WorkIntentContract,
} from "../workIntentDecision";
import {
  effortEvidenceFromLoaded,
  effortLabelFor,
  gatedReasoningEffort,
  resolveModelEffortDeclaration,
} from "../modelEffortEvidence";
import type { RecordReview } from "../recordReview";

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

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  taskId?: string;
  state?: TaskState | null;
  stopReason?: string | null;
  error?: string | null;
  /** 非致命提示：轮询中断、结果读取失败、超时等。 */
  notice?: string | null;
  /** 是否允许手动重新查询该任务。 */
  retryable?: boolean;
  /**
   * OD-ARCH-069：当前工具执行状态（「正在调用工具：x（y）」）。
   * 只存展示用的工具名与状态，不存工具入参或结果；任务结束即清空。
   */
  toolNote?: string | null;
  /**
   * OD-UI-711：本轮执行时间线。事件到达时追加，不覆盖；
   * 随消息一起持久化，旧档案没有该字段时照旧渲染。
   */
  timeline?: TimelineEntry[];
  /** OD-ARCH-069：本轮用户输入的原文，仅用于「重发」。 */
  sentText?: string | null;
  /** OD-ARCH-078 S3：提交时刻与到达终态的时刻（毫秒），用于显示本轮耗时。 */
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  /** 分段计时：准备（意图/素材/检索）与提交（启动引擎/排队）各花多久。 */
  timing?: {
    classifyMs?: number | null;
    materialMs?: number | null;
    submitMs?: number | null;
  } | null;
  /**
   * OD-ARCH-079：本轮 turn/end 的会话事件序号，DSH 原生 session/fork 的切点。
   * 只有拿到真实序号才能分支；缺失时按钮禁用，不做本地重放冒充。
   */
  forkSeq?: number | null;
  /**
   * OD-ARCH-103：这条不是模型产出，而是工作台本地确定性处理的回执
   * （例如把记错日期的记录挪到正确日期）。用它区分「本地回执」与「模型输出」。
   */
  local?: boolean;
  /**
   * OD-ARCH-176：这条是宿主按模型意图判定执行后的确定性回执。
   * 与纯本地回执、纯模型输出都不同，界面据此如实标注。
   */
  executed?: boolean;
  /** OD-ARCH-141：本轮注入的知识库卡片引用。 */
  citations?: KnowledgeCitation[];
}

/** 重放进下一轮提示的上文上限（字符）。超出时保留最近的部分。 */

/** 对话滚动区是否已经贴近底部。用于决定是否显示「跳到最新」箭头。 */
function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 48;
}

const STATE_LABEL: Record<TaskState, string> = {
  queued: "排队中",
  starting: "启动中",
  running: "生成中",
  cancelling: "取消中",
  succeeded: "已完成",
  failed: "已失败",
  cancelled: "已取消",
  interrupted: "已中断",
  unknown: "状态未知",
};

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

/** 单条时间线：类型词、标题、展开箭头；展开后才出现状态历史或思考原文。 */
function TimelineEntryRow({
  entry,
}: {
  entry: TimelineEntry & { kind: "tool" | "thought" };
}) {
  const [expanded, setExpanded] = useState(false);
  const isTool = entry.kind === "tool";
  const kindLabel = isTool ? "命令" : "思考";
  const title = (entry.title ?? "").trim() || (isTool ? "未知工具" : "思考过程");
  const statusHistory = entry.statusHistory ?? [];
  return (
    <div className="od-timeline-item" data-testid={"timeline-entry-" + entry.kind}>
      <button
        type="button"
        className="od-timeline-row"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="od-timeline-glyph" aria-hidden="true">
          {isTool ? ">_" : "@@"}
        </span>
        <span className="od-timeline-kind">{kindLabel}</span>
        <span className="od-timeline-title">{title}</span>
        <Icon
          name="chevron-down"
          className={"od-timeline-chevron" + (expanded ? " is-open" : "")}
        />
      </button>
      {expanded ? (
        <div className="od-timeline-detail">
          {isTool ? (
            <div className="od-timeline-history" data-testid="timeline-status-history">
              {statusHistory.map((change, index) => (
                <div key={index} className="od-timeline-history-row">
                  <span className="od-timeline-history-status">
                    {timelineStatusLabel(change.status)}
                  </span>
                  <span className="od-timeline-history-time">
                    {formatTimelineTime(change.at)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="od-timeline-thought">{entry.text ?? ""}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * OD-UI-711 / OD-UI-712：思考与命令各自成组。
 * 收起时每组只显示最新一条，点箭头才展开该组全部条目；正文始终在最前。
 */
function TimelineGroup({
  kind,
  entries,
}: {
  kind: "tool" | "thought";
  entries: Array<TimelineEntry & { kind: "tool" | "thought" }>;
}) {
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  const isTool = kind === "tool";
  const latest = entries[entries.length - 1];
  const latestText = isTool
    ? (latest.title ?? "").trim() || "未知工具"
    : (latest.text ?? "").replace(/\s+/g, " ").trim() || "思考过程";
  const latestStatus = isTool ? (latest.status ?? "").trim() : "";
  return (
    <div className="od-timeline-group" data-testid={"timeline-group-" + kind}>
      <button
        type="button"
        className="od-timeline-row"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="od-timeline-glyph" aria-hidden="true">
          {isTool ? ">_" : "@@"}
        </span>
        <span className="od-timeline-kind">{isTool ? "命令" : "思考"}</span>
        <span className="od-timeline-title">{latestText}</span>
        {latestStatus ? <span className="od-timeline-status">{latestStatus}</span> : null}
        {entries.length > 1 ? (
          <span className="od-timeline-tally">{entries.length}</span>
        ) : null}
        <Icon
          name="chevron-down"
          className={"od-timeline-chevron" + (open ? " is-open" : "")}
        />
      </button>
      {open ? (
        isTool ? (
          <div className="od-timeline-group-body" data-testid="timeline-group-entries">
            {entries.map((entry, index) => (
              <TimelineEntryRow key={(entry.seq ?? entry.kind) + "-" + index} entry={entry} />
            ))}
          </div>
        ) : (
          <div className="od-timeline-group-body is-thought" data-testid="timeline-group-entries">
            {entries.map((entry, index) => (
              <p key={(entry.seq ?? entry.kind) + "-" + index} className="od-timeline-thought">
                {entry.text ?? ""}
              </p>
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}

/**
 * OD-UI-711：助手消息正文前的执行时间线。
 * 思考与命令分两组；收起时各显示最新一条，展开后回看全部条目。
 */
function TimelineView({ timeline: rawTimeline }: { timeline?: TimelineEntry[] | null }) {
  const timeline = Array.isArray(rawTimeline) ? rawTimeline : [];
  const visible = visibleTimelineEntries(timeline);
  if (visible.length === 0) return null;
  const thoughts = visible.filter((entry) => entry.kind === "thought");
  const tools = visible.filter((entry) => entry.kind === "tool");
  return (
    <div className="od-timeline" data-testid="activity-timeline">
      <TimelineGroup kind="thought" entries={thoughts} />
      <TimelineGroup kind="tool" entries={tools} />
    </div>
  );
}

function enabledCategories(facts: AdmissionFacts): string[] {
  const p = facts.permissions;
  return (["local", "private", "public"] as const).filter((k) => p[k]);
}

/** 逐字呈现时的光标（Markdown 结构外单独渲染，避免被当成正文的一部分）。 */
function Caret() {
  return <span className="opacity-50 select-none">▍</span>;
}

/**
 * 逐字呈现（本地呈现效果，OD-ARCH-081 起按 Markdown 渲染）。
 *
 * 说明：DSH 的 **ACP 通道**是「助手消息提交后才发块」，**没有** token 级流式
 * （DSH 网页端的逐字效果走的是它自己的 harness 事件流）。这里在界面层做**逐字显现**，
 * 让观感接近网页端；文本本身仍以引擎返回的**最终正文**为准，不改写、不补全。
 *
 * 逐字与 Markdown 并存的做法：只把**已显现的那一段**交给渲染器，尚未显现的部分
 * 不参与解析，因此不会出现「半张表格先画出来再跳一下」的整段重排；光标挂在
 * Markdown 容器外，不参与语法解析。
 */
function StreamedMarkdown({ text, live }: { text: string; live: boolean }) {
  const [shown, setShown] = useState(live ? 0 : text.length);

  useEffect(() => {
    if (!live) {
      setShown(text.length);
      return;
    }
    if (shown >= text.length) return;
    const step = Math.max(2, Math.ceil(text.length / 80));
    const timer = window.setInterval(() => {
      setShown((n) => Math.min(text.length, n + step));
    }, 16);
    return () => window.clearInterval(timer);
  }, [text, live, shown]);

  return (
    <>
      <MarkdownText text={text.slice(0, shown)} />
      {live && shown < text.length ? <Caret /> : null}
    </>
  );
}

/** OD-UI-713：本轮生成的成果文件；点文件名用系统默认程序打开。 */
function ArtifactLinks({
  text,
  root,
  sinceMs,
  untilMs,
}: {
  text: string;
  root: string;
  sinceMs?: number | null;
  untilMs?: number | null;
}) {
  const [resolvedRoot, setResolvedRoot] = useState("");
  const effectiveRoot = root || resolvedRoot;
  const textLinks = useMemo(
    () => artifactLinksInText(text, effectiveRoot),
    [text, effectiveRoot],
  );
  const [taskLinks, setTaskLinks] = useState<ArtifactLink[]>([]);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (!sinceMs || !untilMs || untilMs <= sinceMs) {
      setTaskLinks([]);
      return;
    }
    let cancelled = false;
    void shell
      .listGeneratedFiles(sinceMs, untilMs)
      .then((res) => {
        if (cancelled) return;
        const base = ((root || res.root) ?? "").replace(/\/+$/, "");
        if (!root && res.root) setResolvedRoot(res.root);
        if (!base) return;
        setTaskLinks(
          (res.items ?? []).map((item) => ({
            path: base + "/" + item.relative_path,
            name: item.file_name,
          })),
        );
      })
      .catch(() => {
        if (!cancelled) setTaskLinks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [root, sinceMs, untilMs]);
  const links = useMemo(() => {
    const merged = [...textLinks];
    for (const item of taskLinks) {
      if (!merged.some((known) => known.path === item.path)) merged.push(item);
    }
    return merged.slice(0, 8);
  }, [textLinks, taskLinks]);
  if (links.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="artifact-links">
      {links.map((link) => (
        <button
          key={link.path}
          type="button"
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-surface-container text-primary text-[11px] hover:bg-surface-container-high transition-colors"
          title={link.path}
          onClick={() => {
            setNote(null);
            void shell.openLocalFile(link.path).catch((e: unknown) => {
              setNote(String(e instanceof Error ? e.message : e));
            });
          }}
        >
          <Icon name="note" className="w-[12px] h-[12px]" />
          <span className="max-w-[220px] truncate">{link.name}</span>
        </button>
      ))}
      {note ? <span className="text-[10.5px] text-outline">{note}</span> : null}
    </div>
  );
}

/**
 * 助手正文（OD-ARCH-048）。
 *
 * web-api 通道会推真实 `text_delta`，此时文本**原样增量渲染**，不再二次切片，
 * 否则观感上会落后于引擎并且掩盖真实时序。ACP 通道没有 token 级流式
 * （消息提交后才发块），此时保留原有的本地逐字显现作为降级。
 */
function AssistantText({
  text,
  live,
  streamed,
  highlightQuery,
}: {
  text: string;
  live: boolean;
  streamed: boolean;
  highlightQuery?: string;
}) {
  // OD-ARCH-104：随手记的判定块是给工作台读的，不能出现在对话里。
  // 流式阶段块可能还没写完（没有闭合标签），此时连同半截一起藏掉。
  const shown = workIntentDisplayText(verdictDisplayText(text));
  if (streamed) {
    return (
      <>
        <MarkdownText text={shown} highlightQuery={highlightQuery} />
        {live ? <Caret /> : null}
      </>
    );
  }
  return highlightQuery ? (
    <MarkdownText text={shown} highlightQuery={highlightQuery} />
  ) : (
    <StreamedMarkdown text={shown} live={live} />
  );
}

/** 出站脱敏提示（OD-ARCH-142/182）：只报类别与处数，不含原文。 */
function maskNoticeFromReceipt(
  masked:
    | {
        id_card?: number;
        phone?: number;
        masker?: { by_type?: Record<string, number> } | null;
      }
    | null
    | undefined,
): string | null {
  if (!masked) return null;
  const parts: string[] = [];
  const labels: Record<string, string> = {
    PERSON: "人名",
    NAME: "人名",
    BRANCH: "机构",
    ORG: "组织",
    CUSTOM: "自定义词",
    EMAIL: "邮箱",
    BANKCARD: "银行卡",
    IDCARD: "身份证号",
    PHONE: "手机号",
    AMOUNT: "金额",
  };
  const idCard = masked.id_card ?? 0;
  const phone = masked.phone ?? 0;
  if (idCard > 0) parts.push("身份证号 " + idCard + " 处");
  if (phone > 0) parts.push("手机号 " + phone + " 处");
  for (const [kind, count] of Object.entries(masked.masker?.by_type ?? {})) {
    if (count <= 0) continue;
    if (kind === "IDCARD" && idCard > 0) continue;
    if (kind === "PHONE" && phone > 0) continue;
    parts.push((labels[kind] ?? kind) + " " + count + " 处");
  }
  return parts.length > 0 ? "已自动脱敏（" + parts.join("、") + "）。" : null;
}

/** 复核结果的展示行（OD-ARCH-176：质量分析与分类同一调用返回）。 */
function formatRecordReviewLines(review: RecordReview | null): string[] {
  if (!review) return [];
  const lines: string[] = [];
  if (review.errors.length > 0) lines.push("错误提醒：" + review.errors.join("；"));
  if (review.missing.length > 0) lines.push("建议补充：" + review.missing.join("、"));
  if (review.task.suggest && review.task.title) {
    lines.push("发现任务：" + review.task.title + "。要创建任务吗？回复「创建」或「不用」。");
  }
  if (review.question) lines.push(review.question);
  return lines;
}

/**
 * 消息下方的操作条（OD-ARCH-078 S3）：低对比度小按钮，鼠标悬停才显出强调色。
 * 引擎不支持的动作用 disabled + title 说明原因，不假装能点。
 */
function TipButton({
  icon,
  label,
  title,
  onClick,
  disabled = false,
}: {
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  title?: string;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-hover-hint={title ?? label}
      aria-label={label}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] text-outline hover:text-primary hover:bg-surface-container transition-colors disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-outline"
    >
      <Icon name={icon} className="w-[13px] h-[13px]" />
      <span>{label}</span>
    </button>
  );
}

/** 本轮耗时：从提交到终态（毫秒）。缺任一端就不显示，不估算。 */
function elapsedText(startedAtMs?: number | null, endedAtMs?: number | null): string | null {
  if (!startedAtMs || !endedAtMs || endedAtMs < startedAtMs) return null;
  const sec = (endedAtMs - startedAtMs) / 1000;
  return sec < 60 ? `本轮 ${sec.toFixed(1)} 秒` : `本轮 ${Math.round(sec)} 秒`;
}

/** 分段计时：毫秒级短耗时显示 ms，长耗时显示秒。 */
function durationText(ms?: number | null): string | null {
  if (ms === undefined || ms === null || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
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
  const [attachments, setAttachments] = useState<AttachmentInput[]>([]);
  /**
   * 附件列表的同步镜像（OD-ARCH-077）。
   * 拖拽一次会并发触发多个 addAttachment；只读 state 闭包会让每个调用都看到旧数组，
   * 于是能突破 5 个上限或重复加入同一个文件。这里用 ref 作为当前事实，读写同一份。
   */
  const attachmentsRef = useRef<AttachmentInput[]>([]);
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
  /** OD-ARCH-141 S6：点击回答里的引用卡时，在对话内预览卡片正文。 */
  const [citationPreview, setCitationPreview] = useState<KnowledgeVaultNote | null>(null);
  /** KUI-01：最近一轮知识检索的档位与深度预算；无数据时显示「—」。 */
  const [knowledgeMeta, setKnowledgeMeta] = useState<{
    mode: "fast" | "deep";
    budgetUsed: number | null;
    budgetCap: number | null;
  } | null>(null);
  /**
   * KUI-01 旧请求失效：每次发送递增 seq；检索返回后与当前线程一起校验，
   * 不一致就丢弃这次 knowledgeContext/citations，避免旧返回盖到新回答。
   */
  const sendSeqRef = useRef(0);
  const threadKeyRef = useRef(threadKey);
  threadKeyRef.current = threadKey;
  const aliveRef = useRef(true);
  // 知识库页「设为 AI 范围」写的是 store 的当前线程；这里把两边的线程键对齐。
  useEffect(() => {
    knowledgeContextStore.setThread(threadKey);
  }, [threadKey]);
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
  /**
   * 本轮意图判定的上下文（OD-ARCH-176）。
   *
   * 模型先理解这句话，再由宿主按判定执行；按 taskId 存，轮询与提交的闭包
   * 各不相同也能对上；done 置位后不再重放，「重新查询」不会把同一句记两遍。
   */
  const classifyPendingRef = useRef<
    Map<
      string,
      {
        userText: string;
        week: string;
        today: string;
        index: WorklogIndex;
        picked: AttachmentInput[];
        startedAtMs: number;
        done: boolean;
      }
    >
  >(new Map());

  /** 落盘后等待用户回复的复核（任务建议 / 补充要素）；下一条消息优先当作答复。 */
  const pendingReviewRef = useRef<{
    recordId: string;
    date: string;
    entryIndex: number;
    week: string;
    index: number;
    text: string;
    taskTitle: string;
  } | null>(null);
  /** 意图判定这一轮的流式原文（按任务号），供终态判定用；终态处理完即清。 */
  const classifyRawRef = useRef<Map<string, string>>(new Map());
  /** 周期复盘这一轮的写入上下文（OD-WR-505）。 */
  const periodPendingRef = useRef<
    Map<
      string,
      { target: PeriodReviewTarget; recordCount: number; taskCount: number; done: boolean }
    >
  >(new Map());
  /** 周期复盘这一轮的流式原文，供结果回读失败时兜底校验。 */
  const periodRawRef = useRef<Map<string, string>>(new Map());
  /** 重新生成周期复盘草稿前的确认；已确认复盘在提交前直接拒绝。 */
  const [periodConfirm, setPeriodConfirm] = useState<{
    text: string;
    picked: AttachmentInput[];
    target: PeriodReviewTarget;
  } | null>(null);
  /**
   * 分类拿不准时的宿主提问（OD-ARCH-176）：note 与 instruction 边界模糊，
   * 不猜是否落盘，用现有提问卡让用户选「记下来 / 不记」。
   */
  const [noteAsk, setNoteAsk] = useState<{
    text: string;
    picked: AttachmentInput[];
    contract: WorkIntentContract | null;
    week: string;
    today: string;
    index: WorklogIndex;
    questionId: string;
  } | null>(null);

  /**
   * 宿主用的时区偏移（分钟）。日期识别必须与宿主同一口径：宿主按设置里的
   * `utc_offset_minutes` 判定「今天」与周次，界面若按浏览器时区算，跨时区时
   * 会把合法补录判成「晚于今天」或错周。读到之前用浏览器本地时区（默认一致）。
   */
  const tzOffsetRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    scheduler
      .getConfig()
      .then((snap) => {
        if (alive) tzOffsetRef.current = snap.config.utc_offset_minutes;
      })
      .catch(() => {
        // 读不到就用浏览器时区，不阻断记录。
      });
    return () => {
      alive = false;
    };
  }, []);

  // 切换会话（threadKey 变化）时载入该会话的消息。
  useEffect(() => {
    setMessages(normalizeLoadedMessages(initialMessages));
    setSkillHint(null);
    // 换会话后，上一轮还没执行的判定不再适用：丢掉，免得旧索引落到新对话里。
    classifyPendingRef.current.clear();
    classifyRawRef.current.clear();
    setNoteAsk(null);
    periodPendingRef.current.clear();
    periodRawRef.current.clear();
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

  const canSubmit = admission === "ready" && !busy;

  /** OD-ARCH-050：区分「正在读」与「读失败」——刷新期间保留上一次事实，不再闪成「未识别」。 */
  const [factsLoading, setFactsLoading] = useState(false);
  const factsRef = useRef<AdmissionFacts | null>(null);
  useEffect(() => {
    factsRef.current = facts;
  }, [facts]);

  /**
   * 工作记录场景的思考档位：保留 OD-ARCH-176 的意图策略，并为 `off` 叠加
   * 同一份两层能力证据。证据明确不含 `off` 时传 null；其它情况仍传 `off`。
   */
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

  const pickRoutedWorkIntentEffort = useCallback((intent: string): string | null => {
    return pickWorkIntentEffort({
      intent,
      userSelected: effortTouchedRef.current,
      selectedEffort: modelEffortRef.current,
      evidence: currentEffortEvidence(),
    });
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
      if (classifyPendingRef.current.has(event.omni_task_id)) {
        classifyRawRef.current.set(
          event.omni_task_id,
          (classifyRawRef.current.get(event.omni_task_id) ?? "") + delta,
        );
      }
      if (periodPendingRef.current.has(event.omni_task_id)) {
        periodRawRef.current.set(
          event.omni_task_id,
          (periodRawRef.current.get(event.omni_task_id) ?? "") + delta,
        );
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
   * 周期复盘终态落盘（OD-WR-505）。
   *
   * 模型只交正文；标题深度、引用编号真实性与空周期声明由宿主校验。已确认的
   * 复盘在宿主侧拒绝覆盖，这里把原因原样带回。
   */
  const executePeriodReview = useCallback(
    async (
      ctx: { target: PeriodReviewTarget; recordCount: number; taskCount: number },
      content: string,
    ): Promise<string | null> => {
      const text = content.trim();
      if (!text) return "模型没有返回复盘正文，本次未生成周期复盘。";
      try {
        const receipt = await shell.worklogPeriodReviewGenerate(
          ctx.target.period,
          ctx.target.start,
          ctx.target.end,
          text,
        );
        const parts = [
          "已写入周期复盘草稿（" + receipt.period + " " + receipt.range + "）：引用 " +
            receipt.record_ids.length + " 条记录、" + receipt.task_ids.length + " 个任务。",
          receipt.path,
          "当前状态为草稿；到「工作记录 → 周期复盘」确认归档。",
        ];
        if (receipt.backup) parts.push("旧草稿已备份到 " + receipt.backup + "。");
        if (ctx.recordCount === 0 && ctx.taskCount === 0) {
          parts.push("本周期没有记录或任务，复盘按「本周期无记录」落盘。");
        }
        return parts.join("\n");
      } catch (e) {
        return "周期复盘没有写入：" + String(e) + "。已保留原有文件（如有）。";
      }
    },
    [],
  );

  const settlePeriodReview = useCallback(
    async (taskId: string, content: string): Promise<string | null> => {
      const ctx = periodPendingRef.current.get(taskId);
      if (!ctx || ctx.done) return null;
      ctx.done = true;
      try {
        const raw = content.trim() ? content : (periodRawRef.current.get(taskId) ?? "");
        return await executePeriodReview(ctx, raw);
      } finally {
        periodPendingRef.current.delete(taskId);
        periodRawRef.current.delete(taskId);
      }
    },
    [executePeriodReview],
  );

  /**
   * 终态后按任务号取回这一轮的上下文，执行判定（OD-ARCH-104）。
   *
   * 每个任务只执行一次：\`done\` 置位并删除上下文后，「重新查询」再跑一遍终态
   * 处理也不会把同一句记两遍。
   */
  /** OD-WR-105：按记录提取任务/素材候选（用户明确说“创建任务”时使用）。 */
  const analyzeRecordAfterWrite = useCallback(async (recordId: string, messageId: string) => {
    const finish = (text: string) =>
      setMessages((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, text: m.text + text } : m)),
      );
    try {
      const prep = await shell.workRecordAnalyzePrepare(recordId);
      const workspace = await shell.prepareWorkspaceDir();
      if (!workspace.ok || !workspace.workspace_dir) return;
      const receipt = await host.submitTask({
        promptText: prep.prompt,
        intent: "worklog_extract",
        workspaceDir: workspace.workspace_dir,
        userInputText: prep.user_input_text,
        // OD-ARCH-176：工作记录相关的分析轮默认模型直出；用户选过档位则按所选。
        // 声明集合明确不含 off 时降为跟随模型默认，避免运行期拒绝整轮。
        reasoningEffort: pickRoutedWorkIntentEffort("analyze"),
        effortEvidence: currentEffortEvidence(),
        provider: factsRef.current?.provider ?? null,
        model: factsRef.current?.model ?? null,
      });
      let status = await host.taskStatus(receipt.omni_task_id);
      for (
        let i = 0;
        i < 600 && !(TERMINAL_STATES as readonly string[]).includes(String(status.status));
        i += 1
      ) {
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
        status = await host.taskStatus(receipt.omni_task_id);
      }
      if (status.status !== "succeeded") {
        await shell.workRecordAnalyzeFailed(recordId).catch(() => undefined);
        finish("；任务候选未生成：" + status.status);
        return;
      }
      const result = await host.taskResult(receipt.omni_task_id);
      if (!result.content.trim()) {
        await shell.workRecordAnalyzeFailed(recordId).catch(() => undefined);
        finish("；任务候选未生成：模型没有返回结果。");
        return;
      }
      const applied = await shell.workRecordAnalyzeApply(recordId, result.content);
      finish(
        applied.staged.length > 0
          ? "；已生成 " + applied.staged.length + " 条任务候选，请到工作记录页审核。"
          : "；没有提取到任务候选。",
      );
    } catch (e) {
      finish("；任务候选生成失败：" + String(e));
    }
  }, []);

  interface VerdictExecution {
    /** 给用户看的确定性回执；null 表示这一轮没有产生写入。 */
    outcome: string | null;
    /** 判定是否通过宿主校验。分类轮拿不准时据此转提问，而不是猜着写。 */
    checkOk: boolean;
    reason: string;
    /** 真正追加成功的条目（用于任务候选与确认展示）。 */
    appended: Array<{
      recordId: string;
      date: string;
      week: string;
      index: number;
      text: string;
    }>;
  }

  /**
   * 执行一份已经解析好的随手记判定（OD-ARCH-176 起由意图分类直接带回）。
   *
   * 任何不合规都停在校验层：不写盘，并把原因交回调用方；写入仍只走宿主命令。
   */
  const executeVerdictPlan = useCallback(
    async (
      ctx: { userText: string; week: string; today: string; index: WorklogIndex },
      verdict: WorkRecordVerdict | null,
    ): Promise<VerdictExecution> => {
      const check = validateVerdict(verdict, ctx, ctx.index);
      if (!check.ok) {
        return { outcome: null, checkOk: false, reason: check.reason, appended: [] };
      }
      const plan = check.plan;
      if (plan.append.length === 0 && plan.move.length === 0 && plan.merge.length === 0) {
        return { outcome: null, checkOk: true, reason: "", appended: [] };
      }
      const lines: string[] = [];
      const problems: string[] = [];
      const appended: VerdictExecution["appended"] = [];

      // 并入先于移动：并入不增删条目、不改序号；移动会改变序号，追加会新增条目。
      for (const record of plan.merge) {
        try {
          const receipt = await shell.worklogMerge({
            week: record.week,
            date: record.date,
            index: record.index,
            expectText: record.expectText,
            text: record.text,
          });
          if (!receipt.ok || !receipt.merged) {
            problems.push(
              "「" + shortText(record.text, 16) + "」没有并入 " + record.date + " 第 " +
                (record.index + 1) + " 条：" + (receipt.error || "宿主未确认") + "。文件保持原样。",
            );
            continue;
          }
          lines.push(
            "· 并入 " + receipt.date + " 第 " + (receipt.index + 1) + " 条：" +
              shortText(receipt.added, 30),
          );
        } catch (e) {
          problems.push("「" + shortText(record.text, 16) + "」并入失败：" + String(e) + "。");
        }
      }

      if (plan.move.length > 0) {
        try {
          const receipt = await shell.worklogMoveMany({
            week: ctx.week,
            moves: plan.move.map((mv) => ({
              date: mv.date,
              index: mv.index,
              to: mv.to,
              expectText: mv.expectText,
            })),
          });
          if (!receipt.ok) {
            problems.push("移动没有执行：" + (receipt.error || "宿主未确认") + "。文件保持原样。");
          } else {
            for (const mv of receipt.moves) {
              lines.push("· " + mv.from_date + " → " + mv.to_date + "：" + shortText(mv.text, 30));
            }
          }
        } catch (e) {
          problems.push("移动失败：" + String(e) + "。文件保持原样。");
        }
      }

      for (const record of plan.append) {
        try {
          const receipt = await shell.worklogAppend(record.text, undefined, record.date);
          if (!receipt.ok || !receipt.appended) {
            problems.push(
              "「" + shortText(record.text, 16) + "」没有记下来：" +
                (receipt.error || "宿主未确认写入") + "。",
            );
            continue;
          }
          lines.push("· 记入 " + receipt.date + "：" + shortText(record.text, 30));
          if (receipt.record_id) {
            appended.push({
              recordId: receipt.record_id,
              date: receipt.date,
              week: receipt.week,
              index: receipt.entry_index,
              text: record.text,
            });
          }
          if (receipt.masked) {
            lines.push("  （已自动脱敏，身份证号 " + receipt.masked_id_card + " 处、手机号 " + receipt.masked_phone + " 处）");
          }
        } catch (e) {
          problems.push("「" + shortText(record.text, 16) + "」写入失败：" + String(e) + "。");
        }
      }

      const parts: string[] = [];
      if (lines.length > 0) {
        parts.push("工作台已按判定执行：" + "\n" + lines.join("\n"));
      } else if (problems.length === 0) {
        parts.push("这一句没有产生写入。");
      }
      if (problems.length > 0) parts.push(problems.join(" "));
      return { outcome: parts.join("\n\n") || null, checkOk: true, reason: "", appended };
    },
    [],
  );

  /**
   * 把一条 note 判定执行并展示（OD-ARCH-176）。
   *
   * `confirmed=false` 时，校验不过就转提问，绝不擅自按原文落盘；
   * 只有用户明确确认后才允许原文兜底写入。
   */
  const finishNote = useCallback(
    async (params: {
      messageId: string;
      ctx: { userText: string; week: string; today: string; index: WorklogIndex };
      picked: AttachmentInput[];
      contract: WorkIntentContract | null;
      confirmed: boolean;
    }): Promise<void> => {
      const { messageId, ctx, picked, contract, confirmed } = params;
      const emit = (text: string, notice: string | null = null) => {
        if (messageId) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? { ...m, text, notice, retryable: false, executed: true, local: false }
                : m,
            ),
          );
        } else {
          setMessages((prev) => [
            ...prev,
            { id: nextId(), role: "assistant", executed: true, text, notice },
          ]);
        }
      };
      const ask = () => {
        setNoteAsk({
          text: ctx.userText,
          picked,
          contract,
          week: ctx.week,
          today: ctx.today,
          index: ctx.index,
          questionId: "note-ask-" + nextId(),
        });
        if (messageId) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? { ...m, notice: "没有把握把这条当工作记录，先确认。" }
                : m,
            ),
          );
        } else {
          setMessages((prev) => [
            ...prev,
            {
              id: nextId(),
              role: "assistant",
              local: true,
              text: "没有把握把这条当工作记录，先确认。",
            },
          ]);
        }
      };

      const run = await executeVerdictPlan(ctx, contract?.record ?? null);
      if (run.checkOk && run.outcome) {
        const lines: string[] = [];
        for (const entry of run.appended) {
          lines.push("已记录到 " + entry.date + "：" + entry.text);
        }
        if (lines.length === 0) lines.push(run.outcome);
        lines.push(...formatRecordReviewLines(contract?.review ?? null));
        const last = run.appended[run.appended.length - 1];
        const review = contract?.review ?? null;
        const wantsFollowUp =
          !!review &&
          (review.task.suggest ||
            review.errors.length > 0 ||
            review.missing.length > 0 ||
            review.question.length > 0);
        if (last && wantsFollowUp) {
          pendingReviewRef.current = {
            recordId: last.recordId,
            date: last.date,
            entryIndex: last.index,
            week: last.week,
            index: last.index,
            text: last.text,
            taskTitle: review!.task.title,
          };
        }
        emit(lines.join("\n"));
        return;
      }

      if (!confirmed) {
        ask();
        return;
      }

      // 用户明确确认过「记下来」：判定结构不可用时，才按原文记到用户说的那天。
      const guess = extractEntryDate(ctx.userText, new Date(), tzOffsetRef.current);
      const date = guess?.date ?? ctx.today;
      try {
        const receipt = await shell.worklogAppend(ctx.userText, undefined, date);
        if (!receipt.ok || !receipt.appended) {
          emit("这条没有记下来：" + (receipt.error || "宿主未确认写入") + "。");
          return;
        }
        const lines = ["已记录到 " + receipt.date + "：" + ctx.userText];
        const review = contract?.review ?? null;
        lines.push(...formatRecordReviewLines(review));
        const wantsFollowUp =
          !!review &&
          (review.task.suggest ||
            review.errors.length > 0 ||
            review.missing.length > 0 ||
            review.question.length > 0);
        if (receipt.record_id && wantsFollowUp) {
          pendingReviewRef.current = {
            recordId: receipt.record_id,
            date: receipt.date,
            entryIndex: receipt.entry_index,
            week: receipt.week,
            index: receipt.entry_index,
            text: ctx.userText,
            taskTitle: review!.task.title,
          };
        }
        emit(lines.join("\n"));
      } catch (e) {
        emit("这条没有记下来：" + String(e) + "。");
      }
    },
    [executeVerdictPlan],
  );

  /** 用户在提问卡上确认后执行；不确认就明确表示不记。 */
  const answerNoteAsk = useCallback(
    async (selected: string[], _custom: string) => {
      const ask = noteAsk;
      if (!ask) return;
      setNoteAsk(null);
      const wants = selected.includes("记下来");
      if (!wants) {
        setMessages((prev) => [
          ...prev,
          { id: nextId(), role: "assistant", local: true, text: "好的，这条不记为工作记录。" },
        ]);
        return;
      }
      await finishNote({
        messageId: "",
        ctx: { userText: ask.text, week: ask.week, today: ask.today, index: ask.index },
        picked: ask.picked,
        contract: ask.contract,
        confirmed: true,
      });
    },
    [noteAsk, finishNote],
  );

  /**
   * 分类判定为 report / period-review 后，宿主汇集材料并入稿。
   *
   * 这不是分类的二次调用：分类只回意图；这里按周报场景既有路径准备材料
   * 与输出契约，再提交起草轮。period-review 的材料汇集与落盘复用 OD-WR-505。
   */
  const submitRoutedWorkIntent = useCallback(
    async (
      action: "report" | "period-review",
      userText: string,
      picked: AttachmentInput[],
      reviewTarget: PeriodReviewTarget | null,
      startedAtMs: number,
    ): Promise<void> => {
      if (!preset) return;
      const routedStartedAt = Date.now();
      let worklog: { week: string; exists: boolean; content: string } | null = null;
      let periodContext: {
        target: PeriodReviewTarget;
        material: string;
        recordCount: number;
        taskCount: number;
        taskStats: { completed: number; uncompleted: number; overdue: number };
        priorReviews: string[];
      } | null = null;
      let notice = "";
      try {
        if (action === "report") {
          const week = await shell.worklogReadWeek();
          worklog = { week: week.week, exists: week.exists, content: week.content };
          notice = week.exists
            ? "已带上 " + week.week + " 的工作记录（" + week.content.length + " 字符）。"
            : week.week + " 还没有工作记录，周报只能如实说明这一点。";
        } else {
          if (!reviewTarget) {
            setMessages((prev) => [
              ...prev,
              {
                id: nextId(),
                role: "assistant",
                text: "请告诉我复盘哪个周期（本周 / 本月 / 本季度 / 今年）。",
              },
            ]);
            return;
          }
          const collected = await shell.worklogPeriodReviewCollect(
            reviewTarget.period,
            reviewTarget.start,
            reviewTarget.end,
          );
          periodContext = {
            target: reviewTarget,
            material: collected.material,
            recordCount: collected.record_count,
            taskCount: collected.task_count,
            taskStats: collected.task_stats,
            priorReviews: collected.prior_reviews,
          };
          notice =
            "已带上 " + reviewTarget.label + " 的 " + collected.record_count +
            " 条正式记录与 " + collected.task_count + " 个任务。";
        }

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
            workspaceNoteRef.current ?? "无法为引擎提供工作目录（宿主未返回可用目录）。",
          );
        }
        const session = engineSessionIdRef.current;
        const continuation = Boolean(session);
        let promptText = composeConversationPrompt({
          preset,
          turns: continuation
            ? []
            : messagesRef.current.map((m) => ({ role: m.role, text: m.text })),
          current: composeWithAttachments(userText, picked),
          continuation,
          mode: action,
          periodReview: periodContext
            ? {
                period: periodContext.target.period,
                label: periodContext.target.label,
                start: periodContext.target.start,
                end: periodContext.target.end,
                material: periodContext.material,
                recordCount: periodContext.recordCount,
                taskCount: periodContext.taskCount,
                taskStats: periodContext.taskStats,
                priorReviews: periodContext.priorReviews,
              }
            : null,
          worklog,
        });
        promptText = await withHabitInjection(promptText, activeTag);
        const effort = pickRoutedWorkIntentEffort(action);
        const factsNow = factsRef.current;
        setBusy(true);
        resetCancelState();
        setMaskerWarning(null);
        const submitStartedAt = Date.now();
        const receipt = await host.submitTask({
          promptText,
          workspaceDir: dir,
          intent: isSceneKey(activeTag) ? SCENES[activeTag].scenario : undefined,
          userInputText: picked.length > 0 ? attachmentScanText(userText, picked) : userText,
          engineSessionId: session,
          reasoningEffort: effort,
          effortEvidence: currentEffortEvidence(),
          provider: factsNow?.provider ?? null,
          model: factsNow?.model ?? null,
        });
        const submitMs = Date.now() - submitStartedAt;
        if (receipt.engine_session_id) {
          setLocalEngineSessionId(receipt.engine_session_id);
          onEngineSessionId?.(receipt.engine_session_id);
        }
        setMessages((prev) => [
          ...prev,
          {
            id: nextId(),
            role: "assistant",
            text: "",
            taskId: receipt.omni_task_id,
            state: receipt.status,
            startedAtMs,
            endedAtMs: null,
            timing: {
              classifyMs: Math.max(0, routedStartedAt - startedAtMs),
              materialMs: Math.max(0, submitStartedAt - routedStartedAt),
              submitMs,
            },
            sentText: userText,
            notice:
              [notice, maskNoticeFromReceipt(receipt.privacy_masked)]
                .filter(Boolean)
                .join(" ") || null,
          },
        ]);
        if (periodContext) {
          periodPendingRef.current.set(receipt.omni_task_id, {
            target: periodContext.target,
            recordCount: periodContext.recordCount,
            taskCount: periodContext.taskCount,
            done: false,
          });
        }
        setActiveTaskId(receipt.omni_task_id);
        ownInflightRef.current = receipt.omni_task_id;
        inflightCbRef.current?.(receipt.omni_task_id);
        onTaskCreated?.(receipt.omni_task_id);
      } catch (e) {
        setBusy(false);
        setMessages((prev) => [
          ...prev,
          {
            id: nextId(),
            role: "assistant",
            text: "",
            error: "本次没有出稿：" + String(e),
          },
        ]);
      }
    },
    [preset, projectDir, workspaceDir, resolveWorkspaceDir, activeTag, onEngineSessionId, onTaskCreated],
  );

  /** 终态解析统一意图契约并分流（OD-ARCH-176）。 */
  const settleWorkIntent = useCallback(
    async (taskId: string, content: string): Promise<void> => {
      const ctx = classifyPendingRef.current.get(taskId);
      if (!ctx || ctx.done) return;
      ctx.done = true;
      const raw = content.trim() ? content : (classifyRawRef.current.get(taskId) ?? "");
      classifyPendingRef.current.delete(taskId);
      classifyRawRef.current.delete(taskId);
      const parsed = parseWorkIntentContract(raw);
      const contract = parsed.contract;
      if (!contract) {
        setMessages((prev) =>
          prev.map((m) =>
            m.taskId === taskId
              ? {
                  ...m,
                  text: parsed.visible,
                  notice: "没有读出意图判定，这句没有写入工作记录。",
                  retryable: true,
                }
              : m,
          ),
        );
        return;
      }
      const route = decideWorkIntentRoute(contract.intent);
      const reply = contract.reply || parsed.visible;
      setMessages((prev) =>
        prev.map((m) =>
          m.taskId === taskId
            ? {
                ...m,
                text:
                  reply ||
                  (route.action === "ask"
                    ? "这条要记吗？"
                    : route.action === "note"
                      ? "本条信息已记录。"
                      : "这句没有可用的回复。"),
                notice:
                  route.action === "ask" ? "这句没有写入工作记录。" : null,
              }
            : m,
        ),
      );
      if (route.action === "note") {
        await finishNote({
          messageId: taskId,
          ctx: { userText: ctx.userText, week: ctx.week, today: ctx.today, index: ctx.index },
          picked: ctx.picked,
          contract,
          confirmed: false,
        });
        return;
      }
      if (route.action === "reply") return;
      if (route.action === "ask") {
        setNoteAsk({
          text: ctx.userText,
          picked: ctx.picked,
          contract,
          week: ctx.week,
          today: ctx.today,
          index: ctx.index,
          questionId: "note-ask-" + nextId(),
        });
        setMessages((prev) =>
          prev.map((m) =>
            m.taskId === taskId
              ? { ...m, notice: "没有把握把这条当工作记录，先确认。" }
              : m,
          ),
        );
        return;
      }
      let target: PeriodReviewTarget | null = null;
      if (route.action === "period-review") {
        target =
          detectPeriodReviewTarget(ctx.userText, new Date(), tzOffsetRef.current) ??
          (contract.period
            ? periodReviewTargetForPeriod(contract.period, new Date(), tzOffsetRef.current)
            : null);
      }
      await submitRoutedWorkIntent(route.action, ctx.userText, ctx.picked, target, ctx.startedAtMs);
    },
    [finishNote, submitRoutedWorkIntent],
  );

  /**
   * 终态后回读结果：有限重试；失败给出可见提示与重试入口。
   *
   * 返回宿主给出的正文（读不到返回 null），OD-ARCH-104 的判定执行需要它。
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
          const finalText = await loadResult(taskId, status.status);
          // OD-ARCH-176：意图判定在终态之后执行——模型只交回判定，
          // 写不写、写到哪由这里校验后决定。被用户取消的这一轮不写任何东西。
          if (status.status === "cancelled" || status.status === "interrupted") {
            const pending = classifyPendingRef.current.get(taskId);
            if (pending && !pending.done) {
              pending.done = true;
              // 取消的这一轮不会再执行判定：连索引与流式原文一起丢掉。
              classifyPendingRef.current.delete(taskId);
              classifyRawRef.current.delete(taskId);
              setMessages((prev) =>
                prev.map((m) =>
                  m.taskId === taskId
                    ? { ...m, notice: "本轮已取消，没有判断也没有写入工作记录。" }
                    : m,
                ),
              );
            }
            const periodPending = periodPendingRef.current.get(taskId);
            if (periodPending && !periodPending.done) {
              periodPending.done = true;
              periodPendingRef.current.delete(taskId);
              periodRawRef.current.delete(taskId);
              setMessages((prev) =>
                prev.map((m) =>
                  m.taskId === taskId
                    ? { ...m, notice: "本轮已取消，没有生成周期复盘。" }
                    : m,
                ),
              );
            }
          } else {
            // 回读失败时消息里可能还留着流式收到的判定块 JSON：它会被「复制」
            // 和下一轮上下文带出去。判定执行前先就地剥掉，只留给人看的那段。
            setMessages((prev) =>
              prev.map((m) =>
                m.taskId === taskId && m.role === "assistant"
                  ? { ...m, text: workIntentDisplayText(verdictDisplayText(m.text)) }
                  : m,
              ),
            );
            await settleWorkIntent(taskId, finalText ?? "");
            // 周期复盘同样只在任务成功时落盘；失败的半截输出不写入。
            const periodPending = periodPendingRef.current.get(taskId);
            if (periodPending && !periodPending.done) {
              if (status.status === "succeeded") {
                const periodOutcome = await settlePeriodReview(taskId, finalText ?? "");
                if (periodOutcome) {
                  setMessages((prev) => [
                    ...prev,
                    { id: nextId(), role: "assistant", local: true, text: periodOutcome },
                  ]);
                }
              } else {
                periodPending.done = true;
                periodPendingRef.current.delete(taskId);
                periodRawRef.current.delete(taskId);
                setMessages((prev) =>
                  prev.map((m) =>
                    m.taskId === taskId
                      ? { ...m, notice: "本轮未成功完成，没有生成周期复盘。" }
                      : m,
                  ),
                );
              }
            }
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
            const periodPending = periodPendingRef.current.get(taskId);
            if (periodPending && !periodPending.done) {
              periodPending.done = true;
              periodPendingRef.current.delete(taskId);
              periodRawRef.current.delete(taskId);
              setMessages((prev) =>
                prev.map((m) =>
                  m.taskId === taskId
                    ? { ...m, notice: "本轮未成功完成，没有生成周期复盘。" }
                    : m,
                ),
              );
            }
            const classifyPending = classifyPendingRef.current.get(taskId);
            if (classifyPending && !classifyPending.done) {
              classifyPending.done = true;
              classifyPendingRef.current.delete(taskId);
              classifyRawRef.current.delete(taskId);
              setMessages((prev) =>
                prev.map((m) =>
                  m.taskId === taskId
                    ? {
                        ...m,
                        notice: "本轮没有判断出这句怎么处理，也没有写入工作记录。",
                        retryable: true,
                      }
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
  }, [activeTaskId, loadResult, settleWorkIntent, settlePeriodReview]);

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
    const timer = window.setTimeout(() => setSlowStarting(true), 120_000);
    return () => window.clearTimeout(timer);
  }, [starting]);

  const submitText = useCallback(
    async (
      raw: string,
      picked: AttachmentInput[] = [],
      skipRegenerateConfirm = false,
    ): Promise<boolean> => {
      const text = raw.trim();
      if (!text || busy) return false;
      // KUI-01：发送前固定本轮的 seq 与 thread 范围快照；后续只在仍属本轮时注入。
      const seq = ++sendSeqRef.current;
      const requestThreadKey = threadKey;
      const requestContext = knowledgeContextStore.getContextFor(requestThreadKey);
      const requestPayload = contextToPayload(requestContext);
      const isCurrentRequest = () =>
        aliveRef.current &&
        seq === sendSeqRef.current &&
        requestThreadKey === threadKeyRef.current;
      // 新的输入代表用户已经在对话里作答；未确认的「这条要记吗」随之收起。
      setNoteAsk(null);
      const decision = currentEngineSubmitDecision(text);
      if (!decision.allowed) {
        setMessages((prev) => [
          ...prev,
          { id: nextId(), role: "user", text },
          { id: nextId(), role: "assistant", text: "", error: decision.reason },
        ]);
        return false;
      }
      // OD-WR-505：周期复盘已有文件时，草稿先确认再重新生成；已确认直接拒绝，
      // 不把这一轮送进模型，避免用户以为覆盖成功。
      const reviewTarget =
        preset?.key === "weekly" && detectWorkIntent(text) === "period-review"
          ? detectPeriodReviewTarget(text, new Date(), tzOffsetRef.current)
          : null;
      if (reviewTarget && !skipRegenerateConfirm) {
        try {
          const existing = await shell.worklogPeriodReviewRead(
            reviewTarget.period,
            reviewTarget.start,
            reviewTarget.end,
          );
          if (existing.exists && existing.status === "已确认") {
            setMessages((prev) => [
              ...prev,
              { id: nextId(), role: "user", text },
              {
                id: nextId(),
                role: "assistant",
                text: "",
                error:
                  "该周期复盘已确认，不能重新生成覆盖。" +
                  "如确需更新，请换一个周期或先人工保留确认版。",
              },
            ]);
            return false;
          }
          if (existing.exists && existing.status === "草稿") {
            setPeriodConfirm({ text, picked, target: reviewTarget });
            return false;
          }
        } catch (e) {
          setMessages((prev) => [
            ...prev,
            { id: nextId(), role: "user", text },
            {
              id: nextId(),
              role: "assistant",
              text: "",
              error: "读取已有周期复盘失败：" + String(e) +
                "。为避免覆盖原文件，本次没有生成。",
            },
          ]);
          return false;
        }
      }
      resetCancelState();
      setMaskerWarning(null);
    // OD-ARCH-078 S3：记录提交时刻，完成后算「本轮耗时」。
    const startedAtMs = Date.now();
    setMessages((prev) => [...prev, { id: nextId(), role: "user", text }]);
      setBusy(true);
      setStarting(true);
    const turnStartedAtMs = startedAtMs;
      const token = { aborted: false, noteId: null as string | null };
      submitTokenRef.current = token;
      // 工作记录场景（OD-ARCH-089）：意图由本轮输入判定，不再有手动开关。
      // 声明在 try 之外，失败分支要能把「已落盘」和「模型失败」两件事分开说。
      const weeklyScene = preset?.key === "weekly";
      const intent: WorkIntent | null = weeklyScene ? detectWorkIntent(text) : null;

      // 刚写完的记录：用户下一句若是补充/修正，交给模型做 merge/move，
      // 不再当成新记录；若是明确要建任务，直接走候选提取。
      let pendingHint = "";
      const pendingReview = pendingReviewRef.current;
      if (pendingReview) {
        pendingReviewRef.current = null;
        if (/(不用|不要|取消|不建|算了)/.test(text)) {
          setMessages((prev) => [
            ...prev,
            {
              id: nextId(),
              role: "assistant",
              local: true,
              state: "succeeded",
              text: "好的，不创建任务。",
            },
          ]);
          setBusy(false);
          setStarting(false);
          return true;
        }
        if (/(创建任务|建个任务|加入项目|生成任务|创建|建一个)/.test(text)) {
          const title = (pendingReview.taskTitle || "").trim();
          if (title) {
            try {
              const saved = await shell.taskCreate({
                title,
                source_record_id: pendingReview.recordId,
                source_quote: pendingReview.text,
              });
              setMessages((prev) => [
                ...prev,
                {
                  id: nextId(),
                  role: "assistant",
                  local: true,
                  state: "succeeded",
                  text: "已创建任务：" + saved.task.title + "。去「项目跟踪 → 任务」查看；关联项目后会显示在对应项目下。",
                },
              ]);
            } catch (e) {
              setMessages((prev) => [
                ...prev,
                { id: nextId(), role: "assistant", text: "", error: "创建任务失败：" + String(e) },
              ]);
            }
            setBusy(false);
            setStarting(false);
            return true;
          }
          const noticeId = nextId();
          setMessages((prev) => [
            ...prev,
            {
              id: noticeId,
              role: "assistant",
              local: true,
              state: "succeeded",
              text: "已按这条记录生成任务候选，请到「项目跟踪 → 任务」审核。",
            },
          ]);
          setBusy(false);
          setStarting(false);
          void analyzeRecordAfterWrite(pendingReview.recordId, noticeId);
          return true;
        }
        pendingHint =
          "上一轮刚由工作台保存的记录：" +
          pendingReview.date +
          " 第 " +
          (pendingReview.entryIndex + 1) +
          " 条（" +
          pendingReview.recordId +
          "）。用户这句话是在补充或修正它：优先用 merge 或 move 指向该条，不要重复 append。";
      }

      let worklogNotice: string | null = null;
      /** 周期复盘材料（OD-WR-505）：记录、任务统计与既往复盘标题都由宿主汇集。 */
      let periodContext: {
        target: PeriodReviewTarget;
        material: string;
        recordCount: number;
        taskCount: number;
        taskStats: { completed: number; uncompleted: number; overdue: number };
        priorReviews: string[];
      } | null = null;
      try {
        // note = 模型判这句怎么记，宿主校验后才落盘；
        // report = 先把当周记录读出来，模型才有米下锅。
        // 其它场景与普通对话不进入这套流程，行为不变。
        let worklog: { week: string; exists: boolean; content: string } | null = null;
        if (intent === "note") {
          // OD-ARCH-176：工作记录场景废除「陈述句先落盘」快路径。
          // 每轮先做一次分类调用：note 落盘、instruction/chat 只回复、
          // period-review 再汇集材料出稿；拿不准由宿主提问，不猜着写。
          const weekRead = await shell.worklogReadWeek();
          const today = todayDateKey(new Date(), tzOffsetRef.current);
          let index = buildWorklogIndex(weekRead.content, weekRead.week);
          const prevLabel = previousWeekLabel(weekRead.week);
          if (prevLabel) {
            try {
              const prevRead = await shell.worklogReadWeek(prevLabel);
              if (prevRead.content.trim()) {
                const prevIndex = buildWorklogIndex(prevRead.content, prevRead.week);
                index = {
                  week: weekRead.week,
                  entries: [...prevIndex.entries, ...index.entries],
                };
              }
            } catch {
              // 上一周读不到就只用本周索引，不阻断分类。
            }
          }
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
              workspaceNoteRef.current ?? "无法为引擎提供工作目录（宿主未返回可用目录）。",
            );
          }
          const continuation = Boolean(effectiveEngineSessionId) && !replayNextTurn;
          const classifyPrompt = composeConversationPrompt({
            preset,
            turns: messages.map((m) => ({ role: m.role, text: m.text })),
            current: composeWithAttachments(text, picked),
            continuation,
            mode: "classify",
            noteIndex: {
              week: weekRead.week,
              today,
              entries: describeIndex(index, today),
            },
          });
          const promptText = pendingHint
            ? classifyPrompt + "\n\n" + pendingHint
            : classifyPrompt;
          const factsNow = factsRef.current;
          const effort = pickRoutedWorkIntentEffort("classify");
          const receipt = await host.submitTask({
            promptText,
            workspaceDir: dir,
            intent: isSceneKey(activeTag) ? SCENES[activeTag].scenario : undefined,
            userInputText: picked.length > 0 ? attachmentScanText(text, picked) : text,
            engineSessionId: effectiveEngineSessionId,
            reasoningEffort: effort,
            effortEvidence: currentEffortEvidence(),
            provider: factsNow?.provider ?? null,
            model: factsNow?.model ?? null,
          });
          if (receipt.engine_session_id) {
            setLocalEngineSessionId(receipt.engine_session_id);
            onEngineSessionId?.(receipt.engine_session_id);
          }
          if (token.aborted) {
            try {
              await host.cancelTask(receipt.omni_task_id);
            } catch {
              // 放弃提交时取消失败不改变「这一轮不写盘」的结论。
            }
            return true;
          }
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
              sentText: text,
              notice:
                "已读出 " +
                weekRead.week +
                (prevLabel ? " 与 " + prevLabel : "") +
                " 的 " +
                index.entries.length +
                " 条记录；先判断这句该怎么处理。",
            },
          ]);
          classifyPendingRef.current.set(receipt.omni_task_id, {
            userText: text,
            week: weekRead.week,
            today,
            index,
            picked,
            startedAtMs: turnStartedAtMs,
            done: false,
          });
          setActiveTaskId(receipt.omni_task_id);
          ownInflightRef.current = receipt.omni_task_id;
          inflightCbRef.current?.(receipt.omni_task_id);
          onTaskCreated?.(receipt.omni_task_id);
          return true;
        } else if (intent === "report") {
          try {
            const week = await shell.worklogReadWeek();
            worklog = { week: week.week, exists: week.exists, content: week.content };
            worklogNotice = week.exists
              ? `已带上 ${week.week} 的工作记录（${week.content.length} 字符）。`
              : `${week.week} 还没有工作记录，周报只能如实说明这一点。`;
          } catch (e) {
            // 读不到就说读不到：不拿空材料冒充「本周没做事」。
            worklogNotice = "读取当周工作记录失败：" + String(e) + "；本次周报不会包含本周记录。";
          }
        } else if (intent === "period-review") {
          if (!reviewTarget) {
            throw new Error("没有识别出复盘周期，本次未生成周期复盘。");
          }
          try {
            const collected = await shell.worklogPeriodReviewCollect(
              reviewTarget.period,
              reviewTarget.start,
              reviewTarget.end,
            );
            periodContext = {
              target: reviewTarget,
              material: collected.material,
              recordCount: collected.record_count,
              taskCount: collected.task_count,
              taskStats: collected.task_stats,
              priorReviews: collected.prior_reviews,
            };
            worklogNotice =
              collected.record_count === 0 && collected.task_count === 0
                ? reviewTarget.label + "没有正式记录或任务；复盘只能如实说明。"
                : "已带上 " + reviewTarget.label + " 的 " + collected.record_count +
                  " 条正式记录与 " + collected.task_count + " 个任务（已完成 " +
                  collected.task_stats.completed + " / 未完成 " +
                  collected.task_stats.uncompleted + " / 逾期 " +
                  collected.task_stats.overdue + "）。";
          } catch (e) {
            throw new Error("读取周期复盘材料失败：" + String(e) + "；本次未生成周期复盘。");
          }
        }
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
          // 宿主拒绝准备工作目录的真实原因（通常是「模型端点未获许可」），原样带出，
          // 不要用「数据根未解析」这种会误导的通用文案。
          throw new Error(
            workspaceNoteRef.current ??
              "无法为引擎提供工作目录（宿主未返回可用目录）。",
          );
        }
        // OD-ARCH-141 S5：只有知识意图或显式 @知识库 才检索；失败不阻断提交。
        let knowledgeContext: string | null = null;
        let knowledgeCitations: KnowledgeCitation[] = [];
        let knowledgeNotice: string | null = null;
        if (detectKnowledgeIntent(text)) {
          const classification = classifyQueryMode(text);
          if (classification.mode === "deep") {
            try {
              const deep = await shell.knowledgeDeepQuery(text, requestPayload.topic_hints);
              const assembled = knowledgeContextFor(null, [], deep);
              knowledgeContext = assembled.context;
              knowledgeCitations = assembled.citations;
              knowledgeNotice = knowledgeTierNoticeText(
                classification,
                knowledgeCitations.length,
                deep.gaps,
                deep.sources_trace.filter((source) => source.excerpt.trim().length > 0).length,
              );
              if (isCurrentRequest()) {
                setKnowledgeMeta({
                  mode: "deep",
                  budgetUsed: deep.budget_used,
                  budgetCap: deep.budget_cap,
                });
              }
            } catch (e) {
              knowledgeNotice = "知识库深度检索失败：" + String(e) + "；本轮未注入知识库上下文。";
              if (isCurrentRequest()) {
                setKnowledgeMeta({ mode: "deep", budgetUsed: null, budgetCap: null });
              }
            }
          } else {
            const keyword = knowledgeSearchKeyword(text);
            if (!keyword) {
              knowledgeNotice = "已识别 @知识库，但没有可检索的词；本轮未注入知识库上下文。";
            } else {
              try {
                const search = await shell.knowledgeVaultSearch({
                  keyword,
                  tags: requestPayload.filters.tags,
                  properties: [],
                  wiki_type: requestPayload.filters.wiki_type || undefined,
                });
                // 宿主搜索是字面子串匹配，且会扫到 inbox/索引/用户笔记；这里只保留 AI 建的知识卡。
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
                if (isCurrentRequest()) {
                  setKnowledgeMeta({ mode: "fast", budgetUsed: null, budgetCap: null });
                }
              } catch (e) {
                knowledgeNotice = "知识库检索失败：" + String(e) + "；本轮未注入知识库上下文。";
                if (isCurrentRequest()) {
                  setKnowledgeMeta({ mode: "fast", budgetUsed: null, budgetCap: null });
                }
              }
            }
          }
        }
        // 检索期间可能已卸载组件或切换线程；旧返回不得进入本轮提示词与引用。
        if (!isCurrentRequest()) {
          knowledgeContext = null;
          knowledgeCitations = [];
          knowledgeNotice = null;
        }
        // 提示词：普通对话发上下文本身；带预设的对话用同一套组装器把场景规则、
        // 期望章节与上文（上一轮对话）一起带进去。
        //
        // OD-ARCH-034：续接既有引擎会话时，**不再重放上文**——上下文由引擎会话自己持有，
        // 只发本轮输入；否则（新会话／旧线程／续接失败降级）仍按窗口化重放，保证历史不丢。
        const continuation = Boolean(effectiveEngineSessionId) && !replayNextTurn;
        let promptText = composeConversationPrompt({
          preset,
          turns: messages.map((m) => ({ role: m.role, text: m.text })),
          // 附件正文进这一轮的用户输入：模型看到的正是用户勾选的文件原文。
          current: composeWithAttachments(text, picked),
          continuation,
          // 意图来自本轮输入（OD-ARCH-089 S1）；其它场景恒为完整组装。
          mode: intent ?? "report",
          // 周期复盘的宿主材料与按周期深度的输出契约（OD-WR-505）。
          periodReview: periodContext
            ? {
                period: periodContext.target.period,
                label: periodContext.target.label,
                start: periodContext.target.start,
                end: periodContext.target.end,
                material: periodContext.material,
                recordCount: periodContext.recordCount,
                taskCount: periodContext.taskCount,
                taskStats: periodContext.taskStats,
                priorReviews: periodContext.priorReviews,
              }
            : null,
          // 周报模式带上当周记录（OD-ARCH-089 S2）；随手记带索引（OD-ARCH-104）。
          worklog,
          knowledgeContext,
          knowledgeSkills,
        });
        promptText = await withHabitInjection(promptText, activeTag);
        // 红线扫描只针对**用户原文**：场景预设里的写作规则含有「案件/线索/未公开」等词，
        // 若把整条提示词交上去扫描，规则本身会被误判成敏感内容（OD-ARCH-021 的口径：
        // 扫描用户原始输入，而不是拼好之后的完整提示词）。
        const promptTextWithPending = pendingHint
          ? promptText + "\n\n" + pendingHint
          : promptText;
        // OD-ARCH-176/178：所有提交轮都走同一证据门。起草轮（周报/摘要/复盘）
        // 默认跟随模型默认；普通对话/未分类场景同样先证明档位可用，
        // 未声明时传 null，静默降级。
        const routedEffort = pickRoutedWorkIntentEffort(intent ?? "chat");
        const factsNow = factsRef.current;
        const submitStartedAt = Date.now();
        const receipt = await host.submitTask({
          promptText: promptTextWithPending,
          workspaceDir: dir,
          // OD-ARCH-088：把当前生效场景的 scenario 透传给宿主；无场景时保持既有默认值
          // （不传 intent，由 api 层回落 material_writing）。
          intent: isSceneKey(activeTag) ? SCENES[activeTag].scenario : undefined,
          // 红线扫描必须覆盖附件正文：只扫用户原话会让附件里的禁入内容绕过检查。
          userInputText: picked.length > 0 ? attachmentScanText(text, picked) : text,
          engineSessionId: effectiveEngineSessionId,
          reasoningEffort: routedEffort,
          effortEvidence: currentEffortEvidence(),
          provider: factsNow?.provider ?? null,
          model: factsNow?.model ?? null,
        });
        const submitMs = Date.now() - submitStartedAt;
        // 记住本线程的引擎会话号：下一轮据此续接同一会话（真多轮）。
        if (receipt.engine_session_id) {
          setLocalEngineSessionId(receipt.engine_session_id);
          onEngineSessionId?.(receipt.engine_session_id);
        }
        if (token.aborted) {
          // 用户在启动期间放弃了这次提交：任务号现在才回来，立刻请求取消。
          const mark = (notice: string) =>
            setMessages((prev) =>
              prev.map((m) => (m.id === token.noteId ? { ...m, notice } : m)),
            );
          mark(`已放弃本次提交；引擎仍返回任务号 ${receipt.omni_task_id}，正在请求取消。`);
          try {
            const outcome = await host.cancelTask(receipt.omni_task_id);
            mark(
              `已放弃本次提交；任务 ${receipt.omni_task_id} 已请求取消：` +
                (outcome.note || outcome.phase),
            );
          } catch (e) {
            mark(
              `已放弃本次提交；任务 ${receipt.omni_task_id} 的取消请求失败（需人工确认）：` +
                String(e),
            );
          }
          return true;
        }
        // 续接失败被降级为新建会话时，这一轮**没有**继承旧会话的上文：
        // 下一轮补一次窗口化重放，把历史接回去（引擎侧此时已持有这一轮）。
        const degraded = receipt.session_mode === "degraded";
        setReplayNextTurn(degraded);
        // OD-ARCH-068：宿主对出站文本做过隐私掩码时如实告知（只报类别与数量）。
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
            // OD-ARCH-069：记住本轮原文，供超时后「重发」用（不额外落盘）。
            sentText: text,
            citations: isCurrentRequest() ? knowledgeCitations : [],
            notice: [
              degraded ? "引擎会话已失效，这一轮改用新会话；下一轮会把上文补回去。" : null,
              // OD-ARCH-089：把本轮走的路与落盘结果说清楚，用户不必猜标签去哪了。
              intent ? describeWorkIntent(intent) + "。" : null,
              worklogNotice,
              maskNotice,
              knowledgeNotice,
            ]
              .filter(Boolean)
              .join(" ") || null,
          },
        ]);
        if (periodContext) {
          periodPendingRef.current.set(receipt.omni_task_id, {
            target: periodContext.target,
            recordCount: periodContext.recordCount,
            taskCount: periodContext.taskCount,
            done: false,
          });
        }
        setActiveTaskId(receipt.omni_task_id);
        ownInflightRef.current = receipt.omni_task_id;
        inflightCbRef.current?.(receipt.omni_task_id);
        // 这一轮由引擎新建了一个 DSH 会话：把任务号报给上层，便于在工作台里关联到
        // 「项目与会话」里的引擎会话（引擎会话号从任务台账读，不改宿主协议）。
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
            // OD-ARCH-104：模型这一步没跑起来时什么都没写，直说即可，不要让用户
            // 以为已经记下来了。
            error:
              (intent === "note"
                ? "这句还没有写入工作记录。"
                : intent === "period-review"
                    ? "本次未生成周期复盘。"
                  : "") + String(e),
          },
        ]);
        // 提交被拒绝常常意味着权限/准入发生了变化：重新读一遍宿主事实。
        // 缓存可能还是旧的（权限刚变），先作废再读。
        invalidateEngineFactsCache();
        void refreshAdmission();
        return false;
      } finally {
        setStarting(false);
      }
    },
    [busy, workspaceDir, resolveWorkspaceDir, refreshAdmission, messages, preset, projectDir, onTaskCreated, effectiveEngineSessionId, onEngineSessionId, replayNextTurn, activeTag, threadKey],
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
   * 按场景应用默认思考档（OD-ARCH-068 S3）。
   *
   * 三条安全线：
   *   1. 用户手动选过档就不再覆盖（effortTouchedRef）；
   *   2. 只在引擎空闲时切换——切档要经 setModelRoute 重启引擎，生成中切换会把
   *      正在跑的任务打断（OD-ARCH-048/059 的卡死教训）；
   *   3. 同一场景同一档只应用一次，避免每次读端点事实都重启引擎。
   *   4. 候选与 Profile 就绪后才应用（OD-ARCH-095 S03）：启动瞬间候选为空，
   *      此时切档必然失败；等下一轮 state 更新再试，而不是留下一条失败提示。
   */
  useEffect(() => {
    const wanted = (preset?.thinking ?? "").trim();
    if (!wanted || wanted === "default") return;
    if (effortTouchedRef.current) return;
    if (busy || modelBusy || starting) return;
    if (!facts?.provider || !facts?.model) return;
    if (!engineProfile) return;
    if (modelEffort === wanted) return;
    const mark = `${preset?.key ?? ""}:${wanted}`;
    if (appliedSceneThinkingRef.current === mark) return;
    appliedSceneThinkingRef.current = mark;
    // OD-ARCH-096：这一档是切场景时自动套用的，用户没点任何按钮。
    // 不再弹 60 秒提示条，只在失败时留一条（下面 selectEffort 的 byUser=false 分支保持安静）。
    void selectEffort(wanted, false).then((ok) => {
      // 失败（例如端点刚变、候选还没跟上）时撤销「已应用」标记，让下一轮可以重试；
      // 否则一次失败会让这个场景永久停在旧档位上（OD-ARCH-095 S03）。
      if (!ok && appliedSceneThinkingRef.current === mark) {
        appliedSceneThinkingRef.current = null;
      }
    });
  }, [
    preset?.key,
    preset?.thinking,
    busy,
    modelBusy,
    starting,
    facts,
    modelEffort,
    engineProfile,
    selectEffort,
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
  }, [input, busy, attachments, submitText]);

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
          data-hover-hint={
            "父会话：" +
            forkOrigin.parentSessionId +
            (forkOrigin.atSeq !== null ? "；切点序号：" + forkOrigin.atSeq : "")
          }
          aria-label={
            "本对话由分支创建；父会话 " +
            forkOrigin.parentSessionId +
            (forkOrigin.atSeq !== null ? "；切点序号 " + forkOrigin.atSeq : "")
          }
        >
          <Icon name="branch" className="h-3 w-3 shrink-0" />
          <span className="truncate">由分支创建</span>
          {forkOrigin.atSeq !== null ? (
            <span className="shrink-0">· 切点 {forkOrigin.atSeq}</span>
          ) : null}
        </div>
      ) : null}
      <ContextIndicator
        compact
        threadId={threadKey}
        mode={knowledgeMeta?.mode ?? null}
        budgetUsed={knowledgeMeta?.budgetUsed ?? null}
        budgetCap={knowledgeMeta?.budgetCap ?? null}
        onModify={() => onNavigate("knowledge")}
        onOpenDetail={() => onNavigate("knowledge")}
      />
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
      <div className="relative flex min-h-0 flex-col" style={{ flexGrow: empty ? 0 : 1, flexBasis: 0 }}>
      <div
        ref={scrollRef}
        className="chat-scroll min-h-0 flex-1 overflow-y-auto pr-5 pb-3 space-y-3.5 flex flex-col" style={{ paddingBottom: searchQuery.trim() ? "35vh" : undefined }}
      >
        {messages.map((m, mi) =>
            m.role === "user" ? (
              <div
                key={m.id}
                id={`chat-message-${m.id}`}
                ref={(el) => {
                  turnAnchors.current[m.id] = el;
                }}
                className="flex flex-col items-end max-w-[80%] ml-auto"
              >
                <div className="flex items-start space-x-3">
                  {/* 问句按 Markdown 渲染（OD-ARCH-081 S3）：用户自己贴的列表/代码也能成型；
                      remark-breaks 保留单换行，纯文本问句观感与之前一致。 */}
                  <div className="neu-msg-user rounded-[12px] px-4 py-2.5 text-[14.5px] leading-relaxed text-on-surface min-w-0">
                    <MarkdownText text={m.text} highlightQuery={searchQuery} />
                  </div>
                  <div
                    className="w-7 h-7 rounded-full plate-soft-inset flex items-center justify-center flex-shrink-0"
                    aria-hidden="true"
                  >
                    <BrandMark className="w-[16px] h-[16px]" />
                  </div>
                </div>
                {/* 问句 tips：只保留实际可用的「复制」。撤回/修改需要引擎能删轮，
                    当前适配器没有该接口，按用户要求先去掉，不做假动作。 */}
                <div className="mt-1 flex items-center gap-0.5 pr-10" data-testid="user-message-tips">
                  <TipButton icon="copy" label="复制" onClick={() => void copyText(m.id, m.text)} />
                  {tipNote?.id === m.id ? (
                    <span className="ml-1.5 text-[10.5px] text-outline">{tipNote.text}</span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div
                key={m.id}
                id={`chat-message-${m.id}`}
                className="flex items-start space-x-3 max-w-[80%]"
              >
                <div
                  className="w-7 h-7 rounded-full plate-soft-inset text-primary flex items-center justify-center flex-shrink-0"
                  aria-hidden="true"
                >
                  <span className="font-headline-md text-[11px] font-semibold">
                    {m.local ? "L" : m.executed ? "E" : modelInitial}
                  </span>
                </div>
                <div className="neu-msg-assistant rounded-2xl rounded-tl-sm p-4 text-[15px] text-on-surface space-y-2.5 min-w-0">
                  <div className="flex items-center space-x-2 text-primary font-medium">
                    <Icon name="shield-check" className="w-[15px] h-[15px]" />
                    <span>
                      {m.local
                        ? "工作台本地处理 · 未调用模型"
                        : m.executed
                          ? "工作台已执行 · 模型判定"
                          : "模型输出 · 未复核"}
                      {m.state ? " · " + STATE_LABEL[m.state] : ""}
                      {m.taskId && (pendingApprovals[m.taskId] ?? 0) > 0 ? " · 等待审批中" : ""}
                      {m.taskId && activeTaskId === m.taskId && elapsed > 0 ? ` · 已等待 ${elapsed}s` : ""}
                      {m.taskId && ttfb[m.taskId] !== undefined
                        ? ` · 首字 ${ttfb[m.taskId].toFixed(1)}s`
                        : ""}
                      {m.stopReason ? " · stop=" + m.stopReason : ""}
                    </span>
                  </div>

                  {m.taskId && (approvals[m.taskId] ?? []).length > 0 ? (
                    <div className="space-y-2">
                      {(approvals[m.taskId] ?? []).map((a) => (
                        <div
                          key={a.approvalId}
                          className="rounded-lg bg-surface-container px-3 py-2.5 space-y-2 text-[12px] leading-relaxed"
                          data-testid="approval-card"
                        >
                          <div className="flex items-start space-x-2">
                            <Icon name="shield-check" className="w-4 h-4 text-primary flex-shrink-0 mt-0.5" />
                            <div className="min-w-0 flex-1">
                              <p className="text-on-surface font-medium">
                                这一步需要你确认：{a.toolName || "未知工具"}
                              </p>
                              <p className="text-on-surface-variant">
                                {a.reason || "引擎没有给出原因。"}
                              </p>
                              {a.callId ? (
                                <p className="text-[10.5px] text-outline">请求编号 {a.callId}</p>
                              ) : null}
                            </div>
                          </div>
                          {a.status === "pending" ? (
                            <div className="flex items-center space-x-2">
                              <button
                                type="button"
                                disabled={approvalBusy === a.approvalId}
                                onClick={() => void respondApproval(m.taskId as string, a.approvalId, true)}
                                className="rounded-md bg-primary px-3 py-1 text-[11.5px] font-medium text-on-primary disabled:opacity-50"
                              >
                                允许这一次
                              </button>
                              <button
                                type="button"
                                disabled={approvalBusy === a.approvalId}
                                onClick={() => void respondApproval(m.taskId as string, a.approvalId, false)}
                                className="px-3 py-1 rounded-full bg-surface-container-high text-on-surface text-[11.5px] font-medium disabled:opacity-50"
                              >
                                拒绝
                              </button>
                              {approvalBusy === a.approvalId ? (
                                <span className="text-[11px] text-outline">正在回传…</span>
                              ) : null}
                            </div>
                          ) : (
                            <p className="text-[11px] text-outline">
                              {a.status === "allowed"
                                ? "已允许这一次，任务继续。"
                                : a.status === "rejected"
                                  ? "已拒绝；引擎按自己的语义结束本轮。"
                                  : "该请求已失效（引擎撤回了它）。"}
                            </p>
                          )}
                          {a.error ? (
                            <p className="text-[11px] text-error">
                              回传失败，仍待决定：{a.error}
                            </p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {m.taskId ? (
                    (questions[m.taskId] ?? []).map((q) => (
                      <QuestionCard
                        key={q.questionId}
                        request={q}
                        onSubmit={(taskId, questionId, answers) =>
                          void respondQuestion(taskId, questionId, answers)
                        }
                        onCancelTask={(taskId) => void cancelTaskFromQuestion(taskId)}
                        cancelRequested={questionCancelRequested[q.omniTaskId] === true}
                      />
                    ))
                  ) : null}

                  {/* OD-UI-711：执行时间线在正文前；正文仍是流式增量，不进入时间线。 */}
                  <TimelineView timeline={m.timeline} />

                  {m.error ? (
                    <div className="rounded-lg bg-error-container text-on-error-container px-3 py-2 text-[12px] leading-relaxed">
                      {m.error}
                    </div>
                  ) : !m.text && m.state === "succeeded" ? (
                    <div className="rounded-lg bg-surface-container px-3 py-2 text-[12px] leading-relaxed text-on-surface-variant">
                      引擎报告已完成，但没有返回任何正文。若界面此时空白，请点「重新查询」；若反复如此，
                      把这次任务号告诉我（可在应用数据根的 engine-state 里查到）。
                    </div>
                  ) : m.text ? (
                  <div className="space-y-2">
                    <div className="text-on-surface-variant leading-relaxed">
                      <AssistantText
                        text={m.text}
                        live={!!m.taskId && !(TERMINAL_STATES as string[]).includes(String(m.state ?? ""))}
                        streamed={!!m.taskId && streamedTasksRef.current.has(m.taskId)}
                        highlightQuery={searchQuery}
                      />
                    </div>
                    <ArtifactLinks
                      text={m.text}
                      root={artifactRoot}
                      sinceMs={m.startedAtMs}
                      untilMs={m.endedAtMs}
                    />
                  </div>
                  ) : m.notice ? (
                    <p className="text-outline leading-relaxed">未收到可显示的输出。</p>
                  ) : (
                    <p className="text-outline leading-relaxed">正在生成…</p>
                  )}

                  {m.citations && m.citations.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5" data-testid="knowledge-citations">
                      <span className="text-[10.5px] text-outline">引用</span>
                      {m.citations.map((citation) => (
                        <button
                          key={citation.relative_path}
                          type="button"
                          data-testid="knowledge-citation"
                          onClick={() => {
                            setSendNote(null);
                            // KUI-01：引用切换到知识库并定位；预览读取保留，切换后由资产页打开。
                            requestKnowledgeFocus(citation.relative_path);
                            onNavigate("knowledge");
                            void shell
                              .knowledgeVaultReadNote(citation.relative_path)
                              .then((note) => setCitationPreview(note))
                              .catch((e: unknown) => setSendNote("打开引用失败：" + String(e)));
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-surface-container text-primary text-[11px] hover:bg-surface-container-high transition-colors"
                          title={citation.relative_path}
                        >
                          <Icon name="note" className="w-[12px] h-[12px]" />
                          <span className="max-w-[180px] truncate">{citation.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {(!m.timeline || m.timeline.length === 0 || (m.toolNote ?? "").includes("仍在运行")) &&
                  m.toolNote ? (
                    <p className="flex items-center space-x-1.5 text-[11.5px] text-outline">
                      <Icon name="spark" className="w-3.5 h-3.5" />
                      <span>{m.toolNote}</span>
                    </p>
                  ) : null}

                  {m.taskId === activeTaskId && elapsed >= 120 ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-surface-container-low px-3 py-2 text-[11px] text-on-surface-variant">
                      <span>已等待较久，引擎可能仍在处理工具调用。</span>
                      <button
                        type="button"
                        onClick={cancel}
                        className="shrink-0 rounded-full bg-surface-container px-2.5 py-1 text-[10.5px] font-medium text-primary hover:bg-surface-container-high"
                        data-testid="chat-stop-stuck-task"
                      >
                        停止本轮
                      </button>
                    </div>
                  ) : null}

                  {m.notice ? (
                    <div className="rounded-lg bg-surface-container-low text-on-surface-variant px-3 py-2 text-[12px] leading-relaxed space-y-1.5">
                      <p>{m.notice}</p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {m.retryable && m.taskId ? (
                          <button
                            onClick={() => m.taskId && retryQuery(m.taskId)}
                            className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full bg-surface-container text-primary font-label-caps text-[10px] hover:bg-surface-container-high transition-colors"
                          >
                            <span>重新查询</span>
                          </button>
                        ) : null}
                        {/* OD-ARCH-069：超时/中断后由用户主动重发，不自动重试。 */}
                        {m.sentText && m.state === "unknown" ? (
                          <button
                            onClick={() => resend(m.sentText as string)}
                            disabled={busy}
                            className="inline-flex items-center space-x-1 rounded-md bg-primary px-2 py-0.5 text-[10px] font-label-caps text-on-primary transition-opacity hover:opacity-90 disabled:opacity-50"
                          >
                            <span>重发</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {/* 答句 tips（OD-ARCH-078 S3 / OD-ARCH-079）：贴在本条回复正文下方。
                      分支走 DSH 原生 session/fork，没有切点序号时按钮禁用并说明原因。 */}
                  {m.text ? (
                    <div className="pt-0.5 flex flex-wrap items-center gap-0.5" data-testid="assistant-message-tips">
                      <TipButton icon="copy" label="复制" onClick={() => void copyText(m.id, m.text)} />
                      <TipButton icon="volume" label="朗读" onClick={() => speakText(m.id, m.text)} />
                      <TipButton
                        icon="refresh"
                        label="重新生成"
                        disabled={busy || !m.sentText}
                        title={
                          !m.sentText
                            ? "这一轮没有留下用户原文，无法重新生成。"
                            : busy
                              ? "还有任务在生成中，结束后再重新生成。"
                              : "用同一段用户原文重新提交一次（不自动重试）。"
                        }
                        onClick={() => m.sentText && resend(m.sentText)}
                      />
                      <TipButton
                        icon="branch"
                        label="分支到新对话"
                        disabled={
                          busy || branchBusy || !onBranchNewThread || typeof m.forkSeq !== "number" || !effectiveEngineSessionId
                        }
                        title={
                          typeof m.forkSeq !== "number"
                            ? "引擎没有返回本轮切点序号，暂时无法分支。"
                            : !effectiveEngineSessionId
                              ? "这条对话还没有引擎会话号，无法在引擎侧分支。"
                              : "从这条回复分出一条新对话：引擎侧继承到这里为止的上下文，之后各自继续。"
                        }
                        onClick={() => void branchToNewThread(m.id, messages.slice(0, mi + 1), m.forkSeq)}
                      />
                      {elapsedText(m.startedAtMs, m.endedAtMs) ? (
                        <span
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-outline"
                          data-hover-hint="从提交到本轮结束的实际等待时间，含排队、生成、工具调用和结果回读。"
                        >
                          <Icon name="clock" className="w-[13px] h-[13px]" />
                          <span>{elapsedText(m.startedAtMs, m.endedAtMs)}</span>
                        </span>
                      ) : null}
                      {m.timing ? (
                        <span
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-outline"
                          data-hover-hint="判定=分类模型；素材=记录/任务汇集与检索；提交=启动引擎与宿主排队。模型首字时间见上方「首字」。"
                        >
                          {m.timing.classifyMs !== undefined ? (
                            <span>判定 {durationText(m.timing.classifyMs) ?? "—"} · </span>
                          ) : null}
                          <span>素材 {durationText(m.timing.materialMs) ?? "—"}</span>
                          <span>· 提交 {durationText(m.timing.submitMs) ?? "—"}</span>
                        </span>
                      ) : null}
                      {tipNote?.id === m.id ? (
                        <span className="ml-1 text-[10.5px] text-outline">{tipNote.text}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            )
        )}
      </div>
        <TurnRail
          items={turns.map(({ m, answer }) => ({ id: m.id, prompt: m.text, response: answer }))}
          activeId={activeTurnId}
          busyId={
            busy
              ? (turns.find(({ answerTaskId }) => answerTaskId && answerTaskId === activeTaskId)?.m
                  .id ?? null)
              : null
          }
          onJump={jumpToTurn}
        />
        {!atBottom ? (
          <button
            type="button"
            onClick={scrollToLatest}
            aria-label="跳到最新对话"
            data-testid="chat-jump-latest"
            className="neu-icon-btn absolute bottom-3 left-1/2 -translate-x-1/2 z-30 w-9 h-9 rounded-full text-primary flex items-center justify-center"
          >
            <Icon name="chevron-down" className="w-4 h-4" />
          </button>
        ) : null}
      </div>

      {/* 指令坞 */}
      {/* 输入框（对话框） */}
      <div className="neu-composer mx-auto w-full max-w-[1080px] px-4 py-3 flex-shrink-0">
        {noteAsk ? (
          <div className="mb-2" data-testid="note-decision">
            <QuestionCard
              request={{
                questionId: noteAsk.questionId,
                omniTaskId: "local",
                callId: "local",
                questions: [
                  {
                    id: "record",
                    question: "这条要记吗？",
                    options: [{ label: "记下来" }, { label: "不记" }],
                    multi_select: false,
                  },
                ],
                answerable: true,
                violations: [],
                status: "pending",
              }}
              title="这条要记吗？"
              note="拿不准时不替你决定。"
              cancelLabel="不记"
              onSubmit={(_, __, answers) => {
                const answer = answers[0];
                void answerNoteAsk(answer?.selected ?? [], answer?.custom ?? "");
              }}
              onCancelTask={() => void answerNoteAsk([], "")}
            />
          </div>
        ) : null}
        {/* @ 引用选择器（OD-ARCH-077 S1）：贴着输入框显示，只列宿主允许根内的白名单文本。
            来源只有“成果目录”和“库根”，越界路径根本不会出现在这里。 */}
        {mentionQuery !== null ? (
          <div
            className="mb-2 rounded-lg border border-surface-variant/40 bg-surface-container-low p-1 max-h-56 overflow-y-auto"
            data-testid="mention-list"
          >
            <p className="px-2 py-1 text-[10.5px] text-outline">
              {mentionBusy
                ? "正在查找文件…"
                : mentionItems.length === 0
                  ? `没有匹配“${mentionQuery}”的文本文件（只查成果目录与库根，支持 md/txt/csv/tsv/json/yaml/log）`
                  : "选择一个文件加入本轮引用（Esc 关闭）"}
            </p>
            {mentionItems.map((item) => (
              <button
                key={item.path}
                onClick={() => {
                  setInput(applyMentionPick(input, item.file_name));
                  setMentionQuery(null);
                  void addAttachment(item.path);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-surface-container"
                data-hover-hint={item.path}
              >
                <span className="text-[12px] text-on-surface">{item.file_name}</span>
                <span className="ml-2 text-[10.5px] text-outline">
                  {rootKindOf(item.source_root)} · {item.extension}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex items-center space-x-3 px-1">
          {/* 品牌标（OD-ARCH-081 S2）：原先是无动作的 spark 装饰图标，换成 OmniDesk
              标识。纯装饰，不承担点击；「+」才是附件入口。 */}
          <BrandMark className="w-[22px] h-[22px] flex-shrink-0" />
          {/*
            「+」附件入口（OD-ARCH-078 S1）：点开系统文件选择框，可多选；
            与拖拽走同一条读取路径。只挑文件，不给前端文件系统读写权限。
          */}
          <button
            type="button"
            onClick={() => void pickAttachments()}
            disabled={busy}
            data-hover-hint={`添加文件（最多 ${ATTACHMENT_MAX_FILES} 个）：也可以直接拖进来，或输入 @ 引用成果目录/库根`}
            aria-label="添加文件"
            data-testid="attachment-pick"
            className="w-7 h-7 rounded-full plate-soft-inset text-on-surface-variant hover:text-primary flex items-center justify-center flex-shrink-0 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Icon name="plus" className="w-[15px] h-[15px]" />
          </button>
          <textarea
            ref={inputRef}
            data-testid="chat-input"
            rows={1}
            className="w-full max-h-[7.5rem] resize-none bg-transparent border-0 p-0 text-[14px] font-body-md text-on-surface placeholder:text-on-surface-variant/70 focus:ring-0 focus:outline-none overflow-y-auto leading-relaxed"
            placeholder={
              busy
                ? "正在生成…"
                : admission === "ready"
                  ? writingScene
                    ? "想先聊聊思路？在这里聊，随时「带入写作」"
                    : "输入消息…"
                : factsLoading && !facts
                  ? "正在读取模型端点信息…"
                  : "模型权限未开启：可在设置中确认端点后启用"
            }
            value={input}
            disabled={busy}
            onChange={(e) => {
              setInput(e.target.value);
              setMentionQuery(activeMentionQuery(e.target.value));
            }}
            onFocus={() => reportInputFocus(true)}
            onBlur={() => reportInputFocus(false)}
            onKeyDown={(e) => {
              if (mentionQuery !== null && e.key === "Escape") {
                e.preventDefault();
                setMentionQuery(null);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
        </div>
        {/* 附件 chip（OD-ARCH-077 S1）：排在输入框下方，可逐个移除；
            只显示文件名，完整路径与哈希在悬停提示里。正文不落盘，仅随本轮发出。 */}
        {attachments.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 px-1" data-testid="attachment-chips">
            {attachments.map((a) => (
              <span
                key={a.path}
                className="inline-flex items-center gap-1 max-w-[240px] rounded-md bg-surface-container px-2 py-0.5 text-[11px] text-on-surface-variant"
                data-hover-hint={`${a.path}\nsha256: ${a.sha256}\n${
                  a.contentKind === "metadata_only"
                    ? `正文未提取：${a.note ?? "可按路径让引擎自行读取"}`
                    : `${a.content.length} 字，随本轮发送`
                }，不单独存盘`}
              >
                <Icon name="note" className="w-[12px] h-[12px] flex-shrink-0" />
                <span className="truncate">{a.fileName}</span>
                {a.contentKind === "metadata_only" ? (
                  <span className="shrink-0 text-[9.5px] text-outline" data-attachment-kind="metadata_only">
                    正文未提取
                  </span>
                ) : null}
                <button
                  onClick={() => removeAttachment(a.path)}
                  disabled={busy}
                  className="text-outline hover:text-error transition-colors disabled:opacity-40"
                  data-hover-hint="移除这个附件"
                  aria-label={`移除附件 ${a.fileName}`}
                >
                  ×
                </button>
              </span>
            ))}
            <span className="text-[10.5px] text-outline">
              {attachments.length} 个文件已引用
            </span>
          </div>
        ) : null}
        {dragging ? (
          <p className="mt-2 px-1 text-[11px] text-primary">
            松开即可引用文件（{ATTACHMENT_MAX_FILES} 个以内，常用格式均可）
          </p>
        ) : null}
        {attachNote ? (
          <p className="mt-2 px-1 text-[11px] text-error" data-testid="attachment-note">
            {attachNote}
          </p>
        ) : null}
        <div className="mt-2.5 pt-2 border-t border-surface-variant/30 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-1.5">
            {/* 对话归类（OD-ARCH-063 S1）：单枚下拉胶囊（色点 + 当前分类 + 箭头），
                点开是勾选列表。分类可新增，平铺会吃满整行，故收进下拉。
                选项仍由 Profile 声明联动——声明里隐藏的场景不会出现在列表里。
                归类只是本机对话的组织方式，不改模型、不改路由。 */}
            {sceneOptions && sceneOptions.length > 0 ? (
              <CategoryPicker
                options={sceneOptions}
                value={activeTag}
                onChange={(key) => onChangeTag?.(key)}
                disabled={busy}
              />
            ) : null}
            {/* 历史对话切换在场景页左栏（OD-ARCH-059 复核修正）。
                这里原先还有第二个下拉框，与场景框并排容易被读成「两级分类」，已移除。 */}
            {onNewThread ? (
              <button
                onClick={onNewThread}
                disabled={busy}
                className="inline-flex items-center space-x-1 rounded-md plate-soft-inset px-2.5 py-1 text-[11px] font-label-caps text-on-surface-variant"
                data-hover-hint="开一段新对话（当前这段已自动保存在本机）"
              >
                <Icon name="note" className="w-[13px] h-[13px]" />
                <span>新对话</span>
              </button>
            ) : null}
          </div>
          <div className="flex items-center space-x-2">
            {/* 模型选择（自绘下拉 + 思考等级）：与工作台同一套视觉。 */}
            <ModelPicker
              currentProvider={facts?.provider ?? null}
              currentModel={facts?.model ?? null}
              groups={modelRoutes}
              catalog={modelCatalog}
              engineProfile={engineProfile}
              effort={modelEffort}
              busy={modelBusy || busy}
              loading={factsLoading && !facts}
              onSelectModel={(profile, provider, model) => void selectModel(profile, provider, model)}
              onSelectEffort={(effort) => void selectEffort(effort)}
            />
            {/*
              发送与取消是同一个按钮（对齐 DSH 交互）：
              空闲时是箭头，点即发送；生成中变成方块，点即取消。
              放行判定仍由 engineCancelModel 统一决定，按钮外观不替代该判定。
            */}
            <button
              onClick={generating ? cancel : send}
              disabled={
                generating
                  ? !engineCancelView.enabled
                  : !canSubmit || !input.trim()
              }
              className="neu-send-btn w-9 h-9 rounded-[8px] bg-primary text-on-primary flex items-center justify-center hover:bg-primary-container transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              data-hover-hint={
                generating
                  ? (engineCancelView.hint ?? engineCancelView.label)
                  : canSubmit
                    ? "发送指令"
                    : "当前权限下不发送输入"
              }
              aria-label={generating ? engineCancelView.label : "发送指令"}
            >
              <Icon name={generating ? "stop" : "arrow-up"} className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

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
              className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-surface-container text-primary text-[10.5px] hover:bg-surface-container-high transition-colors"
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
            className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-surface-container text-primary text-[10.5px] hover:bg-surface-container-high transition-colors"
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

      <ConfirmDialog
        open={periodConfirm !== null}
        title="重新生成周期复盘"
        description="该周期已有一份复盘草稿。继续生成会先把旧草稿备份为 .bak，再写入新的草稿；已确认的复盘不会被覆盖。"
        confirmLabel="重新生成"
        onConfirm={() => {
          const request = periodConfirm;
          setPeriodConfirm(null);
          if (request) void submitText(request.text, request.picked, true);
        }}
        onCancel={() => setPeriodConfirm(null)}
        testId="period-review-regenerate-dialog"
      />

      {citationPreview ? (
        <div
          className="fixed inset-0 z-[90] flex items-center justify-center bg-black/25 p-5"
          data-testid="knowledge-citation-preview"
          onClick={() => setCitationPreview(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`知识卡：${citationPreview.file_name}`}
            className="w-full max-w-2xl max-h-[78vh] flex flex-col rounded-xl bg-surface p-4 shadow-xl ring-1 ring-outline-variant/40"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-outline-variant/30 pb-2.5">
              <div className="min-w-0">
                <p className="text-[14px] font-medium text-on-surface truncate">{citationPreview.file_name}</p>
                <p className="text-[11px] text-outline truncate">{citationPreview.relative_path}</p>
              </div>
              <button
                type="button"
                onClick={() => setCitationPreview(null)}
                className="text-outline hover:text-on-surface"
                aria-label="关闭知识卡预览"
              >
                ×
              </button>
            </div>
            <div className="mt-3 min-h-0 overflow-y-auto text-[13px] text-on-surface">
              <MarkdownText text={citationPreview.content} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
