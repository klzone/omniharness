# 核心回归门禁清单

本清单只列当前源码可达、合并前必须通过的验证。引用已退役组件或已删除脚本的历史条目不再列为门禁，历史版本可在 Git 中追溯。

## 必跑门禁

| 领域 | 命令 / 脚本 | 期望 |
| --- | --- | --- |
| Rust 编译 | `cd desktop/src-tauri && PATH="$HOME/.cargo/bin:$PATH" cargo check --bins --offline` | 0 error、0 warning、EXIT=0 |
| Rust 单测 | `cd desktop/src-tauri && PATH="$HOME/.cargo/bin:$PATH" cargo test --lib --offline -- --test-threads=1` | 全绿 |
| 前端类型与构建 | `cd desktop && npm run build` | EXIT=0 |
| 前端单测 | `cd desktop && npm run test` | 全绿 |
| 桌面 Python 门禁（CI） | `cd tests/verification/desktop && python3 verify_reading_004_formats.py && python3 verify_reading_entity_2043.py && python3 verify_hardening_2043.py` | 全部通过；硬化门禁 135/135 |
| Engine 单测 | `PYTHONPATH=engine python3 -m unittest discover -s tests/engine -p 'test_*.py'` | 全绿 |
| Engine Adapter 单测 | `PYTHONPATH=engine python3 -m unittest discover -s tests/verification/engine-interface/adapter -p 'test_*_unit.py'` | 全绿 |
| 习惯回归 | `python3 tests/verification/desktop/run_habit_regression.py` | 全绿 |
| Gateway | `PYTHONPATH=engine <python-with-pytest> -m pytest tests/gateway -q` | 全绿；环境需安装 pytest |

说明：

- CI 的 `release.yml` test job 固定运行三个桌面 Python 门禁脚本；其余为合并前本地必跑回归。
- Python 统一使用 3.10+。本机命令环境可使用 `/opt/homebrew/bin/python3.13`；若该解释器没有 pytest，Gateway 测试需换用装有 pytest 的 Python 环境。

## 命令基线辅助

- `tests/verification/desktop/export_commands_2043.py` 从源码导出当前 `#[tauri::command]` 集合与 `generate_handler!` 注册集合；`--write <path>` 可生成或刷新命令基线。
- 当前两集合一致（277 个命令 / 277 个注册）。`verify_hardening_2043.py` 在本地 `tests/verification/desktop/evidence/od-harden-2043/commands-baseline.json` 存在时逐项比对；evidence 目录属于不入 Git 的本地证据。

## 阶段 2B 收口记录

- 已退役旧阶段静态核对脚本 `verify_security_phase2.py`、`verify_security_phase3.py`、`verify_security_phase4.py`；仍适用于存活代码的安全断言已合入 `verify_hardening_2043.py`。
- 已清理 `tests/verification/phase1/`、`tests/verification/phase-worklog/`、`tests/verification/engine-interface/probes/` 与失效桌面脚本。
- 验证脚本安全不变量涵盖统一红线/隐私闸门、AI 无定稿/归档/导出/审核写通道、未确认素材拦截、导出无网络与本地回执、归档仅 Markdown、宿主授权与命令注册一致性。
