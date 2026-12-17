import { type ReactNode, useEffect, useRef, useState } from "react";

import type { WritingOutlineConfirmed, WritingSectionState } from "../types";
import { useFollowAnchor, type SelectionAnchor } from "./selectionAnchor";

export type WritingSaveState =
  | { kind: "idle" }
  | { kind: "dirty" }
  | { kind: "saving" }
  | { kind: "saved"; at: number }
  | { kind: "error"; message: string };

export type CanvasSelectionRange = { sectionNo: number; start: number; end: number };

const CN_NUMBERS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

const SELECTION_ACTIONS = ["润色", "精简", "扩写", "查证", "改写"] as const;

function cnNumber(value: number): string {
  if (value < 2) return String(value);
  if (value <= 10) return CN_NUMBERS[value];
  if (value < 20) return "十" + CN_NUMBERS[value - 10];
  const tens = Math.floor(value / 10);
  const ones = value % 10;
  return CN_NUMBERS[Math.min(tens, 10)] + "十" + (ones > 0 ? CN_NUMBERS[ones] : "");
}

function countWords(content: string | null | undefined): number {
  return content ? content.replace(/\s/g, "").length : 0;
}

/** 文本域没有选区矩形 API；按字号、行高与换行估算光标所在行的位置。 */
function caretPoint(element: HTMLTextAreaElement, index: number): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);
  const fontSize = Number.parseFloat(style.fontSize) || 16;
  const lineHeight = Number.parseFloat(style.lineHeight) || fontSize * 1.8;
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  const paddingRight = Number.parseFloat(style.paddingRight) || 0;
  const columns = Math.max(
    1,
    Math.floor((rect.width - paddingLeft - paddingRight) / (fontSize * 1.05)),
  );
  const lines = element.value.slice(0, index).split("\n");
  let line = 0;
  for (let cursor = 0; cursor < lines.length - 1; cursor += 1) {
    line += Math.max(1, Math.ceil(lines[cursor].length / columns));
  }
  const last = lines[lines.length - 1] ?? "";
  line += Math.floor(last.length / columns);
  return {
    x: rect.left + paddingLeft + (last.length % columns) * fontSize * 1.05,
    y: rect.top + paddingTop + (line + 1) * lineHeight - element.scrollTop,
  };
}

