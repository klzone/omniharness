/**
 * KUI-04 Explorer 演进视图的纯函数。
 *
 * 数据来自 Wiki 台账：最近更新是新到旧，按页历史是旧到新。这里统一先按时间
 * 升序排好再交给 buildHistoryTimeline，由后者反转为新到旧的展示行，避免两种
 * 入参顺序产生不同结果。路径过滤只做前缀匹配，不读索引、不发命令。
 */

import { buildHistoryTimeline, type HistoryTimelineRow } from "./knowledgeWikiView.ts";
import type { WikiHistoryEntry } from "./types.ts";

export interface EvolutionTimelineRow extends HistoryTimelineRow {
  path: string;
  at: string;
}

export interface EvolutionDateGroup {
  date: string;
  rows: EvolutionTimelineRow[];
}

export function normalizeEvolutionPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * 选中主题或知识点对应的路径前缀。主题页的文件名去掉 .md 后也能匹配同名前缀
 * 下的子笔记，知识点只匹配自身。
 */
export function evolutionPathPrefix(selectedPath: string | null): string | null {
  const trimmed = selectedPath?.trim();
  if (!trimmed) return null;
  return normalizeEvolutionPath(trimmed).replace(/\.md$/i, "");
}

/** 按当前选中项过滤最近更新；未选中时返回全部。 */
export function filterEvolutionUpdates(
  entries: WikiHistoryEntry[],
  selectedPath: string | null,
): WikiHistoryEntry[] {
  const prefix = evolutionPathPrefix(selectedPath);
  if (!prefix) return entries;
  return entries.filter((entry) => {
    const entryPath = normalizeEvolutionPath(entry.path);
    const entryBase = entryPath.replace(/\.md$/i, "");
    return entryBase === prefix || entryPath.startsWith(`${prefix}/`);
  });
}

function entryTime(entry: WikiHistoryEntry): number | null {
  const value = Date.parse(entry.at);
  return Number.isNaN(value) ? null : value;
}

/** 稳定升序：无法解析的时间排在最前，相同时间保留原台账顺序。 */
export function orderHistoryEntries(entries: WikiHistoryEntry[]): WikiHistoryEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const leftTime = entryTime(left.entry);
      const rightTime = entryTime(right.entry);
      if (leftTime === null && rightTime === null) return left.index - right.index;
      if (leftTime === null) return -1;
      if (rightTime === null) return 1;
      return leftTime - rightTime || left.index - right.index;
    })
    .map(({ entry }) => entry);
}

/** 生成带路径字段的时间线行，排序与 restorable 判定沿用 buildHistoryTimeline。 */
export function buildEvolutionRows(
  entries: WikiHistoryEntry[],
  currentSha256: string,
): EvolutionTimelineRow[] {
  const ordered = orderHistoryEntries(entries);
  const rows = buildHistoryTimeline(ordered, currentSha256);
  const entryByKey = new Map(
    ordered.map((entry, index) => [`${entry.at}-${entry.new_sha256 ?? ""}-${index}`, entry]),
  );
  return rows.map((row, index) => {
    const entry = entryByKey.get(row.key) ?? ordered[ordered.length - 1 - index];
    return {
      ...row,
      path: entry?.path ?? "",
      at: entry?.at ?? "",
    };
  });
}

export function evolutionDateLabel(timeText: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(timeText);
  return match ? match[1] : "时间未知";
}

/** 展示行已按新到旧排列，按日期切成连续分组。 */
export function groupTimelineByDate(rows: EvolutionTimelineRow[]): EvolutionDateGroup[] {
  const groups: EvolutionDateGroup[] = [];
  for (const row of rows) {
    const date = evolutionDateLabel(row.timeText);
    const last = groups[groups.length - 1];
    if (last && last.date === date) {
      last.rows.push(row);
    } else {
      groups.push({ date, rows: [row] });
    }
  }
  return groups;
}

export function buildEvolutionTimeline(
  entries: WikiHistoryEntry[],
  currentSha256 = "",
): EvolutionDateGroup[] {
  return groupTimelineByDate(buildEvolutionRows(entries, currentSha256));
}
