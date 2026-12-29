// NotebookLM 式「来源与全网搜索」面板：
// 1. 输入写作要求 → 一键「AI 分析并全网搜索」（自动拆解检索词 + 自动全网检索去重）；
// 2. 搜索结果以简洁名称列表呈现，支持批量勾选 → 一键「批量加入本稿来源」（自动抓正文并免审核采纳）；
// 3. 支持用户自行上传本地文件 / 粘贴网页链接 / 粘贴笔记到「本稿已选来源」；
// 4. 一键「基于已选来源开始写作」，让 AI 通读全部来源后直接开写。

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";

import { shell } from "../api";
import type {
  WritingCollectItem,
  WritingResearchApplied,
  WritingWebSearchItem,
} from "../types";

export interface WritingResearchPanelProps {
  writingId: string;
  initialTopic?: string;
  /** 助手侧栏的统一模型调用：轮询、停止与模型设置都在那里。 */
  onRunModel: (prompt: string, label: string, options?: { fast?: boolean }) => Promise<string>;
  onNotice: (kind: "ok" | "err", text: string) => void;
  /** 把简报带回助手对话，由用户决定是否拟大纲或改正文。 */
  onUseBrief: (text: string) => void;
  /** 本稿来源变化后刷新写作台数据。 */
  onRefreshWriting?: () => void;
  /** 简报存入并采纳进本稿后，直接触发大纲生成。 */
  onSaveAndGenerateOutline?: () => Promise<void> | void;
  /** 一键基于本稿已选来源开始写作（切回对话并自动触发 AI 阅读来源后写作）。 */
  onStartWritingFromSources?: (topic: string, sourceTitles: string[]) => Promise<void> | void;
}

interface SourceItem extends WritingWebSearchItem {
  key: string;
  sourceId: string;
  query: string;
  selected: boolean;
  adopted: boolean;
  fullText: string | null;
  channel?: SearchChannel;
  knowledgeId?: string | null;
  recordId?: string | null;
  taskId?: string | null;
}

interface ResearchBriefView {
  summary: string;
  findings: Array<{ text: string; source_refs: string[] }>;
  open_questions: string[];
}

type AddSourceMode = null | "url" | "paste";
type SearchChannel = "web" | "knowledge" | "worklog" | "task";

