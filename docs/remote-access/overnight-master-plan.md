# OmniDesk 多端协同通宵自治实施总规划（Phase 4.5 ~ Phase 5）

> **定位**：本规划面向 Codex 无人值守通宵连续执行。全流程拆分为 **6 个顺序里程碑（M1 → M6）**，每个里程碑独立完成「实现 → 自动化测试 → 安全/隐私扫描 → Git Commit & Push」，确保任何节点中断都不会留下半成品，明早直接可审、可用。

---

## 全局红线（所有里程碑必须严格遵守）

1. **零敏感信息入库**：绝不将真实域名、邮箱、IP、Cloudflare AUD/Team、Service Token、个人真实文档写入代码、测试、日志或文档；每次 Commit 前强制执行敏感词扫描。
2. **零硬删除**：所有删除操作必须通过 `gateway_fs.soft_delete_to_trash()` 移入对应 `.trash/`，绝不物理 `unlink()` 用户业务文件。
3. **零静默覆盖**：所有写入必须原子落盘（临时文件 + `fsync` + `os.replace`）并做 `SHA-256` 乐观锁校验（冲突返回 `409 CONFLICT` 或生成 `.conflict-时间戳` 副本）。
4. **零新增第三方依赖**：后端（`engine/omnidesk_engine/`）、同步脚本（`scripts/omnidesk_sync.py`）与前端（`desktop/web/`）全部保持纯标准库 / 原生 HTML+CSS+JS。
5. **不修改 `runtime/` 与生产配置**：不擅自修改 `/Users/yvan/OmniDesk/app/config/gateway/gateway-config.json`（如需新增配置项，全部设安全默认值并在晨间报告中给出 JSON 片段供用户确认）。
6. **分支策略**：继续在当前分支 `feature/cf-access` 顺序提交推送，不强推、不重置历史。

---

## M1：知识库双链 `[[...]]` 跳转与 Stage 1 体验收口

### 目标
补齐 Stage 1 遗留的双链跳转交互，并打磨移动端编辑体验。

### 实施内容
1. **双链渲染与点击跳转（`desktop/web/app.js`）**：
   - 在知识库阅读态（`#kb-detail`）中，安全解析正文中的 `[[目标名]]` 与 `[[目标名|显示文案]]`（纯 DOM 节点构造，绝不使用 `innerHTML` 拼接防 XSS），渲染为 `<button type="button" class="wikilink">` 胶囊。
   - 点击时在 `state.kbNotes` 中按「精确 `rel_path` → 标题匹配 → 文件名 stem 匹配」查找目标笔记；命中则直接加载打开，未命中则 `showToast("未找到笔记：xxx", "error")`。
2. **冲突刷新与返回体验（`desktop/web/app.js`、`style.css`）**：
   - 知识库/随记/任务保存命中 `409 CONFLICT` 时，除 toast 外在编辑区顶部显示内联提示条 +「加载最新版本」按钮（不静默覆盖用户草稿，点击后再刷新）。
   - 手机竖屏（`<768px`）下，任务/知识库/随记点击列表项进入详情时平滑切入详情视图，顶部固定 `‹ 返回列表` 按钮（热区 ≥ 44px）。
3. **版本号递增**：`desktop/web/index.html` 静态资源参数递增（如 `?v=20261207a`）。

### 验收与提交
- `node --check desktop/web/app.js` + 无头浏览器 390×844 / 1280×800 验证双链点击跳转与返回列表。
- Commit：`feat(web-ui): add wikilink navigation and 409 conflict recovery banner` → Push。

---

## M2：Cloudflare Access Service Token 机器认证支持

### 背景与关键技术点
Windows 定时同步客户端在后台静默运行，不能走 GitHub 网页交互登录，必须使用 **Cloudflare Access Service Token**（请求携带 `CF-Access-Client-Id` / `CF-Access-Client-Secret`，Cloudflare 边缘校验通过后向源站注入 `Cf-Access-Jwt-Assertion`）。
**关键细节**：Service Token 签发的 CF JWT 中**没有 `email` 字段，而是携带 `common_name` 字段（值为 Service Token 的 Client ID）**！

