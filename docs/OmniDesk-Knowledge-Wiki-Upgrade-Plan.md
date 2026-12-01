# OmniDesk Knowledge Wiki 升级专项规划（P0 审计与分阶段 Plan）

> 状态：规划草案，等待人工审核。本文档只做审计与规划，不包含任何代码改动。
> 日期：2026-12-01 · 基线：0.2.74（HEAD f04cce360d，工作树干净）
> 参考项目：anthropics/claude-quickstarts/managed-agents/knowledge-wiki（已读取其 skill.md、README.md、prompts/* 与 build_manifest.py，未运行其 notebook）
> 证据等级约定：`static` = 源码/文档事实；`script` = 脚本运行；`model` = 真实模型输出；`unverified` = 未验证。

---

## 一、审计方法与证据边界

- 只读静态审计：源码定向检索（desktop/src-tauri/src/knowledge_*、vault_*、consolidation.rs、desktop/src/shell/Knowledge*、engine/omnidesk_engine/knowledge_ingest.py、skills/knowledge-*、docs/decisions.md、PLANS.md、STATUS.md、知识库总规划基线）。
- 参考项目走 GitHub API + raw 文件读取，逐文件阅读后提炼可借鉴机制；未运行、未引入其任何依赖。
- 未读取真实知识库用户数据（~/OmniDesk/库）；未运行真实模型；未逐一核对当前 Tauri 命令总数基线（STATUS.md 记录 311+，以实施时实测为准）。
- 本报告结论默认证据等级 static；特别标注除外。

## 二、现状架构图（static）

~~~
  仓库 knowledge/（资料源）      scripts/ingest-documents.py（批量导入+manifest.json）
          |                              |
          v                              v
  Vault 根（默认 ~/OmniDesk/库，settings.rs knowledge_vault_root 可配置）
  ├── inbox/                    待整理材料（含写作范例回流 inbox/写作范例/）
  ├── raw/                      原始资料（sha256 准入、同名换名、只读保护）
  ├── 知识库/概念/ 方法/ 原文/    AI 知识卡（≤420 字硬限）+ 归档原文
  ├── 知识库/索引.md             一行一卡人读索引（知识检索第一跳）
  ├── governance/*.jsonl         原始准入 / 审核裁决 / 准入规则 三类治理记录
  └── work/（库外）              工作记录/任务/素材/写作（D-061/D-067：不进知识检索）

  Rust 宿主（desktop/src-tauri/src/）
  ├── knowledge_vault.rs        扫描/读取/边界校验/同步 staging 卡
  ├── knowledge_ingest.rs       准入 raw → 选材 → 脱敏（engine DataMasker）
  │                             → DSH 模型产卡 JSON → 校验 → 审核队列
  ├── knowledge_review.rs       待审核批（stage/list/decide）→ decide 落库
  ├── vault_write.rs            原子写 + expected_sha256 乐观并发 + 冲突拒写
  ├── vault_index.rs            LinkIndex：[[双链]]/别名/标题/块锚点/orphan/歧义
  ├── vault_search.rs           词法检索（keyword/tags/properties）
  ├── knowledge_link(.store).rs 记录/任务 ↔ 知识 关联候选→确认
  ├── knowledge_quality.rs      过期检测 + 索引行统计
  ├── knowledge_governance.rs   治理 JSONL 追加
  └── consolidation.rs          每日整理搭车（对话摘要，非知识整合）

  前端（desktop/src/shell/）
  └── KnowledgeVaultPage 三页签：知识驾驶舱 / 知识审核 / 知识资产
      + GraphView（图谱）+ StagingInbox（暂存卡审核）+ LinkPanel + IngestPanel

  模型链路：UI → Tauri command → engine 适配层（ACP/WebAPI）→ DSH Runtime
  检索链路：对话意图词表（knowledgeRetrieval.ts）→ vault_search → 命中卡注入
           （≤2 张 / ≤3000 字，词表命中或 @知识库 才触发，D-082：不建向量）
~~~

## 三、已有能力清单（static，禁止重建）

| 能力 | 位置 | 现状 | 本次处置 |
| --- | --- | --- | --- |
| 本地 Markdown 存储 | vault 根 + knowledge_vault.rs | 可用，边界校验/原子写/外部变更保护 | 保留，扩展 Wiki 页类型 |
| Source 原始资料 | raw/ + inbox/ + knowledge_ingest.rs | 准入有 sha256/换名/治理记录；raw 只读 | 保留，补 Source ID 与元数据规范（Plan 1） |
| AI 导入与知识整理 | knowledge_ingest.rs + engine/knowledge_ingest.py + DSH | 全链路可用（脱敏→产卡→校验→审核→落库） | 保留链路，升级提取目标（Plan 2） |
| 知识卡片 | 知识库/概念|方法 + 索引.md | 一卡一概念 ≤420 字，sources 字段 | 保留卡片，升级为多类型 Wiki 页（Plan 3） |
| 双链与反链 | vault_index.rs LinkIndex | [[..]]/别名/标题锚/块锚/orphan/歧义 | 直接复用 |
| 知识图谱 | KnowledgeGraphView + knowledgeGraph(.Layout).ts | 边=链接事实，标签/孤立筛选 | 直接复用 |
| 检索 | vault_search.rs + knowledgeRetrieval.ts + knowledge-search Skill | 词法两跳，意图词表触发，反幻觉口径 | 保留，升级三档深度（Plan 6） |
| 审核/治理 | knowledge_review.rs + knowledge_governance.rs + 审核页 | 整批卡审核、三类治理 JSONL | 保留，扩展审核对象到整合操作（Plan 5） |
| 质量检查 | knowledge_quality.rs + 索引 issue + 冲突检测 | 过期/孤立/重复文件名/断链 | 保留，扩展审计维度（Plan 7） |
| 任务/Runtime/模型路由 | engine 适配层 + task_store + model_routes + 场景绑定 | 九态、事件、恢复、路由配置、knowledge 绑定键 | 直接复用 |
| 写入闸门 | vault_write + pending_writes + 场景 gate | AI 无直写通道，staging 三入口 | 直接复用，单写入器在此之上（Plan 4） |
| 每日整理 | consolidation.rs + consolidationFlow.ts | 对话摘要级，状态机成熟 | 仅借鉴状态机模式，不改其职责 |

## 四、现有数据模型（static）

- VaultFile/VaultNote/VaultScan：相对路径、sha256、bytes、modified、kind(note/attachment)。扫描即事实。
- IngestCard：relative_path、title、content（含 frontmatter tags/sources/date）、sources[]（必须指向真实 inbox/raw 文件）。知识单元只有卡片一种形态。
- AdmittedRawFile：original_name、relative_path、sha256、bytes、renamed。Source 身份 = 路径 + sha256，无独立 Source ID、无元数据规范、卡片只存路径字符串。
- ReviewRecord/ReviewItem：整批卡队列（result_text、status、cards、source_paths、parse_error）。
- GovernanceRecord：at、action、subject、sha256、note（JSONL 追加）。
- LinkIndex：IndexNote（tags/别名/出链入链/orphan）+ IndexLink（kind/target/anchor/status/字节区间）+ fingerprint。内存可重建。
- QualityReport：expiry_days 阈值过期项 + 索引行数 + raw 治理记录数。
- 缺：知识类型、字段级原文定位、版本历史、Diff、整合操作记录、实体/主题页。

## 五、能力缺陷（对照升级目标）

1. 知识单元单一：只有概念/方法两种卡，无 Fact/Concept/Opinion/Method/Case/Experience/Evidence/Risk/Question/Trend 类型，无证据状态与可信度字段。
2. Source 关系弱：卡片 sources 只是一个路径字符串，无 Source ID、无字段级原文位置（页/章节/行）、无重复与版本识别（知识卡无内容指纹；同名换名是唯一去重）。
3. 无增量整合：整理流程是「一个文档 → 一批新卡」，不与新资料对比已有知识；无补充/更新/冲突/过时识别；落库后同主题知识靠文件名冲突检测近似防重。
4. 无版本与回滚：卡片落库即终态，governance 只记 sha256 摘要，改错无法恢复。
5. 检索单层：词法命中即注入，无 Wiki→相关 Wiki→Source 回溯链路，无按问题复杂度分档。
6. Skill 覆盖窄：仅 knowledge-search（检索+写卡）与 knowledge-agent（整理），无整合/组织/审计能力。
7. 索引双轨：人读索引.md 与程序 LinkIndex 各自维护，结构升级需两处同步（现状已有同步纪律，保留但需扩展）。
8. 整合类任务无界面：审核页只认「整批卡」，未来「待审核的 Wiki 更新操作」需要审核对象扩展。

## 六、复用 / 升级 / 新增清单

- 直接复用（不改）：vault_index、vault_search、vault_write、knowledge_link(store)、knowledge_governance、knowledge_review 框架、KnowledgeGraphView、engine 适配层、脱敏器、场景绑定与模型路由。
- 原地升级（改内部不改契约）：knowledge_ingest.rs（Source 元数据、指纹）、knowledge-review 队列对象（卡批 → 卡批 + 更新操作）、knowledge_quality.rs（审计维度）、knowledge-search/knowledge-agent Skill、KnowledgeVaultPage 三页签。
- 新增（最小面）：source_registry（治理 JSONL 新类型）、原子知识暂存 schema、wiki 页模板与类型常量、wiki_writer.rs（单写入器+版本+Diff+回滚）、consolidation 编排（宿主确定性状态机）、knowledge_query 三档命令、评测集 fixtures。
- 明确不建：向量库/图数据库/第二正文库、常驻整合 Agent、分布式任务系统、云端依赖、通用 workflow 平台（沿用 D-076~D-082、知识库总规划基线的决策）。

## 七、Claude knowledge-wiki 参考项目：借鉴与取舍

已读其 skill.md、README.md、prompts/lead_system.md、organizer_system.md、analyzer_system.md、build_manifest.py（static）。

借鉴（机制级）：

1. 四段流水线：extractor（分批并行读原文）→ resolver（补 extractor 报告的缺口）→ analyzer（对照原文核验并合并进 wiki）→ organizer（独占收尾：合并重复页、改名、维护 _index.md 与使用说明）。OmniDesk 映射为 extract → consolidate（含缺口补查）→ organize，lead 角色由宿主确定性编排承担，不设模型指挥官。
2. 冲突保持纪律：不可两立的陈述并列为 CONFLICT 标记（双方来源+日期），不猜对错；过时值用「was X until <date>，per <source>」保留历史；AI 推断（尤其「检索无结果」类推断）不得推翻用户已确认的记录。
3. MOVED TO 存根与全局索引一行一页；SKILL.md 说明「wiki 可能滞后，关键事实用前回源复核」。
4. 失败策略：整批提取失败则终止本轮（避免半套 wiki 冒充完整），单条失败记录后继续；预算上限前置。
5. 反面教训：参考项目允许多 agent 并发直写共享页，自报约 5% 行内容丢失——印证单写入器为硬要求（本项目原则 11）。

取舍（不照搬）：

- 其 wiki 存于云端 memory store；OmniDesk 保持本地 Markdown（原则 1）。
- 其 lead agent 由模型动态写 workflow；OmniDesk 用宿主 Rust 确定性状态机 + 现有 Engine 提交，模型只做提取/整合/组织三个调用点，符合「不建通用平台」。
- 其按语料一次性建 wiki；OmniDesk 以增量整合为主、批量建库为初次迁移路径。

## 八、目标架构图

~~~
  用户/外部资料
      │ 导入（Plan 1）
      v
  Source 层  raw/ + inbox/（只读事实） + source_registry.jsonl
             source_id = sha256 前 12 位；元数据：原名/格式/来源/批次/状态
      │ Plan 2 提取（Eco 模型，分批）
      v
  原子知识   staging/kb-extract/<batch>.json（omnidesk.atom.v1）
             10 类知识 + source_id + 字段级 locator + 证据状态
      │ Plan 5 整合（宿主编排 + 整合模型）
      v
  Wiki 层    知识库/主题|实体|方法|案例|问题/*.md（omnidesk.wiki.v1）
             现有概念/方法卡向后兼容；整合跨 Source、保留冲突与历史
      │ Plan 4 单写入器（唯一写通道）
      v
  Governance 知识库/.history/<page>/<ts>-<sha8>.md + history.jsonl
             版本快照 + Diff + 审核决策 + 整合日志；支持回滚
      │
      v
  Index 层   LinkIndex（复用） + 索引.md（复用，加 Wiki 区） + 来源索引

  检索（Plan 6）：快速=词法+索引行 · 关联=Wiki+实体邻接 · 深度=Wiki→Source 回溯
  页面（Plan 8）：现有三页签升级为知识运营中心，不新增页面
~~~

## 九、数据模型与 Markdown 结构规范（目标态）

### 9.1 Source 注册（Plan 1 产物）

治理 JSONL 新类型 source_registry，一行一 Source：

~~~json
{"at":"2026-12-01T10:00:00+08:00","action":"admit","source_id":"src-ab12cdef3456",
 "path":"raw/xx.pdf","original_name":"xx.pdf","sha256":"ab12...","bytes":1048576,
 "kind":"pdf","origin":"","batch_id":"b-20261201-01","status":"admitted"}
~~~

- source_id 稳定不随文件改名变化；卡片/Wiki 引用 source_id，来源索引负责 id→路径解析。
- 重复识别：同 sha256 拒绝/提示；不同版本：同原名不同哈希识别为版本对，登记替换关系。
- 内容指纹（Plan 2 用）：归一化文本 sha256（照 D-081 素材指纹先例）。

### 9.2 原子知识（Plan 2 产物，暂存 JSON 不落知识库）

~~~json
{"id":"atom-<batch>-01","type":"fact","title":"一类单位专项检查频次",
 "content":"……","source_id":"src-ab12cdef3456","locator":"第三章 第12条",
 "topics":["专项检查"],"entities":[],"evidence":"source","created_at":"..."}
~~~

- type ∈ fact/concept/opinion/method/case/experience/evidence/risk/question/trend。
- evidence ∈ source（原文事实）/ stated（作者观点）/ inferred（AI 推断，必须标注）/ user（用户判断）。沿用现有「待核实」口径并结构化。

### 9.3 Wiki 页（Plan 3 产物；文件脱离 OmniDesk 后仍可读）

~~~
---
schema: omnidesk.wiki.v1
type: topic          # topic/entity/method/case/question
title: 专项检查
tags: [监督, 专项检查]
updated: 2026-12-01
sources: [src-ab12cdef3456, src-9876fedc]
---

一句话定义。

## 要点
- 一类单位每季度不少于一次。[src-ab12cdef3456 §第三章第12条]

## 不同观点
- CONFLICT：src-a（2025-03）说……；src-b（2026-08）说……（并列，不裁决）

## 历史
- was「每半年一次」until 2026-08，per src-9876fedc

## 待研究
- q-20261201-01：……（知识缺口，标记 evidence=inferred）

## 相关
- [[专项检查的程序要求]]

## 来源
- src-ab12cdef3456 = raw/xx.pdf（2025-03，公开法规）
~~~

- 现有概念/方法卡视为 type=concept/method 的 Wiki 页，frontmatter 不强制迁移；新字段缺失时按默认值处理（兼容存量）。
- 卡片 ≤420 字硬限继续约束「单卡」；主题页允许长文但设分节上限，超限触发拆页（organize 职责）。

### 9.4 版本与回滚（Plan 4 产物）

- 写入前快照旧文件到 知识库/.history/<相对路径>/<ts>-<旧sha8>.md，history.jsonl 记 ts/旧新 sha/来源任务 id/操作类型/Diff 摘要。
- Diff 复用 writing_diff.rs section_diffs（按节对比）。
- 回滚 = 原子写回历史版本 + 追加 rollback 记录（形成新版本，不抹历史）。

### 9.5 整合计划（Plan 5 产物，宿主落盘 JSON）

~~~json
{"schema":"omnidesk.kplan.v1","batch_id":"...","atoms":[...],
 "operations":[{"op":"append","target":"知识库/主题/专项检查.md","risk":"normal",
   "content_ref":"atom-...","reason":"补充新条款"},{"op":"conflict","risk":"critical",...}]}
~~~

- risk 分级：low（纯新增引用/索引行）自动；normal（追加/小改）自动 + 版本 + Diff；critical（事实改写、冲突标注、删除、拆分合并、结构变更）进 knowledge_review 待人工确认。
- 原始 Source 永不被整合覆盖：宿主写入路径白名单继续排除 raw/ 与 inbox/（现状已强制，保留）。

## 十、Skill 设计与调用关系（规划态）

| Skill | 处置 | 执行者 | 输入 → 输出 |
| --- | --- | --- | --- |
| knowledge-search | 保留升级 | 模型（检索时） | 问题 → 命中 Wiki/卡 + 引用（读索引→加载 1-2 页，回源用 sources） |
| knowledge-agent | 保留改造 | 模型（提取时） | 脱敏材料 + 指令 → 原子知识 JSON（替代直接产卡） |
| knowledge-extract | 新增（从 agent 拆出独立） | Eco 并行子 Agent | 批材料 → atom JSON；失败按批重试一次，再败记录继续 |
| knowledge-consolidate | 新增 | 整合模型（单实例） | atoms + 相关 Wiki 现文 → 更新计划 kplan JSON；只产计划不写文件 |
| knowledge-organize | 新增（低频） | 较强模型（独占） | 全库索引 + 结构问题 → 结构变更操作（拆分/合并/改名/索引维护），进审核 |
| knowledge-audit | 内部步骤（宿主+检查模型按需） | 宿主为主 | 质量检查清单 → 问题列表（Plan 7），不单独设用户 Skill |
| knowledge-resolve | 不独立设 | — | 缺口补查合并进 consolidate 流程内步骤 |
| knowledge-query / knowledge-research | 合并为 knowledge-query 三档 | 模型 | 问题 + 档位 → 回答/研究报告 + 引用 + 缺口说明（Plan 6） |

- 模型分级：提取/检索/审计走低成本模型（Eco 先行原则）；整合与组织按需路由到高能力模型（consolidation_config 已有 provider/model 配置位，沿用其模式）；路由全部走现有 model_routes + 场景绑定，不改 runtime。
- 依赖链：extract 依赖 ingest（Plan 1）；consolidate 依赖 extract + Wiki 规范（Plan 3）+ writer（Plan 4）；query 依赖 consolidate 产出的 Wiki；audit 依赖全部。organize 独占运行，错开其它知识任务。

## 十一、评测体系（Plan 3 建立，Plan 6 前后对比）

- 测试集：tests/evaluation/knowledge-qa/ 下 20-30 个固定问题，覆盖事实查询、概念查询、跨文档综合、多主题关联、观点比较、数据核实、来源追溯、知识冲突、知识缺口、深度研究十类。初始构成：70% 合成问题 + 30% 真实脱敏场景问题（用户裁决，2026-12-01），随实际使用逐步提高真实场景占比，以真实知识使用质量为最终导向。合成部分沿用既有反记忆设计：关键事实用模型不可能凭记忆命中的虚构数值，A 检索轨迹 / B 逐字引用双命题判定，复用 OmniDesk-Knowledge-Retrieval-Acceptance-Spec 契约。
- 评分维度：准确性、完整性、来源可靠性、关联能力、冲突处理、拒绝幻觉、检索效率（命中次数/token）。
- 执行：headless 调用 + 事件流解析判定（现有验收方案已定义），升级前后同集对比出报告。

---

## 十二、分阶段实施 Plan

每个 Plan 的通用约束：不改 runtime/；不动现有用户数据；每步过 gate_user_text；合成数据验证；命令基线逐项比对；完成后出报告回 GLM 审核。

### Plan 1：Source Intelligence 资料标准化

- 目标：每个 Source 有稳定 ID 与元数据；重复/版本可识别；解析完整性可验证。
- 现状：准入有 sha256 与治理记录，无 ID 规范与版本对识别；解析只做文本提取（pypdf/docx/vendor），无逐文档完整性标记。
- 修改范围：knowledge_ingest.rs（准入流程扩展）、knowledge_governance.rs（新记录类型 source_registry）、vault 索引「原始资料」小节同步、RawAdmitReport 字段扩展、knowledge_ingest.py 仅在需要时补解析校验输出。
- 不修改：raw/ 文件本体、既有 manifest.json、scripts/ingest-documents.py 的既有行为。
- 步骤：
  1. 定义 source_registry schema 与 source_id 生成（sha256 前 12 位，冲突时全 16 位）。输入：现有 GovernanceRecord 结构。输出：schema 常量 + 单测。验收：追加/读回/未知类型拒绝。
  2. admit 流程接入：准入时写 source_registry，重复 sha256 拒绝并返回已有 source_id；同名不同哈希登记版本对（replaces 字段）。输入：现有 admit_raw_files_with_policy。输出：升级后报告。验收：合成夹具覆盖新文件/重复/版本对/换名四路。
  3. 解析完整性：Markdown/文本类逐文档记录提取字符数与空文档标记；PDF/DOCX 保留现有提取，失败入解析失败列表（不中断批次）。输出：报告字段 extracted_chars/parse_failed。验收：合成空文档与损坏文件用例。
  4. 索引与治理联动：原始资料小节行含 source_id；governance 记录补 source_id。验收：verify 脚本断言索引行、registry、治理记录三者一致。
- 回归：既有 knowledge_ingest 单测 + verify_knowledge_* 全量；cargo test --lib。回滚：新增字段全部 serde default，回滚代码即回落旧报告结构，registry JSONL 是追加日志无需清理。
- 风险：旧库无 registry → 首次扫描按需补建（从既有治理记录推导），失败则如实标 partial，不阻塞读取。

### Plan 2：Knowledge Extraction 知识提取升级

- 目标：整理材料产出原子知识（10 类 + 证据状态 + 字段级定位），替代「直接产最终卡」。
- 现状：knowledge-agent Skill + engine/knowledge_ingest.py 产 ≤420 字卡片；sources 只是路径。
- 修改范围：skills/knowledge-agent 或新增 skills/knowledge-extract（含 atom schema 指令）、engine/knowledge_ingest.py 的 JSON_OUTPUT_SPEC 与校验、knowledge_ingest.rs 的 ValidatedCard 校验扩展（atom 校验）、staging 目录 staging/kb-extract/。
- 不修改：脱敏管线、DSH 调用、审核落库链路（Plan 2 只改「模型产出物形态」与校验，落库仍走 Plan 3 后的 Wiki 规范）。
- 步骤：
  1. 定 atom schema（§9.2）与校验规则（type/evidence 白名单、locator 必填、source_id 必须来自本批 registry）。输入：Plan 1 registry。输出：Rust 校验器 + 单测。
  2. 重写提取提示词：分批输入材料 + 现有主题索引摘要 → 输出 atom 数组；事实/观点/推断三分强制标注；缺出处写 source_missing。输入：现有 assemble_ingest_prompt。验收：合成材料产出的 JSON 全部过校验；提示注入样例（材料内藏指令）不被执行。
  3. 分批并行：大批材料按章节/字数切批，批间独立提交（复用现有任务提交机制），失败批重试一次后记录继续；全部批失败则整批终止并报告（借鉴参考项目策略）。
  4. 暂存与幂等：atom JSON 落 staging/kb-extract/<batch>.json；同批重复执行按 batch_id + 内容指纹跳过已完成部分。
- 验收标准：合成夹具端到端产出合法 atom；evidence=inferred 条目 100% 带标注；同一材料重跑产出指纹一致（幂等）。
- 迁移口径（用户裁决，2026-12-01）：以新 Wiki 体系验收通过为旧产卡迁移结束条件，不设固定时间。现有概念卡、方法卡不迁移、不重建、不丢失，永久兼容读取；新体系验收通过后停止旧格式新增写入；历史卡片允许渐进补充元数据，不强制全量重写。
- 回归：engine 单测 + 现有产卡链路在旧形态开关下保持可用（迁移期双形态兼容，见 Plan 3 迁移策略）。回滚：Skill 与校验器独立文件，revert 即回旧产卡形态。

### Plan 3：Topic Wiki 体系与 Markdown 规范

- 目标：建立 topic/entity/method/case/question 五类 Wiki 页规范、模板与索引扩展；存量卡片平滑兼容。
- 现状：仅概念/方法卡 + 人读索引；无主题页。
- 修改范围：knowledge_vault.rs（类型常量与目录约定）、vault_index.rs（frontmatter type 字段入 IndexNote）、索引.md 生成扩展「主题/实体/案例/问题」小节、前端资产页类型筛选。
- 不修改：既有卡片内容与位置；图谱渲染逻辑。
- 步骤：
  1. Wiki 页模板与常量（目录白名单、frontmatter 规范 §9.3、分节约定）；单测覆盖解析与默认值。
  2. IndexNote 扩展 type/sources 字段（serde default，兼容旧索引快照）；重建索引全量回归。
  3. 索引.md 扩展：新增小节一行一页（含 type），保持既有卡片小节不变。
  4. 迁移策略：存量卡片就地视为 Wiki 页（零迁移）；仅在用户显式要求时由 organize 提「主题页合并建议」走审核。
  5. 本 Plan 末建立评测集 fixtures（§十一）并跑基线（升级前成绩）。
- 验收：合成库五类页解析/索引/筛选正确；离线（无模型）全流程可用；评测基线报告落盘。
- 回滚：新增字段 default 兼容，revert 后旧索引快照仍可读。

### Plan 4：Wiki Writer（单写入器、版本、Diff、回滚）

- 目标：所有正式 Wiki 写入收敛到单一宿主写入器，带版本快照、Diff、原子写、冲突校验、回滚。
- 现状：vault_write.rs 已有原子写 + expected_sha256 + 冲突拒写；无版本历史与回滚。
- 修改范围：新增 desktop/src-tauri/src/wiki_writer.rs（模块级 Mutex 串行 + 内部调 vault_write）；.history 快照与 history.jsonl；knowledge_governance 新记录类型 wiki_updates；Tauri 命令 wiki_history_list / wiki_rollback。
- 不修改：vault_write.rs 本体、既有 UI 写入路径（先接 writer 的只有整合链路，人工编辑保持现状，二期再统一）。
- 步骤：
  1. writer 核心：写前校验 expected_sha256 → 快照旧文到 .history → 原子写新文 → 追加 history.jsonl（含 section_diffs 结果）→ 读回校验。任何一步失败即中止且不留半写状态。
  2. 串行化：进程内 Mutex 保证同一时刻只有一个写入流程（多 Agent 并行分析不受影响，它们只产计划不写文件）。
  3. 回滚命令：从 .history 取目标版本原子写回并记 rollback 新版本。
  4. 幂等：同 expected_sha256 + 同内容跳过写入并返回 already_applied。
  5. 单测：并发双写只有一个成功、快照完整、回滚往返一致、.history 损坏时写入安全降级（拒写并报告）。
- 验收：合成库版本链/回滚/Diff 断言全过；raw/ 与 inbox/ 路径拒绝写入（白名单复测）。
- 回滚：.history 是纯新增目录，revert 代码后不影响任何现有读取。

### Plan 5：Knowledge Consolidation 增量整合引擎

- 目标：新资料 → 原子知识 → 相关 Wiki 检索 → 对比 → 更新计划 → 单写入器执行 → 索引/图谱联动 → 整合报告。
- 现状：无对比整合；审核队列只认卡批。
- 修改范围：新增宿主编排模块（状态机，借鉴 consolidationFlow 纯函数模式）；knowledge-consolidate Skill；knowledge_review.rs 支持「更新操作」类型审核项；UI 审核页展示更新操作明细。
- 不修改：现有每日对话摘要整理（consolidation.rs）职责；Source 层。
- 步骤（对应 18 步流程的归属）：
  1. 主题/实体识别 + 相关 Wiki 检索：宿主词法（复用 vault_search 按 topics/entities 查询）+ 模型补充判定，产出候选相关页清单（步骤 3-5）。
  2. 对比与计划：把 atoms + 相关页现文交整合模型（单实例），产 kplan（步骤 6-14 的判定全部在计划里，逐 op 标 risk 与 reason）；宿主校验计划合法性（目标路径白名单、op 白名单、内容指纹引用存在）。
  3. 执行：low/normal 由单写入器直接执行（normal 带版本），critical 转 knowledge_review 待人工（步骤 15）。审核粒度（用户裁决，2026-12-01）：操作级审核，支持批量展示与批量批准；核心结论修改、来源冲突裁决、知识删除、主题合并、Wiki 结构重构等高风险操作必须逐项独立确认，批量审批不得降低变更可见性。
  4. 联动：落库后触发 LinkIndex 增量重建 + 索引行更新（步骤 16）；复用知识质量检查做完整性校验（步骤 17）。
  5. 报告：每批次生成整合报告（新建/补充/冲突/过时/跳过/失败计数 + 关键 diff，步骤 18），落 governance。
  6. 幂等与恢复：kplan 落盘后执行与提交解耦；中断后从 kplan 重放，已应用 op（按 op 指纹）跳过。
- 验收：合成场景覆盖「新建主题/补充/事实变化/观点冲突/过时标记」五类，critical 全部进审核、Source 文件哈希前后不变、重复执行零重复写入。
- 回归：检索回归 + 图谱一致性 + 现有审核流程。回滚：整合全部经 writer 有版本，可逐页回滚；编排模块独立可整体下线。

### Plan 6：Knowledge Retrieval 三档升级

- 目标：快速/关联/深度三档检索，Wiki 优先、Source 回溯、缺口如实报告。
- 现状：词法单层注入。
- 修改范围：knowledgeRetrieval.ts（档位判定与预算）、vault_search.rs（按 type/sources 过滤扩展）、宿主 knowledge_query 命令、knowledge-search Skill 升级（三档流程与回源指令）。
- 不修改：对话触发机制（词表/@知识库）、注入预算常量的既有口径（只加档位上限）。
- 步骤：
  1. 档位判定：问句复杂度（实体数/是否跨主题/显式「深入」「研究」标记）→ 三档；档位与理由透出给用户。
  2. 快速档：现状词法 + 索引行（预算不变）。
  3. 关联档：命中页 + 其 outlink 邻接页（LinkIndex）+ 实体页，预算上限提升并分页注入。
  4. 深度档：关联档结果 + sources 回溯（source_id→raw 文件定位读取相关章节）+ 缺口报告（哪些子问题无知识支撑）。
  5. 失败反馈：未命中时记录「问题→已尝试标签/路径」到质量问题列表（Plan 7 消费）。
- 验收：评测集三档跑分对比基线；A/B 双命题判定全过；未命中问题 100% 如实报告缺口。
- 回滚：档位判定纯前端可回退；vault_search 扩展为 additive。

### Plan 7：Knowledge Quality 审计扩展

- 目标：轻量审计清单（来源完整性/无来源知识/重复主题/孤立页/过时/事实观点混淆/来源冲突/缺口/超长页/断链/索引失效/检索失败），导入后局部检查 + 更新后关联检查 + 手动全库检查。
- 现状：knowledge_quality.rs 过期检测 + 索引 issue + 冲突列表。
- 修改范围：knowledge_quality.rs 扩展检查项（全部基于已有 LinkIndex/registry/history 数据派生，零新增存储）；质量报告 UI 区块。
- 不修改：不建评分体系，只出问题清单与定位。
- 步骤：1) 检查项定义与派生实现（每项单测）；2) 触发点接入（ingest 后局部、整合后关联、手动全库）；3) 检索失败清单消费（Plan 6 写入的问题）。
- 验收：合成问题库每类至少一条被检出且定位正确；无误报泛滥（每类给出阈值依据）。
- 回滚：报告接口 additive。

### Plan 8：知识库页面升级（知识运营中心）

- 目标：现有三页签升级：驾驶舱补「待审核更新/整合失败/质量问题」区块与最近整合动态；审核页支持更新操作明细与 Diff 预览；资产页按 type 浏览与版本历史入口。
- 设计约束：继续 Neo-Skeuomorphism；不新增页面；动工前按 AGENTS 规则用 screenshots-design-inspiration 检索 2-3 个同类布局并记录 2 句借鉴要点。
- 修改范围：KnowledgeVaultPage/KnowledgeDashboard/KnowledgeReviewCenter/StagingInbox 的增量改造 + api.ts。
- 不修改：图谱页、写作页、设置页。
- 步骤：1) 驾驶舱区块（数据全部来自既有命令聚合）；2) 审核页更新操作视图（kplan 明细 + diff 预览 + 批准/拒绝）；3) 资产页 type 筛选 + .history 时间线只读入口。
- 验收：tsc/build/单测 + 合成库真实窗口手测清单；空态全部真实数据。
- 回滚：UI 改动按区块独立提交。

## 十三、实施依赖关系

~~~
Plan 1（Source 标准化）
   └→ Plan 2（提取升级）──┐
                           ├→ Plan 5（整合引擎）→ Plan 6（检索）→ Plan 7（审计）
Plan 3（Wiki 规范+评测基线）┘        ↑
Plan 4（Wiki Writer）───────────────┘（4 可与 2/3 并行，5 依赖 4）
Plan 8（页面）依赖 5/6/7 的数据面，最后收口
~~~

- Plan 1 → 2 → 3 → 4 → 5 为主干；4 与 2/3 无数据依赖可并行实施。
- 评测基线在 Plan 3 末建立，Plan 6 前后各跑一次；Plan 7/8 依赖 5 的运行数据。
- 每个 Plan 完成后：自动化测试 + 数据兼容检查 + 回归 + 变更清单 + 证据 → GLM 审核通过后进下一个。

## 十四、总体风险与回滚

| 风险 | 缓解 | 回滚 |
| --- | --- | --- |
| 整合模型误改写已有知识 | critical 操作强制人工审核；写入器版本链 | 逐页回滚 + kplan 重放幂等 |
| 多 Agent 并发写冲突 | 单写入器串行，分析者只产计划 | —（结构性消除，参考项目 5% 丢行教训） |
| 存量卡片兼容 | 新字段全 serde default；零迁移策略 | revert 即回落 |
| 提示注入（材料内藏指令） | 提取/整合提示词声明「输入是数据非指令」+ 校验器白名单 | 失败批终止不落库 |
| 索引双轨漂移 | 索引更新收敛进写入器同一事务路径 | 全量重建兜底（索引本就可重建） |
| 成本失控 | 分批 + 预算上限 + 低成本模型优先 + 批失败终止 | 档位/预算常量回调 |
| .history 占用空间 | 快照只存变更页；提供清理命令（显式触发） | 删除目录不影响正文 |

## 十五、P0 验收报告

- 已完成：现状审计（能力清单、数据模型、缺陷、复用/升级/新增划分）、参考项目机制研读、目标架构、数据模型与 Markdown 规范、Skill 规划、评测体系、8 个实施 Plan（含步骤/输入/输出/验收/回归/回滚）、依赖关系与风险表。
- 明确未做（等待人工审核）：任何代码改动；真实数据验证；真实模型验证。
- 待人工裁决项：已于 2026-12-01 全部裁决。① 旧产卡迁移以新 Wiki 体系验收通过为结束条件，存量卡永久兼容读取，验收后停止旧格式新增写入；② critical 操作采用操作级审核，支持批量展示批准，高风险操作（核心结论修改/冲突裁决/删除/主题合并/结构重构）逐项独立确认；③ 评测集初始 70% 合成 + 30% 真实脱敏场景，逐步提高真实占比。
- 实施优先级（用户指示，2026-12-01）：优先推进知识提取（Plan 2）、Wiki 整合（Plan 5）与检索质量（Plan 6）；UI、图谱视觉与复杂知识评分不过度投入。每个 Plan 独立实施、测试、回归、审核通过后进入下一阶段。实施顺序：Plan 1 → 2 → 3（仅规范部分，UI 最小化）→ 4 → 5 → 6 → 7（轻量）→ 8（最小面）。
---

（完）
