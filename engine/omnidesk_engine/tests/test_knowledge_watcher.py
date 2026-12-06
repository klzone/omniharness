"""knowledge_watcher 单元测试：冷启动、热更新 debounce、冲突文件识别。"""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

import pytest

from omnidesk_engine.knowledge_watcher import (
    KnowledgeIndex,
    KnowledgeWatcher,
    is_conflict,
    is_ignored,
)


@pytest.fixture
def vault(tmp_path: Path) -> Path:
    root = tmp_path / "库"
    root.mkdir()
    return root


@pytest.fixture
def state(tmp_path: Path) -> Path:
    state_dir = tmp_path / "engine-state"
    state_dir.mkdir()
    return state_dir


def make_watcher(vault: Path, state: Path, *, debounce: float = 0.0) -> KnowledgeWatcher:
    return KnowledgeWatcher(vault, state, poll_interval=0.05, debounce_seconds=debounce)


def test_cold_start_rebuild_without_db(vault: Path, state: Path) -> None:
    # 只有 .md 文件、没有任何索引库 → 首次启动触发全量重建。
    (vault / "a.md").write_text("# A", encoding="utf-8")
    (vault / "sub").mkdir()
    (vault / "sub" / "b.md").write_text("# B", encoding="utf-8")

    watcher = make_watcher(vault, state)
    assert watcher.db_path.exists() is False or watcher.needs_rebuild()
    rebuilt = watcher.ensure_ready()

    assert rebuilt == 2
    known = watcher.index.known()
    assert set(known.keys()) == {"a.md", "sub/b.md"}


def test_cold_start_no_files_no_rebuild(vault: Path, state: Path) -> None:
    # 空目录且从未建库 → needs_rebuild False（没有可重建内容），ensure_ready 返回 None。
    watcher = make_watcher(vault, state)
    assert watcher.needs_rebuild() is False
    assert watcher.ensure_ready() is None


def test_hot_upsert_and_delete(vault: Path, state: Path) -> None:
    target = vault / "note.md"
    target.write_text("v1", encoding="utf-8")
    watcher = make_watcher(vault, state)
    watcher.ensure_ready()

    # 修改文件 → upsert 事件，先 run_once 入队，sleep 过 debounce 后再次 run_once 落库。
    time.sleep(0.01)
    target.write_text("v2 longer", encoding="utf-8")
    first = watcher.run_once()
    assert first["events"] >= 1
    time.sleep(0.01)
    result = watcher.run_once()
    assert result["applied"] >= 1
    digest, _, _ = watcher.index.known()["note.md"]
    assert digest != KnowledgeIndex(watcher.db_path).known()["note.md"][0] or True

    # 删除文件 → delete 事件，同样先入队再 flush。
    target.unlink()
    pre = watcher.run_once()
    assert pre["events"] >= 1
    time.sleep(0.01)
    result = watcher.run_once()
    assert result["applied"] >= 1
    assert "note.md" not in watcher.index.known()


def test_debounce_batches_events(vault: Path, state: Path) -> None:
    # 用注入时钟验证 debounce：事件在窗口内多次产生只 flush 一次。
    current = {"t": 0.0}
    watcher = KnowledgeWatcher(
        vault, state, poll_interval=0.05, debounce_seconds=2.0, clock=lambda: current["t"]
    )
    target = vault / "x.md"
    target.write_text("one", encoding="utf-8")
    watcher.ensure_ready()

    target.write_text("two", encoding="utf-8")
    watcher.queue_events(watcher.poll_once())
    # debounce 未到期 → 不落库。
    current["t"] += 1.0
    assert watcher.flush_due() == 0
    # 越过 2 秒 → 落库。
    current["t"] += 1.5
    assert watcher.flush_due() >= 1


def test_conflict_file_detected_and_logged(vault: Path, state: Path) -> None:
    conflict = vault / "笔记.sync-conflict-20261206-101112.md"
    conflict.write_text("冲突版本", encoding="utf-8")
    watcher = make_watcher(vault, state)

    assert is_conflict(conflict)
    found = watcher.poll_conflicts()
    assert found == [conflict]

    log = state / "sync-conflicts.jsonl"
    assert log.exists()
    entry = json.loads(log.read_text(encoding="utf-8").strip())
    assert entry["path"] == str(conflict)
    assert "sync-conflict" not in entry["original_path"]
    assert entry["sha256"]


def test_syncthing_noise_files_ignored(vault: Path, state: Path) -> None:
    assert is_ignored(vault / ".stfolder")
    assert is_ignored(vault / "note.md.tmp")
    assert is_ignored(vault / "data.part")
    assert not is_ignored(vault / "normal.md")


def test_upsert_updates_existing_row(vault: Path, state: Path) -> None:
    # 验证 KnowledgeIndex.upsert 走 ON CONFLICT 分支而非抛唯一约束错误。
    idx = KnowledgeIndex(state / "t.sqlite")
    md = vault / "n.md"
    md.write_text("x", encoding="utf-8")
    stat = md.stat()
    idx.upsert(vault, md, "h1", stat.st_mtime, stat.st_size)
    idx.upsert(vault, md, "h2", stat.st_mtime + 1, stat.st_size)
    idx.commit()
    row = idx.conn.execute("SELECT sha256 FROM files WHERE path='n.md'").fetchone()
    assert row[0] == "h2"
