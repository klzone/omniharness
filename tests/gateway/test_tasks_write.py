"""任务管理写操作测试（Stage 1）：新建/更新/流转/进展/409/软删。

直接调用 gateway_tasks 写层函数并校验落盘字节格式与桌面 task_store.rs 对齐。
"""

from pathlib import Path

import pytest

from omnidesk_engine import gateway_tasks
from omnidesk_engine.gateway_fs import ConflictError

FENCE = chr(45) * 3


def test_create_task_writes_desktop_format(tmp_path: Path) -> None:
    task = gateway_tasks.create_task(
        str(tmp_path),
        {"title": "写周报", "importance": "高", "due_date": "2026-12-10",
         "category": "写作", "quadrant_override": "Q2"},
    )
    raw = (tmp_path / "任务" / (task["id"] + ".md")).read_text(encoding="utf-8")
    assert 'schema: "omnidesk.task.v1"' in raw
    assert 'state: "待开始"' in raw
    assert 'importance: "高"' in raw
    assert 'quadrant_override: "Q2"' in raw
    assert "## 进展" in raw and "## 状态历史" in raw and "## 调整记录" in raw
    assert raw.startswith(FENCE + "\n")


def test_create_task_rejects_bad_importance(tmp_path: Path) -> None:
    with pytest.raises(gateway_tasks.TaskStoreError):
        gateway_tasks.create_task(str(tmp_path), {"title": "x", "importance": "最重要"})


def test_create_task_rejects_bad_date(tmp_path: Path) -> None:
    with pytest.raises(gateway_tasks.TaskStoreError):
        gateway_tasks.create_task(str(tmp_path), {"title": "x", "due_date": "2026/12/01"})


def test_update_preserves_unknown_fields(tmp_path: Path) -> None:
    task = gateway_tasks.create_task(str(tmp_path), {"title": "原题"})
    path = tmp_path / "任务" / (task["id"] + ".md")
    raw = path.read_text(encoding="utf-8")
    patched = raw.replace("source_record_id: null", 'source_record_id: "wr-20260101-1-1"')
    marker = "## 进展\n"
    adjustment = "## 优先级调整\n\n- 2026-01-01T00:00:00Z | due | 2026-12-01（hard） | 客户要求\n\n"
    patched = patched.replace(marker, adjustment + marker, 1)
    path.write_text(patched, encoding="utf-8")
    updated = gateway_tasks.update_task(
        str(tmp_path), task["id"], {"title": "新题"},
        expected_sha256=gateway_tasks.file_sha256(str(path)),
    )
    assert updated["title"] == "新题"
    new_raw = path.read_text(encoding="utf-8")
    assert 'source_record_id: "wr-20260101-1-1"' in new_raw
    assert "客户要求" in new_raw


def test_transition_rejects_illegal_jump(tmp_path: Path) -> None:
    task = gateway_tasks.create_task(str(tmp_path), {"title": "t"})
    completed = gateway_tasks.transition_task(
        str(tmp_path), task["id"], "已完成", note=None, expected_sha256=None
    )
    assert completed["state"] == "已完成"
    with pytest.raises(gateway_tasks.TaskStoreError) as excinfo:
        gateway_tasks.transition_task(str(tmp_path), task["id"], "进行中", note=None, expected_sha256=None)
    assert "非法" in str(excinfo.value)


def test_transition_appends_history(tmp_path: Path) -> None:
    task = gateway_tasks.create_task(str(tmp_path), {"title": "t"})
    updated = gateway_tasks.transition_task(str(tmp_path), task["id"], "进行中", note="开工", expected_sha256=None)
    assert updated["state"] == "进行中"
    raw = (tmp_path / "任务" / (task["id"] + ".md")).read_text(encoding="utf-8")
    assert "待开始 → 进行中 | 开工" in raw


def test_append_progress(tmp_path: Path) -> None:
    task = gateway_tasks.create_task(str(tmp_path), {"title": "t"})
    updated = gateway_tasks.append_task_progress(str(tmp_path), task["id"], "写完初稿", expected_sha256=None)
    assert "写完初稿" in updated["progress_text"]


def test_optimistic_lock_409(tmp_path: Path) -> None:
    task = gateway_tasks.create_task(str(tmp_path), {"title": "t"})
    with pytest.raises(ConflictError):
        gateway_tasks.update_task(str(tmp_path), task["id"], {"title": "n"}, expected_sha256="deadbeef")


def test_soft_delete_to_trash(tmp_path: Path) -> None:
    task = gateway_tasks.create_task(str(tmp_path), {"title": "t"})
    task_id = task["id"]
    path = tmp_path / "任务" / (task_id + ".md")
    gateway_tasks.delete_task(str(tmp_path), task_id, expected_sha256=None)
    assert not path.exists()
    trash = tmp_path / ".trash" / "任务"
    assert len(list(trash.glob(task_id + ".*.md"))) == 1

