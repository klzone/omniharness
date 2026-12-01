#!/usr/bin/env python3
"""OD-PLAN8-801：知识库页面最小面收口（静态 + 合成端到端）。

覆盖：新命令注册、审核页 kind 区分与批量逐项确认、驾驶舱增量区块、
资产页版本历史入口、前端纯函数；Rust 侧用 /tmp 合成 Vault 产出台账与
整合报告，再由真实前端纯函数计算历史时间线。不触碰真实知识库。
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import tempfile

REPO = pathlib.Path(__file__).resolve().parents[3]
SRC = REPO / "desktop" / "src-tauri" / "src"
WEB = REPO / "desktop" / "src"
LIB = SRC / "lib.rs"
WRITER = SRC / "wiki_writer.rs"
CONSOLIDATION = SRC / "consolidation_knowledge.rs"
API = WEB / "api.ts"
TYPES = WEB / "types.ts"
VIEW = WEB / "knowledgeWikiView.ts"
REVIEW = WEB / "shell" / "KnowledgeReviewCenter.tsx"
DASHBOARD = WEB / "shell" / "KnowledgeDashboard.tsx"
VAULT_PAGE = WEB / "shell" / "KnowledgeVaultPage.tsx"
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
    lib = LIB.read_text(encoding="utf-8")
    writer = WRITER.read_text(encoding="utf-8")
    consolidation = CONSOLIDATION.read_text(encoding="utf-8")
    api = API.read_text(encoding="utf-8")
    types = TYPES.read_text(encoding="utf-8")
    view = VIEW.read_text(encoding="utf-8")
    review = REVIEW.read_text(encoding="utf-8")
    dashboard = DASHBOARD.read_text(encoding="utf-8")
    vault_page = VAULT_PAGE.read_text(encoding="utf-8")

    check("cmd_recent_attr", "#[tauri::command(async)]\nfn wiki_recent_updates(" in lib)
    check("cmd_consolidation_attr", "#[tauri::command(async)]\nfn wiki_consolidation_failures(" in lib)
    handlers = lib.split("tauri::generate_handler![", 1)[-1]
    check("cmd_recent_handler", "wiki_recent_updates," in handlers)
    check("cmd_consolidation_handler", "wiki_consolidation_failures," in handlers)
    check("writer_recent_history", "pub fn recent_history(root: &Path, limit: usize)" in writer)
    check("consolidation_summary_fn", "pub fn consolidation_failure_summary(" in consolidation)
    check("consolidation_summary_readonly", "write_consolidation_report" not in consolidation.split("pub fn consolidation_failure_summary", 1)[1].split("fn record_consolidation_governance", 1)[0])

    check("api_recent", 'invoke<WikiHistoryEntry[]>("wiki_recent_updates"' in api and "wikiRecentUpdates(limit = 10)" in api)
    check("api_consolidation", 'invoke<WikiConsolidationFailureSummary>("wiki_consolidation_failures")' in api)
    check("api_audit", 'invoke<KnowledgeAuditReport>("knowledge_audit_run")' in api)
    check("api_history", 'invoke<WikiHistoryEntry[]>("wiki_history_list"' in api and "wikiHistoryList(path: string)" in api)
    check("api_rollback", 'invoke<WikiWriteResult>("wiki_rollback"' in api and "targetSha256" in api)
    check("types_kplan", "KnowledgeReviewKplanOperation" in types and "kplan: KnowledgeReviewKplan | null" in types)
    check("types_audit", "KnowledgeAuditReport" in types and "KnowledgeAuditIssue" in types)
    check("types_history", "WikiHistoryEntry" in types and "WikiConsolidationFailureSummary" in types)

    check("review_kind_filter", "review-kind-filter" in review and "review-kind-${kind}" in review and "setReviewKind(kind)" in review)
    check("review_kplan_ops", "kplanOperations(item)" in review and "operation.target" in review and "operation.reason" in review)
    check("review_risk_badges", "riskTone(operation.risk)" in review and "riskTone(row.risk)" in review)
    check("review_batch_prop", "onBatchDecide" in review and "knowledgeReviewDecide" in vault_page)
    check("review_batch_modal", 'data-testid="review-batch-confirm"' in review and 'data-testid="review-batch-confirm-items"' in review)
    check("review_batch_item_visible", 'data-testid="review-batch-confirm-item"' in review and "selectedConsolidation.map((review) => (" in review)
    check("review_batch_target_visible", 'data-testid="review-batch-op-target"' in review and "kplanOperations(review).map" in review)
    check("review_batch_confirm_submit", 'data-testid="review-batch-confirm-submit"' in review and "submitBatch" in review)

    check("dashboard_audit_block", 'data-testid="dashboard-audit-card"' in dashboard and "auditKindGroups(audit)" in dashboard)
    check("dashboard_audit_top5", "auditWarns.slice(0, 5)" in dashboard and 'data-testid="dashboard-audit-item"' in dashboard)
    check("dashboard_audit_expand", 'data-testid="dashboard-audit-expand"' in dashboard and 'data-testid="dashboard-audit-groups"' in dashboard)
    check("dashboard_pending_kind", 'data-testid="dashboard-pending-updates"' in dashboard and "reviewCounts.pendingConsolidation" in dashboard)
    check("dashboard_recent_updates", 'data-testid="dashboard-recent-updates"' in dashboard and "wikiRecentUpdates" in vault_page)
    check("dashboard_consolidation_failures", 'data-testid="dashboard-consolidation-failures"' in dashboard and "wikiConsolidationFailures" in vault_page)
    check("dashboard_audit_once", vault_page.count("shell.knowledgeAuditRun()") == 1)

    check("assets_history_toggle", 'data-testid="vault-history-toggle"' in vault_page and "wikiHistoryList" in vault_page)
    check("assets_history_list", 'data-testid="vault-history-list"' in vault_page and "buildHistoryTimeline" in vault_page)
    check("assets_history_rollback", 'data-testid="vault-history-rollback"' in vault_page and "shell.wikiRollback" in vault_page)
    check("assets_rollback_confirm", "回滚到此版本" in vault_page and "requestRollback" in vault_page)
    check("assets_rollback_refresh", "await Promise.all([loadScan(), rebuildIndex()])" in vault_page)
    check("assets_history_sha_time", "row.shortSha" in vault_page and "row.timeText" in vault_page and "row.diffSummary" in vault_page)

    for fn in ("riskTone", "reviewKindCounts", "kplanOperations", "highestRisk", "buildHistoryTimeline", "auditKindGroups", "warnAuditIssues"):
        check("pure_fn_" + fn, f"export function {fn}" in view)

    check("baseline_exists", BASELINE.is_file())
    if BASELINE.is_file():
        baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
        names = set(baseline.get("names", []))
        handlers_baseline = set(baseline.get("handler_names", []))
        check("baseline_recent", "wiki_recent_updates" in names and "wiki_recent_updates" in handlers_baseline)
        check("baseline_consolidation", "wiki_consolidation_failures" in names and "wiki_consolidation_failures" in handlers_baseline)
        check("baseline_counts", baseline.get("count") == baseline.get("handler_count"))


def run_rust_e2e(out_path: pathlib.Path) -> dict:
    cargo = pathlib.Path.home() / ".cargo" / "bin" / "cargo"
    env = dict(os.environ)
    env["PATH"] = str(cargo.parent) + ":" + env.get("PATH", "")
    env["OMNIDESK_UI_801_E2E_OUT"] = str(out_path)
    result = subprocess.run(
        ["cargo", "test", "--offline", "--lib", "ui_801_e2e_summary", "--", "--test-threads=1"],
        cwd=REPO / "desktop" / "src-tauri",
        env=env,
        capture_output=True,
        text=True,
        timeout=600,
    )
    tail = (result.stdout + result.stderr).strip().splitlines()[-3:]
    check("rust_e2e_test", result.returncode == 0 and out_path.is_file(), " | ".join(tail))
    return json.loads(out_path.read_text(encoding="utf-8")) if out_path.is_file() else {}


def run_frontend_timeline(summary: dict, workdir: pathlib.Path) -> list[dict]:
    summary_path = workdir / "ui-801-summary.json"
    summary_path.write_text(json.dumps(summary, ensure_ascii=False), encoding="utf-8")
    script = workdir / "timeline.mjs"
    view_url = (VIEW).as_uri()
    script.write_text(
        "import fs from 'node:fs';\n"
        f"import {{ buildHistoryTimeline }} from {json.dumps(view_url)};\n"
        "const summary = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));\n"
        "const rows = buildHistoryTimeline(summary.history.slice().reverse(), summary.current_sha256);\n"
        "console.log(JSON.stringify(rows));\n",
        encoding="utf-8",
    )
    result = subprocess.run(
        ["node", "--experimental-strip-types", str(script), str(summary_path)],
        cwd=REPO / "desktop",
        capture_output=True,
        text=True,
        timeout=120,
    )
    check("frontend_timeline_runs", result.returncode == 0, result.stderr.strip()[-300:])
    return json.loads(result.stdout) if result.returncode == 0 else []


def run_frontend_tests() -> None:
    result = subprocess.run(
        ["node", "--experimental-strip-types", "--test", "src/knowledgeWikiView.test.mjs"],
        cwd=REPO / "desktop",
        capture_output=True,
        text=True,
        timeout=120,
    )
    check("frontend_pure_tests", result.returncode == 0, (result.stdout + result.stderr).strip()[-400:])


def e2e_checks() -> None:
    with tempfile.TemporaryDirectory(prefix="omnidesk-ui-801-") as tmp:
        workdir = pathlib.Path(tmp)
        summary = run_rust_e2e(workdir / "summary.json")
        run_frontend_tests()
        if not summary:
            return
        root = pathlib.Path(summary["root"])
        try:
            check("e2e_root_synthetic", "omnidesk-consolidation-ui-801" in summary["root"], summary["root"])
            history = summary.get("history", [])
            check("e2e_history_three", len(history) == 3, str(len(history)))
            check("e2e_history_actions", [entry["action"] for entry in history] == ["rollback", "update", "create"])
            check("e2e_history_chain", all(history[i]["old_sha256"] == history[i + 1]["new_sha256"] for i in range(2)))
            failures = summary.get("failures", {})
            check("e2e_failure_counts", failures.get("reports") == 1 and failures.get("failed_batches") == 1 and failures.get("failed_operations") == 1, json.dumps(failures, ensure_ascii=False))
            latest = (failures.get("latest") or [{}])[0]
            check("e2e_failure_detail", latest.get("batch_id") == "ui-801" and latest.get("failures", [{}])[0].get("op_id") == "op-1")

            rows = run_frontend_timeline(summary, workdir)
            check("timeline_three_rows", len(rows) == 3, str(len(rows)))
            if rows:
                check("timeline_newest_first", rows[0]["action"] == "rollback" and rows[-1]["action"] == "create")
                check("timeline_current_disabled", rows[0]["restorable"] is False)
                check("timeline_update_restorable", rows[1]["action"] == "update" and rows[1]["restorable"] is True)
                check("timeline_short_sha", len(rows[1]["shortSha"]) == 8 and rows[1]["targetSha"] == history[1]["new_sha256"])
                check("timeline_diff_summary", "要点" in rows[1]["diffSummary"])
        finally:
            shutil.rmtree(root, ignore_errors=True)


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
    raise SystemExit(main())
