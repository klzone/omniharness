"""Gemini 审计（2026-12-05）修复回归测试。"""
from __future__ import annotations

import json
import os
import sys
import urllib.parse
from pathlib import Path

import pytest

from omnidesk_engine.web_gateway import ConfigError, load_config

from .conftest import launch, make_config
from .test_config import _example_data, REPO_ROOT


def _config_with_kb(tmp_path: Path, kb: Path):
    from omnidesk_engine.web_gateway import PathConfig
    base = make_config(tmp_path)
    return make_config(
        tmp_path,
        paths=PathConfig(
            workspace_roots=base.paths.workspace_roots,
            input_roots=base.paths.input_roots,
            result_root=base.paths.result_root,
            knowledge_root=str(kb),
        ),
    )


def test_sibling_prefix_traversal_blocked(tmp_path, fake) -> None:
    """P1-3：同前缀兄弟目录（vault-secret）不得穿越。"""
    root = tmp_path / "vault"
    root.mkdir()
    sibling = tmp_path / "vault-secret"
    sibling.mkdir()
    (sibling / "secret.md").write_text("机密", encoding="utf-8")
    harness = launch(_config_with_kb(tmp_path, root), fake)
    client = harness.client()
    try:
        client.login()
        status, _, _ = client.request(
            "GET", "/api/knowledge/" + urllib.parse.quote("../vault-secret/secret.md")
        )
        assert status in (400, 404)
    finally:
        harness.close()


def test_hidden_dirs_rejected_in_kb(tmp_path, fake) -> None:
    """P1-3：.trash/.history/.candidates 隐藏目录不得读取。"""
    root = tmp_path / "vault"
    trash = root / ".trash"
    trash.mkdir(parents=True)
    (trash / "deleted.md").write_text("回收站内容", encoding="utf-8")
    history = root / ".history"
    history.mkdir()
    (history / "old.md").write_text("历史快照", encoding="utf-8")
    harness = launch(_config_with_kb(tmp_path, root), fake)
    client = harness.client()
    try:
        client.login()
        for hidden in (".trash/deleted.md", ".history/old.md"):
            status, _, _ = client.request(
                "GET", "/api/knowledge/" + urllib.parse.quote(hidden)
            )
            assert status == 400, hidden
    finally:
        harness.close()


def test_kb_symlink_rejected(tmp_path, fake) -> None:
    """P1-3：库内 symlink 段拒绝访问。"""
    root = tmp_path / "vault"
    root.mkdir()
    outside = tmp_path / "outside.md"
    outside.write_text("外部内容", encoding="utf-8")
    link = root / "link.md"
    link.symlink_to(outside)
    harness = launch(_config_with_kb(tmp_path, root), fake)
    client = harness.client()
    try:
        client.login()
        status, _, _ = client.request("GET", "/api/knowledge/link.md")
        assert status == 400
    finally:
        harness.close()


def test_cookie_secure_guard(tmp_path) -> None:
    """关注点5：HTTPS 域名 + cookie_secure=false 拒绝启动。"""
    data = _example_data()
    data["auth"]["cookie_secure"] = False
    target = tmp_path / "gw.json"
    target.write_text(json.dumps(data), encoding="utf-8")
    os.chmod(target, 0o600)
    with pytest.raises(ConfigError, match="cookie_secure"):
        load_config(target)


def test_login_rate_limit_tightened(tmp_path, fake) -> None:
    """关注点3：login 单独限流 5 req/min。"""
    harness = launch(make_config(tmp_path), fake)
    client = harness.client()
    try:
        results = []
        for _ in range(8):
            status, _, _ = client.request(
                "POST", "/api/auth/login", {"token": "wrong"}, use_cookie=True, use_csrf=False
            )
            results.append(status)
        # 前 5 次 401（限流内），第 6 次起 429
        assert results[:5] == [401] * 5
        assert 429 in results[5:]
    finally:
        harness.close()


def test_worklog_list_structure(tmp_path, fake) -> None:
    """关注点4：list 返回统一 {records, broken}，无异构 _broken_count 对象混入。"""
    from omnidesk_engine.gateway_worklog import list_work_records
    work = tmp_path / "workspace"
    (work / "工作记录").mkdir(parents=True)
    data = list_work_records(str(work))
    assert data == {"records": [], "broken": 0}
