# OmniDesk 架构决策记录

> 这里只登记已确定的决策及仍待裁决的冲突；候选方案、实施状态与审查结论分别记录在 PLANS.md、STATUS.md、REVIEW.md。


## 已确定

### D-111（2026-11-22，0.2.48）：Windows 进程收尾与插件命令依赖回滚

**状态：** 已实施（`dsh_settings.rs`、`lib.rs` 的窗口关闭收尾、`runtime-prune-packages.sh`）。Windows 实机未验证。
**决策：** ①设置服务 kill 在 Windows 改 `taskkill /T /F`；②窗口关闭即停设置服务并调用孤儿 DSH node 清扫；③`dsh plugin` 命令依赖 `dsh-plugin-manager`/`dsh-plugin-detail`，二者不得进入剪枝名单，只保留移除 plugin-market。
**复审触发：** Windows 再次出现残留 node 或插件安装失败时，检查 DSH 0.2.2 的 plugin 子命令依赖是否变化。

### D-110（2026-11-22，OD-SLIM-022 策略 B）：运行时按 0.2.1 下限做二次精简

**状态：** 已实施（\`scripts/runtime-prune-packages.sh\`、三份 \`samples/profiles/*.profile.patch.yml\`、\`VERSION 0.2.47\`）。实机功能验证由用户次日完成。

**决策：**
1. 以 0.2.1 已含功能为下限，但用户明确批准策略 B：连同 0.2.1 的 subagent、DSH schedule、office 工具与 LibreOffice kits 一起移出，换取安装包体积。
2. 移出清单：\`libreoffice-kit-*\`、\`dsh-office-kit\`、\`dsh-tool-office\`、\`dsh-skill-office\`、subagent 全家、AgentTeam 全家、\`dsh-schedule\`/\`dsh-tool-schedule\`、\`dsh-plugin-manager\`/\`dsh-plugin-market\`、CUA/computer-use、会话导入、推荐卡片、terminal-panel、action-cards、plugin-detail、mcp-manager；profile patch 同步删除对应启用条目。
3. 仍保留：agent loop、LLM 与模型目录、session/credentials/settings API、bash/pwsh 工具、fs 工具、skill 文件系统、web-frontend、directory-picker-native、cost-meter。

**证据：** 本机 \`prepare-runtime-assets.sh\` 后 \`runtime/dsh-runtime\` 由 1.4 GB 降到 315 MB；用剪枝后运行目录 + 新 seed 实跑 \`dsh --profile web --port 0 --no-open\` 能打印 \`dsh web: http://127.0.0.1:…\`（缺失插件只是告警，不阻断启动）。

**残余风险：** DSH Web UI 的插件管理页、office 工具、子代理与 DSH 调度不可用；依赖这些插件的 DSH 设置项会显示导入失败告警。OmniDesk 自有的写作导出（系统 soffice）、阅读抽取（Python）、任务调度（Rust scheduler）不受影响。

**回滚：** 从 \`/tmp/omnidesk-prune-022b\` 移回被剪包，并恢复 profile patch 与旧版 prune 脚本。


### D-109（2026-11-20，DSH 运行时升级）：核心从 0.2.1-rc.5 升到 0.2.2-rc.5

**状态：** 已实施（`runtime/RUNTIME.lock`、`runtime/dsh-runtime.package.json`、`runtime/dsh-runtime.package-lock.json`、`desktop/src-tauri/src/platform.rs`、README/脚本/发布说明的 Node 文案）。真实模型任务与 golden_tasks 由用户实机验证。

**决策：**
1. 运行时锁定 `@deepseek-ai/dsh 0.2.2-rc.5`（tag `dsh-v0.2.2-rc.5`，commit `9c2670d3bce5275e0d1610272958121af87787bb`），DSH 依赖树由 `runtime/dsh-runtime.package-lock.json`（744 个包）固定，bootstrap 用 `npm ci`。
2. `@deepseek-ai/dsh` 0.2.2 自带 `engines.node >= 24.9.0`，应用侧 Node 最低版本从「主版本 ≥ 22」改为「主/次版本 ≥ 24.9」，并同步 README、发布说明、`build-portable-package.sh`、`bootstrap-runtime.sh`、开发脚本注释与接口审计文档。代价是 Node 22 用户必须先升级 Node。
3. 三个 profile 的 `profile-lock.json` 重新生成后内容未变（它们只锁第三方插件；`@deepseek-ai/dsh-base`/`dsh-web-app` 由 DSH 按自身版本装入）。

**集成面验证（旁路，不改本机运行目录）：**
- 临时目录用本次提交的 lock 执行 `npm ci` 成功，`dsh --version` 输出 `0.2.2-rc.5`。
- `dsh web --profile web --port 0 --no-open` 仍打印 `dsh web: http://127.0.0.1:<port>/?token=…`，地址为回环，符合 T7 收紧后的解析。
- 令牌交换仍是 303 + `Set-Cookie`；cookie 名由 `dsh_auth` 变为 `dsh-auth-<随机>`，适配层按 `Set-Cookie` 通用解析，不受影响。
- `session/create|follow|prompt|cancel|fork|selectModel|modelCatalog`、`credentials/describe|set|unset`、`llm/discoverModels` 在 0.2.2 包中均存在；`dsh plugin --profile … add` 参数不变。
- 插件 peer 范围兼容：`dsh-cost-meter@1.9.6`、`dsh-free-search@0.9.5` 要求 `>=0.2.0-rc.1 <0.3.0`；0.2.2 带 cordis 4.1，满足 `^4.0.1`。

**未验证：** 真实模型任务（含工具调用）、设置窗、订阅拉取与导出；`diagnostics.rs` 假设的 `session.v4.jsonl` 存档格式是否仍成立；`tests/golden_tasks` 与隔离自检。

**回滚：** 恢复 `RUNTIME.lock` 与 `runtime/dsh-runtime.package*.json` 到 0.2.1-rc.5 的提交后重跑 bootstrap；应用侧 Node 检查可同时回退到 ≥22。

**复审触发：** 0.2.2 正式版发布；DSH 会话存档格式或 `dsh web` 公告/鉴权格式变化；Node 24.9 覆盖率仍低时重新评估。


### D-108（2026-11-20，OD-HARDEN-2043-C 已实施）：外联 URL 统一校验，私网按用途分档

**状态：** 已实施（`desktop/src-tauri/src/net_guard.rs`、`rss_store.rs` 的 `feed_client`/`fetch_feed_xml`/`allow_private_feeds`、`task_shell.rs::read_remote_media`、`lib.rs` 的 `rss_settings_get`/`rss_settings_set_allow_private_feeds`、`desktop/src/shell/ReadingPage.tsx` 的开关）。Linux CI 与真实窗口未验证。

**决策：**
1. 外联地址统一走 `net_guard::assert_url_addresses`：只放行 http/https、拒绝带用户名密码、拒绝空主机；解析出的每个地址都要落在允许范围。IPv4 映射的 IPv6 先还原成 IPv4 再判断。
2. 策略分两档：`PublicOnly` 只允许公网地址；`AllowPrivate` 额外放行 RFC1918 私网、IPv6 ULA（fc00::/7）与 CGNAT（100.64/10）。回环、链路本地（含 169.254.169.254）、未指定、多播、广播在任何策略下都拒绝。
3. 用途决定档位：订阅源默认 `PublicOnly`，设置里的「允许内网订阅源」开关（默认关，存 `rss/store.json` 的 `allow_private_feeds`）可打开 `AllowPrivate`；正文里的远程图片与媒体固定 `PublicOnly`，不受该开关影响。
4. 订阅源拉取改为 `redirect::Policy::none()` 加手动跳转，最多 3 跳，每跳重新校验并禁止 https 降级；每跳用 `ClientBuilder::resolve` 钉住已校验地址，防 DNS 重绑定。远程媒体沿用逐跳写法并补上同样的校验与钉扎，上限统一为 8 MiB。

**残余风险（保留）：** 配置了系统代理时，reqwest 把连接交给代理，`resolve` 钉扎对实际目标不生效；逐跳的地址校验仍然有效，但“校验时解析的地址”与“代理最终连接的地址”可能不同。本仓库 reqwest 显式启用了 `system-proxy`。接受该风险，理由是代理本身是用户显式配置的外联路径；不做“检测到代理就拒绝拉取”，以免内网代理环境下的正常订阅完全不可用。

**证据：** `net_guard` 7 个表驱动单测（各类禁止段、`::ffff:127.0.0.1`、`::ffff:169.254.169.254`、ULA、CGNAT、URL 形态）；`rss_store` 新增 `feed_redirect_to_link_local_is_rejected`、`feed_redirect_over_limit_is_rejected`；`task_shell` 新增 `remote_media_rejects_loopback_address_without_test_hook`；既有本机回环单测改走 `#[cfg(test)]` 的线程局部放行入口。

**复审触发：** ①reqwest 对系统代理的处理方式变化；②需要支持 HTTP 代理下的钉扎（例如改用 `proxy(Proxy::all(...))` 并自行校验代理地址）；③用户要求订阅源支持非 http(s) 协议；④出现需要放行 IPv6 公网以外的特殊网段（如运营商级 NAT 以外的地址）时，单独评估策略。

**补充（2026-11-21，0.2.46）：** 实机反馈两处过严，按以下口径放宽后重新验收：
1. 订阅源抓取上限从 2 MiB 提到 8 MiB（实测有 3.8 MB 与 10 MB 的正常 feed 被判超限；10 MB 仍拒绝）。
2. 订阅源允许**同主机**的 https→http 重定向（不少老博客只提供 http）；跨主机降级仍拒绝。远程图片的重定向保持严格，不做降级。
3. 远程图片类型改为接受任意 `image/*`、`audio/*`、`video/*`；Content-Type 缺失或为 `application/octet-stream` 时按文件头识别常见图片；图片地址实际返回网页时按 `og:image`/`twitter:image` 回退一次再取图。

### D-107（2026-11-17，OD-ARCH-173 阶段 5 已实施）：配置解释只读元数据，复用现有通道

**状态：** 已实施（`desktop/src-tauri/src/diagnostics.rs`、`desktop/src-tauri/src/lib.rs` 的 `diagnostics_metadata`、`desktop/src/SettingsPanel.tsx` 的「配置解释」页、`desktop/src/api.ts`、`desktop/src/types.ts`）；无真实窗口截图（当前会话显示已锁定），真实模型行为未验证。

**决策：** 设置页新增只读「配置解释」页，回答“这条行为从哪来、提示词有多大”。模型路由、接口、地址、思考档位来自现有 `task_list_model_routes`、准入事实与 `omnidesk-model.yml`；工具插件来自当前 Profile 的 `cordis.patch.yml` 静态声明；Skill 概况来自既有 `capability_view`；只有“最近一次会话的提示词分段与计数”需要新增一个只读命令。

**四条子决策：**

1. **只返回计数与分类，不返回正文。** `system/message` 只做段落归类与字符统计，`user/message` 只累加字符数；工具事件只取工具名，审批/重试/压缩只计数。单测断言序列化结果不含用户正文与提示词原文。
2. **提示词口径与诊断脚本一致，不另起一套。** 分类表、`\n\n` 分段与字符数对齐 `scripts/diagnose-omnidesk.py`；逐轮时间线不做（阶段 5 明确不重做任务时间线）。
3. **不为了解压会话新增 crate。** 优先调用系统 `zstd -dc`；缺失时退回同目录未压缩 `session.v4.jsonl`；两者都没有则如实说明“最近会话未解析”。
4. **读不到就不猜。** Profile 没有预设登记表时工具面只显示最近会话实际调用；覆盖文件缺失时路由来源标为 Profile；字符数是 Unicode 字符数，不估算 token。

**为什么不用 Python 脚本直接嵌进界面：** 分发环境不保证有 Python 与仓库 `scripts/`；宿主命令独立可跑，且能沿用隔离数据根。代价是会话解析逻辑存在两份，靠单测与口径注释约束。

**证据：** `cargo test --offline --lib` 1200 passed / 1 ignored（`diagnostics` 7 个单测 + 1 个隔离根证据测试）；隔离 fixture 跑通的元数据见 `tests/verification/desktop/evidence/od-arch-173/stage5-metadata.json`；`tsc --noEmit` 0。

**复审触发：** ①DSH 会话格式换代（`session.v4` 改名或事件字段变化）；②需要逐轮时间线或 token 估算时，另立阶段并明确数据来源；③分发环境不再提供 `zstd` 且会话长期只有压缩格式时，评估内置解压能力；④用户要求查看提示词原文时，须单独立项并明确正文展示边界。

### D-106（2026-11-17，OD-ARCH-173 阶段 4 已实施）：模型保存/切换前预检只补差，目录缓存不持久化

**状态：** 已实施（`desktop/src-tauri/src/model_settings.rs`、`desktop/src/SettingsPanel.tsx`、`desktop/src/api.ts`、`desktop/src/types.ts`）；真实端点行为未验证。

**决策：**
1. 保存期在宿主 `model_settings::save()` 增加思考档位校验：只按 Profile 已声明的 `reasoningEfforts` 阻断；声明 `false` 视为不支持思考；未声明不回退为猜测（DSH 可能用 pi-ai 内置目录）。
2. 设置页保存前复用既有 `llm/discoverModels` 预检（10 秒超时，只传凭据引用名或本次输入）：401、402、403 阻止保存并分别给认证、额度、套餐权限文案；404/405、列表里缺少模型 id、网络/协议不支持/内置目录命中只提示后放行。理由是只有能确定不可用的失败才阻止，已有可用配置与离线编辑不受影响。
3. 切换路径不新增 RPC，在 `api.ts::setModelRoute` 边界用 DSH `session/modelCatalog` 的 `efforts` 校验显式档位：未声明或不在集合内时阻止切换并说明原因；目录不可用或找不到该模型时放行。网络型认证/额度预检不放在切换上：跨 Profile 的凭据无法安全解析，且每次切换都额外启动/等待引擎会明显拖慢操作。
4. 模型目录不持久化缓存：DSH `session/modelCatalog` 没有 ETag/版本/checkedAt 字段，沿用内存缓存，启动不刷新；需要持久化时应由宿主新增只读文件与命令，属于后续任务。

**理由：** 阶段 0 的真实报错来自“界面选了端点不支持的档位 / 自定义路由没有能力表”，而不是字段缺失；在写盘与切换两个动作前用已有能力真值收口，比重写模型注册表或伪造能力表更小、更可验证。

**影响：** 新填、尚未保存的端点不在模型目录里，档位只能提示“未能本地验证”；402/403 只有端点对模型列表请求也返回时才能在保存前发现，聊天请求才暴露的失败仍由运行期报错。切换路径没有网络预检，认证/额度的切换期拦截留作缺口。

**证据：** `tests/verification/desktop/evidence/od-arch-173/stage4.md`；`cargo test --offline --lib` 单线程 1193/1193；`tsc --noEmit` exit 0；新增 6 个档位预检单测。

**复审触发：** ①DSH 暴露模型能力解析或目录版本 RPC，可把保存/切换预检统一到宿主；②阶段 6 真实 smoke 发现预检误拦或漏拦；③需要切换期也做认证/额度预检，评估缓存凭据引用与探测成本；④需要跨进程持久化模型目录。

### D-105（2026-11-17，OD-ARCH-173 阶段 3 已实施）：工具面按动作收敛，输出上限显式钉住，读边界缺口记录不修

**状态：** 已实施（`samples/profiles/professional.profile.patch.yml`、`samples/profiles/professional.profile.json`、`desktop/src-tauri/src/profile_assets.rs`）；真实模型行为未验证。

**决策：** professional-core 的工具面保持 11 个模型可见工具（bash 或 pwsh、read/write/edit、glob/grep、skill、ask_user_question、web_fetch、run_code、present），work-review-core 保持 7 个且无 shell/PTC/present；只删除阶段 1 已裁决的 `dsh-free-search` 残留声明（manifest 与 `PROFESSIONAL_PLUGINS`，2026-12-06 重命名前旧名为 `DISCIPLINE_PLUGINS`）。read/grep/glob 的输出上限写进 preset：read 2000 行 / 51200 字节 / 单行 2000 字符，grep 250 条 / 单行 500 字节，glob 100 条。bash 的输出与超时属于部署级 `bash-sandbox` 配置，记录实际值而不在 preset 重复声明。

**理由：** 现有清单已是 professional 的最小集合，web_search 已在阶段 1 移除；没有可安全删除的模型工具。把模型可见上限写实，避免上游默认变化导致输出膨胀；grep 单行对齐 pi 的 500 字符，减少大段日志噪声。

**影响：** 读文件、grep/glob 与 PTC 程序内读取仍不受 workspace 根约束，只有写受 `writableRoots`（session cwd、/tmp、os.tmpdir）约束；DSH 没有工具结果统一脱敏；ask_user_question 有 120 秒超时兜底但 OmniDesk 没有问答卡片；preset 只在 `session/create` 选择，没有 turn 间热切换入口。这些作为缺口记录，不在本阶段修改 `runtime/`。

**证据：** `tests/verification/desktop/evidence/od-arch-173/tool-matrix.md`（逐工具参数/上限/路径/并发/安全/缺口）与 `stage3.md`；`cargo test --lib` 单线程 1187/1187；mock 四条会话全部 succeeded；`verify_tool_surface_154.py` 7/7、`verify_work_review_213.py` 25/25、`verify_profile_assets_109.py` 41/41、`verify_conversation_prompt.py` 26/26。

**复审触发：** ①真实模型在 Office/周报/知识整理中触发读越界或输出膨胀；②需要工具结果自动脱敏或读根校验，评估改 `runtime/` 或加宿主侧结果过滤；③ask-user 需要在 OmniDesk 界面提供问答卡片；④上游默认上限变化或 pi 基准调整，重新核对矩阵。

### D-104（2026-11-17，历史重写与发布清理已实施）：从 Git 历史移除个人资料并下线旧安装包

**状态：** 已实施；`main` 与标签已强推，29 个旧 OmniDesk Release 已删除，当前 GitHub Releases 为空。

**决策：** 用 `git filter-repo` 重写所有 refs，移除个人工作区、个人写作资产、个人数据根配置、旧开发 Profile、设计参考、测试证据、历史报告和旧计划；同时用 `--replace-text` 清理历史中的本机路径与旧 Profile 名。重写前用 `git bundle` 完整备份到仓库外。旧安装包内置个人写作风格资产，因此 29 个 Release 及其安装包一并删除；0.2.30 从清理后的源码重新构建后再发布。

**理由：** 只清理当前树不能让旧提交、旧 Release 或安装包消失。个人写作资产曾被嵌入应用种子，旧安装包同样属于公开分发物。

**影响：** 所有提交哈希已变化，已有 clone 必须重新 clone；旧 Release 下载不可用；旧标签保留但指向重写后的提交；GitHub fork 可能仍保留旧历史，无法由本仓库强制清除。`.git` 仍约 513 MB，主要来自上游历史与大文件，不影响当前树隐私清理。

**证据：** 预重写 bundle 480 MB；`git log --all --name-only` 对个人工作区、设计参考、证据、旧计划等路径命中 0；当前树个人路径/旧 Profile 名扫描命中 0（许可证署名除外）；远端 `main` 为 `bf7c7fd836`；`gh release list --repo klzone/omniharness` 为 0；删除前 29 条 Release 元数据已保存到仓库外。

**复审触发：** ①0.2.30 构建与发布需要重新生成安装包；②用户需要恢复旧版本下载；③GitHub fork 或缓存仍暴露旧内容，需平台侧处理；④需要进一步缩小 `.git` 体积，评估清理上游大文件历史。

### D-103（2026-11-17，证据与历史报告全面归档）：运行证据、任务证据和历史报告移出 Git

**状态：** 当前工作树已实施；Git 历史重写未执行，未提交未推送。

**决策：** 将 `tests/verification/**/evidence/`、`tests/verification/desktop/od-*/`、`tests/reports/`、`docs/archive/`、`docs/plans/` 与 `audit/` 移出 Git，归档到仓库外的 `MyWorkStation-archive/2026-11-17/test-and-process-evidence`，并生成 `MANIFEST.sha256`。Git 只保留可复跑测试脚本、夹具、架构契约、数据政策与当前决策。

**理由：** 文本证据中包含本机路径、旧 Profile 名和工作材料片段；历史报告与旧计划属于过程记录。公开仓库保留测试能力即可，不需要分发历史运行产物。

**影响：** 历史截图、运行日志、任务证据与报告在仓库内不再可点击；重新运行测试会在本地生成忽略目录。测试脚本与夹具未删除。

**证据：** 移动 37 个目录、1065 个文件，归档体积约 11 MB；`tests/verification` 下已无 `evidence` 与 `od-*` 目录；`tests/reports`、`docs/archive`、`docs/plans`、`audit` 已移出。`.gitignore` 已改为忽略整个 evidence 与 od-* 目录；全树扫描已无个人路径与旧 Profile 名（许可证署名除外）。

**复审触发：** ①需要复现历史运行结果或审阅旧报告；②需要把证据随发布包分发；③需要重写 Git 历史以彻底移除旧证据。

### D-102（2026-11-17，公开仓库个人资料清理已实施）：个人文档与个人写作资产移出 Git，仓库只保留通用模板

**状态：** 当前工作树已实施；Git 历史重写未执行，未提交未推送。

**决策：** 将个人发言稿、个人写作风格库、个人数据根配置和初始化脚本移出 Git，归档到仓库外的 `MyWorkStation-archive/2026-11-17/personal-files`，并生成 `MANIFEST.sha256`。`knowledge/writing-style/` 改为不含个人内容的通用模板；开发 Profile 目录改为中性名称 `profiles/omnidesk-dev/`；`data-template/` 只说明目录骨架，不再依赖个人初始化脚本。

**理由：** 公开仓库应只包含产品代码、通用模板、测试与维护文档。真实讲话稿、个人写作方法、个人数据路径属于用户私有资产，不应随 GitHub 分发。

**影响：** 仓库不再提供个人数据根配置、个人初始化脚本或 `workstations/` 下的个人工作区；开发 Profile 默认名改为 `omnidesk-dev`；`_design` 原始设计参考已移出。已有本地个人资料需继续使用仓库外的归档副本。

**证据：** 归档 15 个个人资料文件，另归档 7 个 `_design` 设计参考文件；个人工作区、个人数据根配置、个人初始化脚本与旧 `knowledge/writing-style/` 已移出工作树；`knowledge/writing-style/` 新建 5 个通用模板；开发 Profile 目录已改名并更新包名。全树扫描已无个人路径与旧 Profile 名（许可证署名除外）；`bash -n` 通过；Rust 定向测试 6/6、91/91 通过。

**复审触发：** ①需要在 GitHub 历史中彻底移除旧个人文件，需重写历史并强制推送；②需要恢复个人写作资产或数据根配置，应从仓库外归档恢复；③进一步清理 `STATUS/REVIEW/PLANS` 中的个人路径与历史记录。

### D-101（2026-11-17，证据归档已实施）：测试截图与任务截图移出 Git（同日由 D-103 扩展为全部证据归档）

**状态：** 已实施；文字证据部分已由 D-103 扩展为全部移出 Git；未提交未推送。

**决策：** 2026-11-17 之前已入库的 1087 张测试截图与任务截图（约 150 MB）移出仓库，归档到仓库外的 `MyWorkStation-archive/2026-11-17/test-evidence-screenshots`，并生成 `MANIFEST.sha256`。当时保留了 603 个已跟踪的文字证据文件；同日 D-103 将这些文字证据、任务证据与历史报告也移出 Git。测试脚本、夹具、架构契约与数据政策继续保留。

**理由：** 仓库体积主要由运行产物而不是测试代码构成；截图对复跑测试不是输入，只会让 clone 和审阅变慢。文字证据继续保留可追溯性，测试脚本继续保留回归能力。

**影响：** 已移动的截图在仓库内不再可点击查看；归档路径由维护者本地保存，不随仓库分发。测试脚本重新运行时会生成本地截图，但不会进入 Git。

**证据：** 移动 1087 个文件，归档体积约 152 MB；当时 `tests/verification/desktop/evidence` 保留 603 个已跟踪文字证据文件；`git status` 显示 1087 个删除；归档清单记录 SHA-256、大小与原始相对路径。

**复审触发：** ①需要把截图随发行包或审阅环境分发；②需要改为 Git LFS 或外部对象存储；③测试脚本依赖历史截图作为输入；④决定重写 Git 历史以缩减 clone 体积。

**同日后续：** D-103 将文字证据、任务证据与历史报告也移出 Git。

### D-100（2026-11-16，授权变更已实施）：OmniDesk 自有代码转 PolyForm Noncommercial 1.0.0，runtime 保持 MIT

**状态：** 已实施（`LICENSE`、`COMMERCIAL-LICENSE.md`、`THIRD-PARTY-NOTICES.md`、`README.md`、`desktop/package.json`、`CHANGELOG.md`）；未提交未推送。

**决策：** 根目录 `LICENSE` 覆盖 OmniDesk 自有代码，采用 PolyForm Noncommercial 1.0.0：个人、学习、研究及非营利用途免费；公司内部使用、为客户交付、付费产品、SaaS、转售和白标等商业用途须取得书面商业授权。`runtime/deepseek-harness` 不重新授权，继续按上游 MIT（Copyright (c) 2026 DeepSeek）分发，声明集中在 `THIRD-PARTY-NOTICES.md`。新授权自 0.2.30 起生效；0.2.29 及更早版本仍按 Apache-2.0，已授予的权利不收回。

**理由：** Apache-2.0 允许商业使用和闭源再分发，无法阻止未经授权的商业利用；PolyForm 把个人非商业使用与商业授权分开，边界比 AGPL 或 BSL 更直接。公开源码仍需依靠许可证执法，不能从技术上阻止复制。

**影响：** 仓库从 OSI 开源许可转为 source-available；GitHub 许可证识别会变化；商业授权需人工签署；`runtime/` 与打包产物中的 MIT 声明必须随分发保留。

**证据：** `LICENSE` 与 SPDX `PolyForm-Noncommercial-1.0.0` 官方文本逐字一致（另加项目版权与 Required Notice）；`desktop/package.json` 可正常解析；`git diff --check` 通过；本次 diff 不含 `runtime/` 路径。未改代码，未运行构建。

**复审触发：** ①商业授权需求出现，需要正式合同模板与价格；②需要恢复 OSI 开源身份（改用 AGPL 或 BSL）；③上游 DSH 许可证变更；④GitHub 或分发渠道对 source-available 标识有特殊要求。

### D-099（2026-11-15，OD-UI-714 已实施）：历史会话恢复为平台固有入口；归档＝重设本机线程分类

**状态：** 已实施；真实窗口交互待用户实测。

**决策：** ①历史会话与知识库一样由平台内置进 Dock，任何 Profile 都显示；它不写入 `decl.yml`，旧声明里的 `sessions` 仍兼容解析但载入时丢弃，避免重复。②页面按当前 Profile 的 `thread_categories` 分块；新增分类自动成为新块，分类表里没有的旧标签作为额外块显示，线程不丢弃。③点击单条记录打开操作抽屉，提供继续、归档、删除。④归档＝调用 `retagThread` 重设本机线程标签，不移动/复制/删除线程 JSON，不改引擎侧会话，也不刷新线程的 `updatedAt`。⑤删除＝删除本机线程记录（`thread_store_delete`），必须二次确认；在途任务未结束时禁止删除；引擎侧会话不随此删除。

**理由：** 线程记录与引擎会话是机器级数据，不随 Profile 切换而消失（D-052）；用户需要从任何 Profile 翻回旧对话继续。分类表是 Profile 业务词汇，页面本身是平台能力，两者必须分开：页面常驻，分类随 Profile 变化。

**影响：** Dock 固定入口顺序为声明业务入口 + 历史会话 + 知识库；基础 Profile 只有「未分类」一个分类块，但历史页仍可打开。归档只改归属，不产生新的存储字段或文件迁移。

**证据：** `npx tsc --noEmit` 0；`npm run build` 0；`node --experimental-strip-types --test src/sessionHistory.test.mjs` 5/5；`verify_ui_sessions_714.py` 17/17；`verify_ui_simplify_v1.py` 12/12；`cargo test --offline --lib profile_decl` 19/19。

**复审触发：** ①用户期望「归档」把对话文件移动到分类目录（当前只改标签）；②用户需要删除引擎侧会话或清理 DSH 会话文件；③分类数量增长到需要搜索、折叠或虚拟滚动；④归档后仍按最后消息时间排序被反馈为不符合预期；⑤在途任务删除限制影响正常清理。

### D-098（2026-11-14，OD-WR-105 已实施）：工作记录本地原文落盘，出站按启发式掩码

**状态：** 已实施，待实测。

**决策：** ①工作记录陈述句由宿主直接原文落盘，不依赖模型判定；需要整理或分析时才调用模型。②本地存储与显示保留原文；只有发给模型的文本做脱敏。③人名掩码不依赖词典：常见姓氏 + 人物上下文线索，替换为「姓**」，重名加序号，映射可逆并在回复里还原。④允许记录案件、审查调查类日常工作（本机存储），红线词表在用户 Profile 中清空。

