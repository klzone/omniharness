//! 知识库（Raw / Wiki / Governance / Index / 双链）命令（OD-KB-001 ~ OD-KM-507）。

use tauri::State;

use crate::{
    consolidation_knowledge,
    knowledge_governance,
    knowledge_ingest,
    knowledge_link_store,
    knowledge_quality,
    knowledge_retrieval,
    knowledge_review,
    knowledge_vault,
    profile_rules,
    settings,
    task_shell,
    vault_index,
    vault_note,
    vault_open,
    vault_search,
    vault_write,
    wiki_writer,
};
use crate::host_runtime::{
    SharedHost,
    authorize_selected_path,
    gate_user_text,
    work_root,
};
use crate::commands::tasks::{
    current_rule_policy,
};
use crate::commands::worklog::worklog_offset_minutes;
use crate::engine_supervisor::EngineConfig;

// ---------------------------------------------------------------------------
// 知识库只读访问（OD-KB-001 P1）
//
// 四个命令只覆盖：读状态、选根、清除选择、扫描、读一篇笔记。没有写入、删除、
// 批量改写或索引命令。根与每个读取路径都在宿主侧重新校验；界面传入的相对路径
// 不作为信任边界。
// ---------------------------------------------------------------------------

/// 知识库根状态：已保存选择是否存在、当前是否可用。不扫描、不读文件内容。
pub fn knowledge_vault_status_for(paths: &crate::app_paths::AppPaths) -> knowledge_vault::VaultRootStatus {
    match settings::configured_knowledge_vault_root(&paths.config) {
        Ok(None) => knowledge_vault::VaultRootStatus {
            configured: false,
            root: None,
            exists: false,
            is_dir: false,
            error: None,
        },
        Ok(Some(root)) => {
            let root_text = root.display().to_string();
            match knowledge_vault::assert_vault_root_allowed(&root, Some(&paths.root)) {
                Ok(_) => knowledge_vault::VaultRootStatus {
                    configured: true,
                    root: Some(root_text),
                    exists: true,
                    is_dir: true,
                    error: None,
                },
                Err(message) => knowledge_vault::VaultRootStatus {
                    configured: true,
                    root: Some(root_text),
                    exists: root.exists(),
                    is_dir: root.is_dir(),
                    error: Some(message),
                },
            }
        }
        Err(message) => knowledge_vault::VaultRootStatus {
            configured: false,
            root: None,
            exists: false,
            is_dir: false,
            error: Some(message),
        },
    }
}

/// 读取已保存且仍通过边界校验的知识库根。
///
/// 每次扫描/读取都重新走一遍校验：设置文件被手改、根被换成符号链接或目录被移走
/// 时，宿主如实报错，而不是继续使用过期路径。
pub fn configured_vault_root(paths: &crate::app_paths::AppPaths) -> Result<std::path::PathBuf, String> {
    match settings::configured_knowledge_vault_root(&paths.config)? {
        Some(root) => knowledge_vault::assert_vault_root_allowed(&root, Some(&paths.root)),
        None => Err("还没有选择知识库目录；请先在设置里选择一个已有的 Markdown 目录。".to_string()),
    }
}

/// 扫描已保存的知识库根（刷新与首次扫描走同一条只读路径）。
pub fn knowledge_vault_scan_for(
    paths: &crate::app_paths::AppPaths,
) -> Result<knowledge_vault::VaultScan, String> {
    let root = configured_vault_root(paths)?;
    knowledge_vault::scan_vault(&root, Some(&paths.root))
}

/// 读取根内一篇笔记正文；根与相对路径都在宿主侧重校验。
pub fn knowledge_vault_read_note_for(
    paths: &crate::app_paths::AppPaths,
    relative_path: &str,
) -> Result<knowledge_vault::VaultNote, String> {
    let root = configured_vault_root(paths)?;
    knowledge_vault::read_vault_note(&root, relative_path)
}

/// 解析一篇笔记的 Frontmatter 与正文（只读，P2-S01）。
pub fn knowledge_vault_parse_note_for(
    paths: &crate::app_paths::AppPaths,
    relative_path: &str,
) -> Result<vault_note::ParsedNote, String> {
    let note = knowledge_vault_read_note_for(paths, relative_path)?;
    Ok(vault_note::parse_note(&note.content))
}

