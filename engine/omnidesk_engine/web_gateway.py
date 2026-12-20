"""OmniDesk Web Gateway（Phase 3）。

本模块只使用 Python 标准库：同进程持有 EngineService，经 ``handle()`` 直调
Engine 方法；HTTP 层用 ThreadingHTTPServer 绑定 127.0.0.1。

边界（依据 appendix L / 17 号实施记录）：
  * 只开放 15 条 L §2 路由；omni.shutdown 不进路由表；
  * 路径参数先过 gateway_path_policy 白名单；
  * 认证只认 Gateway 配置文件里的 Token；
  * SSE 不经 RPC 的 omni.stream_events，直接消费 Engine adapter 的事件流。

启动方式：
  python3 -m omnidesk_engine.web_gateway --config /path/to/gateway-config.json
"""

from __future__ import annotations

import argparse
import hmac
import io
import json
import os
import queue
import re
import secrets
import signal
import stat
import sys
import tarfile
import tempfile
import threading
import time
import traceback
from collections import deque
from dataclasses import dataclass, field, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Iterable, Mapping, Optional, Union
from urllib.parse import parse_qs, quote, unquote, urlsplit

from .contract import TERMINAL_STATES, EngineError
from .gateway_path_policy import PathDecision, check_input_file, check_workspace_path
from .gateway_fs import ConflictError, TargetExistsError
from .gateway_sync import (
    SCOPE_NAMES,
    SYNC_BUNDLE_MAX_BYTES,
    SYNC_MAX_BODY_BYTES,
    UPLOAD_MAX_BODY_BYTES,
    UPLOAD_MAX_FILE_BYTES,
    FileTooLarge,
    SyncConflictError,
    SyncPathError,
    SyncPayloadError,
    SyncScopeTooLarge,
    build_manifest,
    delete_file,
    read_file_bytes,
    resolve_scope_root,
    write_file,
    write_new_file,
)
from .gateway_kb import (
    KnowledgeVaultError,
    create_note,
    delete_note,
    save_note,
    vault_browse,
    vault_read,
    vault_search,
)
from . import gateway_export, gateway_materials, gateway_writing
from . import gateway_websearch
from .gateway_tasks import (
    TaskStoreError,
    append_task_progress,
    create_task,
    delete_task,
    list_tasks,
    read_task,
    transition_task,
    update_task,
)
from .gateway_cf_access import CfAccessError, JwksCache, verify_rs256
from .gateway_worklog import (
    WorkRecordError,
    create_record,
    delete_record,
    list_work_records,
    read_work_record,
    update_record,
)
from .gateway_sessions import MAX_TURN_CHARS, SessionTranscriptStore
from .security import BlockEntry, check_blocklist, load_dictionary
from .gateway_threads import (
    DESKTOP_PREFIX,
    list_desktop_threads,
    set_thread_tag,
    sync_session_threads,
    soft_delete_thread,
    thread_by_id,
    thread_to_session,
    thread_turns,
)
from .process_owner import (
    OwnerConflict,
    claim_ownership,
    ensure_process_group,
    reclaim_owner,
    release_ownership,
)
from .serve import PROTOCOL_VERSION, EngineService


DEFAULT_COOKIE_NAME = "omni_session_gateway"
DEFAULT_SESSION_TTL = 7 * 24 * 60 * 60
DEFAULT_RATE_LIMIT = 60
SYNC_RATE_LIMIT = 12000
MAX_BODY_BYTES = 1_000_000
HEARTBEAT_SECONDS = 15.0

PROFILE_OPTIONS = (("omnidesk-base", "基础标准"), ("professional", "专业"))
STANDARD_PROFILE = PROFILE_OPTIONS[0][0]
CATEGORY_SCHEMA = "omnidesk.profile-categories.v1"

FILES_MAX_FILE_BYTES = UPLOAD_MAX_FILE_BYTES
FILES_MAX_BODY_BYTES = UPLOAD_MAX_BODY_BYTES
FILES_LIST_SCOPES = ("materials", "writing", "deliverables", "artifacts", "exports")
FILES_DOWNLOAD_SCOPES = ("materials", "writing", "knowledge", "deliverables", "artifacts", "exports")
DELIVERABLE_SUFFIXES = (
    ".pptx", ".ppt", ".docx", ".doc", ".pdf", ".md", ".txt",
    ".xlsx", ".xls", ".csv", ".png", ".jpg", ".jpeg", ".zip",
)
UPLOAD_BLOCKED_SUFFIXES = (
    ".sh",
    ".bat",
    ".exe",
    ".command",
    ".app",
    ".ps1",
    ".cmd",
    ".js",
    ".jar",
    ".com",
    ".scr",
    ".vbs",
)


def _log(message: str) -> None:
    sys.stderr.write("[omnidesk-web-gateway] " + message + "\n")
    sys.stderr.flush()


class ConfigError(RuntimeError):
    """配置文件或启动参数不可用。"""


@dataclass(frozen=True)
class EngineConfig:
    engine_dir: str
    state_dir: str
    result_dir: str
    cli_entry: str
    channel: str = "web-api"
    profile: str = "web"
    dsh_home: str = ""
    agents_home: str = ""
    patch_files: tuple[str, ...] = ()


@dataclass(frozen=True)
class PathConfig:
    workspace_roots: tuple[str, ...]
    input_roots: tuple[str, ...]
    result_root: str
    knowledge_root: str = ""
    reject_symlinks: bool = True
    writing_root: str = ""
    materials_root: str = ""
    library_root: str = ""
    artifacts_root: str = ""
    reading_root: str = ""


@dataclass(frozen=True)
class AuthConfig:
    cookie_name: str = DEFAULT_COOKIE_NAME
    session_ttl_seconds: int = DEFAULT_SESSION_TTL
    cookie_secure: bool = True


@dataclass(frozen=True)
class CfAccessConfig:
    enabled: bool = False
    hostname: str = ""
    team_domain: str = ""
    aud: str = ""
    allowed_emails: tuple[str, ...] = ()
    allowed_service_tokens: tuple[str, ...] = ()
    jwks_cache_ttl_seconds: int = 21600
    clock_skew_seconds: int = 60


@dataclass(frozen=True)
class GatewayConfig:
    path: str
    token: str
    host: str
    port: int
    engine: EngineConfig
    paths: PathConfig
    auth: AuthConfig
    allowed_origins: tuple[str, ...]
    requests_per_minute: int
    static_dir: str
    cf_access: CfAccessConfig = field(default_factory=CfAccessConfig)


def _string(value: Any, *, default: str = "") -> str:
    return value if isinstance(value, str) else default


def _boolean(value: Any, *, default: bool) -> bool:
    return value if isinstance(value, bool) else default


def _builtin_categories(profile: str) -> list[dict[str, Any]]:
    if profile == "professional":
        return [
            {"key": "plain", "label": "未分类", "folder": None, "vault": None},
            {"key": "weekly", "label": "工作记录", "folder": "weekly-report", "vault": None},
            {"key": "writing", "label": "文案写作", "folder": "material-writing", "vault": None},
            {"key": "project", "label": "项目跟进", "folder": "project-management", "vault": None},
        ]
    return [{"key": "plain", "label": "未分类", "folder": None, "vault": None}]


def _valid_category(item: Any) -> Optional[dict[str, Any]]:
    if not isinstance(item, Mapping):
        return None
    key = item.get("key")
    label = item.get("label")
    if not isinstance(key, str) or not key.strip():
        return None
    if not isinstance(label, str) or not label.strip():
        return None
    folder = item.get("folder")
    vault = item.get("vault")
    if folder is not None and not isinstance(folder, str):
        return None
    if vault is not None and not isinstance(vault, str):
        return None
    return {"key": key, "label": label, "folder": folder, "vault": vault}


