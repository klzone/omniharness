"""移动端写作导出：DOCX 与 PDF。

复用桌面端的 DOCX 辅助脚本；找不到 python-docx 时退回 macOS textutil。
PDF 优先用 LibreOffice headless，缺失时退回 CUPS 纯文本 PDF。
输出写入 <app_root>/exports/写作/<writing_id>/，与现有「已导出文件」一致。
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

from . import gateway_writing
from .gateway_websearch import vendor_dir

MAX_TITLE_CHARS = 80
EXPORT_DIR = Path("exports") / "写作"
DOCX_STYLE = {
    "body_font": "仿宋",
    "heading_font": "黑体",
    "body_size_pt": 16,
    "line_height": 1.8,
    "margin_cm": 2.6,
    "heading_align": "center",
}


class ExportError(Exception):
    """导出失败。"""


def _safe_name(value: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "-", str(value or ""))
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned:
        cleaned = "未命名文稿"
    return cleaned[:MAX_TITLE_CHARS]


def _blocks(title: str, sections: list[dict[str, Any]]) -> list[dict[str, str]]:
    blocks: list[dict[str, str]] = [{"kind": "h1", "text": title}]
    for section in sections:
        heading = str(section.get("heading") or "").strip()
        number = section.get("no")
        content = str(section.get("content") or "").strip()
        if heading and len(sections) > 1:
            blocks.append({"kind": "h2", "text": ("第 %s 章 · " % number if number else "") + heading})
        for paragraph in re.split(r"\n\s*\n", content):
            text = paragraph.strip()
            if text:
                blocks.append({"kind": "p", "text": text})
    return blocks


def _html_document(title: str, blocks: list[dict[str, str]]) -> str:
    parts = [
        '<!doctype html><html><head><meta charset="utf-8">',
        '<style>body{font-family:"Songti SC","STSong",serif;font-size:16pt;line-height:1.8;margin:2.6cm}',
        'h1{font-family:"Heiti SC","STHeiti",sans-serif;font-size:21pt;text-align:center;margin:0 0 16pt}',
        'h2{font-family:"Heiti SC","STHeiti",sans-serif;font-size:18pt;margin:14pt 0 8pt}',
        'p{margin:0 0 6pt;text-indent:32pt}</style></head><body>',
    ]
    for block in blocks:
        kind = block.get("kind")
        text = html.escape(block.get("text", ""))
        if kind == "h1":
            parts.append("<h1>%s</h1>" % text)
        elif kind == "h2":
            parts.append("<h2>%s</h2>" % text)
        else:
            parts.append("<p>%s</p>" % text.replace("\n", "<br>"))
    parts.append("</body></html>")
    return "".join(parts)


def _docx_helper() -> Optional[Path]:
    candidate = Path(__file__).resolve().parents[2] / "desktop" / "src-tauri" / "scripts" / "writing_docx_export.py"
    return candidate if candidate.is_file() else None


def _python_has_docx(executable: str, vendor: Optional[Path]) -> bool:
    env = dict(os.environ)
    if vendor is not None:
        env["PYTHONPATH"] = str(vendor) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    try:
        result = subprocess.run(
            [executable, "-c", "import docx"],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=8,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _write_docx(title: str, sections: list[dict[str, Any]], target: Path) -> bool:
    blocks = _blocks(title, sections)
    helper = _docx_helper()
    vendor = vendor_dir()
    candidates = [sys.executable, "python3", "python"]
    if helper is not None and vendor is not None:
        for executable in candidates:
            if not _python_has_docx(executable, vendor):
                continue
            with tempfile.TemporaryDirectory(prefix="omnidesk-docx-") as temp_dir:
                payload_path = Path(temp_dir) / "payload.json"
                payload_path.write_text(
                    json.dumps({"style": DOCX_STYLE, "blocks": blocks}, ensure_ascii=False),
                    encoding="utf-8",
                )
                env = dict(os.environ)
                env["PYTHONPATH"] = str(vendor) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
                try:
                    result = subprocess.run(
                        [executable, str(helper), str(payload_path), str(target)],
                        env=env,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,
                        timeout=90,
                    )
                except (OSError, subprocess.SubprocessError):
                    continue
                if result.returncode == 0 and target.is_file() and target.stat().st_size > 0:
                    return True
    # 兜底：macOS textutil 从 HTML 生成 DOCX。
    textutil = shutil.which("textutil") or ("/usr/bin/textutil" if Path("/usr/bin/textutil").is_file() else None)
    if textutil is None:
        return False
    with tempfile.TemporaryDirectory(prefix="omnidesk-docx-html-") as temp_dir:
        source = Path(temp_dir) / "source.html"
        source.write_text(_html_document(title, blocks), encoding="utf-8")
        try:
            result = subprocess.run(
                [textutil, "-convert", "docx", "-output", str(target), str(source)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=60,
            )
        except (OSError, subprocess.SubprocessError):
            return False
    return result.returncode == 0 and target.is_file() and target.stat().st_size > 0


def _find_soffice() -> Optional[str]:
    found = shutil.which("soffice")
    if found:
        return found
    candidates = [
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "/opt/homebrew/bin/soffice",
        "/usr/local/bin/soffice",
        str(Path.home() / ".cache/codex-runtimes/codex-primary-runtime/dependencies/bin/override/soffice"),
    ]
    for candidate in candidates:
        if Path(candidate).is_file():
            return candidate
    return None


def _write_pdf_from_docx(docx_path: Path, target: Path) -> bool:
    soffice = _find_soffice()
    if soffice is None:
        return False
    with tempfile.TemporaryDirectory(prefix="omnidesk-soffice-") as profile, tempfile.TemporaryDirectory(prefix="omnidesk-soffice-out-") as outdir_text:
        outdir = Path(outdir_text)
        try:
            result = subprocess.run(
                [
                    soffice,
                    "-env:UserInstallation=file://" + profile,
                    "--headless",
                    "--convert-to",
                    "pdf",
                    "--outdir",
                    str(outdir),
                    str(docx_path),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=120,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        generated = outdir / (docx_path.stem + ".pdf")
        if result.returncode != 0 or not generated.is_file() or generated.stat().st_size == 0:
            return False
        os.replace(generated, target)
        return True


def _write_pdf_fallback(title: str, sections: list[dict[str, Any]], target: Path) -> bool:
    cupsfilter = shutil.which("cupsfilter") or ("/usr/sbin/cupsfilter" if Path("/usr/sbin/cupsfilter").is_file() else None)
    if cupsfilter is None:
        return False
    lines = [title, ""]
    for section in sections:
        heading = str(section.get("heading") or "").strip()
        content = str(section.get("content") or "").strip()
        if heading and len(sections) > 1:
            lines.extend([heading, ""])
        if content:
            lines.extend([content, ""])
    with tempfile.TemporaryDirectory(prefix="omnidesk-pdf-txt-") as temp_dir:
        source = Path(temp_dir) / "source.txt"
        source.write_text("\n".join(lines), encoding="utf-8")
        try:
            with target.open("wb") as handle:
                result = subprocess.run(
                    [cupsfilter, "-m", "application/pdf", str(source)],
                    stdout=handle,
                    stderr=subprocess.DEVNULL,
                    timeout=60,
                )
        except (OSError, subprocess.SubprocessError):
            return False
    return result.returncode == 0 and target.is_file() and target.stat().st_size > 0


def export_writing(
    writing_root: Path,
    app_root: Path,
    writing_id: str,
    fmt: str,
    now: float,
) -> dict[str, Any]:
    format_name = str(fmt or "").strip().lower()
    if format_name not in ("docx", "pdf"):
        raise ExportError("只支持 docx 或 pdf")
    detail = gateway_writing.task_detail(writing_root, writing_id)
    task = detail.get("task") or {}
    sections = detail.get("sections") or []
    title = str(task.get("title") or "未命名文稿").strip() or "未命名文稿"
    if not any(str(section.get("content") or "").strip() for section in sections):
        raise ExportError("正文为空，不能导出")
    outdir = app_root / EXPORT_DIR / str(writing_id)
    outdir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
    file_name = _safe_name(title) + "-" + stamp + "." + format_name
    target = outdir / file_name
    suffix = 1
    while target.exists():
        target = outdir / (_safe_name(title) + "-" + stamp + "-" + str(suffix) + "." + format_name)
        suffix += 1
    simplified = False
    if format_name == "docx":
        if not _write_docx(title, sections, target):
            raise ExportError("DOCX 生成失败：本机缺少 python-docx 与 textutil")
    else:
        with tempfile.TemporaryDirectory(prefix="omnidesk-export-") as temp_dir:
            temp_docx = Path(temp_dir) / "source.docx"
            if _write_docx(title, sections, temp_docx) and _write_pdf_from_docx(temp_docx, target):
                simplified = False
            elif _write_pdf_fallback(title, sections, target):
                simplified = True
            else:
                raise ExportError("PDF 生成失败：本机缺少 LibreOffice 与 cupsfilter")
    size = target.stat().st_size
    rel_path = str(Path(writing_id) / target.name).replace(os.sep, "/")
    return {
        "ok": True,
        "format": format_name,
        "file_name": target.name,
        "rel_path": rel_path,
        "bytes": size,
        "simplified": simplified,
        "download_url": "/api/files/download?scope=exports&path=" + quote(rel_path, safe=""),
    }
