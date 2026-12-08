"""桌面线程与成果附件桥接测试。"""

from __future__ import annotations

import http.client
import json
from pathlib import Path
from urllib.parse import urlencode

from omnidesk_engine.web_gateway import PathConfig

from .conftest import launch, make_config


def _env(tmp_path: Path, fake):
    config_path = tmp_path / "app" / "config" / "gateway" / "gateway-config.json"
    config_path.parent.mkdir(parents=True)
    base = make_config(tmp_path)
    paths = PathConfig(
        workspace_roots=base.paths.workspace_roots,
        input_roots=base.paths.input_roots,
        result_root=base.paths.result_root,
        knowledge_root="",
        reject_symlinks=True,
    )
    config = make_config(tmp_path, path=str(config_path), paths=paths)
    harness = launch(config, fake)
    client = harness.client()
    assert client.login()[0] == 200
    return harness, client, tmp_path / "app"


def _thread(app_root: Path) -> dict:
    directory = app_root / "threads" / "_unassigned"
    directory.mkdir(parents=True, exist_ok=True)
    thread = {
        "version": 1,
        "id": "t1",
        "tag": "writing",
        "title": "党建报告",
        "messages": [
            {"id": "m1", "role": "user", "text": "写党建报告"},
            {"id": "m2", "role": "assistant", "text": "已完成初稿"},
        ],
        "createdAt": 1765000000000,
        "updatedAt": 1765000100000,
        "engineSessionId": None,
        "forkOrigin": None,
        "inflightTaskId": None,
        "preset": "plain",
        "projectPath": None,
    }
    (directory / "t1.json").write_text(json.dumps(thread, ensure_ascii=False), encoding="utf-8")
    return thread


def test_desktop_session_list_turns_and_category(tmp_path: Path, fake) -> None:
    harness, client, app_root = _env(tmp_path, fake)
    try:
        _thread(app_root)
        status, payload, _ = client.request("GET", "/api/sessions")
        assert status == 200
        groups = [g for g in payload["groups"] if g.get("workspace_token") == "desktop"]
        assert groups and groups[0]["sessions"][0]["engine_session_id"] == "desk-t1"
        assert groups[0]["sessions"][0]["category"] == "writing"
        assert groups[0]["sessions"][0]["title"] == "党建报告"

        status, turns, _ = client.request("GET", "/api/sessions/desk-t1/turns")
        assert status == 200
        assert [t["role"] for t in turns["turns"]] == ["user", "assistant"]
        assert turns["category"] == "writing"

        status, payload, _ = client.request("POST", "/api/sessions/desk-t1/category", {"category": "weekly"})
        assert status == 200 and payload["ok"]
        saved = json.loads((app_root / "threads" / "_unassigned" / "t1.json").read_text(encoding="utf-8"))
        assert saved["tag"] == "weekly"

        status, _payload, _ = client.request("POST", "/api/sessions/desk-t1/turns", {"task_id": "x", "role": "user", "text": "x"})
        assert status == 400
        status, payload, _ = client.request("POST", "/api/sessions/desk-t1/recover", {})
        assert status == 200 and payload["resume_status"] == "desktop"
    finally:
        harness.close()


def test_artifacts_and_exports_list_download(tmp_path: Path, fake) -> None:
    harness, client, app_root = _env(tmp_path, fake)
    try:
        artifacts = tmp_path / "workspace" / "artifacts"
        artifacts.mkdir(parents=True)
        (artifacts / "report.docx").write_bytes(b"docx")
        (artifacts / "run.sh").write_bytes(b"sh")
        exports = app_root / "exports" / "写作"
        exports.mkdir(parents=True)
        (exports / "draft.md").write_bytes(b"# draft")

        status, payload, _ = client.request("GET", "/api/files/list?scope=artifacts")
        assert status == 200
        assert [i["rel_path"] for i in payload["items"]] == ["report.docx"]
        status, payload, _ = client.request("GET", "/api/files/list?scope=exports")
        assert status == 200
        assert [i["rel_path"] for i in payload["items"]] == ["draft.md"]

        connection = http.client.HTTPConnection("127.0.0.1", harness.port, timeout=5)
        try:
            connection.request("GET", "/api/files/download?" + urlencode({"scope": "artifacts", "path": "report.docx"}),
                               headers={"Cookie": client.cookie or ""})
            response = connection.getresponse()
            assert response.status == 200
            assert response.read() == b"docx"
        finally:
            connection.close()

        status, _p, _h = client.request("GET", "/api/files/download?" + urlencode({"scope": "artifacts", "path": "run.sh"}))
        assert status == 403
        status, _p, _h = client.request("GET", "/api/files/download?" + urlencode({"scope": "artifacts", "path": "../x.docx"}))
        assert status in (400, 403)
    finally:
        harness.close()

