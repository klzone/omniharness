"""任务管理远程读写层（Web Gateway 业务域）。

复用 desktop/src-tauri/src/task_store.rs 的存储格式：
  * 每条任务一个 Markdown 文件：<work_root>/任务/<task_id>.md；
  * schema omnidesk.task.v1；frontmatter 固定字段（id/title/state/created_at/
    updated_at/source_record_id/category/due_date/importance/due_kind/
    depends_on/estimated_minutes/parent_id/quadrant_override/project_id 等）；
  * 正文含 ## 进展 / ## 状态历史 / ## 优先级调整 分区；
  * 支持读取（列表、四象限派生、详情）及写入（新建、更新、状态迁移、追加进展、软删入 .trash）。

写路径通过 gateway_fs 执行 SHA-256 乐观锁与原子替换（不 physical unlink）；
HTTP 写路由经 web_gateway 的红线/阻断词闸门（敏感词典 blocklist + Profile rules.json）校验后再落盘。

象限派生规则（与桌面 quadrant 派生一致）：importance（高/中/低）× due_date
（有日期且未过期 → 紧急；无日期或已过期 → 按状态）。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

from .gateway_fs import (
    ConflictError,
    TargetExistsError,
    check_optimistic_lock,
    soft_delete_to_trash,
    write_new_atomically,
    write_replace_atomically,
)

TASKS_DIR = "任务"
TASK_SCHEMA = "omnidesk.task.v1"
_WRITE_SEQ = [0]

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
    # 正文分区：## 进展 / ## 状态历史 / ## 调整记录（兼容旧名 ## 优先级调整）
    sections: dict = {"progress_entries": [], "history": [], "adjustment_lines": []}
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
        elif current_section == "progress" and line.strip().startswith("- "):
            item = line.strip()[2:]
            at, sep, text = item.partition("|")
            if sep:
                sections["progress_entries"].append({"at": at.strip(), "text": text.strip()})
            else:
                sections["progress_entries"].append({"at": "", "text": at.strip()})
    sections["history"] = history_lines
    task["progress_text"] = "\n".join(
        (e["at"] + " | " + e["text"]) if e.get("at") else str(e["text"])
        for e in sections["progress_entries"]
    )
    task["history"] = sections["history"]
    sections["adjustment_lines"] = collect_adjustment_lines(body)
    task["_progress_entries"] = sections["progress_entries"]
    task["_adjustment_lines"] = sections["adjustment_lines"]
    return task


def collect_adjustment_lines(body: str) -> list:
    """从正文提取「## 调整记录」（兼容旧名 ## 优先级调整）的条目行。"""
    lines: list = []
    section = ""
    for line in body.split("\n"):
        if line.startswith("## "):
            name = line[3:].strip()
            section = name if name in ("调整记录", "优先级调整") else ""
            continue
        if section and line.strip().startswith("- "):
            lines.append(line.strip()[2:])
    return lines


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
    task["sha256"] = file_sha256(str(resolved))
    return task


# ============================ Stage 1 写操作 ============================

_ALLOWED_NEXT = {
    "待确认": ("待开始", "已取消", "已完成"),
    "待开始": ("进行中", "已取消", "暂停", "已完成"),
    "进行中": ("已完成", "已取消", "暂停"),
    "暂停": ("进行中", "已取消", "已完成"),
}
_MAX_TITLE_CHARS = 200
_MAX_PROGRESS_CHARS = 2000


def _utc_iso8601(now):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))


def _yaml_scalar(value):
    """与 Rust yaml_scalar 一致：serde_json::to_string 的 JSON 双引号标量。"""
    return json.dumps(value, ensure_ascii=False)


def _next_write_seq():
    _WRITE_SEQ[0] += 1
    return _WRITE_SEQ[0]


def _new_file_id(prefix, now):
    """与 Rust new_file_id 同构：<prefix>-<秒>-<pid>-<序号>。"""
    return prefix + "-" + str(int(now)) + "-" + str(os.getpid()) + "-" + str(_next_write_seq())


