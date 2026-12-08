# OmniDesk 项目资产台账（Project Asset Ledger）

- **基线版本**：`0.2.77`（审计与清理日期：`2026-12-09`）
- **维护约定**：后续每次 OmniDesk 发版（变更 `VERSION` / 新增模块、接口、依赖、数据目录或下线旧组件）时，同步更新本台账对应分区，避免代码与文档再次漂移。
- **统计口径**：全部来自源码静态核查与实跑脚本，不含估算或未实现规划项。

---

## 一、模块台账（Module Ledger）

| 模块 / 层 | 位置 | 代码规模 | 核心职责 | 入口 | 主要依赖 |
| --- | --- | --- | --- | --- | --- |
| 桌面前端外壳 | `desktop/src/` | ~125 文件 / ~75.6k 行 TS/TSX | 窗口外壳、首页对话、工作记录/复盘、任务四象限与甘特、沉浸式写作工作台、知识库四视图、健脑室、习惯管理、设置中心 | `desktop/src/main.tsx` → `App.tsx` | React 19、Vite 8、Tailwind CSS 4、`@tauri-apps/api`、`react-markdown` |
| 桌面宿主（Tauri / Rust） | `desktop/src-tauri/src/` | 108 文件 / ~129.9k 行 Rust | 333 个 IPC 命令、权限与红线闸门、路径边界、本地文件/Markdown 存储、写作与导出引擎、知识索引/检索、进程与引擎生命周期管理 | `desktop/src-tauri/src/main.rs` → `lib.rs` | Tauri 2.12、`serde`/`serde_yaml`、`reqwest`、`encoding_rs`、`tauri-plugin-dialog`/`single-instance` |
| 宿主命令子模块 | `desktop/src-tauri/src/commands/` | 4 文件（28 命令） | 从 `lib.rs` 抽离的领域命令封装（`reading.rs` 11、`habits.rs` 11、`consolidation.rs` 6） | `desktop/src-tauri/src/commands/mod.rs` | `lib.rs` `SharedHost` 与对应 store |
| Python 引擎适配层 | `engine/omnidesk_engine/` | 35 文件 / ~17.5k 行 Python | DSH 进程管理与双通道适配（`web_api_adapter` / `acp_adapter`）、JSON-RPC/事件归一化、数据脱敏与流式还原、提示词组装器 | `engine/omnidesk_engine/__main__.py` → `serve.py` | 仅 Python 标准库（运行 DSH 子进程依赖 Node 24.9+） |
| 远程 Web Gateway | `engine/omnidesk_engine/web_gateway.py` + `gateway_*.py` | 10 文件 / ~5.6k 行 Python | 远程 HTTP/SSE 网关、Cloudflare Access JWT/Service Token 与本地 Token/Cookie/CSRF 认证、多端文件同步、会话持久化与桌面线程镜像、工作记录/任务/知识库远程 CRUD | `python3 -m omnidesk_engine.web_gateway --config ...`（`scripts/gateway.sh`） | Python 标准库、`web_api_adapter`、`serve.py` |
| 移动/平板 Web 前端 | `desktop/web/` | 3 文件 / ~4.2k 行 HTML/CSS/JS | 移动端/平板端自适应工作台（对话、任务、知识库、随记、交付物/写作导出下载、模型与工作区切换） | `desktop/web/index.html` + `app.js` | 原生 ES/DOM（无打包器），调用 Web Gateway `/api/*` |
| 安全脱敏子包 | `engine/omnidesk_engine/security/` | 4 文件 / ~1.4k 行 Python | 词典与规则脱敏（`DataMasker`）、跨会话实体别名表（`AliasStore`）、流式还原（`StreamUnmasker`） | `engine/omnidesk_engine/security/__init__.py` | Python 标准库 |
| 知识库文件监听器 | `engine/omnidesk_engine/knowledge_watcher.py` | 1 文件 / 263 行 Python | Syncthing 同步目录下的 `.md` 增量轮询索引（SQLite）与 `.sync-conflict-*` 冲突登记 | `KnowledgeWatcher.run_forever()`（**当前未接入生产启动入口**） | Python 标准库（`sqlite3`） |
| DSH 运行底座（只读边界） | `runtime/` | 锁定清单 + submodule + Linux 打包补丁 | 锁定 `@deepseek-ai/dsh@0.2.2-rc.5`，不修改其核心源码 | `runtime/RUNTIME.lock`、`scripts/bootstrap-runtime.sh` | Node.js `>=24.9.0`、pnpm `11.28.11` |
| 专业技能库 | `skills/` | 9 个 Skill 目录 | 联网检索、公文审校、知识整理/检索、材料写作、随手记、周报、周期复盘、项目跟踪 | `skills/*/SKILL.md` | 由 `scripts/sync-skills.sh` 同步至隔离根 |
| Profile 与工作流样例 | `samples/`、`profiles/`、`templates/`、`config/` | 31 文件 | 3 套 Profile 声明与锁文件（`omnidesk-base`、`professional`、`web`）、脱敏样例词典、写作导出样式、Syncthing `.stignore` 模板 | `samples/profiles/*.json` / `*.yml` | 编译期 `include_str!` 嵌入 Rust 宿主 |
| 运维与构建脚本 | `scripts/` | 29 个活跃脚本（清理 2 个废弃脚本后） | 环境引导、运行时裁剪、本地开发/隔离检查、Gateway 启停、多端同步客户端、Syncthing 初始化、文档解析与诊断 | `scripts/setup.sh`、`omnidesk-dev.sh`、`gateway.sh`、`omnidesk_sync.py` | Bash / Python 3 / PowerShell / Node |
| 测试与验收体系 | `tests/` | 314+ 文件（Gateway 196、Adapter 263、Desktop 验证脚本 221、QA 评测、Golden Tasks） | 单元/契约/安全/静态与回归验证 | `tests/gateway/`、`tests/verification/`、`tests/evaluation/` | `pytest`、`unittest`、Node `--test`、`cargo test` |

