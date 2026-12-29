// Profile / model settings / capability types (OD-ARCH-053 etc).

export interface ProfileSceneEntry {
  id: "home" | "report" | "writing" | "project";
  label: string;
  icon: "brand" | "note" | "book" | "checklist" | "history";
  note?: string;
}

export interface ProfileDecl {
  schema: string;
  display_name: string;
  scenes: ProfileSceneEntry[];
}

export type PrivacyMode = "mask" | "reject" | "off";

export type ThinkingLevel = "default" | "off" | "low" | "medium" | "high" | "max";

export interface SceneSkillBinding {
  skills: string[];
  max_injected?: number;
}

export interface ProfileSceneRules {
  /** 与 Rust `SceneRules` 对齐：多行文本，不是数组。 */
  rules: string;
  /** 期望输出章节（每行一个）；空串表示不强制章节。 */
  sections: string;
  thinking: ThinkingLevel;
}

export interface ProfileAgentDecl {
  label: string;
  scenes: string[];
  skills: string[];
  permission_profile?: string | null;
}

export interface ProfileRules {
  schema: string;
  profile: string;
  global: {
    writing_rules: string[];
    redline_keywords: string[];
    privacy: { id_card: PrivacyMode; phone: PrivacyMode };
    privacy_keywords: { id_card: string[]; phone: string[] };
  };
  scenes: Record<string, ProfileSceneRules>;
  skill_bindings?: Record<string, SceneSkillBinding>;
  /** 旧规则文件没有该字段。 */
  agents?: Record<string, ProfileAgentDecl>;
}

export interface ProfileRulesView {
  loaded: boolean;
  path: string;
  text: string | null;
  content_sha256: string | null;
  rules: ProfileRules | null;
  error: string | null;
  default_available: boolean;
  /** 可绑定的 Skill 清单，由后端下发（与 Rust ALLOWED_SKILLS 同源，OD-ARCH-129）。 */
  allowed_skills?: string[];
  /** 该 Profile 自带的 Skill（`profiles/<名字>/skills/`，OD-ARCH-131）。 */
  local_skills?: string[];
  /** 当前 Profile 不允许安装出厂规则包时的原因（OD-ARCH-106：只有基础标准会给出）。 */
  default_blocked_reason?: string | null;
  /** 旧单文件规则包迁移到当前 Profile 目录失败的原因（OD-ARCH-106）。
   *  与 `error` 区别：`error` 会拦住模型提交，这个只提示，不影响使用。 */
  migration_warning?: string | null;
  skill_contents?: Record<string, string>;
}

export interface ProfileRulesSaveReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  digest: string;
  note: string;
  /**
   * 保存绑定后立刻收敛运行时 skills/ 的结果（OD-ARCH-130）。
   * 只有「保存 Skill 绑定」这条回执带这个字段；普通规则保存没有。
   * 缺省或 ok=false 时，绑定已经写进 rules.json，但这几个 Skill 还没进运行时目录。
   */
  skills?: BoundSkillSync;
}

export type SensitiveDictType = "PERSON" | "BRANCH" | "ORG" | "CUSTOM";

export type BlockCategory = "political" | "porn" | "leader" | "custom";

export interface SensitiveDictEntry {
  type: SensitiveDictType;
  value: string;
  aliases?: string[];
}

export interface SensitiveBlockTerm {
  term: string;
  category: BlockCategory;
}

export interface SensitiveDictView {
  path: string;
  exists: boolean;
  schema: string;
  entries: SensitiveDictEntry[];
  blocklist: SensitiveBlockTerm[];
  bytes: number;
  /** 文件损坏时的原因；此时界面不能把它当成空词表静默覆盖。 */
  error: string | null;
}

export interface SensitiveDictSaveReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  bytes: number;
  note: string;
}

