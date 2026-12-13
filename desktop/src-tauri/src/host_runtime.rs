//! 宿主共享状态与命令层共用的辅助入口（从 lib.rs 迁出）。
//!
//! 这里收敛三类东西：
//!   * 宿主进程状态：`HostState` / `SharedHost` 与端点事实只读快照 `HostSnapshot`；
//!   * 引擎调用守卫：`with_engine_call` / `with_call_gate` / `stop_engine`（OD-ARCH-023/024）；
//!   * 命令层共用的辅助：红线闸门、路径授权、工作根读取与事件通道常量。
//!
//! commands/* 一律从 `crate::host_runtime` 引入这些项，不再反向依赖 crate 根（lib.rs）；
//! lib.rs 保留 `run()` 启动装配与 `build_state()`，经本模块取状态类型。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{Emitter, Manager, State};

use crate::action_gate;
use crate::admission;
use crate::app_paths::AppPaths;
use crate::profile_rules;
use crate::settings;
use crate::task_shell;
use crate::engine_bridge::{EngineBridge, EventSink};
use crate::engine_lifecycle::EngineLifecycle;
use crate::engine_supervisor::{EngineConfig, EngineSupervisor};
use crate::vault_index;

/// UI 事件通道名。UI 只订阅这一个通道，拿到的都是归一化事件。
const TASK_EVENT_CHANNEL: &str = "omni://task-event";
/// 切换 Profile 后后台补装插件的结果通道（OD-ARCH-121）。
///
/// 与任务事件分开：这条只在装配收尾时出现一次，界面按它刷新缺件卡与状态条。
pub(crate) const PROFILE_PLUGINS_EVENT: &str = "omni://profile-plugins";
/// 用户在设置页保存场景声明后广播（OD-ARCH-123）。
///
/// **只覆盖「应用内保存」这一条路径**：外部手改文件仍由指纹轮询提示、不热重载
/// （OD-ARCH-052 第 2 步的边界）。分开的理由是「谁改的」决定「界面该不该跟着变」：
/// 用户刚点完保存，界面还按旧入口显示，等于告诉用户刚保存的东西没生效。
pub(crate) const PROFILE_DECL_EVENT: &str = "omni://profile-decl";
/// 自定义 Profile 清单变化后广播（OD-ARCH-125）。
///
/// 新建、移除、从回收站恢复都会改动 `profiles/index.v1.json`。顶栏只在
/// 「清单为空」时拉一次，之后不再重读；设置页里恢复完再回顶栏，用户
/// 看到的还是旧清单，切不过去。这条事件只表示「清单变了，重读一次」，
/// 不带任何业务数据。
pub(crate) const PROFILE_REGISTRY_EVENT: &str = "omni://profile-registry";

pub(crate) struct HostState {
    pub(crate) paths: AppPaths,
    pub(crate) bridge: EngineBridge,
    /// OD-ARCH-023：引擎调用与模型权限变更的串行化边界。
    ///
    /// 所有可能启动/触达引擎的命令都必须先取得调用守卫，并在同一守卫内完成
    /// 「准入 → 启动引擎 → 动作」；权限变更则独占同一把锁。这样就不存在
    /// “先取旧准入结果、撤权完成后再启动引擎”的窗口。
    pub(crate) lifecycle: Arc<EngineLifecycle>,
    /// 知识库链接索引快照（OD-KB-001 P3-S04）。
    ///
    /// 只在内存：显式刷新时整体替换；读命令只读取完整快照，绝不暴露构建中的
    /// 半成品。每次构建都重新校验设置里的根，不跨根复用旧快照。
    pub(crate) vault_index: Arc<Mutex<Option<vault_index::LinkIndex>>>,
}

pub(crate) type SharedHost = Arc<Mutex<HostState>>;

/// 端点事实读取用的只读快照（OD-ARCH-049 之后的 050 修复）。
///
/// 为什么要单独放一份：引擎冷启动时 `with_engine_call` 会**持有 SharedHost 锁**
/// 直到 `initialize` 结束（最长 90 秒）。如果「读端点事实」也去抢那把锁，界面就会
/// 在这段时间里拿不到事实，表现为「模型：未识别 / 端点事实还没读出来」。
///
/// 快照里的三样东西在运行期都不变（配置只由环境变量与磁盘覆盖文件决定，覆盖文件
/// 由分类器每次现读），因此读事实不需要任何宿主锁，也不会看到过期状态。
pub(crate) struct HostSnapshot {
    pub(crate) paths: AppPaths,
    /// 引擎配置快照。覆盖文件（provider/模型）会随用户操作变化，因此这里可更新；
    /// 更新只动这份快照与 supervisor 的同一字段，不需要宿主锁。
    pub(crate) config: Mutex<EngineConfig>,
    pub(crate) lifecycle: Arc<EngineLifecycle>,
}