---

## 二、功能台账（Feature Ledger）

状态定义：`已实现并验证`（代码完整且有自动化测试通过） / `已实现（部分接线或待实机）` / `已实现未接入` / `未实现（仅规划或设计）`。

| 功能域 | 子功能 | 状态 | 主要实现位置 | 测试 / 验证状态 | 备注与已知缺口 |
| --- | --- | --- | --- | --- | --- |
| 1. AI 对话与模型选择 | 首页多轮对话、分类、分支、历史会话、思考档位与四作用域模型选择 | 已实现并验证 | `HomeChat.tsx`、`SessionHistoryPage.tsx`、`ModelPicker.tsx`、`model_settings.rs`、`model_routes.rs`、`web_api_adapter.py` | Rust 1559 + TS 208 + Adapter 263 全通过 | 真实模型质量与 Token 统计（依赖引擎上报）属未验证项 |
| 1. AI 对话与模型选择 | Web/移动端对话、会话持久化、分类分组、桌面线程镜像、模型/推理强度选择 | 已实现并验证 | `web_gateway.py`、`gateway_sessions.py`、`gateway_threads.py`、`desktop/web/app.js` | `tests/gateway` 196/196 全通过 | 真实公网 Cloudflare Tunnel 需线上实测 |
| 2. Agent 调用与工具执行 | DSH Web-API 主通道 + ACP 回退通道、审批响应、反问卡片、流式取消与恢复 | 已实现并验证 | `web_api_adapter.py`、`acp_adapter.py`、`serve.py`、`engine_ipc.rs`、`QuestionCard.tsx` | Adapter 263 + Rust 宿主包装测试通过 | 子代理/Dsh-office 已按 0.2.47 策略 B 裁剪 |
| 3. 工作记录与复盘 | 随手记、草稿单槽覆盖、工作记录库 CRUD、周视图、周/月/季/年周期复盘与归档 | 已实现并验证 | `WorkRecordPage.tsx`、`WorkRecordLibrary.tsx`、`WeeklyTimeline.tsx`、`ReviewArchive.tsx`、`worklog_records.rs`、`review_store.rs` | Rust + TS 单测通过 | 兼容旧周文件 `worklog_migrate.rs`（保留迁移入口） |
| 3. 工作记录与复盘 | 移动端随记 CRUD + AI 自动分类与 ≤28 字标题摘要 | 已实现并验证 | `gateway_worklog.py`、`web_gateway.py`、`desktop/web/app.js` | `test_worklog*.py` 全通过 | 远程写路径未走 Rust `RulePolicy` 红线拦截（见审计报告） |
| 4. AI 任务提取与任务管理 | 工作记录显式触发任务提取、候选审定、四象限、横向滚动项目甘特、项目维护与 AI 项目复盘 | 已实现并验证 | `TaskManager.tsx`、`TaskReviewPanel.tsx`、`ProjectMaintenance.tsx`、`ProjectReviewCard.tsx`、`task_extract.rs`、`task_store.rs`、`project_store.rs` | Rust + `verify_project_601`/`602` 通过 | 后端 `project_update` / `schedule_lock` / `schedule_adjust` / `schedule_cancel` 有 IPC 但桌面 UI 未暴露完整交互 |
| 4. AI 任务提取与任务管理 | 智能排期引擎（容量与可用时间） | 已实现（部分接线） | `scheduling.rs`、`schedule_store.rs`、`availability.rs`、`TaskManager.tsx` | Rust 单测通过 | UI 已接 `scheduleList`/`scheduleConfirm`/`scheduleGenerate`，调整/锁定/取消命令暂未挂 UI |
| 5. 本地 AI 知识库及检索 | Raw/Wiki/Governance/Index 四层库、全景/探索/AI 研究/治理四视图、双链图谱、两档检索、AI 整理导入与暂存审核 | 已实现并验证 | `KnowledgeVaultPage.tsx`、`KnowledgeOverview/Explorer/Research/Governance.tsx`、`knowledge_*.rs`、`vault_*.rs`、`wiki_*.rs` | Rust + TS 208 + QA Eval 277/277 + `verify_consolidation_501` 124/124 | `knowledge_consolidate_prepare/apply` 已注册但未直接从前端调用 |
| 5. 本地 AI 知识库及检索 | 知识库文件监听器（SQLite 增量索引 + Syncthing 冲突检测） | **已实现未接入** | `engine/omnidesk_engine/knowledge_watcher.py` | 7/7 pytest 单测通过 | **无任何生产入口调用**，未挂载到 `web_gateway.py` 或宿主 |
| 6. 文案写作 | 三栏沉浸式画布、草稿自动保存与冲突保护、AI 助手侧栏、选中工具条、专题研究、三层风格卡、十维审校、MD/DOCX/PDF/HTML 导出与定稿回流 | 已实现并验证 | `WritingDesk.tsx`、`WritingCanvas.tsx`、`WritingAssistantRail.tsx`、`WritingReviewWorkspace.tsx`、`writing_*.rs`、`style_card.rs`、`export_engine.rs` | Rust + `verify_writing_*`（7 组全过） | 助手流式输出为轮询+取消降级；真实窗口体验与 PDF `soffice` 依环境而定 |
| 7. 技能管理 | 9 个内置 Skill 同步、设置页能力/插件/Skill 范围查看与启停 | 已实现并验证 | `capabilities.rs`、`profile_assets.rs`、`SettingsPanel.tsx`、`skills/*/SKILL.md`、`scripts/sync-skills.sh` | Rust 单测通过 | 已安装隔离根的旧 Skill 漂移需手动执行同步 |
| 8. 用户配置与运行环境 | 模型端点 v2、Profile 生命周期/导入导出、环境体检、配置解释诊断页、单实例与数据根接管 | 已实现并验证 | `SettingsPanel.tsx`、`EnvironmentCheck.tsx`、`settings.rs`、`profile_*.rs`、`diagnostics.rs`、`process_owner.rs/py` | Rust + `process_owner` 18/18 通过 | Windows 实机安装与接管需目标平台验收 |
| 9. 多终端远程访问 | 本地/公网双通道 Gateway、Cloudflare Access JWT、SSE 事件流、交付物与附件下载/上传、跨端会话同步 | 已实现并验证 | `web_gateway.py`、`gateway_cf_access.py`、`desktop/web/*`、`scripts/gateway.sh` | `tests/gateway` 196/196 + 本轮实启回归通过 | 写作与阅读管理暂未在 Web 端提供编辑（只读下载交付物） |
| 10. 中央数据存储与同步 | 方案 A：HTTP 增量同步（`/api/sync/*` + `omnidesk_sync.py` + Win 计划任务） | 已实现并验证 | `gateway_sync.py`、`scripts/omnidesk_sync.py`、`scripts/install-win-sync-task.ps1` | `test_sync_api` + `test_sync_client` 通过 | 与方案 B 并存，详见架构说明 |
| 10. 中央数据存储与同步 | 方案 B：Syncthing 四目录矩阵初始化与 `.stignore` 边界校验 | 已实现（脚本级） | `scripts/syncthing_setup.sh`、`syncthing_setup_win.ps1`、`inject_stignore.sh`、`sync_boundary.py`、`templates/syncthing/.stignore.template` | 语法检查通过；`knowledge_watcher` 未接入 | 依赖用户本机安装 Syncthing |
| 11. 用户权限与安全机制 | 分区模型权限、宿主路径授权注册表、SSRF 防护（`net_guard`）、红线/脱敏闸门（Rust + Python `DataMasker`）、凭证黑名单、CSP 与速率限制 | 已实现并验证 | `admission.rs`、`action_gate.rs`、`host_access.rs`、`net_guard.rs`、`sensitive_dict.rs`、`engine/security/*`、`gateway_path_policy.py` | Rust + `verify_hardening_2043` 77/77 + `verify_security_phase4` 43/43 + Gateway 安全测试 | 远端 Gateway CRUD 写路径未接入 Rust 红线词库（已登记为已知差距） |
| 扩展 A. 健脑室（阅读/RSS） | 本地书籍导入（MD/TXT/PDF/DOCX/EPUB/MOBI）、划线批注、AI 整理与引文核验、RSS 订阅与防 SSRF 抓取 | 已实现并验证 | `ReadingPage.tsx`、`ReadingDashboard.tsx`、`reading_store.rs`、`rss_store.rs`、`scripts/reading_attachment_extract.py` | Rust + `verify_reading_004`/`entity_2043` 通过 | 跨段划线未实现；DRM/HUFF MOBI 明确拒绝 |
| 扩展 B. 每日习惯整理 | 无人值守整理运行器、候选提取与 20+ 组红线/信号校验、未决问题跟踪、生效卡注入与复核指标 | 已实现并验证（本轮修复挂载点） | `ConsolidationRunner.tsx`、`HabitCardsPage.tsx`、`HabitDigestPanel.tsx`、`habit_*.rs`、`consolidation.rs`、`engine/habit_extract.py` | Rust + TS + `run_habit_regression` 20/20 | 本轮已将 `ConsolidationRunner` 从 `ScenePage` 提升至 `App.tsx` 全局挂载 |

