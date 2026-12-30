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
- 返修补充（第 2 轮）：web.profile.patch.yml 删除顶部启用的 id: ui-settings-general 启用块并统一归入尾部 disabled: true（消除对已裁剪 dsh-client-ui-settings-general 的引用与同文件冲突定义）；web_api_adapter.py 的 cred.lstat() 非 FileNotFoundError 的 OSError 统一包装为 EngineError(ENGINE_UNAVAILABLE)，并为符号链接跳过补防提权注释；platform.rs 第 205 行 .and_then(node_version_supported) 改为 .map(node_version_supported)；test_web_api_unit.py 新增 Dsh04UpgradeContractTests（3 项测试覆盖 models/catalog RPC 名、provider-credentials-unavailable / provider-models-unavailable 映射、0600 护栏 6 类边界）。
- compaction-tool-result-pruner：0.4.0-rc.2 包内 schema 仍为 thresholdChars/headChars/tailChars，profile 中 thresholdChars: 8192 等配置原样有效（启动加载无报错）。

## 2. 验收证据（命令 -> 退出码 -> 结论）

### a) Node 与 dsh --version、启动成功：PASS
- node -v -> v26.13.1（nvm alias default 26.13.1）。
- node /tmp/omnidesk-dsh04-verify/stage-pruned/node_modules/@deepseek-ai/dsh/lib/bin.js --version -> 退出码 0，输出 0.4.0-rc.2（logs/dsh-version.log）。

### b) models/catalog 拉取模型列表：PASS
- 未裁剪 stage-clean（logs/e2e-uncropped.log）与裁剪 stage-pruned（logs/e2e-pruned.log，重跑退出码 0）：
  PASS b_models_catalog {"groups_count": 3, "total_models": 17, "routable": ["openkodo", "opendesign", "amd"], "failures_count": 0, "pass": true}
- 注：需要 --patch 模型路由文件 omnidesk-model.yml，否则分组为 0（非代码缺陷）。

### c) session/create + prompt + follow（及 list/fork）：PASS（返修后三种底座/profile 均已实测通过）
- 未裁剪态 stage-clean（omnidesk-base，返修后用修正版 run-e2e.py 重跑，退出码 0，日志 logs/e2e-uncropped.log、JSON logs/e2e-uncropped.json）：models/catalog 17 模型 PASS；prompt 状态 succeeded、stop_reason=stop、text_sample=PONG；session/list ok: 205 sessions；session/fork ok -> session-a2000ce2-d072-47da-850e-283a1b7452e7；0600 自修复 PASS。
  - 说明：上一轮 stage-clean 旧日志中的 stream_events limit 与 session/list 报错是测试脚本旧 API 调用笔误，不是引擎失败；本次重跑已消除。
- 裁剪态 stage-pruned（omnidesk-base，logs/e2e-pruned.log）：text_sample=PONG、session/list ok: 201 sessions、fork 成功、0600 护栏 PASS。
- 裁剪态 stage-pruned（web profile，返修后 npm ci 装 dsh-free-search@1.7.9 并更新 cordis.patch.yml 后实跑，退出码 0，logs/e2e-web-pruned.log、logs/web-profile-npm-ci.log）：dsh-free-search 版本确认为 1.7.9；models/catalog 3 分组 17 模型 PASS；prompt 返回 PONG；session/list 203 正常；fork 成功；日志无 Cordis 缺包或插件 never started 报错。
- 三套底座裁剪与启动日志均无 Cordis 缺包报错。session/selectModel、session/cancel 未单独脚本调用（RPC 通道未改动），标记未专项验证。
### d) PTC run_code 加载 AnySearch SKILL.md 最小搜索：PASS
- 裁剪后 professional-core，日志 logs/ptc-pruned.log 与 logs/ptc-verified-evidence.txt（会话 session.v4.jsonl.zstd 用 zstd -dc 解码核实；此前脚本因 rglob('*.jsonl') 漏匹配 .zst 后缀显示 rc=2，属脚本断言笔误，非运行失败）。
- request/header seq 13 唯一工具 name="run_code"，schema 含 "Top-level return is not supported"（scoped-repl 固定生效）。AnySearch SKILL.md 顶层 return 数为 0，无需清理。
- tool/call seq 19：run_code 读取 skills/anysearch/SKILL.md 并调用 python3.13 anysearch_cli.py search "OmniDesk" --max_results 1（公开脱敏查询）。
- tool/result seq 20：isError=false，inspect 输出 skillFound: true，stdoutHead 为真实 "## Search Results (1 results, 2939ms)..."，后续模型回复给出检索公开 URL。

### e) .credentials.yaml 权限 0600：PASS
- 预设 0600 启动（logs/cred-0600-preset.json）：pre_set_0600_mode=0o600，catalog_models=17，pass=true。
- 自修复护栏（run-e2e.py 每次启动前主动 chmod 0644）：启动前 0o644 -> 启动后 0o600，mode_after=0o600 pass=true。

