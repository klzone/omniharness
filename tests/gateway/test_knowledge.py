

def test_knowledge_browse_and_search(gateway, tmp_path) -> None:
    # 配置里无 knowledge_root → 501。
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("GET", "/api/knowledge")
    assert status == 501
    assert payload["error"]["code"] == "NOT_CONFIGURED"


def test_knowledge_browse_with_root(tmp_path, fake) -> None:
    from omnidesk_engine.web_gateway import PathConfig
    kb = tmp_path / "kb"
    (kb / "方法").mkdir(parents=True)
    (kb / "方法" / "note.md").write_text(
        "---\ntags: [t1, t2]\n---\n\n正文 [[双向链]]\n", encoding="utf-8"
    )
    base = make_config(tmp_path)
    config = make_config(
        tmp_path,
        paths=PathConfig(
            workspace_roots=base.paths.workspace_roots,
            input_roots=base.paths.input_roots,
            result_root=base.paths.result_root,
            knowledge_root=str(kb),
        ),
    )
    harness = launch(config, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request("GET", "/api/knowledge")
        assert status == 200
        assert payload["total"] == 1
        status, payload, _ = client.request("GET", "/api/knowledge?q=%E6%AD%A3%E6%96%87")
        assert status == 200
        assert len(payload["results"]) == 1
        import urllib.parse
        note_path = urllib.parse.quote("方法/note.md")
        status, payload, _ = client.request("GET", "/api/knowledge/" + note_path)
        assert status == 200
        assert payload["note"]["meta"]["tags"] == ["t1", "t2"]
        assert "[[双向链]]" in payload["note"]["body"]
    finally:
        harness.close()


def test_knowledge_note_traversal_blocked(tmp_path, fake) -> None:
    from omnidesk_engine.web_gateway import PathConfig
    kb = tmp_path / "kb"
    kb.mkdir()
    (kb / "a.md").write_text("内容", encoding="utf-8")
    secret = tmp_path / "secret.md"
    secret.write_text("机密", encoding="utf-8")
    base = make_config(tmp_path)
    config = make_config(
        tmp_path,
        paths=PathConfig(
            workspace_roots=base.paths.workspace_roots,
            input_roots=base.paths.input_roots,
            result_root=base.paths.result_root,
            knowledge_root=str(kb),
        ),
    )
    harness = launch(config, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        import urllib.parse
        # .. 穿越被拒绝。
        status, _, _ = client.request(
            "GET", "/api/knowledge/" + urllib.parse.quote("../secret.md")
        )
        assert status == 400
        # 双重编码（%252e%252e）同样不得触达白名单外文件；
        # 解码后为字面 '%2e%2e' 目录名，路径不存在 → 404（同样未越界）。
        status, _, _ = client.request(
            "GET", "/api/knowledge/" + urllib.parse.quote("%2e%2e/secret.md")
        )
        assert status in (400, 404)
    finally:
        harness.close()
from .conftest import launch, make_config

