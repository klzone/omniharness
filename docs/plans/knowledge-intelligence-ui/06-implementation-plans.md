# 实施计划（KUI-01 至 KUI-07）

> 基线：desktop 0.2.74，HEAD `a91547d34c`。设计依据见 [03-ui-architecture.md](03-ui-architecture.md)、[04-interaction-and-data.md](04-interaction-and-data.md)，技术评估见 [05-feasibility-and-risks.md](05-feasibility-and-risks.md)。每个 Plan 独立验收，完成后现有功能可用。
>
> 实施进度：KUI-01 已实施并完成脚本级六条链路核验 + 全量回归（desktop 175/175、cargo 1559 通过、build 通过，记录见 STATUS.md）；真实窗口人工走查待用户实机确认。KUI-02 至 KUI-07 未启动。

## 1 总览与依赖图

| Plan | 名称 | 核心交付 | 前置 |
| --- | --- | --- | --- |
| KUI-01 | Context Bridge | store、导航通道、Indicator、Focus-to-Context、payload、引用定位 | 无；必须先行，不与任何 Plan 并行（2026-12-01 用户裁决） |
| KUI-02 | 全景首页 | 主题分层树、状态摘要、观察信号 | KUI-01 验收通过后启动 |
| KUI-03 | Explorer 体系与覆盖 | 目录树、筛选、详情抽屉、覆盖视图 | KUI-02（导航壳） |
| KUI-04 | Explorer 关联与演进 | 局部图、时间线、回滚入口 | KUI-03 |
| KUI-05 | AI 研究工作台 | Research 页面、引用联动、预算与缺口 | KUI-01、KUI-03 |
| KUI-06 | 治理中心 | 三层队列、动作、自动记录 | KUI-02（导航壳） |
| KUI-07 | 导航收尾与退役 | 旧驾驶舱下线、整体回归 | KUI-02 至 KUI-06 |

```mermaid
flowchart LR
  K01["KUI-01 Context Bridge"] --> K05["KUI-05 Research"]
  K02["KUI-02 Overview"] --> K03["KUI-03 Explorer 体系"]
  K02 --> K06["KUI-06 Governance"]
  K03 --> K04["KUI-04 关联与演进"]
  K03 --> K05
  K04 --> K07["KUI-07 收尾"]
  K05 --> K07
  K06 --> K07
  K02 --> K07
```

## 2 KUI-01 Context Bridge

**目标**：建立唯一的新增薄层，让 AI 检索能接收明确的主题与筛选范围，并让引用能回到知识位置。D3、D4、D5 全部在本 Plan 内闭环。

**改造范围**：新增 `desktop/src/knowledgeContextStore.ts`、`desktop/src/knowledgeNavigation.ts`、`desktop/src/shell/ContextIndicator.tsx`、`desktop/src/knowledgeContextStore.test.mjs`。修改 `desktop/src/knowledgeRetrieval.ts`、`desktop/src/shell/HomeChat.tsx`、`desktop/src/shell/KnowledgeVaultPage.tsx`。

**前置依赖**：无。

**单一实施任务（步骤级）**

1. 定义 `KnowledgeContextState` 与纯函数 `normalizeContext`、`serializeContext`、`parseStoredContext`、`contextToPayload`。store 用 `useSyncExternalStore`，localStorage 键为 `omnidesk.knowledge.context.v1.<threadId>`。storage 适配器可注入，默认 window.localStorage。
2. `knowledgeNavigation.ts` 暴露 `requestKnowledgeFocus(relativePath, line?)` 与 `takeKnowledgeFocus()`，模块内单值队列，供引用点击与跨页定位使用，不写 localStorage。
3. `ContextIndicator` 显示范围、锁定、fast/deep、`budget_used/budget_cap`，提供「修改」「解除范围」。无预算数据显示「—」。
4. HomeChat 接入：发送前读取当前 thread 的 context 快照，`knowledgeDeepQuery(text, topicHints)` 传入主题；快照内 filters 传给 `knowledgeVaultSearch`（`tags` 与单值 `wiki_type`，多类型拆多次调用后合并）。
5. HomeChat 增加 `sendSeq` 与 `requestContext` 快照，返回时校验 `seq` 与 `bound_thread_id`，不一致丢弃。
6. 失败恢复：检索异常只写 notice，不清 context。重试按钮复用同一快照。
7. 引用点击：保留现有 `citationPreview` 快速预览，同时调用 `requestKnowledgeFocus(relative_path)` 并切到知识库场景。`kind === "source"` 只读定位 raw，不打开编辑器。
8. KnowledgeVaultPage 消费待处理 focus：切到资产页并选中笔记，图谱打开时设置 `selectedPath`。同时资产页页头加「设为 AI 范围」按钮作为过渡入口。
9. 清理线程删除后的 context key，读取损坏时回落 global 并提示。
10. 补单测：范围规范化、序列化往返、非法 JSON 回落、`contextToPayload` 映射（global/topic/multi/filtered）、线程 key 隔离、payload 字段与命令参数一致。