**理由：** 记录不能再因为模型拒绝或判定失败而丢失；本地是唯一可信存储，出站才需要隐藏身份信息。词典维护成本高，启发式在保守上下文下可用。

**边界与风险：** 启发式可能误遮普通词、漏遮无上下文的人名；映射只在单次请求内保存，不落盘；红线词表清空是用户对自身 Profile 的政策选择，出厂默认包仍保留；本地原文意味着这些内容会以明文存在本机磁盘。

**证据：** masker 70/70；verify 103/104/132 全通过；tsc 0；构建 rc=0；应用重启正常。

### D-097（2026-11-13，最终口径）：Work Review 使用「可写文件、无 shell」preset；删除文件仍由宿主回收站负责

**状态：** 已实施。

**决策：** ①work-review-core 恢复存在：tool-fs read/write/edit 全开，去掉 bash/pwsh，保留 fs-search/skill/compaction/ask-user/web；weekly_report 新会话由引擎传 agentPreset。②模型侧没有「删除文件」原语——DSH tool-fs 只提供 read/write/edit，OmniDesk 的文件删除仍走宿主回收站（用户动作），不由模型直接执行。③Phase D 接入确认/拒绝事件与引用体检；Phase E 建立 12 例合成基准、评分与测量脚本。

**理由：** 用户明确要求保留新建/写入/编辑文件能力，同时认可关闭 shell 更安全；删除属于破坏性操作，保留在宿主回收站比给模型一个删除工具更符合确认制。

**影响：** 工作记录会话不能执行命令，但可以生成和修改文件；既有会话保持创建时组合。

**证据：** --dump-config rc=0 含 work-review-core（write/edit=true，无 bash/pwsh）；合成端点探针 agentPreset=work-review-core、任务 succeeded；cargo lib 1174 passed；verify_work_review_213 25/25；verify_harness_220 14/14；12 例基准 6 项指标全 1.0（fixtures 口径）。

**复审触发：** ①需要模型直接删除文件；②用户反馈无 shell 影响某个真实流程；③真实模型评测显示写文件工具被滥用。

### D-096（2026-11-13，撤销 D-095 的只读部分）：工作记录会话保留写文件、编辑与 shell，Work Review 的差异放在 Skill/验收/事件层

**状态：** 同日再次修订（见 D-097）：恢复无 shell、可写文件的 preset；本条「不定义独立 preset」的结论失效。

**决策：** 工作记录场景新建会话沿用 Profile 默认组合（professional-core：可写/编辑文件、可执行 bash/pwsh），不再为 Work Review 单独定义只读工具面；Work Review 仍保留 agents.work-review 声明、场景 Skill 绑定、verdict 验收与事件登记。

**理由：** 用户指出工作记录同样需要写/编辑文件（导出、批量整理、生成产物），而 D-092a 已经确认「文案写作与表格导出需要写文件与执行脚本两条通道，只读会把能力缺失误报成产品缺陷」。同一条理由适用于工作记录场景；按会话创建时选 preset 的限制，也无法做到「按流程只读、按需写」的混合模式。

**影响：** 工作记录、写作、项目三个场景的工具面一致；Agent 之间的差异只体现在注入的 Skill、验收器和事件归属，不体现在权限。权限差异化留到「按流程拆分会话」具备条件时再评估。

**证据：** 三份 patch 已移除 work-review-core（实际数据根从 .bak-har213-20261113140122 还原）；adapter 不再传 agentPreset；合成端点探针任务 succeeded 且组合为默认（evidence/od-har-213/default-probe.json）；cargo lib 与 tsc 回归通过。

**复审触发：** ①需要按流程强制只读（例如自动定时复盘）；②用户反馈某场景因工具面相同而误操作风险上升；③DSH 支持按消息切换 preset。

### D-095（2026-11-13，OD-HAR-211..213 已实施）：Work Review 会话使用独立的只读 preset，历史上下文只传元数据

**状态：** 只读 preset 部分已于同日撤销（见 D-096）；历史检索与 Agent 声明保留。

**决策：** ①新增 work-review-core preset（order 2）：在 professional-core 基础上把 tool-fs 的 write/edit 关掉、去掉 bash/pwsh，保留 read、fs-search、skill、compaction、ask-user、web；work-review 场景的新会话由引擎在 session/create 的 agentPreset 字段指定该 preset。②映射只对 professional Profile 与 intent=weekly_report 生效；其它 Profile/场景一律沿用 Profile 默认，避免引用不存在的 preset。③分析记录时注入相关历史记录，只给编号/标题/日期/分类/标签/关联依据，最多 5 条、总长 ≤2000 字符；不传历史正文。④场景归属写在 scenes.ts 的 agent 字段，与 rules.json 的 agents 段对齐。

**理由：** Work Review 的产物都由宿主落盘（记录、候选、复盘草稿），模型不需要写权限或 shell；只读工具面缩小误操作面，也让权限边界与 Agent 角色一致。历史正文若整段注入，会把未选择的记录正文发给模型，超出「分析这一条记录」的范围；元数据足够判断重复与延续。

**影响：** 工作记录场景的新会话工具面变窄（不能写文件、不能执行命令）；续接既有会话保持创建时的组合（DSH preset 在首轮后锁定）。写作与项目场景不变。

**证据：** 三份 patch 的 --dump-config rc=0 且含 preset-work-review-core；合成端点探针（隔离 /tmp 根）任务 succeeded、会话头部 agentPreset=work-review-core（tests/verification/desktop/evidence/od-har-213/preset-probe.json）；cargo lib 1172 passed；verify_work_review_213 26/26。

**复审触发：** ①用户在工作记录场景需要写文件或跑命令（例如导出）；②DSH 升级改变 session/create 的 agentPreset 语义或 preset 锁定时机；③真实模型在只读工具面下无法完成记录整理；④历史注入被反馈为噪音或泄露边界问题。

### D-094（2026-11-13，OD-HAR-201..204 已实施）：共享 Harness 基础采用「事件行 + 候选验收结论 + Agent 声明」三件套，不引入新运行时

**状态：** 已实施；真实模型下的 usage 字段与验收表现待实测。

**决策：** ①业务事件落 `work/events.jsonl`（一行一事件，seq 进程内串行，实体只存 id，`detail` 只允许枚举短语，单行 ≤512 字符），由宿主动作点在写入成功后追加，追加失败不阻断业务；不建消息总线、不做事件溯源重建。②候选验收结论统一为 `omnidesk.verdict.v1`（validator/conclusion/checks，只存检查 id 与布尔值），随候选 JSON 暂存并在审核台展示；硬校验失败的候选仍直接拒绝、不生成 verdict。③`rules.json` 升 v3 增加 `agents` 段（label/scenes/skills/permission_profile），v1/v2 原样可加载；Agent 声明只描述归属，不改变注入与权限行为。④引擎上报的用量只落数值快照（键长 ≤40、最多 16 项）到任务台账与 `get_task_status`；未上报保持 `null`，界面不估算。

**理由：** 四 Agent 共享事实的前提是「交接可追溯、验收可复核、角色可声明」，这三件事都可在 OmniDesk 层用现有文件与 IPC 完成；新增进程、消息中间件或向量库会违反「不建通用平台」和文件优先原则。事件表放 `work/` 是因为所有业务写入入口都持有该根，避免为审计日志改动大量函数签名。

**影响：** 新增 `desktop/src-tauri/src/event_log.rs`；`profile_rules.rs` 接受 v3；出厂规则包声明 `agents.work-review`；候选 JSON 与台账多两个可选字段；审核台多一行验收结论。旧候选、旧规则、旧台账文件均可原样读取。

**证据：** `cargo test --offline --lib -- --test-threads=8` 1169 passed；`npx tsc --noEmit` 0；`npm run build` 0；verify_profile_rules_068 26/26；verify_skill_bindings_082 57/57；verify_profile_scope_106 43/43；verify_profile_assets_109 41/41；STATUS.md 同编号记录。

**复审触发：** ①真实模型 usage 块出现非数值结构或字段超限被丢弃；②事件表在日志轮转/清理时被误删（`work_cleanup` 不覆盖 events.jsonl，但新增清理规则需复核）；③Agent 声明需要驱动真实注入或权限差异（Phase C）；④升级 DSH 后 usage 事件形态变化。

### D-094（2026-11-13，OD-WR-104b 已实施）：随手记补录窗口 14 天，判定失败不写盘

**状态：** 已实施，待真实模型复测。

**决策：** 工作记录补录允许最近 14 天（当前周与上一周），写入按日期归到对应 ISO 周；判定缺失或未通过校验时**不写任何记录**，只向用户说明原因，不再把原话按当天兜底记录。

**理由：** 用户补录上周工作被「不在当周」拒绝，兜底又把补录原话写成当天记录，既漏记又添错。窗口按日期归属比按“当前周”更符合工作事实；失败即不写避免把确认、追问等对话内容变成工作事项。

**边界：** 只放宽补录与跨周移动/并入，不改变记录正文必须是用户原话片段的校验；不引入自动删除；红线扫描与掩码不变。

**证据：** cargo `worklog::` 42/42、`quicklog::` 10/10；verify 103/104/132 全通过；tsc 0；tauri 构建 rc=0。

### D-093（2026-11-13，OD-UI-712/713 已实施）：对话里的过程分组折叠，生成成果默认以可点击链接呈现

**状态：** 用户批准并已实施；真实模型体验待实测。

**决策：** ①助手消息前的时间线收敛为「思考 / 命令」两组：收起时各显示最新一条，点组尾箭头展开该组全部条目；正文始终位于时间线之后。②本轮生成的成果文件在回复下方以链接呈现，点击用系统默认程序打开；来源一是回复文本里出现的成果目录绝对路径，二是按消息提交/结束时间窗列出的本轮写入文件。历史成果不自动挂链接。

**理由：** 过程信息只在需要时展开，避免十几行重复摘要把正文推离视口；生成文件是用户当场要用的产物，点名字即打开比让用户记路径、开文件夹更直接。

**边界：** 打开只接受成果目录内的普通文件，由固定系统程序处理，不拼 shell、不读正文；识别只认成果目录内路径，跳过代码块，扩展名白名单外忽略；时间窗 ±2 秒，窗口内其它写入会一并列出（上限 8）。时间线仍只保存展示字段。

**证据：** `verify_ui_timeline_711.py` 53/53；`verify_chat_artifact_links_713.py` 28/28；cargo `artifact_open` 3/3；tsc/build 0；tauri 构建 425.54 MiB；合成探针确认 `tool/call` 带工具名；证据在 `tests/verification/desktop/evidence/od-ui-712/README.md`。

**复审触发：** ①用户反馈链接点击不打开或打开错文件；②生成文件未被列出（时间窗与落盘位置不一致）；③「未知工具」再次出现；④需要把链接扩展到知识库附件或历史成果。

### D-092（2026-11-12，OD-PROFILE-092 已实施）：Professional 使用精简核心 Preset，完整 standard 保留为回滚基线

**状态：** 用户已批准并实施；本地 Profile、seed 与仓库 sample 已更新，启动探针通过；真实模型质量未重测。

**决策：** `professional` Profile 增加 `professional-core` Agent preset，并把 `agent-preset-registry.default` 指向它；`preset-standard` 的配置保留在 patch 中，但在活动 Profile 中 `disabled: true`，同时停用 `preset-ptc`、`preset-minimal`、`preset-cordis`。回滚依据是完整备份和标准 preset 的保留配置。核心 preset 只保留 persona、agent-instructions、time-context、tool-fs、skill-filesystem、tool-skill、compaction、tool-ask-user、tool-web（2026-11-13 修订：`tool-fs` 恢复 write/edit，并加回平台 shell 与 `tool-fs-search`，见 D-092a）。

**移除的模型可见能力：** delegation 组（`tool-subagent-control`、list-agents、`tool-subagent`、`tool-subagent-fork`、`workflow-ptc`、`tool-workflow`）、bash/pwsh、jobs、schedule、todo、goal、present、planning/plan-mode、fs-search、plugin manager/market。`skill-office`、`web-search-free`、`cost-meter` 仍在 Profile 层装配；Office Skill 按需加载。

**理由：** OmniDesk 的四个业务域不需要子 Agent、通用 workflow 或 shell 集合；通用工具面会放大 Prompt/schema 成本与误调用。Profile 继续作为产品运行环境，Preset 作为模型能力面，Skill 作为流程层；不以多个 Profile 承担多个业务场景。

**证据：** sample 的 `preset-standard` 有 22 个插件行，`professional-core` 有 9 个；`--dump-config` rc=0，四个 built-in preset 均为 disabled，`agent-preset-registry.default=professional-core`；隔离启动探针返回 web 地址。同版本空载三轮中位数：旧完整 preset RSS `377,936 KB` / footprint `334 MB`，仅 `professional-core` RSS `361,488 KB` / footprint `316 MB`，约减 **16.1 MiB RSS / 18 MB footprint**。旧/新 Profile 均出现同一条既有 `dsh-free-search` peer import 警告；`npx tsc --noEmit`、`npm run build`、`cargo test --offline --lib profile_rules::tests`（16/16）、`verify_profile_scope_106.py`（43/43）、`verify_profile_assets_109.py`（41/41）通过。实际备份：`~/OmniDesk/runtime/dsh-home/profiles/professional/cordis.patch.yml.bak-20261112T222209`。

**边界：** 不升级 DSH、不比较 Pi、不启用子 Agent、不修改 Runtime 源码、不修改用户 session/成果/知识库。该 preset 是能力选择，不是安全沙箱；Skill 仍不能替代插件或权限。本次没有删除插件包，因此整包体积不会因 preset 停用而缩小。

**复审触发：** ①工作记录/复盘/写作/知识库/项目出现需要被移除工具的证据；②`selectedDefault` 或 UI preset 选择覆盖了 Profile 默认；③Skill references 因 tool-fs/fs-search 收窄而读不到；④升级 DSH 后 `agent-preset-registry` 默认或 preset 解析行为变化；⑤需要重新引入某个工具时，先加回 `tool-fs-search`/`tool-todo` 或做独立 preset，不改回完整 standard。

### D-092a（2026-11-13，同 OD-PROFILE-092）：`professional-core` 恢复写文件与平台 shell

**状态：** 用户实测精简版无法导出 Excel 后选定方案 A，已实施并重建；真实模型体验待实测。

**决策：** 在 `professional-core` 内加回 `tool-bash`（win32 disabled）/ `tool-pwsh`（非 win32 disabled）、`tool-fs-search`，并把 `tool-fs` 的 `write`/`edit` 恢复为 true（`readImage` 仍为 false）。子 Agent、workflow、jobs、schedule、todo、goal、planning、present、plugin manager/market、terminal 继续不加载。

**理由：** 文案写作与表格导出属于产品自带场景，模型必须具备写文件与执行脚本两条通道；只读 preset 会把「无法导出」误报成产品缺陷。写文件与 shell 是执行能力，不是通用平台扩张，因此不必恢复完整的 standard 工具面。

**未加 `tool-workspace-dependencies`：** 该包 `Config` 必填 `source`，指向 primary runtime payload，OmniDesk 没有该 payload 也不设置 `DSH_PRIMARY_RUNTIME`；上游 `dsh-sdk-app` 同名行在 payload 缺失时默认 disabled。加入会因缺少必填 config 在会话组合时失败。

**证据：** 临时 `DSH_HOME` `--dump-config` rc=0 且含新工具行；剪枝 runtime 启动探针返回 web 地址、stderr 为空；7 个相关包 `import()` 通过；`npx tsc --noEmit` 0；`npm run build` 0；cargo `profile_rules::tests` 16/16；scope 43/43；assets 41/41；重建 rc=0、日志记 425.52 MiB、`du -sh` 505 MB；bundle 内 seed patch 与新配置一致。备份 `~/OmniDesk/runtime/dsh-home/profiles/professional/cordis.patch.yml.bak-addback-20261113`。

**边界：** 写入受 `workspace-write` 沙箱与审批策略约束，限制在会话 cwd；runtime 与系统 python 无 openpyxl，xlsx 仍需 LibreOffice 转换或模型自带实现（未实测）。既有 open session 保留创建时的 composition。

**复审触发：** ①模型仍报缺少写文件或 shell；②写操作被沙箱或审批挡住导致导出失败；③需要 `load_workspace_dependencies` 时先补 primary runtime payload 再启用该行；④xlsx 生成失败率高，考虑随 runtime 分发表格库或补 LibreOffice 转换 Skill。

### D-069（2026-11-08，OD-QS-401 起）：重要性落盘、紧急性派生、用户覆盖落盘

**状态：** 已批准；字段扩展与零迁移已随 OD-QS-401 实施并通过复检（cargo lib 698 passed，旧文件字节不变测试在案）；紧急性派生与 override 界面标注待 OD-QS-402/403/405 实施。

**决策：** Task frontmatter 新增 importance（高/中/低/待评估，默认待评估）、importance_source（ai/user/rule）、importance_reason、due_kind（hard/target，默认 hard）、depends_on、estimated_minutes、parent_id、quadrant_override。紧急性与最终象限**不落盘**，读取时由规则引擎派生；仅用户手动指定的 quadrant_override 落盘。

**理由：** 紧急性随时间变化（逾期加深、临近截止升级），落盘必然过期并制造「看似精确的旧数据」；派生计算零成本且永远新鲜。override 是用户决定，必须持久并在界面标注「用户指定」。旧任务文件缺字段按 serde default 兼容，零迁移。

**影响与验收：** task_store.rs 字段扩展 + priority_rules.rs 派生函数；cargo lib 单测覆盖缺字段兼容与派生一致性。

**复审触发：** 出现离线批量分析历史快照的需求；或象限视图性能成为瓶颈时评估缓存。

### D-070（2026-11-08，OD-QS-403/404）：四象限纯规则计算，AI 只建议重要性且零新增模型调用

**状态：** 已批准并已实施（象限派生 classify_quadrant + 13 场景测试已随 OD-QS-403 实施并通过复检；AI 建议链路已随 OD-QS-404 实施并通过复检；两者均 ARCHITECT 复检通过 2026-11-08）。执行子裁决：只有「高」计为重要/紧急维度，中低归另一侧；中档任务集中在 Q2/Q4 时属复审触发。

**决策：** 紧急程度、四象限归类、冲突检测全部由确定性规则计算；AI 仅在既有 task_extract 调用里顺带产出 importance 建议（新增字段），不新增模型调用、不新增端点。

**理由：** 确定性判断归规则（方案原则 3），可解释可测试且零 Token 增量；重要性依赖对工作内容的语义理解，才值得模型参与。用户预期任务量不大，象限的用途是梳理拖延，不是大规模自动分类。

**影响与验收：** task_extract.py 候选结构扩展；pytest 断言新字段校验；不出现任何新模型端点。

**复审触发：** 规则建议与用户修正长期大面积分歧时，评估是否值得增加独立重要性分析调用。

### D-071（2026-11-08，OD-QS-407）：排期实体 = work/排期/ 独立 Markdown 文件，与任务状态解耦

**状态：** 已批准（待实施）。

**决策：** 排期条目落 work/排期/<entry_id>.md（schema omnidesk.schedule.v1），status 取已建议/已确认/已调整/已取消/已完成，is_locked 与 adjustment_reason 独立于任务状态。任务完成/取消后其未来排期在读取时派生「已失效」，文件不改写；调整=旧条目置已调整+新条目，历史永不删除。

**理由：** 延续文件优先与第一阶段 Markdown 纪律（GOALS 硬边界：只有并发冲突或检索瓶颈才评估 SQLite）；排期状态机与任务状态机耦合会让两套迁移规则互相牵制，历史排期是审计材料不可删。

**影响与验收：** 新增 schedule_store.rs；cargo lib 单测覆盖唯一活跃条目、调整留痕、派生失效。

**复审触发：** 排期条目超过千级出现列表性能问题时再评估索引或 SQLite。

### D-072（2026-11-08，OD-QS-406）：工作时间配置 = work/availability.v1.json 单文件，无文件零写入

**状态：** 已批准并已实施（availability.rs 11 项测试 + availability_get/set IPC + 设置页区块；无文件零写入与原子保存失败保护均有测试；OD-QS-406 已通过 ARCHITECT 复检 2026-11-08）。

**决策：** 个人工作时间（workdays/daily_windows/breaks/unavailable/daily_capacity_hours/timezone）存 work/availability.v1.json；文件不存在时使用内置默认值且不写盘。不把固定作息、临时不可用与排期混存。

**理由：** 机器配置用 JSON 符合 retention.v1.json 先例；「无文件=默认+零写入」延续干净底座纪律；三类时间（配置/不可用/排期）混存会让锁定与建议无法区分。

**影响与验收：** 新增 availability.rs + 设置页区块；cargo lib 单测覆盖默认值与读写往返。

**复审触发：** 需要多套作息方案按周切换时扩展 schema。

### D-073（2026-11-08，OD-QS-408/409）：排期算法 = 确定性贪心，锁定与已确认不可动，冲突显式报告

**状态：** 已批准（待实施）。

**决策：** generate_suggestions 按截止日期升序 × 重要性降序 × 象限序贪心安排；锁定时段与已确认条目一律不动；放不下的任务进 unscheduled 并给出原因；冲突（重叠/超容量/截止不可满足/依赖倒置）显式报告，不为日程完整强行塞入。不做优化求解器。

**理由：** 个人规模（数十任务）贪心足够且每一步可解释；求解器引入重依赖且结果难以向用户解释。已确认安排被静默挪动是本阶段最不可接受的行为。

**影响与验收：** 新增 scheduling.rs 纯函数；cargo lib 单测覆盖方案 §十二.3 全部 16 场景。

**复审触发：** 任务量过百或出现多资源竞争场景实测贪心不足时。

### D-074（2026-11-08，OD-QS-408）：任务拆分最小实现，不做 AI 自动拆分

**状态：** 已批准（待实施）。

**决策：** 预计耗时超过单日最大可用时段时，排期结果给出「建议拆分」标注；实际拆分由用户手动创建子任务并以 parent_id 建立父子关系。AI 不自动生成子任务。

**理由：** 方案允许最小实现；自动拆分引入候选爆炸与误建风险，违背「AI 只建议、用户落盘」的既有裁决（D-063 同口径）。

**影响与验收：** parent_id 字段（401）+ unscheduled 原因（408）；cargo lib 单测覆盖父子存在性校验。

**复审触发：** 用户实测拆分建议频繁且手拆负担重时，评估半自动拆分候选流。

### D-075（2026-11-08，OD-QS-402）：模糊时间封闭模式集推定，模式外一律待评估

**状态：** 已批准并已实施（priority_rules.rs 15 项测试 + verify_priority_rules_401.py 11/11；封闭集六模式、推定标注、模式外待评估、跨年/闰年/时区场景全部有测试；OD-QS-402 已通过 ARCHITECT 复检 2026-11-08）。

**决策：** 截止日期为空且 hint 命中封闭模式集（明天/后天/下周X/本月底/下月底/X月X日前）时，按记录日期与时区确定性推定日期并标注「推定」；模式集之外的模糊时间（尽快/近期等）一律待评估，不静默转精确日期。

**理由：** 延续第一阶段 R5「模糊禁落精确日期」的同时让「本月底」这类可计算表达参与紧急性计算；封闭集可枚举、可测试、可审计，出问题先收窄集合而不是加例外。

**影响与验收：** priority_rules.rs 模式表 + 12 个时间场景测试；verify_priority_rules_401.py 断言模式外不产出精确日期。

**复审触发：** 推定与用户实际意图偏差频发时扩充或收缩模式集。

### D-060（2026-10-29，OD-ARCH-131 已实施）：Profile 自带 Skill 有自己的源目录，取源顺序 Profile → 仓库 → 内嵌

**状态：** 已实施（`profile_rules.rs` 的 `is_valid_skill_name` / `skill_source_root` / `local_skills` / `allowed_with_local`；`profile_assets.rs` 的 `SkillSource` 与 `expected_skill_files` 取源升级；`lib.rs` 的 `profile_skill_source_open` / `profile_skill_scaffold`；`SettingsPanel.tsx` 绑定区「Profile 自带 Skill」动作条；`profile_lifecycle.rs` 迁移包新成员 `root: "skill"`；窗口验收 24/24 通过；真实模型端到端未测）。

**决策：** 自建 Profile 可以带自己的 Skill，源码放在 `<应用数据根>/profiles/<Profile 名>/skills/<Skill 名>/`。装配、巡检、界面绑定清单与迁移包统一按「Profile 自带 → 仓库 `skills/` → 编译期内嵌」取源，第一处命中即用。

**四条子决策：**

1. **绑定校验从白名单降为形状校验。** `ALLOWED_SKILLS` 只保留「内置清单」的含义，`validate()` 改用 `is_valid_skill_name`（小写字母／数字／`-`／`_`，1–48 字符，直接复用 `settings::is_valid_profile_name`）。用户自己的 Skill 能存进去；`..`、大写、空格这类拼不出目录的名字仍整份拒绝。
2. **一个函数决定取源，三处调用共用。** `expected_skill_files(scope, name, repo_skills)` 返回「文件清单 + 来源标记」，保存绑定收敛、自建 Profile 装配、巡检都走它；`materialize_custom` 里原先重复的挑源分支删掉。名字在拼路径前先过形状校验，三处来源都不接受非法名。
3. **界面只多一行动作条，不新增弹层。** `allowed_skills` 由后端拼成「内置 ∪ 该 Profile 自带」，勾选片因此能选到自己的 Skill。「Profile 自带 Skill」区块提供「打开目录」（首次点才建）与「按名字生成模板」（已存在不覆盖）。
4. **迁移包带上自带 Skill。** 新增成员 `root: "skill"`、路径 `<Skill 名>/<相对路径>`，整包不超过 2MB、最多 256 个成员、每个 Skill 最多 64 个文件、单文件不超过 1MB、正文必须 UTF-8；逐段拒绝空段、`..`、隐藏文件与反斜杠；导入落点是 `profiles/<名字>/skills/`（与导出源同一位置）。旧包没有 skill 成员照常导入。

**为什么不做「Profile 间共享一个 Skill 目录再按绑定筛选」：** 共享目录里同名 Skill 只能有一份，两个 Profile 要同一 Skill 的不同写法时就无解；自带源目录让「这个工作台的定制」跟着 Profile 走，迁移与删除都是整套的。
**为什么不做「联网下载 Skill」：** Skill 决定模型的判断口径，来源必须可控。现在只有两条入口——随程序发布（内嵌）与用户自己放进目录（自带）；不引入市场与签名校验之前不加第三条。
**为什么默认值仍是「仓库优先」：** 内置 8 个 Skill 在开发机上改 `skills/` 要立即生效（D-039）。Profile 自带源只在自建 Profile 里存在，优先级高于仓库只是因为它更具体，不改变出厂行为。

**证据：** `profile_rules.rs:302-360`（四个新函数）、`:244` 起 `validate()` 的校验替换；`profile_assets.rs:690-750`（`SkillSource` + `expected_skill_files`）；`lib.rs:1674` / `:1724`（两个命令）；`profile_lifecycle.rs:1189`（`collect_skill_files`）、`:1440`（`check_skill_bundle_path`）、`:1677` 起导入落点；`cargo test --offline --lib` 495 passed（新增 4 个）、`--tests` 12 组通过、`pytest` 89 passed、前端构建与 debug 构建通过、`preview_profile_skill_source_131.py` 24/24、EXIT=0，证据在 `tests/verification/desktop/evidence/od-arch-131/`。

**复审触发：** ①出现「同一 Skill 名在多个 Profile 里要不同正文」之外的分层需求（如全局覆盖层）；②自带 Skill 需要随包携带二进制附件（当前只收 UTF-8 文本）；③用户要求 Skill 市场或联网安装；④迁移包因 Skill 体积逼近 2MB 整包上限。

### D-059（2026-10-29，OD-ARCH-130 已实施）：绑定保存后立即收敛运行时 `skills/`，规则写盘成功即不回滚，基础标准恒空操作

**状态：** 已实施（`profile_assets.rs` 的 `BoundSkillSync` 与 `sync_bound_skills` 及 2 个单测；`lib.rs` 的 `profile_skill_bindings_save` 接上收敛；`types.ts` 的 `skills` 回执字段；`SettingsPanel.tsx` 的回执文案；窗口验收 25/25 通过；真实模型端到端未测）。

**决策：** 三条一起立，因为它们判的是同一件事——「用户改完绑定多久能用上」。

1. **保存绑定成功即收敛运行时目录。** 设置页保存 `skill_bindings` 之后，当场按新清单把 `<dsh_home>/skills/` 补齐：需要的从停放区归位、缺的按「仓库优先、内嵌兜底」写入、解绑的移入停放区。不要求用户再切一次 Profile 或重启引擎。
2. **规则写盘成功就不回滚。** Skill 拷贝失败（缺源、权限、磁盘）只记进回执，不把 `rules.json` 退回旧值。绑定是用户的决定，补写失败是可解释的次生问题。
3. **基础标准恒为空操作。** 这条路径在 `standard` 判定处直接返回，不建 `skills/`、不建 `profiles/`、不写登记表（沿用 D-057 第一条的干净底座口径）。

