# 信任边界（OmniDesk / MyWorkStation）

> 适用当前 `VERSION` = 0.2.103 的源码基线；事实来源：`docs/verification-core-gates.md`、`docs/CURRENT.md` 与仓内配置。

## 我们保证什么

- 命令注册对齐：当前源码中 `#[tauri::command]` 与 `desktop/src-tauri/src/lib.rs` 的 `generate_handler!` 为 277 个命令 / 277 个注册；`tests/verification/desktop/export_commands_2043.py` 可重新导出核对，新增命令必须同步注册并刷新本地基线。
- 硬化不变量：`tests/verification/desktop/verify_hardening_2043.py` 当前基线 135/135，静态核对发布门禁、外联/CSP、宿主授权、统一红线/隐私闸门、AI 无定稿/归档/导出/审核写通道、未确认素材拦截、导出无网络与本地回执、归档仅 Markdown、命令一致性。
- 前后端单测基线：CI `test` job 运行 Rust `cargo test --lib -- --test-threads=1`、前端 `npm run build` 与 `npm run test`，以及桌面 Python 门禁（`verify_reading_004_formats.py`、`verify_reading_entity_2043.py`、`verify_hardening_2043.py`）；合入前以 `docs/verification-core-gates.md` 列出的全部门禁通过为准。
- 本地启动器约定：release 必须带 `custom-protocol`（`desktop/src-tauri/Cargo.toml`）；UI 只通过 Tauri IPC 访问宿主。
- 数据边界：真实业务材料保存在仓外 `~/OmniDesk/` 的约定目录；仓库只放代码、模板、合成样例与规则文档，凭证严禁入仓。

## 我们信任什么底座

- `runtime/deepseek-harness`：只读 Git 子模块（`.gitmodules` 指向 deepseek-harness），其存在、版本与内部行为由该子模块约束；本仓不改写。
- 外部模型 API：可用性、配额、限流、延迟与返回内容由外部服务决定；本仓不保证模型输出正确。
- 本机文件系统与工具链：`/opt/homebrew/bin/python3.13`、Rust/Cargo、Node/npm、macOS 文件权限与可用磁盘空间；真实业务数据与凭证位于仓外并由用户/宿主权限管理。
- GitHub Releases 打包环境与下游操作系统：跨平台构建与安装行为依赖 CI 和 OS，本仓只约束源码与门禁。

## 我们不保证什么与数据同步边界

- 不保证所有真实窗口/双端同步场景已实机复测：未验证项以 `docs/CURRENT.md` 为准，单测/静态检查通过不等于真实 UI、macOS/Windows 系统集成或双端同步端到端可用。
- 不保证外部模型、上游 DSH 子模块或 GitHub/网络服务不发生变化；上游破坏性变更需要升级适配。
- 不保证跨设备/云端自动搬运真实业务材料，也不保证同步后的业务数据语义完整性；真实材料只在仓外 `~/OmniDesk/` 内管理，合成测试只写 `/tmp/...`，禁止复制进测试夹具、日志、Git 或未经许可的外部模型调用。
- 不保证未纳入当前门禁的未来功能或第三方插件安全；任何新类型业务材料进入知识库/导出链路前须另做边界评审。
