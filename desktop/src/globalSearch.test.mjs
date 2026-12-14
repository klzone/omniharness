import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compactSnippet,
  highlightParts,
  vaultHitSource,
  vaultHitTitle,
} from "./globalSearch.ts";

const hit = (relative_path, file_name) => ({
  relative_path,
  file_name,
  bytes: 1,
  sha256: "0",
  match_areas: [],
  tags: [],
  wiki_type: "",
  property_count: 0,
  warning_count: 0,
  snippet: null,
  snippet_line: null,
  keyword_hits: 1,
});

test("库命中按目录分来源标签", () => {
  assert.equal(vaultHitSource("知识库/概念/全面从严治党.md"), "知识卡");
  assert.equal(vaultHitSource("知识库/原文/公报.md"), "原文");
  assert.equal(vaultHitSource("inbox/待整理.md"), "收件箱");
  assert.equal(vaultHitSource("raw/来源.md"), "原始资料");
  assert.equal(vaultHitSource("governance/审核.md"), "治理");
  assert.equal(vaultHitSource("随手记.md"), "库文档");
  assert.equal(vaultHitSource("知识库\\概念\\Windows路径.md"), "知识卡");
});

test("标题去扩展名，文件名优先于路径", () => {
  assert.equal(vaultHitTitle(hit("知识库/概念/标题.md", "标题.md")), "标题");
  assert.equal(vaultHitTitle(hit("raw/来源.txt", "来源.txt")), "来源");
  assert.equal(vaultHitTitle(hit("raw/无扩展", "无扩展")), "无扩展");
  assert.equal(vaultHitTitle(hit("raw/", "")), "未命名");
});

test("摘要压成单段并按上限截断", () => {
  assert.equal(compactSnippet("  第一行\n\n第二行  "), "第一行 第二行");
  assert.equal(compactSnippet("一二三四五", 4), "一二三…");
  assert.equal(compactSnippet(null), "");
});

test("高亮切分大小写不敏感且支持多处命中", () => {
  assert.deepEqual(highlightParts("Alpha beta ALPHA", "alpha"), [
    { text: "Alpha", match: true },
    { text: " beta ", match: false },
    { text: "ALPHA", match: true },
  ]);
  assert.deepEqual(highlightParts("没有命中", "知识"), [
    { text: "没有命中", match: false },
  ]);
  assert.deepEqual(highlightParts("", "知识"), []);
});
