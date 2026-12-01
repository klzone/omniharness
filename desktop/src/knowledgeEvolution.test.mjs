/** KUI-04 Explorer 演进视图：路径过滤、时间线排序与 restorable 边界。 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildEvolutionRows,
  buildEvolutionTimeline,
  evolutionPathPrefix,
  filterEvolutionUpdates,
  groupTimelineByDate,
  orderHistoryEntries,
} from "./knowledgeEvolution.ts";

function entry(over = {}) {
  return {
    at: "2026-12-01T09:00:00+08:00",
    action: "update",
    path: "知识库/主题/甲.md",
    old_sha256: "aaaaaaaaaaaaaaaa",
    new_sha256: "bbbbbbbbbbbbbbbb",
    old_snapshot: null,
    diff_summary: "修改：要点",
    task_id: "t",
    op_id: "op",
    ...over,
  };
}

test("路径前缀过滤：未选中返回全部，主题匹配自身与子笔记", () => {
  const entries = [
    entry({ path: "知识库/主题/专项检查.md" }),
    entry({ path: "知识库/主题/专项检查/子项.md" }),
    entry({ path: "知识库/主题/专项检查2.md" }),
    entry({ path: "知识库/实体/市档案馆.md" }),
  ];

  assert.equal(filterEvolutionUpdates(entries, null).length, 4, "未选中显示全部");
  assert.equal(filterEvolutionUpdates(entries, "").length, 4, "空白选择等同未选中");
  assert.equal(evolutionPathPrefix(null), null);
  assert.equal(evolutionPathPrefix("  "), null);

  const topic = filterEvolutionUpdates(entries, "知识库/主题/专项检查.md");
  assert.deepEqual(
    topic.map((item) => item.path),
    ["知识库/主题/专项检查.md", "知识库/主题/专项检查/子项.md"],
    "前缀匹配包含自身与子笔记，不误收 专项检查2",
  );

  const knowledge = filterEvolutionUpdates(entries, "知识库/实体/市档案馆.md");
  assert.deepEqual(
    knowledge.map((item) => item.path),
    ["知识库/实体/市档案馆.md"],
    "知识点只匹配自身",
  );

  const windowsPath = filterEvolutionUpdates(entries, "知识库\\主题\\专项检查.md");
  assert.deepEqual(windowsPath.map((item) => item.path), topic.map((item) => item.path));
});

test("时间线按日期分组并按时间新到旧排列", () => {
  const entries = [
    entry({ path: "知识库/主题/甲.md", at: "2026-11-30T10:00:00+08:00", new_sha256: "sha-a" }),
    entry({ path: "知识库/主题/甲.md", at: "2026-12-01T09:00:00+08:00", new_sha256: "sha-b" }),
    entry({ path: "知识库/主题/甲.md", at: "2026-11-30T18:00:00+08:00", new_sha256: "sha-c" }),
  ];

  const groups = buildEvolutionTimeline(entries, "");
  assert.deepEqual(
    groups.map((group) => group.date),
    ["2026-12-01", "2026-11-30"],
    "日期组按新到旧",
  );
  assert.equal(groups[0].rows.length, 1);
  assert.equal(groups[1].rows.length, 2);
  assert.deepEqual(
    groups[1].rows.map((row) => row.at),
    ["2026-11-30T18:00:00+08:00", "2026-11-30T10:00:00+08:00"],
    "同一天内仍按时间新到旧",
  );
  assert.equal(groups[0].rows[0].path, "知识库/主题/甲.md", "展示行带路径字段");

  const rows = buildEvolutionRows(entries, "");
  assert.deepEqual(
    rows.map((row) => row.shortSha),
    ["sha-b", "sha-c", "sha-a"],
  );
});

test("最近更新已是新到旧时排序结果不变", () => {
  const recentFirst = [
    entry({ at: "2026-12-01T09:10:00+08:00", new_sha256: "sha-new" }),
    entry({ at: "2026-12-01T09:00:00+08:00", new_sha256: "sha-old" }),
  ];
  const ordered = orderHistoryEntries(recentFirst);
  assert.deepEqual(
    ordered.map((item) => item.new_sha256),
    ["sha-old", "sha-new"],
    "统一先排成升序，再由 buildHistoryTimeline 反转",
  );
  assert.deepEqual(
    buildEvolutionTimeline(recentFirst, "").flatMap((group) => group.rows).map((row) => row.shortSha),
    ["sha-new", "sha-old"],
  );
});

test("时间线展示行保留每条台账的路径", () => {
  const entries = [
    entry({ path: "知识库/主题/甲.md", at: "2026-12-01T09:00:00+08:00", new_sha256: "sha-1" }),
    entry({ path: "知识库/主题/乙.md", at: "2026-12-01T10:00:00+08:00", new_sha256: "sha-2" }),
  ];
  const rows = buildEvolutionRows(entries, "");
  assert.deepEqual(
    rows.map((row) => [row.path, row.shortSha]),
    [
      ["知识库/主题/乙.md", "sha-2"],
      ["知识库/主题/甲.md", "sha-1"],
    ],
  );
});

test("restorable 沿用台账快照口径，并补演进过滤断言", () => {
  const selected = "知识库/主题/甲.md";
  const entries = [
    entry({
      at: "2026-12-01T09:00:00+08:00",
      action: "create",
      path: selected,
      old_sha256: "",
      new_sha256: "aaaaaaaaaaaaaaaa",
      old_snapshot: null,
      diff_summary: "新建：要点",
    }),
    entry({
      at: "2026-12-01T10:00:00+08:00",
      path: selected,
      old_sha256: "aaaaaaaaaaaaaaaa",
      new_sha256: "bbbbbbbbbbbbbbbb",
      old_snapshot: "知识库/.history/甲/1-aaaaaaaa.md",
      diff_summary: "修改：要点",
    }),
    entry({
      at: "2026-12-01T10:20:00+08:00",
      action: "rollback",
      path: selected,
      old_sha256: "bbbbbbbbbbbbbbbb",
      new_sha256: "aaaaaaaaaaaaaaaa",
      old_snapshot: "知识库/.history/甲/2-bbbbbbbb.md",
      diff_summary: "回滚：要点",
    }),
    entry({
      at: "2026-12-01T10:30:00+08:00",
      path: "知识库/主题/乙.md",
      new_sha256: "cccccccccccccccc",
    }),
  ];

  const filtered = filterEvolutionUpdates(entries, selected);
  assert.deepEqual(
    filtered.map((item) => item.path),
    [selected, selected, selected],
    "演进过滤只保留当前笔记",
  );

  const rows = buildEvolutionRows(filtered, "aaaaaaaaaaaaaaaa");
  assert.equal(rows.length, 3);
  assert.equal(rows[0].actionLabel, "回滚");
  assert.equal(rows[0].restorable, false, "当前版本不能回滚");
  assert.equal(rows[1].actionLabel, "更新");
  assert.equal(rows[1].restorable, true, "更新后的版本有后续快照");
  assert.equal(rows[1].targetSha, "bbbbbbbbbbbbbbbb");
  assert.equal(rows[2].actionLabel, "新建");
  assert.equal(rows[2].restorable, false, "新建版本就是当前版本");
});

test("空输入返回空时间线", () => {
  assert.deepEqual(buildEvolutionTimeline([], ""), []);
  assert.deepEqual(filterEvolutionUpdates([], "知识库/主题/甲.md"), []);
  assert.deepEqual(groupTimelineByDate([]), []);
});
