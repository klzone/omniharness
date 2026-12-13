import assert from "node:assert/strict";
import { test } from "node:test";

import {
  appendParagraphs,
  defaultWritingMode,
  dropActionFor,
  extractStreamingReply,
  firstSentence,
  readingMinutes,
  shouldAcceptTaskEvent,
  streamingFailure,
} from "./writingStudioModel.ts";

test("流式 reply 支持未闭合 JSON、转义与代码围栏", () => {
  assert.equal(extractStreamingReply('{"reply":"你好'), "你好");
  assert.equal(extractStreamingReply('{"reply":"第一行\\n第二行"}'), "第一行\n第二行");
  assert.equal(extractStreamingReply('{"reply":"引号\\\"结束"}'), '引号"结束');
  assert.equal(extractStreamingReply('```json\n{"reply":"围栏内"}'), "围栏内");
  assert.equal(extractStreamingReply('{"action":'), "");
  assert.equal(extractStreamingReply("纯文本回复"), "纯文本回复");
});

test("逐帧增量累积后与终态解析一致", () => {
  const frames = ['{"reply":"先', "写一句", "，再写一句", '","action":null}'];
  let raw = "";
  const seen = [];
  for (const frame of frames) {
    raw += frame;
    seen.push(extractStreamingReply(raw));
  }
  assert.deepEqual(seen, ["先", "先写一句", "先写一句，再写一句", "先写一句，再写一句"]);
});

test("seq 校验拒绝旧任务与乱序帧", () => {
  assert.equal(shouldAcceptTaskEvent("t1", "t1", 3, 2), true);
  assert.equal(shouldAcceptTaskEvent("t1", "t2", 3, 2), false);
  assert.equal(shouldAcceptTaskEvent("t1", "t1", 2, 2), false);
  assert.equal(shouldAcceptTaskEvent(null, "t1", 3, 0), false);
});

test("取消与失败都保留已输出片段", () => {
  assert.deepEqual(streamingFailure("已经写到这里", "已停止生成。"), {
    reply: "已经写到这里",
    error: "已中止生成，已保留此前输出。",
  });
  assert.deepEqual(streamingFailure("半段", "生成未完成：failed"), {
    reply: "半段",
    error: "生成失败：生成未完成：failed",
  });
  assert.deepEqual(streamingFailure("", "已取消"), {
    reply: "",
    error: "已中止生成，已保留此前输出。",
  });
});

test("一键落纸按空稿、有稿与选区切换文案", () => {
  assert.equal(dropActionFor("", null).kind, "fill");
  assert.equal(dropActionFor("  ", null).label, "铺入画布");
  assert.equal(dropActionFor("已有正文", null).kind, "append");
  assert.equal(dropActionFor("已有正文", "正文").kind, "replace");
  assert.equal(dropActionFor("已有正文", "不存在的片段").kind, "append");
});

test("追加段落不丢原字，空稿纸直接落下", () => {
  assert.equal(appendParagraphs("", "第一段"), "第一段");
  assert.equal(appendParagraphs("原有内容\n", "\n新增内容\n"), "原有内容\n\n新增内容");
});

test("书架摘录、阅读分钟与轻/严肃模式默认值", () => {
  assert.equal(firstSentence("第一句。第二句。"), "第一句。");
  assert.equal(firstSentence(""), "");
  assert.equal(readingMinutes(0), 1);
  assert.equal(readingMinutes(801), 3);
  assert.equal(defaultWritingMode({ quick_start: true }, 1), "light");
  assert.equal(defaultWritingMode({ document_type: "自由写作", selected_material_ids: ["m"] }, 4), "light");
  assert.equal(defaultWritingMode({ quick_start: true }, 3), "formal");
  assert.equal(defaultWritingMode({ quick_start: true, selected_material_ids: ["m"] }, 1), "formal");
  assert.equal(defaultWritingMode({ quick_start: false }, 1), "formal");
  assert.equal(defaultWritingMode({ quick_start: false }, 3), "formal");
  assert.equal(defaultWritingMode(null, 0), "light");
});
