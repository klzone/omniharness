#!/usr/bin/env python3
"""随记标签与会话分类的移动端/桌面端无头验收。

静态服务读取 desktop/web/，API 全部为一次性内存桩。不访问真实网络，
不读取真实用户数据，不写入任何持久文件。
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
        "workspace_label": "Demo",
        "workspace_token": "tok-1",
        "sessions": [
            {
                "engine_session_id": "sess-1",
                "workspace_label": "Demo",
                "workspace_token": "tok-1",
                "created_at": NOW - 3600,
                "updated_at": NOW - 60,
                "metadata_valid": True,
                "resume_status": "unverified",
                "title": "移动端会话",
                "category": None,
            }
        ],
    }
]

WORK_RECORD = {
    "id": "wr-1",
    "title": "终端随记",
    "record_date": "2026-12-08",
    "category": "工作记录",
    "tags": ["本地终端", "工作记录"],
    "body": "从本地终端记录的一条随记。",
    "ai_analysis_status": "未解析",
}

CATEGORY_POSTS: list[tuple[str, dict]] = []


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
        if path == "/api/sessions/sess-1/turns":
            return self.json_response(200, {"category": SESSIONS[0]["sessions"][0]["category"], "turns": []})
        if path == "/api/sessions/sess-1/tasks":
            return self.json_response(200, {"records": [], "total": 0})
        if path == "/api/task-records":
            return self.json_response(200, {"records": [], "total": 0})
        if path == "/api/bootstrap":
            return self.json_response(200, {
                "workspaces": [{"name": "Demo", "path": "/tmp/omnidesk-tags-demo"}],
                "engine_initialized": True,
            })
        if path == "/api/work-records":
            return self.json_response(200, {"records": [WORK_RECORD]})
        if path == "/api/work-records/wr-1":
            return self.json_response(200, {"record": WORK_RECORD})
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
        payload = {}
        if length:
            raw = self.rfile.read(length)
            try:
                payload = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                payload = {}
        if path == "/api/init":
            return self.json_response(200, {"engine": {"engine_kind": "web-api"}})
        if path == "/api/sessions/sess-1/category":
            CATEGORY_POSTS.append((path, payload))
            SESSIONS[0]["sessions"][0]["category"] = payload.get("category")
            return self.json_response(200, {"ok": True})
        if path == "/api/sessions/sess-1/recover":
            return self.json_response(200, {
                "engine_session_id": "sess-1",
                "resumed": True,
                "workspace_label": "Demo",
                "workspace_token": "tok-1",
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


def click_view(page, view):
    page.evaluate(
        """(view) => {
          const target = Array.from(document.querySelectorAll('[data-view="' + view + '"]'))
            .find((node) => node.offsetParent !== null);
          if (!target) throw new Error('view button not visible: ' + view);
          target.click();
        }""",
        view,
    )


def open_page(browser, viewport):
    context = browser.new_context(viewport=viewport)
    page = context.new_page()
    page.goto(BASE_URL + "/", wait_until="load")
    wait_for(page, "document.getElementById('app-view').hidden === false")
    wait_for(page, "document.querySelectorAll('#category-select option').length === 4")
    wait_for(page, "document.querySelector('#sessions-list .side-item') !== null")
    return context, page


def check_worklog(page, prefix):
    click_view(page, "notes")
    wait_for(page, "document.getElementById('view-notes').classList.contains('active')")
    wait_for(page, "document.querySelector('#worklog-list .side-item') !== null")
    list_meta = page.locator("#worklog-list .side-item .item-meta").inner_text()
    check(prefix + "_list_meta_has_tags", "本地终端" in list_meta and "工作记录" in list_meta, list_meta)
    page.locator("#worklog-list .side-item").first.click()
    wait_for(page, "document.querySelectorAll('#worklog-detail .tag-pill').length === 2")
    pills = page.locator("#worklog-detail .tag-pill").all_text_contents()
    check(prefix + "_detail_tag_pills", pills == ["本地终端", "工作记录"], pills)
    check(
        prefix + "_detail_tag_wrap",
        page.locator("#worklog-detail .tag-wrap .tag-pill").count() == 2,
    )
    page.locator("#worklog-detail .detail-actions button").filter(has_text="编辑").click()
    wait_for(page, "document.getElementById('od-modal-mask').hidden === false")
    tags_value = page.locator("#od-note-tags").input_value()
    check(
        prefix + "_edit_modal_tags",
        "本地终端" in tags_value and "工作记录" in tags_value,
        tags_value,
    )
    page.locator("#od-modal .od-modal-actions button").first.click()
    wait_for(page, "document.getElementById('od-modal-mask').hidden === true")


def check_category(page, prefix):
    click_view(page, "chat")
    wait_for(page, "document.getElementById('view-chat').classList.contains('active')")
    if prefix == "mobile":
        page.locator("#drawer-button").click()
        wait_for(page, "document.getElementById('side-panel').classList.contains('open')")
        page.locator("#sessions-list .side-group-toggle").filter(has_text="未分类").click()
        wait_for(page, "document.querySelectorAll('#sessions-list .side-group-items:not(.collapsed)').length === 1")
    page.locator("#sessions-list .side-item").filter(has_text="移动端会话").click()
    wait_for(page, "document.getElementById('conversation-title').textContent === '移动端会话'")
    wait_for(page, "document.getElementById('session-category-select').hidden === false")

    select = page.locator("#session-category-select")
    check(prefix + "_category_select_visible", select.is_visible(), str(select.count()))
    check(prefix + "_category_select_default_plain", select.input_value() == "plain", select.input_value())
    selected_label = select.evaluate("node => node.options[node.selectedIndex].text")
    check(prefix + "_category_select_default_label", selected_label == "未分类", selected_label)

    select.select_option("writing")
    wait_for(page, "document.getElementById('session-category-select').value === 'writing'")
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline and not CATEGORY_POSTS:
        time.sleep(0.05)
    check(
        prefix + "_category_post_hit",
        bool(CATEGORY_POSTS) and CATEGORY_POSTS[-1][0] == "/api/sessions/sess-1/category",
        CATEGORY_POSTS,
    )
    check(
        prefix + "_category_post_body",
        bool(CATEGORY_POSTS) and CATEGORY_POSTS[-1][1].get("category") == "writing",
        CATEGORY_POSTS[-1][1] if CATEGORY_POSTS else {},
    )
    wait_for(page, "Array.from(document.querySelectorAll('#sessions-list .group-label')).some((node) => node.textContent === '文案写作')")
    headings = page.locator("#sessions-list .group-label").all_text_contents()
    check(prefix + "_group_heading_update", headings == ["文案写作"], headings)
    wait_for(page, "document.querySelector('.toast') && document.querySelector('.toast').textContent.indexOf('已归类为') >= 0")
    check(
        prefix + "_category_toast",
        "已归类为 文案写作" in page.locator(".toast").inner_text(),
        page.locator(".toast").inner_text(),
    )


def run_viewport(browser, prefix, viewport):
    CATEGORY_POSTS.clear()
    SESSIONS[0]["sessions"][0]["category"] = None
    context, page = open_page(browser, viewport)
    try:
        check_worklog(page, prefix)
        check_category(page, prefix)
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
