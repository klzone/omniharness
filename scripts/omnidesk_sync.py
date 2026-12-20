#!/usr/bin/env python3
"""OmniDesk 离线优先三方增量同步客户端（夜间规划 M4）。

单文件、纯 Python 3 标准库，Windows / macOS / Linux 通用。

同步模型：
  * local    = 本机同步域目录的当前内容
  * remote   = Gateway /api/sync/manifest 返回的内容
  * snapshot = 上一次成功同步后的状态（state_file）

三方比较用于区分「新增 / 修改 / 删除 / 冲突」，不依赖 mtime。
所有本地写入都先在隐藏临时文件中完成并 fsync，再 os.replace 原子发布；
每个域的网络操作全部成功后才执行本地落盘，断网时本地文件与快照保持不变。
删除一律软删：远端走 /api/sync/delete，本地移入 <scope_root>/.trash/。
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import http.client
import io
import json
import os
import shutil
import signal
import socket
import stat
import sys
import tarfile
import tempfile
import threading
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPSHandler, Request, build_opener

SCOPE_NAMES = (
    "knowledge",
    "writing",
    "worklog",
    "tasks",
    "materials",
    "work",
    "library",
    "artifacts",
    "reading",
)
SYNC_MAX_FILE_BYTES = 20 * 1024 * 1024
SYNC_BUNDLE_MAX_BYTES = 64 * 1024 * 1024
SYNC_BUNDLE_THRESHOLD = 8
HTTP_TIMEOUT_SECONDS = 60.0
HTTP_RETRY_ATTEMPTS = 3
HTTP_RETRY_DELAYS_SECONDS = (0.5, 1.5)
OFFLINE_HTTP_STATUS = frozenset({502, 503, 504, 520, 521, 522, 523, 524, 530})
CONFLICT_HISTORY_LIMIT = 500

# 应用内同步的进度文件（可选）。脚本单线程运行，用模块级状态写 JSON 即可。
_PROGRESS_FILE: Optional[Path] = None
_PROGRESS: Dict[str, Any] = {}


def configure_progress(path_value: Optional[str]) -> None:
    global _PROGRESS_FILE, _PROGRESS
    _PROGRESS_FILE = Path(path_value) if path_value else None
    _PROGRESS = {
        "phase": "starting",
        "scope": "",
        "message": "准备同步",
        "completed": 0,
        "total": 0,
        "pulled": 0,
        "pushed": 0,
        "backed_up": 0,
        "deleted": 0,
        "conflicts": 0,
        "updated_at": time.time(),
    }
    _flush_progress()


def _flush_progress() -> None:
    if _PROGRESS_FILE is None:
        return
    try:
        _PROGRESS_FILE.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(_PROGRESS, ensure_ascii=False).encode("utf-8")
        _atomic_write_bytes(_PROGRESS_FILE, payload)
    except OSError:
        pass


def progress_update(**fields: Any) -> None:
    if _PROGRESS_FILE is None:
        return
    _PROGRESS.update(fields)
    _PROGRESS["updated_at"] = time.time()
    _flush_progress()


def progress_increment(completed: int = 0, **fields: Any) -> None:
    if _PROGRESS_FILE is None:
        return
    _PROGRESS["completed"] = int(_PROGRESS.get("completed") or 0) + int(completed)
    for key, value in fields.items():
        _PROGRESS[key] = int(_PROGRESS.get(key) or 0) + int(value)
    _PROGRESS["updated_at"] = time.time()
    _flush_progress()


def _progress_change(action: str) -> None:
    if _PROGRESS_FILE is None:
        return
    if action in ("pull", "conflict"):
        progress_increment(1, pulled=1, conflicts=1 if action == "conflict" else 0)
    elif action == "push":
        progress_increment(1, pushed=1)
    elif action in ("remote-delete", "local-trash"):
        progress_increment(1, deleted=1)
    else:
        progress_increment(1)

# 与服务端 gateway_sync.py 的忽略清单保持对齐。
IGNORED_DIRS = frozenset(
    {
        ".trash",
        ".history",
        ".candidates",
        ".git",
        ".obsidian",
        "__pycache__",
        "node_modules",
        "target",
        "dist",
    }
)
IGNORED_NAMES = frozenset(
    {
        ".ds_store",
        "thumbs.db",
        "desktop.ini",
        "owner.json",
        "events.jsonl",
        "credentials",
        "dsh-home",
        "agents-home",
        "engine-state",
    }
)
IGNORED_SUFFIXES = (
    ".sqlite",
    ".sqlite-wal",
    ".sqlite-shm",
    ".db",
    ".db-wal",
    ".db-shm",
    ".bak",
    ".pyc",
    ".tmp",
    ".orig",
    ".log",
)

# 成果目录只同步最终交付文件，跳过脚本、字体、数据中间文件和源码目录。
FINAL_ARTIFACT_SUFFIXES = frozenset(
    {
        ".docx",
        ".doc",
        ".pdf",
        ".pptx",
        ".ppt",
        ".xlsx",
        ".xls",
        ".md",
        ".txt",
        ".rtf",
        ".odt",
        ".ods",
        ".odp",
        ".html",
        ".htm",
        ".png",
        ".jpg",
        ".jpeg",
        ".webp",
        ".svg",
    }
)
ARTIFACT_SKIP_DIRS = frozenset(
    {"staging", "fonts", "diag", "scripts", "node_modules", "__pycache__", "dist", "target"}
)


class SyncError(Exception):
    """同步客户端可预期错误基类。"""


class ConfigError(SyncError):
    """配置文件缺失或字段非法。"""


class OfflineError(SyncError):
    """网络不可用、连接失败或服务端离线。"""


class AuthError(SyncError):
    """401/403，凭证或 Cloudflare Access 配置有问题。"""


class NotFoundError(SyncError):
    """远端文件不存在（404）。"""


class IntegrityError(SyncError):
    """下载内容与服务器声明或本地计算出的 SHA-256 不一致。"""


class MissingScopeError(SyncError):
    """服务端未配置该同步域（通常域根目录不存在）。"""


class ConflictError(SyncError):
    """409 乐观锁冲突。"""

    def __init__(self, message: str, *, current_sha256: str = "") -> None:
        super().__init__(message)
        self.current_sha256 = current_sha256


class ApiError(SyncError):
    """其余非预期 HTTP 响应。"""

    def __init__(self, message: str, *, status: int = 0, code: str = "") -> None:
        super().__init__(message)
        self.status = status
        self.code = code


@dataclass
class SyncConfig:
    server_url: str
    scopes: Dict[str, str]
    state_file: Path
    interval_seconds: int
    cf_client_id: str
    cf_client_secret: str
    bearer_token: str

    def request_headers(self) -> Dict[str, str]:
        headers = {
            "Accept": "application/json, */*",
            "Accept-Encoding": "gzip",
            "User-Agent": "OmniDeskSync/1.0",
        }
        # 生产通道优先使用 Cloudflare Service Token；本地/测试通道用 Bearer。
        if self.cf_client_id and self.cf_client_secret:
            headers["CF-Access-Client-Id"] = self.cf_client_id
            headers["CF-Access-Client-Secret"] = self.cf_client_secret
        elif self.bearer_token:
            headers["Authorization"] = "Bearer " + self.bearer_token
        return headers


def _is_ignored_segment(segment: str) -> bool:
    """与服务端一致的忽略判定：隐藏项、运行时数据与数据库文件。"""
    if not segment or segment.startswith(".") or segment.startswith("~$"):
        return True
    lowered = segment.lower()
    if ".win-conflict-" in lowered or ".bak-" in lowered or ".tmp-" in lowered:
        return True
    if lowered.startswith("first-align-backup-"):
        return True
    if lowered in IGNORED_DIRS or lowered in IGNORED_NAMES:
        return True
    return any(lowered.endswith(suffix) for suffix in IGNORED_SUFFIXES)


def _is_excluded_reading_path(rel_path: str) -> bool:
    """RSS 订阅与文章（正文/摘要/元数据）以及导出副本不参与同步。"""
    return (
        rel_path.startswith("rss/")
        or rel_path.startswith("books/rss-")
        or rel_path.startswith("meta/rss-")
        or rel_path.startswith("exports/")
    )


def _is_final_artifact(rel_path: str) -> bool:
    parts = rel_path.split("/")
    if not parts:
        return False
    suffix = Path(parts[-1]).suffix.lower()
    if suffix not in FINAL_ARTIFACT_SUFFIXES:
        return False
    for segment in parts[:-1]:
        lowered = segment.lower()
        if (
            lowered in ARTIFACT_SKIP_DIRS
            or lowered.endswith("-src")
            or lowered.endswith("_src")
        ):
            return False
    return True


def _is_writing_versions_dir(scope: str, rel_dir: str) -> bool:
    parts = rel_dir.split("/")
    if scope == "work":
        return len(parts) >= 3 and parts[0] == "写作" and parts[2] == "versions"
    if scope == "writing":
        return len(parts) >= 2 and parts[1] == "versions"
    return False


def _is_writing_versions_path(scope: str, rel_path: str) -> bool:
    parts = rel_path.split("/")
    if scope == "work":
        return len(parts) >= 4 and parts[0] == "写作" and parts[2] == "versions"
    if scope == "writing":
        return len(parts) >= 3 and parts[1] == "versions"
    return False


def _is_filtered_path(scope: str, rel_path: str) -> bool:
    if scope == "reading":
        return _is_excluded_reading_path(rel_path)
    if scope == "artifacts":
        return not _is_final_artifact(rel_path)
    if scope in ("work", "writing"):
        return _is_writing_versions_path(scope, rel_path)
    return False


def _is_filtered_dir(scope: str, rel_dir: str) -> bool:
    if scope == "reading":
        return (
            rel_dir == "rss"
            or rel_dir.startswith("rss/")
            or rel_dir == "exports"
            or rel_dir.startswith("exports/")
        )
    if scope == "artifacts":
        lowered = rel_dir.rsplit("/", 1)[-1].lower()
        return (
            lowered in ARTIFACT_SKIP_DIRS
            or lowered.endswith("-src")
            or lowered.endswith("_src")
        )
    if scope in ("work", "writing"):
        return _is_writing_versions_dir(scope, rel_dir)
    return False


def _is_progress_path(scope: str, rel_path: str) -> bool:
    """阅读进度/时长文件单独做累加合并，不参与普通覆盖同步。"""
    return scope == "reading" and rel_path.startswith("progress/") and rel_path.endswith(".json")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _safe_local_path(root: Path, rel_path: str) -> Path:
    """把服务端相对路径映射到本地绝对路径，拒绝越界与忽略项。"""
    if not rel_path or rel_path.startswith(("/", "\\")) or "\x00" in rel_path:
        raise SyncError("非法的同步相对路径：" + repr(rel_path))
    parsed_segments = rel_path.split("/")
    for segment in parsed_segments:
        if segment in ("", ".", "..") or _is_ignored_segment(segment):
            raise SyncError("非法的同步路径段：" + repr(rel_path))
    return root.joinpath(*parsed_segments)


def _fsync_directory(directory: Path) -> None:
    try:
        fd = os.open(str(directory), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    """同目录临时文件 + fsync + os.replace，跨平台原子写入。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=str(path.parent))
    temp = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except OSError:
        try:
            temp.unlink()
        except OSError:
            pass
        raise
    _fsync_directory(path.parent)


