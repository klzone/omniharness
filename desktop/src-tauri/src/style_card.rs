//! 个人写作风格卡存储层（OD-WT-708/709 · GPT Phase 3-1/3-2）。
//!
//! 存储根为 `<work_root>/风格卡/`，每类文稿一张 JSON 卡，另有一张个人通用卡。
//! 文件名使用十二类文稿的 ASCII 代号与通用卡的 `general`（`is_safe_id` 口径），
//! 卡内 `document_type` 仍是中文白名单值。
//!
//! 生命周期只有三段：候选 → 生效 → 停用。候选必须由用户显式确认才注入提示词；
//! 本模块不分析文本、不生成候选，也不接自动沉淀通道。
//!
//! 本模块只做存储、结构校验与提示词段落渲染，红线扫描与隐私掩码在命令层完成。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::app_paths::resolve_real_path;
use crate::task_shell::{assert_local_root_allowed, assert_outside_repo, utc_iso8601};
use crate::worklog_records::{is_safe_id, write_new_atomically, write_replace_atomically};

pub const STYLE_CARD_SCHEMA: &str = "omnidesk.style-card.v1";
pub const STATUS_CANDIDATE: &str = "candidate";
pub const STATUS_ACTIVE: &str = "active";
pub const STATUS_DISABLED: &str = "disabled";

/// 单个维度概述上限（字符）。
pub const DIMENSION_SUMMARY_MAX_CHARS: usize = 200;
/// 单条规则上限（字符）。
pub const DIMENSION_RULE_MAX_CHARS: usize = 80;
/// 每个维度最多规则条数。
pub const DIMENSION_RULES_MAX: usize = 8;
/// 正例上限（条）。
pub const EXAMPLES_MAX: usize = 20;
/// 正例原文上限（字符）。
pub const EXAMPLE_QUOTE_MAX_CHARS: usize = 300;
/// 正例来源说明上限（字符）。
pub const EXAMPLE_NOTE_MAX_CHARS: usize = 200;
/// 反例上限（条）。
pub const ANTI_EXAMPLES_MAX: usize = 10;
/// 默认底稿单文件注入上限（字符）。
pub const DEFAULT_SOURCE_MAX_CHARS: usize = 1_500;
/// 个人通用风格卡的文稿类型值；它独立于十二类文稿，是三层里的最低层。
pub const GENERAL_DOCUMENT_TYPE: &str = "通用";
/// 列表输出里的作用域标记：通用卡单独标记为 general。
pub const SCOPE_GENERAL: &str = "general";
pub const SCOPE_DOCUMENT: &str = "document";
/// 三层注入预算：通用 1200、类型 2000、本次要求 400，合计 3600。
pub const LAYER_GENERAL_BUDGET: usize = 1_200;
pub const LAYER_TYPE_BUDGET: usize = 2_000;
pub const LAYER_TASK_BUDGET: usize = 400;
pub const LAYERS_TOTAL_BUDGET: usize = 3_600;
/// 任一层被预算截断时的标记。
pub const LAYER_TRUNCATION_MARK: &str = "（内容有节选）";
const CARD_FILE_MAX_BYTES: u64 = 256 * 1024;
const DIR_NAME: &str = "风格卡";

/// 文稿类型与文件名代号的唯一映射；新增文稿类型必须同时补齐这里与 writing_store。
pub const DOCUMENT_SLUGS: &[(&str, &str)] = &[
    ("自由写作", "free-writing"),
    ("月度总结", "monthly-summary"),
    ("年度总结", "annual-summary"),
    ("专项汇报", "special-report"),
    ("经验交流", "experience-exchange"),
    ("典型案例", "typical-case"),
    ("调研报告", "research-report"),
    ("工作方案", "work-plan"),
    ("领导讲话", "leader-speech"),
    ("工作简报", "work-brief"),
    ("专题分析", "topic-analysis"),
    ("会议发言", "meeting-speech"),
    ("个人述职", "personal-report"),
    (GENERAL_DOCUMENT_TYPE, "general"),
];

/// 风格注入用途。不同用途只取与该环节相关的维度。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StylePurpose {
    /// 大纲：段落结构、论述方式、格式惯例。
    Outline,
    /// 正文生成：用词、句式、段落结构、禁忌。
    Section,
    /// 局部修订：用词、句式、禁忌。
    Revise,
    /// 整稿审校：格式惯例、禁忌。
    Review,
    /// 写前思考：段落结构、论述方式、禁忌。
    Think,
}

impl StylePurpose {
    pub fn label(self) -> &'static str {
        match self {
            Self::Outline => "大纲",
            Self::Section => "正文",
            Self::Revise => "修订",
            Self::Review => "审校",
            Self::Think => "思考",
        }
    }

    pub fn dimensions(self) -> &'static [&'static str] {
        match self {
            Self::Outline => &["段落结构", "论述方式", "格式惯例"],
            Self::Section => &["用词", "句式", "段落结构", "禁忌"],
            Self::Revise => &["用词", "句式", "禁忌"],
            Self::Review => &["格式惯例", "禁忌"],
            Self::Think => &["段落结构", "论述方式", "禁忌"],
        }
    }

    fn includes(self, dimension: &str) -> bool {
        self.dimensions().iter().any(|value| *value == dimension)
    }
}

const DEFAULT_SOURCES: &[(&str, &str)] = &[
    (
        "style-guide.md",
        include_str!("../../../knowledge/writing-style/style-guide.md"),
    ),
    (
        "common-phrases.md",
        include_str!("../../../knowledge/writing-style/common-phrases.md"),
    ),
    (
        "structure-patterns.md",
        include_str!("../../../knowledge/writing-style/structure-patterns.md"),
    ),
    (
        "avoid-list.md",
        include_str!("../../../knowledge/writing-style/avoid-list.md"),
    ),
    (
        "README.md",
        include_str!("../../../knowledge/writing-style/README.md"),
    ),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StyleDimension {
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub rules: Vec<String>,
}

/// 六类风格维度。键名按 GPT Phase 3-1 契约固定为中文，不接受其他键。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StyleDimensions {
    #[serde(rename = "用词")]
    pub wording: StyleDimension,
    #[serde(rename = "句式")]
    pub sentence: StyleDimension,
    #[serde(rename = "段落结构")]
    pub paragraph: StyleDimension,
    #[serde(rename = "论述方式")]
    pub argument: StyleDimension,
    #[serde(rename = "格式惯例")]
    pub format: StyleDimension,
    #[serde(rename = "禁忌")]
    pub taboo: StyleDimension,
}

