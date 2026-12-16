//! 引擎生命周期、任务提交、会话管理与准入状态命令（OD-ARCH-023 / OD-ARCH-041 / OD-ARCH-048 / OD-ARCH-050）。

use std::sync::Arc;
use std::time::Duration;

use tauri::{Manager, State};

use crate::{
    admission,
    engine_supervisor,
    model_effort_fallback,
    model_routes,
    pending_writes,
    profile_rules,
    task_shell,
};
use crate::host_runtime::{
    HostSnapshot,
    SharedHost,
    bridge_sink,
    stop_engine,
    sync_model_overlay,
    with_engine_call,
};
use crate::commands::tasks::{
    pending_write_dir,
    resolve_submit_workspace_dir,
};
use crate::commands::profiles::profile_asset_dir;

/// 读取引擎描述（会确保子进程已启动并完成 initialize）。
///
/// 描述符来自引擎 omni.initialize 的真实返回，本层不虚构能力表。
#[tauri::command]
pub(crate) async fn engine_describe(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
) -> Result<serde_json::Value, serde_json::Value> {
    let sink = bridge_sink(app);
    let host_state = Arc::clone(state.inner());
    // 先准入、后触达宿主：拒绝时不得启动子进程或初始化引擎。
    // 准入与启动在同一守卫内完成（OD-ARCH-023）。
    //
    // **异步执行（OD-ARCH-048 修复）：** `with_engine_call` 会拉起引擎（冷启动
    // 数秒）且会等宿主全局锁；同步命令占住 Tauri 主线程时，启动界面与场景切换
    // 都会整页卡死、只能强制退出。改到阻塞线程池执行，等待不再落在 UI 线程。
    let joined = tauri::async_runtime::spawn_blocking(move || {
        with_engine_call(
            &sink,
            &host_state,
            admission::DESCRIBE_REFUSAL_MESSAGE,
            |_host, _grant, descriptor| Ok(descriptor),
        )
    })
    .await;
    match joined {
        Ok(result) => result,
        Err(e) => Err(serde_json::json!({
            "engine_error_code": "host_task_join_failed",
            "message": format!("读取引擎描述的后台任务异常结束：{}", e),
            "detail": { "reason": "host_task_join_failed", "enforced_by": "host" },
        })),
    }
}

#[tauri::command]
pub(crate) async fn engine_health(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    // OD-ARCH-048 修复：只读健康快照也要等宿主全局锁。当另一条引擎命令正在
    // 冷启动/等待模型目录（最长 60s）时，同步读锁会把这段等待压到 UI 线程上，
    // 表现为切场景整页卡死。改到阻塞线程池执行。
    // 异步命令不能借用 `State<'_, _>`（future 必须是 'static），改用 AppHandle。
    let host_state = {
        let state = app.state::<SharedHost>();
        Arc::clone(state.inner())
    };
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let mut host = host_state.lock().unwrap();
        let root = host.paths.root.display().to_string();
        host.bridge.health(&root)
    })
    .await;
    joined.map_err(|e| format!("读取引擎健康状态的后台任务异常结束：{}", e))
}

/// 只读引擎描述：已初始化时返回真实描述，否则返回 null。
///
/// 与 `engine_describe` 不同，本命令**绝不启动引擎**；界面轮询必须用它，
/// 否则每次探测都会拉起一次冷启动，初始化失败时会形成 5 秒一次的重启循环。
#[tauri::command]
pub(crate) async fn engine_describe_if_running(
    app: tauri::AppHandle,
) -> Result<Option<serde_json::Value>, String> {
    let host_state = {
        let state = app.state::<SharedHost>();
        Arc::clone(state.inner())
    };
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let host = host_state.lock().unwrap();
        host.bridge.descriptor_if_initialized()
    })
    .await;
    joined.map_err(|e| format!("读取引擎只读描述的后台任务异常结束：{e}"))
}

