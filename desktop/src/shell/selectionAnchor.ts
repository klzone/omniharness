import { useEffect, useState } from "react";

/** 选区锚点保存元素与元素内的相对位置，滚动后按当前 DOM 矩形重新测量。 */
export type SelectionAnchor = {
  element: HTMLElement;
  offsetX: number;
  offsetY: number;
  elementScrollTop: number;
};

export type AnchorPoint = { x: number; y: number };

export function measureAnchor(anchor: SelectionAnchor): AnchorPoint | null {
  const element = anchor.element;
  if (!element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return null;
  return {
    x: rect.left + anchor.offsetX,
    y: rect.top + anchor.offsetY - (element.scrollTop - anchor.elementScrollTop),
  };
}

/** 跟随正文滚动与窗口尺寸变化重新测量锚点，固定定位的浮层据此保持贴近选区。 */
export function useFollowAnchor(anchor: SelectionAnchor | null): AnchorPoint | null {
  const [point, setPoint] = useState<AnchorPoint | null>(() =>
    anchor ? measureAnchor(anchor) : null,
  );

  useEffect(() => {
    if (!anchor) {
      setPoint(null);
      return;
    }

    let frame = 0;
    const update = () => {
      frame = 0;
      setPoint(measureAnchor(anchor));
    };
    const schedule = () => {
      if (frame === 0) frame = window.requestAnimationFrame(update);
    };

    update();
    const scroller = anchor.element.closest(".wd-canvas-main");
    scroller?.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(anchor.element);

    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      scroller?.removeEventListener("scroll", schedule);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  }, [anchor]);

  return point;
}

/** 浮层优先放在锚点下方，底部空间不足时翻到上方，仍放不下才贴视口内边距。 */
export function placeFloatingCard(
  anchorY: number,
  cardHeight: number,
  viewportHeight: number,
  gap = 16,
  margin = 16,
): number {
  const below = Math.max(margin, anchorY + gap);
  if (below + cardHeight <= viewportHeight - margin) return below;
  const above = anchorY - cardHeight - gap;
  if (above >= margin) return above;
  return Math.max(margin, Math.min(below, viewportHeight - cardHeight - margin));
}
