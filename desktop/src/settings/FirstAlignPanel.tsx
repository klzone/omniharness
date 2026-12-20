import { useEffect, useState } from "react";

import { host, shell } from "../api";
import type { FirstAlignPreview, SyncRunResult, SyncStatusView } from "../types";
import { CardHead } from "./settingsShared";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DOMAIN_TITLES: Record<string, string> = {
  work: "选择工作目录",
  library: "选择库目录",
  artifacts: "选择成果目录",
  reading: "选择阅读目录",
};

export function FirstAlignPanel({
  status,
  onStatusChange,
  onApplied,
  onBusyChange,
  onMessage,
  ensureSaved,
}: {
  status: SyncStatusView;
  onStatusChange: (status: SyncStatusView) => void;
  onApplied: (result: SyncRunResult) => void;
  onBusyChange: (busy: boolean) => void;
  onMessage: (message: string | null) => void;
  ensureSaved: () => Promise<SyncStatusView | null>;
}) {
  const [preview, setPreview] = useState<FirstAlignPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [rootBusy, setRootBusy] = useState<string | null>(null);
  const [confirmMode, setConfirmMode] = useState<"mac" | "merge" | null>(null);
  const [alignBusy, setAlignBusy] = useState(false);
  const [alignError, setAlignError] = useState<string | null>(null);

  const required = status.needs_first_align || status.changed_roots.length > 0;
  const changedKey = status.changed_roots.join(",");

  async function loadPreview() {
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const saved = await ensureSaved();
      if (!saved) return;
      const next = await shell.syncFirstAlignPreview();
      setPreview(next);
    } catch (e) {
      setPreviewError(errorText(e));
    } finally {
      setPreviewBusy(false);
    }
  }

  useEffect(() => {
    if (required && !status.running && !alignBusy) {
      setPreview(null);
      void loadPreview();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.config_path, status.server_url, status.needs_first_align, changedKey]);

  async function handlePickRoot(domain: string) {
    setRootBusy(domain);
    setPreviewError(null);
    setAlignError(null);
    try {
      const picked = await host.pickDirectory(DOMAIN_TITLES[domain] ?? "选择同步目录");
      if (!picked) return;
      const next = await shell.syncSetLocalRoot(domain, picked);
      onStatusChange(next);
      await loadPreview();
    } catch (e) {
      setPreviewError(errorText(e));
    } finally {
      setRootBusy(null);
    }
  }

  async function handleApply(mode: "mac" | "merge") {
    setConfirmMode(null);
    setAlignBusy(true);
    setAlignError(null);
    onMessage(null);
    onBusyChange(true);
    try {
      const saved = await ensureSaved();
      if (!saved) return;
      const result = await shell.syncFirstAlignApply(mode);
      onApplied(result);
      if (result.ok) {
        setPreview(null);
        onMessage(
          mode === "mac"
            ? "已按 Mac 为准完成对齐，之后按正常增量同步"
            : "已合并两端内容，之后按正常增量同步",
        );
      } else {
        setAlignError("首次对齐未完成，请查看下方输出");
      }
    } catch (e) {
      setAlignError(errorText(e));
      try {
        onStatusChange(await shell.syncStatus());
      } catch {
        /* 保持现有状态 */
      }
    } finally {
      setAlignBusy(false);
      onBusyChange(false);
    }
  }

  function renderConfirmCard() {
    if (!confirmMode || !preview) return null;
    const downloadCount = preview.totals.mac_only + preview.totals.differ;
    const backupCount = preview.totals.local_only + preview.totals.differ;
    return (
      <div className="status-card sync-confirm-card">
        <p className="hint">
          {confirmMode === "mac"
            ? "将以 Mac 为准：下载 " +
              downloadCount +
              " 个文件，先备份本机 " +
              backupCount +
              " 个文件（本机独有或内容不同），再清理本机独有文件。不会物理删除，备份保存在应用数据目录的 sync 备份目录中。"
            : "将合并两端：下载 " +
              downloadCount +
              " 个文件，上传本机独有 " +
              preview.totals.local_only +
              " 个文件；同名但内容不同的 " +
              preview.totals.differ +
              " 个文件会保留本机 .win-conflict-* 副本。"}
          {" "}RSS 文章不参与同步；本地书籍与阅读进度/时长照常同步，时长按日累加合并。
        </p>
        <div className="actions">
          <button
            className="primary"
            onClick={() => void handleApply(confirmMode)}
            disabled={alignBusy || status.running}
          >
            {alignBusy || status.running
              ? "对齐中…"
              : confirmMode === "mac"
                ? "确认：以 Mac 为准对齐"
                : "确认：合并两端"}
          </button>
          <button
            className="ghost"
            onClick={() => setConfirmMode(null)}
            disabled={alignBusy}
          >
            取消
          </button>
        </div>
      </div>
    );
  }

  function renderPreviewBody() {
    if (previewBusy) return <p className="hint">正在对比 Mac 与本机文件…</p>;
    if (previewError) return <div className="alert">{previewError}</div>;
    if (!preview) {
      return (
        <div className="actions">
          <button
            className="ghost"
            onClick={() => void loadPreview()}
            disabled={previewBusy || alignBusy || status.running}
          >
            {previewBusy ? "读取中…" : "读取差异"}
          </button>
        </div>
      );
    }
    return (
      <>
        <p className="hint">
          同步范围：成果目录只同步最终文件（docx / md / pdf / pptx / xlsx / html / 图片等），跳过脚本、字体与过程文件；RSS
          文章不同步，本地书籍和阅读进度/时长照常同步（时长按日累加）。
        </p>
        <div className="sync-align-list">
          {preview.scopes.map((item) => (
            <div className="sync-align-card" key={item.name}>
              <div className="sync-align-card-head">
                <div className="sync-align-domain">
                  <strong>{item.label}</strong>
                  <span className="sync-align-key mono">{item.name}</span>
                </div>
                <button
                  className="ghost"
                  onClick={() => void handlePickRoot(item.name)}
                  disabled={rootBusy !== null || alignBusy || status.running}
                >
                  {rootBusy === item.name ? "选择中…" : "更改目录"}
                </button>
              </div>
              <div className="sync-align-counts">
                <span className="sync-count">
                  相同 <strong>{item.identical}</strong>
                </span>
                <span className={"sync-count" + (item.mac_only > 0 ? " is-pull" : "")}>
                  仅 Mac <strong>{item.mac_only}</strong>
                </span>
                <span className={"sync-count" + (item.local_only > 0 ? " is-backup" : "")}>
                  仅本机 <strong>{item.local_only}</strong>
                </span>
                <span className={"sync-count" + (item.differ > 0 ? " is-conflict" : "")}>
                  内容不同 <strong>{item.differ}</strong>
                </span>
                {item.progress_files > 0 ? (
                  <span className="sync-count is-merge">
                    阅读进度 <strong>{item.progress_files}</strong>
                  </span>
                ) : null}
              </div>
              <div className="sync-align-path">
                <span className="sync-path-label">Mac 端</span>
                <span className="sync-path-value mono">
                  {item.mac_root || "（Mac 端未返回路径）"}
                </span>
              </div>
              <div className="sync-align-path">
                <span className="sync-path-label">本机</span>
                <span className="sync-path-value mono">{item.local_root}</span>
              </div>
            </div>
          ))}
        </div>
        <p className="hint">
          合计：相同 {preview.totals.identical} · 仅 Mac {preview.totals.mac_only} · 仅本机{" "}
          {preview.totals.local_only} · 内容不同 {preview.totals.differ}
          {preview.totals.progress_files > 0
            ? " · 阅读进度 " + preview.totals.progress_files + " 条（按日累加合并）"
            : ""}
        </p>
        {preview.warnings.map((warning, index) => (
          <p className="hint" key={index}>
            {warning}
          </p>
        ))}
        <div className="actions">
          <button
            className="primary"
            onClick={() => setConfirmMode("mac")}
            disabled={previewBusy || alignBusy || status.running}
          >
            {status.needs_first_align ? "以 Mac 为准，覆盖本机" : "以 Mac 为准，重新对齐本机"}
          </button>
          {status.needs_first_align ? (
            <button
              className="ghost"
              onClick={() => setConfirmMode("merge")}
              disabled={previewBusy || alignBusy || status.running}
            >
              合并两端
            </button>
          ) : null}
        </div>
        {renderConfirmCard()}
      </>
    );
  }

  if (required) {
    return (
      <section className="pane sync-align-pane">
        <CardHead
          title={status.needs_first_align ? "首次对齐" : "本机目录已变更"}
          status={status.needs_first_align ? "同步前确认" : "需要重新对齐"}
        >
          <button
            className="ghost"
            onClick={() => void loadPreview()}
            disabled={previewBusy || alignBusy || status.running}
          >
            重新对比
          </button>
        </CardHead>
        {status.changed_roots.length > 0 ? (
          <div className="alert">
            检测到本机目录已变更：{status.changed_roots.join("、")}。直接同步会把本机缺失误判成删除同步到
            Mac，已暂停；请先以 Mac 为准重新对齐。
          </div>
        ) : null}
        <p className="hint">
          Mac 是主存储。同步按「逻辑域 + 域内相对路径」进行，本机目录可以改名或换盘，只要下面的映射选对即可。选「以
          Mac 为准」会先备份本机不同或独有的文件，再拉取 Mac 内容；阅读进度/时长单独按日累加。
        </p>
        {renderPreviewBody()}
        {alignError ? <div className="alert">{alignError}</div> : null}
        {alignBusy || status.running ? (
          <p className="hint" role="status" aria-live="polite">
            正在对齐，可在状态卡片查看实时进度和用时。
          </p>
        ) : null}
      </section>
    );
  }

  return (
    <details
      className="tech"
      onToggle={(event) => {
        if ((event.target as HTMLDetailsElement).open && !preview && !previewBusy) {
          void loadPreview();
        }
      }}
    >
      <summary>重新对齐本机（以 Mac 为准）</summary>
      <p className="hint">
        用于本机目录被更换或想重新以 Mac 为准。会把本机与 Mac 不同或独有的文件备份到应用数据目录，再用
        Mac 内容覆盖本机。
      </p>
      {renderPreviewBody()}
      {alignError ? <div className="alert">{alignError}</div> : null}
    </details>
  );
}
