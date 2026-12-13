// 设置子页：workspace（从 SettingsPanel.tsx 按页拆出；通过共享状态视图 s 访问父组件状态，行为不变）。

import { useState } from "react";
import { shell } from "../api";
import { SOURCE_LABEL, CardHead } from "./settingsShared";
import type { SettingsPageState } from "./pagesProps";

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
          <summary>库根（工作记录、周报与 @ 引用）</summary>
          <p className="hint">
            库根是工作记录、周报与 <code>@</code> 引用的共同根，默认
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

      </section>
    </>
  );
}
