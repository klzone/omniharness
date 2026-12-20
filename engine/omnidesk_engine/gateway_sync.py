"""OmniDesk Gateway 增量同步核心（夜间规划 M3）。

职责边界：
  * 只在 5 个白名单域根内做 manifest / 读取 / 原子写入 / 软删除；
  * 路径只接受规范化的相对路径，拒绝隐藏项、回收站、索引与运行时数据；
  * 复用 gateway_fs 的原子写入、乐观锁与软删语义，不 physical unlink 用户文件。

仅依赖标准库，可脱离 HTTP 层单独单测。
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import os
import stat
import threading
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
from .gateway_path_policy import check_path


SYNC_MAX_FILE_BYTES = 20 * 1024 * 1024
SYNC_MAX_FILES_PER_SCOPE = 20000
SYNC_BUNDLE_MAX_BYTES = 64 * 1024 * 1024
# 20MB 文件的 standard base64 约 26.7MB，留出 JSON 包装余量。
SYNC_MAX_BODY_BYTES = 32 * 1024 * 1024

# 素材上传走独立的新建语义：单文件 15MB，base64 后约 20MB，留 JSON 余量。
UPLOAD_MAX_FILE_BYTES = 15 * 1024 * 1024
UPLOAD_MAX_BODY_BYTES = 22 * 1024 * 1024

SCOPE_NAMES = (
    "knowledge",
    "writing",
    "worklog",
    "tasks",
    "materials",
    "work",
    "library",
    "artifacts",
    "reading",
)

_IGNORED_DIRS = frozenset(
    {
        ".trash",
        ".history",
        ".candidates",
        ".git",
        ".obsidian",
        "__pycache__",
        "node_modules",
        "target",
        "dist",
    }
)
_IGNORED_NAMES = frozenset(
    {
        ".ds_store",
        "thumbs.db",
        "desktop.ini",
        "owner.json",
        "events.jsonl",
        "credentials",
        "dsh-home",
        "agents-home",
        "engine-state",
    }
)
_IGNORED_SUFFIXES = (
    ".sqlite",
    ".sqlite-wal",
    ".sqlite-shm",
    ".db",
    ".db-wal",
    ".db-shm",
    ".bak",
    ".pyc",
    ".tmp",
    ".orig",
    ".log",
)

FINAL_ARTIFACT_SUFFIXES = frozenset(
    {
        ".docx",
        ".doc",
        ".pdf",
        ".pptx",
        ".ppt",
        ".xlsx",
        ".xls",
        ".md",
        ".txt",
        ".rtf",
        ".odt",
        ".ods",
        ".odp",
        ".html",
        ".htm",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".svg",
    }
)
ARTIFACT_SKIP_DIRS = frozenset(
    {"staging", "fonts", "diag", "scripts", "node_modules", "__pycache__", "dist", "target"}
)

_HASH_CACHE_LOCK = threading.Lock()
_HASH_CACHE: dict[str, tuple[int, int, str]] = {}
_HASH_CACHE_MAX = 50_000


class SyncError(Exception):
    """同步层的可预期错误基类。"""


class SyncPathError(SyncError):
    """相对路径越界、不规范或命中忽略清单。"""


class SyncScopeTooLarge(SyncError):
    """单个同步域文件数超过上限。"""


class FileTooLarge(SyncError):
    """上传内容超过单文件大小上限。"""


class SyncPayloadError(SyncError):
    """上传内容不是合法 base64。"""


class SyncConflictError(ConflictError):
    """乐观锁冲突，并携带当前文件哈希供客户端刷新。"""

    def __init__(self, message: str, *, current_sha256: str = "") -> None:
        super().__init__(message)
        self.current_sha256 = current_sha256


def _workspace_root(config_paths: Any) -> Optional[Path]:
    roots = getattr(config_paths, "workspace_roots", ()) or ()
    if not roots or not roots[0]:
        return None
    return Path(roots[0])


def resolve_scope_root(config_paths: Any, scope: str) -> Optional[Path]:
    """把一个同步域名解析为服务器侧固定根；未配置时返回 None。"""
    workspace = _workspace_root(config_paths)
    if scope == "knowledge":
        configured = getattr(config_paths, "knowledge_root", "") or ""
        return Path(configured) if configured else None
    if scope == "writing":
        configured = getattr(config_paths, "writing_root", "") or ""
        if configured:
            return Path(configured)
        return workspace / "写作" if workspace is not None else None
    if scope == "worklog":
        return workspace / "工作记录" if workspace is not None else None
    if scope == "tasks":
        return workspace / "任务" if workspace is not None else None
    if scope == "materials":
        configured = getattr(config_paths, "materials_root", "") or ""
        if configured:
            return Path(configured)
        return workspace / "素材篮" if workspace is not None else None
    if scope == "work":
        return workspace
    if scope == "library":
        configured = getattr(config_paths, "library_root", "") or ""
        if configured:
            return Path(configured)
        knowledge = getattr(config_paths, "knowledge_root", "") or ""
        if knowledge and Path(knowledge).name == "知识库":
            return Path(knowledge).parent
        return None
    if scope == "artifacts":
        configured = getattr(config_paths, "artifacts_root", "") or ""
        if configured:
            return Path(configured)
        if workspace is not None and workspace.name == "work":
            return workspace.parent / "workspace" / "artifacts"
        return None
    if scope == "reading":
        configured = getattr(config_paths, "reading_root", "") or ""
        if configured:
            return Path(configured)
        if workspace is not None and workspace.name == "work":
            return workspace.parent / "reading"
        return None
    return None


def _ignored_segment(segment: str) -> bool:
    if not segment or segment.startswith(".") or segment.startswith("~$"):
        return True
    lowered = segment.lower()
    if ".win-conflict-" in lowered or ".bak-" in lowered or ".tmp-" in lowered:
        return True
    if lowered.startswith("first-align-backup-"):
        return True
    if lowered in _IGNORED_DIRS or lowered in _IGNORED_NAMES:
        return True
    return any(lowered.endswith(suffix) for suffix in _IGNORED_SUFFIXES)


def _is_excluded_reading_path(rel_path: str) -> bool:
    return (
        rel_path.startswith("rss/")
        or rel_path.startswith("books/rss-")
        or rel_path.startswith("meta/rss-")
        or rel_path.startswith("exports/")
    )


def _is_final_artifact(rel_path: str) -> bool:
    parts = rel_path.split("/")
    if not parts:
        return False
    suffix = Path(parts[-1]).suffix.lower()
    if suffix not in FINAL_ARTIFACT_SUFFIXES:
        return False
    for segment in parts[:-1]:
        lowered = segment.lower()
        if (
            lowered in ARTIFACT_SKIP_DIRS
            or lowered.endswith("-src")
            or lowered.endswith("_src")
        ):
            return False
    return True


def _is_writing_versions_dir(scope: str, rel_dir: str) -> bool:
    parts = rel_dir.split("/")
    if scope == "work":
        return len(parts) >= 3 and parts[0] == "写作" and parts[2] == "versions"
    if scope == "writing":
        return len(parts) >= 2 and parts[1] == "versions"
    return False


def _is_writing_versions_path(scope: str, rel_path: str) -> bool:
    parts = rel_path.split("/")
    if scope == "work":
        return len(parts) >= 4 and parts[0] == "写作" and parts[2] == "versions"
    if scope == "writing":
        return len(parts) >= 3 and parts[1] == "versions"
    return False


def _is_filtered_dir(scope: str, rel_dir: str) -> bool:
    if scope == "reading":
        return (
            rel_dir == "rss"
            or rel_dir.startswith("rss/")
            or rel_dir == "exports"
            or rel_dir.startswith("exports/")
        )
    if scope == "artifacts":
        lowered = rel_dir.rsplit("/", 1)[-1].lower()
        return (
            lowered in ARTIFACT_SKIP_DIRS
            or lowered.endswith("-src")
            or lowered.endswith("_src")
        )
    if scope in ("work", "writing"):
        return _is_writing_versions_dir(scope, rel_dir)
    return False


def _is_filtered_path(scope: str, rel_path: str) -> bool:
    if scope == "reading":
        return _is_excluded_reading_path(rel_path)
    if scope == "artifacts":
        return not _is_final_artifact(rel_path)
    if scope in ("work", "writing"):
        return _is_writing_versions_path(scope, rel_path)
    return False


def validate_sync_rel_path(rel_path: Any) -> str:
    """校验同步相对路径；通过则原样返回，失败抛 SyncPathError。

    规则刻意保持保守：只接受 ``/`` 分隔、逐段规范的相对路径，不尝试
    自动修正 ``..``、空段或反斜杠，避免同一文件出现多种写法。
    """
    if not isinstance(rel_path, str):
        raise SyncPathError("rel_path 必须是字符串")
    if not rel_path:
        raise SyncPathError("rel_path 不能为空")
    if "\x00" in rel_path:
        raise SyncPathError("rel_path 含 NUL 字节")
    if rel_path.startswith("/") or rel_path.startswith("\\"):
        raise SyncPathError("rel_path 必须是相对路径")
    if "\\" in rel_path:
        raise SyncPathError("rel_path 只接受 / 分隔符")
    if os.path.isabs(rel_path):
        raise SyncPathError("rel_path 必须是相对路径")
    segments = rel_path.split("/")
    for segment in segments:
        if not segment:
            raise SyncPathError("rel_path 含空段")
        if segment in (".", ".."):
            raise SyncPathError("rel_path 含非法段")
        if _ignored_segment(segment):
            raise SyncPathError("rel_path 命中忽略清单：" + segment)
    return rel_path


def _resolve_target(root: Path, rel_path: Any) -> Path:
    rel = validate_sync_rel_path(rel_path)
    root_resolved = Path(os.path.realpath(str(root)))
    candidate = Path(os.path.abspath(str(root / Path(*rel.split("/")))))
    resolved = Path(os.path.realpath(str(candidate)))
    try:
        inside = os.path.commonpath([str(root_resolved), str(resolved)]) == str(root_resolved)
    except ValueError:
        inside = False
    if not inside:
        raise SyncPathError("rel_path 越出同步域根")
    decision = check_path(str(candidate), [str(root)])
    if not decision.allowed:
        raise SyncPathError("rel_path 未通过路径校验：" + decision.reason)
    return candidate


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sha256_file_cached(path: Path, size: int, mtime_ns: int) -> str:
    key = str(path)
    with _HASH_CACHE_LOCK:
        cached = _HASH_CACHE.get(key)
        if cached is not None and cached[0] == size and cached[1] == mtime_ns:
            return cached[2]
    digest = _sha256_file(path)
    with _HASH_CACHE_LOCK:
        if len(_HASH_CACHE) >= _HASH_CACHE_MAX:
            _HASH_CACHE.clear()
        _HASH_CACHE[key] = (size, mtime_ns, digest)
    return digest


def build_manifest(root: Path, scope: str) -> list[dict]:
    """生成域内文件清单；根不存在或不是目录时返回空清单。"""
    root_path = Path(root)
    if not root_path.is_dir():
        return []
    files: list[dict] = []
    for current, dirnames, filenames in os.walk(root_path, followlinks=False):
        kept_dirs: list[str] = []
        for name in dirnames:
            if _ignored_segment(name) or os.path.islink(os.path.join(current, name)):
                continue
            rel_dir = os.path.relpath(os.path.join(current, name), str(root_path)).replace(os.sep, "/")
            if _is_filtered_dir(scope, rel_dir):
                continue
            kept_dirs.append(name)
        dirnames[:] = kept_dirs
        for name in filenames:
            if _ignored_segment(name):
                continue
            full = Path(current) / name
            if full.is_symlink():
                continue
            try:
                info = full.stat()
            except OSError:
                continue
            if not stat.S_ISREG(info.st_mode):
                continue
            rel = os.path.relpath(str(full), str(root_path)).replace(os.sep, "/")
            if _is_filtered_path(scope, rel):
                continue
            try:
                digest = _sha256_file_cached(full, int(info.st_size), int(info.st_mtime_ns))
            except OSError:
                continue
            files.append(
                {
                    "rel_path": rel,
                    "sha256": digest,
                    "size": int(info.st_size),
                    "mtime": float(info.st_mtime),
                }
            )
            if len(files) > SYNC_MAX_FILES_PER_SCOPE:
                raise SyncScopeTooLarge(
                    "同步域 " + scope + " 文件数超过上限 " + str(SYNC_MAX_FILES_PER_SCOPE)
                )
    files.sort(key=lambda item: item["rel_path"])
    return files


def read_file_bytes(root: Path, rel_path: str) -> tuple[bytes, str, float]:
    target = _resolve_target(Path(root), rel_path)
    if target.is_symlink() or not target.is_file():
        raise FileNotFoundError("同步文件不存在")
    raw = target.read_bytes()
    return raw, hashlib.sha256(raw).hexdigest(), float(target.stat().st_mtime)


def write_file(
    root: Path,
    rel_path: str,
    content_b64: str,
    expected_sha256: Optional[str],
) -> dict:
    target = _resolve_target(Path(root), rel_path)
    if target.is_symlink() or target.is_dir():
        raise SyncPathError("rel_path 指向不可写目标")
    try:
        data = base64.b64decode(content_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SyncPayloadError("content_b64 不是合法 standard base64") from exc
    if len(data) > SYNC_MAX_FILE_BYTES:
        raise FileTooLarge("文件超过 20MB 上限")

    digest = hashlib.sha256(data).hexdigest()
    if target.exists():
        current = _sha256_file(target)
        if not expected_sha256:
            raise SyncConflictError("目标已存在，写入必须携带 expected_sha256", current_sha256=current)
        try:
            check_optimistic_lock(target, expected_sha256)
        except ConflictError as exc:
            raise SyncConflictError(str(exc), current_sha256=current) from exc
        write_replace_atomically(target, data)
    else:
        # 目标不存在时 expected 可以为空；并发新建撞车交给 TargetExistsError。
        write_new_atomically(target, data)

    info = target.stat()
    return {
        "rel_path": rel_path,
        "sha256": digest,
        "size": len(data),
        "mtime": float(info.st_mtime),
    }


def validate_root_filename(filename: Any) -> str:
    """校验上传文件名：只允许域根下的单段文件名，不接受子目录与穿越。"""
    if not isinstance(filename, str):
        raise SyncPathError("filename 必须是字符串")
    if not filename:
        raise SyncPathError("filename 不能为空")
    if "/" in filename or "\\" in filename:
        raise SyncPathError("filename 不能包含路径分隔符")
    if os.path.basename(filename) != filename:
        raise SyncPathError("filename 必须是纯文件名")
    return validate_sync_rel_path(filename)


def _unique_new_target(root: Path, filename: str) -> Path:
    """返回域根内尚未被占用的目标路径；重名按 stem-1.ext 递增。"""
    target = _resolve_target(Path(root), filename)
    if not os.path.lexists(str(target)):
        return target
    stem = target.stem
    suffix = target.suffix
    for counter in range(1, 10000):
        candidate = target.with_name(stem + "-" + str(counter) + suffix)
        if not os.path.lexists(str(candidate)):
            return candidate
    raise SyncPathError("同名文件过多，无法自动去重")


def write_new_file(
    root: Path,
    filename: str,
    content_b64: str,
    *,
    max_bytes: int = UPLOAD_MAX_FILE_BYTES,
) -> dict:
    """把上传内容写成一个新文件，存在同名时自动追加序号，绝不覆盖旧文件。"""
    rel_name = validate_root_filename(filename)
    if not isinstance(content_b64, str):
        raise SyncPayloadError("content_b64 必须是字符串")
    try:
        data = base64.b64decode(content_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SyncPayloadError("content_b64 不是合法 standard base64") from exc
    if len(data) > max_bytes:
        raise FileTooLarge("文件超过上传大小上限")

    target = _unique_new_target(Path(root), rel_name)
    # 竞态窗口很小：先算唯一名再原子新建，撞车时重新取一次序号。
    try:
        write_new_atomically(target, data)
    except TargetExistsError:
        target = _unique_new_target(Path(root), rel_name)
        write_new_atomically(target, data)

    info = target.stat()
    return {
        "ok": True,
        "rel_path": target.name,
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "mtime": float(info.st_mtime),
    }


def delete_file(root: Path, rel_path: str, expected_sha256: Optional[str]) -> dict:
    root_path = Path(root)
    target = _resolve_target(root_path, rel_path)
    if target.is_symlink():
        raise SyncPathError("rel_path 指向 symlink")
    if not target.is_file():
        raise FileNotFoundError("同步文件不存在")

    current = _sha256_file(target)
    if not expected_sha256:
        raise SyncConflictError("删除必须携带 expected_sha256", current_sha256=current)
    try:
        check_optimistic_lock(target, expected_sha256)
    except ConflictError as exc:
        raise SyncConflictError(str(exc), current_sha256=current) from exc

    trashed = soft_delete_to_trash(
        target,
        root_path / ".trash",
        target.stem,
        target.suffix,
    )
    try:
        trashed_rel = trashed.relative_to(root_path).as_posix()
    except ValueError:
        trashed_rel = str(trashed)
    return {"ok": True, "trashed_to": trashed_rel}
