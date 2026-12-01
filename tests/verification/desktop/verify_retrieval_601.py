#!/usr/bin/env python3
"""OD-PLAN6-601：知识检索三档升级（静态断言 + 合成 Vault 端到端）。

覆盖档位判定、宿主深度命令、预算常量、Source 回溯、缺口落盘、Skill 流程与
评测集静态执行器。端到端只在 tests/evaluation/knowledge-qa/fixtures/vault 的
合成 Vault 上复刻检索，不读取或写入真实知识库。
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
SRC = REPO / "desktop" / "src"
RUST = REPO / "desktop" / "src-tauri" / "src"
RETRIEVAL = RUST / "knowledge_retrieval.rs"
LIB = RUST / "lib.rs"
TS = SRC / "knowledgeRetrieval.ts"
TS_TEST = SRC / "knowledgeRetrieval.test.mjs"
API = SRC / "api.ts"
HOME = SRC / "shell" / "HomeChat.tsx"
SKILL = REPO / "skills" / "knowledge-search" / "SKILL.md"
EVAL = REPO / "tests" / "evaluation" / "knowledge-qa"
BASELINE = EVAL / "baseline-after-plan6.json"
COMMANDS = REPO / "tests" / "verification" / "desktop" / "evidence" / "od-harden-2043" / "commands-baseline.json"

TOTAL = 0
FAILS: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    global TOTAL
    TOTAL += 1
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    if not ok:
        FAILS.append(name)


def load_evaluator():
    spec = importlib.util.spec_from_file_location("knowledge_qa_static_eval", EVAL / "run_static_eval.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def main() -> int:
    retrieval = RETRIEVAL.read_text(encoding="utf-8")
    lib = LIB.read_text(encoding="utf-8")
    ts = TS.read_text(encoding="utf-8")
    ts_test = TS_TEST.read_text(encoding="utf-8")
    api = API.read_text(encoding="utf-8")
    home = HOME.read_text(encoding="utf-8")
    skill = SKILL.read_text(encoding="utf-8")

    check("module_registered", "pub mod knowledge_retrieval;" in lib)
    check("fast_budget_unchanged", "pub const FAST_CONTEXT_MAX_CHARS: usize = 3000;" in retrieval)
    check("related_budget", "pub const RELATED_CONTEXT_MAX_CHARS: usize = 8000;" in retrieval)
    check("deep_budget", "pub const DEEP_CONTEXT_MAX_CHARS: usize = 16000;" in retrieval)
    check("source_excerpt_budget", "pub const SOURCE_EXCERPT_MAX_CHARS: usize = 3000;" in retrieval)
    check("reuses_vault_search", "search_scanned(" in retrieval and "SearchQuery" in retrieval)
    check("reuses_link_index", "vault_index::note_links(" in retrieval)
    check("reuses_bounded_read", "read_vault_note_within(" in retrieval)
    check("reuses_writing_excerpt", "writing_section::select_knowledge_excerpt" in retrieval)
    check("source_registry_used", "knowledge_governance::list_source_records" in retrieval)
    check("raw_read_only", "write_atomically(&target" in retrieval
          and "vault_write::create_data_file(" not in retrieval
          and "vault_write::save_data_file(" not in retrieval)
    check("gap_file_path", 'const GAP_LOG_REL: &str = "知识库/.history/retrieval-gaps.jsonl";' in retrieval)
    check("gap_record_fields", all(key in retrieval for key in ('"at"', '"question"', '"keywords"', '"tried_paths"')))
    check("gap_atomic_append", "write_new_atomically" in retrieval and "write_atomically(&target" in retrieval)
    check("no_raw_write_path", "vault_write::create_note" not in retrieval and "vault_write::save_note" not in retrieval)
    check("adjacency_edge_kinds", "outlink" in retrieval and "backlink" in retrieval)
    check("gaps_no_hit_phrase", "未命中任何 Wiki 页" in retrieval)
    check("command_attr", "#[tauri::command(async)]\nfn knowledge_deep_query(" in lib)
    check("command_handler", "knowledge_deep_query," in lib)
    check("command_input_question", "question: String" in lib and "topic_hints: Option<Vec<String>>" in lib)

    check("classify_exported", "export function classifyQueryMode" in ts)
    check("classify_two_modes", 'export type KnowledgeQueryMode = "fast" | "deep";' in ts)
    check("deep_markers", all(word in ts for word in ("深入研究", "详细分析", "综合分析", "对比")))
    check("two_topic_trigger", "topics.length >= 2" in ts)
    check("related_auto_reason", "关联扩展自动包含" in ts or "关联" in ts)
    check("ts_deep_budget", "KNOWLEDGE_DEEP_CONTEXT_MAX_CHARS = 16000" in ts)
    check("ts_related_budget", "KNOWLEDGE_RELATED_CONTEXT_MAX_CHARS = 8000" in ts)
    check("ts_fast_budget", "KNOWLEDGE_CONTEXT_MAX_CHARS = 3000" in ts)
    check("deep_context_builder", "export function buildDeepKnowledgeContext" in ts)
    check("deep_citation_source_kind", "kind: \"source\"" in ts and "kind: \"wiki\"" in ts)
    check("api_wrapper", "knowledgeDeepQuery(" in api and '"knowledge_deep_query"' in api)
    check("home_calls_deep", "classification.mode === \"deep\"" in home and "shell.knowledgeDeepQuery" in home)
    check("home_tier_notice", "knowledgeTierNoticeText" in home)
    check("fast_path_kept", "knowledgeNoticeText(search.hits.length, 0, 0)" in home)
    check("js_tests", all(name in ts_test for name in (
        "Plan 6：单主题与普通问句保持快速档",
        "Plan 6：显式标记与多主题命中进入深度档",
        "Plan 6：深度上下文包含邻接页、Source 回溯与缺口",
    )))

    check("skill_three_tiers", "三档流程" in skill and "快速" in skill and "关联" in skill and "深度" in skill)
    check("skill_keeps_two_hops", "两跳仍是硬约束" in skill)
    check("skill_source_backtrace", "source_id" in skill and "raw/" in skill)
    check("skill_gap_honesty", "如实列缺口" in skill and "不拿常识补" in skill)

    check("rust_tests", all(name in retrieval for name in (
        "deep_query_expands_adjacency_and_traces_sources_without_writing_raw",
        "missing_keyword_becomes_gap_and_persists_jsonl",
        "no_wiki_hit_reports_the_explicit_gap_phrase",
        "related_budget_keeps_pages_under_eight_thousand_chars",
        "budget_constants_match_plan_six",
    )))
    check("raw_hash_assertion", "src-aaaaaaaaaaaa" in retrieval and "sha256_hex(&raw_after)" in retrieval)

    if COMMANDS.is_file():
        baseline = json.loads(COMMANDS.read_text(encoding="utf-8"))
        check("command_baseline_updated", "knowledge_deep_query" in baseline.get("names", []))
        check("command_baseline_counts", baseline.get("count") == baseline.get("handler_count"),
              f"{baseline.get('count')} / {baseline.get('handler_count')}")
    else:
        check("command_baseline_exists", False, str(COMMANDS))

    # 合成 Vault 端到端：复用静态评测器的复刻检索，不触碰真实知识库。
    evaluation = load_evaluator()
    report = evaluation.evaluate(EVAL / "fixtures" / "vault")
    check("eval_question_count", report["question_count"] == 21, str(report["question_count"]))
    check("eval_a_pass_all", report["a_summary"]["pass"] == 21, str(report["a_summary"]))
    check("eval_raw_hashes_unchanged", report["raw_hashes_unchanged"] is True)
    q09 = next(item for item in report["results"] if item["id"] == "q09")
    check("eval_q09_multi_topic_paths", q09["a_pass"] and len(q09["wiki_matched"]) == 4, str(q09["wiki_matched"]))
    q19 = next(item for item in report["results"] if item["id"] == "q19")
    check("eval_q19_reports_gap", any("跨省调档备案时限" in gap for gap in q19["gaps"]), str(q19["gaps"]))
    check("eval_b_not_judged", "未判定" in report["proposition"]["B"])
    if BASELINE.is_file():
        baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
        check("baseline_report_has_a_summary", baseline.get("a_summary", {}).get("pass") == 21)
    else:
        check("baseline_report_exists", False, str(BASELINE))

    print(f"cases={TOTAL} failures={len(FAILS)}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
