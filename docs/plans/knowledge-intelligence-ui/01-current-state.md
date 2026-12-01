# 知识情报界面（KUI）现状分析

> 基线：desktop 0.2.74，HEAD `a91547d34c`，核查日期 2026-12-01。文中 `文件:行号` 取自当前工作区实测位置。证据等级定义见第 4 节。本文只记录事实与问题，设计决策见 07-decisions.md 与后续分册。

## 1 现状清单

### 1.1 页面与路由

应用外壳使用单窗口、单场景的 state 路由，没有 URL、没有页面栈。

- **场景状态**：`desktop/src/App.tsx:41` 定义 `const [scene, setScene] = useState<Scene>("home")`。`Scene` 联合类型在 `desktop/src/shell/Dock.tsx:8-21`，取值为 home、report、writing、project、sessions、knowledge、reading、settings。
- **Dock**：`App.tsx:360-366` 渲染 `<Dock onSelect={selectScene} declared={...}>`。知识库入口是 `Dock.tsx:38-46` 的 `BUILTIN_KNOWLEDGE_ITEM`，属于平台固有入口，不写入 Profile 声明。`Dock.tsx:98-104` 会把声明中同名的 sessions/knowledge/reading 过滤掉，避免重复。
- **知识库分支**：`App.tsx:441-453`，用 `Suspense` 包裹 `KnowledgeVaultPage`，lazy 定义在 `App.tsx:20-24`，注释说明这是当时最大的单页模块，首次进入才加载。
- **离开拦截**：`App.tsx:295-302` 在 `scene === "knowledge"` 且 `knowledgeDirty` 为真时挂起目标场景并弹确认。dirty 由页面通过 `onDirtyChange` 上报（`App.tsx:450`）。
- **生命周期**：`App.tsx:415-464` 是条件渲染，离开知识库即卸载组件。页内 state、已扫描结果、已构建的索引快照都随之丢弃。重新进入需要重新读状态、重新扫描。
- **页内导航**：`KnowledgeVaultPage.tsx:1067-1103`，`role="tablist"`，三个 tab 为 dashboard（知识驾驶舱）、review（知识审核）、assets（知识资产）。`hubPage` 定义在 `:204`。审核 tab 带待办数徽标（`:1094-1100`）。
- **图谱覆盖层**：`graphOpen` 定义在 `:205`。唯一打开入口是驾驶舱传给 `KnowledgeDashboard` 的 `onOpenGraph`（`:1332`）。渲染分支在 `:1282-1309`，标题为「知识关联索引图 · 只读」，返回按钮在 `:1289`。在图中点开笔记会关闭图谱、切到资产页并调用 `loadNote`（`:1300-1304`）。切页签时同时关闭图谱与 inspector（`:1088-1092`）。

### 1.2 组件清单

行数均为 `wc -l` 实测。

| 文件 | 行数 | 职责 | 数据依赖 |
| --- | --- | --- | --- |
| `desktop/src/shell/KnowledgeVaultPage.tsx` | 2499 | 页面壳：库根状态条、三页签、工具栏、笔记列表、编辑器、inspector、审核/图谱分发 | `shell` 全部知识命令、`host.taskRecords`、`knowledgeHub`、`knowledgeWikiView` |
| `desktop/src/shell/KnowledgeDashboard.tsx` | 690 | 驾驶舱：5 个统计卡、待办、AI 工作、健康度、审计分组、待确认更新、整合失败、过期清单、检索抽检、任务记录 | `scan`、`index`、`reviewItems`、`conflicts`、`quality`、`audit`、`recentUpdates`、`consolidationFailures`、`taskRecords`、`rawAdmissions` |
| `desktop/src/shell/KnowledgeReviewCenter.tsx` | 582 | 审核中心：new/conflict 两个队列、批量审核、kplan 操作明细 | `KnowledgeReviewItem[]`、`KnowledgeConflict[]`、`knowledgeWikiView` 的 risk/kplan 工具 |
| `desktop/src/shell/KnowledgeGraphView.tsx` | 829 | 图谱画布：目录/标签/orphan/问题筛选、global/local、深度 1-3、缩放平移拖拽 | `KnowledgeVaultIndex` 快照，纯前端构图 |
| `desktop/src/shell/KnowledgeStagingInbox.tsx` | 256 | 暂存卡收件箱：列出 workspace/staging/kb 卡，勾选入库或丢弃 | `knowledge_staging_list/sync/discard` |
| `desktop/src/shell/KnowledgeIngestPanel.tsx` | 268 | 「整理材料」：init、prepare、提交 `knowledge_ingest` 任务、轮询、apply 同步 | `host.submitTask/taskStatus`、`knowledge_ingest_*`、`knowledge_sync_to_vault` |
| `desktop/src/shell/KnowledgeLinkPanel.tsx` | 386 | 任务/记录与知识卡关联面板，建议、确认、移除 | `knowledge_link_*`。实际使用方是 `TaskManager.tsx:5,709` 与 `WorkRecordLibrary.tsx:21,1534`，知识库页未引入 |
| `desktop/src/shell/knowledgeHub.ts` | 115 | 纯函数：rawFiles、wikiNotes、countPendingReviews、buildKnowledgeConflicts | `KnowledgeVaultScan`、`KnowledgeVaultIndex`、治理记录 |
| `desktop/src/shell/knowledgeGraph.ts` | 457 | 纯函数：索引转图、过滤、局部子图、tag 归一化 | `KnowledgeVaultIndex` |
| `desktop/src/shell/knowledgeGraphLayout.ts` | 346 | 确定性力导向布局、核心节点折叠、半径 | `GraphNode` |
| `desktop/src/knowledgeWikiView.ts` | 238 | 展示层纯函数：风险色调、kplan 操作、历史时间线、审计分组与中文标签 | 审核/审计/历史模型 |
| `desktop/src/knowledgeRetrieval.ts` | 333 | 对话侧知识检索：意图词表、fast/deep 分类、上下文拼装、引用生成 | 搜索/深度检索响应 |
| `desktop/src/shell/HomeChat.tsx` | 5252 | 首页对话中枢，包含知识检索注入、引用 chips、引用预览面板 | `shell.knowledgeDeepQuery/knowledgeVaultSearch/readNote` |
| `desktop/src/api.ts` | 4094 | Tauri 命令封装 | 全部后端命令 |
| `desktop/src/types.ts` | 4910 | 前端模型定义 | 与 Rust 侧序列化对齐 |
| `desktop/src/App.tsx` | 498 | 外壳、场景路由、dirty 拦截 | Dock、场景组件 |
| `desktop/src/shell/Dock.tsx` | 159 | 左侧 Dock，平台固有入口与声明入口合并 | Profile 声明 |

