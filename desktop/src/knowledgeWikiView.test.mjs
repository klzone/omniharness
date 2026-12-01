/** Plan 8：知识审核/审计/历史时间线的纯函数单测。 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  auditKindGroups,
  buildHistoryTimeline,
  formatHistoryTime,
  highestRisk,
  kplanOperations,
  reviewKindCounts,
  riskTone,
  warnAuditIssues,
} from "./knowledgeWikiView.ts";

const op = (opId, opName, target, risk, reason = "合成原因") => ({
  op_id: opId,
  op: opName,
  target,
  risk,
  atom_ids: [],
  content: "",
  reason,
  replaces: null,
});

const item = (id, status, kind, kplan = null) => ({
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
  cards: [],
  source_paths: [],
  parse_error: null,
  rejected_cards: [],
  warnings: [],
});

test("风险徽标映射 critical 红 / normal 默认 / low 弱化", () => {
  assert.equal(riskTone("critical").className, "bg-error-container text-on-error-container");
  assert.equal(riskTone("normal").className, "bg-primary/10 text-primary");
  assert.equal(riskTone("low").tone, "low");
  assert.equal(riskTone("unknown-value").tone, "unknown");
});

test("审核项按 kind 区分卡片与整合并只计 pending", () => {
  const counts = reviewKindCounts([
    item("a", "pending", "cards"),
    item("b", "approved", "cards"),
    item("c", "pending", "consolidation", { operations: [op("op-1", "update_section", "知识库/主题/甲.md", "critical")] }),
    item("d", "rejected", "consolidation", { operations: [] }),
  ]);
  assert.deepEqual(counts, {
    cards: 2,
    consolidation: 2,
    pendingCards: 1,
    pendingConsolidation: 1,
    pending: 2,
  });
});

test("kplanOperations 兼容缺失字段与最高风险", () => {
  assert.deepEqual(kplanOperations({ kplan: null }), []);
  const partial = { operations: [{ op: "append_section", target: "知识库/主题/甲.md", risk: "low" }] };
  const ops = kplanOperations({ kplan: partial });
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, "append_section");
  assert.equal(ops[0].target, "知识库/主题/甲.md");
  assert.equal(ops[0].reason, "");
  assert.equal(highestRisk({ kplan: partial }), "low");
});

test("历史时间线格式化并按快照可用性给回滚目标", () => {
  assert.equal(formatHistoryTime("2026-12-01T10:20:30+08:00", "Asia/Shanghai"), "2026-12-01 10:20");
  assert.equal(formatHistoryTime("2026-12-01T04:53:09+00:00", "Asia/Shanghai"), "2026-12-01 12:53");
  const entries = [
    {
      at: "2026-12-01T10:00:00+08:00",
      action: "create",
      path: "知识库/主题/甲.md",
      old_sha256: "",
      new_sha256: "aaaaaaaaaaaaaaaa",
      old_snapshot: null,
      diff_summary: "新建：要点",
      task_id: "t",
      op_id: "op-1",
    },
    {
      at: "2026-12-01T10:10:00+08:00",
      action: "update",
      path: "知识库/主题/甲.md",
      old_sha256: "aaaaaaaaaaaaaaaa",
      new_sha256: "bbbbbbbbbbbbbbbb",
      old_snapshot: "知识库/.history/甲/1-aaaaaaaa.md",
      diff_summary: "修改：要点",
      task_id: "t",
      op_id: "op-2",
    },
    {
      at: "2026-12-01T10:20:00+08:00",
      action: "rollback",
      path: "知识库/主题/甲.md",
      old_sha256: "bbbbbbbbbbbbbbbb",
      new_sha256: "aaaaaaaaaaaaaaaa",
      old_snapshot: "知识库/.history/甲/2-bbbbbbbb.md",
      diff_summary: "回滚：要点",
      task_id: "t",
      op_id: "op-3",
    },
  ];
  const rows = buildHistoryTimeline(entries, "aaaaaaaaaaaaaaaa");
  assert.equal(rows.length, 3);
  assert.equal(rows[0].actionLabel, "回滚");
  assert.equal(rows[0].restorable, false, "当前版本不能回滚");
  assert.equal(rows[1].actionLabel, "更新");
  assert.equal(rows[1].restorable, true, "更新后的版本有后续快照");
  assert.equal(rows[1].targetSha, "bbbbbbbbbbbbbbbb");
  assert.equal(rows[1].shortSha, "bbbbbbbb");
  assert.equal(rows[2].actionLabel, "新建");
  assert.equal(rows[2].restorable, false, "新建版本就是当前版本");
});

test("审计问题按 kind 分组并只给 warn 明细", () => {
  const report = {
    checked_at: 1,
    trigger: "manual_full",
    counts: { no_source: 3, broken_link: 2, over_long: 0 },
    issues: [
      { kind: "no_source", severity: "warn", subject: "甲", detail: "缺少来源", location: "知识库/主题/甲.md" },
      { kind: "no_source", severity: "warn", subject: "乙", detail: "缺少来源", location: "知识库/主题/乙.md" },
      { kind: "no_source", severity: "warn", subject: "丙", detail: "缺少来源", location: "知识库/主题/丙.md" },
      { kind: "broken_link", severity: "warn", subject: "甲", detail: "断链", location: "知识库/主题/甲.md:3" },
      { kind: "broken_link", severity: "warn", subject: "乙", detail: "断链", location: "知识库/主题/乙.md:9" },
    ],
  };
  const groups = auditKindGroups(report);
  assert.deepEqual(groups.map((group) => [group.kind, group.count, group.severity]), [
    ["no_source", 3, "warn"],
    ["broken_link", 2, "warn"],
  ]);
  assert.equal(auditKindGroups(null).length, 0);
  assert.equal(warnAuditIssues(report, 5).length, 5);
  assert.deepEqual(warnAuditIssues(report, 2).map((issue) => issue.subject), ["甲", "乙"]);
});
