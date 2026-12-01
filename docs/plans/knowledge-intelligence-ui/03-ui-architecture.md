# KUI 四页面 UI 架构

> 基线：desktop 0.2.74，HEAD `a91547d34c`。现状见 [01-current-state.md](01-current-state.md)，产品定位与视觉规范见 [02-product-and-design.md](02-product-and-design.md)。本文逐页给出线框、区块、数据来源、交互、空态与 D 决策对应。所有数据来源只用现有命令与字段，不新增宿主接口。

## 1 Knowledge Overview（全景，默认首页）

### 1.1 定位

一屏回答「我的知识库长什么样、哪里不可靠、今天必须处理什么」。主体是主题分层树，右侧是状态摘要，下方是演进、待办与观察信号。

### 1.2 布局线框

```text
┌──────────┬───────────────────────────────────────────────────────────────────┐
│ 左窄导航  │ 知识全景                          [重建索引] [刷新扫描]           │
│          ├───────────────────────────────────────────────────────────────────┤
│ ▸ 全景    │ ┌──────────────────────────────┬──────────────────────────────┐ │
│   探索    │ │ 主题分层树                    │ 关键状态                     │ │
│   研究    │ │ 全部主题  42 篇 · 入链 310     │ 待审核 3 ／ 冲突 2           │ │
│   治理    │ │ ├ 监督检查  12 篇  ⚠2 ●1      │ 整合失败 1 批                │ │
│          │ │ │ ├ 专项检查  6 篇            │ 检索缺口 4 条                │ │
│          │ │ │ └ 审批流程  3 篇            │                              │ │
│          │ │ ├ 档案管理  8 篇  ○3         │ 人工介入                     │ │
│          │ │ └ 政策解读  5 篇             │ · 2 条 critical 整合待审      │ │
│          │ │                              │ · 1 条来源冲突                │ │
│          │ │ （点击命题 → 右侧摘要切换）    │                              │ │
│          │ └──────────────────────────────┴──────────────────────────────┘ │
│          │ 观察信号  集中度 38% · 孤立率 7% · 来源覆盖 61% · warn 9 · 缺口 4 · 失败 1 │
│          │ ┌──────────────────────────────┬──────────────────────────────┐ │
│          │ │ 最近知识演进                  │ 人工介入事项                 │ │
│          │ │ 12-01 更新 专项检查/频次      │ ◻ critical 合并 2 页         │ │
│          │ │ 11-30 新建 方法/三审三校      │ ◻ 来源冲突：档案馆/年限      │ │
│          │ │ 11-29 回滚 主题/迎检          │ ◻ 整合失败批次 b-20261201    │ │
│          │ └──────────────────────────────┴──────────────────────────────┘ │
└──────────┴───────────────────────────────────────────────────────────────────┘
```

### 1.3 区块清单

