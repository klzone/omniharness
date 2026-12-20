"""首次对齐与目录变更保护的同步客户端测试。"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict

import pytest

from .test_sync_client import SyncEnvironment, _assert_ok, _fingerprint, _sha, _write


@pytest.fixture()
def sync_env(tmp_path: Path):
    env = SyncEnvironment(tmp_path)
    env.start()
    try:
        yield env
    finally:
        env.stop()


def test_align_preview_counts_and_roots(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "same.md", "same")
    _write(sync_env.mac_root / "only_mac.md", "mac")
    _write(sync_env.mac_root / "diff.md", "mac-version")
    _write(sync_env.win_root / "same.md", "same")
    _write(sync_env.win_root / "diff.md", "win-version")
    _write(sync_env.win_root / "only_win.md", "win")
    before = _fingerprint(sync_env.win_root)

    proc = sync_env.run("--align-preview", "--json")
    _assert_ok(proc)
    payload: Dict[str, Any] = json.loads(proc.stdout.strip().splitlines()[-1])
    assert payload["ok"] is True
    item = payload["scopes"][0]
    assert item["name"] == "knowledge"
    assert item["identical"] == 1
    assert item["mac_only"] == 1
    assert item["local_only"] == 1
    assert item["differ"] == 1
    assert item["mac_root"] == str(sync_env.mac_root)
    assert item["local_root"] == str(sync_env.win_root)
    assert _fingerprint(sync_env.win_root) == before
    assert not sync_env.state_file.exists()


def test_align_mac_backs_up_and_mirrors(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "same.md", "same")
    _write(sync_env.mac_root / "only_mac.md", "mac")
    _write(sync_env.mac_root / "diff.md", "mac-version")
    _write(sync_env.win_root / "same.md", "same")
    _write(sync_env.win_root / "diff.md", "win-version")
    _write(sync_env.win_root / "only_win.md", "win")
    progress_file = sync_env.tmp_path / "progress.json"

    proc = sync_env.run("--align-mac", "--progress-file", str(progress_file))
    _assert_ok(proc)
    assert "批量下载不可用" not in proc.stdout
    assert (sync_env.win_root / "same.md").read_text(encoding="utf-8") == "same"
    assert (sync_env.win_root / "only_mac.md").read_text(encoding="utf-8") == "mac"
    assert (sync_env.win_root / "diff.md").read_text(encoding="utf-8") == "mac-version"
    assert not (sync_env.win_root / "only_win.md").exists()

    state = sync_env.state()
    assert state["last_sync"] > 0
    assert state["roots"]["knowledge"] == str(sync_env.win_root)
    assert state["snapshots"]["knowledge"]["only_mac.md"]["sha256"] == _sha(
        sync_env.mac_root / "only_mac.md"
    )
    backups = list(sync_env.state_file.parent.glob("first-align-backup-*"))
    assert len(backups) == 1
    assert (backups[0] / "knowledge" / "only_win.md").read_text(encoding="utf-8") == "win"
    assert (backups[0] / "knowledge" / "diff.md").read_text(encoding="utf-8") == "win-version"

    progress = json.loads(progress_file.read_text(encoding="utf-8"))
    assert progress["phase"] == "done"
    assert progress["completed"] == progress["total"] == 3
    assert progress["pulled"] == 2
    assert progress["backed_up"] == 2
    assert progress["deleted"] == 1


def test_changed_root_blocks_incremental_sync(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "keep.md", "keep")
    _assert_ok(sync_env.run("--once"))
    assert (sync_env.win_root / "keep.md").exists()

    moved = sync_env.tmp_path / "win-moved"
    os.rename(sync_env.win_root, moved)
    new_root = sync_env.tmp_path / "win-new"
    new_root.mkdir()
    config = json.loads(sync_env.client_config.read_text(encoding="utf-8"))
    config["scopes"]["knowledge"] = str(new_root)
    sync_env.client_config.write_text(json.dumps(config), encoding="utf-8")

    proc = sync_env.run("--once")
    assert proc.returncode == 1
    assert "本地目录已变更" in proc.stdout
    assert (sync_env.mac_root / "keep.md").exists()
    assert not (sync_env.mac_root / ".trash").exists()


def test_normal_sync_writes_progress(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "a.md", "a")
    progress_file = sync_env.tmp_path / "normal-progress.json"
    proc = sync_env.run("--once", "--progress-file", str(progress_file))
    _assert_ok(proc)
    progress = json.loads(progress_file.read_text(encoding="utf-8"))
    assert progress["phase"] == "done"
    assert progress["total"] == 1
    assert progress["completed"] == 1
    assert progress["pulled"] == 1
