#!/usr/bin/env python3
"""M5 无头验收：知识库下载按钮、素材上传/列表与 5 域同步概览。

静态服务直接读取 desktop/web/，API 全部由一次性内存桩提供。
不访问真实网络，不读取真实知识库，不写入任何持久数据。
"""

from __future__ import annotations

import base64
import json
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
WEB_DIR = REPO / "desktop" / "web"

NOW = time.time()

NOTES = {
    "a.md": {
        "rel_path": "a.md",
        "path": "a.md",
        "title": "笔记 A",
        "body": "这是笔记 A 的正文。",
        "meta": {"tags": ["测试"], "date": "2026-12-07"},
        "sha256": "sha-a",
    }
}

TREE = {
    "notes": [{"path": "a.md", "title": "笔记 A", "excerpt": "笔记 A 摘要"}],
    "dirs": {},
}

MATERIALS = [
    {"rel_path": "cover.png", "size": 12345, "mtime": NOW - 1800},
    {"rel_path": "报告.pdf", "size": 2 * 1024 * 1024, "mtime": NOW - 7200},
]

WRITING = [
    {"rel_path": "草稿.md", "size": 2048, "mtime": NOW - 10800},
]


def _scope_items(scope: str) -> list[dict]:
    if scope == "materials":
        return MATERIALS
    if scope == "writing":
        return WRITING
    return []


SYNC_COUNTS = {
    "knowledge": 2,
    "writing": 1,
    "worklog": 3,
    "tasks": 4,
    "materials": 2,
}

SYNC_STATUS = 200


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
        parsed = urlsplit(self.path)
        path = parsed.path
        if path == "/api/auth/csrf":
            return self.json_response(200, {"csrf": "test"})
        if path == "/api/models":
            return self.json_response(200, {"models": []})
        if path == "/api/sessions":
            return self.json_response(200, {"groups": []})
        if path == "/api/task-records":
            return self.json_response(200, {"records": []})
        if path == "/api/bootstrap":
            return self.json_response(200, {"workspaces": []})
        if path == "/api/task-items":
            return self.json_response(200, {"items": []})
        if path == "/api/work-records":
            return self.json_response(200, {"records": []})
        if path == "/api/knowledge":
            return self.json_response(200, {"tree": TREE})
        if path == "/api/files/list":
            scope = parse_qs(parsed.query).get("scope", [""])[-1]
            return self.json_response(200, {"items": _scope_items(scope)})
        if path == "/api/files/download":
            return self.json_response(200, {"ok": True})
        if path == "/api/sync/manifest":
            if SYNC_STATUS != 200:
                return self.json_response(SYNC_STATUS, {"error": {"code": "UNAUTHORIZED", "message": "no bearer"}})
            scopes = {
                name: [
                    {"rel_path": name + "-" + str(index) + ".md", "size": 128, "mtime": NOW - 3600}
                    for index in range(count)
                ]
                for name, count in SYNC_COUNTS.items()
            }
            return self.json_response(200, {"server_time": NOW, "scopes": scopes})
        if path.startswith("/api/knowledge/"):
            rel_path = unquote(path[len("/api/knowledge/"):])
            note = NOTES.get(rel_path)
            if note is None:
                return self.json_response(404, {"error": {"code": "NOT_FOUND", "message": "missing"}})
            return self.json_response(200, {"note": note})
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
        if path == "/api/files/upload":
            filename = str(payload.get("filename") or "uploaded.bin")
            content = base64.b64decode(str(payload.get("content_b64") or ""))
            MATERIALS.insert(0, {"rel_path": filename, "size": len(content), "mtime": time.time()})
            return self.json_response(200, {"ok": True, "rel_path": filename, "size": len(content)})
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


def open_kb_note(page):
    page.locator("#view-switcher [data-view='kb']").click()
    page.wait_for_selector("#kb-list .side-item", timeout=10000)
    page.locator("#kb-list .side-item").filter(has_text="笔记 A").click()
    wait_for(page, "(document.querySelector('#kb-detail h2') || {}).textContent === '笔记 A'")