页面内部的编辑能力没有独立组件。`KnowledgeVaultPage.tsx:1565-1800` 是内嵌编辑器区域，`mode` 状态（`:159`）取 edit/preview/raw 三档，带保存、放弃、外部改动重读、冲突提示。`:1811-2100` 是 inspector，含正向链接、反向链接、孤立笔记与索引统计。

### 1.3 状态管理

`grep -c 'useState<'` 在 `KnowledgeVaultPage.tsx` 实测为 **51**（基线写「30+」，实测更多）。另有 1 个 `useRef`、17 处 `useCallback`。全部状态集中在这一个组件里，没有 context、没有 store、没有跨页缓存。

| 分组 | 状态 | 行号 |
| --- | --- | --- |
| 库根与扫描 | `status`、`statusError`、`scan`、`scanError`、`scanBusy` | 148-152 |
| 笔记编辑 | `selectedPath`、`note`、`parsed`、`noteBusy`、`noteError`、`mode`、`draft`、`saveBusy`、`saveMessage`、`saveError`、`conflict`、`rereadBusy`、`confirm` | 154-168 |
| 检索表单 | `keyword`、`tagFilter`、`wikiTypeFilter`、`propertyKey`、`propertyValue`、`searchBusy`、`searchError`、`searchResult` | 170-177 |
| 新建笔记 | `newPath`、`newContent`、`newBusy`、`newError`、`newMessage` | 179-183 |
| 附件 | `attachmentBusy`、`attachmentMessage`、`attachmentError` | 185-187 |
| 索引与关系 | `index`、`indexBusy`、`indexError`、`relations`、`relationsBusy`、`relationsError` | 190-195 |
| 任务引用 | `workReferences`、`workReferencesBusy`、`workReferencesError` | 197-199 |
| 定位 | `focus`、`focusNotice` | 201-202 |
| 页内导航 | `hubPage`、`graphOpen`、`reviewQueue`、`inspectorOpen` | 204-207 |
| 审核与治理 | `reviewItems`、`reviewBroken`、`reviewBusy`、`reviewError`、`reviewMessage`、`rawAdmissions`、`reviewDecisions`、`governanceError` | 208-215 |
| 质量与审计 | `quality`、`qualityError`、`audit`、`auditError` | 216-219 |
| 更新与整合 | `recentUpdates`、`recentUpdatesError`、`consolidationFailures`、`consolidationFailuresError` | 220-224 |
| 任务记录 | `taskRecords`、`taskError` | 225-226 |
| 原始资料上传 | `rawUploadBusy`、`rawUploadReport`、`rawUploadError` | 227-229 |
| 历史面板 | `historyOpen`、`history`、`historyBusy`、`historyError`、`historyMessage` | 230-234 |

数据加载方式：多个 `useCallback` 分别调用 `loadScan`、`loadReview`、`loadGovernance`、`loadQuality`、`loadAudit`、`loadRecentUpdates` 等（`:326` 起），`refreshHubData` 在 `:447` 用 `Promise.all` 合并。挂载后串行触发，没有统一的数据层。

HomeChat 的检索状态：消息模型带 `citations?: KnowledgeCitation[]`（`HomeChat.tsx:258-259`），`citationPreview` 状态在 `:1090`，提交过程中的 `knowledgeNotice` 为局部变量（`:3426-3484`）。引用预览面板在 `:5217-5250`，点引用 chip 直接 `knowledgeVaultReadNote` 并弹层（`:4712-4740`）。

### 1.4 数据接口

`api.ts` 按业务分组封装。命令名与封装行号实测如下。

