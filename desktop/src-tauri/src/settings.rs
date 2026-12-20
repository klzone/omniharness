//! 桌面应用设置（omnidesk.settings.v1）。
//!
//! 保存用户选择的新成果目录、库根，以及按端点类别划分的模型权限。
//!
//! 模型权限默认全部关闭（OD-ARCH-021）：本机 / 单位内部 / 外部三类各自独立，
//! 由用户显式开启并可随时撤销；未知类别没有开关，宿主一律拒绝。
//!
//! 硬边界：
//!   * 设置文件位于应用数据根的 `config/` 下，与成果目录分开；
//!   * 成果目录与库根必须是绝对路径，不得落在仓库、原版 DSH / agent / Codex
//!     私有目录，也不得落在应用自身数据根内；
//!   * 校验通过后才创建目录，写入用一次性探针并清理；
//!   * 改动只影响之后新写入的成果，不迁移、不覆盖、不删除既有文件。
//!
//! 生效优先级：`OMNIDESK_LOCAL_DATA_ROOT`（开发/测试隔离覆盖）> 用户设置 > 默认目录。
//! 开发隔离变量存在时会明确告知界面“本条设置被隔离变量覆盖”。
//!
//! 证据等级：本文件为 static（源码事实）；模块内测试为 script（Rust 测试运行）。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::app_paths::AppPaths;
use crate::task_shell::{
    assert_local_root_allowed, assert_outside_repo, DEFAULT_LIBRARY_SUBDIR, KNOWLEDGE_ROOT_ENV,
};

pub const SETTINGS_SCHEMA: &str = "omnidesk.settings.v1";
pub const SETTINGS_FILE: &str = "settings.v1.json";
/// 与 task_shell 保持同一个隔离覆盖变量名。
pub const LOCAL_ROOT_ENV: &str = "OMNIDESK_LOCAL_DATA_ROOT";
/// 默认新成果目录（相对 $HOME）。
const DEFAULT_ARTIFACT_SUBDIR: &str = "OmniDesk/workspace/artifacts";
/// 默认工作记录临时层（相对 $HOME，OD-WR-315）。
pub const DEFAULT_WORK_SUBDIR: &str = "OmniDesk/work";
/// 工作记录根的环境变量覆盖（开发/测试隔离）。
pub const WORK_ROOT_ENV: &str = "OMNIDESK_WORK_ROOT";
/// 单条路径最大长度（字符），防止异常配置。
const MAX_PATH_CHARS: usize = 1024;

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub schema: String,
    /// 用户显式选择的成果目录；None 表示使用默认目录。
    #[serde(default)]
    pub artifact_root: Option<String>,
    /// 库根：周报、工作记录与 @ 引用的共同根（OD-ARCH-086）。
    /// None 表示使用默认 `~/OmniDesk/库`；旧设置文件缺少该字段时同样按默认处理。
    /// 知识库另由 `knowledge_vault_root` 独立配置（OD-KB-001 P1），两者不互相覆盖。
    #[serde(default)]
    pub library_root: Option<String>,
    /// 知识库根（OD-KB-001 P1）：用户显式选择的只读知识库目录。
    ///
    /// None 表示未选择，此时不提供知识库浏览入口。与 `library_root` 完全独立：
    /// 不参与工作记录、周报、成果与 @ 引用的路径解析，也不受
    /// `OMNIDESK_KNOWLEDGE_ROOT` 影响（该变量只覆盖 `library_root`）。
    #[serde(default)]
    pub knowledge_vault_root: Option<String>,
    /// 工作记录临时层根（OD-WR-315）：工作记录、任务、回收目录的共同根。
    /// None 表示使用默认目录；与成果目录、库根、知识库根互相独立。
    #[serde(default)]
    pub working_root: Option<String>,
    /// 阅读与 RSS 根目录；None 表示使用默认 `~/OmniDesk/reading`。
    #[serde(default)]
    pub reading_root: Option<String>,
    /// 按端点类别授予的模型权限。旧设置文件缺少该字段时按“全部关闭”处理。
    #[serde(default)]
    pub model_permissions: ModelPermissions,
    /// 对话分类（OD-ARCH-062）：显示名、归档子目录、vault 绑定。
    ///
    /// OD-ARCH-116：缺省值改为「只有未分类」——没有设置文件就是干净底座
    /// （基础标准），不该凭空挂着工作记录 / 文案写作 / 项目跟进。
    /// 业务分类由切换 Profile 时写入；不迁移、不改写旧文件。
    #[serde(default = "standard_thread_categories")]
    pub thread_categories: Vec<ThreadCategory>,
    /// 用户选择的 DSH Profile（OD-ARCH-072 首页改版）。
    ///
    /// None = 跟随通道标准模式（web-api → `web`，acp → `acp`）。
    /// 只存 Profile **名字**，不存路径、不存凭证；启用前由宿主核对
    /// `profiles/<name>/package.json` 是否真实存在。改这里不会立刻热切换：
    /// 下一次引擎启动（或用户手动停止后再次提交任务）才生效。
    #[serde(default)]
    pub engine_profile: Option<String>,
    /// 切换 Profile 时是否自动联网补齐缺失插件（OD-ARCH-121）。
    ///
    /// 默认开启：用户的产品口径是「切换 profile 就能得到专属工作台」，
    /// 缺插件还让人再点一次，就不算装配完成。关闭后行为回到 OD-ARCH-114
    /// 的「只提示、由用户点安装」。旧设置文件缺字段时按默认值 true 处理，
    /// 不需要迁移脚本。
    #[serde(default = "default_true")]
    pub profile_auto_install_plugins: bool,
}

/// 内置分类键。这四个是内部场景键，永不由用户新增；自定义分类一律带 `custom:` 前缀，
/// 与场景键不会冲突（前端据此决定是否套用场景预设）。
pub const BUILTIN_CATEGORY_KEYS: [&str; 4] = ["plain", "weekly", "writing", "project"];
/// 基础分类键（OD-ARCH-116）：任何 Profile 的分类表都必须有它。
///
/// 干净底座只剩这一类，所以「四键齐全」不能再当作校验前提——那只是一种
/// 安装形态（专业 Profile），不是不变量。
pub const REQUIRED_CATEGORY_KEY: &str = "plain";
/// 分类数量上限，防止异常配置撑爆界面。
pub const MAX_CATEGORIES: usize = 12;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadCategory {
    /// 内部键：plain / weekly / writing / project，或 custom:<slug>。
    pub key: String,
    /// 界面显示名；改它不影响内部键与既有线程标签。
    pub label: String,
    /// 相对归档子目录（相对绑定的 vault，未绑定则相对当前成果根）。
    #[serde(default)]
    pub folder: Option<String>,
    /// 该分类绑定的 vault 绝对路径；None 表示沿用成果根。
    #[serde(default)]
    pub vault: Option<String>,
}

/// 内置四类：键与归档子目录沿用既有场景目录名，显示名与 061 一致。
pub fn default_thread_categories() -> Vec<ThreadCategory> {
    vec![
        ThreadCategory {
            key: "plain".into(),
            label: "未分类".into(),
            folder: None,
            vault: None,
        },
        ThreadCategory {
            key: "weekly".into(),
            label: "工作思考".into(),
            folder: Some("weekly-report".into()),
            vault: None,
        },
        ThreadCategory {
            key: "writing".into(),
            label: "文案写作".into(),
            folder: Some("material-writing".into()),
            vault: None,
        },
        ThreadCategory {
            key: "project".into(),
            label: "项目跟进".into(),
            folder: Some("project-management".into()),
            vault: None,
        },
    ]
}

/// 基础标准的分类表（OD-ARCH-116）：只有「未分类」。
///
/// 这是「干净底座」在分类层的定义：没有工作记录 / 文案写作 / 项目跟进，
/// 因为基础标准根本没有这三个业务场景。切回基础标准时宿主收敛到这一份。
pub fn standard_thread_categories() -> Vec<ThreadCategory> {
    vec![ThreadCategory {
        key: "plain".into(),
        label: "未分类".into(),
        folder: None,
        vault: None,
    }]
}

/// 可配置的端点类别。未知类别不在其中，因此没有“开启”入口。
///
/// 类别只区分“本机回环 / 非回环”，**不作**组织归属承诺：地址范围无法证明端点
/// 属于哪个组织，也无法证明数据是否离开所在组织。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelPermissions {
    /// 本机回环端点：可就地判定内容不出本机。
    #[serde(default)]
    pub local: bool,
    /// 非回环的私有 / 链路本地 / .local 地址。仅为地址范围事实，
    /// 不代表所属组织。旧设置文件的 `internal` 键按本类别迁移读取。
    #[serde(default, alias = "internal")]
    pub private: bool,
    /// 非回环的公网地址。是否为组织内代理无法从地址判断。
    /// 旧设置文件的 `external` 键按本类别迁移读取。
    #[serde(default, alias = "external")]
    pub public: bool,
}

