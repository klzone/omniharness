//! 写作草稿层与空白快速起稿（OD-WT-801）。
//!
//! 正文连续编辑时先落 `写作/<writing_id>/draft.json`，不产生版本；用户提交时
//! 按已确认大纲顺序渲染正文，再走 `document_store::save_with_snapshot` 唯一
//! 写入口生成完整版本，成功后删除草稿。草稿记录 `base_version`，与
//! manifest.current_version 不一致时拒绝覆盖，避免静默丢掉已提交的内容。
//!
//! 空白快速起稿不调用模型：宿主创建任务、生成单节大纲并走既有大纲确认路径。
//! 所有用户文本的红线与掩码在 lib.rs 的 IPC 层完成，本模块只做结构与状态校验。
//!
//! 证据等级：本文件为 static（源码事实）；模块内测试为 script（cargo test 运行）。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::document_store::{self, SnapshotSpec, VersionEntry, VersionScope, VersionSource};
use crate::task_shell::utc_iso8601;
use crate::worklog_records::write_replace_atomically;
use crate::writing_outline::{OutlineConfirmRequest, OutlineSection, WritingOutline};
use crate::writing_section;
use crate::writing_store::{self, WritingTask, WritingTaskDraft};

pub const DRAFT_SCHEMA: &str = "omnidesk.writing-draft.v1";
pub const DRAFT_FILE: &str = "draft.json";

pub const MAX_SECTION_CHARS: usize = 60_000;
pub const MAX_TOTAL_CHARS: usize = 200_000;
pub const MAX_DRAFT_SECTIONS: usize = 40;
pub const MAX_NOTE_CHARS: usize = 200;
pub const MAX_REQUIREMENTS_CHARS: usize = 20_000;

pub const QUICK_START_TITLE: &str = "未命名文稿";
pub const QUICK_START_DOCUMENT_TYPE: &str = writing_store::TYPE_FREE_WRITING;
pub const QUICK_START_SECTION_HEADING: &str = "正文";
pub const QUICK_START_EXPECTED_WORDS: u32 = 1200;
pub const QUICK_START_REASON: &str = "快速起稿";

/// 草稿中的一个章节。标题由大纲锁定，这里只存正文。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftSection {
    pub section_no: u32,
    pub content: String,
}

/// draft.json 的完整结构。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftDocument {
    pub schema: String,
    pub writing_id: String,
    /// 草稿基于的 manifest.current_version。
    pub base_version: u64,
    pub updated_at: String,
    #[serde(default)]
    pub sections: Vec<DraftSection>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DraftSaveRequest {
    pub writing_id: String,
    pub base_version: u64,
    pub sections: Vec<DraftSection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftCommitRequest {
    pub writing_id: String,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DraftSaveReceipt {
    pub writing_id: String,
    pub base_version: u64,
    pub current_version: u64,
    pub has_conflict: bool,
    pub updated_at: String,
    pub section_count: usize,
}

/// 读取草稿回执。没有 draft.json 时按当前版本返回空章节列表。
#[derive(Debug, Clone, Serialize)]
pub struct DraftReadOutcome {
    pub writing_id: String,
    pub base_version: u64,
    pub current_version: u64,
    pub updated_at: Option<String>,
    /// 完整草稿；没有 draft.json 时为 None。界面按 draft.sections 读取。
    pub draft: Option<DraftDocument>,
    pub sections: Vec<DraftSection>,
    pub has_conflict: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DraftDiscardOutcome {
    pub writing_id: String,
    pub discarded: bool,
    pub at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct QuickStartRequest {
    pub title: Option<String>,
    pub document_type: Option<String>,
    pub seed_text: Option<String>,
}

/// 草稿文件路径 <work_root>/写作/<writing_id>/draft.json。
pub fn draft_path(root: &Path, writing_id: &str) -> Result<PathBuf, String> {
    Ok(document_store::document_dir(root, writing_id)?.join(DRAFT_FILE))
}

fn is_timestamp_shape(value: &str) -> bool {
    if value.len() != 20 {
        return false;
    }
    let bytes = value.as_bytes();
    bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
        && bytes[19] == b'Z'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 4 | 7 | 10 | 13 | 16 | 19) || byte.is_ascii_digit())
}

fn ensure_directory(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "拒绝使用符号链接目录（{}），以免草稿路径逃逸。",
                    path.display()
                ));
            }
            if !meta.is_dir() {
                return Err(format!("草稿目录不是目录：{}", path.display()));
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(path)
                .map_err(|e| format!("创建草稿目录失败（{}）：{}", path.display(), e))?;
            let meta = fs::symlink_metadata(path)
                .map_err(|e| format!("检查草稿目录失败（{}）：{}", path.display(), e))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!("草稿目录不是普通目录：{}", path.display()));
            }
            Ok(())
        }
        Err(error) => Err(format!("检查草稿目录失败（{}）：{}", path.display(), error)),
    }
}

