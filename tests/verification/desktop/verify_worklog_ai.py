#!/usr/bin/env python3
"""工作记录 AI 判断与摘要的无头验收。

静态服务读取 desktop/web/，API 为内存桩：不联网、不调用模型、不写真实数据。
"""

from __future__ import annotations

import json
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
WEB_DIR = REPO / "desktop" / "web"
NOW = time.time()

ANALYSIS_TASK_ID = "omni-worklog-analysis-1"
ANALYSIS_SESSION_ID = "sess-analysis"
ANALYSIS_RESULT = {"kind": "record", "title": "三条线集中学习与汇报"}

CATEGORIES = [
    {"key": "plain", "label": "未分类", "folder": None, "vault": None},
    {"key": "weekly", "label": "工作记录", "folder": "weekly-report", "vault": None},
    {"key": "writing", "label": "文案写作", "folder": "material-writing", "vault": None},
    {"key": "project", "label": "项目跟进", "folder": "project-management", "vault": None},
]

WORKLOG_REQUESTS: list[dict] = []
TASK_REQUESTS: list[dict] = []
ANALYSIS_REQUESTS: list[dict] = []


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
            return self.json_response(200, {"groups": [{
                "workspace_label": "Demo",
                "workspace_token": "tok-1",
                "sessions": [{
                    "engine_session_id": ANALYSIS_SESSION_ID,
                    "workspace_label": "Demo",
                    "workspace_token": "tok-1",
                    "created_at": NOW,
                    "updated_at": NOW,
                    "metadata_valid": True,
                    "resume_status": "unverified",
                    "category": "__internal__",
                    "title": "内部分析会话",
                }],
            }]})
        if path == "/api/task-records":
            return self.json_response(200, {"records": [], "total": 0})
        if path == "/api/bootstrap":
            return self.json_response(200, {
                "workspaces": [{"name": "Demo", "path": "/tmp/omnidesk-worklog-ai-demo"}],
                "engine_initialized": True,
            })
        if path == "/api/work-records":
            return self.json_response(200, {"records": []})
        if path == "/api/task-items":
            return self.json_response(200, {"items": []})
        if path == "/api/knowledge":
            return self.json_response(200, {"tree": {"notes": [], "dirs": {}}})
        if path.startswith("/api/tasks/"):
            task_id = path.split("/")[3]
            if path.endswith("/status"):
                status = "succeeded" if task_id == ANALYSIS_TASK_ID else "queued"
                return self.json_response(200, {
                    "omni_task_id": task_id,
                    "status": status,
                    "last_event_seq": 0,
                    "partial_output_size": 0,
                    "pending_approvals": 0,
                    "engine_session_id": ANALYSIS_SESSION_ID if task_id == ANALYSIS_TASK_ID else "sess-normal",
                    "engine_turn_end_seq": None,
                })
            if path.endswith("/result-text"):
                return self.json_response(200, {
                    "omni_task_id": task_id,
                    "content": json.dumps(ANALYSIS_RESULT, ensure_ascii=False),
                })
            return self.json_response(404, {"error": {"code": "NOT_FOUND", "message": "missing"}})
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
        if path == "/api/work-records-create":
            WORKLOG_REQUESTS.append(payload)
            return self.json_response(200, {
                "record": {
                    "id": "wr-test-1",
                    "title": payload.get("title") or "工作记录",
                    "record_date": payload.get("record_date") or "2026-12-07",
                    "body": payload.get("body") or "",
                }
            })
        if path == "/api/tasks":
            if payload.get("intent") == "worklog-analyze":
                ANALYSIS_REQUESTS.append(payload)
                return self.json_response(200, {
                    "omni_task_id": ANALYSIS_TASK_ID,
                    "status": "queued",
                    "engine_session_id": ANALYSIS_SESSION_ID,
                    "session_mode": "new",
                })
            TASK_REQUESTS.append(payload)
            return self.json_response(200, {
                "omni_task_id": "omni-1",
                "status": "queued",
                "engine_session_id": "sess-normal",
                "session_mode": "new",
            })
        return self.json_response(404, {"error": {"code": "NOT_FOUND", "message": "missing"}})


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
    page = context.new_page()
    page.goto(BASE_URL + "/", wait_until="load")
    wait_for(page, "document.getElementById('app-view').hidden === false")
    wait_for(page, "document.querySelectorAll('#category-select option').length === 4")
    time.sleep(1.0)
    return context, page


def submit_as_weekly(page, prompt, modal_title):
    page.locator("#category-select").select_option("weekly")
    page.locator("#prompt-input").fill(prompt)
    page.locator("#prompt-input").press("Enter")
    wait_for(page, "document.getElementById('od-modal-mask').hidden === false")
    wait_for(page, "document.querySelector('#od-modal h2') && document.querySelector('#od-modal h2').textContent === " + json.dumps(modal_title, ensure_ascii=False))


def reset_lists(result):
    global ANALYSIS_RESULT
    ANALYSIS_RESULT = result
    WORKLOG_REQUESTS.clear()
    TASK_REQUESTS.clear()
    ANALYSIS_REQUESTS.clear()


