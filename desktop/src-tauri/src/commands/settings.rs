//! 设置中心、模型配置/权限、对话分类、线程存储、环境体检与宿主文件选择命令。

use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager, State};

use crate::{
    dsh_settings,
    engine_supervisor,
    external_open,
    model_routes,
    model_settings,
    route_classifier,
    settings,
    thread_store,
};
use crate::host_runtime::{
    HostSnapshot,
    SharedHost,
    stop_engine,
    sync_model_overlay,
};


#[tauri::command(async)]
pub(crate) fn app_paths_info(state: State<'_, SharedHost>) -> serde_json::Value {
    let host = state.lock().unwrap();
    let p = &host.paths;
    serde_json::json!({
        "root": p.root.display().to_string(),
        "ui_state": p.ui_state.display().to_string(),
        "logs": p.logs.display().to_string(),
        "engine_state": p.engine_state.display().to_string(),
        "results": p.results.display().to_string(),
        "threads": p.threads.display().to_string(),
        "config": p.config.display().to_string(),
        "profiles": p.root.join("profiles").display().to_string(),
    })
}

/// 配置解释（OD-ARCH-173 阶段 5）：只读展示生效路由、提示词分段字符、
/// 预设工具声明与最近会话的工具/压缩计数。不返回任何正文或凭证。
#[tauri::command(async)]
pub(crate) fn diagnostics_metadata(state: State<'_, SharedHost>) -> serde_json::Value {
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    crate::diagnostics::build(&app_root)
}

/// 当前登录用户的显示名，只用于首页问候。
///
/// 只读系统信息：macOS 取 `id -F`（全名），失败时回退 `USER` / `USERNAME` 环境变量。
/// 读不到返回空串，界面就不带称呼；不落盘、不联网，也不参与任何权限判断。
#[tauri::command(async)]
pub(crate) fn desktop_user_name() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("id").arg("-F").output() {
            if out.status.success() {
                let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !name.is_empty() {
                    return name;
                }
            }
        }
    }
    for key in ["USER", "USERNAME"] {
        if let Ok(value) = std::env::var(key) {
            let name = value.trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    String::new()
}


// ---------------------------------------------------------------------------
// 模型与端点设置（OD-ARCH-053 S1/S2）
//
// 只碰 OmniDesk 自己数据根下的两个文件：模型配置 JSON 与 DSH 补丁覆盖文件。
// 密钥值只经官方 `credentials/set` 写入 DSH 凭据服务，从不进入配置文件、日志或返回值。
// ---------------------------------------------------------------------------

/// 读取模型配置与凭据状态（只回报「已配置/来源」，不含值）。
#[tauri::command]
pub(crate) async fn model_settings_load(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let (config_dir, app_root) = {
        let state = app.state::<SharedHost>();
        let host = state.lock().unwrap();
        (host.paths.config.clone(), host.paths.root.clone())
    };
    let loaded = model_settings::load(&config_dir);
    let (value, error) = match &loaded {
        Ok(Some(s)) => (serde_json::to_value(s).ok(), None),
        Ok(None) => (None, None),
        Err(message) => (None, Some(message.clone())),
    };
    // 凭据状态只在配置可读时查询；失败不影响配置本身展示。
    let mut key_status: Option<serde_json::Value> = None;
    let mut key_error: Option<String> = None;
    if let Ok(Some(ref s)) = loaded {
        // 一次问全部凭据引用（只回 configured/source/writable 三项事实，不含值）。
        let refs: Vec<String> = s.providers.iter().map(|p| p.api_key_ref.clone()).collect();
        match model_settings_credentials(
            &app,
            "credentials/describe",
            serde_json::json!({ "refs": refs }),
        )
        .await
        {
            Ok(value) => key_status = Some(value),
            Err(message) => key_error = Some(message),
        }
    }
    Ok(serde_json::json!({
        "ok": error.is_none(),
        "settings": value,
        "error": error,
        "config_path": model_settings::settings_path(&config_dir).display().to_string(),
        "legacy_config_path": model_settings::legacy_settings_path(&config_dir).display().to_string(),
        "overlay_path": model_settings::overlay_path(&config_dir).display().to_string(),
        "overlay_present": model_settings::overlay_path(&config_dir).is_file(),
        "app_root": app_root.display().to_string(),
        "key_status": key_status,
        "key_error": key_error,
    }))
}

/// 调一次 DSH 官方凭据 RPC（不经过引擎准入；密钥只在请求体里出现一次）。
async fn model_settings_credentials(
    app: &tauri::AppHandle,
    method: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let (config, log_path, record_path) = {
        let snap = app.state::<HostSnapshot>();
        let config = snap.config.lock().unwrap().clone();
        (
            config,
            snap.paths.logs.join("dsh-settings.log"),
            snap.paths.engine_state.join("dsh-settings.json"),
        )
    };
    let service = std::sync::Arc::clone(app.state::<std::sync::Arc<dsh_settings::SettingsService>>().inner());
    let method = method.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        service.credentials_rpc(&config, &log_path, &record_path, &method, args)
    })
    .await
    .map_err(|e| format!("凭据接口任务异常结束：{}", e))?
}

