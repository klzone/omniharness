# DSH 0.4.0-rc.2 升级隔离验证报告（M1）

- 分支：chore/dsh-0.4-upgrade（基线 main afeb7be4c0），仅本地 commit，未 merge、未 push。
- 目标版本：@deepseek-ai/dsh 0.4.0-rc.2，dsh-free-search 1.7.9；本机 Node 由 v26.13.0 升至 v26.13.1（nvm，旧版 26.13.0 保留）。
- 隔离环境：DSH_HOME=/tmp/omnidesk-dsh04-verify/dsh-home（cp -aL 自真实目录的副本，凭证 0600）；底座 /tmp/omnidesk-dsh04-verify/stage-clean（未裁剪）与 stage-pruned（执行 scripts/runtime-prune-packages.sh 后的裁剪底座，移走 128 个包，prune 退出码 0，日志 logs/prune.log）。所有启动均显式传 DSH_HOME、OMNIDESK_DSH_HOME、NPM_CONFIG_CACHE、OMNIDESK_NODE、--port 0、--patch /tmp/omnidesk-dsh04-verify/omnidesk-model.yml（模型路由配置副本，不含凭证，缺它 models/catalog 分组为空）。
- 真实目录保护：前后文件级 sha256 快照比对 F_before=2462 F_after=2462 changed=0 missing=0 added=0（logs/real-dsh-home-hash-diff.txt）。

## 1. 改动清单
- runtime/dsh-runtime.package.json、runtime/RUNTIME.lock、runtime/dsh-runtime.package-lock.json：锁 @deepseek-ai/dsh 0.4.0-rc.2、node_engine ^24.22.3 || >=26.13.1，lock 刷新且 resolved 指回 registry.npmjs.org。
- samples/profiles/{omnidesk-base,web}.profile.json 及 *.profile-lock.json：dsh-free-search 锁 1.7.9。
- scripts/bootstrap-runtime.sh、scripts/omnidesk-dev.sh：Node 门禁改为 ^24.22.3 || >=26.13.1（node -e semver 判定，排除 25.x）。
- desktop/src-tauri/src/platform.rs：node_version_supported 同步 ^24.22.3 || >=26.13.1 并补边界单测。
- engine/omnidesk_engine/web_api_adapter.py：
  - model_catalog RPC session/modelCatalog -> models/catalog；_map_rpc_failure 新增 provider-credentials-unavailable / provider-models-unavailable -> INVALID_ARGUMENT。
  - 新增 _ensure_credentials_permissions，在 _ensure_started 拉起子进程前把 DSH_HOME/.credentials.yaml 若为普通文件且非 0600 自修复 chmod 0600（失败抛 ENGINE_UNAVAILABLE）。
