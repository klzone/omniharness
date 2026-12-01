# KUI 交互与数据映射

> 基线：desktop 0.2.74，HEAD `a91547d34c`。页面设计见 [03-ui-architecture.md](03-ui-architecture.md)，现状见 [01-current-state.md](01-current-state.md)。本文定义页面联动、Focus-to-Context、Context State 生命周期、Payload、预算与引用联动，并给出四页面区块到数据来源的完整映射。v1 不新增宿主命令与字段。

## 1 页面联动关系图

```mermaid
flowchart TD
  OV["全景 Overview"]
  TP["主题节点（topic 页）"]
  KN["知识点（单篇笔记）"]
  REL["关联知识（局部图邻居）"]
  EX["探索 Explorer"]
  RE["AI 研究 Research"]
  CP["引用 chips"]
  QA["质量问题（audit issue）"]
  GV["治理 Governance"]
  EV["演进视图（时间线）"]

  OV -->|点击主题节点 / 携带 topic_path| TP
  TP -->|进入 Explorer / 携带 relative_path| EX
  EX -->|打开详情抽屉 / 携带 relative_path| KN
  KN -->|打开关联视图 / 携带 selectedPath| REL
  KN -->|设为 AI 范围 / 携带 scope=topic + topic_paths| RE
  REL -->|设为 AI 范围 / 携带 knowledge_paths| RE
  RE -->|回答引用点击 / 携带 relative_path + source_id| CP
  CP -->|定位 / 携带 relative_path| EX
  EX -->|图谱高亮 / 携带 selectedPath| REL
  QA -->|审计项点击 / 携带 location + kind| KN
  GV -->|审核项 target 点击 / 携带 relative_path| KN
  KN -->|保存或回滚成功 / 携带 path| EV
  EV -->|时间线条目点击 / 携带 path + sha| KN
```

边的数据约定：

| 边 | 触发动作 | 携带数据 |
| --- | --- | --- |
| 全景到主题 | 点击树节点或类型计数 | `topic_path`，可选 `wiki_type` |
| 主题到探索 | 点击节点标题或「在探索中打开」 | `relative_path`、`selectedTopic` |
| 探索到知识点 | 点击列表项或搜索命中 | `relative_path`、`snippet_line` |
| 知识点到关联 | 打开关联视图 | `selectedPath`、`depth` |
| 知识点到研究 | 设为 AI 范围 | `scope`、`topic_paths` 或 `knowledge_paths`、`filters` |
| 研究到引用 | 点击引用 chip | `relative_path`、`kind`、`source_id` |
| 引用到探索 | 定位引用 | `relative_path` |
| 引用到图谱 | 高亮节点 | `selectedPath` |
| 质量到知识点 | 点击 audit issue | `location` 解析出的路径、`kind` |
| 治理到知识点 | 点击审核 target 或 source_paths | `relative_path` |
| 知识点到演进 | 保存、回滚成功 | `path` |
| 演进到知识点 | 点击版本条目 | `path`、`new_sha256` |

所有跳转只改变页面位置与选中项，不改变 AI 上下文。唯一改变上下文的动作是第 2 节的「设为 AI 范围」。

## 2 Focus-to-Context 完整设计

### 2.1 浏览与设为范围的区别

| 动作 | 语义 | 副作用 |
| --- | --- | --- |
| 单击节点、行、引用 | 浏览。打开详情、高亮图谱、展开树 | 无。Context State 不变 |
| 「设为 AI 范围」 | 显式把当前选择写入 Context State | 写 store、刷新 Indicator、下次请求携带 |

「设为 AI 范围」只在四个位置出现：主题树节点菜单、Explorer 详情页头、Research 侧板条目、引用卡片。按钮文案固定，不用图标替代，避免与收藏、置顶混淆。

### 2.2 范围操作矩阵