def _stage_bytes(target: Path, data: bytes) -> Path:
    """把下载内容写到目标同目录的隐藏临时文件，暂不发布。"""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix="." + target.name + ".", suffix=".tmp", dir=str(target.parent))
    temp = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError:
        try:
            temp.unlink()
        except OSError:
            pass
        raise
    return temp


def _expand_path(value: str) -> Path:
    expanded = os.path.expandvars(os.path.expanduser(value))
    return Path(os.path.abspath(expanded))


def load_config(path: Path) -> SyncConfig:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise ConfigError(
            "配置文件不存在：" + str(path) + "。请参考 docs/remote-access/win-sync-setup.md 创建。"
        ) from exc
    except OSError as exc:
        raise ConfigError("无法读取配置文件：" + str(path) + "（" + str(exc) + "）") from exc
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise ConfigError("配置文件不是合法 JSON：" + str(path)) from exc
    if not isinstance(data, dict):
        raise ConfigError("配置文件顶层必须是 JSON 对象")

    server_url = data.get("server_url")
    if not isinstance(server_url, str) or not server_url.strip():
        raise ConfigError("server_url 必须是非空字符串")
    server_url = server_url.strip().rstrip("/")
    parsed_url = urlsplit(server_url)
    if parsed_url.scheme not in ("http", "https") or not parsed_url.netloc:
        raise ConfigError("server_url 必须是 http:// 或 https:// 开头的完整地址")

    scopes_raw = data.get("scopes")
    if not isinstance(scopes_raw, dict) or not scopes_raw:
        raise ConfigError("scopes 必须是非空对象：scope 名 -> 本地目录")
    scopes: Dict[str, str] = {}
    for scope, local_dir in scopes_raw.items():
        if scope not in SCOPE_NAMES:
            raise ConfigError(
                "未知同步域 " + repr(scope) + "，只允许：" + " / ".join(SCOPE_NAMES)
            )
        if not isinstance(local_dir, str) or not local_dir.strip():
            raise ConfigError("同步域 " + scope + " 的本地目录必须是非空字符串")
        scopes[scope] = str(_expand_path(local_dir.strip()))

    state_value = data.get("state_file")
    if state_value in (None, ""):
        state_file = path.with_name("sync-state.json")
    elif isinstance(state_value, str):
        state_file = _expand_path(state_value.strip())
    else:
        raise ConfigError("state_file 必须是字符串")

    interval = data.get("interval_seconds", 1800)
    if isinstance(interval, bool) or not isinstance(interval, int) or interval <= 0:
        raise ConfigError("interval_seconds 必须是正整数秒")

    cf_client_id = data.get("cf_client_id") or ""
    cf_client_secret = data.get("cf_client_secret") or ""
    bearer_token = data.get("bearer_token") or ""
    for name, value in (
        ("cf_client_id", cf_client_id),
        ("cf_client_secret", cf_client_secret),
        ("bearer_token", bearer_token),
    ):
        if not isinstance(value, str):
            raise ConfigError(name + " 必须是字符串")
    cf_client_id = cf_client_id.strip()
    cf_client_secret = cf_client_secret.strip()
    bearer_token = bearer_token.strip()
    if (cf_client_id and not cf_client_secret) or (cf_client_secret and not cf_client_id):
        raise ConfigError("cf_client_id 与 cf_client_secret 必须同时配置")
    if not (bearer_token or (cf_client_id and cf_client_secret)):
        raise ConfigError("必须配置 bearer_token，或同时配置 cf_client_id 与 cf_client_secret")

    return SyncConfig(
        server_url=server_url,
        scopes=scopes,
        state_file=state_file,
        interval_seconds=interval,
        cf_client_id=cf_client_id,
        cf_client_secret=cf_client_secret,
        bearer_token=bearer_token,
    )


def _empty_state() -> Dict[str, Any]:
    return {"last_sync": 0.0, "snapshots": {}, "conflicts": [], "roots": {}}


def _backup_corrupt_state(path: Path) -> Optional[Path]:
    stamp = int(time.time())
    candidate = path.with_name(path.name + ".corrupt-" + str(stamp))
    attempt = 0
    while candidate.exists():
        attempt += 1
        candidate = path.with_name(path.name + ".corrupt-" + str(stamp) + "-" + str(attempt))
    try:
        shutil.copy2(path, candidate)
    except OSError as exc:
        print("[warning] 无法备份损坏的状态文件：" + str(exc))
        return None
    return candidate


def load_state(path: Path, *, repair: bool) -> Dict[str, Any]:
    """读取状态；不存在或损坏时按首次同步处理，不终止同步。"""
    if not path.exists():
        return _empty_state()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("状态文件顶层不是对象")
        snapshots = data.get("snapshots")
        conflicts = data.get("conflicts")
        if not isinstance(snapshots, dict) or not isinstance(conflicts, list):
            raise ValueError("状态文件缺少 snapshots/conflicts")
        for scope_files in snapshots.values():
            if not isinstance(scope_files, dict):
                raise ValueError("快照域内容不是对象")
            for item in scope_files.values():
                if not isinstance(item, dict) or not isinstance(item.get("sha256"), str):
                    raise ValueError("快照条目缺少 sha256")
        if any(not isinstance(item, dict) for item in conflicts):
            raise ValueError("冲突记录格式非法")
        roots_raw = data.get("roots")
        roots: Dict[str, str] = {}
        if isinstance(roots_raw, dict):
            for scope_name, root_value in roots_raw.items():
                if isinstance(scope_name, str) and isinstance(root_value, str) and root_value:
                    roots[scope_name] = root_value
        last_sync = float(data.get("last_sync") or 0.0)
    except (OSError, ValueError, TypeError) as exc:
        if repair:
            backup = _backup_corrupt_state(path)
            if backup is not None:
                print("[warning] 状态文件损坏，已备份到 " + str(backup))
            else:
                print("[warning] 状态文件损坏，按首次同步处理")
        else:
            print("[warning] 状态文件损坏，按空状态显示：" + str(exc))
        return _empty_state()
    return {"last_sync": last_sync, "snapshots": snapshots, "conflicts": conflicts, "roots": roots}


def save_state(path: Path, state: Dict[str, Any]) -> None:
    payload = json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8")
    _atomic_write_bytes(path, payload)


def _resolved_addresses(host: str, port: int) -> List[Tuple[Any, ...]]:
    infos = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
    ipv4 = [item for item in infos if item[0] == socket.AF_INET]
    ipv6 = [item for item in infos if item[0] == socket.AF_INET6]
    others = [item for item in infos if item[0] not in (socket.AF_INET, socket.AF_INET6)]
    return ipv4 + ipv6 + others


class _FallbackHTTPSConnection(http.client.HTTPSConnection):
    """逐个地址完成 TCP + TLS 握手；优先 IPv4，失败后再试 IPv6。

    urllib 默认只在 TCP 连接失败时回退地址。在双栈网络里，如果 IPv6 TCP
    能连上但 TLS 握手被重置，它不会再尝试 IPv4，导致同步在无代理网络下
    直接报错；这里把 TLS 握手也纳入逐地址回退。
    """

    def connect(self) -> None:
        if self._tunnel_host:
            super().connect()
            return
        last_error: Optional[BaseException] = None
        for family, socktype, proto, _canonname, sockaddr in _resolved_addresses(
            self.host, self.port
        ):
            sock: Optional[socket.socket] = None
            try:
                sock = socket.socket(family, socktype, proto)
                if self.timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                    sock.settimeout(self.timeout)
                if self.source_address:
                    sock.bind(self.source_address)
                sock.connect(sockaddr)
                try:
                    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
                self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
                return
            except OSError as exc:
                last_error = exc
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                self.sock = None
        if last_error is not None:
            raise last_error
        raise OSError("域名没有可用地址：" + self.host)


class _FallbackHTTPSHandler(HTTPSHandler):
    def https_open(self, req: Request) -> Any:
        return self.do_open(_FallbackHTTPSConnection, req, context=self._context)


_HTTP_OPENER: Any = None


def _urlopen(request: Request, *, timeout: float) -> Any:
    global _HTTP_OPENER
    if _HTTP_OPENER is None:
        _HTTP_OPENER = build_opener(_FallbackHTTPSHandler())
    return _HTTP_OPENER.open(request, timeout=timeout)


