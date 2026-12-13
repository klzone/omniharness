//! 专题研究提示词与输出校验（OD-WT-810 / 评估 6E 的研究流水线）。
//!
//! 两阶段都在界面侧调用模型，宿主只负责组装提示词和校验输出：
//!   * plan：模型给出不超过 6 条检索词，用于收集资料；
//!   * synthesize：模型把已收集资料整理成研究简报（summary / findings /
//!     open_questions），每条结论必须带来源编号。
//!
//! 研究结果不自动改写正文，也不落盘；用户保存时另走 research.json 路径。
//!
//! 证据等级：本文件为 static（源码事实）；模块内测试为 script（cargo test）。

use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

pub const MAX_TOPIC_CHARS: usize = 500;
pub const MAX_RESEARCH_QUERIES: usize = 6;
pub const MAX_QUERY_CHARS: usize = 200;
pub const MAX_BRIEF_SUMMARY_CHARS: usize = 3_000;
pub const MAX_RESEARCH_FINDINGS: usize = 12;
pub const MAX_FINDING_CHARS: usize = 800;
pub const MAX_SOURCE_REFS: usize = 8;
pub const MAX_SOURCE_REF_CHARS: usize = 200;
pub const MAX_OPEN_QUESTIONS: usize = 8;
pub const MAX_OPEN_QUESTION_CHARS: usize = 200;

pub const PLAN_SCHEMA: &str = "{\"queries\":[\"检索词\"]}";
pub const BRIEF_SCHEMA: &str =
    "{\"summary\":\"研究简报\",\"findings\":[{\"text\":\"结论\",\"source_refs\":[\"来源编号\"]}],\"open_questions\":[\"待查问题\"]}";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ResearchStage {
    #[serde(rename = "plan")]
    Plan,
    #[serde(rename = "synthesize")]
    Synthesize,
}

