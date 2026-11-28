# 材料写作分页（OmniDesk）：工作流、设计思路、存储与引用文件

> 版本：0.2.68（2026-11-28）。本文是交给外部审阅者的现状说明，描述当前实现，不把计划写成已完成。文中的任务、素材与示例均为合成数据，不含真实用户材料。

## 0. 一页摘要

材料写作分页的目标，是把工作记录、素材、规范依据和写作对话整理成结构完整、事实可回查、可人工审核的中文公文初稿。

四条硬约束贯穿全部实现：

1. **宿主组提示词，界面调模型**。Rust 宿主负责校验、组装提示词和落盘。模型调用由界面侧统一走 `host.submitTask`，宿主没有同步调用模型的通道。
2. **AI 只建议，状态只由用户推进**。模型输出先成为草稿或候选，用户确认后才写正文、大纲或素材。
3. **文件优先**。任务、文档、素材、版本、引用与核验全部落在 Markdown/JSON/JSONL 文件里，不引入数据库。
4. **正文与素材分离**。写作素材在 `work/素材篮`，知识库是独立配置的目录。两者不混存。

## 1. 页面结构（当前 UI）

页面由四块组成：

1. **标题行**：文档标题、类型/状态/周期/版本/字数。右侧是六个流程步骤按钮（需求、素材、大纲、正文、核验、定稿），再往右是「本章」「对话」「导出」「更多」。步骤按钮尺寸与普通按钮一致，当前步骤高亮。
2. **下一步面板**：显示「第 N 步」、当前动作标题、一句话说明、唯一主按钮，以及「完成后进入…」。它是页面唯一的主行动入口。
3. **纸面**：居中 880px，只显示已确认正文。没有大纲时显示当前步骤的空态卡片。
4. **抽屉**：所有稿件、带入写作、文档简报、素材收集、素材库、大纲编辑、章节编辑、事实核验、版本、导出归档、本章资料。

交互规则：

- 点当前步骤或之前的步骤，会回到对应页面。退回时按状态表迁移。
- 之后的步骤在未到达前不可点，避免跳过确认与核验。
- 已定稿、已归档任务只保留「简报」和「成果」入口。
- 「本章」打开原右侧上下文：本章映射、章节进度、文档简报、核验/版本入口。

主要组件：

| 组件 | 文件 | 作用 |
| --- | --- | --- |
| 写作台 | `desktop/src/shell/WritingDesk.tsx` | 页面骨架、步骤导航、下一步面板、抽屉路由 |
| 新建/解析 | `desktop/src/shell/WritingWorkbench.tsx` | 带入写作、自动解析、兜底草稿、创建任务 |
| 素材收集 | `desktop/src/shell/WritingCollectPanel.tsx` | 本地候选、联网检索、正文抽取、存入并采纳 |
| 大纲编辑 | `desktop/src/shell/WritingOutlineEditor.tsx` | 章节树、字段编辑、局部重写、确认 |
| 章节编辑 | `desktop/src/shell/WritingSectionEditor.tsx` | 生成/修订/确认、章节素材与整体素材库 |
| 素材库 | `desktop/src/shell/WritingMaterialBasket.tsx` | 素材列表、详情、审核、移出素材库 |
| 事实核验 | `desktop/src/shell/WritingFactCheckPanel.tsx` | 核验运行、逐条处理 |
| 版本/归档 | `WritingVersionPanel.tsx`、`WritingArchivePanel.tsx` | 版本对比恢复、导出、归档 |

## 2. 工作流

### 2.1 从写作对话进入

1. 用户在首页写作对话里聊主题。
2. 对话条目上的「带入写作」把最近十轮内容（逐条截断，最早一条用户发言保留）拼成需求文本。
3. 写入分页后自动开始解析。解析失败时用本地兜底草稿（标题、类型、要点），不阻断创建。
4. 用户核对类型/标题/周期/篇幅，点「创建并开始收集素材」：创建任务后立即迁移到「素材收集中」。

### 2.2 需求

需求字段包括：文稿类型（十二类白名单）、标题、主题、写作目的、受众、时间范围、预计篇幅、写作风格、写作要点、待确认问题。

模型输出是 JSON 草稿，宿主再校验白名单、字段长度、缺失项与问题清单。类型或标题缺失时不能创建任务。

### 2.3 素材收集

素材来源有三类：

