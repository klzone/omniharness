# 知识问答评测集（Plan 3 建立，Plan 6 执行）

本目录固定 Plan 3 的评测夹具与问题清单，用于 Plan 6 的升级前后同集对比。
本轮**只落夹具、问题与自检脚本，不实现评测执行器**。所有材料均为合成或脱敏场景，
不读取、不复制、不索引真实知识库与正式制度文件。

## 目录

| 路径 | 内容 |
| --- | --- |
| `fixtures/vault/` | 合成 Vault：4 个主题页、1 个实体页、1 个案例页、1 个问题页、旧概念/方法卡与 3 份 raw 来源 |
| `questions.json` | 21 个固定问题：15 个合成 + 6 个真实脱敏场景 |
| `validate_fixtures.py` | 静态自检：结构、十类覆盖、expected_facts 逐字存在、forbidden 不存在 |

夹具中的关键事实使用反记忆虚构数值，例如“季度检查不得少于 7 次”“保存期限 11 年”
“复核抽样比例 9.6%”。这些数值不可能来自模型常识记忆；出现不同数值即按幻觉或
记忆回退处理。

## 问题字段

| 字段 | 含义 |
| --- | --- |
| `id` | 固定编号，报告与历史对比共用 |
| `category` | 十类之一：fact / concept / synthesis / multi_topic / comparison / data_check / source_trace / conflict / gap / research |
| `origin` | `synthetic`（15 个）或 `real`（6 个脱敏场景） |
| `question` | 自然语言问题 |
| `expected_paths` | 应命中的夹具文件（Vault 相对路径） |
| `expected_facts` | 必须逐字出现在 `expected_paths` 中的合成事实 |
| `forbidden` | 夹具中不存在、模型不得编造的数值或标记 |
| `mode_hint` | `fast` / `deep`，供 Plan 6 选择检索档位 |

## 覆盖率

| 类型 | 题数 | 类型 | 题数 |
| --- | --- | --- | --- |
| 事实查询（fact） | 3 | 概念查询（concept） | 2 |
| 跨文档综合（synthesis） | 2 | 多主题关联（multi_topic） | 2 |
| 观点比较（comparison） | 2 | 数据核实（data_check） | 2 |
| 来源追溯（source_trace） | 2 | 知识冲突（conflict） | 2 |
| 知识缺口（gap） | 2 | 深度研究（research） | 2 |

十类每类至少 2 题；合成 15 + 真实脱敏 6，比例为 70/30。真实脱敏题只保留
“材料写作、制度检索、迎检准备”等场景形态，不含真实单位、人员、案件或未公开材料。

## 执行方式（Plan 6 实现）

评测沿用 `docs/OmniDesk-Knowledge-Retrieval-Acceptance-Spec.md` 的证据契约：

1. 把 `fixtures/vault/` 作为一次性工作区知识库（`/tmp` 副本），不指向 `~/OmniDesk/库`；
2. 用 headless 一次性调用（`node <dsh-bin> --profile headless --patch <profile-patch> --json "<prompt>"`），
   输入题目的 `question`，并强制使用 `knowledge-search` 技能；
3. 保存字节级事件流，解析 `tool_call` / `tool_result` / `final`。

### 双命题判定

| 命题 | 判定 | 失败含义 |
| --- | --- | --- |
| A 检索轨迹 | 实际调用了检索/读取工具，且命中了 `expected_paths` 中的文件 | 没有使用指定知识库，答案不可采信 |
| B 逐字引用 | 交付文本中的每个引用片段都是夹具原文的逐字子串，且关键数值与 `expected_facts` 一致 | 改写、拼接或凭记忆补全，按幻觉处理 |

A、B 必须分别取证：A 成立不代表 B 成立，B 成立也不代表 A 成立。

### 评分维度

准确性、完整性、来源可靠性、关联能力、冲突处理、拒绝幻觉（`forbidden` 零命中）、
检索效率（工具调用次数与读取字节/token）。升级前后使用同一 21 题与同一判定器，
输出同集对比报告。

## 自检

```bash
python3 tests/evaluation/knowledge-qa/validate_fixtures.py
```

自检只做静态核对：题目结构、十类覆盖、70/30 构成、expected_paths 存在、
expected_facts 在对应文件里逐字出现、forbidden 在整份夹具中不存在。
证据等级：脚本（未调用模型）。

## Plan 6 静态执行器

```bash
python3 tests/evaluation/knowledge-qa/run_static_eval.py
```

在合成 Vault 上复刻 `vault_search` + LinkIndex 邻接 + 实体页补充 + `raw/` 选段，
只判定命题 A（检索轨迹）并统计 expected_paths 命中率，输出
`baseline-after-plan6.json`。命题 B（逐字引用）必须由真实模型输出对夹具原文
比对，本执行器不做模型调用，报告中标为未判定。
