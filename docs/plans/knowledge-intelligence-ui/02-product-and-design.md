# KUI 产品定位与设计规范

> 基线：desktop 0.2.74，HEAD `a91547d34c`，规划阶段文档。现状与问题见 [01-current-state.md](01-current-state.md)。本文承接主 Agent D1-D10 决策，给出产品定位、分层落点、导航、视觉与交互规范。文中 `文件:行号` 来自当前工作区实测。

## 1 核心定位

### 1.1 定位陈述

知识库的第一消费者是 AI，第二消费者是人。AI 通过检索拿到带来源的上下文并写进回答，人负责掌握知识全貌、判断质量、在关键处做决策。界面不为「管理文件」而存在，而为「让人看懂 AI 在用什么知识、还缺什么、哪里需要人」而存在。

这条定位决定三件事：

- 知识条目不需要被逐篇翻阅才能产生价值，价值发生在对话里。
- 人需要的是一个能回答「我的知识库长什么样、哪里不可靠」的全景面。
- 人的操作集中在例外：冲突、critical 变更、审核、缺口。其余交给自动化与可追溯记录。

### 1.2 十条原则与本项目落地

**AI First。** 默认流程是对话触发检索，知识先被模型使用，再被人查看。落地在 HomeChat 的现有链路（`HomeChat.tsx:3427-3484`），全景页展示的是「AI 的资产与瓶颈」，不是文件目录。

**Overview First。** 进入知识库先看到全貌，再决定去哪。落地为 D1 的 Overview 首页与 D2 的主题分层树，替掉现在的统计卡堆叠（`KnowledgeDashboard.tsx:192-213`）。

**Map First。** 结构先于清单。主题、类型、来源、质量要在一张树上同时可见。落地为 HTML/CSS 主题树，节点带密度与状态标注，数据来自 `index.notes` 的 `wiki_type`、目录与 audit issues 映射。

**Conversation Driven。** 研究与提问发生在对话中。落地为 Knowledge Research 独立轻量研究面板（复用 HomeChat 引擎链路与引用渲染，不搬运组件），知识库页提供范围指示与引用去向，见第 6 节 Focus-to-Context（面板形态见 07-decisions.md 12.1 Q1）。

**Automation First。** low/normal 的整合操作、索引构建、缺口记录默认自动完成。落地沿用 `consolidation_knowledge.rs:755-760` 的风险策略，界面只呈现「系统已处理」的记录，不要求人逐条确认。

**Human on Exception。** 人只看 critical 操作、冲突、失败批次、pending 审核。落地为 Governance 的三层分级与 D6，驾驶舱里混排的审计 info 与待办（`KnowledgeDashboard.tsx:216-595`）必须拆开。

**Progressive Disclosure。** 先给主题与计数，再给条目，再给正文与关系。落地为 Overview -> Explorer 列表 -> 详情抽屉 -> 局部图谱四级递进，局部图只在节点详情出现。

**Evidence Traceability。** 每个回答都能回到 Wiki 页与 raw 来源。落地沿用 `KnowledgeCitation`（`knowledgeRetrieval.ts:10-25`）与 `sources_trace`，引用点击定位到 Explorer 并高亮图谱节点。

**Data Driven。** 所有展示来自扫描、索引、审计、治理记录，不生成示意数字。落地遵守 GOALS.md 的「数据诚实」基线，空态就是空态，观察信号用真实计数。观察信号阈值为前端常量表（见 06 KUI-02 步骤 3），初值开发阶段定，调整不新增数据层。

**Minimalism。** 一屏只回答一个问题，删掉重复计数与装饰性标签。落地为四页各自一个主任务，共用一套容器与排版，不再在每个区块重复「有多少」。

## 2 分层架构定位

### 2.1 五层与现有代码落点

