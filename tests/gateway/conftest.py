from __future__ import annotations

import http.client
import json
import os
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Optional

import pytest


REPO_ROOT = Path(__file__).resolve().parents[2]
ENGINE_ROOT = REPO_ROOT / "engine"
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from omnidesk_engine.contract import (  # noqa: E402
    CapabilityState,
    CancelPhase,
    EngineCapability,
    EngineDescriptor,
    EngineError,
    EngineErrorCode,
    EngineEvent,
    EventType,
    ResultForm,
    ResultIntegrity,
    TaskResult,
    TaskState,
    TaskStatus,
)
from omnidesk_engine.task_core import (  # noqa: E402
    CancelOutcome,
    SessionFork,
    SessionListing,
    SessionRecovery,
    SubmitTaskReceipt,
    SubmitTaskRequest,
    TaskLedgerListing,
    TaskRecordSummary,
    TaskRecovery,
)
from omnidesk_engine.web_gateway import (  # noqa: E402
    AuthConfig,
    EngineConfig,
    EventBus,
    GatewayApplication,
    GatewayConfig,
    GatewayEngineService,
    PathConfig,
    create_server,
)


def make_config(tmp_path: Path, **overrides: Any) -> GatewayConfig:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir(exist_ok=True)
    input_root = tmp_path / "inputs"
    input_root.mkdir(exist_ok=True)
    state_dir = tmp_path / "engine-state"
    state_dir.mkdir(exist_ok=True)
    values = {
        "path": str(tmp_path / "gateway-config.json"),
        "token": "test-token",
        "host": "127.0.0.1",
        "port": 0,
        "engine": EngineConfig(
            engine_dir=str(REPO_ROOT / "engine"),
            state_dir=str(state_dir),
            result_dir=str(state_dir / "results"),
            cli_entry=str(tmp_path / "fake-dsh.js"),
            channel="web-api",
            profile="web",
        ),
        "paths": PathConfig(
            workspace_roots=(str(workspace_root),),
            input_roots=(str(input_root), str(workspace_root)),
            result_root=str(state_dir / "results"),
            reject_symlinks=True,
        ),
        "auth": AuthConfig(cookie_name="omni_session_gateway", session_ttl_seconds=604800, cookie_secure=False),
        "allowed_origins": (),
        "requests_per_minute": 60,
        "static_dir": str(REPO_ROOT / "desktop" / "web"),
    }
    values.update(overrides)
    return GatewayConfig(**values)


@dataclass
class FakeRecord:
    omni_task_id: str
    state: TaskState = TaskState.QUEUED
    seq: int = 0
    events: list[EngineEvent] = field(default_factory=list)
    text: str = ""
    engine_session_id: Optional[str] = "sess-1"
    pending_approvals: int = 0
    engine_turn_end_seq: Optional[int] = None
    error_code: Optional[str] = None
    error_message: Optional[str] = None


