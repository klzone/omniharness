/**
 * KUI-01 ContextIndicator：把当前 AI 检索范围、锁定、档位与预算放在一行。
 *
 * 只读 store，不写范围；「修改」交给调用方切到知识库，「解除范围」直接清当前线程键。
 * 无预算数据时显示「—」，不拿 0 冒充真实用量。
 */

import { useSyncExternalStore } from "react";

import { Icon } from "../components/Icon";
import {
  knowledgeContextStore,
  topicTitleFromPath,
  type KnowledgeContextStore,
  type KnowledgeContextState,
} from "../knowledgeContextStore";

const SCOPE_LABELS: Record<KnowledgeContextState["scope"], string> = {
  global: "全局",
  topic: "主题",
  knowledge: "知识点",
  multi: "多主题",
  filtered: "筛选",
};

function scopeDetail(state: KnowledgeContextState): string {
  if (state.scope === "topic") {
    const titles = state.topic_paths.map(topicTitleFromPath).filter(Boolean);
    if (titles.length <= 2) return titles.join("、") || "—";
    return `${titles[0]} 等 ${titles.length} 个`;
  }
  if (state.scope === "multi") {
    const titles = state.topic_paths.map(topicTitleFromPath).filter(Boolean);
    return `${titles.length} 个主题`;
  }
  if (state.scope === "knowledge") {
    const path = state.knowledge_paths[0] ?? "";
    return topicTitleFromPath(path) || path || "—";
  }
  if (state.scope === "filtered") {
    const tags = state.filters.tags.length > 0 ? `标签 ${state.filters.tags.join("、")}` : "";
    const types =
      state.filters.wiki_types.length > 0
        ? `类型 ${state.filters.wiki_types.join("、")}`
        : "";
    return [tags, types].filter(Boolean).join(" · ") || "—";
  }
  return "整个知识库";
}

export interface ContextIndicatorProps {
  /** 当前对话线程键；与 HomeChat 的 threadKey 一致。 */
  threadId: string;
  /** 最近一轮检索档位；未检索过时显示「—」。 */
  mode?: "fast" | "deep" | null;
  budgetUsed?: number | null;
  budgetCap?: number | null;
  /** 打开范围编辑入口（当前指向知识库资产页）。 */
  onModify?: () => void;
  store?: KnowledgeContextStore;
  /** 紧凑铃铛模式：只在顶栏渲染一个带红点的铃铛，完整条放进通知中心。 */
  compact?: boolean;
  /** 紧凑模式点开铃铛时的展开内容（由调用方渲染弹层）。 */
  onOpenDetail?: () => void;
}

export function ContextIndicator({
  threadId,
  mode = null,
  budgetUsed = null,
  budgetCap = null,
  onModify,
  store = knowledgeContextStore,
  compact = false,
  onOpenDetail,
}: ContextIndicatorProps) {
  const state = useSyncExternalStore(
    store.subscribe,
    () => store.getContextFor(threadId),
  );
  const budget =
    typeof budgetUsed === "number" && typeof budgetCap === "number"
      ? `${budgetUsed}/${budgetCap}`
      : "—";
  const modeLabel = mode === "deep" ? "deep" : mode === "fast" ? "fast" : "—";

  if (compact) {
    // 首页顶栏紧凑态：只在用户显式设置过范围（非 global）或已锁定时亮红点，
    // 默认整库范围不打扰首页。点开交给调用方弹层（通知中心聚合项）。
    const hasExplicitScope = state.scope !== "global" || state.locked;
    return (
      <button
        type="button"
        onClick={onOpenDetail}
        className={"neu-icon-btn relative w-8 h-8 rounded-full text-on-surface-variant hover:text-on-surface flex items-center justify-center " + (hasExplicitScope ? "" : "opacity-70")}
        aria-label={`知识检索范围：${SCOPE_LABELS[state.scope]}；${scopeDetail(state)}；档位 ${modeLabel}；预算 ${budget}`}
        data-testid="knowledge-context-indicator"
        data-has-scope={hasExplicitScope ? "true" : "false"}
        data-hover-hint={`检索范围：${SCOPE_LABELS[state.scope]} · ${scopeDetail(state)}`}
      >
        <Icon name="bell" className="w-[19px] h-[19px]" />
        {hasExplicitScope ? (
          <span
            className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-error"
            data-testid="knowledge-context-red-dot"
          />
        ) : null}
      </button>
    );
  }

  return (
    <div
      className="mb-1 flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-[10px] bg-[color:var(--od-neu-sunken)] px-2.5 py-1 text-[10.5px] leading-relaxed text-on-surface-variant"
      data-testid="knowledge-context-indicator"
      aria-label={`知识检索范围：${SCOPE_LABELS[state.scope]}；${scopeDetail(state)}；${state.locked ? "已锁定" : "未锁定"}；档位 ${modeLabel}；预算 ${budget}`}
    >
      <span className="text-outline">范围</span>
      <span className="font-medium text-on-surface">{SCOPE_LABELS[state.scope]}</span>
      <span className="mono text-outline">{state.scope}</span>
      <span className="min-w-0 max-w-[260px] truncate">{scopeDetail(state)}</span>
      {state.locked ? (
        <span className="rounded-full bg-[color:var(--od-neu-accent-soft)] px-1.5 py-px text-[color:var(--od-neu-accent-ink)]">
          已锁定
        </span>
      ) : null}
      <span className="text-outline">档位</span>
      <span className="mono text-on-surface">{modeLabel}</span>
      <span className="text-outline">预算</span>
      <span className="mono text-on-surface">{budget}</span>
      <span className="ml-auto flex items-center gap-1">
        <button
          type="button"
          className="rounded border border-outline-variant/60 px-1.5 py-px text-[10px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
          onClick={onModify}
          disabled={!onModify}
          data-testid="knowledge-context-modify"
        >
          修改
        </button>
        <button
          type="button"
          className="rounded border border-outline-variant/60 px-1.5 py-px text-[10px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
          onClick={() => store.clearContextFor(threadId)}
          disabled={state.scope === "global"}
          data-testid="knowledge-context-clear"
        >
          解除范围
        </button>
      </span>
    </div>
  );
}