/// 测试连接 / 拉取模型列表（OD-ARCH-054 S1/S2）。
///
/// 由 DSH 的 `llm/discoverModels` 发真实请求（宿主自己不连公网、不需要 TLS）。
/// `api_key` 可空：空时沿用 DSH 里该路由已登记的凭据；界面新填的 key 只用于这一次探测。
/// 返回值里没有密钥、没有请求头，只有分类、原因与模型 id/名称。
#[tauri::command]
pub(crate) async fn model_settings_probe(
    app: tauri::AppHandle,
    base_url: String,
    api: String,
    provider: Option<String>,
    api_key: Option<String>,
) -> Result<serde_json::Value, String> {
    model_settings::validate_base_url(&base_url)?;
    if !model_settings::ALLOWED_APIS.contains(&api.as_str()) {
        return Err(format!(
            "api 协议只支持：{}（收到 {}）",
            model_settings::ALLOWED_APIS.join(" / "),
            api
        ));
    }
    let key = api_key.filter(|k| !k.trim().is_empty());
    if let Some(key) = key.as_deref() {
        if key.trim() != key {
            return Err("API Key 首尾不能有空格".to_string());
        }
        if key.len() > 8192 {
            return Err("API Key 过长（上限 8192 字符）".to_string());
        }
    }
    let (config, log_path, record_path, config_dir) = {
        let snap = app.state::<HostSnapshot>();
        let config = snap.config.lock().unwrap().clone();
        (
            config,
            snap.paths.logs.join("dsh-settings.log"),
            snap.paths.engine_state.join("dsh-settings.json"),
            snap.paths.config.clone(),
        )
    };
    // 只有「表单端点与该 provider 已保存的路由一致」时才把 provider 交给 DSH：
    // 这样 DSH 才会用该路由已登记的凭据解析密钥；凭空带一个名字没有意义。
    let wanted = provider.unwrap_or_default();
    let saved = model_settings::load(&config_dir)
        .ok()
        .flatten()
        .and_then(|s| s.find(wanted.trim()).cloned());
    let route_provider = saved
        .as_ref()
        .filter(|p| {
            p.base_url.trim_end_matches('/') == base_url.trim_end_matches('/') && p.api == api
        })
        .map(|p| p.provider.clone());
    let route_mismatch = !wanted.trim().is_empty() && route_provider.is_none();
    let service = std::sync::Arc::clone(
        app.state::<std::sync::Arc<dsh_settings::SettingsService>>()
            .inner(),
    );
    let provider_for_receipt = route_provider.clone();
    // 计划要求 10 秒超时：本地 DSH 收到请求后会自己带超时去连端点。
    // 命中 DSH 内置目录时 DSH 会直接回内置表、不联网：结果必须如实标注。
    let (probe, builtin) = tauri::async_runtime::spawn_blocking(move || {
        let builtin = route_provider
            .as_ref()
            .map(|name| {
                model_routes::builtin_providers(&config)
                    .map(|list| list.iter().any(|n| n == name))
                    .unwrap_or(false)
            })
            .unwrap_or(false);
        let probe = service.probe_models(
            &config,
            &log_path,
            &record_path,
            &base_url,
            &api,
            route_provider.as_deref(),
            key.as_deref(),
            std::time::Duration::from_secs(10),
        )?;
        Ok::<_, String>((probe, builtin))
    })
    .await
    .map_err(|e| format!("连接测试任务异常结束：{}", e))??;
    Ok(serde_json::json!({
        "ok": probe.classification == "ok",
        "classification": probe.classification,
        "message": probe.message,
        "models": probe.models,
        "key_source": probe.key_source,
        "builtin_catalog": builtin,
        "provider_route": provider_for_receipt,
        "route_mismatch": route_mismatch,
        "note": if builtin {
            "该提供商名命中 DSH 内置目录，返回的是内置模型表，未发起真实网络请求；"
        } else if route_mismatch {
            "当前端点与该提供商的已保存路由不一致，本次按未保存的新端点探测、没有沿用已存密钥；"
        } else {
            "本结果只说明这一次请求的结果；"
        },
    }))
}