**理由：**

1. **运行时的真源是目录，不是规则文件。** 引擎扫的是 `<dsh_home>/skills/`，`rules.json` 只决定「该有哪几个」。写规则不写目录，界面与运行时就有一段不可见的空窗；130 之前这段空窗的代价是「用户以为配好了，下一轮提交却没带上下文」，且很难自查。
2. **保存是一个窄动作，不该顺带重装整套 Profile。** 收敛函数只调用既有原语（`reconcile_managed_skills`、`sync_skill_files`、`record_managed_skills`），不跑 `materialize`、不探测或安装插件、不重启引擎、不写场景与声明文件。整套装配仍归切换与引擎启动，两个入口职责不重叠。
3. **路径必须取运行中引擎的配置。** 切换、启动与保存三条链要落同一个 `dsh_home`；按 Profile 名另行推算根目录会在多根或自定义根的场景下补到别处，且回执显示成功。这条是「同一份配置只解析一次」的具体化。
4. **解绑留痕用停放区，不用删除。** 用户可能手滑取消勾选，停放区让「再勾回来」是无损的；这也避免「解绑即删」把用户手改过的正文一起抹掉。
5. **失败要能被用户看懂。** 回执分成 `filled` / `kept` / `returned` / `parked` / `missing_source` / `failed` 几类，前端拼成一句人话。比起笼统的「操作失败」，用户能据此决定「是换个 Profile 还是补源文件」。

**为什么不做「保存后自动重启引擎」：** 绑定只影响下一轮提交的预注入集合，当前这轮对话不需要中断；重启会打断正在生成的回答，代价远大于收益。真正需要重启的是模型与端点切换，那是另一条链（已在 096 收口）。
**为什么不做「保存时顺带装缺的插件」：** 插件补装已有三条既有通道（切换后、冷启动、设置页手动）并受 `profile_auto_install_plugins` 开关约束；把它塞进保存绑定会让一次点选触发联网安装，用户无法预期。
**为什么不做「在保存时清理所有未绑定 Skill」：** `reconcile_managed_skills` 只处理 OmniDesk 登记过归属的目录（`.omnidesk-managed`）。用户自己放进 `skills/` 的第三方 Skill 不在登记表里，不会被这条路径碰。

**证据：** `desktop/src-tauri/src/profile_assets.rs:418`（`BoundSkillSync`）、`:447`（`sync_bound_skills`）、`:2602` / `:2672`（两个单测）；`desktop/src-tauri/src/lib.rs:2120`（命令）、`:2165`（`save_skill_bindings_into`）；`desktop/src/types.ts:1358`、`:1362`；`desktop/src/SettingsPanel.tsx:1091`；`tests/verification/desktop/evidence/od-arch-130/facts.json`（25/25）；`cargo test --offline --lib` 490 passed。

**复审触发：** ①实测出现「保存后当前这轮就该用上新绑定」（需评估是否在轮次边界重建会话）；②出现「用户自己放进 `skills/` 的 Skill 被这条路径动过」（说明 `.omnidesk-managed` 归属判定被绕过）；③需要在保存时顺带安装或更新 Skill 正文（当前不联网、不覆盖用户改动）；④多窗口或两台机器同时改同一 Profile 时需要合并而非覆盖（当前最后写入者胜）。

### D-058（2026-10-29，OD-ARCH-129 已实施）：场景 × Skill 绑定只由 Profile 规则包表达，界面整表保存、只换绑定不动其它规则

**状态：** 已实施（`profile_rules.rs` 的 `allowed()` / `BindingChoice` / `set_skill_bindings` 与 4 个单测；`lib.rs` 的 `profile_skill_bindings_save` 命令与 `save_skill_bindings_into` 边界、4 个行为测试；`SettingsPanel.tsx` 的勾选区块与 `settings-panel.css` 的行式样式；窗口验收 24/24 通过；真实模型端到端未测）。

**决策：** 三条一起立，因为它们判的是同一件事——「哪个场景预注入哪几个 Skill」在系统里只有一个存放处和一条写入路径。

1. **绑定只存在 Profile 的 `rules.json` 里。** 不新开配置表、不放进 UI 状态或 localStorage。规则包随 Profile 挂载（D-054），所以「切换 Profile = 切换预注入集合」这条等式自动成立，不需要额外的同步机制。
2. **界面整表提交，后端整表替换。** 前端维护草稿，保存时提交「界面上出现过的场景」整张表；后端 `set_skill_bindings` 只替换 `skill_bindings` 并复跑 `validate()`，`global` / `scenes` / `profile` 逐项保留。不做增量命令，也不允许界面绕过校验直写文本。
3. **配不出来的绑定不该靠手写 JSON。** 规则资产页给出一行式勾选表；`allowed_skills` 由后端下发，避免前端另存一份技能名单。基础标准下整块不渲染，后端同样拒绝且不建目录（沿用 D-057 的第一条）。

**理由：**

1. **一个真源比两条同步链可靠。** 若把绑定另存一份（例如 UI 侧），切换 Profile、导入 Profile、手改规则文件这三个动作都会让两份数据分叉，而分叉后没有任何界面能说清「现在到底注入什么」。绑定本来就属于「这个 Profile 的规则」，放在规则包里最自然。
2. **整表替换让「保存」变成一个可回滚的动作。** 每次保存都走 `write_profile_rules` 的备份 + 原子写，旧文件留成 `.bak-<epoch>`；增量更新则会出现「某一次点击写坏一项，但要靠比对才知道」的情况。
3. **校验只在一处。** `validate()` 已限制每场景 `max_injected` 在 1..=3、绑定数不超过上限、技能必须在 `ALLOWED_SKILLS` 内且不重复。界面只负责「点满 3 个就禁用其余片」这种即时反馈，真正的拒绝在宿主——前端门禁失效也不会写出越界文件。
4. **新 Profile 不该被迫先装行业规则。** 规则文件不存在时用 `profile_starter::rules_text` 的起步骨架打底，用户选三个 Skill 就能存下一份「只有绑定、没有行业内容」的规则包。若强行要求先「恢复默认规则包」，等于让每个想自定义的人先接受一套别人的业务规则。
5. **空选择要能和「没配过」区分。** 空数组写进映射而不是删键：装配侧对两者处理一致（都不预注入），但文件里能看出用户动过这一行，将来做「按场景恢复默认」时才有依据。

**为什么不做「绑定放进 Profile 声明 `decl.yml`」：** 声明描述的是场景与展示，规则包描述的是行为约束；绑定决定的是「往上下文里注入什么」，属于行为侧。放进声明会让「只读巡检」和「准入策略」两条链都要解析展示文件。
**为什么不做「界面直接编辑 JSON 就够了」：** 那一页的 JSON 编辑保留（高级用户仍可整包改），但把日常操作留在手写 JSON 上，等于要求用户记住 `weekly-note` / `weekly-report` 这类键名和 `max_injected` 的含义，这与「切过去就是专属工作台」的产品边界相悖。
**为什么不上「每个场景任意数量」：** 预注入是底线，不是清单。注入越多越吃上下文，也越容易和模型自己的判断打架；上限 3 与 108 定的「场景只绑必要的、其余按需加载」一致。真要放宽，应先有实测证据说明 3 不够。

**证据：** `desktop/src-tauri/src/profile_rules.rs:300`（`allowed`）、`:363`（`BindingChoice`）、`:374`（`set_skill_bindings`）；`desktop/src-tauri/src/lib.rs:2120`（命令）、`:2132`（`save_skill_bindings_into`）、`:5000`（注册）；`desktop/src/SettingsPanel.tsx:3174`（区块）、`:1091`（`saveBindings`）；`desktop/src/settings-panel.css:810`（`.binding-block`）；`tests/verification/desktop/evidence/od-arch-129/facts.json`（24/24）；`cargo test --offline --lib` 488 passed。

**复审触发：** ①实测出现「某些场景确实需要绑定 4 个以上 Skill」（需重新论证上限，并考虑按需加载与预注入的分界）；②需要「某场景显式排除某 Skill」或「按周 / 按日程切换绑定」（绑定表需升级结构，`max_injected` 不足以表达排除）；③绑定需要在不用重启的前提下对进行中的会话生效（当前是下一轮提交生效）；④出现「界面保存后规则文件里其它字段被改动」的实测（说明整表替换的边界被破坏）。


### D-057（2026-10-29，OD-ARCH-128 已实施）：干净底座零写入收口，插件登记以安装成功为前提，巡检与装配同源

**状态：** 已实施（`profile_assets.rs` 的 `parse_plugin_spec` / `normalize_plugin_input` / `AddPluginReceipt` / `add_plugin` 与 `inspect_custom` 插件段、4 个新单测；`lib.rs` 的 `save_rules_into` 边界与 `profile_plugins_add` 命令、2 个新单测；`SettingsPanel.tsx` 的声明窄条与基础标准禁用保存；窗口验收 27/27 通过；真实模型端到端未测）。

**决策：** 三条一起立，因为它们判的是同一件事——「这个 Profile 需要什么」在系统里只能有一个可信来源。

1. **基础标准零写入。** `standard` 为真时，规则保存、恢复默认规则包、声明插件三类写入一律在函数第一句拒绝，**不解析、不建目录、不落盘**。基础标准只承载 UI 与 DSH 底座，任何业务规则的存在本身就是「切到定制 Profile」的标志。
2. **插件登记以安装成功为前提。** 声明插件走「先探测 → 缺才装 → 装成功后写登记表」。本地已就绪只补登记、不联网；装失败时登记表逐字节不动。登记表代表「这个工作台需要它」，不代表「它已经装过」。
3. **巡检与装配同源。** 只读巡检的插件清单是「登记表 ∪ 磁盘探测」，与装配时用的判定一致；巡检路径不回写登记表、不安装任何东西。

**理由：**

1. **干净底座是分水岭，不是偏好。** 用户可以接受「基础标准下什么都没有」，不能接受「什么都没装，但已经有规则在生效」。规则是准入策略的输入（`current_rule_policy` 从同一路径读），所以判断必须放在任何写盘机会之前——`write_profile_rules` 的第一句就是 `create_dir_all`，晚一步拒就已经留下一个空 Profile 目录。
2. **界面门禁不能代替后端判定。** 前端 `isCustomAssetProfile` 只是不渲染那一行，命令本身仍可被调用。三处入口（基础标准、出厂 Profile、未登记目录）都在后端拦，前端门禁只是减少无效操作。
3. **失败的安装不该变成依赖。** 若先登记再安装，一旦安装失败（网络、包名不存在、pnpm 构建脚本被拒），界面会长期显示一条永远补不上的依赖，「缺件自动补齐」也会反复重试同一个坏包。反过来先装后登记，最坏情况是「装好了但没登记」，下一次声明即可补上，且探测会说真话。
4. **两个来源是历史包袱，不是设计。** 登记表是装配与补装的真源，磁盘是事实。用户会在命令行装插件，此时两者不一致；只读其中一个，就会出现「设置页说 0 项、切换时却加载了」这种自相矛盾。并集只是把已知事实合起来，不引入第三个真源。
5. **包根归一必须在入口做一次。** 登记表与补丁里会出现子路径与版本写法（OD-ARCH-119），而 `install_plugin` 只认包根。放到入口归一，后续所有比较（去重、界面 key、安装参数）自然一致；放到各处零散处理，迟早有一处漏掉。

**为什么不做「基础标准也能试装插件」：** 那需要在「干净」之外再定义一个「临时污染」状态，用户无法从界面分辨自己现在处于哪一种。真要试，应另立一个不落登记表的会话级通道，并显式标注它是临时的。
**为什么不做「声明即登记、安装交给后台」：** 那会让「已声明但从未装成」的条目无限累积，且用户点了一次按钮却得不到任何失败回执，违反「如实说明」这条口径。

**证据：** `desktop/src-tauri/src/profile_assets.rs:1703`（`parse_plugin_spec`）、`:1726`（`normalize_plugin_input`）、`:1794`（`add_plugin`）、`:1231`（`inspect_custom` 插件并集段）；`desktop/src-tauri/src/lib.rs:2112`（`profile_rules_save`）、`:2120`（`save_rules_into`）、`:1950`（`profile_plugins_add`）、`:4943`（命令注册）；`desktop/src/SettingsPanel.tsx:871` / `:2337`；`tests/verification/desktop/evidence/od-arch-128/facts.json`（27/27）；`cargo test --offline --lib` 480 passed。

**复审触发：** ①用户提出「基础标准下临时试装一个插件」的真实诉求（需另立会话级通道）；②需要在声明插件的同一步里同时改 `package.json` 版本约束（届时登记表要带版本策略，而不只是记录）；③出现「登记表与磁盘探测结果长期不一致且无法解释」的实测（说明有第三处写入点漏管）；④插件数量增长到需要分组 / 排序 / 启用停用时（登记表需要升级 schema）。


### D-056（2026-10-29，OD-ARCH-127 已实施）：Profile 迁移以「包」为单位，校验先于落盘、同名不覆盖、插件不进包

**状态：** 已实施（`profile_lifecycle.rs` 的 `export_bundle` / `verify_bundle` / `import_bundle` / `list_exports` 与 7 个单测；`lib.rs` 的 4 条迁移命令；`SettingsPanel.tsx` 的导出 / 导入 / 迁移包区块；窗口验收 31/31 通过；真实模型端到端未测）。

**决策：** 一套自定义 Profile 能整包带走、能在别处装回来。迁移单位是一个自包含的单文件 JSON 包（`omnidesk.profile-bundle.v1`，后缀 `.omniprofile.json`），包内只含白名单文本配置：DSH 侧 `package.json` / `cordis.yml` / `cordis.patch.yml` / 可选两个 pnpm 文件，应用侧 `decl.yml` / `rules.json` / `categories.json`，以及 `name` / `label` / `created_at` / `origin` / `plugins`。

**理由：**

1. **「包」而不是「目录拷贝」。** `node_modules` 是可执行二进制，跨架构 / 跨平台不可移植；打进去得到的是一份「看起来装好了、实际加载不了」的 Profile，比没有更糟。插件清单随包走，安装仍由 DSH 官方通道按平台执行。
2. **JSON 而不是 tar。** 内容全是 KB 级文本，单文件 JSON 明文可审阅、可手工抢救；离线构建不必新增归档依赖（仓库锁文件里没有可用 crate）。
3. **校验全部前置且只读。** 包大小、schema、成员数、名字合法性、单段文件名白名单、字节数、SHA-256、四类内容解析，任何一项失败磁盘零变化。校验和落盘分成两个函数，避免「边写边发现坏了」。
4. **同名一律拒绝。** 合并两套工作台的规则、场景、Skill 绑定不可逆；同名时给出「换名重试」通道（`rename_to`），不提供覆盖选项。
5. **落盘可回滚。** 临时目录 → `rename` 到位 → 登记表最后写；任一步失败清掉临时与已落盘目录。登记表先写会让软件里出现指向不存在目录的条目，是更糟的失败形态。
6. **`categories.json` 的 `profile` 字段随目标名重写。** 它是分类表的归属键；不改写则导入后切过去被判成别人的表。
7. **插件不进包，导入路径不联网。** 导入只把清单写进登记表，缺件由既有 `required_plugins` / `ensure_plugins` 通道补装。
8. **导出固定落 `<应用数据根>/exports/`，不弹系统保存框。** 结果可复现、少一次对话框，capabilities 因此保持最小集（无 `dialog:allow-save`）。

**为什么不做「导出整个数据根」：** 那会把会话历史、线程、缓存、凭证引用一起带走，扩大数据边界；而且这些不是「工作台配置」，在别的机器上未必可读。
**为什么不做「导入即覆盖同名」：** 覆盖会丢掉当前同名 Profile 的全部资产，且没有撤销路径。125 的「恢复不覆盖」已经确立同一口径。
**为什么不做云端同步或 Profile 市场：** 迁移是用户自己拿文件走，不需要账户体系；云端同步会引入凭证、版本与冲突合并三类新问题。

**证据：** `profile_lifecycle.rs:1008` 起（`BUNDLE_SCHEMA` 至 `import_bundle`，约 500 行）、`list_exports` 在 `:1107`；`lib.rs:1804` / `:1827` / `:1859` / `:1871` 四条命令；`SettingsPanel.tsx` 的 `exportProfile` / `importProfile` / `pickImportFile` 与迁移包区块；`tests/verification/desktop/evidence/od-arch-127/facts.json`（31/31）；`cargo test --offline --lib` 471 passed。

**复审触发：** ①出现跨架构或跨 DSH 版本迁移失败的实测（届时包内需要版本约束字段与兼容矩阵）；②用户提出「把会话历史 / 成果文档一起搬」的诉求（那属于数据备份，不是 Profile 迁移，需另立决策）；③需要「导入时合并同名」的真实场景；④导出目录累积到需要清理入口。


### D-055（2026-10-29，OD-ARCH-126 已实施）：显示名与 Profile 标识分离，改名只动两处显示名

**状态：** 已实施（`profile_lifecycle.rs` 的 `rename_label` 与 `RenameReceipt`、5 个单测；`lib.rs` 的 `profile_rename` 命令；`SettingsPanel.tsx` 的行内改名；窗口验收 26/26 通过；真实模型端到端未测）。

**决策：** 「改名」改的是**显示名**，不是 Profile 的身份。显示名的真身只有两处——`index.v1.json` 里的 `ManagedProfile.label`，与 `profiles/<name>/decl.yml` 里的 `display_name`。改名只动这两处；目录名、`--profile` 标识、`rules.json` 的 `profile` 字段、Skill 归属、插件清单、分类表、会话目录一律不动。

**理由：**

1. **目录名是四类引用的键。** `--profile` 传目录名，`index.v1.json` 的 `name`、`rules.json` 的 `profile`、DSH 侧 `profiles/<name>/`、Skill 归属判断全部以它为键。改名若连带搬目录，四处引用要同步改写，任何一处漏改的表现都是「名字对了、资产全没了」——一个用户无从排查的失败。
2. **两份真身必须同时改，否则界面自相矛盾。** 登记表管顶栏弹层与设置页列名，声明管场景页与资产页标题。只改一处，用户会看到同一个工作台在两个地方叫两个名字。
3. **宁可整体拒绝，不留半套名字。** 声明解析或校验失败、登记表写不回去，都整体失败并还原：声明先写（留 `.bak-<epoch>` 备份），登记表失败时用备份还原声明。最坏情况停在「声明已改、登记未改」，界面显示旧名，磁盘上有一份可还原的备份，可重试、可手工修。
4. **逐行替换而非整份重写。** 只替换顶层 `display_name:` 那一行，保留用户手写的注释、缩进与字段顺序；写出的新文本再走一次解析 + `validate` + 回读比对。因为这是文本替换而不是 YAML 序列化，第二遍校验是正确性的唯一保证。
5. **出厂 Profile 与未登记目录不许改名。** 出厂 label 来自编译期映射（`profile_choice::friendly_label`），写登记表不生效；未登记目录是历史遗留，改了等于给一个软件里看不见的 Profile 起名字。

**为什么不做「改名时同步搬目录」：** 那会让改名从两次小文件写入膨胀成一次牵动四类引用、九类资产目录的迁移，需要事务、回滚与中断恢复。收益只是一个更好看的目录名，而用户看的一直是显示名。
**为什么不做「改 Profile 标识（name）」：** 那是「换身份」，语义上是先建新 Profile、复制资产、再把旧的移入回收站。把它伪装成改名会让用户以为只是换了称呼，实际却换了一套绑定。
**为什么不允许显示名含英文双引号与 `#`：** 声明是受限 YAML 子集，`#` 是行尾注释起点、英文双引号无转义写法，写进去会得到一份解析不回来的声明。含单引号时加双引号。其余常见输入（中文、空格、括号、破折号）都支持，多行粘贴压成单行空格而不是报错。

**证据：** `profile_lifecycle.rs` 的 `rename_label`（约 874 行）、`with_display_name`、`display_name_line`、`clean_display_label`；`lib.rs:1765` 的 `profile_rename`；`SettingsPanel.tsx` 的 `startRename` / `saveRename` / 行内渲染；`tests/verification/desktop/evidence/od-arch-126/facts.json`（26/26）；`cargo test --offline --lib` 464 passed。

**复审触发：** ①用户提出「想把 Profile 目录名也一起改」的真实诉求（届时需要为四类引用设计迁移与回滚）；②出现「同一 Profile 在不同窗口需要不同显示名」的场景（那说明显示名该进会话层而非 Profile 层）；③Profile 导入 / 导出落地时，显示名要能随包搬运且不覆盖本机同名条目；④用户需要在软件里清理 `.bak` 备份文件。


### D-054（2026-10-29，OD-ARCH-125 已实施）：回收站是软件内的恢复通道，不是文件系统潜规则

**状态：** 已实施（`profile_lifecycle.rs` 的 `TRASH_FILE` / `write_trash_meta` / `list_trash` / `restore` 与 `remove` 改造；`lib.rs` 的 `profile_trash_list` / `profile_trash_restore` 与 `omni://profile-registry` 事件；`SettingsPanel.tsx` 的回收站区块；窗口验收 24/24 通过；真实模型端到端未测）。

**决策：** 「移除 Profile」是**可逆**操作，恢复必须是软件内的、一键的、纯本地的，不依赖用户理解文件系统。具体四条：

1. **元数据随目录一起走。** 移除时在被改名的目录里写 `trash.v1.json`（`omnidesk.profile-trash.v1`），记录 `name` / `label` / `created_at` / `origin` / `plugins` / `trashed_at`。目录名只能解析出 name，显示名与来源信息一旦丢了就永久丢了——「恢复」若还原不出原来的样子，就不是恢复。
2. **恢复纯本地、不联网、不覆盖。** 两次 `rename` 加一次登记写回；出厂名、已登记同名、目标目录已存在三种情况一律拒绝。不自动合并两个目录：合并是不可逆的资产混淆，宁可让用户看见失败原因。
3. **元数据不进正式 Profile。** 恢复成功后删除目的目录里的 `trash.v1.json`。曾经被移除过不该成为 Profile 的永久属性。
4. **清单变化必须广播。** `omni://profile-registry` 由 `profile_create` / `profile_remove` / `profile_trash_restore` 发出，顶栏订阅重读。这条是实测发现的真实缺陷：登记与磁盘都对，唯独列表是旧的，用户切不到刚恢复的 Profile。

**为什么不做「永久删除 / 清空回收站」：** 那是不可逆动作，需要与「移除」明确区分的确认流程，且用户本轮没有提出。回收站的存在本就是为「先别删干净」留的余地；在同一轮里给它配一个一键清空入口会把这份余地抵消掉。

**为什么不做「恢复时若同名就覆盖」：** 覆盖会丢掉用户当前同名 Profile 的全部配置、场景、规则与 Skill，且没有撤销路径。同类拒绝（`profile_create` 也拒同名）已经确立了这个口径。

**为什么不自动恢复、要靠用户点：** 移除是用户的明确动作，恢复也应是的。自动恢复会让「移除」变成一个过几秒自己撤销的假动作，用户无法依靠它清理列表。

**证据：** `profile_lifecycle.rs:481` 的 `write_trash_meta`、`:492` 的 `name_from_trash_id`、`:527` 的 `list_trash`、`:605` 的 `restore`、`:713` 的 `remove`；`lib.rs:81` 的 `PROFILE_REGISTRY_EVENT`；`tests/verification/desktop/evidence/od-arch-125/facts.json`（24/24）；`cargo test --offline --lib` 459 passed。

**复审触发：** ①用户提出「清空回收站」或「永久删除」的真实诉求；②出现跨设备/跨机器迁移 Profile 的需求（届时元数据要能独立于目录搬运）；③回收站条目数量增长到需要分页或按时间清理；④出现「恢复时想合并同名 Profile」的真实场景，需重新评估拒绝口径。


### D-053（2026-10-29，OD-ARCH-124 已实施）：插件自愈有三个触发点，装配永不联网

**状态：** 已实施（`profile_assets.rs` 的 `missing_plugins`；`lib.rs` 的 `maybe_autofill_plugins_on_startup`、`append_profile_assets_log`、`.setup()` 接入点；`TopNav.tsx` 的空状态兜底；`SettingsPanel.tsx` 的开关文案；窗口验收 14/14 通过；真实模型端到端未测）。

**决策：** 「补齐 Profile 需要的插件」这件事有三个触发点——用户手动点「安装」、切换 Profile 之后、应用冷启动之后。三者共用同一张清单（`required_plugins`）、同一个判据（`should_auto_install_plugins`）、同一个安装通道（`dsh plugin --profile <p> add`）、同一个总开关（`profile_auto_install_plugins`，默认开）。而**装配**（写配置清单、cordis 补丁、场景声明、规则、Skill）永远不联网，联网只发生在明确的那一次插件安装里。

**四条子决策：**

1. **启动路径只探测，不安装。** `missing_plugins` 是纯读函数（多候选目录查 `package.json`，不联网、不写盘、不建目录）；确认缺件后才起后台线程。理由是启动必须快且可离线：探测是毫秒级，安装是几十秒到几分钟。窗口实测首启到插件就位期间界面可交互。
2. **基础标准恒不装。** `required_plugins` 与 `ensure_plugins` 对 `profile == standard` 都硬编码返回空，不依赖界面文案；`maybe_autofill_plugins_on_startup` 在探测之前就短路。这样「OmniDesk 是干净底座」这条边界只靠代码即成立，不必靠用户记得关开关。
3. **一个总开关统管切换与启动。** 不给冷启动另造开关。用户对「要不要自动联网装东西」只应做一次决定；拆成两个开关会出现「切换时装、启动时不装」这种没人能解释的状态。
4. **装失败必须让用户看见。** 后台自愈的默认表现是无感（装齐只给一句回执），但缺件卡必须在没有「切换回执」的情况下也能从空状态建出来——冷启动时用户根本没打开过 Profile 弹层。这是 124 唯一的前端改动，也是最容易漏掉的一环：后端做对了、用户仍不知道发生了什么。

**为什么不做「启动时同步装完再开窗」：** 那会把「双击图标到能用」的时间里塞进一次网络安装（实测 121 的真装耗时 47–115 秒）。用户对启动慢的容忍度远低于对后台补齐的容忍度，而且网络不可用时会变成「软件打不开」。

**为什么不做「缺件就自动降级到基础标准」：** 缺一个插件不等于整个 Profile 不可用——场景声明、规则、Skill 仍然是齐的，多数能力照常工作。静默降级会让用户以为自己的 Profile 不见了，比缺一个插件更糟。正确做法是照常进入该 Profile，把缺件摆到台面上并后台补。

**证据：** `profile_assets.rs` 的 `missing_plugins` / `required_plugins` / `ensure_plugins`；`lib.rs:1441` 的 `maybe_autofill_plugins_on_startup`、`lib.rs:1494` 的 `append_profile_assets_log`、`lib.rs:4795` 的 `.setup()` 接入；`settings.rs:217` 的 `profile_auto_install_plugins`（默认 true，settings.rs:204）；`tests/verification/desktop/evidence/od-arch-124/facts.json`（14/14，含首启、删包重启、开关关闭、基础标准四条路径）；回归 121（20/20，两次真装 47.2 / 69.2 秒）与 123（31/31）。

**复审触发：** ①出现「用户希望启动就阻塞装完」的真实诉求；②DSH 官方插件通道新增批量 / 离线安装能力，可以显著缩短耗时；③出现需要按场景而非按 Profile 判断插件是否必需的场景；④开关被拆成两个的诉求出现时，先回头读本条的「一个总开关」理由。

### D-052（2026-10-29，OD-ARCH-123 收尾自查结论）：数据目录与会话历史是「机器级」，不随 Profile 走

**状态：** 现状确认（未改代码）。核查点：`settings.rs` 的 `artifact_root` / `library_root` / `knowledge_vault_root` 三个字段各只有一个全局值；`thread_store` 的根是 `<应用数据根>/threads`，同样不带 Profile 名；引擎侧 DSH 会话目录是 `<dsh_home>/sessions/<按 cwd 分目录>/`，按工作目录而不是按 `--profile` 分堆。也就是说：切 Profile 会换掉场景声明、规则、Skill、插件、分类表，但**不会换掉成果根 / 库根 / 知识库根 / 历史会话。

**决策：** 这几项**有意不跟随 Profile**，保持机器级单值。

**理由：**

1. **数据是用户的，不是 Profile 的。** 用户换 Profile 是想换「用什么规则干活」，不是想把上周的周报和知识库一起搬走。按 Profile 分目录会让同一批真实资料在切换后「消失」，而磁盘上并没有任何东西被删除——这是最难排查的一类假故障。
2. **切换必须是可逆且无损的。** 109/121/122 定的是「切过去就装配好」，装配的是可再生的资产（声明、规则、Skill、插件）。数据和会话不可再生，把它们卷进切换路径，就得为「切回基础标准后成果去哪了」设计迁移、回滚与提示，代价远大于收益。
3. **知识库在 P1 就是只读外部目录**（D-031）。让它随 Profile 变，等于让「同一个 Profile 在两次切换后指向不同的库」，而界面上的搜索与引用会静默换源。
4. **会话历史按 cwd 归档是 DSH 的口径**，OmniDesk 不改 runtime。要让历史按 Profile 隔离，只能在宿主侧过滤展示——那会造出「引擎里还在、列表里看不见」的分裂。

