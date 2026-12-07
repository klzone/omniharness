"""会话任务列表接口：按引擎会话过滤，空结果与非法 id 均不报错或越权。"""

from __future__ import annotations


def _session_task_ids(payload):
    return [record["omni_task_id"] for record in payload["records"]]


def _login(gateway):
    client = gateway.client()
    status, _, _ = client.login()
    assert status == 200
    return client


def test_session_tasks_filters_by_engine_session(gateway) -> None:
    gateway.fake.add_task("omni-sess-a")
    gateway.fake.add_task("omni-sess-b")
    gateway.fake.records["omni-sess-b"].engine_session_id = "sess-2"
    client = _login(gateway)

    status, payload, _ = client.request("GET", "/api/sessions/sess-1/tasks")
    assert status == 200
    assert _session_task_ids(payload) == ["omni-sess-a"]
    assert payload["total"] == 1

    status, payload, _ = client.request("GET", "/api/sessions/sess-2/tasks")
    assert status == 200
    assert _session_task_ids(payload) == ["omni-sess-b"]
    assert payload["total"] == 1


def test_session_tasks_empty_session(gateway) -> None:
    client = _login(gateway)
    status, payload, _ = client.request("GET", "/api/sessions/sess-empty/tasks")
    assert status == 200
    assert payload == {"records": [], "total": 0}


def test_session_tasks_rejects_invalid_id(gateway) -> None:
    client = _login(gateway)
    status, payload, _ = client.request("GET", "/api/sessions/bad%2Fid/tasks")
    assert status == 404
    assert payload["error"]["code"] == "NOT_FOUND"
