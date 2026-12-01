#!/usr/bin/env python3
"""OD-PLAN7-701：Knowledge Quality 审计扩展（静态 + 合成 Vault 端到端）。

覆盖审计报告接口、九类检查项、三个触发点接入、零新增存储与命令基线。
全部使用 /tmp 合成 Vault，只读取真实知识库的缺口文件路径常量，不触碰真实数据。
"""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile

REPO = pathlib.Path(__file__).resolve().parents[3]
SRC = REPO / "desktop" / "src-tauri" / "src"
QUALITY = SRC / "knowledge_quality.rs"
CONSOLIDATION = SRC / "consolidation_knowledge.rs"
INGEST = SRC / "knowledge_ingest.rs"
LIB = SRC / "lib.rs"
BASELINE = REPO / "tests" / "verification" / "desktop" / "evidence" / "od-harden-2043" / "commands-baseline.json"

TOTAL = 0
FAILS: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    global TOTAL
    TOTAL += 1
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    if not ok:
        FAILS.append(name)


def static_checks() -> None:
    quality = QUALITY.read_text(encoding="utf-8")
    consolidation = CONSOLIDATION.read_text(encoding="utf-8")
    ingest = INGEST.read_text(encoding="utf-8")
    lib = LIB.read_text(encoding="utf-8")

    check("module_registered", "pub mod knowledge_quality;" in lib)
    check("report_struct", "pub struct KnowledgeAuditReport" in quality)
    check("report_fields", all(field in quality for field in (
        "pub checked_at: i64", "pub trigger: String", "pub issues: Vec<AuditIssue>",
        "pub counts: BTreeMap<String, usize>",
    )))
    check("issue_fields", all(field in quality for field in (
        "pub kind: String", "pub severity: String", "pub subject: String",
        "pub detail: String", "pub location: String",
    )))
    for kind in (
        "no_source", "topic_isolated", "stale", "evidence_missing",
        "source_conflict", "retrieval_gap", "broken_link", "ambiguous_link",
        "orphan", "over_long", "index_drift", "index_mismatch",
    ):
        check("kind_" + kind, f'AUDIT_KIND_{kind.upper()}: &str = "{kind}"' in quality)
    check("trigger_full", 'AUDIT_TRIGGER_FULL: &str = "manual_full"' in quality)
    check("trigger_consolidation", 'AUDIT_TRIGGER_CONSOLIDATION: &str = "consolidation"' in quality)
    check("severity_values", 'AUDIT_SEVERITY_WARN: &str = "warn"' in quality and 'AUDIT_SEVERITY_INFO: &str = "info"' in quality)
    check("no_scoring", "score" not in quality.lower().split("#[cfg(test)]")[0])

    for function in (
        "check_no_source", "check_isolated_topics", "check_stale_expiry",
        "check_stale_wiki_pages", "check_evidence_missing", "check_source_conflicts",
        "check_retrieval_gaps", "check_link_issues", "check_orphan_pages",
        "check_index_page_issues", "check_index_drift", "reconcile_admitted_with_index",
        "audit_vault", "audit_targets",
    ):
        check("fn_" + function, f"pub fn {function}" in quality)
    check("link_index_reused", "vault_index::build_from_vault" in quality and "note.backlink_count" in quality and "note.outlink_count" in quality)
    check("expiry_preserved", "pub fn check_expiry" in quality and "check_stale_expiry" in quality)
    check("updated_date_mtime_fallback", all(token in quality for token in ("\"updated\"", "\"date\"", "modified()")))
    check("evidence_scope_new_pages", "frontmatter.schema != wiki_page::WIKI_SCHEMA" in quality and "旧卡按目录类型跳过" in quality)
    check("conflict_marker", "CONFLICT：" in quality and "CONFLICT:" in quality)
    check("gap_file_constant", 'RETRIEVAL_GAPS_REL: &str = "知识库/.history/retrieval-gaps.jsonl"' in quality)
    check("gap_read_only", "append_retrieval_gap" not in quality)
    check("drift_tolerance", "INDEX_DRIFT_TOLERANCE: usize = 5" in quality)
    check("overlong_reuses_index_issue", 'issue.code == "wiki_page_too_long"' in quality)
    check("no_new_storage_write", "fs::write" not in quality.split("#[cfg(test)]")[0])

    check("audit_command_attr", "#[tauri::command(async)]\nfn knowledge_audit_run(" in lib)
    check("audit_command_handler", "knowledge_audit_run," in lib)
    check("audit_uses_config_threshold", "knowledge_quality::load_config(&paths.config)?" in lib and "knowledge_quality::audit_vault" in lib)

    check("consolidation_report_issues", "pub issues: Vec<knowledge_quality::AuditIssue>" in consolidation)
    check("consolidation_calls_audit", "knowledge_quality::audit_targets" in consolidation)
    check("consolidation_scope_targets", "kplan\n        .operations\n        .iter()\n        .map(|op| op.target.clone())" in consolidation)
    check("ingest_report_audit", "pub audit_issues: Vec<crate::knowledge_quality::AuditIssue>" in ingest)
    check("ingest_reconciliation_call", "crate::knowledge_quality::reconcile_admitted_with_index(root, &report.admitted)" in ingest)
    check("ingest_parse_failed_kept", "pub parse_failed: Vec<IngestRejection>" in ingest)

    check("baseline_exists", BASELINE.is_file())
    if BASELINE.is_file():
        baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
        names = set(baseline.get("names", []))
        handlers = set(baseline.get("handler_names", []))
        check("baseline_audit_command", "knowledge_audit_run" in names and "knowledge_audit_run" in handlers)
        check("baseline_counts_consistent", baseline.get("count") == baseline.get("handler_count"),
              f"{baseline.get('count')} / {baseline.get('handler_count')}")


