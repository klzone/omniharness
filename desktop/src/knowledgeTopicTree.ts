import type {
  KnowledgeAuditIssue,
  KnowledgeAuditReport,
  KnowledgeQualityReport,
  KnowledgeVaultIndex,
  KnowledgeVaultIndexLink,
  KnowledgeVaultIndexNote,
  WikiConsolidationFailureSummary,
} from "./types";

/** 主题页固定目录。层级只来自这里的目录嵌套，不引入 parent 字段。 */
export const TOPIC_ROOT = "知识库/主题/";
const TOPIC_ROOT_DIR = TOPIC_ROOT.slice(0, -1);

/**
 * 观察信号阈值初值（Q4 裁决：前端常量表）。
 * 未经真实库校准，接入真实数据后按异常噪声调整。
 */
export const SIGNAL_THRESHOLDS = {
  topicConcentration: 0.5,
  orphanRate: 0.2,
  sourceCoverage: 0.6,
  auditWarnCount: 20,
  retrievalGapCount: 5,
  consolidationFailedBatches: 0,
} as const;

export interface TopicTreeNode {
  key: string;
  kind: "directory" | "topic";
  /** 目录节点为目录路径；主题节点为笔记路径。 */
  path: string;
  directory: string;
  title: string;
  /** 主题节点用于打开笔记；目录节点为 null。 */
  notePath: string | null;
  /** 目录内非主题笔记数。主题节点取自身目录子树，目录节点取目录子树。 */
  noteCount: number;
  typeCounts: Record<string, number>;
  /** 子树内主题笔记数，供目录行显示。 */
  topicCount: number;
  backlink: number;
  outlink: number;
  orphan: boolean;
  warnCount: number;
  issues: KnowledgeAuditIssue[];
  children: TopicTreeNode[];
}

export interface ObservationSignals {
  topicConcentration: SignalValue;
  orphanRate: SignalValue;
  sourceCoverage: SignalValue;
  auditWarnCount: SignalValue;
  retrievalGapCount: SignalValue;
  consolidationFailedBatches: SignalValue;
}

export interface SignalValue {
  value: number;
  anomaly: boolean;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

function stripMarkdown(name: string): string {
  return name.replace(/\.md$/i, "");
}

function isUnder(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}

/** 审计 location 可能是「路径:行号」，只取路径部分参与目录归属。 */
function issuePath(location: string): string {
  const normalized = normalizePath(location.trim());
  return normalized.replace(/:\d+$/, "");
}

function notesInDirectory(notes: KnowledgeVaultIndexNote[], directory: string): KnowledgeVaultIndexNote[] {
  return notes.filter(
    (note) =>
      normalizePath(note.relative_path).startsWith(TOPIC_ROOT) &&
      isUnder(normalizePath(note.relative_path), directory),
  );
}

/** 目录内计数：只数非主题笔记，避免把主题目录当成主题内容本身。 */
function otherTypeNotes(notes: KnowledgeVaultIndexNote[], directory: string): KnowledgeVaultIndexNote[] {
  return notesInDirectory(notes, directory).filter((note) => note.wiki_type !== "topic");
}

function issuesInDirectory(audit: KnowledgeAuditReport | null, directory: string): KnowledgeAuditIssue[] {
  if (!audit) return [];
  return audit.issues.filter((issue) => isUnder(issuePath(issue.location), directory));
}

function makeDirectoryNode(path: string, title: string): TopicTreeNode {
  return {
    key: `dir:${path}`,
    kind: "directory",
    path,
    directory: path,
    title,
    notePath: null,
    noteCount: 0,
    typeCounts: {},
    topicCount: 0,
    backlink: 0,
    outlink: 0,
    orphan: false,
    warnCount: 0,
    issues: [],
    children: [],
  };
}

function makeTopicNode(note: KnowledgeVaultIndexNote, directory: string): TopicTreeNode {
  const path = normalizePath(note.relative_path);
  return {
    key: `note:${path}`,
    kind: "topic",
    path,
    directory,
    title: stripMarkdown(note.file_name),
    notePath: path,
    noteCount: 0,
    typeCounts: {},
    topicCount: 1,
    backlink: note.backlink_count,
    outlink: note.outlink_count,
    orphan: note.orphan,
    warnCount: 0,
    issues: [],
    children: [],
  };
}

function sortTree(nodes: TopicTreeNode[]): void {
  nodes.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
    return left.title.localeCompare(right.title, "zh-CN");
  });
  for (const node of nodes) sortTree(node.children);
}