/// 组装提交给引擎的参数（OD-WT-812）。
///
/// provider、model 与 reasoning_effort 是三个独立可选参数：
///   * provider/model 有值就下发——无档位也能按任务偏好切模型；
///   * reasoning_effort 单独可选——只换档位不换模型也成立；
///   * 三者都空时保持旧请求形状（引擎沿用当前会话路由）。
/// 宿主只做透传与空值清洗，不推断、不补默认值。
#[allow(clippy::too_many_arguments)]
pub(crate) fn engine_submit_params(
    prompt_text: String,
    intent: Option<String>,
    workspace_dir: Option<String>,
    idempotency_key: Option<String>,
    engine_session_id: Option<String>,
    reasoning_effort: Option<String>,
    provider: Option<String>,
    model: Option<String>,
) -> serde_json::Value {
    let mut params = serde_json::json!({
        "prompt_text": prompt_text,
        "intent": intent.unwrap_or_else(|| "material_writing".to_string()),
    });
    if let Some(dir) = workspace_dir {
        params["workspace_dir"] = serde_json::json!(dir);
    }
    if let Some(key) = idempotency_key {
        params["idempotency_key"] = serde_json::json!(key);
    }
    // OD-ARCH-034：带上既有引擎会话号即续接同一会话（真多轮）；
    // 不带就是新建会话。宿主只做透传，不解析、不猜测会话归属。
    if let Some(sid) = engine_session_id {
        let sid = sid.trim();
        if !sid.is_empty() {
            params["engine_session_id"] = serde_json::json!(sid);
        }
    }
    // OD-ARCH-176：只有显式档位才下发；引擎在 session/prompt 前按会话应用。
    if let Some(effort) = reasoning_effort {
        let effort = effort.trim();
        if !effort.is_empty() {
            params["reasoning_effort"] = serde_json::json!(effort);
        }
    }
    if let Some(provider) = provider {
        let provider = provider.trim();
        if !provider.is_empty() {
            params["provider"] = serde_json::json!(provider);
        }
    }
    if let Some(model) = model {
        let model = model.trim();
        if !model.is_empty() {
            params["model"] = serde_json::json!(model);
        }
    }
    params
}

/// 判断意图是否属于机械/结构化轻任务；若用户在设置里配置了「轻任务极速模型」，
/// 且本次调用未显式指定模型，则自动路由到极速模型。
pub(crate) fn is_fast_task_intent(intent: Option<&str>) -> bool {
    matches!(
        intent.map(str::trim),
        Some("worklog_extract" | "knowledge_ingest" | "habit_consolidation" | "writing_query_plan")
    )
}

