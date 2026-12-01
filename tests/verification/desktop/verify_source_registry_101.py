#!/usr/bin/env python3
"""OD-PLAN1-101：Source 标准化（source_id、版本对、解析完整性、三处一致性）。

静态断言覆盖数据模型与接入点；端到端用 /tmp 合成 Vault 调用真实 Rust
`admit_raw_files_with_policy` 与 `ensure_source_registry`，独立核对索引行、
source_registry JSONL、raw_admissions 治理记录三者一致。
不读取、不写入任何真实知识库。
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

REPO = pathlib.Path(__file__).resolve().parents[3]
GOV = REPO / "desktop/src-tauri/src/knowledge_governance.rs"
INGEST = REPO / "desktop/src-tauri/src/knowledge_ingest.rs"
VAULT_WRITE = REPO / "desktop/src-tauri/src/vault_write.rs"
TYPES = REPO / "desktop/src/types.ts"

TOTAL = 0
FAILS: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    global TOTAL
    TOTAL += 1
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    if not ok:
        FAILS.append(name)


def static_checks() -> None:
    gov = GOV.read_text(encoding="utf-8")
    ingest = INGEST.read_text(encoding="utf-8")
    vault_write = VAULT_WRITE.read_text(encoding="utf-8")
    types = TYPES.read_text(encoding="utf-8")

    check("kind_source_registry", 'KIND_SOURCE_REGISTRY: &str = "source_registry"' in gov)
    check("registry_is_jsonl", 'SOURCE_REGISTRY_FILE: &str = "source_registry.v1.jsonl"' in gov)
    check("registry_append_fn", "pub fn append_source_record" in gov)
    check("registry_list_fn", "pub fn list_source_records" in gov)
    check("registry_backfill_fn", "pub fn ensure_source_registry" in gov)
    check("source_id_rule_comment", "前 12 位" in gov and "前 16 位" in gov)
    check("source_id_maker", "pub fn make_source_id" in gov and '"src-"' in gov)
    check("registry_fields", all(field in gov for field in (
        "pub source_id: String", "pub replaces: Option<String>", "pub extracted_chars: u64",
        "pub empty_document: bool", "pub parse_status: String", "pub batch_id: String",
    )))
    check("registry_serde_default", gov.count("#[serde(default)]") >= 5)
    check("registry_actions", '"admit"' in gov and '"replace"' in gov and '"partial"' in gov)
    check("registry_unknown_kind_rejects", "未知的治理记录类型" in gov)

    check("admit_source_registry_record", "SourceRegistryRecord" in ingest)
    check("admit_parse_failed", "pub parse_failed: Vec<IngestRejection>" in ingest)
    check("admit_report_source_id", "pub source_id: String" in ingest)
    check("admit_extracted_chars", "extracted_chars: u64" in ingest)
    check("admit_parse_status", "PARSE_STATUS_FAILED" in ingest and "inspect_source_parse" in ingest)
    check("admit_ensure_registry", "ensure_source_registry" in ingest)
    check("index_line_has_source_id", "source_id：{source_id}" in ingest)
    check("governance_note_has_source_id", 'note: format!(\n                "原名：{}；{} 字节；source_id：{}"' in ingest)
    check("version_pair_replaces", ".find(|(known_name, _)| known_name == &name)" in ingest)
    check("batch_id", "fn batch_id_from_at" in ingest and '"b-{}-{}"' in ingest)

    check("data_file_writer", "pub fn create_data_file" in vault_write and "pub fn save_data_file" in vault_write)
    check("data_file_conflict", "CONFLICT_PREFIX" in vault_write)

    check("ts_admitted_source_id", "source_id?: string;" in types and "KnowledgeRawAdmittedFile" in types)
    check("ts_report_parse_failed", "parse_failed?:" in types)


def index_lines(index_text: str) -> list[str]:
    return [line.strip() for line in index_text.splitlines() if line.strip().startswith("- [")]


def find_index_line(index_text: str, path: str) -> str | None:
    for line in index_lines(index_text):
        if path in line:
            return line
    return None


def read_registry(vault: pathlib.Path) -> list[dict]:
    target = vault / "governance" / "source_registry.v1.jsonl"
    rows = []
    for line in target.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        rows.append(json.loads(line))
    return rows


def read_admissions(vault: pathlib.Path) -> list[dict]:
    target = vault / "governance" / "raw_admissions.v1.md"
    rows = []
    for line in target.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line.startswith("- "):
            continue
        parts = [part.strip() for part in line[2:].split("|")]
        if len(parts) != 5:
            continue
        rows.append({"at": parts[0], "action": parts[1], "subject": parts[2],
                     "sha256": parts[3].removeprefix("sha256:"), "note": parts[4]})
    return rows


def e2e_checks() -> None:
    cargo = pathlib.Path.home() / ".cargo" / "bin" / "cargo"
    with tempfile.TemporaryDirectory(prefix="omnidesk-src-101-") as tmp:
        out = pathlib.Path(tmp) / "summary.json"
        env = dict(os.environ)
        env["PATH"] = str(cargo.parent) + ":" + env.get("PATH", "")
        env["OMNIDESK_SOURCE_E2E_OUT"] = str(out)
        result = subprocess.run(
            ["cargo", "test", "--offline", "--lib", "knowledge_ingest::tests::source_registry",
             "--", "--test-threads=1"],
            cwd=REPO / "desktop" / "src-tauri", env=env, capture_output=True, text=True, timeout=600,
        )
        tail = (result.stdout + result.stderr).strip().splitlines()[-3:]
        check("rust_e2e_test", result.returncode == 0 and out.is_file(), " | ".join(tail))
        if not out.is_file():
            return
        summary = json.loads(out.read_text(encoding="utf-8"))
        vault = pathlib.Path(summary["root"])
        legacy = pathlib.Path(summary["legacy_root"])

        index_text = (vault / "知识库/索引.md").read_text(encoding="utf-8")
        registry = read_registry(vault)
        admissions = read_admissions(vault)

        check("index_has_five_rows", len(index_lines(index_text)) == 5, str(len(index_lines(index_text))))

        # 每个准入 Source：索引行、registry、治理记录三处 source_id/sha/path 一致。
        for item in summary["first_admitted"]:
            line = find_index_line(index_text, item["relative_path"])
            check("index_line_" + item["source_id"], line is not None and
                  f"source_id：{item['source_id']}" in line and item["sha256"] in line,
                  str(line))
            records = [row for row in registry if row["path"] == item["relative_path"]]
            check("registry_row_" + item["source_id"], len(records) == 1 and
                  records[0]["source_id"] == item["source_id"] and
                  records[0]["sha256"] == item["sha256"] and
                  records[0]["status"] == "admitted" and records[0]["action"] == "admit",
                  str(records))
            gov_rows = [row for row in admissions if row["subject"] == item["relative_path"]]
            check("governance_row_" + item["source_id"], len(gov_rows) == 1 and
                  f"source_id：{item['source_id']}" in gov_rows[0]["note"],
                  str(gov_rows))

        # 重复 sha：返回首版 source_id，不新增文件与索引行。
        first_id = summary["first_admitted"][0]["source_id"]
        check("duplicate_returns_existing", summary["duplicate_source_id"] == first_id,
              summary["duplicate_source_id"])
        check("duplicate_not_admitted", not (vault / "raw/副本.md").exists())
        check("duplicate_no_registry_row", all(row["path"] != "raw/副本.md" for row in registry))

        # 版本对：同名不同内容 -> replace + replaces 指向旧 source_id。
        version = summary["version_two"]
        old_id = first_id
        v_rows = [row for row in registry if row["path"] == version["relative_path"]]
        check("version_pair_replace", version["replaces"] == old_id and len(v_rows) == 1 and
              v_rows[0]["action"] == "replace" and v_rows[0]["replaces"] == old_id,
              str(v_rows))
        v_line = find_index_line(index_text, version["relative_path"])
        check("version_index_line", v_line is not None and
              f"source_id：{version['source_id']}" in v_line, str(v_line))

        # 解析完整性：空文档标记、损坏 PDF 进 parse_failed、正常 PDF 不误报。
        by_name = {item["original_name"]: item for item in summary["first_admitted"]}
        check("empty_document_flag", by_name["空.md"]["empty_document"] and
              by_name["空.md"]["parse_status"] == "empty" and by_name["空.md"]["extracted_chars"] == 0)
        check("text_extracted_chars", by_name["制度.md"]["extracted_chars"] == 5 and
              by_name["制度.md"]["parse_status"] == "extracted")
        failed_paths = {row["relative_path"] for row in summary["parse_failed"]}
        check("corrupt_pdf_parse_failed", "raw/损坏.pdf" in failed_paths and
              by_name["损坏.pdf"]["parse_status"] == "failed", str(failed_paths))
        check("valid_pdf_not_parse_failed", "raw/文档.pdf" not in failed_paths and
              by_name["文档.pdf"]["parse_status"] == "deferred")

        # 旧库补建：registry 从 raw_admissions + 索引推导，source_id 与完整哈希一致。
        legacy_index = (legacy / "知识库/索引.md").read_text(encoding="utf-8")
        legacy_registry = read_registry(legacy)
        legacy_admissions = read_admissions(legacy)
        check("legacy_registry_created", len(legacy_registry) == 1, str(legacy_registry))
        legacy_row = legacy_registry[0]
        legacy_hash = re.search(r"sha256：(\w{64})", legacy_index).group(1)
        check("legacy_source_id", legacy_row["source_id"] == summary["legacy_source_id"] and
              legacy_row["source_id"] == "src-" + legacy_hash[:12])
        check("legacy_matches_admission", legacy_admissions[0]["subject"] == legacy_row["path"] and
              legacy_admissions[0]["sha256"] == legacy_hash[:12] and
              legacy_row["status"] == "admitted" and legacy_row["bytes"] == 15, str(legacy_row))

        shutil.rmtree(vault, ignore_errors=True)
        shutil.rmtree(legacy, ignore_errors=True)


def main() -> int:
    static_checks()
    e2e_checks()
    print(f"cases={TOTAL} failures={len(FAILS)}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
