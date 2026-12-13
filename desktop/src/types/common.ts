// 跨域共享的基础实体类型（workrecord / worktask / writing 三域共用；依赖单向：域文件 → common）。

export type WorkRecordAiStatus = "unanalyzed" | "analyzed" | "failed";

export interface KnowledgeLink {
  id: string;
  reason: string;
  /** 宿主写入时的 UTC ISO8601。 */
  linked_at: string;
}

export interface WorkRecord {
  id: string;
  title: string;
  /** 本地日期，YYYY-MM-DD。 */
  record_date: string;
  /** UTC ISO8601。 */
  created_at: string;
  updated_at: string;
  category: string | null;
  tags: string[];
  source: string | null;
  /** 创建时的原始素材（OD-WR-501）；只读，修订不会改写。 */
  raw_input: string | null;
  /** 原始素材的来源描述，例如「首页对话 2026-11-11 09:30」。 */
  raw_source: string | null;
  /** 随手记的去向标签（OD-WR-310）；普通记录为 null。 */
  destination: string | null;
  ai_analysis_status: WorkRecordAiStatus;
  linked_task_ids: string[];
  draft: boolean;
  /** 关联的知识条目（OD-KM-503）；旧文件缺该字段时为空。 */
  related_knowledge: KnowledgeLink[];
  body: string;
}

export interface ArchiveReceipt {
  ok: boolean;
  target_path: string;
  bytes: number;
  source_sha256: string;
  source_period: string | null;
  already_archived: boolean;
  error: string | null;
}

export type WorkTaskState =
  | "待确认"
  | "待开始"
  | "进行中"
  | "已完成"
  | "已取消"
  | "暂停";

export const WORK_TASK_STATES: readonly WorkTaskState[] = [
  "待确认",
  "待开始",
  "进行中",
  "已完成",
  "已取消",
  "暂停",
];

export type WritingMaterialType =
  | "工作事实"
  | "工作成果"
  | "数据素材"
  | "经验做法"
  | "典型案例"
  | "问题不足"
  | "制度依据"
  | "工作计划"
  | "领导部署"
  | "特色亮点";