impl ModelPermissions {
    /// 读取某一类别的授权状态；未知类别返回 None（不存在默认放宽）。
    pub fn for_category(&self, category: &str) -> Option<bool> {
        match category {
            "local" => Some(self.local),
            "private" => Some(self.private),
            "public" => Some(self.public),
            _ => None,
        }
    }

    /// 撤销全部权限。
    pub fn revoke_all(&mut self) {
        self.local = false;
        self.private = false;
        self.public = false;
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            schema: SETTINGS_SCHEMA.to_string(),
            artifact_root: None,
            library_root: None,
            knowledge_vault_root: None,
            working_root: None,
            reading_root: None,
            model_permissions: ModelPermissions::default(),
            thread_categories: standard_thread_categories(),
            engine_profile: None,
            profile_auto_install_plugins: true,
        }
    }
}

fn default_true() -> bool {
    true
}

/// 读取「切换 Profile 时自动补齐缺失插件」开关。
///
/// 设置文件读不出来时**按默认开启**处理：这是用户明确要的行为，
/// 不该因为一个坏文件悄悄退回「只提示」。
pub fn profile_auto_install_plugins(config_dir: &Path) -> bool {
    load(config_dir)
        .map(|s| s.profile_auto_install_plugins)
        .unwrap_or(true)
}

/// 保存上述开关；其余设置原样保留。
pub fn set_profile_auto_install_plugins(
    config_dir: &Path,
    enabled: bool,
) -> Result<bool, String> {
    let mut settings = load(config_dir)?;
    settings.profile_auto_install_plugins = enabled;
    write_settings(config_dir, &settings)?;
    Ok(settings.profile_auto_install_plugins)
}

/// Profile 名合法字符：小写字母、数字、连字符、下划线，长度 1–48。
/// 这里只做**名字**校验；目录是否存在由调用方核对。
pub fn is_valid_profile_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 48
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// 保存用户选择的 Profile（None = 回到标准模式）。只写设置文件，不重启引擎。
pub fn set_engine_profile(config_dir: &Path, profile: Option<&str>) -> Result<(), String> {
    let mut settings = load(config_dir)?;
    settings.engine_profile = match profile {
        None => None,
        Some(name) => {
            let trimmed = name.trim();
            if !is_valid_profile_name(trimmed) {
                return Err(format!(
                    "Profile 名不合法：{:?}（只允许小写字母、数字、连字符、下划线，最多 48 字符）",
                    name
                ));
            }
            Some(trimmed.to_string())
        }
    };
    write_settings(config_dir, &settings)
}

pub fn settings_path(config_dir: &Path) -> PathBuf {
    config_dir.join(SETTINGS_FILE)
}

/// 应用配置目录（与 AppPaths::resolve 的规则一致，但不做目录创建）。
///
/// 单独提供的原因：成果目录解析需要在没有 Tauri State 的纯函数中定位设置文件。
pub fn app_config_dir() -> Result<PathBuf, String> {
    match std::env::var_os("OMNIDESK_APP_DATA_ROOT") {
        Some(raw) if !raw.is_empty() => Ok(PathBuf::from(raw).join("config")),
        _ => {
            let home = crate::platform::home_dir()
                .ok_or_else(|| "无法确定用户主目录，无法确定应用配置目录".to_string())?;
            Ok(home.join("OmniDesk").join("app").join("config"))
        }
    }
}

/// 读取设置。文件不存在视为默认设置；文件损坏或版本不符时整次拒绝，
/// 不静默退回默认目录（否则用户以为成果仍写入自己选的位置）。
pub fn load(config_dir: &Path) -> Result<Settings, String> {
    let path = settings_path(config_dir);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Settings::default()),
        Err(e) => return Err(format!("读取设置失败（{}）：{}", path.display(), e)),
    };
    let settings: Settings = serde_json::from_str(&text)
        .map_err(|e| format!("设置文件格式错误（{}）：{}", path.display(), e))?;
    if settings.schema != SETTINGS_SCHEMA {
        return Err(format!(
            "不支持的设置版本 {:?}；当前只接受 {:?}",
            settings.schema, SETTINGS_SCHEMA
        ));
    }
    if let Some(root) = settings.artifact_root.as_deref() {
        if root.chars().count() > MAX_PATH_CHARS {
            return Err("成果目录路径过长，拒绝使用".to_string());
        }
        if root.trim().is_empty() {
            return Err("成果目录为空，拒绝使用；请删除该设置项或填写绝对路径".to_string());
        }
    }
    if let Some(root) = settings.library_root.as_deref() {
        if root.chars().count() > MAX_PATH_CHARS {
            return Err("库根路径过长，拒绝使用".to_string());
        }
        if root.trim().is_empty() {
            return Err("库根为空，拒绝使用；请删除该设置项或填写绝对路径".to_string());
        }
    }
    if let Some(root) = settings.knowledge_vault_root.as_deref() {
        if root.chars().count() > MAX_PATH_CHARS {
            return Err("知识库根路径过长，拒绝使用".to_string());
        }
        if root.trim().is_empty() {
            return Err("知识库根为空，拒绝使用；请删除该设置项或填写绝对路径".to_string());
        }
    }
    if let Some(root) = settings.working_root.as_deref() {
        if root.chars().count() > MAX_PATH_CHARS {
            return Err("工作记录根路径过长，拒绝使用".to_string());
        }
        if root.trim().is_empty() {
            return Err("工作记录根为空，拒绝使用；请删除该设置项或填写绝对路径".to_string());
        }
    }
    if let Some(root) = settings.reading_root.as_deref() {
        if root.chars().count() > MAX_PATH_CHARS {
            return Err("阅读目录路径过长，拒绝使用".to_string());
        }
        if root.trim().is_empty() {
            return Err("阅读目录为空，拒绝使用；请删除该设置项或填写绝对路径".to_string());
        }
    }
    validate_categories(&settings.thread_categories)?;
    Ok(settings)
}

/// 单个分类键是否合法：内置四键，或 `custom:<slug>`（小写字母/数字/连字符）。
pub fn is_valid_category_key(key: &str) -> bool {
    if BUILTIN_CATEGORY_KEYS.contains(&key) {
        return true;
    }
    let Some(slug) = key.strip_prefix("custom:") else {
        return false;
    };
    !slug.is_empty()
        && slug.len() <= 32
        && slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
}

/// 归档子目录必须是相对路径，且任何一段都不能是 `.` / `..` / 空。
/// 只做文本层面的判定；真实落点由 `resolve_category_target` 再校验一次。
pub fn is_safe_relative_folder(folder: &str) -> bool {
    if folder.trim().is_empty() || folder.starts_with('/') || folder.contains('\\') {
        return false;
    }
    folder.len() <= 128
        && folder.split('/').all(|seg| {
            !seg.is_empty() && seg != "." && seg != ".." && seg.chars().count() <= 64
        })
}

/// 校验整组分类：`plain` 必须存在（线程标签的兜底归属），键唯一，显示名非空，
/// 键与目录格式合法。越界目录的拒绝在写入前由 `set_thread_categories` 负责。
///
/// OD-ARCH-116：不再要求 `weekly/writing/project` 齐全。这三个是**业务分类**，
/// 只属于带对应场景的 Profile；基础标准下它们本就不该存在（否则干净底座
/// 仍然挂着工作记录 / 文案写作 / 项目跟进）。缺失它们不破坏任何线程：
/// 旧线程仍按原 tag 存着，显示名回落为「未分类」，切回专业 Profile 就恢复真名。
pub fn validate_categories(categories: &[ThreadCategory]) -> Result<(), String> {
    if categories.is_empty() {
        return Err("分类列表为空，拒绝保存".to_string());
    }
    if categories.len() > MAX_CATEGORIES {
        return Err(format!("分类数量超过上限 {}", MAX_CATEGORIES));
    }
    let mut seen = std::collections::HashSet::new();
    for c in categories {
        if !is_valid_category_key(&c.key) {
            return Err(format!("分类键不合法：{:?}（内置键或 custom:<小写字母数字连字符>）", c.key));
        }
        if !seen.insert(c.key.as_str()) {
            return Err(format!("分类键重复：{}", c.key));
        }
        let label = c.label.trim();
        if label.is_empty() {
            return Err(format!("分类 {} 的显示名为空", c.key));
        }
        if label.chars().count() > 24 {
            return Err(format!("分类 {} 的显示名过长（最多 24 字）", c.key));
        }
        if let Some(folder) = c.folder.as_deref() {
            if !is_safe_relative_folder(folder) {
                return Err(format!(
                    "分类 {} 的归档子目录不合法：{:?}（必须是相对的、不含 . 或 .. 的路径）",
                    c.key, folder
                ));
            }
        }
        if let Some(vault) = c.vault.as_deref() {
            if vault.chars().count() > MAX_PATH_CHARS {
                return Err(format!("分类 {} 的 vault 路径过长", c.key));
            }
            if !Path::new(vault).is_absolute() {
                return Err(format!("分类 {} 的 vault 必须是绝对路径：{}", c.key, vault));
            }
        }
    }
    if !seen.contains(REQUIRED_CATEGORY_KEY) {
        return Err(format!(
            "分类表必须保留 {} 这一类（线程标签的兜底归属）",
            REQUIRED_CATEGORY_KEY
        ));
    }
    Ok(())
}

