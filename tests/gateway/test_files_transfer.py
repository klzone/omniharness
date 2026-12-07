"""M5 文件传输 API 测试：列表、上传去重、类型/大小限制与下载字节。"""

from __future__ import annotations

import base64
import hashlib
import http.client
from pathlib import Path
from urllib.parse import urlencode

import pytest

from omnidesk_engine import web_gateway
from omnidesk_engine.web_gateway import PathConfig

from .conftest import launch, make_config


@pytest.fixture()
def files_env(tmp_path: Path, fake):
    base = make_config(tmp_path)
    paths = PathConfig(
        workspace_roots=base.paths.workspace_roots,
        input_roots=base.paths.input_roots,
        result_root=base.paths.result_root,
        knowledge_root=str(tmp_path / "kb"),
        writing_root=str(tmp_path / "writing"),
        materials_root=str(tmp_path / "materials"),
        reject_symlinks=True,
    )
    config = make_config(tmp_path, paths=paths)
    harness = launch(config, fake)
    client = harness.client()
    status, _payload, _headers = client.login()
    assert status == 200
    try:
        yield harness, client
    finally:
        harness.close()


def _upload(client, filename: str, data: bytes):
    return client.request(
        "POST",
        "/api/files/upload",
        {
            "filename": filename,
            "content_b64": base64.b64encode(data).decode("ascii"),
        },
    )


def _raw(harness, client, path: str) -> tuple[int, bytes, dict[str, str]]:
    connection = http.client.HTTPConnection("127.0.0.1", harness.port, timeout=10.0)
    try:
        connection.request("GET", path, headers={"Accept": "*/*", "Cookie": client.cookie or ""})
        response = connection.getresponse()
        raw = response.read()
        return response.status, raw, {key.lower(): value for key, value in response.getheaders()}
    finally:
        connection.close()


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def test_list_materials_writing(files_env, tmp_path: Path) -> None:
    harness, client = files_env
    status, payload, _headers = client.request("GET", "/api/files/list?scope=materials")
    assert status == 200
    assert payload == {"items": []}

    materials = tmp_path / "materials"
    materials.mkdir()
    (materials / "a.md").write_bytes(b"material")
    sub = materials / "sub"
    sub.mkdir()
    (sub / "b.txt").write_bytes(b"nested")
    (materials / ".hidden").write_bytes(b"ignored")
    writing = tmp_path / "writing"
    writing.mkdir()
    (writing / "note.md").write_bytes(b"writing")

    status, payload, _headers = client.request("GET", "/api/files/list?scope=materials")
    assert status == 200
    assert [item["rel_path"] for item in payload["items"]] == ["a.md", "sub/b.txt"]
    assert payload["items"][0]["size"] == len(b"material")

    status, payload, _headers = client.request("GET", "/api/files/list?scope=writing")
    assert status == 200
    assert [item["rel_path"] for item in payload["items"]] == ["note.md"]

    status, payload, _headers = client.request("GET", "/api/files/list?scope=knowledge")
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"


def test_upload_and_list(files_env, tmp_path: Path) -> None:
    harness, client = files_env
    status, payload, _headers = _upload(client, "a.md", b"# first")
    assert status == 200
    assert payload["ok"] is True
    assert payload["rel_path"] == "a.md"
    assert payload["size"] == 7
    assert (tmp_path / "materials" / "a.md").read_bytes() == b"# first"

    status, payload, _headers = client.request("GET", "/api/files/list?scope=materials")
    assert status == 200
    assert [item["rel_path"] for item in payload["items"]] == ["a.md"]

    status, payload, _headers = _upload(client, "a.md", b"# second")
    assert status == 200
    assert payload["rel_path"] == "a-1.md"
    assert (tmp_path / "materials" / "a-1.md").read_bytes() == b"# second"
    assert (tmp_path / "materials" / "a.md").read_bytes() == b"# first"


def test_upload_rejects_executable(files_env) -> None:
    harness, client = files_env
    names = ["a.sh", "b.bat", "c.exe", "d.command", "e.app", "F.SH", "G.Bat", "H.Exe"]
    for name in names:
        status, payload, _headers = _upload(client, name, b"#!/bin/sh")
        assert status == 400, name
        assert payload["error"]["code"] == "invalid_argument"
        assert "不允许的文件类型" in payload["error"]["message"]