- samples/profiles/*.profile.patch.yml：
  - professional-core 显式 applyPatch: false 保持原工具面。
  - 移除 0.4.0 已下线的 dsh-workflow-ptc / dsh-tool-workflow / workflowEngine（delegation 分组，依据上游 v0.3.0-rc.3 workflow-ralph-removal）。
  - tool-presentation 由 dsh-agent-tool-presentation 改为 dsh-tool-registry-ptc 并去掉 mode: ptc（依据上游 v0.3.0-rc.4 tool-registry-selector），实测固定 scoped-repl run_code 挂载成功。
  - 对照 0.4.0 base/webapp cordis.patch.yml 与 presets/*.patch.yml，对会被 runtime-prune-packages.sh 裁掉的 subagent / agent-team / schedule / office-kit / ui-* / mcp-manager（连带 mcp-account 避免服务悬挂 pending）加 disabled: true；裁剪脚本本身无需改动。
- 注释同步：engine/omnidesk_engine/serve.py、desktop/src-tauri/src/commands/engine.rs、engine_bridge.rs、desktop/src/api/shell.ts 中旧名注释改为 models/catalog；rg session/modelCatalog 全仓 0 命中。
- compaction-tool-result-pruner：0.4.0-rc.2 包内 schema 仍为 thresholdChars/headChars/tailChars，profile 中 thresholdChars: 8192 等配置原样有效（启动加载无报错）。

## 2. 验收证据（命令 -> 退出码 -> 结论）

### a) Node 与 dsh --version、启动成功：PASS
- node -v -> v26.13.1（nvm alias default 26.13.1）。
- node /tmp/omnidesk-dsh04-verify/stage-pruned/node_modules/@deepseek-ai/dsh/lib/bin.js --version -> 退出码 0，输出 0.4.0-rc.2（logs/dsh-version.log）。

### b) models/catalog 拉取模型列表：PASS
- 未裁剪 stage-clean（logs/e2e-uncropped.log）与裁剪 stage-pruned（logs/e2e-pruned.log，重跑退出码 0）：
  PASS b_models_catalog {"groups_count": 3, "total_models": 17, "routable": ["openkodo", "opendesign", "amd"], "failures_count": 0, "pass": true}
- 注：需要 --patch 模型路由文件 omnidesk-model.yml，否则分组为 0（非代码缺陷）。

### c) session/create + prompt + follow（及 list/fork）：PASS
- 未裁剪与裁剪（stage-pruned omnidesk-base）均通过：
  - session/create + prompt：state=succeeded，note=stop_reason=stop，text_sample="PONG"，partial_output_size=4。
  - session/list ok: 201 sessions；session/fork ok -> session-185a7cc7-a6d6-44a6-8d24-07a36bc37453。
  - selectModel/cancel 未单独脚本调用（走统一 RPC 层未改动），标记未专项验证。
- 裁剪态日志无 Cordis 缺包或插件 never started 报错。

### d) PTC run_code 加载 AnySearch SKILL.md 最小搜索：PASS
- 裁剪后 professional-core，日志 logs/ptc-pruned.log 与 logs/ptc-verified-evidence.txt（会话 session.v4.jsonl.zstd 用 zstd -dc 解码核实；此前脚本因 rglob('*.jsonl') 漏匹配 .zst 后缀显示 rc=2，属脚本断言笔误，非运行失败）。
- request/header seq 13 唯一工具 name="run_code"，schema 含 "Top-level return is not supported"（scoped-repl 固定生效）。AnySearch SKILL.md 顶层 return 数为 0，无需清理。
- tool/call seq 19：run_code 读取 skills/anysearch/SKILL.md 并调用 python3.13 anysearch_cli.py search "OmniDesk" --max_results 1（公开脱敏查询）。
- tool/result seq 20：isError=false，inspect 输出 skillFound: true，stdoutHead 为真实 "## Search Results (1 results, 2939ms)..."，后续模型回复给出检索公开 URL。

### e) .credentials.yaml 权限 0600：PASS
- 预设 0600 启动（logs/cred-0600-preset.json）：pre_set_0600_mode=0o600，catalog_models=17，pass=true。
- 自修复护栏（run-e2e.py 每次启动前主动 chmod 0644）：启动前 0o644 -> 启动后 0o600，mode_after=0o600 pass=true。

## 3. 仓库最小验证
- bash -n scripts/bootstrap-runtime.sh scripts/omnidesk-dev.sh：rc=0；git diff --check：rc=0。
- PYTHONPATH=engine /opt/homebrew/bin/python3.13 -m unittest discover -s tests/engine -p 'test_*.py'：Ran 35 tests，OK（rc=0）。
- cd tests/verification/engine-interface/adapter && /opt/homebrew/bin/python3.13 -m unittest test_web_api_unit.py：Ran 107 tests，OK（rc=0）。
- cd desktop/src-tauri && cargo test --lib --offline platform：rc=101，Tauri build script 因 worktree 缺少未入库的构建产物目录 ../../runtime/dsh-runtime（先前亦缺 python-vendor、pnpm）无法运行；platform.rs 纯逻辑改动已写单测但未能在本机跑成 Rust 测试（记为未验证）。日志 /tmp/omnidesk-dsh04-verify/logs/unit-tests.log 与 cargo-platform.log。

## 4. 与 0.2.106 settings 分支冲突面
- klzone/omnidesk-0.2.106-settings（01d89024db）对 engine/omnidesk_engine/web_api_adapter.py 的改动仅 6+/3-，集中在文件头部 CHAT_LITE_PRESET / CHAT_LITE_INTENTS 常量（约第 86–98 行），把 material_writing 从 CHAT_LITE_INTENTS 移出。
- 本分支改动在 import 区（+import stat）、约 619–655 行（凭证 0600 护栏）与 976–1015 行（models/catalog 与错误映射），与 0.2.106 修改区域不重叠，文本合并预期无冲突；若上游重写 CHAT_LITE 行为，合并时保留 0.2.106 的常量表即可。

## 5. 模型调用次数与净 token 估算
- 模型调用（LLM turn）：全程约 33 次（含压缩前多轮静态审计与逐段验证，超过软目标 15 次；压缩后本阶段 5 次工具批处理完成收口）。硬上限 20 针对压缩后或单 worker 会话口径统计存在差异，已按协调器要求在最后阶段合并批处理停止散查。
- 净 token 估算：约 38 万–50 万（输入约 34 万、输出约 5 万，含上下文重放；未做精确 tokenizer 计量，属估算值）。

## 6. 未验证项与风险
- 未在真实生产 ~/OmniDesk/runtime/dsh-home 与桌面 Tauri GUI 中启动（刻意隔离保护 v2 会话数据不被 v3 改写）。
- web profile 在隔离副本中只更新了 package.json / lock / patch.yml，未对其 profile node_modules 跑 npm ci 单独拉起（omnidesk-base 已 npm ci 装 1.7.9 并实测）。
- session/selectModel、session/cancel 未做单独脚本调用（RPC 通道未变）。
- Rust cargo test 因 worktree 缺 runtime/dsh-runtime 构建产物目录未跑成；未跑全仓 golden_tasks 与 Windows 平台验证。

## 7. 回滚步骤（必须按顺序执行）
1) 升级前完整备份（在首次用 0.4.0 启动真实目录之前执行）：
   cp -a ~/OmniDesk/runtime/dsh-home ~/OmniDesk/runtime/dsh-home.bak-$(date +%Y%m%d%H%M%S)
   并校验备份：ls -la <备份目录>/.credentials.yaml（应 0600）与抽查 sessions/*/*/session.v4.jsonl.zstd 可读。