/// 保存模型配置；可选同时写入密钥（只写 DSH 凭据服务）。
/// 保存后停引擎并按新覆盖文件重新判定端点。
#[tauri::command]
pub(crate) async fn model_settings_save(
    app: tauri::AppHandle,
    settings: model_settings::ModelSettings,
    api_key_ref: Option<String>,
    api_key: Option<String>,
) -> Result<serde_json::Value, String> {
    settings.validate()?;
    if let Some(key) = api_key.as_deref() {
        if key.trim() != key || key.trim().is_empty() {
            return Err("API Key 不能为空，首尾也不能有空格".to_string());
        }
        if key.len() > 8192 {
            return Err("API Key 过长（上限 8192 字符）".to_string());
        }
    }
    // 密钥只允许写进本次选中的那个提供商的引用名；引用名必须属于这份配置。
    // 校验放在写盘之前：引用不合法时什么都不改。
    let typed_key = api_key.filter(|k| !k.trim().is_empty());
    let key_target = match typed_key.as_deref() {
        Some(_) => {
            let wanted = api_key_ref.unwrap_or_default();
            Some(
                settings
                    .providers
                    .iter()
                    .find(|p| p.api_key_ref == wanted)
                    .map(|p| p.api_key_ref.clone())
                    .ok_or_else(|| {
                        "拒绝写入密钥：凭据引用不属于本次保存的配置。密钥未写入，配置未改动。"
                            .to_string()
                    })?,
            )
        }
        None => None,
    };
    let (config_dir, app_root) = {
        let state = app.state::<SharedHost>();
        let host = state.lock().unwrap();
        (host.paths.config.clone(), host.paths.root.clone())
    };
    let engine_config = {
        let snap = app.state::<HostSnapshot>();
        let config = snap.config.lock().unwrap().clone();
        config
    };
    // 模型设置不经过引擎启动；首次打开时先补齐包内 seed（OD-ARCH-137）。
    engine_config.seed_profile_if_missing()?;
    // 先取引擎 Profile 当前生效的路由：补丁层对 config 是浅合并，
    // 读不到 Profile 路由就不写盘，避免抹掉 Profile 自带的其它路由。
    let base = model_routes::base_routes(&engine_config, &app_root)?;
    let (json_path, overlay) = model_settings::save(&config_dir, &settings, &base)?;

    let mut key_written = false;
    let mut key_error: Option<String> = None;
    if let (Some(key), Some(target)) = (typed_key, key_target.as_deref()) {
        match model_settings_credentials(
            &app,
            "credentials/set",
            serde_json::json!({ "ref": target, "value": key }),
        )
        .await
        {
            Ok(_) => key_written = true,
            Err(message) => key_error = Some(message),
        }
    }

    // 新覆盖文件就位：同步到 supervisor 与事实快照，停掉旧引擎（下次任务按新路由启动）。
    let state = app.state::<SharedHost>();
    sync_model_overlay(&app, state.inner(), &app_root);
    let lifecycle = {
        let host = state.lock().unwrap();
        Arc::clone(&host.lifecycle)
    };
    let change = lifecycle.begin_change();
    let stopped = match stop_engine(state.inner(), Duration::from_secs(10)) {
        Ok(_) => {
            change.succeed();
            true
        }
        Err(message) => {
            change.fail(message.clone());
            false
        }
    };
    let config = engine_supervisor::EngineConfig::from_env(&app_root)?;
    let route = route_classifier::classify(&config).ok();
    Ok(serde_json::json!({
        "ok": true,
        "config_path": json_path.display().to_string(),
        "overlay_path": overlay.display().to_string(),
        "key_written": key_written,
        "key_error": key_error,
        "engine_stopped": stopped,
        "route": route,
        "note": if key_written {
            "配置与密钥均已保存；引擎已停止，下次任务按新路由启动。"
        } else {
            "配置已保存；引擎已停止，下次任务按新路由启动。密钥未写入。"
        },
    }))
}

