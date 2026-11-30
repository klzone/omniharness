# 文案写作分页 UI 重构改动总结（供 Codex 审计）

- **日期**：2026-11-30
- **基线版本**：OmniDesk `0.2.73`（`HEAD` 基于 `d19a94bc9b`）
- **目标**：
  1. **默认专注写作**：文案写作页进入稿件后，左侧「目录大纲」与右侧「本章资料（AI 助手）」默认收起，仅居中展示宽幅写作纸面，边缘保留轻触式竖向展开把手，按需点击展开/收起。
  2. **视觉对齐项目跟进页（`OD-UI-900` 极简新拟物）**：统一采用暖羊皮纸底材（`#f2e9d8` / `#f3ebdb` / `#faf3e5`）、20px 雕塑感面板圆角（`--od-neu-raise-2`）、28px 凹陷圆形图标井（`.wd-rail-ic`，同源 `.pj-panel-ic`）、陶土红激活态（`#a24e2c`）、状态圆点与凹槽进度条，并补齐控件按压态（`:active` 切 `--od-neu-inset-1`）。

---

## 一、改动文件清单

| 文件 | 变更统计 | 核心改动 |
| :--- | :--- | :--- |
| `desktop/src/shell/WritingDesk.tsx` | `+4 / -2` | 左右栏默认改为收起态；修复审校模式下右栏被误折叠的边界 |
| `desktop/src/shell/WritingCanvas.tsx` | `+115 / -56` | `OutlineRail` 收起态改为竖向「目录」把手；展开态改为凹陷圆形图标井 + 状态圆点 + 底部章节进度凹槽 |
| `desktop/src/shell/WritingAssistantRail.tsx` | `+48 / -12` | `WritingAssistantRail` 收起态改为竖向「资料」把手；展开态页头改为凹陷圆形图标井 + 「本章资料」 |
| `desktop/src/theme.css` | `+338 / -130` | 对齐 `OD-UI-900` 面板/胶囊/把手/状态点/进度条/按压态样式，并修复 `<=1180px` 折叠态列宽 |

> 说明：仅修改上述 4 个前端 UI 文件；未改动任何 Rust 宿主命令、数据存储格式、模型路由或 `runtime/`。

---

## 二、逐文件详细改动

### 1. `desktop/src/shell/WritingDesk.tsx`
- **默认收起左右栏**（约 L1739–1742）：
  - `outlineCollapsed` 初始值由 `false` 改为 `true`。
  - `assistantCollapsed` 初始值由 `false` 改为 `true`。
  - 既有自动展开入口未破坏：`Cmd/Ctrl+K`（L2124）及研究/助手触发回调（L2894、L2906）仍会调用 `setAssistantCollapsed(false)` 自动展开右栏。
- **审校模式边界保护**（约 L3753–3758）：
  - `.wd-canvas-shell` 类名条件由 `assistantCollapsed ? " is-assistant-collapsed" : ""` 改为 `viewMode !== "review" && assistantCollapsed ? " is-assistant-collapsed" : ""`。
  - 原因：当右侧切换为 `WritingReviewWorkspace`（审校模式）时，避免因 `assistantCollapsed` 默认为 `true` 而将审校工作区误压窄为 52px。

### 2. `desktop/src/shell/WritingCanvas.tsx`
- **`OutlineRail` 收起态重构**（约 L571–600）：
  - 收起时渲染 `.wd-rail-handle` 竖向胶囊把手按钮（内含目录 SVG 图标 + 竖排文字 `目录`）。
  - 保留原有自动化与可访问性属性：`data-writing-outline-rail=""`、`data-writing-outline-toggle=""`、`aria-expanded={false}`、`title="展开目录大纲"`。
- **`OutlineRail` 展开态升级**（约 L601–685）：
  - 页头增加 28px 凹陷圆形图标井 `.wd-rail-ic`，标题改为 `目录大纲`，右侧为圆形收起钮（`‹`）。
  - 章节行左侧以 `.wd-outline-dot` 状态圆点（`is-active` 陶土红光晕、`is-done` 深墨、`is-draft` 陶土草稿、`is-empty` 空心环）替代数字编号，保留章节名截断与字数元信息。
  - 底部新增章节确认进度凹槽（`.wd-outline-progress-track` / `.wd-outline-progress-fill` + `confirmedCount/sectionCount 章`）与「版本记录」入口（保留 `data-writing-outline-versions=""`）。

### 3. `desktop/src/shell/WritingAssistantRail.tsx`
- **`WritingAssistantRail` 收起态重构**（约 L1043–1065）：
  - 收起时在 `.wd-assist-head.is-collapsed` 内渲染 `.wd-rail-handle` 竖向胶囊把手按钮（内含星标 SVG 图标 + 竖排文字 `资料`）。
  - 保留原有属性：`data-writing-assistant-rail=""`、`data-writing-assistant-toggle=""`、`aria-expanded={false}`、`title="展开本章资料与助手"`。
- **`WritingAssistantRail` 展开态页头升级**（约 L1066–1092）：
  - 增加 28px 凹陷圆形图标井 `.wd-rail-ic`，标题改为 `本章资料`（原有「对话 / 资料 / 研究 / 审校」四页签及全部功能逻辑完全保留），右侧为圆形收起钮（`›`）。

### 4. `desktop/src/theme.css`
- **页头与控件对齐 `pj-*` 触感**：
  - `.wd-canvas-top` 去掉生硬底边线；`.wd-canvas-back`、`.wd-canvas-stage`、`.wd-canvas-focus-btn` 统一为 `999px` 轻凸暖羊皮纸胶囊，补齐 `:hover`（`--od-neu-raise-2`）与 `:active`（`--od-neu-inset-1`）物理按压反馈。
  - `.wd-mode-switch`（写作/审校）激活态 `.is-active` 改为陶土红实心背景（`var(--od-neu-accent)`）+ 白字，对齐项目跟进页 `.pj-chip[aria-pressed="true"]`。
