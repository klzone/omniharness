/**
 * KUI-01 引用定位通道：只保留一条待处理请求，不写 localStorage。
 *
 * HomeChat 点击引用时写入路径（可带行号），知识库页挂载后取走并清除。
 * 同一时刻只消费最近一次点击，避免把一串引用同时塞进页面。
 */

export interface KnowledgeFocus {
  relativePath: string;
  line?: number;
}

let pendingFocus: KnowledgeFocus | null = null;

export function requestKnowledgeFocus(relativePath: string, line?: number): void {
  const path = relativePath.trim();
  if (!path) return;
  pendingFocus = {
    relativePath: path,
    line: typeof line === "number" && Number.isFinite(line) && line > 0 ? line : undefined,
  };
}

export function takeKnowledgeFocus(): KnowledgeFocus | null {
  const focus = pendingFocus;
  pendingFocus = null;
  return focus;
}