1. **本地素材**：`work/素材篮` 中已确认素材，候选带推荐理由、来源、冲突提示。宿主支持按主题词做知识库词法检索，但当前收集面板没有传 `knowledge_hints`，知识候选通常为空。
2. **联网检索**：检索词预填写作主题，可改。调用本机 AnySearch CLI，最多 10 条结果。
3. **正文抽取**：每条结果可先「读取全文」，走 AnySearch extract。失败时直连网页回退（逐跳公网校验、最多 3 次重定向、按响应头/HTML meta 解码、去脚本样式标签）。
4. **存入并采纳**：用户一次点击完成「写素材文件 → 确认素材 → 加入本次素材包」。素材正文为抽取全文，来源定位为 URL，标签为「联网检索」。抽取失败时只存摘要并标「仅摘要」。

素材审核仍是五态：待审核、已确认、已退回、已拒绝、已归档。只有已确认素材可以进入素材包，也才可以被章节生成引用。

### 2.4 大纲

- 宿主按文稿类型加载模板（`config/writing-templates.v1.json`），组装包含需求、模板骨架、已确认素材包、知识编号的提示词。
- 模型只输出固定 JSON：标题、写作目的、核心观点、章节（编号、标题、小节、重点、素材/知识编号、预计字数）。
- 用户可在编辑器逐字段修改。确认后写入 `outline.md` 并生成版本快照，任务进入「写作中」。
- 支持部分重写：保留前 N-1 章，只从第 N 章起重生成，返回后仍需再次确认。

### 2.5 正文

- 章节生成提示词包含任务信息、本章大纲（标题/重点/预计字数/上下章摘要）、本章素材、知识编号、四分法要求与禁止清单。
- 模型输出固定 JSON：章节号、正文、引用、四分法标注。确认时校验引用来源必须来自本章素材/知识，正文不能只是引用拼接。
- 确认后写入 `正文.md`，生成快照。正文按大纲顺序组合。
- 修订：可选择整章或第 n 段，选择指令类型（精简、扩写、改语气等）并可补充说明。修订结果仍是 AI 建议，确认后才应用。
- 章节素材映射可在右栏调整：上半是本章素材（可移出），下半是整体素材库（可加入）。映射写入大纲快照，并用「素材继承：任务/本章」标记是否沿用任务素材包。

### 2.6 核验

- 确定性核验先行：时间、数字、机构名、人员职务、工作事项、完成情况、工作成果等，与素材来源原文和知识引用做规范化匹配。
- 结论包括：有直接来源、有间接来源、来源冲突、来源过期、无法找到来源、属于分析判断、属于工作计划、表达概括等。
- 核验记录逐条追加到 `factcheck.jsonl`。处理状态只能由用户逐条改变：接受、修改、删除来源项。
- AI 的四分法标注可作为核验输入，但标注本身不直接落盘为结论。

### 2.7 定稿、导出、归档

- 定稿与导出：Word 公文、PDF 阅读版、Markdown、公众号 HTML。导出结果写用户指定目录或默认导出目录，并追加 manifest 导出回执。DOCX/PDF/HTML 不进入知识库。
- 归档：只归档 Markdown 干净版到知识库「报告」目录。归档前生成清单，用户确认后才写知识库。
- 已定稿才允许归档。归档后任务进入「已归档」。

## 3. 状态机

状态值：

| 状态 | 含义 |
| --- | --- |
| 需求待整理 | 任务已创建，需求尚未确认 |
| 素材收集中 | 可检索、收集、采纳素材 |
| 大纲待确认 | 大纲草稿可编辑 |
| 写作中 | 大纲已确认，逐章写正文 |
| 待核验 | 正文写完，等待事实核验 |
| 待审核 | 核验完成，等待人工审阅（当前 UI 未提供进入入口） |
| 已定稿 | 可导出、归档 |
| 已归档 | 已归档成果 |
| 已取消 | 任务取消 |

允许的迁移（`writing_store::is_allowed_transition`）：

```
需求待整理 → 素材收集中
素材收集中 → 大纲待确认
大纲待确认 → 写作中（需已确认大纲）
写作中 → 待核验
待核验 → 待审核
待核验 → 写作中
待审核 → 已定稿
待审核 → 写作中
已定稿 → 已归档

回退边（0.2.67 起）：
大纲待确认 → 素材收集中
写作中 → 大纲待确认
写作中 → 素材收集中
待核验 → 大纲待确认
待核验 → 素材收集中
```

任何状态都可以取消（已归档、已取消除外）。每次迁移写一条追加状态记录：时间、动作、原因。拒绝迁移同样记录，不静默失败。

