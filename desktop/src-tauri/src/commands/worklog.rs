//! 工作记录、随手记、周期复盘、清理迁移与知识库归档命令（OD-ARCH-089 / OD-WR-312 / OD-WR-315 / OD-WR-505）。

use tauri::State;

use crate::{
    commands,
    event_log,
    integrity,
    material_store,
    platform,
    profile_rules,
    quicklog,
    review_store,
    scheduler,
    settings,
    task_extract,
    task_shell,
    task_store,
    vault_archive,
    work_cleanup,
    worklog,
    worklog_migrate,
    worklog_records,
    worklog_search,
};
use crate::host_runtime::{
    SharedHost,
    add_counts,
    gate_user_text,
    work_root,
};
use crate::commands::tasks::{
    current_rule_policy,
};
use crate::knowledge_roots::configured_vault_root;
use crate::engine_supervisor::EngineConfig;

// ---------------------------------------------------------------------------
// 工作记录确定性落盘（OD-ARCH-089 S2）
//
// 界面在收到随手记时**先调这里写盘，成功后才叫模型做缺项分析**。
// 这样模型调用失败、超时或被取消时，用户的事实已经留在库里。
// ---------------------------------------------------------------------------

/// 本地时区偏移（分钟）：复用调度配置里的 `utc_offset_minutes`，缺省东八区。
pub(crate) fn worklog_offset_minutes(state: &State<'_, SharedHost>) -> i32 {
    let dir = commands::scheduling::scheduler_config_dir(state);
    scheduler::load(&dir)
        .map(|config| config.utc_offset_minutes)
        .unwrap_or(scheduler::DEFAULT_UTC_OFFSET_MINUTES)
}

/// 周期复盘：汇集周期内正式记录、任务状态与既往复盘标题（OD-WR-505）。
#[tauri::command(async)]
pub(crate) fn worklog_period_review_collect(
    state: State<'_, SharedHost>,
    period: String,
    start: String,
    end: String,
) -> Result<review_store::PeriodBundle, String> {
    let root = work_root(&state)?;
    review_store::collect_period(&root, &period, &start, &end)
}

/// 周期复盘：界面侧模型返回的正文经宿主校验后落为草稿。
#[tauri::command(async)]
pub(crate) fn worklog_period_review_generate(
    state: State<'_, SharedHost>,
    period: String,
    start: String,
    end: String,
    content: String,
) -> Result<review_store::PeriodReviewReceipt, String> {
    let root = work_root(&state)?;
    review_store::write_review(&root, &period, &start, &end, &content, task_shell::now_secs())
}

/// 读取周期复盘。文件不存在是合法状态，返回 exists=false，不建文件。
#[tauri::command(async)]
pub(crate) fn worklog_period_review_read(
    state: State<'_, SharedHost>,
    period: String,
    start: String,
    end: String,
) -> Result<review_store::PeriodReviewRead, String> {
    let root = work_root(&state)?;
    review_store::read_review(&root, &period, &start, &end)
}

/// 确认周期复盘草稿；已确认复盘不可被重新生成覆盖。
#[tauri::command(async)]
pub(crate) fn worklog_period_review_confirm(
    state: State<'_, SharedHost>,
    period: String,
    start: String,
    end: String,
) -> Result<review_store::PeriodReviewReceipt, String> {
    let root = work_root(&state)?;
    review_store::confirm_review(&root, &period, &start, &end, task_shell::now_secs())
}

/// 复盘档案列表（OD-WR-506）：只读扫描复盘目录，坏文件计数返回。
#[tauri::command(async)]
pub(crate) fn worklog_period_review_list(
    state: State<'_, SharedHost>,
) -> Result<review_store::PeriodReviewListing, String> {
    let root = work_root(&state)?;
    review_store::list_reviews(&root)
}

/// 记录的反向引用（OD-WR-506）：只读扫描复盘文档与写作任务，不写记录文件。
#[tauri::command(async)]
pub(crate) fn worklog_record_backlinks(
    state: State<'_, SharedHost>,
    record_id: String,
) -> Result<review_store::RecordBacklinks, String> {
    let root = work_root(&state)?;
    review_store::record_backlinks(&root, &record_id)
}

fn worklog_library_root(state: &State<'_, SharedHost>) -> Result<std::path::PathBuf, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    settings::effective_library_root(&config_dir).map(|eff| eff.root)
}

