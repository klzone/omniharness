#!/usr/bin/env python3
"""OD-PLAN3-301：Topic Wiki 五类页规范、索引扩展与筛选（静态 + 合成 Vault 端到端）。

静态断言覆盖常量、Frontmatter 解析、索引字段、搜索过滤与最小界面；
端到端用 /tmp 合成 Vault 调用真实 Rust build_from_scan、search_scanned
与 sync_wiki_index，核对五类页 + 旧卡混合扫描/索引/搜索/筛选，以及索引.md
只新增「Wiki 页」小节、既有小节不动。不读取、不写入任何真实知识库。
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

REPO = pathlib.Path(__file__).resolve().parents[3]
WIKI = REPO / "desktop/src-tauri/src/wiki_page.rs"
INDEX = REPO / "desktop/src-tauri/src/vault_index.rs"
SEARCH = REPO / "desktop/src-tauri/src/vault_search.rs"
INGEST = REPO / "desktop/src-tauri/src/knowledge_ingest.rs"
VAULT = REPO / "desktop/src-tauri/src/knowledge_vault.rs"
TYPES = REPO / "desktop/src/types.ts"
PAGE = REPO / "desktop/src/shell/KnowledgeVaultPage.tsx"
GRAPH = REPO / "desktop/src/shell/knowledgeGraph.ts"
QUESTIONS = REPO / "tests/evaluation/knowledge-qa/questions.json"
FIXTURES = REPO / "tests/evaluation/knowledge-qa/fixtures/vault"
VALIDATOR = REPO / "tests/evaluation/knowledge-qa/validate_fixtures.py"

TOTAL = 0
FAILS: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    global TOTAL
    TOTAL += 1
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    if not ok:
        FAILS.append(name)


def static_checks() -> None:
    wiki = WIKI.read_text(encoding="utf-8")
    index = INDEX.read_text(encoding="utf-8")
    search = SEARCH.read_text(encoding="utf-8")
    ingest = INGEST.read_text(encoding="utf-8")
    vault = VAULT.read_text(encoding="utf-8")
    types = TYPES.read_text(encoding="utf-8")
    page = PAGE.read_text(encoding="utf-8")

    check("schema_const", 'WIKI_SCHEMA: &str = "omnidesk.wiki.v1"' in wiki)
    for kind in ("topic", "entity", "method", "case", "question"):
        check(f"wiki_type_{kind}", f'WIKI_TYPE_{kind.upper()}: &str = "{kind}"' in wiki)
    check("wiki_types_constant", "pub const WIKI_TYPES" in wiki and all(k in wiki for k in ("topic", "entity", "method", "case", "question")))
    for directory in ("知识库/主题", "知识库/实体", "知识库/方法", "知识库/案例", "知识库/问题", "知识库/概念"):
        check(f"wiki_dir_{directory}", directory in wiki)
    check("legacy_concept_type", 'WIKI_TYPE_CONCEPT: &str = "concept"' in wiki)
    check("frontmatter_parse_fn", "pub fn parse_wiki_frontmatter" in wiki)
    check("frontmatter_tolerates_invalid", 'slice.status != "yaml"' in wiki)
    check("type_inference_fn", "pub fn infer_wiki_type" in wiki and "pub fn resolve_wiki_type" in wiki)
    check("sources_field", "pub sources: Vec<String>" in wiki)
    check("long_page_thresholds", "WIKI_MAX_BYTES: u64 = 100 * 1024" in wiki and "WIKI_MAX_LINES" in wiki)
    check("section_spec", all(item in wiki for item in ("一句话定义", "要点", "不同观点", "历史", "待研究", "相关", "来源")))
    check("conflict_marker", 'WIKI_CONFLICT_MARK: &str = "CONFLICT"' in wiki)
    check("index_heading", 'WIKI_INDEX_HEADING: &str = "Wiki 页"' in wiki)
    check("index_section_apply", "pub fn apply_wiki_section" in wiki)
    check("concept_method_not_duplicated", "WIKI_INDEX_DIRS" in wiki and "WIKI_TYPE_CONCEPT" in wiki)

    check("index_note_wiki_type", "pub wiki_type: String" in index)
    check("index_note_sources", "pub sources: Vec<String>" in index)
    check("index_note_serde_default", index.count("#[serde(default)]") >= 4)
    check("index_wiki_meta", "crate::wiki_page::wiki_meta" in index)
    check("index_long_issue", 'code: "wiki_page_too_long"' in index and "is_over_long_page" in index)

    check("search_query_wiki_type", "pub wiki_type: String" in search)
    check("search_filter", "query.wiki_type.is_empty()" in search and "resolve_wiki_type" in search)
    check("search_hit_wiki_type", "pub wiki_type: String" in search)

    check("ingest_sync_fn", "pub fn sync_wiki_index" in ingest)
    check("ingest_template_section", "## Wiki 页" in ingest)
    check("ingest_apply_hook", ingest.count("sync_wiki_index(root)") >= 1)
    check("sync_hook", "crate::knowledge_ingest::sync_wiki_index(&root)" in vault)
    check("legacy_staging_dirs_kept", 'parts[1] != "概念" && parts[1] != "方法"' in vault)

    check("ts_index_note_wiki_type", "wiki_type: string;" in types)
    check("ts_index_note_sources", "sources: string[];" in types)
    check("ts_query_wiki_type", "wiki_type?: string;" in types)
    check("ui_type_select", 'data-testid="vault-search-wiki-type"' in page and "<select" in page)
    check("ui_type_options", all(f'value="{kind}"' in page for kind in ("topic", "entity", "method", "case", "question", "concept")))
    check("ui_type_badge", "WikiTypeBadge" in page and "wikiTypeFromPath" in page)
    check("ui_query_wiki_type", "wiki_type: wikiTypeFilter" in page)
    check("graph_render_unaffected", GRAPH.is_file() and "wiki_type" not in GRAPH.read_text(encoding="utf-8"))

    check("evaluation_questions", QUESTIONS.is_file())
    check("evaluation_validator", VALIDATOR.is_file())
    check("evaluation_fixtures", FIXTURES.is_dir())
    if QUESTIONS.is_file():
        payload = json.loads(QUESTIONS.read_text(encoding="utf-8"))
        check("evaluation_21_questions", len(payload.get("questions", [])) == 21)


def run_e2e(out_path: pathlib.Path) -> dict:
    cargo = pathlib.Path.home() / ".cargo" / "bin" / "cargo"
    env = dict(os.environ)
    env["PATH"] = str(cargo.parent) + ":" + env.get("PATH", "")
    env["OMNIDESK_WIKI_E2E_OUT"] = str(out_path)
    result = subprocess.run(
        ["cargo", "test", "--offline", "--lib", "knowledge_ingest::tests::wiki_types_e2e_summary",
         "--", "--test-threads=1"],
        cwd=REPO / "desktop" / "src-tauri",
        env=env,
        capture_output=True,
        text=True,
        timeout=600,
    )
    tail = (result.stdout + result.stderr).strip().splitlines()[-3:]
    check("rust_e2e_test", result.returncode == 0 and out_path.is_file(), " | ".join(tail))
    if not out_path.is_file():
        return {}
    return json.loads(out_path.read_text(encoding="utf-8"))


def section(text: str, heading: str) -> str:
    lines = text.splitlines()
    try:
        start = next(i for i, line in enumerate(lines) if line.strip() == heading)
    except StopIteration:
        return ""
    end = next((i for i in range(start + 1, len(lines)) if lines[i].lstrip().startswith("## ")), len(lines))
    return "\n".join(lines[start:end])


def e2e_checks() -> None:
    with tempfile.TemporaryDirectory(prefix="omnidesk-wiki-301-") as tmp:
        first_path = pathlib.Path(tmp) / "summary1.json"
        second_path = pathlib.Path(tmp) / "summary2.json"
        summary = run_e2e(first_path)
        if not summary:
            return
        again = run_e2e(second_path)
        if again:
            check("rebuild_deterministic", (
                summary["fingerprint"] == again["fingerprint"]
                and summary["notes"] == again["notes"]
                and summary["filters"] == again["filters"]
            ), f"{summary['fingerprint']} / {again['fingerprint']}")
            shutil.rmtree(pathlib.Path(again["root"]), ignore_errors=True)

        root = pathlib.Path(summary["root"])
        index_text = (root / "知识库/索引.md").read_text(encoding="utf-8")
        notes = {note["relative_path"]: note for note in summary["notes"]}
        expected_types = {
            "知识库/主题/专项检查.md": "topic",
            "知识库/主题/材料归档.md": "topic",
            "知识库/主题/超长页.md": "topic",
            "知识库/主题/行数超限.md": "topic",
            "知识库/实体/市档案馆.md": "entity",
            "知识库/方法/材料核对流程.md": "method",
            "知识库/案例/季度迎检案例.md": "case",
            "知识库/问题/异地调档备案.md": "question",
            "知识库/概念/留痕管理.md": "concept",
            "知识库/方法/三审三校.md": "method",
        }
        check("snapshot_complete", summary["complete"])
        for path, kind in expected_types.items():
            check("note_type_" + path, notes.get(path, {}).get("wiki_type") == kind,
                  str(notes.get(path, {}).get("wiki_type")))
        check("topic_sources", notes["知识库/主题/专项检查.md"]["sources"] == ["src-3fa9c1d02b7e"])
        check("legacy_sources_empty", notes["知识库/概念/留痕管理.md"]["sources"] == [])
        check("legacy_tags_kept", notes["知识库/概念/留痕管理.md"]["tags"] == ["概念", "监督"])
        check("non_wiki_untyped", notes["notes/普通笔记.md"]["wiki_type"] == "")

        legacy_path = root / "知识库/概念/留痕管理.md"
        legacy_text = legacy_path.read_text(encoding="utf-8")
        check("legacy_card_not_migrated", "schema:" not in legacy_text and "date: 2026-11-19" in legacy_text)
        check("legacy_card_bytes_unchanged",
              hashlib_sha(legacy_path.read_bytes()) == summary["legacy"]["sha256"])

        long_flagged = set(summary["issues"])
        check("long_page_flag", "知识库/主题/超长页.md" in long_flagged)
        check("long_line_page_flag", "知识库/主题/行数超限.md" in long_flagged)
        check("long_page_still_indexed", "知识库/主题/超长页.md" in notes and "知识库/主题/行数超限.md" in notes)

        kind_paths = {item["wiki_type"]: set(item["paths"]) for item in summary["filters"]}
        check("filter_topic_four", len(kind_paths["topic"]) == 4, str(sorted(kind_paths["topic"])))
        check("filter_entity", kind_paths["entity"] == {"知识库/实体/市档案馆.md"})
        check("filter_method_two", kind_paths["method"] == {"知识库/方法/材料核对流程.md", "知识库/方法/三审三校.md"})
        check("filter_case", kind_paths["case"] == {"知识库/案例/季度迎检案例.md"})
        check("filter_question", kind_paths["question"] == {"知识库/问题/异地调档备案.md"})
        check("filter_concept_legacy", kind_paths["concept"] == {"知识库/概念/留痕管理.md"})

        check("sync_changed", summary["sync"]["changed"] is True)
        check("sync_pages", summary["sync"]["pages"] == 7)
        check("sync_idempotent", summary["sync"]["second_changed"] is False)

        wiki = section(index_text, "## Wiki 页")
        check("index_wiki_section", bool(wiki))
        check("index_wiki_rows", len([line for line in wiki.splitlines() if line.strip().startswith("- [")]) == 7)
        check("index_wiki_types", all(f"type：{kind}" in wiki for kind in ("topic", "entity", "case", "question")))
        check("index_no_concept_duplicate", "概念/留痕管理.md" not in wiki)
        check("index_no_method_duplicate", "方法/三审三校.md" not in wiki and "方法/材料核对流程.md" not in wiki)
        check("index_legacy_sections", all(heading in index_text for heading in ("## 概念", "## 方法", "## 原始资料")))
        check("index_legacy_rows_kept", "- [留痕管理](概念/留痕管理.md)" in index_text)
        concept_section = section(index_text, "## 概念")
        check("index_concept_row_count", len([line for line in concept_section.splitlines() if line.strip().startswith("- [")]) == 1)

        raw_files = sorted(path.name for path in (root / "raw").iterdir() if path.is_file())
        check("raw_sources_untouched", raw_files == ["制度汇编-2025.md"])
        check("raw_not_in_wiki_section", "raw/" not in wiki)

        shutil.rmtree(root, ignore_errors=True)


def hashlib_sha(data: bytes) -> str:
    import hashlib
    return hashlib.sha256(data).hexdigest()


def evaluation_fixtures_checks() -> None:
    payload = json.loads(QUESTIONS.read_text(encoding="utf-8"))
    questions = payload.get("questions", [])
    categories = {}
    for item in questions:
        categories[item["category"]] = categories.get(item["category"], 0) + 1
    ten = ["fact", "concept", "synthesis", "multi_topic", "comparison", "data_check",
           "source_trace", "conflict", "gap", "research"]
    check("evaluation_ten_categories", all(categories.get(name, 0) >= 2 for name in ten), str(categories))
    check("evaluation_origin_split", sum(1 for q in questions if q.get("origin") == "synthetic") == 15
          and sum(1 for q in questions if q.get("origin") == "real") == 6)
    fixture_text = "\n".join(
        path.read_text(encoding="utf-8") for path in FIXTURES.rglob("*") if path.is_file()
    )
    check("evaluation_expected_facts_verbatim", all(
        any(fact in (FIXTURES / path).read_text(encoding="utf-8") for path in q["expected_paths"])
        for q in questions for fact in q["expected_facts"]
    ))
    check("evaluation_forbidden_absent", all(marker not in fixture_text for q in questions for marker in q["forbidden"]))
    check("evaluation_topic_pages", len(list((FIXTURES / "知识库/主题").glob("*.md")) ) >= 3)
    check("evaluation_legacy_cards", (FIXTURES / "知识库/概念/留痕管理.md").is_file()
          and (FIXTURES / "知识库/方法/三审三校.md").is_file())


def main() -> int:
    try:
        static_checks()
    except Exception as exc:
        check("static_checks_ran", False, repr(exc))
    try:
        e2e_checks()
    except Exception as exc:
        check("e2e_checks_ran", False, repr(exc))
    try:
        evaluation_fixtures_checks()
    except Exception as exc:
        check("evaluation_checks_ran", False, repr(exc))
    print(f"cases={TOTAL} failures={len(FAILS)}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