class SyncTransport:
    """urllib 封装：统一认证头、错误分类与响应校验。"""

    def __init__(
        self,
        config: SyncConfig,
        *,
        timeout: float = HTTP_TIMEOUT_SECONDS,
        attempts: int = HTTP_RETRY_ATTEMPTS,
    ) -> None:
        self.base_url = config.server_url.rstrip("/")
        self.headers = config.request_headers()
        self.timeout = float(timeout)
        self.attempts = max(1, int(attempts))

    def _open(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Dict[str, str]] = None,
        payload: Optional[Dict[str, Any]] = None,
    ) -> Tuple[bytes, Dict[str, str]]:
        url = self.base_url + path
        if query:
            url += "?" + urlencode(query)
        headers = dict(self.headers)
        data: Optional[bytes] = None
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        last_error: Optional[OfflineError] = None
        for attempt in range(1, self.attempts + 1):
            try:
                return self._open_once(
                    method,
                    path,
                    url,
                    headers,
                    data,
                )
            except OfflineError as exc:
                last_error = exc
                if attempt >= self.attempts:
                    raise
                delay = HTTP_RETRY_DELAYS_SECONDS[
                    min(attempt - 1, len(HTTP_RETRY_DELAYS_SECONDS) - 1)
                ]
                print(
                    "[retry] "
                    + method
                    + " "
                    + path
                    + " 第 "
                    + str(attempt)
                    + "/"
                    + str(self.attempts)
                    + " 次失败："
                    + str(exc)
                    + "；"
                    + str(delay)
                    + "s 后重试"
                )
                time.sleep(delay)
        raise last_error or OfflineError("网络请求失败")

    def _open_once(
        self,
        method: str,
        path: str,
        url: str,
        headers: Dict[str, str],
        data: Optional[bytes],
    ) -> Tuple[bytes, Dict[str, str]]:
        request = Request(url, data=data, headers=headers, method=method)
        try:
            with _urlopen(request, timeout=self.timeout) as response:
                raw = response.read()
                response_headers = {key.lower(): value for key, value in response.headers.items()}
        except HTTPError as exc:
            body = b""
            try:
                body = exc.read()
            except OSError:
                pass
            try:
                self._raise_http_error(exc.code, body)
            except OfflineError as offline:
                raise OfflineError(f"{method} {path}：{offline}") from exc
            raise ApiError("HTTP " + str(exc.code)) from exc
        except (URLError, socket.timeout, TimeoutError, ConnectionError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            raise OfflineError(f"{method} {path}：{reason}") from exc
        encoding = response_headers.get("content-encoding", "").strip().lower()
        if encoding == "gzip" and raw:
            try:
                raw = gzip.decompress(raw)
            except (OSError, EOFError) as exc:
                raise ApiError(f"{method} {path}：响应 gzip 解压失败") from exc
        return raw, response_headers

    @staticmethod
    def _raise_http_error(status: int, raw_body: bytes) -> None:
        message = ""
        code = ""
        detail: Dict[str, Any] = {}
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
            error = parsed.get("error") if isinstance(parsed, dict) else None
            if isinstance(error, dict):
                message = str(error.get("message") or "")
                code = str(error.get("code") or "")
                if isinstance(error.get("detail"), dict):
                    detail = error["detail"]
        except (ValueError, UnicodeDecodeError):
            message = raw_body.decode("utf-8", errors="replace")[:200]
        suffix = "：" + message if message else ""
        if status in (401, 403):
            raise AuthError("HTTP " + str(status) + " " + code + suffix)
        if status in OFFLINE_HTTP_STATUS:
            raise OfflineError("HTTP " + str(status) + suffix)
        if status == 409:
            raise ConflictError(message or "远端文件已被修改", current_sha256=str(detail.get("current_sha256") or ""))
        if status == 404:
            raise NotFoundError(message or "远端文件不存在")
        raise ApiError("HTTP " + str(status) + " " + code + suffix, status=status, code=code)

    def json_request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Dict[str, str]] = None,
        payload: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        raw, _headers = self._open(method, path, query=query, payload=payload)
        if not raw:
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise ApiError("服务端返回了非 JSON 响应") from exc
        if not isinstance(parsed, dict):
            raise ApiError("服务端 JSON 响应不是对象")
        return parsed

    def download(self, scope: str, rel_path: str) -> Tuple[bytes, str]:
        try:
            raw, headers = self._open("GET", "/api/sync/file", query={"scope": scope, "path": rel_path})
        except OfflineError as exc:
            raise OfflineError(f"同步域 {scope}：{exc}") from exc
        digest = _sha256_bytes(raw)
        declared = headers.get("x-omni-sha256", "").strip().lower()
        if declared and declared != digest:
            raise IntegrityError(
                "下载内容 SHA-256 与响应头不一致：" + scope + "/" + rel_path
            )
        return raw, digest

    def download_bundle(self, scope: str, paths: List[str]) -> Dict[str, bytes]:
        """一次请求下载多个文件（服务端 tar.gz 打包）；调用方按 manifest 校验每个文件摘要。"""
        raw, _headers = self._open(
            "POST",
            "/api/sync/bundle",
            payload={"scope": scope, "paths": paths},
        )
        wanted = set(paths)
        files: Dict[str, bytes] = {}
        try:
            with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
                for member in archive.getmembers():
                    if not member.isfile() or member.name not in wanted:
                        continue
                    handle = archive.extractfile(member)
                    if handle is None:
                        continue
                    files[member.name] = handle.read()
        except (tarfile.TarError, OSError) as exc:
            raise ApiError("批量下载包解析失败：" + str(exc)) from exc
        return files

    def fetch_manifest_bundle(
        self, scope: str
    ) -> Tuple[Dict[str, Dict[str, Any]], Optional[str]]:
        try:
            payload = self.json_request("GET", "/api/sync/manifest", query={"scope": scope})
        except OfflineError as exc:
            raise OfflineError(f"同步域 {scope}：{exc}") from exc
        except ApiError as exc:
            if exc.status == 400 and ("不存在" in str(exc) or "未配置" in str(exc)):
                raise MissingScopeError(str(exc)) from exc
            raise
        scopes = payload.get("scopes")
        if not isinstance(scopes, dict) or scope not in scopes:
            raise MissingScopeError("服务端 manifest 未返回同步域：" + scope)
        items = scopes.get(scope)
        files = _normalize_manifest(items, scope, warn=True) if isinstance(items, list) else {}
        mac_root: Optional[str] = None
        roots = payload.get("roots")
        if isinstance(roots, dict):
            value = roots.get(scope)
            if isinstance(value, str) and value.strip():
                mac_root = value
        return files, mac_root

    def fetch_manifest(self, scope: str) -> Dict[str, Dict[str, Any]]:
        files, _mac_root = self.fetch_manifest_bundle(scope)
        return files