/// 追加一条随手记。返回结构化回执，失败原因原样带回，不假装已记录。
#[tauri::command(async)]
pub(crate) fn worklog_append(
    state: State<'_, SharedHost>,
    text: String,
    destination: Option<String>,
    entry_date: Option<String>,
) -> serde_json::Value {
    let offset = worklog_offset_minutes(&state);
    let now = task_shell::now_secs();
    let week = worklog::week_label(now, offset);
    let today = worklog::date_label(now, offset);
    // OD-ARCH-103 S2：输入里认出的补录日期由界面带进来；缺省仍是当天。
    // 不合法一律拒绝并说明原因——绝不静默回退成今天，否则又回到「以为记到周一、实际记到周三」。
    let requested = entry_date
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty());
    if let Some(day) = requested {
        if let Err(message) = worklog::assert_backfill_date(day, &today, worklog::BACKFILL_DAYS) {
            return serde_json::json!({
                "ok": false,
                "path": null,
                "week": week,
                "date": day,
                "today": today,
                "appended": false,
                "was_new_file": false,
                "continued": false,
                "masked": false,
                "masked_id_card": 0,
                "masked_phone": 0,
                "entry_index": 0,
                "entry_text": "",
                "error": message,
            });
        }
    }
    let date = requested.unwrap_or(today.as_str()).to_string();
    let root = match work_root(&state) {
        Ok(root) => root,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "path": null,
                "week": week,
                "date": date,
                "appended": false,
                "was_new_file": false,
                "continued": false,
                "masked": false,
                "masked_id_card": 0,
                "masked_phone": 0,
                "entry_index": 0,
                "entry_text": "",
                "error": message,
            })
        }
    };
    let policy = match current_rule_policy(&state) {
        Ok(policy) => policy,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "path": null,
                "week": week,
                "date": date,
                "appended": false,
                "was_new_file": false,
                "continued": false,
                "masked": false,
                "masked_id_card": 0,
                "masked_phone": 0,
                "entry_index": 0,
                "entry_text": "",
                "error": message,
            })
        }
    };
    // 红线：命中即拒绝，不静默落盘。错误里不回显命中原文。
    let hits = task_shell::red_line_scan_with(&text, &policy);
    if !hits.is_empty() {
        let mut detail = String::new();
        for hit in &hits {
            detail.push_str(&format!("{}（{} 处）；", hit.label, hit.count));
        }
        return serde_json::json!({
            "ok": false,
            "path": null,
            "week": week,
            "date": date,
            "appended": false,
            "was_new_file": false,
            "continued": false,
            "masked": false,
            "masked_id_card": 0,
            "masked_phone": 0,
            "entry_index": 0,
            "entry_text": "",
            "error": format!(
                "本次内容命中红线扫描，已拒绝写入工作记录：{}。该扫描仅为启发式，不代表合规判断。",
                detail
            ),
        });
    }
    // 本地保存原文：脱敏只作用于「发给模型」的文本，不在落盘时改写。
    // 出站掩码由引擎侧负责，回复里的占位符再还原成本地原文。
    match quicklog::append(
        &root,
        &date,
        &text,
        destination.as_deref(),
        now,
        offset,
    ) {
        Ok(mut receipt) => {
            receipt.masked = false;
            receipt.masked_id_card = 0;
            receipt.masked_phone = 0;
            serde_json::json!(receipt)
        }
        Err(message) => serde_json::json!({
            "ok": false,
            "path": worklog_records::records_dir(&root).display().to_string(),
            "week": week,
            "date": date,
            "appended": false,
            "was_new_file": false,
            "continued": false,
            "masked": false,
            "masked_id_card": 0,
            "masked_phone": 0,
            "entry_index": 0,
            "entry_text": "",
            "error": message,
        }),
    }
}

/// 改一条记录的「去向」（OD-ARCH-099 S02）。
///
/// 界面上的点选只做两件事：改这条记录在周文件里的去向字段，以及让周报上下文随之
/// 取到或不取到它。这里不写周报、不碰别的条目；正文由界面带回用于一致性校验。
#[tauri::command(async)]
pub(crate) fn worklog_set_destination(
    state: State<'_, SharedHost>,
    week: String,
    date: String,
    index: usize,
    destination: String,
    expect_text: String,
) -> serde_json::Value {
    let root = match work_root(&state) {
        Ok(root) => root,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "path": null,
                "week": week,
                "date": date,
                "index": index,
                "destination": destination,
                "previous": null,
                "backup": null,
                "error": message,
            })
        }
    };
    match quicklog::set_destination(
        &root,
        &week,
        &date,
        index,
        &destination,
        &expect_text,
        task_shell::now_secs(),
    ) {
        Ok(receipt) => serde_json::json!(receipt),
        Err(message) => serde_json::json!({
            "ok": false,
            "path": worklog_records::records_dir(&root).display().to_string(),
            "week": week,
            "date": date,
            "index": index,
            "destination": destination,
            "previous": null,
            "backup": null,
            "error": message,
        }),
    }
}

