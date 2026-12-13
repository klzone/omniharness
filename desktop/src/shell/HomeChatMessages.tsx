// 首页对话：消息卡片区（从 HomeChat.tsx 拆出，行为不变）。

import type {
  ApprovalRequest,
} from "../types";
import type { ChatMessage } from "../sceneThreads";
import type { QuestionRequest } from "../types";
import { shell } from "../api";
import { requestKnowledgeFocus } from "../knowledgeNavigation";
import { TERMINAL_STATES } from "../types";
import {
  TimelineView,
  ArtifactLinks,
  AssistantText,
  TipButton,
  elapsedText,
  durationText,
} from "./HomeChatTimeline";
import { Icon } from "../components/Icon";
import { BrandMark } from "../components/BrandMark";
import { TurnRail } from "./TurnRail";
import { MarkdownText } from "./MarkdownText";
import { QuestionCard } from "./QuestionCard";
import { STATE_LABEL } from "./HomeChat";

export interface HomeChatMessagesProps {
  questions: Record<string, QuestionRequest[]>;
  cancelRequested: boolean;
  onBranchNewThread: any;
  onNavigate: any;
  cancel: (...args: any[]) => any;
  searchQuery: any;
  messages: ChatMessage[];
  busy: any;
  activeTaskId: string | null;
  setSendNote: (...args: any[]) => any;
  tipNote: { id: string; text: string } | null;
  setCitationPreview: (...args: any[]) => any;
  elapsed: any;
  artifactRoot: any;
  approvals: Record<string, ApprovalRequest[]>;
  approvalBusy: string | null;
  questionCancelRequested: Record<string, boolean>;
  branchBusy: any;
  ttfb: Record<string, number>;
  pendingApprovals: Record<string, number>;
  atBottom: any;
  activeTurnId: string | null;
  effectiveEngineSessionId: any;
  streamedTasksRef: any;
  scrollRef: any;
  turnAnchors: any;
  respondApproval: (...args: any[]) => any;
  respondQuestion: (...args: any[]) => any;
  scrollToLatest: (...args: any[]) => any;
  retryQuery: (...args: any[]) => any;
  resend: (...args: any[]) => any;
  copyText: (...args: any[]) => any;
  speakText: (...args: any[]) => any;
  branchToNewThread: (...args: any[]) => any;
  cancelTaskFromQuestion: (...args: any[]) => any;
  modelInitial: any;
  empty: any;
  turns: Array<{ m: any; answer?: any; answerTaskId?: string | null; active?: boolean }>;
  jumpToTurn: (...args: any[]) => any;
}