| 层 | 职责 | 现状落点 | 本轮动作 |
| --- | --- | --- | --- |
| UI Layer | 呈现全貌、探索、研究、治理，承接点击与范围设置 | `App.tsx:441-453`、`KnowledgeVaultPage.tsx`、`KnowledgeDashboard.tsx`、`KnowledgeGraphView.tsx`、`HomeChat.tsx` | 重建页面壳与左导航，其余组件按 D8 处置 |
| Context Bridge | 保存「当前 AI 范围」，绑定会话线程，提供读写与订阅 | 不存在。`rg 'knowledgeContextStore|useSyncExternalStore'` 在 `desktop/src` 无结果 | 新增 `desktop/src/knowledgeContextStore.ts`，useSyncExternalStore 极简实现，按 thread id 存 localStorage |
| Context Builder (Router) | 判定意图、选择档位、按预算组装上下文与引用 | `knowledgeRetrieval.ts`（`detectKnowledgeIntent`:137、`classifyQueryMode`:109、`buildKnowledgeContext`:194、`knowledgeContextFor`:219）与宿主 `knowledge_retrieval.rs`（`deep_query`:807、预算常量 `:29-31`） | 不新建重复模块。v1 只在调用处补 topic_hints 与 filters |
| AI Layer | 组装 prompt、提交任务、承接模型输出 | `HomeChat.tsx` 提交链路、`composeConversationPrompt`、宿主 `task_shell` 与引擎适配 | 接收 Bridge 传来的范围快照，其余不变 |
| Citation Layer | 生成引用、渲染引用、点击定位 | `knowledgeRetrieval.ts` 的 `KnowledgeCitation` 与 `citationsFromDeep`/`citationsFromHits`，`HomeChat.tsx:4708-4740` 渲染，`:5217-5250` 预览 | 定位目标从弹层改为 Explorer 与图谱高亮，数据结构不动 |

分层边界的一条硬约束：Context Bridge 只存范围与绑定，不存检索结果，也不参与检索决策。检索口径仍然只有一个来源，即 `knowledgeRetrieval.ts` 与宿主 `knowledge_retrieval.rs`。

### 2.2 分层关系图

```mermaid
flowchart LR
  subgraph UI["UI Layer"]
    OV["Overview 全景"]
    EX["Explorer 探索"]
    RE["Research 研究"]
    GV["Governance 治理"]
    HC["HomeChat 对话"]
  end

  subgraph BR["Context Bridge（新增）"]
    CS["knowledgeContextStore.ts<br/>scope / topic_paths / filters / locked / thread_id"]
  end

  subgraph CB["Context Builder / Router（沿用）"]
    KR["knowledgeRetrieval.ts<br/>intent / mode / budget / assemble"]
    HR["knowledge_retrieval.rs<br/>deep_query / adjacency / gaps"]
    VS["vault_search.rs<br/>关键词与标签"]
  end

  subgraph AI["AI Layer"]
    PR["composeConversationPrompt"]
    TK["task_shell → 引擎"]
  end

  subgraph CT["Citation Layer"]
    KC["KnowledgeCitation[]"]
    CP["citation 点击 → Explorer 定位 + 图谱高亮"]
  end

  OV -->|设为范围| CS
  EX -->|设为范围| CS
  RE -->|锁定范围| CS
  CS -->|snapshot| HC
  HC --> KR
  KR --> HR
  KR --> VS
  HR --> PR
  VS --> PR
  PR --> TK
  TK --> KC
  KC --> CP
  CP --> EX
  CP --> GV
```

图中 `CS` 是唯一新增节点，其余都是既有模块的接线调整。

## 3 导航结构

### 3.1 左导航四项

Dock 保留单一「知识库」入口（`Dock.tsx:38-46`），进入后页面左侧出现窄导航，替代现有的三个 tab（`KnowledgeVaultPage.tsx:1067-1103`）。

| 项 | 一句话职责 | 主要数据 |
| --- | --- | --- |
| 全景 Overview | 回答「我的知识库长什么样、哪里不可靠」 | 索引笔记、audit、scan、逾期、观察信号 |
| 探索 Explorer | 回答「某个主题或某篇笔记具体是什么、和谁相连」 | 扫描文件、笔记正文、索引链接、局部图 |
| AI 研究 Research | 回答「围绕这个范围，AI 能查到什么、还缺什么」 | 检索结果、预算、gaps、引用 |
| 治理 Governance | 回答「哪些必须由人处理、哪些系统已处理」 | 审核队列、冲突、整合失败、治理记录、历史 |

### 3.2 与 Dock、HomeChat 的关系

- **Dock**：只保留一个知识库图标，四项不进入 Dock，避免外层导航出现二级入口。
- **HomeChat**：仍是日常工作对话入口。知识库页的 Research 是独立轻量研究面板（复用 HomeChat 引擎链路，不搬运组件），提供「范围锁定 + 检索预览 + 引用去向 + 对话研究」。两者通过 thread id 隔离各自的 Context State（见 07-decisions.md 12.1 Q1/Q2）。
- **引用回跳**：HomeChat 的引用点击进入 Explorer 定位。当前只开弹层（`HomeChat.tsx:4712-4724`、`:5217`），本轮改为切场景并携带 `selectedPath`。

### 3.3 页面层级

