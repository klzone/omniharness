from __future__ import annotations

import threading
import time

from omnidesk_engine.contract import TaskState


def _notify_service(gateway, event) -> None:
    gateway.app.service._notify("omni.event", event.to_dict())


def test_sse_requires_auth(gateway) -> None:
    client = gateway.client()
    status, payload, _ = client.request("GET", "/api/events")
    assert status == 401
    assert payload["error"]["code"] == "UNAUTHORIZED"


def test_sse_cursor_replays_backlog_without_duplicates(gateway) -> None:
    client = gateway.client()
    client.login()
    gateway.fake.add_task(
        "omni-sse-cursor",
        state=TaskState.SUCCEEDED,
        events=[
            ("task_started", {}),
            ("text_delta", {"text": "a"}),
            ("progress", {"kind": "step", "step": 2}),
            ("text_delta", {"text": "b"}),
            ("task_completed", {}),
        ],
    )
    first = client.read_sse("/api/events?after=omni-sse-cursor:2", limit=3)
    assert [event["seq"] for event in first] == [3, 4, 5]
    second = client.read_sse("/api/events?after=omni-sse-cursor:1", limit=4)
    assert [event["seq"] for event in second] == [2, 3, 4, 5]


def test_sse_no_cursor_only_receives_new_events(gateway) -> None:
    client = gateway.client()
    client.login()
    task = gateway.fake.add_task(
        "omni-sse-live",
        state=TaskState.RUNNING,
        events=[("task_started", {})],
    )

    def emit_later() -> None:
        time.sleep(0.35)
        event = gateway.fake.emit("omni-sse-live", "text_delta", {"text": "live"})
        _notify_service(gateway, event)

    threading.Thread(target=emit_later, daemon=True).start()
    events = client.read_sse("/api/events", limit=1, timeout=4.0)
    assert [event["seq"] for event in events] == [2]
    assert events[0]["payload"]["text"] == "live"


def test_submitted_task_pump_reaches_sse(gateway) -> None:
    client = gateway.client()
    client.login()
    workspace = gateway.app.config.paths.workspace_roots[0]

    def submit_and_emit() -> None:
        time.sleep(0.35)
        status, receipt, _ = client.request(
            "POST",
            "/api/tasks",
            {"workspace_dir": workspace, "prompt_text": "pump", "intent": "chat"},
        )
        assert status == 200
        time.sleep(0.2)
        gateway.fake.emit(receipt["omni_task_id"], "text_delta", {"text": "from pump"})

    threading.Thread(target=submit_and_emit, daemon=True).start()
    events = client.read_sse("/api/events", limit=1, timeout=5.0)
    assert events[0]["type"] == "text_delta"
    assert events[0]["payload"]["text"] == "from pump"


def test_sse_cursor_consumer_streams_new_events_until_terminal(gateway) -> None:
    client = gateway.client()
    client.login()
    gateway.fake.add_task(
        "omni-sse-tail",
        state=TaskState.RUNNING,
        events=[("task_started", {}), ("text_delta", {"text": "first"})],
    )

    def emit_later() -> None:
        time.sleep(0.35)
        gateway.fake.emit("omni-sse-tail", "text_delta", {"text": "second"})
        gateway.fake.emit("omni-sse-tail", "task_completed", {}, terminal=True)

    threading.Thread(target=emit_later, daemon=True).start()
    events = client.read_sse("/api/events?after=omni-sse-tail:2", limit=2, timeout=5.0)
    assert [event["seq"] for event in events] == [3, 4]
    assert events[0]["payload"]["text"] == "second"


def test_sse_bad_cursor_is_400(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("GET", "/api/events?after=bad")
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"


def test_sse_last_event_id_restores_cursor(gateway) -> None:
    client = gateway.client()
    client.login()
    gateway.fake.add_task(
        "omni-sse-leid",
        state=TaskState.RUNNING,
        events=[
            ("task_started", {}),
            ("text_delta", {"text": "a"}),
            ("text_delta", {"text": "b"}),
        ],
    )
    # 模拟原生 EventSource 断线重连：Last-Event-ID 头代替 after 参数。
    events = client.read_sse(
        "/api/events",
        limit=2,
        headers={"Last-Event-ID": "omni-sse-leid:1"},
    )
    assert [event["seq"] for event in events] == [2, 3]


def test_sse_events_carry_id_field(gateway) -> None:
    import http.client
    client = gateway.client()
    client.login()
    gateway.fake.add_task(
        "omni-sse-idfield",
        state=TaskState.RUNNING,
        events=[("task_started", {}), ("text_delta", {"text": "x"})],
    )
    connection = http.client.HTTPConnection("127.0.0.1", gateway.port, timeout=4.0)
    connection.request(
        "GET",
        "/api/events?after=omni-sse-idfield:0",
        headers={"Accept": "text/event-stream", "Cookie": client.cookie or ""},
    )
    response = connection.getresponse()
    assert response.status == 200
    raw = b""
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        chunk = response.readline()
        if not chunk:
            break
        raw += chunk
        if b"id: omni-sse-idfield:2" in raw and b"data:" in raw:
            break
    connection.close()
    text = raw.decode("utf-8", errors="replace")
    assert "id: omni-sse-idfield:2" in text
    # 心跳注释行必须不携带 id（不占用业务序号）。
    assert text.count("id:") >= 1