---

## 三、接口台账（API Ledger）

### 3.1 Tauri 桌面 IPC 命令（共 333 个，100% 定义与注册一致）

| 领域前缀 | 数量 | 定义位置 | 前端调用入口 | 使用状态 |
| --- | --- | --- | --- | --- |
| `task_*` | 51 | `desktop/src-tauri/src/lib.rs` | `desktop/src/api.ts` (`shell.*`) | 活跃（含早期离线分析/usage 遗留命令，见第 6 节） |
| `writing_*` | 47 | `lib.rs` | `api.ts` (`shell.writing*`) | 活跃（`writing_export` / `writing_model_preference_get` / `writing_plan` 暂无活跃 UI 调用） |
| `knowledge_*` | 36 | `lib.rs` | `api.ts` (`shell.knowledge*`) | 活跃（`knowledge_consolidate_prepare/apply` 未在 `api.ts` 封装） |
| `profile_*` | 30 | `lib.rs` | `api.ts` (`shell.profile*`) | 活跃 |
| `worklog_*` | 21 | `lib.rs` | `api.ts` (`shell.worklog*`) | 活跃（`worklog_redate` 暂无 UI 调用） |
| `engine_*` | 18 | `lib.rs` | `api.ts` (`host.*`) | 活跃（`engine_list_sessions` / `engine_recover_session` / `engine_task_records` 由 Gateway/诊断侧覆盖） |
| `reading_*` | 18 | `commands/reading.rs`（7）+ `lib.rs`（11） | `api.ts` (`shell.reading*`) | 活跃 |
| `habit_*` | 11 | `commands/habits.rs` | `api.ts` (`habits.*`) | 活跃 |
| `rss_*` | 11 | `commands/reading.rs`（4）+ `lib.rs`（7） | `api.ts` (`shell.rss*`) | 活跃 |
| `project_*` | 9 | `lib.rs` | `api.ts` (`shell.project*`) | 活跃（`project_items_*` 已从前端解绑保留后端数据；`project_update` 未挂 UI） |
| `work_*` | 9 | `lib.rs` | `api.ts` (`shell.work*`) | 活跃 |
| `material_*` | 8 | `lib.rs` | `api.ts` (`shell.material*`) | 活跃（`material_edit`/`extract_from_record`/`query` 未挂 UI） |
| `consolidation_*` | 6 | `commands/consolidation.rs` | `api.ts` (`consolidation.*`) | 活跃 |
| `schedule_*` / `scheduler_*` | 12 | `lib.rs` | `api.ts` (`shell.schedule*`/`scheduler*`) | 部分活跃（`schedule_adjust`/`cancel`/`lock`、`heartbeat_scan`/`mark_reviewed` 暂未挂 UI） |
| 其他域（`category`/`model`/`style`/`pending`/`wiki`/`capability`/`thread`/`archive`/`availability`/`host`/`sensitive`/`app`/`desktop`/`diagnostics`/`environment`/`event`/`offline`/`open`/`scene`/`workflow`） | 46 | `lib.rs` | `api.ts` | 活跃（`app_paths_info` 仅后端注册未挂前端；`archive_*_to_vault`、`workflow_samples` 为兼容保留） |

