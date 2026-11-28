# 材料写作专项升级：Phase 1 审计报告与实施计划

> 审计基准：OmniDesk 0.2.68（HEAD 26d842b60e，2026-11-28）。
> 审计方式：只读静态检查（rg/sed/ls），未修改代码，未运行 cargo/npm 构建测试。
> 证据等级：全部结论为文件事实与静态检查结果；运行时验证为未验证事项。
> 审计执行：主 Agent（glm-5.3-flash）+ 只读审计子 Agent（deepseek-v4.1-flash-eco），关键证据由主 Agent 抽样复核。

## 一、审计结论总表

| 项目 | 判定 | 关键证据 |
|---|---|---|
| 简报编辑 | 数据模型已实现；编辑命令与可编辑界面未实现 | writing_store.rs:135 WritingTaskPatch 已含全部简报字段；无 writing_update 命令；WritingDesk.tsx:839 brief 抽屉只读 |
| 知识库接入 | 参数链路已实现；UI 不传参；宿主不兜底；知识正文不进提示词 | WritingCollectPanel.tsx:173 只传 writing_id；writing_collect.rs:426 knowledge_items 只读 hints；writing_outline.rs:651 只列知识编号 |
| 审阅链路 | 后端命令与前端 API 封装已实现；写作台 UI 完全未调用 | lib.rs:4823/4834 命令已注册；api.ts:3147/3157 已封装；前端无任何 writingReview 调用 |
| 素材上下文 | 每条只注入正文前 2000 字；素材全文上限 200000 字 | writing_outline.rs:54、writing_section.rs:40（常量重复定义）；material_store.rs:88 |
| 个人风格体系 | writing_style 单字段已贯通；风格卡与风格资产体系未实现 | writing_parse.rs:175、writing_outline.rs:582 等只透传单值；skills/material-writing/ 只有 SKILL.md |
| 状态机 | 后端边表完整；UI 在「待核验→待审核」断死 | writing_store.rs:694 允许迁移；WritingDesk.tsx:721 下一步只开核验抽屉；WritingFactCheckPanel.tsx:314 处理完无迁移按钮 |
| 知识回流 G9 | 命令、API、归档面板界面均已实现 | lib.rs:8156、api.ts:3239、WritingArchivePanel.tsx:238 |
| 写作差异 G8 | 后端差异已实现；未接习惯卡生效生成，无界面 | writing_diff.rs:30、consolidation.rs:421；STATUS.md 记录该边界 |

## 二、与规划描述不符的实际情况（修正认知）

1. **「知识候选为空」的根因有两层。** UI 不传 knowledge_hints 只是一半；即使传了，writing_collect.rs:426 的 knowledge_items 也不读任务字段，hints 为空时直接返回空（writing_collect.rs:443-445）。修 UI 一行 + 宿主兜底约十行，两层都要修。
2. **「审阅功能没接入」比描述更彻底。** 后端 writing_review（十维审阅提示词）和 writing_review_apply_finding（按问题修订并复用章节确认通道）都已实现并注册，前端 api.ts 已封装，但写作台零调用。verify_writing_review_612.py:180/263 甚至主动断言核验/版本面板不得调用 writingReview。接入审阅 = 新增审阅抽屉与编排，不是「补个入口」。
3. **「待核验→待审核断点」在 UI 有三处叠加。** ① 核验面板处理完无迁移按钮（WritingFactCheckPanel.tsx:314）；② 下一步面板对「待审核」仍显示「开始核验」（WritingDesk.tsx:721-728）；③ 从待审核点步骤 5 会把状态退回待核验（goToStep 把目标状态固定设为待核验，WritingDesk.tsx:557-574）。版本面板的定稿按钮只在待审核可用（WritingVersionPanel.tsx:237/256），因此定稿入口整体不可达。
4. **审阅返回的 habits 字段缺 TS 类型。** writing_review.rs:152 返回 habits（习惯卡检查回执），types.ts:1971 WritingReviewPrompt 未声明。接入审阅时必须补，否则前端拿到未声明字段。
5. **审阅允许状态比「核验后审阅」宽。** writing_review.rs:302-309 允许「写作中」「待核验」「待审核」发起审阅。口径需统一。
6. **SKILL.md 声称的 references/ 资产不存在。** skills/material-writing/SKILL.md:20 说有 templates/、writing-style/、excellent-cases/ 三类资产，实际目录只有 SKILL.md。仓库另有 knowledge/writing-style/ 五个文件（README、avoid-list、common-phrases、structure-patterns、style-guide），未接入技能或写作提示词。
7. **素材截断常量重复定义。** writing_outline.rs:54 与 writing_section.rs:40 各有一份 MAX_PROMPT_MATERIAL_CHARS=2000，后续调整容易漏改。