**验收标准**

- `cd desktop && node --experimental-strip-types --test src/knowledgeContextStore.test.mjs src/knowledgeRetrieval.test.mjs` 全绿。
- `cd desktop && npm run build` 通过。
- 手测：生成主题范围后发送知识问题，模型收到的请求带 `topicHints`（可在日志或调试打印确认）。
- 手测：切换线程后范围不串。锁定主题后 Indicator 显示「已锁定」。
- 手测：HomeChat 引用点击进入知识库并定位到对应笔记，raw 引用只读。
- 手测：检索失败后范围仍在，重试成功。
- 手测：快速连续发送时旧响应不覆盖新回答。

**自动测试**

- 新增 `knowledgeContextStore.test.mjs`：断言 `contextToPayload({scope:"topic", topic_paths:["知识库/主题/专项检查.md"]})` 产生 `["专项检查"]`，`multi` 产生多个，`filtered` 只带 tags 与首个类型，`global` 为空。
- 断言 `parseStoredContext("not json")` 返回 global。
- 断言两类 thread key 互不影响。
- 沿用 `knowledgeRetrieval.test.mjs` 的意图与预算断言，防止改动破坏现有档位。

**人工验收（KUI-01 验收链路，2026-12-01 用户裁决补充，六条全过才可进 KUI-02）**：

1. 主题锁定：用户锁定主题后发送知识问题，AI 检索请求实际携带该主题的 `topic_hints`，命中结果落在该主题范围内（对照侧板 hits 与请求参数）。
2. 解除锁定：解除后回到 global，再发同一问题，请求不再带 `topic_hints`。
3. 跨会话隔离：两个 thread 各自设置不同主题，交替发送，请求各带各的范围，互不串用。
4. 检索范围变化：同一问题在「锁定主题 A / 锁定主题 B / global」三种范围下命中结果不同且与范围一致。
5. 旧请求失效：快速连续发送两个问题，第一个的晚返回不覆盖第二个的回答与引用。
6. 引用定位：点击回答中的引用，进入 Explorer 并定位到对应笔记，图谱高亮一致。

走查时逐一记录实际请求参数、命中路径与预期差异；任何一条不成立都不得进入 KUI-02。补充原五条基础场景（锁定、解除、切换、失败恢复、引用定位）继续作为最低门槛。

**回归范围**：HomeChat 普通对话（无知识意图时不检索）、知识卡过滤、引用预览、页面 dirty 拦截。

**风险**：store 与 HomeChat 时序耦合，容易在快照读取时机上出错。缓解是先写纯函数测试，再接 UI。

**完成定义**：store、导航通道、Indicator、payload 注入、引用定位、线程隔离全部可用，测试与 build 通过，手测场景有记录。

## 3 KUI-02 全景首页

**目标**：把知识驾驶舱替换为全景页，主体是主题分层树。

**改造范围**：新增 `desktop/src/shell/KnowledgeOverview.tsx`、`desktop/src/knowledgeTopicTree.ts`、`desktop/src/knowledgeTopicTree.test.mjs`。修改 `desktop/src/shell/KnowledgeVaultPage.tsx`（引入左导航壳与默认页）、`desktop/src/shell/knowledgeHub.ts`（如需导出已有聚合）。不改后端。

**前置依赖**：无。与 KUI-01 文件不重叠，可并行。

**单一实施任务（步骤级）**