export function HomeChatMessages(props: HomeChatMessagesProps) {
  const {
    messages,
    busy,
    activeTaskId,
    setSendNote,
    tipNote,
    setCitationPreview,
    elapsed,
    artifactRoot,
    approvals,
    approvalBusy,
    questionCancelRequested,
    branchBusy,
    ttfb,
    pendingApprovals,
    atBottom,
    activeTurnId,
    effectiveEngineSessionId,
    streamedTasksRef,
    scrollRef,
    turnAnchors,
    respondApproval,
    respondQuestion,
    scrollToLatest,
    retryQuery,
    resend,
    copyText,
    speakText,
    branchToNewThread,
    cancelTaskFromQuestion,
    modelInitial,
    empty,
    turns,
    jumpToTurn,
    searchQuery,
    onNavigate,
    cancel,
    onBranchNewThread,
    questions,
  } = props;
  return (
      <div className="relative flex min-h-0 flex-col" style={{ flexGrow: empty ? 0 : 1, flexBasis: 0 }}>
      <div
        ref={scrollRef}
        className="chat-scroll min-h-0 flex-1 overflow-y-auto pr-5 pb-3 space-y-3.5 flex flex-col" style={{ paddingBottom: searchQuery.trim() ? "35vh" : undefined }}
      >
        {messages.map((m, mi) =>
            m.role === "user" ? (
              <div
                key={m.id}
                id={`chat-message-${m.id}`}
                ref={(el) => {
                  turnAnchors.current[m.id] = el;
                }}
                className="flex flex-col items-end max-w-[80%] ml-auto"
              >
                <div className="flex items-start space-x-3">
                  {/* 问句按 Markdown 渲染（OD-ARCH-081 S3）：用户自己贴的列表/代码也能成型；
                      remark-breaks 保留单换行，纯文本问句观感与之前一致。 */}
                  <div className="neu-msg-user rounded-[12px] px-4 py-2.5 text-[14.5px] leading-relaxed text-on-surface min-w-0">
                    <MarkdownText text={m.text} highlightQuery={searchQuery} />
                  </div>
                  <div
                    className="w-7 h-7 rounded-full plate-soft-inset flex items-center justify-center flex-shrink-0"
                    aria-hidden="true"
                  >
                    <BrandMark className="w-[16px] h-[16px]" />
                  </div>
                </div>
                {/* 问句 tips：只保留实际可用的「复制」。撤回/修改需要引擎能删轮，
                    当前适配器没有该接口，按用户要求先去掉，不做假动作。 */}
                <div className="mt-1 flex items-center gap-0.5 pr-10" data-testid="user-message-tips">
                  <TipButton icon="copy" label="复制" onClick={() => void copyText(m.id, m.text)} />
                  {tipNote?.id === m.id ? (
                    <span className="ml-1.5 text-[10.5px] text-outline">{tipNote.text}</span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div
                key={m.id}
                id={`chat-message-${m.id}`}
                className="flex items-start space-x-3 max-w-[80%]"
              >
                <div
                  className="w-7 h-7 rounded-full plate-soft-inset text-primary flex items-center justify-center flex-shrink-0"
                  aria-hidden="true"
                >
                  <span className="font-headline-md text-[11px] font-semibold">
                    {m.local ? "L" : m.executed ? "E" : modelInitial}
                  </span>
                </div>
                <div className="neu-msg-assistant rounded-2xl rounded-tl-sm p-4 text-[15px] text-on-surface space-y-2.5 min-w-0">
                  <div className="flex items-center space-x-2 text-primary font-medium">
                    <Icon name="shield-check" className="w-[15px] h-[15px]" />
                    <span>
                      {m.local
                        ? "工作台本地处理 · 未调用模型"
                        : m.executed
                          ? "工作台已执行 · 模型判定"
                          : "模型输出 · 未复核"}
                      {m.state ? " · " + STATE_LABEL[m.state] : ""}
                      {m.taskId && (pendingApprovals[m.taskId] ?? 0) > 0 ? " · 等待审批中" : ""}
                      {m.taskId && activeTaskId === m.taskId && elapsed > 0 ? ` · 已等待 ${elapsed}s` : ""}
                      {m.taskId && ttfb[m.taskId] !== undefined
                        ? ` · 首字 ${ttfb[m.taskId].toFixed(1)}s`
                        : ""}
                      {m.stopReason ? " · stop=" + m.stopReason : ""}
                    </span>
                  </div>

                  {m.taskId && (approvals[m.taskId] ?? []).length > 0 ? (
                    <div className="space-y-2">
                      {(approvals[m.taskId] ?? []).map((a) => (
                        <div
                          key={a.approvalId}
                          className="rounded-lg bg-surface-container px-3 py-2.5 space-y-2 text-[12px] leading-relaxed"
                          data-testid="approval-card"
                        >
                          <div className="flex items-start space-x-2">
                            <Icon name="shield-check" className="w-4 h-4 text-primary flex-shrink-0 mt-0.5" />
                            <div className="min-w-0 flex-1">
                              <p className="text-on-surface font-medium">
                                这一步需要你确认：{a.toolName || "未知工具"}
                              </p>
                              <p className="text-on-surface-variant">
                                {a.reason || "引擎没有给出原因。"}
                              </p>
                              {a.callId ? (
                                <p className="text-[10.5px] text-outline">请求编号 {a.callId}</p>
                              ) : null}
                            </div>
                          </div>
                          {a.status === "pending" ? (
                            <div className="flex items-center space-x-2">
                              <button
                                type="button"
                                disabled={approvalBusy === a.approvalId}
                                onClick={() => void respondApproval(m.taskId as string, a.approvalId, true)}
                                className="rounded-md bg-primary px-3 py-1 text-[11.5px] font-medium text-on-primary disabled:opacity-50"
                              >
                                允许这一次
                              </button>
                              <button
                                type="button"
                                disabled={approvalBusy === a.approvalId}
                                onClick={() => void respondApproval(m.taskId as string, a.approvalId, false)}
                                className="px-3 py-1 rounded-full bg-surface-container-high text-on-surface text-[11.5px] font-medium disabled:opacity-50"
                              >
                                拒绝
                              </button>
                              {approvalBusy === a.approvalId ? (
                                <span className="text-[11px] text-outline">正在回传…</span>
                              ) : null}
                            </div>
                          ) : (
                            <p className="text-[11px] text-outline">
                              {a.status === "allowed"
                                ? "已允许这一次，任务继续。"
                                : a.status === "rejected"
                                  ? "已拒绝；引擎按自己的语义结束本轮。"
                                  : "该请求已失效（引擎撤回了它）。"}
                            </p>
                          )}
                          {a.error ? (
                            <p className="text-[11px] text-error">
                              回传失败，仍待决定：{a.error}
                            </p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {m.taskId ? (
                    (questions[m.taskId] ?? []).map((q) => (
                      <QuestionCard
                        key={q.questionId}
                        request={q}
                        onSubmit={(taskId, questionId, answers) =>
                          void respondQuestion(taskId, questionId, answers)
                        }
                        onCancelTask={(taskId) => void cancelTaskFromQuestion(taskId)}
                        cancelRequested={questionCancelRequested[q.omniTaskId] === true}
                      />
                    ))
                  ) : null}

                  {/* OD-UI-711：执行时间线在正文前；正文仍是流式增量，不进入时间线。 */}
                  <TimelineView timeline={m.timeline} />

                  {m.error ? (
                    <div className="rounded-lg bg-error-container text-on-error-container px-3 py-2 text-[12px] leading-relaxed">
                      {m.error}
                    </div>
                  ) : !m.text && m.state === "succeeded" ? (
                    <div className="rounded-lg bg-surface-container px-3 py-2 text-[12px] leading-relaxed text-on-surface-variant">
                      引擎报告已完成，但没有返回任何正文。若界面此时空白，请点「重新查询」；若反复如此，
                      把这次任务号告诉我（可在应用数据根的 engine-state 里查到）。
                    </div>
                  ) : m.text ? (
                  <div className="space-y-2">
                    <div className="text-on-surface-variant leading-relaxed">
                      <AssistantText
                        text={m.text}
                        live={!!m.taskId && !(TERMINAL_STATES as string[]).includes(String(m.state ?? ""))}
                        streamed={!!m.taskId && streamedTasksRef.current.has(m.taskId)}
                        highlightQuery={searchQuery}
                      />
                    </div>
                    <ArtifactLinks
                      text={m.text}
                      root={artifactRoot}
                      sinceMs={m.startedAtMs}
                      untilMs={m.endedAtMs}
                    />
                  </div>
                  ) : m.notice ? (
                    <p className="text-outline leading-relaxed">未收到可显示的输出。</p>
                  ) : (
                    <p className="text-outline leading-relaxed">正在生成…</p>
                  )}

                  {m.citations && m.citations.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5" data-testid="knowledge-citations">
                      <span className="text-[10.5px] text-outline">引用</span>
                      {m.citations.map((citation) => (
                        <button
                          key={citation.relative_path}
                          type="button"
                          data-testid="knowledge-citation"
                          onClick={() => {
                            setSendNote(null);
                            // KUI-01：引用切换到知识库并定位；预览读取保留，切换后由资产页打开。
                            requestKnowledgeFocus(citation.relative_path);
                            onNavigate("knowledge");
                            void shell
                              .knowledgeVaultReadNote(citation.relative_path)
                              .then((note) => setCitationPreview(note))
                              .catch((e: unknown) => setSendNote("打开引用失败：" + String(e)));
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-surface-container text-primary text-[11px] hover:bg-surface-container-high transition-colors"
                          title={citation.relative_path}
                        >
                          <Icon name="note" className="w-[12px] h-[12px]" />
                          <span className="max-w-[180px] truncate">{citation.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {(!m.timeline || m.timeline.length === 0 || (m.toolNote ?? "").includes("仍在运行")) &&
                  m.toolNote ? (
                    <p className="flex items-center space-x-1.5 text-[11.5px] text-outline">
                      <Icon name="spark" className="w-3.5 h-3.5" />
                      <span>{m.toolNote}</span>
                    </p>
                  ) : null}

                  {m.taskId === activeTaskId && elapsed >= 120 ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-surface-container-low px-3 py-2 text-[11px] text-on-surface-variant">
                      <span>已等待较久，引擎可能仍在处理工具调用。</span>
                      <button
                        type="button"
                        onClick={cancel}
                        className="shrink-0 rounded-full bg-surface-container px-2.5 py-1 text-[10.5px] font-medium text-primary hover:bg-surface-container-high"
                        data-testid="chat-stop-stuck-task"
                      >
                        停止本轮
                      </button>
                    </div>
                  ) : null}

                  {m.notice ? (
                    <div className="rounded-lg bg-surface-container-low text-on-surface-variant px-3 py-2 text-[12px] leading-relaxed space-y-1.5">
                      <p>{m.notice}</p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {m.retryable && m.taskId ? (
                          <button
                            onClick={() => m.taskId && retryQuery(m.taskId)}
                            className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full bg-surface-container text-primary font-label-caps text-[10px] hover:bg-surface-container-high transition-colors"
                          >
                            <span>重新查询</span>
                          </button>
                        ) : null}
                        {/* OD-ARCH-069：超时/中断后由用户主动重发，不自动重试。 */}
                        {m.sentText && m.state === "unknown" ? (
                          <button
                            onClick={() => resend(m.sentText as string)}
                            disabled={busy}
                            className="inline-flex items-center space-x-1 rounded-md bg-primary px-2 py-0.5 text-[10px] font-label-caps text-on-primary transition-opacity hover:opacity-90 disabled:opacity-50"
                          >
                            <span>重发</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {/* 答句 tips（OD-ARCH-078 S3 / OD-ARCH-079）：贴在本条回复正文下方。
                      分支走 DSH 原生 session/fork，没有切点序号时按钮禁用并说明原因。 */}
                  {m.text ? (
                    <div className="pt-0.5 flex flex-wrap items-center gap-0.5" data-testid="assistant-message-tips">
                      <TipButton icon="copy" label="复制" onClick={() => void copyText(m.id, m.text)} />
                      <TipButton icon="volume" label="朗读" onClick={() => speakText(m.id, m.text)} />
                      <TipButton
                        icon="refresh"
                        label="重新生成"
                        disabled={busy || !m.sentText}
                        title={
                          !m.sentText
                            ? "这一轮没有留下用户原文，无法重新生成。"
                            : busy
                              ? "还有任务在生成中，结束后再重新生成。"
                              : "用同一段用户原文重新提交一次（不自动重试）。"
                        }
                        onClick={() => m.sentText && resend(m.sentText)}
                      />
                      <TipButton
                        icon="branch"
                        label="分支到新对话"
                        disabled={
                          busy || branchBusy || !onBranchNewThread || typeof m.forkSeq !== "number" || !effectiveEngineSessionId
                        }
                        title={
                          typeof m.forkSeq !== "number"
                            ? "引擎没有返回本轮切点序号，暂时无法分支。"
                            : !effectiveEngineSessionId
                              ? "这条对话还没有引擎会话号，无法在引擎侧分支。"
                              : "从这条回复分出一条新对话：引擎侧继承到这里为止的上下文，之后各自继续。"
                        }
                        onClick={() => void branchToNewThread(m.id, messages.slice(0, mi + 1), m.forkSeq)}
                      />
                      {elapsedText(m.startedAtMs, m.endedAtMs) ? (
                        <span
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-outline"
                          data-hover-hint="从提交到本轮结束的实际等待时间，含排队、生成、工具调用和结果回读。"
                        >
                          <Icon name="clock" className="w-[13px] h-[13px]" />
                          <span>{elapsedText(m.startedAtMs, m.endedAtMs)}</span>
                        </span>
                      ) : null}
                      {m.timing ? (
                        <span
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-outline"
                          data-hover-hint="判定=分类模型；素材=记录/任务汇集与检索；提交=启动引擎与宿主排队。模型首字时间见上方「首字」。"
                        >
                          {m.timing.classifyMs !== undefined ? (
                            <span>判定 {durationText(m.timing.classifyMs) ?? "—"} · </span>
                          ) : null}
                          <span>素材 {durationText(m.timing.materialMs) ?? "—"}</span>
                          <span>· 提交 {durationText(m.timing.submitMs) ?? "—"}</span>
                        </span>
                      ) : null}
                      {tipNote?.id === m.id ? (
                        <span className="ml-1 text-[10.5px] text-outline">{tipNote.text}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            )
        )}
      </div>
        <TurnRail
          items={turns.map(({ m, answer }) => ({ id: m.id, prompt: m.text, response: answer }))}
          activeId={activeTurnId}
          busyId={
            busy
              ? (turns.find(({ answerTaskId }) => answerTaskId && answerTaskId === activeTaskId)?.m
                  .id ?? null)
              : null
          }
          onJump={jumpToTurn}
        />
        {!atBottom ? (
          <button
            type="button"
            onClick={scrollToLatest}
            aria-label="跳到最新对话"
            data-testid="chat-jump-latest"
            className="neu-icon-btn absolute bottom-3 left-1/2 -translate-x-1/2 z-30 w-9 h-9 rounded-full text-primary flex items-center justify-center"
          >
            <Icon name="chevron-down" className="w-4 h-4" />
          </button>
        ) : null}
      </div>
  );
}