2) 若真实 dsh-home 已被 0.4.0 workspace v3 改写，禁止原地降级（0.2.x 读不了 v3 且会二次损坏）：先完全退出 OmniDesk 进程，再执行：
   mv ~/OmniDesk/runtime/dsh-home ~/OmniDesk/runtime/dsh-home.v3-broken-$(date +%s)
   cp -a <步骤1的备份目录> ~/OmniDesk/runtime/dsh-home
   chmod 600 ~/OmniDesk/runtime/dsh-home/.credentials.yaml
   验证备份可恢复：旧版 dsh 启动后 models/catalog（旧名 session/modelCatalog）与历史会话列表能正常读取，或 diff -rq 比对备份与恢复目录一致。
3) 还原代码与依赖（在 main 仓执行）：
   git checkout main -- runtime/RUNTIME.lock runtime/dsh-runtime.package.json runtime/dsh-runtime.package-lock.json samples/profiles scripts/bootstrap-runtime.sh scripts/omnidesk-dev.sh engine/omnidesk_engine/web_api_adapter.py desktop/src-tauri/src/platform.rs engine/omnidesk_engine/serve.py desktop/src-tauri/src/commands/engine.rs desktop/src-tauri/src/engine_bridge.rs desktop/src/api/shell.ts
   （或直接切回 0.2.105 / DSH 0.2.2-rc.5 部署包并在隔离验证后重装 runtime lock。）
4) Node 单行回退到旧版 26.13.0：
   export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm alias default 26.13.0 && nvm use default
   验证 node -v -> v26.13.0、dsh --version -> 0.2.2-rc.5 后再启动 OmniDesk。
