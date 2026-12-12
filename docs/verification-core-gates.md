# 核心回归门禁清单（0.2.78）

本清单只列发布前必须通过、且当前源码可达的验证脚本。历史里程碑脚本若引用已退役组件，不再作为门禁。

## 必跑门禁

| 领域 | 命令 / 脚本 | 期望 |
| --- | --- | --- |
| Rust 编译 | `cd desktop/src-tauri && cargo check --bins --offline` | 0 warnings，EXIT=0 |
| Rust 单测 | `cd desktop/src-tauri && cargo test --lib --offline -- --test-threads=1` | 全绿 |
| 前端类型 | `cd desktop && npx tsc --noEmit` | EXIT=0 |
| 前端单测 | `cd desktop && npm run test` | 全绿 |
| 前端构建 | `cd desktop && npm run build` | EXIT=0 |
| Gateway | `PYTHONPATH=engine python3 -m pytest tests/gateway -q` | 全绿 |
| 命令基线/硬化 | `tests/verification/desktop/verify_hardening_2043.py` | 77/77 |
| 安全边界 | `tests/verification/desktop/verify_security_phase4.py` | 43/43 |
| 项目与排期 | `verify_project_601.py`、`verify_project_602.py` | 全绿 |
| 项目编辑/排期动作接线 | `verify_project_schedule_wiring_0_2_78.py` | 14/14 |
| 知识库 S5 | `verify_knowledge_s5.py` | 全绿 |
| 文案写作（桌面） | `verify_writing_094.py`、`verify_writing_ui_610.py`、`verify_writing_editor_611.py`、`verify_writing_review_612.py`、`verify_writing_store_601.py`、`verify_writing_archive_614.py`、`verify_writing_export_613.py` | 全绿 |
| 文案写作（移动 Web） | `verify_writing_mobile_900.py` | 32/32 |

## 0.2.80 历史测试脚本与证据清零

- 清理 `tests/verification/desktop/` 下 180 个一次性历史里程碑 `.py` 脚本、8 个过时快照/辅助文件与 `od-sys-703/` 输出目录；保留全部 **25 个**核心门禁脚本（24 个可执行门禁 + `export_commands_2043.py` 辅助模块），实跑 **24/24（100%）通过**。
- 清理 `tests/verification/desktop/evidence/` 下历史阶段过程快照，保留 CI 强依赖的 `od-harden-2043/commands-baseline.json`（333 命令基线）。
- 同步退役 `scripts/build-portable-package.sh`（台账 L-09）。所有历史文件均保留在 Git 历史中可随时追溯。

## 0.2.78 清理的历史脚本

以下脚本只验证已删除的 `ProjectBoard.tsx`、`projectGantt.ts/test`、`KnowledgeReviewCenter.tsx` 或更早的 `KnowledgeDashboard.tsx`，已从工作树移除，历史版本仍可在 Git 中追溯：

- `verify_project_098.py`、`verify_project_102.py`、`verify_project_ui_512.py/.json`
- `verify_knowledge_hub_ui_s3.py`、`verify_knowledge_quality_s4.py`
- `verify_ui_beautify_v1.py`、`verify_ui_801.py`

`verify_security_phase3.py`、`verify_weekly_091.py`、`verify_weekly_092.py` 保留，但已移除对退役组件的断言，改指当前 `TaskQuadrantBoard`。