def load_profile_categories(config: GatewayConfig) -> dict[str, Any]:
    """读取当前 profile 的分类清单；只读，文件异常时回退内置定义。"""
    profile = config.engine.profile

    def builtin_result() -> dict[str, Any]:
        return {"profile": profile, "categories": _builtin_categories(profile), "source": "builtin"}

    try:
        config_path = Path(config.path).expanduser().resolve()
    except OSError:
        return builtin_result()
    # 生产布局：<app>/config/gateway/gateway-config.json。层级不足时直接内置。
    if len(config_path.parents) < 3:
        return builtin_result()
    app_root = config_path.parents[2]
    if not app_root.is_dir():
        return builtin_result()
    category_path = app_root / "profiles" / profile / "categories.json"
    try:
        if not category_path.is_file():
            return builtin_result()
        data = json.loads(category_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return builtin_result()
    if not isinstance(data, Mapping):
        return builtin_result()
    if data.get("schema") != CATEGORY_SCHEMA:
        return builtin_result()
    if data.get("profile") != profile:
        return builtin_result()
    raw_categories = data.get("categories")
    if not isinstance(raw_categories, list) or not raw_categories:
        return builtin_result()
    categories: list[dict[str, Any]] = []
    for item in raw_categories:
        parsed = _valid_category(item)
        if parsed is None:
            return builtin_result()
        categories.append(parsed)
    return {"profile": profile, "categories": categories, "source": "file"}


def _app_root_from_config(config: GatewayConfig) -> Optional[Path]:
    try:
        config_path = Path(config.path).expanduser().resolve()
    except OSError:
        return None
    if len(config_path.parents) < 3:
        return None
    if config_path.parent.name != "gateway" or config_path.parent.parent.name != "config":
        return None
    app_root = config_path.parents[2]
    return app_root if app_root.is_dir() else None


def load_gateway_redline_terms(config: GatewayConfig) -> tuple[BlockEntry, ...]:
    """合并敏感词典 blocklist 与当前 Profile rules.json 的 redline_keywords。

    与桌面 Rust 宿主保持同一数据根口径：
      * ``<app_root>/config/sensitive-dict.v1.json``（OD-MASK-160c blocklist）
      * ``<app_root>/profiles/<profile>/rules.json``（``global.redline_keywords``）
    文件缺失或不可读时不阻断正常启动；已配置词条全部纳入写前检查。
    """
    app_root = _app_root_from_config(config)
    seen: set[str] = set()
    terms: list[BlockEntry] = []

    def _add(term: str, category: str) -> None:
        cleaned = term.strip()
        if not cleaned or cleaned in seen:
            return
        try:
            entry = BlockEntry(cleaned, category)
        except ValueError:
            return
        seen.add(cleaned)
        terms.append(entry)

    dict_candidates: list[Path] = []
    env_dict = os.environ.get("OMNIDESK_SENSITIVE_DICT", "").strip()
    if env_dict:
        dict_candidates.append(Path(env_dict).expanduser())
    if app_root is not None:
        dict_candidates.append(app_root / "config" / "sensitive-dict.v1.json")
        dict_candidates.append(app_root / "config" / "sensitive-dict.v2.json")

    for dict_path in dict_candidates:
        if not dict_path.is_file():
            continue
        loaded = load_dictionary(dict_path)
        for entry in loaded.blocklist:
            _add(entry.term, entry.category)
        break

    if app_root is not None:
        profile = (config.engine.profile or "").strip() or STANDARD_PROFILE
        rules_candidates = [
            app_root / "profiles" / profile / "rules.json",
            app_root / "profiles" / "professional.rules.json",
        ]
        for rules_path in rules_candidates:
            if not rules_path.is_file():
                continue
            try:
                data = json.loads(rules_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                break
            if isinstance(data, Mapping):
                global_section = data.get("global")
                if isinstance(global_section, Mapping):
                    raw_keywords = global_section.get("redline_keywords")
                    if isinstance(raw_keywords, list):
                        for kw in raw_keywords:
                            if isinstance(kw, str) and kw.strip():
                                _add(kw, "custom")
            break

    return tuple(terms)


def gate_gateway_write_fields(config: GatewayConfig, fields: Iterable[Any]) -> None:
    """对远程写路径用户输入执行红线/阻断词检查；命中即拒写且不回显命中词。"""
    terms = load_gateway_redline_terms(config)
    if not terms:
        return
    chunks: list[str] = []
    for value in fields:
        if isinstance(value, str) and value:
            chunks.append(value)
        elif isinstance(value, (list, tuple)):
            for item in value:
                if isinstance(item, str) and item:
                    chunks.append(item)
    if not chunks:
        return
    blocked = check_blocklist("\n".join(chunks), terms)
    if blocked.get("hit"):
        raise GatewayError(
            400,
            "REDLINE_BLOCKED",
            "内容命中红线或阻断词表，已拒绝写入",
            detail={
                "blocked": True,
                "count": int(blocked.get("count") or 0),
                "categories": sorted((blocked.get("by_category") or {}).keys()),
            },
        )


def _path_from(data: Mapping[str, Any], key: str, base: Path) -> str:
    raw = data.get(key)
    if not isinstance(raw, str) or not raw.strip():
        return ""
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        candidate = base / candidate
    return str(candidate.resolve())


def _load_json(path: Path) -> dict[str, Any]:
    try:
        with path.open("r", encoding="utf-8") as handle:
            value = json.load(handle)
    except OSError as exc:
        raise ConfigError("无法读取配置文件：" + str(exc)) from exc
    except json.JSONDecodeError as exc:
        raise ConfigError("配置文件不是合法 JSON：" + str(exc)) from exc
    if not isinstance(value, dict):
        raise ConfigError("配置文件顶层必须是 JSON 对象")
    return value


def load_config(
    path: Union[str, os.PathLike], *, enforce_permissions: bool = True
) -> GatewayConfig:
    config_path = Path(path).expanduser().resolve()
    if enforce_permissions and os.name == "posix":
        try:
            mode = stat.S_IMODE(config_path.stat().st_mode)
        except OSError as exc:
            raise ConfigError("无法读取配置文件状态：" + str(exc)) from exc
        if mode & 0o077:
            raise ConfigError(
                "配置文件权限过宽（需要 0600）：" + oct(mode) + " " + str(config_path)
            )

    data = _load_json(config_path)
    token = _string(data.get("token")).strip()
    if not token:
        raise ConfigError("配置缺少 token")

    base = config_path.parent
    engine_data = data.get("engine")
    if not isinstance(engine_data, Mapping):
        raise ConfigError("配置缺少 engine 对象")
    dsh_data = engine_data.get("dsh") or {}
    if not isinstance(dsh_data, Mapping):
        raise ConfigError("engine.dsh 必须是对象")

    state_dir = _path_from(engine_data, "state_dir", base)
    if not state_dir:
        raise ConfigError("engine.state_dir 不能为空")
    engine_dir = _path_from(engine_data, "engine_dir", base) or str(
        Path(__file__).resolve().parents[2]
    )
    result_dir = _path_from(engine_data, "result_dir", base) or str(
        Path(state_dir) / "results"
    )
    cli_entry = _path_from(dsh_data, "cli_entry", base)
    if not cli_entry:
        raise ConfigError("engine.dsh.cli_entry 不能为空")
    channel = _string(dsh_data.get("channel"), default="web-api")
    if channel not in ("web-api", "acp"):
        raise ConfigError("engine.dsh.channel 必须是 web-api 或 acp")
    patch_files = dsh_data.get("patch_files") or []
    if not isinstance(patch_files, list) or any(not isinstance(p, str) for p in patch_files):
        raise ConfigError("engine.dsh.patch_files 必须是字符串数组")

    paths_data = data.get("paths") or {}
    if not isinstance(paths_data, Mapping):
        raise ConfigError("paths 必须是对象")
    raw_workspace = paths_data.get("workspace_roots") or []
    if not isinstance(raw_workspace, list) or not raw_workspace:
        raise ConfigError("paths.workspace_roots 必须是非空数组")
    workspace_roots = tuple(
        p for p in (_path_from({"root": item}, "root", base) for item in raw_workspace) if p
    )
    raw_input = paths_data.get("input_roots")
    if raw_input is None:
        input_roots = workspace_roots
    elif isinstance(raw_input, list):
        input_roots = tuple(
            p for p in (_path_from({"root": item}, "root", base) for item in raw_input) if p
        )
    else:
        raise ConfigError("paths.input_roots 必须是数组")
    result_root = _path_from(paths_data, "result_root", base) or result_dir
    knowledge_root = _path_from(paths_data, "knowledge_root", base) or ""
    writing_root = _path_from(paths_data, "writing_root", base) or ""
    materials_root = _path_from(paths_data, "materials_root", base) or ""
    library_root = _path_from(paths_data, "library_root", base) or ""
    artifacts_root = _path_from(paths_data, "artifacts_root", base) or ""
    reading_root = _path_from(paths_data, "reading_root", base) or ""
    reject_symlinks = _boolean(paths_data.get("reject_symlinks"), default=True)

    auth_data = data.get("auth") or {}
    if not isinstance(auth_data, Mapping):
        raise ConfigError("auth 必须是对象")
    cookie_name = _string(auth_data.get("cookie_name"), default=DEFAULT_COOKIE_NAME)
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", cookie_name):
        raise ConfigError("auth.cookie_name 含非法字符")
    ttl_raw = auth_data.get("session_ttl_seconds", DEFAULT_SESSION_TTL)
    if not isinstance(ttl_raw, int) or isinstance(ttl_raw, bool) or ttl_raw <= 0:
        raise ConfigError("auth.session_ttl_seconds 必须是正整数")
    cookie_secure = _boolean(auth_data.get("cookie_secure"), default=True)

    origins_raw = data.get("allowed_origins") or []
    if not isinstance(origins_raw, list) or any(not isinstance(o, str) for o in origins_raw):
        raise ConfigError("allowed_origins 必须是字符串数组")
    origins = tuple(_normalize_origin(o) for o in origins_raw if o.strip())

    rate_raw = data.get("rate_limit") or {}
    if not isinstance(rate_raw, Mapping):
        raise ConfigError("rate_limit 必须是对象")
    rpm = rate_raw.get("requests_per_minute", DEFAULT_RATE_LIMIT)
    if not isinstance(rpm, int) or isinstance(rpm, bool) or rpm < 1:
        raise ConfigError("rate_limit.requests_per_minute 必须是正整数")

    cf_data = data.get("cf_access") or {}
    if not isinstance(cf_data, Mapping):
        raise ConfigError("cf_access 必须是对象")
    cf_enabled = _boolean(cf_data.get("enabled"), default=False)
    cf_hostname = _string(cf_data.get("hostname")).strip()
    cf_team = _string(cf_data.get("team_domain")).strip()
    cf_aud = _string(cf_data.get("aud")).strip()
    cf_emails_raw = cf_data.get("allowed_emails") or []
    if not isinstance(cf_emails_raw, list) or any(not isinstance(e, str) for e in cf_emails_raw):
        raise ConfigError("cf_access.allowed_emails 必须是字符串数组")
    cf_emails = tuple(e.strip() for e in cf_emails_raw if e.strip())
    cf_tokens_raw = cf_data.get("allowed_service_tokens") or []
    if not isinstance(cf_tokens_raw, list) or any(not isinstance(t, str) for t in cf_tokens_raw):
        raise ConfigError("cf_access.allowed_service_tokens 必须是字符串数组")
    cf_service_tokens = tuple(t for t in cf_tokens_raw if t)
    if cf_enabled:
        # 任务书防呆：启用时四项必填 + cookie_secure 必须开。
        if not cf_hostname or not cf_team or not cf_aud or not cf_emails:
            raise ConfigError("cf_access.enabled=true 时 hostname/team_domain/aud/allowed_emails 均必填")
        if not cookie_secure:
            raise ConfigError("cf_access.enabled=true 时 auth.cookie_secure 必须为 true")
        # https://<hostname> 自动并入允许源。
        auto_origin = "https://" + cf_hostname
        if auto_origin not in origins:
            origins = origins + (auto_origin,)
    static_dir = _path_from(data, "static_dir", base) or str(
        Path(__file__).resolve().parents[2] / "desktop" / "web"
    )
    host = _string(data.get("host"), default="127.0.0.1")
    port_raw = data.get("port", 8787)
    if not isinstance(port_raw, int) or isinstance(port_raw, bool) or not (1 <= port_raw <= 65535):
        raise ConfigError("port 必须是 1-65535 的整数")

    # 防呆（Gemini 审计 P1）：配置了 HTTPS 域名（tailscale serve）却关闭 Secure
    # Cookie 属于误配（如复制测试配置上线），直接拒绝启动。
    if origins and not cookie_secure:
        raise ConfigError(
            "allowed_origins 含 HTTPS 域名时必须开启 auth.cookie_secure（生产 HTTPS 环境不得裸发非 Secure Cookie）"
        )

    return GatewayConfig(
        path=str(config_path),
        token=token,
        host=host,
        port=port_raw,
        engine=EngineConfig(
            engine_dir=engine_dir,
            state_dir=state_dir,
            result_dir=result_dir,
            cli_entry=cli_entry,
            channel=channel,
            profile=_string(dsh_data.get("profile"), default="web"),
            dsh_home=_path_from(dsh_data, "dsh_home", base),
            agents_home=_path_from(dsh_data, "agents_home", base),
            patch_files=tuple(patch_files),
        ),
        paths=PathConfig(
            workspace_roots=workspace_roots,
            input_roots=input_roots,
            result_root=result_root,
            knowledge_root=knowledge_root,
            reject_symlinks=reject_symlinks,
            writing_root=writing_root,
            materials_root=materials_root,
            library_root=library_root,
            artifacts_root=artifacts_root,
            reading_root=reading_root,
        ),
        auth=AuthConfig(
            cookie_name=cookie_name,
            session_ttl_seconds=ttl_raw,
            cookie_secure=cookie_secure,
        ),
        allowed_origins=origins,
        requests_per_minute=rpm,
        static_dir=static_dir,
        cf_access=CfAccessConfig(
            enabled=cf_enabled,
            hostname=cf_hostname,
            team_domain=cf_team,
            aud=cf_aud,
            allowed_emails=cf_emails,
            allowed_service_tokens=cf_service_tokens,
            jwks_cache_ttl_seconds=int(cf_data.get("jwks_cache_ttl_seconds") or 21600),
            clock_skew_seconds=int(cf_data.get("clock_skew_seconds") or 60),
        ),
    )


def _normalize_origin(origin: str) -> str:
    value = origin.strip().rstrip("/")
    parts = urlsplit(value)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return ""
    return parts.scheme.lower() + "://" + parts.netloc.lower()


def origin_allowed(origin: str, configured: Iterable[str]) -> bool:
    """源站是否在白名单内；loopback 始终允许，tailnet 域名由配置声明。"""
    normalized = _normalize_origin(origin or "")
    if not normalized:
        return False
    parts = urlsplit(normalized)
    host = (parts.hostname or "").lower()
    if host in ("127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"):
        return True
    return normalized in {o for o in configured if o}


class GatewayError(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        detail: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.detail = dict(detail) if detail else {}
        self.headers = dict(headers) if headers else {}


class EngineCallError(Exception):
    """EngineService._send 截获到的 JSON-RPC error 帧。"""

    def __init__(self, frame: Mapping[str, Any]) -> None:
        super().__init__("engine call failed")
        self.frame = dict(frame)


ENGINE_HTTP_STATUS: Mapping[str, int] = {
    "invalid_argument": 400,
    "unknown_task": 404,
    "unknown_session": 404,
    "cancel_failed": 409,
    "recover_failed": 409,
    "unsupported": 501,
    "engine_unavailable": 503,
    "timeout": 504,
    "task_failed": 500,
    "state_uncertain": 500,
    "event_parse_error": 500,
    "result_persist_failed": 500,
    "protocol_incompatible": 500,
}

ENGINE_ERROR_MESSAGES: Mapping[str, str] = {
    "invalid_argument": "请求参数无效",
    "unknown_task": "任务不存在",
    "unknown_session": "会话不存在",
    "cancel_failed": "取消任务失败",
    "recover_failed": "恢复失败",
    "unsupported": "当前引擎通道不支持该能力",
    "engine_unavailable": "引擎不可用，可能已有实例占用同一数据目录",
    "timeout": "操作超时",
    "task_failed": "任务失败",
    "state_uncertain": "任务状态不确定",
    "event_parse_error": "引擎事件解析失败",
    "result_persist_failed": "结果落盘失败",
    "protocol_incompatible": "引擎协议版本不兼容",
}


def engine_error_envelope(frame: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
    error = frame.get("error") or {}
    if not isinstance(error, Mapping):
        error = {}
    data = error.get("data") or {}
    if not isinstance(data, Mapping):
        data = {}
    engine_code = _string(data.get("engine_error_code"))
    if not engine_code:
        raw_code = error.get("code")
        if raw_code == -32602:
            engine_code = "invalid_argument"
        elif raw_code == -32601:
            engine_code = "unsupported"
        else:
            engine_code = "state_uncertain"
    status = ENGINE_HTTP_STATUS.get(engine_code, 500)
    message = ENGINE_ERROR_MESSAGES.get(engine_code) or _string(error.get("message"), default="引擎调用失败")
    detail = {
        key: value
        for key, value in data.items()
        if key not in ("engine_error_code", "detail")
    }
    if isinstance(data.get("detail"), Mapping):
        detail.update(dict(data["detail"]))
    envelope = {"error": {"code": engine_code, "message": message, "detail": detail}}
    return status, envelope


class SessionStore:
    def __init__(self, ttl_seconds: int) -> None:
        self._ttl = int(ttl_seconds)
        self._lock = threading.Lock()
        self._sessions: dict[str, dict[str, Any]] = {}

    def create(
        self,
        *,
        expires_in: Optional[int] = None,
        email: str = "",
        auth_source: str = "static_token",
    ) -> dict[str, Any]:
        session_id = secrets.token_urlsafe(32)
        session = {
            "id": session_id,
            "csrf": secrets.token_urlsafe(24),
            "expires_at": time.time() + (self._ttl if expires_in is None else expires_in),
            "email": email,
            "auth_source": auth_source,
        }
        with self._lock:
            self._sessions[session_id] = session
        return session

    def get(self, session_id: str) -> Optional[dict[str, Any]]:
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                return None
            if session["expires_at"] <= time.time():
                self._sessions.pop(session_id, None)
                return None
            return dict(session)

    def renew(self, session_id: str) -> Optional[dict[str, Any]]:
        """滑动续期：每次校验通过后延长会话时效（Step 5 会话续期要求）。"""
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None or session["expires_at"] <= time.time():
                self._sessions.pop(session_id, None)
                return None
            session["expires_at"] = time.time() + self._ttl
            return dict(session)

    def revoke(self, session_id: str) -> None:
        with self._lock:
            self._sessions.pop(session_id, None)

    def expire_all(self) -> None:
        with self._lock:
            self._sessions.clear()


class SlidingWindowLimiter:
    def __init__(self, limit: int, window_seconds: float = 60.0) -> None:
        self._limit = int(limit)
        self._window = float(window_seconds)
        self._lock = threading.Lock()
        self._hits: dict[tuple[str, str], deque[float]] = {}

    def allow(self, key: tuple[str, str]) -> tuple[bool, int]:
        # 同步客户端是批量文件操作（阅读与 RSS 单域已有三千多个文件），
        # 通用 rpm 与旧的 240/min 都会让首次同步触发 429；sync 桶单独放宽，
        # 其他路由继续沿用配置值。
        limit = max(self._limit, SYNC_RATE_LIMIT) if key[1] == "sync" else self._limit
        return self._allow(key, limit)

    def allow_login(self, key: tuple[str, str]) -> tuple[bool, int]:
        """登录端点单独收紧（Gemini 审计建议：5 req/min 防口令爆破）。"""
        return self._allow(key, min(5, self._limit))

    def _allow(self, key: tuple[str, str], limit: int) -> tuple[bool, int]:
        now = time.monotonic()
        with self._lock:
            hits = self._hits.setdefault(key, deque())
            while hits and now - hits[0] >= self._window:
                hits.popleft()
            if len(hits) >= limit:
                retry_after = max(1, int(self._window - (now - hits[0])))
                return False, retry_after
            hits.append(now)
            return True, 0

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


class _Waiter:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: Optional[Mapping[str, Any]] = None
        self.error: Optional[Mapping[str, Any]] = None


class GatewayEngineService(EngineService):
    """接管 EngineService 的输出：结果关联 HTTP 请求，事件注入 SSE 总线。"""

    def __init__(self, bus: "EventBus") -> None:
        super().__init__(stdin=None, stdout=None)
        self._bus = bus
        self._waiters: dict[Any, _Waiter] = {}
        self._waiter_lock = threading.Lock()
        self._handle_lock = threading.Lock()
        self._next_req_id = 0
        self._closed = False

    def _send(self, obj: Mapping[str, Any]) -> None:
        method = obj.get("method")
        if method == "omni.event":
            params = obj.get("params")
            if isinstance(params, Mapping):
                self._bus.publish(dict(params))
            return
        req_id = obj.get("id")
        if req_id is None:
            return
        with self._waiter_lock:
            waiter = self._waiters.get(req_id)
        if waiter is None:
            return
        if "error" in obj:
            waiter.error = dict(obj)
        else:
            waiter.result = dict(obj.get("result") or {})
        waiter.event.set()

    def request(self, method: str, params: Mapping[str, Any], timeout: float = 60.0) -> dict[str, Any]:
        with self._waiter_lock:
            self._next_req_id += 1
            req_id = self._next_req_id
            waiter = _Waiter()
            self._waiters[req_id] = waiter
        try:
            try:
                with self._handle_lock:
                    self.handle(
                        {"jsonrpc": "2.0", "id": req_id, "method": method, "params": dict(params)}
                    )
            except Exception as exc:
                with self._waiter_lock:
                    self._waiters.pop(req_id, None)
                raise GatewayError(
                    500,
                    "INTERNAL_ERROR",
                    "引擎调用异常：" + type(exc).__name__ + ": " + str(exc),
                ) from exc
        finally:
            if waiter.event.is_set():
                with self._waiter_lock:
                    self._waiters.pop(req_id, None)
        if not waiter.event.wait(timeout):
            with self._waiter_lock:
                self._waiters.pop(req_id, None)
            raise EngineCallError(
                {
                    "error": {
                        "code": -32000,
                        "data": {"engine_error_code": "timeout"},
                        "message": "engine request timed out",
                    }
                }
            )
        if waiter.error is not None:
            raise EngineCallError(waiter.error)
        return dict(waiter.result or {})

    @property
    def adapter(self) -> Any:
        if self._adapter is None:
            raise GatewayError(
                503, "engine_unavailable", "引擎尚未初始化，请先调用 /api/init"
            )
        return self._adapter

    @property
    def initialized(self) -> bool:
        return bool(self._initialized and self._adapter is not None)

    @property
    def bus(self) -> EventBus:
        return self._bus

    def adopt_ownership(self, state_dir: str) -> None:
        """Gateway 启动时已按宿主语义登记；让 initialize 复用这条登记。"""
        self._state_dir = str(state_dir)
        self._owns_registration = True

    def shutdown(self, *, grace_period: float = 5.0) -> None:
        if self._closed:
            return
        self._closed = True
        with self._pump_lock:
            stops = list(self._pumps.values())
            self._pumps.clear()
        for stop in stops:
            stop.set()
        if self._adapter is not None:
            try:
                self._adapter.shutdown(mode="graceful", grace_period=grace_period)
            except Exception as exc:
                _log("engine shutdown failed: " + type(exc).__name__ + ": " + str(exc))
        release_ownership(self._state_dir)
        self._owns_registration = False


class EventBus:
    """把 omni.event 通知帧广播给所有 SSE 连接。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._clients: set[SSEClient] = set()

    def subscribe(self, client: "SSEClient") -> None:
        with self._lock:
            self._clients.add(client)

    def unsubscribe(self, client: "SSEClient") -> None:
        with self._lock:
            self._clients.discard(client)

    def publish(self, event: Mapping[str, Any]) -> None:
        task_id = _string(event.get("omni_task_id"))
        if not task_id:
            return
        with self._lock:
            clients = tuple(self._clients)
        for client in clients:
            # 有 per-task 消费协程的任务由协程保证顺序与补漏，总线不重复投放。
            if not client.has_consumer(task_id):
                client.offer(event)

    def close_all(self) -> None:
        with self._lock:
            clients = tuple(self._clients)
            self._clients.clear()
        for client in clients:
            client.close()


class SSEClient:
    def __init__(self, cursors: Mapping[str, int], bus: EventBus, adapter: Any) -> None:
        self._bus = bus
        self._adapter = adapter
        self._queue: queue.Queue = queue.Queue(maxsize=2000)
        self._lock = threading.Lock()
        self._sent: dict[str, int] = dict(cursors)
        self._consumers: dict[str, threading.Event] = {}
        self._closed = False

    def start_consumers(self) -> None:
        for task_id, after_seq in list(self._sent.items()):
            self._start_consumer(task_id, after_seq)

    def _start_consumer(self, task_id: str, after_seq: int) -> None:
        stop = threading.Event()
        with self._lock:
            if task_id in self._consumers:
                return
            self._consumers[task_id] = stop
        thread = threading.Thread(
            target=self._consume_task,
            args=(task_id, after_seq, stop),
            name="omni-sse-" + task_id,
            daemon=True,
        )
        thread.start()

    def _consume_task(self, task_id: str, after_seq: int, stop: threading.Event) -> None:
        last_seq = after_seq
        try:
            while not stop.is_set() and not self._closed:
                events = self._adapter.stream_events(
                    task_id,
                    until_terminal=True,
                    after_seq=last_seq,
                    timeout=1.0,
                )
                for event in events:
                    if stop.is_set() or self._closed:
                        return
                    payload = event.to_dict()
                    last_seq = int(payload.get("seq") or last_seq)
                    self.offer(payload)
                try:
                    status = self._adapter.get_task_status(task_id)
                except EngineError:
                    return
                if status.status in TERMINAL_STATES:
                    return
        except EngineError as exc:
            _log("SSE consumer stopped for " + task_id + ": " + exc.code.value)
        except Exception as exc:  # pragma: no cover - 防御
            _log("SSE consumer crashed for " + task_id + ": " + type(exc).__name__ + ": " + str(exc))
        finally:
            with self._lock:
                self._consumers.pop(task_id, None)

    def has_consumer(self, task_id: str) -> bool:
        with self._lock:
            return task_id in self._consumers

    def offer(self, event: Mapping[str, Any]) -> None:
        task_id = _string(event.get("omni_task_id"))
        if not task_id:
            return
        try:
            seq = int(event.get("seq"))
        except (TypeError, ValueError):
            return
        if seq < 0:
            # 协议的 -1 序号不是可补漏事件，仍发送一次，避免吞掉错误提示。
            payload = dict(event)
        else:
            with self._lock:
                previous = self._sent.get(task_id)
                if previous is not None and seq <= previous:
                    return
            payload = dict(event)
        try:
            self._queue.put_nowait(payload)
        except queue.Full:
            # 满队列：断开该慢客户端（Gemini 审计：静默丢字会让断线补漏
            # 出现缺口且 _sent 已推进；close 让客户端凭 Last-Event-ID 重连补齐）。
            _log("SSE client queue full; closing slow client for " + task_id)
            self.close()
            return  # 已关闭，不再更新 _sent
        if seq >= 0:
            with self._lock:
                self._sent[task_id] = max(seq, self._sent.get(task_id, seq))

    def get(self, timeout: float) -> Optional[Mapping[str, Any]]:
        try:
            value = self._queue.get(timeout=timeout)
        except queue.Empty:
            return None
        return value

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        with self._lock:
            stops = list(self._consumers.values())
            self._consumers.clear()
        for stop in stops:
            stop.set()
        try:
            self._queue.put_nowait(SSE_CLOSE)
        except queue.Full:
            pass
        self._bus.unsubscribe(self)


SSE_CLOSE = object()


@dataclass(frozen=True)
class _Route:
    kind: str
    methods: frozenset[str]
    args: Mapping[str, str] = field(default_factory=dict)


def _valid_identifier(value: str) -> bool:
    return bool(value) and "/" not in value and "\\" not in value and "\x00" not in value


def resolve_route(segments: list[str]) -> Optional[_Route]:
    if segments == ["api", "sync", "manifest"]:
        return _Route("sync-manifest", frozenset({"GET"}))
    if segments == ["api", "sync", "file"]:
        return _Route("sync-file", frozenset({"GET", "POST"}))
    if segments == ["api", "sync", "delete"]:
        return _Route("sync-delete", frozenset({"POST"}))
    if segments == ["api", "sync", "bundle"]:
        return _Route("sync-bundle", frozenset({"POST"}))
    if segments == ["api", "files", "list"]:
        return _Route("files-list", frozenset({"GET"}))
    if segments == ["api", "files", "upload"]:
        return _Route("files-upload", frozenset({"POST"}))
    if segments == ["api", "files", "download"]:
        return _Route("files-download", frozenset({"GET"}))
    if segments == ["api", "writing", "tasks"]:
        return _Route("writing-tasks", frozenset({"GET"}))
    if segments == ["api", "writing", "quick-start"]:
        return _Route("writing-quick-start", frozenset({"POST"}))
    if segments == ["api", "writing", "search"]:
        return _Route("writing-search", frozenset({"POST"}))
    if segments == ["api", "auth", "login"]:
        return _Route("login", frozenset({"POST"}))
    if segments == ["api", "auth", "csrf"]:
        return _Route("csrf", frozenset({"GET"}))
    if segments == ["api", "auth", "logout"]:
        return _Route("logout", frozenset({"POST"}))
    if segments == ["api", "bootstrap"]:
        return _Route("bootstrap", frozenset({"GET"}))
    if segments == ["api", "init"]:
        return _Route("init", frozenset({"POST"}))
    if segments == ["api", "tasks"]:
        return _Route("tasks", frozenset({"POST"}))
    if segments == ["api", "approvals"]:
        return _Route("approvals", frozenset({"POST"}))
    if segments == ["api", "questions"]:
        return _Route("questions", frozenset({"POST"}))
    if segments == ["api", "sessions"]:
        return _Route("sessions", frozenset({"GET"}))
    if segments == ["api", "task-records"]:
        return _Route("task-records", frozenset({"GET"}))
    if segments == ["api", "work-records"]:
        return _Route("work-records", frozenset({"GET"}))
    if segments == ["api", "work-records-create"]:
        return _Route("work-record-create", frozenset({"POST"}))
    if segments == ["api", "task-items-create"]:
        return _Route("task-item-create", frozenset({"POST"}))
    if segments == ["api", "knowledge-create"]:
        return _Route("knowledge-create", frozenset({"POST"}))
    if segments == ["api", "knowledge-save"]:
        return _Route("knowledge-save", frozenset({"POST"}))
    if segments == ["api", "knowledge-delete"]:
        return _Route("knowledge-delete", frozenset({"POST"}))
    if segments == ["api", "task-items"]:
        return _Route("task-items", frozenset({"GET"}))
    if segments == ["api", "knowledge"]:
        return _Route("knowledge-browse", frozenset({"GET"}))
    if segments == ["api", "models"]:
        return _Route("models", frozenset({"GET"}))
    if segments == ["api", "profiles"]:
        return _Route("profiles", frozenset({"GET"}))
    if segments == ["api", "categories"]:
        return _Route("categories", frozenset({"GET"}))
    if segments == ["api", "profiles", "select"]:
        return _Route("profile-select", frozenset({"POST"}))
    if segments == ["api", "events"]:
        return _Route("events", frozenset({"GET"}))
    if len(segments) == 4 and segments[0] == "api" and segments[1] == "tasks":
        task_id = segments[2]
        if not _valid_identifier(task_id):
            return None
        action = segments[3]
        if action in ("status", "result", "result-text"):
            return _Route("task-" + action, frozenset({"GET"}), {"task_id": task_id})
        if action == "cancel":
            return _Route("task-cancel", frozenset({"POST"}), {"task_id": task_id})
        if action == "recover":
            return _Route("task-recover", frozenset({"POST"}), {"task_id": task_id})
        return None
    if len(segments) == 4 and segments[0] == "api" and segments[1] == "writing" and segments[2] == "tasks":
        writing_id = segments[3]
        if not gateway_writing._ID_RE.match(writing_id):
            return None
        return _Route("writing-task", frozenset({"GET"}), {"writing_id": writing_id})
    if len(segments) == 5 and segments[0] == "api" and segments[1] == "writing" and segments[2] == "tasks":
        writing_id = segments[3]
        if not gateway_writing._ID_RE.match(writing_id):
            return None
        if segments[4] == "draft":
            return _Route("writing-draft", frozenset({"POST"}), {"writing_id": writing_id})
        if segments[4] == "title":
            return _Route("writing-title", frozenset({"POST"}), {"writing_id": writing_id})
        if segments[4] == "assistant":
            return _Route("writing-assistant", frozenset({"GET", "POST"}), {"writing_id": writing_id})
        if segments[4] == "delete":
            return _Route("writing-delete", frozenset({"POST"}), {"writing_id": writing_id})
        if segments[4] == "sources":
            return _Route("writing-sources", frozenset({"GET", "POST"}), {"writing_id": writing_id})
        if segments[4] == "export":
            return _Route("writing-export", frozenset({"POST"}), {"writing_id": writing_id})
        return None
    if len(segments) == 6 and segments[0] == "api" and segments[1] == "writing" and segments[2] == "tasks":
        writing_id = segments[3]
        if not gateway_writing._ID_RE.match(writing_id):
            return None
        if segments[4] == "sources" and segments[5] == "remove":
            return _Route("writing-source-remove", frozenset({"POST"}), {"writing_id": writing_id})
        return None
    if (
        len(segments) == 3
        and segments[0] == "api"
        and segments[1] == "work-records"
    ):
        record_id = segments[2]
        if not _valid_identifier(record_id):
            return None
        return _Route("work-record-detail", frozenset({"GET"}), {"record_id": record_id})
    if len(segments) >= 3 and segments[0] == "api" and segments[1] == "knowledge":
        # 笔记路径可含子目录；段内已 unquote，重组后交路径校验。
        return _Route("knowledge-note", frozenset({"GET"}), {"note_path": "/".join(segments[2:])})
    if len(segments) == 3 and segments[0] == "api" and segments[1] == "task-items":
        task_id = segments[2]
        if not _valid_identifier(task_id):
            return None
        return _Route("task-item-detail", frozenset({"GET"}), {"task_id": task_id})
    if len(segments) == 4 and segments[0] == "api" and segments[1] == "task-items":
        task_id = segments[2]
        if not _valid_identifier(task_id):
            return None
        if segments[3] == "update":
            return _Route("task-item-update", frozenset({"POST"}), {"task_id": task_id})
        if segments[3] == "transition":
            return _Route("task-item-transition", frozenset({"POST"}), {"task_id": task_id})
        if segments[3] == "progress":
            return _Route("task-item-progress", frozenset({"POST"}), {"task_id": task_id})
        if segments[3] == "delete":
            return _Route("task-item-delete", frozenset({"POST"}), {"task_id": task_id})
        return None
    if len(segments) == 4 and segments[0] == "api" and segments[1] == "work-records":
        record_id = segments[2]
        if not _valid_identifier(record_id):
            return None
        if segments[3] == "update":
            return _Route("work-record-update", frozenset({"POST"}), {"record_id": record_id})
        if segments[3] == "delete":
            return _Route("work-record-delete", frozenset({"POST"}), {"record_id": record_id})
        return None
    if len(segments) == 4 and segments[0] == "api" and segments[1] == "sessions":
        session_id = segments[2]
        if not _valid_identifier(session_id):
            return None
        if segments[3] == "recover":
            return _Route("session-recover", frozenset({"POST"}), {"session_id": session_id})
        if segments[3] == "fork":
            return _Route("session-fork", frozenset({"POST"}), {"session_id": session_id})
        if segments[3] == "tasks":
            return _Route("session-tasks", frozenset({"GET"}), {"session_id": session_id})
        if segments[3] == "turns":
            return _Route("session-turns", frozenset({"GET", "POST"}), {"session_id": session_id})
        if segments[3] == "category":
            return _Route("session-category", frozenset({"POST"}), {"session_id": session_id})
        if segments[3] == "delete":
            return _Route("session-delete", frozenset({"POST"}), {"session_id": session_id})
    return None


def _parse_bool(value: str, name: str) -> bool:
    lowered = value.strip().lower()
    if lowered in ("1", "true", "yes", "on"):
        return True
    if lowered in ("0", "false", "no", "off", ""):
        return False
    raise GatewayError(400, "invalid_argument", name + " 必须是布尔值")


def _request_body_limit(kind: str) -> int:
    if kind == "files-upload":
        return FILES_MAX_BODY_BYTES
    if kind.startswith("sync-"):
        return SYNC_MAX_BODY_BYTES
    return MAX_BODY_BYTES


def _attachment_header(rel_path: str) -> str:
    name = rel_path.rsplit("/", 1)[-1]
    fallback = "".join(
        char if 0x20 <= ord(char) < 0x7F and char not in '"\\' else "_"
        for char in name
    )
    value = 'attachment; filename="' + fallback + '"'
    if fallback != name:
        value += "; filename*=UTF-8''" + quote(name, safe="")
    return value


def _positive_int(value: Any, name: str, *, default: int, maximum: int = 1000) -> int:
    if value is None or value == "":
        return default
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        raise GatewayError(400, "invalid_argument", name + " 必须是整数")
    if isinstance(value, bool) or parsed < 1 or parsed > maximum:
        raise GatewayError(400, "invalid_argument", name + " 超出允许范围")
    return parsed


def _nonnegative_int(value: Any, name: str) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        raise GatewayError(400, "invalid_argument", name + " 必须是非负整数")
    if isinstance(value, bool) or parsed < 0:
        raise GatewayError(400, "invalid_argument", name + " 必须是非负整数")
    return parsed


class GatewayHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    app: GatewayApplication


class GatewayRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "OmniDeskGateway/1"
    sys_version = ""
    # 慢速攻击防护（Gemini 审计）：未认证请求挂死线程超过 30s 即断开。
    timeout = 30

    @property
    def app(self) -> GatewayApplication:
        return self.server.app  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args: Any) -> None:
        _log("%s - %s" % (self.address_string(), fmt % args))

    def do_GET(self) -> None:
        self._handle("GET")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_HEAD(self) -> None:
        self._send_json(
            405,
            {"error": {"code": "METHOD_NOT_ALLOWED", "message": "不支持 HEAD 请求", "detail": {}}},
            headers={"Allow": "GET, POST"},
        )

    def do_PUT(self) -> None:
        self._method_not_allowed()

    def do_DELETE(self) -> None:
        self._method_not_allowed()

    def do_PATCH(self) -> None:
        self._method_not_allowed()

    def _method_not_allowed(self) -> None:
        self._send_json(
            405,
            {"error": {"code": "METHOD_NOT_ALLOWED", "message": "不支持该 HTTP 方法", "detail": {}}},
            headers={"Allow": "GET, POST"},
        )

    def _handle(self, method: str) -> None:
        self._in_sse = False
        try:
            self._check_host()
            parsed = urlsplit(self.path)
            segments = [unquote(part) for part in parsed.path.split("/") if part]

            body: Mapping[str, Any] = {}
            # 注意：请求体读取移到认证/CSRF 通过之后（Gemini 审计），
            # 未认证请求不再消费 1MB body，慢速 POST 无法挂死线程；
            # 认证失败路径一律 close_connection，杜绝 Keep-Alive 走私。

            if method == "GET" and not segments:
                self._maybe_issue_cf_cookie_for_static()
                self._serve_static("/")
                return
            if method == "GET" and parsed.path in ("/index.html", "/app.js", "/style.css"):
                if parsed.path == "/index.html":
                    self._maybe_issue_cf_cookie_for_static()
                self._serve_static(parsed.path)
                return

            route = resolve_route(segments)
            if route is None:
                raise GatewayError(404, "NOT_FOUND", "路由不存在")
            if method not in route.methods:
                raise GatewayError(
                    405,
                    "METHOD_NOT_ALLOWED",
                    "该路由不支持 " + method,
                    headers={"Allow": ", ".join(sorted(route.methods))},
                )

            self._check_origin()
            if route.kind != "events":
                # L §7「每 IP 每方法」：按 API 方法（路由类别）计桶，
                # 而非 HTTP 动词——否则 GET 轮询会挤占 /api/models 等低频请求。
                if route.kind == "login":
                    allowed, retry_after = self.app.limiter.allow_login((self._client_ip(), "login"))
                else:
                    bucket = "sync" if route.kind.startswith("sync-") else route.kind
                    allowed, retry_after = self.app.limiter.allow((self._client_ip(), bucket))
                if not allowed:
                    raise GatewayError(
                        429,
                        "RATE_LIMITED",
                        "请求过于频繁，请稍后重试",
                        headers={"Retry-After": str(retry_after)},
                    )

            session = None
            hostname = (urlsplit("//" + (self.headers.get("Host") or "")).hostname or "").lower()
            # 通道判定：CF JWT 头是 Access 边缘注入的可靠信号（cloudflared 默认把
            # Host 覆写为 origin 地址，单靠 Host 判定会误入本地通道——已实测）。
            # 外部无法伪造：Gateway 只监听 loopback，到达请求必经隧道或本机。
            cf_jwt_present = bool(self.headers.get("Cf-Access-Jwt-Assertion", "").strip())
            cf_channel = cf_jwt_present or self.app.is_cf_host(hostname)
            if cf_jwt_present:
                _log("CF channel: host=" + hostname)

            if cf_channel:
                # 公网通道（Cloudflare Access）：所有 /api/* 必须先过 CF JWT；
                # 缺失/验签失败一律 401 CF_ACCESS_REQUIRED——即使 login 带对
                # 静态 Token 也不放行（消除公网扫描打静态登录桶的面）。
                cf_jwt = self.headers.get("Cf-Access-Jwt-Assertion", "").strip()
                cf_claims = None
                if cf_jwt:
                    jwks = self.app.cf_jwks()
                    cf_cfg = self.app.config.cf_access
                    if jwks is not None:
                        try:
                            cf_claims = verify_rs256(
                                cf_jwt, jwks,
                                team_domain=cf_cfg.team_domain,
                                aud=cf_cfg.aud,
                                allowed_emails=list(cf_cfg.allowed_emails),
                                allowed_service_tokens=list(cf_cfg.allowed_service_tokens),
                                clock_skew_seconds=cf_cfg.clock_skew_seconds,
                            )
                        except CfAccessError:
                            cf_claims = None
                if cf_claims is None:
                    raise GatewayError(401, "CF_ACCESS_REQUIRED", "需要 Cloudflare Access 认证")

                auth_kind = "user" if cf_claims.get("email") else "service_token"
                if auth_kind == "service_token":
                    # Service Token 仅能访问同步接口，且不进入浏览器会话/CSRF 流程。
                    if not route.kind.startswith("sync-"):
                        raise GatewayError(403, "FORBIDDEN", "Service Token 仅允许访问同步接口")
                    if method == "POST":
                        body = self._read_json_object(max_bytes=SYNC_MAX_BODY_BYTES)
                else:
                    if route.kind == "login":
                        # 公网通道不接受静态 Token 登录（免二次输口令由自动换发承担）。
                        raise GatewayError(401, "CF_ACCESS_REQUIRED", "公网通道无需静态 Token 登录")
                    # 无有效 Cookie 时自动创建绑定 CF 身份的本地会话（无感换发）；
                    # 已有会话时校验 email 一致并滑动续期。
                    try:
                        session = self._require_session()
                        if str(session.get("email") or "") != str(cf_claims.get("email") or ""):
                            # 身份变更：撤销旧会话，强制新建。
                            self.app.sessions.revoke(str(getattr(self, "_session_id", "") or ""))
                            session = None
                    except GatewayError:
                        session = None
                    if session is None:
                        # 元数据在 SessionStore.create 锁内构造（审计修正：不再锁外写私有字典）。
                        session = self.app.sessions.create(
                            email=str(cf_claims.get("email") or ""),
                            auth_source="cf_access",
                        )
                        self._session_id = session["id"]
                        self._cf_issue_cookie = session["id"]
                    if method != "GET":
                        self._require_csrf(session)
                    if method == "POST":
                        body = self._read_json_object(max_bytes=_request_body_limit(route.kind))
            elif route.kind == "login":
                # 本地/备用通道：静态 Token 登录（限流 5/min）。
                if method == "POST":
                    body = self._read_json_object()
            elif route.kind.startswith("sync-") and self._bearer_authorized():
                # 本地/备用通道的同步接口测试通道：静态 Bearer Token，跳过会话/CSRF。
                if method == "POST":
                    body = self._read_json_object(max_bytes=SYNC_MAX_BODY_BYTES)
            else:
                session = self._require_session()
                if method != "GET":
                    self._require_csrf(session)
                # 认证通过后才读取请求体（未认证请求不消费 body）。
                if method == "POST":
                    body = self._read_json_object(max_bytes=_request_body_limit(route.kind))

            self._dispatch(route, body, parsed.query, session)
        except GatewayError as exc:
            # 认证/CSRF/Host 拒绝的请求一律断开连接（不留在 keep-alive）。
            self.close_connection = True
            self._send_json(
                exc.status,
                {"error": {"code": exc.code, "message": exc.message, "detail": exc.detail}},
                headers=exc.headers,
            )
        except EngineCallError as exc:
            status, envelope = engine_error_envelope(exc.frame)
            self._send_json(status, envelope)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as exc:  # pragma: no cover - 防御
            _log("request failed: " + type(exc).__name__ + ": " + str(exc))
            _log(traceback.format_exc())
            if not getattr(self, "_in_sse", False):
                self._send_json(
                    500,
                    {
                        "error": {
                            "code": "INTERNAL_ERROR",
                            "message": "Gateway 内部错误",
                            "detail": {},
                        }
                    },
                )

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        *,
        headers: Optional[Mapping[str, str]] = None,
    ) -> None:
        if getattr(self, "_in_sse", False):
            return
        self.send_response(status)
        self._security_headers()
        issue = getattr(self, "_cf_issue_cookie", None)
        if issue and "Set-Cookie" not in (headers or {}):
            cookie = self._session_cookie(issue, same_site_lax=True)
            self.send_header("Set-Cookie", cookie)
            self._cf_issue_cookie = None
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _sync_scope_root(self, scope: Any) -> Path:
        if not isinstance(scope, str) or not scope:
            raise GatewayError(400, "invalid_argument", "scope 必须是字符串")
        if scope not in SCOPE_NAMES:
            raise GatewayError(400, "invalid_argument", "未知的同步域：" + scope)
        root = resolve_scope_root(self.app.config.paths, scope)
        if root is None:
            raise GatewayError(400, "invalid_argument", "同步域未配置：" + scope)
        return root

    def _sync_expected_sha(self, value: Any) -> Optional[str]:
        if value is None:
            return None
        if isinstance(value, bool) or not isinstance(value, str):
            raise GatewayError(400, "invalid_argument", "expected_sha256 必须是字符串或 null")
        if value == "":
            return ""
        if not re.fullmatch(r"[0-9a-fA-F]{64}", value):
            raise GatewayError(400, "invalid_argument", "expected_sha256 必须是 64 位十六进制字符串")
        return value.lower()

    def _sync_manifest(self, query: str) -> None:
        values = parse_qs(query, keep_blank_values=True)
        requested = values.get("scope")
        if requested is not None:
            scope = requested[-1]
            if not scope:
                raise GatewayError(400, "invalid_argument", "scope 不能为空")
            root = self._sync_scope_root(scope)
            if not root.is_dir():
                raise GatewayError(400, "invalid_argument", "同步域根不存在：" + scope)
            files = build_manifest(root, scope)
            self._send_json(
                200,
                {
                    "server_time": time.time(),
                    "scopes": {scope: files},
                    "roots": {scope: str(root)},
                },
            )
            return
        scopes: dict[str, list[dict]] = {}
        roots: dict[str, str] = {}
        for name in SCOPE_NAMES:
            root = resolve_scope_root(self.app.config.paths, name)
            if root is None or not root.is_dir():
                continue
            scopes[name] = build_manifest(root, name)
            roots[name] = str(root)
        self._send_json(200, {"server_time": time.time(), "scopes": scopes, "roots": roots})

    def _sync_file_get(self, query: str) -> None:
        values = parse_qs(query, keep_blank_values=True)
        scope = values.get("scope", [""])[-1]
        rel_path = values.get("path", [""])[-1]
        if not scope:
            raise GatewayError(400, "invalid_argument", "scope 是必填参数")
        if not rel_path:
            raise GatewayError(400, "invalid_argument", "path 是必填参数")
        root = self._sync_scope_root(scope)
        raw, sha256, mtime = read_file_bytes(root, rel_path)
        self._send_bytes(
            200,
            raw,
            headers={"X-Omni-SHA256": sha256, "X-Omni-Mtime": str(mtime)},
        )

    def _sync_file_post(self, body: Mapping[str, Any]) -> None:
        scope = body.get("scope")
        rel_path = body.get("rel_path")
        content_b64 = body.get("content_b64")
        if not isinstance(scope, str) or not scope:
            raise GatewayError(400, "invalid_argument", "scope 必须是字符串")
        if not isinstance(rel_path, str) or not rel_path:
            raise GatewayError(400, "invalid_argument", "rel_path 必须是字符串")
        if not isinstance(content_b64, str):
            raise GatewayError(400, "invalid_argument", "content_b64 必须是字符串")
        expected = self._sync_expected_sha(body.get("expected_sha256"))
        root = self._sync_scope_root(scope)
        result = write_file(root, rel_path, content_b64, expected)
        self._send_json(200, result)

    def _sync_delete(self, body: Mapping[str, Any]) -> None:
        scope = body.get("scope")
        rel_path = body.get("rel_path")
        if not isinstance(scope, str) or not scope:
            raise GatewayError(400, "invalid_argument", "scope 必须是字符串")
        if not isinstance(rel_path, str) or not rel_path:
            raise GatewayError(400, "invalid_argument", "rel_path 必须是字符串")
        expected = self._sync_expected_sha(body.get("expected_sha256"))
        root = self._sync_scope_root(scope)
        result = delete_file(root, rel_path, expected)
        self._send_json(200, result)

    def _sync_bundle(self, body: Mapping[str, Any]) -> None:
        """把一组同步文件打成 tar.gz 一次返回，减少慢链路上的逐文件往返。"""
        scope = body.get("scope")
        paths = body.get("paths")
        if not isinstance(scope, str) or not scope:
            raise GatewayError(400, "invalid_argument", "scope 必须是字符串")
        if not isinstance(paths, list) or not paths:
            raise GatewayError(400, "invalid_argument", "paths 必须是非空数组")
        if len(paths) > 20000:
            raise GatewayError(400, "invalid_argument", "paths 数量超过上限")
        root = self._sync_scope_root(scope)
        members: list[tuple[str, bytes]] = []
        total = 0
        for raw_path in paths:
            if not isinstance(raw_path, str) or not raw_path:
                raise GatewayError(400, "invalid_argument", "paths 元素必须是非空字符串")
            try:
                raw, _sha256, _mtime = read_file_bytes(root, raw_path)
            except FileNotFoundError:
                continue
            except SyncPathError as exc:
                raise GatewayError(403, "FORBIDDEN", str(exc)) from exc
            total += len(raw)
            if total > SYNC_BUNDLE_MAX_BYTES:
                raise GatewayError(
                    413,
                    "PAYLOAD_TOO_LARGE",
                    "批量下载内容超过上限，请改用逐文件下载",
                )
            members.append((raw_path, raw))
        if not members:
            raise GatewayError(404, "NOT_FOUND", "没有可打包的同步文件")
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz", compresslevel=6) as archive:
            for rel_path, raw in members:
                info = tarfile.TarInfo(name=rel_path)
                info.size = len(raw)
                info.mtime = int(time.time())
                info.mode = 0o600
                archive.addfile(info, io.BytesIO(raw))
        self._send_bytes(
            200,
            buffer.getvalue(),
            headers={"X-Omni-Bundle-Count": str(len(members))},
        )

    def _files_scope_root(self, scope: Any, allowed: tuple[str, ...]) -> Optional[Path]:
        if not isinstance(scope, str) or not scope:
            raise GatewayError(400, "invalid_argument", "scope 必须是字符串")
        if scope not in allowed:
            raise GatewayError(400, "invalid_argument", "该 scope 不支持文件操作：" + scope)
        if scope == "deliverables":
            roots = self.app.config.paths.workspace_roots
            return Path(roots[0]) if roots else None
        if scope in ("artifacts", "exports"):
            app_root = self._app_root()
            if app_root is None:
                return None
            if scope == "artifacts":
                return app_root.parent / "workspace" / "artifacts"
            return app_root / "exports" / "写作"
        return resolve_scope_root(self.app.config.paths, scope)

    def _files_list(self, query: str) -> None:
        values = parse_qs(query, keep_blank_values=True)
        scope = values.get("scope", [""])[-1]
        root = self._files_scope_root(scope, FILES_LIST_SCOPES)
        if root is None or not root.is_dir():
            self._send_json(200, {"items": []})
            return
        items = build_manifest(root, scope)
        if scope in ("deliverables", "artifacts", "exports"):
            items = [
                item for item in items
                if (scope != "deliverables" or "/" not in item["rel_path"])
                and Path(item["rel_path"]).suffix.lower() in DELIVERABLE_SUFFIXES
            ]
            items.sort(key=lambda item: float(item.get("mtime") or 0), reverse=True)
            items = items[:100]
        self._send_json(200, {"items": items})

    def _files_upload(self, body: Mapping[str, Any]) -> None:
        filename = body.get("filename")
        content_b64 = body.get("content_b64")
        if not isinstance(filename, str) or not filename:
            raise GatewayError(400, "invalid_argument", "filename 必须是非空字符串")
        if "/" in filename or "\\" in filename or os.path.basename(filename) != filename:
            raise GatewayError(400, "invalid_argument", "filename 必须是纯文件名")
        if filename in (".", "..") or "\x00" in filename:
            raise GatewayError(400, "invalid_argument", "filename 含非法字符")
        if Path(filename).suffix.lower() in UPLOAD_BLOCKED_SUFFIXES:
            raise GatewayError(400, "invalid_argument", "不允许的文件类型")
        if not isinstance(content_b64, str):
            raise GatewayError(400, "invalid_argument", "content_b64 必须是字符串")

        root = self._files_scope_root("materials", FILES_LIST_SCOPES)
        if root is None:
            raise GatewayError(400, "invalid_argument", "素材域未配置")
        result = write_new_file(
            root,
            filename,
            content_b64,
            max_bytes=FILES_MAX_FILE_BYTES,
        )
        self._send_json(200, result)

    def _files_download(self, query: str) -> None:
        values = parse_qs(query, keep_blank_values=True)
        scope = values.get("scope", [""])[-1]
        rel_path = values.get("path", [""])[-1]
        if not rel_path:
            raise GatewayError(400, "invalid_argument", "path 是必填参数")
        root = self._files_scope_root(scope, FILES_DOWNLOAD_SCOPES)
        if root is None:
            raise GatewayError(400, "invalid_argument", "同步域未配置：" + scope)
        if scope in ("deliverables", "artifacts", "exports") and Path(rel_path).suffix.lower() not in DELIVERABLE_SUFFIXES:
            raise GatewayError(403, "FORBIDDEN", "该文件类型不属于交付物")
        raw, sha256, _mtime = read_file_bytes(root, rel_path)
        self._send_bytes(
            200,
            raw,
            headers={
                "X-Omni-SHA256": sha256,
                "Content-Disposition": _attachment_header(rel_path),
            },
        )

    def _dispatch_files(self, kind: str, body: Mapping[str, Any], query: str) -> None:
        try:
            if kind == "files-list":
                self._files_list(query)
            elif kind == "files-upload":
                self._files_upload(body)
            elif kind == "files-download":
                self._files_download(query)
            else:
                raise GatewayError(404, "NOT_FOUND", "文件路由不存在")
        except SyncPathError as exc:
            raise GatewayError(403, "FORBIDDEN", str(exc))
        except FileTooLarge as exc:
            raise GatewayError(413, "PAYLOAD_TOO_LARGE", str(exc))
        except SyncPayloadError as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        except SyncScopeTooLarge as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        except FileNotFoundError as exc:
            raise GatewayError(404, "NOT_FOUND", str(exc))
        except TargetExistsError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))

    def _dispatch_writing(self, kind: str, body: Mapping[str, Any], route: Any) -> None:
        root = resolve_scope_root(self.app.config.paths, "writing")
        if root is None:
            raise GatewayError(400, "invalid_argument", "写作域未配置")
        try:
            if kind == "writing-tasks":
                self._send_json(200, gateway_writing.list_tasks(root))
                return
            if kind == "writing-quick-start":
                gate_gateway_write_fields(
                    self.app.config,
                    (body.get("title"), body.get("document_type"), body.get("seed_text")),
                )
                self._send_json(200, gateway_writing.quick_start(root, body))
                return
            if kind == "writing-search":
                query = str(body.get("query") or "").strip()
                gate_gateway_write_fields(self.app.config, (query,))
                raw_max = body.get("max_results")
                if raw_max is None or raw_max == "":
                    max_results = 6
                elif isinstance(raw_max, bool):
                    raise GatewayError(400, "invalid_argument", "max_results 必须是整数")
                else:
                    try:
                        max_results = int(raw_max)
                    except (TypeError, ValueError):
                        raise GatewayError(400, "invalid_argument", "max_results 必须是整数")
                try:
                    result = gateway_websearch.search_web(
                        query,
                        max_results,
                    )
                except gateway_websearch.WebSearchError as exc:
                    result = {"query": query, "items": [], "note": str(exc)}
                self._send_json(200, result)
                return
            writing_id = str(route.args.get("writing_id") or "")
            if kind == "writing-task":
                self._send_json(200, gateway_writing.task_detail(root, writing_id))
                return
            if kind == "writing-draft":
                sections = body.get("sections")
                if not isinstance(sections, list):
                    raise GatewayError(400, "invalid_argument", "sections 必须是数组")
                gate_gateway_write_fields(
                    self.app.config,
                    [item.get("content") for item in sections if isinstance(item, dict)],
                )
                self._send_json(200, gateway_writing.save_draft(root, writing_id, body))
                return
            if kind == "writing-title":
                gate_gateway_write_fields(self.app.config, (body.get("title"),))
                self._send_json(200, gateway_writing.update_title(root, writing_id, body))
                return
            if kind == "writing-delete":
                self._send_json(200, gateway_writing.delete_task(root, writing_id))
                return
            if kind in ("writing-sources", "writing-source-remove"):
                materials_root = resolve_scope_root(self.app.config.paths, "materials")
                if materials_root is None:
                    raise GatewayError(400, "invalid_argument", "素材域未配置")
                if kind == "writing-sources" and self.command == "GET":
                    self._send_json(
                        200,
                        gateway_materials.list_sources(materials_root, root, writing_id),
                    )
                    return
                if kind == "writing-sources":
                    items = body.get("sources")
                    if items is None:
                        items = [body]
                    gate_fields: list[Any] = []
                    if isinstance(items, list):
                        for item in items:
                            if isinstance(item, dict):
                                gate_fields.extend(
                                    [
                                        item.get("title"),
                                        item.get("content"),
                                        item.get("source_quote"),
                                        item.get("source_location"),
                                    ]
                                )
                    gate_gateway_write_fields(self.app.config, gate_fields)
                    self._send_json(
                        200,
                        gateway_materials.add_sources(
                            materials_root,
                            root,
                            writing_id,
                            body,
                            time.time(),
                        ),
                    )
                    return
                self._send_json(
                    200,
                    gateway_materials.remove_source(
                        materials_root,
                        root,
                        writing_id,
                        str(body.get("material_id") or ""),
                        time.time(),
                    ),
                )
                return
            if kind == "writing-export":
                app_root = self._app_root()
                if app_root is None:
                    raise GatewayError(400, "invalid_argument", "应用数据根未配置")
                detail = gateway_writing.task_detail(root, writing_id)
                task = detail.get("task") or {}
                gate_gateway_write_fields(
                    self.app.config,
                    [task.get("title")]
                    + [
                        section.get("content")
                        for section in (detail.get("sections") or [])
                        if isinstance(section, dict)
                    ],
                )
                self._send_json(
                    200,
                    gateway_export.export_writing(
                        root,
                        app_root,
                        writing_id,
                        str(body.get("format") or ""),
                        time.time(),
                    ),
                )
                return
            if kind == "writing-assistant":
                if self.command == "GET":
                    self._send_json(200, gateway_writing.list_assistant_messages(root, writing_id))
                    return
                gate_gateway_write_fields(self.app.config, (body.get("text"),))
                self._send_json(200, gateway_writing.append_assistant_message(root, writing_id, body))
                return
        except gateway_writing.WritingConflictError as exc:
            raise GatewayError(
                409,
                "CONFLICT",
                str(exc),
                detail={"current_version": exc.current_version},
            )
        except (gateway_writing.WritingStoreError, ValueError) as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        except gateway_materials.MaterialError as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        except gateway_export.ExportError as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        except FileNotFoundError as exc:
            raise GatewayError(404, "NOT_FOUND", str(exc))
        raise GatewayError(404, "NOT_FOUND", "写作路由不存在")

    def _dispatch_sync(self, kind: str, body: Mapping[str, Any], query: str) -> None:
        try:
            if kind == "sync-manifest":
                self._sync_manifest(query)
            elif kind == "sync-file":
                if self.command == "GET":
                    self._sync_file_get(query)
                else:
                    self._sync_file_post(body)
            elif kind == "sync-delete":
                self._sync_delete(body)
            elif kind == "sync-bundle":
                self._sync_bundle(body)
            else:
                raise GatewayError(404, "NOT_FOUND", "同步路由不存在")
        except SyncPathError as exc:
            raise GatewayError(403, "FORBIDDEN", str(exc))
        except FileTooLarge as exc:
            raise GatewayError(413, "PAYLOAD_TOO_LARGE", str(exc))
        except SyncScopeTooLarge as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        except SyncPayloadError as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        except SyncConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc), detail={"current_sha256": exc.current_sha256})
        except TargetExistsError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except FileNotFoundError as exc:
            raise GatewayError(404, "NOT_FOUND", str(exc))

    def _dispatch(
        self,
        route: _Route,
        body: Mapping[str, Any],
        query: str,
        session: Optional[Mapping[str, Any]],
    ) -> None:
        kind = route.kind
        if kind.startswith("writing-"):
            self._dispatch_writing(kind, body, route)
            return
        if kind.startswith("sync-"):
            self._dispatch_sync(kind, body, query)
            return
        if kind.startswith("files-"):
            self._dispatch_files(kind, body, query)
            return
        if kind == "login":
            self._login(body)
            return
        if kind == "logout":
            session_id = str(getattr(self, "_session_id", "") or "")
            if session_id:
                self.app.sessions.revoke(session_id)
            # 清除浏览器 Cookie：Max-Age=0 立即失效。
            clear_cookie = self.app.config.auth.cookie_name + "=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"
            if self.app.config.auth.cookie_secure:
                clear_cookie += "; Secure"
            payload: dict[str, Any] = {"ok": True}
            # 公网通道：附带 Cloudflare 边缘登出地址，前端跳转一并退出。
            hostname = (urlsplit("//" + (self.headers.get("Host") or "")).hostname or "").lower()
            cf_jwt_present = bool(self.headers.get("Cf-Access-Jwt-Assertion", "").strip())
            if cf_jwt_present or self.app.is_cf_host(hostname):
                payload["logout_url"] = "/cdn-cgi/access/logout"
            self._send_json(
                200,
                payload,
                headers={"Set-Cookie": clear_cookie},
            )
            return
        if kind == "csrf":
            self._send_json(200, {"csrf": str((session or {}).get("csrf") or "")})
            return
        if kind == "init":
            self._send_json(
                200,
                self.app.service.request("omni.initialize", build_initialize_params(self.app.config)),
            )
            return
        if kind == "tasks":
            self._submit_task(body)
            return
        if kind == "task-records":
            params: dict[str, Any] = {}
            values = parse_qs(query, keep_blank_values=True)
            if values.get("limit"):
                params["limit"] = _positive_int(values["limit"][-1], "limit", default=100)
            else:
                params["limit"] = 100
            self._send_json(200, self.app.service.request("omni.list_task_records", params))
            return
        if kind == "task-items":
            self._list_task_items()
            return
        if kind == "task-item-detail":
            self._read_task_item(route.args["task_id"])
            return
        if kind == "task-item-create":
            self._create_task_item(body)
            return
        if kind == "task-item-update":
            self._update_task_item(route.args["task_id"], body)
            return
        if kind == "task-item-transition":
            self._transition_task_item(route.args["task_id"], body)
            return
        if kind == "task-item-progress":
            self._progress_task_item(route.args["task_id"], body)
            return
        if kind == "task-item-delete":
            self._delete_task_item(route.args["task_id"], body)
            return
        if kind.startswith("task-"):
            self._task_action(kind, route.args, body, query)
            return
        if kind == "approvals":
            self._approval(body)
            return
        if kind == "questions":
            self._question(body)
            return
        if kind == "sessions":
            self._list_sessions(query)
            return
        if kind == "session-tasks":
            self._session_tasks(route.args["session_id"])
            return
        if kind == "session-turns":
            self._session_turns(route.args["session_id"], body)
            return
        if kind == "session-category":
            self._set_session_category(route.args["session_id"], body)
            return
        if kind == "session-delete":
            self._delete_session(route.args["session_id"])
            return
        if kind == "bootstrap":
            self._bootstrap()
            return
        if kind == "work-records":
            self._list_work_records()
            return
        if kind == "work-record-detail":
            self._read_work_record(route.args["record_id"])
            return
        if kind == "work-record-create":
            self._create_work_record(body)
            return
        if kind == "work-record-update":
            self._update_work_record(route.args["record_id"], body)
            return
        if kind == "work-record-delete":
            self._delete_work_record(route.args["record_id"], body)
            return
        if kind == "knowledge-browse":
            self._knowledge_browse(query)
            return
        if kind == "knowledge-note":
            # segments 已在 _handle 中统一 unquote 一次，这里不再二次解码，
            # 避免 %252e 双重编码绕过 ".." 检查。
            self._knowledge_note(route.args["note_path"])
            return
        if kind == "knowledge-create":
            self._knowledge_create(body)
            return
        if kind == "knowledge-save":
            self._knowledge_save(body)
            return
        if kind == "knowledge-delete":
            self._knowledge_delete(body)
            return
        if kind == "session-recover":
            self._recover_session(route.args, body)
            return
        if kind == "session-fork":
            self._fork_session(route.args, body)
            return
        if kind == "models":
            values = parse_qs(query, keep_blank_values=True)
            refresh = False
            if values.get("refresh"):
                refresh = _parse_bool(values["refresh"][-1], "refresh")
            self._send_json(200, self.app.service.request("omni.list_models", {"refresh": refresh}))
            return
        if kind == "profiles":
            self._profiles()
            return
        if kind == "categories":
            self._send_json(200, load_profile_categories(self.app.config))
            return
        if kind == "profile-select":
            self._select_profile(body)
            return
        if kind == "events":
            self._events(query)
            return
        raise GatewayError(404, "NOT_FOUND", "路由不存在")

    def _maybe_issue_cf_cookie_for_static(self) -> None:
        # 公网通道首屏 HTML 请求若已携带合法 CF JWT 且尚无有效会话 Cookie，
        # 直接随 HTML 预下发 Gateway Cookie，消除前端首屏并行请求重复换发竞态。
        cf_jwt = self.headers.get("Cf-Access-Jwt-Assertion", "").strip()
        if not cf_jwt:
            return
        jwks = self.app.cf_jwks()
        if jwks is None:
            return
        cf_cfg = self.app.config.cf_access
        try:
            cf_claims = verify_rs256(
                cf_jwt,
                jwks,
                team_domain=cf_cfg.team_domain,
                aud=cf_cfg.aud,
                allowed_emails=list(cf_cfg.allowed_emails),
                clock_skew_seconds=cf_cfg.clock_skew_seconds,
            )
        except CfAccessError:
            return
        email = str(cf_claims.get("email") or "")
        try:
            existing = self._require_session()
            if str(existing.get("email") or "") == email:
                return
            self.app.sessions.revoke(str(getattr(self, "_session_id", "") or ""))
        except GatewayError:
            pass
        session = self.app.sessions.create(email=email, auth_source="cf_access")
        self._session_id = session["id"]
        self._cf_issue_cookie = session["id"]

    def _serve_static(self, path: str) -> None:
        loaded = self.app.static.load(path)
        if loaded is None:
            raise GatewayError(404, "NOT_FOUND", "静态文件不存在")
        body, content_type = loaded
        self.send_response(200)
        self._security_headers()
        issue = getattr(self, "_cf_issue_cookie", None)
        if issue:
            cookie = self._session_cookie(issue, same_site_lax=True)
            self.send_header("Set-Cookie", cookie)
            self._cf_issue_cookie = None
        # 静态资源强制禁缓存（含移动端浏览器与 Cloudflare 边缘节点），
        # 避免旧版 app.js / index.html 混用导致登录分流或 DOM 绑定失效。
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("CDN-Cache-Control", "no-store")
        self.send_header("Cloudflare-CDN-Cache-Control", "no-store")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if content_type.startswith("text/html"):
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
            )
        self.end_headers()
        self.wfile.write(body)

    def _login(self, body: Mapping[str, Any]) -> None:
        token = body.get("token")
        if not isinstance(token, str) or not hmac.compare_digest(token, self.app.config.token):
            raise GatewayError(401, "UNAUTHORIZED", "Token 不正确")
        session = self.app.sessions.create()
        cookie = self._session_cookie(session["id"])
        self._send_json(
            200,
            {"ok": True, "expires_at": session["expires_at"]},
            headers={"Set-Cookie": cookie},
        )

    def _session_cookie(self, session_id: str, *, same_site_lax: bool = False) -> str:
        parts = [
            self.app.config.auth.cookie_name + "=" + session_id,
            "Path=/",
            "HttpOnly",
            "SameSite=Lax" if same_site_lax else "SameSite=Strict",
            "Max-Age=" + str(self.app.config.auth.session_ttl_seconds),
        ]
        if self.app.config.auth.cookie_secure:
            parts.append("Secure")
        return "; ".join(parts)

    def _require_session(self) -> Mapping[str, Any]:
        cookie_header = self.headers.get("Cookie")
        if not cookie_header:
            raise GatewayError(401, "UNAUTHORIZED", "需要登录")
        target_name = self.app.config.auth.cookie_name
        session_id = ""
        # 容错解析 Cookie：避免同域其他 Cookie 含非 RFC2109 字符时 SimpleCookie 中断截断。
        for part in cookie_header.split(";"):
            item = part.strip()
            if "=" not in item:
                continue
            name, value = item.split("=", 1)
            if name.strip() == target_name:
                val = value.strip()
                if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
                    val = val[1:-1]
                session_id = val
                break
        if not session_id:
            raise GatewayError(401, "UNAUTHORIZED", "需要登录")
        session = self.app.sessions.renew(session_id)
        if session is None:
            raise GatewayError(401, "UNAUTHORIZED", "会话已失效，请重新登录")
        self._session_id = session_id
        return session

    def _require_csrf(self, session: Mapping[str, Any]) -> None:
        provided = self.headers.get("X-Omni-CSRF")
        expected = str(session.get("csrf") or "")
        if not provided or not expected or not hmac.compare_digest(provided, expected):
            raise GatewayError(403, "CSRF_INVALID", "缺少或错误的 X-Omni-CSRF 头")

    def _bearer_authorized(self) -> bool:
        header = self.headers.get("Authorization") or ""
        scheme, _, token = header.partition(" ")
        token = token.strip()
        if scheme.lower() != "bearer" or not token:
            return False
        return hmac.compare_digest(
            token.encode("utf-8"), self.app.config.token.encode("utf-8")
        )

    def _check_origin(self) -> None:
        origin = self.headers.get("Origin")
        if origin:
            if not origin_allowed(origin, self.app.config.allowed_origins):
                raise GatewayError(403, "ORIGIN_REJECTED", "来源不在白名单内")
            return
        referer = self.headers.get("Referer")
        if referer:
            parts = urlsplit(referer)
            reconstructed = (parts.scheme + "://" + parts.netloc) if parts.scheme and parts.netloc else ""
            if not reconstructed or not origin_allowed(reconstructed, self.app.config.allowed_origins):
                raise GatewayError(403, "ORIGIN_REJECTED", "来源不在白名单内")

    def _check_host(self) -> None:
        # DNS 重绑定防护：Host 必须是 loopback 地址、loopback 主机名或白名单内的
        # tailscale serve 域名（与 Origin 白名单同源复用）。tailscale serve 反代
        # 会带上 tailnet 域名作为 Host，因此白名单同时覆盖两种形态。
        host_header = self.headers.get("Host")
        if not host_header:
            raise GatewayError(400, "INVALID_HOST", "缺少 Host 头")
        hostname = (urlsplit("//" + host_header).hostname or "").lower()
        if not hostname:
            raise GatewayError(400, "INVALID_HOST", "Host 头无效")
        if hostname in ("127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"):
            return
        if not origin_allowed("https://" + hostname, self.app.config.allowed_origins):
            raise GatewayError(403, "INVALID_HOST", "Host 不在白名单内")

    def _client_ip(self) -> str:
        # 不信任 X-Forwarded-For：tailscale serve 反代会覆写该头，
        # 但直接 loopback 访问可任意伪造（L §7 修订：以 TCP 对端为准）。
        return str(self.client_address[0])

    def _read_json_object(self, *, max_bytes: int = MAX_BODY_BYTES) -> Mapping[str, Any]:
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            return {}
        try:
            length = int(raw_length)
        except ValueError:
            raise GatewayError(400, "invalid_argument", "Content-Length 无效")
        if length < 0 or length > max_bytes:
            raise GatewayError(400, "invalid_argument", "请求体过大")
        if length == 0:
            return {}
        data = self.rfile.read(length)
        try:
            value = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise GatewayError(400, "invalid_argument", "请求体不是合法 JSON")
        if not isinstance(value, Mapping):
            raise GatewayError(400, "invalid_argument", "请求体必须是 JSON 对象")
        return value

    def _required_string(self, body: Mapping[str, Any], key: str) -> str:
        value = body.get(key)
        if not isinstance(value, str) or not value.strip():
            raise GatewayError(400, "invalid_argument", key + " 是必填字符串")
        return value

    def _require_workspace(self, value: str) -> str:
        decision = self.app.path_decision_workspace(value)
        if not decision.allowed:
            raise GatewayError(
                403,
                "PATH_NOT_ALLOWED",
                "工作目录不在白名单内",
                detail={"reason": decision.reason},
            )
        return decision.resolved

    def _require_input(self, value: str) -> str:
        decision = self.app.path_decision_input(value)
        if not decision.allowed:
            raise GatewayError(
                403,
                "PATH_NOT_ALLOWED",
                "输入文件不在白名单内",
                detail={"reason": decision.reason},
            )
        return decision.resolved

    def _submit_task(self, body: Mapping[str, Any]) -> None:
        category = self._session_category_value(body.get("category"))
        internal_raw = body.get("internal")
        if internal_raw is not None and not isinstance(internal_raw, bool):
            raise GatewayError(400, "invalid_argument", "internal 必须是布尔值")
        internal = internal_raw is True
        workspace = self._require_workspace(self._required_string(body, "workspace_dir"))
        intent = body.get("intent")
        if intent is None:
            # 桌面宿主在缺省 intent 时使用同一默认值；适配器要求非空。
            intent = "material_writing"
        if not isinstance(intent, str) or not intent.strip():
            raise GatewayError(400, "invalid_argument", "intent 必须是非空字符串")
        params: dict[str, Any] = {"workspace_dir": workspace, "intent": intent}
        for key in ("prompt_text", "engine_session_id", "model", "reasoning_effort"):
            value = body.get(key)
            if value is None:
                continue
            if not isinstance(value, str):
                raise GatewayError(400, "invalid_argument", key + " 必须是字符串")
            params[key] = value
        # 幂等键（任务书任务 2）：防弱网重复提交；Engine 侧已原生去重。
        idem = body.get("idempotency_key")
        if idem is not None:
            if not isinstance(idem, str) or not idem.strip():
                raise GatewayError(400, "invalid_argument", "idempotency_key 必须是非空字符串")
            if len(idem) > 128:
                raise GatewayError(400, "invalid_argument", "idempotency_key 长度不得超过 128")
            params["idempotency_key"] = idem
        input_file = body.get("input_file")
        if input_file is not None:
            if not isinstance(input_file, str) or not input_file.strip():
                raise GatewayError(400, "invalid_argument", "input_file 必须是字符串")
            params["input_file"] = self._require_input(input_file)
        if params.get("model"):
            provider = self._provider_for_model(str(params["model"]))
            if provider:
                params["provider"] = provider
        receipt = self.app.service.request("omni.submit_task", params)
        if isinstance(receipt, Mapping):
            self._persist_submitted_turn(receipt, params, category, internal=internal)
        self._send_json(200, receipt)

    def _persist_submitted_turn(
        self,
        receipt: Mapping[str, Any],
        params: Mapping[str, Any],
        category: str,
        *,
        internal: bool = False,
    ) -> None:
        session_id = receipt.get("engine_session_id")
        if not isinstance(session_id, str) or not session_id:
            return
        if category:
            try:
                self.app.session_store.set_category(session_id, category)
            except (OSError, ValueError) as exc:
                _log("session category persist failed: " + type(exc).__name__ + ": " + str(exc))
        if internal:
            return
        task_id = receipt.get("omni_task_id")
        prompt_text = params.get("prompt_text")
        if not isinstance(task_id, str) or not task_id:
            return
        if not isinstance(prompt_text, str) or not prompt_text.strip():
            return
        if len(prompt_text) > MAX_TURN_CHARS:
            _log("session user turn skipped: prompt exceeds " + str(MAX_TURN_CHARS) + " chars")
            return
        try:
            self.app.session_store.append_turn(session_id, task_id, "user", prompt_text)
        except (OSError, ValueError) as exc:
            _log("session user turn persist failed: " + type(exc).__name__ + ": " + str(exc))

    def _session_category_value(self, value: Any) -> str:
        if value is None:
            return ""
        if not isinstance(value, str):
            raise GatewayError(400, "invalid_argument", "category 必须是字符串")
        category = value.strip()
        if not category:
            return ""
        if len(category) > 64:
            raise GatewayError(400, "invalid_argument", "category 长度不得超过 64")
        payload = load_profile_categories(self.app.config)
        for item in payload.get("categories") or []:
            if not isinstance(item, Mapping):
                continue
            if item.get("key") == category:
                return category
            if item.get("label") == category and isinstance(item.get("key"), str):
                return str(item["key"])
        return category

    def _provider_for_model(self, model_id: str) -> str:
        """submit_task 的 body 只开放 model；provider 从目录里补全。

        适配器切换模型要求 provider 与 model 同时给出。目录不可用时保持
        model 原样提交，让引擎按自身规则处理，不伪造 provider。
        """
        if not self.app.service.initialized:
            return ""
        try:
            catalog = self.app.service.adapter.model_catalog(refresh=False)
        except EngineError:
            return ""
        matches = [
            item
            for item in catalog.get("models") or []
            if isinstance(item, Mapping) and str(item.get("id") or "") == model_id
        ]
        providers = {str(item.get("provider") or "") for item in matches}
        providers.discard("")
        return next(iter(providers)) if len(providers) == 1 else ""

    def _task_action(
        self,
        kind: str,
        args: Mapping[str, str],
        body: Mapping[str, Any],
        query: str,
    ) -> None:
        task_id = args["task_id"]
        if kind == "task-status":
            result = self.app.service.request("omni.get_task_status", {"omni_task_id": task_id})
        elif kind == "task-result":
            values = parse_qs(query, keep_blank_values=True)
            require_persisted = False
            if values.get("require_persisted"):
                require_persisted = _parse_bool(values["require_persisted"][-1], "require_persisted")
            result = self.app.service.request(
                "omni.get_task_result",
                {"omni_task_id": task_id, "require_persisted": require_persisted},
            )
        elif kind == "task-result-text":
            result = self.app.service.request("omni.get_task_result_text", {"omni_task_id": task_id})
        elif kind == "task-cancel":
            params = {"omni_task_id": task_id}
            if "timeout_seconds" in body:
                raw = body.get("timeout_seconds")
                if isinstance(raw, bool) or not isinstance(raw, (int, float)) or raw <= 0:
                    raise GatewayError(400, "invalid_argument", "timeout_seconds 必须是正数")
                params["timeout_seconds"] = float(raw)
            result = self.app.service.request("omni.cancel_task", params)
        elif kind == "task-recover":
            result = self.app.service.request("omni.recover_task", {"omni_task_id": task_id})
        else:
            raise GatewayError(404, "NOT_FOUND", "路由不存在")
        self._send_json(200, result)

    def _approval(self, body: Mapping[str, Any]) -> None:
        task_id = self._required_string(body, "omni_task_id")
        approval_id = self._required_string(body, "approval_id")
        allow = body.get("allow")
        if not isinstance(allow, bool):
            raise GatewayError(400, "invalid_argument", "allow 必须是布尔值")
        self._send_json(
            200,
            self.app.service.request(
                "omni.approval_respond",
                {"omni_task_id": task_id, "approval_id": approval_id, "allow": allow},
            ),
        )

    def _question(self, body: Mapping[str, Any]) -> None:
        task_id = self._required_string(body, "omni_task_id")
        question_id = self._required_string(body, "question_id")
        answers = body.get("answers")
        if not isinstance(answers, list):
            raise GatewayError(400, "invalid_argument", "answers 必须是数组")
        self._send_json(
            200,
            self.app.service.request(
                "omni.question_answer",
                {"omni_task_id": task_id, "question_id": question_id, "answers": answers},
            ),
        )

    def _list_sessions(self, query: str) -> None:
        values = parse_qs(query, keep_blank_values=True)
        params: dict[str, Any] = {}
        if values.get("after_cursor"):
            cursor = values["after_cursor"][-1]
            if cursor:
                params["after_cursor"] = cursor
        if values.get("cwd"):
            cwd = values["cwd"][-1]
            if not cwd:
                raise GatewayError(400, "invalid_argument", "cwd 不能为空")
            params["cwd"] = self._require_workspace(cwd)
        payload = self.app.service.request("omni.list_sessions", params)
        if isinstance(payload, Mapping):
            deleted_ids = set(self.app.session_store.deleted_ids())
            groups = payload.get("groups")
            if isinstance(groups, list):
                enriched: list[Any] = []
                for group in groups:
                    if not isinstance(group, Mapping):
                        enriched.append(group)
                        continue
                    copied = dict(group)
                    sessions = group.get("sessions")
                    if isinstance(sessions, list):
                        copied["sessions"] = [
                            self._session_with_category(item)
                            for item in sessions
                            if not (
                                isinstance(item, Mapping)
                                and isinstance(item.get("engine_session_id"), str)
                                and item["engine_session_id"] in deleted_ids
                            )
                        ]
                    enriched.append(copied)
                payload = dict(payload)
                payload["groups"] = enriched
        desktop_sessions = self._desktop_sessions(payload)
        if desktop_sessions:
            payload = dict(payload)
            payload["groups"] = list(payload.get("groups") or []) + [{
                "workspace_label": "本地终端",
                "workspace_token": "desktop",
                "sessions": desktop_sessions,
            }]
        self._mirror_session_threads(payload)
        self._send_json(200, payload)

    def _app_root(self) -> Optional[Path]:
        try:
            config_path = Path(self.app.config.path).expanduser().resolve()
        except OSError:
            return None
        if len(config_path.parents) < 3:
            return None
        if config_path.parent.name != "gateway" or config_path.parent.parent.name != "config":
            return None
        app_root = config_path.parents[2]
        return app_root if app_root.is_dir() else None

    def _desktop_sessions(self, payload: Any) -> list[dict[str, Any]]:
        app_root = self._app_root()
        if app_root is None or not isinstance(payload, Mapping):
            return []
        threads = list_desktop_threads(app_root)
        by_engine = {
            t.get("engineSessionId"): t
            for t in threads
            if isinstance(t.get("engineSessionId"), str) and t.get("engineSessionId")
        }
        known: set[str] = set()
        # 把桌面线程的标题/分类补到同一引擎会话上（引擎标题常是首条提示词，
        # 桌面线程标题更适合侧栏展示）。
        for group in payload.get("groups") or []:
            if not isinstance(group, Mapping):
                continue
            sessions = group.get("sessions")
            if not isinstance(sessions, list):
                continue
            for index, session in enumerate(sessions):
                if not isinstance(session, Mapping):
                    continue
                sid = session.get("engine_session_id")
                if not isinstance(sid, str) or not sid:
                    continue
                known.add(sid)
                thread = by_engine.get(sid)
                if thread is None:
                    continue
                title = thread.get("title")
                tag = thread.get("tag")
                patch_fields: dict[str, Any] = {}
                if isinstance(title, str) and title.strip():
                    patch_fields["title"] = title.strip()
                if isinstance(tag, str) and tag in ("plain", "weekly", "writing", "project"):
                    if not session.get("category"):
                        patch_fields["category"] = tag
                if patch_fields:
                    sessions[index] = dict(session, **patch_fields)
        desk_sessions: list[dict[str, Any]] = []
        for thread in threads:
            engine_sid = thread.get("engineSessionId")
            if isinstance(engine_sid, str) and engine_sid in known:
                continue
            session = thread_to_session(thread)
            if session.get("engine_session_id"):
                desk_sessions.append(session)
        return desk_sessions

    def _mirror_session_threads(self, payload: Any) -> None:
        """GET /api/sessions 有标题后，把有轮次的会话镜像进桌面线程库。"""
        app_root = self._app_root()
        if app_root is None:
            return
        try:
            sync_session_threads(
                app_root,
                payload,
                self.app.session_store.list_turns,
                self.app.session_store.get_category,
            )
        except Exception as exc:
            _log("session thread mirror failed: " + type(exc).__name__ + ": " + str(exc))

    def _session_with_category(self, session: Any) -> Any:
        if not isinstance(session, Mapping):
            return session
        copied = dict(session)
        session_id = copied.get("engine_session_id")
        copied["category"] = (
            self.app.session_store.get_category(session_id)
            if isinstance(session_id, str) and session_id
            else None
        )
        return copied

    def _session_tasks(self, session_id: str) -> None:
        if session_id.startswith(DESKTOP_PREFIX):
            self._send_json(200, {"records": [], "total": 0})
            return
        data = self.app.service.request("omni.list_task_records", {"limit": 200})
        records = data.get("records") if isinstance(data, Mapping) else None
        matched = [
            record
            for record in (records or [])
            if isinstance(record, Mapping) and record.get("engine_session_id") == session_id
        ]
        self._send_json(200, {"records": matched, "total": len(matched)})

    def _session_turns(self, session_id: str, body: Mapping[str, Any]) -> None:
        if session_id.startswith(DESKTOP_PREFIX):
            app_root = self._app_root()
            thread = thread_by_id(app_root, session_id[len(DESKTOP_PREFIX):]) if app_root else None
            if thread is None:
                raise GatewayError(404, "NOT_FOUND", "桌面会话不存在")
            if self.command == "GET":
                tag = thread.get("tag")
                tag = tag if isinstance(tag, str) else None
                self._send_json(200, {"category": tag, "turns": thread_turns(thread)})
                return
            raise GatewayError(400, "invalid_argument", "桌面会话由本地终端维护，Web 端只读")
        store = self.app.session_store
        if self.command == "GET":
            turns = store.list_turns(session_id)
            category = store.get_category(session_id)
            if not turns:
                app_root = self._app_root()
                if app_root is not None:
                    for thread in list_desktop_threads(app_root):
                        if thread.get("engineSessionId") == session_id:
                            turns = thread_turns(thread)
                            tag = thread.get("tag")
                            if isinstance(tag, str) and tag:
                                category = category or tag
                            break
            self._send_json(
                200,
                {"category": category, "turns": turns},
            )
            return
        task_id = self._required_string(body, "task_id")
        role = body.get("role")
        if role not in ("assistant", "user"):
            raise GatewayError(400, "invalid_argument", "role 只能是 assistant 或 user")
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            raise GatewayError(400, "invalid_argument", "text 必须是非空字符串")
        if len(text) > MAX_TURN_CHARS:
            raise GatewayError(400, "invalid_argument", "text 长度不得超过 200000 字符")
        count = store.append_turn(session_id, task_id, role, text)
        self._send_json(200, {"ok": True, "count": count})

    def _set_session_category(self, session_id: str, body: Mapping[str, Any]) -> None:
        category = self._session_category_value(body.get("category"))
        if not category:
            raise GatewayError(400, "invalid_argument", "category 是必填字符串")
        if session_id.startswith(DESKTOP_PREFIX):
            app_root = self._app_root()
            thread_id = session_id[len(DESKTOP_PREFIX):]
            try:
                updated = set_thread_tag(app_root, thread_id, category) if app_root else False
            except ValueError as exc:
                raise GatewayError(400, "invalid_argument", str(exc))
            if not updated:
                raise GatewayError(404, "NOT_FOUND", "桌面会话不存在")
            self._send_json(200, {"ok": True})
            return
        self.app.session_store.set_category(session_id, category)
        self._send_json(200, {"ok": True})

    def _delete_session(self, session_id: str) -> None:
        """删除会话：Web 镜像直接删；桌面线程镜像软删入 .trash。"""
        if session_id.startswith(DESKTOP_PREFIX):
            app_root = self._app_root()
            thread_id = session_id[len(DESKTOP_PREFIX):]
            try:
                deleted = soft_delete_thread(app_root, thread_id) if app_root else False
            except ValueError as exc:
                raise GatewayError(400, "invalid_argument", str(exc))
            if not deleted:
                raise GatewayError(404, "NOT_FOUND", "桌面会话不存在")
            self._send_json(200, {"ok": True, "kind": "desktop_thread"})
            return
        try:
            removed = self.app.session_store.delete_session(session_id)
        except KeyError:
            raise GatewayError(404, "NOT_FOUND", "会话不存在或已删除")
        self._send_json(200, {"ok": True, "kind": "web_session", **removed})

    def _bootstrap(self) -> None:
        cfg = self.app.config
        workspaces = [
            {"name": Path(p).name or p, "path": p}
            for p in cfg.paths.workspace_roots
        ]
        self._send_json(200, {
            "workspaces": workspaces,
            "engine_initialized": self.app.service.initialized,
        })

    def _profiles(self) -> None:
        current = self.app.config.engine.profile
        names = {name for name, _label in PROFILE_OPTIONS}
        options = [
            {"name": name, "label": label, "standard": name == STANDARD_PROFILE}
            for name, label in PROFILE_OPTIONS
        ]
        self._send_json(200, {
            "current": current,
            "standard": STANDARD_PROFILE,
            "options": options,
            "saved_out_of_whitelist": current not in names,
        })

    def _select_profile(self, body: Mapping[str, Any]) -> None:
        profile = body.get("profile")
        if not isinstance(profile, str) or not profile.strip():
            raise GatewayError(400, "invalid_argument", "profile 必须是字符串")
        self._send_json(200, self.app.switch_engine_profile(profile.strip()))

    def _work_root(self) -> str:
        # 工作记录只读层的根 = 工作区白名单第一个根（与桌面宿主 WORK_DIR 语义一致）。
        return self.app.config.paths.workspace_roots[0]

    def _list_work_records(self) -> None:
        try:
            data = list_work_records(self._work_root())
        except OSError as exc:
            raise GatewayError(500, "INTERNAL_ERROR", "读取工作记录失败", {"os": str(exc)})
        self._send_json(200, data)

    def _read_work_record(self, record_id: str) -> None:
        try:
            record = read_work_record(self._work_root(), record_id)
        except WorkRecordError as exc:
            message = str(exc)
            if "不存在" in message:
                raise GatewayError(404, "NOT_FOUND", message)
            raise GatewayError(400, "invalid_argument", message)
        self._send_json(200, {"record": record})

    def _create_work_record(self, body: Mapping[str, Any]) -> None:
        if not isinstance(body.get("body"), str) or not str(body.get("body") or "").strip():
            if not isinstance(body.get("title"), str) or not str(body.get("title") or "").strip():
                raise GatewayError(400, "invalid_argument", "title 与 body 至少一个必填")
        gate_gateway_write_fields(
            self.app.config,
            (body.get("title"), body.get("body"), body.get("category"), body.get("tags")),
        )
        try:
            record = create_record(self._work_root(), body)
        except WorkRecordError as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        self._send_json(200, {"record": record})

    def _update_work_record(self, record_id: str, body: Mapping[str, Any]) -> None:
        gate_gateway_write_fields(
            self.app.config,
            (body.get("title"), body.get("body"), body.get("category"), body.get("tags")),
        )
        try:
            record = update_record(self._work_root(), record_id, body, expected_sha256=self._optional_sha(body))
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except WorkRecordError as exc:
            message = str(exc)
            if "不存在" in message:
                raise GatewayError(404, "NOT_FOUND", message)
            if "更新" in message or "冲突" in message:
                raise GatewayError(409, "CONFLICT", message)
            raise GatewayError(400, "invalid_argument", message)
        self._send_json(200, {"record": record})

    def _delete_work_record(self, record_id: str, body: Mapping[str, Any]) -> None:
        try:
            archived = delete_record(self._work_root(), record_id, expected_sha256=self._optional_sha(body))
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except WorkRecordError as exc:
            message = str(exc)
            if "不存在" in message:
                raise GatewayError(404, "NOT_FOUND", message)
            if "更新" in message or "冲突" in message:
                raise GatewayError(409, "CONFLICT", message)
            raise GatewayError(400, "invalid_argument", message)
        self._send_json(200, {"ok": True, "archived_path": archived})

    def _knowledge_root(self) -> str:
        root = self.app.config.paths.knowledge_root
        if not root:
            raise GatewayError(501, "NOT_CONFIGURED", "知识库根未配置")
        return root

    def _knowledge_browse(self, query: str) -> None:
        values = parse_qs(query, keep_blank_values=True)
        if values.get("q", [""])[0].strip():
            keyword = values["q"][-1].strip()
            try:
                results = vault_search(self._knowledge_root(), keyword)
            except KnowledgeVaultError as exc:
                raise GatewayError(404, "NOT_FOUND", str(exc))
            self._send_json(200, {"results": results})
            return
        try:
            data = vault_browse(self._knowledge_root())
        except KnowledgeVaultError as exc:
            raise GatewayError(404, "NOT_FOUND", str(exc))
        self._send_json(200, data)

    def _knowledge_note(self, note_path: str) -> None:
        try:
            note = vault_read(self._knowledge_root(), note_path)
        except KnowledgeVaultError as exc:
            message = str(exc)
            if "不存在" in message:
                raise GatewayError(404, "NOT_FOUND", message)
            raise GatewayError(400, "invalid_argument", message)
        self._send_json(200, {"note": note})

    def _knowledge_create(self, body: Mapping[str, Any]) -> None:
        rel_path = body.get("rel_path")
        if not isinstance(rel_path, str) or not rel_path.strip():
            raise GatewayError(400, "invalid_argument", "rel_path 必填")
        if not isinstance(body.get("content"), str):
            raise GatewayError(400, "invalid_argument", "content 必须是字符串")
        gate_gateway_write_fields(self.app.config, (rel_path, body.get("content")))
        try:
            note = create_note(self._knowledge_root(), body)
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except KnowledgeVaultError as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        self._send_json(200, {"note": note})

    def _knowledge_save(self, body: Mapping[str, Any]) -> None:
        rel_path = body.get("rel_path")
        if not isinstance(rel_path, str) or not rel_path.strip():
            raise GatewayError(400, "invalid_argument", "rel_path 必填")
        if not isinstance(body.get("content"), str):
            raise GatewayError(400, "invalid_argument", "content 必须是字符串")
        gate_gateway_write_fields(self.app.config, (rel_path, body.get("content")))
        try:
            note = save_note(self._knowledge_root(), body)
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except KnowledgeVaultError as exc:
            message = str(exc)
            if "不存在" in message:
                raise GatewayError(404, "NOT_FOUND", message)
            raise GatewayError(400, "invalid_argument", message)
        self._send_json(200, {"note": note})

    def _knowledge_delete(self, body: Mapping[str, Any]) -> None:
        rel_path = body.get("rel_path")
        if not isinstance(rel_path, str) or not rel_path.strip():
            raise GatewayError(400, "invalid_argument", "rel_path 必填")
        try:
            result = delete_note(self._knowledge_root(), body)
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except KnowledgeVaultError as exc:
            message = str(exc)
            if "不存在" in message:
                raise GatewayError(404, "NOT_FOUND", message)
            raise GatewayError(400, "invalid_argument", message)
        self._send_json(200, {"ok": True, "archived_path": result["archived_path"]})

    def _list_task_items(self) -> None:
        data = list_tasks(self._work_root())
        self._send_json(200, data)

    def _read_task_item(self, task_id: str) -> None:
        try:
            task = read_task(self._work_root(), task_id)
        except TaskStoreError as exc:
            message = str(exc)
            if "不存在" in message:
                raise GatewayError(404, "NOT_FOUND", message)
            raise GatewayError(400, "invalid_argument", message)
        self._send_json(200, {"task": task})

    # ---------- Stage 1 写路由（POST，全部走 CSRF + 乐观锁 + 软删） ----------

    @staticmethod
    def _optional_sha(body: Mapping[str, Any]) -> Optional[str]:
        value = body.get("expected_sha256")
        if value is None:
            return None
        if not isinstance(value, str):
            raise GatewayError(400, "invalid_argument", "expected_sha256 必须是字符串")
        return value

    def _create_task_item(self, body: Mapping[str, Any]) -> None:
        title = body.get("title")
        if not isinstance(title, str) or not title.strip():
            raise GatewayError(400, "invalid_argument", "title 必填")
        gate_gateway_write_fields(
            self.app.config,
            (title, body.get("category"), body.get("note"), body.get("notes"), body.get("description")),
        )
        try:
            task = create_task(self._work_root(), body)
        except TaskStoreError as exc:
            raise GatewayError(400, "invalid_argument", str(exc))
        self._send_json(200, {"task": task})

    def _update_task_item(self, task_id: str, body: Mapping[str, Any]) -> None:
        gate_gateway_write_fields(
            self.app.config,
            (body.get("title"), body.get("category"), body.get("note"), body.get("notes"), body.get("description")),
        )
        try:
            task = update_task(self._work_root(), task_id, body, expected_sha256=self._optional_sha(body))
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except TaskStoreError as exc:
            raise self._task_write_error(str(exc))
        self._send_json(200, {"task": task})

    def _transition_task_item(self, task_id: str, body: Mapping[str, Any]) -> None:
        to_state = body.get("to_state")
        if not isinstance(to_state, str) or not to_state.strip():
            raise GatewayError(400, "invalid_argument", "to_state 必填")
        note = body.get("note")
        if note is not None and not isinstance(note, str):
            raise GatewayError(400, "invalid_argument", "note 必须是字符串")
        gate_gateway_write_fields(self.app.config, (note,))
        try:
            task = transition_task(
                self._work_root(), task_id, to_state.strip(),
                note=note, expected_sha256=self._optional_sha(body),
            )
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except TaskStoreError as exc:
            raise self._task_write_error(str(exc))
        self._send_json(200, {"task": task})

    def _progress_task_item(self, task_id: str, body: Mapping[str, Any]) -> None:
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            raise GatewayError(400, "invalid_argument", "text 必填")
        gate_gateway_write_fields(self.app.config, (text,))
        try:
            task = append_task_progress(
                self._work_root(), task_id, text,
                expected_sha256=self._optional_sha(body),
            )
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except TaskStoreError as exc:
            raise self._task_write_error(str(exc))
        self._send_json(200, {"task": task})

    def _delete_task_item(self, task_id: str, body: Mapping[str, Any]) -> None:
        try:
            archived = delete_task(self._work_root(), task_id, expected_sha256=self._optional_sha(body))
        except ConflictError as exc:
            raise GatewayError(409, "CONFLICT", str(exc))
        except TaskStoreError as exc:
            raise self._task_write_error(str(exc))
        self._send_json(200, {"ok": True, "archived_path": archived})

    @staticmethod
    def _task_write_error(message: str) -> GatewayError:
        if "不存在" in message:
            return GatewayError(404, "NOT_FOUND", message)
        if "更新" in message or "冲突" in message or "其他端" in message:
            return GatewayError(409, "CONFLICT", message)
        return GatewayError(400, "invalid_argument", message)

    def _recover_session(self, args: Mapping[str, str], body: Mapping[str, Any]) -> None:
        if args["session_id"].startswith(DESKTOP_PREFIX):
            self._send_json(200, {"ok": True, "resume_status": "desktop"})
            return
        params: dict[str, Any] = {"engine_session_id": args["session_id"]}
        cwd = body.get("cwd")
        if cwd is not None:
            if not isinstance(cwd, str) or not cwd.strip():
                raise GatewayError(400, "invalid_argument", "cwd 必须是字符串")
            params["cwd"] = self._require_workspace(cwd)
        token = body.get("workspace_token")
        if token is not None:
            if not isinstance(token, str):
                raise GatewayError(400, "invalid_argument", "workspace_token 必须是字符串")
            params["workspace_token"] = token
        self._send_json(200, self.app.service.request("omni.recover_session", params))

    def _fork_session(self, args: Mapping[str, str], body: Mapping[str, Any]) -> None:
        params: dict[str, Any] = {"engine_session_id": args["session_id"]}
        if body.get("at_seq") is not None:
            params["at_seq"] = _nonnegative_int(body.get("at_seq"), "at_seq")
        self._send_json(200, self.app.service.request("omni.fork_session", params))

    def _events(self, query: str) -> None:
        if not self.app.service.initialized:
            raise GatewayError(503, "engine_unavailable", "引擎尚未初始化，请先调用 /api/init")
        values = parse_qs(query, keep_blank_values=True)
        cursors: dict[str, int] = {}
        for raw in values.get("after", []):
            if not raw:
                continue
            if ":" not in raw:
                raise GatewayError(400, "invalid_argument", "after 必须是 <task_id>:<seq>")
            task_id, raw_seq = raw.rsplit(":", 1)
            if not _valid_identifier(task_id):
                raise GatewayError(400, "invalid_argument", "after 的任务标识无效")
            seq = _nonnegative_int(raw_seq, "seq")
            cursors[task_id] = max(cursors.get(task_id, -1), seq)
        if len(cursors) > 16:
            raise GatewayError(400, "invalid_argument", "after 游标数量超过上限（16 个）")

        # 原生 EventSource 重连：浏览器自动携带 Last-Event-ID 头。
        # 事件流 id 与 after 游标同格式（<task_id>:<seq>）；Last-Event-ID 只补
        # 单任务游标，多个任务仍以 after 参数为准（Last-Event-ID 优先级更高）。
        last_event_id = self.headers.get("Last-Event-ID", "").strip()
        if last_event_id and ":" in last_event_id:
            raw_task_id, raw_seq = last_event_id.rsplit(":", 1)
            if _valid_identifier(raw_task_id):
                try:
                    cursors[raw_task_id] = max(cursors.get(raw_task_id, -1), int(raw_seq))
                except ValueError:
                    pass

        adapter = self.app.service.adapter
        self._in_sse = True
        self.send_response(200)
        self._security_headers()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        client = SSEClient(cursors, self.app.bus, adapter)
        client.start_consumers()
        self.app.bus.subscribe(client)
        try:
            while not self.app.stop_event.is_set():
                value = client.get(HEARTBEAT_SECONDS)
                if value is SSE_CLOSE:
                    break
                if value is None:
                    self.wfile.write(b": heartbeat\n\n")
                    self.wfile.flush()
                    continue
                payload = json.dumps(dict(value), ensure_ascii=False, default=str)
                task_id = str(value.get("omni_task_id") or "")
                seq = str(value.get("seq") or "")
                event_id = task_id + ":" + seq if task_id and seq else ""
                frame = ""
                if event_id:
                    frame += "id: " + event_id + "\n"
                frame += "data: " + payload + "\n\n"
                self.wfile.write(frame.encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        finally:
            client.close()
            self.app.bus.unsubscribe(client)

    def _security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")

    def _send_json(
        self,
        status: int,
        payload: Mapping[str, Any],
        *,
        headers: Optional[Mapping[str, str]] = None,
    ) -> None:
        if getattr(self, "_in_sse", False):
            return
        body = json.dumps(dict(payload), ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self._security_headers()
        # 公网通道自动换发：cf_issue_cookie 由 _handle 认证段设置。
        issue = getattr(self, "_cf_issue_cookie", None)
        if issue and "Set-Cookie" not in (headers or {}):
            cookie = self._session_cookie(issue, same_site_lax=True)
            self.send_header("Set-Cookie", cookie)
            self._cf_issue_cookie = None
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)


def _install_signal_handlers(server: ThreadingHTTPServer) -> None:
    def stop(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    for signum in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(signum, stop)
        except (OSError, ValueError):
            pass


class StaticFiles:
    _ASSETS: Mapping[str, tuple[str, str]] = {
        "/": ("index.html", "text/html; charset=utf-8"),
        "/index.html": ("index.html", "text/html; charset=utf-8"),
        "/app.js": ("app.js", "text/javascript; charset=utf-8"),
        "/style.css": ("style.css", "text/css; charset=utf-8"),
    }

    def __init__(self, directory: str) -> None:
        self._directory = Path(directory).resolve()

    def load(self, path: str) -> Optional[tuple[bytes, str]]:
        item = self._ASSETS.get(path)
        if item is None:
            return None
        filename, content_type = item
        target = (self._directory / filename).resolve()
        try:
            if self._directory not in target.parents and target != self._directory / filename:
                return None
            return target.read_bytes(), content_type
        except OSError:
            return None


def build_initialize_params(config: GatewayConfig) -> dict[str, Any]:
    """服务器侧固定 initialize 参数；远程请求体不参与。"""
    engine = config.engine
    return {
        "protocol_version": PROTOCOL_VERSION,
        "cwd": engine.engine_dir,
        "engine_state_dir": engine.state_dir,
        "result_dir": engine.result_dir,
        "dsh": {
            "cli_entry": engine.cli_entry,
            "channel": engine.channel,
            "profile": engine.profile,
            "dsh_home": engine.dsh_home,
            "agents_home": engine.agents_home,
            "patch_files": list(engine.patch_files),
        },
    }


def persist_engine_profile(config_path: str, profile: str) -> None:
    """把 engine.dsh.profile 原子写回网关配置；先备份原文件，权限固定 0600。"""
    path = Path(config_path)
    parent = path.parent
    try:
        raw = path.read_bytes()
        data = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GatewayError(500, "PROFILE_SAVE_FAILED", "无法读取网关配置：" + str(exc)) from exc
    if not isinstance(data, dict):
        raise GatewayError(500, "PROFILE_SAVE_FAILED", "网关配置顶层必须是 JSON 对象")
    engine = data.get("engine")
    if not isinstance(engine, dict):
        raise GatewayError(500, "PROFILE_SAVE_FAILED", "网关配置缺少 engine 对象")
    dsh = engine.get("dsh")
    if not isinstance(dsh, dict):
        raise GatewayError(500, "PROFILE_SAVE_FAILED", "网关配置缺少 engine.dsh 对象")

    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
    backup = parent / (path.name + ".bak-" + stamp)
    counter = 2
    while backup.exists():
        backup = parent / (path.name + ".bak-" + stamp + "-" + str(counter))
        counter += 1
    try:
        fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(backup, 0o600)
    except OSError as exc:
        raise GatewayError(500, "PROFILE_SAVE_FAILED", "备份网关配置失败：" + str(exc)) from exc

    # 只保留最近 3 份 .bak-* 备份
    try:
        bak_prefix = path.name + ".bak-"
        baks = sorted(
            (p for p in parent.iterdir() if p.name.startswith(bak_prefix) and not p.is_symlink() and p.is_file()),
            key=lambda p: (p.stat().st_mtime, p.name),
            reverse=True,
        )
        for old_bak in baks[3:]:
            old_bak.unlink(missing_ok=True)
    except OSError:
        pass

    dsh["profile"] = profile
    temporary = ""
    try:
        fd, temporary = tempfile.mkstemp(prefix=".gateway-config-", suffix=".tmp", dir=str(parent))
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
        temporary = ""
        try:
            directory_fd = os.open(parent, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        except OSError:
            pass
    except OSError as exc:
        if temporary:
            try:
                os.unlink(temporary)
            except OSError:
                pass
        raise GatewayError(500, "PROFILE_SAVE_FAILED", "写入网关配置失败：" + str(exc)) from exc


def _profile_switch_error_message(error: Exception) -> str:
    if isinstance(error, EngineCallError):
        frame_error = error.frame.get("error")
        if isinstance(frame_error, Mapping):
            message = _string(frame_error.get("message"))
            if message:
                return message
        return "引擎初始化失败"
    return type(error).__name__ + ": " + str(error)


def prepare_owner(state_dir: str, channel: str) -> None:
    """按宿主同款语义取得单实例登记。"""
    ensure_process_group()
    reclaim_owner(state_dir, grace=3.0)
    claim_ownership(state_dir, channel)


@dataclass
class GatewayApplication:
    config: GatewayConfig
    service: GatewayEngineService
    bus: EventBus
    sessions: SessionStore
    session_store: SessionTranscriptStore
    limiter: SlidingWindowLimiter
    static: StaticFiles
    stop_event: threading.Event = field(default_factory=threading.Event)
    jwks: Optional[JwksCache] = None
    _switch_lock: threading.Lock = field(default_factory=threading.Lock)

    def cf_jwks(self) -> Optional[JwksCache]:
        cf = self.config.cf_access
        if not cf.enabled:
            return None
        if self.jwks is None:
            self.jwks = JwksCache(cf.team_domain, cf.jwks_cache_ttl_seconds)
        return self.jwks

    def is_cf_host(self, hostname: str) -> bool:
        cf = self.config.cf_access
        return bool(cf.enabled and hostname and hostname.lower() == cf.hostname.lower())

    def path_decision_workspace(self, value: str) -> PathDecision:
        return check_workspace_path(
            value,
            self.config.paths.workspace_roots,
            reject_symlinks=self.config.paths.reject_symlinks,
        )

    def path_decision_input(self, value: str) -> PathDecision:
        return check_input_file(
            value,
            self.config.paths.input_roots,
            reject_symlinks=self.config.paths.reject_symlinks,
        )

    def switch_engine_profile(self, profile: str) -> dict[str, Any]:
        """停旧引擎、按新 Profile 启新引擎，并把选择原子写回网关配置。"""
        labels = dict(PROFILE_OPTIONS)
        if profile not in labels:
            raise GatewayError(400, "invalid_argument", "profile 不在允许清单内")
        label = labels[profile]
        with self._switch_lock:
            old_config = self.config
            old_service = self.service
            new_config = replace(old_config, engine=replace(old_config.engine, profile=profile))
            try:
                old_service.request(
                    "omni.shutdown",
                    {"mode": "graceful", "grace_period_seconds": 5},
                    timeout=15.0,
                )
            except Exception as exc:
                _log("profile switch: old engine shutdown failed: " + type(exc).__name__ + ": " + str(exc))
            try:
                old_service._finalize()
            except Exception as exc:
                _log("profile switch: old engine finalize failed: " + type(exc).__name__ + ": " + str(exc))

            new_service = GatewayEngineService(self.bus)
            try:
                new_service.request(
                    "omni.initialize",
                    build_initialize_params(new_config),
                    timeout=60.0,
                )
            except Exception as exc:
                message = _profile_switch_error_message(exc)
                self._restore_engine(old_config)
                raise GatewayError(
                    503,
                    "PROFILE_SWITCH_FAILED",
                    "切换版本失败：" + message,
                    detail={"profile": profile},
                ) from exc

            self.service = new_service
            self.config = new_config
            try:
                persist_engine_profile(new_config.path, profile)
            except GatewayError as exc:
                exc.detail.update(
                    {
                        "profile": profile,
                        "switched": True,
                        "restarted": True,
                        "hint": "引擎已切换，但配置文件未更新；重启网关后会回到旧版本。",
                    }
                )
                raise
            return {"profile": profile, "label": label, "restarted": True, "persisted": True}

    def _restore_engine(self, config: GatewayConfig) -> None:
        service = GatewayEngineService(self.bus)
        try:
            service.request("omni.initialize", build_initialize_params(config), timeout=60.0)
        except Exception as exc:
            _log("profile switch: rollback failed: " + _profile_switch_error_message(exc))
        self.service = service
        self.config = config

    def shutdown(self) -> None:
        self.stop_event.set()
        self.bus.close_all()
        self.service.shutdown()


def create_server(config: GatewayConfig, service: Optional[GatewayEngineService] = None) -> ThreadingHTTPServer:
    if config.host != "127.0.0.1":
        raise ConfigError("Gateway 只允许绑定 127.0.0.1，拒绝 host=" + config.host)
    if service is None:
        bus = EventBus()
        gateway_service = GatewayEngineService(bus)
    else:
        gateway_service = service
        bus = service.bus
    app = GatewayApplication(
        config=config,
        service=gateway_service,
        bus=bus,
        sessions=SessionStore(config.auth.session_ttl_seconds),
        session_store=SessionTranscriptStore(config.path + ".web-sessions.json"),
        limiter=SlidingWindowLimiter(config.requests_per_minute),
        static=StaticFiles(config.static_dir),
    )
    server = GatewayHTTPServer((config.host, config.port), GatewayRequestHandler)
    server.app = app
    return server


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="OmniDesk Web Gateway")
    parser.add_argument("--config", required=True, help="配置文件路径（0600）")
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
    except ConfigError as exc:
        _log(str(exc))
        return 2
    if config.host != "127.0.0.1":
        _log("Gateway 只允许绑定 127.0.0.1，拒绝 host=" + config.host)
        return 2

    bus = EventBus()
    service = GatewayEngineService(bus)
    try:
        prepare_owner(config.engine.state_dir, config.engine.channel)
    except OwnerConflict as exc:
        _log("单实例检查失败：" + str(exc))
        return 3
    service.adopt_ownership(config.engine.state_dir)

    try:
        server = create_server(config, service)
    except Exception as exc:
        _log("启动 HTTP 服务失败：" + type(exc).__name__ + ": " + str(exc))
        service.shutdown()
        return 1
    _install_signal_handlers(server)
    _log("listening on http://127.0.0.1:" + str(server.server_port) + "; state=" + config.engine.state_dir)
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:  # pragma: no cover
        pass
    finally:
        server.server_close()
        server.app.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