| 区块 | 内容 | 数据来源（字段） | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| 主题分层树 | 节点为 topic 页，层级为 `知识库/主题` 下的目录嵌套。每个节点显示页数、入链、出链、孤立与审计状态点 | `KnowledgeVaultIndex.notes[]` 的 `relative_path`、`wiki_type`、`backlink_count`、`outlink_count`、`orphan`、`sources`。审计点来自 `KnowledgeAuditReport.issues[].severity/kind/location` 按路径映射 | 单击节点展开或收起，单击标题进入 Explorer 并携带路径。不自动修改 AI 上下文 | 「索引里还没有主题页」，附「构建关系索引」按钮 |
| 类型计数 | 节点右侧五个类型计数（entity/method/case/question/concept），按子树内 `wiki_type` 聚合。根节点显示全库类型分布 | `KnowledgeVaultIndex.notes[].wiki_type` 与路径前缀。与主题页有已解析双链的目标按类型另计为「关联条目」，来自 `index.links[].status === "resolved"` 与 `target_path` | 点击类型计数进入 Explorer 并预置 `wiki_type` 筛选 | 该类型为 0 时不显示这一格 |
| 关键状态摘要 | 待审核、冲突、整合失败、检索缺口四项计数 | `knowledge_review_list` 的 `items[].status === "pending"` 与 `broken`。冲突来自 `buildKnowledgeConflicts(scan, index, reviewDecisions)`。整合失败来自 `wiki_consolidation_failures` 的 `failed_batches`。缺口以宿主 `知识库/.history/retrieval-gaps.jsonl` 落盘数据为准，经 `knowledge_audit_run`（宿主 `check_retrieval_gaps` 聚合，`min_count = 2`）读取 | 点击计数跳到治理页对应队列或研究页缺口区 | 四项均为 0 时整块隐藏 |
| 人工介入事项 | 只列必须人工的 pending 审核、conflicts、整合失败批次，每条一行原因 | `KnowledgeReviewItem.kplan.operations[].risk/reason`、`KnowledgeConflict.detail/left/right`、`WikiConsolidationFailureSummary.latest` | 点击进入治理页并选中该条 | 「没有需要人工处理的事项」 |
| 观察信号 | D7 六项：主题集中度、orphan 率、source 覆盖率、audit warn 数、检索缺口数、整合失败数 | 集中度用 `index.notes` 按目录分组取最大组占比，orphan 率用 `index.stats.orphans / stats.notes`，覆盖率用 `notes[].sources` 非空占比，warn 数用 audit issues，缺口数用同一次 audit 响应里的 `retrieval_gap` 聚合（落盘口径见 `.history/retrieval-gaps.jsonl`），失败数用 `failed_batches` | 只读，异常项才展开一条解释。点击可跳到对应页 | 索引为空时显示「等待索引」 |
| 最近知识演进 | 最近 N 条更新，显示时间、action 标签、路径 | `wiki_recent_updates(10)` 返回 `WikiHistoryEntry[]`，经 `buildHistoryTimeline(entries, "")` 生成行，再用 `historyActionLabel` 取标签 | 点击进入 Explorer 对应笔记。本条不提供回滚 | 「没有版本记录」 |

观察信号阈值为前端常量表（见 06 KUI-02 步骤 3），初值开发阶段定，调整不新增数据层。

### 1.4 主题树规则

- 节点来源限定 `wiki_type === "topic"` 且路径在 `知识库/主题` 下的笔记。上级目录生成分组节点，叶子才是具体主题页。
- 目录层级完全来自 `relative_path` 的目录段。frontmatter 没有 parent 字段（`wiki_page.rs:103-121` 的模板可证），因此不构造父子关系。
- 状态点最多两个。优先级为 source_conflict、broken_link、stale、no_source、orphan。info 级问题不点在树上。
- 懒展开：默认展开一级，用户点击才计算子层节点。节点数据来自已加载的 `index.notes`，不发新命令。
- 类型归属的边界：主题目录只装 topic 页，其他类型在各自目录。主题节点上的类型计数因此默认显示子树计数，跨类型归属只在「关联条目」一栏按双链计算。这一限制写入开放事项，不做伪父子关系。

### 1.5 D 决策对应

- D2：树为主体，维度只用笔记数、入链出链、orphan、sources 覆盖、updated。
- D1：全景是左导航默认项，替代驾驶舱首页。
- D6：人工介入只列必须人工项，与观察信号分开。
- D7：六项观察信号，不建评分与新库。

## 2 Knowledge Explorer

### 2.1 定位与布局

回答「某个主题或某篇笔记具体是什么、和谁相连」。四个视图共享同一份索引与同一份选中主题。阅读与编辑降级为 `NoteEditorDrawer` 抽屉。

