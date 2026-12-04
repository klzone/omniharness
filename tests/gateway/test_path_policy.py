from __future__ import annotations

import os
from pathlib import Path

import pytest

from omnidesk_engine.gateway_path_policy import check_input_file, check_path, check_workspace_path


def test_inside_root_is_allowed(tmp_path: Path) -> None:
    root = tmp_path / "root"
    child = root / "project"
    child.mkdir(parents=True)
    decision = check_path(str(child), [str(root)])
    assert decision.allowed
    assert decision.resolved == os.path.realpath(child)


def test_root_itself_is_allowed(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    assert check_path(str(root), [str(root)]).allowed


def test_relative_path_is_rejected(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    decision = check_path("relative/path", [str(root)])
    assert not decision.allowed
    assert decision.reason == "path_must_be_absolute"


def test_sibling_prefix_is_not_confused_with_root(tmp_path: Path) -> None:
    root = tmp_path / "root"
    evil = tmp_path / "root-evil"
    root.mkdir()
    evil.mkdir()
    decision = check_path(str(evil), [str(root)])
    assert not decision.allowed
    assert decision.reason == "outside_allowlist"


def test_parent_traversal_is_rejected(tmp_path: Path) -> None:
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    decision = check_workspace_path(str(root / ".." / "outside"), [str(root)])
    assert not decision.allowed


def test_symlink_escape_is_rejected(tmp_path: Path) -> None:
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    link = root / "link"
    try:
        link.symlink_to(outside, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlink not available")
    decision = check_workspace_path(str(link), [str(root)])
    assert not decision.allowed
    assert decision.reason in ("symlink_component_rejected", "outside_allowlist")


def test_symlink_inside_root_is_also_rejected(tmp_path: Path) -> None:
    root = tmp_path / "root"
    inside = root / "inside"
    inside.mkdir(parents=True)
    link = root / "link"
    try:
        link.symlink_to(inside, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlink not available")
    decision = check_path(str(link), [str(root)])
    assert not decision.allowed
    assert decision.reason == "symlink_component_rejected"


def test_input_file_outside_input_roots_is_rejected(tmp_path: Path) -> None:
    input_root = tmp_path / "inputs"
    outside = tmp_path / "outside.txt"
    input_root.mkdir()
    outside.write_text("x", encoding="utf-8")
    decision = check_input_file(str(outside), [str(input_root)])
    assert not decision.allowed


def test_input_file_inside_is_allowed(tmp_path: Path) -> None:
    input_root = tmp_path / "inputs"
    input_root.mkdir()
    inside = input_root / "note.txt"
    inside.write_text("x", encoding="utf-8")
    assert check_input_file(str(inside), [str(input_root)]).allowed


def test_no_roots_configured_is_rejected(tmp_path: Path) -> None:
    value = tmp_path / "value"
    value.mkdir()
    decision = check_path(str(value), [])
    assert not decision.allowed
    assert decision.reason == "no_roots_configured"


def test_nul_byte_is_rejected(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    decision = check_path(str(root) + "\x00evil", [str(root)])
    assert not decision.allowed
    assert decision.reason == "path_contains_nul"