class FakeAdapter:
    """只覆盖 EngineService 用到的方法；事件语义与 TaskCoreBase 对齐。"""

    engine_kind = "web-api"

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.records: dict[str, FakeRecord] = {}
        self.counter = 0
        self.shutdown_called = False
        self.model_calls = 0

    def initialize(self) -> EngineDescriptor:
        return EngineDescriptor(
            engine_kind="web-api",
            engine_version="fake-1",
            protocol_version="omnidesk-engine/1",
            compatibility="compatible",
            healthy=True,
            capabilities={
                EngineCapability.SUBMIT_TASK: CapabilityState.IMPLEMENTATION_SUPPORTED,
                EngineCapability.GET_TASK_STATUS: CapabilityState.IMPLEMENTATION_SUPPORTED,
                EngineCapability.STREAM_EVENTS: CapabilityState.IMPLEMENTATION_SUPPORTED,
                EngineCapability.GET_TASK_RESULT: CapabilityState.IMPLEMENTATION_SUPPORTED,
            },
        )

    def shutdown(self, *, mode: str = "graceful", grace_period: float = 5.0) -> Mapping[str, Any]:
        self.shutdown_called = True
        return {"mode": mode, "forced_terminate": False}

    def add_task(
        self,
        task_id: str,
        *,
        state: TaskState = TaskState.RUNNING,
        events: Optional[list[tuple[str, Mapping[str, Any]]]] = None,
        text: str = "",
    ) -> FakeRecord:
        record = FakeRecord(omni_task_id=task_id, state=state, text=text)
        with self.cond:
            self.records[task_id] = record
            for event_type, payload in events or []:
                record.seq += 1
                record.events.append(
                    EngineEvent(
                        omni_task_id=task_id,
                        seq=record.seq,
                        occurred_at=time.time(),
                        type=EventType(event_type),
                        payload=dict(payload),
                    )
                )
            self.cond.notify_all()
        return record

    def emit(self, task_id: str, event_type: str, payload: Mapping[str, Any], *, terminal: bool = False) -> EngineEvent:
        with self.cond:
            record = self.records[task_id]
            record.seq += 1
            event = EngineEvent(
                omni_task_id=task_id,
                seq=record.seq,
                occurred_at=time.time(),
                type=EventType(event_type),
                payload=dict(payload),
            )
            record.events.append(event)
            if event_type == "text_delta":
                record.text += str(payload.get("text") or "")
            if terminal:
                record.state = TaskState.SUCCEEDED
            self.cond.notify_all()
        return event

    def set_state(self, task_id: str, state: TaskState) -> None:
        with self.cond:
            self.records[task_id].state = state
            self.cond.notify_all()

    def _require(self, task_id: str) -> FakeRecord:
        record = self.records.get(task_id)
        if record is None:
            raise EngineError(EngineErrorCode.UNKNOWN_TASK, "unknown task", omni_task_id=task_id)
        return record

    def submit_task(self, request: SubmitTaskRequest) -> SubmitTaskReceipt:
        if not request.intent or not isinstance(request.intent, str):
            raise EngineError(EngineErrorCode.INVALID_ARGUMENT, "intent must be a non-empty string")
        if not request.workspace_dir:
            raise EngineError(EngineErrorCode.INVALID_ARGUMENT, "workspace_dir is required")
        with self.cond:
            self.counter += 1
            task_id = request.omni_task_id or "omni-fake-" + str(self.counter)
            record = FakeRecord(
                omni_task_id=task_id,
                state=TaskState.QUEUED,
                text=request.prompt_text or "fake result",
                engine_session_id=request.engine_session_id or "sess-1",
            )
            self.records[task_id] = record
            self.cond.notify_all()
        return SubmitTaskReceipt(
            omni_task_id=task_id,
            status=TaskState.QUEUED,
            accepted_at=time.time(),
            engine_session_id=record.engine_session_id,
            session_mode="continued" if request.engine_session_id else "new",
        )

    def get_task_status(self, omni_task_id: str) -> TaskStatus:
        record = self._require(omni_task_id)
        with self.lock:
            return TaskStatus(
                omni_task_id=record.omni_task_id,
                status=record.state,
                evidence_source="engine_terminal" if record.state in {
                    TaskState.SUCCEEDED, TaskState.FAILED, TaskState.CANCELLED,
                    TaskState.INTERRUPTED, TaskState.UNKNOWN,
                } else "process_state",
                since=time.time(),
                last_event_seq=record.seq,
                partial_output_size=len(record.text),
                engine_session_id=record.engine_session_id,
                pending_approvals=record.pending_approvals,
                engine_turn_end_seq=record.engine_turn_end_seq,
            )

    def stream_events(
        self,
        omni_task_id: str,
        *,
        poll_interval: float = 0.05,
        timeout: Optional[float] = None,
        until_terminal: bool = True,
        include_backlog: bool = True,
        after_seq: Optional[int] = None,
    ):
        record = self._require(omni_task_id)
        index = 0
        if include_backlog:
            with self.lock:
                backlog = list(record.events)
            for event in backlog:
                if after_seq is None or event.seq > after_seq:
                    yield event
            index = len(backlog)
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            with self.cond:
                pending = record.events[index:]
                if not pending:
                    terminal = record.state in {
                        TaskState.SUCCEEDED, TaskState.FAILED, TaskState.CANCELLED,
                        TaskState.INTERRUPTED, TaskState.UNKNOWN,
                    }
                    if until_terminal and terminal:
                        return
                    remaining = None if deadline is None else deadline - time.monotonic()
                    if remaining is not None and remaining <= 0:
                        return
                    wait_for = poll_interval if remaining is None else min(poll_interval, remaining)
                    self.cond.wait(timeout=max(0.0, wait_for))
                    continue
                index = len(record.events)
            for event in pending:
                yield event

    def get_task_result(self, omni_task_id: str, *, require_persisted: bool = False) -> TaskResult:
        record = self._require(omni_task_id)
        return TaskResult(
            omni_task_id=record.omni_task_id,
            form=ResultForm.COMPLETE,
            content=record.text,
            persisted_at=time.time(),
            integrity=ResultIntegrity.COMPLETE,
            sources=(),
            note="fake",
        )

    def cancel_task(self, omni_task_id: str, *, timeout: float = 15.0) -> CancelOutcome:
        if omni_task_id == "omni-cancel-fail":
            raise EngineError(EngineErrorCode.CANCEL_FAILED, "cancel failed")
        record = self._require(omni_task_id)
        with self.cond:
            record.state = TaskState.CANCELLED
            self.cond.notify_all()
        return CancelOutcome(
            omni_task_id=omni_task_id,
            phase=CancelPhase.CONFIRMED_CANCELLED,
            requested_at=time.time(),
            settled_at=time.time(),
            final_state=TaskState.CANCELLED,
            evidence="fake",
        )

    def recover_task(self, omni_task_id: str) -> TaskRecovery:
        if omni_task_id == "omni-recover-fail":
            raise EngineError(EngineErrorCode.RECOVER_FAILED, "recover failed")
        record = self._require(omni_task_id)
        return TaskRecovery(
            omni_task_id=omni_task_id,
            status=self.get_task_status(omni_task_id),
            replayed=False,
            evidence="fake",
        )

    def respond_approval(self, omni_task_id: str, approval_id: str, allow: bool) -> Mapping[str, Any]:
        self._require(omni_task_id)
        if approval_id != "appr-1":
            raise EngineError(EngineErrorCode.INVALID_ARGUMENT, "approval_id is not pending")
        return {"omni_task_id": omni_task_id, "approval_id": approval_id, "allow": allow, "pending_approvals": 0}

    def respond_question(self, omni_task_id: str, question_id: str, answers: list) -> Mapping[str, Any]:
        self._require(omni_task_id)
        if question_id != "q-1":
            raise EngineError(EngineErrorCode.INVALID_ARGUMENT, "question_id is not pending")
        return {"omni_task_id": omni_task_id, "question_id": question_id, "answers": list(answers)}

    def list_sessions(self, *, after_cursor: Optional[str] = None, cwd: Optional[str] = None) -> SessionListing:
        groups = (
            {
                "workspace_label": "Demo",
                "workspace_token": "tok-1",
                "sessions": [
                    {
                        "engine_session_id": "sess-1",
                        "workspace_label": "Demo",
                        "workspace_token": "tok-1",
                        "created_at": time.time(),
                        "metadata_valid": True,
                        "resume_status": "unverified",
                    }
                ],
            },
        )
        return SessionListing(groups=groups, total=1, skipped_invalid=0, next_cursor=None)

    def recover_session(
        self, engine_session_id: str, *, cwd: Optional[str] = None, workspace_token: Optional[str] = None
    ) -> SessionRecovery:
        if engine_session_id == "sess-unknown":
            raise EngineError(EngineErrorCode.UNKNOWN_SESSION, "unknown session")
        return SessionRecovery(
            engine_session_id=engine_session_id,
            resumed=True,
            cwd=str(cwd or ""),
            config_option_count=0,
            evidence="fake",
            workspace_token=str(workspace_token or "tok-1"),
            workspace_label="Demo",
        )

    def fork_session(self, engine_session_id: str, *, at_seq: Optional[int] = None) -> SessionFork:
        if engine_session_id == "sess-no-fork":
            raise EngineError(EngineErrorCode.UNSUPPORTED, "channel does not support fork")
        return SessionFork(
            parent_session_id=engine_session_id,
            engine_session_id=engine_session_id + "-child",
            at_seq=at_seq,
        )

    def list_task_records(self, *, limit: int = 100) -> TaskLedgerListing:
        summaries = []
        for record in list(self.records.values())[:limit]:
            summaries.append(
                TaskRecordSummary(
                    omni_task_id=record.omni_task_id,
                    state=record.state.value,
                    intent="material_writing",
                    created_at=time.time(),
                    state_since=time.time(),
                    engine_session_id=record.engine_session_id,
                    cancel_phase="not_requested",
                    persistence="ok",
                )
            )
        return TaskLedgerListing(records=tuple(summaries), skipped_invalid=0, limit=limit)

    def model_catalog(self, *, refresh: bool = False) -> Mapping[str, Any]:
        self.model_calls += 1
        return {
            "default": {},
            "routable_providers": ["p1"],
            "groups": [{"id": "p1", "name": "Provider", "models": [
                {"id": "m1", "name": "Model One", "provider": "p1", "provider_name": "Provider", "efforts": []}
            ]}],
            "models": [
                {"id": "m1", "name": "Model One", "provider": "p1", "provider_name": "Provider", "efforts": []}
            ],
            "failures": [],
        }


