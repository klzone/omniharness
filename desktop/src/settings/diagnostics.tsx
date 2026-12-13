// 设置子页：diagnostics（从 SettingsPanel.tsx 按页拆出；通过共享状态视图 s 访问父组件状态，行为不变）。

import { PROMPT_BUCKET_LABEL, PROMPT_BUCKET_SOURCE, INJECTED_LABEL, formatChars, MetaRow, CardHead } from "./settingsShared";
import type { SettingsPageState } from "./pagesProps";

import { EngineTechSlice } from "../shell/EngineTechSlice";

export function DiagnosticsPage({ s }: { s: SettingsPageState }) {
  const {
    info,
    eventsView,
    integrityView,
    diagBusy,
    diagError,
    migrationPreview,
    migrationReport,
    migrationError,
    migrationBusy,
    migrationConfirmed,
    setMigrationConfirmed,
    cleanupPreview,
    cleanupReport,
    cleanupError,
    cleanupBusy,
    cleanupConfirmed,
    setCleanupConfirmed,
    permissionBusy,
    permissionNote,
    caps,
    diagMeta,
    diagMetaBusy,
    diagMetaError,
    channelView,
    channelError,
    refreshDiagMeta,
    loadHandoffDiagnostics,
    loadChannel,
    stopEngine,
    reclaimOwner,
    previewMigration,
    applyMigration,
    previewCleanup,
    applyCleanup,
    diagProviderId,
    diagModelId,
    diagProvider,
    diagContextWindow,
    diagRouteSource,
    diagProfileSource,
    diagEndpointSource,
    diagWindowSource,
    diagEffortText,
    diagSentBuckets,
    diagInjected,
    skillPreinjected,
    skillOnDemand,
    diagExtraNotes,
  } = s;
  return (
    <>
      <section className="pane">
        <CardHead title="引擎诊断">
          <button className="ghost" onClick={() => void stopEngine()} disabled={permissionBusy}>
            停止引擎释放内存
          </button>
        </CardHead>
        <p className="hint">
          这里只读取引擎状态，不能发起任务，也不会把任何文本送给模型。诊断信息用于排查
          "任务没跑起来"这类问题；日常使用不需要打开。停止引擎只在你点击上方按钮时发生，
          不会自动执行。
        </p>
        <p className="hint">
          如果启动时提示「另一个 OmniDesk 实例正在使用同一数据根」，说明上一个实例的
          引擎登记还在。确认那个窗口确实已经关闭、不再使用后，可以点下面按钮接管：
          宿主会先按登记核验进程身份，核验通过才回收，避免误杀真正在用的实例。
        </p>
        <div className="actions">
          <button className="ghost" onClick={() => void reclaimOwner()} disabled={permissionBusy}>
            接管数据根（回收上一个实例的引擎）
          </button>
        </div>
        {permissionNote ? <p className="hint">{permissionNote}</p> : null}
        {/* OD-ARCH-075：当前运行通道是启动参数决定的只读事实，界面不提供切换。 */}
        <details className="tech" open>
          <summary>当前通道与能力差异</summary>
          {channelView ? (
            <>
              <p>
                当前通道：
                <strong className="mono">{channelView.channel}</strong>
                {"（由启动参数 OMNIDESK_ENGINE_CHANNEL 决定，界面不能切换）"}
              </p>
              <ul className="hint">
                <li>
                  <strong>Web API</strong>：支持在界面里逐条审批工具调用，也支持取消；取消后引擎会回报任务
                  是否真的终止。
                </li>
                <li>
                  <strong>ACP</strong>：当前不支持在界面里审批工具调用；发出取消只是请求，不代表底层已经确认
                  停止，任务可能仍在运行。
                </li>
              </ul>
              {channelError ? (
                <div className="alert">引擎配置读取有误：{channelError}</div>
              ) : null}
            </>
          ) : channelError ? (
            <div className="alert">
              读不到当前通道：{channelError}
              <div className="actions">
                <button className="ghost" onClick={loadChannel}>
                  重新读取
                </button>
              </div>
            </div>
          ) : (
            <p className="hint">正在读取…</p>
          )}
        </details>
        <EngineTechSlice embedded />
      </section>

      <section className="pane">
        <CardHead
          title="配置解释"
          status={
            diagMeta
              ? diagMeta.session
                ? "只读 · 最近会话已解析"
                : "只读 · 尚无会话"
              : diagMetaBusy
                ? "正在读取…"
                : diagMetaError
                  ? "读取失败"
                  : "尚未读取"
          }
        >
          <button className="ghost" onClick={() => void refreshDiagMeta()} disabled={diagMetaBusy}>
            {diagMetaBusy ? "读取中…" : "重新读取"}
          </button>
        </CardHead>
        <p className="hint">
          这里只回答“这条行为从哪来、提示词有多大”。只显示模型路由、字符数与来源；
          提示词原文、对话内容和密钥不会出现在这里。字符数按段落统计，不含段间空行，
          也不换算 token。
        </p>
        {diagMetaError ? <div className="alert">配置解释：{diagMetaError}</div> : null}
        {diagExtraNotes.length ? <p className="hint">{diagExtraNotes.join("；")}</p> : null}

        <div className="provider-split">
          <div className="provider-list">
            <div className="provider-list-head">
              <span>生效路由</span>
              <span className="sub">{diagRouteSource}</span>
            </div>
            <ul className="record-list">
              <MetaRow
                label="提供商"
                value={diagProviderId ?? "未读取"}
                source={diagRouteSource}
              />
              <MetaRow
                label="模型"
                value={diagModelId ?? "未读取"}
                source={diagRouteSource}
              />
              <MetaRow
                label="接口"
                value={diagProvider?.api ?? diagMeta?.route?.provider_api ?? "未读取"}
                source={diagEndpointSource}
              />
              <MetaRow
                label="地址"
                value={
                  diagProvider?.baseURL ?? diagMeta?.route?.provider_base_url ?? "未读取"
                }
                source={diagEndpointSource}
              />
              <MetaRow
                label="思考档位"
                value={diagMeta?.route?.reasoning_effort ?? "跟随模型默认"}
                source={diagRouteSource}
              />
              <MetaRow label="声明档位" value={diagEffortText} source={diagProfileSource} />
              <MetaRow
                label="上下文窗口"
                value={
                  diagContextWindow
                    ? diagContextWindow.toLocaleString("zh-CN") + " tokens"
                    : "未声明"
                }
                source={diagWindowSource}
              />
            </ul>
          </div>

          <div className="provider-list">
            <div className="provider-list-head">
              <span>提示词与上下文</span>
              <span className="sub">
                {diagMeta?.session ? "最近一次会话" : "尚无会话"}
              </span>
            </div>
            {diagMeta?.session ? (
              <ul className="record-list">
                <MetaRow
                  label="系统提示词"
                  value={
                    formatChars(diagMeta.session.system_prompt.chars) +
                    " · " +
                    diagMeta.session.system_prompt.segments +
                    " 段"
                  }
                  source="会话 system 段"
                />
                {diagSentBuckets.map(([key, value]) => (
                  <MetaRow
                    key={key}
                    label={PROMPT_BUCKET_LABEL[key] ?? key}
                    value={formatChars(value)}
                    source={PROMPT_BUCKET_SOURCE[key] ?? "会话 system 段"}
                  />
                ))}
                {diagInjected
                  .filter(([, value]) => value > 0)
                  .map(([key, value]) => (
                    <MetaRow
                      key={key}
                      label={INJECTED_LABEL[key] ?? key}
                      value={formatChars(value)}
                      source="会话注入（只计数）"
                    />
                  ))}
                <MetaRow
                  label="会话计数"
                  value={
                    "工具 " +
                    diagMeta.session.tool_calls +
                    " 次 · 审批 " +
                    diagMeta.session.approvals +
                    " 次 · 重试 " +
                    diagMeta.session.retries +
                    " 次 · 模型往返 " +
                    diagMeta.session.assistant_attempts +
                    " 次"
                  }
                  source="会话事件（只计数）"
                />
                <MetaRow
                  label="压缩"
                  value={diagMeta.session.compactions + " 次 compact 事件"}
                  source="会话事件（只计数）"
                />
              </ul>
            ) : (
              <p className="hint">
                还没有可解析的会话。先跑一次任务；没有会话文件时不估算提示词大小。
              </p>
            )}
          </div>
        </div>

        <div className="provider-split">
          <div className="provider-list">
            <div className="provider-list-head">
              <span>工具面（预设声明）</span>
              <span className="sub">
                {diagMeta?.preset ? diagMeta.preset.plugins.length + " 个工具插件" : "未读到"}
              </span>
            </div>
            {diagMeta?.preset ? (
              <>
                <p className="hint">
                  {diagMeta.preset.label || diagMeta.preset.id}（{diagMeta.preset.id}）·
                  来源 {diagMeta.preset.source}
                </p>
                {diagMeta.preset.plugins.map((plugin) => (
                  <div className="provider-item" key={plugin.id}>
                    <span className="name">{plugin.id}</span>
                    <span className="sub">{plugin.name}</span>
                  </div>
                ))}
                <p className="hint">
                  只列 Profile 默认 preset 的声明，未判断平台与子工具开关；周报动作会切到
                  work-review-core（无 shell/PTC）。实际可见工具以右侧最近会话为准。
                </p>
              </>
            ) : (
              <p className="hint">没有读到当前 Profile 的工具预设声明。</p>
            )}
          </div>

          <div className="provider-list">
            <div className="provider-list-head">
              <span>最近会话实际调用</span>
              <span className="sub">
                {diagMeta?.session ? diagMeta.session.tool_names.length + " 种" : "—"}
              </span>
            </div>
            {diagMeta?.session && diagMeta.session.tool_names.length ? (
              <p className="hint">{diagMeta.session.tool_names.join(" · ")}</p>
            ) : (
              <p className="hint">
                {diagMeta?.session ? "最近一次会话没有工具调用。" : "尚无会话可统计。"}
              </p>
            )}
          </div>
        </div>

        <div className="provider-list">
          <div className="provider-list-head">
            <span>Skill 概况</span>
            <span className="sub">{caps ? caps.skills.length + " 个" : "未读取"}</span>
          </div>
          {caps ? (
            <ul className="record-list">
              <MetaRow
                label="全局 Skill 目录"
                value={caps.skills.length + " 个"}
                source={caps.skills_dir}
              />
              <MetaRow
                label="本 Profile 预注入"
                value={(skillPreinjected ?? 0) + " 个"}
                source="Profile 规则包 skill_bindings"
              />
              <MetaRow
                label="按需可读"
                value={(skillOnDemand ?? 0) + " 个"}
                source="全局目录（未被预注入）"
              />
              <MetaRow
                label="缺失绑定"
                value={caps.missing_bindings.length + " 个"}
                source="Profile 规则包"
              />
            </ul>
          ) : (
            <p className="hint">能力清单未读取；打开「方案与能力」或点上方「重新读取」。</p>
          )}
        </div>
      </section>

            <section className="pane">
              <CardHead title="数据维护" status="清理与迁移" />
              <p className="hint">
                所有清理与迁移均先预览、后确认，旧内容移入回收目录或保留备份，不静默删除。
              </p>
        <details className="tech">
          <summary>临时层清理</summary>
          <p className="hint">
            只圈定两类：已归档报告覆盖期内的记录，以及完成/取消超过
            {cleanupPreview ? " " + cleanupPreview.retention_days : " 90"} 天的任务。
            草稿、被未完成任务引用的记录、还有待审核候选的记录永不入选。清理只移到
            work/.trash/，不直接删除。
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
          <summary>迁移旧周文件（一次性）</summary>
          <p className="hint">
            把库根「工作记录」下的周文件拆成一条条记录，原文件按字节不动地移入工作记录临时层的
            「周文件存档」。任一步失败会整体回滚；成功后重跑是空操作。
          </p>
          <div className="actions">
            <button
              className="ghost"
              onClick={() => void previewMigration()}
              disabled={migrationBusy}
            >
              {migrationBusy ? "读取中…" : "预览待迁移内容"}
            </button>
          </div>
          {migrationPreview ? (
            <>
              <div className="status-card">
                <div className="status-row">
                  <span className="k">周文件</span>
                  <span className="v">{migrationPreview.weeks.length} 个</span>
                </div>
                <div className="status-row">
                  <span className="k">记录条数</span>
                  <span className="v">{migrationPreview.entry_count} 条</span>
                </div>
                <div className="status-row">
                  <span className="k">存档目录</span>
                  <span className="v mono">{migrationPreview.archive_dir}</span>
                </div>
              </div>
              {migrationPreview.weeks.length > 0 ? (
                <ul className="hint">
                  {migrationPreview.weeks.map((plan) => (
                    <li key={plan.week}>
                      <span className="mono">{plan.week}</span> · {plan.entries.length} 条
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="hint">没有可迁移的周文件。</p>
              )}
              {migrationPreview.skipped.length > 0 ? (
                <p className="hint">
                  跳过 {migrationPreview.skipped.length} 个非周文件（例如
                  {migrationPreview.skipped.slice(0, 3).join("、")}
                  {migrationPreview.skipped.length > 3 ? "…" : ""}）。
                </p>
              ) : null}
              <label className="check">
                <input
                  type="checkbox"
                  checked={migrationConfirmed}
                  onChange={(e) => setMigrationConfirmed(e.target.checked)}
                />
                <span>
                  我已确认：会新建 {migrationPreview.entry_count} 条记录，并把
                  {migrationPreview.weeks.length} 个周文件移入存档。
                </span>
              </label>
              <div className="actions">
                <button
                  className="primary"
                  onClick={() => void applyMigration()}
                  disabled={
                    migrationBusy ||
                    !migrationConfirmed ||
                    migrationPreview.entry_count === 0
                  }
                >
                  {migrationBusy ? "执行中…" : "执行迁移"}
                </button>
              </div>
            </>
          ) : null}
          {migrationReport ? (
            <p className="hint" role="status" aria-live="polite">
              已新建 {migrationReport.records_created} 条记录，归档{" "}
              {migrationReport.weeks_archived} 个周文件。
            </p>
          ) : null}
          {migrationError ? <div className="alert">{migrationError}</div> : null}
        </details>

            </section>
      <section className="pane">
        <CardHead title="数据路径与体检" status="只读" />
        <p className="hint">
          以下路径都在仓库之外。应用自身数据、成果文件与使用日志分开存放。
        </p>

        <details className="tech" open>
          <summary>数据与日志</summary>
          <p className="hint">
            以下路径都在仓库之外。应用自身数据、成果文件与使用日志分开存放；
            待确认写入记录含待写正文，24 小时后自动失效。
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

        {/* OD-HAR-221/222：交接事件与引用体检（只读，按需刷新） */}
        <details className="tech">
          <summary>交接与体检</summary>
          <p className="hint">
            事件表记录候选生成、确认与拒绝；引用体检检查任务、记录、素材与排期之间
            是否有指向不存在实体的引用。两者都只读，不修复、不改数据。
          </p>
          {diagError ? <p className="hint">读取失败：{diagError}</p> : null}
          {eventsView ? (
            <div className="status-card">
              <div className="status-row">
                <span className="k">最近事件</span>
                <span className="v">
                  {eventsView.items.length} 条
                  {eventsView.skipped_invalid > 0
                    ? "（跳过 " + eventsView.skipped_invalid + " 行损坏）"
                    : ""}
                </span>
              </div>
              {eventsView.items
                .slice(-5)
                .reverse()
                .map((row) => (
                  <div className="status-row" key={row.seq}>
                    <span className="k mono">#{row.seq}</span>
                    <span className="v mono">
                      {row.type} · {row.entity.kind}:{row.entity.id}
                    </span>
                  </div>
                ))}
            </div>
          ) : null}
          {integrityView ? (
            <div className="status-card">
              <div className="status-row">
                <span className="k">引用体检</span>
                <span className="v">
                  检查 {integrityView.checked} 个实体，悬空引用 {integrityView.issue_count} 处
                  {integrityView.truncated ? "（列表已截断）" : ""}
                </span>
              </div>
              {integrityView.issues.slice(0, 5).map((issue) => (
                <div className="status-row" key={issue.entity + issue.id + issue.field + issue.target}>
                  <span className="k mono">{issue.entity}</span>
                  <span className="v mono">
                    {issue.id} · {issue.field} → {issue.target}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          <div className="actions">
            <button className="ghost" onClick={() => void loadHandoffDiagnostics()} disabled={diagBusy}>
              {diagBusy ? "读取中…" : "刷新事件与体检"}
            </button>
          </div>
        </details>
      </section>
    </>
  );
}