### 3.2 Web Gateway HTTP/SSE 接口（共 43 条路由，`engine/omnidesk_engine/web_gateway.py`）

| 路由分组 | 方法与路径 | 调用方 | 认证与保护 | 使用状态 |
| --- | --- | --- | --- | --- |
| 静态资源 | `GET /`, `/index.html`, `/app.js`, `/style.css` | 浏览器 | Host 检查 + 安全头 + 公网自动签发 CF Cookie | 活跃 |
| 认证与会话 | `POST /api/auth/login`, `GET /api/auth/csrf`, `POST /api/auth/logout` | `desktop/web/app.js` | 本地 Token 限流 5/min 或 CF Access JWT + HttpOnly Cookie + CSRF | 活跃 |
| 引擎与环境 | `GET /api/bootstrap`, `POST /api/init`, `GET /api/models`, `GET /api/profiles`, `POST /api/profiles/select`, `GET /api/categories` | `desktop/web/app.js` | Session + CSRF（写） | 活跃 |
| 对话任务与事件 | `POST /api/tasks`, `GET /api/tasks/{id}/{status,result,result-text}`, `POST /api/tasks/{id}/{cancel,recover}`, `POST /api/approvals`, `POST /api/questions`, `GET /api/events`, `GET /api/task-records` | `desktop/web/app.js` | Session + CSRF（写）+ SSE 流 | 活跃 |
| 会话持久化与镜像 | `GET /api/sessions`, `POST /api/sessions/{id}/{recover,fork,category}`, `GET /api/sessions/{id}/tasks`, `GET/POST /api/sessions/{id}/turns` | `desktop/web/app.js` | Session + CSRF（写）+ 桌面线程双向桥接 | 活跃 |
| 随记（工作记录） | `GET /api/work-records`, `GET /api/work-records/{id}`, `POST /api/work-records-create`, `POST /api/work-records/{id}/{update,delete}` | `desktop/web/app.js` | Session + CSRF + 乐观锁 SHA-256 + 软删 | 活跃 |
| 任务项 | `GET /api/task-items`, `GET /api/task-items/{id}`, `POST /api/task-items-create`, `POST /api/task-items/{id}/{update,transition,progress,delete}` | `desktop/web/app.js` | Session + CSRF + 乐观锁 SHA-256 + 软删 | 活跃 |
| 知识库 | `GET /api/knowledge`, `GET /api/knowledge/{path...}`, `POST /api/knowledge-{create,save,delete}` | `desktop/web/app.js` | Session + CSRF + 路径沙箱 + 乐观锁 | 活跃 |
| 文件与交付物 | `GET /api/files/list`, `POST /api/files/upload`, `GET /api/files/download` | `desktop/web/app.js` | Session + CSRF + 扩展名黑/白名单 + 大小上限 | 活跃 |
| 多端文件同步 | `GET /api/sync/manifest`, `GET/POST /api/sync/file`, `POST /api/sync/delete` | `scripts/omnidesk_sync.py`、`desktop/web/app.js`（只读 manifest） | CF Service Token / Bearer Token / Session + 5 域白名单 | 活跃 |

