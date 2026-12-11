#!/usr/bin/env python3
"""OD-WT-900 移动端写作静态验收。

证据等级：静态源码断言；交互流程另由 /tmp Playwright 冒烟脚本实跑，不入库。
"""

from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
ENGINE = REPO / "engine" / "omnidesk_engine"
WEB = REPO / "desktop" / "web"

CASES: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CASES.append((name, bool(ok), detail))


def main() -> int:
    module = (ENGINE / "gateway_writing.py").read_text(encoding="utf-8")
    gateway = (ENGINE / "web_gateway.py").read_text(encoding="utf-8")
    html = (WEB / "index.html").read_text(encoding="utf-8")
    app = (WEB / "app.js").read_text(encoding="utf-8")
    css = (WEB / "style.css").read_text(encoding="utf-8")
    tests = (REPO / "tests" / "gateway" / "test_writing_api.py").read_text(encoding="utf-8")

    check("writing_module_exists", (ENGINE / "gateway_writing.py").is_file())
    check(
        "writing_module_contract",
        all(
            token in module
            for token in (
                "def list_tasks",
                "def task_detail",
                "def quick_start",
                "def save_draft",
                "def update_title",
                "DRAFT_SCHEMA",
            )
        ),
    )
    check("writing_routes", all(route in gateway for route in (
        '"writing-tasks"', '"writing-quick-start"', '"writing-task"', '"writing-draft"', '"writing-title"',
    )))
    check("writing_dispatch", "_dispatch_writing" in gateway and 'kind.startswith("writing-")' in gateway)
    check(
        "writing_assistant_api",
        "list_assistant_messages" in module
        and "append_assistant_message" in module
        and 'segments[4] == "assistant"' in gateway
        and '"writing-assistant"' in gateway,
    )
    check(
        "writing_websearch_api",
        (ENGINE / "gateway_websearch.py").is_file()
        and "search_web" in (ENGINE / "gateway_websearch.py").read_text(encoding="utf-8")
        and '"writing-search"' in gateway
        and "/api/writing/search" in app,
    )
    check("writing_redline_gate", "gate_gateway_write_fields" in gateway and "writing-draft" in gateway)
    check(
        "writing_no_hard_delete",
        "unlink(" not in module
        and "rmtree(" not in module
        and "soft_delete_to_trash" in module
        and "os.replace" in module,
    )
    check("writing_atomic_write", "write_replace_atomically" in module)
    check("writing_id_guard", "_ID_RE" in module and "../" not in module)

    check("web_view_present", 'id="view-writing"' in html)
    check("web_nav_writing", html.count('data-view="writing"') >= 3)
    check("web_entry_paper", 'id="writing-seed"' in html and 'id="writing-start"' in html)
    check("web_shelf", 'id="writing-shelf"' in html and 'id="writing-empty"' in html)
    check("web_editor", all(token in html for token in ('id="writing-title"', 'id="writing-body"', 'id="writing-mode-chip"')))
    check("web_autosave", "scheduleWritingSave" in app and "saveWritingDraft" in app and "1200" in app)
    check("web_optimistic_conflict", "base_version" in app and "版本冲突" in app)
    check("web_title_save", "saveWritingTitle" in app and "/title" in app)
    check("web_mode_toggle", "toggleWritingMode" in app and "严肃材料" in app)
    check("web_chat_handoff", "gotoWritingChat" in app and "prompt-input" in app)
    check("web_worklog_handoff", "pickWorkRecordForWriting" in app and "/api/work-records/" in app)
    check(
        "web_ai_assistant",
        all(token in html for token in ('id="writing-assistant"', 'id="writing-assistant-messages"', 'id="writing-assistant-form"'))
        and all(token in app for token in (
            "openWritingAssistant", "sendWritingAssistant", "writingAssistantPrompt",
            "writingAssistantInsert", "stopWritingAssistant", "scheduleRenderWritingAssistant",
            "searchWritingMaterials", "runWritingQuickAction",
        ))
        and "state.writingAssistant.taskId" in app
        and "text_delta" in app
        and "插入正文" in app and "替换选中" in app,
    )
    check("web_ai_assistant_css", ".wa-sheet" in css and ".wa-messages" in css and ".wa-compose" in css)
    check(
        "web_ai_assistant_history_and_model",
        "loadWritingAssistantHistory" in app
        and "appendWritingAssistantHistory" in app
        and "/assistant" in app
        and 'id="writing-model-select"' in html
        and 'id="writing-effort-select"' in html
        and "populateWritingEfforts" in app
        and "writingCategoryKey" in app
        and "先查我的知识库" in html
        and "写提纲" in html,
    )
    check("web_ai_quick_persist", "quick.hidden = assistant.busy" in app)
    check(
        "web_search_knowledge_then_web",
        app.index("【知识库检索】") < app.index("【互联网检索】") < app.index("/api/writing/search")
        and "没有找到相关知识库条目" in app
        and "联网检索没有返回结果" in app,
    )
    check("web_exports_download", "showWritingExports" in app and "已导出" in html)
    check("web_css", all(cls in css for cls in (".writing-paper", ".writing-shelf", ".writing-body")))
    check("gateway_tests", "test_writing_http_flow" in tests and "test_draft_save_and_optimistic_conflict" in tests)
    check("asset_cache_bump", "app.js?v=20261211a" in html)
    check(
        "writing_delete_api",
        "def delete_task" in module
        and "soft_delete_to_trash" in module
        and '"writing-delete"' in gateway
        and 'writing_id) + "/delete"' in app
        and "deleteWritingTask" in app,
    )
    sessions_module = (ENGINE / "gateway_sessions.py").read_text(encoding="utf-8")
    threads_module = (ENGINE / "gateway_threads.py").read_text(encoding="utf-8")
    check(
        "session_delete_api",
        "def delete_session" in sessions_module
        and '"session-delete"' in gateway
        and "soft_delete_thread" in threads_module
        and "deleteSession" in app
        and "/api/sessions/" in app,
    )

    failed = [item for item in CASES if not item[1]]
    for name, ok, detail in CASES:
        print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    print("cases=%d failures=%d" % (len(CASES), len(failed)))
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
