import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { shell } from "../api";
import {
  buildEvolutionRows,
  buildEvolutionTimeline,
  filterEvolutionUpdates,
} from "../knowledgeEvolution";
import type { HistoryTimelineRow } from "../knowledgeWikiView";
import type { KnowledgeVaultNote, WikiHistoryEntry } from "../types";

const ACTION_BADGE: Record<string, string> = {
  create: "bg-emerald-100 text-emerald-800",
  update: "bg-primary/10 text-primary",
  rollback: "bg-amber-100 text-amber-900",
  already_applied: "bg-surface-container text-on-surface-variant",
};

function actionBadgeClass(action: string): string {
  return ACTION_BADGE[action] ?? "bg-surface-container text-on-surface-variant";
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Explorer 演进视图：最近更新的按日期时间线，以及当前选中笔记的版本链。
 *
 * 最近更新只加载一次；选中笔记时才读取该页的完整历史。回滚确认由
 * KnowledgeVaultPage 的 ConfirmDialog 统一处理，成功后的扫描与索引刷新
 * 也在页面侧完成，这里只刷新自己的时间线。
 */
export function KnowledgeEvolutionView({
  selectedPath,
  note,
  onOpenEntry,
  onRollbackVersion,
}: {
  selectedPath: string | null;
  note: KnowledgeVaultNote | null;
  onOpenEntry: (relativePath: string) => void;
  onRollbackVersion: (
    relativePath: string,
    row: HistoryTimelineRow,
    handlers: { onDone: (message: string) => void; onCancel: () => void },
  ) => void;
}) {
  const [updates, setUpdates] = useState<WikiHistoryEntry[]>([]);
  const [updatesBusy, setUpdatesBusy] = useState(false);
  const [updatesError, setUpdatesError] = useState<string | null>(null);
  const [history, setHistory] = useState<WikiHistoryEntry[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyMessage, setHistoryMessage] = useState<string | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);

  const updatesSeq = useRef(0);
  const historySeq = useRef(0);
  const mountedRef = useRef(true);
  const selectedPathRef = useRef<string | null>(selectedPath);
  selectedPathRef.current = selectedPath;

  const loadUpdates = useCallback(async () => {
    const seq = ++updatesSeq.current;
    setUpdatesBusy(true);
    setUpdatesError(null);
    try {
      const entries = await shell.wikiRecentUpdates(50);
      if (seq !== updatesSeq.current) return;
      setUpdates(entries);
    } catch (error) {
      if (seq !== updatesSeq.current) return;
      setUpdatesError(errText(error));
    } finally {
      if (seq === updatesSeq.current) setUpdatesBusy(false);
    }
  }, []);

  const loadSelectedHistory = useCallback(async (relativePath: string | null) => {
    const seq = ++historySeq.current;
    if (!relativePath) {
      setHistory([]);
      setHistoryBusy(false);
      setHistoryError(null);
      return;
    }
    setHistoryBusy(true);
    setHistoryError(null);
    try {
      const entries = await shell.wikiHistoryList(relativePath);
      if (seq !== historySeq.current) return;
      setHistory(entries);
    } catch (error) {
      if (seq !== historySeq.current) return;
      setHistory([]);
      setHistoryError(errText(error));
    } finally {
      if (seq === historySeq.current) setHistoryBusy(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadUpdates();
    return () => {
      mountedRef.current = false;
      updatesSeq.current += 1;
      historySeq.current += 1;
    };
  }, [loadUpdates]);

  useEffect(() => {
    setHistoryMessage(null);
    setHistory([]);
    void loadSelectedHistory(selectedPath);
  }, [selectedPath, loadSelectedHistory]);

  const currentShaReady = Boolean(
    selectedPath && note && note.relative_path === selectedPath,
  );
  const currentSha = currentShaReady && note ? note.sha256 : "";
  const filteredUpdates = useMemo(
    () => filterEvolutionUpdates(updates, selectedPath),
    [updates, selectedPath],
  );
  const groups = useMemo(
    () => buildEvolutionTimeline(filteredUpdates, currentSha),
    [filteredUpdates, currentSha],
  );
  const historyRows = useMemo(
    () => buildEvolutionRows(history, currentSha),
    [history, currentSha],
  );

  const requestRollback = (row: HistoryTimelineRow) => {
    if (!selectedPath || !row.restorable || rollbackBusy || !currentShaReady) return;
    setRollbackBusy(true);
    onRollbackVersion(selectedPath, row, {
      onDone: (message) => {
        if (!mountedRef.current) return;
        setHistoryMessage(message);
        setRollbackBusy(false);
        void Promise.all([loadUpdates(), loadSelectedHistory(selectedPathRef.current)]);
      },
      onCancel: () => {
        if (mountedRef.current) setRollbackBusy(false);
      },
    });
  };

  const rollbackTitle = (row: HistoryTimelineRow): string => {
    if (row.restorable) return `回滚到 ${row.shortSha}`;
    if (!currentShaReady) return "正在读取当前版本";
    if (row.shortSha === currentSha.slice(0, 8)) return "当前版本";
    return "没有该版本快照";
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2.5" data-testid="knowledge-evolution-view">
      <div className="flex flex-none flex-wrap items-center gap-2 rounded-xl bg-white/65 px-3 py-2">
        <h3 className="text-[12.5px] font-semibold text-on-surface">演进</h3>
        <span className="mono max-w-[42ch] truncate text-[10px] text-on-surface-variant" title={selectedPath ?? ""}>
          {selectedPath ? `当前范围：${selectedPath}` : "全部最近更新"}
        </span>
        <span className="mono text-[9.5px] text-outline">
          最近 50 条中命中 {filteredUpdates.length} 条
        </span>
        <button
          type="button"
          className="ml-auto rounded-lg border border-outline-variant/60 px-2.5 py-1 text-[10.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
          onClick={() =>
            void Promise.all([loadUpdates(), loadSelectedHistory(selectedPathRef.current)])
          }
          disabled={updatesBusy}
          data-testid="evolution-refresh"
        >
          {updatesBusy ? "读取中…" : "刷新时间线"}
        </button>
      </div>

      {updatesError ? (
        <div className="flex flex-none items-center gap-2 rounded-lg bg-error-container/40 px-3 py-1.5" role="alert">
          <p className="text-[10.5px] text-error">最近更新读取失败：{updatesError}</p>
          <button
            type="button"
            className="ml-auto text-[10px] text-primary hover:underline"
            onClick={() => void loadUpdates()}
          >
            重试
          </button>
        </div>
      ) : null}

      <div className="flex-1 min-h-0 grid grid-cols-1 gap-2.5 xl:grid-cols-[minmax(0,1fr)_minmax(300px,380px)]">
        <section className="min-h-0 overflow-y-auto rounded-[20px] border border-white/90 bg-white/80 p-3">
          <div className="flex flex-wrap items-baseline gap-2 border-b border-surface-variant/20 pb-2">
            <h4 className="text-[12.5px] font-semibold text-on-surface">按日期</h4>
            <span className="mono text-[9.5px] text-outline">{groups.length} 个日期</span>
            <span className="text-[9.5px] text-outline">条目点击打开笔记详情</span>
          </div>

          {updatesBusy && updates.length === 0 ? (
            <p className="mt-3 text-[11px] text-outline">读取最近更新…</p>
          ) : groups.length === 0 ? (
            <div className="mt-3 rounded-xl bg-[color:var(--od-neu-sunken)] px-4 py-8 text-center shadow-[var(--od-neu-inset-1)]">
              <p className="text-[12.5px] font-medium text-[color:var(--od-neu-ink)]">还没有版本记录</p>
              <p className="mt-1 text-[11px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
                {selectedPath
                  ? "当前选中范围内没有 Wiki 台账记录。换一篇笔记或取消选择后可查看全部最近更新。"
                  : "经 Wiki 写入器写入、整合或回滚过的页面才会出现在这里。"}
              </p>
            </div>
          ) : (
            <div className="mt-2 space-y-3" data-testid="evolution-timeline">
              {groups.map((group) => (
                <div key={group.date}>
                  <div className="sticky top-0 z-10 flex items-baseline gap-2 bg-white/95 py-1 backdrop-blur-sm">
                    <h5 className="mono text-[10.5px] font-semibold text-on-surface">{group.date}</h5>
                    <span className="mono text-[9px] text-outline">{group.rows.length} 条</span>
                  </div>
                  <div className="space-y-1">
                    {group.rows.map((row) => {
                      const isSelected = Boolean(
                        selectedPath &&
                          row.path.replace(/\\/g, "/") === selectedPath.replace(/\\/g, "/"),
                      );
                      return (
                        <button
                          key={row.key}
                          type="button"
                          className={
                            "w-full rounded-lg px-2.5 py-1.5 text-left transition-colors " +
                            (isSelected
                              ? "bg-primary/10 ring-1 ring-primary/25"
                              : "bg-surface-container-low hover:bg-surface-container")
                          }
                          onClick={() => row.path && onOpenEntry(row.path)}
                          data-testid="evolution-entry"
                          data-path={row.path}
                        >
                          <span className="flex flex-wrap items-baseline gap-2">
                            <span className={"rounded px-1.5 py-0.5 text-[9px] " + actionBadgeClass(row.action)}>
                              {row.actionLabel}
                            </span>
                            <span className="mono text-[9.5px] text-outline">{row.timeText.slice(11) || row.timeText}</span>
                            <span className="min-w-0 flex-1 mono text-[10px] text-primary break-all">{row.path}</span>
                            <span className="flex-none mono text-[9px] text-on-surface-variant">{row.shortSha}</span>
                          </span>
                          <span className="mt-0.5 block truncate text-[10px] text-on-surface-variant">
                            {row.diffSummary || "无差异摘要"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <aside className="min-h-0 overflow-y-auto">
          <section
            className="rounded-[20px] border border-white/90 bg-white/80 p-3"
            data-testid="evolution-history-panel"
          >
            <div className="flex flex-wrap items-baseline gap-2 border-b border-surface-variant/20 pb-2">
              <h4 className="text-[12.5px] font-semibold text-on-surface">版本历史</h4>
              <span className="mono text-[9.5px] text-outline">{historyRows.length} 条</span>
              <span className="ml-auto text-[9px] text-outline">回滚会先存档当前版本</span>
            </div>

            {!selectedPath ? (
              <p className="mt-3 text-[10.5px] leading-relaxed text-on-surface-variant">
                在体系视图选中一篇主题或知识点后，这里显示它的版本链与回滚入口。
              </p>
            ) : (
              <>
                <p className="mt-2 mono text-[9.5px] text-outline break-all">{selectedPath}</p>
                {historyBusy && historyRows.length === 0 ? (
                  <p className="mt-2 text-[10.5px] text-outline">读取版本历史…</p>
                ) : null}
                {historyError ? (
                  <p className="mt-2 rounded bg-error-container/40 px-2 py-1 text-[10.5px] text-error" role="alert">
                    版本历史读取失败：{historyError}
                  </p>
                ) : null}
                {historyMessage ? (
                  <p className="mt-2 rounded bg-surface-container-low px-2 py-1 text-[10.5px] leading-relaxed text-on-surface-variant" role="status">
                    {historyMessage}
                  </p>
                ) : null}
                {!historyBusy && !historyError && historyRows.length === 0 ? (
                  <p className="mt-2 text-[10.5px] leading-relaxed text-on-surface-variant">
                    没有版本记录。只有经 Wiki 写入器写入或回滚过的页面才会记录快照。
                  </p>
                ) : null}
                {historyRows.length > 0 ? (
                  <div className="mt-2 max-h-[62vh] space-y-1 overflow-y-auto" data-testid="evolution-history-list">
                    {historyRows.map((row) => (
                      <div
                        key={row.key}
                        className="rounded-lg bg-surface-container-low px-2 py-1.5"
                        data-testid="evolution-history-item"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={"rounded px-1.5 py-0.5 text-[9px] " + actionBadgeClass(row.action)}>
                            {row.actionLabel}
                          </span>
                          <span className="mono text-[9.5px] text-on-surface-variant">{row.shortSha}</span>
                          <span className="mono text-[9px] text-outline">{row.timeText}</span>
                        </div>
                        <p className="mt-1 text-[10px] leading-relaxed text-on-surface-variant break-words">
                          {row.diffSummary || "无差异摘要"}
                        </p>
                        <div className="mt-1 flex items-center gap-2">
                          <button
                            type="button"
                            className="rounded border border-outline-variant/50 px-2 py-0.5 text-[9.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
                            onClick={() => requestRollback(row)}
                            disabled={!row.restorable || rollbackBusy || !currentShaReady}
                            title={rollbackTitle(row)}
                            data-testid="evolution-history-rollback"
                            data-sha={row.targetSha.slice(0, 8)}
                          >
                            回滚到此版本
                          </button>
                          {!row.restorable ? (
                            <span className="text-[9px] text-outline">{rollbackTitle(row)}</span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
