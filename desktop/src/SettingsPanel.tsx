// 设置（OD-ARCH-061 S2）：唯一设置入口，按功能分页：
// 模型与端点 / 对话分类 / 成果与文档库 / 权限 / 引擎诊断 / 关于（高级）。
//
// 只负责展示与调用宿主命令；路径校验、协议校验、凭据写入、原子落盘都在 Rust 侧完成。
// 这里不拼接 shell、不读写文件，也不推断“设置已生效”——一律以宿主返回为准。
// 密钥是单向输入：保存后立刻清空输入框，界面只显示“已配置 / 来源”。

import { useCallback, useEffect, useState } from "react";
import {
  host,
  invalidateEngineFactsCache,
  onProfilePlugins,
  scheduler as schedulerApi,
  shell,
} from "./api";
import { ModelPage } from "./settings/model";
import { WorkspacePage } from "./settings/workspace";
import { SyncPage } from "./settings/sync";
import { SchedulePage } from "./settings/schedule";
import { SecurityPage } from "./settings/security";
import { ProfilePage } from "./settings/profile";
import { DiagnosticsPage } from "./settings/diagnostics";
import { AboutPage } from "./settings/AboutPage";
import { refreshThreadCategories } from "./threadCategories";

import type {
  AdmissionFacts,
  AvailabilityConfig,
  CapabilityView,
  CategoryInitReceipt,
  DiagnosticsMetadata,
  KnowledgeVaultRootStatus,
  KnowledgeVaultScan,
  LibraryRootInfo,
  RecentEventListing,
  IntegrityReport,
  CleanupPreview,
  CleanupReport,
  MigrationPreview,
  MigrationReport,
  WorkingRootInfo,
  LocalRootInfo,
  ModelEntry,
  ModelPermissions,
  ModelProbeReceipt,
  ModelRouteListing,
  ModelSettings,
  ModelSettingsView,
  ProviderSettings,
  ProfileChoiceView,
  ProfileAssetsView,
  ParkedSkillView,
  ProfileTrashEntry,
  ProfileBundleListing,
  ProfileAssetsRepairReceipt,
  ProfilePluginInstallReceipt,
  ProfilePluginAddReceipt,
  ProfileCustomEntry,
  ProfileDeclPayload,
  ProfileRulesView,
  SensitiveBlockTerm,
  SensitiveDictEntry,
  SensitiveDictView,
  SchedulerConfig,
  SchedulerSnapshot,
  ThreadCategoryView,
} from "./types";
import {
  type SettingsTab,
  SETTINGS_NAV_GROUPS,
  SETTINGS_TABS,
  CATEGORY_LABEL,
  type SensitiveEntryDraft,
  probeGuidance,
  declaredEffortsFromRoutes,
  withProviderEffort,
  PROMPT_BUCKET_LABEL,
  INJECTED_LABEL,
  sceneLabel,
  type BindingScene,
  BINDING_SCENES,
  MAX_BINDINGS_PER_SCENE,
  blankSettings,
  blankProvider,
} from "./settings/settingsShared";

