"""移动端写作适配层测试：快速起稿、详情、草稿乐观锁与标题。"""

import hashlib
from pathlib import Path

import pytest

from omnidesk_engine import gateway_export, gateway_materials, gateway_writing, gateway_websearch
from omnidesk_engine.web_gateway import resolve_route
from .conftest import launch, make_config


def test_quick_start_creates_compatible_files(tmp_path: Path) -> None:
    detail = gateway_writing.quick_start(
        tmp_path / "写作",
        {"seed_text": "今天想复盘一次真实的项目交付。", "title": ""},
        now=1_780_600_000.0,
    )
    writing_id = detail["task"]["writing_id"]
    assert writing_id.startswith("w-")
    assert detail["task"]["status"] == "写作中"
    assert detail["task"]["quick_start"] is True
    assert detail["outline"]["sections"][0]["heading"] == "正文"
    assert detail["sections"] == [{"section_no": 1, "content": ""}]
    assert detail["base_version"] == 1
    task_raw = (tmp_path / "写作" / (writing_id + ".md")).read_text(encoding="utf-8")
    assert 'schema: "omnidesk.writing.v1"' in task_raw
    assert "quick_start: true" in task_raw
    outline_raw = (tmp_path / "写作" / writing_id / "outline.md").read_text(encoding="utf-8")
    assert outline_raw.startswith("---\n")
    assert 'kind: "outline"' in outline_raw and "version: 1" in outline_raw
    assert (tmp_path / "写作" / writing_id / "versions" / "v1_outline-confirmed.md").is_file()
    manifest = (tmp_path / "写作" / writing_id / "manifest.json").read_text(encoding="utf-8")
    assert '"current_version": 1' in manifest


def test_draft_save_and_optimistic_conflict(tmp_path: Path) -> None:
    detail = gateway_writing.quick_start(tmp_path / "写作", {"seed_text": "想法"}, now=1_780_600_000.0)
    writing_id = detail["task"]["writing_id"]
    receipt = gateway_writing.save_draft(
        tmp_path / "写作",
        writing_id,
        {"base_version": 1, "sections": [{"section_no": 1, "content": "第一段正文。"}]},
    )
    assert receipt["has_conflict"] is False
    loaded = gateway_writing.task_detail(tmp_path / "写作", writing_id)
    assert loaded["sections"][0]["content"] == "第一段正文。"
    assert loaded["base_version"] == 1
    with pytest.raises(gateway_writing.WritingConflictError):
        gateway_writing.save_draft(
            tmp_path / "写作",
            writing_id,
            {"base_version": 7, "sections": [{"section_no": 1, "content": "覆盖"}]},
        )


def test_draft_rejects_unknown_section(tmp_path: Path) -> None:
    detail = gateway_writing.quick_start(tmp_path / "写作", {}, now=1_780_600_000.0)
    writing_id = detail["task"]["writing_id"]
    with pytest.raises(gateway_writing.WritingStoreError):
        gateway_writing.save_draft(
            tmp_path / "写作",
            writing_id,
            {"base_version": 1, "sections": [{"section_no": 9, "content": "越界"}]},
        )


def test_title_update_preserves_extension_fields(tmp_path: Path) -> None:
    detail = gateway_writing.quick_start(tmp_path / "写作", {}, now=1_780_600_000.0)
    writing_id = detail["task"]["writing_id"]
    path = tmp_path / "写作" / (writing_id + ".md")
    raw = path.read_text(encoding="utf-8")
    raw = raw.replace("quick_start: true", "quick_start: true\nmodel_preference_provider: \"custom\"")
    path.write_text(raw, encoding="utf-8")
    updated = gateway_writing.update_title(tmp_path / "写作", writing_id, {"title": "新的标题"})
    assert updated["task"]["title"] == "新的标题"
    new_raw = path.read_text(encoding="utf-8")
    assert 'model_preference_provider: "custom"' in new_raw
    assert "| 编辑 | 标题" in new_raw
    outline_path = tmp_path / "写作" / writing_id / "outline.md"
    outline_raw = outline_path.read_text(encoding="utf-8")
    assert "# 新的标题" in outline_raw
    detail = gateway_writing.task_detail(tmp_path / "写作", writing_id)
    assert detail["outline"]["title"] == "新的标题"
    front, body = outline_raw[4:].split("\n---\n\n", 1)
    expected = hashlib.sha256(body.rstrip("\n").encode("utf-8")).hexdigest()
    assert ('content_sha256: "%s"' % expected) in front