/// 改一条记录的日期（OD-ARCH-103 S3）。
///
/// 引擎侧看不到宿主命令（ACP 会话的 mcpServers 恒为空），所以模型无法直接调用它；
/// 这条命令由界面在识别出「记错了，应该是周一」这类纯日期纠正时调用，不叫模型。
/// 只在本周文件内把这一条从原日期段移到目标日期段，内容不改写。
#[tauri::command(async)]
pub(crate) fn worklog_redate(
    state: State<'_, SharedHost>,
    week: String,
    from_date: String,
    index: usize,
    to_date: String,
    expect_text: String,
) -> serde_json::Value {
    let offset = worklog_offset_minutes(&state);
    let root = match work_root(&state) {
        Ok(root) => root,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "path": null,
                "week": week,
                "from_date": from_date,
                "to_date": to_date,
                "index": index,
                "new_index": 0,
                "backup": null,
                "error": message,
            })
        }
    };
    match quicklog::redate(
        &root,
        &week,
        &from_date,
        index,
        &to_date,
        &expect_text,
        task_shell::now_secs(),
        offset,
    ) {
        Ok(receipt) => serde_json::json!(receipt),
        Err(message) => serde_json::json!({
            "ok": false,
            "path": worklog_records::records_dir(&root).display().to_string(),
            "week": week,
            "from_date": from_date,
            "to_date": to_date,
            "index": index,
            "new_index": 0,
            "backup": null,
            "error": message,
        }),
    }
}


/// 批量改日期（OD-ARCH-104）。
///
/// 随手记的语义判定由模型完成，界面拿回判定后把 moves 一次性交给这里：
/// 一次读入、逐条按 expect_text 校验、全部通过才重写一次。任一条对不上就整批拒绝，
/// 文件一字不动。跨周与晚于今天的日期同样拒绝。
#[tauri::command(async)]
pub(crate) fn worklog_move_many(
    state: State<'_, SharedHost>,
    week: String,
    moves: Vec<worklog::MoveRequest>,
) -> serde_json::Value {
    let offset = worklog_offset_minutes(&state);
    let today = worklog::date_label(task_shell::now_secs(), offset);
    let root = match work_root(&state) {
        Ok(root) => root,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "path": null,
                "week": week,
                "moves": [],
                "backup": null,
                "error": message,
            })
        }
    };
    if let Err(message) = worklog::assert_week_label(&week) {
        return serde_json::json!({
            "ok": false,
            "path": null,
            "week": week,
            "moves": [],
            "backup": null,
            "error": message,
        });
    }
    match quicklog::move_many(&root, &week, &moves, &today, task_shell::now_secs()) {
        Ok(receipt) => serde_json::json!(receipt),
        Err(message) => serde_json::json!({
            "ok": false,
            "path": worklog_records::records_dir(&root).display().to_string(),
            "week": week,
            "moves": [],
            "backup": null,
            "error": message,
        }),
    }
}

/// 把一句补充并入已有记录（OD-ARCH-132）。
///
/// 与追加同口径：先过红线扫描，命中即拒绝；身份证/手机号掩码后才落盘。
/// 定位用 date + index + expect_text，对不上就整份拒绝，文件一字不动。
#[tauri::command(async)]
pub(crate) fn worklog_merge(
    state: State<'_, SharedHost>,
    week: String,
    date: String,
    index: usize,
    expect_text: String,
    text: String,
) -> serde_json::Value {
    let failure = |path: Option<String>, message: String, counts: (u64, u64, bool)| {
        serde_json::json!({
            "ok": false,
            "path": path,
            "week": week,
            "date": date,
            "index": index,
            "entry_text": "",
            "added": "",
            "merged": false,
            "masked": counts.2,
            "masked_id_card": counts.0,
            "masked_phone": counts.1,
            "backup": null,
            "error": message,
        })
    };
    let root = match work_root(&state) {
        Ok(root) => root,
        Err(message) => return failure(None, message, (0, 0, false)),
    };
    let path = worklog_records::records_dir(&root).display().to_string();
    let policy = match current_rule_policy(&state) {
        Ok(policy) => policy,
        Err(message) => return failure(Some(path), message, (0, 0, false)),
    };
    let hits = task_shell::red_line_scan_with(&text, &policy);
    if !hits.is_empty() {
        let mut detail = String::new();
        for hit in &hits {
            detail.push_str(&format!("{}（{} 处）；", hit.label, hit.count));
        }
        return failure(
            Some(path),
            format!(
                "本次内容命中红线扫描，已拒绝写入工作记录：{}。该扫描仅为启发式，不代表合规判断。",
                detail
            ),
            (0, 0, false),
        );
    }
    // 并入同样保存原文；脱敏只在出站时做。
    match quicklog::merge(
        &root,
        &week,
        &date,
        index,
        &expect_text,
        &text,
        task_shell::now_secs(),
    ) {
        Ok(mut receipt) => {
            receipt.masked = false;
            receipt.masked_id_card = 0;
            receipt.masked_phone = 0;
            serde_json::json!(receipt)
        }
        Err(message) => failure(Some(path), message, (0, 0, false)),
    }
}

