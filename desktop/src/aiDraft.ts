// AI 初稿提示词组装。
//
// 刻意不依赖 React、Tauri 或任何传输层：组件与离线验证脚本执行同一份源码。
// 这里只负责把用户输入、材料与规则组成提示词，不读取文件、凭证或模型配置。

interface AiMaterial {
  /** 材料来源文件名（用于提示词与来源记录）。 */
  name: string;
  /** 材料内容的 SHA-256（完整值；写入提示词时只取前 12 位）。 */
  sha256: string;
  /** 材料正文（原样进入提示词，不做解析或改写）。 */
  content: string;
}

interface AiDraftInput {
  /** 界面上的场景名（来自可编辑流程包），只用于提示词开头与结果标注。 */
  sceneLabel: string;
  purpose: string;
  audience: string;
  requirements: string;
  material: string;
  /** 用户在界面**明确选择**的文件材料；内容原样进入提示词。 */
  materials?: AiMaterial[];
  /** 来自可编辑流程包的场景规则；缺省时使用内置默认规则。 */
  sceneRules?: string | null;
  /** 来自可编辑流程包的期望输出章节（每行一个）。 */
  sceneSections?: string | null;
  /**
   * Profile 规则资产里的写作铁律（OD-ARCH-068）。
   *
   * 平台本身不内置任何行业规则：没有加载 Profile 规则时不输出这一段；
   * 传空数组同样不输出。规则文本只来自用户可编辑的规则文件。
   */
  writingRules?: string[] | null;
  /**
   * 当前场景绑定的 Skill 正文（OD-ARCH-082 S4 注入链路）。
   * 为空或未传时不注入此段。
   */
  skills?: Array<{ id: string; content: string }> | null;
}

/**
 * 流程包未提供规则时的内置默认规则。只描述“怎么整理”，不改变任何确定性计算。
 * 注意：这些是**可替换**的场景规则；下方 buildDraftPrompt 里的「写作规则」不可由流程包关闭。
 */
const DEFAULT_SCENE_RULES =
  "按材料目的与受众组织内容：先判断用途与受众，再决定结构；逐项归纳事实，明确区分事实、分析、判断与建议。";

/**
 * 组装写作提示词。
 *
 * 组成：用户输入 + 用户明确选择的材料文件（附文件名与哈希）+ 可编辑的场景规则
 * + 不可关闭的写作规则。只带入用户在界面提供的内容；不声称已读取模板、风格库或历史范例。
 * 事实类内容原样放入，并要求模型不得补造数据、文号、文件名或工作成效。
 */
export function buildDraftPrompt(input: AiDraftInput): string {
  const lines: string[] = [];
  lines.push("你为 OmniDesk 工作台起草一份中文工作材料。");
  lines.push("场景：" + input.sceneLabel.trim());
  lines.push("材料目的：" + (input.purpose.trim() || "（未填写，请先提问）"));
  lines.push("受众：" + (input.audience.trim() || "（未填写，请先提问）"));
  lines.push("明确要求：" + (input.requirements.trim() || "（未填写）"));
  lines.push("");
  lines.push("可用素材（原样提供，除此之外不得补充）：");
  lines.push(input.material.trim() || "（未提供素材）");

  const materials = (input.materials ?? []).filter((m) => m.content.trim().length > 0);
  if (materials.length > 0) {
    lines.push("");
    lines.push("用户明确选择的材料文件（原样提供；不得据此推断文件未写出的内容）：");
    for (const m of materials) {
      lines.push("--- 文件：" + m.name + "（sha256:" + m.sha256.slice(0, 12) + "）---");
      lines.push(m.content.trim());
      lines.push("--- 文件结束 ---");
    }
  }

  const sceneRules = (input.sceneRules ?? "").trim();
  const sceneSections = (input.sceneSections ?? "").trim();
  lines.push("");
  lines.push("场景规则（可在工作台流程包中调整）：");
  lines.push(sceneRules || DEFAULT_SCENE_RULES);
  if (sceneSections) {
    lines.push("");
    lines.push("期望输出章节（每行一个，可在流程包中调整）：");
    lines.push(sceneSections);
  }

  lines.push("");
  const writingRules = (input.writingRules ?? []).map((r) => r.trim()).filter((r) => r.length > 0);
  if (writingRules.length > 0) {
    lines.push("写作规则（来自当前 Profile 规则资产）：");
    writingRules.forEach((rule, idx) => lines.push(`${idx + 1}. ${rule}`));
  }

  const skills = (input.skills ?? []).filter((s) => s.content.trim().length > 0);
  if (skills.length > 0) {
    lines.push("");
    lines.push("配套技能指引（来自当前 Profile 场景绑定）：");
    for (const s of skills) {
      const raw = s.content.trim();
      const trimmed = raw.length <= 2500 ? raw : raw.slice(0, 2500) + "\n…（技能说明已按长度截断）";
      lines.push(`--- 技能：${s.id} ---`);
      lines.push(trimmed);
      lines.push("--- 技能结束 ---");
    }
  }

  lines.push("");
  lines.push(
    "输出：先给结构（章节列表），再给初稿正文；最后列出「待确认事项」和「事实来源」（含所用材料文件名）。",
  );
  return lines.join("\n");
}
