# 技术评估与风险

> 基线：desktop 0.2.74，HEAD `a91547d34c`。方案见 [02-product-and-design.md](02-product-and-design.md) 与 [03-ui-architecture.md](03-ui-architecture.md)，数据映射见 [04-interaction-and-data.md](04-interaction-and-data.md)。本文评估 D8 组件处置、数据可行性、性能与回归范围，列出风险与缓解。

## 1 组件处置五分类表

| 分类 | 组件 | 代码依据 | 风险 |
| --- | --- | --- | --- |
| 直接复用 | `knowledgeGraph.ts`（457 行） | `buildKnowledgeGraph`:186、`selectGraphView`:362、`graphMatchesIndex`:298、`MAX_LOCAL_DEPTH`:351 | 局部视图只限深度不限节点数，高连接度中心可能一次拉出数百节点。布局折叠在视图层兜底，构图本身仍要遍历全部边 |
| 直接复用 | `knowledgeGraphLayout.ts`（346 行） | `computeLayout`:122、`MAX_FULL_LAYOUT_NODES`:43、`foldedNodeIds`:113、`foldedPositions`:322 | 确定性布局可复现。600 节点以上折叠提示依赖调用方正确显示，遗漏会让用户误判图的完整性 |
| 直接复用 | `knowledgeWikiView.ts`（238 行） | `riskTone`:14、`reviewKindCounts`:58、`kplanOperations`:70、`buildHistoryTimeline`:153、`auditKindGroups`:206 | 展示函数被多个新页面共享，文案或样式改动会影响所有调用方，需要一次改一处 |
| 直接复用 | `knowledgeHub.ts`（115 行） | `wikiNotes`:21、`rawFiles`:17、`buildKnowledgeConflicts`:38 | `wikiNotes` 的排除规则写死前缀，若库结构变化会漏项 |
| 直接复用 | `api.ts` 知识封装 | `:1402-2345` 全部命令 | 封装层已把错误统一成 Error，新页面不能假设返回结构稳定，需按类型解包 |
| 直接复用 | `MarkdownText`、`ConfirmDialog`、`ModelPicker`、`Icon` | `shell/MarkdownText.tsx`、`shell/ConfirmDialog.tsx`、`shell/ModelPicker.tsx`、`components/Icon` | 无结构性风险，仅样式耦合 |
| 调整复用 | `KnowledgeGraphView`（829 行） | local scope `:55`、`:107-131`，筛选 `:99-160`，拖拽监听 `:219-230` | 只保留 local 后，global 代码路径仍留在文件中。拖拽监听在组件卸载时无清理，属于现有缺陷 |
| 调整复用 | `KnowledgeReviewCenter`（582 行） | 队列 `:24-91`、批量 `:144-147`、动作类型 `:117` | 迁入治理页时队列与筛选逻辑要保留，批量只对 consolidation 开放，误放开会批准 critical |
| 调整复用 | `KnowledgeStagingInbox`（256 行） | `knowledge_staging_list/sync/discard` 调用 | 入库即写库，误点无撤销，需要确认态 |
| 调整复用 | `KnowledgeIngestPanel`（268 行） | `:14-23` 注释与提交链路 | 内部轮询最长 900 秒（`for (let i = 0; i < 900 ...)`），迁移时不要改坏超时语义 |
| 调整复用 | `KnowledgeLinkPanel`（386 行） | `TaskManager.tsx:5,709`、`WorkRecordLibrary.tsx:21,1534` | **不属于知识库页面**。新设计不引入，避免把它误挂到 Explorer |
| 调整复用 | 引用展示 | `HomeChat.tsx:4708-4740` chips、`:5217-5250` 预览 | **TurnRail 没有引用渲染**。改造只动 HomeChat，TurnRail 不在范围 |
| 局部重构 | `KnowledgeDashboard`（690 行） | 统计卡 `:192-213`、待办 `:216-266`、健康度 `:294-357`、审计 `:360-441`、更新 `:444-552`、过期 `:557-595`、抽检 `:598-656` | 区块拆往新页后，原组件退役要一次完成，避免两套计数口径并存 |
| 局部重构 | 资产页列表逻辑 | `KnowledgeVaultPage.tsx:1374-1475` | 列表与筛选搬走后，页壳仍残留旧代码会拖大组件 |
| 必须重建 | `KnowledgeVaultPage` 壳（2499 行） | `useState` 实测 51 个（`grep -c 'useState<')`，tablist `:1067-1103` | 重建期间旧页仍在运行，两套状态容易打架，需要一次性切换而不是长期并存 |
| 必须重建 | Context Store | 当前不存在（`rg 'knowledgeContextStore|useSyncExternalStore'` 无结果） | 新层要保证会话隔离与错误回退，否则跨线程串扰 |
| 必须重建 | Context Indicator | 现有仅有局部 notice（`HomeChat.tsx:3426` 变量） | 没接入发送流程时会显示过期范围 |
| 暂时保留 | 编辑器能力 | `KnowledgeVaultPage.tsx:1565-1800` | 抽出抽屉时容易破坏 dirty 判定与冲突重读，需要保持现有回调签名 |

