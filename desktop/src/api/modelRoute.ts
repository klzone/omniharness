// 模型路由：切换前的思考档位判定（OD-ARCH-175）与知识库暂存视图类型（OD-KB-202）。

import { effortEvidenceFromLoaded } from "../modelEffortEvidence";
import { shell } from "./shell";

/** OD-ARCH-152：workspace/staging/kb → 知识库根的结构化同步报告。 */
export type KnowledgeSyncReport = {
  ok: boolean;
  created: { relative_path: string; title: string; bytes: number }[];
  conflicts: { relative_path: string; reason: string }[];
  errors: { relative_path: string; reason: string }[];
  index_updated: boolean;
  staging_dir: string;
  note: string;
};

/** OD-KB-202：审核页展示的暂存卡（只读视图，正文预览已截断）。 */
export type StagedKnowledgeCard = {
  relative_path: string;
  title: string;
  kind: string;
  chars: number;
  preview: string;
  ready: boolean;
  reason: string;
};

export type KnowledgeStagingList = {
  staging_dir: string;
  cards: StagedKnowledgeCard[];
  errors: { relative_path: string; reason: string }[];
};

export type KnowledgeStagingDiscardReport = {
  removed: string[];
  errors: { relative_path: string; reason: string }[];
};

// OD-ARCH-175：切换前的思考档位判定。预检不再阻断切换：目录不可用、模型未列出
// 或没有声明时照所选档位提交；只有本地能确证「显式档位必败」时才改发 default。
// TODO(OD-ARCH-175 阶段 2)：运行期 UNSUPPORTED_REASONING_EFFORT 的识别与自动回退
// 在 Rust 宿主实现；本阶段不新增 RPC，只返回切换时的 advisory。
const UNDECLARED_EFFORT_ADVISORY = "该模型未声明思考档位，若不支持将自动回退默认档。";
const FALLBACK_EFFORT_ADVISORY = "已按默认思考等级切换（该模型不支持所选档位）。";

export interface ModelRouteEffortPlan {
  /** 实际提交给宿主的档位；情形 3 为 "default"。 */
  submit: string;
  /** 切换成功后应展示给用户的一句话；null 表示无需额外提示。 */
  advisory: string | null;
}

export interface ModelRouteEffortEvidence {
  /** 引擎目录声明的档位；空数组/缺省表示目录没有给出声明。 */
  catalogLevels?: string[] | null;
  /**
   * Profile 里的 reasoningEfforts：
   *   * 缺省：未声明，能力未知；
   *   * false 或空数组：明确声明不支持思考档位；
   *   * 非空数组：声明的档位集合。
   */
  profileLevels?: string[] | false | null;
}

/**
 * OD-ARCH-175 切换预检（纯函数，供 verify 脚本直接断言）。
 *
 * DSH 的归一化模型目录会把「没有 reasoning 声明」和「显式声明为空」都压成
 * efforts: []，因此空目录不能单独当作必败证据；这时再看 Profile 的显式声明。
 * 两处都没有声明就按情形 1 放行，失败交给运行期回退。
 */
export function planModelRouteEffort(
  evidence: ModelRouteEffortEvidence | null,
  requested: string,
): ModelRouteEffortPlan {
  if (requested === "default") {
    return { submit: "default", advisory: null };
  }
  const catalogLevels = evidence?.catalogLevels ?? null;
  if (catalogLevels && catalogLevels.length > 0) {
    if (catalogLevels.includes(requested)) {
      return { submit: requested, advisory: null };
    }
    return { submit: "default", advisory: FALLBACK_EFFORT_ADVISORY };
  }
  const profileLevels = evidence?.profileLevels;
  if (profileLevels === false) {
    return { submit: "default", advisory: FALLBACK_EFFORT_ADVISORY };
  }
  if (Array.isArray(profileLevels)) {
    if (profileLevels.includes(requested)) {
      return { submit: requested, advisory: null };
    }
    return { submit: "default", advisory: FALLBACK_EFFORT_ADVISORY };
  }
  return { submit: requested, advisory: UNDECLARED_EFFORT_ADVISORY };
}

/**
 * 读取切换所需的档位证据：先看引擎目录，空/缺失时再看 Profile 的显式声明。
 * 只读非机密元数据，不发网络请求，不接触凭据。
 */
export async function collectModelEffortEvidence(input: {
  sourceProfile: string;
  provider: string;
  model: string;
}): Promise<ModelRouteEffortEvidence> {
  const catalog = await shell.listEngineModels().catch(() => null);
  const catalogLevels =
    catalog?.available === true
      ? (catalog.models ?? [])
          .find((m) => m.provider === input.provider && m.id === input.model)
          ?.efforts?.map((e) => e.id) ?? null
      : null;
  // 目录给出非空声明时无需再读 Profile；与提交侧/选择器共用同一份解析。
  const listing =
    catalogLevels && catalogLevels.length > 0
      ? null
      : await shell.listModelRoutes().catch(() => null);
  return effortEvidenceFromLoaded({
    catalog,
    routes: listing?.profiles ?? null,
    sourceProfile: input.sourceProfile,
    provider: input.provider,
    model: input.model,
  });
}
