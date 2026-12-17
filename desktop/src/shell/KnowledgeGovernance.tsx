import { useEffect, useMemo, useRef, useState } from "react";

import { shell } from "../api";
import { Icon } from "../components/Icon";
import type {
  KnowledgeReviewItem,
  WikiConsolidationFailureSummary,
} from "../types";
import { formatHistoryTime, riskTone } from "../knowledgeWikiView";
import { requestKnowledgeFocus } from "../knowledgeNavigation";
import type { ManualItem, GovernanceWork } from "../knowledgeGovernanceView";
import type { KnowledgeConflict } from "./knowledgeHub";
import { ConfirmDialog } from "./ConfirmDialog";

type Decision = "approve" | "request_changes" | "reject";
type ConflictDecision = "resolved" | "deferred" | "needs_more";

type PendingConfirm = {
  title: string;
  description: string;
  confirmLabel: string;
  action: () => void;
};

function timeText(seconds: number | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "暂无";
  return new Date(seconds * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function kindLabel(item: ManualItem): string {
  if (item.kind === "consolidation") return item.risk === "critical" ? "严重整合" : "整合审核";
  if (item.kind === "cards") return "卡片审核";
  if (item.kind === "conflict") return "冲突";
  return "失败批次";
}

function decisionLabel(kind: ManualItem["kind"], decision: Decision): string {
  if (decision === "request_changes") return "标记需要修改";
  if (decision === "reject") return "驳回";
  return kind === "consolidation" ? "通过并执行操作" : "通过并纳入";
}

export function KnowledgeGovernance({
  work,
  items,
  conflicts,
  failures,
  stagingCount,
  busy,
  error,
  message,
  dataError,
  reviewBroken,
  onDecide,
  onBatchDecide,
  onResolveConflict,
  onRefresh,
  onOpenStaging,
  onNavigateKnowledge,
  onLocateKnowledge,
}: {
  work: GovernanceWork;
  items: KnowledgeReviewItem[];
  conflicts: KnowledgeConflict[];
  failures: WikiConsolidationFailureSummary | null;
  stagingCount: number;
  busy: boolean;
  error: string | null;
  message: string | null;
  dataError: string | null;
  reviewBroken: number;
  onDecide: (id: string, decision: Decision) => Promise<void>;
  onBatchDecide: (ids: string[], decision: "approve" | "reject") => Promise<void>;
  onResolveConflict: (subject: string, decision: ConflictDecision) => Promise<void>;
  onRefresh: () => void;
  onOpenStaging: () => void;
  onNavigateKnowledge?: () => void;
  onLocateKnowledge: (relativePath: string) => void;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [quotes, setQuotes] = useState<Record<string, string>>({});
  const [viewableOpen, setViewableOpen] = useState(false);
  const [autoOpen, setAutoOpen] = useState(true);
  const [batchSelected, setBatchSelected] = useState<string[]>([]);
  const [batchDetailOpen, setBatchDetailOpen] = useState(false);
  const manualQueueRef = useRef<HTMLElement | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);
  const viewableRef = useRef<HTMLElement | null>(null);
  const autoRef = useRef<HTMLElement | null>(null);

  const manual = work.manual;
  const selected = manual.find((item) => item.id === selectedKey) ?? null;
  const selectedReview =
    selected && (selected.kind === "cards" || selected.kind === "consolidation")
      ? items.find((item) => item.id === selected.id) ?? null
      : null;
  const selectedConflict =
    selected?.kind === "conflict"
      ? conflicts.find((item) => item.key === selected.id) ?? null
      : null;
  const selectedFailureBatch =
    selected?.kind === "failure"
      ? failures?.latest.find((batch) => `failure:${batch.batch_id}` === selected.id) ?? null
      : null;
  const operations = selected ? selected.operations : [];
  const batchCandidates = useMemo(
    () => manual.filter((item) => item.kind === "consolidation" && item.risk !== "critical"),
    [manual],
  );
  const batchCandidateIds = batchCandidates.map((item) => item.id).join("|");

  useEffect(() => {
    if (selectedKey && manual.some((item) => item.id === selectedKey)) return;
    setSelectedKey(manual[0]?.id ?? null);
  }, [manual, selectedKey]);

  useEffect(() => {
    setBatchDetailOpen(false);
  }, [selectedKey]);

  useEffect(() => {
    const allowed = new Set(batchCandidates.map((item) => item.id));
    setBatchSelected((current) => {
      const next = current.filter((id) => allowed.has(id));
      return next.length === current.length ? current : next;
    });
    // 候选集合由 id 列表决定；manual 数组每次刷新都会换引用。
  }, [batchCandidateIds]);

  useEffect(() => {
    if (!selectedReview) return;
    const readable = selectedReview.source_paths.filter((path) => /\.(md|markdown|txt)$/i.test(path));
    if (readable.length === 0) return;
    let cancelled = false;
    void Promise.all(
      readable.map(async (path) => {
        try {
          const note = await shell.knowledgeVaultReadNote(path);
          const body = note.content.replace(/^---[\s\S]*?---\s*/, "").trim();
          return [path, body.slice(0, 260)] as const;
        } catch (cause) {
          return [path, `无法读取：${cause instanceof Error ? cause.message : String(cause)}`] as const;
        }
      }),
    ).then((rows) => {
      if (!cancelled) setQuotes((current) => ({ ...current, ...Object.fromEntries(rows) }));
    });
    return () => {
      cancelled = true;
    };
  }, [selectedReview]);

  const runDecision = async (id: string, decision: Decision) => {
    if (busyAction) return;
    setBusyAction(`${id}:${decision}`);
    try {
      await onDecide(id, decision);
    } finally {
      setBusyAction(null);
    }
  };

  const runConflict = async (subject: string, decision: ConflictDecision) => {
    if (busyAction) return;
    setBusyAction(`${subject}:${decision}`);
    try {
      await onResolveConflict(subject, decision);
    } finally {
      setBusyAction(null);
    }
  };

  const requestDecision = (decision: Decision) => {
    if (!selected || !selectedReview) return;
    const label = decisionLabel(selected.kind, decision);
    if (selected.kind === "consolidation" && selected.risk === "critical") {
      setConfirm({
        title: `确认${label}严重整合操作？`,
        description:
          `${selected.subject || selected.title} 包含 critical 变更。确认后会立即在宿主内执行，` +
          "取消不会写库，队列保持不变。",
        confirmLabel: label,
        action: () => void runDecision(selected.id, decision),
      });
      return;
    }
    void runDecision(selected.id, decision);
  };

  const toggleBatch = (id: string) => {
    setBatchSelected((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const requestBatch = (decision: "approve" | "reject") => {
    const ids = batchSelected.filter((id) => batchCandidates.some((item) => item.id === id));
    if (ids.length === 0) return;
    setConfirm({
      title: `批量${decision === "approve" ? "通过" : "驳回"} ${ids.length} 个整合审核项？`,
      description: "只处理非严重整合项，严重项不进入批量。确认后逐项写入，结果会刷新队列。",
      confirmLabel: `确认${decision === "approve" ? "通过" : "驳回"}`,
      action: () => {
        void (async () => {
          if (busyAction) return;
          setBusyAction("batch");
          try {
            await onBatchDecide(ids, decision);
            setBatchSelected([]);
          } finally {
            setBusyAction(null);
          }
        })();
      },
    });
  };

  const locate = () => {
    if (!selected?.subject) return;
    requestKnowledgeFocus(selected.subject);
    onNavigateKnowledge?.();
    onLocateKnowledge(selected.subject);
  };

  const reviewBusy = busy || Boolean(busyAction);

  return (
    <section className="flex-1 min-h-0 overflow-y-auto pb-2" data-testid="knowledge-governance">
      <header className="border-b border-[color:var(--od-neu-line)] pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[18px] font-semibold tracking-tight text-[color:var(--od-neu-ink)]">治理</h2>
          <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">Governance</span>
          <span className="rounded-full bg-[color:var(--od-neu-sunken)] px-2.5 py-0.5 text-[10px] text-[color:var(--od-neu-ink-3)]">
            信息展示 ≠ 人工待办，只有必须人工计入徽标
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="rounded-lg border border-[color:var(--od-neu-line-strong)] px-2.5 py-1 text-[10.5px] text-[color:var(--od-neu-ink-2)] hover:border-primary hover:text-primary"
              onClick={onOpenStaging}
              data-testid="governance-open-staging"
            >
              暂存卡 {stagingCount}
            </button>
            <button
              type="button"
              className="rounded-lg border border-[color:var(--od-neu-line-strong)] px-2.5 py-1 text-[10.5px] text-[color:var(--od-neu-ink-2)] hover:border-primary hover:text-primary disabled:opacity-45"
              onClick={onRefresh}
              disabled={reviewBusy}
              data-testid="governance-refresh"
            >
              {reviewBusy ? "刷新中…" : "刷新"}
            </button>
          </div>
        </div>

        {error ? (
          <p className="mt-2 rounded-lg bg-error-container/60 px-3 py-2 text-[11px] text-on-error-container" role="alert">
            {error}
          </p>
        ) : null}
        {dataError ? (
          <p className="mt-2 rounded-lg bg-surface-container-low px-3 py-2 text-[10.5px] text-on-surface-variant" role="status">
            部分治理数据未读取完整：{dataError}
          </p>
        ) : null}
        {reviewBroken > 0 ? (
          <p className="mt-2 text-[10.5px] text-amber-700">另有 {reviewBroken} 条审核记录损坏，已跳过。</p>
        ) : null}
        {message ? (
          <p className="mt-2 rounded-lg bg-[color:var(--od-neu-accent-soft)] px-3 py-2 text-[10.5px] text-[color:var(--od-neu-accent-ink)]" role="status">
            {message}
          </p>
        ) : null}

        <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-3" data-testid="governance-counts">
          <button
            type="button"
            onClick={() => {
              if (manual[0]) setSelectedKey(manual[0].id);
              manualQueueRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }}
            className="flex items-center gap-2.5 rounded-xl bg-[color:var(--od-neu-surface)] px-3 py-2.5 text-left shadow-[var(--od-neu-raise-1)] transition-colors hover:bg-[color:var(--od-neu-sunken)]/70"
            data-testid="governance-count-manual-card"
          >
            <span className="flex h-7 min-w-7 items-center justify-center rounded-full bg-amber-100 px-2 mono text-[11px] font-semibold text-amber-800" data-testid="governance-count-manual">
              {manual.length}
            </span>
            <span className="min-w-0">
              <span className="block text-[11.5px] font-semibold text-[color:var(--od-neu-ink)]">必须人工</span>
              <span className="block truncate text-[9.5px] text-[color:var(--od-neu-ink-3)]">审核、冲突与失败批次</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setViewableOpen(true);
              viewableRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }}
            className="flex items-center gap-2.5 rounded-xl bg-[color:var(--od-neu-surface)] px-3 py-2.5 text-left shadow-[var(--od-neu-raise-1)] transition-colors hover:bg-[color:var(--od-neu-sunken)]/70"
            data-testid="governance-count-viewable-card"
          >
            <span className="mono text-[13px] text-[color:var(--od-neu-ink-3)]" data-testid="governance-count-viewable">
              {work.viewable.length}
            </span>
            <span className="min-w-0">
              <span className="block text-[11.5px] text-[color:var(--od-neu-ink)]">可查看无需处理</span>
              <span className="block truncate text-[9.5px] text-[color:var(--od-neu-ink-3)]">信息展示 ≠ 待办</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setAutoOpen(true);
              autoRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }}
            className="flex items-center gap-2.5 rounded-xl bg-[color:var(--od-neu-surface)] px-3 py-2.5 text-left shadow-[var(--od-neu-raise-1)] transition-colors hover:bg-[color:var(--od-neu-sunken)]/70"
            data-testid="governance-count-auto-card"
          >
            <span className="mono text-[13px] text-[color:var(--od-neu-ink-3)]" data-testid="governance-count-auto">
              {work.auto.length}
            </span>
            <span className="min-w-0">
              <span className="block text-[11.5px] text-[color:var(--od-neu-ink)]">系统已自动处理</span>
              <span className="block truncate text-[9.5px] text-[color:var(--od-neu-ink-3)]">写入与治理记录，只读</span>
            </span>
          </button>
        </div>
      </header>

      {batchCandidates.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-[color:var(--od-neu-surface)] px-3 py-2 shadow-[var(--od-neu-raise-1)]" data-testid="governance-batch-bar">
          <span className="text-[10.5px] text-[color:var(--od-neu-ink-2)]">
            已选非严重整合项 <span className="mono text-primary">{batchSelected.length}</span> / {batchCandidates.length}
          </span>
          <span className="mono text-[9px] text-[color:var(--od-neu-ink-3)]">严重项只能逐项确认</span>
          <button
            type="button"
            className="ml-auto rounded-lg border border-[color:var(--od-neu-line-strong)] px-2.5 py-1 text-[10.5px] text-[color:var(--od-neu-ink-2)] hover:border-primary hover:text-primary disabled:opacity-45"
            onClick={() => requestBatch("approve")}
            disabled={batchSelected.length === 0 || reviewBusy}
            data-testid="governance-batch-approve"
          >
            批量通过
          </button>
          <button
            type="button"
            className="rounded-lg px-2.5 py-1 text-[10.5px] text-[color:var(--od-neu-ink-2)] hover:bg-[color:var(--od-neu-sunken)] disabled:opacity-45"
            onClick={() => requestBatch("reject")}
            disabled={batchSelected.length === 0 || reviewBusy}
            data-testid="governance-batch-reject"
          >
            批量驳回
          </button>
        </div>
      ) : null}

      <div className="mt-2.5 grid gap-2.5 lg:h-[min(62vh,560px)] lg:grid-cols-[minmax(280px,360px)_minmax(0,1fr)]">
        <aside ref={manualQueueRef} className="flex min-h-0 flex-col overflow-hidden rounded-[20px] bg-[color:var(--od-neu-surface)] shadow-[var(--od-neu-raise-1)]" data-testid="governance-manual-queue">
          <div className="flex items-baseline gap-2 border-b border-[color:var(--od-neu-line)] px-3.5 py-2.5">
            <h3 className="text-[12px] font-semibold text-[color:var(--od-neu-ink)]">必须人工</h3>
            <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">严重 → 冲突 → 失败 → 常规</span>
            <span className="hidden text-[9.5px] text-[color:var(--od-neu-ink-3)] sm:inline">点击条目查看详情</span>
            <span className="ml-auto mono text-[10px] text-amber-800">{manual.length}</span>
          </div>
          {manual.length === 0 ? (
            <div className="flex flex-1 items-center justify-center px-5 text-center text-[12px] text-[color:var(--od-neu-ink-3)]" data-testid="governance-empty-manual">
              没有需要人工处理的事项
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto" data-testid="governance-manual-list">
              {manual.map((item) => {
                const active = selected?.id === item.id;
                const canBatch = item.kind === "consolidation" && item.risk !== "critical";
                return (
                  <div
                    key={item.id}
                    className={
                      "flex items-stretch border-b border-[color:var(--od-neu-line)] transition-colors " +
                      (active ? "bg-[color:var(--od-neu-accent-soft)]/55" : "hover:bg-[color:var(--od-neu-sunken)]/55")
                    }
                  >
                    {canBatch ? (
                      <label className="flex flex-none items-start pl-2.5 pt-3.5">
                        <input
                          type="checkbox"
                          className="h-3 w-3 accent-[color:var(--od-neu-accent)]"
                          checked={batchSelected.includes(item.id)}
                          onChange={() => toggleBatch(item.id)}
                          aria-label={`选择非严重整合项 ${item.id}`}
                          data-testid="governance-batch-select"
                          data-id={item.id}
                        />
                      </label>
                    ) : null}
                    <button
                      type="button"
                      className="min-w-0 flex-1 px-3 py-2.5 text-left"
                      onClick={() => {
                        setSelectedKey(item.id);
                        window.requestAnimationFrame(() => {
                          detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                        });
                      }}
                      aria-current={active ? "true" : undefined}
                      data-testid="governance-item"
                      data-id={item.id}
                    >
                      <span className="flex items-center gap-1.5">
                        <span
                          className={
                            "flex-none rounded px-1.5 py-0.5 mono text-[9px] " +
                            (item.kind === "conflict"
                              ? "bg-error-container text-on-error-container"
                              : item.kind === "failure"
                                ? "bg-amber-100 text-amber-800"
                                : item.kind === "consolidation"
                                  ? riskTone(item.risk).className
                                  : "bg-primary/10 text-primary")
                          }
                        >
                          {kindLabel(item)}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-[color:var(--od-neu-ink)]">{item.title}</span>
                        <span className="mono flex-none text-[9px] text-[color:var(--od-neu-ink-3)]">{timeText(item.createdAt)}</span>
                      </span>
                      <span className="mt-1 block truncate text-[10px] text-[color:var(--od-neu-ink-3)]">{item.reason}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </aside>

        <div ref={detailRef} className="flex min-h-0 flex-col overflow-hidden rounded-[20px] bg-[color:var(--od-neu-surface)] shadow-[var(--od-neu-raise-1)]" data-testid="governance-detail">
          {selected ? (
            <>
              <div className="flex-none border-b border-[color:var(--od-neu-line)] px-4 py-3">
                <div className="flex items-center gap-2">
                  <span
                    className={
                      "flex-none rounded px-1.5 py-0.5 mono text-[9px] " +
                      (selected.kind === "conflict"
                        ? "bg-error-container text-on-error-container"
                        : selected.kind === "failure"
                          ? "bg-amber-100 text-amber-800"
                          : selected.kind === "consolidation"
                            ? riskTone(selected.risk).className
                            : "bg-primary/10 text-primary")
                    }
                  >
                    {kindLabel(selected)}
                  </span>
                  <h3 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-[color:var(--od-neu-ink)]">{selected.title}</h3>
                  <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">{selected.createdAt ? timeText(selected.createdAt) : ""}</span>
                </div>
                <p className="mt-1 text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">{selected.reason}</p>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-testid="governance-detail-body">
                {selected.kind === "consolidation" ? (
                  <>
                    {selectedReview?.parse_error ? (
                      <p className="mb-2 text-[11px] text-error">摘要解析失败：{selectedReview.parse_error}</p>
                    ) : null}
                    <p className="mb-1.5 mono text-[9.5px] tracking-wider text-[color:var(--od-neu-ink-3)]">
                      整合操作 · {operations.length} 项 · 批次 {selectedReview?.batch_id || "未标"}
                    </p>
                    {operations.length === 0 ? (
                      <p className="text-[11px] text-[color:var(--od-neu-ink-3)]">审核摘要里没有可展示的操作。</p>
                    ) : (
                      <div className="overflow-x-auto rounded-xl bg-[color:var(--od-neu-sunken)] p-1.5">
                        <table className="w-full min-w-[680px] border-collapse text-left" data-testid="governance-op-table">
                          <thead>
                            <tr className="mono text-[9px] text-[color:var(--od-neu-ink-3)]">
                              <th className="px-2 py-1.5 font-medium">op</th>
                              <th className="px-2 py-1.5 font-medium">risk</th>
                              <th className="px-2 py-1.5 font-medium">target</th>
                              <th className="px-2 py-1.5 font-medium">content</th>
                              <th className="px-2 py-1.5 font-medium">reason</th>
                              <th className="px-2 py-1.5 font-medium">replaces</th>
                            </tr>
                          </thead>
                          <tbody>
                            {operations.map((operation) => (
                              <tr key={`${operation.op_id}-${operation.target}`} className="border-t border-[color:var(--od-neu-line)] align-top">
                                <td className="px-2 py-2 mono text-[9.5px] text-[color:var(--od-neu-ink-2)]">
                                  <span className="block">{operation.op || "未标操作"}</span>
                                  <span className="block text-[8.5px] text-[color:var(--od-neu-ink-3)]">{operation.op_id}</span>
                                </td>
                                <td className="px-2 py-2">
                                  <span className={`inline-block rounded px-1.5 py-0.5 mono text-[9px] ${riskTone(operation.risk).className}`}>
                                    {riskTone(operation.risk).label}
                                  </span>
                                </td>
                                <td className="px-2 py-2 mono text-[9.5px] text-primary break-all">{operation.target || "未标目标"}</td>
                                <td className="max-w-[240px] px-2 py-2">
                                  {operation.content ? (
                                    <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-white/80 px-2 py-1.5 mono text-[9.5px] leading-relaxed text-[color:var(--od-neu-ink-2)]">
                                      {operation.content}
                                    </pre>
                                  ) : (
                                    <span className="text-[10px] text-[color:var(--od-neu-ink-3)]">—</span>
                                  )}
                                </td>
                                <td className="px-2 py-2 text-[10px] leading-relaxed text-[color:var(--od-neu-ink-2)]">{operation.reason || "未提供原因"}</td>
                                <td className="px-2 py-2 mono text-[9px] text-[color:var(--od-neu-ink-3)] break-all">{operation.replaces || "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {selected.sourcePaths.length > 0 ? (
                      <div className="mt-3 space-y-1.5">
                        <p className="mono text-[9.5px] tracking-wider text-[color:var(--od-neu-ink-3)]">来源摘录</p>
                        {selected.sourcePaths.map((path) => (
                          <div key={path} className="rounded-lg border-l-2 border-primary-container bg-white/70 px-2.5 py-1.5">
                            <p className="mono text-[9.5px] text-primary break-all">{path}</p>
                            <p className="mt-0.5 text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-2)]" data-testid="governance-source-quote">
                              {quotes[path] || "原文引用待读取（附件需在资产页打开）。"}
                            </p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </>
                ) : null}

                {selected.kind === "cards" && selectedReview ? (
                  <div data-testid="governance-card-detail">
                    {selectedReview.parse_error ? (
                      <p className="mb-2 text-[11px] text-error">解析失败：{selectedReview.parse_error}</p>
                    ) : null}
                    {selectedReview.rejected_cards.length > 0 || selectedReview.warnings.length > 0 ? (
                      <div className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-[10.5px] leading-relaxed text-amber-900">
                        {selectedReview.rejected_cards.length > 0 ? (
                          <p>已跳过 {selectedReview.rejected_cards.length} 张未通过宿主校验的卡片（不落盘）。</p>
                        ) : null}
                        {selectedReview.rejected_cards.slice(0, 6).map((rejected) => (
                          <p key={rejected.relative_path} className="break-all">× {rejected.relative_path}：{rejected.reason}</p>
                        ))}
                        {selectedReview.warnings.slice(0, 6).map((warning) => (
                          <p key={warning} className="break-all">× {warning}</p>
                        ))}
                      </div>
                    ) : null}
                    {selectedReview.cards.map((card) => (
                      <div key={card.relative_path} className="mb-3 rounded-xl bg-white/85 px-3.5 py-3 shadow-[0_8px_20px_-18px_rgba(15,23,42,0.35)]">
                        <p className="text-[12px] font-semibold text-[color:var(--od-neu-ink)]">{card.title}</p>
                        <p className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)] break-all">{card.relative_path}</p>
                        <pre className="mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap break-words mono text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-2)]">
                          {card.content}
                        </pre>
                        {card.sources.map((source) => (
                          <div key={source} className="mt-1.5 rounded-lg border-l-2 border-primary-container bg-white/80 px-2.5 py-1.5">
                            <p className="mono text-[9.5px] text-primary break-all">{source}</p>
                            <p className="mt-0.5 text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-2)]" data-testid="governance-source-quote">
                              {quotes[source] || "原文引用待读取（附件需在资产页打开）。"}
                            </p>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                ) : null}

                {selectedConflict ? (
                  <div className="space-y-2" data-testid="governance-conflict-detail">
                    {selectedConflict.left ? (
                      <div className="rounded-xl border-l-2 border-primary/60 bg-white/85 px-3 py-2.5 text-[11px] text-[color:var(--od-neu-ink-2)] break-all">
                        来源 A：{selectedConflict.left}
                      </div>
                    ) : null}
                    {selectedConflict.right ? (
                      <div className="rounded-xl border-l-2 border-error/50 bg-white/85 px-3 py-2.5 text-[11px] text-[color:var(--od-neu-ink-2)] break-all">
                        来源 B：{selectedConflict.right}
                      </div>
                    ) : null}
                    <p className="text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">{selectedConflict.detail}</p>
                  </div>
                ) : null}

                {selected.kind === "failure" ? (
                  <div className="space-y-2" data-testid="governance-failure-detail">
                    <p className="text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-2)]">
                      {selectedFailureBatch
                        ? `${selectedFailureBatch.failed} 项失败 · 创建于 ${formatHistoryTime(selectedFailureBatch.created_at)}`
                        : selected.detail}
                    </p>
                    <button
                      type="button"
                      className="rounded-lg border border-[color:var(--od-neu-line-strong)] px-2.5 py-1 text-[10.5px] text-[color:var(--od-neu-ink-2)] hover:border-primary hover:text-primary"
                      onClick={() => setBatchDetailOpen((current) => !current)}
                      data-testid="governance-open-batch"
                    >
                      {batchDetailOpen ? "收起批次" : "查看批次"}
                    </button>
                    {batchDetailOpen && selectedFailureBatch ? (
                      <div className="overflow-x-auto rounded-xl bg-[color:var(--od-neu-sunken)] p-1.5" data-testid="governance-batch-detail">
                        <table className="w-full min-w-[520px] border-collapse text-left">
                          <thead>
                            <tr className="mono text-[9px] text-[color:var(--od-neu-ink-3)]">
                              <th className="px-2 py-1.5 font-medium">op_id</th>
                              <th className="px-2 py-1.5 font-medium">target</th>
                              <th className="px-2 py-1.5 font-medium">reason</th>
                            </tr>
                          </thead>
                          <tbody>
                            {selectedFailureBatch.failures.map((failure) => (
                              <tr key={`${failure.op_id}-${failure.target}`} className="border-t border-[color:var(--od-neu-line)] align-top">
                                <td className="px-2 py-2 mono text-[9.5px] text-[color:var(--od-neu-ink-2)]">{failure.op_id}</td>
                                <td className="px-2 py-2 mono text-[9.5px] text-primary break-all">{failure.target}</td>
                                <td className="px-2 py-2 text-[10px] leading-relaxed text-[color:var(--od-neu-ink-2)]">{failure.reason}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-[color:var(--od-neu-line)] bg-white/45 px-4 py-3" data-testid="governance-actions">
                {selected.kind === "cards" || selected.kind === "consolidation" ? (
                  <>
                    <button
                      type="button"
                      className="rounded-lg bg-primary px-3.5 py-1.5 text-[11.5px] text-on-primary disabled:opacity-45"
                      onClick={() => requestDecision("approve")}
                      disabled={reviewBusy}
                      data-testid="governance-approve"
                    >
                      {busyAction === `${selected.id}:approve` ? "执行中…" : decisionLabel(selected.kind, "approve")}
                    </button>
                    <button
                      type="button"
                      className="rounded-lg border border-[color:var(--od-neu-line-strong)] bg-white/75 px-3 py-1.5 text-[11.5px] text-[color:var(--od-neu-ink-2)] disabled:opacity-45"
                      onClick={() => requestDecision("request_changes")}
                      disabled={reviewBusy}
                      data-testid="governance-request-changes"
                    >
                      需要修改
                    </button>
                    <button
                      type="button"
                      className="rounded-lg px-3 py-1.5 text-[11.5px] text-[color:var(--od-neu-ink-2)] hover:bg-[color:var(--od-neu-sunken)] disabled:opacity-45"
                      onClick={() => requestDecision("reject")}
                      disabled={reviewBusy}
                      data-testid="governance-reject"
                    >
                      驳回
                    </button>
                  </>
                ) : null}

                {selected.kind === "conflict" ? (
                  <>
                    <button
                      type="button"
                      className="rounded-lg bg-primary px-3.5 py-1.5 text-[11.5px] text-on-primary disabled:opacity-45"
                      onClick={() => void runConflict(selected.id, "resolved")}
                      disabled={reviewBusy}
                      data-testid="governance-conflict-resolve"
                    >
                      标记已处理
                    </button>
                    <button
                      type="button"
                      className="rounded-lg border border-[color:var(--od-neu-line-strong)] bg-white/75 px-3 py-1.5 text-[11.5px] text-[color:var(--od-neu-ink-2)] disabled:opacity-45"
                      onClick={() => void runConflict(selected.id, "deferred")}
                      disabled={reviewBusy}
                      data-testid="governance-conflict-defer"
                    >
                      保留待定
                    </button>
                    <button
                      type="button"
                      className="rounded-lg px-3 py-1.5 text-[11.5px] text-[color:var(--od-neu-ink-2)] hover:bg-[color:var(--od-neu-sunken)] disabled:opacity-45"
                      onClick={() => void runConflict(selected.id, "needs_more")}
                      disabled={reviewBusy}
                      data-testid="governance-conflict-needs-more"
                    >
                      需要更多依据
                    </button>
                  </>
                ) : null}

                {selected.kind === "failure" ? (
                  <span className="text-[10.5px] text-[color:var(--od-neu-ink-3)]">失败批次提供明细核对与目标定位。</span>
                ) : null}

                {selected.subject ? (
                  <button
                    type="button"
                    className="ml-auto rounded-lg border border-[color:var(--od-neu-line-strong)] px-3 py-1.5 text-[11px] text-[color:var(--od-neu-ink-2)] hover:border-primary hover:text-primary"
                    onClick={locate}
                    data-testid="governance-locate"
                  >
                    定位知识
                  </button>
                ) : null}
                {selected.kind === "consolidation" && selected.risk === "critical" ? (
                  <span className="mono text-[9px] text-error">critical · 需二次确认</span>
                ) : null}
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center px-6 text-center text-[12px] text-[color:var(--od-neu-ink-3)]" data-testid="governance-empty-detail">
              没有需要人工处理的事项
            </div>
          )}
        </div>
      </div>

      <section ref={viewableRef} className="mt-2.5 rounded-[20px] bg-[color:var(--od-neu-surface)] shadow-[var(--od-neu-raise-1)]" data-testid="governance-viewable">
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left"
          aria-expanded={viewableOpen}
          onClick={() => setViewableOpen((current) => !current)}
          data-testid="governance-viewable-toggle"
        >
          <Icon name="shield-check" className="h-3.5 w-3.5 text-[color:var(--od-neu-ink-3)]" />
          <span className="text-[11.5px] font-semibold text-[color:var(--od-neu-ink)]">可查看无需处理</span>
          <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">{work.viewable.length} 条 · 信息展示 ≠ 人工待办</span>
          <Icon name={viewableOpen ? "chevron-up" : "chevron-down"} className="ml-auto h-3.5 w-3.5 text-[color:var(--od-neu-ink-3)]" />
        </button>
        {viewableOpen ? (
          <div className="grid gap-3 border-t border-[color:var(--od-neu-line)] px-3.5 py-3 md:grid-cols-2" data-testid="governance-viewable-body">
            <div>
              <p className="mb-1.5 mono text-[9.5px] tracking-wider text-[color:var(--od-neu-ink-3)]">信息级审计</p>
              {work.viewable.filter((item) => item.kind === "audit").length === 0 ? (
                <p className="text-[10.5px] text-[color:var(--od-neu-ink-3)]">没有信息级审计分组。</p>
              ) : (
                work.viewable.filter((item) => item.kind === "audit").map((item) => (
                  <div key={item.id} className="mb-1.5 rounded-lg bg-[color:var(--od-neu-sunken)] px-2.5 py-2" data-testid="governance-audit-group">
                    <p className="flex items-center gap-2 text-[10.5px] text-[color:var(--od-neu-ink)]">
                      <span>{item.title}</span>
                      <span className="ml-auto mono text-[9px] text-[color:var(--od-neu-ink-3)]">{item.count}</span>
                    </p>
                    {item.issues && item.issues.length > 0 ? (
                      <div className="mt-1 space-y-0.5">
                        {item.issues.slice(0, 4).map((issue) => (
                          <p key={`${issue.location}-${issue.detail}`} className="truncate text-[9.5px] text-[color:var(--od-neu-ink-3)]" title={issue.detail}>
                            {issue.location || issue.subject} · {issue.detail}
                          </p>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>
            <div>
              <p className="mb-1.5 mono text-[9.5px] tracking-wider text-[color:var(--od-neu-ink-3)]">过期清单</p>
              {work.viewable.filter((item) => item.kind === "expired").length === 0 ? (
                <p className="text-[10.5px] text-[color:var(--od-neu-ink-3)]">没有过期条目。</p>
              ) : (
                work.viewable.filter((item) => item.kind === "expired").map((item) => (
                  <div key={item.id} className="mb-1.5 rounded-lg bg-[color:var(--od-neu-sunken)] px-2.5 py-2" data-testid="governance-expired-item">
                    <p className="truncate text-[10.5px] text-[color:var(--od-neu-ink)]" title={item.subject}>{item.subject}</p>
                    <p className="mt-0.5 mono text-[9px] text-[color:var(--od-neu-ink-3)]">{item.ageDays} 天 · {item.date} · {item.source}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}
      </section>

      <section ref={autoRef} className="mt-2 rounded-[20px] bg-[color:var(--od-neu-surface)] shadow-[var(--od-neu-raise-1)]" data-testid="governance-auto">
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left"
          aria-expanded={autoOpen}
          onClick={() => setAutoOpen((current) => !current)}
          data-testid="governance-auto-toggle"
        >
          <Icon name="history" className="h-3.5 w-3.5 text-[color:var(--od-neu-ink-3)]" />
          <span className="text-[11.5px] font-semibold text-[color:var(--od-neu-ink)]">系统已自动处理</span>
          <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">{work.auto.length} 条 · 只读记录</span>
          <Icon name={autoOpen ? "chevron-up" : "chevron-down"} className="ml-auto h-3.5 w-3.5 text-[color:var(--od-neu-ink-3)]" />
        </button>
        {autoOpen ? (
          work.auto.length === 0 ? (
            <p className="border-t border-[color:var(--od-neu-line)] px-3.5 py-3 text-[10.5px] text-[color:var(--od-neu-ink-3)]">
              还没有自动写入或治理记录。
            </p>
          ) : (
            <div className="max-h-[220px] overflow-y-auto border-t border-[color:var(--od-neu-line)] px-3.5 py-2" data-testid="governance-auto-timeline">
              {work.auto.map((record) => (
                <div key={record.id} className="flex items-start gap-2 border-l border-[color:var(--od-neu-line-strong)] py-1.5 pl-3" data-testid="governance-auto-item">
                  <span className="mt-1 h-1.5 w-1.5 flex-none rounded-full bg-[color:var(--od-neu-ink-3)]/55" />
                  <span className="mono w-[92px] flex-none text-[9px] text-[color:var(--od-neu-ink-3)]">{record.at ? formatHistoryTime(record.at) : "时间未知"}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[10.5px] text-[color:var(--od-neu-ink)]" title={record.title}>{record.title}</span>
                    {record.detail ? (
                      <span className="mt-0.5 block truncate text-[9.5px] text-[color:var(--od-neu-ink-3)]" title={record.detail}>{record.detail}</span>
                    ) : null}
                  </span>
                  <span className="mono flex-none text-[8.5px] uppercase text-[color:var(--od-neu-ink-3)]">{record.kind === "governance" ? "governance" : "wiki"}</span>
                </div>
              ))}
            </div>
          )
        ) : null}
      </section>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ""}
        description={confirm?.description ?? ""}
        confirmLabel={confirm?.confirmLabel ?? "确认"}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const action = confirm?.action;
          setConfirm(null);
          action?.();
        }}
        testId="governance-confirm"
      />
    </section>
  );
}