/// 用户显式配置的目录（未配置时为 None）。
pub fn configured_root(config_dir: &Path) -> Result<Option<PathBuf>, String> {
    Ok(load(config_dir)?.artifact_root.map(PathBuf::from))
}

/// 用户显式配置的库根（未配置时为 None）。
pub fn configured_library_root(config_dir: &Path) -> Result<Option<PathBuf>, String> {
    Ok(load(config_dir)?.library_root.map(PathBuf::from))
}

/// 默认库根：`$HOME/OmniDesk/库`。
fn default_library_root() -> Result<PathBuf, String> {
    let home = crate::platform::home_dir()
        .ok_or_else(|| "无法确定用户主目录，无法确定默认库根".to_string())?;
    Ok(home.join(DEFAULT_LIBRARY_SUBDIR))
}

/// 库根的环境变量覆盖（沿用既有 `OMNIDESK_KNOWLEDGE_ROOT`，优先级最高）。
fn library_env_override() -> Option<PathBuf> {
    match std::env::var_os(KNOWLEDGE_ROOT_ENV) {
        Some(raw) if !raw.is_empty() => Some(PathBuf::from(raw)),
        _ => None,
    }
}

/// 当前实际生效的库根及其来源（OD-ARCH-086）。
///
/// 优先级：`OMNIDESK_KNOWLEDGE_ROOT` > 用户设置 > 默认 `~/OmniDesk/库`。
/// 用户设置与默认目录沿用成果目录的边界校验；环境变量是既有开发/测试入口，
/// 保持原有「只要求绝对路径」的语义，不因新增设置而收紧。
#[derive(Debug, Clone, serde::Serialize)]
pub struct EffectiveLibraryRoot {
    /// env_override / user / default
    pub source: &'static str,
    pub root: PathBuf,
    pub configured_root: Option<PathBuf>,
    pub env_override: Option<PathBuf>,
}

pub fn effective_library_root(config_dir: &Path) -> Result<EffectiveLibraryRoot, String> {
    let env = library_env_override();
    if let Some(env) = env.clone() {
        if !env.is_absolute() {
            return Err(format!("库根必须是绝对路径：{}", env.display()));
        }
        return Ok(EffectiveLibraryRoot {
            source: "env_override",
            root: env.clone(),
            configured_root: configured_library_root(config_dir).ok().flatten(),
            env_override: Some(env),
        });
    }
    let configured = configured_library_root(config_dir)?;
    let root = match configured.clone() {
        Some(user) => user,
        None => default_library_root()?,
    };
    assert_artifact_root_allowed(&root, config_dir.parent())?;
    Ok(EffectiveLibraryRoot {
        source: if configured.is_some() { "user" } else { "default" },
        root,
        configured_root: configured,
        env_override: None,
    })
}

/// 开发/测试隔离覆盖是否生效。
pub fn env_override() -> Option<PathBuf> {
    match std::env::var_os(LOCAL_ROOT_ENV) {
        Some(raw) if !raw.is_empty() => Some(PathBuf::from(raw)),
        _ => None,
    }
}

fn default_root() -> Result<PathBuf, String> {
    let home = crate::platform::home_dir()
        .ok_or_else(|| "无法确定用户主目录，无法确定默认成果目录".to_string())?;
    Ok(home.join(DEFAULT_ARTIFACT_SUBDIR))
}

/// 校验一个候选数据根（成果目录、库根）：绝对路径、无禁止片段、真实落点在允许范围、
/// 不在仓库或应用数据根内。错误文案保持中性，避免库根报错时误称“成果目录”。
pub fn assert_artifact_root_allowed(path: &Path, app_root: Option<&Path>) -> Result<(), String> {
    assert_local_root_allowed(path)?;
    assert_outside_repo(path)?;
    if let Some(app_root) = app_root {
        let app_norm = crate::app_paths::resolve_real_path(app_root)?;
        let path_norm = crate::app_paths::resolve_real_path(path)?;
        if path_norm.starts_with(&app_norm) {
            return Err(format!(
                "目标目录不能放在应用自身数据目录内：{}（应用数据根 {}）",
                path.display(),
                app_root.display()
            ));
        }
    }
    if path.exists() && !path.is_dir() {
        return Err(format!("目标已存在且不是目录：{}", path.display()));
    }
    Ok(())
}

/// 一次性写入探针：在已校验的目录里新建、写入、刷盘、删除一个临时文件。
/// 失败时尽力清理，并如实区分“清理成功”与“清理失败”。
pub fn probe_writable(path: &Path) -> Result<(), String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let probe = path.join(format!(
        ".omnidesk-write-probe-{}-{}",
        std::process::id(),
        seq
    ));
    let result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
            .map_err(|e| format!("目录不可写：{}（{}）", path.display(), e))?;
        file.write_all(b"omnidesk write probe\n")
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("目录写入探针失败：{}（{}）", path.display(), e))
    })();
    match fs::remove_file(&probe) {
        Ok(()) => result,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => result,
        Err(e) => {
            let cleanup = format!("探针文件未能清理：{}（{}）", probe.display(), e);
            Err(match result {
                Ok(()) => cleanup,
                Err(inner) => format!("{}；{}", inner, cleanup),
            })
        }
    }
}

/// 当前实际生效的新成果目录及其来源。
#[derive(Debug, Clone, serde::Serialize)]
pub struct EffectiveRoot {
    /// env_override / user / default
    pub source: &'static str,
    pub root: PathBuf,
    pub configured_root: Option<PathBuf>,
    pub env_override: Option<PathBuf>,
}

pub fn effective_root(config_dir: &Path) -> Result<EffectiveRoot, String> {
    let env = env_override();
    let configured = configured_root(config_dir)?;
    let root = if let Some(env) = env.clone() {
        env
    } else if let Some(user) = configured.clone() {
        user
    } else {
        default_root()?
    };
    // 隔离覆盖是开发/测试入口，沿用既有 task_shell 的校验；用户设置与默认目录
    // 还必须与应用自身数据根分开（config 的父目录即应用根）。
    let app_root = config_dir.parent();
    if env.is_some() {
        assert_local_root_allowed(&root)?;
        assert_outside_repo(&root)?;
    } else {
        assert_artifact_root_allowed(&root, app_root)?;
    }
    Ok(EffectiveRoot {
        source: if env.is_some() {
            "env_override"
        } else if configured.is_some() {
            "user"
        } else {
            "default"
        },
        root,
        configured_root: configured,
        env_override: env,
    })
}

/// 原子写入设置文件：先写临时文件并刷盘，再改名。
fn write_settings(config_dir: &Path, settings: &Settings) -> Result<(), String> {
    fs::create_dir_all(config_dir)
        .map_err(|e| format!("创建设置目录失败（{}）：{}", config_dir.display(), e))?;
    let target = settings_path(config_dir);
    let temp = config_dir.join(format!("{}.tmp-{}", SETTINGS_FILE, std::process::id()));
    let content = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("序列化设置失败：{}", e))?;
    let result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&temp)
            .map_err(|e| format!("写入临时设置文件失败：{}", e))?;
        file.write_all(content.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("写入临时设置文件失败：{}", e))?;
        fs::rename(&temp, &target).map_err(|e| format!("替换设置文件失败：{}", e))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// 应用并持久化新的成果目录：校验 → 创建 → 探针 → 写入设置。