/// 新建一篇根内笔记（P2-S02）。根在每次调用时重新校验。
pub fn knowledge_vault_create_note_for(
    paths: &crate::app_paths::AppPaths,
    relative_path: &str,
    content: &str,
) -> Result<knowledge_vault::VaultNote, String> {
    let root = configured_vault_root(paths)?;
    vault_write::create_note(&root, relative_path, content)
}

/// 保存一篇已有笔记，必须以打开时读到的版本哈希做冲突检查（P2-S02）。
pub fn knowledge_vault_save_note_for(
    paths: &crate::app_paths::AppPaths,
    relative_path: &str,
    content: &str,
    expected_sha256: &str,
) -> Result<vault_write::SaveOutcome, String> {
    let root = configured_vault_root(paths)?;
    vault_write::save_note(&root, relative_path, content, expected_sha256)
}

/// 扫描并在内存中搜索笔记（P2-S05）；不建立持久索引。
pub fn knowledge_vault_search_for(
    paths: &crate::app_paths::AppPaths,
    query: &vault_search::SearchQuery,
) -> Result<vault_search::SearchResponse, String> {
    let root = configured_vault_root(paths)?;
    vault_search::search_vault(&root, query)
}

/// 深度档检索（Plan 6）：词法命中 → 邻接/实体扩展 → Source 回溯 → 缺口报告。
/// 关联阶段受 8000 字预算约束，深度阶段总量受 16000 字约束；raw/ 只读。
pub fn knowledge_deep_query_for(
    paths: &crate::app_paths::AppPaths,
    question: &str,
    topic_hints: &[String],
) -> Result<knowledge_retrieval::DeepQueryResponse, String> {
    let root = configured_vault_root(paths)?;
    knowledge_retrieval::deep_query(
        &root,
        question,
        topic_hints,
        task_shell::now_secs(),
    )
}

/// 用系统处理程序打开根内附件（P2-S03），不读取附件正文。
pub fn knowledge_vault_open_attachment_for(
    paths: &crate::app_paths::AppPaths,
    relative_path: &str,
) -> Result<String, String> {
    let root = configured_vault_root(paths)?;
    vault_open::open_attachment(&root, relative_path)
}

/// 显式重建链接索引（P3-S04）。扫描与读取都在发布前完成；任一步失败或快照
/// 不完整都如实返回，不写知识库、不写设置、不启动后台 watcher。
pub fn knowledge_vault_rebuild_index_for(
    paths: &crate::app_paths::AppPaths,
    previous: Option<&vault_index::LinkIndex>,
) -> Result<vault_index::LinkIndex, String> {
    let root = configured_vault_root(paths)?;
    let scan = knowledge_vault::scan_vault(&root, Some(&paths.root))?;
    let options = vault_index::IndexBuildOptions {
        previous_generation: previous.map(|index| index.generation).unwrap_or(0),
        ..Default::default()
    };
    Ok(vault_index::build_from_scan(
        &root,
        &scan,
        options,
        task_shell::now_secs() as u64,
    ))
}

/// 读取一篇笔记的关系视图。只读已发布的完整快照，不触发磁盘读取或重建。
pub fn knowledge_vault_note_links_for(
    index: &vault_index::LinkIndex,
    root: &std::path::Path,
    relative_path: &str,
) -> Result<vault_index::NoteLinks, String> {
    if index.root != root.display().to_string() {
        return Err("当前链接索引属于另一个知识库目录；请先刷新索引。".to_string());
    }
    vault_index::note_links(index, relative_path)
        .ok_or_else(|| format!("链接索引里没有这篇笔记：{}", relative_path))
}

/// 列出一页 Wiki 的版本链（Plan 4 台账；供 Plan 5/8 审核与回滚界面使用）。
#[tauri::command(async)]
pub(crate) fn wiki_history_list(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<Vec<wiki_writer::WikiHistoryEntry>, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    wiki_writer::wiki_history(&root, &path)
}

/// 回滚一页 Wiki 到历史版本；写入统一经单写入器，形成新版本不抹历史。
#[tauri::command(async)]
pub(crate) fn wiki_rollback(
    state: State<'_, SharedHost>,
    path: String,
    target_sha256: String,
) -> Result<wiki_writer::WikiWriteResult, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    wiki_writer::rollback_wiki_page(&root, &path, &target_sha256)
}

