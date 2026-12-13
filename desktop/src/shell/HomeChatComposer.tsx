// 首页对话：输入与附件区（从 HomeChat.tsx 拆出，行为不变）。

import type {
  AdmissionFacts,
  EngineModelCatalog,
  ModelRouteListing,
  ReferenceCandidate,
} from "../types";
import type { AttachmentInput } from "../attachmentPrompt";
import type { WorkIntentContract } from "../workIntentDecision";
import type { WorklogIndex } from "../workRecordVerdict";

import { ATTACHMENT_MAX_FILES, activeMentionQuery, applyMentionPick } from "../attachmentPrompt";
import { Icon } from "../components/Icon";
import { BrandMark } from "../components/BrandMark";
import { CategoryPicker } from "./CategoryPicker";
import { ModelPicker } from "./ModelPicker";
import { QuestionCard } from "./QuestionCard";

type AdmissionState = "checking" | "ready" | "blocked";

export interface HomeChatComposerProps {
  activeTag: any;
  sceneOptions: any;
  onChangeTag: any;
  onNewThread: any;
  input: any;
  setInput: (...args: any[]) => any;
  busy: any;
  admission: AdmissionState;
  facts: AdmissionFacts | null;
  modelRoutes: ModelRouteListing["profiles"];
  engineProfile: any;
  modelCatalog: EngineModelCatalog | null;
  modelBusy: any;
  modelEffort: any;
  attachments: AttachmentInput[];
  attachNote: string | null;
  mentionQuery: string | null;
  setMentionQuery: (...args: any[]) => any;
  mentionItems: ReferenceCandidate[];
  mentionBusy: any;
  dragging: any;
  noteAsk: {
      picked: AttachmentInput[];
    contract: WorkIntentContract | null;
    week: string;
    today: string;
    index: WorklogIndex;
    questionId: string;
  } | null;
  factsLoading: any;
  reportInputFocus: any;
  inputRef: any;
  canSubmit: any;
  rootKindOf: (...args: any[]) => any;
  selectModel: (...args: any[]) => any;
  answerNoteAsk: (...args: any[]) => any;
  selectEffort: (...args: any[]) => any;
  addAttachment: (...args: any[]) => any;
  removeAttachment: (...args: any[]) => any;
  pickAttachments: (...args: any[]) => any;
  send: (...args: any[]) => any;
  cancel: (...args: any[]) => any;
  engineCancelView: any;
  generating: any;
  writingScene: any;
}

