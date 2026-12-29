import type { TaskState } from "../types";
import { useEffect, useMemo, useState } from "react";
import { shell } from "../api";
import { Icon } from "../components/Icon";
import { MarkdownText } from "./MarkdownText";
import { artifactLinksInText, type ArtifactLink } from "./artifactLinks";
import {
  formatTimelineTime,
  timelineStatusLabel,
  visibleTimelineEntries,
  type TimelineEntry,
} from "./timelineModel";
import { verdictDisplayText } from "../workRecordVerdict";
import { workIntentDisplayText } from "../workIntentDecision";
import type { RecordReview } from "../recordReview";
import type { AdmissionFacts } from "../types";

/** 单条时间线：类型词、标题、展开箭头；展开后才出现状态历史或思考原文。 */
export const STATE_LABEL: Record<TaskState, string> = {
    queued: "排队中",
    starting: "启动中",
    running: "生成中",
    cancelling: "取消中",
    succeeded: "已完成",
    failed: "已失败",
    cancelled: "已取消",
    interrupted: "已中断",
    unknown: "状态未知",
};


export function TimelineEntryRow({
  entry,
}: {
  entry: TimelineEntry & { kind: "tool" | "thought" };
}) {
  const [expanded, setExpanded] = useState(false);
  const isTool = entry.kind === "tool";
  const kindLabel = isTool ? "命令" : "思考";
  const title = (entry.title ?? "").trim() || (isTool ? "未知工具" : "思考过程");
  const statusHistory = entry.statusHistory ?? [];
  return (
    <div className="od-timeline-item" data-testid={"timeline-entry-" + entry.kind}>
      <button
        type="button"
        className="od-timeline-row"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="od-timeline-glyph" aria-hidden="true">
          {isTool ? ">_" : "@@"}
        </span>
        <span className="od-timeline-kind">{kindLabel}</span>
        <span className="od-timeline-title">{title}</span>
        <Icon
          name="chevron-down"
          className={"od-timeline-chevron" + (expanded ? " is-open" : "")}
        />
      </button>
      {expanded ? (
        <div className="od-timeline-detail">
          {isTool ? (
            <div className="od-timeline-history" data-testid="timeline-status-history">
              {statusHistory.map((change, index) => (
                <div key={index} className="od-timeline-history-row">
                  <span className="od-timeline-history-status">
                    {timelineStatusLabel(change.status)}
                  </span>
                  <span className="od-timeline-history-time">
                    {formatTimelineTime(change.at)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="od-timeline-thought">{entry.text ?? ""}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * OD-UI-711 / OD-UI-712：思考与命令各自成组。
 * 收起时每组只显示最新一条，点箭头才展开该组全部条目；正文始终在最前。
 */
export function TimelineGroup({
  kind,
  entries,
}: {
  kind: "tool" | "thought";
  entries: Array<TimelineEntry & { kind: "tool" | "thought" }>;
}) {
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  const isTool = kind === "tool";
  const latest = entries[entries.length - 1];
  const latestText = isTool
    ? (latest.title ?? "").trim() || "未知工具"
    : (latest.text ?? "").replace(/\s+/g, " ").trim() || "思考过程";
  const latestStatus = isTool ? (latest.status ?? "").trim() : "";
  return (
    <div className="od-timeline-group" data-testid={"timeline-group-" + kind}>
      <button
        type="button"
        className="od-timeline-row"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="od-timeline-glyph" aria-hidden="true">
          {isTool ? ">_" : "@@"}
        </span>
        <span className="od-timeline-kind">{isTool ? "命令" : "思考"}</span>
        <span className="od-timeline-title">{latestText}</span>
        {latestStatus ? <span className="od-timeline-status">{latestStatus}</span> : null}
        {entries.length > 1 ? (
          <span className="od-timeline-tally">{entries.length}</span>
        ) : null}
        <Icon
          name="chevron-down"
          className={"od-timeline-chevron" + (open ? " is-open" : "")}
        />
      </button>
      {open ? (
        isTool ? (
          <div className="od-timeline-group-body" data-testid="timeline-group-entries">
            {entries.map((entry, index) => (
              <TimelineEntryRow key={(entry.seq ?? entry.kind) + "-" + index} entry={entry} />
            ))}
          </div>
        ) : (
          <div className="od-timeline-group-body is-thought" data-testid="timeline-group-entries">
            {entries.map((entry, index) => (
              <p key={(entry.seq ?? entry.kind) + "-" + index} className="od-timeline-thought">
                {entry.text ?? ""}
              </p>
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}

/**
 * OD-UI-711：助手消息正文前的执行时间线。
 * 思考与命令分两组；收起时各显示最新一条，展开后回看全部条目。
 */
export function TimelineView({ timeline: rawTimeline }: { timeline?: TimelineEntry[] | null }) {
  const timeline = Array.isArray(rawTimeline) ? rawTimeline : [];
  const visible = visibleTimelineEntries(timeline);
  if (visible.length === 0) return null;
  const thoughts = visible.filter((entry) => entry.kind === "thought");
  const tools = visible.filter((entry) => entry.kind === "tool");
  return (
    <div className="od-timeline" data-testid="activity-timeline">
      <TimelineGroup kind="thought" entries={thoughts} />
      <TimelineGroup kind="tool" entries={tools} />
    </div>
  );
}

export function enabledCategories(facts: AdmissionFacts): string[] {
  const p = facts.permissions;
  return (["local", "private", "public"] as const).filter((k) => p[k]);
}

/** 逐字呈现时的光标（Markdown 结构外单独渲染，避免被当成正文的一部分）。 */
export function Caret() {
  return <span className="opacity-50 select-none">▍</span>;
}

/**
 * 逐字呈现（本地呈现效果，OD-ARCH-081 起按 Markdown 渲染）。
 *
 * 说明：DSH 的 **ACP 通道**是「助手消息提交后才发块」，**没有** token 级流式
 * （DSH 网页端的逐字效果走的是它自己的 harness 事件流）。这里在界面层做**逐字显现**，
 * 让观感接近网页端；文本本身仍以引擎返回的**最终正文**为准，不改写、不补全。
 *
 * 逐字与 Markdown 并存的做法：只把**已显现的那一段**交给渲染器，尚未显现的部分
 * 不参与解析，因此不会出现「半张表格先画出来再跳一下」的整段重排；光标挂在
 * Markdown 容器外，不参与语法解析。
 */
export function StreamedMarkdown({ text, live }: { text: string; live: boolean }) {
  const [shown, setShown] = useState(live ? 0 : text.length);

  useEffect(() => {
    if (!live) {
      setShown(text.length);
      return;
    }
    if (shown >= text.length) return;
    const step = Math.max(2, Math.ceil(text.length / 80));
    const timer = window.setInterval(() => {
      setShown((n) => Math.min(text.length, n + step));
    }, 16);
    return () => window.clearInterval(timer);
  }, [text, live, shown]);

  return (
    <>
      <MarkdownText text={text.slice(0, shown)} />
      {live && shown < text.length ? <Caret /> : null}
    </>
  );
}

/** OD-UI-713：本轮生成的成果文件；点文件名用系统默认程序打开。 */
export function ArtifactLinks({
  text,
  root,
  sinceMs,
  untilMs,
}: {
  text: string;
  root: string;
  sinceMs?: number | null;
  untilMs?: number | null;
}) {
  const [resolvedRoot, setResolvedRoot] = useState("");
  const effectiveRoot = root || resolvedRoot;
  const textLinks = useMemo(
    () => artifactLinksInText(text, effectiveRoot),
    [text, effectiveRoot],
  );
  const [taskLinks, setTaskLinks] = useState<ArtifactLink[]>([]);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (!sinceMs || !untilMs || untilMs <= sinceMs) {
      setTaskLinks([]);
      return;
    }
    let cancelled = false;
    void shell
      .listGeneratedFiles(sinceMs, untilMs)
      .then((res) => {
        if (cancelled) return;
        const base = ((root || res.root) ?? "").replace(/\/+$/, "");
        if (!root && res.root) setResolvedRoot(res.root);
        if (!base) return;
        setTaskLinks(
          (res.items ?? []).map((item) => ({
            path: base + "/" + item.relative_path,
            name: item.file_name,
          })),
        );
      })
      .catch(() => {
        if (!cancelled) setTaskLinks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [root, sinceMs, untilMs]);
  const links = useMemo(() => {
    const merged = [...textLinks];
    for (const item of taskLinks) {
      if (!merged.some((known) => known.path === item.path)) merged.push(item);
    }
    return merged.slice(0, 8);
  }, [textLinks, taskLinks]);
  if (links.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="artifact-links">
      {links.map((link) => (
        <button
          key={link.path}
          type="button"
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] bg-surface-container text-primary text-[11px] hover:bg-surface-container-high transition-colors"
          title={link.path}
          onClick={() => {
            setNote(null);
            void shell.openLocalFile(link.path).catch((e: unknown) => {
              setNote(String(e instanceof Error ? e.message : e));
            });
          }}
        >
          <Icon name="note" className="w-[12px] h-[12px]" />
          <span className="max-w-[220px] truncate">{link.name}</span>
        </button>
      ))}
      {note ? <span className="text-[10.5px] text-outline">{note}</span> : null}
    </div>
  );
}

/**
 * 助手正文（OD-ARCH-048）。
 *
 * web-api 通道会推真实 `text_delta`，此时文本**原样增量渲染**，不再二次切片，
 * 否则观感上会落后于引擎并且掩盖真实时序。ACP 通道没有 token 级流式
 * （消息提交后才发块），此时保留原有的本地逐字显现作为降级。
 */
export function AssistantText({
  text,
  live,
  streamed,
  highlightQuery,
}: {
  text: string;
  live: boolean;
  streamed: boolean;
  highlightQuery?: string;
}) {
  // OD-ARCH-104：随手记的判定块是给工作台读的，不能出现在对话里。
  // 流式阶段块可能还没写完（没有闭合标签），此时连同半截一起藏掉。
  const shown = workIntentDisplayText(verdictDisplayText(text));
  if (streamed) {
    return (
      <>
        <MarkdownText text={shown} highlightQuery={highlightQuery} />
        {live ? <Caret /> : null}
      </>
    );
  }
  return highlightQuery ? (
    <MarkdownText text={shown} highlightQuery={highlightQuery} />
  ) : (
    <StreamedMarkdown text={shown} live={live} />
  );
}

/** 出站脱敏提示（OD-ARCH-142/182）：只报类别与处数，不含原文。 */
export function maskNoticeFromReceipt(
  masked:
    | {
        id_card?: number;
        phone?: number;
        masker?: { by_type?: Record<string, number> } | null;
      }
    | null
    | undefined,
): string | null {
  if (!masked) return null;
  const parts: string[] = [];
  const labels: Record<string, string> = {
    PERSON: "人名",
    NAME: "人名",
    BRANCH: "机构",
    ORG: "组织",
    CUSTOM: "自定义词",
    EMAIL: "邮箱",
    BANKCARD: "银行卡",
    IDCARD: "身份证号",
    PHONE: "手机号",
    AMOUNT: "金额",
  };
  const idCard = masked.id_card ?? 0;
  const phone = masked.phone ?? 0;
  if (idCard > 0) parts.push("身份证号 " + idCard + " 处");
  if (phone > 0) parts.push("手机号 " + phone + " 处");
  for (const [kind, count] of Object.entries(masked.masker?.by_type ?? {})) {
    if (count <= 0) continue;
    if (kind === "IDCARD" && idCard > 0) continue;
    if (kind === "PHONE" && phone > 0) continue;
    parts.push((labels[kind] ?? kind) + " " + count + " 处");
  }
  return parts.length > 0 ? "已自动脱敏（" + parts.join("、") + "）。" : null;
}

/** 复核结果的展示行（OD-ARCH-176：质量分析与分类同一调用返回）。 */
export function formatRecordReviewLines(review: RecordReview | null): string[] {
  if (!review) return [];
  const lines: string[] = [];
  if (review.errors.length > 0) lines.push("错误提醒：" + review.errors.join("；"));
  if (review.missing.length > 0) lines.push("建议补充：" + review.missing.join("、"));
  if (review.task.suggest && review.task.title) {
    lines.push("发现任务：" + review.task.title + "。要创建任务吗？回复「创建」或「不用」。");
  }
  if (review.question) lines.push(review.question);
  return lines;
}

/**
 * 消息下方的操作条（OD-ARCH-078 S3）：低对比度小按钮，鼠标悬停才显出强调色。
 * 引擎不支持的动作用 disabled + title 说明原因，不假装能点。
 */
export function TipButton({
  icon,
  label,
  title,
  onClick,
  disabled = false,
}: {
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  title?: string;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-hover-hint={title ?? label}
      aria-label={label}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] text-outline hover:text-primary hover:bg-surface-container transition-colors disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-outline"
    >
      <Icon name={icon} className="w-[13px] h-[13px]" />
      <span>{label}</span>
    </button>
  );
}

/** 本轮耗时：从提交到终态（毫秒）。缺任一端就不显示，不估算。 */
export function elapsedText(startedAtMs?: number | null, endedAtMs?: number | null): string | null {
  if (!startedAtMs || !endedAtMs || endedAtMs < startedAtMs) return null;
  const sec = (endedAtMs - startedAtMs) / 1000;
  return sec < 60 ? `本轮 ${sec.toFixed(1)} 秒` : `本轮 ${Math.round(sec)} 秒`;
}

/** 分段计时：毫秒级短耗时显示 ms，长耗时显示秒。 */
export function durationText(ms?: number | null): string | null {
  if (ms === undefined || ms === null || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

