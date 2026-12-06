"""M4 Windows 同步客户端端到端测试。

每个用例都将 Gateway 的最新内容作为「Mac 侧」，把客户端同步域作为
「Windows 侧」，通过真实子进程调用 scripts/omnidesk_sync.py 验证：
三方增量、离线不改盘、冲突保留、双向软删、忽略清单与 dry-run。
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, Tuple, Union

import pytest

from omnidesk_engine.web_gateway import PathConfig

from .conftest import FakeAdapter, REPO_ROOT, launch, make_config


CLIENT_SCRIPT = REPO_ROOT / "scripts" / "omnidesk_sync.py"


def _sha(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _write(path: Path, content: Union[str, bytes]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, str):
        path.write_text(content, encoding="utf-8")
    else:
        path.write_bytes(content)
    return path


def _assert_ok(proc: subprocess.CompletedProcess) -> None:
    assert proc.returncode == 0, "stdout:\n" + proc.stdout + "\nstderr:\n" + proc.stderr


def _fingerprint(root: Path) -> Dict[str, Tuple[str, int, int]]:
    result: Dict[str, Tuple[str, int, int]] = {}
    for path in root.rglob("*"):
        if path.is_file() and not path.is_symlink():
            info = path.stat()
            result[path.relative_to(root).as_posix()] = (
                _sha(path),
                int(info.st_mtime_ns),
                int(info.st_size),
            )
    return result


class SyncEnvironment:
    def __init__(self, tmp_path: Path) -> None:
        self.tmp_path = tmp_path
        self.mac_root = tmp_path / "mac" / "knowledge"
        self.win_root = tmp_path / "win" / "knowledge"
        self.state_file = tmp_path / "win" / "sync-state.json"
        self.client_config = tmp_path / "win" / "sync-config.json"
        self.mac_root.mkdir(parents=True, exist_ok=True)
        self.win_root.mkdir(parents=True, exist_ok=True)
        paths = PathConfig(
            workspace_roots=(str(tmp_path / "workspace"),),
            input_roots=(str(tmp_path / "inputs"), str(tmp_path / "workspace")),
            result_root=str(tmp_path / "engine-state" / "results"),
            knowledge_root=str(self.mac_root),
            writing_root=str(tmp_path / "mac" / "writing"),
            materials_root=str(tmp_path / "mac" / "materials"),
            reject_symlinks=True,
        )
        self.config = make_config(tmp_path, paths=paths)
        self.harness: Any = None

    def start(self) -> None:
        self.harness = launch(self.config, FakeAdapter())
        payload = {
            "server_url": "http://127.0.0.1:" + str(self.harness.port),
            "bearer_token": self.config.token,
            "scopes": {"knowledge": str(self.win_root)},
            "state_file": str(self.state_file),
            "interval_seconds": 1800,
        }
        self.client_config.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    def stop(self) -> None:
        if self.harness is not None:
            self.harness.close()
            self.harness = None

    def run(self, *flags: str) -> subprocess.CompletedProcess:
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        return subprocess.run(
            [sys.executable, str(CLIENT_SCRIPT), "--config", str(self.client_config), *flags],
            cwd=str(self.tmp_path),
            capture_output=True,
            text=True,
            timeout=90,
            env=env,
        )

    def state(self) -> Dict[str, Any]:
        return json.loads(self.state_file.read_text(encoding="utf-8"))


@pytest.fixture()
def sync_env(tmp_path: Path):
    env = SyncEnvironment(tmp_path)
    env.start()
    try:
        yield env
    finally:
        env.stop()


def test_initial_full_pull(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "a.md", "# A\n")
    _write(sync_env.mac_root / "sub" / "b.md", "# B\n")
    _write(sync_env.mac_root / "raw.txt", b"\x00\x01binary")

    proc = sync_env.run("--once")
    _assert_ok(proc)
    assert "拉取 3" in proc.stdout
    assert (sync_env.win_root / "a.md").read_text(encoding="utf-8") == "# A\n"
    assert (sync_env.win_root / "sub" / "b.md").read_text(encoding="utf-8") == "# B\n"
    assert (sync_env.win_root / "raw.txt").read_bytes() == b"\x00\x01binary"

    state = sync_env.state()
    snapshot = state["snapshots"]["knowledge"]
    assert set(snapshot) == {"a.md", "sub/b.md", "raw.txt"}
    assert snapshot["a.md"]["sha256"] == _sha(sync_env.mac_root / "a.md")
    assert snapshot["raw.txt"]["sha256"] == _sha(sync_env.mac_root / "raw.txt")


def test_offline_does_not_touch_local(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "remote.md", "remote")
    _assert_ok(sync_env.run("--once"))

    local_new = _write(sync_env.win_root / "local-new.md", "offline add")
    state_before = sync_env.state_file.read_bytes()
    remote_before = (sync_env.win_root / "remote.md").read_bytes()
    local_new_before = local_new.read_bytes()

    sync_env.stop()
    proc = sync_env.run("--once")
    assert proc.returncode == 2
    assert "offline_skipped" in proc.stdout
    assert sync_env.state_file.read_bytes() == state_before
    assert (sync_env.win_root / "remote.md").read_bytes() == remote_before
    assert (sync_env.win_root / "local-new.md").read_bytes() == local_new_before

    sync_env.start()
    _assert_ok(sync_env.run("--once"))
    assert (sync_env.mac_root / "local-new.md").read_text(encoding="utf-8") == "offline add"


def test_pull_remote_change(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "note.md", "v1")
    _assert_ok(sync_env.run("--once"))

    _write(sync_env.mac_root / "note.md", "v2")
    _assert_ok(sync_env.run("--once"))
    assert (sync_env.win_root / "note.md").read_text(encoding="utf-8") == "v2"
    assert sync_env.state()["snapshots"]["knowledge"]["note.md"]["sha256"] == _sha(
        sync_env.mac_root / "note.md"
    )


def test_conflict_preserves_both(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "doc.md", "base")
    _assert_ok(sync_env.run("--once"))
    assert (sync_env.win_root / "doc.md").read_text(encoding="utf-8") == "base"

    local_version = "windows edit"
    remote_version = "mac edit"
    _write(sync_env.win_root / "doc.md", local_version)
    _write(sync_env.mac_root / "doc.md", remote_version)

    proc = sync_env.run("--once")
    _assert_ok(proc)
    assert (sync_env.win_root / "doc.md").read_text(encoding="utf-8") == remote_version
    copies = list(sync_env.win_root.glob("doc.win-conflict-*.md"))
    assert len(copies) == 1
    assert copies[0].read_text(encoding="utf-8") == local_version
    assert (sync_env.mac_root / "doc.md").read_text(encoding="utf-8") == remote_version

    conflicts = sync_env.state()["conflicts"]
    assert conflicts[-1]["scope"] == "knowledge"
    assert conflicts[-1]["rel_path"] == "doc.md"


def test_delete_propagates(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "dead.md", "dead bytes")
    _assert_ok(sync_env.run("--once"))
    assert (sync_env.win_root / "dead.md").exists()

    removed_local = sync_env.tmp_path / "win-removed.md"
    os.rename(sync_env.win_root / "dead.md", removed_local)
    _assert_ok(sync_env.run("--once"))
    assert not (sync_env.mac_root / "dead.md").exists()
    mac_trash = list((sync_env.mac_root / ".trash").iterdir())
    assert len(mac_trash) == 1
    assert mac_trash[0].read_text(encoding="utf-8") == "dead bytes"

    _write(sync_env.mac_root / "gone.md", "mac deleted")
    _assert_ok(sync_env.run("--once"))
    assert (sync_env.win_root / "gone.md").exists()

    os.rename(sync_env.mac_root / "gone.md", sync_env.tmp_path / "mac-removed.md")
    _assert_ok(sync_env.run("--once"))
    assert not (sync_env.win_root / "gone.md").exists()
    win_trash = list((sync_env.win_root / ".trash").iterdir())
    assert len(win_trash) == 1
    assert win_trash[0].read_text(encoding="utf-8") == "mac deleted"


def test_ignored_files_never_sync(sync_env: SyncEnvironment) -> None:
    _write(sync_env.win_root / "note.sqlite", b"database")
    _write(sync_env.win_root / ".hidden.md", b"hidden")
    _write(sync_env.win_root / "sub" / ".DS_Store", b"finder")
    _write(sync_env.win_root / "real.md", "real")

    _assert_ok(sync_env.run("--once"))

    assert (sync_env.mac_root / "real.md").read_text(encoding="utf-8") == "real"
    for rel_path in ("note.sqlite", ".hidden.md", "sub/.DS_Store"):
        assert not (sync_env.mac_root / rel_path).exists()


def test_dry_run_no_writes(sync_env: SyncEnvironment) -> None:
    _write(sync_env.mac_root / "note.md", "v1")
    _assert_ok(sync_env.run("--once"))

    _write(sync_env.mac_root / "note.md", "v2")
    _write(sync_env.win_root / "local-only.md", "new local")

    state_before = sync_env.state_file.read_bytes()
    win_before = _fingerprint(sync_env.win_root)
    mac_before = _fingerprint(sync_env.mac_root)

    proc = sync_env.run("--dry-run")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "[plan]" in proc.stdout
    assert "pull knowledge note.md" in proc.stdout
    assert "push knowledge local-only.md" in proc.stdout
    assert sync_env.state_file.read_bytes() == state_before
    assert _fingerprint(sync_env.win_root) == win_before
    assert _fingerprint(sync_env.mac_root) == mac_before