fn ensure_parent_directory(path: &Path) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("草稿路径没有父目录：{}", path.display()))?;
    ensure_directory(parent)
}

fn validate_note(note: Option<&str>) -> Result<Option<String>, String> {
    let Some(note) = note else {
        return Ok(None);
    };
    let trimmed = note.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_NOTE_CHARS {
        return Err(format!("草稿提交说明最多 {MAX_NOTE_CHARS} 字。"));
    }
    if trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("草稿提交说明不得含换行。".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("草稿提交说明含控制字符。".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_sections(
    sections: &[DraftSection],
    outline_nos: Option<&BTreeSet<u32>>,
) -> Result<BTreeMap<u32, String>, String> {
    if sections.len() > MAX_DRAFT_SECTIONS {
        return Err(format!("草稿最多 {MAX_DRAFT_SECTIONS} 个章节。"));
    }
    let mut map = BTreeMap::new();
    let mut total = 0usize;
    for section in sections {
        if section.section_no == 0 {
            return Err("草稿章节编号必须是正整数。".to_string());
        }
        if let Some(outline_nos) = outline_nos {
            if !outline_nos.contains(&section.section_no) {
                return Err(format!(
                    "草稿含大纲之外的第 {} 章；请先修复大纲或删除该章节。",
                    section.section_no
                ));
            }
        }
        if map
            .insert(section.section_no, section.content.clone())
            .is_some()
        {
            return Err(format!("草稿章节 {} 重复出现。", section.section_no));
        }
        let count = section.content.chars().count();
        if count > MAX_SECTION_CHARS {
            return Err(format!(
                "第 {} 章草稿最多 {MAX_SECTION_CHARS} 字。",
                section.section_no
            ));
        }
        total += count;
        if total > MAX_TOTAL_CHARS {
            return Err(format!("草稿正文合计最多 {MAX_TOTAL_CHARS} 字。"));
        }
        if section
            .content
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
        {
            return Err(format!(
                "第 {} 章草稿含不允许的控制字符。",
                section.section_no
            ));
        }
    }
    Ok(map)
}

fn validate_draft_document(draft: &DraftDocument, writing_id: &str) -> Result<(), String> {
    if draft.schema != DRAFT_SCHEMA {
        return Err(format!("草稿 schema 不认识：{}", draft.schema));
    }
    if draft.writing_id != writing_id {
        return Err(format!(
            "草稿 writing_id 与当前任务不一致：{}",
            draft.writing_id
        ));
    }
    if !is_timestamp_shape(&draft.updated_at) {
        return Err(format!(
            "草稿更新时间形状不正确（应类似 2026-11-09T12:00:00Z）：{}",
            draft.updated_at
        ));
    }
    validate_sections(&draft.sections, None)?;
    Ok(())
}

fn read_draft_file(path: &Path, writing_id: &str) -> Result<Option<DraftDocument>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取草稿失败（{}）：{}", path.display(), error)),
    };
    if meta.file_type().is_symlink() {
        return Err(format!("拒绝读取符号链接草稿：{}", path.display()));
    }
    if !meta.file_type().is_file() {
        return Err(format!("草稿不是普通文件：{}", path.display()));
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("读取草稿失败（{}）：{}", path.display(), e))?;
    let draft: DraftDocument = serde_json::from_str(&raw)
        .map_err(|e| format!("草稿格式错误（{}）：{}", path.display(), e))?;
    validate_draft_document(&draft, writing_id)?;
    Ok(Some(draft))
}

fn conflict_message(base_version: u64, current_version: u64, draft_at: &str) -> String {
    format!(
        "草稿冲突：base_version={base_version} 与 current_version={current_version} 不一致，已拒绝覆盖当前正文；草稿时间：{draft_at}。"
    )
}

fn existing_draft_time(path: &Path, writing_id: &str) -> String {
    read_draft_file(path, writing_id)
        .ok()
        .flatten()
        .map(|draft| draft.updated_at)
        .unwrap_or_else(|| "无草稿".to_string())
}

fn trimmed_id(writing_id: &str) -> Result<&str, String> {
    let trimmed = writing_id.trim();
    if trimmed.is_empty() {
        return Err("写作任务编号不能为空。".to_string());
    }
    Ok(trimmed)
}

/// 读取草稿与当前版本；base_version 与 current_version 不一致时标记冲突。
pub fn draft_get(root: &Path, writing_id: &str) -> Result<DraftReadOutcome, String> {
    let writing_id = trimmed_id(writing_id)?;
    writing_store::read_writing_task(root, writing_id)?;
    let manifest = document_store::read_manifest(root, writing_id)?;
    let draft = read_draft_file(&draft_path(root, writing_id)?, writing_id)?;
    let outcome = match draft {
        Some(draft) => {
            let has_conflict = draft.base_version != manifest.current_version;
            DraftReadOutcome {
                writing_id: writing_id.to_string(),
                base_version: draft.base_version,
                current_version: manifest.current_version,
                updated_at: Some(draft.updated_at.clone()),
                sections: draft.sections.clone(),
                draft: Some(draft),
                has_conflict,
            }
        }
        None => DraftReadOutcome {
            writing_id: writing_id.to_string(),
            base_version: manifest.current_version,
            current_version: manifest.current_version,
            updated_at: None,
            draft: None,
            sections: Vec::new(),
            has_conflict: false,
        },
    };
    Ok(outcome)
}

/// 保存草稿。base_version 必须等于当前 manifest 版本，章节号必须在已确认大纲内。
pub fn draft_save(
    root: &Path,
    request: &DraftSaveRequest,
    now: f64,
) -> Result<DraftSaveReceipt, String> {
    let writing_id = trimmed_id(&request.writing_id)?;
    writing_store::read_writing_task(root, writing_id)?;
    let outline = crate::writing_outline::read_confirmed_outline(root, writing_id)?.outline;
    let manifest = document_store::read_manifest(root, writing_id)?;
    let path = draft_path(root, writing_id)?;
    if request.base_version != manifest.current_version {
        let draft_at = existing_draft_time(&path, writing_id);
        return Err(conflict_message(
            request.base_version,
            manifest.current_version,
            &draft_at,
        ));
    }
    let outline_nos: BTreeSet<u32> = outline.sections.iter().map(|section| section.no).collect();
    let sections = validate_sections(&request.sections, Some(&outline_nos))?;
    let document = DraftDocument {
        schema: DRAFT_SCHEMA.to_string(),
        writing_id: writing_id.to_string(),
        base_version: manifest.current_version,
        updated_at: utc_iso8601(now),
        sections: sections
            .into_iter()
            .map(|(section_no, content)| DraftSection {
                section_no,
                content,
            })
            .collect(),
    };
    ensure_parent_directory(&path)?;
    let json = serde_json::to_string_pretty(&document)
        .map_err(|e| format!("序列化草稿失败：{e}"))?;
    write_replace_atomically(&path, format!("{json}\n").as_bytes())
        .map_err(|e| format!("草稿写入失败：{e}"))?;
    Ok(DraftSaveReceipt {
        writing_id: writing_id.to_string(),
        base_version: document.base_version,
        current_version: manifest.current_version,
        has_conflict: false,
        updated_at: document.updated_at,
        section_count: document.sections.len(),
    })
}

/// 提交草稿：按大纲顺序渲染正文，生成完整版本快照，再删除 draft.json。
pub fn draft_commit(
    root: &Path,
    request: &DraftCommitRequest,
    now: f64,
) -> Result<VersionEntry, String> {
    let writing_id = trimmed_id(&request.writing_id)?;
    writing_store::read_writing_task(root, writing_id)?;
    let outline = crate::writing_outline::read_confirmed_outline(root, writing_id)?.outline;
    let path = draft_path(root, writing_id)?;
    let draft = read_draft_file(&path, writing_id)?
        .ok_or_else(|| "没有可提交的草稿。".to_string())?;
    let manifest = document_store::read_manifest(root, writing_id)?;
    if draft.base_version != manifest.current_version {
        return Err(conflict_message(
            draft.base_version,
            manifest.current_version,
            &draft.updated_at,
        ));
    }
    let outline_nos: BTreeSet<u32> = outline.sections.iter().map(|section| section.no).collect();
    let sections = validate_sections(&draft.sections, Some(&outline_nos))?;
    if sections.values().all(|content| content.trim().is_empty()) {
        return Err("草稿正文为空，不能提交版本。".to_string());
    }
    let note = validate_note(request.note.as_deref())?.unwrap_or_else(|| "草稿提交".to_string());
    let markdown = writing_section::render_body(&outline, &sections);
    let spec = SnapshotSpec {
        scope: VersionScope::Full,
        source: VersionSource::User,
        label: "draft-commit",
        note: &note,
    };
    let entry = document_store::save_with_snapshot(root, writing_id, &spec, &markdown, now)
        .map_err(|e| format!("草稿提交失败：{e}"))?;
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "正文已提交为 v{}，但草稿清理失败：{}",
                entry.version, error
            ));
        }
    }
    Ok(entry)
}

