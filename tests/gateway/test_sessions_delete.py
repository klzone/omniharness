"""会话删除：Web 镜像删除并过滤列表；桌面线程镜像软删。"""

from pathlib import Path

import json

from .conftest import launch, make_config


def test_session_delete_filters_listing(tmp_path, fake) -> None:
    harness = launch(make_config(tmp_path), fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        # 引擎未初始化时 sessions 503；直接往 store 写一条再验证删除与过滤。
        store = harness.app.session_store
        store.set_category("sess-test", "writing")
        store.append_turn("sess-test", "task-1", "user", "第一轮")
        store.append_turn("sess-test", "task-2", "assistant", "第一轮回复")
        status, deleted, _ = client.request("POST", "/api/sessions/sess-test/delete", {})
        assert status == 200 and deleted["kind"] == "web_session"
        assert deleted["removed_turns"] == 2
        assert store.get_category("sess-test") is None
        assert store.list_turns("sess-test") == []
        assert "sess-test" in store.deleted_ids()
        status, missing, _ = client.request("POST", "/api/sessions/sess-test/delete", {})
        assert status == 404
        assert json.loads((tmp_path / "gateway-config.json.web-sessions.json").read_text())["deleted_session_ids"] == ["sess-test"]
    except Exception:
        raise


def test_desktop_thread_delete_soft_deletes(tmp_path, fake) -> None:
    # _app_root() 要求 <tmp>/config/gateway/<config> 层级；按此布局创建假 app 根。
    config_dir = tmp_path / "app" / "config" / "gateway"
    config_dir.mkdir(parents=True)
    config_path = config_dir / "gateway-config.json"
    config_path.write_text("{}", encoding="utf-8")
    base = make_config(tmp_path)
    config = type(base)(
        **{
            **{f: getattr(base, f) for f in base.__dataclass_fields__},
            "path": str(config_path),
        }
    )
    harness = launch(config, fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        from omnidesk_engine import gateway_threads

        app_root = tmp_path / "app"
        thread_dir = app_root / "threads" / "default"
        thread_dir.mkdir(parents=True)
        thread = {
            "id": "web-abc123",
            "engineSessionId": "sess-engine-1",
            "title": "测试线程",
            "tag": "writing",
            "records": [
                {"turnId": 1, "role": "user", "text": "你好", "at": 1}
            ],
        }
        (thread_dir / "web-abc123.json").write_text(json.dumps(thread, ensure_ascii=False), encoding="utf-8")
        status, deleted, _ = client.request("POST", "/api/sessions/desk-web-abc123/delete", {})
        assert status == 200 and deleted["kind"] == "desktop_thread"
        assert not (thread_dir / "web-abc123.json").exists()
        trash = list((thread_dir / ".trash").glob("web-abc123.*.json"))
        assert len(trash) == 1
        status, missing, _ = client.request("POST", "/api/sessions/desk-web-abc123/delete", {})
        assert status == 404
        assert len(list((thread_dir / ".trash").glob("web-abc123.*.json"))) == 1
    except Exception:
        raise
    finally:
        harness.close()