function aggregateDirectory(node: TopicTreeNode): { topicCount: number; allOrphan: boolean } {
  let topicCount = 0;
  let orphanCount = 0;
  for (const child of node.children) {
    if (child.kind === "topic") {
      topicCount += 1;
      if (child.orphan) orphanCount += 1;
    } else {
      const summary = aggregateDirectory(child);
      topicCount += summary.topicCount;
      if (summary.allOrphan) orphanCount += summary.topicCount;
    }
    node.backlink += child.backlink;
    node.outlink += child.outlink;
  }
  node.topicCount = topicCount;
  const allOrphan = topicCount > 0 && orphanCount === topicCount;
  node.orphan = allOrphan;
  return { topicCount, allOrphan };
}

/**
 * 按 `知识库/主题/` 的目录段构建主题树。
 * 只收 wiki_type === "topic" 的笔记；目录分组节点按目录段生成。
 * 类型计数为「目录内计数」：子树内非主题笔记按 wiki_type 聚合，不是双链目标口径。
 */
export function buildTopicTree(
  notes: KnowledgeVaultIndexNote[],
  audit: KnowledgeAuditReport | null,
): TopicTreeNode[] {
  const normalizedNotes = notes.map((note) => ({ ...note, relative_path: normalizePath(note.relative_path) }));
  const topicNotes = normalizedNotes.filter(
    (note) => note.wiki_type === "topic" && note.relative_path.startsWith(TOPIC_ROOT),
  );
  if (topicNotes.length === 0) return [];

  const roots: TopicTreeNode[] = [];
  const directories = new Map<string, TopicTreeNode>();

  for (const note of topicNotes) {
    const directory = dirname(note.relative_path);
    let siblings = roots;
    let currentPath = TOPIC_ROOT_DIR;
    const relativeDirectory = directory.slice(TOPIC_ROOT.length);
    for (const segment of relativeDirectory.split("/").filter(Boolean)) {
      currentPath = `${currentPath}/${segment}`;
      let node = directories.get(currentPath);
      if (!node) {
        node = makeDirectoryNode(currentPath, segment);
        directories.set(currentPath, node);
        siblings.push(node);
      }
      siblings = node.children;
    }
    siblings.push(makeTopicNode(note, directory));
  }

  for (const [directory, node] of directories) {
    const scoped = otherTypeNotes(normalizedNotes, directory);
    node.noteCount = scoped.length;
    node.typeCounts = typeCounts(scoped);
    node.issues = issuesInDirectory(audit, directory);
    node.warnCount = node.issues.filter((issue) => issue.severity === "warn").length;
  }

  const assignTopics = (nodes: TopicTreeNode[]) => {
    for (const node of nodes) {
      if (node.kind === "topic") {
        const scoped = otherTypeNotes(normalizedNotes, node.directory);
        node.noteCount = scoped.length;
        node.typeCounts = typeCounts(scoped);
        node.issues = issuesInDirectory(audit, node.directory);
        node.warnCount = node.issues.filter((issue) => issue.severity === "warn").length;
      } else {
        assignTopics(node.children);
      }
    }
  };
  assignTopics(roots);

  sortTree(roots);
  for (const node of roots) {
    if (node.kind === "directory") aggregateDirectory(node);
  }
  return roots;
}

