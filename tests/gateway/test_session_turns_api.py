from __future__ import annotations

import stat
from pathlib import Path

def _login(gateway):
    client = gateway.client()
    status, _, _ = client.login()
    assert status == 200
    return client


def _workspace(gateway) -> str:
    return gateway.app.config.paths.workspace_roots[0]


def _find_session(payload, session_id: str):
    for group in payload["groups"]:
        for session in group.get("sessions") or []:
            if session.get("engine_session_id") == session_id:
                return session
    return None


def test_submit_persists_category_and_user_turn(gateway) -> None:
    client = _login(gateway)
    status, receipt, _ = client.request(
        "POST",
        "/api/tasks",
        {
            "workspace_dir": _workspace(gateway),
            "prompt_text": "整理本周工作",
            "intent": "chat",
            "category": "weekly",
        },
    )
    assert status == 200
    session_id = receipt["engine_session_id"]
    task_id = receipt["omni_task_id"]

    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 200
    session = _find_session(payload, session_id)
    assert session is not None
    assert session["category"] == "weekly"

    status, turns_payload, _ = client.request("GET", "/api/sessions/" + session_id + "/turns")
    assert status == 200
    assert turns_payload["category"] == "weekly"
    assert len(turns_payload["turns"]) == 1
    assert turns_payload["turns"][0]["task_id"] == task_id
    assert turns_payload["turns"][0]["role"] == "user"
    assert turns_payload["turns"][0]["text"] == "整理本周工作"

    path = Path(gateway.app.config.path + ".web-sessions.json")
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_assistant_turn_roundtrip_and_dedupe(gateway) -> None:
    client = _login(gateway)
    status, receipt, _ = client.request(
        "POST",
        "/api/tasks",
        {"workspace_dir": _workspace(gateway), "prompt_text": "问题", "intent": "chat"},
    )
    assert status == 200
    session_id = receipt["engine_session_id"]
    task_id = receipt["omni_task_id"]

    body = {"task_id": task_id, "role": "assistant", "text": "## 结论\n已完成"}
    status, payload, _ = client.request("POST", "/api/sessions/" + session_id + "/turns", body)
    assert status == 200
    assert payload == {"ok": True, "count": 2}
    status, payload, _ = client.request("POST", "/api/sessions/" + session_id + "/turns", body)
    assert status == 200
    assert payload == {"ok": True, "count": 2}

    status, turns_payload, _ = client.request("GET", "/api/sessions/" + session_id + "/turns")
    assert status == 200
    assert [turn["role"] for turn in turns_payload["turns"]] == ["user", "assistant"]
    assert turns_payload["turns"][1]["text"] == "## 结论\n已完成"


def test_turn_validation_rejects_invalid_role_and_oversize_text(gateway) -> None:
    client = _login(gateway)
    session_id = "sess-1"
    status, payload, _ = client.request(
        "POST",
        "/api/sessions/" + session_id + "/turns",
        {"task_id": "task-x", "role": "system", "text": "内容"},
    )
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"

    status, payload, _ = client.request(
        "POST",
        "/api/sessions/" + session_id + "/turns",
        {"task_id": "task-x", "role": "assistant", "text": "a" * 200001},
    )
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"


def test_category_backfill_updates_sessions_list(gateway) -> None:
    client = _login(gateway)
    status, payload, _ = client.request(
        "POST", "/api/sessions/sess-1/category", {"category": "writing"}
    )
    assert status == 200
    assert payload == {"ok": True}

    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 200
    session = _find_session(payload, "sess-1")
    assert session is not None
    assert session["category"] == "writing"

    status, payload, _ = client.request("GET", "/api/sessions/sess-1/turns")
    assert status == 200
    assert payload == {"category": "writing", "turns": []}


def test_missing_session_returns_empty_turns(gateway) -> None:
    client = _login(gateway)
    status, payload, _ = client.request("GET", "/api/sessions/sess-empty/turns")
    assert status == 200
    assert payload == {"category": None, "turns": []}