- **三栏雕塑面板与居中纸面**：
  - `.wd-canvas-paper`、`.wd-canvas-outline`、`.wd-assist-rail`、`.wd-review-workspace` 统一为 `border: 0; border-radius: 20px; box-shadow: var(--od-neu-raise-2);`（纸面叠加顶部 1px 受光内高光）。
  - 双栏同时收起时，`.wd-canvas-shell.is-outline-collapsed.is-assistant-collapsed .wd-canvas-main-inner` 放宽至 `max-width: 840px`，让居中写作纸面更舒展。
  - `.wd-canvas-statusbar` 居中去边框，降低底部视觉干扰。
- **浮动竖向收缩把手与响应式修复**：
  - `.wd-canvas-outline.is-collapsed` 与 `.wd-assist-rail.is-collapsed` 改为顶部浮动 44px 圆角胶囊把手（`align-self: start; height: auto; border-radius: 999px;`），不再占满整列高度。
  - 修复 `@media (max-width: 1180px)` 下 `.wd-canvas-shell.is-outline-collapsed` 此前被强行写死 `224px` 的问题，改为 `52px minmax(0, 1fr)`。

---

## 三、验证记录

| 检查项 | 实际运行命令 | 结果 |
| :--- | :--- | :--- |
| TypeScript 类型检查 + Vite 生产构建 | `cd desktop && npx tsc --noEmit && npm run build` | **通过**（退出码 `0`，395 modules transformed，built in 15.45s） |
| 改动范围核查 | `git status --short && git diff --stat desktop/src/` | 仅 4 个预期文件（`WritingDesk.tsx`、`WritingCanvas.tsx`、`WritingAssistantRail.tsx`、`theme.css`） |

### 未验证事项（请审计 / 实测关注）
- 尚未启动 Tauri 真实桌面窗口做目视截图、滚动条/阴影裁切检查以及选区工具条在双栏展开/收起切换后的定位实测。
- 尚未运行仓库内可能存在的端到端 Playwright / UI 回归脚本（如有依赖默认展开大纲或默认展开助手栏的断言，请结合默认收起的新需求评估是否需同步更新测试断言）。

---

## 四、给 Codex 的重点审计建议

1. **交互回归点**：核查 `WritingDesk.tsx` 中所有会打开/聚焦右侧助手或左侧大纲的触发路径，确认在 `outlineCollapsed === true` / `assistantCollapsed === true` 初始态下均可正常触达。
2. **审校模式与专注模式切换**：验证「写作 ↔ 审校」切换以及 `Cmd+Shift+F` 专注模式进出时，`.wd-canvas-shell` 网格列宽与左右把手显隐无错位。
3. **窄屏响应式（`<=1320px` / `<=1180px` / `<=980px`）**：核查 `theme.css` 中各媒体查询优先级，确认 1180px 以下隐藏 `.wd-assist-rail` 时不会留下空白列或遮挡。
4. **可访问性与焦点环**：核查 `.wd-rail-handle`、`.wd-canvas-rail-toggle`、`.wd-mode-switch-btn` 的键盘焦点可见性与 `aria-expanded` 状态一致性。

---

## 五、Codex 审计结论（2026-12-01）

### 通过项
- 默认收起与自动展开链路成立：`Cmd/Ctrl+K`、专题研究入口仍会先展开右栏；审校模式不再套用 `is-assistant-collapsed`，第三列保持 360px 给审校工作区。
- 1180px 断点修正有效：官方列宽从写死的 224px 改为折叠把手列 52px；980px 以下仍回到单列。
- 折叠把手具备 `aria-expanded`、`title` 与 `focus-visible` 焦点环，键盘可触达；按钮仍在原 `data-writing-*` 锚点上，自动化入口未断。
- TypeScript 类型检查与生产构建通过，改动范围与文档一致。

### 修正项（已落地）
1. 20px 面板圆角违反 OD-WT-821 四档圆角体系（卡片/侧栏/纸面为 12px），并触发 `writing_radius_no_large_frame`。已把 `.wd-canvas-outline`、`.wd-assist-rail`、`.wd-canvas-paper`、`.wd-review-workspace` 恢复 12px，面板阴影与去边框保留。
2. 阶段指示改 999px 胶囊后与 8px 单行/按钮档不符，已恢复 8px。
3. 目录状态点改名后 `verify_writing_ui_610` 的断言失效；按新语义更新断言为 `wd-outline-dot`（仍校验画布与主题两侧都有状态点），断言强度不变。
4. 草稿状态圆点与条目右侧 `wd-canvas-draft-dot` 表达同一条件，出现双红点；删除右侧小点，保留状态圆点与悬停说明。
5. 目录项移除序号后无法与正文章节号对照；恢复 `01..` 序号列（18px 宽，单色等宽），状态圆点保留。

### 复核
- `npx tsc --noEmit` 0；`npm run test` 150/150；`npm run build` 通过；`verify_writing_094` 153/153；`verify_writing_ui_610` 44/44；`verify_writing_editor_611` 28/28；`verify_writing_review_612` 41/41；`verify_writing_store_601` 25/25；`verify_writing_archive_614` 23/23；`verify_hardening_2043` 77/77。
- 用 headless Chrome + 真实 `theme.css` 渲染 1180/1280/1440 三档静态预览：折叠把手为 44px 顶部浮胶囊、双栏收起时纸面居中、展开态目录序号/状态点/进度条与右栏页签正常。

### 仍未验证
- 真实 Tauri 窗口中 Cmd+K 展开后的焦点落点、选区工具条在双栏切换后的实时定位，需要用户实机确认。
