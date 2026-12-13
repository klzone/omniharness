// 习惯整理命令封装（OD-GROW-301 G5）。

import { invoke } from "@tauri-apps/api/core";
import type {
  HabitCandidateDecision,
  HabitCandidateDecisionResult,
  HabitCard,
  HabitListing,
  OpenQuestion,
  PendingReviewItem,
} from "../types";

import type { HabitCuratorReport, HabitQuoteAuditReport } from "./consolidation";
import { normalizeError } from "./shared";

/** 习惯整理命令封装（OD-GROW-301 G5）。 */
function habitInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args).catch((e) => {
    throw new Error(normalizeError(e));
  });
}
export const habits = {
  candidates: () =>
    habitInvoke<HabitListing<HabitCard>>("habit_candidate_list"),
  decide: (decisions: HabitCandidateDecision[]) =>
    habitInvoke<HabitCandidateDecisionResult>("habit_candidate_decide", { decisions }),
  active: () => habitInvoke<HabitListing<HabitCard>>("habit_active_list"),
  updateCard: (id: string, action: "disable" | "archive" | "reuse") =>
    habitInvoke<HabitListing<HabitCard>>("habit_card_update", { id, action }),
  openQuestions: () =>
    habitInvoke<HabitListing<OpenQuestion>>("habit_open_question_list"),
  setOpenQuestionStatus: (id: string, status: "closed" | "dropped") =>
    habitInvoke<HabitListing<OpenQuestion>>("habit_open_question_set_status", { id, status }),
  pendingReviews: () =>
    habitInvoke<HabitListing<PendingReviewItem>>("habit_pending_review_list"),
  decidePendingReview: (id: string, action: "approve" | "exclude") =>
    habitInvoke<HabitListing<PendingReviewItem>>("habit_pending_review_decide", { id, action }),
  appendStatInject: (ids: string[]) =>
    habitInvoke<{ recorded: number }>("habit_stat_inject", { ids }),
  curatorReview: () => habitInvoke<HabitCuratorReport>("habit_curator_review"),
  quoteAudit: (date: string) =>
    habitInvoke<HabitQuoteAuditReport>("habit_quote_audit", { date }),
};

