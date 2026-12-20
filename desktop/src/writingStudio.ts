// 写作场景的存活派生口径：状态与类型标签、90 天回顾判定与更新时间展示。
//
// 这里只有纯函数：不读文件、不调模型、不写任何存储。

import type { OfflineArtifactEntry } from "./types";

type WritingStatus = "draft" | "finished" | "published";
type WritingType = "insight" | "ai" | "blog" | "website" | "uncategorized";

/** 成果超过这么多天没修改，就进入「该回看」提醒（OD-ARCH-094 R3）。 */
const STALE_DAYS = 90;
const STALE_SECONDS = STALE_DAYS * 24 * 60 * 60;

const STATUS_ALIASES: Record<string, WritingStatus> = {
  draft: "draft",
  草稿: "draft",
  published: "published",
  已发布: "published",
  finished: "finished",
  成文: "finished",
};

const TYPE_ALIASES: Record<string, WritingType> = {
  insight: "insight",
  学习心得: "insight",
  ai: "ai",
  ai知识: "ai",
  "ai-knowledge": "ai",
  blog: "blog",
  博客: "blog",
  website: "website",
  网站内容: "website",
  uncategorized: "uncategorized",
  未分类: "uncategorized",
};

/** 状态归一：缺省与无法识别的值都落到「成文」，不报错、不丢条目。 */
function writingStatus(value: string | null | undefined): WritingStatus {
  const key = (value ?? "").trim().toLowerCase();
  return STATUS_ALIASES[key] ?? "finished";
}

/** 内容类型归一：未知值落到「未分类」。 */
function writingType(value: string | null | undefined): WritingType {
  const key = (value ?? "").trim().toLowerCase();
  return TYPE_ALIASES[key] ?? "uncategorized";
}

const TYPE_LABELS: Record<WritingType, string> = {
  insight: "学习心得",
  ai: "AI 知识",
  blog: "blog",
  website: "网站内容",
  uncategorized: "未分类",
};

export function typeLabel(value: string | null | undefined): string {
  return TYPE_LABELS[writingType(value)];
}

/** 只算真正的文件行；目录行只用于层级展示，不能计入任何计数。 */
function writingFiles(items: OfflineArtifactEntry[]): OfflineArtifactEntry[] {
  return items.filter((i) => !i.is_dir);
}

/**
 * 90 天未动：只有成文 / 已发布才算回顾提醒。草稿本来就在等继续写，不该被催。
 * 修改时间缺失（0）不判定，避免把「不知道」说成「很久没动」。
 */
function isStale(
  entry: OfflineArtifactEntry,
  nowSeconds: number,
  staleSeconds: number = STALE_SECONDS,
): boolean {
  const status = writingStatus(entry.status);
  if (status === "draft") return false;
  if (!Number.isFinite(entry.modified_at) || entry.modified_at <= 0) return false;
  return nowSeconds - entry.modified_at > staleSeconds;
}

export function staleFiles(
  items: OfflineArtifactEntry[],
  nowSeconds: number,
  staleSeconds: number = STALE_SECONDS,
): OfflineArtifactEntry[] {
  return writingFiles(items).filter((f) => isStale(f, nowSeconds, staleSeconds));
}

/** 把一个 Unix 秒格式化成「刚刚 / 3 小时前 / 6 天前」；取不到就「—」。 */
export function relativeUpdated(seconds: number | null, nowSeconds: number): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "—";
  const diff = Math.max(0, nowSeconds - seconds);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 24 * 3600) return `${Math.floor(diff / 3600)} 小时前`;
  const days = Math.floor(diff / (24 * 3600));
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

/** 列表卡上的短日期：2026-10-20；取不到就「—」。 */
export function shortDate(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
