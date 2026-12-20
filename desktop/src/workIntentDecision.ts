// 工作记录场景的历史意图标签清洗。
//
// 意图判定契约与路由决策已退役，这里只保留生产提示词与历史消息显示共用的常量与剥离函数。

export type { WorkIntentEffortEvidence } from "./modelEffortEvidence";

export const INTENT_OPEN = "<omnidesk-intent>";
export const INTENT_CLOSE = "</omnidesk-intent>";

/** 从历史回复里切出「给人看的正文」与意图块原文（流式未闭合时藏掉）。 */
function splitWorkIntentContract(text: string): { visible: string; block: string | null } {
  const raw = text ?? "";
  const openAt = raw.indexOf(INTENT_OPEN);
  if (openAt < 0) return { visible: raw, block: null };
  const bodyStart = openAt + INTENT_OPEN.length;
  const closeAt = raw.indexOf(INTENT_CLOSE, bodyStart);
  const before = raw.slice(0, openAt);
  if (closeAt < 0) return { visible: before, block: null };
  const after = raw.slice(closeAt + INTENT_CLOSE.length);
  const visible = (before + after).replace(/\n{3,}/g, "\n\n").trim();
  return { visible, block: raw.slice(bodyStart, closeAt) };
}

/** 显示层：任何时候都不把意图块露给用户（含流式半截）。 */
export function workIntentDisplayText(text: string): string {
  return splitWorkIntentContract(text).visible;
}
