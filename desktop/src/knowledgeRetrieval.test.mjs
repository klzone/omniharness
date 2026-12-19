/** OD-ARCH-141 S5 纯函数单测：node --experimental-strip-types --test knowledgeRetrieval.test.mjs */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildDeepKnowledgeContext,
  buildKnowledgeContext,
  citationsFromDeep,
  citationsFromHits,
  classifyQueryMode,
  detectKnowledgeIntent,
  filterKnowledgeHits,
  knowledgeContextFor,
  knowledgeNoticeText,
  knowledgeSearchKeyword,
  knowledgeTierNoticeText,
} from "./knowledgeRetrieval.ts";

const hit = (path, snippet = "摘要") => ({
  relative_path: path,
  file_name: path.split("/").pop(),
  bytes: 10,
  sha256: "sha",
  match_areas: ["body"],
  tags: [],
  property_count: 0,
  warning_count: 0,
  snippet,
  snippet_line: 1,
  keyword_hits: 1,
});

const note = (path, content) => ({
  relative_path: path,
  file_name: path.split("/").pop(),
  bytes: content.length,
  chars: content.length,
  extension: "md",
  sha256: "sha",
  content,
});

test("词表与显式 @知识库 触发检索", () => {
  assert.equal(detectKnowledgeIntent("专项检查的流程是什么"), true);
  assert.equal(detectKnowledgeIntent("请 @知识库 回答"), true);
  assert.equal(detectKnowledgeIntent("今天天气怎么样"), false);
});

test("无命中不生成上下文", () => {
  assert.equal(buildKnowledgeContext([], []), "");
  assert.deepEqual(knowledgeContextFor({ hits: [] }, []), { context: "", citations: [] });
});

test("上下文包含卡片路径与正文", () => {
  const text = buildKnowledgeContext([hit("知识库/概念/频次.md")], [note("知识库/概念/频次.md", "每季度一次。")]);
  assert.match(text, /知识库\/概念\/频次\.md/);
  assert.match(text, /每季度一次/);
});

test("上下文不超过 3000 字并显式截断", () => {
  const text = buildKnowledgeContext([hit("知识库/概念/长.md")], [note("知识库/概念/长.md", "长".repeat(5000))]);
  assert.ok(text.length <= 3000);
  assert.match(text, /已按上限截断/);
});

test("引用按命中顺序生成且不超过两张", () => {
  const citations = citationsFromHits([hit("a.md"), hit("b.md"), hit("c.md")], 2);
  assert.deepEqual(citations.map((c) => c.relative_path), ["a.md", "b.md"]);
  assert.equal(citations[0].title, "a");
});

test("整句问话抽成可命中的知识词", () => {
  assert.equal(knowledgeSearchKeyword("专项检查的流程是什么"), "专项检查");
  assert.equal(knowledgeSearchKeyword("请 @知识库 说明专项检查"), "专项检查");
  assert.equal(knowledgeSearchKeyword("@知识库"), "");
  assert.equal(knowledgeSearchKeyword("今天天气怎么样"), "今天天气怎么样");
});

test("只保留五类 AI 知识卡，不注入 inbox 或索引页", () => {
  const hits = [
    hit("知识库/概念/频次.md"),
    hit("知识库/方法/流程.md"),
    hit("知识库/案例/排查.md"),
    hit("知识库/总结/复盘.md"),
    hit("知识库/主题/框架.md"),
    hit("inbox/原始材料.md"),
    hit("知识库/索引.md"),
  ];
  assert.deepEqual(
    filterKnowledgeHits(hits).map((h) => h.relative_path),
    [
      "知识库/概念/频次.md",
      "知识库/方法/流程.md",
      "知识库/案例/排查.md",
      "知识库/总结/复盘.md",
      "知识库/主题/框架.md",
    ],
  );
  assert.equal(buildKnowledgeContext(hits.slice(5), []), "");
});

test("知识上下文只引用前两张卡", () => {
  const hits = [hit("知识库/概念/a.md"), hit("知识库/方法/b.md"), hit("知识库/概念/c.md")];
  const result = knowledgeContextFor({ hits }, []);
  assert.equal(result.citations.length, 2);
  assert.deepEqual(result.citations.map((c) => c.relative_path), ["知识库/概念/a.md", "知识库/方法/b.md"]);
});

test("S5：检索 notice 区分知识卡与原始资料/索引行", () => {
  assert.match(knowledgeNoticeText(0, 0, 0), /没有命中相关条目/);
  assert.match(knowledgeNoticeText(2, 0, 0), /原始资料\/索引行/);
  assert.match(knowledgeNoticeText(2, 0, 0), /未注入卡片上下文/);
  const mixed = knowledgeNoticeText(3, 2, 2);
  assert.match(mixed, /2 张知识卡命中/);
  assert.match(mixed, /1 条原始资料\/索引行/);
});