/// 读当周工作记录（周报「有米」用）。只读，不建文件、不改文件。
#[tauri::command(async)]
pub(crate) fn worklog_read_week(state: State<'_, SharedHost>, week: Option<String>) -> serde_json::Value {
    let offset = worklog_offset_minutes(&state);
    let resolved_week = match week.as_deref().map(str::trim).filter(|w| !w.is_empty()) {
        Some(w) => w.to_string(),
        None => worklog::week_label(task_shell::now_secs(), offset),
    };
    let work = match work_root(&state) {
        Ok(root) => root,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "exists": false,
                "week": resolved_week,
                "path": null,
                "content": "",
                "error": message,
            })
        }
    };
    if let Err(message) = worklog::assert_week_label(&resolved_week) {
        return serde_json::json!({
            "ok": false,
            "exists": false,
            "week": resolved_week,
            "path": null,
            "content": "",
            "error": message,
        });
    }
    match quicklog::week_entries(&work, &resolved_week) {
        Ok(entries) if !entries.is_empty() => {
            let content = quicklog::render_week_markdown(&work, &resolved_week)
                .unwrap_or_default();
            serde_json::json!({
                "ok": true,
                "exists": true,
                "week": resolved_week,
                "path": worklog_records::records_dir(&work).display().to_string(),
                "content": content,
                "error": null,
                "source": "records",
            })
        }
        Ok(_) => match worklog_library_root(&state) {
            Ok(root) => match worklog::read_week(&root, &resolved_week) {
                Ok((exists, content, path)) => serde_json::json!({
                    "ok": true,
                    "exists": exists,
                    "week": resolved_week,
                    "path": path.display().to_string(),
                    "content": content,
                    "error": null,
                    "source": "legacy",
                }),
                Err(message) => serde_json::json!({
                    "ok": false,
                    "exists": false,
                    "week": resolved_week,
                    "path": worklog::week_path(&root, &resolved_week).display().to_string(),
                    "content": "",
                    "error": message,
                    "source": "legacy",
                }),
            },
            Err(_) => serde_json::json!({
                "ok": true,
                "exists": false,
                "week": resolved_week,
                "path": null,
                "content": "",
                "error": null,
                "source": "none",
            }),
        },
        Err(message) => serde_json::json!({
            "ok": false,
            "exists": false,
            "week": resolved_week,
            "path": null,
            "content": "",
            "error": message,
        }),
    }
}

/// 结构化周视图（OD-WR-311）：按记录库的 ISO 周过滤，供时间线与四象限直接消费。
#[tauri::command(async)]
pub(crate) fn worklog_week_view(
    state: State<'_, SharedHost>,
    week: Option<String>,
) -> Result<quicklog::WeekView, String> {
    let offset = worklog_offset_minutes(&state);
    let resolved = match week.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => value.to_string(),
        None => worklog::week_label(task_shell::now_secs(), offset),
    };
    worklog::assert_week_label(&resolved)?;
    let root = work_root(&state)?;
    quicklog::week_view(&root, &resolved)
}

