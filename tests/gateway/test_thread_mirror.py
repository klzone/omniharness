from __future__ import annotations

import json
import stat
import time
from dataclasses import replace
from pathlib import Path

from omnidesk_engine.gateway_threads import mirror_thread_id, sync_session_threads

from .conftest import FakeAdapter, launch, make_config


def _session(
    session_id: str,
    *,
    title: str | None = "移动端会话",
    created_at: float | None = 1_700_000_000.0,
    updated_at: float | None = 1_700_000_100.0,
) -> dict:
    return {
        "engine_session_id": session_id,
        "title": title,
        "created_at": created_at,
        "updated_at": updated_at,
    }


def _payload(*sessions: dict) -> dict:
    return {"groups": [{"workspace_label": "Demo", "sessions": list(sessions)}]}


def _turns(*items: tuple[str, str]) -> list[dict]:
    return [
        {"task_id": "task-" + str(index), "role": role, "text": text, "at": time.time()}
        for index, (role, text) in enumerate(items, start=1)
    ]


def _sync(
    app_root: Path,
    payload: dict,
    turns: dict[str, list[dict]],
    categories: dict[str, str | None],
) -> int:
    return sync_session_threads(
        app_root,
        payload,
        lambda session_id: turns.get(session_id, []),
        lambda session_id: categories.get(session_id),
    )


def _thread_path(app_root: Path, session_id: str) -> Path:
    return app_root / "threads" / "_unassigned" / (mirror_thread_id(session_id) + ".json")


def test_mirror_writes_thread_schema(tmp_path: Path) -> None:
    app_root = tmp_path / "app"
    app_root.mkdir()
    payload = _payload(_session("sid/with?unsafe:chars"))
    turns = {"sid/with?unsafe:chars": _turns(("user", "帮我整理本周工作"), ("assistant", "好的"))}
    categories = {"sid/with?unsafe:chars": "weekly"}

    written = _sync(app_root, payload, turns, categories)

    assert written == 1
    path = _thread_path(app_root, "sid/with?unsafe:chars")
    assert path.is_file()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    thread = json.loads(path.read_text(encoding="utf-8"))
    assert thread["version"] == 1
    assert thread["id"] == "web-sidwithunsafechars"
    assert len(thread["id"]) <= 64
    assert thread["tag"] == "weekly"
    assert thread["title"] == "移动端会话"
    assert thread["engineSessionId"] == "sid/with?unsafe:chars"
    assert thread["preset"] == "plain"
    assert thread["projectPath"] is None
    assert thread["forkOrigin"] is None
    assert thread["inflightTaskId"] is None
    assert thread["createdAt"] == 1_700_000_000_000
    assert thread["updatedAt"] == 1_700_000_100_000
    assert thread["messages"] == [
        {"id": "t-1", "role": "user", "text": "帮我整理本周工作"},
        {"id": "t-2", "role": "assistant", "text": "好的"},
    ]


def test_title_falls_back_to_first_user_turn_and_invalid_tag_is_plain(tmp_path: Path) -> None:
    app_root = tmp_path / "app"
    app_root.mkdir()
    payload = _payload(_session("sid-title", title=None))
    turns = {"sid-title": _turns(("user", "这" * 80), ("assistant", "收到"))}
    categories = {"sid-title": "not-a-category"}

    _sync(app_root, payload, turns, categories)

    thread = json.loads(_thread_path(app_root, "sid-title").read_text(encoding="utf-8"))
    assert thread["tag"] == "plain"
    assert thread["title"] == "这" * 60


def test_internal_sessions_are_skipped(tmp_path: Path) -> None:
    app_root = tmp_path / "app"
    app_root.mkdir()
    payload = _payload(_session("sid-internal"))
    turns = {"sid-internal": _turns(("user", "内部会话"))}
    categories = {"sid-internal": "__internal__"}

    written = _sync(app_root, payload, turns, categories)

    assert written == 0
    assert not _thread_path(app_root, "sid-internal").exists()


def test_existing_desktop_thread_is_not_overwritten(tmp_path: Path) -> None:
    app_root = tmp_path / "app"
    app_root.mkdir()
    existing_dir = app_root / "threads" / "project-demo"
    existing_dir.mkdir(parents=True)
    existing = existing_dir / "desktop-thread.json"
    original = json.dumps(
        {
            "version": 1,
            "id": "desktop-thread",
            "tag": "project",
            "title": "桌面已有",
            "messages": [],
            "createdAt": 1,
            "updatedAt": 1,
            "engineSessionId": "sid-existing",
            "forkOrigin": None,
            "inflightTaskId": None,
            "preset": "plain",
            "projectPath": None,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    existing.write_bytes(original)

    payload = _payload(_session("sid-existing", title="Web 覆盖尝试"))
    turns = {"sid-existing": _turns(("user", "不要覆盖"))}
    categories = {"sid-existing": "writing"}
    written = _sync(app_root, payload, turns, categories)

    assert written == 0
    assert existing.read_bytes() == original
    assert not _thread_path(app_root, "sid-existing").exists()


def test_repeated_sync_does_not_rewrite_identical_bytes(tmp_path: Path) -> None:
    app_root = tmp_path / "app"
    app_root.mkdir()
    payload = _payload(_session("sid-repeat"))
    turns = {"sid-repeat": _turns(("user", "重复调用"))}
    categories = {"sid-repeat": "plain"}

    assert _sync(app_root, payload, turns, categories) == 1
    path = _thread_path(app_root, "sid-repeat")
    first_bytes = path.read_bytes()
    first_mtime = path.stat().st_mtime_ns

    assert _sync(app_root, payload, turns, categories) == 0

    assert path.read_bytes() == first_bytes
    assert path.stat().st_mtime_ns == first_mtime


def test_missing_app_root_is_ignored(tmp_path: Path) -> None:
    app_root = tmp_path / "missing-app"
    payload = _payload(_session("sid-missing"))
    turns = {"sid-missing": _turns(("user", "没有应用根"))}
    categories = {"sid-missing": "plain"}

    assert _sync(app_root, payload, turns, categories) == 0
    assert not (app_root / "threads").exists()


def test_mirror_thread_id_is_bounded_and_safe() -> None:
    session_id = "../" * 30 + "abc-DEF_123"
    thread_id = mirror_thread_id(session_id)
    assert thread_id.startswith("web-")
    assert len(thread_id) <= 64
    assert set(thread_id) <= set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")


def test_get_sessions_mirrors_web_thread(tmp_path: Path) -> None:
    app_root = tmp_path / "app"
    (app_root / "config" / "gateway").mkdir(parents=True)
    config = make_config(tmp_path)
    config = replace(config, path=str(app_root / "config" / "gateway" / "gateway-config.json"))
    harness = launch(config, FakeAdapter())
    try:
        client = harness.client()
        assert client.login()[0] == 200
        status, receipt, _ = client.request(
            "POST",
            "/api/tasks",
            {
                "workspace_dir": config.paths.workspace_roots[0],
                "prompt_text": "移动端发起的会话",
                "intent": "chat",
                "category": "writing",
            },
        )
        assert status == 200
        session_id = receipt["engine_session_id"]
        status, payload, _ = client.request("GET", "/api/sessions")
        assert status == 200
        thread = json.loads(
            (app_root / "threads" / "_unassigned" / (mirror_thread_id(session_id) + ".json"))
            .read_text(encoding="utf-8")
        )
        assert thread["tag"] == "writing"
        assert thread["title"] == "移动端发起的会话"
        assert thread["engineSessionId"] == session_id
    finally:
        harness.close()