**代价与已知限制：** 同一台机器上的多个 Profile 共享成果根与历史会话列表；一个「工作」Profile 和一个「生活」Profile 会看到同一批会话。想彻底隔开，正确做法是给不同用途配置不同的成果根与库根（设置页已可改，且切换 Profile 不会覆盖这两项设置），而不是让平台按 Profile 自动改写路径。

**为什么不做「切换时自动换根」：** 那需要在每个 Profile 里再存一份路径配置，并为「目标路径不存在 / 不可写 / 落在禁区」设计整套回退。切换本身的语义会从「换规则」膨胀成「换数据视图」，与用户「Profile 是定制、OmniDesk 是干净底座」的分工不符——干净底座恰恰意味着数据位置由用户在设置页显式决定，平台不替他猜。

**证据：** `settings.rs:45-58`（三个 `Option<String>` 单值，`set_artifact_root` / `set_library_root` / `set_knowledge_vault_root` 都是整文件改写同一份 `settings.v1.json`）；`app_paths.rs:102`（`threads: root.join("threads")`）；`engine_supervisor.rs:305`、`:324`（引擎只把 `profile` 传给 DSH，不传数据根）；实测 `~/OmniDesk/runtime/dsh-home/sessions/` 下按 cwd 分 7 个目录，无 Profile 维度。

**复审触发：** ①用户明确要求「不同 Profile 用不同成果根」；②出现「同一台机器多使用者、需要数据级隔离」的真实场景；③DSH 官方把 sessions 改成按 Profile 隔离，届时宿主侧要与之一致；④知识库升到 P2 支持多根时，重新评估根与 Profile 的关系。


### D-051（2026-10-29，OD-ARCH-123 已实施）：声明热重载只开在「应用内保存」，基础标准不落声明

**状态：** 已实施（`lib.rs` 的 `PROFILE_DECL_EVENT` / `profile_decl_save` / `save_decl_into`、`App.tsx` 的事件订阅、`SettingsPanel.tsx` 的 `declStandard` 提示与禁用与「切换 Profile 即重读声明」）；真实窗口验收 31/31 通过；真实模型端到端未测。

**决策：** 场景声明决定 Dock 上挂什么入口。它有两种变更来源，处理方式必须不同：**用户在设置页点「校验并保存」**属于应用内的、经过解析校验与备份的变更，应当在保存成功后立即生效；**用户在应用外部手改或删除文件**属于应用看不见的变更，只能提示、不能热重载。同时，基础标准（`omnidesk-base`）作为干净底座，不允许存在声明文件，保存请求在写盘之前就被拒绝。

**三条子决策：**

1. **热重载只走应用内保存这一条路。** 应用内保存成功后 `emit` `omni://profile-decl`，界面收到即清掉漂移提示并重读声明。外部手改仍由 5 秒指纹轮询报 `modified` / `missing`，不重载。理由：谁改的决定界面该不该跟着变——用户刚点完保存，界面还按旧入口显示，等于告诉用户刚保存的东西没生效；而外部手改若也热重载，「磁盘上是什么」与「界面是什么」会悄悄脱钩，用户在排查问题时失去唯一的判断依据（052 定的可复核边界）。
2. **基础标准的拒绝必须发生在建立目录之前。** `save_decl_into` 的 `standard` 短路是第一句，早于 `create_dir_all`。校验失败同口径：一字节都不写。这样「基础标准是不是干净底座」可以只靠「`profiles/omnidesk-base/` 在不在」复核，而不必读文件内容。
3. **前后端用同一个标准判据。** 后端走 `profile_asset_scope`（运行中引擎实例的 Profile），前端 `declStandard` 用 `choice.standard === choice.effective` 并在 `profileEpoch` 变化时重置。禁用按钮与拒绝保存必须是同一件事，否则迟早分叉成「界面上不能点、接口上能写」或反过来。

**为什么不在基础标准下写一份空声明：** 空文件也会让 `profiles/omnidesk-base/` 这个目录存在，之后「底座是否被污染」就不再是个可以一眼看清的问题。干净底座的价值在于它可被验证，写一份「无内容」的占位文件等于亲手毁掉这个验证点。

**为什么不做「外部改动自动热重载」：** 编辑器保存、脚本改写、同步盘回滚都可能触发，界面会在用户没操作的情况下换掉入口；一旦解析失败还会掉回内置入口，用户很难分辨「我改坏了」与「应用读错了」。提示条 + 显式「重新读取」能把决定权留在用户手里。

**证据：** `cargo test --offline --lib` 451 passed（新增 3）；`--tests` 12 个 test binary 全 ok；`pytest tests -q` 89 passed / 30 subtests；`npx tsc --noEmit`、`npm run build`、release 构建通过；真实窗口 `preview_profile_decl_hot_123.py` 31/31（`evidence/od-arch-123/`），回归 `preview_profile_starter_122.py` 38/38、`preview_profile_custom_118.py` 26/26、`verify_decl_restart_hint.py` 6/6。

**复审触发：** ①要做多窗口同步（届时 `emit` 的窗口范围与去重需要重新设计）；②用户明确要求「外部改文件也自动生效」，需同时给出解析失败时的回退与提示方案；③声明开始承载入口以外的内容（例如 Skill 绑定），热重载的影响面不再是纯界面；④真实模型端到端暴露「保存后入口与引擎状态不一致」。

**附：切换 Profile 后设置页必须当场重读声明（同轮审查补的第四条）。** 切换 Profile 时设置页清空各分页缓存，分类 / 能力 / 资产 / 规则都靠自身分页「打开时才读」的 effect 兜底；场景声明没有分页级兜底，它随「对话分类」页一起渲染。只清缓存会让用户停在该页切换 Profile 后一直看到空编辑框，而磁盘上 `decl.yml` 刚由装配写好。因此「清缓存」与「重读声明」绑定成同一个动作：哪一天有人想把这处 `refreshDecl()` 拿掉，等于让界面重新开始说假话。


### D-050（2026-10-29，OD-ARCH-122 已实施）：自建 Profile 也要「体检看得见 Skill、起手自带骨架」

**状态：** 已实施（`profile_assets.rs` 的 `inspect_custom` Skill 巡检、新模块 `profile_starter.rs`、`profile_lifecycle.rs` 的起手分支、`lib.rs` 的 `profile_decl_starter`、`SettingsPanel.tsx` 的「填入起步模板」）；真实窗口验收 38/38 通过；真实模型端到端未测。

**决策：** 产品口径是「OmniDesk 本体干净，Profile 承载定制」。出厂 Profile 由清单装配，自建 Profile 由 `decl.yml` + `rules.json` 驱动。这两份文件既然决定了「切过去是什么工作台」，就必须满足两条：**用户能看见它声明的东西到底在不在了**，**新起一个 Profile 不该是空白**。

**四条子决策：**

1. **巡检与装配共用同一张 Skill 清单。** `inspect_custom` 走 `wanted_skills`，与 `materialize_custom` 完全同源，逐项复用 `expected_skill_files` + `inspect_skill`。此前巡检只看插件，`rules.json` 声明了 Skill 也看不见——用户删掉目录后，只有下一次切换才会被悄悄补回，中间这段时间界面在说谎。
2. **巡检永远只读。** 不建目录、不写 `.assets.v1.json`、不补任何文件。「打开设置页」不能改变磁盘状态，这是 109 定下的硬边界，本轮新增的 Skill 段同样遵守，并用单测 + 窗口实测双向验证。
3. **起手骨架是最小可改的一份，不是一套默认产品。** `decl.yml` 只给五个标准入口（工作台首页 / 工作记录 / 文案写作 / 项目跟踪 / 历史会话），`rules.json` 三块全空——没有行业规则、没有红线词、没有 Skill 绑定。零预注入是刻意的：预置行业内容会把 OmniDesk 变成某一行的专用工具，也违背用户「省 token、快回复」的要求。用户要什么自己在「规则资产」页加，或从别的 Profile 复制。
4. **只在两条入口产出，永不覆盖。** `create(copy_from = None)` 与用户手动点「填入起步模板」。已有文件一律跳过，已运行的自建 Profile 不会被自动塞一份声明——覆盖用户「故意不要场景」的选择比空白更糟。写前先用真实解析器自校验，写不出来就报错，不写半成品。

**为什么不在切换时补写声明：** 切换是「按清单装配」，不是「猜用户想要什么工作台」。自建 Profile 的声明属于用户资产，只有创建那一刻与用户主动点击时才该产生。这条与 109 的「切换只装配、不改内容」一致。

**证据：** `cargo test --offline --lib` 448 passed（新增 5）；`--tests` 12 个 test binary 全 ok；`pytest tests -q` 89 passed / 30 subtests；`verify_profile_assets_109.py` 41/41；`npx tsc --noEmit`、`npm run build`、release 构建通过；真实窗口 `preview_profile_starter_122.py` 38/38（`evidence/od-arch-122/`）。

**复审触发：** ①需要「旧自建 Profile 一键补骨架」的能力；②需要行业模板库或 Profile 市场，届时评估模板来源与校验；③多个 Profile 共用同一份 Skill 目录导致版本冲突；④真实模型端到端暴露「零预注入的默认体验不够用」。


### D-049（2026-10-29，OD-ARCH-121 已实施）：切 Profile 时后台自动补齐插件，安装命令必须有上界且能整组回收

**状态：** 已实施（`profile_assets.rs` 的超时执行器与 `install_plugin_with_timeout`、`settings.rs` 的 `profile_auto_install_plugins`、`lib.rs` 的 `should_auto_install_plugins` / `spawn_profile_plugins_autofill` / `profile_assembly_prefs(_set)`、`TopNav.tsx` / `SettingsPanel.tsx` 的事件订阅与开关）；真实窗口两路验收通过；真实模型端到端未测。

**决策：** OmniDesk 本体保持干净初始环境，Profile 携带自己的配置、场景、规则、Skill 与插件清单。切换 Profile 时按清单自动装配；插件若缺失，**切换先本地生效并立即返回**，缺件交给后台任务自动联网补装，结果用事件推回界面。默认开启，可关；基础标准恒不安装任何插件。

**四条子决策：**

1. **安装不能占据切换的同步路径。** 联网安装的耗时不可控（本次实测一次安装约 1–2 分钟，含 pnpm 解析与下载）。切换的语义是「本地配置已经换好」，把等待网络塞进去会让用户以为软件卡死。因此 `spawn_blocking` + 事件回传：命令返回时只保证本地落盘与旧引擎停止，插件结果稍后单独到达。
2. **安装命令必须有上界，且要收整组进程。** `INSTALL_TIMEOUT` 180 秒，`try_wait` 轮询 + deadline。**只 `kill` 子进程不够**：单测实测 `sh` 被杀后孙进程仍握着 stdout/stderr，收尾被拖到 30 秒。Unix 下用 `process_group(0)` 让命令自成进程组，超时 `killpg(SIGKILL)`；管道排空给 2 秒宽限，避免脱组进程把读线程钉死。非 Unix 退回 `child.kill()` 并如实标注。
3. **超时与失败必须如实回传，不冒充成功。** `InstallRun.timed_out` 独立于退出码；超时不走「pnpm 构建脚本放行后重试」分支（那条只对真实 `Ignored build scripts` 生效）。前端收到仍缺的结果就把缺件卡刷成最新清单并保留手动安装入口，绝不在失败时收起提示。
4. **默认自动，但要能关，且基础标准恒不装。** `settings.v1.json` 的 `profile_auto_install_plugins` 缺省为 `true`（旧文件不需要迁移）。关掉后行为与 114 一致：只提示缺哪些，由用户点「安装」。基础标准有两道短路——`required_plugins` 返回空表、`should_auto_install_plugins` 再判目标不等于标准——产品承诺不能只靠单点判断。

**为什么不在切换时弹模态等安装：** 安装可能失败、可能要几十秒到几分钟，模态会把「换个工作场景」变成一次阻塞交易。后台 + 事件 + 可关闭的提示，既让用户知道在做什么，也不挡他立刻开始下一条任务。这也与 OD-ARCH-097 定下的右下角状态条体例一致。

**回执位置（窗口实测修正）：** 回执原来绝对定位在徽标下方，会与弹层正文压字、右端被窗口边缘裁掉。现在弹层开着时回执显示在弹层顶部，弹层关着时才挂在徽标下方，并带 `aria-label` 供读屏读取。

**证据：** `cargo test --offline --lib` 443 passed（新增 8）；`--tests` 集成 2/1/13/6/5/10/21/4/3/1 全绿；`OMNIDESK_NET_TESTS=1` 联网端到端 1 passed（8.17s，装齐后重跑不再装）；`pytest tests -q` 89 passed / 30 subtests；`verify_profile_assets_109.py` 41/41；真实窗口 `preview_profile_autofill_121.py` 20/20（`evidence/od-arch-121/`，含开关开/关两路）；`npx tsc --noEmit`、`npm run build`、release 构建均通过。

**复审触发：** ①需要「事后发现插件被删就自动补」（本轮只在切换那一刻触发）；②安装耗时超过 180 秒成为常态，需要改成可配置或分阶段提示；③需要离线安装包，届时评估本地包来源与校验；④多 Profile 并行安装导致 registry 限流。


### D-012：DSH 会话恢复与 OmniDesk 任务恢复是不同能力
- 状态：已确定的设计边界；具体锁定版本能力须逐版本验证。
- 决策：分别描述历史可读、恢复既有 DSH session、确认中断任务状态、从断点继续任务；不能将 ACP session resume 等同于任务续跑。没有可靠终态证据时不得自动重放或伪报成功。
- 理由：现有 OmniDesk 适配器代码将非终态任务恢复为 unknown，明确不自动重放；ACP 恢复会话不能证明中断轮次结果。
- 影响：会话持久化设计须注明恢复保证、丢失窗口、事件完整性和版本兼容边界。
- 来源：engine/omnidesk_engine/acp_adapter.py、docs/OmniDesk-Engine-Interface-Test-Matrix.md。

### D-000：个人 MVP 先经独立审查，再进入试用
- 状态：OD-BUILD-002 在其范围内复验通过；完整 Tauri 工作路径待复核。
- 决策：作者自用不以 20% 节时为前置条件，但 MVP 必须通过关键代码边界审查及必要运行路径复核后，才进入严格受限的个人试用。OD-ARCH-001 的 R1–R3 与 OD-BUILD-002 补充的 R4 已有范围性通过结论；真实 Tauri 纵向路径、真实模型解释质量及授权适用范围仍分别受限或未验证。
- 影响：真实 Tauri 任务路径复核及适用授权边界明确前，不将现有 MVP 描述为可用于真实工作材料的日常工具。
- 来源：REVIEW.md、GOALS.md。

### D-001：OmniDesk 是独立个人工作台
- 状态：已确定。
- 决策：OmniDesk 有自己的任务体验、领域规则、数据组织与成果管理；不是 DSH 套壳、换皮或复制品。
- 理由：产品价值在于把专业工作组织成可靠、可复核的流程。
- 影响：DSH 的 UI、私有数据结构和运行时内部实现不得成为 OmniDesk 的产品界面或领域契约。
- 来源：GOALS.md 与归档的历史产品路线材料。

### D-002：DSH 是可替换的执行引擎依赖，Runtime 保持不变
- 状态：已确定。
- 决策：早期可以通过 OmniDesk 自有适配边界复用 DSH；不修改 runtime/ 内 DSH Runtime，不长期维护 Fork。
- 影响：任务、成果与领域规则应可独立于 DSH 保存和迁移。
- 来源：AGENTS.md、GOALS.md、docs/OmniDesk-Desktop-Architecture.md。

### D-003：当前复用最小任务外壳，单一试点验证
- 状态：已确定为当前实现方向；关键代码边界已有分项通过结论，完整 Tauri 使用路径待复核后再判断是否进入受限个人试用。
- 决策：共用任务生命周期；任务差异由各自模板/规则表达。先验证“脱敏数据分析与生态研判”；不建设通用 Agent 平台、工作流编辑器、Registry 或插件市场。
- 影响：周报、材料写作、项目管理目前不能因共用外壳而视为已实现或已获准处理真实数据。
- 来源：docs/OmniDesk-Task-Shell.md 与 tests/reports/personal-mvp-vertical-slice-report.md；实现须经 REVIEW.md 独立审查。

### D-004：安全与用途授权从严解释
- 状态：原则已确定；具体许可范围按用户提供的答复摘要记录。
- 决策：不得扩大推定许可。当前答复仅覆盖满足其脱敏条件、用于数据分析与生态研判的个人分析使用，并明确不得分发；其他用途、端点、工具、设备或环境按证据逐项判断。
- 影响：脱敏、提示词、启发式扫描不等于授权或代码强制控制。
- 来源：用户在本任务中的答复及 docs/OmniDesk-Authorization-and-DataFlow-Gap-Audit.md。仓库未声称持有授权原件。

### D-005：个人使用先于产品化量化门槛
- 状态：已确定。
- 决策：20% 净节省率不是作者开始个人使用的前提；使用中低负担收集体验和返工信息。扩大试用或产品化另作决策。
- 来源：GOALS.md 与用户确定的个人先试用原则。

### D-006：工作区差异必须保全
- 状态：持续有效。
- 决策：任何任务先记录 Git 状态；不重置、清理、覆盖或擅自提交用户/BUILDER 的已有改动。
- 来源：用户明确工作规则与 AGENTS.md。

### D-007：任务外壳可复用，专业能力分别界定
- 状态：已确定为设计原则，后续能力仍需分别实现和验收。
- 决策：周报、材料撰写、日常项目管理可共享基本任务生命周期、状态呈现与输入输出组织；领域规则、权限、模板、评测和授权须独立定义。当前只实现脱敏数据分析与生态研判试点。
- 影响：共用骨架不代表其他任务类型可执行，也不扩大用户转述的许可范围。
- 来源：GOALS.md、用户确认的产品范围。

### D-008：Skill 与 MCP 分工，适配层保持最小
- 状态：已确定。
- 决策：Skill 定义专业流程、规则、输入输出和质量检查；MCP 只承接确有需要且已获准的外部工具接入；Engine Adapter 负责最小任务生命周期与事件转换，不扩展为通用通信平台。
- 影响：MCP 细节不得扩散进领域工作流；不因协议演进预建通用层。
- 来源：用户确认的 OmniDesk 架构原则；GOALS.md。

### D-009：文件优先，数据库由实际瓶颈触发评估
- 状态：已确定。
- 决策：当前以 Markdown、JSON/YAML 与 Git 保存可版本化资产；仅在并发写入冲突、状态查询瓶颈或文件检索评测优化后仍不达标时评估 SQLite。向量库、图数据库不提前引入。
- 影响：达到触发条件只启动方案评估，不自动批准迁移或采用数据库。
- 来源：用户确认的 OmniDesk 架构原则；GOALS.md。

### D-010：产品化由收益、质量、意愿和痛点联合触发
- 状态：已确定为进入 Tauri 评估的门槛；当前尚未满足或验证。
- 决策：净节省工时超过 20%、质量与合规指标达标、至少一位同事明确愿意实际使用、且存在桌面应用可解决的真实痛点，四项需同时满足后才进入产品化评估；满足后仍需另行批准。
- 影响：个人 MVP 可先在审查通过和许可边界内自用，不以 20% 为前置条件；产品化门槛不扩大数据授权。
- 来源：用户确认的产品路线与 GOALS.md。

### D-013：会话存储按原始 cwd 分组，工作区/ACP 按 realpath；OmniDesk 必须规范化 cwd
- 状态：已确定（OD-ARCH-003 锁定版本源码证实）。
- 决策：DSH 会话**存储**按**原始 cwd 字符串**分组（`session-persistence-jsonl/format.ts` 的 `projectKey`），而**工作区注册表**与 **ACP `session/list`/`session/resume`** 按 `fs.realpath` 规范化后的路径分组。同一物理目录的别名写法与真实路径写法会产生两个存储项目目录，但共享同一工作区身份。OmniDesk 在向引擎提交或恢复任务前**必须对 cwd 做 realpath 规范化**，使存储分组与工作区/ACP 身份一致。
- 理由：这是“磁盘上有会话、界面里看不到/找不到”的已证实根因之一；修复只需规范化路径，**无需复制对话正文**。
- 影响：引擎适配层需要单一 cwd 规范化落点；不可解析路径按现有契约明确报错，不静默退化为字符串相等。跨写法 resume 本身由 DSH 的 realpath canon 允许，但分组仍会分裂。
- 来源：OD-ARCH-003（REVIEW.md 顶部同名章节），`packages/session/session-persistence-jsonl/src/format.ts`、`packages/workspace/workspace/src/{index,paths}.ts`、`packages/acp/acp/src/index.ts`。

### D-014：原生会话格式为已发布格式，DSH 内部状态不可当作可丢弃
- 状态：已确定（锁定版本文件事实）。
- 决策：锁定版本的会话格式 V4 已是**已发布**格式（`latestReleasedVersion: 4`、`evidenceTag: dsh-v0.2.0-rc.2`）。该版本文档明确写明 alpha/beta/rc 产品发布即建立已发布格式义务，GitHub 的 prerelease 标记并不会让持久化用户数据变成可丢弃。因此 v0.4 中“DSH 内部状态可丢弃”的表述不成立，隔离运行根中的会话属于不可随意丢弃的数据。
- 理由：已发布格式承担兼容义务；把原生状态当一次性缓存会低估迁移与丢失风险。
- 影响：任何迁移、覆盖、删除隔离运行根的会话都须单独评估并获用户明确授权；不得据“内部状态可丢弃”简化备份与保留策略。
- 来源：OD-ARCH-003；`runtime/deepseek-harness/docs/session-format-status.md`。

### D-015：恢复语义四分解，禁止无证据自动重放
- 状态：已确定（OD-ARCH-003 隔离脚本运行证实）。
- 决策：严格区分“历史可读”“恢复既有 DSH session”“确认中断任务状态”“从断点续跑”四种能力。原生 resume **只收束**中断轮次（补写 `step/end`、`turn/end`、`session/end-seed`），**不续跑**未完成轮次；中断轮次不留下 assistant 文本。没有可靠终态证据时不得自动重放或伪报成功。
- 理由：隔离一次性合成验证显示收束记录在 resume 时刻生成，而非中断时刻；`recover_task` 对非终态标 `unknown` 且不重放。
- 影响：会话持久化设计须注明恢复保证、丢失窗口、事件完整性与版本兼容边界。这是对 D-012 的锁定版本证据补强。
- 来源：OD-ARCH-003（`/tmp/arch003/out/restart-recovery.json` 等一次性运行输出）；`engine/omnidesk_engine/acp_adapter.py`。

### D-016：Rust 桌面宿主默认使用 ACP Profile
- 状态：已实施于当前未提交工作区；ARCHITECT 独立复核通过（计划范围，见 REVIEW.md）。宿主默认传递已由 `EngineConfig::from_env()` 直接单测证明。
- 决策：Rust EngineSupervisor 子进程默认 Profile 为 `acp`；显式 `OMNIDESK_DSH_PROFILE` 仍可覆盖。Web 开发入口使用的 `omnidesk-dev` 是另一条路径，不作为 ACP 子进程默认值。
- 理由：锁定的 `omnidesk-dev` 是 Web bundle，不能响应宿主预期的 ACP stdio 握手。
- 影响：需保持默认值测试经过 `EngineConfig::from_env()`、`child_env()` 和 `initialize_params()`；不能只凭引擎自身默认值或手动注入环境变量验收。
- 来源：OD-BUILD-003 实现与 REVIEW.md 独立审查；补齐计划见 PLANS.md OD-BUILD-004。

### D-017：端点准入暂无宿主可核实事实，保持默认拒绝
- 状态：已确定（OD-ARCH-009 源码审计结论）；实现方案待批准。
- 决策：在存在宿主可核验的端点、服务商、设备、运行环境与用途书面证据之前，设计与验收要求是默认拒绝；仅隔离 `DSH_HOME` 不构成端点隔离，脱敏与提示词也不构成准入。**该拒绝要求尚未在主工作区的所有入口核实实现**（OD-ARCH-009 独立复核）；因此不得把它当作已落实的代码保护。
- 理由：`EngineChannel::spawn` 与 `serve.py` 均继承完整宿主环境，`DEEPSEEK_BASE_URL`、凭证与代理变量可改变数据去向；`OMNIDESK_DSH_PATCHES` 等普通环境变量可注入 provider/baseURL；DSH 默认挂载 web、bash、fs 与遥测通道。
- 影响：未来若实现，须在宿主构成白名单子进程环境，校验实际生效端点与 patch 内容，合成模式限定回环且不得同时持有真实凭证；无有效证据即拒绝启动。评估方案不等于批准实现。
- 来源：OD-ARCH-009（STATUS.md、REVIEW.md），`desktop/src-tauri/src/engine_ipc.rs`、`engine_supervisor.rs`、`engine/omnidesk_engine/serve.py`、`runtime/dsh-runtime/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml`。

### D-018：新成果默认落 OmniDesk 数据区，旧 OmniDeskData 成果保持原样- 状态：已实施于当前未提交工作区；主体代码审查及 OD-ARCH-012 失败清理补充验证均已通过（见 REVIEW.md）。
- 决策：桌面新生成的离线成果与分析成果默认写入 `~/OmniDesk/workspace/artifacts`；`OMNIDESK_LOCAL_DATA_ROOT` 仍可显式覆盖，供隔离测试使用。旧 `~/OmniDeskData/projects/Omnidesk/analysis` 仅作为历史位置，其中的既有文件**不读取正文、不迁移、不改名、不覆盖**。
- 理由：此前默认值指向旧 OmniDeskData 路径，会让新成果与旧试点数据混在一处，既难说明归属，也让「迁移」与「继续使用」产生歧义。改为明确的 OmniDesk 位置，同时不动既有文件，是最小且可回退的边界。
- 影响：**不构成资产统一已完成。** 旧目录仍可能持有真实成果，是否迁移须另行评估并经用户明确授权。两份保存路径共用同一个写入函数：`create_new` 防覆盖，写入/刷盘失败时删除本次半成品。
- 来源：OD-ARCH-011；`desktop/src-tauri/src/task_shell.rs`（`DEFAULT_LOCAL_SUBDIR`、`resolve_local_data_root`、`write_new_file_durable`）及对应单元测试。

### D-019：对话为中枢；三类场景由模型起草，代码只做确定性与边界
- 状态：产品方向已确定（OD-ARCH-026，用户已批准执行）；实现位于当前未提交工作区，待 ARCHITECT 独立复核。
- 决策：首页以模型对话为主要工作入口，左侧悬浮图标进入周报与随记、文案写作、项目跟踪。三类场景共享同一交互骨架与任务生命周期，各自由**可编辑、带版本**的流程包（`omnidesk.offline-flows.v1`）规则驱动起草。内容整理与提炼由模型完成；代码只负责权限、任务状态、文件读写、来源记录、日期/状态计数/逾期判定等确定性工作与文件边界控制。成果只能来自模型初稿并经人工确认后保存，不得用本地模板拼接冒充模型产出；确定性输出单独成栏、标注「代码计算」，不作为成果。模型权限首次严格关闭，用户可按自身授权在设置中逐项开启，由宿主在提交时强制执行。
- 理由：OD-ARCH-025 独立复核判定旧形态（首页仪表盘 + 本地确定性汇总）不是用户需要的 AI 工作台，且本地汇总不能冒充模型产出。
- 影响：材料只读用户显式给出的**单个**文件（绝对路径、扩展名白名单、大小上限、UTF-8），不扫描目录、不递归、不解析数据库；流程包新增的 `draft.rules/sections` 为可选字段，旧包缺省时回落到内置默认规则，不可关闭的写作规则（不得虚构、禁入案件材料、待确认等）不由流程包控制。模型权限判定不扩大 D-004 所记录的许可范围，也不等于端点隔离证明。
- 来源：用户批准的 OD-ARCH-026（PLANS.md）；GOALS.md；`desktop/src/shell/HomeChat.tsx`、`desktop/src/OfflineFlows.tsx`、`desktop/src/aiDraft.ts`、`desktop/src-tauri/src/task_shell.rs`、`desktop/src-tauri/src/flow_pack.rs`。

