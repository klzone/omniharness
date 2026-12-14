// 写作页：写作对话区（OD-ARCH-094 S02/S04）。
//
// 视觉定位：创作台与知识库统一为 Aetheria 浅色卡面、靛青主色和细分隔线；
// 区块标题只用中文；状态用短标签，不再叠英文副标题或解释性说明。

import { Icon } from "../components/Icon";
import type { SceneThread } from "../sceneThreads";
import { relativeUpdated } from "../writingStudio";

const CARD =
  "pj-panel px-4 py-4 lg:px-5 lg:py-5 min-w-0";

function CardHead({
  title,
  count,
}: {
  title: string;
  count?: string;
}) {
  return (
    <div className="flex items-baseline gap-2.5 pb-3.5 border-b border-surface-variant/25">
      <h2 className="font-headline-md text-[16px] font-semibold tracking-tight text-on-surface">
        {title}
      </h2>
      {count ? (
        <span className="mono text-[10.5px] text-outline ml-auto shrink-0">{count}</span>
      ) : null}
    </div>
  );
}

/**
 * 左栏下：写作对话。
 * 数据就是既有的 writing 场景会话，不新建存储；常显、可继续对话。
 */
export function WritingInspirationShelf({
  threads,
  nowSeconds,
  onOpenThread,
  onNewThread,
  onUseForWriting,
}: {
  threads: SceneThread[];
  nowSeconds: number;
  onOpenThread: (id: string) => void;
  onNewThread: () => void;
  onUseForWriting?: (thread: SceneThread) => void;
}) {
  return (
    <section aria-label="写作对话" className={CARD} data-writing-inspiration="">
      <CardHead
        title="写作对话"
        count={threads.length > 0 ? `${threads.length} 段` : "空"}
      />
      {threads.length === 0 ? (
        <div className="pt-3.5">
          <span className="wr-empty-mark" aria-hidden="true">
            <Icon name="book" className="h-6 w-6" />
          </span>
          <button
            className="mt-2.5 text-[11px] text-primary hover:underline"
            onClick={onNewThread}
          >
            新对话
          </button>
        </div>
      ) : (
        <ul className="pt-3 flex flex-col gap-1.5 max-h-[260px] overflow-y-auto">
          {threads.slice(0, 12).map((t, i) => (
            <li key={t.id}>
              <div className="flex items-start gap-1">
                <button
                  onClick={() => onOpenThread(t.id)}
                  className="group min-w-0 flex-1 text-left rounded-[3px] px-2.5 py-2 hover:bg-surface-container-low border border-transparent hover:border-primary/20"
                  data-hover-hint={t.title}
                  data-inspiration-thread={t.id}
                >
                  <span className="flex items-baseline gap-2 min-w-0">
                    <span className="mono shrink-0 text-[9.5px] text-outline/70">
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <span className="min-w-0 flex-1 text-[12px] text-on-surface line-clamp-2 leading-snug break-words">
                      {t.title || "未命名对话"}
                    </span>
                  </span>
                  <span className="mt-1 flex items-center gap-2 pl-[22px] text-[10px] text-outline">
                    <span>{relativeUpdated(t.updatedAt, nowSeconds)}</span>
                    <span className="ml-auto text-primary opacity-0 group-hover:opacity-100">
                      继续对话 →
                    </span>
                  </span>
                </button>
                {onUseForWriting ? (
                  <button
                    type="button"
                    className="shrink-0 self-center rounded-lg px-2 py-1 text-[9.5px] text-primary hover:bg-primary/10"
                    onClick={() => onUseForWriting(t)}
                    data-use-thread-for-writing={t.id}
                    data-hover-hint="把这段对话带入写作台，作为新写作需求"
                  >
                    带入写作
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
