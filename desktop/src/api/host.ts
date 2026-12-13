// 引擎与宿主核心命令客户端（IPC-1）：引擎生命周期、任务提交/轮询、审批与提问、会话管理。
//
// 「任务外壳客户端（IPC-1）」的注释随原文件保留：这些命令只涉及 OmniDesk 自己的概念，
// 不接触引擎或 DSH。

import { invoke } from "@tauri-apps/api/core";
import { currentEngineSubmitDecision } from "../engineAdmission";
import { gatedReasoningEffort, type WorkIntentEffortEvidence } from "../modelEffortEvidence";
import type {
  AdmissionStatusResponse,
  ApprovalRespondReceipt,
  CancelOutcome,
  EngineDescriptor,
  EngineHealth,
  EnvironmentReport,
  PermissionChangeResponse,
  QuestionAnswerItem,
  QuestionAnswerReceipt,
  SessionFork,
  SessionListing,
  SessionRecovery,
  SubmitTaskReceipt,
  TaskLedgerListing,
  TaskRecovery,
  TaskResult,
  TaskStatus,
} from "../types";
import { ADMISSION_CACHE_MS, engineFactsCache } from "./engineFactsCache";
import { normalizeError } from "./shared";

export const host = {
  describe(): Promise<EngineDescriptor> {
    return invoke<EngineDescriptor>("engine_describe").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 只读描述：引擎未启动/未初始化时返回 null，绝不拉起进程。 */
  describeIfRunning(): Promise<EngineDescriptor | null> {
    return invoke<EngineDescriptor | null>("engine_describe_if_running").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 运行时依赖体检（OD-ARCH-134）：只读探测 node / python 是否就绪。
   *
   * 启动页只在 `ok === false` 时显示「环境检查」，把安装入口摆到用户面前；
   * 依赖齐全时这次调用不产生任何界面变化。
   */
  environmentCheck(): Promise<EnvironmentReport> {
    return invoke<EnvironmentReport>("environment_check").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  health(): Promise<EngineHealth> {
    return invoke<EngineHealth>("engine_health").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 只读：当前端点类别与用户授权的可核实事实。准入关闭时也可调用。
   *
   * 带短缓存（OD-ARCH-041）：宿主要起 node 进程分类端点（~1-2 秒），
   * 场景切换时反复拉取会卡住界面。失效点见 invalidateEngineFactsCache。
   */
  admissionStatus(): Promise<AdmissionStatusResponse> {
    const now = Date.now();
    const cached = engineFactsCache.getAdmission();
    if (cached && now - cached.at < ADMISSION_CACHE_MS) {
      return Promise.resolve(cached.value);
    }
    let inflight = engineFactsCache.getAdmissionInflight();
    if (!inflight) {
      inflight = invoke<AdmissionStatusResponse>("engine_admission_status")
        .then((value) => {
          engineFactsCache.setAdmission({ at: Date.now(), value });
          return value;
        })
        .catch((e) => {
          throw new Error(normalizeError(e));
        })
        .finally(() => {
          engineFactsCache.setAdmissionInflight(null);
        });
      engineFactsCache.setAdmissionInflight(inflight);
    }
    return inflight;
  },

  /**
   * 停止引擎进程（OD-ARCH-022 恢复路径）。
   * 权限变更未能确认旧引擎停止时会置位屏障并拒绝新提交；确认停止后屏障自动清除。
   */
  shutdownEngine(): Promise<{
    forced_terminate: boolean;
    process_exit_code: number | null;
    note: string;
  }> {
    return invoke<{ forced_terminate: boolean; process_exit_code: number | null; note: string }>(
      "engine_shutdown",
    ).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 显式接管数据根（2026-11-30 用户反馈）。
   *
   * 只在启动时被上一个实例的登记挡住、用户确认旧实例已不再使用时调用。
   * 宿主按 owner.json 核验身份后回收遗留引擎与 DSH 子进程，并删除登记；
   * 身份无法核验时返回错误，不做进程名模糊扫描。
   */
  reclaimForeignEngine(): Promise<{
    status: string;
    action: string;
    note: string;
    engine_state_dir: string;
  }> {
    return invoke<{
      status: string;
      action: string;
      note: string;
      engine_state_dir: string;
    }>("engine_reclaim_foreign_owner").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 宿主侧文件选择框（OD-HARDEN-2043）：选中的路径已在宿主登记，可直接读取。 */
  pickFiles(options: {
    title?: string;
    filters?: { name: string; extensions: string[] }[];
    multiple?: boolean;
  }): Promise<string[]> {
    return invoke<string[]>("host_pick_files", {
      title: options.title,
      filters: options.filters,
      multiple: options.multiple ?? false,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 宿主侧目录选择框；取消返回 null。 */
  pickDirectory(title?: string): Promise<string | null> {
    return invoke<string | null>("host_pick_directory", { title }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 开启/关闭某一类端点的模型权限；未知类别由宿主拒绝。 */
  setModelPermission(
    category: "local" | "private" | "public",
    enabled: boolean,
  ): Promise<PermissionChangeResponse> {
    return invoke<PermissionChangeResponse>("model_permission_set", {
      category,
      enabled,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 一次性撤销全部模型权限。 */
  revokeAllModelPermissions(): Promise<PermissionChangeResponse> {
    return invoke<PermissionChangeResponse>("model_permission_revoke_all").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  submitTask(input: {
    promptText: string;
    intent?: string;
    workspaceDir?: string;
    idempotencyKey?: string;
    /** 用户原始输入（红线扫描对象）；只传用户写/粘贴的内容，不传提示词模板。 */
    userInputText?: string;
    /** 既有引擎会话号（OD-ARCH-034）：给出即续接同一会话（真多轮）；不给则新建。 */
    engineSessionId?: string | null;
    /**
     * 本轮思考档位（OD-ARCH-176）：`off` 等具体档位才下发；null/缺省 = 不显式设置。
     * 由引擎在 session/prompt 前按会话应用，不改桌面覆盖文件、不重启引擎。
     */
    reasoningEffort?: string | null;
    /**
     * 档位证据（OD-ARCH-178）：目录 + Profile 两层声明。只有证据明确支持所选
     * 档位时才下发；缺省、未声明或证据不含该档位时，api 层静默降级为 null。
     * 这是提交链的最后一道门，调用方漏传证据也不会把未证明的档位带进 DSH。
     */
    effortEvidence?: WorkIntentEffortEvidence | null;
    /** 与档位一起下发的当前路由；缺一则引擎不改档位。 */
    provider?: string | null;
    model?: string | null;
  }): Promise<SubmitTaskReceipt> {
    // 前端只拦空文本（OD-ARCH-021）；端点类别与授权由宿主按实际配置强制判定。
    const decision = currentEngineSubmitDecision(input.promptText);
    if (!decision.allowed) {
      return Promise.reject(new Error(decision.reason));
    }
    return invoke<SubmitTaskReceipt>("engine_submit_task", {
      promptText: input.promptText,
      intent: input.intent ?? "material_writing",
      workspaceDir: input.workspaceDir ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      userInputText: input.userInputText ?? null,
      engineSessionId: input.engineSessionId ?? null,
      reasoningEffort: gatedReasoningEffort(input.reasoningEffort, input.effortEvidence),
      provider: input.provider ?? null,
      model: input.model ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskStatus(omniTaskId: string): Promise<TaskStatus> {
    return invoke<TaskStatus>("engine_task_status", { omniTaskId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  taskResult(omniTaskId: string): Promise<TaskResult> {
    return invoke<TaskResult>("engine_task_result", { omniTaskId }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  cancelTask(omniTaskId: string, timeoutSeconds = 15): Promise<CancelOutcome> {
    return invoke<CancelOutcome>("engine_cancel_task", {
      omniTaskId,
      timeoutSeconds,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 回传审批决定（OD-ARCH-066）。失败时界面须保留待审批态。 */
  approvalRespond(
    omniTaskId: string,
    approvalId: string,
    allow: boolean,
  ): Promise<ApprovalRespondReceipt> {
    return invoke<ApprovalRespondReceipt>("engine_approval_respond", {
      omniTaskId,
      approvalId,
      allow,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 回传用户对结构化一次性提问的答案（OD-ARCH-088）。
   * 只有宿主返回收据才表示送达；失败时界面保留卡片供重试。
   */
  questionAnswer(
    omniTaskId: string,
    questionId: string,
    answers: QuestionAnswerItem[],
  ): Promise<QuestionAnswerReceipt> {
    return invoke<QuestionAnswerReceipt>("engine_question_answer", {
      omniTaskId,
      questionId,
      answers,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 会话清单（只含元数据）。需要启动引擎，宿主准入关闭时会直接拒绝。
   * 只读：不修改来源会话文件或注册表。
   */
  listSessions(input?: {
    cwd?: string | null;
    afterCursor?: string | null;
  }): Promise<SessionListing> {
    return invoke<SessionListing>("engine_list_sessions", {
      cwd: input?.cwd ?? null,
      afterCursor: input?.afterCursor ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 重开既有会话。恢复会话不等于恢复任务，不触发任何重放。 */
  recoverSession(
    engineSessionId: string,
    workspaceToken: string | null,
  ): Promise<SessionRecovery> {
    return invoke<SessionRecovery>("engine_recover_session", {
      engineSessionId,
      workspaceToken,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /**
   * 会话分支（DSH 原生 session/fork）：按精确轮次序号建一条子会话。
   * `atSeq` 是本轮 turn/end 的会话事件序号；缺省时由引擎取最近一个完整轮次。
   * 失败原样抛给界面，不退回本地重放。
   */
  forkSession(engineSessionId: string, atSeq?: number | null): Promise<SessionFork> {
    return invoke<SessionFork>("engine_fork_session", {
      engineSessionId,
      atSeq: atSeq ?? null,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** OmniDesk 自己落盘的任务台账元数据（不含正文）。 */
  taskRecords(limit = 100): Promise<TaskLedgerListing> {
    return invoke<TaskLedgerListing>("engine_task_records", { limit }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },

  /** 重启后重建可证实状态；没有终态证据的任务返回 unknown，且不重放。 */
  recoverTask(omniTaskId: string): Promise<TaskRecovery> {
    return invoke<TaskRecovery>("engine_recover_task", { omniTaskId }).catch(
      (e) => {
        throw new Error(normalizeError(e));
      },
    );
  },
};
