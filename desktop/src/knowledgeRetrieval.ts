/** 对话自动检索知识库（OD-ARCH-141 S5）。
 *
 * 纯函数：意图判定、上下文拼装与引用记录。不依赖 React/Tauri，便于 node 单测。
 */

import type {
  KnowledgeDeepQueryResponse,
  KnowledgeVaultNote,
  KnowledgeVaultSearchHit,
  KnowledgeVaultSearchResponse,
} from "./types";

export interface KnowledgeCitation {
  title: string;
  relative_path: string;
  /** 深度档记录这条引用来自 Wiki 页还是 raw/ 回溯段。快速档保持原形态。 */
  kind?: "wiki" | "source";
  role?: "hit" | "adjacent" | "entity" | string;
  source_id?: string;
}

const INTENT_WORDS = [
  "规定",
  "制度",
  "流程",
  "怎么办",
  "依据",
  "办法",
  "条例",
  "通知",
  "标准",
  "政策",
  "专项检查",
  "审批",
  "频次",
  "处置",
];

export const KNOWLEDGE_CONTEXT_MAX_CHARS = 3000;
export const KNOWLEDGE_MAX_HITS = 3;
export const KNOWLEDGE_MAX_CARDS = 2;
/** 关联档上限：命中页 + 邻接页 + 实体页。 */
export const KNOWLEDGE_RELATED_CONTEXT_MAX_CHARS = 8000;
/** 深度档上限：关联档结果 + raw/ Source 回溯段。 */
export const KNOWLEDGE_DEEP_CONTEXT_MAX_CHARS = 16000;

export type KnowledgeQueryMode = "fast" | "deep";

export interface KnowledgeQueryClassification {
  mode: KnowledgeQueryMode;
  reasons: string[];
}

/** 显式深度标记：出现任意一个就进入深度档。 */
const DEEP_MARKERS = [
  "深入研究",
  "详细分析",
  "综合分析",
  "深度分析",
  "全面分析",
  "对比",
  "比较",
  "冲突",
  "两种说法",
  "梳理",
  "清单",
  "提纲",
  "自查",
  "逐项",
  "研究",
  "分析",
];

/** 主题词表按 Wiki 页标题与常用实体词维护；长词优先，嵌套短词不重复计数。 */
const TOPIC_WORDS = [
  "专项检查",
  "材料归档",
  "考核评分",
  "讲话稿写作",
  "季度迎检案例",
  "季度迎检",
  "市档案馆",
  "异地调档备案",
  "异地调档",
  "三审三校",
  "材料核对",
  "材料核对流程",
  "留痕管理",
  "跨馆调阅",
  "调档",
  "备案",
  "归档",
  "调阅",
  "评分",
  "档案",
  "检查",
  "迎检",
  "报送",
  "抽样",
  "核对",
  "讲话稿",
];

/**
 * Plan 6 档位判定。只返回用户可感知的两档：关联扩展是宿主深度命令内部自动执行的
 * 中间阶段，不单独要求用户选择；深度档额外触发 Source 回溯与缺口报告。显式标记
 * 或多主题命中进入深度档。
 */
export function classifyQueryMode(text: string): KnowledgeQueryClassification {
  const value = text.trim();
  const lower = value.toLowerCase();
  const marker = DEEP_MARKERS.find((word) => lower.includes(word.toLowerCase()));
  if (marker) {
    return { mode: "deep", reasons: [`显式标记：${marker}`] };
  }
  const matched = TOPIC_WORDS.filter((word) => lower.includes(word.toLowerCase())).sort(
    (a, b) => b.length - a.length,
  );
  const topics: string[] = [];
  for (const word of matched) {
    if (topics.some((topic) => topic.includes(word))) continue;
    topics.push(word);
  }
  if (topics.length >= 2) {
    return {
      mode: "deep",
      reasons: [`命中 ${topics.length} 个主题：${topics.join("、")}`],
    };
  }
  if (topics.length === 1) {
    return { mode: "fast", reasons: [`快速档：命中主题「${topics[0]}」`] };
  }
  return { mode: "fast", reasons: ["快速档：未命中深度标记与多主题"] };
}

/** 词表命中或显式 @知识库 才检索；其余普通对话不消耗 token。 */
export function detectKnowledgeIntent(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (value.includes("@知识库")) return true;
  return INTENT_WORDS.some((word) => value.includes(word));
}

/**
 * 检索命令只做字面子串匹配，不能把整句问话直接当关键词。
 * 取问句中最长的知识意图词（如「专项检查的流程是什么」→「专项检查」）；
 * 显式 @知识库 但没有内容时返回空串，调用方应跳过检索而不是返回全库。
 */
