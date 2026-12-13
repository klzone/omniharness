import { useEffect, useMemo, useRef, useState } from "react";

import { host, shell } from "../api";
import { TERMINAL_STATES } from "../types";
import { useWritingSubmitSettings, type WritingSubmitSettings } from "./writingModelContext";
import { WritingFactCheckPanel } from "./WritingFactCheckPanel";
import { WritingOutlineEditor } from "./WritingOutlineEditor";
import { WritingSectionEditor } from "./WritingSectionEditor";
import { WritingVersionPanel } from "./WritingVersionPanel";
import { WritingArchivePanel } from "./WritingArchivePanel";
import type {
  WritingDocumentType,
  WritingRequirementDraft,
  WritingTask,
  WritingTaskStatus,
  WritingThinkPrompt,
  WritingThinkResult,
} from "../types";

type Notice = { kind: "ok" | "err"; text: string };

const STATUS_ORDER: WritingTaskStatus[] = [
  "需求待整理",
  "素材收集中",
  "大纲待确认",
  "写作中",
  "待核验",
  "待审核",
  "已定稿",
  "已归档",
  "已取消",
];

const DOCUMENT_TYPES: WritingDocumentType[] = [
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

const STATUS_SKIN: Record<WritingTaskStatus, string> = {
  需求待整理: "text-amber-700 bg-amber-500/15 ring-1 ring-amber-500/25",
  素材收集中: "text-primary bg-primary/10",
  大纲待确认: "text-amber-700 bg-amber-500/10",
  写作中: "text-primary bg-primary/10",
  待核验: "text-orange-700 bg-orange-500/10",
  待审核: "text-amber-700 bg-amber-500/15 ring-1 ring-amber-500/25",
  已定稿: "text-tertiary bg-tertiary/10",
  已归档: "text-outline bg-surface-container",
  已取消: "text-outline bg-surface-container",
};

const FIELD_BASE =
  "neu-inset-field w-full px-3 py-2 text-[13px] leading-relaxed text-on-surface outline-none placeholder:text-outline/70";
const FIELD = FIELD_BASE + " rounded-lg";
const FIELD_AREA = FIELD_BASE + " rounded-[2px]";
const BTN_PRIMARY =
  "rounded-lg bg-primary px-4 py-1.5 text-[12.5px] text-on-primary transition hover:opacity-90 disabled:opacity-40";

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const TYPE_HINTS: Array<[WritingDocumentType, string[]]> = [
  ["月度总结", ["月度总结", "月总结", "本月总结"]],
  ["年度总结", ["年度总结", "年终总结", "年度工作"]],
  ["专项汇报", ["专项汇报", "专题汇报"]],
  ["经验交流", ["经验交流", "交流材料", "经验材料"]],
  ["典型案例", ["典型案例", "案例材料"]],
  ["调研报告", ["调研报告", "调研"]],
  ["工作方案", ["工作方案", "实施方案", "方案"]],
  ["领导讲话", ["领导讲话", "讲话稿", "讲话"]],
  ["工作简报", ["工作简报", "简报"]],
  ["专题分析", ["专题分析", "分析报告"]],
  ["会议发言", ["会议发言", "发言稿", "发言"]],
  ["个人述职", ["个人述职", "述职"]],
];

/** 从原始需求里按关键词认出文稿类型；认不出就让用户自己选。 */
function guessDocumentType(text: string): WritingDocumentType | null {
  for (const [type, hints] of TYPE_HINTS) {
    if (hints.some((hint) => text.includes(hint))) return type;
  }
  return null;
}

/** 对话带入的文本第一行是「对话主题：…」，直接拿来做建议标题。 */
function guessTitle(text: string): string | null {
  const firstLine = text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const stripped = firstLine
    .replace(/^对话主题[：:]\s*/, "")
    .replace(/^【[^】]*】\s*/, "")
    .trim();
  if (!stripped) return null;
  return stripped.length > 60 ? stripped.slice(0, 60) + "…" : stripped;
}

/** 自动整理失败时，从原文挑出可用的要点，保证用户还能继续往下走。 */
function pickRequirementLines(text: string): string[] {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("对话主题"));
  const userLines = lines.filter((line) => line.startsWith("【我】") || line.startsWith("【用户】"));
  const source = userLines.length > 0 ? userLines : lines;
  const items: string[] = [];
  for (const line of source) {
    const body = line.replace(/^【[^】]*】\s*/, "").replace(/\s+/g, " ").trim();
    if (body.length < 4) continue;
    const item = body.length > 200 ? body.slice(0, 200) + "…" : body;
    if (!items.includes(item)) items.push(item);
    if (items.length >= 8) break;
  }
  return items;
}

function localRequirementDraft(text: string): WritingRequirementDraft {
  return {
    document_type: guessDocumentType(text),
    title: guessTitle(text),
    topic: null,
    writing_purpose: null,
    audience: null,
    writing_period: null,
    expected_length: null,
    writing_style: null,
    requirements: pickRequirementLines(text),
    questions: [],
    confidence: null,
  };
}

function shortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

function statusFrom(value: string): WritingTaskStatus {
  return STATUS_ORDER.includes(value as WritingTaskStatus)
    ? (value as WritingTaskStatus)
    : "需求待整理";
}

function StatusChip({ value }: { value: string }) {
  const status = statusFrom(value);
  return (
    <span
      className={"shrink-0 rounded-full px-2 py-[2px] text-[10.5px] font-medium " + STATUS_SKIN[status]}
      data-writing-task-status-label={status}
    >
      {status}
    </span>
  );
}