## 2 数据可行性

### 2.1 逐项可行性

| 新 UI 数据点 | 现有来源 | 结论 |
| --- | --- | --- |
| 主题树节点与层级 | `KnowledgeVaultIndex.notes[]` 的 `relative_path`、`wiki_type` | 直接可用。层级来自路径目录，无需后端 |
| 节点入链/出链/孤立 | `IndexNote.backlink_count`、`outlink_count`、`orphan` | 直接可用 |
| 节点状态点 | `KnowledgeAuditReport.issues[].kind/severity/location` | 前端聚合，按路径映射 |
| 类型计数 | `IndexNote.wiki_type` | 前端聚合 |
| 关联条目计数 | `IndexLink.status = "resolved"` 与 `target_path` | 前端聚合，按双链 |
| 待审核数 | `knowledge_review_list` 的 `items[].status`、`broken` | 直接可用，`countPendingReviews` 已存在 |
| 冲突数 | `buildKnowledgeConflicts(scan, index, reviewDecisions)` | 直接可用 |
| 整合失败 | `wiki_consolidation_failures` 的 `failed_batches` | 直接可用 |
| 检索缺口计数 | 落盘口径为 `知识库/.history/retrieval-gaps.jsonl`，经 `knowledge_audit_run` 读取，宿主 `check_retrieval_gaps` 聚合关键词并过滤 `min_count = 2` | 直接可用（既有只读通道） |
| 最近演进 | `wiki_recent_updates(limit)` | 直接可用，时间线用 `buildHistoryTimeline` |
| 观察信号六项 | 索引 stats、notes sources、审计、失败摘要 | 前端聚合，三项为新增纯函数 |
| 覆盖视图类型分布 | `index.notes[].wiki_type` | 前端聚合 |
| 覆盖视图质量问题 | audit issues 按 `location` 过滤 | 前端聚合 |
| 演进按路径聚合 | `wiki_recent_updates` + `wiki_history_list` | 直接可用 |
| 引用定位 | `KnowledgeCitation.relative_path` | 直接可用，`knowledge_vault_read_note` 定位 |
| 预算展示 | `budget_used`、`budget_cap` | 直接可用 |
| 搜索超限提示 | `budget_exhausted`、`hits_truncated`、`truncated` | 直接可用 |
| Context 范围 | 新 store | 前端新增，无后端依赖 |

### 2.2 缺失项与处理

| 缺失项 | 影响 | 不扩后端的替代 | 结论 |
| --- | --- | --- | --- |
| topic 显式父子字段 | 无法知道实体/案例属于哪个主题 | 用目录层级表达主题树，跨类型归属只在「关联条目」按双链计算。frontmatter 只有 schema/type/title/tags/updated/sources（`wiki_page.rs:103-121`），没有 parent | 替代可行，真实父子依赖项不做 |
| 审计历史趋势 | 无法画 warn 数随时间的曲线 | 只展示当前 audit 计数，不画趋势。审计按需计算，没有历史落盘 | 依赖项，v1 不做趋势 |
| topic 命中文档计数聚合接口 | 无法一次拿到「某主题命中多少篇」 | 用 `index.notes` 前端聚合，2000 篇量级可接受 | 前端替代 |
| knowledge scope 的路径 payload | 单篇范围无法传给检索 | 降级为其所属主题，无主题回落 global 并提示 | 依赖项，列入 KUI-05 开放点 |
| 时间过滤字段（最近优先） | 超大主题无法按更新时间降级 | 用主题收窄、类型过滤、预算截断代替，缺口如实显示 | 依赖项，需宿主新参数 |
| 多值 `wiki_type` | 多类型筛选要拆多次调用 | 单类型调用后前端合并，或只保留标签过滤 | 前端替代 |

## 3 性能评估

### 3.1 数据量级

- 索引：`INDEX_MAX_BYTES = 32 MiB`、`INDEX_MAX_NOTES = 2000`、`INDEX_MAX_LINKS = 20000`（`vault_index.rs:21-25`）。
- 单篇读取上限 512 KiB（常量 `MATERIAL_MAX_BYTES` 在 `task_shell.rs:2544`，`knowledge_vault.rs:30` 引用，注释见 `:9`、`:492`，`vault_index.rs:557`）。
- 扫描上限 2000 文件（`knowledge_vault.rs:26`、`:329`），超限置 `truncated`。
- 搜索预算 32 MiB（`vault_search.rs:28`）。

### 3.2 图谱

- 全量布局 600 节点以上折叠（`knowledgeGraphLayout.ts:43`、`:100-113`）。
- 局部深度上限 3（`knowledgeGraph.ts:351`），没有节点数上限。
- 结论：局部图在星型高连接节点上可能拉到数百节点，需保留 600 折叠兜底，并在 UI 显示「已折叠 N 个节点」。