/// Plan 8：最近知识更新。只读 .history/history.jsonl，最多返回 200 条。
#[tauri::command(async)]
pub(crate) fn wiki_recent_updates(
    state: State<'_, SharedHost>,
    limit: Option<usize>,
) -> Result<Vec<wiki_writer::WikiHistoryEntry>, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    wiki_writer::recent_history(&root, limit.unwrap_or(10))
}

/// Plan 8：整合失败摘要。只读 .history/consolidation-*.json。
#[tauri::command(async)]
pub(crate) fn wiki_consolidation_failures(
    state: State<'_, SharedHost>,
) -> Result<consolidation_knowledge::ConsolidationFailureSummary, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    consolidation_knowledge::consolidation_failure_summary(&root, 5)
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_status(state: State<'_, SharedHost>) -> knowledge_vault::VaultRootStatus {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_status_for(&paths)
}

/// 保存知识库根。只写设置文件；不创建目录、不做写入探针、不迁移任何文件。
#[tauri::command(async)]
pub(crate) fn knowledge_vault_set_root(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<serde_json::Value, String> {
    let authorized = authorize_selected_path(&path)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = settings::set_knowledge_vault_root(&paths, &authorized.display().to_string())?;
    Ok(serde_json::json!({
        "ok": true,
        "knowledge_vault_root": root.display().to_string(),
        "note": "知识库只读：OmniDesk 只列出并读取你选择的文件，不会写入、移动或删除。",
    }))
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_clear_root(
    state: State<'_, SharedHost>,
) -> Result<serde_json::Value, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    settings::clear_knowledge_vault_root(&paths)?;
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_scan(
    state: State<'_, SharedHost>,
) -> Result<knowledge_vault::VaultScan, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_scan_for(&paths)
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_read_note(
    state: State<'_, SharedHost>,
    relative_path: String,
) -> Result<knowledge_vault::VaultNote, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_read_note_for(&paths, &relative_path)
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_parse_note(
    state: State<'_, SharedHost>,
    relative_path: String,
) -> Result<vault_note::ParsedNote, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_parse_note_for(&paths, &relative_path)
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_create_note(
    state: State<'_, SharedHost>,
    relative_path: String,
    content: String,
) -> Result<knowledge_vault::VaultNote, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_create_note_for(&paths, &relative_path, &content)
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_save_note(
    state: State<'_, SharedHost>,
    relative_path: String,
    content: String,
    expected_sha256: String,
) -> Result<vault_write::SaveOutcome, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_save_note_for(&paths, &relative_path, &content, &expected_sha256)
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_search(
    state: State<'_, SharedHost>,
    query: vault_search::SearchQuery,
) -> Result<vault_search::SearchResponse, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_search_for(&paths, &query)
}

/// 深度档检索命令：输入问题文本与可选 topic 提示，返回已裁剪的 Wiki 页内容、
/// 邻接关系、Source 回溯段、缺口与预算用量。
#[tauri::command(async)]
pub(crate) fn knowledge_deep_query(
    state: State<'_, SharedHost>,
    question: String,
    topic_hints: Option<Vec<String>>,
) -> Result<knowledge_retrieval::DeepQueryResponse, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_deep_query_for(&paths, &question, &topic_hints.unwrap_or_default())
}

#[tauri::command(async)]
pub(crate) fn knowledge_vault_open_attachment(
    state: State<'_, SharedHost>,
    relative_path: String,
) -> Result<String, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    knowledge_vault_open_attachment_for(&paths, &relative_path)
}

/// 显式重建并原子发布链接索引。构建在锁外完成，只有完整快照才替换旧快照。
#[tauri::command(async)]
pub(crate) fn knowledge_vault_rebuild_index(
    state: State<'_, SharedHost>,
) -> Result<vault_index::LinkIndex, String> {
    let (paths, cache) = {
        let host = state.lock().unwrap();
        (host.paths.clone(), host.vault_index.clone())
    };
    let previous = {
        let guard = cache.lock().unwrap();
        guard.clone()
    };
    // 重新核对当前设置里的根：换根后不复用旧目录的 generation 或内容。
    let root = configured_vault_root(&paths)?;
    let same_root = previous
        .as_ref()
        .is_some_and(|index| index.root == root.display().to_string());
    let previous = previous.filter(|_| same_root);
    let index = knowledge_vault_rebuild_index_for(&paths, previous.as_ref())?;
    {
        let mut guard = cache.lock().unwrap();
        *guard = Some(index.clone());
    }
    Ok(index)
}