1. 纯函数 `buildTopicTree(notes, audit)`：按 `relative_path` 分目录，节点带 `path/title/noteCount/backlink/outlink/orphan/warnCount/issues`。只收 `wiki_type === "topic"` 的笔记。
2. 纯函数 `typeCounts(notes)` 与 `relatedTypeCounts(links)`：前者按 `wiki_type` 聚合，后者按 resolved 链接目标类型聚合。
3. 纯函数 `observeSignals({index, audit, quality, failures})`：返回六项计数与阈值判断，阈值先集中在常量表，便于后续调整。
4. 页面骨架：左导航（四项，先接全景与旧页签过渡）、主题树、右侧关键状态、人工介入、观察信号、最近演进。
5. 懒展开：一级默认展开，子层点击加载。子层数据来自已加载索引，不发命令。
6. 状态摘要只调 `knowledge_review_list`、`wiki_consolidation_failures`、`knowledge_audit_run`，冲突用 `buildKnowledgeConflicts` 复用扫描与索引。缺口计数取同一次 audit 响应里的 `retrieval_gap` 聚合，落盘口径为 `.history/retrieval-gaps.jsonl`。
7. 最近演进调 `wiki_recent_updates(10)`，用 `buildHistoryTimeline` 展示，不提供回滚。
8. 空态：索引缺失、扫描为空、无待办分别处理。
9. 单测：树构建、类型计数、关联计数、观察信号比值与空输入。

**验收标准**

- `node --experimental-strip-types --test src/knowledgeTopicTree.test.mjs src/knowledgeHub.test.mjs` 通过。
- `npm run build` 通过。
- 手测：树层级与 `知识库/主题` 目录一致，子目录仍显示为 topic。
- 手测：节点入链、孤立、warn 点与索引/审计数据一致。
- 手测：索引不完整时页头有明确提示。
- 手测：点击节点只进 Explorer，不改变 AI 范围。

**自动测试**：新增树与计数断言，包括空索引、单层、三层嵌套、孤立节点、多类型分布。

**人工验收**：对照真实库核对 3 个主题的计数与状态点。

**回归范围**：旧资产页与审核页仍可进入，扫描与索引按钮行为不变。

**风险**：类型归属受限于目录结构，可能出现主题节点类型计数偏低。缓解是明确标注「目录内计数」，跨类型用「关联条目」。

**完成定义**：全景页可用且数据口径有测试，旧功能仍能进入。

## 4 KUI-03 Explorer 体系与覆盖

**目标**：建立 Explorer 的体系视图、覆盖视图与详情抽屉。

**改造范围**：新增 `desktop/src/shell/KnowledgeExplorer.tsx`、`desktop/src/shell/NoteEditorDrawer.tsx`、`desktop/src/knowledgeExplorerData.ts`、`desktop/src/knowledgeExplorerData.test.mjs`。修改 `desktop/src/shell/KnowledgeVaultPage.tsx`（路由与选择态）。

**前置依赖**：KUI-02 的导航壳。

**单一实施任务（步骤级）**

1. 纯函数 `groupByDirectory(scanFiles)` 与 `coverageFor(paths, index, audit)`，后者输出类型分布与 orphan/no_source/broken_link 计数。
2. 列表：目录树 + 类型筛选 + 标签 + 搜索。搜索走 `knowledge_vault_search`，参数 `keyword/tags/properties/wiki_type`，保留现有属性筛选输入。
3. 选中项状态与页面级共享：`selectedPath`、`selectedTopic`。切换视图不重新拉索引。
4. 详情抽屉：从 `KnowledgeVaultPage.tsx:1565-1800` 抽出阅读、编辑、raw 三模式与保存/放弃/外部重读/冲突逻辑，回调签名保持不变。
5. 抽屉关联区接 `knowledge_vault_note_links`，历史区接 `wiki_history_list`（回滚按钮留到 KUI-04 接 ConfirmDialog）。
6. 覆盖视图：类型分布条与三项质量计数，只用索引与审计字段。
7. 空态与错误：扫描空、搜索无命中、索引缺失、读取失败分别处理。
8. 单测：目录分组、覆盖计数、空输入、重复路径。

**验收标准**

- `node --experimental-strip-types --test src/knowledgeExplorerData.test.mjs src/knowledgeHub.test.mjs` 通过。
- `npm run build` 通过。
- 手测：打开任意笔记，阅读、编辑、保存、放弃、外部重读与旧页一致。
- 手测：保存冲突时提示正确且不覆盖磁盘。
- 手测：覆盖视图计数与索引/审计一致。
- 手测：dirty 状态下离开页面仍弹确认。

