"""Stage 1 HTTP 层写路由测试：409 冲突、软删、路径安全。"""

from pathlib import Path

from .conftest import launch, make_config
from omnidesk_engine.web_gateway import PathConfig


def _harness(tmp_path, fake, kb=True):
    base = make_config(tmp_path)
    config = make_config(
        tmp_path,
        paths=PathConfig(
            workspace_roots=base.paths.workspace_roots,
            input_roots=base.paths.input_roots,
            result_root=base.paths.result_root,
            knowledge_root=str(tmp_path / "kb") if kb else "",
        ),
    )
    if kb:
        (tmp_path / "kb").mkdir()
    return launch(config, fake)


def test_task_update_409_over_http(tmp_path, fake) -> None:
    harness = _harness(tmp_path, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request("POST", "/api/task-items-create", {"title": "t"})
        assert status == 200
        task_id = payload["task"]["id"]
        status, payload, _ = client.request(
            "POST", "/api/task-items/" + task_id + "/update",
            {"title": "n", "expected_sha256": "bad"},
        )
        assert status == 409
        assert payload["error"]["code"] == "CONFLICT"
    finally:
        harness.close()


def test_task_delete_moves_to_trash_over_http(tmp_path, fake) -> None:
    harness = _harness(tmp_path, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        _, payload, _ = client.request("POST", "/api/task-items-create", {"title": "t"})
        task_id = payload["task"]["id"]
        status, payload, _ = client.request("POST", "/api/task-items/" + task_id + "/delete", {})
        assert status == 200
        work = tmp_path / "workspace"
        assert not (work / "任务" / (task_id + ".md")).exists()
        assert list((work / ".trash" / "任务").glob(task_id + ".*.md"))
    finally:
        harness.close()


def test_worklog_create_update_409_and_trash_over_http(tmp_path, fake) -> None:
    harness = _harness(tmp_path, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request(
            "POST", "/api/work-records-create", {"title": "t", "body": "b"}
        )
        assert status == 200
        record_id = payload["record"]["id"]
        status, payload, _ = client.request(
            "GET", "/api/work-records/" + record_id,
        )
        assert status == 200 and payload["record"]["sha256"]
        status, payload, _ = client.request(
            "POST", "/api/work-records/" + record_id + "/update",
            {"title": "n", "expected_sha256": "bad"},
        )
        assert status == 409
        status, payload, _ = client.request(
            "POST", "/api/work-records/" + record_id + "/delete", {}
        )
        assert status == 200
        work = tmp_path / "workspace"
        assert list((work / ".trash" / "工作记录").glob(record_id + ".*.md"))
    finally:
        harness.close()


def test_kb_save_409_delete_trash_and_path_safety_over_http(tmp_path, fake) -> None:
    harness = _harness(tmp_path, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request(
            "POST", "/api/knowledge-create", {"rel_path": "n.md", "content": "v1"}
        )
        assert status == 200
        status, payload, _ = client.request(
            "POST", "/api/knowledge-save",
            {"rel_path": "n.md", "content": "v2", "expected_sha256": "bad"},
        )
        assert status == 409
        status, payload, _ = client.request(
            "POST", "/api/knowledge-create", {"rel_path": "../evil.md", "content": "x"}
        )
        assert status == 400
        status, payload, _ = client.request(
            "POST", "/api/knowledge-create", {"rel_path": ".hidden/a.md", "content": "x"}
        )
        assert status == 400
        status, payload, _ = client.request(
            "POST", "/api/knowledge-delete", {"rel_path": "n.md"}
        )
        assert status == 200
        assert (tmp_path / "kb" / ".trash").exists()
    finally:
        harness.close()


def test_task_transition_illegal_over_http(tmp_path, fake) -> None:
    harness = _harness(tmp_path, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        _, payload, _ = client.request("POST", "/api/task-items-create", {"title": "t"})
        task_id = payload["task"]["id"]
        status, payload, _ = client.request(
            "POST", "/api/task-items/" + task_id + "/transition", {"to_state": "已完成"}
        )
        assert status == 200
        status, payload, _ = client.request(
            "POST", "/api/task-items/" + task_id + "/transition", {"to_state": "进行中"}
        )
        assert status == 400
        assert "非法" in payload["error"]["message"]
    finally:
        harness.close()

