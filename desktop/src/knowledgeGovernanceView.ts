/** KUI-06：三层治理队列。人工只看例外，信息展示与自动记录不形成待办。 */

import type {
  KnowledgeAuditIssue,
  KnowledgeAuditReport,
  KnowledgeExpiredItem,
  KnowledgeGovernanceRecord,
  KnowledgeReviewItem,
  KnowledgeReviewKplanOperation,
  WikiConsolidationFailureSummary,
  WikiHistoryEntry,
} from "./types";
import { auditKindGroups, highestRisk, historyActionLabel, kplanOperations } from "./knowledgeWikiView.ts";
import type { KnowledgeConflict } from "./shell/knowledgeHub";

export type ManualKind = "cards" | "consolidation" | "conflict" | "failure";

export interface ManualItem {
  kind: ManualKind;
  id: string;
  title: string;
  reason: string;
  detail: string;
  subject: string;
  /** 审核项取 highestRisk；冲突与失败批次为 normal。 */
  risk: string;
  createdAt: number | null;
  sourcePaths: string[];
  operations: KnowledgeReviewKplanOperation[];
}

export interface ViewableItem {
  kind: "audit" | "expired";
  id: string;
  title: string;
  detail: string;
  subject: string;
  count: number;
  severity: "info";
  /** info 审计分组附带的明细，用于展开后核对。 */
  issues?: KnowledgeAuditIssue[];
  date?: string;
  ageDays?: number;
  source?: string;
}

export interface AutoRecord {
  kind: "wiki" | "governance";
  id: string;
  at: string;
  action: string;
  actionLabel: string;
  title: string;
  detail: string;
  subject: string;
}

export interface GovernanceWork {
  manual: ManualItem[];
  viewable: ViewableItem[];
  auto: AutoRecord[];
}

export interface ClassifyWorkInput {
  items: KnowledgeReviewItem[];
  conflicts: KnowledgeConflict[];
  failures: WikiConsolidationFailureSummary | null;
  /** 暂存卡本来由旧审核页处理，治理页只单独显示数量与入口。 */
  staging?: ReadonlyArray<unknown>;
  audit: KnowledgeAuditReport | null;
  expired: KnowledgeExpiredItem[];
  recentUpdates?: WikiHistoryEntry[];
  governance?: KnowledgeGovernanceRecord[];
}

function reviewManual(item: KnowledgeReviewItem): ManualItem {
  const consolidation = item.kind === "consolidation";
  const operations = kplanOperations(item);
  const risk = highestRisk(item);
  const target =
    (consolidation ? operations[0]?.target : item.cards[0]?.relative_path) || item.id;
  // 卡片本身尚未落盘时，定位跳到它引用的来源更稳妥。
  const subject = consolidation
    ? target
    : item.source_paths[0] || item.cards[0]?.relative_path || item.id;
  const cardTitle = item.cards[0]?.title || item.id;
  const sourceName = (path: string) => path.split("/").pop() || path;
  const sourceSummary =
    item.source_paths.length === 0
      ? "来源未标"
      : item.source_paths.length === 1
        ? `来源 ${sourceName(item.source_paths[0])}`
        : `来源 ${sourceName(item.source_paths[0])} 等 ${item.source_paths.length} 份`;
  const reason = consolidation
    ? operations[0]?.reason || `整合操作 ${operations.length} 项待确认`
    : item.rejected_cards.length > 0
      ? `${item.card_count} 张卡等待确认 · ${sourceSummary}，另有 ${item.rejected_cards.length} 张未通过宿主校验`
      : `${item.card_count} 张卡等待确认 · ${sourceSummary}`;
  const detail = consolidation
    ? operations
        .map((operation) => `${operation.op || "操作"} ${operation.target}（${operation.risk}）`)
        .join("；") || "整合摘要没有可展示的操作"
    : `来源 ${item.source_paths.join("、") || "暂无"}`;
  return {
    kind: consolidation ? "consolidation" : "cards",
    id: item.id,
    title: consolidation ? target : cardTitle,
    reason,
    detail,
    subject,
    risk,
    createdAt: item.created_at,
    sourcePaths: item.source_paths,
    operations,
  };
}

function conflictManual(conflict: KnowledgeConflict): ManualItem {
  return {
    kind: "conflict",
    id: conflict.key,
    title: conflict.title,
    reason: conflict.detail,
    detail: conflict.detail,
    subject: conflict.left || conflict.right || conflict.key,
    risk: "normal",
    createdAt: null,
    sourcePaths: [conflict.left, conflict.right].filter((path): path is string => Boolean(path)),
    operations: [],
  };
}