| 命令 | 类型 | 用途 | 行号 |
| --- | --- | --- | --- |
| `knowledge_vault_status` | 读 | 库根状态，不扫描 | 1841 |
| `knowledge_vault_set_root` | 写 | 保存库根到设置文件 | 1850 |
| `knowledge_vault_clear_root` | 写 | 清除库根选择 | 1862 |
| `knowledge_vault_scan` | 读 | 只读扫描，结果仅内存 | 1869 |
| `knowledge_vault_read_note` | 读 | 读一篇笔记正文 | 1876 |
| `knowledge_vault_parse_note` | 读 | 解析 frontmatter、标签、正文边界 | 1885 |
| `knowledge_vault_create_note` | 写 | 新建，目标存在即拒绝 | 1896 |
| `knowledge_vault_save_note` | 写 | 带 expectedSha256 的乐观并发保存 | 1909 |
| `knowledge_vault_search` | 读 | 关键词、标签、属性筛选，不建持久索引 | 1924 |
| `knowledge_deep_query` | 读 | 深度检索，参数 question 与 topicHints | 1935 |
| `knowledge_vault_open_attachment` | 读 | 交给系统程序打开根内附件 | 1948 |
| `knowledge_vault_rebuild_index` | 写内存 | 显式重建链接索引快照 | 1957 |
| `knowledge_vault_index_status` | 读 | 读取已发布索引，无索引时为 null | 1964 |
| `knowledge_vault_note_links` | 读 | 单篇正/反向链接 | 1971 |
| `knowledge_ingest_init` | 写 | 建 inbox/raw/索引等目录骨架 | 2229 |
| `knowledge_ingest_prepare` | 读 | 组装整理提示词与材料清单 | 2236 |
| `knowledge_ingest_apply` | 写 | 落库模型产出的卡片 | 2243 |
| `knowledge_raw_admit` | 写 | 原始资料准入与 source_id | 2252 |
| `knowledge_raw_admit_paths` | 写 | 按路径批量准入 | 2261 |
| `knowledge_governance_list` | 读 | 治理记录，kind 为 raw_admissions / review_decisions | 2268 |
| `knowledge_review_stage` | 写 | 把模型结果暂存为审核项 | 2275 |
| `knowledge_review_list` | 读 | 审核队列与损坏计数 | 2281 |
| `knowledge_review_decide` | 写 | approve/reject 单条 | 2287 |
| `knowledge_sync_to_vault` | 写 | 成批同步到知识库 | 2294 |
| `knowledge_staging_list` | 读 | 列出暂存卡 | 2301 |
| `knowledge_staging_sync` | 写 | 入库选中暂存卡 | 2308 |
| `knowledge_staging_discard` | 写 | 丢弃暂存卡 | 2315 |
| `knowledge_conflict_resolve` | 写 | 记录冲突已处理 | 2323 |
| `knowledge_quality_report` | 读 | 过期清单与阈值 | 2338 |
| `knowledge_audit_run` | 读 | 跑审计，返回 issue 与 counts | 2345 |
| `wiki_history_list` | 读 | 单页版本链 | 1980 |
| `wiki_rollback` | 写 | 回滚到指定 sha256 | 1987 |
| `wiki_recent_updates` | 读 | 最近更新，默认 10 条 | 1994 |
| `wiki_consolidation_failures` | 读 | 整合失败摘要 | 2001 |
| `knowledge_link_suggest` | 读 | 任务/记录的知识关联建议 | 1402 |
| `knowledge_link_confirm` | 写 | 确认关联 | 1417 |
| `knowledge_link_remove` | 写 | 移除关联 | 1430 |
| `knowledge_link_by_knowledge` | 读 | 按知识卡反查关联 | 1445 |

命令注册入口在 `src-tauri/src/lib.rs`，例如 `knowledge_vault_search` 在 `:5725`、`knowledge_deep_query` 在 `:5739`、`wiki_history_list` 在 `:5568`、`knowledge_review_stage/list/decide` 在 `:6396-6436`。

### 1.5 知识数据结构

模型定义全部在 `desktop/src/types.ts`。

| 模型 | 行号 | 关键字段 |
| --- | --- | --- |
| `KnowledgeVaultIndex` | 900 | `generation`、`complete`、`notes`、`links`、`issues`、`stats` |
| `KnowledgeVaultIndexNote` | 826 | `relative_path`、`file_name`、`sha256`、`bytes`、`backlink_count`、`outlink_count`、`orphan`、`tags`、`aliases`、`wiki_type`、`sources` |
| `KnowledgeVaultIndexLink` | 855 | `id`、`source_path`、`kind`、`target_raw`、`status`（resolved/unresolved/ambiguous/external/attachment）、`target_path`、`anchor`、`line`、`candidates`、`anchor_status`（exact/unlocated） |
| `KnowledgeVaultIndexIssue` | 878 | 索引构建期问题 |
| `KnowledgeVaultIndexStats` | 884 | notes、links、resolved、unresolved、ambiguous、orphans 等计数 |
| `KnowledgeAuditReport` | 753 | `issues[{kind,severity,subject,detail,location}]`、`counts` |
| `KnowledgeReviewItem` | 677 | `status`、`kind`（cards/consolidation）、`batch_id`、`kplan{operations[{op_id,op,target,risk,atom_ids,content,reason,replaces}]}`、`cards`、`source_paths` |
| `KnowledgeQualityReport` | 817 | `expired[{kind,subject,date,age_days,source}]`、`threshold_days` |
| `WikiHistoryEntry` | 761 | `at`、`action`（create/update/rollback/already_applied）、`path`、`old/new_sha256`、`old_snapshot`、`diff_summary`、`task_id`、`op_id` |
| `WikiConsolidationFailureSummary` | 801 | `reports`、`failed_batches`、`failed_operations`、`latest` |
| `KnowledgeDeepQueryResponse` | 589 | `hits[{relative_path,title,wiki_type,role,content,chars,truncated}]`、`adjacency`、`sources_trace[{source_id,wiki_path,raw_path,status,excerpt,matched_terms}]`、`gaps`、`budget_used`、`budget_cap` |