export interface BoundSkillSync {
  ok?: boolean;
  profile?: string;
  standard?: boolean;
  /** 绑定里点到的 Skill。 */
  wanted?: string[];
  /** 这次新补进运行时目录的。 */
  filled?: string[];
  /** 本来就在运行时目录、这次没动的。 */
  kept?: string[];
  /** 从停放区归位的。 */
  returned?: string[];
  /** 解绑后被移入停放区的。 */
  parked?: string[];
  /** 找不到正文来源的（仓库与内嵌副本都没有）。 */
  missing_source?: string[];
  /** 写盘失败的，逐条带原因。 */
  failed?: string[];
  note?: string;
}

export interface SkillBindingChoice {
  scene: string;
  skills: string[];
}

export interface CapabilitySkill {
  /** 目录名，也就是 rules.json 里 skill_bindings 写的标识。 */
  id: string;
  name: string;
  description: string | null;
  /** Unix 秒；null 表示读不到修改时间。 */
  modified_at: number | null;
  path: string;
  /** 本 Profile 挂在哪几个场景上（OD-ARCH-107）；空 = 只是磁盘上有。 */
  bindings: SkillBinding[];
}

export interface SkillBinding {
  scene: string;
  /** 1 起的绑定顺序。 */
  order: number;
  max_injected: number;
  /** order <= max_injected：真的会进预注入。 */
  effective: boolean;
  /** 宿主读到了 SKILL.md 正文。 */
  resolved: boolean;
}

export interface MissingSkillBinding {
  scene: string;
  skill: string;
}

export interface CapabilityPlugin {
  name: string;
  version: string | null;
  enabled: boolean;
  builtin: boolean;
  installed: boolean;
}

export interface CapabilityView {
  profile_dir: string;
  manifest_path: string;
  skills_dir: string;
  skills: CapabilitySkill[];
  plugins: CapabilityPlugin[];
  /** 当前是否基础标准（干净底座）。 */
  standard: boolean;
  /** 当前 Profile 的规则包是否加载成功。 */
  rules_loaded: boolean;
  /** 规则包损坏的原因；没有规则文件时为 null。 */
  rules_error: string | null;
  /** 规则包声明的 Profile 名。 */
  rules_profile: string | null;
  /** 会被预注入的 Skill 目录名。 */
  preinjected: string[];
  missing_bindings: MissingSkillBinding[];
  market_installed: boolean;
  market_enabled: boolean;
  market_version: string | null;
  /** 本机 AnySearch Skill 的安装状态（设置 → 技能与插件 显示与一键安装）。 */
  anysearch: AnySearchStatus;
  notes: string[];
}

export interface AnySearchStatus {
  installed: boolean;
  version: string | null;
  path: string | null;
  releases_url: string;
}

export interface AnySearchInstallReceipt {
  ok: boolean;
  version: string;
  path: string;
  note: string;
}

export interface CapabilityReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  note: string;
}

export interface ProfileDeclPayload {
  decl: ProfileDecl;
  path: string;
  /** 载入时文件内容的 SHA-256；用于判断运行期间文件是否被改动（需重启生效）。 */
  content_sha256: string;
  /** 声明原文（设置页编辑框载入用；保存前由宿主重新校验）。 */
  text: string;
}

export interface ModelEntry {
  id: string;
  name: string;
  /** 上下文窗口（token）。只写配置；端点是否真支持要另行核实。 */
  contextWindow?: number | null;
  /**
   * 用户逐模型手动声明的思考档位（OD-ARCH-181）。写进 DSH 的 reasoningEfforts：
   * 声明后档位会出现在模型选择器并可通过 selectModel 生效；声明不实会在真实
   * 调用时报错，由用户修正。未声明时沿用 Profile / 宿主已验证清单。
   */
  reasoningEfforts?: Record<string, string> | null;
}

export interface ProviderSettings {
  /** provider 标识，也是 DSH 配置里的键名，必须唯一。 */
  provider: string;
  display_name: string;
  base_url: string;
  api: string;
  /** DSH 配置里的 apiKeyEnv 引用名（非机密），每个提供商必须不同。 */
  api_key_ref: string;
  models: ModelEntry[];
  reasoning_effort?: string | null;
  /** auto 跟随模型；disabled 对支持 thinking 参数的端点显式关闭。 */
  thinking_mode?: string | null;
}

