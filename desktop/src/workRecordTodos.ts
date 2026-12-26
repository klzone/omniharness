// 工作记录页右栏待办任务：近 7 天前后到期与已超时未完成任务的纯筛选逻辑。

import type { WorkTask } from "./types";

const CLOSED_STATES = new Set<string>(["已完成", "已取消"]);

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Date → 本地日期键 YYYY-MM-DD。 */
export function localDateKey(date: Date): string {
  return (
    String(date.getFullYear()) + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate())
  );
}

/** 解析任务日期（允许带时间后缀）；无效或空值返回 null。 */
export function normalizeDateKey(value: string | null | undefined): string | null {
  const raw = (value ?? "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return match[1] + "-" + match[2] + "-" + match[3];
}

/** 在本地日历上加减天数，返回 YYYY-MM-DD。 */
export function addDaysKey(key: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return key;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return (
    String(date.getUTCFullYear()) +
    "-" +
    pad2(date.getUTCMonth() + 1) +
    "-" +
    pad2(date.getUTCDate())
  );
}

/** toKey - fromKey 的自然日差（按 UTC 日历日计算，避免夏令时偏差）。 */
export function dayDiff(fromKey: string, toKey: string): number {
  const from = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromKey);
  const to = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toKey);
  if (!from || !to) return 0;
  const a = Date.UTC(Number(from[1]), Number(from[2]) - 1, Number(from[3]));
  const b = Date.UTC(Number(to[1]), Number(to[2]) - 1, Number(to[3]));
  return Math.round((b - a) / 86_400_000);
}

function isoLocalDateKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return localDateKey(date);
}

export type TodoDueTone = "overdue" | "today" | "upcoming" | "undated";

export interface TodoDueInfo {
  due: string | null;
  tone: TodoDueTone;
  label: string;
  overdueDays: number;
}

export function todoDueInfo(task: Pick<WorkTask, "due_date">, todayKey: string): TodoDueInfo {
  const due = normalizeDateKey(task.due_date);
  if (!due) {
    return { due: null, tone: "undated", label: "未设截止", overdueDays: 0 };
  }
  const diff = dayDiff(todayKey, due);
  if (diff < 0) {
    const days = -diff;
    return { due, tone: "overdue", label: "已超时 " + days + " 天", overdueDays: days };
  }
  if (diff === 0) {
    return { due, tone: "today", label: "今天", overdueDays: 0 };
  }
  if (diff === 1) {
    return { due, tone: "upcoming", label: "明天", overdueDays: 0 };
  }
  return {
    due,
    tone: "upcoming",
    label: Number(due.slice(5, 7)) + "月" + Number(due.slice(8, 10)) + "日",
    overdueDays: 0,
  };
}

/**
 * 筛选右栏待办：未完成且截止日落在今天前后 7 天内，或任意已超时未完成；
 * 没有截止日的任务仅在近 7 天内创建/更新过时保留。
 */
export function selectTodoTasks(
  tasks: WorkTask[],
  todayKey: string,
  windowDays = 7,
): WorkTask[] {
  const start = addDaysKey(todayKey, -windowDays);
  const end = addDaysKey(todayKey, windowDays);
  const picked = tasks.filter((task) => {
    if (CLOSED_STATES.has(task.state)) return false;
    const due = normalizeDateKey(task.due_date);
    if (due) {
      const overdue = due < todayKey;
      const inWindow = due >= start && due <= end;
      return overdue || inWindow;
    }
    const created = isoLocalDateKey(task.created_at);
    const updated = isoLocalDateKey(task.updated_at);
    return Boolean(
      (created && created >= start && created <= end) ||
        (updated && updated >= start && updated <= end),
    );
  });

  function bucket(task: WorkTask): number {
    const due = normalizeDateKey(task.due_date);
    if (due && due < todayKey) return 0;
    if (due) return 1;
    return 2;
  }

  picked.sort((a, b) => {
    const bucketDiff = bucket(a) - bucket(b);
    if (bucketDiff !== 0) return bucketDiff;
    const dueA = normalizeDateKey(a.due_date);
    const dueB = normalizeDateKey(b.due_date);
    if (dueA && dueB && dueA !== dueB) return dueA < dueB ? -1 : 1;
    if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return picked;
}