NO_BODY = object()


class GatewayClient:
    def __init__(self, harness: "Harness") -> None:
        self.harness = harness
        self.cookie: Optional[str] = None
        self.csrf: Optional[str] = None

    def request(
        self,
        method: str,
        path: str,
        body: Any = NO_BODY,
        *,
        headers: Optional[Mapping[str, str]] = None,
        use_cookie: bool = True,
        use_csrf: bool = True,
    ) -> tuple[int, Any, Mapping[str, str]]:
        connection = http.client.HTTPConnection("127.0.0.1", self.harness.port, timeout=5.0)
        request_headers: dict[str, str] = {"Accept": "application/json"}
        if headers:
            request_headers.update(dict(headers))
        if use_cookie and self.cookie:
            request_headers["Cookie"] = self.cookie
        if method != "GET" and use_csrf and self.csrf:
            request_headers["X-Omni-CSRF"] = self.csrf
        payload = None
        if body is not NO_BODY:
            payload = json.dumps(body).encode("utf-8")
            request_headers["Content-Type"] = "application/json"
            request_headers["Content-Length"] = str(len(payload))
        connection.request(method, path, body=payload, headers=request_headers)
        response = connection.getresponse()
        raw = response.read()
        response_headers = {key.lower(): value for key, value in response.getheaders()}
        parsed: Any = None
        if raw:
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = raw.decode("utf-8", errors="replace")
        set_cookie = response_headers.get("set-cookie")
        if set_cookie:
            self.cookie = set_cookie.split(";", 1)[0]
        connection.close()
        return response.status, parsed, response_headers

    def login(self, token: str = "test-token") -> tuple[int, Any, Mapping[str, str]]:
        status, payload, headers = self.request("POST", "/api/auth/login", {"token": token}, use_cookie=False)
        if status == 200:
            csrf_status, csrf_payload, _ = self.request("GET", "/api/auth/csrf")
            if csrf_status == 200 and isinstance(csrf_payload, Mapping):
                self.csrf = str(csrf_payload.get("csrf") or "")
        return status, payload, headers

    def read_sse(self, path: str, *, limit: int, timeout: float = 4.0, headers: Optional[Mapping[str, str]] = None) -> list[dict[str, Any]]:
        connection = http.client.HTTPConnection("127.0.0.1", self.harness.port, timeout=timeout)
        request_headers = {"Accept": "text/event-stream", "Cookie": self.cookie or ""}
        if headers:
            request_headers.update(dict(headers))
        connection.request("GET", path, headers=request_headers)
        response = connection.getresponse()
        assert response.status == 200, response.read()
        raw_socket = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
        if raw_socket is not None:
            raw_socket.settimeout(timeout)
        events: list[dict[str, Any]] = []
        data_parts: list[str] = []
        deadline = time.monotonic() + timeout
        try:
            while len(events) < limit and time.monotonic() < deadline:
                line = response.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").rstrip("\r\n")
                if text.startswith("data:"):
                    data_parts.append(text[5:].lstrip())
                elif text == "" and data_parts:
                    events.append(json.loads("\n".join(data_parts)))
                    data_parts = []
        finally:
            connection.close()
        return events

    def status_only(self, path: str, *, timeout: float = 2.0) -> int:
        connection = http.client.HTTPConnection("127.0.0.1", self.harness.port, timeout=timeout)
        connection.request("GET", path, headers={"Accept": "text/event-stream", "Cookie": self.cookie or ""})
        response = connection.getresponse()
        status = response.status
        connection.close()
        return status


