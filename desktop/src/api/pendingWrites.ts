// 待确认写操作（OD-ARCH-046）。
//
// 模型 / 定时任务只能“登记”一条待确认记录，不能直接写成果文件。用户在确认卡片上
// 点“确认”后，由宿主重新从磁盘校验该记录（存在、未过期、未消费、正文一致）才落盘。

import { invoke } from "@tauri-apps/api/core";
import type {
  PendingWriteConfirmReceipt,
  PendingWriteListing,
  PendingWriteView,
} from "../types";

import { normalizeError } from "./shared";

/**
 * 待确认写操作（OD-ARCH-046）。
 *
 * 模型 / 定时任务只能“登记”一条待确认记录，不能直接写成果文件。用户在确认卡片上
 * 点“确认”后，由宿主重新从磁盘校验该记录（存在、未过期、未消费、正文一致）才落盘。
 */
export const pendingWrites = {
  create(input: {
    action: "save_offline";
    source: "model" | "scheduler";
    summary: string;
    impact: string;
    payload: {
      scenario: string;
      title: string;
      markdown: string;
      ai_assisted?: boolean;
    };
  }): Promise<PendingWriteView> {
    return invoke<PendingWriteView>("pending_write_create", {
      request: {
        action: input.action,
        source: input.source,
        summary: input.summary,
        impact: input.impact,
        payload: {
          scenario: input.payload.scenario,
          title: input.payload.title,
          markdown: input.payload.markdown,
          ai_assisted: input.payload.ai_assisted ?? false,
        },
      },
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  list(): Promise<PendingWriteListing> {
    return invoke<PendingWriteListing>("pending_write_list").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  confirm(id: string): Promise<PendingWriteConfirmReceipt> {
    return invoke<PendingWriteConfirmReceipt>("pending_write_confirm", { id }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  reject(id: string): Promise<{ ok: boolean; id: string; status: string }> {
    return invoke<{ ok: boolean; id: string; status: string }>("pending_write_reject", {
      id,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },
};
