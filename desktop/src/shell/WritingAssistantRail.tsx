// 写作助手侧栏（OD-WT-811）。
//
// 双页签：对话、来源。对话提示词、模型输出校验与历史记录都由宿主负责，
// 前端只负责提交模型调用、轮询进度、停止在途任务、按白名单动作调用既有命令。
// 生成过程没有流式订阅时显示已用时与停止按钮；失败保留历史并给出原因。

import { useEffect, useRef, useState } from "react";

import { host, onTaskEvent, shell } from "../api";
import {
  appendParagraphs,
  dropActionFor,
  extractStreamingReply,
  shouldAcceptTaskEvent,
  streamingFailure,
} from "../writingStudioModel";
import { WritingResearchPanel } from "./WritingResearchPanel";
import {
  useWritingSubmitSettings,
  type WritingSubmitSettings,
} from "./writingModelContext";
import {
  TERMINAL_STATES,
  type WritingAssistantAction,
  type WritingAssistantActionName,
  type WritingAssistantMessage,
  type WritingAssistantParsed,
  type WritingMaterialType,
  type WritingOutline,
  type WritingOutlineSection,
  type WritingReviseKind,
} from "../types";

type Tab = "chat" | "research";

interface OutlinePreview {
  outline: WritingOutline;
  busy: boolean;
}

interface RevisePreview {
  sectionNo: number;
  original: string;
  suggestion: string;
  kind: WritingReviseKind;
  busy: boolean;
  error: string | null;
}

interface Turn {
  user: string;
  reply: string;
  actionName: string | null;
  error: string | null;
}

export interface WritingAssistantRailProps {
  writingId: string;
  sectionNo: number | null;
  sectionHeading: string | null;
  sectionContent: string;
  selectionText: string | null;
  selectionRange?: { sectionNo: number; start: number; end: number } | null;
  collapsed: boolean;
  focusSignal: number;
  /** 书房入口把首段想法交给搭档，只消费一次。 */
  seedPrompt?: { text: string; nonce: number } | null;
  onSeedConsumed?: () => void;
  /** 入口页「联网查资料」把右栏直接切到来源页签。 */
  researchSignal?: number;
  onToggle: () => void;
  onApplySection: (sectionNo: number, content: string) => void;
  onApplySectionText: (sectionNo: number, original: string, replacement: string) => boolean;
  onApplySectionRange?: (
    sectionNo: number,
    start: number,
    end: number,
    original: string,
    replacement: string,
  ) => boolean;
  /** 读取任意章节当前正文，用于生成动作前的落纸撤销快照。 */
  readSectionText?: (sectionNo: number) => string;
  onNotice: (kind: "ok" | "err", text: string) => void;
  onRefreshWriting: () => void;
  /** 助手开始/结束一轮模型调用；写作台据此在生成中禁用模型芯片。 */
  onBusyChange?: (busy: boolean) => void;
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

const ACTION_NAMES: WritingAssistantActionName[] = [
  "search_knowledge",
  "search_worklog",
  "search_tasks",
  "search_web",
  "save_material",
  "generate_outline",
  "generate_section",
  "revise_selection",
];

const REVISE_KINDS: WritingReviseKind[] = ["精简", "扩展", "语气", "术语统一", "消除重复"];

const ACTION_LABELS: Record<WritingAssistantActionName, string> = {
  search_knowledge: "检索知识",
  search_worklog: "查工作记录",
  search_tasks: "查工作任务",
  search_web: "联网检索",
  save_material: "加入资料",
  generate_outline: "生成大纲",
  generate_section: "生成正文",
  revise_selection: "局部修订",
};

function errText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function isMissingCommand(message: string): boolean {
  const text = message.toLowerCase();
  return (
    text.includes("not found") ||
    text.includes("unknown command") ||
    text.includes("not implemented") ||
    text.includes("未知命令") ||
    text.includes("没有找到")
  );
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json|text)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function extractFirstBalancedObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseJsonLoose(text: string): unknown {
  const body = stripFence(text);
  try {
    return JSON.parse(body);
  } catch {
    const balanced = extractFirstBalancedObject(body);
    if (balanced) {
      try {
        return JSON.parse(balanced);
      } catch {
        // 继续尝试外层截取兜底
      }
    }
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error("模型输出不是合法 JSON。");
  }
}

/** 对话输出可能被宿主校验过，也可能因宿主未提供 parse 命令而只有纯文本。 */
function readParsed(text: string): WritingAssistantParsed | null {
  const body = stripFence(text);
  try {
    const raw = JSON.parse(body) as Record<string, unknown>;
    const reply = typeof raw.reply === "string" ? raw.reply.trim() : "";
    if (!reply) return null;
    const actionValue = raw.action;
    let action: WritingAssistantAction | null = null;
    if (actionValue && typeof actionValue === "object" && !Array.isArray(actionValue)) {
      const entry = actionValue as Record<string, unknown>;
      const name = typeof entry.name === "string" ? entry.name : "";
      if ((ACTION_NAMES as string[]).includes(name)) {
        const params =
          entry.params && typeof entry.params === "object" && !Array.isArray(entry.params)
            ? (entry.params as Record<string, unknown>)
            : {};
        action = { name: name as WritingAssistantActionName, params };
      }
    }
    return { reply, action };
  } catch {
    return null;
  }
}

function strParam(params: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/** 宿主把知识检索词放在 keywords，允许字符串或字符串数组。 */
function keywordsParam(params: Record<string, unknown>): string | null {
  const value = params.keywords;
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    const words = value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (words.length > 0) return words.join(" ");
  }
  return null;
}

function numParam(params: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  }
  return null;
}