/// 读取当前已发布索引的元信息（不触发重建）。没有索引时返回 null。
#[tauri::command(async)]
pub(crate) fn knowledge_vault_index_status(
    state: State<'_, SharedHost>,
) -> Result<Option<vault_index::LinkIndex>, String> {
    let cache = {
        let host = state.lock().unwrap();
        host.vault_index.clone()
    };
    let snapshot = cache.lock().unwrap().clone();
    Ok(snapshot)
}

/// 按笔记读取正向链接与反向链接；只读当前快照，不访问磁盘。
#[tauri::command(async)]
pub(crate) fn knowledge_vault_note_links(
    state: State<'_, SharedHost>,
    relative_path: String,
) -> Result<vault_index::NoteLinks, String> {
    let snapshot = {
        let host = state.lock().unwrap();
        let paths = host.paths.clone();
        let snapshot = host.vault_index.lock().unwrap().clone();
        (paths, snapshot)
    };
    let (paths, snapshot) = snapshot;
    let index = snapshot.ok_or_else(|| "还没有构建链接索引；请先刷新索引。".to_string())?;
    let root = configured_vault_root(&paths)?;
    knowledge_vault_note_links_for(&index, &root, &relative_path)
}

/// 把 workspace/staging/kb/ 里的暂存卡同步到知识库根（OD-ARCH-152，方案 A）。
///
/// DSH 会话只能写自己的 workspace；知识库根在 workspace 之外，模型直接写会
/// 触发人工提权。这里由宿主进程读暂存卡、复核后落库，界面只触发一次 IPC。
#[tauri::command(async)]
pub(crate) fn knowledge_sync_to_vault(
    state: State<'_, SharedHost>,
) -> Result<knowledge_vault::SyncReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    let workspace = crate::task_shell::prepare_local_data_root()?;
    knowledge_vault::sync_from_workspace(&workspace, &root)
}

/// 知识审核页的「暂存卡待审核」列表（只读）。
#[tauri::command(async)]
pub(crate) fn knowledge_staging_list(
    state: State<'_, SharedHost>,
) -> Result<knowledge_vault::StagingList, String> {
    let _ = state;
    let workspace = crate::task_shell::prepare_local_data_root()?;
    knowledge_vault::list_staged_cards(&workspace)
}

/// 审核通过：只把勾选的暂存卡落库，并追加逐卡治理记录。
#[tauri::command(async)]
pub(crate) fn knowledge_staging_sync(
    state: State<'_, SharedHost>,
    relative_paths: Vec<String>,
) -> Result<knowledge_vault::SyncReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let policy = current_rule_policy(&state)?;
    let root = configured_vault_root(&paths)?;
    let workspace = crate::task_shell::prepare_local_data_root()?;
    let mut report =
        knowledge_vault::sync_selected_from_workspace(&workspace, &root, &relative_paths)?;
    let now = crate::task_shell::now_secs() as i64;
    let mut governance_failures = 0usize;
    for card in &report.created {
        let hash = knowledge_vault::read_vault_note(&root, &card.relative_path)
            .map(|note| note.sha256)
            .unwrap_or_else(|_| "-".to_string());
        let entry = knowledge_governance::GovernanceEntry {
            action: "approve_card".to_string(),
            subject: card.relative_path.clone(),
            sha256: hash,
            note: "来源 staging（用户审核通过）".to_string(),
        };
        if knowledge_governance::append_record_at(
            &root,
            knowledge_governance::KIND_REVIEW_DECISIONS,
            &entry,
            &policy,
            now,
            offset,
        )
        .is_err()
        {
            governance_failures += 1;
        }
    }
    if governance_failures > 0 {
        report.note.push_str(&format!("；治理记录写入失败 {governance_failures} 条"));
    }
    Ok(report)
}

/// 审核拒绝：删除勾选的暂存卡（仅 staging/kb 内普通 .md）。
#[tauri::command(async)]
pub(crate) fn knowledge_staging_discard(
    state: State<'_, SharedHost>,
    relative_paths: Vec<String>,
) -> Result<knowledge_vault::StagingDiscardReport, String> {
    let _ = state;
    let workspace = crate::task_shell::prepare_local_data_root()?;
    knowledge_vault::discard_staged_cards(&workspace, &relative_paths)
}