#[tauri::command]
pub(crate) async fn engine_submit_task(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    prompt_text: String,
    intent: Option<String>,
    workspace_dir: Option<String>,
    idempotency_key: Option<String>,
    user_input_text: Option<String>,
    engine_session_id: Option<String>,
    reasoning_effort: Option<String>,
    provider: Option<String>,
    model: Option<String>,
) -> Result<serde_json::Value, serde_json::Value> {
    // 提交链路的固定顺序：红线扫描 → 端点与授权准入 → 才触达引擎。
    // 红线拒绝发生在任何引擎动作之前，且不回显命中原文或输入内容。
    //
    // 红线扫描必须针对用户原始输入，而不是拼好之后的完整提示词：
    // 提示词里的写作规则/解释规则本身包含「案件」「线索」「未公开」等
    // 边界说明用词，扫描全文会把每一次正常提交都误判为禁入内容。
    // 调用方未提供用户原文时（旧调用方），退回扫描完整提示词。
    // OD-ARCH-068：红线词表、隐私策略来自 Profile 规则资产（仓库外数据根）。
    // 没有规则文件 = 纯净底座（零关键词、不掩码）；文件损坏时**拒绝提交**，
    // 不静默退回纯净底座——否则等于悄悄关掉了用户以为还在的保护。
    let rules_view = profile_rules::load_rules(&profile_asset_dir(&state));
    if let Some(error) = rules_view.error.clone() {
        return Err(serde_json::json!({
            "engine_error_code": "profile_rules_invalid",
            "message": format!(
                "Profile 规则文件无法读取，已拒绝提交：{}。请到设置 →「规则资产」修正或恢复默认。",
                error
            ),
            "detail": {
                "reason": "profile_rules_invalid",
                "enforced_by": "host",
                "path": rules_view.path,
            },
        }));
    }
    let policy = match rules_view.rules.as_ref() {
        Some(rules) => profile_rules::RulePolicy::from_rules(rules),
        None => profile_rules::RulePolicy::clean(),
    };
    let profile_rules_loaded = !policy.is_clean();
    let scan_target = task_shell::scan_target(&prompt_text, user_input_text.as_deref());
    if let Err(message) = task_shell::assert_input_allowed_with(scan_target, &policy) {
        return Err(serde_json::json!({
            "engine_error_code": "red_line_rejected",
            "message": message,
            "detail": { "reason": "red_line_rejected", "enforced_by": "host" },
        }));
    }
    // 隐私掩码在**出站文本**上执行：前端拼进提示词的原文同样被覆盖。
    // 本地线程/界面上保留原文，不追溯改写。
    let (prompt_text, privacy_masked) = profile_rules::mask_privacy(&prompt_text, &policy);
    // OD-ARCH-049 第 3 步：执行入口终检。
    //
    // 只有调用方**明确声明了离线场景**（周报/文案/项目）的任务才进入拦截范围；
    // 首页闲聊不声明场景（intent 缺省值只是记录用），不按场景资源拦。
    // 命中同场景未决确认卡时整条任务拒绝，错误点名是哪张卡，不做“跳过部分内容”。
    if let Some(scene) = intent
        .as_deref()
        .and_then(pending_writes::scene_for_intent)
    {
        let dir = pending_write_dir(&state);
        if let Err(message) = pending_writes::scene_gate(&dir, scene, task_shell::now_secs()) {
            return Err(serde_json::json!({
                "engine_error_code": "pending_write_blocked",
                "message": message,
                "detail": {
                    "reason": "pending_write_blocked",
                    "enforced_by": "host",
                    "scenario": scene,
                },
            }));
        }
    }
    // OD-GROW-301 T1：工作目录缺省时由宿主决定，显式传入时原样下发。
    // 目录准备先于 with_engine_call 完成，失败时不触达引擎。
    let workspace_dir = match resolve_submit_workspace_dir(
        workspace_dir.as_deref(),
        task_shell::prepare_local_data_root,
    ) {
        Ok(dir) => Some(dir),
        Err(error) => return Err(error),
    };
    // 2026-10-23：不再向引擎下发任何等待上限。原版 DSH 跑一次联网检索到完成
    // 需要八分钟以上，固定秒数会误杀仍在正常运行、只是没吐字的任务。
    // 现在只有用户点「取消」才终止；进程退出、断流、上游报错仍照常落定。
    let sink = bridge_sink(app.clone());
    // OD-ARCH-045 第 3 步：引擎冷启动（ensure_initialized）可能耗时数秒，
    // 放到阻塞线程池里执行，主线程与 UI 立即返回，不再冻结窗口。
    //
    // 语义不变：准入判定、引擎启动与提交仍在同一个 EngineLifecycle 调用守卫内完成，
    // 守卫覆盖整个阻塞调用；权限变更仍无法与之交错。只是“等待”从 UI 线程挪到 worker。
    let host_state = Arc::clone(state.inner());
    let refusal = admission::SUBMIT_REFUSAL_MESSAGE;
    let prompt_text = prompt_text.clone();
    let intent = intent.clone();
    let workspace_dir = workspace_dir.clone();
    let idempotency_key = idempotency_key.clone();
    let engine_session_id = engine_session_id.clone();
    let reasoning_effort = reasoning_effort.clone();
    let provider = provider.clone();
    let model = model.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        with_engine_call(
            &sink,
            &host_state,
            refusal,
            move |host, _grant, _descriptor| {
            let mut effective_provider = provider;
            let mut effective_model = model;
            let no_explicit_route = effective_provider
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
                && effective_model
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty();
            if no_explicit_route && is_fast_task_intent(intent.as_deref()) {
                if let Ok(Some(settings)) = crate::model_settings::load(&host.paths.config) {
                    if let Some(fast) = settings.fast_default {
                        if !fast.provider.trim().is_empty() && !fast.model.trim().is_empty() {
                            effective_provider = Some(fast.provider);
                            effective_model = Some(fast.model);
                        }
                    }
                }
            }
            let params = engine_submit_params(
                prompt_text,
                intent,
                workspace_dir,
                idempotency_key,
                engine_session_id,
                reasoning_effort,
                effective_provider,
                effective_model,
            );
            host.bridge.submit_task(params)
            },
        )
    })
    .await;
    match joined {
        // 回执里如实标注：本次出站文本是否被掩码、是否加载了 Profile 规则。
        // 只回传类别计数，不回显原文。
        Ok(inner) => inner.map(|mut result| {
            if let Some(obj) = result.as_object_mut() {
                let masker_stats = obj.remove("masker");
                obj.insert(
                    "privacy_masked".to_string(),
                    serde_json::json!({
                        "id_card": privacy_masked.id_card,
                        "phone": privacy_masked.phone,
                        "masker": masker_stats,
                    }),
                );
                obj.insert(
                    "profile_rules_loaded".to_string(),
                    serde_json::json!(profile_rules_loaded),
                );
            }
            result
        }),
        Err(e) => Err(serde_json::json!({
            "engine_error_code": "host_task_join_failed",
            "message": format!("启动引擎的后台任务异常结束：{}", e),
            "detail": { "reason": "host_task_join_failed", "enforced_by": "host" },
        })),
    }
}

