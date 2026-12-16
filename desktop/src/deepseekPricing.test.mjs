import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deepseekPricingForModel,
  deepseekTimeStatus,
  formatCountdown,
  isOfficialDeepSeek,
  isPeakAt,
} from "./deepseekPricing.ts";

// 所有时间都按北京时间描述，再换成 UTC 实例。
const bj = (value) => new Date(value + "+08:00");

test("工作日忙时边界", () => {
  assert.equal(isPeakAt(bj("2026-12-16T08:59:00")), false);
  assert.equal(isPeakAt(bj("2026-12-16T09:00:00")), true);
  assert.equal(isPeakAt(bj("2026-12-16T11:59:00")), true);
  assert.equal(isPeakAt(bj("2026-12-16T12:00:00")), false);
  assert.equal(isPeakAt(bj("2026-12-16T13:59:00")), false);
  assert.equal(isPeakAt(bj("2026-12-16T14:00:00")), true);
  assert.equal(isPeakAt(bj("2026-12-16T17:59:00")), true);
  assert.equal(isPeakAt(bj("2026-12-16T18:00:00")), false);
});

test("周末与法定节假日全天闲时", () => {
  assert.equal(isPeakAt(bj("2026-12-19T10:00:00")), false); // 周六
  assert.equal(isPeakAt(bj("2026-10-01T10:00:00")), false); // 国庆
  assert.equal(isPeakAt(bj("2027-02-08T10:00:00")), false); // 2027 春节
  assert.equal(isPeakAt(bj("2027-06-09T10:00:00")), false); // 2027 端午
});

test("倒计时到下个时段", () => {
  const beforePeak = deepseekTimeStatus(bj("2026-12-16T08:00:00"));
  assert.equal(beforePeak.period, "offpeak");
  assert.equal(beforePeak.minutesUntilChange, 60);
  const beforeLunch = deepseekTimeStatus(bj("2026-12-16T11:00:00"));
  assert.equal(beforeLunch.period, "peak");
  assert.equal(beforeLunch.minutesUntilChange, 60);
  assert.equal(formatCountdown(60), "1 小时");
  assert.equal(formatCountdown(80), "1 小时 20 分");
  assert.equal(formatCountdown(20), "20 分钟");
});

test("官方与第三方通道区分", () => {
  assert.equal(isOfficialDeepSeek({ provider: "deepseek", model: "deepseek-v4.1-flash" }), true);
  assert.equal(
    isOfficialDeepSeek({ provider: "custom", model: "deepseek-v4.1-flash", endpointHost: "api.deepseek.com" }),
    true,
  );
  assert.equal(
    isOfficialDeepSeek({ provider: "volcengine", model: "deepseek-v4.1-flash", endpointHost: "ark.cn-beijing.volces.com" }),
    false,
  );
  const channel = deepseekPricingForModel(
    { provider: "volcengine", model: "deepseek-v4.1-flash", endpointHost: "ark.cn-beijing.volces.com" },
    bj("2026-12-16T10:00:00"),
  );
  assert.equal(channel?.kind, "channel");
  const official = deepseekPricingForModel(
    { provider: "deepseek", model: "deepseek-v4.1-flash", endpointHost: "api.deepseek.com" },
    bj("2026-12-16T10:00:00"),
  );
  assert.equal(official?.kind, "official");
  assert.equal(official?.period, "peak");
  assert.equal(
    deepseekPricingForModel({ provider: "deepseek", model: "glm-5.3-flash" }, new Date()),
    null,
  );
});