索引在 Rust 侧对应 `src-tauri/src/vault_index.rs:40-128`。`LinkIndex` 带 `generation` 递增与 `complete`/`incomplete_reason`，不完整快照必须在界面上标明（`:120-128` 注释明确写了这一约束）。

### 1.6 Topic Wiki

五类页与目录白名单定义在 `src-tauri/src/wiki_page.rs:18-50`。

- 类型：topic、entity、method、case、question，另有 legacy concept（`:24`，`:41`）。
- 目录：`知识库/主题`、`知识库/实体`、`知识库/方法`、`知识库/案例`、`知识库/问题`，旧概念在 `知识库/概念`（`:35-50`）。
- 嵌套层级：目录可以多级，子目录中的页仍按所属目录判定类型。测试 `wiki_page.rs:429-430` 明确「知识库/主题/子目录/页.md」仍为 topic。frontmatter 没有 parent 字段，层级完全由目录与双链表达。
- Frontmatter：schema 固定 `omnidesk.wiki.v1`，字段只声明 schema、type、title、tags、updated、sources（模板见 `:386-386`，解析见 `:196-242`）。
- 正文分节：一句话定义（`:78`）、要点、不同观点（`:83`）、历史、待研究（`:85`）、相关、来源。人读模板在 `:103-121`。
- 标记：`CONFLICT`（`:131`）用于并列不裁决的观点，`was`（`:133`）用于历史表述。
- 版本历史目录：`知识库/.history`（`:70`），以点开头因此不进扫描。

### 1.7 LinkIndex 与图谱能力

索引口径与上限在 `vault_index.rs:21-25`：单次读取预算 32 MiB、最多 2000 篇笔记、最多 20000 条链接。锚点支持标题锚（`:160`）与块锚（`:169`）。索引由 `build_from_scan`（`:547`）与 `build_index`（`:558`）生成，读取失败或触顶会把整次快照标为 incomplete。

图谱完全在前端构图：`knowledgeGraph.ts:186` 的 `buildKnowledgeGraph` 从索引现算，`graphMatchesIndex`（`:298`）校验 generation 是否仍匹配。浏览范围只有 global 与 local 两档，`KnowledgeGraphView.tsx:55` 的 `type Scope = "global" | "local"`，按钮在 `:385-403`，深度 1-3 的选择在 `:411-413`，`MAX_LOCAL_DEPTH` 在 `knowledgeGraph.ts:351`。local 模式必须以当前 `selectedPath` 为中心，未选笔记时回落到 global（`KnowledgeGraphView.tsx:107`）。

规模降级：`knowledgeGraphLayout.ts:43` 定义 `MAX_FULL_LAYOUT_NODES = 600`，`:100-113` 选出核心节点、折叠其余节点，`:322` 为折叠节点计算位置。布局是确定性力导向，`DEFAULT_ITERATIONS` 220（`:41`），无随机数、无后端参与。

### 1.8 AI 调用链

前端知识检索逻辑集中在 `knowledgeRetrieval.ts`，入口调用集中在 HomeChat 的提交函数。

1. **意图判定**：`HomeChat.tsx:3427-3429` 调用 `detectKnowledgeIntent(text)`。词表为 14 个业务词（规定、制度、流程、怎么办、依据、办法、条例、通知、标准、政策、专项检查、审批、频次、处置），见 `knowledgeRetrieval.ts:21-38`。`:137` 为判定函数。
2. **档位分类**：`HomeChat.tsx:3431` 调用 `classifyQueryMode(text)`（`knowledgeRetrieval.ts:109`），显式深度标记进入 deep，否则 fast。
3. **deep 分支**：`HomeChat.tsx:3433-3443`，调用 `shell.knowledgeDeepQuery(text)`，**没有传 topicHints**，然后 `knowledgeContextFor(null, [], deep)` 拼上下文，生成 citations 与 tier notice。
4. **fast 分支**：`HomeChat.tsx:3451-3484`，`knowledgeSearchKeyword` 抽关键词（`:149`），`shell.knowledgeVaultSearch`，再用 `filterKnowledgeHits` 只保留 AI 建的知识卡（`:159-164`），最多 3 条命中、2 张卡读正文，`buildKnowledgeContext`（`:194`）拼上下文，`citationsFromHits`（`:186`）生成引用。
5. **预算**：前端常量在 `knowledgeRetrieval.ts:39-45`，fast 3000 字、关联 8000 字、深度 16000 字，命中 3、卡片 2。宿主侧对应常量在 `knowledge_retrieval.rs:29-31`，与前端一致。
6. **上下文注入**：拼好的 `knowledgeContext` 进入 prompt 组装（`HomeChat.tsx` 3430 之后继续，交给 `composeConversationPrompt`）。检索失败只写 notice，不阻断本轮提交（`:3442-3444`、`:3482-3484`）。
7. **citations 渲染**：消息气泡底部渲染引用 chips，`HomeChat.tsx:4708-4740`，点击读笔记并设置 `citationPreview`（`:4712-4724`）。
8. **citationPreview**：状态在 `:1090`，面板在 `:5217-5250`，展示文件名、相对路径与正文 Markdown。面板只提供关闭，不提供跳回知识库。

