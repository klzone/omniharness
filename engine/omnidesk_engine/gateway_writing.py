"""写作远程适配层（OD-WT-900 移动端）。

只做桌面写作存储的薄适配，不复制 Rust 的版本、审校与导出引擎：
  * 任务：<work_root>/写作/<writing_id>.md（schema omnidesk.writing.v1）；
  * 大纲：<work_root>/写作/<writing_id>/outline.md（与 Rust render 格式一致）；
  * 草稿：<work_root>/写作/<writing_id>/draft.json（schema omnidesk.writing-draft.v1）；
  * manifest 只读，用于草稿的乐观锁 base_version。

写路径均为原子替换；不删除任务、不写版本快照、不改动用户已导出文件。
"""

from __future__ import annotations

import json
import hashlib
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from .gateway_fs import ConflictError, soft_delete_to_trash, write_replace_atomically

WRITING_DIR = "写作"
WRITING_SCHEMA = "omnidesk.writing.v1"
DRAFT_SCHEMA = "omnidesk.writing-draft.v1"
OUTLINE_FILE = "outline.md"
BODY_FILE = "正文.md"
MANIFEST_FILE = "manifest.json"
DRAFT_FILE = "draft.json"
ASSISTANT_FILE = "assistant.jsonl"

QUICK_START_TITLE = "未命名文稿"
QUICK_START_DOCUMENT_TYPE = "工作简报"
QUICK_START_SECTION_HEADING = "正文"
QUICK_START_EXPECTED_WORDS = 1200
QUICK_START_REASON = "快速起稿"

MAX_ID_CHARS = 80
MAX_TITLE_CHARS = 200
MAX_TEXT_CHARS = 20_000
MAX_SECTION_CHARS = 60_000
MAX_TOTAL_CHARS = 200_000
MAX_DRAFT_SECTIONS = 40
MAX_ASSISTANT_MESSAGES = 200

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")


class WritingStoreError(Exception):
    """写作文件缺失或格式不合法。"""


class WritingConflictError(ConflictError):
    """草稿 base_version 与当前 manifest 不一致。"""

    def __init__(self, message: str, current_version: int) -> None:
        super().__init__(message)
        self.current_version = current_version


