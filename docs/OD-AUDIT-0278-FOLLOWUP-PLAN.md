# OmniDesk 0.2.77 审计后续任务规划（Codex 执行任务书）

- **基线提交**：`13eaed5726`（本地 `main`，领先 `origin/main` 9 个原子提交，均未推送）
- **参考文档**：
  - [docs/AUDIT_REPORT_0.2.77.md](AUDIT_REPORT_0.2.77.md)（全仓技术审计报告）
  - [docs/PROJECT_ASSET_LEDGER.md](PROJECT_ASSET_LEDGER.md)（六张持续维护资产台账）
  - [docs/OD-WT-900-WRITING-STUDIO-REDESIGN.md](OD-WT-900-WRITING-STUDIO-REDESIGN.md)（文案写作「书房与共创态」体验重构专项任务书）
- **执行方式**：严格遵循 `AGENTS.md`（主 Agent 统筹 + `OpenDesign/deepseek-v4.1-flash-eco` 高思考执行；分阶段、分批次独立提交，每批可回滚）。
- **硬边界（不可违反）**：
  1. 绝不修改 `runtime/` 下 DSH Runtime 核心代码。
  2. 绝不触碰用户实机数据（`~/OmniDesk/`、`用户成果/` 等）；所有测试只使用 `/tmp` 隔离根与合成数据。
  3. 严禁凭文件名删文件，每次删除必须先做全仓引用核查并记录证据。
  4. 每次改动同步更新 [docs/PROJECT_ASSET_LEDGER.md](PROJECT_ASSET_LEDGER.md)、`STATUS.md` 与 `REVIEW.md`，区分文件事实、脚本测试与未验证项。
  5. 未经用户确认，**不强制推送、不打标签、不在未改版本号时误发 Release**。

---

## 阶段一：收口清理与 `v0.2.78` 发版准备（优先级 P0 · 预计 1 小时 · 低风险）

### 目标
清理 Syncthing 方案遗留的最后一个未接线模块、实现 Rust 二进制 0 编译告警，并形成可直接推送触发 CI 打包的干净 `v0.2.78` 版本。

### 关键任务
1. **T1 · 移除 `knowledge_watcher.py` 与其单测**
   - 前置核查：全仓 `rg "knowledge_watcher"` 确认 0 生产调用（仅 `engine/omnidesk_engine/tests/test_knowledge_watcher.py` 与文档引用）。
   - 删除：`engine/omnidesk_engine/knowledge_watcher.py`、`engine/omnidesk_engine/tests/test_knowledge_watcher.py`（若 `engine/omnidesk_engine/tests/` 仅剩空 `__init__.py`，一并清理）。
   - 同步更新 `docs/PROJECT_ASSET_LEDGER.md`（移除模块表与 L-05 遗留项）。
2. **T2 · 清零 Rust 二进制编译剩余 4 条 `dead_code` 告警**
   - 核查并按实际调用范围加 `#[cfg(test)]` 或 `#[cfg(windows)]`：
     - `desktop/src-tauri/src/lib.rs:4387` (`writing_section_confirm_impl`)
     - `desktop/src-tauri/src/lib.rs:4853` (`writing_review_apply_finding_impl`)
     - `desktop/src-tauri/src/platform.rs:430` (`node_major`)
     - `desktop/src-tauri/src/platform.rs:631` (`windows_opener_argv`)
   - 严禁改变任何生产函数行为或 Tauri 命令签名。
3. **T3 · `0.2.78` 发版收口与推送**
   - 同步版本号 `0.2.77 → 0.2.78`：`VERSION`、`desktop/package.json`、`desktop/src-tauri/tauri.conf.json`、`README.md`，并在 `CHANGELOG.md` 补充 `0.2.78` 条目（涵盖 0.2.77 审计清理、路径脱敏、`ConsolidationRunner` 全局挂载、Gateway 写路径红线闸门、移除 Syncthing 脚本、前端懒加载主包 -37.3%、Rust 编译 0 告警）。
   - 全量回归通过且路径/敏感词扫描清零后，推送 `origin main` 触发 `.github/workflows/release.yml` 自动构建 macOS universal `.dmg`、Windows `.exe` 与 `SHA256SUMS.txt`。
   - 提醒用户在本机执行 `bash scripts/gateway.sh restart` 使 Gateway 红线闸门立即生效。

