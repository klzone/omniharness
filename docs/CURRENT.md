# 当前状态

> 会话开始先读这一页，保持在 80 行以内。每完成一个阶段、切换主任务或未提交文件清单变化时更新。
> 最后更新：2026-12-14

## 版本与阶段

- 当前版本：`VERSION` = 0.2.86。
- 0.2.86 已整理工作记录右栏入口、写作台死代码、Python 死导入与数据落点文档，待发布验证。
- 0.2.85 写作台改版与多模板导出已发布（`429888d3b5`）。
- 0.2.84 写作流程 Phase 1（Gemini 协作）已发布（`065ef9086f` 起）。
- 2026-12-14 完成数据落点整理，权威说明见 `docs/OmniDesk-Storage-Map.md`。

## 正在做的事

- 首页搜索扩展到本地知识库与库文档（未发布）：`TopNav` 结果浮层、`knowledge_vault_search`、知识库定位事件与 `globalSearch.ts` 纯函数。
- 版本仍为 0.2.86；本轮改动未提交，文件以 `git status --short` 为准。

## 数据落点速查

- 业务过程：`~/OmniDesk/work/`（工作记录、任务、项目、素材篮、写作、复盘、摘要、风格卡）。
- 知识资产：`~/OmniDesk/库/`（inbox、raw、知识库、governance）。桌面知识库根是 `库`；远程 Gateway 的 `paths.knowledge_root` 是 `库/知识库`，只覆盖知识卡与原文。
- 交付成果：`~/OmniDesk/workspace/artifacts/`，按主题一个目录；`staging/kb/` 是系统目录。写作定稿正文不自动复制到这里。
- 写作定稿：正文在 `work/写作/<writing_id>/`，导出在 `app/exports/写作/<writing_id>/`，归档在 `库/报告/`。
- 阅读数据：`~/OmniDesk/reading/`；运行数据：`~/OmniDesk/app/` 与 `~/OmniDesk/runtime/`。

## 最近完成

- 0.2.86：工作记录右栏入口移除、写作台死代码与 Python 死导入清理、数据落点地图、Release v0.2.86 已发布。
- 0.2.85：写作台改版、多模板导出、macOS WebKit 杂志 PDF、自由写作。
- 0.2.83：CodeGraph 循环依赖清零；0.2.82：写作删除交互修复；0.2.81：前端/Rust 结构优化四批。
- 2026-12-12 至 12-13：失效历史测试脚本清理、过期证据归档、L-09 退役。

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