export function knowledgeSearchKeyword(text: string): string {
  const value = text.replace(/@知识库/g, " ").trim();
  if (!value) return "";
  const matches = INTENT_WORDS.filter((word) => value.includes(word)).sort(
    (a, b) => b.length - a.length,
  );
  return matches[0] ?? value;
}

/** 只注入 AI 建的知识卡，避免把 inbox 原文、用户笔记或索引页带进回答上下文。 */
export function isKnowledgeCardPath(relativePath: string): boolean {
  const path = relativePath.replace(/\\/g, "/");
  return /^知识库\/(概念|方法|案例|总结|主题)\/[^/]+\.md$/i.test(path);
}

export function filterKnowledgeHits(hits: KnowledgeVaultSearchHit[]): KnowledgeVaultSearchHit[] {
  return hits.filter((hit) => isKnowledgeCardPath(hit.relative_path));
}

/** OD-KB-201 S5：命中口径必须区分「知识卡」与「原始资料/索引行」。 */
export function knowledgeNoticeText(totalHits: number, cardHits: number, cited: number): string {
  if (totalHits <= 0) {
    return "知识库没有命中相关条目；本轮未注入知识库上下文。";
  }
  if (cardHits <= 0) {
    return `知识库检索命中 ${totalHits} 条原始资料/索引行，但未命中 AI 知识卡；本轮未注入卡片上下文。`;
  }
  const extra = Math.max(0, totalHits - cardHits);
  const suffix = extra > 0 ? `另有 ${extra} 条原始资料/索引行命中，未注入。` : "";
  return `已检索知识库：${cardHits} 张知识卡命中，引用 ${cited} 张卡。${suffix}`;
}

export function citationTitle(hit: KnowledgeVaultSearchHit | KnowledgeVaultNote): string {
  const name = hit.file_name;
  return name.replace(/\.(md|markdown|txt)$/i, "");
}

export function citationsFromHits(hits: KnowledgeVaultSearchHit[], cards: number): KnowledgeCitation[] {
  return hits.slice(0, cards).map((hit) => ({
    title: citationTitle(hit),
    relative_path: hit.relative_path,
  }));
}

/** 只拼入命中的卡正文（最多两张），超过 3000 字截断并显式标注。 */
export function buildKnowledgeContext(
  hits: KnowledgeVaultSearchHit[],
  notes: KnowledgeVaultNote[],
  limit = KNOWLEDGE_CONTEXT_MAX_CHARS,
): string {
  if (hits.length === 0) return "";
  const cardHits = filterKnowledgeHits(hits).slice(0, KNOWLEDGE_MAX_CARDS);
  if (cardHits.length === 0) return "";
  const byPath = new Map(notes.map((note) => [note.relative_path, note]));
  const lines: string[] = [
    "以下为知识库检索结果（仅用于本轮回答；引用必须与卡片原文一致，不得编造条文）：",
  ];
  for (const hit of cardHits) {
    lines.push(`- ${citationTitle(hit)}（${hit.relative_path}）`);
    const note = byPath.get(hit.relative_path);
    const body = (note?.content ?? hit.snippet ?? "").trim();
    if (body) lines.push(body);
    lines.push("");
  }
  const joined = lines.join("\n");
  if (joined.length <= limit) return joined;
  return joined.slice(0, Math.max(0, limit - 20)) + "\n…（知识库上下文已按上限截断）";
}

/** 给调用方一个稳定的“是否注入”判断，避免把空上下文塞进提示词。 */
export function knowledgeContextFor(
  response: KnowledgeVaultSearchResponse | null,
  notes: KnowledgeVaultNote[],
  deep?: KnowledgeDeepQueryResponse | null,
): { context: string; citations: KnowledgeCitation[] } {
  if (deep) return deepKnowledgeContext(deep);
  if (!response || response.hits.length === 0) return { context: "", citations: [] };
  const hits = filterKnowledgeHits(response.hits).slice(0, KNOWLEDGE_MAX_HITS);
  if (hits.length === 0) return { context: "", citations: [] };
  const usedHits = hits.slice(0, KNOWLEDGE_MAX_CARDS);
  const paths = new Set(usedHits.map((hit) => hit.relative_path));
  const usedNotes = notes.filter((note) => paths.has(note.relative_path));
  return {
    context: buildKnowledgeContext(hits, usedNotes),
    citations: citationsFromHits(usedHits, usedHits.length),
  };
}

function roleLabel(role: string): string {
  if (role === "adjacent") return "邻接页";
  if (role === "entity") return "实体页";
  return "命中页";
}

function rawFileTitle(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.replace(/\.(md|markdown|txt)$/i, "");
}

