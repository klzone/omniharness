# OmniDesk v0.2.77 全仓库技术审计与清理报告

- **审计基线**：`0.2.77`（基线提交 `e2cd20dbf4`，`main` 分支）
- **审计日期**：`2026-12-09`
- **资产台账**：[docs/PROJECT_ASSET_LEDGER.md](PROJECT_ASSET_LEDGER.md)（含模块、功能、接口、依赖、数据、遗留六张持续维护台账）
- **核心结论**：**审计与安全清理通过**。代码库核心架构与已验收能力（桌面端 Tauri/Rust 宿主、Python DSH 适配层、远程 Web Gateway/移动端、跨端会话桥接、双端同步能力）完整且全部回归全绿；本轮按 5 条安全规则分 4 个可独立回滚批次，清理了经调用链证伪的废弃脚本/预览/死组件，修复了 3 处个人路径泄漏、`ConsolidationRunner` 挂载范围缺陷与 `style_card_ipc_tests` 缺失 `#[cfg(test)]` 缺陷，并完成了全量单测、静态门禁与隔离实启 E2E 业务回归。

---

## 一、六大审计领域发现摘要

### 1. 项目架构（前后端、Engine、Agent、API、数据层）

- **四层职责清晰**：
  - 桌面前端（`desktop/src/`，~75.6k 行 TS/TSX）：纯 UI、状态与提示词组装，全部持久化与安全校验通过 `api.ts` 经 Tauri IPC 委托给宿主（`verify_security_phase4` 43/43 验证 `ui_ipc_only`）。
  - 桌面宿主（`desktop/src-tauri/src/`，~129.9k 行 Rust）：333 个 `#[tauri::command]` 与 `generate_handler![]` **100% 一一对应**（0 未注册、0 悬空调用）。
  - Python 引擎与远程 Gateway（`engine/omnidesk_engine/`，~17.5k 行）：`web_api_adapter.py`（主通道）+ `acp_adapter.py`（回退通道并向主通道提供公共工具函数，非废弃）+ `web_gateway.py`（43 条 HTTP/SSE 路由）+ 移动端 Web UI（`desktop/web/`，~4.2k 行）。
  - DSH 底座（`runtime/`）：严格锁定 `@deepseek-ai/dsh@0.2.2-rc.5`，无核心修改，经 `DSH_HOME`/`DSH_AGENTS_HOME` 完全隔离。
- **重点核查的重复实现与双写边界**：
  1. **Rust 宿主与 Python Gateway 共享文件双写**：`gateway_tasks.py`、`gateway_worklog.py`、`gateway_kb.py` 与桌面 Rust 侧（`task_store.rs`、`worklog_records.rs`、`knowledge_vault.rs`）共同读写同一套 Markdown + YAML frontmatter 文件；Python 侧使用 `gateway_fs.py` 的 SHA-256 乐观锁与原子替换保护并发，但原模块 docstring 仍误标「纯只读」（本轮已修正）。
  2. **红线闸门不对称（重要架构事实）**：桌面 Rust 写路径全量执行 `RulePolicy::gate_user_text`（红线词拒写 + 隐私掩码）；Python 引擎 AI 调用路径（`web_api_adapter.py`）全量执行 `DataMasker` + `StreamUnmasker`；但 **Web Gateway 远程直接写路径**（`/api/work-records-create`、`/api/task-items-create`、`/api/knowledge-create` 等）目前未接入 Rust 红线词库。因涉及产品边界，本轮未擅自变更行为，明确记入改进清单。
  3. **双套同步体系并存**：HTTP 增量同步（`gateway_sync.py` + `scripts/omnidesk_sync.py` + Win 计划任务，196 项 Gateway 测试覆盖）与 0.2.75 新增的 Syncthing 四目录方案（`scripts/syncthing_setup*.sh/ps1` + `inject_stignore.sh` + `sync_boundary.py`）同时存在；二者均予保留并记入台账。

### 2. 代码质量（重复、死代码、未使用模块、过时接口）

- **已证伪并清理的真死代码**：
  - `desktop/src/UsageLog.tsx`（260 行）：全仓 0 生产引用、0 测试引用、0 文档引用。
  - `scripts/convert-and-sync-regulations.py`（133 行）：0 引用，且含旧机个人路径。
  - `scripts/run-custom-prompt-task.py`（40 行）：0 引用，依赖已被 `.gitignore` 归档的 `evidence/od-arch-173/run_synthetic_tasks.py`（干净克隆下必报 `ModuleNotFoundError`）。
  - `.preview/od-kb-201.html`（419 行）：OD-KB-201 历史静态设计预览。
