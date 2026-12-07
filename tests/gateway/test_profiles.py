from __future__ import annotations

import json
import os
import stat
from dataclasses import replace
from pathlib import Path

from omnidesk_engine.web_gateway import persist_engine_profile

from .conftest import FakeAdapter, make_config, launch


def _profile_config(tmp_path: Path, profile: str):
    config = make_config(tmp_path)
    return replace(config, engine=replace(config.engine, profile=profile))


def test_profiles_reports_options_and_out_of_whitelist(tmp_path: Path) -> None:
    fake = FakeAdapter()
    harness = launch(_profile_config(tmp_path, "discipline"), fake)
    try:
        client = harness.client()
        assert client.login()[0] == 200
        status, payload, _ = client.request("GET", "/api/profiles")
    finally:
        harness.close()

    assert status == 200
    assert payload["current"] == "discipline"
    assert payload["standard"] == "omnidesk-base"
    assert payload["saved_out_of_whitelist"] is True
    assert [item["name"] for item in payload["options"]] == ["omnidesk-base", "professional"]
    assert [item["label"] for item in payload["options"]] == ["基础标准", "专业"]
    assert [item["standard"] for item in payload["options"]] == [True, False]


def test_profiles_current_in_whitelist(tmp_path: Path) -> None:
    fake = FakeAdapter()
    harness = launch(_profile_config(tmp_path, "professional"), fake)
    try:
        client = harness.client()
        assert client.login()[0] == 200
        status, payload, _ = client.request("GET", "/api/profiles")
    finally:
        harness.close()

    assert status == 200
    assert payload["current"] == "professional"
    assert payload["saved_out_of_whitelist"] is False


def test_select_profile_rejects_out_of_whitelist(gateway) -> None:
    client = gateway.client()
    assert client.login()[0] == 200
    status, payload, _ = client.request("POST", "/api/profiles/select", {"profile": "discipline"})
    assert status == 400
    assert payload["error"]["code"] == "invalid_argument"


def test_select_profile_invokes_switch(gateway, monkeypatch) -> None:
    calls: list[str] = []

    def stub(profile: str) -> dict:
        calls.append(profile)
        return {"profile": profile, "label": "专业", "restarted": True, "persisted": True}

    monkeypatch.setattr(gateway.app, "switch_engine_profile", stub)
    client = gateway.client()
    assert client.login()[0] == 200
    status, payload, _ = client.request("POST", "/api/profiles/select", {"profile": "professional"})
    assert status == 200
    assert payload == {"profile": "professional", "label": "专业", "restarted": True, "persisted": True}
    assert calls == ["professional"]


def test_persist_engine_profile_is_atomic_and_backed_up(tmp_path: Path) -> None:
    target = tmp_path / "gateway-config.json"
    original = {
        "token": "test-token-not-real",
        "engine": {
            "state_dir": str(tmp_path / "state"),
            "dsh": {"profile": "discipline", "dsh_home": str(tmp_path / "dsh"), "keep": True},
        },
        "paths": {"workspace_roots": [str(tmp_path)]},
        "extra": {"keep": "yes"},
    }
    target.write_text(json.dumps(original, ensure_ascii=False), encoding="utf-8")
    os.chmod(target, 0o600)

    persist_engine_profile(str(target), "professional")

    saved = json.loads(target.read_text(encoding="utf-8"))
    assert saved["engine"]["dsh"]["profile"] == "professional"
    assert saved["engine"]["dsh"]["dsh_home"] == str(tmp_path / "dsh")
    assert saved["engine"]["dsh"]["keep"] is True
    assert saved["token"] == "test-token-not-real"
    assert saved["extra"] == {"keep": "yes"}
    assert stat.S_IMODE(target.stat().st_mode) == 0o600

    backups = list(tmp_path.glob("gateway-config.json.bak-*"))
    assert len(backups) == 1
    assert stat.S_IMODE(backups[0].stat().st_mode) == 0o600
    backed_up = json.loads(backups[0].read_text(encoding="utf-8"))
    assert backed_up["engine"]["dsh"]["profile"] == "discipline"
    assert list(tmp_path.glob(".gateway-config-*.tmp")) == []
