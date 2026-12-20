//! 双端文件同步（Mac 主存储 + Windows 备份/日常使用）。
//!
//! 同步协议与三方增量逻辑沿用 `scripts/omnidesk_sync.py`（纯标准库、已有端到端测试）；
//! 本模块负责：
//!   * 在应用数据根保存同步配置（含 Service Token，权限 0600，不回显密钥）；
//!   * 按当前工作根/库根生成完整 `work` + `library` 两个同步域；
//!   * 以嵌入脚本执行一次同步，并提供应用内后台定时轮询；
//!   * 读取状态文件，向设置页报告上次同步、冲突与最近一次结果。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::app_paths::AppPaths;
use crate::settings;
use crate::store_util::write_replace_atomically;

const SYNC_SCRIPT: &str = include_str!("../../../scripts/omnidesk_sync.py");
const CONFIG_FILE: &str = "sync.json";
const SCRIPT_DIR: &str = "sync";
const SCRIPT_FILE: &str = "omnidesk_sync.py";
const STATE_FILE: &str = "state.json";
const LAST_RESULT_FILE: &str = "last-result.json";
const PROGRESS_FILE: &str = "progress.json";
const RUNNING_FILE: &str = "running.json";
const SYNC_SCHEMA: &str = "omnidesk.sync.v1";
const DEFAULT_INTERVAL_MINUTES: u32 = 30;
const MIN_INTERVAL_MINUTES: u32 = 5;
const MAX_INTERVAL_MINUTES: u32 = 24 * 60;
const MAX_SERVER_URL_CHARS: usize = 2048;
const MAX_CREDENTIAL_CHARS: usize = 4096;
const OUTPUT_LIMIT_CHARS: usize = 4000;
const MESSAGE_LIMIT_CHARS: usize = 500;

static RUN_LOCK: Mutex<()> = Mutex::new(());
static RUNNING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SyncConfig {
    #[serde(default = "default_schema")]
    pub(crate) schema: String,
    #[serde(default)]
    pub(crate) enabled: bool,
    #[serde(default)]
    pub(crate) server_url: String,
    #[serde(default)]
    pub(crate) cf_client_id: String,
    #[serde(default)]
    pub(crate) cf_client_secret: String,
    #[serde(default)]
    pub(crate) bearer_token: String,
    #[serde(default = "default_interval_minutes")]
    pub(crate) interval_minutes: u32,
    #[serde(default)]
    pub(crate) interval_seconds: u64,
    #[serde(default)]
    pub(crate) scopes: BTreeMap<String, String>,
    #[serde(default)]
    pub(crate) state_file: String,
}

fn default_schema() -> String {
    SYNC_SCHEMA.to_string()
}

fn default_interval_minutes() -> u32 {
    DEFAULT_INTERVAL_MINUTES
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            schema: SYNC_SCHEMA.to_string(),
            enabled: false,
            server_url: String::new(),
            cf_client_id: String::new(),
            cf_client_secret: String::new(),
            bearer_token: String::new(),
            interval_minutes: DEFAULT_INTERVAL_MINUTES,
            interval_seconds: u64::from(DEFAULT_INTERVAL_MINUTES) * 60,
            scopes: BTreeMap::new(),
            state_file: String::new(),
        }
    }
}

impl SyncConfig {
    fn effective_interval_minutes(&self) -> u32 {
        if self.interval_minutes > 0 {
            self.interval_minutes.clamp(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES)
        } else if self.interval_seconds > 0 {
            ((self.interval_seconds / 60) as u32).clamp(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES)
        } else {
            DEFAULT_INTERVAL_MINUTES
        }
    }