def check_download_button(page, prefix):
    button = page.locator("#kb-detail .detail-actions button").filter(has_text="下载 .md")
    check(prefix + "_download_button", button.count() == 1, str(button.count()))
    url = button.get_attribute("data-url") if button.count() == 1 else ""
    check(prefix + "_download_url", url == "/api/files/download?scope=knowledge&path=a.md", url)


def open_detail(page, mobile=False):
    switcher = "#view-switcher-mobile" if mobile else "#view-switcher"
    page.locator(switcher + " [data-view='chat']").click()
    page.locator("#detail-toggle").click()
    wait_for(page, "document.getElementById('detail-panel').hidden === false")
    page.wait_for_selector("#files-block", timeout=10000)


def wait_files(page):
    wait_for(page, "document.querySelectorAll('#files-sync .sync-row').length === 5", timeout=10000)


def upload_check(page):
    tmp = Path(tempfile.mkdtemp(prefix="omni-m5-"))
    sample = tmp / "sample.txt"
    sample.write_text("hello m5", encoding="utf-8")
    page.locator("#files-input").set_input_files(str(sample))
    page.locator("#files-upload-button").click()
    wait_for(page, "document.getElementById('toast').hidden === false", timeout=10000)
    toast_text = page.locator("#toast").inner_text()
    check("upload_toast", "已上传：sample.txt" in toast_text, toast_text)
    wait_for(page, "(document.querySelector('#files-materials .file-row .file-name') || {}).textContent === 'sample.txt'")
    check("upload_list_refresh", page.locator("#files-materials .file-row").count() == 3)


def desktop_checks(browser):
    context, page = open_page(browser, {"width": 1280, "height": 800})
    try:
        open_kb_note(page)
        check_download_button(page, "desktop")
        open_detail(page)
        wait_files(page)
        check("desktop_files_input", page.locator("#files-input").count() == 1)
        check("desktop_upload_button", page.locator("#files-upload-button").is_visible())
        check("desktop_materials_rows", page.locator("#files-materials .file-row").count() == 2,
              str(page.locator("#files-materials .file-row").count()))
        check("desktop_writing_rows", page.locator("#files-writing .file-row").count() == 1)
        rows = page.locator("#files-sync .sync-row")
        check("desktop_sync_five_scopes", rows.count() == 5, str(rows.count()))
        labels = [rows.nth(index).inner_text() for index in range(rows.count())]
        check("desktop_sync_labels", all(label in text for label, text in zip(
            ["知识库", "写作", "工作记录", "任务", "素材"], labels)), str(labels))
        check("desktop_sync_relative_time", "最近写入" in rows.nth(0).inner_text(), rows.nth(0).inner_text())
        upload_check(page)
        check("desktop_detail_block_present", page.locator("#files-block").is_visible())
    finally:
        context.close()


def mobile_checks(browser):
    context, page = open_page(browser, {"width": 390, "height": 844})
    try:
        page.locator("#view-switcher-mobile [data-view='kb']").click()
        page.wait_for_selector("#kb-list .side-item", timeout=10000)
        page.locator("#kb-list .side-item").filter(has_text="笔记 A").click()
        wait_for(page, "(document.querySelector('#kb-detail h2') || {}).textContent === '笔记 A'")
        check_download_button(page, "mobile")
        open_detail(page, mobile=True)
        wait_files(page)
        check("mobile_files_block_visible", page.locator("#files-block").is_visible())
        check("mobile_sync_five_scopes", page.locator("#files-sync .sync-row").count() == 5)
        check("mobile_app_no_crash", page.locator("#app-view").is_visible())
    finally:
        context.close()


def sync_failure_check(browser):
    global SYNC_STATUS
    SYNC_STATUS = 401
    context, page = open_page(browser, {"width": 1280, "height": 800})
    try:
        open_detail(page)
        wait_for(page, "(document.querySelector('#files-sync .side-empty') || {}).textContent === '同步状态不可用'")
        check("sync_unavailable_fallback", page.locator("#files-sync").inner_text() == "同步状态不可用")
    finally:
        context.close()
        SYNC_STATUS = 200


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
                sync_failure_check(browser)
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
