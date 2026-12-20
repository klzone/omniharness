import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { shell } from "../api";
import { Icon } from "../components/Icon";
import { ConfirmDialog } from "./ConfirmDialog";
import { ProjectMaintenance } from "./ProjectMaintenance";
import { ProjectReviewCard, type ProjectReviewSeed } from "./ProjectReviewCard";
import {
  autoCollapseGroups,
  buildProjectGanttGroups,
  summaryRangeLabel,
} from "../projectGanttGroups";
import {
  projectWindow,
  taskProgressRatio,
} from "../projectGanttProgress";
import {
  listThreadsByTag,
  onThreadStoreChange,
  requestOpenThread,
  type SceneThread,
} from "../sceneThreads";
import type { Scene } from "./Dock";
import type {
  ProjectInfo,
  TaskDueKind,
  TaskImportance,
  TaskQuadrant,
  TaskQuadrantView,
  WorkTask,
  WorkTaskState,
} from "../types";

type Notice = { kind: "ok" | "err"; text: string };

const LOCAL_OFFSET_MINUTES = () => -new Date().getTimezoneOffset();


const QUADRANT_COLUMNS: Array<{
  key: TaskQuadrant | "待评估";
  label: string;
  hint: string;
}> = [
  { key: "Q1", label: "重要且紧急", hint: "先做" },
  { key: "Q2", label: "重要不紧急", hint: "排期" },
  { key: "Q3", label: "紧急不重要", hint: "批量处理" },
  { key: "Q4", label: "不重要不紧急", hint: "少占时间" },
  { key: "待评估", label: "待评估", hint: "补齐重要性或截止" },
];

const IMPORTANCE_CHOICES: TaskImportance[] = ["高", "中", "低", "待评估"];
const QUADRANT_CHOICES: Array<TaskQuadrant | "自动"> = ["自动", "Q1", "Q2", "Q3", "Q4"];




function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}


function StateChip({ state }: { state: WorkTaskState }) {
  return (
    <span
      className="pj-state-dot shrink-0"
      data-task-state={state}
      title={state}
      aria-label={state}
    />
  );
}

function taskStateIcon(
  state: WorkTaskState,
): "check" | "clock" | "checklist" | "stop" | "x" {
  if (state === "已完成") return "check";
  if (state === "进行中") return "clock";
  if (state === "暂停") return "stop";
  if (state === "已取消") return "x";
  return "checklist";
}


/*
 * OD-UI-716：项目跟踪的视觉层。
 * 布局仍是「四象限 + 甘特 + 统计 / 已完成」，但材质改回工作记录页的暖白新拟物：
 * 象牙灰底、近白凸起、品牌靛蓝只用在小面积强调；不再使用冷蓝渐变与光斑。
 * 甘特条表达状态，不伪造时间进度百分比。
 */
const NEU_TILE =
  "bg-[color:var(--od-neu-sunken)] shadow-[var(--od-neu-inset-1)]";
const NEU_INSET =
  "bg-[color:var(--od-neu-sunken)] shadow-[var(--od-neu-inset-1)]";

/** 甘特状态色语义表（OD-UI-900 后条内以实底色区分，此表供语义引用与测试锚定）。 */
export const TASK_STATE_BAR: Record<WorkTaskState, string> = {
  待确认: "od-task-bar--pending-confirm",
  待开始: "od-task-bar--not-started",
  进行中: "od-task-bar--in-progress",
  已完成: "od-task-bar--done",
  已取消: "od-task-bar--cancelled",
  暂停: "od-task-bar--paused",
};

const TASK_PLAN_BAR: Record<WorkTaskState, string> = {
  待确认: "od-gantt-plan--pending-confirm",
  待开始: "od-gantt-plan--not-started",
  进行中: "od-gantt-plan--in-progress",
  已完成: "od-gantt-plan--done",
  已取消: "od-gantt-plan--cancelled",
  暂停: "od-gantt-plan--paused",
};

const QUADRANT_SHORT: Record<string, string> = {
  Q1: "重要且紧急",
  Q2: "重要不紧急",
  Q3: "紧急不重要",
  Q4: "不重要不紧急",
  待评估: "待评估",
};

const RANGE_OPTIONS = [
  { key: "1m", label: "1 个月", days: 31 },
  { key: "3m", label: "3 个月", days: 92 },
  { key: "6m", label: "半年", days: 183 },
  { key: "1y", label: "1 年", days: 366 },
] as const;
type RangeKey = (typeof RANGE_OPTIONS)[number]["key"];

function dayStart(value: string | Date): Date | null {
  const date = value instanceof Date ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  date.setHours(0, 0, 0, 0);
  return date;
}

function mmdd(date: Date): string {
  return date.getMonth() + 1 + "/" + date.getDate();
}

function threadDate(updatedAt: number): string {
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return pad(date.getMonth() + 1) + "/" + pad(date.getDate());
}

/** 毫秒时间戳转本地 YYYY-MM-DD，用于项目汇总带区间文字。 */
function ganttDay(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
}