function TypePill({ value }: { value: string }) {
  return (
    <span className="shrink-0 rounded-full bg-primary/10 px-2 py-[2px] text-[10.5px] text-primary">
      {value}
    </span>
  );
}

function materialCount(task: WritingTask): number {
  return task.selected_material_ids.length + task.selected_knowledge_ids.length;
}

function TaskRow({ task, onOpen }: { task: WritingTask; onOpen: (id: string) => void }) {
  const closed = task.status === "已定稿" || task.status === "已归档";
  return (
    <button
      type="button"
      onClick={() => onOpen(task.writing_id)}
      className={
        "group w-full min-w-0 rounded-[3px] border px-3 py-2 text-left transition " +
        (closed
          ? "border-surface-variant/20 bg-surface-container-low/30 hover:border-primary/20 hover:bg-surface-container-low"
          : "border-surface-variant/25 bg-surface-container-low/40 hover:border-primary/25 hover:bg-surface-container-low")
      }
      data-writing-task={task.writing_id}
      data-writing-task-status={task.status}
    >
      <span className="flex items-start gap-2 min-w-0">
        <span className="min-w-0 flex-1 text-[13.5px] font-medium leading-snug text-on-surface line-clamp-2 break-words">
          {task.title}
        </span>
        <StatusChip value={task.status} />
      </span>
      <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-outline">
        <TypePill value={task.document_type} />
        {task.writing_period ? <span>{task.writing_period}</span> : null}
        <span>素材 {materialCount(task)}</span>
        <span className="ml-auto">{shortTime(task.updated_at)}</span>
      </span>
    </button>
  );
}

/**
 * 写作工作台（OD-WT-610）：写作页「任务」页签。
 *
 * 列表按 601 九态顺序分组，进行中在前、已定稿/已归档置后；类型筛选只在
 * 当前视图上收窄。新建走 604 的解析/创建链路，模型调用沿用首页同一条
 * host.submitTask 通道。任务详情先显示真实元数据，大纲/正文入口调用
 * 606/607 的只读命令，能读则显示简表，读不到如实给出行内外提示。
 */
