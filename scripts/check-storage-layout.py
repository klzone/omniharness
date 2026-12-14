#!/usr/bin/env python3
"""检查 OmniDesk 数据落点是否符合 docs/OmniDesk-Storage-Map.md。

只读脚本：不创建、不移动、不删除任何文件。发现明显错位时退出码为 1，
只有提醒级问题时退出码为 0。
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
HOME = Path.home()

WORK_ALLOWED = {
    ".candidates",
    ".trash",
    "events.jsonl",
    "任务",
    "写作",
    "周文件存档",
    "复盘",
    "工作记录",
    "摘要",
    "知识关联",
    "素材篮",
    "项目",
    "风格卡",
}
ARTIFACT_ALLOWED_FILES = {".DS_Store"}
ARTIFACT_ALLOWED_DIRS = {"staging", "历史项目", "截图"}
KB_REQUIRED = ("inbox", "raw", "知识库", "governance")

errors: list[str] = []
warnings: list[str] = []


def default_roots() -> dict[str, Path]:
    settings_path = HOME / "OmniDesk/app/config/settings.v1.json"
    settings: dict = {}
    if settings_path.is_file():
        try:
            settings = json.loads(settings_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            warnings.append(f"无法读取设置文件 {settings_path}: {exc}")
    return {
        "artifacts": Path(settings.get("artifact_root") or HOME / "OmniDesk/workspace/artifacts"),
        "work": Path(settings.get("working_root") or HOME / "OmniDesk/work"),
        "library": Path(settings.get("library_root") or HOME / "OmniDesk/库"),
        "knowledge": Path(settings.get("knowledge_vault_root") or HOME / "OmniDesk/库"),
    }


def check_repo() -> None:
    for name in ("用户成果", "work"):
        path = REPO / name
        if path.is_dir() and any(path.iterdir()):
            errors.append(f"仓库内不应存放用户数据目录：{path}")
    for path in REPO.rglob("*.docx"):
        rel = path.relative_to(REPO)
        if rel.parts and rel.parts[0] in {".git", "runtime", "desktop", "node_modules", "engine"}:
            continue
        warnings.append(f"仓库内出现 DOCX，请确认不是真实文稿：{path.relative_to(REPO)}")


def check_work(root: Path) -> None:
    if not root.is_dir():
        errors.append(f"工作数据根不存在：{root}")
        return
    for entry in sorted(root.iterdir()):
        if entry.name.startswith(".") and entry.name not in {".candidates", ".trash"}:
            if entry.name == ".DS_Store":
                continue
            warnings.append(f"work 根存在隐藏项：{entry.name}")
            continue
        if entry.name not in WORK_ALLOWED:
            errors.append(f"work 根出现不属于业务数据的条目：{entry.name}")
    for path in root.rglob("*"):
        if path.name in {".venv", "venv", "node_modules"}:
            errors.append(f"工作数据根内出现环境目录：{path}")
            break


def check_artifacts(root: Path) -> None:
    if not root.is_dir():
        errors.append(f"成果根不存在：{root}")
        return
    for entry in sorted(root.iterdir()):
        if entry.is_dir():
            if entry.name not in ARTIFACT_ALLOWED_DIRS and entry.name.startswith(("tmp", "test")):
                warnings.append(f"成果根出现疑似临时目录：{entry.name}")
            continue
        if entry.name in ARTIFACT_ALLOWED_FILES:
            continue
        if entry.suffix.lower() in {".py", ".log", ".jsonl", ".sh"} or entry.name.endswith("-log.md"):
            errors.append(f"成果根出现脚本或日志，应归入主题目录或 quarantine：{entry.name}")
        elif entry.suffix.lower() in {".png", ".jpg", ".jpeg"}:
            warnings.append(f"成果根出现散落图片，建议放入 截图/：{entry.name}")


def check_knowledge(root: Path, library: Path) -> None:
    if not root.is_dir():
        errors.append(f"知识库根不存在：{root}")
        return
    for name in KB_REQUIRED:
        if not (root / name).is_dir():
            errors.append(f"知识库根缺少目录 {name}/：{root}")
    index = root / "知识库/索引.md"
    if not index.is_file():
        errors.append(f"知识库缺少索引：{index}")
        return
    text = index.read_text(encoding="utf-8", errors="replace")
    for raw in re.findall(r"\[[^\]]*\]\(([^)]+)\)", text):
        target = raw.strip()
        if target.startswith("<") != target.endswith(">"):
            errors.append(f"索引链接尖括号不配对：{raw}")
            continue
        link = target.strip("<>")
        if link.startswith(("http://", "https://")):
            continue
        if not (index.parent / link).resolve().exists():
            errors.append(f"索引链接不可解析：{link}")
    legacy = root / "工作记录"
    if legacy.is_dir():
        live = [p for p in legacy.iterdir() if not p.name.startswith(".")]
        if live:
            warnings.append(f"库/工作记录/ 是旧版周报落点，仍有 {len(live)} 个文件")
    if library.resolve() != root.resolve():
        warnings.append(f"library_root 与 knowledge_vault_root 不同：{library} / {root}")


def check_quarantine() -> None:
    path = HOME / "OmniDesk/quarantine"
    if path.exists() and path.stat().st_mode & 0o077:
        warnings.append(f"quarantine 权限建议为 0700：{path}")


def main() -> int:
    roots = default_roots()
    check_repo()
    check_work(roots["work"])
    check_artifacts(roots["artifacts"])
    check_knowledge(roots["knowledge"], roots["library"])
    check_quarantine()

    for item in warnings:
        print(f"提醒：{item}")
    for item in errors:
        print(f"错误：{item}")
    if errors:
        print(f"结果：{len(errors)} 个错误，{len(warnings)} 个提醒")
        return 1
    print(f"结果：通过（{len(warnings)} 个提醒）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