/// 建立收件箱/概念/方法/原文骨架与空索引（幂等）。
#[tauri::command(async)]
pub(crate) fn knowledge_ingest_init(
    state: State<'_, SharedHost>,
) -> Result<knowledge_ingest::IngestInit, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    knowledge_ingest::init_vault(&root)
}

/// 列出收件箱前 5 份材料，脱敏后组装模型提示词。
#[tauri::command(async)]
pub(crate) fn knowledge_ingest_prepare(
    state: State<'_, SharedHost>,
) -> Result<knowledge_ingest::PrepareResult, String> {
    let (paths, config) = {
        let host = state.lock().unwrap();
        let paths = host.paths.clone();
        let config = EngineConfig::from_env(&paths.root)?;
        (paths, config)
    };
    let root = configured_vault_root(&paths)?;
    let user_dict = paths.config.join("sensitive-dict.v1.json");
    let dictionary = if user_dict.is_file() {
        Some(user_dict)
    } else {
        crate::platform::repo_root()
            .map(|repo| repo.join("config/sensitive-dict.sample.v1.json"))
            .filter(|path| path.is_file())
    };
    knowledge_ingest::prepare_inbox(
        &root,
        &config.dsh_home,
        &config.python,
        &config.engine_dir,
        dictionary.as_deref(),
    )
}

/// 校验模型返回的 JSON，逐卡落盘、追加索引并归档原文。
#[tauri::command(async)]
pub(crate) fn knowledge_ingest_apply(
    state: State<'_, SharedHost>,
    result_text: String,
) -> Result<knowledge_ingest::ApplyReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    knowledge_ingest::init_vault(&root)?;
    let scan = knowledge_vault::scan_vault(&root, Some(&paths.root))?;
    let value = knowledge_ingest::parse_result_text(&result_text)?;
    Ok(knowledge_ingest::apply_payload(&root, &value, &scan))
}

/// 读取一批 atom 暂存，检索相关 Wiki 页并落整合计划输入（幂等）。
#[tauri::command(async)]
pub(crate) fn knowledge_consolidate_prepare(
    state: State<'_, SharedHost>,
    batch_id: String,
) -> Result<consolidation_knowledge::ConsolidationPrepareResult, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let root = configured_vault_root(&paths)?;
    let now = crate::task_shell::now_secs() as i64;
    let created_at = knowledge_ingest::rfc3339_local(now, offset);
    consolidation_knowledge::prepare_consolidation(&root, &batch_id, &created_at)
}

/// 校验并执行整合计划：low/normal 自动落库，critical 转操作级审核。
#[tauri::command(async)]
pub(crate) fn knowledge_consolidate_apply(
    state: State<'_, SharedHost>,
    batch_id: String,
    kplan_text: String,
) -> Result<consolidation_knowledge::ConsolidationApplyReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let policy = current_rule_policy(&state)?;
    let root = configured_vault_root(&paths)?;
    let review_dir = knowledge_review::dir(&paths.engine_state);
    let now = crate::task_shell::now_secs() as i64;
    consolidation_knowledge::apply_consolidation(
        &root,
        &review_dir,
        Some(&paths.config),
        &batch_id,
        &kplan_text,
        &policy,
        offset,
        now,
    )
}

/// 把一批原始资料字节准入到 raw/，并记录哈希、准入时间与字节数。
/// 先幂等初始化骨架；同哈希拒绝，同名不同内容换名，raw 永不覆盖。
#[tauri::command(async)]
pub(crate) fn knowledge_raw_admit(
    state: State<'_, SharedHost>,
    files: Vec<knowledge_ingest::RawFileInput>,
) -> Result<knowledge_ingest::RawAdmitReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    let offset = worklog_offset_minutes(&state);
    let policy = current_rule_policy(&state)?;
    knowledge_ingest::init_vault(&root)?;
    Ok(knowledge_ingest::admit_raw_files_with_policy(
        &root, &files, &policy, offset,
    ))
}