/// 列工作记录与周报归档（OD-ARCH-091）。只读文件系统元数据，不读正文、不调模型。
#[tauri::command(async)]
pub(crate) fn worklog_archive_list(state: State<'_, SharedHost>) -> serde_json::Value {
    let offset = worklog_offset_minutes(&state);
    let current = worklog::week_label(task_shell::now_secs(), offset);
    let root = match worklog_library_root(&state) {
        Ok(root) => root,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "library_root": null,
                "current_week": current,
                "weeks": [],
                "reports": [],
                "skipped": 0,
                "error": message,
            })
        }
    };
    let work = match work_root(&state) {
        Ok(work) => work,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "library_root": root.display().to_string(),
                "current_week": current,
                "weeks": [],
                "reports": [],
                "skipped": 0,
                "error": message,
            })
        }
    };
    let record_weeks = quicklog::list_record_weeks(&work).unwrap_or_default();
    match (worklog::list_weeks(&root), worklog::list_reports(&root)) {
        (Ok((mut weeks, skipped_weeks)), Ok((reports, skipped_reports))) => {
            for record_week in record_weeks {
                if weeks.iter().any(|week| week.week == record_week.week) {
                    continue;
                }
                weeks.push(worklog::WeekFile {
                    week: record_week.week.clone(),
                    file_name: format!("{}.md", record_week.week),
                    path: worklog_records::records_dir(&work).display().to_string(),
                    bytes: 0,
                    modified_at: 0.0,
                });
            }
            weeks.sort_by(|a, b| a.week.cmp(&b.week));
            serde_json::json!({
                "ok": true,
                "library_root": root.display().to_string(),
                "current_week": current,
                "weeks": weeks,
                "reports": reports,
                "skipped": skipped_weeks + skipped_reports,
                "error": null,
            })
        }
        (Err(message), _) | (_, Err(message)) => serde_json::json!({
            "ok": false,
            "library_root": root.display().to_string(),
            "current_week": current,
            "weeks": [],
            "reports": [],
            "skipped": 0,
            "error": message,
        }),
    }
}

/// 读一份周报正文。`file_name` 必须形如 `2026-W44-周报.md`（可带 `-2`），否则拒绝。
#[tauri::command(async)]
pub(crate) fn worklog_read_report(
    state: State<'_, SharedHost>,
    file_name: String,
) -> serde_json::Value {
    let root = match worklog_library_root(&state) {
        Ok(root) => root,
        Err(message) => {
            return serde_json::json!({
                "ok": false,
                "exists": false,
                "file_name": file_name,
                "path": null,
                "content": "",
                "error": message,
            })
        }
    };
    match worklog::read_report(&root, &file_name) {
        Ok((exists, content, path)) => serde_json::json!({
            "ok": true,
            "exists": exists,
            "file_name": file_name,
            "path": path.display().to_string(),
            "content": content,
            "error": null,
        }),
        Err(message) => serde_json::json!({
            "ok": false,
            "exists": false,
            "file_name": file_name,
            "path": null,
            "content": "",
            "error": message,
        }),
    }
}

// ---------------------------------------------------------------------------
// 工作记录 / 任务 / 候选 IPC（OD-WR-302）
//
// 存储层只认绝对根与已校验编号；工作根由 settings 解析（OD-WR-315）：
//   OMNIDESK_WORK_ROOT > settings.v1 working_root > 默认 $HOME/OmniDesk/work。
// 写入前统一过红线扫描与 mask_privacy；命中红线整次拒绝，错误里不回显原文。
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, serde::Serialize)]
pub struct WorkRecordSaved {
    pub record: worklog_records::WorkRecord,
    pub masked: bool,
    pub masked_id_card: u64,
    pub masked_phone: u64,
}