impl StyleDimensions {
    fn named(&self) -> [(&'static str, &StyleDimension); 6] {
        [
            ("用词", &self.wording),
            ("句式", &self.sentence),
            ("段落结构", &self.paragraph),
            ("论述方式", &self.argument),
            ("格式惯例", &self.format),
            ("禁忌", &self.taboo),
        ]
    }

    pub fn named_mut(&mut self) -> [(&'static str, &mut StyleDimension); 6] {
        [
            ("用词", &mut self.wording),
            ("句式", &mut self.sentence),
            ("段落结构", &mut self.paragraph),
            ("论述方式", &mut self.argument),
            ("格式惯例", &mut self.format),
            ("禁忌", &mut self.taboo),
        ]
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StyleExample {
    pub quote: String,
    #[serde(default)]
    pub source_note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StyleAntiExample {
    pub quote: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StyleCard {
    pub schema: String,
    pub document_type: String,
    pub dimensions: StyleDimensions,
    #[serde(default)]
    pub examples: Vec<StyleExample>,
    #[serde(default)]
    pub anti_examples: Vec<StyleAntiExample>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_at: Option<String>,
}

/// 命令层收到的候选草稿：状态与时间戳由宿主写入，前端不能自带。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StyleCardDraft {
    pub document_type: String,
    pub dimensions: StyleDimensions,
    #[serde(default)]
    pub examples: Vec<StyleExample>,
    #[serde(default)]
    pub anti_examples: Vec<StyleAntiExample>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StyleCardIssue {
    pub file: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StyleCardList {
    pub items: Vec<StyleCardListEntry>,
    pub broken: usize,
    pub issues: Vec<StyleCardIssue>,
}

/// 列表条目：卡片内容原样展开，另带作用域标记（通用卡为 general）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StyleCardListEntry {
    #[serde(flatten)]
    pub card: StyleCard,
    pub scope: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StyleCardDeleted {
    pub document_type: String,
    pub slug: String,
}

pub struct StyleStore {
    root: PathBuf,
}

impl StyleStore {
    /// 由工作目录构造并建立风格卡目录；落盘路径必须在仓库外。
    pub fn resolve(work_root: &Path) -> Result<Self, String> {
        let store = Self::for_work_root(work_root);
        store.assert_allowed()?;
        fs::create_dir_all(&store.root)
            .map_err(|e| format!("创建风格卡目录失败（{}）：{}", store.root.display(), e))?;
        let meta = fs::symlink_metadata(&store.root)
            .map_err(|e| format!("读取风格卡目录失败（{}）：{}", store.root.display(), e))?;
        if !meta.file_type().is_dir() {
            return Err(format!("风格卡路径不是普通目录：{}", store.root.display()));
        }
        let work_real = resolve_real_path(work_root)?;
        let root_real = resolve_real_path(&store.root)?;
        if !root_real.starts_with(&work_real) {
            return Err(format!(
                "风格卡目录真实落点越界（{} -> {}，工作目录 {}）",
                store.root.display(),
                root_real.display(),
                work_real.display()
            ));
        }
        store.assert_allowed()?;
        Ok(store)
    }

    /// 直接指定根目录（测试用；不创建、不做边界校验）。
    pub fn for_root(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn for_work_root(work_root: &Path) -> Self {
        Self {
            root: work_root.join(DIR_NAME),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn assert_allowed(&self) -> Result<(), String> {
        assert_local_root_allowed(&self.root)?;
        assert_outside_repo(&self.root)
    }

    fn card_path(&self, slug: &str) -> Result<PathBuf, String> {
        if !is_safe_id(slug) {
            return Err(format!("风格卡文件名不合法：{slug:?}"));
        }
        Ok(self.root.join(format!("{slug}.json")))
    }

    /// 读取指定文稿类型的风格卡；没有文件返回 None，损坏文件明确报错。
    pub fn read(&self, document_type: &str) -> Result<Option<StyleCard>, String> {
        let slug = document_slug(document_type)?;
        self.read_slug(document_type, slug)
    }

    fn read_slug(&self, document_type: &str, slug: &str) -> Result<Option<StyleCard>, String> {
        let path = self.card_path(slug)?;
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("读取风格卡失败（{}）：{}", path.display(), e)),
        };
        if !meta.file_type().is_file() {
            return Err(format!("风格卡不是普通文件：{}", path.display()));
        }
        if meta.len() > CARD_FILE_MAX_BYTES {
            return Err(format!(
                "风格卡文件超过大小上限 {} 字节：{}",
                CARD_FILE_MAX_BYTES,
                path.display()
            ));
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("读取风格卡失败（{}）：{}", path.display(), e))?;
        let mut card: StyleCard = serde_json::from_str(&raw)
            .map_err(|e| format!("风格卡结构不合规（{}）：{}", path.display(), e))?;
        if card.document_type != document_type {
            return Err(format!(
                "风格卡文件 {} 里的文稿类型是「{}」，与文件名对应的「{}」不一致",
                path.display(),
                card.document_type,
                document_type
            ));
        }
        validate_card(&card)?;
        card.document_type = document_type.to_string();
        Ok(Some(card))
    }

    /// 列出全部风格卡；损坏文件计入 broken 并保留原因，不阻断其他卡。
    pub fn list(&self) -> Result<StyleCardList, String> {
        let mut items = Vec::new();
        let mut issues = Vec::new();
        if self.root.exists() {
            let dir = fs::read_dir(&self.root)
                .map_err(|e| format!("读取风格卡目录失败（{}）：{}", self.root.display(), e))?;
            for entry in dir {
                let entry = entry
                    .map_err(|e| format!("读取风格卡目录项失败（{}）：{}", self.root.display(), e))?;
                let file = entry.file_name().to_string_lossy().to_string();
                let Some(name) = file.strip_suffix(".json") else {
                    continue;
                };
                let Some(document_type) = document_type_for_slug(name) else {
                    issues.push(StyleCardIssue {
                        file,
                        reason: "文件名不是十二类文稿的代号".to_string(),
                    });
                    continue;
                };
                match self.read_slug(document_type, name) {
                    Ok(Some(card)) => items.push(StyleCardListEntry {
                        scope: scope_for_document_type(&card.document_type),
                        card,
                    }),
                    Ok(None) => {}
                    Err(reason) => issues.push(StyleCardIssue { file, reason }),
                }
            }
        }
        items.sort_by_key(|entry| document_type_order(&entry.card.document_type));
        Ok(StyleCardList {
            broken: issues.len(),
            issues,
            items,
        })
    }

    /// 写入候选卡。已有卡的内容被覆盖，状态回到候选并清空确认时间；
    /// 需要用户再确认才生效。
    pub fn save_candidate(&self, draft: StyleCardDraft, now: f64) -> Result<StyleCard, String> {
        let slug = document_slug(&draft.document_type)?;
        let existing = self.read(&draft.document_type)?;
        let created_at = existing
            .as_ref()
            .map(|card| card.created_at.clone())
            .unwrap_or_else(|| utc_iso8601(now));
        let card = StyleCard {
            schema: STYLE_CARD_SCHEMA.to_string(),
            document_type: draft.document_type.clone(),
            dimensions: draft.dimensions,
            examples: draft.examples,
            anti_examples: draft.anti_examples,
            status: STATUS_CANDIDATE.to_string(),
            created_at,
            updated_at: utc_iso8601(now),
            confirmed_at: None,
        };
        validate_card(&card)?;
        self.write_card(slug, &card)?;
        Ok(card)
    }

    /// 候选 → 生效。只有候选可以确认；标记 confirmed_at 后才会注入提示词。
    pub fn confirm(&self, document_type: &str, now: f64) -> Result<StyleCard, String> {
        let slug = document_slug(document_type)?;
        let mut card = self
            .read(document_type)?
            .ok_or_else(|| format!("文稿类型「{document_type}」还没有风格卡，无法确认。"))?;
        if card.status != STATUS_CANDIDATE {
            return Err(format!(
                "「{document_type}」风格卡当前状态是 {}，只有候选卡可以确认生效。",
                card.status
            ));
        }
        card.status = STATUS_ACTIVE.to_string();
        card.confirmed_at = Some(utc_iso8601(now));
        card.updated_at = utc_iso8601(now);
        validate_card(&card)?;
        self.write_card(slug, &card)?;
        Ok(card)
    }

    /// 生效 → 停用；保留 confirmed_at 作为确认历史。
    pub fn disable(&self, document_type: &str, now: f64) -> Result<StyleCard, String> {
        let slug = document_slug(document_type)?;
        let mut card = self
            .read(document_type)?
            .ok_or_else(|| format!("文稿类型「{document_type}」还没有风格卡，无法停用。"))?;
        if card.status != STATUS_ACTIVE {
            return Err(format!(
                "「{document_type}」风格卡当前状态是 {}，只有生效卡可以停用。",
                card.status
            ));
        }
        card.status = STATUS_DISABLED.to_string();
        card.updated_at = utc_iso8601(now);
        validate_card(&card)?;
        self.write_card(slug, &card)?;
        Ok(card)
    }

    pub fn delete(&self, document_type: &str) -> Result<StyleCardDeleted, String> {
        let slug = document_slug(document_type)?;
        let path = self.card_path(slug)?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(StyleCardDeleted {
                document_type: document_type.to_string(),
                slug: slug.to_string(),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(format!(
                "文稿类型「{document_type}」没有可删除的风格卡。{}",
                path.display()
            )),
            Err(e) => Err(format!("删除风格卡失败（{}）：{}", path.display(), e)),
        }
    }

    fn write_card(&self, slug: &str, card: &StyleCard) -> Result<(), String> {
        let path = self.card_path(slug)?;
        let mut bytes = serde_json::to_vec_pretty(card)
            .map_err(|e| format!("风格卡序列化失败：{e}"))?;
        bytes.push(b'\n');
        if path.exists() {
            write_replace_atomically(&path, &bytes)
        } else {
            write_new_atomically(&path, &bytes)
        }?;
        restrict_permissions(&path);
        Ok(())
    }
}

fn restrict_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::fs::File;
        use std::os::unix::fs::PermissionsExt;
        if let Ok(file) = File::open(path) {
            let mut perms = match file.metadata() {
                Ok(meta) => meta.permissions(),
                Err(_) => return,
            };
            perms.set_mode(0o600);
            let _ = file.set_permissions(perms);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// 文稿类型 → 文件名代号。接受十二类文稿与个人通用卡。
pub fn document_slug(document_type: &str) -> Result<&'static str, String> {
    let value = document_type.trim();
    DOCUMENT_SLUGS
        .iter()
        .find(|(name, _)| *name == value)
        .map(|(_, slug)| *slug)
        .ok_or_else(|| {
            format!("「{document_type}」不是支持的文稿类型；风格卡覆盖十二类文稿与个人通用卡。")
        })
}

pub fn scope_for_document_type(document_type: &str) -> &'static str {
    if document_type.trim() == GENERAL_DOCUMENT_TYPE {
        SCOPE_GENERAL
    } else {
        SCOPE_DOCUMENT
    }
}

pub fn document_type_for_slug(slug: &str) -> Option<&'static str> {
    DOCUMENT_SLUGS
        .iter()
        .find(|(_, value)| *value == slug)
        .map(|(name, _)| *name)
}

fn document_type_order(document_type: &str) -> usize {
    DOCUMENT_SLUGS
        .iter()
        .position(|(name, _)| *name == document_type)
        .unwrap_or(DOCUMENT_SLUGS.len())
}

/// 结构校验：维度完整性、条数与字数上限、状态与时间戳。
pub fn validate_card(card: &StyleCard) -> Result<(), String> {
    if card.schema != STYLE_CARD_SCHEMA {
        return Err(format!(
            "风格卡版本不受支持：{}（应为 {}）",
            card.schema, STYLE_CARD_SCHEMA
        ));
    }
    document_slug(&card.document_type)?;
    if !matches!(
        card.status.as_str(),
        STATUS_CANDIDATE | STATUS_ACTIVE | STATUS_DISABLED
    ) {
        return Err(format!(
            "风格卡状态只能是 {} / {} / {}，实际是 {}",
            STATUS_CANDIDATE, STATUS_ACTIVE, STATUS_DISABLED, card.status
        ));
    }
    let mut filled = 0usize;
    for (label, dimension) in card.dimensions.named() {
        let summary = dimension.summary.trim();
        if summary.chars().count() > DIMENSION_SUMMARY_MAX_CHARS {
            return Err(format!(
                "维度「{label}」概述最多 {DIMENSION_SUMMARY_MAX_CHARS} 字"
            ));
        }
        if !summary.is_empty() {
            filled += 1;
        }
        if dimension.rules.len() > DIMENSION_RULES_MAX {
            return Err(format!(
                "维度「{label}」最多 {DIMENSION_RULES_MAX} 条规则，实际 {} 条",
                dimension.rules.len()
            ));
        }
        for rule in &dimension.rules {
            let rule = rule.trim();
            if rule.is_empty() {
                return Err(format!("维度「{label}」有空白规则行"));
            }
            if rule.chars().count() > DIMENSION_RULE_MAX_CHARS {
                return Err(format!(
                    "维度「{label}」的规则最多 {DIMENSION_RULE_MAX_CHARS} 字：{rule}"
                ));
            }
            filled += 1;
        }
    }
    if filled == 0 {
        return Err("风格卡六个维度都是空的，至少写一条概述或规则。".to_string());
    }
    if card.examples.len() > EXAMPLES_MAX {
        return Err(format!(
            "正例最多 {EXAMPLES_MAX} 条，实际 {} 条",
            card.examples.len()
        ));
    }
    for example in &card.examples {
        let quote = example.quote.trim();
        if quote.is_empty() {
            return Err("正例原文不能为空。".to_string());
        }
        if quote.chars().count() > EXAMPLE_QUOTE_MAX_CHARS {
            return Err(format!(
                "正例原文最多 {EXAMPLE_QUOTE_MAX_CHARS} 字：{}",
                clip_chars(quote, 20)
            ));
        }
        if example.source_note.trim().chars().count() > EXAMPLE_NOTE_MAX_CHARS {
            return Err(format!("正例来源说明最多 {EXAMPLE_NOTE_MAX_CHARS} 字。"));
        }
    }
    if card.anti_examples.len() > ANTI_EXAMPLES_MAX {
        return Err(format!(
            "反例最多 {ANTI_EXAMPLES_MAX} 条，实际 {} 条",
            card.anti_examples.len()
        ));
    }
    for example in &card.anti_examples {
        let quote = example.quote.trim();
        if quote.is_empty() {
            return Err("反例原文不能为空。".to_string());
        }
        if quote.chars().count() > EXAMPLE_QUOTE_MAX_CHARS {
            return Err(format!(
                "反例原文最多 {EXAMPLE_QUOTE_MAX_CHARS} 字：{}",
                clip_chars(quote, 20)
            ));
        }
        if example.note.trim().chars().count() > EXAMPLE_NOTE_MAX_CHARS {
            return Err(format!("反例说明最多 {EXAMPLE_NOTE_MAX_CHARS} 字。"));
        }
    }
    if !is_utc_stamp(&card.created_at) || !is_utc_stamp(&card.updated_at) {
        return Err("风格卡时间戳必须是 UTC ISO8601（YYYY-MM-DDTHH:MM:SSZ）。".to_string());
    }
    match card.status.as_str() {
        STATUS_ACTIVE => {
            let Some(confirmed_at) = card.confirmed_at.as_deref() else {
                return Err("生效风格卡必须带 confirmed_at。".to_string());
            };
            if !is_utc_stamp(confirmed_at) {
                return Err("confirmed_at 必须是 UTC ISO8601。".to_string());
            }
        }
        STATUS_CANDIDATE => {
            if card.confirmed_at.is_some() {
                return Err("候选风格卡不应带 confirmed_at。".to_string());
            }
        }
        _ => {
            if let Some(value) = card.confirmed_at.as_deref() {
                if !is_utc_stamp(value) {
                    return Err("confirmed_at 必须是 UTC ISO8601。".to_string());
                }
            }
        }
    }
    Ok(())
}

fn is_utc_stamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 20
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
        && bytes[19] == b'Z'
        && value
            .chars()
            .enumerate()
            .all(|(index, c)| matches!(index, 4 | 7 | 10 | 13 | 16 | 19) || c.is_ascii_digit())
}

fn clip_chars(value: &str, limit: usize) -> String {
    let chars: Vec<char> = value.trim().chars().collect();
    if chars.len() <= limit {
        return chars.iter().collect();
    }
    let mut out: String = chars[..limit].iter().collect();
    out.push('…');
    out
}

/// 组装注入提示词的风格段落。
///
/// 三态：有生效卡 → 「## 风格要求（用户生效风格卡）」；无卡但有默认底稿 →
/// 「## 风格参考（默认底稿）」；两者都没有 → None，调用方不注入该段。
pub fn render_style_block(card: Option<&StyleCard>, defaults: &[(&str, &str)]) -> Option<String> {
    if let Some(card) = card {
        let mut text = String::new();
        text.push_str("## 风格要求（用户生效风格卡）\n");
        text.push_str(&format!("适用文稿类型：{}\n", card.document_type));
        for (label, dimension) in card.dimensions.named() {
            let summary = dimension.summary.trim();
            if summary.is_empty() && dimension.rules.is_empty() {
                continue;
            }
            text.push_str(&format!("### {label}\n"));
            if !summary.is_empty() {
                text.push_str(summary);
                text.push('\n');
            }
            for rule in &dimension.rules {
                let rule = rule.trim();
                if !rule.is_empty() {
                    text.push_str(&format!("- {rule}\n"));
                }
            }
        }
        if !card.examples.is_empty() {
            text.push_str("### 正例\n");
            for example in &card.examples {
                let note = example.source_note.trim();
                if note.is_empty() {
                    text.push_str(&format!("- {}\n", example.quote.trim()));
                } else {
                    text.push_str(&format!("- {}（{note}）\n", example.quote.trim()));
                }
            }
        }
        if !card.anti_examples.is_empty() {
            text.push_str("### 反例\n");
            for example in &card.anti_examples {
                let note = example.note.trim();
                if note.is_empty() {
                    text.push_str(&format!("- 不要这样写：{}\n", example.quote.trim()));
                } else {
                    text.push_str(&format!(
                        "- 不要这样写：{}（{note}）\n",
                        example.quote.trim()
                    ));
                }
            }
        }
        return Some(text);
    }
    let mut sections = Vec::new();
    for (name, body) in defaults {
        let body = body.trim();
        if body.is_empty() {
            continue;
        }
        sections.push(format!("### {name}\n{}\n", clip_chars(body, DEFAULT_SOURCE_MAX_CHARS)));
    }
    if sections.is_empty() {
        return None;
    }
    let mut text = String::new();
    text.push_str("## 风格参考（默认底稿）\n");
    text.push_str("本类文稿还没有生效风格卡，以下为通用默认参考；与用户写作要求冲突时以用户要求为准。\n");
    for section in sections {
        text.push_str(&section);
    }
    Some(text)
}

/// 三层组合渲染：个人通用风格 → 文稿类型风格 → 本次写作要求。
///
/// 只取与用途相关的维度，按层预算封顶，相同规则按优先级去重，任一层被截断时
/// 保留层标题并标注「内容有节选」。三层都没有内容时返回空字符串，调用方不注入。
pub fn render_style_layers(
    general_card: Option<&StyleCard>,
    type_card: Option<&StyleCard>,
    task_style_text: &str,
    purpose: StylePurpose,
    budget: usize,
) -> String {
    render_style_layers_with_defaults(
        general_card,
        &[],
        type_card,
        task_style_text,
        purpose,
        budget,
    )
}

/// 同 `render_style_layers`，但没有生效通用卡时用默认底稿填充通用层。
pub fn render_style_layers_with_defaults(
    general_card: Option<&StyleCard>,
    defaults: &[(&str, &str)],
    type_card: Option<&StyleCard>,
    task_style_text: &str,
    purpose: StylePurpose,
    budget: usize,
) -> String {
    let total_cap = budget.min(LAYERS_TOTAL_BUDGET);
    if total_cap == 0 {
        return String::new();
    }
    let general_card = general_card.filter(|card| card.status == STATUS_ACTIVE);
    let type_card = type_card.filter(|card| card.status == STATUS_ACTIVE);
    let task_text = task_style_text.trim();
    let task_key = compact_for_match(task_text);

    // 类型层高于通用层，先登记规则，通用层重复的规则随后被丢弃。
    let mut seen = HashSet::new();
    let (type_body, type_dropped) = match type_card {
        Some(card) => render_card_dimensions(card, purpose, &mut seen, &task_key),
        None => (String::new(), 0),
    };
    let (general_body, general_dropped) = match general_card {
        Some(card) => render_card_dimensions(card, purpose, &mut seen, &task_key),
        None => (render_default_sources(defaults), 0),
    };
    let general_body = annotate_conflict(general_body, general_dropped);
    let type_body = annotate_conflict(type_body, type_dropped);

    // 预算按优先级分配：本次要求先占 400，再类型 2000，最后通用 1200。
    let (task_body, task_clipped) = clip_layer(task_text, LAYER_TASK_BUDGET.min(total_cap));
    let remaining = total_cap.saturating_sub(task_body.chars().count());
    let (type_body, type_clipped) = clip_layer(&type_body, LAYER_TYPE_BUDGET.min(remaining));
    let remaining = remaining.saturating_sub(type_body.chars().count());
    let (general_body, general_clipped) =
        clip_layer(&general_body, LAYER_GENERAL_BUDGET.min(remaining));

    if task_body.trim().is_empty()
        && type_body.trim().is_empty()
        && general_body.trim().is_empty()
    {
        return String::new();
    }

    let mut text = String::new();
    text.push_str("## 风格要求（三层组合）\n");
    text.push_str(
        "优先级：本次写作要求 > 文稿类型风格 > 个人通用风格；冲突时高优先级覆盖低优先级。\n",
    );
    text.push_str(&format!(
        "用途：{}；选取维度：{}\n",
        purpose.label(),
        purpose.dimensions().join("、")
    ));
    if !general_body.trim().is_empty() {
        text.push_str("### 个人通用风格\n");
        text.push_str(general_body.trim_end());
        text.push('\n');
    }
    if !type_body.trim().is_empty() {
        let document_type = type_card
            .map(|card| card.document_type.as_str())
            .unwrap_or_default();
        text.push_str(&format!("### 文稿类型风格：{document_type}\n"));
        text.push_str(type_body.trim_end());
        text.push('\n');
    }
    if !task_body.trim().is_empty() {
        text.push_str("### 本次写作要求\n");
        text.push_str(task_body.trim_end());
        text.push('\n');
    }
    if (task_clipped || type_clipped || general_clipped)
        && !text.contains(LAYER_TRUNCATION_MARK)
    {
        text.push_str(LAYER_TRUNCATION_MARK);
        text.push('\n');
    }
    text
}

fn render_card_dimensions(
    card: &StyleCard,
    purpose: StylePurpose,
    seen: &mut HashSet<String>,
    task_key: &str,
) -> (String, usize) {
    let mut body = String::new();
    let mut dropped = 0usize;
    for (label, dimension) in card.dimensions.named() {
        if !purpose.includes(label) {
            continue;
        }
        let summary = dimension.summary.trim();
        let mut rules = Vec::new();
        for rule in &dimension.rules {
            let rule = rule.trim();
            if rule.is_empty() {
                continue;
            }
            let key = compact_for_match(rule);
            if task_key.contains(&key) || !seen.insert(key) {
                dropped += 1;
                continue;
            }
            rules.push(rule);
        }
        if summary.is_empty() && rules.is_empty() {
            continue;
        }
        body.push_str(&format!("### {label}\n"));
        if !summary.is_empty() {
            body.push_str(summary);
            body.push('\n');
        }
        for rule in rules {
            body.push_str(&format!("- {rule}\n"));
        }
    }
    (body, dropped)
}

fn render_default_sources(defaults: &[(&str, &str)]) -> String {
    let mut body = String::new();
    for (name, source) in defaults {
        let source = source.trim();
        if source.is_empty() {
            continue;
        }
        body.push_str(&format!("#### 默认底稿：{name}\n"));
        body.push_str(&clip_chars(source, DEFAULT_SOURCE_MAX_CHARS));
        body.push('\n');
    }
    body
}

fn annotate_conflict(mut body: String, dropped: usize) -> String {
    if dropped > 0 && !body.trim().is_empty() {
        body.push_str(&format!(
            "（冲突规则按优先级去重 {dropped} 条：本次 > 类型 > 通用）\n"
        ));
    }
    body
}

fn clip_layer(body: &str, cap: usize) -> (String, bool) {
    let body = body.trim();
    if body.chars().count() <= cap {
        return (body.to_string(), false);
    }
    let mark_chars = LAYER_TRUNCATION_MARK.chars().count();
    if cap <= mark_chars {
        return (LAYER_TRUNCATION_MARK.chars().take(cap).collect(), true);
    }
    let keep = cap - mark_chars;
    let mut clipped: String = body.chars().take(keep).collect();
    while clipped.ends_with(' ') || clipped.ends_with('\n') {
        clipped.pop();
    }
    clipped.push_str(LAYER_TRUNCATION_MARK);
    (clipped, true)
}

fn compact_for_match(value: &str) -> String {
    value.chars().filter(|c| !c.is_whitespace()).collect()
}

/// 读取通用卡与文稿类型卡，组合成三层风格段；三层都没有内容时返回 None。
///
/// `writing_style` 与 `requirements` 取自任务，合并后截到 400 字作为本次要求层。
pub fn style_layers_for(
    work_root: &Path,
    document_type: &str,
    writing_style: &str,
    requirements: &str,
    purpose: StylePurpose,
) -> Result<Option<String>, String> {
    let store = StyleStore::for_work_root(work_root);
    let general = store.read(GENERAL_DOCUMENT_TYPE)?;
    let type_card = store.read(document_type)?;
    let task_text = task_style_text(writing_style, requirements);
    let block = render_style_layers_with_defaults(
        general.as_ref(),
        DEFAULT_SOURCES,
        type_card.as_ref(),
        &task_text,
        purpose,
        LAYERS_TOTAL_BUDGET,
    );
    Ok(if block.trim().is_empty() { None } else { Some(block) })
}

fn task_style_text(writing_style: &str, requirements: &str) -> String {
    let mut parts = Vec::new();
    let style = writing_style.trim();
    if !style.is_empty() {
        parts.push(format!("写作风格：{style}"));
    }
    let requirements = requirements.trim();
    if !requirements.is_empty() {
        parts.push(format!("写作要求：{requirements}"));
    }
    clip_chars(&parts.join("\n"), LAYER_TASK_BUDGET)
}

/// 读取生效卡并把注入段落交给提示词组装；没有目录或没有生效卡时回退默认底稿。
pub fn style_section_for(work_root: &Path, document_type: &str) -> Result<Option<String>, String> {
    let slug = document_slug(document_type)?;
    let store = StyleStore::for_work_root(work_root);
    // 直接按代号读，避免 document_type 二次校验产生歧义。
    let card = store.read_slug(document_type, slug)?;
    let active = card.filter(|card| card.status == STATUS_ACTIVE);
    Ok(render_style_block(active.as_ref(), DEFAULT_SOURCES))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_800_000_000.0;

    fn temp_root(tag: &str) -> (StyleStore, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "omnidesk-style-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&base);
        (StyleStore::for_root(base.join(DIR_NAME)), base)
    }

    fn dimension(summary: &str, rules: &[&str]) -> StyleDimension {
        StyleDimension {
            summary: summary.to_string(),
            rules: rules.iter().map(|value| value.to_string()).collect(),
        }
    }

    fn dimensions() -> StyleDimensions {
        StyleDimensions {
            wording: dimension("多用动词，少用形容词", &["标题不超过 20 字"]),
            sentence: dimension("短句为主", &[]),
            paragraph: dimension("每段一个意思", &[]),
            argument: dimension("先事实后判断", &[]),
            format: dimension("三级标题", &[]),
            taboo: dimension("不写口号", &["不用「赋能」"]),
        }
    }

    fn draft() -> StyleCardDraft {
        StyleCardDraft {
            document_type: "月度总结".to_string(),
            dimensions: dimensions(),
            examples: vec![StyleExample {
                quote: "合成正例一句话。".to_string(),
                source_note: "合成来源".to_string(),
            }],
            anti_examples: vec![StyleAntiExample {
                quote: "合成反例。".to_string(),
                note: "太空".to_string(),
            }],
        }
    }

    fn write_raw(store: &StyleStore, slug: &str, body: &str) {
        fs::create_dir_all(store.root()).unwrap();
        fs::write(store.root().join(format!("{slug}.json")), body).unwrap();
    }

    #[test]
    fn document_slugs_cover_twelve_types_and_general_card() {
        assert_eq!(DOCUMENT_SLUGS.len(), 14);
        for (document_type, slug) in DOCUMENT_SLUGS {
            assert_eq!(document_slug(document_type).unwrap(), *slug);
            assert!(is_safe_id(slug), "{slug} 必须是安全文件名");
            assert_eq!(document_type_for_slug(slug), Some(*document_type));
        }
        assert_eq!(document_slug(GENERAL_DOCUMENT_TYPE).unwrap(), "general");
        assert_eq!(scope_for_document_type(GENERAL_DOCUMENT_TYPE), SCOPE_GENERAL);
        assert_eq!(scope_for_document_type("月度总结"), SCOPE_DOCUMENT);
        assert!(document_slug("新闻稿").unwrap_err().contains("不是支持的文稿类型"));
    }

    fn active_card(document_type: &str, dimensions: StyleDimensions) -> StyleCard {
        StyleCard {
            schema: STYLE_CARD_SCHEMA.to_string(),
            document_type: document_type.to_string(),
            dimensions,
            examples: Vec::new(),
            anti_examples: Vec::new(),
            status: STATUS_ACTIVE.to_string(),
            created_at: utc_iso8601(NOW),
            updated_at: utc_iso8601(NOW),
            confirmed_at: Some(utc_iso8601(NOW)),
        }
    }

    fn layer_dimensions(prefix: &str) -> StyleDimensions {
        StyleDimensions {
            wording: dimension(&format!("{prefix}用词"), &[]),
            sentence: dimension(&format!("{prefix}句式"), &[]),
            paragraph: dimension(&format!("{prefix}段落结构"), &[]),
            argument: dimension(&format!("{prefix}论述方式"), &[]),
            format: dimension(&format!("{prefix}格式惯例"), &[]),
            taboo: dimension(&format!("{prefix}禁忌"), &[]),
        }
    }

    #[test]
    fn lifecycle_candidate_confirm_disable() {
        let (store, base) = temp_root("lifecycle");
        fs::create_dir_all(&store.root).unwrap();
        let candidate = store.save_candidate(draft(), NOW).unwrap();
        assert_eq!(candidate.status, STATUS_CANDIDATE);
        assert!(candidate.confirmed_at.is_none());
        let stored = store.read("月度总结").unwrap().unwrap();
        assert_eq!(stored, candidate);

        let err = store.confirm("年度总结", NOW).unwrap_err();
        assert!(err.contains("还没有风格卡"), "{err}");

        let active = store.confirm("月度总结", NOW + 60.0).unwrap();
        assert_eq!(active.status, STATUS_ACTIVE);
        assert_eq!(active.confirmed_at.as_deref(), Some("2027-01-15T08:01:00Z"));
        assert_eq!(active.created_at, candidate.created_at);
        let again = store.confirm("月度总结", NOW + 90.0).unwrap_err();
        assert!(again.contains("只有候选卡可以确认生效"), "{again}");

        let disabled = store.disable("月度总结", NOW + 120.0).unwrap();
        assert_eq!(disabled.status, STATUS_DISABLED);
        assert!(disabled.confirmed_at.is_some());
        let err = store.disable("月度总结", NOW + 180.0).unwrap_err();
        assert!(err.contains("只有生效卡可以停用"), "{err}");

        let deleted = store.delete("月度总结").unwrap();
        assert_eq!(deleted.slug, "monthly-summary");
        assert!(store.read("月度总结").unwrap().is_none());
        assert!(store.delete("月度总结").unwrap_err().contains("没有可删除"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn resave_active_card_returns_to_candidate_without_confirmation() {
        let (store, base) = temp_root("resave");
        fs::create_dir_all(&store.root).unwrap();
        store.save_candidate(draft(), NOW).unwrap();
        store.confirm("月度总结", NOW + 1.0).unwrap();
        let mut edited = draft();
        edited.dimensions.wording.summary = "改成多用短句".to_string();
        let card = store.save_candidate(edited, NOW + 2.0).unwrap();
        assert_eq!(card.status, STATUS_CANDIDATE);
        assert!(card.confirmed_at.is_none());
        assert_eq!(card.dimensions.wording.summary, "改成多用短句");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn missing_card_is_none_and_corrupt_card_reports_reason() {
        let (store, base) = temp_root("corrupt");
        assert!(store.read("月度总结").unwrap().is_none());
        fs::create_dir_all(&store.root).unwrap();
        write_raw(&store, "monthly-summary", "{不是 JSON");
        let err = store.read("月度总结").unwrap_err();
        assert!(err.contains("结构不合规"), "{err}");
        fs::write(store.root().join("monthly-summary.json"), "[]").unwrap();
        let err = store.read("月度总结").unwrap_err();
        assert!(err.contains("结构不合规"), "{err}");
        let listing = store.list().unwrap();
        assert_eq!(listing.broken, 1);
        assert!(listing.items.is_empty());
        assert!(listing.issues[0].reason.contains("结构不合规"));
        fs::write(store.root().join("unknown.json"), "{}").unwrap();
        let listing = store.list().unwrap();
        assert_eq!(listing.broken, 2);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn validation_enforces_dimension_rules_and_example_limits() {
        let (store, base) = temp_root("limits");
        fs::create_dir_all(&store.root).unwrap();
        let mut over_rules = draft();
        over_rules.dimensions.wording.rules = (0..(DIMENSION_RULES_MAX + 1))
            .map(|index| format!("规则{index}"))
            .collect();
        let err = store.save_candidate(over_rules, NOW).unwrap_err();
        assert!(err.contains("最多 8 条规则"), "{err}");

        let mut long_rule = draft();
        long_rule.dimensions.wording.rules = vec!["长".repeat(DIMENSION_RULE_MAX_CHARS + 1)];
        let err = store.save_candidate(long_rule, NOW).unwrap_err();
        assert!(err.contains("最多 80 字"), "{err}");

        let mut long_summary = draft();
        long_summary.dimensions.wording.summary = "长".repeat(DIMENSION_SUMMARY_MAX_CHARS + 1);
        let err = store.save_candidate(long_summary, NOW).unwrap_err();
        assert!(err.contains("概述最多 200 字"), "{err}");

        let mut too_many = draft();
        too_many.examples = (0..(EXAMPLES_MAX + 1))
            .map(|index| StyleExample {
                quote: format!("正例{index}"),
                source_note: String::new(),
            })
            .collect();
        let err = store.save_candidate(too_many, NOW).unwrap_err();
        assert!(err.contains("正例最多 20 条"), "{err}");

        let mut long_quote = draft();
        long_quote.examples[0].quote = "句".repeat(EXAMPLE_QUOTE_MAX_CHARS + 1);
        let err = store.save_candidate(long_quote, NOW).unwrap_err();
        assert!(err.contains("正例原文最多 300 字"), "{err}");

        let mut empty = draft();
        empty.dimensions = StyleDimensions {
            wording: dimension("", &[]),
            sentence: dimension("", &[]),
            paragraph: dimension("", &[]),
            argument: dimension("", &[]),
            format: dimension("", &[]),
            taboo: dimension("", &[]),
        };
        empty.examples.clear();
        empty.anti_examples.clear();
        let err = store.save_candidate(empty, NOW).unwrap_err();
        assert!(err.contains("六个维度都是空的"), "{err}");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn validation_rejects_unknown_dimension_key_and_wrong_document_type() {
        let (store, base) = temp_root("unknown");
        fs::create_dir_all(&store.root).unwrap();
        let mut body = serde_json::to_value(draft()).unwrap();
        body["dimensions"]["语气"] = serde_json::json!({"summary": "多写", "rules": []});
        write_raw(&store, "monthly-summary", &body.to_string());
        let err = store.read("月度总结").unwrap_err();
        assert!(err.contains("结构不合规"), "{err}");

        let mut wrong = serde_json::to_value(StyleCard {
            schema: STYLE_CARD_SCHEMA.to_string(),
            document_type: "月度总结".to_string(),
            dimensions: dimensions(),
            examples: Vec::new(),
            anti_examples: Vec::new(),
            status: STATUS_CANDIDATE.to_string(),
            created_at: utc_iso8601(NOW),
            updated_at: utc_iso8601(NOW),
            confirmed_at: None,
        })
        .unwrap();
        wrong["schema"] = serde_json::json!("omnidesk.style-card.v99");
        write_raw(&store, "monthly-summary", &wrong.to_string());
        let err = store.read("月度总结").unwrap_err();
        assert!(err.contains("版本不受支持"), "{err}");

        let mismatch = serde_json::to_value(StyleCard {
            schema: STYLE_CARD_SCHEMA.to_string(),
            document_type: "年度总结".to_string(),
            dimensions: dimensions(),
            examples: Vec::new(),
            anti_examples: Vec::new(),
            status: STATUS_CANDIDATE.to_string(),
            created_at: utc_iso8601(NOW),
            updated_at: utc_iso8601(NOW),
            confirmed_at: None,
        })
        .unwrap();
        write_raw(&store, "monthly-summary", &mismatch.to_string());
        let err = store.read("月度总结").unwrap_err();
        assert!(err.contains("不一致"), "{err}");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn active_requires_confirmed_at_in_file() {
        let (store, base) = temp_root("confirmed");
        fs::create_dir_all(&store.root).unwrap();
        let mut body = serde_json::to_value({
            let mut card = StyleCard {
                schema: STYLE_CARD_SCHEMA.to_string(),
                document_type: "月度总结".to_string(),
                dimensions: dimensions(),
                examples: Vec::new(),
                anti_examples: Vec::new(),
                status: STATUS_ACTIVE.to_string(),
                created_at: utc_iso8601(NOW),
                updated_at: utc_iso8601(NOW),
                confirmed_at: Some(utc_iso8601(NOW)),
            };
            validate_card(&card).unwrap();
            card.confirmed_at = None;
            card
        })
        .unwrap();
        body.as_object_mut().unwrap().remove("confirmed_at");
        write_raw(&store, "monthly-summary", &body.to_string());
        let err = store.read("月度总结").unwrap_err();
        assert!(err.contains("必须带 confirmed_at"), "{err}");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn style_block_has_three_states() {
        assert!(render_style_block(None, &[]).is_none());

        let defaults = render_style_block(None, DEFAULT_SOURCES).unwrap();
        assert!(defaults.starts_with("## 风格参考（默认底稿）"), "{defaults}");
        assert!(defaults.contains("### style-guide.md"), "{defaults}");

        let mut card = StyleCard {
            schema: STYLE_CARD_SCHEMA.to_string(),
            document_type: "月度总结".to_string(),
            dimensions: dimensions(),
            examples: vec![StyleExample {
                quote: "合成正例一句话。".to_string(),
                source_note: "合成来源".to_string(),
            }],
            anti_examples: vec![StyleAntiExample {
                quote: "合成反例。".to_string(),
                note: "太空".to_string(),
            }],
            status: STATUS_ACTIVE.to_string(),
            created_at: utc_iso8601(NOW),
            updated_at: utc_iso8601(NOW),
            confirmed_at: Some(utc_iso8601(NOW)),
        };
        let block = render_style_block(Some(&card), DEFAULT_SOURCES).unwrap();
        assert!(block.starts_with("## 风格要求（用户生效风格卡）"), "{block}");
        assert!(block.contains("### 用词"), "{block}");
        assert!(block.contains("- 标题不超过 20 字"), "{block}");
        assert!(block.contains("### 正例"), "{block}");
        assert!(block.contains("不要这样写：合成反例。"), "{block}");
        assert!(!block.contains("默认底稿"), "{block}");

        // 没有生效卡时即使有停用卡也走默认底稿。
        card.status = STATUS_DISABLED.to_string();
        assert!(render_style_block(None, DEFAULT_SOURCES)
            .unwrap()
            .contains("默认底稿"));

        // 默认底稿每文件截断到 1500 字。
        let long = std::iter::repeat('长').take(DEFAULT_SOURCE_MAX_CHARS + 100).collect::<String>();
        let clipped = render_style_block(None, &[("big.md", long.as_str())]).unwrap();
        assert!(clipped.contains('…'));
        assert!(clipped.chars().count() < DEFAULT_SOURCE_MAX_CHARS + 100);
    }

    #[test]
    fn style_section_uses_active_card_and_falls_back_to_defaults() {
        let base = std::env::temp_dir().join(format!(
            "omnidesk-style-section-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let work_root = base.join("work");
        fs::create_dir_all(&work_root).unwrap();
        let store = StyleStore::for_work_root(&work_root);
        fs::create_dir_all(store.root()).unwrap();
        let default_block = style_section_for(&work_root, "月度总结").unwrap().unwrap();
        assert!(default_block.contains("默认底稿"));

        store.save_candidate(draft(), NOW).unwrap();
        let candidate_block = style_section_for(&work_root, "月度总结").unwrap().unwrap();
        assert!(candidate_block.contains("默认底稿"), "候选卡不得生效：{candidate_block}");

        store.confirm("月度总结", NOW + 1.0).unwrap();
        let active_block = style_section_for(&work_root, "月度总结").unwrap().unwrap();
        assert!(active_block.contains("用户生效风格卡"), "{active_block}");
        assert!(!active_block.contains("默认底稿"), "{active_block}");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn general_card_lifecycle_and_list_scope() {
        let (store, base) = temp_root("general-lifecycle");
        fs::create_dir_all(&store.root()).unwrap();
        let mut general = draft();
        general.document_type = GENERAL_DOCUMENT_TYPE.to_string();
        let candidate = store.save_candidate(general, NOW).unwrap();
        assert_eq!(candidate.status, STATUS_CANDIDATE);
        assert_eq!(candidate.document_type, GENERAL_DOCUMENT_TYPE);
        assert!(store.confirm(GENERAL_DOCUMENT_TYPE, NOW + 1.0).is_ok());
        store.save_candidate(draft(), NOW + 2.0).unwrap();
        store.confirm("月度总结", NOW + 3.0).unwrap();

        let listing = store.list().unwrap();
        assert_eq!(listing.items.len(), 2);
        let general_entry = listing
            .items
            .iter()
            .find(|entry| entry.card.document_type == GENERAL_DOCUMENT_TYPE)
            .unwrap();
        assert_eq!(general_entry.scope, SCOPE_GENERAL);
        assert_eq!(general_entry.card.status, STATUS_ACTIVE);
        let type_entry = listing
            .items
            .iter()
            .find(|entry| entry.card.document_type == "月度总结")
            .unwrap();
        assert_eq!(type_entry.scope, SCOPE_DOCUMENT);

        // 序列化输出里通用卡单独带 scope，十二类文稿卡标记为 document。
        let json = serde_json::to_value(&listing).unwrap();
        for item in json["items"].as_array().unwrap() {
            let document_type = item["document_type"].as_str().unwrap();
            let expected = if document_type == GENERAL_DOCUMENT_TYPE {
                SCOPE_GENERAL
            } else {
                SCOPE_DOCUMENT
            };
            assert_eq!(item["scope"].as_str().unwrap(), expected);
        }

        let block = style_layers_for(&base, "月度总结", "简洁", "三条以内", StylePurpose::Section)
            .unwrap()
            .unwrap();
        assert!(block.contains("### 个人通用风格"), "{block}");
        assert!(block.contains("### 文稿类型风格：月度总结"), "{block}");
        assert!(block.contains("### 本次写作要求"), "{block}");
        assert!(block.contains("三条以内"), "{block}");

        let disabled = store.disable(GENERAL_DOCUMENT_TYPE, NOW + 4.0).unwrap();
        assert_eq!(disabled.status, STATUS_DISABLED);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn style_layers_combine_general_type_and_task_in_priority_order() {
        let general = active_card(GENERAL_DOCUMENT_TYPE, layer_dimensions("通用"));
        let type_card = active_card("月度总结", layer_dimensions("类型"));
        let block = render_style_layers(
            Some(&general),
            Some(&type_card),
            "写作风格：本次要求优先",
            StylePurpose::Section,
            LAYERS_TOTAL_BUDGET,
        );
        assert!(block.starts_with("## 风格要求（三层组合）"), "{block}");
        assert!(block.contains("优先级：本次写作要求 > 文稿类型风格 > 个人通用风格"), "{block}");
        assert!(block.contains("### 个人通用风格"), "{block}");
        assert!(block.contains("### 文稿类型风格：月度总结"), "{block}");
        assert!(block.contains("### 本次写作要求"), "{block}");
        assert!(block.contains("本次要求优先"), "{block}");

        let general_at = block.find("### 个人通用风格").unwrap();
        let type_at = block.find("### 文稿类型风格：月度总结").unwrap();
        let task_at = block.find("### 本次写作要求").unwrap();
        assert!(general_at < type_at && type_at < task_at, "{block}");

        // 正文用途取用词、句式、段落结构、禁忌，不取论述方式与格式惯例。
        assert!(block.contains("通用用词"), "{block}");
        assert!(block.contains("类型禁忌"), "{block}");
        assert!(!block.contains("通用论述方式"), "{block}");
        assert!(!block.contains("类型格式惯例"), "{block}");
    }

    #[test]
    fn style_layers_pick_dimensions_by_purpose() {
        let card = active_card(GENERAL_DOCUMENT_TYPE, layer_dimensions("共用"));
        let cases = [
            (
                StylePurpose::Outline,
                vec!["共用段落结构", "共用论述方式", "共用格式惯例"],
                vec!["共用用词", "共用禁忌"],
            ),
            (
                StylePurpose::Section,
                vec!["共用用词", "共用句式", "共用段落结构", "共用禁忌"],
                vec!["共用论述方式", "共用格式惯例"],
            ),
            (
                StylePurpose::Revise,
                vec!["共用用词", "共用句式", "共用禁忌"],
                vec!["共用段落结构", "共用格式惯例"],
            ),
            (
                StylePurpose::Review,
                vec!["共用格式惯例", "共用禁忌"],
                vec!["共用用词", "共用段落结构", "共用论述方式"],
            ),
            (
                StylePurpose::Think,
                vec!["共用段落结构", "共用论述方式", "共用禁忌"],
                vec!["共用用词", "共用格式惯例"],
            ),
        ];
        for (purpose, present, absent) in cases {
            let block = render_style_layers(Some(&card), None, "", purpose, LAYERS_TOTAL_BUDGET);
            for token in present {
                assert!(block.contains(token), "{} 缺少 {}：{block}", purpose.label(), token);
            }
            for token in absent {
                assert!(!block.contains(token), "{} 不应包含 {}：{block}", purpose.label(), token);
            }
        }
    }

    #[test]
    fn style_layers_budget_truncates_with_excerpt_mark() {
        let mut dimensions = layer_dimensions("长");
        dimensions.wording.summary = "长".repeat(3_000);
        let general = active_card(GENERAL_DOCUMENT_TYPE, dimensions);
        let block = render_style_layers(
            Some(&general),
            None,
            "",
            StylePurpose::Section,
            LAYERS_TOTAL_BUDGET,
        );
        assert!(block.contains(LAYER_TRUNCATION_MARK), "{block}");
        assert!(!block.contains(&"长".repeat(3_000)), "长句应被截断");
        assert!(block.chars().count() < 3_000, "{block}");

        // 总预算不足时先裁通用层：本次与类型层先占额。
        let general = active_card(GENERAL_DOCUMENT_TYPE, layer_dimensions("通用"));
        let mut type_dimensions = layer_dimensions("类型");
        type_dimensions.wording.summary = "类".repeat(3_000);
        let type_card = active_card("月度总结", type_dimensions);
        let block = render_style_layers(
            Some(&general),
            Some(&type_card),
            "写作风格：本次",
            StylePurpose::Section,
            600,
        );
        assert!(block.contains("### 本次写作要求"), "{block}");
        assert!(block.contains("### 文稿类型风格：月度总结"), "{block}");
        assert!(!block.contains("### 个人通用风格"), "通用层应先被裁剪：{block}");
    }

    #[test]
    fn style_layers_dedupe_rules_and_let_task_override_both_cards() {
        let mut general_dimensions = layer_dimensions("通用");
        general_dimensions.wording.rules = vec!["统一规则".to_string()];
        let general = active_card(GENERAL_DOCUMENT_TYPE, general_dimensions);
        let mut type_dimensions = layer_dimensions("类型");
        type_dimensions.wording.rules = vec!["统一规则".to_string(), "类型独有".to_string()];
        let type_card = active_card("月度总结", type_dimensions);

        let without_task = render_style_layers(
            Some(&general),
            Some(&type_card),
            "",
            StylePurpose::Section,
            LAYERS_TOTAL_BUDGET,
        );
        assert_eq!(without_task.matches("统一规则").count(), 1, "{without_task}");
        assert!(without_task.contains("类型独有"), "{without_task}");
        assert!(without_task.contains("冲突规则按优先级去重 1 条"), "{without_task}");

        let with_task = render_style_layers(
            Some(&general),
            Some(&type_card),
            "写作要求：按统一规则执行",
            StylePurpose::Section,
            LAYERS_TOTAL_BUDGET,
        );
        assert_eq!(with_task.matches("统一规则").count(), 1, "{with_task}");
        assert!(with_task.contains("本次 > 类型 > 通用"), "{with_task}");
    }

    #[test]
    fn style_layers_empty_without_any_layer_content() {
        assert_eq!(
            render_style_layers(None, None, "", StylePurpose::Outline, LAYERS_TOTAL_BUDGET),
            ""
        );
        assert_eq!(
            render_style_layers(None, None, "  \n ", StylePurpose::Review, LAYERS_TOTAL_BUDGET),
            ""
        );
    }

    #[test]
    fn style_layers_fall_back_to_default_sources_without_general_card() {
        let type_card = active_card("年度总结", layer_dimensions("类型"));
        let block = render_style_layers_with_defaults(
            None,
            DEFAULT_SOURCES,
            Some(&type_card),
            "",
            StylePurpose::Outline,
            LAYERS_TOTAL_BUDGET,
        );
        assert!(block.contains("### 个人通用风格"), "{block}");
        assert!(block.contains("#### 默认底稿：style-guide.md"), "{block}");
        assert!(block.contains("### 文稿类型风格：年度总结"), "{block}");
    }
}