宿主深度链路在 `knowledge_retrieval.rs`：词法命中后做邻接与实体扩展（`:560-591`），再做 Source 回源（`:733-737`），预算用尽或未命中会写缺口，缺口日志路径 `知识库/.history/retrieval-gaps.jsonl`（`:42`，写入函数 `:470`）。

### 1.9 审核流程

- **暂存**：`KnowledgeIngestPanel` 走 `knowledge_ingest_init/prepare`，提交 `knowledge_ingest` 任务，产出写 `workspace/staging/kb/`，再由 `knowledge_ingest_apply` 或 `knowledge_staging_*` 落库。注释在 `KnowledgeIngestPanel.tsx:14-17`。
- **kplan**：11 个操作常量在 `consolidation_knowledge.rs:31-41`，另保留 `delete_page`（`:66`，未启用）。
- **风险分级**：low/normal/critical（`:58-60`）。`expected_risk`（`:258`）按操作推导，`update_section` 命中一句话定义或核心结论段即 critical（`:272`）。策略文本在 `:755-760`，low 为 add_source_ref/add_relation，normal 为 create_page/append_section/add_case/update_section（非核心段）/mark_outdated，critical 为 mark_conflict/split_page/merge_pages/restructure。
- **执行**：low/normal 由 `wiki_writer::apply_wiki_update` 自动执行，critical 转 `knowledge_review` 做操作级审核（文件头注释 `:4-5`）。
- **人工队列**：`knowledge_review_list` 返回队列与损坏计数，`KnowledgeReviewCenter` 分 new/conflict 两队列（`KnowledgeReviewCenter.tsx:24-91`），支持批量 approve/reject（`:144-147`），并把 kplan 操作展开给人工看（`knowledgeWikiView.ts:70`、`:88`）。
- **冲突**：`buildKnowledgeConflicts`（`knowledgeHub.ts:38`）只汇总扫描/索引可确认的项，并排除已写入 resolve_conflict 的项。处理入口为 `knowledge_conflict_resolve`。
- **失败留痕**：整合报告写 `.history/consolidation-{batch_id}.json`（`consolidation_knowledge.rs:1010`、`:1353`），汇总读取在 `:1024`。

### 1.10 质量审计

- **过期**：`knowledge_quality.rs` 的 `check_expiry`（`:274`），阈值 1 到上限之间（`:280-282`），超过阈值进 `expired`。前端 `KnowledgeQualityReport` 由 `knowledge_quality_report` 返回。
- **审计 kind 集合**：no_source、topic_isolated、stale、evidence_missing、source_conflict、retrieval_gap、broken_link、ambiguous_link、orphan、over_long、index_drift、index_mismatch、index_issue，常量在 `knowledge_quality.rs:41-53`。中文标签与分组在 `knowledgeWikiView.ts:181-230`。
- **检索缺口**：deep 查询未命中时追加 `retrieval-gaps.jsonl`（`knowledge_retrieval.rs:470`、`:793`），审计再以 retrieval_gap 汇总。
- **界面承载**：驾驶舱审计分组在 `KnowledgeDashboard.tsx:360-441`，过期清单在 `:557-595`，检索抽检在 `:598-656`。抽检是关键词全文检索，副标题明确写「全文检索 · 非向量」（`:601`）。
- **健康度**：`KnowledgeDashboard.tsx:294-357` 用百分比卡展示健康指标。

### 1.11 历史记录

- 单页版本链：`wiki_history_list`，回滚：`wiki_rollback`，前端在资产页历史面板 `KnowledgeVaultPage.tsx:1632-1700`，回滚按钮 `:1676`。
- 最近更新：`wiki_recent_updates(10)`，驾驶舱区块 `KnowledgeDashboard.tsx:517-552`。
- 整合失败：`wiki_consolidation_failures`，区块 `:473-515`。
- 写入一致性：单写入器与版本记录在 `wiki_writer.rs`（1315 行），乐观并发在 `vault_write.rs`（450 行，save_note 校验 expected sha256）。
- 历史目录固定 `.history`，不进扫描与索引。

### 1.12 现有设计规范

- **Neo-Skeuomorphism 令牌**：`theme.css:126-160`，暖白底 `#f2e9d8`、凸起/凹陷阴影 `--od-neu-raise-1/2/3`、`--od-neu-inset-1`。强调色实为 `#a24e2c`（`:135`）。
- **pj-panel**：`theme.css:4492-4497`，20px 圆角、raise-2 阴影、20px 内距。驾驶舱多数区块直接用它（`KnowledgeDashboard.tsx:192`、`:216`、`:268` 等）。
- **品牌指南**：`docs/brand-and-ui/neumorphism-guideline.md:415` 记录「Neo-Skeuomorphism 2.0 / Calm Intelligence 校准（2026-11-10）」，给出 `#F0EFEC` 底材、`#F8F8F6` 凸起面、`#5747F8` 强调。与运行时令牌的暖色 + 砖红强调不一致。
- **图谱设计参考**：`KnowledgeGraphView.tsx:22-27` 记录 Miro/Lucidchart 的浮动工具条、Algolia/FactSet 的「先数字后图」窄栏。
- **GOALS.md UI 基线**：首页对话中枢、固定顶栏与底栏、无持续动画、数据诚实等约束写在 `GOALS.md`「已确认的 UI 基线（2026-10-19）」。该基线明确约束首页，知识库页允许重设计（主 Agent D1-D10 决策）。

