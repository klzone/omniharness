"""知识库写操作测试（Stage 1）：新建/保存/409/软删/路径安全。"""

from pathlib import Path

import pytest

from omnidesk_engine import gateway_kb
from omnidesk_engine.gateway_fs import ConflictError


def test_create_note(tmp_path: Path) -> None:
    note = gateway_kb.create_note(str(tmp_path), {"rel_path": "随手记/2026-12-05.md", "content": "正文"})
    assert note["rel_path"] == "随手记/2026-12-05.md"
    assert (tmp_path / "随手记" / "2026-12-05.md").read_text(encoding="utf-8") == "正文"


def test_create_note_rejects_traversal(tmp_path: Path) -> None:
    with pytest.raises(gateway_kb.KnowledgeVaultError):
        gateway_kb.create_note(str(tmp_path), {"rel_path": "../evil.md", "content": "x"})


def test_create_note_rejects_hidden_and_bad_ext(tmp_path: Path) -> None:
    with pytest.raises(gateway_kb.KnowledgeVaultError):
        gateway_kb.create_note(str(tmp_path), {"rel_path": ".secret.md", "content": "x"})
    with pytest.raises(gateway_kb.KnowledgeVaultError):
        gateway_kb.create_note(str(tmp_path), {"rel_path": "a/b.py", "content": "x"})


def test_save_note(tmp_path: Path) -> None:
    gateway_kb.create_note(str(tmp_path), {"rel_path": "n.md", "content": "v1"})
    sha = gateway_kb.vault_read(str(tmp_path), "n.md")["sha256"]
    saved = gateway_kb.save_note(str(tmp_path), {"rel_path": "n.md", "content": "v2", "expected_sha256": sha})
    assert saved["content"] == "v2"


def test_save_note_409(tmp_path: Path) -> None:
    gateway_kb.create_note(str(tmp_path), {"rel_path": "n.md", "content": "v1"})
    with pytest.raises(ConflictError):
        gateway_kb.save_note(str(tmp_path), {"rel_path": "n.md", "content": "v2", "expected_sha256": "bad"})


def test_delete_note_to_trash(tmp_path: Path) -> None:
    gateway_kb.create_note(str(tmp_path), {"rel_path": "随手记/n.md", "content": "x"})
    result = gateway_kb.delete_note(str(tmp_path), {"rel_path": "随手记/n.md", "expected_sha256": None})
    assert not (tmp_path / "随手记" / "n.md").exists()
    trash = tmp_path / ".trash"
    assert list(trash.rglob("n.*.md"))

