import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addDaysKey,
  normalizeDateKey,
  selectTodoTasks,
  todoDueInfo,
} from "./workRecordTodos.ts";

const TODAY = "2026-12-20";

function task(id, overrides = {}) {
  return {
    id,
    title: "任务 " + id,
    state: "待开始",
    created_at: "2026-12-10T02:00:00Z",
    updated_at: "2026-12-10T02:00:00Z",
    source_record_id: null,
    source_quote: null,
    linked_record_ids: [],
    category: null,
    due_date: null,
    hint: null,
    importance: "待评估",
    importance_source: null,
    importance_reason: null,
    due_kind: "explicit",
    depends_on: [],
    estimated_minutes: null,
    parent_id: null,
    quadrant_override: null,
    project_id: null,
    related_knowledge: [],
    progress: [],
    history: [],
    adjustments: [],
    ...overrides,
  };
}

test("日期解析与加减天数", () => {
  assert.equal(normalizeDateKey("2026-12-20"), "2026-12-20");
  assert.equal(normalizeDateKey("2026-12-20T08:00:00Z"), "2026-12-20");
  assert.equal(normalizeDateKey("null"), null);
  assert.equal(normalizeDateKey("2026-02-31"), null);
  assert.equal(addDaysKey(TODAY, -7), "2026-12-13");
  assert.equal(addDaysKey(TODAY, 7), "2026-12-27");
});

test("筛选前后 7 天内与所有已超时未完成任务", () => {
  const items = [
    task("overdue-old", { due_date: "2026-11-01" }),
    task("edge-minus", { due_date: "2026-12-13" }),
    task("edge-plus", { due_date: "2026-12-27" }),
    task("future-out", { due_date: "2026-12-28" }),
    task("done-overdue", { due_date: "2026-11-01", state: "已完成" }),
    task("cancelled", { due_date: "2026-12-20", state: "已取消" }),
    task("paused", { due_date: "2026-12-22", state: "暂停" }),
  ];
  const ids = selectTodoTasks(items, TODAY).map((item) => item.id);
  assert.deepEqual(ids, ["overdue-old", "edge-minus", "paused", "edge-plus"]);
});

test("无截止日任务只保留近 7 天创建或更新过的", () => {
  const items = [
    task("recent-created", { created_at: "2026-12-19T02:00:00Z", updated_at: "2026-12-19T02:00:00Z" }),
    task("recent-updated", { created_at: "2026-10-01T02:00:00Z", updated_at: "2026-12-18T02:00:00Z" }),
    task("stale-undated", { created_at: "2026-11-01T02:00:00Z", updated_at: "2026-11-01T02:00:00Z" }),
  ];
  const ids = selectTodoTasks(items, TODAY).map((item) => item.id);
  assert.deepEqual(ids.sort(), ["recent-created", "recent-updated"]);
});

test("到期提示与超时天数", () => {
  assert.deepEqual(todoDueInfo(task("a", { due_date: "2026-12-10" }), TODAY), {
    due: "2026-12-10",
    tone: "overdue",
    label: "已超时 10 天",
    overdueDays: 10,
  });
  assert.equal(todoDueInfo(task("b", { due_date: TODAY }), TODAY).label, "今天");
  assert.equal(todoDueInfo(task("c", { due_date: "2026-12-21" }), TODAY).label, "明天");
  assert.equal(todoDueInfo(task("d", { due_date: "2026-12-25" }), TODAY).label, "12月25日");
  assert.equal(todoDueInfo(task("e", { due_date: null }), TODAY).label, "未设截止");
});