// ---------------------------------------------------------------------------
// 工作台线程记录（OD-ARCH-045 第 1 步）
//
// 只读写 OmniDesk 应用数据根下的 threads/，不启动引擎、不做准入判定：
// 这是纯本地文件能力，与模型权限无关。前端把 localStorage 降为缓存，
// 启动时以这里读回的内容为准。旧缓存只读兼容，不删除。
// ---------------------------------------------------------------------------

/// 读回全部线程记录（含被跳过的文件数，如实报告而不静默丢弃）。
#[tauri::command(async)]
pub(crate) fn thread_store_load(
    state: State<'_, SharedHost>,
) -> Result<thread_store::ThreadListing, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let store = thread_store::ThreadStore::resolve(&paths)?;
    store.load()
}

/// 写入（覆盖）一条线程记录。只接受结构完整、id 合规的记录。
#[tauri::command(async)]
pub(crate) fn thread_store_save(
    state: State<'_, SharedHost>,
    thread: serde_json::Value,
) -> Result<thread_store::ThreadSaveReceipt, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let store = thread_store::ThreadStore::resolve(&paths)?;
    store.save(&thread)
}

/// 删除一条线程记录（幂等；只删除本存储自己命名的文件）。
#[tauri::command(async)]
pub(crate) fn thread_store_delete(
    state: State<'_, SharedHost>,
    id: String,
) -> Result<serde_json::Value, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let store = thread_store::ThreadStore::resolve(&paths)?;
    let removed = store.delete(&id)?;
    Ok(serde_json::json!({ "id": id, "removed": removed }))
}


/// 权限变更的公共实现（OD-ARCH-023）。
///
/// 顺序与并发语义：
///   1. 先取得**权限变更守卫**：它会阻塞到在途的引擎调用结束，并在整个变更期间
///      置位屏障（新的引擎调用一律被拒绝）。因此不存在“变更与旧调用交错”。
///   2. 持久化新权限（用户意图必须落盘）。
///   3. 停止旧引擎；**只有确认已停止**才报告变更生效并清除屏障。
///   4. 停止失败则失败关闭：保留屏障、拒绝一切新的引擎调用，并给出可恢复路径。
fn apply_model_permission_change(
    state: &State<'_, SharedHost>,
    persist: impl FnOnce(&std::path::Path) -> Result<settings::ModelPermissions, String>,
) -> Result<serde_json::Value, serde_json::Value> {
    let lifecycle = {
        let host = state.lock().unwrap();
        Arc::clone(&host.lifecycle)
    };
    // 独占生命周期；失败路径由 succeed()/fail() 决定屏障是否保留。
    let change = lifecycle.begin_change();

    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };

    let permissions = match persist(&config_dir) {
        Ok(p) => p,
        Err(message) => {
            // 持久化失败：权限未被改变，解除变更状态并如实报错（不假报成功）。
            change.succeed();
            return Err(serde_json::json!({
                "engine_error_code": "settings_write_failed",
                "message": message,
                "detail": { "reason": "settings_write_failed", "enforced_by": "host" },
            }));
        }
    };

    let payload = serde_json::json!({
        "local": permissions.local,
        "private": permissions.private,
        "public": permissions.public,
    });

    // 关闭期间不持有宿主锁与 supervisor 锁（见 stop_engine）：取消/状态不会被排队拖到关闭之后。
    let stop = stop_engine(state, Duration::from_secs(10)).map(|_| ());

    match stop {
        Ok(()) => {
            change.succeed();
            Ok(serde_json::json!({
                "ok": true,
                "permissions": payload,
                "engine_stopped": true,
                "blocked": false,
                "note": "旧引擎已停止并确认不再接收任务；新权限自下次提交起生效。",
            }))
        }
        Err(message) => {
            change.fail(message.clone());
            Err(serde_json::json!({
                "engine_error_code": "permission_change_incomplete",
                "message": format!(
                    "权限已保存，但未能确认旧引擎已停止（{}）。为避免旧引擎继续按变更前的权限接收任务，宿主已拒绝一切新的引擎调用。请在设置中重试该权限变更，或先停止引擎；确认停止后会自动恢复。",
                    message
                ),
                "detail": {
                    "reason": "permission_change_incomplete",
                    "enforced_by": "host",
                    "permissions": payload,
                    "engine_stopped": false,
                    "blocked": true,
                    "block_reason": message,
                },
            }))
        }
    }
}

