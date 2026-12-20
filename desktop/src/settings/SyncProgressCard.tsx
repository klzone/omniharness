import type { SyncStatusView } from "../types";

export function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return hours + ":" + String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0");
  }
  return String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0");
}

export function SyncProgressCard({
  status,
  nowMs,
}: {
  status: SyncStatusView | null;
  nowMs: number;
}) {
  if (!status || !status.running) return null;
  const progress = status.progress;
  const startedAt =
    progress?.started_at && progress.started_at > 0 ? progress.started_at : 0;
  const elapsed = startedAt > 0 ? Math.max(0, Math.floor(nowMs / 1000 - startedAt)) : 0;
  const total = progress?.total ?? 0;
  const completed = progress?.completed ?? 0;
  const percent =
    total > 0 ? Math.min(100, Math.max(0, Math.round((completed / total) * 100))) : null;
  const scopeLabel = progress?.scope
    ? status.scopes.find((scope) => scope.name === progress.scope)?.label ?? progress.scope
    : "";
  const counts = progress
    ? [
        progress.pulled > 0 ? "拉取 " + progress.pulled : "",
        progress.pushed > 0 ? "推送 " + progress.pushed : "",
        progress.backed_up > 0 ? "备份 " + progress.backed_up : "",
        progress.deleted > 0 ? "清理 " + progress.deleted : "",
        progress.conflicts > 0 ? "冲突 " + progress.conflicts : "",
      ].filter(Boolean)
    : [];

  return (
    <div className="status-card sync-progress-card" aria-live="polite">
      <div className="status-row">
        <span className="k">同步状态</span>
        <span className="v">
          同步进行中 · 已用时 {formatDuration(elapsed)}
          {percent !== null ? " · " + percent + "%" : ""}
        </span>
      </div>
      <div className="status-row">
        <span className="k">当前进度</span>
        <span className="v">
          {scopeLabel ? "[" + scopeLabel + "] " : ""}
          {progress?.message || "准备中…"}
          {total > 0 ? "（" + completed + " / " + total + "）" : ""}
        </span>
      </div>
      {total > 0 ? (
        <div
          className="sync-progress-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? 0}
        >
          <div
            className="sync-progress-fill"
            style={{ width: String(percent ?? 0) + "%" }}
          />
        </div>
      ) : null}
      {counts.length > 0 ? <div className="hint mono">{counts.join(" · ")}</div> : null}
    </div>
  );
}
