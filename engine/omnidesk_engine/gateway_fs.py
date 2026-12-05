"""Gateway 原子文件操作与乐观锁工具（Stage 1 读写闭环）。

对齐 desktop/src-tauri/src/worklog_records.rs 的磁盘语义：
  * 新建：同目录唯一临时文件 + fsync + 硬链接发布（目标存在即失败）；
  * 改写：同目录临时文件 + fsync + os.replace（失败清理，原文件不动）；
  * 软删：rename 进 .trash，绝不 unlink 用户数据；
  * 乐观锁：现文件内容的 SHA-256 与请求携带的期望值比对。

仅依赖标准库。
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import time
from pathlib import Path
from typing import Optional


class ConflictError(Exception):
    """乐观锁不匹配；Gateway 映射为 409 CONFLICT。"""


class TargetExistsError(Exception):
    """新建目标已存在；Gateway 映射为 409 CONFLICT。"""


def content_sha256(text: str) -> str:
    """与 vault_write.rs::content_sha256 一致：UTF-8 小写十六进制摘要。"""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _sync_dir(directory: Path) -> None:
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def write_new_atomically(target: Path, data: bytes) -> None:
    """新建写入：临时文件 + fsync + 硬链接发布，目标已存在时绝不覆盖。"""
    directory = target.parent
    directory.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix="." + target.name + ".", suffix=".tmp", dir=directory)
    temp = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        try:
            os.link(temp, target)
        except FileExistsError:
            raise TargetExistsError("目标已存在，新建不会覆盖：" + str(target))
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass
    _sync_dir(directory)


def write_replace_atomically(target: Path, data: bytes) -> None:
    """改写：临时文件 + fsync + os.replace；失败清理临时文件，原文件不动。"""
    directory = target.parent
    directory.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix="." + target.name + ".", suffix=".tmp", dir=directory)
    temp = Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temp, target)
    except OSError:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass
        raise
    _sync_dir(directory)


def soft_delete_to_trash(src: Path, trash_dir: Path, stem: str, suffix: str = ".md") -> Path:
    """软删除：rename 进回收目录；重名按 -1/-2 递增，绝不覆盖。

    与桌面 delete_task/delete_record 一致：<stem>.<unix秒>.md，撞名加 -N。
    """
    trash_dir.mkdir(parents=True, exist_ok=True)
    stamp = int(time.time())
    target = trash_dir / (stem + "." + str(stamp) + suffix)
    attempt = 0
    while target.exists() or target.is_symlink():
        attempt += 1
        target = trash_dir / (stem + "." + str(stamp) + "-" + str(attempt) + suffix)
    os.replace(src, target)
    _sync_dir(trash_dir)
    return target


def check_optimistic_lock(path: Path, expected_sha256: Optional[str]) -> str:
    """读取现文件计算 SHA-256 并与期望值比对，返回当前真实哈希。

    expected_sha256 为 None 视为未启用乐观锁；传空字符串视为校验失败。
    """
    raw = path.read_bytes()
    current = hashlib.sha256(raw).hexdigest()
    if expected_sha256 is not None and expected_sha256 != current:
        raise ConflictError("文件已在其他端更新，请刷新后重试")
    return current

