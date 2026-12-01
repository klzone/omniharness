import { useEffect, useMemo, useState } from "react";

import { Icon } from "../components/Icon";
import { buildHistoryTimeline } from "../knowledgeWikiView";
import {
  buildTopicTree,
  observeSignals,
  relatedTypeCounts,
  typeCounts,
  type TopicTreeNode,
} from "../knowledgeTopicTree";
import type {
  KnowledgeAuditReport,
  KnowledgeQualityReport,
  KnowledgeReviewItem,
  KnowledgeVaultIndex,
  KnowledgeVaultScan,
  WikiConsolidationFailureSummary,
  WikiHistoryEntry,
} from "../types";
import { countPendingReviews, type KnowledgeConflict } from "./knowledgeHub";

const TYPE_LABELS: Record<string, string> = {
  topic: "主题",
  entity: "实体",
  method: "方法",
  case: "案例",
  question: "问题",
  concept: "概念",
};

function typeLabel(kind: string): string {
  return TYPE_LABELS[kind] ?? (kind || "未分类");
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function typeSummary(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "zh-CN"))
    .slice(0, 3)
    .map(([kind, count]) => `${typeLabel(kind)} ${count}`)
    .join(" · ");
}

function countTopics(nodes: TopicTreeNode[]): number {
  return nodes.reduce(
    (total, node) => total + (node.kind === "topic" ? 1 : countTopics(node.children)),
    0,
  );
}

function StatusDots({ node }: { node: TopicTreeNode }) {
  const dots: Array<{ className: string; label: string }> = [];
  if (node.warnCount > 0) {
    dots.push({
      className: "bg-amber-500",
      label: `${node.warnCount} 条审计警告`,
    });
  }
  if (node.orphan) {
    dots.push({
      className: "bg-[color:var(--od-neu-ink-3)]/70",
      label: "孤立主题",
    });
  }
  return (
    <span className="ml-auto flex flex-none items-center gap-1">
      {dots.slice(0, 2).map((dot) => (
        <span
          key={dot.label}
          className={`h-1.5 w-1.5 rounded-full ${dot.className}`}
          role="img"
          aria-label={dot.label}
          title={dot.label}
        />
      ))}
    </span>
  );
}

