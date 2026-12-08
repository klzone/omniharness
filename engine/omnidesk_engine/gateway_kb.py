"""知识库远程读写层（Web Gateway 业务域）。

复用 desktop/src-tauri/src/knowledge_vault.rs 的边界规范：
  * 根来自 Gateway 配置（paths.knowledge_root），服务器侧固定，远程不可传；
  * 仅 .md/.markdown/.txt 文件；深度 ≤ 12；跳过隐藏目录与禁止目录；单文件 ≤ 2MB；
  * 支持浏览（树）、详情（frontmatter + 正文）、关键词搜索，以及经路径沙箱与乐观锁保护的新建/保存/软删；
  * 双链 [[...]] 原样保留在正文中，不做展开解析。

知识图谱与 AI 检索索引依赖桌面 Rust 侧构建，本层不复制图谱索引逻辑；
图谱数据结构（related_knowledge 链接、双链）在详情中原文可见。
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
    check_optimistic_lock,
    write_new_atomically,
    write_replace_atomically,
)

VAULT_NOTE_EXTS = (".md", ".markdown", ".txt")
VAULT_MAX_DEPTH = 12
VAULT_MAX_FILES = 2000
VAULT_MAX_NOTE_BYTES = 2 * 1024 * 1024
VAULT_EXCLUDED_DIRS = {".trash", ".history", ".candidates", "node_modules", ".git", ".obsidian", "target", "dist"}

# frontmatter 简易解析：本库卡片由 AI 生成，tags/sources/date 等字段按
# YAML 行格式解析；解析失败不阻塞浏览（降级为无 frontmatter 的纯文本）。
_FRONTMATTER_RE = re.compile(r"^---\s*\n(.*?)\n---\s*\n?", re.DOTALL)


class KnowledgeVaultError(Exception):
    """路径越界或文件不合法。"""


def _is_excluded(name: str) -> bool:
    return name in VAULT_EXCLUDED_DIRS or name.startswith(".")


def _iter_notes(root: Path) -> list:
    notes = []
    root_resolved = root.resolve()

    def walk(directory: Path, depth: int) -> None:
        if depth > VAULT_MAX_DEPTH or len(notes) >= VAULT_MAX_FILES:
            return
        try:
            entries = sorted(directory.iterdir())
        except OSError:
            return
        for entry in entries:
            if len(notes) >= VAULT_MAX_FILES:
                return
            name = entry.name
            if entry.is_symlink():
                continue
            if entry.is_dir():
                if not _is_excluded(name):
                    walk(entry, depth + 1)
                continue
            if entry.suffix.lower() not in VAULT_NOTE_EXTS:
                continue
            try:
                if entry.stat().st_size > VAULT_MAX_NOTE_BYTES:
                    continue
                resolved = entry.resolve()
                if not str(resolved).startswith(str(root_resolved)):
                    continue
                rel = resolved.relative_to(root_resolved)
                notes.append((str(rel), entry))
            except (OSError, ValueError):
                continue

    walk(root, 0)
    return notes


def _parse_note(raw: str) -> dict:
    match = _FRONTMATTER_RE.match(raw)
    meta: dict = {}
    if match:
        for line in match.group(1).split("\n"):
            key, sep, value = line.partition(":")
            if not sep:
                continue
            key = key.strip()
            value = value.strip()
            if value.startswith("[") and value.endswith("]"):
                inner = value[1:-1].strip()
                meta[key] = [v.strip().strip("\"'") for v in inner.split(",") if v.strip()] if inner else []
            else:
                meta[key] = value.strip("\"'")
        body = raw[match.end():]
    else:
        body = raw
    return {"meta": meta, "body": body.strip()}


def _note_summary(path: Path, rel: str = "") -> dict:
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {"path": rel or path.name, "rel_path": rel, "title": "", "excerpt": ""}
    parsed = _parse_note(raw)
    meta = parsed["meta"]
    title = str(meta.get("title") or path.stem)
    excerpt = parsed["body"][:120].replace("\n", " ")
    return {"path": rel or path.name, "rel_path": rel, "title": title, "excerpt": excerpt}


def vault_browse(knowledge_root: str) -> dict:
    root = Path(knowledge_root)
    if not root.is_dir():
        raise KnowledgeVaultError("知识库根不存在：" + knowledge_root)
    tree: dict = {}
    count = 0
    for rel, path in _iter_notes(root):
        parts = rel.split("/")
        node = tree
        for part in parts[:-1]:
            node = node.setdefault("dirs", {}).setdefault(part, {})
        node.setdefault("notes", []).append(_note_summary(path, rel))
        count += 1
    return {"tree": tree, "total": count}


def vault_read(knowledge_root: str, rel_path: str) -> dict:
    root = Path(knowledge_root).resolve()
    if not root.is_dir():
        raise KnowledgeVaultError("知识库根不存在")
    if rel_path.startswith("/") or ".." in rel_path.split("/"):
        raise KnowledgeVaultError("路径不合法")
    # 逐段检查：拒绝隐藏目录/排除目录（.trash/.history/.candidates 等）
    # 与 symlink 段（Gemini 审计 P1：隐藏文件越权读取）。
    parts = Path(rel_path).parts
    if not parts or any(_is_excluded(part) for part in parts[:-1]) or _is_excluded(parts[-1]) and parts[-1].lower() not in VAULT_NOTE_EXTS and parts[-1].startswith("."):
        raise KnowledgeVaultError("路径包含不允许的目录")
    target = (root / rel_path)
    # 逐级检查：root 到 target 之间每一级（含最终文件）都不得是 symlink
    # （防子目录软链指向 .trash 等排除目录的绕过）。
    cursor = root
    for part in parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise KnowledgeVaultError("路径含 symlink，拒绝访问")
    resolved = target.resolve()
    # 同前缀兄弟目录穿越防护（Gemini 审计 P1）：用 os.path.commonpath 而非 startswith。
    import os
    if os.path.commonpath([str(root), str(resolved)]) != str(root):
        raise KnowledgeVaultError("路径越界")
    if resolved.suffix.lower() not in VAULT_NOTE_EXTS:
        raise KnowledgeVaultError("仅支持 Markdown/文本文件")
    if not resolved.is_file():
        raise KnowledgeVaultError("笔记不存在")
    if target.stat().st_size > VAULT_MAX_NOTE_BYTES:
        raise KnowledgeVaultError("笔记过大")
    raw = target.read_text(encoding="utf-8", errors="replace")
    parsed = _parse_note(raw)
    return {
        "path": rel_path,
        "rel_path": rel_path,
        "meta": parsed["meta"],
        "body": parsed["body"],
        "raw": raw,
        "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        "title": str(parsed["meta"].get("title") or target.stem),
    }


def vault_search(knowledge_root: str, keyword: str, *, limit: int = 50) -> list:
    keyword = keyword.strip().lower()
    if not keyword:
        return []
    root = Path(knowledge_root)
    if not root.is_dir():
        raise KnowledgeVaultError("知识库根不存在")
    results = []
    for rel, path in _iter_notes(root):
        if len(results) >= limit:
            break
        try:
            raw = path.read_text(encoding="utf-8", errors="replace").lower()
        except OSError:
            continue
        if keyword in raw or keyword in rel.lower():
            summary = _note_summary(path, rel)
            results.append(summary)
    return results


# ============================ Stage 1 写操作 ============================


def _validate_rel_path(rel_path: str) -> list:
    """写路径安全校验：白名单扩展名、拒绝 ..、隐藏段与排除目录、深度限制。"""
    rel = (rel_path or "").strip().replace("\\", "/")
    if not rel or rel.startswith("/"):
        raise KnowledgeVaultError("路径不合法")
    parts = rel.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise KnowledgeVaultError("路径不合法")
    if len(parts) > VAULT_MAX_DEPTH:
        raise KnowledgeVaultError("路径层级超过上限（" + str(VAULT_MAX_DEPTH) + "）")
    for index, part in enumerate(parts):
        if part.startswith("."):
            raise KnowledgeVaultError("路径含隐藏目录/文件")
        if index < len(parts) - 1 and part in VAULT_EXCLUDED_DIRS:
            raise KnowledgeVaultError("路径含禁止目录：" + part)
    if parts[-1].rsplit(".", 1)[-1].lower() not in ("md", "markdown", "txt"):
        raise KnowledgeVaultError("仅支持 .md / .markdown / .txt 文件")
    return parts


def _safe_target(knowledge_root: str, parts: list) -> Path:
    """逐段解析并检查 symlink + commonpath，返回最终目标路径。"""
    root = Path(knowledge_root).resolve()
    cursor = root
    for part in parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise KnowledgeVaultError("路径含 symlink，拒绝写入")
    resolved = cursor.resolve()
    if os.path.commonpath([str(root), str(resolved)]) != str(root):
        raise KnowledgeVaultError("路径越界")
    return resolved


def create_note(knowledge_root: str, payload: dict) -> dict:
    """新建笔记：自动创建白名单内普通子目录；目标已存在返回 409。"""
    parts = _validate_rel_path(str(payload.get("rel_path") or ""))
    content = str(payload.get("content") or "")
    if len(content.encode("utf-8")) > VAULT_MAX_NOTE_BYTES:
        raise KnowledgeVaultError("笔记内容超过 2MB 上限")
    target = _safe_target(knowledge_root, parts)
    if target.exists() or target.is_symlink():
        raise ConflictError("笔记已存在：" + "/".join(parts))
    write_new_atomically(target, content.encode("utf-8"))
    return {"rel_path": "/".join(parts), "title": target.stem, "sha256": hashlib.sha256(content.encode("utf-8")).hexdigest()}


def save_note(knowledge_root: str, payload: dict) -> dict:
    """保存笔记：expected_sha256 不匹配抛 ConflictError（409）。"""
    parts = _validate_rel_path(str(payload.get("rel_path") or ""))
    content = str(payload.get("content") or "")
    if len(content.encode("utf-8")) > VAULT_MAX_NOTE_BYTES:
        raise KnowledgeVaultError("笔记内容超过 2MB 上限")
    target = _safe_target(knowledge_root, parts)
    if not target.is_file():
        raise KnowledgeVaultError("笔记不存在：" + "/".join(parts))
    check_optimistic_lock(target, payload.get("expected_sha256"))
    write_replace_atomically(target, content.encode("utf-8"))
    return {"rel_path": "/".join(parts), "title": target.stem, "content": content, "sha256": hashlib.sha256(content.encode("utf-8")).hexdigest()}


def delete_note(knowledge_root: str, payload: dict) -> dict:
    """软删除笔记到 <knowledge_root>/.trash/<原相对路径>.<stamp>.md。"""
    parts = _validate_rel_path(str(payload.get("rel_path") or ""))
    target = _safe_target(knowledge_root, parts)
    if not target.is_file():
        raise KnowledgeVaultError("笔记不存在：" + "/".join(parts))
    check_optimistic_lock(target, payload.get("expected_sha256"))
    root = Path(knowledge_root).resolve()
    trash_dir = root / ".trash"
    # 保留原相对路径结构：目录段进 .trash 下同名子目录；文件名加时间戳。
    stem = parts[-1]
    stamp = str(int(time.time()))
    archived_name = stem.rsplit(".", 1)[0] + "." + stamp + "." + stem.rsplit(".", 1)[1]
    trash_target = trash_dir.joinpath(*parts[:-1]) / archived_name
    trash_target.parent.mkdir(parents=True, exist_ok=True)
    attempt = 0
    while trash_target.exists() or trash_target.is_symlink():
        attempt += 1
        trash_target = trash_dir.joinpath(*parts[:-1]) / (stem.rsplit(".", 1)[0] + "." + stamp + "-" + str(attempt) + "." + stem.rsplit(".", 1)[1])
    os.replace(target, trash_target)
    return {"archived_path": str(trash_target.relative_to(root))}

