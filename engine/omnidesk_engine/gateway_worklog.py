"""工作记录远程只读层（Phase 3 后增量，Step 8）。

复用 desktop/src-tauri/src/worklog_records.rs 的存储格式：
  * 每条记录一个 Markdown 文件：<work_root>/工作记录/<record_id>.md；
  * frontmatter 固定字段（schema/id/title/record_date/created_at/updated_at/
    category/tags/source/destination/ai_analysis_status/linked_task_ids/draft）；
  * YAML 标量为 JSON 字符串形式（serde_json::to_string 等价物，json.dumps）；
  * 读取为纯只读，写入仍由桌面宿主独占（Rust 侧原子写语义不复制，避免双写者）。

仅依赖标准库；只读接口不触碰 revisions.jsonl 与 .trash。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Mapping, Optional

RECORDS_DIR = "工作记录"
RECORD_SCHEMA = "omnidesk.worklog-record.v1"

# id 形状与 Rust assert_record_id 对齐：字母开头，字母/数字/连字符，长度受限。
_ID_RE = re.compile(r"^[A-Za-z][A-Za-z0-9-]{0,79}$")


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
    return record