## 4. 存储文档与格式

工作根默认 `~/OmniDesk/work`（可配置）。

| 路径 | 内容 |
| --- | --- |
| `写作/<writing_id>.md` | 写作任务：frontmatter + 「## 状态记录」追加段 |
| `写作/<writing_id>/outline.md` | 已确认大纲 |
| `写作/<writing_id>/正文.md` | 已确认章节正文 |
| `写作/<writing_id>/manifest.json` | 当前版本、版本列表、导出回执 |
| `写作/<writing_id>/versions/v<n>_<label>.md` | 历史快照 |
| `写作/<writing_id>/citations.jsonl` | 段落引用，追加式 |
| `写作/<writing_id>/factcheck.jsonl` | 事实核验记录，追加式 |
| `素材篮/<material_id>.md` | 素材实体 |
| `素材篮/.candidates/` | 记录提取的待审候选 |
| `.trash/素材篮/` | 移出素材库后的可恢复文件 |
| 外部知识库目录 | 独立配置的知识库 |

### 4.1 任务文件示例

```yaml
---
schema: omnidesk.writing.v1
writing_id: w-合成-001
title: 合成调研报告
document_type: 调研报告
writing_purpose: 汇报试点进展
audience: 合成受众
writing_period: 2026-11
topic: 基层治理试点
requirements: 只写已确认事实
  
expected_length: 1800 字
writing_style: 简洁务实
selected_material_ids:
  - m-合成-001
selected_knowledge_ids:
  - 规范/合成条目.md
document_id: null
status: 写作中
created_at: 2026-11-28T00:00:00Z
updated_at: 2026-11-28T00:00:00Z
---

## 状态记录

- 2026-11-28T00:00:00Z | 创建 |
- 2026-11-28T00:10:00Z | 迁移：需求待整理 → 素材收集中 | 用户确认写作需求
```

> 示例为合成数据，不代表真实材料。

### 4.2 大纲格式

```markdown
# 合成标题

写作目的：合成目的

## 核心观点
- 合成观点一

## 1. 合成章节
写作重点：合成重点
预计字数：800
小节：
- 合成小节
素材编号：
- m-合成-001
知识编号：
- （无）
素材继承：本章
```

`素材继承：任务` 表示本章沿用任务素材包。`本章` 表示只用本章列出的素材编号（可为空）。旧大纲没有该行时按「任务」解析。

### 4.3 正文格式

```markdown
# 合成标题

## 1. 合成章节

正文段落一。

正文段落二。
```

正文按 `## <章节号>. <标题>` 分节。段落以空行分隔，兼容 CRLF。

### 4.4 manifest 与版本

`manifest.json` 关键字段：`schema`（omnidesk.document_manifest.v1）、`writing_id`、`current_version`、`versions[]`（version、at、source=user|ai、scope=outline|section|full、note、content_sha256）、`export_receipts[]`（format、at、path）、`updated_at`。快照内容读取时校验 SHA-256。

### 4.5 引用与核验记录

`citations.jsonl` 每行：`record_id`、`section_no`、`paragraph_no`、`source_kind`（material|knowledge）、`source_id`、`quote`、`linked_at`。

`factcheck.jsonl` 每行：`record_id`、`section_no`、`paragraph_no`、`check_object`、`conclusion`、`basis[]`（source_kind、source_id、quote）、`fact_text`、`resolution`（未处理/已接受/已修改/已删除来源项）、`checked_at`。

### 4.6 素材实体

`素材篮/<id>.md`：schema `omnidesk.material.v1`，字段包括 material_id、title、content、material_type（十类白名单）、source_type（work_record/task/project/knowledge/user）、source_id、source_quote、source_location、关联任务/项目/知识、event_date、confidence、review_status、confirmation_status、tags。

审核状态五态，只有「已确认」能进入素材包和被章节生成引用。素材指纹为 `sha256(source_id + 归一化 source_quote)`，同指纹拒绝重复创建。

## 5. 提示词与校验

| 环节 | 宿主提示词/校验位置 |
| --- | --- |
| 需求解析 | `engine/omnidesk_engine/writing_extract.py` 组装提示词。`desktop/src-tauri/src/writing_parse.rs` 校验 |
| 大纲 | `writing_outline.rs`：模板、已确认素材、局部重写指令、JSON 契约 |
| 章节生成 | `writing_section.rs`：本章大纲、上下章摘要、本章素材、知识编号、四分法、禁止清单 |
| 章节修订 | `writing_section.rs`：整章/第 n 段、修改类型、补充说明。段落按空行分段，界面显示段落原文预览 |
| 审阅 | `writing_review.rs` 提供后端提示词与应用命令。当前写作台没有接入入口 |
| 核验 | `fact_check.rs` 确定性匹配 + 标注补充。不调用模型 |