## 三、关键架构裁定（主 Agent 决策）

以下裁定基于项目 8 条长期原则与现状证据，执行阶段不得再各行其是。

1. **简报编辑**：新增 writing_update 命令，复用 WritingTaskPatch 与 update_writing_task（writing_store.rs:833-867 已有逐字段校验）。已归档/已取消拒绝修改；document_type 变更时在状态记录追加留痕。不做草稿态，改完即存。
2. **知识接入分两层，不做向量索引**。第一层（Phase 1）：UI 传 searchTopic 作为 knowledge_hints，宿主在 knowledge_items 前用 task.topic/title/writing_purpose 派生兜底词。第二层（Phase 2）：大纲与章节提示词注入知识关键段落——用现有词法（章节 heading/focus/小节关键词对知识正文做段落评分），每条知识注入上限 3000 字，单次任务知识正文总量设预算上限。不引入 embedding、不建索引、不新增依赖。
3. **审阅编排**：核验面板全部处理完后显示「提交审阅」（迁移 待核验→待审核）；待审核状态的下一步面板切换为「打开审阅」；新增审阅抽屉完成「writingReview 取提示词 → host.submitTask 提交模型 → 解析 findings → 用户逐条勾选 → writingReviewApplyFinding 应用修订」的闭环。writingReviewApplyFinding 已复用章节确认通道，正文落盘路径不变。审阅允许状态保持后端现有宽松口径，UI 按阶段引导即可。
4. **素材上下文**：章节提示词改为按章节相关性选段——用章节标题/重点/小节关键词对素材正文空行分段并评分，选取累计不超过 4000 字的段落，注入时标注「内容有节选」；大纲提示词维持 2000 字/条。两个常量收敛到 writing_section.rs 一处并由 writing_outline.rs 引用。不做摘要管线（无现成语义摘要器），不做向量检索。
5. **风格体系**：新建 style_card.rs，复用 habit_cards 的存储/生命周期/红线校验模式。理由：habit_cards text 上限 60 字（habit_cards.rs:32），装不下风格画像；kind 语义会变宽；扩展旧实体最终仍要改 schema、校验、统计、界面。Phase 3 形态：每类文稿一张风格画像卡（紧凑 JSON + 样本引用 + 正反例），来源只走用户显式输入与用户勾选的定稿段落（G9 通道已有），AI 不得自动沉淀。风格资产以 knowledge/writing-style/ 现有五个文件为初始底稿，接入章节提示词。
6. **状态机后端不再加边**。后端回退边已够用（writing_store.rs:679-700）；全部工作在 UI 侧修正映射与入口，不动 is_allowed_transition。
7. **命令基线纪律**：任何新增命令先改 generate_handler，再跑 scripts/tests/verification/desktop/export_commands_2043.py --write 刷新 commands-baseline.json（当前 300 条），并检查 verify_writing_export_613 / verify_writing_archive_614 / verify_security_phase4 的硬编码命令清单。漏更新会直接打红 verify_hardening_2043。

## 四、六阶段实施计划