```text
┌──────────┬───────────────────────────────────────────────────────────────────┐
│ 左窄导航  │ 知识探索        [体系] [关联] [覆盖] [演进]   [类型 ▾] [搜索___]  │
│          ├──────────────────────────────┬────────────────────────────┤
│   全景    │ 左列：目录树 / 筛选结果        │ 主区：视图内容              │
│ ▸ 探索    │ ├ 主题/监督检查              │ 体系：条目列表（按目录分组） │
│   研究    │ ├ 实体/市档案馆              │ 关联：局部图谱              │
│   治理    │ ├ 方法/三审三校              │ 覆盖：类型分布条 + 计数      │
│          │ └ 案例/季度迎检              │ 演进：按路径聚合的时间线     │
│          │                              │                            │
│          │                              │ [详情抽屉从右侧滑入]         │
└──────────┴──────────────────────────────┴────────────────────────────┘
```

### 2.2 体系视图

| 区块 | 内容 | 数据来源 | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| 目录树 | 按 `relative_path` 分组的全部 Wiki 笔记与 raw 文件入口 | `KnowledgeVaultScan.files` 经 `wikiNotes`/`rawFiles`（`knowledgeHub.ts:17-31`），类型徽标用 `KnowledgeVaultIndex.notes[].wiki_type` | 点击条目打开详情抽屉 | 「扫描结果里没有条目」 |
| 筛选 | wiki_type、标签、属性键值 | `knowledge_vault_search` 的 `KnowledgeVaultSearchQuery`（`types.ts:513-521`），字段 `keyword/tags/properties/wiki_type` | 选择即检索，命中结果替换左列 | 无命中显示「没有匹配条目」，保留筛选条件 |
| 搜索定位 | 关键词命中定位到左列条目并高亮 | `KnowledgeVaultSearchResponse.hits[].relative_path`、`snippet_line` | 点击命中打开抽屉并滚到命中行 | 同上 |
| 条目列表 | 每行文件名、路径、类型、入链数、状态点 | `KnowledgeVaultScan.files[].file_name/relative_path` 与 index 同名条目 | 单击只查看。右键或行尾菜单提供「设为 AI 范围」 | 同上 |

保留现有资产页的筛选字段与列表口径，不新增排序指标。列表不再内嵌编辑器，编辑入口移到抽屉。

### 2.3 关联视图

| 区块 | 内容 | 数据来源 | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| 局部图谱 | 以选中笔记为中心的子图 | `KnowledgeGraphView` 的 local scope（`KnowledgeGraphView.tsx:55`、`:107`），数据 `buildKnowledgeGraph(index)`（`knowledgeGraph.ts:186`） | 拖动、缩放、点击节点切换中心。depth 1-3 可调 | 未选笔记时提示「从左侧选一篇笔记」 |
| 深度与折叠 | depth 选择 1-3，超过预算仍折叠 | `selectGraphView` 的 depth 参数（`knowledgeGraph.ts:362`），折叠沿用 `MAX_FULL_LAYOUT_NODES = 600` 与 `foldedPositions`（`knowledgeGraphLayout.ts:43`、`:322`） | depth 改变只重算前端布局 | — |
| 节点详情 | 节点路径、入链出链、孤立、来源数 | `KnowledgeVaultIndexNote` 字段 | 点击节点打开对应详情抽屉 | — |

关联视图只提供 local scope。全量图入口从 Explorer 与 Research 移除，保留在全景树之外的调试入口不做产品化。

### 2.4 覆盖视图

| 区块 | 内容 | 数据来源 | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| 类型分布条 | 选中主题下的 entity/method/case/question/concept 类型计数条 | `index.notes[]` 按 `wiki_type` 分组计数 | 点击条形进入体系视图并带类型筛选 | 「索引为空」 |
| 质量计数 | orphan、no_source、broken_link 三项计数 | `index.stats.orphans` 与 audit issues 按 `kind`、`location` 过滤到当前主题 | 点击跳到治理页对应审计组 | 全为 0 时显示「该主题未发现结构问题」 |

覆盖视图只用已有字段派生，不引入连接度评分、知识熵或覆盖率加权。百分比只在本主题内计算，分母写在条形末端。

### 2.5 演进视图

