// 写作页的提交级模型设置（OD-WT-812）。
//
// 写作台把「本任务偏好 + 仅本次覆盖 + 引擎会话号」合成一份设置对象，
// 所有写作模型调用点从这里取值，避免每个抽屉各读一遍任务与路由。
// 设置对象整体可空：独立挂载旧写作工作台时退回旧行为（不传模型参数）。

import { createContext, useContext } from "react";

import type { WorkIntentEffortEvidence } from "../modelEffortEvidence";

export interface WritingSubmitSettings {
  /** 任务级或仅本次覆盖的 provider；null = 跟随引擎当前路由。 */
  provider: string | null;
  model: string | null;
  /** 显式档位；null = 跟随模型默认。仅在有 provider/model 时有效。 */
  reasoningEffort: string | null;
  /** 档位证据；api.ts 提交前最后一道门用。 */
  effortEvidence: WorkIntentEffortEvidence | null;
  /** 同一稿件固定续接的引擎会话号；null = 新建会话。 */
  engineSessionId: string | null;
  /** 宿主回执里的新会话号，写作台记下后供后续调用续接。 */
  onEngineSession?: (sessionId: string) => void;
  /** 一次提交已经开始；用于把「仅本次」覆盖用掉。 */
  onSubmitStarted?: () => void;
}

export const EMPTY_WRITING_SUBMIT_SETTINGS: WritingSubmitSettings = {
  provider: null,
  model: null,
  reasoningEffort: null,
  effortEvidence: null,
  engineSessionId: null,
};

export const WritingSubmitSettingsContext = createContext<WritingSubmitSettings>(
  EMPTY_WRITING_SUBMIT_SETTINGS,
);

export function useWritingSubmitSettings(): WritingSubmitSettings {
  return useContext(WritingSubmitSettingsContext);
}