test("Plan 6：单主题与普通问句保持快速档", () => {
  for (const question of [
    "一类单位专项检查每季度至少检查多少次？",
    "工作档案的保存期限是多少年？",
    "跨馆调阅需要提前多少个工作日预约？",
    "什么是留痕管理？",
    "关于专项检查频次，知识库里不同来源分别怎么说？",
    "两份材料对材料规范项评分权重的说法是否一致？",
    "复核抽样比例是多少？",
    "保存期限 11 年的说法出自哪份原始资料？",
  ]) {
    const result = classifyQueryMode(question);
    assert.equal(result.mode, "fast", question);
    assert.equal(result.reasons.length, 1);
  }
});

test("Plan 6：显式标记与多主题命中进入深度档", () => {
  const explicit = classifyQueryMode("请深入研究专项检查的频次");
  assert.equal(explicit.mode, "deep");
  assert.match(explicit.reasons[0], /深入研究/);

  const multi = classifyQueryMode("专项检查、材料归档与考核评分之间有哪些关联要求？");
  assert.equal(multi.mode, "deep");
  assert.match(multi.reasons[0], /3 个主题/);

  assert.equal(classifyQueryMode("三审三校各自负责检查什么？").mode, "deep");
  assert.equal(classifyQueryMode("异地调档是否需要备案？").mode, "deep");
  assert.equal(classifyQueryMode("请整理一份季度迎检准备清单").mode, "deep");
});

test("Plan 6：嵌套主题词不重复计数", () => {
  const result = classifyQueryMode("专项检查每季度至少检查多少次？");
  assert.equal(result.mode, "fast");
  assert.match(result.reasons[0], /专项检查/);
  assert.doesNotMatch(result.reasons[0], /检查、/);
});

const deepResponse = {
  hits: [
    {
      relative_path: "知识库/主题/专项检查.md",
      file_name: "专项检查.md",
      title: "专项检查",
      wiki_type: "topic",
      role: "hit",
      content: "季度检查不得少于 7 次。",
      chars: 12,
      truncated: false,
    },
    {
      relative_path: "知识库/主题/材料归档.md",
      file_name: "材料归档.md",
      title: "材料归档",
      wiki_type: "topic",
      role: "adjacent",
      content: "保存期限 11 年。",
      chars: 9,
      truncated: false,
    },
  ],
  adjacency: [
    { from_path: "知识库/主题/专项检查.md", to_path: "知识库/主题/材料归档.md", kind: "outlink" },
  ],
  sources_trace: [
    {
      source_id: "src-3fa9c1d02b7e",
      wiki_path: "知识库/主题/专项检查.md",
      raw_path: "raw/制度汇编-2025.md",
      status: "resolved",
      excerpt: "第 12 条 季度检查不得少于 7 次。",
      excerpted: false,
      matched_terms: ["专项检查"],
    },
  ],
  gaps: ["关键词「跨省」在命中页正文中未出现"],
  budget_used: 900,
  budget_cap: 16000,
};

test("Plan 6：深度上下文包含邻接页、Source 回溯与缺口", () => {
  const context = buildDeepKnowledgeContext(deepResponse);
  assert.match(context, /材料归档/);
  assert.match(context, /邻接关系/);
  assert.match(context, /raw\/制度汇编-2025\.md/);
  assert.match(context, /季度检查不得少于 7 次/);
  assert.match(context, /检索缺口/);
  assert.match(context, /跨省/);
  assert.ok(context.length <= 16000);
});

test("Plan 6：引用记录 Wiki 页与 raw 回溯来源", () => {
  const citations = citationsFromDeep(deepResponse);
  assert.equal(citations.length, 3);
  assert.deepEqual(citations[0].kind, "wiki");
  assert.deepEqual(citations[0].role, "hit");
  assert.equal(citations[2].kind, "source");
  assert.equal(citations[2].source_id, "src-3fa9c1d02b7e");
  assert.equal(citations[2].relative_path, "raw/制度汇编-2025.md");
});

test("Plan 6：知识上下文入口在 deep 响应下切换组装器", () => {
  const result = knowledgeContextFor(null, [], deepResponse);
  assert.match(result.context, /原始资料回溯/);
  assert.equal(result.citations[2].kind, "source");
});

test("Plan 6：HomeChat 一行提示说明档位与缺口", () => {
  const notice = knowledgeTierNoticeText(
    { mode: "deep", reasons: ["命中 2 个主题：专项检查、材料归档"] },
    3,
    ["关键词「跨省」在命中页正文中未出现"],
    1,
  );
  assert.match(notice, /深度档/);
  assert.match(notice, /raw 回溯 1 段/);
  assert.match(notice, /缺口 1 项/);
  assert.equal(notice.split("\n").length, 1);
});
