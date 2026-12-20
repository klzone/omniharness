"""M3 增量同步 API 测试：manifest / 下载 / 原子上传 / 软删与路径边界。"""

from __future__ import annotations

import base64
import hashlib
import http.client
import io
import json
import tarfile
from pathlib import Path
from urllib.parse import urlencode

import pytest

from omnidesk_engine import gateway_sync
from omnidesk_engine.web_gateway import PathConfig

from .conftest import launch, make_config


@pytest.fixture()
def sync_env(tmp_path: Path, fake):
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
    try:
        yield harness
    finally:
        harness.close()


def _auth(harness) -> dict[str, str]:
    return {"Authorization": "Bearer " + harness.app.config.token}


def _call(harness, method: str, path: str, body=None):
    client = harness.client()
    if body is None:
        return client.request(method, path, headers=_auth(harness), use_cookie=False)
    return client.request(method, path, body, headers=_auth(harness), use_cookie=False)


def _raw(harness, method: str, path: str, body=None) -> tuple[int, bytes, dict[str, str]]:
    connection = http.client.HTTPConnection("127.0.0.1", harness.port, timeout=10.0)
    headers = {"Accept": "*/*", **_auth(harness)}
    payload = None
    if body is not None:
        payload = json.dumps(body, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = str(len(payload))
    try:
        connection.request(method, path, body=payload, headers=headers)
        response = connection.getresponse()
        raw = response.read()
        return response.status, raw, {k.lower(): v for k, v in response.getheaders()}
    finally:
        connection.close()


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _upload(harness, scope: str, rel_path: str, data: bytes, expected=None):
    return _call(
        harness,
        "POST",
        "/api/sync/file",
        {
            "scope": scope,
            "rel_path": rel_path,
            "content_b64": base64.b64encode(data).decode("ascii"),
            "expected_sha256": expected,
        },
    )


def _workspace(harness) -> Path:
    return Path(harness.app.config.paths.workspace_roots[0])


def test_manifest_all_scopes_and_single_scope(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    kb = tmp_path / "kb"
    roots = {
        "knowledge": kb,
        "writing": tmp_path / "writing",
        "materials": tmp_path / "materials",
        "worklog": _workspace(harness) / "工作记录",
        "tasks": _workspace(harness) / "任务",
        "work": _workspace(harness),
    }
    for root in roots.values():
        root.mkdir(parents=True, exist_ok=True)

    note = kb / "a.md"
    note.write_bytes("# 标题\n正文\n".encode("utf-8"))
    sub = kb / "sub"
    sub.mkdir()
    (sub / "b.txt").write_bytes(b"plain text")
    (kb / ".hidden.md").write_bytes(b"hidden")
    (kb / "note.sqlite").write_bytes(b"sqlite")
    (kb / "owner.json").write_bytes(b"{}")
    (kb / ".trash").mkdir()
    (kb / ".trash" / "x.md").write_bytes(b"trash")
    (sub / ".DS_Store").write_bytes(b"finder")

    status, all_payload, _headers = _call(harness, "GET", "/api/sync/manifest")
    assert status == 200
    assert isinstance(all_payload["server_time"], float)
    assert set(all_payload["scopes"]) == set(roots)
    assert all_payload["roots"]["knowledge"] == str(kb)

    files = {item["rel_path"]: item for item in all_payload["scopes"]["knowledge"]}
    assert set(files) == {"a.md", "sub/b.txt"}
    assert files["a.md"]["sha256"] == _sha(note.read_bytes())
    assert files["a.md"]["size"] == note.stat().st_size
    assert abs(files["a.md"]["mtime"] - note.stat().st_mtime) < 0.001

    status, payload, _headers = _call(harness, "GET", "/api/sync/manifest?scope=knowledge")
    assert status == 200
    assert payload["scopes"]["knowledge"] == all_payload["scopes"]["knowledge"]
    assert payload["roots"]["knowledge"] == str(kb)
    assert [item["rel_path"] for item in payload["scopes"]["knowledge"]] == ["a.md", "sub/b.txt"]


def test_sync_bundle_returns_tar_gz(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    kb = tmp_path / "kb"
    kb.mkdir(parents=True, exist_ok=True)
    (kb / "a.md").write_bytes("alpha".encode("utf-8"))
    (kb / "sub").mkdir()
    (kb / "sub" / "b.bin").write_bytes(b"\x00\x01beta")

    status, raw, _headers = _raw(
        harness,
        "POST",
        "/api/sync/bundle",
        {"scope": "knowledge", "paths": ["a.md", "sub/b.bin", "missing.md"]},
    )
    assert status == 200
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
        names = sorted(member.name for member in archive.getmembers() if member.isfile())
        assert names == ["a.md", "sub/b.bin"]
        assert archive.extractfile("a.md").read() == b"alpha"
        assert archive.extractfile("sub/b.bin").read() == b"\x00\x01beta"

    status, _raw_body, _headers = _raw(
        harness,
        "POST",
        "/api/sync/bundle",
        {"scope": "knowledge", "paths": ["../outside.md"]},
    )
    assert status == 403


def test_library_scope_resolves_parent_of_knowledge_cards(tmp_path: Path) -> None:
    library = tmp_path / "库"
    paths = PathConfig(
        workspace_roots=(str(tmp_path / "work"),),
        input_roots=(str(tmp_path / "work"),),
        result_root=str(tmp_path / "engine-state" / "results"),
        knowledge_root=str(library / "知识库"),
        reject_symlinks=True,
    )
    assert gateway_sync.resolve_scope_root(paths, "library") == library
    assert gateway_sync.resolve_scope_root(paths, "work") == tmp_path / "work"
    explicit = PathConfig(
        workspace_roots=(str(tmp_path / "work"),),
        input_roots=(str(tmp_path / "work"),),
        result_root=str(tmp_path / "engine-state" / "results"),
        knowledge_root=str(tmp_path / "kb"),
        library_root=str(library),
        reject_symlinks=True,
    )
    assert gateway_sync.resolve_scope_root(explicit, "library") == library


def test_artifacts_and_reading_scopes_resolve_from_omni_root(tmp_path: Path) -> None:
    omni = tmp_path / "OmniDesk"
    paths = PathConfig(
        workspace_roots=(str(omni / "work"),),
        input_roots=(str(omni / "work"),),
        result_root=str(omni / "app" / "engine-state" / "results"),
        knowledge_root=str(omni / "库" / "知识库"),
        reject_symlinks=True,
    )
    assert gateway_sync.resolve_scope_root(paths, "artifacts") == omni / "workspace" / "artifacts"
    assert gateway_sync.resolve_scope_root(paths, "reading") == omni / "reading"
    explicit = PathConfig(
        workspace_roots=(str(tmp_path / "custom-work"),),
        input_roots=(str(tmp_path / "custom-work"),),
        result_root=str(tmp_path / "engine-state" / "results"),
        artifacts_root=str(tmp_path / "custom-artifacts"),
        reading_root=str(tmp_path / "custom-reading"),
        reject_symlinks=True,
    )
    assert gateway_sync.resolve_scope_root(explicit, "artifacts") == tmp_path / "custom-artifacts"
    assert gateway_sync.resolve_scope_root(explicit, "reading") == tmp_path / "custom-reading"


def test_download_text_and_binary(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    kb = tmp_path / "kb"
    kb.mkdir()
    markdown = "# 远程笔记\n\n正文\n".encode("utf-8")
    binary = b"%PDF-1.4\n\x00\x01\xffbinary"
    (kb / "note.md").write_bytes(markdown)
    (kb / "fake.pdf").write_bytes(binary)

    query = urlencode({"scope": "knowledge", "path": "note.md"})
    status, raw, headers = _raw(harness, "GET", "/api/sync/file?" + query)
    assert status == 200
    assert raw == markdown
    assert headers["content-type"] == "application/octet-stream"
    assert headers["content-length"] == str(len(markdown))
    assert headers["x-omni-sha256"] == _sha(markdown)
    assert "x-omni-mtime" in headers
    assert headers["cache-control"] == "no-store"

    query = urlencode({"scope": "knowledge", "path": "fake.pdf"})
    status, raw, headers = _raw(harness, "GET", "/api/sync/file?" + query)
    assert status == 200
    assert raw == binary
    assert headers["x-omni-sha256"] == _sha(binary)


def test_upload_create_then_update(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    writing = tmp_path / "writing"
    writing.mkdir()

    status, payload, _headers = _upload(harness, "writing", "note.md", b"v1", expected=None)
    assert status == 200
    assert payload["sha256"] == _sha(b"v1")
    assert payload["size"] == 2
    assert (writing / "note.md").read_bytes() == b"v1"

    status, payload, _headers = _upload(
        harness, "writing", "note.md", b"v2", expected=_sha(b"v1")
    )
    assert status == 200
    assert payload["sha256"] == _sha(b"v2")
    assert (writing / "note.md").read_bytes() == b"v2"

    status, payload, _headers = _upload(
        harness, "writing", "note.md", b"v3", expected="0" * 64
    )
    assert status == 409
    assert payload["error"]["code"] == "CONFLICT"
    assert payload["error"]["detail"]["current_sha256"] == _sha(b"v2")
    assert (writing / "note.md").read_bytes() == b"v2"


def test_delete_moves_to_trash(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    writing = tmp_path / "writing"
    writing.mkdir()
    status, _payload, _headers = _upload(harness, "writing", "note.md", b"delete me")
    assert status == 200

    status, payload, _headers = _call(
        harness,
        "POST",
        "/api/sync/delete",
        {"scope": "writing", "rel_path": "note.md", "expected_sha256": _sha(b"delete me")},
    )
    assert status == 200
    assert payload["ok"] is True
    assert payload["trashed_to"].startswith(".trash/")
    assert not (writing / "note.md").exists()
    trashed = list((writing / ".trash").iterdir())
    assert len(trashed) == 1
    assert trashed[0].read_bytes() == b"delete me"

    status, _payload, _headers = _upload(harness, "writing", "note.md", b"again")
    assert status == 200
    status, payload, _headers = _call(
        harness, "POST", "/api/sync/delete", {"scope": "writing", "rel_path": "note.md"}
    )
    assert status == 409
    assert payload["error"]["detail"]["current_sha256"] == _sha(b"again")

    status, payload, _headers = _call(
        harness,
        "POST",
        "/api/sync/delete",
        {"scope": "writing", "rel_path": "note.md", "expected_sha256": "0" * 64},
    )
    assert status == 409
    assert (writing / "note.md").read_bytes() == b"again"


def test_path_traversal_rejected(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    kb = tmp_path / "kb"
    kb.mkdir()
    rel_paths = ["../evil.md", "a/../../x", str(tmp_path / "abs-evil.md")]
    for rel_path in rel_paths:
        query = urlencode({"scope": "knowledge", "path": rel_path})
        status, _raw_body, _headers = _raw(harness, "GET", "/api/sync/file?" + query)
        assert status == 403
        status, _payload, _headers = _upload(harness, "knowledge", rel_path, b"evil", expected=None)
        assert status in (400, 403)
    assert not (tmp_path / "evil.md").exists()
    assert not (tmp_path / "x").exists()
    assert not (tmp_path / "abs-evil.md").exists()


def test_symlink_rejected(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    kb = tmp_path / "kb"
    kb.mkdir()
    outside = tmp_path / "outside.md"
    outside.write_bytes(b"outside secret")
    (kb / "link.md").symlink_to(outside)

    query = urlencode({"scope": "knowledge", "path": "link.md"})
    status, _raw_body, _headers = _raw(harness, "GET", "/api/sync/file?" + query)
    assert status == 403
    status, _payload, _headers = _upload(harness, "knowledge", "link.md", b"overwrite", expected=None)
    assert status == 403
    assert outside.read_bytes() == b"outside secret"


def test_blocked_fragments_rejected(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    kb = tmp_path / "kb"
    kb.mkdir()
    (kb / "a.sqlite").write_bytes(b"db")
    sub = kb / "sub"
    sub.mkdir()
    (sub / "owner.json").write_bytes(b"{}")
    for rel_path in ("a.sqlite", "sub/owner.json", ".obsidian/x.md"):
        query = urlencode({"scope": "knowledge", "path": rel_path})
        status, _raw_body, _headers = _raw(harness, "GET", "/api/sync/file?" + query)
        assert status == 403
        status, _payload, _headers = _upload(harness, "knowledge", rel_path, b"blocked", expected=None)
        assert status == 403
    assert not (kb / ".obsidian" / "x.md").exists()


def test_oversize_rejected(sync_env, tmp_path: Path, monkeypatch) -> None:
    harness = sync_env
    monkeypatch.setattr(gateway_sync, "SYNC_MAX_FILE_BYTES", 1024)
    writing = tmp_path / "writing"
    writing.mkdir()
    status, payload, _headers = _upload(harness, "writing", "big.bin", b"x" * 2048)
    assert status == 413
    assert payload["error"]["code"] == "PAYLOAD_TOO_LARGE"
    assert not (writing / "big.bin").exists()


def test_upload_larger_than_generic_body_limit(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    writing = tmp_path / "writing"
    writing.mkdir()
    data = b"z" * 1_200_000
    status, payload, _headers = _upload(harness, "writing", "large.bin", data)
    assert status == 200
    assert payload["size"] == len(data)
    assert (writing / "large.bin").read_bytes() == data


def test_upload_exact_20mb_boundary(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    writing = tmp_path / "writing"
    writing.mkdir()
    data = b"q" * gateway_sync.SYNC_MAX_FILE_BYTES
    status, payload, _headers = _upload(harness, "writing", "boundary.bin", data)
    assert status == 200
    assert payload["size"] == gateway_sync.SYNC_MAX_FILE_BYTES
    assert (writing / "boundary.bin").stat().st_size == gateway_sync.SYNC_MAX_FILE_BYTES


def test_manifest_scope_too_large(sync_env, tmp_path: Path, monkeypatch) -> None:
    harness = sync_env
    monkeypatch.setattr(gateway_sync, "SYNC_MAX_FILES_PER_SCOPE", 3)
    kb = tmp_path / "kb"
    kb.mkdir()
    for index in range(4):
        (kb / ("note-" + str(index) + ".md")).write_bytes(str(index).encode("ascii"))
    status, payload, _headers = _call(harness, "GET", "/api/sync/manifest?scope=knowledge")
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"


def test_bearer_can_call_manifest(sync_env, tmp_path: Path) -> None:
    harness = sync_env
    (tmp_path / "writing").mkdir()
    status, payload, _headers = _call(harness, "GET", "/api/sync/manifest")
    assert status == 200
    assert "writing" in payload["scopes"]
