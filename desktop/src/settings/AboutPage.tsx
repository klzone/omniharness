// 设置子页：软件信息（版本号、平台、GitHub 地址与更新检查）。

import { useEffect, useState } from "react";

import { openExternalUrl, shell } from "../api";
import type { AppSoftwareInfo, AppUpdateInfo } from "../types";
import { CardHead } from "./settingsShared";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(value: number | string | null | undefined): string {
  if (!value) return "未知";
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function AboutPage({ active }: { active: boolean }) {
  const [info, setInfo] = useState<AppSoftwareInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [update, setUpdate] = useState<AppUpdateInfo | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [checkedOnce, setCheckedOnce] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    void shell
      .appSoftwareInfo()
      .then((next) => setInfo(next))
      .catch((e) => setInfoError(errorText(e)));
  }, []);

  async function checkUpdate() {
    setUpdateBusy(true);
    setUpdateError(null);
    try {
      setUpdate(await shell.appCheckUpdate());
    } catch (e) {
      setUpdateError(errorText(e));
    } finally {
      setUpdateBusy(false);
      setCheckedOnce(true);
    }
  }

  useEffect(() => {
    if (active && !checkedOnce) {
      setCheckedOnce(true);
      void checkUpdate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, checkedOnce]);

  async function openUrl(url: string) {
    try {
      await openExternalUrl(url);
    } catch (e) {
      setInfoError(errorText(e));
    }
  }

  async function copyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      window.setTimeout(() => setCopied((current) => (current === url ? null : current)), 1800);
    } catch (e) {
      setInfoError("复制失败：" + errorText(e));
    }
  }

  return (
    <section className="pane">
      <CardHead
        title="软件信息"
        status={info ? "v" + info.version : infoError ? "读取失败" : "读取中…"}
      >
        <button className="ghost" onClick={() => void checkUpdate()} disabled={updateBusy}>
          {updateBusy ? "检查中…" : "检查更新"}
        </button>
      </CardHead>
      <p className="hint">当前版本、更新状态与项目地址。更新检查只读取 GitHub 公开版本信息，不上传任何本机数据。</p>
      {infoError ? <div className="alert">{infoError}</div> : null}
      {info ? (
        <div className="status-card">
          <div className="status-row">
            <span className="k">当前版本</span>
            <span className="v mono">{info.version}</span>
          </div>
          <div className="status-row">
            <span className="k">平台</span>
            <span className="v">
              {info.platform} · {info.arch}
            </span>
          </div>
          <div className="status-row">
            <span className="k">GitHub</span>
            <span className="v mono">{info.repo_url}</span>
          </div>
          <div className="status-row">
            <span className="k">Releases</span>
            <span className="v mono">{info.releases_url}</span>
          </div>
          <div className="actions">
            <button className="ghost" onClick={() => void openUrl(info.repo_url)}>
              打开 GitHub
            </button>
            <button className="ghost" onClick={() => void copyUrl(info.repo_url)}>
              {copied === info.repo_url ? "已复制" : "复制地址"}
            </button>
            <button className="ghost" onClick={() => void openUrl(info.releases_url)}>
              打开 Releases
            </button>
            <button className="ghost" onClick={() => void openUrl(info.issues_url)}>
              问题反馈
            </button>
          </div>
        </div>
      ) : null}

      <div className="status-card">
        <div className="status-row">
          <span className="k">更新状态</span>
          <span className="v">
            {updateBusy
              ? "正在检查 GitHub 最新版本…"
              : updateError
                ? "检查失败"
                : update
                  ? update.has_update
                    ? "发现新版本 v" + update.latest_version
                    : update.message
                  : "尚未检查"}
          </span>
        </div>
        {update ? (
          <>
            <div className="status-row">
              <span className="k">最近检查</span>
              <span className="v">{formatTime(update.checked_at)}</span>
            </div>
            {update.published_at ? (
              <div className="status-row">
                <span className="k">发布时间</span>
                <span className="v">{formatTime(update.published_at)}</span>
              </div>
            ) : null}
          </>
        ) : null}
        {updateError ? <div className="alert">{updateError}</div> : null}
        {update?.has_update ? (
          <>
            {update.notes ? (
              <pre className="result-text sunken-well">{update.notes}</pre>
            ) : null}
            <div className="actions">
              <button className="primary" onClick={() => void openUrl(update.release_url)}>
                查看更新并下载
              </button>
              <button className="ghost" onClick={() => void copyUrl(update.release_url)}>
                {copied === update.release_url ? "已复制" : "复制下载页地址"}
              </button>
            </div>
          </>
        ) : null}
        {update && !update.has_update ? (
          <p className="hint">当前版本已是最新。需要手动更新时，可到 Releases 页面下载对应平台的安装包。</p>
        ) : null}
      </div>
    </section>
  );
}
