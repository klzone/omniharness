// IPC-1 客户端：UI 只管调用 Rust 宿主暴露的 Tauri 命令 / 事件。
//
// UI 不接触 IPC-2，不接触 ACP，不接触 DSH。
//
// 实现按域拆分到 ./api/*，本文件只保留原有导出签名，调用方零改动：
//   engineFactsCache  端点事实与模型候选缓存（OD-ARCH-041）
//   host              引擎生命周期 / 任务提交轮询 / 审批提问 / 会话管理
//   modelRoute        思考档位预检与知识库暂存视图类型（OD-ARCH-175 / OD-KB-202）
//   shell             平台命令（工作记录 / 任务 / 知识库 / 读书 / 写作 / Profile 等）
//   pendingWrites     待确认写操作（OD-ARCH-046）
//   scheduler         应用运行期调度（OD-ARCH-046）
//   consolidation     每日整理（OD-GROW-301 G4）
//   habits            习惯整理命令（OD-GROW-301 G5）
//   events            事件订阅与系统动作

export { invalidateEngineFactsCache } from "./api/engineFactsCache";
export { host } from "./api/host";
export {
  type KnowledgeStagingDiscardReport,
  type KnowledgeStagingList,
  type KnowledgeSyncReport,
  type ModelRouteEffortEvidence,
  type ModelRouteEffortPlan,
  type StagedKnowledgeCard,
  planModelRouteEffort,
} from "./api/modelRoute";
export { shell } from "./api/shell";
export { pendingWrites } from "./api/pendingWrites";
export { scheduler } from "./api/scheduler";
export {
  type ConsolidationApplyResult,
  type ConsolidationCollectResult,
  type ConsolidationConfig,
  type ConsolidationDigestStats,
  type ConsolidationTick,
  type HabitCuratorEntry,
  type HabitCuratorReport,
  type HabitQuoteAuditItem,
  type HabitQuoteAuditReport,
  consolidation,
} from "./api/consolidation";
export { habits } from "./api/habits";
export {
  onProfileDeclSaved,
  onProfilePlugins,
  onProfileRegistryChanged,
  onTaskEvent,
  openExternalUrl,
} from "./api/events";