export interface DefaultRoute {
  provider: string;
  model: string;
}

export interface ModelSettings {
  schema: string;
  providers: ProviderSettings[];
  default: DefaultRoute;
  /** 可选：轻任务极速模型（拆检索词、工作记录解析、知识入库等自动走该路由）。 */
  fast_default?: DefaultRoute | null;
  /**
   * 旧版遗留字段：任务等待上限（秒）。2026-10-23 起宿主不再向引擎下发等待上限，
   * 任务只在正常完成、底座报错/断流或用户取消时结束。字段保留只为兼容旧配置，
   * 仍需原样回传，否则保存会丢掉旧值。
   */
  task_timeout_seconds?: number;
  /**
   * 旧版遗留字段：联网检索等待上限（秒）。同 task_timeout_seconds，已不再参与
   * 任何收尾判断，仅为兼容旧配置而保留。
   */
  search_task_timeout_seconds?: number;
}

export interface ModelKeyStatus {
  configured: boolean;
  source?: string | null;
  writable: boolean;
}

export interface ModelSettingsView {
  ok: boolean;
  settings: ModelSettings | null;
  error: string | null;
  config_path: string;
  overlay_path: string;
  overlay_present: boolean;
  app_root: string;
  /** 凭据引用名 → 状态。只含 configured/source/writable，永不含值。 */
  key_status: Record<string, ModelKeyStatus> | null;
  key_error: string | null;
  /** 旧版单提供商配置文件路径（仅在迁移时用到）。 */
  legacy_config_path?: string;
}

export interface ModelSettingsSaveReceipt {
  ok: boolean;
  config_path: string;
  overlay_path: string;
  key_written: boolean;
  key_error: string | null;
  engine_stopped: boolean;
  route: unknown;
  note: string;
}

export type ModelProbeClass =
  | "ok"
  | "auth"
  | "network"
  | "format"
  | "unsupported"
  | "local";

export interface DiscoveredModel {
  id: string;
  name: string;
}

export interface ModelProbeReceipt {
  ok: boolean;
  classification: ModelProbeClass;
  message: string;
  models: DiscoveredModel[];
  note: string;
  /** 这次请求用的密钥来源：沿用已保存 / 本次输入 / 未带密钥。 */
  key_source?: "stored" | "input" | "none" | string;
  /** 提供商名命中 DSH 内置目录：返回内置表，未发起真实网络请求。 */
  builtin_catalog?: boolean;
  /** 实际沿用了哪个已保存路由（未沿用时为空）。 */
  provider_route?: string | null;
  /** 表单端点与已保存路由不一致，因此没有沿用已存密钥。 */
  route_mismatch?: boolean;
}

export interface ProfileDeclOpenReceipt {
  ok: boolean;
  opened: string;
  note: string;
}

export interface ProfileDeclSaveReceipt {
  ok: boolean;
  path: string;
  backup: string | null;
  digest: string;
  note: string;
}

export interface ProfileDeclStarter {
  ok: boolean;
  profile: string;
  standard: boolean;
  has_existing: boolean;
  text: string;
  note: string;
}

export interface ProfileChoiceOption {
  /** 目录名，也是 DSH 的 profile 名。 */
  name: string;
  /** 界面显示名（优先取 package.json 的 name）。 */
  label: string;
  /** 是否当前通道的默认 Profile（「标准模式」）。 */
  standard: boolean;
}

export interface ProfileChoiceView {
  ok: boolean;
  channel: string;
  standard: string;
  /** 用户上次保存的选择；null = 标准模式。 */
  saved: string | null;
  /** 保存值是否在白名单之外（OD-ARCH-082 S6：不在白名单时本次回落默认）。 */
  saved_out_of_whitelist?: boolean;
  /** 本次启动实际生效的 Profile。 */
  effective: string;
  options: ProfileChoiceOption[];
  /** 用户自建 Profile（OD-ARCH-109 补充）；只显示这里登记的，不露历史遗留目录。 */
  custom?: ProfileCustomEntry[];
  /** 引擎配置读不出来时的原因；此时 effective 是推算值。 */
  warning: string | null;
  note: string;
}