// ---------------------------------------------------------------------------
// 状态 / 结果 / 取消：生命周期语义（OD-ARCH-024）
//
// 这三个命令**既不会启动引擎、也不会创建引擎资源**，只是对已存在的任务做查询或收尾。
// 因此它们**不取得 EngineLifecycle 调用守卫**，也**不检查屏障**：
//   * 若取得守卫，权限变更（`begin_change` 会一直等到没有守卫）就会把取消/查询
//     一起堵住；计划明确要求“避免权限变更等待任务结束时把取消永久堵住”。
//   * 屏障只用于阻断“启动/触达引擎”的新调用；在此处拒绝反而会让用户在引擎可能
//     仍在运行时无法读取状态或取消。
// 它们只共用宿主互斥锁；关闭路径**不在这把锁上等待**（见 `stop_engine`：
// 只有取 supervisor 句柄与“进入关闭”两次 O(µs) 的加锁，耗时的关闭收尾在锁外进行）。
// “关闭中 vs 发送”的判定放在 supervisor 锁内原子完成，因此既不会把状态/结果/取消
// 排队拖住，也不存在“检查通过后被关闭抢先”的窗口。
// ---------------------------------------------------------------------------

/// 查询任务状态（只读；不启动引擎，不受权限屏障阻断）。
///
/// 关闭进行中时由**锁内的并发边界**决定语义：`stop_engine` 在 supervisor 锁内
/// 置位“正在关闭”并摘除通道，本命令在同一把锁内判定，因此只会得到两种结果之一：
/// 关闭前送达，或立即返回 `engine_shutting_down`（明确“未发送”），绝不会先通过
/// 判定、再被关闭抢先而排队到关闭结束。
pub(crate) fn task_status_impl(
    state: &SharedHost,
    omni_task_id: &str,
) -> Result<serde_json::Value, serde_json::Value> {
    let mut host = state.lock().unwrap();
    host.bridge.get_task_status(omni_task_id)
}