def _normalize_manifest(items: List[Any], scope: str, *, warn: bool) -> Dict[str, Dict[str, Any]]:
    normalized: Dict[str, Dict[str, Any]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        rel_path = item.get("rel_path")
        digest = item.get("sha256")
        if not isinstance(rel_path, str) or not isinstance(digest, str) or len(digest) != 64:
            continue
        if _is_filtered_path(scope, rel_path):
            continue
        try:
            _safe_local_path(Path("."), rel_path)
        except SyncError:
            if warn:
                print("[warning] 忽略服务端返回的非法路径：" + scope + "/" + repr(rel_path))
            continue
        normalized[rel_path] = {
            "sha256": digest.lower(),
            "size": int(item.get("size") or 0),
            "mtime": float(item.get("mtime") or 0.0),
        }
    return normalized


def _cached_sha256_from_snapshot(
    snapshot: Optional[Dict[str, Any]],
    rel_path: str,
    size: int,
    mtime: float,
) -> Optional[str]:
    if not isinstance(snapshot, dict):
        return None
    prev = snapshot.get(rel_path)
    if not isinstance(prev, dict):
        return None
    prev_sha = prev.get("sha256")
    if not isinstance(prev_sha, str) or len(prev_sha) != 64:
        return None
    try:
        prev_size = int(prev.get("size") if prev.get("size") is not None else -1)
        prev_mtime = float(prev.get("mtime") if prev.get("mtime") is not None else -1.0)
    except (TypeError, ValueError):
        return None
    if prev_size == size and abs(prev_mtime - mtime) < 1e-3:
        return prev_sha.lower()
    return None


def scan_local(
    root: Path,
    *,
    scope: Optional[str] = None,
    snapshot: Optional[Dict[str, Any]] = None,
) -> Dict[str, Dict[str, Any]]:
    files: Dict[str, Dict[str, Any]] = {}
    if not root.is_dir():
        return files
    for current, dirnames, filenames in os.walk(str(root), followlinks=False):
        current_path = Path(current)
        kept: List[str] = []
        for name in dirnames:
            if _is_ignored_segment(name) or os.path.islink(os.path.join(current, name)):
                continue
            if scope is not None:
                rel_dir = (current_path / name).relative_to(root).as_posix()
                if _is_filtered_dir(scope, rel_dir):
                    continue
            kept.append(name)
        dirnames[:] = kept
        for name in filenames:
            if _is_ignored_segment(name):
                continue
            full = current_path / name
            if full.is_symlink():
                continue
            try:
                info = full.stat()
            except OSError:
                continue
            if not stat.S_ISREG(info.st_mode):
                continue
            relative = full.relative_to(root).as_posix()
            if scope is not None and _is_filtered_path(scope, relative):
                continue
            size = int(info.st_size)
            mtime = float(info.st_mtime)
            digest = _cached_sha256_from_snapshot(snapshot, relative, size, mtime)
            if digest is None:
                try:
                    digest = _sha256_file(full)
                except OSError:
                    continue
            files[relative] = {
                "sha256": digest,
                "size": size,
                "mtime": mtime,
            }
    return files


@dataclass
class PlannedChange:
    action: str
    rel_path: str
    expected_local_sha: Optional[str] = None
    expected_remote_sha: Optional[str] = None
    make_conflict_copy: bool = False
    is_conflict: bool = False


@dataclass
class ScopePlan:
    scope: str
    changes: List[PlannedChange]
    refresh: List[Dict[str, Any]]
    forget: List[str]
    warnings: List[str]


def build_plan(
    scope: str,
    local: Dict[str, Dict[str, Any]],
    remote: Dict[str, Dict[str, Any]],
    snapshot: Dict[str, Dict[str, Any]],
) -> ScopePlan:
    changes: List[PlannedChange] = []
    refresh: List[Dict[str, Any]] = []
    forget: List[str] = []
    warnings: List[str] = []
    for rel_path in sorted(set(local) | set(remote) | set(snapshot)):
        local_item = local.get(rel_path)
        remote_item = remote.get(rel_path)
        snapshot_item = snapshot.get(rel_path)
        local_sha = local_item.get("sha256") if local_item else None
        remote_sha = remote_item.get("sha256") if remote_item else None
        snapshot_sha = snapshot_item.get("sha256") if snapshot_item else None

        if remote_item and not local_item:
            if snapshot_item is None:
                changes.append(PlannedChange("pull", rel_path))
            elif remote_sha == snapshot_sha:
                changes.append(
                    PlannedChange("remote-delete", rel_path, expected_remote_sha=snapshot_sha)
                )
            else:
                changes.append(
                    PlannedChange(
                        "conflict",
                        rel_path,
                        expected_local_sha=None,
                        expected_remote_sha=remote_sha,
                        make_conflict_copy=False,
                        is_conflict=True,
                    )
                )
            continue

        if local_item and not remote_item:
            if snapshot_item is None:
                if local_item.get("size", 0) > SYNC_MAX_FILE_BYTES:
                    warnings.append("本地文件超过 20MB 上限，跳过上传：" + rel_path)
                    continue
                changes.append(PlannedChange("push", rel_path))
            elif local_sha == snapshot_sha:
                changes.append(
                    PlannedChange("local-trash", rel_path, expected_local_sha=snapshot_sha)
                )
            else:
                if local_item.get("size", 0) > SYNC_MAX_FILE_BYTES:
                    warnings.append("本地文件超过 20MB 上限，跳过上传：" + rel_path)
                    continue
                changes.append(PlannedChange("push", rel_path, expected_remote_sha=None))
            continue

        if local_item and remote_item:
            if local_sha == remote_sha:
                refresh.append({**remote_item, "rel_path": rel_path})
            elif snapshot_item is None:
                changes.append(
                    PlannedChange(
                        "conflict",
                        rel_path,
                        expected_local_sha=local_sha,
                        expected_remote_sha=remote_sha,
                        make_conflict_copy=True,
                        is_conflict=True,
                    )
                )
            elif local_sha == snapshot_sha:
                changes.append(PlannedChange("pull", rel_path, expected_local_sha=local_sha))
            elif remote_sha == snapshot_sha:
                if local_item.get("size", 0) > SYNC_MAX_FILE_BYTES:
                    warnings.append("本地文件超过 20MB 上限，跳过上传：" + rel_path)
                    continue
                changes.append(
                    PlannedChange("push", rel_path, expected_remote_sha=remote_sha)
                )
            else:
                changes.append(
                    PlannedChange(
                        "conflict",
                        rel_path,
                        expected_local_sha=local_sha,
                        expected_remote_sha=remote_sha,
                        make_conflict_copy=True,
                        is_conflict=True,
                    )
                )
            continue

        # 只在快照中出现：两端都已删除，清掉快照记录即可。
        if snapshot_item is not None:
            forget.append(rel_path)

    return ScopePlan(
        scope=scope,
        changes=changes,
        refresh=refresh,
        forget=forget,
        warnings=warnings,
    )


def _conflict_copy_path(target: Path) -> Path:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    base = target.stem + ".win-conflict-" + stamp
    candidate = target.parent / (base + target.suffix)
    attempt = 0
    while candidate.exists():
        attempt += 1
        candidate = target.parent / (base + "-" + str(attempt) + target.suffix)
    return candidate


def _trash_path(trash_dir: Path, target: Path) -> Path:
    stamp = int(time.time())
    base = target.stem + "." + str(stamp)
    candidate = trash_dir / (base + target.suffix)
    attempt = 0
    while candidate.exists():
        attempt += 1
        candidate = trash_dir / (base + "-" + str(attempt) + target.suffix)
    return candidate


@dataclass
class PendingDownload:
    scope: str
    change: PlannedChange
    target: Path
    temp: Path
    remote_item: Dict[str, Any]


@dataclass
class PendingTrash:
    change: PlannedChange
    target: Path
    expected_sha: str


@dataclass
class ScopeExecution:
    plan: ScopePlan
    root: Path
    snapshot: Dict[str, Dict[str, Any]]
    counters: Dict[str, int]
    downloads: List[PendingDownload]
    trashes: List[PendingTrash]


def _record_conflict(conflicts: List[Dict[str, Any]], scope: str, rel_path: str) -> None:
    conflicts.append({"scope": scope, "rel_path": rel_path, "at": time.time()})


def _finalize_download(
    pending: PendingDownload,
    snapshot: Dict[str, Dict[str, Any]],
    counters: Dict[str, int],
    conflicts: List[Dict[str, Any]],
) -> None:
    target = pending.target
    expected = pending.change.expected_local_sha
    if expected is None:
        if target.exists() or target.is_symlink():
            print("[warning] 同步期间本地新建了同名文件，本轮跳过覆盖：" + pending.change.rel_path)
            return
    else:
        if not target.is_file() or target.is_symlink():
            print("[warning] 同步期间本地文件已变化，本轮跳过覆盖：" + pending.change.rel_path)
            return
        try:
            current_sha = _sha256_file(target)
        except OSError:
            print("[warning] 无法读取本地文件，本轮跳过覆盖：" + pending.change.rel_path)
            return
        if current_sha != expected:
            print("[warning] 同步期间本地文件已变化，本轮跳过覆盖：" + pending.change.rel_path)
            return

    if pending.change.is_conflict:
        if pending.change.make_conflict_copy:
            try:
                local_bytes = target.read_bytes()
                conflict_path = _conflict_copy_path(target)
                _atomic_write_bytes(conflict_path, local_bytes)
                print("[conflict] 本地版本已另存：" + str(conflict_path))
            except OSError as exc:
                print("[warning] 冲突副本写入失败，保留本地文件：" + str(exc))
                return
        _record_conflict(conflicts, pending.scope, pending.change.rel_path)
        counters["conflicts"] += 1

    os.replace(pending.temp, target)
    _fsync_directory(target.parent)
    snapshot[pending.change.rel_path] = dict(pending.remote_item)
    counters["pulled"] += 1


def _execute_network_phase(
    transport: SyncTransport,
    config: SyncConfig,
    plan: ScopePlan,
    snapshot: Dict[str, Dict[str, Any]],
    counters: Dict[str, int],
    remote: Optional[Dict[str, Dict[str, Any]]] = None,
) -> ScopeExecution:
    root = Path(config.scopes[plan.scope])
    pending_downloads: List[PendingDownload] = []
    pending_trash: List[PendingTrash] = []

    bundled: Dict[str, bytes] = {}
    pull_changes = [change for change in plan.changes if change.action in ("pull", "conflict")]
    if len(pull_changes) >= SYNC_BUNDLE_THRESHOLD:
        try:
            bundled = transport.download_bundle(plan.scope, [c.rel_path for c in pull_changes])
        except (ApiError, OfflineError, SyncError) as exc:
            print("[warning] 批量下载不可用，回退逐文件下载（" + plan.scope + "）：" + str(exc))
            bundled = {}

    def stage_remote(change: PlannedChange) -> None:
        target = _safe_local_path(root, change.rel_path)
        preloaded = bundled.get(change.rel_path)
        if preloaded is not None:
            raw = preloaded
            digest = _sha256_bytes(raw)
            expected = str((remote or {}).get(change.rel_path, {}).get("sha256") or "").lower()
            if expected and digest.lower() != expected:
                raise IntegrityError("下载内容 SHA-256 与清单不一致：" + plan.scope + "/" + change.rel_path)
        else:
            raw, digest = transport.download(plan.scope, change.rel_path)
        temp = _stage_bytes(target, raw)
        pending_downloads.append(
            PendingDownload(
                scope=plan.scope,
                change=change,
                target=target,
                temp=temp,
                remote_item={
                    "sha256": digest,
                    "size": len(raw),
                    "mtime": time.time(),
                },
            )
        )

    try:
        for change in plan.changes:
            if change.action in ("pull", "conflict"):
                try:
                    stage_remote(change)
                except NotFoundError:
                    if change.expected_local_sha:
                        pending_trash.append(
                            PendingTrash(
                                change=PlannedChange(
                                    "local-trash",
                                    change.rel_path,
                                    expected_local_sha=change.expected_local_sha,
                                ),
                                target=_safe_local_path(root, change.rel_path),
                                expected_sha=change.expected_local_sha,
                            )
                        )
                    else:
                        snapshot.pop(change.rel_path, None)
                        print("[warning] 远端文件在同步期间消失，已跳过：" + change.rel_path)
                _progress_change(change.action)
                continue

            if change.action == "push":
                target = _safe_local_path(root, change.rel_path)
                if target.is_symlink():
                    print("[warning] 本地文件是 symlink，跳过上传：" + change.rel_path)
                    progress_increment(1)
                    continue
                try:
                    raw = target.read_bytes()
                except OSError as exc:
                    print("[warning] 无法读取本地文件，跳过上传：" + change.rel_path + "（" + str(exc) + "）")
                    progress_increment(1)
                    continue
                if len(raw) > SYNC_MAX_FILE_BYTES:
                    print("[warning] 本地文件超过 20MB 上限，跳过上传：" + change.rel_path)
                    progress_increment(1)
                    continue
                digest = _sha256_bytes(raw)
                payload = {
                    "scope": plan.scope,
                    "rel_path": change.rel_path,
                    "content_b64": base64.b64encode(raw).decode("ascii"),
                    "expected_sha256": change.expected_remote_sha,
                }
                try:
                    result = transport.json_request("POST", "/api/sync/file", payload=payload)
                except ConflictError as exc:
                    # 上传成功但响应在链路中丢失时，重试会得到 409 且
                    # current_sha256 恰好等于刚上传的内容；按成功处理，避免误报冲突。
                    if exc.current_sha256.strip().lower() == digest.lower():
                        result = {"sha256": digest, "size": len(raw), "mtime": time.time()}
                    else:
                        try:
                            conflict_change = PlannedChange(
                                "conflict",
                                change.rel_path,
                                expected_local_sha=digest,
                                expected_remote_sha=None,
                                make_conflict_copy=True,
                                is_conflict=True,
                            )
                            stage_remote(conflict_change)
                        except NotFoundError:
                            # 远端在 409 之后又被删除：按新建重试一次。
                            result = transport.json_request(
                                "POST",
                                "/api/sync/file",
                                payload={**payload, "expected_sha256": None},
                            )
                        else:
                            _progress_change("conflict")
                            continue
                else:
                    snapshot[change.rel_path] = {
                        "sha256": str(result.get("sha256") or digest),
                        "size": int(result.get("size") or len(raw)),
                        "mtime": float(result.get("mtime") or time.time()),
                    }
                    counters["pushed"] += 1
                    _progress_change("push")
                    continue
                snapshot[change.rel_path] = {
                    "sha256": str(result.get("sha256") or digest),
                    "size": int(result.get("size") or len(raw)),
                    "mtime": float(result.get("mtime") or time.time()),
                }
                counters["pushed"] += 1
                _progress_change("push")
                continue

            if change.action == "remote-delete":
                _progress_change("remote-delete")
                try:
                    transport.json_request(
                        "POST",
                        "/api/sync/delete",
                        payload={
                            "scope": plan.scope,
                            "rel_path": change.rel_path,
                            "expected_sha256": change.expected_remote_sha,
                        },
                    )
                except NotFoundError:
                    snapshot.pop(change.rel_path, None)
                    counters["deleted"] += 1
                    continue
                except ConflictError:
                    try:
                        conflict_change = PlannedChange(
                            "conflict",
                            change.rel_path,
                            expected_local_sha=None,
                            expected_remote_sha=None,
                            make_conflict_copy=False,
                            is_conflict=True,
                        )
                        stage_remote(conflict_change)
                    except NotFoundError:
                        snapshot.pop(change.rel_path, None)
                        counters["deleted"] += 1
                    continue
                snapshot.pop(change.rel_path, None)
                counters["deleted"] += 1
                continue

            if change.action == "local-trash":
                pending_trash.append(
                    PendingTrash(
                        change=change,
                        target=_safe_local_path(root, change.rel_path),
                        expected_sha=change.expected_local_sha or "",
                    )
                )
                _progress_change("local-trash")

    except BaseException:
        for pending in pending_downloads:
            if pending.temp.exists():
                try:
                    pending.temp.unlink()
                except OSError:
                    pass
        raise

    return ScopeExecution(
        plan=plan,
        root=root,
        snapshot=snapshot,
        counters=counters,
        downloads=pending_downloads,
        trashes=pending_trash,
    )


def _commit_scope(execution: ScopeExecution, conflicts: List[Dict[str, Any]]) -> None:
    """所有域的网络阶段都成功后，才执行本地原子写入与快照更新。"""
    root = execution.root
    for pending in execution.downloads:
        _finalize_download(pending, execution.snapshot, execution.counters, conflicts)

    for pending in execution.trashes:
        target = pending.target
        if not target.is_file() or target.is_symlink():
            print("[warning] 本地文件在同步期间已变化，跳过软删：" + pending.change.rel_path)
            continue
        try:
            current_sha = _sha256_file(target)
        except OSError:
            print("[warning] 无法读取本地文件，跳过软删：" + pending.change.rel_path)
            continue
        if current_sha != pending.expected_sha:
            print("[warning] 本地文件在同步期间已变化，跳过软删：" + pending.change.rel_path)
            continue
        trash_dir = root / ".trash"
        trash_dir.mkdir(parents=True, exist_ok=True)
        destination = _trash_path(trash_dir, target)
        try:
            os.rename(target, destination)
        except OSError as exc:
            print("[warning] 本地软删失败：" + pending.change.rel_path + "（" + str(exc) + "）")
            continue
        _fsync_directory(trash_dir)
        execution.snapshot.pop(pending.change.rel_path, None)
        execution.counters["deleted"] += 1

    for item in execution.plan.refresh:
        rel_path = str(item.get("rel_path") or "")
        if not rel_path:
            continue
        # 使用计划阶段的哈希，而不是提交时重新读取；二者一致才进入 refresh。
        execution.snapshot[rel_path] = {
            "sha256": str(item.get("sha256") or ""),
            "size": int(item.get("size") or 0),
            "mtime": float(item.get("mtime") or 0.0),
        }

    for rel_path in execution.plan.forget:
        execution.snapshot.pop(rel_path, None)


def _count_plan(plan: ScopePlan) -> Dict[str, int]:
    counts = {"pulled": 0, "pushed": 0, "deleted": 0, "conflicts": 0}
    for change in plan.changes:
        if change.action == "pull":
            counts["pulled"] += 1
        elif change.action == "push":
            counts["pushed"] += 1
        elif change.action == "remote-delete":
            counts["deleted"] += 1
        elif change.action == "local-trash":
            counts["deleted"] += 1
        elif change.action == "conflict":
            counts["pulled"] += 1
            counts["conflicts"] += 1
    return counts


def _format_counts(counts: Dict[str, int]) -> str:
    return (
        "拉取 " + str(counts["pulled"])
        + " / 推送 " + str(counts["pushed"])
        + " / 软删 " + str(counts["deleted"])
        + " / 冲突 " + str(counts["conflicts"])
    )


def _print_warnings(warnings: List[str]) -> None:
    for warning in warnings:
        print("[warning] " + warning)


def run_dry_run(
    config: SyncConfig,
    state: Dict[str, Any],
    remote_manifests: Dict[str, Dict[str, Dict[str, Any]]],
    warnings: List[str],
) -> int:
    total = {"pulled": 0, "pushed": 0, "deleted": 0, "conflicts": 0}
    print("[plan] 只计算变更计划，不写盘、不发 POST、不修改快照")
    _print_warnings(warnings)
    for scope, remote in remote_manifests.items():
        snapshot = state["snapshots"].get(scope) or {}
        if not isinstance(snapshot, dict):
            snapshot = {}
        local = scan_local(Path(config.scopes[scope]), scope=scope, snapshot=snapshot)
        if scope == "reading":
            progress_keys = {key for key in set(local) | set(remote) | set(snapshot) if _is_progress_path(scope, key)}
            plan = build_plan(
                scope,
                {k: v for k, v in local.items() if k not in progress_keys},
                {k: v for k, v in remote.items() if k not in progress_keys},
                {k: v for k, v in snapshot.items() if k not in progress_keys},
            )
        else:
            plan = build_plan(scope, local, remote, snapshot)
        _print_warnings(plan.warnings)
        for change in plan.changes:
            print("[plan] " + change.action + " " + scope + " " + change.rel_path)
        counts = _count_plan(plan)
        print("[plan] " + scope + "：" + _format_counts(counts))
        for key in total:
            total[key] += counts[key]
    print("[plan] 合计：" + _format_counts(total))
    return 0


def run_sync(
    config: SyncConfig,
    *,
    dry_run: bool,
    state: Dict[str, Any],
    transport: SyncTransport,
) -> int:
    progress_update(phase="manifest", message="读取 Mac 文件清单…")
    remote_manifests: Dict[str, Dict[str, Dict[str, Any]]] = {}
    warnings: List[str] = []
    for scope in config.scopes:
        try:
            remote_manifests[scope] = transport.fetch_manifest(scope)
        except MissingScopeError:
            warnings.append("服务端未配置同步域 " + scope + "（域根不存在），本轮跳过该域")

    if dry_run:
        return run_dry_run(config, state, remote_manifests, warnings)

    _print_warnings(warnings)
    total = {"pulled": 0, "pushed": 0, "deleted": 0, "conflicts": 0}
    per_scope: Dict[str, Dict[str, int]] = {}
    new_conflicts: List[Dict[str, Any]] = list(state["conflicts"])
    executions: List[ScopeExecution] = []
    prepared: List[Tuple[str, Path, Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]], ScopePlan]] = []
    saved_progress: Dict[str, Dict[str, Any]] = {}
    progress_total = 0
    try:
        for scope, remote in remote_manifests.items():
            local_root = Path(config.scopes[scope])
            snapshot_value = state["snapshots"].get(scope) or {}
            if not isinstance(snapshot_value, dict):
                snapshot_value = {}
            local = scan_local(local_root, scope=scope, snapshot=snapshot_value)
            _guard_scope_root(state, scope, remote, local_root, local)
            if scope == "reading":
                saved_progress = {
                    key: value for key, value in snapshot_value.items() if _is_progress_path(scope, key)
                }
                progress_local = {key for key in local if _is_progress_path(scope, key)}
                progress_remote = {key for key in remote if _is_progress_path(scope, key)}
                progress_total += len(progress_local | progress_remote)
                local_for_plan = {key: value for key, value in local.items() if key not in progress_local}
                remote_for_plan = {key: value for key, value in remote.items() if key not in progress_remote}
                snapshot: Dict[str, Dict[str, Any]] = {
                    key: value for key, value in snapshot_value.items() if not _is_progress_path(scope, key)
                }
            else:
                local_for_plan = local
                remote_for_plan = remote
                snapshot = dict(snapshot_value)
            plan = build_plan(scope, local_for_plan, remote_for_plan, snapshot)
            _print_warnings(plan.warnings)
            prepared.append((scope, local_root, remote, snapshot, plan))

        total_changes = sum(len(item[4].changes) for item in prepared) + progress_total
        progress_update(
            phase="transfer",
            scope="",
            total=total_changes,
            completed=0,
            pulled=0,
            pushed=0,
            backed_up=0,
            deleted=0,
            conflicts=0,
            message="开始同步",
        )
        for scope, _local_root, _remote, snapshot, plan in prepared:
            progress_update(scope=scope, message="正在同步 " + scope)
            counters = {"pulled": 0, "pushed": 0, "deleted": 0, "conflicts": 0}
            executions.append(
                _execute_network_phase(transport, config, plan, snapshot, counters, remote=_remote)
            )

        # 所有域的网络阶段都成功后才统一落盘，断网时本地文件与快照保持原样。
        progress_update(phase="commit", scope="", message="正在写入本地文件")
        roots_state = state.setdefault("roots", {})
        if not isinstance(roots_state, dict):
            roots_state = {}
            state["roots"] = roots_state
        for execution, (scope, local_root, _remote, _snapshot, _plan) in zip(executions, prepared):
            _commit_scope(execution, new_conflicts)
            state["snapshots"][scope] = execution.snapshot
            if scope == "reading" and saved_progress:
                state["snapshots"][scope].update(saved_progress)
            roots_state[scope] = str(local_root)
            per_scope[scope] = execution.counters
            for key in total:
                total[key] += execution.counters[key]

        if "reading" in remote_manifests:
            progress_update(scope="reading", message="合并阅读进度与时长")
            progress_counts = _sync_reading_progress(
                config,
                state,
                transport,
                remote=remote_manifests["reading"],
                track_progress=True,
            )
            total["pulled"] += progress_counts["pulled"]
            total["pushed"] += progress_counts["pushed"]
            reading_counts = per_scope.setdefault(
                "reading", {"pulled": 0, "pushed": 0, "deleted": 0, "conflicts": 0}
            )
            reading_counts["pulled"] += progress_counts["pulled"]
            reading_counts["pushed"] += progress_counts["pushed"]

        state["conflicts"] = new_conflicts[-CONFLICT_HISTORY_LIMIT:]
        state["last_sync"] = time.time()
        save_state(config.state_file, state)
        progress_update(
            phase="done",
            scope="",
            message="同步完成",
            completed=total_changes,
            total=total_changes,
            pulled=total["pulled"],
            pushed=total["pushed"],
            deleted=total["deleted"],
            conflicts=total["conflicts"],
        )

        print("[summary] " + _format_counts(total))
        for scope, counts in per_scope.items():
            print("  " + scope + "：" + _format_counts(counts))
        if not per_scope:
            print("  没有可同步的域，已只更新时间戳")
        return 0
    finally:
        for execution in executions:
            for pending in execution.downloads:
                if pending.temp.exists():
                    try:
                        pending.temp.unlink()
                    except OSError:
                        pass


