from __future__ import annotations

import io
import json
import time

import pytest

from omnidesk_engine import serve as serve_module
from omnidesk_engine.contract import EngineError, EngineErrorCode, TaskState
from omnidesk_engine.process_owner import claim_ownership, release_ownership
from omnidesk_engine.web_gateway import (
    EventBus,
    GatewayEngineService,
    build_initialize_params,
    engine_error_envelope,
)

from .conftest import FakeAdapter, make_config, launch


def test_login_and_csrf_contract(gateway) -> None:
    client = gateway.client()
    status, payload, headers = client.login()
    assert status == 200
    assert payload["ok"] is True
    assert "set-cookie" in headers
    status, payload, headers = client.request("GET", "/api/auth/csrf")
    assert status == 200
    assert payload["csrf"] == client.csrf


def test_init_uses_server_side_values(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("POST", "/api/init", {"cwd": "/tmp/evil", "dsh": {"cli_entry": "/tmp/evil"}})
    assert status == 200
    assert payload["engine"]["engine_kind"] == "web-api"
    params = build_initialize_params(gateway.app.config)
    assert params["cwd"] == gateway.app.config.engine.engine_dir
    assert params["dsh"]["cli_entry"] == gateway.app.config.engine.cli_entry
    assert params["dsh"]["channel"] == "web-api"


def test_all_engine_routes_contract(gateway) -> None:
    client = gateway.client()
    assert client.login()[0] == 200
    workspace = gateway.app.config.paths.workspace_roots[0]

    status, receipt, _ = client.request(
        "POST", "/api/tasks", {"workspace_dir": workspace, "prompt_text": "hello", "intent": "chat"}
    )
    assert status == 200
    task_id = receipt["omni_task_id"]
    assert receipt["status"] == "queued"

    status, payload, _ = client.request("GET", "/api/tasks/" + task_id + "/status")
    assert status == 200
    assert payload["omni_task_id"] == task_id
    assert payload["status"] == "queued"

    status, payload, _ = client.request("GET", "/api/tasks/" + task_id + "/result")
    assert status == 200
    assert payload["content"] == "hello"
    assert payload["form"] == "complete"

    status, payload, _ = client.request("GET", "/api/tasks/" + task_id + "/result-text")
    assert status == 200
    assert payload["content"] == "hello"

    status, payload, _ = client.request("POST", "/api/tasks/" + task_id + "/cancel", {"timeout_seconds": 5})
    assert status == 200
    assert payload["phase"] == "confirmed_cancelled"

    status, payload, _ = client.request("POST", "/api/tasks/" + task_id + "/recover", {})
    assert status == 200
    assert payload["status"]["status"] == "cancelled"

    status, payload, _ = client.request(
        "POST", "/api/approvals", {"omni_task_id": task_id, "approval_id": "appr-1", "allow": True}
    )
    assert status == 200
    assert payload["pending_approvals"] == 0

    status, payload, _ = client.request(
        "POST",
        "/api/questions",
        {
            "omni_task_id": task_id,
            "question_id": "q-1",
            "answers": [{"id": "q1", "selected": ["a"]}],
        },
    )
    assert status == 200
    assert payload["question_id"] == "q-1"

    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 200
    assert payload["total"] == 1
    assert payload["groups"][0]["workspace_token"] == "tok-1"

    status, payload, _ = client.request(
        "POST", "/api/sessions/sess-1/recover", {"workspace_token": "tok-1"}
    )
    assert status == 200
    assert payload["engine_session_id"] == "sess-1"
    assert payload["resumed"] is True

    status, payload, _ = client.request("POST", "/api/sessions/sess-1/fork", {"at_seq": 3})
    assert status == 200
    assert payload["engine_session_id"] == "sess-1-child"
    assert payload["at_seq"] == 3

    status, payload, _ = client.request("GET", "/api/task-records?limit=20")
    assert status == 200
    assert payload["limit"] == 20
    assert payload["records"][0]["omni_task_id"] == task_id

    status, payload, _ = client.request("GET", "/api/models")
    assert status == 200
    assert payload["models"][0]["id"] == "m1"

    gateway.fake.add_task(
        "omni-contract-stream",
        state=TaskState.SUCCEEDED,
        events=[("task_started", {}), ("text_delta", {"text": "done"})],
    )
    events = client.read_sse("/api/events?after=omni-contract-stream:0", limit=2)
    assert [event["seq"] for event in events] == [1, 2]
    assert events[0]["type"] == "task_started"


def test_engine_error_mapping(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("GET", "/api/tasks/omni-missing/status")
    assert status == 404
    assert payload["error"]["code"] == "unknown_task"

    status, payload, _ = client.request("POST", "/api/tasks/omni-cancel-fail/cancel", {})
    assert status == 409
    assert payload["error"]["code"] == "cancel_failed"

    status, payload, _ = client.request("POST", "/api/tasks/omni-recover-fail/recover", {})
    assert status == 409
    assert payload["error"]["code"] == "recover_failed"

    status, payload, _ = client.request("POST", "/api/sessions/sess-no-fork/fork", {})
    assert status == 501
    assert payload["error"]["code"] == "unsupported"

    status, payload, _ = client.request("POST", "/api/approvals", {"omni_task_id": "x"})
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"


def test_missing_engine_is_503(gateway) -> None:
    client = gateway.client()
    client.login()
    service = gateway.app.service
    previous = service._adapter
    service._adapter = None
    try:
        status, payload, _ = client.request("GET", "/api/sessions")
        assert status == 503
        assert payload["error"]["code"] == "engine_unavailable"
    finally:
        service._adapter = previous


def test_models_unsupported_on_acp(gateway) -> None:
    client = gateway.client()
    client.login()
    service = gateway.app.service
    previous = service._channel
    service._channel = "acp"
    try:
        status, payload, _ = client.request("GET", "/api/models")
        assert status == 501
        assert payload["error"]["code"] == "unsupported"
    finally:
        service._channel = previous


def test_unknown_route_and_method() -> None:
    assert engine_error_envelope(
        {"error": {"code": -32000, "data": {"engine_error_code": "unknown_session"}}}
    )[0] == 404
    status, envelope = engine_error_envelope(
        {"error": {"code": -32000, "data": {"engine_error_code": "timeout"}}}
    )
    assert status == 504
    assert envelope["error"]["code"] == "timeout"
    status, envelope = engine_error_envelope({"error": {"code": -32602}})
    assert status == 400
    assert envelope["error"]["code"] == "invalid_argument"


def test_engine_fail_preserves_real_message_and_error_code() -> None:
    stdout = io.StringIO()
    service = serve_module.EngineService(stdin=io.StringIO(), stdout=stdout)
    service._fail(
        7,
        EngineError(
            EngineErrorCode.INVALID_ARGUMENT,
            "tool-presentation (@deepseek-ai/dsh-agent-tool-presentation): never started",
        ),
    )
    frame = json.loads(stdout.getvalue())
    assert frame["id"] == 7
    assert frame["error"]["code"] == -32000
    assert frame["error"]["message"] == (
        "tool-presentation (@deepseek-ai/dsh-agent-tool-presentation): never started"
    )
    assert frame["error"]["data"]["engine_error_code"] == "invalid_argument"


def test_unknown_route_404(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("GET", "/api/does-not-exist")
    assert status == 404
    assert payload["error"]["code"] == "NOT_FOUND"
    status, payload, _ = client.request("GET", "/api/tasks")
    assert status == 405


@pytest.mark.parametrize(
    ("code", "status"),
    [
        ("invalid_argument", 400),
        ("unknown_task", 404),
        ("unknown_session", 404),
        ("cancel_failed", 409),
        ("recover_failed", 409),
        ("unsupported", 501),
        ("engine_unavailable", 503),
        ("timeout", 504),
        ("task_failed", 500),
        ("state_uncertain", 500),
        ("event_parse_error", 500),
        ("result_persist_failed", 500),
        ("protocol_incompatible", 500),
    ],
)
def test_engine_error_code_http_mapping(code: str, status: int) -> None:
    actual, envelope = engine_error_envelope(
        {"error": {"code": -32000, "data": {"engine_error_code": code}}}
    )
    assert actual == status
    assert envelope["error"]["code"] == code


class _FakeDshFactory:
    def __init__(self, adapter) -> None:
        self.adapter = adapter

    def for_dsh(self, *args, **kwargs):
        return self.adapter


def test_init_route_runs_with_adopted_ownership(tmp_path, fake, monkeypatch) -> None:
    config = make_config(tmp_path)
    bus = EventBus()
    service = GatewayEngineService(bus)
    claim_ownership(config.engine.state_dir, config.engine.channel)
    service.adopt_ownership(config.engine.state_dir)
    monkeypatch.setattr(serve_module, "WebApiAdapter", _FakeDshFactory(fake))
    harness = launch(config, fake, service)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request("POST", "/api/init", {"cwd": "/tmp/evil"})
        assert status == 200, payload
        assert payload["engine"]["engine_kind"] == "web-api"
        assert service.initialized is True
    finally:
        harness.close()
    assert not (tmp_path / "engine-state" / "owner.json").exists()


def test_init_owner_conflict_is_503(tmp_path, monkeypatch) -> None:
    class ConflictingAdapter(FakeAdapter):
        def initialize(self):
            raise EngineError(EngineErrorCode.ENGINE_UNAVAILABLE, "instance conflict")

    fake = ConflictingAdapter()
    config = make_config(tmp_path)
    bus = EventBus()
    service = GatewayEngineService(bus)
    claim_ownership(config.engine.state_dir, config.engine.channel)
    service.adopt_ownership(config.engine.state_dir)
    monkeypatch.setattr(serve_module, "WebApiAdapter", _FakeDshFactory(fake))
    harness = launch(config, fake, service)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request("POST", "/api/init", {})
        assert status == 503
        assert payload["error"]["code"] == "engine_unavailable"
    finally:
        harness.close()


def test_shutdown_is_not_a_route(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("POST", "/api/shutdown", {})
    assert status == 404
    assert gateway.fake.shutdown_called is False


def test_static_ui_is_served(gateway) -> None:
    client = gateway.client()
    status, body, headers = client.request("GET", "/")
    assert status == 200
    assert "OmniDesk" in body and "<title>" in body
    assert "script-src 'self'" in headers["content-security-policy"]
    status, body, headers = client.request("GET", "/app.js")
    assert status == 200
    assert "connectEvents" in body
