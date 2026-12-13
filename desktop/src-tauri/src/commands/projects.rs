//! 项目事项、项目实体、项目概览与项目复盘命令（OD-HARDEN-2043 T14：从 lib.rs 机械迁出，签名与行为不变）。

use tauri::State;

use crate::{
    material_store,
    profile_rules,
    project_items,
    project_review_store,
    project_store,
    task_shell,
    task_store,
    worklog_records,
};
use crate::host_runtime::{
    SharedHost,
    gate_user_text,
    work_root,
};
use crate::commands::tasks::{
    current_rule_policy,
};

// ---------------------------------------------------------------------------
// 项目事项清单（OD-ARCH-102）
// 纯本地文件能力，不启动引擎、不调模型、不触碰成果目录与知识库。
// ---------------------------------------------------------------------------

/// 读回项目事项清单（首次使用返回空清单并说明；主文件损坏时回退 `.bak`）。
#[tauri::command(async)]
pub(crate) fn project_items_read(
    state: State<'_, SharedHost>,
) -> Result<project_items::ProjectItemsListing, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let store = project_items::ProjectItemsStore::resolve(&paths)?;
    store.load()
}

/// 保存整份项目事项清单：逐条校验，非法条目整批拒绝并报「第 N 条」。
#[tauri::command(async)]
pub(crate) fn project_items_save(
    state: State<'_, SharedHost>,
    items: Vec<project_items::ProjectItemRecord>,
) -> Result<project_items::ProjectItemsSaveReceipt, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let store = project_items::ProjectItemsStore::resolve(&paths)?;
    store.save(items, task_shell::now_secs())
}

// ---------------------------------------------------------------------------
// 项目实体与项目概览（OD-KM-508）
//
// 薄封装 project_store.rs：项目文件仍是 work/项目/<project_id>.md。项目与
// 任务/记录/素材/知识的关联不存项目文件，全部在读取时反向派生；素材来自
// material_store.rs（只读），知识计数来自任务与记录 frontmatter 的
// related_knowledge 字段。名称/目标属于用户文本，落盘前过统一闸门。
// ---------------------------------------------------------------------------

/// 知识条目在项目概览中的一条引用来源。
#[derive(Debug, Clone, serde::Serialize)]
pub struct ProjectKnowledgeReference {
    /// task / record。
    pub source_kind: String,
    pub source_id: String,
    pub source_title: String,
    pub reason: String,
    pub linked_at: String,
}

