/** KUI-01 Context Bridge 纯函数与 store 单测：node --experimental-strip-types --test */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  contextStorageKey,
  contextToPayload,
  createKnowledgeContextStore,
  memoryKnowledgeContextStorage,
  normalizeContext,
  parseStoredContext,
  serializeContext,
  topicTitleFromPath,
} from "./knowledgeContextStore.ts";

const globalContext = () => ({
  scope: "global",
  topic_paths: [],
  knowledge_paths: [],
  filters: { tags: [], wiki_types: [] },
  locked: false,
});

test("normalizeContext：保留合法的主题范围并去重", () => {
  const state = normalizeContext({
    scope: "topic",
    topic_paths: ["知识库/主题/专项检查.md", " 知识库/主题/专项检查.md ", "知识库/主题/材料归档.md"],
    locked: true,
  });
  assert.equal(state.scope, "topic");
  assert.deepEqual(state.topic_paths, [
    "知识库/主题/专项检查.md",
    "知识库/主题/材料归档.md",
  ]);
  assert.equal(state.locked, true);
});

test("normalizeContext：未知 scope、空路径与空筛选回落 global", () => {
  assert.deepEqual(normalizeContext(null), globalContext());
  assert.deepEqual(normalizeContext({ scope: "everything" }), globalContext());
  assert.deepEqual(normalizeContext({ scope: "topic", topic_paths: [] }), globalContext());
  assert.deepEqual(
    normalizeContext({ scope: "knowledge", knowledge_paths: [] }),
    globalContext(),
  );
  assert.deepEqual(
    normalizeContext({ scope: "filtered", filters: { tags: [], wiki_types: [] } }),
    globalContext(),
  );
});

test("serializeContext：规范化后往返不丢字段", () => {
  const state = normalizeContext({
    scope: "filtered",
    filters: { tags: ["制度", "制度", "流程"], wiki_type: "topic" },
    locked: true,
  });
  assert.deepEqual(parseStoredContext(serializeContext(state)), state);
  assert.deepEqual(parseStoredContext(JSON.stringify(state)), state);
});

test("parseStoredContext：非法 JSON 回落 global", () => {
  assert.deepEqual(parseStoredContext("not json"), globalContext());
  assert.deepEqual(parseStoredContext("null"), globalContext());
  assert.deepEqual(parseStoredContext(""), globalContext());
});

test("topicTitleFromPath：只取文件名，兼容反斜杠与扩展名", () => {
  assert.equal(topicTitleFromPath("知识库/主题/专项检查.md"), "专项检查");
  assert.equal(topicTitleFromPath("知识库\\主题\\材料归档.md"), "材料归档");
});

test("contextToPayload：topic 传主题标题数组", () => {
  const payload = contextToPayload({
    scope: "topic",
    topic_paths: ["知识库/主题/专项检查.md"],
  });
  assert.deepEqual(payload.topic_hints, ["专项检查"]);
  assert.deepEqual(payload.filters, { tags: [], wiki_type: "" });
});

test("contextToPayload：multi 传多个主题标题", () => {
  const payload = contextToPayload({
    scope: "multi",
    topic_paths: [
      "知识库/主题/专项检查.md",
      "知识库/主题/材料归档.md",
    ],
  });
  assert.deepEqual(payload.topic_hints, ["专项检查", "材料归档"]);
});

test("contextToPayload：filtered 只带 tags 与首个 wiki_type", () => {
  const payload = contextToPayload({
    scope: "filtered",
    filters: { tags: ["制度", "流程"], wiki_types: ["topic", "method"] },
  });
  assert.deepEqual(payload.topic_hints, []);
  assert.deepEqual(payload.filters.tags, ["制度", "流程"]);
  assert.equal(payload.filters.wiki_type, "topic");
});

test("contextToPayload：knowledge 降级为所属主题标题", () => {
  const payload = contextToPayload({
    scope: "knowledge",
    knowledge_paths: ["知识库/主题/专项检查.md"],
  });
  assert.deepEqual(payload.topic_hints, ["专项检查"]);
});

test("contextToPayload：global 为空", () => {
  assert.deepEqual(contextToPayload({ scope: "global" }), {
    topic_hints: [],
    filters: { tags: [], wiki_type: "" },
  });
});

test("store：两个 thread key 互不影响", () => {
  const storage = memoryKnowledgeContextStorage();
  const store = createKnowledgeContextStore(storage);

  store.setThread("thread-a");
  store.setContext({
    scope: "topic",
    topic_paths: ["知识库/主题/专项检查.md"],
    locked: true,
  });
  assert.equal(store.getSnapshot().scope, "topic");
  assert.notEqual(storage.getItem(contextStorageKey("thread-a")), null);
  assert.equal(storage.getItem(contextStorageKey("thread-b")), null);

  store.setThread("thread-b");
  assert.deepEqual(store.getSnapshot(), globalContext());
  store.setContext({ scope: "filtered", filters: { tags: ["制度"], wiki_types: [] } });
  assert.equal(store.getSnapshot().scope, "filtered");

  store.setThread("thread-a");
  assert.equal(store.getSnapshot().scope, "topic");
  assert.deepEqual(store.getSnapshot().topic_paths, ["知识库/主题/专项检查.md"]);

  store.clearContextFor("thread-a");
  assert.equal(storage.getItem(contextStorageKey("thread-a")), null);
  assert.notEqual(storage.getItem(contextStorageKey("thread-b")), null);
});

test("store：storage 写入失败仍保留内存范围", () => {
  const broken = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("denied");
    },
    removeItem() {
      throw new Error("denied");
    },
  };
  const store = createKnowledgeContextStore(broken);
  store.setContext({
    scope: "topic",
    topic_paths: ["知识库/主题/专项检查.md"],
  });
  assert.equal(store.getSnapshot().scope, "topic");
  assert.deepEqual(
    contextToPayload(store.getSnapshot()).topic_hints,
    ["专项检查"],
  );
});

test("payload 字段与既有命令封装一致", () => {
  const api = readFileSync(new URL("./api/shell.ts", import.meta.url), "utf8");
  const types = readFileSync(new URL("./types/knowledge.ts", import.meta.url), "utf8");

  // knowledge_deep_query 的形参就是 question + topicHints。
  assert.match(api, /knowledgeDeepQuery\([\s\S]*?question: string,[\s\S]*?topicHints: string\[\]/);
  assert.match(api, /invoke<KnowledgeDeepQueryResponse>\("knowledge_deep_query", \{\s*question,\s*topicHints,/);

  // knowledge_vault_search 的 query 支持 keyword / tags / properties / wiki_type。
  assert.match(
    types,
    /export interface KnowledgeVaultSearchQuery \{[\s\S]*?keyword: string;[\s\S]*?tags: string\[\];[\s\S]*?properties: KnowledgeVaultPropertyFilter\[\];[\s\S]*?wiki_type\?: string;/,
  );
  assert.match(
    api,
    /invoke<KnowledgeVaultSearchResponse>\("knowledge_vault_search", \{\s*query,/,
  );
});
