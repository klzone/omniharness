import test from "node:test";
import assert from "node:assert/strict";
import { stripRecordRefs } from "./displayText.ts";

test("stripRecordRefs: 彻底清理纯编号括号与多编号顿号", () => {
  const raw =
    "对外有广西分行出差交流（#wr-20261207-001、#wr-20261208-002），内有条线集中学习与考试（#wr-20261209-001、#wr-20261210-001），以及智慧纪检平台规划（#wr-20261211-001）。任务侧 2 条均未完成且已逾期（#t-001、#t-002）。";
  assert.equal(
    stripRecordRefs(raw),
    "对外有广西分行出差交流，内有条线集中学习与考试，以及智慧纪检平台规划。任务侧 2 条均未完成且已逾期。",
  );
});

test("stripRecordRefs: 清理带引导词的括号与英文括号", () => {
  assert.equal(
    stripRecordRefs("完成评审（见 #wr-1、#wr-2）并推进方案(#t-3, #t-4)[#wr-5]。"),
    "完成评审并推进方案。",
  );
});

test("stripRecordRefs: 保留括号内非编号文字并清理残留标点", () => {
  assert.equal(
    stripRecordRefs("项目推进（已逾期，#t-001）与汇总（#wr-001、需补充数据）。"),
    "项目推进（已逾期）与汇总（需补充数据）。",
  );
});
