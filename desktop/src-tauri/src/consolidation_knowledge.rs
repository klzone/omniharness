//! Knowledge Consolidation 增量整合引擎（Plan 5）。
//!
//! 宿主承担确定性编排：读取 Plan 2 暂存的原子知识 → 词法检索相关 Wiki 页 →
//! 输出可交给整合模型的输入 → 校验模型产出的 kplan → low/normal 经
//! `wiki_writer::apply_wiki_update` 逐个执行，critical 转 `knowledge_review`
//! 操作级审核 → 同步索引、跑过期检查 → 落整合报告与治理记录。
//!
//! 边界：
//!   * 只调用 `wiki_writer`，不复制其写入、版本与幂等语义；
//!   * kplan 的 target 必须通过 `wiki_writer::validate_wiki_target`，raw/ 与
//!     inbox/ 永远拒绝；
//!   * 模型只产计划，不写文件；本模块只接受已校验的 JSON 计划。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::knowledge_ingest::{AtomRecord, ATOM_STAGING_DIR};
use crate::{knowledge_governance, knowledge_quality, knowledge_review, knowledge_vault,
            profile_rules::RulePolicy, vault_search, vault_write, wiki_page, wiki_writer};

pub const KPLAN_SCHEMA: &str = "omnidesk.kplan.v1";
pub const CONSOLIDATION_PLAN_SCHEMA: &str = "omnidesk.consolidation-plan.v1";
/// 整合任务输入与计划状态落盘目录（知识库根内）。
pub const CONSOLIDATE_STAGING_DIR: &str = "staging/kb-consolidate";
pub const CONSOLIDATION_PLAN_FILE: &str = "consolidation_plan.json";

pub const OP_CREATE_PAGE: &str = "create_page";
pub const OP_APPEND_SECTION: &str = "append_section";
pub const OP_UPDATE_SECTION: &str = "update_section";
pub const OP_ADD_SOURCE_REF: &str = "add_source_ref";
pub const OP_ADD_CASE: &str = "add_case";
pub const OP_ADD_RELATION: &str = "add_relation";
pub const OP_MARK_OUTDATED: &str = "mark_outdated";
pub const OP_MARK_CONFLICT: &str = "mark_conflict";
pub const OP_SPLIT_PAGE: &str = "split_page";
pub const OP_MERGE_PAGES: &str = "merge_pages";
pub const OP_RESTRUCTURE: &str = "restructure";

/// v1 允许的 11 个操作。任何其它 op（含 delete_page）在计划校验阶段拒绝。
pub const KPLAN_OPS: &[&str] = &[
    OP_CREATE_PAGE,
    OP_APPEND_SECTION,
    OP_UPDATE_SECTION,
    OP_ADD_SOURCE_REF,
    OP_ADD_CASE,
    OP_ADD_RELATION,
    OP_MARK_OUTDATED,
    OP_MARK_CONFLICT,
    OP_SPLIT_PAGE,
    OP_MERGE_PAGES,
    OP_RESTRUCTURE,
];

pub const RISK_LOW: &str = "low";
pub const RISK_NORMAL: &str = "normal";
pub const RISK_CRITICAL: &str = "critical";
pub const KPLAN_RISKS: &[&str] = &[RISK_LOW, RISK_NORMAL, RISK_CRITICAL];

/// 删除类没有进入 v1 操作白名单：删除意图必须改写为 mark_outdated 保留历史，
/// 或由 split/merge 计划处理。这里保留风险映射，供未来显式启用时仍按 critical
/// 处理，但 `validate_kplan` 会先因不在白名单而拒绝。
pub const OP_DELETE_PAGE_RESERVED: &str = "delete_page";

pub const KPLAN_MAX_OPERATIONS: usize = 200;
pub const RELATED_MAX_PAGES: usize = 8;
pub const RELATED_MAX_CHARS: usize = 48_000;