pub(crate) fn work_record_create_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut draft: worklog_records::RecordDraft,
    now: f64,
    utc_offset_minutes: i32,
) -> Result<WorkRecordSaved, String> {
    let mut counts = profile_rules::MaskCounts::default();
    if let Some(title) = draft.title.clone() {
        if !title.trim().is_empty() {
            let (masked, extra) = gate_user_text(&title, policy, "记录标题")?;
            add_counts(&mut counts, extra);
            draft.title = Some(masked);
        }
    }
    let (body, extra) = gate_user_text(&draft.body, policy, "记录正文")?;
    add_counts(&mut counts, extra);
    draft.body = body;
    // OD-WR-312：草稿单槽。同一天已有草稿时覆盖同一条记录，不新增；
    // 正式记录（draft=false）不参与覆盖，取消草稿后后续草稿也不会再碰它。
    if draft.draft {
        let date = draft
            .record_date
            .clone()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| worklog::date_label(now, utc_offset_minutes));
        let listing = worklog_records::list_records(
            root,
            &worklog_records::RecordFilter {
                draft: Some(true),
                ..Default::default()
            },
        )?;
        let existing = listing
            .items
            .into_iter()
            .filter(|record| record.record_date == date)
            .max_by(|a, b| a.updated_at.cmp(&b.updated_at));
        if let Some(record) = existing {
            let patch = worklog_records::RecordPatch {
                title: draft
                    .title
                    .clone()
                    .filter(|title| !title.trim().is_empty()),
                record_date: Some(date),
                draft: Some(true),
                body: Some(draft.body.clone()),
                ..Default::default()
            };
            let updated = worklog_records::update_record(root, &record.id, &patch, now)?;
            let _ = event_log::append(
                root,
                "work_record.updated",
                "user",
                ("work_record", &updated.id),
                &[],
                None,
            );
            return Ok(WorkRecordSaved {
                record: updated,
                masked: counts.any(),
                masked_id_card: counts.id_card,
                masked_phone: counts.phone,
            });
        }
    }
    let record = worklog_records::create_record(root, &draft, now, utc_offset_minutes)?;
    // OD-HAR-202：业务事件登记；失败不影响记录落盘（事件缺席时以记录自身为准）。
    let _ = event_log::append(
        root,
        "work_record.created",
        "user",
        ("work_record", &record.id),
        &[],
        None,
    );
    Ok(WorkRecordSaved {
        record,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}

pub(crate) fn work_record_update_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    id: &str,
    mut patch: worklog_records::RecordPatch,
    now: f64,
) -> Result<WorkRecordSaved, String> {
    let mut counts = profile_rules::MaskCounts::default();
    if let Some(title) = patch.title.clone() {
        if !title.trim().is_empty() {
            let (masked, extra) = gate_user_text(&title, policy, "记录标题")?;
            add_counts(&mut counts, extra);
            patch.title = Some(masked);
        }
    }
    if let Some(body) = patch.body.clone() {
        let (masked, extra) = gate_user_text(&body, policy, "记录正文")?;
        add_counts(&mut counts, extra);
        patch.body = Some(masked);
    }
    let record = worklog_records::update_record(root, id, &patch, now)?;
    Ok(WorkRecordSaved {
        record,
        masked: counts.any(),
        masked_id_card: counts.id_card,
        masked_phone: counts.phone,
    })
}


#[tauri::command(async)]
pub(crate) fn work_record_create(
    state: State<'_, SharedHost>,
    draft: worklog_records::RecordDraft,
) -> Result<WorkRecordSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let offset = worklog_offset_minutes(&state);
    work_record_create_impl(&root, &policy, draft, task_shell::now_secs(), offset)
}

