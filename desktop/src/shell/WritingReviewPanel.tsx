// 十维审阅面板（OD-WT-711）。
//
// 流程：writing_review 返回宿主组装好的提示词 → 界面侧走既有 host.submitTask
// 调模型 → 容错读取 findings JSON → 用户逐条勾选「应用修订」→ 607 修订通道
// 生成整章稿预览 → 用户确认后才调 writing_review_apply_finding 落盘。
// 本组件不直连 Tauri，不自动应用，不保存审阅历史。

import { useState } from "react";

import { host, shell } from "../api";
import { useWritingSubmitSettings, type WritingSubmitSettings } from "./writingModelContext";
import {
  TERMINAL_STATES,
  type WritingReviewApplied,
  type WritingReviewDimension,
  type WritingReviewFinding,
  type WritingReviewPrompt,
  type WritingReviseKind,
  type WritingSectionCitation,
  type WritingSectionDraft,
  type WritingSectionSegment,
} from "../types";

const REVIEW_DIMENSIONS: WritingReviewDimension[] = [
  "事实准确性",
  "数据准确性",
  "政策制度表述",
  "逻辑结构",
  "章节衔接",
  "内容重复",
  "语言表达",
  "文字规范",
  "篇幅",
  "与写作要求一致性",
];

const SEGMENT_KINDS = new Set(["事实", "分析", "判断", "建议"]);
const DIMENSION_SET = new Set<string>(REVIEW_DIMENSIONS);

const FIELD_BASE =
  "neu-inset-field w-full px-2.5 py-1.5 text-[11.5px] leading-relaxed text-on-surface outline-none placeholder:text-outline/70 disabled:opacity-70";
const FIELD_AREA = FIELD_BASE + " rounded-[2px]";

type RevisionPreview = {
  findingId: string;
  draft: WritingSectionDraft;
};

export type WritingReviewPanelProps = {
  writingId: string;
  /** 应用一条问题成功后回调；父页面据此刷新任务状态、版本与正文。 */
  onApplied?: (result: WritingReviewApplied) => void;
  /** 保留版本面板入口；审阅后仍需在版本面板核对并定稿。 */
  onOpenVersions?: () => void;
};

function errText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/** 宿主对描述与建议各限 500 字；超长时截断，避免一条问题拖垮整轮审阅。 */
function clip(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit);
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error("模型输出不是合法 JSON。");
  }
}

function parseReviewFindings(text: string): WritingReviewFinding[] {
  const raw = parseJsonLoose(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("审阅结果不是 JSON 对象。");
  }
  const list = (raw as Record<string, unknown>).findings;
  if (!Array.isArray(list)) throw new Error("审阅结果缺少 findings 数组。");
  const seen = new Set<string>();
  return list.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("findings[" + index + "] 不是对象。");
    }
    const item = entry as Record<string, unknown>;
    const findingId = typeof item.finding_id === "string" ? item.finding_id.trim() : "";
    if (!findingId) throw new Error("findings[" + index + "] 缺少 finding_id。");
    if (seen.has(findingId)) throw new Error("findings[" + index + "] finding_id 重复。");
    seen.add(findingId);
    const dimension = typeof item.dimension === "string" ? item.dimension.trim() : "";
    if (!DIMENSION_SET.has(dimension)) {
      throw new Error("findings[" + index + "] 维度不在十维白名单内。");
    }
    const sectionNo = Number(item.section_no);
    if (!Number.isInteger(sectionNo) || sectionNo < 1) {
      throw new Error("findings[" + index + "] 章节号必须是正整数。");
    }
    const paragraphNo = Number(item.paragraph_no);
    if (!Number.isInteger(paragraphNo) || paragraphNo < 1) {
      throw new Error("findings[" + index + "] 段落号必须是正整数。");
    }
    const description = clip(typeof item.description === "string" ? item.description.trim() : "", 500);
    if (!description) throw new Error("findings[" + index + "] 缺少问题描述。");
    const suggestion = clip(typeof item.suggestion === "string" ? item.suggestion.trim() : "", 500);
    if (!suggestion) throw new Error("findings[" + index + "] 缺少修改建议。");
    return {
      finding_id: findingId,
      dimension: dimension as WritingReviewDimension,
      section_no: sectionNo,
      paragraph_no: paragraphNo,
      description,
      suggestion,
    };
  });
}