模型输出统一是 JSON。宿主先解析、再按字段/长度/白名单校验，失败不落盘。提示词中的素材正文上限为每条约 2000 字，引用原文 300 字，整章素材数量受任务素材包上限约束。

## 6. 安全与治理

- 所有用户文本（需求、标题、正文、引用、说明、检索词、素材标题/正文/来源）在写盘或外发前过 `gate_user_text`：红线扫描 + 隐私掩码。拒绝信息只报命中标签与次数，不回显原文。
- 外部网页抓取只允许公网 http/https，逐跳校验地址并钉住解析结果，拒绝带用户名/密码的 URL。有大小与超时上限。
- AI 没有写审核状态、素材包、大纲确认或任务状态的通道。状态迁移只来自用户按钮或用户确认。
- 知识库写入只走归档/知识回流，先进入 raw 收件或审核队列，不直接发布。
- 公开仓库不存放用户真实材料、案件线索或凭证。

## 7. 引用文件清单

### 前端

- `desktop/src/shell/ScenePage.tsx`（场景路由）
- `desktop/src/shell/WritingStudio.tsx`（写作对话与带入入口）
- `desktop/src/shell/WritingDesk.tsx`
- `desktop/src/shell/WritingWorkbench.tsx`
- `desktop/src/shell/WritingCollectPanel.tsx`
- `desktop/src/shell/WritingOutlineEditor.tsx`
- `desktop/src/shell/WritingSectionEditor.tsx`
- `desktop/src/shell/WritingMaterialBasket.tsx`
- `desktop/src/shell/WritingFactCheckPanel.tsx`
- `desktop/src/shell/WritingVersionPanel.tsx`
- `desktop/src/shell/WritingArchivePanel.tsx`
- `desktop/src/types.ts`、`desktop/src/api.ts`、`desktop/src/theme.css`

### 宿主（Rust）

- `desktop/src-tauri/src/writing_store.rs`（任务、状态机、frontmatter）
- `desktop/src-tauri/src/writing_parse.rs`（需求解析与校验）
- `desktop/src-tauri/src/writing_collect.rs`（素材/知识候选、采纳/移出）
- `desktop/src-tauri/src/writing_websearch.rs`（联网检索、正文抽取、直连回退）
- `desktop/src-tauri/src/writing_outline.rs`（大纲、模板、局部重写、章节素材映射）
- `desktop/src-tauri/src/writing_section.rs`（章节生成/修订/确认、段落与素材）
- `desktop/src-tauri/src/writing_review.rs`（审阅提示词/问题应用）
- `desktop/src-tauri/src/fact_check.rs`（确定性核验）
- `desktop/src-tauri/src/writing_records.rs`（citations/factcheck JSONL）
- `desktop/src-tauri/src/document_store.rs`（正文/大纲/版本/manifest）
- `desktop/src-tauri/src/material_store.rs`（素材实体、审核、回收）
- `desktop/src-tauri/src/export_engine.rs`（Word/PDF/Markdown/HTML 导出）
- `desktop/src-tauri/src/vault_archive.rs`（归档）
- `desktop/src-tauri/src/lib.rs`（命令注册与门禁）

### 引擎与技能

- `engine/omnidesk_engine/writing_extract.py`
- `skills/material-writing/SKILL.md`
- `skills/anysearch/SKILL.md`
- `samples/workflows/writing-templates.v1.json`
- `config/writing-templates.v1.json`（运行时外部可编辑副本）
- `config/writing-export-styles/`（导出样式包）

### 验证

- `tests/verification/desktop/verify_writing_094.py`
- `verify_writing_ui_610.py`
- `verify_writing_review_612.py`
- `verify_writing_store_601.py`
- `verify_writing_editor_611.py`
- `verify_writing_export_613.py`
- `verify_writing_archive_614.py`
- `verify_hardening_2043.py`（命令基线）
- `verify_security_phase3.py`、`verify_security_phase4.py`

### 当前验证基线（2026-11-28）

