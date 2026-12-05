

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))

from sync_boundary import SyncBoundaryError, check_stignore, check_sync_config


class TestSyncConfig:
    def test_allowed_markdown_folder_passes(self) -> None:
        result = check_sync_config({"folders": [
            {"path": "/home/you/OmniDesk/work/写作", "label": "写作"},
            {"path": "/home/you/OmniDesk/work/工作记录", "label": "工作记录"},
            {"path": "/home/you/OmniDesk/库/知识库", "label": "知识库"},
        ]})
        assert result["violations"] == []
        assert len(result["allowed"]) == 3

    def test_sqlite_and_credentials_folders_rejected(self) -> None:
        result = check_sync_config({"folders": [
            {"path": "/home/you/OmniDesk/app/engine-state", "label": "引擎状态"},
            {"path": "/home/you/OmniDesk/runtime/dsh-home", "label": "DSH"},
            {"path": "/home/you/data/db.sqlite", "label": "数据库"},
            {"path": "/home/you/OmniDesk/app/config/gateway", "label": "网关配置"},
        ]})
        assert result["allowed"] == []
        assert len(result["violations"]) == 4
        reasons = " ".join(v["reason"] for v in result["violations"])
        assert "engine-state" in reasons
        assert "dsh-home" in reasons
        assert ".sqlite" in reasons

    def test_nested_forbidden_fragment_rejected(self) -> None:
        result = check_sync_config({"folders": [
            {"path": "/home/you/OmniDesk/work/写作/model-cache-backup", "label": "嵌套缓存"},
        ]})
        assert len(result["violations"]) == 1

    def test_out_of_allowlist_folder_rejected(self) -> None:
        result = check_sync_config({"folders": [
            {"path": "/home/you/Documents/私人文件", "label": "私人"},
        ]})
        assert result["allowed"] == []
        assert "不在白名单前缀内" in result["violations"][0]["reason"]

    def test_folders_not_list_raises(self) -> None:
        import pytest
        with pytest.raises(SyncBoundaryError):
            check_sync_config({"folders": "not-a-list"})


class TestStignore:
    def test_required_patterns_present(self) -> None:
        content = "\n".join([
            "// 自动生成：同步边界保护",
            "*.sqlite",
            "*.db",
            ".credentials*",
            "owner.json",
        ])
        result = check_stignore(content)
        assert result["missing_required"] == []

    def test_missing_patterns_flagged(self) -> None:
        result = check_stignore("*.sqlite")
        assert set(result["missing_required"]) == {"*.db", ".credentials*", "owner.json"}

    def test_real_shape_config(self) -> None:
        # 与 Syncthing REST /config 的真实形状对齐（folders 数组 + path/label/paused）。
        config = {
            "folders": [
                {"path": "/Users/you/OmniDesk/work/写作", "label": "写作", "paused": False, "type": "sendreceive"},
                {"path": "/Users/you/OmniDesk/runtime/agents-home", "label": "agents", "paused": False},
            ]
        }
        result = check_sync_config(config)
        assert len(result["allowed"]) == 1
        assert result["allowed"][0]["label"] == "写作"
        assert len(result["violations"]) == 1


class TestRealpathGuard:
    def test_dotdot_traversal_rejected(self) -> None:
        """P1-4：含 .. 的路径直接拒绝（子串检查可被绕过）。"""
        result = check_sync_config({"folders": [
            {"path": "/Users/you/OmniDesk/库/知识库/../../敏感目录", "label": "穿越"},
        ]})
        assert result["allowed"] == []
        assert ".." in result["violations"][0]["reason"]

    def test_sibling_prefix_with_data_root(self) -> None:
        """P1-4：data_root + commonpath 严格校验。"""
        result = check_sync_config({"folders": [
            {"path": "/Users/you/OmniDeskData/work/写作", "label": "合法"},
            {"path": "/Users/you/OmniDeskData-work/secret", "label": "兄弟目录"},
        ]}, data_root="/Users/you/OmniDeskData")
        assert len(result["allowed"]) == 1
        assert result["allowed"][0]["label"] == "合法"
        assert len(result["violations"]) == 1
