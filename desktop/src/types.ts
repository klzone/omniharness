// OmniDesk 桌面 UI 与 Rust 宿主之间的归一化类型（IPC-1）。
//
// 重要：这些类型的取值必须与 engine/omnidesk_engine/contract.py 一致。
// 这里**不得**出现任何 ACP / DSH 内部字段名（sessionId、stopReason、
// session/update 等），那些字段封在 Python 引擎适配层内，不越过 IPC-2。
//
// 按域拆分：
//   engine     任务/会话/模型目录（IPC-1 事件与状态）
//   admission  端点准入与模型权限（OD-ARCH-021）
//   taskshell  离线任务外壳（omnidesk-task-shell/1）
//   knowledge  知识库（OD-KB-001 起）
//   worklog    随手记 / 库根 / 线程分类
//   offline    离线流程 / 待确认写操作 / 调度视图
//   writing    写作台（OD-WT-6xx/7xx/8xx）
//   profile    Profile / 模型设置 / 能力管理
//   workrecord 工作记录与周期复盘（OD-WR-302/5xx）
//   worktask   任务 / 候选 / 排期 / 项目（OD-QS-4xx / OD-KM-508）
//   reading    读书与 RSS（OD-READ-001/002）
//   habit      习惯卡（OD-GROW-301）

export * from "./types/common";
export * from "./types/engine";
export * from "./types/admission";
export * from "./types/taskshell";
export * from "./types/knowledge";
export * from "./types/worklog";
export * from "./types/offline";
export * from "./types/writing";
export * from "./types/profile";
export * from "./types/workrecord";
export * from "./types/worktask";
export * from "./types/reading";
export * from "./types/habit";
export * from "./types/sync";