/// 覆盖文件变化后，同步 supervisor 与端点事实快照里的 patch 列表（OD-ARCH-050）。
///
/// 不重新解析 env、不动隔离边界；只保证两处配置看到同一份磁盘事实。
pub(crate) fn sync_model_overlay(app: &tauri::AppHandle, host: &SharedHost, app_root: &std::path::Path) {
    {
        let host = host.lock().unwrap();
        host.bridge
            .supervisor()
            .lock()
            .unwrap()
            .config_mut()
            .sync_overlay(app_root);
    }
    if let Some(snap) = app.try_state::<HostSnapshot>() {
        snap.config.lock().unwrap().sync_overlay(app_root);
    }
}

/// 换 Profile 后把新配置同时装进 supervisor 与只读快照（OD-ARCH-110）。
///
/// 抽成函数的原因：两处配置必须来自**同一次** `EngineConfig::from_env`，分别解析
/// 可能得到不同结果；而「界面 / 准入 / 引擎启动」三处读到的 Profile 必须一致。
/// 锁顺序与 `sync_model_overlay` 相同：宿主锁 → supervisor 锁，快照锁独立。
pub(crate) fn adopt_engine_config(
    supervisor: &Arc<Mutex<EngineSupervisor>>,
    snapshot: Option<&Mutex<EngineConfig>>,
    fresh: EngineConfig,
) {
    *supervisor.lock().unwrap().config_mut() = fresh.clone();
    if let Some(config) = snapshot {
        *config.lock().unwrap() = fresh;
    }
}

pub(crate) fn bridge_sink(app: tauri::AppHandle) -> EventSink {
    Arc::new(move |event: serde_json::Value| {
        // 归一化事件原样转发；UI 侧负责按 seq 去重与排序。
        let _ = app.emit(TASK_EVENT_CHANNEL, event);
    })
}

/// 当前生效的引擎配置与设置目录（只读快照），用于触达引擎前的准入判定。
fn admission_context(state: &SharedHost) -> Result<(EngineConfig, std::path::PathBuf), serde_json::Value> {
    let host = state.lock().unwrap();
    let config = host.bridge.supervisor().lock().unwrap().config().clone();
    Ok((config, host.paths.config.clone()))
}

/// 屏障拒绝时的统一结构（OD-ARCH-023）。
fn engine_call_blocked(reason: &str) -> serde_json::Value {
    serde_json::json!({
        "engine_error_code": "permission_change_blocked",
        "message": format!(
            "模型权限变更未完成（{}）。为避免用变更前的权限处理新输入，宿主已拒绝一切新的引擎调用。请在设置中重试该权限变更，或先停止引擎。",
            reason
        ),
        "detail": { "reason": "permission_change_blocked", "enforced_by": "host" },
    })
}

