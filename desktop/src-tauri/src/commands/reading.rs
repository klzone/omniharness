//! 阅读 / RSS 命令（OD-HARDEN-2043 任务 D：从 lib.rs 机械迁出，签名与行为不变）。

use tauri::State;

use crate::host_runtime::authorize_selected_path;
use crate::reading_store;
use crate::rss_store;
use crate::task_shell;
use crate::host_runtime::SharedHost;

// ---------------------------------------------------------------------------
// 健脑室 RSS 订阅（OD-READ-002 阶段 1）
//
// 订阅清单与文章元数据只落在阅读目录的 rss/ 下；文章正文与普通书共用
// books/<book_id>.json，批注继续走 reading_store 的既有命令。
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub(crate) fn rss_subscriptions_list(
    state: State<'_, SharedHost>,
) -> Result<Vec<rss_store::RssSubscription>, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    rss_store::list_subscriptions(&paths)
}

#[tauri::command(async)]
pub(crate) fn rss_preset_sources() -> Vec<rss_store::RssPresetSource> {
    rss_store::preset_sources()
}

#[tauri::command(async)]
pub(crate) fn rss_subscription_add(
    state: State<'_, SharedHost>,
    url: String,
    name: Option<String>,
) -> Result<rss_store::RssSubscription, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    rss_store::add_subscription(&paths, &url, name.as_deref())
}

#[tauri::command(async)]
pub(crate) fn rss_subscription_remove(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<(), String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    rss_store::remove_subscription(&paths, &id)
}

#[tauri::command(async)]
pub(crate) fn rss_articles_list(
    state: State<'_, SharedHost>,
) -> Result<Vec<rss_store::RssArticleMeta>, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    rss_store::list_articles(&paths)
}

#[tauri::command(async)]
pub(crate) fn rss_article_mark_read(
    state: State<'_, SharedHost>,
    book_id: String,
) -> Result<rss_store::RssArticleMeta, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    rss_store::mark_article_read(&paths, &book_id)
}

/// 收藏/取消收藏一篇订阅文章；只写 articles/<book_id>.json。
#[tauri::command(async)]
pub(crate) fn rss_article_set_favorite(
    state: State<'_, SharedHost>,
    book_id: String,
    favorite: bool,
) -> Result<rss_store::RssArticleMeta, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    rss_store::set_article_favorite(&paths, &book_id, favorite)
}

/// 「允许内网订阅源」开关（OD-HARDEN-2043）。默认关；只影响订阅源，正文媒体不受影响。
#[tauri::command(async)]
pub(crate) fn rss_settings_get(state: State<'_, SharedHost>) -> Result<bool, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    rss_store::allow_private_feeds(&paths)
}

/// 保存「允许内网订阅源」开关。
#[tauri::command(async)]
pub(crate) fn rss_settings_set_allow_private_feeds(
    state: State<'_, SharedHost>,
    allow: bool,
) -> Result<bool, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    rss_store::set_allow_private_feeds(&paths, allow)
}

/// 单篇 RSS 文章正文回填：重新抓取所属 feed，按 guid/link 匹配后补齐媒体标记。
#[tauri::command(async)]
pub(crate) async fn rss_refresh_article(
    state: State<'_, SharedHost>,
    book_id: String,
) -> Result<rss_store::RssArticleRefreshResult, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    tauri::async_runtime::spawn_blocking(move || rss_store::refresh_article(&paths, &book_id))
        .await
        .map_err(|e| format!("RSS 文章回填任务异常退出：{e}"))?
}

#[tauri::command(async)]
pub(crate) async fn rss_fetch(
    state: State<'_, SharedHost>,
    subscription_id: Option<String>,
) -> Result<rss_store::RssFetchReport, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        rss_store::fetch(&paths, subscription_id.as_deref())
    })
    .await
    .map_err(|e| format!("RSS 拉取任务异常退出：{e}"))?
}

// ---------------------------------------------------------------------------
// 读书阅读笔记（OD-READ-001）
//
// 书目、正文与批注只落仓库外阅读目录；导入只读用户显式选择的文件，
// 不扫描目录、不写知识库。AI 整理稿由前端经既有模型链路生成，
// 只有用户点保存时才进入 `reading_note_save`。
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub(crate) fn reading_library(
    state: State<'_, SharedHost>,
) -> Result<reading_store::ReadingLibrary, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    reading_store::library(&paths)
}

#[tauri::command(async)]
pub(crate) fn reading_import_book(
    state: State<'_, SharedHost>,
    path: String,
) -> Result<reading_store::ReadingImportResult, String> {
    let authorized = authorize_selected_path(&path)?;
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    reading_store::import_book(&paths, &authorized.display().to_string())
}

#[tauri::command(async)]
pub(crate) fn reading_book(
    state: State<'_, SharedHost>,
    book_id: String,
) -> Result<reading_store::ReadingBook, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::read_book_at(&root, &book_id)
}

