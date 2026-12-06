"""Cloudflare Access Service Token 认证测试（M2）。

复用 test_cf_access.py 的纯标准库 RSA/JWT/Mock JWKS 基建，不联网。
Service Token JWT 无 email，身份标识为 common_name（值=Client ID）。
"""
from __future__ import annotations

import http.client
import http.server
import json
import threading

import pytest

from omnidesk_engine.web_gateway import CfAccessConfig

from .conftest import launch, make_config
from .test_cf_access import (
    AUD,
    EMAIL,
    HEADER,
    TEAM,
    _MockJwksHandler,
    _base_payload,
    _jwk_from,
    _make_jwt,
    _patch_jwks_url,
    _shared_keypair,
)


@pytest.fixture()
def jwks_server():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockJwksHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_port
    yield port
    server.shutdown()
    server.server_close()


def _cf_config(tmp_path):
    return make_config(
        tmp_path,
        allowed_origins=("https://desk.example.com",),
        cf_access=CfAccessConfig(
            enabled=True,
            hostname="desk.example.com",
            team_domain=TEAM,
            aud=AUD,
            allowed_emails=(EMAIL,),
            allowed_service_tokens=("sync-client",),
        ),
    )


def _cf_harness(tmp_path, fake, monkeypatch, jwks_port, n, e):
    _MockJwksHandler.jwks_payload = {"keys": [_jwk_from(n, e, HEADER["kid"])]}
    _MockJwksHandler.request_count = 0
    config = _cf_config(tmp_path)
    _patch_jwks_url(monkeypatch, jwks_port)
    harness = launch(config, fake)
    jwks = harness.app.cf_jwks()
    if not jwks._keys:
        jwks._fetch()
    assert jwks._keys, "JWKS 预取失败：mock 服务器或 monkeypatch 未生效"
    return harness, config


def _service_payload(**overrides):
    payload = _base_payload()
    payload.pop("email")
    payload["common_name"] = "sync-client"
    payload.update(overrides)
    return payload


def _cf_request(harness, method, path, *, token, body=None):
    headers = {"Host": "desk.example.com", "Accept": "application/json"}
    if token:
        headers["Cf-Access-Jwt-Assertion"] = token
    payload = None
    if body is not None:
        payload = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = str(len(payload))
    conn = http.client.HTTPConnection("127.0.0.1", harness.port, timeout=5)
    try:
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        data = json.loads(raw.decode("utf-8")) if raw else None
        return resp.status, data, resp.getheader("Set-Cookie") or ""
    finally:
        conn.close()


def test_service_token_jwt_passes_sync_route(tmp_path, fake, monkeypatch, jwks_server) -> None:
    n, e, d = _shared_keypair()
    harness, _config = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    try:
        token = _make_jwt(HEADER, _service_payload(), n, d)
        status, payload, set_cookie = _cf_request(harness, "GET", "/api/sync/manifest", token=token)
        assert status == 501
        assert payload["error"]["code"] == "NOT_IMPLEMENTED"
        # Service Token 不进入浏览器会话流程，不应下发 Cookie。
        assert not set_cookie
    finally:
        harness.close()


def test_unauthorized_common_name_rejected(tmp_path, fake, monkeypatch, jwks_server) -> None:
    n, e, d = _shared_keypair()
    harness, _config = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    try:
        token = _make_jwt(HEADER, _service_payload(common_name="other-client"), n, d)
        status, payload, _set_cookie = _cf_request(harness, "GET", "/api/sync/manifest", token=token)
        assert status == 401
        assert payload["error"]["code"] == "CF_ACCESS_REQUIRED"
    finally:
        harness.close()


def test_service_token_forbidden_on_tasks(tmp_path, fake, monkeypatch, jwks_server) -> None:
    n, e, d = _shared_keypair()
    harness, _config = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    try:
        token = _make_jwt(HEADER, _service_payload(), n, d)
        status, payload, _set_cookie = _cf_request(harness, "GET", "/api/task-records", token=token)
        assert status == 403
        assert payload["error"]["code"] == "FORBIDDEN"
    finally:
        harness.close()


def test_user_jwt_unchanged(tmp_path, fake, monkeypatch, jwks_server) -> None:
    n, e, d = _shared_keypair()
    harness, _config = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    try:
        token = _make_jwt(HEADER, _base_payload(), n, d)
        status, payload, _set_cookie = _cf_request(harness, "GET", "/api/task-records", token=token)
        assert status == 200
        assert "records" in payload
    finally:
        harness.close()


def test_service_token_bearer_local(tmp_path, fake, monkeypatch, jwks_server) -> None:
    n, e, _d = _shared_keypair()
    harness, config = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    client = harness.client()
    try:
        status, payload, _headers = client.request(
            "GET", "/api/sync/manifest",
            headers={"Authorization": "Bearer " + config.token}, use_cookie=False,
        )
        assert status == 501
        assert payload["error"]["code"] == "NOT_IMPLEMENTED"
        status, payload, _headers = client.request(
            "GET", "/api/sync/manifest",
            headers={"Authorization": "Bearer wrong-token"}, use_cookie=False,
        )
        assert status == 401
        assert payload["error"]["code"] == "UNAUTHORIZED"
    finally:
        harness.close()


def test_service_token_bearer_forbidden_local(tmp_path, fake, monkeypatch, jwks_server) -> None:
    n, e, _d = _shared_keypair()
    harness, config = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    client = harness.client()
    try:
        status, payload, _headers = client.request(
            "GET", "/api/task-records",
            headers={"Authorization": "Bearer " + config.token}, use_cookie=False,
        )
        assert status == 401
        assert payload["error"]["code"] == "UNAUTHORIZED"
    finally:
        harness.close()