## 2 问题清单

每条按「现状事实 -> 问题 -> 改造必要性（高/中/低）」组织。必要性指对四类心智（看全貌、探索、研究、治理）目标的影响程度。

### 2.1 信息架构

现状事实：页内只有三个 tab（`KnowledgeVaultPage.tsx:1067-1103`），导航标签是「知识驾驶舱 / 知识审核 / 知识资产」。图谱不是页签，而是驾驶舱里的一层覆盖（`:1282`）。导航层级只有一层，没有二级入口。

问题：三个页签按「页面类型」划分，用户按「任务意图」寻找入口。看全貌的人要进驾驶舱，探索的人要进资产，治理的人要在驾驶舱与审核之间来回，研究没有归属。图谱挂在驾驶舱下，进一步强化了「图谱属于汇报页」的误解。

改造必要性：高。D1 的四项左导航直接对准四类心智，是本轮改版的主轴。

### 2.2 功能布局

现状事实：驾驶舱顶部是一排 5 个等宽统计卡（`KnowledgeDashboard.tsx:192-213`），其下依次是待办、AI 工作、健康度、审计、待确认更新、整合失败、最近更新、过期清单、检索抽检、任务记录，共 10 个区块。健康度用百分比卡（`:294-357`）。

问题：统计卡与区块数量多，页面纵向很长，用户难以从中读出「知识结构长什么样」。卡片主要回答「有多少」，没有回答「哪些主题、质量如何、该先看哪」。健康度卡的百分比与审计卡的问题集合存在口径重叠。

改造必要性：高。D2 要求全景页以主题分层树为主体，现有信息只有一部分能迁移过去，统计卡堆叠需要收敛为一条信号带。

### 2.3 页面重复

现状事实：同一组计数出现在至少三处，驾驶舱统计卡（`:192-213`）、库根状态条（`KnowledgeVaultPage.tsx:1190-1215` 附近）、资产页头部徽标（`:1377-1380`，显示 Wiki 与 raw 数量）。待审核在驾驶舱待办卡、tab 徽标（`:1094-1100`）、审核中心队列头三处重复。重建索引按钮放在资产页工具栏（`:1150-1160`），但图谱也依赖索引。

问题：「有多少」被反复陈述，「是什么」没有沉淀。用户在不同页看到同一数字，但无法从中跳转到对应的结构视图。索引构建入口藏在资产页，进入图谱的人如果索引不存在，需要在图内再点构建（`KnowledgeGraphView` 的 `onRequestIndex`）。

改造必要性：中。计数应集中成一份观察信号，重复展示需要合并。

### 2.4 使用频率

现状事实：知识库是 Dock 里的平台固有入口（`Dock.tsx:38-46`），但知识检索的实际使用入口在首页对话（`HomeChat.tsx:3427-3484`）。知识库页内没有「提问」入口，只有驾驶舱的检索抽检（`KnowledgeDashboard.tsx:598-656`），抽检是关键词匹配，不是问答。

问题：高频动作（在对话里问知识）与知识资产的浏览、治理是两条断开的路径。用户在对话里得到引用后，只能在弹层里看正文（`:5217`），无法带着「我正在研究这个主题」的状态回到知识库。反过来，在知识库里也无法发起一次有主题范围的检索。

改造必要性：高。D3 的 Context State 与 D5 的引用定位就是为这条路径补连接。

### 2.5 操作复杂度

现状事实：读一篇笔记需要点列表项（`:1404`），看反链要再点「关系」开关（`:1620`），编辑要点「编辑此条」（`:1165`），查看历史要点「历史」（`:1612`），新建笔记要点工具栏按钮再填路径（`:1528-1545`），上传原始资料要点「上传原始资料」并等待准入回执（`:1135`）。一篇笔记的完整操作分散在列表、编辑器、inspector、历史面板四个区域。

问题：单篇笔记的阅读与维护被拆成多次点击和多个面板，页面在小窗口下 `xl:overflow-hidden` 与纵向滚动叠加（`:1373`），操作路径不稳定。

改造必要性：高。D1 把阅读与编辑收进 Explorer 的详情抽屉，能显著减少模式切换。

### 2.6 知识地图能力

现状事实：图谱只有 global 与 local 两档（`KnowledgeGraphView.tsx:55`、`:385-403`），local 依赖 `selectedPath`（`:107`），深度 1-3（`:411`）。超过 600 节点折叠（`knowledgeGraphLayout.ts:43`）。图谱只从驾驶舱进入（`KnowledgeVaultPage.tsx:1332`）。索引里已有 `wiki_type`、`tags`、`sources`、`backlink_count`，但没有任何按主题聚合的视图。

问题：用户无法从「主题」这一层理解知识库。全量力导向图在千篇规模下会折叠成核心点云，局部图只能回答「这一篇的邻居是谁」。主题、子主题、类型分布、质量的组合信息没有承载面。

改造必要性：高。D2 的主题分层树是本轮最缺的能力，局部图则降级为 Explorer 的辅助视图。

### 2.7 AI 使用体验

现状事实：检索由 14 个业务词触发（`knowledgeRetrieval.ts:21-38`），命中即注入上下文。deep 分支调用 `knowledgeDeepQuery(text)` 时没有传 topicHints（`HomeChat.tsx:3433`）。检索结果只以 notice 文本与引用 chip 呈现，没有预算使用量展示，也没有「本轮使用了哪个范围」的指示。引用点击只打开阅读弹层（`:4712-4724`）。