- `cargo test --lib`：1385 passed，0 failed，1 ignored。
- `npx tsc --noEmit`：0。`npm run test`：150 passed。`npm run build`：0。
- `verify_writing_094`：82/82。`verify_writing_ui_610`：26/26。`verify_writing_review_612`：28/28。`verify_hardening_2043`：77/77。
- `verify_security_phase3`：25/25。`verify_security_phase4`：31/35（4 项既有失败，见下条）。

## 8. 已知限制与风险（需要外部审阅）

1. **待核验→待审核在 UI 上没有入口**。后端状态表允许，但写作台只提供事实核验面板，没有「提交审阅」按钮。审阅命令 `writing_review` 也没有接入写作台。当前流程在待核验后无法通过界面进入待审核→定稿。
2. **简报只读**。步骤「需求」打开文档简报，但没有单独的简报编辑命令，用户只能在创建任务前或重新创建时改需求。
3. **后续步骤不可点**。为防跳过确认，流程步骤只能点当前或已走过的步骤。用户想直接跳到后面的步骤时会被禁用。
4. **素材正文进提示词的上限约 2000 字/条**。长政策原文虽然存了全文，但生成大纲/章节时只带前 2000 字。关键内容在后面的材料需要人工裁剪或在素材库拆条。
5. **联网抽取覆盖率有限**。AnySearch extract + 直连回退能覆盖多数静态文字页，但图片版、需要登录、强反爬或纯 JS 渲染页面仍会失败。失败时只能存摘要。
6. **局部重写依赖模型遵循「只输出第 N 章起」**。界面会过滤与重新编号，但模型若输出结构异常，仍可能出现章节编号/内容不匹配，需要人工核对。
7. **素材移出是级联改写**。移出素材会同时改写引用它的任务素材包和已确认大纲映射。素材文件可从回收目录恢复，但引用不会自动恢复。
8. **版本与引用记录是两套追加数据**。回退状态、重写大纲或删除素材不会自动回滚 citations/factcheck。旧记录可能指向已变化或已删除的来源。
9. **验证脚本的既有失败**。`verify_security_phase4.py` 当前 31/35：章节闸门、审阅闸门、导出回执、日志检查 4 项在干净工作树也失败，属既有债务，不是本轮改动引入。
10. **收集面板未显式打开待审核候选与知识检索**。`writingCollectMaterials` 默认只查已确认素材，并且没有传 `include_pending` 与 `knowledge_hints`；待审核素材和知识库候选在当前面板不会出现，只能通过素材库审核后重新检索。
11. **真实窗口与 Windows 未系统验证**。本轮多数验证是源码断言、单测和静态预览。真实 Tauri 窗口点击流、缩放与 Windows 字体渲染仍需实机检查。

## 9. 近期变更时间线（供审阅参考）

- 0.2.61：补齐需求确认、素材收集面板与「带入写作」入口。
- 0.2.62：需求 JSON 容错、失败兜底草稿、创建后直达素材收集。
- 0.2.63：写作台改为六步流程 + 下一步面板，字号整体上调。
- 0.2.64：素材收集接入 AnySearch 联网检索与收藏落盘。
- 0.2.65：移除 dsh-cost-meter 与配套插件推荐。
- 0.2.66：检索结果读取全文并一次性存入采纳。
- 0.2.67：正文抽取直连回退、状态回退、步骤收进标题行、单列纸面。
- 0.2.68：大纲局部重写、章节素材增减、段落预览、素材移出级联清理。

## 10. 请审阅者重点回答的问题

1. 状态机是否合理？回退边是否应该更细（例如待审核退回大纲/素材、已定稿只读）？如何避免「待核验无法进入待审核」的断点？
2. 素材生命周期是否应把「用户选中的联网结果」自动确认并采纳，还是保留待审核？删除素材时的级联清理是否应该改为「停用/隐藏」？
3. 大纲局部重写的合并策略（保留前 N-1 章、模型只输出后续章节）是否可靠？是否需要改成「用户锁定章节 + 宿主分块重写」？
4. 章节素材映射引入 `inherit_materials` 标记是否过度设计？是否有更简单的数据模型（例如始终显式快照任务素材到章节）？
5. 素材正文进入提示词只截前 2000 字是否影响写作准确性？应否改为按章节相关性截取、分段摘要或向量检索？
6. 当前首页对话与写作页的衔接是否足够？对话内容是否应自动落成素材（对话纪要），还是只作为需求来源？
7. 核验/审阅/定稿的职责边界是否清晰？确定性核验、AI 审阅、人工定稿应如何分工？
8. 安全与可用性的平衡：检索词外发、网页抓取、自动确认素材，是否存在需要更严格用户确认的环节？
