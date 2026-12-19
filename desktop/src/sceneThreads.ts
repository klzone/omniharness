// 场景对话线程（OD-ARCH-033 目标 3/4）。
//
// 「入口即标签，事后可改」：从哪个场景页新建的对话，创建时就带上该场景标签；
// 普通对话入口可以选场景；事后也能手动改挂。标签是左栏过滤与成果归类的**唯一依据**
// （不用模型猜归类——不可靠）。
//
// 存储位置（OD-ARCH-045 第 1 步）：
//   * **权威存储**：宿主 thread_store_* 命令写入 OmniDesk 应用数据根
//     （<数据根>/threads/<项目分目录>/<thread-id>.json），不在仓库内；
//   * 浏览器本地存储降为**缓存**：只在宿主不可用（纯 vite 开发）时使用，
//     并在数据根为空时用于一次性迁移（旧缓存原样保留，不删除）。
//
// 同步函数仍保留（调用方无需改成 async）：先改内存列表，后台再落盘。
// 启动时必须先 hydrateThreads() 一次，从数据根读回；失败则退回缓存并如实暴露状态。

import type { KnowledgeCitation } from "./knowledgeRetrieval";
import type { TimelineEntry } from "./shell/timelineModel";
import type { TaskState } from "./types";
import { isSceneKey, type SceneKey } from "./scenes";
import type { AttachmentInput } from "./attachmentPrompt";
import { invoke, isTauri } from "@tauri-apps/api/core";

const THREADS_KEY = "omnidesk.scenes.threads.v1";

/** 迁移标记：只迁移一次，且迁移后不删除缓存。 */
const MIGRATED_KEY = "omnidesk.scenes.threads.v1.migrated";

/**
 * 归类标签（OD-ARCH-062 S1）：既有三个场景键与 plain，另允许宿主持久化的
 * 自定义分类 `custom:...`。自定义键只是归属标签：不改变场景页、不进 Dock，
 * 既有线程的标签与存档格式因此零迁移（thread_store 只要求 tag 是非空字符串）。
 */
export type ThreadTag = SceneKey | "plain" | `custom:${string}`;

/**
 * 一条对话消息。随线程一起持久化（thread_store_*），旧档案缺少新字段时照旧渲染。
 */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  taskId?: string;
  state?: TaskState | null;
  stopReason?: string | null;
  error?: string | null;
  /** 非致命提示：轮询中断、结果读取失败、超时等。 */
  notice?: string | null;
  /** 是否允许手动重新查询该任务。 */
  retryable?: boolean;
  /**
   * OD-ARCH-069：当前工具执行状态（「正在调用工具：x（y）」）。
   * 只存展示用的工具名与状态，不存工具入参或结果；任务结束即清空。
   */
  toolNote?: string | null;
  /**
   * OD-UI-711：本轮执行时间线。事件到达时追加，不覆盖；
   * 随消息一起持久化，旧档案没有该字段时照旧渲染。
   */
  timeline?: TimelineEntry[];
  /** OD-ARCH-069：本轮用户输入的原文，仅用于「重发」。 */
  sentText?: string | null;
  /** OD-ARCH-078 S3：提交时刻与到达终态的时刻（毫秒），用于显示本轮耗时。 */
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  /** 分段计时：准备（意图/素材/检索）与提交（启动引擎/排队）各花多久。 */
  timing?: {
    classifyMs?: number | null;
    materialMs?: number | null;
    submitMs?: number | null;
  } | null;
  /**
   * OD-ARCH-079：本轮 turn/end 的会话事件序号，DSH 原生 session/fork 的切点。
   * 只有拿到真实序号才能分支；缺失时按钮禁用，不做本地重放冒充。
   */
  forkSeq?: number | null;
  /**
   * OD-ARCH-103：这条不是模型产出，而是工作台本地确定性处理的回执
   * （例如把记错日期的记录挪到正确日期）。用它区分「本地回执」与「模型输出」。
   */
  local?: boolean;
  /**
   * OD-ARCH-176：这条是宿主按模型意图判定执行后的确定性回执。
   * 与纯本地回执、纯模型输出都不同，界面据此如实标注。
   */
  executed?: boolean;
  /** OD-ARCH-141：本轮注入的知识库卡片引用。 */
  citations?: KnowledgeCitation[];
}