/// OD-ARCH-175 阶段 2：运行期思考档位拒绝的自动回退（宿主状态轮询路径）。
///
/// 只在「任务 failed + note 精确命中 DSH 档位拒绝 + 覆盖文件确实显式下发了同一
/// provider/model/effort」时触发，见 model_effort_fallback 模块头注释。
///
/// 顺序与并发边界：
///   1. 先同步重写覆盖文件（select_route 传 None effort）并同步 supervisor / 事实快照。
///      这一步明显短于引擎关闭，成功后 status note 才追加告知句；
///   2. 停止旧引擎放到后台线程执行：状态轮询不等待关闭，后台线程取得
///      lifecycle 变更守卫后由屏障拦住新任务，stop_engine 在锁外完成收尾；
///   3. 同一 (覆盖文件, provider, model, effort) 由 global_guard 保证只触发一次。
///
/// note 契约（阶段 4 验证接口）：<原 note>；已自动回退为默认思考档位，请重发任务。
/// 不自动重发失败任务。
fn maybe_auto_fallback_effort(
    app: &tauri::AppHandle,
    state: &SharedHost,
    status: &mut serde_json::Value,
) {
    if !model_effort_fallback::status_is_failed(status) {
        return;
    }
    let note = status
        .get("note")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let Some(rejection) = model_effort_fallback::parse_effort_rejection(note) else {
        return;
    };
    let app_root = {
        let host = state.lock().unwrap();
        host.paths.root.clone()
    };
    let overlay = model_routes::overlay_path(&app_root);
    let key = model_effort_fallback::route_key(&overlay, &rejection);
    match model_effort_fallback::global_guard().peek(&key) {
        // 已经回退成功：覆盖文件已不再显式下发档位，仍按原路由 key 补齐同一条告知。
        Some(model_effort_fallback::FallbackClaim::Applied) => {
            model_effort_fallback::append_fallback_note(status);
            return;
        }
        // 正在回退或已失败：不提前告知“已回退”，也不重复触发。
        Some(
            model_effort_fallback::FallbackClaim::InFlight
            | model_effort_fallback::FallbackClaim::Failed,
        ) => return,
        Some(model_effort_fallback::FallbackClaim::Started) | None => {}
    }
    let Some(routes) = model_effort_fallback::read_routes(&overlay) else {
        return;
    };
    if !routes
        .iter()
        .any(|route| model_effort_fallback::rejection_matches_route(&rejection, route))
    {
        return;
    }
    match model_effort_fallback::global_guard().claim(&key) {
        model_effort_fallback::FallbackClaim::Started => {}
        // 已经回退成功：后续轮询仍展示同一条告知，不再重复改写/重启。
        model_effort_fallback::FallbackClaim::Applied => {
            model_effort_fallback::append_fallback_note(status);
            return;
        }
        // 正在回退或已失败：不提前告知“已回退”，也不重复触发。
        model_effort_fallback::FallbackClaim::InFlight
        | model_effort_fallback::FallbackClaim::Failed => return,
    }

    let config = match engine_supervisor::EngineConfig::from_env(&app_root) {
        Ok(config) => config,
        Err(message) => {
            eprintln!("[OmniDesk][effort-fallback] 读取引擎配置失败：{message}");
            model_effort_fallback::global_guard().mark_failed(&key);
            return;
        }
    };
    if let Err(message) = model_routes::select_route(
        &config,
        &overlay,
        &config.profile,
        &rejection.provider,
        &rejection.model,
        None,
    ) {
        eprintln!("[OmniDesk][effort-fallback] 重写模型覆盖文件失败：{message}");
        model_effort_fallback::global_guard().mark_failed(&key);
        return;
    }

    // 覆盖文件已去掉显式档位：先让 supervisor 与端点事实快照看到它，再停引擎。
    sync_model_overlay(app, state, &app_root);
    model_effort_fallback::global_guard().mark_applied(&key);
    model_effort_fallback::append_fallback_note(status);

    // 停止旧引擎在后台完成：不占用轮询路径；关闭期间由 lifecycle 屏障拒绝新调用。
    let host_state = Arc::clone(state);
    let spawned = std::thread::Builder::new()
        .name("omnidesk-effort-fallback-stop".to_string())
        .spawn(move || {
            let lifecycle = {
                let host = host_state.lock().unwrap();
                Arc::clone(&host.lifecycle)
            };
            let change = lifecycle.begin_change();
            match stop_engine(&host_state, Duration::from_secs(10)) {
                Ok(_) => change.succeed(),
                Err(message) => {
                    eprintln!("[OmniDesk][effort-fallback] 停止引擎失败：{message}");
                    // 与手动切路由同一语义：未能确认停止时保持失败关闭。
                    change.fail(message);
                }
            }
        });
    if let Err(error) = spawned {
        // 路由已改、引擎未停：不撤销 guard，避免同一错误在每次轮询里反复改写。
        eprintln!("[OmniDesk][effort-fallback] 无法启动停止线程：{error}");
    }
}

