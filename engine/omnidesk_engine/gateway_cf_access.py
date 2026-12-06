"""Cloudflare Access JWT 验签（任务 3）——纯标准库，零新增依赖。

实现 RFC 8017 EMSA-PKCS1-v1_5 (SHA-256) 完整编码块比对：
预期块 = b"\x00\x01" + b"\xff" * ps_len + b"\x00" + DER_SHA256_PREFIX + sha256(m)
其中 ps_len = k - 3 - len(DER_SHA256_PREFIX) - 32 >= 8。actual 与 expected
全块 hmac.compare_digest 常量时间比对，严禁只匹配尾部（免疫低指数伪造）。

JWKS 从 https://<team_domain>/cdn-cgi/access/certs 拉取（urllib + 默认 SSL 上下文，
超时 5s），按 TTL 内存缓存；未知 kid 触发一次刷新（60s 冷却），刷新失败保留旧缓存，
绝不降级跳过验签。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
import urllib.request
from typing import Any, Mapping, Optional, Sequence

DER_SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")

_JWKS_REFRESH_COOLDOWN = 60.0
_JWKS_FETCH_TIMEOUT = 5.0


class CfAccessError(Exception):
    """验证失败；调用方一律映射 401 CF_ACCESS_REQUIRED。"""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _b64url_decode(value: str) -> bytes:
    padding = "=" * (-len(value) % 4)
    try:
        return base64.urlsafe_b64decode(value + padding)
    except Exception as exc:
        raise CfAccessError("base64url 解码失败") from exc


def _int_from_b64(value: str) -> int:
    return int.from_bytes(_b64url_decode(value), "big")


class JwksCache:
    """JWKS 内存缓存：TTL + 未知 kid 单次刷新（60s 冷却）+ 失败保留旧缓存。"""

    def __init__(self, team_domain: str, ttl_seconds: int = 21600) -> None:
        self._url = "https://" + team_domain + "/cdn-cgi/access/certs"
        self._ttl = float(ttl_seconds)
        self._keys: dict[str, Mapping[str, Any]] = {}
        self._fetched_at = 0.0
        self._last_refresh_attempt = 0.0
        # 未知 kid 的单次刷新尝试记录（kid → 最近尝试时刻）；全局冷却独立。
        self._kid_attempts: dict[str, float] = {}

    def _fetch(self) -> None:
        request = urllib.request.Request(self._url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=_JWKS_FETCH_TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        keys = {}
        for key in data.get("keys", []):
            kid = key.get("kid")
            if kid and key.get("kty") == "RSA":
                keys[str(kid)] = key
        if not keys:
            raise CfAccessError("JWKS 无可用 RSA 密钥")
        self._keys = keys
        self._fetched_at = time.monotonic()

    def get(self, kid: str) -> Mapping[str, Any]:
        now = time.monotonic()
        never_fetched = self._fetched_at == 0.0
        expired = never_fetched or (now - self._fetched_at >= self._ttl)
        key = self._keys.get(kid)
        if key is not None and not expired:
            return key
        # 从未拉取：无条件首拉。
        # 未知 kid：每 kid 60s 冷却内允许"一次"刷新尝试（任务书语义），
        # 避免攻击者用随机 kid 打爆 JWKS 端点；失败保留旧缓存。
        # 已知 kid 缓存过期：全局冷却。
        should_refresh = False
        if never_fetched:
            should_refresh = True
        elif key is None:
            last_attempt = self._kid_attempts.get(kid)
            # 从未为本 kid 尝试过刷新：立即试一次（新 kid 上线场景）。
            if last_attempt is None or now - last_attempt >= _JWKS_REFRESH_COOLDOWN:
                self._kid_attempts[kid] = now
                should_refresh = True
        elif expired and now - self._last_refresh_attempt >= _JWKS_REFRESH_COOLDOWN:
            should_refresh = True
        if should_refresh:
            self._last_refresh_attempt = now
            try:
                self._fetch()
            except (CfAccessError, OSError, ValueError):
                pass  # 刷新失败：保留旧缓存继续
        key = self._keys.get(kid)
        if key is None:
            raise CfAccessError("未知 kid：" + kid)
        return key


def verify_rs256(token: str, jwks: JwksCache, *, team_domain: str, aud: str,
                 allowed_emails: list[str],
                 allowed_service_tokens: Sequence[str] = (),
                 now: Optional[float] = None,
                 clock_skew_seconds: int = 60) -> dict:
    """严格验签 + claims 校验；返回 payload。失败抛 CfAccessError。"""
    now = now if now is not None else time.time()
    parts = token.split(".")
    if len(parts) != 3:
        raise CfAccessError("token 结构非法")
    header_b64, payload_b64, sig_b64 = parts
    try:
        header = json.loads(_b64url_decode(header_b64))
        payload = json.loads(_b64url_decode(payload_b64))
    except (ValueError, UnicodeDecodeError) as exc:
        raise CfAccessError("header/payload 解析失败") from exc
    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise CfAccessError("header/payload 必须是对象")

    # 算法严格白名单（防 alg:none / HS256 混淆）。
    if header.get("alg") != "RS256":
        raise CfAccessError("alg 必须是 RS256")
    kid = header.get("kid")
    if not isinstance(kid, str) or not kid:
        raise CfAccessError("缺少 kid")

    jwk = jwks.get(kid)
    if jwk.get("kty") != "RSA":
        raise CfAccessError("kty 必须是 RSA")
    try:
        n_int = _int_from_b64(str(jwk["n"]))
        e_int = _int_from_b64(str(jwk["e"]))
    except (KeyError, ValueError) as exc:
        raise CfAccessError("JWK 参数缺失") from exc
    if n_int.bit_length() < 2048:
        raise CfAccessError("RSA 模数不足 2048 bit")

    # RFC 8017 EMSA-PKCS1-v1_5 完整块比对。
    signature = _b64url_decode(sig_b64)
    k = (n_int.bit_length() + 7) // 8
    if len(signature) != k:
        raise CfAccessError("签名长度与模数不一致")
    sig_int = int.from_bytes(signature, "big")
    if sig_int >= n_int:
        raise CfAccessError("签名数值越界")
    em = pow(sig_int, e_int, n_int).to_bytes(k, "big")
    ps_len = k - 3 - len(DER_SHA256_PREFIX) - 32
    if ps_len < 8:
        raise CfAccessError("模数过小，无法构造 PKCS#1 块")
    digest = hashlib.sha256((header_b64 + "." + payload_b64).encode("ascii")).digest()
    expected_em = b"\x00\x01" + b"\xff" * ps_len + b"\x00" + DER_SHA256_PREFIX + digest
    if not hmac.compare_digest(em, expected_em):
        raise CfAccessError("RS256 验签失败")

    # Claims 严格校验。
    expected_iss = "https://" + team_domain
    if payload.get("iss") != expected_iss:
        raise CfAccessError("iss 不匹配")
    token_aud = payload.get("aud")
    aud_list = token_aud if isinstance(token_aud, list) else [token_aud]
    if aud not in aud_list:
        raise CfAccessError("aud 不匹配")
    exp = payload.get("exp")
    if not isinstance(exp, (int, float)) or exp <= now - clock_skew_seconds:
        raise CfAccessError("token 已过期")
    nbf = payload.get("nbf")
    if isinstance(nbf, (int, float)) and nbf > now + clock_skew_seconds:
        raise CfAccessError("token 未生效")
    email = payload.get("email")
    if isinstance(email, str) and email.lower() in {e.lower() for e in allowed_emails}:
        return payload
    # Service Token 签发的 JWT 不带 email，身份标识在 common_name（值=Client ID）。
    common_name = payload.get("common_name")
    if isinstance(common_name, str) and common_name in allowed_service_tokens:
        return payload
    raise CfAccessError("邮箱不在允许列表" if isinstance(email, str) else "身份不在允许列表")
