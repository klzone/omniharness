import { useEffect, useRef, useState } from "react";

import { host, shell, type KnowledgeSyncReport } from "../api";
import {
  TERMINAL_STATES,
  type KnowledgeIngestPrepare,
  type KnowledgeReviewItem,
} from "../types";
import { Icon } from "../components/Icon";

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const AUTO_APPROVE_STORAGE_KEY = "omnidesk.kb.auto_approve";

function readAutoApprovePref(): boolean {
  try {
    const raw = window.localStorage.getItem(AUTO_APPROVE_STORAGE_KEY);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

type Phase = "idle" | "preparing" | "running" | "applying" | "done" | "error";

const BUSY_PHASES: Phase[] = ["preparing", "running", "applying"];

function fileSizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * 知识库治理页的「整理材料」入口。
 *
 * 按修改时间新→旧列出队列：本批（交给模型）、下一批（排队）、待审核（已生成审核项，
 * 不重复选入）。一次只运行一批；完成后引导去下方「必须人工」审核落盘。
 */
export function KnowledgeIngestPanel({
  onApplied,
  reviewItems = [],
  openSignal = 0,
}: {
  onApplied?: () => void;
  reviewItems?: KnowledgeReviewItem[];
  openSignal?: number;
} = {}) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [prepared, setPrepared] = useState<KnowledgeIngestPrepare | null>(null);
  const [staged, setStaged] = useState<KnowledgeReviewItem | null>(null);
  // OD-ARCH-152：模型只写 workspace/staging/kb/，落库由这里触发宿主同步。
  const [syncReport, setSyncReport] = useState<KnowledgeSyncReport | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [autoApprove, setAutoApprove] = useState<boolean>(readAutoApprovePref);
  const [batchApproving, setBatchApproving] = useState(false);
  const [autoCommittedCount, setAutoCommittedCount] = useState(0);
  const [message, setMessage] = useState("");
  const phaseRef = useRef<Phase>("idle");
  const stopRef = useRef(false);

  const toggleAutoApprove = (next: boolean) => {
    setAutoApprove(next);
    try {
      window.localStorage.setItem(AUTO_APPROVE_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // 忽略隐私模式存储限制
    }
  };

  const transition = (next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  };
  const busy = BUSY_PHASES.includes(phase);

  const prepare = async () => {
    if (BUSY_PHASES.includes(phaseRef.current)) return;
    transition("preparing");
    setStaged(null);
    setSyncReport(null);
    setConfirmAll(false);
    setMessage("正在扫描 inbox/ 与 raw/，计算本批材料…");
    try {
      await shell.knowledgeIngestInit();
      const result = await shell.knowledgeIngestPrepare();
      setPrepared(result);
      transition("idle");
      const queued = result.candidates.filter((candidate) => candidate.status === "queued").length;
      const pending = result.candidates.filter((candidate) => candidate.status === "pending_review").length;
      const pieces = [`本批 ${result.files.length} 份`];
      if (queued > 0) pieces.push(`下一批 ${queued} 份`);
      if (pending > 0) pieces.push(`待审核 ${pending} 份`);
      if (result.skipped_processed > 0) pieces.push(`已处理跳过 ${result.skipped_processed} 份`);
      setMessage(`准备就绪：${pieces.join(" · ")}。`);
    } catch (e) {
      setPrepared(null);
      transition("error");
      setMessage(String(e));
    }
  };

  const openPanel = () => {
    setOpen(true);
    if (!BUSY_PHASES.includes(phaseRef.current)) void prepare();
  };

  useEffect(() => {
    if (openSignal <= 0) return;
    setOpen(true);
    if (!BUSY_PHASES.includes(phaseRef.current)) void prepare();
    // 只在外部要求打开时触发；prepare 内部已有忙态保护。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSignal]);

  const approveAllPending = async () => {
    if (batchApproving || pendingReviewBatches.length === 0) return;
    setBatchApproving(true);
    setMessage(`正在一键通过并入库 ${pendingReviewBatches.length} 批待审核材料…`);
    let okCount = 0;
    let failCount = 0;
    for (const batch of pendingReviewBatches) {
      try {
        await shell.knowledgeReviewDecide(batch.id, "approve");
        okCount += 1;
      } catch {
        failCount += 1;
      }
    }
    setBatchApproving(false);
    onApplied?.();
    const summary =
      `已一键入库 ${okCount} 批待审核材料${failCount > 0 ? `（${failCount} 批未能通过，请在治理页查看）` : ""}。`;
    await prepare();
    setMessage(summary);
  };

  const run = async (runAllBatches = false) => {
    if (phaseRef.current !== "idle") return;
    stopRef.current = false;
    transition("running");
    setStaged(null);
    setSyncReport(null);
    setConfirmAll(false);
    setAutoCommittedCount(0);
    setMessage("正在准备整理任务…");
    let totalBatches = 0;
    let totalCards = 0;
    let totalRejected = 0;
    try {
      const workspace = await shell.prepareWorkspaceDir();
      if (!workspace.ok || !workspace.workspace_dir) {
        throw new Error(workspace.error || "宿主未返回可用工作目录。");
      }

      while (true) {
        if (stopRef.current) {
          transition("done");
          setMessage(
            totalBatches > 0
              ? `已停止。本次已自动入库 ${totalBatches} 批、共 ${totalCards} 张知识卡。`
              : "已停止整理。",
          );
          return;
        }
        let prep: KnowledgeIngestPrepare;
        if (totalBatches === 0 && prepared) {
          prep = prepared;
        } else {
          try {
            prep = await shell.knowledgeIngestPrepare();
          } catch (error) {
            if (totalBatches > 0) break;
            throw error;
          }
        }
        setPrepared(prep);
        if (prep.files.length === 0) {
          if (totalBatches === 0) {
            throw new Error("当前没有可整理的新材料。");
          }
          break;
        }
        const batchNo = totalBatches + 1;
        const remainingTotal = prep.candidates.filter(
          (c) => c.status === "selected" || c.status === "queued",
        ).length;
        setMessage(
          `第 ${batchNo} 批：AI 正在整理 ${prep.files.length} 份材料（队列剩余 ${remainingTotal} 份）…`,
        );

        let item: KnowledgeReviewItem | null = null;
        let lastStageError: unknown = null;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const promptForAttempt =
            attempt === 1
              ? prep.prompt
              : prep.prompt +
                "\n\n【重要格式要求】上一轮返回不是合法 JSON，请严格输出单个合法 JSON 对象；正文内的英文双引号请用中文引号「」或转义为 \\\"，不要输出任何额外说明或代码围栏。";
          if (attempt === 2) {
            transition("running");
            setMessage(`第 ${batchNo} 批：模型返回的 JSON 格式有误，正在自动重试一次…`);
          }
          const receipt = await host.submitTask({
            promptText: promptForAttempt,
            intent: "knowledge_ingest",
            workspaceDir: workspace.workspace_dir,
            // OD-ARCH-144：红线扫描只针对 inbox 原文；建卡规范本身含边界用词。
            userInputText: prep.user_input_text,
          });
          let status = await host.taskStatus(receipt.omni_task_id);
          for (let tick = 1; tick <= 3600 && !TERMINAL_STATES.includes(status.status); tick += 1) {
            await sleep(250);
            if (stopRef.current) {
              await host.cancelTask(receipt.omni_task_id, 5).catch(() => {});
              break;
            }
            status = await host.taskStatus(receipt.omni_task_id);
            if (tick % 40 === 0) {
              setMessage(
                `第 ${batchNo} 批：模型正在整理 ${prep.files.length} 份材料…已等待 ${tick / 4} 秒`,
              );
            }
          }
          if (stopRef.current) {
            transition("done");
            setMessage(
              totalBatches > 0
                ? `已停止。本次已自动入库 ${totalBatches} 批、共 ${totalCards} 张知识卡。`
                : "已停止整理。",
            );
            return;
          }
          if (status.status !== "succeeded") {
            throw new Error(
              `第 ${batchNo} 批整理未完成：${status.status}${status.note ? " · " + status.note : ""}`,
            );
          }
          const result = await host.taskResult(receipt.omni_task_id);
          if (!result.content.trim()) {
            throw new Error("模型没有返回整理结果。");
          }
          transition("applying");
          setMessage(
            autoApprove
              ? `第 ${batchNo} 批：正在校验并直接写入知识库…`
              : `第 ${batchNo} 批：正在校验并送入待审核队列…`,
          );
          try {
            item = await shell.knowledgeReviewStage(
              result.content,
              prep.files.map((file) => file.relative_path),
            );
            break;
          } catch (stageErr) {
            lastStageError = stageErr;
            const errMsg = String(stageErr);
            if (attempt === 1 && errMsg.includes("不是合法 JSON")) {
              continue;
            }
            throw stageErr;
          }
        }
        if (!item) {
          throw lastStageError ?? new Error("整理结果未能通过校验。");
        }
        if (autoApprove) {
          await shell.knowledgeReviewDecide(item.id, "approve");
          totalBatches += 1;
          totalCards += item.card_count;
          totalRejected += item.rejected_cards.length;
          setAutoCommittedCount(totalCards);
          onApplied?.();
          if (!runAllBatches) {
            setStaged(null);
            break;
          }
          transition("running");
        } else {
          setStaged(item);
          transition("done");
          setMessage(
            `已生成待审核项：${item.card_count} 张卡（尚未写入知识库）。` +
              (item.rejected_cards.length > 0
                ? `另有 ${item.rejected_cards.length} 张未通过校验已跳过。`
                : "") +
              "关闭本窗口后，在「治理」页点「通过并纳入」才会落盘。",
          );
          onApplied?.();
          return;
        }
      }

      transition("done");
      setMessage(
        `自动整理完成：共处理 ${totalBatches} 批，已直接入库 ${totalCards} 张知识卡` +
          (totalRejected > 0 ? `（跳过重复/不合规 ${totalRejected} 张）` : "") +
          "，AI 对话与写作可立即检索使用。",
      );
      const refreshed = await shell.knowledgeIngestPrepare().catch(() => null);
      if (refreshed) setPrepared(refreshed);
    } catch (e) {
      transition("error");
      setMessage(
        (totalBatches > 0 ? `已入库 ${totalBatches} 批（${totalCards} 张卡），后续中断：` : "") +
          String(e),
      );
    }
  };

  const sync = async () => {
    setConfirmAll(false);
    setSyncing(true);
    setSyncReport(null);
    setMessage("正在把 workspace/staging/kb/ 的暂存卡同步到知识库…");
    try {
      const report = await shell.knowledgeSyncToVault();
      setSyncReport(report);
      setMessage(report.ok ? report.note : report.note + "；冲突与错误项保留在暂存区，处理后重试。");
      if (report.created.length > 0) onApplied?.();
    } catch (e) {
      setMessage(String(e));
    } finally {
      setSyncing(false);
    }
  };

  const pendingReviewBatches = reviewItems.filter(
    (item) => item.status === "pending" && item.kind !== "consolidation",
  );
  const selectedFiles = prepared?.files ?? [];
  const queuedFiles = prepared?.candidates.filter((candidate) => candidate.status === "queued") ?? [];
  const pendingFiles =
    prepared?.candidates.filter((candidate) => candidate.status === "pending_review") ?? [];
  const pendingPaths = Array.from(
    new Set([
      ...pendingFiles.map((file) => file.relative_path),
      ...pendingReviewBatches.flatMap((item) => item.source_paths),
    ]),
  );
  const pendingCards = pendingReviewBatches.reduce((sum, item) => sum + item.card_count, 0);
  const batchLimit = prepared?.batch_limit ?? 5;

  return (
    <>
      <button
        type="button"
        data-testid="knowledge-ingest-button"
        onClick={() => {
          if (open) {
            if (!busy) setOpen(false);
          } else {
            openPanel();
          }
        }}
        className="inline-flex items-center gap-1 rounded-lg border border-outline-variant/60 px-3 py-1.5 text-[11.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
        data-hover-hint="让 AI 自动整理 raw/ 与 inbox/ 里的新资料并分类入库（默认免人工审阅，可随时停止）"
      >
        <Icon name="spark" className="w-[13px] h-[13px]" />
        <span>AI 整理入库</span>
      </button>
      {open ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20 p-4">
          <div
            data-testid="knowledge-ingest-panel"
            className="w-full max-w-xl max-h-[86vh] overflow-y-auto rounded-xl bg-surface p-4 shadow-xl ring-1 ring-outline-variant/40 space-y-3"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[14px] font-medium text-on-surface">
                  {autoApprove ? "AI 自动整理入库" : "整理材料（人工审阅模式）"}
                </p>
                <p className="text-[11px] text-outline">
                  {autoApprove
                    ? `每批 ${batchLimit} 份自动连续整理并直接写入知识库，支持随时停止。`
                    : `按修改时间从新到旧，每批最多 ${batchLimit} 份；待审核中的材料不会重复选入。`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!busy) setOpen(false);
                }}
                disabled={busy}
                className="rounded px-1 text-outline hover:text-on-surface disabled:opacity-35"
                aria-label="关闭整理材料"
                title={busy ? "整理中，完成后可关闭" : "关闭"}
              >
                ×
              </button>
            </div>

            {pendingReviewBatches.length > 0 ? (
              <div
                className="rounded-lg bg-amber-50/80 px-3 py-2 text-[10.5px] leading-relaxed text-amber-900"
                data-testid="ingest-pending-notice"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1">
                    已有 {pendingReviewBatches.length} 批历史待审核（{pendingPaths.length} 份材料，
                    {pendingCards} 张卡），不会重复整理。
                  </p>
                  <button
                    type="button"
                    disabled={batchApproving || busy}
                    onClick={() => void approveAllPending()}
                    className="shrink-0 rounded-full bg-primary px-2.5 py-0.5 text-[10.5px] text-on-primary disabled:opacity-50"
                    data-testid="ingest-approve-all-pending"
                  >
                    {batchApproving ? "入库中…" : `一键全部入库（${pendingReviewBatches.length} 批）`}
                  </button>
                </div>
                {pendingPaths.length > 0 ? (
                  <p className="mt-1 truncate mono text-[9.5px]" title={pendingPaths.join("、")}>
                    涉及：{pendingPaths.join("、")}
                  </p>
                ) : null}
              </div>
            ) : null}

            <label className="flex items-center gap-2 rounded-lg bg-surface-container-low/70 px-2.5 py-1.5 text-[11px] text-on-surface cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoApprove}
                disabled={busy}
                onChange={(e) => toggleAutoApprove(e.target.checked)}
                data-testid="ingest-auto-approve-toggle"
              />
              <span>
                <strong>自动直接入库（免人工逐批审阅）</strong>
                <span className="ml-1.5 text-outline">
                  仍过红线与去重校验，入库后会留审核记录
                </span>
              </span>
            </label>

            {prepared ? (
              <div
                className="rounded-lg bg-surface-container-low p-2.5 text-[11px] space-y-2"
                data-testid="ingest-queue"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[9.5px] text-primary">
                    本批 {selectedFiles.length} 份
                  </span>
                  <span className="rounded bg-surface-container px-1.5 py-0.5 text-[9.5px] text-on-surface-variant">
                    下一批 {queuedFiles.length} 份
                  </span>
                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[9.5px] text-amber-800">
                    待审核 {pendingPaths.length} 份
                  </span>
                  {prepared.skipped_processed > 0 ? (
                    <span className="rounded bg-surface-container px-1.5 py-0.5 text-[9.5px] text-outline">
                      已处理跳过 {prepared.skipped_processed} 份
                    </span>
                  ) : null}
                </div>
                <div>
                  <p className="mb-1 text-[10px] text-outline">本批将交给模型整理：</p>
                  <ul
                    className="max-h-28 overflow-y-auto space-y-0.5"
                    data-testid="ingest-batch-files"
                  >
                    {selectedFiles.map((file) => (
                      <li
                        key={file.relative_path}
                        className="flex items-baseline gap-1.5"
                        title={file.relative_path}
                      >
                        <span className="min-w-0 flex-1 truncate text-on-surface">
                          {file.relative_path}
                        </span>
                        <span className="mono flex-none text-[9.5px] text-outline">{file.chars} 字</span>
                      </li>
                    ))}
                  </ul>
                </div>
                {queuedFiles.length > 0 ? (
                  <div>
                    <p className="mb-1 text-[10px] text-outline">
                      下一批（本批审核后继续，共 {queuedFiles.length} 份）：
                    </p>
                    <ul
                      className="max-h-20 overflow-y-auto space-y-0.5"
                      data-testid="ingest-queued-files"
                    >
                      {queuedFiles.slice(0, 20).map((file) => (
                        <li
                          key={file.relative_path}
                          className="truncate text-on-surface-variant"
                          title={file.relative_path}
                        >
                          {file.relative_path} · {fileSizeText(file.bytes)}
                        </li>
                      ))}
                      {queuedFiles.length > 20 ? (
                        <li className="text-outline">另有 {queuedFiles.length - 20} 份…</li>
                      ) : null}
                    </ul>
                  </div>
                ) : null}
                {pendingPaths.length > 0 ? (
                  <div>
                    <p className="mb-1 text-[10px] text-amber-800">
                      待审核材料（不会重复整理，共 {pendingPaths.length} 份）：
                    </p>
                    <ul
                      className="max-h-20 overflow-y-auto space-y-0.5"
                      data-testid="ingest-pending-files"
                    >
                      {pendingPaths.slice(0, 20).map((path) => (
                        <li key={path} className="truncate text-amber-900/80" title={path}>
                          {path}
                        </li>
                      ))}
                      {pendingPaths.length > 20 ? (
                        <li className="text-outline">另有 {pendingPaths.length - 20} 份…</li>
                      ) : null}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}

            <p className="text-[11.5px] text-on-surface-variant" role="status">
              {message || "准备就绪。"}
            </p>

            {staged ? (
              <div
                data-testid="knowledge-ingest-report"
                className="rounded-lg bg-surface-container-low p-2.5 text-[11.5px] space-y-1"
              >
                <p>
                  待审核 {staged.card_count} 张；尚未写入知识库。关闭本窗口后到下方「必须人工」点「通过并纳入」。
                </p>
                {staged.cards.map((card) => (
                  <p key={card.relative_path} className="truncate text-on-surface-variant">
                    ◦ {card.title} · {card.relative_path}
                  </p>
                ))}
                {staged.rejected_cards.slice(0, 5).map((rejected) => (
                  <p key={rejected.relative_path} className="text-error">
                    × 跳过 {rejected.relative_path}：{rejected.reason}
                  </p>
                ))}
                {staged.parse_error ? <p className="text-error">× {staged.parse_error}</p> : null}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-2">
              {phase === "done" ? (
                <button
                  type="button"
                  data-testid="knowledge-ingest-close-review"
                  onClick={() => setOpen(false)}
                  className="px-3 py-1 rounded-full bg-primary text-on-primary text-[11.5px]"
                >
                  {autoCommittedCount > 0 ? "完成关闭" : "关闭并去审核"}
                </button>
              ) : (
                <>
                  {busy ? (
                    <button
                      type="button"
                      onClick={() => {
                        stopRef.current = true;
                        setMessage("正在停止整理…");
                      }}
                      className="px-3 py-1 rounded-full bg-error/15 text-error text-[11.5px]"
                    >
                      停止
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void prepare()}
                    disabled={busy}
                    className="px-3 py-1 rounded-full bg-surface-container text-on-surface text-[11.5px] disabled:opacity-50"
                  >
                    {phase === "preparing" ? "扫描中…" : "重新扫描"}
                  </button>
                  {autoApprove && queuedFiles.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => void run(false)}
                      disabled={!prepared || prepared.files.length === 0 || busy || phase !== "idle"}
                      className="px-3 py-1 rounded-full bg-surface-container text-on-surface text-[11.5px] disabled:opacity-50"
                    >
                      只整理本批（{selectedFiles.length} 份）
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void run(autoApprove)}
                    disabled={!prepared || prepared.files.length === 0 || busy || phase !== "idle"}
                    className="px-3 py-1 rounded-full bg-primary text-on-primary text-[11.5px] disabled:opacity-50"
                    data-testid="knowledge-ingest-run-all"
                  >
                    {phase === "running" || phase === "applying"
                      ? "自动整理中…"
                      : autoApprove
                        ? queuedFiles.length > 0
                          ? `一键整理全部（${selectedFiles.length + queuedFiles.length} 份）`
                          : "一键整理并直接入库"
                        : "开始整理（送审）"}
                  </button>
                </>
              )}
            </div>

            {syncReport ? (
              <div
                data-testid="knowledge-sync-report"
                className="rounded-lg bg-surface-container-low p-2.5 text-[11.5px] space-y-1"
              >
                {syncReport.created.map((card) => (
                  <p key={card.relative_path} className="truncate text-on-surface-variant">
                    ◦ 已落库 {card.title} · {card.relative_path}
                  </p>
                ))}
                {syncReport.conflicts.slice(0, 5).map((conflict) => (
                  <p key={"c-" + conflict.relative_path} className="text-error">
                    × 冲突 {conflict.relative_path}：{conflict.reason}
                  </p>
                ))}
                {syncReport.errors.slice(0, 5).map((error) => (
                  <p key={"e-" + error.relative_path} className="text-error">
                    × 失败 {error.relative_path}：{error.reason}
                  </p>
                ))}
                {syncReport.created.length === 0 &&
                syncReport.conflicts.length === 0 &&
                syncReport.errors.length === 0 ? (
                  <p className="text-outline">暂存区没有待同步卡片。</p>
                ) : null}
              </div>
            ) : null}

            <details className="rounded-lg bg-surface-container-low px-2.5 py-1.5 text-[10.5px] text-on-surface-variant">
              <summary className="cursor-pointer">暂存区同步（可选）</summary>
              <div className="mt-1.5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="knowledge-sync-button"
                  data-hover-hint="把暂存区全部卡片写入知识库；需要再点一次确认。冲突不覆盖"
                  onClick={() => {
                    if (!confirmAll) {
                      setConfirmAll(true);
                      setMessage("确认把暂存区全部卡片写入知识库？再点一次「确认全部入库」。");
                      return;
                    }
                    void sync();
                  }}
                  disabled={syncing}
                  className="px-3 py-1 rounded-full bg-surface-container text-on-surface text-[11.5px] disabled:opacity-50"
                >
                  {syncing ? "正在同步…" : confirmAll ? "确认全部入库" : "全部入库"}
                </button>
              </div>
            </details>
          </div>
        </div>
      ) : null}
    </>
  );
}
