# 当前状态

> 会话开始先读这一页，保持在 80 行以内。每完成一个阶段、切换主任务或未提交文件清单变化时更新。
> 最后更新：2026-12-30

## 版本与阶段

- 当前版本：`VERSION` = 0.2.105（Windows / macOS 发布构建）。
- 0.2.105 包含 AnySearch Skill 设置页一键安装与全站圆角/去胶囊化界面刷新；0.2.104 工作记录页右栏新增待办任务模块（今天前后 7 天到期与全部已超时未完成，含无截止日近 7 天任务）；0.2.103 完成同步瘦身与碎片治理：过滤 RSS/写作版本/非交付物，屏蔽临时锁文件，双端 SHA-256 缓存，备份/日志轮转，启动清理与按类空间清理。
- 0.2.101 增加首次对齐（以 Mac 为准先备份再覆盖本机 / 合并两端、四域目录映射可改）、同步实时进度与用时、更换目录防误删保护，以及设置页「软件信息」（版本、检查更新、GitHub 链接）。
- 0.2.100 修复 Windows 双端同步读超时：优先 IPv4 并在 TLS 失败时逐地址回退、60 秒超时、3 次重试、gzip 清单传输与更清晰的离线原因。
- 0.2.99 扩展 `artifacts` 与 `reading` 同步域并放宽批量限流；0.2.98 内置设置页「双端同步」。
- 0.2.97 同步精简移动端远程工作台：下线写作模式切换与旧严肃材料入口，移动端改标题同步大纲标题。
- 0.2.96 精简知识库旧 AI 范围/研究/演进入口，统一轻写作台并下线严肃材料写作模式，清理项目跟踪、习惯与设置旧元素，修复场景切换引擎重启竞态与工作记录交接问题。
- 0.2.95 包含知识库卡片规范升级（5 类、2000 字弹性上限）、探索/维护界面精简、轻写作标题同步与正文区精简。
- 0.2.94 已包含 AI 自动整理入库、快捷文字/链接投递、对话与写作自动调阅知识库，以及 JSON 修复与解析失败自动重试。
- 0.2.90 已发布：首页顶栏 DeepSeek 峰谷状态点（绿色闲时、橙色忙时，悬停显示说明，不区分模型和通道）。
- 2026-12-14 完成数据落点整理，权威说明见 `docs/OmniDesk-Storage-Map.md`。

## 正在做的事

- 设置 → 技能与插件新增 AnySearch Skill 状态区与一键安装（固定上游 v2.1.0，生成跨平台 Node `runtime.conf`，保留已有 `.env`）；随 0.2.105 发布，待 Windows 实机点击验证。
- 0.2.105 已完成 GitHub Actions 发布：tag `v0.2.105` 指向 `599c7a1bfc`，产物为 macOS Universal DMG、Windows x64 NSIS 安装器与 `SHA256SUMS.txt`；待 Windows 实机复测界面、AnySearch 一键安装、待办任务模块和同步效果。
- 知识库整理材料流程已修复并重装到 `/Applications/OmniDesk.app`，待真实窗口验证新队列弹窗与 raw 文件整理。
- 知识库重复卡已清理（v4 三张软删除、v5 补 `date`），并加正文去重、待审核去重与链接解析保护；新构建已再次重装到 `/Applications/OmniDesk.app`。
- 子 Agent 执行模型已统一为 `OpenKodo/deepseek-v4.1-flash-1214`（High），同步到 `~/.codex/config.toml` 与 `AGENTS.md`。

## 数据落点速查

- 业务过程：`~/OmniDesk/work/`（工作记录、任务、项目、素材篮、写作、复盘、摘要、风格卡）。
- 知识资产：`~/OmniDesk/库/`（inbox、raw、知识库、governance）。桌面知识库根是 `库`；远程 Gateway 的 `paths.knowledge_root` 是 `库/知识库`，只覆盖知识卡与原文。
- 交付成果：`~/OmniDesk/workspace/artifacts/`，按主题一个目录；`staging/kb/` 是系统目录。写作定稿正文不自动复制到这里。
- 写作定稿：正文在 `work/写作/<writing_id>/`，导出在 `app/exports/写作/<writing_id>/`，归档在 `库/报告/`。
- 阅读数据：`~/OmniDesk/reading/`；运行数据：`~/OmniDesk/app/` 与 `~/OmniDesk/runtime/`。

