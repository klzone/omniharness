/** KUI-03：Explorer 目录分组与覆盖计数的纯函数单测。 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { coverageFor, groupByDirectory } from "./knowledgeExplorerData.ts";

const file = (path, overrides = {}) => ({
  relative_path: path,
  file_name: path.split("/").pop(),
  extension: path.slice(path.lastIndexOf(".")),
  bytes: 10,
  modified: 1,
  kind: "note",
  ...overrides,
});

const note = (path, wikiType, overrides = {}) => ({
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
  sources: ["src-1"],
  ...overrides,
});

const index = (notes, stats = {}) => ({
  generation: 1,
  built_at: 1,
  root: "/vault",
  complete: true,
  incomplete_reason: null,
  notes,
  links: [],
  issues: [],
  stats: {
    notes: notes.length,
    notes_scanned: notes.length,
    bytes_read: 0,
    budget_bytes: 0,
    links: 0,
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

const issue = (kind, location) => ({
  kind,
  severity: "warn",
  subject: location,
  detail: "detail",
  location,
});

function findNode(nodes, path) {
  for (const node of nodes) {
    if (node.path === path) return node;
    const child = findNode(node.children, path);
    if (child) return child;
  }
  return null;
}

test("按目录分组并保留嵌套层级、文件与子树计数", () => {
  const roots = groupByDirectory([
    file("知识库/主题/专项检查.md"),
    file("知识库/主题/产品/概述.md"),
    file("知识库/主题/产品/方法/复盘.md"),
    file("raw/访谈.txt"),
  ]);

  const topic = findNode(roots, "知识库/主题");
  assert.ok(topic);
  assert.equal(topic.name, "主题");
  assert.deepEqual(topic.files.map((item) => item.relative_path), ["知识库/主题/专项检查.md"]);
  assert.equal(topic.fileCount, 3);

  const product = findNode(roots, "知识库/主题/产品");
  assert.ok(product);
  assert.deepEqual(product.files.map((item) => item.relative_path), ["知识库/主题/产品/概述.md"]);
  assert.equal(product.fileCount, 2);

  const method = findNode(roots, "知识库/主题/产品/方法");
  assert.ok(method);
  assert.equal(method.fileCount, 1);

  const raw = findNode(roots, "raw");
  assert.ok(raw);
  assert.equal(raw.files[0].relative_path, "raw/访谈.txt");
});

test("空输入返回空树；重复路径只出现一次", () => {
  assert.deepEqual(groupByDirectory([]), []);

  const roots = groupByDirectory([
    file("知识库/甲.md"),
    file("知识库/甲.md", { bytes: 99 }),
    file("知识库/乙.md"),
  ]);
  const knowledge = findNode(roots, "知识库");
  assert.ok(knowledge);
  assert.deepEqual(
    knowledge.files.map((item) => item.relative_path),
    ["知识库/甲.md", "知识库/乙.md"],
  );
  assert.equal(knowledge.fileCount, 2);
});

test("目录斜杠归一化后仍归入同一节点", () => {
  const roots = groupByDirectory([
    file("知识库\\主题\\甲.md"),
    file("知识库/主题/乙.md"),
  ]);
  const topic = findNode(roots, "知识库/主题");
  assert.ok(topic);
  assert.equal(topic.fileCount, 2);
});

test("覆盖计数按路径前缀聚合类型分布与结构问题", () => {
  const notes = [
    note("知识库/主题/专项检查.md", "topic", { sources: [], orphan: true }),
    note("知识库/主题/专项检查/审批流程.md", "method"),
    note("知识库/主题/专项检查/检查清单.md", "concept", { orphan: true }),
    note("知识库/主题/另一主题.md", "topic"),
    note("知识库/主题/专项检查2.md", "topic"),
  ];
  const audit = {
    checked_at: 1,
    trigger: "manual",
    issues: [
      issue("broken_link", "知识库/主题/专项检查.md:12"),
      issue("ambiguous_link", "知识库/主题/专项检查/审批流程.md:3"),
      issue("broken_link", "知识库/主题/另一主题.md:1"),
      issue("no_source", "知识库/主题/专项检查.md"),
    ],
    counts: {},
  };

  const rows = coverageFor(["知识库/主题/专项检查"], index(notes), audit);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].typeCounts, { topic: 1, method: 1, concept: 1 });
  assert.equal(rows[0].orphan, 2);
  assert.equal(rows[0].noSource, 1);
  assert.equal(rows[0].brokenLink, 1);
  assert.equal(rows[0].ambiguousLink, 1);
  // 前缀边界：专项检查2 不应算进专项检查。
  assert.equal(rows[0].noteCount, 3);
});

test("覆盖计数包含全为 0 的情况与空输入", () => {
  const notes = [
    note("知识库/主题/专项检查.md", "topic"),
    note("知识库/主题/专项检查/方法.md", "method"),
  ];
  const rows = coverageFor(["知识库/主题/专项检查"], index(notes), {
    checked_at: 1,
    trigger: "manual",
    issues: [],
    counts: {},
  });
  assert.equal(rows[0].orphan, 0);
  assert.equal(rows[0].noSource, 0);
  assert.equal(rows[0].brokenLink, 0);
  assert.equal(rows[0].ambiguousLink, 0);

  assert.deepEqual(coverageFor([], index(notes), null), []);
  assert.deepEqual(coverageFor(["知识库/主题/专项检查"], null, null), [
    {
      path: "知识库/主题/专项检查",
      title: "专项检查",
      noteCount: 0,
      typeCounts: {},
      orphan: 0,
      noSource: 0,
      brokenLink: 0,
      ambiguousLink: 0,
    },
  ]);
});

test("重复路径去重，并忽略前缀之外的审计问题", () => {
  const notes = [note("知识库/主题/专项检查.md", "topic")];
  const audit = {
    checked_at: 1,
    trigger: "manual",
    issues: [
      issue("broken_link", "知识库/主题/其他.md:1"),
      issue("broken_link", "知识库/主题/专项检查.md:1"),
    ],
    counts: {},
  };
  const rows = coverageFor(
    [" 知识库/主题/专项检查 ", "知识库\\主题\\专项检查", "知识库/主题/专项检查/"],
    index(notes),
    audit,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, "知识库/主题/专项检查");
  assert.equal(rows[0].brokenLink, 1);
});

test("非知识库页面与索引自身不计入无来源与孤立", () => {
  const notes = [
    note("其他/草稿.md", "", { orphan: true, sources: [] }),
    note("知识库/索引.md", "", { orphan: true, sources: [] }),
    note("知识库/主题/专项检查.md", "topic", { orphan: true, sources: [] }),
  ];
  const rows = coverageFor(["知识库/主题/专项检查"], index(notes), null);
  assert.equal(rows[0].orphan, 1);
  assert.equal(rows[0].noSource, 1);
  assert.deepEqual(rows[0].typeCounts, { topic: 1 });
});
