# DSH 0.4.0-rc.2 升级交接卡

- 分支：chore/dsh-0.4-upgrade（worktree: /Users/yvan/orca/workspaces/MyWorkStation/dsh-0.4-upgrade），仅本地 commit，未 merge / 未 push。
- 完整报告：artifacts/dsh-upgrade-report.md；实跑与测试原始日志在 /tmp/omnidesk-dsh04-verify/logs/。

## 改了什么
1. 运行时锁 @deepseek-ai/dsh 0.4.0-rc.2、dsh-free-search 1.7.9，刷新 package-lock 与 profile lock（resolved 指回 npmjs.org）。
2. Node 门禁（bootstrap-runtime.sh、omnidesk-dev.sh、platform.rs）改为 ^24.22.3 || >=26.13.1；本机 nvm 已升 26.13.1（保留 26.13.0 可一行回退）。
3. web_api_adapter.py：session/modelCatalog -> models/catalog；provider-credentials-unavailable 映射 INVALID_ARGUMENT；启动前自动修复 .credentials.yaml 为 0600。
4. profile patch：professional-core applyPatch: false；移除已下线 workflow-ptc 插件组；tool-presentation 换 dsh-tool-registry-ptc（scoped-repl run_code）；对被 runtime-prune-packages.sh 裁掉的包加 disabled: true。裁剪脚本未改。

## 验证结论（真实运行 + 单测）
- 隔离副本（/tmp/omnidesk-dsh04-verify/dsh-home）上，未裁剪与裁剪后均 PASS：dsh --version=0.4.0-rc.2、models/catalog 17 模型、session/create+prompt+follow 返回 PONG、list/fork 正常。
- PTC run_code 固定 scoped-repl 实测通过：读 AnySearch SKILL.md（顶层 return=0）并真实搜索返回结果（isError=false）。日志中 PTC_RC=2 是脚本搜 .jsonl 漏掉 .jsonl.zstd 的断言笔误，zstd 解码记录已核实成功（logs/ptc-verified-evidence.txt）。
- 凭证 0644 自修复到 0600、预设 0600 启动均 PASS。
- Python 单测 engine 35 项 + web_api 107 项全过；rg session/modelCatalog 0 命中。
- 真实 ~/OmniDesk/runtime/dsh-home 前后文件哈希 2462 个文件 changed=0 / added=0 / missing=0，零污染。

## 未验证与合并注意
- Rust cargo test 因 worktree 缺 gitignored 构建资源目录 runtime/dsh-runtime 未跑成；web profile 未在隔离副本单独 npm ci 启动；selectModel/cancel 未单独调用；未碰生产 GUI。
- 与 0.2.106 settings 分支在 web_api_adapter.py 修改区域不重叠（对方只改第 86–98 行 CHAT_LITE_INTENTS，预期可自动合并）。

## 回滚要点
首次真实升级前先 cp -a 备份 dsh-home；若真目录已被 v3 改写，禁止原地降级：停服 -> mv 坏目录 -> cp -a 备份还原并 chmod 600 凭证 -> git checkout main 还原 runtime/profiles/adapter 等文件 -> nvm alias default 26.13.0 && nvm use default。详见报告第 7 节。
