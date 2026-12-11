"""Web 会话持久化：分类与对话轮次。

数据单独落在网关配置旁的 ``<gateway-config.json>.web-sessions.json``，
不修改网关配置或 runtime 数据。文件固定 0600，写入采用临时文件 + 原子替换。
"""

from __future__ import annotations

import copy
import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Optional


MAX_TURNS = 200
MAX_TURN_CHARS = 200000
MAX_CATEGORY_CHARS = 64
TURN_ROLES = ("user", "assistant")
MAX_DELETED_IDS = 500


class SessionTranscriptStore:
    """按引擎会话保存分类与轮次；所有操作串行化并原子落盘。"""

    def __init__(self, path: str) -> None:
        self._path = Path(path)
        self._lock = threading.Lock()
        self._data: dict[str, Any] = self._empty()
        self.load()

    @property
    def path(self) -> Path:
        return self._path

    @staticmethod
    def _empty() -> dict[str, Any]:
        return {"version": 1, "sessions": {}, "deleted_session_ids": []}

    def load(self) -> None:
        with self._lock:
            try:
                raw = self._path.read_bytes()
            except FileNotFoundError:
                self._data = self._empty()
                return
            try:
                value = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._backup_corrupt(raw)
                return
            if not self._valid_payload(value):
                self._backup_corrupt(raw)
                return
            # 旧档案没有 deleted_session_ids；补默认值避免列表过滤报错。
            if not isinstance(value.get("deleted_session_ids"), list):
                value["deleted_session_ids"] = []
            self._data = value
            try:
                os.chmod(self._path, 0o600)
            except OSError:
                pass

    def get_category(self, session_id: str) -> Optional[str]:
        with self._lock:
            session = self._session(session_id)
            if session is None:
                return None
            category = session.get("category")
            return category if isinstance(category, str) and category else None

    def set_category(self, session_id: str, category: str) -> None:
        if not isinstance(session_id, str) or not session_id:
            raise ValueError("session_id 必须是非空字符串")
        if not isinstance(category, str):
            raise ValueError("category 必须是字符串")
        category = category.strip()
        if not category or len(category) > MAX_CATEGORY_CHARS:
            raise ValueError("category 长度必须在 1 到 64 字符之间")
        with self._lock:
            data = copy.deepcopy(self._data)
            session = self._ensure_session(data, session_id)
            session["category"] = category
            session["updated_at"] = time.time()
            self._write_data(data)
            self._data = data

    def list_turns(self, session_id: str) -> list[dict[str, Any]]:
        with self._lock:
            session = self._session(session_id)
            if session is None:
                return []
            turns = session.get("turns")
            if not isinstance(turns, list):
                return []
            return [dict(turn) for turn in turns if isinstance(turn, dict)]

    def append_turn(self, session_id: str, task_id: str, role: str, text: str) -> int:
        if not isinstance(session_id, str) or not session_id:
            raise ValueError("session_id 必须是非空字符串")
        if not isinstance(task_id, str) or not task_id:
            raise ValueError("task_id 必须是非空字符串")
        if role not in TURN_ROLES:
            raise ValueError("role 只能是 user 或 assistant")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("text 必须是非空字符串")
        if len(text) > MAX_TURN_CHARS:
            raise ValueError("text 长度不得超过 200000 字符")
        with self._lock:
            session = self._session(session_id)
            turns = session.get("turns") if session is not None else None
            if isinstance(turns, list) and any(
                turn.get("task_id") == task_id and turn.get("role") == role
                for turn in turns
                if isinstance(turn, dict)
            ):
                return len(turns)
            data = copy.deepcopy(self._data)
            session = self._ensure_session(data, session_id)
            turns = session["turns"]
            turns.append(
                {
                    "task_id": task_id,
                    "role": role,
                    "text": text,
                    "at": time.time(),
                }
            )
            if len(turns) > MAX_TURNS:
                session["turns"] = turns[-MAX_TURNS:]
            session["updated_at"] = time.time()
            self._write_data(data)
            self._data = data
            return len(session["turns"])

    def delete_session(self, session_id: str) -> dict[str, Any]:
        """删除 Web 会话的本地镜像（分类与轮次）；不触碰引擎侧会话。"""
        if not isinstance(session_id, str) or not session_id:
            raise ValueError("session_id 必须是非空字符串")
        with self._lock:
            data = copy.deepcopy(self._data)
            sessions = data.get("sessions")
            session = sessions.get(session_id) if isinstance(sessions, dict) else None
            if not isinstance(session, dict):
                raise KeyError(session_id)
            turns = session.get("turns")
            removed = len(turns) if isinstance(turns, list) else 0
            sessions.pop(session_id, None)
            deleted = data.get("deleted_session_ids")
            if isinstance(deleted, list) and session_id not in deleted:
                deleted.append(session_id)
                if len(deleted) > MAX_DELETED_IDS:
                    del deleted[:len(deleted) - MAX_DELETED_IDS]
            self._write_data(data)
            self._data = data
            return {"session_id": session_id, "removed_turns": removed}

    def deleted_ids(self) -> list[str]:
        with self._lock:
            ids = self._data.get("deleted_session_ids")
            return list(ids) if isinstance(ids, list) else []

    def _session(self, session_id: str) -> Optional[dict[str, Any]]:
        if not isinstance(session_id, str):
            return None
        sessions = self._data.get("sessions")
        if not isinstance(sessions, dict):
            return None
        session = sessions.get(session_id)
        return session if isinstance(session, dict) else None

    def _ensure_session(self, data: dict[str, Any], session_id: str) -> dict[str, Any]:
        sessions = data["sessions"]
        session = sessions.get(session_id)
        if not isinstance(session, dict):
            session = {"category": None, "updated_at": time.time(), "turns": []}
            sessions[session_id] = session
        if not isinstance(session.get("turns"), list):
            session["turns"] = []
        session.setdefault("category", None)
        session.setdefault("updated_at", time.time())
        return session

    @classmethod
    def _valid_payload(cls, value: Any) -> bool:
        if not isinstance(value, dict) or value.get("version") != 1:
            return False
        sessions = value.get("sessions")
        if not isinstance(sessions, dict):
            return False
        for session in sessions.values():
            if not isinstance(session, dict):
                return False
            category = session.get("category")
            if category is not None and not isinstance(category, str):
                return False
            turns = session.get("turns")
            if not isinstance(turns, list):
                return False
            for turn in turns:
                if not isinstance(turn, dict):
                    return False
                if turn.get("role") not in TURN_ROLES:
                    return False
                if not isinstance(turn.get("task_id"), str) or not turn.get("task_id"):
                    return False
                if not isinstance(turn.get("text"), str):
                    return False
        return True

    def _backup_corrupt(self, raw: bytes) -> None:
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
        backup = self._path.with_name(self._path.name + ".corrupt-" + stamp)
        counter = 2
        while backup.exists():
            backup = self._path.with_name(self._path.name + ".corrupt-" + stamp + "-" + str(counter))
            counter += 1
        fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
        finally:
            os.chmod(backup, 0o600)
        self._data = self._empty()
        self._write_data(self._data)

    def _write_data(self, data: dict[str, Any]) -> None:
        parent = self._path.parent
        parent.mkdir(parents=True, exist_ok=True)
        temporary = ""
        try:
            fd, temporary = tempfile.mkstemp(
                prefix="." + self._path.name + "-",
                suffix=".tmp",
                dir=str(parent),
            )
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, ensure_ascii=False, separators=(",", ":"))
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(temporary, 0o600)
            os.replace(temporary, self._path)
            temporary = ""
            os.chmod(self._path, 0o600)
            try:
                directory_fd = os.open(parent, os.O_RDONLY)
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
            except OSError:
                pass
        except OSError:
            if temporary:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass
            raise
