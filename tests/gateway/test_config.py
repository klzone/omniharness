from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from omnidesk_engine.web_gateway import ConfigError, build_initialize_params, load_config


REPO_ROOT = Path(__file__).resolve().parents[2]


def _example_data() -> dict:
    return json.loads(
        (REPO_ROOT / "docs" / "plans" / "omni-central" / "gateway-config.example.json").read_text(
            encoding="utf-8"
        )
    )


def test_example_config_matches_loader(tmp_path: Path) -> None:
    target = tmp_path / "gateway.json"
    target.write_text(json.dumps(_example_data()), encoding="utf-8")
    os.chmod(target, 0o600)
    config = load_config(target)
    assert config.host == "127.0.0.1"
    assert config.engine.channel == "web-api"
    assert config.paths.workspace_roots
    assert config.auth.cookie_secure is True
    # Gemini 审计 P0-1 回归：load_config 必须读取 paths.knowledge_root。
    assert config.paths.knowledge_root, "knowledge_root 未从配置文件读取"
    params = build_initialize_params(config)
    assert params["protocol_version"] == "omnidesk-engine/1"
    assert params["engine_state_dir"] == config.engine.state_dir


def test_config_must_be_0600(tmp_path: Path) -> None:
    target = tmp_path / "gateway.json"
    target.write_text(json.dumps(_example_data()), encoding="utf-8")
    os.chmod(target, 0o644)
    with pytest.raises(ConfigError, match="0600"):
        load_config(target)


def test_config_requires_token(tmp_path: Path) -> None:
    data = _example_data()
    data.pop("token")
    target = tmp_path / "gateway.json"
    target.write_text(json.dumps(data), encoding="utf-8")
    os.chmod(target, 0o600)
    with pytest.raises(ConfigError, match="token"):
        load_config(target)


def test_initialize_params_ignore_remote_values(tmp_path: Path) -> None:
    data = _example_data()
    target = tmp_path / "gateway.json"
    target.write_text(json.dumps(data), encoding="utf-8")
    os.chmod(target, 0o600)
    config = load_config(target)
    params = build_initialize_params(config)
    assert params["cwd"] == config.engine.engine_dir
    assert params["dsh"]["cli_entry"] == config.engine.cli_entry
    assert set(params["dsh"].keys()) == {
        "cli_entry", "channel", "profile", "dsh_home", "agents_home", "patch_files"
    }
