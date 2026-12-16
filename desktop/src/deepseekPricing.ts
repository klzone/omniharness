/** DeepSeek 官方 API 峰谷时段（2026-08-17 起生效）。
 *
 * 忙时：北京时间周一至周五（不含中国法定节假日）09:00-12:00、14:00-18:00。
 * 闲时：其余全部时间，含周末和法定节假日全天；闲时价格为忙时的 50%。
 */

export interface ModelIdentity {
  provider: string;
  model: string;
  endpointHost?: string | null;
}

export type DeepSeekPeriod = "peak" | "offpeak";

export interface DeepSeekTimeStatus {
  period: DeepSeekPeriod;
  label: string;
  nextChangeLabel: string;
  minutesUntilChange: number;
  dateKey: string;
  timeLabel: string;
}

export interface DeepSeekPricingStatus extends DeepSeekTimeStatus {
  kind: "official";
  model: string;
}

export interface DeepSeekChannelPricingStatus {
  kind: "channel";
  model: string;
  provider: string;
}

export type DeepSeekPricingView = DeepSeekPricingStatus | DeepSeekChannelPricingStatus;

function addRange(target: Set<string>, start: string, end: string): void {
  const cursor = new Date(start + "T00:00:00Z");
  const last = new Date(end + "T00:00:00Z");
  while (cursor.getTime() <= last.getTime()) {
    target.add(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}

/** 国务院办公厅 2026、2027 年部分节假日安排中的放假日期。 */
export const CHINA_HOLIDAYS: ReadonlySet<string> = (() => {
  const dates = new Set<string>();
  // 2026
  addRange(dates, "2026-01-01", "2026-01-03");
  addRange(dates, "2026-02-15", "2026-02-23");
  addRange(dates, "2026-04-04", "2026-04-06");
  addRange(dates, "2026-05-01", "2026-05-05");
  addRange(dates, "2026-06-19", "2026-06-21");
  addRange(dates, "2026-09-25", "2026-09-27");
  addRange(dates, "2026-10-01", "2026-10-07");
  // 2027
  addRange(dates, "2027-01-01", "2027-01-03");
  addRange(dates, "2027-02-05", "2027-02-13");
  addRange(dates, "2027-04-03", "2027-04-05");
  addRange(dates, "2027-05-01", "2027-05-05");
  dates.add("2027-06-09");
  dates.add("2027-09-15");
  addRange(dates, "2027-10-01", "2027-10-07");
  return dates;
})();

const BEIJING_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

interface BeijingParts {
  dateKey: string;
  hour: number;
  minute: number;
  weekday: number;
}

export function beijingParts(date: Date): BeijingParts {
  const parts: Record<string, string> = {};
  for (const part of BEIJING_FORMATTER.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    dateKey,
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

export function isPeakAt(date: Date, holidays: ReadonlySet<string> = CHINA_HOLIDAYS): boolean {
  const parts = beijingParts(date);
  if (parts.weekday === 0 || parts.weekday === 6) return false;
  if (holidays.has(parts.dateKey)) return false;
  const minutes = parts.hour * 60 + parts.minute;
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60);
}

export function formatCountdown(minutes: number): string {
  const safe = Math.max(1, Math.round(minutes));
  if (safe < 60) return `${safe} 分钟`;
  const hours = Math.floor(safe / 60);
  const remainder = safe % 60;
  return remainder > 0 ? `${hours} 小时 ${remainder} 分` : `${hours} 小时`;
}

function minutesUntilChange(date: Date, holidays: ReadonlySet<string>): number {
  const current = isPeakAt(date, holidays);
  const base = new Date(date.getTime());
  base.setUTCSeconds(0, 0);
  for (let offset = 1; offset <= 60 * 24 * 14; offset += 1) {
    const probe = new Date(base.getTime() + offset * 60_000);
    if (isPeakAt(probe, holidays) !== current) return offset;
  }
  return 60 * 24 * 14;
}

export function deepseekTimeStatus(
  date: Date,
  holidays: ReadonlySet<string> = CHINA_HOLIDAYS,
): DeepSeekTimeStatus {
  const parts = beijingParts(date);
  const peak = isPeakAt(date, holidays);
  const minutesUntil = minutesUntilChange(date, holidays);
  return {
    period: peak ? "peak" : "offpeak",
    label: peak ? "忙时" : "闲时 · 5 折",
    nextChangeLabel: formatCountdown(minutesUntil),
    minutesUntilChange: minutesUntil,
    dateKey: parts.dateKey,
    timeLabel: `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`,
  };
}

export function isOfficialDeepSeek(identity: ModelIdentity): boolean {
  const host = String(identity.endpointHost || "").trim().toLowerCase();
  if (host) {
    return host === "api.deepseek.com" || host.endsWith(".deepseek.com");
  }
  const provider = String(identity.provider || "").trim().toLowerCase();
  return provider === "deepseek" || provider.startsWith("deepseek-") || provider.includes("deepseek");
}

export function deepseekPricingForModel(
  identity: ModelIdentity | null | undefined,
  date: Date,
  holidays: ReadonlySet<string> = CHINA_HOLIDAYS,
): DeepSeekPricingView | null {
  if (!identity || !/deepseek/i.test(identity.model || "")) return null;
  if (!isOfficialDeepSeek(identity)) {
    return { kind: "channel", model: identity.model, provider: identity.provider };
  }
  return {
    kind: "official",
    model: identity.model,
    ...deepseekTimeStatus(date, holidays),
  };
}