问题：用户无法指定「只在我的某个主题里查」，也无法确认模型看到的范围。检索发生在对话里，缺少主题上下文时，深度检索只能依赖词面命中，容易答非所问而用户看不出原因。预算 3000/8000/16000 的能力已经存在，但界面没有暴露 `budget_used/budget_cap`。

改造必要性：高。D3 与 D4 明确要求 Context State、topic_hints 与预算展示。

### 2.8 人工干预程度

现状事实：critical kplan 操作、冲突、整合失败、pending 审核都走人工（`consolidation_knowledge.rs:755-760`，`knowledge_review_list`）。驾驶舱把待办、审计、过期、更新、失败分散在 5 个以上区块（`KnowledgeDashboard.tsx:216-595`）。

问题：需要人处理的事项与只需要知道的事项混在一起。审计 info 级问题、低风险过期、系统已自动完成的整合更新，与 critical 待审操作在视觉权重上差别不够。用户难以判断「今天必须处理什么」。

改造必要性：中。D6 的三层分级能解决，但依赖现有队列的重新分组，不需要新后端。

### 2.9 视觉一致性

现状事实：页面混用两套材质表达。驾驶舱区块用 `pj-panel`（`theme.css:4492`），资产页列表用 `bg-white/80 + border-white/90` 的玻璃卡（`KnowledgeVaultPage.tsx:1384`），图谱是独立画布。强调色 `#a24e2c`（`theme.css:135`）与品牌指南记载的 `#5747F8`（`docs/brand-and-ui/neumorphism-guideline.md:415`）不一致，`theme.css:120-125` 的注释还写着「强调色沿用品牌靛蓝」。

问题：同一页面内圆角、阴影、底色、边框强度不统一，视觉层级靠堆卡片体现。设计令牌与文档记录脱节，后续实现容易继续分叉。

改造必要性：中。新壳需要一套统一的容器与层级规范，现有 pj-panel 可以保留为基准。

### 2.10 窗口适配

现状事实：页面最大宽度 `max-w-[1280px]`（`KnowledgeVaultPage.tsx:1059`）。驾驶舱统计卡 `lg:grid-cols-5`（`KnowledgeDashboard.tsx:193`）。资产页两栏 `lg:grid-cols-[minmax(240px,300px)_1fr]`（`:1382`），并在 `xl` 以上才取消整页滚动（`:1373`）。图谱尺寸初值 880×620（`KnowledgeGraphView.tsx:92`），随容器测量。

问题：在 1280 上限内，三栏（列表、编辑器、inspector）同时出现时每栏都很窄，编辑器正文可读性下降。窗口变窄时页面从三栏退化为单栏纵向堆叠，用户要在长页面里反复滚动。左导航方案需要为内容区让出固定宽度，现有 `md:pl-28` 的留白方式与 Dock 重叠。

改造必要性：中。D1 的窄导航与抽屉能缓解，但需要明确的断点规则。

### 2.11 数据表达

现状事实：界面主要表达计数与清单。索引已有按类型的笔记集合（`notes[].wiki_type`）、标签、来源、入链出链、orphan，但没有按目录或类型聚合的组件。审计按 kind 分组（`knowledgeWikiView.ts:206`），过期按条目列出（`KnowledgeDashboard.tsx:557`）。缺口只以审计项出现，没有集中展示 `retrieval-gaps.jsonl` 的计数趋势。

问题：知识库的结构信息（主题分布、类型分布、来源覆盖、孤立率、缺口分布）没有可视化载体。用户看到的是文件清单与问题清单，看不到「知识库的形状」。

改造必要性：高。D2 与 D7 要求主题树与观察信号，这是全景页的主体内容。

## 3 复用线索表

按 D8 分类。代码依据均来自当前工作区。

