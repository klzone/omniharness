/**
 * KUI-01 引用定位通道：只保留一条待处理请求，不写 localStorage。
 *
 * HomeChat 点击引用时写入路径（可带行号），知识库页挂载后取走并清除。
 * 同一时刻只消费最近一次点击，避免把一串引用同时塞进页面。
 */

export interface KnowledgeFocus {
  relativePath: string;
  line?: number;
  /** 带行号时默认进入编辑；搜索结果只要定位预览，可显式关掉。 */
  edit?: boolean;
}

/** 知识库页已挂载时，用事件把新的定位请求送进去。 */
export const KNOWLEDGE_FOCUS_EVENT = "omnidesk:knowledge-focus";

let pendingFocus: KnowledgeFocus | null = null;

export function requestKnowledgeFocus(relativePath: string, line?: number, edit = true): void {
  const path = relativePath.trim();
  if (!path) return;
  pendingFocus = {
    relativePath: path,
    line: typeof line === "number" && Number.isFinite(line) && line > 0 ? line : undefined,
    edit,
  };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(KNOWLEDGE_FOCUS_EVENT));
  }
}

export function takeKnowledgeFocus(): KnowledgeFocus | null {
  const focus = pendingFocus;
  pendingFocus = null;
  return focus;
}