def _render_front_line(key, value):
    if value is None:
        return key + ": null"
    if isinstance(value, bool):
        return key + ": " + ("true" if value else "false")
    if isinstance(value, list):
        if not value:
            return key + ": []"
        lines = [key + ":"]
        for item in value:
            if isinstance(item, dict):
                first = True
                for ik, iv in item.items():
                    prefix = "  - " if first else "    "
                    first = False
                    lines.append(prefix + ik + ": " + _render_scalar_any(iv))
            else:
                lines.append("  - " + _render_scalar_any(item))
        return "\n".join(lines)
    if isinstance(value, dict):
        lines = [key + ":"]
        for ik, iv in value.items():
            lines.append("  - " + ik + ": " + _render_scalar_any(iv))
        return "\n".join(lines)
    return key + ": " + _render_scalar_any(value)


def _render_scalar_any(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    return _yaml_scalar(str(value))


def _render_task(task):
    """按 task_store.rs::render_task 字节级格式渲染任务文件。

    frontmatter 逐字段写出（含桌面扩展字段，读取阶段已原样保留）；
    正文三段分区：进展 / 状态历史 / 调整记录。
    """
    fm_lines = []
    for key, value in task.items():
        if key in ("quadrant", "active", "progress_text", "history",
                   "_progress_entries", "_adjustment_lines", "progress", "adjustments"):
            continue
        fm_lines.append(_render_front_line(key, value))
    fm = "\n".join(fm_lines) + "\n"
    out = "---\n" + fm + "---\n\n## 进展\n\n"
    for entry in task.get("_progress_entries", []):
        out += "- " + entry["at"] + " | " + entry["text"] + "\n"
    out += "\n## 状态历史\n\n"
    for line in task.get("history", []):
        out += "- " + line + "\n"
    out += "\n## 调整记录\n\n"
    for line in task.get("_adjustment_lines", []):
        out += "- " + line + "\n"
    return out


def file_sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def create_task(work_root, payload):
    """新建任务（对齐 task_store.rs::create_task 的字段与默认值）。"""
    title = str(payload.get("title") or "").strip()
    if not title:
        raise TaskStoreError("任务标题不能为空")
    if len(title) > _MAX_TITLE_CHARS:
        raise TaskStoreError("任务标题过长（最多 " + str(_MAX_TITLE_CHARS) + " 字）")
    importance = payload.get("importance")
    if importance is None:
        importance = "待评估"
    importance = str(importance).strip()
    if importance not in _IMPORTANCE:
        raise TaskStoreError("重要性不认识：" + importance)
    due_date = payload.get("due_date")
    if due_date is not None:
        due_date = str(due_date).strip() or None
    if due_date is not None and not _DATE_RE.match(due_date):
        raise TaskStoreError("截止日期形状不正确（应为 YYYY-MM-DD）")
    category = payload.get("category")
    if category is not None:
        category = str(category).strip() or None
    quadrant_override = payload.get("quadrant_override")
    if quadrant_override is not None:
        quadrant_override = str(quadrant_override).strip() or None
    if quadrant_override is not None and quadrant_override not in ("Q1", "Q2", "Q3", "Q4"):
        raise TaskStoreError("象限指定不认识：" + quadrant_override)
    now = time.time()
    task_id = _new_file_id("t", now)
    created_at = _utc_iso8601(now)
    task = {
        "schema": TASK_SCHEMA,
        "id": task_id,
        "title": title,
        "state": "待开始",
        "created_at": created_at,
        "updated_at": created_at,
        "source_record_id": None,
        "source_quote": None,
        "linked_record_ids": [],
        "category": category,
        "due_date": due_date,
        "hint": None,
        "importance": importance,
        "importance_source": None,
        "importance_reason": None,
        "due_kind": "hard",
        "depends_on": [],
        "estimated_minutes": None,
        "parent_id": None,
        "quadrant_override": quadrant_override,
        "related_knowledge": [],
        "_progress_entries": [],
        "history": [],
        "_adjustment_lines": [],
    }
    target = tasks_root(work_root) / (task_id + ".md")
    try:
        write_new_atomically(target, _render_task(task).encode("utf-8"))
    except TargetExistsError:
        raise TaskStoreError("任务编号冲突，请重试")
    task["quadrant"] = derive_quadrant(task)
    task["active"] = True
    return task


def update_task(work_root, task_id, payload, *, expected_sha256=None):
    """编辑任务属性；未知/扩展字段原样保留（零静默覆盖）。"""
    path = _task_file(work_root, task_id)
    current = parse_task(path.read_text(encoding="utf-8"))
    check_optimistic_lock(path, expected_sha256)
    title = payload.get("title")
    if title is not None:
        title = str(title).strip()
        if not title:
            raise TaskStoreError("任务标题不能为空")
        if len(title) > _MAX_TITLE_CHARS:
            raise TaskStoreError("任务标题过长（最多 " + str(_MAX_TITLE_CHARS) + " 字）")
        current["title"] = title
    if "category" in payload:
        category = payload.get("category")
        current["category"] = (str(category).strip() or None) if category is not None else None
    if "due_date" in payload:
        due_date = payload.get("due_date")
        due_date = (str(due_date).strip() or None) if due_date is not None else None
        if due_date is not None and not _DATE_RE.match(due_date):
            raise TaskStoreError("截止日期形状不正确（应为 YYYY-MM-DD）")
        current["due_date"] = due_date
    if "quadrant_override" in payload:
        quadrant = payload.get("quadrant_override")
        quadrant = (str(quadrant).strip() or None) if quadrant is not None else None
        if quadrant is not None and quadrant not in ("Q1", "Q2", "Q3", "Q4"):
            raise TaskStoreError("象限指定不认识：" + quadrant)
        current["quadrant_override"] = quadrant
    _bump_updated_at(current)
    return _persist_task(path, current)


def transition_task(work_root, task_id, to_state, *, note=None, expected_sha256=None):
    """状态流转：白名单校验 + 状态历史追加（对齐 allowed_next）。"""
    path = _task_file(work_root, task_id)
    current = parse_task(path.read_text(encoding="utf-8"))
    check_optimistic_lock(path, expected_sha256)
    from_state = current.get("state")
    allowed = _ALLOWED_NEXT.get(from_state, ())
    if to_state not in _STATES:
        raise TaskStoreError("任务状态不认识：" + str(to_state))
    if to_state not in allowed:
        raise TaskStoreError(
            "非法状态迁移：" + str(from_state) + " → " + str(to_state)
            + "；允许的下一步：" + ("、".join(allowed) if allowed else "无（终态）")
        )
    clean_note = (str(note).strip() if note else "") or None
    line = _utc_iso8601(time.time()) + " | " + str(from_state) + " → " + to_state
    if clean_note:
        line += " | " + clean_note
    history = list(current.get("history") or [])
    history.append(line)
    current["history"] = history
    current["state"] = to_state
    _bump_updated_at(current)
    return _persist_task(path, current)


def append_task_progress(work_root, task_id, text, *, expected_sha256=None):
    """追加进展条目；既有条目原样保留。"""
    path = _task_file(work_root, task_id)
    current = parse_task(path.read_text(encoding="utf-8"))
    check_optimistic_lock(path, expected_sha256)
    text = str(text or "").strip()
    if not text:
        raise TaskStoreError("进展内容不能为空")
    if len(text) > _MAX_PROGRESS_CHARS:
        raise TaskStoreError("进展内容过长（最多 " + str(_MAX_PROGRESS_CHARS) + " 字）")
    entries = list(current.get("_progress_entries") or [])
    entries.append({"at": _utc_iso8601(time.time()), "text": text})
    current["_progress_entries"] = entries
    _bump_updated_at(current)
    return _persist_task(path, current)


def delete_task(work_root, task_id, *, expected_sha256=None):
    """软删除任务文件到 .trash/任务/。"""
    path = _task_file(work_root, task_id)
    check_optimistic_lock(path, expected_sha256)
    trash = Path(work_root) / ".trash" / TASKS_DIR
    archived = soft_delete_to_trash(path, trash, task_id)
    return str(archived)


def _task_file(work_root, task_id):
    if not _ID_RE.match(task_id):
        raise TaskStoreError("任务 id 形状不合法")
    path = tasks_root(work_root) / (task_id + ".md")
    resolved = path.resolve()
    root_resolved = tasks_root(work_root).resolve()
    if os.path.commonpath([str(root_resolved), str(resolved)]) != str(root_resolved):
        raise TaskStoreError("任务路径越界")
    if not resolved.is_file():
        raise TaskStoreError("任务不存在：" + task_id)
    return resolved


def _bump_updated_at(task):
    task["updated_at"] = _utc_iso8601(time.time())


def _persist_task(path, task):
    write_replace_atomically(path, _render_task(task).encode("utf-8"))
    fresh = parse_task(path.read_text(encoding="utf-8"))
    _validate(fresh)
    fresh["quadrant"] = derive_quadrant(fresh)
    fresh["active"] = fresh.get("state") not in ("已完成", "已取消", "已搁置")
    return fresh

