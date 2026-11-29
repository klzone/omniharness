// 审校工作区（OD-WT-815）。
//
// 写作与审校分时：审校模式右栏集中列出确定性问题（宿主一致性检查）与
// AI 十维审阅问题，按必须处理/重要/可选分组并标注来源。确定性只定位，
// AI 问题复用 608/607 的「生成修订稿 → 确认应用 → 新建版本」单条路径。
// 批量应用由前端编排：逐条调用既有命令，批量前记录当前版本号，
// 全部结束后可用版本恢复整体撤销；不新增后端命令。

import { useEffect, useMemo, useRef, useState } from "react";

import { host, shell } from "../api";
import {
  TERMINAL_STATES,
  type WritingConsistencyIssue,
  type WritingReviewApplied,
  type WritingReviewDimension,
  type WritingReviewFinding,
  type WritingReviseKind,
  type WritingSectionCitation,
  type WritingSectionDraft,
  type WritingSectionSegment,
  type WritingTaskStatus,
} from "../types";
import { useWritingSubmitSettings, type WritingSubmitSettings } from "./writingModelContext";

type Severity = "必须处理" | "重要" | "可选";
type IssueSource = "确定性" | "AI 判断";

interface ReviewRow {
  key: string;
  source: IssueSource;
  severity: Severity;
  sectionNo: number;
  paragraphNo: number;
  description: string;
  suggestion: string | null;
  kindLabel: string | null;
  finding: WritingReviewFinding | null;
  applied: WritingReviewApplied | null;
}

interface BatchFailure {
  key: string;
  label: string;
  error: string;
}

interface BatchProgress {
  total: number;
  done: number;
  ok: number;
  fail: number;
  currentLabel: string;
  failures: BatchFailure[];
  baseline: number;
}

interface BatchSummary {
  ok: number;
  fail: number;
  baseline: number;
  batchId: string;
  failures: BatchFailure[];
}

const SEVERITY_ORDER: Severity[] = ["必须处理", "重要", "可选"];
const REVIEW_DIMENSIONS = new Set<string>([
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
]);
const SEGMENT_KINDS = new Set(["事实", "分析", "判断", "建议"]);

/** 宿主只给维度，严重级别由界面按评估 2.10 的映射表确定。 */
function severityForDimension(dimension: WritingReviewDimension): Severity {
  if (
    dimension === "事实准确性" ||
    dimension === "数据准确性" ||
    dimension === "政策制度表述"
  ) {
    return "必须处理";
  }
  if (
    dimension === "逻辑结构" ||
    dimension === "章节衔接" ||
    dimension === "与写作要求一致性"
  ) {
    return "重要";
  }
  return "可选";
}

function severityForConsistency(raw: string): Severity {
  if (raw === "必须处理" || raw === "high") return "必须处理";
  if (raw === "重要" || raw === "medium") return "重要";
  return "可选";
}

function severityClass(severity: Severity): string {
  if (severity === "必须处理") return "is-must";
  if (severity === "重要") return "is-important";
  return "is-optional";
}

function consistencyKindLabel(kind: string): string {
  switch (kind) {
    case "empty_section":
      return "空章节";
    case "length_deviation":
      return "篇幅偏离";
    case "duplicate_paragraph":
      return "重复段落";
    case "punctuation_missing":
      return "标点缺失";
    case "citation_mismatch":
      return "引用原文失配";
    case "citation_superseded":
      return "引用来源停用";
    default:
      return kind;
  }
}

function errText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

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

