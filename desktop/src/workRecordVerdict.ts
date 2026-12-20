// 历史消息里的模型判定块清洗。
//
// 只保留显示层：从模型回复里切出 <omnidesk-verdict> 判定块，
// 流式渲染时同步剥掉，任何时候都不把判定块露给用户。

const VERDICT_OPEN = "<omnidesk-verdict>";
const VERDICT_CLOSE = "</omnidesk-verdict>";

/** 从模型完整回复里切出「给人看的正文」与判定块原文。 */
function splitVerdict(text: string): { visible: string; block: string | null } {
  const raw = text ?? "";
  const openAt = raw.indexOf(VERDICT_OPEN);
  if (openAt < 0) return { visible: raw, block: null };
  const bodyStart = openAt + VERDICT_OPEN.length;
  const closeAt = raw.indexOf(VERDICT_CLOSE, bodyStart);
  const before = raw.slice(0, openAt);
  if (closeAt < 0) {
    // 还没写完（流式）：把未闭合的块从显示里藏掉，避免用户看到半截 JSON。
    return { visible: before, block: null };
  }
  const after = raw.slice(closeAt + VERDICT_CLOSE.length);
  const visible = (before + after).replace(/\n{3,}/g, "\n\n").trim();
  return { visible, block: raw.slice(bodyStart, closeAt) };
}

/** 显示用正文：任何时候都不会把判定块露出来。 */
export function verdictDisplayText(text: string): string {
  return splitVerdict(text).visible;
}