def test_writing_sources_are_shared_materials(tmp_path: Path) -> None:
    writing_root = tmp_path / "写作"
    materials_root = tmp_path / "素材篮"
    detail = gateway_writing.quick_start(writing_root, {"seed_text": "来源测试"}, now=1_780_600_000.0)
    writing_id = detail["task"]["writing_id"]

    listing = gateway_materials.add_sources(
        materials_root,
        writing_root,
        writing_id,
        {
            "sources": [
                {
                    "title": "合成来源一",
                    "content": "这是移动端加入的合成来源正文。",
                    "source_type": "knowledge",
                    "source_id": "kb-1",
                    "source_location": "知识库/概念/合成.md",
                    "tags": ["移动端"],
                },
                {
                    "title": "合成来源二",
                    "content": "第二条合成来源。",
                    "source_type": "user",
                    "source_location": "用户粘贴",
                },
            ]
        },
        now=1_780_600_100.0,
    )
    assert listing["total"] == 2
    material_ids = [item["material_id"] for item in listing["sources"]]
    assert len(set(material_ids)) == 2
    for material_id in material_ids:
        raw = (materials_root / (material_id + ".md")).read_text(encoding="utf-8")
        assert 'schema: "omnidesk.material.v1"' in raw
        assert 'review_status: "已确认"' in raw
    task = gateway_writing.task_detail(writing_root, writing_id)["task"]
    assert task["selected_material_ids"] == material_ids

    # 同一来源再次加入应跳过，不产生重复素材。
    again = gateway_materials.add_sources(
        materials_root,
        writing_root,
        writing_id,
        {
            "title": "合成来源一",
            "content": "这是移动端加入的合成来源正文。",
            "source_type": "knowledge",
            "source_id": "kb-1",
            "source_location": "知识库/概念/合成.md",
        },
        now=1_780_600_200.0,
    )
    assert again["total"] == 2
    assert again["skipped"] == ["合成来源一"]

    removed = gateway_materials.remove_source(
        materials_root, writing_root, writing_id, material_ids[0], now=1_780_600_300.0
    )
    assert removed["total"] == 1
    task = gateway_writing.task_detail(writing_root, writing_id)["task"]
    assert task["selected_material_ids"] == [material_ids[1]]


def test_writing_sources_reject_empty_body(tmp_path: Path) -> None:
    writing_root = tmp_path / "写作"
    materials_root = tmp_path / "素材篮"
    detail = gateway_writing.quick_start(writing_root, {}, now=1_780_600_000.0)
    writing_id = detail["task"]["writing_id"]
    result = gateway_materials.add_sources(
        materials_root,
        writing_root,
        writing_id,
        {"title": "空来源", "content": "   "},
        now=1_780_600_100.0,
    )
    assert result["total"] == 0
    assert result["failed"]


def test_writing_export_docx_and_pdf(tmp_path: Path) -> None:
    writing_root = tmp_path / "写作"
    app_root = tmp_path / "app"
    detail = gateway_writing.quick_start(
        writing_root,
        {"seed_text": "导出测试", "title": "导出测试材料"},
        now=1_780_600_000.0,
    )
    writing_id = detail["task"]["writing_id"]
    gateway_writing.save_draft(
        writing_root,
        writing_id,
        {"base_version": 1, "sections": [{"section_no": 1, "content": "第一段导出正文。\n\n第二段导出正文。"}]},
    )
    docx = gateway_export.export_writing(
        writing_root, app_root, writing_id, "docx", now=1_780_600_100.0
    )
    docx_path = app_root / "exports" / "写作" / docx["rel_path"]
    assert docx_path.is_file() and docx_path.stat().st_size > 0
    assert docx_path.suffix == ".docx"
    pdf = gateway_export.export_writing(
        writing_root, app_root, writing_id, "pdf", now=1_780_600_200.0
    )
    pdf_path = app_root / "exports" / "写作" / pdf["rel_path"]
    assert pdf_path.is_file() and pdf_path.stat().st_size > 0
    assert pdf_path.suffix == ".pdf"


