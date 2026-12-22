# OmniDesk / MyWorkStation 惯性坑

> 只基于本仓配置、脚本与门禁源码（Mac mini 工作环境）。验证命令以 `docs/verification-core-gates.md` 为准；先看本页再动手。

## 高频惯性坑

1. **Python 版本。** 不要在 macOS 用系统 `python3`（3.9.6）。门禁要求 Python 3.10+，本机统一显式调用 `/opt/homebrew/bin/python3.13`（CI 用 3.11）；Gateway pytest 若该解释器未装 pytest，改用装有 pytest 的 Python 环境。
2. **Linux 专用脚本。** `scripts/dev-ui.sh` 依赖 `scripts/lib/port-owner.sh` 的 `ss`/`/proc`/`readlink -f`；`scripts/omnidesk.sh` 的进程核对也读 `/proc`。macOS 上不要用它们做自动验证，按 `docs/verification-core-gates.md` 直接跑 cargo/npm/显式 Python 门禁。
3. **UI 直连 Python/DSH。** `desktop/src/` 通过 `desktop/src/api/` 的 `invoke` 走 Tauri IPC，`desktop/src-tauri/tauri.conf.json` 的 CSP 只允许 `connect-src 'self' ipc: http://ipc.localhost`。不要在 React 里 `fetch`/WebSocket 直连 Python 或 DSH，也不要引入直接文件系统写；新能力先加 Rust `#[tauri::command]` 再在 API 层封装。
4. **改动 runtime/。** `runtime/deepseek-harness` 是 `.gitmodules` 登记的只读子模块。不要改其文件、不要提交子模块指针变更、不要把 DSH 内部数据格式当产品协议；适配逻辑放 `engine/` 或 `desktop/src-tauri/`。
5. **增删 Tauri 命令漏对齐。** 每个 `#[tauri::command]` 必须出现在 `desktop/src-tauri/src/lib.rs` 的 `generate_handler!`，并由 `tests/verification/desktop/export_commands_2043.py` 导出集合核对（当前 277 命令 / 277 注册）。增删后先 `--write tests/verification/desktop/evidence/od-harden-2043/commands-baseline.json` 刷新本地基线，再跑 `verify_hardening_2043.py`。
6. **忽略本地命令基线文件。** `tests/verification/desktop/evidence/` 被 `.gitignore` 排除；没有 `commands-baseline.json` 时 `verify_hardening_2043.py` 会跳过基线比对。新 worktree/清理环境先重新导出本地基线，不能只看“绿”就认为命令全对齐。
7. **Release 漏 custom-protocol。** `desktop/src-tauri/Cargo.toml` 默认不启用任何 feature，release 打包必须带 `--features custom-protocol`（CI macOS 为 `npx tauri build --features custom-protocol --target universal-apple-darwin --bundles dmg`，Windows 带 `--bundles nsis`）。缺了它 release 仍读 `devUrl` `http://127.0.0.1:5273`，无 dev server 就 `Connection refused`。
8. **测试数据根使用仓库名。** 宿主在 `desktop/src-tauri/src/task_shell.rs`、`desktop/src-tauri/src/knowledge_vault.rs` 拒绝含 `/myworkstation`、`omniharness`、`deepseek-harness`、`/.dsh` 等片段的路径。合成测试放 `/tmp/...`（如 `/tmp/omnidesk-*` 或 `tempfile.TemporaryDirectory(prefix="od-...")`），不要把仓库目录名/真实 `~/OmniDesk/` 设为测试根。
9. **长测试日志整篇贴入上下文。** 跑 cargo/npm/门禁脚本先重定向到 `/tmp/...log`，再 `rg -n 'FAIL|FAILED|error(\[|:)|warning:|test result:|cases=|failures=|assert'` 过滤；只读命中与末尾摘要，不整篇回灌长日志。

## What to copy（黄金样例索引表）

| 用途 | 仓库中真实文件 |
| --- | --- |
| 门禁总表 | `docs/verification-core-gates.md` |
| 命令注册与导出 | `desktop/src-tauri/src/lib.rs`、`tests/verification/desktop/export_commands_2043.py` |
| 安全不变量 | `tests/verification/desktop/verify_hardening_2043.py` |
| IPC 前端封装 | `desktop/src/api/host.ts` |
| IPC/CSP 配置 | `desktop/src-tauri/tauri.conf.json` |
| Release 特性 | `desktop/src-tauri/Cargo.toml`、`.github/workflows/release.yml` |
| Python 临时目录样例 | `tests/verification/desktop/verify_reading_004_formats.py` |
| 禁入路径/临时根 | `desktop/src-tauri/src/task_shell.rs`、`desktop/src-tauri/src/knowledge_vault.rs` |
| 单独 Python 门禁 | `tests/verification/desktop/verify_reading_entity_2043.py` |
