import type {
  KnowledgeAuditIssue,
  KnowledgeAuditReport,
  KnowledgeReviewItem,
  KnowledgeReviewKplanOperation,
  WikiHistoryEntry,
} from "./types";

export interface RiskTone {
  tone: "critical" | "normal" | "low" | "unknown";
  label: string;
  className: string;
}

/** 风险徽标映射：critical 红、normal 主色、low 弱化。 */
export function riskTone(risk: string): RiskTone {
  if (risk === "critical") {
    return {
      tone: "critical",
      label: "严重",
      className: "bg-error-container text-on-error-container",
    };
  }
  if (risk === "low") {
    return {
      tone: "low",
      label: "低风险",
      className: "bg-outline-variant/30 text-outline",
    };
  }
  if (risk === "normal") {
    return {
      tone: "normal",
      label: "常规",
      className: "bg-primary/10 text-primary",
    };
  }
  return {
    tone: "unknown",
    label: risk.trim() || "未标注",
    className: "bg-outline-variant/30 text-outline",
  };
}

export function reviewKindLabel(kind: string): string {
  return kind === "consolidation" ? "整合" : "卡片";
}

export interface ReviewKindCounts {
  cards: number;
  consolidation: number;
  pendingCards: number;
  pendingConsolidation: number;
  pending: number;
}

/** 审核项按 kind 计数；只统计 pending 用于驾驶舱待办。 */
export function reviewKindCounts(items: KnowledgeReviewItem[]): ReviewKindCounts {
  const pending = items.filter((item) => item.status === "pending");
  return {
    cards: items.filter((item) => item.kind !== "consolidation").length,
    consolidation: items.filter((item) => item.kind === "consolidation").length,
    pendingCards: pending.filter((item) => item.kind !== "consolidation").length,
    pendingConsolidation: pending.filter((item) => item.kind === "consolidation").length,
    pending: pending.length,
  };
}

/** 从审核项读取 kplan 操作；缺字段或旧记录一律按空列表处理。 */
export function kplanOperations(
  item: Pick<KnowledgeReviewItem, "kplan">,
): KnowledgeReviewKplanOperation[] {
  const operations = item.kplan?.operations;
  if (!Array.isArray(operations)) return [];
  return operations.map((operation) => ({
    op_id: operation.op_id ?? "",
    op: operation.op ?? "",
    target: operation.target ?? "",
    risk: operation.risk ?? "normal",
    atom_ids: operation.atom_ids ?? [],
    content: operation.content ?? "",
    reason: operation.reason ?? "",
    replaces: operation.replaces ?? null,
  }));
}

/** 整合项的最高风险，用于列表徽标。 */
export function highestRisk(item: Pick<KnowledgeReviewItem, "kplan">): string {
  const operations = kplanOperations(item);
  if (operations.some((operation) => operation.risk === "critical")) return "critical";
  if (operations.some((operation) => operation.risk === "normal")) return "normal";
  if (operations.some((operation) => operation.risk === "low")) return "low";
  return "normal";
}

/** 从 RFC3339 时间取稳定展示文本；默认换算到本机时区。 */
export function formatHistoryTime(at: string, timeZone?: string): string {
  const date = new Date(at);
  if (!Number.isNaN(date.getTime())) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(date);
      const values: Record<string, string> = {};
      for (const part of parts) {
        if (part.type !== "literal") values[part.type] = part.value;
      }
      if (values.year && values.month && values.day && values.hour && values.minute) {
        return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
      }
    } catch {
      // 某些运行环境缺少时区数据；回退到原文前缀。
    }
  }
  const match = at.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!match) return at.trim() || "时间未知";
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`;
}

export function historyActionLabel(action: string): string {
  if (action === "create") return "新建";
  if (action === "update") return "更新";
  if (action === "rollback") return "回滚";
  if (action === "already_applied") return "重复请求";
  return action.trim() || "未知";
}

export interface HistoryTimelineRow {
  key: string;
  timeText: string;
  action: string;
  actionLabel: string;
  shortSha: string;
  oldShortSha: string;
  diffSummary: string;
  /** 目标版本快照是否确实在 .history 里存在。 */
  restorable: boolean;
  targetSha: string;
}

/**
 * 历史写入台账转成只读时间线（新到旧）。
 *
 * 每条记录的 new_sha256 是操作后的版本；只有后续操作留下的 old_snapshot
 * 才能恢复到该版本。当前版本与没有快照的版本禁用回滚按钮。
 */
export function buildHistoryTimeline(
  entries: WikiHistoryEntry[],
  currentSha256: string,
): HistoryTimelineRow[] {
  const snapshotShas = new Set(
    entries
      .filter((entry) => entry.old_snapshot)
      .map((entry) => entry.old_sha256)
      .filter(Boolean),
  );
  return entries
    .map((entry, index) => {
      const newSha = entry.new_sha256 ?? "";
      return {
        key: `${entry.at}-${newSha}-${index}`,
        timeText: formatHistoryTime(entry.at),
        action: entry.action,
        actionLabel: historyActionLabel(entry.action),
        shortSha: newSha ? newSha.slice(0, 8) : "-",
        oldShortSha: entry.old_sha256 ? entry.old_sha256.slice(0, 8) : "-",
        diffSummary: entry.diff_summary.trim(),
        restorable: newSha !== currentSha256 && snapshotShas.has(newSha),
        targetSha: newSha,
      };
    })
    .reverse();
}

export function auditKindLabel(kind: string): string {
  if (kind === "no_source") return "无来源";
  if (kind === "topic_isolated") return "主题孤立";
  if (kind === "stale") return "可能过期";
  if (kind === "evidence_missing") return "证据缺失";
  if (kind === "source_conflict") return "来源冲突";
  if (kind === "retrieval_gap") return "检索缺口";
  if (kind === "broken_link") return "断链";
  if (kind === "ambiguous_link") return "链接歧义";
  if (kind === "orphan") return "孤立页";
  if (kind === "over_long") return "超长页";
  if (kind === "index_drift") return "索引漂移";
  if (kind === "index_mismatch") return "索引不一致";
  if (kind === "index_issue") return "索引异常";
  return kind.trim() || "其他";
}

export interface AuditKindGroup {
  kind: string;
  label: string;
  count: number;
  severity: "warn" | "info";
}

/** 审计计数按 kind 分组；优先用报告 counts，缺失时退回 issues。 */
export function auditKindGroups(report: KnowledgeAuditReport | null): AuditKindGroup[] {
  if (!report) return [];
  const counts = new Map<string, number>();
  for (const [kind, count] of Object.entries(report.counts ?? {})) {
    if (count > 0) counts.set(kind, count);
  }
  if (counts.size === 0) {
    for (const issue of report.issues ?? []) {
      counts.set(issue.kind, (counts.get(issue.kind) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([kind, count]) => {
      const severity: "warn" | "info" = (report.issues ?? []).some(
        (issue) => issue.kind === kind && issue.severity === "warn",
      )
        ? "warn"
        : "info";
      return { kind, label: auditKindLabel(kind), count, severity };
    })
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

/** warn 级问题明细，默认给驾驶舱取前 5 条。 */
export function warnAuditIssues(
  report: KnowledgeAuditReport | null,
  limit = Infinity,
): KnowledgeAuditIssue[] {
  if (!report) return [];
  return (report.issues ?? [])
    .filter((issue) => issue.severity === "warn")
    .slice(0, limit);
}
