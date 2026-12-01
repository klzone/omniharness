#!/usr/bin/env python3
"""OD-PLAN4-401：Wiki Writer 单写入器、版本、Diff、回滚（静态 + 合成 Vault 端到端）。

静态断言覆盖模块注册、单写入器常量、路径白名单、幂等键、历史台账、
回滚命令与命令基线；端到端用 /tmp 合成 Vault 调用真实 Rust
apply_wiki_update/rollback_wiki_page/wiki_history，核对写→改→回滚→历史链→
索引刷新，并确认 .history 不进入扫描。不读取、不写入任何真实知识库。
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
SRC = REPO / "desktop" / "src-tauri" / "src"
WRITER = SRC / "wiki_writer.rs"
WIKI = SRC / "wiki_page.rs"
VAULT = SRC / "knowledge_vault.rs"
VW = SRC / "vault_write.rs"
INGEST = SRC / "knowledge_ingest.rs"
DIF = SRC / "writing_diff.rs"
LIB = SRC / "lib.rs"
BASELINE = REPO / "tests" / "verification" / "desktop" / "evidence" / "od-harden-2043" / "commands-baseline.json"

PAGE = "知识库/主题/专项检查.md"

TOTAL = 0
FAILS: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    global TOTAL
    TOTAL += 1
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    if not ok:
        FAILS.append(name)


def sha256(text: str) -> str:
    import hashlib
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def static_checks() -> None:
    writer = WRITER.read_text(encoding="utf-8")
    wiki = WIKI.read_text(encoding="utf-8")
    vault = VAULT.read_text(encoding="utf-8")
    vault_write = VW.read_text(encoding="utf-8")
    ingest = INGEST.read_text(encoding="utf-8")
    diff = DIF.read_text(encoding="utf-8")
    lib = LIB.read_text(encoding="utf-8")

    check("writer_module_registered", "pub mod wiki_writer;" in lib)
    check("writer_apply_entry", "pub fn apply_wiki_update" in writer)
    check("writer_rollback_entry", "pub fn rollback_wiki_page" in writer)
    check("writer_history_query", "pub fn wiki_history" in writer)
    check("writer_history_dir_const", 'HISTORY_DIR: &str = "知识库/.history"' in writer)
    check("writer_history_log_const", 'HISTORY_LOG_REL: &str = "知识库/.history/history.jsonl"' in writer)
    check("writer_serial_mutex", "static WIKI_WRITE_LOCK: Mutex<()> = Mutex::new(());" in writer)
    check("writer_serial_documented", "多 Agent" in writer and "串行" in writer)
    check("writer_op_id", "pub op_id" in writer and "ACTION_ALREADY_APPLIED" in writer)
    check("writer_already_applied", '"already_applied"' in writer or 'ACTION_ALREADY_APPLIED: &str = "already_applied"' in writer)
    check("writer_expected_sha", "expected_sha256: Option<String>" in writer and "expected_sha256" in writer)
    check("writer_conflict_prefix", "CONFLICT_PREFIX" in writer)
    check("writer_rejects_raw", "raw/ 是只读原始资料" in writer)
    check("writer_rejects_inbox", "inbox/ 是待整理材料" in writer)
    check("writer_rejects_traversal", "路径包含非法片段" in writer)
    check("writer_symlink_guard", "拒绝写入符号链接目录" in writer)
    check("writer_whitelist_uses_wiki_types", "wiki_page::WIKI_TYPES" in writer)
    check("writer_snapshot_format", "{}-{short}.md" in writer)
    check("writer_snapshot_dir_nested", "fn history_rel_for" in writer)
    check("writer_diff_reuses_section_diffs", "writing_diff::section_diffs" in writer)
    check("writer_diff_summary_fields", "新增" in writer and "删除" in writer and "修改" in writer)
    check("writer_atomic_reuse", "vault_write::write_atomically" in writer and "vault_write::write_new_atomically" in writer)
    check("writer_index_refresh_hook", "sync_wiki_index(root)" in writer)
    check("writer_index_issue_not_fatal", "索引刷新失败" in writer)
    check("writer_readback_verify", "写入后重新读取" in writer)
    check("writer_restore_on_history_failure", "已恢复旧内容" in writer)

    check("wiki_history_dir_const", 'WIKI_HISTORY_DIR_NAME: &str = ".history"' in wiki)
    check("vault_excludes_history", "WIKI_HISTORY_DIR_NAME" in vault and 'Some("excluded")' in vault)
    check("vault_write_existing_api_kept", "pub fn create_note(" in vault_write and "pub fn save_note(" in vault_write)
    check("vault_write_atomic_visibility", "pub(crate) fn write_atomically" in vault_write and "pub(crate) fn write_new_atomically" in vault_write)
    check("ingest_sync_public", "pub fn sync_wiki_index" in ingest)
    check("diff_section_diffs_public", "pub fn section_diffs" in diff)

    check("cmd_history_attr", "#[tauri::command(async)]\nfn wiki_history_list(" in lib)
    check("cmd_rollback_attr", "#[tauri::command(async)]\nfn wiki_rollback(" in lib)
    check("cmd_history_handler", "wiki_history_list," in lib)
    check("cmd_rollback_handler", "wiki_rollback," in lib)
    check("cmd_use_single_writer", "wiki_writer::apply_wiki_update" not in lib and "wiki_writer::rollback_wiki_page" in lib)

    check("baseline_exists", BASELINE.is_file())
    if BASELINE.is_file():
        baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
        names = set(baseline.get("names", []))
        handlers = set(baseline.get("handler_names", []))
        check("baseline_has_history", "wiki_history_list" in names and "wiki_history_list" in handlers)
        check("baseline_has_rollback", "wiki_rollback" in names and "wiki_rollback" in handlers)
        check("baseline_counts_consistent", baseline.get("count") == baseline.get("handler_count"),
              f"{baseline.get('count')} / {baseline.get('handler_count')}")


def run_e2e(out_path: pathlib.Path) -> dict:
    cargo = pathlib.Path.home() / ".cargo" / "bin" / "cargo"
    env = dict(os.environ)
    env["PATH"] = str(cargo.parent) + ":" + env.get("PATH", "")
    env["OMNIDESK_WIKI_WRITER_E2E_OUT"] = str(out_path)
    result = subprocess.run(
        ["cargo", "test", "--offline", "--lib", "wiki_writer::tests::wiki_writer_e2e_summary",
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


def e2e_checks() -> None:
    with tempfile.TemporaryDirectory(prefix="omnidesk-wiki-writer-401-") as tmp:
        summary = run_e2e(pathlib.Path(tmp) / "summary.json")
        if not summary:
            return
        root = pathlib.Path(summary["root"])
        try:
            created = summary["create"]
            updated = summary["update"]
            rolled = summary["rollback"]
            history = summary["history"]
            page_after_create = summary["page_after_create"]
            page_after_rollback = summary["page_after_rollback"]

            check("e2e_root_is_synthetic", "omnidesk-wiki-writer-e2e" in summary["root"], summary["root"])
            check("create_action", created["action"] == "create", created["action"])
            check("create_no_snapshot", created["old_snapshot"] is None)
            check("create_sha_matches_content", created["new_sha256"] == sha256(page_after_create))
            check("create_diff_summary", "新建" in created["diff_summary"] and "要点" in created["diff_summary"])
            check("create_index_refreshed", created["index_refreshed"] is True and not created["index_issue"])
            check("page_written", "## 要点" in page_after_create and page_after_create.startswith("---"))

            snapshot_rel = updated["old_snapshot"]
            check("update_action", updated["action"] == "update", updated["action"])
            check("update_old_sha_is_create_new", updated["old_sha256"] == created["new_sha256"])
            check("update_snapshot_path", snapshot_rel is not None and snapshot_rel.startswith("知识库/.history/知识库/主题/专项检查.md/"), str(snapshot_rel))
            check("update_snapshot_content", summary["snapshot_content"] == page_after_create)
            check("update_diff_summary", all(token in updated["diff_summary"] for token in ("新增", "修改", "历史", "要点")), updated["diff_summary"])

            check("rollback_action", rolled["action"] == "rollback", rolled["action"])
            check("rollback_sha_restored", rolled["new_sha256"] == created["new_sha256"])
            check("rollback_old_sha", rolled["old_sha256"] == updated["new_sha256"])
            check("rollback_content_restored", page_after_rollback == page_after_create)
            check("rollback_sha_matches_file", sha256(page_after_rollback) == rolled["new_sha256"])
            check("rollback_keeps_snapshot", rolled["old_snapshot"] is not None)

            check("history_three_entries", len(history) == 3, str(len(history)))
            check("history_actions", [entry["action"] for entry in history] == ["create", "update", "rollback"])
            check("history_paths", all(entry["path"] == PAGE for entry in history))
            check("history_op_ids_unique", len({entry["op_id"] for entry in history}) == 3)
            check("history_shas_chain", all(history[i]["new_sha256"] == history[i + 1]["old_sha256"] for i in range(2)))
            check("history_task_id", all(entry["task_id"] == "task-synthetic" for entry in history[:2]))
            check("history_timestamps", all(entry["at"].count("T") == 1 for entry in history))

            log_path = root / "知识库/.history/history.jsonl"
            check("history_log_exists", log_path.is_file())
            if log_path.is_file():
                lines = [line for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
                ids = ["at", "action", "path", "old_sha256", "new_sha256", "old_snapshot", "diff_summary", "task_id", "op_id"]
                parsed = [json.loads(line) for line in lines]
                check("history_log_line_count", len(lines) == 3, str(len(lines)))
                check("history_log_required_keys", all(all(key in item for key in ids) for item in parsed))
            expected_snapshot = root / snapshot_rel if snapshot_rel else None
            check("snapshot_file_exists", expected_snapshot is not None and expected_snapshot.is_file())
            snapshot_dir = root / "知识库/.history/知识库/主题/专项检查.md"
            snapshots = sorted(path.name for path in snapshot_dir.iterdir()) if snapshot_dir.is_dir() else []
            check("two_snapshots_after_rollback", len(snapshots) == 2, str(snapshots))

            check("index_wiki_section", summary["index_has_wiki_section"] is True)
            check("index_lists_page", summary["index_mentions_page"] is True)
            check("history_not_scanned", summary["history_scan_paths"] == [])
            check("history_excluded_as_dir", (root / "知识库/.history").is_dir())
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
    sys.exit(main())
