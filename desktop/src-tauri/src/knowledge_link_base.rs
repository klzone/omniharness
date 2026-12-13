//! 知识关联的最小类型与校验（从 task_store 迁出；task/worklog/link_store 共用，避免 store 互环）。

use serde::{Deserialize, Serialize};

const MAX_KNOWLEDGE_ID_CHARS: usize = 200;
const MAX_KNOWLEDGE_REASON_CHARS: usize = 100;

/// 任务/记录对知识条目的关联（OD-KM-503）。id 为知识条目的稳定编号，
/// reason 为一句关联依据，linked_at 为宿主写入时的 UTC 时间。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeLink {
    pub id: String,
    pub reason: String,
    pub linked_at: String,
}
/// 归一化并校验关联知识列表：去空白、按 id 去重（保留首次出现），逐项形状校验。
pub fn normalize_knowledge_links(links: &[KnowledgeLink]) -> Result<Vec<KnowledgeLink>, String> {
    let mut out: Vec<KnowledgeLink> = Vec::new();
    for link in links {
        let id = link.id.trim().to_string();
        validate_knowledge_id(&id)?;
        let reason = link.reason.trim().to_string();
        validate_knowledge_reason(&reason)?;
        let linked_at = link.linked_at.trim().to_string();
        validate_linked_at(&linked_at)?;
        if !out.iter().any(|existing| existing.id == id) {
            out.push(KnowledgeLink {
                id,
                reason,
                linked_at,
            });
        }
    }
    Ok(out)
}
/// 知识编号形状：去空白后非空、不超过 200 字符、不含控制字符。
/// 与 OD-KM-501 素材的 related_knowledge_ids 保持同一宽松度，允许相对路径形式。
pub fn validate_knowledge_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("知识编号不能为空。".to_string());
    }
    if trimmed.chars().count() > MAX_KNOWLEDGE_ID_CHARS {
        return Err(format!(
            "知识编号过长（最多 {MAX_KNOWLEDGE_ID_CHARS} 字符）：{trimmed:?}"
        ));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(format!("知识编号含控制字符：{trimmed:?}"));
    }
    Ok(())
}
/// 关联理由与 importance_reason 同一口径：去空白后必填，最多 100 字。
pub fn validate_knowledge_reason(reason: &str) -> Result<(), String> {
    let trimmed = reason.trim();
    if trimmed.is_empty() {
        return Err("关联知识必须填写理由。".to_string());
    }
    if trimmed.chars().count() > MAX_KNOWLEDGE_REASON_CHARS {
        return Err(format!(
            "关联理由过长（最多 {MAX_KNOWLEDGE_REASON_CHARS} 字）：{trimmed:?}"
        ));
    }
    Ok(())
}
/// 关联时间形状：UTC ISO8601，YYYY-MM-DDTHH:MM:SSZ。
pub fn validate_linked_at(value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    let shape_ok = trimmed.is_ascii()
        && bytes.len() == 20
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
        && bytes[19] == b'Z'
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit)
        && bytes[11..13].iter().all(u8::is_ascii_digit)
        && bytes[14..16].iter().all(u8::is_ascii_digit)
        && bytes[17..19].iter().all(u8::is_ascii_digit);
    if !shape_ok {
        return Err(format!(
            "关联时间格式不正确（应为 UTC YYYY-MM-DDTHH:MM:SSZ）：{trimmed:?}"
        ));
    }
    let month: u32 = trimmed[5..7].parse().unwrap_or(0);
    let day: u32 = trimmed[8..10].parse().unwrap_or(0);
    let hour: u32 = trimmed[11..13].parse().unwrap_or(0);
    let minute: u32 = trimmed[14..16].parse().unwrap_or(0);
    let second: u32 = trimmed[17..19].parse().unwrap_or(0);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return Err(format!(
            "关联时间取值不正确（应为 UTC YYYY-MM-DDTHH:MM:SSZ）：{trimmed:?}"
        ));
    }
    Ok(())
}