**自动测试**：新增覆盖计数断言，包含无来源与断链为 0 的情况。

**人工验收**：挑选 2 篇长文与 1 篇附件做完整编辑走查。

**回归范围**：新建笔记、上传原始资料、附件打开、孤立清单。

**风险**：编辑器抽取时状态迁移易漏，可能丢保存消息与冲突态。缓解是保持回调与状态字段名不变，逐步搬移。

**完成定义**：Explorer 可浏览、搜索、阅读、编辑，覆盖视图可用，build 与测试通过。

## 5 KUI-04 Explorer 关联与演进

**目标**：补齐局部图与演进视图，收敛图谱为 local only。

**改造范围**：新增 `desktop/src/shell/KnowledgeAssociationView.tsx`、`desktop/src/shell/KnowledgeEvolutionView.tsx`、`desktop/src/knowledgeEvolution.test.mjs`。修改 `desktop/src/shell/KnowledgeGraphView.tsx`（移除全量入口、修拖拽监听清理）、`desktop/src/shell/KnowledgeExplorer.tsx`。

**前置依赖**：KUI-03。

**单一实施任务（步骤级）**

1. 关联视图：包装 `KnowledgeGraphView`，传入 `selectedPath`，强制 local，depth 默认 1。保留筛选与折叠提示。
2. 移除或隐藏 global 分支与「全量」按钮。索引缺失与 centerMissing 显示明确空态。
3. 修复拖拽泄漏：把 window 监听放入可清理的 effect，卸载时移除。
4. 演进视图：`wiki_recent_updates` 按路径过滤当前主题，`buildHistoryTimeline` 生成行，按 date 分组。
5. 回滚：`wiki_history_list(path)` 取当前 sha，`restorable` 判定后 ConfirmDialog + `wiki_rollback`。
6. 演进条目点击回到详情抽屉。
7. 单测：路径过滤、时间线排序、restorable 判定（复用现有 `knowledgeWikiView.test.mjs` 口径并补演进过滤）。

**验收标准**

- `node --experimental-strip-types --test src/shell/knowledgeGraph.test.mjs src/shell/knowledgeGraphLayout.test.mjs src/knowledgeWikiView.test.mjs src/knowledgeEvolution.test.mjs` 通过。
- `npm run build` 通过。
- 手测：无选中笔记时局部图显示空态而不是全量图。
- 手测：depth 1-3 切换正常，600 折叠提示出现。
- 手测：拖动中切换页面后无残留监听（可用多次拖动与切页复现）。
- 手测：回滚成功后时间线刷新，按钮状态正确。

**自动测试**：新增演进过滤断言与 restorable 边界。

**人工验收**：对一篇有历史的笔记执行一次回滚并核对版本链。

**回归范围**：旧图谱入口在 KUI-07 前仍可用，过渡期不得双开两套图。

**风险**：移除 global 会改变现有驾驶舱入口行为。缓解是在过渡期保留入口只在旧页，KUI-07 一起删。

**完成定义**：局部图与演进视图可用，全量图不再出现在新页面。

## 6 KUI-05 AI 研究工作台

**目标**：让研究有明确范围、可见预算与可追溯引用。

**改造范围**：新增 `desktop/src/shell/KnowledgeResearch.tsx`。修改 `desktop/src/shell/ContextIndicator.tsx`、`desktop/src/shell/KnowledgeVaultPage.tsx`（路由）。不搬运 HomeChat 组件，只复用其底层链路（07-decisions.md 12.1 Q1）。

**前置依赖**：KUI-01、KUI-03。

**单一实施任务（步骤级）**

1. 面板形态已定（07-decisions.md 12.1 Q1）：独立轻量研究面板，复用 `composeConversationPrompt`、引擎提交链路、流式输出与引用渲染；不搬运 HomeChat 组件，禁止第二套模型路由；研究上下文与首页对话隔离。
2. 范围面板：选择主题、知识点、filters，显示当前范围与锁定态。
3. 发送：读取快照，topic 时带 `topicHints`，filters 带 tags 与单值类型。
4. 知识侧板：hits、adjacency、sources_trace、gaps、budget。`kind === "source"` 引用显示 source_id。
5. 引用 chips 点击：`requestKnowledgeFocus(relative_path)`，切 Explorer，图谱高亮；保留快速预览。
6. 缺口展示与「记入待研究」入口（只跳治理可查看区，不写新记录）。
7. 超限提示：`budget_exhausted`、`hits_truncated`、`truncated`、预算超过 90% 时变色。
8. 关闭页保留 context。切换线程重新读 key。

