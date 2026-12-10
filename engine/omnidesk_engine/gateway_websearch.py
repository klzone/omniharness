"""写作素材联网检索（AnySearch 薄适配）。

与桌面 writing_websearch.rs 同口径：只调用本机既有 AnySearch CLI，
不安装、不读取密钥、不伪造结果；查询词在 Gateway 写闸门先过红线。
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Optional

MAX_QUERY_CHARS = 200
MAX_ITEMS = 10
CLI_TIMEOUT_SECONDS = 45


class WebSearchError(Exception):
    """AnySearch 不可用或调用失败。"""


def _home() -> Path:
    return Path.home()


def locate_cli() -> Optional[Path]:
    configured = os.environ.get("ANYSEARCH_SKILL_DIR", "").strip()
    if configured:
        candidate = Path(configured).expanduser() / "scripts" / "anysearch_cli.py"
        if candidate.is_file():
            return candidate
    for base in (".codex", ".agents"):
        candidate = _home() / base / "skills" / "anysearch" / "scripts" / "anysearch_cli.py"
        if candidate.is_file():
            return candidate
    return None


def vendor_dir() -> Optional[Path]:
    configured = os.environ.get("OMNIDESK_PYTHON_VENDOR", "").strip()
    if configured and Path(configured).expanduser().is_dir():
        return Path(configured).expanduser()
    candidates = [
        _home() / "OmniDesk" / "runtime" / "python-vendor",
        Path(__file__).resolve().parents[2] / "runtime" / "python-vendor",
    ]
    for candidate in candidates:
        if candidate.is_dir():
            return candidate
    return None


def _python() -> str:
    configured = os.environ.get("OMNIDESK_PYTHON", "").strip()
    return configured or sys.executable or "python3"


def parse_search_output(text: str) -> tuple[list[dict[str, Any]], Optional[str]]:
    items: list[dict[str, Any]] = []
    for block in text.split("### ")[1:]:
        lines = block.splitlines()
        if not lines:
            continue
        head = lines[0].strip()
        title = head.split(". ", 1)[1].strip() if ". " in head else head
        if not title:
            continue
        url = ""
        snippet_parts: list[str] = []
        date: Optional[str] = None
        for raw in lines[1:]:
            line = raw.strip()
            if not line:
                continue
            body = line[2:].strip() if line.startswith("- ") else line
            if body.startswith("**URL**"):
                url = body[len("**URL**"):].lstrip("*: ").strip()
                continue
            index = body.rfind(" date: ")
            if index >= 0:
                snippet = body[:index].strip()
                tail = body[index + len(" date: "):].strip()
                if tail:
                    date = tail
                if snippet:
                    snippet_parts.append(snippet)
                continue
            snippet_parts.append(body)
        snippet = " ".join(snippet_parts).strip()
        if not url and not snippet:
            continue
        items.append({"title": title, "url": url, "snippet": snippet, "date": date})
        if len(items) >= MAX_ITEMS:
            break
    note = None
    if not items:
        first = text.strip().splitlines()[0].strip() if text.strip() else ""
        note = first or "没有检索到结果"
    return items, note


def search_web(query: str, max_results: int = 6) -> dict[str, Any]:
    keyword = " ".join(str(query or "").split())
    if not keyword:
        raise WebSearchError("检索词不能为空")
    if len(keyword) > MAX_QUERY_CHARS:
        raise WebSearchError("检索词过长（最多 %d 字）" % MAX_QUERY_CHARS)
    script = locate_cli()
    if script is None:
        return {
            "query": keyword,
            "items": [],
            "note": "AnySearch 未安装或路径不可用；本次没有联网检索结果。",
        }
    count = max(1, min(int(max_results or 6), MAX_ITEMS))
    env = dict(os.environ)
    vendor = vendor_dir()
    if vendor is not None:
        env["PYTHONPATH"] = str(vendor) + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
        )
    try:
        completed = subprocess.run(
            [_python(), str(script), "search", keyword, "--max_results", str(count)],
            capture_output=True,
            text=True,
            timeout=CLI_TIMEOUT_SECONDS,
            env=env,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise WebSearchError("联网检索超时（%d 秒），已终止" % CLI_TIMEOUT_SECONDS)
    except OSError as exc:
        raise WebSearchError("无法启动 AnySearch：" + str(exc))
    if completed.returncode != 0:
        tail = " | ".join([line for line in (completed.stderr or "").strip().splitlines() if line][-3:])
        raise WebSearchError("AnySearch 检索失败" + ("：" + tail if tail else ""))
    items, note = parse_search_output(completed.stdout or "")
    return {"query": keyword, "items": items, "note": note}
