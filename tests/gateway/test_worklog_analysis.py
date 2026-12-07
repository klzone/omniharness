from __future__ import annotations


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


def test_internal_submission_sets_category_without_user_turn(gateway) -> None:
    client = _login(gateway)
    status, receipt, _ = client.request(
        "POST",
        "/api/tasks",
        {
            "workspace_dir": _workspace(gateway),
            "prompt_text": "分析提示词",
            "intent": "worklog-analyze",
            "category": "__internal__",
            "internal": True,
        },
    )
    assert status == 200
    session_id = receipt["engine_session_id"]

    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 200
    session = _find_session(payload, session_id)
    assert session is not None
    assert session["category"] == "__internal__"

    status, turns_payload, _ = client.request("GET", "/api/sessions/" + session_id + "/turns")
    assert status == 200
    assert turns_payload["category"] == "__internal__"
    assert turns_payload["turns"] == []


def test_normal_submission_still_persists_user_turn(gateway) -> None:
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

    status, turns_payload, _ = client.request("GET", "/api/sessions/" + session_id + "/turns")
    assert status == 200
    assert len(turns_payload["turns"]) == 1
    turn = turns_payload["turns"][0]
    assert turn["task_id"] == task_id
    assert turn["role"] == "user"
    assert turn["text"] == "整理本周工作"