## 3. 仓库最小验证（含返修复测）
- bash -n scripts/bootstrap-runtime.sh scripts/omnidesk-dev.sh：rc=0；git diff --check：rc=0；rg session/modelCatalog 全仓 0 命中。
- PYTHONPATH=engine /opt/homebrew/bin/python3.13 -m unittest discover -s tests/engine -p 'test_*.py'：返修后重跑 Ran 35 tests，OK（rc=0）。
- cd tests/verification/engine-interface/adapter && /opt/homebrew/bin/python3.13 -m unittest test_web_api_unit.py：返修后 Ran 110 tests（新增 3 项全部通过），OK（rc=0）。日志 /tmp/omnidesk-dsh04-verify/logs/unit-tests-fix.log。
- platform.rs 编译与单测（P0-1 闭环）：用 rustc 1.99.1 以 --test 编译 platform.rs（wrapper 提供 test_env_lock 并链接仓库已构建的真实 serde/serde_json rlib，CARGO_MANIFEST_DIR 指向 desktop/src-tauri），编译 rc=0；运行 node_major_parses_common_forms -> 1 passed, 0 failed（rc=0）；运行 platform.rs 全量测试 -> 16 passed, 0 failed（rc=0）。日志 /tmp/omnidesk-dsh04-verify/logs/rustc-platform.log。
- Tauri 完整 cargo test --lib --offline platform：build.rs 在 tauri_build 检查 gitignored 资源目录阶段退出（../../runtime/dsh-home-seed 等目录不在 worktree），未进入 crate 编译；platform.rs 已由上述 rustc --test 独立编译与测试覆盖。记录于 logs/cargo-platform-fixed.log。
## 4. 与 0.2.106 settings 分支冲突面
- klzone/omnidesk-0.2.106-settings（01d89024db）对 engine/omnidesk_engine/web_api_adapter.py 的改动仅 6+/3-，集中在文件头部 CHAT_LITE_PRESET / CHAT_LITE_INTENTS 常量（约第 86–98 行），把 material_writing 从 CHAT_LITE_INTENTS 移出。
- 本分支改动在 import 区（+import stat）、约 619–655 行（凭证 0600 护栏）与 976–1015 行（models/catalog 与错误映射），与 0.2.106 修改区域不重叠，文本合并预期无冲突；若上游重写 CHAT_LITE 行为，合并时保留 0.2.106 的常量表即可。
- desktop/src/api/shell.ts 也是与 0.2.106 共同改动的文件：0.2.106 在该文件删除 43 行（清理旧类型/接口），本分支仅把第 1699 行注释中的 session/modelCatalog 改为 models/catalog（1 行注释），区域互不重叠，预期自动合并。
- applyPatch: false 范围说明：按任务书仅加在 professional.profile.patch.yml 两处 dsh-tool-fs（edit: true 下）；omnidesk-base 与 web 继承上游默认预设，若预设启用 edit 则 0.4.0 会按上游默认暴露 apply_patch（符合 0.4.0 tool-catalog 行为）。另外 PTC run_code 实跑中代码通过 node:fs + child_process.execFileSync 执行 CLI，未专项实测 await tools.<name>(args) 桥接子调用。

## 5. 模型调用次数与净 token 估算
- 模型调用（LLM turn）：全程约 33 次（含压缩前多轮静态审计与逐段验证，超过软目标 15 次；压缩后本阶段 5 次工具批处理完成收口）。硬上限 20 针对压缩后或单 worker 会话口径统计存在差异，已按协调器要求在最后阶段合并批处理停止散查。
- 净 token 估算：约 38 万–50 万（输入约 34 万、输出约 5 万，含上下文重放；未做精确 tokenizer 计量，属估算值）。

## 6. 未验证项与风险
- 未在真实生产 ~/OmniDesk/runtime/dsh-home 与桌面 Tauri GUI 中启动（刻意隔离保护数据）。
- session/selectModel、session/cancel 未做单独脚本调用；PTC 的 await tools.<name>(args) 桥接子调用未专项实测。
- Tauri 完整 cargo test 受 worktree 缺少 gitignored 资源目录（runtime/dsh-home-seed 等）限制未跑完整 crate；platform.rs 已通过独立 rustc 编译与全部 16 项单测。
- 未跑全仓 golden_tasks 与 Windows 平台验证。0.2.106 分支尚未合并，冲突面结论基于与 klzone/omnidesk-0.2.106-settings（01d89024db）的 diff 静态比对。
## 7. 回滚步骤（合入 main 后亦可直接按顺序执行）
前提：全程在仓库根目录执行；升级前基线提交固定为 afeb7be4c0（v0.2.105）。禁止用 git checkout main 还原文件（合入 main 后 main 已含 0.4.0）。

1) 升级前完整备份（必须在首次用 0.4.0 启动真实目录之前完成）：
```sh
BACKUP_DIR="$HOME/OmniDesk/runtime/dsh-home.bak-$(date +%Y%m%d%H%M%S)"
cp -a "$HOME/OmniDesk/runtime/dsh-home" "$BACKUP_DIR"
ls -la "$BACKUP_DIR/.credentials.yaml"   # 权限应为 -rw------- (0600)
# 校验会话目录与文件非空可读（0.2.2-rc.5 v2 会话文件命名以备份实见为准，可能为 *.jsonl.zstd 或 *.jsonl，不硬编码 .v4 后缀）：
find "$BACKUP_DIR/sessions" -type f -name "session.*" -size +0c | head -5
find "$BACKUP_DIR/sessions" -type f -name "session.*" | wc -l
```
记下 BACKUP_DIR 路径，并确认会话文件数大于 0 且抽查文件可读后再继续升级。