### 阶段一验收标准
- `cd desktop/src-tauri && cargo check --bins --offline` 输出 **0 warnings**，EXIT=0。
- `cd desktop/src-tauri && cargo test --lib --offline -- --test-threads=1` 全绿（1559+ passed / 0 failed）。
- `cd desktop && npx tsc --noEmit && npm run test && npm run build` 全绿（208 passed）。
- `PYTHONPATH=engine python3 -m pytest tests/gateway -q` 全绿（198 passed）。
- `verify_hardening_2043.py`（77/77）与 `verify_security_phase4.py`（43/43）全绿。
- 全仓敏感词与个人路径扫描命中 0；`git status --porcelain runtime/` 为空。

---

## 阶段二：文案写作「书房与共创态」体验重构（OD-WT-900 · 优先级 P0/P1 · 预计 1–2 天 · 中低风险）

### 目标
解决用户实测「打开文案写作即失去创作欲」的体验根因，将写作页从「公文审批流水线入口」重构为「灵感对话起手 + 左稿纸右搭档共创 + 轻写作/严肃材料双模式分流」的书房体验，**不重写 Rust 后端、100% 保留严肃材料能力**。

### 关键任务（完整设计规范与分批细节见 [OD-WT-900-WRITING-STUDIO-REDESIGN.md](OD-WT-900-WRITING-STUDIO-REDESIGN.md)）
1. **W1 · 书房入口重构**：三张流程卡片 → 顶部灵感大输入框（回车直接建稿并带入右栏开聊）+ 轻次入口 + 底部最近作品书架卡（首句摘录+字数+时间，隐藏工程状态词）。
2. **W2 · 共创双栏默认态与「一键落纸」**：空稿/起草期右栏 AI 助手默认展开（把手改名「AI 助手」）；搭档消息增加「↙ 铺入画布 / 插入末尾 / 替换选中段」；划词工具条增加「问搭档」。
3. **W3 · 轻写作 / 严肃材料双模式分流**：轻写作模式隐藏早期流程条与状态徽标，连续流畅编辑；严肃材料模式保留素材包、引文溯源、事实核验、十维审校与风格三层卡，随时可无损切换。
4. **W4 · 写作助手流式输出**：复用 `HomeChat.tsx` 事件流消费逻辑，把 `WritingAssistantRail.tsx` 从轮询批处理升级为逐字流式输出。

### 阶段二验收标准
- `tsc --noEmit` / `npm run test` / `npm run build` 全绿（`WritingDesk` 维持 `React.lazy` 独立分包）；全部 `verify_writing_*`、`verify_hardening_2043`、`verify_security_phase4` 全绿；`cargo test --lib --offline` 全绿。

---

## 阶段三：尾部功能接线与退役组件/脚本收口（优先级 P1 · 预计 1 天 · 中低风险）

### 目标
补齐后端已就绪但桌面前端缺少按钮的两项高频管理能力，并彻底清理已退役组件与失效历史验证脚本，消除资产台账 L-01/L-02/L-07/L-08 债务。

### 关键任务
1. **T4 · 补齐后端已有命令的桌面 UI 接线**（动工前按 `AGENTS.md` 用 `screenshots-design-inspiration` MCP 检索 2–3 个参考布局；MCP 不可用如实记录）
   - **项目编辑**：在 `desktop/src/shell/ProjectMaintenance.tsx` 接入既有 `shell.projectUpdate`（修改项目名称/说明/状态），复用现有表单与暖纸新拟物样式，不改后端 `project_store.rs` 存储格式。
   - **排期控制**：在 `desktop/src/shell/TaskManager.tsx` 既有排期区块接入 `shell.scheduleLock`、`shell.scheduleAdjust`、`shell.scheduleCancel`（二次确认走 `ConfirmDialog`），不改排期算法与右侧四张统计卡口径。
2. **T5 · 退役遗留组件与整理历史验证脚本**
   - 先审阅并分类 `tests/verification/desktop/` 中依赖已删 `KnowledgeDashboard.tsx` 的失效脚本（如 `verify_knowledge_hub_ui_s3.py`），形成「核心回归门禁清单」文档并清理或修复明确过时脚本。
   - 更新 `tests/verification/desktop/verify_project_602.py`（移除对 `ProjectBoard.tsx` 存在的历史断言）与 `verify_knowledge_s5.py`（移除对 `KnowledgeReviewCenter.tsx` 的旧引用），随后分批删除：
     - `desktop/src/shell/ProjectBoard.tsx`（1,468 行）+ `desktop/src/projectGantt.ts`（279 行）+ `desktop/src/projectGantt.test.mjs`
     - `desktop/src/shell/KnowledgeReviewCenter.tsx`（582 行）
   - 同步更新 `docs/PROJECT_ASSET_LEDGER.md` 遗留台账。

