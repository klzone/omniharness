import { useEffect } from "react";
import type { RefObject } from "react";

import type { HistoryTimelineRow } from "../knowledgeWikiView";
import type {
  KnowledgeVaultIndexLink,
  KnowledgeVaultNote,
  KnowledgeVaultNoteLinks,
  KnowledgeVaultParsedNote,
} from "../types";
import { MarkdownText } from "./MarkdownText";

export type NoteEditorMode = "edit" | "preview" | "raw";

const LINK_STATUS_LABEL: Record<string, string> = {
  resolved: "已解析",
  unresolved: "未解析",
  ambiguous: "歧义",
  external: "外部链接",
  attachment: "附件",
};

function linkLabel(link: KnowledgeVaultIndexLink): string {
  const target = link.target_raw === "" ? "本篇" : link.target_raw;
  return link.display ? `${link.display} · ${target}` : target;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Explorer 的详情抽屉。
 *
 * 只负责阅读、编辑、原文三模式和历史/关联的展示。保存、放弃、外部重读、
 * 冲突确认和 dirty 拦截全部由 KnowledgeVaultPage 持有，避免状态分叉。
 */
export function NoteEditorDrawer({
  open,
  relativePath,
  note,
  parsed,
  draft,
  mode,
  dirty,
  noteBusy,
  noteError,
  saveBusy,
  saveMessage,
  saveError,
  conflict,
  rereadBusy,
  historyOpen,
  historyTimeline,
  historyBusy,
  historyError,
  historyMessage,
  historyAvailable,
  relations,
  relationsBusy,
  relationsError,
  focusNotice,
  editorRef,
  onClose,
  onModeChange,
  onDraftChange,
  onSave,
  onDiscard,
  onRereadExternal,
  onHistory,
  onCloseHistory,
  onOpenLink,
  onSetAiScope,
}: {
  open: boolean;
  relativePath: string | null;
  note: KnowledgeVaultNote | null;
  parsed: KnowledgeVaultParsedNote | null;
  draft: string;
  mode: NoteEditorMode;
  dirty: boolean;
  noteBusy: boolean;
  noteError: string | null;
  saveBusy: boolean;
  saveMessage: string | null;
  saveError: string | null;
  conflict: string | null;
  rereadBusy: boolean;
  historyOpen: boolean;
  historyTimeline: HistoryTimelineRow[];
  historyBusy: boolean;
  historyError: string | null;
  historyMessage: string | null;
  historyAvailable: boolean;
  relations: KnowledgeVaultNoteLinks | null;
  relationsBusy: boolean;
  relationsError: string | null;
  focusNotice: string | null;
  editorRef?: RefObject<HTMLTextAreaElement | null>;
  onClose: () => void;
  onModeChange: (mode: NoteEditorMode) => void;
  onDraftChange: (value: string) => void;
  onSave: () => void;
  onDiscard: () => void;
  onRereadExternal: () => void;
  onHistory: () => void;
  onCloseHistory: () => void;
  onOpenLink?: (link: KnowledgeVaultIndexLink, fromBacklink?: boolean) => void;
  onSetAiScope?: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const path = note?.relative_path ?? relativePath ?? "";

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/20"
        onClick={onClose}
        aria-hidden="true"
        data-testid="note-editor-drawer-overlay"
      />
      <aside
        className="fixed bottom-0 right-0 top-0 z-50 flex w-full max-w-[720px] flex-col border-l border-outline-variant/50 bg-surface shadow-[-18px_0_44px_-22px_rgba(70,55,40,0.35)]"
        role="dialog"
        aria-modal="true"
        aria-label={path ? `笔记详情：${path}` : "笔记详情"}
        data-testid="note-editor-drawer"
      >
        <header className="flex-none border-b border-surface-variant/20 px-4 py-3">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p
                className="text-[13px] font-semibold text-on-surface break-all"
                data-testid="vault-note-path"
              >
                {path || "笔记详情"}
              </p>
              {note ? (
                <p className="mt-0.5 mono text-[9.5px] text-outline">
                  {formatBytes(note.bytes)} · sha256 {note.sha256.slice(0, 10)}…
                </p>
              ) : null}
            </div>
            {dirty ? (
              <span
                className="flex-none rounded-full bg-amber-100 px-2 py-0.5 text-[9.5px] text-amber-800"
                role="status"
                aria-label="未保存草稿"
                data-testid="vault-unsaved"
              >
                未保存草稿
              </span>
            ) : note ? (
              <span className="flex-none text-[9.5px] text-outline">与磁盘一致</span>
            ) : null}
            <button
              type="button"
              className="flex-none rounded-lg border border-outline-variant/60 px-2 py-1 text-[11px] text-on-surface-variant hover:border-primary hover:text-primary"
              onClick={onClose}
              data-testid="note-editor-drawer-close"
            >
              关闭
            </button>
          </div>

          {note ? (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              {(
                [
                  ["edit", "编辑"],
                  ["preview", "预览"],
                  ["raw", "原文"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onModeChange(key)}
                  className={
                    "rounded px-2 py-1 text-[10.5px] " +
                    (mode === key
                      ? "bg-primary text-on-primary"
                      : "bg-surface-container text-on-surface-variant")
                  }
                  data-testid={`vault-mode-${key}`}
                >
                  {label}
                </button>
              ))}
              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                {onSetAiScope ? (
                  <button
                    type="button"
                    className="rounded-lg border border-outline-variant/60 bg-white/60 px-2.5 py-1 text-[10.5px] text-on-surface-variant hover:border-primary hover:text-primary"
                    onClick={onSetAiScope}
                    data-testid="note-drawer-set-ai-scope"
                  >
                    设为 AI 范围
                  </button>
                ) : null}
                {historyAvailable ? (
                  <button
                    type="button"
                    className="rounded-lg border border-outline-variant/60 bg-white/60 px-2.5 py-1 text-[10.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
                    onClick={onHistory}
                    disabled={historyBusy}
                    data-testid="vault-history-toggle"
                  >
                    {historyBusy && !historyOpen ? "读取中…" : "版本历史"}
                  </button>
                ) : null}
                <span className="text-[9.5px] text-outline">
                  {mode === "edit" ? "仅内存草稿" : "已保存版本"}
                </span>
              </div>
            </div>
          ) : null}
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3">
          {noteBusy ? (
            <p className="p-2 text-[11.5px] text-outline">正在读取笔记…</p>
          ) : noteError ? (
            <div
              className="rounded-xl bg-error-container/50 px-3 py-2.5"
              role="alert"
              data-testid="note-editor-drawer-error"
            >
              <p className="text-[12px] text-error">读取失败：{noteError}</p>
              <p className="mt-1 text-[10.5px] leading-relaxed text-on-surface-variant">
                磁盘文件没有被改动。可以关闭抽屉后重新选择条目。
              </p>
            </div>
          ) : !note ? (
            <p className="p-2 text-[11.5px] leading-relaxed text-on-surface-variant">
              还没有打开笔记。从 Explorer 选择条目后打开详情。
            </p>
          ) : (
            <div className="space-y-3">
              {historyOpen && historyAvailable ? (
                <section
                  className="rounded-xl border border-surface-variant/30 bg-white/70 p-2.5"
                  data-testid="vault-history-panel"
                >
                  <div className="flex items-center gap-2">
                    <h3 className="text-[11.5px] font-semibold text-on-surface">版本历史</h3>
                    <span className="mono text-[9.5px] text-outline">{historyTimeline.length} 条</span>
                    <button
                      type="button"
                      className="ml-auto text-[10px] text-outline hover:text-primary"
                      onClick={onCloseHistory}
                      data-testid="vault-history-close"
                    >
                      收起
                    </button>
                  </div>
                  {historyError ? (
                    <p className="mt-1.5 text-[10.5px] text-error" role="alert">
                      {historyError}
                    </p>
                  ) : null}
                  {historyMessage ? (
                    <p className="mt-1.5 text-[10.5px] text-on-surface-variant" role="status">
                      {historyMessage}
                    </p>
                  ) : null}
                  {historyTimeline.length === 0 ? (
                    <p className="mt-1.5 text-[10.5px] text-outline">
                      没有版本历史。只有经 Wiki 写入器写入或回滚过的页面才会记录快照。
                    </p>
                  ) : (
                    <div
                      className="mt-1.5 max-h-[26vh] space-y-1 overflow-y-auto"
                      data-testid="vault-history-list"
                    >
                      {historyTimeline.map((row) => (
                        <div
                          key={row.key}
                          className="flex flex-wrap items-center gap-2 rounded-lg bg-surface-container-low px-2.5 py-1.5"
                          data-testid="vault-history-item"
                        >
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 mono text-[9px] text-primary">
                            {row.actionLabel}
                          </span>
                          <span className="mono text-[9.5px] text-on-surface-variant">{row.shortSha}</span>
                          <span className="mono text-[9px] text-outline">{row.timeText}</span>
                          <span className="min-w-0 flex-1 truncate text-[10px] text-outline">
                            {row.diffSummary || "无差异摘要"}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="mt-1.5 text-[9.5px] text-outline">
                    回滚入口将在 KUI-04 接入；这里只读展示版本链。
                  </p>
                </section>
              ) : null}

              {mode === "edit" ? (
                <textarea
                  ref={editorRef}
                  className="w-full min-h-[320px] resize-none rounded-xl border border-outline-variant/40 bg-surface-container-lowest px-3 py-2.5 mono text-[11.5px] leading-relaxed outline-none focus:border-primary"
                  value={draft}
                  onChange={(event) => onDraftChange(event.target.value)}
                  spellCheck={false}
                  aria-label="笔记草稿（包含 Frontmatter 原始文本）"
                  data-testid="vault-editor"
                />
              ) : mode === "preview" ? (
                <div aria-label={`预览正文：${parsed?.body ?? ""}`} data-testid="vault-preview">
                  {dirty ? (
                    <p className="mb-2 rounded-lg bg-amber-50 px-2 py-1.5 text-[10.5px] text-amber-800">
                      当前有未保存草稿；预览显示的是磁盘上已保存的版本。保存后预览会自动更新。
                    </p>
                  ) : null}
                  {parsed ? (
                    <MarkdownText text={parsed.body} />
                  ) : (
                    <p className="text-[11px] text-outline">没有解析结果。</p>
                  )}
                </div>
              ) : (
                <pre
                  className="whitespace-pre-wrap break-words mono text-[11px] leading-relaxed text-on-surface"
                  aria-label={`原文：${parsed?.raw ?? note.content}`}
                  data-testid="vault-raw"
                >
                  {parsed?.raw ?? note.content}
                </pre>
              )}

              <section
                className="rounded-xl border border-surface-variant/30 bg-white/70 p-2.5"
                data-testid="note-drawer-relations"
              >
                <div className="flex items-baseline gap-2 border-b border-surface-variant/20 pb-2">
                  <h3 className="text-[11.5px] font-semibold text-on-surface">关联</h3>
                  {relations ? (
                    <span className="mono text-[9.5px] text-outline">
                      出链 {relations.outgoing.length} · 入链 {relations.backlinks.length}
                    </span>
                  ) : null}
                </div>
                {focusNotice ? (
                  <p
                    className="mt-2 rounded bg-surface-container-low px-2 py-1 text-[10px] leading-relaxed text-on-surface-variant"
                    role="status"
                    data-testid="vault-focus-notice"
                  >
                    {focusNotice}
                  </p>
                ) : null}
                {relationsBusy && !relations ? (
                  <p className="mt-2 text-[10.5px] text-outline">读取关系…</p>
                ) : relationsError ? (
                  <p className="mt-2 text-[10.5px] leading-relaxed text-error" role="alert">
                    {relationsError}
                  </p>
                ) : !relations ? (
                  <p className="mt-2 text-[10.5px] leading-relaxed text-on-surface-variant">
                    关系索引未构建或尚未读取。构建索引后这里显示入链与出链。
                  </p>
                ) : (
                  <div className="mt-2 space-y-2">
                    {relations.note.orphan ? (
                      <p className="rounded bg-surface-container-low px-2 py-1 text-[10px] text-on-surface-variant">
                        这篇笔记没有其他笔记指向它（孤立笔记）。
                      </p>
                    ) : null}
                    <div>
                      <h4 className="text-[10.5px] font-semibold text-on-surface">指向别处</h4>
                      {relations.outgoing.length === 0 ? (
                        <p className="mt-1 text-[10px] text-outline">这篇笔记没有链接。</p>
                      ) : (
                        <ul className="mt-1 space-y-1" data-testid="vault-outgoing-links">
                          {relations.outgoing.map((link) => {
                            const canOpen = link.status === "resolved" && Boolean(link.target_path);
                            return (
                              <li key={link.id}>
                                <button
                                  type="button"
                                  className={
                                    "w-full rounded-lg px-2 py-1.5 text-left " +
                                    (canOpen
                                      ? "bg-surface-container-low hover:ring-1 hover:ring-primary/40"
                                      : "bg-surface-container-low/60")
                                  }
                                  onClick={() => onOpenLink?.(link)}
                                  disabled={!canOpen || !onOpenLink}
                                  data-testid="vault-outgoing-link"
                                  data-status={link.status}
                                  data-target={link.target_path ?? ""}
                                >
                                  <span className="flex items-baseline gap-1">
                                    <span className="mono text-[9px] text-outline">{link.line}</span>
                                    <span className="min-w-0 flex-1 text-[10.5px] text-on-surface break-all">
                                      {linkLabel(link)}
                                    </span>
                                    <span className="flex-none text-[9px] text-outline">
                                      {LINK_STATUS_LABEL[link.status] ?? link.status}
                                    </span>
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                    <div>
                      <h4 className="text-[10.5px] font-semibold text-on-surface">反向链接</h4>
                      {relations.backlinks.length === 0 ? (
                        <p className="mt-1 text-[10px] text-outline">没有笔记链接到这篇。</p>
                      ) : (
                        <ul className="mt-1 space-y-1" data-testid="vault-backlinks">
                          {relations.backlinks.map((link) => (
                            <li key={`back-${link.id}`}>
                              <button
                                type="button"
                                className="w-full rounded-lg bg-surface-container-low px-2 py-1.5 text-left hover:ring-1 hover:ring-primary/40"
                                onClick={() => onOpenLink?.(link, true)}
                                disabled={!onOpenLink}
                                data-testid="vault-backlink"
                                data-source={link.source_path}
                              >
                                <span className="block mono text-[9.5px] text-primary break-all">
                                  {link.source_path} · 第 {link.line} 行
                                </span>
                                {link.context ? (
                                  <span className="mt-0.5 block text-[10px] text-on-surface-variant break-words">
                                    {link.context}
                                  </span>
                                ) : null}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>

        {note ? (
          <footer className="flex-none border-t border-surface-variant/20 px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="rounded-lg bg-primary px-3 py-1.5 text-[11.5px] text-on-primary disabled:opacity-45"
                onClick={onSave}
                disabled={!dirty || saveBusy}
                data-testid="vault-save"
              >
                {saveBusy ? "保存中…" : "保存"}
              </button>
              <button
                type="button"
                className="rounded-lg border border-outline-variant/60 px-3 py-1.5 text-[11.5px] text-on-surface-variant disabled:opacity-45"
                onClick={onDiscard}
                disabled={!dirty}
                data-testid="vault-discard"
              >
                放弃修改
              </button>
              {conflict ? (
                <button
                  type="button"
                  className="rounded-lg border border-error/50 px-3 py-1.5 text-[11.5px] text-error"
                  onClick={onRereadExternal}
                  disabled={rereadBusy}
                  data-testid="vault-reread-external"
                >
                  {rereadBusy ? "重新读取中…" : "重新读取外部版本"}
                </button>
              ) : null}
              <span className="ml-auto text-[9.5px] text-outline">保存前会重新比对打开时的 sha256</span>
            </div>
            {saveError ? (
              <p
                className="mt-2 text-[11px] leading-relaxed text-error"
                role="alert"
                aria-label={saveError}
                data-testid="vault-save-error"
              >
                {saveError}
              </p>
            ) : null}
            {conflict ? (
              <p
                className="mt-1 mono text-[9.5px] leading-relaxed text-error/80 break-all"
                role="alert"
                aria-label={conflict}
                data-testid="vault-conflict"
              >
                {conflict}
              </p>
            ) : null}
            {saveMessage ? (
              <p className="mt-2 text-[10.5px] leading-relaxed text-on-surface-variant" role="status" aria-live="polite">
                {saveMessage}
              </p>
            ) : null}
          </footer>
        ) : null}
      </aside>
    </>
  );
}