```text
知识库（Dock 入口）
├── 左窄导航
│   ├── 全景 Overview        （默认页）
│   ├── 探索 Explorer        （列表 + 详情抽屉）
│   ├── AI 研究 Research     （范围 + 检索 + 缺口）
│   └── 治理 Governance      （三层分级队列）
└── Explorer 详情抽屉 NoteEditorDrawer
    ├── 阅读（preview）
    ├── 编辑（edit，沿用现有保存与冲突逻辑）
    ├── 原文（raw）
    ├── 关联（正向/反向链接 + 局部图谱）
    └── 历史（版本链与回滚）
```

阅读与编辑不再是独立页面或独立页签，降级为 Explorer 内的抽屉。现有编辑能力不删除，三模式切换、保存、放弃、外部改动重读、冲突提示全部保留，只是容器的位置变化（源码在 `KnowledgeVaultPage.tsx:1565-1800`）。

## 4 视觉体系

### 4.1 沿用的设计令牌

材质沿用 Neo-Skeuomorphism。变量定义在 `desktop/src/theme.css:126-160`，容器样式在 `:4492-4497`。

| 维度 | 取值 | 用法 |
| --- | --- | --- |
| 底材 | `--od-neu-bg #f2e9d8`、`--od-neu-surface #f3ebdb` | 页面底与面板面 |
| 凸起面 | `--od-neu-surface-high #faf3e5` | 抽屉、浮层、选中态 |
| 凹陷面 | `--od-neu-sunken #e9dfca`、`--od-neu-sunken-deep #e0d4bc` | 输入框、分段控件槽 |
| 墨色 | `--od-neu-ink #2c2823`、`--od-neu-ink-2 #5b5349`、`--od-neu-ink-3 #6b6152` | 标题、正文、次要信息 |
| 强调 | `--od-neu-accent #a24e2c`、`--od-neu-accent-soft #f3e2d6` | 主操作、选中、链接 |
| 圆角 | 16px 页头、20px 面板、22px 大区块 | 现用档位，不再新增 |
| 阴影 | `--od-neu-raise-1/2/3`、`--od-neu-inset-1` | 面板、浮层、输入槽 |
| 字号 | 22px 页标题、18px 区块标题、12.5px 卡片题、11.5px 正文、10px 等宽元信息 | 沿用现有档位，不引入更小字号 |

规则：一屏最多两层凸起（页面底 + 面板），抽屉与浮层用更高一级阴影，禁止叠三层阴影。`pj-panel` 作为标准容器继续使用，新页面不再新增玻璃卡样式（现有 `bg-white/80` 列表卡在 Explorer 重建时收敛为面板）。

### 4.2 质量状态色规范

状态色只用于标注，不用于大面积背景。

| 状态 | 颜色策略 | 依据 |
| --- | --- | --- |
| 正常 | 墨色或弱化 `--od-neu-ink-3`，无彩色 | 不制造视觉噪音 |
| info | 中性灰或主色 10% 底 | `auditKindGroups` 的 info 分组（`knowledgeWikiView.ts:206-228`） |
| warn | 琥珀色文字 + 10% 左右底色，仅徽标与行标 | 现有 `bg-amber-100 text-amber-800` 徽标用法（`KnowledgeVaultPage.tsx:1096`、`:1573`） |
| critical | `bg-error-container text-on-error-container`，只用于单个徽标 | `riskTone` 的 critical 分支（`knowledgeWikiView.ts:14-24`） |

禁止把整块审计区、整页主题树节点刷成红色。冲突、断链、过期在树上最多是一个小红点或琥珀点，详情在侧栏展开。

### 4.3 待用户确认的视觉事项

品牌指南 `docs/brand-and-ui/neumorphism-guideline.md:415` 记录 2.0 校色板为 `#F0EFEC` 底材、`#F8F8F6` 凸起面、`#5747F8` 强调。运行时令牌是暖色底 + `#a24e2c` 砖红强调，`theme.css:120-125` 的注释却写「强调色沿用品牌靛蓝」。

这是既有口径不一致，本文不擅自统一。处理方式：新页面继续用运行时令牌，保证与现有界面一致。是否切换到 `#5747F8` 或修订指南文档，列入 07-decisions.md 的待用户确认事项。

## 5 布局规则

### 5.1 四页统一骨架

