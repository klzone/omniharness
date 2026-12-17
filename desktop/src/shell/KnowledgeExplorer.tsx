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
  KnowledgeVaultIndexNote,
  KnowledgeVaultNote,
  KnowledgeVaultScan,
  KnowledgeVaultSearchHit,
  KnowledgeVaultSearchResponse,
} from "../types";
import { KnowledgeAssociationView } from "./KnowledgeAssociationView";
import { rawFiles, wikiNotes } from "./knowledgeHub";

export type ExplorerView = "systems" | "association";

type SearchSnapshot = {
  keyword: string;
  tags: string[];
  tagsRaw: string;
  propertyKey: string;
  propertyValue: string;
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
                <span className="min-w-0 flex-1 text-[13px] break-words">
                  {file.file_name}
                  <WikiTypeBadge kind={kind} />
                </span>
                <span className="mono flex-none text-[10px] text-outline">{formatBytes(file.bytes)}</span>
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
  indexBusy,
  indexError,
  selectedPath,
  note,
  noteError,
  attachmentBusy,
  newNotePath,
  newNoteContent,
  newNoteBusy,
  newNoteError,
  newNoteMessage,
  onSelectPath,
  onOpenDetail,
  onRefreshScan,
  onRebuildIndex,
  onOpenAttachment,
  onSetAiScope,
  onNewNotePathChange,
  onNewNoteContentChange,
  onCreateNote,
}: {
  scan: KnowledgeVaultScan | null;
  scanBusy: boolean;
  scanError: string | null;
  index: KnowledgeVaultIndex | null;
  indexBusy: boolean;
  indexError: string | null;
  selectedPath: string | null;
  note: KnowledgeVaultNote | null;
  noteError: string | null;
  attachmentBusy: string | null;
  newNotePath: string;
  newNoteContent: string;
  newNoteBusy: boolean;
  newNoteError: string | null;
  newNoteMessage: string | null;
  onSelectPath: (path: string) => void;
  onOpenDetail: (path: string, options?: { focusLine?: number | null; editAtFocus?: boolean }) => void;
  onRefreshScan: () => void;
  onRebuildIndex: () => void;
  onOpenAttachment: (file: KnowledgeVaultFile) => void;
  onSetAiScope: () => void;
  onNewNotePathChange: (value: string) => void;
  onNewNoteContentChange: (value: string) => void;
  onCreateNote: () => void;
}) {
  const [view, setView] = useState<ExplorerView>("systems");
  const [keyword, setKeyword] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [wikiTypeFilter, setWikiTypeFilter] = useState("");
  const [propertyKey, setPropertyKey] = useState("");
  const [propertyValue, setPropertyValue] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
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
    // typeForPath depends on indexByPath; both source values are listed explicitly.
  }, [wikiFiles, wikiTypeFilter, indexByPath]);

  const tree = useMemo(() => groupByDirectory(filteredFiles), [filteredFiles]);
  const treeKey = tree.map((node) => node.path).join("|");

  useEffect(() => {
    // 默认展开根与第二层：先看到知识库/主题等目录的内容，深层子目录按需展开。
    setExpanded(
      tree.flatMap((node) => [node.path, ...node.children.map((child) => child.path)]),
    );
  }, [treeKey, wikiTypeFilter]);

  const selectedFile = scan?.files.find((file) => file.relative_path === selectedPath) ?? null;
  const selectedIndexNote: KnowledgeVaultIndexNote | null =
    selectedPath ? indexByPath.get(selectedPath) ?? null : null;
  const selectedType = selectedPath
    ? selectedIndexNote?.wiki_type || wikiTypeFromPath(selectedPath)
    : "";
  const selectedTitle = (selectedFile?.file_name ?? selectedPath?.split("/").pop() ?? "").replace(
    /\.md$/i,
    "",
  );

  const searchActive = searchResult !== null && searchSnapshot !== null;
  const searchFiltersChanged = searchActive
    ? keyword !== searchSnapshot.keyword ||
      tagFilter !== searchSnapshot.tagsRaw ||
      propertyKey !== searchSnapshot.propertyKey ||
      propertyValue !== searchSnapshot.propertyValue ||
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
      propertyKey: propertyKey.trim(),
      propertyValue: propertyValue.trim(),
      wikiType: wikiTypeFilter,
    };
    try {
      const result = await shell.knowledgeVaultSearch({
        keyword: snapshot.keyword,
        tags: snapshot.tags,
        wiki_type: snapshot.wikiType,
        properties: snapshot.propertyKey
          ? [{ key: snapshot.propertyKey, value: snapshot.propertyValue }]
          : [],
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
    setPropertyKey("");
    setPropertyValue("");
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
      className="flex-1 min-h-0 flex flex-col gap-2.5 overflow-y-auto xl:overflow-hidden"
      data-testid="knowledge-explorer"
    >
      <div className="flex flex-none flex-wrap items-center gap-2 rounded-xl bg-white/65 px-3 py-2">
        <h2 className="text-[18px] font-semibold tracking-tight text-on-surface">探索</h2>
        <div className="flex rounded-lg bg-[color:var(--od-neu-sunken)] p-0.5 shadow-[var(--od-neu-inset-1)]">
          {(
            [
              ["systems", "体系"],
              ["association", "关联"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={
                "rounded-md px-2.5 py-1 text-[10.5px] " +
                (view === key
                  ? "bg-[color:var(--od-neu-surface)] text-[color:var(--od-neu-ink)] shadow-[var(--od-neu-raise-1)]"
                  : "text-[color:var(--od-neu-ink-3)]")
              }
              onClick={() => setView(key)}
              aria-pressed={view === key}
              data-testid={`explorer-view-${key}`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="rounded-md border border-outline-variant/60 bg-white/70 px-2.5 py-1 mono text-[10.5px] text-on-surface-variant">
          Wiki {wikiFiles.length} · raw/ {rawFileList.length}
        </span>
        {index ? (
          <span className="mono text-[9.5px] text-outline">索引第 {index.generation} 代</span>
        ) : (
          <span className="rounded bg-amber-50 px-2 py-0.5 text-[9.5px] text-amber-800">关系索引未构建</span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="rounded-lg border border-outline-variant/60 px-2.5 py-1.5 text-[11px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
            onClick={onRefreshScan}
            disabled={scanBusy}
            data-testid="explorer-refresh-scan"
          >
            {scanBusy ? "扫描中…" : "刷新扫描"}
          </button>
          <button
            type="button"
            className="rounded-lg border border-outline-variant/60 px-2.5 py-1.5 text-[11px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
            onClick={onRebuildIndex}
            disabled={indexBusy}
            data-testid="explorer-rebuild-index"
          >
            {indexBusy ? "构建中…" : index ? "重建关系索引" : "构建关系索引"}
          </button>
        </div>
      </div>

      {indexError ? (
        <p className="text-[10.5px] text-error" role="alert">索引构建失败：{indexError}</p>
      ) : null}
      {index?.incomplete_reason ? (
        <p className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[10.5px] text-amber-900">
          索引不完整：{index.incomplete_reason}。未收录的笔记没有关系数据。
        </p>
      ) : null}

      {view === "systems" ? (
        <div className="flex-1 min-h-0 grid grid-cols-1 gap-2.5 xl:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]">
          <aside className="min-h-0 flex flex-col gap-2.5">
            <section className="rounded-2xl border border-white/90 bg-white/80 p-3 flex min-h-[240px] flex-col xl:flex-1 xl:min-h-0">
              <div className="flex items-center gap-1.5">
                <input
                  className="min-w-0 flex-1 rounded-md border border-outline-variant/50 bg-white px-2 py-1.5 text-[12.5px]"
                  value={keyword}
                  onChange={(event) => {
                    setKeyword(event.target.value);
                    if (searchActive) resetSearch();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void runSearch();
                  }}
                  placeholder="搜索正文、路径、标签或属性"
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
                  aria-label="Wiki 类型筛选"
                  data-testid="explorer-search-wiki-type"
                >
                  <option value="">全部类型</option>
                  {EXPLORER_WIKI_TYPES.map((kind) => (
                    <option key={kind} value={kind}>
                      {typeLabel(kind)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="rounded-md px-1.5 py-1 text-[11px] text-outline hover:text-primary"
                  onClick={() => setAdvancedOpen((open) => !open)}
                  aria-expanded={advancedOpen}
                >
                  {advancedOpen ? "收起属性" : "属性"}
                </button>
                {keyword || tagFilter || wikiTypeFilter || propertyKey ? (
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
              {advancedOpen ? (
                <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                  <input
                    className="rounded-md border border-outline-variant/50 bg-white px-2 py-1 mono text-[11px]"
                    value={propertyKey}
                    onChange={(event) => {
                      setPropertyKey(event.target.value);
                      if (searchActive) resetSearch();
                    }}
                    placeholder="属性键"
                    aria-label="属性键"
                    data-testid="explorer-search-property-key"
                  />
                  <input
                    className="rounded-md border border-outline-variant/50 bg-white px-2 py-1 text-[11px]"
                    value={propertyValue}
                    onChange={(event) => {
                      setPropertyValue(event.target.value);
                      if (searchActive) resetSearch();
                    }}
                    placeholder="属性值（可空）"
                    aria-label="属性值"
                    data-testid="explorer-search-property-value"
                  />
                </div>
              ) : null}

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
                    title="扫描结果为空"
                    detail="当前知识库里还没有可读取的文件。刷新扫描后会重新读取目录。"
                    actionLabel="刷新扫描"
                    onAction={onRefreshScan}
                    busy={scanBusy}
                  />
                ) : wikiFiles.length === 0 ? (
                  <EmptyState
                    title="没有 Wiki 条目"
                    detail="扫描到了文件，但都不属于 Wiki 笔记。raw/ 与附件仍可在下方打开。"
                  />
                ) : searchActive ? (
                  <div data-testid="explorer-search-results">
                    {searchHits.length === 0 ? (
                      <EmptyState
                        title="搜索没有命中"
                        detail={`当前条件没有匹配条目。关键词「${searchSnapshot?.keyword || "（空）"}」仍保留在筛选栏。`}
                      />
                    ) : (
                      <>
                        <p className="px-1 pb-1 mono text-[9.5px] text-outline">
                          命中 {searchHits.length} · 检查 {searchResult?.notes_examined ?? 0}/
                          {searchResult?.notes_available ?? 0} 篇
                          {searchResult?.budget_exhausted ? " · 读取预算已耗尽" : ""}
                          {searchResult?.hits_truncated ? " · 命中数已截断" : ""}
                        </p>
                        {searchFiltersChanged ? (
                          <p className="px-1 pb-1 text-[9.5px] text-amber-800">筛选已变化，当前结果来自上一次检索。</p>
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
                            onClick={() => {
                              onOpenDetail(hit.relative_path, {
                                focusLine: hit.snippet_line,
                                editAtFocus: Boolean(hit.snippet_line),
                              });
                            }}
                            data-testid="explorer-search-hit"
                            data-path={hit.relative_path}
                          >
                            <span className="block mono text-[10px] text-primary break-all">
                              {hit.relative_path}
                            </span>
                            <span className="block text-[9.5px] text-outline">
                              {hit.wiki_type ? `${typeLabel(hit.wiki_type)} · ` : ""}
                              {hit.match_areas.length > 0 ? hit.match_areas.join(" / ") : "筛选条件"}
                            </span>
                            {hit.snippet ? (
                              <span className="mt-0.5 block text-[10px] text-on-surface-variant break-words">
                                {hit.snippet_line ? `第 ${hit.snippet_line} 行：` : ""}
                                {hit.snippet}
                              </span>
                            ) : null}
                          </button>
                        ))}
                        {searchResult && searchResult.skipped.length > 0 ? (
                          <p className="px-1 text-[9.5px] text-outline">
                            跳过 {searchResult.skipped.length} 个文件（预算或读取失败）。
                          </p>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : filteredFiles.length === 0 ? (
                  <EmptyState
                    title="没有匹配条目"
                    detail="当前类型或主题筛选下没有条目。清空筛选可回到完整目录。"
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
                <summary className="cursor-pointer text-[12.5px] font-semibold text-on-surface">
                  raw/ 与附件 <span className="mono text-[9.5px] text-outline">{rawFileList.length + attachments.length}</span>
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
                            ? onOpenDetail(file.relative_path, { editAtFocus: false })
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

          <section className="mx-auto flex min-h-0 w-full max-w-[900px] flex-col gap-2 overflow-y-auto">
            {selectedPath ? (
              <div
                className="rounded-[20px] border border-white/90 bg-white/85 p-4 shadow-[0_16px_40px_-18px_rgba(15,23,42,0.06)]"
                data-testid="explorer-selection-summary"
              >
                <div className="flex flex-wrap items-baseline gap-2">
                  <h3 className="min-w-0 text-[16px] font-semibold text-on-surface break-all">
                    {selectedTitle}
                    <WikiTypeBadge kind={selectedType} />
                  </h3>
                  {selectedIndexNote?.orphan ? (
                    <span className="rounded-md border border-amber-200 bg-amber-100 px-2 py-0.5 text-[10px] text-amber-800">孤立页</span>
                  ) : null}
                </div>
                <p className="mt-1 mono text-[9.5px] text-outline break-all">{selectedPath}</p>
                {noteError ? (
                  <p className="mt-2 rounded-lg bg-error-container/50 px-2 py-1.5 text-[10.5px] text-error" role="alert">
                    读取失败：{noteError}
                  </p>
                ) : null}
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-[10.5px] sm:grid-cols-4">
                  <div>
                    <dt className="text-outline">类型</dt>
                    <dd className="mt-0.5 text-on-surface">{selectedType ? typeLabel(selectedType) : "未分类"}</dd>
                  </div>
                  <div>
                    <dt className="text-outline">更新时间</dt>
                    <dd className="mt-0.5 text-on-surface">
                      {selectedFile ? formatModified(selectedFile.modified) : "未在扫描结果中"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-outline">来源数</dt>
                    <dd className="mt-0.5 text-on-surface">
                      {selectedIndexNote ? selectedIndexNote.sources.length : index ? "0" : "索引缺失"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-outline">入链 / 出链</dt>
                    <dd className="mt-0.5 text-on-surface">
                      {selectedIndexNote
                        ? `${selectedIndexNote.backlink_count} / ${selectedIndexNote.outlink_count}`
                        : index
                          ? "0 / 0"
                          : "索引缺失"}
                    </dd>
                  </div>
                </dl>
                {selectedIndexNote && selectedIndexNote.tags.length > 0 ? (
                  <div className="mt-3 flex flex-wrap gap-1">
                    {selectedIndexNote.tags.map((tag) => (
                      <span key={tag} className="rounded-md border border-primary/20 bg-primary/10 px-2 py-0.5 text-[11px] text-primary">
                        #{tag}
                      </span>
                    ))}
                  </div>
                ) : null}
                {note && selectedPath === note.relative_path ? (
                  <p className="mt-3 text-[10.5px] leading-relaxed text-on-surface-variant">
                    {note.bytes} 字节 · sha256 {note.sha256.slice(0, 12)}…
                  </p>
                ) : null}
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="rounded-lg bg-primary px-3.5 py-1.5 text-[11.5px] text-on-primary"
                    onClick={() => onOpenDetail(selectedPath)}
                    data-testid="explorer-open-detail"
                  >
                    打开详情
                  </button>
                  <button
                    type="button"
                    className="rounded-lg border border-outline-variant/60 px-3 py-1.5 text-[11.5px] text-on-surface-variant hover:border-primary hover:text-primary"
                    onClick={onSetAiScope}
                    data-testid="explorer-set-ai-scope"
                  >
                    设为 AI 范围
                  </button>
                  {selectedIndexNote ? (
                    <span className="text-[9.5px] text-outline">
                      {selectedIndexNote.orphan ? "没有其他笔记指向它" : `被 ${selectedIndexNote.backlink_count} 篇引用`}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="rounded-[20px] border border-white/90 bg-white/85 p-4 shadow-[0_16px_40px_-18px_rgba(15,23,42,0.06)]">
                <p className="text-[13px] font-semibold text-on-surface">选择一篇笔记</p>
                <p className="mt-1 text-[11px] leading-relaxed text-on-surface-variant">
                  从左侧目录或搜索结果选择条目，右侧显示类型、更新时间、来源与链接计数。阅读与编辑在详情抽屉里完成。
                </p>
                <div className="mt-4 rounded-xl bg-surface-container-low p-3">
                  <p className="text-[12px] font-semibold text-on-surface">新建笔记</p>
                  <label className="mt-2 block text-[10.5px] text-outline" htmlFor="explorer-new-path">
                    相对路径（父目录必须已存在）
                  </label>
                  <input
                    id="explorer-new-path"
                    className="mt-1 w-full rounded-lg border border-outline-variant/50 bg-white px-2 py-1.5 mono text-[11px]"
                    value={newNotePath}
                    onChange={(event) => onNewNotePathChange(event.target.value)}
                    placeholder="笔记/新想法.md"
                    data-testid="vault-new-path"
                  />
                  <label className="mt-2 block text-[10.5px] text-outline" htmlFor="explorer-new-content">
                    初始内容
                  </label>
                  <textarea
                    id="explorer-new-content"
                    className="mt-1 min-h-20 w-full rounded-lg border border-outline-variant/50 bg-white px-2 py-1.5 mono text-[11px]"
                    value={newNoteContent}
                    onChange={(event) => onNewNoteContentChange(event.target.value)}
                    placeholder="# 新笔记&#10;&#10;"
                    data-testid="vault-new-content"
                  />
                  <button
                    type="button"
                    className="mt-2 rounded-lg bg-primary px-3 py-1.5 text-[11.5px] text-on-primary disabled:opacity-45"
                    onClick={onCreateNote}
                    disabled={newNoteBusy}
                    data-testid="vault-new-create"
                  >
                    {newNoteBusy ? "创建中…" : "创建笔记"}
                  </button>
                  {newNoteError ? (
                    <p className="mt-2 text-[11px] text-error" role="alert">{newNoteError}</p>
                  ) : null}
                  {newNoteMessage ? (
                    <p className="mt-2 text-[11px] text-on-surface-variant" role="status">{newNoteMessage}</p>
                  ) : null}
                </div>
              </div>
            )}
          </section>
        </div>
      ) : (
        <KnowledgeAssociationView
          index={index}
          selectedPath={selectedPath}
          indexBusy={indexBusy}
          indexError={indexError}
          onRequestIndex={onRebuildIndex}
          onGoSystems={() => setView("systems")}
          onOpenNote={(relativePath) => {
            setView("systems");
            onOpenDetail(relativePath);
          }}
        />
      )}
    </div>
  );
}