> 每个任务按 docs/BUILDER-Task-Instruction-Template.md 委派给 OpenDesign/deepseek-v4.1-flash-eco（reasoning_effort=high）。主 Agent 负责审核 diff、复跑验证与真实窗口抽查。
> 任务编号沿用 OD-WT 系列，从 701 起。

### Phase 1：架构梳理与基础问题修复

| 任务 | 目标 | 预期修改文件 | 依赖 | 验收标准 | 可委派 |
|---|---|---|---|---|---|
| OD-WT-701 状态机 UI 闭环 | 核验面板加「提交审阅」；待审核下一步切换为「打开审阅」；修正 goToStep 退回逻辑；待审核可点第 6 步打开版本面板 | WritingFactCheckPanel.tsx、WritingDesk.tsx、verify_writing_094.py、verify_writing_review_612.py（更新旧断言） | 无 | cargo test --lib 全绿；npm test/构建通过；verify_writing_094/ui_610/review_612 通过；状态流转真机路径可用 | 是 |
| OD-WT-702 简报编辑 | 新增 writing_update 命令；brief 抽屉改可编辑（类型白名单复用、字段校验复用、归档/取消禁用、留痕） | lib.rs、api.ts、types.ts、WritingDesk.tsx、commands-baseline.json、verify_writing_ui_610.py、verify_security_phase4.py（IPC 清单） | 无 | 同上基线 + 新命令进基线 + 单测覆盖状态拒绝与留痕 | 是 |
| OD-WT-703 知识候选接通 | UI 传 searchTopic；宿主 knowledge_items 任务字段兜底 | WritingCollectPanel.tsx、writing_collect.rs + 单测、verify_writing_094.py | 无 | 有主题任务打开收集面板能看到知识候选；单测覆盖兜底派生 | 是 |
| OD-WT-704 常量收敛 | MAX_PROMPT_MATERIAL_CHARS 收敛一处；写作常量引用统一 | writing_outline.rs、writing_section.rs | 无 | cargo test --lib 全绿；两处数值一致 | 是 |

### Phase 2：本地知识库深度接入

| 任务 | 目标 | 预期修改文件 | 依赖 | 验收标准 |
|---|---|---|---|---|
| OD-WT-705 知识正文选段注入 | 按裁定 2 实现词法选段，注入大纲与章节提示词；条数/字数预算；「内容有节选」标注 | writing_outline.rs、writing_section.rs + 单测 | 703 | 单测覆盖选段、预算、无命中回退为编号引用；verify_writing_094 通过 |
| OD-WT-706 知识引用进 citations | 知识正文参与生成后，引用记录落 citations.jsonl（source_kind=knowledge 已支持） | writing_records.rs、writing_section.rs | 705 | 引用与核验记录一致；回归 verify_writing_export_613 |
| OD-WT-707 收集面板待审核候选 | include_pending 显式开启的待审核素材在面板可见并可审 | WritingCollectPanel.tsx、writing_collect.rs | 无（可与 705 并行） | 候选可见但引用仍要求先确认；单测覆盖 |

### Phase 3：个人写作风格体系

| 任务 | 目标 | 预期修改文件 | 依赖 | 验收标准 |
|---|---|---|---|---|
| OD-WT-708 风格卡存储 | 新建 style_card.rs：每类文稿一张画像卡（JSON + 样本引用 + 正反例 + 状态生命周期），红线校验、原子写复用 habit 模式 | style_card.rs、lib.rs、commands-baseline.json | 704 | 单测覆盖校验/生命周期/红线拒绝；基线同步 |
| OD-WT-709 风格注入 | 章节/大纲/审阅提示词注入对应文稿类型风格卡；knowledge/writing-style/ 五文件作为默认底稿接入 | writing_outline.rs、writing_section.rs、writing_review.rs | 708 | 提示词包含风格段落；无卡时行为不变；回归 094 |
| OD-WT-710 风格入口 UI | 定稿面板勾选段落沉淀为风格样本候选（走 G9 既有治理，不自动落卡）；风格卡管理最小界面 | WritingArchivePanel.tsx、新增风格卡面板 | 709 | 用户显式确认才生效；无自动沉淀 |

