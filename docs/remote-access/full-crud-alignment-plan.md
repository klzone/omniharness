# OmniDesk 远程工作台与 Mac mini 桌面端全功能对齐规划（Phase 4：读写闭环）

## 一、总体目标与边界原则

将远程 Web Gateway（手机竖屏 + 鸿蒙 Pad 横屏 + 远程桌面浏览器）从「对话可写、其余三模块只读」升级为**与 Mac mini 桌面端核心能力一致的完整读写闭环**：
- **唯一权威数据原则不变**：所有数据仍直接落在 Mac mini 的权威目录（`<work_root>/任务/`、`<work_root>/工作记录/`、`<knowledge_root>/`），不引入第二套数据库。
- **字节级格式兼容（防损坏桌面端数据）**：严格对齐桌面 Rust 侧（`task_store.rs`、`worklog_records.rs`、`vault_write.rs`、`vault_archive.rs`）的文件结构、YAML frontmatter 编码、ID 格式与状态机。
- **零静默覆盖（多端并发安全）**：所有修改接口必须带乐观锁（`expected_sha256` 或 `expected_updated_at`），若 Mac mini 桌面端在此期间修改了同一文件，返回 `409 CONFLICT`，前端提示「文件已在其他端更新，请刷新后重试」。
- **零硬删除（全量软删入回收站）**：任务、随记、知识库笔记的删除一律原子移动到对应的 `.trash/` 目录，绝不 `unlink()` 物理删除用户数据。
- **所有写入强制原子落盘 + 安全防线**：同目录临时文件 + `fsync` + `os.replace`；复用现有认证、CSRF（`X-Omni-CSRF`）、Origin/Host 校验、速率限制与 `os.path.commonpath` + 拒绝 symlink 路径策略。

---

## 二、分阶段路线图（先闭环三大核心，再扩展专项）

| 阶段 | 范围 | 核心交付 |
|---|---|---|
| **Stage 1（本次交由 Codex 执行）** | **随记（工作记录）+ 任务管理 + 知识库 完整增删改** | 后端原子读写层 + REST 写路由 + 前端 `OD-UI-900` 新拟物表单/编辑器 + 双端触控交互 + 全套单测与真机视口验收 |
| **Stage 2（后续规划）** | **项目跟进 / 文案写作 / 候选任务确认** | 接入桌面端「候选任务确认（`confirm_candidate`）」「项目卡片」「文案写作大纲与正文编辑」 |

> 本规格书聚焦 **Stage 1**，确保交付范围清晰、一次跑通、零回归。

---

## 三、后端改造规格（`engine/omnidesk_engine/`）

### 3.1 通用原子写与并发工具（新建 `engine/omnidesk_engine/gateway_fs.py`，约 80 行）
集中封装，禁止三个业务模块重复手写文件写入逻辑：
1. `content_sha256(text: str) -> str`：UTF-8 SHA-256 十六进制摘要（与 `vault_write.rs::content_sha256` 一致）。
2. `write_new_atomically(target: Path, data: bytes)`：同目录创建唯一临时文件 + `fsync` + 硬链接或 `O_CREAT|O_EXCL` 校验目标不存在，防止并发新建撞名覆盖。
3. `write_replace_atomically(target: Path, data: bytes)`：同目录临时文件 + `fsync` + `os.replace`，落盘过程绝不出现半截文件。
4. `soft_delete_to_trash(src: Path, trash_dir: Path, stem: str, suffix: str = ".md") -> Path`：创建 `trash_dir`，按 `<stem>.<unix_ts>.md`（重名递增 `-1/-2`）原子 `os.replace` 移入 `.trash`，返回归档相对路径。
5. `check_optimistic_lock(path: Path, expected_sha256: Optional[str])`：读取现文件算 SHA-256，不匹配抛 `ConflictError` → Gateway 映射为 `409 CONFLICT`。

---

### 3.2 任务管理读写层（扩展 `engine/omnidesk_engine/gateway_tasks.py`）
严格对齐 `desktop/src-tauri/src/task_store.rs`（`schema: omnidesk.task.v1`）：

