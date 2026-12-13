// 六个设置子页共享的父组件状态视图（由 SettingsPanel 构建后整体传入，行为不变）。
// state 保留原类型；回调统一为 (...args: any[]) => any；派生常量为 any。

import type { SensitiveEntryDraft, SettingsTab } from "./settingsShared";
import type {
  AdmissionFacts,
  AvailabilityConfig,
  CapabilityView,
  CategoryInitReceipt,
  CleanupPreview,
  CleanupReport,
  DiagnosticsMetadata,
  IntegrityReport,
  KnowledgeVaultRootStatus,
  KnowledgeVaultScan,
  LibraryRootInfo,
  LocalRootInfo,
  MigrationPreview,
  MigrationReport,
  ModelProbeReceipt,
  ModelRouteListing,
  ModelSettings,
  ModelSettingsView,
  ParkedSkillView,
  ProfileAssetsRepairReceipt,
  ProfileAssetsView,
  ProfileBundleListing,
  ProfileChoiceView,
  ProfileCustomEntry,
  ProfileDeclPayload,
  ProfilePluginAddReceipt,
  ProfilePluginInstallReceipt,
  ProfileRulesView,
  ProfileTrashEntry,
  ProviderSettings,
  RecentEventListing,
  SchedulerSnapshot,
  SensitiveBlockTerm,
  SensitiveDictView,
  ThreadCategoryView,
  WorkingRootInfo,
} from "../types";