def run_sync_guarded(config: SyncConfig, *, dry_run: bool) -> int:
    try:
        state = load_state(config.state_file, repair=not dry_run)
        transport = SyncTransport(config)
        return run_sync(config, dry_run=dry_run, state=state, transport=transport)
    except AuthError as exc:
        print(
            "[auth_error] 认证失败：" + str(exc)
            + "。请检查 bearer_token 或 CF-Access Service Token，并确认设备时间正确。"
        )
        return 3
    except OfflineError as exc:
        print("[offline_skipped] 网络不可用或服务端离线：" + str(exc) + "；本轮未修改本地文件与快照。")
        return 2
    except IntegrityError as exc:
        print("[error] 文件校验失败：" + str(exc))
        return 1
    except ConfigError as exc:
        print("[config_error] " + str(exc))
        return 1
    except ApiError as exc:
        print("[error] 服务端返回错误：" + str(exc))
        return 1
    except (OSError, SyncError) as exc:
        print("[error] 同步失败：" + str(exc))
        return 1


def _normalized_root(value: str) -> str:
    return os.path.normcase(os.path.realpath(os.path.abspath(os.path.expanduser(value))))


def _guard_scope_root(
    state: Dict[str, Any],
    scope: str,
    remote: Dict[str, Dict[str, Any]],
    local_root: Path,
    local: Dict[str, Dict[str, Any]],
) -> None:
    """防止本地目录被更换/清空后，把缺文件误判成删除并同步到 Mac。"""
    snapshot = state["snapshots"].get(scope) or {}
    if not isinstance(snapshot, dict) or not snapshot:
        return
    roots = state.get("roots")
    if isinstance(roots, dict):
        previous = roots.get(scope)
        if isinstance(previous, str) and previous.strip():
            if _normalized_root(previous) != _normalized_root(str(local_root)):
                raise SyncError(
                    "同步域 " + scope + " 的本地目录已变更（原：" + previous + "，现："
                    + str(local_root) + "）。请先在「双端同步」中重新对齐该域；"
                    "为避免误删 Mac 文件，本轮已停止。"
                )
    if remote and not local_root.is_dir():
        raise SyncError(
            "同步域 " + scope + " 的本地目录不存在：" + str(local_root)
            + "。为避免把缺失目录当成删除同步到 Mac，本轮已停止；"
            "如确实要更换目录，请先在「双端同步」中重新对齐该域。"
        )


