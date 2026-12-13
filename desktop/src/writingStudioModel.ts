// 写作台（OD-WT-900）的纯逻辑：流式增量、落纸动作、书架摘要与模式判定。
// 不依赖 React 或宿主，便于用 node --test 覆盖取消与失败路径。

export type WritingMode = "light" | "formal";

export type DropActionKind = "fill" | "append" | "replace";

export interface DropAction {
  kind: DropActionKind;
  label: string;
}

/** 从模型输出的（可能尚未闭合的）JSON 中取出 reply 字符串，供逐字渲染。 */
export function extractStreamingReply(raw: string): string {
  if (!raw) return "";
  const fence = raw.match(/^\s*```(?:json)?\s*/i);
  const body = fence ? raw.slice(fence[0].length) : raw;
  const key = body.search(/"reply"\s*:\s*"/);
  if (key < 0) {
    const plain = body.trimStart();
    // JSON 还没走到 reply 字段时显示空，不把花括号堆进对话框。
    if (plain.startsWith("{") || plain.startsWith("[")) return "";
    return plain.replace(/\s*```\s*$/, "");
  }
  let index = body.indexOf(":", key) + 1;
  while (index < body.length && body[index] !== '"') index += 1;
  if (index >= body.length) return "";
  index += 1;
  let out = "";
  while (index < body.length) {
    const ch = body[index];
    if (ch === "\\") {
      const next = body[index + 1];
      if (next === undefined) break;
      if (next === "n") {
        out += "\n";
        index += 2;
        continue;
      }
      if (next === "t") {
        out += "\t";
        index += 2;
        continue;
      }
      if (next === "r") {
        out += "\r";
        index += 2;
        continue;
      }
      if (next === '"' || next === "\\" || next === "/") {
        out += next;
        index += 2;
        continue;
      }
      if (next === "u") {
        const hex = body.slice(index + 2, index + 6);
        if (hex.length < 4) break;
        const code = Number.parseInt(hex, 16);
        if (Number.isNaN(code)) {
          out += "u";
          index += 2;
          continue;
        }
        out += String.fromCharCode(code);
        index += 6;
        continue;
      }
      out += next;
      index += 2;
      continue;
    }
    if (ch === '"') break;
    out += ch;
    index += 1;
  }
  return out;
}

/** 只接受当前任务、且 seq 严格递增的事件，避免旧任务或乱序帧串台。 */
export function shouldAcceptTaskEvent(
  activeTaskId: string | null,
  eventTaskId: string,
  seq: number,
  lastSeq: number,
): boolean {
  if (!activeTaskId || eventTaskId !== activeTaskId) return false;
  return Number.isFinite(seq) && seq > lastSeq;
}

/** 取消或失败时保留已输出片段，并给出明确标注。 */
export function streamingFailure(
  partial: string,
  message: string,
): { reply: string; error: string } {
  const stopped = /已停止|取消|cancelled|interrupted|aborted/i.test(message);
  return {
    reply: partial.trimEnd(),
    error: stopped ? "已中止生成，已保留此前输出。" : "生成失败：" + message,
  };
}

/** 根据稿纸与选区状态决定一键落纸的文案。 */
export function dropActionFor(content: string, selection: string | null): DropAction {
  if (!content.trim()) return { kind: "fill", label: "铺入画布" };
  const picked = selection?.trim() ?? "";
  if (picked && content.includes(picked)) return { kind: "replace", label: "替换选中段" };
  return { kind: "append", label: "插入末尾" };
}

/** 末尾追加时保留原有段落，空稿纸直接成为正文。 */
export function appendParagraphs(content: string, addition: string): string {
  const head = content.replace(/\s+$/, "");
  const tail = addition.trim();
  if (!head) return tail;
  if (!tail) return content;
  return head + "\n\n" + tail;
}

/** 书架卡片的首句摘录；没有正文时返回空串，由界面给轻提示。 */
export function firstSentence(content: string, limit = 72): string {
  const flat = content.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const match = flat.match(/^.*?[。！？!?]/);
  const sentence = (match?.[0] ?? flat).trim();
  const chars = Array.from(sentence);
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : sentence;
}

/** 按中文阅读速度估算分钟数，至少 1 分钟。 */
export function readingMinutes(words: number): number {
  if (!Number.isFinite(words) || words <= 0) return 1;
  return Math.max(1, Math.ceil(words / 400));
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 月日。 */
export function relativeTime(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return Math.floor(seconds / 60) + " 分钟前";
  if (seconds < 86400) return Math.floor(seconds / 3600) + " 小时前";
  if (seconds < 86400 * 7) return Math.floor(seconds / 86400) + " 天前";
  const date = new Date(at);
  return date.getMonth() + 1 + " 月 " + date.getDate() + " 日";
}

/**
 * 默认写作模式：
 * - 「自由写作」始终默认轻写作（不再因添加素材或分章被强行切进公文严肃模式）；
 * - 快速起稿默认轻写作；其余公文类型且含素材包或多章大纲时默认严肃材料。
 */
export function defaultWritingMode(
  task:
    | {
        document_type?: string;
        quick_start?: boolean;
        selected_material_ids?: string[];
        selected_knowledge_ids?: string[];
      }
    | null
    | undefined,
  sectionCount: number,
): WritingMode {
  if (!task) return "light";
  if (task.document_type === "自由写作") return "light";
  const packs =
    (task.selected_material_ids?.length ?? 0) + (task.selected_knowledge_ids?.length ?? 0);
  if (packs > 0) return "formal";
  if (sectionCount > 1) return "formal";
  if (task.quick_start) return "light";
  return "formal";
}