export interface SettingsPageState {
  activeNav: any;
  addCategory: (...args: any[]) => any;
  addModel: (...args: any[]) => any;
  addPlugin: (...args: any[]) => any;
  addProvider: (...args: any[]) => any;
  apiKey: any;
  applyCleanup: (...args: any[]) => any;
  applyMigration: (...args: any[]) => any;
  applyProbeModels: (...args: any[]) => any;
  assets: ProfileAssetsView | null;
  assetsBusy: any;
  assetsError: string | null;
  assetsNote: string | null;
  autoInstall: boolean | null;
  autoInstallBusy: any;
  availabilityBusy: any;
  availabilityDraft: AvailabilityConfig | null;
  availabilityError: string | null;
  availabilityNote: string | null;
  bindingBusy: any;
  bindingDraft: Record<string, string[]>;
  bindingError: string | null;
  bindingNote: string | null;
  blocked: string | null;
  bundles: ProfileBundleListing[];
  busy: any;
  cancelRename: (...args: any[]) => any;
  caps: CapabilityView | null;
  capsBusy: any;
  capsError: string | null;
  capsNote: string | null;
  catBusy: any;
  catDrafts: Record<string, { label: string; folder: string; vault: string }>;
  catError: string | null;
  catInit: CategoryInitReceipt | null;
  catNote: string | null;
  categories: ThreadCategoryView[] | null;
  cfg: any;
  changeAutoInstall: (...args: any[]) => any;
  changePermission: (...args: any[]) => any;
  channelError: string | null;
  channelView: ProfileChoiceView | null;
  chooseArtifactRoot: (...args: any[]) => any;
  chooseLibraryRoot: (...args: any[]) => any;
  chooseWorkingRoot: (...args: any[]) => any;
  cleanupBusy: any;
  cleanupConfirmed: any;
  cleanupError: string | null;
  cleanupPreview: CleanupPreview | null;
  cleanupReport: CleanupReport | null;
  clearVault: (...args: any[]) => any;
  current: ProviderSettings | null;
  customProfiles: ProfileCustomEntry[];
  decl: ProfileDeclPayload | null;
  declBusy: any;
  declError: string | null;
  declNote: string | null;
  declStandard: boolean | null;
  declText: any;
  diagBusy: any;
  diagContextWindow: any;
  diagEffortText: any;
  diagEfforts: any;
  diagEndpointSource: any;
  diagError: string | null;
  diagExtraNotes: any;
  diagInjected: ReadonlyArray<readonly [string, number]>;
  diagMeta: DiagnosticsMetadata | null;
  diagMetaBusy: any;
  diagMetaError: string | null;
  diagModelEntry: any;
  diagModelId: any;
  diagProfileEntry: any;
  diagProfileSource: any;
  diagProvider: any;
  diagProviderId: any;
  diagRouteSource: any;
  diagRoutes: ModelRouteListing | null;
  diagSentBuckets: ReadonlyArray<readonly [string, number]>;
  diagWindowSource: any;
  dictBlocklist: SensitiveBlockTerm[];
  dictBusy: any;
  dictEntries: SensitiveEntryDraft[];
  dictError: string | null;
  dictNote: string | null;
  editing: any;
  error: string | null;
  eventsView: RecentEventListing | null;
  exportProfile: (...args: any[]) => any;
  exportingProfile: string | null;
  facts: AdmissionFacts | null;
  factsError: string | null;
  factsLoading: any;
  fillStarterDecl: (...args: any[]) => any;
  form: ModelSettings;
  heartbeatStatus: any;
  importBusy: any;
  importConflict: {
    path: string;
    note: string;
  } | null;
  importNameDraft: any;
  importProfile: (...args: any[]) => any;
  info: LocalRootInfo | null;
  infoError: string | null;
  initCategoryFolders: (...args: any[]) => any;
  input: any;
  installMissingPlugins: (...args: any[]) => any;
  installPlugin: (...args: any[]) => any;
  installReceipts: Record<string, ProfilePluginInstallReceipt>;
  installing: string | null;
  integrityView: IntegrityReport | null;
  isCustomAssetProfile: any;
  keyOk: (...args: any[]) => any;
  keyStatus: any;
  libraryBusy: any;
  libraryError: string | null;
  libraryInfo: LibraryRootInfo | null;
  libraryInput: any;
  libraryMessage: string | null;
  librarySaveError: string | null;
  loadChannel: (...args: any[]) => any;
  loadHandoffDiagnostics: (...args: any[]) => any;
  message: string | null;
  migrateReceipt: string | null;
  migrationBusy: any;
  migrationConfirmed: any;
  migrationError: string | null;
  migrationPreview: MigrationPreview | null;
  migrationReport: MigrationReport | null;
  missingPluginCount: any;
  modelBusy: any;
  modelError: string | null;
  modelNote: string | null;
  newCatFolder: any;
  newCatLabel: any;
  openArtifacts: (...args: any[]) => any;
  openDecl: (...args: any[]) => any;
  openSkillSource: (...args: any[]) => any;
  openSkillsDir: (...args: any[]) => any;
  parked: ParkedSkillView[];
  patchAvailabilityDraft: (updater: (draft: AvailabilityConfig) => AvailabilityConfig) => void;
  patchScheduler: (...args: any[]) => any;
  pendingKey: any;
  permissionBusy: any;
  permissionNote: string | null;
  pickImportFile: (...args: any[]) => any;
  pickVaultDirectory: (...args: any[]) => any;
  pluginAddError: string | null;
  pluginAddReceipt: ProfilePluginAddReceipt | null;
  pluginAdding: any;
  pluginDraft: any;
  previewCleanup: (...args: any[]) => any;
  previewMigration: (...args: any[]) => any;
  probe: ModelProbeReceipt | null;
  probeAdvice: any;
  probeBusy: any;
  probeConnection: (...args: any[]) => any;
  probeError: string | null;
  readyCount: any;
  reclaimOwner: (...args: any[]) => any;
  refresh: (...args: any[]) => any;
  refreshAdmission: (...args: any[]) => any;
  refreshAssets: (...args: any[]) => any;
  refreshAutoInstall: (...args: any[]) => any;
  refreshAvailability: (...args: any[]) => any;
  refreshCaps: (...args: any[]) => any;
  refreshCategories: (...args: any[]) => any;
  refreshDecl: (...args: any[]) => any;
  refreshDiagMeta: (...args: any[]) => any;
  refreshLibrary: (...args: any[]) => any;
  refreshModel: (...args: any[]) => any;
  refreshRules: (...args: any[]) => any;
  refreshScheduler: (...args: any[]) => any;
  refreshSensitiveDict: (...args: any[]) => any;
  refreshVault: (...args: any[]) => any;
  refreshWorking: (...args: any[]) => any;
  removeCategory: (...args: any[]) => any;
  removeModel: (...args: any[]) => any;
  removeProfile: (...args: any[]) => any;
  removeProvider: (...args: any[]) => any;
  removeReceipt: string | null;
  removingProfile: string | null;
  renameBusy: any;
  renameDraft: any;
  renameReceipt: string | null;
  renamingProfile: string | null;
  repairAssets: (...args: any[]) => any;
  repairReceipt: ProfileAssetsRepairReceipt | null;
  repairing: any;
  restoreFromTrash: (...args: any[]) => any;
  restoreReceipt: string | null;
  restoreRules: (...args: any[]) => any;
  restoringTrash: string | null;
  revokeAll: (...args: any[]) => any;
  rules: ProfileRulesView | null;
  rulesBusy: any;
  rulesError: string | null;
  rulesNote: string | null;
  rulesText: any;
  saveArtifactRoot: (...args: any[]) => any;
  saveAvailability: (...args: any[]) => any;
  saveBindings: (...args: any[]) => any;
  saveCategory: (...args: any[]) => any;
  saveDecl: (...args: any[]) => any;
  saveLibraryRoot: (...args: any[]) => any;
  saveModel: (...args: any[]) => any;
  saveRename: (...args: any[]) => any;
  saveRules: (...args: any[]) => any;
  saveSensitiveDict: (...args: any[]) => any;
  saveWorkingRoot: (...args: any[]) => any;
  savedOverlay: any;
  scaffoldSkill: (...args: any[]) => any;
  scanVault: (...args: any[]) => any;
  sched: SchedulerSnapshot | null;
  schedBusy: any;
  schedError: string | null;
  schedNote: string | null;
  sensitiveDict: SensitiveDictView | null;
  skillOnDemand: any;
  skillPreinjected: any;
  skillSourceBusy: any;
  skillSourceName: any;
  startRename: (...args: any[]) => any;
  stopEngine: (...args: any[]) => any;
  tab: SettingsTab;
  toggleBinding: (...args: any[]) => any;
  togglePlugin: (...args: any[]) => any;
  trash: ProfileTrashEntry[];
  updateCurrent: (...args: any[]) => any;
  updateModel: (...args: any[]) => any;
  vaultAria: any;
  vaultBusy: any;
  vaultError: string | null;
  vaultMessage: string | null;
  vaultScan: KnowledgeVaultScan | null;
  vaultSkipped: any;
  vaultStatus: KnowledgeVaultRootStatus | null;
  view: ModelSettingsView | null;
  workingBusy: any;
  workingError: string | null;
  workingInfo: WorkingRootInfo | null;
  workingInput: any;
  workingMessage: string | null;
  workingSaveError: string | null;
  setTab: (...args: any[]) => any;
  setInfo: (...args: any[]) => any;
  setEventsView: (...args: any[]) => any;
  setIntegrityView: (...args: any[]) => any;
  setDiagBusy: (...args: any[]) => any;
  setDiagError: (...args: any[]) => any;
  setInfoError: (...args: any[]) => any;
  setInput: (...args: any[]) => any;
  setBusy: (...args: any[]) => any;
  setMessage: (...args: any[]) => any;
  setError: (...args: any[]) => any;
  setLibraryInfo: (...args: any[]) => any;
  setLibraryError: (...args: any[]) => any;
  setLibraryInput: (...args: any[]) => any;
  setLibraryBusy: (...args: any[]) => any;
  setLibraryMessage: (...args: any[]) => any;
  setLibrarySaveError: (...args: any[]) => any;
  setWorkingInfo: (...args: any[]) => any;
  setWorkingError: (...args: any[]) => any;
  setWorkingInput: (...args: any[]) => any;
  setWorkingBusy: (...args: any[]) => any;
  setWorkingMessage: (...args: any[]) => any;
  setWorkingSaveError: (...args: any[]) => any;
  setMigrationPreview: (...args: any[]) => any;
  setMigrationReport: (...args: any[]) => any;
  setMigrationError: (...args: any[]) => any;
  setMigrationBusy: (...args: any[]) => any;
  setMigrationConfirmed: (...args: any[]) => any;
  setCleanupPreview: (...args: any[]) => any;
  setCleanupReport: (...args: any[]) => any;
  setCleanupError: (...args: any[]) => any;
  setCleanupBusy: (...args: any[]) => any;
  setCleanupConfirmed: (...args: any[]) => any;
  setAvailabilityDraft: (...args: any[]) => any;
  setAvailabilityBusy: (...args: any[]) => any;
  setAvailabilityNote: (...args: any[]) => any;
  setAvailabilityError: (...args: any[]) => any;
  setVaultStatus: (...args: any[]) => any;
  setVaultScan: (...args: any[]) => any;
  setVaultBusy: (...args: any[]) => any;
  setVaultMessage: (...args: any[]) => any;
  setVaultError: (...args: any[]) => any;
  setFacts: (...args: any[]) => any;
  setFactsError: (...args: any[]) => any;
  setFactsLoading: (...args: any[]) => any;
  setPermissionBusy: (...args: any[]) => any;
  setPermissionNote: (...args: any[]) => any;
  setBlocked: (...args: any[]) => any;
  setView: (...args: any[]) => any;
  setForm: (value: ModelSettings | ((prev: ModelSettings) => ModelSettings)) => void;
  setEditing: (...args: any[]) => any;
  setApiKey: (...args: any[]) => any;
  setModelBusy: (...args: any[]) => any;
  setModelNote: (...args: any[]) => any;
  setModelError: (...args: any[]) => any;
  setProbe: (...args: any[]) => any;
  setProbeBusy: (...args: any[]) => any;
  setProbeError: (...args: any[]) => any;
  setDecl: (...args: any[]) => any;
  setDeclText: (...args: any[]) => any;
  setDeclBusy: (...args: any[]) => any;
  setDeclNote: (...args: any[]) => any;
  setDeclError: (...args: any[]) => any;
  setDeclStandard: (...args: any[]) => any;
  setRules: (...args: any[]) => any;
  setRulesText: (...args: any[]) => any;
  setRulesBusy: (...args: any[]) => any;
  setRulesNote: (...args: any[]) => any;
  setRulesError: (...args: any[]) => any;
  setSensitiveDict: (...args: any[]) => any;
  setDictEntries: (value: SensitiveEntryDraft[] | ((prev: SensitiveEntryDraft[]) => SensitiveEntryDraft[])) => void;
  setDictBlocklist: (value: SensitiveBlockTerm[] | ((prev: SensitiveBlockTerm[]) => SensitiveBlockTerm[])) => void;
  setDictBusy: (...args: any[]) => any;
  setDictNote: (...args: any[]) => any;
  setDictError: (...args: any[]) => any;
  setBindingDraft: (...args: any[]) => any;
  setBindingBusy: (...args: any[]) => any;
  setBindingNote: (...args: any[]) => any;
  setBindingError: (...args: any[]) => any;
  setSkillSourceName: (...args: any[]) => any;
  setSkillSourceBusy: (...args: any[]) => any;
  setCaps: (...args: any[]) => any;
  setCapsBusy: (...args: any[]) => any;
  setCapsNote: (...args: any[]) => any;
  setCapsError: (...args: any[]) => any;
  setDiagMeta: (...args: any[]) => any;
  setDiagRoutes: (...args: any[]) => any;
  setDiagMetaBusy: (...args: any[]) => any;
  setDiagMetaError: (...args: any[]) => any;
  setAssets: (...args: any[]) => any;
  setAssetsBusy: (...args: any[]) => any;
  setAssetsError: (...args: any[]) => any;
  setAssetsNote: (...args: any[]) => any;
  setInstalling: (...args: any[]) => any;
  setInstallReceipts: (...args: any[]) => any;
  setPluginDraft: (...args: any[]) => any;
  setPluginAdding: (...args: any[]) => any;
  setPluginAddReceipt: (...args: any[]) => any;
  setPluginAddError: (...args: any[]) => any;
  setRepairing: (...args: any[]) => any;
  setRepairReceipt: (...args: any[]) => any;
  setCustomProfiles: (...args: any[]) => any;
  setRemovingProfile: (...args: any[]) => any;
  setRemoveReceipt: (...args: any[]) => any;
  setRenamingProfile: (...args: any[]) => any;
  setRenameDraft: (...args: any[]) => any;
  setRenameBusy: (...args: any[]) => any;
  setRenameReceipt: (...args: any[]) => any;
  setTrash: (...args: any[]) => any;
  setRestoringTrash: (...args: any[]) => any;
  setRestoreReceipt: (...args: any[]) => any;
  setExportingProfile: (...args: any[]) => any;
  setBundles: (...args: any[]) => any;
  setMigrateReceipt: (...args: any[]) => any;
  setImportBusy: (...args: any[]) => any;
  setImportConflict: (...args: any[]) => any;
  setImportNameDraft: (...args: any[]) => any;
  setParked: (...args: any[]) => any;
  setAutoInstall: (...args: any[]) => any;
  setAutoInstallBusy: (...args: any[]) => any;
  setCategories: (...args: any[]) => any;
  setCatDrafts: (value: Record<string, { label: string; folder: string; vault: string; }> | ((prev: Record<string, { label: string; folder: string; vault: string; }>) => Record<string, { label: string; folder: string; vault: string; }>)) => void;
  setCatBusy: (...args: any[]) => any;
  setCatNote: (...args: any[]) => any;
  setCatError: (...args: any[]) => any;
  setCatInit: (...args: any[]) => any;
  setNewCatLabel: (...args: any[]) => any;
  setNewCatFolder: (...args: any[]) => any;
  setSched: (...args: any[]) => any;
  setSchedError: (...args: any[]) => any;
  setSchedBusy: (...args: any[]) => any;
  setSchedNote: (...args: any[]) => any;
  setPendingKey: (value: number | ((prev: number) => number)) => void;
  setChannelView: (...args: any[]) => any;
  setChannelError: (...args: any[]) => any;
}
