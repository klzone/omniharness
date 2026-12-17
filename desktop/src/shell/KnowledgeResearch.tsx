/** KUI-05 AI 研究工作台。
 *
 * 独立轻量面板：范围与检索结果在左，研究对话在右。复用首页对话的底层链路
 * （composeConversationPrompt、host.submitTask 与知识检索函数），不搬运 HomeChat。
 * 研究上下文固定使用 knowledge-research 线程键，与首页对话线程隔离；消息只保存在
 * 组件内存里，切页后不进入历史会话。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { host, shell } from "../api";
import type { Scene } from "./Dock";
import { Icon } from "../components/Icon";
import { composeConversationPrompt } from "../conversationPrompt";
import { currentEngineSubmitDecision } from "../engineAdmission";
import {
  knowledgeContextStore,
  topicTitleFromPath,
  type KnowledgeContextState,
} from "../knowledgeContextStore";
import { requestKnowledgeFocus } from "../knowledgeNavigation";
import {
  KNOWLEDGE_MAX_CARDS,
  KNOWLEDGE_MAX_HITS,
  buildKnowledgeContext,
  citationsFromHits,
  filterKnowledgeHits,
  knowledgeContextFor,
  knowledgeNoticeText,
  knowledgeSearchKeyword,
  knowledgeTierNoticeText,
  type KnowledgeCitation,
} from "../knowledgeRetrieval";
import {
  RESEARCH_THREAD_ID,
  planKnowledgeResearchSend,
  researchBudgetView,
  researchContextIsEmpty,
  researchTopicForNote,
  researchTopicNotes,
  researchTopics,
} from "../knowledgeResearch";
import {
  DEFAULT_EFFORT_KEY,
  effortEvidenceFromLoaded,
  gatedReasoningEffort,
} from "../modelEffortEvidence";
import { MarkdownText } from "./MarkdownText";
import { ModelPicker, type ModelRouteGroup } from "./ModelPicker";
import { ContextIndicator } from "./ContextIndicator";
import {
  TERMINAL_STATES,
  type AdmissionFacts,
  type EngineModelCatalog,
  type KnowledgeDeepQueryResponse,
  type KnowledgeVaultIndex,
  type KnowledgeVaultNote,
  type KnowledgeVaultScan,
  type KnowledgeVaultSearchResponse,
} from "../types";

const WIKI_TYPE_OPTIONS = ["topic", "entity", "method", "case", "summary", "question", "concept"] as const;

const WIKI_TYPE_LABELS: Record<string, string> = {
  topic: "主题",
  entity: "实体",
  method: "方法",
  case: "案例",
  summary: "总结",
  question: "问题",
  concept: "概念",
};

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

let messageSeq = 0;
function nextMessageId(): string {
  messageSeq += 1;
  return `research-${messageSeq}`;
}

interface ResearchMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  citations?: KnowledgeCitation[];
  notice?: string | null;
  error?: string | null;
  pending?: boolean;
}

type SideData =
  | { kind: "deep"; deep: KnowledgeDeepQueryResponse }
  | { kind: "fast"; search: KnowledgeVaultSearchResponse; cardCount: number };

function roleLabel(role: string | undefined): string {
  if (role === "adjacent") return "邻接";
  if (role === "entity") return "实体";
  return "命中";
}

function roleBadgeClass(role: string | undefined): string {
  if (role === "adjacent") return "bg-amber-50 text-amber-800";
  if (role === "entity") return "bg-violet-50 text-violet-700";
  return "bg-[color:var(--od-neu-accent-soft)] text-[color:var(--od-neu-accent-ink)]";
}

function scopeSummary(state: KnowledgeContextState): string {
  if (state.scope === "topic") {
    return state.topic_paths.map(topicTitleFromPath).filter(Boolean).join("、") || "未选择主题";
  }
  if (state.scope === "knowledge") {
    return topicTitleFromPath(state.knowledge_paths[0] ?? "") || "未选择知识点";
  }
  if (state.scope === "multi") return `${state.topic_paths.length} 个主题`;
  if (state.scope === "filtered") {
    return [
      state.filters.tags.length > 0 ? `标签 ${state.filters.tags.join("、")}` : "",
      state.filters.wiki_types.length > 0 ? `类型 ${state.filters.wiki_types.join("、")}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return "整个知识库";
}

export interface KnowledgeResearchProps {
  index: KnowledgeVaultIndex | null;
  scan: KnowledgeVaultScan | null;
  onNavigate?: (scene: Scene) => void;
  /** 切到 Explorer 并定位引用路径；source=true 时只读定位。 */
  onOpenCitation?: (relativePath: string, options?: { source?: boolean }) => void;
  /** 跳到治理可查看区；只切换页面，不写新记录。 */
  onOpenGovernance?: () => void;
}

