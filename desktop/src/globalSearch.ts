import type { KnowledgeVaultSearchHit } from "./types/knowledge";

/** 首页搜索里，每条库命中的来源标签。 */
export type VaultHitSource =
  | "知识卡"
  | "原文"
  | "收件箱"
  | "原始资料"
  | "治理"
  | "库文档";

export interface HighlightPart {
  text: string;
  match: boolean;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

/** 只按库内约定分来源，不猜测文件内容。 */
export function vaultHitSource(path: string): VaultHitSource {
  const normalized = normalizePath(path);
  if (normalized.startsWith("知识库/原文/")) return "原文";
  if (normalized.startsWith("知识库/")) return "知识卡";
  if (normalized.startsWith("inbox/")) return "收件箱";
  if (normalized.startsWith("raw/")) return "原始资料";
  if (normalized.startsWith("governance/")) return "治理";
  return "库文档";
}

/** 列表标题取文件名，去掉 Markdown/文本扩展名。 */
export function vaultHitTitle(hit: KnowledgeVaultSearchHit): string {
  const name = hit.file_name || hit.relative_path.split("/").pop() || "未命名";
  return name.replace(/\.(md|markdown|txt)$/i, "") || "未命名";
}

/** 摘要压成单段，避免多行把结果行撑高。 */
export function compactSnippet(text: string | null | undefined, maxChars = 140): string {
  const compact = String(text ?? "").replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return compact.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

/** 大小写不敏感地切出命中片段，供界面逐段渲染。 */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const source = String(text ?? "");
  const needle = query.trim();
  if (!source || !needle) return source ? [{ text: source, match: false }] : [];
  const lower = source.toLocaleLowerCase();
  const target = needle.toLocaleLowerCase();
  const parts: HighlightPart[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const index = lower.indexOf(target, cursor);
    if (index < 0) break;
    if (index > cursor) parts.push({ text: source.slice(cursor, index), match: false });
    parts.push({ text: source.slice(index, index + needle.length), match: true });
    cursor = index + needle.length;
  }
  if (cursor < source.length) parts.push({ text: source.slice(cursor), match: false });
  return parts.length > 0 ? parts : [{ text: source, match: false }];
}
