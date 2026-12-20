import { type ReactNode } from "react";
import { SCENES } from "../scenes";
import type {
  CapabilitySkill,
  CapabilityView,
  ModelCategory,
  ModelPermissions,
  ModelProbeReceipt,
  ModelRouteListing,
  ModelSettings,
  ProviderSettings,
  SensitiveBlockTerm,
  SensitiveDictType,
} from "../types";

/** OD-ARCH-181：逐模型手动声明思考档位（DSH 的 7 档）。off 按网关惯用取值 none。 */
export const MODEL_EFFORT_LEVELS: Array<{ key: string; label: string }> = [
  { key: "off", label: "关闭" },
  { key: "minimal", label: "最低" },
  { key: "low", label: "低" },
  { key: "medium", label: "中" },
  { key: "high", label: "高" },
  { key: "xhigh", label: "很高" },
  { key: "max", label: "最高" },
];


export const SOURCE_LABEL: Record<string, string> = {
  user: "你在设置中选择的目录",
  default: "默认目录",
  env_override: "开发/测试隔离变量覆盖（本条设置暂不生效）",
};

/** 设置分页（OD-ARCH-061 S2）。 */
export type SettingsTab =
  | "model"
  | "workspace"
  | "sync"
  | "schedule"
  | "security"
  | "profile"
  | "diagnostics"
  | "about";

export interface SettingsNavItem {
  key: SettingsTab;
  label: string;
  scope: string;
}

export interface SettingsNavGroup {
  title: string;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV_GROUPS: SettingsNavGroup[] = [
  {
    title: "常用配置",
    items: [
      { key: "model", label: "模型与引擎", scope: "服务商 · 默认模型 · 引擎控制" },
      { key: "workspace", label: "存储与目录", scope: "目录 · 知识库 · 模板 · 归档" },
      { key: "sync", label: "双端同步", scope: "Mac 主存储 · 本机备份 · 后台增量" },
      { key: "schedule", label: "排期与提醒", scope: "工作时段 · 心跳提醒" },
    ],
  },
  {
    title: "安全与扩展",
    items: [
      { key: "security", label: "权限与安全", scope: "外联开关 · 红线 · 脱敏 · 审批" },
      { key: "profile", label: "技能与插件", scope: "场景 Skill 绑定 · 插件开关" },
    ],
  },
  {
    title: "高级",
    items: [
      { key: "diagnostics", label: "高级与诊断", scope: "配置解释 · 体检 · Profile 资产" },
      { key: "about", label: "软件信息", scope: "版本 · 更新 · GitHub" },
    ],
  },
];

export const SETTINGS_TABS: SettingsNavItem[] = SETTINGS_NAV_GROUPS.flatMap((g) => g.items);

// 类别只区分“本机回环 / 非回环”，不承诺组织归属。
export const CATEGORY_LABEL: Record<ModelCategory, string> = {
  local: "本机回环",
  private: "非回环 · 私有/链路本地地址",
  public: "非回环 · 公网地址",
  unknown: "无法确认",
};

export const API_CHOICES: Array<{ value: string; label: string }> = [
  { value: "openai-completions", label: "openai-completions（兼容 /chat/completions）" },
  { value: "openai-responses", label: "openai-responses（兼容 /responses）" },
  { value: "anthropic-messages", label: "anthropic-messages（Anthropic 原生）" },
];

export const SENSITIVE_TYPE_CHOICES: Array<{ value: SensitiveDictType; label: string }> = [
  { value: "PERSON", label: "人名" },
  { value: "BRANCH", label: "分支机构" },
  { value: "ORG", label: "机构" },
  { value: "CUSTOM", label: "自定义" },
];

export const BLOCK_CATEGORY_CHOICES: Array<{
  value: SensitiveBlockTerm["category"];
  label: string;
}> = [
  { value: "political", label: "政治" },
  { value: "porn", label: "色情" },
  { value: "leader", label: "人物" },
  { value: "custom", label: "自定义" },
];

/** 编辑草稿：alias 在输入框里是逗号分隔的一行文本，保存时才拆成数组。 */
export type SensitiveEntryDraft = {
  type: SensitiveDictType;
  value: string;
  aliases: string;
};

/** 工作日取值与宿主一致：1=周一 … 7=周日。 */
export const WEEKDAY_CHOICES: Array<{ value: number; label: string }> = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 7, label: "周日" },
];

export const EFFORT_CHOICES: Array<{ value: string; label: string }> = [
  { value: "default", label: "跟随模型默认" },
  { value: "low", label: "低（快、省）" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "max", label: "最高" },
];

