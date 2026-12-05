"""随记写操作测试（Stage 1）：新建/更新/revisions/409/软删。"""

from pathlib import Path
import json

import pytest

from omnidesk_engine import gateway_worklog
from omnidesk_engine.gateway_fs import ConflictError


def test_create_record(tmp_path: Path) -> None:
    record = gateway_worklog.create_record(
        str(tmp_path),
        {"title": "周会结论", "body": "决定了三件事。", "tags": ["会议", "结论"], "category": "会议"},
    )
    raw = (tmp_path / "工作记录" / (record["id"] + ".md")).read_text(encoding="utf-8")
    assert 'schema: "omnidesk.worklog-record.v1"' in raw
    assert 'category: "会议"' in raw
    assert '- "会议"' in raw
    assert record["body"] == "决定了三件事。"


def test_create_record_derives_title_from_body(tmp_path: Path) -> None:
    record = gateway_worklog.create_record(str(tmp_path), {"title": "", "body": "# 今天的思考\n正文"})
    assert record["title"] == "今天的思考"


def test_update_appends_revision_and_keeps_fields(tmp_path: Path) -> None:
    record = gateway_worklog.create_record(str(tmp_path), {"title": "原题", "body": "旧正文", "tags": ["旧"]})
    record_id = record["id"]
    record_path = tmp_path / "工作记录" / (record_id + ".md")
    # 模拟桌面端扩展字段（raw_input），更新后必须保留。
    raw = record_path.read_text(encoding="utf-8")
    raw = raw.replace('ai_analysis_status: "unanalyzed"', 'ai_analysis_status: "analyzed"\nraw_input: "语音输入"')
    record_path.write_text(raw, encoding="utf-8")
    updated = gateway_worklog.update_record(
        str(tmp_path), record_id,
        {"title": "新题", "body": "新正文"},
        expected_sha256=gateway_worklog.file_sha256(str(record_path)),
    )
    new_raw = record_path.read_text(encoding="utf-8")
    assert updated["title"] == "新题"
    assert 'ai_analysis_status: "analyzed"' in new_raw
    assert 'raw_input: "语音输入"' in new_raw
    revisions = tmp_path / "工作记录" / record_id / "revisions.jsonl"
    entry = json.loads(revisions.read_text(encoding="utf-8").strip().splitlines()[0])
    assert "title" in entry["changed_fields"] and "body" in entry["changed_fields"]
    assert entry["note"] == "修改 title,body"


def test_update_409_on_stale_sha(tmp_path: Path) -> None:
    record = gateway_worklog.create_record(str(tmp_path), {"title": "t", "body": "b"})
    with pytest.raises(ConflictError):
        gateway_worklog.update_record(str(tmp_path), record["id"], {"title": "n"}, expected_sha256="bad")


def test_soft_delete_to_trash(tmp_path: Path) -> None:
    record = gateway_worklog.create_record(str(tmp_path), {"title": "t", "body": "b"})
    record_id = record["id"]
    gateway_worklog.delete_record(str(tmp_path), record_id, expected_sha256=None)
    assert not (tmp_path / "工作记录" / (record_id + ".md")).exists()
    trash = tmp_path / ".trash" / "工作记录"
    assert len(list(trash.glob(record_id + ".*.md"))) == 1