## 最近完成

- 2026-12-29：0.2.105 已提交并推送（`14da879e00`，CI 运行器修正 `b13ad96d9e`、`599c7a1bfc`），GitHub Actions 运行 `52568648571` 的 meta/test/windows/macos/publish 全部通过，Release `v0.2.105` 已发布；Windows 实机安装、界面、AnySearch 安装入口与同步未复测。
- 2026-12-29：按 `docs/brand-and-ui/design-rules.md` 完成桌面端全站 UI 去胶囊化与圆角收敛：圆角令牌统一为 2/4/8/12/16px，约 120 处 TSX 胶囊改用 6/8px 控件圆角，弹层/弹窗 16px、卡片 12px、输入框与提示条 8px，状态点/头像/开关等圆形元素保留；清理 `theme.css`、`reading.css`、`settings-panel.css`、`styles.css` 中残留的蓝紫渐变、重阴影与 13–22px 圆角。`npm run build`（含 `tsc --noEmit`）、`npm test` 176/176、`git diff --check` 通过；真实 Tauri 窗口目视效果未验证，设计灵感 MCP 本轮不可用。
- 2026-12-26：设置 → 技能与插件新增 AnySearch Skill 状态与一键安装；后端从 `anysearch-ai/anysearch-skill` 的 v2.1.0 tag 下载白名单文件到 `~/.codex/skills/anysearch`（保留 `.env`），生成 Node.js `runtime.conf`；`skills/anysearch/SKILL.md` 补齐 `runtime.conf` 与 Windows PowerShell 调用说明，写作素材检索缺 CLI 的错误提示指向设置页安装入口。`cargo test --lib` 1504 passed；`npm run build`/`npm test`（176）与 `verify_hardening_2043.py`（138 cases）通过；真实下载安装到临时目录并运行 `doc` 通过。
- 2026-12-20：完成同步层瘦身与本地碎片治理：Mac 服务端同步前移过滤（`reading` RSS、`artifacts` 非交付物、写作 `versions/`）并屏蔽 `~$*`/`.bak-*`/`.tmp-*`/`.sqlite-wal`/`.log`；双端新增 SHA-256 缓存；`.bak-*` 备份封顶 3 份，日志按 2MB×3 份轮转；启动期自动清理 24h 孤儿 `.tmp`、14 天 `engine-state` 终态与 30 天未收藏/未批注 RSS；设置页「存储与目录」新增按类空间清理面板。
- 2026-12-20：0.2.102 同步瘦身与提速：`/api/sync/bundle` 批量 tar.gz 下载（按 manifest SHA-256 校验，失败回退逐文件）；reading 域跳过 RSS 订阅与文章（`rss/`、`books/rss-*`、`meta/rss-*`），保留本地书籍/笔记与进度文件，`progress/*.json` 按 `daily_seconds` 日期做基线增量累加、`percent/updated_at` 取较新；阅读统计改为汇总 `progress/*.json` 全部时长（含 RSS 进度）；artifacts 域仅同步最终交付扩展名并跳过脚本/字体/中间目录/源码包；首次对齐页改为单列卡片，路径独占整行换行。
- 2026-12-20：0.2.101 双端同步首次对齐与软件信息：首次同步前先做目录映射预检，可选「以 Mac 为准（先备份本机再覆盖）」或「合并两端」；同步页显示运行状态、已用时、文件进度条；更换目录会被识别并要求重新对齐，避免误把本机缺失当删除同步到 Mac；设置新增「软件信息」（版本号、检查更新、GitHub/Releases/Issues）。
- 2026-12-20：修复双端同步在无代理国内网络下的读超时：Windows 实机返回 `the read operation timed out`；传输层改为 IPv4 优先、逐地址 TCP+TLS 回退，增加 3 次尝试、60 秒超时、gzip 清单、失败原因展示与输出尾部保留。
- 2026-12-20：完成桌面端大清理并同步移动端：知识库移除旧 AI 范围与孤立视图、正文卡片内联预览；写作统一切到轻写作模式并移除移动端模式切换，移动端标题同步大纲；清理工作记录聊天死代码与旧设置元素，修复引擎重启竞态。
- 2026-12-18：轻写作顶部标题与画布/导出/归档同步，轻写作隐藏正文纸面重复标题区；知识库探索精简与目录折叠、维护卡片可点击、类型标签字体与圆角调整。
- 2026-12-17：修复任务提取同时出现 `importance_reason` 与旧字段 `importance_reason_note` 时的 duplicate field 解析失败，已重装 /Applications/OmniDesk.app（旧版备份在 /tmp/OmniDesk-0.2.94-backup-20261217-225543.app），待重新打开 App 复测。
- 2026-12-17：知识库清理 v4 重复卡与重复原文，保留 v5 并补日期；写作范例新卡写入 `date`，正文重复拦截，Markdown 尖括号链接解析修复。
- 2026-12-17：知识库整理材料改为 inbox/raw 按修改时间新→旧、待审核去重；弹窗显示本批/下一批/待审核队列，完成后引导审核落盘。
- 0.2.89：首页顶栏 DeepSeek 峰谷状态标记（按北京时间、2026–2027 法定节假日表、30 秒刷新、官方/第三方通道区分）。
- 0.2.88：本机导出后允许打开 `app/exports/写作` 文件；导出引擎自动使用随包 `runtime/python-vendor` 的 python-docx；移动端来源搜索/上传/粘贴、DOCX/PDF 导出与逐行结果布局；运行时包裁剪修复。
- 0.2.87：Gemini 写作导入重构（NotebookLM 式检索、批量采纳、文件上传、来源全文注入、180k 上下文预算、来源页签统一）与首页知识库/库文档搜索，Release 已发布。
- 移动端写作来源：`/api/writing/tasks/<id>/sources` 增删查、`gateway_materials.py` 素材兼容、移动端来源面板与 AI 搭档来源正文注入。
- 移动端写作导出：`POST /api/writing/tasks/<id>/export` 生成 DOCX/PDF 到 `app/exports/写作/<id>/`，移动端「导出」面板可直接下载。
- 更早记录见 `STATUS.md`。