#[tauri::command(async)]
pub(crate) fn reading_annotation_add(
    state: State<'_, SharedHost>,
    book_id: String,
    draft: reading_store::ReadingAnnotationDraft,
) -> Result<reading_store::ReadingAnnotation, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::add_annotation_at(&root, &book_id, draft, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn reading_annotation_update(
    state: State<'_, SharedHost>,
    book_id: String,
    annotation_id: String,
    patch: reading_store::ReadingAnnotationPatch,
) -> Result<reading_store::ReadingAnnotation, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::update_annotation_at(
        &root,
        &book_id,
        &annotation_id,
        patch,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn reading_annotation_delete(
    state: State<'_, SharedHost>,
    book_id: String,
    annotation_id: String,
) -> Result<reading_store::ReadingBookMeta, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::delete_annotation_at(&root, &book_id, &annotation_id, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn reading_progress_set(
    state: State<'_, SharedHost>,
    book_id: String,
    percent: f64,
) -> Result<reading_store::ReadingBookMeta, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::set_progress_at(&root, &book_id, percent, task_shell::now_secs())
}

#[tauri::command(async)]
pub(crate) fn reading_time_add(
    state: State<'_, SharedHost>,
    book_id: String,
    seconds: u64,
) -> Result<reading_store::ReadingProgress, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::add_reading_time_at(&root, &book_id, seconds)
}

#[tauri::command(async)]
pub(crate) fn reading_note_save(
    state: State<'_, SharedHost>,
    book_id: String,
    title: String,
    markdown: String,
    annotation_ids: Vec<String>,
) -> Result<reading_store::ReadingSavedNote, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::save_note_at(
        &root,
        &book_id,
        &title,
        &markdown,
        annotation_ids,
        task_shell::now_secs(),
    )
}

#[tauri::command(async)]
pub(crate) fn reading_note_read(
    state: State<'_, SharedHost>,
    book_id: String,
    note_id: String,
) -> Result<String, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::read_note_at(&root, &book_id, &note_id)
}

#[tauri::command(async)]
pub(crate) fn reading_export_notes(
    state: State<'_, SharedHost>,
    book_id: String,
) -> Result<reading_store::ReadingNoteFile, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::export_notes_at(&root, &book_id, task_shell::now_secs())
}

#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct ReadingStatsView {
    books: usize,
    finished: usize,
    chars: usize,
    annotations: usize,
    notes: usize,
    thoughts: usize,
    rss_articles: usize,
    month_minutes: u64,
    streak_days: u32,
}

/// 首页阅读统计（OD-READ-003）：本地书目聚合 + RSS 文章篇数；失败原样返回，不补零。
#[tauri::command(async)]
pub(crate) fn reading_stats(state: State<'_, SharedHost>) -> Result<ReadingStatsView, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    let stats = reading_store::reading_stats_at(&root)?;
    let rss_articles = rss_store::article_count(&paths)?;
    Ok(ReadingStatsView {
        books: stats.books,
        finished: stats.finished,
        chars: stats.chars,
        annotations: stats.annotations,
        notes: stats.notes,
        thoughts: stats.thoughts,
        rss_articles,
        month_minutes: stats.month_minutes,
        streak_days: stats.streak_days,
    })
}

/// 从当前书的 EPUB 包内取一个媒体文件（图片/音频/视频），返回 base64。
#[tauri::command]
pub(crate) async fn reading_media_extract(
    state: State<'_, SharedHost>,
    book_id: String,
    media_ref: String,
) -> Result<task_shell::ReadingMediaPayload, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let root = reading_store::resolve_reading_root(&paths)?;
        let book = reading_store::read_book_at(&root, &book_id)?;
        if book.source_format != "epub" {
            return Err("只有 EPUB 书籍支持包内媒体读取。".to_string());
        }
        task_shell::read_reading_media(&book.source_path, &media_ref)
    })
    .await
    .map_err(|e| format!("媒体读取任务异常退出：{e}"))?
}

/// 导入时落在 meta/ 的 EPUB 封面。
#[tauri::command]
pub(crate) async fn reading_cover_image(
    state: State<'_, SharedHost>,
    book_id: String,
) -> Result<task_shell::ReadingMediaPayload, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let root = reading_store::resolve_reading_root(&paths)?;
        reading_store::read_cover_at(&root, &book_id)
    })
    .await
    .map_err(|e| format!("封面读取任务异常退出：{e}"))?
}

/// 删除一本本地书籍（保留 exports/）；订阅文章由存储层拒绝。
#[tauri::command(async)]
pub(crate) fn reading_delete_book(
    state: State<'_, SharedHost>,
    book_id: String,
) -> Result<(), String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::delete_book_at(&root, &book_id)
}

/// 本地书籍改名：只更新 books/ 与 meta/ 的 title，订阅文章一律拒绝。
#[tauri::command(async)]
pub(crate) fn reading_rename_book(
    state: State<'_, SharedHost>,
    book_id: String,
    title: String,
) -> Result<reading_store::ReadingBookMeta, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    let root = reading_store::resolve_reading_root(&paths)?;
    reading_store::rename_book_at(&root, &book_id, &title)
}

/// 旧 EPUB/MOBI 正文回填：补齐媒体标记、作者与封面，并按引文重定位批注。
#[tauri::command]
pub(crate) async fn reading_refresh_content(
    state: State<'_, SharedHost>,
    book_id: String,
) -> Result<reading_store::ReadingRefreshResult, String> {
    let paths = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let root = reading_store::resolve_reading_root(&paths)?;
        reading_store::refresh_content_at(&root, &book_id)
    })
    .await
    .map_err(|e| format!("正文回填任务异常退出：{e}"))?
}

/// RSS 正文里的远程图片：http/https、最多 2 跳重定向、10s 超时、8 MiB 上限。
#[tauri::command]
pub(crate) async fn reading_remote_media(
    state: State<'_, SharedHost>,
    url: String,
) -> Result<task_shell::ReadingMediaPayload, String> {
    let audit_dir = {
        let host = state
            .lock()
            .map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.engine_state.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        task_shell::read_remote_media(&url, Some(&audit_dir))
    })
    .await
    .map_err(|e| format!("图片读取任务异常退出：{e}"))?
}