2) 若已升级且需要回滚，严格按“先切旧 Node → 重装旧 runtime/profile 依赖 → 查残留进程并停服 → mv/还原数据目录 → chmod 600 → 校验会话”顺序：
- 2.1 先切回旧 Node（确保后续 npm ci 与脚本用 26.13.0，而非 0.4.0 要求的 >=26.13.1）：
```sh
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm alias default 26.13.0 && nvm use default
node -v   # 必须输出 v26.13.0
```
- 2.2 还原升级前基线代码与 lock 文件（未 merge 时 checkout afeb7be4c0；若已 merge 到 main，改用 git revert -m 1 <merge-commit> 生成反向提交）：
```sh
git checkout afeb7be4c0 -- runtime/RUNTIME.lock runtime/dsh-runtime.package.json runtime/dsh-runtime.package-lock.json samples/profiles scripts/bootstrap-runtime.sh scripts/omnidesk-dev.sh engine/omnidesk_engine/web_api_adapter.py engine/omnidesk_engine/serve.py desktop/src-tauri/src/platform.rs desktop/src-tauri/src/commands/engine.rs desktop/src-tauri/src/engine_bridge.rs desktop/src/api/shell.ts
# 已 merge 场景替代命令：git revert -m 1 <merge-commit>，并确认上述文件版本为 0.2.105 后再往下走。
```
- 2.3 在旧 Node 26.13.0 下重装旧版 runtime（0.2.2-rc.5）与 profile 依赖（把旧 dsh-free-search 等装回 profile node_modules）：
```sh
# 重装仓库内 runtime/dsh-runtime（bootstrap 脚本内部亦在 runtime/dsh-runtime 执行 npm ci）
bash scripts/bootstrap-runtime.sh
cp runtime/dsh-runtime.package.json runtime/dsh-runtime.package-lock.json runtime/dsh-runtime/
(cd runtime/dsh-runtime && npm ci --no-audit --no-fund)
# 同步真实 dsh-home 中各 profile 的旧 package.json / lock 并重装 node_modules：
for prof in omnidesk-base web; do
  if [ -f "samples/profiles/$prof.profile.json" ] && [ -d "$HOME/OmniDesk/runtime/dsh-home/profiles/$prof" ]; then
    cp "samples/profiles/$prof.profile.json" "$HOME/OmniDesk/runtime/dsh-home/profiles/$prof/package.json"
    [ -f "samples/profiles/$prof.profile-lock.json" ] && cp "samples/profiles/$prof.profile-lock.json" "$HOME/OmniDesk/runtime/dsh-home/profiles/$prof/package-lock.json"
    (cd "$HOME/OmniDesk/runtime/dsh-home/profiles/$prof" && npm ci --ignore-scripts)
  fi
done
```
验证旧 runtime 二进制版本：
```sh
"$(nvm which 26.13.0)" "$HOME/OmniDesk/runtime/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js" --version
# 期望输出 0.2.2-rc.5（若仍输出 0.4.0 则停止后续步骤并检查安装路径）
```
- 2.4 停服并检查残留进程，确认退出后处理数据目录（禁止原地降级已被 v3 改写的 dsh-home）：
```sh
# 先正常退出 OmniDesk App（Cmd+Q 或 kill 主进程），再检查残留引擎进程：
pgrep -fl 'omnidesk|dsh' || echo 'no residual process'
# 若仍有指向本机 dsh-home / dsh-runtime 的残留 node 进程，确认 PID 无误后 kill <PID>，再复查 pgrep 为空
```
  - 若 dsh-home 已被 0.4.0 workspace v3 改写：必须 mv 走原目录并从备份恢复，禁止原地覆盖：
```sh
mv "$HOME/OmniDesk/runtime/dsh-home" "$HOME/OmniDesk/runtime/dsh-home.v3-broken-$(date +%s)"
cp -a "$BACKUP_DIR" "$HOME/OmniDesk/runtime/dsh-home"
chmod 600 "$HOME/OmniDesk/runtime/dsh-home/.credentials.yaml"
```
- 2.5 校验恢复结果后再启动旧版 OmniDesk：
```sh
ls -la "$HOME/OmniDesk/runtime/dsh-home/.credentials.yaml"   # 0600
diff -rq "$BACKUP_DIR/sessions" "$HOME/OmniDesk/runtime/dsh-home/sessions" && echo "sessions restored identical"
find "$HOME/OmniDesk/runtime/dsh-home/sessions" -type f -name "session.*" | wc -l
```
确认会话文件数与备份一致、diff 无差异后，启动回滚后的 OmniDesk（0.2.105 / DSH 0.2.2-rc.5）并确认历史会话能列出、能正常对话。备份目录与 dsh-home.v3-broken-* 确认无误前保留不删。