| 分类 | 对象 | 代码依据 | 说明 |
| --- | --- | --- | --- |
| 直接复用 | `knowledgeGraph.ts` | `buildKnowledgeGraph`:186、`selectGraphView`:362、`MAX_LOCAL_DEPTH`:351 | 构图、过滤、局部子图都是纯函数，新 Explorer 直接调用 |
| 直接复用 | `knowledgeGraphLayout.ts` | `computeLayout`:122、`MAX_FULL_LAYOUT_NODES`:43、`foldedPositions`:322 | 确定性布局与折叠策略可直接沿用 |
| 直接复用 | `knowledgeWikiView.ts` | `kplanOperations`:70、`highestRisk`:88、`buildHistoryTimeline`:153、`auditKindGroups`:206 | 治理与历史的展示层规则已经沉淀 |
| 直接复用 | `knowledgeHub.ts` | `wikiNotes`:21、`buildKnowledgeConflicts`:38、`countPendingReviews`:33 | 资产集合与冲突汇总口径可继续使用 |
| 直接复用 | `api.ts` 知识封装 | `:1402-2345` | v1 不新增宿主命令，全部沿用 |
| 直接复用 | `MarkdownText`、`ConfirmDialog`、`ModelPicker`、`Icon` | `desktop/src/shell/MarkdownText.tsx`、`ConfirmDialog.tsx`、`ModelPicker.tsx`、`components/Icon` | 现有通用件 |
| 调整复用 | `KnowledgeGraphView` | `KnowledgeGraphView.tsx:99-160` 的 scope/filter/depth 状态 | 只保留 local scope 与节点详情，去掉全量布局入口 |
| 调整复用 | `KnowledgeReviewCenter` | `:200-260` 的队列头与列表、`:144-147` 批量审核 | 迁入治理中心，补三层分级呈现 |
| 调整复用 | `KnowledgeStagingInbox` | `KnowledgeStagingInbox.tsx:8-15` 注释与列表逻辑 | 作为治理中心的一个队列保留 |
| 调整复用 | `KnowledgeIngestPanel` | `KnowledgeIngestPanel.tsx:14-23` | 整理材料入口保留，挂到治理或 Explorer 导入区 |
| 调整复用 | `KnowledgeLinkPanel` | `TaskManager.tsx:709`、`WorkRecordLibrary.tsx:1534` | 与知识库页无直接耦合，任务/记录侧继续使用 |
| 调整复用 | 引用展示 | `HomeChat.tsx:4708-4740` 的 chips 与 `:5217-5250` 的预览面板 | 定位逻辑改为跳 Explorer 与图谱高亮，面板形态可保留 |
| 局部重构 | `KnowledgeDashboard` | `:192-213` 统计卡、`:216-266` 待办、`:360-441` 审计、`:557-595` 过期 | 统计卡拆成观察信号，审计与待办拆往治理，过期保留为清单 |
| 局部重构 | 资产页列表逻辑 | `KnowledgeVaultPage.tsx:1374-1475` 的 wikiNotes 列表与附件入口 | 列表迁往 Explorer，补目录与类型分组 |
| 局部重构 | 内嵌编辑器 | `:1565-1800` 的三模式编辑、保存、冲突、重读 | 逻辑抽为 NoteEditorDrawer，行为保持不变 |
| 必须重建 | `KnowledgeVaultPage` 外壳 | 2499 行、51 个 useState | 新建外壳与左导航，状态按域下沉 |
| 必须重建 | Context Store | 当前不存在，`rg 'knowledgeContextStore'` 无结果 | 新建 `desktop/src/knowledgeContextStore.ts` |
| 必须重建 | Context Indicator | 现有只有 notice 文本（`HomeChat.tsx:3426` 局部变量） | 新建范围指示组件 |
| 暂时保留 | 编辑器能力 | `:1565-1800` | 先整体搬入抽屉，不改交互细节 |

## 4 证据与未验证事项

### 4.1 static（代码与文件事实）

- 行数：`wc -l` 实测 KnowledgeVaultPage 2499、KnowledgeDashboard 690、KnowledgeReviewCenter 582、KnowledgeGraphView 829、KnowledgeStagingInbox 256、KnowledgeIngestPanel 268、KnowledgeLinkPanel 386、HomeChat 5252、api.ts 4094、types.ts 4910、knowledgeRetrieval.ts 333、knowledgeHub.ts 115、knowledgeGraph.ts 457、knowledgeGraphLayout.ts 346、knowledgeWikiView.ts 238、App.tsx 498、Dock.tsx 159。
- 状态数量：`grep -c 'useState<'` = 51。
- 路由与载荷分支、命令注册、风险分级、审计 kind、预算常量均已按上文行号核对。
- 版本：`desktop/package.json` 为 0.2.74，HEAD `a91547d34c`，`git describe` 为 `v0.2.43-76-ga91547d34c`（tag 落后于 package 版本）。

### 4.2 script（本次运行的只读命令）

本次只运行了只读检索与统计命令，未运行构建、测试或应用。

- `wc -l`、`grep -c`、`sed -n`、`rg -n` 覆盖 `desktop/src`、`desktop/src-tauri/src`、`docs`、`GOALS.md`。
- 未执行 `npm run build`、`node --test` 或 Tauri 编译。
- 未读取用户知识库数据目录。

### 4.3 unverified（尚未验证）

- **规模表现**：600 节点折叠在真实千篇库上的首次布局耗时未实测，只用常量与注释判断。
- **窗口适配**：三栏布局在 1280 宽度、系统缩放 125% 下的实际可读性未截图验证。
- **心智匹配**：四类心智（看全貌、探索、研究、治理）来自主 Agent 决策，没有用户访谈或使用日志佐证。
- **检索质量**：意图词表与 fast/deep 分支的实际命中率、误触发率未在真实对话上统计。
- **缺口计数**：`retrieval-gaps.jsonl` 的真实条目数与分布未读取，不能给出当前缺口规模。
- **历史面板行为**：回滚与外部重读的交互细节只做了代码阅读，未运行验证。

### 4.4 与基线事实的差异

- 基线写「30+ useState」，实测 51 个，量级更大，D8 的重建判断更充分。
- 基线把 `KnowledgeLinkPanel` 列入知识库关键组件，实际它只被 `TaskManager` 与 `WorkRecordLibrary` 使用，知识库页没有引入。
- 基线提到「TurnRail 引用展示」，实际 `TurnRail.tsx` 没有引用渲染，引用 chips 与预览都在 `HomeChat.tsx:4708` 与 `:5217`。
- 品牌指南记录 2.0 校色板为 `#5747F8` 强调，运行时令牌是 `#a24e2c`，`theme.css:120-125` 注释仍称「品牌靛蓝」，属于既有视觉口径不一致，需要在新壳统一。

