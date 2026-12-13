// 应用运行期调度（OD-ARCH-046）。
//
// 宿主只保存配置并判定是否到点；触发由前端运行期定时器负责，不做常驻进程。

import { invoke } from "@tauri-apps/api/core";
import type {
  HeartbeatScan,
  SchedulerConfig,
  SchedulerSnapshot,
  SchedulerTick,
} from "../types";

import { normalizeError } from "./shared";

/**
 * 应用运行期调度（OD-ARCH-046）。
 *
 * 宿主只保存配置并判定是否到点；触发由前端运行期定时器负责，不做常驻进程。
 */
export const scheduler = {
  getConfig(): Promise<SchedulerSnapshot> {
    return invoke<SchedulerSnapshot>("scheduler_config_get").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  setConfig(config: SchedulerConfig): Promise<SchedulerSnapshot> {
    return invoke<SchedulerSnapshot>("scheduler_config_set", { config }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  tick(): Promise<SchedulerTick> {
    return invoke<SchedulerTick>("scheduler_tick").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  markReviewed(): Promise<SchedulerSnapshot> {
    return invoke<SchedulerSnapshot>("scheduler_mark_reviewed").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  markHeartbeat(): Promise<SchedulerSnapshot> {
    return invoke<SchedulerSnapshot>("scheduler_mark_heartbeat").catch((e) => {
      throw new Error(normalizeError(e));
    });
  },

  /** 只做本地确定性扫描，不调模型、不写文件。 */
  heartbeatScan(inputText: string, today: string | null = null): Promise<HeartbeatScan> {
    return invoke<HeartbeatScan>("scheduler_heartbeat_scan", {
      inputText,
      today,
    }).catch((e) => {
      throw new Error(normalizeError(e));
    });
  },
};
