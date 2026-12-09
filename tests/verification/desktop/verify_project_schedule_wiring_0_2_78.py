#!/usr/bin/env python3
"""0.2.78 T4：项目编辑与排期锁定/调整/取消的 UI 接线静态验收。

证据等级：静态源码断言。不启动窗口、不调用宿主、不读写用户数据。
"""

from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
SRC = REPO / "desktop" / "src"
PROJECT = SRC / "shell" / "ProjectMaintenance.tsx"
TASK = SRC / "shell" / "TaskManager.tsx"
API = SRC / "api.ts"

CASES: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CASES.append((name, bool(ok), detail))


def main() -> int:
    project = PROJECT.read_text(encoding="utf-8")
    task = TASK.read_text(encoding="utf-8")
    api = API.read_text(encoding="utf-8")

    check("project_edit_entry", 'data-project-edit=""' in project and "openEditProject" in project)
    check("project_update_call", "shell.projectUpdate(" in project)
    check("project_edit_dialog", 'data-project-dialog="edit"' in project and 'data-project-edit-save=""' in project)
    check("project_edit_fields", all(field in project for field in (
        "data-project-edit-name", "editName", "editGoal", "editStatus", "editStart", "editEnd",
    )))

    check("schedule_lock_ui", "shell.scheduleLock(" in task and "data-schedule-lock" in task)
    check("schedule_adjust_ui", "shell.scheduleAdjust(" in task and "data-schedule-adjust" in task)
    check("schedule_cancel_ui", "shell.scheduleCancel(" in task and "data-schedule-cancel" in task)
    check("schedule_adjust_dialog", 'data-schedule-adjust-dialog=""' in task and "adjustReason" in task)
    check("schedule_cancel_confirm", 'testId="schedule-cancel-confirm"' in task)
    check("schedule_locked_badge", "data-schedule-locked" in task)

    check("api_project_update", "projectUpdate(id: string" in api)
    check("api_schedule_lock", "scheduleLock(id: string)" in api)
    check("api_schedule_adjust", "scheduleAdjust(" in api)
    check("api_schedule_cancel", "scheduleCancel(id: string" in api)

    failed = [c for c in CASES if not c[1]]
    for name, ok, detail in CASES:
        print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    print(f"cases={len(CASES)} failures={len(failed)}")
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())

