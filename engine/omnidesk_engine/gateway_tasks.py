"""任务管理远程只读层（Phase 3 后增量，Step 10）。

复用 desktop/src-tauri/src/task_store.rs 的存储格式：
  * 每条任务一个 Markdown 文件：<work_root>/任务/<task_id>.md；
  * schema omnidesk.task.v1；frontmatter 固定字段（id/title/state/created_at/
    updated_at/source_record_id/category/due_date/importance/due_kind/
    depends_on/estimated_minutes/parent_id/quadrant_override/project_id 等）；
  * 正文含 ## 进展 / ## 状态历史 / ## 优先级调整 分区；
  * 纯只读：列表、四象限派生、详情（含状态历史与进展原文）。

象限派生规则（与桌面 quadrant 派生一致）：importance（高/中/低）× due_date
（有日期且未过期 → 紧急；无日期或已过期 → 按状态）。状态修改不走本层
（写入统一由桌面宿主/中央 Engine 处理）。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Optional

TASKS_DIR = "任务"
TASK_SCHEMA = "omnidesk.task.v1"

_ID_RE = re.compile(r"^t-[0-9]{10}-[0-9]+-[0-9]+$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_STATES = {"待确认", "待开始", "进行中", "已完成", "已取消", "已搁置"}
_IMPORTANCE = {"高", "中", "低", "待评估"}


class TaskStoreError(Exception):
    """任务不存在或文件不合法。"""


def _split_frontmatter(raw: str) -> tuple[str, str]:
    text = raw.lstrip("\ufeff")
    if not text.startswith("---\n"):
        raise TaskStoreError("缺少 frontmatter 起始围栏")
    end = text.find("\n---\n", 4)
    if end < 0:
        raise TaskStoreError("frontmatter 没有闭合围栏")
    front = text[4:end]
    body = text[end + 5:]
    if body.startswith("\n"):
        body = body[1:]
    return front, body.rstrip("\n")


def _parse_scalar(value: str) -> Any:
    value = value.strip()
    if value == "null":
        return None
    if value == "[]":
        return []
    if value.startswith("'") and value.endswith("'") and len(value) >= 2:
        return value[1:-1]
    if value.startswith('"') and value.endswith('"') and len(value) >= 2:
        return json.loads(value)
    if value in ("true", "false"):
        return value == "true"
    return value


def parse_task(raw: str) -> dict:
    front_raw, body = _split_frontmatter(raw)
    fields: dict = {}
    current_list: Optional[list] = None
    for line in front_raw.split("\n"):
        if not line.strip():
            continue
        if line.startswith("  - ") and current_list is not None:
            current_list.append(_parse_scalar(line[4:]))
            continue
        key, sep, value = line.partition(":")
        if not sep:
            continue
        key = key.strip()
        value = value.strip()
        if value == "":
            current_list = []
            fields[key] = current_list
            continue
        parsed = _parse_scalar(value)
        if isinstance(parsed, list):
            current_list = parsed
        else:
            current_list = None
        fields[key] = parsed
    task = dict(fields)
    # 正文分区：## 进展 / ## 状态历史 / ## 优先级调整
    sections: dict = {"progress": "", "history": [], "adjustments": []}
    current_section = ""
    history_lines = []
    for line in body.split("\n"):
        if line.startswith("## "):
            name = line[3:].strip()
            if name == "状态历史":
                current_section = "history"
            elif name == "优先级调整":
                current_section = "adjustments"
            elif name == "进展":
                current_section = "progress"
            else:
                current_section = ""
            continue
        if current_section == "history" and line.strip().startswith("- "):
            history_lines.append(line.strip()[2:])
        elif current_section == "progress":
            sections["progress"] += line + "\n"
    sections["history"] = history_lines
    sections["progress"] = sections["progress"].strip("\n")
    task["progress_text"] = sections["progress"]
    task["history"] = sections["history"]
    return task


def _validate(task: dict) -> None:
    schema = task.get("schema")
    if schema is not None and schema != TASK_SCHEMA:
        raise TaskStoreError("任务 schema 不认识：" + str(schema))
    if not isinstance(task.get("id"), str) or not _ID_RE.match(task["id"]):
        raise TaskStoreError("任务 id 形状不合法")
    if not task.get("title"):
        raise TaskStoreError("任务标题为空")
    if task.get("state") not in _STATES:
        raise TaskStoreError("任务状态不认识：" + str(task.get("state")))
    due = task.get("due_date")
    if due is not None and not (isinstance(due, str) and _DATE_RE.match(due)):
        raise TaskStoreError("截止日期形状不正确")
    imp = task.get("importance")
    if imp is not None and imp not in _IMPORTANCE:
        raise TaskStoreError("重要性不认识：" + str(imp))


def _workdays_between(from_date: str, to_date: str) -> int:
    """工作日数（对齐 priority_rules.rs workdays_between：跳过周末，含起止规则一致）。"""
    import datetime
    try:
        start = datetime.date.fromisoformat(from_date)
        end = datetime.date.fromisoformat(to_date)
    except ValueError:
        return 0
    if end <= start:
        return 0
    count = 0
    for i in range(1, (end - start).days + 1):
        day = start + datetime.timedelta(days=i)
        if day.weekday() < 5:
            count += 1
    return count


def _urgency_level(task: dict) -> str:
    """紧迫度：逾期/今天=高；工作日≤2=高，≤5=中，>5=低；无截止=待评估。
    与桌面 priority_rules.rs compute_urgency 对齐（目标时间/hint 推定不复制，
    只读层按 due_date 直接判定）。"""
    import datetime
    due = task.get("due_date")
    if not isinstance(due, str) or not due:
        return "待评估"
    try:
        due_day = datetime.date.fromisoformat(due)
    except ValueError:
        return "待评估"
    today = datetime.date.today()
    calendar_days = (due_day - today).days
    if calendar_days < 0:
        return "高"
    if calendar_days == 0:
        return "高"
    workdays = _workdays_between(today.isoformat(), due)
    if workdays <= 2:
        return "高"
    if workdays <= 5:
        return "中"
    return "低"


def derive_quadrant(task: dict) -> str:
    """象限派生：importance × urgency（与桌面 classify_quadrant 口径一致）。
    importance 或 urgency 任一待评估 → 待评估；override 优先；
    终态任务附加 active=False（不改象限值，与桌面一致）。"""
    importance = task.get("importance") or "待评估"
    override = task.get("quadrant_override")
    if isinstance(override, str) and override in ("Q1", "Q2", "Q3", "Q4"):
        return override
    if importance == "待评估":
        return "待评估"
    urgency = _urgency_level(task)
    if urgency == "待评估":
        return "待评估"
    important = importance == "高"
    urgent = urgency == "高"
    if important and urgent:
        return "Q1"
    if important and not urgent:
        return "Q2"
    if not important and urgent:
        return "Q3"
    return "Q4"


def tasks_root(work_root: str) -> Path:
    return Path(work_root) / TASKS_DIR


def list_tasks(work_root: str) -> dict:
    directory = tasks_root(work_root)
    if not directory.is_dir():
        return {"items": [], "broken": 0}
    items = []
    broken = 0
    for entry in sorted(directory.iterdir()):
        if not entry.is_file() or entry.suffix.lower() != ".md" or entry.name.startswith("."):
            continue
        try:
            task = parse_task(entry.read_text(encoding="utf-8"))
            _validate(task)
            task["quadrant"] = derive_quadrant(task)
            task["active"] = task.get("state") not in ("已完成", "已取消", "已搁置")
            items.append(task)
        except (TaskStoreError, UnicodeDecodeError, json.JSONDecodeError, OSError):
            broken += 1
    items.sort(key=lambda t: (str(t.get("due_date") or "9999"), str(t.get("created_at") or "")))
    return {"items": items, "broken": broken}


def read_task(work_root: str, task_id: str) -> dict:
    if not _ID_RE.match(task_id):
        raise TaskStoreError("任务 id 形状不合法")
    path = tasks_root(work_root) / (task_id + ".md")
    resolved = path.resolve()
    import os
    root_resolved = tasks_root(work_root).resolve()
    if os.path.commonpath([str(root_resolved), str(resolved)]) != str(root_resolved):
        raise TaskStoreError("任务路径越界")
    if not resolved.is_file():
        raise TaskStoreError("任务不存在：" + task_id)
    task = parse_task(resolved.read_text(encoding="utf-8"))
    _validate(task)
    task["quadrant"] = derive_quadrant(task)
    task["active"] = task.get("state") not in ("已完成", "已取消", "已搁置")
    task["id"] = task_id
    return task