function guessMaterialType(text: string): WritingMaterialType {
  if (/(规定|办法|条例|意见|通知|决定|gov\.cn|12371|人民网|新华网)/.test(text)) return "制度依据";
  if (/(数据|统计|指标)/.test(text)) return "数据素材";
  if (/(案例|典型)/.test(text)) return "典型案例";
  return "工作事实";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseOutlineResult(text: string): WritingOutline {
  const raw = parseJsonLoose(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("大纲结果不是 JSON 对象。");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.title !== "string" || !obj.title.trim()) throw new Error("大纲缺少标题。");
  const purpose =
    typeof obj.writing_purpose === "string" && obj.writing_purpose.trim()
      ? obj.writing_purpose.trim()
      : obj.title.trim();
  if (!Array.isArray(obj.sections) || obj.sections.length === 0) {
    throw new Error("大纲 sections 不能为空。");
  }
  const sections = obj.sections.map((entry, index): WritingOutlineSection => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("大纲第 " + (index + 1) + " 章不是对象。");
    }
    const section = entry as Record<string, unknown>;
    if (typeof section.heading !== "string" || !section.heading.trim()) {
      throw new Error("大纲第 " + (index + 1) + " 章缺少标题。");
    }
    const focus =
      typeof section.focus === "string" && section.focus.trim()
        ? section.focus.trim()
        : section.heading.trim();
    const no =
      typeof section.no === "number" && Number.isInteger(section.no) && section.no > 0
        ? section.no
        : index + 1;
    const words =
      typeof section.expected_words === "number" && Number.isFinite(section.expected_words)
        ? Math.round(section.expected_words)
        : 800;
    return {
      no,
      heading: section.heading.trim(),
      sub_headings: stringList(section.sub_headings),
      focus,
      material_ids: stringList(section.material_ids),
      knowledge_ids: stringList(section.knowledge_ids),
      inherit_materials: true,
      expected_words: words,
    };
  });
  return {
    title: obj.title.trim(),
    writing_purpose: purpose,
    core_points: stringList(obj.core_points),
    sections,
  };
}

function parseSectionContent(text: string): string {
  try {
    const raw = parseJsonLoose(text);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const content = (raw as Record<string, unknown>).content;
      if (typeof content === "string" && content.trim()) return content.trim();
    }
  } catch {
    // 纯正文输出直接使用；只有 JSON 解析失败才走到这里。
  }
  return stripFence(text).trim();
}