function parseCitations(value: unknown): WritingSectionCitation[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("章节稿 citations 必须是数组。");
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("citations[" + index + "] 不是对象。");
    }
    const citation = entry as Record<string, unknown>;
    if (citation.source_kind !== "material" && citation.source_kind !== "knowledge") {
      throw new Error("citations[" + index + "] 来源类型不合法。");
    }
    const sourceId = typeof citation.source_id === "string" ? citation.source_id.trim() : "";
    const quote = typeof citation.quote === "string" ? citation.quote.trim() : "";
    if (!sourceId) throw new Error("citations[" + index + "] 缺少来源编号。");
    if (!quote) throw new Error("citations[" + index + "] 缺少引用原文。");
    return { source_kind: citation.source_kind, source_id: sourceId, quote };
  });
}

function parseSegments(value: unknown): WritingSectionSegment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("章节稿 segments 必须是数组。");
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("segments[" + index + "] 不是对象。");
    }
    const segment = entry as Record<string, unknown>;
    const kind = typeof segment.kind === "string" ? segment.kind.trim() : "";
    if (!SEGMENT_KINDS.has(kind)) {
      throw new Error("segments[" + index + "] 类型必须是事实/分析/判断/建议。");
    }
    const text = typeof segment.text === "string" ? segment.text.trim() : "";
    if (!text) throw new Error("segments[" + index + "] 缺少对应正文片段。");
    const quote = typeof segment.quote === "string" && segment.quote.trim() ? segment.quote.trim() : null;
    return { kind: kind as WritingSectionSegment["kind"], text, quote };
  });
}

function parseSectionDraft(text: string, sectionNo: number): WritingSectionDraft {
  const raw = parseJsonLoose(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("章节稿不是 JSON 对象。");
  }
  const obj = raw as Record<string, unknown>;
  const content = typeof obj.content === "string" ? obj.content.trim() : "";
  if (!content) throw new Error("章节稿正文为空。");
  return {
    section_no: sectionNo,
    content,
    citations: parseCitations(obj.citations),
    segments: parseSegments(obj.segments),
  };
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** 与章节生成共用 material_writing 通道：宿主返回提示词，界面侧提交模型任务。 */
async function runReviewPrompt(
  prompt: string,
  action: string,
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
    throw new Error(action + "未完成：" + status.status + (status.note ? " · " + status.note : ""));
  }
  const result = await host.taskResult(receipt.omni_task_id);
  if (!result.content.trim()) throw new Error("模型没有返回" + action + "结果。");
  return result.content;
}

/** 审阅建议只映射到 607 已有五类修订；没有明确关键词时按「扩展」补足依据。 */
function reviseKindFor(finding: WritingReviewFinding): WritingReviseKind {
  const text = (finding.dimension + " " + finding.suggestion).trim();
  if (/精简|压缩|删减|冗长|啰嗦/.test(text)) return "精简";
  if (/重复|复述|相似段落/.test(text)) return "消除重复";
  if (/术语|称谓|统一|口径/.test(text)) return "术语统一";
  if (/语气|口吻|生硬|风格/.test(text)) return "语气";
  return "扩展";
}