## 验证入口

- 前端类型与构建：`cd desktop && npm run build`
- 前端单测：`cd desktop && npm test`
- 宿主单测：`cd desktop/src-tauri && cargo test --lib --offline -- --test-threads=1`
- 数据落点自检：`python3 scripts/check-storage-layout.py`
- 隔离合成环境：`scripts/dev-ui.sh`，配套 `--status` / `--stop`
- 正式环境：`scripts/omnidesk.sh`（真实端点与正式数据根）
- 专项验收脚本：`tests/verification/` 下按域分目录

## 边界

- 不修改 `runtime/` 内的 DSH Runtime；不读、不打印、不提交凭证。
- 真实数据根在 `~/OmniDesk`；仓库内只放代码、模板、合成样例与规则文档。
- 人物画像、案件线索、真实人员信息只进 `~/OmniDesk/quarantine/`，不进入知识库与成果库。
- 用户数据迁移只做可回退移动，不物理删除。

## 去哪查

- 数据落点：`docs/OmniDesk-Storage-Map.md`
- 产品方向与阶段目标：`GOALS.md`
- 历史执行与验证摘要：`STATUS.md`（检索小节，不整篇读）
- 计划全文：`PLANS.md`
- 验收结论：`REVIEW.md`
- 架构决策：`docs/decisions.md`