#[tauri::command(async)]
pub(crate) fn work_record_read(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<worklog_records::WorkRecord, String> {
    let root = work_root(&state)?;
    worklog_records::read_record(&root, &id)
}

#[tauri::command(async)]
pub(crate) fn work_record_update(
    state: State<'_, SharedHost>,
    id: String,
    patch: worklog_records::RecordPatch,
) -> Result<WorkRecordSaved, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    work_record_update_impl(&root, &policy, &id, patch, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn work_record_delete(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<worklog_records::TrashMove, String> {
    let root = work_root(&state)?;
    worklog_records::delete_record(&root, &id, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn work_record_list(
    state: State<'_, SharedHost>,
    filter: worklog_records::RecordFilter,
) -> Result<worklog_records::RecordListing, String> {
    let root = work_root(&state)?;
    worklog_records::list_records(&root, &filter)
}

/// 读取一条记录的修订历史（OD-WR-502）。只读，不创建目录、不改写记录。
#[tauri::command(async)]
pub(crate) fn worklog_revisions(
    state: State<'_, SharedHost>,
    record_id: String,
) -> Result<Vec<worklog_records::RevisionSummary>, String> {
    let root = work_root(&state)?;
    worklog_records::read_revision_summaries(&root, &record_id)
}

/// 存量周文件迁移预览：只解析、不写盘。
#[tauri::command(async)]
pub(crate) fn worklog_migrate_preview(
    state: State<'_, SharedHost>,
) -> Result<worklog_migrate::MigrationPreview, String> {
    let library = worklog_library_root(&state)?;
    let work = work_root(&state)?;
    worklog_migrate::preview(&library, &work)
}

/// 执行存量周文件迁移。必须显式 confirm；成功后源文件移入 work/周文件存档/。
#[tauri::command(async)]
pub(crate) fn worklog_migrate_apply(
    state: State<'_, SharedHost>,
    confirm: bool,
) -> Result<worklog_migrate::MigrationReport, String> {
    if !confirm {
        return Err("迁移会移动周文件，必须显式确认后才能执行。".to_string());
    }
    let library = worklog_library_root(&state)?;
    let work = work_root(&state)?;
    worklog_migrate::migrate(&library, &work, task_shell::now_secs())
}

/// 临时层清理预览：只读，不创建目录、不移动文件（OD-WR-313）。
#[tauri::command(async)]
pub(crate) fn work_cleanup_preview(
    state: State<'_, SharedHost>,
) -> Result<work_cleanup::CleanupPreview, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let work = work_root(&state)?;
    let vault = configured_vault_root(&paths).ok();
    work_cleanup::cleanup_preview(&work, vault.as_deref(), task_shell::now_secs())
}

/// 临时层清理执行：必须显式 confirm；只移动到 .trash/。
#[tauri::command(async)]
pub(crate) fn work_cleanup_apply(
    state: State<'_, SharedHost>,
    confirm: bool,
) -> Result<work_cleanup::CleanupReport, String> {
    if !confirm {
        return Err("清理会移动记录与任务，必须显式确认后才能执行。".to_string());
    }
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let work = work_root(&state)?;
    let vault = configured_vault_root(&paths).ok();
    work_cleanup::cleanup_apply(&work, vault.as_deref(), task_shell::now_secs())
}

/// 空间与碎片扫描：只读统计各域回收站、同步备份、旧导出/暂存、旧版本快照。
#[tauri::command(async)]
pub(crate) fn space_cleanup_scan(
    state: State<'_, SharedHost>,
) -> crate::storage_hygiene::SpaceCleanupPreview {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    crate::storage_hygiene::space_cleanup_scan(&paths)
}

/// 空间与碎片按类清理：只删除用户勾选的分类。
#[tauri::command(async)]
pub(crate) fn space_cleanup_apply(
    state: State<'_, SharedHost>,
    categories: Vec<String>,
) -> Result<crate::storage_hygiene::SpaceCleanupReport, String> {
    if categories.is_empty() {
        return Err("请至少勾选一项要清理的分类。".to_string());
    }
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    Ok(crate::storage_hygiene::space_cleanup_apply(&paths, &categories))
}

/// 解析准备：校验门禁、过红线与掩码、组装提示词。模型调用由界面随后提交。
pub(crate) fn worklog_record_analyze_impl(
    root: &std::path::Path,
    app_root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    record_id: &str,
) -> Result<task_extract::AnalyzePrompt, String> {
    let config = EngineConfig::from_env(app_root)?;
    worklog_record_analyze_with_engine(root, policy, record_id, &config)
}

/// 与 worklog_record_analyze_impl 相同，但使用显式 EngineConfig（便于隔离测试复用）。
pub(crate) fn worklog_record_analyze_with_engine(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    record_id: &str,
    config: &EngineConfig,
) -> Result<task_extract::AnalyzePrompt, String> {
    let record = worklog_records::read_record(root, record_id)?;
    task_extract::assert_analysis_allowed(&record)?;
    let (title, title_counts) = gate_user_text(&record.title, policy, "记录标题")?;
    let (body, body_counts) = gate_user_text(&record.body, policy, "记录正文")?;
    let tasks = task_store::unfinished_tasks(root)?;
    // OD-KM-506：把既有素材 id+title 注入提示词，模型才能正确给 match_material_id。
    // 素材正文不外发；宿主随后仍按素材篮里的真实编号校验候选。
    let materials = material_store::list_materials(
        root,
        &material_store::MaterialFilter::default(),
    )?
    .items;
    // OD-HAR-212：相关历史记录只传元数据（编号/标题/日期/分类/标签），不传正文。
    let history = worklog_search::related_history(root, &record, worklog_search::MAX_HISTORY_HITS);
    let prompt = task_extract::build_prompt_with_materials(
        &config.python,
        &config.engine_dir,
        &record,
        &tasks,
        &materials,
        &history,
        &title,
        &body,
    )?;
    Ok(task_extract::AnalyzePrompt {
        record_id: record_id.to_string(),
        prompt,
        user_input_text: format!("{title}\n{body}"),
        masked: title_counts.any() || body_counts.any(),
        masked_id_card: title_counts.id_card + body_counts.id_card,
        masked_phone: title_counts.phone + body_counts.phone,
    })
}

/// 解析准备：校验门禁、过红线与掩码、组装提示词。模型调用由界面随后提交。
#[tauri::command(async)]
pub(crate) fn worklog_record_analyze(
    state: State<'_, SharedHost>,
    record_id: String,
) -> Result<task_extract::AnalyzePrompt, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    worklog_record_analyze_impl(&root, &app_root, &policy, &record_id)
}

/// 解析落地：校验模型输出、暂存候选、记录标记为已解析；失败只改状态。
pub(crate) fn worklog_record_analyze_apply_impl(
    root: &std::path::Path,
    record_id: &str,
    result_text: &str,
    now: f64,
) -> Result<task_extract::AnalyzeApplied, String> {
    let applied = task_extract::apply_analysis(root, record_id, result_text, now)?;
    // OD-HAR-202：候选生成的来源登记（每条候选一条事件）。
    let _ = event_log::append(
        root,
        "work_record.analyzed",
        "agent",
        ("work_record", record_id),
        &[],
        None,
    );
    for candidate in &applied.staged {
        let _ = event_log::append(
            root,
            "task_candidate.created",
            "agent",
            ("task_candidate", &candidate.id),
            &[("work_record", record_id)],
            candidate.confidence.map(|c| if c >= 0.7 { "high" } else if c >= 0.5 { "medium" } else { "low" }),
        );
    }
    Ok(applied)
}

#[tauri::command(async)]
pub(crate) fn worklog_record_analyze_apply(
    state: State<'_, SharedHost>,
    record_id: String,
    result_text: String,
) -> Result<task_extract::AnalyzeApplied, String> {
    let root = work_root(&state)?;
    worklog_record_analyze_apply_impl(&root, &record_id, &result_text, task_shell::now_secs())
}

/// 模型调用失败或超时时把记录置为解析失败；正文不动。
#[tauri::command(async)]
pub(crate) fn worklog_record_analyze_failed(
    state: State<'_, SharedHost>,
    record_id: String,
) -> Result<worklog_records::WorkRecord, String> {
    let root = work_root(&state)?;
    task_extract::mark_analysis_failed(&root, &record_id, task_shell::now_secs())
}

/// OD-HAR-222：跨实体引用体检（只读）。只返回编号与字段，不返回标题或正文。
#[tauri::command(async)]
pub(crate) fn work_integrity_check(state: State<'_, SharedHost>) -> Result<integrity::IntegrityReport, String> {
    let root = work_root(&state)?;
    integrity::check(&root)
}

/// OD-HAR-221：最近业务事件（只读）。供界面与诊断查看交接链路。
#[tauri::command(async)]
pub(crate) fn event_log_recent(
    state: State<'_, SharedHost>,
    limit: Option<usize>,
) -> Result<event_log::RecentEvents, String> {
    let root = work_root(&state)?;
    Ok(event_log::recent(
        &root,
        limit.unwrap_or(event_log::DEFAULT_RECENT_LIMIT),
    ))
}


/// 把一份报告复制进知识库「报告/」（OD-WR-312）。同名同来源幂等，不同来源拒绝。
#[tauri::command(async)]
pub(crate) fn archive_report_to_vault(
    state: State<'_, SharedHost>,
    file_name: String,
    period: Option<String>,
) -> Result<vault_archive::ArchiveReceipt, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let vault = configured_vault_root(&paths)?;
    let library = settings::effective_library_root(&paths.config)?.root;
    vault_archive::archive_report(
        &vault,
        &library,
        &file_name,
        period.as_deref(),
        task_shell::now_secs(),
    )
}

/// 把一条已发布成果复制进知识库「归档成果/」；草稿与未发布成文拒绝。
#[tauri::command(async)]
pub(crate) fn archive_artifact_to_vault(
    state: State<'_, SharedHost>,
    relative_path: String,
) -> Result<vault_archive::ArchiveReceipt, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let vault = configured_vault_root(&paths)?;
    vault_archive::archive_artifact(&vault, &relative_path, task_shell::now_secs())
}


/// 工作记录根信息（OD-WR-315）：当前生效路径、来源与已保存选择。
#[tauri::command(async)]
pub(crate) fn work_root_info(state: State<'_, SharedHost>) -> serde_json::Value {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let settings_path = settings::settings_path(&config_dir).display().to_string();
    let default_root = platform::home_dir().map(|home| {
        home.join(settings::DEFAULT_WORK_SUBDIR)
            .display()
            .to_string()
    });
    match settings::effective_working_root(&config_dir) {
        Ok(eff) => serde_json::json!({
            "resolved": true,
            "working_root": eff.root.display().to_string(),
            "source": eff.source,
            "configured_root": eff.configured_root.as_ref().map(|p| p.display().to_string()),
            "env_override": eff.env_override.as_ref().map(|p| p.display().to_string()),
            "default_root": default_root,
            "settings_path": settings_path,
            "error": null,
        }),
        Err(message) => serde_json::json!({
            "resolved": false,
            "working_root": null,
            "source": null,
            "configured_root": null,
            "env_override": null,
            "default_root": default_root,
            "settings_path": settings_path,
            "error": message,
        }),
    }
}