export function WritingReviewPanel({ writingId, onApplied, onOpenVersions }: WritingReviewPanelProps) {
  const submitSettings = useWritingSubmitSettings();
  const [instruction, setInstruction] = useState("");
  const [promptMeta, setPromptMeta] = useState<WritingReviewPrompt | null>(null);
  const [findings, setFindings] = useState<WritingReviewFinding[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [revision, setRevision] = useState<RevisionPreview | null>(null);
  const [applied, setApplied] = useState<Record<string, WritingReviewApplied>>({});

  const startReview = async () => {
    if (!writingId || busy) return;
    setBusy("review");
    setError(null);
    setMessage(null);
    setFindings(null);
    setPromptMeta(null);
    setRevision(null);
    setApplied({});
    try {
      const prompt = await shell.writingReview({
        writing_id: writingId,
        instruction: instruction.trim() || undefined,
      });
      setPromptMeta(prompt);
      setMessage(
        "正在审阅 " + prompt.confirmed_section_count + "/" + prompt.section_count +
          " 个已确认章节，共 " + prompt.dimension_count + " 个维度…",
      );
      const output = await runReviewPrompt(
        prompt.prompt,
        "审阅",
        (seconds) => setMessage("模型审阅中… " + seconds + " 秒"),
        submitSettings,
      );
      const parsed = parseReviewFindings(output);
      setFindings(parsed);
      setMessage(
        parsed.length > 0
          ? "审阅完成，发现 " + parsed.length + " 条问题；选择一条生成修订预览。"
          : "审阅完成，未发现十维问题。",
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const prepareRevision = async (finding: WritingReviewFinding) => {
    if (busy) return;
    setBusy("revise:" + finding.finding_id);
    setError(null);
    setRevision(null);
    setMessage(
      "正在准备第 " + finding.section_no + " 章第 " + finding.paragraph_no + " 段的修订提示词…",
    );
    try {
      const prompt = await shell.writingSectionRevise({
        writing_id: writingId,
        section_no: finding.section_no,
        paragraph_no: finding.paragraph_no,
        instruction_kind: reviseKindFor(finding),
        instruction: finding.suggestion,
      });
      setMessage("模型按「" + prompt.instruction_kind + "」修订第 " + prompt.section_no + " 章…");
      const output = await runReviewPrompt(
        prompt.prompt,
        "修订",
        (seconds) => setMessage("模型修订中… " + seconds + " 秒"),
        submitSettings,
      );
      const draft = parseSectionDraft(output, finding.section_no);
      setRevision({ findingId: finding.finding_id, draft });
      setMessage("修订稿已就绪；确认应用后写入正文并新建版本。");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const applyRevision = async (finding: WritingReviewFinding) => {
    if (busy || !revision || revision.findingId !== finding.finding_id) return;
    setBusy("apply:" + finding.finding_id);
    setError(null);
    try {
      const result = await shell.writingReviewApplyFinding({
        writing_id: writingId,
        finding,
        draft: revision.draft,
        note: "应用审阅问题 " + finding.finding_id,
      });
      setApplied((current) => ({ ...current, [finding.finding_id]: result }));
      setRevision(null);
      setMessage("已应用「" + finding.dimension + "」问题，当前第 " + result.version + " 版。");
      try {
        onApplied?.(result);
      } catch {
        // 父页面刷新失败不影响已经成功的落盘结果。
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const appliedCount = Object.keys(applied).length;

  return (
    <section
      aria-label="十维审阅"
      className="flex min-w-0 flex-col gap-3"
      data-testid="writing-review-panel"
      data-review-writing-id={writingId}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-[15px] font-semibold tracking-tight text-on-surface">十维审阅</h2>
        <span className="mono text-[10px] text-outline">
          {findings === null
            ? "尚未审阅"
            : findings.length + " 条问题 · 已应用 " + appliedCount}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          {onOpenVersions ? (
            <button
              type="button"
              onClick={onOpenVersions}
              disabled={Boolean(busy)}
              className="rounded-lg border border-outline-variant/55 px-2.5 py-1.5 text-[10.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
              data-review-open-versions
            >
              版本与定稿
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void startReview()}
            disabled={!writingId || Boolean(busy)}
            className="rounded-lg bg-primary px-3.5 py-1.5 text-[11.5px] text-on-primary disabled:opacity-45"
            data-testid="review-run"
          >
            {busy === "review" ? "审阅中…" : findings === null ? "开始审阅" : "重新审阅"}
          </button>
        </div>
      </div>

      <div className="rounded-[3px] bg-surface-container-low/55 px-3 py-2.5" data-review-instruction-block>
        <label htmlFor="writing-review-instruction" className="text-[10.5px] text-outline">
          补充说明（审阅重点、必须核对的口径，可选）
        </label>
        <textarea
          id="writing-review-instruction"
          className={FIELD_AREA + " mt-1 min-h-[54px] resize-y"}
          value={instruction}
          maxLength={500}
          disabled={Boolean(busy)}
          placeholder="例如：重点核对时间与数字口径；注意与上级文件表述一致。"
          onChange={(event) => setInstruction(event.target.value)}
          data-review-instruction=""
        />
      </div>

      {error ? (
        <p className="rounded-[3px] bg-error-container/60 px-3 py-2 text-[11px] text-on-error-container" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="rounded-[3px] bg-surface-container-low px-3 py-2 text-[11px] text-on-surface-variant" role="status">
          {message}
        </p>
      ) : null}

      {promptMeta ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-[3px] bg-surface-container-low/55 px-3 py-2 text-[10.5px] text-outline" data-review-meta>
          <span>章节 <span className="mono text-on-surface">{promptMeta.confirmed_section_count}/{promptMeta.section_count}</span></span>
          <span>维度 <span className="mono text-on-surface">{promptMeta.dimension_count}</span></span>
          {promptMeta.masked ? <span>已遮蔽 {promptMeta.masked_id_card + promptMeta.masked_phone} 项敏感信息</span> : null}
          {promptMeta.habits && promptMeta.habits.violations.length > 0 ? (
            <span className="text-amber-700" data-review-habits>
              习惯检查命中 {promptMeta.habits.violations.length} 条 · 涉及 {promptMeta.habits.checked_cards.length} 张卡
            </span>
          ) : null}
        </div>
      ) : null}

      {findings === null && !busy ? (
        <div className="rounded-[12px] border border-dashed border-outline-variant/50 px-3 py-5" data-review-empty="no-result">
          <p className="text-[12px] text-on-surface-variant">还没有审阅结果。</p>
          <p className="mt-1 text-[11px] text-outline">
            按十维检查当前已确认正文，AI 只提出问题，不改正文。选中一条问题后先生成修订预览。
          </p>
        </div>
      ) : null}

      {findings !== null && findings.length === 0 ? (
        <div className="rounded-[3px] bg-tertiary/10 px-3 py-3" data-review-empty="no-findings">
          <p className="text-[12px] text-tertiary">未发现十维问题。</p>
          <p className="mt-1 text-[10.5px] text-outline">可以直接在版本面板定稿，或补充说明后重新审阅。</p>
        </div>
      ) : null}

      {findings !== null && findings.length > 0 ? (
        <div className="flex flex-col gap-2" data-review-findings>
          {findings.map((finding) => {
            const key = finding.finding_id;
            const appliedResult = applied[key];
            const isPreparing = busy === "revise:" + key;
            const isApplying = busy === "apply:" + key;
            const currentRevision = revision?.findingId === key ? revision : null;
            return (
              <article
                key={key}
                className="rounded-[3px] border border-[color:var(--od-neu-line)] bg-[color:var(--od-neu-surface-high)] px-3 py-2.5 shadow-[var(--od-neu-raise-2)]"
                data-review-finding={key}
                data-review-dimension={finding.dimension}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-primary/10 px-2 py-[1px] text-[10px] text-primary">
                    {finding.dimension}
                  </span>
                  <span className="mono text-[10px] text-outline">
                    第 {finding.section_no} 章 · 第 {finding.paragraph_no} 段
                  </span>
                  {appliedResult ? (
                    <span className="ml-auto rounded-full bg-tertiary/10 px-2 py-[1px] text-[10px] text-tertiary" data-review-applied={key}>
                      已应用 · 第 {appliedResult.version} 版
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void prepareRevision(finding)}
                      disabled={Boolean(busy)}
                      className="ml-auto rounded-lg border border-primary/30 px-2.5 py-1 text-[10.5px] text-primary hover:bg-primary/10 disabled:opacity-45"
                      data-review-apply={key}
                    >
                      {isPreparing ? "生成修订中…" : currentRevision ? "重新生成修订" : "应用修订"}
                    </button>
                  )}
                </div>

                <p className="mt-1.5 text-[11.5px] leading-relaxed text-on-surface break-words" data-review-description>
                  {finding.description}
                </p>
                <p className="mt-1 text-[10.5px] leading-relaxed text-outline break-words" data-review-suggestion>
                  <span className="text-primary">建议</span> · {finding.suggestion}
                </p>

                {currentRevision ? (
                  <div className="mt-2 rounded-[3px] border border-outline-variant/55 bg-[color:var(--od-neu-sunken)] px-3 py-2" data-review-draft>
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <span className="text-[11px] font-medium text-on-surface">修订稿预览</span>
                      <span className="mono text-[10px] text-outline">
                        第 {currentRevision.draft.section_no} 章 · {currentRevision.draft.citations.length} 条引用
                      </span>
                    </div>
                    <div className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap text-[11.5px] leading-relaxed text-on-surface" data-review-draft-content>
                      {currentRevision.draft.content}
                    </div>
                    {currentRevision.draft.segments.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1" data-review-draft-segments>
                        {currentRevision.draft.segments.slice(0, 6).map((segment, index) => (
                          <span key={index} className="rounded-full bg-surface-container px-1.5 py-0.5 text-[9.5px] text-on-surface-variant">
                            <span className="text-primary">{segment.kind}</span> · {segment.text.replace(/\s+/g, " ").slice(0, 18)}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void applyRevision(finding)}
                        disabled={Boolean(busy)}
                        className="rounded-lg bg-primary px-3 py-1 text-[11px] text-on-primary disabled:opacity-45"
                        data-review-confirm-apply={key}
                      >
                        {isApplying ? "应用中…" : "确认应用"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setRevision(null)}
                        disabled={Boolean(busy)}
                        className="rounded-lg border border-outline-variant/55 px-3 py-1 text-[11px] text-on-surface-variant disabled:opacity-45"
                        data-review-cancel-apply
                      >
                        取消
                      </button>
                      <span className="text-[10px] text-outline">确认后才写入正文并新建版本。</span>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