| 操作 | 入口 | 交互 | Context State 变化 | 反馈 |
| --- | --- | --- | --- | --- |
| 主题锁定 | 主题树节点菜单 | 点击后弹出确认，确认后锁定 | `scope: "topic"`、`topic_paths: [topicPath]`、`locked: true` | Indicator 变为「主题/专项检查 · 已锁定」，按钮变为「解除范围」 |
| 子主题锁定 | 子层节点菜单 | 同主题锁定，路径取子层 | `topic_paths` 为子目录路径 | 树节点保持高亮，父层可继续浏览 |
| 知识点锁定 | 详情抽屉页头 | 确认后锁定单篇 | `scope: "knowledge"`、`knowledge_paths: [relative_path]` | Indicator 显示「知识点/频次页 · 已锁定」 |
| 多主题选择 | 树节点多选后批量设为范围 | 勾选 2 个以上节点，一次确认 | `scope: "multi"`、`topic_paths: [...]` | Indicator 显示「3 个主题 · 已锁定」 |
| 相关扩展 | 关联视图侧板 | 把邻居加入当前范围 | `knowledge_paths` 追加，保留原 scope | Indicator 计数加一，提示「已加入 2 篇关联」 |
| 解除 | Indicator 的「解除范围」 | 直接解除，不再弹确认 | `scope: "global"`、清空路径与 filters、`locked: false` | Indicator 回到「全库」 |
| 切换 | 已有范围时点另一个「设为范围」 | 弹确认，说明将替换当前范围 | 整体替换路径与 filters | 提示「范围已切换」 |

### 2.3 误操作防护

- 锁定写库前弹一次轻确认，文案包含范围名称与将影响的会话标题。
- Indicator 常驻 `locked` 状态，锁定后颜色与文字同时变化，不只靠图标。
- 解除范围不需要确认，因为解除是回到默认全库，风险低。
- 切换范围需要确认，因为会覆盖既有选择。
- 页面切换、页签切换、抽屉开关都不改变锁定状态。

## 3 Context State 全生命周期

### 3.1 数据结构

```ts
interface KnowledgeContextState {
  scope: "global" | "topic" | "knowledge" | "multi" | "filtered";
  topic_paths: string[];
  knowledge_paths: string[];
  filters: { wiki_types: string[]; tags: string[] };
  locked: boolean;
  bound_thread_id: string;
  updated_at: string;
}
```

与 D3 一致。字段只存范围，不存检索结果、不存命中列表。

### 3.2 生命周期表

| 阶段 | 行为 | 持久化 | 备注 |
| --- | --- | --- | --- |
| 创建 | 首次进入某线程且无记录时写入 `global` | localStorage | 新线程即 global，见 D3 |
| 切换 | 「设为范围」或「切换」 | 写入同一 key | 替换而非累加，多主题走 `multi` |
| 锁定 | 确认后 `locked: true` | 写入 | 锁定只影响提示与发送策略，不冻结数据 |
| 清除 | 「解除范围」 | 写回 global | 不发任何命令 |
| 会话绑定 | 读取 HomeChat 当前 thread id | — | thread id 来自 `SceneThread.id`（`sceneThreads.ts:32`） |
| 页面切换 | 组件卸载重挂 | 从 store 恢复 | 与页面生命周期解耦 |
| 请求失败 | 保留 context，只报错 | 不写 | 失败后可直接重试，不清范围 |

### 3.3 持久化与隔离

- key 形如 `omnidesk.knowledge.context.v1.<threadId>`，按线程隔离。
- 线程 id 的读写沿用 `sceneThreads.ts`（`:32-79` 的 `SceneThread` 与 `onThreadStoreChange`），不新建会话体系。
- 线程删除后对应 key 一并清理，避免残留。
- 读取失败或 JSON 损坏时回落到 `global`，并保留一条可诊断的 notice。
- 不做跨线程继承。分叉线程（`ForkOrigin`）默认也从 global 开始，除非用户显式设置。

### 3.4 防串扰与防旧返回覆盖

- **请求序号**：沿用 `KnowledgeVaultPage.tsx:237-320` 的 `loadSeq` 模式。发送时 `const seq = ++sendSeq.current`，返回时 `if (seq !== sendSeq.current) return`，丢弃旧响应。
- **快照**：发送瞬间读取 Context State 并冻结为 `requestContext`，本轮所有检索与引用都基于该快照。期间用户改范围，只影响下一轮。
- **thread 校验**：响应回来时再比对 `bound_thread_id`，不一致直接丢弃，防止快速切线程时把 A 的结果写进 B。
- **现状差距**：HomeChat 目前以 `inflightTaskId` 与引擎事件 `seq` 维护单轮状态（`HomeChat.tsx:755`、`:1827`、`:2795`），没有前端请求序号。KUI-01 需要在知识检索分支补这一层，不改引擎协议。

## 4 Context Indicator 规格

