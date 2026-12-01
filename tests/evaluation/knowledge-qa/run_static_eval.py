#!/usr/bin/env python3
"""Plan 6 静态评测执行器（不调用真实模型）。

在合成 Vault 上复刻 `vault_search` 的字面匹配、LinkIndex 邻接扩展、实体页补充与
`raw/` Source 回溯，只判定命题 A（检索轨迹）与 expected_paths 命中率。命题 B
（逐字引用）需要真实模型输出，本脚本明确不判定。

用法：python3 tests/evaluation/knowledge-qa/run_static_eval.py
输出：tests/evaluation/knowledge-qa/baseline-after-plan6.json
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
VAULT = HERE / "fixtures" / "vault"
QUESTIONS = HERE / "questions.json"
OUTPUT = HERE / "baseline-after-plan6.json"

STOP_WORDS = [
    "请", "帮我", "知识库", "基于", "整理", "准备", "需要", "同时", "哪些", "什么",
    "是否", "有没有", "如何", "怎么", "分别", "各自", "之间", "相关", "对应", "规定",
    "依据", "说法", "处理", "应该", "可以", "列出", "一份", "要求", "硬性", "一次",
    "进行", "这个", "那个", "这些", "那些", "以及",
]
SEARCH_LIMIT = 8
MAX_HITS = 5
MAX_ADJACENT = 4
MAX_ENTITY = 2
MAX_SOURCES = 3
RELATED_BUDGET = 8000
DEEP_BUDGET = 16000
SOURCE_BUDGET = 3000


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_note(path: Path, relative: str) -> dict:
    raw = path.read_text(encoding="utf-8")
    frontmatter = ""
    body = raw
    if raw.startswith("---\n"):
        close = raw.find("\n---\n", 4)
        if close >= 0:
            frontmatter = raw[4:close]
            body = raw[close + 5 :]
    meta = {}
    for line in frontmatter.splitlines():
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        meta[key.strip()] = value.strip()
    tags = []
    if meta.get("tags"):
        tags = [x.strip().strip("'\"") for x in meta["tags"].strip("[]").split(",") if x.strip()]
    sources = []
    if meta.get("sources"):
        sources = [x.strip().strip("'\"") for x in meta["sources"].strip("[]").split(",") if x.strip()]
    title = meta.get("title") or Path(relative).stem
    wiki_type = meta.get("type", "")
    if not wiki_type:
        for prefix, kind in (
            ("知识库/主题/", "topic"),
            ("知识库/实体/", "entity"),
            ("知识库/方法/", "method"),
            ("知识库/案例/", "case"),
            ("知识库/问题/", "question"),
            ("知识库/概念/", "concept"),
        ):
            if relative.startswith(prefix) and relative != "知识库/索引.md":
                wiki_type = kind
                break
    page_sources = {}
    for line in body.splitlines():
        line = line.strip().lstrip("- ").strip()
        if "=" not in line:
            continue
        left, right = line.split("=", 1)
        source_id = left.strip()
        raw_path = right.strip().split("（")[0].split("(")[0].strip()
        if source_id.startswith("src-") and raw_path.startswith("raw/"):
            page_sources[source_id] = raw_path
    links = re.findall(r"\[\[([^\]]+)\]\]", body)
    return {
        "relative_path": relative,
        "title": title,
        "type": wiki_type,
        "tags": tags,
        "sources": sources,
        "page_sources": page_sources,
        "links": links,
        "body": body,
        "raw": raw,
    }


def load_vault(vault: Path) -> list[dict]:
    notes = []
    for path in sorted(vault.rglob("*")):
        if not path.is_file():
            continue
        if any(part.startswith(".") for part in path.relative_to(vault).parts):
            continue
        if path.suffix.lower() not in {".md", ".markdown", ".txt"}:
            continue
        relative = path.relative_to(vault).as_posix()
        notes.append(parse_note(path, relative))
    return notes


def is_wiki(note: dict) -> bool:
    return (
        bool(note["type"])
        and note["relative_path"].startswith("知识库/")
        and note["relative_path"] != "知识库/索引.md"
        and "/.history/" not in note["relative_path"]
    )


def question_tokens(question: str) -> list[str]:
    normalized = question
    for word in STOP_WORDS:
        normalized = normalized.replace(word, " ")
    tokens = []
    for raw in re.split(r"[\s，。？！、；：,.;:?!()（）【】“”‘’\"与和及并]+", normalized):
        token = raw.strip()
        if len(token) >= 2 and token not in STOP_WORDS and token not in tokens:
            tokens.append(token)
    tokens.sort(key=lambda token: (-len(token), token))
    return tokens


def matched_topics(notes: list[dict], question: str) -> list[str]:
    lower = question.lower()
    raw = []
    for note in notes:
        if not is_wiki(note):
            continue
        for term in [note["title"], *note["tags"]]:
            if len(term) >= 2 and term.lower() in lower and term not in raw:
                raw.append(term)
    raw.sort(key=lambda term: (-len(term), term))
    topics = []
    for term in raw:
        if any(term.lower() in topic.lower() for topic in topics):
            continue
        topics.append(term)
    return topics


def query_terms(notes: list[dict], question: str) -> dict:
    topics = matched_topics(notes, question)
    tokens = question_tokens(question)
    search = list(topics)
    for token in tokens:
        if token not in search:
            search.append(token)
    for token in tokens[:2]:
        chars = list(token)
        if len(chars) < 6:
            continue
        for index in range(min(4, len(chars) - 1)):
            term = "".join(chars[index : index + 2])
            if term not in search:
                search.append(term)
    if not search:
        search = [question.strip()[:8]]
    search = search[:SEARCH_LIMIT]
    gap = list(topics)
    added = 0
    for token in tokens:
        if len(token) < 4 or added >= 3:
            continue
        if any(token.lower() in item.lower() for item in gap):
            continue
        gap.append(token)
        added += 1
    return {"search": search, "gap": gap, "topics": topics}


def lexical_hits(notes: list[dict], terms: list[str], topics: list[str]) -> list[tuple[dict, int]]:
    scores: dict[str, tuple[dict, int]] = {}
    for term in terms:
        lower = term.lower()
        for note in notes:
            if not is_wiki(note):
                continue
            hit = 0
            if lower in note["relative_path"].lower() or lower in note["title"].lower():
                hit += 2
            if lower in note["body"].lower():
                hit += 1
            if any(lower in tag.lower() for tag in note["tags"]):
                hit += 1
            if hit:
                if any(
                    topic.lower() in note["relative_path"].lower()
                    or topic.lower() in note["title"].lower()
                    or any(topic.lower() == tag.lower() for tag in note["tags"])
                    for topic in topics
                ):
                    hit += 2
                current = scores.get(note["relative_path"])
                scores[note["relative_path"]] = (note, (current[1] if current else 0) + hit)
    ranked = sorted(scores.values(), key=lambda item: (-item[1], item[0]["relative_path"]))
    return [(note, score) for note, score in ranked[:MAX_HITS]]


def adjacency(notes: list[dict], base: list[tuple[dict, int]]) -> tuple[list[dict], list[dict]]:
    by_title = {note["title"]: note for note in notes if is_wiki(note)}
    by_path = {note["relative_path"]: note for note in notes}
    edges = []
    adjacent: list[dict] = []
    for note, _ in base:
        for target_title in note["links"]:
            target = by_title.get(target_title)
            if not target or target["relative_path"] == note["relative_path"]:
                continue
            edges.append({"from_path": note["relative_path"], "to_path": target["relative_path"], "kind": "outlink"})
            if target not in adjacent:
                adjacent.append(target)
    for note in notes:
        if not is_wiki(note):
            continue
        for target_title in note["links"]:
            target = by_title.get(target_title)
            if not target:
                continue
            for base_note, _ in base:
                if target["relative_path"] == base_note["relative_path"] and note["relative_path"] != base_note["relative_path"]:
                    edges.append({"from_path": note["relative_path"], "to_path": base_note["relative_path"], "kind": "backlink"})
                    if note not in adjacent:
                        adjacent.append(note)
    return adjacent[:MAX_ADJACENT], edges


def excerpt_for_source(body: str, keywords: list[str], budget: int) -> tuple[str, bool]:
    terms = []
    for keyword in keywords:
        for chunk in [keyword, *re.split(r"[^0-9A-Za-z\u4e00-\u9fff]+", keyword)]:
            chars = list(chunk.strip())
            if len(chars) < 2:
                continue
            term = "".join(chars).lower()
            if term not in terms:
                terms.append(term)
            if len(chars) >= 3:
                for index in range(len(chars) - 1):
                    pair = (chars[index] + chars[index + 1]).lower()
                    if pair not in terms:
                        terms.append(pair)
    paragraphs = [part.strip() for part in re.split(r"\n\s*\n", body) if part.strip()]
    scored = []
    for index, paragraph in enumerate(paragraphs):
        lower = paragraph.lower()
        score = sum(len(term) for term in terms if term in lower)
        if score:
            scored.append((index, score))
    if not scored:
        return "", False
    scored.sort(key=lambda item: (-item[1], item[0]))
    picked = []
    remaining = budget
    for index, _ in scored:
        if remaining <= 0:
            break
        separator = 2 if picked else 0
        if separator >= remaining:
            break
        picked.append(index)
        remaining -= separator + len(paragraphs[index])
        if remaining < 0:
            break
    picked.sort()
    text = "\n\n".join(paragraphs[index] for index in picked)
    if len(text) > budget:
        text = text[: max(0, budget - 1)] + "…"
    return text, len(picked) < len(paragraphs) or len(text) >= budget


def evaluate_question(notes: list[dict], question: dict) -> dict:
    terms = query_terms(notes, question["question"])
    base = lexical_hits(notes, terms["search"], terms["topics"])
    mode = question["mode_hint"]
    pages = [note for note, _ in base]
    edges: list[dict] = []
    if mode == "deep":
        adjacent, edges = adjacency(notes, base)
        for note in adjacent:
            if note not in pages:
                pages.append(note)
        entities = [note for note in notes if is_wiki(note) and note["type"] == "entity"]
        added = 0
        for entity in entities:
            if added >= MAX_ENTITY or entity in pages:
                continue
            haystack = (entity["title"] + " " + " ".join(entity["tags"]) + " " + entity["body"]).lower()
            if any(term.lower() in haystack for term in terms["search"]):
                pages.append(entity)
                added += 1

    raw_by_path = {note["relative_path"]: note for note in notes}
    sources = []
    if mode == "deep":
        seen = set()
        for page in pages:
            if len(sources) >= MAX_SOURCES:
                break
            candidates = [*page["sources"]]
            for source_id in candidates:
                if source_id in seen:
                    continue
                seen.add(source_id)
                raw_path = page["page_sources"].get(source_id, "")
                if not raw_path or not raw_path.startswith("raw/"):
                    continue
                raw_note = raw_by_path.get(raw_path)
                if not raw_note:
                    continue
                excerpt, excerpted = excerpt_for_source(
                    raw_note["body"],
                    [question["question"], *terms["topics"]],
                    SOURCE_BUDGET,
                )
                sources.append({
                    "source_id": source_id,
                    "wiki_path": page["relative_path"],
                    "raw_path": raw_path,
                    "excerpt": excerpt,
                    "excerpted": excerpted,
                })
                if len(sources) >= MAX_SOURCES:
                    break
        if base == []:
            gaps = ["未命中任何 Wiki 页"]
        else:
            combined = "\n".join(page["body"].lower() for page in pages)
            gaps = [
                f"关键词「{keyword}」在命中页正文中未出现"
                for keyword in terms["gap"]
                if keyword.lower() not in combined
            ]
    else:
        gaps = [] if base else ["未命中任何 Wiki 页"]

    retrieved = {page["relative_path"] for page in pages}
    retrieved.update(source["raw_path"] for source in sources)
    expected = question["expected_paths"]
    expected_wiki = [path for path in expected if path.startswith("知识库/")]
    wiki_matched = [path for path in expected_wiki if path in retrieved]
    all_matched = [path for path in expected if path in retrieved]
    estimated_chars = sum(len(page["body"]) for page in pages) + sum(len(source["excerpt"]) for source in sources)
    budget = DEEP_BUDGET if mode == "deep" else 3000
    return {
        "id": question["id"],
        "category": question["category"],
        "origin": question["origin"],
        "mode": mode,
        "question": question["question"],
        "search_terms": terms["search"],
        "expected_paths": expected,
        "retrieved_paths": sorted(retrieved),
        "wiki_expected": expected_wiki,
        "wiki_matched": wiki_matched,
        "all_matched": all_matched,
        "wiki_hit_rate": round(len(wiki_matched) / len(expected_wiki), 3) if expected_wiki else None,
        "all_expected_hit_rate": round(len(all_matched) / len(expected), 3) if expected else None,
        "a_pass": bool(expected_wiki) and len(wiki_matched) == len(expected_wiki),
        "adjacency_edges": edges,
        "source_traces": sources,
        "gaps": gaps,
        "estimated_chars": min(estimated_chars, budget),
        "budget": budget,
    }


def evaluate(vault: Path) -> dict:
    notes = load_vault(vault)
    payload = json.loads(QUESTIONS.read_text(encoding="utf-8"))
    before = {
        note["relative_path"]: sha256_text(note["raw"])
        for note in notes
        if note["relative_path"].startswith("raw/")
    }
    results = [evaluate_question(notes, question) for question in payload["questions"]]
    after = {
        note["relative_path"]: sha256_text(note["raw"])
        for note in notes
        if note["relative_path"].startswith("raw/")
    }
    by_mode = {}
    for mode in ("fast", "deep"):
        group = [item for item in results if item["mode"] == mode]
        by_mode[mode] = {
            "count": len(group),
            "a_pass": sum(1 for item in group if item["a_pass"]),
            "avg_wiki_hit_rate": round(
                sum(item["wiki_hit_rate"] or 0 for item in group) / len(group), 3
            ) if group else None,
            "avg_all_expected_hit_rate": round(
                sum(item["all_expected_hit_rate"] or 0 for item in group) / len(group), 3
            ) if group else None,
        }
    return {
        "schema": "omnidesk.knowledge-qa.baseline.v1",
        "plan": "Plan 6",
        "generated_by": "tests/evaluation/knowledge-qa/run_static_eval.py",
        "evidence": "script（Python 复刻 vault_search + LinkIndex 邻接 + 实体页补充 + raw 选段；未调用真实模型）",
        "vault": "fixtures/vault",
        "question_count": len(results),
        "proposition": {
            "A": "检索轨迹：expected_paths 中的 Wiki 页是否全部进入复刻检索路径",
            "B": "未判定：逐字引用必须由真实模型输出与夹具原文比对，本静态执行器不做模型调用",
        },
        "a_summary": {
            "pass": sum(1 for item in results if item["a_pass"]),
            "total": len(results),
            "by_mode": by_mode,
        },
        "raw_hashes_before": before,
        "raw_hashes_after": after,
        "raw_hashes_unchanged": before == after,
        "results": results,
    }


def main() -> int:
    if not VAULT.is_dir():
        print(f"fixture vault missing: {VAULT}")
        return 1
    report = evaluate(VAULT)
    OUTPUT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary = report["a_summary"]
    print(f"wrote {OUTPUT.relative_to(HERE.parent.parent.parent)}")
    print(f"A pass {summary['pass']}/{summary['total']}")
    for mode, stats in summary["by_mode"].items():
        print(
            f"{mode}: count={stats['count']} A={stats['a_pass']} "
            f"wiki_rate={stats['avg_wiki_hit_rate']} all_rate={stats['avg_all_expected_hit_rate']}"
        )
    print(f"raw hashes unchanged: {report['raw_hashes_unchanged']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