### 实施内容
1. **配置扩展（`engine/omnidesk_engine/web_gateway.py`）**：
   - `CfAccessConfig` 新增 `allowed_service_tokens: tuple[str, ...] = ()`（兼容旧配置文件，缺省为空元组）。
   - `PathConfig` 新增 `writing_root: str = ""`、`materials_root: str = ""`（若未显式配置，默认从 `workspace_roots[0]` 下推导 `写作` / `素材篮`，与 `任务` / `工作记录` 保持一致）。
2. **JWT 验签扩展（`engine/omnidesk_engine/gateway_cf_access.py`）**：
   - `verify_rs256()` 新增可选参数 `allowed_service_tokens: Sequence[str] = ()`。
   - 验签通过后：先检查 `email` 是否在 `allowed_emails`（人类用户，返回 `auth_kind="user"`）；否则若 `common_name` 在 `allowed_service_tokens`（同步机器，返回 `auth_kind="service_token"`）；均不命中则拒绝。
3. **最小权限隔离（`engine/omnidesk_engine/web_gateway.py`）**：
   - `auth_kind == "service_token"` 的请求**仅允许访问 `/api/sync/*` 路由**（且免浏览器 CSRF Cookie 校验，因本身是无 Cookie 机器凭证）；访问 `/api/tasks`、`/api/sessions` 等其他路由一律返回 `403 FORBIDDEN`（最小权限原则）。
   - 本地/Tailscale 调试场景下，允许 `/api/sync/*` 通过 `Authorization: Bearer <token>`（复用静态 Token）进行本机测试。

### 验收与提交
- 新增 `tests/gateway/test_cf_service_token.py`：覆盖 Service Token JWT 验签通过、伪造/未授权 `common_name` 拒绝、Service Token 越权访问 `/api/tasks` 返回 403、人类用户 JWT 行为零回归。
- `python3 -m pytest tests/gateway/` 全绿。
- Commit：`feat(gateway): support CF Access Service Token auth scoped to sync API` → Push。

---

## M3：Mac mini 服务端增量同步 API（`gateway_sync.py` + `/api/sync/*`）

### 目标
在 Mac mini Gateway 上提供安全、原子、支持 3-way 增量同步的 4 条核心 HTTP 接口。

### 实施内容
1. **新建 `engine/omnidesk_engine/gateway_sync.py`**（复用 `gateway_fs.py` 与 `gateway_path_policy.py`）：
   - **5 个白名单同步域（scope）**：
     - `knowledge` → `knowledge_root`
     - `writing` → `writing_root`（默认 `<work_root>/写作`）
     - `worklog` → `<work_root>/工作记录`
     - `tasks` → `<work_root>/任务`
     - `materials` → `materials_root`（默认 `<work_root>/素材篮`）
   - **严格忽略与安全过滤（铁律）**：
     - 永远忽略并拒绝读写：`.trash`、`.history`、`.candidates`、`.git`、`.obsidian`、`node_modules`、`target`、`dist`、所有 `.` 开头的隐藏文件/目录、`.DS_Store`、`Thumbs.db`、`desktop.ini`、`*.sqlite`、`*.db`、`owner.json`、`events.jsonl`、`credentials`、`dsh-home`、`agents-home`、`engine-state`。
     - 强制 `os.path.commonpath` + 拒绝 `..` + 拒绝 symlink；单文件上限 `20 MB`；单域最大文件数 `5000`。
   - **4 条接口（注册到 `web_gateway.py`）**：
     - `GET /api/sync/manifest?scope=<scope>`（不传 `scope` 时返回全部已配置域清单）：返回 `{server_time, scopes: {scope: [{rel_path, sha256, size, mtime}]}}`。
     - `GET /api/sync/file?scope=<scope>&path=<rel_path>`：返回原始字节流 + 响应头 `X-Omni-SHA256`、`X-Omni-Mtime`（二进制安全，支持 Markdown / PDF / Word / 图片）。
     - `POST /api/sync/file`：JSON 请求体 `{scope, rel_path, content_b64, expected_sha256}`（新建时 `expected_sha256` 为 `""` 或 `null`；更新时必传当前 Mac 侧 SHA-256，不匹配返回 `409 CONFLICT` 并在 detail 返回 `current_sha256`）。落盘使用 `write_new_atomically` / `write_replace_atomically`。
     - `POST /api/sync/delete`：JSON 请求体 `{scope, rel_path, expected_sha256}`，乐观锁通过后调用 `soft_delete_to_trash()` 移入该域对应的 `.trash/` 目录，返回 `{ok: true, trashed_to}`。
   - **限流宽容**：同步接口按 `sync` 独立计桶（如 240 req/min），避免首次同步几百个文件时触发普通 API 限流。