def test_upload_oversize(files_env, tmp_path: Path, monkeypatch) -> None:
    harness, client = files_env
    monkeypatch.setattr(web_gateway, "FILES_MAX_FILE_BYTES", 1024)

    status, payload, _headers = _upload(client, "exact.bin", b"x" * 1024)
    assert status == 200
    assert payload["size"] == 1024
    assert (tmp_path / "materials" / "exact.bin").stat().st_size == 1024

    status, payload, _headers = _upload(client, "too-big.bin", b"x" * 1025)
    assert status == 413
    assert payload["error"]["code"] == "PAYLOAD_TOO_LARGE"
    assert not (tmp_path / "materials" / "too-big.bin").exists()


def test_download_bytes_and_headers(files_env, tmp_path: Path) -> None:
    harness, client = files_env
    data = b"%PDF-1.4\n\x00\x01\xffbinary"
    status, payload, _headers = _upload(client, "fake.pdf", data)
    assert status == 200

    query = urlencode({"scope": "materials", "path": payload["rel_path"]})
    status, raw, headers = _raw(harness, client, "/api/files/download?" + query)
    assert status == 200
    assert raw == data
    assert headers["content-type"] == "application/octet-stream"
    assert headers["cache-control"] == "no-store"
    assert "attachment" in headers["content-disposition"]
    assert 'filename="fake.pdf"' in headers["content-disposition"]
    assert headers["x-omni-sha256"] == _sha(data)

    status, payload, _headers = _upload(client, "报告.pdf", b"report")
    assert status == 200
    query = urlencode({"scope": "materials", "path": payload["rel_path"]})
    status, raw, headers = _raw(harness, client, "/api/files/download?" + query)
    assert status == 200
    assert raw == b"report"
    assert "filename*=UTF-8''" in headers["content-disposition"]


def test_download_knowledge_scope(files_env, tmp_path: Path) -> None:
    harness, client = files_env
    kb = tmp_path / "kb"
    kb.mkdir()
    data = "# 远程笔记\n\n正文\n".encode("utf-8")
    (kb / "note.md").write_bytes(data)

    query = urlencode({"scope": "knowledge", "path": "note.md"})
    status, raw, headers = _raw(harness, client, "/api/files/download?" + query)
    assert status == 200
    assert raw == data
    assert headers["x-omni-sha256"] == _sha(data)


def test_path_traversal_rejected(files_env, tmp_path: Path) -> None:
    harness, client = files_env
    (tmp_path / "materials").mkdir()

    query = urlencode({"scope": "materials", "path": "../x"})
    status, _raw_body, _headers = _raw(harness, client, "/api/files/download?" + query)
    assert status == 403

    status, payload, _headers = _upload(client, "x/evil.md", b"evil")
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"

    status, payload, _headers = _upload(client, "a\\evil.md", b"evil")
    assert status == 400


def test_upload_target_outside_rejected(files_env, tmp_path: Path) -> None:
    harness, client = files_env
    status, payload, _headers = _upload(client, "../evil.md", b"evil")
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"
    assert not (tmp_path / "evil.md").exists()
    assert not (tmp_path / "materials" / ".." / "evil.md").exists()


def test_deliverables_list_and_download(files_env) -> None:
    harness, client = files_env
    workspace = Path(harness.app.config.paths.workspace_roots[0])
    (workspace / "演示.pptx").write_bytes(b"pptx-bytes")
    (workspace / "答辩.md").write_bytes(b"# notes")
    (workspace / "sub").mkdir()
    (workspace / "sub" / "report.pdf").write_bytes(b"%PDF")
    (workspace / "run.sh").write_bytes(b"echo hi")
    (workspace / ".hidden.pptx").write_bytes(b"hidden")

    status, payload, _headers = client.request("GET", "/api/files/list?scope=deliverables")
    assert status == 200
    names = sorted(item["rel_path"] for item in payload["items"])
    assert names == ["sub/report.pdf", "演示.pptx", "答辩.md"]

    status, raw, headers = _raw(
        harness,
        client,
        "/api/files/download?" + urlencode({"scope": "deliverables", "path": "演示.pptx"}),
    )
    assert status == 200
    assert raw == b"pptx-bytes"
    assert "attachment" in headers.get("content-disposition", "")

    status, _raw_bytes, _h = _raw(
        harness,
        client,
        "/api/files/download?" + urlencode({"scope": "deliverables", "path": "run.sh"}),
    )
    assert status == 403

    status, _raw_bytes, _h = _raw(
        harness,
        client,
        "/api/files/download?" + urlencode({"scope": "deliverables", "path": "../outside.pptx"}),
    )
    assert status in (403, 400)