- **发现并修复的真实代码缺陷**：
  - **`ConsolidationRunner` 挂载范围缺陷（高）**：`ConsolidationRunner` 原本仅挂在 `ScenePage.tsx:576` 且排除 `writing`——而 `App.tsx` 仅在 `writing`/`project` 时渲染 `ScenePage`，导致每日习惯自动整理**只在用户停留在「项目跟踪」页时才运行**。本轮已提升至 `App.tsx`（`threadsReady` 后全场景常驻）。
  - **`style_card_ipc_tests` 缺失 `#[cfg(test)]`（中）**：`desktop/src-tauri/src/lib.rs:17222` 测试模块缺少 `#[cfg(test)]`，导致测试辅助代码被编入生产二进制并触发 6 条 `dead_code` 告警。本轮已补齐，二进制构建告警从 10 条降至 4 条（剩余 4 条为 `lib.rs` 2 处测试直调 helper 与 `platform.rs` 2 处跨平台/测试函数）。
- **大文件技术债（遵守规则 4 未一次大重构）**：`lib.rs`（17,569 行，305 命令待按 T14 分领域迁入 `commands/`）、`SettingsPanel.tsx`（5,995 行）、`HomeChat.tsx`（5,323 行）、`WritingDesk.tsx`（3,994 行）。

### 3. 历史遗留（证据驱动的留存与清理判定）

严格遵守「不允许凭文件名判断废弃」规则，逐项建立全仓引用图后处置：

| 候选对象 | 静态调用/引用证据 | 处置 | 理由 |
| --- | --- | --- | --- |
| `desktop/src/UsageLog.tsx` | 生产 0 / 测试 0 / 文档 0 | **删除（批次 2）** | 确认为早期离线试点死组件 |
| `scripts/convert-and-sync-regulations.py` | 生产 0 / 测试 0 / 文档 0 | **删除（批次 1）** | 一次性旧机迁移脚本且含个人路径 |
| `scripts/run-custom-prompt-task.py` | 生产 0 / 测试 0 / 文档 0 | **删除（批次 1）** | 依赖已归档 gitignored 文件，不可运行 |
| `.preview/od-kb-201.html` | 生产 0 / 测试 0 / 文档 1 | **删除并忽略 `.preview/`（批次 1）** | 历史 HTML 原型稿 |
| `desktop/src/shell/ProjectBoard.tsx` + `projectGantt.ts` | 生产 0 / 测试 8（`verify_project_602.py:211` **显式断言存在**） | **保留（记入遗留台账 L-01）** | 避免破坏既有回归门禁 |
| `desktop/src/shell/KnowledgeReviewCenter.tsx` | 生产 0 / 测试 4（`verify_knowledge_s5.py` 依赖） | **保留（记入遗留台账 L-02）** | KUI-07 声明保留至旧脚本退役 |
| `engine/omnidesk_engine/acp_adapter.py` | 被 `web_api_adapter.py` 导入 + `channel="acp"` 回退支持 | **保留** | 属活跃共用与回退通道 |
| `scripts/build-portable-package.sh` | 被 `verify_macos_bundle_136.py` 与 `verify_windows_installer_135.py` 引用 | **保留（记入遗留台账 L-09）** | 打包验收脚本仍引用 |
| 34 个未达 UI 的 `api.ts` 方法与 3 个未封装 Rust 命令 | 受 `verify_hardening_2043.py` 333 命令基线守卫 | **保留（记入遗留台账 L-07）** | 维持基线稳定，待大版本统一收口 |

### 4. 功能完整性核验（11 核心域 + 2 扩展域）

详表见 [PROJECT_ASSET_LEDGER.md §二](PROJECT_ASSET_LEDGER.md)。关键核验结论：

- **完整跑通并有自动化覆盖**：AI 对话与模型选择、Agent 通道与工具执行（含审批/提问/取消/恢复）、工作记录与周期复盘、AI 任务提取与四象限/项目甘特/项目复盘、本地四层知识库与两档检索/AI 整理暂存、沉浸式文案写作与四格式导出、9 项技能管理、用户配置/Profile/诊断环境、多终端远程 Gateway + 移动 Web UI、双模式同步、分区权限与安全防护、健脑室阅读/RSS、每日习惯整理。
- **明确区分「已实现但未接线 / 部分接线」项（防误判为完整）**：
  1. **`engine/omnidesk_engine/knowledge_watcher.py`（已实现未接线）**：263 行代码 + 7/7 pytest 通过，实现 SQLite 增量索引与 `.sync-conflict-*` 冲突检测，但**全仓 0 生产入口启动它**（`web_gateway.py`/`serve.py`/Rust 宿主均未拉起）。
  2. **智能排期与项目编辑部分 UI 缺口**：后端已实现 `schedule_adjust`/`schedule_lock`/`schedule_cancel`、`project_update`、`material_edit`，当前桌面前端未暴露对应交互按钮。
  3. **知识整合双命令未直连前端**：`knowledge_consolidate_prepare` / `knowledge_consolidate_apply` 已注册在宿主且经 `verify_consolidation_501` 124/124 验证，但未封装到 `api.ts`。
  4. **过时历史验证脚本**：`tests/verification/desktop/` 共 221 个脚本，核心 18 组全部通过；但少量 KUI-07 前脚本（如 `verify_knowledge_hub_ui_s3.py`）因引用已删的 `KnowledgeDashboard.tsx` 而失效，属历史脚本债（`STATUS.md` KUI-07 已有说明）。

