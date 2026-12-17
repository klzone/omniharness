import type {
  KnowledgeAuditReport,
  KnowledgeVaultFile,
  KnowledgeVaultIndex,
} from "./types";

export const EXPLORER_WIKI_TYPES = [
  "topic",
  "entity",
  "method",
  "case",
  "summary",
  "question",
  "concept",
] as const;

export const EXPLORER_WIKI_TYPE_LABELS: Record<string, string> = {
  topic: "主题",
  entity: "实体",
  method: "方法",
  case: "案例",
  summary: "总结",
  question: "问题",
  concept: "概念",
};

export interface ExplorerDirectoryNode {
  /** 完整目录路径；库根下直接存放的文件为空串。 */
  path: string;
  name: string;
  files: KnowledgeVaultFile[];
  children: ExplorerDirectoryNode[];
  /** 当前目录及子目录内的文件总数。 */
  fileCount: number;
}

export interface TopicCoverage {
  /** 归一化后的路径前缀，也是覆盖行与体系视图联动使用的标识。 */
  path: string;
  title: string;
  /** 该前缀下索引里的笔记数。 */
  noteCount: number;
  /** 只统计非空 wiki_type，键为原始类型值。 */
  typeCounts: Record<string, number>;
  orphan: number;
  noSource: number;
  brokenLink: number;
  ambiguousLink: number;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").trim();
}

function directoryOf(relativePath: string): string {
  const normalized = normalizePath(relativePath);
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) : "";
}

function directoryKeySegments(directory: string): string[] {
  return directory === "" ? [] : directory.split("/");
}

function compareNames(left: string, right: string): number {
  return left.localeCompare(right, "zh-CN");
}

function sortNode(node: ExplorerDirectoryNode): void {
  node.children.sort((left, right) => compareNames(left.name, right.name));
  node.files.sort((left, right) =>
    compareNames(left.file_name, right.file_name) ||
    compareNames(left.relative_path, right.relative_path),
  );
  for (const child of node.children) sortNode(child);
}

function countFiles(node: ExplorerDirectoryNode): number {
  node.fileCount = node.files.length;
  for (const child of node.children) node.fileCount += countFiles(child);
  return node.fileCount;
}

/**
 * 按 relative_path 的目录段把文件分组成树。
 * 同一路径出现多次时只保留第一条，避免扫描或搜索合并结果重复展示。
 */
export function groupByDirectory(files: KnowledgeVaultFile[]): ExplorerDirectoryNode[] {
  const seen = new Set<string>();
  const roots: ExplorerDirectoryNode[] = [];
  const nodes = new Map<string, ExplorerDirectoryNode>();

  const makeNode = (path: string, name: string): ExplorerDirectoryNode => {
    const existing = nodes.get(path);
    if (existing) return existing;
    const node: ExplorerDirectoryNode = {
      path,
      name,
      files: [],
      children: [],
      fileCount: 0,
    };
    nodes.set(path, node);
    return node;
  };

  for (const file of files) {
    const relativePath = normalizePath(file.relative_path);
    if (seen.has(relativePath)) continue;
    seen.add(relativePath);

    const directory = directoryOf(relativePath);
    const segments = directoryKeySegments(directory);
    if (segments.length === 0) {
      const root = makeNode("", "库根");
      if (!roots.includes(root)) roots.push(root);
      root.files.push(file);
      continue;
    }

    let parent: ExplorerDirectoryNode | null = null;
    let current = "";
    for (const segment of segments) {
      current = current === "" ? segment : `${current}/${segment}`;
      const node = makeNode(current, segment);
      if (parent === null) {
        if (!roots.includes(node)) roots.push(node);
      } else if (!parent.children.includes(node)) {
        parent.children.push(node);
      }
      parent = node;
    }
    parent?.files.push(file);
  }

  for (const root of roots) sortNode(root);
  for (const root of roots) countFiles(root);
  return roots;
}

function topicTitle(path: string): string {
  const last = path.split("/").pop() ?? path;
  return last.replace(/\.md$/i, "") || path;
}

function matchesPrefix(relativePath: string, prefix: string): boolean {
  if (relativePath === prefix) return true;
  // 主题前缀可以是去掉扩展名后的页路径；它同时覆盖该页本身与同名子目录。
  if (!prefix.toLowerCase().endsWith(".md") && relativePath === `${prefix}.md`) return true;
  return relativePath.startsWith(`${prefix}/`);
}

/** 与后端 check_no_source / check_orphan_pages 的知识库页面口径保持一致。 */
function isKnowledgePage(relativePath: string): boolean {
  return (
    relativePath.startsWith("知识库/") &&
    relativePath !== "知识库/索引.md" &&
    !relativePath.startsWith("知识库/.history/")
  );
}

/** 审计 location 可能是「路径:行号」，只取路径部分参与前缀归属。 */
function issuePath(location: string): string {
  return normalizePath(location).replace(/:\d+$/, "");
}

/**
 * 每个主题前缀下的类型分布与结构问题计数。
 * 只使用索引笔记的 wiki_type/orphan/sources 和审计 issue 的 kind/location，
 * 不引入连接度评分、覆盖率加权等新指标。
 */
export function coverageFor(
  paths: string[],
  index: KnowledgeVaultIndex | null,
  audit: KnowledgeAuditReport | null,
): TopicCoverage[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const path = normalizePath(raw).replace(/\/$/, "");
    if (!path || seen.has(path)) continue;
    seen.add(path);
    unique.push(path);
  }

  const notes = index?.notes ?? [];
  const issues = audit?.issues ?? [];

  return unique.map((path) => {
    const typeCounts: Record<string, number> = {};
    let noteCount = 0;
    let orphan = 0;
    let noSource = 0;

    for (const note of notes) {
      const relativePath = normalizePath(note.relative_path);
      if (!matchesPrefix(relativePath, path)) continue;
      noteCount += 1;
      if (note.wiki_type) {
        const kind = note.wiki_type.trim();
        if (kind) typeCounts[kind] = (typeCounts[kind] ?? 0) + 1;
      }
      if (!isKnowledgePage(relativePath)) continue;
      if (note.orphan) orphan += 1;
      if (note.sources.length === 0) noSource += 1;
    }

    let brokenLink = 0;
    let ambiguousLink = 0;
    for (const issue of issues) {
      const pathOfIssue = issuePath(issue.location);
      if (!pathOfIssue || !matchesPrefix(pathOfIssue, path)) continue;
      if (issue.kind === "broken_link") brokenLink += 1;
      if (issue.kind === "ambiguous_link") ambiguousLink += 1;
    }

    return {
      path,
      title: topicTitle(path),
      noteCount,
      typeCounts,
      orphan,
      noSource,
      brokenLink,
      ambiguousLink,
    };
  });
}