```text
┌──────────┬──────────────────────────────────────────────┐
│ 左窄导航  │ 页头（标题 + 一句范围说明 + 主操作）           │
│ 220px    ├──────────────────────────────────────────────┤
│          │ 主区                                          │
│ 全景       │  - 全景：主题树 + 观察信号条                   │
│ 探索       │  - 探索：列表/树 + 详情抽屉（抽屉覆盖右侧）     │
│ 研究       │  - 研究：范围指示 + 检索结果 + 缺口             │
│ 治理       │  - 治理：三层队列 + 可选右侧详情栏              │
└──────────┴──────────────────────────────────────────────┘
```

- 左导航固定 220px，内容区不再依赖 `md:pl-28` 的 Dock 留白（现有页面在 `KnowledgeVaultPage.tsx:1059`）。
- 页头只保留标题、一句范围或状态说明、一个主操作。工具栏按钮按页收拢，不在页头堆一排。
- 可选侧栏只出现在 Explorer 详情抽屉与 Governance 选中项详情。Research 不设右侧栏，范围与结果同列。
- 主区最大宽度沿用 `1280px` 量级，超宽时留白而不拉伸卡片。

### 5.2 窄窗口降级（小于 1024px）

| 区域 | 降级方式 |
| --- | --- |
| 左导航 | 折叠为 56px 图标条，只留图标与 hover 提示，四项保持同名 tooltip |
| 主题树 | 改为「类型下拉 + 扁平列表」，层级用缩进与面包屑表达，不横向滚动 |
| Explorer | 列表与详情改为单栏，详情抽屉全屏覆盖，返回按钮回到列表 |
| Research | 范围指示折成一行，检索结果与缺口纵向堆叠 |
| Governance | 三层队列改为分段控件，一次只显示一层 |

断点行为要可验证：1024 以下左导航不占内容宽度，1024 以上内容区最小宽度不低于 640px。

## 6 交互规范

### 6.1 点击语义

点击节点、行、引用只做「查看」，不改变 AI 范围。查看动作包括：打开 Explorer 详情、高亮图谱节点、展开主题树分支。当前对话的 Context State 保持不变，URL 不承载状态，页面刷新后仍由 store 恢复。

### 6.2 Focus-to-Context

「设为 AI 范围」是显式按钮，出现在主题树节点菜单、Explorer 详情页头、引用卡片。动作写入 `KnowledgeContextState`：

```ts
{ scope: "topic" | "knowledge" | "global" | "multi" | "filtered",
  topic_paths: string[],
  knowledge_paths: string[],
  filters: { wiki_types: string[], tags: string[] },
  locked: boolean,
  bound_thread_id: string,
  updated_at: string }
```

写入后 Research 页的范围条立即更新，下一条消息发送时带快照。解锁要通过同一按钮的「取消范围」，不做隐式失效。

### 6.3 展开、定位与返回

- 主题树默认展开一级，展开状态只在前端保存，不写库。
- 搜索定位：输入关键词后定位到树节点或列表项，命中项滚动到视口并短暂高亮，不自动展开全部祖先以外内容。
- 返回上级：抽屉内返回列表，列表返回树，均为显式按钮，不使用浏览器历史。
- Context Indicator 常驻 Research 页头，显示范围、锁定状态与预算占用。离开 Research 页后不再常驻，避免干扰其他页面。

### 6.4 空态

空态一律是真实数据空态：没有主题就显示「索引里还没有主题页」，并给出构建索引或整理材料的下一步。不编造示例树、不显示占位百分比。依据 GOALS.md「已确认的 UI 基线」中的数据诚实条款，现有驾驶舱的「暂无」写法（`KnowledgeDashboard.tsx:30-35` 的 `pctText`）可以保留。

## 7 状态表达

### 7.1 徽标与 audit kind 映射

审计 kind 常量在 `knowledge_quality.rs:41-53`，中文标签在 `knowledgeWikiView.ts:181-194`。

| 徽标 | audit kind | severity 典型值 | 出现位置 |
| --- | --- | --- | --- |
| 孤立 | `orphan` | info | 主题树节点、Explorer 列表 |
| 无来源 | `no_source` | warn | 主题树节点、详情抽屉 |
| 证据缺失 | `evidence_missing` | warn | 详情抽屉、治理审计组 |
| 可能过期 | `stale` | warn | 主题树节点、过期清单 |
| 来源冲突 | `source_conflict` | warn | 主题树节点、治理冲突队列 |
| 断链 | `broken_link` | warn | 详情抽屉关联区 |
| 链接歧义 | `ambiguous_link` | warn | 详情抽屉关联区 |
| 超长页 | `over_long` | info | Explorer 列表 |
| 主题孤立 | `topic_isolated` | info | 全景主题树 |
| 检索缺口 | `retrieval_gap` | info | Research 缺口列表、全景观察信号 |
| 索引漂移/不一致/异常 | `index_drift`、`index_mismatch`、`index_issue` | warn | 页头状态、全景观察信号 |