class Harness:
    def __init__(self, server: Any, app: GatewayApplication, fake: FakeAdapter) -> None:
        self.server = server
        self.app = app
        self.fake = fake
        self.port = server.server_port
        self.thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def client(self) -> GatewayClient:
        return GatewayClient(self)

    def close(self) -> None:
        self.server.shutdown()
        self.thread.join(timeout=3.0)
        self.server.server_close()
        self.app.shutdown()


def launch(config: GatewayConfig, fake: FakeAdapter, service: Optional[GatewayEngineService] = None) -> Harness:
    if service is None:
        bus = EventBus()
        service = GatewayEngineService(bus)
        service._adapter = fake
        service._initialized = True
        service._channel = "web-api"
        service._result_dir = None
    server = create_server(config, service)
    return Harness(server, server.app, fake)


@pytest.fixture()
def fake() -> FakeAdapter:
    return FakeAdapter()


@pytest.fixture()
def gateway(tmp_path: Path, fake: FakeAdapter):
    config = make_config(tmp_path)
    bus = EventBus()
    service = GatewayEngineService(bus)
    service._adapter = fake
    service._initialized = True
    service._channel = "web-api"
    service._result_dir = None
    server = create_server(config, service)
    harness = Harness(server, server.app, fake)
    try:
        yield harness
    finally:
        harness.close()