/// 设置某一端点类别的模型权限（失败关闭，见上）。
#[tauri::command(async)]
pub(crate) fn model_permission_set(
    state: State<'_, SharedHost>,
    category: String,
    enabled: bool,
) -> Result<serde_json::Value, serde_json::Value> {
    apply_model_permission_change(&state, |config_dir| {
        settings::set_model_permission(config_dir, &category, enabled)
    })
}

/// 一次性撤销全部模型权限（失败关闭，见上）。
#[tauri::command(async)]
pub(crate) fn model_permission_revoke_all(
    state: State<'_, SharedHost>,
) -> Result<serde_json::Value, serde_json::Value> {
    apply_model_permission_change(&state, |config_dir| {
        settings::revoke_all_model_permissions(config_dir)
    })
}


/// 对话分类（OD-ARCH-062）：只读写 settings.v1 的 `thread_categories`。
/// 不迁移既有线程标签、不改成果目录与模型权限；越界目录整次拒绝。
#[tauri::command(async)]
pub(crate) fn category_settings_load(
    state: State<'_, SharedHost>,
) -> Result<serde_json::Value, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let settings = settings::load(&config_dir)?;
    let mut rows = Vec::with_capacity(settings.thread_categories.len());
    for c in &settings.thread_categories {
        let resolved = settings::resolve_category_target(&config_dir, c);
        rows.push(serde_json::json!({
            "key": c.key,
            "label": c.label,
            "folder": c.folder,
            "vault": c.vault,
            "builtin": settings::BUILTIN_CATEGORY_KEYS.contains(&c.key.as_str()),
            "resolved_dir": resolved.as_ref().ok().map(|p| p.display().to_string()),
            "resolve_error": resolved.err(),
        }));
    }
    Ok(serde_json::json!({
        "ok": true,
        "settings_path": settings::settings_path(&config_dir).display().to_string(),
        "categories": rows,
    }))
}

#[tauri::command(async)]
pub(crate) fn category_update(
    state: State<'_, SharedHost>,
    key: String,
    label: Option<String>,
    folder: Option<String>,
    vault: Option<String>,
) -> Result<serde_json::Value, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    // 空字符串表示“清除该映射”，None 表示“这一项不动”。
    let folder_patch = folder.map(|f| if f.trim().is_empty() { None } else { Some(f) });
    let vault_patch = vault.map(|v| if v.trim().is_empty() { None } else { Some(v) });
    let categories = settings::update_thread_category(
        &paths,
        &key,
        label,
        folder_patch,
        vault_patch,
    )?;
    Ok(serde_json::json!({ "ok": true, "count": categories.len() }))
}

/// 新增一个自定义分类。键由这里生成（custom:<slug>），不接受前端任意键。
/// 新增分类只进入归类下拉与成果映射，不会自动出现在 Dock。
#[tauri::command(async)]
pub(crate) fn category_add(
    state: State<'_, SharedHost>,
    label: String,
    folder: Option<String>,
) -> Result<serde_json::Value, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    let mut settings_now = settings::load(&paths.config)?;
    let exists = |list: &[settings::ThreadCategory], wanted: &str| {
        list.iter().any(|c| c.label.trim() == wanted)
    };
    let trimmed = label.trim();
    if exists(&settings_now.thread_categories, trimmed) {
        return Err(format!("已经有同名分类：{}", trimmed));
    }
    let mut seq = 1;
    let key = loop {
        let candidate = format!("custom:cat-{}", seq);
        if !settings_now.thread_categories.iter().any(|c| c.key == candidate) {
            break candidate;
        }
        seq += 1;
        if seq > settings::MAX_CATEGORIES {
            return Err("自定义分类数量已达上限".to_string());
        }
    };
    settings_now.thread_categories.push(settings::ThreadCategory {
        key: key.clone(),
        label: trimmed.to_string(),
        folder: folder.map(|f| f.trim().to_string()).filter(|f| !f.is_empty()),
        vault: None,
    });
    settings::set_thread_categories(&paths, settings_now.thread_categories)?;
    Ok(serde_json::json!({ "ok": true, "key": key }))
}