export function KnowledgeResearch({
  index,
  scan,
  onNavigate,
  onOpenCitation,
  onOpenGovernance,
}: KnowledgeResearchProps) {
  const notes = index?.notes ?? [];
  const topics = useMemo(() => researchTopics(index?.notes ?? []), [index]);

  const context = useSyncExternalStore(
    knowledgeContextStore.subscribe,
    () => knowledgeContextStore.getContextFor(RESEARCH_THREAD_ID),
  );

  /** 研究页挂载期间把 store 当前线程指到研究键；离开时恢复，避免影响首页线程。 */
  useEffect(() => {
    const previous = knowledgeContextStore.getThreadId();
    knowledgeContextStore.setThread(RESEARCH_THREAD_ID);
    return () => {
      knowledgeContextStore.setThread(previous);
    };
  }, []);

  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [tagDraft, setTagDraft] = useState(context.filters.tags.join(", "));
  const [typeDraft, setTypeDraft] = useState<string[]>(context.filters.wiki_types);

  useEffect(() => {
    setTagDraft(context.filters.tags.join(", "));
    setTypeDraft(context.filters.wiki_types);
  }, [context.filters.tags, context.filters.wiki_types]);

  const activeTopic =
    context.scope === "topic"
      ? (context.topic_paths[0] ?? "")
      : context.scope === "knowledge"
        ? researchTopicForNote(notes, context.knowledge_paths[0] ?? "")
        : "";
  const topicPoints = useMemo(
    () => researchTopicNotes(index?.notes ?? [], activeTopic),
    [index, activeTopic],
  );
  const selectedKnowledgePath =
    context.scope === "knowledge" ? (context.knowledge_paths[0] ?? "") : "";

  const selectTopic = (path: string) => {
    if (!path) {
      knowledgeContextStore.setContext({
        scope: "global",
        topic_paths: [],
        knowledge_paths: [],
        filters: { tags: [], wiki_types: [] },
        locked: false,
      });
      return;
    }
    knowledgeContextStore.setContext({
      scope: "topic",
      topic_paths: [path],
      knowledge_paths: [],
      filters: context.filters,
    });
  };

  const selectKnowledgePoint = (path: string) => {
    if (!path) {
      if (activeTopic) selectTopic(activeTopic);
      return;
    }
    knowledgeContextStore.setContext({
      scope: "knowledge",
      knowledge_paths: [path],
      topic_paths: [],
      filters: context.filters,
    });
  };

  const applyFilters = () => {
    const tags = tagDraft
      .split(/[,，\s]+/)
      .map((tag) => tag.trim())
      .filter(Boolean);
    knowledgeContextStore.setContext({
      scope: tags.length === 0 && typeDraft.length === 0 ? "global" : "filtered",
      topic_paths: [],
      knowledge_paths: [],
      filters: { tags, wiki_types: typeDraft },
    });
  };

  const toggleWikiType = (value: string) => {
    setTypeDraft((prev) =>
      prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value],
    );
  };

  const [facts, setFacts] = useState<AdmissionFacts | null>(null);
  const factsRef = useRef<AdmissionFacts | null>(null);
  factsRef.current = facts;
  const [admissionError, setAdmissionError] = useState<string | null>(null);
  const [modelRoutes, setModelRoutes] = useState<ModelRouteGroup[]>([]);
  const modelRoutesRef = useRef<ModelRouteGroup[]>([]);
  modelRoutesRef.current = modelRoutes;
  const [modelCatalog, setModelCatalog] = useState<EngineModelCatalog | null>(null);
  const modelCatalogRef = useRef<EngineModelCatalog | null>(null);
  modelCatalogRef.current = modelCatalog;
  const [engineProfile, setEngineProfile] = useState("");
  const engineProfileRef = useRef("");
  engineProfileRef.current = engineProfile;
  const [modelEffort, setModelEffort] = useState(DEFAULT_EFFORT_KEY);
  const modelEffortRef = useRef(modelEffort);
  modelEffortRef.current = modelEffort;
  const [modelBusy, setModelBusy] = useState(false);
  const [modelNote, setModelNote] = useState<string | null>(null);

  const refreshFacts = useCallback(async () => {
    try {
      const status = await host.admissionStatus();
      if (status.facts) {
        setFacts(status.facts);
        setAdmissionError(
          status.facts.allowed
            ? null
            : (status.block_reason ?? status.facts.category_reason ?? "模型权限未开启。"),
        );
      } else {
        setAdmissionError(status.error?.message ?? "无法读取模型端点信息。");
      }
    } catch (error) {
      setAdmissionError(errText(error));
    }
  }, []);

  const loadModelData = useCallback(async () => {
    const [catalog, routes] = await Promise.allSettled([
      shell.listEngineModels(),
      shell.listModelRoutes(),
    ]);
    if (catalog.status === "fulfilled") {
      setModelCatalog(catalog.value);
    } else {
      setModelCatalog({ available: false, channel: "web-api", reason: String(catalog.reason) });
    }
    if (routes.status === "fulfilled") {
      setModelRoutes(routes.value.profiles ?? []);
      setEngineProfile(routes.value.engine_profile ?? "");
    } else {
      setModelRoutes([]);
      setEngineProfile("");
    }
  }, []);

  useEffect(() => {
    void refreshFacts();
    void loadModelData();
  }, [refreshFacts, loadModelData]);

  const selectModel = useCallback(async (profile: string, provider: string, model: string) => {
    const sourceProfile = profile.trim() || engineProfileRef.current.trim();
    if (!sourceProfile) {
      setModelNote("没有读到引擎 Profile，无法切换模型。");
      return;
    }
    setModelBusy(true);
    setModelNote(null);
    try {
      const evidence = effortEvidenceFromLoaded({
        catalog: modelCatalogRef.current,
        routes: modelRoutesRef.current,
        sourceProfile,
        provider,
        model,
      });
      const requested =
        gatedReasoningEffort(modelEffortRef.current, evidence) ?? DEFAULT_EFFORT_KEY;
      const result = await shell.setModelRoute({
        sourceProfile,
        provider,
        model,
        reasoningEffort: requested,
      });
      setModelEffort(result.reasoningEffort || DEFAULT_EFFORT_KEY);
      setModelNote(result.advisory ?? `已切到 ${provider} / ${model}。`);
      await refreshFacts();
      await loadModelData();
    } catch (error) {
      setModelNote("切换失败：" + errText(error));
    } finally {
      setModelBusy(false);
    }
  }, [refreshFacts, loadModelData]);

  const [messages, setMessages] = useState<ResearchMessage[]>([]);
  const messagesRef = useRef<ResearchMessage[]>([]);
  messagesRef.current = messages;
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [sendNote, setSendNote] = useState<string | null>(null);
  const [sideData, setSideData] = useState<SideData | null>(null);
  const [knowledgeMeta, setKnowledgeMeta] = useState<{
    mode: "fast" | "deep";
    used: number | null;
    cap: number | null;
  } | null>(null);
  const sendSeqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const patchMessage = useCallback((id: string, patch: Partial<ResearchMessage>) => {
    setMessages((prev) =>
      prev.map((message) => (message.id === id ? { ...message, ...patch } : message)),
    );
  }, []);

  const send = async () => {
    const text = input.trim();
    if (!text || busyRef.current) return;
    const decision = currentEngineSubmitDecision(text);
    if (!decision.allowed) {
      setSendNote(decision.reason);
      return;
    }
    if (facts && !facts.allowed) {
      setSendNote(admissionError ?? "模型权限未开启，本次未提交。");
      return;
    }

    const requestContext = knowledgeContextStore.getContextFor(RESEARCH_THREAD_ID);
    const plan = planKnowledgeResearchSend(text, requestContext);
    const history = messages
      .filter((message) => message.role === "user" || message.text.trim().length > 0)
      .map((message) => ({ role: message.role, text: message.text }));
    const firstName = nextMessageId();
    const assistantId = nextMessageId();
    setMessages((prev) => [
      ...prev,
      { id: firstName, role: "user", text },
      { id: assistantId, role: "assistant", text: "", pending: true },
    ]);
    setInput("");
    setSendNote(null);
    setBusy(true);
    busyRef.current = true;
    const seq = ++sendSeqRef.current;
    setSideData(null);
    setKnowledgeMeta(null);

    let citations: KnowledgeCitation[] = [];
    let notice: string | null = null;
    try {
      let knowledgeContext: string | null = null;
      if (plan.mode === "deep") {
        try {
          const deep = await shell.knowledgeDeepQuery(text, plan.payload.topic_hints);
          const assembled = knowledgeContextFor(null, [], deep);
          knowledgeContext = assembled.context;
          citations = assembled.citations;
          notice = knowledgeTierNoticeText(
            plan.classification,
            citations.length,
            deep.gaps,
            deep.sources_trace.filter((source) => source.excerpt.trim().length > 0).length,
          );
          if (seq === sendSeqRef.current) {
            setSideData({ kind: "deep", deep });
            setKnowledgeMeta({ mode: "deep", used: deep.budget_used, cap: deep.budget_cap });
          }
        } catch (error) {
          notice = "知识库深度检索失败：" + errText(error) + "；本轮未注入知识库上下文。";
          if (seq === sendSeqRef.current) {
            setSideData(null);
            setKnowledgeMeta({ mode: "deep", used: null, cap: null });
          }
        }
      } else {
        if (seq === sendSeqRef.current) {
          setKnowledgeMeta({ mode: "fast", used: null, cap: null });
        }
        const keyword = knowledgeSearchKeyword(text);
        try {
          if (!keyword) {
            notice = "没有可检索的关键词；本轮未注入知识库上下文。";
          } else {
            const search = await shell.knowledgeVaultSearch({
              keyword,
              tags: plan.payload.filters.tags,
              properties: [],
              wiki_type: plan.payload.filters.wiki_type || undefined,
            });
            const cardHits = filterKnowledgeHits(search.hits);
            const hits = cardHits.slice(0, KNOWLEDGE_MAX_HITS);
            if (cardHits.length === 0) {
              notice = knowledgeNoticeText(search.hits.length, 0, 0);
            } else {
              const usedNotes: KnowledgeVaultNote[] = [];
              for (const hit of hits.slice(0, KNOWLEDGE_MAX_CARDS)) {
                try {
                  usedNotes.push(await shell.knowledgeVaultReadNote(hit.relative_path));
                } catch {
                  // 单张卡读不到时保留命中摘要，不放弃整轮检索。
                }
              }
              knowledgeContext = buildKnowledgeContext(hits, usedNotes);
              citations = citationsFromHits(hits.slice(0, KNOWLEDGE_MAX_CARDS), KNOWLEDGE_MAX_CARDS);
              notice = knowledgeNoticeText(search.hits.length, cardHits.length, citations.length);
            }
            if (seq === sendSeqRef.current) {
              setSideData({ kind: "fast", search, cardCount: cardHits.length });
              setKnowledgeMeta({ mode: "fast", used: null, cap: null });
            }
          }
        } catch (error) {
          notice = "知识库检索失败：" + errText(error) + "；本轮未注入知识库上下文。";
          if (seq === sendSeqRef.current) {
            setSideData(null);
            setKnowledgeMeta({ mode: "fast", used: null, cap: null });
          }
        }
      }

      if (seq !== sendSeqRef.current || !aliveRef.current) return;
      patchMessage(assistantId, { notice });

      const prep = await shell.prepareWorkspaceDir();
      if (!prep.ok || !prep.workspace_dir) {
        throw new Error(prep.error ?? "宿主未返回可用的工作目录。");
      }
      const promptText = composeConversationPrompt({
        preset: null,
        turns: history,
        current: text,
        continuation: false,
        knowledgeContext,
      });
      const factsNow = factsRef.current;
      const evidence = effortEvidenceFromLoaded({
        catalog: modelCatalogRef.current,
        routes: modelRoutesRef.current,
        sourceProfile: engineProfileRef.current,
        provider: factsNow?.provider ?? null,
        model: factsNow?.model ?? null,
      });
      const receipt = await host.submitTask({
        promptText,
        workspaceDir: prep.workspace_dir,
        intent: undefined,
        userInputText: text,
        reasoningEffort: gatedReasoningEffort(modelEffortRef.current, evidence),
        effortEvidence: evidence,
        provider: factsNow?.provider ?? null,
        model: factsNow?.model ?? null,
      });

      let status = await host.taskStatus(receipt.omni_task_id);
      for (
        let attempt = 0;
        attempt < 600 && !TERMINAL_STATES.includes(status.status);
        attempt += 1
      ) {
        await sleep(1000);
        if (seq !== sendSeqRef.current || !aliveRef.current) return;
        status = await host.taskStatus(receipt.omni_task_id);
      }
      if (!TERMINAL_STATES.includes(status.status)) {
        throw new Error("任务长时间未结束（" + status.status + "）。");
      }
      if (status.status !== "succeeded") {
        throw new Error(
          "任务未成功：" + status.status + (status.note ? "；" + status.note : ""),
        );
      }
      const result = await host.taskResult(receipt.omni_task_id);
      if (!result.content.trim()) {
        throw new Error("模型没有返回结果。");
      }
      if (seq !== sendSeqRef.current || !aliveRef.current) return;
      patchMessage(assistantId, { text: result.content, citations, notice, pending: false });
    } catch (error) {
      if (seq === sendSeqRef.current && aliveRef.current) {
        patchMessage(assistantId, {
          error: errText(error),
          citations,
          notice,
          pending: false,
        });
      }
    } finally {
      if (seq === sendSeqRef.current) {
        setBusy(false);
        busyRef.current = false;
      }
    }
  };

  const openCitation = (citation: KnowledgeCitation) => {
    requestKnowledgeFocus(citation.relative_path);
    onNavigate?.("knowledge");
    onOpenCitation?.(citation.relative_path, { source: citation.kind === "source" });
  };

  const openSource = (rawPath: string) => {
    if (!rawPath) return;
    requestKnowledgeFocus(rawPath);
    onNavigate?.("knowledge");
    onOpenCitation?.(rawPath, { source: true });
  };

  const budget =
    sideData?.kind === "deep"
      ? researchBudgetView(sideData.deep.budget_used, sideData.deep.budget_cap)
      : null;
  const injectedEmpty =
    sideData?.kind === "deep" ? researchContextIsEmpty(sideData.deep) : false;

  const mainPanel = (
    <main className="flex min-h-0 flex-1 flex-col gap-2.5">
      <ResearchHeader
        notesCount={index ? index.notes.length : scan ? scan.files.length : null}
        meta={knowledgeMeta}
        modelNote={modelNote}
        facts={facts}
        modelRoutes={modelRoutes}
        modelCatalog={modelCatalog}
        engineProfile={engineProfile}
        modelEffort={modelEffort}
        modelBusy={modelBusy || busy}
        onSelectModel={(profile, provider, model) => void selectModel(profile, provider, model)}
        onSelectEffort={setModelEffort}
        onModify={() => setPanelCollapsed(false)}
        admissionError={admissionError}
      />
      <ResearchConversation
        messages={messages}
        input={input}
        busy={busy}
        sendNote={sendNote}
        onInput={setInput}
        onSend={() => void send()}
        onOpenCitation={openCitation}
      />
    </main>
  );

  if (panelCollapsed) {
    return (
      <section className="flex min-h-0 flex-1 gap-2.5" data-testid="knowledge-research-workspace">
        <aside className="flex w-10 flex-none flex-col items-center gap-2 rounded-[16px] bg-[color:var(--od-neu-surface)] py-3 shadow-[var(--od-neu-raise-1)]">
          <button
            type="button"
            className="rounded-lg p-1.5 text-[color:var(--od-neu-ink-3)] hover:text-primary"
            onClick={() => setPanelCollapsed(false)}
            aria-label="展开范围与检索侧板"
            data-testid="research-panel-expand"
          >
            <Icon name="chevron-down" className="h-4 w-4" />
          </button>
          <span className="mt-1 text-[10px] tracking-[0.18em] text-[color:var(--od-neu-ink-3)] [writing-mode:vertical-rl]">
            范围与检索
          </span>
        </aside>
        {mainPanel}
      </section>
    );
  }

  return (
    <section className="flex min-h-0 flex-1 gap-2.5" data-testid="knowledge-research-workspace">
      <aside
        className="flex w-[286px] flex-none flex-col gap-2 overflow-y-auto rounded-[16px] bg-[color:var(--od-neu-surface)] p-3 shadow-[var(--od-neu-raise-1)]"
        aria-label="研究范围与最近检索"
        data-testid="research-side-panel"
      >
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] font-medium text-[color:var(--od-neu-ink)]">研究范围</span>
          {context.locked ? (
            <span className="rounded-full bg-[color:var(--od-neu-accent-soft)] px-1.5 py-px text-[9.5px] text-[color:var(--od-neu-accent-ink)]">
              已锁定
            </span>
          ) : null}
          <button
            type="button"
            className="ml-auto rounded p-0.5 text-[color:var(--od-neu-ink-3)] hover:text-primary"
            onClick={() => setPanelCollapsed(true)}
            aria-label="收起侧板"
            data-testid="research-panel-collapse"
          >
            <Icon name="chevron-up" className="h-3.5 w-3.5" />
          </button>
        </div>

        <label className="flex flex-col gap-1 text-[10px] text-[color:var(--od-neu-ink-3)]">
          主题
          <select
            className="rounded-lg border border-outline-variant/60 bg-surface px-2 py-1 text-[11.5px] text-on-surface"
            value={context.scope === "topic" ? (context.topic_paths[0] ?? "") : activeTopic}
            onChange={(event) => selectTopic(event.target.value)}
            data-testid="research-topic-select"
          >
            <option value="">整个知识库</option>
            {topics.map((topic) => (
              <option key={topic.relative_path} value={topic.relative_path}>
                {topicTitleFromPath(topic.relative_path)}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[10px] text-[color:var(--od-neu-ink-3)]">
          知识点
          <select
            className="rounded-lg border border-outline-variant/60 bg-surface px-2 py-1 text-[11.5px] text-on-surface disabled:opacity-45"
            value={selectedKnowledgePath}
            onChange={(event) => selectKnowledgePoint(event.target.value)}
            disabled={!activeTopic || topicPoints.length === 0}
            data-testid="research-point-select"
          >
            <option value="">
              {activeTopic ? `整个主题（${topicPoints.length} 个知识点）` : "先选择主题"}
            </option>
            {topicPoints.map((point) => (
              <option key={point.relative_path} value={point.relative_path}>
                {topicTitleFromPath(point.relative_path)}
              </option>
            ))}
          </select>
        </label>

        <div className="flex flex-col gap-1">
          <span className="text-[10px] text-[color:var(--od-neu-ink-3)]">标签筛选</span>
          <div className="flex gap-1">
            <input
              value={tagDraft}
              onChange={(event) => setTagDraft(event.target.value)}
              placeholder="迎检, 档案"
              className="min-w-0 flex-1 rounded-lg border border-outline-variant/60 bg-surface px-2 py-1 text-[11.5px] text-on-surface placeholder:text-outline"
              data-testid="research-tags-input"
            />
            <button
              type="button"
              className="rounded-lg border border-outline-variant/60 px-2 py-1 text-[10.5px] text-on-surface-variant hover:border-primary hover:text-primary"
              onClick={applyFilters}
              data-testid="research-filter-apply"
            >
              应用筛选
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1">
          {WIKI_TYPE_OPTIONS.map((value) => {
            const active = typeDraft.includes(value);
            return (
              <button
                key={value}
                type="button"
                onClick={() => toggleWikiType(value)}
                aria-pressed={active}
                className={
                  "rounded-full px-2 py-0.5 text-[10px] transition-colors " +
                  (active
                    ? "bg-[color:var(--od-neu-accent-soft)] text-[color:var(--od-neu-accent-ink)]"
                    : "border border-outline-variant/50 text-[color:var(--od-neu-ink-3)] hover:text-primary")
                }
                data-testid={`research-type-${value}`}
              >
                {WIKI_TYPE_LABELS[value] ?? value}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 border-t border-outline-variant/20 pt-1.5">
          <span className="min-w-0 flex-1 truncate text-[10px] text-[color:var(--od-neu-ink-3)]">
            当前：{scopeSummary(context)}
          </span>
          <button
            type="button"
            className="rounded border border-outline-variant/60 px-1.5 py-px text-[9.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
            onClick={() => knowledgeContextStore.setContext({ locked: !context.locked })}
            disabled={context.scope === "global"}
            data-testid="research-lock-toggle"
          >
            {context.locked ? "解除锁定" : "锁定"}
          </button>
          <button
            type="button"
            className="rounded border border-outline-variant/60 px-1.5 py-px text-[9.5px] text-on-surface-variant hover:border-primary hover:text-primary disabled:opacity-45"
            onClick={() => knowledgeContextStore.clearContextFor(RESEARCH_THREAD_ID)}
            disabled={context.scope === "global"}
            data-testid="research-scope-clear"
          >
            解除范围
          </button>
        </div>

        <div className="mt-1 border-t border-outline-variant/25 pt-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-medium text-[color:var(--od-neu-ink)]">本轮检索</span>
            {knowledgeMeta ? (
              <span className="rounded-full bg-surface-container px-1.5 py-px text-[9.5px] text-on-surface-variant">
                {knowledgeMeta.mode === "deep" ? "深度档" : "快速档"}
              </span>
            ) : null}
          </div>
          {!sideData ? (
            <p className="mt-1.5 text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
              {index
                ? `${index.notes.length} 篇笔记已在关系索引中。发送后这里显示本轮命中、回溯与缺口。`
                : scan
                  ? `读取到 ${scan.files.length} 个文件，但关系索引尚未构建。发送后仍会检索，侧板只显示命中。`
                  : "发送后这里显示本轮命中、回溯与缺口。"}
            </p>
          ) : sideData.kind === "fast" ? (
            <div className="mt-1.5 flex flex-col gap-1.5" data-testid="research-fast-hits">
              <p className="text-[10px] text-[color:var(--od-neu-ink-3)]">
                命中 {sideData.search.hits.length} 条，知识卡 {sideData.cardCount} 张
              </p>
              {sideData.search.budget_exhausted ? (
                <p className="rounded bg-amber-50 px-1.5 py-1 text-[10px] text-amber-800">检索预算已用尽，结果可能不完整。</p>
              ) : null}
              {sideData.search.hits_truncated ? (
                <p className="rounded bg-amber-50 px-1.5 py-1 text-[10px] text-amber-800">命中已截断。</p>
              ) : null}
              {sideData.search.hits.length === 0 ? (
                <p className="text-[10.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
                  知识库没有命中相关条目，本轮未注入知识库上下文。
                </p>
              ) : (
                sideData.search.hits.slice(0, 8).map((hit) => (
                  <button
                    key={hit.relative_path}
                    type="button"
                    onClick={() => openSource(hit.relative_path)}
                    className="rounded-lg border border-outline-variant/40 bg-surface px-2 py-1 text-left hover:border-primary/50"
                    title={hit.relative_path}
                  >
                    <span className="block truncate text-[10.5px] text-on-surface">{hit.file_name}</span>
                    <span className="mono block truncate text-[9px] text-outline">
                      {hit.wiki_type || "未分类"} · 命中 {hit.keyword_hits}
                    </span>
                  </button>
                ))
              )}
            </div>
          ) : (
            <div className="mt-1.5 flex flex-col gap-2" data-testid="research-deep-hits">
              {injectedEmpty ? (
                <div className="rounded-lg bg-amber-50/70 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-800" data-testid="research-empty-context">
                  未注入知识库上下文。知识库没有命中相关条目，也没有返回检索缺口。
                </div>
              ) : null}

              <div className="flex flex-col gap-1">
                <span className="text-[9.5px] uppercase tracking-wide text-outline">命中</span>
                {sideData.deep.hits.length === 0 ? (
                  <p className="text-[10px] text-[color:var(--od-neu-ink-3)]">没有命中页。</p>
                ) : (
                  sideData.deep.hits.slice(0, 6).map((page) => (
                    <button
                      key={page.relative_path}
                      type="button"
                      onClick={() => openSource(page.relative_path)}
                      className="flex items-center gap-1.5 rounded-lg border border-outline-variant/40 bg-surface px-2 py-1 text-left hover:border-primary/50"
                      title={page.relative_path}
                    >
                      <span className={"rounded px-1 py-px text-[9px] " + roleBadgeClass(page.role)}>
                        {roleLabel(page.role)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[10.5px] text-on-surface">{page.title}</span>
                      {page.truncated ? (
                        <span className="rounded bg-amber-50 px-1 text-[8.5px] text-amber-800">截断</span>
                      ) : null}
                      <span className="mono text-[9px] text-outline">{page.chars}</span>
                    </button>
                  ))
                )}
              </div>

              {sideData.deep.adjacency.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className="text-[9.5px] uppercase tracking-wide text-outline">邻接</span>
                  {sideData.deep.adjacency.slice(0, 6).map((edge, indexItem) => (
                    <p key={`${edge.from_path}-${edge.kind}-${indexItem}`} className="text-[9.5px] leading-snug text-[color:var(--od-neu-ink-3)]">
                      <span className="truncate">{edge.from_path}</span> → <span>{edge.to_path}</span>
                      <span className="ml-1 text-outline">{edge.kind === "backlink" ? "反链" : "出链"}</span>
                    </p>
                  ))}
                </div>
              ) : null}

              {sideData.deep.sources_trace.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className="text-[9.5px] uppercase tracking-wide text-outline">原文回溯</span>
                  {sideData.deep.sources_trace.slice(0, 6).map((source) => (
                    <button
                      key={source.source_id + source.wiki_path}
                      type="button"
                      className="rounded-lg border border-outline-variant/40 bg-surface px-2 py-1 text-left hover:border-primary/50 disabled:opacity-60"
                      onClick={() => openSource(source.raw_path)}
                      disabled={!source.raw_path}
                      title={source.raw_path || source.status}
                    >
                      <span className="mono block truncate text-[9.5px] text-primary">{source.source_id || "（无编号）"}</span>
                      <span className="mono block truncate text-[9px] text-outline">{source.raw_path || "（未解析原文）"}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="flex flex-col gap-1">
                <span className="text-[9.5px] uppercase tracking-wide text-outline">缺口</span>
                {sideData.deep.gaps.length === 0 ? (
                  <p className="text-[10px] text-[color:var(--od-neu-ink-3)]">未发现检索缺口。</p>
                ) : (
                  <>
                    {sideData.deep.gaps.slice(0, 6).map((gap) => (
                      <p key={gap} className="rounded bg-amber-50/60 px-1.5 py-1 text-[10px] leading-relaxed text-amber-900">
                        {gap}
                      </p>
                    ))}
                    {onOpenGovernance ? (
                      <button
                        type="button"
                        className="self-start rounded border border-outline-variant/60 px-2 py-px text-[9.5px] text-on-surface-variant hover:border-primary hover:text-primary"
                        onClick={onOpenGovernance}
                        data-testid="research-open-governance"
                      >
                        查看治理
                      </button>
                    ) : null}
                  </>
                )}
              </div>

              {budget && budget.percent !== null ? (
                <div className="flex flex-col gap-1" data-testid="research-budget">
                  <div className="flex items-center gap-1 text-[9.5px] text-outline">
                    <span>预算</span>
                    <span className={"mono ml-auto " + (budget.warn ? "text-amber-700" : "text-on-surface-variant")}>
                      {budget.used}/{budget.cap} · {budget.percent}%
                    </span>
                  </div>
                  <div className="h-1 overflow-hidden rounded-full bg-surface-container">
                    <div
                      className={"h-full rounded-full " + (budget.warn ? "bg-amber-500" : "bg-primary")}
                      style={{ width: `${budget.percent}%` }}
                    />
                  </div>
                  {budget.warn ? (
                    <p className="text-[9.5px] text-amber-800">预算已超过 90%，本轮上下文可能被截断。</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </div>
      </aside>

      {mainPanel}
    </section>
  );
}

function ResearchHeader({
  notesCount,
  meta,
  modelNote,
  facts,
  modelRoutes,
  modelCatalog,
  engineProfile,
  modelEffort,
  modelBusy,
  onSelectModel,
  onSelectEffort,
  onModify,
  admissionError,
}: {
  notesCount: number | null;
  meta: { mode: "fast" | "deep"; used: number | null; cap: number | null } | null;
  modelNote: string | null;
  facts: AdmissionFacts | null;
  modelRoutes: ModelRouteGroup[];
  modelCatalog: EngineModelCatalog | null;
  engineProfile: string;
  modelEffort: string;
  modelBusy: boolean;
  onSelectModel: (profile: string, provider: string, model: string) => void;
  onSelectEffort: (effort: string) => void;
  onModify: () => void;
  admissionError: string | null;
}) {
  return (
    <header className="flex-none rounded-[16px] bg-[color:var(--od-neu-surface)] px-4 py-3 shadow-[var(--od-neu-raise-1)]">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-headline-md text-[18px] font-bold text-[color:var(--od-neu-ink)]">AI 研究</h2>
        <span className="text-[10px] text-[color:var(--od-neu-ink-3)]">研究对话不进入历史会话</span>
        {notesCount !== null ? (
          <span className="rounded-full bg-surface-container px-2 py-px mono text-[9.5px] text-on-surface-variant">
            {notesCount} 篇
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-2">
          {modelNote ? (
            <span className="max-w-[260px] truncate text-[10px] text-on-surface-variant" role="status" data-testid="research-model-note">
              {modelNote}
            </span>
          ) : null}
          <ModelPicker
            currentProvider={facts?.provider ?? null}
            currentModel={facts?.model ?? null}
            groups={modelRoutes}
            catalog={modelCatalog}
            engineProfile={engineProfile}
            effort={modelEffort}
            busy={modelBusy}
            loading={modelRoutes.length === 0 && !modelCatalog}
            dropUp={false}
            onSelectModel={onSelectModel}
            onSelectEffort={onSelectEffort}
          />
        </div>
      </div>
      <div className="mt-2">
        <ContextIndicator
          compact
          threadId={RESEARCH_THREAD_ID}
          mode={meta?.mode ?? null}
          budgetUsed={meta?.used ?? null}
          budgetCap={meta?.cap ?? null}
          onModify={onModify}
        />
      </div>
      {admissionError ? (
        <p className="mt-1.5 text-[10.5px] leading-relaxed text-amber-800" role="status">
          {admissionError}
        </p>
      ) : null}
    </header>
  );
}

function ResearchConversation({
  messages,
  input,
  busy,
  sendNote,
  onInput,
  onSend,
  onOpenCitation,
}: {
  messages: ResearchMessage[];
  input: string;
  busy: boolean;
  sendNote: string | null;
  onInput: (value: string) => void;
  onSend: () => void;
  onOpenCitation: (citation: KnowledgeCitation) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-[16px] bg-[color:var(--od-neu-surface)] shadow-[var(--od-neu-raise-1)]">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center px-4">
            <p className="max-w-[420px] text-center text-[11.5px] leading-relaxed text-[color:var(--od-neu-ink-3)]">
              选择左侧范围后直接提问。研究页每次发送都会检索知识库，深度档还会回溯原文并报告缺口。
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {messages.map((message) =>
              message.role === "user" ? (
                <div key={message.id} className="flex justify-end">
                  <div className="max-w-[78%] rounded-[12px] bg-[color:var(--od-neu-sunken)] px-3 py-2 text-[12px] leading-relaxed text-on-surface">
                    {message.text}
                  </div>
                </div>
              ) : (
                <article key={message.id} className="flex max-w-[85%] flex-col gap-1.5" data-testid="research-answer">
                  {message.text.trim() ? (
                    <div className="rounded-[12px] bg-surface-container-low px-3 py-2 text-[12.5px] leading-relaxed text-on-surface">
                      <MarkdownText text={message.text} />
                    </div>
                  ) : message.pending ? (
                    <p className="flex items-center gap-1.5 rounded-[12px] bg-surface-container-low px-3 py-2 text-[11.5px] text-[color:var(--od-neu-ink-3)]">
                      <Icon name="spark" className="h-3.5 w-3.5" />
                      正在检索并生成…
                    </p>
                  ) : null}
                  {message.error ? (
                    <p className="rounded-[10px] bg-amber-50 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-900" role="alert">
                      {message.error}
                    </p>
                  ) : null}
                  {message.notice ? (
                    <p className="text-[10px] leading-relaxed text-[color:var(--od-neu-ink-3)]">{message.notice}</p>
                  ) : null}
                  {message.citations && message.citations.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5" data-testid="research-citations">
                      <span className="text-[9.5px] text-outline">引用</span>
                      {message.citations.map((citation) => (
                        <button
                          key={citation.relative_path}
                          type="button"
                          className="inline-flex items-center gap-1 rounded-full bg-surface-container px-2 py-0.5 text-[10.5px] text-primary transition-colors hover:bg-surface-container-high"
                          onClick={() => onOpenCitation(citation)}
                          title={citation.relative_path}
                          data-testid="research-citation"
                          data-citation-kind={citation.kind ?? "wiki"}
                        >
                          <Icon name="note" className="h-3 w-3" />
                          {citation.kind === "source" ? (
                            <span className="mono rounded bg-amber-50 px-1 text-[8.5px] text-amber-800">原文</span>
                          ) : null}
                          <span className="max-w-[180px] truncate">{citation.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </article>
              ),
            )}
          </div>
        )}
      </div>
      <div className="border-t border-outline-variant/25 px-3 py-2.5">
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={input}
            onChange={(event) => onInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                onSend();
              }
            }}
            placeholder="问一个知识问题，例如：专项检查的频次是怎么规定的？"
            className="min-h-[54px] min-w-0 flex-1 resize-none rounded-[12px] plate-soft-inset px-3 py-2 text-[12.5px] leading-relaxed text-on-surface placeholder:text-outline focus:outline-none"
            data-testid="research-input"
          />
          <button
            type="button"
            onClick={onSend}
            disabled={busy || !input.trim()}
            className="neu-send-btn flex h-9 w-9 flex-none items-center justify-center rounded-[8px] bg-primary text-on-primary transition-colors hover:bg-primary-container disabled:cursor-not-allowed disabled:opacity-40"
            aria-label={busy ? "正在生成" : "发送研究问题"}
            data-testid="research-send"
          >
            <Icon name={busy ? "stop" : "arrow-up"} className="h-4 w-4" />
          </button>
        </div>
        {sendNote ? (
          <p className="mt-1.5 text-[10.5px] leading-relaxed text-amber-800" role="status">
            {sendNote}
          </p>
        ) : null}
      </div>
    </div>
  );
}