/// 读取任务结果（只读；语义同 `task_status_impl`）。
pub(crate) fn task_result_impl(
    state: &SharedHost,
    omni_task_id: &str,
) -> Result<serde_json::Value, serde_json::Value> {
    let mut host = state.lock().unwrap();
    host.bridge.get_task_result(omni_task_id, false)
}

/// 请求取消任务（收尾动作；不启动引擎，不受权限屏障阻断）。
///
/// **不排队**：关闭进行中时立即返回 `engine_shutting_down`，消息明确“请求未发送”，
/// 避免用户以为取消已送达。判定与发送在 supervisor 锁内原子完成（见 `stop_engine`）。
pub(crate) fn cancel_task_impl(
    state: &SharedHost,
    omni_task_id: &str,
    timeout_seconds: f64,
) -> Result<serde_json::Value, serde_json::Value> {
    let mut host = state.lock().unwrap();
    host.bridge.cancel_task(omni_task_id, timeout_seconds)
}

/// 回传用户对审批请求的决定（OD-ARCH-066）。
///
/// 与取消同属收尾动作：不启动引擎；决定是否真的送达由引擎当前待审批集合判定，
/// 失败时界面保留待审批卡片，不假装已生效。
fn approval_respond_impl(
    state: &SharedHost,
    omni_task_id: &str,
    approval_id: &str,
    allow: bool,
) -> Result<serde_json::Value, serde_json::Value> {
    let mut host = state.lock().unwrap();
    host.bridge.approval_respond(omni_task_id, approval_id, allow)
}

/// 回传用户对结构化一次性提问的答案（OD-ARCH-088）。
///
/// 与审批同属收尾动作：不启动引擎；是否送达由引擎当前待答集合判定，失败时
/// 界面保留提问卡并显示真实错误，不假装已回答。
fn question_answer_impl(
    state: &SharedHost,
    omni_task_id: &str,
    question_id: &str,
    answers: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    let mut host = state.lock().unwrap();
    host.bridge
        .question_answer(omni_task_id, question_id, answers)
}

#[tauri::command(async)]
pub(crate) fn engine_task_status(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    omni_task_id: String,
) -> Result<serde_json::Value, serde_json::Value> {
    match task_status_impl(state.inner(), &omni_task_id) {
        Ok(mut status) => {
            // OD-ARCH-175 阶段 2：只在这条真实状态轮询路径上做回退识别。
            maybe_auto_fallback_effort(&app, state.inner(), &mut status);
            Ok(status)
        }
        Err(error) => Err(error),
    }
}

#[tauri::command(async)]
pub(crate) fn engine_task_result(
    state: State<'_, SharedHost>,
    omni_task_id: String,
) -> Result<serde_json::Value, serde_json::Value> {
    task_result_impl(state.inner(), &omni_task_id)
}

#[tauri::command(async)]
pub(crate) fn engine_cancel_task(
    state: State<'_, SharedHost>,
    omni_task_id: String,
    timeout_seconds: Option<f64>,
) -> Result<serde_json::Value, serde_json::Value> {
    cancel_task_impl(state.inner(), &omni_task_id, timeout_seconds.unwrap_or(15.0))
}

#[tauri::command(async)]
pub(crate) fn engine_approval_respond(
    state: State<'_, SharedHost>,
    omni_task_id: String,
    approval_id: String,
    allow: bool,
) -> Result<serde_json::Value, serde_json::Value> {
    approval_respond_impl(state.inner(), &omni_task_id, &approval_id, allow)
}

#[tauri::command(async)]
pub(crate) fn engine_question_answer(
    state: State<'_, SharedHost>,
    omni_task_id: String,
    question_id: String,
    answers: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    question_answer_impl(state.inner(), &omni_task_id, &question_id, answers)
}