### 3.3 桌面宿主 ↔ Python 引擎 JSON-RPC 协议（stdio）

- 协议位置：`desktop/src-tauri/src/engine_ipc.rs` ↔ `engine/omnidesk_engine/serve.py`
- 传输层：子进程 stdin/stdout 逐行 JSON-RPC，启动时由 `process_owner` 写入 `owner.json` 单实例锁。
- 通道支持：`web-api`（默认，连接 DSH `dsh web` 本地回环服务）与 `acp`（回退通道）。

---

## 四、依赖台账（Dependency Ledger）

### 4.1 Node / 前端依赖（`desktop/package.json` + `desktop/package-lock.json`）

| 类别 | 包名 | 声明版本 | 用途 |
| --- | --- | --- | --- |
| UI 框架 | `react` / `react-dom` | `19.3.1` | 桌面壳 React 界面 |
| Tauri 桥接 | `@tauri-apps/api` / `@tauri-apps/plugin-dialog` | `2.12.4` / `^2.8.3` | IPC 调用与系统对话框桥接 |
| Markdown | `react-markdown` / `remark-gfm` / `remark-breaks` | `^10.1.0` / `^4.0.1` / `^4.0.0` | 对话、知识库与写作 Markdown 渲染 |
| 自托管字体 | `@fontsource-variable/{inter,noto-sans-sc,noto-serif-sc}`、`@fontsource/ibm-plex-mono`、`lxgw-wenkai-webfont` | 锁定于 lockfile | 离线排版字体（无外网字体依赖） |
| 构建与开发 | `vite` (`8.3.4`)、`typescript` (`7.0.2`)、`tailwindcss` (`^4.3.3`)、`@tailwindcss/vite`、`@vitejs/plugin-react`、`@tauri-apps/cli` (`2.12.3`) | 锁定于 lockfile | 构建、类型检查与 Tauri 打包 |