def test_list_tasks_has_preview_and_words(tmp_path: Path) -> None:
    detail = gateway_writing.quick_start(tmp_path / "写作", {}, now=1_780_600_000.0)
    writing_id = detail["task"]["writing_id"]
    gateway_writing.save_draft(
        tmp_path / "写作",
        writing_id,
        {"base_version": 1, "sections": [{"section_no": 1, "content": "第一句。\n第二句。"}]},
    )
    listing = gateway_writing.list_tasks(tmp_path / "写作")
    assert listing["broken"] == 0
    assert listing["items"][0]["preview"].startswith("第一句。")
    assert listing["items"][0]["words"] > 0


def test_path_traversal_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(gateway_writing.WritingStoreError):
        gateway_writing.task_detail(tmp_path / "写作", "../escape")


def test_assistant_history_roundtrip(tmp_path: Path) -> None:
    detail = gateway_writing.quick_start(tmp_path / "写作", {}, now=1_780_600_000.0)
    writing_id = detail["task"]["writing_id"]
    gateway_writing.append_assistant_message(
        tmp_path / "写作", writing_id, {"role": "user", "text": "帮我想个开头"}
    )
    gateway_writing.append_assistant_message(
        tmp_path / "写作", writing_id, {"role": "assistant", "text": "可以先写一个具体场景。", "model": "m1"}
    )
    history = gateway_writing.list_assistant_messages(tmp_path / "写作", writing_id)
    assert [item["role"] for item in history["messages"]] == ["user", "assistant"]
    assert history["messages"][0]["text"] == "帮我想个开头"
    assert history["messages"][1]["model"] == "m1"
    log = (tmp_path / "写作" / writing_id / "assistant.jsonl").read_text(encoding="utf-8")
    assert '"role": "user"' in log and '"at":' in log
    with pytest.raises(gateway_writing.WritingStoreError):
        gateway_writing.append_assistant_message(
            tmp_path / "写作", writing_id, {"role": "system", "text": "x"}
        )


def test_writing_routes_resolve() -> None:
    assert resolve_route(["api", "writing", "tasks"]).kind == "writing-tasks"
    assert resolve_route(["api", "writing", "quick-start"]).kind == "writing-quick-start"
    route = resolve_route(["api", "writing", "tasks", "w-1-2-3"])
    assert route is not None and route.kind == "writing-task"
    route = resolve_route(["api", "writing", "tasks", "w-1-2-3", "draft"])
    assert route is not None and route.kind == "writing-draft"
    route = resolve_route(["api", "writing", "tasks", "w-1-2-3", "assistant"])
    assert route is not None and route.kind == "writing-assistant"
    route = resolve_route(["api", "writing", "tasks", "w-1-2-3", "sources"])
    assert route is not None and route.kind == "writing-sources"
    route = resolve_route(["api", "writing", "tasks", "w-1-2-3", "sources", "remove"])
    assert route is not None and route.kind == "writing-source-remove"
    route = resolve_route(["api", "writing", "tasks", "w-1-2-3", "export"])
    assert route is not None and route.kind == "writing-export"
    assert resolve_route(["api", "writing", "search"]).kind == "writing-search"
    assert resolve_route(["api", "writing", "tasks", "../escape"]) is None


def test_websearch_parse_output() -> None:
    items, note = gateway_websearch.parse_search_output(
        "## Search Results (1 results, 10ms)\n\n### 1. 标题一\n- **URL**: https://example.com/a\n- 摘要文字 date: Oct 17, 2022\n"
    )
    assert note is None
    assert items == [
        {
            "title": "标题一",
            "url": "https://example.com/a",
            "snippet": "摘要文字",
            "date": "Oct 17, 2022",
        }
    ]
    empty, note = gateway_websearch.parse_search_output("## Search Results (0 results, 88ms)\n")
    assert empty == [] and "0 results" in note