/// 从系统文件选择框给出的绝对路径读取并准入 raw/。前端不直接读文件字节。
#[tauri::command(async)]
pub(crate) fn knowledge_raw_admit_paths(
    state: State<'_, SharedHost>,
    paths: Vec<String>,
) -> Result<knowledge_ingest::RawAdmitReport, String> {
    let paths_state = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths_state)?;
    let offset = worklog_offset_minutes(&state);
    let policy = current_rule_policy(&state)?;
    knowledge_ingest::init_vault(&root)?;
    let mut files = Vec::new();
    let mut rejected = Vec::new();
    for raw in &paths {
        match knowledge_ingest::read_raw_file(std::path::Path::new(raw)) {
            Ok(file) => files.push(file),
            Err(reason) => rejected.push(knowledge_ingest::IngestRejection {
                relative_path: raw.clone(),
                reason,
            }),
        }
    }
    let mut report = knowledge_ingest::admit_raw_files_with_policy(
        &root, &files, &policy, offset,
    );
    if !rejected.is_empty() {
        report.rejected.splice(0..0, rejected);
        if report.admitted.is_empty() {
            report.ok = false;
        }
    }
    Ok(report)
}

/// 读取人工治理记录（只读）。治理文件没有对前端的写命令；写入只发生在宿主内部。
#[tauri::command(async)]
pub(crate) fn knowledge_governance_list(
    state: State<'_, SharedHost>,
    kind: String,
) -> Result<Vec<knowledge_governance::GovernanceRecord>, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = configured_vault_root(&paths)?;
    knowledge_governance::list_records(&root, &kind)
}

/// 把模型整理结果暂存为人工审核项；未通过校验时不进入队列。
#[tauri::command(async)]
pub(crate) fn knowledge_review_stage(
    state: State<'_, SharedHost>,
    result_text: String,
    source_paths: Option<Vec<String>>,
) -> Result<knowledge_review::ReviewItem, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let policy = current_rule_policy(&state)?;
    let root = configured_vault_root(&paths)?;
    knowledge_ingest::init_vault(&root)?;
    let review_dir = knowledge_review::dir(&paths.engine_state);
    knowledge_review::stage(
        &root,
        &review_dir,
        &result_text,
        source_paths.as_deref().unwrap_or(&[]),
        &policy,
        offset,
    )
}

#[tauri::command(async)]
pub(crate) fn knowledge_review_list(
    state: State<'_, SharedHost>,
) -> Result<knowledge_review::ReviewListing, String> {
    let engine_state = {
        let host = state.lock().unwrap();
        host.paths.engine_state.clone()
    };
    Ok(knowledge_review::list(&knowledge_review::dir(&engine_state)))
}

#[tauri::command(async)]
pub(crate) fn knowledge_review_decide(
    state: State<'_, SharedHost>,
    id: String,
    decision: String,
) -> Result<knowledge_review::ReviewDecisionReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let policy = current_rule_policy(&state)?;
    let root = configured_vault_root(&paths)?;
    let review_dir = knowledge_review::dir(&paths.engine_state);
    knowledge_review::decide(
        &root,
        &review_dir,
        &id,
        &decision,
        &policy,
        offset,
        Some(&paths.root),
    )
}

/// 冲突/异常的人工裁决；只写治理记录，不改知识文件。
#[tauri::command(async)]
pub(crate) fn knowledge_conflict_resolve(
    state: State<'_, SharedHost>,
    subject: String,
    decision: String,
    note: String,
) -> Result<knowledge_governance::GovernanceRecord, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let policy = current_rule_policy(&state)?;
    let root = configured_vault_root(&paths)?;
    knowledge_review::resolve_conflict(
        &root, &subject, &decision, &note, &policy, offset,
    )
}

/// 确定性过期检查：索引日期 + raw 准入日期，不调用模型。
#[tauri::command(async)]
pub(crate) fn knowledge_quality_report(
    state: State<'_, SharedHost>,
) -> Result<knowledge_quality::QualityReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let root = configured_vault_root(&paths)?;
    let config = knowledge_quality::load_config(&paths.config)?;
    knowledge_quality::check_expiry(
        &root,
        task_shell::now_secs() as i64,
        offset,
        config.expiry_days,
    )
}