### 验收与提交
- 新增 `tests/gateway/test_sync_api.py`：覆盖 manifest 扫描、文本/二进制文件上传下载、乐观锁 409、软删入 `.trash`、路径穿越/symlink/禁止片段（`.sqlite`/`owner.json`/`.trash`）全部 403/400、超 20MB 拒绝。
- `python3 -m pytest tests/gateway/` 全绿。
- Commit：`feat(gateway): add atomic incremental sync API (/api/sync/*)` → Push。

---

## M4：Windows 端 30 分钟离线优先增量同步客户端

### 目标
提供一个零依赖、跨平台（Windows 11 / macOS 通用）、防冲突、断网不报错的轻量同步器 + Windows 定时任务安装脚本。

### 实施内容
1. **新建 `scripts/omnidesk_sync.py`**（纯 Python 3 标准库 `urllib.request` + `hashlib` + `json` + `pathlib`）：
   - **配置文件**（不入 Git，支持环境变量或 `--config <path>`）：
     ```json
     {
       "server_url": "https://<your-gateway-domain>",
       "cf_client_id": "",
       "cf_client_secret": "",
       "bearer_token": "",
       "scopes": {
         "knowledge": "D:/OmniDesk/库/知识库",
         "writing": "D:/OmniDesk/work/写作",
         "worklog": "D:/OmniDesk/work/工作记录",
         "tasks": "D:/OmniDesk/work/任务",
         "materials": "D:/OmniDesk/work/素材篮"
       },
       "state_file": "D:/OmniDesk/app/sync-state.json",
       "interval_seconds": 1800
     }
     ```
   - **真正 3-Way 增量同步算法**（对比 `local`、`remote`、`last_snapshot`）：
     1. 仅 Mac 新增/修改 → 原子下载到 Windows，更新快照。
     2. 仅 Windows 新增/修改 → 带 `expected_sha256` 上传到 Mac，更新快照。
     3. 仅一端删除（曾存在于快照，现一端缺失且另一端未修改）→ 对端执行软删（Mac 走 `/api/sync/delete`，Windows 移入本地 `.trash/`），更新快照。
     4. **双端同时修改（冲突）** → 绝不覆盖！将 Windows 本地版另存为 `<stem>.win-conflict-<YYYYMMDD-HHMMSS><ext>` 并拉取 Mac 版，或保留双版本并记录清晰冲突清单（不阻塞其余文件同步）。
     5. 上传遇 `409 CONFLICT` → 按冲突分支安全处理。
   - **离线韧性（核心需求）**：
     - 连接超时 / DNS 失败 / Mac 断电（502/503/522/530）→ 记录清晰日志 `offline_skipped`，**不修改任何本地文件与快照**，退出码按约定返回（`--watch` 模式静默等待下个 30 分钟周期自动补齐）。
   - **CLI 参数**：
     - `--once`：执行单次同步并输出人类可读摘要（拉取/推送/软删/冲突计数）。
     - `--watch`：后台常驻循环（默认 1800 秒 = 30 分钟，支持 `SIGINT/SIGTERM` 优雅退出）。
     - `--dry-run`：只计算变更计划并打印，不写任何文件。
     - `--status`：输出上次同步时间、各域文件数与最近冲突记录。
