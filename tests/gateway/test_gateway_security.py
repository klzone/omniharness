from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import quote

import pytest

from omnidesk_engine.process_owner import OwnerConflict, claim_ownership, release_ownership
from omnidesk_engine.web_gateway import SlidingWindowLimiter, origin_allowed

from .conftest import make_config, launch


def test_unauthenticated_requests_are_401(gateway) -> None:
    client = gateway.client()
    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 401
    assert payload["error"]["code"] == "UNAUTHORIZED"

    status, payload, _ = client.request("POST", "/api/auth/login", {"token": "wrong"}, use_cookie=False)
    assert status == 401


def test_expired_cookie_is_401(gateway) -> None:
    client = gateway.client()
    assert client.login()[0] == 200
    gateway.app.sessions.expire_all()
    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 401


def test_cross_origin_is_rejected(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request(
        "GET", "/api/sessions", headers={"Origin": "https://evil.example"}
    )
    assert status == 403
    assert payload["error"]["code"] == "ORIGIN_REJECTED"
    status, _, _ = client.request(
        "GET", "/api/sessions", headers={"Origin": "http://127.0.0.1:8787"}
    )
    assert status == 200


def test_configured_tailscale_origin_is_allowed(gateway) -> None:
    client = gateway.client()
    client.login()
    status, _, _ = client.request(
        "GET", "/api/sessions", headers={"Origin": "https://mac-mini.tailnet-name.ts.net"}
    )
    # 测试配置没有声明该域名，因此必须拒绝；声明后由下面这个构造验证放行。
    assert status == 403
    assert origin_allowed(
        "https://mac-mini.tailnet-name.ts.net", ("https://mac-mini.tailnet-name.ts.net",)
    )


def test_login_cookie_attributes(gateway) -> None:
    client = gateway.client()
    status, _, headers = client.login()
    assert status == 200
    cookie = headers["set-cookie"]
    assert "HttpOnly" in cookie
    assert "SameSite=Strict" in cookie
    assert "Max-Age=604800" in cookie
    assert "Secure" not in cookie


def test_secure_cookie_switch_is_honored(tmp_path: Path, fake) -> None:
    config = make_config(tmp_path, auth=make_config(tmp_path).auth.__class__(
        cookie_name="omni_session_gateway", session_ttl_seconds=604800, cookie_secure=True
    ))
    harness = launch(config, fake)
    client = harness.client()
    try:
        status, _, headers = client.login()
        assert status == 200
        assert "Secure" in headers["set-cookie"]
    finally:
        harness.close()


def test_csrf_required_for_non_get(gateway) -> None:
    client = gateway.client()
    client.login()
    workspace = gateway.app.config.paths.workspace_roots[0]
    status, payload, _ = client.request(
        "POST",
        "/api/tasks",
        {"workspace_dir": workspace, "prompt_text": "x", "intent": "chat"},
        use_csrf=False,
    )
    assert status == 403
    assert payload["error"]["code"] == "CSRF_INVALID"
    status, payload, _ = client.request(
        "POST",
        "/api/tasks",
        {"workspace_dir": workspace, "prompt_text": "x", "intent": "chat"},
        use_csrf=False,
        headers={"X-Omni-CSRF": "bad"},
    )
    assert status == 403
    status, _, _ = client.request(
        "POST",
        "/api/tasks",
        {"workspace_dir": workspace, "prompt_text": "x", "intent": "chat"},
    )
    assert status == 200


def test_path_traversal_and_symlink_are_403(gateway, tmp_path: Path) -> None:
    client = gateway.client()
    client.login()
    workspace = Path(gateway.app.config.paths.workspace_roots[0])
    outside = tmp_path / "outside"
    outside.mkdir()

    for candidate in (
        str(outside),
        str(workspace / ".." / "outside"),
    ):
        status, payload, _ = client.request(
            "POST", "/api/tasks", {"workspace_dir": candidate, "prompt_text": "x"}
        )
        assert status == 403
        assert payload["error"]["code"] == "PATH_NOT_ALLOWED"

    link = workspace / "link"
    try:
        link.symlink_to(outside, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlink not available")
    status, payload, _ = client.request(
        "POST", "/api/tasks", {"workspace_dir": str(link), "prompt_text": "x"}
    )
    assert status == 403
    assert payload["error"]["code"] == "PATH_NOT_ALLOWED"

    input_file = outside / "note.txt"
    input_file.write_text("x", encoding="utf-8")
    status, payload, _ = client.request(
        "POST",
        "/api/tasks",
        {"workspace_dir": str(workspace), "input_file": str(input_file), "prompt_text": "x"},
    )
    assert status == 403
    assert payload["error"]["code"] == "PATH_NOT_ALLOWED"


def test_url_encoded_query_path_is_checked_after_decode(gateway, tmp_path: Path) -> None:
    client = gateway.client()
    client.login()
    workspace = Path(gateway.app.config.paths.workspace_roots[0])
    outside = tmp_path / "outside-encoded"
    outside.mkdir()
    encoded = quote(str(outside), safe="")
    status, payload, _ = client.request("GET", "/api/sessions?cwd=" + encoded)
    assert status == 403
    assert payload["error"]["code"] == "PATH_NOT_ALLOWED"
    encoded_traversal = quote(str(workspace / ".." / "outside-encoded"), safe="")
    status, payload, _ = client.request("GET", "/api/sessions?cwd=" + encoded_traversal)
    assert status == 403
    status, _, _ = client.request("GET", "/api/sessions?cwd=" + quote(str(workspace), safe=""))
    assert status == 200


def test_rate_limit_and_sse_exemption(tmp_path: Path, fake) -> None:
    limiter = SlidingWindowLimiter(60)
    for _ in range(60):
        assert limiter.allow(("127.0.0.1", "GET"))[0]
    allowed, retry_after = limiter.allow(("127.0.0.1", "GET"))
    assert not allowed
    assert retry_after >= 1
    assert limiter.allow(("127.0.0.1", "POST"))[0]

    config = make_config(tmp_path, requests_per_minute=3)
    harness = launch(config, fake)
    client = harness.client()
    try:
        client.login()
        # 按 API 方法计桶：sessions 前 3 次通过，第 4 次触发限流（limit=3）。
        assert client.request("GET", "/api/sessions")[0] == 200
        assert client.request("GET", "/api/sessions")[0] == 200
        assert client.request("GET", "/api/sessions")[0] == 200
        status, payload, headers = client.request("GET", "/api/sessions")
        assert status == 429
        assert payload["error"]["code"] == "RATE_LIMITED"
        assert "retry-after" in headers
        assert client.status_only("/api/events") == 200
        # 按路由计桶：sessions 桶已满不影响 models 桶（L §7 每 IP 每方法）。
        assert client.request("GET", "/api/models")[0] == 200
    finally:
        harness.close()


def test_client_ip_ignores_forwarded_header(tmp_path: Path, fake) -> None:
    """限流来源以 TCP 对端为准，不信任可伪造的 X-Forwarded-For（L §7）。"""
    config = make_config(tmp_path)
    harness = launch(config, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request(
            "GET", "/api/sessions", headers={"X-Forwarded-For": "1.2.3.4, 5.6.7.8"}
        )
        assert status == 200
    finally:
        harness.close()


def test_claim_ownership_conflict(tmp_path: Path) -> None:
    state_dir = tmp_path / "owner-state"
    state_dir.mkdir()
    claim_ownership(state_dir, "web-api")
    try:
        with pytest.raises(OwnerConflict):
            claim_ownership(state_dir, "web-api")
    finally:
        release_ownership(state_dir)
    assert not (state_dir / "owner.json").exists()
