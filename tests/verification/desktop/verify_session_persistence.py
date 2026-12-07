#!/usr/bin/env python3
"""网关会话持久化的网页验收。

静态服务读取 desktop/web/，API 由一次性内存桩提供。清空 localStorage，
验证分类来自 /api/sessions，正文来自 /api/sessions/<id>/turns，刷新后仍可恢复。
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
                "title": "工作汇报",
                "category": "weekly",
            },
            {
                "engine_session_id": "sess-2",
                "workspace_label": "工作区 1",
                "workspace_token": "tok-1",
                "created_at": NOW - 1800,
                "updated_at": NOW - 300,
                "metadata_valid": True,
                "resume_status": "unverified",
                "title": "另一会话",
                "category": "writing",
            },
        ],
    }
]

TURNS = {
    "sess-1": [
        {"task_id": "omni-1", "role": "user", "text": "整理本周工作汇报", "at": NOW - 900},
        {
            "task_id": "omni-1",
            "role": "assistant",
            "text": "## 工作汇报\n\n**结论**：本周完成三件事。\n\n- 周一同步\n- 周三交付\n",
            "at": NOW - 800,
        },
    ],
    "sess-2": [
        {"task_id": "omni-2", "role": "user", "text": "另一会话的第一句", "at": NOW - 700},
    ],
}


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
        if path == "/api/sessions/sess-1/tasks":
            return self.json_response(200, {"records": [], "total": 0})
        if path == "/api/sessions/sess-2/tasks":
            return self.json_response(200, {"records": [], "total": 0})
        if path == "/api/sessions/sess-1/turns":
            return self.json_response(200, {"category": "weekly", "turns": TURNS["sess-1"]})
        if path == "/api/sessions/sess-2/turns":
            return self.json_response(200, {"category": "writing", "turns": TURNS["sess-2"]})
        if path == "/api/task-records":
            return self.json_response(200, {"records": [], "total": 0})
        if path == "/api/bootstrap":
            return self.json_response(200, {
                "workspaces": [{"name": "Demo", "path": "/tmp/omnidesk-session-persistence-demo"}],
                "engine_initialized": True,
            })
        if path == "/api/work-records":
            return self.json_response(200, {"records": []})
        if path == "/api/task-items":
            return self.json_response(200, {"items": []})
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
        path = urlsplit(self.path).path
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        if path == "/api/init":
            return self.json_response(200, {"engine": {"engine_kind": "web-api"}})
        if path.endswith("/recover"):
            return self.json_response(200, {})
        return self.json_response(200, {"ok": True})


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


def open_page(browser):
    context = browser.new_context(viewport={"width": 1280, "height": 800})
    page = context.new_page()
    page.goto(BASE_URL + "/", wait_until="load")
    wait_for(page, "document.getElementById('app-view').hidden === false")
    wait_for(page, "document.querySelectorAll('#category-select option').length === 4")
    return context, page


def click_session(page, title: str) -> None:
    page.locator("#sessions-list .side-item").filter(has_text=title).click()
    wait_for(page, "document.getElementById('conversation-title').textContent === " + json.dumps(title))


def check_sidebar_group(page) -> None:
    wait_for(page, "document.querySelectorAll('#sessions-list .side-group-toggle').length === 2")
    headings = page.locator("#sessions-list .side-group-toggle .group-label").all_text_contents()
    check("group_headings", headings == ["工作记录", "文案写作"], headings)
    group_items = page.locator("#sessions-list .side-group-items").first.locator(".side-item .item-title").all_text_contents()
    check("weekly_group_member", group_items == ["工作汇报"], group_items)


def check_messages(page, prefix: str) -> None:
    messages = page.locator("#messages")
    text = messages.inner_text()
    check(prefix + "_user_text", "整理本周工作汇报" in text, text)
    assistant = page.locator("#messages .message.assistant .md-body")
    check(prefix + "_assistant_markdown", assistant.count() == 1 and "结论" in assistant.inner_text(), assistant.inner_text() if assistant.count() else "0")
    check(prefix + "_assistant_strong", page.locator("#messages .message.assistant .md-body strong").count() >= 1)


def main() -> int:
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
            context, page = open_page(browser)
            try:
                check("local_storage_empty", page.evaluate("Object.keys(localStorage).length") == 0)
                check_sidebar_group(page)
                click_session(page, "工作汇报")
                wait_for(page, "document.querySelector('#messages').innerText.includes('整理本周工作汇报')")
                check_messages(page, "loaded")

                click_session(page, "另一会话")
                wait_for(page, "document.querySelector('#messages').innerText.includes('另一会话的第一句')")
                check("switch_other", "另一会话的第一句" in page.locator("#messages").inner_text())

                click_session(page, "工作汇报")
                wait_for(page, "document.querySelector('#messages').innerText.includes('整理本周工作汇报')")
                check_messages(page, "switch_back")

                page.reload(wait_until="load")
                wait_for(page, "document.getElementById('app-view').hidden === false")
                wait_for(page, "document.querySelectorAll('#sessions-list .side-item').length === 2")
                check_sidebar_group(page)
                click_session(page, "工作汇报")
                wait_for(page, "document.querySelector('#messages').innerText.includes('整理本周工作汇报')")
                check_messages(page, "after_reload")
            finally:
                context.close()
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
