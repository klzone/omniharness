// 设置子页：技能与插件（从原 profile.tsx 精简，只保留场景 Skill 绑定、自定义 Skill 目录与插件开关；
// 场景声明 YAML 与 Profile 资产巡检已下沉至「高级与诊断」页）。

import { useState } from "react";
import { openExternalUrl, shell } from "../api";
import {
  sceneLabel,
  BINDING_SCENES,
  MAX_BINDINGS_PER_SCENE,
  BINDING_SCENE_HINTS,
  SkillScopeSummary,
  SkillRow,
  CardHead,
} from "./settingsShared";
import type { SettingsPageState } from "./pagesProps";

export function ProfilePage({ s }: { s: SettingsPageState }) {
  const [anysearchBusy, setAnysearchBusy] = useState(false);
  const [anysearchNote, setAnysearchNote] = useState<string | null>(null);
  const [anysearchError, setAnysearchError] = useState<string | null>(null);

  async function installAnysearch() {
    setAnysearchBusy(true);
    setAnysearchNote(null);
    setAnysearchError(null);
    try {
      const receipt = await shell.capabilityInstallAnysearch();
      setAnysearchNote(receipt.note);
      await refreshCaps();
    } catch (e) {
      setAnysearchError(e instanceof Error ? e.message : String(e));
    } finally {
      setAnysearchBusy(false);
    }
  }

  async function openAnysearchReleases() {
    try {
      await openExternalUrl(
        caps?.anysearch.releases_url ??
          "https://github.com/anysearch-ai/anysearch-skill/releases",
      );
    } catch (e) {
      setAnysearchError(e instanceof Error ? e.message : String(e));
    }
  }

  const {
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
    refreshCaps,
    togglePlugin,
    openSkillsDir,
    toggleBinding,
    saveBindings,
    openSkillSource,
    scaffoldSkill,
  } = s;

  return (
    <>
      <section className="pane">
        <CardHead
          title="场景 Skill 绑定"
          status={declStandard ? "基础标准（只读）" : "按场景预注入"}
        />
        {declStandard ? (
          <p className="hint">
            当前为基础标准 Profile，不绑定专属场景 Skill；切换到专业或自建 Profile 后可按场景勾选预注入 Skill。
          </p>
        ) : (
          <div className="binding-block" data-testid="skill-binding-editor">
            <div className="binding-head">
              <span className="binding-title">场景 Skill 绑定</span>
              <span className="sub">
                勾选即预注入；不勾表示该场景只靠模型按需加载。每场景最多 {MAX_BINDINGS_PER_SCENE} 个。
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

            <div className="binding-source" data-testid="skill-source-block">
              <div className="binding-row-main">
                <span className="binding-scene">自定义 Skill 目录</span>
                <span className="sub">
                  {(rules?.local_skills ?? []).length > 0
                    ? `已有 ${(rules?.local_skills ?? []).length} 个：${(rules?.local_skills ?? []).join("、")}`
                    : "放进本目录的 Skill 优先于内置副本。"}
                </span>
              </div>
              <div className="binding-source-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void openSkillSource()}
                  disabled={skillSourceBusy}
                  data-testid="skill-source-open"
                  data-hover-hint="打开当前 Profile 的 Skill 目录（首次打开时自动创建）"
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
        )}
      </section>

      <section className="pane">
        <CardHead
          title="技能与插件清单"
          status={
            caps
              ? `${caps.skills.length} 个 Skill · ${caps.plugins.filter((p) => p.enabled).length} 个启用插件`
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
          Skill 可直接编辑，插件开关修改后<strong>重启应用</strong>生效。
        </p>
        <div className="status-card" data-testid="anysearch-install">
          <div className="status-row">
            <span className="k">AnySearch 联网检索</span>
            <span className="v" data-testid="anysearch-status">
              {caps
                ? caps.anysearch.installed
                  ? `已安装${caps.anysearch.version ? ` · v${caps.anysearch.version}` : ""}`
                  : "未安装"
                : capsError
                  ? "读取失败"
                  : "读取中…"}
            </span>
          </div>
          {caps?.anysearch.installed && caps.anysearch.path ? (
            <div className="status-row">
              <span className="k">安装位置</span>
              <span className="v mono">{caps.anysearch.path}</span>
            </div>
          ) : null}
          <div className="actions">
            <button
              type="button"
              className="primary"
              onClick={() => void installAnysearch()}
              disabled={anysearchBusy}
              data-testid="anysearch-install-button"
              data-hover-hint="从 GitHub 固定版本 v2.1.0 下载 AnySearch Skill 到本机技能目录，保留已有 .env"
            >
              {anysearchBusy
                ? "安装中…"
                : caps?.anysearch.installed
                  ? "重新安装"
                  : "一键安装 AnySearch Skill"}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => void openAnysearchReleases()}
              data-testid="anysearch-releases-link"
            >
              打开项目页
            </button>
          </div>
          {anysearchError ? (
            <div className="alert" role="alert" data-testid="anysearch-error">
              {anysearchError}
            </div>
          ) : null}
          {anysearchNote ? (
            <p className="hint" role="status" data-testid="anysearch-note">
              {anysearchNote}
            </p>
          ) : null}
        </div>
        {capsError ? <div className="alert">能力清单：{capsError}</div> : null}
        {capsNote ? <p className="hint">{capsNote}</p> : null}
        {caps?.notes.length ? <div className="alert">{caps.notes.join("；")}</div> : null}
        {caps?.missing_bindings.length ? (
          <div className="alert" data-testid="skill-missing-bindings">
            这些绑定找不到对应的 SKILL.md，因此注入不到内容：
            {caps.missing_bindings.map((m) => sceneLabel(m.scene) + " → " + m.skill).join("；")}。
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
            {caps?.skills.filter((sk) => sk.bindings.some((b) => b.effective)).length ? (
              <div className="skill-group" data-testid="skill-group-preinjected">
                <div className="skill-group-head">
                  <span>本 Profile 预注入</span>
                  <span className="sub">
                    {caps.skills.filter((sk) => sk.bindings.some((b) => b.effective)).length}
                  </span>
                </div>
                {caps.skills
                  .filter((sk) => sk.bindings.some((b) => b.effective))
                  .map((sk) => (
                    <SkillRow key={sk.path} skill={sk} />
                  ))}
              </div>
            ) : null}
            {caps ? (
              <div className="skill-group" data-testid="skill-group-ondemand">
                <div className="skill-group-head">
                  <span>可被模型按需加载</span>
                  <span className="sub">
                    {caps.skills.filter((sk) => !sk.bindings.some((b) => b.effective)).length}
                  </span>
                </div>
                {caps.skills.filter((sk) => !sk.bindings.some((b) => b.effective)).length === 0 ? (
                  <p className="hint">没有未绑定的 Skill。</p>
                ) : null}
                {caps.skills
                  .filter((sk) => !sk.bindings.some((b) => b.effective))
                  .map((sk) => (
                    <SkillRow key={sk.path} skill={sk} />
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
                    {!p.installed ? <span className="sub"> · 未安装，暂不能启用</span> : null}
                    <br />
                    <span className="sub">
                      {p.enabled ? "下次启动会加载" : "已停用（依赖记录保留）"}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
