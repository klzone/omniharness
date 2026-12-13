// 设置子页：model（从 SettingsPanel.tsx 按页拆出；通过共享状态视图 s 访问父组件状态，行为不变）。

import { MODEL_EFFORT_LEVELS, CATEGORY_LABEL, API_CHOICES, EFFORT_CHOICES, PROBE_LABEL, KEY_SOURCE_LABEL, CardHead } from "./settingsShared";
import type { SettingsPageState } from "./pagesProps";

export function ModelPage({ s }: { s: SettingsPageState }) {
  const {
    facts,
    factsError,
    factsLoading,
    permissionBusy,
    view,
    form,
    setForm,
    editing,
    setEditing,
    apiKey,
    setApiKey,
    modelBusy,
    modelNote,
    modelError,
    probe,
    setProbe,
    probeBusy,
    probeError,
    setProbeError,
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
    refreshAdmission,
    refreshModel,
    current,
    refreshCategories,
    saveCategory,
    addCategory,
    removeCategory,
    initCategoryFolders,
    saveModel,
    probeConnection,
    probeAdvice,
    keyOk,
    updateCurrent,
    updateModel,
    addModel,
    removeModel,
    addProvider,
    removeProvider,
    applyProbeModels,
    keyStatus,
    savedOverlay,
  } = s;
  return (
    <>
      <section className="pane">
        <CardHead
          title="模型与端点"
          status={
            facts
              ? facts.provider +
                " / " +
                facts.model +
                " · " +
                (CATEGORY_LABEL[facts.category] ?? facts.category)
              : factsLoading
                ? "正在读取端点信息…"
                : factsError
                  ? "端点信息读取失败"
                  : "尚未配置端点"
          }
        >
          <button
            className="ghost"
            onClick={() => void refreshAdmission()}
            disabled={permissionBusy || factsLoading}
          >
            刷新端点信息
          </button>
        </CardHead>

        {!facts && !factsError && !view?.settings ? (
          <div className="alert">
            还没有配置模型端点。在下面填入服务商地址、模型名与密钥，保存后即可使用。
          </div>
        ) : null}

        {modelError ? <div className="alert">模型配置：{modelError}</div> : null}
        {view && !view.ok ? (
          <div className="alert">
            配置文件读取失败，下面显示的是无法加载的状态：{view.error}
            <br />
            原文件未被修改（{view.config_path}）。重新填写并保存才会覆盖它。
          </div>
        ) : null}

        <div className="provider-split">
          <div className="provider-list" data-testid="provider-list">
            <div className="provider-list-head">
              <span>提供商</span>
              <button className="ghost small" onClick={addProvider} disabled={modelBusy}>
                新增
              </button>
            </div>
            {form.providers.length === 0 ? (
              <p className="hint">还没有提供商。点“新增”建一个。</p>
            ) : null}
            {form.providers.map((p, index) => (
              <button
                key={index}
                className={"provider-item" + (index === editing ? " active" : "")}
                onClick={() => {
                  setEditing(index);
                  setApiKey("");
                  setProbe(null);
                  setProbeError(null);
                }}
              >
                <span className="name">{p.display_name.trim() || p.provider || "未命名"}</span>
                <span className="sub mono">{p.provider || "缺标识"}</span>
                <span className="sub">
                  {keyOk(p.api_key_ref) ? "密钥已配置" : "密钥未配置"}
                  {form.default.provider === p.provider ? " · 默认" : ""}
                </span>
              </button>
            ))}
          </div>

          <div className="provider-editor">
            {!current ? (
              <p className="hint">选择左侧的提供商来编辑，或点“新增”。</p>
            ) : (
              <>
                <div className="field">
                  <label className="field-label">服务商标识（provider，也是配置里的键名）</label>
                  <input
                    className="text-input"
                    value={current.provider}
                    spellCheck={false}
                    placeholder="例如 deepseek"
                    onChange={(e) => updateCurrent({ provider: e.target.value })}
                  />
                </div>

                <div className="field">
                  <label className="field-label">显示名称（你自己看的名字）</label>
                  <input
                    className="text-input"
                    value={current.display_name}
                    spellCheck={false}
                    placeholder="例如 DeepSeek 官方"
                    onChange={(e) => updateCurrent({ display_name: e.target.value })}
                  />
                </div>

                <div className="field">
                  <label className="field-label">接口地址（base_url，必须是 http/https 绝对地址）</label>
                  <input
                    className="text-input mono"
                    value={current.base_url}
                    spellCheck={false}
                    placeholder="https://api.example.com/v1"
                    onChange={(e) => updateCurrent({ base_url: e.target.value })}
                  />
                  <p className="hint">
                    不接受把密钥写进地址（user:pass@ 或 URL 查询串）；密钥请填在下面的输入框。
                    Agent Plan 套餐用 https://ark.cn-beijing.volces.com/api/plan/v3；普通按量方舟用 /api/v3，两者不要混用。
                  </p>
                </div>

                <div className="field">
                  <label className="field-label">接口协议</label>
                  <select
                    className="text-input"
                    value={current.api}
                    onChange={(e) => updateCurrent({ api: e.target.value })}
                  >
                    {API_CHOICES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label className="field-label">思考等级（可选）</label>
                  <select
                    className="text-input"
                    value={current.reasoning_effort ?? "default"}
                    onChange={(e) => updateCurrent({ reasoning_effort: e.target.value })}
                  >
                    {EFFORT_CHOICES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label className="field-label">思考模式（支持 thinking 参数的端点）</label>
                  <select
                    className="text-input"
                    value={current.thinking_mode ?? "auto"}
                    onChange={(e) => updateCurrent({ thinking_mode: e.target.value })}
                  >
                    <option value="auto">跟随模型默认</option>
                    <option value="disabled">关闭思考（请求带 thinking: disabled）</option>
                  </select>
                  <p className="hint">
                    关闭后该提供商的模型会写入 compat.thinkingFormat=deepseek，请求带 thinking: disabled；
                    火山方舟 deepseek 实测支持。普通聊天会更快，规划类任务请保留默认。
                  </p>
                </div>

                <div className="field">
                  <label className="field-label">模型（id 发给端点；名称只影响显示）</label>
                  <div className="model-list">
                    {current.models.map((m, index) => {
                      const efforts = m.reasoningEfforts ?? {};
                      const toggleEffort = (level: string) => {
                        const next: Record<string, string> = { ...efforts };
                        if (next[level]) delete next[level];
                        else next[level] = level === "off" ? "none" : level;
                        updateModel(index, {
                          reasoningEfforts:
                            Object.keys(next).length > 0 ? next : null,
                        });
                      };
                      return (
                      <>
                      <div className="model-row" key={index}>
                        <input
                          className="text-input mono"
                          value={m.id}
                          spellCheck={false}
                          placeholder="模型 id，例如 deepseek-v4.1-flash"
                          onChange={(e) => updateModel(index, { id: e.target.value })}
                        />
                        <input
                          className="text-input"
                          value={m.name}
                          spellCheck={false}
                          placeholder="显示名称（可留空）"
                          onChange={(e) => updateModel(index, { name: e.target.value })}
                        />
                        <input
                          className="text-input mono"
                          type="number"
                          min={1}
                          value={m.contextWindow ?? ""}
                          placeholder="上下文窗口"
                          data-hover-hint="上下文窗口（token）。只写配置声明，端点是否真支持需另行核实。"
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            const parsed = raw === "" ? null : Number(raw);
                            updateModel(index, {
                              contextWindow:
                                parsed !== null && Number.isFinite(parsed) && parsed > 0
                                  ? Math.floor(parsed)
                                  : null,
                            });
                          }}
                        />
                        <button
                          className="ghost small"
                          onClick={() => removeModel(index)}
                          disabled={current.models.length <= 1}
                          data-hover-hint={current.models.length <= 1 ? "至少保留一个模型" : "删除这个模型"}
                        >
                          删除
                        </button>
                      </div>
                      <div className="model-efforts" key={index + "-efforts"}>
                        <span className="field-label">思考档位</span>
                        {MODEL_EFFORT_LEVELS.map((lv) => {
                          const on = Object.prototype.hasOwnProperty.call(efforts, lv.key);
                          return (
                            <button
                              key={lv.key}
                              className={"ghost small" + (on ? " effort-on" : "")}
                              data-testid={"model-effort-" + lv.key}
                              data-hover-hint={
                                on
                                  ? "已声明给 DSH（off 取值 none，其余同名）；再点一次取消"
                                  : "声明该档位；模型不支持时真实调用会报错，取消即可"
                              }
                              onClick={() => toggleEffort(lv.key)}
                            >
                              {on ? "✓ " + lv.label : lv.label}
                            </button>
                          );
                        })}
                      </div>
                      </>
                      );
                    })}
                  </div>
                  <div className="actions">
                    <button className="ghost small" onClick={addModel}>
                      添加模型
                    </button>
                    {probe && probe.ok && probe.models.length > 0 ? (
                      <button
                        className="ghost small"
                        onClick={() => applyProbeModels()}
                        data-hover-hint="用端点返回的模型列表替换当前列表，并保留同名模型已填的窗口值"
                      >
                        用端点返回的 {probe.models.length} 个模型覆盖列表
                      </button>
                    ) : null}
                  </div>
                  <p className="hint">
                    模型 id 必须是套餐支持的标识：Agent Plan 实测可用 deepseek-v4.1-flash、deepseek-v4.1-flash-economy、
                    deepseek-v4-pro、kimi-k2.8-preview；普通方舟则填接入点 ID（ep-…）或自己的模型名，glm 不在 Agent Plan 里。
                  </p>
                  <p className="hint">
                    上下文窗口写成 1048576 即 1M。这是给 DSH 的容量声明，不会让端点凭空变长；
                    端点实际不支持时会报错，请按服务商真实能力填写。
                  </p>
                </div>

                <div className="field">
                  <label className="field-label">凭据名（DSH 配置里的 apiKeyEnv，非机密）</label>
                  <input
                    className="text-input mono"
                    value={current.api_key_ref}
                    spellCheck={false}
                    placeholder="例如 DEEPSEEK_API_KEY"
                    onChange={(e) => updateCurrent({ api_key_ref: e.target.value })}
                  />
                  <p className="hint">
                    DSH 的模型配置只存这个引用名，真正的密钥由 DSH 凭据服务保管。每个提供商必须用不同的引用名。
                  </p>
                </div>

                <div className="field">
                  <label className="field-label">API Key（只写不读；保存后输入框立即清空）</label>
                  <input
                    className="text-input mono"
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    spellCheck={false}
                    placeholder={keyStatus?.configured ? "已配置（留空表示不改动现有密钥）" : "尚未配置"}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                  <div className="status-row">
                    <span className="k">凭据状态</span>
                    <span className="v">
                      {keyStatus
                        ? keyStatus.configured
                          ? "已配置" +
                            (keyStatus.source ? "（来源：" + keyStatus.source + "）" : "") +
                            (keyStatus.writable ? "，可在此改写" : "，当前来源不可写")
                          : "尚未配置"
                        : view?.key_error
                          ? "无法读取凭据状态（不影响其它设置）"
                          : view
                            ? "尚未配置"
                            : "读取中…"}
                    </span>
                  </div>
                </div>

                <div className="field">
                  <label className="field-label">设为默认路由</label>
                  <div className="type-row">
                    <select
                      className="text-input"
                      value={form.default.model}
                      onChange={(e) => {
                        if (e.target.value) {
                          setForm({ ...form, default: { provider: current.provider, model: e.target.value } });
                        }
                      }}
                    >
                      <option value="">选一个模型作为默认…</option>
                      {form.default.provider === current.provider
                        ? null
                        : <option value="">（当前默认在其它提供商）</option>}
                      {current.models
                        .filter((m) => m.id.trim().length > 0)
                        .map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name.trim() || m.id}
                          </option>
                        ))}
                    </select>
                    <button
                      className="ghost"
                      onClick={() =>
                        setForm({
                          ...form,
                          default: {
                            provider: current.provider,
                            model: form.default.provider === current.provider ? form.default.model : "",
                          },
                        })
                      }
                      disabled={form.default.provider === current.provider}
                    >
                      设为默认
                    </button>
                  </div>
                  <p className="hint">
                    默认路由指 {form.default.provider || "（未设置）"} / {form.default.model || "（未设置）"}。
                  </p>
                </div>

                <div className="actions">
                  <button className="ghost" onClick={removeProvider} disabled={modelBusy}>
                    删除这个提供商
                  </button>
                </div>
                <p className="hint">
                  删除只移除这里的配置，不会删掉 DSH 凭据服务里已保存的密钥。
                  {form.providers.length <= 1 ? " 删掉最后一个提供商后就没有可用路由了。" : ""}
                </p>
              </>
            )}
          </div>
        </div>
        <div className="actions">
          <button className="primary" onClick={() => void saveModel()} disabled={modelBusy}>
            {modelBusy ? "保存中…" : "保存模型配置"}
          </button>
          <button
            className="ghost"
            onClick={() => void probeConnection()}
            disabled={probeBusy || modelBusy || !current || current.base_url.trim().length === 0}
            data-hover-hint="用当前填写的地址与协议，让 DSH 实际请求一次端点"
          >
            {probeBusy ? "测试中…" : "测试连接"}
          </button>
          <button className="ghost" onClick={() => void refreshModel()} disabled={modelBusy}>
            重新读取
          </button>
        </div>
        {probeError ? <div className="alert">测试没有完成：{probeError}</div> : null}
        {probe ? (
          <div className={probe.ok ? "status-card" : "alert"}>
            <div className="status-row">
              <span className="k">{probe.ok ? "连接结果" : "连接失败"}</span>
              <span className="v">
                {/* 成功时 message 本身已经是「连接成功…」，不再重复前缀。 */}
                {probe.ok
                  ? probe.message
                  : (PROBE_LABEL[probe.classification] ?? probe.classification) + " —— " + probe.message}
              </span>
            </div>
            {probeAdvice ? (
              <div className="status-row">
                <span className="k">下一步</span>
                <span className="v">{probeAdvice.text}</span>
              </div>
            ) : null}
            <div className="status-row">
              <span className="k">说明</span>
              <span className="v">{probe.note}没有保存任何设置。</span>
            </div>
            <div className="status-row">
              <span className="k">本次密钥</span>
              <span className="v">
                {KEY_SOURCE_LABEL[probe.key_source ?? "none"] ?? "未知来源"}
                {probe.provider_route ? `（路由 ${probe.provider_route}）` : ""}
              </span>
            </div>
            {probe.route_mismatch ? (
              <div className="status-row">
                <span className="k">注意</span>
                <span className="v">
                  表单里的地址或协议与该提供商的已保存路由不一致，因此没有沿用它的已存密钥。
                </span>
              </div>
            ) : null}
            {probe.builtin_catalog ? (
              <div className="status-row">
                <span className="k">注意</span>
                <span className="v">
                  该提供商名命中 DSH 内置目录，返回的是内置模型表，未发起真实网络请求；这不能作为连通性证明。
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
        {modelNote ? <p className="hint">{modelNote}</p> : null}
        <p className="hint">
          保存会写入两个<strong>非机密</strong>文件（模型配置与 DSH 补丁），并停掉当前引擎；
          下次任务按新路由启动。密钥只交给 DSH 凭据服务，不进入这两个文件、日志或界面回显。
        </p>
        {view ? (
          <div className="status-card">
            <div className="status-row">
              <span className="k">模型配置</span>
              <span className="v mono">{view.config_path}</span>
            </div>
            <div className="status-row">
              <span className="k">DSH 补丁</span>
              <span className="v mono">
                {view.overlay_path}
                {savedOverlay ? "（已存在）" : "（尚未写入）"}
              </span>
            </div>
          </div>
        ) : null}

        {factsError ? (
          <div className="alert">
            无法读取端点：{factsError}
            {facts ? "（下面仍是上一次读到的结果，可点「刷新端点信息」重试）" : ""}
          </div>
        ) : null}
        {facts && !facts.configurable ? (
          <div className="alert">
            当前端点位置无法确认，宿主会一律拒绝此类端点。请改成明确的 http/https 地址后保存。
          </div>
        ) : null}
        {facts ? (
          <div className="status-card">
            <div className="status-row">
              <span className="k">当前路由</span>
              <span className="v mono">
                {facts.provider} / {facts.model}
              </span>
            </div>
            <div className="status-row">
              <span className="k">端点</span>
              <span className="v mono">{facts.endpoint ?? "无法解析"}</span>
            </div>
            <div className="status-row">
              <span className="k">类别</span>
              <span className="v">
                {CATEGORY_LABEL[facts.category] ?? facts.category}
                {facts.leaves_device === true
                  ? "（内容会发往本机以外的地址）"
                  : facts.leaves_device === false
                    ? "（仅本机回环）"
                    : "（是否离开本机/组织无法确认）"}
              </span>
            </div>
            <div className="status-row">
              <span className="k">判定依据</span>
              <span className="v">{facts.category_reason}</span>
            </div>
            <div className="status-row">
              <span className="k">当前判定</span>
              <span className="v">{facts.allowed ? "允许提交" : "拒绝提交"}</span>
            </div>
          </div>
        ) : null}
      </section>

      <section className="pane">
        <CardHead
          title="对话分类"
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
          首页输入框左边的胶囊就是这里的分类。选一个只改变这段本机对话归到哪一类，
          不改模型、不改路由，也不移动任何已有文件。声明里隐藏了某个场景时，对应的内置分类不再出现。
          <strong>这份分类表属于当前 Profile：</strong>切到基础标准只剩「未分类」，
          切回专业 Profile 时你的改名与新增分类会原样恢复（切走时自动回存到该 Profile）。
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
                      placeholder="例如 工作记录"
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
                      Obsidian vault 绝对路径（可选；与左边二选一，填了以 vault 为准）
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

        <div className="status-card">
          <p className="hint">
            新增分类只进归类下拉与归档映射，不会自动出现在 Dock；三个业务场景入口仍由下面的声明决定。
          </p>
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
        </div>
        <p className="hint">
          目录规则：成果子文件夹只能落在成果根内，vault 用绝对路径且不能是应用数据目录；
          越界会被拒绝并在这里显示原因。「初始化目录骨架」只建缺失目录，已有目录与文件原样保留。
        </p>

        <CardHead
          title="入口声明"
          status="决定 Dock 显示哪些场景"
        />
        <p className="hint">
          声明只管界面显示哪些入口、叫什么名字，不影响分类标签本身与内部场景键。
        </p>
      </section>

    </>
  );
}
