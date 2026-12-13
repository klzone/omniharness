// 宿主事件订阅与系统动作（IPC-1 事件桥）。

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ProfileDeclSavedEvent,
  ProfilePluginsAutofillEvent,
  TaskEvent,
} from "../types";

import { normalizeError } from "./shared";

/** 订阅宿主转发上来的任务事件流。 */
export function onTaskEvent(
  handler: (event: TaskEvent) => void,
): Promise<UnlistenFn> {
  return listen<TaskEvent>("omni://task-event", (e) => handler(e.payload));
}

/**
 * 订阅后台自动补装插件的结束事件（OD-ARCH-121）。
 *
 * 切换命令只负责「已在后台开始」，装完（或失败）才从这条事件回报；
 * 前端据此清掉缺件卡或刷新为「仍缺哪些」。
 */
export function onProfilePlugins(
  handler: (event: ProfilePluginsAutofillEvent) => void,
): Promise<UnlistenFn> {
  return listen<ProfilePluginsAutofillEvent>("omni://profile-plugins", (e) =>
    handler(e.payload),
  );
}

/**
 * 订阅「设置页保存了场景声明」（OD-ARCH-123）。
 *
 * 只在**应用内保存**时触发；外部手改 decl.yml 仍走指纹提示、不热重载。
 * 界面收到后必须重读声明，否则用户刚保存完 Dock 还是旧入口。
 */
export function onProfileDeclSaved(
  handler: (event: ProfileDeclSavedEvent) => void,
): Promise<UnlistenFn> {
  return listen<ProfileDeclSavedEvent>("omni://profile-decl", (e) =>
    handler(e.payload),
  );
}

/**
 * 订阅「自定义 Profile 清单变了」（OD-ARCH-125）。
 *
 * 新建、移除、从回收站恢复都会触发。收到后重读一次清单即可；事件本身不带数据。
 */
export function onProfileRegistryChanged(handler: () => void): Promise<UnlistenFn> {
  return listen("omni://profile-registry", () => handler());
}

/**
 * 用系统默认浏览器打开正文里的外部链接（OD-ARCH-081）。
 * 宿主只放行 http / https；其余 scheme 直接返回错误，不会触达系统。
 */
export function openExternalUrl(url: string): Promise<{ ok: boolean; opened: string }> {
  return invoke<{ ok: boolean; opened: string }>("open_external_url", { url }).catch((e) => {
    throw new Error(normalizeError(e));
  });
}

