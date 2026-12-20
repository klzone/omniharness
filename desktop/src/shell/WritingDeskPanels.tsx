import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";

import { shell } from "../api";
import { Icon } from "../components/Icon";
import type { SceneThread } from "../sceneThreads";
import type {
  KnowledgeVaultSearchHit,
  OfflineArtifactEntry,
  WritingMaterial,
  WritingTask,
  WritingTaskCandidate,
  WritingWorklogCandidate,
} from "../types";
import { relativeTime } from "../writingStudioModel";
import { ArtifactExplorer } from "./ArtifactExplorer";
import { WritingInspirationShelf } from "./WritingStudio";
import {
  placeFloatingCard,
  useFollowAnchor,
  type SelectionAnchor,
} from "./selectionAnchor";


export const ACTIVE_KEY = "omnidesk.writing.active.v1";
/** 首页写作场景「带入写作」留下的来源文本，写作页挂载时一次消费。 */
export const PENDING_SOURCE_KEY = "omnidesk.writing.pending-source.v1";

export type WritingModelScope = "default" | "current" | "task" | "once";

export const WRITING_MODEL_SCOPE_LABELS: Record<WritingModelScope, string> = {
  default: "默认",
  current: "当前",
  task: "本任务",
  once: "仅本次",
};

export const WRITING_MODEL_SCOPE_NOTES: Record<WritingModelScope, string> = {
  default: "默认模型在设置页配置。保存会重启引擎，并可能中断在途会话。",
  current: "只读：当前引擎实际加载的 provider 与 model。",
  task: "写入本稿件的模型偏好，之后的写作调用都按它透传。不重启引擎。",
  once: "只影响下一次写作调用；不写任务，不重启引擎。",
};

export type LibraryTab = "tasks" | "artifacts" | "threads";
export type DrawerState =
  | { kind: "library"; tab: LibraryTab }
  | { kind: "sources" }
  | { kind: "versions" }
  | { kind: "archive" };

export type Notice = { kind: "ok" | "err"; text: string };

export type WritingDeskProps = {
  artifacts: OfflineArtifactEntry[];
  artifactsLoaded: boolean;
  artifactsError: string | null;
  threads: SceneThread[];
  nowSeconds: number;
  includeSubdirs: boolean;
  onToggleSubdirs: (next: boolean) => void;
  stalePaths?: Set<string>;
  emptyHint: string;
  onOpenArtifact: (relativePath: string) => void;
  onOpenThread: (id: string) => void;
  onNewThread: () => void;
  onNavigateHome: () => void;
  onOpenSettings?: () => void;
};

export function errText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export const SELECTION_INSTRUCTION_LEADS: Record<string, string> = {
  润色: "润色这部分，保持原意和公文语气",
  精简: "精简这部分，删去空话，保留事实、数字与专有名词",
  扩写: "扩写这部分，补充具体细节，不编造事实",
  改写: "改写这部分，换一种更清晰有力的写法",
};

export function selectionChars(text: string): number {
  return text.replace(/\s/g, "").length;
}

export function selectionInstruction(action: string, original: string): string {
  const chars = selectionChars(original);
  const lead = SELECTION_INSTRUCTION_LEADS[action] ?? "改写这部分";
  return (
    `只改写用户选中的 ${chars} 字：『${original}』。${lead}；` +
    `输出且仅输出替换这 ${chars} 字的新文字，不要改写段落其他部分，不要输出说明、前缀或引导语。`
  );
}

export function verificationInstruction(original: string, variant: number): string {
  const retry = variant > 0 ? "换一种解释角度，避免与上一版重复。" : "";
  return (
    `查找并解释这段文字的出处、来源或含义：『${original}』。` +
    "优先在知识库资料里找；知识库没有就说明可能在互联网公开资料中，并解释该表述的含义与常见出处。" +
    `不要改写文字。${retry}输出 JSON：` +
    '{"verdict":"知识库有来源|互联网公开来源|无法确认出处","explanation":"出处或含义解释（≤300 字）","source_hint":"可能的文件/标题/URL 线索，没有就空串"}'
  );
}