| 区块 | 内容 | 数据来源 | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| 按路径聚合的时间线 | 选中主题下各笔记的版本记录，按 `path` 分组，新到旧 | `wiki_recent_updates` 过滤到当前主题路径集合，再用 `buildHistoryTimeline(entries, currentSha)`（`knowledgeWikiView.ts:153`） | 展开某条查看 `diff_summary` | 「还没有版本记录」 |
| 回滚入口 | 可恢复版本的回滚按钮 | `WikiHistoryEntry.new_sha256` 与 `old_snapshot`，`restorable` 判定来自 `buildHistoryTimeline` | 二次确认后 `wiki_rollback(path, targetSha256)`（`api.ts:1987`） | 无快照版本时按钮禁用并说明原因 |

### 2.6 NoteEditorDrawer

| 区块 | 内容 | 数据来源 | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| 阅读 | Markdown 正文与元信息 | `knowledge_vault_read_note` 的 `KnowledgeVaultNote` | 切到编辑、历史、关联 | 读取失败显示错误与重试 |
| 编辑 | edit/preview/raw 三模式，保存、放弃、外部改动重读 | 沿用 `KnowledgeVaultPage.tsx:1565-1800` 的状态与 `knowledge_vault_save_note(relativePath, content, expectedSha256)` | 保存时 sha 冲突则给出冲突提示，不覆盖 | 只读条目禁用编辑 |
| 关联 | 正向链接、反向链接、孤立提示 | `knowledge_vault_note_links(relativePath)` | 点击链接切换当前笔记，抽屉内容原地替换 | 「没有链接到这篇」 |
| 历史 | 单页版本链与回滚 | `wiki_history_list(path)` | 回滚走 ConfirmDialog | 无历史显示空态 |

抽屉宽度 560px 以上，窄屏全屏。关闭时若有未保存修改，走现有 dirty 确认逻辑（`App.tsx:295-302` 的页面级拦截继续保留）。

### 2.7 状态共享

四个视图共享 `index` 与 `selectedTopic`。切换视图不重新请求索引，只用内存快照重算。只有搜索、筛选、读取笔记、拉历史会发命令。选中主题同时写入 Context Store 的 `topic_paths` 候选，是否设为 AI 范围仍由显式动作决定。

### 2.8 D 决策对应

- D1：探索页与详情抽屉。
- D2：局部图只在关联视图。
- D5：引用定位落在 Explorer 与图谱 selectedPath。
- D8：复用 `knowledgeGraph`、`knowledgeGraphLayout`、资产页列表逻辑、编辑器逻辑。

## 3 AI Knowledge Research

### 3.1 定位与布局

研究工作台：范围在左，对话在中，知识侧板在右。Context Indicator 常驻页头。不新增模型系统，走既有引擎链路。

```text
┌──────────┬───────────────────────────────────────────────────────────────────┐
│ 左窄导航  │ AI 研究   [范围：主题/监督检查 · 锁定]  [预算 3.2k/16k] [模型 ▾]   │
│          ├──────────────────────────────┬────────────────────────────┤
│   全景    │ 对话主区                      │ 知识侧板                    │
│   探索    │ 用户：专项检查频次有什么要求？   │ 命中 3 · 邻接 2             │
│ ▸ 研究    │ 助手：……（正文）              │ ▸ 主题/专项检查（命中）      │
│   治理    │ 引用 chips：专项检查 · 频次     │ ▸ 方法/审批流程（邻接）      │
│          │                              │ 来源回溯 2 · 1 未解析        │
│          │ [输入框] [发送]               │ 缺口：审批时限未命中         │
│          │                              │ [设为范围]                  │
└──────────┴──────────────────────────────┴────────────────────────────┘
```

### 3.2 区块清单