def test_record_case(browser, label, viewport):
    reset_lists({"kind": "record", "title": "三条线集中学习与汇报"})
    context, page = open_page(browser, viewport)
    prompt = "## 还有这周三条线集中学习…\n- 周一：集中学习\n- 周三：汇报准备"
    try:
        sidebar_text = page.locator("#sessions-list").inner_text()
        check(label + "_sidebar_internal_hidden", "内部分析会话" not in sidebar_text, sidebar_text)
        check(label + "_sidebar_total", "暂无会话" in sidebar_text, sidebar_text)

        submit_as_weekly(page, prompt, "已记录工作")
        check(label + "_worklog_once", len(WORKLOG_REQUESTS) == 1, str(len(WORKLOG_REQUESTS)))
        check(label + "_analysis_once", len(ANALYSIS_REQUESTS) == 1, str(len(ANALYSIS_REQUESTS)))
        check(label + "_record_body", WORKLOG_REQUESTS[0].get("body") == prompt, WORKLOG_REQUESTS[0].get("body"))
        check(label + "_record_title", WORKLOG_REQUESTS[0].get("title") == "三条线集中学习与汇报", WORKLOG_REQUESTS[0].get("title"))
        check(label + "_record_category", WORKLOG_REQUESTS[0].get("category") == "工作记录", WORKLOG_REQUESTS[0].get("category"))
        check(label + "_record_tags", WORKLOG_REQUESTS[0].get("tags") == ["工作记录"], WORKLOG_REQUESTS[0].get("tags"))

        analysis = ANALYSIS_REQUESTS[0]
        check(label + "_analysis_internal", analysis.get("internal") is True, analysis.get("internal"))
        check(label + "_analysis_category", analysis.get("category") == "__internal__", analysis.get("category"))
        check(label + "_analysis_no_engine_session", "engine_session_id" not in analysis, analysis.get("engine_session_id"))
        check(label + "_analysis_prompt", analysis.get("prompt_text", "").startswith("你是工作记录助手。只输出一个 JSON 对象") and prompt in analysis.get("prompt_text", ""), analysis.get("prompt_text", "")[:60])
        check(label + "_classifier_saved", page.evaluate("localStorage.getItem('omnidesk.classifierSession')") == ANALYSIS_SESSION_ID)

        modal_text = page.locator("#od-modal").inner_text()
        check(label + "_modal_copy", "生成任务、收集素材、起草材料" in modal_text, modal_text)
        check(label + "_modal_buttons", "仅记录" in modal_text and "继续处理" in modal_text, modal_text)
        check(label + "_task_before_continue", len(TASK_REQUESTS) == 0, str(len(TASK_REQUESTS)))
        check(label + "_sidebar_hidden_after_analysis", "内部分析会话" not in page.locator("#sessions-list").inner_text())

        page.locator("#od-modal button").filter(has_text="仅记录").click()
        wait_for(page, "document.getElementById('od-modal-mask').hidden === true")
        check(label + "_skip_no_task", len(TASK_REQUESTS) == 0, str(len(TASK_REQUESTS)))
    finally:
        context.close()


def test_followup_case(browser, label, viewport):
    reset_lists({"kind": "followup", "title": "补充整理三条线汇报"})
    context, page = open_page(browser, viewport)
    prompt = "## 还有这周三条线集中学习…\n把上面的记录整理成汇报"
    try:
        submit_as_weekly(page, prompt, "识别为后续安排")
        check(label + "_followup_no_record", len(WORKLOG_REQUESTS) == 0, str(len(WORKLOG_REQUESTS)))
        modal_text = page.locator("#od-modal").inner_text()
        check(label + "_followup_copy", "没有写入工作记录" in modal_text, modal_text)
        check(label + "_followup_buttons", "取消" in modal_text and "执行任务" in modal_text, modal_text)
        check(label + "_followup_no_task_before", len(TASK_REQUESTS) == 0, str(len(TASK_REQUESTS)))

        page.locator("#od-modal button").filter(has_text="执行任务").click()
        wait_for(page, "document.getElementById('od-modal-mask').hidden === true")
        wait_for(page, "document.getElementById('conversation-title').textContent.indexOf('任务') === 0")
        check(label + "_followup_executes", len(TASK_REQUESTS) == 1, str(len(TASK_REQUESTS)))
        check(label + "_followup_prompt", TASK_REQUESTS[0].get("prompt_text") == prompt, TASK_REQUESTS[0].get("prompt_text"))
        check(label + "_followup_sidebar_hidden", "内部分析会话" not in page.locator("#sessions-list").inner_text())
    finally:
        context.close()


def main() -> int:
    global BASE_URL
    server = ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    BASE_URL = "http://127.0.0.1:%d" % server.server_address[1]
    try:
        from playwright.sync_api import sync_playwright

        shell = headless_shell_path()
        if not shell:
            print("FAIL: 未找到 chromium headless shell")
            return 1
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=str(shell), headless=True)
            try:
                test_record_case(browser, "mobile", {"width": 390, "height": 844})
                test_followup_case(browser, "mobile", {"width": 390, "height": 844})
                test_record_case(browser, "desktop", {"width": 1280, "height": 800})
                test_followup_case(browser, "desktop", {"width": 1280, "height": 800})
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)
    failed = [c for c in CASES if not c["ok"]]
    print("\n%s：%d 项通过，%d 项失败" % ("PASS" if not failed else "FAIL", len(CASES) - len(failed), len(failed)))
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