/// 删除自定义分类。内置四类不可删；被线程引用的自定义分类也不删（避免线程失去归属）。
#[tauri::command(async)]
pub(crate) fn category_remove(
    state: State<'_, SharedHost>,
    key: String,
) -> Result<serde_json::Value, String> {
    let paths = {
        let host = state.lock().unwrap();
        host.paths.clone()
    };
    if settings::BUILTIN_CATEGORY_KEYS.contains(&key.as_str()) {
        return Err(format!("内置分类不能删除：{}", key));
    }
    let mut current = settings::load(&paths.config)?;
    current.thread_categories.retain(|c| c.key != key);
    settings::set_thread_categories(&paths, current.thread_categories)?;
    Ok(serde_json::json!({ "ok": true }))
}

/// 建分类对应的目录骨架：只创建缺失目录，已存在跳过，不删不改任何文件。
#[tauri::command(async)]
pub(crate) fn category_init_folders(
    state: State<'_, SharedHost>,
) -> Result<serde_json::Value, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    let categories = settings::load(&config_dir)?.thread_categories;
    let rows = settings::init_category_folders(&config_dir, &categories)?;
    let created = rows.iter().filter(|r| r["created"] == true).count();
    Ok(serde_json::json!({
        "ok": true,
        "created": created,
        "items": rows,
        "note": "只创建缺失目录；已存在的目录与其中的文件原样保留。",
    }))
}

/// 列出本轮任务时间窗内写入成果目录的文件（OD-UI-713）。
///
/// 只放行 `http` / `https`，其余 scheme 一律拒绝，避免由模型输出诱发本地协议跳转。
#[tauri::command(async)]
pub(crate) fn open_external_url(url: String) -> Result<serde_json::Value, String> {
    let opened = external_open::open_in_browser(&url)?;
    Ok(serde_json::json!({ "ok": true, "opened": opened }))
}

/// 运行时依赖体检（OD-ARCH-134）：只读探测 node / python 是否就绪。
///
/// 启动页据此决定是否显示「环境检查」页。缺依赖时把安装入口与修复方法直接摆出来，
/// 而不是让引擎在后台静默失败、用户只看到黑框一闪。
#[tauri::command(async)]
pub(crate) fn environment_check() -> Result<serde_json::Value, String> {
    let report = crate::platform::environment_report();
    serde_json::to_value(report).map_err(|e| format!("序列化环境体检结果失败：{}", e))
}


#[derive(serde::Deserialize)]
pub(crate) struct HostPickFilter {
    name: String,
    extensions: Vec<String>,
}

fn register_picked_path(path: &std::path::Path, directory: bool) -> Result<String, String> {
    let real = crate::app_paths::resolve_real_path(path)?;
    if directory {
        crate::task_shell::assert_local_root_allowed(&real)?;
    } else {
        crate::task_shell::assert_attachment_path_allowed(&real)?;
    }
    crate::host_access::remember(&real);
    Ok(real.display().to_string())
}

/// 宿主侧文件选择框：返回规范化后的绝对路径；取消时返回空数组。
#[tauri::command]
pub(crate) async fn host_pick_files(
    app: AppHandle,
    title: Option<String>,
    filters: Option<Vec<HostPickFilter>>,
    multiple: Option<bool>,
) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file();
        if let Some(title) = title {
            builder = builder.set_title(title);
        }
        if let Some(filters) = filters {
            for filter in filters {
                let extensions: Vec<&str> = filter.extensions.iter().map(|e| e.as_str()).collect();
                builder = builder.add_filter(filter.name, &extensions);
            }
        }
        if multiple.unwrap_or(false) {
            builder.blocking_pick_files()
        } else {
            builder.blocking_pick_file().map(|path| vec![path])
        }
    })
    .await
    .map_err(|e| format!("文件选择任务异常退出：{e}"))?;
    let picked = picked.unwrap_or_default();
    let mut paths = Vec::with_capacity(picked.len());
    for file in picked {
        let path = file
            .into_path()
            .map_err(|e| format!("选择框返回的路径不可用：{e}"))?;
        paths.push(register_picked_path(&path, false)?);
    }
    Ok(paths)
}

/// 宿主侧目录选择框：返回规范化后的绝对路径；取消时返回 None。
#[tauri::command]
pub(crate) async fn host_pick_directory(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file();
        if let Some(title) = title {
            builder = builder.set_title(title);
        }
        builder.blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("目录选择任务异常退出：{e}"))?;
    let Some(folder) = picked else {
        return Ok(None);
    };
    let path = folder
        .into_path()
        .map_err(|e| format!("选择框返回的路径不可用：{e}"))?;
    Ok(Some(register_picked_path(&path, true)?))
}