| 项 | 规格 |
| --- | --- |
| 位置 | Research 页头常驻，紧随标题行。HomeChat 顶部只在使用非 global 范围时显示一条紧凑提示 |
| 范围 | `global` 显示「全库」。`topic` 显示「主题/标题」。`multi` 显示「N 个主题」。`knowledge` 显示「知识点/文件名」。`filtered` 显示「筛选/类型+标签」 |
| 锁定态 | `locked` 时显示锁形图标与「已锁定」文字，解除按钮与范围文字同级 |
| 检索模式 | 显示本次将走的档位：Smart 时显示「自动」，解析后显示 `fast` 或 `deep`，并给一句话原因（`classifyQueryMode.reasons`） |
| 预算 | 显示 `budget_used / budget_cap`，仅 deep 返回后更新。无数据显示「—」，不估算 |
| 修改入口 | 点击范围文字打开范围面板，列出当前主题、知识点与 filters，可增删 |
| 清除入口 | 「解除范围」按钮，直接回到 global |
| 状态如实 | 未检索前预算区显示「待检索」，不显示伪造的剩余额度 |

Indicator 不进入其他三个页面。全景与探索只显示「当前 AI 范围：主题/xxx」的一行只读提示，避免用户以为浏览即改范围。

## 5 Context Payload 示例

### 5.1 knowledge_deep_query

```json
{
  "question": "专项检查的频次和审批流程有什么要求",
  "topicHints": ["专项检查", "审批流程"]
}
```

| 字段 | 含义 | 来源（UI 状态） | 用途 | 生命周期 |
| --- | --- | --- | --- | --- |
| `question` | 本轮问句 | Research 输入框 / HomeChat 输入 | 词法检索与缺口记录 | 单轮 |
| `topicHints` | 主题提示词，影响词项与邻接扩展 | Context State 的 `topic_paths` 映射为标题（取路径末段，多个取全部） | 把检索收窄到主题，提高邻接命中 | 单轮，随快照冻结 |

现状 `api.ts:1935` 与 `HomeChat.tsx:3433` 都支持该参数，但 HomeChat 目前没传。封装形态是 `invoke("knowledge_deep_query", { question, topicHints })`。

### 5.2 knowledge_vault_search

```json
{
  "query": {
    "keyword": "专项检查",
    "tags": ["监督"],
    "properties": [],
    "wiki_type": "topic"
  }
}
```

| 字段 | 含义 | 来源（UI 状态） | 用途 | 生命周期 |
| --- | --- | --- | --- | --- |
| `keyword` | 字面子串关键词 | 搜索框或 `knowledgeSearchKeyword` 抽取结果 | 命中标题、标签、属性与正文行 | 单次检索 |
| `tags` | 标签过滤 | Context State `filters.tags` | 收窄到标签 | 会话内（随快照） |
| `properties` | frontmatter 属性键值过滤 | Explorer 属性筛选，沿用现有输入（`KnowledgeVaultPage.tsx:173-174`、`:894-901`） | 精确属性匹配 | 单次检索 |
| `wiki_type` | 单值类型过滤 | Context State `filters.wiki_types[0]` | 收窄到 topic/entity 等一类 | 单次检索 |

限制：`wiki_type` 是单值（`types.ts:513-521`），选多个类型时需要按类型分别调用再合并结果，或者放弃类型过滤只保留 tags。v1 不新增多值字段。

### 5.3 Context Mode 到 Payload 的映射

| mode | topic_hints | tags | wiki_type | 说明 |
| --- | --- | --- | --- | --- |
| `global` | 空数组 | 空 | 不传 | 全库检索，走默认词表 |
| `topic` | 单个主题标题 | 可为空 | 可为空 | 锁定主题时强制携带 |
| `multi` | 多个主题标题 | 可为空 | 可为空 | 顺序按用户选择顺序 |
| `filtered` | 空或沿用主题 | `filters.tags` | `filters.wiki_types[0]` | 多类型需拆成多次调用 |
| `knowledge` | 无对应字段 | 无 | 无 | v1 命令不接受单篇路径，暂以所属主题降级，无主题则回落 global 并提示。列入 KUI-05 开放点 |

`knowledge` 的缺口是现有命令能力边界，不是设计遗漏。禁止用标题模糊匹配补位。

## 6 Context Strategy 与 Token 预算

### 6.1 现有三档