function paragraphsOf(content: string): string[] {
  return content
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

/** 模型调用的公共轮询：宿主提交任务、按秒轮询、可被停止。 */
export async function runWritingPrompt(
  prompt: string,
  hooks: {
    onTask?: (taskId: string) => void;
    onTick?: (seconds: number) => void;
    shouldStop?: () => boolean;
    /** 任务级 / 仅本次模型与引擎会话（OD-WT-812）；缺省保持旧请求形状。 */
    settings?: WritingSubmitSettings;
    /** 轻任务（如拆检索词）标记：走 writing_query_plan 意图并交由宿主快模型自动路由。 */
    fast?: boolean;
  } = {},
): Promise<string> {
  const workspace = await shell.prepareWorkspaceDir();
  if (!workspace.ok || !workspace.workspace_dir) {
    throw new Error(workspace.error || "宿主未返回可用工作目录。");
  }
  const settings = hooks.settings;
  const receipt = await host.submitTask({
    promptText: prompt,
    intent: hooks.fast ? "writing_query_plan" : "material_writing",
    workspaceDir: workspace.workspace_dir,
    engineSessionId: hooks.fast ? null : (settings?.engineSessionId ?? null),
    provider: hooks.fast ? null : (settings?.provider ?? null),
    model: hooks.fast ? null : (settings?.model ?? null),
    reasoningEffort: hooks.fast ? null : (settings?.reasoningEffort ?? null),
    effortEvidence: hooks.fast ? null : (settings?.effortEvidence ?? null),
  });
  if (receipt.engine_session_id) settings?.onEngineSession?.(receipt.engine_session_id);
  settings?.onSubmitStarted?.();
  hooks.onTask?.(receipt.omni_task_id);
  let status = await host.taskStatus(receipt.omni_task_id);
  for (let tick = 1; tick <= 3600 && !TERMINAL_STATES.includes(status.status); tick += 1) {
    await sleep(250);
    if (hooks.shouldStop?.()) throw new Error("已停止生成。");
    status = await host.taskStatus(receipt.omni_task_id);
    if (tick % 4 === 0) hooks.onTick?.(tick / 4);
  }
  if (hooks.shouldStop?.()) throw new Error("已停止生成。");
  if (status.status !== "succeeded") {
    throw new Error("生成未完成：" + status.status + (status.note ? " · " + status.note : ""));
  }
  const result = await host.taskResult(receipt.omni_task_id);
  if (!result.content.trim()) throw new Error("模型没有返回内容。");
  return result.content;
}

function MissingHostNotice() {
  return (
    <div className="wd-assist-degraded" role="status" data-writing-assistant-degraded="">
      <strong>AI 助手暂不可用</strong>
      <span>当前运行环境未加载写作助手接口，重启应用后可恢复对话与生成。</span>
    </div>
  );
}

export function WritingAssistantRail({
  writingId,
  sectionNo,
  sectionHeading,
  sectionContent,
  selectionText,
  selectionRange = null,
  collapsed,
  focusSignal,
  seedPrompt = null,
  onSeedConsumed,
  onToggle,
  researchSignal = 0,
  onApplySection,
  onApplySectionText,
  onApplySectionRange,
  readSectionText,
  onNotice,
  onRefreshWriting,
  onBusyChange,
}: WritingAssistantRailProps) {
  const submitSettings = useWritingSubmitSettings();
  const [tab, setTab] = useState<Tab>("chat");
  const [messages, setMessages] = useState<WritingAssistantMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [degraded, setDegraded] = useState(false);
  const [input, setInput] = useState("");
  const [turn, setTurn] = useState<Turn | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [run, setRun] = useState<{ label: string; seconds: number; stopping: boolean } | null>(null);
  const [researchTopicSeed, setResearchTopicSeed] = useState("");
  const [outlinePreview, setOutlinePreview] = useState<OutlinePreview | null>(null);
  const [revisePreview, setRevisePreview] = useState<RevisePreview | null>(null);
  const [lastApply, setLastApply] = useState<{
    sectionNo: number;
    previous: string;
    next: string;
    label: string;
  } | null>(null);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const taskIdRef = useRef<string | null>(null);
  const stopRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const seedNonceRef = useRef(0);
  const busyRef = useRef(false);
  const writingIdRef = useRef(writingId);
  const runTokenRef = useRef(0);
  const streamRawRef = useRef("");
  const lastSeqRef = useRef(0);
  const chatStreamRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      onBusyChange?.(false);
    };
  }, [onBusyChange]);

  useEffect(() => {
    writingIdRef.current = writingId;
  }, [writingId]);

  // 逐字输出：只消费当前任务的 text_delta，seq 严格递增，旧任务帧直接丢弃。
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let closed = false;
    onTaskEvent((event) => {
      if (
        !shouldAcceptTaskEvent(
          taskIdRef.current,
          event.omni_task_id,
          event.seq,
          lastSeqRef.current,
        )
      ) {
        return;
      }
      lastSeqRef.current = event.seq;
      if (!chatStreamRef.current) return;
      if (event.type !== "text_delta") return;
      const delta = String((event.payload as { text?: unknown }).text ?? "");
      if (!delta) return;
      streamRawRef.current += delta;
      const partial = extractStreamingReply(streamRawRef.current);
      if (!partial) return;
      setTurn((previous) =>
        previous && previous.reply !== partial ? { ...previous, reply: partial } : previous,
      );
    }).then((fn) => {
      if (closed) fn();
      else unlisten = fn;
    }).catch(() => {
      // 浏览器预览没有 Tauri 事件桥；终态轮询仍能返回完整内容。
    });
    return () => {
      closed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (focusSignal <= 0) return;
    setTab("chat");
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focusSignal]);

  // 书房入口的首段想法：打开稿件后自动发出一次，之后仍走同一套对话与历史。
  useEffect(() => {
    if (!seedPrompt || seedPrompt.nonce === seedNonceRef.current) return;
    if (busyRef.current || run || degraded) return;
    seedNonceRef.current = seedPrompt.nonce;
    setTab("chat");
    onSeedConsumed?.();
    void send(seedPrompt.text);
    // 只在入口交接时触发；sectionNo 稍后加载不重复发送。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedPrompt, writingId, run, degraded]);

  useEffect(() => {
    if (researchSignal <= 0) return;
    setTab("research");
  }, [researchSignal]);

  async function loadMessages(targetId = writingId) {
    setMessagesLoading(true);
    try {
      const data = await shell.writingAssistantMessages(targetId);
      if (writingIdRef.current !== targetId) return;
      const list = data.messages ?? [];
      setMessages(list);
      setMessagesError(null);
      setDegraded(false);
    } catch (error) {
      if (writingIdRef.current !== targetId) return;
      const message = errText(error);
      if (isMissingCommand(message)) {
        setDegraded(true);
        setMessagesError(null);
      } else {
        setMessagesError(message);
      }
    } finally {
      if (writingIdRef.current === targetId) setMessagesLoading(false);
    }
  }

  useEffect(() => {
    setMessages([]);
    setTurn(null);
    setDegraded(false);
    setMessagesError(null);
    setOutlinePreview(null);
    setRevisePreview(null);
    setLastApply(null);
    void loadMessages(writingId);
    // 只在稿件切换时重建会话；消息追加由发送后刷新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [writingId]);

  useEffect(() => {
    return () => {
      const taskId = taskIdRef.current;
      if (!taskId) return;
      stopRef.current = true;
      void host.cancelTask(taskId, 5).catch(() => {
        // 离开稿件或关闭侧栏时尽力取消在途任务；失败不阻塞切换。
      });
    };
  }, [writingId]);

  function beginRun(label: string): number {
    const token = runTokenRef.current + 1;
    runTokenRef.current = token;
    stopRef.current = false;
    taskIdRef.current = null;
    setRun({ label, seconds: 0, stopping: false });
    onBusyChange?.(true);
    if (timerRef.current !== null) window.clearInterval(timerRef.current);
    timerRef.current = window.setInterval(() => {
      setRun((previous) => (previous ? { ...previous, seconds: previous.seconds + 1 } : previous));
    }, 1000);
    return token;
  }

  function endRun(token?: number) {
    if (token !== undefined && token !== runTokenRef.current) return;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    taskIdRef.current = null;
    stopRef.current = false;
    if (mountedRef.current) setRun(null);
    onBusyChange?.(false);
  }

  function stopRun() {
    stopRef.current = true;
    setRun((previous) => (previous ? { ...previous, stopping: true } : previous));
    const taskId = taskIdRef.current;
    if (taskId) {
      void host.cancelTask(taskId, 10).catch(() => {
        // 取消失败时轮询仍会在下一轮因停止标记退出并在界面标明未完成。
      });
    }
  }

  async function modelCall(
    prompt: string,
    label: string,
    streamToChat = false,
    options?: { fast?: boolean },
  ): Promise<string> {
    chatStreamRef.current = streamToChat;
    if (streamToChat) {
      streamRawRef.current = "";
      lastSeqRef.current = 0;
    }
    const token = beginRun(label);
    try {
      const raw = await runWritingPrompt(prompt, {
        settings: submitSettings,
        fast: options?.fast,
        shouldStop: () => stopRef.current,
        onTask: (taskId) => {
          if (runTokenRef.current === token) taskIdRef.current = taskId;
        },
      });
      return raw;
    } catch (error) {
      if (stopRef.current) throw new Error("已停止生成。");
      throw error;
    } finally {
      if (runTokenRef.current === token) {
        chatStreamRef.current = false;
        endRun(token);
      }
    }
  }

  async function parseModelOutput(raw: string): Promise<WritingAssistantParsed> {
    try {
      const parsed = await shell.writingAssistantParse(raw);
      if (parsed && typeof parsed.reply === "string" && parsed.reply.trim()) return parsed;
    } catch (error) {
      if (!isMissingCommand(errText(error))) {
        const fallback = readParsed(raw);
        if (fallback) return fallback;
      }
    }
    const fallback = readParsed(raw);
    if (fallback) return fallback;
    return { reply: stripFence(raw), action: null };
  }

  async function send(textOverride?: string): Promise<boolean> {
    const text = (textOverride ?? input).trim();
    if (!text || busyRef.current || run || degraded) return false;
    const originId = writingId;
    busyRef.current = true;
    if (textOverride === undefined) setInput("");
    setActionError(null);
    setActionStatus(null);
    setTurn({ user: text, reply: "", actionName: null, error: null });
    try {
      const prepared = await shell.writingAssistantPrompt({
        writing_id: writingId,
        section_no: sectionNo,
        selection: selectionText,
        user_text: text,
      });
      if (writingIdRef.current !== originId) return true;
      await appendMessage({ role: "user", text }, originId);
      if (writingIdRef.current !== originId) return true;
      const raw = await modelCall(prepared.prompt, "回复中", true);
      if (writingIdRef.current !== originId) return true;
      const parsed = await parseModelOutput(raw);
      if (writingIdRef.current !== originId) return true;
      setTurn({ user: text, reply: parsed.reply, actionName: parsed.action?.name ?? null, error: null });
      await appendMessage({
        role: "assistant",
        text: parsed.reply,
        action: parsed.action ?? null,
      }, originId);
      if (writingIdRef.current !== originId) return true;
      await loadMessages(originId);
      if (parsed.action) {
        await executeAction(parsed.action, text, originId);
        if (writingIdRef.current === originId) await loadMessages(originId);
      }
      return true;
    } catch (error) {
      if (writingIdRef.current !== originId) return true;
      const message = errText(error);
      if (isMissingCommand(message)) setDegraded(true);
      const failure = streamingFailure(extractStreamingReply(streamRawRef.current), message);
      setTurn({
        user: text,
        reply: failure.reply,
        actionName: null,
        error: failure.error,
      });
      return true;
    } finally {
      busyRef.current = false;
    }
  }

  /** 一键落纸：空稿铺入、非空插到末尾、有选区替换；保留上一次内容供撤销。 */
  function dropReply(text: string) {
    const body = text.trim();
    if (!body || run) return;
    const target = selectionRange?.sectionNo ?? sectionNo ?? 1;
    const current =
      target === sectionNo ? sectionContent : readSectionText?.(target) ?? sectionContent;
    const action = dropActionFor(current, selectionText);
    if (action.kind === "replace") {
      if (!selectionText) return;
      const range =
        selectionRange && selectionRange.sectionNo === target ? selectionRange : null;
      let next: string | null = null;
      if (range) {
        if (current.slice(range.start, range.end) !== selectionText) {
          onNotice("err", "选区已变化，未应用。请重新选中后再试。");
          return;
        }
        if (!onApplySectionRange?.(target, range.start, range.end, selectionText, body)) return;
        next = current.slice(0, range.start) + body + current.slice(range.end);
      } else {
        if (!onApplySectionText(target, selectionText, body)) return;
        next = current.replace(selectionText, body);
      }
      setLastApply({ sectionNo: target, previous: current, next, label: action.label });
      onNotice("ok", "已替换选中段，可在对话下方撤销。");
      return;
    }
    const next = action.kind === "fill" ? body : appendParagraphs(current, body);
    onApplySection(target, next);
    setLastApply({ sectionNo: target, previous: current, next, label: action.label });
    onNotice("ok", "已" + action.label + "，可在对话下方撤销。");
  }

  /** 只在正文仍等于刚落纸的结果时允许撤销，避免覆盖之后的手工修改。 */
  function undoDrop() {
    if (!lastApply) return;
    if (sectionContent !== lastApply.next) {
      setLastApply(null);
      onNotice("err", "正文已继续编辑，这次落纸不能再撤销。");
      return;
    }
    onApplySection(lastApply.sectionNo, lastApply.previous);
    setLastApply(null);
    onNotice("ok", "已撤销上次落纸。");
  }

  async function appendMessage(message: {
    role: "user" | "assistant";
    text: string;
    action?: WritingAssistantAction | null;
  }, targetId = writingId) {
    try {
      await shell.writingAssistantMessages(targetId, message);
    } catch (error) {
      if (writingIdRef.current !== targetId) return;
      const note = errText(error);
      if (isMissingCommand(note)) setDegraded(true);
      else setMessagesError("对话记录暂未写入：" + note);
    }
  }

  async function executeAction(
    action: WritingAssistantAction,
    userText: string,
    originId = writingId,
  ) {
    if (writingIdRef.current !== originId) return;
    const actionQuery =
      keywordsParam(action.params) ||
      strParam(action.params, ["query", "keyword", "topic", "text"]);
    const query = actionQuery || userText.slice(0, 80);
    const sectionNoForAction = numParam(action.params, ["section_no", "sectionNo"]) ?? sectionNo ?? 1;
    switch (action.name) {
      case "search_knowledge":
      case "search_worklog":
      case "search_tasks":
      case "search_web": {
        setResearchTopicSeed(query.trim());
        setTab("research");
        onNotice("ok", "已打开「来源」页签，可一键全网/本地搜索并批量勾选加入本稿。");
        return;
      }
      case "save_material":
        await saveMaterialFromAction(action.params, userText);
        return;
      case "generate_outline":
        await generateOutline();
        return;
      case "generate_section": {
        await generateSection(sectionNoForAction);
        return;
      }
      case "revise_selection": {
        await previewSelectionAction(action.params, sectionNoForAction);
        return;
      }
      default:
        setTurn((previous) =>
          previous ? { ...previous, error: "暂不支持该快捷操作，请直接在对话中说明需求。" } : previous,
        );
    }
  }

  async function saveMaterialFromAction(params: Record<string, unknown>, userText: string) {
    const materialId = strParam(params, ["material_id", "materialId"]);
    setActionError(null);
    setActionStatus("正在将素材加入本稿资料…");
    try {
      let createdId: string;
      if (materialId) {
        const detail = await shell.materialGet(materialId);
        const material = detail.material;
        const created = await shell.materialCreate({
          title: material.title.slice(0, 200),
          content: material.content,
          material_type: material.material_type,
          source_type: "user",
          source_quote: material.source_quote || material.content.slice(0, 2000),
          source_location: "助手转存自素材 " + materialId,
          event_date: material.event_date,
          tags: [...material.tags, "助手转存"],
        });
        createdId = created.material_id;
      } else {
        const title = strParam(params, ["title", "name"]) || userText.slice(0, 40) || "助手摘记";
        const content = strParam(params, ["content", "body", "text"]) || userText;
        const created = await shell.materialCreate({
          title: title.slice(0, 200),
          content,
          material_type: guessMaterialType(title + " " + content.slice(0, 200)),
          source_type: "user",
          source_quote: content.slice(0, 2000),
          source_location: "写作助手对话",
          tags: ["助手摘记"],
        });
        createdId = created.material_id;
      }
      await shell.materialReview(createdId, "confirm", "助手摘记一键入本稿");
      await shell.writingSelectMaterials({
        writing_id: writingId,
        adopt_material_ids: [createdId],
      });
      onRefreshWriting();
      onNotice("ok", "已存入并采纳进本稿资料，无需再去素材库审核。");
      setTurn((previous) =>
        previous
          ? { ...previous, error: null, actionName: "save_material · 已入本稿" }
          : previous,
      );
    } catch (error) {
      const message = errText(error);
      setActionError("保存素材失败：" + message);
      setTurn((previous) => (previous ? { ...previous, error: message } : previous));
    } finally {
      setActionStatus(null);
    }
  }

  async function generateOutline() {
    const originId = writingId;
    setActionError(null);
    setActionStatus("正在根据本稿资料生成大纲…");
    try {
      const prompt = await shell.writingOutlineGenerate({ writing_id: writingId });
      if (writingIdRef.current !== originId) return;
      const raw = await modelCall(prompt.prompt, "生成大纲");
      if (writingIdRef.current !== originId) return;
      const outline = parseOutlineResult(raw);
      setOutlinePreview({ outline, busy: false });
      setTurn((previous) =>
        previous ? { ...previous, actionName: "generate_outline · 已生成" } : previous,
      );
      onNotice("ok", "大纲已生成，请在下方点击「用作大纲」。");
    } catch (error) {
      const message = errText(error);
      setActionError("生成大纲失败：" + message);
      setTurn((previous) => (previous ? { ...previous, error: message } : previous));
    } finally {
      if (writingIdRef.current === originId) setActionStatus(null);
    }
  }

  async function confirmOutlinePreview() {
    if (!outlinePreview || outlinePreview.busy) return;
    const originId = writingId;
    setOutlinePreview({ ...outlinePreview, busy: true });
    try {
      await shell.writingOutlineConfirm({
        writing_id: writingId,
        outline: outlinePreview.outline,
        note: "助手生成后经用户确认",
      });
      if (writingIdRef.current !== originId) return;
      setOutlinePreview(null);
      onNotice("ok", "已用作大纲，正文画布可以按章节展开。");
      onRefreshWriting();
    } catch (error) {
      onNotice("err", "确认大纲失败：" + errText(error));
      setOutlinePreview((previous) => (previous ? { ...previous, busy: false } : previous));
    }
  }

  async function generateSection(sectionNoToUse: number) {
    const originId = writingId;
    setActionError(null);
    setActionStatus("正在生成第 " + sectionNoToUse + " 章正文…");
    try {
      const prompt = await shell.writingSectionGenerate({
        writing_id: writingId,
        section_no: sectionNoToUse,
      });
      if (writingIdRef.current !== originId) return;
      const raw = await modelCall(prompt.prompt, "生成第 " + sectionNoToUse + " 章");
      if (writingIdRef.current !== originId) return;
      const content = parseSectionContent(raw);
      if (!content) throw new Error("模型没有返回可用正文。");
      const previous = readSectionText?.(sectionNoToUse) ?? "";
      if (previous.trim()) {
        setLastApply({ sectionNo: sectionNoToUse, previous, next: content, label: "生成正文" });
      }
      onApplySection(sectionNoToUse, content);
      onNotice("ok", "第 " + sectionNoToUse + " 章正文已写入草稿，可继续修改或提交版本。");
      setTurn((previousTurn) =>
        previousTurn
          ? { ...previousTurn, actionName: "generate_section · 已写入草稿" }
          : previousTurn,
      );
    } catch (error) {
      const message = errText(error);
      setActionError("生成第 " + sectionNoToUse + " 章失败：" + message);
      setTurn((previousTurn) =>
        previousTurn ? { ...previousTurn, error: message } : previousTurn,
      );
    } finally {
      if (writingIdRef.current === originId) setActionStatus(null);
    }
  }

  async function previewSelectionAction(params: Record<string, unknown>, sectionNoToUse: number) {
    const originId = writingId;
    const requestedKind = strParam(params, ["instruction_kind", "kind"]);
    const kind: WritingReviseKind =
      requestedKind && (REVISE_KINDS as string[]).includes(requestedKind)
        ? (requestedKind as WritingReviseKind)
        : "语气";
    const paragraphNo = numParam(params, ["paragraph_no", "paragraphNo"]);
    const paragraphs = paragraphsOf(sectionContent);
    const original =
      strParam(params, ["selection", "original", "text"]) ||
      (paragraphNo ? paragraphs[paragraphNo - 1] ?? "" : selectionText ?? paragraphs[0] ?? "");
    setRevisePreview({ sectionNo: sectionNoToUse, original, suggestion: "", kind, busy: true, error: null });
    try {
      const prompt = await shell.writingSectionRevise({
        writing_id: writingId,
        section_no: sectionNoToUse,
        paragraph_no: paragraphNo,
        instruction_kind: kind,
        instruction: strParam(params, ["instruction"]) ?? "",
      });
      if (writingIdRef.current !== originId) return;
      const raw = await modelCall(prompt.prompt, "局部修订");
      if (writingIdRef.current !== originId) return;
      const suggestion = stripFence(raw);
      setRevisePreview((previous) =>
        previous ? { ...previous, suggestion, busy: false, error: null } : previous,
      );
    } catch (error) {
      const message = errText(error);
      if (isMissingCommand(message)) setDegraded(true);
      setRevisePreview((previous) =>
        previous ? { ...previous, busy: false, error: message } : previous,
      );
    }
  }

  function applyRevisePreview() {
    if (!revisePreview || revisePreview.busy || !revisePreview.suggestion) return;
    const applied = onApplySectionText(
      revisePreview.sectionNo,
      revisePreview.original,
      revisePreview.suggestion,
    );
    if (applied) {
      onNotice("ok", "已应用到草稿。");
      setRevisePreview(null);
    }
  }

  const selectionCount = selectionText ? selectionText.replace(/\s/g, "").length : 0;
  const contextLabel = sectionNo
    ? "第 " + sectionNo + " 章" + (sectionHeading ? " · " + sectionHeading : "")
    : "未选章节";
  const lastAssistant = messages.filter((message) => message.role === "assistant").slice(-1)[0];
  const dropAction = dropActionFor(sectionContent, selectionText);
  const turnCovered =
    Boolean(turn?.reply) &&
    Boolean(lastAssistant) &&
    lastAssistant.text.includes(turn!.reply.slice(0, 40));
  const visibleTurn = turn && !turnCovered ? turn : null;

  return (
    <aside
      className={"wd-assist-rail" + (collapsed ? " is-collapsed" : "")}
      data-writing-assistant-rail=""
      aria-label="AI 助手"
    >
      <div className={"wd-assist-head" + (collapsed ? " is-collapsed" : "")}>
        {collapsed ? (
          <button
            type="button"
            className="wd-rail-handle"
            onClick={onToggle}
            title="展开 AI 助手"
            aria-expanded={false}
            data-writing-assistant-toggle=""
          >
            <svg className="wd-rail-handle-ic" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path
                d="M8 2.2l1.2 3.3L12.5 6.7l-3.3 1.2L8 11.2 6.8 7.9 3.5 6.7l3.3-1.2L8 2.2z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              <path d="M12.2 10.6l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5.5-1.4z" fill="currentColor" />
            </svg>
            <span className="wd-rail-handle-label">AI 助手</span>
          </button>
        ) : (
          <>
            <span className="wd-rail-ic" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="14" height="14" focusable="false">
                <path
                  d="M2.5 4.2A1.5 1.5 0 0 1 4 2.7h2.7l1.3 1.4h4A1.5 1.5 0 0 1 13.5 5.6v6.2a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V4.2z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span className="wd-assist-title">AI 助手</span>
            <button
              type="button"
              className="wd-canvas-rail-toggle"
              onClick={onToggle}
              title="收起 AI 助手"
              aria-expanded={true}
              data-writing-assistant-toggle=""
            >
              ›
            </button>
          </>
        )}
      </div>
      {collapsed ? null : (
        <>
          {degraded ? <MissingHostNotice /> : null}
          <div className="wd-assist-tabs" role="tablist" aria-label="助手页签">
            {(
              [
                ["chat", "对话"],
                ["research", "来源"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                className={"wd-assist-tab" + (tab === key ? " is-active" : "")}
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                data-writing-assistant-tab={key}
              >
                {label}
              </button>
            ))}
          </div>

          {run ? (
            <div className="wd-assist-run" data-writing-assistant-run="" aria-live="polite">
              <span className="wd-assist-run-dot" />
              <span className="min-w-0 flex-1 truncate">
                {run.label} · 已用 {run.seconds} 秒
              </span>
              <button
                type="button"
                className="wd-assist-stop"
                onClick={stopRun}
                disabled={run.stopping}
                data-writing-assistant-stop=""
              >
                {run.stopping ? "正在停止…" : "停止"}
              </button>
            </div>
          ) : null}

          {tab === "chat" ? (
            <div className="wd-assist-chat" data-writing-assistant-chat="">
              <div className="wd-assist-context" data-writing-assistant-context="">
                <span>{contextLabel}</span>
                <span className="wd-assist-context-sel">
                  {selectionCount > 0 ? "选中 " + selectionCount + " 字" : "未选中文字"}
                </span>
              </div>
              {messagesError ? (
                <p className="wd-assist-error">读取对话记录失败：{messagesError}</p>
              ) : null}
              <div className="wd-assist-messages" data-writing-assistant-messages="">
                {messagesLoading && messages.length === 0 ? (
                  <p className="wd-assist-empty">正在读取对话…</p>
                ) : null}
                {!messagesLoading && messages.length === 0 && !visibleTurn ? (
                  <p className="wd-assist-empty">
                    问这份稿子写给谁看、重点是什么，或让我去找工作记录和知识库里的相关材料。
                  </p>
                ) : null}
                {messages.map((message, index) => (
                  <article
                    key={index}
                    className={
                      "wd-assist-msg is-" + (message.role === "user" ? "user" : "assistant")
                    }
                    data-writing-assistant-message={message.role}
                  >
                    <span className="wd-assist-msg-role">
                      {message.role === "user" ? "你" : message.role === "system" ? "系统" : "助手"}
                    </span>
                    <p>{message.text}</p>
                    {message.action ? (
                      <span className="wd-assist-action" data-writing-assistant-action={message.action.name}>
                        {ACTION_LABELS[message.action.name] ?? message.action.name}
                      </span>
                    ) : null}
                    {message.role === "assistant" && message.text.trim() ? (
                      <button
                        type="button"
                        className="wd-assist-drop"
                        onClick={() => dropReply(message.text)}
                        disabled={Boolean(run)}
                        data-writing-assistant-drop={dropAction.kind}
                      >
                        ↙ {dropAction.label}
                      </button>
                    ) : null}
                  </article>
                ))}
                {visibleTurn ? (
                  <>
                    <article className="wd-assist-msg is-user" data-writing-assistant-message="user">
                      <span className="wd-assist-msg-role">你</span>
                      <p>{visibleTurn.user}</p>
                    </article>
                    {visibleTurn.reply ? (
                      <article
                        className="wd-assist-msg is-assistant"
                        data-writing-assistant-message="assistant"
                        data-writing-assistant-streaming={run ? "" : undefined}
                      >
                        <span className="wd-assist-msg-role">助手</span>
                        <p>{visibleTurn.reply}</p>
                        {visibleTurn.actionName ? (
                          <span className="wd-assist-action" data-writing-assistant-action={visibleTurn.actionName}>
                            {visibleTurn.actionName}
                          </span>
                        ) : null}
                        <button
                          type="button"
                          className="wd-assist-drop"
                          onClick={() => dropReply(visibleTurn.reply)}
                          disabled={Boolean(run)}
                          data-writing-assistant-drop={dropAction.kind}
                        >
                          ↙ {dropAction.label}
                        </button>
                      </article>
                    ) : null}
                    {visibleTurn.error ? (
                      <p className="wd-assist-error" role="status">
                        {visibleTurn.error}
                      </p>
                    ) : null}
                  </>
                ) : null}
              </div>

              {actionStatus ? (
                <p className="wd-assist-empty" role="status" data-writing-assistant-action-status="">
                  {actionStatus}
                </p>
              ) : null}

              {actionError ? (
                <p className="wd-assist-error" role="alert" data-writing-assistant-action-error="">
                  {actionError}
                </p>
              ) : null}

              {outlinePreview ? (
                <div className="wd-assist-preview" data-writing-assistant-outline-preview="">
                  <div className="wd-assist-preview-head">
                    <strong>{outlinePreview.outline.title}</strong>
                    <span>{outlinePreview.outline.sections.length} 章</span>
                  </div>
                  <ol className="wd-assist-outline-list">
                    {outlinePreview.outline.sections.slice(0, 8).map((section) => (
                      <li key={section.no}>
                        <span className="mono">{String(section.no).padStart(2, "0")}</span>
                        <span className="min-w-0 flex-1 truncate">{section.heading}</span>
                      </li>
                    ))}
                  </ol>
                  <div className="wd-assist-preview-actions">
                    <button
                      type="button"
                      className="wr-primary-button"
                      disabled={outlinePreview.busy}
                      onClick={() => void confirmOutlinePreview()}
                      data-writing-assistant-outline-use=""
                    >
                      {outlinePreview.busy ? "正在确认…" : "用作大纲"}
                    </button>
                    <button
                      type="button"
                      className="wr-text-button"
                      onClick={() => setOutlinePreview(null)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : null}

              {revisePreview ? (
                <div className="wd-assist-preview" data-writing-assistant-revise-preview="">
                  <div className="wd-assist-preview-head">
                    <strong>第 {revisePreview.sectionNo} 章 · {revisePreview.kind}</strong>
                    <span>{revisePreview.busy ? "生成中" : "待应用"}</span>
                  </div>
                  <div className="wd-assist-compare">
                    <div>
                      <span className="wd-assist-compare-label">原文</span>
                      <p>{revisePreview.original || "没有可对照的原文。"}</p>
                    </div>
                    <div>
                      <span className="wd-assist-compare-label">建议</span>
                      <p>{revisePreview.suggestion || (revisePreview.busy ? "正在生成…" : "暂无建议。")}</p>
                    </div>
                  </div>
                  {revisePreview.error ? <p className="wd-assist-error">{revisePreview.error}</p> : null}
                  <div className="wd-assist-preview-actions">
                    <button
                      type="button"
                      className="wr-primary-button"
                      disabled={revisePreview.busy || !revisePreview.suggestion}
                      onClick={applyRevisePreview}
                      data-writing-assistant-revise-apply=""
                    >
                      应用
                    </button>
                    <button
                      type="button"
                      className="wr-text-button"
                      disabled={revisePreview.busy}
                      onClick={() => {
                        setRevisePreview(null);
                        void previewSelectionAction(
                          { instruction_kind: revisePreview.kind, section_no: revisePreview.sectionNo },
                          revisePreview.sectionNo,
                        );
                      }}
                    >
                      换一版
                    </button>
                    <button type="button" className="wr-text-button" onClick={() => setRevisePreview(null)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : null}

              {lastApply ? (
                <div className="wd-assist-undo" data-writing-assistant-undo="">
                  <span>
                    已{lastApply.label} · 第 {lastApply.sectionNo} 章
                  </span>
                  <button type="button" onClick={undoDrop}>
                    撤销
                  </button>
                </div>
              ) : null}

              <div className="wd-assist-compose">
                <textarea
                  ref={inputRef}
                  className="wd-assist-input"
                  value={input}
                  rows={3}
                  placeholder={degraded ? "助手暂不可用" : "向 AI 助手提问"}
                  disabled={degraded}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  data-writing-assistant-input=""
                />
                <div className="wd-assist-compose-foot">
                  <span className="wd-assist-hint">Cmd+K 聚焦 · Cmd+Enter 发送</span>
                  <button
                    type="button"
                    className="wr-primary-button"
                    onClick={() => void send()}
                    disabled={!input.trim() || Boolean(run) || degraded}
                    data-writing-assistant-send=""
                  >
                    {run ? "生成中…" : "发送"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "research" ? (
            <WritingResearchPanel
              writingId={writingId}
              initialTopic={researchTopicSeed}
              onRunModel={(prompt, label, options) => modelCall(prompt, label, false, options)}
              onNotice={onNotice}
              onRefreshWriting={onRefreshWriting}
              onSaveAndGenerateOutline={async () => {
                setTab("chat");
                await generateOutline();
              }}
              onStartWritingFromSources={async (topicText, sourceTitles) => {
                setTab("chat");
                const listText = sourceTitles
                  .slice(0, 12)
                  .map((t, idx) => `${idx + 1}. ${t}`)
                  .join("\n");
                const prompt = [
                  topicText
                    ? `请先通读本稿已选的全部来源资料，然后围绕「${topicText}」直接开始撰写初稿。`
                    : "请先通读本稿已选的全部来源资料，然后直接开始撰写初稿。",
                  sourceTitles.length > 0 ? `\n本稿已选来源（共 ${sourceTitles.length} 份）：\n${listText}` : "",
                  "\n要求：只基于已选来源中的真实事实与数据行文，不要编造未在来源里出现的数据；语言自然流畅、直接给出可落纸的正文内容。",
                ]
                  .filter(Boolean)
                  .join("");
                await send(prompt);
              }}
              onUseBrief={(text) => {
                setInput("请根据以下研究简报，先拟一个写作大纲。\n\n" + text);
                setTab("chat");
                requestAnimationFrame(() => inputRef.current?.focus());
              }}
            />
          ) : null}
        </>
      )}
    </aside>
  );
}