function TreeRows({
  nodes,
  depth,
  expanded,
  onToggle,
  onOpenAsset,
}: {
  nodes: TopicTreeNode[];
  depth: number;
  expanded: string[];
  onToggle: (key: string) => void;
  onOpenAsset: (relativePath: string) => void;
}) {
  return (
    <div role="tree" aria-label="主题分层树">
      {nodes.map((node) => {
        const open = expanded.includes(node.key);
        const hasChildren = node.children.length > 0;
        const summary = typeSummary(node.typeCounts);
        return (
          <div key={node.key} role="treeitem" aria-expanded={hasChildren ? open : undefined}>
            <div
              className="group flex items-start gap-1 rounded-lg pr-2 hover:bg-[color:var(--od-neu-surface-high)]"
              style={{ paddingLeft: `${8 + depth * 16}px` }}
            >
              {node.kind === "directory" && hasChildren ? (
                <button
                  type="button"
                  className="mt-1.5 flex h-4 w-4 flex-none items-center justify-center rounded text-[color:var(--od-neu-ink-3)] hover:text-primary"
                  aria-label={open ? `收起 ${node.title}` : `展开 ${node.title}`}
                  onClick={() => onToggle(node.key)}
                >
                  <Icon name={open ? "chevron-down" : "arrow-right"} className="h-3 w-3" />
                </button>
              ) : (
                <span className="mt-1.5 h-4 w-4 flex-none" />
              )}
              {node.kind === "directory" ? (
                <button
                  type="button"
                  className="min-w-0 flex-1 py-1.5 text-left"
                  onClick={() => hasChildren && onToggle(node.key)}
                  title={node.path}
                >
                  <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-[12px] font-semibold text-[color:var(--od-neu-ink)]">
                      {node.title}
                    </span>
                    <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">
                      主题 {node.topicCount} · 目录内 {node.noteCount}
                    </span>
                    {summary ? (
                      <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-2)]">
                        {summary}
                      </span>
                    ) : null}
                    <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">
                      入 {node.backlink} · 出 {node.outlink}
                    </span>
                    <StatusDots node={node} />
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className="min-w-0 flex-1 py-1.5 text-left"
                  onClick={() => node.notePath && onOpenAsset(node.notePath)}
                  title={`${node.path} · 打开笔记详情`}
                  data-testid="overview-topic-node"
                  data-path={node.notePath}
                >
                  <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-[12px] text-[color:var(--od-neu-ink)] break-words">
                      {node.title}
                    </span>
                    <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">
                      目录内 {node.noteCount}
                    </span>
                    {summary ? (
                      <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-2)]">
                        {summary}
                      </span>
                    ) : null}
                    <span className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">
                      入 {node.backlink} · 出 {node.outlink}
                    </span>
                    <StatusDots node={node} />
                  </span>
                </button>
              )}
            </div>
            {hasChildren && open ? (
              <TreeRows
                nodes={node.children}
                depth={depth + 1}
                expanded={expanded}
                onToggle={onToggle}
                onOpenAsset={onOpenAsset}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function EmptyPanel({
  title,
  detail,
  actionLabel,
  onAction,
}: {
  title: string;
  detail: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex min-h-[180px] flex-col items-center justify-center rounded-xl bg-[color:var(--od-neu-sunken)] px-4 py-8 text-center shadow-[var(--od-neu-inset-1)]">
      <p className="text-[12.5px] font-medium text-[color:var(--od-neu-ink)]">{title}</p>
      <p className="mt-1 max-w-[320px] text-[11px] leading-relaxed text-[color:var(--od-neu-ink-3)]">{detail}</p>
      {actionLabel && onAction ? (
        <button
          type="button"
          className="mt-3 rounded-lg bg-[color:var(--od-neu-accent-soft)] px-3 py-1.5 text-[11.5px] text-[color:var(--od-neu-accent-ink)]"
          onClick={onAction}
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

export function KnowledgeOverview({
  scan,
  index,
  reviewItems,
  conflicts,
  quality,
  qualityError,
  audit,
  auditError,
  recentUpdates,
  recentUpdatesError,
  consolidationFailures,
  consolidationFailuresError,
  loadingError,
  indexBusy = false,
  scanBusy = false,
  onOpenReview,
  onOpenAsset,
  onOpenGraph,
  onRebuildIndex,
  onRefresh,
}: {
  scan: KnowledgeVaultScan | null;
  index: KnowledgeVaultIndex | null;
  reviewItems: KnowledgeReviewItem[];
  conflicts: KnowledgeConflict[];
  quality: KnowledgeQualityReport | null;
  qualityError: string | null;
  audit: KnowledgeAuditReport | null;
  auditError: string | null;
  recentUpdates: WikiHistoryEntry[];
  recentUpdatesError: string | null;
  consolidationFailures: WikiConsolidationFailureSummary | null;
  consolidationFailuresError: string | null;
  loadingError: string | null;
  indexBusy?: boolean;
  scanBusy?: boolean;
  onOpenReview: (queue: "new" | "conflict") => void;
  onOpenAsset: (relativePath: string) => void;
  onOpenGraph: () => void;
  onRebuildIndex: () => void;
  onRefresh: () => void;
}) {
  // 质量报告服务于 KUI-06 的过期清单；本页六项信号不读取，保留入参与驾驶舱数据形状一致。
  void quality;
  const notes = useMemo(() => index?.notes ?? [], [index]);
  const tree = useMemo(() => buildTopicTree(notes, audit), [notes, audit]);
  const themeNotes = useMemo(
    () => notes.filter((note) => note.relative_path.startsWith("知识库/主题/")),
    [notes],
  );
  const themeTypeCounts = useMemo(
    () => typeCounts(themeNotes.filter((note) => note.wiki_type !== "topic")),
    [themeNotes],
  );
  const relatedCounts = useMemo(
    () => relatedTypeCounts(index?.links ?? [], notes),
    [index, notes],
  );
  const [expanded, setExpanded] = useState<string[]>([]);
  const rootKey = tree.map((node) => node.key).join("|");

  useEffect(() => {
    setExpanded(tree.filter((node) => node.kind === "directory").map((node) => node.key));
    // 只在根节点集合变化时重置到默认展开一级；审计刷新不打断当前浏览。
  }, [rootKey]);

  const toggle = (key: string) => {
    setExpanded((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
    );
  };

  const signals = observeSignals({ index, audit, quality, failures: consolidationFailures });
  const pending = countPendingReviews(reviewItems);
  const failedBatches = consolidationFailures?.failed_batches ?? 0;
  const failedOperations = consolidationFailures?.failed_operations ?? 0;
  const timeline = useMemo(() => buildHistoryTimeline(recentUpdates, ""), [recentUpdates]);
  const pathByTimelineKey = useMemo(
    () =>
      new Map(
        recentUpdates.map((entry, position) => [
          `${entry.at}-${entry.new_sha256 ?? ""}-${position}`,
          entry.path,
        ]),
      ),
    [recentUpdates],
  );

  const criticalKplans = reviewItems
    .filter(
      (item) =>
        item.status === "pending" &&
        (item.kplan?.operations ?? []).some((operation) => operation.risk === "critical"),
    )
    .flatMap((item) =>
      (item.kplan?.operations ?? [])
        .filter((operation) => operation.risk === "critical")
        .map((operation) => ({
          key: `${item.id}:${operation.op_id}`,
          target: operation.target,
          reason: operation.reason,
        })),
    );
  const failedBatchRows = consolidationFailures?.latest ?? [];
  const manualCount = criticalKplans.length + conflicts.length + failedBatchRows.length;

  const indexState = index
    ? index.complete
      ? { text: `索引完整 · ${index.notes.length} 篇`, tone: "ok" as const }
      : {
          text: `索引不完整${index.incomplete_reason ? ` · ${index.incomplete_reason}` : ""}`,
          tone: "warn" as const,
        }
    : { text: "关系索引未构建", tone: "missing" as const };
  const indexToneClass =
    indexState.tone === "ok"
      ? "bg-[color:var(--od-neu-accent-soft)] text-[color:var(--od-neu-accent-ink)]"
      : indexState.tone === "warn"
        ? "bg-amber-50 text-amber-800 ring-1 ring-amber-200"
        : "bg-[color:var(--od-neu-sunken)] text-[color:var(--od-neu-ink-3)]";

  const statusCards = [
    {
      id: "pending",
      label: "待审核",
      value: pending,
      action: () => onOpenReview("new"),
      actionLabel: "打开审批队列",
    },
    {
      id: "conflict",
      label: "冲突",
      value: conflicts.length,
      action: () => onOpenReview("conflict"),
      actionLabel: "打开冲突队列",
    },
    {
      id: "failure",
      label: "整合失败",
      value: failedBatches,
      action: () => onOpenReview("new"),
      actionLabel: "打开治理页",
    },
    {
      id: "gap",
      label: "检索缺口",
      value: signals.retrievalGapCount.value,
      action: () => onOpenReview("new"),
      actionLabel: "打开治理页",
    },
  ];

  const signalRows = [
    {
      id: "concentration",
      label: "主题集中度",
      value: percent(signals.topicConcentration.value),
      anomaly: signals.topicConcentration.anomaly,
      detail: "最大主题目录占全部笔记",
    },
    {
      id: "orphan",
      label: "孤立率",
      value: percent(signals.orphanRate.value),
      anomaly: signals.orphanRate.anomaly,
      detail: "无入链笔记占比",
    },
    {
      id: "source",
      label: "来源覆盖",
      value: percent(signals.sourceCoverage.value),
      anomaly: signals.sourceCoverage.anomaly,
      detail: "sources 非空的笔记占比",
    },
    {
      id: "warn",
      label: "审计警告",
      value: auditError ? "—" : `${signals.auditWarnCount.value}`,
      anomaly: !auditError && signals.auditWarnCount.anomaly,
      detail: auditError ? "审计读取失败" : "warn 级审计问题",
    },
    {
      id: "gap",
      label: "检索缺口",
      value: auditError ? "—" : `${signals.retrievalGapCount.value}`,
      anomaly: !auditError && signals.retrievalGapCount.anomaly,
      detail: auditError ? "审计读取失败" : "聚合后的缺口关键词",
    },
    {
      id: "failure",
      label: "整合失败",
      value: consolidationFailuresError ? "—" : `${failedBatches}`,
      anomaly: !consolidationFailuresError && signals.consolidationFailedBatches.anomaly,
      detail: consolidationFailuresError ? "失败摘要读取失败" : "失败批次数",
    },
  ];

  return (
    <section className="flex-1 min-h-0 overflow-y-auto pb-2" data-testid="knowledge-overview">
      <div className="flex flex-wrap items-center gap-2.5 border-b border-[color:var(--od-neu-line)] pb-3">
        <h2 className="text-[18px] font-semibold tracking-tight text-[color:var(--od-neu-ink)]">全景</h2>
        <span className={`rounded-full px-2.5 py-1 mono text-[9.5px] ${indexToneClass}`}>{indexState.text}</span>
        {scan?.stats.truncated ? (
          <span className="mono text-[9.5px] text-amber-700">扫描达到上限，结果不完整</span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="rounded-lg border border-[color:var(--od-neu-line-strong)] px-3 py-1.5 text-[11px] text-[color:var(--od-neu-ink-2)] hover:border-primary hover:text-primary"
            onClick={onOpenGraph}
            data-testid="overview-open-graph"
          >
            关联图谱
          </button>
          <button
            type="button"
            className="rounded-lg border border-[color:var(--od-neu-line-strong)] px-3 py-1.5 text-[11px] text-[color:var(--od-neu-ink-2)] hover:border-primary hover:text-primary disabled:opacity-45"
            onClick={onRebuildIndex}
            disabled={indexBusy}
            data-testid="overview-rebuild-index"
          >
            {indexBusy ? "构建中…" : index ? "重建索引" : "构建关系索引"}
          </button>
          <button
            type="button"
            className="rounded-lg bg-[color:var(--od-neu-accent-soft)] px-3 py-1.5 text-[11px] text-[color:var(--od-neu-accent-ink)] disabled:opacity-45"
            onClick={onRefresh}
            disabled={scanBusy}
            data-testid="overview-refresh"
          >
            {scanBusy ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      {loadingError ? (
        <p className="mt-2 rounded-lg bg-error-container/60 px-3 py-2 text-[11px] text-on-error-container" role="alert">
          {loadingError}
        </p>
      ) : null}
      {qualityError ? (
        <p className="mt-2 rounded-lg bg-error-container/60 px-3 py-2 text-[11px] text-on-error-container" role="alert">
          过期检查读取失败：{qualityError}
        </p>
      ) : null}

      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(300px,360px)]">
        <section className="min-w-0 overflow-hidden rounded-[22px] pj-panel" data-testid="overview-topic-tree">
          <div className="pj-panel-head">
            <div className="pj-panel-ic bg-[color:var(--od-neu-accent-soft)] text-[color:var(--od-neu-accent-ink)]">
              <Icon name="folder" className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-[13px] font-semibold text-[color:var(--od-neu-ink)]">主题分层</h3>
              <p className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">
                {countTopics(tree)} 个主题 · 目录内 {Object.values(themeTypeCounts).reduce((total, count) => total + count, 0)} 篇
                {Object.keys(relatedCounts).length > 0 ? ` · 关联条目 ${typeSummary(relatedCounts)}` : ""}
              </p>
            </div>
          </div>

          {scan && scan.stats.files === 0 ? (
            <EmptyPanel
              title="扫描结果为空"
              detail="当前知识库目录没有可读取的文件。刷新扫描后，主题目录中的 Wiki 笔记会出现在这里。"
            />
          ) : !index ? (
            <EmptyPanel
              title="关系索引未构建"
              detail="主题层级与入链、孤立、审计状态都来自关系索引。构建后即可展开浏览。"
              actionLabel={indexBusy ? "构建中…" : "构建关系索引"}
              onAction={indexBusy ? undefined : onRebuildIndex}
            />
          ) : notes.length === 0 ? (
            <EmptyPanel
              title="关系索引为空"
              detail="索引里还没有 Wiki 笔记。扫描知识库并重建关系索引后，再回到这里查看主题。"
              actionLabel={indexBusy ? "构建中…" : "重建关系索引"}
              onAction={indexBusy ? undefined : onRebuildIndex}
            />
          ) : tree.length === 0 ? (
            <EmptyPanel
              title="还没有主题笔记"
              detail="主题树只收 知识库/主题/ 下 wiki_type 为 topic 的笔记。其他知识条目仍可在探索页浏览。"
            />
          ) : (
            <>
              <div className="max-h-[min(64vh,720px)] overflow-y-auto pr-1" data-testid="overview-tree-rows">
                <TreeRows
                  nodes={tree}
                  depth={0}
                  expanded={expanded}
                  onToggle={toggle}
                  onOpenAsset={onOpenAsset}
                />
              </div>
              <p className="mt-2 border-t border-[color:var(--od-neu-line)] pt-2 text-[9.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
                类型计数为目录内计数，关联条目按双链目标类型计数。琥珀点为审计警告，灰点为孤立主题。点击主题在探索页打开详情，Explorer 接入由 KUI-03 接管。
              </p>
            </>
          )}
        </section>

        <aside className="flex min-w-0 flex-col gap-3">
          <section className="rounded-[20px] pj-panel" data-testid="overview-status-summary">
            <div className="pj-panel-head">
              <div className="pj-panel-ic bg-[color:var(--od-neu-sunken)] text-[color:var(--od-neu-ink-2)]">
                <Icon name="checklist" className="h-4 w-4" />
              </div>
              <h3 className="text-[13px] font-semibold text-[color:var(--od-neu-ink)]">关键状态</h3>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {statusCards.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="rounded-xl bg-[color:var(--od-neu-sunken)] px-3 py-2.5 text-left shadow-[var(--od-neu-inset-1)] hover:bg-[color:var(--od-neu-surface-high)]"
                  onClick={card.action}
                  aria-label={`${card.label} ${card.value}；${card.actionLabel}`}
                  data-testid={`overview-status-${card.id}`}
                >
                  <span className="block mono text-[20px] leading-none text-[color:var(--od-neu-ink)]">{card.value}</span>
                  <span className="mt-1 block text-[10.5px] text-[color:var(--od-neu-ink-3)]">{card.label}</span>
                </button>
              ))}
            </div>
            {pending + conflicts.length + failedBatches === 0 ? (
              <p className="mt-2 text-[10.5px] text-[color:var(--od-neu-ink-3)]">当前没有待审核、冲突或整合失败。</p>
            ) : null}
            {failedOperations > failedBatches ? (
              <p className="mt-1 mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">失败操作 {failedOperations} 个</p>
            ) : null}
          </section>

          <section className="rounded-[20px] pj-panel" data-testid="overview-signals">
            <div className="pj-panel-head">
              <div className="pj-panel-ic bg-[color:var(--od-neu-sunken)] text-[color:var(--od-neu-ink-2)]">
                <Icon name="radar" className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-[13px] font-semibold text-[color:var(--od-neu-ink)]">观察信号</h3>
                <p className="text-[9.5px] text-[color:var(--od-neu-ink-3)]">异常项才高亮</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {signalRows.map((row) => (
                <div
                  key={row.id}
                  className={
                    "rounded-lg px-2.5 py-2 " +
                    (row.anomaly
                      ? "bg-[color:var(--od-neu-accent-soft)] text-[color:var(--od-neu-accent-ink)]"
                      : "bg-[color:var(--od-neu-sunken)] text-[color:var(--od-neu-ink-2)]")
                  }
                  title={row.detail}
                >
                  <span className="flex items-baseline gap-1.5">
                    {row.anomaly ? <span className="h-1.5 w-1.5 rounded-full bg-[color:var(--od-neu-accent-ink)]" /> : null}
                    <span className="mono text-[15px] leading-none">{row.value}</span>
                    <span className="text-[9.5px] opacity-80">{row.label}</span>
                  </span>
                  <span className="mt-1 block truncate text-[9px] opacity-70">{row.detail}</span>
                </div>
              ))}
            </div>
            {auditError ? (
              <p className="mt-2 text-[9.5px] leading-relaxed text-error" role="alert">审计读取失败：{auditError}</p>
            ) : null}
            {consolidationFailuresError ? (
              <p className="mt-1 text-[9.5px] leading-relaxed text-error" role="alert">
                整合失败摘要读取失败：{consolidationFailuresError}
              </p>
            ) : null}
          </section>

          <section className="rounded-[20px] pj-panel" data-testid="overview-recent-updates">
            <div className="pj-panel-head">
              <div className="pj-panel-ic bg-[color:var(--od-neu-sunken)] text-[color:var(--od-neu-ink-2)]">
                <Icon name="history" className="h-4 w-4" />
              </div>
              <h3 className="text-[13px] font-semibold text-[color:var(--od-neu-ink)]">最近知识演进</h3>
            </div>
            {recentUpdatesError ? (
              <p className="text-[10.5px] leading-relaxed text-error" role="alert">读取失败：{recentUpdatesError}</p>
            ) : timeline.length === 0 ? (
              <p className="text-[10.5px] text-[color:var(--od-neu-ink-3)]">暂无知识演进记录。</p>
            ) : (
              <div className="space-y-1.5">
                {timeline.slice(0, 10).map((row) => (
                  <div key={row.key} className="flex items-start gap-2 border-b border-[color:var(--od-neu-line)] pb-1.5 last:border-0 last:pb-0">
                    <span className="mt-1 h-1.5 w-1.5 flex-none rounded-full bg-[color:var(--od-neu-ink-3)]/60" />
                    <div className="min-w-0 flex-1">
                      <p className="text-[10.5px] text-[color:var(--od-neu-ink)]">
                        {row.actionLabel}
                        <span className="ml-1 mono text-[9px] text-[color:var(--od-neu-ink-3)]">{row.shortSha}</span>
                      </p>
                      <p className="mono text-[9px] text-[color:var(--od-neu-ink-3)] break-all">
                        {(pathByTimelineKey.get(row.key) ?? row.diffSummary) || "—"}
                      </p>
                    </div>
                    <span className="flex-none mono text-[9px] text-[color:var(--od-neu-ink-3)]">{row.timeText}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-[20px] pj-panel" data-testid="overview-manual">
            <div className="pj-panel-head">
              <div className="pj-panel-ic bg-[color:var(--od-neu-sunken)] text-[color:var(--od-neu-ink-2)]">
                <Icon name="shield-check" className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-[13px] font-semibold text-[color:var(--od-neu-ink)]">人工介入</h3>
                <p className="mono text-[9.5px] text-[color:var(--od-neu-ink-3)]">
                  {manualCount > 0 ? `${manualCount} 项必须人工` : "没有必须人工的事项"}
                </p>
              </div>
            </div>
            {manualCount === 0 ? (
              <p className="text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
                当前没有 critical 整合操作、知识冲突或失败批次。
              </p>
            ) : (
              <div className="space-y-2">
                {criticalKplans.slice(0, 4).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className="block w-full rounded-lg bg-[color:var(--od-neu-sunken)] px-2.5 py-1.5 text-left hover:bg-[color:var(--od-neu-surface-high)]"
                    onClick={() => onOpenReview("new")}
                    title={item.reason}
                  >
                    <span className="block text-[10.5px] text-[color:var(--od-neu-ink)] break-all">CRITICAL · {item.target}</span>
                    <span className="mt-0.5 block truncate text-[9px] text-[color:var(--od-neu-ink-3)]">{item.reason}</span>
                  </button>
                ))}
                {conflicts.slice(0, 5).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className="block w-full rounded-lg bg-[color:var(--od-neu-sunken)] px-2.5 py-1.5 text-left hover:bg-[color:var(--od-neu-surface-high)]"
                    onClick={() => onOpenReview("conflict")}
                    title={item.detail}
                  >
                    <span className="block text-[10.5px] text-[color:var(--od-neu-ink)] break-all">{item.title}</span>
                    <span className="mt-0.5 block truncate text-[9px] text-[color:var(--od-neu-ink-3)]">{item.detail}</span>
                  </button>
                ))}
                {failedBatchRows.slice(0, 3).map((batch) => (
                  <button
                    key={batch.batch_id}
                    type="button"
                    className="block w-full rounded-lg bg-[color:var(--od-neu-sunken)] px-2.5 py-1.5 text-left hover:bg-[color:var(--od-neu-surface-high)]"
                    onClick={() => onOpenReview("new")}
                    title={batch.failures[0]?.reason ?? batch.batch_id}
                  >
                    <span className="block text-[10.5px] text-[color:var(--od-neu-ink)] break-all">
                      失败批次 {batch.batch_id} · {batch.failed} 项
                    </span>
                    <span className="mt-0.5 block truncate text-[9px] text-[color:var(--od-neu-ink-3)]">
                      {batch.failures[0]?.target ?? "查看批次详情"}
                    </span>
                  </button>
                ))}
                {conflicts.length > 5 || criticalKplans.length > 4 || failedBatchRows.length > 3 ? (
                  <p className="mono text-[9px] text-[color:var(--od-neu-ink-3)]">另有未展开项，前往治理页查看。</p>
                ) : null}
              </div>
            )}
          </section>
        </aside>
      </div>
    </section>
  );
}