impl ResearchStage {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim() {
            "plan" => Ok(Self::Plan),
            "synthesize" => Ok(Self::Synthesize),
            other => Err(format!(
                "研究阶段只能是 plan 或 synthesize；收到「{other}」。"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Synthesize => "synthesize",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResearchPlan {
    pub queries: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResearchFinding {
    pub text: String,
    #[serde(default)]
    pub source_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResearchBrief {
    pub summary: String,
    pub findings: Vec<ResearchFinding>,
    #[serde(default)]
    pub open_questions: Vec<String>,
}

/// 提示词回执。本命令不写文件。
#[derive(Debug, Clone, Serialize)]
pub struct ResearchPrompt {
    pub prompt: String,
    pub stage: String,
    pub schema: String,
}

/// 研究提示词命令入参。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ResearchPromptRequest {
    pub writing_id: String,
    pub topic: String,
    pub stage: String,
}

/// 研究结果校验命令入参。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ResearchApplyRequest {
    pub stage: String,
    pub result_text: String,
}

/// 校验结果。按阶段只填对应字段，另一项为 None。
#[derive(Debug, Clone, Serialize)]
pub struct ResearchApplied {
    pub stage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<ResearchPlan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brief: Option<ResearchBrief>,
}

fn ensure_chars(value: &str, limit: usize, label: &str) -> Result<(), String> {
    if value.chars().count() > limit {
        return Err(format!("{label}超过 {limit} 字。"));
    }
    Ok(())
}

fn validate_topic(topic: &str) -> Result<String, String> {
    let topic = topic.trim();
    if topic.is_empty() {
        return Err("研究主题不能为空。".to_string());
    }
    ensure_chars(topic, MAX_TOPIC_CHARS, "研究主题")?;
    Ok(topic.to_string())
}

/// 组装专题研究提示词。stage 决定输出契约：先检索计划，再研究简报。
pub fn build_research_prompt(topic: &str, stage: ResearchStage) -> Result<String, String> {
    let topic = validate_topic(topic)?;
    let mut prompt = String::new();
    match stage {
        ResearchStage::Plan => {
            prompt.push_str(
                "你是中文公文写作的专题研究助手。第一步只做检索计划：\
围绕研究主题列出最多 6 条具体检索词，覆盖政策背景、事实数据、同类做法与争议点。\
检索词要能直接用于知识库、工作记录或联网搜索，不含答案，不编造来源。\
只输出 JSON，不输出解释性文字。\n",
            );
            let _ = writeln!(prompt, "主题：{topic}");
            let _ = writeln!(prompt);
            let _ = writeln!(prompt, "## 输出契约");
            let _ = writeln!(prompt, "{{\"queries\":[\"检索词\"]}}");
            let _ = writeln!(
                prompt,
                "规则：queries 为 1-{MAX_RESEARCH_QUERIES} 条字符串，每条不超过 {MAX_QUERY_CHARS} 字；字段固定，不得增加字段。"
            );
        }
        ResearchStage::Synthesize => {
            prompt.push_str(
                "你是中文公文写作的专题研究助手。第二步把已收集的资料整理成研究简报：\
先给一段不超过 3000 字的摘要，再列出带来源编号的关键结论，最后列出仍需核实的问题。\
只使用用户提供的研究资料与来源编号，不补写没有来源的事实；\
相关不等于因果，推断要明确标注为推断；来源之间冲突时在 open_questions 里说明。\
只输出 JSON，不输出解释性文字。\n",
            );
            let _ = writeln!(prompt, "主题：{topic}");
            let _ = writeln!(prompt);
            let _ = writeln!(prompt, "## 输出契约");
            let _ = writeln!(
                prompt,
                "{{\"summary\":\"研究简报\",\"findings\":[{{\"text\":\"结论\",\"source_refs\":[\"来源编号\"]}}],\"open_questions\":[\"待查问题\"]}}"
            );
            let _ = writeln!(
                prompt,
                "规则：summary 不超过 {MAX_BRIEF_SUMMARY_CHARS} 字；findings 为 1-{MAX_RESEARCH_FINDINGS} 条，\
每条 text 不超过 {MAX_FINDING_CHARS} 字、source_refs 最多 {MAX_SOURCE_REFS} 个来源编号；\
open_questions 最多 {MAX_OPEN_QUESTIONS} 条，每条不超过 {MAX_OPEN_QUESTION_CHARS} 字。\
字段固定，不得增加字段；数组不得为 null。"
            );
        }
    }
    Ok(prompt)
}

fn parse_value(result_text: &str, label: &str) -> Result<serde_json::Value, String> {
    let text = result_text.trim();
    if text.is_empty() {
        return Err(format!("{label}结果为空。"));
    }
    crate::knowledge_ingest::parse_result_text(text)
        .map_err(|error| format!("{label}结果不是合法 JSON：{error}"))
}

pub fn validate_research_plan(result_text: &str) -> Result<ResearchPlan, String> {
    let value = parse_value(result_text, "研究检索计划")?;
    let mut plan: ResearchPlan = serde_json::from_value(value)
        .map_err(|error| format!("研究检索计划不符合约定结构：{error}"))?;
    if plan.queries.is_empty() {
        return Err("queries 至少 1 条。".to_string());
    }
    if plan.queries.len() > MAX_RESEARCH_QUERIES {
        return Err(format!("queries 最多 {MAX_RESEARCH_QUERIES} 条。"));
    }
    for query in plan.queries.iter_mut() {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Err("queries 不能包含空检索词。".to_string());
        }
        ensure_chars(trimmed, MAX_QUERY_CHARS, "检索词")?;
        *query = trimmed.to_string();
    }
    Ok(plan)
}

pub fn validate_research_brief(result_text: &str) -> Result<ResearchBrief, String> {
    let value = parse_value(result_text, "研究简报")?;
    let mut brief: ResearchBrief = serde_json::from_value(value)
        .map_err(|error| format!("研究简报不符合约定结构：{error}"))?;
    let summary = brief.summary.trim();
    if summary.is_empty() {
        return Err("summary 不能为空。".to_string());
    }
    ensure_chars(summary, MAX_BRIEF_SUMMARY_CHARS, "研究简报摘要")?;
    brief.summary = summary.to_string();

    if brief.findings.is_empty() {
        return Err("findings 至少 1 条。".to_string());
    }
    if brief.findings.len() > MAX_RESEARCH_FINDINGS {
        return Err(format!("findings 最多 {MAX_RESEARCH_FINDINGS} 条。"));
    }
    for finding in brief.findings.iter_mut() {
        let text = finding.text.trim();
        if text.is_empty() {
            return Err("findings 的 text 不能为空。".to_string());
        }
        ensure_chars(text, MAX_FINDING_CHARS, "研究结论")?;
        finding.text = text.to_string();
        if finding.source_refs.len() > MAX_SOURCE_REFS {
            return Err(format!("单条结论最多 {MAX_SOURCE_REFS} 个来源编号。"));
        }
        for reference in finding.source_refs.iter_mut() {
            let trimmed = reference.trim();
            if trimmed.is_empty() {
                return Err("source_refs 不能包含空编号。".to_string());
            }
            ensure_chars(trimmed, MAX_SOURCE_REF_CHARS, "来源编号")?;
            *reference = trimmed.to_string();
        }
    }

    if brief.open_questions.len() > MAX_OPEN_QUESTIONS {
        return Err(format!("open_questions 最多 {MAX_OPEN_QUESTIONS} 条。"));
    }
    for question in brief.open_questions.iter_mut() {
        let trimmed = question.trim();
        if trimmed.is_empty() {
            return Err("open_questions 不能包含空问题。".to_string());
        }
        ensure_chars(trimmed, MAX_OPEN_QUESTION_CHARS, "待查问题")?;
        *question = trimmed.to_string();
    }
    Ok(brief)
}

/// 按阶段校验模型输出，返回统一回执。
pub fn validate_research_result(
    stage: ResearchStage,
    result_text: &str,
) -> Result<ResearchApplied, String> {
    match stage {
        ResearchStage::Plan => Ok(ResearchApplied {
            stage: stage.as_str().to_string(),
            plan: Some(validate_research_plan(result_text)?),
            brief: None,
        }),
        ResearchStage::Synthesize => Ok(ResearchApplied {
            stage: stage.as_str().to_string(),
            plan: None,
            brief: Some(validate_research_brief(result_text)?),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_prompt_declares_stage_and_contract() {
        let prompt = build_research_prompt("虚构社区服务专题", ResearchStage::Plan).unwrap();
        assert!(prompt.contains("虚构社区服务专题"), "{prompt}");
        assert!(prompt.contains("queries"), "{prompt}");
        assert!(prompt.contains("最多 6 条"), "{prompt}");
        assert!(!prompt.contains("findings"), "{prompt}");
    }

    #[test]
    fn synthesize_prompt_declares_sources_and_uncertainty() {
        let prompt =
            build_research_prompt("虚构社区服务专题", ResearchStage::Synthesize).unwrap();
        assert!(prompt.contains("findings"), "{prompt}");
        assert!(prompt.contains("source_refs"), "{prompt}");
        assert!(prompt.contains("open_questions"), "{prompt}");
        assert!(prompt.contains("相关不等于因果"), "{prompt}");
    }

    #[test]
    fn topic_and_stage_are_validated() {
        assert!(build_research_prompt("  ", ResearchStage::Plan).is_err());
        assert!(ResearchStage::parse("plan").is_ok());
        assert!(ResearchStage::parse("synthesize").is_ok());
        assert!(ResearchStage::parse("draft").is_err());
        let long = "虚".repeat(MAX_TOPIC_CHARS + 1);
        assert!(build_research_prompt(&long, ResearchStage::Plan).is_err());
    }

    #[test]
    fn plan_accepts_six_queries_and_rejects_seven() {
        let plan = validate_research_plan(
            "{\"queries\":[\"虚构检索一\",\"虚构检索二\",\"虚构检索三\"]}",
        )
        .unwrap();
        assert_eq!(plan.queries.len(), 3);

        let seven: Vec<String> = (1..=7).map(|index| format!("虚构检索{index}")).collect();
        let value = serde_json::json!({ "queries": seven });
        let error = validate_research_plan(&value.to_string()).unwrap_err();
        assert!(error.contains("最多 6 条"), "{error}");

        let empty = validate_research_plan("{\"queries\":[]}").unwrap_err();
        assert!(empty.contains("至少 1 条"), "{empty}");
    }

    #[test]
    fn brief_accepts_findings_and_rejects_bad_sources() {
        let brief = validate_research_brief(
            "{\"summary\":\"虚构摘要。\",\"findings\":[{\"text\":\"虚构结论。\",\"source_refs\":[\"m-810\"]}],\"open_questions\":[\"还需核实什么？\"]}",
        )
        .unwrap();
        assert_eq!(brief.findings.len(), 1);
        assert_eq!(brief.findings[0].source_refs, vec!["m-810"]);

        let bad_ref = validate_research_brief(
            "{\"summary\":\"虚构摘要。\",\"findings\":[{\"text\":\"虚构结论。\",\"source_refs\":[\"  \"]}]}",
        )
        .unwrap_err();
        assert!(bad_ref.contains("空编号"), "{bad_ref}");

        let no_summary = validate_research_brief(
            "{\"summary\":\"  \",\"findings\":[{\"text\":\"虚构结论。\",\"source_refs\":[]}]}",
        )
        .unwrap_err();
        assert!(no_summary.contains("summary"), "{no_summary}");
    }

    #[test]
    fn apply_dispatches_by_stage_and_rejects_unknown_fields() {
        let plan = validate_research_result(
            ResearchStage::Plan,
            "{\"queries\":[\"虚构检索一\"]}",
        )
        .unwrap();
        assert_eq!(plan.stage, "plan");
        assert!(plan.plan.is_some());
        assert!(plan.brief.is_none());

        let extra = validate_research_plan(
            "{\"queries\":[\"虚构检索一\"],\"answer\":\"编造答案\"}",
        )
        .unwrap_err();
        assert!(extra.contains("不符合约定结构"), "{extra}");
    }

    #[test]
    fn brief_accepts_first_json_object_when_trailing_characters_follow() {
        let with_trailing = "{\"summary\":\"简报摘要\",\"findings\":[{\"text\":\"结论一\",\"source_refs\":[\"S1\"]}],\"open_questions\":[]} {\"note\":\"extra\"}";
        let brief = validate_research_brief(with_trailing).unwrap();
        assert_eq!(brief.summary, "简报摘要");
        assert_eq!(brief.findings.len(), 1);
    }
}