| 档 | 上限 | 常量 | 行为 |
| --- | --- | --- | --- |
| fast | 3000 字 | `KNOWLEDGE_CONTEXT_MAX_CHARS`（`knowledgeRetrieval.ts:39`） | 最多 3 条命中、2 张卡读正文 |
| 关联 | 8000 字 | `RELATED_CONTEXT_MAX_CHARS`（`knowledge_retrieval.rs:29`） | 命中页 + 邻接页 + 实体页 |
| 深度 | 16000 字 | `DEEP_CONTEXT_MAX_CHARS`（`knowledge_retrieval.rs:31`） | 关联结果 + raw Source 回溯 |

全量上下文不存在：没有任何命令接受「整库」参数，宿主按页数与字数双重裁剪。**禁止实现 Full Context**，也不允许把整库正文拼进 prompt。

### 6.2 Smart Retrieval

Smart 即 `classifyQueryMode`（`knowledgeRetrieval.ts:109`）。规则：命中 `DEEP_MARKERS`（`研究、分析、对比、冲突、清单、自查` 等）或多主题词命中即 deep，否则 fast。UI 显示档位与理由，用户不需要手选 fast/deep。锁定主题不强制 deep，只强制携带 `topic_hints`。

### 6.3 预算分解

```text
单轮输入
├── 系统提示与场景规则        未知上限，由现有 prompt 组装器决定
├── 对话历史                  最近 10 条，user 600 字 / assistant 900 字，总 6000 字截断
└── 知识检索
    ├── fast                 3000 字
    └── deep                 关联 8000 字 + raw 回源剩余额度，总计 16000 字
```

历史截断沿用 `homeThreadSourceText`（`HomeChat.tsx:89-102`）：首条用户消息与最近 10 条，单条 600/900 字，整体 6000 字。这三块是并行的独立上限，没有统一 token 记账，引擎也未上报 usage（GOALS.md 明确记未知，不估算）。

### 6.4 超大主题降级

当 `topic_hints` 命中的页面过多时，按以下顺序降级：

1. 主题收窄：优先使用子主题路径的末段标题，减少泛化词。
2. 类型收窄：附加 `wiki_type` 过滤，把候选限定在 topic 或所需类型。
3. 预算截断：宿主按页预算与总预算裁剪，响应里 `budget_used/budget_cap` 如实返回。
4. 缺口记录：未命中的词写 `retrieval-gaps.jsonl`，Research 侧板显示为缺口。

「限定最近更新」在现有命令里没有时间过滤字段，v1 不实现。需要宿主新增参数才可做，列入开放点，不伪造排序。

### 6.5 超限与资源预警

响应已带三个字段，界面必须如实使用：

- `KnowledgeVaultSearchResponse.budget_exhausted`：搜索预算耗尽，提示「结果可能不完整」。
- `KnowledgeVaultSearchResponse.hits_truncated`：命中被截断，显示实际命中数并禁用「还有更多」暗示。
- `KnowledgeDeepRetrievalPage.truncated`：单页正文被截断，引用卡片标注「节选」。
- `budget_used > 0.9 * budget_cap` 时 Indicator 变琥珀色，并提示可锁定更窄的主题。

## 7 AI Citation 联动

### 7.1 引用结构

```ts
interface KnowledgeCitation {
  title: string;
  relative_path: string;
  kind?: "wiki" | "source";
  role?: "hit" | "adjacent" | "entity" | string;
  source_id?: string;
}
```

字段来源：`citationsFromHits`（fast 档）与 `citationsFromDeep`（deep 档，`knowledgeRetrieval.ts:249`）。Wiki 页记 `kind: "wiki"` 与 `role`，raw 回溯记 `kind: "source"` 与 `source_id`。

### 7.2 点击行为

| 现状 | 增强后 |
| --- | --- |
| 点击 chip 调用 `knowledgeVaultReadNote(relative_path)` 并打开弹层 `citationPreview`（`HomeChat.tsx:4712-4740`、`:5217-5250`） | 点击 chip 切到 Explorer，按 `relative_path` 打开详情抽屉，同时把 `selectedPath` 写入图谱，高亮节点 |

预览弹层保留为快速查看，详情抽屉承担完整阅读与编辑。两者都只用 `relative_path` 定位。

### 7.3 raw 与 Source 引用

- `kind: "source"` 的引用指向 `raw/` 路径，只读打开，不进入编辑器。
- 定位时显示 `source_id`，用于与治理记录对账。
- raw 文件若不可读，提示「来源不可读」并保留路径，不做标题回退。

禁止用标题模糊匹配作为唯一定位机制。标题只用于展示，路径才是定位键（D5）。

## 8 数据映射总表

### 8.1 全景 Overview