export function WritingWorkbench({
  onOpenTask,
  initialRequirement,
  composeOnly = false,
}: {
  /** 传了就打开新的写作台；不传则沿用内置任务详情（旧页面兼容）。 */
  onOpenTask?: (writingId: string) => void;
  /** 从写作对话带入的原始需求；只在创建新任务前预填。 */
  initialRequirement?: string;
  /** 只显示新建需求这一段，不显示任务列表与类型筛选。 */
  composeOnly?: boolean;
} = {}) {
  const submitSettings = useWritingSubmitSettings();
  const [items, setItems] = useState<WritingTask[]>([]);
  const [broken, setBroken] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [typeFilter, setTypeFilter] = useState<WritingDocumentType | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [input, setInput] = useState(initialRequirement ?? "");
  const [parsing, setParsing] = useState(false);
  const [parseHint, setParseHint] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [draft, setDraft] = useState<WritingRequirementDraft | null>(null);
  const [answers, setAnswers] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  /** 自动整理失败时的说明；有它时草稿来自本地兜底而不是模型。 */
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  /** 原始需求原文，供用户核对带入内容。 */
  const [sourceText, setSourceText] = useState<string>("");
  const autoParsedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!initialRequirement) {
      // 抽屉关闭后清掉标记，同一段对话再次带入时会重新自动整理。
      autoParsedRef.current = null;
      return;
    }
    setInput(initialRequirement);
    if (autoParsedRef.current === initialRequirement) return;
    autoParsedRef.current = initialRequirement;
    void parseRequirement(initialRequirement);
  }, [initialRequirement]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    shell
      .writingList({})
      .then((listing) => {
        if (!alive) return;
        setItems(listing.items);
        setBroken(listing.broken);
        setLoadError(null);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(errText(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [reloadTick]);

  const visible = useMemo(
    () => (typeFilter ? items.filter((task) => task.document_type === typeFilter) : items),
    [items, typeFilter],
  );

  const groups = useMemo(() => {
    return STATUS_ORDER.map((status) => ({
      status,
      items: visible
        .filter((task) => task.status === status)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    })).filter((group) => group.items.length > 0);
  }, [visible]);

  const selectedTask = selected ? items.find((task) => task.writing_id === selected) ?? null : null;

  function resetCreate() {
    setDraft(null);
    setAnswers([]);
    setParseError(null);
    setParseHint(null);
    setFallbackNote(null);
    setSourceText("");
  }

  function patchDraft<K extends keyof WritingRequirementDraft>(
    key: K,
    value: WritingRequirementDraft[K],
  ) {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  async function parseRequirement(source?: string) {
    const text = (source ?? input).trim();
    if (!text || parsing) return;
    setParsing(true);
    setParseError(null);
    setParseHint("正在整理对话内容…");
    setDraft(null);
    setAnswers([]);
    setFallbackNote(null);
    setSourceText(text);
    setNotice(null);
    try {
      const prep = await shell.writingRequirementPrepare(text);
      const workspace = await shell.prepareWorkspaceDir();
      if (!workspace.ok || !workspace.workspace_dir) {
        throw new Error(workspace.error || "宿主未返回可用工作目录。");
      }
      const receipt = await host.submitTask({
        promptText: prep.prompt,
        intent: "material_writing",
        workspaceDir: workspace.workspace_dir,
        userInputText: prep.user_input_text,
        engineSessionId: submitSettings.engineSessionId,
        provider: submitSettings.provider,
        model: submitSettings.model,
        reasoningEffort: submitSettings.reasoningEffort,
        effortEvidence: submitSettings.effortEvidence,
      });
      if (receipt.engine_session_id) submitSettings.onEngineSession?.(receipt.engine_session_id);
      submitSettings.onSubmitStarted?.();
      const taskId = receipt.omni_task_id;
      let status = await host.taskStatus(taskId);
      for (let i = 0; i < 900 && !TERMINAL_STATES.includes(status.status); i += 1) {
        await sleep(1000);
        status = await host.taskStatus(taskId);
        if (i % 10 === 0) setParseHint("模型正在解析需求…已等待 " + (i + 1) + " 秒");
      }
      if (status.status !== "succeeded") {
        throw new Error(
          "解析未完成：" + status.status + (status.note ? " · " + status.note : ""),
        );
      }
      const result = await host.taskResult(taskId);
      if (!result.content.trim()) {
        throw new Error("模型没有返回解析结果。");
      }
      const applied = await shell.writingRequirementApply(result.content);
      setDraft(applied.draft);
      setAnswers(applied.draft.questions.map(() => ""));
    } catch (e) {
      setParseError(errText(e));
      // 模型输出不合格时不停在错误页：用原文兜底出一份可编辑草稿。
      const fallback = localRequirementDraft(text);
      setFallbackNote("自动整理没有完成，已按原文填好基础信息。请核对类型、标题和要点后创建。");
      setDraft(fallback);
      setAnswers(fallback.questions.map(() => ""));
    } finally {
      setParsing(false);
      setParseHint(null);
    }
  }

  async function createTask() {
    if (!draft || creating) return;
    const title = draft.title?.trim() ?? "";
    const documentType = draft.document_type;
    if (!title || !documentType) {
      setParseError("文稿类型和标题确定后才能创建任务。");
      return;
    }
    setCreating(true);
    setParseError(null);
    try {
      const extraRequirements = draft.questions
        .map((question, index) => {
          const answer = (answers[index] ?? "").trim();
          return answer ? question + " → " + answer : "";
        })
        .filter(Boolean);
      const created = await shell.writingCreateFromRequirement({
        ...draft,
        title,
        document_type: documentType,
        requirements: [...draft.requirements, ...extraRequirements],
      });
      // 草稿核对就是需求确认，创建后直接进入素材收集，不再多一道「确认需求」。
      let startedCollecting = false;
      try {
        await shell.writingStatusTransition({
          writing_id: created.task.writing_id,
          to: "素材收集中",
          reason: "创建任务时已核对需求",
        });
        startedCollecting = true;
      } catch {
        // 状态推进失败不影响任务本身，写作台里仍可手动确认需求。
      }
      setDraft(null);
      setAnswers([]);
      setInput("");
      setFallbackNote(null);
      setSourceText("");
      if (onOpenTask) onOpenTask(created.task.writing_id);
      else setSelected(null);
      setTypeFilter(null);
      setReloadTick((n) => n + 1);
      setNotice({
        kind: "ok",
        text:
          "已创建「" +
          created.task.title +
          "」。" +
          (startedCollecting ? "已进入素材收集。" : "请在大纲区确认需求后继续。") +
          (created.masked
            ? "敏感信息已脱敏（身份证 " + created.masked_id_card + " / 电话 " + created.masked_phone + "）。"
            : ""),
      });
    } catch (e) {
      setNotice({ kind: "err", text: "创建失败：" + errText(e) });
    } finally {
      setCreating(false);
    }
  }

  function openTask(writingId: string) {
    if (onOpenTask) onOpenTask(writingId);
    else setSelected(writingId);
  }

  if (selectedTask) {
    return (
      <TaskDetail
        task={selectedTask}
        onBack={() => setSelected(null)}
        onChanged={() => setReloadTick((value) => value + 1)}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-col pt-3" data-writing-workbench="">
      {notice ? (
        <div
          role="status"
          className={
            "mb-2 rounded-[3px] px-3 py-2 text-[12px] leading-relaxed " +
            (notice.kind === "err"
              ? "bg-error-container/70 text-on-error-container"
              : "bg-surface-container text-on-surface-variant")
          }
          data-writing-notice={notice.kind}
        >
          {notice.text}
        </div>
      ) : null}

      <section className="rounded-[3px] border border-primary/20 bg-primary/5 p-2.5" data-writing-create="">
        {draft ? (
          <div className="flex flex-col gap-2" data-writing-draft="">
            <div className="flex items-center gap-1.5">
              <span className="text-[12px] text-outline">核对需求</span>
              <button type="button" onClick={resetCreate} className="ml-auto text-[12px] text-primary hover:underline">
                重新描述
              </button>
            </div>

            {fallbackNote ? (
              <div
                className="rounded-[3px] border border-amber-500/25 bg-amber-500/5 p-2"
                data-writing-fallback-note=""
              >
                <p className="text-[12px] leading-relaxed text-amber-700">{fallbackNote}</p>
                {parseError ? (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-[10.5px] text-outline">解析失败：查看详情</summary>
                    <p className="mt-1 break-words text-[10.5px] leading-relaxed text-outline" data-writing-parse-error="">
                      {parseError}
                    </p>
                  </details>
                ) : null}
                <button
                  type="button"
                  onClick={() => void parseRequirement(sourceText)}
                  disabled={parsing}
                  className="mt-1 text-[11.5px] text-primary hover:underline"
                >
                  {parsing ? "正在重试…" : "重试整理"}
                </button>
              </div>
            ) : parseError ? (
              <p className="text-[12px] leading-relaxed text-error" data-writing-parse-error="">
                解析失败：{parseError}
              </p>
            ) : null}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              <select
                value={draft.document_type ?? ""}
                onChange={(event) =>
                  patchDraft(
                    "document_type",
                    (event.target.value || null) as WritingDocumentType | null,
                  )
                }
                className={FIELD}
                aria-label="文稿类型"
                data-writing-draft-type=""
              >
                <option value="">文稿类型</option>
                {DOCUMENT_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
              <input
                value={draft.title ?? ""}
                onChange={(event) => patchDraft("title", event.target.value || null)}
                className={FIELD}
                placeholder="标题"
                aria-label="写作标题"
                data-writing-draft-title=""
              />
              <input
                value={draft.writing_period ?? ""}
                onChange={(event) => patchDraft("writing_period", event.target.value || null)}
                className={FIELD}
                placeholder="周期，如 2026-11"
                aria-label="写作周期"
              />
              <input
                value={draft.expected_length ?? ""}
                onChange={(event) => patchDraft("expected_length", event.target.value || null)}
                className={FIELD}
                placeholder="预计篇幅"
                aria-label="预计篇幅"
              />
            </div>

            <details className="rounded-[3px] border border-surface-variant/25 bg-surface-container-low/40 px-2 py-1.5">
              <summary className="cursor-pointer text-[11.5px] text-outline">补充条件：主题、目的、受众、风格</summary>
              <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                <input
                  value={draft.topic ?? ""}
                  onChange={(event) => patchDraft("topic", event.target.value || null)}
                  className={FIELD}
                  placeholder="主题"
                  aria-label="写作主题"
                />
                <input
                  value={draft.writing_purpose ?? ""}
                  onChange={(event) => patchDraft("writing_purpose", event.target.value || null)}
                  className={FIELD}
                  placeholder="写作目的"
                  aria-label="写作目的"
                />
                <input
                  value={draft.audience ?? ""}
                  onChange={(event) => patchDraft("audience", event.target.value || null)}
                  className={FIELD}
                  placeholder="受众"
                  aria-label="目标受众"
                />
                <input
                  value={draft.writing_style ?? ""}
                  onChange={(event) => patchDraft("writing_style", event.target.value || null)}
                  className={FIELD}
                  placeholder="写作风格"
                  aria-label="写作风格"
                />
              </div>
            </details>

            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] text-outline">写作要点，一行一条</span>
              <textarea
                value={draft.requirements.join("\n")}
                onChange={(event) =>
                  patchDraft(
                    "requirements",
                    event.target.value
                      .split("\n")
                      .map((line) => line.trim())
                      .filter(Boolean),
                  )
                }
                rows={3}
                className={FIELD_AREA}
                placeholder="例如：只写已确认事实；篇幅控制在 1200 字"
                aria-label="写作要求"
              />
            </label>

            {draft.questions.length > 0 ? (
              <div className="rounded-[3px] border border-amber-500/25 bg-amber-500/5 p-2" data-writing-questions="">
                <p className="text-[11.5px] text-amber-700">待补充</p>
                <div className="mt-1 flex flex-col gap-1">
                  {draft.questions.map((question, index) => (
                    <div key={String(index) + "-" + question} className="flex flex-col gap-0.5">
                      <span className="text-[12px] leading-relaxed text-on-surface-variant break-words">{question}</span>
                      <input
                        value={answers[index] ?? ""}
                        onChange={(event) =>
                          setAnswers((prev) => {
                            const next = [...prev];
                            next[index] = event.target.value;
                            return next;
                          })
                        }
                        className={FIELD}
                        placeholder="补充这一项"
                        aria-label={"补充：" + question}
                        data-writing-question-answer={index}
                      />
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-[11.5px] text-outline" data-writing-questions-empty="">
                没有待补充问题。
              </p>
            )}

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void createTask()}
                disabled={creating || !draft.title?.trim() || !draft.document_type}
                className={BTN_PRIMARY}
                data-writing-create-submit=""
              >
                {creating ? "正在创建…" : "创建并开始收集素材"}
              </button>
              <span className="text-[11px] leading-relaxed text-outline">
                创建后直接进入素材收集
              </span>
            </div>

            {sourceText ? (
              <details className="rounded-[3px] border border-surface-variant/25 bg-surface-container-low/40 px-2 py-1.5">
                <summary className="cursor-pointer text-[11px] text-outline">
                  查看原始需求（{sourceText.length} 字）
                </summary>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
                  {sourceText}
                </pre>
              </details>
            ) : null}
          </div>
        ) : (
          <>
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              rows={2}
              className={FIELD_AREA + " resize-y"}
              placeholder="描述要写什么，例如：十一月份试点推进月度总结，向上级汇报，1200 字左右"
              aria-label="写作需求"
              data-writing-requirement-input=""
            />
            <div className="mt-1.5 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void parseRequirement()}
                disabled={parsing || !input.trim()}
                className={BTN_PRIMARY}
                data-writing-parse=""
              >
                {parsing ? "正在解析…" : "解析需求"}
              </button>
              {parseHint ? (
                <span className="text-[11.5px] text-outline" data-writing-parse-hint="">
                  {parseHint}
                </span>
              ) : null}
            </div>
            {parseError ? (
              <div className="mt-1.5 flex flex-col gap-1" data-writing-parse-error="">
                <p className="text-[12px] leading-relaxed text-error">解析失败：{parseError}</p>
                <button
                  type="button"
                  onClick={() => void parseRequirement()}
                  disabled={parsing || !input.trim()}
                  className="self-start text-[11.5px] text-primary hover:underline"
                >
                  重试
                </button>
              </div>
            ) : null}
          </>
        )}
      </section>

      {composeOnly ? null : (
        <>
        <div className="mt-2.5 flex flex-wrap items-center gap-1" data-writing-type-filters="">
          <button
            type="button"
            onClick={() => setTypeFilter(null)}
            aria-pressed={typeFilter === null}
            className={
              "rounded-lg px-3 py-1.5 text-[11.5px] transition " +
              (typeFilter === null
                ? "bg-on-surface text-inverse-on-surface"
                : "text-on-surface-variant hover:bg-surface-container")
            }
          >
            全部 {items.length}
          </button>
          {DOCUMENT_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => setTypeFilter(typeFilter === type ? null : type)}
              aria-pressed={typeFilter === type}
              className={
                "rounded-lg px-3 py-1.5 text-[11.5px] transition " +
                (typeFilter === type
                  ? "bg-on-surface text-inverse-on-surface"
                  : "text-on-surface-variant hover:bg-surface-container")
              }
              data-writing-type-filter={type}
            >
              {type}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setReloadTick((n) => n + 1)}
            className="ml-auto rounded-lg px-3 py-1.5 text-[11.5px] text-outline transition hover:bg-surface-container"
            data-writing-refresh=""
          >
            刷新
          </button>
        </div>

        <div className="mt-2.5 min-h-0 flex-1 overflow-y-auto pr-0.5 max-h-[52vh]" data-writing-task-list="">
          {loading ? (
            <p className="text-[12.5px] text-outline">正在读取写作任务…</p>
          ) : loadError ? (
            <div className="flex flex-col gap-1.5" data-writing-list-error="">
              <p className="text-[12.5px] leading-relaxed text-error">读取写作任务失败：{loadError}</p>
              <button
                type="button"
                onClick={() => setReloadTick((n) => n + 1)}
                className="self-start text-[10.5px] text-primary hover:underline"
              >
                重试
              </button>
            </div>
          ) : visible.length === 0 ? (
            <p className="text-[12.5px] leading-relaxed text-outline" data-writing-empty="">
              {typeFilter
                ? "这个类型下还没有任务。"
                : items.length === 0
                  ? "还没有写作任务。在上面描述要写什么，解析后创建。"
                  : "暂无任务"}
            </p>
          ) : (
            <div className="flex flex-col gap-2.5">
              {groups.map((group) => (
                <section key={group.status} data-writing-status-group={group.status}>
                  <div className="flex items-baseline gap-2 px-1 pb-1">
                    <h3 className="text-[12px] font-medium text-on-surface-variant">{group.status}</h3>
                    <span className="mono text-[10.5px] text-outline">{group.items.length}</span>
                  </div>
                  <ul className="flex flex-col gap-1.5">
                    {group.items.map((task) => (
                      <li key={task.writing_id}>
                        <TaskRow task={task} onOpen={openTask} />
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {broken > 0 ? (
            <p className="mt-2 text-[10px] text-amber-700" data-writing-list-broken="">
            另有 {broken} 个任务文件读不出来，未计入列表。
            </p>
          ) : null}
        </div>
        </>
      )}
    </div>
  );
}

async function runThinkPrompt(
  prompt: string,
  onTick: (seconds: number) => void,
  settings: WritingSubmitSettings,
): Promise<string> {
  const workspace = await shell.prepareWorkspaceDir();
  if (!workspace.ok || !workspace.workspace_dir) {
    throw new Error(workspace.error || "宿主未返回可用工作目录。");
  }
  const receipt = await host.submitTask({
    promptText: prompt,
    intent: "material_writing",
    workspaceDir: workspace.workspace_dir,
    engineSessionId: settings.engineSessionId,
    provider: settings.provider,
    model: settings.model,
    reasoningEffort: settings.reasoningEffort,
    effortEvidence: settings.effortEvidence,
  });
  if (receipt.engine_session_id) settings.onEngineSession?.(receipt.engine_session_id);
  settings.onSubmitStarted?.();
  let status = await host.taskStatus(receipt.omni_task_id);
  for (let i = 0; i < 900 && !TERMINAL_STATES.includes(status.status); i += 1) {
    await sleep(1000);
    status = await host.taskStatus(receipt.omni_task_id);
    if (i % 10 === 0) onTick(i + 1);
  }
  if (status.status !== "succeeded") {
    throw new Error(
      "写前思考未完成：" + status.status + (status.note ? " · " + status.note : ""),
    );
  }
  const output = await host.taskResult(receipt.omni_task_id);
  if (!output.content.trim()) throw new Error("模型没有返回写前思考结果。");
  return output.content;
}

export interface WritingThinkPanelProps {
  writingId: string;
  /** 采纳后返回更新后的任务；父页面据此刷新简报。 */
  onAdopted?: (task: WritingTask) => void;
  /** 大纲方案展示后的跳转入口；不传则只展示参考结构。 */
  onOpenOutline?: () => void;
  className?: string;
}

const THINK_BASIS_SKIN: Record<string, string> = {
  事实: "bg-primary/10 text-primary",
  分析: "bg-amber-500/10 text-amber-700",
  判断: "bg-surface-container text-on-surface-variant",
};

/**
 * 写前思考（OD-WT-712）：核心问题、观点候选、材料缺口与大纲方案。
 * 结果只在界面展示，勾选后经 writing_think_adopt 追加到需求要点；
 * 不自动改大纲、不自动落正文。
 */
export function WritingThinkPanel({
  writingId,
  onAdopted,
  onOpenOutline,
  className,
}: WritingThinkPanelProps) {
  const submitSettings = useWritingSubmitSettings();
  const [instruction, setInstruction] = useState("");
  const [phase, setPhase] = useState<"idle" | "prepare" | "model" | "validate">("idle");
  const [result, setResult] = useState<WritingThinkResult | null>(null);
  const [meta, setMeta] = useState<WritingThinkPrompt | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [adopting, setAdopting] = useState(false);
  const [viewpointChoice, setViewpointChoice] = useState<number[]>([]);
  const [pointChoice, setPointChoice] = useState<number[]>([]);
  const busy = phase !== "idle";

  useEffect(() => {
    setResult(null);
    setMeta(null);
    setNotice(null);
    setViewpointChoice([]);
    setPointChoice([]);
  }, [writingId]);

  function toggle(selected: number[], index: number): number[] {
    return selected.includes(index)
      ? selected.filter((value) => value !== index)
      : [...selected, index];
  }

  async function start() {
    if (busy) return;
    setNotice(null);
    setResult(null);
    setPhase("prepare");
    try {
      const prompt = await shell.writingThink({
        writing_id: writingId,
        instruction: instruction.trim() || null,
      });
      setMeta(prompt);
      setPhase("model");
      setNotice({
        kind: "ok",
        text:
          "模型思考中… 素材 " + prompt.material_count + " 条 · 知识 " + prompt.knowledge_count + " 条",
      });
      const text = await runThinkPrompt(
        prompt.prompt,
        (seconds) => setNotice({ kind: "ok", text: "模型思考中… " + seconds + " 秒" }),
        submitSettings,
      );
      setPhase("validate");
      const parsed = await shell.writingThinkApply(text);
      setResult(parsed);
      setViewpointChoice([]);
      setPointChoice([]);
      const masked = prompt.masked ? "（输入已做过隐私掩码）" : "";
      setNotice({
        kind: "ok",
        text: "思考完成" + masked + "。勾选要保留的观点或要点，再采纳到需求。",
      });
    } catch (e) {
      setNotice({ kind: "err", text: errText(e) });
    } finally {
      setPhase("idle");
    }
  }

  async function adopt() {
    if (!result || adopting) return;
    const viewpoints = viewpointChoice
      .map((index) => result.viewpoints[index]?.text.trim() ?? "")
      .filter(Boolean);
    const keyPoints = pointChoice
      .map((index) => result.core_questions[index]?.trim() ?? "")
      .filter(Boolean);
    if (viewpoints.length + keyPoints.length === 0) {
      setNotice({ kind: "err", text: "请先勾选至少一条观点或要点。" });
      return;
    }
    setAdopting(true);
    try {
      const task = await shell.writingThinkAdopt({
        writing_id: writingId,
        viewpoints,
        key_points: keyPoints,
      });
      setViewpointChoice([]);
      setPointChoice([]);
      setNotice({
        kind: "ok",
        text: "已采纳 " + (viewpoints.length + keyPoints.length) + " 条，只更新了需求要点。",
      });
      onAdopted?.(task);
    } catch (e) {
      setNotice({ kind: "err", text: errText(e) });
    } finally {
      setAdopting(false);
    }
  }

  const choiceCount = viewpointChoice.length + pointChoice.length;

  return (
    <div className={"flex min-h-0 flex-col gap-3 " + (className ?? "")} data-writing-think="">
      <section className="rounded-[12px] border border-[color:var(--od-neu-line)] bg-[color:var(--od-neu-surface-high)] p-3 shadow-[var(--od-neu-raise-2)]">
        <div className="flex items-baseline gap-2">
          <h3 className="text-[13px] font-semibold text-on-surface">写前思考</h3>
          {meta ? (
            <span className="text-[10.5px] text-outline" data-writing-think-meta="">
              素材 {meta.material_count} · 知识 {meta.knowledge_count}
            </span>
          ) : null}
          <button
            type="button"
            className={BTN_PRIMARY + " ml-auto"}
            disabled={busy}
            onClick={() => void start()}
            data-writing-think-start=""
          >
            {busy ? (phase === "model" ? "思考中…" : "准备中…") : result ? "重新思考" : "开始思考"}
          </button>
        </div>
        <textarea
          className={FIELD_AREA + " mt-2 resize-none"}
          rows={2}
          value={instruction}
          disabled={busy}
          placeholder="可选：写一句你想重点关注的角度，例如最担心材料不足的部分"
          onChange={(event) => setInstruction(event.target.value)}
          data-writing-think-instruction=""
        />
        <p className="mt-1.5 text-[10.5px] leading-relaxed text-outline">
          会给出核心问题、观点候选、材料缺口与 2–3 个大纲方案。AI 只给建议，采纳只写入需求要点。
        </p>
      </section>

      {notice ? (
        <p
          className={
            "rounded-[3px] px-2.5 py-1.5 text-[11px] leading-relaxed " +
            (notice.kind === "err"
              ? "bg-red-500/10 text-red-700"
              : "bg-primary/10 text-primary")
          }
          role="status"
          data-writing-think-notice={notice.kind}
        >
          {notice.text}
        </p>
      ) : null}

      {result ? (
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-0.5">
          <section data-writing-think-section="questions">
            <div className="flex items-baseline gap-2 px-0.5">
              <h4 className="text-[12px] font-semibold text-on-surface">核心问题</h4>
              <span className="text-[10.5px] text-outline">勾选即作为要点采纳</span>
            </div>
            <ul className="mt-1.5 space-y-1.5">
              {result.core_questions.map((question, index) => {
                const checked = pointChoice.includes(index);
                return (
                  <li key={index}>
                    <button
                      type="button"
                      aria-pressed={checked}
                      onClick={() => setPointChoice(toggle(pointChoice, index))}
                      className={
                        "flex w-full items-start gap-2 rounded-[3px] border px-2.5 py-2 text-left text-[11.5px] leading-relaxed transition " +
                        (checked
                          ? "border-[color:var(--od-neu-accent)] bg-primary/10 text-on-surface"
                          : "border-[color:var(--od-neu-line)] bg-[color:var(--od-neu-surface)] text-on-surface-variant")
                      }
                      data-writing-think-question={index}
                    >
                      <span className="mt-0.5 text-[10px] text-outline">{checked ? "已选" : "选"}</span>
                      <span className="min-w-0 flex-1">{question}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <section data-writing-think-section="viewpoints">
            <div className="flex items-baseline gap-2 px-0.5">
              <h4 className="text-[12px] font-semibold text-on-surface">观点候选</h4>
              <span className="text-[10.5px] text-outline">事实 / 分析 / 判断</span>
            </div>
            <ul className="mt-1.5 space-y-2">
              {result.viewpoints.map((viewpoint, index) => {
                const checked = viewpointChoice.includes(index);
                return (
                  <li key={index}>
                    <button
                      type="button"
                      aria-pressed={checked}
                      onClick={() => setViewpointChoice(toggle(viewpointChoice, index))}
                      className={
                        "w-full rounded-[3px] border px-2.5 py-2 text-left transition " +
                        (checked
                          ? "border-[color:var(--od-neu-accent)] bg-primary/10"
                          : "border-[color:var(--od-neu-line)] bg-[color:var(--od-neu-surface)]")
                      }
                      data-writing-think-viewpoint={index}
                    >
                      <span className="flex items-center gap-1.5">
                        <span
                          className={
                            "rounded-full px-1.5 py-0.5 text-[10px] " +
                            (THINK_BASIS_SKIN[viewpoint.basis] ?? THINK_BASIS_SKIN["判断"])
                          }
                          data-writing-think-basis={viewpoint.basis}
                        >
                          {viewpoint.basis}
                        </span>
                        {viewpoint.support_material_ids.length > 0 ? (
                          <span className="truncate text-[10px] text-outline">
                            支撑 {viewpoint.support_material_ids.join("、")}
                          </span>
                        ) : null}
                        <span className="ml-auto text-[10px] text-outline">
                          {checked ? "已选" : "选"}
                        </span>
                      </span>
                      <span className="mt-1 block text-[11.5px] leading-relaxed text-on-surface">
                        {viewpoint.text}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <section data-writing-think-section="gaps">
            <div className="flex items-baseline gap-2 px-0.5">
              <h4 className="text-[12px] font-semibold text-on-surface">材料缺口</h4>
              <span className="text-[10.5px] text-outline">{result.material_gaps.length} 条</span>
            </div>
            {result.material_gaps.length === 0 ? (
              <p className="mt-1.5 text-[11px] text-outline">没有列出缺口。</p>
            ) : (
              <ul className="mt-1.5 space-y-1.5">
                {result.material_gaps.map((gap, index) => (
                  <li
                    key={index}
                    className="rounded-[3px] border border-amber-500/20 bg-amber-500/10 px-2.5 py-2"
                    data-writing-think-gap={index}
                  >
                    <div className="text-[11.5px] leading-relaxed text-on-surface">{gap.gap}</div>
                    <div className="mt-1 text-[10.5px] leading-relaxed text-outline">
                      建议：{gap.suggestion}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section data-writing-think-section="options">
            <div className="flex items-baseline gap-2 px-0.5">
              <h4 className="text-[12px] font-semibold text-on-surface">大纲方案</h4>
              <span className="text-[10.5px] text-outline">只作结构参考</span>
            </div>
            <div className="mt-1.5 space-y-2">
              {result.outline_options.map((option, index) => (
                <div
                  key={index}
                  className="rounded-[3px] border border-[color:var(--od-neu-line)] bg-[color:var(--od-neu-surface)] p-2.5"
                  data-writing-think-option={index}
                >
                  <div className="flex items-baseline gap-2">
                    <span className="text-[10.5px] text-outline">方案 {index + 1}</span>
                    <span className="min-w-0 flex-1 text-[12px] font-semibold text-on-surface">
                      {option.title}
                    </span>
                    {onOpenOutline ? (
                      <button
                        type="button"
                        className="shrink-0 text-[10.5px] text-[color:var(--od-neu-accent-ink)]"
                        onClick={onOpenOutline}
                        data-writing-think-outline=""
                      >
                        去写大纲
                      </button>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[10.5px] leading-relaxed text-on-surface-variant">
                    {option.approach}
                  </p>
                  <ol className="mt-1.5 space-y-1">
                    {option.sections.map((section, sectionIndex) => (
                      <li key={sectionIndex} className="text-[10.5px] leading-relaxed">
                        <span className="text-on-surface">{sectionIndex + 1}. {section.heading}</span>
                        <span className="text-outline"> — {section.focus}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          </section>
        </div>
      ) : null}

      {result ? (
        <div className="mt-auto flex items-center gap-2 border-t border-[color:var(--od-neu-line)] pt-2.5">
          <span className="text-[11px] text-outline" data-writing-think-choice="">
            已选 {choiceCount} 条
          </span>
          <button
            type="button"
            className={BTN_PRIMARY + " ml-auto"}
            disabled={adopting || choiceCount === 0}
            onClick={() => void adopt()}
            data-writing-think-adopt=""
          >
            {adopting ? "正在采纳…" : "采纳到需求"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

type DetailTab = "think" | "outline" | "section" | "factcheck" | "versions" | "archive";

const DETAIL_TABS: { key: DetailTab; label: string }[] = [
  { key: "outline", label: "大纲" },
  { key: "section", label: "正文" },
  { key: "factcheck", label: "核验" },
  { key: "versions", label: "版本" },
  { key: "archive", label: "归档" },
];

function TaskDetail({
  task,
  onBack,
  onChanged,
}: {
  task: WritingTask;
  onBack: () => void;
  onChanged?: () => void;
}) {
  const [tab, setTab] = useState<DetailTab>("outline");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTab(
      task.status === "需求待整理" ||
        task.status === "素材收集中" ||
        task.status === "大纲待确认"
        ? "think"
        : "outline",
    );
    setError(null);
  }, [task.writing_id, task.status]);

  const canThink =
    task.status === "需求待整理" ||
    task.status === "素材收集中" ||
    task.status === "大纲待确认";
  const tabs = canThink
    ? [{ key: "think" as DetailTab, label: "思考" }, ...DETAIL_TABS]
    : DETAIL_TABS;

  async function finalizeTask() {
    setError(null);
    try {
      await shell.writingStatusTransition({
        writing_id: task.writing_id,
        to: "已定稿",
        reason: "用户定稿",
      });
      onChanged?.();
    } catch (e) {
      setError(errText(e));
      throw e;
    }
  }

  return (
    <div className="flex min-h-0 flex-col pt-3" data-writing-task-detail={task.writing_id}>
      <div className="flex items-center gap-2 pb-2.5">
        <button type="button" onClick={onBack} className="text-[12px] text-primary hover:underline">
          ← 任务列表
        </button>
        <span className="ml-auto text-[11.5px] text-outline">{shortTime(task.updated_at)}</span>
      </div>

      <h3 className="text-[14px] font-semibold leading-snug text-on-surface break-words">{task.title}</h3>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusChip value={task.status} />
        <TypePill value={task.document_type} />
        {task.writing_period ? (
          <span className="text-[11.5px] text-on-surface-variant">{task.writing_period}</span>
        ) : null}
        <span className="text-[11.5px] text-outline">
          素材 {task.selected_material_ids.length} · 知识 {task.selected_knowledge_ids.length}
        </span>
      </div>

      <div
        className="mt-2.5 flex items-center gap-1.5 border-b border-surface-variant/30 pb-1.5"
        role="tablist"
        aria-label="写作任务视图"
        data-writing-detail-tabs=""
      >
        {tabs.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            onClick={() => setTab(item.key)}
            className={
              "rounded-lg px-3 py-1.5 text-[12px] transition " +
              (tab === item.key
                ? "bg-on-surface text-inverse-on-surface"
                : "text-on-surface-variant hover:bg-surface-container")
            }
            data-writing-detail-tab={item.key}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error ? (
        <p className="mt-2 text-[10.5px] leading-relaxed text-error" data-writing-detail-error="">
          {error}
        </p>
      ) : null}

      <div className="mt-2.5 min-h-0">
        {tab === "think" ? (
          <WritingThinkPanel writingId={task.writing_id} onAdopted={() => onChanged?.()} />
        ) : tab === "outline" ? (
          <WritingOutlineEditor writingId={task.writing_id} onOutlineConfirmed={() => onChanged?.()} />
        ) : tab === "section" ? (
          <WritingSectionEditor writingId={task.writing_id} onSectionConfirmed={() => onChanged?.()} />
        ) : tab === "factcheck" ? (
          <WritingFactCheckPanel writingId={task.writing_id} />
        ) : tab === "versions" ? (
          <WritingVersionPanel
            writingId={task.writing_id}
            status={task.status}
            onRestored={() => onChanged?.()}
            onFinalize={finalizeTask}
          />
        ) : (
          <WritingArchivePanel
            writingId={task.writing_id}
            status={task.status}
            onArchived={() => onChanged?.()}
          />
        )}
      </div>

      {task.writing_purpose ? (
        <p className="mt-2.5 whitespace-pre-wrap text-[10.5px] leading-relaxed text-outline break-words" data-writing-purpose="">
          {task.writing_purpose}
        </p>
      ) : null}
    </div>
  );
}

