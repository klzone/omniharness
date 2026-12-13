// 端点事实与模型候选的缓存（OD-ARCH-041）。
//
// 这两项都要让宿主起一个 node 进程（~1-2 秒）：
//   * 端点分类（engine_admission_status → route_classifier）
//   * 模型候选列表（task_list_model_routes → model-routes.mjs）
//
// 场景切换会重新挂载对话区，于是每次切换都重拉一遍——同步执行时还会占住主线程，
// 表现为整页卡住 2-6 秒（实测：首页 → 工作记录页 6.07s，回到首页 3.51s）。
//
// 处置：宿主侧改成异步命令（不占 UI 线程）+ 这里加缓存（不必重复拉）。
// 失效点：改选模型/思考等级后立刻作废（模型与端点都可能变）。

import type { AdmissionStatusResponse, EngineModelCatalog, ModelRouteListing } from "../types";

/** 端点事实的缓存有效期（毫秒）。权限开关的变化由设置页自己刷新。 */
export const ADMISSION_CACHE_MS = 2000;

let admissionCache: { at: number; value: AdmissionStatusResponse } | null = null;
let admissionInflight: Promise<AdmissionStatusResponse> | null = null;

let modelRoutesCache: ModelRouteListing | null = null;
let modelRoutesInflight: Promise<ModelRouteListing> | null = null;

// OD-ARCH-048：模型目录（engine_list_models）也会触达引擎——首次要冷启动 DSH web
// 进程。首页每次挂载都重拉，来回切换场景就会反复等待。目录只在改选模型或通道
// 变化时才会变，因此与模型候选一样缓存到 invalidateEngineFactsCache 为止。
let engineCatalogCache: EngineModelCatalog | null = null;
let engineCatalogInflight: Promise<EngineModelCatalog> | null = null;

export const engineFactsCache = {
  getAdmission: () => admissionCache,
  setAdmission: (value: { at: number; value: AdmissionStatusResponse } | null) => {
    admissionCache = value;
  },
  getAdmissionInflight: () => admissionInflight,
  setAdmissionInflight: (value: Promise<AdmissionStatusResponse> | null) => {
    admissionInflight = value;
  },
  getModelRoutes: () => modelRoutesCache,
  setModelRoutes: (value: ModelRouteListing | null) => {
    modelRoutesCache = value;
  },
  getModelRoutesInflight: () => modelRoutesInflight,
  setModelRoutesInflight: (value: Promise<ModelRouteListing> | null) => {
    modelRoutesInflight = value;
  },
  getCatalog: () => engineCatalogCache,
  setCatalog: (value: EngineModelCatalog | null) => {
    engineCatalogCache = value;
  },
  getCatalogInflight: () => engineCatalogInflight,
  setCatalogInflight: (value: Promise<EngineModelCatalog> | null) => {
    engineCatalogInflight = value;
  },
};

/** 改选模型/思考等级后调用：相关事实与候选都可能变化。 */
export function invalidateEngineFactsCache(): void {
  admissionCache = null;
  admissionInflight = null;
  modelRoutesCache = null;
  modelRoutesInflight = null;
  engineCatalogCache = null;
  engineCatalogInflight = null;
}
