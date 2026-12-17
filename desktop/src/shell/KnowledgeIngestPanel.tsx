import { useEffect, useRef, useState } from "react";

import { host, shell, type KnowledgeSyncReport } from "../api";
import {
  TERMINAL_STATES,
  type KnowledgeIngestPrepare,
  type KnowledgeReviewItem,
} from "../types";
import { Icon } from "../components/Icon";

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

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
  const [message, setMessage] = useState("");
  const phaseRef = useRef<Phase>("idle");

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

  const run = async () => {
    if (phaseRef.current !== "idle") return;
    transition("running");
    setStaged(null);
    setSyncReport(null);
    setConfirmAll(false);
    setMessage("正在准备整理任务…");
    try {
      const prep = prepared ?? (await shell.knowledgeIngestPrepare());
      if (prep.files.length === 0) {
        throw new Error("当前没有可整理的材料。");
      }
      const workspace = await shell.prepareWorkspaceDir();
      if (!workspace.ok || !workspace.workspace_dir) {
        throw new Error(workspace.error || "宿主未返回可用工作目录。");
      }
      const receipt = await host.submitTask({
        promptText: prep.prompt,
        intent: "knowledge_ingest",
        workspaceDir: workspace.workspace_dir,
        // OD-ARCH-144：红线扫描只针对 inbox 原文；建卡规范本身含边界用词。
        userInputText: prep.user_input_text,
      });
      let status = await host.taskStatus(receipt.omni_task_id);
      // 真实材料可能让模型整理超过 3 分钟；这里不再按 180 秒误报「未完成」。
      // 不自动取消任务；15 分钟仍非终态时如实提示，用户可关闭面板后稍后重试。
      for (let i = 0; i < 900 && !TERMINAL_STATES.includes(status.status); i += 1) {
        await sleep(1000);
        status = await host.taskStatus(receipt.omni_task_id);
        if (i % 10 === 0) {
          setMessage(`模型正在整理 ${prep.files.length} 份材料…已等待 ${i + 1} 秒（不会自动取消）`);
        }
      }
      if (status.status !== "succeeded") {
        throw new Error(
          `整理任务仍未完成：${status.status}${status.note ? " · " + status.note : ""}` +
            (TERMINAL_STATES.includes(status.status)
              ? ""
              : "；已等待 900 秒，任务没有自动取消，可关闭面板后稍后再试。"),
        );
      }
      const result = await host.taskResult(receipt.omni_task_id);
      if (!result.content.trim()) {
        throw new Error("模型没有返回整理结果。");
      }
      transition("applying");
      setMessage("正在校验并送入待审核队列…");
      // OD-KB-201 S3：apply 前必须先出审核卡；这里只暂存，不写知识库。
      const item = await shell.knowledgeReviewStage(
        result.content,
        prep.files.map((file) => file.relative_path),
      );
      setStaged(item);
      transition("done");
      setMessage(
        `已生成待审核项：${item.card_count} 张卡（尚未写入知识库）。` +
          (item.rejected_cards.length > 0
            ? `另有 ${item.rejected_cards.length} 张未通过校验已跳过。`
            : "") +
          "关闭本窗口后，在下方「必须人工」点「通过并纳入」才会落盘。",
      );
      onApplied?.();
    } catch (e) {
      transition("error");
      setMessage(String(e));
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
        data-hover-hint="把 inbox/ 与 raw/ 里的可读文本按新到旧整理成知识卡；未经审核不落盘"
      >
        <Icon name="spark" className="w-[13px] h-[13px]" />
        <span>整理材料</span>
      </button>
      {open ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20 p-4">
          <div
            data-testid="knowledge-ingest-panel"
            className="w-full max-w-xl max-h-[86vh] overflow-y-auto rounded-xl bg-surface p-4 shadow-xl ring-1 ring-outline-variant/40 space-y-3"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[14px] font-medium text-on-surface">整理材料</p>
                <p className="text-[11px] text-outline">
                  按修改时间从新到旧，每批最多 {batchLimit} 份；待审核中的材料不会重复选入。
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
                <p>
                  已有 {pendingReviewBatches.length} 批待审核（{pendingPaths.length} 份材料，
                  {pendingCards} 张卡）。这些材料不会重复进入本批；请先在下方「必须人工」逐批点「通过并纳入」。
                </p>
                {pendingPaths.length > 0 ? (
                  <p className="mt-1 truncate mono text-[9.5px]" title={pendingPaths.join("、")}>
                    涉及：{pendingPaths.join("、")}
                  </p>
                ) : null}
              </div>
            ) : null}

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
                  关闭并去审核
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void prepare()}
                    disabled={busy}
                    className="px-3 py-1 rounded-full bg-surface-container text-on-surface text-[11.5px] disabled:opacity-50"
                  >
                    {phase === "preparing" ? "扫描中…" : "重新扫描"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void run()}
                    disabled={!prepared || prepared.files.length === 0 || busy || phase !== "idle"}
                    className="px-3 py-1 rounded-full bg-primary text-on-primary text-[11.5px] disabled:opacity-50"
                  >
                    {phase === "running" || phase === "applying" ? "整理中…" : "开始整理"}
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