export interface ProfileCustomEntry {
  name: string;
  label: string;
  /** `standard`（从基础标准起手）或 `copy:<源 Profile>`。 */
  origin: string;
  created_at: number;
}

export interface ProfileCreateReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  directory: string;
  files: string[];
  note: string;
}

export interface ProfileRemoveReceipt {
  ok: boolean;
  name: string;
  trashed_dsh: string | null;
  trashed_app: string | null;
  note: string;
}

export interface ProfileRenameReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  previous_label: string;
  /** 是否同时改了场景声明里的 display_name。 */
  decl_updated: boolean;
  /** 声明改写前的备份文件；没改声明时为 null。 */
  backup: string | null;
  note: string;
}

export interface ProfileTrashEntry {
  /** 回收目录名，恢复时原样传回。 */
  id: string;
  name: string;
  label: string;
  origin: string;
  /** 移除时间（Unix 秒）；旧版本留下的条目可能为 0。 */
  trashed_at: number;
  has_dsh: boolean;
  has_app: boolean;
  /** 是否有元数据；没有时只能按目录名恢复名字与登记。 */
  has_meta: boolean;
  note: string;
}

export interface ProfileTrashRestoreReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  directory: string;
  note: string;
}

export interface ProfileExportReceipt {
  ok: boolean;
  profile: string;
  label: string;
  /** 迁移包落点的绝对路径。 */
  path: string;
  bytes: number;
  /** 包内成员，形如 `dsh/package.json`、`app/decl.yml`。 */
  files: string[];
  plugins: string[];
  note: string;
}

export interface ProfileImportReceipt {
  ok: boolean;
  profile: ProfileCustomEntry;
  directory: string;
  files: string[];
  /** 包内声明的插件：导入后由「缺件提示 + 自动补装」按清单安装。 */
  plugins: string[];
  /** 导入时改了名字的情况下，包里原本写的名字。 */
  original_name: string | null;
  note: string;
}

export interface ProfileBundleListing {
  file: string;
  path: string;
  profile: string;
  label: string;
  exported_at: number;
  bytes: number;
}

export interface ProfileChoiceReceipt {
  ok: boolean;
  saved: string | null;
  effective_next_start: string;
  /** 切换后实际生效的 Profile 名（OD-ARCH-110）。 */
  effective?: string;
  /** 旧引擎是否已确认停止；false 表示宿主仍会拒绝新的引擎调用。 */
  engine_stopped?: boolean;
  note: string;
  /** 切换时按出厂清单补齐的资产明细（OD-ARCH-109）；null = 没有装配（标准模式）。 */
  assembly?: ProfileAssetsView | null;
  /** 本次真正写入/更新的条目数（含被改动过而未覆盖的漂移项）。 */
  assembled_changes?: number;
  /**
   * 切换后仍未就绪的插件（OD-ARCH-114）：配置与 Skill 已写入，但这些包没装上。
   * 基础标准恒为空数组；界面据此在切换回执里给出安装入口。
   */
  plugins_missing?: ProfileMissingPlugin[];
  /**
   * 已在后台启动自动补齐缺失插件（OD-ARCH-121）。
   *
   * 为 true 时切换本身已经生效，安装结果稍后由 `omni://profile-plugins` 事件回报；
   * 基础标准、开关关闭或本来就不缺插件时恒为 false。
   */
  plugins_auto_installing?: boolean;
}

export interface ProfileAssemblyPrefs {
  ok: boolean;
  auto_install_plugins: boolean;
  /** 设置文件绝对路径，设置页展示用；写入接口不回传。 */
  settings_path?: string;
  note?: string;
}

