import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { shell } from "../api";
import type { SceneThread } from "../sceneThreads";
import type {
  KnowledgeVaultSearchHit,
  OfflineArtifactEntry,
  WritingDocumentType,
  WritingMaterial,
  WritingStyleAntiExample,
  WritingStyleCard,
  WritingStyleCardDraft,
  WritingStyleDimensions,
  WritingStyleExample,
  WritingTask,
  WritingTaskCandidate,
  WritingTaskStatus,
  WritingWorklogCandidate,
} from "../types";
import { ArtifactExplorer } from "./ArtifactExplorer";
import { WritingInspirationShelf } from "./WritingStudio";
import { WritingWorkbench } from "./WritingWorkbench";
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
  default: "默认模型在首页设置。保存会重启引擎，并可能中断在途会话。",
  current: "只读：当前引擎实际加载的 provider 与 model。",
  task: "写入本稿件的模型偏好，之后的写作调用都按它透传。不重启引擎。",
  once: "只影响下一次写作调用；不写任务，不重启引擎。",
};

export type LibraryTab = "tasks" | "artifacts" | "threads";
export type DrawerState =
  | { kind: "library"; tab: LibraryTab }
  | { kind: "sources" }
  | { kind: "think" }
  | { kind: "outline" }
  | { kind: "section"; sectionNo: number }
  | { kind: "collect" }
  | { kind: "materials" }
  | { kind: "factcheck" }
  | { kind: "review" }
  | { kind: "versions" }
  | { kind: "brief" }
  | { kind: "style" }
  | { kind: "context" }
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
        <p className="wd-assist-warning">选区含引用原文，应用后可能影响引用匹配，记得在审校里复核。</p>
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

/** 写作流程的六步：每一步都对应任务状态，界面用它告诉用户现在在哪、下一步做什么。 */
export const FLOW_STEPS: Array<{ label: string; hint: string; next: string }> = [
  { label: "需求", hint: "确认写什么、给谁看，可先写前思考", next: "素材收集" },
  { label: "素材", hint: "采纳材料与依据", next: "大纲" },
  { label: "大纲", hint: "确认章节结构", next: "正文" },
  { label: "正文", hint: "逐章写正文", next: "核验" },
  { label: "核验", hint: "核对事实与引用", next: "定稿" },
  { label: "定稿", hint: "导出与归档", next: "完成" },
];

/** 每个步骤对应的任务状态；第 6 步在「待审核」时先进入十维审阅。 */
export const FLOW_STATUSES: WritingTaskStatus[] = [
  "需求待整理",
  "素材收集中",
  "大纲待确认",
  "写作中",
  "待核验",
  "待审核",
];

export function stepOf(status: WritingTaskStatus | undefined): number {
  switch (status) {
    case "需求待整理":
      return 1;
    case "素材收集中":
      return 2;
    case "大纲待确认":
      return 3;
    case "写作中":
      return 4;
    case "待核验":
    case "待审核":
      return 5;
    case "已定稿":
    case "已归档":
      return 6;
    default:
      return 1;
  }
}

/** 顶部只显示四段，完整状态放在悬浮说明与流程菜单里。 */
export function stageOf(status: WritingTaskStatus | undefined): { label: string; step: number } {
  switch (status) {
    case "需求待整理":
    case "素材收集中":
    case "大纲待确认":
      return { label: "开始", step: 1 };
    case "写作中":
    case "待核验":
      return { label: "写作", step: 4 };
    case "待审核":
      return { label: "审校", step: 5 };
    case "已定稿":
    case "已归档":
      return { label: "交付", step: 6 };
    default:
      return { label: "开始", step: 1 };
  }
}

/** 更多菜单按文档、工具、交付三组排列，组间用细线分隔。 */
export const MORE_MENU_GROUPS = [
  [
    ["brief", "文档简报"],
    ["context", "本章资料"],
    ["think", "写前思考"],
    ["materials", "素材库"],
  ],
  [
    ["outline", "大纲"],
    ["versions", "版本"],
    ["style", "风格"],
  ],
  [["archive", "导出归档"]],
] as const;

export const CN_NUMBERS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

export const BRIEF_DOCUMENT_TYPES: WritingDocumentType[] = [
  "自由写作",
  "月度总结",
  "年度总结",
  "专项汇报",
  "经验交流",
  "典型案例",
  "调研报告",
  "工作方案",
  "领导讲话",
  "工作简报",
  "专题分析",
  "会议发言",
  "个人述职",
];