/// 在**引擎调用守卫**内完成「准入 → 启动引擎 → 动作」（OD-ARCH-023）。
///
/// 关键：准入判定与引擎启动在同一临界区内完成，且凭据被盖上当前权限世代。
/// 守卫存活期间 [`apply_model_permission_change`] 无法开始，因此不存在
/// “先取得旧准入结果、撤权完成后再启动引擎”的时序。
pub(crate) fn with_engine_call<F>(
    sink: &EventSink,
    state: &SharedHost,
    refusal: &str,
    act: F,
) -> Result<serde_json::Value, serde_json::Value>
where
    F: FnOnce(
        &mut HostState,
        &admission::AdmissionGrant,
        serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value>,
{
    let lifecycle = {
        let host = state.lock().unwrap();
        Arc::clone(&host.lifecycle)
    };
    // 屏障期间直接拒绝；守卫存活期间权限变更无法开始。
    let gate = lifecycle
        .begin_call()
        .map_err(|reason| engine_call_blocked(&reason))?;

    let (config, config_dir) = admission_context(state)?;
    let admitted = match action_gate::authorize_engine(
        &config,
        &config_dir,
        refusal,
        Some(&config.engine_state_dir),
    ) {
        action_gate::Decision::Allow(admitted) => admitted.stamp_epoch(gate.epoch()),
        action_gate::Decision::Deny {
            code,
            message,
            detail,
        } => {
            return Err(serde_json::json!({
                "engine_error_code": code,
                "message": message,
                "detail": detail,
            }));
        }
        action_gate::Decision::NeedConfirm { .. } => {
            return Err(serde_json::json!({
                "engine_error_code": "admission_need_confirm",
                "message": "准入判定返回了待确认，不能用于引擎调用。",
                "detail": { "enforced_by": "host" },
            }));
        }
    };
    // 非重入校验：守卫已持有互斥锁，直接读它持有的世代，**不得**再调用
    // lifecycle.is_current()（会自锁 —— OD-ARCH-024 修复）。
    if gate.current_epoch() != admitted.grant().epoch() {
        return Err(engine_call_blocked("权限世代已变化"));
    }

    let mut host = state.lock().unwrap();
    let descriptor = host.bridge.ensure_initialized(sink, admitted.grant())?;
    act(&mut host, admitted.grant(), descriptor)
}

/// 只做准入、**不启动引擎**的受守卫调用（OD-ARCH-023）。
///
/// 用于「有副作用但不启动引擎」的入口（例如提交前准备隔离工作目录）：
/// 同样必须在生命周期守卫内完成，避免与权限变更交错。
pub(crate) fn with_call_gate<F>(
    state: &SharedHost,
    refusal: &str,
    act: F,
) -> Result<serde_json::Value, serde_json::Value>
where
    F: FnOnce(&admission::AdmissionGrant) -> Result<serde_json::Value, serde_json::Value>,
{
    let lifecycle = {
        let host = state.lock().unwrap();
        Arc::clone(&host.lifecycle)
    };
    let gate = lifecycle
        .begin_call()
        .map_err(|reason| engine_call_blocked(&reason))?;
    let (config, config_dir) = admission_context(state)?;
    let admitted = match action_gate::authorize_engine(
        &config,
        &config_dir,
        refusal,
        Some(&config.engine_state_dir),
    ) {
        action_gate::Decision::Allow(admitted) => admitted.stamp_epoch(gate.epoch()),
        action_gate::Decision::Deny {
            code,
            message,
            detail,
        } => {
            return Err(serde_json::json!({
                "engine_error_code": code,
                "message": message,
                "detail": detail,
            }));
        }
        action_gate::Decision::NeedConfirm { .. } => {
            return Err(serde_json::json!({
                "engine_error_code": "admission_need_confirm",
                "message": "准入判定返回了待确认，不能用于引擎调用。",
                "detail": { "enforced_by": "host" },
            }));
        }
    };
    // 非重入校验（同 with_engine_call）：不得在守卫内再次加锁。
    if gate.current_epoch() != admitted.grant().epoch() {
        return Err(engine_call_blocked("权限世代已变化"));
    }
    act(admitted.grant())
}

/// 停止引擎（OD-ARCH-024）。
///
/// 这是“任务命令 vs 关闭”唯一并发边界的落地点，顺序与锁范围都是关键：
///   1. 取出 supervisor 句柄（宿主锁**只在此短暂持有**）；
///   2. 在 **supervisor 锁内原子地** `begin_stop()`：置位“正在关闭”并摘除通道。
///      任务命令的「判定 + 发送」也在这把锁内（`EngineBridge::rpc` →
///      `EngineSupervisor::with_channel`），因此不存在“检查通过后被关闭抢先”的
///      窗口：命令要么在关闭前把请求发出去，要么在锁内看到“关闭中”并**立即**
///      得到“未发送”的明确结论。
///   3. 耗时的协议关闭与进程收尾（`finish_stop`）在**不持有任何锁**的情况下执行，
///      状态/结果/取消因此不会被排队到关闭结束；
///      耗时上界为 `grace + 5s`（协议关闭）+ `grace`（进程终止），当前 `grace = 10s`
///      时单次最长约 25 秒，但这段等待**不占用宿主锁与 supervisor 锁**。
///   4. 收尾：重置 bridge 的“已初始化”状态，并清除“正在关闭”。
pub(crate) fn stop_engine(
    state: &SharedHost,
    grace: Duration,
) -> Result<serde_json::Value, String> {
    let supervisor = {
        let host = state.lock().unwrap();
        host.bridge.supervisor()
    };
    // OD-ARCH-074：收尾时需要引擎状态目录来核验并回收遗留子进程组。
    let engine_state_dir = supervisor.lock().unwrap().config().engine_state_dir.clone();

    // 临界区：与任务命令的“判定 + 发送”互斥（锁内只做两件 O(µs) 的事）。
    let detached = {
        let mut guard = supervisor.lock().unwrap();
        guard.begin_stop()
    };

    let outcome = match detached {
        None => Ok((false, None)),
        Some(channel) => EngineSupervisor::finish_stop(channel, grace, &engine_state_dir),
    };

    // 通道已被摘除：无论关闭成功与否，旧引擎都不再可用，如实重置自身状态。
    {
        let mut host = state.lock().unwrap();
        host.bridge.mark_stopped();
    }
    {
        let mut guard = supervisor.lock().unwrap();
        guard.end_stop();
    }

    match outcome {
        Ok((forced, exit_code)) => Ok(serde_json::json!({
            "forced_terminate": forced,
            "process_exit_code": exit_code,
            "note": if forced { "超出优雅等待，已强制终止" } else { "引擎已优雅退出" },
        })),
        Err(message) => Err(message),
    }
}


/// 窗口销毁时的引擎收尾（OD-ARCH-024 第四轮：统一关闭入口）。
///
/// 生产窗口销毁回调**只能**经本函数收尾引擎，不自行持有 `SharedHost` 锁等待关闭：
/// 它复用与命令触发停止相同的 `stop_engine()`——宿主锁只在取 supervisor 句柄与
/// “进入关闭”时短暂持有，耗时的协议关闭与进程收尾在**锁外**完成。因此窗口销毁期间
/// 状态/结果/取消仍能立刻取得宿主锁，并按既定语义快速返回（关闭前送达，或“关闭中、
/// 未发送”），不会被排队到关闭结束。
pub(crate) fn on_window_destroyed_shutdown(state: &SharedHost) {
    let _ = stop_engine(state, Duration::from_secs(5));
    // 0.2.48：窗口关闭时也做一次 Windows 孤儿 DSH node 清扫。
    // 旧行为只在 RunEvent::Exit 兜底；仅关闭窗口时可能留下一个 node。
    let engine_state = match state.lock() {
        Ok(host) => Some(host.paths.engine_state.clone()),
        Err(_) => None,
    };
    if let Some(dir) = engine_state {
        crate::process_owner::cleanup_child_on_exit(&dir);
    }
}

/// 启动日志只需要「可排序、可读」，不引入额外依赖：用 epoch 秒替代带时区的格式化时间。
pub(crate) fn chrono_like_stamp() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

pub(crate) fn work_root(state: &State<'_, SharedHost>) -> Result<std::path::PathBuf, String> {
    let config_dir = {
        let host = state.lock().unwrap();
        host.paths.config.clone()
    };
    settings::effective_working_root(&config_dir).map(|eff| eff.root)
}


/// 红线扫描 + 隐私掩码的统一入口。命中红线直接拒绝；返回掩码后的文本与计数。
pub(crate) fn gate_user_text(
    text: &str,
    policy: &profile_rules::RulePolicy,
    target: &str,
) -> Result<(String, profile_rules::MaskCounts), String> {
    let hits = task_shell::red_line_scan_with(text, policy);
    if !hits.is_empty() {
        let mut detail = String::new();
        for hit in &hits {
            detail.push_str(&format!("{}（{} 处）；", hit.label, hit.count));
        }
        return Err(format!(
            "{target}命中红线扫描，已拒绝写入：{detail}该扫描仅为启发式，不代表合规判断。"
        ));
    }
    Ok(profile_rules::mask_privacy(text, policy))
}

pub(crate) fn add_counts(total: &mut profile_rules::MaskCounts, extra: profile_rules::MaskCounts) {
    total.id_card += extra.id_card;
    total.phone += extra.phone;
}

/// 只接受本次选择框登记过的真实落点（导入、设根目录用）。
pub(crate) fn authorize_selected_path(raw: &str) -> Result<std::path::PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("路径为空。".to_string());
    }
    let path = std::path::Path::new(trimmed);
    if !path.is_absolute() {
        return Err(format!("路径必须是绝对路径：{trimmed}"));
    }
    let real = crate::app_paths::resolve_real_path(path)?;
    crate::host_access::assert_authorized(&real)?;
    Ok(real)
}

