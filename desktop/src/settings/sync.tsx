// 设置子页：双端同步（Mac 主存储 + Windows 本地备份/日常使用）。

import { useEffect, useState } from "react";

import { shell } from "../api";
import type { SyncRunResult, SyncStatusView } from "../types";
import { CardHead } from "./settingsShared";
import { FirstAlignPanel } from "./FirstAlignPanel";
import { SyncProgressCard } from "./SyncProgressCard";

const INTERVAL_CHOICES = [15, 30, 60, 120, 240];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatEpoch(value: number | null | undefined): string {
  if (!value) return "尚未同步";
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return date.toLocaleString("zh-CN", { hour12: false });
}

function offlineDetail(output: string): string {
  const line = output
    .split(/\r?\n/)
    .reverse()
    .find((item) => item.includes("[offline_skipped]"));
  if (!line) return "";
  let detail = line.replace(/^.*?\[offline_skipped\]\s*/, "");
  detail = detail.replace(/；本轮未修改[^。]*。?\s*$/, "").trim();
  detail = detail.replace(/^网络不可用或服务端离线：/, "").trim();
  if (detail.length > 180) detail = detail.slice(0, 180) + "…";
  return detail;
}

export function SyncPage() {
  const [status, setStatus] = useState<SyncStatusView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<SyncRunResult | null>(null);
  const [showOutput, setShowOutput] = useState(false);
  const [alignActive, setAlignActive] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  function applyStatus(next: SyncStatusView) {
    setStatus(next);
    setEnabled(next.enabled);
    setServerUrl(next.server_url);
    setClientId(next.cf_client_id);
    setClientSecret("");
    setIntervalMinutes(next.interval_minutes || 30);
  }

  async function refresh(showMessage = false) {
    setBusy(true);
    setError(null);
    try {
      const next = await shell.syncStatus();
      applyStatus(next);
      if (showMessage) setMessage("已刷新同步状态");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  // 同步运行中（包括后台自动同步、首次对齐）时轮询状态与进度，并每秒刷新计时。
  const running = Boolean(status?.running);
  useEffect(() => {
    if (!running && !busy && !alignActive) return;
    const poll = window.setInterval(async () => {
      try {
        const next = await shell.syncStatus();
        setStatus(next);
      } catch {
        /* 瞬时失败保持上一帧 */
      }
    }, 1000);
    return () => window.clearInterval(poll);
  }, [running, busy, alignActive]);

  useEffect(() => {
    if (!running) return;
    setNowMs(Date.now());
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [running]);

  async function saveConfig(showMessage = true): Promise<SyncStatusView | null> {
    try {
      const next = await shell.syncConfigSave({
        enabled,
        server_url: serverUrl,
        cf_client_id: clientId,
        cf_client_secret: clientSecret,
        interval_minutes: intervalMinutes,
      });
      applyStatus(next);
      setMessage(showMessage ? "同步设置已保存" : null);
      return next;
    } catch (e) {
      setError(errorText(e));
      return null;
    }
  }

  async function handleSave() {
    setBusy(true);
    setError(null);
    setMessage(null);
    await saveConfig(true);
    setBusy(false);
  }

  async function handleRun(dryRun: boolean) {
    setBusy(true);
    setError(null);
    setMessage(null);
    setRunResult(null);
    try {
      const saved = await saveConfig(false);
      if (!saved) return;
      const result = await shell.syncRunNow(dryRun);
      setRunResult(result);
      setStatus(result.status);
      setShowOutput(!result.ok);
      if (result.ok) {
        setMessage(dryRun ? "变更预览完成，没有写入任何文件" : "本轮同步完成");
      } else if (result.exit_code === 2) {
        const detail = offlineDetail(result.output);
        setMessage(
          detail
            ? "Mac 暂时不可达（" + detail + "），本轮已跳过；本地文件与同步状态未改动"
            : "Mac 暂时不可达，本轮已跳过；本地文件与同步状态未改动",
        );
      } else if (result.exit_code === 3) {
        setError("认证失败：请检查 Service Token 的 Client ID/Secret 与 Cloudflare Access 策略");
      } else {
        setError("同步未完成，请查看下方输出");
      }
    } catch (e) {
      setError(errorText(e));
      try {
        const next = await shell.syncStatus();
        setStatus(next);
      } catch {
        /* 保持原状态 */
      }
    } finally {
      setBusy(false);
    }
  }

  const configured = Boolean(status?.configured);
  const lastResult = status?.last_result ?? null;
  const conflicts = status?.conflicts ?? [];
  const alignGate = Boolean(
    status?.configured &&
      (status.needs_first_align || (status.changed_roots?.length ?? 0) > 0),
  );
  const runDisabled = busy || alignActive || running || alignGate;

  return (
    <section className="pane">
      <CardHead
        title="双端同步"
        status={
          status
            ? !status.configured
              ? "未配置"
              : status.enabled
                ? "已开启 · 每 " + status.interval_minutes + " 分钟"
                : "已保存 · 自动同步关闭"
            : "读取中…"
        }
      >
        <button className="ghost" onClick={() => void refresh(true)} disabled={busy}>
          刷新状态
        </button>
      </CardHead>
      <p className="hint">
        家里的 Mac 作为主存储。Windows 本机继续使用本地 OmniDesk，应用在后台把
        <span className="mono"> work </span>（写作、随记、任务、素材、复盘）与
        <span className="mono"> 库 </span>（知识库、原文、治理记录）、
        <span className="mono"> workspace/artifacts </span>（只同步最终交付文件，跳过脚本与过程文件）以及
        <span className="mono"> reading </span>（本地书籍与阅读进度/时长；RSS 文章不同步，时长按日累加合并）
        和 Mac 做三方增量同步；
        断网时不改本地文件。两边同时修改同一文件时，Mac 版本成为主文件，本机版本另存为
        <span className="mono"> .win-conflict-* </span>，两份内容都会保留。
      </p>
      {status?.config_error ? <div className="alert">{status.config_error}</div> : null}

      <SyncProgressCard status={status} nowMs={nowMs} />

      {configured && status ? (
        <FirstAlignPanel
          status={status}
          onStatusChange={(next) => setStatus(next)}
          onApplied={(result) => {
            setRunResult(result);
            setStatus(result.status);
            setShowOutput(!result.ok);
          }}
          onBusyChange={setAlignActive}
          onMessage={(text) => setMessage(text)}
          ensureSaved={() => saveConfig(false)}
        />
      ) : null}

      <div className="field">
        <label className="field-label">Mac 端 Gateway 地址</label>
        <input
          className="text-input"
          value={serverUrl}
          onChange={(e) => setServerUrl(e.target.value)}
          placeholder="https://desk.example.com"
          aria-label="Mac 端 Gateway 地址"
          autoComplete="off"
        />
      </div>
      <div className="field">
        <label className="field-label">Cloudflare Access Service Token · Client ID</label>
        <input
          className="text-input"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="xxxxx.access"
          aria-label="Service Token Client ID"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <div className="field">
        <label className="field-label">Service Token · Client Secret</label>
        <input
          className="text-input"
          type="password"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
          placeholder={status?.has_secret ? "已保存在本机，留空表示不修改" : "粘贴 Client Secret"}
          aria-label="Service Token Client Secret"
          autoComplete="new-password"
        />
        <p className="hint">
          Service Token 只保存在本机应用配置目录，不写入仓库、日志或界面回显。
          {status?.has_bearer ? " 当前还保留着本地通道 Token。" : ""}
          如果之前在 Mac 上生成过配置，可在 Mac 的
          <span className="mono"> ~/.omnidesk/win-sync-config.json </span>
          中查看 server_url、cf_client_id 与 cf_client_secret 后填入。
        </p>
      </div>

      <label className="check">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        <span>
          <strong>应用打开时自动后台同步</strong>
          <br />
          每 {intervalMinutes} 分钟执行一次；应用未打开时不会在后台运行。
        </span>
      </label>
      <div className="field">
        <label className="field-label">同步间隔</label>
        <select
          className="text-input"
          value={intervalMinutes}
          onChange={(e) => setIntervalMinutes(Number(e.target.value))}
          aria-label="同步间隔"
        >
          {INTERVAL_CHOICES.map((minutes) => (
            <option key={minutes} value={minutes}>
              每 {minutes} 分钟
            </option>
          ))}
        </select>
      </div>

      <div className="actions">
        <button className="primary" onClick={() => void handleSave()} disabled={busy}>
          {busy ? "处理中…" : "保存设置"}
        </button>
        <button
          className="ghost"
          onClick={() => void handleRun(true)}
          disabled={runDisabled}
          title={alignGate ? "请先完成首次对齐" : undefined}
        >
          仅检查变更
        </button>
        <button
          className="ghost"
          onClick={() => void handleRun(false)}
          disabled={runDisabled}
          title={alignGate ? "请先完成首次对齐" : undefined}
        >
          立即同步
        </button>
      </div>
      {alignGate ? (
        <p className="hint">请先完成上方首次对齐或重新对齐，再使用常规同步。</p>
      ) : null}
      {message ? (
        <p className="hint" role="status" aria-live="polite">
          {message}
        </p>
      ) : null}
      {error ? <div className="alert">{error}</div> : null}

      {status ? (
        <div className="status-card">
          <div className="status-row">
            <span className="k">上次成功同步</span>
            <span className="v">{formatEpoch(status.last_sync)}</span>
          </div>
          {lastResult ? (
            <div className="status-row">
              <span className="k">最近一次运行</span>
              <span className="v">
                {formatEpoch(lastResult.at)} · {lastResult.message}
              </span>
            </div>
          ) : null}
          <div className="status-row">
            <span className="k">配置文件</span>
            <span className="v mono">{status.config_path}</span>
          </div>
          <div className="status-row">
            <span className="k">状态文件</span>
            <span className="v mono">{status.state_file}</span>
          </div>
          {status.scopes.map((scope) => (
            <div className="status-row" key={scope.name}>
              <span className="k">{scope.label}</span>
              <span className="v mono">
                {scope.path}
                {scope.exists ? "" : "（尚未创建）"}
                {scope.files > 0 ? " · " + scope.files + " 个文件" : ""}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {status?.scopes.find((scope) => scope.name === "library") ? (
        <p className="hint">
          如果 Windows 的知识库页面提示还没有选择目录，请到「存储与目录 → 知识库（只读）」选择上面的库根路径。
        </p>
      ) : null}

      {conflicts.length > 0 ? (
        <details className="tech" open={conflicts.length <= 3}>
          <summary>同步冲突（{conflicts.length}）</summary>
          <p className="hint">
            以下文件两边都改过：Mac 版本覆盖了主文件，本机旧版本保留在
            <span className="mono"> .win-conflict-* </span>，比较后手动保留需要的版本。
          </p>
          {conflicts.slice(-10).reverse().map((item, index) => (
            <p className="hint" key={item.scope + ":" + item.rel_path + ":" + index}>
              {formatEpoch(item.at)} · {item.scope} · <span className="mono">{item.rel_path}</span>
            </p>
          ))}
        </details>
      ) : null}

      {runResult ? (
        <details className="tech" open={showOutput}>
          <summary>{runResult.ok ? "本轮同步输出" : "同步输出（退出码 " + runResult.exit_code + "）"}</summary>
          <pre className="result-text sunken-well">{runResult.output || "（无输出）"}</pre>
        </details>
      ) : null}

      {!configured && status ? (
        <p className="hint">
          首次使用：先填好地址与 Service Token，点「保存设置」，再按首次对齐流程选择目录与处理方式。
        </p>
      ) : null}
    </section>
  );
}