def _compare_counts(
    local: Dict[str, Dict[str, Any]],
    remote: Dict[str, Dict[str, Any]],
) -> Dict[str, int]:
    identical = mac_only = local_only = differ = 0
    for rel_path in sorted(set(local) | set(remote)):
        local_item = local.get(rel_path)
        remote_item = remote.get(rel_path)
        if local_item and remote_item:
            if local_item.get("sha256") == remote_item.get("sha256"):
                identical += 1
            else:
                differ += 1
        elif remote_item:
            mac_only += 1
        else:
            local_only += 1
    return {
        "identical": identical,
        "mac_only": mac_only,
        "local_only": local_only,
        "differ": differ,
    }


def run_align_preview(config: SyncConfig, transport: SyncTransport) -> Dict[str, Any]:
    """首次对齐预检：只对比 Mac 与本机，不写盘、不发 POST。"""
    scopes_payload: List[Dict[str, Any]] = []
    totals = {
        "local_files": 0,
        "mac_files": 0,
        "identical": 0,
        "mac_only": 0,
        "local_only": 0,
        "differ": 0,
        "progress_files": 0,
    }
    warnings: List[str] = []
    for scope, local_dir in config.scopes.items():
        local_root = Path(local_dir)
        remote: Dict[str, Dict[str, Any]] = {}
        mac_root = ""
        try:
            remote, mac_root_value = transport.fetch_manifest_bundle(scope)
            mac_root = mac_root_value or ""
        except MissingScopeError as exc:
            warnings.append("服务端未配置同步域 " + scope + "：" + str(exc))
        local = scan_local(local_root, scope=scope)
        progress_files = 0
        if scope == "reading":
            progress_local = {key for key in local if _is_progress_path(scope, key)}
            progress_remote = {key for key in remote if _is_progress_path(scope, key)}
            progress_files = len(progress_local | progress_remote)
            local = {key: value for key, value in local.items() if key not in progress_local}
            remote = {key: value for key, value in remote.items() if key not in progress_remote}
        counts = _compare_counts(local, remote)
        entry = {
            "name": scope,
            "local_root": str(local_root),
            "mac_root": mac_root,
            "local_files": len(local),
            "mac_files": len(remote),
            "progress_files": progress_files,
            **counts,
        }
        scopes_payload.append(entry)
        for key in totals:
            totals[key] += int(entry[key])
    return {"ok": True, "scopes": scopes_payload, "totals": totals, "warnings": warnings}


def run_align_preview_guarded(config: SyncConfig, *, json_output: bool) -> int:
    try:
        transport = SyncTransport(config, timeout=15.0, attempts=1)
        payload = run_align_preview(config, transport)
        if json_output:
            print(json.dumps(payload, ensure_ascii=False))
        else:
            for item in payload["scopes"]:
                print(
                    "[align] " + str(item["name"]) + "：相同 " + str(item["identical"])
                    + " / 仅 Mac " + str(item["mac_only"])
                    + " / 仅本机 " + str(item["local_only"])
                    + " / 不同 " + str(item["differ"])
                )
            totals = payload["totals"]
            print(
                "[align] 合计：相同 " + str(totals["identical"])
                + " / 仅 Mac " + str(totals["mac_only"])
                + " / 仅本机 " + str(totals["local_only"])
                + " / 不同 " + str(totals["differ"])
            )
            for warning in payload.get("warnings") or []:
                print("[warning] " + str(warning))
        return 0
    except AuthError as exc:
        if json_output:
            print(json.dumps({"ok": False, "error_code": 3, "error": "认证失败：" + str(exc)}, ensure_ascii=False))
            return 0
        print("[auth_error] 认证失败：" + str(exc))
        return 3
    except OfflineError as exc:
        if json_output:
            print(json.dumps({"ok": False, "error_code": 2, "error": "Mac 暂时不可达：" + str(exc)}, ensure_ascii=False))
            return 0
        print("[offline_skipped] 网络不可用或服务端离线：" + str(exc))
        return 2
    except (ConfigError, ApiError, OSError, SyncError) as exc:
        message = str(exc)
        if json_output:
            print(json.dumps({"ok": False, "error_code": 1, "error": message}, ensure_ascii=False))
            return 0
        print("[error] 对齐预检失败：" + message)
        return 1


def _align_order(scopes: List[str]) -> List[str]:
    preferred = ["work", "library", "artifacts", "reading"]
    ordered = [name for name in preferred if name in scopes]
    ordered.extend(name for name in scopes if name not in ordered)
    return ordered


def _prune_empty_dirs(start: Path, root: Path) -> None:
    root_real = Path(os.path.realpath(str(root)))
    current = Path(os.path.realpath(str(start)))
    while current != root_real and root_real in current.parents:
        try:
            current.rmdir()
        except OSError:
            return
        current = current.parent


def _backup_local_file(backup_root: Path, scope: str, rel_path: str, source: Path) -> Path:
    target = backup_root / scope / Path(*rel_path.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)
    if _sha256_file(source) != _sha256_file(target):
        raise SyncError("备份文件校验失败：" + str(target))
    return target