function failureManual(batch: WikiConsolidationFailureSummary["latest"][number]): ManualItem {
  const first = batch.failures[0];
  return {
    kind: "failure",
    id: `failure:${batch.batch_id}`,
    title: `整合失败批次 ${batch.batch_id}`,
    reason: first ? `${first.op_id}：${first.reason}` : `${batch.failed} 项失败`,
    detail: `${batch.failed} 项失败，创建于 ${batch.created_at}`,
    subject: first?.target || batch.batch_id,
    risk: "normal",
    createdAt: null,
    sourcePaths: [],
    operations: [],
  };
}

function manualRank(item: ManualItem): number {
  if (item.risk === "critical") return 0;
  if (item.kind === "conflict") return 1;
  if (item.kind === "failure") return 2;
  return 3;
}

function viewableItems(
  audit: KnowledgeAuditReport | null,
  expired: KnowledgeExpiredItem[],
): ViewableItem[] {
  const issues = audit?.issues ?? [];
  const auditRows = auditKindGroups(audit)
    .filter((group) => group.severity === "info")
    .map((group) => {
      const groupIssues = issues.filter(
        (issue) => issue.kind === group.kind && issue.severity === "info",
      );
      return {
        kind: "audit" as const,
        id: `audit:${group.kind}`,
        title: group.label,
        detail: `${group.count} 条信息级提示，供核对，不需要处理`,
        subject: groupIssues[0]?.location || groupIssues[0]?.subject || "",
        count: group.count,
        severity: "info" as const,
        issues: groupIssues,
      };
    });

  const expiredRows = expired.map((item, index) => ({
    kind: "expired" as const,
    id: `expired:${item.kind}:${item.subject}:${item.date}:${index}`,
    title: `过期：${item.subject}`,
    detail: `${item.age_days} 天未更新（日期 ${item.date}），来源 ${item.source}`,
    subject: item.subject,
    count: 1,
    severity: "info" as const,
    date: item.date,
    ageDays: item.age_days,
    source: item.source,
  }));

  return [...auditRows, ...expiredRows];
}

function autoRecords(
  recentUpdates: WikiHistoryEntry[],
  governance: KnowledgeGovernanceRecord[],
): AutoRecord[] {
  const wikiRows: Array<AutoRecord & { order: number }> = recentUpdates.map((entry, index) => {
    const actionLabel = historyActionLabel(entry.action);
    return {
      kind: "wiki",
      id: `wiki:${entry.at}:${entry.new_sha256 || ""}:${index}`,
      at: entry.at,
      action: entry.action,
      actionLabel,
      title: `${actionLabel} · ${entry.path}`,
      detail: entry.diff_summary.trim(),
      subject: entry.path,
      order: index,
    };
  });
  const governanceRows: Array<AutoRecord & { order: number }> = governance.map((record, index) => {
    const actionLabel = historyActionLabel(record.action);
    return {
      kind: "governance",
      id: `governance:${record.at}:${record.action}:${record.subject}:${index}`,
      at: record.at,
      action: record.action,
      actionLabel,
      title: `${actionLabel} · ${record.subject}`,
      detail: record.note.trim(),
      subject: record.subject,
      order: index,
    };
  });
  return [...wikiRows, ...governanceRows]
    .sort((left, right) => {
      const leftTime = Date.parse(left.at);
      const rightTime = Date.parse(right.at);
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
        return rightTime - leftTime;
      }
      return left.order - right.order;
    })
    .map((row) => {
      const { order, ...record } = row;
      void order;
      return record;
    });
}

/**
 * 三层分类。
 *
 * 只有 manual 会出现在待办计数与徽标里。viewable 是信息级审计与过期清单，
 * auto 是已在磁盘留下记录的写入与治理动作；两者都不提供操作按钮。
 */
export function classifyWork(input: ClassifyWorkInput): GovernanceWork {
  const manual = [
    ...input.items.filter((item) => item.status === "pending").map(reviewManual),
    ...input.conflicts.map(conflictManual),
    ...(input.failures?.latest ?? []).map(failureManual),
  ].sort((left, right) => manualRank(left) - manualRank(right));

  return {
    manual,
    viewable: viewableItems(input.audit, input.expired),
    auto: autoRecords(input.recentUpdates ?? [], input.governance ?? []),
  };
}
