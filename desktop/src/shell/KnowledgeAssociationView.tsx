import type { KnowledgeVaultIndex } from "../types";
import { KnowledgeGraphView } from "./KnowledgeGraphView";

/**
 * Explorer 关联视图：只包装局部图谱，不提供全量入口。
 *
 * 未选中笔记时不把 selectedPath 交给图谱，避免 local scope 退化成全局图；
 * 索引缺失与中心笔记不在索引里由 KnowledgeGraphView 给出明确空态。
 */
export function KnowledgeAssociationView({
  index,
  selectedPath,
  indexBusy,
  indexError,
  onRequestIndex,
  onOpenNote,
  onGoSystems,
}: {
  index: KnowledgeVaultIndex | null;
  selectedPath: string | null;
  indexBusy: boolean;
  indexError: string | null;
  onRequestIndex: () => void;
  onOpenNote: (relativePath: string) => void;
  onGoSystems: () => void;
}) {
  if (!selectedPath) {
    return (
      <section
        className="flex-1 min-h-0 flex items-center justify-center"
        data-testid="knowledge-association-empty"
      >
        <div className="max-w-md rounded-[20px] border border-white/90 bg-white/85 px-6 py-8 text-center shadow-[0_16px_40px_-18px_rgba(15,23,42,0.06)]">
          <p className="text-[13px] font-semibold text-on-surface">先在体系视图选择主题或知识点</p>
          <p className="mt-2 text-[11.5px] leading-relaxed text-on-surface-variant">
            关联视图以当前选中项为中心绘制局部图谱。未选中时不会退回全量图，避免把全库关系误读成当前条目的关系。
          </p>
          <button
            type="button"
            className="mt-4 rounded-lg bg-[color:var(--od-neu-accent-soft)] px-3.5 py-1.5 text-[11.5px] text-[color:var(--od-neu-accent-ink)]"
            onClick={onGoSystems}
            data-testid="knowledge-association-go-systems"
          >
            去体系视图选择
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="flex-1 min-h-0 flex flex-col" data-testid="knowledge-association-view">
      <KnowledgeGraphView
        index={index}
        selectedPath={selectedPath}
        indexBusy={indexBusy}
        indexError={indexError}
        onRequestIndex={onRequestIndex}
        onOpenNote={onOpenNote}
        localOnly
      />
    </section>
  );
}