### D-020：窗口外框一体化，并与确认的首页共同作为 UI 基线
- 状态：已实施并经用户现场验收（2026-10-19）；未提交、未推送、未打标签。
- 决策：主窗口采用 Tauri frameless（`decorations: false`），最小化/最大化/关闭由顶栏自绘控件承担；顶栏作为拖动区；用 8 个边缘/角落热区调用 `startResizeDragging` 补回缩放；窗口相关能力按最小集授予（minimize / toggle-maximize / close / is-maximized / start-dragging / start-resize-dragging / internal-toggle-maximize）。该外框与当前“对话中枢”首页共同构成**已确认 UI 基线**（GOALS.md）。
- 理由：用户要求系统标题栏融入软件，而不是保留系统外框；无边框后窗口管理器不再提供边框缩放，必须显式补回，否则会退化成不可缩放窗口。
- 影响：`decorations` 与权限编译在 Rust 二进制中，**改动必须重建并完整重启，前端 HMR 不生效**；Xvfb 无窗口管理器，不能证明系统装饰消失，真实桌面效果只能由用户本机会话验收。回退路径：`decorations` 改回 `true`、移除顶栏控件与缩放热区后重建。用户已确认重启后系统标题栏消失、拖动与— □ × 均正常；双击最大化、边缘缩放、最大化图标切换未被逐项点名验证。
- 来源：用户批准与验收记录（PLANS.md、STATUS.md、REVIEW.md）；`desktop/src-tauri/tauri.conf.json`、`desktop/src-tauri/capabilities/default.json`、`desktop/src/shell/WindowChrome.tsx`、`desktop/src/shell/TopNav.tsx`、`desktop/src/App.tsx`。

### D-023：项目级固定双 Agent——超级Plan（规划）与超级劳工（执行）
- 状态：**已废止（2026-11-24，被 D-112 与现行 AGENTS.md 取代）**。历史实施记录：2026-10-19 实施，随 OD-ARCH-029 推送 `origin/main`；四项复测 2026-10-20 闭环。
- 决策：在仓库内以 OpenCode V2 项目级 agent 固定两个角色，均不设 `default_agent`、不改全局模型路由与凭证。**超级Plan**（ID `super-plan`，model `opencode/glm-5.3-flash-free`）负责只读调研代码库与文档、需求分类、产出计划写入 `PLANS.md`，经用户明确批准后派工；权限为「默认全拒后逐条放行」：read/grep/glob、仅 `PLANS.md` 的 edit、只读 git 命令、仅 `super-worker` 的 subagent，并对 `.env*`/`*credentials*`/`*secret*`/`*.pem`/`*.key` 追加 read deny。**超级劳工**（ID `super-worker`，model `opencode/deepseek-v4.1-flash-free`）负责在获批范围内实施，权限等同 build 默认，边界靠 prompt 红线约束（范围刚性、禁改 `runtime/`、禁读凭证、禁触真实业务材料、开工记快照、执行记录写 `STATUS.md`、完成即停等待复核）。
- 理由：把「规划」与「执行」分成两个可识别、模型固定、权限分层的角色，使计划产出与实施证据可分别审查，降低单会话既规划又动手的越界风险；模型按用户指定分工（规划用 GLM-5.3-Flash Free，执行用 DeepSeek V4.1 Flash Free），不使用会话继承模型。
- 影响：两 agent 的 system prompt 内嵌 AGENTS.md 纪律，形成**配置级**防线而非代码级安全控制；super-worker 保留编辑与 shell 能力，若出现越界应先加权限白名单。规划方唯一可写文件是 `PLANS.md`，因此计划登记与状态更新仍由 ARCHITECT 落盘。当前已验证：两 agent 可被发现加载、super-plan 只读 git 白名单逐条命令生效（`git rev-parse`/`git diff --check` 通过，**管道复合命令被拒**——白名单仅按单条命令前缀匹配，安全上合理）、未放行命令被拒、未越界写入、frontmatter 静态解析通过；**派工链路已打通**：用户批准新增项目级 `.opencode/opencode.json` 设 `experimental.subagent_depth: 2`（实验性设置，写入后同会话即时生效），ARCHITECT→super-plan→super-worker 端到端调通（super-worker 自报模型 `deepseek-v4.1-flash-free` 并只读回报 HEAD）。复审触发条件：任一 agent 出现越界写入、模型绑定被改、`experimental.subagent_depth` 语义随 OpenCode 升级变动（该键为实验性）、或双绑定模型额度长期耗尽导致不可用。
- 来源：用户指令（2026-10-19）；PLANS.md「工具链计划 T-001」；STATUS.md 与 REVIEW.md 同名小节；`.opencode/agents/super-plan.md`、`.opencode/agents/super-worker.md`。

### D-021：三场景模型起草闭环的验收口径与已知边界
- 状态：已确定（OD-ARCH-028，用户 2026-10-19 批准执行；ARCHITECT 复核通过）。
- 决策：产品形态的口径从「三场景由模型起草」推进到「三个场景的完整闭环已在真实窗口被证明」：用户明确选择材料 → 模型起草 → 人工编辑 → 人工确认 → 写到仓库外数据目录（不覆盖）→ 可读回。**失败与取消不得产生任何成果文件，也不得显示模型正文。** 材料读取的白名单是**扩展名级**（绝对路径、普通文件、md/txt/csv/tsv/json/yaml/log、≤512 KiB、UTF-8、禁 DSH/agent/仓库），**不是内容级**：宿主不检测所选文件里是否含凭证，这一点必须公开为已知边界，不得表述为「已做凭证防护」。
- 理由：OD-ARCH-026 只在「周报」一个场景上点完了界面闭环，写作与项目只有引擎层证据；本轮补齐界面闭环并增加失败/取消负例，避免「三个模块都能用」成为未经验证的推断。
- 影响：真实模型质量、真实 Wayland 桌面、输入法与粘贴仍未验证；试点评价中的**人工澄清数与返工轮数必须由用户首次真实使用时逐次记录**，自动化验收结果（记 0）不得当作体验数据；引擎未上报 usage 时，Token 一律记「未知」，不估算、不累加。
- 来源：OD-ARCH-028 证据索引 `tests/verification/desktop/evidence/od-arch-028/README.md` 与 REVIEW.md 同名小节；`desktop/src/shell/OfflineFlows.tsx`、`desktop/src/aiDraft.ts`、`desktop/src-tauri/src/task_shell.rs`。

### D-022：提交与推送的授权边界（一次性备份授权，不成为常态）
- 状态：**已废止（2026-11-24，被 D-112 与现行 AGENTS.md 的 Git 策略取代）**。历史批准：OD-ARCH-029，用户 2026-10-20。
- 决策：仓库此前**一律不提交、不推送、不打标签**（见 PLANS.md 顶部约束与各计划的「不提交」条款）。
  OD-ARCH-029 的一次性批准**只**授权把当时工作区的既有改动**分批提交并推送到 `origin/main`**，
  作为防单点丢失的备份；**不**授权常态化提交、**不**授权合并 `omniharness-ui` worktree、**不**授权打标签，
  **不**改变「不读凭证、不提交真实材料与仓库外数据」的硬边界。提交前必须对每个批次做凭证/敏感内容扫描
  并人工核对文件清单；命中疑似真实材料或凭证时**停止该批**并报告。
- 理由：工作区长期堆积上百项未提交改动，单点丢失的代价高于一次性备份的暴露面；分批 + 扫描 + 逐批登记
  使备份可审计、可回退。
- 影响：本次 8 批提交（`2705148`…`3f84ca5`）已推送到**公开**远端 `github.com/klzone/omniharness`；
  提交内容经扫描与人工核对，只含产品代码、流程包、合成样例、验收装置、合成证据与文档，
  **不含真实材料、凭证、会话日志或仓库外数据**。后续计划若要提交，仍需**单独批准**。
- 来源：OD-ARCH-029 计划与执行记录（STATUS.md / REVIEW.md 同名小节）、`docs/agent-toolchain-retest.md` 的同一边界纪律。

### D-024（**待用户裁定，尚未实施**）：接缝选择复盘——ACP 窄接口 vs 直接基于 DSH 应用

- **状态：候选方案，等待用户裁定；本轮不实施（仅核实源码事实）。**
- **用户指出的问题：** 原意是「在 DSH 原代码的基础上增加功能，替换或改造它的 UI」；
  现在的实现却是在 DSH 的 **ACP 窄接口**上重造了一套对话栈，于是流式、思考链、多轮、模型目录
  这些 DSH 本来就有的能力，只能一个个手工补（流式是本地逐字效果、思考链是补传文本、多轮是重放上文模拟）。
- **复盘结论（架构判断，不是推诿）：** 「引擎契约难」是**症状不是根因**。根因是**接缝选窄了**：
  DSH 自己的应用（本地 runtime 里的 `dsh-web` / `dsh-host-webserver` / `dsh-client-ui-*` / `dsh-api-*`）
  本来就具备 token 级流式、会话续接、思考块、模型与思考等级目录、Skill 调度；
  我们改从 `omni.submit_task`（每次 `session/new`）这条窄缝进去，能力自然要重做。
- **已核实的源码事实（本地 runtime，文件级证据）：**
  1. **ACP 无 token 级流式（真实限制）：** `runtime/dsh-runtime/node_modules/@deepseek-ai/dsh-acp/lib/index.js`
     的 `assistantUpdates()` 是把**已提交的**助手消息转成 `agent_thought_chunk` / `agent_message_chunk`
     —— 思考与正文在提交时**同时**到达，ACP 本身不吐增量。
  2. **真多轮并不需要新契约：** 同一文件里有 `session/new` / `session/prompt` / `session/resume`；
     我们的 `engine/omnidesk_engine/acp_adapter.py` 也**已经实现了 `session/resume`**（`recover_session`），
     但 `submit_task` 每次都走 `session/new`（约 1032 行），**没有把「同一个线程 → 同一个引擎会话」接起来**。
     ⇒ 现在的「上下文累积/重放」是我们自己造出来的绕路，不是引擎限制。
  3. **DSH web 应用会话面更宽：** `dsh-api-session-controller/lib/typert.host.js` 暴露
     `create` / `prompt` / `selectModel` / `modelCatalog` / `page` / `fork` / `cancel` / `search` 等 Remote —— 即
     **每会话选模型、模型目录、会话分叉、历史分页**引擎里本来就有，我们此前是手搓模型选择器与路由覆盖文件。
  4. **流式通道在 web 路径上存在：** `dsh-client-connection` 的 `openStream`（`/api` channel 流载体）与
     `dsh-host-webserver` 对 `text/event-stream` 的处理说明引擎有实时事件流，只是没经 ACP 暴露。
  5. **注入自有 UI 在机制上可行：** profile 的 `cordis.patch.yml` 支持插入/禁用 bundle 条目 ⇒ 路径 A 有落地手段。
- **两条候选路径（供裁定）：**
  - **A. 改 UI**：以 DSH 自己的应用为底座（profile 补丁注入我们自己的 UI bundle），在它上面加我们的功能；
  - **B. 换接缝**：保留我们的 React UI，但把引擎侧从 ACP 换成 **DSH 本地 web 应用的 HTTP API**
    （`dsh-api-session-*` / `dsh-api-settings-*` 等），从而直接继承流式、会话续接、思考与模型目录。
- **代价（必须一起权衡）：** DSH 的这些接口是**内部接口**（非公开契约，会随版本变），需要锁定 runtime 版本；
  换过去之后，OmniDesk 与 DSH 的耦合会明显变深——这正是当初选 ACP 窄接缝的原因（产品独立性，D-002/D-001）。
  **体验继承** 与 **产品独立性** 之间要做一个明确取舍。
- **建议的分步（先小后大，每步可独立验收）：**
  - **第 1 步（不换接缝，先修我们自己的绕路）：** ✅ **已完成（OD-ARCH-034，2026-10-20）** ——
    把「线程 ↔ 引擎会话」接起来（`submit_task` 接受既有 `engine_session_id`，前端线程持有该 id），
    去掉上下文重放，得到真多轮。**实施中修正的事实**：DSH 的 `session/resume` 只接受**已落盘、可重开**的会话，
    对当前进程里还活着的会话会报 `invalid_argument` ⇒ 进程内续发直接再发 `session/prompt`（`continued`），
    进程重启后才 `session/resume`（`resumed`）；两者都不可用才降级新建（`degraded`）。
    台账新增 `session_mode` 可查。**仍未解决：token 级流式**（下面的第 2/3 步才是它的解）。
  - **第 2 步（只验证、不改产品）：** 起 DSH 自带的 web 应用，走它的本地 API 发一条消息，核实
    token 级流式 / 思考块 / 模型目录 / 会话续接是否真的存在，形成证据。
  - **第 3 步（裁定）：** 第 2 步成立再决定走 A 还是 B；不成立就保留 ACP，接受「非流式」。

### D-076（2026-11-09，OD-KM-501）：写作素材实体 = work/素材篮/ 独立 Markdown 文件

**决策：** WritingMaterial 落 work/素材篮/<material_id>.md（schema omnidesk.material.v1，Markdown+frontmatter，照 schedule_store 先例）。素材类型十类白名单、审核状态五态（待审核/已确认/已退回/已拒绝/已归档）、来源类型白名单（work_record/task/project/knowledge/user）。

**理由：** 素材是临时层写作资产，不进知识库；照排期实体先例保持文件优先与可审计；五态保证 AI 产物与用户确认显式分离。

**影响：** 素材篮不参与 work_cleanup 定期清理（显式排除，长期保留）；第四阶段文稿生成的可信素材集合 = review_status=已确认。

**复审触发：** 素材量级导致文件检索成为可观察瓶颈时评估局部索引；出现第三类素材来源类型时扩白名单。

### D-077（2026-11-09，OD-KM-501/507）：关联不建关系表，反向查询派生不落盘

**决策：** 方案候选实体 MaterialSourceRelation/MaterialKnowledgeRelation/MaterialReviewHistory 不新建——关联存 material frontmatter 的 related_* 字段与记录/任务 frontmatter 的 related_knowledge；反向查询（知识条目→引用它的记录/任务/素材）全量扫描 frontmatter 派生，不落盘（照象限派生先例）；审核历史用素材文件「## 审核记录」追加段（照任务调整记录先例）。

**理由：** 关系表引入第三种数据形态（索引/表/文件）与同步负担；全量扫描在个人规模（数千条）内成本可接受且可重建。

**影响：** 反向查询 O(N)；素材指纹（sha256）承担去重；无跨文件事务（照 307 半完成报告先例处理）。

**复审触发：** 数百条素材下反向查询实测超预期变慢（513 未验证事项核对）再评估局部索引文件。

### D-078（2026-11-09，OD-KM-502）：最小项目实体 work/项目/，不接管 ProjectBoard

**决策：** work/项目/<project_id>.md 只存名称/目标/状态/起止（schema omnidesk.project.v1）；关联（任务/记录/素材/知识）全部反向派生，不存项目文件内；Task 增 project_id（serde default）单向挂接。project_items.rs 事项表不动。

**理由：** 现有 ProjectItemRecord 无稳定 id，无法承载「按项目检索素材」；最小实体满足方案模块六且不扩展为多人项目管理系统。

**影响：** 508/512 依赖此实体；项目维度是第三阶段验收场景七的基础。

**复审触发：** 用户实际使用中项目需要承载更多字段（如里程碑）时按需扩展，不预建。

### D-079（2026-11-09，OD-KM-504/505）：AI 工作机制 = 提取搭车 + 词法检索组合

**决策：** 素材提取与知识主题建议搭既有逐条记录分析调用顺车（零新增模型调用，照 D-070 先例）；知识推荐 = AI 主题关键词（knowledge_hints）+ vault_search 词法检索 + 实体关联组合，产出候选（附理由与原文定位），全部仅建议；用户确认才写 frontmatter。

**理由：** 零新增外发通道与调用成本；词法检索在知识库规模内够用；方案「语义检索」要求以「AI 主题建议 + 词法 + 实体关联」组合近似满足（差异已登记，见 D-082）。

**影响：** 素材流继承 gate_user_text + masker 脱敏链；推荐候选标注依据类型（AI 主题建议/记录关键词检索/实体关联）。

**复审触发：** 真实使用中推荐质量不达标（连续 3 次无关或遗漏）时评估向量索引。

### D-080（2026-11-09，OD-KM-506）：素材审核五态，AI 无写通道

**决策：** review_status 五态（待审核/已确认/已退回/已拒绝/已归档）仅用户触发流转；仅已确认素材进入可信集合供第四阶段查询；AI 无任何直接写审核状态的通道（verify_security_phase3 断言）。

**理由：** 方案模块四与 §八红线；照「AI 只建议、宿主落盘、状态变更仅用户触发」既有纪律。

**影响：** 506 material_review 是唯一状态迁移入口；退回/拒绝理由必填。

**复审触发：** 无（产品红线，不做放宽评估）。

### D-081（2026-11-09，OD-KM-501/504）：重复识别 = 确定性指纹 + AI 匹配建议

**决策：** 素材指纹 = sha256(source_id + 归一化 source_quote)，同指纹拒绝重复创建；AI match_material_id/match_reason 作为关联建议；同一事项后续进展识别为关联既有素材并追加进展引用，不覆盖历史内容。

**理由：** 确定性指纹零成本高可靠；AI 匹配兜底处理表述变化；不覆盖历史保住证据链。

**影响：** 归一化规则（去空白/统一标点）在 material_store 实现并有测试。

**复审触发：** 指纹误拒（同事实不同表述被拦截）实际发生时调整归一化粒度。

### D-082（2026-11-09，OD-KM-505）：检索现状登记：词法检索，不建向量索引

**决策：** 知识推荐检索现阶段为词法+扫描（vault_search），不建向量索引；与方案 §四「语义检索」的差异如实登记：以 AI 主题建议 + 词法检索 + 实体关联组合近似。

**理由：** 避免为新增功能重构知识库；个人知识库规模词法够用；向量索引引入嵌入模型依赖与存储成本。

**影响：** 推荐质量依赖 AI hints 质量；列为真实使用复审项。

**复审触发：** 用户反馈推荐无关或遗漏连续 3 次；或知识库规模超过词法检索可观察瓶颈。

### D-083（2026-11-09，OD-WT-601）：WritingTask 实体 = work/写作/ 独立 Markdown 文件，与正式任务零耦合

**决策：** WritingTask 落 work/写作/<writing_id>.md（schema omnidesk.writing.v1，Markdown+frontmatter 照 material_store 先例）。九态白名单（需求待整理/素材收集中/大纲待确认/写作中/待核验/待审核/已定稿/已归档/已取消），状态迁移合法性表约束，非法迁移拒绝并留痕；与正式 Task 无外键关系。

**理由：** 写作任务回答「要形成什么文稿」，与正式任务「要完成什么工作」是不同概念；照素材篮先例保持文件优先与可审计；work/ 写入/ 不参与定期清理（显式排除）。

**影响：** 602/604/605/606 依赖此实体；写作任务生命周期独立于任务四象限与排期。

**复审触发：** 用户实际使用中写作任务需要与正式任务联动（如「写作任务作为正式任务的一项」）时评估轻量关联字段，不预建。

### D-084（2026-11-09，OD-WT-602）：文稿正文独立版本存储，快照在关键节点

**决策：** work/写作/<wid>/ 下 outline.md + 正文.md + versions/v<n>_<label>.md + manifest.json。版本快照仅在关键节点（大纲确认/章节确认/修订应用/定稿）由宿主写入；恢复=旧版内容落为新当前版+新快照，历史不删；段落级差异对比按空行分段比对，不引外部 diff 库。

**理由：** 避免每次生成保存大量无价值版本；关键节点快照满足可追溯与可恢复；不引 diff 库控制依赖面。

**影响：** 版本列表/对比/恢复 IPC（608）；manifest 同时承载导出回执清单。

**复审触发：** 用户反馈版本粒度不够（如需要段落级历史）时评估 DocumentSection 独立存储。

### D-085（2026-11-09，OD-WT-605）：素材包不设独立实体，派生视图实现

**决策：** 素材包 = WritingTask frontmatter selected_material_ids/selected_knowledge_ids 字段 + 大纲章节→素材映射派生视图，不新增 WritingMaterialPack 实体。

**理由：** 方案明示「现有结构能通过关联实现不必新增」；三阶段 material_query/知识检索已提供数据基础，派生视图照象限先例可重建。

**影响：** 素材包随写作任务文件存在，无独立清理/同步负担。

**复审触发：** 素材包需要跨任务复用或独立分享时再评估独立实体。

### D-086（2026-11-09，OD-WT-603）：引用与核验记录 = 追加式 JSONL，可重算重建

**决策：** citations.jsonl 与 factcheck.jsonl 落 work/写作/<wid>/，追加式（照 507 移除记录先例）；记录结构含段落定位/来源类型/来源 id/引用原文/八类核验结论/处理状态（仅用户可改）；全量重算骨架纯函数可从正文+素材重建。

**理由：** JSONL 追加零锁、崩溃安全；可重算保证索引/记录损毁后可恢复（对应索引重建场景）；段落定位满足「核验结果定位到文稿对应段落」。

**影响：** 609 核验引擎与 612 核验面板的数据基础。

**复审触发：** 数百段文稿下全量重算性能不达标时评估增量重算。

### D-087（2026-11-09，OD-WT-609）：事实核验双引擎——确定性先行，AI 分类顺车

**决策：** 确定性层先行：正文数字/日期/机构名/人员职务与素材 source_quote 及知识引用规范化匹配（复用 501 归一化），产出直接来源/间接来源/冲突/过期/无来源五类结论；AI 层补充分析判断/工作计划/表达概括三类标注（搭章节生成顺车，零新增调用通道）；口径冲突检测只提示不合并；无法核实项提示用户补充或删除，不编造来源。

**理由：** 重要数据优先确定性查询（方案 §六）；AI 分类零成本顺车；不合并口径防止数据造假；不编造来源守住事实红线。

**影响：** 场景六/七的核心能力；核验面板八类筛选。

**复审触发：** 规范化匹配误判率真实使用超预期时调整归一化粒度。

### D-088（2026-11-09，OD-WT-604/606/607）：写作 AI 调用照 504/506 先例——宿主组提示词，调用在界面侧，候选暂存确认落盘

**决策：** 需求解析/大纲生成/章节写作/审阅修订各由宿主构建函数+校验函数成对实现（照 task_extract 先例）；模型调用在界面侧（宿主无同步调用模型通道）；AI 输出过宿主校验进候选暂存，用户确认落盘；大纲未确认不得调正文生成（校验拒绝）；零新增模型通道与外发端点。

**理由：** 全部复用既有安全链路（gate_user_text + masker + 红线扫描）；「AI 只建议、宿主落盘、状态仅用户触发」纪律的全链路贯彻。

**影响：** 写作流 15 个新 IPC 的安全基线；verify_security_phase4 断言对象。

**复审触发：** 无（产品红线，不做放宽评估）。

### D-089（2026-11-09，OD-WT-613，用户裁决修订）：导出引擎 = MD 纯函数 + office-docx 技能/textutil 双路径 + soffice PDF + 公众号 HTML 渲染 + 固定样式包

**决策：** 定稿→导出→归档闭环；导出可多格式多次，归档仅 MD 干净版（DOCX/PDF/HTML 落用户目录不入 vault）。Markdown 宿主纯函数三态导出（正式稿剥离内部 ID/AI 调试信息）；公文 DOCX 优先复用 DSH office-docx 技能（D-042 LibreOffice Kit）+ textutil 兜底简化版（如实标注）；PDF 走 soffice headless（本机已确认存在）+ macOS 打印流 fallback；公众号排版宿主确定性 HTML 渲染（内联样式粘贴即用）。样式包三套（公文/阅读/公众号）落 config/writing-export-styles/（仓库外可编辑，照 flow_pack 先例）。

**理由：** 用户裁决固定样式需求（公文排版 Word、手机阅读 PDF、公众号排版）；office-docx 已装已验不引 pandoc 新依赖；样式包可编辑满足个性化。

**影响：** 613 是 15 卡中交付最重的一卡；textutil 兜底版无公文样式须界面标注。

**复审触发：** office-docx 技能真实会话调用不可用或格式不达预期时，评估 LibreOffice 桌面版直接转换或 pandoc；跨平台分发时评估打包方案。

### D-090（2026-11-09，OD-WT-606）：模板与风格挂既有机制，不新建独立库

**决策：** 文稿类型结构模板（总结/交流/调研/汇报四套起步）落 config/writing-templates.v1.json（照 flow_pack 仓库外可编辑先例）；写作风格不新建独立库——挂 flow_pack writing rules（D-004 可编辑带版本机制）+ material-writing Skill 文风约束原样引用。

**理由：** D-004 已建立「可编辑带版本流程包」机制，风格是规则的一部分；四套模板覆盖方案 §五全部示例类型；不与业务数据模型耦合。

**影响：** 606 大纲生成直接读取模板；风格切换经既有 rules.json 编辑。

**复审触发：** 用户偏好积累后需要独立风格库（句式长度/段落结构/事实观点比例等结构化表达特征）时单独立项。

### D-091（2026-11-09，OD-WT-614，用户裁决修订）：归档 = MD 进 vault 报告目录，知识回流经治理流程；导出→归档软引导

**决策：** writing_archive 校验已定稿→MD 干净版走 vault_archive 报告目录→归档记录关联写作任务/素材/知识/核验结果/版本历史/导出清单→状态已归档终态。归档页软引导（显示导出清单，引导先导出后归档），硬门禁仅校验已定稿。知识回流=用户勾选可复用内容→既有 knowledge 治理流程，不自动转条目。

**理由：** 用户裁决「输出完成后再归档，整个流程才算结束」；软引导不挡只想归档不导出的场景；回流经治理流程守住「未经审核的 AI 文稿不进知识库」红线。

**影响：** 场景十/十一的核心能力；vault 报告目录新增文稿类型条目。

**复审触发：** 用户要求归档同时保存导出的 DOCX/PDF 副本时评估归档目录扩展。

## 当前未决事项
- **由模型调用预制 Python 处理表格/文档/数据库、以及一般数据库接入：后置未决。** OD-ARCH-026 只实现三类场景的模型起草闭环，不实现该能力；另行规划与验收。
- **候选方向：个人工作台与 Professional 能力包分层（OD-ARCH-003 已校准，仍待用户确认产品边界）。** 提议底层优先解决作者个人的会话可找回、升级可控和数据自主；纪检监察领域能力作为可选且按用途单独授权的能力包。OD-ARCH-003 已明确：合规政策必须绑定下层（通用底层同样接触会话正文、配置、插件与备份），且“DSH 内部状态可丢弃”不成立（见 D-014）。方向可作为采纳候选，但**产品边界仍待用户确认**后方可冻结。来源：用户提交的《OmniDesk 综合规划 v0.4》、OD-ARCH-003（REVIEW.md）。
- **独立逐消息追加日志：维持 no-go（暂缓），非阻塞。** OD-ARCH-003 已取得锁定版本/隔离合成证据：原生持久化覆盖历史可读、可列出、可 resume、恢复后可持续写入；真正缺口是可见性（b 类）与路径身份（c 类），均无需复制正文。仅当稳定复现故障显示原生持久化 + 备份 + 元数据索引仍达不到目标，且明确需复制正文时，才重新评估；触发评估不等于自动采用。理由与风险见 REVIEW.md 顶部第 5 节。
- 正式分发产品的最终技术栈仍未冻结。现存 Tauri/Rust/React/TypeScript/Python 工程是技术切片证据，不构成产品化批准；桌面产品化须另行满足门槛并获用户批准。
- ~/OmniDesk（隔离运行根）与 ~/OmniDeskData（既有外部数据/旧试点路径）在历史实现文档中语义不同。不得直接改名、迁移或推断当前桌面 MVP 已统一使用该布局；具体目录迁移须单独计划。
- 授权范围按用户提供的答复摘要严格解释：个人数据分析与生态研判、符合所述脱敏条件、不得分发。其他用途、模型、工具、设备和运行环境均不由该摘要自动授权。

### D-024 增补（2026-10-20，用户方向指示，待 034 证据后正式裁定）

- **用户明确方向：** 项目定位修正为「在 DSH-desktop 基础上改造桌面端 UI 与工作习惯适配」，不是重造 DSH、也不是长期维护一套并行对话栈。凡 DSH 已有能力（设置、模型目录、流式、会话管理）优先复用其本体，OmniDesk 不重复实现。
- **影响：** 倾向 D-024 路径 A（以 DSH 自有应用为底座，经 profile 补丁注入 OmniDesk 的 UI 扩展）。此前自研 React 工作台的定位从「产品本体」调整为「过渡/试验场」，其沉淀（数据布局、成果归档、权限开关、场景预设）作为注入 DSH 的扩展能力设计输入。
- **纪律不变式：** 路径 A 的注入属配置级扩展（profile cordis.patch.yml），不是 fork/修改 DSH 源码；runtime/ 源码仍不可改。正式裁定待 OD-ARCH-034 第 2 步（DSH web 应用本地 API 验证）证据齐后再做。

### D-024 第 3 步裁定（2026-10-21，用户批准）：走路径 B——对话通道换到 DSH 本地 Web API
- **证据：** 045 第 5 步探针实测 token 级流式/会话续接/取消/重启持久/模型目录全部存在（脚本运行级）。
- **裁定：** 引擎侧新增 web-api 适配通道（与 ACP 并存可切换），继承流式、思考链、模型目录；ACP 保留为降级。约束：锁定 runtime 版本；内部接口漂移即停。
- **记录：** OD-ARCH-048 立项执行。