### 5. 数据与配置（存储、迁移、路径、安全）

- **个人路径与隐私清理（本轮已修复）**：
  - `samples/profiles/professional.profile.patch.yml`（第 31、204 行，编译期 `include_str!` 进桌面二进制）：将硬编码 `/Users/yvan/OmniDesk/...` 改为通用 `~/OmniDesk/...`。
  - `scripts/gateway.sh`：将硬编码 `/Users/yvan/Code/MyWorkStation` 与 `/Users/yvan/OmniDesk/app/...` 改为动态解析脚本目录 + `${OMNIDESK_APP_ROOT:-$HOME/OmniDesk/app}`（保持本机默认路径完全兼容）。
  - `tests/verification/desktop/verify_project_102.py`：将硬编码 `/mnt/data/Code/MyWorkStation` 改为 `REPO`。
  - 修复后全仓代码/脚本/配置扫描 `/Users/yvan` 命中 **0**。
- **用户数据零触碰（规则 3）**：仓库外 `~/OmniDesk/`、`用户成果/`（44 KB）及本地工作区零修改、零删除。
- **本地 gitignored 磁盘冗余（仅提示，未删除）**：`.audit-repos/`（3.3 GB）、`dist-package/`（2.8 GB），合计约 6.1 GB，用户确认后可自行清理释放空间。
- **版本与文案对齐**：`README.md` 版本号从 `0.2.68` 更新至 `0.2.77`；`samples/profiles/professional.yml` 头部注释「纪检」对齐为「专业」。

### 6. 运行与性能回归

- **前端打包体积观察**：`vite build` 耗时 4.02s；`ReadingPage`（84.6 kB）与 `KnowledgeVaultPage`（201.8 kB）已懒加载，但主包 `index.js` 达 **1,344 kB**（gzip 369.7 kB，超出 Vite 500 kB 建议阈值），`index.css` 为 607 kB（gzip 164.5 kB）。后续可将 `WritingDesk` 与 `SettingsPanel` 纳入 `React.lazy` 拆分以降低首屏解析耗时。

---

## 二、分批清理变更与独立差异复核

全部改动按 4 个独立、可回滚提交落在本地 `main`（均**未推送**至远端，避免夜间意外触发 Release CI）：

| 批次 | 提交哈希 | 范围与内容 | 行数变更 | 独立复核 |
| --- | --- | --- | --- | --- |
| 批次 1 | `e1200bd7f9` | 删除 2 个废弃脚本 + `.preview/od-kb-201.html`；清理 `gateway.sh` / `professional.profile.patch.yml` / `verify_project_102.py` 硬编码个人路径；`.gitignore` 加入 `.preview/` | +11 / -600 | 无业务改动，个人路径扫描 0 残留 |
| 批次 2 | `224ebc7038` | 删除 0 引用 `desktop/src/UsageLog.tsx`；将 `ConsolidationRunner` 从 `ScenePage.tsx` 提升至 `App.tsx` 全场景常驻 | +4 / -262 | 修复真实后台整理漏跑缺陷，命令基线 333 不变 |
| 批次 3 | `9ab66c9b15` | `README.md` 版本对齐 0.2.77；修正 `gateway_{tasks,worklog,kb}.py` 过时「纯只读」docstring；对齐 `professional.yml` 注释 | +16 / -13 | 纯文档/注释，无行为改动 |
| 批次 4 | `2bd74de1ae` | `desktop/src-tauri/src/lib.rs` 为 `style_card_ipc_tests` 补齐 `#[cfg(test)]` | +1 / -0 | 消除生产二进制 6 条 dead_code 告警 |
| 批次 5 | 本提交 | 新增 `docs/PROJECT_ASSET_LEDGER.md`、`docs/AUDIT_REPORT_0.2.77.md`；更新 `STATUS.md`、`REVIEW.md` | 仅文档 | — |

- **`runtime/` 边界复核**：`git status --porcelain runtime/` 为空（零修改）。
- **敏感词复核**：对 `e2cd20dbf4..HEAD` 全部新增行扫描密钥/Token/个人路径，命中 0。

---

## 三、完整回归验证证据（实际执行命令与结果）

