import { useEffect, useRef, useState } from "react";

import { deepseekPricingForModel, type ModelIdentity } from "../deepseekPricing";

/** 首页顶栏的 DeepSeek 峰谷状态标记。只对 DeepSeek 模型显示。 */
export function DeepSeekPricingBadge({
  identity,
}: {
  identity?: ModelIdentity | null;
}) {
  const [now, setNow] = useState(() => new Date());
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const view = deepseekPricingForModel(identity, now);
  if (!view) return null;

  const official = view.kind === "official";
  const offpeak = official && view.period === "offpeak";
  const pillTone = official
    ? offpeak
      ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700"
      : "border-amber-500/25 bg-amber-500/10 text-amber-700"
    : "border-surface-variant/40 bg-surface-container text-on-surface-variant";
  const dotTone = official
    ? offpeak
      ? "bg-emerald-500"
      : "bg-amber-500"
    : "bg-outline";
  const label = official ? view.label : "DeepSeek · 按通道计费";

  return (
    <div ref={rootRef} className="relative hidden sm:block">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={official ? `DeepSeek ${label}` : "DeepSeek 第三方通道按通道计费"}
        data-testid="deepseek-pricing-badge"
        data-deepseek-period={official ? view.period : "channel"}
        className={
          "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[10.5px] font-medium transition-colors " +
          pillTone
        }
      >
        <span className={"h-1.5 w-1.5 rounded-full " + dotTone} aria-hidden="true" />
        <span className="whitespace-nowrap">{label}</span>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="DeepSeek 峰谷时段说明"
          data-testid="deepseek-pricing-popover"
          className="absolute right-0 top-full z-50 mt-2 w-[320px] rounded-xl border border-surface-variant/35 bg-surface-container-lowest p-3 text-left shadow-[0_18px_50px_rgba(20,24,40,0.16)]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-on-surface">
              {official ? "DeepSeek 官方 API" : "DeepSeek 第三方通道"}
            </span>
            {official ? (
              <span className="font-mono text-[10px] text-outline">北京时间 {view.timeLabel}</span>
            ) : null}
          </div>

          {official ? (
            <>
              <p className="mt-2 text-[12px] font-medium text-on-surface">
                当前 {view.period === "peak" ? "忙时" : "闲时（5 折）"}
                <span className="ml-1 text-[10.5px] font-normal text-outline">
                  距离{view.period === "peak" ? "闲时" : "忙时"}还有 {view.nextChangeLabel}
                </span>
              </p>
              <div className="mt-2 space-y-1 text-[10.5px] leading-relaxed text-on-surface-variant">
                <p>忙时：周一至周五 09:00–12:00、14:00–18:00</p>
                <p>闲时：其余时间、周末及法定节假日全天</p>
                <p>闲时价格为忙时的 50%</p>
              </div>
              <p className="mt-2 border-t border-surface-variant/25 pt-2 text-[10px] text-outline">
                按北京时间（UTC+8）计算，仅适用于 DeepSeek 官方 API。节假日表覆盖 2026–2027 年。
              </p>
            </>
          ) : (
            <p className="mt-2 text-[11px] leading-relaxed text-on-surface-variant">
              当前模型走的是第三方通道（{view.provider || "未知通道"}），DeepSeek 官方闲时折扣不一定适用，请按该通道的计费规则判断成本。
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
