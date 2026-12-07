#!/usr/bin/env python3
"""Web 端版本（Profile）选择的无头验收。

静态服务直接读取 desktop/web/，API 全部由一次性内存桩提供。
不访问真实网络，不读取真实配置，不启动或重启真实引擎。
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

PROFILES = {
    "current": "professional",
    "standard": "omnidesk-base",
    "options": [
        {"name": "omnidesk-base", "label": "基础标准", "standard": True},
        {"name": "professional", "label": "专业", "standard": False},
    ],
    "saved_out_of_whitelist": False,
}

PROFILE_SELECT_CALLS: list[dict] = []
BASE_URL = ""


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
            return self.json_response(200, {"workspaces": [], "engine_initialized": True})
        if path == "/api/task-items":
            return self.json_response(200, {"items": []})
        if path == "/api/work-records":
            return self.json_response(200, {"records": []})
        if path == "/api/knowledge":
            return self.json_response(200, {"tree": {"notes": [], "dirs": {}}})
        if path == "/api/profiles":
            return self.json_response(200, PROFILES)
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
        body = self.rfile.read(length) if length else b"{}"
        if path == "/api/init":
            return self.json_response(200, {"engine": {"engine_kind": "web-api"}})
        if path == "/api/profiles/select":
            payload = json.loads(body.decode("utf-8"))
            PROFILE_SELECT_CALLS.append(payload)
            profile = payload.get("profile")
            label = "基础标准" if profile == "omnidesk-base" else "专业"
            return self.json_response(200, {
                "profile": profile,
                "label": label,
                "restarted": True,
                "persisted": True,
            })
        return self.json_response(200, {})


CASES: list[dict] = []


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
    # 阻止切换成功后的 location.reload，便于在刷新前断言 toast 与请求。
    page.evaluate("location.reload = function () { window.__profileReloadCalled = true; };")
    return context, page


def profile_options(page, select_id):
    return page.locator("#" + select_id + " option").evaluate_all(
        "opts => opts.map((option) => [option.value, option.textContent.trim(), option.disabled])"
    )


def desktop_checks(browser):
    context, page = open_page(browser, {"width": 1280, "height": 800})
    try:
        wait_for(page, "document.querySelectorAll('#profile-select option').length >= 2")
        check("desktop_profile_visible", page.locator("#profile-select").is_visible())
        check("desktop_mobile_profile_hidden", not page.locator("#profile-select-mobile").is_visible())
        options = profile_options(page, "profile-select")
        check("desktop_profile_options", options == [
            ["omnidesk-base", "基础标准", False],
            ["professional", "专业", False],
        ], str(options))
        check("desktop_profile_current", page.locator("#profile-select").input_value() == "professional")
        check("desktop_profile_label", page.locator("#profile-select").evaluate(
            "select => select.parentElement.querySelector('.capsule-label').textContent.trim() === '版本'"
        ))

        page.select_option("#profile-select", "omnidesk-base")
        wait_for(page, "document.getElementById('od-modal-mask').hidden === false")
        modal_text = page.locator("#od-modal").inner_text()
        check("desktop_profile_confirm_copy", "切换版本会重启引擎" in modal_text, modal_text)
        check("desktop_profile_selection_reverted", page.locator("#profile-select").input_value() == "professional")
        page.locator("#od-modal button.danger").click()
        deadline = time.time() + 2.0
        while not PROFILE_SELECT_CALLS and time.time() < deadline:
            time.sleep(0.02)
        check("desktop_profile_post_body", PROFILE_SELECT_CALLS == [{"profile": "omnidesk-base"}],
              str(PROFILE_SELECT_CALLS))
        wait_for(page, "document.getElementById('toast').hidden === false", timeout=2000)
        toast_text = page.locator("#toast").inner_text()
        check("desktop_profile_toast", toast_text == "已切换到 基础标准，页面即将刷新", toast_text)
    finally:
        context.close()


def mobile_checks(browser):
    context, page = open_page(browser, {"width": 390, "height": 844})
    try:
        wait_for(page, "document.querySelectorAll('#profile-select-mobile option').length >= 2")
        check("mobile_topbar_profile_hidden", not page.locator("#profile-select").is_visible())
        check("mobile_composer_profile_visible", page.locator("#profile-select-mobile").is_visible())
        options = profile_options(page, "profile-select-mobile")
        check("mobile_profile_options", options == [
            ["omnidesk-base", "基础标准", False],
            ["professional", "专业", False],
        ], str(options))
        check("mobile_profile_current", page.locator("#profile-select-mobile").input_value() == "professional")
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