### 阶段三验收标准
- 项目编辑与排期锁定/调整/取消均补齐前端单测或专项验证断言；`tsc`/`npm test`/`npm build`/`cargo test` 全绿。
- `verify_project_601.py`、`verify_project_602.py`、`verify_knowledge_s5.py`、`verify_hardening_2043.py`、`verify_security_phase4.py` 全部通过。
- 前端可达性图无新增孤立死文件。

---

## 阶段四：核心大文件渐进模块化重构（优先级 P2 · 预计 2–3 天 · 中风险）

### 目标
降低核心超大文件的 AI/人工维护成本，严禁一次性大规模重写，严格分领域小步提交。

### 关键任务
1. **T6 · 续做 `PLANS.md` T14：拆分 `desktop/src-tauri/src/lib.rs`（当前 17,569 行 / 305 命令）**
   - 拆出目标：`desktop/src-tauri/src/commands/{tasks,worklog,knowledge,writing,settings,engine}.rs`（每次 PR/提交**只迁 1 个领域**）。
   - 铁律：只做机械搬移，不改命令名、参数名、返回值与业务逻辑；前端 `invoke` 零改动。
   - 每迁完 1 个领域立即运行：`verify_hardening_2043.py`（断言 333 命令名与基线 100% 一致）+ `cargo test --lib --offline -- --test-threads=1` + `cargo check --bins --offline`。
2. **T7 · 按子面板按需拆分超大前端组件**
   - `desktop/src/SettingsPanel.tsx`（5,995 行）→ 拆出独立 Tab 子组件（模型/资产/分类/规则/能力/知识库/权限/诊断/引擎）。
   - `desktop/src/shell/HomeChat.tsx`（5,323 行）与 `desktop/src/shell/WritingDesk.tsx`（3,994 行）→ 仅在明确受益处提取独立子面板与纯逻辑 hook。
   - 铁律：严守 `GOALS.md` 已确认 UI 基线，不改变视觉样式、布局与 `data-*` 测试锚点。

### 阶段四验收标准
- `lib.rs` 行数显著收敛（目标 < 3,000 行），命令集合与基线 100% 逐项一致。
- 每批独立提交后全量 Rust/TS/Python/18 组专项验证脚本 100% 通过。

---

## 阶段五：个人生产级最终实机验收（优先级 P1，需用户参与与真实模型额度）

### 目标
补齐本轮自动化审计无法覆盖的真实交互、真实大模型质量与跨平台实机缺口，完成个人自用生产级闭环。

### 关键任务
1. **T8 · 实机与真实模型走查清单**
   - **macOS 真实窗口**：启动 `0.2.78` 安装包，实测首页对话→工作记录→任务四象限/甘特→写作三栏画布+PDF 导出→知识库四视图→健脑室→设置页与写作台懒加载切换；核对 `ConsolidationRunner` 在非项目页停留时的定时触发。
   - **真实模型评测**：在授权额度内跑通 `tests/golden_tasks` 代表性样例（含工具调用、脱敏与流式还原），记录真实输出质量与耗时。
   - **Windows 实机**：验证 NSIS 安装、进程单实例与「接管数据根」、`scripts/omnidesk_sync.py` + `install-win-sync-task.ps1` 同步任务。
   - **公网远程通道**：验证 Cloudflare Tunnel + Access JWT 登录、移动端新建随记/任务/知识库触发红线闸门拦截、交付物下载。
   - 全部实测结论与残留限制如实记入 `REVIEW.md`。

---

## 明确暂缓项（非个人自用阶段范围，条件触发再立项）

以下事项属于「对外分发 / 商业多用户生产级」门槛，**本轮规划不提前实施**：
- Apple Developer 代码签名公证与 Windows 商业证书签名
- 应用内自动更新通道与崩溃遥测上报
- 多端并发 409 冲突可视化 Diff 合并 UI
- 34 个早期离线试点 `api.ts` / 宿主遗留命令的破坏性下线（留待 `v0.3.0` 大版本统一刷新命令基线）
