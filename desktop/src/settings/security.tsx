// 设置子页：security（从 SettingsPanel.tsx 按页拆出；通过共享状态视图 s 访问父组件状态，行为不变）。

import { SENSITIVE_TYPE_CHOICES, BLOCK_CATEGORY_CHOICES, PERMISSION_ITEMS, CardHead } from "./settingsShared";
import type { SensitiveBlockTerm, SensitiveDictType } from "../types";
import { PendingWritePanel } from "../shell/PendingWriteCard";
import type { SettingsPageState } from "./pagesProps";

export function SecurityPage({ s }: { s: SettingsPageState }) {
  const {
    facts,
    permissionBusy,
    permissionNote,
    blocked,
    rules,
    rulesText,
    setRulesText,
    rulesBusy,
    rulesNote,
    rulesError,
    sensitiveDict,
    dictEntries,
    setDictEntries,
    dictBlocklist,
    setDictBlocklist,
    dictBusy,
    dictNote,
    dictError,
    pendingKey,
    setPendingKey,
    refreshAdmission,
    refreshRules,
    refreshSensitiveDict,
    saveRules,
    saveSensitiveDict,
    restoreRules,
    changePermission,
    revokeAll,
    stopEngine,
  } = s;
  return (
    <>
      <section className="pane">
        <CardHead
          title="模型权限"
          status={
            facts
              ? facts.allowed
                ? "可以使用（已开启至少一类）"
                : "暂不能使用（三类都关着）"
              : "默认关闭"
          }
        >
          <button className="ghost" onClick={() => void revokeAll()} disabled={permissionBusy}>
            全部关闭
          </button>
        </CardHead>
        <p className="hint">
          这里只是“总开关”：哪一类没勾上，用这类模型的对话就发不出去。开关只管能不能用，
          不代表已经获得授权。地址只能告诉你模型在哪，<strong>不能</strong>证明它归谁所有；
          授权和数据去向需要你自己确认。
          位置不明的模型永远不会被放行。
        </p>

        {blocked ? (
          <div className="alert">
            权限变更未完成：未能确认旧引擎已停止（{blocked}）。为避免旧引擎继续按变更前的权限处理新输入，
            已<strong>暂停所有新的对话提交</strong>。
            <div className="actions">
              <button className="ghost" onClick={() => void stopEngine()} disabled={permissionBusy}>
                停止引擎，恢复使用
              </button>
              <button
                className="ghost"
                onClick={() => void refreshAdmission()}
                disabled={permissionBusy}
              >
                刷新状态
              </button>
            </div>
          </div>
        ) : null}

        {facts?.configurable
          ? PERMISSION_ITEMS.map((item) => (
              <label className="check" key={item.key}>
                <input
                  type="checkbox"
                  checked={facts.permissions[item.key]}
                  disabled={permissionBusy}
                  onChange={(e) => void changePermission(item.key, e.target.checked)}
                />
                <span>
                  <strong>{item.title}</strong>
                  <br />
                  {item.detail}
                </span>
              </label>
            ))
          : null}

        {permissionNote ? <p className="hint">{permissionNote}</p> : null}
        <p className="hint">
          勾选只表示“允许这类模型做普通任务”。案件材料、案件线索和其他禁入内容，无论开关怎么设都不能处理；
          这里写了什么也不等于你已获得授权，更不代表内容已经脱敏。
        </p>
      </section>

      <section className="pane">
        <CardHead
          title="红线与写作规则"
          status={
            rules
              ? rules.error
                ? "文件损坏，提交会被拒绝"
                : rules.loaded
                  ? "已加载 · " + String(rules.rules?.profile ?? "")
                  : "未加载（纯净底座）"
              : rulesError
                ? "读取失败"
                : "读取中…"
          }
        >
          <button className="ghost" onClick={() => void refreshRules()} disabled={rulesBusy}>
            重新读取
          </button>
          <button
            className="ghost"
            onClick={() => void restoreRules()}
            disabled={rulesBusy || !rules?.default_available || Boolean(rules?.default_blocked_reason)}
            data-testid="rules-restore-default"
            data-hover-hint={
              rules?.default_blocked_reason ?? "写入出厂行业规则包（会先备份现有文件）"
            }
          >
            恢复默认规则包
          </button>
        </CardHead>
        <p className="hint">
          这里放的是<strong>行业规则</strong>：算不能说的词、写作必须遵守的规矩、各场景的默认思考档，
          以及身份证号和手机号是拦下还是脱敏后放行。OmniDesk 本体不含任何行业内容——
          没有这份文件时就是一个干净底座。保存后下一轮提交立即生效，不用重启；旧文件会先备份。
        </p>
        {rules?.default_blocked_reason ? (
          <p className="hint" data-testid="rules-default-blocked">
            {rules.default_blocked_reason}
          </p>
        ) : null}
        {rules?.migration_warning ? (
          <p className="hint" data-testid="rules-migration-warning">
            {rules.migration_warning}
          </p>
        ) : null}
        {rulesError ? <div className="alert">规则资产：{rulesError}</div> : null}
        {/* OD-ARCH-088：旧版（v1）规则包没有场景 Skill 绑定。只提示、不改写文件；
            是否启用出厂绑定由用户显式点「恢复默认规则包」决定。 */}
        {rules?.loaded &&
        rules.rules &&
        Object.keys(rules.rules.skill_bindings ?? {}).length === 0 ? (
          <p
            className="hint"
            role="note"
            aria-label="当前规则包是旧版，未声明场景 Skill 绑定，因此场景技能不会预注入。模型仍可按需自行加载技能——这不代表技能不可用。"
            data-testid="rules-skill-bindings-missing"
          >
            当前规则包是旧版，未声明场景 Skill 绑定，因此场景技能不会预注入。
            模型仍可按需自行加载技能——这不等于技能不可用。
            出厂规则包包含场景 Skill 绑定；需要启用时点上方「恢复默认规则包」（会先备份现有文件）。
          </p>
        ) : null}
        {rules ? (
          <div className="status-card">
            <div className="status-row">
              <span className="k">文件</span>
              <span className="v mono">{rules.path}</span>
            </div>
            <div className="status-row">
              <span className="k">指纹</span>
              <span className="v mono">
                {rules.content_sha256 ? rules.content_sha256.slice(0, 16) + "…" : "—"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">红线词</span>
              <span className="v">
                {rules.rules ? String(rules.rules.global.redline_keywords.length) + " 个" : "—"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">写作铁律</span>
              <span className="v">
                {rules.rules ? String(rules.rules.global.writing_rules.length) + " 条" : "—"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">隐私处理</span>
              <span className="v">
                {rules.rules
                  ? "身份证：" +
                    (rules.rules.global.privacy.id_card === "mask" ? "自动脱敏" : "拒绝") +
                    " / 手机号：" +
                    (rules.rules.global.privacy.phone === "mask" ? "自动脱敏" : "拒绝")
                  : "—"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">场景</span>
              <span className="v">
                {rules.rules && Object.keys(rules.rules.scenes).length > 0
                  ? Object.entries(rules.rules.scenes)
                      .map(([key, scene]) => key + "（" + scene.thinking + "）")
                      .join(" / ")
                  : "—"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">Skill 绑定</span>
              <span className="v">
                {rules.rules?.skill_bindings && Object.keys(rules.rules.skill_bindings).length > 0
                  ? Object.entries(rules.rules.skill_bindings)
                      .map(([key, b]) => key + "（" + (b.skills.join(", ") || "无") + "）")
                      .join(" / ")
                  : "—"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">Agent</span>
              <span className="v">
                {rules.rules?.agents && Object.keys(rules.rules.agents).length > 0
                  ? Object.entries(rules.rules.agents)
                      .map(([key, agent]) => agent.label || key)
                      .join(" / ")
                  : "—"}
              </span>
            </div>
          </div>
        ) : null}


        <div className="field">
          <label className="field-label">规则内容（JSON）</label>
          <textarea
            className="text-input mono"
            rows={18}
            spellCheck={false}
            value={rulesText}
            onChange={(e) => setRulesText(e.target.value)}
            placeholder={"当前没有规则文件。点上方「恢复默认规则包」可写入一套出厂规则。"}
          />
        </div>
        <div className="actions">
          <button
            className="primary"
            onClick={() => void saveRules()}
            disabled={
              rulesBusy ||
              rulesText.trim().length === 0 ||
              Boolean(rules?.default_blocked_reason)
            }
            data-hover-hint={
              rules?.default_blocked_reason ??
              "校验通过后写入当前 Profile 的 rules.json，旧文件先备份"
            }
            data-testid="rules-save"
          >
            {rulesBusy ? "校验并保存中…" : "校验并保存"}
          </button>
        </div>
        {rulesNote ? <p className="hint">{rulesNote}</p> : null}

        {/* ===== 出站敏感词典与阻断词（OD-MASK-160e）=====
            与规则包分开：这是应用级文件，不随 Profile 切换；保存后下一轮提交生效。 */}
        <div className="binding-block sensitive-dict" data-testid="sensitive-dict-editor">
          <div className="binding-head">
            <span className="binding-title">敏感词典与阻断词</span>
            <span className="sub">
              {sensitiveDict
                ? `${dictEntries.length} 个实体 · ${dictBlocklist.length} 个阻断词`
                : "读取中…"}
            </span>
          </div>
          <p className="hint">
            出站时实体换成自然掩码（人名「林**」、机构「芭某公司」），回程按会话映射还原；
            阻断词命中则整条拒绝，不触达模型。
          </p>
          {sensitiveDict?.error ? (
            <div className="alert">敏感词典：{sensitiveDict.error}</div>
          ) : null}

          <div className="dict-group">
            <div className="binding-row-main">
              <span className="binding-scene">敏感实体</span>
              <span className="sub">同一会话同一实体复用同一掩码</span>
            </div>
            <div className="binding-rows">
              {dictEntries.map((entry, index) => (
                <div
                  className="binding-row dict-row"
                  key={`entry-${index}`}
                  data-testid={`sensitive-dict-entry-${index}`}
                >
                  <select
                    className="text-input"
                    value={entry.type}
                    aria-label="实体类型"
                    disabled={dictBusy}
                    onChange={(e) =>
                      setDictEntries((prev) =>
                        prev.map((item, at) =>
                          at === index
                            ? { ...item, type: e.target.value as SensitiveDictType }
                            : item,
                        ),
                      )
                    }
                  >
                    {SENSITIVE_TYPE_CHOICES.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                  <input
                    className="text-input"
                    value={entry.value}
                    placeholder="原文，如 芭莎公司"
                    spellCheck={false}
                    disabled={dictBusy}
                    data-testid={`sensitive-dict-value-${index}`}
                    onChange={(e) =>
                      setDictEntries((prev) =>
                        prev.map((item, at) =>
                          at === index ? { ...item, value: e.target.value } : item,
                        ),
                      )
                    }
                  />
                  <input
                    className="text-input"
                    value={entry.aliases}
                    placeholder="别名，逗号分隔"
                    spellCheck={false}
                    disabled={dictBusy}
                    data-testid={`sensitive-dict-aliases-${index}`}
                    onChange={(e) =>
                      setDictEntries((prev) =>
                        prev.map((item, at) =>
                          at === index ? { ...item, aliases: e.target.value } : item,
                        ),
                      )
                    }
                  />
                  <button
                    type="button"
                    className="ghost"
                    disabled={dictBusy}
                    aria-label="移除实体"
                    onClick={() =>
                      setDictEntries((prev) => prev.filter((_item, at) => at !== index))
                    }
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
            <div className="actions">
              <button
                type="button"
                className="ghost"
                disabled={dictBusy}
                data-testid="sensitive-dict-add-entry"
                onClick={() =>
                  setDictEntries((prev) => [
                    ...prev,
                    { type: "PERSON", value: "", aliases: "" },
                  ])
                }
              >
                添加实体
              </button>
            </div>
          </div>

          <div className="dict-group">
            <div className="binding-row-main">
              <span className="binding-scene">阻断词</span>
              <span className="sub">命中即拒绝整条提交，不回显命中词</span>
            </div>
            <div className="binding-rows">
              {dictBlocklist.map((term, index) => (
                <div
                  className="binding-row dict-row dict-row-block"
                  key={`block-${index}`}
                  data-testid={`sensitive-block-${index}`}
                >
                  <input
                    className="text-input"
                    value={term.term}
                    placeholder="阻断词（只放自己维护的词）"
                    spellCheck={false}
                    disabled={dictBusy}
                    onChange={(e) =>
                      setDictBlocklist((prev) =>
                        prev.map((item, at) =>
                          at === index ? { ...item, term: e.target.value } : item,
                        ),
                      )
                    }
                  />
                  <select
                    className="text-input"
                    value={term.category}
                    aria-label="阻断类别"
                    disabled={dictBusy}
                    onChange={(e) =>
                      setDictBlocklist((prev) =>
                        prev.map((item, at) =>
                          at === index
                            ? {
                                ...item,
                                category: e.target.value as SensitiveBlockTerm["category"],
                              }
                            : item,
                        ),
                      )
                    }
                  >
                    {BLOCK_CATEGORY_CHOICES.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="ghost"
                    disabled={dictBusy}
                    aria-label="移除阻断词"
                    onClick={() =>
                      setDictBlocklist((prev) => prev.filter((_item, at) => at !== index))
                    }
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
            <div className="actions">
              <button
                type="button"
                className="ghost"
                disabled={dictBusy}
                data-testid="sensitive-dict-add-block"
                onClick={() =>
                  setDictBlocklist((prev) => [...prev, { term: "", category: "custom" }])
                }
              >
                添加阻断词
              </button>
            </div>
          </div>

          <div className="actions">
            <button
              className="primary"
              onClick={() => void saveSensitiveDict()}
              disabled={dictBusy}
              data-testid="sensitive-dict-save"
              data-hover-hint="校验通过后原子写回；旧文件先备份"
            >
              {dictBusy ? "保存中…" : "保存词典"}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => void refreshSensitiveDict()}
              disabled={dictBusy}
            >
              重新读取
            </button>
          </div>
          {dictNote ? <p className="hint">{dictNote}</p> : null}
          {dictError ? <div className="alert">{dictError}</div> : null}
        </div>
      </section>

            <section className="pane">
              <CardHead title="待确认写入" status="24 小时有效" />
              <p className="hint">
                待确认写入记录含模型建议写入的正文，确认后才落盘，24 小时后自动失效。
              </p>
          <div className="actions">
            <button className="ghost" onClick={() => setPendingKey((n) => n + 1)}>
              刷新待确认写入
            </button>
          </div>
          <div className="pending-list">
            <PendingWritePanel refreshKey={pendingKey} />
          </div>

            </section>
    </>
  );
}
