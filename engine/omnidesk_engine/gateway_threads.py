"""Web 会话镜像到桌面线程库。

桌面 App 从 <app_root>/threads/<project>/<id>.json 读取会话历史。Web 端
的会话只存在 DSH 与会话轮次存储里，需要把已经产生对话的会话镜像成桌面线程，
让本地终端也能看到移动端发起的对话。

边界：
  * 只镜像有轮次的会话，__internal__ 分类直接跳过；
  * 镜像 id 固定为 web-<安全字符>，不使用用户输入拼路径；
  * 桌面已有的同 engineSessionId 线程不覆盖；
  * 文件固定 0600，写入走同目录临时文件 + fsync + os.replace；
  * 内容字节未变化时不重复写盘。

仅依赖标准库。
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Optional


INTERNAL_CATEGORY = "__internal__"
VALID_TAGS = frozenset({"plain", "weekly", "writing", "project"})
SAFE_ID_CHARS = re.compile(r"[^A-Za-z0-9_-]")
MIRROR_PREFIX = "web-"
SAFE_ID_LIMIT = 40
THREAD_FILE_LIMIT = 8 * 1024 * 1024


TurnsGetter = Callable[[str], Iterable[Mapping[str, Any]]]
CategoryGetter = Callable[[str], Optional[str]]


def _iter_sessions(sessions_payload: Any) -> Iterable[Mapping[str, Any]]:
    """按 engine_session_id 去重，产出 GET /api/sessions 中的会话元数据。"""
    if not isinstance(sessions_payload, Mapping):
        return
    groups = sessions_payload.get("groups")
    if not isinstance(groups, list):
        return
    seen: set[str] = set()
    for group in groups:
        if not isinstance(group, Mapping):
            continue
        sessions = group.get("sessions")
        if not isinstance(sessions, list):
            continue
        for session in sessions:
            if not isinstance(session, Mapping):
                continue
            session_id = session.get("engine_session_id")
            if not isinstance(session_id, str) or not session_id or session_id in seen:
                continue
            seen.add(session_id)
            yield session


def mirror_thread_id(session_id: str) -> str:
    """由引擎会话 id 生成安全的桌面线程 id（总长最多 64）。"""
    safe = SAFE_ID_CHARS.sub("", session_id)[:SAFE_ID_LIMIT]
    return MIRROR_PREFIX + safe


def _thread_root(app_root: Path) -> Path:
    return app_root / "threads"


def _existing_session_threads(thread_root: Path) -> dict[str, str]:
    """扫描线程目录，返回 engineSessionId -> 线程 id 映射。"""
    found: dict[str, str] = {}
    if not thread_root.is_dir():
        return found
    for path in thread_root.rglob("*.json"):
        try:
            if path.is_symlink() or not path.is_file():
                continue
            if path.stat().st_size > THREAD_FILE_LIMIT:
                continue
            value = json.loads(path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(value, Mapping):
            continue
        session_id = value.get("engineSessionId")
        thread_id = value.get("id")
        if isinstance(session_id, str) and session_id:
            found.setdefault(session_id, thread_id if isinstance(thread_id, str) else "")
    return found


def _milliseconds(value: Any) -> int:
    """会话时间按秒存储时换算成毫秒；已是毫秒的值原样保留。"""
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
        return int(time.time() * 1000)
    if value >= 1_000_000_000_000:
        return int(value)
    return int(value * 1000)


def _valid_turn(turn: Any) -> bool:
    if not isinstance(turn, Mapping):
        return False
    if turn.get("role") not in ("user", "assistant"):
        return False
    return isinstance(turn.get("text"), str) and bool(turn.get("text"))


def _first_user_text(turns: Iterable[Mapping[str, Any]]) -> str:
    for turn in turns:
        if turn.get("role") == "user" and isinstance(turn.get("text"), str):
            return turn["text"].strip()[:60]
    return ""


def _thread_payload(
    session: Mapping[str, Any],
    session_id: str,
    turns: list[dict[str, Any]],
    category: Optional[str],
) -> dict[str, Any]:
    title = session.get("title")
    if not isinstance(title, str) or not title.strip():
        title = _first_user_text(turns)
    else:
        title = title.strip()
    message_list = [
        {"id": "t-" + str(index), "role": str(turn["role"]), "text": str(turn["text"])}
        for index, turn in enumerate(turns, start=1)
    ]
    tag = category if isinstance(category, str) and category in VALID_TAGS else "plain"
    created_at = _milliseconds(session.get("created_at"))
    updated_at = _milliseconds(session.get("updated_at") or session.get("created_at"))
    return {
        "version": 1,
        "id": mirror_thread_id(session_id),
        "tag": tag,
        "title": title,
        "messages": message_list,
        "createdAt": created_at,
        "updatedAt": updated_at,
        "engineSessionId": session_id,
        "forkOrigin": None,
        "inflightTaskId": None,
        "preset": "plain",
        "projectPath": None,
    }


def _encode_thread(thread: Mapping[str, Any]) -> bytes:
    return (json.dumps(thread, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _write_atomic(path: Path, data: bytes) -> None:
    directory = path.parent
    directory.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=directory)
    temporary = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp_name, 0o600)
        os.replace(temporary, path)
        os.chmod(path, 0o600)
    except OSError:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
        raise


def sync_session_threads(
    app_root: Any,
    sessions_payload: Any,
    turns_getter: TurnsGetter,
    category_getter: CategoryGetter,
) -> int:
    """把有轮次的 Web 会话镜像进 app_root/threads/_unassigned。

    返回本次实际写入的线程数。app_root 不存在时静默跳过。
    """
    root = Path(app_root)
    if not root.is_dir():
        return 0
    thread_root = _thread_root(root)
    (thread_root / "_unassigned").mkdir(parents=True, exist_ok=True)
    existing = _existing_session_threads(thread_root)
    written = 0
    for session in _iter_sessions(sessions_payload):
        session_id = str(session.get("engine_session_id") or "")
        if not session_id:
            continue
        try:
            raw_turns = list(turns_getter(session_id))
        except Exception:
            continue
        turns = [dict(turn) for turn in raw_turns if _valid_turn(turn)]
        if not turns:
            continue
        try:
            category = category_getter(session_id)
        except Exception:
            category = None
        if category == INTERNAL_CATEGORY:
            continue
        thread_id = mirror_thread_id(session_id)
        existing_id = existing.get(session_id)
        if existing_id is not None and existing_id != thread_id:
            # 桌面已有同会话线程（不同 id）：不覆盖。
            continue
        thread = _thread_payload(session, session_id, turns, category)
        data = _encode_thread(thread)
        target = thread_root / "_unassigned" / (thread_id + ".json")
        if target.exists():
            try:
                if target.is_symlink() or not target.is_file():
                    continue
                current = json.loads(target.read_bytes().decode("utf-8"))
                if not isinstance(current, Mapping):
                    continue
                if current.get("engineSessionId") != session_id:
                    continue
                if target.read_bytes() == data:
                    continue
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                continue
        _write_atomic(target, data)
        existing[session_id] = thread_id
        written += 1
    return written
