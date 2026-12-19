import { useEffect, useMemo, useRef, useState } from "react";

import { shell } from "../api";
import { Icon } from "../components/Icon";
import {
  EXPLORER_WIKI_TYPE_LABELS,
  EXPLORER_WIKI_TYPES,
  groupByDirectory,
  type ExplorerDirectoryNode,
} from "../knowledgeExplorerData";
import type {
  KnowledgeVaultFile,
  KnowledgeVaultIndex,
  KnowledgeVaultNote,
  KnowledgeVaultParsedNote,
  KnowledgeVaultProperty,
  KnowledgeVaultScan,
  KnowledgeVaultSearchHit,
  KnowledgeVaultSearchResponse,
} from "../types";
import { MarkdownText } from "./MarkdownText";
import { rawFiles, wikiNotes } from "./knowledgeHub";

type SearchSnapshot = {
  keyword: string;
  tags: string[];
  tagsRaw: string;
  wikiType: string;
};

function wikiTypeFromPath(relativePath: string): string {
  for (const [dir, kind] of [
    ["知识库/主题/", "topic"],
    ["知识库/实体/", "entity"],
    ["知识库/方法/", "method"],
    ["知识库/案例/", "case"],
    ["知识库/总结/", "summary"],
    ["知识库/问题/", "question"],
    ["知识库/概念/", "concept"],
  ] as const) {
    if (relativePath.startsWith(dir)) return kind;
  }
  return "";
}

function typeLabel(kind: string): string {
  return EXPLORER_WIKI_TYPE_LABELS[kind] ?? (kind || "未分类");
}

