"""同步客户端传输层：重试、gzip 与错误分类。"""

from __future__ import annotations

import gzip
import importlib.util
import json
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List

import pytest


REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_client_module() -> Any:
    name = "omnidesk_sync_transport_test"
    existing = sys.modules.get(name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(
        name, REPO_ROOT / "scripts" / "omnidesk_sync.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class _Server:
    def __init__(self, handler_factory: Any) -> None:
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_factory)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base_url(self) -> str:
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


def _config(module: Any, base_url: str) -> Any:
    return module.SyncConfig(
        server_url=base_url,
        scopes={},
        state_file=Path("state.json"),
        interval_seconds=1800,
        cf_client_id="",
        cf_client_secret="",
        bearer_token="test-token",
    )


def test_manifest_retries_and_decodes_gzip(monkeypatch: pytest.MonkeyPatch) -> None:
    module = _load_client_module()
    monkeypatch.setattr(module, "HTTP_RETRY_DELAYS_SECONDS", (0.0, 0.0))
    calls: List[str] = []
    seen_encoding: List[str] = []
    digest = "a" * 64

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            calls.append(self.path)
            seen_encoding.append(self.headers.get("Accept-Encoding", ""))
            if len(calls) == 1:
                body = b'{"error":{"code":"UNAVAILABLE","message":"edge busy"}}'
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if len(calls) == 2:
                body = b'{"error":{"code":"BAD_GATEWAY","message":"retry"}}'
                self.send_response(502)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            payload = {
                "server_time": 1.0,
                "scopes": {
                    "work": [
                        {"rel_path": "note.md", "sha256": digest, "size": 3, "mtime": 2.0}
                    ]
                },
            }
            body = gzip.compress(json.dumps(payload).encode("utf-8"))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = _Server(Handler)
    try:
        transport = module.SyncTransport(_config(module, server.base_url))
        manifest = transport.fetch_manifest("work")
    finally:
        server.close()

    assert len(calls) == 3
    assert manifest["note.md"]["sha256"] == digest
    assert all(value == "gzip" for value in seen_encoding)


def test_auth_error_is_not_retried(monkeypatch: pytest.MonkeyPatch) -> None:
    module = _load_client_module()
    monkeypatch.setattr(module, "HTTP_RETRY_DELAYS_SECONDS", (0.0, 0.0))
    calls: List[str] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            calls.append(self.path)
            body = b'{"error":{"code":"FORBIDDEN","message":"denied"}}'
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = _Server(Handler)
    try:
        transport = module.SyncTransport(_config(module, server.base_url))
        with pytest.raises(module.AuthError):
            transport.fetch_manifest("work")
    finally:
        server.close()

    assert len(calls) == 1


def test_read_timeout_is_retried(monkeypatch: pytest.MonkeyPatch) -> None:
    module = _load_client_module()
    monkeypatch.setattr(module, "HTTP_RETRY_DELAYS_SECONDS", (0.0, 0.0))
    monkeypatch.setattr(module, "HTTP_TIMEOUT_SECONDS", 0.25)
    calls: List[str] = []
    digest = "b" * 64

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            calls.append(self.path)
            if len(calls) == 1:
                time.sleep(0.6)
                return
            payload = {
                "server_time": 1.0,
                "scopes": {
                    "reading": [
                        {"rel_path": "books/bk_item.json", "sha256": digest, "size": 4, "mtime": 2.0}
                    ]
                },
            }
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = _Server(Handler)
    try:
        transport = module.SyncTransport(_config(module, server.base_url))
        manifest = transport.fetch_manifest("reading")
    finally:
        server.close()

    assert len(calls) == 2
    assert manifest["books/bk_item.json"]["sha256"] == digest


def test_offline_error_keeps_method_path_after_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _load_client_module()
    monkeypatch.setattr(module, "HTTP_RETRY_DELAYS_SECONDS", (0.0, 0.0))
    calls: List[str] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            calls.append(self.path)
            body = b'{"error":{"code":"ORIGIN_DOWN","message":"tunnel offline"}}'
            self.send_response(530)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = _Server(Handler)
    try:
        transport = module.SyncTransport(_config(module, server.base_url))
        with pytest.raises(module.OfflineError) as exc_info:
            transport.fetch_manifest("reading")
    finally:
        server.close()

    message = str(exc_info.value)
    assert len(calls) == module.HTTP_RETRY_ATTEMPTS
    assert "GET /api/sync/manifest" in message
    assert "HTTP 530" in message
    assert "同步域 reading" in message


def test_resolved_addresses_tries_ipv4_before_ipv6(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    module = _load_client_module()
    infos = [
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2001:db8::1", 443, 0, 0)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.113.10", 443)),
    ]
    monkeypatch.setattr(module.socket, "getaddrinfo", lambda *args, **kwargs: list(infos))
    ordered = module._resolved_addresses("desk.example.com", 443)
    assert [item[0] for item in ordered] == [socket.AF_INET, socket.AF_INET6]
