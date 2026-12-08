"""Web Gateway 写路径红线与阻断词闸门测试。"""

from __future__ import annotations

import json
from pathlib import Path

from .conftest import launch, make_config
from omnidesk_engine.web_gateway import PathConfig


def _setup_app_layout(tmp_path: Path, fake, *, dict_blocklist=None, profile_redlines=None):
    app_root = tmp_path / "app"
    gw_dir = app_root / "config" / "gateway"
    gw_dir.mkdir(parents=True, exist_ok=True)
    kb_dir = tmp_path / "kb"
    kb_dir.mkdir(exist_ok=True)

    if dict_blocklist is not None:
        dict_path = app_root / "config" / "sensitive-dict.v1.json"
        dict_path.write_text(
            json.dumps(
                {
                    "schema": "omnidesk.sensitive-dict.v2",
                    "entries": [],
                    "blocklist": dict_blocklist,
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

    if profile_redlines is not None:
        rules_dir = app_root / "profiles" / "web"
        rules_dir.mkdir(parents=True, exist_ok=True)
        (rules_dir / "rules.json").write_text(
            json.dumps(
                {
                    "schema": "omnidesk.profile-rules.v3",
                    "profile": "web",
                    "global": {"redline_keywords": profile_redlines},
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

    base = make_config(tmp_path)
    config = make_config(
        tmp_path,
        path=str(gw_dir / "gateway-config.json"),
        paths=PathConfig(
            workspace_roots=base.paths.workspace_roots,
            input_roots=base.paths.input_roots,
            result_root=base.paths.result_root,
            knowledge_root=str(kb_dir),
        ),
    )
    return launch(config, fake), Path(base.paths.workspace_roots[0]), kb_dir


def test_blocklist_blocks_worklog_task_and_kb_without_echo_or_write(tmp_path: Path, fake) -> None:
    secret_term = "合成禁入红线词Alpha"
    harness, ws, kb = _setup_app_layout(
        tmp_path,
        fake,
        dict_blocklist=[{"term": secret_term, "category": "custom"}],
    )
    client = harness.client()
    try:
        assert client.login()[0] == 200

        # 1. 工作记录新建命中阻断词 → 400 REDLINE_BLOCKED，不落盘，不回显词条
        status, payload, _ = client.request(
            "POST",
            "/api/work-records-create",
            {"title": "常规记录", "body": f"包含 {secret_term} 的内容"},
        )
        assert status == 400
        assert payload["error"]["code"] == "REDLINE_BLOCKED"
        assert secret_term not in json.dumps(payload, ensure_ascii=False)
        assert not (ws / "工作记录").exists()

        # 2. 正常随记可写，但更新命中阻断词被拒
        status, ok_rec, _ = client.request(
            "POST",
            "/api/work-records-create",
            {"title": "正常标题", "body": "正常正文"},
        )
        assert status == 200
        rec_id = ok_rec["record"]["id"]
        status, upd_err, _ = client.request(
            "POST",
            f"/api/work-records/{rec_id}/update",
            {"tags": [secret_term]},
        )
        assert status == 400
        assert upd_err["error"]["code"] == "REDLINE_BLOCKED"
        assert secret_term not in json.dumps(upd_err, ensure_ascii=False)

        # 3. 任务新建/更新/流转/进展命中阻断词均拒绝
        status, tk_err, _ = client.request(
            "POST",
            "/api/task-items-create",
            {"title": f"任务含 {secret_term}"},
        )
        assert status == 400
        assert tk_err["error"]["code"] == "REDLINE_BLOCKED"
        assert not (ws / "任务").exists()

        status, ok_tk, _ = client.request("POST", "/api/task-items-create", {"title": "正常任务"})
        assert status == 200
        task_id = ok_tk["task"]["id"]

        for path, body in (
            (f"/api/task-items/{task_id}/update", {"title": f"改名 {secret_term}"}),
            (f"/api/task-items/{task_id}/transition", {"to_state": "进行中", "note": secret_term}),
            (f"/api/task-items/{task_id}/progress", {"text": f"进展 {secret_term}"}),
        ):
            status, err, _ = client.request("POST", path, body)
            assert status == 400, (path, status, err)
            assert err["error"]["code"] == "REDLINE_BLOCKED"
            assert secret_term not in json.dumps(err, ensure_ascii=False)

        # 4. 知识库新建/保存命中阻断词均拒绝
        status, kb_err, _ = client.request(
            "POST",
            "/api/knowledge-create",
            {"rel_path": "主题/测试.md", "content": f"正文 {secret_term}"},
        )
        assert status == 400
        assert kb_err["error"]["code"] == "REDLINE_BLOCKED"
        assert not (kb / "主题" / "测试.md").exists()

        status, ok_kb, _ = client.request(
            "POST",
            "/api/knowledge-create",
            {"rel_path": "主题/测试.md", "content": "正常内容"},
        )
        assert status == 200
        status, save_err, _ = client.request(
            "POST",
            "/api/knowledge-save",
            {"rel_path": "主题/测试.md", "content": f"覆盖 {secret_term}"},
        )
        assert status == 400
        assert save_err["error"]["code"] == "REDLINE_BLOCKED"
        assert (kb / "主题" / "测试.md").read_text(encoding="utf-8") == "正常内容"
    finally:
        harness.close()


def test_profile_redline_keywords_also_block_writes(tmp_path: Path, fake) -> None:
    keyword = "合成规则红线词Beta"
    harness, ws, _ = _setup_app_layout(
        tmp_path,
        fake,
        profile_redlines=[keyword],
    )
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request(
            "POST",
            "/api/work-records-create",
            {"title": keyword, "body": "普通内容"},
        )
        assert status == 400
        assert payload["error"]["code"] == "REDLINE_BLOCKED"
        assert keyword not in json.dumps(payload, ensure_ascii=False)
        assert not (ws / "工作记录").exists()
    finally:
        harness.close()