def _parse_progress_bytes(raw: Optional[bytes]) -> Optional[Dict[str, Any]]:
    if raw is None:
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    daily_raw = data.get("daily_seconds")
    daily: Dict[str, int] = {}
    if isinstance(daily_raw, dict):
        for day, seconds in daily_raw.items():
            if (
                isinstance(day, str)
                and isinstance(seconds, int)
                and not isinstance(seconds, bool)
                and seconds >= 0
            ):
                daily[day] = seconds
    percent = data.get("percent", 0.0)
    if not isinstance(percent, (int, float)) or isinstance(percent, bool):
        percent = 0.0
    updated_at = data.get("updated_at", "")
    if not isinstance(updated_at, str):
        updated_at = ""
    return {
        "percent": float(percent),
        "updated_at": updated_at,
        "daily_seconds": daily,
    }


def _merge_progress_objects(
    base: Optional[Dict[str, Any]],
    local: Optional[Dict[str, Any]],
    remote: Optional[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """按日累加两端的阅读时长增量；进度百分比/时间取较新的一端。"""
    if local is None and remote is None:
        return None
    if local is None:
        return dict(remote) if remote is not None else None
    if remote is None:
        return dict(local)
    base_daily = (base or {}).get("daily_seconds") or {}
    local_daily = local.get("daily_seconds") or {}
    remote_daily = remote.get("daily_seconds") or {}
    daily: Dict[str, int] = {}
    for day in sorted(set(base_daily) | set(local_daily) | set(remote_daily)):
        base_seconds = int(base_daily.get(day, 0))
        local_seconds = int(local_daily.get(day, 0))
        remote_seconds = int(remote_daily.get(day, 0))
        local_delta = max(local_seconds - base_seconds, 0)
        remote_delta = max(remote_seconds - base_seconds, 0)
        total = base_seconds + local_delta + remote_delta
        if total > 0:
            daily[day] = total
    local_key = (str(local.get("updated_at") or ""), float(local.get("percent") or 0.0))
    remote_key = (str(remote.get("updated_at") or ""), float(remote.get("percent") or 0.0))
    chosen = local if local_key >= remote_key else remote
    return {
        "percent": float(chosen.get("percent") or 0.0),
        "updated_at": str(chosen.get("updated_at") or ""),
        "daily_seconds": daily,
    }


def _progress_snapshot_entry(
    item: Optional[Dict[str, Any]],
    obj: Optional[Dict[str, Any]],
    *,
    raw: Optional[bytes] = None,
) -> Dict[str, Any]:
    data = raw if raw is not None else b""
    entry: Dict[str, Any] = {
        "sha256": str((item or {}).get("sha256") or _sha256_bytes(data)),
        "size": int((item or {}).get("size") or len(data)),
        "mtime": float((item or {}).get("mtime") or time.time()),
    }
    if obj is not None:
        entry["progress_base"] = obj
    return entry


def _sync_reading_progress(
    config: SyncConfig,
    state: Dict[str, Any],
    transport: SyncTransport,
    *,
    remote: Optional[Dict[str, Dict[str, Any]]] = None,
    track_progress: bool = True,
    first_align: bool = False,
) -> Dict[str, int]:
    """阅读进度/时长合并：RSS 不参与文章同步，但阅读时长与进度按日累加。"""
    counters = {"pulled": 0, "pushed": 0, "merged": 0, "unchanged": 0}
    scope = "reading"
    if scope not in config.scopes:
        return counters
    root = Path(config.scopes[scope])
    local_all = scan_local(root, scope=scope, snapshot=state.get("snapshots", {}).get(scope))
    local_progress = {
        rel: item for rel, item in local_all.items() if _is_progress_path(scope, rel)
    }
    remote_manifest = remote if remote is not None else transport.fetch_manifest(scope)
    remote_progress = {
        rel: item for rel, item in remote_manifest.items() if _is_progress_path(scope, rel)
    }
    snapshots = state.setdefault("snapshots", {})
    scope_snap = snapshots.get(scope)
    if not isinstance(scope_snap, dict):
        scope_snap = {}
        snapshots[scope] = scope_snap
    need_remote = [
        rel
        for rel in sorted(set(local_progress) | set(remote_progress))
        if rel in remote_progress
        and (
            rel not in local_progress
            or str(local_progress[rel].get("sha256") or "").lower()
            != str(remote_progress[rel].get("sha256") or "").lower()
        )
    ]
    bundled: Dict[str, bytes] = {}
    if need_remote:
        try:
            bundled = transport.download_bundle(scope, need_remote)
        except (ApiError, OfflineError, SyncError) as exc:
            print("[warning] 阅读进度批量下载不可用，回退逐文件下载：" + str(exc))
            bundled = {}

    for rel in sorted(set(local_progress) | set(remote_progress)):
        try:
            target = _safe_local_path(root, rel)
            l_item = local_progress.get(rel)
            r_item = remote_progress.get(rel)
            local_raw = target.read_bytes() if l_item is not None and target.is_file() else None
            local_obj = _parse_progress_bytes(local_raw)
            snap_entry = scope_snap.get(rel)
            base_obj = (
                snap_entry.get("progress_base")
                if isinstance(snap_entry, dict) and isinstance(snap_entry.get("progress_base"), dict)
                else None
            )
            if r_item is None:
                if l_item is not None and local_obj is not None and local_raw is not None:
                    try:
                        result = transport.json_request(
                            "POST",
                            "/api/sync/file",
                            payload={
                                "scope": scope,
                                "rel_path": rel,
                                "content_b64": base64.b64encode(local_raw).decode("ascii"),
                                "expected_sha256": None,
                            },
                        )
                        scope_snap[rel] = _progress_snapshot_entry(result, local_obj, raw=local_raw)
                        counters["pushed"] += 1
                    except ConflictError:
                        pass
                continue
            remote_sha = str(r_item.get("sha256") or "").lower()
            if l_item is not None and str(l_item.get("sha256") or "").lower() == remote_sha:
                if local_obj is not None and base_obj is None:
                    scope_snap[rel] = _progress_snapshot_entry(r_item, local_obj, raw=local_raw)
                counters["unchanged"] += 1
                continue
            try:
                preloaded = bundled.get(rel)
                if preloaded is not None:
                    remote_raw = preloaded
                    digest = _sha256_bytes(remote_raw)
                else:
                    remote_raw, digest = transport.download(scope, rel)
            except NotFoundError:
                continue
            if digest.lower() != remote_sha:
                raise IntegrityError("下载内容 SHA-256 与清单不一致：" + scope + "/" + rel)
            remote_obj = _parse_progress_bytes(remote_raw)
            if remote_obj is None:
                _atomic_write_bytes(target, remote_raw)
                scope_snap[rel] = _progress_snapshot_entry(r_item, None, raw=remote_raw)
                counters["pulled"] += 1
                continue
            if local_obj is None:
                _atomic_write_bytes(target, remote_raw)
                scope_snap[rel] = _progress_snapshot_entry(r_item, remote_obj, raw=remote_raw)
                counters["pulled"] += 1
                continue
            if base_obj is None and not first_align and isinstance(snap_entry, dict):
                snap_sha = str(snap_entry.get("sha256") or "").lower()
                local_sha = str(l_item.get("sha256") or "").lower()
                if snap_sha and snap_sha == local_sha:
                    base_obj = local_obj
                elif snap_sha and snap_sha == remote_sha:
                    base_obj = remote_obj
            merged_obj = _merge_progress_objects(base_obj, local_obj, remote_obj)
            if merged_obj is None:
                continue
            merged_bytes = json.dumps(merged_obj, ensure_ascii=False, indent=2).encode("utf-8")
            merged_sha = _sha256_bytes(merged_bytes)
            if merged_sha == remote_sha:
                if str(l_item.get("sha256") or "").lower() != remote_sha:
                    _atomic_write_bytes(target, remote_raw)
                scope_snap[rel] = _progress_snapshot_entry(r_item, remote_obj, raw=remote_raw)
                counters["pulled"] += 1
                continue
            _atomic_write_bytes(target, merged_bytes)
            payload = {
                "scope": scope,
                "rel_path": rel,
                "content_b64": base64.b64encode(merged_bytes).decode("ascii"),
                "expected_sha256": remote_sha or None,
            }
            try:
                result = transport.json_request("POST", "/api/sync/file", payload=payload)
            except ConflictError as exc:
                if str(exc.current_sha256 or "").strip().lower() == merged_sha.lower():
                    result = {"sha256": merged_sha, "size": len(merged_bytes), "mtime": time.time()}
                else:
                    raise SyncError("阅读进度在同步期间被修改，请重试：" + rel) from exc
            scope_snap[rel] = _progress_snapshot_entry(result, merged_obj, raw=merged_bytes)
            counters["merged"] += 1
            counters["pushed"] += 1
        finally:
            if track_progress:
                progress_increment(1)
    return counters


def run_first_align_mac(
    config: SyncConfig,
    state: Dict[str, Any],
    transport: SyncTransport,
) -> int:
    """首次对齐：以 Mac 为准。先备份本机不同/独有的文件，再拉取 Mac 内容。"""
    progress_update(phase="manifest", scope="", message="读取 Mac 文件清单…")
    order = _align_order(list(config.scopes.keys()))
    manifests: Dict[str, Dict[str, Dict[str, Any]]] = {}
    warnings: List[str] = []
    for scope in order:
        try:
            remote, _mac_root = transport.fetch_manifest_bundle(scope)
        except MissingScopeError as exc:
            warnings.append("服务端未配置同步域 " + scope + "，本轮跳过：" + str(exc))
            continue
        manifests[scope] = remote
    _print_warnings(warnings)

    work: List[Tuple[str, Path, Dict[str, Dict[str, Any]], List[Tuple[str, bool, bool]]]] = []
    total_changes = 0
    for scope in order:
        if scope not in manifests:
            continue
        local_root = Path(config.scopes[scope])
        local = scan_local(local_root, scope=scope)
        remote = manifests[scope]
        operations: List[Tuple[str, bool, bool]] = []
        progress_total_for_scope = 0
        if scope == "reading":
            progress_total_for_scope = len(
                {key for key in local if _is_progress_path(scope, key)}
                | {key for key in remote if _is_progress_path(scope, key)}
            )
        for rel_path in sorted(set(local) | set(remote)):
            if scope == "reading" and _is_progress_path(scope, rel_path):
                continue
            local_item = local.get(rel_path)
            remote_item = remote.get(rel_path)
            if (
                local_item
                and remote_item
                and local_item.get("sha256") == remote_item.get("sha256")
            ):
                continue
            operations.append((rel_path, local_item is not None, remote_item is not None))
        work.append((scope, local_root, remote, operations))
        total_changes += len(operations) + progress_total_for_scope

    backup_root = config.state_file.parent / (
        "first-align-backup-" + datetime.now().strftime("%Y%m%d-%H%M%S")
    )
    progress_update(
        phase="align",
        scope="",
        total=total_changes,
        completed=0,
        pulled=0,
        pushed=0,
        backed_up=0,
        deleted=0,
        conflicts=0,
        message="开始以 Mac 为准对齐本机",
    )
    total_pulled = 0
    total_backed = 0
    total_removed = 0
    total_progress_merged = 0
    total_progress_pulled = 0
    total_progress_pushed = 0
    snapshots = state.setdefault("snapshots", {})
    roots = state.setdefault("roots", {})
    if not isinstance(roots, dict):
        roots = {}
        state["roots"] = roots

    for scope, local_root, remote, operations in work:
        progress_update(scope=scope, message="正在对齐 " + scope)
        remote_paths = [rel for rel, _, has_remote in operations if has_remote]
        bundled: Dict[str, bytes] = {}
        if remote_paths:
            try:
                bundled = transport.download_bundle(scope, remote_paths)
            except (ApiError, OfflineError, SyncError) as exc:
                print("[warning] 批量下载不可用，回退逐文件下载（" + scope + "）：" + str(exc))
                bundled = {}
        for rel_path, has_local, has_remote in operations:
            target = _safe_local_path(local_root, rel_path)
            if has_local and target.is_file() and not target.is_symlink():
                _backup_local_file(backup_root, scope, rel_path, target)
                total_backed += 1
                progress_increment(0, backed_up=1)
            if has_remote:
                preloaded = bundled.get(rel_path)
                if preloaded is not None:
                    raw = preloaded
                    digest = _sha256_bytes(raw)
                else:
                    raw, digest = transport.download(scope, rel_path)
                expected = str(remote[rel_path].get("sha256") or "")
                if expected and digest.lower() != expected.lower():
                    raise IntegrityError(
                        "下载内容 SHA-256 与清单不一致：" + scope + "/" + rel_path
                    )
                _atomic_write_bytes(target, raw)
                total_pulled += 1
                progress_increment(1, pulled=1)
            else:
                try:
                    target.unlink()
                except FileNotFoundError:
                    pass
                _prune_empty_dirs(target.parent, local_root)
                total_removed += 1
                progress_increment(1, deleted=1)
        snapshots[scope] = {rel_path: dict(item) for rel_path, item in remote.items()}
        if scope == "reading":
            progress_update(scope=scope, message="合并阅读进度与时长")
            progress_counts = _sync_reading_progress(
                config,
                state,
                transport,
                remote=remote,
                track_progress=True,
                first_align=True,
            )
            total_progress_merged += progress_counts["merged"]
            total_progress_pulled += progress_counts["pulled"]
            total_progress_pushed += progress_counts["pushed"]
        roots[scope] = str(local_root)
        save_state(config.state_file, state)

    state["conflicts"] = []
    state["last_sync"] = time.time()
    save_state(config.state_file, state)
    backup_note = str(backup_root) if total_backed > 0 else "无（本机没有需要备份的文件）"
    print(
        "[summary] 已按 Mac 对齐：拉取 " + str(total_pulled)
        + " / 备份 " + str(total_backed)
        + " / 清理本机多余 " + str(total_removed)
        + "；阅读进度合并 " + str(total_progress_merged)
        + " 条（拉取 " + str(total_progress_pulled)
        + " / 推送 " + str(total_progress_pushed) + "）"
        + "；备份目录：" + backup_note
    )
    progress_update(
        phase="done",
        scope="",
        message="首次对齐完成",
        completed=total_changes,
        total=total_changes,
        pulled=total_pulled,
        backed_up=total_backed,
        deleted=total_removed,
    )
    return 0


def run_first_align_mac_guarded(config: SyncConfig) -> int:
    try:
        state = load_state(config.state_file, repair=True)
        transport = SyncTransport(config)
        return run_first_align_mac(config, state, transport)
    except AuthError as exc:
        print(
            "[auth_error] 认证失败：" + str(exc)
            + "。请检查 bearer_token 或 CF-Access Service Token，并确认设备时间正确。"
        )
        return 3
    except OfflineError as exc:
        print(
            "[offline_skipped] 网络不可用或服务端离线：" + str(exc)
            + "；本轮已停止，已完成对齐的同步域会保留，重试可继续。"
        )
        return 2
    except IntegrityError as exc:
        print("[error] 文件校验失败：" + str(exc))
        return 1
    except ConfigError as exc:
        print("[config_error] " + str(exc))
        return 1
    except ApiError as exc:
        print("[error] 服务端返回错误：" + str(exc))
        return 1
    except (OSError, SyncError) as exc:
        print("[error] 首次对齐失败：" + str(exc))
        return 1


def run_status(config: SyncConfig) -> int:
    state = load_state(config.state_file, repair=False)
    last_sync = float(state.get("last_sync") or 0.0)
    if last_sync:
        stamp = datetime.fromtimestamp(last_sync).strftime("%Y-%m-%d %H:%M:%S")
    else:
        stamp = "从未同步"
    print("[status] 上次同步：" + stamp)
    print("[status] 状态文件：" + str(config.state_file))
    snapshots = state.get("snapshots") or {}
    for scope in config.scopes:
        items = snapshots.get(scope) or {}
        print("  " + scope + "：" + str(len(items)) + " 个文件")
    conflicts = state.get("conflicts") or []
    print("[status] 最近冲突（最多 10 条）：")
    if conflicts:
        for item in conflicts[-10:]:
            if not isinstance(item, dict):
                continue
            when = float(item.get("at") or 0.0)
            stamp = datetime.fromtimestamp(when).strftime("%Y-%m-%d %H:%M:%S") if when else "时间未知"
            print("  - " + stamp + " " + str(item.get("scope")) + " " + str(item.get("rel_path")))
    else:
        print("  无")
    return 0


def _install_signal_handlers(stop_event: threading.Event) -> List[Tuple[int, Any]]:
    def _handler(_signum: int, _frame: Any) -> None:
        stop_event.set()

    installed: List[Tuple[int, Any]] = []
    for name in ("SIGINT", "SIGTERM"):
        number = getattr(signal, name, None)
        if number is None:
            continue
        try:
            previous = signal.signal(number, _handler)
        except (OSError, ValueError):
            continue
        installed.append((number, previous))
    return installed


def _restore_signal_handlers(installed: List[Tuple[int, Any]]) -> None:
    for number, previous in installed:
        try:
            signal.signal(number, previous)
        except (OSError, ValueError):
            pass


def run_watch(config: SyncConfig) -> int:
    stop_event = threading.Event()
    installed = _install_signal_handlers(stop_event)
    print(
        "[watch] 已启动，每 " + str(config.interval_seconds) + " 秒同步一次；"
        "按 Ctrl+C 优雅退出。"
    )
    try:
        while not stop_event.is_set():
            run_sync_guarded(config, dry_run=False)
            if stop_event.is_set():
                break
            stop_event.wait(config.interval_seconds)
    finally:
        _restore_signal_handlers(installed)
    print("[watch] 已退出")
    return 0


def _resolve_config_path(value: Optional[str]) -> Path:
    if value:
        return Path(value)
    from_env = os.environ.get("OMNIDESK_SYNC_CONFIG", "").strip()
    if from_env:
        return Path(from_env)
    raise ConfigError(
        "未指定配置文件。请使用 --config PATH，或设置环境变量 OMNIDESK_SYNC_CONFIG。"
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="OmniDesk 离线优先三方增量同步客户端（Windows / macOS / Linux）。",
        epilog="配置文件与状态文件包含访问凭证或设备状态，均不应提交到 Git。",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="执行一次同步后退出（默认）")
    mode.add_argument("--watch", action="store_true", help="常驻运行，按 interval_seconds 循环同步")
    mode.add_argument("--status", action="store_true", help="只读取状态文件，输出上次同步与冲突摘要")
    mode.add_argument(
        "--align-preview",
        action="store_true",
        help="首次对齐预检：只对比 Mac 与本机文件，不写盘",
    )
    mode.add_argument(
        "--align-mac",
        action="store_true",
        help="首次对齐：以 Mac 为准，先备份本机不同或独有的文件，再拉取 Mac 内容",
    )
    parser.add_argument("--dry-run", action="store_true", help="只计算并打印变更计划，不写盘、不发 POST")
    parser.add_argument("--json", action="store_true", help="配合 --align-preview 输出 JSON")
    parser.add_argument("--progress-file", metavar="PATH", help="写入进度 JSON 的文件路径")
    parser.add_argument(
        "--config",
        metavar="PATH",
        help="配置文件路径；省略时读取环境变量 OMNIDESK_SYNC_CONFIG",
    )
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    configure_progress(args.progress_file)
    try:
        config = load_config(_resolve_config_path(args.config))
    except ConfigError as exc:
        if args.json:
            print(json.dumps({"ok": False, "error_code": 1, "error": str(exc)}, ensure_ascii=False))
            return 0
        print("[config_error] " + str(exc))
        return 1

    if args.status:
        return run_status(config)
    if args.watch:
        return run_watch(config)
    if args.align_preview:
        return run_align_preview_guarded(config, json_output=args.json)
    if args.align_mac:
        return run_first_align_mac_guarded(config)
    return run_sync_guarded(config, dry_run=args.dry_run)


if __name__ == "__main__":
    sys.exit(main())