| 区块 | 命令 | type 字段 | 前端聚合 | 空态 |
| --- | --- | --- | --- | --- |
| 主题树 | `knowledge_vault_rebuild_index` 或 `knowledge_vault_index_status` | `KnowledgeVaultIndex.notes[]` 的 `relative_path/wiki_type/backlink_count/outlink_count/orphan` | 新纯函数（目录分组，无后端） | 「索引未构建」 |
| 类型计数 | 同上 | `notes[].wiki_type`、`links[].status/target_path` | 分组计数纯函数 | 该类型为 0 时隐藏 |
| 关键状态 | `knowledge_review_list`、`buildKnowledgeConflicts`、`wiki_consolidation_failures`、`knowledge_audit_run` | `KnowledgeReviewListing.items[].status`、`broken`、`failed_batches`、issues `kind` | `countPendingReviews`、`buildKnowledgeConflicts`、`auditKindGroups` | 全 0 隐藏整块 |
| 人工介入 | 同关键状态 | `kplan.operations[].risk/reason`、`KnowledgeConflict.detail` | `riskTone`、`highestRisk` | 「没有需人工事项」 |
| 观察信号 | 索引、审计、失败摘要 | `stats.orphans/notes`、issues severity、`failed_batches`。缺口计数取 `.history/retrieval-gaps.jsonl` 经 `knowledge_audit_run` 聚合的结果 | 新增纯函数（比值与计数） | 「等待索引」 |
| 最近演进 | `wiki_recent_updates` | `WikiHistoryEntry[]` | `buildHistoryTimeline`、`historyActionLabel` | 「没有版本记录」 |

### 8.2 探索 Explorer

| 区块 | 命令 | type 字段 | 前端聚合 | 空态 |
| --- | --- | --- | --- | --- |
| 目录树与列表 | `knowledge_vault_scan` | `KnowledgeVaultScan.files[]` | `wikiNotes`、`rawFiles` | 「没有条目」 |
| 搜索与筛选 | `knowledge_vault_search` | `KnowledgeVaultSearchResponse.hits[]` | 无（结果直用） | 「没有匹配」 |
| 详情阅读 | `knowledge_vault_read_note`、`knowledge_vault_parse_note` | `KnowledgeVaultNote/KnowledgeVaultParsedNote` | 无 | 读取错误提示 |
| 关联图 | 索引已加载，无新命令 | `KnowledgeVaultIndex` | `buildKnowledgeGraph`、`selectGraphView`、`computeLayout` | 「先选一篇笔记」 |
| 正向/反向链接 | `knowledge_vault_note_links` | `KnowledgeVaultNoteLinks` | 无 | 「没有链接」 |
| 覆盖视图 | 索引 + 审计 | `notes[]`、issues `kind/location` | 分组计数纯函数 | 「该主题无结构问题」 |
| 演进视图 | `wiki_recent_updates`、`wiki_history_list`、`wiki_rollback` | `WikiHistoryEntry[]` | `buildHistoryTimeline` | 「没有版本记录」 |

### 8.3 研究 Research

| 区块 | 命令 | type 字段 | 前端聚合 | 空态 |
| --- | --- | --- | --- | --- |
| Context Indicator | 无（store） | `KnowledgeContextState` | — | 「全库」 |
| 对话 | 既有 `host.submitTask` / `taskStatus` | 引擎消息 | `composeConversationPrompt` | 真实空态 |
| 引用 chips | 无（随回答返回） | `KnowledgeCitation[]` | `citationsFromHits` / `citationsFromDeep` | 无引用隐藏 |
| 知识侧板 | `knowledge_deep_query` 或 `knowledge_vault_search` | `KnowledgeDeepQueryResponse` / `KnowledgeVaultSearchResponse` | 无 | 「本轮没有命中」 |
| 缺口 | 同上 | `gaps`，以及 `knowledge_audit_run` 的 issues `kind === "retrieval_gap"`（宿主读 `.history/retrieval-gaps.jsonl` 聚合） | `auditKindGroups` | 无缺口隐藏 |
| 预算 | 同上 | `budget_used/budget_cap`、`budget_exhausted` | — | 「待检索」 |
| 模型选择 | 既有模型路由 | `modelRoutes/modelCatalog/engineProfile` | `ModelPicker` | 未配置引导设置 |

### 8.4 治理 Governance