    fn has_credentials(&self) -> bool {
        (!self.cf_client_id.trim().is_empty() && !self.cf_client_secret.trim().is_empty())
            || !self.bearer_token.trim().is_empty()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct SyncConflictRecord {
    #[serde(default)]
    pub(crate) scope: String,
    #[serde(default)]
    pub(crate) rel_path: String,
    #[serde(default)]
    pub(crate) at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SyncState {
    #[serde(default)]
    last_sync: f64,
    #[serde(default)]
    snapshots: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    #[serde(default)]
    conflicts: Vec<SyncConflictRecord>,
    #[serde(default)]
    roots: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SyncLastResult {
    pub(crate) at: f64,
    pub(crate) ok: bool,
    pub(crate) exit_code: i32,
    pub(crate) message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SyncScopeView {
    pub(crate) name: String,
    pub(crate) label: String,
    pub(crate) path: String,
    pub(crate) exists: bool,
    pub(crate) files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SyncStatusView {
    pub(crate) config_path: String,
    pub(crate) state_file: String,
    pub(crate) configured: bool,
    pub(crate) enabled: bool,
    pub(crate) server_url: String,
    pub(crate) cf_client_id: String,
    pub(crate) has_secret: bool,
    pub(crate) has_bearer: bool,
    pub(crate) interval_minutes: u32,
    pub(crate) scopes: Vec<SyncScopeView>,
    pub(crate) last_sync: Option<f64>,
    pub(crate) conflicts: Vec<SyncConflictRecord>,
    pub(crate) last_result: Option<SyncLastResult>,
    pub(crate) config_error: Option<String>,
    pub(crate) running: bool,
    pub(crate) progress: Option<SyncProgress>,
    pub(crate) needs_first_align: bool,
    pub(crate) changed_roots: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SyncRunResult {
    pub(crate) ok: bool,
    pub(crate) exit_code: i32,
    pub(crate) output: String,
    pub(crate) status: SyncStatusView,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct SyncProgress {
    #[serde(default)]
    pub(crate) phase: String,
    #[serde(default)]
    pub(crate) scope: String,
    #[serde(default)]
    pub(crate) message: String,
    #[serde(default)]
    pub(crate) completed: u64,
    #[serde(default)]
    pub(crate) total: u64,
    #[serde(default)]
    pub(crate) pulled: u64,
    #[serde(default)]
    pub(crate) pushed: u64,
    #[serde(default)]
    pub(crate) backed_up: u64,
    #[serde(default)]
    pub(crate) deleted: u64,
    #[serde(default)]
    pub(crate) conflicts: u64,
    #[serde(default)]
    pub(crate) updated_at: f64,
    #[serde(default)]
    pub(crate) started_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SyncRunningRecord {
    #[serde(default)]
    started_at: f64,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct FirstAlignScopeCount {
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) label: String,
    #[serde(default)]
    pub(crate) local_root: String,
    #[serde(default)]
    pub(crate) mac_root: String,
    #[serde(default)]
    pub(crate) local_files: u64,
    #[serde(default)]
    pub(crate) mac_files: u64,
    #[serde(default)]
    pub(crate) identical: u64,
    #[serde(default)]
    pub(crate) mac_only: u64,
    #[serde(default)]
    pub(crate) local_only: u64,
    #[serde(default)]
    pub(crate) differ: u64,
    #[serde(default)]
    pub(crate) progress_files: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct FirstAlignTotals {
    #[serde(default)]
    pub(crate) local_files: u64,
    #[serde(default)]
    pub(crate) mac_files: u64,
    #[serde(default)]
    pub(crate) identical: u64,
    #[serde(default)]
    pub(crate) mac_only: u64,
    #[serde(default)]
    pub(crate) local_only: u64,
    #[serde(default)]
    pub(crate) differ: u64,
    #[serde(default)]
    pub(crate) progress_files: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct FirstAlignPreview {
    pub(crate) scopes: Vec<FirstAlignScopeCount>,
    pub(crate) totals: FirstAlignTotals,
    #[serde(default)]
    pub(crate) warnings: Vec<String>,
}

pub(crate) fn config_path(paths: &AppPaths) -> PathBuf {
    paths.config.join(CONFIG_FILE)
}

pub(crate) fn state_path(paths: &AppPaths) -> PathBuf {
    paths.root.join(SCRIPT_DIR).join(STATE_FILE)
}

fn last_result_path(paths: &AppPaths) -> PathBuf {
    paths.root.join(SCRIPT_DIR).join(LAST_RESULT_FILE)
}

fn progress_path(paths: &AppPaths) -> PathBuf {
    paths.root.join(SCRIPT_DIR).join(PROGRESS_FILE)
}

fn running_path(paths: &AppPaths) -> PathBuf {
    paths.root.join(SCRIPT_DIR).join(RUNNING_FILE)
}

fn read_running_record(paths: &AppPaths) -> Option<SyncRunningRecord> {
    let raw = fs::read_to_string(running_path(paths)).ok()?;
    serde_json::from_str::<SyncRunningRecord>(&raw).ok()
}

fn read_progress(paths: &AppPaths) -> Option<SyncProgress> {
    let raw = fs::read_to_string(progress_path(paths)).ok()?;
    let mut progress = serde_json::from_str::<SyncProgress>(&raw).ok()?;
    if let Some(running) = read_running_record(paths) {
        if running.started_at > 0.0 {
            progress.started_at = running.started_at;
        }
    }
    Some(progress)
}

fn state_needs_first_align(state: &SyncState) -> bool {
    state.last_sync <= 0.0
}

fn same_root(left: &str, right: &str) -> bool {
    let left_path = Path::new(left.trim());
    let right_path = Path::new(right.trim());
    if left_path == right_path {
        return true;
    }
    match (fs::canonicalize(left_path), fs::canonicalize(right_path)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn read_state_at(path: &Path) -> SyncState {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<SyncState>(&raw).ok())
        .unwrap_or_default()
}

fn now_epoch() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn default_scopes(paths: &AppPaths) -> Result<BTreeMap<String, String>, String> {
    let mut scopes = BTreeMap::new();
    let work = settings::effective_working_root(&paths.config)?.root;
    scopes.insert("work".to_string(), work.display().to_string());
    // library 始终对应库根，知识库（只读）只是库根下的视图/子目录，不能顶替域根。
    let library = settings::effective_library_root(&paths.config)?.root;
    scopes.insert("library".to_string(), library.display().to_string());
    let artifacts = settings::effective_root(&paths.config)?.root;
    scopes.insert("artifacts".to_string(), artifacts.display().to_string());
    let reading = crate::settings::effective_reading_root_path(paths)?;
    scopes.insert("reading".to_string(), reading.display().to_string());
    Ok(scopes)
}

fn load_config_file(path: &Path) -> Result<Option<SyncConfig>, String> {
    match fs::read_to_string(path) {
        Ok(raw) => {
            serde_json::from_str::<SyncConfig>(&raw)
                .map(Some)
                .map_err(|e| format!("同步配置文件格式错误（{}）：{e}", path.display()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取同步配置失败（{}）：{error}", path.display())),
    }
}

/// 读取配置，并把 0.2.98 只含 `work` + `library` 的配置自动补齐新同步域。
/// 仅对内置格式（已含 work 或 library）生效，避免改动旧五域手工配置。
fn load_config_for_paths(paths: &AppPaths) -> Result<Option<SyncConfig>, String> {
    let path = config_path(paths);
    let Some(mut config) = load_config_file(&path)? else {
        return Ok(None);
    };
    if config.scopes.contains_key("work") || config.scopes.contains_key("library") {
        let defaults = default_scopes(paths)?;
        let mut changed = false;
        for key in ["work", "library", "artifacts", "reading"] {
            if !config.scopes.contains_key(key) {
                if let Some(local_path) = defaults.get(key) {
                    config.scopes.insert(key.to_string(), local_path.clone());
                    changed = true;
                }
            }
        }
        if changed {
            config.schema = SYNC_SCHEMA.to_string();
            config.interval_minutes = config.effective_interval_minutes();
            config.interval_seconds = u64::from(config.interval_minutes) * 60;
            let payload = serde_json::to_vec_pretty(&config)
                .map_err(|e| format!("序列化同步配置失败：{e}"))?;
            write_replace_atomically(&path, &payload)?;
            restrict_file_permissions(&path);
        }
    }
    Ok(Some(config))
}

fn load_state(path: &Path) -> SyncState {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str::<SyncState>(&raw).unwrap_or_default(),
        Err(_) => SyncState::default(),
    }
}

fn load_last_result(path: &Path) -> Option<SyncLastResult> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<SyncLastResult>(&raw).ok()
}

fn scope_label(name: &str) -> String {
    match name {
        "work" => "工作目录（写作 · 随记 · 任务 · 素材 · 复盘）".to_string(),
        "library" => "库（知识库 · 原文 · 治理记录）".to_string(),
        "artifacts" => "成果目录（交付物与附件）".to_string(),
        "reading" => "阅读与 RSS（书目 · 进度 · 批注 · 订阅）".to_string(),
        "knowledge" => "知识库卡片与原文".to_string(),
        "writing" => "写作".to_string(),
        "worklog" => "随记".to_string(),
        "tasks" => "任务".to_string(),
        "materials" => "素材篮".to_string(),
        other => other.to_string(),
    }
}

pub(crate) fn build_status(paths: &AppPaths) -> SyncStatusView {
    let config_path = config_path(paths);
    let (config, config_error) = match load_config_for_paths(paths) {
        Ok(Some(config)) => (Some(config), None),
        Ok(None) => (None, None),
        Err(error) => (None, Some(error)),
    };
    let defaults = default_scopes(paths).unwrap_or_default();
    let scopes = config
        .as_ref()
        .map(|item| item.scopes.clone())
        .filter(|item| !item.is_empty())
        .unwrap_or(defaults);
    let state_file = config
        .as_ref()
        .map(|item| item.state_file.trim().to_string())
        .filter(|item| !item.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_path(paths));
    let state = load_state(&state_file);
    let needs_first_align = state_needs_first_align(&state);
    let changed_roots: Vec<String> = scopes
        .iter()
        .filter(|(name, path)| {
            let has_snapshot = state
                .snapshots
                .get(*name)
                .map(|items| !items.is_empty())
                .unwrap_or(false);
            if !has_snapshot {
                return false;
            }
            state
                .roots
                .get(*name)
                .map(|previous| !same_root(previous, path))
                .unwrap_or(false)
        })
        .map(|(name, _)| name.clone())
        .collect();
    let running = RUNNING.load(Ordering::SeqCst);
    let progress = if running { read_progress(paths) } else { None };
    let scope_views = scopes
        .into_iter()
        .map(|(name, path)| {
            let path_buf = PathBuf::from(&path);
            let files = state
                .snapshots
                .get(&name)
                .map(|items| items.len())
                .unwrap_or(0);
            SyncScopeView {
                label: scope_label(&name),
                exists: path_buf.is_dir(),
                name,
                path,
                files,
            }
        })
        .collect();
    let last_sync = (state.last_sync > 0.0).then_some(state.last_sync);
    let last_result = load_last_result(&last_result_path(paths));
    let (enabled, server_url, cf_client_id, has_secret, has_bearer, interval_minutes) = match &config {
        Some(item) => (
            item.enabled,
            item.server_url.clone(),
            item.cf_client_id.clone(),
            !item.cf_client_secret.trim().is_empty(),
            !item.bearer_token.trim().is_empty(),
            item.effective_interval_minutes(),
        ),
        None => (false, String::new(), String::new(), false, false, DEFAULT_INTERVAL_MINUTES),
    };
    SyncStatusView {
        config_path: config_path.display().to_string(),
        state_file: state_file.display().to_string(),
        configured: config.is_some(),
        enabled,
        server_url,
        cf_client_id,
        has_secret,
        has_bearer,
        interval_minutes,
        scopes: scope_views,
        last_sync,
        conflicts: state.conflicts,
        last_result,
        config_error,
        running,
        progress,
        needs_first_align,
        changed_roots,
    }
}

fn validate_server_url(raw: &str) -> Result<String, String> {
    let value = raw.trim().trim_end_matches('/').to_string();
    if value.is_empty() {
        return Err("请填写 Mac 端 Gateway 地址".to_string());
    }
    if value.chars().count() > MAX_SERVER_URL_CHARS {
        return Err("Gateway 地址过长".to_string());
    }
    let lower = value.to_ascii_lowercase();
    let rest = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else {
        return Err("Gateway 地址必须以 http:// 或 https:// 开头".to_string());
    };
    if rest.is_empty() || rest.starts_with('/') || value.chars().any(|c| c.is_whitespace()) {
        return Err("Gateway 地址不完整".to_string());
    }
    Ok(value)
}

fn clean_credential(raw: &str, label: &str) -> Result<String, String> {
    let value = raw.trim().to_string();
    if value.chars().count() > MAX_CREDENTIAL_CHARS {
        return Err(format!("{label}过长"));
    }
    Ok(value)
}

#[cfg(unix)]
fn restrict_file_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_file_permissions(_path: &Path) {}

pub(crate) fn save_config(paths: &AppPaths, input: SyncConfigInput) -> Result<SyncStatusView, String> {
    let existing = load_config_file(&config_path(paths))?.unwrap_or_default();
    let server_url = validate_server_url(&input.server_url)?;
    let cf_client_id = clean_credential(&input.cf_client_id, "Client ID ")?;
    let submitted_secret = clean_credential(&input.cf_client_secret, "Client Secret ")?;
    let cf_client_secret = if submitted_secret.is_empty() {
        existing.cf_client_secret.trim().to_string()
    } else {
        submitted_secret
    };
    if !cf_client_id.is_empty() && cf_client_secret.is_empty() {
        return Err("请填写 Cloudflare Service Token 的 Client Secret".to_string());
    }
    if cf_client_id.is_empty() && !cf_client_secret.is_empty() {
        return Err("请填写 Cloudflare Service Token 的 Client ID".to_string());
    }
    let bearer_token = existing.bearer_token.trim().to_string();
    let enabled = input.enabled;
    if enabled && cf_client_id.is_empty() && bearer_token.is_empty() {
        return Err("启用自动同步前需要填写 Service Token，或保留已有的访问 Token".to_string());
    }
    let interval_minutes = input
        .interval_minutes
        .clamp(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES);
    let scopes = default_scopes(paths)?;
    if scopes.is_empty() {
        return Err("无法确定本机同步目录".to_string());
    }
    let state_file = state_path(paths);
    if let Some(parent) = state_file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建同步状态目录失败：{e}"))?;
    }
    let config = SyncConfig {
        schema: SYNC_SCHEMA.to_string(),
        enabled,
        server_url,
        cf_client_id,
        cf_client_secret,
        bearer_token,
        interval_minutes,
        interval_seconds: u64::from(interval_minutes) * 60,
        scopes,
        state_file: state_file.display().to_string(),
    };
    let payload = serde_json::to_vec_pretty(&config).map_err(|e| format!("序列化同步配置失败：{e}"))?;
    let path = config_path(paths);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    write_replace_atomically(&path, &payload)?;
    restrict_file_permissions(&path);
    Ok(build_status(paths))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SyncConfigInput {
    pub(crate) enabled: bool,
    pub(crate) server_url: String,
    pub(crate) cf_client_id: String,
    pub(crate) cf_client_secret: String,
    pub(crate) interval_minutes: u32,
}

fn write_embedded_script(paths: &AppPaths) -> Result<PathBuf, String> {
    let dir = paths.root.join(SCRIPT_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("创建同步目录失败：{e}"))?;
    let path = dir.join(SCRIPT_FILE);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    if existing != SYNC_SCRIPT {
        write_replace_atomically(&path, SYNC_SCRIPT.as_bytes())?;
    }
    Ok(path)
}

fn trim_output(text: &str) -> String {
    let count = text.chars().count();
    if count <= OUTPUT_LIMIT_CHARS {
        text.to_string()
    } else {
        // 失败原因通常在输出末尾（例如 [offline_skipped]），保留首尾而不是只留开头。
        let keep = OUTPUT_LIMIT_CHARS / 2;
        let head: String = text.chars().take(keep).collect();
        let tail: String = text.chars().skip(count - keep).collect();
        format!("{head}\n…（中间已截断）…\n{tail}")
    }
}

fn summarize_message(stdout: &str, stderr: &str, exit_code: i32) -> String {
    let combined = if stderr.trim().is_empty() {
        stdout.to_string()
    } else if stdout.trim().is_empty() {
        stderr.to_string()
    } else {
        format!("{}\n{}", stdout.trim_end(), stderr.trim_end())
    };
    let line = combined
        .lines()
        .rev()
        .find(|line| {
            let text = line.trim();
            text.starts_with("[summary]") || text.starts_with("[error]") || text.starts_with("[auth_error]") || text.starts_with("[offline_skipped]") || text.starts_with("[config_error]")
        })
        .or_else(|| combined.lines().rev().find(|line| !line.trim().is_empty()))
        .unwrap_or("")
        .trim()
        .to_string();
    if line.is_empty() {
        format!("同步结束（退出码 {exit_code}）")
    } else if line.chars().count() > MESSAGE_LIMIT_CHARS {
        line.chars().take(MESSAGE_LIMIT_CHARS).collect()
    } else {
        line
    }
}

struct RunningGuard {
    paths: AppPaths,
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
        let _ = fs::remove_file(running_path(&self.paths));
        let _ = fs::remove_file(progress_path(&self.paths));
    }
}

fn begin_running(paths: &AppPaths, mode: &str, dry_run: bool) -> Result<RunningGuard, String> {
    let dir = paths.root.join(SCRIPT_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("创建同步目录失败：{e}"))?;
    let _ = fs::remove_file(progress_path(paths));
    let marker = SyncRunningRecord {
        started_at: now_epoch(),
        mode: mode.to_string(),
        dry_run,
    };
    let payload =
        serde_json::to_vec_pretty(&marker).map_err(|e| format!("序列化同步运行状态失败：{e}"))?;
    write_replace_atomically(&running_path(paths), &payload)?;
    RUNNING.store(true, Ordering::SeqCst);
    Ok(RunningGuard {
        paths: paths.clone(),
    })
}

fn state_file_of(config: &SyncConfig, paths: &AppPaths) -> PathBuf {
    let value = config.state_file.trim();
    if value.is_empty() {
        state_path(paths)
    } else {
        PathBuf::from(value)
    }
}

fn require_sync_config(paths: &AppPaths) -> Result<SyncConfig, String> {
    let config = load_config_for_paths(paths)?
        .ok_or_else(|| "还没有配置双端同步，请先填写并保存设置".to_string())?;
    if config.scopes.is_empty() {
        return Err("同步配置没有同步目录，请重新保存设置".to_string());
    }
    if config.server_url.trim().is_empty() || !config.has_credentials() {
        return Err("同步配置缺少 Gateway 地址或访问凭证".to_string());
    }
    Ok(config)
}

fn execute_sync_with(
    paths: &AppPaths,
    dry_run: bool,
    allow_before_align: bool,
    mode: &str,
    script_flag: &str,
) -> Result<SyncRunResult, String> {
    let _lock = RUN_LOCK
        .try_lock()
        .map_err(|_| "同步正在进行中，请稍候再试".to_string())?;
    let config = require_sync_config(paths)?;
    let config_path = config_path(paths);
    if !dry_run && !allow_before_align {
        let state = read_state_at(&state_file_of(&config, paths));
        if state_needs_first_align(&state) {
            return Err(
                "首次同步前请先完成首次对齐：选择「以 Mac 为准，覆盖本机」（会先备份本机文件）或「合并两端」。"
                    .to_string(),
            );
        }
    }
    let script = write_embedded_script(paths)?;
    let python = crate::platform::resolve_python()?;
    let running = begin_running(paths, mode, dry_run)?;
    let mut command = Command::new(python);
    command
        .arg(&script)
        .arg(script_flag)
        .arg("--config")
        .arg(&config_path)
        .arg("--progress-file")
        .arg(progress_path(paths))
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::platform::hide_console(&mut command);
    let output_result = command.output();
    drop(running);
    let output = output_result.map_err(|e| format!("无法启动同步进程：{e}"))?;
    let exit_code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let combined = if stderr.trim().is_empty() {
        stdout.clone()
    } else if stdout.trim().is_empty() {
        stderr.clone()
    } else {
        format!("{}\n{}", stdout.trim_end(), stderr.trim_end())
    };
    let last = SyncLastResult {
        at: now_epoch(),
        ok: exit_code == 0,
        exit_code,
        message: summarize_message(&stdout, &stderr, exit_code),
    };
    if let Ok(payload) = serde_json::to_vec_pretty(&last) {
        let path = last_result_path(paths);
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = write_replace_atomically(&path, &payload);
    }
    let result = SyncRunResult {
        ok: exit_code == 0,
        exit_code,
        output: trim_output(&combined),
        status: build_status(paths),
    };
    Ok(result)
}

pub(crate) fn run_now(paths: &AppPaths, dry_run: bool) -> Result<SyncRunResult, String> {
    let flag = if dry_run { "--dry-run" } else { "--once" };
    execute_sync_with(
        paths,
        dry_run,
        false,
        if dry_run { "dry-run" } else { "once" },
        flag,
    )
}

pub(crate) fn first_align_apply(paths: &AppPaths, mode: &str) -> Result<SyncRunResult, String> {
    match mode {
        "mac" => execute_sync_with(paths, false, true, "first-align-mac", "--align-mac"),
        "merge" => execute_sync_with(paths, false, true, "first-align-merge", "--once"),
        other => Err("未知的首次对齐方式：".to_string() + other),
    }
}

pub(crate) fn first_align_preview(paths: &AppPaths) -> Result<FirstAlignPreview, String> {
    let _config = require_sync_config(paths)?;
    let script = write_embedded_script(paths)?;
    let python = crate::platform::resolve_python()?;
    let mut command = Command::new(python);
    command
        .arg(&script)
        .arg("--align-preview")
        .arg("--json")
        .arg("--config")
        .arg(config_path(paths))
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::platform::hide_console(&mut command);
    let output = command
        .output()
        .map_err(|e| format!("无法启动对齐预检进程：{e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let line = stdout
        .lines()
        .rev()
        .find(|line| line.trim_start().starts_with('{'))
        .unwrap_or("");
    let parsed: serde_json::Value = serde_json::from_str(line).map_err(|e| {
        format!(
            "对齐预检返回格式异常：{e}（退出码 {}）",
            output.status.code().unwrap_or(-1)
        )
    })?;
    if parsed.get("ok").and_then(|value| value.as_bool()) != Some(true) {
        let message = parsed
            .get("error")
            .and_then(|value| value.as_str())
            .unwrap_or("首次对齐预检失败");
        return Err(message.to_string());
    }
    let mut preview: FirstAlignPreview =
        serde_json::from_value(parsed).map_err(|e| format!("解析对齐预检失败：{e}"))?;
    for scope in &mut preview.scopes {
        scope.label = scope_label(&scope.name);
    }
    Ok(preview)
}

fn validate_scope_roots(scopes: &BTreeMap<String, String>) -> Result<(), String> {
    let entries: Vec<(String, PathBuf, String)> = scopes
        .iter()
        .map(|(name, path)| (name.clone(), PathBuf::from(path.trim()), path.trim().to_string()))
        .collect();
    for (name, path, raw) in &entries {
        if raw.is_empty() || !path.is_absolute() {
            return Err(format!("同步域 {name} 的目录必须是绝对路径：{raw}"));
        }
    }
    for i in 0..entries.len() {
        for j in (i + 1)..entries.len() {
            let (a_name, a, _) = &entries[i];
            let (b_name, b, _) = &entries[j];
            if a == b || a.starts_with(b) || b.starts_with(a) {
                return Err(format!(
                    "同步目录不能相同或互相嵌套：{a_name} 与 {b_name}"
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn set_local_root(
    paths: &AppPaths,
    domain: &str,
    raw_path: &str,
) -> Result<SyncStatusView, String> {
    let domain = domain.trim();
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("请选择本机目录".to_string());
    }
    let mut candidate_scopes = load_config_for_paths(paths)?
        .map(|config| config.scopes)
        .filter(|scopes| !scopes.is_empty())
        .unwrap_or(default_scopes(paths)?);
    candidate_scopes.insert(domain.to_string(), trimmed.to_string());
    validate_scope_roots(&candidate_scopes)?;
    match domain {
        "work" => {
            settings::set_working_root(paths, trimmed)?;
        }
        "library" => {
            settings::set_library_root(paths, trimmed)?;
        }
        "artifacts" => {
            settings::set_artifact_root(paths, trimmed)?;
        }
        "reading" => {
            settings::set_reading_root(paths, trimmed)?;
        }
        other => return Err("未知同步域：".to_string() + other),
    }
    if let Some(mut config) = load_config_for_paths(paths)? {
        config.scopes = default_scopes(paths)?;
        let payload =
            serde_json::to_vec_pretty(&config).map_err(|e| format!("序列化同步配置失败：{e}"))?;
        write_replace_atomically(&config_path(paths), &payload)?;
        restrict_file_permissions(&config_path(paths));
    }
    Ok(build_status(paths))
}

/// 启动应用内后台同步线程；线程只读配置并调用同一同步脚本，失败不阻断应用。
pub(crate) fn spawn_background(paths: AppPaths) {
    std::thread::spawn(move || {
        let mut next_due = Instant::now() + Duration::from_secs(15);
        loop {
            std::thread::sleep(Duration::from_secs(15));
            if Instant::now() < next_due {
                continue;
            }
            let config = match load_config_for_paths(&paths) {
                Ok(Some(config)) => config,
                _ => {
                    next_due = Instant::now() + Duration::from_secs(60);
                    continue;
                }
            };
            if !config.enabled || !config.has_credentials() || config.scopes.is_empty() {
                next_due = Instant::now() + Duration::from_secs(60);
                continue;
            }
            let state = read_state_at(&state_file_of(&config, &paths));
            if state_needs_first_align(&state) {
                next_due = Instant::now() + Duration::from_secs(300);
                continue;
            }
            let interval = Duration::from_secs(u64::from(config.effective_interval_minutes()) * 60);
            next_due = Instant::now() + interval;
            if let Err(error) = execute_sync_with(&paths, false, false, "background", "--once") {
                eprintln!("[omnidesk][sync] {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_paths::AppPaths;
    use crate::test_env_lock::ENV_LOCK;

    fn test_paths(tag: &str) -> AppPaths {
        let root = std::env::temp_dir().join(format!(
            "omnidesk-sync-tests/{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let paths = AppPaths::from_root(root.join("OmniDesk").join("app"));
        paths.ensure().unwrap();
        paths
    }

    fn without_root_overrides<T>(body: impl FnOnce() -> T) -> T {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev_work = std::env::var_os("OMNIDESK_WORK_ROOT");
        let prev_knowledge = std::env::var_os("OMNIDESK_KNOWLEDGE_ROOT");
        let prev_reading = std::env::var_os(crate::reading_store::READING_ROOT_ENV);
        let prev_local = std::env::var_os("OMNIDESK_LOCAL_DATA_ROOT");
        std::env::remove_var("OMNIDESK_WORK_ROOT");
        std::env::remove_var("OMNIDESK_KNOWLEDGE_ROOT");
        std::env::remove_var(crate::reading_store::READING_ROOT_ENV);
        std::env::remove_var("OMNIDESK_LOCAL_DATA_ROOT");
        let out = body();
        match prev_work {
            Some(value) => std::env::set_var("OMNIDESK_WORK_ROOT", value),
            None => std::env::remove_var("OMNIDESK_WORK_ROOT"),
        }
        match prev_knowledge {
            Some(value) => std::env::set_var("OMNIDESK_KNOWLEDGE_ROOT", value),
            None => std::env::remove_var("OMNIDESK_KNOWLEDGE_ROOT"),
        }
        match prev_reading {
            Some(value) => std::env::set_var(crate::reading_store::READING_ROOT_ENV, value),
            None => std::env::remove_var(crate::reading_store::READING_ROOT_ENV),
        }
        match prev_local {
            Some(value) => std::env::set_var("OMNIDESK_LOCAL_DATA_ROOT", value),
            None => std::env::remove_var("OMNIDESK_LOCAL_DATA_ROOT"),
        }
        out
    }

    #[test]
    fn save_config_keeps_secret_and_writes_full_scopes() {
        without_root_overrides(|| {
            let paths = test_paths("sync-config");
            let home = crate::settings::effective_working_root(&paths.config).unwrap();
            assert!(home.root.ends_with("work"));
            let status = save_config(
                &paths,
                SyncConfigInput {
                    enabled: true,
                    server_url: "https://desk.example.com/".to_string(),
                    cf_client_id: "client-id".to_string(),
                    cf_client_secret: "client-secret".to_string(),
                    interval_minutes: 30,
                },
            )
            .unwrap();
            assert!(status.configured && status.enabled && status.has_secret);
            assert_eq!(status.server_url, "https://desk.example.com");
            assert!(status.scopes.iter().any(|s| s.name == "work"));
            assert!(status.scopes.iter().any(|s| s.name == "library"));
            assert!(status.scopes.iter().any(|s| s.name == "artifacts"));
            assert!(status.scopes.iter().any(|s| s.name == "reading"));
            let saved = load_config_file(&config_path(&paths)).unwrap().unwrap();
            assert_eq!(saved.cf_client_secret, "client-secret");

            let updated = save_config(
                &paths,
                SyncConfigInput {
                    enabled: false,
                    server_url: "https://desk.example.com".to_string(),
                    cf_client_id: "client-id".to_string(),
                    cf_client_secret: String::new(),
                    interval_minutes: 60,
                },
            )
            .unwrap();
            assert!(!updated.enabled && updated.has_secret);
            let saved = load_config_file(&config_path(&paths)).unwrap().unwrap();
            assert_eq!(saved.cf_client_secret, "client-secret");
            assert_eq!(saved.interval_seconds, 3600);
        });
    }

    #[test]
    fn save_config_validates_url_and_credentials() {
        without_root_overrides(|| {
            let paths = test_paths("sync-validate");
            assert!(save_config(
                &paths,
                SyncConfigInput {
                    enabled: true,
                    server_url: "desk.example.com".to_string(),
                    cf_client_id: "id".to_string(),
                    cf_client_secret: "secret".to_string(),
                    interval_minutes: 30,
                }
            )
            .is_err());
            assert!(save_config(
                &paths,
                SyncConfigInput {
                    enabled: true,
                    server_url: "https://desk.example.com".to_string(),
                    cf_client_id: "id".to_string(),
                    cf_client_secret: String::new(),
                    interval_minutes: 30,
                }
            )
            .is_err());
        });
    }

    #[test]
    fn status_reads_state_files() {
        without_root_overrides(|| {
            let paths = test_paths("sync-status");
            let state_file = state_path(&paths);
            fs::create_dir_all(state_file.parent().unwrap()).unwrap();
            fs::write(
                &state_file,
                serde_json::json!({
                    "last_sync": 1780600000.5,
                    "snapshots": {"work": {"a.md": {"sha256": "x"}}},
                    "conflicts": [{"scope": "work", "rel_path": "a.md", "at": 1780600000.0}]
                })
                .to_string(),
            )
            .unwrap();
            let status = build_status(&paths);
            assert_eq!(status.last_sync, Some(1780600000.5));
            assert_eq!(status.conflicts.len(), 1);
            let work = status.scopes.iter().find(|item| item.name == "work").unwrap();
            assert_eq!(work.files, 1);
        });
    }

    #[test]
    fn in_app_config_gets_new_scopes_added() {
        without_root_overrides(|| {
            let paths = test_paths("sync-migrate");
            let root = paths.root.parent().unwrap().to_path_buf();
            let mut scopes = BTreeMap::new();
            scopes.insert("library".to_string(), root.join("库").display().to_string());
            scopes.insert("work".to_string(), root.join("work").display().to_string());
            let legacy = SyncConfig {
                enabled: true,
                server_url: "https://desk.example.com".to_string(),
                cf_client_id: "id".to_string(),
                cf_client_secret: "secret".to_string(),
                scopes,
                state_file: state_path(&paths).display().to_string(),
                ..Default::default()
            };
            fs::create_dir_all(config_path(&paths).parent().unwrap()).unwrap();
            fs::write(
                config_path(&paths),
                serde_json::to_vec(&legacy).unwrap(),
            )
            .unwrap();
            let loaded = load_config_for_paths(&paths).unwrap().unwrap();
            assert!(loaded.scopes.contains_key("artifacts"));
            assert!(loaded.scopes.contains_key("reading"));
            let raw = fs::read_to_string(config_path(&paths)).unwrap();
            assert!(raw.contains("\"artifacts\"") && raw.contains("\"reading\""));
        });
    }

    #[test]
    fn run_now_executes_embedded_script_against_manifest() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        without_root_overrides(|| {
            let paths = test_paths("sync-run");
            let root = paths.root.parent().unwrap().to_path_buf();
            let work = root.join("work");
            let library = root.join("library");
            let artifacts = root.join("artifacts");
            let reading = root.join("reading");
            fs::create_dir_all(&work).unwrap();
            fs::create_dir_all(&library).unwrap();
            fs::create_dir_all(&artifacts).unwrap();
            fs::create_dir_all(&reading).unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                for _ in 0..4 {
                    let (mut stream, _) = match listener.accept() {
                        Ok(pair) => pair,
                        Err(_) => break,
                    };
                    let mut buffer = [0_u8; 4096];
                    let _ = stream.read(&mut buffer);
                    let body = "{\"scopes\":{\"artifacts\":[],\"library\":[],\"reading\":[],\"work\":[]},\"server_time\":1.0}";
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(response.as_bytes());
                }
            });
            let mut scopes = BTreeMap::new();
            scopes.insert("artifacts".to_string(), artifacts.display().to_string());
            scopes.insert("library".to_string(), library.display().to_string());
            scopes.insert("reading".to_string(), reading.display().to_string());
            scopes.insert("work".to_string(), work.display().to_string());
            let config = SyncConfig {
                enabled: false,
                server_url: format!("http://127.0.0.1:{port}"),
                bearer_token: "test-token".to_string(),
                scopes,
                state_file: state_path(&paths).display().to_string(),
                ..Default::default()
            };
            fs::create_dir_all(config_path(&paths).parent().unwrap()).unwrap();
            fs::write(
                config_path(&paths),
                serde_json::to_vec(&config).unwrap(),
            )
            .unwrap();
            let state_file = state_path(&paths);
            fs::create_dir_all(state_file.parent().unwrap()).unwrap();
            fs::write(
                &state_file,
                r#"{"last_sync":1.0,"snapshots":{},"conflicts":[]}"#,
            )
            .unwrap();
            let result = run_now(&paths, false).unwrap();
            assert!(result.ok, "output: {}\nstatus: {}", result.output, result.exit_code);
            assert!(result.output.contains("[summary]"));
            let _ = server.join();
            assert!(result.status.last_sync.is_some());
        });
    }

    #[test]
    fn status_requires_first_align_until_first_success() {
        without_root_overrides(|| {
            let paths = test_paths("sync-first-align-state");
            let initial = build_status(&paths);
            assert!(initial.needs_first_align);
            let state_file = state_path(&paths);
            fs::create_dir_all(state_file.parent().unwrap()).unwrap();
            fs::write(
                &state_file,
                r#"{"last_sync":1780600000.0,"snapshots":{"work":{"a.md":{"sha256":"x"}}},"conflicts":[]}"#,
            )
            .unwrap();
            assert!(!build_status(&paths).needs_first_align);
        });
    }

    #[test]
    fn library_scope_ignores_readonly_knowledge_vault_root() {
        without_root_overrides(|| {
            let paths = test_paths("sync-library-root");
            let base = paths.root.parent().unwrap().to_path_buf();
            let vault = base.join("custom-kb");
            fs::create_dir_all(&vault).unwrap();
            settings::set_knowledge_vault_root(&paths, &vault.display().to_string()).unwrap();
            let status = save_config(
                &paths,
                SyncConfigInput {
                    enabled: false,
                    server_url: "https://desk.example.com".to_string(),
                    cf_client_id: String::new(),
                    cf_client_secret: String::new(),
                    interval_minutes: 30,
                },
            )
            .unwrap();
            let library = status
                .scopes
                .iter()
                .find(|item| item.name == "library")
                .unwrap();
            assert_ne!(library.path, vault.display().to_string());
            assert!(library.path.ends_with("OmniDesk/库"));
        });
    }

    #[test]
    fn first_align_preview_parses_script_json() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        without_root_overrides(|| {
            let paths = test_paths("sync-align-preview");
            let root = paths.root.parent().unwrap().to_path_buf();
            let work = root.join("work");
            let library = root.join("library");
            let artifacts = root.join("artifacts");
            let reading = root.join("reading");
            for dir in [&work, &library, &artifacts, &reading] {
                fs::create_dir_all(dir).unwrap();
            }
            fs::write(work.join("local.md"), "local").unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let payload = serde_json::json!({
                "server_time": 1.0,
                "scopes": {"artifacts": [], "library": [], "reading": [], "work": []},
                "roots": {
                    "artifacts": artifacts.display().to_string(),
                    "library": library.display().to_string(),
                    "reading": reading.display().to_string(),
                    "work": work.display().to_string()
                }
            })
            .to_string();
            let server = std::thread::spawn(move || {
                for _ in 0..4 {
                    let (mut stream, _) = match listener.accept() {
                        Ok(pair) => pair,
                        Err(_) => break,
                    };
                    let mut buffer = [0_u8; 4096];
                    let _ = stream.read(&mut buffer);
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        payload.len(),
                        payload
                    );
                    let _ = stream.write_all(response.as_bytes());
                }
            });
            let mut scopes = BTreeMap::new();
            scopes.insert("artifacts".to_string(), artifacts.display().to_string());
            scopes.insert("library".to_string(), library.display().to_string());
            scopes.insert("reading".to_string(), reading.display().to_string());
            scopes.insert("work".to_string(), work.display().to_string());
            let config = SyncConfig {
                enabled: false,
                server_url: format!("http://127.0.0.1:{port}"),
                bearer_token: "test-token".to_string(),
                scopes,
                state_file: state_path(&paths).display().to_string(),
                ..Default::default()
            };
            fs::create_dir_all(config_path(&paths).parent().unwrap()).unwrap();
            fs::write(config_path(&paths), serde_json::to_vec(&config).unwrap()).unwrap();
            let preview = first_align_preview(&paths).unwrap();
            let _ = server.join();
            assert_eq!(preview.scopes.len(), 4);
            let work_scope = preview
                .scopes
                .iter()
                .find(|item| item.name == "work")
                .unwrap();
            assert_eq!(work_scope.label, scope_label("work"));
            assert_eq!(work_scope.local_only, 1);
            assert_eq!(work_scope.mac_root, work.display().to_string());
            assert_eq!(work_scope.local_root, work.display().to_string());
        });
    }

    #[test]
    fn validate_scope_roots_rejects_nested_directories() {
        let mut scopes = BTreeMap::new();
        scopes.insert("work".to_string(), "/tmp/omnidesk-sync/work".to_string());
        scopes.insert(
            "library".to_string(),
            "/tmp/omnidesk-sync/work/library".to_string(),
        );
        assert!(validate_scope_roots(&scopes).is_err());
        scopes.insert(
            "library".to_string(),
            "/tmp/omnidesk-sync/library".to_string(),
        );
        assert!(validate_scope_roots(&scopes).is_ok());
    }

    #[test]
    fn changed_root_is_reported_from_state_roots() {
        without_root_overrides(|| {
            let paths = test_paths("sync-changed-root");
            let base = paths.root.parent().unwrap().to_path_buf();
            let mut scopes = BTreeMap::new();
            for name in ["work", "library", "artifacts", "reading"] {
                scopes.insert(name.to_string(), base.join(name).display().to_string());
            }
            let config = SyncConfig {
                enabled: false,
                server_url: "https://desk.example.com".to_string(),
                cf_client_id: "id".to_string(),
                cf_client_secret: "secret".to_string(),
                scopes,
                state_file: state_path(&paths).display().to_string(),
                ..Default::default()
            };
            fs::create_dir_all(config_path(&paths).parent().unwrap()).unwrap();
            fs::write(config_path(&paths), serde_json::to_vec(&config).unwrap()).unwrap();
            let old_work = base.join("old-work").display().to_string();
            fs::create_dir_all(state_path(&paths).parent().unwrap()).unwrap();
            fs::write(
                state_path(&paths),
                serde_json::json!({
                    "last_sync": 1780600000.0,
                    "snapshots": {"work": {"a.md": {"sha256": "x"}}},
                    "conflicts": [],
                    "roots": {"work": old_work}
                })
                .to_string(),
            )
            .unwrap();
            let status = build_status(&paths);
            assert_eq!(status.changed_roots, vec!["work".to_string()]);
        });
    }

    #[test]
    fn trimmed_output_keeps_tail_error() {
        let head = "[plan] 开始\n";
        let tail = "[offline_skipped] 网络不可用或服务端离线：GET /api/sync/manifest：timed out";
        let text = format!("{}{}{}", head, "x".repeat(OUTPUT_LIMIT_CHARS + 200), tail);
        let trimmed = trim_output(&text);
        assert!(trimmed.contains("中间已截断"));
        assert!(trimmed.ends_with(tail));
        assert!(trimmed.chars().count() <= OUTPUT_LIMIT_CHARS + 20);
    }

    #[test]
    fn summary_prefers_offline_line_from_stderr() {
        let stdout = "[plan] 只计算变更计划\n[plan] 合计：拉取 0";
        let stderr = "Traceback...\n[offline_skipped] 网络不可用或服务端离线：timed out";
        let message = summarize_message(stdout, stderr, 2);
        assert!(message.starts_with("[offline_skipped]"));
        assert!(message.contains("timed out"));
    }
}