/// 探针或校验失败时不会写入设置文件，旧设置保持不变。
/// 写入时保留同一文件中的其他设置（模型权限），不得整份覆盖。
pub fn set_artifact_root(paths: &AppPaths, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入绝对路径，例如 /home/you/Documents/OmniDesk".to_string());
    }
    if trimmed.chars().count() > MAX_PATH_CHARS {
        return Err("路径过长，拒绝使用".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    if !candidate.is_absolute() {
        return Err(format!("必须是绝对路径：{}", candidate.display()));
    }
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    fs::create_dir_all(&candidate)
        .map_err(|e| format!("创建成果目录失败（{}）：{}", candidate.display(), e))?;
    // 创建后再次校验真实落点，防止符号链接把目录引到禁区。
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    probe_writable(&candidate)?;
    // 设置文件损坏时整次拒绝，避免在用户不知情时重置模型权限。
    let mut settings = load(&paths.config)?;
    settings.artifact_root = Some(candidate.display().to_string());
    write_settings(&paths.config, &settings)?;
    Ok(candidate)
}

/// 应用并持久化新的库根：校验 → 创建 → 再次校验 → 探针 → 写入设置。
///
/// 与成果目录同一套边界（绝对路径、仓库外、非 DSH/agent/Codex 私有目录、
/// 不在应用数据根内）。只影响之后的 @ 引用与 Skill 写入；既有文件不迁移、
/// 不覆盖、不删除。写入时保留同一文件中的其他设置。
pub fn set_library_root(paths: &AppPaths, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入绝对路径，例如 /home/you/OmniDesk/库".to_string());
    }
    if trimmed.chars().count() > MAX_PATH_CHARS {
        return Err("路径过长，拒绝使用".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    if !candidate.is_absolute() {
        return Err(format!("必须是绝对路径：{}", candidate.display()));
    }
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    fs::create_dir_all(&candidate)
        .map_err(|e| format!("创建库根目录失败（{}）：{}", candidate.display(), e))?;
    // 创建后再次校验真实落点，防止符号链接把目录引到禁区。
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    probe_writable(&candidate)?;
    // 设置文件损坏时整次拒绝，避免在用户不知情时重置其他设置。
    let mut settings = load(&paths.config)?;
    settings.library_root = Some(candidate.display().to_string());
    write_settings(&paths.config, &settings)?;
    Ok(candidate)
}

/// 默认工作记录根：$HOME/OmniDesk/work。
fn default_working_root() -> Result<PathBuf, String> {
    let home = crate::platform::home_dir()
        .ok_or_else(|| "无法确定用户主目录，无法确定默认工作记录根".to_string())?;
    Ok(home.join(DEFAULT_WORK_SUBDIR))
}

fn working_env_override() -> Option<PathBuf> {
    match std::env::var_os(WORK_ROOT_ENV) {
        Some(raw) if !raw.is_empty() => Some(PathBuf::from(raw)),
        _ => None,
    }
}

/// 当前生效的工作记录根及其来源。
#[derive(Debug, Clone, serde::Serialize)]
pub struct EffectiveWorkingRoot {
    pub source: &'static str,
    pub root: PathBuf,
    pub configured_root: Option<PathBuf>,
    pub env_override: Option<PathBuf>,
}

/// 解析工作记录根：环境变量 > 用户设置 > 默认目录，并统一做越界校验。
pub(crate) fn resolve_working_root(
    app_root: &Path,
    override_path: Option<PathBuf>,
) -> Result<PathBuf, String> {
    let root = match override_path {
        Some(path) => {
            if !path.is_absolute() {
                return Err(format!("工作记录根必须是绝对路径：{}", path.display()));
            }
            path
        }
        None => default_working_root()?,
    };
    assert_artifact_root_allowed(&root, Some(app_root))?;
    Ok(root)
}

/// 用户显式配置的工作记录根（未配置时为 None）。
pub fn configured_working_root(config_dir: &Path) -> Result<Option<PathBuf>, String> {
    Ok(load(config_dir)?.working_root.map(PathBuf::from))
}

pub fn effective_working_root(config_dir: &Path) -> Result<EffectiveWorkingRoot, String> {
    let configured = configured_working_root(config_dir)?;
    let env = working_env_override();
    let app_root = config_dir
        .parent()
        .ok_or_else(|| "设置目录没有父目录，无法校验工作记录根".to_string())?;
    let override_path = env.clone().or(configured.clone());
    let root = resolve_working_root(app_root, override_path)?;
    Ok(EffectiveWorkingRoot {
        source: if env.is_some() {
            "env_override"
        } else if configured.is_some() {
            "user"
        } else {
            "default"
        },
        root,
        configured_root: configured,
        env_override: env,
    })
}

/// 应用并持久化工作记录根：校验 → 创建 → 再次校验 → 探针 → 写入设置。
/// 只影响之后新建的记录与任务；既有文件不迁移、不覆盖、不删除。
pub fn set_working_root(paths: &AppPaths, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入绝对路径，例如 /home/you/OmniDesk/work".to_string());
    }
    if trimmed.chars().count() > MAX_PATH_CHARS {
        return Err("路径过长，拒绝使用".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    if !candidate.is_absolute() {
        return Err(format!("必须是绝对路径：{}", candidate.display()));
    }
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    fs::create_dir_all(&candidate)
        .map_err(|e| format!("创建工作记录目录失败（{}）：{}", candidate.display(), e))?;
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    probe_writable(&candidate)?;
    let mut settings = load(&paths.config)?;
    settings.working_root = Some(candidate.display().to_string());
    write_settings(&paths.config, &settings)?;
    Ok(candidate)
}

/// 用户显式配置的阅读目录（未配置时为 None）。
pub fn configured_reading_root(config_dir: &Path) -> Result<Option<PathBuf>, String> {
    Ok(load(config_dir)?.reading_root.map(PathBuf::from))
}

/// 当前生效的阅读目录（不创建目录）：环境变量 > 用户设置 > 默认 `~/OmniDesk/reading`。
pub fn effective_reading_root_path(paths: &AppPaths) -> Result<PathBuf, String> {
    if let Some(raw) = std::env::var_os("OMNIDESK_READING_ROOT").filter(|v| !v.is_empty()) {
        let path = PathBuf::from(raw);
        if !path.is_absolute() {
            return Err("OMNIDESK_READING_ROOT 必须是绝对路径".to_string());
        }
        assert_local_root_allowed(&path)?;
        assert_outside_repo(&path)?;
        return Ok(path);
    }
    if let Some(configured) = configured_reading_root(&paths.config)? {
        assert_artifact_root_allowed(&configured, Some(&paths.root))?;
        return Ok(configured);
    }
    let home = crate::platform::home_dir()
        .ok_or_else(|| "无法确定用户主目录，无法定位阅读目录".to_string())?;
    let path = home.join("OmniDesk").join("reading");
    assert_artifact_root_allowed(&path, Some(&paths.root))?;
    Ok(path)
}

/// 应用并持久化阅读目录：校验 → 创建 → 再次校验 → 探针 → 写入设置。
pub fn set_reading_root(paths: &AppPaths, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入绝对路径，例如 /home/you/OmniDesk/reading".to_string());
    }
    if trimmed.chars().count() > MAX_PATH_CHARS {
        return Err("路径过长，拒绝使用".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    if !candidate.is_absolute() {
        return Err(format!("必须是绝对路径：{}", candidate.display()));
    }
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    fs::create_dir_all(&candidate)
        .map_err(|e| format!("创建阅读目录失败（{}）：{}", candidate.display(), e))?;
    assert_artifact_root_allowed(&candidate, Some(&paths.root))?;
    probe_writable(&candidate)?;
    for name in ["books", "meta", "progress", "notes", "exports"] {
        fs::create_dir_all(candidate.join(name))
            .map_err(|e| format!("创建阅读子目录 {} 失败：{}", name, e))?;
    }
    let mut settings = load(&paths.config)?;
    settings.reading_root = Some(candidate.display().to_string());
    write_settings(&paths.config, &settings)?;
    Ok(candidate)
}

/// 用户显式选择的知识库根（未配置时为 None）。
///
/// 与 `library_root` 独立：不受 `OMNIDESK_KNOWLEDGE_ROOT` 影响，也不参与
/// 工作记录、周报、成果与 @ 引用的解析。
pub fn configured_knowledge_vault_root(config_dir: &Path) -> Result<Option<PathBuf>, String> {
    Ok(load(config_dir)?.knowledge_vault_root.map(PathBuf::from))
}

/// 应用并持久化知识库根：只读边界校验 → 写入设置。**不创建、不迁移目录**。
///
/// 与成果目录、库根不同，这里不做写入探针：知识库只读，创建目录或试写都会
/// 越出 P1 的授权范围。目标目录必须已存在且是目录。
pub fn set_knowledge_vault_root(paths: &AppPaths, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入知识库的绝对路径，例如 /home/you/Documents/Vault".to_string());
    }
    if trimmed.chars().count() > MAX_PATH_CHARS {
        return Err("路径过长，拒绝使用".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    let resolved = crate::knowledge_vault::assert_vault_root_allowed(&candidate, Some(&paths.root))?;
    let mut settings = load(&paths.config)?;
    settings.knowledge_vault_root = Some(resolved.display().to_string());
    write_settings(&paths.config, &settings)?;
    Ok(resolved)
}

/// 清除知识库根选择（回到“未设置”）。只改设置字段，不动任何文件。
pub fn clear_knowledge_vault_root(paths: &AppPaths) -> Result<(), String> {
    let mut settings = load(&paths.config)?;
    settings.knowledge_vault_root = None;
    write_settings(&paths.config, &settings)
}

/// 设置单个类别（local / private / public）的模型权限并持久化。
/// 未知类别直接拒绝：不存在“未知也放行”的入口。
///
/// 旧类别名 `internal` / `external` 作为别名接受，按新类别迁移，
/// 以免旧前端或旧记录写入时被误判为未知类别。
pub fn set_model_permission(
    config_dir: &Path,
    category: &str,
    enabled: bool,
) -> Result<ModelPermissions, String> {
    let mut settings = load(config_dir)?;
    match category {
        "local" => settings.model_permissions.local = enabled,
        "private" | "internal" => settings.model_permissions.private = enabled,
        "public" | "external" => settings.model_permissions.public = enabled,
        other => {
            return Err(format!(
                "不支持修改该端点类别的权限：{}（只支持 local / private / public）",
                other
            ))
        }
    }
    write_settings(config_dir, &settings)?;
    Ok(settings.model_permissions)
}

/// 一次性撤销全部模型权限。
pub fn revoke_all_model_permissions(config_dir: &Path) -> Result<ModelPermissions, String> {
    let mut settings = load(config_dir)?;
    settings.model_permissions.revoke_all();
    write_settings(config_dir, &settings)?;
    Ok(settings.model_permissions)
}

/// 校验一个分类的 vault 目录：绝对路径、不是应用数据根或其子目录、不在仓库内、
/// 真实落点（软链接解析后）仍在允许范围。不存在时按“将要创建”处理。
fn assert_vault_allowed(vault: &Path, app_root: Option<&Path>) -> Result<(), String> {
    assert_local_root_allowed(vault)?;
    assert_outside_repo(vault)?;
    if let Some(app_root) = app_root {
        let app_norm = crate::app_paths::resolve_real_path(app_root)?;
        let vault_norm = crate::app_paths::resolve_real_path(vault)?;
        if vault_norm.starts_with(&app_norm) {
            return Err(format!(
                "vault 目录不能放在应用自身数据目录内：{}（应用数据根 {}）",
                vault.display(),
                app_root.display()
            ));
        }
    }
    if vault.exists() && !vault.is_dir() {
        return Err(format!("vault 目标已存在且不是目录：{}", vault.display()));
    }
    Ok(())
}

/// 分类的实际落盘目录：绑定了 vault 用 vault，否则用当前生效成果根；再拼上归档子目录。
pub fn resolve_category_target(
    config_dir: &Path,
    category: &ThreadCategory,
) -> Result<PathBuf, String> {
    let base = match category.vault.as_deref() {
        Some(vault) => {
            let path = PathBuf::from(vault);
            assert_vault_allowed(&path, config_dir.parent())?;
            path
        }
        None => effective_root(config_dir)?.root,
    };
    let target = match category.folder.as_deref() {
        Some(folder) if !folder.trim().is_empty() => {
            if !is_safe_relative_folder(folder) {
                return Err(format!("归档子目录不合法：{:?}", folder));
            }
            base.join(folder)
        }
        _ => base.clone(),
    };
    // 拼接后必须仍在基目录之内（文本层面已挡住 ..，这里再核对一次真实落点前缀）。
    let base_norm = crate::app_paths::resolve_real_path(&base)?;
    let target_norm = crate::app_paths::resolve_real_path(&target)?;
    if !target_norm.starts_with(&base_norm) {
        return Err(format!(
            "分类目录越界：{} 不在绑定目录 {} 之内",
            target.display(),
            base.display()
        ));
    }
    Ok(target)
}

/// 保存分类配置。校验失败、vault 越界都整次拒绝：不写文件、不建目录。
/// 既有 `artifact_root` 与 `model_permissions` 原样保留。
pub fn set_thread_categories(
    paths: &AppPaths,
    categories: Vec<ThreadCategory>,
) -> Result<Vec<ThreadCategory>, String> {
    validate_categories(&categories)?;
    for c in &categories {
        if let Some(vault) = c.vault.as_deref() {
            assert_vault_allowed(Path::new(vault), Some(&paths.root))?;
        }
    }
    let mut settings = load(&paths.config)?;
    settings.thread_categories = categories;
    write_settings(&paths.config, &settings)?;
    Ok(settings.thread_categories)
}

/// 增量修改单个分类（显示名 / 归档子目录 / vault）。未知键直接拒绝，不存在“顺手新建”。
pub fn update_thread_category(
    paths: &AppPaths,
    key: &str,
    label: Option<String>,
    folder: Option<Option<String>>,
    vault: Option<Option<String>>,
) -> Result<Vec<ThreadCategory>, String> {
    let mut settings = load(&paths.config)?;
    let mut categories = settings.thread_categories;
    let index = categories
        .iter()
        .position(|c| c.key == key)
        .ok_or_else(|| format!("没有这个分类：{}", key))?;
    if let Some(label) = label {
        categories[index].label = label;
    }
    if let Some(folder) = folder {
        categories[index].folder = folder;
    }
    if let Some(vault) = vault {
        categories[index].vault = vault;
    }
    validate_categories(&categories)?;
    if let Some(vault) = categories[index].vault.as_deref() {
        assert_vault_allowed(Path::new(vault), Some(&paths.root))?;
    }
    settings.thread_categories = categories.clone();
    write_settings(&paths.config, &settings)?;
    Ok(categories)
}

/// 给所有分类建目录骨架：只建缺失目录，已存在就跳过，绝不删除或覆盖任何文件。
/// 每个目录都走与保存相同的边界校验；任一目录越界即整次失败（不部分创建）。
pub fn init_category_folders(
    config_dir: &Path,
    categories: &[ThreadCategory],
) -> Result<Vec<serde_json::Value>, String> {
    validate_categories(categories)?;
    let mut targets = Vec::with_capacity(categories.len());
    for c in categories {
        targets.push((c, resolve_category_target(config_dir, c)?));
    }
    let mut report = Vec::with_capacity(targets.len());
    for (c, target) in targets {
        assert_local_root_allowed(&target)?;
        assert_outside_repo(&target)?;
        let existed = target.exists();
        if !existed {
            fs::create_dir_all(&target)
                .map_err(|e| format!("创建目录失败（{}）：{}", target.display(), e))?;
        }
        report.push(serde_json::json!({
            "key": c.key,
            "path": target.display().to_string(),
            "created": !existed,
        }));
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    // 进程环境是全局状态：与 task_shell / lib 里的用例共用同一把锁（OD-ARCH-133）。
    use crate::test_env_lock::ENV_LOCK;

    fn temp_app(tag: &str) -> AppPaths {
        let root = std::env::temp_dir().join(format!(
            "omnidesk-settings-tests/{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("config")).unwrap();
        AppPaths::from_root(root)
    }

    fn with_no_env<T>(body: impl FnOnce() -> T) -> T {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os(LOCAL_ROOT_ENV);
        std::env::remove_var(LOCAL_ROOT_ENV);
        let out = body();
        match previous {
            Some(value) => std::env::set_var(LOCAL_ROOT_ENV, value),
            None => std::env::remove_var(LOCAL_ROOT_ENV),
        }
        out
    }

    #[test]
    fn defaults_to_home_artifacts_when_unset() {
        with_no_env(|| {
            let app = temp_app("default");
            let eff = effective_root(&app.config).unwrap();
            assert_eq!(eff.source, "default");
            assert!(eff.root.ends_with("OmniDesk/workspace/artifacts"));
        });
    }

    /// OD-ARCH-086：未配置时库根默认指向 ~/OmniDesk/库，来源为 default。
    #[test]
    fn library_defaults_to_home_library_root() {
        with_no_env(|| {
            let app = temp_app("library-default");
            let eff = effective_library_root(&app.config).unwrap();
            assert_eq!(eff.source, "default");
            assert!(eff.root.ends_with("OmniDesk/库"), "{}", eff.root.display());
            assert!(eff.configured_root.is_none());
        });
    }

    /// 旧设置文件没有 library_root 字段，必须照常加载，且库根按默认解析。
    #[test]
    fn legacy_settings_without_library_root_still_load() {
        with_no_env(|| {
            let app = temp_app("library-legacy");
            fs::write(
                settings_path(&app.config),
                r#"{"schema":"omnidesk.settings.v1","artifact_root":null,"model_permissions":{"local":true,"private":false,"public":false}}"#,
            )
            .unwrap();
            let loaded = load(&app.config).unwrap();
            assert!(loaded.library_root.is_none(), "旧文件缺字段应按 None 处理");
            assert!(loaded.model_permissions.local, "旧字段不得丢失");
            let eff = effective_library_root(&app.config).unwrap();
            assert_eq!(eff.source, "default");
            assert!(eff.root.ends_with("OmniDesk/库"));
        });
    }

    /// 保存库根后重新加载仍在，且成果目录、模型权限、分类不被重置。
    #[test]
    fn set_library_root_persists_and_preserves_other_settings() {
        with_no_env(|| {
            let app = temp_app("library-persist");
            set_model_permission(&app.config, "private", true).unwrap();
            let artifacts = std::env::temp_dir()
                .join(format!("omnidesk-library-artifacts-{}", std::process::id()));
            let library = std::env::temp_dir()
                .join(format!("omnidesk-library-root-{}", std::process::id()));
            let _ = fs::remove_dir_all(&artifacts);
            let _ = fs::remove_dir_all(&library);
            set_artifact_root(&app, artifacts.to_str().unwrap()).unwrap();

            set_library_root(&app, library.to_str().unwrap()).unwrap();
            assert!(library.is_dir(), "库根目录应被创建");
            let leftovers: Vec<_> = fs::read_dir(&library)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().starts_with(".omnidesk-write-probe"))
                .collect();
            assert!(leftovers.is_empty(), "探针文件必须清理干净");

            let settings = load(&app.config).unwrap();
            assert_eq!(settings.library_root.as_deref(), library.to_str());
            assert_eq!(settings.artifact_root.as_deref(), artifacts.to_str());
            assert!(settings.model_permissions.private, "改库根不得重置模型权限");
            assert_eq!(settings.thread_categories, standard_thread_categories());

            let eff = effective_library_root(&app.config).unwrap();
            assert_eq!(eff.source, "user");
            assert_eq!(eff.root, library);

            let _ = fs::remove_dir_all(&artifacts);
            let _ = fs::remove_dir_all(&library);
        });
    }

    /// 库根沿用成果目录的边界；越界时既不写设置，也不留下目录。
    #[test]
    fn set_library_root_rejects_out_of_bounds_paths() {
        with_no_env(|| {
            let app = temp_app("library-reject");
            assert!(set_library_root(&app, "relative/dir").is_err());
            assert!(set_library_root(&app, "/home/example/.dsh/library").is_err());
            assert!(set_library_root(&app, "/home/example/.agents/library").is_err());
            assert!(set_library_root(&app, "/home/example/.codex/library").is_err());
            let inside_app = app.root.join("library");
            assert!(set_library_root(&app, inside_app.to_str().unwrap()).is_err());
            assert!(!inside_app.exists(), "被拒绝的路径不得被创建");
            assert!(!settings_path(&app.config).exists(), "失败不得写入设置文件");
        });
    }

    /// 环境变量覆盖优先级最高，且设置页能读到被覆盖的事实。
    #[test]
    fn knowledge_env_override_wins_for_library_root() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = temp_app("library-env");
        let env_root = std::env::temp_dir()
            .join(format!("omnidesk-library-env-{}", std::process::id()));
        let previous = std::env::var_os(KNOWLEDGE_ROOT_ENV);
        std::env::set_var(KNOWLEDGE_ROOT_ENV, &env_root);
        let eff = effective_library_root(&app.config).unwrap();
        assert_eq!(eff.source, "env_override");
        assert_eq!(eff.root, env_root);
        match previous {
            Some(v) => std::env::set_var(KNOWLEDGE_ROOT_ENV, v),
            None => std::env::remove_var(KNOWLEDGE_ROOT_ENV),
        }
    }

    /// OD-KB-001 P1：知识库根与库根互不影响，可单独保存与清除。
    #[test]
    fn knowledge_vault_root_is_independent_of_library_root() {
        with_no_env(|| {
            let app = temp_app("vault-independent");
            let base = std::env::temp_dir()
                .join(format!("omnidesk-vault-independent-{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            let library = base.join("library");
            let vault = base.join("vault");
            fs::create_dir_all(&library).unwrap();
            fs::create_dir_all(&vault).unwrap();

            set_library_root(&app, library.to_str().unwrap()).unwrap();
            let resolved = set_knowledge_vault_root(&app, vault.to_str().unwrap()).unwrap();
            assert_eq!(resolved, fs::canonicalize(&vault).unwrap());
            let settings = load(&app.config).unwrap();
            assert_eq!(settings.library_root.as_deref(), library.to_str());
            assert_eq!(
                configured_knowledge_vault_root(&app.config).unwrap(),
                Some(fs::canonicalize(&vault).unwrap())
            );

            // 改库根不得顺带改写知识库根。
            let other_library = base.join("library-2");
            fs::create_dir_all(&other_library).unwrap();
            set_library_root(&app, other_library.to_str().unwrap()).unwrap();
            assert_eq!(
                configured_knowledge_vault_root(&app.config).unwrap(),
                Some(fs::canonicalize(&vault).unwrap())
            );

            clear_knowledge_vault_root(&app).unwrap();
            assert!(configured_knowledge_vault_root(&app.config).unwrap().is_none());
            assert_eq!(
                load(&app.config).unwrap().library_root.as_deref(),
                other_library.to_str(),
                "清除知识库根不得动库根"
            );
            let _ = fs::remove_dir_all(&base);
        });
    }

    /// 旧设置文件没有 knowledge_vault_root 字段，必须按“未选择”加载。
    #[test]
    fn legacy_settings_without_knowledge_vault_root_still_load() {
        with_no_env(|| {
            let app = temp_app("vault-legacy");
            fs::write(
                settings_path(&app.config),
                r#"{"schema":"omnidesk.settings.v1","artifact_root":null,"library_root":"/tmp/legacy-library","model_permissions":{"local":true,"private":false,"public":false}}"#,
            )
            .unwrap();
            let loaded = load(&app.config).unwrap();
            assert!(loaded.knowledge_vault_root.is_none());
            assert_eq!(loaded.library_root.as_deref(), Some("/tmp/legacy-library"));
            assert!(loaded.model_permissions.local, "旧字段不得丢失");
            assert!(configured_knowledge_vault_root(&app.config).unwrap().is_none());
        });
    }

    /// 知识库根校验：拒绝相对路径、不存在目录、禁区、应用数据根内与符号链接；
    /// 失败不创建目录、不写设置文件、不留下探针。
    #[test]
    fn set_knowledge_vault_root_rejects_invalid_paths_without_side_effects() {
        with_no_env(|| {
            let app = temp_app("vault-reject");
            let base = std::env::temp_dir()
                .join(format!("omnidesk-vault-reject-{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(&base).unwrap();

            assert!(set_knowledge_vault_root(&app, "relative/vault").is_err());
            let missing = base.join("missing");
            assert!(set_knowledge_vault_root(&app, missing.to_str().unwrap()).is_err());
            assert!(!missing.exists(), "被拒绝的路径不得被创建");
            assert!(set_knowledge_vault_root(&app, "/home/u/.dsh/vault").is_err());
            assert!(set_knowledge_vault_root(&app, "/home/u/.agents/vault").is_err());
            assert!(set_knowledge_vault_root(&app, "/home/u/.codex/vault").is_err());
            let inside_app = app.root.join("vault");
            fs::create_dir_all(&inside_app).unwrap();
            assert!(set_knowledge_vault_root(&app, inside_app.to_str().unwrap()).is_err());
            let file = base.join("not-a-dir.md");
            fs::write(&file, "x").unwrap();
            assert!(set_knowledge_vault_root(&app, file.to_str().unwrap()).is_err());
            assert!(!settings_path(&app.config).exists(), "失败不得写入设置文件");

            #[cfg(unix)]
            {
                let real = base.join("real");
                fs::create_dir_all(&real).unwrap();
                let link = base.join("link");
                std::os::unix::fs::symlink(&real, &link).unwrap();
                let err = set_knowledge_vault_root(&app, link.to_str().unwrap()).unwrap_err();
                assert!(err.contains("符号链接"), "{err}");
            }

            // 合法目录只写设置，不做写入探针。
            let good = base.join("good");
            fs::create_dir_all(&good).unwrap();
            fs::write(good.join("note.md"), "# 合成").unwrap();
            set_knowledge_vault_root(&app, good.to_str().unwrap()).unwrap();
            let leftovers: Vec<_> = fs::read_dir(&good)
                .unwrap()
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect();
            assert_eq!(leftovers, vec!["note.md".to_string()], "不得写入探针或索引");
            let _ = fs::remove_dir_all(&base);
        });
    }

    /// 既有开发/测试变量只覆盖 library_root，不得影响知识库根。
    #[test]
    fn knowledge_env_override_does_not_touch_vault_root() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = temp_app("vault-env");
        let base = std::env::temp_dir()
            .join(format!("omnidesk-vault-env-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let vault = base.join("vault");
        fs::create_dir_all(&vault).unwrap();
        set_knowledge_vault_root(&app, vault.to_str().unwrap()).unwrap();
        let saved = configured_knowledge_vault_root(&app.config).unwrap();

        let env_root = base.join("library-env");
        let previous = std::env::var_os(KNOWLEDGE_ROOT_ENV);
        std::env::set_var(KNOWLEDGE_ROOT_ENV, &env_root);
        let eff = effective_library_root(&app.config).unwrap();
        assert_eq!(eff.source, "env_override");
        assert_eq!(eff.root, env_root);
        assert_eq!(
            configured_knowledge_vault_root(&app.config).unwrap(),
            saved,
            "环境变量不得改写知识库根"
        );
        match previous {
            Some(v) => std::env::set_var(KNOWLEDGE_ROOT_ENV, v),
            None => std::env::remove_var(KNOWLEDGE_ROOT_ENV),
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn set_root_persists_and_probe_leaves_no_file() {
        with_no_env(|| {
            let app = temp_app("persist");
            let target = std::env::temp_dir().join(format!("omnidesk-artifacts-{}", std::process::id()));
            let _ = fs::remove_dir_all(&target);
            set_artifact_root(&app, target.to_str().unwrap()).unwrap();
            assert!(target.is_dir());
            let leftovers: Vec<_> = fs::read_dir(&target)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().starts_with(".omnidesk-write-probe"))
                .collect();
            assert!(leftovers.is_empty(), "探针文件必须清理干净");
            let eff = effective_root(&app.config).unwrap();
            assert_eq!(eff.source, "user");
            assert_eq!(eff.root, target);
            // 设置与成果目录分开存：成果目录里不应出现设置文件。
            assert!(!target.join(SETTINGS_FILE).exists());
            assert!(settings_path(&app.config).exists());
        });
    }

    #[test]
    fn model_permissions_default_closed_and_persist_per_category() {
        with_no_env(|| {
            let app = temp_app("permissions");
            assert_eq!(load(&app.config).unwrap().model_permissions, ModelPermissions::default());

            let saved = set_model_permission(&app.config, "public", true).unwrap();
            assert!(saved.public && !saved.local && !saved.private);
            // 重新读取（模拟重启）仍然是同一状态。
            assert!(load(&app.config).unwrap().model_permissions.public);

            let saved = set_model_permission(&app.config, "local", true).unwrap();
            assert!(saved.local && saved.public && !saved.private);
            let saved = set_model_permission(&app.config, "public", false).unwrap();
            assert!(saved.local && !saved.public);
        });
    }

    #[test]
    fn unknown_category_cannot_be_enabled() {
        with_no_env(|| {
            let app = temp_app("unknown-category");
            let err = set_model_permission(&app.config, "unknown", true).unwrap_err();
            assert!(err.contains("不支持"), "实际错误：{}", err);
            assert_eq!(load(&app.config).unwrap().model_permissions, ModelPermissions::default());
        });
    }

    /// OD-ARCH-022：旧设置文件的 `internal` / `external` 键必须迁移到
    /// `private` / `public`，不得因改名而丢失用户已授予的权限或静默重置。
    #[test]
    fn legacy_category_keys_migrate_to_private_and_public() {
        with_no_env(|| {
            let app = temp_app("legacy-keys");
            fs::create_dir_all(&app.config).unwrap();
            fs::write(
                settings_path(&app.config),
                r#"{"schema":"omnidesk.settings.v1","artifact_root":null,"model_permissions":{"local":true,"internal":true,"external":false}}"#,
            )
            .unwrap();

            let loaded = load(&app.config).unwrap().model_permissions;
            assert!(loaded.local, "local 应保留");
            assert!(loaded.private, "旧 internal 键应迁移到 private");
            assert!(!loaded.public, "旧 external=false 应迁移到 public=false");

            // 旧类别名仍可写入，但落在新字段上（兼容尚未更新的调用方）。
            assert!(set_model_permission(&app.config, "external", true).unwrap().public);
            assert!(set_model_permission(&app.config, "internal", true).unwrap().private);
        });
    }

    #[test]
    fn changing_artifact_root_preserves_model_permissions() {
        with_no_env(|| {
            let app = temp_app("preserve-permissions");
            set_model_permission(&app.config, "private", true).unwrap();
            let target = std::env::temp_dir()
                .join(format!("omnidesk-preserve-{}", std::process::id()));
            let _ = fs::remove_dir_all(&target);
            set_artifact_root(&app, target.to_str().unwrap()).unwrap();

            let settings = load(&app.config).unwrap();
            assert!(settings.model_permissions.private, "改成果目录不得重置模型权限");
            assert_eq!(settings.artifact_root.as_deref(), target.to_str());
            let _ = fs::remove_dir_all(&target);
        });
    }

    #[test]
    fn revoke_all_clears_every_category() {
        with_no_env(|| {
            let app = temp_app("revoke");
            set_model_permission(&app.config, "local", true).unwrap();
            set_model_permission(&app.config, "private", true).unwrap();
            set_model_permission(&app.config, "public", true).unwrap();
            let revoked = revoke_all_model_permissions(&app.config).unwrap();
            assert_eq!(revoked, ModelPermissions::default());
            assert_eq!(load(&app.config).unwrap().model_permissions, ModelPermissions::default());
        });
    }

    #[test]
    fn corrupt_settings_are_not_silently_reset() {
        with_no_env(|| {
            let app = temp_app("corrupt");
            fs::write(settings_path(&app.config), "{ not json").unwrap();
            assert!(set_model_permission(&app.config, "public", true).is_err());
            let target = std::env::temp_dir()
                .join(format!("omnidesk-corrupt-{}", std::process::id()));
            let _ = fs::remove_dir_all(&target);
            assert!(set_artifact_root(&app, target.to_str().unwrap()).is_err());
            // 损坏文件保持原样，不被默认值覆盖。
            assert_eq!(fs::read_to_string(settings_path(&app.config)).unwrap(), "{ not json");
            let _ = fs::remove_dir_all(&target);
        });
    }

    #[test]
    fn rejects_relative_forbidden_repo_and_app_roots() {
        with_no_env(|| {
            let app = temp_app("reject");
            assert!(set_artifact_root(&app, "relative/dir").is_err());
            assert!(set_artifact_root(&app, "/home/example/.dsh/out").is_err());
            assert!(set_artifact_root(&app, "/home/example/.agents/out").is_err());
            assert!(set_artifact_root(&app, "/home/example/.codex/out").is_err());
            let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .and_then(|p| p.parent())
                .expect("仓库根可推断")
                .to_path_buf();
            let inside_repo = repo.join("out-artifacts");
            assert!(set_artifact_root(&app, inside_repo.to_str().unwrap()).is_err());
            let inside_app = app.root.join("artifacts");
            assert!(set_artifact_root(&app, inside_app.to_str().unwrap()).is_err());
            // 失败不得留下设置文件或目录。
            assert!(!settings_path(&app.config).exists());
            assert!(!inside_app.exists());
        });
    }

    #[test]
    fn env_override_wins_and_is_reported() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = temp_app("env");
        let env_root = std::env::temp_dir().join(format!("omnidesk-env-root-{}", std::process::id()));
        let previous = std::env::var_os(LOCAL_ROOT_ENV);
        std::env::set_var(LOCAL_ROOT_ENV, &env_root);
        let eff = effective_root(&app.config).unwrap();
        assert_eq!(eff.source, "env_override");
        assert_eq!(eff.root, env_root);
        match previous {
            Some(v) => std::env::set_var(LOCAL_ROOT_ENV, v),
            None => std::env::remove_var(LOCAL_ROOT_ENV),
        }
    }

    #[test]
    fn corrupt_settings_are_rejected_not_silently_ignored() {
        with_no_env(|| {
            let app = temp_app("corrupt");
            fs::write(settings_path(&app.config), "{not json").unwrap();
            assert!(load(&app.config).is_err());
            assert!(effective_root(&app.config).is_err());
            fs::write(settings_path(&app.config), r#"{"schema":"omnidesk.settings.v99"}"#).unwrap();
            assert!(load(&app.config).is_err());
        });
    }

    /// OD-ARCH-116：没有设置文件（或旧文件没有该字段）就是干净底座，只有「未分类」。
    ///
    /// 业务分类随 Profile 写入；全新安装不该凭空挂着工作记录 / 文案写作 / 项目跟进。
    #[test]
    fn categories_default_to_clean_standard() {
        with_no_env(|| {
            let app = temp_app("categories-default");
            assert_eq!(
                load(&app.config).unwrap().thread_categories,
                standard_thread_categories()
            );
            assert_eq!(standard_thread_categories().len(), 1);
            // 出厂清单本身仍是四类：它只用于专业 Profile，不当全局默认。
            assert_eq!(default_thread_categories().len(), 4);

            // 旧格式（无新字段）必须仍能读，读回来的同样是干净底座。
            fs::write(
                settings_path(&app.config),
                r#"{"schema":"omnidesk.settings.v1","artifact_root":null,"model_permissions":{"local":true,"private":false,"public":false}}"#,
            )
            .unwrap();
            let loaded = load(&app.config).unwrap();
            assert!(loaded.model_permissions.local, "旧字段不得因新增字段丢失");
            let keys: Vec<&str> = loaded.thread_categories.iter().map(|c| c.key.as_str()).collect();
            assert_eq!(keys, vec!["plain"]);
        });
    }

    /// 改名 + 新增自定义分类 + 文件夹映射，重启（重新 load）后仍在，且不动其他设置。
    #[test]
    fn category_roundtrip_survives_reload() {
        with_no_env(|| {
            let app = temp_app("categories-roundtrip");
            set_model_permission(&app.config, "private", true).unwrap();
            // 干净底座只有未分类；先装一份专业 Profile 的四类再改。
            set_thread_categories(&app, default_thread_categories()).unwrap();
            update_thread_category(
                &app,
                "weekly",
                Some("本周记录".into()),
                Some(Some("weekly-report".into())),
                None,
            )
            .unwrap();
            let mut categories = load(&app.config).unwrap().thread_categories;
            categories.push(ThreadCategory {
                key: "custom:reading".into(),
                label: "读书笔记".into(),
                folder: Some("reading".into()),
                vault: None,
            });
            set_thread_categories(&app, categories).unwrap();

            let reloaded = load(&app.config).unwrap();
            assert!(reloaded.model_permissions.private, "改分类不得重置模型权限");
            assert_eq!(reloaded.thread_categories.len(), 5);
            let weekly = reloaded.thread_categories.iter().find(|c| c.key == "weekly").unwrap();
            assert_eq!(weekly.label, "本周记录");
            assert!(reloaded.thread_categories.iter().any(|c| c.key == "custom:reading" && c.label == "读书笔记"));
        });
    }

    #[test]
    fn categories_reject_out_of_range_values() {
        with_no_env(|| {
            let app = temp_app("categories-reject");
            // 干净底座的默认表只有 plain，这里用专业 Profile 的四类做越界用例。
            let base = default_thread_categories();
            set_thread_categories(&app, base.clone()).unwrap();

            // 1. 缺内置键（删掉 plain）
            let missing: Vec<_> = base.iter().filter(|c| c.key != "plain").cloned().collect();
            assert!(set_thread_categories(&app, missing)
                .unwrap_err()
                .contains("必须保留"));

            // 2. 重复键
            let mut dup = base.clone();
            dup.push(base[1].clone());
            assert!(set_thread_categories(&app, dup).unwrap_err().contains("重复"));

            // 3. 非法键 / 空显示名 / 越级目录
            for (key, label, folder) in [
                ("custom:Bad Key", "x", None),
                ("custom:ok", "   ", None),
                ("custom:ok", "ok", Some("../escape")),
                ("custom:ok", "ok", Some("/abs")),
            ] {
                let mut bad = base.clone();
                bad.push(ThreadCategory {
                    key: key.into(),
                    label: label.into(),
                    folder: folder.map(|f| f.to_string()),
                    vault: None,
                });
                assert!(set_thread_categories(&app, bad).is_err(), "应拒绝：{key} {label} {folder:?}");
            }

            // 4. vault 落在仓库 / 原版 DSH / 应用数据根内 → 拒绝
            let app_vault = app.root.join("vault").to_str().unwrap().to_string();
            for vault in ["/home/example/.dsh/vault".to_string(), app_vault] {
                let mut bad = base.clone();
                bad[1].vault = Some(vault.clone());
                assert!(set_thread_categories(&app, bad).is_err(), "应拒绝 vault：{vault}");
            }

            // 失败的写入不得改动磁盘上的分类。
            assert_eq!(load(&app.config).unwrap().thread_categories, base);
            // 未知键不能通过增量接口“顺手新建”。
            assert!(update_thread_category(&app, "custom:nope", Some("x".into()), None, None).is_err());
        });
    }

    #[test]
    fn category_folders_init_creates_missing_only() {
        with_no_env(|| {
            let app = temp_app("categories-init");
            let root = std::env::temp_dir().join(format!("omnidesk-init-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).unwrap();
            // 用开发隔离变量把成果根指向临时目录，避免写到真实 HOME。
            // 锁由外层 with_no_env 持有（同一把锁不可重入）。
            let previous = std::env::var_os(LOCAL_ROOT_ENV);
            std::env::set_var(LOCAL_ROOT_ENV, &root);

            let existing = root.join("weekly-report");
            fs::create_dir_all(&existing).unwrap();
            let keep = existing.join("keep.md");
            fs::write(&keep, "用户既有成果\n").unwrap();

            // 干净底座只有未分类；目录骨架用例用专业 Profile 的四类映射。
            let categories = default_thread_categories();
            let first = init_category_folders(&app.config, &categories).unwrap();
            assert_eq!(first.len(), 4);
            assert!(existing.is_dir());
            assert_eq!(fs::read_to_string(&keep).unwrap(), "用户既有成果\n", "已有文件不得被改写");
            assert!(root.join("material-writing").is_dir());
            assert!(root.join("project-management").is_dir());

            // 再跑一次：全部跳过，不报错。
            let second = init_category_folders(&app.config, &categories).unwrap();
            assert!(second.iter().all(|r| r["created"] == false));

            match previous {
                Some(v) => std::env::set_var(LOCAL_ROOT_ENV, v),
                None => std::env::remove_var(LOCAL_ROOT_ENV),
            }
            let _ = fs::remove_dir_all(&root);
        });
    }

    /// OD-ARCH-121：旧设置文件没有这个字段时按「开启」处理，
    /// 不需要迁移脚本，也不会把用户悄悄退回「只提示」。
    #[test]
    fn auto_install_plugin_defaults_true_for_legacy_settings() {
        with_no_env(|| {
            let app = temp_app("auto-install-legacy");
            fs::write(
                settings_path(&app.config),
                r#"{"schema":"omnidesk.settings.v1","artifact_root":null,"model_permissions":{"local":true,"private":false,"public":false}}"#,
            )
            .unwrap();
            assert!(profile_auto_install_plugins(&app.config));

            // 没有设置文件（干净底座）也按开启，不凭空写盘。
            let fresh = temp_app("auto-install-fresh");
            assert!(profile_auto_install_plugins(&fresh.config));
            assert!(!settings_path(&fresh.config).exists(), "只读判定不得建文件");
        });
    }

    /// 开关要能往返，且不改动同一文件里的其他设置。
    #[test]
    fn auto_install_plugin_switch_round_trips() {
        with_no_env(|| {
            let app = temp_app("auto-install-roundtrip");
            assert_eq!(set_profile_auto_install_plugins(&app.config, false).unwrap(), false);
            assert!(!profile_auto_install_plugins(&app.config));
            let loaded = load(&app.config).unwrap();
            assert_eq!(loaded.engine_profile, None, "其余设置应保持默认");

            assert!(set_profile_auto_install_plugins(&app.config, true).unwrap());
            assert!(profile_auto_install_plugins(&app.config));
        });
    }

    #[test]
    fn working_root_defaults_and_env_override() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = temp_app("work-root-default");
        let previous = std::env::var_os(WORK_ROOT_ENV);
        std::env::remove_var(WORK_ROOT_ENV);
        let eff = effective_working_root(&app.config).unwrap();
        assert_eq!(eff.source, "default");
        assert!(eff.root.ends_with(DEFAULT_WORK_SUBDIR), "{}", eff.root.display());
        let target = std::env::temp_dir().join(format!(
            "omnidesk-work-env-{}",
            std::process::id()
        ));
        std::env::set_var(WORK_ROOT_ENV, &target);
        let eff = effective_working_root(&app.config).unwrap();
        assert_eq!(eff.source, "env_override");
        assert_eq!(eff.root, target);
        match previous {
            Some(value) => std::env::set_var(WORK_ROOT_ENV, value),
            None => std::env::remove_var(WORK_ROOT_ENV),
        }
        let _ = fs::remove_dir_all(&app.root);
    }

    #[test]
    fn set_working_root_persists_and_preserves_other_fields() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = temp_app("work-root-set");
        let previous = std::env::var_os(WORK_ROOT_ENV);
        std::env::remove_var(WORK_ROOT_ENV);
        let target = std::env::temp_dir().join(format!(
            "omnidesk-work-root-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&target);
        set_working_root(&app, target.to_str().unwrap()).unwrap();
        assert!(target.is_dir());
        let saved = configured_working_root(&app.config).unwrap();
        assert_eq!(saved.as_deref(), Some(target.as_path()));
        let loaded = load(&app.config).unwrap();
        assert_eq!(loaded.model_permissions, ModelPermissions::default());
        assert!(loaded.artifact_root.is_none(), "不得改动成果目录");
        let leftovers: Vec<_> = fs::read_dir(&target)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".omnidesk-write-probe"))
            .collect();
        assert!(leftovers.is_empty(), "探针文件必须清理");
        let _ = fs::remove_dir_all(&target);
        let _ = fs::remove_dir_all(&app.root);
        match previous {
            Some(value) => std::env::set_var(WORK_ROOT_ENV, value),
            None => std::env::remove_var(WORK_ROOT_ENV),
        }
    }

    #[test]
    fn working_root_rejects_out_of_bounds() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = temp_app("work-root-bad");
        let previous = std::env::var_os(WORK_ROOT_ENV);
        std::env::remove_var(WORK_ROOT_ENV);
        assert!(set_working_root(&app, "relative/work").is_err());
        let inside_app = app.root.join("work");
        assert!(
            set_working_root(&app, inside_app.to_str().unwrap()).is_err(),
            "工作记录根不得落在应用数据根内"
        );
        let _ = fs::remove_dir_all(&app.root);
        match previous {
            Some(value) => std::env::set_var(WORK_ROOT_ENV, value),
            None => std::env::remove_var(WORK_ROOT_ENV),
        }
    }
}