/// 触及定义段或核心结论段的内容标记。`update_section` 命中任一即 critical。
pub const CRITICAL_SECTION_MARKERS: &[&str] = &[
    "一句话定义",
    "## 定义",
    "## 结论",
    "## 核心结论",
    "核心结论",
    "结论：",
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KplanOperation {
    #[serde(default)]
    pub op_id: String,
    #[serde(default)]
    pub op: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub risk: String,
    #[serde(default)]
    pub atom_ids: Vec<String>,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub replaces: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kplan {
    #[serde(default)]
    pub schema: String,
    #[serde(default)]
    pub batch_id: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub plan_id: String,
    #[serde(default)]
    pub operations: Vec<KplanOperation>,
    #[serde(default)]
    pub source_atoms_file: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KplanRejection {
    pub op_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct KplanValidation {
    pub ok: bool,
    pub kplan: Option<Kplan>,
    pub rejected: Vec<KplanRejection>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelatedWikiPage {
    pub path: String,
    pub sha256: String,
    pub wiki_type: String,
    pub content: String,
    pub matched_terms: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsolidationPlanFile {
    pub schema: String,
    pub batch_id: String,
    pub created_at: String,
    pub fingerprint: String,
    pub status: String,
    pub source_atoms_file: String,
    pub atoms: Vec<AtomRecord>,
    pub related_pages: Vec<RelatedWikiPage>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsolidationPrepareResult {
    pub ok: bool,
    pub skipped: bool,
    pub batch_id: String,
    pub fingerprint: String,
    pub plan_path: String,
    pub source_atoms_file: String,
    pub atoms: Vec<AtomRecord>,
    pub related_pages: Vec<RelatedWikiPage>,
    pub op_whitelist: Vec<String>,
    pub risk_policy: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ConsolidationCounts {
    pub low: usize,
    pub normal: usize,
    pub critical: usize,
    pub created: usize,
    pub updated: usize,
    pub conflict_staged: usize,
    pub failed: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsolidationDiff {
    pub op_id: String,
    pub op: String,
    pub target: String,
    pub status: String,
    pub action: String,
    pub old_sha256: String,
    pub new_sha256: String,
    pub diff_summary: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsolidationFailure {
    pub op_id: String,
    pub target: String,
    pub reason: String,
}

/// Plan 8：整合报告只读汇总。只统计 .history 里的 consolidation-*.json。
#[derive(Debug, Clone, Default, Serialize)]
pub struct ConsolidationFailureSummary {
    pub reports: usize,
    pub failed_batches: usize,
    pub failed_operations: usize,
    pub latest: Vec<ConsolidationFailureBatch>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ConsolidationFailureBatch {
    pub batch_id: String,
    pub created_at: String,
    pub failed: usize,
    pub failures: Vec<ConsolidationFailure>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsolidationApplyReport {
    pub ok: bool,
    pub batch_id: String,
    pub plan_id: String,
    pub created_at: String,
    pub source_atoms_file: String,
    pub counts: ConsolidationCounts,
    pub diffs: Vec<ConsolidationDiff>,
    pub failures: Vec<ConsolidationFailure>,
    pub staged_reviews: Vec<String>,
    pub report_path: String,
    pub kplan_sha256: String,
    pub index_synced: bool,
    pub index_issue: Option<String>,
    pub quality_expired: usize,
    pub quality_issue: Option<String>,
    /// Plan 7：本次 target 页及一跳邻接的审计清单（additive）。
    #[serde(default)]
    pub issues: Vec<knowledge_quality::AuditIssue>,
    pub governance_recorded: bool,
    pub governance_error: Option<String>,
    pub report_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReviewedOperationOutcome {
    pub ok: bool,
    pub op_id: String,
    pub target: String,
    pub action: String,
    pub already_applied: bool,
    pub new_sha256: String,
    pub diff_summary: String,
}

/// 操作对应的风险等级；未知操作返回 None。
///
/// `update_section` 由内容决定：命中「一句话定义」或核心结论段即 critical。
pub fn expected_risk(op: &str, content: &str) -> Option<&'static str> {
    match op.trim() {
        OP_ADD_SOURCE_REF | OP_ADD_RELATION => Some(RISK_LOW),
        OP_CREATE_PAGE | OP_APPEND_SECTION | OP_ADD_CASE | OP_MARK_OUTDATED => {
            Some(RISK_NORMAL)
        }
        OP_UPDATE_SECTION => Some(classify_section_risk(content)),
        OP_MARK_CONFLICT | OP_SPLIT_PAGE | OP_MERGE_PAGES | OP_RESTRUCTURE
        | OP_DELETE_PAGE_RESERVED => Some(RISK_CRITICAL),
        _ => None,
    }
}

/// 定义段 / 核心结论段判定。只读内容，不访问文件系统。
pub fn classify_section_risk(content: &str) -> &'static str {
    if CRITICAL_SECTION_MARKERS
        .iter()
        .any(|marker| content.contains(marker))
    {
        RISK_CRITICAL
    } else {
        RISK_NORMAL
    }
}

fn normalized_batch_path(batch_id: &str) -> String {
    format!("{ATOM_STAGING_DIR}/{batch_id}.json")
}

fn looks_like_full_page(content: &str) -> bool {
    let text = content.replace("\r\n", "\n");
    if !text.starts_with("---\n") {
        return false;
    }
    text.lines()
        .skip(1)
        .any(|line| line.trim_end() == "---")
}

fn valid_op_id(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 120
        && trimmed.starts_with("op-")
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 校验一份 kplan。规则与 engine 侧 `validate_kplan` 保持一致。
///
/// 纯函数，不读文件系统；`create_page` 的目标是否已存在由执行阶段二次确认。
pub fn validate_kplan(value: &Value, expected_batch: &str, atom_ids: &[String]) -> KplanValidation {
    let mut report = KplanValidation::default();
    let Some(schema) = value.get("schema").and_then(Value::as_str) else {
        report.errors.push("模型输出缺少 schema".to_string());
        return report;
    };
    if schema.trim() != KPLAN_SCHEMA {
        report
            .errors
            .push(format!("schema 不是 {KPLAN_SCHEMA}：{schema}"));
        return report;
    }
    let kplan: Kplan = match serde_json::from_value(value.clone()) {
        Ok(kplan) => kplan,
        Err(e) => {
            report
                .errors
                .push(format!("kplan 结构不符合约定：{e}"));
            return report;
        }
    };
    if kplan.batch_id.trim() != expected_batch.trim() {
        report.errors.push(format!(
            "kplan batch_id 与本批不一致：{} / {expected_batch}",
            kplan.batch_id
        ));
    }
    if kplan.plan_id.trim().is_empty() {
        report.errors.push("plan_id 不能为空".to_string());
    }
    let expected_atoms = normalized_batch_path(expected_batch);
    if kplan.source_atoms_file.trim() != expected_atoms {
        report.errors.push(format!(
            "source_atoms_file 必须指向本批暂存：{} / {expected_atoms}",
            kplan.source_atoms_file
        ));
    }
    if kplan.operations.is_empty() {
        report.errors.push("operations 为空，本批没有整合动作".to_string());
    }
    if kplan.operations.len() > KPLAN_MAX_OPERATIONS {
        report.errors.push(format!(
            "operations {} 个，超过单批上限 {KPLAN_MAX_OPERATIONS}",
            kplan.operations.len()
        ));
    }
    let atom_set: Vec<&str> = atom_ids.iter().map(|id| id.trim()).collect();
    let mut seen_op_ids: Vec<String> = Vec::new();
    let mut accepted: Vec<KplanOperation> = Vec::new();
    for (index, op) in kplan.operations.iter().enumerate() {
        let label = if op.op_id.trim().is_empty() {
            format!("operations[{index}]")
        } else {
            op.op_id.trim().to_string()
        };
        let op_name = op.op.trim();
        if !KPLAN_OPS.contains(&op_name) {
            report.rejected.push(KplanRejection {
                op_id: label,
                reason: format!("op 不在白名单：{op_name}"),
            });
            continue;
        }
        if !valid_op_id(&op.op_id) {
            report.rejected.push(KplanRejection {
                op_id: label,
                reason: "op_id 必须以 op- 开头且只含字母数字/短横线/下划线".to_string(),
            });
            continue;
        }
        let op_id = op.op_id.trim().to_string();
        if seen_op_ids.iter().any(|seen| seen == &op_id) {
            report.rejected.push(KplanRejection {
                op_id,
                reason: "op_id 重复".to_string(),
            });
            continue;
        }
        let target = match wiki_writer::validate_wiki_target(&op.target) {
            Ok(target) => target,
            Err(e) => {
                report.rejected.push(KplanRejection {
                    op_id,
                    reason: format!("target 越界：{e}"),
                });
                continue;
            }
        };
        let content = op.content.trim();
        if content.is_empty() {
            report.rejected.push(KplanRejection {
                op_id,
                reason: "content 不能为空".to_string(),
            });
            continue;
        }
        if op_name == OP_CREATE_PAGE && !looks_like_full_page(content) {
            report.rejected.push(KplanRejection {
                op_id,
                reason: "create_page 的 content 必须是含 frontmatter 的整页内容".to_string(),
            });
            continue;
        }
        if op_name == OP_UPDATE_SECTION && !content.starts_with("## ") {
            report.rejected.push(KplanRejection {
                op_id,
                reason: "update_section 的 content 必须以 `## 小节标题` 开头".to_string(),
            });
            continue;
        }
        if matches!(op_name, OP_SPLIT_PAGE | OP_MERGE_PAGES | OP_RESTRUCTURE)
            && !looks_like_full_page(content)
        {
            report.rejected.push(KplanRejection {
                op_id,
                reason: format!("{op_name} 的 content 必须是包含 frontmatter 的结果页全文"),
            });
            continue;
        }
        let risk = op.risk.trim();
        if !KPLAN_RISKS.contains(&risk) {
            report.rejected.push(KplanRejection {
                op_id,
                reason: format!("risk 不在 low/normal/critical：{risk}"),
            });
            continue;
        }
        let expected = expected_risk(op_name, content).unwrap_or(RISK_CRITICAL);
        if risk != expected {
            report.rejected.push(KplanRejection {
                op_id,
                reason: format!("risk 与操作不匹配：{op_name} 应为 {expected}，实际 {risk}"),
            });
            continue;
        }
        if op.reason.trim().is_empty() {
            report.rejected.push(KplanRejection {
                op_id,
                reason: "reason 不能为空".to_string(),
            });
            continue;
        }
        if op.atom_ids.is_empty() {
            report.rejected.push(KplanRejection {
                op_id,
                reason: "atom_ids 不能为空".to_string(),
            });
            continue;
        }
        let missing: Vec<String> = op
            .atom_ids
            .iter()
            .map(|id| id.trim().to_string())
            .filter(|id| !atom_set.iter().any(|known| *known == id))
            .collect();
        if !missing.is_empty() {
            report.rejected.push(KplanRejection {
                op_id,
                reason: format!("atom_ids 不在暂存中：{}", missing.join("、")),
            });
            continue;
        }
        seen_op_ids.push(op_id.clone());
        accepted.push(KplanOperation {
            op_id,
            op: op_name.to_string(),
            target,
            risk: risk.to_string(),
            atom_ids: op.atom_ids.clone(),
            content: op.content.clone(),
            reason: op.reason.trim().to_string(),
            replaces: op.replaces.clone(),
        });
    }
    let ok = !accepted.is_empty()
        && report.rejected.is_empty()
        && report.errors.is_empty()
        && accepted.len() == kplan.operations.len();
    if ok {
        let mut accepted_kplan = kplan;
        accepted_kplan.operations = accepted;
        report.kplan = Some(accepted_kplan);
    }
    report.ok = ok;
    report
}

fn sha_text(text: &str) -> String {
    crate::sha256::sha256_hex(text.as_bytes())
}

fn ensure_staging_batch_dir(root: &Path, batch_id: &str) -> Result<PathBuf, String> {
    let root = knowledge_vault::assert_vault_root_allowed(root, None)?;
    let mut current = root;
    for name in ["staging", "kb-consolidate", batch_id] {
        let dir = current.join(name);
        match fs::symlink_metadata(&dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("整合计划目录不能是符号链接：{}", dir.display()));
                }
                if !meta.is_dir() {
                    return Err(format!("整合计划路径不是目录：{}", dir.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&dir)
                    .map_err(|e| format!("创建整合计划目录失败（{}）：{}", dir.display(), e))?;
                let meta = fs::symlink_metadata(&dir)
                    .map_err(|e| format!("无法确认整合计划目录（{}）：{}", dir.display(), e))?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(format!("整合计划路径不是普通目录：{}", dir.display()));
                }
            }
            Err(e) => {
                return Err(format!("无法确认整合计划目录（{}）：{}", dir.display(), e))
            }
        }
        current = dir;
    }
    Ok(current)
}

fn plan_rel(batch_id: &str) -> String {
    format!("{CONSOLIDATE_STAGING_DIR}/{batch_id}/{CONSOLIDATION_PLAN_FILE}")
}

fn related_fingerprint(atoms_text: &str, pages: &[RelatedWikiPage]) -> String {
    let mut basis = String::from(atoms_text.trim_end());
    basis.push('\n');
    for page in pages {
        basis.push_str(&format!("{}|{}\n", page.path, page.sha256));
    }
    sha_text(&basis)
}

fn is_wiki_page_path(path: &str) -> Option<&'static str> {
    let kind = wiki_page::infer_wiki_type(path)?;
    wiki_page::WIKI_TYPES.contains(&kind).then_some(kind)
}

fn term_key(value: &str) -> String {
    value.trim().to_lowercase()
}

/// 按 atoms 的 topics / entities 做词法检索，并补充主题/实体页文件名匹配。
fn find_related_pages(
    root: &Path,
    atoms: &[AtomRecord],
    warnings: &mut Vec<String>,
) -> Result<Vec<RelatedWikiPage>, String> {
    let mut terms: Vec<String> = atoms
        .iter()
        .flat_map(|atom| atom.topics.iter().chain(atom.entities.iter()))
        .map(|term| term.trim().to_string())
        .filter(|term| !term.is_empty())
        .collect();
    terms.sort_by_key(|term| term_key(term));
    terms.dedup_by(|a, b| term_key(a) == term_key(b));
    if terms.is_empty() {
        warnings.push("atoms 没有 topics/entities，未检索相关 Wiki 页".to_string());
        return Ok(Vec::new());
    }

    let scan = knowledge_vault::scan_vault(root, None)?;
    let mut candidates: Vec<(String, String, String)> = Vec::new();
    for file in &scan.files {
        if file.kind != "note" {
            continue;
        }
        let Some(kind) = is_wiki_page_path(&file.relative_path) else {
            continue;
        };
        let stem = file.file_name.rsplit_once('.').map_or(file.file_name.as_str(), |(stem, _)| stem);
        candidates.push((file.relative_path.clone(), stem.to_string(), kind.to_string()));
    }

    let mut scored: BTreeMap<String, (usize, Vec<String>, String, String)> = BTreeMap::new();
    for term in &terms {
        let response = vault_search::search_vault(
            root,
            &vault_search::SearchQuery {
                keyword: term.clone(),
                ..Default::default()
            },
        )?;
        for hit in response.hits {
            if !candidates.iter().any(|(path, _, _)| path == &hit.relative_path) {
                continue;
            }
            let entry = scored.entry(hit.relative_path.clone()).or_insert_with(|| {
                let meta = candidates
                    .iter()
                    .find(|(path, _, _)| path == &hit.relative_path)
                    .expect("candidate path");
                (0, Vec::new(), meta.1.clone(), meta.2.clone())
            });
            entry.0 += 1;
            if !entry.1.iter().any(|known| term_key(known) == term_key(term)) {
                entry.1.push(term.clone());
            }
        }
        let lowered = term_key(term);
        for (path, stem, kind) in &candidates {
            if !term_key(stem).contains(&lowered) {
                continue;
            }
            let entry = scored.entry(path.clone()).or_insert_with(|| {
                (0, Vec::new(), stem.clone(), kind.clone())
            });
            entry.0 += 2;
            if !entry.1.iter().any(|known| term_key(known) == term_key(term)) {
                entry.1.push(term.clone());
            }
        }
    }

    let mut ranked: Vec<(String, usize, Vec<String>, String)> = scored
        .into_iter()
        .map(|(path, (score, matched, _, kind))| (path, score, matched, kind))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut pages: Vec<RelatedWikiPage> = Vec::new();
    let mut total_chars = 0usize;
    for (path, _, mut matched, _) in ranked {
        if pages.len() >= RELATED_MAX_PAGES {
            warnings.push(format!(
                "相关 Wiki 页超过 {RELATED_MAX_PAGES} 个，其余未注入"
            ));
            break;
        }
        let note = match knowledge_vault::read_vault_note(root, &path) {
            Ok(note) => note,
            Err(e) => {
                warnings.push(format!("读取相关页失败（{path}）：{e}"));
                continue;
            }
        };
        let chars = note.content.chars().count();
        if total_chars + chars > RELATED_MAX_CHARS {
            warnings.push(format!("相关页注入超过 {RELATED_MAX_CHARS} 字，{path} 起未注入"));
            break;
        }
        total_chars += chars;
        let doc = crate::vault_note::parse_note(&note.content);
        let kind = wiki_page::resolve_wiki_type(&path, &doc);
        matched.sort_by_key(|term| term_key(term));
        pages.push(RelatedWikiPage {
            path,
            sha256: note.sha256,
            wiki_type: kind,
            content: note.content,
            matched_terms: matched,
        });
    }
    Ok(pages)
}

/// 读取一批 atom 暂存，检索相关 Wiki 页，落 `consolidation_plan.json`。
///
/// 幂等：同 batch + 同内容指纹（atom 文件 + 相关页 sha）直接返回 skipped，
/// 不重写计划文件。
pub fn prepare_consolidation(
    root: &Path,
    batch_id: &str,
    created_at: &str,
) -> Result<ConsolidationPrepareResult, String> {
    let staging = crate::knowledge_ingest::read_atom_staging(root, batch_id)?;
    let batch_id = staging.batch_id.clone();
    let source_atoms_file = normalized_batch_path(&batch_id);
    let atoms_text = fs::read_to_string(root.join(&source_atoms_file))
        .map_err(|e| format!("读取 atom 暂存失败（{source_atoms_file}）：{e}"))?;
    let mut warnings: Vec<String> = Vec::new();
    let related_pages = find_related_pages(root, &staging.atoms, &mut warnings)?;
    let fingerprint = related_fingerprint(&atoms_text, &related_pages);
    let plan_relative = plan_rel(&batch_id);
    let plan_path = root.join(&plan_relative);

    if plan_path.is_file() {
        if let Ok(text) = fs::read_to_string(&plan_path) {
            if let Ok(existing) = serde_json::from_str::<ConsolidationPlanFile>(&text) {
                if existing.schema == CONSOLIDATION_PLAN_SCHEMA
                    && existing.batch_id == batch_id
                    && existing.fingerprint == fingerprint
                {
                    return Ok(ConsolidationPrepareResult {
                        ok: true,
                        skipped: true,
                        batch_id,
                        fingerprint,
                        plan_path: plan_relative,
                        source_atoms_file,
                        atoms: existing.atoms,
                        related_pages: existing.related_pages,
                        op_whitelist: KPLAN_OPS.iter().map(|op| op.to_string()).collect(),
                        risk_policy: risk_policy_lines(),
                        warnings: existing.warnings,
                    });
                }
            }
        }
    }

    let plan = ConsolidationPlanFile {
        schema: CONSOLIDATION_PLAN_SCHEMA.to_string(),
        batch_id: batch_id.clone(),
        created_at: created_at.trim().to_string(),
        fingerprint: fingerprint.clone(),
        status: "prepared".to_string(),
        source_atoms_file: source_atoms_file.clone(),
        atoms: staging.atoms.clone(),
        related_pages: related_pages.clone(),
        warnings: warnings.clone(),
    };
    let mut serialized = serde_json::to_string_pretty(&plan)
        .map_err(|e| format!("序列化整合计划失败：{e}"))?;
    serialized.push('\n');
    ensure_staging_batch_dir(root, &batch_id)?;
    if plan_path.exists() {
        let current = fs::read_to_string(&plan_path)
            .map_err(|e| format!("读取已有整合计划失败：{e}"))?;
        let expected = vault_write::content_sha256(&current);
        vault_write::save_data_file(root, &plan_relative, &serialized, &expected)
            .map_err(|e| format!("更新整合计划失败：{e}"))?;
    } else {
        vault_write::create_data_file(root, &plan_relative, &serialized)
            .map_err(|e| format!("写入整合计划失败：{e}"))?;
    }

    Ok(ConsolidationPrepareResult {
        ok: true,
        skipped: false,
        batch_id,
        fingerprint,
        plan_path: plan_relative,
        source_atoms_file,
        atoms: staging.atoms,
        related_pages,
        op_whitelist: KPLAN_OPS.iter().map(|op| op.to_string()).collect(),
        risk_policy: risk_policy_lines(),
        warnings,
    })
}

fn risk_policy_lines() -> Vec<String> {
    vec![
        "low：add_source_ref、add_relation（纯引用/关联，不改结论）".to_string(),
        "normal：create_page、append_section、add_case、update_section（非核心段）、mark_outdated".to_string(),
        "critical：mark_conflict、split_page、merge_pages、restructure；update_section 命中一句话定义或核心结论段".to_string(),
    ]
}

fn append_block(page: &str, content: &str) -> String {
    let mut out = page.replace("\r\n", "\n").trim_end().to_string();
    out.push_str("\n\n");
    out.push_str(content.trim());
    out.push('\n');
    out
}

fn upsert_section(page: &str, section: &str, content: &str) -> String {
    let normalized = page.replace("\r\n", "\n");
    let mut lines: Vec<String> = normalized.lines().map(str::to_string).collect();
    let heading = format!("## {section}");
    let content_lines: Vec<String> = content.trim().lines().map(str::to_string).collect();
    if let Some(pos) = lines.iter().position(|line| line.trim() == heading) {
        let mut end = pos + 1;
        while end < lines.len() && !lines[end].trim_start().starts_with("## ") {
            end += 1;
        }
        let mut insert = end;
        while insert > pos + 1 && lines[insert - 1].trim().is_empty() {
            insert -= 1;
        }
        let mut block: Vec<String> = Vec::new();
        if insert > pos + 1 {
            block.push(String::new());
        }
        block.extend(content_lines);
        if end < lines.len() {
            block.push(String::new());
        }
        lines.splice(insert..insert, block);
    } else {
        while lines.last().map(|line| line.trim().is_empty()).unwrap_or(false) {
            lines.pop();
        }
        lines.push(String::new());
        lines.push(heading);
        lines.extend(content_lines);
    }
    let mut out = lines.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn replace_section(page: &str, content: &str) -> Result<String, String> {
    let normalized = page.replace("\r\n", "\n");
    let lines: Vec<String> = normalized.lines().map(str::to_string).collect();
    let replacement: Vec<String> = content.trim().lines().map(str::to_string).collect();
    let heading = replacement
        .first()
        .map(|line| line.trim().to_string())
        .ok_or_else(|| "update_section 的 content 为空".to_string())?;
    let Some(pos) = lines.iter().position(|line| line.trim() == heading) else {
        return Err(format!("目标页没有小节「{heading}」，update_section 无法替换"));
    };
    let mut end = pos + 1;
    while end < lines.len() && !lines[end].trim_start().starts_with("## ") {
        end += 1;
    }
    let mut next: Vec<String> = lines[..pos].to_vec();
    next.extend(replacement);
    if end < lines.len() {
        next.push(String::new());
    }
    next.extend(lines[end..].iter().cloned());
    let mut out = next.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

fn compose_operation_content(op: &KplanOperation, current: &str) -> Result<String, String> {
    match op.op.as_str() {
        OP_APPEND_SECTION => Ok(append_block(current, &op.content)),
        OP_UPDATE_SECTION => replace_section(current, &op.content),
        OP_ADD_SOURCE_REF => Ok(upsert_section(current, "来源", &op.content)),
        OP_ADD_RELATION => Ok(upsert_section(current, "相关", &op.content)),
        OP_ADD_CASE => Ok(upsert_section(current, "案例", &op.content)),
        OP_MARK_OUTDATED => Ok(upsert_section(current, "历史", &op.content)),
        OP_MARK_CONFLICT => Ok(upsert_section(current, "不同观点", &op.content)),
        OP_SPLIT_PAGE | OP_MERGE_PAGES | OP_RESTRUCTURE => {
            // 结构类操作在审核通过后以完整页面正文替换目标页；目标不存在时
            // 调用方会按 create 语义处理（见 executed_op 的 create 分支）。
            if looks_like_full_page(&op.content) {
                Ok(op.content.clone())
            } else {
                Err(format!(
                    "{} 审核通过后需要完整页面正文（含 frontmatter）",
                    op.op
                ))
            }
        }
        other => Err(format!("操作 {other} 不能按增量片段执行")),
    }
}

struct OperationExecution {
    action: String,
    old_sha256: String,
    new_sha256: String,
    diff_summary: String,
    already_applied: bool,
}

fn executed_op(root: &Path, batch_id: &str, op: &KplanOperation) -> Result<Option<OperationExecution>, String> {
    let history = wiki_writer::wiki_history(root, &op.target)?;
    if let Some(entry) = history.iter().find(|entry| entry.op_id == op.op_id) {
        if entry.path != op.target {
            return Err(format!(
                "op_id {} 已用于其它目标（{}），拒绝复用",
                op.op_id, entry.path
            ));
        }
        if entry.task_id != format!("consolidation/{batch_id}") {
            return Err(format!(
                "op_id {} 已属于其它任务（{}），拒绝复用",
                op.op_id, entry.task_id
            ));
        }
        if matches!(
            op.op.as_str(),
            OP_CREATE_PAGE | OP_SPLIT_PAGE | OP_MERGE_PAGES | OP_RESTRUCTURE
        ) && vault_write::content_sha256(&op.content) != entry.new_sha256
        {
            return Err(format!(
                "op_id {} 已应用过不同内容（{}），拒绝复用",
                op.op_id, entry.new_sha256
            ));
        }
        return Ok(Some(OperationExecution {
            action: wiki_writer::ACTION_ALREADY_APPLIED.to_string(),
            old_sha256: entry.old_sha256.clone(),
            new_sha256: entry.new_sha256.clone(),
            diff_summary: entry.diff_summary.clone(),
            already_applied: true,
        }));
    }

    let structural_create = matches!(
        op.op.as_str(),
        OP_SPLIT_PAGE | OP_MERGE_PAGES | OP_RESTRUCTURE
    ) && looks_like_full_page(&op.content);
    if op.op == OP_CREATE_PAGE || structural_create {
        let target = root.join(&op.target);
        let existing = match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(format!("目标不是普通文件：{}", op.target));
                }
                true
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(format!("无法确认目标是否存在（{}）：{e}", op.target)),
        };
        if existing && op.op == OP_CREATE_PAGE {
            return Err(format!(
                "create_page 目标已存在，拒绝覆盖：{}",
                op.target
            ));
        }
        let expected = if existing {
            Some(knowledge_vault::read_vault_note(root, &op.target)?.sha256)
        } else {
            None
        };
        let operation = wiki_writer::WikiUpdateOperation {
            path: op.target.clone(),
            content: op.content.clone(),
            expected_sha256: expected,
            task_id: Some(format!("consolidation/{batch_id}")),
            op_id: Some(op.op_id.clone()),
        };
        let result = wiki_writer::apply_wiki_update(root, &operation)?;
        return Ok(Some(OperationExecution {
            action: result.action,
            old_sha256: result.old_sha256,
            new_sha256: result.new_sha256,
            diff_summary: result.diff_summary,
            already_applied: result.already_applied,
        }));
    }

    let note = knowledge_vault::read_vault_note(root, &op.target).map_err(|e| {
        format!("目标页不存在或不可读（{}）：{e}", op.target)
    })?;
    let content = compose_operation_content(op, &note.content)?;
    let operation = wiki_writer::WikiUpdateOperation {
        path: op.target.clone(),
        content,
        expected_sha256: Some(note.sha256.clone()),
        task_id: Some(format!("consolidation/{batch_id}")),
        op_id: Some(op.op_id.clone()),
    };
    let result = wiki_writer::apply_wiki_update(root, &operation)?;
    Ok(Some(OperationExecution {
        action: result.action,
        old_sha256: result.old_sha256,
        new_sha256: result.new_sha256,
        diff_summary: result.diff_summary,
        already_applied: result.already_applied,
    }))
}

fn kplan_summary_for_op(kplan: &Kplan, op: &KplanOperation) -> String {
    let summary = json!({
        "schema": KPLAN_SCHEMA,
        "batch_id": kplan.batch_id,
        "created_at": kplan.created_at,
        "plan_id": kplan.plan_id,
        "operations": [op],
        "source_atoms_file": kplan.source_atoms_file,
    });
    serde_json::to_string(&summary).unwrap_or_else(|_| "{}".to_string())
}

fn ensure_history_dir(root: &Path) -> Result<PathBuf, String> {
    let root = knowledge_vault::assert_vault_root_allowed(root, None)?;
    let mut current = root;
    for component in Path::new(wiki_writer::HISTORY_DIR).components() {
        let Component::Normal(name) = component else {
            return Err(format!("版本历史目录包含非法片段：{}", wiki_writer::HISTORY_DIR));
        };
        current.push(name);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(format!("版本历史路径不是普通目录：{}", current.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current)
                    .map_err(|e| format!("创建版本历史目录失败（{}）：{}", current.display(), e))?;
            }
            Err(e) => return Err(format!("无法确认版本历史目录：{e}")),
        }
    }
    Ok(current)
}

fn write_consolidation_report(
    root: &Path,
    report: &mut ConsolidationApplyReport,
) -> Result<(), String> {
    let dir = ensure_history_dir(root)?;
    let file_name = format!("consolidation-{}.json", report.batch_id);
    let target = dir.join(&file_name);
    let mut serialized = serde_json::to_string_pretty(report)
        .map_err(|e| format!("序列化整合报告失败：{e}"))?;
    serialized.push('\n');
    if let Ok(existing) = fs::read_to_string(&target) {
        if existing == serialized {
            return Ok(());
        }
    }
    vault_write::write_atomically(&target, serialized.as_bytes())?;
    Ok(())
}

/// 读取 .history/consolidation-*.json 的失败计数摘要。
///
/// 只读，不创建目录、不写报告；损坏或非报告文件跳过。`limit` 控制
/// 返回的最近失败批次数，计数仍统计全部报告。
pub fn consolidation_failure_summary(
    root: &Path,
    limit: usize,
) -> Result<ConsolidationFailureSummary, String> {
    let root_real = knowledge_vault::assert_vault_root_allowed(root, None)?;
    let dir = root_real.join(wiki_writer::HISTORY_DIR);
    let meta = match fs::symlink_metadata(&dir) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ConsolidationFailureSummary::default());
        }
        Err(e) => return Err(format!("无法确认版本历史目录：{e}")),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("版本历史目录不是普通目录，无法读取整合报告。".to_string());
    }

    let mut summary = ConsolidationFailureSummary::default();
    for entry in fs::read_dir(&dir).map_err(|e| format!("读取版本历史目录失败：{e}"))? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("consolidation-") || !name.ends_with(".json") {
            continue;
        }
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let Ok(text) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let batch_id = value
            .get("batch_id")
            .and_then(Value::as_str)
            .unwrap_or_else(|| name.trim_start_matches("consolidation-").trim_end_matches(".json"))
            .to_string();
        let created_at = value
            .get("created_at")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let failures: Vec<ConsolidationFailure> = value
            .get("failures")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        Some(ConsolidationFailure {
                            op_id: item.get("op_id")?.as_str()?.to_string(),
                            target: item.get("target")?.as_str()?.to_string(),
                            reason: item.get("reason")?.as_str()?.to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        summary.reports += 1;
        if failures.is_empty() {
            continue;
        }
        summary.failed_batches += 1;
        summary.failed_operations += failures.len();
        summary.latest.push(ConsolidationFailureBatch {
            batch_id,
            created_at,
            failed: failures.len(),
            failures,
        });
    }

    summary
        .latest
        .sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.batch_id.cmp(&a.batch_id)));
    summary.latest.truncate(limit.max(1));
    Ok(summary)
}

fn record_consolidation_governance(
    root: &Path,
    batch_id: &str,
    kplan_sha256: &str,
    counts: &ConsolidationCounts,
    policy: &RulePolicy,
    utc_offset_minutes: i32,
    now_unix: i64,
) -> Result<bool, String> {
    let prefix: String = kplan_sha256.chars().take(12).collect();
    let subject = format!("batch/{batch_id}");
    let existing = knowledge_governance::list_records(root, knowledge_governance::KIND_CONSOLIDATION)
        .unwrap_or_default();
    if existing
        .iter()
        .any(|record| record.action == "consolidate" && record.subject == subject && record.sha256 == prefix)
    {
        return Ok(true);
    }
    let entry = knowledge_governance::GovernanceEntry {
        action: "consolidate".to_string(),
        subject,
        sha256: kplan_sha256.to_string(),
        note: format!(
            "新建 {}；更新 {}；待审 {}；失败 {}；跳过 {}",
            counts.created, counts.updated, counts.conflict_staged, counts.failed, counts.skipped
        ),
    };
    knowledge_governance::append_record_at(
        root,
        knowledge_governance::KIND_CONSOLIDATION,
        &entry,
        policy,
        now_unix,
        utc_offset_minutes,
    )?;
    Ok(true)
}

/// 执行一份 kplan。low/normal 逐 op 写入；critical 只入审核队列。
/// 单个 op 失败不中断后续 op，失败清单写入报告。
#[allow(clippy::too_many_arguments)]
pub fn apply_consolidation(
    root: &Path,
    review_dir: &Path,
    config_dir: Option<&Path>,
    batch_id: &str,
    kplan_text: &str,
    policy: &RulePolicy,
    utc_offset_minutes: i32,
    now_unix: i64,
) -> Result<ConsolidationApplyReport, String> {
    let staging = crate::knowledge_ingest::read_atom_staging(root, batch_id)?;
    let atom_ids: Vec<String> = staging.atoms.iter().map(|atom| atom.id.clone()).collect();
    let value = crate::knowledge_ingest::parse_result_text(kplan_text)?;
    let validation = validate_kplan(&value, &staging.batch_id, &atom_ids);
    if !validation.ok {
        let mut reasons: Vec<String> = validation
            .rejected
            .iter()
            .map(|rejection| format!("{}：{}", rejection.op_id, rejection.reason))
            .collect();
        reasons.extend(validation.errors);
        return Err(format!("kplan 校验未通过：{}", reasons.join("；")));
    }
    let kplan = validation
        .kplan
        .ok_or_else(|| "kplan 校验通过但没有可用计划".to_string())?;
    let kplan_sha256 = sha_text(kplan_text.trim_end());

    let mut counts = ConsolidationCounts::default();
    let mut diffs: Vec<ConsolidationDiff> = Vec::new();
    let mut failures: Vec<ConsolidationFailure> = Vec::new();
    let mut staged_reviews: Vec<String> = Vec::new();
    let mut index_issue: Option<String> = None;
    let mut index_synced = true;

    for op in &kplan.operations {
        match op.risk.as_str() {
            RISK_LOW => counts.low += 1,
            RISK_NORMAL => counts.normal += 1,
            RISK_CRITICAL => counts.critical += 1,
            _ => {}
        }
        if op.risk == RISK_CRITICAL {
            match knowledge_review::find_consolidation_review(review_dir, &op.op_id) {
                Some(existing) => {
                    counts.skipped += 1;
                    let action = match existing.status.as_str() {
                        "approved" => "approved",
                        "rejected" => "rejected",
                        _ => "already_staged",
                    };
                    diffs.push(ConsolidationDiff {
                        op_id: op.op_id.clone(),
                        op: op.op.clone(),
                        target: op.target.clone(),
                        status: action.to_string(),
                        action: action.to_string(),
                        old_sha256: String::new(),
                        new_sha256: String::new(),
                        diff_summary: format!("审核项 {} 已存在", existing.id),
                        reason: op.reason.clone(),
                    });
                }
                None => {
                    let summary = kplan_summary_for_op(&kplan, op);
                    match knowledge_review::stage_consolidation(
                        root,
                        review_dir,
                        &kplan.batch_id,
                        &op.op_id,
                        &op.target,
                        &summary,
                        policy,
                        utc_offset_minutes,
                    ) {
                        Ok(item) => {
                            counts.conflict_staged += 1;
                            staged_reviews.push(item.id.clone());
                            diffs.push(ConsolidationDiff {
                                op_id: op.op_id.clone(),
                                op: op.op.clone(),
                                target: op.target.clone(),
                                status: "conflict_staged".to_string(),
                                action: "staged".to_string(),
                                old_sha256: String::new(),
                                new_sha256: String::new(),
                                diff_summary: format!("已进入操作级审核：{}", item.id),
                                reason: op.reason.clone(),
                            });
                        }
                        Err(e) => {
                            counts.failed += 1;
                            failures.push(ConsolidationFailure {
                                op_id: op.op_id.clone(),
                                target: op.target.clone(),
                                reason: e,
                            });
                        }
                    }
                }
            }
            continue;
        }

        match executed_op(root, &kplan.batch_id, op) {
            Ok(Some(execution)) => {
                if execution.already_applied {
                    counts.skipped += 1;
                } else if execution.action == wiki_writer::ACTION_CREATE {
                    counts.created += 1;
                } else {
                    counts.updated += 1;
                }
                diffs.push(ConsolidationDiff {
                    op_id: op.op_id.clone(),
                    op: op.op.clone(),
                    target: op.target.clone(),
                    status: if execution.already_applied {
                        "already_applied".to_string()
                    } else {
                        execution.action.clone()
                    },
                    action: execution.action,
                    old_sha256: execution.old_sha256,
                    new_sha256: execution.new_sha256,
                    diff_summary: execution.diff_summary,
                    reason: op.reason.clone(),
                });
            }
            Ok(None) => {}
            Err(e) => {
                counts.failed += 1;
                failures.push(ConsolidationFailure {
                    op_id: op.op_id.clone(),
                    target: op.target.clone(),
                    reason: e,
                });
            }
        }
    }

    if let Err(e) = crate::knowledge_ingest::sync_wiki_index(root) {
        index_synced = false;
        index_issue = Some(format!("索引刷新失败：{e}"));
    }

    let threshold = config_dir
        .map(|dir| knowledge_quality::load_config(dir).map(|config| config.expiry_days))
        .transpose();
    let (threshold, quality_issue) = match threshold {
        Ok(Some(days)) => (days, None),
        Ok(None) => (knowledge_quality::DEFAULT_EXPIRY_DAYS, None),
        Err(e) => (
            knowledge_quality::DEFAULT_EXPIRY_DAYS,
            Some(format!("质量配置读取失败，按默认阈值检查：{e}")),
        ),
    };
    let (quality_expired, quality_issue) = match knowledge_quality::check_expiry(
        root,
        now_unix,
        utc_offset_minutes,
        threshold,
    ) {
        Ok(report) => (report.expired.len(), quality_issue),
        Err(e) => (0, Some(format!("过期检查失败：{e}"))),
    };

    let audit_targets: Vec<String> = kplan
        .operations
        .iter()
        .map(|op| op.target.clone())
        .collect();
    let audit_issues = match knowledge_quality::audit_targets(
        root,
        &audit_targets,
        now_unix,
        utc_offset_minutes,
        threshold,
    ) {
        Ok(report) => report.issues,
        Err(error) => vec![knowledge_quality::AuditIssue {
            kind: knowledge_quality::AUDIT_KIND_INDEX_ISSUE.to_string(),
            severity: knowledge_quality::AUDIT_SEVERITY_WARN.to_string(),
            subject: crate::knowledge_ingest::INDEX_REL.to_string(),
            detail: format!("整合后审计失败：{error}"),
            location: crate::knowledge_ingest::INDEX_REL.to_string(),
        }],
    };

    let mut report = ConsolidationApplyReport {
        ok: failures.is_empty(),
        batch_id: kplan.batch_id.clone(),
        plan_id: kplan.plan_id.clone(),
        created_at: crate::knowledge_ingest::rfc3339_local(now_unix, utc_offset_minutes),
        source_atoms_file: kplan.source_atoms_file.clone(),
        counts,
        diffs,
        failures,
        staged_reviews,
        report_path: format!("{}/consolidation-{}.json", wiki_writer::HISTORY_DIR, kplan.batch_id),
        kplan_sha256: kplan_sha256.clone(),
        index_synced,
        index_issue,
        quality_expired,
        quality_issue,
        issues: audit_issues,
        governance_recorded: false,
        governance_error: None,
        report_error: None,
    };

    match record_consolidation_governance(
        root,
        &kplan.batch_id,
        &kplan_sha256,
        &report.counts,
        policy,
        utc_offset_minutes,
        now_unix,
    ) {
        Ok(recorded) => report.governance_recorded = recorded,
        Err(e) => report.governance_error = Some(format!("整合治理记录写入失败：{e}")),
    }
    if let Err(e) = write_consolidation_report(root, &mut report) {
        report.report_error = Some(format!("整合报告写入失败：{e}"));
    }
    Ok(report)
}

/// 审核通过后的单个 critical op 执行入口。
///
/// 重新校验 kplan 摘要与 atom 暂存，沿用同一目标白名单与幂等语义。
pub fn apply_reviewed_operation(root: &Path, value: &Value) -> Result<ReviewedOperationOutcome, String> {
    let batch_id = value
        .get("batch_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "整合审核摘要缺少 batch_id".to_string())?;
    let staging = crate::knowledge_ingest::read_atom_staging(root, batch_id)?;
    let atom_ids: Vec<String> = staging.atoms.iter().map(|atom| atom.id.clone()).collect();
    let validation = validate_kplan(value, &staging.batch_id, &atom_ids);
    if !validation.ok {
        let mut reasons: Vec<String> = validation
            .rejected
            .iter()
            .map(|rejection| format!("{}：{}", rejection.op_id, rejection.reason))
            .collect();
        reasons.extend(validation.errors);
        return Err(format!("整合审核计划复检未通过：{}", reasons.join("；")));
    }
    let kplan = validation
        .kplan
        .ok_or_else(|| "整合审核计划复检通过但没有可用操作".to_string())?;
    if kplan.operations.len() != 1 {
        return Err("整合审核项必须只包含一个操作".to_string());
    }
    let op = &kplan.operations[0];
    let execution = executed_op(root, &kplan.batch_id, op)?
        .ok_or_else(|| "整合操作没有执行结果".to_string())?;
    if let Err(e) = crate::knowledge_ingest::sync_wiki_index(root) {
        return Err(format!("整合操作已写入但索引刷新失败：{e}"));
    }
    Ok(ReviewedOperationOutcome {
        ok: true,
        op_id: op.op_id.clone(),
        target: op.target.clone(),
        action: execution.action,
        already_applied: execution.already_applied,
        new_sha256: execution.new_sha256,
        diff_summary: execution.diff_summary,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge_ingest::{stage_atom_batch, ATOM_SCHEMA};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const BATCH: &str = "b-20261201-01";
    const ATOM_ONE: &str = "atom-b-20261201-01-01";
    const DIR_PAGE: &str = "知识库/主题/专项检查.md";

    struct Fixture {
        root: PathBuf,
        review_dir: PathBuf,
        keep_root: bool,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicUsize = AtomicUsize::new(0);
            let base = std::env::temp_dir().join(format!(
                "omnidesk-consolidation-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(&base).unwrap();
            crate::knowledge_ingest::init_vault(&base).unwrap();
            let review_dir = knowledge_review::dir(&base.join("app-state"));
            Self {
                root: base,
                review_dir,
                keep_root: false,
            }
        }

        fn seed_atoms(&self, topics: Vec<&str>, entities: Vec<&str>) {
            let atoms = json!([
                {
                    "id": ATOM_ONE,
                    "type": "fact",
                    "title": "合成专项检查频次",
                    "content": "一类单位每季度不少于一次。",
                    "source_id": "src-aaaaaaaaaaaa",
                    "locator": "第三章 第12条",
                    "topics": topics,
                    "entities": entities,
                    "evidence": "source",
                    "created_at": "2026-12-01T10:00:00+08:00"
                }
            ]);
            let outcome = stage_atom_batch(
                &self.root,
                BATCH,
                &vault_write::content_sha256("synthetic-consolidation"),
                "2026-12-01T10:00:00+08:00",
                &json!({"schema": ATOM_SCHEMA, "batch_id": BATCH, "atoms": atoms}),
                &["src-aaaaaaaaaaaa".to_string()],
            );
            assert!(outcome.ok, "{:?}", outcome.errors);
        }

        fn write_page(&self, relative: &str, title: &str, body: &str) {
            let path = self.root.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                path,
                format!(
                    "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: {title}\ntags: [监督]\nsources: [src-aaaaaaaaaaaa]\n---\n\n{body}\n"
                ),
            )
            .unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if !self.keep_root {
                let _ = fs::remove_dir_all(&self.root);
            }
        }
    }

    fn page_content(title: &str, body: &str) -> String {
        format!(
            "---\nschema: omnidesk.wiki.v1\ntype: topic\ntitle: {title}\ntags: [监督]\nsources: [src-aaaaaaaaaaaa]\n---\n\n{body}\n"
        )
    }

    fn operation(op_id: &str, op: &str, target: &str, risk: &str, content: &str) -> Value {
        json!({
            "op_id": op_id,
            "op": op,
            "target": target,
            "risk": risk,
            "atom_ids": [ATOM_ONE],
            "content": content,
            "reason": "合成测试依据",
            "replaces": null
        })
    }

    fn kplan_value(operations: Vec<Value>) -> Value {
        json!({
            "schema": KPLAN_SCHEMA,
            "batch_id": BATCH,
            "created_at": "2026-12-01T10:00:00+08:00",
            "plan_id": "plan-b-20261201-01-01",
            "operations": operations,
            "source_atoms_file": "staging/kb-extract/b-20261201-01.json"
        })
    }

    fn apply(fx: &Fixture, plan: &Value) -> ConsolidationApplyReport {
        apply_consolidation(
            &fx.root,
            &fx.review_dir,
            None,
            BATCH,
            &serde_json::to_string(plan).unwrap(),
            &RulePolicy::clean(),
            480,
            1_800_000_000,
        )
        .unwrap()
    }

    #[test]
    fn kplan_validation_and_risk_rules_cover_plan() {
        let atoms = vec![ATOM_ONE.to_string()];
        let legal = kplan_value(vec![operation(
            "op-01", "append_section", DIR_PAGE, "normal", "## 要点\n- 新条款。",
        )]);
        let result = validate_kplan(&legal, BATCH, &atoms);
        assert!(result.ok, "{:?}", result.rejected);

        for (op, risk, reason_marker) in [
            ("delete_page", "critical", "白名单"),
            ("append_section", "low", "risk 与操作不匹配"),
            ("update_section", "normal", "应为 critical"),
        ] {
            let content = if op == "update_section" {
                "## 一句话定义\n新的定义。"
            } else {
                "## 要点\n- 新条款。"
            };
            let plan = kplan_value(vec![operation("op-01", op, DIR_PAGE, risk, content)]);
            let result = validate_kplan(&plan, BATCH, &atoms);
            assert!(!result.ok, "{op}");
            assert!(result.rejected[0].reason.contains(reason_marker), "{}", result.rejected[0].reason);
        }

        let unknown_atom = kplan_value(vec![json!({
            "op_id": "op-01",
            "op": "add_relation",
            "target": DIR_PAGE,
            "risk": "low",
            "atom_ids": ["atom-unknown-01"],
            "content": "- [[其它页]]",
            "reason": "合成"
        })]);
        assert!(!validate_kplan(&unknown_atom, BATCH, &atoms).ok);

        for target in ["raw/x.md", "inbox/x.md", "知识库/主题/../raw/x.md", "notes/x.md"] {
            let plan = kplan_value(vec![operation("op-01", "add_source_ref", target, "low", "- src-a")]);
            assert!(!validate_kplan(&plan, BATCH, &atoms).ok, "{target}");
        }
    }

    #[test]
    fn section_risk_classifies_definition_and_conclusion() {
        assert_eq!(classify_section_risk("## 要点\n- 普通条款"), RISK_NORMAL);
        for marker in CRITICAL_SECTION_MARKERS {
            assert_eq!(classify_section_risk(&format!("## 正文\n{marker}")), RISK_CRITICAL);
        }
        assert_eq!(expected_risk(OP_MARK_CONFLICT, ""), Some(RISK_CRITICAL));
        assert_eq!(expected_risk(OP_ADD_RELATION, ""), Some(RISK_LOW));
    }

    #[test]
    fn prepare_retrieves_related_pages_and_skips_same_fingerprint() {
        let fx = Fixture::new("prepare");
        fx.seed_atoms(vec!["专项检查"], vec!["合成单位"]);
        fx.write_page(DIR_PAGE, "专项检查", "## 要点\n- 每半年一次。");
        fx.write_page("知识库/实体/合成单位.md", "合成单位", "## 要点\n- 合成主体。");

        let first = prepare_consolidation(&fx.root, BATCH, "2026-12-01T10:00:00+08:00").unwrap();
        assert!(!first.skipped);
        assert_eq!(first.plan_path, "staging/kb-consolidate/b-20261201-01/consolidation_plan.json");
        assert!(first.related_pages.iter().any(|page| page.path == DIR_PAGE));
        assert!(first
            .related_pages
            .iter()
            .any(|page| page.path == "知识库/实体/合成单位.md"));
        assert!(fx.root.join(&first.plan_path).is_file());
        let stored: ConsolidationPlanFile = serde_json::from_str(
            &fs::read_to_string(fx.root.join(&first.plan_path)).unwrap(),
        )
        .unwrap();
        assert_eq!(stored.fingerprint, first.fingerprint);
        assert_eq!(stored.atoms.len(), 1);

        let second = prepare_consolidation(&fx.root, BATCH, "2026-12-01T10:00:00+08:00").unwrap();
        assert!(second.skipped);
        assert_eq!(second.fingerprint, first.fingerprint);
    }

    #[test]
    fn apply_covers_create_append_update_conflict_and_failure_without_stopping() {
        let fx = Fixture::new("apply-five");
        fx.seed_atoms(vec!["专项检查"], vec![]);
        fx.write_page(
            DIR_PAGE,
            "专项检查",
            "一句话定义：一类单位专项检查要求。\n\n## 要点\n- 每半年一次。",
        );
        let plan = kplan_value(vec![
            operation(
                "op-01",
                "create_page",
                "知识库/主题/新主题.md",
                "normal",
                &page_content("新主题", "新主题定义。\n\n## 要点\n- 新建事实。"),
            ),
            operation(
                "op-02",
                "append_section",
                DIR_PAGE,
                "normal",
                "## 历史\n- 2026-12 修订：每季度不少于一次。",
            ),
            operation(
                "op-03",
                "update_section",
                DIR_PAGE,
                "normal",
                "## 要点\n- 每季度不少于一次。",
            ),
            operation(
                "op-04",
                "mark_conflict",
                DIR_PAGE,
                "critical",
                "## 不同观点\n- CONFLICT：src-a 说每半年；src-b 说每季度。",
            ),
            operation(
                "op-05",
                "append_section",
                "知识库/主题/不存在.md",
                "normal",
                "## 要点\n- 不会有结果。",
            ),
            operation(
                "op-06",
                "create_page",
                "知识库/主题/失败后继续.md",
                "normal",
                &page_content("失败后继续", "失败不中断后续操作。"),
            ),
        ]);
        let report = apply(&fx, &plan);
        assert_eq!(report.counts.created, 2, "{:?}", report.failures);
        assert_eq!(report.counts.updated, 2);
        assert_eq!(report.counts.conflict_staged, 1);
        assert_eq!(report.counts.failed, 1);
        assert_eq!(report.failures.len(), 1);
        assert!(fx.root.join("知识库/主题/新主题.md").is_file());
        assert!(fx.root.join("知识库/主题/失败后继续.md").is_file());
        let page = fs::read_to_string(fx.root.join(DIR_PAGE)).unwrap();
        assert!(page.contains("每季度不少于一次"));
        assert!(!page.contains("CONFLICT"));
        assert!(report.report_path.ends_with("consolidation-b-20261201-01.json"));
        assert!(fx.root.join(&report.report_path).is_file());
        assert!(report.governance_recorded);
        let governance = knowledge_governance::list_records(
            &fx.root,
            knowledge_governance::KIND_CONSOLIDATION,
        )
        .unwrap();
        assert_eq!(governance.len(), 1);
        assert_eq!(governance[0].action, "consolidate");
        let stored: Value = serde_json::from_str(
            &fs::read_to_string(fx.root.join(&report.report_path)).unwrap(),
        )
        .unwrap();
        assert_eq!(stored["counts"]["conflict_staged"], 1);

        let listing = knowledge_review::list(&fx.review_dir);
        assert_eq!(listing.items.len(), 1);
        assert_eq!(listing.items[0].kind, knowledge_review::REVIEW_KIND_CONSOLIDATION);
        assert_eq!(listing.items[0].status, "pending");
        assert_eq!(listing.items[0].operation_count, 1);
    }

    #[test]
    fn approved_review_executes_conflict_operation() {
        let fx = Fixture::new("review-approve");
        fx.seed_atoms(vec!["专项检查"], vec![]);
        fx.write_page(DIR_PAGE, "专项检查", "## 要点\n- 每半年一次。");
        let plan = kplan_value(vec![operation(
            "op-01",
            "mark_conflict",
            DIR_PAGE,
            "critical",
            "## 不同观点\n- CONFLICT：src-a 说每半年；src-b 说每季度。",
        )]);
        let report = apply(&fx, &plan);
        assert_eq!(report.counts.conflict_staged, 1);
        let review_id = report.staged_reviews[0].clone();
        let decision = knowledge_review::decide(
            &fx.root,
            &fx.review_dir,
            &review_id,
            "approve",
            &RulePolicy::clean(),
            480,
            Some(&fx.root),
        )
        .unwrap();
        assert_eq!(decision.review.status, "approved");
        assert!(decision.consolidation.is_some());
        let page = fs::read_to_string(fx.root.join(DIR_PAGE)).unwrap();
        assert!(page.contains("CONFLICT"));
        assert!(page.contains("## 不同观点"));
    }

    #[test]
    fn rejected_review_does_not_write_page() {
        let fx = Fixture::new("review-reject");
        fx.seed_atoms(vec!["专项检查"], vec![]);
        fx.write_page(DIR_PAGE, "专项检查", "## 要点\n- 每半年一次。");
        let plan = kplan_value(vec![operation(
            "op-01",
            "mark_conflict",
            DIR_PAGE,
            "critical",
            "## 不同观点\n- CONFLICT：两边说法。",
        )]);
        let report = apply(&fx, &plan);
        let before = fs::read_to_string(fx.root.join(DIR_PAGE)).unwrap();
        let decision = knowledge_review::decide(
            &fx.root,
            &fx.review_dir,
            &report.staged_reviews[0],
            "reject",
            &RulePolicy::clean(),
            480,
            Some(&fx.root),
        )
        .unwrap();
        assert_eq!(decision.review.status, "rejected");
        assert!(decision.consolidation.is_none());
        assert_eq!(fs::read_to_string(fx.root.join(DIR_PAGE)).unwrap(), before);
    }

    #[test]
    fn replay_is_idempotent_with_zero_new_writes() {
        let fx = Fixture::new("replay");
        fx.seed_atoms(vec!["专项检查"], vec![]);
        fx.write_page(DIR_PAGE, "专项检查", "## 要点\n- 每半年一次。");
        let plan = kplan_value(vec![
            operation(
                "op-01",
                "create_page",
                "知识库/主题/重放新建.md",
                "normal",
                &page_content("重放新建", "只创建一次。"),
            ),
            operation(
                "op-02",
                "append_section",
                DIR_PAGE,
                "normal",
                "## 历史\n- 2026-12 修订。",
            ),
        ]);
        let first = apply(&fx, &plan);
        assert_eq!(first.counts.created, 1);
        assert_eq!(first.counts.updated, 1);
        let history_before = fs::read_to_string(
            fx.root.join(wiki_writer::HISTORY_LOG_REL),
        )
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count();
        let second = apply(&fx, &plan);
        assert_eq!(second.counts.created, 0);
        assert_eq!(second.counts.updated, 0);
        assert_eq!(second.counts.skipped, 2);
        let history_after = fs::read_to_string(
            fx.root.join(wiki_writer::HISTORY_LOG_REL),
        )
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count();
        assert_eq!(history_before, history_after);
        let page = fs::read_to_string(fx.root.join(DIR_PAGE)).unwrap();
        assert_eq!(page.matches("2026-12 修订").count(), 1);
    }

    #[test]
    fn apply_rejects_raw_and_inbox_targets_without_writing() {
        let fx = Fixture::new("raw-inbox");
        fx.seed_atoms(vec!["专项检查"], vec![]);
        fs::write(fx.root.join("raw/原始.md"), "原始资料").unwrap();
        fs::write(fx.root.join("inbox/待整理.md"), "待整材料").unwrap();
        let raw_hash = vault_write::content_sha256(&fs::read_to_string(fx.root.join("raw/原始.md")).unwrap());
        for target in ["raw/原始.md", "inbox/待整理.md"] {
            let plan = kplan_value(vec![operation(
                "op-01",
                "update_section",
                target,
                "normal",
                "## 要点\n- 试图覆盖。",
            )]);
            let error = apply_consolidation(
                &fx.root,
                &fx.review_dir,
                None,
                BATCH,
                &serde_json::to_string(&plan).unwrap(),
                &RulePolicy::clean(),
                480,
                1_800_000_000,
            )
            .unwrap_err();
            assert!(error.contains("target 越界"), "{error}");
        }
        assert_eq!(
            vault_write::content_sha256(&fs::read_to_string(fx.root.join("raw/原始.md")).unwrap()),
            raw_hash
        );
    }

    #[test]
    fn consolidation_e2e_summary() {
        let mut fx = Fixture::new("e2e");
        fx.keep_root = true;
        fx.seed_atoms(vec!["专项检查"], vec!["合成单位"]);
        fx.write_page(
            DIR_PAGE,
            "专项检查",
            "一句话定义：一类单位专项检查要求。\n\n## 要点\n- 每半年一次。",
        );
        fx.write_page("知识库/实体/合成单位.md", "合成单位", "## 要点\n- 合成主体。");
        let prepared = prepare_consolidation(&fx.root, BATCH, "2026-12-01T10:00:00+08:00").unwrap();
        let plan = kplan_value(vec![
            operation(
                "op-01",
                "create_page",
                "知识库/主题/新建主题.md",
                "normal",
                &page_content("新建主题", "新建主题定义。"),
            ),
            operation(
                "op-02",
                "append_section",
                DIR_PAGE,
                "normal",
                "## 历史\n- 2026-12 修订。",
            ),
            operation(
                "op-03",
                "update_section",
                DIR_PAGE,
                "normal",
                "## 要点\n- 每季度不少于一次。",
            ),
            operation(
                "op-04",
                "mark_conflict",
                DIR_PAGE,
                "critical",
                "## 不同观点\n- CONFLICT：两种说法并列。",
            ),
            operation(
                "op-05",
                "append_section",
                "知识库/主题/不存在.md",
                "normal",
                "## 要点\n- 不存在。",
            ),
            operation(
                "op-06",
                "create_page",
                "知识库/主题/继续执行.md",
                "normal",
                &page_content("继续执行", "失败后继续。"),
            ),
        ]);
        let report = apply(&fx, &plan);
        let replay = apply(&fx, &plan);
        let listing = knowledge_review::list(&fx.review_dir);
        let governance = knowledge_governance::list_records(
            &fx.root,
            knowledge_governance::KIND_CONSOLIDATION,
        )
        .unwrap();
        let summary = json!({
            "root": fx.root.display().to_string(),
            "batch_id": BATCH,
            "prepare": {
                "skipped": prepared.skipped,
                "fingerprint": prepared.fingerprint,
                "plan_path": prepared.plan_path,
                "pages": prepared.related_pages.iter().map(|page| page.path.clone()).collect::<Vec<_>>(),
            },
            "report": report,
            "replay": replay,
            "review_items": listing.items.iter().map(|item| json!({
                "id": item.id,
                "kind": item.kind,
                "status": item.status,
                "source_op_id": item.source_op_id,
                "operation_count": item.operation_count,
            })).collect::<Vec<_>>(),
            "governance_count": governance.len(),
            "wiki_index": fs::read_to_string(fx.root.join(crate::knowledge_ingest::INDEX_REL)).unwrap(),
            "page": fs::read_to_string(fx.root.join(DIR_PAGE)).unwrap(),
            "new_page": fs::read_to_string(fx.root.join("知识库/主题/新建主题.md")).unwrap(),
            "source_hash_before": "synthetic-source",
        });
        if let Ok(path) = std::env::var("OMNIDESK_CONSOLIDATION_E2E_OUT") {
            fs::write(path, serde_json::to_string_pretty(&summary).unwrap()).unwrap();
        } else {
            let _ = fs::remove_dir_all(&fx.root);
        }
    }

    #[test]
    fn consolidation_failure_summary_reads_history_reports() {
        let fx = Fixture::new("failure-summary");
        let history = fx.root.join(wiki_writer::HISTORY_DIR);
        fs::create_dir_all(&history).unwrap();
        fs::write(
            history.join("consolidation-b-old.json"),
            serde_json::json!({
                "batch_id": "b-old",
                "created_at": "2026-12-01T09:00:00+08:00",
                "failures": [],
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            history.join("consolidation-b-new.json"),
            serde_json::json!({
                "batch_id": "b-new",
                "created_at": "2026-12-01T10:00:00+08:00",
                "failures": [
                    {"op_id": "op-1", "target": DIR_PAGE, "reason": "目标校验失败"},
                    {"op_id": "op-2", "target": DIR_PAGE, "reason": "写入冲突"},
                ],
            })
            .to_string(),
        )
        .unwrap();
        fs::write(history.join("consolidation-broken.json"), "not json").unwrap();

        let summary = consolidation_failure_summary(&fx.root, 3).unwrap();
        assert_eq!(summary.reports, 2, "损坏报告跳过");
        assert_eq!(summary.failed_batches, 1);
        assert_eq!(summary.failed_operations, 2);
        assert_eq!(summary.latest.len(), 1);
        assert_eq!(summary.latest[0].batch_id, "b-new");
        assert_eq!(summary.latest[0].failures[0].op_id, "op-1");
        assert_eq!(summary.latest[0].failures[1].reason, "写入冲突");
    }

    #[test]
    fn ui_801_e2e_summary() {
        let mut fx = Fixture::new("ui-801");
        let page = DIR_PAGE;
        let v1 = page_content("专项检查", "一类单位每季度不少于一次。\n\n## 要点\n- 每季度不少于 1 次。");
        let v2 = page_content("专项检查", "一类单位每季度不少于一次。\n\n## 要点\n- 每季度不少于 2 次。");
        let created = wiki_writer::apply_wiki_update(
            &fx.root,
            &wiki_writer::WikiUpdateOperation {
                path: page.to_string(),
                content: v1,
                expected_sha256: None,
                task_id: Some("ui-801".to_string()),
                op_id: Some("ui-801-create".to_string()),
            },
        )
        .unwrap();
        let updated = wiki_writer::apply_wiki_update(
            &fx.root,
            &wiki_writer::WikiUpdateOperation {
                path: page.to_string(),
                content: v2,
                expected_sha256: Some(created.new_sha256.clone()),
                task_id: Some("ui-801".to_string()),
                op_id: Some("ui-801-update".to_string()),
            },
        )
        .unwrap();
        let rolled = wiki_writer::rollback_wiki_page(&fx.root, page, &created.new_sha256).unwrap();
        assert_eq!(rolled.old_sha256, updated.new_sha256);

        let history = fx.root.join(wiki_writer::HISTORY_DIR);
        fs::create_dir_all(&history).unwrap();
        fs::write(
            history.join("consolidation-ui-801.json"),
            serde_json::json!({
                "batch_id": "ui-801",
                "created_at": "2026-12-01T10:00:00+08:00",
                "failures": [
                    {"op_id": "op-1", "target": page, "reason": "合成失败：目标被锁定"},
                ],
            })
            .to_string(),
        )
        .unwrap();

        let recent = wiki_writer::recent_history(&fx.root, 10).unwrap();
        let failures = consolidation_failure_summary(&fx.root, 5).unwrap();
        let summary = serde_json::json!({
            "root": fx.root.display().to_string(),
            "history": recent.iter().map(|entry| serde_json::json!({
                "at": entry.at,
                "action": entry.action,
                "path": entry.path,
                "old_sha256": entry.old_sha256,
                "new_sha256": entry.new_sha256,
                "old_snapshot": entry.old_snapshot,
                "diff_summary": entry.diff_summary,
            })).collect::<Vec<_>>(),
            "current_sha256": rolled.new_sha256,
            "failures": serde_json::to_value(&failures).unwrap(),
        });
        if let Ok(path) = std::env::var("OMNIDESK_UI_801_E2E_OUT") {
            fx.keep_root = true;
            fs::write(path, serde_json::to_string_pretty(&summary).unwrap()).unwrap();
        }
    }
}
