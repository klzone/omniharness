/**
 * KUI-01 Context Bridge：AI 检索范围的唯一薄状态层。
 *
 * 约束（07-decisions.md 12.1 Q2）：
 *   * 按 thread 隔离，键为 omnidesk.knowledge.context.v1.<threadId>；
 *   * 只保存用户显式设置的范围、过滤条件与锁定状态，不保存知识正文；
 *   * 默认用 window.localStorage，读写失败时降级为内存运行，不影响检索。
 *
 * 纯函数（normalizeContext / serializeContext / parseStoredContext / contextToPayload）
 * 不依赖 React 与浏览器，便于 node --experimental-strip-types 单测。
 */

import type {
  KnowledgeContextFilters,
  KnowledgeContextPayload,
  KnowledgeContextState,
  KnowledgeScope,
} from "./knowledgeRetrieval";

export type {
  KnowledgeContextFilters,
  KnowledgeContextPayload,
  KnowledgeContextState,
  KnowledgeScope,
} from "./knowledgeRetrieval";

export const KNOWLEDGE_CONTEXT_STORAGE_PREFIX = "omnidesk.knowledge.context.v1";

const DEFAULT_THREAD_ID = "plain";

const SCOPES: readonly KnowledgeScope[] = [
  "global",
  "topic",
  "knowledge",
  "multi",
  "filtered",
];

function isKnowledgeScope(value: unknown): value is KnowledgeScope {
  return typeof value === "string" && (SCOPES as readonly string[]).includes(value);
}

function emptyContext(): KnowledgeContextState {
  return {
    scope: "global",
    topic_paths: [],
    knowledge_paths: [],
    filters: { tags: [], wiki_types: [] },
    locked: false,
  };
}

function normalizeThreadId(threadId: string | null | undefined): string {
  const value = (threadId ?? "").trim();
  return value || DEFAULT_THREAD_ID;
}

function textList(value: unknown): string[] {
  if (typeof value === "string") {
    const single = value.trim();
    return single ? [single] : [];
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (text) seen.add(text);
  }
  return [...seen];
}

function normalizeFilters(value: unknown): KnowledgeContextFilters {
  if (!value || typeof value !== "object") return { tags: [], wiki_types: [] };
  const record = value as Record<string, unknown>;
  return {
    tags: textList(record.tags),
    // 兼容单值 wiki_type 与多值 wiki_types；存储统一用数组。
    wiki_types: textList(record.wiki_types ?? record.wiki_type),
  };
}

/**
 * 把任意来源的对象收敛成合法范围。缺字段、未知 scope、空路径与空筛选一律回落 global，
 * 这样损坏的 localStorage 内容不会让检索带上半截范围。
 */
export function normalizeContext(value: unknown): KnowledgeContextState {
  if (!value || typeof value !== "object") return emptyContext();
  const record = value as Record<string, unknown>;
  const scope = isKnowledgeScope(record.scope) ? record.scope : "global";
  if (scope === "global") return emptyContext();

  const state: KnowledgeContextState = {
    scope,
    topic_paths: textList(record.topic_paths),
    knowledge_paths: textList(record.knowledge_paths),
    filters: normalizeFilters(record.filters),
    locked: Boolean(record.locked),
  };

  if (scope === "topic" && state.topic_paths.length === 0) return emptyContext();
  if (scope === "multi" && state.topic_paths.length === 0) return emptyContext();
  if (scope === "knowledge" && state.knowledge_paths.length === 0) return emptyContext();
  if (
    scope === "filtered" &&
    state.filters.tags.length === 0 &&
    state.filters.wiki_types.length === 0
  ) {
    return emptyContext();
  }
  return state;
}

/** 存盘格式与内存结构一致；序列化前先规范化，避免写入半截状态。 */
export function serializeContext(value: unknown): string {
  return JSON.stringify(normalizeContext(value));
}

/** 解析失败、空值或非对象一律返回 global，不向上抛错。 */
export function parseStoredContext(raw: string | null | undefined): KnowledgeContextState {
  if (!raw) return emptyContext();
  try {
    return normalizeContext(JSON.parse(raw));
  } catch {
    return emptyContext();
  }
}

/** 「知识库/主题/专项检查.md」→「专项检查」；只取文件名，不猜标题。 */
export function topicTitleFromPath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, "/");
  const name = normalized.split("/").filter(Boolean).pop() ?? "";
  return name.replace(/\.(md|markdown|txt)$/i, "");
}

/**
 * 范围 → 宿主命令参数的唯一映射。
 *
 *   * topic / multi：topic 页标题数组，供 knowledgeDeepQuery(text, topicHints)；
 *   * knowledge：v1 降级为所属主题标题（Q9 不新增宿主路径参数）；
 *   * filtered：只带 tags 与首个 wiki_type，供 knowledgeVaultSearch；
 *   * global：两者皆空，不追加任何范围。
 */
export function contextToPayload(value: unknown): KnowledgeContextPayload {
  const state = normalizeContext(value);
  if (state.scope === "global") {
    return { topic_hints: [], filters: { tags: [], wiki_type: "" } };
  }
  if (state.scope === "filtered") {
    return {
      topic_hints: [],
      filters: {
        tags: [...state.filters.tags],
        wiki_type: state.filters.wiki_types[0] ?? "",
      },
    };
  }
  const paths =
    state.scope === "knowledge" ? state.knowledge_paths : state.topic_paths;
  return {
    topic_hints: paths.map(topicTitleFromPath).filter(Boolean),
    filters: { tags: [], wiki_type: "" },
  };
}

