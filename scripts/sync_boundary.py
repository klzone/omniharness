"""Syncthing 白名单同步边界检查（Step 12）。

设计来源：docs/architecture/remote-work/sync-protocol-design.md（方案 A）与
04-data-sync.md。原则：
  * 只同步明确白名单内的 Markdown 与附件目录；
  * SQLite、凭据、会话运行状态、模型缓存、runtime 文件永不同步；
  * 本模块从 Syncthing 配置（JSON）读取文件夹清单与忽略模式，
    校验：同步根必须命中白名单前缀，且白名单外目录不得出现在同步清单。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Mapping

# 允许进入同步范围的目录名/前缀（相对数据根）。
SYNC_ALLOWED_PREFIXES = ("work/写作", "work/工作记录", "work/素材篮", "库/知识库")

# 永不同步的路径片段（红线 7）。命中即拒绝（无论嵌套多深）。
SYNC_FORBIDDEN_FRAGMENTS = (
    ".sqlite", ".db", "dsh-home", "agents-home", "engine-state",
    "credentials", ".credentials", "model-cache", "runtime",
    "config/gateway", "owner.json", "events.jsonl",
)

# 同步配置里允许的忽略模式（Syncthing .stignore 语义子集）。
REQUIRED_IGNORES = ("*.sqlite", "*.db", ".credentials*", "owner.json")


class SyncBoundaryError(Exception):
    """同步配置越界。"""


def check_sync_config(config: Mapping[str, Any], *, data_root: str = "") -> dict:
    """校验 Syncthing folders 配置。config 为 Syncthing REST /config 响应的 folders 数组。

    data_root 传入时（推荐），对每个路径做 expanduser().resolve() 后用
    os.path.commonpath 验证其严格位于 <data_root>/<allowed_prefix> 之下；
    同时拒绝原始路径含 ".."（Gemini 审计 P1：子串包含检查可被 .. 绕过）。
    返回 {"allowed": [...], "violations": [...]}；violations 非空即越界。
    """
    import os
    folders = config.get("folders")
    if not isinstance(folders, list):
        raise SyncBoundaryError("folders 必须是数组")
    allowed = []
    violations = []
    for folder in folders:
        if not isinstance(folder, Mapping):
            violations.append({"error": "folder 非对象"})
            continue
        path = str(folder.get("path") or "")
        label = str(folder.get("label") or path)
        paused = bool(folder.get("paused"))
        lowered = path.lower()
        hit_forbidden = [f for f in SYNC_FORBIDDEN_FRAGMENTS if f in lowered]
        if hit_forbidden:
            violations.append({"folder": label, "path": path, "reason": "命中禁止片段：" + ",".join(hit_forbidden)})
            continue
        if ".." in path:
            violations.append({"folder": label, "path": path, "reason": "路径含 ..，拒绝"})
            continue
        if data_root:
            # realpath 归一 + commonpath 严格前缀验证（防同前缀兄弟目录与 .. 穿越）。
            import os
            resolved = os.path.realpath(os.path.expanduser(path))
            root_resolved = os.path.realpath(os.path.expanduser(data_root))
            matched = False
            for prefix in SYNC_ALLOWED_PREFIXES:
                prefix_abs = os.path.join(root_resolved, prefix)
                try:
                    if os.path.commonpath([prefix_abs, resolved]) == prefix_abs:
                        matched = True
                        break
                except ValueError:
                    continue
            if not matched:
                violations.append({"folder": label, "path": path, "reason": "不在白名单前缀内（realpath 归一后校验）"})
                continue
            allowed.append({"folder": label, "label": label, "path": path, "resolved": resolved, "paused": paused})
        else:
            # 未传 data_root 时退化为前缀子串检查（仅用于测试；生产应传 data_root）。
            if not any(prefix in path for prefix in SYNC_ALLOWED_PREFIXES):
                violations.append({"folder": label, "path": path, "reason": "不在白名单前缀内"})
                continue
            allowed.append({"folder": label, "label": label, "path": path, "paused": paused})
    return {"allowed": allowed, "violations": violations}


def check_stignore(content: str) -> dict:
    """校验 .stignore 内容：必须包含 REQUIRED_IGNORES 的每一条（防止数据库/凭据漏同步）。"""
    lines = [line.strip() for line in content.splitlines() if line.strip() and not line.startswith("//")]
    missing = [pattern for pattern in REQUIRED_IGNORES if not any(pattern in line for line in lines)]
    return {"patterns": lines, "missing_required": missing}