#[tauri::command(async)]
pub(crate) fn engine_shutdown(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let lifecycle = {
        let host = state.lock().unwrap();
        Arc::clone(&host.lifecycle)
    };
    // 独占生命周期：等在途调用结束后才开始，期间拒绝新的引擎调用（OD-ARCH-023）。
    let change = lifecycle.begin_change();
    let result = stop_engine(state.inner(), Duration::from_secs(10));
    match result {
        Ok(value) => {
            // 确认停止：清除屏障（权限变更失败后的恢复路径之一）。
            change.succeed();
            Ok(value)
        }
        Err(message) => {
            // 未能确认停止：保持失败关闭。
            change.fail(message.clone());
            Err(message)
        }
    }
}

/// 设置页显式接管数据根（2026-11-30 用户反馈）。
///
/// 常规启动在「另一个宿主仍登记为活跃」时拒绝启动，这是避免误杀并发实例的
/// 保护。用户在设置页确认上一个实例已不再使用后，可在这里按 owner.json 核验
/// 并回收它留下的引擎与 DSH 子进程组；身份无法核验时依然拒绝。
#[tauri::command(async)]
pub(crate) fn engine_reclaim_foreign_owner(state: State<'_, SharedHost>) -> Result<serde_json::Value, String> {
    let engine_state_dir = {
        let host = state.lock().unwrap();
        host.paths.engine_state.clone()
    };
    let outcome = crate::process_owner::force_reclaim_owner(
        &engine_state_dir,
        Duration::from_secs(5),
    )?;
    Ok(serde_json::json!({
        "status": outcome.status,
        "action": outcome.action,
        "note": outcome.detail,
        "engine_state_dir": engine_state_dir.display().to_string(),
    }))
}

/// 会话清单：需要引擎启动，因此与描述命令共用同一准入判定。
#[tauri::command(async)]
pub(crate) fn engine_list_sessions(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    cwd: Option<String>,
    after_cursor: Option<String>,
) -> Result<serde_json::Value, serde_json::Value> {
    let sink = bridge_sink(app);
    with_engine_call(
        &sink,
        state.inner(),
        admission::DESCRIBE_REFUSAL_MESSAGE,
        move |host, _grant, _descriptor| {
            host.bridge
                .list_sessions(cwd.as_deref(), after_cursor.as_deref())
        },
    )
}

/// 重开既有会话：恢复会话不等于恢复任务，也不会重放任何轮次。
#[tauri::command(async)]
pub(crate) fn engine_recover_session(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    engine_session_id: String,
    workspace_token: Option<String>,
) -> Result<serde_json::Value, serde_json::Value> {
    let sink = bridge_sink(app);
    with_engine_call(
        &sink,
        state.inner(),
        admission::DESCRIBE_REFUSAL_MESSAGE,
        move |host, _grant, _descriptor| {
            host.bridge
                .recover_session(&engine_session_id, workspace_token.as_deref())
        },
    )
}

/// 会话分支：调用 DSH 原生 session/fork，按本轮 turn/end 的精确序号建子会话。
/// 与其它触达引擎的命令一样走 with_engine_call（准入与权限世代校验）。
#[tauri::command(async)]
pub(crate) fn engine_fork_session(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    engine_session_id: String,
    at_seq: Option<u64>,
) -> Result<serde_json::Value, serde_json::Value> {
    let sink = bridge_sink(app);
    with_engine_call(
        &sink,
        state.inner(),
        admission::DESCRIBE_REFUSAL_MESSAGE,
        move |host, _grant, _descriptor| {
            host.bridge.fork_session(&engine_session_id, at_seq)
        },
    )
}

/// 任务台账（只读元数据）。台账在 OmniDesk 自己的数据根内，不接触 DSH 数据。
#[tauri::command(async)]
pub(crate) fn engine_task_records(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    limit: Option<u32>,
) -> Result<serde_json::Value, serde_json::Value> {
    let sink = bridge_sink(app);
    with_engine_call(
        &sink,
        state.inner(),
        admission::DESCRIBE_REFUSAL_MESSAGE,
        move |host, _grant, _descriptor| host.bridge.list_task_records(limit.unwrap_or(100)),
    )
}