/// 已登记，或落在成果根/库根内（读取材料、附件用）。

pub(crate) fn authorize_selected_or_known_root(
    state: &State<'_, SharedHost>,
    raw: &str,
) -> Result<std::path::PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("路径为空。".to_string());
    }
    let path = std::path::Path::new(trimmed);
    if !path.is_absolute() {
        return Err(format!("路径必须是绝对路径：{trimmed}"));
    }
    let real = crate::app_paths::resolve_real_path(path)?;
    if crate::host_access::registry().is_authorized(&real) {
        return Ok(real);
    }
    let config_dir = {
        let host = state.lock().map_err(|_| "宿主状态锁不可用。".to_string())?;
        host.paths.config.clone()
    };
    let artifact_root = settings::effective_root(&config_dir)?.root;
    if real.starts_with(&artifact_root) {
        return Ok(real);
    }
    if let Ok(library) = settings::effective_library_root(&config_dir) {
        let library_root = crate::app_paths::resolve_real_path(&library.root)
            .unwrap_or_else(|_| library.root.clone());
        if real.starts_with(&library_root) || real.starts_with(&library.root) {
            return Ok(real);
        }
    }
    Err(format!(
        "拒绝读取 {}：这个路径不是本次从文件选择框选中的文件，也不在成果目录/库根内。",
        real.display()
    ))
}