| 区块 | 命令 | type 字段 | 前端聚合 | 空态 |
| --- | --- | --- | --- | --- |
| 审核队列 | `knowledge_review_list` | `KnowledgeReviewListing.items[]` | `countPendingReviews`、`reviewKindCounts` | 「没有待审」 |
| 操作明细 | 无（随队列返回） | `kplan.operations[]` | `kplanOperations`、`highestRisk`、`riskTone` | — |
| 冲突 | `knowledge_governance_list("review_decisions")` + scan + index | `KnowledgeConflict` | `buildKnowledgeConflicts` | 「没有冲突」 |
| 整合失败 | `wiki_consolidation_failures` | `WikiConsolidationFailureSummary` | 无 | 「没有失败批次」 |
| 暂存卡 | `knowledge_staging_list` | `KnowledgeStagingList.cards[]` | 无 | 「暂存区为空」 |
| 可查看审计 | `knowledge_audit_run` | issues `severity === "info"` | `auditKindGroups` | 折叠隐藏 |
| 过期清单 | `knowledge_quality_report` | `expired[]`、`threshold_days` | 无 | 「没有过期条目」 |
| 自动处理记录 | `wiki_recent_updates`、`knowledge_governance_list` | `WikiHistoryEntry`、`KnowledgeGovernanceRecord` | `buildHistoryTimeline` | 「暂无自动记录」 |
| 处理动作 | `knowledge_review_decide`、`knowledge_conflict_resolve`、`wiki_rollback` | — | — | — |

### 8.5 前端纯函数清单（无需新后端）

`auditKindGroups`、`warnAuditIssues`、`reviewKindCounts`、`kplanOperations`、`highestRisk`、`riskTone`（`knowledgeWikiView.ts`），`buildKnowledgeConflicts`、`wikiNotes`、`rawFiles`、`countPendingReviews`（`knowledgeHub.ts`），`buildKnowledgeGraph`、`selectGraphView`、`normalizeTag`（`knowledgeGraph.ts`），`computeLayout`、`foldedPositions`、`radiusOf`（`knowledgeGraphLayout.ts`），`classifyQueryMode`、`detectKnowledgeIntent`、`knowledgeSearchKeyword`、`citationsFromHits`、`citationsFromDeep`、`buildKnowledgeContext`、`knowledgeContextFor`（`knowledgeRetrieval.ts`）。

本设计新增的前端纯函数只有三个：目录树分组、类型计数、观察信号比值。都不发命令。

## 9 证据与未验证事项

### 9.1 static（已核对代码）

- `loadSeq` 模式：`KnowledgeVaultPage.tsx:237`、`:279`、`:298`、`:317`、`:784`。
- 历史截断：`HomeChat.tsx:89-102`，600/900 字与 6000 字上限。
- 档位判定与词表：`knowledgeRetrieval.ts:55-135`。
- 引用生成与字段：`knowledgeRetrieval.ts:10-25`、`:186-270`。
- 预算常量：`knowledgeRetrieval.ts:39-45`、`knowledge_retrieval.rs:29-31`。
- 搜索参数：`KnowledgeVaultSearchQuery`（`types.ts:513-521`），单值 `wiki_type`。
- 线程身份：`sceneThreads.ts:32-79`。
- 引用现状渲染：`HomeChat.tsx:4708-4740`、`:5217-5250`。

### 9.2 script（本次运行的只读命令）

本次只做 `rg`、`grep`、`sed` 只读核对，未运行构建、测试或应用，未读取用户知识库数据。

### 9.3 unverified（未验证）

- `loadSeq` 在知识检索分支的实际覆盖范围未运行验证，只能确认它用于笔记读取与索引加载。
- HomeChat 是否有其他时序保护未穷举，本文只确认它没有前端请求序号。
- localStorage 键名与容量在长会话下的表现未实测。
- `wiki_type` 多选拆分的调用次数与延迟未测。
- 超大主题的真实规模与缺口数量未对账。
- 系统提示的实际字数未统计，预算分解里的「未知上限」是现状。
- 最近更新降级因缺少时间过滤字段未实现，列为开放点。

### 9.4 与基线不符之处

- 基线要求「限定最近更新」的超大主题降级，现有 `knowledge_deep_query` 与 `knowledge_vault_search` 都没有时间过滤字段，v1 无法在不改宿主的前提下实现，已如实标注为开放点。
- Context State 按 D3 定义了 `knowledge` scope，但现有命令不接受 `knowledge_paths`，v1 只能按所属主题降级，已写明边界。
- 基线提到的 TurnRail 引用展示不存在，引用渲染在 `HomeChat.tsx`。

