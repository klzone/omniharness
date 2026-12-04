

def test_task_items_list_and_detail(tmp_path, fake) -> None:
    from omnidesk_engine.web_gateway import PathConfig
    work = tmp_path / "workspace"
    tasks_dir = work / "任务"
    tasks_dir.mkdir(parents=True)
    sample = "---\n"
    sample += "schema: \"omnidesk.task.v1\"\n"
    sample += "id: \"t-1795357112-79931-1\"\n"
    sample += "title: \"测试任务\"\n"
    sample += "state: \"进行中\"\n"
    sample += "created_at: \"2026-11-22T14:19:04Z\"\n"
    sample += "updated_at: \"2026-11-23T14:13:27Z\"\n"
    sample += "source_record_id: null\n"
    sample += "source_quote: null\n"
    sample += "linked_record_ids: []\n"
    sample += "category: null\n"
    sample += "due_date: \"2026-12-01\"\n"
    sample += "hint: null\n"
    sample += "importance: \"高\"\n"
    sample += "importance_source: null\n"
    sample += "importance_reason: null\n"
    sample += "due_kind: \"hard\"\n"
    sample += "depends_on: []\n"
    sample += "estimated_minutes: null\n"
    sample += "parent_id: null\n"
    sample += "quadrant_override: null\n"
    sample += "project_id: null\n"
    sample += "related_knowledge: []\n"
    sample += "progress: []\n"
    sample += "history: []\n"
    sample += "adjustments: []\n"
    sample += "---\n\n## 进展\n\n- 初始进展\n\n## 状态历史\n\n- 2026-11-23T14:13:27Z | 待开始 → 进行中\n"
    (tasks_dir / "t-1795357112-79931-1.md").write_text(sample, encoding="utf-8")
    base = make_config(tmp_path)
    config = make_config(
        tmp_path,
        paths=PathConfig(
            workspace_roots=base.paths.workspace_roots,
            input_roots=base.paths.input_roots,
            result_root=base.paths.result_root,
        ),
    )
    harness = launch(config, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request("GET", "/api/task-items")
        assert status == 200
        assert payload["broken"] == 0
        assert len(payload["items"]) == 1
        assert payload["items"][0]["quadrant"] == "Q1"
        status, payload, _ = client.request("GET", "/api/task-items/t-1795357112-79931-1")
        assert status == 200
        assert payload["task"]["history"] == ["2026-11-23T14:13:27Z | 待开始 → 进行中"]
        assert "初始进展" in payload["task"]["progress_text"]
    finally:
        harness.close()


def test_task_items_detail_404_and_bad_shape(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("GET", "/api/task-items/t-9999999999-1-1")
    assert status == 404
    # 非法形状 → 路由不匹配。
    status, _, _ = client.request("GET", "/api/task-items/" + quote("../任务"))
    assert status == 404


def test_task_items_state_changes_readonly(gateway) -> None:
    # 状态修改不在远程层暴露（无 POST 路由）。
    client = gateway.client()
    client.login()
    status, _, _ = client.request("POST", "/api/task-items/t-1795357112-79931-1", {})
    assert status in (404, 405)
from urllib.parse import quote

from .conftest import launch, make_config

