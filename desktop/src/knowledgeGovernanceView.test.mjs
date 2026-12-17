/** KUI-06：三层治理分类的纯函数单测。 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyWork } from "./knowledgeGovernanceView.ts";

const op = (opId, target, risk, reason = "合成原因") => ({
  op_id: opId,
  op: "update_section",
  target,
  risk,
  atom_ids: [],
  content: "",
  reason,
  replaces: null,
});

const review = (id, status, kind = "cards", kplan = null) => ({
  id,
  status,
  created_at: 1,
  decided_at: null,
  kind,
  batch_id: kind === "consolidation" ? "b-1" : "",
  source_op_id: kind === "consolidation" ? "op-1" : "",
  operation_count: kplan?.operations?.length ?? 0,
  kplan,
  card_count: kind === "consolidation" ? 0 : 1,
  cards: kind === "consolidation" ? [] : [
    { relative_path: "知识库/主题/新增.md", title: "新增主题", content: "正文", sources: [] },
  ],
  source_paths: kind === "consolidation" ? ["raw/来源.md"] : ["raw/来源.md"],
  parse_error: null,
  rejected_cards: [],
  warnings: [],
});

const conflict = (key, title = "同名条目") => ({
  key,
  kind: "duplicate",
  title,
  detail: "两份内容需要确认权威来源",
  left: "知识库/主题/甲.md",
  right: "知识库/主题/乙.md",
});

const failureBatch = {
  batch_id: "batch-9",
  created_at: "2026-12-01T02:00:00Z",
  failed: 1,
  failures: [{ op_id: "op-9", target: "知识库/主题/失败.md", reason: "目标不存在" }],
};

const audit = (issues, counts = {}) => ({
  checked_at: 1,
  trigger: "manual",
  issues,
  counts,
});

const issue = (kind, severity) => ({
  kind,
  severity,
  subject: "知识库/主题/甲.md",
  detail: "detail",
  location: "知识库/主题/甲.md:3",
});

test("三层分类：待审、冲突、失败进 manual；info 审计与过期进 viewable；写入与治理进 auto", () => {
  const work = classifyWork({
    items: [
      review("review-1", "pending"),
      review("review-done", "approved"),
      review("review-op", "pending", "consolidation", {
        operations: [op("op-2", "知识库/主题/整合.md", "normal")],
      }),
    ],
    conflicts: [conflict("conflict:duplicate:甲")],
    failures: { reports: 1, failed_batches: 1, failed_operations: 1, latest: [failureBatch] },
    staging: [{ relative_path: "staging/待同步.md" }],
    audit: audit([issue("orphan", "info"), issue("broken_link", "warn")], { orphan: 1, broken_link: 1 }),
    expired: [{ kind: "card", subject: "知识库/主题/旧.md", date: "2025-01-01", age_days: 30, source: "card" }],
    recentUpdates: [
      { at: "2026-12-01T03:00:00Z", action: "update", path: "知识库/主题/甲.md", diff_summary: "改标题" },
    ],
    governance: [
      { at: "2026-12-01T02:30:00Z", action: "resolve_conflict", subject: "conflict:duplicate:甲", sha256: "", note: "resolved" },
    ],
  });

  assert.equal(work.manual.length, 4);
  assert.equal(work.viewable.length, 2);
  assert.equal(work.auto.length, 2);
  assert.equal(work.viewable[0].severity, "info");
  assert.equal(work.viewable[0].kind, "audit");
  assert.equal(work.viewable[1].kind, "expired");
  assert.equal(work.auto[0].actionLabel, "更新");
  assert.equal(work.auto[1].action, "resolve_conflict");
  const cardItem = work.manual.find((item) => item.id === "review-1");
  assert.match(cardItem.reason, /1 张卡等待确认 · 来源 来源\.md/);
});

test("计数只取 manual，viewable 与 auto 不计入待办", () => {
  const work = classifyWork({
    items: [review("review-1", "pending")],
    conflicts: [],
    failures: null,
    staging: [],
    audit: audit([issue("no_source", "info")], { no_source: 3 }),
    expired: [
      { kind: "raw", subject: "raw/旧资料.md", date: "2025-01-01", age_days: 20, source: "raw" },
      { kind: "card", subject: "知识库/主题/旧.md", date: "2025-01-01", age_days: 20, source: "card" },
    ],
    recentUpdates: [
      { at: "2026-12-01T03:00:00Z", action: "create", path: "知识库/主题/甲.md", diff_summary: "新建" },
      { at: "2026-12-01T02:00:00Z", action: "rollback", path: "知识库/主题/乙.md", diff_summary: "回滚" },
    ],
  });
  assert.equal(work.manual.length, 1);
  assert.equal(work.viewable.length, 3);
  assert.equal(work.auto.length, 2);
});

test("critical 整合项置顶，其余按 conflict > failure > normal 排序", () => {
  const work = classifyWork({
    items: [
      review("card", "pending"),
      review("normal-op", "pending", "consolidation", {
        operations: [op("op-3", "知识库/主题/常规.md", "normal")],
      }),
      review("critical-op", "pending", "consolidation", {
        operations: [op("op-4", "知识库/主题/严重.md", "critical")],
      }),
    ],
    conflicts: [conflict("conflict:link:甲")],
    failures: { reports: 1, failed_batches: 1, failed_operations: 1, latest: [failureBatch] },
    audit: null,
    expired: [],
  });

  assert.deepEqual(
    work.manual.map((item) => item.id),
    ["critical-op", "conflict:link:甲", "failure:batch-9", "card", "normal-op"],
  );
  assert.equal(work.manual[0].risk, "critical");
});

test("空输入返回三个空层", () => {
  const work = classifyWork({
    items: [],
    conflicts: [],
    failures: null,
    staging: [],
    audit: null,
    expired: [],
  });
  assert.deepEqual(work, { manual: [], viewable: [], auto: [] });
});

test("info 审计不进 manual，warn 也不进 viewable", () => {
  const work = classifyWork({
    items: [],
    conflicts: [],
    failures: null,
    staging: [],
    audit: audit([issue("stale", "info"), issue("source_conflict", "warn")], {
      stale: 2,
      source_conflict: 1,
    }),
    expired: [],
  });
  assert.equal(work.manual.length, 0);
  assert.deepEqual(work.viewable.map((item) => item.title), ["可能过期"]);
  assert.equal(work.viewable[0].count, 2);
});