/// 丢弃草稿；文件不存在也返回成功回执。
pub fn draft_discard(
    root: &Path,
    writing_id: &str,
    now: f64,
) -> Result<DraftDiscardOutcome, String> {
    let writing_id = trimmed_id(writing_id)?;
    writing_store::read_writing_task(root, writing_id)?;
    let path = draft_path(root, writing_id)?;
    let discarded = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(format!("拒绝删除符号链接草稿：{}", path.display()));
        }
        Ok(meta) if !meta.file_type().is_file() => {
            return Err(format!("草稿不是普通文件：{}", path.display()));
        }
        Ok(_) => {
            fs::remove_file(&path)
                .map_err(|e| format!("删除草稿失败（{}）：{}", path.display(), e))?;
            true
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(format!("检查草稿失败（{}）：{}", path.display(), error)),
    };
    Ok(DraftDiscardOutcome {
        writing_id: writing_id.to_string(),
        discarded,
        at: utc_iso8601(now),
    })
}

fn clip_chars(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// 取 seed 的首句，用于大纲写作重点与核心观点。
fn seed_excerpt(seed: &str) -> Option<String> {
    let first = seed
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let end = first
        .char_indices()
        .find(|(_, ch)| matches!(ch, '。' | '！' | '？' | '!' | '?'))
        .map(|(index, ch)| index + ch.len_utf8())
        .unwrap_or(first.len());
    let sentence = first[..end].trim();
    if sentence.is_empty() {
        None
    } else {
        Some(sentence.to_string())
    }
}

/// 空白快速起稿：不调模型，创建任务与单节大纲，走既有确认路径进入写作中。
pub fn quick_start(
    root: &Path,
    request: &QuickStartRequest,
    now: f64,
) -> Result<WritingTask, String> {
    let title = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(QUICK_START_TITLE)
        .to_string();
    let document_type = request
        .document_type
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(QUICK_START_DOCUMENT_TYPE)
        .to_string();
    let seed = request.seed_text.as_deref().unwrap_or("").trim().to_string();
    let excerpt = seed_excerpt(&seed);
    let focus = excerpt
        .as_deref()
        .map(|value| clip_chars(value, 400))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "完成本稿".to_string());
    let core_point = excerpt
        .as_deref()
        .map(|value| clip_chars(value, 200))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "完成本稿".to_string());
    let requirements = clip_chars(&seed, MAX_REQUIREMENTS_CHARS);

    let draft = WritingTaskDraft {
        title,
        document_type,
        writing_purpose: focus.clone(),
        audience: String::new(),
        writing_period: String::new(),
        topic: String::new(),
        requirements,
        expected_length: format!("{QUICK_START_EXPECTED_WORDS} 字"),
        writing_style: String::new(),
        selected_material_ids: Vec::new(),
        selected_knowledge_ids: Vec::new(),
        document_id: None,
        ..Default::default()
    };
    let task = writing_store::create_writing_task(root, &draft, now)?;
    let task = writing_store::mark_quick_start(root, &task.writing_id, now)?;
    let task = writing_store::transition_writing_status(
        root,
        &task.writing_id,
        writing_store::STATUS_COLLECTING_MATERIALS,
        false,
        Some(QUICK_START_REASON),
        now,
    )?;
    let task = writing_store::transition_writing_status(
        root,
        &task.writing_id,
        writing_store::STATUS_OUTLINE_PENDING,
        false,
        Some(QUICK_START_REASON),
        now,
    )?;
    let outline = WritingOutline {
        title: task.title.clone(),
        writing_purpose: focus.clone(),
        core_points: vec![core_point],
        sections: vec![OutlineSection {
            no: 1,
            heading: QUICK_START_SECTION_HEADING.to_string(),
            sub_headings: Vec::new(),
            focus,
            material_ids: Vec::new(),
            knowledge_ids: Vec::new(),
            inherit_materials: true,
            expected_words: QUICK_START_EXPECTED_WORDS,
        }],
    };
    crate::writing_outline::confirm_outline(
        root,
        &OutlineConfirmRequest {
            writing_id: task.writing_id.clone(),
            outline,
            note: Some(QUICK_START_REASON.to_string()),
        },
        now,
    )?;
    writing_store::read_writing_task(root, &task.writing_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    const NOW: f64 = 1_780_600_000.0;

    struct Fixture {
        base: PathBuf,
        work: PathBuf,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let base = std::env::temp_dir().join(format!(
                "omnidesk-writing-draft-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&base);
            let work = base.join("work");
            fs::create_dir_all(&work).unwrap();
            Self { base, work }
        }

        fn work(&self) -> &Path {
            &self.work
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn base_task_draft() -> WritingTaskDraft {
        WritingTaskDraft {
            title: "虚构快速起稿测试".to_string(),
            document_type: writing_store::TYPE_WORK_BRIEF.to_string(),
            writing_purpose: "验证草稿层".to_string(),
            audience: "测试读者".to_string(),
            writing_period: "2026 年".to_string(),
            topic: "草稿".to_string(),
            requirements: "只写虚构内容".to_string(),
            expected_length: "1200 字".to_string(),
            writing_style: "简洁".to_string(),
            ..Default::default()
        }
    }

    fn ready_task(root: &Path) -> WritingTask {
        let task = writing_store::create_writing_task(root, &base_task_draft(), NOW).unwrap();
        writing_store::transition_writing_status(
            root,
            &task.writing_id,
            writing_store::STATUS_COLLECTING_MATERIALS,
            false,
            None,
            NOW + 1.0,
        )
        .unwrap();
        let outline = WritingOutline {
            title: "虚构快速起稿测试".to_string(),
            writing_purpose: "验证草稿层".to_string(),
            core_points: vec!["草稿往返".to_string()],
            sections: vec![
                OutlineSection {
                    no: 1,
                    heading: "正文".to_string(),
                    sub_headings: vec![],
                    focus: "第一段".to_string(),
                    material_ids: vec![],
                    knowledge_ids: vec![],
                    inherit_materials: true,
                    expected_words: 600,
                },
                OutlineSection {
                    no: 2,
                    heading: "补充".to_string(),
                    sub_headings: vec![],
                    focus: "第二段".to_string(),
                    material_ids: vec![],
                    knowledge_ids: vec![],
                    inherit_materials: true,
                    expected_words: 600,
                },
            ],
        };
        crate::writing_outline::confirm_outline(
            root,
            &OutlineConfirmRequest {
                writing_id: task.writing_id.clone(),
                outline,
                note: None,
            },
            NOW + 2.0,
        )
        .unwrap();
        writing_store::read_writing_task(root, &task.writing_id).unwrap()
    }

    fn sections(items: &[(u32, &str)]) -> Vec<DraftSection> {
        items
            .iter()
            .map(|(section_no, content)| DraftSection {
                section_no: *section_no,
                content: content.to_string(),
            })
            .collect()
    }

    #[test]
    fn draft_roundtrip_and_commit_creates_full_version() {
        let fixture = Fixture::new("roundtrip");
        let task = ready_task(fixture.work());
        let saved = draft_save(
            fixture.work(),
            &DraftSaveRequest {
                writing_id: task.writing_id.clone(),
                base_version: 1,
                sections: sections(&[(1, "第一段虚构内容。\n\n第二段虚构内容。"), (2, "第二章虚构内容。")]),
            },
            NOW + 5.0,
        )
        .unwrap();
        assert_eq!(saved.section_count, 2);
        assert_eq!(saved.base_version, 1);
        assert_eq!(saved.current_version, 1);
        assert!(!saved.has_conflict);

        let got = draft_get(fixture.work(), &task.writing_id).unwrap();
        assert!(!got.has_conflict);
        assert_eq!(got.current_version, 1);
        assert_eq!(got.sections.len(), 2);
        assert_eq!(
            got.draft.as_ref().map(|draft| draft.sections.len()),
            Some(2),
            "界面按 draft.sections 读取草稿"
        );

        let entry = draft_commit(
            fixture.work(),
            &DraftCommitRequest {
                writing_id: task.writing_id.clone(),
                note: Some("草稿提交测试".to_string()),
            },
            NOW + 6.0,
        )
        .unwrap();
        assert_eq!(entry.version, 2);
        assert_eq!(entry.scope, VersionScope::Full);
        assert_eq!(entry.source, VersionSource::User);
        assert_eq!(entry.note, "草稿提交测试");
        assert!(!draft_path(fixture.work(), &task.writing_id).unwrap().exists());
        let body = document_store::read_body(fixture.work(), &task.writing_id)
            .unwrap()
            .unwrap();
        assert!(body.contains("第一段虚构内容"), "{body}");
        assert!(body.contains("第二章虚构内容"), "{body}");
    }

    #[test]
    fn save_and_commit_reject_version_conflict_with_draft_time() {
        let fixture = Fixture::new("conflict");
        let task = ready_task(fixture.work());
        let saved = draft_save(
            fixture.work(),
            &DraftSaveRequest {
                writing_id: task.writing_id.clone(),
                base_version: 1,
                sections: sections(&[(1, "草稿正文。")]),
            },
            NOW + 5.0,
        )
        .unwrap();
        let external = SnapshotSpec {
            scope: VersionScope::Full,
            source: VersionSource::User,
            label: "external",
            note: "外部版本",
        };
        document_store::save_with_snapshot(
            fixture.work(),
            &task.writing_id,
            &external,
            "# 外部标题\n\n## 1. 正文\n\n外部正文。",
            NOW + 6.0,
        )
        .unwrap();
        let cost = draft_save(
            fixture.work(),
            &DraftSaveRequest {
                writing_id: task.writing_id.clone(),
                base_version: 1,
                sections: sections(&[(1, "较新的草稿。")]),
            },
            NOW + 7.0,
        )
        .unwrap_err();
        assert!(cost.contains("current_version=2"), "{cost}");
        assert!(cost.contains(&saved.updated_at), "{cost}");
        let commit = draft_commit(
            fixture.work(),
            &DraftCommitRequest {
                writing_id: task.writing_id.clone(),
                note: None,
            },
            NOW + 8.0,
        )
        .unwrap_err();
        assert!(commit.contains("current_version=2"), "{commit}");
        assert!(commit.contains(&saved.updated_at), "{commit}");
    }

    #[test]
    fn section_outside_outline_is_rejected() {
        let fixture = Fixture::new("outside");
        let task = ready_task(fixture.work());
        let error = draft_save(
            fixture.work(),
            &DraftSaveRequest {
                writing_id: task.writing_id.clone(),
                base_version: 1,
                sections: sections(&[(99, "越界内容。")]),
            },
            NOW + 5.0,
        )
        .unwrap_err();
        assert!(error.contains("大纲之外"), "{error}");
        assert!(error.contains("99"), "{error}");
    }

    #[test]
    fn empty_commit_is_rejected() {
        let fixture = Fixture::new("empty");
        let task = ready_task(fixture.work());
        draft_save(
            fixture.work(),
            &DraftSaveRequest {
                writing_id: task.writing_id.clone(),
                base_version: 1,
                sections: sections(&[(1, "")]),
            },
            NOW + 5.0,
        )
        .unwrap();
        let error = draft_commit(
            fixture.work(),
            &DraftCommitRequest {
                writing_id: task.writing_id.clone(),
                note: None,
            },
            NOW + 6.0,
        )
        .unwrap_err();
        assert!(error.contains("正文为空"), "{error}");
    }

    #[test]
    fn discard_removes_draft_and_reports_receipt() {
        let fixture = Fixture::new("discard");
        let task = ready_task(fixture.work());
        draft_save(
            fixture.work(),
            &DraftSaveRequest {
                writing_id: task.writing_id.clone(),
                base_version: 1,
                sections: sections(&[(1, "待丢弃草稿。")]),
            },
            NOW + 5.0,
        )
        .unwrap();
        let discarded = draft_discard(fixture.work(), &task.writing_id, NOW + 6.0).unwrap();
        assert!(discarded.discarded);
        let got = draft_get(fixture.work(), &task.writing_id).unwrap();
        assert!(got.sections.is_empty());
        assert!(!got.has_conflict);
        let again = draft_discard(fixture.work(), &task.writing_id, NOW + 7.0).unwrap();
        assert!(!again.discarded);
    }

    #[test]
    fn old_task_without_outline_returns_empty_draft() {
        let fixture = Fixture::new("old-task");
        let task = writing_store::create_writing_task(
            fixture.work(),
            &base_task_draft(),
            NOW,
        )
        .unwrap();
        let got = draft_get(fixture.work(), &task.writing_id).unwrap();
        assert!(got.sections.is_empty());
        assert_eq!(got.current_version, 0);
        assert_eq!(got.base_version, 0);
        assert!(!got.has_conflict);
    }

    #[test]
    fn quick_start_creates_single_section_and_three_transitions() {
        let fixture = Fixture::new("quick");
        let task = quick_start(
            fixture.work(),
            &QuickStartRequest {
                seed_text: Some("完成试点验收。后续补齐材料。".to_string()),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        assert_eq!(task.status, writing_store::STATUS_WRITING);
        assert!(task.quick_start);
        assert_eq!(task.title, QUICK_START_TITLE);
        assert_eq!(task.document_type, QUICK_START_DOCUMENT_TYPE);
        let quick_records = task
            .status_records
            .iter()
            .filter(|record| record.reason == QUICK_START_REASON)
            .count();
        assert_eq!(quick_records, 3, "{:?}", task.status_records);

        let confirmed =
            crate::writing_outline::read_confirmed_outline(fixture.work(), &task.writing_id)
                .unwrap();
        assert_eq!(confirmed.outline.sections.len(), 1);
        let section = &confirmed.outline.sections[0];
        assert_eq!(section.no, 1);
        assert_eq!(section.heading, QUICK_START_SECTION_HEADING);
        assert_eq!(section.expected_words, QUICK_START_EXPECTED_WORDS);
        assert_eq!(section.focus, "完成试点验收。");

        let got = draft_get(fixture.work(), &task.writing_id).unwrap();
        assert!(got.sections.is_empty());
        assert_eq!(got.current_version, 1);
        assert!(!got.has_conflict);
    }

    #[test]
    fn quick_start_honors_title_and_document_type() {
        let fixture = Fixture::new("quick-custom");
        let task = quick_start(
            fixture.work(),
            &QuickStartRequest {
                title: Some("虚构专题稿".to_string()),
                document_type: Some(writing_store::TYPE_SPECIAL_REPORT.to_string()),
                seed_text: Some("虚构首句；第二句。".to_string()),
            },
            NOW,
        )
        .unwrap();
        assert_eq!(task.title, "虚构专题稿");
        assert_eq!(task.document_type, writing_store::TYPE_SPECIAL_REPORT);
        let confirmed =
            crate::writing_outline::read_confirmed_outline(fixture.work(), &task.writing_id)
                .unwrap();
        assert_eq!(confirmed.outline.sections.len(), 1);
        assert_eq!(confirmed.outline.writing_purpose, "虚构首句；第二句。");
    }
}