export const PERMISSION_ITEMS: Array<{
  key: keyof ModelPermissions;
  title: string;
  detail: string;
}> = [
  {
    key: "local",
    title: "本机模型",
    detail: "模型跑在你自己这台电脑上，内容不往外发。这一项最安全，可以放心开。",
  },
  {
    key: "private",
    title: "局域网 / 单位内网",
    detail:
      "地址不是本机，也不是公网，通常是单位内网或家里的局域网。但从地址看不出它到底属于谁、中途会不会转到别处，开之前请自己确认这个模型的授权和数据去向。",
  },
  {
    key: "public",
    title: "公网模型服务",
    detail:
      "指的是互联网上的模型服务（如各家云 API）。内容会发到你电脑以外，可能经过单位代理，也可能出境。开之前请自己确认这家服务商的授权和数据去向。",
  },
];

/** 连接测试的失败归类 → 给用户看的下一步（只描述可做的事）。 */
export const PROBE_LABEL: Record<string, string> = {
  ok: "连接成功",
  auth: "鉴权失败",
  network: "连不上",
  format: "地址能连上，但返回的不是可读的模型列表",
  unsupported: "该协议不支持列模型",
  local: "本机 DSH 侧的问题",
};

/** 这次探测到底用了哪把密钥（OD-ARCH-065 S1 的三态口径）。 */
export const KEY_SOURCE_LABEL: Record<string, string> = {
  stored: "沿用该提供商已保存的密钥",
  input: "使用本次输入的新密钥（不保存）",
  none: "没有带密钥",
};

/**
 * 把宿主返回的探测原文细分到可操作提示（OD-ARCH-173 S4）。
 *
 * 宿主只给 ok/auth/network/format/unsupported/local 六类；402 额度、403 档位限制、
 * 404 路径/模型在这六类里没有独立归类。这里只读原文里的状态码与 DSH 错误串，
 * 不重写底层原因。block 表示“能确定这份配置不可用”，只在保存动作上阻止。
 */
export function probeGuidance(probe: ModelProbeReceipt): {
  block: boolean;
  text: string;
} | null {
  if (probe.ok) return null;
  const lower = probe.message.toLowerCase();
  if (lower.includes("insufficient_balance") || lower.includes("answered 402")) {
    return {
      block: true,
      text: "额度不足（402）：账号余额或套餐额度不足。请充值或换用有余量的账号后再保存。",
    };
  }
  if (
    lower.includes("tier_request_kind_not_entitled") ||
    lower.includes("answered 403")
  ) {
    return {
      block: true,
      text: "无权限（403）：当前账号或套餐无权使用这个模型/请求类型。请换模型或升级套餐后再保存。",
    };
  }
  if (
    lower.includes("check the api key") ||
    lower.includes("answered 401") ||
    lower.includes("missing_credential") ||
    lower.includes("invalid_credential")
  ) {
    return {
      block: true,
      text: "认证失败（401）：API Key 不对、过期或没有配置。请填写密钥、确认凭据引用名后再保存。",
    };
  }
  if (lower.includes("answered 404") || lower.includes("answered 405")) {
    return {
      block: false,
      text: "端点或模型不存在（404/405）：检查接口地址是否少了/多了 /v1，或模型 id 是否拼错；本次仍按当前配置保存。",
    };
  }
  return null;
}

/**
 * 从 DSH 配置转储里读某个模型显式声明的思考档位（`reasoningEfforts`）。
 *
 * 返回 `null` 表示没有声明（DSH 可能回退到内置目录，宿主不知道能力）；
 * 返回空数组表示声明 `false`（不支持思考）；非空数组是声明过的档位。
 */
export function declaredEffortsFromRoutes(
  listing: ModelRouteListing | null,
  provider: string,
  model: string,
): string[] | null {
  if (!listing?.ok) return null;
  for (const profile of listing.profiles) {
    const route = profile.providers.find((p) => p.id === provider);
    const entry = route?.modelEntries?.find((m) => m["id"] === model);
    if (!entry) continue;
    const raw = entry["reasoningEfforts"];
    if (raw === false) return [];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return Object.keys(raw as Record<string, unknown>);
    }
  }
  return null;
}

/** 只改内存里的默认提供商档位；写盘仍走宿主校验。 */
export function withProviderEffort(
  settings: ModelSettings,
  provider: string,
  effort: string,
): ModelSettings {
  return {
    ...settings,
    providers: settings.providers.map((p) =>
      p.provider === provider ? { ...p, reasoning_effort: effort } : p,
    ),
  };
}