| 证据类别 | 实际执行命令 | 结果 |
| --- | --- | --- |
| Rust 宿主全量单测（script） | `cd desktop/src-tauri && cargo test --lib --offline -- --test-threads=1` | **1559 passed / 0 failed / 2 ignored**（57.49s） |
| Rust 二进制编译检查（script） | `cd desktop/src-tauri && cargo check --bins --offline` | **EXIT=0**（修复 `style_card_ipc_tests` 后仅余 4 条既有告警） |
| 桌面 TypeScript + 单测 + 生产构建（script） | `cd desktop && npx tsc --noEmit && npm run test && npm run build` | **tsc 0 错误；208 passed / 0 failed；vite build 4.02s 通过** |
| Python 引擎适配层全量单测（script） | `PYTHONPATH=engine python3 -m unittest discover -s tests/verification/engine-interface/adapter -p "test_*.py"` | **263 passed / 0 failed**（含 `process_owner` 18/18） |
| Python 引擎内部单测（script） | `PYTHONPATH=engine python3 -m unittest discover -s engine/omnidesk_engine -p "*test*.py"` | **35 passed / 0 failed** |
| Gateway + Knowledge Watcher 测试（script） | `PYTHONPATH=engine python3 -m pytest engine/omnidesk_engine/tests/test_knowledge_watcher.py tests/gateway -q` | **203 passed / 0 failed**（Watcher 7 + Gateway 196） |
| 18 组核心专项与安全门禁脚本（script） | `verify_hardening_2043` (77/77)、`verify_security_phase4` (43/43)、`verify_consolidation_501` (124/124)、`verify_writing_{094,ui_610,editor_611,review_612,store_601,archive_614}`、`verify_project_{601,602}`、`verify_reading_{004_formats,entity_2043}`、`verify_knowledge_staging_202`、`verify_tool_surface_154`、`verify_work_review_213`、`run_habit_regression` (20/20)、`knowledge-qa/validate_fixtures` (277/277) | **18/18 全部 PASS** |
| 真实服务启动 + 端到端业务流回归（script，隔离 `/tmp` 根） | 启动真实 `web_gateway` HTTP 服务，实测静态页加载、401 鉴权、登录+Cookie+CSRF、随记增查改软删、任务增查流转进展四象限、知识库增搜改+409 乐观锁冲突、素材上传/交付物下载、Sync Manifest、退出失效 | **27/27 全部 PASS** |
| 语法检查（static） | 全部 `scripts/*.sh` (`bash -n`)、`scripts/*.py` + `engine/**/*.py` (`py_compile`)、`desktop/web/app.js` (`node --check`) | **全部 PASS** |

### 如实声明的未验证项（unverified）

1. **真实 Tauri GUI 桌面窗口交互**：未启动图形窗口实机点测（重点含 `ConsolidationRunner` 在真实窗口切换页面时的定时触发）。
2. **真实外部大模型输出质量**：本轮回归未调用外部付费 LLM API（避免消耗额度与依赖外网），模型输出质量与真实 Token 上报标「未验证」。
3. **Windows 实机与 Cloudflare Tunnel 公网通道**：本机为 macOS，Windows NSIS 安装器/进程接管与公网 CF Access 端到端标「未验证」。
4. **`tests/verification/desktop/verify_plugin_scope_104.py`**：需读取 `~/OmniDesk/runtime/dsh-home/` 实机目录，遵循规则 3 未在无沙箱下触碰用户实机数据目录。

---

## 四、后续优先行动建议（供用户拍板）

1. **决定 `knowledge_watcher.py` 去留（高）**：当前代码与单测已就绪但未接入任何启动入口；若双端同步以 Syncthing 为主，建议明确将其接入 `web_gateway.py` 后台线程或独立 CLI，并厘清其 SQLite 索引与 Rust `vault_index.rs` 的分工。
2. **评估 Web Gateway 写路径红线闸门（高）**：为 `gateway_worklog.py` / `gateway_tasks.py` / `gateway_kb.py` 写入路径补齐与桌面宿主一致的红线词检查（复用 `engine/omnidesk_engine/security/masker.py` 的阻断词加载器），消除桌面与移动端安全策略不对称。
3. **收敛双同步方案与旧前端包体（中）**：明确 Syncthing 与 HTTP `/api/sync/*` 的主备定位；将 `WritingDesk` 与 `SettingsPanel` 改为 `React.lazy` 懒加载以把主 JS 包从 1.34 MB 压低。
4. **渐进推进 `lib.rs` 拆分（T14）与旧组件退役（低）**：按领域将 `lib.rs` 剩余 305 个命令迁入 `commands/`；在归档旧静态验收脚本后统一退役 `ProjectBoard.tsx` 与 `KnowledgeReviewCenter.tsx`。
5. **可选释放本机 6.1 GB 空间**：确认后手动清理 gitignored 的 `.audit-repos/`（3.3 GB）与 `dist-package/`（2.8 GB）。
