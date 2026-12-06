"""知识库文件监听与本地索引维护（双端高可用架构 Task 3）。

职责：
1. 启动时检查本地索引库（SQLite）是否存在；不存在但有 .md 文件时执行全量冷启动重建。
2. 轮询监听 .md 文件的创建/修改/删除，按 debounce 间隔合并为一次批量 upsert/delete。
3. 识别 .sync-conflict-*.md 冲突文件，记录到 engine-state/sync-conflicts.jsonl，不删不合并。

实现选择：不引入 watchdog 等第三方依赖，用标准库 os.scandir 轮询 + mtime/size 比对，
保证在干净 Python 环境可运行；对 Syncthing 的典型文件事件粒度（写临时文件 + rename）已足够。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Tuple

DEFAULT_DB_FILENAME = "knowledge-index.sqlite"
DEFAULT_CONFLICT_LOG = "sync-conflicts.jsonl"
CONFLICT_PATTERN = re.compile(r"\.sync-conflict-")
IGNORED_NAMES = {".stfolder", ".stignore"}
IGNORED_SUFFIXES = (".tmp", ".part", ".syncthing.tmp")


@dataclass
class FileEvent:
    path: Path
    kind: str  # "upsert" 或 "delete"
    sha256: Optional[str] = None


def is_ignored(path: Path) -> bool:
    """Syncthing 临时文件与自身状态文件不进入索引。"""
    if path.name in IGNORED_NAMES:
        return True
    if path.name.endswith(IGNORED_SUFFIXES):
        return True
    return False


def is_conflict(path: Path) -> bool:
    """Syncthing 双向同步冲突文件的命名形如 foo.sync-conflict-20261206-123456.md。"""
    return bool(CONFLICT_PATTERN.search(path.name))


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


class KnowledgeIndex:
    """最小 SQLite 索引：路径 → 内容哈希 + mtime + size，供增量比对与检索入口使用。"""

    def __init__(self, db_path: Path):
        self.db_path = db_path
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(db_path))
        self.conn.execute(
            "CREATE TABLE IF NOT EXISTS files ("
            " path TEXT PRIMARY KEY, sha256 TEXT NOT NULL,"
            " mtime REAL NOT NULL, size INTEGER NOT NULL)"
        )
        self.conn.commit()

    def close(self) -> None:
        self.conn.close()

    def upsert(self, root: Path, file: Path, digest: str, mtime: float, size: int) -> None:
        rel = str(file.relative_to(root))
        self.conn.execute(
            "INSERT INTO files(path, sha256, mtime, size) VALUES(?,?,?,?)"
            " ON CONFLICT(path) DO UPDATE SET sha256=excluded.sha256,"
            " mtime=excluded.mtime, size=excluded.size",
            (rel, digest, mtime, size),
        )

    def delete(self, root: Path, file: Path) -> None:
        rel = str(file.relative_to(root))
        self.conn.execute("DELETE FROM files WHERE path = ?", (rel,))

    def known(self) -> Dict[str, tuple]:
        rows = self.conn.execute("SELECT path, sha256, mtime, size FROM files").fetchall()
        return {row[0]: (row[1], row[2], row[3]) for row in rows}

    def commit(self) -> None:
        self.conn.commit()


def scan_markdown(root: Path) -> Iterable[Path]:
    for current, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in IGNORED_NAMES and not d.startswith(".")]
        for name in files:
            if not name.endswith(".md"):
                continue
            yield Path(current) / name


class KnowledgeWatcher:
    """轮询式监听器。poll_interval 秒扫描一次，事件按 debounce_seconds 合并。"""

    def __init__(
        self,
        watch_root: Path,
        state_dir: Path,
        *,
        poll_interval: float = 2.0,
        debounce_seconds: float = 2.0,
        conflict_log_name: str = DEFAULT_CONFLICT_LOG,
        clock: Callable[[], float] = time.monotonic,
    ):
        self.watch_root = watch_root
        self.state_dir = state_dir
        self.poll_interval = poll_interval
        self.debounce_seconds = debounce_seconds
        self.clock = clock
        self.db_path = state_dir / DEFAULT_DB_FILENAME
        self.conflict_log = state_dir / conflict_log_name
        self.index = KnowledgeIndex(self.db_path)
        self._last_event_time: Optional[float] = None
        self._pending: List[FileEvent] = []
        self._pending_conflicts: List[Path] = []
        self._stop_requested = False

    # --- 冷启动判定 ---
    def needs_rebuild(self) -> bool:
        """索引库文件不存在或为空表时，需要全量重建。"""
        if not self.db_path.exists() or self.db_path.stat().st_size == 0:
            return True
        row = self.index.conn.execute("SELECT COUNT(*) FROM files").fetchone()
        return row[0] == 0 and any(True for _ in scan_markdown(self.watch_root))

    def full_rebuild(self) -> int:
        """冷启动：清空索引后全量 upsert。返回处理的文件数。"""
        self.index.conn.execute("DELETE FROM files")
        count = 0
        now = time.time()
        for md in scan_markdown(self.watch_root):
            stat = md.stat()
            self.index.upsert(self.watch_root, md, sha256_of(md), stat.st_mtime, stat.st_size)
            count += 1
        self.index.commit()
        self._now_fixture = now
        return count

    def ensure_ready(self) -> Optional[int]:
        """启动入口：需要时执行冷启动重建。返回重建文件数或 None（已就绪）。"""
        if self.needs_rebuild():
            return self.full_rebuild()
        return None

    # --- 轮询 + debounce ---
    def poll_once(self) -> List[FileEvent]:
        """扫描一次目录，与索引比对，产出 upsert/delete 事件（未提交）。"""
        events: List[FileEvent] = []
        seen: set[str] = set()
        known = self.index.known()
        for md in scan_markdown(self.watch_root):
            rel = str(md.relative_to(self.watch_root))
            seen.add(rel)
            try:
                stat = md.stat()
            except FileNotFoundError:
                continue
            old = known.get(rel)
            if old and old[1] == stat.st_mtime and old[2] == stat.st_size:
                continue
            events.append(FileEvent(md, "upsert", sha256_of(md)))
        for rel in known:
            if rel not in seen:
                events.append(FileEvent(self.watch_root / rel, "delete"))
        return events

    def queue_events(self, events: Iterable[FileEvent]) -> None:
        if not events:
            return
        for event in events:
            self._pending.append(event)
        self._last_event_time = self.clock()

    def flush_due(self) -> int:
        """debounce 到期后把 pending 事件真正写入索引，返回处理的条数。"""
        if not self._pending:
            return 0
        if self._last_event_time is None:
            return 0
        if self.clock() - self._last_event_time < self.debounce_seconds:
            return 0
        applied = 0
        for event in self._pending:
            if event.kind == "upsert":
                try:
                    stat = event.path.stat()
                except FileNotFoundError:
                    continue
                digest = event.sha256 or sha256_of(event.path)
                self.index.upsert(self.watch_root, event.path, digest, stat.st_mtime, stat.st_size)
            else:
                try:
                    self.index.delete(self.watch_root, event.path)
                except ValueError:
                    continue
            applied += 1
        self.index.commit()
        self._pending.clear()
        return applied

    # --- 冲突文件 ---
    def record_conflict(self, path: Path, detected_at: Optional[str] = None) -> None:
        """把冲突文件记入 engine-state/sync-conflicts.jsonl；不改文件本身。"""
        try:
            digest = sha256_of(path)
        except FileNotFoundError:
            digest = None
        if detected_at is None:
            detected_at = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        entry = {
            "detected_at": detected_at,
            "path": str(path),
            "original_path": str(CONFLICT_PATTERN.sub("", str(path))),
            "sha256": digest,
        }
        self.state_dir.mkdir(parents=True, exist_ok=True)
        with self.conflict_log.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def poll_conflicts(self) -> List[Path]:
        """找出当前目录里的冲突文件并记录（幂等：重复记录无副作用，由调用方决定去重）。"""
        found: List[Path] = []
        for md in scan_markdown(self.watch_root):
            if is_conflict(md):
                found.append(md)
                self.record_conflict(md)
        return found

    # --- 主循环 ---
    def run_once(self) -> dict:
        """一次完整周期：先落库上一轮到期事件，再扫描本轮新事件，最后记录冲突。"""
        applied = self.flush_due()
        events = self.poll_once()
        if events:
            self.queue_events(events)
        conflicts = self.poll_conflicts()
        return {"events": len(events), "applied": applied, "conflicts": len(conflicts)}

    def request_stop(self) -> None:
        self._stop_requested = True

    def run_forever(self) -> None:
        """长期运行入口。Ctrl+C 或 request_stop() 优雅退出。"""
        self.ensure_ready()
        while not self._stop_requested:
            self.run_once()
            time.sleep(self.poll_interval)
        self.index.close()