/// 按知识条目去重后的项目知识引用。
#[derive(Debug, Clone, serde::Serialize)]
pub struct ProjectKnowledgeRef {
    pub knowledge_id: String,
    pub references: Vec<ProjectKnowledgeReference>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ProjectOverview {
    pub project: project_store::Project,
    pub tasks: Vec<project_store::ProjectRefItem>,
    pub records: Vec<project_store::ProjectRefItem>,
    pub materials: Vec<project_store::ProjectRefItem>,
    pub knowledge: Vec<ProjectKnowledgeRef>,
    pub task_count: usize,
    pub record_count: usize,
    pub material_count: usize,
    pub knowledge_count: usize,
    /// 读取失败、未进入列表的文件数（如实上报，不静默丢弃）。
    pub broken_tasks: usize,
    pub broken_records: usize,
    pub broken_materials: usize,
}

fn clean_project_ref(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// 任务保存路径的项目存在性校验。空编号视为未关联；错误信息带项目提示。
pub(crate) fn ensure_project_exists(root: &std::path::Path, value: &str) -> Result<(), String> {
    let id = value.trim();
    if id.is_empty() {
        return Ok(());
    }
    let path = project_store::project_path(root, id).map_err(|err| {
        format!("关联项目编号不合法：{id}；{err}。请在「项目」中选择已有项目。")
    })?;
    if !path.exists() {
        return Err(format!(
            "关联项目不存在：{id}。请先在「项目」中创建该项目，或在任务中选择已有项目后再保存。"
        ));
    }
    project_store::read_project(root, id)
        .map(|_| ())
        .map_err(|err| format!("关联项目无法读取：{id}；{err}"))
}

pub(crate) fn project_create_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    mut draft: project_store::ProjectDraft,
    now: f64,
) -> Result<project_store::Project, String> {
    let (name, _) = gate_user_text(&draft.name, policy, "项目名称")?;
    draft.name = name;
    let (goal, _) = gate_user_text(&draft.goal, policy, "项目目标")?;
    draft.goal = goal;
    project_store::create_project(root, &draft, now)
}

pub(crate) fn project_update_impl(
    root: &std::path::Path,
    policy: &profile_rules::RulePolicy,
    id: &str,
    mut patch: project_store::ProjectPatch,
    now: f64,
) -> Result<project_store::Project, String> {
    if let Some(name) = patch.name.clone() {
        let (masked, _) = gate_user_text(&name, policy, "项目名称")?;
        patch.name = Some(masked);
    }
    if let Some(goal) = patch.goal.clone() {
        let (masked, _) = gate_user_text(&goal, policy, "项目目标")?;
        patch.goal = Some(masked);
    }
    project_store::update_project(root, id, &patch, now)
}

pub(crate) fn project_overview_impl(
    root: &std::path::Path,
    project_id: &str,
) -> Result<ProjectOverview, String> {
    let id = project_id.trim();
    let project = project_store::read_project(root, id)?;
    let tasks = task_store::list_tasks(root, &task_store::TaskFilter::default())?;
    let records = worklog_records::list_records(root, &worklog_records::RecordFilter::default())?;
    let materials = material_store::list_materials(root, &material_store::MaterialFilter::default())?;

    let task_refs: Vec<project_store::ProjectRefItem> = tasks
        .items
        .iter()
        .map(|task| project_store::ProjectRefItem {
            project_id: clean_project_ref(task.project_id.as_deref()).map(str::to_string),
            id: task.id.clone(),
            title: task.title.clone(),
        })
        .collect();

    // 记录自身没有 project_id：经 linked_task_ids 指向的任务派生所属项目。
    let task_projects: std::collections::BTreeMap<&str, &str> = tasks
        .items
        .iter()
        .filter_map(|task| {
            clean_project_ref(task.project_id.as_deref())
                .map(|project| (task.id.as_str(), project))
        })
        .collect();
    let mut record_refs: Vec<project_store::ProjectRefItem> = Vec::new();
    let mut record_projects: std::collections::BTreeMap<&str, Vec<&str>> =
        std::collections::BTreeMap::new();
    for record in &records.items {
        let mut projects: Vec<&str> = Vec::new();
        for task_id in &record.linked_task_ids {
            if let Some(project) = task_projects.get(task_id.as_str()) {
                if !projects.contains(project) {
                    projects.push(project);
                }
            }
        }
        for project in &projects {
            record_refs.push(project_store::ProjectRefItem {
                project_id: Some(project.to_string()),
                id: record.id.clone(),
                title: record.title.clone(),
            });
        }
        record_projects.insert(record.id.as_str(), projects);
    }

    let material_refs: Vec<project_store::ProjectRefItem> = materials
        .items
        .iter()
        .map(|material| project_store::ProjectRefItem {
            project_id: clean_project_ref(material.related_project_id.as_deref())
                .map(str::to_string),
            id: material.material_id.clone(),
            title: material.title.clone(),
        })
        .collect();

    let groups = project_store::project_refs(&project_store::ProjectRefsInput {
        tasks: task_refs,
        materials: material_refs,
        records: record_refs,
    });
    let group = groups
        .into_iter()
        .find(|group| group.project_id == id)
        .unwrap_or_else(|| project_store::ProjectRefsGroup {
            project_id: id.to_string(),
            tasks: Vec::new(),
            materials: Vec::new(),
            records: Vec::new(),
        });

    let mut knowledge: std::collections::BTreeMap<String, ProjectKnowledgeRef> =
        std::collections::BTreeMap::new();
    let mut push_link = |link: &task_store::KnowledgeLink,
                         source_kind: &str,
                         source_id: &str,
                         source_title: &str| {
        knowledge
            .entry(link.id.clone())
            .or_insert_with(|| ProjectKnowledgeRef {
                knowledge_id: link.id.clone(),
                references: Vec::new(),
            })
            .references
            .push(ProjectKnowledgeReference {
                source_kind: source_kind.to_string(),
                source_id: source_id.to_string(),
                source_title: source_title.to_string(),
                reason: link.reason.clone(),
                linked_at: link.linked_at.clone(),
            });
    };
    for task in &tasks.items {
        if clean_project_ref(task.project_id.as_deref()) != Some(id) {
            continue;
        }
        for link in &task.related_knowledge {
            push_link(link, "task", &task.id, &task.title);
        }
    }
    for record in &records.items {
        let in_project = record_projects
            .get(record.id.as_str())
            .map(|projects| projects.contains(&id))
            .unwrap_or(false);
        if !in_project {
            continue;
        }
        for link in &record.related_knowledge {
            push_link(link, "record", &record.id, &record.title);
        }
    }
    drop(push_link);

    Ok(ProjectOverview {
        project,
        task_count: group.tasks.len(),
        record_count: group.records.len(),
        material_count: group.materials.len(),
        knowledge_count: knowledge.len(),
        tasks: group.tasks,
        records: group.records,
        materials: group.materials,
        knowledge: knowledge.into_values().collect(),
        broken_tasks: tasks.broken,
        broken_records: records.broken,
        broken_materials: materials.broken,
    })
}

#[tauri::command(async)]
pub(crate) fn project_create(
    state: State<'_, SharedHost>,
    draft: project_store::ProjectDraft,
) -> Result<project_store::Project, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    project_create_impl(&root, &policy, draft, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn project_update(
    state: State<'_, SharedHost>,
    id: String,
    patch: project_store::ProjectPatch,
) -> Result<project_store::Project, String> {
    let root = work_root(&state)?;
    let policy = current_rule_policy(&state)?;
    project_update_impl(&root, &policy, &id, patch, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn project_list(
    state: State<'_, SharedHost>,
) -> Result<project_store::ProjectListing, String> {
    let root = work_root(&state)?;
    project_store::list_projects(&root)
}

#[tauri::command(async)]
pub(crate) fn project_overview(
    state: State<'_, SharedHost>,
    project_id: String,
) -> Result<ProjectOverview, String> {
    let root = work_root(&state)?;
    project_overview_impl(&root, &project_id)
}

// ---------------------------------------------------------------------------
// 项目复盘存档（OD-PRJ-601）
//
// 一个项目一份最新复盘：work/复盘/项目/<project_id>.md。宿主只校验五段固定
// 标题与 #t-… 引用，草稿可覆盖并留 .bak；已确认复盘拒绝覆盖。
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub(crate) fn project_review_read(
    state: State<'_, SharedHost>,
    project_id: String,
) -> Result<project_review_store::ProjectReviewRead, String> {
    let root = work_root(&state)?;
    project_review_store::read_project_review(&root, &project_id)
}

#[tauri::command(async)]
pub(crate) fn project_review_save(
    state: State<'_, SharedHost>,
    project_id: String,
    task_ids: Vec<String>,
    content: String,
) -> Result<project_review_store::ProjectReviewReceipt, String> {
    let root = work_root(&state)?;
    project_review_store::save_project_review(
        &root,
        &project_id,
        &task_ids,
        &content,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn project_review_confirm(
    state: State<'_, SharedHost>,
    project_id: String,
) -> Result<project_review_store::ProjectReviewReceipt, String> {
    let root = work_root(&state)?;
    project_review_store::confirm_project_review(&root, &project_id, task_shell::now_secs())
}