/** 卡片头：左侧标题与状态摘要，右侧主操作。 */
export function CardHead({
  title,
  status,
  children,
}: {
  title: string;
  status?: string | null;
  children?: ReactNode;
}) {
  return (
    <div className="card-head">
      <div className="card-head-main">
        <h2 className="pane-title">{title}</h2>
        {/* 状态行是这一页唯一的进度信号，读屏与验收脚本都靠它；
            没有 `role="status"` 时 WebKit 的无障碍树会把它当成装饰性文本丢掉。 */}
        {status ? (
          <p className="card-status mono" role="status" aria-live="polite">
            {status}
          </p>
        ) : null}
      </div>
      {children ? <div className="actions card-head-actions">{children}</div> : null}
    </div>
  );
}

/** 提示词分段标签（与 scripts/diagnose-omnidesk.py 的归类同名）。 */
export const PROMPT_BUCKET_LABEL: Record<string, string> = {
  base: "DSH 底座",
  persona: "角色前缀",
  "web-search": "检索规则",
  "ptc-runtime": "PTC 运行时",
  "professional-rules": "纪律规则",
  "harness-guidance": "DSH 引导",
  "tool-guidance": "工具说明",
  other: "其余段落",
};

/** 分段来源：便于回答“这段提示词是谁加的”。 */
export const PROMPT_BUCKET_SOURCE: Record<string, string> = {
  base: "DSH 内置",
  persona: "Profile preset",
  "web-search": "DSH 检索插件",
  "ptc-runtime": "DSH PTC 注入",
  "professional-rules": "Profile preset",
  "harness-guidance": "DSH 内置",
  "tool-guidance": "DSH 工具说明",
  other: "会话 system 段",
};

/** 会话注入来源标签；只显示字符数，不显示内容。 */
export const INJECTED_LABEL: Record<string, string> = {
  user: "用户输入",
  "runtime-context": "运行上下文",
  "skill-catalog": "Skill 目录",
  "time-context": "时间上下文",
  other: "其它注入",
};

export function formatChars(value: number): string {
  return value.toLocaleString("zh-CN") + " 字符";
}

/** 一条只读元数据：值 + 来源，不拆成两个互相猜测的字段。 */
export function MetaRow({ label, value, source }: { label: string; value: string; source?: string }) {
  return (
    <div className="record-item">
      <span className="mono">{label}</span>
      <p className="hint">
        {value}
        {source ? " · " + source : null}
      </p>
    </div>
  );
}

/** 场景键 → 用户看得懂的名字；未知键原样显示，不猜。 */
export function sceneLabel(key: string): string {
  // OD-ARCH-108：工作记录场景按流程拆了绑定，标签要让人看出是哪一条流程。
  if (key === "weekly-note") return SCENES.weekly.label + " · 记录";
  if (key === "weekly-report") return SCENES.weekly.label + " · 周期复盘";
  if (key === "weekly" || key === "writing" || key === "project") {
    return SCENES[key].label;
  }
  return key;
}

/**
 * 绑定页固定列出的场景（OD-ARCH-129）。
 *
 * 与场景注册表和 OD-ARCH-108 的流程拆分一致：工作记录一条场景级绑定，
 * 再加「随手记 / 周报」两条流程级绑定，另外两个场景各一条。
 * 用户手写的其它场景键不会被丢掉——保存时原样带回去。
 */
export type BindingScene =
  | "weekly"
  | "weekly-note"
  | "weekly-report"
  | "writing"
  | "project";

export const BINDING_SCENES: BindingScene[] = [
  "weekly",
  "weekly-note",
  "weekly-report",
  "writing",
  "project",
];

/** 每个场景最多绑定的 Skill 数，与宿主 validate 的上限一致。 */
export const MAX_BINDINGS_PER_SCENE = 3;

/** 一句人话说明这条绑定管什么，避免用户对着键名猜。 */
export const BINDING_SCENE_HINTS: Record<BindingScene, string> = {
  weekly: "工作记录的通用底线；随手记 / 周报没单独配时用这一条",
  "weekly-note": "只在你随手记时预注入",
  "weekly-report": "只在生成周报时预注入",
  writing: "文案写作对话的底线",
  project: "项目跟进对话的底线",
};

/**
 * 当前 Profile 的 Skill 作用域说明（OD-ARCH-107）。
 *
 * 这一页列的是磁盘上的 Skill 目录——所有 Profile 共用一份。真正决定「这次会预注入
 * 什么」的是 Profile 规则包里的 skill_bindings。两者必须分开讲，否则切了 Profile
 * 页面看着一模一样，用户没法判断到底加载了什么。
 */