### D-025：会话日志版本化与执行入口终检的语义边界（2026-10-21，已定；OD-ARCH-049 落地）
- **状态：** 已实现（`thread_store.rs` / `pending_writes.rs` / `engine_submit_task`），由单元测试与源码级接线测试钉住。
- **版本化口径：** 线程记录写入必带 `version`（当前 v1）；读取端对无版本/旧版本只做**内存内补字段**迁移，绝不在加载时改写磁盘原文件；版本高于当前支持、或迁移步骤缺失时**拒绝加载并逐条报原因**（`ThreadListing.issues`），不做降级解释、不静默跳过。
- **终检口径：** 任务提交入口在触达引擎之前检查同场景未决确认卡。结果只有两种——通过则任务原样执行；不通过则**整条任务拒绝**并点名卡片，绝不跳过部分内容。拦截粒度是**场景成果目录**（提交请求没有目标文件名）；非场景 intent 不进入拦截范围。
- **坏记录口径：** 待确认目录存在无法解析的记录时选择 fail-closed（拦住并说明），因为无法证明没有挡路卡片。
- **理由：** 与「数据诚实、不静默降级」的既有红线一致；宁可让用户处理一张卡，也不让任务在不确定状态下跑一半。
- **影响：** 单条坏线程文件不再拖垮整次加载，但会在界面提示；单个坏确认记录会挡住该场景任务，需手动清理（错误消息给出目录）。
- **证据：** `cargo test --offline` 175 passed；`thread_store` 4 个版本化用例；`pending_writes` 4 个终检测试；`submit_entry_checks_pending_scene_gate_before_touching_engine`。
- **复审触发：** ①任务提交开始携带目标文件名时，把终检收紧到文件级；②出现「一条坏记录挡住正常使用」的重复反馈时，改为按记录分类降级；③线程格式出现真正的字段级变更（v2）时，补逐步迁移与回归样例。

### D-026：模型路由以 DSH 设置为默认来源；设置界面内嵌为独立窗口（2026-10-21，已定；OD-ARCH-050 落地）
- **状态：** 已实现（`task_clear_model_route` / `task_open_dsh_settings` / `dsh_settings.rs` / `ModelPicker`）。
- **默认来源：** 新建任务与应用重启**不再要求**用户重选模型；没有 OmniDesk 覆盖文件时，直接使用 DSH Profile 里配置的 provider 与默认模型。用户在本应用里显式切换模型仍会写覆盖文件（仅非机密字段）并优先于 DSH 默认；「跟随 DSH 设置」会把覆盖文件归档（改名保留，不删除）后回到默认来源。
- **设置界面：** 不自研第二套模型编辑 UI；用临时端口起一个专用 `dsh web --no-open`，在应用内开独立窗口显示 DSH 自带设置页。会话令牌只留宿主内存、日志打码、窗口无 IPC/文件能力；实例可复用，应用退出时停止。
- **副作用边界：** 设置窗口关闭不得触发引擎收尾（仅主窗口收尾）；DSH 子进程必须收回 stdin（`DEVNULL`），否则会因共享打开描述被设为非阻塞而导致引擎假 EOF 退出。
- **证据：** cargo 160 passed；`test_web_api_unit.py` 26 passed（含 stdin 隔离回归）；真实窗口实测（模型目录、设置窗口、跟随模式、关闭后引擎存活）。
- **复审触发：** ①DSH 设置页在窗口内出现 CSP/权限问题；②需要在设置窗口里直接感知「引擎需重启」的状态；③真实模型端到端验证发现跟随模式的思考等级与预期不符。

### D-027：设置能力收回 OmniDesk 原生页，取代 D-026 的「设置界面内嵌 DSH」一条（2026-10-22，已定；OD-ARCH-053 落地）
- **状态：** 已实现（`model_settings.rs` / `dsh_settings.rs` / `profile_decl.rs` / `SettingsPanel.tsx`）。仅取代 D-026 中「设置界面：用临时端口起 DSH 自带设置页」这一段；D-026 的「默认来源」「副作用边界」两条继续有效，`task_open_dsh_settings` 与 stdin 隔离逻辑未删除。
- **理由：** 用户实测「打开 DSH 设置」弹出的是完整 DSH Web 应用首页（设置只是应用内弹层，官方无直达路由），用户会在两套界面之间来回且容易误改 DSH 原生配置。
- **新口径：** 模型端点、默认模型、思考等级、凭据名与 API Key、场景声明（profile）编辑、权限开关全部在 OmniDesk 原生设置页完成；DSH 完整应用入口降级到「关于（高级）」折叠区，文案注明会打开完整 DSH 应用，默认折叠。
- **密钥口径：** DSH 的 `llm-pi-ai` 只接受 `apiKeyEnv` 引用名，不接受明文密钥；因此 `api_key` 不再作为独立字段保存在 OmniDesk 文件里，而是经 DSH 官方 `credentials/set` RPC 写入 `$DSH_HOME/.credentials.yaml`，OmniDesk 只保存引用名。命令返回值、日志、evidence 一律不含密钥值，只显示「已配置/来源/可写」。
- **配置文件口径：** 模型路由实际加载源是 OmniDesk 自有覆盖文件（默认 `~/OmniDesk/app/config/omnidesk-model.yml`，`OMNIDESK_APP_DATA_ROOT` 可改），由 `scripts/model-routes.mjs` 生成、以 `--patch` 传给引擎；不是 DSH Profile 里的 `cordis.patch.yml`。计划原文的预期路径按实际改正。
- **场景声明口径：** 设置页只能打开当前 Profile 的声明（无路径参数），保存前先校验，写前留 `.bak-<epoch>` 备份，原子替换；校验失败禁止写入。仓库里的模板不因设置页保存而被改动。**路径已由 OD-ARCH-106 改为 `<数据根>/profiles/<Profile 名>/decl.yml`**（原口径是固定 `profiles/professional.yml`，见 D-034）。
- **证据：** `cargo test --offline` 182 passed（lib，含 `model_settings` 7 个、`local_http` 3 个单测）；`npx tsc --noEmit` 0 错误；`npm run build` 通过；真实窗口四区截图（`tests/verification/desktop/evidence/od-arch-053/`）。
- **复审触发：** ①用户需要直接改 DSH 原生 provider 配置（如自定义 headers、账号级参数）而原生页表达不了时，评估增加「只读展示 + 跳转原生页」而不是继续扩字段；②DSH 改动 `credentials/*` RPC 形态或 `--patch` 参数语义；③出现「原生页保存后引擎起不来」的实测反馈。

### D-028：平台中立与 Profile 规则资产化（2026-10-23，已实现；OD-ARCH-068 落地）
- **状态：** 已实现（`desktop/src-tauri/src/profile_rules.rs`、`samples/profiles/professional.rules.json`、设置页「规则资产」分页）。
- **定调：** OmniDesk 是通用个人工作台（DSH 底座 + 自有 UI），纪检内容只属于 Professional Profile。装规则包 = 纪检工作台；不装 = 纯净底座。
- **规则外置：** 红线词表、写作铁律、各场景 rules/sections、默认思考档、隐私动作全部写在 `<应用数据根>/profiles/<Profile 名>/rules.json`（schema `omnidesk.profile-rules.v1`；OD-ARCH-106 前是固定 `profiles/professional.rules.json`，见 D-034）。平台代码只留机制，零业务内容。
- **纯净底座口径：** 文件不存在 = 零关键词、零铁律、不掩码，界面显示「未加载（纯净底座）」。出厂默认只在仓库里编译期嵌入，**首次启动不自动创建**——用户必须在设置页显式「恢复默认规则包」，「移走文件 → 重启 → 零拦截」才是可复核行为。
- **损坏口径：** 文件损坏（JSON 错、schema 不符、未知字段、超限）一律报错并拒绝提交（`profile_rules_invalid`），**不**静默退回纯净底座，否则等于悄悄关掉用户以为还在的保护。
- **隐私口径：** 身份证 / 手机号默认 `mask`（保留前 3 后 2，长度不变），在宿主出站 `prompt_text` 上执行，本地会话原文不动，回执带 `privacy_masked`；用户可改回 `reject`。业务红线词命中仍拒绝。隐私关键词单独分组（`privacy_keywords`），避免 mask 模式下「关键词先拒、正则再放行」的自相矛盾。
- **分工：** `offline-flows.v1.json` 管「周报怎么组装」，profile-rules 管「什么不能说 + 什么规则必须带上 + 默认思考档」。两文件并存时以 profile-rules 为权威；场景 rules/sections 目前两边各存一份，靠验证脚本逐字比对，尚无自动漂移检测。
- **影响：** 删掉规则文件后平台对任意输入零拦截（合规上属预期行为，需在界面明示）；思考档默认需经 `setModelRoute` 生效（会重启引擎），故只在引擎空闲且用户未手动选档时应用一次。
- **证据：** `cargo test --offline` 223 lib + 2 + 13 + 3 全通过；`verify_profile_rules_068.py` 25 cases / 0 failed（`tests/verification/desktop/evidence/od-arch-068/`）。
- **复审触发：** ①真实端点实测发现随手记并未明显变快；②规则资产与 `offline-flows.v1.json` 出现内容漂移；③需要把规则包分发/版本化给第三方时，评估签名字段与升级迁移。

### D-029（2026-10-24）：引擎进程生命周期 = 双进程组 + owner.json 所有权登记（OD-ARCH-074）
- **状态：** 已实现并复核通过。引擎（serve.py）启动时自建进程组（组长），DSH node 子进程另开独立组；owner.json（0600，数据根 engine-state/）登记 pid/pgid/child_pid/child_pgid/boot_id/cmdline/channel。回收前四重核验（pid 存活 + pgrp 匹配 + cmdline 完全一致 + boot_id 一致），组杀前校验组内全为本产品进程，拒绝包含自身。
- **理由：** 引擎被 SIGKILL 后 DSH 子树必须仍有归属可查；单组方案无法在不误杀前提下回收孤儿。boot_id 防跨重启 PID 复用。
- **互斥口径：** 同数据根同时只允许一个活跃引擎；身份核验不过的组绝不动（unknown_live 拒绝启动）。
- **已知限制：** Rust 侧无 libc，信号走外部 /bin/kill（缺失时回收失败只记诊断）；「引擎活、宿主已崩」的回收依赖 host_pid 判别，真实双宿主场景未测。
- **证据：** tests/verification/desktop/evidence/od-arch-074/process-lifecycle-074.json（21/21）；cargo 5 + pytest 10 通过。

### D-030（2026-10-24）：插件清单冻结 + Skill 受控变更（用户定调，OD-ARCH-077 已落地）
- **状态：** 已实现（产品语义 + 能力管理页文案）。插件冻结由代码层强制：能力管理页无市场入口，宿主无 `capability_market` 命令；Skill 受控目前是产品语义（改内容即时生效、新增只走版本升级），不做文件锁。
- **定调：** 为保运行稳定性，插件清单随版本冻结——出厂哪些插件就固定哪些，新增/减少只能通过升级 OmniDesk 版本完成；能力管理页不再提供「新增插件」入口，只保留查看/启停/更新提示。Skill 文件平时可修改（内容编辑即时生效），但新增 Skill 不提供产品内入口，同样走版本升级流程；用户直接在文件系统手改仍自由，产品语义上是受控变更。
- **理由：** 运行时随意装插件是此前多次崩溃/会话丢失的诱因之一；冻结后升级路径可测试、可回滚，符合用户「先能天天用再谈扩展」的原则。
- **影响：** ①能力管理页去掉/不提供新增入口；②版本升级流程需带「插件清单 + Skill 清单 + 变更说明」三件套；③用户手改文件系统不在产品管控内（预期行为，作者即用户）。
- **实现落点：** `desktop/src/SettingsPanel.tsx`（能力管理页只保留查看/启停/更新提示，新增「新增插件与 Skill / 随版本升级」说明）；`desktop/src-tauri/src/lib.rs` 移除 `capability_market` 命令及其注册；`desktop/src/{api.ts,types.ts}` 同步去掉 `capabilityMarket`；保留只读的插件/Skill 列表与启停命令。
- **证据：** 该轮真实窗口截图已归档（2026-11-17）；`tests/verification/desktop/evidence/od-arch-077/facts.json` 中 `capability_freeze_copy` / `no_market_entry` / `no_capability_market_cmd` 均为 true（`passed: true`，`missing_checks: []`，`gate_errors: []`）；源码事实见上述文件；用户 2026-10-24 指令「对照 DSH 官方桌面，把除了插件与 skill 外的功能都开发出来……插件定制好后不再新增……skill 平时可以修改但不能随意增加」。
- **复审触发：** ①出现真实的高价值插件/Skill 需求且冻结带来明显不便时，评估「受控新增」（签名包/白名单）而非放开自由安装；②用户开始分发给同事（打包阶段）时，需补版本升级的用户侧体验设计。

### D-031（2026-10-26，OD-KB-001 P1 已实施，待独立审查）：知识库使用独立的只读根
- **状态：** 已按 P1 实施，等待 ARCHITECT 独立审查；审查通过前不视为已确定的产品契约。
- **决策：** 新增独立设置字段 `knowledge_vault_root`（单选一个根），不复用 `library_root`，也不让 `OMNIDESK_KNOWLEDGE_ROOT` 作用于它。`library_root` 继续承担工作记录、周报、技能文件与 `@` 引用的写入语义。
- **理由：** 消费者核查（P1-S01）显示 `library_root` 是产品自身写盘目录，工作记录与周报都会在其下创建文件；把用户只读笔记库合并进去，会让“只读”与“可写”落在同一路径，且 `@` 引用、技能写入、Obsidian 外部整理会相互干扰。分类归档绑定 `thread_categories[].vault` 是成果写入目标，同样不能当作读取根。
- **影响：** ①知识库只提供状态、选根、清除、扫描、读单篇笔记五个命令，无写入/删除/批量改写；②每次状态、扫描、读取都重走根准入与逐层符号链接校验，不信任已保存的旧路径；③旧的 `library_root` 设置与已有目录不迁移、不合并、不改名；④`knowledge_vault_root` 缺失时按“未选择”处理，不创建默认知识库目录。
- **边界：** 扫描只保留内存结果，不建持久索引；不读写 `.obsidian/` 配置；隐藏目录与常见依赖目录整棵跳过。
- **证据：** `desktop/src-tauri/src/knowledge_vault.rs`、`desktop/src-tauri/tests/knowledge_vault_host.rs`、`tests/verification/desktop/verify_knowledge_vault_p1.py`（14/14，`evidence/od-kb-001-p1/`）；执行记录见 STATUS.md 的 OD-KB-001 P1 段。
- **复审触发：** ①用户需要多个知识库根或跨根统一搜索；②需要把某个分类的知识库与成果归档指向同一目录；③真实库实测显示排除名单不足或扫描超时；④决定引入持久索引或 watcher 时，重新评估读取路径与失效竞态。

### D-032（2026-10-28，OD-ARCH-104 已实现，待真实模型实测）：随手记的语义判断归模型，写盘权归宿主
- **状态：** 已实现（desktop/src/workRecordVerdict.ts、desktop/src-tauri/src/worklog.rs 的 move_entries、desktop/src/shell/HomeChat.tsx 的 settleNote）；真实模型的分类准确率尚未实测。
- **决策：** 一句话是事实还是指令，由模型判定；宿主只做结构与事实校验，然后一次性落盘。模型在正文之后输出一个 omnidesk-verdict JSON 块，字段为 action（record/move/confirm/answer）、records[{text,date}]、moves[{date,index,to}]、reply。
- **理由：** 前端正则分不清「上杭教学和参观紫金矿业都是本周一的行动，你全部调整至周一的记录」这类句子；上一版把它整句当成一条记录写进周三，正是用户实测踩到的坑。语义判断本来就是模型的本职。
- **校验口径（代码不可省）：** ①records 的 text 必须是用户原话的连续片段，逐字比对（只忽略标点与空白），防模型编造；②日期必须是当周且不晚于今天；③moves 的 index 必须落在当日索引范围内，且条目原文与文件一致；④同一句不得既 record 又 move；⑤批量移动一次读盘、全部校验通过后只重写一次，条目总数与结构标记必须守恒。
- **失败口径（fail-safe）：** 没有判定块、JSON 不合规、校验不过——一律不移动、不改写已有条目，只把用户原话按当天追加，回复里明说「模型未给出判定……未做指令识别」。取消或中断的回合不写盘。
- **索引口径：** 宿主先读当周文件，整理成「日期 #序号 正文」的短索引随提示词送出；模型看不到文件本身，也无宿主命令通道（引擎 mcpServers 恒为空），只能经文本块交回判定。
- **影响：** 随手记提示词从「一句缺项追问」变成「先分类再输出判定」，每轮多几百字符、多等几秒模型；换来的是指令不会被写成记录。周报流程不变，仍走完整组装。
- **证据：** tests/verification/desktop/verify_worklog_104.py 67/67；verify_worklog_103.py 52/52；cargo test --offline --lib worklog:: 38 passed（批量移动、备份、条目守恒、CRLF、越界拒绝）。
- **复审触发：** ①真实模型实测中判定错误多于旧的正则方案；②出现「模型自己编了原话片段」或「索引与文件不一致导致整批作废」的重复反馈；③需要跨周移动时，扩展 move_entries 的读改边界并补迁移测试。

### D-033（2026-10-28，OD-ARCH-105 已实现）：业务判断只在 Skill，平台只提供数据与写盘边界
- **状态：** 已实现并验收通过（desktop/src/conversationPrompt.ts、desktop/src/workRecordVerdict.ts、desktop/src/shell/HomeChat.tsx、skills/memory-agent/SKILL.md）；真实模型准确率尚未实测。
- **决策：** OmniDesk 是通用工作台。判断「这句话是事实还是指令」「该记还是该挪」属于场景资产（Skill），不属于平台。平台在随手记路径上只做三件事：把宿主读到的今天、当周文件与条目索引交出去；声明「写入由工作台执行、模型不碰文件」；注入当前场景绑定的 Skill 原文。没有绑定 Skill 时只说没有可用指引，不臆测口径。
- **协议：** 判定块统一为 `{"append":[{"text","date"}],"move":[{"date","index","to"}],"note":"…"}`。不设 action 分类；两数组皆空表示只回一句话（确认、追问、回答），宿主不碰文件。平台因此不认识「记录 / 移动 / 确认 / 回答」这些业务概念。
- **理由：** OD-ARCH-104 把七条判断原则、JSON 示例与六要素追问写进平台提示词，与 Skill 重复，也让平台带上「工作记录」这个场景的业务限制——换场景、换 Skill 也不解绑。用户明确要求这种判断「都只是基于 skill」。
- **仍然保留在代码里的确定性校验（不下放）：** append 正文须为用户原话连续片段；日期在本 ISO 周且不晚于今天；move 的 date+index 须在当周索引中且正文一致；同一位置不得移两次；同一段话不得既追加又移动；任一不合规整份作废。这些回答的是「能不能安全执行」，不是「这句是什么意思」。
- **影响：** 随手记平台段从带业务规则的长段缩短到 248 字（不含注入 Skill）；提示词与输出都更短，首字与整轮延迟同步下降。Skill 成为唯一需要改判断口径的地方，平台代码一行不动。
- **证据：** tests/verification/desktop/verify_worklog_104.py 70/70（含 platform_owns_no_rule 系列）、verify_worklog_089.py 78/78（platform_prompt_is_thin 248 字）、cargo test --offline 442 passed；证据目录 tests/verification/desktop/evidence/od-arch-105/。
- **复审触发：** ①真实模型实测显示漏块率高，需要把「必须给块」从 Skill 升为平台协议；②出现第二个场景需要同一套 append/move 能力，评估是否把协议抽成通用宿主能力文档；③`workIntent.ts` 的关键词路由成为新的「写死判断」痛点时，改为由 Skill 声明触发条件。

### D-034（2026-10-28，OD-ARCH-106 已实现）：场景声明与规则资产随 Profile 挂载
- **状态：** 已实现（`profile_decl.rs` / `profile_rules.rs` / `lib.rs` 的 `profile_asset_scope`，`Dock.tsx` / `HomeCanvas.tsx` / `SettingsPanel.tsx`）；窗口级证据为 `tests/verification/desktop/evidence/od-arch-106/`。
- **决策：** 业务场景声明与规则资产属于 Profile，不属于平台。落点为 `<应用数据根>/profiles/<Profile 名>/decl.yml` 与 `.../rules.json`。基础标准 `omnidesk-base` 下两者都可以不存在：Dock 只显示平台固有入口（首页 / 历史会话 / 知识库 / 设置），对话按普通对话处理，不套场景提示词、不注入 Skill 原文、不装行业规则包。切到 `professional` 才挂上场景入口、规则与 Skill 绑定。
- **资产目录取运行中 Profile，而不是磁盘设置。** `profile_asset_scope()` 读引擎 supervisor 的内存配置（`root` / `profile` / `channel`），空 Profile 退回该通道的标准名。理由是用户刚在顶栏改 Profile、还没重启时，磁盘设置已是新名字而引擎仍是旧名字；按磁盘算会让界面提前挂上专业场景，把场景提示词与 Skill 注入到一个没有对应插件的引擎上。
- **与官方 DSH 的关系：** 基础标准的插件面与官方 `dsh-base` 一致（本轮移除了 `skill-filesystem` / `tool-skill` 的 `disabled: true`），模型可按需加载技能；Skill 文件仍与官方 `skill-filesystem` 行为一致，只扫描 DSH home 下 `skills/` 一份，不按 Profile 复制。
- **迁移口径：** 旧 `profiles/professional.yml` 与 `profiles/professional.rules.json` 一次性**复制**到 `profiles/professional/`，目标已存在则跳过，旧文件保留作备份；标准 Profile 不迁移。迁移失败的原因分别回给声明与规则界面（规则页用 `migration_warning`，不塞进会阻断提交的 `error`）。
- **影响：** 换 Profile 即换工作台形态，平台代码不再认识任何业务场景；「恢复默认规则包」在标准模式下被拒绝并说明原因。切 Profile 仍需重启引擎生效，本轮不做热切换。
- **复审触发：** ①需要 Profile 热切换；②需要第三份随 Profile 的界面资产（例如自定义分类映射）；③官方 DSH 改变 `skills/` 扫描口径或 Profile 目录结构；④用户实测「顶栏切了 Profile、界面已变但模型行为未变」再次出现。

### D-035（2026-10-28，OD-ARCH-108 已实施）：Skill 绑定只表达工作流底线，其余交给模型按需加载
- **状态：** 已实施（`samples/profiles/professional.rules.json`、实机 `~/OmniDesk/app/profiles/professional/rules.json`、`desktop/src/conversationPrompt.ts`、`desktop/src/shell/HomeCanvas.tsx`、`desktop/src/shell/HomeChat.tsx`、四份 SKILL.md）；真实模型按需加载的实际命中率尚未实测。
- **决策：** `skill_bindings` 的键按**流程**而不是按场景划分，每条流程只绑它离不开的那一个 Skill：`weekly-note` → `memory-agent`，`weekly-report` → `memory-report`，`writing` → `material-writing`，`project` → `project-agent`。`anysearch`、`knowledge-search`、`document-review`、`knowledge-agent` 不进任何绑定，由模型在需要时自己读。旧键 `weekly` 保留为随手记的兼容别名（`memory-agent`），刻意不指向周报：旧规则文件在随手记路径上的行为因此不变。
- **理由：** 用户要的是「场景绑定 skill，模型按需调用额外 skill」。原方案同一个 `weekly` 键同时服务两条流程，周报会把 `memory-agent`、`knowledge-search` 等一并背上（按实机旧绑定 `memory-agent / knowledge-search / anysearch` 计，周报引入的技能正文 4901 字，拆分后为 `memory-report` 的 1099 字），随手记则靠「只取第 1 个」的隐式顺序凑巧正确。把绑定拆到流程这一层，才既保住底线、又不再每轮多付几千字。
- **注入实现：** 意图在提交时才判定，preset 无法事先定型，所以 `preset.skillsByFlow` 同时带出 `note` / `report` 两组，`composeConversationPrompt` 按 mode 取用（`presetSkillsFor`），缺哪一组就回落到场景键。注入位置、单条上限与 2500 字截断线均未改。
- **按需加载的通道（已验证）：** OmniDesk 隔离根上 `--dump-config` 显示 host 层 `skill-filesystem` / `tool-skill` 被关闭，但 `preset-standard` 内两者启用，扫描根为 `~/OmniDesk/runtime/dsh-home/skills`，8 个 Skill 全在。模型读得到，只是要有理由才读——因此四份底线 Skill 各加一小段「什么时候自己加载哪个」。
- **代价与已知限制：** 模型判断不到位时不会去检索，这是用户明确选择的取舍，验收按已知限制记录，不算缺陷；一次按需加载要多一次工具往返。`document-review` 与 `knowledge-agent` 目前没有任何场景会主动用到，保留在目录里等按需。
- **知识库不改：** `KnowledgeVaultPage` 只有宿主侧的扫描 / 读取 / 搜索 / 保存命令，没有 `submitTask`，检索是确定性本地全文检索。因此「知识库绑定 knowledge-search」没有注入点，只能纯按需。若以后给知识库加对话式问答，那是独立计划。
- **证据：** `cargo test --offline`、`pytest tests -q`、`npx tsc --noEmit`、`npm run build`、`verify_skill_bindings_082.py`（含 note/report 各自只注入自己那一个）、`verify_worklog_089.py`、`tests/verification/phase-worklog/verify_env_085.py`、`verify_skill_scope_107.py`。
- **复审触发：** ①真实模型实测中「该搜却不搜」的比例明显偏高，需要回到预注入；②出现第三条共用同一场景的流程，考虑把 `skillsByFlow` 的键改成任意流程名；③知识库加入模型问答，需要单独的绑定键；④用户想自己调整哪条流程绑什么，规则编辑器要能直出这些键。

### D-108（2026-11-17，OD-ARCH-174 A2 已实施）：知识检索使用专用绑定键，不占场景主指针

- **状态：** 已实施（`samples/profiles/professional.rules.json`、`desktop/src/conversationPrompt.ts`、`desktop/src/shell/HomeCanvas.tsx`、`desktop/src/shell/HomeChat.tsx`、`desktop/src-tauri/src/profile_rules.rs` 的出厂规则测试）；真实模型在默认 Profile 下的检索行为未实测。
- **决策：** `skill_bindings` 新增专用键 `knowledge` → `knowledge-search`（`max_injected: 1`）。它不参与四场景主指针的选取：`HomeCanvas` 单独读取并作为 `knowledgeSkills` 透传，`composeConversationPrompt` 只在 `knowledgeContext` 非空时于检索上下文后追加一条 151 字符检索指针（先读 `库/知识库/索引.md`、按标签定位、只加载 1–2 张卡、未命中如实说明）。无绑定或无上下文都不注入，正文不进提示词。
- **原前提失效：** D-035 记录「知识库绑定 knowledge-search 没有注入点，只能纯按需」，当时成立的前提是绑定必然带来 4901 字技能正文。OD-ARCH-173 阶段 2 把正文注入改为 ≤260 字符指针后，注入成本降到 151 字，且 `knowledge-search` 不再需要模型自行发现；按需检索的收益（少读整库）由技能正文承担，平台只负责说清「用哪个技能、读哪张索引」。
- **为什么不混入场景级绑定：** 知识检索是横切能力，可能发生在工作记录、写作、项目或无场景的普通对话里。混入 `preset.skills` 会挤占四场景「每轮只一个主指针」的位置，也会让写作场景的 `material-writing` 被知识技能顶掉。专用键让两套指针各自独立：场景主指针照旧，检索上下文命中时才多一条知识指针。
- **普通对话的透传：** `preset` 在未分类/自定义分类对话里为 null，所以 `HomeChat` 允许单独透传 `knowledgeSkills` 给组装器；`ConversationPreset` 也保留同名字段，测试与场景路径可直接带出。二者不参与 `skillsByFlow`。
- **规则资产与校验：** 绑定键校验原本只要求非空、每场景 ≤3 个技能、总键数 ≤12，没有场景白名单，`knowledge` 键直接通过；设置页把不在五个固定流程里的绑定当“额外键”原样保留，保存整表不会把它冲掉。
- **证据：** `npx tsc --noEmit` exit 0；`verify_conversation_prompt.py` 33/33、`verify_skill_bindings_082.py` 69/69、`verify_worklog_089.py` 86/86、`verify_work_review_213.py` 25/25、`verify_skill_scope_107.py` 33/33、`verify_profile_assets_109.py` 41/41；`cargo test --offline --lib -- --test-threads=1` 1200 passed / 0 failed / 1 ignored。Node 探针：weekly-note 主指针 `memory-agent` 且知识指针同时出现，writing 主指针 `material-writing` 不被知识指针替换，普通对话（preset=null）也注入知识指针。证据目录 `tests/verification/desktop/evidence/od-arch-174/`。
- **复审触发：** ①真实模型在默认 Profile 下仍不读知识卡，或反过来无检索需求也频繁读 `knowledge-search`；②知识库升级为独立对话场景，需要它自己的场景规则与主指针；③阶段 B 给 `knowledge-search` 加 `disable-model-invocation` 后，指针注入链路出现回归；④用户需要在设置页里直接编辑 `knowledge` 绑定（目前它作为额外键保留但不在固定行里展示）。