### 4.2 Rust / 宿主依赖（`desktop/src-tauri/Cargo.toml` + `Cargo.lock`）

| Crate | 版本 | 特性 / 约束 | 用途 |
| --- | --- | --- | --- |
| `tauri` / `tauri-build` | `2.12.4` / `2.7.3` | `custom-protocol`（release 必带） | 桌面窗口与 IPC 宿主 |
| `tauri-plugin-single-instance` | `2.5.4` | — | 单实例聚焦保护 |
| `tauri-plugin-dialog` | `2` | Rust `DialogExt`（前端已移除 `dialog:allow-open`） | 宿主授权文件/目录选择器 |
| `serde` / `serde_json` / `serde_yaml` | `1` / `1` / `0.9` | `derive` | 配置、frontmatter 与 IPC 序列化 |
| `reqwest` | `0.13.5` | `blocking`, `native-tls`, `system-proxy`（关闭默认特性） | RSS 抓取与网页直连回退（经 `net_guard` 校验） |
| `encoding_rs` | `0.8` | — | GBK/多编码网页正文解码 |
| `libc`（Unix-only） | `0.2` | `cfg(unix)` | 进程组 `killpg` 与句柄控制 |

> 工具链提示：`Cargo.toml` 声明 `rust-version = "1.77"`，但 CI（`.github/workflows/release.yml`）实际锁定 `toolchain: 1.99.1`（因依赖树使用 Cargo resolver 3，已在 OD-HARDEN-2043R 记录）。

### 4.3 Python 依赖（`scripts/python-requirements.txt` + `scripts/python-requirements.lock`）

| 包名 | 版本范围 | 用途 | 适用范围 |
| --- | --- | --- | --- |
| Python 核心引擎与 Gateway | 仅标准库 | `omnidesk_engine/*`（含 `web_gateway`、`masker`、`knowledge_watcher`） | 零第三方强依赖 |
| `requests` / `certifi` | `>=2.31,<3` / `>=2024.2.2` | AnySearch 联网检索 CLI 与 HTTPS 证书链 | 随包内置 `runtime/python-vendor/` |
| `python-docx` / `lxml` | `>=1.1,<2` / `>=5,<7` | DOCX 读取/导出与沙箱文档处理 | 随包内置 |
| `pypdf` | `>=4,<7` | PDF 文本抽取（阅读/附件导入） | 随包内置 |
| `setproctitle` | `>=1.3` | macOS 进程标题（`omnidesk-engine`），缺失时静默降级 | 随包内置 |

### 4.4 DSH 运行时依赖（`runtime/RUNTIME.lock` + `runtime/dsh-runtime.package-lock.json`）

| 组件 | 锁定版本 | 安装位置（gitignored） | 说明 |
| --- | --- | --- | --- |
| `@deepseek-ai/dsh` | `0.2.2-rc.5`（Node `>=24.9.0`） | `runtime/dsh-runtime/` | 通过 `scripts/bootstrap-runtime.sh` 安装，`runtime-prune-packages.sh` 裁剪 |
| `pnpm` | `11.28.11` | `runtime/pnpm/` | 随包插件通道（由 `prepare-runtime-assets.sh` 安装） |
| Profile 插件依赖 | 见 `samples/profiles/*.profile-lock.json` | `runtime/dsh-home-seed/` | `professional` 锁定 `dsh-cost-meter` 等依赖 |

---

## 五、数据台账（Data Ledger）

> **安全边界**：全部用户数据、知识库、配置与运行态保存在仓库外目录（默认 `~/OmniDesk/`），绝不提交到 Git。