| 区块 | 内容 | 数据来源 | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| Context Indicator | 当前范围、锁定状态、预算占用 | `KnowledgeContextState`（新 store）与 deep 响应的 `budget_used/budget_cap` | 点击打开范围选择器，可取消锁定 | 无范围时显示「全库」 |
| 对话主区 | 消息流与输入框 | 既有 HomeChat 消息模型与引擎链路 | 发送时读取 context 快照，带请求序号防旧覆盖 | 新线程显示真实空态，不写示例问题 |
| 引用 chips | 每条回答的引用列表 | `KnowledgeCitation[]`（`knowledgeRetrieval.ts:10-25`），渲染沿用 `HomeChat.tsx:4708-4740` | 点击切到 Explorer 定位并高亮图谱节点。预览卡片形态沿用 `:5217-5250` | 无引用时不显示该行 |
| 知识侧板 | 命中、邻接、来源回溯、缺口 | `KnowledgeDeepQueryResponse.hits[].role`、`adjacency`、`sources_trace[].status/excerpt`、`gaps` | 点击条目打开预览或设为范围 | 「本轮没有命中知识」 |
| 缺口提示 | 未命中的关键词与 tried paths | `KnowledgeDeepQueryResponse.gaps`，以及 `knowledge_audit_run` 对 `.history/retrieval-gaps.jsonl` 的 `retrieval_gap` 聚合计数 | 点击「记入待研究」跳治理的可查看区 | 无缺口时不显示 |
| 模型选择 | 服务商、模型、思考等级 | `ModelPicker` 与 `modelRoutes`/`modelCatalog`（`HomeChat.tsx:5069-5080`） | 选择后下一轮生效 | 未配置端点时引导到设置 |

### 3.3 上下文来源

```text
Context State              请求参数                    宿主链路
scope=topic, topic_paths → knowledgeDeepQuery(question, topicHints) → knowledge_retrieval
filters.wiki_types/tags  → knowledgeVaultSearch(query.wiki_type, query.tags) → vault_search
scope=knowledge, paths   → 同上，按 knowledge_paths 限定结果
```

锁定 topic 时强制携带 `topic_hints`，当前 HomeChat 的 deep 调用没有传（`HomeChat.tsx:3433`），这是 KUI-01 要修的第一处。filters 走既有搜索参数，不新增命令。

### 3.4 知识、推理与未验证的区分

| 类型 | 判定 | 呈现 |
| --- | --- | --- |
| 已有知识 | `hits[].role` 为 hit/adjacent/entity，且引用能定位到 `relative_path` | 知识侧板条目 + 引用 chips，标明类型与来源 |
| 来源证据 | `sources_trace[].status === "resolved"` 且有 `excerpt` | 可展开原文摘录，标注 source_id |
| AI 推理 | 模型回答正文 | 与知识块视觉分离，沿用现有「未复核」口径 |
| 未验证 | `gaps` 非空、`sources_trace` 状态为 unresolved/non_text/read_failed/no_paragraph | 侧板缺口区与引用旁角标，不给置信度分数 |

不引入置信度滑块与打分。引用必须与原文一致，定位只用 `relative_path`，禁止标题模糊匹配（D5）。

### 3.5 开放点

Research 采用独立轻量研究面板，复用 HomeChat 的既有引擎链路、模型调用、流式输出与引用渲染；不搬运 HomeChat 组件，不新建第二套模型路由或第二套检索。研究上下文与首页日常工作对话隔离。已由用户裁决（07-decisions.md 12.1 Q1），不再是开放点。

### 3.6 D 决策对应

- D3：Context State 与会话绑定。
- D4：topic_hints 与 filters，不改宿主命令。
- D5：引用定位。
- D6：不引入置信度滑块。

## 4 Knowledge Governance

### 4.1 定位与布局

回答「哪些必须由人处理、哪些只需要知道、哪些系统已经处理」。三层结构固定，信息展示不进入待办。

```text
┌──────────┬───────────────────────────────────────────────────────────────────┐
│ 左窄导航  │ 知识治理        [必须人工 6] [可查看 14] [已自动处理 23]          │
│          ├──────────────────────────────┬────────────────────────────┤
│   全景    │ 队列列表                      │ 选中项详情                  │
│   探索    │ ◻ 审核：critical 合并 2 页     │ 原因：merge_pages 影响定义段 │
│   研究    │ ◻ 冲突：档案馆/保存年限        │ 操作：merge_pages · critical│
│ ▸ 治理    │ ◻ 整合失败：b-20261201        │ 证据：源 3 段 · 引用 2 条     │
│          │ ◻ 暂存卡：2 张待入库           │ [批准] [要求修改] [驳回]     │
│          │                              │ [确认合并]（二次确认）       │
└──────────┴──────────────────────────────┴────────────────────────────┘
```

