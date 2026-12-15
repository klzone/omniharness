"""移动端写作来源：把来源写成桌面兼容的素材篮文件，并挂到写作任务。

文件格式与 desktop/src-tauri/src/material_store.rs 对齐（omnidesk.material.v1）。
移动端只创建“已确认”的用户来源，不复制桌面端的审核、候选和版本逻辑。
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Optional

from . import gateway_writing
from .gateway_fs import write_new_atomically

MATERIAL_SCHEMA = "omnidesk.material.v1"
MATERIALS_DIR = "素材篮"
MAX_TITLE_CHARS = 200
MAX_CONTENT_CHARS = 200_000
MAX_QUOTE_CHARS = 20_000
MAX_SOURCE_LOCATION_CHARS = 1_000
MAX_SOURCES_PER_BATCH = 20
MAX_TAGS = 12
MAX_TAG_CHARS = 24

MATERIAL_TYPES = {
    "工作事实",
    "工作成果",
    "数据素材",
    "经验做法",
    "典型案例",
    "问题不足",
    "制度依据",
    "工作计划",
    "领导部署",
    "特色亮点",
}
SOURCE_TYPES = {"work_record", "task", "project", "knowledge", "user"}


class MaterialError(Exception):
    """来源字段或写入不合法。"""


def _yaml(value: Any) -> str:
    if value is None:
        return "null"
    return json.dumps(str(value), ensure_ascii=False)


def _trim(value: Any, limit: int) -> str:
    return str(value or "").strip()[:limit]


def _material_path(root: Path, material_id: str) -> Path:
    path = root / (material_id + ".md")
    if path.is_symlink():
        raise MaterialError("拒绝读取符号链接素材")
    return path


def _split_frontmatter(raw: str) -> tuple[str, str]:
    text = raw.lstrip("\ufeff")
    if not text.startswith("---\n"):
        raise MaterialError("素材缺少 frontmatter 起始围栏")
    end = text.find("\n---\n", 4)
    if end < 0:
        raise MaterialError("素材 frontmatter 没有闭合围栏")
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


def _parse_material(raw: str) -> dict[str, Any]:
    front, body = _split_frontmatter(raw)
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
    fields["_body"] = body
    return fields


def _render_material(fields: dict[str, Any], at: str) -> str:
    lines = ["---"]
    for key in (
        "schema",
        "material_id",
        "title",
        "content",
        "material_type",
        "source_type",
        "source_id",
        "source_quote",
        "source_location",
    ):
        lines.append(key + ": " + _yaml(fields.get(key)))
    lines.append("related_task_ids: []")
    lines.append("related_project_id: null")
    lines.append("related_knowledge_ids: []")
    lines.append("event_date: null")
    lines.append("created_at: " + _yaml(at))
    lines.append("updated_at: " + _yaml(at))
    lines.append("confidence: 1.0")
    lines.append("review_status: " + _yaml("已确认"))
    lines.append("confirmation_status: " + _yaml("已确认"))
    tags = list(fields.get("tags") or [])
    if tags:
        lines.append("tags:")
        for tag in tags:
            lines.append("  - " + _yaml(tag))
    else:
        lines.append("tags: []")
    lines.extend(["---", "", "## 审核记录", ""])
    lines.append("- " + at + " | 创建 | ")
    lines.append("- " + at + " | 确认 | 移动端加入来源")
    return "\n".join(lines).rstrip("\n") + "\n"


def _new_material_id(root: Path, now: float) -> str:
    stamp = int(max(now, 0))
    pid = os.getpid()
    for index in range(1000):
        candidate = "m-%d-%d-%d" % (stamp, pid, index)
        if not _material_path(root, candidate).exists():
            return candidate
    raise MaterialError("无法生成不重复的素材编号")


def _public_source(fields: dict[str, Any]) -> dict[str, Any]:
    full_content = str(fields.get("content") or fields.get("source_quote") or "")
    content = full_content[:20_000]
    return {
        "material_id": str(fields.get("material_id") or ""),
        "title": str(fields.get("title") or "未命名来源"),
        "content": content,
        "truncated": len(full_content) > len(content),
        "excerpt": " ".join(content.split())[:240],
        "source_type": str(fields.get("source_type") or "user"),
        "source_id": str(fields.get("source_id") or "user"),
        "source_location": fields.get("source_location"),
        "created_at": fields.get("created_at"),
    }


def read_material(root: Path, material_id: str) -> dict[str, Any]:
    value = (material_id or "").strip()
    if not value or any(ch not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_" for ch in value):
        raise MaterialError("素材编号不合法")
    path = _material_path(root, value)
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise MaterialError("素材不存在：" + value)
    except OSError as exc:
        raise MaterialError("读取素材失败：" + str(exc))
    return _parse_material(raw)


def list_sources(materials_root: Path, writing_root: Path, writing_id: str) -> dict[str, Any]:
    task, _body, _raw = gateway_writing.read_task(writing_root, writing_id)
    sources: list[dict[str, Any]] = []
    missing: list[str] = []
    for material_id in task.get("selected_material_ids") or []:
        try:
            sources.append(_public_source(read_material(materials_root, str(material_id))))
        except MaterialError:
            missing.append(str(material_id))
    return {"sources": sources, "total": len(sources), "missing": missing}


def _normalize_source(item: Any) -> dict[str, Any]:
    if not isinstance(item, dict):
        raise MaterialError("来源必须是对象")
    title = _trim(item.get("title"), MAX_TITLE_CHARS)
    content = _trim(item.get("content"), MAX_CONTENT_CHARS)
    quote = _trim(item.get("source_quote"), MAX_QUOTE_CHARS) or content[:MAX_QUOTE_CHARS]
    if not title:
        title = "未命名来源"
    if not content:
        raise MaterialError("来源正文不能为空")
    material_type = str(item.get("material_type") or "工作事实").strip()
    if material_type not in MATERIAL_TYPES:
        raise MaterialError("素材类型不认识：" + material_type)
    source_type = str(item.get("source_type") or "user").strip()
    if source_type not in SOURCE_TYPES:
        raise MaterialError("来源类型不认识：" + source_type)
    source_location = _trim(item.get("source_location"), MAX_SOURCE_LOCATION_CHARS) or None
    tags = [str(tag).strip()[:MAX_TAG_CHARS] for tag in (item.get("tags") or []) if str(tag).strip()]
    return {
        "title": title,
        "content": content,
        "material_type": material_type,
        "source_type": source_type,
        "source_id": _trim(item.get("source_id"), 200) or "user",
        "source_quote": quote,
        "source_location": source_location,
        "tags": tags[:MAX_TAGS],
    }


def _dedupe_key(fields: dict[str, Any]) -> tuple[str, str, str]:
    return (
        str(fields.get("source_type") or ""),
        str(fields.get("source_id") or ""),
        str(fields.get("source_location") or fields.get("title") or ""),
    )


def add_sources(
    materials_root: Path,
    writing_root: Path,
    writing_id: str,
    payload: dict[str, Any],
    now: float,
) -> dict[str, Any]:
    task, _body, _raw = gateway_writing.read_task(writing_root, writing_id)
    items = payload.get("sources")
    if items is None:
        items = [payload]
    if not isinstance(items, list) or not items:
        raise MaterialError("至少提供一个来源")
    if len(items) > MAX_SOURCES_PER_BATCH:
        raise MaterialError("单次最多加入 %d 个来源" % MAX_SOURCES_PER_BATCH)

    existing_ids = [str(value) for value in (task.get("selected_material_ids") or [])]
    existing_keys: set[tuple[str, str, str]] = set()
    for material_id in existing_ids:
        try:
            existing_keys.add(_dedupe_key(read_material(materials_root, material_id)))
        except MaterialError:
            continue

    at = gateway_writing.utc_iso8601(now)
    added: list[dict[str, Any]] = []
    skipped: list[str] = []
    failed: list[dict[str, str]] = []
    new_ids: list[str] = []
    for index, raw_item in enumerate(items):
        try:
            normalized = _normalize_source(raw_item)
            key = _dedupe_key(normalized)
            if key in existing_keys:
                skipped.append(normalized["title"])
                continue
            material_id = _new_material_id(materials_root, now)
            normalized.update(
                {
                    "schema": MATERIAL_SCHEMA,
                    "material_id": material_id,
                }
            )
            path = _material_path(materials_root, material_id)
            write_new_atomically(path, _render_material(normalized, at).encode("utf-8"))
            existing_keys.add(key)
            new_ids.append(material_id)
            added.append(_public_source(normalized))
        except (MaterialError, OSError) as exc:
            failed.append({"index": str(index), "error": str(exc)})

    if new_ids:
        gateway_writing.set_selected_material_ids(
            writing_root,
            writing_id,
            existing_ids + new_ids,
            now,
            "移动端加入来源：" + "、".join(item["material_id"] for item in added),
        )
    listing = list_sources(materials_root, writing_root, writing_id)
    listing.update({"added": added, "skipped": skipped, "failed": failed})
    return listing


def remove_source(
    materials_root: Path,
    writing_root: Path,
    writing_id: str,
    material_id: str,
    now: float,
) -> dict[str, Any]:
    task, _body, _raw = gateway_writing.read_task(writing_root, writing_id)
    current = [str(value) for value in (task.get("selected_material_ids") or [])]
    target = str(material_id or "").strip()
    if target not in current:
        raise MaterialError("来源不在本稿中：" + target)
    gateway_writing.set_selected_material_ids(
        writing_root,
        writing_id,
        [value for value in current if value != target],
        now,
        "移动端移除来源：" + target,
    )
    return list_sources(materials_root, writing_root, writing_id)