- **ID 生成**：`t-<10位unix秒>-<进程内递增序号>-<随机短数>`，满足现有 `_ID_RE = ^t-[0-9]{10}-[0-9]+-[0-9]+$`。
- **序列化保真**：更新任务时必须**完整保留未修改的既有字段**（如 `source_record_id`、`depends_on`、`parent_id`、`project_id`、`related_knowledge`、`## 优先级调整` 等），不得丢失桌面端写入的扩展字段。
- **状态机校验**：严格遵循 `task_store.rs::allowed_next()`，状态变更自动在 `## 状态历史` 追加时间戳记录。
- **软删除**：移至 `<work_root>/.trash/任务/<id>.<stamp>.md`。
- **新增后端函数与路由**：
  - `GET /api/task-items/<task_id>`：响应补充 `sha256` 字段供前端编辑时回传乐观锁。
  - `POST /api/task-items`：新建任务（`title` 必填，`importance` 默认 `"待评估"`，`due_date`、`category`、`quadrant_override`、`progress_text` 可选，`state` 默认 `"待开始"`）。
  - `POST /api/task-items/<task_id>/update`：编辑任务属性（`title` / `importance` / `due_date` / `category` / `quadrant_override` + `expected_sha256`）。
  - `POST /api/task-items/<task_id>/transition`：变更状态（`to_state` + 可选 `note` + `expected_sha256`），追加 `## 状态历史`。
  - `POST /api/task-items/<task_id>/progress`：追加进展记录（`text` + `expected_sha256`），按桌面格式写入 `## 进展`。
  - `POST /api/task-items/<task_id>/delete`：软删除至 `.trash/任务/`（带 `expected_sha256`）。

---

### 3.3 随记 / 工作记录读写层（扩展 `engine/omnidesk_engine/gateway_worklog.py`）
严格对齐 `desktop/src-tauri/src/worklog_records.rs`（`schema: omnidesk.worklog-record.v1`）：

- **ID 生成**：`wr-<YYYYMMDD>-<unix秒>-<序号>`，满足 `_ID_RE = ^[A-Za-z][A-Za-z0-9-]{0,79}$`。
- **YAML 标量格式**：所有字符串标量使用 `json.dumps(val, ensure_ascii=False)`，与 Rust `serde_json::to_string` 字节级一致。
- **修订历史兼容**：每次更新随记时，向 `<work_root>/工作记录/<id>/revisions.jsonl` 追加一行 JSON 修订记录（字段对齐 `worklog_records.rs::RevisionSummary`），并保留原文件中 `ai_analysis_status`、`linked_task_ids`、`related_knowledge`、`source`、`destination` 等既有字段。
- **软删除**：移至 `<work_root>/.trash/工作记录/<id>.<stamp>.md`。
- **新增后端函数与路由**：
  - `GET /api/work-records/<record_id>`：响应补充 `sha256` 字段。
  - `POST /api/work-records`：新建随记（`title`、`body` 必填，`record_date` 默认今日 `YYYY-MM-DD`，`category`、`tags` 可选）。
  - `POST /api/work-records/<record_id>/update`：更新随记（`title`、`body`、`record_date`、`category`、`tags` + `expected_sha256`）。
  - `POST /api/work-records/<record_id>/delete`：软删除至 `.trash/工作记录/`（带 `expected_sha256`）。

---

### 3.4 知识库读写层（扩展 `engine/omnidesk_engine/gateway_kb.py`）
严格对齐 `desktop/src-tauri/src/vault_write.rs` 与 `vault_archive.rs`：

- **路径安全铁律**：
  - 仅允许 `.md` / `.markdown` / `.txt` 扩展名；深度 ≤ 12；单文件 ≤ 2MB。
  - 逐段拒绝 `..`、隐藏目录/文件（`.` 开头）及 `VAULT_EXCLUDED_DIRS`（`.trash` / `.history` / `.candidates` / `.git` / `.obsidian` 等）。
  - 新建/写入前对最近已存在父目录执行 `resolve()` + `os.path.commonpath([root, parent]) == root` + 全链路无 symlink 检查。
- **并发与软删除**：
  - `GET /api/knowledge/<note_path>`：响应补充 `sha256` 与 `raw`（完整原始 Markdown，含 frontmatter，确保编辑时零信息丢失）。
  - `POST /api/knowledge/create`：新建笔记（`rel_path`、`content`，支持自动创建白名单内的普通子目录，目标已存在返回 `409`）。
  - `POST /api/knowledge/save`：保存笔记（`rel_path`、`content`、`expected_sha256`，不匹配返回 `409 CONFLICT`）。
  - `POST /api/knowledge/delete`：软删除笔记至 `<knowledge_root>/.trash/<原相对路径>.<stamp>.md`（带 `expected_sha256`）。

> 说明：统一采用 `POST` 语义写路由（与现有 Gateway 仅放行 `GET, POST` 的安全策略完全一致，无需放开 `PUT/DELETE/PATCH`，全部受 CSRF + Origin + 限流保护）。