export interface ProfilePluginsAutofillEvent {
  ok: boolean;
  profile: string;
  attempted: string[];
  results: ProfilePluginInstallReceipt[];
  still_missing: ProfilePluginProbe[];
  note: string;
  automatic: boolean;
  error: string | null;
}

export interface ProfileDeclSavedEvent {
  /** 保存到哪个 Profile（防止切换后收到过期事件）。 */
  profile: string;
  path: string;
  digest: string;
}

export interface ProfileMissingPlugin {
  package: string;
  status: ProfileAssetStatus;
  detail: string;
}

export interface ProfilePluginProbe {
  package: string;
  expected_version: string | null;
  actual_version: string | null;
  path: string;
  status: string;
  detail: string;
}

export interface ProfilePluginsEnsureReceipt {
  ok: boolean;
  profile: string;
  /** 安装前判定为缺失/版本不符的包名。 */
  attempted: string[];
  /** 逐项安装回执，顺序与 attempted 一致；单个失败不影响其余。 */
  results: ProfilePluginInstallReceipt[];
  /** 安装后重新探测仍不 ready 的包。 */
  still_missing: ProfilePluginProbe[];
  note: string;
}

export type ProfileAssetStatus =
  | "ready"
  | "stale"
  | "created"
  | "updated"
  | "unchanged"
  | "drift"
  | "missing"
  | "missing_source"
  | "version_mismatch";

export type ProfileAssetKind = "config" | "patch" | "decl" | "rules" | "skill" | "plugin";

export interface ProfileAssetItem {
  key: string;
  kind: ProfileAssetKind;
  label: string;
  path: string;
  status: ProfileAssetStatus;
  detail: string;
}

export interface ParkedSkillView {
  name: string;
  path: string;
  entries: number;
}

export interface ProfileAssetsView {
  profile: string;
  label: string;
  /** 这个 Profile 做什么的（副标题）；自定义 Profile 为 null。 */
  summary_note: string | null;
  /** 基础标准：不装配任何资产。 */
  standard: boolean;
  items: ProfileAssetItem[];
  notes: string[];
  /** 仓库根不可用时的提示（Skill 无法补齐）。 */
  repo_missing: string | null;
}

export interface ProfileAssetsRepairReceipt {
  ok: boolean;
  profile: string;
  /** 基础标准：仍然零写入。 */
  standard: boolean;
  /** 本次真正补写 / 更新的条目数。 */
  changed: number;
  /** 修复后仍未就位的条目数（插件需单独安装）。 */
  remaining: number;
  report: ProfileAssetsView;
  note: string;
}

export interface ProfilePluginInstallReceipt {
  ok: boolean;
  package: string;
  profile: string;
  command: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  note: string;
}

export interface ProfilePluginAddReceipt {
  ok: boolean;
  profile: string;
  /** 归一后的包根，可能带版本号后缀。 */
  package: string;
  /** 加之前登记表里就已经有这一项。 */
  already_registered: boolean;
  /** 本次真的跑了安装命令。 */
  installed: boolean;
  /** 安装后的探测状态；装不上时为 null 或非 ready 值。 */
  status: string | null;
  detail: string;
  note: string;
}

export interface EnvironmentDependency {
  name: "node" | "python" | "assets" | "requests" | "python-docx" | "pypdf";
  ok: boolean;
  found: boolean;
  path: string | null;
  version: string | null;
  requirement: string;
  hint: string;
  download: string;
}

export interface EnvironmentReport {
  ok: boolean;
  node: EnvironmentDependency;
  python: EnvironmentDependency;
  /** anysearch 联网检索依赖的 Python 模块；缺失时 ok 为 false，由检查页提示。 */
  python_modules: EnvironmentDependency;
  /** 增量写作/PDF 能力；缺失只提示，不影响整体 ok（OD-DOCX-148d）。 */
  python_docx: EnvironmentDependency;
  python_pypdf: EnvironmentDependency;
  /** 安装完整性：engine/ 与 runtime/ 是否随包就位（OD-ARCH-135）。 */
  assets: EnvironmentDependency;
}