function parseTags(raw: string): string[] {
  return raw
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatModified(modified: number | null): string {
  if (!modified) return "时间未知";
  const date = new Date(modified * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function readTextProp(properties: KnowledgeVaultProperty[], key: string): string {
  const found = properties.find((item) => item.key.toLowerCase() === key.toLowerCase());
  if (!found) return "";
  if (found.value.kind === "text" || found.value.kind === "number") {
    return found.value.value.trim();
  }
  return "";
}

function readListProp(properties: KnowledgeVaultProperty[], key: string): string[] {
  const found = properties.find((item) => item.key.toLowerCase() === key.toLowerCase());
  if (!found) return [];
  if (found.value.kind === "list") {
    return found.value.value.map((item) => item.trim()).filter(Boolean);
  }
  if (found.value.kind === "text") {
    return found.value.value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function EmptyState({
  title,
  detail,
  actionLabel,
  onAction,
  busy,
}: {
  title: string;
  detail: string;
  actionLabel?: string;
  onAction?: () => void;
  busy?: boolean;
}) {
  return (
    <div className="flex min-h-[180px] flex-col items-center justify-center rounded-xl bg-[color:var(--od-neu-sunken)] px-4 py-8 text-center shadow-[var(--od-neu-inset-1)]">
      <p className="text-[12.5px] font-medium text-[color:var(--od-neu-ink)]">{title}</p>
      <p className="mt-1 max-w-[340px] text-[11px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
        {detail}
      </p>
      {actionLabel && onAction ? (
        <button
          type="button"
          className="mt-3 rounded-lg bg-[color:var(--od-neu-accent-soft)] px-3 py-1.5 text-[11.5px] text-[color:var(--od-neu-accent-ink)] disabled:opacity-45"
          onClick={onAction}
          disabled={busy}
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

function WikiTypeBadge({ kind }: { kind: string }) {
  const label = EXPLORER_WIKI_TYPE_LABELS[kind];
  if (!label) return null;
  return (
    <span className="ml-1.5 inline-flex rounded-md border border-outline-variant/50 bg-surface-container-low px-1.5 py-0.5 align-middle mono text-[10px] font-normal text-primary">
      {label}
    </span>
  );
}

function DirectoryBranch({
  node,
  depth,
  expanded,
  selectedPath,
  typeForPath,
  onToggle,
  onSelect,
}: {
  node: ExplorerDirectoryNode;
  depth: number;
  expanded: string[];
  selectedPath: string | null;
  typeForPath: (relativePath: string) => string;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
}) {
  const open = expanded.includes(node.path);
  const hasEntries = node.children.length > 0 || node.files.length > 0;
  return (
    <div role="treeitem" aria-expanded={hasEntries ? open : undefined}>
      <div
        className="group flex items-start gap-1 rounded-lg pr-1 hover:bg-[color:var(--od-neu-surface-high)]"
        style={{ paddingLeft: `${8 + depth * 14}px` }}
      >
        {hasEntries ? (
          <button
            type="button"
            className="mt-1.5 flex h-4 w-4 flex-none items-center justify-center rounded-md text-[color:var(--od-neu-ink-3)] hover:text-primary"
            aria-label={open ? `收起 ${node.name}` : `展开 ${node.name}`}
            onClick={() => onToggle(node.path)}
          >
            <Icon name={open ? "chevron-down" : "arrow-right"} className="h-3.5 w-3.5" />
          </button>
        ) : (
          <span className="mt-1.5 h-4 w-4 flex-none" />
        )}
        <button
          type="button"
          className="min-w-0 flex-1 py-1.5 text-left"
          onClick={() => hasEntries && onToggle(node.path)}
          title={node.path}
        >
          <span className="flex items-baseline gap-2">
            <span className="truncate text-[13px] font-semibold text-[color:var(--od-neu-ink)]">
              {node.name}
            </span>
            <span className="mono flex-none text-[10.5px] text-[color:var(--od-neu-ink-3)]">
              {node.fileCount}
            </span>
          </span>
        </button>
      </div>
      {open ? (
        <>
          {node.files.map((file) => {
            const kind = typeForPath(file.relative_path);
            const displayTitle = file.file_name.replace(/\.md$/i, "");
            return (
              <button
                key={file.relative_path}
                type="button"
                className={
                  "mb-0.5 flex w-full items-baseline gap-2 rounded-lg px-2 py-1.5 text-left " +
                  (selectedPath === file.relative_path
                    ? "bg-primary/10 text-primary"
                    : "text-on-surface-variant hover:bg-surface-container-low")
                }
                style={{ paddingLeft: `${28 + depth * 14}px` }}
                onClick={() => onSelect(file.relative_path)}
                aria-current={selectedPath === file.relative_path ? "true" : undefined}
                data-testid="explorer-note-item"
                data-path={file.relative_path}
              >
                <span className="min-w-0 flex-1 text-[12.5px] break-words">
                  {displayTitle}
                  <WikiTypeBadge kind={kind} />
                </span>
              </button>
            );
          })}
          {node.children.map((child) => (
            <DirectoryBranch
              key={child.path}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              selectedPath={selectedPath}
              typeForPath={typeForPath}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </>
      ) : null}
    </div>
  );
}

export function KnowledgeExplorer({
  scan,
  scanBusy,
  scanError,
  index,
  selectedPath,
  note,
  parsed,
  noteBusy,
  noteError,
  attachmentBusy,
  onSelectPath,
  onOpenDetail,
  onRefreshScan,
  onOpenAttachment,
}: {
  scan: KnowledgeVaultScan | null;
  scanBusy: boolean;
  scanError: string | null;
  index: KnowledgeVaultIndex | null;
  selectedPath: string | null;
  note: KnowledgeVaultNote | null;
  parsed: KnowledgeVaultParsedNote | null;
  noteBusy: boolean;
  noteError: string | null;
  attachmentBusy: string | null;
  onSelectPath: (path: string) => void;
  onOpenDetail: (
    path: string,
    options?: { focusLine?: number | null; editAtFocus?: boolean; startInEdit?: boolean },
  ) => void;
  onRefreshScan: () => void;
  onOpenAttachment: (file: KnowledgeVaultFile) => void;
}) {
  const [keyword, setKeyword] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [wikiTypeFilter, setWikiTypeFilter] = useState("");
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<KnowledgeVaultSearchResponse | null>(null);
  const [searchSnapshot, setSearchSnapshot] = useState<SearchSnapshot | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const searchSeq = useRef(0);

  const wikiFiles = useMemo(() => wikiNotes(scan), [scan]);
  const rawFileList = useMemo(() => rawFiles(scan), [scan]);
  const attachments = useMemo(
    () =>
      (scan?.files ?? []).filter(
        (file) => file.kind === "attachment" && !file.relative_path.startsWith("raw/"),
      ),
    [scan],
  );
  const indexByPath = useMemo(
    () => new Map((index?.notes ?? []).map((item) => [item.relative_path, item])),
    [index],
  );

  const typeForPath = (relativePath: string): string => {
    const noteInIndex = indexByPath.get(relativePath);
    return noteInIndex?.wiki_type || wikiTypeFromPath(relativePath);
  };

  const filteredFiles = useMemo(() => {
    return wikiFiles.filter((file) => {
      if (wikiTypeFilter && typeForPath(file.relative_path) !== wikiTypeFilter) return false;
      return true;
    });
  }, [wikiFiles, wikiTypeFilter, indexByPath]);

  const tree = useMemo(() => groupByDirectory(filteredFiles), [filteredFiles]);
  const treeKey = tree.map((node) => node.path).join("|");

  useEffect(() => {
    setExpanded(
      tree.flatMap((node) => [node.path, ...node.children.map((child) => child.path)]),
    );
  }, [treeKey, wikiTypeFilter]);

  const selectedFile = scan?.files.find((file) => file.relative_path === selectedPath) ?? null;
  const selectedIndexNote = selectedPath ? indexByPath.get(selectedPath) ?? null : null;
  const selectedType = selectedPath
    ? selectedIndexNote?.wiki_type || wikiTypeFromPath(selectedPath)
    : "";
  const selectedTitle =
    (parsed ? readTextProp(parsed.properties, "title") : "") ||
    (selectedFile?.file_name ?? selectedPath?.split("/").pop() ?? "").replace(/\.md$/i, "");
  const selectedSummary = parsed ? readTextProp(parsed.properties, "summary") : "";
  const selectedTags =
    parsed && parsed.tags.length > 0
      ? parsed.tags
      : selectedIndexNote?.tags ?? [];
  const selectedSources =
    parsed && readListProp(parsed.properties, "sources").length > 0
      ? readListProp(parsed.properties, "sources")
      : selectedIndexNote?.sources ?? [];

  const searchActive = searchResult !== null && searchSnapshot !== null;
  const searchFiltersChanged = searchActive
    ? keyword !== searchSnapshot.keyword ||
      tagFilter !== searchSnapshot.tagsRaw ||
      wikiTypeFilter !== searchSnapshot.wikiType
    : false;

  const resetSearch = () => {
    searchSeq.current += 1;
    setSearchBusy(false);
    setSearchError(null);
    setSearchResult(null);
    setSearchSnapshot(null);
  };

  const runSearch = async () => {
    const seq = ++searchSeq.current;
    setSearchBusy(true);
    setSearchError(null);
    const snapshot: SearchSnapshot = {
      keyword: keyword.trim(),
      tags: parseTags(tagFilter),
      tagsRaw: tagFilter,
      wikiType: wikiTypeFilter,
    };
    try {
      const result = await shell.knowledgeVaultSearch({
        keyword: snapshot.keyword,
        tags: snapshot.tags,
        wiki_type: snapshot.wikiType,
        properties: [],
      });
      if (seq !== searchSeq.current) return;
      setSearchResult(result);
      setSearchSnapshot(snapshot);
    } catch (error) {
      if (seq !== searchSeq.current) return;
      setSearchResult(null);
      setSearchSnapshot(null);
      setSearchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === searchSeq.current) setSearchBusy(false);
    }
  };

  const clearFilters = () => {
    setKeyword("");
    setTagFilter("");
    setWikiTypeFilter("");
    resetSearch();
  };

  const toggleDirectory = (path: string) => {
    setExpanded((current) =>
      current.includes(path) ? current.filter((item) => item !== path) : [...current, path],
    );
  };

  const searchHits: KnowledgeVaultSearchHit[] = searchResult?.hits ?? [];

  return (
    <div
      className="flex-1 min-h-0 grid grid-cols-1 gap-2.5 overflow-y-auto xl:grid-cols-[minmax(280px,340px)_minmax(0,1fr)] xl:overflow-hidden"
      data-testid="knowledge-explorer"
    >
      <aside className="min-h-0 flex flex-col gap-2.5">
        <section className="rounded-2xl border border-white/90 bg-white/80 p-3 flex min-h-[240px] flex-col xl:flex-1 xl:min-h-0">
          <div className="flex items-center gap-1.5">
            <input
              className="min-w-0 flex-1 rounded-md border border-outline-variant/50 bg-white px-2.5 py-1.5 text-[12.5px]"
              value={keyword}
              onChange={(event) => {
                setKeyword(event.target.value);
                if (searchActive) resetSearch();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") void runSearch();
              }}
              placeholder="搜索卡片标题、正文或标签…"
              aria-label="搜索知识条目"
              data-testid="explorer-search-keyword"
            />
            <button
              type="button"
              className="flex-none rounded-md bg-primary px-2.5 py-1.5 text-[11.5px] text-on-primary disabled:opacity-45"
              onClick={() => void runSearch()}
              disabled={searchBusy}
              data-testid="explorer-search-run"
            >
              {searchBusy ? "检索中…" : "检索"}
            </button>
            <button
              type="button"
              className="flex-none rounded-md border border-outline-variant/60 px-2 py-1.5 text-[11px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
              onClick={onRefreshScan}
              disabled={scanBusy}
              title="刷新目录"
              data-testid="explorer-refresh-scan"
            >
              {scanBusy ? "…" : "刷新"}
            </button>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <input
              className="min-w-[90px] flex-1 rounded-md border border-outline-variant/50 bg-white px-2 py-1 text-[11.5px]"
              value={tagFilter}
              onChange={(event) => {
                setTagFilter(event.target.value);
                if (searchActive) resetSearch();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") void runSearch();
              }}
              placeholder="标签，逗号分隔"
              aria-label="标签筛选"
              data-testid="explorer-search-tags"
            />
            <select
              className="min-w-[94px] flex-none rounded-md border border-outline-variant/50 bg-white px-1.5 py-1 text-[11.5px]"
              value={wikiTypeFilter}
              onChange={(event) => {
                setWikiTypeFilter(event.target.value);
                resetSearch();
              }}
              aria-label="卡片分类筛选"
              data-testid="explorer-search-wiki-type"
            >
              <option value="">全部分类</option>
              {EXPLORER_WIKI_TYPES.map((kind) => (
                <option key={kind} value={kind}>
                  {typeLabel(kind)}
                </option>
              ))}
            </select>
            {keyword || tagFilter || wikiTypeFilter ? (
              <button
                type="button"
                className="rounded-md px-1.5 py-1 text-[11px] text-outline hover:text-primary"
                onClick={clearFilters}
                data-testid="explorer-search-clear"
              >
                清空
              </button>
            ) : null}
          </div>

          {searchError ? (
            <p className="mt-1.5 rounded bg-error-container/50 px-2 py-1 text-[10.5px] text-error" role="alert">
              检索失败：{searchError}
            </p>
          ) : null}

          <div className="mt-2 flex-none border-t border-surface-variant/20 pt-1.5" />
          <div className="min-h-0 flex-1 overflow-y-auto" role="tree" aria-label="知识目录">
            {scanError ? (
              <p className="p-2 text-[11px] text-error" role="alert">扫描失败：{scanError}</p>
            ) : !scan ? (
              <p className="p-2 text-[11px] text-outline">{scanBusy ? "正在扫描…" : "等待扫描结果…"}</p>
            ) : scan.files.length === 0 ? (
              <EmptyState
                title="知识库为空"
                detail="点击右上角「+ 贴文字/链接」或「上传文件」投递资料，交给 AI 自动整理建卡。"
                actionLabel="刷新目录"
                onAction={onRefreshScan}
                busy={scanBusy}
              />
            ) : wikiFiles.length === 0 ? (
              <EmptyState
                title="暂无知识卡片"
                detail="已投递的原始资料在下方 raw/ 列表中，点击右上角「AI 整理」即可自动生成卡片。"
              />
            ) : searchActive ? (
              <div data-testid="explorer-search-results">
                {searchHits.length === 0 ? (
                  <EmptyState
                    title="没有命中相关卡片"
                    detail={`关键词「${searchSnapshot?.keyword || "（空）"}」未匹配到条目。`}
                  />
                ) : (
                  <>
                    <p className="px-1 pb-1 mono text-[9.5px] text-outline">
                      命中 {searchHits.length} 篇
                    </p>
                    {searchFiltersChanged ? (
                      <p className="px-1 pb-1 text-[9.5px] text-amber-800">筛选已变化，按回车重新检索。</p>
                    ) : null}
                    {searchHits.map((hit) => (
                      <button
                        key={hit.relative_path}
                        type="button"
                        className={
                          "mb-1 w-full rounded-lg px-2 py-1.5 text-left " +
                          (selectedPath === hit.relative_path
                            ? "bg-primary/10 text-primary"
                            : "bg-surface-container-low hover:ring-1 hover:ring-primary/40")
                        }
                        onClick={() => onSelectPath(hit.relative_path)}
                        data-testid="explorer-search-hit"
                        data-path={hit.relative_path}
                      >
                        <span className="block text-[12px] font-medium text-on-surface break-all">
                          {hit.file_name.replace(/\.md$/i, "")}
                          {hit.wiki_type ? <WikiTypeBadge kind={hit.wiki_type} /> : null}
                        </span>
                        {hit.snippet ? (
                          <span className="mt-0.5 block text-[10.5px] text-on-surface-variant break-words">
                            {hit.snippet}
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </>
                )}
              </div>
            ) : filteredFiles.length === 0 ? (
              <EmptyState
                title="该分类下暂无卡片"
                detail="切换或清空分类筛选可查看全部知识卡片。"
                actionLabel="清空筛选"
                onAction={clearFilters}
              />
            ) : (
              tree.map((node) => (
                <DirectoryBranch
                  key={node.path || "root"}
                  node={node}
                  depth={0}
                  expanded={expanded}
                  selectedPath={selectedPath}
                  typeForPath={typeForPath}
                  onToggle={toggleDirectory}
                  onSelect={onSelectPath}
                />
              ))
            )}
          </div>
        </section>

        {rawFileList.length + attachments.length > 0 ? (
          <details className="flex-none rounded-2xl border border-white/90 bg-white/80 p-3">
            <summary className="cursor-pointer text-[12px] font-semibold text-on-surface">
              原始资料（raw/ 与附件）{" "}
              <span className="mono text-[10px] text-outline">{rawFileList.length + attachments.length}</span>
            </summary>
            <div className="mt-1.5 max-h-[24vh] space-y-0.5 overflow-y-auto">
              {[...rawFileList, ...attachments].slice(0, 40).map((file) => (
                <div key={file.relative_path} className="flex items-center gap-1.5 py-1">
                  <span className="min-w-0 flex-1 mono text-[10.5px] text-on-surface-variant break-all">
                    {file.relative_path}
                    <span className="ml-1 text-outline">({formatBytes(file.bytes)})</span>
                  </span>
                  <button
                    type="button"
                    className="flex-none rounded border border-outline-variant/50 px-1.5 py-0.5 text-[10px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
                    onClick={() =>
                      file.kind === "note"
                        ? onSelectPath(file.relative_path)
                        : onOpenAttachment(file)
                    }
                    disabled={attachmentBusy === file.relative_path}
                    data-testid="explorer-open-attachment"
                    data-path={file.relative_path}
                  >
                    {attachmentBusy === file.relative_path ? "打开中…" : file.kind === "note" ? "查看" : "打开"}
                  </button>
                </div>
              ))}
              {rawFileList.length + attachments.length > 40 ? (
                <p className="text-[9.5px] text-outline">
                  另有 {rawFileList.length + attachments.length - 40} 个未展开。
                </p>
              ) : null}
            </div>
          </details>
        ) : null}
      </aside>

      <section className="mx-auto flex min-h-0 w-full max-w-[920px] flex-col gap-2 overflow-y-auto">
        {selectedPath ? (
          <div
            className="rounded-[20px] border border-white/90 bg-white/85 p-5 shadow-[0_16px_40px_-18px_rgba(15,23,42,0.06)]"
            data-testid="explorer-selection-summary"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-surface-variant/20 pb-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-[17px] font-semibold text-on-surface break-words">
                  {selectedTitle}
                  <WikiTypeBadge kind={selectedType} />
                </h2>
                <p className="mt-1 text-[10.5px] text-outline">
                  {selectedPath}
                  {selectedFile ? ` · 更新于 ${formatModified(selectedFile.modified)}` : ""}
                  {note && note.relative_path === selectedPath ? ` · ${note.chars} 字` : ""}
                </p>
              </div>
              <button
                type="button"
                className="flex-none rounded-lg border border-outline-variant/60 px-3 py-1.5 text-[11.5px] text-on-surface-variant hover:border-primary hover:text-primary"
                onClick={() => onOpenDetail(selectedPath, { startInEdit: true })}
                data-testid="explorer-open-detail"
              >
                编辑
              </button>
            </div>

            {selectedTags.length > 0 ? (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {selectedTags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-md border border-primary/20 bg-primary/10 px-2 py-0.5 text-[11px] text-primary"
                  >
                    #{tag}
                  </span>
                ))}
              </div>
            ) : null}

            {selectedSummary ? (
              <div className="mt-3 rounded-xl bg-surface-container-low px-3.5 py-2.5 text-[12px] leading-relaxed text-on-surface-variant">
                {selectedSummary}
              </div>
            ) : null}

            {noteError ? (
              <p className="mt-3 rounded-lg bg-error-container/50 px-3 py-2 text-[11px] text-error" role="alert">
                读取失败：{noteError}
              </p>
            ) : noteBusy ? (
              <p className="mt-4 text-[11.5px] text-outline">正在读取内容…</p>
            ) : parsed && note?.relative_path === selectedPath ? (
              <div className="mt-4 text-[13px] leading-relaxed text-on-surface" data-testid="explorer-inline-preview">
                <MarkdownText text={parsed.body} />
              </div>
            ) : null}

            {selectedSources.length > 0 ? (
              <div className="mt-4 border-t border-surface-variant/20 pt-2.5 text-[10.5px] text-outline">
                来源：{selectedSources.join(" · ")}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="flex min-h-[260px] flex-col items-center justify-center rounded-[20px] border border-white/90 bg-white/80 p-6 text-center shadow-[0_16px_40px_-18px_rgba(15,23,42,0.06)]">
            <p className="text-[13.5px] font-semibold text-on-surface">从左侧选择卡片查阅</p>
            <p className="mt-1.5 max-w-md text-[11.5px] leading-relaxed text-on-surface-variant">
              日常只需点右上角「+ 贴文字/链接」或「上传文件」把材料塞进来，交给 AI 整理分类；你在首页对话和文案写作时，AI 会自动从这里调阅相关卡片。
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
