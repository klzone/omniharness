"""工作记录远程读写层（Web Gateway 业务域）。

复用 desktop/src-tauri/src/worklog_records.rs 的存储格式：
  * 每条记录一个 Markdown 文件：<work_root>/工作记录/<record_id>.md；
  * frontmatter 固定字段（schema/id/title/record_date/created_at/updated_at/
    category/tags/source/destination/ai_analysis_status/linked_task_ids/draft）；
  * YAML 标量为 JSON 字符串形式（serde_json::to_string 等价物，json.dumps）；
  * 支持读取（列表、详情）及写入（新建、更新、软删入 .trash），走 gateway_fs 乐观锁与原子替换。

仅依赖标准库；读取不触碰 revisions.jsonl，删除仅软删移入 .trash；
HTTP 写路由经 web_gateway 的红线/阻断词闸门（敏感词典 blocklist + Profile rules.json）校验后再落盘。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Mapping, Optional

from .gateway_fs import (
    ConflictError,
    TargetExistsError,
    check_optimistic_lock,
    soft_delete_to_trash,
    write_new_atomically,
    write_replace_atomically,
)

RECORDS_DIR = "工作记录"
RECORD_SCHEMA = "omnidesk.worklog-record.v1"

# id 形状与 Rust assert_record_id 对齐：字母开头，字母/数字/连字符，长度受限。
_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9-]{0,79}$")
_WR_SEQ = [0]


class WorkRecordError(Exception):
    """记录不存在或文件不合法；由调用方映射为 404/500。"""


def _split_frontmatter(raw: str) -> tuple[str, str]:
    text = raw.lstrip("\ufeff")
    if not text.startswith("---\n"):
        raise WorkRecordError("缺少 frontmatter 起始围栏")
    end = text.find("\n---\n", 4)
    if end < 0:
        raise WorkRecordError("frontmatter 没有闭合围栏")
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


def parse_record(raw: str) -> dict[str, Any]:
    front_raw, body = _split_frontmatter(raw)
    fields: dict[str, Any] = {}
    current_list: Optional[list] = None
    current_map: Optional[dict] = None
    for line in front_raw.split("\n"):
        if not line.strip():
            continue
        if line.startswith("  - id:") and current_map is not None:
            current_map["id"] = _parse_scalar(line[7:])
            continue
        if line.startswith("    ") and current_map is not None:
            key, _, value = line[4:].partition(":")
            current_map[key.strip()] = _parse_scalar(value)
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
            # 嵌套列表/映射开头；先按列表处理，related_knowledge 在首行修正。
            current_list = []
            current_map = None
            fields[key] = current_list
            continue
        parsed = _parse_scalar(value)
        if key == "related_knowledge":
            current_map = {}
            current_list = None
            fields[key] = current_map
            continue
        if key in ("tags", "linked_task_ids") and isinstance(parsed, list):
            current_list = parsed
            current_map = None
        else:
            current_list = None
            current_map = None
        fields[key] = parsed
    record = dict(fields)
    record["body"] = body
    return record


def _validate_record(record: Mapping[str, Any]) -> None:
    schema = record.get("schema")
    if schema is not None and schema != RECORD_SCHEMA:
        raise WorkRecordError("记录 schema 不认识：" + str(schema))
    record_id = record.get("id")
    if not isinstance(record_id, str) or not _ID_RE.match(record_id):
        raise WorkRecordError("记录 id 形状不合法")
    if not record.get("title"):
        raise WorkRecordError("记录标题为空")
    record_date = record.get("record_date")
    if not isinstance(record_date, str) or not re.match(r"^\d{4}-\d{2}-\d{2}$", record_date):
        raise WorkRecordError("记录日期形状不正确")


def records_root(work_root: str) -> Path:
    return Path(work_root) / RECORDS_DIR


def list_work_records(work_root: str) -> list:
    directory = records_root(work_root)
    if not directory.is_dir():
        return {"records": [], "broken": 0}
    items = []
    broken = 0
    for entry in sorted(directory.iterdir()):
        if not entry.is_file() or entry.suffix.lower() != ".md" or entry.name.startswith("."):
            continue
        try:
            raw = entry.read_text(encoding="utf-8")
            record = parse_record(raw)
            _validate_record(record)
            items.append(record)
        except (WorkRecordError, UnicodeDecodeError, json.JSONDecodeError, OSError):
            broken += 1
    items.sort(key=lambda r: (str(r.get("record_date") or ""), str(r.get("created_at") or "")), reverse=True)
    return {"records": items, "broken": broken}


def read_work_record(work_root: str, record_id: str) -> dict:
    if not _ID_RE.match(record_id):
        raise WorkRecordError("记录 id 形状不合法")
    path = records_root(work_root) / (record_id + ".md")
    resolved = path.resolve()
    import os
    root_resolved = records_root(work_root).resolve()
    if os.path.commonpath([str(root_resolved), str(resolved)]) != str(root_resolved):
        raise WorkRecordError("记录路径越界")
    if not resolved.is_file():
        raise WorkRecordError("记录不存在：" + record_id)
    raw = resolved.read_text(encoding="utf-8")
    record = parse_record(raw)
    _validate_record(record)
    record["id"] = record_id
    record["sha256"] = file_sha256(str(resolved))
    return record


# ============================ Stage 1 写操作 ============================

REVISIONS_FILE = "revisions.jsonl"
_MAX_TITLE_CHARS = 200
_MAX_BODY_BYTES = 1024 * 1024
_MAX_TAG_CHARS = 32
_MAX_TAGS = 24


def _utc_iso8601(now):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))


def file_sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _normalize_tags(tags):
    out = []
    for tag in tags or []:
        trimmed = str(tag).strip()
        if not trimmed:
            continue
        if len(trimmed) > _MAX_TAG_CHARS:
            raise WorkRecordError("标签过长（最多 " + str(_MAX_TAG_CHARS) + " 字）：" + trimmed)
        if trimmed not in out:
            out.append(trimmed)
    if len(out) > _MAX_TAGS:
        raise WorkRecordError("标签过多（最多 " + str(_MAX_TAGS) + " 个）")
    return out


def _derive_title(body):
    for line in body.splitlines():
        line = line.strip()
        if line:
            cleaned = line.lstrip("#").strip()
            return cleaned[:40] + ("…" if len(cleaned) > 40 else "")
    return ""


def _trim_body(body):
    return (body or "").rstrip("\r\n")


def _render_record(record):
    """按 worklog_records.rs::render_record 字节级格式渲染随记文件。

    frontmatter 逐字段写出（含桌面扩展字段 raw_input/raw_source/
    related_knowledge 等，读取阶段已原样保留），正文去尾部换行。
    """
    fm_lines = []
    for key, value in record.items():
        if key in ("body",):
            continue
        fm_lines.append(_render_front_line(key, value))
    fm = "\n".join(fm_lines) + "\n"
    body = _trim_body(record.get("body") or "")
    if not body:
        return "---\n" + fm + "---\n"
    return "---\n" + fm + "---\n\n" + body + "\n"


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
    return json.dumps(str(value), ensure_ascii=False)


def create_record(work_root, payload):
    """新建随记（对齐 worklog_records.rs::create_record 字段与默认值）。"""
    body = _trim_body(str(payload.get("body") or ""))
    if len(body.encode("utf-8")) > _MAX_BODY_BYTES:
        raise WorkRecordError("记录正文超过 " + str(_MAX_BODY_BYTES) + " 字节上限")
    title = str(payload.get("title") or "").strip()
    if not title:
        title = _derive_title(body)
    if not title:
        raise WorkRecordError("记录标题和正文不能同时为空")
    if len(title) > _MAX_TITLE_CHARS:
        raise WorkRecordError("记录标题过长（最多 " + str(_MAX_TITLE_CHARS) + " 字）")
    record_date = str(payload.get("record_date") or "").strip() or time.strftime("%Y-%m-%d")
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", record_date):
        raise WorkRecordError("记录日期形状不正确（应为 YYYY-MM-DD）")
    category = str(payload.get("category") or "").strip() or None
    tags = _normalize_tags(payload.get("tags") or [])
    now = time.time()
    created_at = _utc_iso8601(now)
    # id 与 Rust new_file_id 同构：wr-<秒>-<pid>-<序号>。
    record_id = "wr-" + str(int(now)) + "-" + str(os.getpid()) + "-" + str(_WR_SEQ[0])
    _WR_SEQ[0] += 1
    record = {
        "schema": RECORD_SCHEMA,
        "id": record_id,
        "title": title,
        "record_date": record_date,
        "created_at": created_at,
        "updated_at": created_at,
        "category": category,
        "tags": tags,
        "source": "手动",
        "destination": None,
        "ai_analysis_status": "unanalyzed",
        "linked_task_ids": [],
        "draft": False,
        "body": body,
    }
    directory = records_root(work_root)
    directory.mkdir(parents=True, exist_ok=True)
    try:
        write_new_atomically(directory / (record_id + ".md"), _render_record(record).encode("utf-8"))
    except TargetExistsError:
        raise WorkRecordError("记录编号冲突，请重试")
    return record


def update_record(work_root, record_id, payload, *, expected_sha256=None):
    """更新随记；保留桌面扩展字段并追加 revisions.jsonl 修订行。"""
    path = _record_file(work_root, record_id)
    current = parse_record(path.read_text(encoding="utf-8"))
    check_optimistic_lock(path, expected_sha256)
    before = dict(current)
    if "title" in payload:
        title = str(payload.get("title") or "").strip()
        if not title:
            raise WorkRecordError("记录标题不能为空")
        if len(title) > _MAX_TITLE_CHARS:
            raise WorkRecordError("记录标题过长（最多 " + str(_MAX_TITLE_CHARS) + " 字）")
        current["title"] = title
    if "record_date" in payload:
        record_date = str(payload.get("record_date") or "").strip()
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", record_date):
            raise WorkRecordError("记录日期形状不正确（应为 YYYY-MM-DD）")
        current["record_date"] = record_date
    if "category" in payload:
        category = payload.get("category")
        current["category"] = (str(category).strip() or None) if category is not None else None
    if "tags" in payload:
        current["tags"] = _normalize_tags(payload.get("tags") or [])
    if "body" in payload:
        body = _trim_body(str(payload.get("body") or ""))
        if len(body.encode("utf-8")) > _MAX_BODY_BYTES:
            raise WorkRecordError("记录正文超过 " + str(_MAX_BODY_BYTES) + " 字节上限")
        if not body.strip() and not str(current.get("title") or "").strip():
            raise WorkRecordError("记录标题和正文不能同时为空")
        current["body"] = body
    changed_fields = []
    for field in ("title", "record_date", "category", "tags", "body"):
        if current.get(field) != before.get(field):
            changed_fields.append(field)
    current["updated_at"] = _utc_iso8601(time.time())
    write_replace_atomically(path, _render_record(current).encode("utf-8"))
    _append_revision(path.parent / record_id / REVISIONS_FILE, {
        "at": current["updated_at"],
        "changed_fields": changed_fields,
        "old_body_sha256": hashlib.sha256(str(before.get("body") or "").encode("utf-8")).hexdigest(),
        "note": ("修改 " + ",".join(changed_fields)) if changed_fields else "无字段变更",
    })
    return current


def delete_record(work_root, record_id, *, expected_sha256=None):
    """软删除随记文件到 .trash/工作记录/。"""
    path = _record_file(work_root, record_id)
    check_optimistic_lock(path, expected_sha256)
    trash = Path(work_root) / ".trash" / RECORDS_DIR
    archived = soft_delete_to_trash(path, trash, record_id)
    return str(archived)


def _record_file(work_root, record_id):
    if not _ID_RE.match(record_id):
        raise WorkRecordError("记录 id 形状不合法")
    path = records_root(work_root) / (record_id + ".md")
    resolved = path.resolve()
    root_resolved = records_root(work_root).resolve()
    if os.path.commonpath([str(root_resolved), str(resolved)]) != str(root_resolved):
        raise WorkRecordError("记录路径越界")
    if not resolved.is_file():
        raise WorkRecordError("记录不存在：" + record_id)
    return resolved


def _append_revision(revision_path, entry):
    """追加一行修订记录（JSONL）；只追加不改写历史行。"""
    revision_path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(entry, ensure_ascii=False)
    if "\n" in line or "\r" in line:
        raise WorkRecordError("修订记录序列化后仍含换行，拒绝写入")
    with open(revision_path, "a", encoding="utf-8") as file:
        file.write(line + "\n")
        file.flush()
        os.fsync(file.fileno())