### D-036（2026-10-28，OD-ARCH-104 插件挂载已实施，待真实模型实测）：办公 Skill 随专业 Profile 挂载，基础标准保持官方插件面

**状态：** 已实施（`samples/profiles/professional.profile.patch.yml`、实机 `~/OmniDesk/runtime/dsh-home/profiles/professional/cordis.patch.yml`、`tests/verification/desktop/verify_plugin_scope_104.py`）；office 三个技能在真实会话中的实际调用尚未实测；出厂播种缺口未修。

**决策：** 办公能力（Word / PowerPoint / Excel 工作流）以 `@deepseek-ai/dsh-skill-office` 的形式只挂在 `professional` Profile 的补丁层，写作一条无 id 的顶层 `insert`。`omnidesk-base` 不加，保持「自定义 UI + DSH 官方底座」的插件面与官方 `dsh-base` 一致。

**为什么是宿主层而不是 preset 层：** DSH 的补丁语义里 `config` 是整体替换，`preset-standard` 也没有 `group: true`，不存在「往 preset 的 plugins 数组追加」的路径。而 `skill` 注册表本来就留在宿主层并且是 host + per-scope 分层（`dsh-web-app/cordis.patch.yml:493-500` 有明确注释）：宿主级 provider 落 global 层，preset 的 `skill-filesystem` 落 preset 层，agent 读合并后的目录。因此把 office 挂在宿主层，preset 的 `tool-skill` 就能列到并加载它，且不用复制 preset 里 30 余条插件声明。

**为什么不改 Rust：** `EngineConfig.patch_files` 与 Profile 自身的 `cordis.patch.yml` 两条链路都已支持；这属于 Profile 资产层，`runtime/` 零差异。

**理由：** 用户要求「基础标准 = 自定义 UI + DSH CLI 底座，和官方 DSH-desktop 没差别；切到自定义 Profile 才加载场景、Skill 与插件」。办公插件是场景能力而不是平台能力，挂在基础标准里会让「基础 = 官方」这条边界失守。

**已知缺口：** `engine_supervisor.rs::seed_profile_if_missing()` 只播种 `web` Profile，且 `package.json` 已存在即返回；没有任何安装路径把 `samples/profiles/professional.profile.patch.yml` 复制到用户机器。所以新装与升级拿不到这条补丁，需后续计划决定补种策略。

**证据：** `verify_plugin_scope_104.py` 34/34；`dsh --dump-config` 对比 professional（含 `skill-office`，顶格、无 disabled）与 omnidesk-base（0 次）；真实启动 `--profile professional --no-open --port 0` 打印 web 地址且 stderr 为空；插件直连探针列出 `office-docx / office-pptx / office-xlsx` 且正文含 `Installed LibreOffice Kit`。

**复审触发：** ①真实模型会话里看不到 office 三个技能，说明宿主层合并口径变了或 preset 未加载 `tool-skill`；②官方把 skill 注册表改成 per-preset 独占，需要把条目挪进 preset；③修补种逻辑时（决定出厂落盘方式）；④需要第二类办公插件（例如 PDF 或图片处理）时，评估是否合并成一条办公插件组。

### D-042（2026-10-29，OD-ARCH-115 已实施）：OmniDesk 写的 Skill 归它管，切走就收回

**状态：** 已实施（`desktop/src-tauri/src/profile_assets.rs` 的 `reconcile_managed_skills` / `record_managed_skills` / `retire_unwanted` / `restore_parked`、`engine_supervisor.rs::assemble_profile_assets`、`lib.rs::profile_choice_set`）；真实模型端到端未测。

**决策：** OmniDesk 装配进全局 `<dsh_home>/skills/` 的 Skill，必须登记归属；切到不需要它们的 Profile（含基础标准）时移入 `<app_root>/profiles/.parked-skills/`，切回来再归位。停放是**移动**，不是删除。

**为什么必须这么做：** DSH 的 `dsh-skill-filesystem` 把 `<dsh_home>/skills/` 当全局用户根无条件扫描，与 Profile 无关。此前切回 `omnidesk-base` 只做到「不装配」，那 8 个纪检技能仍会被引擎加载——「干净底座」只在配置层成立，Skill 层是假的。

**三条边界：**

1. **登记必须发生在装配之后。** `reconcile` 跑在装配前（此时目标 Skill 还没落盘，登记不了），所以装配成功后由 `record_managed_skills` 补登记。少了这一步，登记表永远是空的，收回也就无从谈起——本轮实现里正是这个缺口让三条集成测试首跑全红。
2. **归位优先于覆盖。** 停放区里的目录先 `rename` 回 `skills/`，目标已存在则不覆盖；随后日常装配按 `drift` 保护判定，用户改过的正文原样保留，不会被内嵌副本冲掉。
3. **基础标准仍可零写入。** 没有登记项时 `reconcile` 是纯空操作：不建 `skills/`、不建停放区、不写登记表。`standard_profile_creates_nothing_at_all` 继续有效。

**停放区已有同名目录时：** 先 `backup_dir` 成 `.bak-<epoch>`，不静默覆盖上一份停放内容。

**证据：** `cargo test --offline --test profile_assets_host` 20 passed，新增 `switching_back_to_standard_parks_managed_skills`、`switching_back_to_profile_returns_parked_skills`、`parked_skill_keeps_user_edit_after_return`；`cargo test --offline` 423 lib + 集成全绿；`verify_profile_assets_109.py` 34/34。

**复审触发：** ①DSH 改成按 Profile 隔离扫描 `skills/`，届时停放机制可以简化为只做登记；②需要多个 Profile 同时持有同名 Skill 的不同版本；③停放区需要界面上可见的清理入口。

### D-048（2026-10-29，OD-ARCH-120 已实施）：插件安装钉运行时版本，并接受 pnpm 的构建脚本放行

**状态：** 已实施（`profile_assets.rs::dsh_runtime_version` / `install_version` / `relax_dep_builds` / `install_plugin` 重试分支）；真实联网安装已在 `/tmp` 隔离根走应用入口验证通过。

**决策：**

1. **安装 spec 的版本来源 = 显式声明 → 运行时 DSH 版本。** 没有显式版本时，从运行中的 CLI 包根读 `@deepseek-ai/dsh` 的 `version` 并拼成 `<pkg>@<ver>`，绝不发裸包名。
2. **pnpm 的 `ERR_PNPM_IGNORED_BUILDS` 视为可自动放行的非致命失败。** 首次失败且输出（stdout 与 stderr 合并判定）里出现该错误时，把目标 Profile 的 `pnpm-workspace.yaml` 置 `strictDepBuilds: false`，然后**重试一次**；回执如实记录「已允许依赖构建脚本」。

**为什么：** 实测两条路都走不通——裸包名被 DSH 的 peer 兼容检查拒掉（registry 默认 `0.1.6-alpha.2` vs 运行时 `0.2.1-alpha.2`），钉了版本又被 pnpm 11 的构建审批拦住。而 OmniDesk 走的是 DSH 的非交互安装通道，界面上没有 `pnpm approve-builds` 的入口，用户除了报错没有别的出路。

**边界：**

- 只关 `strictDepBuilds` 这一个开关，不写逐包 `allowBuilds` 白名单（依赖树在装之前算不出来），也不改 `runtime/`。
- 只在该 Profile 自己的 `pnpm-workspace.yaml` 上写，且保留原有键、幂等不重复。
- 只在「首次失败且确实是这个错误」时重试一次，不做无限重试，也不掩盖其它失败原因。
- 放行范围限于用户主动点「安装」的那一个包；切换 Profile 仍不联网。

**影响：** 「缺失插件 → 点安装」第一次成为真正可完成的动作；失败回执仍保留 DSH 原样输出。

**证据：** `cargo test --offline --lib` 435 passed（新增 `runtime_version_reads_dsh_package`、`install_version_prefers_explicit_then_runtime`、`relax_dep_builds_keeps_existing_keys`）；`OMNIDESK_NET_TESTS=1` 端到端 1 passed（真实装 `@deepseek-ai/dsh-skill-office`，第二次 `attempted` 为空）；集成、`pytest` 89/30、`verify_profile_assets_109.py` 41/41、真实窗口 26/26 均不回归。

**复审触发：** ①DSH 的安装通道提供非交互的逐包批准参数（届时改回白名单更精确）；②pnpm 改变该错误码或输出流；③同一 Profile 需要装带原生编译且确实必须执行脚本的插件（此时需要显式提示用户，而不是默默放行）。
+
### D-047（2026-10-29，OD-ARCH-119 已实施）：插件身份是「包根」，子路径导出不是独立包

**状态：** 已实施（`profile_lifecycle.rs::package_root` / `detect_plugins`、`profile_assets.rs::required_plugins`）；真实联网安装未测。

**决策：** OmniDesk 对「这个 Profile 需要哪些插件」的判定，一律以 npm **包根**为身份。`cordis.patch.yml` 里 `name: '@scope/pkg/sub/entry'` 是模块子路径，归一到 `@scope/pkg` 之后再探测与展示；`package.json` 的 `dependencies` 键同样归一。归一顺序统一为 `sort + dedup`。`install_plugin` 的两段式校验保持不变。

**为什么必须这么做：** 子路径在磁盘上永远没有自己的 `package.json`，`probe_package` 必然报 `missing`；而安装通道拒绝非两段式名字。两件事叠加就是「永远报缺、永远装不上」的死角——新用户从底座建一个 Profile 就会立刻撞上，且没有任何操作能让它消失。真实窗口里表现为资产页写着「一键缺失（2）」、点安装报名字不合法。

**归一化的边界：** 只折叠 scoped 的三段及以上。`@a/b` 原样；非 scoped 的 `plain/sub` 原样返回，交给安装侧的合法性判断——宁可让它显式失败，也不静默改写成另一个包名。

**影响：** 旧登记表里已写死的子路径会在下次探测时自然纠正，不需要迁移脚本；同一 Profile 的插件清单在界面上顺序稳定。基础标准的插件面仍为空。

**证据：** `detect_plugins_folds_subpath_exports_to_package_root`、`package_root_only_strips_scoped_subpaths`；`cargo test --offline --lib` 432 passed；集成全绿；`preview_profile_custom_118.py` 真实窗口 26/26 且「一键安装缺失插件」整段消失、`plugins` 变为 `[]`。

**复审触发：** ①DSH 允许把非 scoped 子路径当独立包发布；②需要在 Profile 里并列同一包的多个子入口并要求逐个安装；③插件身份需要支持 tag / 别名（届时包根规则要扩展）。

### D-046（2026-10-29，OD-ARCH-118 已验收）：自建 Profile 必须可建、可切、可删、可找回

**状态：** 已验收（验收脚本 `tests/verification/desktop/preview_profile_custom_118.py`，真实窗口 26/26）；真实模型端到端与真实联网装插件未测。

**决策：** 用户自建 Profile 的生命周期是一条必须整段成立的链路，不能只验中间一段：

1. **建**：从「基础标准」新建时，产出的是干净工作台——不复制业务 Skill、不继承业务分类、Dock 不长出业务场景；配置只落 `dsh-home/profiles/<name>/` 与注册表。
2. **切**：确认切换后 `engine_profile` 立即等于新名字，分类表收敛为 `["plain"]`。
3. **看**：设置页「Profile 资产」必须列出它，并给出「移除」入口。
4. **删**：当前在用的 Profile 不允许移除（前端 `disabled` + 后端拒绝），必须先切回别的；移除是**移入** `app-data/profiles/.trash/<name>-<epoch>-<pid>`，同时清掉 `dsh-home/profiles/<name>`——配置可找回、引擎侧不残留。

**为什么必须整段验：** 这条链路上每一步都有独立的状态写入，只验「建出来有文件」会漏掉「切过去引擎没换」「资产页看不见」「删了但线索残留」这三类问题；而「建完直接删」在业务上根本不允许，只写单测就会误以为它可用。真实窗口一次跑完才是用户实际的动作序列。

**测试口径约束：** 自建 Profile 的顶栏徽标文案是自定义显示名，共用定位器只认「标准 / 专业」，验收脚本因此自带 `open_popover_any`；该函数必须看到弹层真的展开才返回成功（资产页里有同名条目）。「资产页还列着它」不能用一行文本证明——WebKit 不把资产行标题的 span 放进 AT-SPI 树——改用「行内『移除』按钮可见 + 注册表仍有条目」两处并证。

**影响：** 新增一条端到端验收脚本；产品代码本轮零改动。后续任何改动 `profile_lifecycle.rs` 的 create/remove、`profile_choice_set`、资产页自建列表的改动，都必须重跑本脚本。

**证据：** `preview_profile_custom_118.py` 26/26、`EXIT=0`；`pytest tests -q` 89 passed / 30 subtests；`verify_profile_assets_109.py` 41/41；facts 中 `trash_entries` 与 `dsh_trash_entries` 同为 `my-desk-1793247214-118499`。

**复审触发：** ①允许删除当前在用的 Profile（需先定义运行时如何停机）；②回收目录需要界面上的「恢复」入口；③自建 Profile 需要从非基础来源复制业务资产（届时第 1 条「干净起手」要按来源分档）；④DSH 改成按 Profile 隔离扫描 `skills/`。

### D-045（2026-10-29，OD-ARCH-117 已实施）：复制 Profile 必须带分类表，停放区必须可读

**状态：** 已实施（`profile_lifecycle.rs::create` 的分类复制分支、`profile_assets::ParkedSkill` / `list_parked`、`lib.rs::profile_assets_parked`、`api.ts` / `types.ts` / `SettingsPanel.tsx` 的「已停放」一节）；真实模型端到端未测。

**决策：** ①从 A 复制出 B 时，分类表随配置一起复制，取值顺序为「A 正在生效的设置 → A 的 `categories.json` → 出厂内嵌清单」，落盘统一走 `profile_categories::save` 以便把 `profile` 字段改写成 B；复制失败不阻断创建，B 仍可走 116 的「继承一次」。②`profiles/.parked-skills/` 提供只读清单（名字、路径、条目数），目录不存在时返回空表且不创建目录；界面只展示、不提供删除，**停放是「移走不删除」，归位由切回需要它的 Profile 触发**。

**理由：** 复制是用户「照这套工作台再来一份」的明确意图，分类表不带就等于把「当时停在哪个 Profile」这个偶然事实写进了结果。停放区在 115 之后成了唯一解释「业务技能为什么消失了」的地方；没有只读出口，用户只能翻文件系统。

**影响：** 复制出的 Profile 自带分类，之后两边互不影响（再改不回流）。停放区多一个只读命令与设置页小节；基础标准态仍然零写入——`list_parked` 只读盘、失败即返回空表。

**证据：** `create_from_profile_copies_categories`、`list_parked_is_read_only_and_sorted`、`cargo test --offline --lib` 430 passed、`--tests` 集成全绿、`verify_profile_assets_109.py` 41/41、`preview_profile_switch_110.py` 16/16（`parked_skills` 8 项、`skills_after_base` 为空）。

**复审触发：** ①停放区需要手工归位或清理入口；②同一 Skill 需要在多个 Profile 并存不同版本；③DSH 改成按 Profile 隔离扫描 `skills/`，停放机制可简化为只做登记。

### D-044（2026-10-29，OD-ARCH-116 已实施）：对话分类属于 Profile，基础标准只留「未分类」

**状态：** 已实施（`settings.rs` 的 `standard_thread_categories` / `REQUIRED_CATEGORY_KEY`、新模块 `profile_categories.rs`、`samples/profiles/professional.categories.json`、`lib.rs::profile_choice_set`、`threadCategories.ts`、`SettingsPanel.tsx`）；真实模型端到端未测。

**决策：** 对话分类表是 Profile 资产，不是全局设置。存放位置是 `<app_root>/profiles/<name>/categories.json`（schema `omnidesk.profile-categories.v1`），出厂 Profile 的清单在编译期嵌入，基础标准态只允许「未分类」（`plain`）一类。`Settings::default()` 与缺字段的旧设置文件都按「只有 plain」读回。

**为什么不继续放全局 `settings.v1.json`：** 分类是业务词汇——「工作记录 / 文案写作 / 项目跟进」只对纪检专业成立。放在全局字段里，切回基础标准后首页胶囊、历史会话下拉、设置页分类卡片仍在说业务话，干净底座在分类这一层漏了。上一轮 114/115 已让配置、场景、规则、Skill、插件跟着 Profile 走，分类是同一性质，必须有同样的归属。

**实现要点：**

1. 切换前把离开的非标准 Profile 的当前分类表**回存**到它的 `categories.json`，用户在该 Profile 下的改名与新增不会切一次就没。
2. 切入后按「目标 Profile 的文件 → 出厂内嵌清单 → 从当前分类继承一次」的次序取值；基础标准收敛为只有 `plain`，且**不写** `profiles/omnidesk-base/` 任何文件。
3. `validate_categories` 不再强制四键齐全，只要求 `plain` 存在且键唯一；缺 `weekly/writing/project` 视为该 Profile 没有这个业务分类。
4. 既有线程的 tag 一个都不改：切走后标签显示回落为「未分类」，切回原 Profile 恢复真名。这是显示口径，不是数据迁移。
5. 前端在 `onProfileChanged` 里重新拉分类，`SettingsPanel` 的 `profileEpoch` effect 清掉分类草稿与错误；`threadCategories.ts` 的初始值改成只有 plain，避免启动瞬间闪出业务分类。

**证据：** `cargo test --offline --lib profile_categories` 5 passed；`--test profile_categories_host` 4 passed；`cargo test --offline --tests` 428 lib + 全部集成套件绿；`npx tsc --noEmit` 无输出；`npm run build` 通过；`pytest tests -q` 89 passed；`verify_profile_assets_109.py` 38/38；`preview_profile_switch_110.py` 22/22 静态 + 真实窗口 16/16（`base_categories: ["plain"]`）。

**已知限制：** 分类表只在切换 Profile 时同步，手改 `categories.json` 需再切一次或重启（与场景声明文件同口径）；既有线程 tag 不迁移。

**复审触发：** ①需要在同一 Profile 内保留多套分类方案（例如按项目切换）；②自定义 Profile 的分类需要跨机器迁移或导入导出；③线程 tag 需要随 Profile 改名做批量重映射时。

### D-043（2026-10-29，OD-ARCH-114 已实施）：切换时把缺的插件摆到台面上，安装只由用户触发

**状态：** 已实施（`profile_assets.rs` 的 `required_plugins` / `ensure_plugins` / `EnsureReceipt`、`lib.rs::profile_plugins_ensure`、`TopNav.tsx`、`SettingsPanel.tsx`）；真实联网安装未在正式实例上跑。

**决策：** 切换 Profile 的回执必须列出仍未就绪的插件（`plugins_missing`），界面据此给出「安装缺失插件」入口。实际安装走 `dsh plugin --profile <p> add` 官方通道，**只由用户点击触发**，装配与切换路径不联网。

**为什么不在切换时自动装：** 装配是本地写盘，用户点「切换」的预期是切换；装插件会联网拉包，可能在受限网络里长时间挂起，也可能引入清单外的依赖变化。切换是同步操作，把网络写塞进去会让「切换失败」与「插件没网」混成一个错误。

**实现要点：**

1. `plugins_missing` 来自装配结果里 `kind == "plugin" && status != "ready"` 的项，基础标准恒为空数组。
2. `ensure_plugins` 只装探测为非 ready 的包，单个失败不中断其余，装完重新探测，`ok` 仅在全部 ready 时为 true；`still_missing` 原样回报给界面。
3. 前端在切换后若仍有缺项，弹层不自动关闭，把「缺哪几个包」直接列出来；选项是「安装」与「稍后」，不点就不联网。设置页的「一键安装」也改走同一个批量命令，减少 N 次 IPC。
4. 插件清单用所有权类型 `PluginSpec`，自定义 Profile 的登记表条目是 `String`，不为凑 `&'static str` 而 `Box::leak`。

**证据：** `verify_profile_assets_109.py` 34/34（新增「回执带缺失清单」「批量安装命令已注册」「装配路径不调用 ensure_plugins」三项静态断言）；`cargo test --offline` 423 lib + 集成全绿；`npx tsc --noEmit`、`npm run build` 通过。

**复审触发：** ①需要离线安装（内网镜像）时，安装通道要能换成可配置源；②插件安装需要进度反馈而非一次性等待；③出现「装上了但引擎仍起不来」的版本冲突案例。

### D-041（2026-10-29，OD-ARCH-113 已实施）：资产页能就地修复，且 Skill 巡检要比内容

**状态：** 已实施（`desktop/src-tauri/src/profile_assets.rs`、`lib.rs` 的 `profile_assets_repair`、`SettingsPanel.tsx`、`api.ts`、`types.ts`）；真实模型端到端未测。

**决策：** 「资产页只读、修复靠切换 Profile 或重启」这个缺口补上：用户能在设置页直接修复。同时 Skill 的就绪判定从「`SKILL.md` 在不在」改成逐文件比对摘要。

**三条子决策：**

1. **写盘由用户显式触发，默认仍不覆盖。** `sync_bytes` / `sync_skill_files` / `materialize_references` / `record_file` / `materialize` 都加了 `overwrite_drift` 参数，日常装配（启动、切换 Profile）传 `false`，只有 `profile_assets_repair` 传 `true`。恢复出厂内容时先 `backup_of` 成 `.bak-<epoch>`，再写回。`drift` 保护没有因为多了一个按钮而放松。
2. **Skill 就绪 = 每个文件都对。** 新增 `expected_skill_files`（仓库优先、内嵌兜底）与 `inspect_skill`，逐文件比 sha256，得出 `ready / stale / drift / missing`。旧逻辑只看 `SKILL.md` 存在与否，用户改了正文仍显示「已就位」——这是假绿，必须修。
3. **基础标准仍然零写入。** `materialize_with(scope, standard, true)` 在标准 Profile 上照旧直接返回，连目录都不建；修复按钮在基础标准下不渲染。

**为什么不把「缺插件」塞进修复按钮：** 修复只写本地出厂资产，不联网。插件是另一条路径（`profile_plugin_install`，`dsh plugin add`），资产页另给「一键安装缺失插件（N）」，逐个安装、逐项回执，失败不中断其余。混在一起会让「点一下修复」意外产生网络请求。

**证据：** `cargo test --offline` 423 lib + 集成 2+1+13+6+5+10+17+3+1 全绿，其中 `profile_assets_host` 新增 `inspect_detects_edited_skill_body`、`repair_fills_missing_and_backs_up_drift`、`repair_standard_profile_still_writes_nothing`；`verify_profile_assets_109.py` 29/29；`npx tsc --noEmit`、`npm run build`、`pytest tests -q` 均通过。

**复审触发：** ①需要在修复时不备份（例如空间受限环境）；②出现 Profile 之外还需要「一键恢复」的资产（规则、分类配置）；③Skill 正文改由远端分发，届时 `stale` 与网络版本比对要重新设计。

### D-040（2026-10-29，OD-ARCH-112 已实施）：引擎与插件探测必须同源

**状态：** 已实施（`desktop/src-tauri/src/engine_supervisor.rs` 的 `locate_engine_dir` 与 `EngineConfig::from_env`、`desktop/src-tauri/src/profile_assets.rs` 的 `default_dsh_cli_for` / `locate_cli`）；真实模型端到端未测。

**决策：** 引擎启动时解析的引擎目录与 DSH CLI，必须与插件探测/安装用的解析走同一个函数。分发环境下两者不得各自推导路径。

**三条子决策：**

1. **推导只有一份。** `default_dsh_cli_for(repo_root, app_root)` 是唯一入口，`default_dsh_cli()` 与引擎 `from_env` 都调用它。复制同一段路径拼接是「面板说有、引擎没有」的直接成因。
2. **候选按安装布局兜底，但只认真实存在的结构。** 引擎目录依次试 `<repo>/engine`、`<app_root 上一级>/engine`、`$HOME/OmniDesk/engine`，且必须含 `omnidesk_engine/`；全不中时返回首候选交给 `validate()` 如实报错，不伪造可用。
3. **路径推导可测，就别碰进程环境变量。** `locate_cli(repo_root, app_root, home)` 显式接收三个根，单测不读写 `OMNIDESK_*`。并行测试改环境变量会污染同进程的其它用例，制造假失败。

**为什么不内嵌运行时：** 引擎目录与 DSH 运行时是独立安装物，体积与许可边界都不适合塞进二进制。这一层只做「找得到」，不做「自带」。

**证据：** `cargo test --offline` 423 lib + 集成 2+1+13+6+5+10+14+3+1 全绿；`distributed_layout_resolves_engine_and_cli_without_repo` 覆盖 `repo_root` 不存在时的定位；`npx tsc --noEmit`、`npm run build`、`pytest tests -q` 均通过。

**复审触发：** ①安装器改为非 `~/OmniDesk/{app,runtime,engine}` 布局；②出现第二个需要独立定位的运行时组件；③用户希望应用自带运行时（需重新评估体积与许可）。

### D-039（2026-10-29，OD-ARCH-111 已实施）：Profile 的 Skill 与写作资产随二进制内嵌

**状态：** 已实施（`desktop/src-tauri/src/profile_seed.rs`、`profile_assets.rs`、`lib.rs`、`engine_supervisor.rs`）；真实模型端到端未测。

**决策：** 出厂 Profile 依赖的 Skill 正文与写作资产在编译期内嵌进二进制，作为仓库目录不可用时的唯一来源。开发机仍优先用仓库 `skills/`，分发到用户机器后自动退回内嵌副本。

**为什么必须内嵌：** `profile_assets` 原来的仓库根来自 `task_shell::repo_root_hint()`，其兜底是 `env!("CARGO_MANIFEST_DIR")`——编译期源码绝对路径。deb / AppImage 装到用户机器上，那个目录不存在或不可用，于是「切换 Profile」能装出配置、场景声明与规则，8 个 Skill 与写作 references 却全部落 `missing_source`。用户看到的正是「切过去了但工作台是空的」。内嵌约 110K，对 7.5MB 二进制无实质影响，也与本模块既有的 `include_str!`（manifest / patch / decl / rules）做法一致。

**四条子决策：**

1. **仓库优先、内嵌兜底。** 仓库里该 Skill 有 `SKILL.md` 就用仓库，开发期改 `skills/` 立即生效；否则用内嵌正文。代价是两边可能漂移，用逐字节比对测试兜住，而不是靠人工同步。
2. **两条来源写同一套状态。** 新增 `sync_skill_files`：仓库目录与内嵌表都先归一成 `(相对路径, 字节)`，再走既有三态写入（created / updated / unchanged / drift），并逐文件登记摘要到 `.assets.v1.json`。这样「开发机写入 → 用户机器内嵌读取」不会把同一份内容误判成用户改动。
3. **内嵌不放松 drift 保护。** 内嵌是「多一个来源」，不是「有权覆盖」。用户改过的 Skill 在无仓库环境下同样报 `drift`、同样不动。
4. **路径判断改成「可用即用、不存在就走兜底」。** 三处传递仓库根（`profile_choice_set`、`profile_assets_view`、`assemble_profile_assets`）统一加 `is_dir()` 过滤；`default_dsh_cli()` 按「仓库根 → `<app_root 上一级>/runtime` → `~/OmniDesk/runtime`」逐个 `is_file()` 探测，都不中则返回首选候选，由上层如实报「找不到 DSH CLI」。

**不做的事：** 不内嵌 `node_modules` 与 DSH 运行时本身（体积与许可边界都不合适，且运行时是独立安装物）；不改 Profile 白名单与切换时序；不覆盖用户改动；不改变「基础标准零写入」的结论。

**证据：** `cargo test --offline` 422 lib + 51 集成全绿；新增 4 个集成测试（`embedded_seed_fills_skills_without_repo`、`embedded_seed_matches_repo_sources_byte_for_byte`、`embedded_skill_user_edit_is_not_overwritten`、`inspect_without_repo_expects_embedded_seed`）；`verify_profile_assets_109.py` 24/24；`verify_profile_switch_110.py` 22/22；`npx tsc --noEmit`、`npm run build`、`pytest tests -q` 均通过。

**复审触发：** ①Skill 总体积涨到影响二进制分发（例如加入大量范例正文）时，评估改为随包的资源目录而非内嵌；②需要不重建二进制就热更新 Skill 时，重新评估来源优先级与签名校验；③新增第二类需要出厂 Skill 的非标准 Profile 时，把内嵌表从静态清单改为按 Profile 分组的清单；④安装器把 DSH 运行时放到默认布局之外时，重新排 `default_dsh_cli()` 的候选顺序。


### D-038（2026-10-29，OD-ARCH-110 已实施）：切换 Profile = 换引擎，必须一次到位