def test_writing_search_http(monkeypatch, tmp_path, fake) -> None:
    monkeypatch.setattr(
        gateway_websearch,
        "search_web",
        lambda query, count: {"query": query, "items": [{"title": "网页", "url": "https://example.com", "snippet": "摘要", "date": None}], "note": None},
    )
    harness = launch(make_config(tmp_path), fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, payload, _ = client.request(
            "POST", "/api/writing/search", {"query": "测试检索", "max_results": 3}
        )
        assert status == 200
        assert payload["items"][0]["title"] == "网页"
    finally:
        harness.close()


def test_writing_sources_http_flow(tmp_path, fake) -> None:
    harness = launch(make_config(tmp_path), fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, created, _ = client.request(
            "POST", "/api/writing/quick-start", {"seed_text": "移动端来源流程"}
        )
        assert status == 200
        writing_id = created["task"]["writing_id"]
        status, added, _ = client.request(
            "POST",
            "/api/writing/tasks/" + writing_id + "/sources",
            {
                "title": "合成移动端来源",
                "content": "这是一段用于移动端来源流程的合成正文。",
                "source_type": "knowledge",
                "source_id": "kb-mobile-1",
                "source_location": "知识库/概念/合成.md",
            },
        )
        assert status == 200
        assert added["total"] == 1
        material_id = added["sources"][0]["material_id"]
        assert added["sources"][0]["content"].startswith("这是一段")
        status, listing, _ = client.request(
            "GET", "/api/writing/tasks/" + writing_id + "/sources"
        )
        assert status == 200 and listing["total"] == 1
        status, removed, _ = client.request(
            "POST",
            "/api/writing/tasks/" + writing_id + "/sources/remove",
            {"material_id": material_id},
        )
        assert status == 200 and removed["total"] == 0
    finally:
        harness.close()


def test_writing_http_flow(tmp_path, fake) -> None:
    harness = launch(make_config(tmp_path), fake)
    client = harness.client()
    try:
        assert client.login()[0] == 200
        status, created, _ = client.request(
            "POST", "/api/writing/quick-start", {"seed_text": "移动端想法"}
        )
        assert status == 200
        writing_id = created["task"]["writing_id"]
        status, listing, _ = client.request("GET", "/api/writing/tasks")
        assert status == 200 and listing["items"][0]["writing_id"] == writing_id
        status, detail, _ = client.request(
            "GET", "/api/writing/tasks/" + writing_id
        )
        assert status == 200 and detail["base_version"] == 1
        status, receipt, _ = client.request(
            "POST",
            "/api/writing/tasks/" + writing_id + "/draft",
            {"base_version": 1, "sections": [{"section_no": 1, "content": "手机草稿"}]},
        )
        assert status == 200 and receipt["has_conflict"] is False
        status, detail, _ = client.request(
            "GET", "/api/writing/tasks/" + writing_id
        )
        assert detail["sections"][0]["content"] == "手机草稿"
        status, payload, _ = client.request(
            "POST",
            "/api/writing/tasks/" + writing_id + "/draft",
            {"base_version": 9, "sections": [{"section_no": 1, "content": "覆盖"}]},
        )
        assert status == 409 and payload["error"]["code"] == "CONFLICT"
        assert payload["error"]["detail"]["current_version"] == 1
        status, updated, _ = client.request(
            "POST",
            "/api/writing/tasks/" + writing_id + "/title",
            {"title": "手机改题"},
        )
        assert status == 200 and updated["task"]["title"] == "手机改题"
        status, _, _ = client.request(
            "POST",
            "/api/writing/tasks/" + writing_id + "/assistant",
            {"role": "user", "text": "帮我续写"},
        )
        assert status == 200
        status, history, _ = client.request(
            "GET", "/api/writing/tasks/" + writing_id + "/assistant"
        )
        assert status == 200 and history["messages"][-1]["text"] == "帮我续写"
        status, bad_max, _ = client.request(
            "POST",
            "/api/writing/search",
            {"query": "合规检查", "max_results": "not-a-number"},
        )
        assert status == 400 and bad_max["error"]["code"] == "invalid_argument"
        status, deleted, _ = client.request(
            "POST", "/api/writing/tasks/" + writing_id + "/delete", {}
        )
        assert status == 200 and deleted["writing_id"] == writing_id
        assert ".trash" in deleted["task_trash"]
        status, listing, _ = client.request("GET", "/api/writing/tasks")
        assert status == 200
        assert all(item["writing_id"] != writing_id for item in listing["items"])
    finally:
        harness.close()
