#!/usr/bin/env python3
"""Work Review 端到端冒烟（真实 DSH Runtime + 真实模型端点）。

只使用一次性 /tmp DSH_HOME 与合成用例 WR-H02；不读取真实业务材料，不复制凭证。
模型端点默认指向本机 OpenCodex（http://127.0.0.1:10100/v1），可用环境变量覆盖：
  OMNIDESK_SMOKE_BASE_URL / OMNIDESK_SMOKE_MODEL / OMNIDESK_SMOKE_CASE
"""
from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "tests/verification/engine-interface/adapter"))
sys.path.insert(0, str(REPO / "engine"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import _harness as H  # noqa: E402
from omnidesk_engine import SubmitTaskRequest  # noqa: E402
from omnidesk_engine.web_api_adapter import preset_for_intent  # noqa: E402
import ab_runner  # noqa: E402


def main() -> int:
    base_url = os.environ.get("OMNIDESK_SMOKE_BASE_URL", "http://127.0.0.1:10100/v1")
    model = os.environ.get("OMNIDESK_SMOKE_MODEL", "OpenKodo/deepseek-v4.1-flash-1214")
    case_id = os.environ.get("OMNIDESK_SMOKE_CASE", "WR-H02")
    cases = json.loads((Path(__file__).parent / "cases_hard.json").read_text(encoding="utf-8"))["cases"]
    case = next(c for c in cases if c["id"] == case_id)
    prompt = ab_runner.build_prompt(case, "")

    if preset_for_intent("worklog_extract", "professional") != "chat-lite":
        print("FAIL preset_for_intent(worklog_extract, professional) != chat-lite")
        return 1

    root = H.new_root("wr_e2e")
    adapter = None
    try:
        seed = REPO / "runtime/dsh-home-seed/profiles/professional"
        dest = root["dsh_home"] / "profiles" / "professional"
        shutil.copytree(seed, dest)
        shutil.copyfile(REPO / "samples/profiles/professional.profile.patch.yml", dest / "cordis.patch.yml")
        overlay = H.write_overlay(root, "e2e_provider", H.web_overlay_text(base_url, model=model))
        adapter = H.make_web_adapter(
            root, [overlay], profile="professional", init_timeout=90, session_timeout=60, default_timeout=180
        )
        adapter.initialize()
        receipt = adapter.submit_task(
            SubmitTaskRequest(intent="worklog_extract", workspace_dir=str(root["cwd"]), prompt_text=prompt)
        )
        events = [e.to_dict() for e in adapter.stream_events(receipt.omni_task_id, timeout=180)]
        snap = adapter.get_task_status(receipt.omni_task_id)
        status = getattr(snap.status, "value", str(snap.status))
        event_types = [e.get("type") for e in events]
        final = adapter.get_task_result(receipt.omni_task_id)
        content = (final.content or "").strip()
        try:
            output = json.loads(content)
        except ValueError:
            output = None
        expected_match = (case.get("expected") or {}).get("match_task_id")
        matched = bool(
            expected_match
            and output
            and any(c.get("match_task_id") == expected_match for c in (output.get("candidates") or []))
        )
        tool_events = [t for t in event_types if t and ("tool" in t or "approval" in t)]
        passed = status == "succeeded" and output is not None and matched and not tool_events
        print(json.dumps({
            "case": case_id,
            "preset": "chat-lite",
            "task_status": status,
            "text_deltas": sum(1 for t in event_types if t == "text_delta"),
            "json_valid": output is not None,
            "match_task_id": expected_match,
            "matched": matched,
            "tool_or_approval_events": tool_events,
            "content_chars": len(content),
            "result": "pass" if passed else "fail",
        }, ensure_ascii=False))
        return 0 if passed else 1
    finally:
        if adapter is not None:
            try:
                adapter.shutdown(mode="graceful", grace_period=5)
            except Exception:
                pass
        H.drop_root(root)


if __name__ == "__main__":
    raise SystemExit(main())