export type SelectionEdit = {
  sectionNo: number;
  start: number;
  end: number;
  original: string;
  suggestion: string;
  verify: SelectionVerification | null;
  action: string;
  anchor: SelectionAnchor;
  variant: number;
  error: string | null;
};

export type SelectionVerdict = "知识库有来源" | "互联网公开来源" | "无法确认出处";

export type SelectionVerification = {
  verdict: SelectionVerdict;
  explanation: string;
  sourceHint: string;
};

export function hasQuoteRisk(text: string): boolean {
  return /["“”「」『』]/u.test(text) || /引用|出处/.test(text);
}

export const SUGGESTION_PREFIX =
  /^(?:改写说明|润色说明|修改说明|改写|润色|精简|扩写|建议|修订|说明)[:：]\s*/u;
export const SUGGESTION_LEAD_IN =
  /^(?:以下是|下面是|如下是)?(?:改写|润色|修改|精简|扩写|修订|优化)(?:后|过)?(?:的)?(?:文字|文本|内容|段落|文稿|版本|结果)?[:：]\s*/u;

export function stripSuggestionPrefixes(text: string): string {
  let body = text.trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const next = body
      .replace(SUGGESTION_PREFIX, "")
      .replace(SUGGESTION_LEAD_IN, "")
      .trim();
    if (next === body) break;
    body = next;
  }
  return body.replace(/^["“”「」『』]+|["“”「」『』]+$/gu, "").trim();
}

export function cleanSuggestion(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json|text)?\s*([\s\S]*?)\s*```$/i);
  const body = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed.reply === "string" && parsed.reply.trim()) {
      return stripSuggestionPrefixes(parsed.reply);
    }
    if (typeof parsed.text === "string" && parsed.text.trim()) {
      return stripSuggestionPrefixes(parsed.text);
    }
  } catch {
    // 选区改写通常返回纯文本，JSON 解析失败是正常路径。
  }
  return stripSuggestionPrefixes(body);
}

export const SELECTION_VERDICTS: SelectionVerdict[] = [
  "知识库有来源",
  "互联网公开来源",
  "无法确认出处",
];

export function normalizeVerdict(value: unknown): SelectionVerdict {
  const text = typeof value === "string" ? value.trim() : "";
  const exact = SELECTION_VERDICTS.find((verdict) => text.includes(verdict));
  if (exact && exact !== "无法确认出处") return exact;
  if (text.includes("无法确认") || text.includes("不确定")) return "无法确认出处";
  const negative = ["没有", "未", "无", "不存在", "找不到"].some((token) =>
    text.includes(token),
  );
  if (text.includes("知识库") && !negative) {
    return "知识库有来源";
  }
  if ((text.includes("互联网") || text.includes("网络") || text.includes("公开")) && !negative) {
    return "互联网公开来源";
  }
  return "无法确认出处";
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json|text)?\s*([\s\S]*?)\s*```$/i);
  const body = fenced ? fenced[1].trim() : trimmed;
  const attempt = (value: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const direct = attempt(body);
  if (direct) return direct;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start >= 0 && end > start) return attempt(body.slice(start, end + 1));
  return null;
}

export function parseVerification(raw: string): SelectionVerification | null {
  let body = raw.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    const record = parseJsonObject(body);
    if (!record) break;
    const explanation =
      typeof record.explanation === "string" ? record.explanation.trim() : "";
    if (explanation) {
      return {
        verdict: normalizeVerdict(record.verdict ?? record.reply),
        explanation,
        sourceHint: typeof record.source_hint === "string" ? record.source_hint.trim() : "",
      };
    }
    if (typeof record.reply === "string" && record.reply.trim()) {
      body = record.reply.trim();
      continue;
    }
    break;
  }
  const plain = body
    .replace(/^```(?:json|text)?\s*/i, "")
    .replace(/\s*```$/u, "")
    .trim();
  if (!plain) return null;
  return { verdict: normalizeVerdict(plain), explanation: plain, sourceHint: "" };
}

