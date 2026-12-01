/** KUI-05 研究工作台的纯函数层。
 *
 * 研究页需要复用检索链路与范围映射，但不依赖 React；把发送前的档位判定、
 * 范围面板的数据派生和预算展示放在这里，便于 node --experimental-strip-types 单测。
 */

import { contextToPayload } from "./knowledgeContextStore.ts";
import { classifyQueryMode, type KnowledgeQueryClassification } from "./knowledgeRetrieval.ts";
import type {
  KnowledgeContextPayload,
  KnowledgeContextState,
} from "./knowledgeRetrieval";
import type { KnowledgeDeepQueryResponse, KnowledgeVaultIndexNote } from "./types";

/** 研究上下文固定键：与首页对话线程隔离，不读也不写对话线程的范围。 */
export const RESEARCH_THREAD_ID = "knowledge-research";

export interface KnowledgeResearchPlan {
  classification: KnowledgeQueryClassification;
  mode: KnowledgeQueryClassification["mode"];
  payload: KnowledgeContextPayload;
}

/** 发送前的确定性组合：范围 → 宿主参数，问句 → fast/deep 档位。 */
export function planKnowledgeResearchSend(
  text: string,
  context: KnowledgeContextState | unknown,
): KnowledgeResearchPlan {
  const classification = classifyQueryMode(text);
  return {
    classification,
    mode: classification.mode,
    payload: contextToPayload(context),
  };
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

/** 主题页列表（仅 wiki_type=topic 且位于主题目录）。 */
export function researchTopics(notes: readonly KnowledgeVaultIndexNote[]): KnowledgeVaultIndexNote[] {
  return notes
    .filter(
      (note) =>
        note.wiki_type === "topic" && normalizePath(note.relative_path).startsWith("知识库/主题/"),
    )
    .slice()
    .sort((left, right) => (left.relative_path < right.relative_path ? -1 : 1));
}

/** 选中主题下的知识点：同目录及子树内的非主题笔记。 */
export function researchTopicNotes(
  notes: readonly KnowledgeVaultIndexNote[],
  topicPath: string,
): KnowledgeVaultIndexNote[] {
  const normalized = normalizePath(topicPath.trim());
  if (!normalized) return [];
  const directory = dirname(normalized);
  return notes
    .filter((note) => {
      const path = normalizePath(note.relative_path);
      return note.wiki_type !== "topic" && (path === directory || path.startsWith(directory + "/"));
    })
    .slice()
    .sort((left, right) => (left.relative_path < right.relative_path ? -1 : 1));
}

/** 知识点所属主题页；找不到时返回空串，界面按「未选择主题」处理。 */
export function researchTopicForNote(
  notes: readonly KnowledgeVaultIndexNote[],
  notePath: string,
): string {
  const normalized = normalizePath(notePath.trim());
  if (!normalized) return "";
  const topic = notes
    .filter((note) => note.wiki_type === "topic")
    .map((note) => ({ note, directory: dirname(normalizePath(note.relative_path)) }))
    .filter(({ directory }) => normalized.startsWith(directory + "/"))
    .sort((left, right) => right.directory.length - left.directory.length)[0];
  return topic ? normalizePath(topic.note.relative_path) : "";
}

export interface ResearchBudgetView {
  used: number;
  cap: number;
  /** 0–100 的整数百分比；cap 非正数时为 null。 */
  percent: number | null;
  /** 超过 90% 时界面用琥珀色提示。 */
  warn: boolean;
}

export function researchBudgetView(used: number, cap: number): ResearchBudgetView {
  const safeUsed = Number.isFinite(used) && used > 0 ? used : 0;
  const safeCap = Number.isFinite(cap) && cap > 0 ? cap : 0;
  const percent = safeCap > 0 ? Math.min(100, Math.round((safeUsed / safeCap) * 100)) : null;
  return {
    used: safeUsed,
    cap: safeCap,
    percent,
    warn: percent !== null && percent > 90,
  };
}

/** 深度档没有命中且没有缺口时，本轮不会注入任何知识库上下文。 */
export function researchContextIsEmpty(deep: KnowledgeDeepQueryResponse): boolean {
  return deep.hits.length === 0 && deep.gaps.length === 0;
}
