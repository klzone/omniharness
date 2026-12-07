#!/usr/bin/env python3
"""会话历史与任务完成按钮的无头验收。

静态服务直接读取 desktop/web/，API 全部由一次性内存桩提供。
不访问真实网络，不读取真实数据，不写入任何持久数据。
"""

from __future__ import annotations

import json
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
WEB_DIR = REPO / "desktop" / "web"

NOW = time.time()

SESSION = {
    "engine_session_id": "sess-1",
    "workspace_label": "Demo",
    "workspace_token": "tok-1",
    "created_at": NOW - 3600,
    "updated_at": NOW - 600,
    "metadata_valid": True,
    "resume_status": "unverified",
    "title": "周报整理",
}

SESSION_TASKS = [
    {
        "omni_task_id": "omni-h1",
        "state": "已完成",
        "created_at": NOW - 300,
        "state_since": NOW - 200,
        "engine_session_id": "sess-1",
        "cancel_phase": "not_requested",
        "persistence": "recorded",
    }
]

TASK_ITEM = {
    "id": "task-1",
    "title": "写周报",
    "state": "待开始",
    "active": True,
    "quadrant": "Q1",
    "importance": "高",
    "due_date": "",
    "sha256": "sha-1",
    "progress_text": "",
    "history": [],
}

TASK_ITEM_STATE = "待开始"
TRANSITION_CALLS: list[dict] = []
SESSION_TASK_REQUESTS = 0
RESULT_TEXT_REQUESTS = 0


def _task_item() -> dict:
    item = dict(TASK_ITEM)
    item["state"] = TASK_ITEM_STATE
    item["active"] = TASK_ITEM_STATE not in ("已完成", "已取消", "已搁置")
    return item


class StubHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def log_message(self, fmt, *args):
        return

    def json_response(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        global SESSION_TASK_REQUESTS, RESULT_TEXT_REQUESTS
        path = urlsplit(self.path).path
        if path == "/api/auth/csrf":
            return self.json_response(200, {"csrf": "test"})
        if path == "/api/models":
            return self.json_response(200, {"models": []})
        if path == "/api/sessions":
            return self.json_response(200, {"groups": [{
                "workspace_label": "Demo",
                "workspace_token": "tok-1",
                "sessions": [SESSION],
            }]})
        if path == "/api/sessions/sess-1/tasks":
            SESSION_TASK_REQUESTS += 1
            return self.json_response(200, {"records": SESSION_TASKS, "total": len(SESSION_TASKS)})
        if path == "/api/task-records":
            return self.json_response(200, {"records": []})
        if path == "/api/tasks/omni-h1/result-text":
            RESULT_TEXT_REQUESTS += 1
            return self.json_response(200, {"content": "## 周报\n已整理"})
        if path == "/api/bootstrap":
            return self.json_response(200, {"workspaces": []})
        if path == "/api/task-items":
            return self.json_response(200, {"items": [_task_item()]})
        if path == "/api/task-items/task-1":
            return self.json_response(200, {"task": _task_item()})
        if path == "/api/work-records":
            return self.json_response(200, {"records": []})
        if path == "/api/knowledge":
            return self.json_response(200, {"tree": {"notes": [], "dirs": {}}})
        if path == "/api/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(b": connected\n\n")
            return
        if path.startswith("/api/"):
            return self.json_response(404, {"error": {"code": "NOT_FOUND", "message": "missing"}})
        return super().do_GET()

    def do_POST(self):
        global TASK_ITEM_STATE
        path = urlsplit(self.path).path
        length = int(self.headers.get("Content-Length") or 0)
        payload = {}
        if length:
            raw = self.rfile.read(length)
            try:
                payload = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                payload = {}
        if path == "/api/task-items/task-1/transition":
            TRANSITION_CALLS.append(payload)
            if payload.get("to_state") == "已完成":
                TASK_ITEM_STATE = "已完成"
            return self.json_response(200, {"task": _task_item()})
        if path == "/api/init":
            return self.json_response(200, {})
        return self.json_response(200, {})


CASES = []
BASE_URL = ""


def check(name, ok, detail=""):
    CASES.append({"name": name, "ok": bool(ok), "detail": detail})
    print("[%s] %s%s" % ("pass" if ok else "fail", name, (" " + str(detail)) if detail else ""))


def wait_for(page, expression, timeout=10000):
    page.wait_for_function("() => " + expression, timeout=timeout)


def headless_shell_path():
    cache = Path.home() / "Library" / "Caches" / "ms-playwright"
    candidates = sorted(cache.glob("chromium_headless_shell-*/chrome-headless-shell-mac-arm64/chrome-headless-shell"))
    return candidates[-1] if candidates else None


def open_page(browser, viewport):
    context = browser.new_context(viewport=viewport)
    page = context.new_page()
    page.goto(BASE_URL + "/", wait_until="load")
    wait_for(page, "document.getElementById('app-view').hidden === false")
    return context, page


def click_session(page, mobile):
    if mobile:
        page.locator("#drawer-button").click()
    page.locator("#sessions-list .side-item").filter(has_text="周报整理").click()
    wait_for(page, "document.getElementById('conversation-title').textContent === '周报整理'")
    wait_for(page, "document.querySelector('#messages').innerText.includes('已整理')")


def check_session_view(page, prefix):
    check(prefix + "_title", page.locator("#conversation-title").inner_text() == "周报整理")
    check(prefix + "_no_duplicate_head", page.locator("#messages .session-head").count() == 0)
    messages = page.locator("#messages").inner_text()
    user_body = page.locator("#messages .message.user .body").first.inner_text()
    check(prefix + "_user_bubble", page.locator("#messages .message.user").count() == 1 and user_body == "周报整理", user_body)
    check(prefix + "_result_markdown", "已整理" in messages, messages)
    check(prefix + "_state_pill", page.locator("#messages .state-pill").first.inner_text() == "已完成")
    check(prefix + "_session_task_requested", SESSION_TASK_REQUESTS >= 1, str(SESSION_TASK_REQUESTS))
    check(prefix + "_result_text_requested", RESULT_TEXT_REQUESTS >= 1, str(RESULT_TEXT_REQUESTS))


def open_task_detail(page):
    page.wait_for_selector("#taskitem-list .side-item", timeout=10000)
    page.locator("#taskitem-list .side-item").filter(has_text="写周报").click()
    wait_for(page, "(document.querySelector('#taskitem-detail h2') || {}).textContent === '写周报'")


def reset_task_state():
    global TASK_ITEM_STATE
    TASK_ITEM_STATE = "待开始"
    TRANSITION_CALLS.clear()


def check_task_completion(page, prefix):
    complete = page.locator("#taskitem-detail .detail-actions button").filter(has_text="完成任务")
    check(prefix + "_complete_button", complete.count() == 1, str(complete.count()))
    box = complete.bounding_box() or {}
    check(prefix + "_complete_hotspot", box.get("height", 0) >= 44, "%sx%s" % (box.get("width"), box.get("height")))
    complete.click()
    wait_for(page, "document.querySelector('#taskitem-detail .d-meta').textContent.trim().startsWith('已完成')")
    check(prefix + "_transition_posted", len(TRANSITION_CALLS) == 1, str(TRANSITION_CALLS))
    if TRANSITION_CALLS:
        check(prefix + "_transition_target", TRANSITION_CALLS[0].get("to_state") == "已完成", TRANSITION_CALLS[0])
    check(prefix + "_state_after", page.locator("#taskitem-detail .d-meta").inner_text().startswith("已完成"))
    check(prefix + "_button_hidden_after", page.locator("#taskitem-detail .detail-actions button").filter(has_text="完成任务").count() == 0)


def desktop_checks(browser):
    context, page = open_page(browser, {"width": 1280, "height": 800})
    try:
        check("desktop_capsule_chat_hidden", not page.locator("#model-capsule").is_visible())
        page.locator("#view-switcher [data-view='tasks']").click()
        wait_for(page, "document.getElementById('view-tasks').classList.contains('active')")
        check("desktop_capsule_tasks_visible", page.locator("#model-capsule").is_visible())

        click_session(page, mobile=False)
        check_session_view(page, "desktop")

        page.locator("#view-switcher [data-view='tasks']").click()
        open_task_detail(page)
        check_task_completion(page, "desktop")
    finally:
        context.close()


def mobile_checks(browser):
    reset_task_state()
    context, page = open_page(browser, {"width": 390, "height": 844})
    try:
        check("mobile_capsule_chat_hidden", not page.locator("#model-capsule").is_visible())
        page.locator("#view-switcher-mobile [data-view='tasks']").click()
        wait_for(page, "document.getElementById('view-tasks').classList.contains('active')")
        capsule = page.locator("#model-capsule")
        check("mobile_capsule_state_shown", page.evaluate("document.getElementById('model-capsule').hidden") is False)
        check("mobile_capsule_css_hidden", not capsule.is_visible())

        page.locator("#view-switcher-mobile [data-view='chat']").click()
        click_session(page, mobile=True)
        check_session_view(page, "mobile")

        page.locator("#view-switcher-mobile [data-view='tasks']").click()
        open_task_detail(page)
        check_task_completion(page, "mobile")
    finally:
        context.close()


def main():
    global BASE_URL
    server = ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    BASE_URL = "http://127.0.0.1:%d" % server.server_address[1]
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as playwright:
            shell = headless_shell_path()
            if shell is None:
                raise RuntimeError("未找到 chromium_headless_shell")
            browser = playwright.chromium.launch(headless=True, executable_path=str(shell))
            try:
                desktop_checks(browser)
                mobile_checks(browser)
            finally:
                browser.close()
    except Exception as exc:
        check("harness_exception", False, repr(exc))
    finally:
        server.shutdown()
        server.server_close()

    failed = [case for case in CASES if not case["ok"]]
    print("\n%s：%d 项通过，%d 项失败" % ("PASS" if not failed else "FAIL", len(CASES) - len(failed), len(failed)))
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