export function SelectionVerifyCard({
  edit,
  seconds,
  stopping,
  onCopy,
  onRegenerate,
  onClose,
  onStop,
}: {
  edit: SelectionEdit;
  seconds: number | null;
  stopping: boolean;
  onCopy: () => void;
  onRegenerate: () => void;
  onClose: () => void;
  onStop: () => void;
}) {
  const busy = seconds !== null;
  const anchorPoint = useFollowAnchor(edit.anchor);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [cardHeight, setCardHeight] = useState(320);
  const width = Math.min(440, Math.max(240, window.innerWidth - 32));

  useLayoutEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    const update = () => setCardHeight(node.getBoundingClientRect().height);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [edit.verify, edit.error, busy, width]);

  if (!anchorPoint) return null;
  const left = Math.min(
    Math.max(12, anchorPoint.x - 40),
    Math.max(12, window.innerWidth - width - 16),
  );
  const top = placeFloatingCard(anchorPoint.y, cardHeight, window.innerHeight);
  const chars = selectionChars(edit.original);
  return (
    <div
      ref={cardRef}
      className="wd-assist-preview is-floating"
      style={{ left, top, width }}
      data-writing-selection-verify=""
      role="dialog"
      aria-label="选中文字查证"
    >
      <div className="wd-assist-preview-head">
        <strong>第 {edit.sectionNo} 章 · 查证</strong>
        {busy ? (
          <span>
            已用 {seconds} 秒
            <button
              type="button"
              className="wd-assist-stop"
              onClick={onStop}
              disabled={stopping}
              data-writing-selection-stop=""
            >
              {stopping ? "停止中…" : "停止"}
            </button>
          </span>
        ) : edit.verify ? (
          <span className="wd-assist-kind" data-writing-selection-verdict={edit.verify.verdict}>
            {edit.verify.verdict}
          </span>
        ) : (
          <span>待查看</span>
        )}
      </div>
      <div className="wd-assist-compare">
        <div>
          <span className="wd-assist-compare-label">选中文字 · {chars} 字</span>
          <p>{edit.original}</p>
        </div>
        <div>
          <span className="wd-assist-compare-label">查证结果</span>
          <p data-writing-selection-explanation="">
            {busy ? "正在查证…" : edit.verify?.explanation || "暂无结果。"}
          </p>
        </div>
      </div>
      {edit.verify?.sourceHint ? (
        <div className="wd-assist-compare">
          <div>
            <span className="wd-assist-compare-label">来源线索</span>
            <p>{edit.verify.sourceHint}</p>
          </div>
        </div>
      ) : null}
      <p className="wd-assist-warning">仅参考：不修改正文，也不自动插入引用。</p>
      {edit.error ? <p className="wd-assist-error">{edit.error}</p> : null}
      <div className="wd-assist-preview-actions">
        <button
          type="button"
          className="wr-primary-button"
          disabled={busy || !edit.verify}
          onClick={onCopy}
          data-writing-selection-copy=""
        >
          复制解释
        </button>
        <button
          type="button"
          className="wr-text-button"
          disabled={busy}
          onClick={onRegenerate}
          data-writing-selection-renew=""
        >
          换一种解释
        </button>
        <button type="button" className="wr-text-button" onClick={onClose} data-writing-selection-close="">
          关闭
        </button>
      </div>
    </div>
  );
}

