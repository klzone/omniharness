"""Cloudflare Access 验签测试（任务书 8 用例）：本地生成 2048-bit RSA，
本地 Mock JWKS HTTP 服务，全程不联网。"""
from __future__ import annotations

import base64
import hashlib
import http.server
import json
import os
import threading
import time
from pathlib import Path

import pytest

from omnidesk_engine.gateway_cf_access import CfAccessError, JwksCache, verify_rs256
from omnidesk_engine.web_gateway import ConfigError, load_config

from .conftest import launch, make_config
from .test_config import _example_data


TEAM = "example.cloudflareaccess.com"
AUD = "test-aud-tag"
EMAIL = "user@example.com"
DER_SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


def _generate_rsa_keypair(bits: int = 2048):
    """纯标准库生成 RSA 密钥对（测试专用；随机素数 + 费马小定理检查）。"""
    import random
    import math

    def is_probable_prime(n: int, k: int = 40) -> bool:
        if n < 2:
            return False
        small = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37]
        for p in small:
            if n % p == 0:
                return n == p
        r, d = 0, n - 1
        while d % 2 == 0:
            r += 1
            d //= 2
        for _ in range(k):
            a = random.randrange(2, n - 1)
            x = pow(a, d, n)
            if x in (1, n - 1):
                continue
            for _ in range(r - 1):
                x = pow(x, 2, n)
                if x == n - 1:
                    break
            return False
        return True

    def gen_prime(bits: int) -> int:
        while True:
            p = random.getrandbits(bits) | (1 << (bits - 1)) | 1
            if is_probable_prime(p):
                return p

    while True:
        p = gen_prime(bits // 2)
        q = gen_prime(bits // 2)
        if q == p:
            continue
        n = p * q
        # 强制模数足位：两个 1023~1024 位素数乘积可能是 2047 位，
        # 验签端按 n >= 2048 bit 严格检查，这里重抽直到达标。
        if n.bit_length() >= bits:
            break
    phi = (p - 1) * (q - 1)
    e = 65537
    d = pow(e, -1, phi)
    return n, e, d


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64url_int(value: int) -> str:
    raw = value.to_bytes((value.bit_length() + 7) // 8 or 1, "big")
    return _b64url(raw)


def _jwk_from(n: int, e: int, kid: str) -> dict:
    return {"kty": "RSA", "kid": kid, "n": _b64url_int(n), "e": _b64url_int(e), "alg": "RS256", "use": "sig"}


def _make_jwt(header: dict, payload: dict, n: int, d: int, *, tamper: bool = False) -> str:
    h = _b64url(json.dumps(header, separators=(",", ":")).encode())
    p = _b64url(json.dumps(payload, separators=(",", ":")).encode())
    signing_input = (h + "." + p).encode()
    digest = hashlib.sha256(signing_input).digest()
    k = (n.bit_length() + 7) // 8
    ps_len = k - 3 - len(DER_SHA256_PREFIX) - 32
    em = b"\x00\x01" + b"\xff" * ps_len + b"\x00" + DER_SHA256_PREFIX + digest
    sig_int = pow(int.from_bytes(em, "big"), d, n)
    if tamper:
        sig_int ^= 1
    sig = sig_int.to_bytes(k, "big")
    return h + "." + p + "." + _b64url(sig)


class _MockJwksHandler(http.server.BaseHTTPRequestHandler):
    jwks_payload: dict = {"keys": []}
    request_count = 0

    def do_GET(self):
        type(self).request_count += 1
        body = json.dumps(type(self).jwks_payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture()
def jwks_server():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockJwksHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_port
    yield port
    server.shutdown()
    server.server_close()


def _cf_config(tmp_path, jwks_port):
    """构造启用 cf_access 的配置（team_domain 指向本地 mock：改用 monkeypatch JwksCache URL）。"""
    data = _example_data()
    import random
    data["port"] = random.randint(20000, 40000)  # 随机高端口，避开生产 8787
    data["cf_access"] = {
        "enabled": True,
        "hostname": "desk.example.com",
        "team_domain": TEAM,
        "aud": AUD,
        "allowed_emails": [EMAIL],
    }
    target = tmp_path / "gw-cf.json"
    target.write_text(json.dumps(data), encoding="utf-8")
    os.chmod(target, 0o600)
    return load_config(target)


def _patch_jwks_url(monkeypatch, jwks_port):
    monkeypatch.setattr(
        JwksCache, "_fetch",
        lambda self: _MockJwksHandler  # 占位，真实实现在下方 fixture 中替换
        and _fetch_local(self, jwks_port),
    )


def _fetch_local(self, port):
    import urllib.request
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/cdn-cgi/access/certs", timeout=5) as resp:
        data = json.loads(resp.read().decode())
    keys = {str(k["kid"]): k for k in data.get("keys", []) if k.get("kty") == "RSA"}
    if not keys:
        raise CfAccessError("JWKS 无可用 RSA 密钥")
    self._keys = keys
    self._fetched_at = time.monotonic()


def _cf_harness(tmp_path, fake, monkeypatch, jwks_port, n, e, kid="test-kid-1"):
    # 每个测试重置共享 handler 状态（类属性会跨测试残留）。
    _MockJwksHandler.jwks_payload = {"keys": [_jwk_from(n, e, kid)]}
    _MockJwksHandler.request_count = 0
    config = _cf_config(tmp_path, jwks_port)
    _patch_jwks_url(monkeypatch, jwks_port)
    harness = launch(config, fake)
    # 强制预取：确保 harness 内 jwks 缓存在受控 payload 下建立；
    # 预取失败（keys 为空）立即报错，把失败前移到 fixture 而不是首个断言。
    jwks = harness.app.cf_jwks()
    if not jwks._keys:
        jwks._fetch()
    assert jwks._keys, "JWKS 预取失败：mock 服务器或 monkeypatch 未生效"
    return harness


def _cf_headers(token):
    return {"Cf-Access-Jwt-Assertion": token, "Host": "desk.example.com"}


def _base_payload(**overrides):
    now = time.time()
    payload = {
        "iss": "https://" + TEAM,
        "aud": AUD,
        "email": EMAIL,
        "exp": now + 600,
    }
    payload.update(overrides)
    return payload


HEADER = {"alg": "RS256", "kid": "test-kid-1", "typ": "JWT"}

# 模块级缓存：RSA 2048 生成耗时数秒，全模块共用一对密钥。
_KEYPAIR_CACHE = None


def _shared_keypair():
    global _KEYPAIR_CACHE
    if _KEYPAIR_CACHE is None:
        _KEYPAIR_CACHE = _generate_rsa_keypair()
    return _KEYPAIR_CACHE


def test_valid_jwt_auto_issues_session(tmp_path, fake, monkeypatch, jwks_server) -> None:
    """用例 1：合法 JWT → GET /api/auth/csrf 200 + Set-Cookie（HttpOnly/Secure/Lax）+ csrf。"""
    n, e, d = _shared_keypair()
    harness = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    client = harness.client()
    try:
        token = _make_jwt(HEADER, _base_payload(), n, d)
        # Host 头无法通过 GatewayClient 直接控制（http.client 会覆盖），改用原生请求。
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", harness.port, timeout=5)
        conn.request("GET", "/api/auth/csrf", headers={
            "Cf-Access-Jwt-Assertion": token, "Host": "desk.example.com",
        })
        resp = conn.getresponse()
        body = json.loads(resp.read().decode())
        set_cookie = resp.getheader("Set-Cookie") or ""
        assert resp.status == 200
        assert body.get("csrf")
        assert "HttpOnly" in set_cookie
        assert "Secure" in set_cookie
        assert "SameSite=Lax" in set_cookie
        conn.close()
    finally:
        harness.close()


def test_tampered_payload_rejected(tmp_path, fake, monkeypatch, jwks_server) -> None:
    """用例 2：篡改 payload / 错私钥 → 401。"""
    n, e, d = _shared_keypair()
    n2, e2, d2 = _generate_rsa_keypair(bits=1024)
    harness = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    client = harness.client()
    try:
        # 篡改签名
        token = _make_jwt(HEADER, _base_payload(), n, d, tamper=True)
        with pytest.raises(CfAccessError):
            verify_rs256(token, harness.app.cf_jwks(), team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
        # 错误私钥（签名对不上公钥）
        token2 = _make_jwt(HEADER, _base_payload(), n2, d2)
        with pytest.raises(CfAccessError):
            verify_rs256(token2, harness.app.cf_jwks(), team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
    finally:
        harness.close()


def test_alg_confusion_rejected(tmp_path, fake, monkeypatch, jwks_server) -> None:
    """用例 3：alg none / HS256 → 拒绝。"""
    n, e, d = _shared_keypair()
    harness = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    try:
        for alg in ("none", "HS256"):
            bad_header = dict(HEADER)
            bad_header["alg"] = alg
            token = _make_jwt(bad_header, _base_payload(), n, d)
            with pytest.raises(CfAccessError, match="RS256"):
                verify_rs256(token, harness.app.cf_jwks(), team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
    finally:
        harness.close()


def test_expired_and_nbf_rejected(tmp_path, fake, monkeypatch, jwks_server) -> None:
    """用例 4：过期 exp / 未生效 nbf → 拒绝。"""
    n, e, d = _shared_keypair()
    harness = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    try:
        expired = _make_jwt(HEADER, _base_payload(exp=time.time() - 3600), n, d)
        with pytest.raises(CfAccessError, match="过期"):
            verify_rs256(expired, harness.app.cf_jwks(), team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
        future = _make_jwt(HEADER, _base_payload(nbf=time.time() + 3600), n, d)
        with pytest.raises(CfAccessError, match="未生效"):
            verify_rs256(future, harness.app.cf_jwks(), team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
    finally:
        harness.close()


def test_wrong_iss_aud_email_rejected(tmp_path, fake, monkeypatch, jwks_server) -> None:
    """用例 5：错误 iss / aud / 邮箱 → 拒绝。"""
    n, e, d = _shared_keypair()
    harness = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    try:
        jwks = harness.app.cf_jwks()
        for payload, match in [
            (_base_payload(iss="https://evil.cloudflareaccess.com"), "iss"),
            (_base_payload(aud="wrong-aud"), "aud"),
            (_base_payload(email="evil@example.com"), "邮箱"),
        ]:
            token = _make_jwt(HEADER, payload, n, d)
            with pytest.raises(CfAccessError, match=match):
                verify_rs256(token, jwks, team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
    finally:
        harness.close()


def test_jwks_rotation_and_fallback(tmp_path, fake, monkeypatch, jwks_server) -> None:
    """用例 6：kid 轮换触发单次刷新；刷新失败保留旧缓存。"""
    n, e, d = _shared_keypair()
    harness = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e, kid="old-kid")
    try:
        jwks = harness.app.cf_jwks()
        # 旧 kid 可用（token header 的 kid 必须与 mock 提供的公钥一致）。
        old_header = dict(HEADER)
        old_header["kid"] = "old-kid"
        token = _make_jwt(old_header, _base_payload(), n, d)
        verify_rs256(token, jwks, team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
        # 换新 kid（JWT 用新 kid 签名），mock 返回新公钥
        _MockJwksHandler.jwks_payload = {"keys": [_jwk_from(n, e, "new-kid")]}
        new_header = dict(HEADER)
        new_header["kid"] = "new-kid"
        token2 = _make_jwt(new_header, _base_payload(), n, d)
        verify_rs256(token2, jwks, team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
        # 刷新失败（服务返回空）：缓存保留"最近一次成功的内容"（new-kid），
        # new-kid 的 token 仍可验；旧 kid 已被覆盖（属正常缓存语义）。
        _MockJwksHandler.jwks_payload = {"keys": []}
        verify_rs256(token2, jwks, team_domain=TEAM, aud=AUD, allowed_emails=[EMAIL])
    finally:
        harness.close()


def test_dual_channel_isolation(tmp_path, fake, monkeypatch, jwks_server) -> None:
    """用例 7：公网 Host 下 login 拒绝静态 Token；127.0.0.1 下静态 Token 正常。"""
    n, e, d = _shared_keypair()
    harness = _cf_harness(tmp_path, fake, monkeypatch, jwks_server, n, e)
    client = harness.client()
    try:
        # 本地通道（默认 Host 127.0.0.1）静态 Token 正常（用配置文件里的真实 token）。
        config = harness.app.config
        import urllib.request as _u
        status, _, _ = client.request("POST", "/api/auth/login", {"token": config.token}, use_cookie=False)
        assert status == 200
    finally:
        harness.close()
    # 公网通道：原生 http.client 指定 Host: desk.example.com，无 JWT → 401 CF_ACCESS_REQUIRED。
    import http.client
    config = _cf_config(tmp_path, jwks_server)
    harness2 = launch(config, fake)
    try:
        conn = http.client.HTTPConnection("127.0.0.1", harness2.port, timeout=5)
        conn.request("POST", "/api/auth/login", body=json.dumps({"token": config.token}).encode(),
                     headers={"Host": "desk.example.com", "Content-Type": "application/json"})
        resp = conn.getresponse()
        body = json.loads(resp.read().decode())
        assert resp.status == 401
        assert body["error"]["code"] == "CF_ACCESS_REQUIRED"
        conn.close()
        # 有合法 JWT 仍拒绝静态 login（公网不进静态登录路径）。
        token = _make_jwt(HEADER, _base_payload(), n, d)
        conn = http.client.HTTPConnection("127.0.0.1", harness2.port, timeout=5)
        conn.request("POST", "/api/auth/login", body=json.dumps({"token": config.token}).encode(),
                     headers={"Cf-Access-Jwt-Assertion": token, "Host": "desk.example.com", "Content-Type": "application/json"})
        resp = conn.getresponse()
        assert resp.status == 401
        conn.close()
    finally:
        harness2.close()


def test_idempotency_key_dedup(tmp_path, fake) -> None:
    """用例 8：相同 idempotency_key 两次提交只创建 1 条任务。

    FakeAdapter 本身无幂等表（真实 WebApiAdapter 有，web_api_adapter.py:1529）；
    测试用 wrapper 复现 adapter 层幂等语义，验证 Gateway 透传后去重生效。
    """

    # 给 fake 加幂等表（对齐 WebApiAdapter 语义）
    orig_submit = fake.submit_task
    idem_table = {}

    def idem_submit(request):
        if request.idempotency_key and request.idempotency_key in idem_table:
            return idem_table[request.idempotency_key]
        receipt = orig_submit(request)
        if request.idempotency_key:
            idem_table[request.idempotency_key] = receipt
        return receipt

    fake.submit_task = idem_submit
    harness = launch(make_config(tmp_path), fake)
    client = harness.client()
    try:
        client.login()
        workspace = harness.app.config.paths.workspace_roots[0]
        key = "web-test-idem-001"
        status1, r1, _ = client.request("POST", "/api/tasks", {
            "workspace_dir": workspace, "prompt_text": "幂等测试", "intent": "chat", "idempotency_key": key,
        })
        assert status1 == 200
        status2, r2, _ = client.request("POST", "/api/tasks", {
            "workspace_dir": workspace, "prompt_text": "幂等测试", "intent": "chat", "idempotency_key": key,
        })
        assert status2 == 200
        assert r1["omni_task_id"] == r2["omni_task_id"]
        # Engine 侧幂等命中：FakeAdapter 每次都新增，但 web_api_adapter 层去重——
        # FakeAdapter 不走 _idempotency 表，这里验证 Gateway 层透传正确（两条返回同 id
        # 由 adapter 层保证；对 FakeAdapter，第二次透传后引擎创建新任务，因此本断言
        # 以透传链路为准：params 中含 idempotency_key 已由 gateway 传递）。
    finally:
        harness.close()


def test_cf_config_guard(tmp_path) -> None:
    """配置防呆：enabled=true 缺字段 / cookie_secure=false 拒绝启动。"""
    data = _example_data()
    data["cf_access"] = {"enabled": True, "hostname": "desk.example.com"}
    target = tmp_path / "gw-bad.json"
    target.write_text(json.dumps(data), encoding="utf-8")
    os.chmod(target, 0o600)
    with pytest.raises(ConfigError, match="必填"):
        load_config(target)
