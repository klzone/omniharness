/** KUI-02：主题树、类型计数与观察信号的纯函数单测。 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildTopicTree,
  observeSignals,
  relatedTypeCounts,
  typeCounts,
} from "./knowledgeTopicTree.ts";

const note = (path, wikiType = "concept", extra = {}) => ({
  relative_path: path,
  file_name: path.split("/").pop(),
  sha256: `sha-${path}`,
  bytes: 10,
  backlink_count: 0,
  outlink_count: 0,
  orphan: false,
  lines: 1,
  tags: [],
  aliases: [],
  wiki_type: wikiType,
  sources: [],
  ...extra,
});

const issue = (kind, severity, location, subject = location) => ({
  kind,
  severity,
  subject,
  detail: "detail",
  location,
});

const index = (notes, stats = {}, links = [], issues = []) => ({
  generation: 1,
  built_at: 1,
  root: "/vault",
  complete: true,
  incomplete_reason: null,
  notes,
  links,
  issues,
  stats: {
    notes: notes.length,
    notes_scanned: notes.length,
    bytes_read: 0,
    budget_bytes: 0,
    links: links.length,
    resolved: 0,
    unresolved: 0,
    ambiguous: 0,
    external: 0,
    attachments: 0,
    orphans: notes.filter((item) => item.orphan).length,
    warnings: 0,
    ...stats,
  },
  fingerprint: "f",
});

const link = (source, target, status = "resolved") => ({
  id: `${source}->${target}`,
  source_path: source,
  kind: "link",
  target_raw: target,
  display: null,
  anchor: null,
  block_anchor: false,
  status,
  target_path: status === "resolved" ? target : null,
  attachment_path: null,
  candidates: [],
  start_byte: 0,
  end_byte: 1,
  line: 1,
  context: "",
  anchor_status: null,
  anchor_line: null,
});

test("空索引返回空树、空计数与正常空信号", () => {
  assert.deepEqual(buildTopicTree([], null), []);
  assert.deepEqual(typeCounts([]), {});
  assert.deepEqual(relatedTypeCounts([], []), {});

  const signals = observeSignals({ index: null, audit: null, quality: null, failures: null });
  assert.equal(signals.topicConcentration.value, 0);
  assert.equal(signals.orphanRate.value, 0);
  assert.equal(signals.sourceCoverage.value, 1);
  assert.equal(signals.auditWarnCount.value, 0);
  assert.equal(signals.retrievalGapCount.value, 0);
  assert.equal(signals.consolidationFailedBatches.value, 0);
  for (const signal of Object.values(signals)) assert.equal(signal.anomaly, false);
});

test("单层主题取同层非主题笔记做目录内计数", () => {
  const notes = [
    note("知识库/主题/专项检查.md", "topic", { backlink_count: 2, outlink_count: 3 }),
    note("知识库/主题/检查清单.md", "concept"),
    note("知识库/方法/复盘.md", "method"),
  ];
  const roots = buildTopicTree(notes, null);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].kind, "topic");
  assert.equal(roots[0].title, "专项检查");
  assert.equal(roots[0].noteCount, 1);
  assert.deepEqual(roots[0].typeCounts, { concept: 1 });
  assert.equal(roots[0].backlink, 2);
  assert.equal(roots[0].outlink, 3);
});

test("三层嵌套按目录段生成分组节点，叶子保持 topic", () => {
  const notes = [
    note("知识库/主题/产品/方法/甲.md", "topic"),
    note("知识库/主题/产品/方法/注.md", "concept"),
    note("知识库/主题/产品/概述.md", "case"),
  ];
  const roots = buildTopicTree(notes, null);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].kind, "directory");
  assert.equal(roots[0].title, "产品");
  assert.equal(roots[0].noteCount, 2);
  assert.equal(roots[0].topicCount, 1);
  assert.equal(roots[0].children[0].kind, "directory");
  assert.equal(roots[0].children[0].title, "方法");
  assert.equal(roots[0].children[0].children[0].kind, "topic");
  assert.equal(roots[0].children[0].children[0].noteCount, 1);
  assert.deepEqual(roots[0].children[0].children[0].typeCounts, { concept: 1 });
});

test("孤立主题标记到节点，目录节点仅在整组孤立时标灰", () => {
  const nodes = [
    note("知识库/主题/孤岛.md", "topic", { orphan: true }),
    note("知识库/主题/关联.md", "topic"),
  ];
  const roots = buildTopicTree(nodes, null);
  assert.equal(roots.find((item) => item.title === "孤岛").orphan, true);
  assert.equal(roots.find((item) => item.title === "关联").orphan, false);

  const grouped = buildTopicTree(
    [note("知识库/主题/组/甲.md", "topic", { orphan: true })],
    null,
  );
  assert.equal(grouped[0].orphan, true);
});

test("多类型笔记按 wiki_type 聚合", () => {
  assert.deepEqual(
    typeCounts([
      note("a.md", "concept"),
      note("b.md", "concept"),
      note("c.md", "entity"),
      note("d.md", ""),
    ]),
    { concept: 2, entity: 1, "": 1 },
  );
});

test("关联计数只收 resolved 且目标在索引内的链接", () => {
  const notes = [
    note("知识库/概念/甲.md", "concept"),
    note("知识库/实体/乙.md", "entity"),
    note("知识库/方法/丙.md", "method"),
  ];
  const links = [
    link("知识库/概念/甲.md", "知识库/实体/乙.md"),
    link("知识库/概念/甲.md", "知识库/实体/乙.md"),
    link("知识库/概念/甲.md", "知识库/方法/丙.md"),
    link("知识库/概念/甲.md", "知识库/不存在/丁.md"),
    link("知识库/概念/甲.md", "知识库/方法/丙.md", "unresolved"),
  ];
  assert.deepEqual(relatedTypeCounts(links, notes), { entity: 2, method: 1 });
});

test("审计 warn 按目录子树映射，info 计入 issues 但不计 warn", () => {
  const audit = {
    checked_at: 1,
    trigger: "manual",
    counts: {},
    issues: [
      issue("broken_link", "warn", "知识库/主题/产品/甲.md:3"),
      issue("topic_isolated", "info", "知识库/主题/产品/甲.md"),
      issue("no_source", "warn", "知识库/主题/产品/注.md"),
      issue("broken_link", "warn", "知识库/方法/丙.md:4"),
    ],
  };
  const roots = buildTopicTree(
    [note("知识库/主题/产品/甲.md", "topic"), note("知识库/主题/产品/注.md")],
    audit,
  );
  const leaf = roots[0].children.find((item) => item.title === "甲");
  assert.equal(leaf.warnCount, 2);
  assert.equal(leaf.issues.length, 3);
  assert.equal(roots[0].warnCount, 2);
});

test("观察信号六项比值与阈值异常", () => {
  const notes = [
    ...Array.from({ length: 8 }, (_, position) =>
      note(`知识库/主题/大/${position}.md`, position === 0 ? "topic" : "concept", {
        orphan: position < 3,
        sources: position < 5 ? ["src"] : [],
      }),
      ),
    note("知识库/概念/外.md", "concept", { orphan: true }),
    note("知识库/概念/外二.md", "concept"),
  ];
  const audit = {
    checked_at: 1,
    trigger: "manual",
    counts: { retrieval_gap: 6 },
    issues: Array.from({ length: 21 }, (_, position) =>
      issue("broken_link", "warn", `知识库/主题/大/${position}.md`),
    ),
  };
  const signals = observeSignals({
    index: index(notes, { notes: 10, orphans: 4 }),
    audit,
    quality: null,
    failures: { reports: 1, failed_batches: 1, failed_operations: 2, latest: [] },
  });
  assert.equal(signals.topicConcentration.value, 0.8);
  assert.equal(signals.topicConcentration.anomaly, true);
  assert.equal(signals.orphanRate.value, 0.4);
  assert.equal(signals.orphanRate.anomaly, true);
  assert.equal(signals.sourceCoverage.value, 0.5);
  assert.equal(signals.sourceCoverage.anomaly, true);
  assert.equal(signals.auditWarnCount.value, 21);
  assert.equal(signals.auditWarnCount.anomaly, true);
  assert.equal(signals.retrievalGapCount.value, 6);
  assert.equal(signals.retrievalGapCount.anomaly, true);
  assert.equal(signals.consolidationFailedBatches.value, 1);
  assert.equal(signals.consolidationFailedBatches.anomaly, true);
});

test("观察信号正常区间与缺口 issue 回退", () => {
  const notes = Array.from({ length: 5 }, (_, position) =>
    note(`知识库/主题/小/${position}.md`, position === 0 ? "topic" : "concept", {
      sources: ["src"],
    }),
  );
  const audit = {
    checked_at: 1,
    trigger: "manual",
    counts: {},
    issues: [
      issue("retrieval_gap", "info", "知识库/.history/retrieval-gaps.jsonl:1"),
      issue("retrieval_gap", "info", "知识库/.history/retrieval-gaps.jsonl:2"),
    ],
  };
  const signals = observeSignals({
    index: index(notes, { notes: 5, orphans: 0 }),
    audit,
    quality: null,
    failures: null,
  });
  assert.equal(signals.topicConcentration.value, 1);
  assert.equal(signals.topicConcentration.anomaly, true);
  assert.equal(signals.orphanRate.value, 0);
  assert.equal(signals.orphanRate.anomaly, false);
  assert.equal(signals.sourceCoverage.value, 1);
  assert.equal(signals.sourceCoverage.anomaly, false);
  assert.equal(signals.auditWarnCount.value, 0);
  assert.equal(signals.retrievalGapCount.value, 2);
  assert.equal(signals.retrievalGapCount.anomaly, false);
});