export default function SettingsPanel({ profileEpoch = 0 }: { profileEpoch?: number }) {
  // —— 分页（OD-ARCH-061 S2）：唯一设置入口，一页一件事 ——
  const [tab, setTab] = useState<SettingsTab>("model");

  // —— 成果目录 ——
  const [info, setInfo] = useState<LocalRootInfo | null>(null);
  // OD-HAR-221/222：交接事件与引用体检（只读，按需刷新）。
  const [eventsView, setEventsView] = useState<RecentEventListing | null>(null);
  const [integrityView, setIntegrityView] = useState<IntegrityReport | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // —— 库根（OD-ARCH-086）——
  const [libraryInfo, setLibraryInfo] = useState<LibraryRootInfo | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [libraryInput, setLibraryInput] = useState("");
  const [libraryBusy, setLibraryBusy] = useState(false);
  const [libraryMessage, setLibraryMessage] = useState<string | null>(null);
  const [librarySaveError, setLibrarySaveError] = useState<string | null>(null);

  // —— 工作记录根（OD-WR-315）：记录、任务与回收目录的共同根 ——
  const [workingInfo, setWorkingInfo] = useState<WorkingRootInfo | null>(null);
  const [workingError, setWorkingError] = useState<string | null>(null);
  const [workingInput, setWorkingInput] = useState("");
  const [workingBusy, setWorkingBusy] = useState(false);
  const [workingMessage, setWorkingMessage] = useState<string | null>(null);
  const [workingSaveError, setWorkingSaveError] = useState<string | null>(null);

  // —— 存量周文件迁移（OD-WR-309）：用户先预览、勾选确认后才移动 ——
  const [migrationPreview, setMigrationPreview] = useState<MigrationPreview | null>(null);
  const [migrationReport, setMigrationReport] = useState<MigrationReport | null>(null);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationConfirmed, setMigrationConfirmed] = useState(false);

  // —— 临时层清理（OD-WR-313）：先预览，再勾选确认 ——
  const [cleanupPreview, setCleanupPreview] = useState<CleanupPreview | null>(null);
  const [cleanupReport, setCleanupReport] = useState<CleanupReport | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupConfirmed, setCleanupConfirmed] = useState(false);

  // —— 工作时间配置（OD-QS-406）：草稿编辑，显式保存后才写盘 ——
  const [availabilityDraft, setAvailabilityDraft] = useState<AvailabilityConfig | null>(null);
  const [availabilityBusy, setAvailabilityBusy] = useState(false);
  const [availabilityNote, setAvailabilityNote] = useState<string | null>(null);
  const [availabilityError, setAvailabilityError] = useState<string | null>(null);

  // —— 知识库根（OD-KB-001 P1）：只读，独立于库根 ——
  const [vaultStatus, setVaultStatus] = useState<KnowledgeVaultRootStatus | null>(null);
  const [vaultScan, setVaultScan] = useState<KnowledgeVaultScan | null>(null);
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultMessage, setVaultMessage] = useState<string | null>(null);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const vaultSkipped = vaultScan
    ? vaultScan.stats.skipped_hidden +
      vaultScan.stats.skipped_excluded +
      vaultScan.stats.skipped_symlink +
      vaultScan.stats.skipped_non_file +
      vaultScan.stats.skipped_depth
    : 0;
  // WebKit 不把状态行的纯文本节点暴露给无障碍树；扫描摘要同时写进状态组的
  // aria-label，窗口级验收才能读到实测统计，而不是只看截图。
  const vaultAria = `知识库状态：${
    vaultStatus?.configured
      ? `已选择 ${vaultStatus.root ?? "不可用"}；${
          vaultStatus.error ? `校验失败 ${vaultStatus.error}` : "目录可用"
        }`
      : "未设置"
  }；${
    vaultScan
      ? `扫描结果 ${vaultScan.stats.files} 个文件（笔记 ${vaultScan.stats.notes}、附件 ${vaultScan.stats.attachments}），跳过 ${vaultSkipped} 项，错误 ${vaultScan.stats.errors} 项`
      : "尚未扫描"
  }`;

  // —— 端点事实 / 权限 ——
  const [facts, setFacts] = useState<AdmissionFacts | null>(null);
  const [factsError, setFactsError] = useState<string | null>(null);
  const [factsLoading, setFactsLoading] = useState(false);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [permissionNote, setPermissionNote] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);

  // —— 模型配置（S1）——
  const [view, setView] = useState<ModelSettingsView | null>(null);
  const [form, setForm] = useState<ModelSettings>(blankSettings);
  /** 当前正在编辑的提供商在 form.providers 里的下标；-1 表示还没选。 */
  const [editing, setEditing] = useState(-1);
  const [apiKey, setApiKey] = useState("");
  const [modelBusy, setModelBusy] = useState(false);
  const [modelNote, setModelNote] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  // 连接测试（OD-ARCH-054 S1/S2）：结果只说明这一次请求，不代表已保存。
  const [probe, setProbe] = useState<ModelProbeReceipt | null>(null);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  // —— 场景声明（S3）——
  const [decl, setDecl] = useState<ProfileDeclPayload | null>(null);
  const [declText, setDeclText] = useState("");
  const [declBusy, setDeclBusy] = useState(false);
  const [declNote, setDeclNote] = useState<string | null>(null);
  const [declError, setDeclError] = useState<string | null>(null);
  /**
   * 当前是否基础标准（OD-ARCH-123）。
   *
   * 基础标准是干净底座：声明可以看、可以取模板，但保存会被宿主拒绝。
   * 这里提前把按钮禁用并把原因写在旁边，避免用户点下去才吃一个错误。
   */
  const [declStandard, setDeclStandard] = useState<boolean | null>(null);

  // —— Profile 规则资产（OD-ARCH-068 S4）——
  // 平台代码不内置行业规则：这里只是规则文件的编辑面。保存后下一轮提交即生效。
  const [rules, setRules] = useState<ProfileRulesView | null>(null);
  const [rulesText, setRulesText] = useState("");
  const [rulesBusy, setRulesBusy] = useState(false);
  const [rulesNote, setRulesNote] = useState<string | null>(null);
  const [rulesError, setRulesError] = useState<string | null>(null);
  // 出站敏感词典（OD-MASK-160e）：应用级文件，不随 Profile 切换。
  const [sensitiveDict, setSensitiveDict] = useState<SensitiveDictView | null>(null);
  const [dictEntries, setDictEntries] = useState<SensitiveEntryDraft[]>([]);
  const [dictBlocklist, setDictBlocklist] = useState<SensitiveBlockTerm[]>([]);
  const [dictBusy, setDictBusy] = useState(false);
  const [dictNote, setDictNote] = useState<string | null>(null);
  const [dictError, setDictError] = useState<string | null>(null);
  /**
   * 场景 → Skill 绑定的界面草稿（OD-ARCH-129）。
   *
   * 点勾选片只改这里，点「保存绑定」才提交：一次提交走一遍校验与备份，
   * 不会因为连点几下面在磁盘上留下几份备份。
   */
  const [bindingDraft, setBindingDraft] = useState<Record<string, string[]>>({});
  const [bindingBusy, setBindingBusy] = useState(false);
  const [bindingNote, setBindingNote] = useState<string | null>(null);
  const [bindingError, setBindingError] = useState<string | null>(null);
  // Profile 自带 Skill 源（OD-ARCH-131）：填名字 → 生成模板 → 勾选绑定时就能选到它。
  const [skillSourceName, setSkillSourceName] = useState("");
  const [skillSourceBusy, setSkillSourceBusy] = useState(false);

  // —— 能力管理（OD-ARCH-072）：Skill 只读展示 + 插件（bundle）启停 ——
  // 只在打开这一页时读一次；启停写的是隔离实例的 profile，重启后生效。
  const [caps, setCaps] = useState<CapabilityView | null>(null);
  const [capsBusy, setCapsBusy] = useState(false);
  const [capsNote, setCapsNote] = useState<string | null>(null);
  const [capsError, setCapsError] = useState<string | null>(null);

  // —— 配置解释（OD-ARCH-173 阶段 5）：只读元数据；按需读取，不随启动加载 ——
  const [diagMeta, setDiagMeta] = useState<DiagnosticsMetadata | null>(null);
  const [diagRoutes, setDiagRoutes] = useState<ModelRouteListing | null>(null);
  const [diagMetaBusy, setDiagMetaBusy] = useState(false);
  const [diagMetaError, setDiagMetaError] = useState<string | null>(null);

  // —— Profile 资产（OD-ARCH-109）：切换即装配，这里只看结果、按需装插件 ——
  const [assets, setAssets] = useState<ProfileAssetsView | null>(null);
  const [assetsBusy, setAssetsBusy] = useState(false);
  const [assetsError, setAssetsError] = useState<string | null>(null);
  const [assetsNote, setAssetsNote] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [installReceipts, setInstallReceipts] = useState<
    Record<string, ProfilePluginInstallReceipt>
  >({});
  // 声明插件（OD-ARCH-128）：自建 Profile 从零配齐的最后一项，装成功才登记。
  const [pluginDraft, setPluginDraft] = useState("");
  const [pluginAdding, setPluginAdding] = useState(false);
  const [pluginAddReceipt, setPluginAddReceipt] =
    useState<ProfilePluginAddReceipt | null>(null);
  // 被拒的理由要贴在这一行里：放到页面顶部的 alert 会被滚动位置藏掉。
  const [pluginAddError, setPluginAddError] = useState<string | null>(null);
  // 就地修复（OD-ARCH-113）：只在用户点按钮时写盘。
  const [repairing, setRepairing] = useState(false);
  const [repairReceipt, setRepairReceipt] =
    useState<ProfileAssetsRepairReceipt | null>(null);
  // 自建 Profile 的登记（用于移除入口）；来自同一个 profile_choice_view。
  const [customProfiles, setCustomProfiles] = useState<ProfileCustomEntry[]>([]);
  const [removingProfile, setRemovingProfile] = useState<string | null>(null);
  const [removeReceipt, setRemoveReceipt] = useState<string | null>(null);
  // 行内改名（OD-ARCH-126）：只改显示名，目录名与绑定不动。
  const [renamingProfile, setRenamingProfile] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameReceipt, setRenameReceipt] = useState<string | null>(null);
  // 回收站（OD-ARCH-125）：移除是移入 .trash，这里提供软件内的恢复入口。
  const [trash, setTrash] = useState<ProfileTrashEntry[]>([]);
  const [restoringTrash, setRestoringTrash] = useState<string | null>(null);
  const [restoreReceipt, setRestoreReceipt] = useState<string | null>(null);
  // 迁移（OD-ARCH-127）：导出成单文件包、从包导入。同名冲突时就地改名再导。
  const [exportingProfile, setExportingProfile] = useState<string | null>(null);
  const [bundles, setBundles] = useState<ProfileBundleListing[]>([]);
  const [migrateReceipt, setMigrateReceipt] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  // 冲突时暂存待导入的包路径，用户改名后复用。
  const [importConflict, setImportConflict] = useState<{
    path: string;
    note: string;
  } | null>(null);
  const [importNameDraft, setImportNameDraft] = useState("");
  // 停放区（OD-ARCH-117）：切走时不属于目标 Profile 的 Skill 移到这里，切回自动归位。
  const [parked, setParked] = useState<ParkedSkillView[]>([]);
  // 切换时自动补齐缺失插件（OD-ARCH-121）。默认开启；只有这里和设置文件两处状态。
  const [autoInstall, setAutoInstall] = useState<boolean | null>(null);
  const [autoInstallBusy, setAutoInstallBusy] = useState(false);

  // —— 对话分类管理（OD-ARCH-062 S1）——
  // 每行一份草稿：只有点“保存这一行”才写盘，避免输入过程中反复落盘。
  const [categories, setCategories] = useState<ThreadCategoryView[] | null>(null);
  const [catDrafts, setCatDrafts] = useState<
    Record<string, { label: string; folder: string; vault: string }>
  >({});
  const [catBusy, setCatBusy] = useState(false);
  const [catNote, setCatNote] = useState<string | null>(null);
  const [catError, setCatError] = useState<string | null>(null);
  const [catInit, setCatInit] = useState<CategoryInitReceipt | null>(null);
  const [newCatLabel, setNewCatLabel] = useState("");
  const [newCatFolder, setNewCatFolder] = useState("");

  // —— 定时与提醒 ——
  const [sched, setSched] = useState<SchedulerSnapshot | null>(null);
  const [schedError, setSchedError] = useState<string | null>(null);
  const [schedBusy, setSchedBusy] = useState(false);
  const [schedNote, setSchedNote] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState(0);

  // —— 当前运行通道（OD-ARCH-075，只读）——
  // 通道由启动参数 OMNIDESK_ENGINE_CHANNEL 决定，界面不提供切换。
  const [channelView, setChannelView] = useState<ProfileChoiceView | null>(null);
  const [channelError, setChannelError] = useState<string | null>(null);

  const refreshAdmission = useCallback(async () => {
    setFactsLoading(true);
    try {
      const r = await host.admissionStatus();
      if (r.facts) setFacts(r.facts);
      setBlocked(r.blocked ? (r.block_reason ?? "原因未提供") : null);
      setFactsError(
        r.ok ? null : r.error?.message ?? r.error?.engine_error_code ?? "无法读取端点信息",
      );
    } catch (e) {
      setFactsError(String(e));
    } finally {
      setFactsLoading(false);
    }
  }, []);

  const refreshModel = useCallback(async () => {
    try {
      const r = await shell.modelSettingsLoad();
      setView(r);
      if (r.settings) {
        setForm({
          ...r.settings,
          providers: r.settings.providers.map((p) => ({ ...p, reasoning_effort: p.reasoning_effort ?? "default" })),
        });
        setEditing((prev) => (prev >= 0 && prev < r.settings!.providers.length ? prev : 0));
      } else {
        setForm(blankSettings());
        setEditing(-1);
      }
      setModelError(r.ok ? null : r.error ?? "读取模型配置失败");
    } catch (e) {
      setView(null);
      setModelError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const refreshDecl = useCallback(async () => {
    try {
      // 同时读一次 Profile 选择（只读、很轻）：基础标准下保存会被宿主拒绝，
      // 按钮要提前禁用并给出原因（OD-ARCH-123）。
      const [r, choice] = await Promise.all([shell.profileDecl(), shell.profileChoiceView()]);
      setDecl(r);
      // null = 当前 Profile 没有场景声明（基础标准）。这是正常状态，不是读取失败。
      setDeclText(r ? r.text : "");
      setDeclStandard(choice.standard === choice.effective);
      setDeclError(null);
    } catch (e) {
      setDecl(null);
      setDeclStandard(null);
      setDeclError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /**
   * 切换 Profile（OD-ARCH-110）后，各分页缓存的是旧 Profile 的资产与能力清单。
   *
   * 这里只清缓存、不写盘：清掉后用户再打开对应分页会重新读一遍真实的磁盘状态
   * （分类 / 能力 / 资产 / 规则都靠自身分页的「打开才读」effect 兜底）。
   *
   * 场景声明是例外，必须当场重读（OD-ARCH-123 审查追加）：它没有分页级兜底，
   * 而是与页面同生在「对话分类」页渲染。用户停在这一页切换 Profile 时，
   * 只清缓存会让这一页一直显示「当前 Profile 没有场景声明」，
   * 而磁盘上刚被装配写好了 decl.yml——界面于是在说假话。
   */
  useEffect(() => {
    if (profileEpoch === 0) return;
    // 分类表随 Profile 走（OD-ARCH-116）：不清掉的话，切回基础标准后这里
    // 仍显示上一个 Profile 的业务分类，点进分类页也不会重读。
    setCategories(null);
    setCatDrafts({});
    setCatError(null);
    setCaps(null);
    setAssets(null);
    setDecl(null);
    setDeclStandard(null);
    setDeclText("");
    setDeclError(null);
    setDeclNote(null);
    setRules(null);
    setChannelView(null);
    setInstallReceipts({});
    setRepairReceipt(null);
    setParked([]);
    setAssetsError(null);
    setCapsError(null);
    void refreshDecl();
  }, [profileEpoch, refreshDecl]);

  /**
   * 读取规则资产（只读）。
   *
   * 三种状态必须分开显示：已加载 / 文件不存在（纯净底座）/ 文件损坏（提交会被拒绝）。
   */
  const refreshRules = useCallback(async () => {
    try {
      const r = await shell.profileRules();
      setRules(r);
      setRulesText(r.text ?? "");
      setRulesError(r.error);
      setBindingDraft(
        Object.fromEntries(
          Object.entries(r.rules?.skill_bindings ?? {}).map(([key, b]) => [
            key,
            [...(b.skills ?? [])],
          ]),
        ),
      );
      setBindingNote(null);
      setBindingError(null);
      if (!r.text && r.loaded === false && !r.error) {
        setRulesNote("当前没有规则文件（纯净底座：零关键词、零铁律）。可点「恢复默认规则包」安装一套。");
      }
    } catch (e) {
      setRules(null);
      setRulesError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** 读取敏感词典；文件不存在时宿主返回空模板，保存时按模板创建。 */
  const refreshSensitiveDict = useCallback(async () => {
    try {
      const view = await shell.sensitiveDictGet();
      setSensitiveDict(view);
      setDictEntries(
        view.entries.map((entry) => ({
          type: entry.type,
          value: entry.value,
          aliases: (entry.aliases ?? []).join(", "),
        })),
      );
      setDictBlocklist(view.blocklist.map((term) => ({ ...term })));
      setDictError(view.error);
      setDictNote(
        view.exists ? null : "当前还没有词典文件；点「保存词典」会按出厂空模板创建。",
      );
    } catch (e) {
      setSensitiveDict(null);
      setDictError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** 读取能力清单（只读）。失败不清空上一份结果，但必须显式报错。 */
  const refreshCaps = useCallback(async () => {
    try {
      const view = await shell.capabilities();
      setCaps(view);
      setCapsError(null);
    } catch (e) {
      setCapsError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** 配置解释：宿主只返回元数据；模型候选与能力清单并行读取，失败不阻塞本页。 */
  const refreshDiagMeta = useCallback(async () => {
    setDiagMetaBusy(true);
    try {
      const meta = await shell.diagnosticsMetadata();
      setDiagMeta(meta);
      setDiagMetaError(null);
      const [routes, capsView] = await Promise.allSettled([
        shell.listModelRoutes(),
        shell.capabilities(),
      ]);
      if (routes.status === "fulfilled") setDiagRoutes(routes.value);
      if (capsView.status === "fulfilled") setCaps(capsView.value);
    } catch (e) {
      setDiagMetaError(e instanceof Error ? e.message : String(e));
    } finally {
      setDiagMetaBusy(false);
    }
  }, []);

  /** 读取 Profile 资产清单（只读巡检，不写盘）。 */
  const refreshAssets = useCallback(async () => {
    setAssetsBusy(true);
    try {
      const [view, choice, parkedList, trashList, bundleList] = await Promise.all([
        shell.profileAssetsView(),
        shell.profileChoiceView(),
        shell.profileAssetsParked(),
        shell.profileTrashList(),
        shell.profileExportList(),
      ]);
      setAssets(view);
      setCustomProfiles(choice.custom ?? []);
      setParked(parkedList);
      setTrash(trashList);
      setBundles(bundleList);
      setAssetsError(null);
    } catch (e) {
      setAssetsError(e instanceof Error ? e.message : String(e));
    } finally {
      setAssetsBusy(false);
    }
  }, []);

  /** 移除一个自建 Profile：后端会移入 .trash，当前在用的会被拒绝。 */
  const removeProfile = useCallback(
    async (name: string) => {
      setRemovingProfile(name);
      setRemoveReceipt(null);
      setRestoreReceipt(null);
      try {
        const r = await shell.profileRemove(name);
        setRemoveReceipt(r.note);
        await refreshAssets();
      } catch (e) {
        setAssetsError(e instanceof Error ? e.message : String(e));
      } finally {
        setRemovingProfile(null);
      }
    },
    [refreshAssets],
  );

  /** 开始行内改显示名：输入框里的初值是当前显示名。 */
  const startRename = useCallback((entry: ProfileCustomEntry) => {
    setRenamingProfile(entry.name);
    setRenameDraft(entry.label);
    setRenameReceipt(null);
    setRemoveReceipt(null);
  }, []);

  const cancelRename = useCallback(() => {
    setRenamingProfile(null);
    setRenameDraft("");
  }, []);

  /** 保存显示名：后端只改登记表 label 与声明 display_name，目录名不动。 */
  const saveRename = useCallback(
    async (name: string) => {
      if (renameBusy) return;
      setRenameBusy(true);
      setRenameReceipt(null);
      try {
        const r = await shell.profileRename(name, renameDraft);
        setRenameReceipt(r.note);
        setRenamingProfile(null);
        setRenameDraft("");
        await refreshAssets();
      } catch (e) {
        setAssetsError(e instanceof Error ? e.message : String(e));
      } finally {
        setRenameBusy(false);
      }
    },
    [refreshAssets, renameBusy, renameDraft],
  );

  /** 从回收站恢复一个 Profile：后端做两次改名加登记写回，同名已存在会拒绝。 */
  const restoreFromTrash = useCallback(
    async (id: string) => {
      setRestoringTrash(id);
      setRestoreReceipt(null);
      setRemoveReceipt(null);
      try {
        const r = await shell.profileTrashRestore(id);
        setRestoreReceipt(r.note);
        await refreshAssets();
      } catch (e) {
        setAssetsError(e instanceof Error ? e.message : String(e));
      } finally {
        setRestoringTrash(null);
      }
    },
    [refreshAssets],
  );

  /** 导出成单文件迁移包：只含配置与声明，不含插件本体。 */
  const exportProfile = useCallback(async (entry: ProfileCustomEntry) => {
    setExportingProfile(entry.name);
    setMigrateReceipt(null);
    try {
      const r = await shell.profileExport(entry.name, null);
      setMigrateReceipt(
        "已导出「" +
          r.label +
          "」共 " +
          r.files.length +
          " 个配置文件：" +
          r.path +
          "。可在下面这个区块里换台机器导入。",
      );
      await refreshAssets();
    } catch (e) {
      setAssetsError(e instanceof Error ? e.message : String(e));
    } finally {
      setExportingProfile(null);
    }
  }, [refreshAssets]);

  /** 选一个迁移包导入；同名冲突时退回改名字段，让用户换一个标识。 */
  const importProfile = useCallback(
    async (path: string, renameTo: string | null) => {
      setImportBusy(true);
      setMigrateReceipt(null);
      try {
        const r = await shell.profileImport(path, renameTo, null);
        setImportConflict(null);
        setImportNameDraft("");
        setMigrateReceipt(
          "已导入「" +
            r.profile.label +
            "」。" +
            (r.plugins.length
              ? "这套工作台声明了 " + r.plugins.length + " 个插件，切过去时缺的会自动补装。"
              : "这套工作台没有声明插件。"),
        );
        await refreshAssets();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // 同名 / 目录已存在：给出就地改名入口，而不是让用户去改包。
        if (/已经在自定义 Profile 清单里|已经有同名目录|是出厂 Profile 名/.test(msg)) {
          const taken = /「([^」]+)」/.exec(msg)?.[1] ?? "";
          setImportConflict({ path, note: msg });
          setImportNameDraft(taken ? taken + "-2" : "");
        } else {
          setAssetsError(msg);
        }
      } finally {
        setImportBusy(false);
      }
    },
    [refreshAssets],
  );

  const pickImportFile = useCallback(async () => {
    setMigrateReceipt(null);
    try {
      const [picked] = await host.pickFiles({
        multiple: false,
        filters: [{ name: "OmniDesk Profile 包", extensions: ["json"] }],
        title: "选择要导入的 Profile 包",
      });
      if (!picked) return;
      await importProfile(picked, null);
    } catch (e) {
      setAssetsError(e instanceof Error ? e.message : String(e));
    }
  }, [importProfile]);

  /** 安装一个缺失插件：走 DSH 官方插件通道，结果如实展示。 */
  const installPlugin = useCallback(
    async (profile: string, pkg: string) => {
      setInstalling(pkg);
      setAssetsNote(null);
      try {
        const receipt = await shell.profilePluginInstall(profile, pkg);
        setInstallReceipts((prev) => ({ ...prev, [pkg]: receipt }));
        await refreshAssets();
      } catch (e) {
        setAssetsError(e instanceof Error ? e.message : String(e));
      } finally {
        setInstalling(null);
      }
    },
    [refreshAssets],
  );

  /** 就地修复资产：补齐缺失 / 恢复被改过的文件（会写盘，先备份）。 */
  const repairAssets = useCallback(async () => {
    if (!assets) return;
    setRepairing(true);
    setAssetsNote(null);
    setAssetsError(null);
    try {
      const receipt = await shell.profileAssetsRepair(assets.profile);
      setRepairReceipt(receipt);
      setAssets(receipt.report);
      setAssetsNote(receipt.note);
    } catch (e) {
      setAssetsError(e instanceof Error ? e.message : String(e));
    } finally {
      setRepairing(false);
    }
  }, [assets]);

  /**
   * 缺的插件挨个装（会联网）：一次点击跑完，逐个回执，失败不中断其余。
   *
   * 开启「切换时自动补齐」后，这是装失败后的手动重试入口，不是唯一路径。
   */
  const installMissingPlugins = useCallback(async () => {
    if (!assets) return;
    setInstalling("batch");
    setAssetsError(null);
    try {
      // 一次调用补齐（OD-ARCH-114）：后端只装缺的，单个失败不中断其余。
      const r = await shell.profilePluginsEnsure(assets.profile);
      const next: Record<string, ProfilePluginInstallReceipt> = {};
      for (const receipt of r.results) next[receipt.package] = receipt;
      setInstallReceipts((prev) => ({ ...prev, ...next }));
      if (r.attempted.length === 0) {
        setAssetsNote("没有缺失的插件，无需安装。");
      } else if (r.ok) {
        setAssetsNote(`已装齐 ${r.attempted.length} 个插件，回执见每一项。`);
      } else {
        setAssetsNote(
          `已尝试 ${r.attempted.length} 个，仍有 ${r.still_missing.length} 个没就绪，回执见每一项。`,
        );
      }
    } catch (e) {
      setAssetsError(e instanceof Error ? e.message : String(e));
    }
    setInstalling(null);
    await refreshAssets();
  }, [assets, refreshAssets]);

  /** 本地没装到的插件数：只在有资产清单且非基础标准时才有意义。 */
  const missingPluginCount =
    assets && !assets.standard
      ? assets.items.filter((i) => i.kind === "plugin" && i.status !== "ready").length
      : 0;

  /** 当前资产页看的是不是「自建 Profile」：只有这类才允许声明插件。 */
  const isCustomAssetProfile = Boolean(
    assets &&
      !assets.standard &&
      customProfiles.some((p) => p.name === assets.profile),
  );

  /**
   * 给自建 Profile 声明一个插件（OD-ARCH-128）。
   *
   * 宿主先探测：本地已就绪就只补登记；缺件才联网装，装成功才写登记表，
   * 失败一律不写。这里只负责把回执如实摆出来，并刷新资产清单。
   */
  const addPlugin = useCallback(async () => {
    if (!assets) return;
    const pkg = pluginDraft.trim();
    if (!pkg) return;
    setPluginAdding(true);
    setPluginAddReceipt(null);
    setPluginAddError(null);
    try {
      const receipt = await shell.profilePluginsAdd(assets.profile, pkg);
      setPluginAddReceipt(receipt);
      if (receipt.ok) setPluginDraft("");
    } catch (e) {
      setPluginAddError(e instanceof Error ? e.message : String(e));
    } finally {
      setPluginAdding(false);
    }
    await refreshAssets();
  }, [assets, pluginDraft, refreshAssets]);

  /** 读自动补齐开关：只读，不改设置文件。 */
  const refreshAutoInstall = useCallback(async () => {
    try {
      const prefs = await shell.profileAssemblyPrefs();
      setAutoInstall(prefs.auto_install_plugins);
    } catch {
      // 读不到就按宿主默认（开启）显示，不拦住页面。
      setAutoInstall(true);
    }
  }, []);

  /** 切换开关：写入后以宿主回执为准，不先乐观改界面。 */
  const changeAutoInstall = useCallback(async (enabled: boolean) => {
    setAutoInstallBusy(true);
    try {
      const prefs = await shell.profileAssemblyPrefsSet(enabled);
      setAutoInstall(prefs.auto_install_plugins);
      setAssetsNote(
        prefs.auto_install_plugins
          ? "已开启：切换 Profile 缺插件时会在后台自动联网补齐。"
          : "已关闭：切换 Profile 只提示缺哪些插件，由你点按钮安装。",
      );
    } catch (e) {
      setAssetsError(e instanceof Error ? e.message : String(e));
    } finally {
      setAutoInstallBusy(false);
    }
  }, []);

  // 打开资产页时读一次偏好；顺手订阅后台补装结果，装完刷新清单。
  useEffect(() => {
    if (tab !== "profile") return;
    if (autoInstall === null) void refreshAutoInstall();
    let alive = true;
    let unlisten: (() => void) | null = null;
    onProfilePlugins((ev) => {
      if (!alive || !ev.automatic) return;
      if (ev.error) setAssetsNote("后台自动补齐未执行：" + ev.error);
      else if (ev.ok && ev.still_missing.length === 0) {
        setAssetsNote(
          ev.attempted.length > 0
            ? `后台已补齐 ${ev.attempted.length} 个插件。`
            : "插件已就绪。",
        );
      } else {
        setAssetsNote(
          `后台已尝试 ${ev.attempted.length} 个，仍有 ${ev.still_missing.length} 个未就绪。`,
        );
      }
      void refreshAssets();
    })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => {
        // 订阅失败时手动安装入口仍可用。
      });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [tab, autoInstall, refreshAutoInstall, refreshAssets]);

  const togglePlugin = useCallback(
    async (name: string, enabled: boolean) => {
      setCapsBusy(true);
      setCapsNote(null);
      setCapsError(null);
      try {
        const receipt = await shell.capabilitySetPlugin({ name, enabled });
        setCapsNote(
          receipt.note +
            (receipt.backup ? `旧文件已备份为 ${receipt.backup.split("/").pop()}。` : ""),
        );
        await refreshCaps();
      } catch (e) {
        setCapsError(e instanceof Error ? e.message : String(e));
      } finally {
        setCapsBusy(false);
      }
    },
    [refreshCaps],
  );

  const openSkillsDir = useCallback(async () => {
    setCapsError(null);
    try {
      const r = await shell.capabilityOpenSkills();
      setCapsNote(r.note);
    } catch (e) {
      setCapsError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const saveRules = useCallback(async () => {
    setRulesBusy(true);
    setRulesNote(null);
    setRulesError(null);
    try {
      const r = await shell.profileRulesSave(rulesText);
      setRulesNote(
        `规则已保存（下一轮提交生效，无需重启）。` +
          (r.backup ? `旧文件已备份为 ${r.backup.split("/").pop()}。` : ""),
      );
      await refreshRules();
    } catch (e) {
      setRulesError(e instanceof Error ? e.message : String(e));
    } finally {
      setRulesBusy(false);
    }
  }, [refreshRules, rulesText]);

  const saveSensitiveDict = useCallback(async () => {
    setDictBusy(true);
    setDictNote(null);
    setDictError(null);
    try {
      const entries: SensitiveDictEntry[] = dictEntries
        .map((entry) => ({
          type: entry.type,
          value: entry.value.trim(),
          aliases: entry.aliases
            .split(/[,，]/)
            .map((alias) => alias.trim())
            .filter(Boolean),
        }))
        .filter((entry) => entry.value.length > 0);
      const blocklist = dictBlocklist
        .map((term) => ({ term: term.term.trim(), category: term.category }))
        .filter((term) => term.term.length > 0);
      const receipt = await shell.sensitiveDictSave(entries, blocklist);
      setDictNote(
        receipt.note +
          (receipt.backup
            ? `旧文件已备份为 ${receipt.backup.split("/").pop()}。`
            : ""),
      );
      await refreshSensitiveDict();
    } catch (e) {
      setDictError(e instanceof Error ? e.message : String(e));
    } finally {
      setDictBusy(false);
    }
  }, [dictBlocklist, dictEntries, refreshSensitiveDict]);

  const restoreRules = useCallback(async () => {
    setRulesBusy(true);
    setRulesNote(null);
    setRulesError(null);
    try {
      const r = await shell.profileRulesRestoreDefault();
      setRulesNote(
        `已写入出厂默认规则包。` +
          (r.backup ? `原文件已备份为 ${r.backup.split("/").pop()}。` : ""),
      );
      await refreshRules();
    } catch (e) {
      setRulesError(e instanceof Error ? e.message : String(e));
    } finally {
      setRulesBusy(false);
    }
  }, [refreshRules]);

  /** 勾选 / 取消一个 Skill（OD-ARCH-129）；每场景最多 3 个，与宿主校验同口径。 */
  const toggleBinding = useCallback((scene: string, skill: string) => {
    setBindingNote(null);
    setBindingError(null);
    setBindingDraft((prev) => {
      const current = prev[scene] ?? [];
      const has = current.includes(skill);
      if (!has && current.length >= MAX_BINDINGS_PER_SCENE) {
        setBindingError(
          `「${sceneLabel(scene)}」最多绑定 ${MAX_BINDINGS_PER_SCENE} 个 Skill；先取消一个再选。`,
        );
        return prev;
      }
      const next = has ? current.filter((s) => s !== skill) : [...current, skill];
      return { ...prev, [scene]: next };
    });
  }, []);

  /**
   * 提交整张绑定表（OD-ARCH-129）。
   *
   * 只提交界面上真配过的场景：没出现在草稿里的场景保持宿主原样，
   * 避免「打开设置页就顺手清空了别人写的绑定」。
   */
  const saveBindings = useCallback(async () => {
    setBindingBusy(true);
    setBindingNote(null);
    setBindingError(null);
    try {
      // 只提交「文件里已有的」与「这次点过的」：宿主整表替换，若把五个固定场景
      // 无条件写进去，新 Profile 会凭空多出五行空绑定；反过来漏掉自定义场景键，
      // 又会把用户手写的绑定一起冲掉。
      const payload: { scene: string; skills: string[] }[] = BINDING_SCENES.filter(
        (scene) => scene in bindingDraft,
      ).map((scene) => ({
        scene,
        skills: (bindingDraft[scene] ?? []).filter((s) => Boolean(s)),
      }));
      const extras = Object.keys(bindingDraft).filter(
        (k) => !BINDING_SCENES.includes(k as BindingScene),
      );
      for (const scene of extras) {
        payload.push({ scene, skills: (bindingDraft[scene] ?? []).filter((s) => Boolean(s)) });
      }
      const r = await shell.profileSkillBindingsSave(payload);
      // OD-ARCH-130：保存成功后运行时 skills/ 已按新绑定收敛，回执直接说清补了哪几个，
      // 不让用户以为「还得切一次 Profile 才生效」。
      const synced = r.skills;
      const detail = synced?.note ?? "";
      const failed = synced?.failed?.length
        ? ` 有 ${synced.failed.length} 项没能写入：${synced.failed.join("；")}`
        : "";
      setBindingNote(
        `绑定已保存，下一轮提交生效。` +
          (detail ? ` ${detail}` : "") +
          failed +
          (r.backup ? ` 旧文件已备份为 ${r.backup.split("/").pop()}。` : ""),
      );
      await refreshRules();
    } catch (e) {
      setBindingError(e instanceof Error ? e.message : String(e));
    } finally {
      setBindingBusy(false);
    }
  }, [bindingDraft, refreshRules]);

  /** 打开该 Profile 自带的 Skill 目录（OD-ARCH-131；首次点才建）。 */
  const openSkillSource = useCallback(async () => {
    setSkillSourceBusy(true);
    setBindingNote(null);
    setBindingError(null);
    try {
      const r = await shell.profileSkillSourceOpen();
      setBindingNote(r.note);
    } catch (e) {
      setBindingError(e instanceof Error ? e.message : String(e));
    } finally {
      setSkillSourceBusy(false);
    }
  }, []);

  /** 按名字生成一份自带 Skill 的模板（已存在不覆盖）。 */
  const scaffoldSkill = useCallback(async () => {
    const name = skillSourceName.trim().toLowerCase();
    if (!name) {
      setBindingError("先填一个 Skill 名，例如 office-note。");
      return;
    }
    setSkillSourceBusy(true);
    setBindingNote(null);
    setBindingError(null);
    try {
      const r = await shell.profileSkillScaffold(name);
      setBindingNote(r.note);
      setSkillSourceName("");
      await refreshRules();
    } catch (e) {
      setBindingError(e instanceof Error ? e.message : String(e));
    } finally {
      setSkillSourceBusy(false);
    }
  }, [refreshRules, skillSourceName]);

  const refreshCategories = useCallback(async () => {
    setCatBusy(true);
    try {
      const r = await shell.categorySettingsLoad();
      setCategories(r.categories);
      setCatDrafts(
        Object.fromEntries(
          r.categories.map((c) => [
            c.key,
            { label: c.label, folder: c.folder ?? "", vault: c.vault ?? "" },
          ]),
        ),
      );
      setCatError(r.ok ? null : "宿主返回的分类读取状态不是 ok");
      await refreshThreadCategories();
    } catch (e) {
      // 读不到就保留上一次的列表并明确报错（风险③：不静默降级）。
      setCatError(e instanceof Error ? e.message : String(e));
    } finally {
      setCatBusy(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const r = await shell.localRootInfo();
      setInfo(r);
      setInfoError(r.resolved ? null : r.error);
    } catch (e) {
      setInfo(null);
      setInfoError(String(e));
    }
  }, []);

  // OD-HAR-221/222：按需读取最近事件与引用体检；失败只报错，不猜结果。
  const loadHandoffDiagnostics = useCallback(async () => {
    setDiagBusy(true);
    setDiagError(null);
    try {
      const [events, integrity] = await Promise.all([
        shell.eventLogRecent(20),
        shell.workIntegrityCheck(),
      ]);
      setEventsView(events);
      setIntegrityView(integrity);
    } catch (e) {
      setDiagError(e instanceof Error ? e.message : String(e));
    } finally {
      setDiagBusy(false);
    }
  }, []);

  const refreshLibrary = useCallback(async () => {
    try {
      const r = await shell.libraryRootInfo();
      setLibraryInfo(r);
      setLibraryError(r.resolved ? null : r.error);
    } catch (e) {
      setLibraryInfo(null);
      setLibraryError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const refreshWorking = useCallback(async () => {
    try {
      const r = await shell.workRootInfo();
      setWorkingInfo(r);
      setWorkingError(r.resolved ? null : r.error);
    } catch (e) {
      setWorkingInfo(null);
      setWorkingError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const refreshAvailability = useCallback(async () => {
    try {
      const r = await shell.availabilityGet();
      setAvailabilityDraft(r);
      setAvailabilityError(null);
    } catch (e) {
      setAvailabilityDraft(null);
      setAvailabilityError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const patchAvailabilityDraft = useCallback(
    (update: (draft: AvailabilityConfig) => AvailabilityConfig) => {
      setAvailabilityDraft((draft) => (draft ? update(draft) : draft));
      setAvailabilityNote(null);
    },
    [],
  );

  const saveAvailability = useCallback(async () => {
    if (!availabilityDraft) return;
    setAvailabilityBusy(true);
    setAvailabilityNote(null);
    setAvailabilityError(null);
    try {
      const r = await shell.availabilitySet(availabilityDraft);
      setAvailabilityDraft(r);
      setAvailabilityNote("已保存；下一次生成排期建议时生效。");
    } catch (e) {
      setAvailabilityError(e instanceof Error ? e.message : String(e));
    } finally {
      setAvailabilityBusy(false);
    }
  }, [availabilityDraft]);

  const refreshVault = useCallback(async () => {
    try {
      const r = await shell.knowledgeVaultStatus();
      setVaultStatus(r);
      setVaultError(r.error);
      return r;
    } catch (e) {
      setVaultStatus(null);
      setVaultError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, []);

  const scanVault = useCallback(async () => {
    setVaultBusy(true);
    setVaultError(null);
    setVaultMessage(null);
    try {
      const r = await shell.knowledgeVaultScan();
      setVaultScan(r);
      setVaultMessage(
        `扫描完成：${r.stats.files} 个文件（笔记 ${r.stats.notes}、附件 ${r.stats.attachments}），` +
          `跳过 ${r.stats.skipped_hidden + r.stats.skipped_excluded + r.stats.skipped_symlink + r.stats.skipped_non_file + r.stats.skipped_depth} 项，` +
          `错误 ${r.stats.errors} 项。` +
          (r.stats.truncated ? " 已达到扫描上限，结果不完整。" : ""),
      );
    } catch (e) {
      setVaultScan(null);
      setVaultError(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultBusy(false);
    }
  }, []);

  /** 用系统目录选择框挑一个已有目录；选完立即保存，再自动扫一次。 */
  const pickVaultDirectory = useCallback(async () => {
    setVaultBusy(true);
    setVaultError(null);
    setVaultMessage(null);
    try {
      const picked = await host.pickDirectory("选择知识库目录（只读）");
      if (!picked) return;
      const r = await shell.setKnowledgeVaultRoot(picked);
      setVaultMessage(r.note + " 当前知识库：" + r.knowledge_vault_root);
      await refreshVault();
      const scan = await shell.knowledgeVaultScan();
      setVaultScan(scan);
    } catch (e) {
      setVaultError(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultBusy(false);
    }
  }, [refreshVault]);

  const clearVault = useCallback(async () => {
    setVaultBusy(true);
    setVaultError(null);
    setVaultMessage(null);
    try {
      await shell.clearKnowledgeVaultRoot();
      setVaultScan(null);
      setVaultMessage("已取消知识库选择；知识库内文件没有改动。");
      await refreshVault();
    } catch (e) {
      setVaultError(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultBusy(false);
    }
  }, [refreshVault]);

  const refreshScheduler = useCallback(async () => {
    try {
      const r = await schedulerApi.getConfig();
      setSched(r);
      setSchedError(null);
    } catch (e) {
      setSched(null);
      setSchedError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** 保存一行分类。只传这一行改过的字段；失败时把宿主原因原样显示。 */
  const saveCategory = useCallback(
    async (key: string) => {
      const draft = catDrafts[key];
      if (!draft) return;
      setCatBusy(true);
      setCatNote(null);
      setCatError(null);
      try {
        await shell.categoryUpdate({
          key,
          label: draft.label,
          folder: draft.folder,
          vault: draft.vault,
        });
        await refreshCategories();
        setCatNote(`已保存分类「${draft.label.trim()}」。`);
      } catch (e) {
        setCatError(e instanceof Error ? e.message : String(e));
      } finally {
        setCatBusy(false);
      }
    },
    [catDrafts, refreshCategories],
  );

  const addCategory = useCallback(async () => {
    const label = newCatLabel.trim();
    if (!label) {
      setCatError("先给新分类起个名字。");
      return;
    }
    setCatBusy(true);
    setCatNote(null);
    setCatError(null);
    try {
      const r = await shell.categoryAdd({
        label,
        ...(newCatFolder.trim() ? { folder: newCatFolder.trim() } : {}),
      });
      setNewCatLabel("");
      setNewCatFolder("");
      await refreshCategories();
      setCatNote(`已新增分类「${label}」（${r.key}）。它只出现在归类下拉里，不会加 Dock 入口。`);
    } catch (e) {
      setCatError(e instanceof Error ? e.message : String(e));
    } finally {
      setCatBusy(false);
    }
  }, [newCatFolder, newCatLabel, refreshCategories]);

  const removeCategory = useCallback(
    async (key: string, label: string) => {
      setCatBusy(true);
      setCatNote(null);
      setCatError(null);
      try {
        await shell.categoryRemove(key);
        await refreshCategories();
        setCatNote(`已删除分类「${label}」。已用该分类的对话标签保持原样，没有迁移或删除。`);
      } catch (e) {
        setCatError(e instanceof Error ? e.message : String(e));
      } finally {
        setCatBusy(false);
      }
    },
    [refreshCategories],
  );

  const initCategoryFolders = useCallback(async () => {
    setCatBusy(true);
    setCatNote(null);
    setCatError(null);
    try {
      const r = await shell.categoryInitFolders();
      setCatInit(r);
      setCatNote(
        r.created > 0
          ? `已创建 ${r.created} 个缺失目录；其他目录与文件没有改动。`
          : "所有分类目录都已存在，没有创建或改动任何文件。",
      );
    } catch (e) {
      setCatInit(null);
      setCatError(e instanceof Error ? e.message : String(e));
    } finally {
      setCatBusy(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshLibrary();
    void refreshWorking();
    void refreshAvailability();
    void refreshAdmission();
    void refreshScheduler();
    void refreshModel();
    void refreshDecl();
  }, [
    refresh,
    refreshLibrary,
    refreshWorking,
    refreshAvailability,
    refreshAdmission,
    refreshScheduler,
    refreshModel,
    refreshDecl,
  ]);

  // 知识库根只在打开成果页时读一次状态；扫描必须由用户手动触发。
  useEffect(() => {
    if (tab === "workspace") void refreshVault();
  }, [tab, refreshVault]);

  // 对话分类与归档目录归入「存储与目录」页，打开该页时按需读取一次。
  useEffect(() => {
    if (tab === "workspace" && categories === null) void refreshCategories();
  }, [tab, categories, refreshCategories]);

  // OD-ARCH-075：通道只读事实，打开引擎诊断页时读一次。
  // 读取失败必须显示失败原因，不能默认成 web-api 冒充事实。
  const loadChannel = useCallback(() => {
    setChannelError(null);
    shell
      .profileChoiceView()
      .then((r) => {
        setChannelView(r);
        setChannelError(r.warning ?? null);
      })
      .catch((e) => {
        setChannelView(null);
        setChannelError(e instanceof Error ? e.message : String(e));
      });
  }, []);

  useEffect(() => {
    if (tab === "diagnostics" && channelView === null && channelError === null) loadChannel();
  }, [tab, channelView, channelError, loadChannel]);

  // 规则资产同样只在打开该页时读取一次。
  useEffect(() => {
    if ((tab === "security" || tab === "profile") && rules === null) void refreshRules();
  }, [tab, rules, refreshRules]);

  // 敏感词典与规则资产同一页；打开时读一次，保存后由保存回调刷新。
  useEffect(() => {
    if (tab === "security" && sensitiveDict === null) void refreshSensitiveDict();
  }, [tab, sensitiveDict, refreshSensitiveDict]);

  // 能力管理同理：打开这一页才读，避免启动时多读一次磁盘。
  useEffect(() => {
    if (tab === "profile" && caps === null) void refreshCaps();
  }, [tab, caps, refreshCaps]);

  // 配置解释同样按需读取：这一页要看“最近一次会话”，每次打开都刷新一次。
  useEffect(() => {
    if (tab === "diagnostics" && diagMeta === null) void refreshDiagMeta();
  }, [tab, diagMeta, refreshDiagMeta]);

  // Profile 资产巡检已下沉至「高级与诊断」页，打开该页时按需读取。
  useEffect(() => {
    if (tab === "diagnostics" && assets === null) void refreshAssets();
  }, [tab, assets, refreshAssets]);

  const saveModel = useCallback(async () => {
    setModelBusy(true);
    setModelNote(null);
    setModelError(null);
    try {
      const target = form.providers[editing];
      // 默认路由必须落在某个真实存在的提供商的真实模型上。新建/改名时用户常
      // 忘记点「设为默认」，这里在保存前兜底：先看当前编辑项，再按列表顺序找
      // 第一个有模型 id 的提供商。找不到就交给宿主校验并报错。
      const defaultValid =
        !!form.default.provider &&
        form.providers.some(
          (p) => p.provider === form.default.provider && p.models.some((m) => m.id === form.default.model),
        );
      const pickDefault = () => {
        const order = target ? [target, ...form.providers.filter((p) => p !== target)] : form.providers;
        for (const p of order) {
          const first = p.models.find((m) => m.id.trim().length > 0);
          if (p.provider.trim() && first) return { provider: p.provider, model: first.id };
        }
        return form.default;
      };
      let payload = defaultValid ? form : { ...form, default: pickDefault() };
      if (!defaultValid) setForm(payload);

      // —— 保存前预检（OD-ARCH-173 S4）——
      //
      // 只在“保存”这个动作上触发；已经有可用配置的任务与界面照旧工作。
      // 两类检查各司其职：
      //   1. 端点可用性：复用既有 llm/discoverModels（10 秒超时，不读凭证明文）；
      //   2. 思考档位：读已落盘的 Profile 模型条目，必要时用连接预检的内置目录标志
      //      判断“自定义路由没有能力表”。
      // 不能确定的原因（网络、协议不支持、未保存的新端点）不升级成阻止。
      const preflightWarnings: string[] = [];
      let preflight: ModelProbeReceipt | null = null;
      const defaultProvider =
        payload.providers.find((p) => p.provider === payload.default.provider) ?? target ?? null;
      // 预检正在编辑的提供商；它是默认提供商时，结果也代表生效路由。
      // 编辑别的提供商时不拿默认路由的临时故障去阻止保存。
      const probeTarget = target ?? defaultProvider;
      const probeAppliesToDefault =
        probeTarget !== null && probeTarget.provider === payload.default.provider;
      if (probeTarget && probeTarget.base_url.trim().length > 0) {
        try {
          preflight = await shell.modelSettingsProbe({
            provider: probeTarget.provider.trim() || null,
            baseUrl: probeTarget.base_url,
            api: probeTarget.api,
            // 输入框里的 key 只用于这一次预检；空则沿用 DSH 已登记的凭据。
            apiKey: apiKey.trim().length > 0 ? apiKey : null,
          });
          setProbe(preflight);
          setProbeError(null);
        } catch (e) {
          setProbe(null);
          setProbeError(e instanceof Error ? e.message : String(e));
          preflightWarnings.push(
            "端点预检没有完成，本次按当前配置保存；首次任务若失败会显示引擎原因。",
          );
        }
      }
      if (preflight) {
        const guidance = probeGuidance(preflight);
        if (guidance) {
          if (guidance.block) throw new Error(guidance.text + " 本次未保存。");
          preflightWarnings.push(guidance.text);
        }
        if (
          preflight.ok &&
          probeAppliesToDefault &&
          preflight.models.length > 0 &&
          !preflight.models.some((m) => m.id === payload.default.model)
        ) {
          preflightWarnings.push(
            "端点返回的模型列表里没有「" +
              payload.default.model +
              "」；请核对模型 id 与端点地址（有些网关不列全，本次仍按当前配置保存）。",
          );
        }
      }

      const effortProvider = payload.providers.find(
        (p) => p.provider === payload.default.provider,
      );
      const requestedEffort = effortProvider?.reasoning_effort ?? "default";
      // 思考模式关闭时覆盖文件不写 reasoningEffort，这个档位不会下发。
      if (
        effortProvider &&
        requestedEffort !== "default" &&
        effortProvider.thinking_mode !== "disabled"
      ) {
        let levels: string[] | null = null;
        try {
          // 刷新一次：保存前的 Profile 路由可能已经和缓存不同。
          const listing = await shell.listModelRoutes(true);
          levels = declaredEffortsFromRoutes(
            listing,
            payload.default.provider,
            payload.default.model,
          );
        } catch {
          preflightWarnings.push("读取 Profile 模型条目失败，思考档位未能本地验证。");
        }
        if (levels !== null) {
          if (levels.length === 0) {
            payload = withProviderEffort(payload, payload.default.provider, "default");
            preflightWarnings.push(
              "「" +
                payload.default.provider +
                " / " +
                payload.default.model +
                "」在 Profile 里声明不支持思考档位；已改为「跟随模型默认」。",
            );
          } else if (!levels.includes(requestedEffort)) {
            throw new Error(
              "「" +
                payload.default.provider +
                " / " +
                payload.default.model +
                "」只声明了思考档位 " +
                levels.join(" / ") +
                "，没有「" +
                requestedEffort +
                "」。请改选其中一个或选「跟随模型默认」后再保存。本次未保存。",
            );
          }
        } else if (
          probeAppliesToDefault &&
          preflight?.provider_route &&
          !preflight.builtin_catalog
        ) {
          // 已保存的自定义路由没有 pi-ai 内置目录；DSH 对任何显式档位都会报
          // UNSUPPORTED_REASONING_EFFORT。能收敛就收敛，并把改动写回表单。
          payload = withProviderEffort(payload, payload.default.provider, "default");
          preflightWarnings.push(
            "「" +
              payload.default.provider +
              "」是自定义路由且没有声明思考档位；DSH 不会套用内置能力表，已把思考等级改为「跟随模型默认」。",
          );
        } else {
          preflightWarnings.push(
            "未能本地验证「" +
              payload.default.provider +
              " / " +
              payload.default.model +
              "」的思考档位；如端点拒绝显式档位，请改为「跟随模型默认」。",
          );
        }
      }
      if (payload !== form) setForm(payload);

      const r = await shell.modelSettingsSave({
        settings: payload,
        // 密钥只写进当前编辑的提供商；引用名由宿主再校验一次。
        apiKeyRef: target ? target.api_key_ref : null,
        apiKey: apiKey.trim().length > 0 ? apiKey : null,
      });
      // 密钥只在这一次请求里出现过：无论成败都立刻从界面状态里清掉。
      setApiKey("");
      setModelNote(
        [
          defaultValid
            ? ""
            : `已将默认路由设为 ${payload.default.provider} / ${payload.default.model}。`,
          r.note,
          r.key_written ? "密钥已登记。" : "本次未写入密钥。",
          r.key_error ? "密钥写入失败：" + r.key_error : "",
          r.engine_stopped ? "" : "注意：旧引擎未能确认停止，下次任务可能仍用旧路由。",
          ...preflightWarnings,
        ]
          .filter((line) => line.length > 0)
          .join(" "),
      );
      invalidateEngineFactsCache();
      await refreshModel();
      await refreshAdmission();
    } catch (e) {
      setApiKey("");
      setModelError(e instanceof Error ? e.message : String(e));
    } finally {
      setModelBusy(false);
    }
  }, [form, editing, apiKey, refreshModel, refreshAdmission]);

  const probeConnection = useCallback(async () => {
    const target = form.providers[editing];
    if (!target) {
      setProbe(null);
      setProbeError("先选一个提供商，再测试它的端点。");
      return;
    }
    setProbeBusy(true);
    setProbe(null);
    setProbeError(null);
    try {
      const r = await shell.modelSettingsProbe({
        // 传 provider：端点与已保存路由一致时，DSH 会用该路由已登记的凭据。
        provider: target.provider.trim() || null,
        baseUrl: target.base_url,
        api: target.api,
        // 输入框里的 key 只用于这一次探测；空则沿用 DSH 已登记的凭据。
        apiKey: apiKey.trim().length > 0 ? apiKey : null,
      });
      setProbe(r);
    } catch (e) {
      setProbeError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbeBusy(false);
    }
  }, [form.providers, editing, apiKey]);

  // —— 多提供商编辑（OD-ARCH-065 S4）——
  const current: ProviderSettings | null = form.providers[editing] ?? null;
  const probeAdvice = probe ? probeGuidance(probe) : null;
  const keyOk = useCallback(
    (ref: string) => (ref ? view?.key_status?.[ref]?.configured === true : false),
    [view],
  );

  const updateCurrent = useCallback(
    (patch: Partial<ProviderSettings>) => {
      setForm((prev) => ({
        ...prev,
        providers: prev.providers.map((p, i) => (i === editing ? { ...p, ...patch } : p)),
      }));
    },
    [editing],
  );

  const updateModel = useCallback(
    (index: number, patch: Partial<ModelEntry>) => {
      setForm((prev) => ({
        ...prev,
        providers: prev.providers.map((p, i) =>
          i === editing
            ? { ...p, models: p.models.map((m, j) => (j === index ? { ...m, ...patch } : m)) }
            : p,
        ),
      }));
    },
    [editing],
  );

  const addModel = useCallback(() => {
    setForm((prev) => ({
      ...prev,
      providers: prev.providers.map((p, i) =>
        i === editing ? { ...p, models: [...p.models, { id: "", name: "", contextWindow: null }] } : p,
      ),
    }));
  }, [editing]);

  const removeModel = useCallback(
    (index: number) => {
      setForm((prev) => ({
        ...prev,
        providers: prev.providers.map((p, i) =>
          i === editing && p.models.length > 1
            ? { ...p, models: p.models.filter((_, j) => j !== index) }
            : p,
        ),
      }));
    },
    [editing],
  );

  const addProvider = useCallback(() => {
    setApiKey("");
    setProbe(null);
    setProbeError(null);
    // 选中态跟着新条目走；默认路由由保存时兜底，这里不预先写入空标识。
    setForm((prev) => ({ ...prev, providers: [...prev.providers, blankProvider()] }));
    setEditing(form.providers.length);
  }, [form.providers.length]);

  const removeProvider = useCallback(() => {
    if (!current) return;
    const removingDefault = form.default.provider === current.provider;
    const fallback = form.providers.filter((_, i) => i !== editing)[0];
    setApiKey("");
    setProbe(null);
    setForm((prev) => ({
      ...prev,
      providers: prev.providers.filter((_, i) => i !== editing),
      default: removingDefault
        ? fallback
          ? { provider: fallback.provider, model: fallback.models[0]?.id ?? "" }
          : { provider: "", model: "" }
        : prev.default,
    }));
    setEditing(editing > 0 ? editing - 1 : form.providers.length > 1 ? 0 : -1);
  }, [current, form.default, form.providers, editing]);

  const applyProbeModels = useCallback(() => {
    if (!probe || !current) return;
    const existing = new Map(current.models.filter((m) => m.id).map((m) => [m.id, m]));
    updateCurrent({
      models: probe.models.map((m) => {
        const old = existing.get(m.id);
        return { id: m.id, name: old?.name || m.name || m.id, contextWindow: old?.contextWindow ?? null };
      }),
    });
  }, [probe, current, updateCurrent]);

  const openDecl = useCallback(async () => {
    setDeclBusy(true);
    setDeclNote(null);
    setDeclError(null);
    try {
      const r = await shell.profileDeclOpen();
      setDeclNote(r.note + " " + r.opened);
    } catch (e) {
      setDeclError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeclBusy(false);
    }
  }, []);

  /** 把起步模板灌进编辑框（OD-ARCH-122）：只改内存，仍需用户点「校验并保存」。 */
  const fillStarterDecl = useCallback(async () => {
    setDeclBusy(true);
    setDeclNote(null);
    setDeclError(null);
    try {
      const r = await shell.profileDeclStarter(decl?.decl.display_name ?? undefined);
      setDeclText(r.text);
      setDeclNote(r.note);
    } catch (e) {
      setDeclError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeclBusy(false);
    }
  }, [decl]);

  const saveDecl = useCallback(async () => {
    setDeclBusy(true);
    setDeclNote(null);
    setDeclError(null);
    try {
      const r = await shell.profileDeclSave(declText);
      setDeclNote(
        r.note +
          " 指纹：" +
          r.digest.slice(0, 12) +
          (r.backup ? "（旧文件已备份为 " + r.backup.split("/").pop() + "）" : ""),
      );
      await refreshDecl();
    } catch (e) {
      // 校验失败时宿主不写文件：编辑框内容原样保留，便于用户修正。
      setDeclError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeclBusy(false);
    }
  }, [declText, refreshDecl]);

  const changePermission = useCallback(
    async (category: keyof ModelPermissions, enabled: boolean) => {
      setPermissionBusy(true);
      setPermissionNote(null);
      try {
        const r = await host.setModelPermission(category, enabled);
        setPermissionNote(
          (enabled ? "已开启" : "已关闭") + CATEGORY_LABEL[category] + "权限。" + r.note,
        );
      } catch (e) {
        setPermissionNote(
          "修改未生效：" + String(e) + "（宿主已拒绝新的模型提交，请用上方恢复动作处理。）",
        );
      } finally {
        await refreshAdmission();
        setPermissionBusy(false);
      }
    },
    [refreshAdmission],
  );

  const revokeAll = useCallback(async () => {
    setPermissionBusy(true);
    setPermissionNote(null);
    try {
      const r = await host.revokeAllModelPermissions();
      setPermissionNote(r.note);
    } catch (e) {
      setPermissionNote(
        "撤销未生效：" + String(e) + "（宿主已拒绝新的模型提交，请用上方恢复动作处理。）",
      );
    } finally {
      await refreshAdmission();
      setPermissionBusy(false);
    }
  }, [refreshAdmission]);

  const stopEngine = useCallback(async () => {
    setPermissionBusy(true);
    try {
      const r = await host.shutdownEngine();
      setPermissionNote("已停止引擎：" + r.note);
    } catch (e) {
      setPermissionNote("停止引擎失败：" + String(e));
    } finally {
      await refreshAdmission();
      setPermissionBusy(false);
    }
  }, [refreshAdmission]);

  /**
   * 显式接管数据根（2026-11-30 用户反馈）：启动时被「另一个实例」挡住、
   * 且用户确认那个实例已经不再使用后，按登记回收它遗留的引擎与 DSH 子进程。
   */
  const reclaimOwner = useCallback(async () => {
    setPermissionBusy(true);
    try {
      const r = await host.reclaimForeignEngine();
      setPermissionNote("已接管数据根：" + r.note + "（" + r.action + "）");
    } catch (e) {
      setPermissionNote("接管失败：" + String(e));
    } finally {
      await refreshAdmission();
      setPermissionBusy(false);
    }
  }, [refreshAdmission]);

  const saveArtifactRoot = useCallback(async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const r = await shell.setArtifactRoot(input);
      setMessage(r.note + " 当前目录：" + r.artifact_root);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [input, refresh]);

  const saveLibraryRoot = useCallback(async () => {
    setLibraryBusy(true);
    setLibrarySaveError(null);
    setLibraryMessage(null);
    try {
      const r = await shell.setLibraryRoot(libraryInput);
      setLibraryMessage(r.note + " 当前库根：" + r.library_root);
      setLibraryInput("");
      await refreshLibrary();
    } catch (e) {
      setLibrarySaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setLibraryBusy(false);
    }
  }, [libraryInput, refreshLibrary]);

  const saveWorkingRoot = useCallback(async () => {
    setWorkingBusy(true);
    setWorkingSaveError(null);
    setWorkingMessage(null);
    try {
      const r = await shell.setWorkingRoot(workingInput);
      setWorkingMessage(r.note + " 当前目录：" + r.working_root);
      setWorkingInput("");
      await refreshWorking();
    } catch (e) {
      setWorkingSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorkingBusy(false);
    }
  }, [workingInput, refreshWorking]);

  /** 宿主目录选择框：选完立即保存（路径已在宿主登记）。 */
  const chooseArtifactRoot = useCallback(async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const picked = await host.pickDirectory("选择成果目录");
      if (!picked) return;
      setInput(picked);
      const r = await shell.setArtifactRoot(picked);
      setMessage(r.note + " 当前目录：" + r.artifact_root);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  const chooseLibraryRoot = useCallback(async () => {
    setLibraryBusy(true);
    setLibrarySaveError(null);
    setLibraryMessage(null);
    try {
      const picked = await host.pickDirectory("选择库根目录");
      if (!picked) return;
      setLibraryInput(picked);
      const r = await shell.setLibraryRoot(picked);
      setLibraryMessage(r.note + " 当前库根：" + r.library_root);
      setLibraryInput("");
      await refreshLibrary();
    } catch (e) {
      setLibrarySaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setLibraryBusy(false);
    }
  }, [refreshLibrary]);

  const chooseWorkingRoot = useCallback(async () => {
    setWorkingBusy(true);
    setWorkingSaveError(null);
    setWorkingMessage(null);
    try {
      const picked = await host.pickDirectory("选择工作记录根目录");
      if (!picked) return;
      setWorkingInput(picked);
      const r = await shell.setWorkingRoot(picked);
      setWorkingMessage(r.note + " 当前目录：" + r.working_root);
      setWorkingInput("");
      await refreshWorking();
    } catch (e) {
      setWorkingSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorkingBusy(false);
    }
  }, [refreshWorking]);

  const previewMigration = useCallback(async () => {
    setMigrationBusy(true);
    setMigrationError(null);
    setMigrationReport(null);
    try {
      const r = await shell.worklogMigratePreview();
      setMigrationPreview(r);
      setMigrationConfirmed(false);
    } catch (e) {
      setMigrationPreview(null);
      setMigrationError(e instanceof Error ? e.message : String(e));
    } finally {
      setMigrationBusy(false);
    }
  }, []);

  const applyMigration = useCallback(async () => {
    if (!migrationConfirmed) return;
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const report = await shell.worklogMigrateApply(true);
      setMigrationReport(report);
      setMigrationConfirmed(false);
      const next = await shell.worklogMigratePreview();
      setMigrationPreview(next);
    } catch (e) {
      setMigrationError(e instanceof Error ? e.message : String(e));
    } finally {
      setMigrationBusy(false);
    }
  }, [migrationConfirmed]);

  const previewCleanup = useCallback(async () => {
    setCleanupBusy(true);
    setCleanupError(null);
    setCleanupReport(null);
    try {
      const r = await shell.workCleanupPreview();
      setCleanupPreview(r);
      setCleanupConfirmed(false);
    } catch (e) {
      setCleanupPreview(null);
      setCleanupError(e instanceof Error ? e.message : String(e));
    } finally {
      setCleanupBusy(false);
    }
  }, []);

  const applyCleanup = useCallback(async () => {
    if (!cleanupConfirmed) return;
    setCleanupBusy(true);
    setCleanupError(null);
    try {
      const report = await shell.workCleanupApply(true);
      setCleanupReport(report);
      setCleanupConfirmed(false);
      const next = await shell.workCleanupPreview();
      setCleanupPreview(next);
    } catch (e) {
      setCleanupError(e instanceof Error ? e.message : String(e));
    } finally {
      setCleanupBusy(false);
    }
  }, [cleanupConfirmed]);

  const openArtifacts = useCallback(async () => {
    setError(null);
    setMessage(null);
    try {
      const r = await shell.openArtifactRoot();
      setMessage("已在系统文件管理器中打开：" + r.opened);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const patchScheduler = useCallback(
    async (patch: Partial<SchedulerConfig>) => {
      if (!sched) return;
      setSchedBusy(true);
      setSchedNote(null);
      try {
        const next: SchedulerConfig = { ...sched.config, ...patch };
        const r = await schedulerApi.setConfig(next);
        setSched(r);
        setSchedError(null);
        setSchedNote("已保存，下一次到点判定起生效。");
      } catch (e) {
        setSchedNote("修改未生效：" + (e instanceof Error ? e.message : String(e)));
        await refreshScheduler();
      } finally {
        setSchedBusy(false);
      }
    },
    [sched, refreshScheduler],
  );

  const cfg = sched?.config ?? null;
  const heartbeatStatus = cfg
    ? cfg.heartbeat_enabled
      ? "每 " + String(cfg.heartbeat_minutes) + " 分钟"
      : "关闭"
    : null;
  /** 当前提供商对应的凭据状态（只含 configured/source/writable）。 */
  const keyStatus = current ? view?.key_status?.[current.api_key_ref] ?? null : null;
  const savedOverlay = view?.overlay_present === true;
  const readyCount = assets
    ? assets.items.filter(
        (i) => i.status === "ready" || i.status === "unchanged",
      ).length
    : 0;

  // —— 配置解释：把已有数据通道拼成“这条行为从哪来” ——
  const diagProfileEntry =
    diagRoutes?.profiles.find((p) => p.profile === diagRoutes.engine_profile) ?? null;
  const diagProviderId =
    diagMeta?.route?.provider ?? facts?.provider ?? diagProfileEntry?.default?.provider ?? null;
  const diagModelId =
    diagMeta?.route?.model ?? facts?.model ?? diagProfileEntry?.default?.model ?? null;
  const diagProvider =
    diagProfileEntry?.providers.find((p) => p.id === diagProviderId) ?? null;
  const diagEfforts =
    diagProviderId && diagModelId
      ? declaredEffortsFromRoutes(diagRoutes, diagProviderId, diagModelId)
      : null;
  const diagModelEntry =
    diagProvider?.modelEntries?.find((entry) => entry["id"] === diagModelId) ?? null;
  const diagContextWindow =
    typeof diagModelEntry?.["contextWindow"] === "number"
      ? (diagModelEntry["contextWindow"] as number)
      : (diagMeta?.session?.context_window ?? null);
  const diagRouteSource = !diagMeta
    ? "未读取"
    : diagMeta.route?.overlay_present
      ? "OmniDesk 覆盖文件"
      : "Profile「" + (diagRoutes?.engine_profile ?? diagMeta.profile ?? "未知") + "」";
  const diagProfileSource = "Profile「" + (diagProfileEntry?.profile ?? "未知") + "」配置转储";
  const diagEndpointSource = diagProvider
    ? diagProfileSource
    : diagMeta?.route?.provider_api
      ? "OmniDesk 覆盖文件"
      : "未读取";
  const diagWindowSource = typeof diagModelEntry?.["contextWindow"] === "number"
    ? diagProfileSource
    : diagMeta?.session?.context_window
      ? "最近一次会话"
      : "未读取";
  const diagEffortText =
    diagEfforts === null
      ? "未声明（DSH 可能回退内置目录）"
      : diagEfforts.length === 0
        ? "声明不支持显式档位"
        : diagEfforts.join(" / ");
  const diagSentBuckets = diagMeta?.session
    ? Object.keys(PROMPT_BUCKET_LABEL)
        .map((key) => [key, diagMeta.session!.system_prompt.buckets[key] ?? 0] as const)
        .filter(([, value]) => value > 0)
    : [];
  const diagInjected = diagMeta?.session
    ? Object.keys(INJECTED_LABEL)
        .map((key) => [key, diagMeta.session!.injected_chars[key] ?? 0] as const)
        .filter(([, value]) => value > 0)
    : [];
  const skillPreinjected = caps
    ? caps.skills.filter((s) => s.bindings.some((b) => b.effective)).length
    : null;
  const skillOnDemand = caps && skillPreinjected !== null
    ? caps.skills.length - skillPreinjected
    : null;
  const diagExtraNotes = diagMeta
    ? diagMeta.notes.filter((n) => !n.startsWith("只统计分类"))
    : [];

  const activeNav = SETTINGS_TABS.find((t) => t.key === tab) ?? SETTINGS_TABS[0];

  const pageState = {
    activeNav,
    addCategory,
    addModel,
    addPlugin,
    addProvider,
    apiKey,
    applyCleanup,
    applyMigration,
    applyProbeModels,
    assets,
    assetsBusy,
    assetsError,
    assetsNote,
    autoInstall,
    autoInstallBusy,
    availabilityBusy,
    availabilityDraft,
    availabilityError,
    availabilityNote,
    bindingBusy,
    bindingDraft,
    bindingError,
    bindingNote,
    blocked,
    bundles,
    busy,
    cancelRename,
    caps,
    capsBusy,
    capsError,
    capsNote,
    catBusy,
    catDrafts,
    catError,
    catInit,
    catNote,
    categories,
    cfg,
    changeAutoInstall,
    changePermission,
    channelError,
    channelView,
    chooseArtifactRoot,
    chooseLibraryRoot,
    chooseWorkingRoot,
    cleanupBusy,
    cleanupConfirmed,
    cleanupError,
    cleanupPreview,
    cleanupReport,
    clearVault,
    current,
    customProfiles,
    decl,
    declBusy,
    declError,
    declNote,
    declStandard,
    declText,
    diagBusy,
    diagContextWindow,
    diagEffortText,
    diagEfforts,
    diagEndpointSource,
    diagError,
    diagExtraNotes,
    diagInjected,
    diagMeta,
    diagMetaBusy,
    diagMetaError,
    diagModelEntry,
    diagModelId,
    diagProfileEntry,
    diagProfileSource,
    diagProvider,
    diagProviderId,
    diagRouteSource,
    diagRoutes,
    diagSentBuckets,
    diagWindowSource,
    dictBlocklist,
    dictBusy,
    dictEntries,
    dictError,
    dictNote,
    editing,
    error,
    eventsView,
    exportProfile,
    exportingProfile,
    facts,
    factsError,
    factsLoading,
    fillStarterDecl,
    form,
    heartbeatStatus,
    importBusy,
    importConflict,
    importNameDraft,
    importProfile,
    info,
    infoError,
    initCategoryFolders,
    input,
    installMissingPlugins,
    installPlugin,
    installReceipts,
    installing,
    integrityView,
    isCustomAssetProfile,
    keyOk,
    keyStatus,
    libraryBusy,
    libraryError,
    libraryInfo,
    libraryInput,
    libraryMessage,
    librarySaveError,
    loadChannel,
    loadHandoffDiagnostics,
    message,
    migrateReceipt,
    migrationBusy,
    migrationConfirmed,
    migrationError,
    migrationPreview,
    migrationReport,
    missingPluginCount,
    modelBusy,
    modelError,
    modelNote,
    newCatFolder,
    newCatLabel,
    openArtifacts,
    openDecl,
    openSkillSource,
    openSkillsDir,
    parked,
    patchAvailabilityDraft,
    patchScheduler,
    pendingKey,
    permissionBusy,
    permissionNote,
    pickImportFile,
    pickVaultDirectory,
    pluginAddError,
    pluginAddReceipt,
    pluginAdding,
    pluginDraft,
    previewCleanup,
    previewMigration,
    probe,
    probeAdvice,
    probeBusy,
    probeConnection,
    probeError,
    readyCount,
    reclaimOwner,
    refresh,
    refreshAdmission,
    refreshAssets,
    refreshAutoInstall,
    refreshAvailability,
    refreshCaps,
    refreshCategories,
    refreshDecl,
    refreshDiagMeta,
    refreshLibrary,
    refreshModel,
    refreshRules,
    refreshScheduler,
    refreshSensitiveDict,
    refreshVault,
    refreshWorking,
    removeCategory,
    removeModel,
    removeProfile,
    removeProvider,
    removeReceipt,
    removingProfile,
    renameBusy,
    renameDraft,
    renameReceipt,
    renamingProfile,
    repairAssets,
    repairReceipt,
    repairing,
    restoreFromTrash,
    restoreReceipt,
    restoreRules,
    restoringTrash,
    revokeAll,
    rules,
    rulesBusy,
    rulesError,
    rulesNote,
    rulesText,
    saveArtifactRoot,
    saveAvailability,
    saveBindings,
    saveCategory,
    saveDecl,
    saveLibraryRoot,
    saveModel,
    saveRename,
    saveRules,
    saveSensitiveDict,
    saveWorkingRoot,
    savedOverlay,
    scaffoldSkill,
    scanVault,
    sched,
    schedBusy,
    schedError,
    schedNote,
    sensitiveDict,
    skillOnDemand,
    skillPreinjected,
    skillSourceBusy,
    skillSourceName,
    startRename,
    stopEngine,
    tab,
    toggleBinding,
    togglePlugin,
    trash,
    updateCurrent,
    updateModel,
    vaultAria,
    vaultBusy,
    vaultError,
    vaultMessage,
    vaultScan,
    vaultSkipped,
    vaultStatus,
    view,
    workingBusy,
    workingError,
    workingInfo,
    workingInput,
    workingMessage,
    workingSaveError,
    setTab,
    setInfo,
    setEventsView,
    setIntegrityView,
    setDiagBusy,
    setDiagError,
    setInfoError,
    setInput,
    setBusy,
    setMessage,
    setError,
    setLibraryInfo,
    setLibraryError,
    setLibraryInput,
    setLibraryBusy,
    setLibraryMessage,
    setLibrarySaveError,
    setWorkingInfo,
    setWorkingError,
    setWorkingInput,
    setWorkingBusy,
    setWorkingMessage,
    setWorkingSaveError,
    setMigrationPreview,
    setMigrationReport,
    setMigrationError,
    setMigrationBusy,
    setMigrationConfirmed,
    setCleanupPreview,
    setCleanupReport,
    setCleanupError,
    setCleanupBusy,
    setCleanupConfirmed,
    setAvailabilityDraft,
    setAvailabilityBusy,
    setAvailabilityNote,
    setAvailabilityError,
    setVaultStatus,
    setVaultScan,
    setVaultBusy,
    setVaultMessage,
    setVaultError,
    setFacts,
    setFactsError,
    setFactsLoading,
    setPermissionBusy,
    setPermissionNote,
    setBlocked,
    setView,
    setForm,
    setEditing,
    setApiKey,
    setModelBusy,
    setModelNote,
    setModelError,
    setProbe,
    setProbeBusy,
    setProbeError,
    setDecl,
    setDeclText,
    setDeclBusy,
    setDeclNote,
    setDeclError,
    setDeclStandard,
    setRules,
    setRulesText,
    setRulesBusy,
    setRulesNote,
    setRulesError,
    setSensitiveDict,
    setDictEntries,
    setDictBlocklist,
    setDictBusy,
    setDictNote,
    setDictError,
    setBindingDraft,
    setBindingBusy,
    setBindingNote,
    setBindingError,
    setSkillSourceName,
    setSkillSourceBusy,
    setCaps,
    setCapsBusy,
    setCapsNote,
    setCapsError,
    setDiagMeta,
    setDiagRoutes,
    setDiagMetaBusy,
    setDiagMetaError,
    setAssets,
    setAssetsBusy,
    setAssetsError,
    setAssetsNote,
    setInstalling,
    setInstallReceipts,
    setPluginDraft,
    setPluginAdding,
    setPluginAddReceipt,
    setPluginAddError,
    setRepairing,
    setRepairReceipt,
    setCustomProfiles,
    setRemovingProfile,
    setRemoveReceipt,
    setRenamingProfile,
    setRenameDraft,
    setRenameBusy,
    setRenameReceipt,
    setTrash,
    setRestoringTrash,
    setRestoreReceipt,
    setExportingProfile,
    setBundles,
    setMigrateReceipt,
    setImportBusy,
    setImportConflict,
    setImportNameDraft,
    setParked,
    setAutoInstall,
    setAutoInstallBusy,
    setCategories,
    setCatDrafts,
    setCatBusy,
    setCatNote,
    setCatError,
    setCatInit,
    setNewCatLabel,
    setNewCatFolder,
    setSched,
    setSchedError,
    setSchedBusy,
    setSchedNote,
    setPendingKey,
    setChannelView,
    setChannelError,
  };

  return (
    <div className="settings-v2 settings-surface">
      <div className="settings-shell">
        <aside className="settings-nav" aria-label="设置导航">
          <div className="settings-nav-head">
            <h2 className="pane-title">
              设置
              <span className="count">本地</span>
            </h2>
          </div>
          <div role="tablist" aria-label="设置分页" data-testid="settings-tabs">
            {SETTINGS_NAV_GROUPS.map((group) => (
              <div className="settings-nav-group" key={group.title}>
                <div className="settings-nav-label">{group.title}</div>
                {group.items.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={tab === t.key}
                    data-testid={`settings-tab-${t.key}`}
                    className={"settings-nav-item" + (tab === t.key ? " active" : "")}
                    onClick={() => setTab(t.key)}
                  >
                    <span className="settings-nav-item-title">{t.label}</span>
                    <span className="settings-nav-item-scope">{t.scope}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </aside>

        <div className="settings-main">
          <div className="settings-page-banner">
            <h2>{activeNav.label}</h2>
            <span className="settings-page-scope">{activeNav.scope}</span>
          </div>

          {/* ============ 1. 模型与对话 ============ */}
          <div className="settings-page" hidden={tab !== "model"}>
            <ModelPage s={pageState} />
          </div>
          <div className="settings-page" hidden={tab !== "workspace"}>
            <WorkspacePage s={pageState} />
          </div>
          <div className="settings-page" hidden={tab !== "sync"}>
            <SyncPage />
          </div>
          <div className="settings-page" hidden={tab !== "schedule"}>
            <SchedulePage s={pageState} />
          </div>
          <div className="settings-page" hidden={tab !== "security"}>
            <SecurityPage s={pageState} />
          </div>
          <div className="settings-page" hidden={tab !== "profile"}>
            <ProfilePage s={pageState} />
          </div>
          <div className="settings-page" hidden={tab !== "diagnostics"}>
            <DiagnosticsPage s={pageState} />

          </div>
          <div className="settings-page" hidden={tab !== "about"}>
            <AboutPage active={tab === "about"} />
          </div>
        </div>
      </div>
    </div>
  );
}