export const BRIEF_FIELD_BASE =
  "neu-inset-field w-full px-2.5 py-1.5 text-[12px] leading-relaxed text-[color:var(--od-neu-ink)] outline-none";
export const BRIEF_FIELD_CLASS = BRIEF_FIELD_BASE + " rounded-lg";
export const BRIEF_AREA_CLASS = BRIEF_FIELD_BASE + " rounded-[2px]";

export type BriefForm = {
  title: string;
  document_type: WritingDocumentType;
  writing_purpose: string;
  audience: string;
  writing_period: string;
  topic: string;
  requirements: string;
  expected_length: string;
  writing_style: string;
};

export function briefFormOf(task: WritingTask): BriefForm {
  return {
    title: task.title,
    document_type: task.document_type,
    writing_purpose: task.writing_purpose,
    audience: task.audience,
    writing_period: task.writing_period,
    topic: task.topic,
    requirements: task.requirements,
    expected_length: task.expected_length,
    writing_style: task.writing_style,
  };
}

/** 文档简报的查看/编辑切换；已归档与已取消任务只读。 */
export function WritingBriefPanel({
  task,
  onSaved,
  onOpenCollect,
  onOpenOutline,
  onOpenStyle,
}: {
  task: WritingTask;
  onSaved: () => void;
  onOpenCollect: () => void;
  onOpenOutline: () => void;
  onOpenStyle: () => void;
}) {
  const editable = task.status !== "已归档" && task.status !== "已取消";
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState<BriefForm>(() => briefFormOf(task));

  useEffect(() => {
    if (!editing) {
      setForm(briefFormOf(task));
      setError(null);
    }
  }, [task, editing]);

  useEffect(() => {
    if (!editable) setEditing(false);
  }, [editable]);

  function update<K extends keyof BriefForm>(key: K, value: BriefForm[K]) {
    setForm((previous) => ({ ...previous, [key]: value }));
  }

  async function save() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await shell.writingUpdate({
        writing_id: task.writing_id,
        patch: {
          title: form.title,
          document_type: form.document_type,
          writing_purpose: form.writing_purpose,
          audience: form.audience,
          writing_period: form.writing_period,
          topic: form.topic,
          requirements: form.requirements,
          expected_length: form.expected_length,
          writing_style: form.writing_style,
          reason: "用户在文档简报里修改",
        },
      });
      setEditing(false);
      setNotice("简报已更新，已记入状态记录。");
      onSaved();
    } catch (value) {
      setError(errText(value));
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    return (
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        data-writing-brief-form=""
      >
        <div className="grid grid-cols-2 gap-2">
          <label className="wr-field-label col-span-2">
            标题
            <input
              className={BRIEF_FIELD_CLASS}
              value={form.title}
              onChange={(event) => update("title", event.target.value)}
              aria-label="简报标题"
              data-writing-brief-title=""
            />
          </label>
          <label className="wr-field-label">
            类型
            <select
              className={BRIEF_FIELD_CLASS}
              value={form.document_type}
              onChange={(event) =>
                update("document_type", event.target.value as WritingDocumentType)
              }
              aria-label="简报类型"
              data-writing-brief-type=""
            >
              {BRIEF_DOCUMENT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          <label className="wr-field-label">
            周期
            <input
              className={BRIEF_FIELD_CLASS}
              value={form.writing_period}
              onChange={(event) => update("writing_period", event.target.value)}
              aria-label="简报周期"
            />
          </label>
          <label className="wr-field-label">
            受众
            <input
              className={BRIEF_FIELD_CLASS}
              value={form.audience}
              onChange={(event) => update("audience", event.target.value)}
              aria-label="简报受众"
            />
          </label>
          <label className="wr-field-label">
            篇幅
            <input
              className={BRIEF_FIELD_CLASS}
              value={form.expected_length}
              onChange={(event) => update("expected_length", event.target.value)}
              aria-label="简报篇幅"
            />
          </label>
          <label className="wr-field-label">
            风格
            <input
              className={BRIEF_FIELD_CLASS}
              value={form.writing_style}
              onChange={(event) => update("writing_style", event.target.value)}
              aria-label="简报风格"
            />
          </label>
          <label className="wr-field-label col-span-2">
            主题
            <input
              className={BRIEF_FIELD_CLASS}
              value={form.topic}
              onChange={(event) => update("topic", event.target.value)}
              aria-label="简报主题"
            />
          </label>
          <label className="wr-field-label col-span-2">
            目的
            <textarea
              className={BRIEF_AREA_CLASS + " min-h-[52px] resize-y"}
              value={form.writing_purpose}
              onChange={(event) => update("writing_purpose", event.target.value)}
              aria-label="简报目的"
            />
          </label>
          <label className="wr-field-label col-span-2">
            写作要点
            <textarea
              className={BRIEF_AREA_CLASS + " min-h-[92px] resize-y"}
              value={form.requirements}
              onChange={(event) => update("requirements", event.target.value)}
              aria-label="简报写作要点"
            />
          </label>
        </div>
        {error ? <p className="text-[11.5px] leading-relaxed text-error">{error}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            className="wr-primary-button"
            disabled={saving || !form.title.trim()}
            data-writing-brief-save=""
          >
            {saving ? "保存中…" : "保存"}
          </button>
          <button
            type="button"
            className="wr-ghost-button"
            onClick={() => {
              setEditing(false);
              setForm(briefFormOf(task));
              setError(null);
            }}
          >
            取消
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-writing-brief-view="">
      {editable ? (
        <div className="flex justify-end">
          <button
            type="button"
            className="wr-ghost-button"
            onClick={() => {
              setError(null);
              setNotice(null);
              setEditing(true);
            }}
            data-writing-brief-edit=""
          >
            编辑简报
          </button>
        </div>
      ) : null}
      {notice ? (
        <p className="text-[11.5px] leading-relaxed text-[color:var(--od-neu-accent-ink)]">
          {notice}
        </p>
      ) : null}
      <div className="wd-brief-grid">
        <div className="col-span-2">
          标题
          <strong>{task.title}</strong>
        </div>
        <div>
          类型
          <strong>{task.document_type}</strong>
        </div>
        <div>
          周期
          <strong>{task.writing_period || "—"}</strong>
        </div>
        <div className="col-span-2">
          主题
          <strong>{task.topic || "—"}</strong>
        </div>
        <div>
          受众
          <strong>{task.audience || "—"}</strong>
        </div>
        <div>
          目的
          <strong>{task.writing_purpose || "—"}</strong>
        </div>
        <div>
          篇幅
          <strong>{task.expected_length || "—"}</strong>
        </div>
        <div>
          风格
          <strong>{task.writing_style || "—"}</strong>
        </div>
      </div>
      {task.requirements ? (
        <div>
          <div className="wd-rail-title text-[12px]">写作要点</div>
          <p className="mt-1 whitespace-pre-wrap text-[12px] leading-relaxed text-[color:var(--od-neu-ink-2)]">
            {task.requirements}
          </p>
        </div>
      ) : null}
      <div className="text-[11.5px] text-[color:var(--od-neu-ink-3)]">
        素材 {task.selected_material_ids.length} · 知识 {task.selected_knowledge_ids.length}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="wr-primary-button" onClick={onOpenCollect}>
          素材管理
        </button>
        <button type="button" className="wr-ghost-button" onClick={onOpenOutline}>
          大纲
        </button>
        <button type="button" className="wr-ghost-button" onClick={onOpenStyle} data-writing-style-open="">
          风格设置
        </button>
      </div>
    </div>
  );
}

export type StyleDimensionKey = "用词" | "句式" | "段落结构" | "论述方式" | "格式惯例" | "禁忌";

export const STYLE_DIMENSION_KEYS: StyleDimensionKey[] = [
  "用词",
  "句式",
  "段落结构",
  "论述方式",
  "格式惯例",
  "禁忌",
];

export type StyleDimensionForm = { summary: string; rules: string };

export type StyleForm = {
  dimensions: Record<StyleDimensionKey, StyleDimensionForm>;
  examples: string;
  anti: string;
};

export function emptyStyleForm(): StyleForm {
  const dimensions = {} as Record<StyleDimensionKey, StyleDimensionForm>;
  for (const key of STYLE_DIMENSION_KEYS) dimensions[key] = { summary: "", rules: "" };
  return { dimensions, examples: "", anti: "" };
}

export function splitStyleLines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function styleFormOf(card: WritingStyleCard): StyleForm {
  const form = emptyStyleForm();
  for (const key of STYLE_DIMENSION_KEYS) {
    const dimension = card.dimensions[key];
    form.dimensions[key] = { summary: dimension.summary, rules: dimension.rules.join("\n") };
  }
  form.examples = card.examples
    .map((example) => (example.source_note ? example.quote + "｜" + example.source_note : example.quote))
    .join("\n");
  form.anti = card.anti_examples
    .map((example) => (example.note ? example.quote + "｜" + example.note : example.quote))
    .join("\n");
  return form;
}

export function splitQuoteLine(line: string): [string, string] {
  const index = line.search(/[｜|]/);
  if (index < 0) return [line.trim(), ""];
  return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
}

export function styleDraftOf(documentType: WritingDocumentType, form: StyleForm): WritingStyleCardDraft {
  const dimensionOf = (key: StyleDimensionKey) => ({
    summary: form.dimensions[key].summary.trim(),
    rules: splitStyleLines(form.dimensions[key].rules),
  });
  const examples: WritingStyleExample[] = splitStyleLines(form.examples).map((line) => {
    const [quote, source_note] = splitQuoteLine(line);
    return { quote, source_note };
  });
  const antiExamples: WritingStyleAntiExample[] = splitStyleLines(form.anti).map((line) => {
    const [quote, note] = splitQuoteLine(line);
    return { quote, note };
  });
  const dimensions: WritingStyleDimensions = {
    "用词": dimensionOf("用词"),
    "句式": dimensionOf("句式"),
    "段落结构": dimensionOf("段落结构"),
    "论述方式": dimensionOf("论述方式"),
    "格式惯例": dimensionOf("格式惯例"),
    "禁忌": dimensionOf("禁忌"),
  };
  return { document_type: documentType, dimensions, examples, anti_examples: antiExamples };
}

export function styleStatusLabel(status: string | undefined): string {
  if (status === "active") return "已生效";
  if (status === "candidate") return "候选 · 待确认";
  if (status === "disabled") return "已停用";
  return "未创建";
}

/** 风格卡最小管理抽屉：选文稿类型 → 编辑六维度 → 保存候选 → 确认生效。 */
export function WritingStylePanel({ initialType }: { initialType: WritingDocumentType }) {
  const [documentType, setDocumentType] = useState<WritingDocumentType>(initialType);
  const [cards, setCards] = useState<WritingStyleCard[]>([]);
  const [issues, setIssues] = useState<{ file: string; reason: string }[]>([]);
  const [form, setForm] = useState<StyleForm>(emptyStyleForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadList(): Promise<WritingStyleCard[]> {
    const listing = await shell.styleCardList();
    setCards(listing.items);
    setIssues(listing.issues);
    return listing.items;
  }

  useEffect(() => {
    void (async () => {
      try {
        const items = await loadList();
        const card = items.find((item) => item.document_type === initialType);
        setForm(card ? styleFormOf(card) : emptyStyleForm());
      } catch (value) {
        setError(errText(value));
      }
    })();
    // 只在打开抽屉时读一次；切换类型时由 selectType 单独读表单。
  }, []);

  const card = cards.find((item) => item.document_type === documentType) ?? null;

  function selectType(next: WritingDocumentType) {
    setDocumentType(next);
    setError(null);
    setNotice(null);
    const target = cards.find((item) => item.document_type === next);
    setForm(target ? styleFormOf(target) : emptyStyleForm());
  }

  function updateDimension(key: StyleDimensionKey, patch: Partial<StyleDimensionForm>) {
    setForm((previous) => ({
      ...previous,
      dimensions: {
        ...previous.dimensions,
        [key]: { ...previous.dimensions[key], ...patch },
      },
    }));
  }

  async function refreshAfter(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (value) {
      setError(errText(value));
    } finally {
      setBusy(false);
    }
  }

  function save() {
    void refreshAfter(async () => {
      await shell.styleCardSave(styleDraftOf(documentType, form));
      const items = await loadList();
      const saved = items.find((item) => item.document_type === documentType);
      if (saved) setForm(styleFormOf(saved));
      setNotice("已保存候选。确认生效后才会用于大纲、章节与审阅提示词。");
    });
  }

  function confirmCard() {
    void refreshAfter(async () => {
      await shell.styleCardConfirm(documentType);
      const items = await loadList();
      const saved = items.find((item) => item.document_type === documentType);
      if (saved) setForm(styleFormOf(saved));
      setNotice(`「${documentType}」风格卡已生效，后续提示词会按这张卡写作。`);
    });
  }

  function disableCard() {
    void refreshAfter(async () => {
      await shell.styleCardDisable(documentType);
      const items = await loadList();
      const saved = items.find((item) => item.document_type === documentType);
      if (saved) setForm(styleFormOf(saved));
      setNotice("已停用。提示词回到默认底稿，直到重新确认。");
    });
  }

  function deleteCard() {
    void refreshAfter(async () => {
      await shell.styleCardDelete(documentType);
      await loadList();
      setForm(emptyStyleForm());
      setNotice("已删除风格卡。");
    });
  }

  return (
    <div className="flex min-h-0 flex-col gap-3" data-writing-style-panel="">
      <div className="grid grid-cols-2 gap-2">
        <label className="wr-field-label">
          文稿类型
          <select
            className={BRIEF_FIELD_CLASS}
            value={documentType}
            onChange={(event) => selectType(event.target.value as WritingDocumentType)}
            data-writing-style-type=""
          >
            {BRIEF_DOCUMENT_TYPES.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
        <div className="wr-field-label">
          状态
          <div className="flex h-[30px] items-center gap-2 text-[12px] text-[color:var(--od-neu-ink)]">
            <span className="wr-chip" data-writing-style-status={card?.status ?? "none"}>
              {styleStatusLabel(card?.status)}
            </span>
            {card?.confirmed_at ? (
              <span className="text-[11px] text-[color:var(--od-neu-ink-3)]">
                {shortTime(card.confirmed_at)} 确认
              </span>
            ) : null}
          </div>
        </div>
      </div>
      {issues.length > 0 ? (
        <p className="text-[11.5px] leading-relaxed text-error">
          风格卡目录有 {issues.length} 个文件无法读取：{issues[0].file} · {issues[0].reason}
        </p>
      ) : null}
      <div className="grid gap-2 md:grid-cols-2">
        {STYLE_DIMENSION_KEYS.map((key) => (
          <div key={key} className="flex flex-col gap-1.5">
            <label className="wr-field-label">
              {key}
              <input
                className={BRIEF_FIELD_CLASS}
                value={form.dimensions[key].summary}
                placeholder="一句话概述，最多 200 字"
                onChange={(event) => updateDimension(key, { summary: event.target.value })}
                data-writing-style-summary={key}
              />
            </label>
            <textarea
              className={BRIEF_AREA_CLASS + " min-h-[56px] resize-y"}
              value={form.dimensions[key].rules}
              placeholder="每行一条规则，每条最多 80 字、最多 8 条"
              aria-label={`${key}规则`}
              onChange={(event) => updateDimension(key, { rules: event.target.value })}
              data-writing-style-rules={key}
            />
          </div>
        ))}
        <label className="wr-field-label">
          正例
          <textarea
            className={BRIEF_AREA_CLASS + " min-h-[72px] resize-y"}
            value={form.examples}
            placeholder="每行一条，格式：原文｜来源说明（原文 ≤300 字，最多 20 条）"
            onChange={(event) => setForm((previous) => ({ ...previous, examples: event.target.value }))}
            data-writing-style-examples=""
          />
        </label>
        <label className="wr-field-label">
          反例
          <textarea
            className={BRIEF_AREA_CLASS + " min-h-[72px] resize-y"}
            value={form.anti}
            placeholder="每行一条，格式：原文｜说明（最多 10 条）"
            onChange={(event) => setForm((previous) => ({ ...previous, anti: event.target.value }))}
            data-writing-style-anti=""
          />
        </label>
      </div>
      <p className="text-[11px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
        保存会回到候选；点「确认生效」后才注入提示词。没有生效卡时用默认底稿。
      </p>
      {error ? <p className="text-[11.5px] leading-relaxed text-error">{error}</p> : null}
      {notice ? (
        <p className="text-[11.5px] leading-relaxed text-[color:var(--od-neu-accent-ink)]">{notice}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="wr-primary-button" onClick={save} disabled={busy} data-writing-style-save="">
          {busy ? "处理中…" : "保存候选"}
        </button>
        {card?.status === "candidate" ? (
          <button type="button" className="wr-ghost-button" onClick={confirmCard} disabled={busy} data-writing-style-confirm="">
            确认生效
          </button>
        ) : null}
        {card?.status === "active" ? (
          <button type="button" className="wr-ghost-button" onClick={disableCard} disabled={busy} data-writing-style-disable="">
            停用
          </button>
        ) : null}
        {card ? (
          <button type="button" className="wr-ghost-button ml-auto" onClick={deleteCard} disabled={busy} data-writing-style-delete="">
            删除
          </button>
        ) : null}
      </div>
    </div>
  );
}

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

export type SourceKind = "thread" | "worklog" | "task" | "knowledge" | "material" | "file";

export const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  thread: "对话",
  worklog: "工作记录",
  task: "任务",
  knowledge: "知识库",
  material: "素材篮",
  file: "文件",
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
 * 带入内容来源面板（OD-WT-816）：统一列出对话、工作记录、任务、知识库、素材篮。
 * 选中一条后走既有 useThreadForWriting / 需求解析链路，不在面板里另建一套写作流。
 * 外部文件只给诚实提示，不从写作页新开文件读取通道。
 */
export function WritingSourcePanel({
  threads,
  onUseText,
  onUseThread,
}: {
  threads: SceneThread[];
  onUseText: (text: string) => void;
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
    if (kind === "thread" || kind === "file") return;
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
        选一条来源，带入后由宿主按既有需求解析流程识别用途、受众与主题。
      </p>
      <div className="wd-library-tabs" role="tablist" aria-label="来源类型">
        {(
          ["thread", "worklog", "task", "knowledge", "material", "file"] as const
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
      {kind === "file" ? (
        <p className="wd-source-empty">
          写作页只引用成果目录里的文本。外部文件请先到工作记录页导入，再从「工作记录」来源带入。
        </p>
      ) : (
        <>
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
                    else onUseText(option.text);
                  }}
                  data-writing-source-use=""
                >
                  带入
                </button>
              </article>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export function LibraryDrawer({
  tab,
  onTab,
  onClose,
  task,
  onOpenTask,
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
  initialRequirement,
  onUseForWriting,
  onOpenOutline,
  onOpenSection,
}: {
  tab: LibraryTab;
  onTab: (tab: LibraryTab) => void;
  onClose: () => void;
  task: WritingTask | null;
  onOpenTask: (writingId: string) => void;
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
  initialRequirement?: string;
  onUseForWriting?: (thread: SceneThread) => void;
  onOpenOutline: () => void;
  onOpenSection: () => void;
}) {
  const tabs: Array<{ key: LibraryTab; label: string }> = [
    { key: "tasks", label: "稿件" },
    { key: "artifacts", label: "成果" },
    { key: "threads", label: "对话" },
  ];
  // 从写作对话带入时只显示新建需求这一段，避免在"所有稿件"列表里找入口。
  const composing = Boolean(initialRequirement) && tab === "tasks";
  return (
    <div className="wd-drawer-backdrop" onClick={onClose} data-writing-library="">
      <div className="wd-drawer wd-drawer-left" onClick={(event) => event.stopPropagation()}>
        <div className="wd-drawer-head">
          <div className="wd-drawer-title">{composing ? "带入写作" : "所有稿件"}</div>
          <button type="button" className="wd-drawer-close wr-icon-button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        {composing ? null : (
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
        )}
        <div className="wd-drawer-body">
          {composing ? (
            <WritingWorkbench
              onOpenTask={onOpenTask}
              initialRequirement={initialRequirement}
              composeOnly
            />
          ) : tab === "tasks" ? (
            <>
              {task ? (
                <div className="mb-3 flex items-center gap-2 rounded-[3px] bg-[color:var(--od-neu-sunken)] px-3 py-2 shadow-[var(--od-neu-inset-1)]">
                  <span className="shrink-0 text-[9.5px] text-[color:var(--od-neu-ink-3)]">继续上次</span>
                  <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[color:var(--od-neu-ink)]">
                    {task.title}
                  </span>
                  <button type="button" className="wr-text-button shrink-0" onClick={() => onOpenTask(task.writing_id)}>
                    打开
                  </button>
                </div>
              ) : null}
              <WritingWorkbench
                onOpenTask={onOpenTask}
                initialRequirement={initialRequirement}
              />
            </>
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
                  <button type="button" className="wr-ghost-button" onClick={onOpenOutline} disabled={!task}>
                    大纲
                  </button>
                  <button type="button" className="wr-ghost-button" onClick={onOpenSection} disabled={!task}>
                    本章
                  </button>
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