/** 深度档引用：Wiki 页按命中/邻接/实体记录，raw/ 回溯段单列来源。 */
export function citationsFromDeep(response: KnowledgeDeepQueryResponse): KnowledgeCitation[] {
  const citations: KnowledgeCitation[] = [];
  for (const page of response.hits) {
    citations.push({
      title: page.title,
      relative_path: page.relative_path,
      kind: "wiki",
      role: page.role,
    });
  }
  for (const source of response.sources_trace) {
    if (!source.raw_path) continue;
    citations.push({
      title: rawFileTitle(source.raw_path),
      relative_path: source.raw_path,
      kind: "source",
      source_id: source.source_id,
    });
  }
  return citations;
}

/** 组装深度档上下文：Wiki 页正文 + 邻接关系 + Source 相关段落 + 缺口。 */
export function buildDeepKnowledgeContext(
  response: KnowledgeDeepQueryResponse,
  limit = KNOWLEDGE_DEEP_CONTEXT_MAX_CHARS,
): string {
  const lines: string[] = [
    "以下为知识库深度检索结果（仅用于本轮回答；引用必须与原文一致，不得编造条文）：",
  ];
  for (const page of response.hits) {
    lines.push(`- ${page.title}（${page.relative_path}｜${roleLabel(page.role)}）`);
    if (page.content.trim()) lines.push(page.content.trim());
    lines.push("");
  }
  if (response.adjacency.length > 0) {
    lines.push("邻接关系：");
    for (const edge of response.adjacency) {
      lines.push(`- ${edge.from_path} → ${edge.to_path}（${edge.kind === "backlink" ? "反链" : "出链"}）`);
    }
    lines.push("");
  }
  if (response.sources_trace.length > 0) {
    lines.push("原始资料回溯（raw/ 只读）：");
    for (const source of response.sources_trace) {
      const path = source.raw_path || "（未解析）";
      lines.push(`- ${source.source_id} ← ${source.wiki_path} → ${path}`);
      if (source.excerpt.trim()) lines.push(source.excerpt.trim());
      else if (source.status !== "resolved") lines.push(`（${source.status}，未提供段落）`);
      lines.push("");
    }
  }
  if (response.gaps.length > 0) {
    lines.push("检索缺口（回答时必须如实说明）：");
    for (const gap of response.gaps) lines.push(`- ${gap}`);
  }
  const joined = lines.join("\n").trim();
  if (joined.length <= limit) return joined;
  return joined.slice(0, Math.max(0, limit - 20)) + "\n…（知识库上下文已按上限截断）";
}

function deepKnowledgeContext(response: KnowledgeDeepQueryResponse): {
  context: string;
  citations: KnowledgeCitation[];
} {
  if (response.hits.length === 0 && response.gaps.length === 0) {
    return { context: "", citations: [] };
  }
  const context = buildDeepKnowledgeContext(response);
  return { context, citations: citationsFromDeep(response) };
}

/** HomeChat 一行档位提示：说明用了哪档、引用与回溯数量、缺口首条。 */
export function knowledgeTierNoticeText(
  classification: KnowledgeQueryClassification,
  cited: number,
  gaps: string[],
  traceCount: number,
): string {
  const modeLabel = classification.mode === "deep" ? "深度档" : "快速档";
  const reason = classification.reasons[0] ? `（${classification.reasons[0]}）` : "";
  const trace = traceCount > 0 ? `，raw 回溯 ${traceCount} 段` : "";
  const gap = gaps.length > 0 ? `；缺口 ${gaps.length} 项：${gaps[0]}` : "；未发现检索缺口";
  return `知识检索：${modeLabel}${reason}，引用 ${cited} 处${trace}${gap}。`;
}

/**
 * KUI-01 Context Bridge 的共享类型。
 *
 * store 只持久化用户显式选择的范围、过滤条件与锁定状态；这里定义的字段同时是
 * contextToPayload 的输入契约，避免 store 与检索层各写一套同名类型。
 */
export type KnowledgeScope = "global" | "topic" | "knowledge" | "multi" | "filtered";

export interface KnowledgeContextFilters {
  tags: string[];
  wiki_types: string[];
}

export interface KnowledgeContextState {
  scope: KnowledgeScope;
  /** topic / multi 范围的主题页路径，例如「知识库/主题/专项检查.md」。 */
  topic_paths: string[];
  /** knowledge 范围的单篇路径；v1 发送时降级为其所属主题标题。 */
  knowledge_paths: string[];
  filters: KnowledgeContextFilters;
  locked: boolean;
}

/** 发送给既有宿主命令的 payload：topic_hints 走深度档，filters 走快速档。 */
export interface KnowledgeContextPayload {
  topic_hints: string[];
  filters: {
    tags: string[];
    wiki_type: string;
  };
}