### 3.3 主题树

- 节点基数 = `wiki_type === "topic"` 的笔记数，上界 2000，实际通常为几十到几百。
- 建议首屏只渲染展开的一级与缓存子层，可见节点上限 300，更深的层懒展开。折叠节点不发命令。

### 3.4 首屏聚合

- 类型计数、目录分组、观察信号都是对 2000 条笔记的线性遍历，量级为毫秒以下。
- 主要开销在图：`buildKnowledgeGraph` 要遍历 20000 条边。全景页不构图，Explorer 关联视图才构图，且只在索引变化时重算。
- 审计与冲突汇总依赖已有命令，不在首屏额外发请求。

### 3.5 卸载与释放

- 页面是条件渲染，卸载会释放全部 state 与布局结果（`App.tsx:415-464`）。
- `KnowledgeGraphView` 的 ResizeObserver 有 cleanup（`:183`）。
- 拖拽的 `pointermove/pointerup` 监听挂在 window，只在 `onUp` 内移除（`:223-230`）。拖动中切换页面会留下监听，属于现有泄漏点，KUI-04 顺手修复：在组件卸载 effect 中统一解绑。

## 4 兼容与回归

### 4.1 必跑命令

```bash
cd desktop
node --experimental-strip-types --test src/knowledgeHub.test.mjs src/knowledgeRetrieval.test.mjs src/knowledgeWikiView.test.mjs src/consolidationFlow.test.mjs src/shell/knowledgeGraph.test.mjs src/shell/knowledgeGraphLayout.test.mjs
npm run build
```

`npm run build` 为 `tsc --noEmit && vite build`（`desktop/package.json`）。涉及界面改动的 Plan 必须跑完整 build。

### 4.2 真实窗口手测清单

1. 进入知识库，左导航四项可切换，离开时 dirty 确认仍生效。
2. 未设置库根时显示未设置空态，不访问路径。
3. 设置根后扫描，树与计数与扫描/索引口径一致。
4. 索引不完整时页头明确显示不完整原因。
5. Explorer 打开笔记、编辑、保存冲突、放弃、外部重读、回滚。
6. 局部图筛选、深度 1-3、600 折叠提示、拖拽结束不误触打开。
7. Research 锁定主题后发送，Indicator 显示锁定与预算。
8. 引用点击定位到 Explorer，图谱节点高亮。
9. 治理页批准、要求修改、驳回、冲突三种决议、critical 二次确认。
10. 快速切换线程时范围不串、旧响应不覆盖。

## 5 风险清单

| 风险 | 影响 | 概率 | 缓解 |
| --- | --- | --- | --- |
| 页壳一次性重写引入回归 | 高，影响全部知识功能 | 中 | 分 Plan 切换，旧页保留到 KUI-07 再退役，每步跑 build 与手测清单 |
| 51 个 useState 拆分遗漏 | 中，状态错位 | 中 | 按域迁移，保留原回调签名，逐块对照旧行为 |
| 局部图高连接节点拉爆渲染 | 中，卡顿 | 中 | 600 折叠兜底，限制 depth 默认 1，显示折叠数 |
| 拖拽监听泄漏 | 低到中，内存与误触 | 低 | 卸载时解绑 window 监听 |
| Context 串扰 | 高，回答串线程 | 中 | threadId key 隔离 + 请求快照 + 响应二次校验 |
| 旧响应覆盖新结果 | 中，范围显示错 | 中 | `sendSeq` 丢弃旧返回 |
| 顶部台账与新页并存 | 中，计数口径分叉 | 中 | KUI-07 一次性退役旧驾驶舱，禁止长期双轨 |
| 索引未构建即点图 | 低，空图误解 | 高 | centerMissing/索引缺失显式空态 |
| 批量审核误批 critical | 高，错误写入库 | 低 | 批量仅 consolidation，critical 单条二次确认 |
| 预算展示误导 | 中，用户以为还有额度 | 低 | 只用响应字段，无数据显示「—」 |
| 强调色两套 | 低，视觉分叉 | 高 | 暂用运行时令牌，待用户确认后再统一 |

## 6 证据与未验证事项

### 6.1 static

- 组件行数与引用位置、`useState` 51 个、`KnowledgeLinkPanel` 使用方、TurnRail 无引用，均已 `wc`/`rg` 核对。
- 索引与扫描上限、单篇上限、图谱折叠常量、监听挂载点均按行号核对。
- 搜索响应字段与预算常量来自 `types.ts` 与 `knowledge_retrieval.rs`。

### 6.2 script

本次只运行 `rg`、`grep`、`sed`、`wc` 只读核对。未运行 `npm run build`、单测或应用。

### 6.3 unverified

- 2000 篇 + 20000 边的真实布局耗时未实测。
- 主题树 300 节点上限的实际滚动表现未验证。
- 拖拽泄漏是否在真实卸载时发生未复现。
- 前端聚合在低配机上的毫秒级开销未测量。
- 手测清单未执行，只是验收设计。

