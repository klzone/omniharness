#!/usr/bin/env python3
"""OD-ARCH-048 —— Web API 适配层纯单元测试（不启动引擎、不联网）。

覆盖：WS 错误帧两种形态、assistant-stream 帧翻译、命令参数顺序、
诊断文本脱敏、turn/end 各终态映射。

证据等级：static（纯 Python 单元测试）。
运行：python3 -m unittest -v test_web_api_unit
"""

from __future__ import annotations

import time
import unittest
import socket
import threading
import shutil
import tempfile
import json
import os
from pathlib import Path

import _harness as H  # noqa: F401 - 负责把 engine/ 加进 sys.path

from omnidesk_engine import EngineError, EngineErrorCode, TaskState
from omnidesk_engine.contract import EventType
from omnidesk_engine.task_core import _TaskRecord
from omnidesk_engine.task_core import SubmitTaskRequest
from omnidesk_engine.contract import CancelPhase
from omnidesk_engine.web_api_adapter import WebApiAdapter
from omnidesk_engine.web_api_adapter import _ApprovalChannel
from omnidesk_engine.node_runtime import resolve_node
from omnidesk_engine.security import DataMasker, DictEntry, MaskMapping
from omnidesk_engine.security.stream_unmask import StreamUnmasker


def make_adapter(tmp_state="/tmp/od048-unit-state", **kwargs):
    """构造但不启动：__init__ 不 spawn 进程。"""
    return WebApiAdapter(command=["node", "/nonexistent/bin.js"], cwd="/tmp",
                         state_dir=tmp_state, **kwargs)


def make_record(state=TaskState.RUNNING):
    return _TaskRecord(omni_task_id="omni-unit", intent="unit", workspace_dir="/tmp",
                       idempotency_key=None, created_at=time.time(), state_since=time.time(),
                       state=state, evidence_source="process_state")


class SessionForkTests(unittest.TestCase):
    """OD-ARCH-079：原生会话分支只认 turn/end 的真实序号，失败如实报错。

    不启动引擎、不发网络请求：`_rpc` 用替身，只核对发出去的请求与返回值处理。
    """

    def setUp(self):
        self.adapter = make_adapter(tmp_state="/tmp/od079-unit-state")
        self.record = make_record()
        self.record.engine_session_id = "sess-parent"
        self.calls = []

    def patch_rpc(self, result):
        self.adapter._rpc = lambda method, args, timeout, **kw: (
            self.calls.append((method, dict(args))) or result
        )

    def test_turn_end_seq_records_non_negative_int(self):
        self.adapter._record_turn_end_seq(self.record, {"type": "turn/end", "seq": 42})
        self.assertEqual(self.record.turn_end_seq, 42)

    def test_turn_end_seq_ignores_missing_or_invalid(self):
        for bad in (None, "42", 4.5, True, -1, {"n": 1}):
            with self.subTest(bad=bad):
                record = make_record()
                self.adapter._record_turn_end_seq(record, {"seq": bad})
                self.assertIsNone(record.turn_end_seq)
        # 已有合法值时，后续异常帧不得把它改坏。
        self.adapter._record_turn_end_seq(self.record, {"seq": 7})
        self.adapter._record_turn_end_seq(self.record, {"seq": "x"})
        self.assertEqual(self.record.turn_end_seq, 7)

    def test_turn_end_seq_reaches_task_status(self):
        self.adapter._tasks[self.record.omni_task_id] = self.record
        self.adapter._record_turn_end_seq(self.record, {"seq": 9})
        status = self.adapter.get_task_status(self.record.omni_task_id)
        self.assertEqual(status.engine_turn_end_seq, 9)
        self.assertEqual(status.to_dict()["engine_turn_end_seq"], 9)

    def test_fork_session_sends_native_request(self):
        self.patch_rpc({"sessionId": "sess-child"})
        fork = self.adapter.fork_session("sess-parent", at_seq=12)
        self.assertEqual(
            self.calls[-1],
            ("session/fork", {"request": {"sessionId": "sess-parent", "atSeq": 12}}),
        )
        self.assertEqual(fork.parent_session_id, "sess-parent")
        self.assertEqual(fork.engine_session_id, "sess-child")
        self.assertEqual(fork.at_seq, 12)

    def test_fork_session_omits_at_seq_when_unknown(self):
        self.patch_rpc({"sessionId": "sess-child"})
        self.adapter.fork_session("sess-parent")
        self.assertEqual(self.calls[-1][1], {"request": {"sessionId": "sess-parent"}})

    def test_fork_session_carries_cwd_to_child(self):
        self.adapter._session_cwd["sess-parent"] = "/tmp/ws"
        self.patch_rpc({"sessionId": "sess-child"})
        self.adapter.fork_session("sess-parent", at_seq=3)
        self.assertEqual(self.adapter._session_cwd.get("sess-child"), "/tmp/ws")

    def test_fork_session_rejects_bad_arguments(self):
        self.patch_rpc({"sessionId": "sess-child"})
        for at_seq in (-1, True, "3", 1.5):
            with self.subTest(at_seq=at_seq):
                with self.assertRaises(Exception):
                    self.adapter.fork_session("sess-parent", at_seq=at_seq)
        with self.assertRaises(Exception):
            self.adapter.fork_session("")
        self.assertEqual(self.calls, [], "参数不合法时不得发出 session/fork")

    def test_fork_session_rejects_unusable_reply(self):
        for reply in ({}, {"sessionId": ""}, ["sess-child"], "ok"):
            with self.subTest(reply=reply):
                self.patch_rpc(reply)
                with self.assertRaises(Exception):
                    self.adapter.fork_session("sess-parent", at_seq=1)


class ForkServiceRoutingTests(unittest.TestCase):
    """serve 层：ACP 通道没有 fork 时必须如实回 unsupported，不得退回本地重放。"""

    def service(self):
        import io

        from omnidesk_engine.serve import EngineService

        return EngineService(stdin=io.StringIO(), stdout=io.StringIO())

    def test_acp_channel_reports_unsupported(self):
        svc = self.service()
        svc._adapter = object()  # ACP 适配器没有 fork_session
        svc._channel = "acp"
        svc.m_fork_session("req-1", {"engine_session_id": "sess-1", "at_seq": 2})
        out = svc._stdout.getvalue()
        self.assertIn("unsupported", out)
        self.assertNotIn("result", out)

    def test_web_channel_delegates_at_seq(self):
        svc = self.service()
        seen = {}

        class Adapter:
            def fork_session(self, session_id, at_seq=None):
                seen["args"] = (session_id, at_seq)

                class Fork:
                    def to_dict(self):
                        return {"engine_session_id": "sess-child", "at_seq": at_seq}

                return Fork()

        svc._adapter = Adapter()
        svc._channel = "web-api"
        svc.m_fork_session("req-2", {"engine_session_id": "sess-1", "at_seq": "5"})
        self.assertEqual(seen["args"], ("sess-1", 5))
        self.assertIn("sess-child", svc._stdout.getvalue())


class FrameErrorTests(unittest.TestCase):
    def test_top_level_error(self):
        # 实测形态：{"type":"error","streamId":...,"error":{"code":"session/not-found"}}
        msg = {"type": "error", "streamId": "s1",
               "error": {"code": "session/not-found", "message": "gone"}}
        self.assertEqual(WebApiAdapter._frame_error(msg),
                         {"code": "session/not-found", "message": "gone"})

    def test_nested_value_error(self):
        msg = {"value": {"type": "error", "error": {"code": "unsupported", "message": "no"}}}
        self.assertEqual(WebApiAdapter._frame_error(msg)["code"], "unsupported")

    def test_error_without_payload_still_detected(self):
        self.assertIn("message", WebApiAdapter._frame_error({"type": "error"}))

    def test_normal_frame_has_no_error(self):
        for msg in ({}, {"type": "ack"}, {"value": {"type": "snapshot"}},
                    {"value": {"type": "event", "event": {"type": "turn/end"}}}):
            self.assertIsNone(WebApiAdapter._frame_error(msg), msg)

    def test_not_found_maps_to_unknown_session_and_unsupported(self):
        adapter = make_adapter()
        with self.assertRaises(Exception) as ctx:
            adapter._raise_follow_error({"error": {"code": "session/not-found"}}, "s1")
        self.assertEqual(ctx.exception.code.value, "unknown_session")
        with self.assertRaises(Exception) as ctx2:
            adapter._raise_follow_error({"error": {"code": "session/follow-unsupported"}}, "s1")
        self.assertEqual(ctx2.exception.code.value, "unsupported")
        with self.assertRaises(Exception) as ctx3:
            adapter._raise_follow_error({"error": {"code": "boom", "message": "x"}}, "s1")
        self.assertEqual(ctx3.exception.code.value, "engine_unavailable")


