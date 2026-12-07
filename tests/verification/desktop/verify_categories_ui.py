#!/usr/bin/env python3
"""Web 端会话分类选择与侧栏分组的无头验收。

静态服务读取 desktop/web/，API 全部为一次性内存桩。不访问真实网络，
不读取真实数据，不写入持久数据。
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

CATEGORIES = [
    {"key": "plain", "label": "未分类", "folder": None, "vault": None},
    {"key": "weekly", "label": "工作记录", "folder": "weekly-report", "vault": None},
    {"key": "writing", "label": "文案写作", "folder": "material-writing", "vault": None},
    {"key": "project", "label": "项目跟进", "folder": "project-management", "vault": None},
]

SESSIONS = [
    {
        "workspace_label": "工作区 1",
        "workspace_token": "tok-1",
        "sessions": [
            {
                "engine_session_id": "sess-1",
                "workspace_label": "工作区 1",
                "workspace_token": "tok-1",
                "created_at": NOW - 3600,
                "updated_at": NOW - 600,
                "metadata_valid": True,
                "resume_status": "unverified",
                "title": "A",
            }
        ],
    },
    {
        "workspace_label": "工作区 2",
        "workspace_token": "tok-2",
        "sessions": [
            {
                "engine_session_id": "sess-2",
                "workspace_label": "工作区 2",
                "workspace_token": "tok-2",
                "created_at": NOW - 1800,
                "updated_at": NOW - 300,
                "metadata_valid": True,
                "resume_status": "unverified",
                "title": "B",
            }
        ],
    },
]

TASK_REQUESTS: list[dict] = []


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
        path = urlsplit(self.path).path
        if path == "/api/auth/csrf":
            return self.json_response(200, {"csrf": "test"})
        if path == "/api/models":
            return self.json_response(200, {"models": []})
        if path == "/api/profiles":
            return self.json_response(200, {
                "current": "professional",
                "standard": "omnidesk-base",
                "options": [
                    {"name": "omnidesk-base", "label": "基础标准", "standard": True},
                    {"name": "professional", "label": "专业", "standard": False},
                ],
                "saved_out_of_whitelist": False,
            })
        if path == "/api/categories":
            return self.json_response(200, {
                "profile": "professional",
                "categories": CATEGORIES,
                "source": "file",
            })
        if path == "/api/sessions":
            return self.json_response(200, {"groups": SESSIONS})
        if path == "/api/task-records":
            return self.json_response(200, {"records": [], "total": 0})
        if path == "/api/bootstrap":
            return self.json_response(200, {
                "workspaces": [{"name": "Demo", "path": "/tmp/omnidesk-categories-demo"}],
                "engine_initialized": True,
            })
        if path == "/api/work-records":
            return self.json_response(200, {"records": []})
        if path == "/api/task-items":
            return self.json_response(200, {"items": []})
        if path == "/api/knowledge":
            return self.json_response(200, {"tree": {"notes": [], "dirs": {}}})
        if path == "/api/tasks/omni-3/status":
            return self.json_response(200, {
                "omni_task_id": "omni-3",
                "status": "running",
                "last_event_seq": 0,
                "engine_session_id": "sess-3",
                "pending_approvals": 0,
            })
        if path == "/api/tasks/omni-3/result-text":
            return self.json_response(200, {"content": ""})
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
        path = urlsplit(self.path).path
        length = int(self.headers.get("Content-Length") or 0)
        payload = {}
        if length:
            raw = self.rfile.read(length)
            try:
                payload = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                payload = {}
        if path == "/api/init":
            return self.json_response(200, {"engine": {"engine_kind": "web-api"}})
        if path == "/api/tasks":
            TASK_REQUESTS.append(payload)
            return self.json_response(200, {
                "omni_task_id": "omni-3",
                "status": "queued",
                "engine_session_id": "sess-3",
                "session_mode": "new",
            })
        return self.json_response(200, {})


CASES: list[dict] = []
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
    context.add_init_script(
        "localStorage.setItem('omnidesk.sessionCategories', JSON.stringify({\"sess-1\":\"writing\",\"sess-2\":\"weekly\"}));"
    )
    page = context.new_page()
    page.goto(BASE_URL + "/", wait_until="load")
    wait_for(page, "document.getElementById('app-view').hidden === false")
    wait_for(page, "document.querySelectorAll('#category-select option').length === 4")
    wait_for(page, "document.querySelectorAll('#sessions-list .side-group-toggle').length === 2")
    return context, page


def check_categories(page, prefix):
    select = page.locator("#category-select")
    check(prefix + "_select_visible", select.count() == 1 and select.is_visible(), str(select.count()))
    check(prefix + "_select_default", select.input_value() == "plain", select.input_value())
    labels = page.locator("#category-select option").all_text_contents()
    keys = page.locator("#category-select option").evaluate_all("nodes => nodes.map(n => n.value)")
    check(prefix + "_option_count", len(labels) == 4, str(len(labels)))
    check(prefix + "_option_labels", labels == ["未分类", "工作记录", "文案写作", "项目跟进"], labels)
    check(prefix + "_option_values", keys == ["plain", "weekly", "writing", "project"], keys)

    headings = page.locator("#sessions-list .side-group-toggle .group-label").all_text_contents()
    check(prefix + "_group_headings", headings == ["工作记录", "文案写作"], headings)
    if prefix == "desktop":
        visible_titles = page.locator("#sessions-list .side-item:visible .item-title").all_text_contents()
        check(prefix + "_group_members", sorted(visible_titles) == ["A", "B"], visible_titles)
    else:
        page.locator("#drawer-button").click()
        wait_for(page, "document.getElementById('side-panel').classList.contains('open')")
        collapsed = page.locator("#sessions-list .side-group-items.collapsed").count()
        items = page.locator("#sessions-list .side-item:visible").count()
        check(
            prefix + "_collapsed_by_default",
            collapsed == 2 and items == 0,
            "collapsed=%d items=%d" % (collapsed, items),
        )
        page.locator("#sessions-list .side-group-toggle").filter(has_text="工作记录").click()
        wait_for(page, "document.querySelectorAll('#sessions-list .side-group-items:not(.collapsed)').length === 1")
        check(prefix + "_expand_group", page.locator("#sessions-list").inner_text().find("B") >= 0)
        check(prefix + "_priority_hidden", page.locator("#priority-tasks").is_hidden())
    page.locator("#session-search").fill("A")
    wait_for(page, "document.querySelectorAll('#sessions-list .side-group-toggle').length === 1")
    check(prefix + "_search_filters", page.locator("#sessions-list .group-label").inner_text() == "文案写作")
    page.locator("#session-search").fill("不存在的会话")
    wait_for(page, "document.querySelector('#sessions-list .side-empty') !== null")
    check(prefix + "_search_empty", "没有匹配的会话" in page.locator("#sessions-list").inner_text())
    page.locator("#session-search").fill("")
    check(
        prefix + "_workspace_hidden",
        page.locator("#workspace-capsule").is_hidden()
        and page.locator("#workspace-mobile-capsule").is_hidden(),
        "single workspace should not render selectors",
    )


def check_submit(page, prefix):
    page.locator("#category-select").select_option("writing")
    page.locator("#prompt-input").fill("分类提交测试")
    page.locator("#prompt-input").press("Enter")
    wait_for(
        page,
        "JSON.parse(localStorage.getItem('omnidesk.sessionCategories') || '{}')['sess-3'] === 'writing'",
    )
    stored = page.evaluate("JSON.parse(localStorage.getItem('omnidesk.sessionCategories') || '{}')")
    check(prefix + "_session_category_stored", stored.get("sess-3") == "writing", stored)
    check(prefix + "_existing_categories_kept", stored.get("sess-1") == "writing" and stored.get("sess-2") == "weekly", stored)
    body = TASK_REQUESTS[-1] if TASK_REQUESTS else {}
    check(prefix + "_body_with_category", TASK_REQUESTS and body.get("category") == "writing", body)


def run_viewport(browser, prefix, viewport):
    TASK_REQUESTS.clear()
    context, page = open_page(browser, viewport)
    try:
        check_categories(page, prefix)
        check_submit(page, prefix)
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
                run_viewport(browser, "mobile", {"width": 390, "height": 844})
                run_viewport(browser, "desktop", {"width": 1280, "height": 800})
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