**状态：** 已实施（`desktop/src-tauri/src/lib.rs` 的 `adopt_engine_config` 与 `profile_choice_set`、`desktop/src/App.tsx`、`shell/TopNav.tsx`、`SettingsPanel.tsx`）；真实模型端到端未测。

**决策：** Profile 是「换一个工作台」，不是「存一个名字等下次启动」。切换必须在同一次操作里完成换引擎、换场景、换规则，中途不得出现「新规则 + 旧引擎」的组合。

**五条子决策：**

1. **顺序固定为：装配 → 写盘 → 重读配置 → 立屏障 → 换配置 → 停旧引擎 → 结局。** 屏障必须早于换配置。否则「换完配置、还没停旧引擎」这段窗口里，新任务会按新 Profile 的规则与注入 Skill 被放行，却被送进仍在运行的旧 Profile 引擎。
2. **两份配置来自同一份 `EngineConfig`。** `adopt_engine_config` 按值接收 `fresh`，supervisor 与 `HostSnapshot` 各取一份克隆。界面显示的 Profile、准入判定用的 Profile、引擎启动用的 Profile 必须同源，否则会出现三处各说各话。
3. **失败关闭。** 旧引擎未能确认停止时 `change.fail(reason)`，屏障保留，回执 `engine_stopped: false`，前端不刷新场景。宁可让用户看到「切换未完成、需重试」，也不接受静默的权限错配。
4. **配置解析失败回滚设置。** 先写盘再 `from_env`；解析失败就把 `engine_profile` 写回切换前的值，避免「磁盘说 A、引擎跑 B」。
5. **不做任务排队与排空。** 切换立即中断在途生成。要做「等当前任务跑完再切」得引入任务队列与切换态，超出本轮范围；那一类需求应作为独立特性重新评估。

**为什么不重启应用：** 引擎本来就是按需惰性启动的（`stop_engine` 后下一条任务自然 `start()`），场景声明、规则与注入 Skill 又都读运行中的配置。因此「停旧引擎 + 换配置 + 前端重读声明」已经足够，重启整个窗口只会多一次白屏与状态丢失。

**为什么环境变量优先于界面设置：** `EngineConfig::from_env` 的解析优先级是 env > settings > 通道默认。env 是开发与测试用的隔离开关，被界面悄悄盖掉会让自动化验证失去意义。代价是：任何脚本要测「顶栏切换」，都必须把 `OMNIDESK_DSH_PROFILE` 留空。

**证据：** `cargo test --offline` 422 lib + 51 集成（2+1+13+6+5+10+10+3+1）全绿；`verify_profile_switch_110.py` 22/22；`preview_profile_switch_110.py` 真实窗口一轮三步 11 项 checks 全 true（`evidence/od-arch-110/`）；`npx tsc --noEmit`、`npm run build`、`pytest tests -q` 均通过。

**复审触发：** ①用户要求「切换前排空在途任务」；②出现需要跨 Profile 迁移会话上下文的需求；③多窗口 / 多实例同时用不同 Profile；④引擎停止耗时超过 10 秒成为常态，需要改成可配置或后台化。

### D-037（2026-10-29，OD-ARCH-109 已实施）：Profile 是一份可安装的资产包

**状态：** 已实施（`desktop/src-tauri/src/profile_assets.rs`、`profile_lifecycle.rs`、`lib.rs`、`engine_supervisor.rs`、`SettingsPanel.tsx`、`TopNav.tsx`）；真实模型端到端未测。

**决策：** OmniDesk 本体保持干净初始环境；Profile 携带自己需要的配置、场景声明、规则包、Skill 与插件清单。切换 Profile 时按清单自动装配，标准 Profile 一个字节都不写。

**五条子决策：**

1. **标准即零写入。** `profile == omnidesk-base`（web-api 通道）时 `materialize` 直接返回，连 `dsh-home/profiles` 都不创建。这是「基础标准 = 自定义 UI + DSH 官方底座」这条产品承诺的代码级落实。
2. **幂等三态，永不覆盖用户改动。** 文件不存在 → 补写；当前摘要等于上次我们写入的摘要 → 更新（先 `.bak-<epoch>` 备份）；其余 → 记 `drift` 并说明原因，一律不动。判定依据是 `<app-root>/profiles/<name>/.assets.v1.json` 里记的哈希，不靠猜。
3. **装配发生在应用启动期，失败不阻断启动。** 引擎是按需启动的（首条任务才 `start()`），把装配挂在引擎启动上会导致冷启动后永不装配——真实窗口实测如此。现在 `build_state()` 在窗口创建前同步装配一次，`start()` 保留幂等兜底；结果写 `logs/profile-assets.log`，错误同时 `eprintln`，但不让整机打不开。
4. **插件安装必须由用户点击。** 随运行时携带的包永远 `ready`，不联网；只有本地解析不到的才算 `missing` 并显示「安装」按钮，执行 `dsh plugin --profile <p> add <pkg>`，显式传 `DSH_HOME` 以免装进 `~/.dsh`。安装结果原样展示 stdout/stderr 与退出码。
5. **自建 Profile 靠登记表管理，移除可恢复。** `app_root/profiles/index.v1.json`（schema `omnidesk.profiles.v1`）登记 `name / label / created_at / origin / plugins`；出厂 Profile 与当前 Profile 不可删除，移除走 `profiles/.trash/<name>-<epoch>-<pid>/` 重命名而非 `rm`。自建 Profile 的 Skill 只按自身 `rules.json` 的 `skill_bindings` 补齐，不写配置文件——配置由用户自己负责。

**为什么不走「每个 Profile 独立 Skill 目录」：** skill-filesystem 在 web app 里由 `preset-standard` 拥有，补丁对 `config` 是整体替换，要隔离就得复制整份 30 余项 preset 配置，升级即漂移。保持 107/108 的共享目录 + 按流程预注入模型。

**证据：** `cargo test --offline` 420 lib + 14 集成全绿；`verify_profile_assets_109.py` 24/24；`preview_profile_assets_109.py` 真实窗口两轮全通过（`evidence/od-arch-109/`）；`npx tsc --noEmit`、`npm run build`、`pytest tests -q` 均通过。

**复审触发：** ①打包分发后仓库 `skills/` 不在原位，需要把 Skill 正文内嵌进二进制；②出现第二类需要出厂装配的非标准 Profile（例如月报），评估是否把静态表扩展为可配置清单；③用户希望 Profile 间真正隔离 Skill 目录，需重新评估 preset 整体替换的代价；④插件安装需要离线包时，评估本地包目录来源。

### D-109（2026-11-17，OD-ARCH-178/179 已实施）：模型思考档位采用「宿主已验证清单 + 证据门」架构

**背景与问题：** DSH 原版链路要求 Profile 按 model 声明 `reasoningEfforts`，未声明时 `session/selectModel` 拒绝一切显式档位（含 off），`session/prompt` 路径却静默忽略——两条路径行为不一致，而 OmniDesk 发行链的 opendesign 模型恰恰没有声明，导致用户永远无法设置思考等级，模型跑默认重思考档（实测一轮 404 秒、65k 字符思考文本）。

**决定：** 档位能力的唯一事实源是宿主侧已验证清单（`model_routes.rs` `VERIFIED_EFFORTS`，只收「经真实调用实测」的映射，未实测不入表），在 modelCatalog 与覆盖文件渲染两端合并生效；前端全部提交路径与 UI 选项都必须经两层证据门（目录优先、Profile 兜底，「证明支持才下发」）。未声明模型不传档位——它们本就没有思考可关，不传即等效直出。UI 选项由声明集合渲染（DSH 原版目录驱动行为）。

**为什么不直接改 Profile seed：** opendesign 路由的实际来源是共享凭据层与运行期覆盖文件，seed 静态声明覆盖不到全部安装形态；宿主清单对旧安装也能经「保存一次路由 / 恢复出厂」生效，且以「实测才声明」杜绝替端点谎报能力。

**已知边界（runtime 上游缺口，不做宿主侧 hack）：** ①bash 工具已有截断+溢落盘，但阈值是 runtime 内部常量、非配置面（tool-bash Config 仅 runInBackground/promoteOnTimeout），54KB 级输出会整段回灌上下文；②agent-loop 无步数预算配置面，收敛只能靠 persona 规则（提示词建议）；③turn 失败后 DSH 会把错误经 `agent/inbox/spliced` 拼进收件箱，属原版自适应设计，OmniDesk 不拦截。

**证据：** 真实 DSH 双向验证——未声明模型 off 被拒并优雅降级（`verify_effort_select_degrade.py` 4/4）、声明后 off 被 selectModel 接受且任务成功（正向用例 PASS）；cargo 1217/0；verify_arch_178 20+24、arch_176 71/71。

**复审触发：** ①上游 DSH 提供 bash 输出阈值或步数预算配置面时，改回配置驱动并删除本清单的对应缺口记录；②出现第二个实测模型时扩展清单并复查合并规则；③DSH selectModel 行为变化（如接受未声明模型档位）时重新评估证据门的必要性。

### D-111（2026-11-19，OD-ARCH-185 阶段 1 已实施）：脱敏采用「会话作用域 + 稳定别名表」双轨

**背景：** 出站脱敏的占位符原先只在会话内存生效，写入本地文档后换会话无法还原；用户要求“粘贴文本、无文档”场景下全链路保持脱敏一致性。

**决定：** 主链（提示词出站）保持会话作用域映射；另建持久稳定别名表（本机 config/pseudonym-map.v1.json，0600，原子写），同一实体跨会话/跨文档固定同一自然掩码（张** 等），unmask 侧用持久别名还原旧文档形态。金额不持久化；别名表只解决稳定性，不提高启发式覆盖率（精确覆盖仍靠敏感词典）。默认启用、无用户弹窗；文件不进 Git、不外发。工具读取原文的通道在阶段 2（镜像工作区）前不消除，且受 runtime 读边界缺口限制。

**复审触发：** ①runtime 提供工具结果/读取边界钩子时评估镜像强制化；②别名表条目数或文件大小异常增长（例如金额被误持久化）；③多设备同步需求出现——别名表跨设备一致性需要重新设计（当前仅本机）。

### D-110（2026-11-17，候选方向登记，未采纳）：周期性流程的声明式定义（借鉴 swamp-club/swamp 设计）

**背景：** 外部项目 swamp-club/swamp（AGPLv3 + 扩展/定义例外；运行强制 swamp-club 账号）的核心哲学是把 agent 的即兴劳动沉淀为「类型代码 + YAML 定义」分离的声明式工作流：验证前置、运行留痕、数据工件版本化可链。分析结论：工具本身不可引入（AGPL 与自有 PolyForm 授权冲突、外部账号违背本地优先、与 DSH 引擎/工作记录体系形成平行事实源），但其「验证过的重复流程应沉淀为可审阅定义，而非模型每轮即兴」的理念值得登记。

**候选方向（未采纳，属真实需求出现才立项）：** 周期复盘 / 周报 / 当日摘要沉淀为 OmniDesk 自有的极简流程定义——宿主确定性执行材料汇集与校验，模型只负责起草环节，定义可审阅、可版本化、每次运行留痕。遵循 pi 极简口径：不做通用工作流引擎、不建注册表、不加平台原语。

**复审触发：** ①用户要求自定义复盘周期 / 自定义模板 / 调度执行（真实需求出现即立项）；②意图分类（OD-ARCH-176）误判率上升且场景分支持续膨胀时，评估声明式定义替代硬编码分支；③出现同类外部设计且授权兼容时重新评估。

### D-111（2026-11-18，OD-READ-001 初步实施）：读书页采用「段落锚点 + 本地目录 + 草稿确认」

**状态：** 已实施（`desktop/src-tauri/src/reading_store.rs`、`desktop/src/shell/ReadingPage.tsx`、`scripts/reading_attachment_extract.py`）；真实桌面窗口与真实模型输出尚未验收。

**决策：** 读书页是平台内置入口，不写进 Profile 场景声明；书目、章节、批注、阅读进度与整理稿保存在仓库外 `~/OmniDesk/reading/`，以每书一份 JSON + 轻量 meta 为权威源，不引入数据库、不接微信读书/GitHub 远程书架。

**四条子决策：**

1. **锚点用「章节 + 段落 + code point 偏移 + 引文」四元组。** 单纯保存 DOM 位置无法跨重启；单纯保存页码在重排后失效。落盘前用段落原文复核偏移与引文，找不到时按引文重新定位，仍找不到就拒绝，避免生成指向错字的假划线。
2. **划线、标记、想法共用一张批注结构。** 标记是段落级书签（start=end=0）；想法可带引文或独立存在；AI 解释保存为「想法」并标 `source=ai`，不与读者原话混淆。
3. **AI 只产草稿，用户确认才落盘。** 解释/查概念只发送当前段落、选中引文与问题；整理只发送读者已有批注。整理稿保存到 `notes/<book_id>/`，导出 Markdown 到 `exports/`，都不自动写知识库，也不需要模型直接写文件。
4. **导入是用户显式选文件，不扫描目录。** 纯文本优先 Rust 按 UTF-8 读，非 UTF-8 与 PDF/DOCX/EPUB 交给既有 Python helper；超过 32 MiB、只有元数据没有正文、路径命中禁区时明确失败，不伪造内容。重复导入按正文 SHA-256 返回已有书，不覆盖。

**理由：** 这三个参考项目（lamplit / dsh-weread / deep-read-summarize）都把「书内位置、批注、AI 结果」分开存储，并强调原文可回查；OmniDesk 继续遵守文件优先与仓库外数据边界，先用可读 JSON 支撑个人规模，等真实并发/检索瓶颈出现再评估 SQLite。

**影响：** 新增 `reading_library / reading_import_book / reading_book / reading_annotation_* / reading_progress_set / reading_note_* / reading_export_notes` 命令；读书入口在 Dock 固定显示，不受 Profile 管辖；导入与 AI 任务不改变工作记录、知识库或成果目录。

**证据：** `cargo test --lib -- --test-threads=1` 1225/0/1 ignored；`reading_store` 5/5、`reading_source` 2/2；`cargo check`、`npx tsc --noEmit`、`npm run build` 通过；`node --experimental-strip-types --test src/readingAi.test.mjs` 4/4；EPUB/GBK 纯文本 helper 手工样例通过（`/tmp/od-reading-helper-test`）。真实窗口点击、真实模型整理与跨段选择尚未验证。

**复审触发：** ①书目或批注规模导致书架列表/阅读器出现可观察卡顿；②需要跨段划线、重叠批注重建或多人共享；③用户要求接入微信读书/GitHub 等远程书架；④AI 整理稿需要直接写入知识库；⑤真实模型结果出现无法回查的引文或编造原文。

### D-112（2026-11-24，已实施）：AI 原生单主 Agent + 按需 Eco 子 Agent

**状态：** 已实施。仓库规则、Codex 模型配置与子 Agent 默认配置已调整；旧双会话规范与固定 OpenCode agent 文件已移除。当前会话仍由 Eco 承载，主模型配置对新会话生效。

**决策：** 采用单主 Agent 持续指挥、按需调度子 Agent 的工作模式。主 Agent 使用 OpenDesign/glm-5.3-flash（High），负责需求理解、关键决策、调度、关键审核和最终验收。默认执行走 OpenDesign/deepseek-v4.1-flash-eco（High），承担调查、实现、修复、重构、文档、测试与 Git。Eco 出现明确能力瓶颈时才升级到 OpenDesign/deepseek-v4.1-flash（High）。

**执行：**

1. AGENTS.md 改为 8 条极简工程原则，并写入模型优先级、Eco 优先调度、统一工作循环、单会话管理、风险分级验证和 Git 边界。
2. Codex 全局配置 model 设为 OpenDesign/glm-5.3-flash，model_reasoning_effort 设为 high；[agents] 默认子模型保持 OpenDesign/deepseek-v4.1-flash-eco、effort high；修改前备份为 config.toml.bak-od-ai-native-20261124。
3. 删除固定 OpenCode 角色 .opencode/agents/super-plan.md、.opencode/agents/super-worker.md 与 .opencode/opencode.json，避免继续形成固定规划/执行双角色。
4. 删除旧双会话与强制任务卡规范：docs/development/OMNIDESK_ENGINEERING_STANDARD.md、IMPLEMENTED_RULES.md、CONTEXT_MANAGEMENT_STANDARD.md、SKILL_ADAPTATION_MATRIX.md、HANDOFF_TEMPLATE.md。Git 历史保留原文。
5. docs/BUILDER-Task-Instruction-Template.md 改为按需使用的子 Agent 任务指令模板，默认 Eco/High，不再要求先获批计划或完成后等待独立复核会话。
6. PLANS.md 与 README.md 只做口径修正，保留共享状态文件作为恢复入口，不要求每个任务建立正式计划。

**取舍与影响：** 主 Agent 不再被要求亲自完成所有执行工作，也不再为每个任务生成完整计划、交接文件或独立审核会话。数据安全、凭证边界、runtime/ 不可改、用户数据不得擅自覆盖等硬边界保留。Cost 优化依赖 Eco 承担实际执行；主模型仍可能直接处理关键路径上的即时阻塞。全局 Codex 配置会影响其他项目的新会话，这是实现“主 Agent 为 GLM”的直接方式。

**证据：** 配置文件事实：~/.codex/config.toml 第 13 行 model=OpenDesign/glm-5.3-flash，第 4 行 model_reasoning_effort=high，第 255/257 行子 Agent 默认 Eco/high。ocx agent injection set 返回 Injection settings saved，guidance=true，sync=true。git diff --check 退出 0。子 Agent 调度已以 Eco/High 实测发起（agent Dirac）；独立复审首轮发现 3 处中/低残留，修正后复查为无。

**未验证：** 本轮当前会话不能热切换到 GLM；主模型实际调用质量与新会话启动后的模型显示需在下一会话确认。旧文档删除后的外部链接未逐一检查，仓库内仅保留历史引用。

**复审触发：** ①新会话仍未使用 GLM/High，或 Codex 配置被 OpenCodex 重写；②子 Agent 默认模型被改回其他模型；③Eco 频繁失败且升级后仍不可用；④实际使用表明单主会话出现上下文退化或调度成本高于收益。

### D-113（2026-11-27，OD-WT-605 扩展）：素材收集联网检索走本机 AnySearch CLI，结果按收藏落盘待审核

**决策：** 写作素材收集阶段新增宿主命令 writing_web_search：检索词经 gate_user_text 红线与掩码后调用本机 AnySearch CLI（薄封装，不在仓库内打包 CLI；`~/.codex` 与 `~/.agents` 技能目录探测 + `ANYSEARCH_SKILL_DIR` 环境变量），CLI 缺失时如实报错。检索结果只返回界面，用户勾选后经 material_create 既有闸门按 user 收藏落盘（source_location 存 URL，tags 标「联网检索」），进素材篮并按用户选择确认、采纳进本次素材包；AI 生成内容仍须人工确认（D-080 不变）。

**理由：** D-079/D-082 的词法检索只覆盖本地素材与知识库；公开规范与政策原文需要外检能力。AnySearch 已是常备推荐插件（OD-ARCH-177），用户侧已安装；结果一律走既有素材审核五态，AI 无写通道的纪律（D-080）不放宽。

**影响：** 素材收集从「只收本地」扩展为「本地 + 联网」；检索词会发到外部服务（AnySearch），红线与掩码闸门在 IPC 层先行；写作流新增 1 个 IPC（命令基线 296 → 297）。

**复审触发：** ①AnySearch 匿名额度不敷使用或服务不可达；②检索结果质量低（连续多次无关）；③用户要求更换检索渠道时评估扩展 provider。

### D-114（2026-11-27，OD-WT-605 扩展修订）：用户明确选中外部检索结果时，保存动作可同时确认并采纳

**决策：** 联网检索结果的「存入并采纳」由用户一次点击完成：material_create 落盘 → material_review confirm → writing_select_materials adopt。确认动作仍由用户触发，AI 与检索链路没有写审核状态的通道；D-080 对 AI 生成素材的人工确认要求不变。素材落 work/素材篮，与知识库分离。

**理由：** 用户已经阅读标题/摘要并可先「读取全文」，再选中该条来源，属于明确选择；继续要求二次审批只会增加操作负担。素材仍可在素材库编辑、退回或移出素材包。

**影响：** 联网检索来源的素材默认以「已确认」状态进入素材篮并直接采纳进当前任务；其他来源（工作记录提取、AI 候选）保持待审核流程。

**复审触发：** 出现误采纳或来源质量不可控时，恢复逐条审核。

### D-115（2026-11-28，OD-WD-001/601）：写作状态允许按步骤退回，步骤导航收进标题行

**决策：** 写作状态表增加回退边：大纲待确认→素材收集中，写作中→大纲待确认/素材收集中，待核验→大纲待确认/素材收集中。状态迁移仍走 writing_status_transition 并写原因记录。写作台把六步流程收进标题行，点击当前或之前的步骤即执行对应回退并打开该步页面；本章上下文改为标题行「本章」抽屉，主画布只保留纸面。

**理由：** 实际写作中换素材、重写大纲是常态；只允许单向推进会让用户新建任务重来。回退只改状态与记录，不删已有正文、素材或版本，用户可继续在原任务上迭代。

**影响：** 状态表由单向链变为带回退边的图；回退后生成大纲/章节的宿主校验按新状态放行。左/右指导栏退出主画布，步骤与上下文入口共享标题行空间。

**复审触发：** 回退造成正文/大纲与素材明显不一致且无法恢复时，评估回退前的快照或确认提示。

### D-116（2026-11-28，OD-WT-605/606/607）：章节素材映射显式化，素材移出级联清理

**决策：** OutlineSection 增加 inherit_materials（旧大纲默认 true）：true = 沿用任务素材包，false = 只用本章 material_ids（允许为空）。新增 writing_outline_set_section_materials 只改本章映射并写大纲快照，不改变状态与结构。新增 material_delete：先把该素材从所有任务 selected_material_ids 与已确认大纲章节映射中移除，再移入 work/.trash/素材篮（可恢复）。大纲支持 start_no 局部重写，前 N-1 章保留。

**理由：** 「本章素材为空」此前被解释为沿用整包，导致移出最后一条后素材又出现；显式标记让「本章不用素材」可以表达。删除素材若不同步引用，后续大纲/章节生成会因读取缺失素材而失败，因此必须级联清理。

**影响：** 大纲.md 增加「素材继承：任务/本章」行；旧文件无该行按 true 解析。素材删除会改写引用它的任务与大纲快照，均可在回收目录恢复素材文件，但引用不会自动恢复。

**复审触发：** 用户需要「临时停用某素材但保留素材库」时，改为隐藏/停用标记而非删除。

### D-117（2026-11-28，专项评估）：写作分页从六步流程转向沉浸式写作工作台

**决策：** 按 docs/od-wt-800-immersive-writing-evaluation.md 实施 6A-6F：正文画布与草稿层（连续编辑/自动保存/专注模式）取代六步导航与「下一步」大卡；AI 助手侧栏（对话+动作白名单+选中工具条）取代抽屉式 AI；模型四作用域（默认/当前/本任务/仅本次）与 provider/model/effort 解耦；风格三层（通用/类型/本次要求）按用途选维度注入；审校与写作分时（确定性问题+AI 审阅分组、批量应用+版本恢复撤销）；三入口（直接写作/带入内容/专题研究）进入同一画布。九态状态机保留为内部成熟度机制，移除「章节全有内容自动进待核验」的隐式迁移，改为用户显式「完成初稿」。

**理由：** 现有写作页正文不可编辑（无任何输入入口），用户只能「模型生成→确认」，与「个人写作为中心、AI 随时响应」的产品定位冲突；状态机/版本/引用/选段/风格卡等底层契约已稳定，改造集中在编排与展示层；模型参数与档位耦合使任务级切换实际不可用。

**影响：** WritingDesk 从流程导航转为画布外壳；WritingSectionEditor 保留为生成/修订服务；新增 writing_draft/writing_assistant/writing_research 模块与 draft.json/assistant.jsonl 旁路文件（删除不影响旧任务打开）；任务 JSON 新增 quick_start/model_preference 可选字段（serde default）；cupsfilter HTML 兜底确认失效改纯文本；verify 基线全面更新（命令基线 300→324）。旧任务/正文/引用/版本格式不变，可读可写。

**复审触发：** 草稿与版本出现覆盖冲突事故、模型切换导致上下文错乱、三层风格互相污染时，重新评估草稿层与模型缓存策略。

### D-118（2026-12-20，0.2.101）：首次同步先做显式对齐，避免无基线三方合并

**决策：** 从未成功同步过的本机（`last_sync <= 0`）不再直接执行普通三方合并。同步页先展示四域目录映射与差异预检，用户选择「以 Mac 为准」（先把本机不同或独有文件备份到 `sync/first-align-backup-<时间>/`，再按 Mac 内容覆盖并清理本机多余文件）或「合并两端」。`library` 域固定映射库根，知识库只作为库根下的子目录；`reading` 目录加入本机设置；普通同步记录各域上次根目录，检测到目录变更或目录缺失时拒绝执行，需先以 Mac 为准重新对齐。首次对齐完成前后台自动同步不启动。

**理由：** 没有快照时两端同名文件全部成为冲突，Windows 本机旧数据会被打上数千个冲突副本，本机独有文件也会被推上 Mac；先对齐一次再增量更符合「Mac 是主存储」的预期，也避免换目录后被误判为删除同步到 Mac。

**影响：** `state.json` 新增 `roots` 记录各域上次本地根目录；首次对齐按 work、library、artifacts、reading 顺序逐域落盘并更新快照；同步脚本新增 `--align-preview`、`--align-mac` 与 `--progress-file`；Gateway manifest 响应增加 `roots` 元信息；设置页新增「软件信息」（版本号、GitHub 更新检查与链接）。

**复审触发：** 首次对齐出现误覆盖且备份不可恢复、Gateway 无法提供域根路径，或用户需要首次直接合并而频繁跳过推荐项时，重新评估备份与对齐流程。

### D-119（2026-12-20，0.2.102）：同步范围收紧与批量打包传输

**决策：** `reading` 域不同步 RSS 订阅与文章（`rss/`、`books/rss-*`、`meta/rss-*`、`exports/`），只同步本地书籍、笔记与 `progress/*.json`；阅读进度/时长以快照 `progress_base` 为基线按日期累加两端新增秒数，进度百分比与更新时间取较新一端，合并后上传 Mac；阅读统计汇总全部 `progress/*.json`。`artifacts` 域只同步最终交付扩展名并跳过脚本、字体、中间目录与源码包。需要传输多个文件时走 `POST /api/sync/bundle`（tar.gz + 逐文件 SHA-256 校验），失败自动回退逐文件。

**理由：** RSS 文章缓存占 Mac 清单 3680 个文件中的 3258 个，逐文件 HTTPS 往返在跨境隧道上成为首次对齐瓶颈；过程文件不是用户需要的交付物。阅读时长采用基线增量合并可避免重复计数，同时让两端各自新增的阅读时间累加。

**影响：** 同步客户端与 Gateway 新增 bundle 接口；`state.json` 对进度文件保存 `progress_base`；首次对齐页与同步页说明更新，成果与阅读域同步数量大幅减少。旧的 RSS/过程文件在升级后仅从同步范围排除，不删除两端已有本地文件。

**复审触发：** 用户需要在多端阅读同一篇 RSS 文章或同步订阅清单时，可改为仅同步订阅清单/已读元数据；若打包响应在慢链路上仍超时，再评估按大小分片或流式下载。


### D-120（2026-12-26）：设置页提供 AnySearch Skill 一键安装

**决策：** 用户明确要求在设置页「技能与插件」增加 AnySearch Skill 安装入口。新增宿主命令 `capability_install_anysearch`，从公开上游 `anysearch-ai/anysearch-skill` 的固定 tag `v2.1.0` 下载白名单运行文件到 `~/.codex/skills/anysearch`（已有安装则更新该目录，保留 `.env`），不打包 CLI、不在安装阶段执行下载内容；安装后写入指向 `platform::resolve_node()` 的跨平台 `runtime.conf`，并把 Skill 文本改为优先按 `runtime.conf` 调用（Windows 用 PowerShell）。

**理由：** 专业 Profile 仍保持精简工具面（`web_search` 关闭），Mac 的联网检索依赖本机 AnySearch CLI，Windows 新装没有该 CLI；把安装变成界面可发现的单步操作，避免手工下载、找 Python 依赖与改 PATH。上游 Node CLI 零依赖且 OmniDesk 已要求 Node.js 24.9+，因此优先用它生成运行时配置；写作素材检索仍沿用既有 Python CLI 定位与内置 `python-vendor`。

**影响：** 仅对 AnySearch Skill 放开下载安装；DSH 插件安装/插件市场冻结（D-030）不变。下载失败时页面保留项目页链接并显示原因；真实 Windows PowerShell/模型调用与匿名检索额度需实机复测。

**复审触发：** 上游发布新版本或下载域名不可达；Windows 实机 PowerShell 调用失败；匿名额度不足或用户需要配置 `ANYSEARCH_API_KEY`；用户要求改为打包 CLI 或恢复原生 `web_search`。