2. **Windows 自动化部署脚本与文档**：
   - `scripts/install-win-sync-task.ps1`：一键在 Windows 任务计划程序注册「登录时触发 + 每 30 分钟重复」静默任务（含卸载参数 `-Uninstall`）。
   - `docs/remote-access/win-sync-setup.md`：3 分钟上手指南（含 Cloudflare Zero Trust 后台创建 Service Token 的精确步骤、Windows 配置模板、首轮 `--dry-run` 验证命令）。

### 验收与提交
- 新增 `tests/gateway/test_sync_client.py`：拉起真实本地测试 Gateway，完整端到端模拟：
  1. 首次空 Windows 全量 Pull；
  2. Windows 离线新增/修改 → 模拟 Mac 断网（返回 offline_skipped 不报错）→ Mac 恢复后自动 Push 成功；
  3. Mac 侧修改 → Windows Pull 更新；
  4. 双端同时改同一文件 → 验证 `.win-conflict-*` 保留且双方字节零丢失；
  5. 单端删除 → 对端软删入 `.trash/`；
  6. `.sqlite` / 隐藏文件绝不同步；
  7. `--dry-run` 不修改任何磁盘文件。
- `python3 -m pytest tests/gateway/` 全绿。
- Commit：`feat(sync): add offline-first 3-way incremental sync client and Windows setup` → Push。

---

## M5：Web 端素材上传 / 成品下载 + 同步状态概览

### 目标
让手机 / 鸿蒙 Pad / 远程浏览器也能方便地把本地 PDF/文档/图片传进 Mac mini 的「素材篮」，或一键下载写作稿件/笔记，并随时查看同步健康状态。

### 实施内容
1. **后端轻量文件路由（`engine/omnidesk_engine/web_gateway.py`）**：
   - `GET /api/files/list?scope=materials|writing`：列出素材篮或写作目录文件（复用 `gateway_sync` 边界过滤）。
   - `POST /api/files/upload`：上传文件到 `materials`（base64 JSON，限制 15MB，自动去重文件名，拒绝可执行脚本扩展名 `.sh/.bat/.exe/.command/.app`）。
   - `GET /api/files/download?scope=...&path=...`：带 `Content-Disposition: attachment` 安全下载（严格白名单与防穿越）。
2. **前端集成（`desktop/web/`）**：
   - 在 `知识库` 详情页增加「下载 `.md`」按钮。
   - 在 `运行详情 ▾` 或顶栏设置抽屉内新增轻量「素材上传与同步状态」区块（支持手机/平板选文件上传到 Mac `素材篮`，并展示 5 个业务域的文件总数与最近同步/写入时间）。
   - 递增 `index.html` 静态资源版本号（`?v=20261207b`）。

### 验收与提交
- 新增 `tests/gateway/test_files_transfer.py`：测试上传、下载、禁止扩展名拦截、路径穿越拦截、15MB 超限拦截。
- `python3 -m pytest tests/gateway/` + `node --check desktop/web/app.js` + 无头浏览器验证。
- Commit：`feat(gateway,ui): add workspace file upload/download and sync overview` → Push。

---

## M6：全量回归验收、线上重启与晨间报告

### 实施内容
1. **全量测试**：运行 `python3 -m pytest tests/gateway/` 确认 100% 通过。
2. **静态与隐私终检**：
   - `node --check desktop/web/app.js`
   - HTML 无重复 ID 检查
   - 对本次全部新增提交做敏感词扫描（确保无真实域名/邮箱/IP/Token/个人数据）。
3. **重启线上服务并验活**：
   - `launchctl kickstart -k gui/$(id -u)/com.omnidesk.web-gateway`
   - 验证 `http://127.0.0.1:8787/` 响应头含 `no-store` 与最新 `?v=` 版本号，无头浏览器双视口（390×844 / 1280×800）终验通过。
4. **交付晨间报告**：
   - 生成 `docs/remote-access/overnight-report.md`，简明列出：每个里程碑（M1~M6）的 Commit Hash、测试数与通过情况、任何未完成或需用户手动做的 2 分钟收尾动作（如在 Cloudflare 后台建 Service Token、填到 Mac/Win 生产配置中）。
   - 同步精简摘要到 `STATUS.md`。
   - Commit：`docs(remote): add overnight M1-M6 completion report and status update` → Push。