/// Plan 7：手动全库审计。只派生既有索引与 Frontmatter 数据，不写知识库。
#[tauri::command(async)]
pub(crate) fn knowledge_audit_run(
    state: State<'_, SharedHost>,
) -> Result<knowledge_quality::KnowledgeAuditReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let offset = worklog_offset_minutes(&state);
    let root = configured_vault_root(&paths)?;
    let config = knowledge_quality::load_config(&paths.config)?;
    knowledge_quality::audit_vault(
        &root,
        task_shell::now_secs() as i64,
        offset,
        config.expiry_days,
    )
}

// ---------------------------------------------------------------------------
// 知识关联 IPC（OD-KM-507）
//
// 组合 505 的只读检索与 503 的 related_knowledge 字段。AI 只产生候选，落
// work/知识关联/.candidates/；用户确认后宿主写记录/任务 frontmatter。
// 知识库只读，本组命令不触碰 knowledge_vault 的写路径。
// ---------------------------------------------------------------------------

pub(crate) fn knowledge_link_suggest_impl(
    root: &std::path::Path,
    vault_root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    subject_kind: knowledge_link_store::LinkSubjectKind,
    subject_id: &str,
    knowledge_hints: Vec<String>,
    now: f64,
) -> Result<knowledge_link_store::KnowledgeLinkStageReport, String> {
    let mut gated = Vec::with_capacity(knowledge_hints.len());
    for hint in knowledge_hints {
        let (masked, _) = gate_user_text(&hint, policy, "知识主题提示")?;
        gated.push(masked);
    }
    knowledge_link_store::suggest_and_stage(
        root,
        vault_root,
        subject_kind,
        subject_id.trim(),
        &gated,
        now,
    )
}

pub(crate) fn knowledge_link_confirm_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    candidate_id: &str,
    reason: &str,
    now: f64,
) -> Result<knowledge_link_store::KnowledgeLinkReport, String> {
    let (reason, _) = gate_user_text(reason, policy, "关联理由")?;
    knowledge_link_store::confirm_candidate(root, candidate_id.trim(), &reason, now)
}

pub(crate) fn knowledge_link_remove_impl(
    root: &std::path::Path,
    subject_kind: knowledge_link_store::LinkSubjectKind,
    subject_id: &str,
    knowledge_id: &str,
    now: f64,
) -> Result<knowledge_link_store::KnowledgeLinkReport, String> {
    knowledge_link_store::remove_link(
        root,
        subject_kind,
        subject_id.trim(),
        knowledge_id.trim(),
        now,
    )
}

pub(crate) fn knowledge_link_by_knowledge_impl(
    root: &std::path::Path,
    knowledge_id: &str,
) -> Result<knowledge_link_store::KnowledgeLinkReferences, String> {
    knowledge_link_store::references_for_knowledge(root, knowledge_id.trim())
}

#[tauri::command(async)]
pub(crate) fn knowledge_link_suggest(
    state: State<'_, SharedHost>,
    subject_kind: knowledge_link_store::LinkSubjectKind,
    subject_id: String,
    knowledge_hints: Vec<String>,
) -> Result<knowledge_link_store::KnowledgeLinkStageReport, String> {
    let root = work_root(&state)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let vault = configured_vault_root(&paths)?;
    let policy = current_rule_policy(&state)?;
    knowledge_link_suggest_impl(
        &root,
        &vault,
        &policy,
        subject_kind,
        &subject_id,
        knowledge_hints,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn knowledge_link_confirm(
    state: State<'_, SharedHost>,
    candidate_id: String,
    reason: String,
) -> Result<knowledge_link_store::KnowledgeLinkReport, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    knowledge_link_confirm_impl(
        &root,
        &policy,
        &candidate_id,
        &reason,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn knowledge_link_remove(
    state: State<'_, SharedHost>,
    subject_kind: knowledge_link_store::LinkSubjectKind,
    subject_id: String,
    knowledge_id: String,
) -> Result<knowledge_link_store::KnowledgeLinkReport, String> {
    let root = work_root(&state)?;
    knowledge_link_remove_impl(
        &root,
        subject_kind,
        &subject_id,
        &knowledge_id,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn knowledge_link_by_knowledge(
    state: State<'_, SharedHost>,
    knowledge_id: String,
) -> Result<knowledge_link_store::KnowledgeLinkReferences, String> {
    let root = work_root(&state)?;
    knowledge_link_by_knowledge_impl(&root, &knowledge_id)
}

