
# Step 5 补充测试：会话续期/退出/Host 校验

from .conftest import make_config, launch


def test_logout_revokes_session(gateway) -> None:
    client = gateway.client()
    assert client.login()[0] == 200
    status, payload, headers = client.request("POST", "/api/auth/logout", {})
    assert status == 200
    assert payload["ok"] is True
    # 撤销后同一 Cookie 立即失效。
    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 401
    # 清除 Cookie 指令下发到浏览器。
    assert "Max-Age=0" in headers["set-cookie"]


def test_session_sliding_renewal(gateway) -> None:
    client = gateway.client()
    assert client.login()[0] == 200
    session_id = client.cookie.split("=", 1)[1]
    first = gateway.app.sessions.get(session_id)
    assert first is not None
    # 续期前把过期时间拨回到 30 秒后，校验通过后应延长到完整 TTL。
    gateway.app.sessions._sessions[session_id]["expires_at"] = __import__("time").time() + 30
    status, _, _ = client.request("GET", "/api/sessions")
    assert status == 200
    renewed = gateway.app.sessions.get(session_id)
    assert renewed is not None
    assert renewed["expires_at"] > first["expires_at"]


def test_renewal_does_not_resurrect_expired_session(gateway) -> None:
    client = gateway.client()
    assert client.login()[0] == 200
    session_id = client.cookie.split("=", 1)[1]
    gateway.app.sessions._sessions[session_id]["expires_at"] = __import__("time").time() - 1
    status, payload, _ = client.request("GET", "/api/sessions")
    assert status == 401


def test_host_header_allowlist(tmp_path, fake) -> None:
    # 默认配置无 allowed_origins：非 loopback Host 必须拒绝。
    harness = launch(make_config(tmp_path), fake)
    client = harness.client()
    try:
        status, _, _ = client.request("GET", "/api/sessions", headers={"Host": "evil.example"})
        assert status == 403
    finally:
        harness.close()


def test_host_tailnet_domain_allowed_via_origin_allowlist(tmp_path, fake) -> None:
    config = make_config(
        tmp_path,
        allowed_origins=("https://mac-mini.tailnet-name.ts.net",),
    )
    harness = launch(config, fake)
    client = harness.client()
    try:
        client.login()
        status, _, _ = client.request(
            "GET", "/api/sessions", headers={"Host": "mac-mini.tailnet-name.ts.net"}
        )
        assert status == 200
    finally:
        harness.close()


def test_missing_host_header_is_rejected(gateway) -> None:
    # HTTP/1.1 要求 Host 头；缺失时必须 400 而非放行。
    import http.client
    connection = http.client.HTTPConnection("127.0.0.1", gateway.port, timeout=5.0)
    connection.putrequest("GET", "/api/sessions", skip_host=True)
    connection.putheader("Cookie", gateway.client().cookie or "")
    connection.endheaders()
    response = connection.getresponse()
    assert response.status == 400
    connection.close()