export function saveLabel(state: WritingSaveState): string {
  switch (state.kind) {
    case "saved": {
      const date = new Date(state.at);
      if (Number.isNaN(date.getTime())) return "已保存";
      const pad = (value: number) => String(value).padStart(2, "0");
      return `已保存 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    case "dirty":
      return "未保存更改";
    case "saving":
      return "正在保存…";
    case "error":
      return "保存失败";
    default:
      return "已保存";
  }
}

function LockIcon() {
  return (
    <svg className="wd-canvas-lock" viewBox="0 0 12 14" aria-hidden="true" focusable="false">
      <path d="M3.2 6V4.5a2.8 2.8 0 0 1 5.6 0V6" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <rect x="1.6" y="6" width="8.8" height="6.4" rx="1.6" fill="currentColor" opacity="0.34" />
    </svg>
  );
}

function Paragraphs({
  content,
  dimmed,
  sectionNo,
  highlightParagraph,
}: {
  content: string;
  dimmed: boolean;
  sectionNo: number;
  highlightParagraph: number | null;
}) {
  const paragraphs = content
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) {
    return <p className={"wd-canvas-readonly-empty" + (dimmed ? " is-dimmed" : "")}>这一章还没写。</p>;
  }
  return (
    <>
      {paragraphs.map((paragraph, index) => (
        <p
          key={index}
          id={"wd-para-" + String(sectionNo) + "-" + String(index + 1)}
          className={
            "wd-canvas-readonly-para" +
            (dimmed ? " is-dimmed" : "") +
            (highlightParagraph === index + 1 ? " is-highlight" : "")
          }
          data-writing-para={index + 1}
        >
          {paragraph}
        </p>
      ))}
    </>
  );
}

/** 专注模式的段落编辑：每段一个纯文本输入，编辑段 100%，其余 45%。 */
function FocusParagraphEditor({
  content,
  onChange,
  onFlush,
  onTypewriter,
}: {
  content: string;
  onChange: (value: string) => void;
  onFlush: () => void;
  onTypewriter: (element: HTMLTextAreaElement) => void;
}) {
  const [parts, setParts] = useState<string[]>(() =>
    content.length > 0 ? content.split(/\n{2,}/) : [""],
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const firstRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => firstRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  // 版本恢复或外部写入时同步段落，避免下一次编辑用旧内容覆盖新正文。
  useEffect(() => {
    setParts((previous) => {
      if (previous.join("\n\n") === content) return previous;
      return content.length > 0 ? content.split(/\n{2,}/) : [""];
    });
  }, [content]);

  function update(index: number, value: string) {
    const next = parts.map((part, partIndex) => (partIndex === index ? value : part));
    setParts(next);
    onChange(next.join("\n\n"));
  }

  return (
    <div className="wd-canvas-focus-body" data-writing-focus-body="">
      {parts.map((part, index) => (
        <textarea
          key={index}
          ref={index === 0 ? firstRef : undefined}
          className={"wd-canvas-focus-para" + (index === activeIndex ? " is-active" : "")}
          rows={Math.max(2, Math.ceil(part.length / 40) + 1)}
          value={part}
          aria-label={"第 " + (index + 1) + " 段"}
          onFocus={() => setActiveIndex(index)}
          onClick={() => setActiveIndex(index)}
          onKeyUp={(event) => {
            setActiveIndex(index);
            onTypewriter(event.currentTarget);
          }}
          onBlur={onFlush}
          onChange={(event) => update(index, event.target.value)}
        />
      ))}
    </div>
  );
}

export function WritingCanvas({
  title,
  subtitle,
  outline,
  sectionStates,
  draft,
  draftAvailable,
  sectionsLoading,
  readOnly,
  focusMode,
  activeSectionNo,
  saveState,
  conflict,
  onSelectSection,
  onChange,
  onFlush,
  onOpenSection,
  onOpenOutline,
  onReloadDraft,
  onCopyDraft,
  onTypewriter,
  onSelectionAction,
  onSelectionChange,
  onAskAssistant,
  minimal = false,
  reviewMode,
  locateTarget,
}: {
  title: string;
  subtitle: string;
  outline: WritingOutlineConfirmed | null;
  sectionStates: Record<number, WritingSectionState>;
  draft: Record<number, string>;
  draftAvailable: boolean;
  sectionsLoading: boolean;
  readOnly: boolean;
  focusMode: boolean;
  activeSectionNo: number | null;
  saveState: WritingSaveState;
  conflict: boolean;
  onSelectSection: (sectionNo: number) => void;
  onChange: (sectionNo: number, value: string) => void;
  onFlush: () => void;
  onOpenSection: (sectionNo: number) => void;
  onOpenOutline: () => void;
  onReloadDraft: () => void;
  onCopyDraft: () => void;
  onTypewriter: (element: HTMLTextAreaElement) => void;
  onSelectionAction: (
    sectionNo: number,
    start: number,
    end: number,
    text: string,
    action: (typeof SELECTION_ACTIONS)[number],
    anchor: SelectionAnchor,
  ) => void;
  onSelectionChange: (text: string | null, range?: CanvasSelectionRange) => void;
  /** 把选中片段挂到右栏搭档的引用上下文并聚焦输入框。 */
  onAskAssistant?: (text: string, range: CanvasSelectionRange) => void;
  /** 轻写作模式：隐藏已确认版本、锁图标等工程状态。 */
  minimal?: boolean;
  reviewMode: boolean;
  locateTarget: { sectionNo: number; paragraphNo: number; tick: number } | null;
}) {
  const [toolbar, setToolbar] = useState<{
    sectionNo: number;
    start: number;
    end: number;
    text: string;
    anchor: SelectionAnchor;
  } | null>(null);
  const [highlight, setHighlight] = useState<{ sectionNo: number; paragraphNo: number } | null>(null);
  const toolbarPoint = useFollowAnchor(toolbar?.anchor ?? null);

  useEffect(() => {
    if (!locateTarget) return;
    const { sectionNo, paragraphNo } = locateTarget;
    const sectionEl = document.getElementById("wd-section-" + String(sectionNo));
    if (readOnly || focusMode) {
      const target =
        paragraphNo > 0
          ? document.getElementById("wd-para-" + String(sectionNo) + "-" + String(paragraphNo))
          : null;
      (target ?? sectionEl)?.scrollIntoView({ block: "center", behavior: "smooth" });
      if (target && readOnly) setHighlight({ sectionNo, paragraphNo });
      const timer = window.setTimeout(() => setHighlight(null), 2600);
      return () => window.clearTimeout(timer);
    }
    const textarea = document.querySelector<HTMLTextAreaElement>(
      '[data-writing-canvas-input="' + String(sectionNo) + '"]',
    );
    if (!textarea) {
      sectionEl?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    const content = Object.prototype.hasOwnProperty.call(draft, sectionNo)
      ? draft[sectionNo]
      : sectionStates[sectionNo]?.content ?? "";
    const parts = content.split(/(\n{2,})/);
    let offset = 0;
    let paragraphIndex = 0;
    let selectionStart = 0;
    let selectionEnd = 0;
    for (const part of parts) {
      if (/^\n{2,}$/.test(part)) {
        offset += part.length;
        continue;
      }
      if (paragraphIndex === Math.max(0, paragraphNo - 1)) {
        selectionStart = offset;
        selectionEnd = offset + part.length;
        break;
      }
      paragraphIndex += 1;
      offset += part.length;
    }
    textarea.focus();
    textarea.setSelectionRange(selectionStart, selectionEnd);
    textarea.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [locateTarget]);

  function considerSelection(element: HTMLTextAreaElement, point?: { x: number; y: number }) {
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? 0;
    if (end <= start) {
      if (toolbar) setToolbar(null);
      onSelectionChange(null);
      return;
    }
    const text = element.value.slice(start, end);
    if (!text.trim() || text.length > 3000) {
      if (toolbar) setToolbar(null);
      onSelectionChange(null);
      return;
    }
    const rect = element.getBoundingClientRect();
    const caret =
      point ??
      caretPoint(element, element.selectionDirection === "backward" ? start : end);
    const localX = Math.min(Math.max(caret.x - rect.left, 0), rect.width);
    const localY = Math.max(caret.y - rect.top, 0);
    setToolbar({
      sectionNo: Number(element.dataset.writingCanvasInput),
      start,
      end,
      text,
      anchor: {
        element,
        offsetX: localX,
        offsetY: localY,
        elementScrollTop: element.scrollTop,
      },
    });
    onSelectionChange(text, {
      sectionNo: Number(element.dataset.writingCanvasInput),
      start,
      end,
    });
  }

  function clearSelectionToolbar() {
    if (toolbar) setToolbar(null);
    onSelectionChange(null);
  }

  const contentOf = (sectionNo: number): string => {
    if (Object.prototype.hasOwnProperty.call(draft, sectionNo)) return draft[sectionNo];
    return sectionStates[sectionNo]?.content ?? "";
  };

  if (!outline) {
    return (
      <div
        className="wd-canvas-main-inner"
        data-writing-canvas=""
        data-writing-review-mode={reviewMode ? "" : undefined}
      >
        <section className={"wd-canvas-paper" + (minimal ? " is-minimal" : "")} data-writing-paper="">
          {minimal ? null : (
            <>
              <h1>{title}</h1>
              <div className="sub">{subtitle}</div>
              <div className="rule" />
            </>
          )}
          <div className="wd-canvas-empty">
            <h2>这份稿件还没有结构化</h2>
            <p>
              正文画布按已确认的大纲分章。先拟出章节结构，确认后即可在这里连续写作。
            </p>
            <button type="button" className="wr-primary-button" onClick={onOpenOutline}>
              拟大纲
            </button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div
      className="wd-canvas-main-inner"
      data-writing-canvas=""
      data-writing-review-mode={reviewMode ? "" : undefined}
    >
      {conflict ? (
        <div className="wd-canvas-conflict" role="alert" data-writing-draft-conflict="">
          <span className="min-w-0 flex-1">
            草稿版本已在别处更新。当前输入没有覆盖远端内容，请选择重新载入或先复制草稿内容。
          </span>
          <button type="button" className="wr-ghost-button" onClick={onReloadDraft}>
            重新载入
          </button>
          <button type="button" className="wr-ghost-button" onClick={onCopyDraft}>
            复制草稿内容
          </button>
        </div>
      ) : null}
      <section className={"wd-canvas-paper" + (minimal ? " is-minimal" : "")} data-writing-paper="">
        {minimal ? null : (
          <>
            <h1>{title}</h1>
            <div className="sub">{subtitle}</div>
            <div className="rule" />
          </>
        )}
        {sectionsLoading ? (
          <p className="wd-canvas-loading">正在读取正文…</p>
        ) : null}
        {outline.outline.sections.map((section) => {
          const state = sectionStates[section.no];
          const content = contentOf(section.no);
          const active = section.no === activeSectionNo;
          return (
            <section
              key={section.no}
              id={"wd-section-" + String(section.no)}
              className={
                "wd-canvas-section " +
                (state?.confirmed ? "is-confirmed " : "") +
                (active ? "is-active " : "") +
                (focusMode && !active ? "is-dimmed" : "")
              }
              data-writing-canvas-section={section.no}
            >
              <div className="wd-canvas-section-head">
                <h2>
                  {cnNumber(section.no)}、{section.heading}
                </h2>
                <span className="wd-canvas-section-meta">
                  {minimal ? null : <LockIcon />}
                  {active ? <span className="wd-canvas-active-dot" title="当前章节" /> : null}
                  {countWords(content)} 字
                </span>
              </div>
              {focusMode ? (
                active ? (
                  <FocusParagraphEditor
                    key={section.no}
                    content={content}
                    onChange={(value) => onChange(section.no, value)}
                    onFlush={onFlush}
                    onTypewriter={onTypewriter}
                  />
                ) : (
                  <Paragraphs content={content} dimmed sectionNo={section.no} highlightParagraph={null} />
                )
              ) : readOnly ? (
                <Paragraphs
                  content={content}
                  dimmed={false}
                  sectionNo={section.no}
                  highlightParagraph={
                    highlight?.sectionNo === section.no ? highlight.paragraphNo : null
                  }
                />
              ) : (
                <textarea
                  className="wd-canvas-section-input"
                  data-writing-canvas-input={section.no}
                  value={content}
                  rows={Math.min(
                    48,
                    Math.max(
                      8,
                      content
                        .split("\n")
                        .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 38)), 0),
                    ),
                  )}
                  placeholder={draftAvailable ? "从这里开始写。空行分段。" : "草稿层不可用，请升级宿主后编辑。"}
                  aria-label={"第 " + section.no + " 章正文"}
                  onFocus={() => onSelectSection(section.no)}
                  onBlur={() => {
                    onFlush();
                    clearSelectionToolbar();
                  }}
                  onMouseUp={(event) => {
                    onSelectSection(section.no);
                    considerSelection(event.currentTarget, {
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                  onKeyUp={(event) => {
                    onSelectSection(section.no);
                    onTypewriter(event.currentTarget);
                    considerSelection(event.currentTarget);
                  }}
                  onChange={(event) => {
                    clearSelectionToolbar();
                    onChange(section.no, event.target.value);
                  }}
                />
              )}
              {!readOnly && !focusMode ? (
                <div className="wd-canvas-section-actions">
                  {minimal ? null : (
                    <span className="wd-canvas-section-state">
                      {state?.confirmed ? "已确认 · 第 " + state.version + " 版" : "草稿"}
                    </span>
                  )}
                  <button
                    type="button"
                    className="wr-text-button"
                    onClick={() => onOpenSection(section.no)}
                  >
                    AI 生成本章
                  </button>
                </div>
              ) : null}
            </section>
          );
        })}
        {focusMode ? (
          <div className="wd-canvas-save-dot" aria-live="polite">
            {saveLabel(saveState)}
          </div>
        ) : null}
      </section>
      {toolbar && toolbarPoint && toolbarPoint.y >= 0 && toolbarPoint.y <= window.innerHeight ? (
        <div
          className="wd-assist-toolbar"
          style={{
            top:
              toolbarPoint.y - 44 >= 8
                ? toolbarPoint.y - 44
                : Math.min(window.innerHeight - 44, toolbarPoint.y + 16),
            left: Math.min(
              Math.max(8, toolbarPoint.x - 36),
              Math.max(8, window.innerWidth - 440),
            ),
          }}
          data-writing-selection-toolbar=""
          role="toolbar"
          aria-label="选中文字工具条"
        >
          <span className="wd-assist-toolbar-count">{toolbar.text.replace(/\s/g, "").length} 字</span>
          {SELECTION_ACTIONS.map((action) => (
            <button
              key={action}
              type="button"
              className="wd-assist-toolbar-btn"
              data-writing-selection-action={action}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const anchor = toolbar.anchor;
                setToolbar(null);
                onSelectionAction(
                  toolbar.sectionNo,
                  toolbar.start,
                  toolbar.end,
                  toolbar.text,
                  action,
                  anchor,
                );
              }}
            >
              {action}
            </button>
          ))}
          {onAskAssistant ? (
            <button
              type="button"
              className="wd-assist-toolbar-btn is-ask"
              data-writing-selection-ask=""
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const picked = toolbar.text;
                setToolbar(null);
                onAskAssistant(picked, {
                  sectionNo: toolbar.sectionNo,
                  start: toolbar.start,
                  end: toolbar.end,
                });
              }}
            >
              问搭档
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function OutlineRail({
  outline,
  sectionStates,
  draft,
  activeSectionNo,
  collapsed,
  onToggle,
  onSelect,
  onOpenVersions,
  onOpenOutline,
}: {
  outline: WritingOutlineConfirmed | null;
  sectionStates: Record<number, WritingSectionState>;
  draft: Record<number, string>;
  activeSectionNo: number | null;
  collapsed: boolean;
  onToggle: () => void;
  onSelect: (sectionNo: number) => void;
  onOpenVersions: () => void;
  onOpenOutline: () => void;
}) {
  const totalOf = (sectionNo: number): number => {
    if (Object.prototype.hasOwnProperty.call(draft, sectionNo)) return countWords(draft[sectionNo]);
    return countWords(sectionStates[sectionNo]?.content);
  };
  const hasDraft = (sectionNo: number): boolean =>
    Object.prototype.hasOwnProperty.call(draft, sectionNo) &&
    draft[sectionNo].trim().length > 0;

  const sectionCount = outline?.outline.sections.length ?? 0;
  const confirmedCount = outline
    ? outline.outline.sections.filter((section) => sectionStates[section.no]?.confirmed).length
    : 0;
  const progressPct = sectionCount > 0 ? Math.round((confirmedCount / sectionCount) * 100) : 0;

  return (
    <aside
      className={"wd-canvas-outline" + (collapsed ? " is-collapsed" : "")}
      data-writing-outline-rail=""
      aria-label="章节目录"
    >
      {collapsed ? (
        <button
          type="button"
          className="wd-rail-handle"
          onClick={onToggle}
          title="展开目录大纲"
          aria-expanded={false}
          data-writing-outline-toggle=""
        >
          <svg className="wd-rail-handle-ic" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M5.5 4h7.5M5.5 8h7.5M5.5 12h7.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <circle cx="2.75" cy="4" r="1" fill="currentColor" />
            <circle cx="2.75" cy="8" r="1" fill="currentColor" />
            <circle cx="2.75" cy="12" r="1" fill="currentColor" />
          </svg>
          <span className="wd-rail-handle-label">目录</span>
        </button>
      ) : (
        <>
          <div className="wd-canvas-outline-head">
            <span className="wd-rail-ic" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="14" height="14" focusable="false">
                <path d="M5.5 4h7.5M5.5 8h7.5M5.5 12h7.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                <circle cx="2.75" cy="4" r="1" fill="currentColor" />
                <circle cx="2.75" cy="8" r="1" fill="currentColor" />
                <circle cx="2.75" cy="12" r="1" fill="currentColor" />
              </svg>
            </span>
            <span className="wd-canvas-outline-title">目录大纲</span>
            <button
              type="button"
              className="wd-canvas-rail-toggle"
              onClick={onToggle}
              title="收起目录大纲"
              aria-expanded={true}
              data-writing-outline-toggle=""
            >
              ‹
            </button>
          </div>
          {outline ? (
            <>
              <ol className="wd-canvas-outline-list">
                {outline.outline.sections.map((section) => {
                  const active = section.no === activeSectionNo;
                  const state = sectionStates[section.no];
                  const total = totalOf(section.no);
                  const drafted = hasDraft(section.no);
                  const dotKind = active
                    ? "active"
                    : state?.confirmed
                      ? "done"
                      : drafted
                        ? "draft"
                        : "empty";
                  return (
                    <li key={section.no}>
                      <button
                        type="button"
                        className={"wd-canvas-outline-item" + (active ? " is-active" : "")}
                        onClick={() => onSelect(section.no)}
                        data-writing-outline-item={section.no}
                      >
                        <i
                          className={"wd-outline-dot is-" + dotKind}
                          title={
                            active
                              ? "当前章节"
                              : state?.confirmed
                                ? "已确认 · 第 " + state.version + " 版"
                                : drafted
                                  ? "有未提交草稿"
                                  : "尚未起草"
                          }
                          aria-hidden="true"
                        />
                        <span className="no">{String(section.no).padStart(2, "0")}</span>
                        <span className="name">{section.heading}</span>
                        <span className="meta">
                          {total > 0 ? <span className="wc">{total}</span> : null}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
              <div className="wd-canvas-outline-bottom">
                <div className="wd-outline-progress" aria-label={`章节进度 ${progressPct}%`}>
                  <div className="wd-outline-progress-track">
                    <div className="wd-outline-progress-fill" style={{ width: `${progressPct}%` }} />
                  </div>
                  <span className="wd-outline-progress-meta">
                    {confirmedCount}/{sectionCount} 章
                  </span>
                </div>
                <button
                  type="button"
                  className="wd-canvas-outline-foot"
                  onClick={onOpenVersions}
                  data-writing-outline-versions=""
                >
                  版本记录
                </button>
              </div>
            </>
          ) : (
            <div className="wd-canvas-outline-empty">
              <p>还没有章节结构。</p>
              <button type="button" className="wr-text-button" onClick={onOpenOutline}>
                拟大纲
              </button>
            </div>
          )}
        </>
      )}
    </aside>
  );
}

export function CanvasStatusBar({
  words,
  saveState,
  activeLabel,
  focusMode,
  currentVersion,
  mode,
  onToggleMode,
  modelSlot,
  reading,
}: {
  words: number;
  saveState: WritingSaveState;
  activeLabel: string;
  focusMode: boolean;
  currentVersion: number | null;
  mode?: "light" | "formal";
  onToggleMode?: () => void;
  modelSlot?: ReactNode;
  reading?: number;
}) {
  const light = mode === "light";
  return (
    <footer className={"wd-canvas-statusbar" + (focusMode ? " is-focus" : "")} data-writing-statusbar="">
      <span className="wd-canvas-status-item">
        <strong>{words.toLocaleString("zh-CN")}</strong> 字
      </span>
      {light ? (
        <span className="wd-canvas-status-item">约 {reading ?? 1} 分钟</span>
      ) : (
        <span
          className={"wd-canvas-status-item wd-canvas-save is-" + saveState.kind}
          title={saveState.kind === "error" ? saveState.message : undefined}
          data-writing-save-state={saveState.kind}
        >
          {saveLabel(saveState)}
        </span>
      )}
      {mode && onToggleMode ? (
        <button
          type="button"
          className="wd-canvas-mode-chip"
          onClick={onToggleMode}
          title={light ? "切换到严肃材料模式" : "切换到轻写作模式"}
          data-writing-mode-toggle={mode}
        >
          {light ? "轻写作" : "严肃材料"}
        </button>
      ) : null}
      {light ? null : <span className="wd-canvas-status-item">{activeLabel}</span>}
      {light || focusMode ? null : (
        currentVersion ? <span className="wd-canvas-status-item">第 {currentVersion} 版</span> : null
      )}
      {modelSlot ? (
        <span className="wd-canvas-status-model" data-writing-status-model="">
          {modelSlot}
        </span>
      ) : null}
    </footer>
  );
}

export function writingCanvasWords(
  outline: WritingOutlineConfirmed | null,
  sectionStates: Record<number, WritingSectionState>,
  draft: Record<number, string>,
): number {
  if (!outline) return 0;
  return outline.outline.sections.reduce((sum, section) => {
    const content = Object.prototype.hasOwnProperty.call(draft, section.no)
      ? draft[section.no]
      : sectionStates[section.no]?.content ?? "";
    return sum + countWords(content);
  }, 0);
}