/** 与 WritingReviewPanel 同一容错口径；不合法条目整轮拒绝，避免写错章节。 */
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
    if (!REVIEW_DIMENSIONS.has(dimension)) {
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

/** 审阅建议只映射到 607 已有五类修订。 */
function reviseKindFor(finding: WritingReviewFinding): WritingReviseKind {
  const text = (finding.dimension + " " + finding.suggestion).trim();
  if (/精简|压缩|删减|冗长|啰嗦/.test(text)) return "精简";
  if (/重复|复述|相似段落/.test(text)) return "消除重复";
  if (/术语|称谓|统一|口径/.test(text)) return "术语统一";
  if (/语气|口吻|生硬|风格/.test(text)) return "语气";
  return "扩展";
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

async function runPrompt(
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

export interface WritingReviewWorkspaceProps {
  writingId: string;
  status: WritingTaskStatus;
  onLocate: (sectionNo: number, paragraphNo: number) => void;
  onApplied: (result: WritingReviewApplied) => void;
  onRestored: () => void;
  onOpenVersions: () => void;
  onNotice: (kind: "ok" | "err", text: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

export function WritingReviewWorkspace({
  writingId,
  status,
  onLocate,
  onApplied,
  onRestored,
  onOpenVersions,
  onNotice,
  onBusyChange,
}: WritingReviewWorkspaceProps) {
  const submitSettings = useWritingSubmitSettings();
  const [consistency, setConsistency] = useState<WritingConsistencyIssue[]>([]);
  const [consistencyLoading, setConsistencyLoading] = useState(false);
  const [consistencyError, setConsistencyError] = useState<string | null>(null);
  const [findings, setFindings] = useState<WritingReviewFinding[] | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [singleError, setSingleError] = useState<string | null>(null);
  const [singleBusy, setSingleBusy] = useState<string | null>(null);
  const [revision, setRevision] = useState<{ findingId: string; draft: WritingSectionDraft } | null>(null);
  const [applied, setApplied] = useState<Record<string, WritingReviewApplied>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchPlan, setBatchPlan] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [batchSummary, setBatchSummary] = useState<BatchSummary | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const batchStopRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      batchStopRef.current = true;
    };
  }, []);

  const reviewAllowed =
    status === "写作中" || status === "待核验" || status === "待审核";

  async function loadConsistency() {
    setConsistencyLoading(true);
    setConsistencyError(null);
    try {
      const report = await shell.writingConsistencyCheck(writingId);
      setConsistency(report.issues ?? []);
    } catch (error) {
      setConsistencyError(errText(error));
    } finally {
      setConsistencyLoading(false);
    }
  }

  useEffect(() => {
    let alive = true;
    setConsistencyLoading(true);
    setConsistencyError(null);
    shell
      .writingConsistencyCheck(writingId)
      .then((report) => {
        if (alive) setConsistency(report.issues ?? []);
      })
      .catch((error) => {
        if (alive) setConsistencyError(errText(error));
      })
      .finally(() => {
        if (alive) setConsistencyLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [writingId]);

  useEffect(() => {
    if (!findings) {
      setSelected(new Set());
      return;
    }
    // 必须处理项默认全选，用户仍可取消。
    setSelected(
      new Set(
        findings
          .filter((finding) => severityForDimension(finding.dimension) === "必须处理")
          .map((finding) => finding.finding_id),
      ),
    );
  }, [findings]);

  const busyNow = reviewBusy || singleBusy !== null || batchProgress !== null || undoBusy;
  useEffect(() => {
    onBusyChange?.(busyNow);
  }, [busyNow, onBusyChange]);

  const rows = useMemo<ReviewRow[]>(() => {
    const consistencyRows: ReviewRow[] = consistency.map((issue, index) => ({
      key: "det-" + issue.kind + "-" + issue.section_no + "-" + issue.paragraph_no + "-" + index,
      source: "确定性",
      severity: severityForConsistency(issue.severity),
      sectionNo: issue.section_no,
      paragraphNo: issue.paragraph_no,
      description: issue.description,
      suggestion: null,
      kindLabel: consistencyKindLabel(issue.kind),
      finding: null,
      applied: null,
    }));
    const aiRows: ReviewRow[] = (findings ?? []).map((finding) => ({
      key: "ai-" + finding.finding_id,
      source: "AI 判断",
      severity: severityForDimension(finding.dimension),
      sectionNo: finding.section_no,
      paragraphNo: finding.paragraph_no,
      description: finding.description,
      suggestion: finding.suggestion,
      kindLabel: finding.dimension,
      finding,
      applied: applied[finding.finding_id] ?? null,
    }));
    return [...consistencyRows, ...aiRows];
  }, [consistency, findings, applied]);

  const groups = SEVERITY_ORDER.map((severity) => ({
    severity,
    rows: rows.filter((row) => row.severity === severity),
  }));
  const counts = {
    deterministic: consistency.length,
    ai: findings?.length ?? 0,
    must: rows.filter((row) => row.severity === "必须处理").length,
    important: rows.filter((row) => row.severity === "重要").length,
    optional: rows.filter((row) => row.severity === "可选").length,
  };

  const selectedFindings = useMemo(() => {
    return (findings ?? []).filter(
      (finding) => selected.has(finding.finding_id) && !applied[finding.finding_id],
    );
  }, [findings, selected, applied]);
  const selectedSections = Array.from(new Set(selectedFindings.map((finding) => finding.section_no))).sort(
    (left, right) => left - right,
  );

  function toggleSelection(findingId: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(findingId);
      else next.delete(findingId);
      return next;
    });
  }

  async function runReview() {
    if (!reviewAllowed || reviewBusy) return;
    setReviewBusy(true);
    setReviewError(null);
    setSingleError(null);
    setMessage("正在准备十维审阅提示词…");
    try {
      const prompt = await shell.writingReview({ writing_id: writingId });
      setMessage(
        "正在审阅 " +
          prompt.confirmed_section_count +
          "/" +
          prompt.section_count +
          " 个已确认章节，共 " +
          prompt.dimension_count +
          " 个维度…",
      );
      const output = await runPrompt(
        prompt.prompt,
        "审阅",
        (seconds) => setMessage("模型审阅中… " + seconds + " 秒"),
        submitSettings,
      );
      const parsed = parseReviewFindings(output);
      setApplied({});
      setRevision(null);
      setFindings(parsed);
      setMessage(
        parsed.length > 0
          ? "审阅完成，发现 " + parsed.length + " 条 AI 问题；必须处理项已默认勾选。"
          : "审阅完成，未发现十维问题。",
      );
    } catch (error) {
      setReviewError(errText(error));
    } finally {
      setReviewBusy(false);
    }
  }

  async function prepareRevision(finding: WritingReviewFinding) {
    if (singleBusy) return;
    setSingleBusy("revise:" + finding.finding_id);
    setSingleError(null);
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
      const output = await runPrompt(
        prompt.prompt,
        "修订",
        (seconds) => setMessage("模型修订中… " + seconds + " 秒"),
        submitSettings,
      );
      const draft = parseSectionDraft(output, finding.section_no);
      setRevision({ findingId: finding.finding_id, draft });
      setMessage("修订稿已就绪；确认后写入正文并新建版本。");
    } catch (error) {
      setSingleError(errText(error));
    } finally {
      setSingleBusy(null);
    }
  }

  async function applyRevision(finding: WritingReviewFinding) {
    if (singleBusy || !revision || revision.findingId !== finding.finding_id) return;
    setSingleBusy("apply:" + finding.finding_id);
    setSingleError(null);
    try {
      const result = await shell.writingReviewApplyFinding({
        writing_id: writingId,
        finding,
        draft: revision.draft,
        note: "应用审阅问题 " + finding.finding_id,
      });
      setApplied((current) => ({ ...current, [finding.finding_id]: result }));
      setSelected((current) => {
        const next = new Set(current);
        next.delete(finding.finding_id);
        return next;
      });
      setRevision(null);
      setMessage("已应用「" + finding.dimension + "」问题，当前第 " + result.version + " 版。");
      onApplied(result);
      await loadConsistency();
    } catch (error) {
      setSingleError(errText(error));
    } finally {
      setSingleBusy(null);
    }
  }

  async function applyOneWithModel(
    finding: WritingReviewFinding,
    note: string,
    onTick: (seconds: number) => void,
  ): Promise<WritingReviewApplied> {
    const prompt = await shell.writingSectionRevise({
      writing_id: writingId,
      section_no: finding.section_no,
      paragraph_no: finding.paragraph_no,
      instruction_kind: reviseKindFor(finding),
      instruction: finding.suggestion,
    });
    const output = await runPrompt(prompt.prompt, "修订", onTick, submitSettings);
    const draft = parseSectionDraft(output, finding.section_no);
    return await shell.writingReviewApplyFinding({
      writing_id: writingId,
      finding,
      draft,
      note,
    });
  }

  async function runBatch() {
    if (batchProgress) return;
    if (selectedFindings.length === 0) {
      setBatchPlan(false);
      return;
    }
    setBatchPlan(false);
    setBatchError(null);
    setBatchSummary(null);
    const batchId = "batch-" + Date.now();
    let baseline = 0;
    try {
      const list = await shell.writingVersionList(writingId);
      baseline = list.current_version;
    } catch (error) {
      setBatchError("读取批量前版本号失败：" + errText(error));
      return;
    }
    const items = selectedFindings;
    batchStopRef.current = false;
    setBatchProgress({
      total: items.length,
      done: 0,
      ok: 0,
      fail: 0,
      currentLabel: "准备中",
      failures: [],
      baseline,
    });
    let ok = 0;
    let fail = 0;
    const failures: BatchFailure[] = [];
    for (let index = 0; index < items.length; index += 1) {
      if (batchStopRef.current || !aliveRef.current) break;
      const finding = items[index];
      setBatchProgress({
        total: items.length,
        done: index,
        ok,
        fail,
        currentLabel: "第 " + finding.section_no + " 章 · " + finding.dimension,
        failures: [...failures],
        baseline,
      });
      try {
        const result = await applyOneWithModel(
          finding,
          "批量审阅 " + batchId + " · " + finding.finding_id,
          (seconds) =>
            setBatchProgress((previous) =>
              previous
                ? { ...previous, currentLabel: "第 " + finding.section_no + " 章 · 已用 " + seconds + " 秒" }
                : previous,
            ),
        );
        ok += 1;
        setApplied((current) => ({ ...current, [finding.finding_id]: result }));
        setSelected((current) => {
          const next = new Set(current);
          next.delete(finding.finding_id);
          return next;
        });
        onApplied(result);
      } catch (error) {
        fail += 1;
        failures.push({
          key: finding.finding_id,
          label: "第 " + finding.section_no + " 章 · " + finding.dimension,
          error: errText(error),
        });
      }
      setBatchProgress({
        total: items.length,
        done: index + 1,
        ok,
        fail,
        currentLabel: index + 1 < items.length ? "准备下一条…" : "整理结果…",
        failures: [...failures],
        baseline,
      });
    }
    setBatchProgress(null);
    const summary: BatchSummary = { ok, fail, baseline, batchId, failures };
    setBatchSummary(summary);
    setMessage("批量应用结束：成功 " + ok + " 条，失败 " + fail + " 条。");
    onNotice(
      fail > 0 ? "err" : "ok",
      "批量应用结束：成功 " + ok + " 条，失败 " + fail + " 条。",
    );
    await loadConsistency();
  }

  async function undoBatch() {
    if (!batchSummary || batchSummary.baseline <= 0 || undoBusy) return;
    setUndoBusy(true);
    setBatchError(null);
    try {
      await shell.writingVersionRestore({
        writing_id: writingId,
        version: batchSummary.baseline,
        confirmed: true,
      });
      setMessage(null);
      setApplied({});
      setRevision(null);
      setBatchSummary(null);
      onRestored();
      await loadConsistency();
      setMessage(
        "已恢复到批量前第 " + batchSummary.baseline + " 版；本次批量生成的版本仍保留在版本记录。",
      );
      onNotice("ok", "已撤销本次批量修改，恢复为第 " + batchSummary.baseline + " 版。");
    } catch (error) {
      setBatchError("撤销失败：" + errText(error));
    } finally {
      setUndoBusy(false);
    }
  }

  const selectedFilter = selectedFindings.length;

  return (
    <aside
      className="wd-review-workspace"
      aria-label="审校工作区"
      data-writing-review-workspace=""
      data-review-status={status}
    >
      <div className="wd-review-head">
        <div className="wd-review-head-text">
          <strong>审校</strong>
          <span className="mono">
            确定性 {counts.deterministic} · AI {counts.ai}
          </span>
        </div>
        <div className="wd-review-head-actions">
          <button
            type="button"
            className="wr-text-button"
            onClick={() => void loadConsistency()}
            disabled={consistencyLoading}
            data-review-consistency-run=""
          >
            {consistencyLoading ? "检查中…" : "重新检查"}
          </button>
          <button
            type="button"
            className="wr-text-button"
            onClick={onOpenVersions}
            data-review-open-versions=""
          >
            版本
          </button>
        </div>
      </div>

      <p className="wd-review-counts" data-review-severity-counts="">
        必须处理 {counts.must} · 重要 {counts.important} · 可选 {counts.optional}
      </p>

      {consistencyError ? (
        <p className="wd-review-error" role="alert">
          一致性检查失败：{consistencyError}
        </p>
      ) : null}

      <div className="wd-review-ai-run" data-review-ai-run="">
        <button
          type="button"
          className="wr-primary-button"
          onClick={() => void runReview()}
          disabled={!reviewAllowed || reviewBusy}
          data-review-ai-start=""
        >
          {reviewBusy ? "审阅中…" : findings === null ? "深度审阅（十维）" : "重新审阅"}
        </button>
        <span className="wd-review-run-note">
          {reviewAllowed
            ? "审校基于已确认正文；未提交的草稿更改保留在写作模式。"
            : "当前状态为「" + status + "」，进入待审核后即可发起审阅。"}
        </span>
      </div>

      {reviewError ? (
        <p className="wd-review-error" role="alert">
          {reviewError}
        </p>
      ) : null}
      {message ? (
        <p className="wd-review-message" role="status">
          {message}
        </p>
      ) : null}
      {singleError ? (
        <p className="wd-review-error" role="alert">
          {singleError}
        </p>
      ) : null}
      {batchError ? (
        <p className="wd-review-error" role="alert">
          {batchError}
        </p>
      ) : null}

      {batchPlan ? (
        <div className="wd-review-batch-plan" data-review-batch-plan="">
          <strong>应用前确认</strong>
          <p>
            将依次生成并提交 {selectedFilter} 条 AI 建议，涉及 {
              selectedSections.map((no) => "第 " + no + " 章").join("、") || "无"
            }。
            每条建议生成独立版本；全部完成后可整体撤销。
          </p>
          <div className="wd-review-batch-plan-actions">
            <button
              type="button"
              className="wr-primary-button"
              onClick={() => void runBatch()}
              data-review-batch-confirm=""
            >
              开始批量应用
            </button>
            <button type="button" className="wr-ghost-button" onClick={() => setBatchPlan(false)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {batchProgress ? (
        <div className="wd-review-batch-progress" data-review-batch-progress="">
          <div className="wd-review-batch-progress-head">
            <strong>
              批量应用 {batchProgress.done}/{batchProgress.total}
            </strong>
            <span className="mono">
              成功 {batchProgress.ok} · 失败 {batchProgress.fail}
            </span>
            <button
              type="button"
              className="wr-text-button ml-auto"
              onClick={() => {
                batchStopRef.current = true;
              }}
              data-review-batch-stop=""
            >
              当前完成后停止
            </button>
          </div>
          <div className="wd-review-batch-track">
            <span
              style={{
                width:
                  String(
                    batchProgress.total > 0
                      ? Math.round((batchProgress.done / batchProgress.total) * 100)
                      : 0,
                  ) + "%",
              }}
            />
          </div>
          <p className="wd-review-run-note">{batchProgress.currentLabel}</p>
        </div>
      ) : null}

      {batchSummary ? (
        <div className="wd-review-batch-summary" data-review-batch-summary="">
          <div className="wd-review-batch-summary-head">
            <strong>
              批量完成：成功 {batchSummary.ok} / 失败 {batchSummary.fail}
            </strong>
            <span className="mono">{batchSummary.batchId}</span>
          </div>
          {batchSummary.failures.length > 0 ? (
            <ul className="wd-review-failures">
              {batchSummary.failures.map((failure) => (
                <li key={failure.key}>
                  <span>{failure.label}</span>：{failure.error}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="wd-review-batch-summary-actions">
            <button
              type="button"
              className="wr-ghost-button"
              onClick={() => void undoBatch()}
              disabled={undoBusy || batchSummary.baseline <= 0 || batchSummary.ok === 0}
              data-review-batch-undo=""
            >
              {undoBusy
                ? "正在恢复…"
                : "撤销本次批量（回到第 " + batchSummary.baseline + " 版）"}
            </button>
          </div>
        </div>
      ) : null}

      {selectedFilter > 0 ? (
        <div className="wd-review-batchbar" data-review-batchbar="">
          <span>
            已选 <strong>{selectedFilter}</strong> 条
          </span>
          <button
            type="button"
            className="wr-primary-button"
            onClick={() => setBatchPlan(true)}
            disabled={Boolean(batchProgress) || Boolean(reviewBusy)}
            data-review-batch-run=""
          >
            批量应用
          </button>
          <button
            type="button"
            className="wr-text-button"
            onClick={() => setSelected(new Set())}
            data-review-batch-clear=""
          >
            清空
          </button>
        </div>
      ) : null}

      {findings === null ? (
        <p className="wd-review-empty" data-review-ai-empty="">
          还没有 AI 审阅结果。点「深度审阅」生成十维问题清单。
        </p>
      ) : null}

      <div className="wd-review-groups" data-review-groups="">
        {groups.map((group) => (
          <section key={group.severity} className="wd-review-group" data-review-group={group.severity}>
            <div className="wd-review-group-head">
              <span
                className={"wd-review-severity " + severityClass(group.severity)}
                aria-hidden="true"
              />
              <span className="wd-review-group-title">{group.severity}</span>
              <span className="mono wd-review-group-count">{group.rows.length} 条</span>
            </div>
            {group.rows.length === 0 ? (
              <p className="wd-review-group-empty">没有这一类问题。</p>
            ) : (
              group.rows.map((row) => (
                <article
                  key={row.key}
                  className="wd-review-card"
                  data-review-item={row.key}
                  data-review-source={row.source === "确定性" ? "deterministic" : "ai"}
                  data-review-severity={row.severity}
                >
                  <div className="wd-review-card-head">
                    {row.finding ? (
                      <label className="wd-review-select" title="勾选后可批量应用">
                        <input
                          type="checkbox"
                          checked={selected.has(row.finding.finding_id)}
                          disabled={row.applied !== null}
                          onChange={(event) =>
                            toggleSelection(row.finding!.finding_id, event.target.checked)
                          }
                          data-review-batch-toggle={row.finding.finding_id}
                        />
                      </label>
                    ) : null}
                    <span
                      className={
                        "wd-review-source " +
                        (row.source === "确定性" ? "is-deterministic" : "is-ai")
                      }
                    >
                      {row.source}
                    </span>
                    {row.kindLabel ? <span className="wd-review-dimension">{row.kindLabel}</span> : null}
                    <span className="mono wd-review-location">
                      第 {row.sectionNo} 章{row.paragraphNo > 0 ? " · 第 " + row.paragraphNo + " 段" : ""}
                    </span>
                    <button
                      type="button"
                      className="wr-text-button wd-review-locate"
                      onClick={() => onLocate(row.sectionNo, row.paragraphNo)}
                      data-review-locate={row.key}
                    >
                      定位
                    </button>
                  </div>
                  <p className="wd-review-description">{row.description}</p>
                  {row.suggestion ? (
                    <p className="wd-review-suggestion">
                      <span>建议</span> · {row.suggestion}
                    </p>
                  ) : null}
                  {row.finding ? (
                    row.applied ? (
                      <span className="wd-review-applied" data-review-applied={row.finding.finding_id}>
                        已应用 · 第 {row.applied.version} 版
                      </span>
                    ) : (
                      <div className="wd-review-card-actions">
                        {revision?.findingId === row.finding.finding_id ? null : (
                          <button
                            type="button"
                            className="wr-ghost-button"
                            onClick={() => void prepareRevision(row.finding!)}
                            disabled={singleBusy !== null || Boolean(batchProgress)}
                            data-review-single-apply={row.finding.finding_id}
                          >
                            {singleBusy === "revise:" + row.finding.finding_id
                              ? "生成修订中…"
                              : "应用修订"}
                          </button>
                        )}
                        {revision?.findingId === row.finding.finding_id ? (
                          <div className="wd-review-draft" data-review-draft={row.finding.finding_id}>
                            <div className="wd-review-draft-head">
                              <strong>修订稿预览</strong>
                              <span className="mono">
                                {revision.draft.citations.length} 条引用
                              </span>
                            </div>
                            <div className="wd-review-draft-body">{revision.draft.content}</div>
                            <div className="wd-review-draft-actions">
                              <button
                                type="button"
                                className="wr-primary-button"
                                onClick={() => void applyRevision(row.finding!)}
                                disabled={singleBusy !== null}
                                data-review-confirm-apply={row.finding.finding_id}
                              >
                                {singleBusy === "apply:" + row.finding.finding_id ? "应用中…" : "确认应用"}
                              </button>
                              <button
                                type="button"
                                className="wr-text-button"
                                onClick={() => setRevision(null)}
                                disabled={singleBusy !== null}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )
                  ) : (
                    <p className="wd-review-hint">按问题修改正文；确定性检查不自动改写。</p>
                  )}
                </article>
              ))
            )}
          </section>
        ))}
      </div>
    </aside>
  );
}