def utc_iso8601(now: float) -> str:
    return datetime.fromtimestamp(now, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _assert_id(writing_id: str) -> str:
    value = (writing_id or "").strip()
    if not _ID_RE.match(value):
        raise WritingStoreError("写作任务编号不合法：只允许字母、数字、- 与 _")
    return value


def _task_path(root: Path, writing_id: str) -> Path:
    path = root / (writing_id + ".md")
    if path.is_symlink():
        raise WritingStoreError("拒绝读取符号链接写作任务")
    return path


def _document_dir(root: Path, writing_id: str) -> Path:
    directory = root / writing_id
    if directory.is_symlink():
        raise WritingStoreError("拒绝读取符号链接文稿目录")
    return directory


def _read_text(path: Path, label: str) -> str:
    if path.is_symlink():
        raise WritingStoreError("拒绝读取符号链接：" + label)
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise
    except OSError as exc:
        raise WritingStoreError("读取" + label + "失败：" + str(exc))


def _split_frontmatter(raw: str) -> tuple[str, str]:
    text = raw.lstrip("\ufeff")
    if not text.startswith("---\n"):
        raise WritingStoreError("写作任务缺少 frontmatter 起始围栏")
    end = text.find("\n---\n", 4)
    if end < 0:
        raise WritingStoreError("写作任务 frontmatter 没有闭合围栏")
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
    if value in ("true", "false"):
        return value == "true"
    if value.startswith('"') and value.endswith('"') and len(value) >= 2:
        try:
            return json.loads(value)
        except ValueError:
            return value[1:-1]
    return value


def _parse_frontmatter(front: str) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    current_list: Optional[list] = None
    for line in front.split("\n"):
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
        current_list = parsed if isinstance(parsed, list) else None
        fields[key] = parsed
    return fields


def _yaml(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    return json.dumps(str(value), ensure_ascii=False)


def _render_list(lines: list[str], key: str, values: list[str]) -> None:
    if not values:
        lines.append(key + ": []")
        return
    lines.append(key + ":")
    for value in values:
        lines.append("  - " + _yaml(value))


def render_task(fields: dict[str, Any], status_records: list[str]) -> str:
    lines: list[str] = ["---"]
    for key in (
        "schema",
        "writing_id",
        "title",
        "document_type",
        "writing_purpose",
        "audience",
        "writing_period",
        "topic",
        "requirements",
        "expected_length",
        "writing_style",
    ):
        lines.append(key + ": " + _yaml(fields.get(key, "")))
    _render_list(lines, "selected_material_ids", list(fields.get("selected_material_ids") or []))
    _render_list(lines, "selected_knowledge_ids", list(fields.get("selected_knowledge_ids") or []))
    lines.append("document_id: " + _yaml(fields.get("document_id")))
    lines.append("status: " + _yaml(fields.get("status", "需求待整理")))
    lines.append("created_at: " + _yaml(fields.get("created_at", "")))
    lines.append("updated_at: " + _yaml(fields.get("updated_at", "")))
    lines.append("quick_start: " + ("true" if fields.get("quick_start") else "false"))
    for key in (
        "model_preference_provider",
        "model_preference_model",
        "model_preference_effort",
        "model_preference_scope",
    ):
        if fields.get(key) not in (None, ""):
            lines.append(key + ": " + _yaml(fields[key]))
    lines.append("---")
    lines.append("")
    lines.append("## 状态记录")
    lines.append("")
    for record in status_records:
        lines.append(record)
    return "\n".join(lines).rstrip("\n") + "\n"


def _status_records_from_body(body: str) -> list[str]:
    records: list[str] = []
    in_section = False
    for line in body.split("\n"):
        if line.strip() == "## 状态记录":
            in_section = True
            continue
        if in_section and line.startswith("## "):
            break
        if in_section and line.strip().startswith("- "):
            records.append(line.strip())
    return records


def _rewrite_task(
    raw: str,
    replacements: dict[str, str],
    record: Optional[str] = None,
) -> str:
    """只改指定 frontmatter 行并按需追加状态记录，保留桌面端扩展字段。"""
    front, body = _split_frontmatter(raw)
    lines = front.split("\n")
    seen: set[str] = set()
    for index, line in enumerate(lines):
        key = line.partition(":")[0].strip()
        if key in replacements:
            lines[index] = key + ": " + replacements[key]
            seen.add(key)
    for key, value in replacements.items():
        if key not in seen:
            lines.append(key + ": " + value)
    body_lines = body.split("\n") if body else []
    if record:
        try:
            start = body_lines.index("## 状态记录")
        except ValueError:
            body_lines.extend(["", "## 状态记录", ""])
            start = len(body_lines) - 2
        insert_at = start + 1
        for index in range(start + 1, len(body_lines)):
            if body_lines[index].strip().startswith("- "):
                insert_at = index + 1
            elif body_lines[index].startswith("## "):
                break
        body_lines.insert(insert_at, record)
    rebuilt = "---\n" + "\n".join(lines) + "\n---\n"
    if body_lines:
        rebuilt += "\n" + "\n".join(body_lines).rstrip("\n") + "\n"
    return rebuilt


def _replace_frontmatter_list(front: str, key: str, values: list[str]) -> str:
    lines = front.split("\n")
    output: list[str] = []
    skipping = False
    found = False
    for line in lines:
        if line.startswith(key + ":"):
            found = True
            if values:
                output.append(key + ":")
                output.extend("  - " + _yaml(value) for value in values)
            else:
                output.append(key + ": []")
            skipping = True
            continue
        if skipping:
            if line.startswith("  - "):
                continue
            skipping = False
        output.append(line)
    if not found:
        if values:
            output.append(key + ":")
            output.extend("  - " + _yaml(value) for value in values)
        else:
            output.append(key + ": []")
    return "\n".join(output)


def _replace_frontmatter_scalar(front: str, key: str, value: str) -> str:
    lines = front.split("\n")
    found = False
    for index, line in enumerate(lines):
        if line.startswith(key + ":"):
            lines[index] = key + ": " + value
            found = True
            break
    if not found:
        lines.append(key + ": " + value)
    return "\n".join(lines)


def _append_status_record(body: str, record: str) -> str:
    lines = body.split("\n") if body else []
    try:
        start = lines.index("## 状态记录")
    except ValueError:
        lines.extend(["", "## 状态记录", ""])
        start = len(lines) - 2
    insert_at = start + 1
    for index in range(start + 1, len(lines)):
        if lines[index].strip().startswith("- "):
            insert_at = index + 1
        elif lines[index].startswith("## "):
            break
    lines.insert(insert_at, record)
    return "\n".join(lines).rstrip("\n")


def set_selected_material_ids(
    root: Path,
    writing_id: str,
    material_ids: list[str],
    now: float,
    reason: str = "",
) -> dict[str, Any]:
    """更新写作任务的已选素材，保留其余 frontmatter 与状态记录。"""
    writing_id = _assert_id(writing_id)
    seen: set[str] = set()
    normalized: list[str] = []
    for value in material_ids:
        material_id = str(value or "").strip()
        if not material_id or material_id in seen:
            continue
        if not re.match(r"^[A-Za-z0-9_-]{1,200}$", material_id):
            raise WritingStoreError("素材编号不合法：" + material_id)
        seen.add(material_id)
        normalized.append(material_id)
    raw = _read_text(_task_path(root, writing_id), "写作任务")
    front, body = _split_frontmatter(raw)
    at = utc_iso8601(now)
    front = _replace_frontmatter_list(front, "selected_material_ids", normalized)
    front = _replace_frontmatter_scalar(front, "updated_at", _yaml(at))
    if reason.strip():
        body = _append_status_record(body, "- %s | 编辑 | %s" % (at, reason.strip()))
    rebuilt = "---\n" + front + "\n---\n\n" + body.strip("\n") + "\n"
    write_replace_atomically(_task_path(root, writing_id), rebuilt.encode("utf-8"))
    fields, _body, _raw = read_task(root, writing_id)
    return {"selected_material_ids": normalized, "updated_at": fields.get("updated_at")}


def read_task(root: Path, writing_id: str) -> tuple[dict[str, Any], str, str]:
    writing_id = _assert_id(writing_id)
    raw = _read_text(_task_path(root, writing_id), "写作任务")
    front, body = _split_frontmatter(raw)
    fields = _parse_frontmatter(front)
    if str(fields.get("writing_id") or "") != writing_id:
        raise WritingStoreError("写作任务 frontmatter 编号与文件名不一致")
    fields["writing_id"] = writing_id
    return fields, body, raw


def _public_task(fields: dict[str, Any]) -> dict[str, Any]:
    keys = (
        "writing_id",
        "title",
        "document_type",
        "writing_purpose",
        "audience",
        "writing_period",
        "topic",
        "requirements",
        "expected_length",
        "writing_style",
        "selected_material_ids",
        "selected_knowledge_ids",
        "status",
        "created_at",
        "updated_at",
        "quick_start",
    )
    out = {key: fields.get(key) for key in keys}
    out["quick_start"] = bool(fields.get("quick_start"))
    out["selected_material_ids"] = list(fields.get("selected_material_ids") or [])
    out["selected_knowledge_ids"] = list(fields.get("selected_knowledge_ids") or [])
    return out


_SECTION_RE = re.compile(r"^## (\d+)\. (.+)$")


def parse_outline(markdown: str) -> dict[str, Any]:
    title = ""
    purpose = ""
    sections: list[dict[str, Any]] = []
    current: Optional[dict[str, Any]] = None
    for raw_line in markdown.split("\n"):
        line = raw_line.rstrip()
        if line.startswith("# "):
            title = line[2:].strip()
            continue
        if line.startswith("写作目的："):
            purpose = line[5:].strip()
            continue
        match = _SECTION_RE.match(line)
        if match:
            current = {
                "no": int(match.group(1)),
                "heading": match.group(2).strip(),
                "focus": "",
                "expected_words": 0,
            }
            sections.append(current)
            continue
        if current is not None and line.startswith("写作重点："):
            current["focus"] = line[5:].strip()
        elif current is not None and line.startswith("预计字数："):
            try:
                current["expected_words"] = int(line[5:].strip())
            except ValueError:
                current["expected_words"] = 0
    return {"title": title, "writing_purpose": purpose, "sections": sections}


def render_document(
    kind: str,
    writing_id: str,
    version: int,
    at: str,
    content: str,
    content_sha256: str,
) -> str:
    front = (
        "---\n"
        + "schema: " + _yaml("omnidesk.document.v1") + "\n"
        + "writing_id: " + _yaml(writing_id) + "\n"
        + "kind: " + _yaml(kind) + "\n"
        + "version: " + str(version) + "\n"
        + "updated_at: " + _yaml(at) + "\n"
        + "content_sha256: " + _yaml(content_sha256) + "\n"
        + "---\n"
    )
    if not content:
        return front
    return front + "\n" + content + "\n"


def read_outline(root: Path, writing_id: str) -> dict[str, Any]:
    path = _document_dir(root, writing_id) / OUTLINE_FILE
    if not path.exists():
        raise FileNotFoundError("这份稿件还没有大纲：" + writing_id)
    raw = _read_text(path, "大纲")
    if raw.lstrip("\ufeff").startswith("---\n"):
        _, raw = _split_frontmatter(raw)
    outline = parse_outline(raw)
    if not outline["sections"]:
        raise WritingStoreError("大纲没有章节，无法在移动端编辑")
    return outline


def render_outline(outline: dict[str, Any]) -> str:
    lines = ["# " + str(outline.get("title") or "").strip(), ""]
    lines.append("写作目的：" + str(outline.get("writing_purpose") or "").strip())
    lines.extend(["", "## 核心观点"])
    points = list(outline.get("core_points") or [])
    if points:
        lines.extend("- " + str(point).strip() for point in points)
    else:
        lines.append("- （无）")
    for section in outline.get("sections") or []:
        lines.extend(
            [
                "",
                "## " + str(section.get("no")) + ". " + str(section.get("heading") or "").strip(),
                "写作重点：" + str(section.get("focus") or "").strip(),
                "预计字数：" + str(int(section.get("expected_words") or 0)),
                "小节：",
                "- （无）",
                "素材编号：",
                "- （无）",
                "知识编号：",
                "- （无）",
                "素材继承：任务",
            ]
        )
    return "\n".join(lines).rstrip() + "\n"


def read_manifest(root: Path, writing_id: str) -> dict[str, Any]:
    path = _document_dir(root, writing_id) / MANIFEST_FILE
    if path.is_symlink():
        raise WritingStoreError("拒绝读取符号链接 manifest")
    if not path.exists():
        return {"current_version": 0}
    try:
        data = json.loads(_read_text(path, "manifest"))
    except ValueError as exc:
        raise WritingStoreError("manifest 格式错误：" + str(exc))
    if not isinstance(data, dict):
        raise WritingStoreError("manifest 不是对象")
    return data


def parse_body_sections(markdown: str) -> dict[int, str]:
    sections: dict[int, str] = {}
    current_no: Optional[int] = None
    buffer: list[str] = []
    for raw_line in markdown.split("\n"):
        line = raw_line.rstrip()
        match = _SECTION_RE.match(line)
        if match:
            if current_no is not None:
                sections[current_no] = "\n".join(buffer).strip()
            current_no = int(match.group(1))
            buffer = []
            continue
        if current_no is not None:
            buffer.append(line)
    if current_no is not None:
        sections[current_no] = "\n".join(buffer).strip()
    return sections


def read_sections(
    root: Path, writing_id: str, outline: dict[str, Any]
) -> tuple[list[dict[str, Any]], int, int, bool, bool]:
    current_version = int(read_manifest(root, writing_id).get("current_version") or 0)
    draft_path = _document_dir(root, writing_id) / DRAFT_FILE
    numbers = [int(section["no"]) for section in outline["sections"]]
    draft_exists = draft_path.exists() and not draft_path.is_symlink()
    if draft_exists:
        try:
            draft = json.loads(_read_text(draft_path, "草稿"))
        except ValueError as exc:
            raise WritingStoreError("draft.json 格式错误：" + str(exc))
        sections = draft.get("sections") if isinstance(draft, dict) else None
        if not isinstance(sections, list):
            raise WritingStoreError("draft.json 缺少 sections")
        by_no = {
            int(item.get("section_no")): str(item.get("content") or "")
            for item in sections
            if isinstance(item, dict) and isinstance(item.get("section_no"), int)
        }
        base_version = int(draft.get("base_version") or 0)
        has_conflict = base_version != current_version
    else:
        body_path = _document_dir(root, writing_id) / BODY_FILE
        by_no: dict[int, str] = {}
        if body_path.exists() and not body_path.is_symlink():
            _, body = _split_frontmatter(_read_text(body_path, "正文"))
            by_no = parse_body_sections(body)
        base_version = current_version
        has_conflict = False
    ordered = [
        {"section_no": no, "content": by_no.get(no, "")}
        for no in numbers
    ]
    return ordered, base_version, current_version, has_conflict, draft_exists


def _word_count(sections: list[dict[str, Any]]) -> int:
    return sum(len(re.sub(r"\s", "", str(item.get("content") or ""))) for item in sections)


def _preview(sections: list[dict[str, Any]], limit: int = 72) -> str:
    for item in sections:
        content = str(item.get("content") or "").strip()
        if content:
            flat = re.sub(r"\s+", " ", content)
            return flat[:limit] + ("…" if len(flat) > limit else "")
    return ""


def list_tasks(root: Path) -> dict[str, Any]:
    if not root.is_dir():
        return {"items": [], "broken": 0}
    items: list[dict[str, Any]] = []
    broken = 0
    for path in sorted(root.glob("*.md")):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            fields, _, _ = read_task(root, path.stem)
            outline = read_outline(root, path.stem)
            sections, _, current_version, _, _ = read_sections(root, path.stem, outline)
        except (WritingStoreError, FileNotFoundError, ValueError):
            broken += 1
            continue
        task = _public_task(fields)
        task["preview"] = _preview(sections)
        task["words"] = _word_count(sections)
        task["current_version"] = current_version
        items.append(task)
    items.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)
    return {"items": items, "broken": broken}


def task_detail(root: Path, writing_id: str) -> dict[str, Any]:
    fields, _, _ = read_task(root, writing_id)
    outline = read_outline(root, writing_id)
    sections, base_version, current_version, has_conflict, draft_exists = read_sections(
        root, writing_id, outline
    )
    task = _public_task(fields)
    task["preview"] = _preview(sections)
    task["words"] = _word_count(sections)
    return {
        "task": task,
        "outline": outline,
        "sections": sections,
        "base_version": base_version,
        "current_version": current_version,
        "has_conflict": has_conflict,
        "draft_exists": draft_exists,
    }


def _clip(value: str, limit: int) -> str:
    return value.strip()[:limit]


def _seed_excerpt(seed: str) -> str:
    flat = re.sub(r"\s+", " ", seed.strip())
    if not flat:
        return ""
    match = re.match(r"^.*?[。！？!?]", flat)
    return (match.group(0) if match else flat)[:200]


def quick_start(root: Path, body: dict[str, Any], now: Optional[float] = None) -> dict[str, Any]:
    title = re.sub(r"\s+", " ", str(body.get("title") or "")).strip()[:MAX_TITLE_CHARS] or QUICK_START_TITLE
    document_type = re.sub(r"\s+", " ", str(body.get("document_type") or "")).strip()[:40] or QUICK_START_DOCUMENT_TYPE
    seed = _clip(str(body.get("seed_text") or ""), MAX_TEXT_CHARS)
    excerpt = _seed_excerpt(seed)
    stamp = utc_iso8601(time.time() if now is None else now)
    root.mkdir(parents=True, exist_ok=True)
    stamp_seconds = int(time.time())
    pid = os.getpid()
    writing_id = "w-%d-%d-%d" % (stamp_seconds, pid, 0)
    counter = 1
    while _task_path(root, writing_id).exists():
        writing_id = "w-%d-%d-%d" % (stamp_seconds, pid, counter)
        counter += 1
    fields = {
        "schema": WRITING_SCHEMA,
        "writing_id": writing_id,
        "title": title,
        "document_type": document_type,
        "writing_purpose": excerpt or "完成本稿",
        "audience": "",
        "writing_period": "",
        "topic": "",
        "requirements": seed,
        "expected_length": "%d 字" % QUICK_START_EXPECTED_WORDS,
        "writing_style": "",
        "selected_material_ids": [],
        "selected_knowledge_ids": [],
        "document_id": None,
        "status": "写作中",
        "created_at": stamp,
        "updated_at": stamp,
        "quick_start": True,
    }
    records = [
        "- %s | 创建 | " % stamp,
        "- %s | 迁移 | %s" % (stamp, QUICK_START_REASON),
        "- %s | 迁移 | %s" % (stamp, QUICK_START_REASON),
        "- %s | 迁移 | %s" % (stamp, QUICK_START_REASON),
    ]
    directory = _document_dir(root, writing_id)
    directory.mkdir(parents=True, exist_ok=True)
    outline = {
        "title": title,
        "writing_purpose": excerpt or "完成本稿",
        "core_points": [excerpt or "完成本稿"],
        "sections": [
            {
                "no": 1,
                "heading": QUICK_START_SECTION_HEADING,
                "focus": excerpt or "完成本稿",
                "expected_words": QUICK_START_EXPECTED_WORDS,
            }
        ],
    }
    outline_markdown = render_outline(outline)
    canonical = outline_markdown.rstrip("\n\r")
    outline_sha = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    versions_dir = directory / "versions"
    versions_dir.mkdir(parents=True, exist_ok=True)
    write_replace_atomically(
        versions_dir / "v1_outline-confirmed.md",
        canonical.encode("utf-8"),
    )
    write_replace_atomically(
        directory / OUTLINE_FILE,
        render_document("outline", writing_id, 1, stamp, canonical, outline_sha).encode("utf-8"),
    )
    manifest = {
        "schema": "omnidesk.document_manifest.v1",
        "writing_id": writing_id,
        "current_version": 1,
        "versions": [
            {
                "version": 1,
                "at": stamp,
                "source": "user",
                "scope": "outline",
                "note": QUICK_START_REASON,
                "content_sha256": outline_sha,
            }
        ],
        "export_receipts": [],
        "updated_at": stamp,
    }
    write_replace_atomically(
        directory / MANIFEST_FILE,
        (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )
    # 任务文件最后写入，作为「这份稿件已创建」的提交标记；中途失败只留下无主目录。
    write_replace_atomically(_task_path(root, writing_id), render_task(fields, records).encode("utf-8"))
    return task_detail(root, writing_id)


def save_draft(root: Path, writing_id: str, body: dict[str, Any]) -> dict[str, Any]:
    writing_id = _assert_id(writing_id)
    outline = read_outline(root, writing_id)
    current_version = int(read_manifest(root, writing_id).get("current_version") or 0)
    try:
        base_version = int(body.get("base_version"))
    except (TypeError, ValueError):
        raise WritingStoreError("base_version 必须是整数")
    if base_version != current_version:
        raise WritingConflictError("草稿版本与当前文稿不一致，未覆盖远端内容。", current_version)
    raw_sections = body.get("sections")
    if not isinstance(raw_sections, list):
        raise WritingStoreError("sections 必须是数组")
    if len(raw_sections) > MAX_DRAFT_SECTIONS:
        raise WritingStoreError("章节数量超过上限")
    allowed = {int(section["no"]) for section in outline["sections"]}
    sections: list[dict[str, Any]] = []
    total = 0
    seen: set[int] = set()
    for item in raw_sections:
        if not isinstance(item, dict) or not isinstance(item.get("section_no"), int):
            raise WritingStoreError("章节项缺少 section_no")
        no = int(item["section_no"])
        if no not in allowed:
            raise WritingStoreError("章节编号不在大纲中：%d" % no)
        if no in seen:
            raise WritingStoreError("章节编号重复：%d" % no)
        seen.add(no)
        content = str(item.get("content") or "")
        if len(content) > MAX_SECTION_CHARS:
            raise WritingStoreError("单章正文超过 %d 字" % MAX_SECTION_CHARS)
        total += len(content)
        if total > MAX_TOTAL_CHARS:
            raise WritingStoreError("草稿总字数超过上限")
        sections.append({"section_no": no, "content": content})
    stamp = utc_iso8601(time.time())
    draft = {
        "schema": DRAFT_SCHEMA,
        "writing_id": writing_id,
        "base_version": current_version,
        "updated_at": stamp,
        "sections": sections,
    }
    directory = _document_dir(root, writing_id)
    directory.mkdir(parents=True, exist_ok=True)
    write_replace_atomically(
        directory / DRAFT_FILE,
        (json.dumps(draft, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )
    _, _, task_raw = read_task(root, writing_id)
    write_replace_atomically(
        _task_path(root, writing_id),
        _rewrite_task(task_raw, {"updated_at": _yaml(stamp)}).encode("utf-8"),
    )
    return {
        "writing_id": writing_id,
        "base_version": current_version,
        "current_version": current_version,
        "has_conflict": False,
        "updated_at": stamp,
        "section_count": len(sections),
    }


def update_title(root: Path, writing_id: str, body: dict[str, Any]) -> dict[str, Any]:
    writing_id = _assert_id(writing_id)
    title = re.sub(r"\s+", " ", str(body.get("title") or "")).strip()[:MAX_TITLE_CHARS]
    if not title:
        raise WritingStoreError("标题不能为空")
    fields, _, raw = read_task(root, writing_id)
    if fields.get("status") in ("已归档", "已取消"):
        raise WritingStoreError("已归档或已取消的稿件不能改标题")
    stamp = utc_iso8601(time.time())
    write_replace_atomically(
        _task_path(root, writing_id),
        _rewrite_task(
            raw,
            {"title": _yaml(title), "updated_at": _yaml(stamp)},
            "- %s | 编辑 | 标题" % stamp,
        ).encode("utf-8"),
    )
    _sync_outline_title(root, writing_id, title, stamp)
    updated, _, _ = read_task(root, writing_id)
    return {"task": _public_task(updated)}


def _sync_outline_title(root: Path, writing_id: str, title: str, stamp: str) -> None:
    """同步已确认大纲的标题，与桌面端保持一致。"""
    path = _document_dir(root, writing_id) / OUTLINE_FILE
    if not path.exists():
        return
    raw = _read_text(path, "大纲")
    front = ""
    if raw.lstrip("\ufeff").startswith("---\n"):
        front, body = _split_frontmatter(raw)
    else:
        body = raw
    lines = body.split("\n")
    replaced = False
    for index, line in enumerate(lines):
        if line.startswith("# "):
            if line[2:].strip() == title:
                return
            lines[index] = "# " + title
            replaced = True
            break
    if not replaced:
        return
    canonical = "\n".join(lines).rstrip("\n")
    content_sha256 = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    if front:
        updated_front: list[str] = []
        for line in front.split("\n"):
            if line.startswith("updated_at:"):
                updated_front.append("updated_at: " + _yaml(stamp))
            elif line.startswith("content_sha256:"):
                updated_front.append("content_sha256: " + _yaml(content_sha256))
            else:
                updated_front.append(line)
        rendered = "---\n" + "\n".join(updated_front) + "\n---\n\n" + canonical + "\n"
    else:
        rendered = canonical + "\n"
    write_replace_atomically(path, rendered.encode("utf-8"))


def _assistant_path(root: Path, writing_id: str) -> Path:
    return _document_dir(root, writing_id) / ASSISTANT_FILE


def list_assistant_messages(root: Path, writing_id: str) -> dict[str, Any]:
    writing_id = _assert_id(writing_id)
    read_task(root, writing_id)  # 确认任务存在
    path = _assistant_path(root, writing_id)
    if not path.exists():
        return {"messages": [], "truncated": False}
    if path.is_symlink() or not path.is_file():
        raise WritingStoreError("助手日志不是普通文件")
    messages: list[dict[str, Any]] = []
    for line in _read_text(path, "助手日志").splitlines():
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        text = item.get("text")
        if role not in ("user", "assistant") or not isinstance(text, str) or not text.strip():
            continue
        messages.append(
            {
                "at": str(item.get("at") or ""),
                "role": role,
                "text": text,
                "action": item.get("action"),
                "result": item.get("result"),
                "model": item.get("model"),
            }
        )
    total = len(messages)
    truncated = total > MAX_ASSISTANT_MESSAGES
    if truncated:
        messages = messages[-MAX_ASSISTANT_MESSAGES:]
    return {"messages": messages, "truncated": truncated, "total": total}


def append_assistant_message(root: Path, writing_id: str, body: dict[str, Any]) -> dict[str, Any]:
    writing_id = _assert_id(writing_id)
    read_task(root, writing_id)
    role = str(body.get("role") or "").strip()
    text = str(body.get("text") or "")
    if role not in ("user", "assistant"):
        raise WritingStoreError("消息角色只能是 user 或 assistant")
    if not text.strip():
        raise WritingStoreError("消息内容不能为空")
    if len(text) > MAX_TEXT_CHARS:
        raise WritingStoreError("单条助手消息过长")
    message = {
        "at": utc_iso8601(time.time()),
        "role": role,
        "text": text,
        "action": None,
        "result": None,
        "model": body.get("model"),
    }
    path = _assistant_path(root, writing_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and (path.is_symlink() or not path.is_file()):
        raise WritingStoreError("助手日志不是普通文件")
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(message, ensure_ascii=False) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    history = list_assistant_messages(root, writing_id)
    if int(history.get("total") or len(history["messages"])) > MAX_ASSISTANT_MESSAGES:
        kept = history["messages"][-MAX_ASSISTANT_MESSAGES:]
        write_replace_atomically(
            path,
            ("\n".join(json.dumps(item, ensure_ascii=False) for item in kept) + "\n").encode("utf-8"),
        )
        history = {"messages": kept, "truncated": True, "total": len(kept)}
    return history


def delete_task(root: Path, writing_id: str) -> dict[str, Any]:
    """软删写作作品：任务文件与文稿目录整体移入 .trash，绝不 unlink。"""
    writing_id = _assert_id(writing_id)
    read_task(root, writing_id)
    task_path = _task_path(root, writing_id)
    trash = root / ".trash" / WRITING_DIR
    archived_task = soft_delete_to_trash(task_path, trash, writing_id)
    directory = _document_dir(root, writing_id)
    archived_dir = None
    if directory.is_dir() and not directory.is_symlink():
        archived_dir = trash / (writing_id + ".dir")
        attempt = 1
        while archived_dir.exists():
            archived_dir = trash / (writing_id + ".dir-" + str(attempt))
            attempt += 1
        os.replace(directory, archived_dir)
    return {
        "writing_id": writing_id,
        "task_trash": str(archived_task),
        "dir_trash": str(archived_dir) if archived_dir else None,
    }
