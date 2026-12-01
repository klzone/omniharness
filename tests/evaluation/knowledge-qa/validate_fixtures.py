#!/usr/bin/env python3
"""知识问答评测集自检（Plan 3，纯静态，不调用模型）。

校验 questions.json 的结构、十类覆盖、70/30 构成，以及：
  * expected_paths 都存在于 fixtures/vault；
  * 每条 expected_facts 至少在一个 expected_path 里逐字出现；
  * 所有 forbidden 标记在整份夹具中都不存在（否则模型可能“合法”命中，
    反记忆判定就失效）。

用法：python3 tests/evaluation/knowledge-qa/validate_fixtures.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
QUESTIONS = HERE / "questions.json"
VAULT = HERE / "fixtures" / "vault"

CATEGORIES = [
    "fact",
    "concept",
    "synthesis",
    "multi_topic",
    "comparison",
    "data_check",
    "source_trace",
    "conflict",
    "gap",
    "research",
]
REQUIRED_FIELDS = ("id", "category", "question", "expected_paths", "expected_facts", "forbidden", "mode_hint")

total = 0
failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    global total
    total += 1
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    if not ok:
        failures.append(name)


def read_fixtures() -> dict[str, str]:
    texts: dict[str, str] = {}
    for path in sorted(VAULT.rglob("*")):
        if path.is_file():
            texts[path.relative_to(VAULT).as_posix()] = path.read_text(encoding="utf-8")
    return texts


def main() -> int:
    check("vault_exists", VAULT.is_dir(), str(VAULT))
    if not VAULT.is_dir():
        print(f"cases={total} failures={len(failures)}")
        return 1
    try:
        payload = json.loads(QUESTIONS.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"FAIL questions_json :: {exc}")
        return 1
    questions = payload.get("questions")
    check("questions_is_list", isinstance(questions, list))
    if not isinstance(questions, list):
        print(f"cases={total} failures={len(failures)}")
        return 1
    check("declared_count_matches", payload.get("count") == len(questions) == 21, f"{payload.get('count')} / {len(questions)}")
    check("schema_field", payload.get("schema") == "omnidesk.knowledge-qa.questions.v1")
    check("vault_field", payload.get("vault") == "fixtures/vault")

    fixtures = read_fixtures()
    check("fixtures_not_empty", bool(fixtures), str(len(fixtures)))

    ids: list[str] = []
    categories: dict[str, int] = {name: 0 for name in CATEGORIES}
    origins = {"synthetic": 0, "real": 0}
    structure_ok = True
    for index, item in enumerate(questions):
        label = f"q{index + 1}"
        if not isinstance(item, dict):
            check(f"item_object_{label}", False)
            structure_ok = False
            continue
        missing = [field for field in REQUIRED_FIELDS if field not in item]
        check(f"required_fields_{label}", not missing, ",".join(missing))
        structure_ok = structure_ok and not missing
        ids.append(str(item.get("id", "")))
        category = item.get("category", "")
        if category in categories:
            categories[category] += 1
        else:
            check(f"known_category_{label}", False, str(category))
        origin = item.get("origin", "")
        if origin in origins:
            origins[origin] += 1
        else:
            check(f"known_origin_{label}", False, str(origin))
        check(f"mode_hint_{label}", item.get("mode_hint") in ("fast", "deep"), str(item.get("mode_hint")))
        question = item.get("question")
        check(f"question_text_{label}", isinstance(question, str) and bool(question.strip()))
        for field in ("expected_paths", "expected_facts", "forbidden"):
            value = item.get(field)
            check(f"{field}_list_{label}", isinstance(value, list) and all(isinstance(v, str) for v in value) and bool(value))

    check("ids_unique", len(ids) == len(set(ids)), str(ids))

    for category in CATEGORIES:
        check(f"category_coverage_{category}", categories[category] >= 2, str(categories[category]))
    covered = [name for name in CATEGORIES if categories[name] > 0]
    check("ten_categories_covered", len(covered) == 10, str(covered))

    check("origin_split_70_30", origins == {"synthetic": 15, "real": 6}, str(origins))
    if payload.get("origin_split"):
        check(
            "origin_split_declared",
            payload["origin_split"] == {"synthetic": 15, "real": 6},
            str(payload["origin_split"]),
        )

    for item in questions:
        if not isinstance(item, dict):
            continue
        qid = str(item.get("id", "?"))
        paths = item.get("expected_paths") if isinstance(item.get("expected_paths"), list) else []
        for path in paths:
            check(f"expected_path_exists_{qid}_{path}", path in fixtures)
        facts = item.get("expected_facts") if isinstance(item.get("expected_facts"), list) else []
        for fact in facts:
            check(
                f"expected_fact_in_fixtures_{qid}_{fact[:12]}",
                any(fact in fixtures.get(path, "") for path in paths),
            )
        forbidden = item.get("forbidden") if isinstance(item.get("forbidden"), list) else []
        for marker in forbidden:
            check(
                f"forbidden_absent_{qid}_{marker[:12]}",
                not any(marker in text for text in fixtures.values()),
            )

    # 五类目录与旧目录都要真实存在，保证评测夹具覆盖类型筛选。
    for rel in [
        "知识库/主题/专项检查.md",
        "知识库/实体/市档案馆.md",
        "知识库/方法/三审三校.md",
        "知识库/案例/季度迎检案例.md",
        "知识库/问题/异地调档备案.md",
        "知识库/概念/留痕管理.md",
    ]:
        check(f"wiki_type_dir_present_{rel}", rel in fixtures)
    check("topic_pages_count", sum(1 for key in fixtures if key.startswith("知识库/主题/")) >= 3)
    check("raw_sources_present", all(
        f"raw/{name}" in fixtures for name in ("制度汇编-2025.md", "会议纪要-2026.md", "旧版办法-2024.md")
    ))
    check("index_wiki_section", "## Wiki 页" in fixtures.get("知识库/索引.md", ""))
    check("legacy_cards_not_migrated", "date: 2026-11-19" in fixtures.get("知识库/概念/留痕管理.md", "")
          and "schema:" not in fixtures.get("知识库/概念/留痕管理.md", ""))

    print(f"cases={total} failures={len(failures)}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
