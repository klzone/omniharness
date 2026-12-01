/** KUI-05 研究工作台纯函数单测：node --experimental-strip-types --test */

import { test } from "node:test";
import assert from "node:assert/strict";

import { citationsFromDeep, knowledgeContextFor } from "./knowledgeRetrieval.ts";
import {
  planKnowledgeResearchSend,
  researchBudgetView,
  researchContextIsEmpty,
  researchTopicForNote,
  researchTopicNotes,
  researchTopics,
} from "./knowledgeResearch.ts";

const topicState = (path) => ({
  scope: "topic",
  topic_paths: [path],
  knowledge_paths: [],
  filters: { tags: [], wiki_types: [] },
  locked: true,
});

test("锁定主题 + 深度问句：topic_hints 非空、档位 deep", () => {
  const plan = planKnowledgeResearchSend(
    "请详细分析专项检查的执行流程，并梳理两种说法",
    topicState("知识库/主题/专项检查.md"),
  );
  assert.equal(plan.mode, "deep");
  assert.deepEqual(plan.payload.topic_hints, ["专项检查"]);
  assert.deepEqual(plan.payload.filters, { tags: [], wiki_type: "" });
});

test("快速问句：走 fast，筛选范围只带 tags 与首个 wiki_type", () => {
  const plan = planKnowledgeResearchSend("专项检查频次", {
    scope: "filtered",
    topic_paths: [],
    knowledge_paths: [],
    filters: { tags: ["迎检", "档案"], wiki_types: ["topic", "concept"] },
    locked: false,
  });
  assert.equal(plan.mode, "fast");
  assert.deepEqual(plan.payload.topic_hints, []);
  assert.deepEqual(plan.payload.filters, { tags: ["迎检", "档案"], wiki_type: "topic" });
});

test("深度引用：区分 wiki 页与 raw 来源", () => {
  const citations = citationsFromDeep({
    hits: [
      {
        relative_path: "知识库/主题/专项检查.md",
        file_name: "专项检查.md",
        title: "专项检查",
        wiki_type: "topic",
        role: "hit",
        content: "正文",
        chars: 2,
        truncated: false,
      },
    ],
    adjacency: [],
    sources_trace: [
      {
        source_id: "SRC-001",
        wiki_path: "知识库/主题/专项检查.md",
        raw_path: "raw/专项检查通知.txt",
        status: "resolved",
        excerpt: "节选",
        excerpted: false,
        matched_terms: ["专项检查"],
      },
    ],
    gaps: [],
    budget_used: 1200,
    budget_cap: 16000,
  });
  assert.equal(citations.length, 2);
  assert.equal(citations[0].kind, "wiki");
  assert.equal(citations[0].role, "hit");
  assert.equal(citations[1].kind, "source");
  assert.equal(citations[1].source_id, "SRC-001");
  assert.equal(citations[1].relative_path, "raw/专项检查通知.txt");
});

test("空态：无命中且无缺口时不注入上下文，有缺口时保留真实缺口", () => {
  const empty = knowledgeContextFor(null, [], {
    hits: [],
    adjacency: [],
    sources_trace: [],
    gaps: [],
    budget_used: 0,
    budget_cap: 16000,
  });
  assert.equal(empty.context, "");
  assert.deepEqual(empty.citations, []);
  assert.equal(
    researchContextIsEmpty({ hits: [], adjacency: [], sources_trace: [], gaps: [], budget_used: 0, budget_cap: 1 }),
    true,
  );

  const withGap = knowledgeContextFor(null, [], {
    hits: [],
    adjacency: [],
    sources_trace: [],
    gaps: ["缺少异地调档备案的原文"],
    budget_used: 0,
    budget_cap: 16000,
  });
  assert.ok(withGap.context.includes("缺少异地调档备案的原文"));
  assert.equal(
    researchContextIsEmpty({ hits: [], adjacency: [], sources_trace: [], gaps: ["缺口"], budget_used: 0, budget_cap: 1 }),
    false,
  );
});

test("预算：超过 90% 标记警示，上限无效时不伪造比例", () => {
  const warn = researchBudgetView(15000, 16000);
  assert.equal(warn.percent, 94);
  assert.equal(warn.warn, true);
  const normal = researchBudgetView(8000, 16000);
  assert.equal(normal.percent, 50);
  assert.equal(normal.warn, false);
  const unknown = researchBudgetView(120, 0);
  assert.equal(unknown.percent, null);
  assert.equal(unknown.warn, false);
});

test("范围面板：主题列表、主题下知识点与知识点归属主题", () => {
  const notes = [
    { relative_path: "知识库/主题/专项检查.md", wiki_type: "topic" },
    { relative_path: "知识库/主题/专项检查/流程.md", wiki_type: "method" },
    { relative_path: "知识库/主题/专项检查/案例.md", wiki_type: "case" },
    { relative_path: "知识库/主题/材料归档.md", wiki_type: "topic" },
    { relative_path: "知识库/概念/检查.md", wiki_type: "concept" },
  ];
  assert.deepEqual(
    researchTopics(notes).map((note) => note.relative_path),
    ["知识库/主题/专项检查.md", "知识库/主题/材料归档.md"],
  );
  assert.deepEqual(
    researchTopicNotes(notes, "知识库/主题/专项检查.md").map((note) => note.relative_path),
    ["知识库/主题/专项检查/案例.md", "知识库/主题/专项检查/流程.md"],
  );
  assert.equal(
    researchTopicForNote(notes, "知识库/主题/专项检查/流程.md"),
    "知识库/主题/专项检查.md",
  );
});