---

## 四、前端改造规格（`desktop/web/` — 保持 OD-UI-900 新拟物与双端体验）

不引入任何新框架或构建工具，继续在 `desktop/web/index.html`、`style.css`、`app.js` 内完成：

### 4.1 任务管理视图（`#view-tasks`）
- **顶栏新增**：右侧朱砂陶土圆形 `+` 浮雕按钮（「新建任务」）。
- **新建 / 编辑弹层（新拟物卡片弹窗，手机端自动变为底部滑出抽屉）**：
  - 字段：标题、重要程度（`高 / 中 / 低 / 待评估` 胶囊单选）、截止日期（原生 `<input type="date">` 适配手机日历滚轮）、分类、象限覆写（可选）。
- **任务详情区（`#taskitem-detail`）**：
  - 快捷状态切换胶囊条（仅高亮展示 `allowed_next(state)` 允许流转的下一步状态，如 `待开始 → 进行中 / 已完成 / 已搁置`）。
  - 「追加进展」内凹输入框 + 提交按钮，实时刷新 `## 进展` 与 `## 状态历史`。
  - 顶栏提供「编辑」与「删除（移入回收站，需二次确认）」按钮。

### 4.2 知识库视图（`#view-kb`）
- **顶栏新增**：搜索框旁增加 `+ 新建笔记` 陶土胶囊/圆形按钮（可指定目录/文件名，如 `随手记/2026-12-05.md`，自动补 `.md` 后缀）。
- **阅读 / 编辑双态切换**：
  - 默认「阅读态」（清晰展示标题、标签胶囊、正文与双链 `[[...]]` 点击跳转）。
  - 点击「编辑」切入「编辑态」：全高内凹 Markdown 编辑器（等宽/正文字体清晰、手机端软键盘弹出自动贴合可视区），底部提供「保存」「取消」「删除（二次确认）」。
  - 若保存命中 `409 CONFLICT`，弹出清晰提示并提供「刷新最新内容」按钮，绝不静默丢弃用户草稿。

### 4.3 随记视图（`#view-notes`）
- **顶栏新增**：右侧朱砂陶土 `+ 记一条` 按钮（手机端支持极速随手记：标题 + 正文 + 可选标签/日期，两步完成落盘）。
- **详情区**：支持「编辑」「保存」「删除（移入回收站，二次确认）」，编辑保留原有标签、日期与分类。

### 4.4 移动端交互打磨
- `< 768px` 手机竖屏下，列表与详情采用「点击列表项进入全屏详情 + 左上角 `‹ 返回列表` 按钮」模式，避免上下堆叠过长难以操作。
- 弹窗/表单在手机端采用底部抽屉样式（圆角上缘 + `env(safe-area-inset-bottom)`），所有按钮热区 ≥ 44px。
- 每次修改 `index.html` 时同步递增 `?v=` 静态资源版本号，彻底规避移动端缓存。

---

## 五、测试与验收标准（Codex 必须逐项完成）

1. **后端新增测试（`tests/gateway/`）**：
   - `test_tasks_write.py`：新建、更新（校验桌面端未知字段不丢失）、状态流转校验（非法流转返回 400）、追加进展、乐观锁 409、软删入 `.trash/任务/`。
   - `test_worklog_write.py`：新建、更新（校验 `revisions.jsonl` 追加与 JSON 标量格式）、乐观锁 409、软删入 `.trash/工作记录/`。
   - `test_kb_write.py`：新建、保存、乐观锁 409、软删入 `.trash/`、路径穿越/`..`/隐藏目录/symlink/非法扩展名全部 403/400 拒绝。
   - 跨端兼容性验证：用 Python 写入的任务与随记文件，能被现有只读解析器与桌面端 schema 规则 100% 无损读回。
2. **既有测试全绿**：`python3 -m pytest tests/gateway/` 全部通过（含原有 92 项 + 新增写测试）。
3. **前端与服务验收**：
   - `node --check desktop/web/app.js` 零报错；HTML 无重复 ID。
   - 真实无头浏览器（`390×844` 手机竖屏 + `1280×800` 鸿蒙 Pad 横屏）实测：三大模块的「新建 → 刷新可见 → 编辑保存 → 删除进回收站」完整闭环。
   - 重启 `com.omnidesk.web-gateway` 后实测线上可用；提交前扫描确保无任何真实域名、邮箱、IP 或个人数据进入 Git。
