/** 空正文 succeeded 兜底分支回归：按钮可见、回调复用与边界安全。 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { renderToStaticMarkup } from "react-dom/server";

let server;
let HomeChatMessages;

const desktopRoot = fileURLToPath(new URL("../..", import.meta.url));

before(async () => {
  server = await createServer({
    root: desktopRoot,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  ({ HomeChatMessages } = await server.ssrLoadModule("/src/shell/HomeChatMessages.tsx"));
});

after(async () => {
  await server?.close();
});

function makeProps(messageOverrides = {}, propOverrides = {}) {
  const calls = { retryQuery: [], resend: [] };
  const message = {
    id: "assistant-1",
    role: "assistant",
    text: "",
    state: "succeeded",
    taskId: "task-1",
    sentText: "帮我总结一下",
    ...messageOverrides,
  };
  const props = {
    questions: {},
    cancelRequested: false,
    onBranchNewThread: null,
    onNavigate: () => {},
    cancel: () => {},
    searchQuery: "",
    messages: [message],
    busy: false,
    activeTaskId: null,
    setSendNote: () => {},
    tipNote: null,
    elapsed: 0,
    artifactRoot: null,
    approvals: {},
    approvalBusy: null,
    questionCancelRequested: {},
    branchBusy: false,
    ttfb: {},
    pendingApprovals: {},
    atBottom: true,
    activeTurnId: null,
    effectiveEngineSessionId: null,
    streamedTasksRef: { current: new Set() },
    scrollRef: { current: null },
    turnAnchors: { current: {} },
    respondApproval: () => {},
    respondQuestion: () => {},
    scrollToLatest: () => {},
    retryQuery: (taskId) => calls.retryQuery.push(taskId),
    resend: (text) => calls.resend.push(text),
    copyText: () => {},
    speakText: () => {},
    branchToNewThread: () => {},
    cancelTaskFromQuestion: () => {},
    modelInitial: "D",
    empty: false,
    turns: [{ m: message, answer: undefined, answerTaskId: null }],
    jumpToTurn: () => {},
    ...propOverrides,
  };
  return { message, props, calls };
}

function collectElements(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (node.type !== undefined && node.props !== undefined) out.push(node);
  if (node.props?.children !== undefined) collectElements(node.props.children, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props) return textOf(node.props.children);
  return "";
}

function renderMessage(messageOverrides = {}, propOverrides = {}) {
  const { message, props, calls } = makeProps(messageOverrides, propOverrides);
  const tree = HomeChatMessages(props);
  const html = renderToStaticMarkup(tree);
  const buttons = collectElements(tree)
    .filter((el) => el.type === "button")
    .map((el) => ({
      label: textOf(el.props.children),
      type: el.props.type,
      disabled: Boolean(el.props.disabled),
      title: el.props.title ?? "",
      testId: el.props["data-testid"] ?? "",
      click: () => el.props.onClick?.({ preventDefault() {}, stopPropagation() {} }),
    }));
  return { message, props, calls, tree, html, buttons };
}

test("succeeded 且正文为空时展示两个操作按钮，点击分别调用 retryQuery 与 resend", () => {
  const { html, buttons, calls } = renderMessage();
  const retry = buttons.find((button) => button.label === "重新查询");
  const regenerate = buttons.find((button) => button.label === "重新生成");

  assert.ok(retry, "应渲染重新查询按钮");
  assert.ok(regenerate, "应渲染重新生成按钮");
  assert.equal(retry.type, "button");
  assert.equal(regenerate.type, "button");
  assert.equal(retry.disabled, false);
  assert.equal(regenerate.disabled, false);
  assert.equal(buttons.filter((button) => button.label === "重新查询").length, 1);
  assert.equal(buttons.filter((button) => button.label === "重新生成").length, 1);

  assert.match(html, /本轮已完成，但未返回正文。/);
  assert.match(html, /可点下方「重新查询」读取已有结果，或「重新生成」重新提交这条提问。/);
  assert.match(html, /data-testid="chat-empty-retry-query"/);
  assert.match(html, /data-testid="chat-empty-regenerate"/);

  retry.click();
  regenerate.click();
  assert.deepEqual(calls.retryQuery, ["task-1"]);
  assert.deepEqual(calls.resend, ["帮我总结一下"]);
});

test("缺少 sentText 时重新生成禁用且不触发 resend", () => {
  for (const sentText of [undefined, null, ""]) {
    const { html, buttons, calls } = renderMessage({ sentText });
    const retry = buttons.find((button) => button.label === "重新查询");
    const regenerate = buttons.find((button) => button.label === "重新生成");

    assert.ok(retry, `sentText=${JSON.stringify(sentText)} 时仍可重新查询`);
    assert.ok(regenerate, "重新生成按钮保留为禁用态，说明不可用原因");
    assert.equal(retry.disabled, false);
    assert.equal(regenerate.disabled, true);
    assert.match(regenerate.title, /没有留下用户原文/);
    assert.match(html, /可点下方「重新查询」读取已有结果。/);
    assert.doesNotMatch(html, /可点下方「重新查询」读取已有结果，或「重新生成」/);

    regenerate.click();
    assert.deepEqual(calls.resend, []);
    retry.click();
    assert.deepEqual(calls.retryQuery, ["task-1"]);
  }
});

test("busy 状态下两个按钮禁用，直接调用点击处理器也不会触发回调", () => {
  const { html, buttons, calls } = renderMessage({}, { busy: true });
  const retry = buttons.find((button) => button.label === "重新查询");
  const regenerate = buttons.find((button) => button.label === "重新生成");

  assert.ok(retry);
  assert.ok(regenerate);
  assert.equal(retry.disabled, true);
  assert.equal(regenerate.disabled, true);
  assert.match(retry.title, /还有任务在生成中/);
  assert.match(regenerate.title, /还有任务在生成中/);
  assert.match(html, /本轮已完成，但未返回正文。当前还有任务在进行中，结束后可再重试。/);
  assert.equal((html.match(/disabled=""/g) ?? []).length >= 2, true);

  retry.click();
  regenerate.click();
  assert.deepEqual(calls.retryQuery, []);
  assert.deepEqual(calls.resend, []);
});

test("缺少 taskId 时不渲染重新查询，仅保留可用的重新生成", () => {
  const { html, buttons, calls } = renderMessage({ taskId: undefined });

  assert.equal(buttons.filter((button) => button.label === "重新查询").length, 0);
  const regenerate = buttons.find((button) => button.label === "重新生成");
  assert.ok(regenerate);
  assert.equal(regenerate.disabled, false);
  assert.match(html, /本轮已完成，但未返回正文。可点下方「重新生成」重新提交这条提问。/);
  assert.doesNotMatch(html, /重新查询/);

  regenerate.click();
  assert.deepEqual(calls.resend, ["帮我总结一下"]);
  assert.deepEqual(calls.retryQuery, []);
});

test("taskId 与 sentText 都缺失时没有可用操作，文案如实说明", () => {
  const { html, buttons, calls } = renderMessage({ taskId: undefined, sentText: undefined });
  const regenerate = buttons.find((button) => button.label === "重新生成");

  assert.equal(buttons.filter((button) => button.label === "重新查询").length, 0);
  assert.ok(regenerate);
  assert.equal(regenerate.disabled, true);
  assert.match(html, /本轮已完成，但未返回正文。当前没有可用的重试操作。/);
  assert.doesNotMatch(html, /可点下方/);

  regenerate.click();
  assert.deepEqual(calls.resend, []);
});

test("空正文 succeeded 带 notice 时只在兜底区域渲染一套按钮，不重复重新查询", () => {
  const { html, buttons, calls } = renderMessage({
    notice: "任务已结束，但结果读取失败，请重试。",
    retryable: true,
  });
  const retryButtons = buttons.filter((button) => button.label === "重新查询");
  const regenerateButtons = buttons.filter((button) => button.label === "重新生成");

  assert.equal(retryButtons.length, 1);
  assert.equal(regenerateButtons.length, 1);
  assert.equal(buttons.length, 2);
  assert.match(html, /任务已结束，但结果读取失败，请重试。/);
  assert.equal((html.match(/data-testid="chat-empty-retry-query"/g) ?? []).length, 1);

  retryButtons[0].click();
  assert.deepEqual(calls.retryQuery, ["task-1"]);
});

test("error 分支保持优先，notice 的重新查询入口不受兜底去重影响", () => {
  const { html, buttons, calls } = renderMessage({
    error: "任务执行失败。",
    notice: "结果读取失败，可重新查询。",
    retryable: true,
  });

  assert.match(html, /任务执行失败。/);
  assert.doesNotMatch(html, /data-testid="empty-reply-fallback"/);
  assert.equal(buttons.filter((button) => button.testId === "chat-empty-retry-query").length, 0);
  const noticeRetry = buttons.filter((button) => button.label === "重新查询");
  assert.equal(noticeRetry.length, 1);
  assert.doesNotMatch(noticeRetry[0].title, /重新读取这个任务/);

  noticeRetry[0].click();
  assert.deepEqual(calls.retryQuery, ["task-1"]);
});

test("正常有正文的 succeeded 消息仍走原渲染与原有 tips 分支", () => {
  const { html, buttons } = renderMessage({ text: "这是正常回复正文。" });

  assert.match(html, /这是正常回复正文。/);
  assert.match(html, /data-testid="assistant-message-tips"/);
  assert.doesNotMatch(html, /data-testid="empty-reply-fallback"/);
  assert.doesNotMatch(html, /data-testid="chat-empty-retry-query"/);
  assert.doesNotMatch(html, /data-testid="chat-empty-regenerate"/);
  assert.doesNotMatch(html, /本轮已完成，但未返回正文。/);
  assert.equal(buttons.filter((button) => button.testId.startsWith("chat-empty-")).length, 0);
});