### 4.2 三级分层

| 层 | 内容 | 来源 | 是否计数 |
| --- | --- | --- | --- |
| 必须人工 | pending 审核（critical kplan、conflicts、整合失败批次、待入库暂存卡） | `knowledge_review_list` 的 pending 项、`buildKnowledgeConflicts`、`wiki_consolidation_failures.latest`、`knowledge_staging_list` | 计入页签徽标 |
| 可查看 | audit info 级问题、过期低风险清单 | `knowledge_audit_run` 的 `severity === "info"`、`knowledge_quality_report` 的 `expired` | 不计入徽标，只显示总数 |
| 已自动处理 | low/normal 整合操作、最近更新、治理 JSONL | `wiki_recent_updates` 中带 `op_id/task_id` 的条目、`knowledge_governance_list("raw_admissions"\|"review_decisions")` | 不计入徽标 |

### 4.3 必须人工队列

| 区块 | 内容 | 数据来源 | 交互 | 空态 |
| --- | --- | --- | --- | --- |
| 审核卡片 | `KnowledgeReviewItem` 列表，critical 置顶 | `items[].kind/status/kplan.operations[].risk` | 选中后在右侧展开明细，进入 `KnowledgeReviewCenter` 的既有结构 | 「没有待审内容」 |
| 操作明细 | 每个操作的 op、target、risk、reason、content | `kplan.operations[]`，经 `kplanOperations` 展开（`knowledgeWikiView.ts:70`） | 点击 target 跳到 Explorer | — |
| 证据引文 | 来源路径、卡片来源与摘录 | `source_paths[]`、`cards[].sources` | 点击打开原文预览 | 无证据时明确标注「无来源」 |
| 冲突项 | 冲突标题、detail、left/right 对照 | `KnowledgeConflict` | 选中后可用三个决议 | 「没有待处理冲突」 |
| 整合失败批次 | 批次号、失败操作数、最近错误 | `WikiConsolidationFailureSummary.reports/failed_batches/latest` | 展开只读报告 | 「没有失败批次」 |
| 暂存卡 | 待入库卡列表与勾选 | `knowledge_staging_list` | 入库或丢弃，沿用 `KnowledgeStagingInbox` | 「暂存区为空」 |

### 4.4 处理动作

| 动作 | 命令 | 适用 | 确认 |
| --- | --- | --- | --- |
| 批准 | `knowledge_review_decide(id, "approve")` | pending 审核 | 普通项直接执行 |
| 要求修改 | `knowledge_review_decide(id, "request_changes")` | pending 审核 | 直接执行 |
| 驳回 | `knowledge_review_decide(id, "reject")` | pending 审核 | 直接执行 |
| 冲突决议 | `knowledge_conflict_resolve(subject, "resolved" \| "deferred" \| "needs_more", note)` | conflicts | 直接执行 |
| 回滚 | `wiki_rollback(path, targetSha256)` | 演进视图与详情 | ConfirmDialog |
| 批量批准 | `onBatchDecide` 的 consolidation 批量（`KnowledgeReviewCenter.tsx:144-147`） | 同批低风险整合 | 二次确认后执行 |

critical 操作保留二次确认。批量只对 consolidation 队列开放，不允许对 critical 卡片批量批准。

### 4.5 「信息展示 ≠ 人工待办」的落地

- audit info、过期清单、历史更新都不出现在必须人工队列，也不带待办徽标。
- 只有 pending、critical、conflicts、失败批次、待入库卡进入队列计数。
- 已自动处理区只读，不提供操作按钮，避免把记录误当任务。

### 4.6 D 决策对应