def run_cargo(out_path: pathlib.Path) -> tuple[bool, str]:
    cargo = pathlib.Path.home() / ".cargo" / "bin" / "cargo"
    env = dict(os.environ)
    env["PATH"] = str(cargo.parent) + ":" + env.get("PATH", "")
    env["OMNIDESK_AUDIT_E2E_OUT"] = str(out_path)
    result = subprocess.run(
        ["cargo", "test", "--offline", "--lib", "knowledge_quality::tests::audit_e2e_summary", "--", "--test-threads=1"],
        cwd=REPO / "desktop" / "src-tauri",
        env=env,
        capture_output=True,
        text=True,
        timeout=600,
    )
    tail = " | ".join((result.stdout + result.stderr).strip().splitlines()[-3:])
    return result.returncode == 0, tail


def e2e_checks() -> None:
    with tempfile.TemporaryDirectory(prefix="omnidesk-audit-701-") as tmp:
        out_path = pathlib.Path(tmp) / "summary.json"
        ok, tail = run_cargo(out_path)
        check("rust_e2e_test", ok and out_path.is_file(), tail)
        if not out_path.is_file():
            return
        summary = json.loads(out_path.read_text(encoding="utf-8"))
        problem = summary["problem"]
        clean = summary["clean"]
        check("problem_trigger", problem["trigger"] == "manual_full")
        check("clean_zero_issues", clean["issues"] == [], json.dumps(clean["issues"], ensure_ascii=False)[:400])
        check("clean_zero_counts", clean["counts"] == {})
        for kind in (
            "no_source", "topic_isolated", "stale", "evidence_missing",
            "source_conflict", "retrieval_gap", "broken_link", "ambiguous_link",
            "orphan", "over_long", "index_drift",
        ):
            check("detected_" + kind, problem["counts"].get(kind, 0) >= 1, json.dumps(problem["counts"], ensure_ascii=False))
        issue_subjects = {issue["subject"] for issue in problem["issues"]}
        check("locate_no_source", "知识库/概念/无来源.md" in issue_subjects)
        check("locate_isolated_topic", "知识库/主题/孤立主题.md" in issue_subjects)
        check("locate_conflict", "知识库/主题/冲突页.md" in issue_subjects)
        check("locate_broken_target", "不存在" in issue_subjects)
        check("locate_overlong", "知识库/主题/超长.md" in issue_subjects)
        check("locate_gap_keyword", "火星基地" in issue_subjects)
        check("counts_sum_matches", len(problem["issues"]) == sum(problem["counts"].values()))
        check("severity_warn_for_no_source", all(i["severity"] == "warn" for i in problem["issues"] if i["kind"] == "no_source"))
        check("severity_info_for_isolated", all(i["severity"] == "info" for i in problem["issues"] if i["kind"] == "topic_isolated"))


def main() -> int:
    try:
        static_checks()
    except Exception as exc:
        check("static_checks_ran", False, repr(exc))
    try:
        e2e_checks()
    except Exception as exc:
        check("e2e_checks_ran", False, repr(exc))
    print(f"cases={TOTAL} failures={len(FAILS)}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