**验收标准**

- `npm run build` 通过。
- `node --experimental-strip-types --test src/knowledgeContextStore.test.mjs src/knowledgeRetrieval.test.mjs` 通过。
- 手测：锁定主题提问，回答引用与侧板命中一致。
- 手测：深度档显示预算与缺口，fast 档不显示 deep 专属字段。
- 手测：引用点击定位 Explorer 且图谱高亮。
- 手测：无命中时显示真实空态与缺口，不生成示例结果。

**自动测试**：沿用检索单测，补 `citationsFromDeep` 对 raw 与 wiki 的区分断言（若已有则只补缺口）。

**人工验收**：用三个不同主题各问一轮，核对命中、引用与原文一致。

**回归范围**：普通对话、工作记录与写作场景的 prompt 不受影响。

**风险**：若新建第二套对话壳，容易与 HomeChat 分叉。缓解是复用提交函数与消息模型，UI 壳可不同。

**完成定义**：研究工作台可用，引用可定位，预算与缺口如实展示。

## 7 KUI-06 治理中心

**目标**：三层分级，人工只看例外。

**改造范围**：新增 `desktop/src/shell/KnowledgeGovernance.tsx`、`desktop/src/knowledgeGovernanceView.ts`、`desktop/src/knowledgeGovernanceView.test.mjs`。修改 `desktop/src/shell/KnowledgeReviewCenter.tsx`（接入新容器）、`desktop/src/shell/KnowledgeVaultPage.tsx`。

**前置依赖**：KUI-02 导航壳。

**单一实施任务（步骤级）**

1. 纯函数 `classifyWork({items, conflicts, failures, staging, audit, expired})`：返回三层数组，计数只含必须人工。
2. 必须人工：审核卡（critical 置顶）、冲突、失败批次、暂存卡。原因与证据字段直接来自 `kplan.operations`、`source_paths`、`cards[].sources`、`KnowledgeConflict.detail`。
3. 可查看：audit info 分组、过期清单。默认折叠，不计徽标。
4. 自动记录：`wiki_recent_updates` 与 governance JSONL 的只读时间线，不提供操作。
5. 动作接线：approve/request_changes/reject、resolve_conflict 三值、wiki_rollback。critical 二确认。
6. 批量批准仅 consolidation，禁止批量 critical。
7. 单测：三层分类、计数、critical 置顶、空输入。

**验收标准**

- `node --experimental-strip-types --test src/knowledgeGovernanceView.test.mjs src/consolidationFlow.test.mjs src/knowledgeWikiView.test.mjs` 通过。
- `npm run build` 通过。
- 手测：批准一条卡片，状态与队列刷新。
- 手测：冲突三种决议各走一次，governance 记录出现。
- 手测：critical 合并触发 ConfirmDialog，取消不写库。
- 手测：auto 记录不可操作，info 不计入徽标。

**自动测试**：三层分类与计数断言，critical 排序断言。

**人工验收**：用合成 fixture 走一遍完整审核链路。

**回归范围**：旧审核页在 KUI-07 前保持可用，两套入口不得同时改同一队列状态。

**风险**：误把 info 当待办会制造工作量。缓解是计数只取必须人工层，并在 UI 写明「信息展示 ≠ 待办」。

**完成定义**：三层治理可用，动作与记录一致，测试与 build 通过。

## 8 KUI-07 导航收尾与退役

**目标**：完成四项左导航，退役旧驾驶舱，整体回归。

**改造范围**：修改 `desktop/src/shell/KnowledgeVaultPage.tsx`（移除 dashboard 页签与三 tablist）、`desktop/src/shell/KnowledgeOverview.tsx`、`desktop/src/shell/Dock.tsx`（如需文案一致）。删除 `desktop/src/shell/KnowledgeDashboard.tsx`。

**前置依赖**：KUI-02 至 KUI-06。