| 数据类别 | 默认路径（可用环境变量覆盖） | 存储类型与主要 Schema（共 66 个生产 Schema） | 读写主体 | 迁移与保护机制 |
| --- | --- | --- | --- | --- |
| 应用数据根 | `~/OmniDesk/app/`（`OMNIDESK_APP_DATA_ROOT`） | `config/`、`ui-state/`、`logs/`、`engine-state/`、`threads/`、`habits/`、`exports/` | 桌面 Rust 宿主独占（`threads/` 由 Gateway 镜像只增不覆） | `app_paths::assert_isolated()` 拒绝仓库及 `~/.dsh`/`~/.agents`/`~/.codex`；权限 0700/0600 |
| 模型与权限配置 | `~/OmniDesk/app/config/` | `omnidesk.settings.v1`、`omnidesk.model-settings.v2`、`omnidesk-model.yml`、`omnidesk.consolidation.v1`、`omnidesk.sensitive-dict.v2` | 桌面宿主 | `model-settings` v1→v2 自动升级并保留 `.bak-*`；密钥不落此目录，仅存隔离 DSH `.credentials.yaml`（0600） |
| 会话线程 | `~/OmniDesk/app/threads/<project>/<id>.json` + Gateway `<config>.web-sessions.json` | JSON 线程档案（桌面）+ Web 轮次/分类 JSON | 桌面宿主 + `gateway_threads.py`（`web-*` 前缀隔离） | 前端 localStorage 仅存元数据（`MIGRATED_KEY` 迁移清理正文）；桌面已有同 `engineSessionId` 不被 Web 覆盖 |
| 工作区业务数据 | `~/OmniDesk/work/`（可配置） | Markdown + YAML Frontmatter + JSONL 台账：`工作记录/` (`omnidesk.worklog-record.v1`)、`任务/` (`omnidesk.task.v1`)、`项目/` (`omnidesk.project.v1`)、`素材篮/` (`omnidesk.material.v1`)、`写作/` (`omnidesk.writing.v1`/`draft.v1`)、`复盘/` (`period-review.v1`/`project-review.v1`)、`风格卡/` (`style-card.v1`) | 桌面宿主 + **Web Gateway**（`工作记录`/`任务` 双向原子写） | 原子写（同目录 tmp + fsync + replace）；软删入 `.trash/`；Gateway 写路径带 SHA-256 乐观锁；`worklog_migrate.rs` 支持旧周文件迁移 |
| 知识库（Vault） | 用户配置路径（如 `~/OmniDesk/库/知识库/`） | Raw / Wiki (`omnidesk.wiki.v1`) / Governance / Index / `.history` / `.candidates` | 桌面宿主 + Web Gateway（CRUD）+ `knowledge_watcher.py`（未接线） | 原始 Raw 不可由 AI 改写；定稿/整理走暂存审核；同步冲突保留 `.sync-conflict-*` |
| 业务成果目录 | `~/OmniDesk/workspace/artifacts/`（`OMNIDESK_LOCAL_DATA_ROOT`） | Obsidian 兼容 Markdown（含 5 字段 frontmatter） | 桌面宿主（Web Gateway 只读下载） | `write_new_file_durable` 拒绝覆盖同名；失败清理半成品 |
| 健脑室（阅读/RSS） | `~/OmniDesk/reading/`（`OMNIDESK_READING_ROOT`） | `books/`、`meta/`、`progress/`、`notes/`、`exports/`（`omnidesk.reading.v1`、`omnidesk.rss.v1`） | 桌面宿主独占 | 滚动进度与正文分文件；重复导入按 SHA-256 去重；RSS 抓取经 `net_guard` 防 SSRF |
| 每日习惯与未决问题 | `~/OmniDesk/app/habits/` | `candidates/`、`active/`、`archive/`、`open-questions/`、`state/`、`pending-review/`（`habit-card.v1`、`open-question.v1`） | 桌面宿主独占 | 7 天未处理候选自动归档；只归档不删除；红线命中入待审定队列 |
| DSH 隔离运行根 | `~/OmniDesk/runtime/{dsh-home,agents-home}/`（`OMNIDESK_DSH_HOME`） | DSH 会话/Profile/Skills/`.credentials.yaml` | DSH 引擎子进程 | 首启从 `runtime/dsh-home-seed` 补缺不覆盖；不进同步白名单 |

---

## 六、遗留台账（Legacy & Technical Debt Ledger）