export function SelectionPreviewCard({
  edit,
  seconds,
  stopping,
  onApply,
  onRegenerate,
  onCancel,
  onStop,
}: {
  edit: SelectionEdit;
  seconds: number | null;
  stopping: boolean;
  onApply: () => void;
  onRegenerate: () => void;
  onCancel: () => void;
  onStop: () => void;
}) {
  const busy = seconds !== null;
  const anchorPoint = useFollowAnchor(edit.anchor);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [cardHeight, setCardHeight] = useState(320);
  const width = Math.min(440, Math.max(240, window.innerWidth - 32));

  useLayoutEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    const update = () => setCardHeight(node.getBoundingClientRect().height);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [edit.suggestion, edit.error, busy, width]);

  if (!anchorPoint) return null;
  const left = Math.min(
    Math.max(12, anchorPoint.x - 40),
    Math.max(12, window.innerWidth - width - 16),
  );
  const top = placeFloatingCard(anchorPoint.y, cardHeight, window.innerHeight);
  return (
    <div
      ref={cardRef}
      className="wd-assist-preview is-floating"
      style={{ left, top, width }}
      data-writing-selection-preview=""
      role="dialog"
      aria-label="选中文字预览"
    >
      <div className="wd-assist-preview-head">
        <strong>第 {edit.sectionNo} 章 · {edit.action}</strong>
        {busy ? (
          <span>
            已用 {seconds} 秒
            <button
              type="button"
              className="wd-assist-stop"
              onClick={onStop}
              disabled={stopping}
              data-writing-selection-stop=""
            >
              {stopping ? "停止中…" : "停止"}
            </button>
          </span>
        ) : (
          <span>待应用</span>
        )}
      </div>
      {hasQuoteRisk(edit.original) ? (
        <p className="wd-assist-warning">选区含引用原文，应用后建议核对原文准确性。</p>
      ) : null}
      <div className="wd-assist-compare">
        <div>
          <span className="wd-assist-compare-label">原文 · {edit.original.replace(/\s/g, "").length} 字</span>
          <p>{edit.original}</p>
        </div>
        <div>
          <span className="wd-assist-compare-label">建议</span>
          <p>{busy ? "正在生成…" : edit.suggestion || "暂无建议。"}</p>
        </div>
      </div>
      {edit.error ? <p className="wd-assist-error">{edit.error}</p> : null}
      <div className="wd-assist-preview-actions">
        <button
          type="button"
          className="wr-primary-button"
          disabled={busy || !edit.suggestion}
          onClick={onApply}
          data-writing-selection-apply=""
        >
          应用
        </button>
        <button
          type="button"
          className="wr-text-button"
          disabled={busy}
          onClick={onRegenerate}
          data-writing-selection-regenerate=""
        >
          换一版
        </button>
        <button type="button" className="wr-text-button" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

export function shortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function countWords(content: string | null | undefined): number {
  return content ? content.replace(/\s/g, "").length : 0;
}

export function paragraphsOf(content: string): string[] {
  return content
    .split("\n\n")
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

export function isMissingOutline(message: string): boolean {
  return message.includes("尚未确认大纲") || message.includes("outline.md");
}

export const CN_NUMBERS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

export function cnNumber(value: number): string {
  if (value <= 10) return CN_NUMBERS[value] ?? String(value);
  if (value < 20) return "十" + (CN_NUMBERS[value - 10] ?? "");
  return String(value);
}

export function readActiveId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function writeActiveId(value: string | null) {
  try {
    if (value) window.localStorage.setItem(ACTIVE_KEY, value);
    else window.localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // 本机缓存不可写只影响下次默认打开，不影响当前任务。
  }
}

export function Drawer({
  title,
  onClose,
  children,
  narrow = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  narrow?: boolean;
}) {
  return (
    <div className="wd-drawer-backdrop" onClick={onClose} data-writing-drawer="">
      <div
        className={"wd-drawer" + (narrow ? " wd-drawer-left" : "")}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="wd-drawer-head">
          <div className="wd-drawer-title">{title}</div>
          <button type="button" className="wd-drawer-close wr-icon-button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="wd-drawer-body">{children}</div>
      </div>
    </div>
  );
}

export type SourceKind = "thread" | "worklog" | "task" | "knowledge" | "material";

export const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  thread: "对话",
  worklog: "工作记录",
  task: "任务",
  knowledge: "知识库",
  material: "已存资料",
};

export interface SourceOption {
  key: string;
  title: string;
  summary: string;
  meta: string;
  text: string;
  thread?: SceneThread;
}

export function threadSourceText(thread: SceneThread): string {
  const messages = thread.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .filter((message) => message.text.trim().length > 0);
  const firstUser = messages.find((message) => message.role === "user");
  const recent = messages.slice(-10);
  if (firstUser && !recent.includes(firstUser)) recent.unshift(firstUser);
  const lines = recent.map((message) => {
    const limit = message.role === "user" ? 600 : 900;
    const clipped = message.text.trim().length > limit
      ? message.text.trim().slice(0, limit) + "…"
      : message.text.trim();
    return (message.role === "user" ? "【我】" : "【AI】") + " " + clipped;
  });
  return ("来源：对话《" + thread.title + "》\n对话主题：" + thread.title + "\n\n" + lines.join("\n\n")).slice(
    0,
    6000,
  );
}

/**
 * 带入内容来源面板（OD-WT-816）：统一列出对话、工作记录、任务、知识库、已存资料。
 * 选中一条后直接新建稿件并绑定为本稿来源，进入画布写作。
 */
export function WritingSourcePanel({
  threads,
  onUseText,
  onUseThread,
}: {
  threads: SceneThread[];
  onUseText: (text: string, title?: string) => void;
  onUseThread: (thread: SceneThread) => void;
}) {
  const [kind, setKind] = useState<SourceKind>("thread");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<SourceOption[]>([]);

  const threadOptions = useMemo(() => {
    const query = keyword.trim();
    return threads
      .filter((thread) => !query || thread.title.includes(query))
      .slice(0, 12)
      .map((thread): SourceOption => ({
        key: thread.id,
        title: thread.title || "未命名对话",
        summary: thread.messages.slice(-1)[0]?.text?.slice(0, 220) ?? "",
        meta: "对话",
        text: threadSourceText(thread),
        thread,
      }));
  }, [keyword, threads]);

  async function search() {
    if (kind === "thread") return;
    const query = keyword.trim();
    if ((kind === "worklog" || kind === "task") && !query) {
      setError("先输入一个关键词。");
      return;
    }
    setLoading(true);
    setError(null);
    setOptions([]);
    try {
      if (kind === "worklog") {
        const data = await shell.writingWorklogCandidates(query);
        setOptions(
          data.items.map((item: WritingWorklogCandidate): SourceOption => ({
            key: "worklog-" + item.record_id,
            title: item.title,
            summary: item.summary,
            meta: "工作记录 · " + item.record_date,
            text: "来源：工作记录《" + item.title + "》\n日期：" + item.record_date + "\n摘要：" + item.summary,
          })),
        );
      } else if (kind === "task") {
        const data = await shell.writingTaskCandidates(query);
        setOptions(
          data.items.map((item: WritingTaskCandidate): SourceOption => ({
            key: "task-" + item.task_id,
            title: item.title,
            summary: item.progress_summary,
            meta: "工作任务 · " + item.state,
            text: "来源：工作任务《" + item.title + "》\n状态：" + item.state + "\n进展：" + item.progress_summary,
          })),
        );
      } else if (kind === "knowledge") {
        const data = await shell.knowledgeVaultSearch({ keyword: query, tags: [], properties: [] });
        setOptions(
          data.hits.slice(0, 20).map((hit: KnowledgeVaultSearchHit): SourceOption => ({
            key: "knowledge-" + hit.relative_path,
            title: hit.file_name,
            summary: hit.snippet ?? hit.relative_path,
            meta: "知识库 · " + (hit.tags.length > 0 ? hit.tags.join("、") : "无标签"),
            text: "来源：知识库《" + hit.file_name + "》\n定位：" + hit.relative_path + "\n片段：" + (hit.snippet ?? ""),
          })),
        );
      } else if (kind === "material") {
        const data = await shell.materialList({});
        const seen = data.items.filter(
          (item) => !query || item.title.includes(query) || item.content.includes(query),
        );
        setOptions(
          seen.slice(0, 20).map((item: WritingMaterial): SourceOption => ({
            key: "material-" + item.material_id,
            title: item.title,
            summary: item.content.slice(0, 240),
            meta: "素材 · " + item.material_type + " · " + item.review_status,
            text: "来源：素材《" + item.title + "》\n类型：" + item.material_type + "\n内容：" + item.content.slice(0, 3000),
          })),
        );
      }
    } catch (value) {
      setError(errText(value));
    } finally {
      setLoading(false);
    }
  }

  const visible = kind === "thread" ? threadOptions : options;

  return (
    <div className="wd-source-panel" data-writing-source-panel="">
      <p className="wd-source-hint">
        选择一条已有对话、工作记录、任务或知识卡片，直接带入新稿作为写作来源（本地文件可在稿件右侧「来源」页签直接上传）。
      </p>
      <div className="wd-library-tabs" role="tablist" aria-label="来源类型">
        {(
          ["thread", "worklog", "task", "knowledge", "material"] as const
        ).map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={kind === key}
            className={"wd-library-tab " + (kind === key ? "active" : "")}
            onClick={() => {
              setKind(key);
              setOptions([]);
              setError(null);
            }}
            data-writing-source-tab={key}
          >
            {SOURCE_KIND_LABELS[key]}
          </button>
        ))}
      </div>
      <div className="wd-source-search">
        <input
          className="neu-inset-field wd-source-keyword"
          value={keyword}
          placeholder={kind === "thread" ? "按对话标题筛选" : "输入关键词"}
          onChange={(event) => setKeyword(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void search();
          }}
          data-writing-source-keyword=""
        />
        {kind === "thread" ? null : (
          <button
            type="button"
            className="wr-primary-button"
            disabled={loading}
            onClick={() => void search()}
            data-writing-source-search=""
          >
            {loading ? "查找中…" : "查找"}
          </button>
        )}
      </div>
      {error ? <p className="wd-assist-error" role="status">{error}</p> : null}
      {!loading && visible.length === 0 ? (
        <p className="wd-source-empty">
          {kind === "thread"
            ? "还没有这个场景的对话。先在首页聊出思路，再回来带入。"
            : "还没有结果。换一个关键词再查。"}
        </p>
      ) : null}
      <div className="wd-source-list">
        {visible.map((option) => (
          <article className="wd-source-item" key={option.key} data-writing-source-item={option.key}>
            <div className="wd-source-item-main">
              <span className="wd-source-meta">{option.meta}</span>
              <h3>{option.title}</h3>
              <p>{option.summary}</p>
            </div>
            <button
              type="button"
              className="wr-primary-button shrink-0"
              onClick={() => {
                if (option.thread) onUseThread(option.thread);
                else onUseText(option.text, option.title);
              }}
              data-writing-source-use=""
            >
              带入
            </button>
          </article>
        ))}
      </div>
    </div>
  );
}