/** 按 wiki_type 聚合计数；缺类型的旧笔记归入空键，界面显示为「未分类」。 */
export function typeCounts(notes: KnowledgeVaultIndexNote[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const note of notes) {
    const key = note.wiki_type || "";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * 关联条目口径：只看 resolved 且目标仍在索引内的链接，按目标笔记类型聚合。
 * 链接本身不带类型，所以必须同时传入索引笔记。
 */
export function relatedTypeCounts(
  links: KnowledgeVaultIndexLink[],
  notes: KnowledgeVaultIndexNote[],
): Record<string, number> {
  const typeByPath = new Map(
    notes.map((note) => [normalizePath(note.relative_path), note.wiki_type || ""]),
  );
  const counts: Record<string, number> = {};
  for (const link of links) {
    if (link.status !== "resolved" || !link.target_path) continue;
    const targetPath = normalizePath(link.target_path);
    if (!typeByPath.has(targetPath)) continue;
    const key = typeByPath.get(targetPath) ?? "";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export interface ObservationInput {
  index: KnowledgeVaultIndex | null;
  audit: KnowledgeAuditReport | null;
  quality: KnowledgeQualityReport | null;
  failures: WikiConsolidationFailureSummary | null;
}

function signal(value: number, anomaly: boolean): SignalValue {
  return { value, anomaly };
}

/**
 * 观察信号六项。只做比值与计数，不合成评分。
 * quality 暂不参与六项信号，保留在入参里与 KUI-06 的过期清单对齐。
 */
export function observeSignals({ index, audit, quality, failures }: ObservationInput): ObservationSignals {
  void quality;
  const notes = index?.notes ?? [];
  const statsNotes = index?.stats?.notes ?? 0;
  const totalNotes = statsNotes > 0 ? statsNotes : notes.length;

  const themeBuckets = new Map<string, number>();
  for (const note of notes) {
    const path = normalizePath(note.relative_path);
    if (!path.startsWith(TOPIC_ROOT)) continue;
    const relative = path.slice(TOPIC_ROOT.length);
    const bucket = relative.includes("/") ? relative.split("/")[0] : "";
    themeBuckets.set(bucket, (themeBuckets.get(bucket) ?? 0) + 1);
  }
  const largestTheme = Math.max(0, ...themeBuckets.values());
  const topicConcentration = totalNotes > 0 ? largestTheme / totalNotes : 0;

  const orphanCount = (index?.stats?.orphans ?? 0) > 0
    ? index?.stats?.orphans ?? 0
    : notes.filter((note) => note.orphan).length;
  const orphanRate = totalNotes > 0 ? orphanCount / totalNotes : 0;

  const sourceCoverage = notes.length > 0
    ? notes.filter((note) => note.sources.length > 0).length / notes.length
    : 1;

  const auditWarnCount = (audit?.issues ?? []).filter((issue) => issue.severity === "warn").length;
  const gapCounts = audit?.counts?.retrieval_gap;
  const gapFromIssues = (audit?.issues ?? []).filter((issue) => issue.kind === "retrieval_gap").length;
  const retrievalGapCount =
    typeof gapCounts === "number" && gapCounts > 0 ? gapCounts : gapFromIssues;
  const consolidationFailedBatches = failures?.failed_batches ?? 0;

  return {
    topicConcentration: signal(
      topicConcentration,
      topicConcentration > SIGNAL_THRESHOLDS.topicConcentration,
    ),
    orphanRate: signal(orphanRate, orphanRate > SIGNAL_THRESHOLDS.orphanRate),
    sourceCoverage: signal(sourceCoverage, sourceCoverage < SIGNAL_THRESHOLDS.sourceCoverage),
    auditWarnCount: signal(auditWarnCount, auditWarnCount > SIGNAL_THRESHOLDS.auditWarnCount),
    retrievalGapCount: signal(
      retrievalGapCount,
      retrievalGapCount > SIGNAL_THRESHOLDS.retrievalGapCount,
    ),
    consolidationFailedBatches: signal(
      consolidationFailedBatches,
      consolidationFailedBatches > SIGNAL_THRESHOLDS.consolidationFailedBatches,
    ),
  };
}
