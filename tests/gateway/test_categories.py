from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from omnidesk_engine.web_gateway import load_profile_categories

from .conftest import FakeAdapter, launch, make_config


PROFESSIONAL_CATEGORIES = [
    {"key": "plain", "label": "未分类", "folder": None, "vault": None},
    {"key": "weekly", "label": "工作记录", "folder": "weekly-report", "vault": None},
    {"key": "writing", "label": "文案写作", "folder": "material-writing", "vault": None},
    {"key": "project", "label": "项目跟进", "folder": "project-management", "vault": None},
]


def _config_for_app_root(tmp_path: Path, profile: str):
    app_root = tmp_path / "app"
    config = make_config(tmp_path)
    config = replace(
        config,
        path=str(app_root / "config" / "gateway" / "gateway-config.json"),
        engine=replace(config.engine, profile=profile),
    )
    return config, app_root


def _write_categories(app_root: Path, profile: str, payload: object) -> Path:
    target = app_root / "profiles" / profile / "categories.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return target


def _tuple_categories(payload: dict) -> list[tuple[str, str, object, object]]:
    return [
        (item["key"], item["label"], item["folder"], item["vault"])
        for item in payload["categories"]
    ]


def test_professional_categories_read_from_file(tmp_path: Path) -> None:
    config, app_root = _config_for_app_root(tmp_path, "professional")
    _write_categories(
        app_root,
        "professional",
        {"schema": "omnidesk.profile-categories.v1", "profile": "professional", "categories": PROFESSIONAL_CATEGORIES},
    )

    payload = load_profile_categories(config)

    assert payload["profile"] == "professional"
    assert payload["source"] == "file"
    assert _tuple_categories(payload) == [
        ("plain", "未分类", None, None),
        ("weekly", "工作记录", "weekly-report", None),
        ("writing", "文案写作", "material-writing", None),
        ("project", "项目跟进", "project-management", None),
    ]


def test_standard_profile_without_file_returns_only_plain(tmp_path: Path) -> None:
    config, _app_root = _config_for_app_root(tmp_path, "omnidesk-base")

    payload = load_profile_categories(config)

    assert payload["profile"] == "omnidesk-base"
    assert payload["source"] == "builtin"
    assert _tuple_categories(payload) == [("plain", "未分类", None, None)]


def test_professional_without_file_falls_back_to_four_builtin(tmp_path: Path) -> None:
    config, _app_root = _config_for_app_root(tmp_path, "professional")

    payload = load_profile_categories(config)

    assert payload["source"] == "builtin"
    assert _tuple_categories(payload) == [
        ("plain", "未分类", None, None),
        ("weekly", "工作记录", "weekly-report", None),
        ("writing", "文案写作", "material-writing", None),
        ("project", "项目跟进", "project-management", None),
    ]


def test_schema_mismatch_falls_back_to_builtin(tmp_path: Path) -> None:
    config, app_root = _config_for_app_root(tmp_path, "professional")
    _write_categories(
        app_root,
        "professional",
        {"schema": "omnidesk.profile-categories.v2", "profile": "professional", "categories": PROFESSIONAL_CATEGORIES},
    )

    payload = load_profile_categories(config)

    assert payload["source"] == "builtin"
    assert _tuple_categories(payload) == [
        ("plain", "未分类", None, None),
        ("weekly", "工作记录", "weekly-report", None),
        ("writing", "文案写作", "material-writing", None),
        ("project", "项目跟进", "project-management", None),
    ]


def test_profile_mismatch_falls_back_to_builtin(tmp_path: Path) -> None:
    config, app_root = _config_for_app_root(tmp_path, "professional")
    _write_categories(
        app_root,
        "professional",
        {"schema": "omnidesk.profile-categories.v1", "profile": "omnidesk-base", "categories": PROFESSIONAL_CATEGORIES},
    )

    payload = load_profile_categories(config)

    assert payload["source"] == "builtin"
    assert payload["profile"] == "professional"
    assert len(payload["categories"]) == 4


def test_corrupt_json_falls_back_to_builtin(tmp_path: Path) -> None:
    config, app_root = _config_for_app_root(tmp_path, "professional")
    target = app_root / "profiles" / "professional" / "categories.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("{not-json", encoding="utf-8")

    payload = load_profile_categories(config)

    assert payload["source"] == "builtin"
    assert len(payload["categories"]) == 4


@pytest.mark.parametrize("categories", [[], {"weekly": "工作记录"}, "weekly"])
def test_invalid_categories_shape_falls_back_to_builtin(tmp_path: Path, categories: object) -> None:
    config, app_root = _config_for_app_root(tmp_path, "professional")
    _write_categories(
        app_root,
        "professional",
        {"schema": "omnidesk.profile-categories.v1", "profile": "professional", "categories": categories},
    )

    payload = load_profile_categories(config)

    assert payload["source"] == "builtin"
    assert len(payload["categories"]) == 4


@pytest.mark.parametrize(
    "bad_category",
    [
        {"key": "", "label": "工作记录", "folder": None, "vault": None},
        {"key": "weekly", "label": "", "folder": None, "vault": None},
        {"key": "weekly", "label": "工作记录", "folder": 12, "vault": None},
        {"key": "weekly", "label": "工作记录", "folder": None, "vault": ["x"]},
        "not-an-object",
    ],
)
def test_invalid_item_discards_whole_file(tmp_path: Path, bad_category: object) -> None:
    config, app_root = _config_for_app_root(tmp_path, "professional")
    _write_categories(
        app_root,
        "professional",
        {
            "schema": "omnidesk.profile-categories.v1",
            "profile": "professional",
            "categories": [PROFESSIONAL_CATEGORIES[0], bad_category],
        },
    )

    payload = load_profile_categories(config)

    assert payload["source"] == "builtin"
    assert len(payload["categories"]) == 4


def test_categories_route_returns_file_payload(tmp_path: Path) -> None:
    config, app_root = _config_for_app_root(tmp_path, "professional")
    _write_categories(
        app_root,
        "professional",
        {"schema": "omnidesk.profile-categories.v1", "profile": "professional", "categories": PROFESSIONAL_CATEGORIES},
    )
    harness = launch(config, FakeAdapter())
    try:
        client = harness.client()
        assert client.login()[0] == 200
        status, payload, _ = client.request("GET", "/api/categories")
    finally:
        harness.close()

    assert status == 200
    assert payload["profile"] == "professional"
    assert payload["source"] == "file"
    assert [item["label"] for item in payload["categories"]] == ["未分类", "工作记录", "文案写作", "项目跟进"]
