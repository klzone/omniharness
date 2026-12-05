"""Web Gateway 的路径白名单校验（纯函数，可独立单测）。

Gateway 不能信任远程请求里的 workspace_dir / input_file / cwd。
本模块只做三件事：

1. 拒绝相对路径、空路径与 NUL 字节；
2. 用 realpath 解析 ``..`` 与 symlink，再做前缀匹配；
3. 按配置拒绝路径中的任何 symlink 组件。

不做文件读写，也不依赖 Gateway 的运行状态。
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Iterable, Sequence


@dataclass(frozen=True)
class PathDecision:
    allowed: bool
    reason: str = ""
    resolved: str = ""


def _normalized_roots(roots: Sequence[str]) -> list[str]:
    normalized: list[str] = []
    for root in roots:
        if not isinstance(root, str) or not root or "\x00" in root:
            continue
        if not os.path.isabs(root):
            continue
        normalized.append(os.path.realpath(root))
    return normalized


def _symlink_below(root: str, candidate: str) -> bool:
    """只检查 root 自身以下的组件。

    配置根由管理员声明，允许它本身位于系统的 symlink 路径之下（例如
    macOS 的 /var）；真正要拒绝的是请求路径借助 symlink 越过白名单根。
    """
    try:
        relative = os.path.relpath(candidate, root)
    except ValueError:
        return True
    if relative == os.pardir or relative.startswith(os.pardir + os.sep):
        return False
    current = root
    for part in relative.split(os.sep):
        if part in ("", os.curdir):
            continue
        current = os.path.join(current, part)
        try:
            if os.path.islink(current):
                return True
        except OSError:
            return True
    return False


def _inside(root: str, target: str) -> bool:
    if target == root:
        return True
    try:
        return os.path.commonpath([root, target]) == root
    except ValueError:
        return False


def _under_string(root: str, target: str) -> bool:
    prefix = root if root.endswith(os.sep) else root + os.sep
    return target == root or target.startswith(prefix)


def check_path(
    candidate: str,
    roots: Iterable[str],
    *,
    reject_symlinks: bool = True,
) -> PathDecision:
    """判断 candidate 是否落在 roots 的某个根之下。

    ``candidate`` 必须是绝对路径。调用方应先完成 URL 解码，本函数不再
    做百分号解码，避免二次解码绕过。
    """
    if not isinstance(candidate, str) or not candidate:
        return PathDecision(False, "path_is_empty")
    if "\x00" in candidate:
        return PathDecision(False, "path_contains_nul")
    if not os.path.isabs(candidate):
        return PathDecision(False, "path_must_be_absolute")

    try:
        resolved = os.path.realpath(candidate)
    except OSError:
        return PathDecision(False, "path_resolution_failed")

    root_items = tuple(roots)
    roots_normalized = _normalized_roots(root_items)
    if not roots_normalized:
        return PathDecision(False, "no_roots_configured", resolved)
    candidate_abs = os.path.abspath(candidate)
    for root in roots_normalized:
        if _inside(root, resolved):
            if reject_symlinks:
                # 用声明根与解析根两种写法各查一次，避免根本身是 symlink 时误判。
                declared_root = os.path.abspath(
                    next((r for r in root_items if os.path.realpath(r) == root), root)
                )
                if _under_string(declared_root, candidate_abs):
                    escaped = _symlink_below(declared_root, candidate_abs)
                elif _under_string(root, candidate_abs):
                    escaped = _symlink_below(root, candidate_abs)
                elif _under_string(root, resolved):
                    escaped = _symlink_below(root, resolved)
                else:
                    escaped = True
                if escaped:
                    return PathDecision(False, "symlink_component_rejected", resolved)
            return PathDecision(True, "", resolved)
    return PathDecision(False, "outside_allowlist", resolved)


def check_workspace_path(
    candidate: str,
    workspace_roots: Sequence[str],
    *,
    reject_symlinks: bool = True,
) -> PathDecision:
    return check_path(candidate, workspace_roots, reject_symlinks=reject_symlinks)


def check_input_file(
    candidate: str,
    input_roots: Sequence[str],
    *,
    reject_symlinks: bool = True,
) -> PathDecision:
    return check_path(candidate, input_roots, reject_symlinks=reject_symlinks)