映射规则：一个节点最多显示两个徽标，按 severity 与「是否影响 AI 使用」排序。冲突与断链优先于孤立与超长。

### 7.2 severity 视觉分级

- **warn**：琥珀色小圆点或 11.5px 文字，只标在节点或行首，不改变整行底色。计数进入观察信号条。
- **info**：不主动提示，仅在对应的分组列表与详情里出现，默认折叠。
- **counts=0**：不显示任何徽标与空分组，避免「一切正常」的装饰性信息。

## 8 借鉴要点

### 8.1 代码中已记录的设计参考

- `KnowledgeGraphView.tsx:22-27` 记录 Miro/Lucidchart 的做法：缩放与视图控制做成画布内浮动工具条。落地：局部图谱保留浮动条，主题树不套用画布交互。
- 同段记录 Algolia/FactSet 的做法：筛选与计数收在窄栏，先数字后图。落地：全景页观察信号条放在主题树上方，先给计数再给树。

### 8.2 外部产品布局模式

- **Obsidian 局部图谱**：以当前笔记为中心，用深度调节邻居范围，节点少时先读结构再读细节。可直接借鉴到 Explorer 详情抽屉的局部图，默认深度 1，用户可加。参考 https://help.obsidian.md/plugins/graph
- **Notion 多视图**：同一份数据提供 Table、Board、Gallery、List 等视图，切换视图不改变数据。可借鉴到 Explorer 的「按目录」与「按类型」两种浏览方式，共用同一份索引笔记集合。参考 https://www.notion.com/help/views-filters-and-sorts
- **Logseq 的页面与图谱分离**：日常以页面/大纲为主，图谱作为辅助视图，不承担主阅读。可借鉴到 D1：主题树承担全貌，局部图只在需要看关系时出现。

三句可落地结论：主题树是主视图，图谱是详情辅助视图。同一数据允许多种浏览排列，但只有一套数据口径。搜索与筛选始终靠近数据，不做独立页面。

### 8.3 借鉴边界

以上是公开文档与产品页面层面的模式归纳，未做本机截图比对。实现时以 D2 的树形结构与 D8 的组件处置为准，不为对齐外部产品引入它们的信息架构。

## 9 证据与未验证事项

### 9.1 static（已核对代码）

- 运行时令牌与 `pj-panel` 定义：`theme.css:126-160`、`:4492-4497`。
- 品牌指南色板记录：`docs/brand-and-ui/neumorphism-guideline.md:415`。
- 审计 kind、中文标签与 warn/info 分组：`knowledge_quality.rs:41-53`、`knowledgeWikiView.ts:181-230`。
- 风险徽标映射：`knowledgeWikiView.ts:14-43`。
- 检索与引用现状：`knowledgeRetrieval.ts:10-45`、`HomeChat.tsx:3427-3484`、`:4708-4740`、`:5217-5250`。
- Context Bridge 缺口：`rg 'knowledgeContextStore|useSyncExternalStore'` 在 `desktop/src` 无结果。
- 线程存储：`sceneThreads.ts:32-79`（`SceneThread`、`onThreadStoreChange`），可作为会话绑定依据。

### 9.2 script（本次运行的只读命令）

只运行了 `rg`、`sed`、`grep` 与 `wc` 类只读复查，未运行构建、测试或应用。外部产品信息来自公开文档检索，未做界面截图。

### 9.3 unverified（未验证）

- 主题树在千篇规模下的展开性能与 DOM 节点数量未实测。
- 1024px 断点的真实窗口表现未截图验证，缩放比例与字体渲染可能影响可用宽度。
- Focus-to-Context 的会话绑定在快速切换线程时的竞态未验证，需要实现后补专项检查。
- 外部产品模式与本单位使用习惯的匹配度没有用户访谈支撑。
- `#5747F8` 与 `#a24e2c` 的选择需要用户确认，本文只记录差异。

### 9.4 与基线不符之处

- 基线 D8 提到「TurnRail 引用展示」，实际 `TurnRail.tsx` 没有引用代码，引用渲染在 `HomeChat.tsx:4708-4740`。
- 基线称知识库页有 30+ 个 `useState`，01 实测为 51 个，本文的「薄层化」判断以此为准。
- 强调色与品牌指南不一致，按 4.3 节记为待确认事项。