**单一实施任务（步骤级）**

1. 左导航固定四项，默认全景。移除以「驾驶舱/审核/资产」为名的 tablist。
2. 移除所有 `onOpenGraph`、统计卡、旧健康度入口。旧组件文件删除，避免双轨。
3. 页面脏状态、离开确认、设置入口保持不变。
4. 全量回归：扫描、索引、编辑、搜索、上传、审核、治理、研究、引用。
5. 清理无用 import 与测试夹具，确认无孤立的 dashboard 引用（`rg 'KnowledgeDashboard'` 为空）。

**验收标准**

- `cd desktop && node --experimental-strip-types --test src/knowledgeHub.test.mjs src/knowledgeRetrieval.test.mjs src/knowledgeWikiView.test.mjs src/consolidationFlow.test.mjs src/shell/knowledgeGraph.test.mjs src/shell/knowledgeGraphLayout.test.mjs src/knowledgeTopicTree.test.mjs src/knowledgeExplorerData.test.mjs src/knowledgeContextStore.test.mjs src/knowledgeGovernanceView.test.mjs` 全绿。
- `npm run build` 通过。
- `rg 'KnowledgeDashboard' desktop/src` 无结果。
- 手测：四项导航、空态、dirty 拦截、窗口 <1024px 降级。

**自动测试**：不新增，跑全量。

**人工验收**：完成 05 文档 4.2 的十条手测清单。

**回归范围**：整个知识库场景与首页对话的知识分支。

**风险**：删除旧组件时误删仍被引用的工具函数。缓解是先 `rg` 引用，再删文件，保留纯函数模块。

**完成定义**：新导航完全替代旧页签，旧驾驶舱无残留，所有测试、build 与手测清单通过。

## 9 并行约束

| 文件 | 涉及 Plan | 约束 |
| --- | --- | --- |
| `desktop/src/shell/KnowledgeVaultPage.tsx` | KUI-02、03、04、06、07 | 同一时间只允许一个 Plan 修改 |
| `desktop/src/shell/HomeChat.tsx` | KUI-01、KUI-05 | 串行，KUI-05 不得与 KUI-01 并行 |
| `desktop/src/knowledgeContextStore.ts` | KUI-01 写，KUI-05 读 | 写只能发生在 KUI-01 |
| `desktop/src/shell/KnowledgeGraphView.tsx` | KUI-04 | 独占 |
| `desktop/src/shell/KnowledgeReviewCenter.tsx` | KUI-06 | 独占 |
| `desktop/src/shell/KnowledgeOverview.tsx` | KUI-02、KUI-07 | 串行 |
| `desktop/src/shell/KnowledgeExplorer.tsx` | KUI-03、KUI-04 | 串行 |

可并行组合：无。全部 Plan 严格串行推进（2026-12-01 用户裁决：不提前并行开发多个 Plan）。KUI-06 在导航壳落地后技术上可与 KUI-03 并行，但本次不采用；每个 Plan 验收通过后再进入下一个。

## 10 证据与未验证事项

### 10.1 static

- 现有测试文件：`knowledgeGraph.test.mjs`、`knowledgeGraphLayout.test.mjs`、`knowledgeWikiView.test.mjs`、`knowledgeHub.test.mjs`、`knowledgeRetrieval.test.mjs`、`consolidationFlow.test.mjs`，均位于 `desktop/src` 与 `desktop/src/shell`。
- 构建命令与测试命令来自 `desktop/package.json`。
- 编辑器抽取范围、dirty 拦截与引用渲染位置按 01 与 04 的行号引用。

### 10.2 script

本次未执行任何测试或构建，只做只读核对。

### 10.3 unverified

- 每个 Plan 的实际工期未估算。
- 新增纯函数的性能未测。
- 手测清单是设计，不是执行记录。
- KUI-05 的面板形态未定，步骤 1 依赖 07-decisions.md 的确认结果。

### 10.4 与基线不符之处

- 基线 D8 把 `KnowledgeLinkPanel` 列为知识库组件，实测不属于知识库页面，本计划不涉及。
- 基线提到 TurnRail 引用展示，实际不存在，引用改造只涉及 HomeChat。
- 基线称 30+ 个 useState，实测 51 个，页壳重建按 51 个状态迁移设计。