class StreamFrameTests(unittest.TestCase):
    def setUp(self):
        self.adapter = make_adapter()
        self.record = make_record()

    def frame(self, chunk):
        return {"type": "chunk", "chunk": chunk}

    def test_text_delta_appends_and_emits(self):
        reason = self.adapter._on_stream_frame(
            self.record, self.frame({"type": "text-delta", "text": "合成"}))
        self.assertIsNone(reason)
        self.assertEqual(self.record.text_parts, ["合成"])
        self.assertEqual(self.record.text_len, 2)
        events = [e for e in self.record.events if e.type == EventType.TEXT_DELTA]
        self.assertEqual(len(events), 1)
        self.assertTrue(events[0].payload["streamed"])
        self.assertEqual(events[0].payload["chars"], 2)

    def test_empty_delta_ignored(self):
        self.adapter._on_stream_frame(self.record, self.frame({"type": "text-delta", "text": ""}))
        self.assertEqual(self.record.text_parts, [])
        self.assertEqual(self.record.seq, 0)  # 空增量不产生事件

    def test_finish_reason_returned(self):
        reason = self.adapter._on_stream_frame(
            self.record, self.frame({"type": "finish", "reason": {"kind": "max-tokens"}}))
        self.assertEqual(reason, "max-tokens")

    def test_usage_becomes_progress(self):
        self.adapter._on_stream_frame(
            self.record, self.frame({"type": "usage", "usage": {"inputTokens": 3}}))
        progress = [e for e in self.record.events if e.type == EventType.PROGRESS]
        self.assertEqual(progress[0].payload["kind"], "usage")
        self.assertEqual(progress[0].payload["usage"]["inputTokens"], 3)

    def test_reasoning_delta_becomes_thought_progress(self):
        reason = self.adapter._on_stream_frame(
            self.record, self.frame({"type": "reasoning-delta", "text": "合成思考"}))
        self.assertIsNone(reason)
        self.assertEqual(self.record.text_parts, [])
        progress = [e for e in self.record.events if e.type == EventType.PROGRESS]
        self.assertEqual(len(progress), 1)
        self.assertEqual(progress[0].payload["kind"], "thought_delta")
        self.assertEqual(progress[0].payload["text"], "合成思考")
        self.assertEqual(progress[0].payload["chars"], 4)
        self.assertEqual(progress[0].payload["note"], "思考内容不计入最终结果")

    def test_stream_end_non_committed_is_progress(self):
        self.adapter._on_stream_frame(self.record, {"type": "end", "outcome": {"kind": "aborted"}})
        progress = [e for e in self.record.events if e.type == EventType.PROGRESS]
        self.assertEqual(progress[0].payload["outcome"], "aborted")

    def test_unknown_chunk_becomes_diagnostic_progress(self):
        self.assertIsNone(self.adapter._on_stream_frame(self.record, self.frame({"type": "nope"})))
        progress = [e for e in self.record.events if e.type == EventType.PROGRESS]
        self.assertEqual(progress[-1].payload, {"kind": "unknown_chunk", "chunk_type": "nope"})
        self.assertEqual(self.record.text_len, 0)

    def test_unknown_frame_is_still_ignored(self):
        self.assertIsNone(self.adapter._on_stream_frame(self.record, {"type": "unknown"}))
        self.assertIsNone(self.adapter._on_stream_frame(self.record, {"type": "chunk"}))
        self.assertEqual(self.record.seq, 0)

    def test_progress_event_dict_includes_seq(self):
        self.adapter._on_stream_frame(
            self.record, self.frame({"type": "reasoning-delta", "text": "合成思考"}))
        self.adapter._on_stream_frame(self.record, self.frame({"type": "block-start", "blockType": "text"}))
        event_dicts = [e.to_dict() for e in self.record.events]
        self.assertEqual([item["seq"] for item in event_dicts], [1, 2])
        self.assertEqual(event_dicts[0]["payload"]["kind"], "thought_delta")
        self.assertEqual(event_dicts[1]["payload"], {"kind": "unknown_chunk", "chunk_type": "block-start"})

    def test_message_text_joins_only_text_blocks(self):
        text = WebApiAdapter._message_text({"content": [
            {"type": "text", "text": "甲"}, {"type": "image", "data": "x"},
            {"type": "text", "text": "乙"}]})
        self.assertEqual(text, "甲乙")
        self.assertEqual(WebApiAdapter._message_text({"content": "raw"}), "")


class ToolActivityPayloadTests(unittest.TestCase):
    """OD-UI-710：工具事件补人类可读标题，取不到回退工具名，不碰入参原文。"""

    def setUp(self):
        self.adapter = make_adapter(tmp_state="/tmp/od710-unit-state")
        self.record = make_record()

    def test_title_prefers_display_fields(self):
        for key in ("title", "summary", "description", "label", "displayName"):
            with self.subTest(key=key):
                self.assertEqual(WebApiAdapter._tool_title_of({key: " 合成标题 "}, {}), "合成标题")
        self.assertEqual(WebApiAdapter._tool_title_of({}, {"title": "合成标题"}), "合成标题")
        self.assertEqual(WebApiAdapter._tool_title_of({"title": 42}, {}), "")

    def test_title_falls_back_to_tool_name(self):
        payload = WebApiAdapter._tool_activity_payload("tool/call", {"name": "bash"}, {})
        self.assertEqual(payload["tool_name"], "bash")
        self.assertEqual(payload["title"], "bash")

    def test_payload_omits_tool_input_and_result_text(self):
        data = {
            "name": "bash",
            "title": "运行合成命令",
            "arguments": {"command": "合成秘密串"},
            "result": "合成结果秘密串",
        }
        payload = WebApiAdapter._tool_activity_payload("tool/call", data, {})
        self.assertEqual(payload["title"], "运行合成命令")
        self.assertNotIn("合成秘密串", json.dumps(payload, ensure_ascii=False))
        self.assertNotIn("合成结果秘密串", json.dumps(payload, ensure_ascii=False))

    def test_tool_activity_event_includes_seq(self):
        payload = WebApiAdapter._tool_activity_payload("tool/call", {"name": "bash"}, {})
        self.adapter._emit(self.record, EventType.TOOL_ACTIVITY, payload)
        event_dict = self.record.events[-1].to_dict()
        self.assertEqual(event_dict["seq"], 1)
        self.assertEqual(event_dict["payload"]["title"], "bash")


