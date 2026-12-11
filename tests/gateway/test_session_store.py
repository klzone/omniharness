from __future__ import annotations

import json
import stat
from pathlib import Path

import pytest

from omnidesk_engine.gateway_sessions import (
    MAX_TURNS,
    MAX_TURN_CHARS,
    SessionTranscriptStore,
)


def _store_path(tmp_path: Path) -> Path:
    return tmp_path / "gateway-config.json.web-sessions.json"


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def test_write_read_and_permissions(tmp_path: Path) -> None:
    path = _store_path(tmp_path)
    store = SessionTranscriptStore(str(path))

    store.set_category("sess-1", "weekly")
    assert store.get_category("sess-1") == "weekly"
    assert store.append_turn("sess-1", "task-1", "user", "整理本周工作") == 1
    assert store.append_turn("sess-1", "task-1", "assistant", "已完成") == 2

    assert _mode(path) == 0o600
    payload = json.loads(path.read_text(encoding="utf-8"))
    assert payload["version"] == 1
    assert payload["sessions"]["sess-1"]["category"] == "weekly"
    assert [turn["role"] for turn in payload["sessions"]["sess-1"]["turns"]] == ["user", "assistant"]

    reloaded = SessionTranscriptStore(str(path))
    assert reloaded.get_category("sess-1") == "weekly"
    turns = reloaded.list_turns("sess-1")
    assert [(turn["task_id"], turn["role"], turn["text"]) for turn in turns] == [
        ("task-1", "user", "整理本周工作"),
        ("task-1", "assistant", "已完成"),
    ]


def test_append_deduplicates_by_task_and_role(tmp_path: Path) -> None:
    store = SessionTranscriptStore(str(_store_path(tmp_path)))

    assert store.append_turn("sess-1", "task-1", "user", "第一版") == 1
    assert store.append_turn("sess-1", "task-1", "user", "重复提交") == 1
    assert store.append_turn("sess-1", "task-1", "assistant", "回答") == 2
    assert store.append_turn("sess-1", "task-1", "assistant", "重复回答") == 2

    turns = store.list_turns("sess-1")
    assert [turn["text"] for turn in turns] == ["第一版", "回答"]


def test_turn_limit_keeps_latest_200(tmp_path: Path) -> None:
    store = SessionTranscriptStore(str(_store_path(tmp_path)))
    for index in range(MAX_TURNS + 5):
        store.append_turn("sess-1", "task-" + str(index), "user", "内容" + str(index))

    turns = store.list_turns("sess-1")
    assert len(turns) == MAX_TURNS
    assert turns[0]["task_id"] == "task-5"
    assert turns[-1]["task_id"] == "task-204"


def test_text_limit(tmp_path: Path) -> None:
    store = SessionTranscriptStore(str(_store_path(tmp_path)))
    assert store.append_turn("sess-1", "task-ok", "assistant", "a" * MAX_TURN_CHARS) == 1
    with pytest.raises(ValueError):
        store.append_turn("sess-1", "task-too-long", "assistant", "a" * (MAX_TURN_CHARS + 1))
    with pytest.raises(ValueError):
        store.append_turn("sess-1", "task-empty", "assistant", "   ")


def test_corrupt_file_is_backed_up_and_rebuilt(tmp_path: Path) -> None:
    path = _store_path(tmp_path)
    original = "{not-json"
    path.write_text(original, encoding="utf-8")
    path.chmod(0o600)

    store = SessionTranscriptStore(str(path))
    assert store.get_category("sess-1") is None
    assert store.list_turns("sess-1") == []

    backups = list(tmp_path.glob(path.name + ".corrupt-*"))
    assert len(backups) == 1
    assert backups[0].read_text(encoding="utf-8") == original
    assert _mode(backups[0]) == 0o600
    assert _mode(path) == 0o600
    assert json.loads(path.read_text(encoding="utf-8")) == {
        "version": 1,
        "sessions": {},
        "deleted_session_ids": [],
    }