function normKey(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function isDuplicateError(message: string): boolean {
  return /重复|已存在|fingerprint|duplicate/i.test(message);
}

function errText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function hostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function projectBrief(value: WritingResearchApplied["brief"]): ResearchBriefView | null {
  if (!value || typeof value === "string") return null;
  const summary = value.summary?.trim() ?? "";
  if (!summary) return null;
  return {
    summary,
    findings: (value.findings ?? []).map((finding) => ({
      text: finding.text.trim(),
      source_refs: finding.source_refs ?? [],
    })),
    open_questions: value.open_questions ?? [],
  };
}

function briefToText(brief: ResearchBriefView | null, topic: string, rawText: string | null): string {
  if (!brief) return rawText ?? "";
  const lines = ["专题：" + topic, "", brief.summary];
  if (brief.findings.length > 0) {
    lines.push("", "关键结论：");
    for (const finding of brief.findings) {
      const refs = finding.source_refs.length > 0 ? "（来源：" + finding.source_refs.join("、") + "）" : "";
      lines.push("- " + finding.text + refs);
    }
  }
  if (brief.open_questions.length > 0) {
    lines.push("", "待确认：");
    for (const question of brief.open_questions) lines.push("- " + question);
  }
  return lines.join("\n");
}

export function WritingResearchPanel({
  writingId,
  initialTopic,
  onRunModel,
  onNotice,
  onUseBrief,
  onRefreshWriting,
  onSaveAndGenerateOutline,
  onStartWritingFromSources,
}: WritingResearchPanelProps) {
  const [topic, setTopic] = useState(initialTopic ?? "");
  const [searchChannel, setSearchChannel] = useState<SearchChannel>("web");
  const [queries, setQueries] = useState<string[]>([]);
  const [showQueries, setShowQueries] = useState(false);
  const [planBusy, setPlanBusy] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchStage, setSearchStage] = useState<string | null>(null);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [fetching, setFetching] = useState<string | null>(null);
  const [batchAdding, setBatchAdding] = useState(false);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [briefBusy, setBriefBusy] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [brief, setBrief] = useState<ResearchBriefView | null>(null);
  const [rawBrief, setRawBrief] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // 本稿已采纳来源清单（NotebookLM 风格 Sources 列表）
  const [adoptedList, setAdoptedList] = useState<WritingCollectItem[]>([]);
  const [adoptedUrls, setAdoptedUrls] = useState<Set<string>>(new Set());
  const [adoptedLoading, setAdoptedLoading] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  // 用户自传/添加来源（文件上传 / 网页链接 / 粘贴文本）
  const [addMode, setAddMode] = useState<AddSourceMode>(null);
  const [urlInput, setUrlInput] = useState("");
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteBody, setPasteBody] = useState("");
  const [addingLocal, setAddingLocal] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadAdoptedSources = useCallback(async () => {
    setAdoptedLoading(true);
    try {
      const data = await shell.writingCollectMaterials({ writing_id: writingId });
      const chosen = data.items.filter(
        (item) => item.kind === "material" && item.selected && Boolean(item.material_id),
      );
      setAdoptedList(chosen);
    } catch {
      // 不阻断主界面
    } finally {
      setAdoptedLoading(false);
    }
  }, [writingId]);

  useEffect(() => {
    setTopic("");
    setQueries([]);
    setShowQueries(false);
    setPlanBusy(false);
    setSearchBusy(false);
    setSearchStage(null);
    setSearchNote(null);
    setSearchError(null);
    setSources([]);
    setFetching(null);
    setBatchAdding(false);
    setBatchProgress(null);
    setExpanded(new Set());
    setBriefBusy(false);
    setBriefError(null);
    setBrief(null);
    setRawBrief(null);
    setSaving(false);
    setAddMode(null);
    setUrlInput("");
    setPasteTitle("");
    setPasteBody("");
    setAdoptedUrls(new Set());
    void loadAdoptedSources();
  }, [writingId, loadAdoptedSources]);

  useEffect(() => {
    if (initialTopic && initialTopic.trim()) {
      setTopic(initialTopic.trim());
    }
  }, [initialTopic]);

  const adoptedTitles = useMemo(
    () => new Set(adoptedList.map((item) => normKey(item.title)).filter(Boolean)),
    [adoptedList],
  );
  const isAlreadyAdopted = useCallback(
    (source: SourceItem) =>
      source.adopted ||
      (Boolean(source.url) && adoptedUrls.has(normKey(source.url))) ||
      (Boolean(source.title) && adoptedTitles.has(normKey(source.title))),
    [adoptedTitles, adoptedUrls],
  );

  const selectableSources = sources.filter((source) => !isAlreadyAdopted(source));
  const selectedCount = sources.filter((source) => source.selected && !isAlreadyAdopted(source)).length;
  const anySelectedCount = sources.filter((source) => source.selected).length;
  const busy = planBusy || searchBusy || briefBusy || batchAdding || addingLocal;

  function toggleExcerpt(key: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleSource(key: string) {
    setSources((previous) =>
      previous.map((source) =>
        source.key === key ? { ...source, selected: !source.selected } : source,
      ),
    );
  }

  function updateQuery(index: number, value: string) {
    setQueries((previous) => previous.map((query, i) => (i === index ? value : query)));
  }

  async function runWebQueries(cleanQueries: string[]) {
    setSearchBusy(true);
    setSearchError(null);
    setSearchNote(null);
    setSources([]);
    setBrief(null);
    setRawBrief(null);
    setSearchStage(`正在并发全网搜索（${cleanQueries.length} 组关键词）…`);
    const failures: string[] = [];
    const collected: SourceItem[] = [];
    const seenUrls = new Set<string>();
    const seenTitles = new Set<string>();

    // 并行顺手查一次本地知识库（零额外等待），让用户沉淀的个人知识优先浮现在来源列表顶部
    const kbPromise = topic.trim().length >= 4
      ? shell.knowledgeDeepQuery(topic.trim(), cleanQueries.slice(0, 3)).catch(() => null)
      : Promise.resolve(null);

    const [kbResult, settled] = await Promise.all([
      kbPromise,
      Promise.all(
        cleanQueries.map(async (query, queryIndex) => {
          try {
            const outcome = await shell.writingWebSearch({ query, max_results: 6 });
            return { ok: true as const, query, queryIndex, items: outcome.items };
          } catch (error) {
            return { ok: false as const, query, queryIndex, error: errText(error) };
          }
        }),
      ),
    ]);

    if (kbResult && kbResult.hits.length > 0) {
      kbResult.hits.slice(0, 5).forEach((hit, idx) => {
        const normTitle = normKey(hit.title || hit.file_name);
        if (normTitle) seenTitles.add(normTitle);
        const already = adoptedTitles.has(normTitle);
        collected.push({
          key: "KB-" + hit.relative_path,
          sourceId: "KB" + (idx + 1),
          title: hit.title || hit.file_name,
          url: "",
          snippet: hit.content.slice(0, 260),
          date: null,
          query: "个人知识库",
          selected: false,
          adopted: already,
          fullText: hit.content,
          channel: "knowledge",
          knowledgeId: hit.relative_path,
        });
      });
    }

    for (const res of settled) {
      if (!res.ok) {
        failures.push(res.query + "：" + res.error);
        continue;
      }
      res.items.forEach((item, itemIndex) => {
        const normUrl = (item.url ?? "").trim().toLowerCase();
        const normTitle = (item.title ?? "").trim().toLowerCase();
        if (normUrl && seenUrls.has(normUrl)) return;
        if (!normUrl && normTitle && seenTitles.has(normTitle)) return;
        if (normUrl) seenUrls.add(normUrl);
        if (normTitle) seenTitles.add(normTitle);
        const already =
          (normUrl && adoptedUrls.has(normUrl)) || (normTitle && adoptedTitles.has(normTitle));
        const key = "S" + (res.queryIndex + 1) + "-" + (itemIndex + 1);
        collected.push({
          ...item,
          key,
          sourceId: key,
          query: res.query,
          selected: false,
          adopted: Boolean(already),
          fullText: null,
          channel: "web",
        });
      });
    }

    setSources(collected.slice(0, 36));
    if (failures.length > 0 && collected.length === 0) {
      setSearchError("检索失败：" + failures.join("；"));
    } else if (failures.length > 0) {
      setSearchNote(`共找到 ${collected.length} 条去重结果（另有 ${failures.length} 条检索词超时/失败）`);
    } else if (collected.length === 0) {
      setSearchNote("没有搜到匹配结果，可以展开检索词微调后再搜。");
      setShowQueries(true);
    } else {
      setSearchNote(`共找到 ${collected.length} 条相关来源，勾选后可一键批量加入本稿。`);
    }
    setSearchStage(null);
    setSearchBusy(false);
  }

  /** 检索本地源（知识库 / 工作记录 / 工作任务），与全网结果共用同一套勾选项清单。 */
  async function runLocalSearch(channel: Exclude<SearchChannel, "web">) {
    const queryText = topic.trim();
    if (!queryText) {
      setSearchError("先输入关键词再检索。");
      return;
    }
    setSearchBusy(true);
    setSearchError(null);
    setSearchNote(null);
    setSources([]);
    setBrief(null);
    setRawBrief(null);
    setSearchStage(`正在检索${channel === "knowledge" ? "知识库" : channel === "worklog" ? "工作记录" : "工作任务"}…`);
    try {
      const collected: SourceItem[] = [];
      if (channel === "knowledge") {
        const data = await shell.writingCollectMaterials({
          writing_id: writingId,
          knowledge_hints: [queryText],
        });
        data.items.forEach((item, idx) => {
          if (item.kind !== "knowledge" || !item.knowledge_id) return;
          collected.push({
            key: "K-" + item.knowledge_id,
            sourceId: "K" + (idx + 1),
            title: item.title,
            url: "",
            snippet: item.content_summary,
            date: item.event_date,
            query: item.class_label || "知识库",
            selected: false,
            adopted: item.selected,
            fullText: null,
            channel: "knowledge",
            knowledgeId: item.knowledge_id,
          });
        });
      } else if (channel === "worklog") {
        const data = await shell.writingWorklogCandidates(queryText);
        data.items.forEach((item, idx) => {
          const already = adoptedTitles.has(normKey(item.title));
          collected.push({
            key: "W-" + item.record_id,
            sourceId: "W" + (idx + 1),
            title: item.title,
            url: "",
            snippet: item.summary,
            date: item.record_date,
            query: "工作记录",
            selected: false,
            adopted: already,
            fullText: null,
            channel: "worklog",
            recordId: item.record_id,
          });
        });
      } else {
        const data = await shell.writingTaskCandidates(queryText);
        data.items.forEach((item, idx) => {
          const already = adoptedTitles.has(normKey(item.title));
          collected.push({
            key: "T-" + item.task_id,
            sourceId: "T" + (idx + 1),
            title: item.title,
            url: "",
            snippet: item.progress_summary,
            date: null,
            query: "工作任务 · " + item.state,
            selected: false,
            adopted: already,
            fullText: null,
            channel: "task",
            taskId: item.task_id,
          });
        });
      }
      setSources(collected);
      setSearchNote(
        collected.length > 0
          ? `共找到 ${collected.length} 条本地结果，勾选后可一键批量加入本稿。`
          : "没有找到匹配的本地结果，换个关键词试试。",
      );
    } catch (error) {
      setSearchError("本地检索失败：" + errText(error));
    } finally {
      setSearchStage(null);
      setSearchBusy(false);
    }
  }

  /** NotebookLM 风格一步直达：AI 分析写作要求 → 拆出检索词 → 立刻自动全网搜索。 */
  async function analyzeAndSearch() {
    if (searchChannel !== "web") {
      await runLocalSearch(searchChannel);
      return;
    }
    const topicText = topic.trim();
    if (!topicText) {
      setSearchError("先写下你想写的主题或资料要求。");
      return;
    }
    setPlanBusy(true);
    setSearchError(null);
    setSearchNote(null);
    setSources([]);
    setBrief(null);
    setRawBrief(null);
    setSearchStage("AI 正在分析写作要求，拆解检索关键词…");
    let planQueries: string[] = [];
    try {
      const prompt = await shell.writingResearchPrompt({
        writing_id: writingId,
        topic: topicText,
        stage: "plan",
      });
      const raw = await onRunModel(prompt.prompt, "分析写作要求并规划检索", { fast: true });
      const applied = await shell.writingResearchApply(raw, "plan");
      planQueries = (applied.plan?.queries ?? []).map((q) => q.trim()).filter(Boolean);
      if (planQueries.length === 0) {
        // 兜底：若模型未按 JSON 返回检索词，直接用精简后的主题词搜索
        planQueries = [topicText.slice(0, 48)];
      }
      setQueries(planQueries);
    } catch (error) {
      setPlanBusy(false);
      setSearchStage(null);
      setSearchError("分析检索计划失败：" + errText(error));
      return;
    }
    setPlanBusy(false);
    await runWebQueries(planQueries);
  }

  async function executeSearch() {
    const cleanQueries = queries.map((query) => query.trim()).filter(Boolean);
    if (cleanQueries.length === 0) {
      setSearchError("先生成或填写检索词。");
      return;
    }
    await runWebQueries(cleanQueries);
  }

  async function readFullText(source: SourceItem) {
    if (!source.url || source.fullText || fetching) return;
    setFetching(source.key);
    setSearchError(null);
    try {
      const outcome = await shell.writingWebExtract(source.url);
      setSources((previous) =>
        previous.map((item) =>
          item.key === source.key
            ? { ...item, fullText: outcome.text, title: outcome.title || item.title }
            : item,
        ),
      );
      setExpanded((previous) => new Set(previous).add(source.key));
    } catch (error) {
      setSearchError("读取全文失败：" + errText(error));
    } finally {
      setFetching(null);
    }
  }

  /** 批量把勾选的搜索结果抓取正文并直接采纳为本稿来源（免审核，自动去重/跳过重复项）。 */
  async function batchAdoptSelected() {
    const targets = sources.filter((source) => source.selected && !isAlreadyAdopted(source));
    if (targets.length === 0 || batchAdding) return;
    setBatchAdding(true);
    setSearchError(null);
    const createdIds: string[] = [];
    const knowledgeIds: string[] = [];
    const adoptedKeys = new Set<string>();
    const skippedKeys = new Set<string>();
    let failedCount = 0;

    // 并发预抓取网页正文（最多 4 路并发），显著缩短批量导入等待时间
    const webTargets = targets.filter(
      (item) => (!item.channel || item.channel === "web") && !item.fullText && Boolean(item.url),
    );
    const extractedMap = new Map<string, string>();
    if (webTargets.length > 0) {
      setBatchProgress(`正在并发抓取 ${webTargets.length} 篇网页正文…`);
      let cursor = 0;
      const workerCount = Math.min(4, webTargets.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < webTargets.length) {
            const idx = cursor;
            cursor += 1;
            const current = webTargets[idx];
            if (!current?.url) continue;
            try {
              const page = await shell.writingWebExtract(current.url);
              if (page.text && page.text.trim()) {
                extractedMap.set(current.key, page.text.trim().slice(0, 20_000));
              }
            } catch {
              // 抓取失败自动回退摘要
            }
          }
        }),
      );
    }

    for (let i = 0; i < targets.length; i += 1) {
      const item = targets[i];
      setBatchProgress(`正在入库第 ${i + 1}/${targets.length} 条：${(item.title || item.url || "").slice(0, 22)}`);
      try {
        if (item.channel === "knowledge" && item.knowledgeId) {
          knowledgeIds.push(item.knowledgeId);
          adoptedKeys.add(item.key);
          continue;
        }
        if (item.channel === "worklog" && item.recordId) {
          const rec = await shell.workRecordRead(item.recordId);
          const content = (rec.body || item.snippet || item.title).trim();
          const created = await shell.materialCreate({
            title: (rec.title || item.title).slice(0, 200),
            content: content.slice(0, 20_000),
            material_type: "工作事实",
            source_type: "work_record",
            source_id: rec.id,
            source_quote: content.slice(0, 2000),
            source_location: "工作记录 " + rec.record_date,
            event_date: rec.record_date,
            tags: ["工作记录"],
          });
          await shell.materialReview(created.material_id, "confirm", "批量加入本稿来源");
          createdIds.push(created.material_id);
          adoptedKeys.add(item.key);
          continue;
        }
        if (item.channel === "task" && item.taskId) {
          const task = await shell.taskRead(item.taskId);
          const progress = task.progress
            .map((entry) => entry.text.trim())
            .filter((entry) => entry.length > 0);
          const content = [task.title, task.source_quote ?? "", ...progress]
            .filter((entry) => entry.trim().length > 0)
            .join("\n");
          const created = await shell.materialCreate({
            title: task.title.slice(0, 200),
            content: content.slice(0, 20_000),
            material_type: "工作事实",
            source_type: "task",
            source_id: task.id,
            source_quote: content.slice(0, 2000),
            source_location: "工作任务 " + task.state,
            event_date: task.due_date,
            tags: ["工作任务"],
          });
          await shell.materialReview(created.material_id, "confirm", "批量加入本稿来源");
          createdIds.push(created.material_id);
          adoptedKeys.add(item.key);
          continue;
        }

        const prefetched = extractedMap.get(item.key);
        let body = item.fullText?.trim() || item.snippet?.trim() || item.title;
        let extracted = Boolean(item.fullText);
        if (prefetched && prefetched.length > body.length) {
          body = prefetched;
          extracted = true;
        }
        const created = await shell.materialCreate({
          title: (item.title || hostOf(item.url) || "联网来源").slice(0, 200),
          content: body.slice(0, 20_000),
          material_type: "工作事实",
          source_type: "user",
          source_quote: body.slice(0, 2000),
          source_location: item.url ?? "全网搜索",
          event_date: item.date ?? new Date().toISOString().slice(0, 10),
          tags: [extracted ? "联网正文" : "全网搜索"],
        });
        await shell.materialReview(created.material_id, "confirm", "批量加入本稿来源");
        createdIds.push(created.material_id);
        adoptedKeys.add(item.key);
      } catch (err) {
        if (isDuplicateError(errText(err))) {
          skippedKeys.add(item.key);
          adoptedKeys.add(item.key);
        } else {
          failedCount += 1;
        }
      }
    }

    if (createdIds.length > 0 || knowledgeIds.length > 0) {
      try {
        await shell.writingSelectMaterials({
          writing_id: writingId,
          adopt_material_ids: createdIds.length > 0 ? createdIds : undefined,
          adopt_knowledge_ids: knowledgeIds.length > 0 ? knowledgeIds : undefined,
        });
        setSources((previous) =>
          previous.map((item) =>
            adoptedKeys.has(item.key) ? { ...item, adopted: true, selected: false } : item,
          ),
        );
        const newlyAdoptedUrls = targets
          .filter((t) => adoptedKeys.has(t.key) && t.url)
          .map((t) => normKey(t.url))
          .filter(Boolean);
        if (newlyAdoptedUrls.length > 0) {
          setAdoptedUrls((prev) => {
            const next = new Set(prev);
            newlyAdoptedUrls.forEach((u) => next.add(u));
            return next;
          });
        }
        await loadAdoptedSources();
        onRefreshWriting?.();
        const added = createdIds.length + knowledgeIds.length;
        const notes = [];
        if (skippedKeys.size > 0) notes.push(`跳过重复 ${skippedKeys.size} 条`);
        if (failedCount > 0) notes.push(`失败 ${failedCount} 条`);
        onNotice("ok", `已加入 ${added} 份来源到本稿${notes.length > 0 ? `（${notes.join("，")}）` : ""}`);
      } catch (error) {
        onNotice("err", "采纳来源到本稿失败：" + errText(error));
      }
    } else if (skippedKeys.size > 0) {
      setSources((previous) =>
        previous.map((item) =>
          skippedKeys.has(item.key) ? { ...item, adopted: true, selected: false } : item,
        ),
      );
      onNotice("ok", `所选 ${skippedKeys.size} 条内容已存在，已自动跳过重复导入。`);
    } else if (failedCount > 0) {
      onNotice("err", "所选来源均未能加入，请检查网络或重试。");
    }

    setBatchProgress(null);
    setBatchAdding(false);
  }

  /** 上传本地文件（支持多选 .md/.txt/.csv/.json/.html）直接加入本稿来源。 */
  async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0 || addingLocal) return;
    setAddingLocal(true);
    setSearchError(null);
    const createdIds: string[] = [];
    const failedNames: string[] = [];

    for (const file of files) {
      try {
        const text = (await file.text()).trim();
        if (!text) {
          failedNames.push(`${file.name}（内容为空）`);
          continue;
        }
        const title = file.name.replace(/\.[^.]+$/, "").slice(0, 160) || file.name;
        const created = await shell.materialCreate({
          title,
          content: text.slice(0, 20_000),
          material_type: "工作事实",
          source_type: "user",
          source_quote: text.slice(0, 2000),
          source_location: "本地上传 · " + file.name,
          event_date: new Date().toISOString().slice(0, 10),
          tags: ["本地上传"],
        });
        await shell.materialReview(created.material_id, "confirm", "上传本地来源");
        createdIds.push(created.material_id);
      } catch (error) {
        failedNames.push(`${file.name}（${errText(error)}）`);
      }
    }

    if (createdIds.length > 0) {
      try {
        await shell.writingSelectMaterials({
          writing_id: writingId,
          adopt_material_ids: createdIds,
        });
        await loadAdoptedSources();
        onRefreshWriting?.();
        onNotice(
          "ok",
          `已上传并加入 ${createdIds.length} 份本地来源${failedNames.length > 0 ? `；跳过：${failedNames.join("、")}` : ""}`,
        );
      } catch (error) {
        onNotice("err", "加入本稿失败：" + errText(error));
      }
    } else if (failedNames.length > 0) {
      onNotice("err", "未能读取文件：" + failedNames.join("、"));
    }
    setAddingLocal(false);
  }

  /** 粘贴网页 URL 直接抓正文并加入本稿来源。 */
  async function addUrlSource() {
    const raw = urlInput.trim();
    if (!raw || addingLocal) return;
    setAddingLocal(true);
    setSearchError(null);
    try {
      const page = await shell.writingWebExtract(raw);
      const body = page.text?.trim() || "";
      if (!body) throw new Error("该网页未能提取出正文，可改用「贴笔记」直接粘贴。");
      const title = (page.title?.trim() || hostOf(raw) || raw).slice(0, 200);
      const created = await shell.materialCreate({
        title,
        content: body.slice(0, 16_000),
        material_type: "工作事实",
        source_type: "user",
        source_quote: body.slice(0, 2000),
        source_location: raw,
        event_date: new Date().toISOString().slice(0, 10),
        tags: ["网页链接"],
      });
      await shell.materialReview(created.material_id, "confirm", "添加网页来源");
      await shell.writingSelectMaterials({
        writing_id: writingId,
        adopt_material_ids: [created.material_id],
      });
      setAdoptedUrls((prev) => {
        const next = new Set(prev);
        next.add(normKey(raw));
        return next;
      });
      setUrlInput("");
      setAddMode(null);
      await loadAdoptedSources();
      onRefreshWriting?.();
      onNotice("ok", `已抓取并加入来源：${title}`);
    } catch (error) {
      setSearchError("抓取网页失败：" + errText(error));
    } finally {
      setAddingLocal(false);
    }
  }

  /** 直接粘贴文本/笔记加入本稿来源。 */
  async function addPasteSource() {
    const body = pasteBody.trim();
    if (!body || addingLocal) return;
    setAddingLocal(true);
    setSearchError(null);
    try {
      const firstLine = body.split("\n").find((line) => line.trim())?.trim() ?? "手工笔记";
      const title = (pasteTitle.trim() || firstLine).slice(0, 160);
      const created = await shell.materialCreate({
        title,
        content: body.slice(0, 20_000),
        material_type: "工作事实",
        source_type: "user",
        source_quote: body.slice(0, 2000),
        source_location: "用户粘贴",
        event_date: new Date().toISOString().slice(0, 10),
        tags: ["手工来源"],
      });
      await shell.materialReview(created.material_id, "confirm", "粘贴来源");
      await shell.writingSelectMaterials({
        writing_id: writingId,
        adopt_material_ids: [created.material_id],
      });
      setPasteTitle("");
      setPasteBody("");
      setAddMode(null);
      await loadAdoptedSources();
      onRefreshWriting?.();
      onNotice("ok", `已加入来源：${title}`);
    } catch (error) {
      setSearchError("加入来源失败：" + errText(error));
    } finally {
      setAddingLocal(false);
    }
  }

  async function removeAdoptedSource(materialId: string) {
    if (removingId) return;
    setRemovingId(materialId);
    try {
      await shell.writingSelectMaterials({
        writing_id: writingId,
        exclude_material_ids: [materialId],
      });
      await loadAdoptedSources();
      onRefreshWriting?.();
    } catch (error) {
      onNotice("err", "移出失败：" + errText(error));
    } finally {
      setRemovingId(null);
    }
  }

  async function synthesize() {
    const topicText = topic.trim();
    const selected = sources.filter((source) => source.selected);
    if (!topicText) {
      setBriefError("先写一个研究主题。");
      return;
    }
    if (selected.length === 0) {
      setBriefError("先勾选至少一条搜索结果。");
      return;
    }
    setBriefBusy(true);
    setBriefError(null);
    try {
      const prompt = await shell.writingResearchPrompt({
        writing_id: writingId,
        topic: topicText,
        stage: "synthesize",
      });
      const material = selected
        .map((source) => {
          const body = source.fullText ?? source.snippet ?? "";
          return "【" + source.sourceId + "】" + source.title + "\n" + source.url + "\n" + body.slice(0, 4000);
        })
        .join("\n\n");
      const composed = prompt.prompt + "\n\n## 已收集研究材料\n" + material;
      const raw = await onRunModel(composed, "合成研究简报");
      const applied = await shell.writingResearchApply(raw, "synthesize");
      const briefView = projectBrief(applied.brief);
      setBrief(briefView);
      setRawBrief(briefView ? null : raw.trim());
      if (!briefView && !raw.trim()) throw new Error("模型没有返回研究简报。");
    } catch (error) {
      setBriefError("研究简报没有生成：" + errText(error));
    } finally {
      setBriefBusy(false);
    }
  }

  const briefText = useMemo(
    () => briefToText(brief, topic.trim(), rawBrief),
    [brief, rawBrief, topic],
  );

  async function saveAsMaterial(andGenerateOutline = false) {
    if (!briefText.trim() || saving) return;
    setSaving(true);
    try {
      const created = await shell.materialCreate({
        title: (topic.trim() || "专题研究").slice(0, 80) + " · 研究简报",
        content: briefText,
        material_type: "工作事实",
        source_type: "user",
        source_quote: briefText.slice(0, 2000),
        source_location: "专题研究 · " + topic.trim(),
        event_date: new Date().toISOString().slice(0, 10),
        tags: ["专题研究"],
      });
      await shell.materialReview(created.material_id, "confirm", "研究简报一键入本稿");
      await shell.writingSelectMaterials({
        writing_id: writingId,
        adopt_material_ids: [created.material_id],
      });
      await loadAdoptedSources();
      onRefreshWriting?.();
      if (andGenerateOutline && onSaveAndGenerateOutline) {
        onNotice("ok", "研究简报已加入本稿来源，正在为你生成大纲…");
        await onSaveAndGenerateOutline();
      } else {
        onNotice("ok", "研究简报已加入本稿来源。");
      }
    } catch (error) {
      onNotice("err", "存为本稿来源失败：" + errText(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="wd-assist-panel wd-research-panel" data-writing-research-panel="">
      {/* ===== 第一区：本稿已选来源（NotebookLM 风格 Sources 清单 + 上传/链接/贴笔记） ===== */}
      <div className="rounded-lg border border-outline-variant/45 bg-surface-container-low/50 p-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <strong className="text-[12.5px] text-on-surface">
            本稿来源（{adoptedList.length}）
          </strong>
          <span className="ml-auto" />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".txt,.md,.markdown,.csv,.json,.html,.htm"
            className="hidden"
            onChange={(e) => void handleFileUpload(e)}
            data-writing-source-file-input=""
          />
          <button
            type="button"
            className="wr-text-button"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
            title="支持多选本地 .md / .txt / .csv / .json / .html 文件"
            data-writing-source-upload=""
          >
            + 上传文件
          </button>
          <button
            type="button"
            className="wr-text-button"
            disabled={busy}
            onClick={() => setAddMode(addMode === "url" ? null : "url")}
            data-writing-source-url-toggle=""
          >
            + 网页链接
          </button>
          <button
            type="button"
            className="wr-text-button"
            disabled={busy}
            onClick={() => setAddMode(addMode === "paste" ? null : "paste")}
            data-writing-source-paste-toggle=""
          >
            + 贴笔记
          </button>
        </div>

        {addMode === "url" ? (
          <div className="mt-2 flex items-center gap-1.5">
            <input
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void addUrlSource();
                }
              }}
              placeholder="粘贴网页链接（https://...），自动抓取正文"
              className="min-w-0 flex-1 rounded-lg border border-outline-variant/45 bg-white px-2.5 py-1 text-[11.5px] text-on-surface focus:outline-none focus:ring-1 focus:ring-primary/30"
              data-writing-source-url-input=""
            />
            <button
              type="button"
              className="wr-primary-button shrink-0"
              disabled={addingLocal || !urlInput.trim()}
              onClick={() => void addUrlSource()}
            >
              {addingLocal ? "抓取中…" : "加入"}
            </button>
          </div>
        ) : null}

        {addMode === "paste" ? (
          <div className="mt-2 space-y-1.5">
            <input
              type="text"
              value={pasteTitle}
              onChange={(e) => setPasteTitle(e.target.value)}
              placeholder="来源标题（可选）"
              className="w-full rounded-lg border border-outline-variant/45 bg-white px-2.5 py-1 text-[11.5px] text-on-surface focus:outline-none focus:ring-1 focus:ring-primary/30"
            />
            <textarea
              rows={3}
              value={pasteBody}
              onChange={(e) => setPasteBody(e.target.value)}
              placeholder="粘贴参考正文、账单数据或自己的笔记，直接加入本稿来源…"
              className="w-full rounded-lg border border-outline-variant/45 bg-white px-2.5 py-1.5 text-[11.5px] leading-relaxed text-on-surface focus:outline-none focus:ring-1 focus:ring-primary/30"
            />
            <div className="flex justify-end gap-2">
              <button type="button" className="wr-text-button" onClick={() => setAddMode(null)}>
                取消
              </button>
              <button
                type="button"
                className="wr-primary-button"
                disabled={addingLocal || !pasteBody.trim()}
                onClick={() => void addPasteSource()}
              >
                {addingLocal ? "加入中…" : "加入本稿来源"}
              </button>
            </div>
          </div>
        ) : null}

        {adoptedLoading && adoptedList.length === 0 ? (
          <p className="mt-1.5 text-[11px] text-outline">正在读取本稿来源…</p>
        ) : adoptedList.length === 0 ? (
          <p className="mt-1.5 text-[11px] text-outline">
            还没有来源。可以在下方让 AI 全网搜索后批量勾选加入，或直接点上方上传文件 / 粘贴链接。
          </p>
        ) : (
          <ul className="mt-2 space-y-1" data-writing-adopted-sources="">
            {adoptedList.map((item) => (
              <li
                key={item.material_id ?? item.title}
                className="flex items-center gap-1.5 rounded-lg bg-white/80 px-2 py-1 text-[11.5px]"
              >
                <span className="min-w-0 flex-1 truncate text-on-surface" title={item.title}>
                  {item.title}
                </span>
                {item.material_id ? (
                  <button
                    type="button"
                    className="wr-text-button shrink-0 text-[11px] text-outline"
                    disabled={removingId === item.material_id}
                    onClick={() => void removeAdoptedSource(item.material_id!)}
                    title="从本稿来源移出"
                  >
                    {removingId === item.material_id ? "…" : "移出"}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {adoptedList.length > 0 && onStartWritingFromSources ? (
          <div className="mt-2.5 flex items-center gap-2">
            <button
              type="button"
              className="wr-primary-button flex-1"
              disabled={busy}
              onClick={() =>
                void onStartWritingFromSources(
                  topic.trim(),
                  adoptedList.map((item) => item.title),
                )
              }
              data-writing-start-from-sources=""
            >
              基于这 {adoptedList.length} 份来源开始写作
            </button>
          </div>
        ) : null}
      </div>

      {/* ===== 第二区：搜索来源（全网 / 知识库 / 工作记录 / 工作任务） ===== */}
      <div className="wd-assist-panel-head mt-3">
        <strong>搜索来源</strong>
        <span className="ml-auto text-[11px] text-outline">
          {sources.length > 0 ? `已找到 ${sources.length} 条` : "选定渠道后搜索"}
        </span>
      </div>

      <div className="mb-1.5 flex flex-wrap gap-1" role="tablist" aria-label="搜索渠道">
        {(
          [
            ["web", "全网"],
            ["knowledge", "知识库"],
            ["worklog", "工作记录"],
            ["task", "工作任务"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={searchChannel === key}
            onClick={() => {
              setSearchChannel(key);
              setSearchError(null);
            }}
            className={
              searchChannel === key
                ? "rounded-[6px] bg-primary/12 px-2.5 py-0.5 text-[11px] font-medium text-primary"
                : "rounded-[6px] px-2.5 py-0.5 text-[11px] text-outline hover:bg-surface-container-high/60"
            }
          >
            {label}
          </button>
        ))}
      </div>

      <label className="wd-research-field">
        <textarea
          className="wd-research-topic"
          rows={2}
          value={topic}
          placeholder={
            searchChannel === "web"
              ? "说出你的写作要求或想查的方向（例如：2026年12月大模型排名变化、GPT-6.3 与国产模型对比）"
              : "输入关键词搜索本地" +
                (searchChannel === "knowledge"
                  ? "知识库"
                  : searchChannel === "worklog"
                    ? "工作记录"
                    : "工作任务")
          }
          onChange={(event) => setTopic(event.target.value)}
          data-writing-research-topic=""
        />
      </label>

      <div className="wd-research-actions">
        <button
          type="button"
          className="wr-primary-button"
          disabled={busy || !topic.trim()}
          onClick={() => void analyzeAndSearch()}
          data-writing-research-plan=""
        >
          {searchChannel !== "web"
            ? searchBusy
              ? "检索中…"
              : "搜索本地来源"
            : planBusy
              ? "AI 分析要求中…"
              : searchBusy
                ? "全网搜索中…"
                : "AI 分析并全网搜索"}
        </button>
        {searchChannel === "web" && queries.length > 0 ? (
          <button
            type="button"
            className="wr-text-button"
            disabled={busy}
            onClick={() => setShowQueries((v) => !v)}
          >
            {showQueries ? "收起检索词" : `调整检索词（${queries.length}）`}
          </button>
        ) : null}
      </div>

      {searchStage ? (
        <p className="wd-research-note" role="status">
          {searchStage}
        </p>
      ) : null}
      {searchError ? (
        <p className="wd-assist-error" role="status">
          {searchError}
        </p>
      ) : null}

      {queries.length > 0 && showQueries ? (
        <div className="wd-research-queries" data-writing-research-plan-list="">
          <span className="wd-research-label">AI 拆解的检索词（可微调后重搜）</span>
          {queries.map((query, index) => (
            <div className="wd-research-query-row" key={index}>
              <span className="mono">{String(index + 1).padStart(2, "0")}</span>
              <input
                className="wd-research-query"
                value={query}
                onChange={(event) => updateQuery(index, event.target.value)}
                data-writing-research-query=""
              />
              <button
                type="button"
                className="wr-text-button"
                disabled={busy}
                onClick={() => setQueries((previous) => previous.filter((_, i) => i !== index))}
                aria-label="移除这条检索词"
              >
                移除
              </button>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="wr-text-button"
              disabled={busy || queries.length >= 6}
              onClick={() => setQueries((previous) => [...previous, ""])}
              data-writing-research-add-query=""
            >
              + 加一条
            </button>
            <button
              type="button"
              className="wr-ghost-button ml-auto"
              disabled={busy || queries.every((query) => !query.trim())}
              onClick={() => void executeSearch()}
              data-writing-research-search=""
            >
              按检索词重搜
            </button>
          </div>
        </div>
      ) : null}

      {searchNote ? <p className="wd-research-note">{searchNote}</p> : null}

      {/* ===== 第三区：搜索结果名称列表 + 批量勾选加入本稿 ===== */}
      {sources.length > 0 ? (
        <div className="wd-assist-cards" data-writing-research-sources="">
          <div className="wd-research-source-head">
            <span className="wd-research-label">搜索结果（勾选后批量加入本稿）</span>
            <button
              type="button"
              className="wr-text-button ml-auto"
              disabled={selectableSources.length === 0 || busy}
              onClick={() => {
                const allChecked =
                  selectableSources.length > 0 && selectedCount === selectableSources.length;
                setSources((previous) =>
                  previous.map((source) =>
                    isAlreadyAdopted(source) ? source : { ...source, selected: !allChecked },
                  ),
                );
              }}
            >
              {selectableSources.length > 0 && selectedCount === selectableSources.length
                ? "全不选"
                : "全选"}
            </button>
            <span className="mono">
              {selectedCount}/{sources.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="wr-primary-button flex-1"
              disabled={busy || selectedCount === 0}
              onClick={() => void batchAdoptSelected()}
              data-writing-research-batch-adopt=""
            >
              {batchAdding
                ? "正在加入…"
                : selectedCount > 0
                  ? `批量加入本稿来源（${selectedCount} 条）`
                  : "勾选下方结果后批量加入"}
            </button>
            <button
              type="button"
              className="wr-ghost-button shrink-0"
              disabled={busy || anySelectedCount === 0}
              onClick={() => void synthesize()}
              data-writing-research-synthesize=""
              title="将勾选的搜索结果先提炼为一份结构化研究简报"
            >
              {briefBusy ? "合成中…" : "合成简报"}
            </button>
          </div>

          {batchProgress ? (
            <p className="wd-research-note" role="status">
              {batchProgress}
            </p>
          ) : null}

          {sources.map((source) => {
            const isOpen = expanded.has(source.key);
            const domain = hostOf(source.url) || (source.channel && source.channel !== "web" ? source.query : "");
            const adopted = isAlreadyAdopted(source);
            return (
              <article
                className="wd-assist-card"
                key={source.key}
                data-writing-research-source={source.key}
              >
                <div className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    checked={adopted ? true : source.selected}
                    disabled={adopted || batchAdding}
                    onChange={() => toggleSource(source.key)}
                    aria-label={`选择来源 ${source.title || source.url}`}
                  />
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      className="w-full text-left text-[12.5px] font-medium leading-snug text-on-surface hover:underline"
                      onClick={() => toggleExcerpt(source.key)}
                    >
                      {source.title || source.url}
                    </button>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-outline">
                      {domain ? <span>{domain}</span> : null}
                      {source.date ? <span>{source.date}</span> : null}
                      {adopted ? (
                        <span className="font-medium text-primary">已在来源中</span>
                      ) : null}
                      {source.url ? (
                        <a
                          href={source.url}
                          target="_blank"
                          rel="noreferrer"
                          className="ml-auto hover:underline"
                        >
                          原文
                        </a>
                      ) : null}
                      <button
                        type="button"
                        className="wr-text-button text-[11px]"
                        onClick={() =>
                          source.fullText
                            ? toggleExcerpt(source.key)
                            : isOpen
                              ? toggleExcerpt(source.key)
                              : void readFullText(source)
                        }
                        disabled={fetching === source.key}
                        data-writing-research-extract=""
                      >
                        {fetching === source.key
                          ? "读取中…"
                          : isOpen
                            ? "收起"
                            : "预览"}
                      </button>
                    </div>
                    {isOpen ? (
                      <div className="wd-research-excerpt mt-1.5">
                        {(source.fullText ?? source.snippet ?? "").slice(0, 3000)}
                      </div>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}

      {briefError ? (
        <p className="wd-assist-error" role="status">
          {briefError}
        </p>
      ) : null}

      {brief || rawBrief ? (
        <div className="wd-assist-brief" data-writing-research-brief="">
          <span className="wd-research-label">研究简报</span>
          {brief ? (
            <>
              <p>{brief.summary}</p>
              {brief.findings.length > 0 ? (
                <ul className="wd-research-findings">
                  {brief.findings.map((finding, index) => (
                    <li key={index}>
                      {finding.text}
                      {finding.source_refs.length > 0 ? (
                        <span className="wd-research-refs">（{finding.source_refs.join("、")}）</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {brief.open_questions.length > 0 ? (
                <p className="wd-research-open">待确认：{brief.open_questions.join("；")}</p>
              ) : null}
            </>
          ) : (
            <p>{rawBrief}</p>
          )}
          <div className="wd-research-actions">
            {onSaveAndGenerateOutline ? (
              <button
                type="button"
                className="wr-primary-button"
                disabled={saving}
                onClick={() => void saveAsMaterial(true)}
                data-writing-research-save-outline=""
              >
                {saving ? "处理中…" : "存入本稿并生成大纲"}
              </button>
            ) : null}
            <button
              type="button"
              className={onSaveAndGenerateOutline ? "wr-ghost-button" : "wr-primary-button"}
              disabled={saving}
              onClick={() => void saveAsMaterial(false)}
              data-writing-research-save=""
            >
              {saving ? "保存中…" : "加入本稿来源"}
            </button>
            <button
              type="button"
              className="wr-ghost-button"
              onClick={() => onUseBrief(briefText)}
              data-writing-research-use=""
            >
              带入对话讨论
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
