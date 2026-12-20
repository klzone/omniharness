// 设置子页：workspace（从 SettingsPanel.tsx 按页拆出；通过共享状态视图 s 访问父组件状态，行为不变）。

import { useState } from "react";
import { shell } from "../api";
import type { SpaceCleanupPreview, SpaceCleanupReport } from "../types";
import { SOURCE_LABEL, CardHead } from "./settingsShared";
import type { SettingsPageState } from "./pagesProps";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function WorkspacePage({ s }: { s: SettingsPageState }) {
  const {
    info,
    infoError,
    input,
    setInput,
    busy,
    message,
    error,
    libraryInfo,
    libraryError,
    libraryInput,
    setLibraryInput,
    libraryBusy,
    libraryMessage,
    librarySaveError,
    workingInfo,
    workingError,
    workingInput,
    setWorkingInput,
    workingBusy,
    workingMessage,
    workingSaveError,
    vaultStatus,
    vaultScan,
    vaultBusy,
    vaultMessage,
    vaultError,
    vaultSkipped,
    vaultAria,
    categories,
    catDrafts,
    setCatDrafts,
    catBusy,
    catNote,
    catError,
    catInit,
    newCatLabel,
    setNewCatLabel,
    newCatFolder,
    setNewCatFolder,
    refreshCategories,
    saveCategory,
    addCategory,
    removeCategory,
    initCategoryFolders,
    cleanupPreview,
    cleanupReport,
    cleanupError,
    cleanupBusy,
    cleanupConfirmed,
    setCleanupConfirmed,
    previewCleanup,
    applyCleanup,
    refresh,
    refreshLibrary,
    refreshWorking,
    scanVault,
    pickVaultDirectory,
    clearVault,
    saveArtifactRoot,
    saveLibraryRoot,
    saveWorkingRoot,
    chooseArtifactRoot,
    chooseLibraryRoot,
    chooseWorkingRoot,
    openArtifacts,
  } = s;

  const [spacePreview, setSpacePreview] = useState<SpaceCleanupPreview | null>(null);
  const [spaceSelected, setSpaceSelected] = useState<Record<string, boolean>>({});
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [spaceReport, setSpaceReport] = useState<SpaceCleanupReport | null>(null);
  const [spaceError, setSpaceError] = useState<string | null>(null);
  const [spaceConfirmed, setSpaceConfirmed] = useState(false);

  async function scanSpace() {
    setSpaceBusy(true);
    setSpaceError(null);
    setSpaceReport(null);
    setSpaceConfirmed(false);
    try {
      const res = await shell.spaceCleanupScan();
      setSpacePreview(res);
      const nextSel: Record<string, boolean> = {};
      for (const c of res.categories) {
        if (c.files > 0) nextSel[c.id] = true;
      }
      setSpaceSelected(nextSel);
    } catch (e) {
      setSpaceError(e instanceof Error ? e.message : String(e));
    } finally {
      setSpaceBusy(false);
    }
  }

  async function applySpaceCleanup() {
    const picked = Object.entries(spaceSelected)
      .filter(([, checked]) => checked)
      .map(([id]) => id);
    if (picked.length === 0) return;
    setSpaceBusy(true);
    setSpaceError(null);
    try {
      const rep = await shell.spaceCleanupApply(picked);
      setSpaceReport(rep);
      setSpaceConfirmed(false);
      const refreshed = await shell.spaceCleanupScan();
      setSpacePreview(refreshed);
    } catch (e) {
      setSpaceError(e instanceof Error ? e.message : String(e));
    } finally {
      setSpaceBusy(false);
    }
  }

  const pickedSpaceCount = Object.values(spaceSelected).filter(Boolean).length;
  const [tplBusy, setTplBusy] = useState(false);
  const [tplMessage, setTplMessage] = useState<string | null>(null);
  const [tplError, setTplError] = useState<string | null>(null);

  async function openExportTemplatesDir() {
    setTplBusy(true);
    setTplError(null);
    try {
      const res = await shell.writingExportTemplatesOpen();
      setTplMessage(`已打开导出模板目录：${res.opened}`);
    } catch (e) {
      setTplError(e instanceof Error ? e.message : String(e));
    } finally {
      setTplBusy(false);
    }
  }

  return (
    <>
      <section className="pane">
        <CardHead
          title="存储目录"
          status={info?.artifact_root ?? (infoError ? "目录不可用" : "读取中…")}
        >
          <button className="ghost" onClick={() => void openArtifacts()}>
            打开目录
          </button>
          <button className="ghost" onClick={() => void refresh()}>
            刷新状态
          </button>
        </CardHead>
        <p className="hint">
          成果是 OmniDesk 自己生成的文稿，保存在仓库之外的本地目录里，可以直接用 Obsidian 打开。
          这里改的是<strong>之后新建成果</strong>的保存位置。
        </p>


        <details className="tech" open>
          <summary>成果目录</summary>
          <p className="hint">
            这里只影响<strong>之后新建的成果</strong>保存到哪。已有文件不会移动、覆盖或删除。
            模型或定时任务发起的写入一律先登记为待确认记录，只有你确认后才落盘。
          </p>
          {infoError ? <div className="alert">当前成果目录不可用：{infoError}</div> : null}
          {info ? (
            <div className="status-card">
              <div className="status-row">
                <span className="k">当前生效</span>
                <span className="v mono">{info.artifact_root ?? "不可用"}</span>
              </div>
              <div className="status-row">
                <span className="k">来源</span>
                <span className="v">
                  {info.source ? SOURCE_LABEL[info.source] ?? info.source : "未知"}
                </span>
              </div>
              {info.configured_root ? (
                <div className="status-row">
                  <span className="k">已保存的选择</span>
                  <span className="v mono">{info.configured_root}</span>
                </div>
              ) : null}
            </div>
          ) : null}
          {info?.source === "env_override" ? (
            <div className="alert">
              当前是开发/测试隔离实例：成果目录被环境变量覆盖为
              {info.env_override ?? "（未知）"}，此处保存的选择要等隔离变量取消后才会生效。
            </div>
          ) : null}
          <div className="field">
            <label className="field-label">改为新的绝对路径（例如 /home/you/Documents/OmniDesk）</label>
            <input
              className="text-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="/home/you/Documents/OmniDesk"
            />
            <p className="hint">
              会被拒绝：仓库内、原版 DSH / agent / Codex 的私有目录、应用自身数据目录、非绝对路径，
              以及指向这些位置的软链接。保存前会在目标目录做一次写入探针并立即清理。
            </p>
          </div>
          <div className="actions">
            <button
              className="primary"
              onClick={() => void saveArtifactRoot()}
              disabled={busy || input.trim().length === 0}
            >
              {busy ? "校验并保存中…" : "校验并保存"}
            </button>
            <button className="ghost" onClick={() => void chooseArtifactRoot()} disabled={busy}>
              选择目录…
            </button>
            <button className="ghost" onClick={() => void openArtifacts()}>
              打开当前目录
            </button>
            <button className="ghost" onClick={() => void refresh()}>
              刷新状态
            </button>
          </div>
          {message ? <p className="hint">{message}</p> : null}
          {error ? <div className="alert">{error}</div> : null}
          <div className="status-card">
            <div className="status-row">
              <span className="k">作为 Obsidian vault</span>
              <span className="v">
                在 Obsidian 里选「打开文件夹作为 vault」，指向上面「当前生效」的目录即可。
                新成果带标准 frontmatter（scenario / title / created / tags），Dataview 可直接查；
                已有成果保持原样，不会补写或迁移。
              </span>
            </div>
            <div className="status-row">
              <span className="k">边界</span>
              <span className="v">
                OmniDesk 只写自己生成的成果文件，不读取也不改动你在该 vault 里的其他笔记。
                你在 Obsidian 端的整理、改名、删除，OmniDesk 不感知、不干预。
                Obsidian 本体不由 OmniDesk 安装、检测或启动。
              </span>
            </div>
          </div>
          <p className="hint">
            「含下级目录」是按场景分别设置的开关，在各场景页的成果档案栏里切换，默认只看最外层。
          </p>
        </details>

        <details className="tech">
          <summary>库根（工作记录、复盘与 @ 引用）</summary>
          <p className="hint">
            库根是工作记录、复盘与 <code>@</code> 引用的共同根，默认
            <span className="mono"> {libraryInfo?.default_root ?? "~/OmniDesk/库"}</span>。
            这里改的是<strong>之后的 @ 引用</strong>指向哪里；技能文件仍写入数据根的
            <span className="mono"> 库/</span> 目录。知识库使用下方单独的
            <strong>「知识库（只读）」</strong>根，与本库根互不影响。
          </p>
          {libraryError ? <div className="alert">当前库根不可用：{libraryError}</div> : null}
          {libraryInfo && libraryInfo.resolved ? (
            <div
              className="status-card"
              role="group"
              aria-label={`库根状态：当前生效 ${libraryInfo.library_root ?? "不可用"}；来源 ${
                libraryInfo.source
                  ? SOURCE_LABEL[libraryInfo.source] ?? libraryInfo.source
                  : "未知"
              }；已保存的选择 ${libraryInfo.configured_root ?? "未设置（使用默认）"}`}
            >
              <div className="status-row">
                <span className="k">当前生效</span>
                <span className="v mono">{libraryInfo.library_root ?? "不可用"}</span>
              </div>
              <div className="status-row">
                <span className="k">来源</span>
                <span className="v">
                  {libraryInfo.source
                    ? SOURCE_LABEL[libraryInfo.source] ?? libraryInfo.source
                    : "未知"}
                </span>
              </div>
              <div className="status-row">
                <span className="k">已保存的选择</span>
                <span className="v mono">{libraryInfo.configured_root ?? "未设置（使用默认）"}</span>
              </div>
            </div>
          ) : null}
          {libraryInfo?.source === "env_override" ? (
            <div className="alert">
              库根被环境变量 OMNIDESK_KNOWLEDGE_ROOT 覆盖为
              {libraryInfo.env_override ?? "（未知）"}，此处保存的选择要等该变量取消后才会生效。
            </div>
          ) : null}
          <div className="field">
            <label className="field-label">改为新的绝对路径（例如 /home/you/OmniDesk/库）</label>
            <input
              className="text-input"
              value={libraryInput}
              onChange={(e) => setLibraryInput(e.target.value)}
              placeholder="/home/you/OmniDesk/库"
              aria-label="库根绝对路径"
            />
            <p className="hint">
              会被拒绝：仓库内、原版 DSH / agent / Codex 的私有目录、应用自身数据目录、非绝对路径，
              以及指向这些位置的软链接。保存前会在目标目录做一次写入探针并立即清理。
              旧路径下的文件不迁移、不覆盖、不删除。
            </p>
          </div>
          <div className="actions">
            <button
              className="primary"
              onClick={() => void saveLibraryRoot()}
              disabled={libraryBusy || libraryInput.trim().length === 0}
            >
              {libraryBusy ? "校验并保存中…" : "校验并保存"}
            </button>
            <button className="ghost" onClick={() => void chooseLibraryRoot()} disabled={libraryBusy}>
              选择目录…
            </button>
            <button className="ghost" onClick={() => void refreshLibrary()}>
              刷新状态
            </button>
          </div>
          {libraryMessage ? (
            <p className="hint" role="status" aria-live="polite">
              {libraryMessage}
            </p>
          ) : null}
          {librarySaveError ? <div className="alert">{librarySaveError}</div> : null}
          <p className="hint">
            环境变量 <span className="mono">OMNIDESK_KNOWLEDGE_ROOT</span> 优先级高于这里的设置，
            用于开发/测试隔离；取消该变量后，这里的保存选择才会生效。
          </p>
        </details>

        <details className="tech">
          <summary>工作记录临时层</summary>
          <p className="hint">
            工作记录、任务与回收目录都放在默认
            <span className="mono"> {workingInfo?.default_root ?? "~/OmniDesk/work"}</span>。
            这里改的是之后新建记录与任务的位置；既有文件不迁移、不覆盖、不删除。
          </p>
          {workingError ? (
            <div className="alert">当前工作记录目录不可用：{workingError}</div>
          ) : null}
          {workingInfo && workingInfo.resolved ? (
            <div
              className="status-card"
              role="group"
              aria-label={"工作记录根状态：当前生效 " + (workingInfo.working_root ?? "不可用")}
            >
              <div className="status-row">
                <span className="k">当前生效</span>
                <span className="v mono">{workingInfo.working_root ?? "不可用"}</span>
              </div>
              <div className="status-row">
                <span className="k">来源</span>
                <span className="v">
                  {workingInfo.source
                    ? SOURCE_LABEL[workingInfo.source] ?? workingInfo.source
                    : "未知"}
                </span>
              </div>
              <div className="status-row">
                <span className="k">已保存的选择</span>
                <span className="v mono">
                  {workingInfo.configured_root ?? "未设置（使用默认）"}
                </span>
              </div>
            </div>
          ) : null}
          {workingInfo?.source === "env_override" ? (
            <div className="alert">
              工作记录根被环境变量 OMNIDESK_WORK_ROOT 覆盖为
              {workingInfo.env_override ?? "（未知）"}，此处保存的选择要等该变量取消后才会生效。
            </div>
          ) : null}
          <div className="field">
            <label className="field-label">
              改为新的绝对路径（例如 /home/you/OmniDesk/work）
            </label>
            <input
              className="text-input"
              value={workingInput}
              onChange={(e) => setWorkingInput(e.target.value)}
              placeholder="/home/you/OmniDesk/work"
              aria-label="工作记录根绝对路径"
            />
            <p className="hint">
              会被拒绝：仓库内、原版 DSH / agent / Codex 的私有目录、应用自身数据目录、
              非绝对路径，以及指向这些位置的软链接。保存前会在目标目录做一次写入探针并立即清理。
            </p>
          </div>
          <div className="actions">
            <button
              className="primary"
              onClick={() => void saveWorkingRoot()}
              disabled={workingBusy || workingInput.trim().length === 0}
            >
              {workingBusy ? "校验并保存中…" : "校验并保存"}
            </button>
            <button className="ghost" onClick={() => void chooseWorkingRoot()} disabled={workingBusy}>
              选择目录…
            </button>
            <button className="ghost" onClick={() => void refreshWorking()}>
              刷新状态
            </button>
          </div>
          {workingMessage ? (
            <p className="hint" role="status" aria-live="polite">
              {workingMessage}
            </p>
          ) : null}
          {workingSaveError ? <div className="alert">{workingSaveError}</div> : null}
        </details>

        <details className="tech">
          <summary>知识库（只读）</summary>
          <p className="hint">
            这里选一个<strong>已有的</strong> Obsidian 或 Markdown 目录作为知识库。OmniDesk
            只列出文件和读取笔记正文，不写入、不移动、不删除，也不改动
            <span className="mono"> .obsidian/</span> 配置。知识库根独立于上面的库根，
            两边互不迁移、互不覆盖。
          </p>
          <div
            className="status-card"
            role="group"
            aria-label={vaultAria}
          >
            <div className="status-row">
              <span className="k">当前知识库</span>
              <span className="v mono">
                {vaultStatus?.configured ? vaultStatus.root ?? "不可用" : "未设置"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">目录状态</span>
              <span className="v">
                {vaultStatus === null
                  ? "读取中…"
                  : !vaultStatus.configured
                    ? "尚未选择目录"
                    : vaultStatus.error
                      ? `不可用：${vaultStatus.error}`
                      : vaultStatus.is_dir
                        ? "可读取"
                        : "不是目录"}
              </span>
            </div>
            {vaultScan ? (
              <>
                <div className="status-row">
                  <span className="k">扫描结果</span>
                  <span className="v">
                    {vaultScan.stats.files} 个文件（笔记 {vaultScan.stats.notes}、附件{" "}
                    {vaultScan.stats.attachments}），共{" "}
                    {(vaultScan.stats.total_bytes / 1024).toFixed(1)} KiB
                  </span>
                </div>
                <div className="status-row">
                  <span className="k">跳过 / 错误</span>
                  <span className="v">
                    跳过 {vaultSkipped}{" "}
                    项，错误 {vaultScan.stats.errors} 项
                    {vaultScan.stats.truncated ? "（达到扫描上限，结果不完整）" : ""}
                  </span>
                </div>
              </>
            ) : null}
          </div>
          <div className="actions">
            <button
              className="primary"
              onClick={() => void pickVaultDirectory()}
              disabled={vaultBusy}
            >
              {vaultBusy ? "处理中…" : "选择知识库目录"}
            </button>
            <button
              className="ghost"
              onClick={() => void scanVault()}
              disabled={vaultBusy || !vaultStatus?.configured || !!vaultStatus?.error}
            >
              扫描刷新
            </button>
            <button
              className="ghost"
              onClick={() => void clearVault()}
              disabled={vaultBusy || !vaultStatus?.configured}
            >
              取消选择
            </button>
          </div>
          {vaultMessage ? (
            <p className="hint" role="status" aria-live="polite">
              {vaultMessage}
            </p>
          ) : null}
          {vaultError ? <div className="alert">{vaultError}</div> : null}
          <p className="hint">
            只支持 <span className="mono">.md</span> / <span className="mono">.markdown</span> /{" "}
            <span className="mono">.txt</span> 正文；其他文件只列名称和大小。隐藏目录、
            <span className="mono"> .obsidian/</span>、<span className="mono">node_modules</span>{" "}
            等整棵跳过，符号链接不跟随。取消选择只清除设置，知识库内文件保持原样。
          </p>
        </details>

        <details className="tech">
          <summary>写作导出与排版模板</summary>
          <p className="hint">
            写作定稿后导出 PDF 或公众号 HTML 时，可在导出面板切换内置模板（杂志卡片、极简阅读、正式公文）与字号。
            放入本目录的任意 <span className="mono">.html</span> 模板（包含{" "}
            <span className="mono">{"{{title}}"}</span> 与{" "}
            <span className="mono">{"{{content}}"}</span> 占位符，不含脚本）会自动出现在模板列表中。
          </p>
          <div className="actions">
            <button
              className="ghost"
              onClick={() => void openExportTemplatesDir()}
              disabled={tplBusy}
            >
              {tplBusy ? "打开中…" : "打开导出模板目录"}
            </button>
          </div>
          {tplMessage ? (
            <p className="hint" role="status" aria-live="polite">
              {tplMessage}
            </p>
          ) : null}
          {tplError ? <div className="alert">{tplError}</div> : null}
        </details>

        <details className="tech">
          <summary>数据与日志路径（只读）</summary>
          <p className="hint">
            应用自身数据、成果文件与使用日志分开存放；待确认写入记录 24 小时后自动失效。
          </p>
          {info ? (
            <div className="status-card">
              <div className="status-row">
                <span className="k">应用数据根</span>
                <span className="v mono">{info.app_data_root}</span>
              </div>
              <div className="status-row">
                <span className="k">设置文件</span>
                <span className="v mono">{info.settings_path}</span>
              </div>
              <div className="status-row">
                <span className="k">使用日志</span>
                <span className="v mono">{info.usage_log}</span>
              </div>
              <div className="status-row">
                <span className="k">调度配置</span>
                <span className="v mono">
                  {info.app_data_root.replace(/\/$/, "")}/config/scheduler.v1.json
                </span>
              </div>
              <div className="status-row">
                <span className="k">待确认写入</span>
                <span className="v mono">
                  {info.app_data_root.replace(/\/$/, "")}/engine-state/pending-writes/
                </span>
              </div>
            </div>
          ) : null}
        </details>

        <details className="tech">
          <summary>临时层清理</summary>
          <p className="hint">
            只圈定两类：已归档报告覆盖期内的记录，以及完成/取消超过
            {cleanupPreview ? " " + cleanupPreview.retention_days : " 90"} 天的任务。
            草稿、被未完成任务引用的记录、待审核候选永不入选；清理只移到本地回收站，不直接删除。
          </p>
          <div className="actions">
            <button
              className="ghost"
              onClick={() => void previewCleanup()}
              disabled={cleanupBusy}
            >
              {cleanupBusy ? "读取中…" : "预览可清理内容"}
            </button>
          </div>
          {cleanupPreview ? (
            <>
              <div className="status-card">
                <div className="status-row">
                  <span className="k">保留期</span>
                  <span className="v">{cleanupPreview.retention_days} 天</span>
                </div>
                <div className="status-row">
                  <span className="k">记录</span>
                  <span className="v">{cleanupPreview.records.length} 条</span>
                </div>
                <div className="status-row">
                  <span className="k">任务</span>
                  <span className="v">{cleanupPreview.tasks.length} 个</span>
                </div>
                <div className="status-row">
                  <span className="k">已归档周期</span>
                  <span className="v mono">
                    {cleanupPreview.archived_periods.join("、") || "无"}
                  </span>
                </div>
              </div>
              {[...cleanupPreview.records, ...cleanupPreview.tasks]
                .slice(0, 6)
                .map((item) => (
                  <p className="hint" key={item.kind + ":" + item.id}>
                    {item.kind === "record" ? "记录" : "任务"} · {item.title} · {item.date}
                    · {item.reason}
                  </p>
                ))}
              {cleanupPreview.warnings.length > 0 ? (
                <p className="hint">{cleanupPreview.warnings.join("；")}</p>
              ) : null}
              <label className="check">
                <input
                  type="checkbox"
                  checked={cleanupConfirmed}
                  onChange={(e) => setCleanupConfirmed(e.target.checked)}
                />
                <span>我已确认：这些内容只会移到回收目录，不会直接删除。</span>
              </label>
              <div className="actions">
                <button
                  className="primary"
                  onClick={() => void applyCleanup()}
                  disabled={
                    cleanupBusy ||
                    !cleanupConfirmed ||
                    cleanupPreview.records.length + cleanupPreview.tasks.length === 0
                  }
                >
                  {cleanupBusy ? "执行中…" : "执行清理"}
                </button>
              </div>
            </>
          ) : null}
          {cleanupReport ? (
            <p className="hint" role="status" aria-live="polite">
              已移动 {cleanupReport.moved.length} 项
              {cleanupReport.failures.length > 0
                ? "；失败 " + cleanupReport.failures.length + " 项：" + cleanupReport.failures.join("；")
                : "。"}
            </p>
          ) : null}
          {cleanupError ? <div className="alert">{cleanupError}</div> : null}
        </details>

        <details className="tech">
          <summary>空间与碎片清理</summary>
          <p className="hint">
            扫描各域回收站（超过 30 天）、同步对齐备份与冲突副本、旧导出/暂存、以及写作与知识库旧快照（保留最新 5 版），按勾选释放硬盘空间。
          </p>
          <div className="actions">
            <button
              className="ghost"
              onClick={() => void scanSpace()}
              disabled={spaceBusy}
            >
              {spaceBusy ? "扫描中…" : "扫描可清理空间"}
            </button>
          </div>
          {spacePreview ? (
            <>
              <div className="status-card">
                <div className="status-row">
                  <span className="k">可清理总计</span>
                  <span className="v mono">
                    {spacePreview.total_files} 项 · {formatBytes(spacePreview.total_bytes)}
                  </span>
                </div>
              </div>
              {spacePreview.categories.map((cat) => (
                <label className="check" key={cat.id} style={{ alignItems: "flex-start" }}>
                  <input
                    type="checkbox"
                    checked={Boolean(spaceSelected[cat.id])}
                    disabled={cat.files === 0 || spaceBusy}
                    onChange={(e) =>
                      setSpaceSelected((prev) => ({ ...prev, [cat.id]: e.target.checked }))
                    }
                  />
                  <span>
                    <strong>{cat.label}</strong>{" "}
                    <span className="mono">
                      ({cat.files} 项 · {formatBytes(cat.bytes)})
                    </span>
                    <br />
                    <span className="hint" style={{ margin: 0 }}>
                      {cat.description}
                    </span>
                    {cat.sample_paths.length > 0 ? (
                      <>
                        <br />
                        <span className="mono" style={{ fontSize: 10, opacity: 0.7 }}>
                          示例：{cat.sample_paths.slice(0, 2).join("；")}
                        </span>
                      </>
                    ) : null}
                  </span>
                </label>
              ))}
              {spacePreview.total_files > 0 ? (
                <>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={spaceConfirmed}
                      onChange={(e) => setSpaceConfirmed(e.target.checked)}
                    />
                    <span>我已确认：所选历史碎片将物理删除，当前正文与正式数据不受影响。</span>
                  </label>
                  <div className="actions">
                    <button
                      className="primary"
                      onClick={() => void applySpaceCleanup()}
                      disabled={spaceBusy || !spaceConfirmed || pickedSpaceCount === 0}
                    >
                      {spaceBusy ? "清理中…" : "清理已勾选项"}
                    </button>
                  </div>
                </>
              ) : null}
            </>
          ) : null}
          {spaceReport ? (
            <p className="hint" role="status" aria-live="polite">
              已释放 {formatBytes(spaceReport.freed_bytes)}（清理 {spaceReport.deleted_files} 个文件）
              {spaceReport.failures.length > 0
                ? "；失败 " + spaceReport.failures.length + " 项：" + spaceReport.failures.join("；")
                : "。"}
            </p>
          ) : null}
          {spaceError ? <div className="alert">{spaceError}</div> : null}
        </details>

      </section>

      <section className="pane">
        <CardHead
          title="对话分类与归档目录"
          status={categories ? `${categories.length} 类（本机持久化）` : "读取中…"}
        >
          <button className="ghost" onClick={() => void refreshCategories()} disabled={catBusy}>
            重新读取
          </button>
          <button className="primary" onClick={() => void initCategoryFolders()} disabled={catBusy}>
            初始化目录骨架
          </button>
        </CardHead>
        <p className="hint">
          首页输入框左侧的分类标签及其归档目录映射。修改只影响归类与归档位置，不改模型路由，也不移动已有文件。
        </p>

        {catError ? <div className="alert">分类设置：{catError}</div> : null}
        {catNote ? <p className="hint">{catNote}</p> : null}
        {catInit ? (
          <div className="status-card">
            {catInit.items.map((it) => (
              <div className="status-row" key={it.key}>
                <span className="k mono">{it.key}</span>
                <span className="v">
                  {it.path} · {it.created ? "本次新建" : "已存在，未改动"}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        <div data-testid="thread-categories">
          {categories === null ? (
            <p className="hint">还没读到分类设置。</p>
          ) : (
            categories.map((c) => {
              const draft = catDrafts[c.key] ?? { label: c.label, folder: "", vault: "" };
              return (
                <div key={c.key} className="status-card" style={{ marginBottom: 10 }}>
                  <div className="status-row">
                    <span className="k mono">
                      {c.key}
                      {c.builtin ? "" : " · 自定义"}
                    </span>
                    <span className="v">
                      {c.resolved_dir
                        ? "归档到 " + c.resolved_dir
                        : c.resolve_error
                          ? "目录不可用：" + c.resolve_error
                          : "没设归档目录（不影响归类）"}
                    </span>
                  </div>
                  <div className="field">
                    <label className="field-label">显示名（只改名字，不改内部键与已有文件）</label>
                    <input
                      className="text-input"
                      value={draft.label}
                      maxLength={24}
                      onChange={(e) =>
                        setCatDrafts((prev) => ({
                          ...prev,
                          [c.key]: { ...draft, label: e.target.value },
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">
                      成果根下的子文件夹（留空表示不映射；相对路径，不能写 .. 或绝对路径）
                    </label>
                    <input
                      className="text-input"
                      value={draft.folder}
                      placeholder="例如 工作思考"
                      onChange={(e) =>
                        setCatDrafts((prev) => ({
                          ...prev,
                          [c.key]: { ...draft, folder: e.target.value },
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">
                      Obsidian vault 绝对路径（可选；与上方二选一，填了以 vault 为准）
                    </label>
                    <input
                      className="text-input"
                      value={draft.vault}
                      placeholder="/home/你/某个/vault"
                      onChange={(e) =>
                        setCatDrafts((prev) => ({
                          ...prev,
                          [c.key]: { ...draft, vault: e.target.value },
                        }))
                      }
                    />
                  </div>
                  <div className="actions">
                    <button
                      className="primary"
                      onClick={() => void saveCategory(c.key)}
                      disabled={catBusy}
                    >
                      保存这一行
                    </button>
                    {c.builtin ? null : (
                      <button
                        className="ghost"
                        onClick={() => void removeCategory(c.key, c.label)}
                        disabled={catBusy}
                      >
                        删除这个自定义分类
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <details className="tech">
          <summary>新增自定义对话分类</summary>
          <div className="field">
            <label className="field-label">新分类名（1–24 字）</label>
            <input
              className="text-input"
              value={newCatLabel}
              maxLength={24}
              onChange={(e) => setNewCatLabel(e.target.value)}
              placeholder="例如 学习笔记"
            />
          </div>
          <div className="field">
            <label className="field-label">归档子文件夹（可选，留空以后在分类行里补）</label>
            <input
              className="text-input"
              value={newCatFolder}
              onChange={(e) => setNewCatFolder(e.target.value)}
              placeholder="例如 学习笔记"
            />
          </div>
          <div className="actions">
            <button className="primary" onClick={() => void addCategory()} disabled={catBusy}>
              新增分类
            </button>
          </div>
        </details>
      </section>
    </>
  );
}