| 编号 | 对象 | 类型 | 依赖与验证证据 | 当前处置 | 建议后续动作 |
| --- | --- | --- | --- | --- | --- |
| L-01 | `desktop/src/shell/ProjectBoard.tsx`（1468 行）+ `desktop/src/projectGantt.ts`（279 行） | 已退役组件 | `main.tsx` 不可达；但 `verify_project_602.py:211` 显式断言该文件存在且未挂载 | **保留（未删除）** | 若用户确认不再维护旧验收脚本，可同步更新 `verify_project_602.py` 后整体移除 |
| L-02 | `desktop/src/shell/KnowledgeReviewCenter.tsx`（582 行） | 已退役组件 | `main.tsx` 不可达（KUI-07 已被 `KnowledgeGovernance.tsx` 替代）；仍被 `verify_knowledge_s5.py` 等 4 个旧静态脚本引用 | **保留（未删除）** | 随知识库旧静态脚本归档/更新后移除 |
| L-03 | `desktop/src-tauri/src/lib.rs`（17,569 行，含 305 个命令） | 超大单文件债务 | 仅 `reading`/`habits`/`consolidation` 28 个命令迁入 `commands/` | **保持现状（合规不一次大重构）** | 按 `PLANS.md` T14 计划分领域渐进迁入 `commands/{tasks,worklog,knowledge,writing,settings,engine}.rs` |
| L-04 | `desktop/src/SettingsPanel.tsx`（5995 行）、`HomeChat.tsx`（5323 行）、`WritingDesk.tsx`（3994 行） | 超大前端组件 | 均为主路径核心页面 | **保持现状** | 后续按功能子面板按需拆分 |
| L-05 | `engine/omnidesk_engine/knowledge_watcher.py`（263 行） | 已实现未接线 | 7 个 pytest 单测通过，但全仓 0 个生产引用 | **保留并告警** | 明确是否由 `web_gateway.py` 或独立守护进程启动，并评估 SQLite 索引与 Rust `vault_index.rs` 的职责分工 |
| L-06 | 双套同步机制（HTTP `gateway_sync.py` + `omnidesk_sync.py` vs Syncthing 脚本集） | 架构并行期遗留 | 两套均已落地，HTTP 同步有 196 项 Gateway 测试覆盖；Syncthing 为 0.2.75 新增双端高可用方案 | **均保留** | 明确以 Syncthing 为主后，决定 HTTP `/api/sync/*` 是否仅作为无 Syncthing 环境的降级通道 |
| L-07 | 34 个未在可达 UI 中调用的 `api.ts` 方法 + 3 个未在 `api.ts` 封装的 Rust 命令 | 遗留/未接线接口 | 含早期离线分析/usage 命令、`project_items_*`、`knowledge_consolidate_prepare/apply`、`app_paths_info` 及 `project_update`/`schedule_{lock,adjust,cancel}` | **保留（维持 333 命令基线）** | 区分两类：①缺失 UI 接线（如项目编辑、排期锁定）排入迭代；②早期离线试点接口随下个大版本清理并重生成命令基线 |
| L-08 | `tests/verification/desktop/`（221 个脚本，含 26 个历史 `preview_*/probe_*` 与部分因 KUI-07 失效脚本如 `verify_knowledge_hub_ui_s3.py`） | 测试债务 | 核心 12 组脚本全通过；部分早期静态脚本引用已删的 `KnowledgeDashboard.tsx` 或需 Xvfb | **保留并分类登记** | 区分「CI/核心回归门禁脚本」与「历史里程碑验收脚本」，归档过时脚本 |
| L-09 | `scripts/build-portable-package.sh` | 历史打包脚本 | 发布已取消便携 zip，但 `verify_macos_bundle_136.py` 与 `verify_windows_installer_135.py` 仍引用 | **保留** | 更新两个 bundle 校验脚本后可退役 |
| L-10 | 本地 gitignored 大体积目录：`.audit-repos/`（3.3 GB）、`dist-package/`（2.8 GB） | 本机磁盘冗余 | 不受 Git 跟踪，不入仓库 | **未触碰（交由用户决定）** | 用户确认不再需要历史参考仓和 0.2.1–0.2.59 旧压缩包后可手动释放约 6.1 GB 空间 |
| L-11 | 本轮已清理项：`scripts/convert-and-sync-regulations.py`、`scripts/run-custom-prompt-task.py`、`.preview/od-kb-201.html`、`desktop/src/UsageLog.tsx` | 已清理废弃物 | 清理前经全仓引用扫描确认 0 生产/0 测试引用 | **本轮分批删除（可随时回滚）** | 已记录于 `docs/AUDIT_REPORT_0.2.77.md` |
