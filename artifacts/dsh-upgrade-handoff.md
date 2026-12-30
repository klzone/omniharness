# DSH 0.4.0-rc.2 升级交接卡

- 分支：chore/dsh-0.4-upgrade（仅本地 commit，未 merge / 未 push）。完整报告：artifacts/dsh-upgrade-report.md；实跑日志在 /tmp/omnidesk-dsh04-verify/logs/。

## 改动要点
- 锁 dsh 0.4.0-rc.2 / dsh-free-search 1.7.9 及 lock；Node 门禁 ^24.22.3 || >=26.13.1（本机已升 26.13.1，保留 26.13.0）。
- web_api_adapter.py：models/catalog；provider-credentials/models-unavailable -> INVALID_ARGUMENT；0600 护栏（lstat 非 FileNotFoundError OSError 包成 ENGINE_UNAVAILABLE，symlink 不跟随）。
- platform.rs 第 205 行改为 .map(node_version_supported)。professional 两处 dsh-tool-fs 加 applyPatch: false（其他 profile 沿用上游默认）；移除 workflow-ptc；tool-registry-ptc；裁剪包 disabled（web 的 ui-settings-general 已去掉启用块并加 disabled）。

## 验证结论
- 未裁剪 stage-clean（omnidesk-base）与裁剪 stage-pruned（omnidesk-base、web）三套实跑均通过：17 模型、PONG、list/fork、0600；web 已 npm ci 装 dsh-free-search@1.7.9，无 Cordis 缺包报错（logs/e2e-uncropped.log、logs/e2e-web-pruned.log）。
- Python 单测 engine 35 项 + web_api 110 项（含新增 3 项）全过；rustc --test 独立编译 platform.rs 通过，node_major_parses_common_forms 与全部 16 项 platform 测试 PASS（logs/rustc-platform.log）。
- 真实 ~/OmniDesk/runtime/dsh-home 前后 2462 个文件哈希 changed=0 / added=0 / missing=0。

## 未验证与合并注意
- Tauri 完整 cargo test 因 worktree 缺 gitignored 资源目录 runtime/dsh-home-seed 未跑完整 crate（platform.rs 已独立编译测试）；selectModel/cancel 未单独调用；PTC await tools.<name> 桥接未专项测；未碰生产 GUI。
- 与 0.2.106 共同改动文件为 web_api_adapter.py（对方只改 86–98 行 CHAT_LITE_INTENTS）与 desktop/src/api/shell.ts（对方删 43 行，本分支仅改 1 行注释），区域均不重叠。

## 回滚要点（完整命令见报告第 7 节）
1. 升级前 cp -a 备份 dsh-home，用 find sessions -type f 匹配 session.* 校验会话文件可读（0.2.2-rc.5 不全是 .v4 后缀）与凭证 0600。
2. 回滚顺序：先 nvm alias default 26.13.0 && nvm use default 切旧 Node → git checkout afeb7be4c0 -- <runtime/profile/adapter 等路径>（已合 main 则 git revert -m 1 <merge-commit>，严禁 checkout main）→ bash scripts/bootstrap-runtime.sh 并在 runtime/dsh-runtime 与 profiles 跑 npm ci 装回旧依赖，确认 dsh --version=0.2.2-rc.5 → 停服并 pgrep -fl 检查 omnidesk 与 dsh 确认无残留 → 若真目录被 v3 改写则 mv 后 cp -a 备份还原（禁止原地降级）→ chmod 600 凭证 → diff -rq 核对 sessions 一致后再启动。