/// 模型目录（OD-ARCH-048）：web-api 通道直读 DSH `session/modelCatalog`。
///
/// 只返回 provider/模型名/思考等级这类**非机密**目录信息；不读、不转发凭证。
/// ACP 通道不支持该能力时，引擎返回 `unsupported`，前端据此回退到 Profile 候选。
///
/// **异步执行（OD-ARCH-048 修复）：** 该调用会触达引擎（首次要冷启动 DSH web
/// 进程，RPC 超时 60s）。同步命令占住 Tauri 主线程时，首页重新挂载（场景切换）
/// 就会整页卡住、只能强制退出——与 OD-ARCH-041 同一类问题。因此改为 async +
/// `spawn_blocking`：等待发生在工作线程，准入与引擎调用仍在同一生命周期守卫内。
#[tauri::command]
pub(crate) async fn engine_list_models(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    refresh: Option<bool>,
) -> Result<serde_json::Value, serde_json::Value> {
    let sink = bridge_sink(app);
    let host_state = Arc::clone(state.inner());
    let refusal = admission::DESCRIBE_REFUSAL_MESSAGE;
    let refresh = refresh.unwrap_or(false);
    let joined = tauri::async_runtime::spawn_blocking(move || {
        with_engine_call(&sink, &host_state, refusal, move |host, _grant, _descriptor| {
            host.bridge.list_models(refresh)
        })
    })
    .await;
    match joined {
        Ok(result) => result,
        Err(e) => Err(serde_json::json!({
            "engine_error_code": "host_task_join_failed",
            "message": format!("读取模型目录的后台任务异常结束：{}", e),
            "detail": { "reason": "host_task_join_failed", "enforced_by": "host" },
        })),
    }
}

/// 重启后恢复任务状态：只重建可证实状态，不自动重放。
#[tauri::command(async)]
pub(crate) fn engine_recover_task(
    app: tauri::AppHandle,
    state: State<'_, SharedHost>,
    omni_task_id: String,
) -> Result<serde_json::Value, serde_json::Value> {
    let sink = bridge_sink(app);
    with_engine_call(
        &sink,
        state.inner(),
        admission::DESCRIBE_REFUSAL_MESSAGE,
        move |host, _grant, _descriptor| host.bridge.recover_task(&omni_task_id),
    )
}

/// 模型端点与授权现状（只读，不启动引擎）。
///
/// 即使准入被拒绝也照常返回：用户必须先看到“端点在哪里、是否离开本机”，
/// 才能决定是否开启。分类失败同样如实返回错误，不伪报为“本机”。
///
/// **异步执行（OD-ARCH-041）：** 端点分类要起一个 node 进程（~1-2 秒）。
/// 同步命令会占住 Tauri 主线程，界面在它返回前无法重绘——场景切换时就会表现为
/// 整页卡住。改成 async 后这段等待发生在异步运行时上，界面照常可交互。
#[tauri::command]
pub(crate) async fn engine_admission_status(app: tauri::AppHandle) -> serde_json::Value {
    // OD-ARCH-050：只读快照，不取 SharedHost 锁。
    //
    // 旧实现为取 EngineConfig 去锁 SharedHost，而引擎冷启动会在持有该锁期间等
    // `initialize`（最长 90s）——于是「读事实」被堵到启动结束，界面显示「未识别」。
    let (config, config_dir, blocked) = {
        let snap = app.state::<HostSnapshot>();
        let config = snap.config.lock().unwrap().clone();
        let config_dir = snap.paths.config.clone();
        let blocked = snap.lifecycle.blocked_reason();
        (config, config_dir, blocked)
    };
    match admission::read_facts(&config, &config_dir) {
        Ok(facts) => serde_json::json!({
            "ok": true,
            "facts": admission::describe_facts(&facts),
            "error": null,
            "blocked": blocked.is_some(),
            "block_reason": blocked,
        }),
        Err(err) => serde_json::json!({
            "ok": false,
            "facts": null,
            "error": err,
            "blocked": blocked.is_some(),
            "block_reason": blocked,
        }),
    }
}

