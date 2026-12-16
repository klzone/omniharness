import { useEffect, useState } from "react";

import { deepseekTimeStatus } from "../deepseekPricing";

/** 首页顶栏的 DeepSeek 官方峰谷状态点：绿色闲时、橙色忙时，悬停显示说明。 */
export function DeepSeekPricingBadge() {
  const [now, setNow] = useState(() => new Date());
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const view = deepseekTimeStatus(now);
  const offpeak = view.period === "offpeak";
  const dotTone = offpeak
    ? "bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.14)]"
    : "bg-amber-500 shadow-[0_0_0_3px_rgba(245,158,11,0.16)]";
  const statusText = offpeak ? "闲时（5 折）" : "忙时";
  const nextText = offpeak ? "忙时" : "闲时";

  return (
    <div
      className="relative inline-flex h-7 w-5 items-center justify-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      <span
        tabIndex={0}
        role="img"
        aria-label={`DeepSeek 官方 API ${statusText}，距离${nextText}还有 ${view.nextChangeLabel}`}
        data-testid="deepseek-pricing-dot"
        data-deepseek-period={view.period}
        className={"block h-2 w-2 rounded-full outline-none " + dotTone}
      />
      {open ? (
        <div
          role="tooltip"
          data-testid="deepseek-pricing-tooltip"
          className="pointer-events-none absolute right-0 top-full z-50 mt-2 w-[300px] rounded-xl border border-surface-variant/35 bg-surface-container-lowest p-3 text-left shadow-[0_18px_50px_rgba(20,24,40,0.16)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-on-surface">
              DeepSeek 官方 API · {statusText}
            </span>
            <span className="font-mono text-[10px] text-outline">北京时间 {view.timeLabel}</span>
          </div>
          <p className="mt-1.5 text-[11px] text-on-surface-variant">
            距离{nextText}还有 {view.nextChangeLabel}
          </p>
          <div className="mt-2 space-y-1 border-t border-surface-variant/25 pt-2 text-[10.5px] leading-relaxed text-on-surface-variant">
            <p>忙时：周一至周五 09:00–12:00、14:00–18:00</p>
            <p>闲时：其余时间、周末及法定节假日全天</p>
            <p>闲时价格为忙时的 50%</p>
          </div>
          <p className="mt-2 border-t border-surface-variant/25 pt-2 text-[10px] text-outline">
            按北京时间（UTC+8）计算，节假日表覆盖 2026–2027 年。
          </p>
        </div>
      ) : null}
    </div>
  );
}
