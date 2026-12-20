"""阅读数据（跳过 RSS、合并进度/时长）与成果最终文件过滤的同步测试。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, Tuple

import pytest

from omnidesk_engine.web_gateway import PathConfig

from .conftest import FakeAdapter, REPO_ROOT, launch, make_config

CLIENT_SCRIPT = REPO_ROOT / "scripts" / "omnidesk_sync.py"


def _write(path: Path, content: Any) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, str):
        path.write_text(content, encoding="utf-8")
    elif isinstance(content, bytes):
        path.write_bytes(content)
    else:
        path.write_text(json.dumps(content, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def _assert_ok(proc: subprocess.CompletedProcess) -> None:
    assert proc.returncode == 0, "stdout:\n" + proc.stdout + "\nstderr:\n" + proc.stderr


class FourScopeEnvironment:
    def __init__(self, tmp_path: Path) -> None:
        self.tmp_path = tmp_path
        self.mac = tmp_path / "mac"
        self.win = tmp_path / "win"
        self.mac_work = self.mac / "work"
        self.mac_reading = self.mac / "reading"
        self.mac_artifacts = self.mac / "workspace" / "artifacts"
        self.mac_library = self.mac / "库"
        self.mac_kb = self.mac_library / "知识库"
        for path in (
            self.mac_work,
            self.mac_reading,
            self.mac_artifacts,
            self.mac_kb,
            self.win,
        ):
            path.mkdir(parents=True, exist_ok=True)
        paths = PathConfig(
            workspace_roots=(str(self.mac_work),),
            input_roots=(str(self.mac_work),),
            result_root=str(tmp_path / "engine-state" / "results"),
            knowledge_root=str(self.mac_kb),
            reject_symlinks=True,
        )
        self.config = make_config(tmp_path, paths=paths)
        self.harness: Any = None
        self.state_file = self.win / "app" / "sync" / "state.json"
        self.client_config = self.win / "app" / "sync" / "sync.json"

    def start(self) -> None:
        self.harness = launch(self.config, FakeAdapter())
        self.client_config.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "server_url": "http://127.0.0.1:" + str(self.harness.port),
            "bearer_token": self.config.token,
            "scopes": {
                "artifacts": str(self.win / "workspace" / "artifacts"),
                "library": str(self.win / "库"),
                "reading": str(self.win / "reading"),
                "work": str(self.win / "work"),
            },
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


@pytest.fixture()
def env(tmp_path: Path):
    item = FourScopeEnvironment(tmp_path)
    item.start()
    try:
        yield item
    finally:
        item.stop()


def _seed_reading(env: FourScopeEnvironment) -> None:
    _write(env.mac_reading / "books" / "bk_1.json", {"book_id": "bk_1", "title": "Mac Book"})
    _write(env.mac_reading / "meta" / "bk_1.json", {"book_id": "bk_1", "source_format": "local"})
    _write(env.mac_reading / "notes" / "bk_1" / "note.md", "mac note")
    _write(env.mac_reading / "rss" / "subscriptions.json", {"schema": "omnidesk.rss.v1", "mac": True})
    _write(env.mac_reading / "rss" / "articles" / "rss-a.json", {"book_id": "rss-a", "read": True})
    _write(env.mac_reading / "books" / "rss-a.json", {"book_id": "rss-a", "body": "mac article"})
    _write(env.mac_reading / "meta" / "rss-a.json", {"book_id": "rss-a"})
    _write(env.mac_reading / "exports" / "bk_1-out.md", "mac export")
    _write(
        env.mac_reading / "progress" / "bk_1.json",
        {
            "percent": 0.6,
            "updated_at": "2026-12-19T10:00:00Z",
            "daily_seconds": {"2026-12-19": 120},
        },
    )
    _write(
        env.mac_reading / "progress" / "rss-a.json",
        {
            "percent": 0.3,
            "updated_at": "2026-12-18T10:00:00Z",
            "daily_seconds": {"2026-12-18": 60},
        },
    )
    _write(env.win / "reading" / "books" / "bk_1.json", {"book_id": "bk_1", "title": "Win Book"})
    _write(env.win / "reading" / "rss" / "subscriptions.json", {"schema": "omnidesk.rss.v1", "win": True})
    _write(env.win / "reading" / "rss" / "articles" / "rss-a.json", {"book_id": "rss-a", "read": False})
    _write(env.win / "reading" / "books" / "rss-a.json", {"book_id": "rss-a", "body": "win article"})
    _write(
        env.win / "reading" / "progress" / "bk_1.json",
        {
            "percent": 0.4,
            "updated_at": "2026-12-20T09:00:00Z",
            "daily_seconds": {"2026-12-19": 30, "2026-12-20": 45},
        },
    )
    _write(
        env.win / "reading" / "progress" / "rss-a.json",
        {
            "percent": 0.2,
            "updated_at": "2026-12-18T09:00:00Z",
            "daily_seconds": {"2026-12-18": 20, "2026-12-20": 10},
        },
    )


def test_reading_skips_rss_and_accumulates_progress(env: FourScopeEnvironment) -> None:
    _seed_reading(env)
    preview_proc = env.run("--align-preview", "--json")
    _assert_ok(preview_proc)
    payload: Dict[str, Any] = json.loads(preview_proc.stdout.strip().splitlines()[-1])
    reading = next(item for item in payload["scopes"] if item["name"] == "reading")
    assert reading["mac_files"] == 3
    assert reading["local_files"] == 1
    assert reading["differ"] == 1
    assert reading["mac_only"] == 2
    assert reading["progress_files"] == 2

    align_proc = env.run("--align-mac")
    _assert_ok(align_proc)
    assert "批量下载不可用" not in align_proc.stdout
    assert json.loads((env.win / "reading" / "books" / "bk_1.json").read_text(encoding="utf-8")) == {
        "book_id": "bk_1",
        "title": "Mac Book",
    }
    assert json.loads((env.win / "reading" / "rss" / "articles" / "rss-a.json").read_text(encoding="utf-8"))["read"] is False
    assert json.loads((env.win / "reading" / "rss" / "subscriptions.json").read_text(encoding="utf-8"))["win"] is True
    assert json.loads((env.mac_reading / "rss" / "subscriptions.json").read_text(encoding="utf-8"))["mac"] is True
    assert (env.win / "reading" / "notes" / "bk_1" / "note.md").read_text(encoding="utf-8") == "mac note"
    assert not (env.win / "reading" / "exports" / "bk_1-out.md").exists()

    local_progress = json.loads((env.win / "reading" / "progress" / "bk_1.json").read_text(encoding="utf-8"))
    assert local_progress["daily_seconds"] == {"2026-12-19": 150, "2026-12-20": 45}
    assert local_progress["percent"] == 0.4
    assert local_progress["updated_at"] == "2026-12-20T09:00:00Z"
    remote_progress = json.loads((env.mac_reading / "progress" / "bk_1.json").read_text(encoding="utf-8"))
    assert remote_progress["daily_seconds"] == local_progress["daily_seconds"]

    rss_progress = json.loads((env.win / "reading" / "progress" / "rss-a.json").read_text(encoding="utf-8"))
    assert rss_progress["daily_seconds"] == {"2026-12-18": 80, "2026-12-20": 10}
    assert rss_progress["percent"] == 0.3
    assert rss_progress["updated_at"] == "2026-12-18T10:00:00Z"
    remote_rss_progress = json.loads((env.mac_reading / "progress" / "rss-a.json").read_text(encoding="utf-8"))
    assert remote_rss_progress["daily_seconds"] == rss_progress["daily_seconds"]

    _assert_ok(env.run("--once"))
    assert json.loads((env.win / "reading" / "progress" / "bk_1.json").read_text(encoding="utf-8"))["daily_seconds"] == {
        "2026-12-19": 150,
        "2026-12-20": 45,
    }
    assert json.loads((env.mac_reading / "progress" / "bk_1.json").read_text(encoding="utf-8"))["daily_seconds"] == {
        "2026-12-19": 150,
        "2026-12-20": 45,
    }

    # 两端各自继续阅读：增量按基线累加，取较新的进度时间。
    _write(
        env.mac_reading / "progress" / "bk_1.json",
        {
            "percent": 0.7,
            "updated_at": "2026-12-21T12:30:00Z",
            "daily_seconds": {"2026-12-19": 150, "2026-12-20": 45, "2026-12-21": 60},
        },
    )
    _write(
        env.win / "reading" / "progress" / "bk_1.json",
        {
            "percent": 0.5,
            "updated_at": "2026-12-21T12:00:00Z",
            "daily_seconds": {"2026-12-19": 150, "2026-12-20": 45, "2026-12-21": 20},
        },
    )
    _assert_ok(env.run("--once"))
    for progress_path in (
        env.win / "reading" / "progress" / "bk_1.json",
        env.mac_reading / "progress" / "bk_1.json",
    ):
        merged = json.loads(progress_path.read_text(encoding="utf-8"))
        assert merged["daily_seconds"] == {
            "2026-12-19": 150,
            "2026-12-20": 45,
            "2026-12-21": 80,
        }
        assert merged["percent"] == 0.7
        assert merged["updated_at"] == "2026-12-21T12:30:00Z"


def test_artifacts_only_sync_final_deliverables(env: FourScopeEnvironment) -> None:
    _write(env.mac_artifacts / "report.docx", "docx")
    _write(env.mac_artifacts / "notes.md", "md")
    _write(env.mac_artifacts / "deck.pptx", "pptx")
    _write(env.mac_artifacts / "final.pdf", "pdf")
    _write(env.mac_artifacts / "docs" / "chart.png", b"\x89PNG")
    _write(env.mac_artifacts / "data.csv", "csv")
    _write(env.mac_artifacts / "build.py", "print('build')")
    _write(env.mac_artifacts / "fonts" / "foo.ttf", b"font")
    _write(env.mac_artifacts / "anysearch-skill-src" / "README.md", "readme")
    _write(env.mac_artifacts / "diag" / "steps.csv", "csv")
    _write(env.mac_artifacts / "staging" / "kb" / "a.md", "staging")
    _write(env.win / "workspace" / "artifacts" / "build.py", "print('win')")

    preview_proc = env.run("--align-preview", "--json")
    _assert_ok(preview_proc)
    payload: Dict[str, Any] = json.loads(preview_proc.stdout.strip().splitlines()[-1])
    artifacts = next(item for item in payload["scopes"] if item["name"] == "artifacts")
    assert artifacts["mac_files"] == 5
    assert artifacts["local_files"] == 0
    assert artifacts["mac_only"] == 5

    _assert_ok(env.run("--align-mac"))
    for rel in ("report.docx", "notes.md", "deck.pptx", "final.pdf", "docs/chart.png"):
        assert (env.win / "workspace" / "artifacts" / rel).exists()
    assert (env.win / "workspace" / "artifacts" / "build.py").read_text(encoding="utf-8") == "print('win')"
    for rel in ("data.csv", "fonts/foo.ttf", "anysearch-skill-src/README.md", "diag/steps.csv", "staging/kb/a.md"):
        assert not (env.win / "workspace" / "artifacts" / rel).exists()


def test_server_filters_temp_backups_office_locks_and_writing_versions(env: FourScopeEnvironment) -> None:
    from omnidesk_engine.gateway_sync import build_manifest

    # work 域：正文.md / manifest.json 同步，versions/* 与临时/备份文件被服务端和客户端过滤
    _write(env.mac_work / "写作" / "w-1" / "正文.md", "hello body")
    _write(env.mac_work / "写作" / "w-1" / "manifest.json", {"current_version": 1})
    _write(env.mac_work / "写作" / "w-1" / "versions" / "v1_init.md", "old snapshot")
    _write(env.mac_work / "复盘" / "weekly" / "2026-12.md.bak-12345", "backup")
    _write(env.mac_work / "任务" / "t-1.md.tmp-999", "tmp")
    _write(env.mac_artifacts / "~$报告.docx", "lock")
    _write(env.mac_artifacts / "报告.docx", "real")

    work_rels = {item["rel_path"] for item in build_manifest(env.mac_work, "work")}
    assert work_rels == {"写作/w-1/manifest.json", "写作/w-1/正文.md"}

    art_rels = {item["rel_path"] for item in build_manifest(env.mac_artifacts, "artifacts")}
    assert art_rels == {"报告.docx"}

    _assert_ok(env.run("--once"))
    assert (env.win / "work" / "写作" / "w-1" / "正文.md").read_text(encoding="utf-8") == "hello body"
    assert (env.win / "work" / "写作" / "w-1" / "manifest.json").exists()
    assert not (env.win / "work" / "写作" / "w-1" / "versions" / "v1_init.md").exists()
    assert not (env.win / "work" / "复盘" / "weekly" / "2026-12.md.bak-12345").exists()
    assert not (env.win / "work" / "任务" / "t-1.md.tmp-999").exists()
    assert not (env.win / "workspace" / "artifacts" / "~$报告.docx").exists()
    assert (env.win / "workspace" / "artifacts" / "报告.docx").exists()


def test_hash_cache_hits_and_invalidates_on_change(tmp_path: Path) -> None:
    import importlib.util
    from omnidesk_engine.gateway_sync import build_manifest

    spec = importlib.util.spec_from_file_location("omnidesk_sync", str(CLIENT_SCRIPT))
    assert spec and spec.loader
    sync_mod = importlib.util.module_from_spec(spec)
    sys.modules["omnidesk_sync"] = sync_mod
    spec.loader.exec_module(sync_mod)

    target = _write(tmp_path / "doc.md", "v1")
    first = build_manifest(tmp_path, "work")
    assert len(first) == 1

    # 客户端 snapshot 命中时不重算 SHA256
    snap = {"doc.md": dict(first[0])}
    local1 = sync_mod.scan_local(tmp_path, scope="work", snapshot=snap)
    assert local1["doc.md"]["sha256"] == first[0]["sha256"]

    # 修改内容后（size 变化），缓存失效
    target.write_text("v2-longer", encoding="utf-8")
    second = build_manifest(tmp_path, "work")
    local2 = sync_mod.scan_local(tmp_path, scope="work", snapshot=snap)
    assert local2["doc.md"]["sha256"] == second[0]["sha256"]
    assert local2["doc.md"]["sha256"] != first[0]["sha256"]