export interface SceneThread {
  id: string;
  /** 场景标签；"plain" = 未归类（普通对话）。 */
  tag: ThreadTag;
  /** 所属项目目录（绝对路径）；未指定时为空。 */
  projectPath: string | null;
  title: string;
  /** 对话开场预设键。 */
  preset: string;
  messages: ChatMessage[];
  /**
   * 引擎会话号（OD-ARCH-034）：同一线程续发时复用同一个 DSH 会话（真多轮）。
   * 没有这一项的旧线程在首次续聊时会自动降级为新建会话，并从那一刻起开始持有它。
   */
  engineSessionId?: string | null;
  /**
   * 在途任务号（OD-ARCH-146 S1）：提交后写入，终态后清空。切页卸载对话组件
   * 后回来，HomeChat 据此恢复轮询并回读结果。任务本身不因卸载而取消。
   */
  inflightTaskId?: string | null;
  /**
   * 分支来源（OD-ARCH-079 补充）：这条线程由「分支到新对话」建出时记录父会话与切点，
   * 供新对话顶部显示「本对话由分支创建」的提示；普通新建线程为 null。
   */
  forkOrigin?: ForkOrigin | null;
  createdAt: number;
  updatedAt: number;
}

/** 一次会话分支的来源信息：父会话号 + 切点序号（null = 引擎未给出）。 */
export interface ForkOrigin {
  parentSessionId: string;
  /** 本轮 turn/end 的会话事件序号（包含在内的切点）；缺省时为 null。 */
  atSeq: number | null;
}

let cache: SceneThread[] = [];
let hydrated = false;
let storageNote: string | null = null;
let writeQueue: Promise<void> = Promise.resolve();
/** 线程档案变化订阅（OD-ARCH-146 S1）：组件重挂后也能收到别处写入的在途任务号。 */
const threadStoreListeners = new Set<() => void>();

function notifyThreadStore() {
  for (const listener of threadStoreListeners) listener();
}

export function onThreadStoreChange(listener: () => void): () => void {
  threadStoreListeners.add(listener);
  return () => threadStoreListeners.delete(listener);
}

/**
 * 首屏兜底（OD-ARCH-048 卡死修复）：读数据根的最长等待时间。
 *
 * 宿主命令现已走阻塞线程池，但首次启动时宿主可能正忙于冷启动引擎；此处再给
 * 一个上界。超时后先用本地缓存渲染，不等磁盘——线程记录稍后被读到也不会覆盖
 * 用户已经看到的内容（`hydrated` 只在成功读取后置位）。
 */
const HYDRATE_TIMEOUT_MS = 4000;

