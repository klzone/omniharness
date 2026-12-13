// 设置子页：profile（从 SettingsPanel.tsx 按页拆出；通过共享状态视图 s 访问父组件状态，行为不变）。

import { sceneLabel, BINDING_SCENES, MAX_BINDINGS_PER_SCENE, BINDING_SCENE_HINTS, SkillScopeSummary, SkillRow, ASSET_GROUPS, ASSET_STATUS, shortPath, CardHead } from "./settingsShared";
import { shell } from "../api";
import type { SettingsPageState } from "./pagesProps";

export function ProfilePage({ s }: { s: SettingsPageState }) {
  const {
    decl,
    declText,
    setDeclText,
    declBusy,
    declNote,
    declError,
    declStandard,
    rules,
    bindingDraft,
    bindingBusy,
    bindingNote,
    bindingError,
    skillSourceName,
    setSkillSourceName,
    skillSourceBusy,
    caps,
    capsBusy,
    capsNote,
    capsError,
    assets,
    assetsBusy,
    assetsError,
    setAssetsError,
    assetsNote,
    installing,
    installReceipts,
    pluginDraft,
    setPluginDraft,
    pluginAdding,
    pluginAddReceipt,
    pluginAddError,
    repairing,
    repairReceipt,
    customProfiles,
    removingProfile,
    removeReceipt,
    renamingProfile,
    renameDraft,
    setRenameDraft,
    renameBusy,
    renameReceipt,
    trash,
    restoringTrash,
    restoreReceipt,
    exportingProfile,
    bundles,
    migrateReceipt,
    importBusy,
    importConflict,
    setImportConflict,
    importNameDraft,
    setImportNameDraft,
    parked,
    autoInstall,
    autoInstallBusy,
    refreshDecl,
    refreshCaps,
    refreshAssets,
    removeProfile,
    startRename,
    cancelRename,
    saveRename,
    restoreFromTrash,
    exportProfile,
    importProfile,
    pickImportFile,
    installPlugin,
    repairAssets,
    installMissingPlugins,
    missingPluginCount,
    isCustomAssetProfile,
    addPlugin,
    changeAutoInstall,
    togglePlugin,
    openSkillsDir,
    toggleBinding,
    saveBindings,
    openSkillSource,
    scaffoldSkill,
    openDecl,
    fillStarterDecl,
    saveDecl,
    readyCount,
  } = s;
  return (
    <>
      <section className="pane">
        <CardHead
          title="场景声明"
          status={
            decl
              ? decl.decl.display_name + " · " + String(decl.decl.scenes.length) + " 个入口"
              : declError
                ? "声明未能载入"
                : "该 Profile 没有场景声明（标准模式）"
          }
        >
          <button className="ghost" onClick={() => void openDecl()} disabled={declBusy}>
            在系统编辑器打开
          </button>
          <button className="ghost" onClick={() => void refreshDecl()} disabled={declBusy}>
            重新读取
          </button>
          <button
            className="ghost"
            onClick={() => void fillStarterDecl()}
            disabled={declBusy}
            data-hover-hint="把一份五个标准入口的最小声明灌进编辑框；只改编辑框，点「校验并保存」才会落文件。已有声明会被覆盖（旧文件先备份）。"
            data-testid="profile-decl-starter"
          >
            {declBusy ? "读取中…" : "填入起步模板"}
          </button>
        </CardHead>
        <p className="hint">
          这份声明决定左侧 Dock 显示哪些业务场景，以及工作台叫什么名字。它只影响界面入口，
          不改插件、路由或权限。保存前会先校验；校验不过不会写文件，旧文件在写入前自动备份。
          <strong>保存后工作台入口立刻更新，不需要重启；在应用外部手改文件则需回来重新保存或切换 Profile。</strong>
          声明随 Profile 挂载：基础标准下没有这份文件是正常的（只有平台固有入口），
          这里保存一份即属于当前 Profile。
        </p>
        {declStandard ? (
          <p className="hint" data-testid="profile-decl-standard-hint">
            当前是基础标准（干净底座），不挂业务场景，保存会被拒绝。要挂载工作台，
            先到顶栏切到一个 Profile；这里的模板可以先看、先改。
          </p>
        ) : null}
        {declError ? <div className="alert">场景声明：{declError}</div> : null}
        {decl ? (
          <div className="status-card">
            <div className="status-row">
              <span className="k">文件</span>
              <span className="v mono">{decl.path}</span>
            </div>
            <div className="status-row">
              <span className="k">载入指纹</span>
              <span className="v mono">{decl.content_sha256.slice(0, 16)}…</span>
            </div>
            <div className="status-row">
              <span className="k">当前入口</span>
              <span className="v">{decl.decl.scenes.map((s) => s.label).join(" / ")}</span>
            </div>
          </div>
        ) : declError ? null : (
          <p className="hint">
            当前 Profile 没有场景声明，Dock 只显示平台固有入口（首页 / 知识库）。
            需要业务场景时，在下方填入声明并保存，或先在顶栏切到带场景的 Profile。
          </p>
        )}
        <div className="field">
          <label className="field-label">声明内容（YAML）</label>
          <textarea
            className="text-input mono"
            rows={14}
            spellCheck={false}
            value={declText}
            onChange={(e) => setDeclText(e.target.value)}
            placeholder={"当前 Profile 没有场景声明。填入 omnidesk.profile-decl.v1 内容并保存即可为这个 Profile 挂载业务场景。"}
          />
        </div>
        <div className="actions">
          <button
            className="primary"
            onClick={() => void saveDecl()}
            disabled={declBusy || declText.trim().length === 0 || declStandard === true}
            data-testid="profile-decl-save"
            data-hover-hint={
              declStandard
                ? "基础标准是干净底座，不挂业务场景。先在顶栏切到一个 Profile 再保存。"
                : "校验通过后写入当前 Profile，工作台入口立刻更新"
            }
          >
            {declBusy ? "校验并保存中…" : "校验并保存"}
          </button>
        </div>
        {declNote ? <p className="hint">{declNote}</p> : null}
      </section>

            <section className="pane">
              <CardHead
                title="场景 Skill 绑定"
                status={declStandard ? "基础标准（只读）" : "按场景预注入"}
              />
              {declStandard ? (
                <p className="hint">
                  当前为基础标准 Profile，不绑定专属场景 Skill；切换到自定义 Profile 后可按场景勾选预注入 Skill。
                </p>
              ) : null}
        {/* ===== 场景 Skill 绑定（OD-ARCH-129）=====
            这是「切过去就是专属工作台」的实际配置面：勾哪个场景绑哪些 Skill，
            保存时由宿主整表替换 skill_bindings，其余规则内容不动。 */}
        {!declStandard ? (
          <div className="binding-block" data-testid="skill-binding-editor">
            <div className="binding-head">
              <span className="binding-title">场景 Skill 绑定</span>
              <span className="sub">
                勾选即预注入；不勾表示该场景只靠模型按需加载。每场景最多{" "}
                {MAX_BINDINGS_PER_SCENE} 个。
              </span>
            </div>
            {(rules?.allowed_skills ?? []).length === 0 ? (
              <p className="hint">当前实例还没有可绑定的 Skill。</p>
            ) : null}
            <div className="binding-rows">
              {BINDING_SCENES.map((scene) => {
                const picked = bindingDraft[scene] ?? [];
                return (
                  <div className="binding-row" key={scene} data-testid={`binding-row-${scene}`}>
                    <div className="binding-row-main">
                      <span className="binding-scene">{sceneLabel(scene)}</span>
                      <span className="sub">{BINDING_SCENE_HINTS[scene]}</span>
                    </div>
                    <div className="binding-chips">
                      {(rules?.allowed_skills ?? []).map((skill) => {
                        const on = picked.includes(skill);
                        const full = !on && picked.length >= MAX_BINDINGS_PER_SCENE;
                        return (
                          <button
                            key={skill}
                            type="button"
                            className={"binding-chip" + (on ? " on" : "")}
                            aria-pressed={on}
                            disabled={bindingBusy || full}
                            data-testid={`binding-chip-${scene}-${skill}`}
                            data-hover-hint={
                              full
                                ? `「${sceneLabel(scene)}」已绑满 ${MAX_BINDINGS_PER_SCENE} 个`
                                : on
                                  ? `取消 ${skill}`
                                  : `在「${sceneLabel(scene)}」里预注入 ${skill}`
                            }
                            onClick={() => toggleBinding(scene, skill)}
                          >
                            {skill}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="actions">
              <button
                className="primary"
                onClick={() => void saveBindings()}
                disabled={bindingBusy || Boolean(rules?.default_blocked_reason)}
                data-hover-hint="保存整张绑定表；只改 skill_bindings，其它规则内容原样保留"
                data-testid="skill-binding-save"
              >
                {bindingBusy ? "保存中…" : "保存绑定"}
              </button>
            </div>
            {/* OD-ARCH-131：这个 Profile 自己的 Skill 源。放在绑定区底部：
                先把正文放进目录，再回到上面的勾选片绑定，顺序与装配一致。 */}
            <div className="binding-source" data-testid="skill-source-block">
              <div className="binding-row-main">
                <span className="binding-scene">Profile 自带 Skill</span>
                <span className="sub">
                  {(rules?.local_skills ?? []).length > 0
                    ? `已有 ${(rules?.local_skills ?? []).length} 个：${(rules?.local_skills ?? []).join("、")}`
                    : "还没有。放进这个目录的 Skill 优先于仓库与内置副本。"}
                </span>
              </div>
              <div className="binding-source-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void openSkillSource()}
                  disabled={skillSourceBusy}
                  data-testid="skill-source-open"
                  data-hover-hint="打开当前 Profile 的 Skill 目录（首次打开时才创建）"
                >
                  打开目录
                </button>
                <input
                  className="text-input"
                  value={skillSourceName}
                  onChange={(e) => setSkillSourceName(e.target.value)}
                  placeholder="新 Skill 名，如 office-note"
                  spellCheck={false}
                  disabled={skillSourceBusy}
                  data-testid="skill-source-name"
                  data-hover-hint="只允许小写字母、数字、连字符、下划线"
                />
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void scaffoldSkill()}
                  disabled={skillSourceBusy || skillSourceName.trim().length === 0}
                  data-testid="skill-source-scaffold"
                  data-hover-hint="生成一份带 frontmatter 的 SKILL.md 模板；已存在时不覆盖"
                >
                  生成模板
                </button>
              </div>
            </div>
            {bindingError ? (
              <p className="hint" role="alert" data-testid="skill-binding-error">
                {bindingError}
              </p>
            ) : null}
            {bindingNote ? (
              <p className="hint" role="status" data-testid="skill-binding-note">
                {bindingNote}
              </p>
            ) : null}
          </div>
        ) : null}

            </section>
      <section className="pane">
        <CardHead
          title="能力管理"
          status={
            caps
              ? `${caps.skills.length} 个 Skill · ${caps.plugins.filter((p) => p.enabled).length} 个启用的插件`
              : capsError
                ? "读取失败"
                : "读取中…"
          }
        >
          <button className="ghost" onClick={() => void refreshCaps()} disabled={capsBusy}>
            重新读取
          </button>
          <button className="ghost" onClick={() => void openSkillsDir()}>
            打开 Skill 目录
          </button>
        </CardHead>
        <p className="hint">
          Skill 是“怎么做事”的说明文件，平时可以直接编辑，改完重启应用生效；新增 Skill
          不在这里做，随 OmniDesk 整体升级发布。插件清单随 OmniDesk 版本固定，
          这里只能查看和启停现有插件，新增插件同样走整体升级。插件开关只决定下次启动要不要加载它，
          改完要<strong>重启应用</strong>才算数。
        </p>
        {capsError ? <div className="alert">能力清单：{capsError}</div> : null}
        {capsNote ? <p className="hint">{capsNote}</p> : null}
        {caps?.notes.length ? (
          <div className="alert">{caps.notes.join("；")}</div>
        ) : null}
        {caps?.missing_bindings.length ? (
          <div className="alert" data-testid="skill-missing-bindings">
            这些绑定找不到对应的 SKILL.md，因此注入不到内容：
            {caps.missing_bindings
              .map((m) => sceneLabel(m.scene) + " → " + m.skill)
              .join("；")}
            。把 Skill 放回目录，或从规则包的 skill_bindings 里去掉这一项。
          </div>
        ) : null}

        <div className="provider-split">
          <div className="provider-list" data-testid="skill-list">
            <div className="provider-list-head">
              <span>Skill（只读）</span>
              <span className="sub">{caps ? caps.skills.length : "—"}</span>
            </div>
            {caps && caps.skills.length === 0 ? (
              <p className="hint">这个实例还没有 Skill。目录：{caps.skills_dir}</p>
            ) : null}
            {caps ? <SkillScopeSummary caps={caps} /> : null}
            {caps?.skills.filter((s) => s.bindings.some((b) => b.effective)).length ? (
              <div className="skill-group" data-testid="skill-group-preinjected">
                <div className="skill-group-head">
                  <span>本 Profile 预注入</span>
                  <span className="sub">
                    {caps.skills.filter((s) => s.bindings.some((b) => b.effective)).length}
                  </span>
                </div>
                {caps.skills
                  .filter((s) => s.bindings.some((b) => b.effective))
                  .map((s) => (
                    <SkillRow key={s.path} skill={s} />
                  ))}
              </div>
            ) : null}
            {caps ? (
              <div className="skill-group" data-testid="skill-group-ondemand">
                <div className="skill-group-head">
                  <span>可被模型按需加载</span>
                  <span className="sub">
                    {caps.skills.filter((s) => !s.bindings.some((b) => b.effective)).length}
                  </span>
                </div>
                {caps.skills.filter((s) => !s.bindings.some((b) => b.effective)).length === 0 ? (
                  <p className="hint">没有未绑定的 Skill：磁盘上的 Skill 都在上面对应的场景里。</p>
                ) : null}
                {caps.skills
                  .filter((s) => !s.bindings.some((b) => b.effective))
                  .map((s) => (
                    <SkillRow key={s.path} skill={s} />
                  ))}
              </div>
            ) : null}
          </div>

          <div className="provider-editor">
            <div className="provider-list" data-testid="plugin-list">
              <div className="provider-list-head">
                <span>插件</span>
                <span className="sub">
                  {caps ? "配置：" + caps.manifest_path.split("/").slice(-3).join("/") : "—"}
                </span>
              </div>
              {caps?.plugins.map((p) => (
                <label className="check" key={p.name}>
                  <input
                    type="checkbox"
                    checked={p.enabled}
                    disabled={capsBusy || (!p.installed && !p.enabled)}
                    onChange={(e) => void togglePlugin(p.name, e.target.checked)}
                  />
                  <span>
                    <strong>{p.name}</strong>
                    {p.version ? <span className="sub"> · {p.version}</span> : null}
                    {p.builtin ? <span className="sub"> · 平台自带</span> : null}
                    {!p.installed ? (
                      <span className="sub"> · 未安装，暂不能启用</span>
                    ) : null}
                    <br />
                    <span className="sub">
                      {p.enabled ? "下次启动会加载" : "已停用（依赖记录还留着）"}
                    </span>
                  </span>
                </label>
              ))}
            </div>

            <div className="provider-list">
              <div className="provider-list-head">
                <span>新增插件与 Skill</span>
                <span className="sub">随版本升级</span>
              </div>
              <p className="hint" style={{ padding: "8px 12px" }}>
                这个版本内置的插件和 Skill 已经定好，界面不提供在线安装或新增入口。
                需要新能力时，通过升级整个 OmniDesk 版本获得，升级前会先在你的机器上验收。
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="pane">
        <CardHead
          title="Profile 资产"
          status={
            assets
              ? assets.standard
                ? "基础标准 · 不安装任何资产"
                : `${assets.label} · 就绪 ${readyCount}/${assets.items.length}`
              : assetsError
                ? "读取失败"
                : "读取中…"
          }
        >
          <button className="ghost" onClick={() => void refreshAssets()} disabled={assetsBusy}>
            重新读取
          </button>
          {assets && !assets.standard ? (
            <button
              className="ghost"
              disabled={assetsBusy || repairing}
              onClick={() => void repairAssets()}
              data-hover-hint="按出厂内容补齐缺失项；被改过的文件会先备份成 .bak-<时间戳> 再写回。插件不在这里装。"
              data-testid="profile-asset-repair"
            >
              {repairing ? "修复中…" : "修复缺失 / 恢复出厂内容"}
            </button>
          ) : null}
        </CardHead>
        <p className="hint">
          OmniDesk 本身是干净底座，专属能力由 Profile 带来。切换 Profile 时会自动补齐它需要的
          配置、场景声明、规则与 Skill；插件在开启自动补齐时由后台联网安装（切换不等安装），
          关掉后就只提示缺哪些、由你点「安装」。
          打开页面只判定、不改文件；缺项或想还原改动时，点「修复缺失 / 恢复出厂内容」。
        </p>
        {assetsError ? <div className="alert">Profile 资产：{assetsError}</div> : null}
        {assetsNote ? <p className="hint">{assetsNote}</p> : null}
        {repairReceipt ? (
          <div
            className={"asset-receipt " + (repairReceipt.ok ? "ok" : "bad")}
            data-testid="profile-asset-repair-receipt"
          >
            <p>
              {repairReceipt.note} 本次补写 / 更新 {repairReceipt.changed} 项
              {repairReceipt.remaining > 0
                ? `，仍有 ${repairReceipt.remaining} 项未就位`
                : "，清单已无缺项"}
              。
            </p>
          </div>
        ) : null}
        {assets?.repo_missing ? <div className="alert">{assets.repo_missing}</div> : null}
        {assets?.summary_note ? <p className="hint">{assets.summary_note}</p> : null}
        {assets && !assets.standard ? (
          <div
            className="status-card"
            data-testid="profile-auto-install-pref"
          >
            <label className="check">
              <input
                type="checkbox"
                checked={autoInstall ?? true}
                disabled={autoInstallBusy || autoInstall === null}
                onChange={(e) => void changeAutoInstall(e.target.checked)}
              />
              <span>
                <strong>切换或启动 Profile 时自动补齐缺失插件</strong>
                <br />
                {autoInstallBusy
                  ? "正在保存…"
                  : autoInstall === false
                    ? "关：只提示缺哪些插件，由你点按钮安装。"
                    : "开：切换后或冷启动时先在后台联网装齐，切换与启动本身都不等安装。"}
                <span className="sub">
                  {" "}
                  基础标准永远不安装任何插件。
                </span>
              </span>
            </label>
          </div>
        ) : null}
        {assets && !assets.standard && missingPluginCount > 0 ? (
          <div className="status-card" data-testid="profile-plugin-missing">
            <div className="status-row">
              <span className="k">缺失插件</span>
              <span className="v">
                有 {missingPluginCount} 个插件本地没装到。点右边会联网、通过 DSH 官方插件通道
                逐个装到「{assets.label}」。
              </span>
            </div>
            <button
              className="ghost"
              disabled={installing !== null}
              onClick={() => void installMissingPlugins()}
              data-testid="profile-plugin-install-missing"
            >
              {installing ? "安装中…" : `一键安装缺失插件（${missingPluginCount}）`}
            </button>
          </div>
        ) : null}

        {assets?.standard ? (
          <div className="status-card" data-testid="profile-assets-standard">
            <div className="status-row">
              <span className="k">当前 Profile</span>
              <span className="v mono">{assets.profile}（基础标准）</span>
            </div>
            <div className="status-row">
              <span className="k">资产</span>
              <span className="v">
                不写入任何文件，也不创建 Profile 目录；Skill 仍可被模型按需加载。
              </span>
            </div>
          </div>
        ) : null}

        {assets && !assets.standard && assets.items.length === 0 ? (
          <p className="hint">
            这个 Profile 没有出厂资产清单，也没有声明 Skill 绑定或额外插件：保持现状，不写入任何文件。
          </p>
        ) : null}

        {assets && !assets.standard ? (
          <div className="asset-groups" data-testid="profile-asset-groups">
            {ASSET_GROUPS.map((group) => {
              const rows = assets.items.filter((i) => group.kinds.includes(i.kind));
              if (rows.length === 0) return null;
              return (
                <div className="provider-list" key={group.title}>
                  <div className="provider-list-head">
                    <span>{group.title}</span>
                    <span className="sub">{rows.length}</span>
                  </div>
                  {rows.map((item) => {
                    const badge = ASSET_STATUS[item.status] ?? {
                      label: item.status,
                      tone: "neutral" as const,
                    };
                    const receipt = installReceipts[item.key.replace(/^plugin:/, "")];
                    return (
                      <div className="asset-row" key={item.key} data-testid={"profile-asset-" + item.key}>
                        <div className="asset-row-main">
                          <div className="asset-row-title">
                            <span className="name" data-hover-hint={item.path}>
                              {item.label}
                            </span>
                            <span
                              className={"asset-badge " + badge.tone}
                              data-hover-hint={item.detail}
                              data-testid={"profile-asset-status-" + item.key}
                            >
                              {badge.label}
                            </span>
                          </div>
                          <p className="sub" data-hover-hint={item.detail}>
                            {item.detail}
                            {item.path ? " · " + shortPath(item.path) : ""}
                          </p>
                          {receipt ? (
                            <div
                              className={"asset-receipt " + (receipt.ok ? "ok" : "bad")}
                              data-testid={"profile-asset-receipt-" + item.key}
                            >
                              <p>{receipt.note}</p>
                              <p className="mono">{receipt.command}</p>
                              {receipt.exit_code !== null ? (
                                <p className="mono">退出码 {receipt.exit_code}</p>
                              ) : null}
                              {receipt.stdout.trim() ? (
                                <pre className="mono">{receipt.stdout.trim()}</pre>
                              ) : null}
                              {receipt.stderr.trim() ? (
                                <pre className="mono">{receipt.stderr.trim()}</pre>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                        {item.kind === "plugin" ? (
                          <button
                            className="ghost"
                            disabled={
                              installing !== null ||
                              item.status === "ready" ||
                              item.status === "unchanged"
                            }
                            onClick={() =>
                              void installPlugin(
                                assets.profile,
                                item.key.replace(/^plugin:/, ""),
                              )
                            }
                            data-hover-hint={
                              item.status === "ready"
                                ? "本地已就绪，无需安装"
                                : "会联网，通过 DSH 官方插件通道装到当前 Profile"
                            }
                            data-testid={"profile-asset-install-" + item.key}
                          >
                            {installing === item.key.replace(/^plugin:/, "")
                              ? "安装中…"
                              : item.status === "ready"
                                ? "已就绪"
                                : "安装"}
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        ) : null}

        {/* 自建 Profile 的插件入口（OD-ARCH-128）：登记表与装配同源，装成功才登记。 */}
        {assets && !assets.standard && isCustomAssetProfile ? (
          <div className="provider-list" data-testid="profile-plugin-declare">
            <div className="provider-list-head">
              <span>声明插件</span>
              <span className="sub">装成功才写进这个 Profile 的清单</span>
            </div>
            <div className="asset-row">
              <div className="asset-row-main">
                <input
                  className="text-input asset-row-input mono"
                  value={pluginDraft}
                  maxLength={214}
                  spellCheck={false}
                  placeholder="@scope/plugin 或 plugin-name，可带 @1.2.3"
                  aria-label="要声明并安装的插件包名"
                  onChange={(e) => setPluginDraft(e.target.value)}
                  // 聚焦即全选：上一次被拒的写法不会被接着往后拼。
                  onFocus={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void addPlugin();
                  }}
                  data-testid="profile-plugin-input"
                />
                <p className="sub">
                  本地已就绪就只登记、不联网；缺件才走 DSH 插件通道安装。
                  基础标准与出厂 Profile 不接受这里改动。
                </p>
                {pluginAddReceipt ? (
                  <div
                    className={"asset-receipt " + (pluginAddReceipt.ok ? "ok" : "bad")}
                    role="status"
                    aria-label={pluginAddReceipt.note}
                    data-testid="profile-plugin-receipt"
                  >
                    <p>{pluginAddReceipt.note}</p>
                  </div>
                ) : null}
                {pluginAddError ? (
                  <div
                    className="asset-receipt bad"
                    role="alert"
                    aria-label={pluginAddError}
                    data-testid="profile-plugin-error"
                  >
                    <p>{pluginAddError}</p>
                  </div>
                ) : null}
              </div>
              <div className="asset-row-actions">
                <button
                  className="primary"
                  disabled={pluginAdding || pluginDraft.trim().length === 0}
                  onClick={() => void addPlugin()}
                  data-hover-hint="先探测本地，缺件才联网安装；装不上不会写进清单"
                  data-testid="profile-plugin-add"
                >
                  {pluginAdding ? "处理中…" : "安装并登记"}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {assets?.notes.length ? (
          <div className="asset-notes">
            {assets.notes.map((n) => (
              <p className="hint" key={n}>
                {n}
              </p>
            ))}
          </div>
        ) : null}

        {parked.length ? (
          <div className="provider-list" data-testid="profile-parked-skills">
            <div className="provider-list-head">
              <span>已停放</span>
              <span className="sub">{parked.length}</span>
            </div>
            {parked.map((p) => (
              <div className="asset-row" key={p.name} data-testid={"profile-parked-" + p.name}>
                <div className="asset-row-main">
                  <div className="asset-row-title">
                    <span className="name">{p.name}</span>
                    <span className="asset-badge neutral" data-hover-hint={p.path}>
                      停放中
                    </span>
                  </div>
                  <p className="sub">
                    不属于当前 Profile，切回需要它的 Profile 会自动归位。
                  </p>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* 自建 Profile 管理：新建入口在顶栏，这里负责列出、移除、改名与迁移 */}
        <div className="provider-list" data-testid="profile-custom-list">
          <div className="provider-list-head">
            <span>自建 Profile</span>
            <span className="asset-row-actions">
              <span className="sub">{customProfiles.length}</span>
              <button
                className="ghost"
                disabled={importBusy}
                onClick={() => void pickImportFile()}
                data-hover-hint="从 .omniprofile.json 迁移包装回一套工作台；插件按清单自动补装"
                data-testid="profile-import-open"
              >
                {importBusy ? "导入中…" : "导入"}
              </button>
            </span>
          </div>
          {customProfiles.length === 0 ? (
            <p className="hint">还没有自建 Profile。可以从顶栏新建，也可以导入迁移包。</p>
          ) : null}
            {customProfiles.map((p) => {
              const inUse = assets?.profile === p.name;
              const renaming = renamingProfile === p.name;
              return (
                <div className="asset-row" key={p.name} data-testid={"profile-custom-" + p.name}>
                  <div className="asset-row-main">
                    <div className="asset-row-title">
                      {renaming ? (
                        <input
                          className="text-input asset-row-input"
                          value={renameDraft}
                          maxLength={32}
                          autoFocus
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void saveRename(p.name);
                            if (e.key === "Escape") cancelRename();
                          }}
                          aria-label="新的显示名"
                          data-testid={"profile-rename-input-" + p.name}
                        />
                      ) : (
                        <span className="name">{p.label}</span>
                      )}
                      <span className="asset-badge info" data-hover-hint={p.origin}>
                        {p.origin === "standard" ? "基础起手" : "复制 " + p.origin.slice(5)}
                      </span>
                      {inUse ? <span className="asset-badge ok">当前</span> : null}
                    </div>
                    <p className="sub mono">{p.name}</p>
                  </div>
                  {renaming ? (
                    <div className="asset-row-actions">
                      <button
                        className="ghost"
                        onClick={cancelRename}
                        data-testid={"profile-rename-cancel-" + p.name}
                      >
                        取消
                      </button>
                      <button
                        className="primary"
                        disabled={renameBusy || renameDraft.trim().length === 0}
                        data-hover-hint="只改显示名，目录名、Skill 与插件绑定都不动"
                        onClick={() => void saveRename(p.name)}
                        data-testid={"profile-rename-save-" + p.name}
                      >
                        {renameBusy ? "保存中…" : "保存"}
                      </button>
                    </div>
                  ) : (
                    <div className="asset-row-actions">
                      <button
                        className="ghost"
                        disabled={exportingProfile !== null || removingProfile !== null}
                        data-hover-hint="导出成单文件迁移包；不含插件本体，在新机器导入后按清单补装"
                        onClick={() => void exportProfile(p)}
                        data-testid={"profile-custom-export-" + p.name}
                      >
                        {exportingProfile === p.name ? "导出中…" : "导出"}
                      </button>
                      <button
                        className="ghost"
                        disabled={renameBusy || removingProfile !== null}
                        data-hover-hint="改这个工作台的显示名"
                        onClick={() => startRename(p)}
                        data-testid={"profile-custom-rename-" + p.name}
                      >
                        改名
                      </button>
                      <button
                        className="ghost"
                        disabled={removingProfile !== null || inUse}
                        data-hover-hint={
                          inUse
                            ? "这是当前 Profile，先切到别的再移除"
                            : "移入回收站，可在下方一键恢复"
                        }
                        onClick={() => void removeProfile(p.name)}
                        data-testid={"profile-custom-remove-" + p.name}
                      >
                        {removingProfile === p.name ? "移除中…" : "移除"}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          {importConflict ? (
            <div className="asset-row" data-testid="profile-import-conflict">
              <div className="asset-row-main">
                <div className="asset-row-title">
                  <span className="name">这个包的名字已被占用</span>
                  <span className="asset-badge warn" data-hover-hint={importConflict.note}>
                    需改名
                  </span>
                </div>
                <p className="sub">{importConflict.note}</p>
              </div>
              <div className="asset-row-actions">
                <input
                  className="text-input asset-row-input"
                  value={importNameDraft}
                  maxLength={48}
                  autoFocus
                  onChange={(e) => setImportNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && importNameDraft.trim()) {
                      void importProfile(importConflict.path, importNameDraft.trim());
                    }
                    if (e.key === "Escape") setImportConflict(null);
                  }}
                  aria-label="导入用的新标识"
                  data-testid="profile-import-name"
                />
                <button
                  className="ghost"
                  onClick={() => setImportConflict(null)}
                  data-testid="profile-import-cancel"
                >
                  取消
                </button>
                <button
                  className="primary"
                  disabled={importBusy || importNameDraft.trim().length === 0}
                  data-hover-hint="用这个标识新建一套工作台；已有同名工作台不会被覆盖"
                  onClick={() =>
                    void importProfile(importConflict.path, importNameDraft.trim())
                  }
                  data-testid="profile-import-confirm"
                >
                  {importBusy ? "导入中…" : "导入"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
        {renameReceipt ? <p className="hint">{renameReceipt}</p> : null}
        {removeReceipt ? <p className="hint">{removeReceipt}</p> : null}
        {migrateReceipt ? (
          <p className="hint" data-testid="profile-migrate-receipt">
            {migrateReceipt}
          </p>
        ) : null}

        {/* 迁移包（OD-ARCH-127）：导出落在数据根的 exports/ 里，这里直接列出来一键导入。 */}
        <div className="provider-list" data-testid="profile-bundle-list">
          <div className="provider-list-head">
            <span>迁移包</span>
            <span className="asset-row-actions">
              <span className="sub">{bundles.length}</span>
              <button
                className="ghost"
                onClick={() =>
                  void shell
                    .profileExportOpen()
                    .catch((e) =>
                      setAssetsError(e instanceof Error ? e.message : String(e)),
                    )
                }
                data-hover-hint="在系统文件管理器里打开导出目录，方便拷到别的机器"
                data-testid="profile-export-open"
              >
                打开目录
              </button>
            </span>
          </div>
          {bundles.length === 0 ? (
            <p className="hint">
              还没有导出过。点任意一台工作台行尾的「导出」，包会落在这里。
            </p>
          ) : (
            bundles.map((b) => (
              <div className="asset-row" key={b.file} data-testid={"profile-bundle-" + b.profile}>
                <div className="asset-row-main">
                  <div className="asset-row-title">
                    <span className="name">{b.label}</span>
                    <span className="asset-badge neutral" data-hover-hint={b.path}>
                      {(b.bytes / 1024).toFixed(1)} KB
                    </span>
                  </div>
                  <p className="sub mono">
                    {b.profile}
                    {b.exported_at > 0
                      ? " · 导出于 " + new Date(b.exported_at * 1000).toLocaleString()
                      : ""}
                  </p>
                </div>
                <button
                  className="ghost"
                  disabled={importBusy}
                  data-hover-hint="校验后装入这个工作台；同名不会覆盖，会让你改个标识"
                  onClick={() => void importProfile(b.path, null)}
                  data-testid={"profile-bundle-import-" + b.profile}
                >
                  导入这套
                </button>
              </div>
            ))
          )}
        </div>

        {/* 回收站（OD-ARCH-125）：移除是移入而不是删除，这里给回软件内的恢复通道。 */}
        {trash.length ? (
          <div className="provider-list" data-testid="profile-trash-list">
            <div className="provider-list-head">
              <span>回收站</span>
              <span className="sub">{trash.length}</span>
            </div>
            {trash.map((t) => (
              <div className="asset-row" key={t.id} data-testid={"profile-trash-" + t.id}>
                <div className="asset-row-main">
                  <div className="asset-row-title">
                    <span className="name">{t.label}</span>
                    <span
                      className={t.has_meta ? "asset-badge neutral" : "asset-badge warn"}
                      data-hover-hint={t.note}
                    >
                      {t.has_meta ? "可恢复" : "无元数据"}
                    </span>
                  </div>
                  <p className="sub mono">
                    {t.name}
                    {t.trashed_at > 0
                      ? " · 移除于 " + new Date(t.trashed_at * 1000).toLocaleString()
                      : ""}
                  </p>
                </div>
                <button
                  className="ghost"
                  disabled={restoringTrash !== null}
                  data-hover-hint="把配置与资产目录搬回原位，并重新登记为可选 Profile"
                  onClick={() => void restoreFromTrash(t.id)}
                  data-testid={"profile-trash-restore-" + t.id}
                >
                  {restoringTrash === t.id ? "恢复中…" : "恢复"}
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {restoreReceipt ? <p className="hint">{restoreReceipt}</p> : null}
      </section>

    </>
  );
}