/** localStorage 键：thread 之间互不影响，清范围只清当前键。 */
export function contextStorageKey(threadId: string | null | undefined): string {
  return `${KNOWLEDGE_CONTEXT_STORAGE_PREFIX}.${normalizeThreadId(threadId)}`;
}

export interface KnowledgeContextStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 每个实例独立的进程内兜底：没有 window.localStorage 时只活到本次运行。 */
export function memoryKnowledgeContextStorage(): KnowledgeContextStorage {
  const values = new Map<string, string>();
  return {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

let resolvedStorage: KnowledgeContextStorage | null = null;

/** 默认存储：优先 window.localStorage，取不到或探测失败时用内存兜底。 */
export function defaultKnowledgeContextStorage(): KnowledgeContextStorage {
  if (resolvedStorage) return resolvedStorage;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const probe = `${KNOWLEDGE_CONTEXT_STORAGE_PREFIX}.__probe__`;
      window.localStorage.setItem(probe, "1");
      window.localStorage.removeItem(probe);
      resolvedStorage = window.localStorage;
      return resolvedStorage;
    }
  } catch {
    // 隐私模式或配额满：继续走内存，不阻断检索。
  }
  resolvedStorage = memoryKnowledgeContextStorage();
  return resolvedStorage;
}

function readFromStorage(
  storage: KnowledgeContextStorage,
  threadId: string,
): KnowledgeContextState {
  try {
    return parseStoredContext(storage.getItem(contextStorageKey(threadId)));
  } catch {
    return emptyContext();
  }
}

function writeToStorage(
  storage: KnowledgeContextStorage,
  threadId: string,
  state: KnowledgeContextState,
): void {
  try {
    storage.setItem(contextStorageKey(threadId), serializeContext(state));
  } catch {
    // 写失败时保留内存快照；范围仍可用于本轮检索。
  }
}

function removeFromStorage(
  storage: KnowledgeContextStorage,
  threadId: string,
): void {
  try {
    storage.removeItem(contextStorageKey(threadId));
  } catch {
    // 读不到键同样视为已清除。
  }
}

export interface KnowledgeContextStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): KnowledgeContextState;
  getThreadId(): string;
  setThread(threadId: string): void;
  getContextFor(threadId: string): KnowledgeContextState;
  setContext(
    patch: Partial<KnowledgeContextState> | KnowledgeContextState,
  ): KnowledgeContextState;
  clearContext(): KnowledgeContextState;
  clearContextFor(threadId: string): KnowledgeContextState;
  /** 线程被删除时清理对应键；不触碰其他线程。 */
  removeContextForThread(threadId: string): void;
}

/**
 * 单文件 store：per-thread 缓存 + 订阅。getContextFor 对同一键返回稳定引用，
 * 可直接用于 useSyncExternalStore。
 */
export function createKnowledgeContextStore(
  storage: KnowledgeContextStorage = defaultKnowledgeContextStorage(),
): KnowledgeContextStore {
  const cache = new Map<string, KnowledgeContextState>();
  const listeners = new Set<() => void>();
  let threadId = DEFAULT_THREAD_ID;
  let snapshot = emptyContext();

  const getContextFor = (id: string): KnowledgeContextState => {
    const key = normalizeThreadId(id);
    const cached = cache.get(key);
    if (cached) return cached;
    const loaded = readFromStorage(storage, key);
    cache.set(key, loaded);
    return loaded;
  };

  const emit = () => {
    for (const listener of listeners) listener();
  };

  snapshot = getContextFor(threadId);

  const setThread = (next: string) => {
    const key = normalizeThreadId(next);
    if (key === threadId) return;
    threadId = key;
    snapshot = getContextFor(key);
    emit();
  };

  const setContext = (
    patch: Partial<KnowledgeContextState> | KnowledgeContextState,
  ): KnowledgeContextState => {
    const record = patch as Partial<KnowledgeContextState>;
    const merged = normalizeContext({
      ...snapshot,
      ...record,
      filters: record.filters ?? snapshot.filters,
    });
    snapshot = merged;
    cache.set(threadId, merged);
    writeToStorage(storage, threadId, merged);
    emit();
    return merged;
  };

  const clearContext = (): KnowledgeContextState => {
    const cleared = emptyContext();
    snapshot = cleared;
    cache.set(threadId, cleared);
    removeFromStorage(storage, threadId);
    emit();
    return cleared;
  };

  const clearContextFor = (id: string): KnowledgeContextState => {
    const key = normalizeThreadId(id);
    const cleared = emptyContext();
    cache.set(key, cleared);
    removeFromStorage(storage, key);
    if (key === threadId) snapshot = cleared;
    emit();
    return cleared;
  };

  const removeContextForThread = (id: string) => {
    const key = normalizeThreadId(id);
    cache.delete(key);
    removeFromStorage(storage, key);
    if (key === threadId) {
      snapshot = emptyContext();
      emit();
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    getThreadId: () => threadId,
    setThread,
    getContextFor,
    setContext,
    clearContext,
    clearContextFor,
    removeContextForThread,
  };
}

/** 应用单例：HomeChat、知识库页与 Indicator 共用同一份范围。 */
export const knowledgeContextStore = createKnowledgeContextStore();