/** 旧缓存的完整记录（可能含 messages）；只供迁移与一次性兜底使用。 */
function readLocalRaw(): SceneThread[] {
  try {
    const raw = window.localStorage.getItem(THREADS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SceneThread[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * OD-HARDEN-2043 T9：WebView 缓存只存元数据，不存对话正文。
 * 正文只在数据根里（可备份、可迁移）；缓存丢了也不影响数据完整性。
 */
function toLocalMeta(thread: SceneThread): Omit<SceneThread, "messages"> {
  const { messages: _messages, ...meta } = thread;
  return meta;
}

/** 首屏兜底视图：正文为空，等宿主读回来后填充。 */
function readLocal(): SceneThread[] {
  return readLocalRaw().map((thread) => ({ ...thread, messages: [] }));
}

function writeLocal(threads: SceneThread[]) {
  try {
    window.localStorage.setItem(THREADS_KEY, JSON.stringify(threads.map(toLocalMeta)));
  } catch {
    /* 存储不可用只是不持久化，不影响本次使用 */
  }
}

/** 迁移标记已置位后，清除旧键里遗留的 messages；未迁移时不动任何数据。 */
function stripLocalMessagesAfterMigration() {
  if (!migratedFlag()) return;
  const raw = readLocalRaw();
  if (raw.length === 0) return;
  writeLocal(raw.map((thread) => ({ ...thread, messages: thread.messages ?? [] })));
}

function read(): SceneThread[] {
  if (!hydrated) return readLocal();
  return cache;
}

function write(threads: SceneThread[]) {
  cache = threads;
  // 缓存照写：即使宿主暂时不可用，本次会话内的记录也不丢。
  writeLocal(threads);
}

/** 宿主存储是否可用（纯浏览器开发时不调用 invoke，避免控制台噪声）。 */
function hostAvailable(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

/**
 * 归一化分支来源：只接受结构完整的对象，字段形态不对就当作没有分支来源，
 * 不猜一个父会话号或切点（那样会让界面谎称「由分支创建」）。
 */
function normalizeForkOrigin(value: unknown): ForkOrigin | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { parentSessionId?: unknown; atSeq?: unknown };
  if (typeof raw.parentSessionId !== "string" || !raw.parentSessionId) return null;
  return {
    parentSessionId: raw.parentSessionId,
    atSeq:
      typeof raw.atSeq === "number" && Number.isSafeInteger(raw.atSeq) && raw.atSeq >= 0
        ? raw.atSeq
        : null,
  };
}

function normalizeThread(value: unknown): SceneThread | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<SceneThread> & { messages?: unknown };
  if (typeof raw.id !== "string" || typeof raw.title !== "string") return null;
  if (!Array.isArray(raw.messages)) return null;
  return {
    id: raw.id,
    tag: normalizeTag(raw.tag as string | null | undefined),
    projectPath: typeof raw.projectPath === "string" ? raw.projectPath : null,
    title: raw.title,
    preset: typeof raw.preset === "string" ? raw.preset : "plain",
    messages: raw.messages as ChatMessage[],
    engineSessionId:
      typeof raw.engineSessionId === "string" ? raw.engineSessionId : null,
    inflightTaskId:
      typeof raw.inflightTaskId === "string" ? raw.inflightTaskId : null,
    forkOrigin: normalizeForkOrigin((raw as { forkOrigin?: unknown }).forkOrigin),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
  };
}

/** 把一次变更写入数据根。串行执行，避免并发写同一文件时互相覆盖。 */
function persist(thread: SceneThread | { remove: string }) {
  if (!hostAvailable()) return;
  writeQueue = writeQueue
    .then(async () => {
      if ("remove" in thread) {
        await invoke("thread_store_delete", { id: thread.remove });
      } else {
        await invoke("thread_store_save", { thread });
      }
      storageNote = null;
    })
    .catch((e) => {
      // 落盘失败不静默：暴露给界面（threadStorageNote 读取），但不阻断本次使用。
      storageNote =
        "线程记录未能写入数据根（本次仍保存在本地缓存）：" +
        (e instanceof Error ? e.message : String(e));
    });
}

/**
 * 启动时从数据根恢复线程（幂等；多次调用只生效一次）。
 *
 * 顺序：
 *   1. 宿主可用 → 读数据根；有记录就以数据根为准（缓存里数据根没有的旧记录仍可见）。
 *   2. 数据根为空且从未迁移过 → 把本地缓存一次性写进数据根（**不删除缓存**）。
 *   3. 宿主不可用 / 读取失败 → 退回本地缓存，并把原因记进 storageNote。
 */
export async function hydrateThreads(): Promise<void> {
  if (hydrated) return;
  // 迁移要用完整正文：只从旧缓存一次性搬进数据根，之后旧键只留元数据。
  const local = readLocalRaw();
  if (!hostAvailable()) {
    cache = local;
    hydrated = true;
    storageNote = "宿主不可用，线程记录暂存在浏览器缓存。";
    return;
  }
  const pending = invoke<{
    dir: string;
    threads: unknown[];
    skipped: number;
    note: string;
  }>("thread_store_load");
  try {
    const listing = await withTimeout(pending, HYDRATE_TIMEOUT_MS);
    applyListing(listing, local);
  } catch (e) {
    cache = local;
    hydrated = true;
    if (e instanceof HydrateTimeout) {
      // 读数据根太慢：先用本地缓存让界面可用，后台继续等这次读取。
      storageNote = "读取数据根较慢，先用本地缓存显示；读到后会自动补上。";
      pending.then(
        (listing) => {
          applyListing(listing, readLocalRaw());
        },
        () => {
          /* 后台读取最终失败：保留缓存，不再打扰用户 */
        },
      );
      return;
    }
    storageNote =
      "读取数据根的线程记录失败，暂用本地缓存：" +
      (e instanceof Error ? e.message : String(e));
  }
}

class HydrateTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new HydrateTimeout()), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface ThreadListing {
  dir: string;
  threads: unknown[];
  skipped: number;
  /** 宿主逐条报出的损坏/无法迁移文件（OD-ARCH-049 第 2 步）；不静默跳过。 */
  issues?: Array<{ file: string; reason: string }>;
  note: string;
}

/**
 * 缓存里的线程条目可能只有元数据（OD-HARDEN-2043 T9 起 WebView 缓存不再存正文）。
 * 它们进入内存列表时必须补齐界面依赖的字段，否则历史会话页读取 messages 会抛错。
 */
function normalizeCachedThread(thread: SceneThread): SceneThread {
  return {
    ...thread,
    title: typeof thread.title === "string" ? thread.title : "",
    tag: normalizeTag(thread.tag as string | null | undefined),
    messages: Array.isArray(thread.messages) ? thread.messages : [],
  };
}

/** 把数据根读到的记录并入缓存；`hydrated` 只在这里置位（表示数据根已被读过一次）。 */
function applyListing(listing: ThreadListing, local: SceneThread[]): void {
  const fromDisk = listing.threads
    .map(normalizeThread)
    .filter((t): t is SceneThread => t !== null);
  const issues = listing.issues ?? [];
  if (fromDisk.length === 0 && local.length > 0 && !migratedFlag()) {
    // 首次迁移：旧缓存一次性写入数据根，旧缓存保留（只读兼容）。
    cache = local.map(normalizeCachedThread);
    hydrated = true;
    for (const thread of cache) persist(thread);
    setMigratedFlag();
    stripLocalMessagesAfterMigration();
    storageNote =
      "已把 " + local.length + " 条本地缓存的对话迁移到数据根（旧缓存保留）。";
    notifyThreadStore();
    return;
  }
  const diskIds = new Set(fromDisk.map((t) => t.id));
  const leftovers = local
    .filter((t) => !diskIds.has(t.id))
    .map(normalizeCachedThread);
  cache = [...fromDisk, ...leftovers];
  hydrated = true;
  storageNote =
    issues.length > 0
      ? "有 " +
        issues.length +
        " 条线程文件未能读回（" +
        issues[0].file +
        "：" +
        issues[0].reason +
        "），其余记录已正常显示。"
      : listing.skipped > 0
        ? "读取线程记录时跳过 " + listing.skipped + " 个不合规文件。"
        : leftovers.length > 0
          ? "有 " + leftovers.length + " 条旧缓存记录尚未迁移到数据根。"
          : null;
  // 首屏超时后用缓存先渲染时，后台读盘完成必须通知已挂载的页面刷新；
  // 否则历史会话页会一直停在旧缓存，直到用户切页才重新读取。
  notifyThreadStore();
}

function migratedFlag(): boolean {
  try {
    return window.localStorage.getItem(MIGRATED_KEY) === "1";
  } catch {
    return false;
  }
}

function setMigratedFlag() {
  try {
    window.localStorage.setItem(MIGRATED_KEY, "1");
  } catch {
    /* 标记存不下最多再迁移一次（写入同样内容，幂等） */
  }
}

/** 当前存储状态（供界面如实显示；没有问题时为 null）。 */
export function threadStorageNote(): string | null {
  return storageNote;
}

export function listThreads(): SceneThread[] {
  return read().sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 某个场景（含普通）的线程。 */
export function listThreadsByTag(tag: ThreadTag): SceneThread[] {
  return listThreads().filter((t) => t.tag === tag);
}

export function getThread(id: string): SceneThread | undefined {
  return read().find((t) => t.id === id);
}

export function createThread(input: {
  tag: ThreadTag;
  projectPath?: string | null;
  preset?: string;
  forkOrigin?: ForkOrigin | null;
}): SceneThread {
  const now = Date.now();
  const thread: SceneThread = {
    id: "t" + now.toString(36) + Math.random().toString(36).slice(2, 6),
    tag: input.tag,
    projectPath: input.projectPath ?? null,
    title: "新对话",
    preset: input.preset ?? "plain",
    messages: [],
    // 写入端同样走归一化：畸形对象不能只在读回时被丢弃，否则当前会话会短暂谎称“由分支创建”。
    forkOrigin: normalizeForkOrigin(input.forkOrigin),
    createdAt: now,
    updatedAt: now,
  };
  write([thread, ...read()]);
  persist(thread);
  return thread;
}

/** 记录一轮对话；标题取第一条用户消息的前若干字。 */
export function saveThreadMessages(id: string, messages: ChatMessage[]): void {
  const now = Date.now();
  const next = read().map((t) =>
    t.id === id
      ? {
          ...t,
          messages,
          updatedAt: now,
          title:
            t.title !== "新对话"
              ? t.title
              : (messages.find((m) => m.role === "user" && m.text)?.text ?? t.title).slice(0, 18),
        }
      : t,
  );
  write(next);
  const changed = next.find((t) => t.id === id);
  if (changed) persist(changed);
}

/**
 * 事后改挂标签（换场景）。
 *
 * `touchUpdatedAt=false` 用于历史会话页的「归档」：只改变分类，不把旧的对话
 * 伪装成刚刚更新。既有场景页仍默认更新排序时间。
 */
export function retagThread(id: string, tag: ThreadTag, touchUpdatedAt = true): void {
  const next = read().map((t) =>
    t.id === id
      ? { ...t, tag, updatedAt: touchUpdatedAt ? Date.now() : t.updatedAt }
      : t,
  );
  write(next);
  const changed = next.find((t) => t.id === id);
  if (changed) persist(changed);
}

/**
 * 记录线程的引擎会话号（OD-ARCH-034）。
 *
 * 这是**引擎侧的会话标识**，不是对话正文；与线程消息一样只存在浏览器本地存储，
 * 不进仓库、不进成果目录。换会话（新建线程）时自然另起一个会话号。
 */
export function setThreadEngineSession(id: string, engineSessionId: string | null): void {
  const next = read().map((t) =>
    t.id === id ? { ...t, engineSessionId, updatedAt: Date.now() } : t,
  );
  write(next);
  const changed = next.find((t) => t.id === id);
  if (changed) persist(changed);
}

/**
 * 记录线程的在途任务号（OD-ARCH-146 S1）。null = 已终态/无在途任务。
 * 与引擎会话号同一存储通道；切页回来时由 HomeChat 读出并恢复等待。
 */
export function setThreadInflightTask(id: string, taskId: string | null): void {
  const next = read().map((t) =>
    t.id === id ? { ...t, inflightTaskId: taskId, updatedAt: Date.now() } : t,
  );
  write(next);
  const changed = next.find((t) => t.id === id);
  if (changed) persist(changed);
  notifyThreadStore();
}

/** 任务终态后清掉所有线程的在途任务号（同一时刻只有一个对话在等结果）。 */
export function clearInflightTasks(): void {
  const current = read();
  const next = current.map((t) =>
    t.inflightTaskId ? { ...t, inflightTaskId: null, updatedAt: Date.now() } : t,
  );
  write(next);
  current.forEach((thread, i) => {
    if (thread.inflightTaskId) persist(next[i]);
  });
  notifyThreadStore();
}

export function removeThread(id: string): void {
  write(read().filter((t) => t.id !== id));
  persist({ remove: id });
}

export function normalizeTag(value: string | null | undefined): ThreadTag {
  if (isSceneKey(value)) return value;
  if (value && value.startsWith("custom:")) return value as ThreadTag;
  return "plain";
}

/**
 * 「去对话」的交接点（OD-ARCH-057）。
 *
 * 场景页已不含对话框，只能把「打开哪条对话」交给首页。这里用一个进程内的一次性
 * 请求槽：写入后首页取走并清空。不落盘、不发事件、不改数据结构。
 */
let pendingOpenThreadId: string | null = null;
let pendingNewThreadTag: ThreadTag | null = null;
/** 一次性预填文本（OD-ARCH-091）：新建对话时把这句话放进输入框，不自动发送。 */
let pendingNewThreadPrompt: string | null = null;
/** 一次性预填附件：如从工作记录/周期复盘点「继续讨论」时，把原文作为引用块带入对话。 */
let pendingNewThreadAttachments: AttachmentInput[] = [];

export function requestOpenThread(id: string): void {
  pendingOpenThreadId = id;
  pendingNewThreadTag = null;
  pendingNewThreadPrompt = null;
  pendingNewThreadAttachments = [];
}

/**
 * 请求首页新开一段对话。
 *
 * `prompt` 只是预填到输入框的草稿，**不自动提交**——用户还要自己按发送。
 */
export function requestNewThread(
  tag: ThreadTag,
  prompt?: string,
  attachments?: AttachmentInput[],
): void {
  pendingOpenThreadId = null;
  pendingNewThreadTag = tag;
  pendingNewThreadPrompt = prompt?.trim() ? prompt : null;
  pendingNewThreadAttachments = attachments ? [...attachments] : [];
}

export function takePendingThreadRequest(): {
  open: string | null;
  create: ThreadTag | null;
  prompt: string | null;
  attachments: AttachmentInput[];
} {
  const out = {
    open: pendingOpenThreadId,
    create: pendingNewThreadTag,
    prompt: pendingNewThreadPrompt,
    attachments: pendingNewThreadAttachments,
  };
  pendingOpenThreadId = null;
  pendingNewThreadTag = null;
  pendingNewThreadPrompt = null;
  pendingNewThreadAttachments = [];
  return out;
}
