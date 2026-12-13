// 专题研究面板（OD-WT-816 / 评估 6E）。
//
// 四步：主题 → 检索计划 → 逐条联网检索（可读全文）→ 合成研究简报。
// 模型调用与停止由助手侧栏的 onRunModel 统一处理；宿主只负责提示词与输出契约。
// 研究结果不自动改写正文：用户可存为素材（待审核），或带着简报回到助手对话。
// 宿主 synthesize 提示词只接收主题，因此来源材料由本面板按用户勾选拼入模型输入；
// 不改后端命令，也不把来源静默落盘。

import { useEffect, useMemo, useState } from "react";

import { shell } from "../api";
import type { WritingResearchApplied, WritingWebSearchItem } from "../types";

export interface WritingResearchPanelProps {
  writingId: string;
  initialTopic?: string;
  /** 助手侧栏的统一模型调用：轮询、停止与模型设置都在那里。 */
  onRunModel: (prompt: string, label: string) => Promise<string>;
  onNotice: (kind: "ok" | "err", text: string) => void;
  /** 把简报带回助手对话，由用户决定是否拟大纲或改正文。 */
  onUseBrief: (text: string) => void;
  /** 简报入本稿素材包后刷新写作台数据。 */
  onRefreshWriting?: () => void;
  /** 简报存入并采纳进本稿后，直接触发大纲生成。 */
  onSaveAndGenerateOutline?: () => Promise<void> | void;
}

interface SourceItem extends WritingWebSearchItem {
  key: string;
  sourceId: string;
  query: string;
  selected: boolean;
  fullText: string | null;
}

interface ResearchBriefView {
  summary: string;
  findings: Array<{ text: string; source_refs: string[] }>;
  open_questions: string[];
}