### Phase 4：AI 思考与协同写作

| 任务 | 目标 | 预期修改文件 | 依赖 | 验收标准 |
|---|---|---|---|---|
| OD-WT-711 审阅抽屉闭环 | 按裁定 3 打通审阅编排；补 habits TS 类型；findings 逐条应用 | WritingDesk.tsx、新 WritingReviewPanel.tsx、types.ts | 701 | 真实模型输出 findings 可应用；verify_writing_review_612 更新后通过 |
| OD-WT-712 写前思考 | 需求确认后新增「选题分析」建议（模型输出 JSON：核心问题/观点推敲/材料缺口），只建议不落正文 | writing_parse.rs 或新 writing_think.rs、api.ts、types.ts、WritingWorkbench.tsx | 709 | 输出 JSON 契约校验；用户确认后写入需求要点；不自动改大纲 |
| OD-WT-713 素材选段注入 | 按裁定 4 实现章节素材按相关性选段（≤4000 字/条，标注节选） | writing_section.rs + 单测 | 704 | 长素材关键段进入提示词；回归 094/611 |

### Phase 5：写作工作台交互重构

| 任务 | 目标 | 预期修改文件 | 依赖 | 验收标准 |
|---|---|---|---|---|
| OD-WT-714 工作流弹性 | 六步框架保留；允许「待审核」回到写作中修订（后端已有边）；步骤守卫按状态细化为白名单 | WritingDesk.tsx | 701/711 | 非法跳转仍被禁；verify_writing_094 更新 |
| OD-WT-715 对话与写作衔接 | 首页对话带入写作保留；新增对话纪要落素材篮候选（用户确认后入素材包） | WritingStudio.tsx、writing_collect.rs | 703 | 纪要默认进待审核，不自动采纳 |

### Phase 6：整体质量验收与知识回流

| 任务 | 目标 | 验收标准 |
|---|---|---|
| OD-WT-716 全链路验收 | 真实窗口点击流：对话→写作→知识→风格→审阅→定稿→归档→回流；cargo/npm 全基线 + 全部 verify_writing_* 脚本 | 输出实际完成清单、变更文件清单、数据结构变更、接口清单、测试结果、未解决问题、兼容性说明 |
| OD-WT-717 文档收口 | 更新 docs/material-writing-review.md、STATUS.md、REVIEW.md、CHANGELOG、VERSION | 与实际实现一致，无「计划写成已完成」 |

## 五、Phase 1 审核清单（主 Agent 对 DeepSeek 代码的验收动作）

每个任务验收时逐项检查：

1. diff 是否越出任务书声明的文件范围；
2. AI 输出是否仍然只产生草稿/候选，状态与落盘是否仍只由用户触发；
3. 新命令是否过 gate_user_text、是否进 commands-baseline.json 与各硬编码清单；
4. 前端是否走 api.ts 封装（不允许直连 invoke）；
5. cargo test --lib / npx tsc --noEmit / npm run test / npm run build / verify_writing_094 / verify_writing_ui_610 / verify_writing_review_612 / verify_hardening_2043 实跑结果；
6. 与本文件第三节裁定是否一致，偏离是否有记录并合理。

## 六、未验证事项与缺口

1. **专项规划正文不完整（阻塞项）。** ChatGPT 会话中该规划只有前约 2000 字进入本会话，在「统一 AI 引擎」处截断；第三/四/五部分的具体功能要求、数据设计、验收标准未获取。第二节审计与第三节裁定基于代码现状独立完成，但 Phase 2-5 的功能细节需用户补全规划正文（粘贴或作为附件提供）后方可锁定任务书，避免删减核心目标。
2. 全部验证为静态检查；cargo/npm 基线在实施阶段实跑。
3. 真实窗口点击流、真实模型输出质量、Windows 实机均未验证（既有债务，Phase 6 统一收口）。