class MaskingTests(unittest.TestCase):
    """OD-ARCH-142 S2：submit_task 前的出站脱敏与会话隔离。"""

    def setUp(self):
        self.state_dir = tempfile.mkdtemp(prefix="od142-unit-")
        self.adapter = make_adapter(tmp_state=self.state_dir)
        self.dict_path = Path(self.state_dir) / "sensitive-dict.v1.json"
        self.dict_path.write_text(
            json.dumps({
                "schema": "omnidesk.sensitive-dict.v1",
                "entries": [
                    {"type": "PERSON", "value": "张三"},
                    {"type": "BRANCH", "value": "城南支行"},
                ],
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        self.adapter._masker_dict_path = self.dict_path

    def tearDown(self):
        shutil.rmtree(self.state_dir, ignore_errors=True)

    def test_same_session_reuses_placeholder_and_sessions_are_isolated(self):
        first, stats, _ = self.adapter._mask_prompt("张三 在城南支行", "sess-a")
        second, _, _ = self.adapter._mask_prompt("张三 负责", "sess-a")
        other, _, _ = self.adapter._mask_prompt("张三 负责", "sess-b")
        self.assertNotIn("张三", first)
        self.assertIn("张**", first)
        self.assertEqual(first.split()[0], second.split()[0])
        # 自然掩码本身按实体确定，跨会话相同；隔离的是各会话的映射表。
        self.assertEqual(first.split()[0], other.split()[0])
        self.assertEqual(stats["by_type"]["PERSON"], 1)
        self.assertNotIn("张三", str(stats))

    def test_missing_dictionary_degrades_to_rules(self):
        self.adapter._masker_dict_path = Path(self.state_dir) / "missing.json"
        masked, stats, _ = self.adapter._mask_prompt("联系 13800138000", "sess-rules")
        self.assertNotIn("13800138000", masked)
        self.assertIn("[PHONE_", masked)
        self.assertTrue(stats["warn"])

    def test_dictionary_file_change_reloads_existing_session(self):
        first, _, _ = self.adapter._mask_prompt("张三", "sess-reload")
        self.assertEqual(first, "张**")
        self.dict_path.write_text(
            json.dumps({
                "schema": "omnidesk.sensitive-dict.v2",
                "entries": [{"type": "PERSON", "value": "周岚"}],
                "blocklist": [],
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        # 显式拨快 mtime，避免同一纳秒内写入导致缓存签名不变。
        stat = self.dict_path.stat()
        os.utime(self.dict_path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
        reloaded, _, _ = self.adapter._mask_prompt("周岚", "sess-reload")
        self.assertEqual(reloaded, "周**")

    def test_explicit_off_leaves_text_unchanged(self):
        self.adapter._masker_enabled = False
        masked, stats, session = self.adapter._mask_prompt("张三", "sess-off")
        self.assertEqual(masked, "张三")
        self.assertFalse(stats["enabled"])
        self.assertIsNone(session)

    def test_submit_masks_before_worker_and_receipt_reports_counts(self):
        self.adapter._ensure_approval_channel = lambda: None
        self.adapter._create_session = lambda workspace, task, preset=None: "sess-new"

        class Follow:
            session_id = "sess-new"

            @staticmethod
            def close():
                return None

        self.adapter._open_follow = lambda session_id, workspace: Follow()
        seen = []
        done = threading.Event()

        def worker(record, follow, text):
            seen.append(text)
            done.set()

        self.adapter._turn_worker = worker
        receipt = self.adapter.submit_task(SubmitTaskRequest(
            intent="unit", workspace_dir="/tmp", prompt_text="张三 负责",
        ))
        self.assertTrue(done.wait(2), "worker 未被启动")
        self.assertNotIn("张三", seen[0])
        self.assertIn("张**", seen[0])
        self.assertEqual(receipt.masker["by_type"]["PERSON"], 1)


class ReasoningEffortTests(unittest.TestCase):
    """OD-WT-812：任务级模型与可选档位在 session/prompt 之前按会话应用。"""

    def setUp(self):
        self.adapter = make_adapter(tmp_state="/tmp/od176-unit-state")

    def test_apply_effort_calls_select_model_once_per_combo(self):
        calls = []
        self.adapter.select_model = lambda session_id, **kw: calls.append((session_id, kw)) or {}
        request = SubmitTaskRequest(
            intent="unit",
            workspace_dir="/tmp",
            prompt_text="x",
            reasoning_effort="off",
            provider="deepseek",
            model="deepseek-v4.1-flash",
        )
        self.adapter._apply_session_model("sess-a", request)
        self.adapter._apply_session_model("sess-a", request)
        self.assertEqual(
            calls,
            [("sess-a", {"provider": "deepseek", "model": "deepseek-v4.1-flash", "reasoning_effort": "off"})],
        )
        # 同一会话换一档仍要重新应用。
        high = SubmitTaskRequest(
            intent="unit", workspace_dir="/tmp", prompt_text="x",
            reasoning_effort="high", provider="deepseek", model="deepseek-v4.1-flash",
        )
        self.adapter._apply_session_model("sess-a", high)
        self.assertEqual(calls[-1][1]["reasoning_effort"], "high")

    def test_apply_model_without_effort(self):
        """provider+model 有值、effort 为空时必须切模型（无档位也能换模型）。"""
        calls = []
        self.adapter.select_model = lambda session_id, **kw: calls.append(kw) or {}
        request = SubmitTaskRequest(
            intent="unit",
            workspace_dir="/tmp",
            prompt_text="x",
            provider="deepseek",
            model="deepseek-v4.1-flash-eco",
        )
        self.adapter._apply_session_model("sess-r", request)
        self.assertEqual(
            calls,
            [{"provider": "deepseek", "model": "deepseek-v4.1-flash-eco"}],
        )
        # 同一路由不必重复切。
        self.adapter._apply_session_model("sess-r", request)
        self.assertEqual(len(calls), 1, "同一三元组只应用一次")

    def test_apply_model_effort_cache_key_includes_empty_effort(self):
        calls = []
        self.adapter.select_model = lambda session_id, **kw: calls.append(kw) or {}
        high = SubmitTaskRequest(
            intent="unit", workspace_dir="/tmp", prompt_text="x",
            reasoning_effort="high", provider="p", model="m",
        )
        default = SubmitTaskRequest(
            intent="unit", workspace_dir="/tmp", prompt_text="x",
            provider="p", model="m",
        )
        self.adapter._apply_session_model("sess-k", high)
        self.adapter._apply_session_model("sess-k", default)
        self.assertEqual(len(calls), 2, "从显式档位切回默认必须重新 selectModel")
        self.assertIn("reasoning_effort", calls[0])
        self.assertNotIn("reasoning_effort", calls[1])

    def test_apply_model_skips_incomplete_route(self):
        calls = []
        self.adapter.select_model = lambda session_id, **kw: calls.append(kw) or {}
        for request in (
            SubmitTaskRequest(intent="unit", workspace_dir="/tmp", prompt_text="x"),
            SubmitTaskRequest(intent="unit", workspace_dir="/tmp", prompt_text="x", reasoning_effort="off"),
            SubmitTaskRequest(intent="unit", workspace_dir="/tmp", prompt_text="x",
                              reasoning_effort="off", provider="p"),
            SubmitTaskRequest(intent="unit", workspace_dir="/tmp", prompt_text="x",
                              provider="p"),
            SubmitTaskRequest(intent="unit", workspace_dir="/tmp", prompt_text="x",
                              model="m"),
        ):
            with self.subTest(request=request):
                self.adapter._apply_session_model("sess-skip", request)
        self.assertEqual(calls, [])

    def test_submit_applies_effort_before_prompt(self):
        self.adapter._ensure_approval_channel = lambda: None
        self.adapter._create_session = lambda workspace, task, preset=None: "sess-new"

        class Follow:
            session_id = "sess-new"

        self.adapter._open_follow = lambda session_id, workspace: Follow()
        order = []
        done = threading.Event()
        self.adapter.select_model = lambda session_id, **kw: order.append("select") or {}

        def worker(record, follow, text):
            order.append("prompt")
            done.set()

        self.adapter._turn_worker = worker
        self.adapter.submit_task(SubmitTaskRequest(
            intent="unit", workspace_dir="/tmp", prompt_text="x",
            reasoning_effort="off", provider="p", model="m",
        ))
        self.assertTrue(done.wait(2), "worker 未被启动")
        self.assertEqual(order, ["select", "prompt"])
        record = list(self.adapter._tasks.values())[0]
        status = self.adapter.get_task_status(record.omni_task_id)
        self.assertIn(status.status.value, {"running", "starting", "queued", "succeeded"})

    def test_submit_degrades_when_effort_cannot_be_applied(self):
        self.adapter._ensure_approval_channel = lambda: None
        self.adapter._create_session = lambda workspace, task, preset=None: "sess-new"

        class Follow:
            session_id = "sess-new"

            @staticmethod
            def close():
                return None

        self.adapter._open_follow = lambda session_id, workspace: Follow()
        prompted = []
        self.adapter._turn_worker = lambda record, follow, text: prompted.append(text)

        def reject(session_id, **kw):
            raise EngineError(EngineErrorCode.INVALID_ARGUMENT, "unsupported reasoning effort")

        self.adapter.select_model = reject
        import contextlib
        import io

        captured = io.StringIO()
        with contextlib.redirect_stderr(captured):
            receipt = self.adapter.submit_task(SubmitTaskRequest(
                intent="unit", workspace_dir="/tmp", prompt_text="x",
                reasoning_effort="high", provider="p", model="m",
            ))
        self.assertIsNotNone(receipt, "档位失败应按模型默认继续提交")
        self.assertIn("select_model 被拒", captured.getvalue(), "降级必须留下日志")


class StreamUnmaskTests(unittest.TestCase):
    """OD-ARCH-142 S3：跨 delta 切断的占位符还原与非流式终文。"""

    def setUp(self):
        self.masker = DataMasker(entries=[DictEntry("PERSON", "张三")])
        result = self.masker.mask("张三 负责")
        self.masked = result.text
        self.placeholder = self.masked.split()[0]
        self.mapping = result.mapping

    def test_placeholder_split_across_deltas_is_restored(self):
        unmasker = StreamUnmasker(self.masker, self.mapping)
        cut = max(1, len(self.placeholder) // 2)
        self.assertEqual(unmasker.feed(self.placeholder[:cut]), "")
        self.assertEqual(unmasker.feed(self.placeholder[cut:] + " 负责"), "张三 负责")
        self.assertTrue(unmasker.report["ok"])
        self.assertEqual(unmasker.report["restored"], 1)

    def test_multiple_placeholders_and_unknown_are_kept(self):
        unmasker = StreamUnmasker(self.masker, self.mapping)
        text = unmasker.feed(self.placeholder + " 与 [PERSON_DEADBEEF]")
        self.assertIn("张三", text)
        self.assertIn("[PERSON_DEADBEEF]", text)
        self.assertFalse(unmasker.report["ok"])
        self.assertEqual(unmasker.report["unknown_placeholders"], ["[PERSON_DEADBEEF]"])

    def test_stream_frame_restores_before_emit_and_stores_original(self):
        adapter = make_adapter()
        record = make_record()
        record.unmasker = StreamUnmasker(self.masker, self.mapping)
        cut = max(1, len(self.placeholder) // 2)
        adapter._on_stream_frame(record, {"type": "chunk", "chunk": {
            "type": "text-delta", "text": self.placeholder[:cut]}})
        self.assertEqual(record.text_parts, [])
        adapter._on_stream_frame(record, {"type": "chunk", "chunk": {
            "type": "text-delta", "text": self.placeholder[cut:]}})
        self.assertEqual(record.text_parts, ["张三"])
        deltas = [e for e in record.events if e.type == EventType.TEXT_DELTA]
        self.assertEqual([e.payload["text"] for e in deltas], ["张三"])

    def test_non_stream_final_text_is_restored_and_report_is_emitted(self):
        adapter = make_adapter()
        record = make_record()
        record.unmasker = StreamUnmasker(self.masker, self.mapping)
        adapter._settle_turn(record, "completed", "stop", self.placeholder)
        self.assertEqual(record.text_parts[-1], "张三")
        self.assertEqual(record.state, TaskState.SUCCEEDED)
        reports = [e for e in record.events if e.payload.get("kind") == "masker_unmask"]
        self.assertEqual(len(reports), 1)
        self.assertTrue(reports[0].payload["report"]["ok"])

    def test_unknown_terminal_placeholder_reports_not_ok(self):
        adapter = make_adapter()
        record = make_record()
        record.unmasker = StreamUnmasker(self.masker, MaskMapping(()))
        adapter._settle_turn(record, "completed", "stop", "[PERSON_DEADBEEF]")
        self.assertIn("[PERSON_DEADBEEF]", record.text_parts[-1])
        reports = [e for e in record.events if e.payload.get("kind") == "masker_unmask"]
        self.assertFalse(reports[0].payload["report"]["ok"])


class StartingCancelTests(unittest.TestCase):
    """OD-ARCH-145 C：starting 阶段取消必须立即落定，不再等引擎 ack。"""

    def test_starting_cancel_settles_failed_without_engine_rpc(self):
        adapter = make_adapter(tmp_state=None)
        record = make_record(state=TaskState.STARTING)
        record.engine_session_id = "sess-stuck"
        adapter._tasks[record.omni_task_id] = record
        calls = []
        adapter._rpc = lambda *args, **kwargs: calls.append(args) or None
        outcome = adapter.cancel_task(record.omni_task_id, timeout=1)
        self.assertEqual(record.state, TaskState.FAILED)
        self.assertEqual(outcome.phase, CancelPhase.CONFIRMED_CANCELLED)
        self.assertEqual(outcome.final_state, TaskState.FAILED)
        self.assertEqual(calls, [], "starting 取消不应等待 session/cancel")


class SettleTurnTests(unittest.TestCase):
    def settle(self, reason, finish=None, final_text=""):
        adapter = make_adapter()
        record = make_record()
        adapter._settle_turn(record, reason, finish, final_text)
        return record

    def test_completed_is_succeeded(self):
        record = self.settle("completed", "stop", "答")
        self.assertEqual(record.state, TaskState.SUCCEEDED)
        self.assertFalse(record.truncated)
        self.assertEqual(record.text_parts, ["答"])

    def test_completed_with_length_is_truncated(self):
        record = self.settle("completed", "max-tokens", "答")
        self.assertEqual(record.state, TaskState.SUCCEEDED)
        self.assertTrue(record.truncated)

    def test_aborted_is_cancelled(self):
        self.assertEqual(self.settle("aborted").state, TaskState.CANCELLED)

    def test_error_and_failed_are_failed(self):
        for reason in ("error", "failed"):
            record = self.settle(reason)
            self.assertEqual(record.state, TaskState.FAILED, reason)
            self.assertEqual(record.error_code, "task_failed")

    def test_max_tokens_is_succeeded_but_truncated(self):
        record = self.settle("max-tokens")
        self.assertEqual(record.state, TaskState.SUCCEEDED)
        self.assertTrue(record.truncated)

    def test_interrupted_is_interrupted(self):
        self.assertEqual(self.settle("interrupted").state, TaskState.INTERRUPTED)

    def test_blocked_and_unknown_are_not_success(self):
        for reason in ("blocked", "", "future-reason"):
            record = self.settle(reason)
            self.assertEqual(record.state, TaskState.UNKNOWN, reason)

    def test_non_streamed_fallback_is_marked(self):
        record = self.settle("completed", "stop", "整段")
        delta = [e for e in record.events if e.type == EventType.TEXT_DELTA][0]
        self.assertFalse(delta.payload["streamed"])


class RedactionAndCommandTests(unittest.TestCase):
    def test_redact_hides_token(self):
        adapter = make_adapter()
        redacted = adapter._redact("dsh web: http://127.0.0.1:1234/?token=SECRET123&x=1")
        self.assertNotIn("SECRET123", redacted)
        self.assertIn("token=<redacted>", redacted)
        self.assertIn("x=1", redacted)
        self.assertEqual(adapter._redact("plain line"), "plain line")

    def test_redact_handles_token_without_query(self):
        adapter = make_adapter()
        self.assertNotIn("ABC", adapter._redact("url?token=ABC"))

    def test_for_dsh_argument_order(self):
        # `--patch` 必须是 launcher 级参数，排在子命令参数之前。
        # OD-PROC-149b：darwin 下 cmd 会前置 [--require, shim]；剔除后再断言，
        # 相对顺序语义不变。
        adapter = WebApiAdapter.for_dsh(
            "/tmp/bin.js", cwd="/tmp", profile="web",
            patch_files=["/tmp/a.yml", "/tmp/b.yml"], state_dir="/tmp/s")
        cmd = adapter._command
        args = list(cmd)
        if args and args[0] == resolve_node() and len(args) >= 2 and args[1] == "--require":
            args = [args[0]] + args[3:]
        self.assertEqual(args[:4], [resolve_node(), "/tmp/bin.js", "--profile", "web"])
        self.assertEqual(args[4:8], ["--patch", "/tmp/a.yml", "--patch", "/tmp/b.yml"])
        self.assertEqual(args[8:], ["--port", "0", "--no-open"])
        self.assertEqual(adapter._engine_profile, "web")

    def test_for_dsh_rejects_relative_cwd_and_empty_command(self):
        with self.assertRaises(Exception):
            WebApiAdapter(command=[], cwd="/tmp")
        with self.assertRaises(Exception):
            WebApiAdapter(command=["node"], cwd="relative/path")


class SpawnIsolationTests(unittest.TestCase):
    """OD-ARCH-050 回归：DSH 子进程不得继承引擎的协议 stdin。

    继承后 Node 会把共享的“打开文件描述”设为非阻塞，引擎的 `for line in sys.stdin`
    随后读到假 EOF 并安静退出（rc=0、无栈）；表现是“引擎启动后立刻退出”、
    模型目录永远拿不到。
    """

    def test_dsh_child_stdin_is_devnull(self):
        import inspect

        source = inspect.getsource(WebApiAdapter._ensure_started)
        self.assertIn("stdin=subprocess.DEVNULL", source)
        self.assertIn("stderr=subprocess.STDOUT", source)


class SessionHelpersTests(unittest.TestCase):
    def test_highest_turn_reads_record_and_event(self):
        records = [{"turn": 2}, {"event": {"data": {"turn": 5}}}, {"turn": 3}, "junk"]
        self.assertEqual(WebApiAdapter._highest_turn(records), 5)
        self.assertEqual(WebApiAdapter._highest_turn(None), 0)
        self.assertEqual(WebApiAdapter._highest_turn([]), 0)


class ApprovalChannelTests(unittest.TestCase):
    """OD-ARCH-066：审批帧归一化、应答、与 TTFB 埋点。

    只构造适配层对象，不启动引擎、不发网络请求；应答路径用替身替换 `_rpc`。
    """

    def setUp(self):
        self.adapter = make_adapter(tmp_state="/tmp/od066-unit-state")
        self.record = make_record()
        self.record.engine_session_id = "sess-1"
        self.record.submitted_monotonic = time.monotonic()
        self.adapter._sessions["sess-1"] = self.record
        self.adapter._tasks[self.record.omni_task_id] = self.record

    def request_frame(self, event_id="ev-1", agent_id="sess-1"):
        return {
            "type": "waterfall",
            "event": "approval/request",
            "eventId": event_id,
            "agentId": agent_id,
            "request": {
                "toolName": "bash",
                "callId": "call-synth-1",
                "reason": "synthetic approval probe",
            },
        }

    def events(self):
        return list(self.record.events)

    def test_request_becomes_progress_and_pending(self):
        self.adapter._on_approval_request(self.request_frame())
        self.assertEqual(len(self.record.pending_approvals), 1)
        events = self.events()
        self.assertEqual(events[-1].type, EventType.PROGRESS)
        self.assertEqual(events[-1].payload["kind"], "approval_request")
        self.assertEqual(events[-1].payload["tool_name"], "bash")
        self.assertEqual(events[-1].payload["approval_id"], "ev-1")

    def test_duplicate_request_is_ignored(self):
        self.adapter._on_approval_request(self.request_frame())
        before = len(self.events())
        self.adapter._on_approval_request(self.request_frame())
        self.assertEqual(len(self.events()), before)
        self.assertEqual(len(self.record.pending_approvals), 1)

    def test_unmatched_agent_is_attributed_to_single_active_task(self):
        # OD-ARCH-187：agentId 与任务会话不一致时，旧实现静默丢弃审批，
        # 界面看不到审批卡；现在唯一活跃任务接手，并在事件里标注归属方式。
        self.adapter._on_approval_request(self.request_frame(agent_id="other"))
        self.assertEqual(len(self.record.pending_approvals), 1)
        events = self.events()
        self.assertEqual(events[-1].payload["kind"], "approval_request")
        self.assertEqual(events[-1].payload["attribution"], "single_active")

    def test_ambiguous_agents_surface_engine_ask_instead_of_silence(self):
        other = make_record()
        other.engine_session_id = "sess-2"
        other.omni_task_id = "omni-unit-2"
        other.created_at = (self.record.created_at or 0.0) + 1.0
        self.adapter._tasks[other.omni_task_id] = other
        self.adapter._sessions["sess-2"] = other
        self.adapter._on_approval_request(self.request_frame(event_id="ev-x", agent_id="child-agent"))
        self.assertEqual(len(self.record.pending_approvals), 0)
        self.assertEqual(len(other.pending_approvals), 0)
        self.assertIn("ev-x", self.adapter._unattributed_approvals)
        asks = [
            e for e in list(other.events)
            if e.type == EventType.PROGRESS and e.payload.get("kind") == "engine_ask"
        ]
        self.assertTrue(asks, "未归属审批必须变成可见提示")
        self.assertEqual(asks[-1].payload.get("approval_id"), "ev-x")

    def test_cancel_event_clears_pending(self):
        self.adapter._on_approval_request(self.request_frame())
        self.adapter._on_approval_cancel("ev-1")
        self.assertEqual(len(self.record.pending_approvals), 0)
        self.assertEqual(self.events()[-1].payload["kind"], "approval_cancelled")

    def test_status_note_mentions_waiting(self):
        self.adapter._on_approval_request(self.request_frame())
        status = self.adapter.get_task_status(self.record.omni_task_id)
        self.assertEqual(status.pending_approvals, 1)
        self.assertIn("等待审批中", status.note)

    def _patch_rpc(self, sink):
        self.adapter._rpc = lambda method, args, timeout, **kw: sink(method, args)

    def test_respond_allow_and_reject_payloads(self):
        calls = []

        def sink(method, args):
            calls.append((method, dict(args)))
            return None

        self._patch_rpc(sink)
        self.adapter._ensure_approval_channel = lambda: type(
            "C", (), {"ensure_started": lambda self_: "client-1"}
        )()

        self.adapter._on_approval_request(self.request_frame())
        receipt = self.adapter.respond_approval(self.record.omni_task_id, "ev-1", True)
        self.assertEqual(calls[-1][0], "$events/result")
        self.assertEqual(calls[-1][1]["outcome"]["value"], "allowed-once")
        self.assertEqual(calls[-1][1]["clientId"], "client-1")
        self.assertEqual(receipt["decision"], "allowed")
        self.assertEqual(receipt["pending_approvals"], 0)

        # 重复答复：已不在待办里，必须拒绝而不是再发一次。
        with self.assertRaises(Exception) as ctx:
            self.adapter.respond_approval(self.record.omni_task_id, "ev-1", True)
        self.assertIn("not pending", str(ctx.exception))

    def test_respond_rejects_foreign_task(self):
        self._patch_rpc(lambda method, args: None)
        self.adapter._ensure_approval_channel = lambda: type(
            "C", (), {"ensure_started": lambda self_: "client-1"}
        )()
        self.adapter._on_approval_request(self.request_frame())
        other = make_record()
        other.omni_task_id = "omni-other"
        self.adapter._tasks["omni-other"] = other
        with self.assertRaises(Exception):
            self.adapter.respond_approval("omni-other", "ev-1", True)

    def test_failed_rpc_keeps_pending(self):
        def boom(method, args, timeout, **kw):
            raise RuntimeError("rpc down")

        self.adapter._rpc = boom
        self.adapter._ensure_approval_channel = lambda: type(
            "C", (), {"ensure_started": lambda self_: "client-1"}
        )()
        self.adapter._on_approval_request(self.request_frame())
        with self.assertRaises(RuntimeError):
            self.adapter.respond_approval(self.record.omni_task_id, "ev-1", True)
        self.assertEqual(len(self.record.pending_approvals), 1)

    def test_terminal_settle_clears_pending(self):
        self.adapter._on_approval_request(self.request_frame())
        self.adapter._settle(self.record, TaskState.SUCCEEDED, "engine_terminal")
        self.assertEqual(len(self.record.pending_approvals), 0)
        self.assertEqual(self.record.state, TaskState.SUCCEEDED)

    def test_ttfb_only_first_delta(self):
        frame = {"type": "chunk", "chunk": {"type": "text-delta", "text": "合成"}}
        self.adapter._on_stream_frame(self.record, frame)
        first = self.record.ttfb_seconds
        self.assertIsNotNone(first)
        self.adapter._on_stream_frame(self.record, frame)
        self.assertEqual(self.record.ttfb_seconds, first)

    def test_no_ttfb_before_any_delta(self):
        self.assertIsNone(self.record.ttfb_seconds)
        status = self.adapter.get_task_status(self.record.omni_task_id)
        self.assertIsNone(status.ttfb_seconds)


class EngineAskTests(unittest.TestCase):
    """OD-ARCH-069：非 approval 的 waterfall 询问必须可见，且绝不自动应答。"""

    def setUp(self):
        self.adapter = make_adapter(tmp_state="/tmp/od069-unit-state")
        self.record = make_record()
        self.record.engine_session_id = "sess-1"
        self.adapter._sessions["sess-1"] = self.record
        self.adapter._tasks[self.record.omni_task_id] = self.record

    def ask_frame(self, event="hook/question", event_id="ask-1", agent_id="sess-1"):
        return {
            "type": "waterfall",
            "event": event,
            "eventId": event_id,
            "agentId": agent_id,
            # 询问正文可能含业务内容：适配层不应把它带进事件。
            "payload": {"question": "合成占位提问"},
        }

    def test_non_approval_waterfall_becomes_visible_progress(self):
        self.adapter._on_engine_ask(self.ask_frame())
        events = list(self.record.events)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].type, EventType.PROGRESS)
        self.assertEqual(events[0].payload["kind"], "engine_ask")
        self.assertEqual(events[0].payload["event"], "hook/question")

    def test_ask_event_does_not_carry_question_text(self):
        self.adapter._on_engine_ask(self.ask_frame())
        payload = dict(self.record.events[-1].payload)
        self.assertNotIn("question", payload)
        self.assertNotIn("合成占位提问", str(payload))

    def test_duplicate_ask_is_deduplicated(self):
        self.adapter._on_engine_ask(self.ask_frame())
        self.adapter._on_engine_ask(self.ask_frame())
        self.assertEqual(len(self.record.events), 1)

    def test_ask_for_unknown_session_is_ignored(self):
        self.adapter._on_engine_ask(self.ask_frame(agent_id="other"))
        self.assertEqual(len(self.record.events), 0)

    def test_ask_after_terminal_is_ignored(self):
        self.adapter._settle(self.record, TaskState.SUCCEEDED, "engine_terminal")
        self.adapter._on_engine_ask(self.ask_frame())
        kinds = [e.payload.get("kind") for e in self.record.events]
        self.assertNotIn("engine_ask", kinds)

    def test_ask_never_sends_an_answer_frame(self):
        calls = []
        self.adapter._rpc = lambda method, args, timeout, **kw: calls.append(method)
        self.adapter._on_engine_ask(self.ask_frame())
        self.assertEqual(calls, [])


class UserQuestionTests(unittest.TestCase):
    """OD-ARCH-088：结构化提问登记、回答帧与清理（纯单元，合成文本）。

    只走 `_ApprovalChannel._on_frame` 的公开分发路径；`_rpc` 用替身，不启动引擎。
    """

    def setUp(self):
        self.state_dir = tempfile.mkdtemp(prefix="od088-unit-")
        self.adapter = make_adapter(tmp_state=self.state_dir)
        self.record = make_record()
        self.record.engine_session_id = "sess-q"
        self.adapter._sessions["sess-q"] = self.record
        self.adapter._tasks[self.record.omni_task_id] = self.record
        self.channel = _ApprovalChannel(self.adapter)
        self.rpc_calls = []
        self.adapter._rpc = lambda method, args, timeout, **kw: self.rpc_calls.append(
            (method, dict(args))
        )
        self.adapter._ensure_approval_channel = lambda: type(
            "C", (), {"ensure_started": lambda self_: "client-q"}
        )()

    def tearDown(self):
        shutil.rmtree(self.state_dir, ignore_errors=True)

    def question_frame(self, *, multi=None, options=None, event_id="q-1", agent_id="sess-q"):
        question = {
            "id": "q-1-a",
            "question": "合成测试：这一步是否继续？",
            "detail": "合成详情，不含真实材料",
            "header": "合成标题",
            "options": options if options is not None else [
                {"label": "继续", "description": "合成说明"},
                {"label": "停止"},
            ],
        }
        if multi is not None:
            question[multi[0]] = multi[1]
        return {
            "type": "waterfall",
            "event": "user-questions/request",
            "eventId": event_id,
            "agentId": agent_id,
            "request": {
                "questions": [question],
                "wait": {"callId": "call-synth-q", "timed": True},
            },
        }

    def kinds(self):
        return [e.payload.get("kind") for e in self.record.events]

    def test_frame_becomes_question_request_not_engine_ask(self):
        self.channel._on_frame(self.question_frame())
        self.assertEqual(self.kinds(), ["question_request"])
        payload = self.record.events[-1].payload
        self.assertEqual(payload["question_id"], "q-1")
        self.assertEqual(payload["call_id"], "call-synth-q")
        self.assertTrue(payload["answerable"])
        question = payload["questions"][0]
        self.assertEqual(question["id"], "q-1-a")
        self.assertEqual(question["multi_select"], False)
        self.assertEqual(question["options"], [
            {"label": "继续", "description": "合成说明"}, {"label": "停止"},
        ])
        self.assertNotIn("engine_ask", self.kinds())

    def test_multi_select_accepts_wire_and_projected_spellings(self):
        for spelling, value in (("multi_select", True), ("multiSelect", True),
                                ("multi_select", False), ("multiSelect", False)):
            with self.subTest(spelling=spelling, value=value):
                adapter = make_adapter(tmp_state=None)
                adapter._sessions["sess-q"] = self.record
                channel = _ApprovalChannel(adapter)
                before = len(self.record.events)
                channel._on_frame(self.question_frame(multi=(spelling, value),
                                                      event_id="q-" + spelling + str(value)))
                payload = self.record.events[before].payload
                self.assertEqual(payload["questions"][0]["multi_select"], value)

    def test_payload_text_not_written_to_state_file(self):
        self.channel._on_frame(self.question_frame())
        path = Path(self.state_dir) / (self.record.omni_task_id + ".json")
        saved = path.read_text(encoding="utf-8")
        self.assertNotIn("合成测试：这一步是否继续？", saved)
        self.assertNotIn("合成详情", saved)
        self.assertNotIn("继续", saved)

    def test_duplicate_request_is_ignored(self):
        self.channel._on_frame(self.question_frame())
        before = len(self.record.events)
        self.channel._on_frame(self.question_frame())
        self.assertEqual(len(self.record.events), before)
        self.assertEqual(len(self.adapter._questions_by_task[self.record.omni_task_id]), 1)

    def test_unknown_session_is_indexed_but_not_emitted(self):
        self.channel._on_frame(self.question_frame(agent_id="other"))
        self.assertEqual(len(self.record.events), 0)
        self.assertIn("q-1", self.adapter._question_index)

    def test_answer_frame_uses_shared_client_and_answer_value(self):
        self.channel._on_frame(self.question_frame())
        receipt = self.adapter.respond_question(
            self.record.omni_task_id, "q-1", [{"id": "q-1-a", "selected": ["继续"],
                                               "custom": "合成补充"}]
        )
        method, args = self.rpc_calls[-1]
        self.assertEqual(method, "$events/result")
        self.assertEqual(args["clientId"], "client-q")
        self.assertEqual(args["eventId"], "q-1")
        self.assertEqual(args["outcome"], {"kind": "result", "value": {"answers": [
            {"id": "q-1-a", "selected": ["继续"], "custom": "合成补充"},
        ]}})
        self.assertEqual(receipt["pending_questions"], 0)
        self.assertIn("question_answered", self.kinds())
        answered = [e for e in self.record.events if e.payload.get("kind") == "question_answered"]
        self.assertNotIn("合成补充", str(answered[0].payload))
        self.assertNotIn("合成补充", (Path(self.state_dir) /
                                      (self.record.omni_task_id + ".json")).read_text("utf-8"))

    def test_multi_select_allows_multiple_values(self):
        self.channel._on_frame(self.question_frame(multi=("multi_select", True)))
        self.rpc_calls.clear()
        self.adapter.respond_question(
            self.record.omni_task_id, "q-1",
            [{"id": "q-1-a", "selected": ["继续", "停止"]}],
        )
        self.assertEqual(
            self.rpc_calls[-1][1]["outcome"]["value"]["answers"][0]["selected"],
            ["继续", "停止"],
        )

    def assert_rejected(self, answers, *, fragment=""):
        with self.assertRaises(Exception) as ctx:
            self.adapter.respond_question(self.record.omni_task_id, "q-1", answers)
        self.assertIn(fragment, str(ctx.exception))
        self.assertEqual(self.rpc_calls, [], "非法答案不得发出 $events/result")
        self.assertIn("q-1", self.adapter._question_index, "失败后必须保留待答项")

    def test_invalid_answers_are_rejected_and_kept_pending(self):
        self.channel._on_frame(self.question_frame())
        cases = [
            ([], "exactly once"),
            ([{"id": "q-1-a", "selected": ["继续"]},
              {"id": "q-1-a", "selected": ["继续"]}], "repeated"),
            ([{"id": "other", "selected": ["继续"]}], "does not belong"),
            ([{"id": "q-1-a", "selected": ["不存在的选项"]}], "not one of"),
            ([{"id": "q-1-a", "selected": ["继续", "停止"]}], "at most one"),
            ([{"id": "q-1-a", "selected": []}], "needs a selected option"),
            ([{"id": "q-1-a", "selected": "继续"}], "list of strings"),
            ([{"id": "q-1-a", "selected": ["继续"], "extra": 1}], "unknown fields"),
            ([{"id": "q-1-a", "selected": ["继续"], "custom": "x" * 4001}],
             "custom answer is too long"),
            ("not-a-list", "must be a list"),
        ]
        for answers, fragment in cases:
            with self.subTest(fragment=fragment):
                self.assert_rejected(answers, fragment=fragment)

    def test_oversized_question_is_registered_but_unanswerable(self):
        frame = self.question_frame()
        frame["request"]["questions"][0]["question"] = "合" * 2001
        self.channel._on_frame(frame)
        payload = self.record.events[-1].payload
        self.assertFalse(payload["answerable"])
        self.assertIn("question_too_long", payload["violations"])
        self.assertEqual(len(payload["questions"][0]["question"]), 2001, "不得静默截断")
        self.assert_rejected([{"id": "q-1-a", "selected": ["继续"]}],
                             fragment="exceeds answerable limits")

    def test_option_count_and_label_limits(self):
        for options, violation in (
            ([{"label": "o" + str(i)} for i in range(13)], "too_many_options"),
            ([{"label": "合" * 201}], "option_label_too_long"),
        ):
            with self.subTest(violation=violation):
                self.record.events.clear()
                self.channel._on_frame(self.question_frame(
                    options=options, event_id="q-" + violation))
                payload = self.record.events[-1].payload
                self.assertIn(violation, payload["violations"])
                self.assertFalse(payload["answerable"])

    def test_cancel_frame_clears_question_and_emits_closed(self):
        self.channel._on_frame(self.question_frame())
        self.channel._on_frame({"type": "cancel", "eventId": "q-1"})
        self.assertNotIn("q-1", self.adapter._question_index)
        self.assertEqual(self.adapter._questions_by_task.get(self.record.omni_task_id), {})
        self.assertEqual(self.record.events[-1].payload["kind"], "question_closed")
        self.assertEqual(self.record.events[-1].payload["reason"], "cancelled")

    def test_terminal_settle_closes_pending_questions(self):
        self.channel._on_frame(self.question_frame())
        self.adapter._settle(self.record, TaskState.CANCELLED, "engine_terminal")
        self.assertNotIn("q-1", self.adapter._question_index)
        self.assertEqual(self.adapter._questions_by_task.get(self.record.omni_task_id), None)
        closed = [e for e in self.record.events
                  if e.payload.get("kind") == "question_closed"]
        self.assertEqual(closed[-1].payload["reason"], "task_terminal")
        with self.assertRaises(Exception):
            self.adapter.respond_question(self.record.omni_task_id, "q-1",
                                          [{"id": "q-1-a", "selected": ["继续"]}])
        self.assertEqual(self.rpc_calls, [])

    def test_failed_rpc_keeps_pending(self):
        self.channel._on_frame(self.question_frame())

        def boom(method, args, timeout, **kw):
            raise RuntimeError("synthetic rpc down")

        self.adapter._rpc = boom
        with self.assertRaises(RuntimeError):
            self.adapter.respond_question(self.record.omni_task_id, "q-1",
                                          [{"id": "q-1-a", "selected": ["继续"]}])
        self.assertIn("q-1", self.adapter._question_index)
        self.assertNotIn("question_answered", self.kinds())

    def test_other_waterfall_still_reported_as_engine_ask(self):
        self.channel._on_frame({"type": "waterfall", "event": "hook/question",
                                "eventId": "ask-1", "agentId": "sess-q"})
        self.assertEqual(self.kinds(), ["engine_ask"])


class TimeoutPolicyTests(unittest.TestCase):
    """2026-10-23：默认不按墙钟收尾；只有显式正整数才设截止。"""

    def setUp(self):
        self.adapter = make_adapter(tmp_state="/tmp/od069-timeout-state")
        self.record = make_record()

    def test_default_timeout_is_none(self):
        """缺省无上限：DSH 还在跑就不能因为耗时被判定 unknown。"""
        self.assertIsNone(self.adapter._task_timeout(self.record))

    def test_timeout_policy_overrides_default(self):
        self.record.timeouts = {"total_seconds": 420}
        self.assertEqual(self.adapter._task_timeout(self.record), 420.0)

    def test_invalid_timeout_means_no_cutoff(self):
        for bad in (0, -5, "abc", 99999):
            self.record.timeouts = {"total_seconds": bad}
            expected = 99999.0 if bad == 99999 else None
            self.assertEqual(self.adapter._task_timeout(self.record), expected, bad)

    def test_timeout_note_states_seconds_and_no_auto_retry(self):
        note = WebApiAdapter._timeout_note(300)
        self.assertIn("300", note)
        self.assertIn("未自动重试", note)
        self.assertIn("重发", note)

    def test_tool_activity_carries_tool_name(self):
        self.adapter._emit(
            self.record,
            EventType.TOOL_ACTIVITY,
            {"kind": "tool/call", "tool_name": "web_search", "status": "running"},
        )
        self.assertEqual(self.record.events[-1].payload["tool_name"], "web_search")

    def test_tool_name_helper_tolerates_unknown_shapes(self):
        self.assertEqual(WebApiAdapter._tool_name_of({}, {}), "")
        self.assertEqual(WebApiAdapter._tool_name_of({"name": "read"}, {}), "read")
        self.assertEqual(WebApiAdapter._tool_name_of({}, {"toolName": "bash"}), "bash")
        self.assertEqual(WebApiAdapter._tool_name_of({"name": "  "}, {}), "")

    # -- OD-ARCH-070：搜索超时与上游错误透传 --------------------------------

    def test_search_tool_no_longer_extends_or_shortens_anything(self):
        """检索取消单独上限后，工具事件不应再改动任何截止时间。"""
        self.assertFalse(hasattr(WebApiAdapter, "_is_search_tool"))
        self.assertFalse(hasattr(WebApiAdapter, "_search_task_timeout"))

    def test_upstream_error_becomes_task_failed_with_message(self):
        """上游 400（内容风险）→ task_failed，且原因可读。"""
        value = {"error": {"code": "upstream_error", "message": "Content Exists Risk"}}
        with self.assertRaises(Exception) as ctx:
            self.adapter._raise_follow_error(value, "s1")
        self.assertEqual(ctx.exception.code.value, "task_failed")
        self.assertIn("Content Exists Risk", ctx.exception.message)

    def test_long_upstream_message_is_truncated_to_300(self):
        value = {"error": {"code": "upstream_error", "message": "x" * 900}}
        with self.assertRaises(Exception) as ctx:
            self.adapter._raise_follow_error(value, "s1")
        message = ctx.exception.message
        self.assertLessEqual(len(message), 310)
        self.assertIn("已截断", message)

    def test_http_400_with_upstream_body_is_task_failed(self):
        """真实 HTTPError 分支：body 是 JSON 且带 upstream_error。"""
        import email.message
        import io
        import urllib.error

        body = b'{"error":{"code":"upstream_error","message":"Content Exists Risk"}}'
        err = urllib.error.HTTPError(
            "http://127.0.0.1/api/x", 400, "Bad Request", email.message.Message(), io.BytesIO(body)
        )
        mapped = self.adapter._map_http_error(err, "session/prompt", None)
        self.assertEqual(mapped.code.value, "task_failed")
        self.assertIn("Content Exists Risk", mapped.message)

    def test_http_500_stays_engine_unavailable(self):
        import email.message
        import io
        import urllib.error

        err = urllib.error.HTTPError(
            "http://127.0.0.1/api/x", 500, "Boom", email.message.Message(), io.BytesIO(b"")
        )
        mapped = self.adapter._map_http_error(err, "session/prompt", None)
        self.assertEqual(mapped.code.value, "engine_unavailable")

    def test_recv_budget_survives_heartbeat_frames(self):
        """OD-ARCH-069 回归：心跳帧不得把 recv 的总等待预算无限续期。

        复现现场：DSH 每 2 秒发一次 ping，旧实现按「每段读取」计时，
        导致 8 秒总超时始终到不了。这里用一个只发 ping 的对端验证。
        """
        from omnidesk_engine.web_api_adapter import WsClient

        server, peer = socket.socketpair()
        stop = threading.Event()

        def heartbeat():
            try:
                while not stop.is_set():
                    peer.sendall(bytes([0x89, 0x80]) + b"\x00\x00\x00\x00")
                    stop.wait(0.2)
            except OSError:
                pass

        thread = threading.Thread(target=heartbeat, daemon=True)
        thread.start()
        client = WsClient.__new__(WsClient)
        client.sock = server
        client._buf = bytearray()
        client._fragments = bytearray()
        client.closed = False
        started = time.monotonic()
        try:
            # Python 3.9/3.13 对 socket timeout 的暴露不同；两者都表示预算到达。
            with self.assertRaises((TimeoutError, socket.timeout)):
                client.recv(timeout=1.0)
            elapsed = time.monotonic() - started
            self.assertGreaterEqual(elapsed, 0.8)
            self.assertLess(elapsed, 6.0, "心跳不应无限续期等待预算")
        finally:
            stop.set()
            server.close()
            peer.close()



class AnnouncementAndPumpTests(unittest.TestCase):
    """OD-HARDEN-2043 T7：断言只接受回环主机；启动后输出只留最近 200 行。"""

    def test_accepts_loopback_announcement(self):
        adapter = make_adapter()
        for raw in (
            "http://127.0.0.1:1234/?token=x",
            "http://localhost:1234/?token=x",
            "http://[::1]:1234/?token=x",
        ):
            root, token = adapter._parse_announcement(raw)
            self.assertEqual(token, "x")
            self.assertTrue(root.startswith("http://"))

    def test_rejects_non_loopback_without_echoing_token(self):
        adapter = make_adapter()
        for raw in (
            "http://example.com/?token=super-secret-token",
            "http://10.0.0.5/?token=super-secret-token",
        ):
            with self.assertRaises(EngineError) as ctx:
                adapter._parse_announcement(raw)
            error = ctx.exception
            self.assertEqual(error.code, EngineErrorCode.EVENT_PARSE_ERROR)
            self.assertNotIn("super-secret-token", str(error.detail))
            self.assertNotIn("super-secret-token", str(error))

    def test_pump_keeps_only_bounded_tail_after_startup(self):
        import collections
        import queue
        import threading

        adapter = make_adapter()
        startup = queue.Queue()
        recent = collections.deque(maxlen=200)
        announced = threading.Event()
        announced.set()  # 已经拿到地址：后续输出只进有界队列

        lines = (f"line {index}\n" for index in range(100_000))
        adapter._pump_stdout(lines, startup, recent, announced)

        self.assertEqual(len(recent), 200)
        self.assertEqual(recent[-1], "line 99999")
        # 启动后不再往无界队列里塞：只剩 finally 的 None 哨兵。
        remaining = []
        while not startup.empty():
            remaining.append(startup.get_nowait())
        self.assertEqual(remaining, [None])


class Dsh04UpgradeContractTests(unittest.TestCase):
    """DSH 0.4.0 models/catalog, credential error mapping, and 0600 guard unit tests."""

    def test_model_catalog_uses_models_catalog_rpc(self):
        adapter = make_adapter()
        calls = []
        def fake_rpc(method, args, timeout):
            calls.append((method, args))
            return {
                "default": {"provider": "openkodo", "model": "m1"},
                "routableProviders": ["openkodo"],
                "groups": [{"id": "openkodo", "models": [{"id": "m1"}]}],
            }
        adapter._rpc = fake_rpc
        cat = adapter.model_catalog(refresh=True)
        self.assertEqual(calls, [("models/catalog", {})])
        self.assertEqual(cat["routable_providers"], ["openkodo"])
        self.assertEqual(cat["models"][0]["id"], "m1")

    def test_provider_catalog_errors_map_to_invalid_argument(self):
        adapter = make_adapter()
        for code in ("provider-credentials-unavailable", "provider-models-unavailable"):
            for err in ({"code": code, "message": code}, {"message": "RPC error: " + code}):
                mapped = adapter._map_rpc_failure(err, "models/catalog", None)
                self.assertIsInstance(mapped, EngineError)
                self.assertEqual(mapped.code, EngineErrorCode.INVALID_ARGUMENT, msg=str(err))

    def test_credentials_permissions_guard_edges(self):
        import stat as stat_mod
        import unittest.mock as mock
        if os.name != "posix":
            self.skipTest("posix only")
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cred = home / ".credentials.yaml"
            env = {"DSH_HOME": str(home)}
            # 1. missing file: no-op, no raise
            WebApiAdapter._ensure_credentials_permissions(env)
            self.assertFalse(cred.exists())
            # 2. 0644 -> auto-heal to 0600
            cred.write_text("k: v\n")
            os.chmod(cred, 0o644)
            WebApiAdapter._ensure_credentials_permissions(env)
            self.assertEqual(stat_mod.S_IMODE(cred.stat().st_mode), 0o600)
            # 3. already 0600 -> stays 0600
            WebApiAdapter._ensure_credentials_permissions(env)
            self.assertEqual(stat_mod.S_IMODE(cred.stat().st_mode), 0o600)
            # 4. symlink -> deliberately skipped, target unchanged
            cred.unlink()
            target = home / "target-cred"
            target.write_text("secret: 1\n")
            os.chmod(target, 0o644)
            os.symlink(str(target), str(cred))
            WebApiAdapter._ensure_credentials_permissions(env)
            self.assertEqual(stat_mod.S_IMODE(target.stat().st_mode), 0o644)
            self.assertTrue(cred.is_symlink())
            # 5. lstat OSError (PermissionError / NotADirectoryError) -> EngineError(ENGINE_UNAVAILABLE)
            with mock.patch("pathlib.Path.lstat", side_effect=PermissionError("denied")):
                with self.assertRaises(EngineError) as ctx:
                    WebApiAdapter._ensure_credentials_permissions(env)
                self.assertEqual(ctx.exception.code, EngineErrorCode.ENGINE_UNAVAILABLE)
            # 6. chmod OSError -> EngineError(ENGINE_UNAVAILABLE)
            cred.unlink()
            cred.write_text("k: v\n")
            os.chmod(cred, 0o644)
            with mock.patch("os.chmod", side_effect=PermissionError("chmod denied")):
                with self.assertRaises(EngineError) as ctx2:
                    WebApiAdapter._ensure_credentials_permissions(env)
                self.assertEqual(ctx2.exception.code, EngineErrorCode.ENGINE_UNAVAILABLE)


if __name__ == "__main__":
    unittest.main(verbosity=2)