function errText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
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
}: WritingResearchPanelProps) {
  const [topic, setTopic] = useState(initialTopic ?? "");
  const [queries, setQueries] = useState<string[]>([]);
  const [planBusy, setPlanBusy] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [fetching, setFetching] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [briefBusy, setBriefBusy] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [brief, setBrief] = useState<ResearchBriefView | null>(null);
  const [rawBrief, setRawBrief] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setTopic("");
    setQueries([]);
    setPlanBusy(false);
    setSearchBusy(false);
    setSearchNote(null);
    setSearchError(null);
    setSources([]);
    setFetching(null);
    setExpanded(new Set());
    setBriefBusy(false);
    setBriefError(null);
    setBrief(null);
    setRawBrief(null);
    setSaving(false);
  }, [writingId]);

  useEffect(() => {
    if (initialTopic && initialTopic.trim()) {
      setTopic(initialTopic.trim());
    }
  }, [initialTopic]);

  const selectedCount = sources.filter((source) => source.selected).length;
  const busy = planBusy || searchBusy || briefBusy;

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
      previous.map((source) => (source.key === key ? { ...source, selected: !source.selected } : source)),
    );
  }

  function updateQuery(index: number, value: string) {
    setQueries((previous) => previous.map((query, i) => (i === index ? value : query)));
  }

  async function generatePlan() {
    const topicText = topic.trim();
    if (!topicText) {
      setSearchError("先写一个研究主题。");
      return;
    }
    setPlanBusy(true);
    setSearchError(null);
    setSearchNote(null);
    setSources([]);
    setBrief(null);
    setRawBrief(null);
    try {
      const prompt = await shell.writingResearchPrompt({
        writing_id: writingId,
        topic: topicText,
        stage: "plan",
      });
      const raw = await onRunModel(prompt.prompt, "生成检索计划");
      const applied = await shell.writingResearchApply(raw, "plan");
      const planQueries = applied.plan?.queries ?? [];
      if (planQueries.length === 0) throw new Error("模型没有返回检索词。");
      setQueries(planQueries);
    } catch (error) {
      setSearchError("检索计划没有生成：" + errText(error));
    } finally {
      setPlanBusy(false);
    }
  }

  async function executeSearch() {
    const cleanQueries = queries.map((query) => query.trim()).filter(Boolean);
    if (cleanQueries.length === 0) {
      setSearchError("先生成或填写检索词。");
      return;
    }
    setSearchBusy(true);
    setSearchError(null);
    setSearchNote(null);
    setSources([]);
    setBrief(null);
    setRawBrief(null);
    const failures: string[] = [];
    const collected: SourceItem[] = [];
    for (let queryIndex = 0; queryIndex < cleanQueries.length; queryIndex += 1) {
      const query = cleanQueries[queryIndex];
      try {
        const outcome = await shell.writingWebSearch({ query, max_results: 6 });
        outcome.items.forEach((item, itemIndex) => {
          const key = "S" + (queryIndex + 1) + "-" + (itemIndex + 1);
          collected.push({
            ...item,
            key,
            sourceId: key,
            query,
            selected: false,
            fullText: null,
          });
        });
      } catch (error) {
        failures.push(query + "：" + errText(error));
      }
    }
    setSources(collected.slice(0, 36));
    if (failures.length > 0) {
      setSearchNote("有 " + failures.length + " 条检索失败：" + failures.join("；"));
    } else if (collected.length === 0) {
      setSearchNote("检索没有返回结果，可换检索词再试。");
    }
    setSearchBusy(false);
  }

  async function readFullText(source: SourceItem) {
    if (!source.url || source.fullText || fetching) return;
    setFetching(source.key);
    setSearchError(null);
    try {
      const outcome = await shell.writingWebExtract(source.url);
      setSources((previous) =>
        previous.map((item) =>
          item.key === source.key ? { ...item, fullText: outcome.text, title: outcome.title || item.title } : item,
        ),
      );
      setExpanded((previous) => new Set(previous).add(source.key));
    } catch (error) {
      setSearchError("读取全文失败：" + errText(error));
    } finally {
      setFetching(null);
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
      setBriefError("先勾选至少一条来源。");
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
      onRefreshWriting?.();
      if (andGenerateOutline && onSaveAndGenerateOutline) {
        onNotice("ok", "研究简报已加入本稿资料，正在为你生成大纲…");
        await onSaveAndGenerateOutline();
      } else {
        onNotice("ok", "研究简报已存入并采纳进本稿资料，无需再去素材库审核。");
      }
    } catch (error) {
      onNotice("err", "存为本稿资料失败：" + errText(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="wd-assist-panel wd-research-panel" data-writing-research-panel="">
      <div className="wd-assist-panel-head">
        <strong>专题研究</strong>
        <span className="ml-auto">
          {brief ? "简报已生成" : queries.length > 0 ? queries.length + " 条检索词" : "待开始"}
        </span>
      </div>

      <label className="wd-research-field">
        <span>研究主题</span>
        <textarea
          className="wd-research-topic"
          rows={2}
          value={topic}
          placeholder="例如：集团数字化转型进展与评估指标"
          onChange={(event) => setTopic(event.target.value)}
          data-writing-research-topic=""
        />
      </label>

      <div className="wd-research-actions">
        <button
          type="button"
          className="wr-primary-button"
          disabled={busy || !topic.trim()}
          onClick={() => void generatePlan()}
          data-writing-research-plan=""
        >
          {planBusy ? "生成中…" : "生成检索计划"}
        </button>
        {queries.length > 0 ? (
          <button
            type="button"
            className="wr-ghost-button"
            disabled={busy || queries.every((query) => !query.trim())}
            onClick={() => void executeSearch()}
            data-writing-research-search=""
          >
            {searchBusy ? "检索中…" : "执行检索"}
          </button>
        ) : null}
      </div>

      {searchError ? <p className="wd-assist-error" role="status">{searchError}</p> : null}

      {queries.length > 0 ? (
        <div className="wd-research-queries" data-writing-research-plan-list="">
          <span className="wd-research-label">检索词（可改）</span>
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
          <button
            type="button"
            className="wr-text-button"
            disabled={busy || queries.length >= 6}
            onClick={() => setQueries((previous) => [...previous, ""])}
            data-writing-research-add-query=""
          >
            加一条
          </button>
        </div>
      ) : null}

      {searchNote ? <p className="wd-research-note">{searchNote}</p> : null}

      {sources.length > 0 ? (
        <div className="wd-assist-cards" data-writing-research-sources="">
          <div className="wd-research-source-head">
            <span className="wd-research-label">来源（勾选后再合成）</span>
            <button
              type="button"
              className="wr-text-button ml-auto"
              onClick={() =>
                setSources((previous) =>
                  previous.map((source) => ({ ...source, selected: selectedCount !== previous.length })),
                )
              }
            >
              {selectedCount === sources.length ? "全不选" : "全选"}
            </button>
            <span className="mono">{selectedCount}/{sources.length}</span>
          </div>
          {sources.map((source) => (
            <article
              className="wd-assist-card"
              key={source.key}
              data-writing-research-source={source.key}
            >
              <div className="wd-assist-card-head">
                <label className="wd-research-check">
                  <input
                    type="checkbox"
                    checked={source.selected}
                    onChange={() => toggleSource(source.key)}
                  />
                  <span className="mono">{source.sourceId}</span>
                </label>
                <span className="wd-assist-card-source" title={source.query}>
                  {source.query}
                </span>
                {source.date ? <span className="wd-assist-card-date">{source.date}</span> : null}
              </div>
              <h3>{source.title || source.url}</h3>
              <p>{source.fullText ?? source.snippet}</p>
              <div className="wd-assist-card-foot">
                {source.url ? (
                  <a href={source.url} target="_blank" rel="noreferrer">
                    打开来源
                  </a>
                ) : null}
                {source.fullText ? (
                  <button
                    type="button"
                    className="wr-text-button"
                    onClick={() => toggleExcerpt(source.key)}
                  >
                    {expanded.has(source.key) ? "收起全文" : "查看全文"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="wr-text-button"
                    disabled={!source.url || fetching !== null}
                    onClick={() => void readFullText(source)}
                    data-writing-research-extract=""
                  >
                    {fetching === source.key ? "读取中…" : "读取全文"}
                  </button>
                )}
              </div>
              {source.fullText && expanded.has(source.key) ? (
                <div className="wd-research-excerpt">{source.fullText.slice(0, 4000)}</div>
              ) : null}
            </article>
          ))}
          <button
            type="button"
            className="wr-primary-button"
            disabled={busy || selectedCount === 0}
            onClick={() => void synthesize()}
            data-writing-research-synthesize=""
          >
            {briefBusy ? "合成中…" : "合成简报"}
          </button>
        </div>
      ) : null}

      {briefError ? <p className="wd-assist-error" role="status">{briefError}</p> : null}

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
              {saving ? "保存中…" : "仅存入本稿资料"}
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
