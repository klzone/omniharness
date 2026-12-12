/**
 * 三周节律卡（上周 / 本周 / 下周）。
 *
 * 诚实性约束：日期格上的标记全部来自宿主读盘的真实数据
 * （任务 due_date、日程 start_at、工作记录条目），由 TopNav 拉取后传入；
 * 数据缺失或读取失败时退回纯时间骨架（今天 / 已过 / 将来），不伪造业务内容。
 */
const WEEK_LABELS = ["一", "二", "三", "四", "五", "六", "日"];

function startOfWeek(base: Date): Date {
  const d = new Date(base);
  d.setHours(0, 0, 0, 0);
  const offset = (d.getDay() + 6) % 7; // 周一 = 0
  d.setDate(d.getDate() - offset);
  return d;
}

function addDays(base: Date, n: number): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + n);
  return d;
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function sameDayBefore(a: Date, b: Date): boolean {
  const x = new Date(a);
  x.setHours(0, 0, 0, 0);
  const y = new Date(b);
  y.setHours(0, 0, 0, 0);
  return x.getTime() < y.getTime();
}

/** 某个日期上的真实数据标记（由 TopNav 从宿主读盘结果汇总）。 */
export interface DayMarkers {
  /** 当天截止任务数（due_kind="hard"，到期未完成）。 */
  dueHard: number;
  /** 当天目标时间（due_kind="target"）且未完成的任务数。 */
  dueTarget: number;
  /** 当天日程数（start_at 落在当天）。 */
  schedules: number;
  /** 当天工作记录条数（仅记录库覆盖的周有值）。 */
  records: number;
}

const EMPTY_MARKERS: DayMarkers = { dueHard: 0, dueTarget: 0, schedules: 0, records: 0 };

function markerDotClass(m: DayMarkers): string | null {
  if (m.dueHard > 0) return "bg-error";
  if (m.dueTarget > 0) return "bg-tertiary";
  if (m.schedules > 0) return "bg-primary";
  if (m.records > 0) return "bg-secondary";
  return null;
}

function markerHint(m: DayMarkers): string | null {
  const parts: string[] = [];
  if (m.dueHard > 0) parts.push(`${m.dueHard} 个截止任务`);
  if (m.dueTarget > 0) parts.push(`${m.dueTarget} 个目标时间`);
  if (m.schedules > 0) parts.push(`${m.schedules} 条日程`);
  if (m.records > 0) parts.push(`${m.records} 条工作记录`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function ThreeWeekCalendar({
  now = new Date(),
  markers,
  selected,
  onSelect,
}: {
  now?: Date;
  /** 日期（本机时区 YYYY-MM-DD）→ 当天标记；缺省视为无数据。 */
  markers?: Map<string, DayMarkers>;
  /** 当前点选的日期（本机时区 YYYY-MM-DD），默认跟随今天。 */
  selected?: string;
  /** 点选某日期时的回调。 */
  onSelect?: (dateKey: string) => void;
}) {
  const thisMonday = startOfWeek(now);
  const weeks = [
    { label: "上周", start: addDays(thisMonday, -7) },
    { label: "本周", start: thisMonday },
    { label: "下周", start: addDays(thisMonday, 7) },
  ];

  return (
    <div className="flex flex-col gap-1.5">
      {/* 星期表头 */}
      <div className="flex items-center gap-1">
        <span className="w-9 shrink-0" />
        <div className="grid grid-cols-7 gap-1 flex-1 text-center font-label-caps text-[10px] text-outline">
          {WEEK_LABELS.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </div>
      </div>

      {weeks.map((week) => (
        <div key={week.label} className="flex items-center gap-1">
          <span className="w-9 shrink-0 font-label-caps text-[10px] text-outline">
            {week.label}
          </span>
          <div className="grid grid-cols-7 gap-1 flex-1">
            {Array.from({ length: 7 }, (_, i) => addDays(week.start, i)).map((d) => {
              const today = isSameDay(d, now);
              const past = sameDayBefore(d, now);
              const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
              const selectedDay = dateKey === selected;
              const dayMarkers = markers?.get(dateKey) ?? EMPTY_MARKERS;
              const dot = markerDotClass(dayMarkers);
              const hint = markerHint(dayMarkers);
              return (
                <button
                  key={d.toISOString()}
                  type="button"
                  onClick={() => onSelect?.(dateKey)}
                  data-hover-hint={
                    d.toLocaleDateString("zh-CN") + (hint ? "：" + hint : "")
                  }
                  aria-pressed={selectedDay}
                  aria-label={d.toLocaleDateString("zh-CN") + (hint ? "，" + hint : "")}
                  className={
                    "relative flex items-center justify-center h-7 rounded-md font-label-caps text-[10px] transition-colors " +
                    (selectedDay
                      ? "bg-primary/15 text-primary border border-primary/40 font-semibold"
                      : today
                        ? "bg-primary/10 text-primary border border-primary/25 font-semibold"
                        : past
                          ? "text-outline/55 hover:bg-white/70"
                          : "text-on-surface-variant hover:bg-white/70")
                  }
                >
                  {d.getDate()}
                  {dot ? (
                    <span className={"absolute bottom-0.5 w-1 h-1 rounded-full " + dot} />
                  ) : today ? (
                    <span className="absolute bottom-0.5 w-1 h-1 rounded-full bg-primary" />
                  ) : past ? (
                    <span className="absolute bottom-0.5 w-1 h-1 rounded-full bg-outline-variant/60" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {/* 图例 */}
      <div className="pt-1.5 mt-0.5 border-t border-surface-variant/20 flex items-center gap-3 font-label-caps text-[10px] text-outline">
        <span className="inline-flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full bg-error" />
          截止任务
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full bg-tertiary" />
          目标
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full bg-primary" />
          日程
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full bg-secondary" />
          工作记录
        </span>
      </div>

    </div>
  );
}