export function LibraryDrawer({
  tab,
  onTab,
  onClose,
  task,
  tasks,
  tasksLoading,
  onOpenTask,
  onNewDraft,
  onDeleteTask,
  artifacts,
  artifactsLoaded,
  artifactsError,
  emptyHint,
  includeSubdirs,
  onToggleSubdirs,
  stalePaths,
  onOpenArtifact,
  threads,
  nowSeconds,
  onOpenThread,
  onNewThread,
  onNavigateHome,
  onUseForWriting,
}: {
  tab: LibraryTab;
  onTab: (tab: LibraryTab) => void;
  onClose: () => void;
  task: WritingTask | null;
  tasks: WritingTask[];
  tasksLoading: boolean;
  onOpenTask: (writingId: string) => void;
  onNewDraft: () => void;
  onDeleteTask: (item: WritingTask) => void;
  artifacts: OfflineArtifactEntry[];
  artifactsLoaded: boolean;
  artifactsError: string | null;
  emptyHint: string;
  includeSubdirs: boolean;
  onToggleSubdirs: (next: boolean) => void;
  stalePaths?: Set<string>;
  onOpenArtifact: (relativePath: string) => void;
  threads: SceneThread[];
  nowSeconds: number;
  onOpenThread: (id: string) => void;
  onNewThread: () => void;
  onNavigateHome: () => void;
  onUseForWriting?: (thread: SceneThread) => void;
}) {
  const [query, setQuery] = useState("");
  const tabs: Array<{ key: LibraryTab; label: string }> = [
    { key: "tasks", label: "稿件" },
    { key: "artifacts", label: "成果" },
    { key: "threads", label: "对话" },
  ];
  const filteredTasks = useMemo(() => {
    const kw = query.trim().toLowerCase();
    return [...tasks]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .filter((item) => !kw || item.title.toLowerCase().includes(kw));
  }, [tasks, query]);

  return (
    <div className="wd-drawer-backdrop" onClick={onClose} data-writing-library="">
      <div className="wd-drawer wd-drawer-left" onClick={(event) => event.stopPropagation()}>
        <div className="wd-drawer-head">
          <div className="wd-drawer-title">所有稿件</div>
          <button type="button" className="wd-drawer-close wr-icon-button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="wd-library-tabs" role="tablist" aria-label="稿件历史">
          {tabs.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              className={"wd-library-tab " + (tab === item.key ? "active" : "")}
              onClick={() => onTab(item.key)}
              data-writing-library-tab={item.key}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="wd-drawer-body">
          {tab === "tasks" ? (
            <div className="flex flex-col gap-2.5" data-writing-task-list="">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索稿件标题…"
                  className="neu-inset-field min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-[11.5px] text-[color:var(--od-neu-ink)] outline-none"
                />
                <button
                  type="button"
                  className="wr-primary-button shrink-0"
                  onClick={() => {
                    onClose();
                    onNewDraft();
                  }}
                >
                  + 新建稿件
                </button>
              </div>
              {tasksLoading && tasks.length === 0 ? (
                <p className="text-[11px] text-[color:var(--od-neu-ink-3)]">正在读取稿件…</p>
              ) : filteredTasks.length === 0 ? (
                <p className="text-[11px] text-[color:var(--od-neu-ink-3)]">
                  {tasks.length === 0 ? "还没有稿件，点击右上角「+ 新建稿件」开始写作。" : "没有匹配的稿件。"}
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {filteredTasks.map((item) => {
                    const active = task?.writing_id === item.writing_id;
                    const statusBadge =
                      item.status === "已定稿" || item.status === "已归档" ? item.status : "写作中";
                    return (
                      <div
                        key={item.writing_id}
                        className={
                          "group flex items-center gap-2 rounded-lg px-3 py-2 transition-colors " +
                          (active
                            ? "bg-[color:var(--od-neu-sunken)] shadow-[var(--od-neu-inset-1)]"
                            : "hover:bg-[color:var(--od-neu-sunken)]/60")
                        }
                        data-writing-library-item={item.writing_id}
                      >
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left"
                          onClick={() => onOpenTask(item.writing_id)}
                        >
                          <div className="truncate text-[12px] font-medium text-[color:var(--od-neu-ink)]">
                            {item.title || "未命名文稿"}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[color:var(--od-neu-ink-3)]">
                            <span>{relativeTime(item.updated_at)}</span>
                            <span>·</span>
                            <span>{statusBadge}</span>
                            {active ? (
                              <>
                                <span>·</span>
                                <span className="text-[color:var(--od-neu-accent-ink)]">当前</span>
                              </>
                            ) : null}
                          </div>
                        </button>
                        <button
                          type="button"
                          className="shrink-0 rounded p-1 text-[color:var(--od-neu-ink-3)] opacity-60 transition-opacity hover:text-error group-hover:opacity-100"
                          aria-label={"删除 " + item.title}
                          title="删除稿件"
                          onClick={() => onDeleteTask(item)}
                        >
                          <Icon name="trash" className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : tab === "artifacts" ? (
            <>
              {!artifactsLoaded && !artifactsError ? (
                <p className="mb-2 text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
                  正在读取成果目录…
                </p>
              ) : null}
              {artifactsError ? (
                <p className="mb-2 text-[10.5px] leading-relaxed text-error">
                  读取成果目录失败：{artifactsError}。这里不把它当成「没有成果」。
                </p>
              ) : null}
              <ArtifactExplorer
                files={artifacts}
                emptyHint={emptyHint}
                includeSubdirs={includeSubdirs}
                onToggleSubdirs={onToggleSubdirs}
                showTypeLabels
                stalePaths={stalePaths}
                onOpen={onOpenArtifact}
              />
            </>
          ) : (
            <>
              <section className="wd-rail mb-3">
                <div className="wd-rail-head">
                  <div className="wd-rail-title">本次写作</div>
                </div>
                <p className="mt-2 text-[10px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
                  {task ? "当前文档：" + task.title : "还没有打开稿件。"}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button type="button" className="wr-text-button ml-auto" onClick={onNavigateHome}>
                    回首页继续讨论
                  </button>
                </div>
              </section>
              <WritingInspirationShelf
                threads={threads}
                nowSeconds={nowSeconds}
                onOpenThread={onOpenThread}
                onNewThread={onNewThread}
                onUseForWriting={onUseForWriting}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