export function SkillScopeSummary({ caps }: { caps: CapabilityView }) {
  if (caps.standard) {
    return (
      <p className="hint" data-testid="skill-scope-standard">
        当前是<strong>基础标准</strong>：不挂业务场景，因此<strong>不预注入任何 Skill</strong>。
        下面列出的 Skill 仍可由模型在处理任务时按需加载。
      </p>
    );
  }
  if (caps.rules_error) {
    return (
      <p className="hint" data-testid="skill-scope-broken">
        规则包读取失败（{caps.rules_error}），因此现在没有任何场景 Skill 会被预注入。
        修好规则文件后回到这一页重新读取即可。
      </p>
    );
  }
  if (!caps.rules_loaded) {
    return (
      <p className="hint" data-testid="skill-scope-empty">
        当前 Profile 没有规则包，因此不预注入任何 Skill。
        下面列出的 Skill 仍可由模型按需加载。
      </p>
    );
  }
  return (
    <p className="hint" data-testid="skill-scope-bound">
      当前规则包属于 <strong>{caps.rules_profile ?? "未命名"}</strong>：
      共 <strong>{caps.preinjected.length}</strong> 个 Skill 会被预注入（按场景去重），
      它们会在对应场景开始时随提示词一起发出；
      其余 Skill 只在模型需要时自行加载。同一场景里的不同流程（如随手记与周报）
      各绑自己的底线技能，不会互相带上。
    </p>
  );
}

/** 一条 Skill：名称、说明、绑定场景。 */
export function SkillRow({ skill }: { skill: CapabilitySkill }) {
  return (
    <div className="provider-item" data-testid={"skill-row-" + skill.id}>
      <span className="name">{skill.name}</span>
      <span className="sub">{skill.description ?? "（没有说明）"}</span>
      <span className="sub">
        {skill.modified_at
          ? "最近修改 " + new Date(skill.modified_at * 1000).toLocaleDateString()
          : "修改时间未知"}
      </span>
      {skill.bindings.length > 0 ? (
        <span className="skill-tags">
          {skill.bindings.map((b) => (
            <span
              className={b.effective ? "skill-tag on" : "skill-tag"}
              key={b.scene}
              data-testid={"skill-tag-" + skill.id + "-" + b.scene}
            >
              {sceneLabel(b.scene)}
              {b.effective ? "" : "（超出预注入上限，不注入）"}
              {b.resolved ? "" : " · 正文缺失"}
            </span>
          ))}
        </span>
      ) : null}
    </div>
  );
}

/** 新建配置时的空白档案（不预填任何真实端点或密钥）。 */
export function blankSettings(): ModelSettings {
  return {
    schema: "omnidesk.model-settings.v2",
    providers: [],
    default: { provider: "", model: "" },
    // 旧版遗留字段：宿主已不再按秒数收尾，这里写入默认值只为保持旧配置结构完整。
    task_timeout_seconds: 300,
    // 旧版遗留字段：同上，不再参与任何超时判断。
    search_task_timeout_seconds: 600,
  };
}

/** 新加一个提供商的空白档案。 */
export function blankProvider(): ProviderSettings {
  return {
    provider: "",
    display_name: "",
    base_url: "",
    api: "openai-completions",
    api_key_ref: "",
    models: [{ id: "", name: "", contextWindow: null }],
    reasoning_effort: "default",
    thinking_mode: "auto",
  };
}

/** Profile 资产分组（OD-ARCH-109）：配置类在前，Skill / 插件在后，和落盘位置无关。 */
export const ASSET_GROUPS: Array<{ title: string; kinds: string[] }> = [
  { title: "配置与场景", kinds: ["config", "patch", "decl", "rules"] },
  { title: "Skill", kinds: ["skill"] },
  { title: "插件", kinds: ["plugin"] },
];

/** 资产状态 → 徽标文案与色义。色义沿用软件既有语义，只在小面积色块上体现。 */
export const ASSET_STATUS: Record<
  string,
  { label: string; tone: "ok" | "warn" | "bad" | "neutral" | "info" }
> = {
  ready: { label: "就绪", tone: "ok" },
  unchanged: { label: "已就位", tone: "ok" },
  created: { label: "已补写", tone: "info" },
  updated: { label: "已更新", tone: "info" },
  stale: { label: "待更新", tone: "warn" },
  drift: { label: "已修改未覆盖", tone: "warn" },
  missing: { label: "缺失", tone: "bad" },
  missing_source: { label: "源缺失", tone: "bad" },
  version_mismatch: { label: "版本不符", tone: "warn" },
};

/** 长路径只留末尾两段，完整路径放在悬停说明里。 */
export function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length <= 2 ? path : "…/" + parts.slice(-2).join("/");
}