export function HomeChatComposer(props: HomeChatComposerProps) {
  const {
    input,
    setInput,
    busy,
    admission,
    facts,
    modelRoutes,
    engineProfile,
    modelCatalog,
    modelBusy,
    modelEffort,
    attachments,
    attachNote,
    mentionQuery,
    setMentionQuery,
    mentionItems,
    mentionBusy,
    dragging,
    noteAsk,
    factsLoading,
    reportInputFocus,
    inputRef,
    canSubmit,
    rootKindOf,
    selectModel,
    answerNoteAsk,
    selectEffort,
    addAttachment,
    removeAttachment,
    pickAttachments,
    send,
    cancel,
    engineCancelView,
    generating,
    writingScene,
    sceneOptions,
    onChangeTag,
    onNewThread,
    activeTag,
  } = props;
  return (
      <div className="neu-composer mx-auto w-full max-w-[1080px] px-4 py-3 flex-shrink-0">
        {noteAsk ? (
          <div className="mb-2" data-testid="note-decision">
            <QuestionCard
              request={{
                questionId: noteAsk.questionId,
                omniTaskId: "local",
                callId: "local",
                questions: [
                  {
                    id: "record",
                    question: "这条要记吗？",
                    options: [{ label: "记下来" }, { label: "不记" }],
                    multi_select: false,
                  },
                ],
                answerable: true,
                violations: [],
                status: "pending",
              }}
              title="这条要记吗？"
              note="拿不准时不替你决定。"
              cancelLabel="不记"
              onSubmit={(_, __, answers) => {
                const answer = answers[0];
                void answerNoteAsk(answer?.selected ?? [], answer?.custom ?? "");
              }}
              onCancelTask={() => void answerNoteAsk([], "")}
            />
          </div>
        ) : null}
        {/* @ 引用选择器（OD-ARCH-077 S1）：贴着输入框显示，只列宿主允许根内的白名单文本。
            来源只有“成果目录”和“库根”，越界路径根本不会出现在这里。 */}
        {mentionQuery !== null ? (
          <div
            className="mb-2 rounded-lg border border-surface-variant/40 bg-surface-container-low p-1 max-h-56 overflow-y-auto"
            data-testid="mention-list"
          >
            <p className="px-2 py-1 text-[10.5px] text-outline">
              {mentionBusy
                ? "正在查找文件…"
                : mentionItems.length === 0
                  ? `没有匹配“${mentionQuery}”的文本文件（只查成果目录与库根，支持 md/txt/csv/tsv/json/yaml/log）`
                  : "选择一个文件加入本轮引用（Esc 关闭）"}
            </p>
            {mentionItems.map((item) => (
              <button
                key={item.path}
                onClick={() => {
                  setInput(applyMentionPick(input, item.file_name));
                  setMentionQuery(null);
                  void addAttachment(item.path);
                }}
                className="w-full text-left px-2 py-1 rounded hover:bg-surface-container"
                data-hover-hint={item.path}
              >
                <span className="text-[12px] text-on-surface">{item.file_name}</span>
                <span className="ml-2 text-[10.5px] text-outline">
                  {rootKindOf(item.source_root)} · {item.extension}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex items-center space-x-3 px-1">
          {/* 品牌标（OD-ARCH-081 S2）：原先是无动作的 spark 装饰图标，换成 OmniDesk
              标识。纯装饰，不承担点击；「+」才是附件入口。 */}
          <BrandMark className="w-[22px] h-[22px] flex-shrink-0" />
          {/*
            「+」附件入口（OD-ARCH-078 S1）：点开系统文件选择框，可多选；
            与拖拽走同一条读取路径。只挑文件，不给前端文件系统读写权限。
          */}
          <button
            type="button"
            onClick={() => void pickAttachments()}
            disabled={busy}
            data-hover-hint={`添加文件（最多 ${ATTACHMENT_MAX_FILES} 个）：也可以直接拖进来，或输入 @ 引用成果目录/库根`}
            aria-label="添加文件"
            data-testid="attachment-pick"
            className="w-7 h-7 rounded-full plate-soft-inset text-on-surface-variant hover:text-primary flex items-center justify-center flex-shrink-0 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Icon name="plus" className="w-[15px] h-[15px]" />
          </button>
          <textarea
            ref={inputRef}
            data-testid="chat-input"
            rows={1}
            className="w-full max-h-[7.5rem] resize-none bg-transparent border-0 p-0 text-[14px] font-body-md text-on-surface placeholder:text-on-surface-variant/70 focus:ring-0 focus:outline-none overflow-y-auto leading-relaxed"
            placeholder={
              busy
                ? "正在生成…"
                : admission === "ready"
                  ? writingScene
                    ? "想先聊聊思路？在这里聊，随时「带入写作」"
                    : "输入消息…"
                : factsLoading && !facts
                  ? "正在读取模型端点信息…"
                  : "模型权限未开启：可在设置中确认端点后启用"
            }
            value={input}
            disabled={busy}
            onChange={(e) => {
              setInput(e.target.value);
              setMentionQuery(activeMentionQuery(e.target.value));
            }}
            onFocus={() => reportInputFocus(true)}
            onBlur={() => reportInputFocus(false)}
            onKeyDown={(e) => {
              if (mentionQuery !== null && e.key === "Escape") {
                e.preventDefault();
                setMentionQuery(null);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
        </div>
        {/* 附件 chip（OD-ARCH-077 S1）：排在输入框下方，可逐个移除；
            只显示文件名，完整路径与哈希在悬停提示里。正文不落盘，仅随本轮发出。 */}
        {attachments.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 px-1" data-testid="attachment-chips">
            {attachments.map((a) => (
              <span
                key={a.path}
                className="inline-flex items-center gap-1 max-w-[240px] rounded-md bg-surface-container px-2 py-0.5 text-[11px] text-on-surface-variant"
                data-hover-hint={`${a.path}\nsha256: ${a.sha256}\n${
                  a.contentKind === "metadata_only"
                    ? `正文未提取：${a.note ?? "可按路径让引擎自行读取"}`
                    : `${a.content.length} 字，随本轮发送`
                }，不单独存盘`}
              >
                <Icon name="note" className="w-[12px] h-[12px] flex-shrink-0" />
                <span className="truncate">{a.fileName}</span>
                {a.contentKind === "metadata_only" ? (
                  <span className="shrink-0 text-[9.5px] text-outline" data-attachment-kind="metadata_only">
                    正文未提取
                  </span>
                ) : null}
                <button
                  onClick={() => removeAttachment(a.path)}
                  disabled={busy}
                  className="text-outline hover:text-error transition-colors disabled:opacity-40"
                  data-hover-hint="移除这个附件"
                  aria-label={`移除附件 ${a.fileName}`}
                >
                  ×
                </button>
              </span>
            ))}
            <span className="text-[10.5px] text-outline">
              {attachments.length} 个文件已引用
            </span>
          </div>
        ) : null}
        {dragging ? (
          <p className="mt-2 px-1 text-[11px] text-primary">
            松开即可引用文件（{ATTACHMENT_MAX_FILES} 个以内，常用格式均可）
          </p>
        ) : null}
        {attachNote ? (
          <p className="mt-2 px-1 text-[11px] text-error" data-testid="attachment-note">
            {attachNote}
          </p>
        ) : null}
        <div className="mt-2.5 pt-2 border-t border-surface-variant/30 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-1.5">
            {/* 对话归类（OD-ARCH-063 S1）：单枚下拉胶囊（色点 + 当前分类 + 箭头），
                点开是勾选列表。分类可新增，平铺会吃满整行，故收进下拉。
                选项仍由 Profile 声明联动——声明里隐藏的场景不会出现在列表里。
                归类只是本机对话的组织方式，不改模型、不改路由。 */}
            {sceneOptions && sceneOptions.length > 0 ? (
              <CategoryPicker
                options={sceneOptions}
                value={activeTag}
                onChange={(key) => onChangeTag?.(key)}
                disabled={busy}
              />
            ) : null}
            {/* 历史对话切换在场景页左栏（OD-ARCH-059 复核修正）。
                这里原先还有第二个下拉框，与场景框并排容易被读成「两级分类」，已移除。 */}
            {onNewThread ? (
              <button
                onClick={onNewThread}
                disabled={busy}
                className="inline-flex items-center space-x-1 rounded-md plate-soft-inset px-2.5 py-1 text-[11px] font-label-caps text-on-surface-variant"
                data-hover-hint="开一段新对话（当前这段已自动保存在本机）"
              >
                <Icon name="note" className="w-[13px] h-[13px]" />
                <span>新对话</span>
              </button>
            ) : null}
          </div>
          <div className="flex items-center space-x-2">
            {/* 模型选择（自绘下拉 + 思考等级）：与工作台同一套视觉。 */}
            <ModelPicker
              currentProvider={facts?.provider ?? null}
              currentModel={facts?.model ?? null}
              groups={modelRoutes}
              catalog={modelCatalog}
              engineProfile={engineProfile}
              effort={modelEffort}
              busy={modelBusy || busy}
              loading={factsLoading && !facts}
              onSelectModel={(profile, provider, model) => void selectModel(profile, provider, model)}
              onSelectEffort={(effort) => void selectEffort(effort)}
            />
            {/*
              发送与取消是同一个按钮（对齐 DSH 交互）：
              空闲时是箭头，点即发送；生成中变成方块，点即取消。
              放行判定仍由 engineCancelModel 统一决定，按钮外观不替代该判定。
            */}
            <button
              onClick={generating ? cancel : send}
              disabled={
                generating
                  ? !engineCancelView.enabled
                  : !canSubmit || !input.trim()
              }
              className="neu-send-btn w-9 h-9 rounded-[8px] bg-primary text-on-primary flex items-center justify-center hover:bg-primary-container transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              data-hover-hint={
                generating
                  ? (engineCancelView.hint ?? engineCancelView.label)
                  : canSubmit
                    ? "发送指令"
                    : "当前权限下不发送输入"
              }
              aria-label={generating ? engineCancelView.label : "发送指令"}
            >
              <Icon name={generating ? "stop" : "arrow-up"} className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
  );
}
