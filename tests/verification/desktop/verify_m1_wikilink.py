#!/usr/bin/env python3
"""M1 无头验收：知识库双链跳转、移动端返回与 409 冲突提示条。

静态服务直接读取 desktop/web/，API 全部由一次性内存桩提供。
不访问真实网络，不读取真实知识库，不写入任何持久数据。
"""

from __future__ import annotations

import json
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
WEB_DIR = REPO / "desktop" / "web"

NOTES = {
    "a.md": {
        "rel_path": "a.md",
        "path": "a.md",
        "title": "笔记 A",
        "body": "这是笔记 A 的正文。",
        "meta": {"tags": ["测试"], "date": "2026-12-07"},
        "sha256": "sha-a",
    },
    "b.md": {
        "rel_path": "b.md",
        "path": "b.md",
        "title": "笔记 B",
        "body": "参考 [[a]] 与 [[缺失笔记|链接文案]]。\n\n这里只用于无头验证。",
        "meta": {"tags": ["测试"], "date": "2026-12-07"},
        "sha256": "sha-b",
    },
}

TREE = {
    "notes": [
        {"path": "a.md", "title": "笔记 A", "excerpt": "笔记 A 摘要"},
        {"path": "b.md", "title": "笔记 B", "excerpt": "笔记 B 摘要"},
    ],
    "dirs": {},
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
        if length:
            self.rfile.read(length)
        if path == "/api/knowledge-save":
            return self.json_response(409, {"error": {"code": "CONFLICT", "message": "conflict"}})
        if path == "/api/init":
            return self.json_response(200, {})
        return self.json_response(200, {})


CASES = []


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


def click_note(page, title):
    page.locator("#kb-list .side-item").filter(has_text=title).click()
    wait_for(page, "Array.from(document.querySelectorAll('#kb-detail h2')).some((n) => n.textContent === %r)" % title)


def mobile_checks(browser):
    context, page = open_page(browser, {"width": 390, "height": 844})
    try:
        page.locator("#view-switcher-mobile [data-view='kb']").click()
        page.wait_for_selector("#kb-list .side-item", timeout=10000)
        click_note(page, "笔记 B")

        back = page.locator("#kb-detail .detail-back")
        check("mobile_detail_visible", page.locator("#kb-detail .detail-card").is_visible())
        check("mobile_back_visible", back.is_visible())
        box = back.bounding_box() or {}
        check("mobile_back_hotspot_44", box.get("width", 0) >= 44 and box.get("height", 0) >= 44,
              "%sx%s" % (box.get("width"), box.get("height")))
        back.click()
        wait_for(page, "document.querySelector('#kb-detail .detail-card') === null")
        check("mobile_back_clears_detail", page.locator("#kb-detail .detail-card").count() == 0)

        click_note(page, "笔记 B")
        links = page.locator("#kb-detail button.wikilink")
        check("wikilink_count_two", links.count() == 2, str(links.count()))
        check("wikilink_simple_label", links.nth(0).inner_text() == "a")
        check("wikilink_alias_label", links.nth(1).inner_text() == "链接文案")
        check("wikilink_targets", links.nth(0).get_attribute("data-target") == "a" and
              links.nth(1).get_attribute("data-target") == "缺失笔记")
        links.nth(0).click()
        wait_for(page, "document.querySelector('#kb-detail h2').textContent === '笔记 A'")
        check("wikilink_navigates_to_a", page.locator("#kb-detail h2").inner_text() == "笔记 A")

        click_note(page, "笔记 B")
        page.locator("#kb-detail button.wikilink[data-target='缺失笔记']").click()
        wait_for(page, "document.getElementById('toast').hidden === false")
        toast_text = page.locator("#toast").inner_text()
        check("missing_wikilink_toast", "未找到笔记：缺失笔记" in toast_text, toast_text)

        page.locator("#kb-detail .detail-actions .accent").click()
        page.wait_for_selector("#kb-detail textarea.kb-edit-textarea", timeout=5000)
        page.locator("#kb-detail .detail-actions .accent").click()
        page.wait_for_selector("#kb-detail .conflict-banner", timeout=10000)
        check("conflict_banner_at_top", page.locator("#kb-detail .conflict-banner").count() == 1 and
              page.locator("#kb-detail").evaluate(
                  "(root) => root.firstElementChild && root.firstElementChild.classList.contains('conflict-banner')"
              ))
        check("conflict_banner_copy", "文件已在其他端更新" in page.locator("#kb-detail .conflict-banner").inner_text())
        check("conflict_banner_button", page.locator("#kb-detail .conflict-banner button").inner_text() == "加载最新版本")

        page.locator("#kb-detail .detail-actions .accent").click()
        page.wait_for_timeout(500)
        check("conflict_banner_no_stack", page.locator("#kb-detail .conflict-banner").count() == 1)

        page.locator("#kb-detail .conflict-banner button").click()
        wait_for(page, "document.querySelector('#kb-detail .conflict-banner') === null && document.querySelector('#kb-detail h2').textContent === '笔记 B'")
        check("conflict_reload_latest", page.locator("#kb-detail h2").inner_text() == "笔记 B")
        check("conflict_banner_removed", page.locator("#kb-detail .conflict-banner").count() == 0)
    finally:
        context.close()


def desktop_checks(browser):
    context, page = open_page(browser, {"width": 1280, "height": 800})
    try:
        page.locator("#view-switcher [data-view='kb']").click()
        page.wait_for_selector("#kb-list .side-item", timeout=10000)
        click_note(page, "笔记 B")
        back = page.locator("#kb-detail .detail-back")
        check("desktop_back_present", back.count() == 1)
        check("desktop_back_hidden", back.count() == 1 and not back.is_visible())
    finally:
        context.close()


def main():
    global BASE_URL
    server = ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    BASE_URL = "http://127.0.0.1:%d" % server.server_address[1]
    browser = None
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as playwright:
            shell = headless_shell_path()
            if shell is None:
                raise RuntimeError("未找到 chromium_headless_shell")
            browser = playwright.chromium.launch(headless=True, executable_path=str(shell))
            try:
                mobile_checks(browser)
                desktop_checks(browser)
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