## 七、GPT 正式实施顺序对齐（2026-11-28 用户确认）

用户已提供 GPT 的正式实施顺序（Phase 1 P0 六步、Phase 2 核心能力七步、Phase 3 个性化核心七步、Phase 4 核心体验七步、Phase 5 体验优化六步、Phase 6 交付验收六步，共 39 步）。本节把该顺序与本文件第三节裁定的差异逐条对齐，形成唯一执行口径；冲突处以本节为准，本节未覆盖的仍按第三节裁定执行。

### 对齐原则

1. GPT 顺序为步骤粒度的执行顺序；第四节的任务表按任务粒度归并了这些步骤，两者不冲突时按第四节任务书派工。
2. GPT 特别提示「附件中已存在部分后端能力，不应让执行模型重复开发」——与第二节审计结论一致。每个任务书必须附「已实现能力清单」，明确禁止重复实现。
3. GPT 明确「语义检索不作为前置依赖」，与裁定 2（词法选段、不建向量索引）一致。
4. Phase 5 的三栏布局与既有「写作台去掉左右两栏、六步收进标题行」（0.2.63/0.2.67 已确认 UI 基线）存在方向冲突，见下方第 7 条裁定。

### 逐条对齐裁定

1. **Phase 1-1（审计调用链）**：已完成，即本文档第一、二节，无需重做。
2. **Phase 1-2（知识检索入口）**：对应 OD-WT-703。GPT 验收「能返回真实知识库候选」即 UI 传参 + 宿主兜底两层都要修，与裁定 2 第一层一致。
3. **Phase 1-3（简报编辑）**：对应 OD-WT-702。GPT 输入来源写 WritingWorkbench，实际编辑入口应为 WritingDesk 的 brief 抽屉（WritingWorkbench 是新建任务面板）；命令仍复用 WritingTaskPatch。已归档/已取消拒绝修改不变。
4. **Phase 1-4（审阅界面）**：GPT 放在 Phase 1-4，第四节原排在 Phase 4（OD-WT-711）。按 GPT 顺序提前：OD-WT-711 改为 Phase 1 内、702 之后执行（依赖 701 的状态闭环才能从待审核打开审阅）。Phase 4 原位保留「写前思考」与「素材选段」两项。
5. **Phase 1-5（状态断点）**：对应 OD-WT-701。GPT 描述「修复 writing_store 状态机」，实际状态机后端无需修改（writing_store.rs:679 边表已允许），只修 UI 三处断点。任务书须写明这一点，防止执行模型改后端。
6. **Phase 1-6（素材删除引用失效）**：GPT 新增项，审计未列为 P0。现状：material_delete 已做级联清理（改写任务素材包与大纲映射），但 citations/factcheck 历史记录不回滚，回收目录可恢复文件但引用不自动恢复。裁定：新增「素材停用」语义——移出素材时在 citations/factcheck 对应记录追加 superseded 标记（不改写历史行，JSONL 追加），界面显示「来源已移出」。这满足「移出素材不破坏历史引用」的验收，改动集中在 writing_records.rs 与 material_store.rs。排 Phase 1 末位执行。
7. **Phase 5-1（三栏布局）**：与已确认 UI 基线（单列纸面 + 标题行六步）冲突。0.2.63/0.2.67 的布局是用户验收过的方向。裁定：保留现有单列骨架，Phase 5 按其余步骤执行（左侧文稿导航以抽屉/面板形式融入现有左栏流程清单，右侧 AI 助手区域以审阅抽屉 + 助手面板融入现有抽屉体系），「非线性阶段导航」「任务上下文保持」按白名单守卫方式在现有步骤条上实现。若用户希望改为三栏，需明确批准并修订 UI 基线记录。
8. **Phase 2-3/2-4（工作记录/任务检索接入）**：现有 writing_collect 素材候选已含 source_type=work_record/task/project 的素材实体（material_store.rs），但没有直接检索工作记录/任务的通道。裁定：在收集面板新增「从工作记录/任务带入选材」只读候选区，复用 worklog_search.rs 与 task_store 既有查询，默认只列状态匹配项，用户勾选后走既有素材创建通道进入待审核。不新增存储。
9. **Phase 2-5/2-6（章节级检索 + 原文引用机制）**：对应 OD-WT-705/706，词法选段方案已裁定了。
10. **Phase 2-7（知识时效性标识）**：知识文件如已有 updated_at/版本元数据，注入时标注「依据版本/日期」；无元数据的条目标「时效未知」。只做标注，不做自动失效判断。
11. **Phase 3-1/3-2（profile.md + preferences.json）**：与裁定 5 的 style_card.rs 形态对齐——每类文稿一张画像卡，卡内含六类风格维度（用词/句式/段落结构/论述方式/格式惯例/禁忌），机器可读部分用 JSON Schema 校验。文件命名与目录在任务书细化，但不再另建 profile.md 单文件方案（避免两套风格存储）。
12. **Phase 3-4（历史材料风格分析）**：AI 分析候选只产建议，人工确认后才生效（Phase 3-5），与 G9 通道同构。范文管理（Phase 3-3）复用 knowledge/writing-style/ 目录与知识库治理，不新建平行目录。
13. **Phase 4-1～4-4（分析契约/观点/缺口/多方案）**：归并进 OD-WT-712「写前思考」扩项：一个 writing_think 命令族产出结构化 JSON（核心问题、观点候选、材料缺口、≥2 个大纲方案），全部只建议。4-7（章节间上下文）现有章节提示词已带上/下章摘要，任务书核实即可，不重复建设。
14. **Phase 4-5/4-6（文稿助手 + 选段传递）**：归并进审阅抽屉扩展——助手面板读当前文稿状态（复用 writingReview 的提示词组装），选段传递复用既有「第 n 段修订」机制（writing_section.rs 已支持段落定位）。
15. **Phase 6（测试集/风格一致性/逻辑审校/版本回归/回流）**：归并 OD-WT-716 全链路验收。六类场景测试集用合成数据；引用准确性已由 fact_check 覆盖，补端到端脚本；风格一致性测试在 Phase 3 风格规则生效后才有意义，列为 Phase 6 检查项而非阻塞项。