- D6：三层分级与动作集合。
- D8：复用 `KnowledgeReviewCenter`、`KnowledgeStagingInbox`、`KnowledgeIngestPanel`。
- D5：条目里的知识点跳转按 `relative_path` 定位。

## 5 页面联动小结

- **全景 → 探索**：点击主题或类型计数，携带 `selectedTopic` 与可选 `wiki_type`。只切页，不改 AI 上下文。
- **探索 → 研究**：详情抽屉的「设为 AI 范围」写入 Context Store，研究页指示条同步。
- **研究 → 探索**：引用点击按 `relative_path` 定位并高亮图谱节点，沿用 D5。
- **治理 → 探索**：审核项与冲突项的 target/source_paths 可跳转到笔记，查看后再决定是否处理。
- **共享状态**：`index`、`scan`、`selectedTopic` 在页面级缓存，Context State 独立于页面生命周期按 thread 持久化。

跨页导航与上下文生命周期细节指向 04 号分册（`04-*.md`）。

## 6 响应式与降级

| 页面 | ≥1024px | <1024px |
| --- | --- | --- |
| 全景 | 左导航 + 树 + 右侧摘要双栏 | 左导航折为图标条，树改下拉 + 列表，摘要在列表上方折叠 |
| 探索 | 左树 + 主区，抽屉右滑 | 单栏，抽屉全屏，视图切换放分段控件 |
| 研究 | 对话主区 + 知识侧板 | 侧板折到对话下方可展开，指示条压成一行 |
| 治理 | 队列 + 详情双栏 | 先队列后详情，详情全屏覆盖，三层用分段控件 |

统一规则：断点以下不出现横向滚动，树不用横向缩进条，抽屉都有显式返回按钮。

## 7 证据与未验证事项

### 7.1 static（已核对代码）

- 主题页类型、目录白名单与 frontmatter 字段：`wiki_page.rs:18-50`、`:103-121`。
- 索引字段：`vault_index.rs:40-128`、`types.ts:826-900`。
- 图谱 local scope、深度、折叠：`KnowledgeGraphView.tsx:55-107`、`knowledgeGraph.ts:186/351/362`、`knowledgeGraphLayout.ts:43/322`。
- 审核动作与冲突决议取值：`knowledge_review.rs:846-852`、`1081-1102`，`api.ts:2323-2337`。
- 历史时间线口径：`knowledgeWikiView.ts:97-180`。
- 引用渲染位置：`HomeChat.tsx:4708-4740`、`:5217-5250`，`TurnRail.tsx` 不含引用代码。
- `KnowledgeLinkPanel` 只被 `TaskManager.tsx:709` 与 `WorkRecordLibrary.tsx:1534` 使用，未纳入知识库页面设计。

### 7.2 script（本次运行的只读命令）

本次只运行 `rg`、`sed`、`grep` 只读核对，覆盖 `desktop/src` 与 `desktop/src-tauri/src`。未运行构建、测试或应用，未读取用户知识库数据。

### 7.3 unverified（未验证）

- 主题树在千篇规模下的展开性能与折叠策略未实测。
- 类型计数与「关联条目」在真实库上的分布未验证，尤其双链归属是否会过度集中。
- 窄窗口线框的可用宽度未截图验证。
- Research 面板形态已定：独立轻面板 + 复用 HomeChat 底层能力（07-decisions.md 12.1 Q1），不再是开放点。
- 缺口聚合的 `min_count = 2` 与条数上限对真实库的影响未验证。读取通道已核实为 `knowledge_audit_run`，其宿主实现直接读 `.history/retrieval-gaps.jsonl`。
- 批量批准对 consolidation 之外队列的行为只按现有代码判断，未做运行验证。

### 7.4 与基线不符之处

- 基线把 `KnowledgeLinkPanel` 列为知识库组件，实际未在知识库页使用，本设计不纳入。
- 基线提到「TurnRail 引用展示」，实际引用在 `HomeChat.tsx`，本设计按实测位置引用。
- 基线称知识库页 30+ 个 `useState`，实测 51 个，页壳重建的必要性更高。