function isoDay(value: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

export function TaskQuadrantBoard({
  onNotice,
  onNavigate,
  variant = "page",
}: {
  onNotice?: (notice: Notice | null) => void;
  onNavigate?: (scene: Scene) => void;
  variant?: "page" | "panel";
}) {
  const [views, setViews] = useState<TaskQuadrantView[]>([]);
  const [tasks, setTasks] = useState<WorkTask[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [range, setRange] = useState<RangeKey>("1m");
  const [importanceDraft, setImportanceDraft] = useState<TaskImportance>("待评估");
  const [quadrantDraft, setQuadrantDraft] = useState<TaskQuadrant | "自动">("自动");
  const [dueDraft, setDueDraft] = useState("");
  const [dueKindDraft, setDueKindDraft] = useState<TaskDueKind>("target");
  const [reasonDraft, setReasonDraft] = useState("");
  const [editorError, setEditorError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localNotice, setLocalNotice] = useState<Notice | null>(null);
  const [completeConfirm, setCompleteConfirm] = useState(false);
  const [reviewSeed, setReviewSeed] = useState<ProjectReviewSeed>(null);
  /** 甘特组折叠：用户手动覆盖默认折叠（默认值在超过 30 行时自动给出）。 */
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  /** 左栏四象限：默认展开紧急重要与重要不紧急，其余折叠。 */
  const [expandedQuadrants, setExpandedQuadrants] = useState<Record<string, boolean>>({
    Q1: true,
    Q2: true,
    Q3: false,
    Q4: false,
  });
  const [statusModal, setStatusModal] = useState<"done" | "running" | "overdue" | null>(null);
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null);
  const [projectThreads, setProjectThreads] = useState<SceneThread[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);
  const [quickTaskTitle, setQuickTaskTitle] = useState("");
  const [quickTaskDue, setQuickTaskDue] = useState("");
  const [quickTaskProject, setQuickTaskProject] = useState("");
  const [quickTaskBusy, setQuickTaskBusy] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [manageProjectId, setManageProjectId] = useState("");
  const [newProjectNonce, setNewProjectNonce] = useState(0);
  const [projectCardLimit, setProjectCardLimit] = useState(3);
  const projectRowRef = useRef<HTMLDivElement | null>(null);

  function announce(notice: Notice | null) {
    setLocalNotice(notice);
    onNotice?.(notice);
  }

  useEffect(() => {
    if (!manageOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setManageOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [manageOpen]);

  useEffect(() => {
    if (!statusModal) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setStatusModal(null);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [statusModal]);

  useEffect(() => {
    const load = () => {
      setProjectThreads(
        listThreadsByTag("project")
          .slice()
          .sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : -1)),
      );
    };
    load();
    const unsubscribe = onThreadStoreChange(load);
    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const element = projectRowRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      setProjectCardLimit(width >= 980 ? 4 : 3);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [projects.length, tasks.length]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      shell.taskQuadrantViews(LOCAL_OFFSET_MINUTES()),
      shell.taskList(),
      shell.projectList(),
    ])
      .then(([quadrants, listing, projectListing]) => {
        if (!alive) return;
        setViews(quadrants);
        setTasks(listing.items);
        setProjects(projectListing.items);
        setError(null);
      })
      .catch((e) => {
        if (!alive) return;
        setError(errText(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  useEffect(() => {
    if (!editing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setEditing(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing]);

  /** OD-UI-900：快捷新建弹层的 Escape 关闭。 */
  useEffect(() => {
    if (!quickTaskOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setQuickTaskOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [quickTaskOpen]);

  const nowMs = useMemo(() => Date.now(), [tick, range]);
  const taskMap = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const projectMap = useMemo(
    () => new Map(projects.map((project) => [project.project_id, project])),
    [projects],
  );

  const displayViews = useMemo(() =>
    views.map((view) =>
      view.quadrant === "待评估" ? { ...view, quadrant: "Q2" as const } : view,
    ), [views]);

  const today = useMemo(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }, [tick]);

  const visibleViews = useMemo(() => {
    const needle = query.trim();
    const archived = new Set<WorkTaskState>(["已完成", "已取消"]);
    let base = displayViews.filter((view) => {
      const task = taskMap.get(view.task_id);
      return !task || !archived.has(task.state);
    });
    if (needle) {
      base = base.filter((view) => {
        const title = taskMap.get(view.task_id)?.title ?? view.title;
        return title.includes(needle);
      });
    }
    return base;
  }, [displayViews, query, taskMap]);

  const stats = useMemo(() => {
    const todayKey = isoDay(today.toISOString());
    const created = tasks.filter((task) => isoDay(task.created_at) === todayKey).length;
    const running = tasks.filter((task) => task.state === "进行中").length;
    const done = tasks.filter((task) => task.state === "已完成").length;
    const overdue = tasks.filter(
      (task) =>
        task.due_date &&
        task.state !== "已完成" &&
        task.state !== "已取消" &&
        (dayStart(task.due_date)?.getTime() ?? Infinity) < today.getTime(),
    ).length;
    return { created, running, done, overdue };
  }, [tasks, today]);

  const timeline = useMemo(() => {
    // 2026-11-30 用户反馈：窗口原先从当月 1 号开始，今天贴在右边缘，后面的任务看不见。
    // 视野长度仍由档位决定，但时间轴按「今天左侧 1/3、右侧 2/3」锚定，并向前后各
    // 多铺一个视野长度，形成 3 倍宽的轨道，可横向滑动查看更早或更晚的任务。
    const visibleDays = RANGE_OPTIONS.find((option) => option.key === range)?.days ?? 31;
    const dayMs = 24 * 60 * 60 * 1000;
    const visibleSpan = visibleDays * dayMs;
    const anchorStart = today.getTime() - visibleSpan / 3;
    const start = new Date(anchorStart - visibleSpan);
    const span = visibleSpan * 3;
    return { start, end: new Date(start.getTime() + span), span, visibleSpan };
  }, [range, today]);

  const ticks = useMemo(
    () => {
      // 每个视野长度 6 格，整条轨道三个视野长度，共 19 个刻度。
      const count = 19;
      return Array.from({ length: count }, (_, index) =>
        new Date(timeline.start.getTime() + (timeline.span * index) / (count - 1)),
      );
    },
    [timeline],
  );

  /** 甘特分组行：坐标换算与排序都在 projectGanttGroups 纯函数里，组件只负责渲染。 */
  const ganttGroups = useMemo(
    () =>
      buildProjectGanttGroups(tasks, projects, {
        start: timeline.start.getTime(),
        end: timeline.end.getTime(),
        span: timeline.span,
      }),
    [tasks, projects, timeline],
  );

  /** 项目汇总带：计划区间浅带 + 时间进度填充，区间缺省时补 90 天。 */
  const ganttSummaries = useMemo(
    () =>
      new Map(
        ganttGroups.map((group) => {
          const project = projectMap.get(group.projectId);
          const fallbackStartMs = group.rows.length
            ? Math.min(...group.rows.map((row) => row.startMs))
            : timeline.start.getTime();
          const window = projectWindow(project, fallbackStartMs);
          const from = Math.max(window.startMs, timeline.start.getTime());
          const to = Math.min(window.endMs, timeline.end.getTime());
          const visibleFrom = to > from ? from : Math.min(...group.rows.map((row) => row.startMs));
          const visibleTo = to > from ? to : Math.max(...group.rows.map((row) => row.endMs));
          return [
            group.projectId,
            {
              leftPct: ((visibleFrom - timeline.start.getTime()) / timeline.span) * 100,
              widthPct: Math.max(2, ((visibleTo - visibleFrom) / timeline.span) * 100),
              start: ganttDay(visibleFrom),
              end: ganttDay(visibleTo),
              // OD-UI-900 评审修订：进度槽改用「已完成任务占比」，不再用时间流逝比。
              ratio:
                group.rows.length === 0
                  ? 0
                  : group.rows.filter((row) => row.task.state === "已完成").length /
                    group.rows.length,
            },
          ] as const;
        }),
      ),
    [ganttGroups, projectMap, timeline, nowMs],
  );

  /** 总行数超过 30 时默认折叠未挂接组与最早结束的组。 */
  const autoCollapsedIds = useMemo(() => autoCollapseGroups(ganttGroups), [ganttGroups]);
  const collapsedCount = ganttGroups.filter(
    (group) => collapsedGroups[group.projectId] ?? autoCollapsedIds.includes(group.projectId),
  ).length;

  function isGroupCollapsed(projectId: string): boolean {
    return collapsedGroups[projectId] ?? autoCollapsedIds.includes(projectId);
  }

  function toggleGroup(projectId: string) {
    const current = isGroupCollapsed(projectId);
    setCollapsedGroups((previous) => ({ ...previous, [projectId]: !current }));
  }

  const projectCards = useMemo(() => {
    return projects
      .slice()
      .sort((a, b) => (b.updated_at > a.updated_at ? 1 : -1))
      .map((project) => {
        const rows = tasks.filter((task) => task.project_id === project.project_id);
        const done = rows.filter((task) => task.state === "已完成").length;
        const fallbackStart =
          (project.start ? dayStart(project.start)?.getTime() : null) ?? nowMs;
        const window = projectWindow(project, fallbackStart);
        const span = Math.max(1, window.endMs - window.startMs);
        const ratio = Math.max(0, Math.min(1, (nowMs - window.startMs) / span));
        return { project, total: rows.length, done, ratio };
      });
  }, [projects, tasks, nowMs]);

  const visibleProjectCards = projectCards.slice(
    0,
    Math.max(1, Math.min(projectCardLimit, projectCards.length)),
  );

  const statusTasks = useMemo(() => {
    if (!statusModal) return [];
    if (statusModal === "done") {
      return tasks
        .filter((task) => task.state === "已完成")
        .slice()
        .sort((a, b) => (b.updated_at > a.updated_at ? 1 : -1));
    }
    if (statusModal === "running") {
      return tasks
        .filter((task) => task.state === "进行中")
        .slice()
        .sort((a, b) => (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999"));
    }
    return tasks
      .filter(
        (task) =>
          task.due_date &&
          task.state !== "已完成" &&
          task.state !== "已取消" &&
          (dayStart(task.due_date)?.getTime() ?? Infinity) < nowMs,
      )
      .slice()
      .sort((a, b) => (a.due_date ?? "").localeCompare(b.due_date ?? ""));
  }, [statusModal, tasks, nowMs]);

  const todayPercent = ((today.getTime() - timeline.start.getTime()) / timeline.span) * 100;

  /**
   * 甘特轨道默认定位（2026-11-30 用户反馈）：把「今天」放在可视窗口横向 1/3 处，
   * 右侧留出 2/3 给后续任务。只在首次进入或切换档位时执行，用户手动滑动后
   * 不会被下一次刷新拽回去。
   */
  const ganttScrollRef = useRef<HTMLDivElement | null>(null);
  const ganttScrollInitRef = useRef<RangeKey | null>(null);
  useLayoutEffect(() => {
    if (ganttScrollInitRef.current === range) return;
    const el = ganttScrollRef.current;
    if (!el) return;
    const track = el.querySelector<HTMLElement>("[data-pj-gantt-track]");
    if (!track || el.clientWidth === 0) return;
    const trackWidth = track.scrollWidth || track.offsetWidth;
    const railWidth =
      parseFloat(getComputedStyle(track).getPropertyValue("--pj-rail")) || 152;
    const todayRatio = Math.max(
      0,
      Math.min(1, (today.getTime() - timeline.start.getTime()) / timeline.span),
    );
    // 以「时间轴画布」而不是整条轨道为参照：今天落在画布可视宽度的 1/3 处。
    const canvasWidth = Math.max(1, trackWidth - railWidth);
    const canvasViewport = Math.max(1, el.clientWidth - railWidth);
    el.scrollLeft = Math.max(
      0,
      todayRatio * canvasWidth - canvasViewport / 3,
    );
    ganttScrollInitRef.current = range;
  }, [range, ganttGroups, today, timeline]);

  /** 四象限与甘特行共用同一个编辑弹窗入口。 */
  function openEditor(taskId: string) {
    const task = taskMap.get(taskId);
    setEditing(taskId);
    setImportanceDraft(task?.importance ?? "待评估");
    setQuadrantDraft(task?.quadrant_override ?? "自动");
    setDueDraft(isoDay(task?.due_date ?? null));
    setDueKindDraft(task?.due_kind ?? "target");
    setReasonDraft("");
    setEditorError(null);
    announce(null);
  }

  async function saveEditor() {
    if (!editing) return;
    const task = taskMap.get(editing);
    if (!task) return;
    const reason = reasonDraft.trim();
    const importanceChanged = importanceDraft !== task.importance;
    const quadrantChanged = (task.quadrant_override ?? "自动") !== quadrantDraft;
    const currentDue = isoDay(task.due_date);
    const dueChanged = currentDue !== dueDraft || (Boolean(dueDraft) && dueKindDraft !== task.due_kind);
    if (!importanceChanged && !quadrantChanged && !dueChanged) {
      setEditing(null);
      return;
    }
    if ((importanceChanged || dueChanged) && !reason) {
      setEditorError("调整重要性或截止日期时需要填写理由。");
      return;
    }
    setBusy(true);
    setEditorError(null);
    try {
      if (importanceChanged) await shell.taskSetImportance(editing, importanceDraft, reason);
      if (quadrantChanged) {
        await shell.taskSetQuadrant(editing, quadrantDraft === "自动" ? null : quadrantDraft, reason || undefined);
      }
      if (dueChanged) {
        await shell.taskSetDue(editing, dueDraft || null, dueKindDraft, reason);
      }
      announce({ kind: "ok", text: "任务已更新。" });
      setEditing(null);
      setTick((n) => n + 1);
    } catch (e) {
      setEditorError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  function requestComplete() {
    if (!editingTask || busy) return;
    setEditorError(null);
    setCompleteConfirm(true);
  }

  async function markComplete() {
    if (!editing || busy) return;
    const task = taskMap.get(editing);
    if (!task) return;
    setBusy(true);
    setEditorError(null);
    try {
      const preState: WorkTaskState | null =
        task.state === "待确认"
          ? "待开始"
          : task.state === "待开始" || task.state === "暂停"
            ? "进行中"
            : null;
      if (preState) {
        try {
          await shell.taskTransition(editing, preState);
        } catch (e) {
          setEditorError("先转为" + preState + "失败：" + errText(e));
          return;
        }
      }
      try {
        await shell.taskTransition(editing, "已完成");
      } catch (e) {
        setEditorError(
          (preState ? "已转为" + preState + "，但" : "") + "标记完成失败：" + errText(e),
        );
        if (preState) setTick((n) => n + 1);
        return;
      }
      setCompleteConfirm(false);
      setEditing(null);
      setReviewSeed({ projectId: task.project_id ?? "", nonce: Date.now() });
      announce({
        kind: "ok",
        text: task.project_id
          ? "任务已完成并归档；可在下方「项目复盘」生成复盘。"
          : "任务已完成并归档；该任务未挂接项目，可先在「项目」区挂接后再复盘。",
      });
      setTick((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  /** OD-UI-900：从页头扇形「+」直接建任务（可带截止日期与项目挂接）。 */
  async function createQuickTask() {
    const title = quickTaskTitle.trim();
    if (!title) return;
    setQuickTaskBusy(true);
    try {
      await shell.taskCreate({
        title,
        due_date: quickTaskDue || null,
        project_id: quickTaskProject || null,
      });
      setQuickTaskOpen(false);
      setQuickTaskTitle("");
      setQuickTaskDue("");
      setQuickTaskProject("");
      announce({ kind: "ok", text: "已新建任务「" + title + "」。" });
      setTick((n) => n + 1);
    } catch (e) {
      announce({ kind: "err", text: errText(e) });
    } finally {
      setQuickTaskBusy(false);
    }
  }

  async function removeTask() {
    if (!deleteTaskId || busy) return;
    setBusy(true);
    try {
      await shell.taskDelete(deleteTaskId);
      announce({ kind: "ok", text: "任务已删除。" });
      setDeleteTaskId(null);
      setEditing(null);
      setTick((n) => n + 1);
    } catch (e) {
      announce({ kind: "err", text: errText(e) });
      setDeleteTaskId(null);
    } finally {
      setBusy(false);
    }
  }

  const editingTask = editing ? taskMap.get(editing) ?? null : null;

  const quadrantList = (
    <div className="pj-quads">
      {QUADRANT_COLUMNS.slice(0, 4).map((column) => {
        const items = visibleViews.filter((view) => view.quadrant === column.key);
        const expanded = expandedQuadrants[column.key];
        const important = column.key === "Q1" || column.key === "Q2";
        const urgent = column.key === "Q1" || column.key === "Q3";
        return (
          <section
            key={column.key}
            aria-label={column.label}
            data-quadrant-column={column.key}
            className="pj-quad"
          >
            <button
              type="button"
              className="pj-quad-head"
              aria-expanded={expanded}
              onClick={() =>
                setExpandedQuadrants((previous) => ({
                  ...previous,
                  [column.key]: !previous[column.key],
                }))
              }
            >
              <span className={"pj-quad-dot is-" + column.key} aria-hidden="true" />
              <span className="pj-quad-name">{column.label}</span>
              <span className="pj-quad-count">{items.length}</span>
              <Icon
                name={expanded ? "chevron-up" : "chevron-down"}
                className="pj-quad-chev"
              />
            </button>
            {expanded ? (
              <div className="pj-quad-list">
                {items.length === 0 ? (
                  <span className="pj-quad-empty" aria-label="此象限暂无任务">
                    0
                  </span>
                ) : (
                  items.map((view) => {
                    const task = taskMap.get(view.task_id);
                    const state = task?.state ?? "待开始";
                    const due = task?.due_date ? dayStart(task.due_date) : null;
                    const overdue =
                      due !== null &&
                      state !== "已完成" &&
                      state !== "已取消" &&
                      due.getTime() < nowMs;
                    const overdueDays =
                      overdue && due
                        ? Math.max(1, Math.floor((nowMs - due.getTime()) / 86_400_000))
                        : 0;
                    return (
                      <button
                        key={view.task_id}
                        type="button"
                        data-task-quadrant-row={view.task_id}
                        onClick={() => openEditor(view.task_id)}
                        title={view.title}
                        className="pj-quad-row"
                      >
                        <StateChip state={state} />
                        {important ? (
                          <span className="pj-quad-flag is-important" title="重要" aria-label="重要">
                            <Icon name="star" className="h-3 w-3" />
                          </span>
                        ) : null}
                        {urgent ? (
                          <span className="pj-quad-flag is-urgent" title="紧急" aria-label="紧急">
                            <Icon name="bell" className="h-3 w-3" />
                          </span>
                        ) : null}
                        <span className="pj-quad-row-title">{view.title}</span>
                        <span className={overdue ? "pj-quad-row-side is-overdue" : "pj-quad-row-side"}>
                          {overdue
                            ? "逾期 " + overdueDays + " 天"
                            : task?.due_date && due
                              ? mmdd(due)
                              : "—"}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );

  const projectHistory = (
    <section className="pj-history">
      <button
        type="button"
        className="pj-quad-head"
        aria-expanded={historyOpen}
        onClick={() => setHistoryOpen((open) => !open)}
      >
        <span className="pj-history-mark" aria-hidden="true">
          <Icon name="history" className="h-3.5 w-3.5" />
        </span>
        <span className="pj-quad-name">历史会话</span>
        <span className="pj-quad-count">{projectThreads.length}</span>
        <Icon
          name={historyOpen ? "chevron-up" : "chevron-down"}
          className="pj-quad-chev"
        />
      </button>
      {historyOpen ? (
        <div className="pj-quad-list">
          {projectThreads.length === 0 ? (
            <span className="pj-quad-empty">0</span>
          ) : (
            projectThreads.map((thread) => (
              <button
                key={thread.id}
                type="button"
                className="pj-history-row"
                title={thread.title}
                onClick={() => {
                  requestOpenThread(thread.id);
                  onNavigate?.("home");
                }}
              >
                <Icon name="chat" className="h-3 w-3 shrink-0" />
                <span className="pj-history-title">{thread.title || "未命名对话"}</span>
                <span className="pj-history-date mono">{threadDate(thread.updatedAt)}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </section>
  );

  const gantt = (
    <section aria-label="任务甘特图" data-pj-gantt="" className="pj-panel min-w-0">
      <div className="pj-panel-head">
        <span className="pj-panel-ic" aria-hidden="true">
          <Icon name="calendar" className="h-3.5 w-3.5" />
        </span>
        <div className="range-switch-pj ml-auto flex gap-1.5">
          {RANGE_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              onClick={() => setRange(option.key)}
              aria-pressed={range === option.key}
              className={
                "rounded-full px-3 py-1.5 text-[11px] transition " +
                (range === option.key
                  ? "bg-[color:var(--od-neu-accent-soft)] font-medium text-[color:var(--od-neu-accent-ink)] shadow-[var(--od-neu-inset-1)]"
                  : NEU_TILE + " text-[color:var(--od-neu-ink-2)]")
              }
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="pj-gantt">
        {ganttGroups.length === 0 ? (
          <p className="pt-2 text-[11.5px] text-[color:var(--od-neu-ink-3)]">
            当前范围内没有带截止日期的任务。
          </p>
        ) : (
          <div className="pj-gantt-scroll" ref={ganttScrollRef} data-pj-gantt-scroll="">
          <div
            className="pj-gantt-track relative flex flex-col"
            data-pj-gantt-body=""
            data-pj-gantt-track=""
          >
            <div className="pj-gantt-scale" aria-hidden="true">
              <span />
              <span className="pj-gantt-scale-cells">
                {ticks.map((day, index) => (
                  <span
                    key={index}
                    className={
                      "pj-gantt-scale-lbl" +
                      (day.toDateString() === today.toDateString() ? " is-today" : "")
                    }
                    style={{ left: (index / (ticks.length - 1)) * 100 + "%" }}
                  >
                    {mmdd(day)}
                  </span>
                ))}
              </span>
            </div>
            <span
              aria-hidden="true"
              className="pj-today-line pointer-events-none absolute -top-2 bottom-0"
              style={{
                left:
                  "calc(var(--pj-rail) + (100% - var(--pj-rail)) * " +
                  Math.max(0, Math.min(1, todayPercent / 100)) + ")",
              }}
            >
              <span className="pj-today-dot" />
            </span>
            {ganttGroups.map((group) => {
              const collapsed = isGroupCollapsed(group.projectId);
              const summary = ganttSummaries.get(group.projectId) ?? {
                ...group.summary,
                ratio: 0,
              };
              const rangeLabel = summaryRangeLabel(summary);
              return (
                <div
                  key={group.projectId || "unattached"}
                  data-project-gantt-group={group.projectId}
                  data-collapsed={collapsed}
                  className="pj-proj-row"
                >
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.projectId)}
                    aria-expanded={!collapsed}
                    className="pj-proj-rail text-left"
                    data-project-gantt-group-header={group.projectId}
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      <Icon
                        name={collapsed ? "chevron-down" : "chevron-up"}
                        className="h-3 w-3 shrink-0 text-[color:var(--od-neu-ink-3)]"
                      />
                      <span
                        title={group.projectName}
                        className="pj-proj-name truncate"
                      >
                        {group.projectName}
                      </span>
                    </span>
                    <span className="pj-proj-range">
                      {group.rows.length} 项 · {rangeLabel}
                    </span>
                  </button>
                  <div className="pj-proj-canvas">
                    {collapsed ? (
                      <div className="pj-lane is-compact" />
                    ) : (
                      group.rows.map(({ task, left, width, clamped }) => {
                        const progress = taskProgressRatio(task, nowMs);
                        const done = task.state === "已完成";
                        const ghost = task.state === "待开始" || task.state === "待确认" || task.state === "已取消";
                        const solid = done ? "is-ink" : ghost ? "is-ghost" : "is-accent";
                        const dueDay = task.due_date ? dayStart(task.due_date) : null;
                        const overdue =
                          !done &&
                          task.state !== "已取消" &&
                          dueDay !== null &&
                          dueDay.getTime() < nowMs;
                        const barWidth = Math.max(8, width);
                        const barRight = Math.min(95, left + barWidth);
                        return (
                          <div className="pj-lane" key={task.id}>
                            <button
                              type="button"
                              key={task.id}
                              data-task-gantt-row={task.id}
                              onClick={() => openEditor(task.id)}
                              title={task.title + " · " + task.state}
                              className={
                                "pj-bar " + solid +
                                (overdue ? " is-overdue" : "") +
                                (clamped && left <= 0 ? " is-clamped-left" : "") +
                                (clamped && left + width >= 100 ? " is-clamped-right" : "")
                              }
                              style={{ left: left + "%", width: barWidth + "%" }}
                            >
                              <span className="pj-bar-name">{task.title}</span>
                              <span className="pj-bar-meta">
                                <span
                                  aria-hidden="true"
                                  data-task-gantt-plan={task.id}
                                  className={
                                    "pj-bar-fill " + TASK_PLAN_BAR[task.state]
                                  }
                                  style={{ width: Math.round(width * progress * 100) + "%" }}
                                />
                              </span>
                            </button>
                            <div
                              className="pj-bar-tools"
                              style={{ left: "calc(" + barRight + "% + 8px)" }}
                            >
                              <button
                                type="button"
                                className="pj-bar-tool"
                                aria-label={"修改任务 " + task.title}
                                data-hover-hint="修改任务"
                                onClick={() => openEditor(task.id)}
                              >
                                <Icon name="edit" className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                className="pj-bar-tool is-danger"
                                aria-label={"删除任务 " + task.title}
                                data-hover-hint="删除任务"
                                onClick={() => setDeleteTaskId(task.id)}
                              >
                                <Icon name="trash" className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
            {collapsedCount > 0 ? (
              <p className="pt-3 text-[10.5px] text-[color:var(--od-neu-ink-3)]">
                已折叠 {collapsedCount} 组，展开查看
              </p>
            ) : null}
          </div>
          </div>
        )}
      </div>
    </section>
  );

  const projectCardsBlock = (
    <section className="pj-project-cards" aria-label="最近项目">
      {visibleProjectCards.length === 0 ? (
        <p className="pj-project-empty">暂无项目</p>
      ) : (
        <div
          ref={projectRowRef}
          className="pj-project-card-row"
          style={{
            gridTemplateColumns: `repeat(${visibleProjectCards.length}, minmax(0, 1fr))`,
          }}
        >
          {visibleProjectCards.map(({ project, total, done, ratio }) => (
            <article className="pj-project-card" data-project-card={project.project_id} key={project.project_id}>
              <div className="pj-project-card-head">
                <span
                  className="pj-state-dot"
                  data-task-state={project.status}
                  title={project.status}
                  aria-label={project.status}
                />
                <h3 title={project.name}>{project.name}</h3>
              </div>
              <div className="pj-project-card-progress">
                <span>进度</span>
                <span className="mono">{Math.round(ratio * 100)}%</span>
              </div>
              <span className="pj-project-card-track" aria-hidden="true">
                <span style={{ width: Math.round(ratio * 100) + "%" }} />
              </span>
              <div className="pj-project-card-foot">
                <div className="pj-project-tools">
                  <button
                    type="button"
                    className="pj-project-tool"
                    aria-label={"管理项目 " + project.name}
                    data-hover-hint="管理项目与任务"
                    onClick={() => {
                      setManageProjectId(project.project_id);
                      setManageOpen(true);
                    }}
                  >
                    <Icon name="branch" className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    className="pj-project-tool"
                    aria-label={"生成项目复盘 " + project.name}
                    data-hover-hint="生成项目复盘"
                    onClick={() =>
                      setReviewSeed({ projectId: project.project_id, nonce: Date.now() })}
                  >
                    <Icon name="refresh" className="h-3 w-3" />
                  </button>
                </div>
                <span className="pj-project-count mono">
                  {done}/{total} 任务
                </span>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );

  if (variant === "panel") {
    return (
      <section aria-label="任务四象限" data-task-quadrant="" className="min-w-0">
        {error ? (
          <p className="mb-2 rounded-2xl bg-error-container/70 px-3 py-2 text-[11px] text-on-error-container">
            读取四象限失败：{error}
          </p>
        ) : null}
        {quadrantList}
      </section>
    );
  }

  return (
    <section
      aria-label="项目跟踪"
      data-task-quadrant=""
      className="pj-page relative mx-auto max-w-[1600px]"
    >
      <div className="pj-head">
        <div className="pj-head-left">
          <h2 className="pj-head-title">项目跟踪</h2>
          <div className="pj-statusbar" data-pj-statusbar="">
            <button
              type="button"
              className="pj-chip"
              data-pj-chip-done=""
              onClick={() => setStatusModal("done")}
              title={"已完成 " + stats.done + " 项"}
            >
              <span className="pj-chip-ic">
                <Icon name="check" className="h-3.5 w-3.5" />
              </span>
              <span className="pj-chip-num">{stats.done}</span>
              <span className="pj-chip-label">已完成</span>
            </button>
            <button
              type="button"
              className="pj-chip"
              data-pj-chip-running=""
              onClick={() => setStatusModal("running")}
              title={"进行中 " + stats.running + " 项"}
            >
              <span className="pj-chip-ic">
                <Icon name="clock" className="h-3.5 w-3.5" />
              </span>
              <span className="pj-chip-num">{stats.running}</span>
              <span className="pj-chip-label">进行中</span>
            </button>
            <button
              type="button"
              className={"pj-chip" + (stats.overdue > 0 ? " is-warn" : "")}
              data-pj-chip-overdue=""
              onClick={() => setStatusModal("overdue")}
              title={"逾期 " + stats.overdue + " 项"}
            >
              <span className="pj-chip-ic">
                <Icon name="bell" className="h-3.5 w-3.5" />
              </span>
              <span className="pj-chip-num">{stats.overdue}</span>
              <span className="pj-chip-label">逾期</span>
            </button>
          </div>
        </div>
        <div className="pj-head-actions">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索任务"
            aria-label="搜索任务"
            className={
              "h-8 w-[150px] rounded-full px-3 text-[11.5px] text-[color:var(--od-neu-ink)] placeholder:text-[color:var(--od-neu-ink-3)] focus:outline-none " +
              NEU_INSET
            }
          />
          <button
            type="button"
            className="pj-fab"
            aria-label="项目管理"
            data-hover-hint="项目管理"
            onClick={() => {
              setManageProjectId("");
              setNewProjectNonce((value) => value + 1);
              setManageOpen(true);
            }}
          >
            <Icon name="folder" className="h-4 w-4" />
          </button>
        </div>
      </div>

      {localNotice ? (
        <p
          role="status"
          className={
            "relative mb-3 rounded-2xl px-4 py-2 text-[11.5px] leading-relaxed " +
            (localNotice.kind === "err"
              ? "bg-error-container/70 text-on-error-container"
              : "bg-[color:var(--od-neu-sunken)] text-[color:var(--od-neu-ink-2)]")
          }
        >
          {localNotice.text}
        </p>
      ) : null}
      {error ? (
        <p className="relative mb-3 rounded-2xl bg-error-container/70 px-4 py-2 text-[11.5px] leading-relaxed text-on-error-container">
          读取任务失败：{error}
        </p>
      ) : null}
      {loading ? (
        <p className="relative pb-2 text-[11.5px] text-[color:var(--od-neu-ink-3)]">正在读取任务…</p>
      ) : null}

      <div className="pj-main relative">
        <aside className="pj-panel pj-left-panel min-w-0" data-pj-quadrant-panel="">
          <div className="pj-left-head">
            <span className="pj-panel-ic" aria-hidden="true">
              <Icon name="checklist" className="h-3.5 w-3.5" />
            </span>
            <h3 className="sr-only">任务</h3>
            <span className="pj-left-count mono">{visibleViews.length}</span>
            <button
              type="button"
              className="pj-fab"
              aria-label="新建任务"
              data-hover-hint="新建任务"
              onClick={() => {
                setQuickTaskProject("");
                setQuickTaskOpen(true);
              }}
            >
              <Icon name="plus" className="h-4 w-4" />
            </button>
          </div>
          {quadrantList}
          {projectHistory}
        </aside>

        <div className="pj-right min-w-0">
          {gantt}
          {projectCardsBlock}
        </div>
      </div>

      {statusModal ? (
        <div
          className="pj-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-4"
          role="presentation"
          onClick={() => setStatusModal(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={statusModal === "done" ? "已完成任务" : statusModal === "running" ? "进行中任务" : "逾期任务"}
            onClick={(event) => event.stopPropagation()}
            className="wr-dialog flex max-h-[80vh] w-full max-w-[560px] flex-col overflow-hidden p-6"
          >
            <div className="flex items-center gap-3 pb-4">
              <span className="pj-panel-ic" aria-hidden="true">
                <Icon name={statusModal === "done" ? "check" : statusModal === "running" ? "clock" : "bell"} className="h-3.5 w-3.5" />
              </span>
              <h3 className="text-[13px] font-semibold text-[color:var(--od-neu-ink)]">
                {statusModal === "done" ? "已完成任务" : statusModal === "running" ? "进行中任务" : "逾期任务"}
              </h3>
              <span className="mono text-[11px] text-[color:var(--od-neu-ink-3)]">{statusTasks.length}</span>
              <button
                type="button"
                aria-label="关闭"
                data-hover-hint="关闭"
                onClick={() => setStatusModal(null)}
                className={"ml-auto flex h-9 w-9 items-center justify-center rounded-full text-[color:var(--od-neu-ink-2)] " + NEU_TILE}
              >
                <Icon name="x" className="h-4 w-4" />
              </button>
            </div>
            <div className="pj-status-list">
              {statusTasks.length === 0 ? (
                <p className="pj-status-empty">暂无</p>
              ) : (
                statusTasks.map((task) => {
                  const due = task.due_date ? dayStart(task.due_date) : null;
                  const overdue =
                    due !== null &&
                    task.state !== "已完成" &&
                    task.state !== "已取消" &&
                    due.getTime() < nowMs;
                  return (
                    <button
                      key={task.id}
                      type="button"
                      className="pj-status-row"
                      onClick={() => {
                        setStatusModal(null);
                        openEditor(task.id);
                      }}
                    >
                      <span className="pj-quad-row-ic" data-task-state={task.state} aria-hidden="true">
                        <Icon name={taskStateIcon(task.state)} className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="pj-quad-row-title">{task.title}</span>
                        <span className="pj-quad-row-meta">
                          <span className={overdue ? "pj-quad-row-state is-overdue" : "pj-quad-row-state"}>
                            {task.state}
                          </span>
                          {task.due_date ? (
                            <>
                              <span className="pj-quad-meta-dot" aria-hidden="true" />
                              <Icon name="clock" className="h-2.5 w-2.5" />
                              <span className="mono">{mmdd(due ?? new Date(task.due_date))}</span>
                            </>
                          ) : null}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      ) : null}

      {manageOpen ? (
        <div
          className="pj-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-4"
          role="presentation"
          onClick={() => setManageOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="项目与任务管理"
            onClick={(event) => event.stopPropagation()}
            className="wr-dialog flex max-h-[86vh] w-full max-w-[720px] flex-col overflow-y-auto p-6"
          >
            <div className="flex items-center gap-3 pb-3">
              <span className="pj-panel-ic" aria-hidden="true">
                <Icon name="branch" className="h-3.5 w-3.5" />
              </span>
              <h3 className="text-[16px] font-semibold text-[color:var(--od-neu-ink)]">项目与任务</h3>
              <button
                type="button"
                aria-label="关闭"
                data-hover-hint="关闭"
                onClick={() => setManageOpen(false)}
                className={"ml-auto flex h-9 w-9 items-center justify-center rounded-full text-[color:var(--od-neu-ink-2)] " + NEU_TILE}
              >
                <Icon name="x" className="h-4 w-4" />
              </button>
            </div>
            <ProjectMaintenance
              focusProjectId={manageProjectId || null}
              newProjectNonce={newProjectNonce}
              onNotice={announce}
              onChanged={() => setTick((n) => n + 1)}
            />
          </div>
        </div>
      ) : null}

      {reviewSeed ? (
        <div
          className="pj-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-4"
          role="presentation"
          onClick={() => setReviewSeed(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="项目复盘"
            onClick={(event) => event.stopPropagation()}
            className="wr-dialog flex max-h-[86vh] w-full max-w-[560px] flex-col overflow-y-auto p-5"
          >
            <div className="flex items-center gap-3 pb-3">
              <span className="pj-panel-ic" aria-hidden="true">
                <Icon name="refresh" className="h-3.5 w-3.5" />
              </span>
              <h3 className="text-[16px] font-semibold text-[color:var(--od-neu-ink)]">项目复盘</h3>
              <button
                type="button"
                aria-label="关闭"
                data-hover-hint="关闭"
                onClick={() => setReviewSeed(null)}
                className={"ml-auto flex h-9 w-9 items-center justify-center rounded-full text-[color:var(--od-neu-ink-2)] " + NEU_TILE}
              >
                <Icon name="x" className="h-4 w-4" />
              </button>
            </div>
            <ProjectReviewCard
              seed={reviewSeed}
              onNotice={announce}
              onChanged={() => setTick((n) => n + 1)}
            />
          </div>
        </div>
      ) : null}

      {quickTaskOpen ? (
        <div
          className="pj-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-4"
          role="presentation"
          onClick={() => setQuickTaskOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="新建任务"
            onClick={(event) => event.stopPropagation()}
            className="wr-dialog w-full max-w-[420px] p-6"
          >
            <div className="flex items-start gap-3 pb-4">
              <span className="flex h-10 w-10 items-center justify-center rounded-[13px] bg-[color:var(--od-neu-accent)] text-white shadow-[var(--od-neu-raise-1)]">
                <Icon name="edit" className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-[15px] font-semibold text-[color:var(--od-neu-ink)]">新建任务</h3>
              </div>
              <button
                type="button"
                aria-label="关闭"
                data-hover-hint="关闭"
                onClick={() => setQuickTaskOpen(false)}
                className={"flex h-9 w-9 items-center justify-center rounded-full text-[color:var(--od-neu-ink-2)] " + NEU_TILE}
              >
                <Icon name="x" className="h-4 w-4" />
              </button>
            </div>
            <div className="flex flex-col gap-4">
              <input
                value={quickTaskTitle}
                onChange={(event) => setQuickTaskTitle(event.target.value)}
                placeholder="任务标题"
                aria-label="任务标题"
                autoFocus
                className={
                  "h-10 w-full rounded-2xl px-3.5 text-[12.5px] text-[color:var(--od-neu-ink)] placeholder:text-[color:var(--od-neu-ink-3)] focus:outline-none " +
                  NEU_INSET
                }
              />
              <div className="flex gap-2.5">
                <input
                  type="date"
                  value={quickTaskDue}
                  onChange={(event) => setQuickTaskDue(event.target.value)}
                  aria-label="截止日期（可选）"
                  className={"h-10 flex-1 rounded-2xl px-3.5 text-[12px] text-[color:var(--od-neu-ink)] " + NEU_INSET}
                />
                <select
                  value={quickTaskProject}
                  onChange={(event) => setQuickTaskProject(event.target.value)}
                  aria-label="挂接项目（可选）"
                  className={"h-10 max-w-[160px] flex-1 rounded-2xl px-3 text-[12px] text-[color:var(--od-neu-ink)] " + NEU_INSET}
                >
                  <option value="">不挂接项目</option>
                  {projects.map((project) => (
                    <option key={project.project_id} value={project.project_id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setQuickTaskOpen(false)}
                className={"rounded-full px-4 py-2 text-[11.5px] text-[color:var(--od-neu-ink-2)] " + NEU_TILE}
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void createQuickTask()}
                disabled={quickTaskBusy || !quickTaskTitle.trim()}
                className="rounded-full bg-[color:var(--od-neu-accent)] px-5 py-2 text-[11.5px] font-medium text-white shadow-[var(--od-neu-raise-1)] disabled:opacity-50"
              >
                {quickTaskBusy ? "创建中…" : "创建任务"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={Boolean(deleteTaskId)}
        title="删除任务？"
        description={"「" + (deleteTaskId ? taskMap.get(deleteTaskId)?.title ?? "" : "") + "」删除后不可恢复。"}
        confirmLabel="删除"
        onConfirm={() => void removeTask()}
        onCancel={() => setDeleteTaskId(null)}
        testId="task-delete-confirm"
      />

      <ConfirmDialog
        open={completeConfirm && Boolean(editingTask)}
        title="标记任务完成？"
        description={
          "「" + (editingTask?.title ?? "") +
          "」完成后将从四象限归档，只出现在「已完成」列表。"
        }
        confirmLabel="标记完成"
        onConfirm={() => void markComplete()}
        onCancel={() => setCompleteConfirm(false)}
        testId="task-complete-confirm"
      />

      {editingTask ? (
        <div
          className="pj-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-4"
          role="presentation"
          onClick={() => setEditing(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="编辑任务"
            onClick={(event) => event.stopPropagation()}
            className="wr-dialog w-full max-w-[520px] p-6"
          >
            <div className="flex items-start gap-3 pb-4">
              <span className="flex h-10 w-10 items-center justify-center rounded-[13px] bg-[color:var(--od-neu-accent)] text-white shadow-[var(--od-neu-raise-1)]">
                <Icon name="edit" className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <h3 title={editingTask.title} className="truncate text-[15px] font-semibold text-[color:var(--od-neu-ink)]">
                  {editingTask.title}
                </h3>
                <p className="mt-1 text-[10.5px] text-[color:var(--od-neu-ink-3)]">
                  {editingTask.state} · 创建于 {isoDay(editingTask.created_at)}
                </p>
              </div>
              <button
                type="button"
                aria-label="关闭"
                data-hover-hint="关闭"
                onClick={() => setEditing(null)}
                className={"flex h-9 w-9 items-center justify-center rounded-full text-[color:var(--od-neu-ink-2)] " + NEU_TILE}
              >
                <Icon name="x" className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-col gap-4">
              <div>
                <p className="pb-2 text-[10.5px] tracking-[0.14em] text-[color:var(--od-neu-ink-3)]">重要性</p>
                <div className="flex flex-wrap gap-2">
                  {IMPORTANCE_CHOICES.map((level) => (
                    <button
                      key={level}
                      type="button"
                      onClick={() => setImportanceDraft(level)}
                      className={
                        "rounded-full px-3.5 py-1.5 text-[11.5px] transition " +
                        (importanceDraft === level
                          ? "bg-[color:var(--od-neu-accent-soft)] font-medium text-[color:var(--od-neu-accent-ink)] shadow-[var(--od-neu-inset-1)]"
                          : NEU_TILE + " text-[color:var(--od-neu-ink-2)]")
                      }
                    >
                      {level}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="pb-2 text-[10.5px] tracking-[0.14em] text-[color:var(--od-neu-ink-3)]">象限</p>
                <div className="flex flex-wrap gap-2">
                  {QUADRANT_CHOICES.map((choice) => (
                    <button
                      key={choice}
                      type="button"
                      onClick={() => setQuadrantDraft(choice)}
                      className={
                        "rounded-full px-3.5 py-1.5 text-[11.5px] transition " +
                        (quadrantDraft === choice
                          ? "bg-[color:var(--od-neu-accent-soft)] font-medium text-[color:var(--od-neu-accent-ink)] shadow-[var(--od-neu-inset-1)]"
                          : NEU_TILE + " text-[color:var(--od-neu-ink-2)]")
                      }
                    >
                      {choice === "自动" ? "自动" : QUADRANT_SHORT[choice] ?? choice}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="pb-2 text-[10.5px] tracking-[0.14em] text-[color:var(--od-neu-ink-3)]">截止日期</p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="date"
                    value={dueDraft}
                    onChange={(event) => setDueDraft(event.target.value)}
                    aria-label="截止日期"
                    className={"h-9 rounded-full px-3 text-[11.5px] text-[color:var(--od-neu-ink)] " + NEU_INSET}
                  />
                  {(["target", "hard"] as TaskDueKind[]).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => setDueKindDraft(kind)}
                      className={
                        "rounded-full px-3.5 py-1.5 text-[11.5px] transition " +
                        (dueKindDraft === kind
                          ? "bg-[color:var(--od-neu-accent-soft)] font-medium text-[color:var(--od-neu-accent-ink)] shadow-[var(--od-neu-inset-1)]"
                          : NEU_TILE + " text-[color:var(--od-neu-ink-2)]")
                      }
                    >
                      {kind === "hard" ? "硬截止" : "目标日"}
                    </button>
                  ))}
                </div>
              </div>

              <label className="block">
                <span className="block pb-2 text-[10.5px] tracking-[0.14em] text-[color:var(--od-neu-ink-3)]">调整理由</span>
                <input
                  value={reasonDraft}
                  onChange={(event) => setReasonDraft(event.target.value)}
                  placeholder="调整重要性或截止日期时必填"
                  className={
                    "h-10 w-full rounded-2xl px-3.5 text-[11.5px] text-[color:var(--od-neu-ink)] placeholder:text-[color:var(--od-neu-ink-3)] " +
                    NEU_INSET
                  }
                />
              </label>

              {editorError ? (
                <p className="rounded-xl bg-error-container/70 px-3 py-2 text-[11px] text-on-error-container">
                  {editorError}
                </p>
              ) : null}
            </div>

            <div className="mt-5 flex items-center justify-between gap-2.5">
              {editingTask.state !== "已完成" && editingTask.state !== "已取消" ? (
                <button
                  type="button"
                  onClick={requestComplete}
                  disabled={busy}
                  className="rounded-full bg-[color:var(--od-neu-accent-soft)] px-4 py-2 text-[11.5px] font-medium text-[color:var(--od-neu-accent-ink)] disabled:opacity-50"
                  data-task-complete-entry=""
                >
                  标记完成
                </button>
              ) : (
                <span />
              )}
              <div className="flex gap-2.5">
                <button
                  type="button"
                  onClick={() => setEditing(null)}
                  className={"rounded-full px-4 py-2 text-[11.5px] text-[color:var(--od-neu-ink-2)] " + NEU_TILE}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void saveEditor()}
                  disabled={busy}
                  className="rounded-full bg-[color:var(--od-neu-accent)] px-5 py-2 text-[11.5px] font-medium text-white shadow-[var(--od-neu-raise-1)] disabled:opacity-50"
                >
                  {busy ? "保存中…" : "保存修改"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}



/** ISO 时间 → datetime-local 输入值（本地时区，分钟精度）。 */

/** datetime-local 输入值 → 带本地时区的 ISO。 */