### 更新后的 Phase 1 执行序列（唯一口径）

| 序 | 步骤 | 对应任务 | 依赖 |
|---|---|---|---|
| 1 | 审计调用链 | 已完成（本文档） | — |
| 2 | 知识检索入口 | OD-WT-703 | — |
| 3 | 简报编辑 | OD-WT-702 | — |
| 4 | 素材停用与引用保全 | OD-WT-718（新增） | — |
| 5 | 状态断点修复 | OD-WT-701 | — |
| 6 | 审阅界面接入 | OD-WT-711（提前至 Phase 1） | 701 |

702/703/718 三个任务写入范围互不重叠，可并行派工；701 与 711 串行执行。OD-WT-704（常量收敛）并入 713（素材选段注入）执行，不再单列。

## 八、后续实施记录（2026-11-28/29 收口）

Phase 1-5 按本计划全部实施（任务 701-718）；随后用户下达「AI 助手型沉浸式写作工作台」专项评估指令，评估报告见 docs/od-wt-800-immersive-writing-evaluation.md，原 Phase 6 由 6A-6F 替代：6A 正文画布与草稿层（OD-WT-801/802）、6B AI 助手侧栏（810/811）、6C 模型解耦与三层风格（812/813）、6D 审校模式与 PDF 修复（814/815）、6E 三入口与专题研究（816）均已实施并通过全量验证（cargo 1486/全部 verify 脚本），详见 STATUS.md 与 REVIEW.md。6F 加固验收与定版提交在 2026-11-29 完成，版本 0.2.69。真实窗口体验验收由用户执行。
