#!/usr/bin/env python3
"""OD-ARCH-094：文案写作页改版——稿件与写作对话（静态断言 + 纯函数实测）。

证据等级：
  * 静态代码检查：写作页四卡来源、三栏骨架、稿件分组、类型标签、无英文副标题、
    加载态不把「还没读到」写成 0；
  * 脚本运行：编译真实的 `desktop/src/writingStudio.ts`，用合成条目断言状态分组、
    缺省口径、90 天判定与「继续创作」选择。

**不**调用模型、不开窗口、不读真实成果目录。窗口级验证另走 `verify_writing_094.py --window`
（或用 `preview_writing_094.py` 只抓图）。

用法：python3 tests/verification/desktop/verify_writing_094.py [--json PATH]
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
DESKTOP = REPO / "desktop"
SRC = DESKTOP / "src"
RUST = DESKTOP / "src-tauri" / "src"
EVID = HERE / "evidence" / "od-arch-094"


def run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, timeout=300)


def compile_ts(files: list[Path], out_dir: Path) -> subprocess.CompletedProcess[str]:
    return run(
        [
            "npx", "--no-install", "tsc", *[str(f) for f in files],
            "--outDir", str(out_dir), "--module", "commonjs",
            "--target", "ES2022", "--skipLibCheck", "--ignoreConfig",
        ],
        DESKTOP,
    )


def invoke_top_level_keys(src: str, prefix: str = "writing_") -> dict[str, set[str]]:
    """收集 api.ts 中 invoke 调用对象的第一层键名（request 内部字段不算）。"""
    found: dict[str, set[str]] = {}
    pattern = re.compile(r'invoke<[^>]*>\s*\(\s*"([^"]+)"\s*,\s*\{')
    for match in pattern.finditer(src):
        command = match.group(1)
        if not command.startswith(prefix):
            continue
        brace = match.end() - 1
        depth = 0
        end = brace
        for index in range(brace, len(src)):
            if src[index] == "{":
                depth += 1
            elif src[index] == "}":
                depth -= 1
                if depth == 0:
                    end = index
                    break
        block = src[brace + 1:end]
        keys: set[str] = set()
        depth = 0
        part: list[str] = []
        for char in block:
            if char in "([{":
                depth += 1
            elif char in ")]}":
                depth -= 1
            if char == "," and depth == 0:
                text = "".join(part).strip()
                part = []
                key = re.match(r"([A-Za-z_$][\w$]*)\s*(?::|$)", text)
                if key:
                    keys.add(key.group(1))
            else:
                part.append(char)
        text = "".join(part).strip()
        key = re.match(r"([A-Za-z_$][\w$]*)\s*(?::|$)", text)
        if key:
            keys.add(key.group(1))
        found.setdefault(command, set()).update(keys)
    return found


PROBE = r"""
const ws = require(process.argv[2]);
const cases = [];
function check(name, ok, detail) {
  cases.push({ name, ok: !!ok, detail: detail === undefined ? null : String(detail) });
}
const NOW = 1790000000;  // 合成时钟，2026-09-21 前后
const DAY = 86400;
function file(name, status, type, ageDays) {
  return {
    relative_path: name, file_name: name, bytes: 10,
    modified_at: NOW - ageDays * DAY, scenario: "material-writing",
    is_dir: false, depth: 0, status: status, artifact_type: type,
  };
}

// 状态归一：显式值、中文别名、缺省与非法值。
check("status_draft", ws.writingStatus("draft") === "draft", ws.writingStatus("draft"));
check("status_chinese_draft", ws.writingStatus("草稿") === "draft", "");
check("status_published", ws.writingStatus("Published") === "published", "");
check("status_missing_is_finished", ws.writingStatus(null) === "finished", "");
check("status_invalid_is_finished", ws.writingStatus("whatever") === "finished", "");

// 类型归一：四种内容类型 + 未分类缺省。
const types = [["insight", "学习心得"], ["ai", "AI 知识"], ["blog", "blog"],
               ["website", "网站内容"], [null, "未分类"], ["乱写", "未分类"]];
for (const [raw, label] of types) {
  check("type_" + String(raw), ws.typeLabel(raw) === label, ws.typeLabel(raw));
}

// 分组：三组之和必须等于文件总数；目录行不计入。
const items = [
  file("a.md", "draft", "ai", 3),
  file("b.md", "published", "blog", 200),
  file("c.md", null, null, 400),
  file("d.md", "乱写", "乱写", 1),
  { relative_path: "sub", file_name: "sub", bytes: 0, modified_at: NOW, scenario: "",
    is_dir: true, depth: 0, status: null, artifact_type: null },
];
const counts = ws.statusCounts(items);
check("counts_draft", counts.draft === 1, counts.draft);
check("counts_published", counts.published === 1, counts.published);
check("counts_finished_includes_default", counts.finished === 2, counts.finished);
check("counts_sum_equals_files", counts.draft + counts.finished + counts.published === 4,
  String(counts.draft + counts.finished + counts.published));
check("dirs_excluded", ws.writingFiles(items).length === 4, ws.writingFiles(items).length);

// 90 天：只提醒成文/已发布；草稿不催；时间缺失不判定。
const stale = ws.staleFiles(items, NOW).map((f) => f.file_name).sort();
check("stale_only_finished_published", JSON.stringify(stale) === JSON.stringify(["b.md", "c.md"]),
  JSON.stringify(stale));
const draftOld = file("old-draft.md", "draft", "ai", 500);
check("old_draft_not_stale", ws.isWritingFileStale(draftOld, NOW) === false, "");
const noTime = file("no-time.md", "finished", "ai", 0);
noTime.modified_at = 0;
check("missing_time_not_stale", ws.isWritingFileStale(noTime, NOW) === false, "");
const boundary = file("boundary.md", "finished", "ai", 90);
check("exactly_90_days_not_stale", ws.isWritingFileStale(boundary, NOW) === false,
  NOW - boundary.modified_at);

// 继续创作：最近修改且未发布；全发布时不给目标。
check("continue_skips_published", ws.continueTarget(items).file_name === "d.md",
  ws.continueTarget(items).file_name);
const allPublished = [file("p1.md", "published", "blog", 1), file("p2.md", "published", "blog", 2)];
check("continue_null_when_all_published", ws.continueTarget(allPublished) === null, "");
check("continue_null_when_empty", ws.continueTarget([]) === null, "");

// 相对时间与短日期：取不到一律「—」，不猜。
check("relative_just_now", ws.relativeUpdated(NOW - 30, NOW) === "刚刚", "");
check("relative_minutes", ws.relativeUpdated(NOW - 600, NOW) === "10 分钟前", "");
check("relative_hours", ws.relativeUpdated(NOW - 7200, NOW) === "2 小时前", "");
check("relative_days", ws.relativeUpdated(NOW - 3 * DAY, NOW) === "3 天前", "");
check("relative_missing", ws.relativeUpdated(null, NOW) === "—", "");
check("relative_zero", ws.relativeUpdated(0, NOW) === "—", "");
check("short_date_missing", ws.shortDate(0) === "—", "");

// 标题：frontmatter 有就用，没有就退回（不把文件名当正文标题）。
check("title_from_frontmatter",
  ws.titleFromContent("---\ntitle: \"合成标题\"\n---\n正文") === "合成标题",
  String(ws.titleFromContent("---\ntitle: \"合成标题\"\n---\n正文")));
check("title_missing_is_null", ws.titleFromContent("# 没有元数据") === null, "");
check("title_empty_field_is_null", ws.titleFromContent("---\ntitle:\n---\n正文") === null, "");
check("fallback_title_is_not_body_title",
  ws.fallbackTitle("offline-material-writing-20261020-090000.md").includes("2026-10-20"),
  ws.fallbackTitle("offline-material-writing-20261020-090000.md"));

check("stale_days_90", ws.STALE_DAYS === 90, ws.STALE_DAYS);

process.stdout.write(JSON.stringify({ cases }) + "\n");
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json")
    args = ap.parse_args()

    cases: list[dict] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        cases.append({"name": name, "ok": bool(ok), "detail": detail})

    scene_tsx = (SRC / "shell" / "ScenePage.tsx").read_text(encoding="utf-8")
    strip_tsx = (SRC / "shell" / "SceneStatusStrip.tsx").read_text(encoding="utf-8")
    studio_tsx = (SRC / "shell" / "WritingStudio.tsx").read_text(encoding="utf-8")
    scenes_ts = (SRC / "scenes.ts").read_text(encoding="utf-8")
    art_tsx = (SRC / "shell" / "ArtifactExplorer.tsx").read_text(encoding="utf-8")
    types_ts = (SRC / "types.ts").read_text(encoding="utf-8")
    rust = (REPO / "desktop" / "src-tauri" / "src" / "task_shell.rs").read_text(encoding="utf-8")

    # ---- S03 宿主：只读、有上限、确定性缺省 ----
    check("host_entry_has_status_type",
          "pub status: Option<String>" in rust and "pub artifact_type: Option<String>" in rust, "")
    check("host_prefix_limit_16k", "ARTIFACT_FRONTMATTER_MAX_BYTES: u64 = 16 * 1024" in rust, "")
    check("host_reads_only_writing_scenario",
          'if scenario == "material-writing"' in rust, "其它场景不解析")
    check("host_defaults_are_deterministic",
          '"finished".to_string()' in rust and '"uncategorized".to_string()' in rust, "")
    check("host_never_writes_back",
          "fs::write" not in rust.split("fn read_writing_frontmatter", 1)[1].split("fn offline_relative_path_parts", 1)[0],
          "解析区间内没有写文件")
    check("host_no_persistent_cache",
          "OnceLock" not in rust.split("fn read_writing_frontmatter", 1)[1].split("fn offline_relative_path_parts", 1)[0],
          "不新增缓存")
    check("ts_types_optional",
          "status?: string | null" in types_ts and "artifact_type?: string | null" in types_ts, "")

    # ---- OD-WD-001 写作台 ----
    desk_tsx = (SRC / "shell" / "WritingDesk.tsx").read_text(encoding="utf-8") + "\n" + (SRC / "shell" / "WritingDeskPanels.tsx").read_text(encoding="utf-8")
    canvas_tsx = (SRC / "shell" / "WritingCanvas.tsx").read_text(encoding="utf-8")
    assistant_rail = (SRC / "shell" / "WritingAssistantRail.tsx").read_text(encoding="utf-8")
    theme_css = (SRC / "theme.css").read_text(encoding="utf-8")
    workbench = (SRC / "shell" / "WritingWorkbench.tsx").read_text(encoding="utf-8")
    section_editor = (SRC / "shell" / "WritingSectionEditor.tsx").read_text(encoding="utf-8")

    check("writing_desk_component", "export function WritingDesk" in desk_tsx, "")
    check(
        "writing_desk_canvas_layout",
        all(
            token in desk_tsx
            for token in (
                "wd-canvas-page",
                "wd-canvas-shell",
                "wd-canvas-main",
                "OutlineRail",
                "AssistantRail",
                "CanvasStatusBar",
            )
        )
        and 'data-writing-canvas=""' in canvas_tsx
        and 'data-writing-outline-rail=""' in canvas_tsx
        and 'data-writing-assistant-rail=""' in assistant_rail
        and ".wd-canvas-shell" in theme_css
        and ".wd-canvas-statusbar" in theme_css,
        "三栏画布：左侧章节目录、中央纸面、右侧助手占位与底部状态条",
    )
    check("writing_desk_paper_entry", 'data-writing-paper=""' in desk_tsx, "")
    check(
        "writing_desk_step_chips",
        'data-writing-steps=""' in desk_tsx
        and "wd-step-chip" in theme_css
        and "goToStep" in desk_tsx,
        "流程步骤收进标题行，可点击回到对应页面",
    )
    check(
        "writing_desk_context_drawer",
        'data-writing-context=' in desk_tsx
        and 'case "context"' in desk_tsx
        and "本章资料" in desk_tsx,
        "本章上下文入口保留在更多菜单，抽屉路由不变",
    )
    check(
        "writing_desk_library_drawer",
        'data-writing-library=""' in desk_tsx
        and 'data-writing-library-tab={item.key}' in desk_tsx
        and all(f'key: "{tab}", label:' in desk_tsx for tab in ("tasks", "artifacts", "threads")),
        "稿件 / 成果 / 对话三页签",
    )
    check(
        "writing_desk_history_entries",
        ("← 稿件库" in desk_tsx or "← 所有稿件" in desk_tsx)
        and "所有稿件" in desk_tsx
        and "对话" in desk_tsx,
        "左上角回稿件库，对话入口在右栏与更多菜单",
    )
    check(
        "writing_desk_reuses_editors",
        all(
            name in desk_tsx
            for name in (
                "WritingOutlineEditor",
                "WritingSectionEditor",
                "WritingFactCheckPanel",
                "WritingVersionPanel",
                "WritingArchivePanel",
                "WritingMaterialBasket",
            )
        ),
        "复用既有编辑器，放进抽屉",
    )
    check(
        "writing_desk_five_stage",
        all(label in desk_tsx for label in ("需求", "大纲", "写作", "核验", "定稿")),
        "",
    )
    check(
        "writing_desk_neu_ui",
        all(
            token in desk_tsx
            for token in (
                "wr-primary-button",
                "wr-ghost-button",
                "wr-icon-button",
                "var(--od-neu-sunken)",
            )
        )
        and all(
            token in theme_css
            for token in ("var(--od-neu-surface-high)", "var(--od-neu-raise-2)")
        ),
        "新拟物按钮与材质",
    )
    check(
        "writing_desk_report_serif",
        "var(--font-report-serif)" in theme_css,
        "纸面正文用报告宋体",
    )
    check(
        "writing_desk_theme_classes",
        all(cls in theme_css for cls in (".wd-page", ".wd-rail", ".wd-paper", ".wd-drawer")),
        "",
    )
    check(
        "scene_uses_writing_desk",
        (
            'import { WritingDesk } from "./WritingDesk"' in scene_tsx
            or 'import("./WritingDesk")' in scene_tsx
        )
        and "<WritingDesk" in scene_tsx,
        "",
    )
    check(
        "scene_old_writing_board_removed",
        "<WritingPipeline" not in scene_tsx
        and "<WritingContinueCard" not in scene_tsx
        and "<WritingInspirationShelf" not in scene_tsx,
        "旧三栏管理页退出主画布",
    )
    check(
        "workbench_opens_desk",
        "onOpenTask" in workbench and "onOpenTask(created.task.writing_id)" in workbench,
        "稿件库选中任务后进入写作台",
    )
    check(
        "section_initial_section",
        "initialSectionNo" in section_editor and "initialSectionNo !== undefined" in section_editor,
        "章节抽屉可定位到当前章",
    )
    check(
        "artifact_explorer_in_library",
        "showTypeLabels" in desk_tsx and "stalePaths" in desk_tsx,
        "成果页签复用成果浏览器",
    )
    collect_panel = (SRC / "shell" / "WritingCollectPanel.tsx").read_text(encoding="utf-8")
    lib_rs = (REPO / "desktop" / "src-tauri" / "src" / "lib.rs").read_text(encoding="utf-8") + "\n" + "\n".join(
        p.read_text(encoding="utf-8")
        for p in sorted((REPO / "desktop" / "src-tauri" / "src" / "commands").glob("*.rs"))
    )
    think_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_think.rs").read_text(encoding="utf-8")
    websearch_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_websearch.rs").read_text(encoding="utf-8")
    check(
        "writing_demand_transition",
        "需求待整理" in desk_tsx
        and 'to: "素材收集中"' in desk_tsx
        and "confirmDemand" in desk_tsx,
        "需求确认后可进入素材收集",
    )
    check(
        "writing_demand_think_entry",
        'data-writing-think-open=""' in desk_tsx
        and "先让 AI 帮你理清思路，再确认需求" in desk_tsx
        and "status_allows_think" in think_rs
        and "STATUS_NEEDS_ORGANIZING" in think_rs
        and "writing_think::status_allows_think(&task.status)" in lib_rs,
        "需求待整理可发起写前思考，入口与说明同屏",
    )
    check(
        "writing_collect_panel",
        "WritingCollectPanel" in desk_tsx
        and "writingCollectMaterials" in collect_panel
        and "writingSelectMaterials" in collect_panel,
        "素材候选可采纳进可信素材包",
    )
    check(
        "writing_collect_panel_knowledge_hints",
        "knowledge_hints: searchTopic ? [searchTopic] : []" in collect_panel,
        "素材收集页把任务主题词作为知识支撑提示词",
    )
    check(
        "writing_collect_websearch",
        "writingWebSearch" in collect_panel
        and "data-writing-websearch-input" in collect_panel
        and "data-writing-websearch-save" in collect_panel
        and "materialCreate" in collect_panel,
        "素材收集内可联网检索并按收藏存入素材篮",
    )
    check(
        "writing_collect_extract_and_adopt",
        "writingWebExtract" in collect_panel
        and "data-writing-websearch-read" in collect_panel
        and "materialReview" in collect_panel
        and "adopt_material_ids" in collect_panel
        and "fn writing_web_extract(" in lib_rs,
        "选中后可读全文，并在同一动作内确认与采纳",
    )
    check(
        "writing_collect_includes_pending",
        "include_pending: true" in collect_panel
        and "item.pending_review" in collect_panel
        and "去素材库审核" in collect_panel
        and "待审核" in collect_panel,
        "素材收集显式开启待审核候选，并给出审核跳转",
    )
    worklog_start = collect_panel.find("async function saveWorklogCandidates")
    worklog_end = collect_panel.find("async function saveTaskCandidates", worklog_start)
    worklog_block = collect_panel[worklog_start:worklog_end] if worklog_start >= 0 and worklog_end > worklog_start else ""
    task_end = collect_panel.find("const selectedCount", worklog_end) if worklog_end >= 0 else -1
    task_block = collect_panel[worklog_end:task_end] if worklog_end >= 0 and task_end > worklog_end else ""
    check(
        "writing_collect_worklog_candidates",
        "writingWorklogCandidates" in collect_panel
        and "writing_worklog_candidates" in lib_rs
        and "data-writing-worklog-candidates" in collect_panel
        and "data-writing-worklog-save" in collect_panel
        and 'source_type: "work_record"' in worklog_block,
        "工作记录候选可检索并勾选存为素材",
    )
    check(
        "writing_collect_task_candidates",
        "writingTaskCandidates" in collect_panel
        and "writing_task_candidates" in lib_rs
        and "data-writing-task-candidates" in collect_panel
        and "data-writing-task-save" in collect_panel
        and 'source_type: "task"' in task_block,
        "工作任务候选可检索并勾选存为素材",
    )
    check(
        "writing_collect_candidates_not_auto_adopted",
        "materialCreate" in worklog_block
        and "materialCreate" in task_block
        and "materialReview" not in worklog_block
        and "materialReview" not in task_block
        and "adopt_material_ids" not in worklog_block
        and "adopt_material_ids" not in task_block,
        "候选只进待审核素材篮，不自动采纳",
    )
    check(
        "writing_websearch_host_gate",
        'gate_user_text(&request.query, &policy, "素材检索词")' in lib_rs
        and "writing_websearch::web_search(" in lib_rs
        and "locate_cli" in websearch_rs,
        "检索词过宿主闸门，CLI 缺失时如实报错",
    )
    check(
        "writing_next_step",
        "selectedPackCount" in desk_tsx
        and "确认需求，开始收集素材" in desk_tsx
        and "收集素材" in desk_tsx,
        "状态对应下一步动作",
    )
    check(
        "writing_conversation_handoff",
        "onUseForWriting" in desk_tsx
        and "initialRequirement" in workbench
        and "带入写作" in studio_tsx,
        "写作对话可带入新建需求",
    )
    check(
        "writing_requirement_autoparse",
        "autoParsedRef" in workbench
        and "parseRequirement(initialRequirement)" in workbench,
        "从对话带入后自动开始整理需求",
    )
    check(
        "writing_requirement_fallback",
        "localRequirementDraft" in workbench
        and "data-writing-fallback-note" in workbench
        and "自动整理没有完成" in workbench,
        "模型输出不合格时按原文兜底，仍可创建",
    )
    check(
        "writing_create_enters_collect",
        'to: "素材收集中"' in workbench
        and "创建任务时已核对需求" in workbench
        and "创建并开始收集素材" in workbench,
        "创建即确认需求，直接进入素材收集",
    )
    check(
        "writing_compose_surface",
        "const composing" in desk_tsx
        and "composeOnly" in workbench
        and "composeOnly ? null" in workbench,
        "带入写作只显示新建需求，不混在稿件列表里",
    )
    outline_editor = (SRC / "shell" / "WritingOutlineEditor.tsx").read_text(encoding="utf-8")
    basket_tsx = (SRC / "shell" / "WritingMaterialBasket.tsx").read_text(encoding="utf-8")
    check(
        "writing_outline_partial_regen",
        "start_no" in outline_editor
        and "data-outline-regen-from" in outline_editor
        and "partialFrom" in outline_editor,
        "大纲可从第 N 章起局部重写，前 N-1 章保留",
    )
    check(
        "writing_section_material_mapping",
        "writingOutlineSetSectionMaterials" in section_editor
        and "data-section-library-add" in section_editor
        and "data-section-material-remove" in section_editor,
        "本章素材与整体素材库可互加互移",
    )
    check(
        "writing_paragraph_preview",
        "第 {index + 1} 段 ·" in section_editor,
        "修订段落编号带原文预览",
    )
    check(
        "writing_material_delete",
        "materialDelete" in basket_tsx and "data-material-delete" in basket_tsx,
        "素材库可按两次点击移出并同步引用",
    )
    records_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_records.rs").read_text(encoding="utf-8")
    factcheck_panel = (SRC / "shell" / "WritingFactCheckPanel.tsx").read_text(encoding="utf-8")
    check(
        "writing_material_delete_supersedes_history",
        "mark_material_references_superseded" in records_rs
        and "\"supersedes\"" in records_rs
        and "mark_material_references_superseded" in lib_rs
        and "references_superseded" in lib_rs,
        "移出素材时为历史引用与核验追加 superseded 标记行",
    )
    check(
        "writing_superseded_read_merge",
        "read_marked_jsonl" in records_rs
        and "superseded_for" in records_rs
        and "skip_serializing_if" in records_rs,
        "读取时合并标记，历史行不改写",
    )
    check(
        "writing_citation_superseded_badge",
        "data-section-citation-superseded" in section_editor
        and "来源已停用" in section_editor
        and "writingRecordsQuery" in section_editor,
        "引用来源显示「来源已停用」",
    )
    check(
        "writing_factcheck_superseded_badge",
        "data-factcheck-superseded" in factcheck_panel
        and "来源已移出" in factcheck_panel
        and "record.superseded" in factcheck_panel,
        "核验面板对 superseded 结论显示「来源已移出」",
    )
    outline_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_outline.rs").read_text(encoding="utf-8")
    section_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_section.rs").read_text(encoding="utf-8")
    check(
        "writing_knowledge_excerpt_host",
        "pub fn select_knowledge_excerpt" in section_rs
        and "MAX_PROMPT_KNOWLEDGE_CHARS: usize = 3_000" in section_rs
        and "内容有节选 · 依据条目" in section_rs
        and "（依据更新于 {date}）" in section_rs
        and "（时效未知）" in section_rs,
        "知识正文按章节关键词词法选段，单条 3000 字并标注时效",
    )
    check(
        "writing_knowledge_prompt_wiring",
        "writing_section::write_knowledge_sources" in outline_rs
        and "load_selected_knowledge(config_dir, &task.selected_knowledge_ids)" in outline_rs
        and "load_knowledge_sources(&vault_root, &knowledge_ids)" in section_rs
        and "configured_knowledge_vault_root" in section_rs
        and "知识正文未在本提示词内展开" in outline_rs
        and "知识正文未在本提示词内展开" in section_rs,
        "大纲与章节提示词都注入已选知识正文，无命中回退编号",
    )
    check(
        "writing_prompt_material_budget_single_source",
        "const MAX_PROMPT_MATERIAL_CHARS" not in outline_rs
        and "MAX_PROMPT_MATERIAL_CHARS: usize = 2_000" in section_rs
        and "writing_section::MAX_PROMPT_MATERIAL_CHARS" in outline_rs,
        "素材正文预算常量只在 writing_section 定义一次",
    )
    check(
        "writing_section_material_excerpt_by_keywords",
        "MAX_SECTION_MATERIAL_CHARS: usize = 4_000" in section_rs
        and "fn section_material_excerpt(content: &str, keywords: &[String])" in section_rs
        and "select_knowledge_excerpt(trimmed, keywords, MAX_SECTION_MATERIAL_CHARS)" in section_rs
        and "正文（内容有节选）：{body}" in section_rs
        and "clip_chars(trimmed, MAX_PROMPT_MATERIAL_CHARS)" in section_rs,
        "章节素材长正文按章节关键词选段，累计 ≤4000 字并标注节选，无命中回退前 2000 字",
    )
    check(
        "writing_knowledge_citation_records",
        "CitationSourceKind::Knowledge =>" in section_rs
        and "writing_records::append_citation(" in section_rs
        and 'rename = "knowledge"' in records_rs
        and "pub source_kind: CitationSourceKind" in records_rs,
        "章节确认把 knowledge 引用追加进 citations.jsonl",
    )
    draft_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_draft.rs").read_text(encoding="utf-8")
    check(
        "writing_draft_layer",
        'DRAFT_SCHEMA: &str = "omnidesk.writing-draft.v1"' in draft_rs
        and "pub fn draft_get(" in draft_rs
        and "pub fn draft_save(" in draft_rs
        and "pub fn draft_commit(" in draft_rs
        and "pub fn draft_discard(" in draft_rs
        and "pub fn quick_start(" in draft_rs
        and "writing_section::render_body(&outline, &sections)" in draft_rs
        and "pub mod writing_draft;" in lib_rs
        and "all_sections_confirmed" in section_rs
        and "STATUS_WRITING && all_sections_confirmed" not in section_rs
        and 'Some("全部章节已确认")' not in section_rs,
        "草稿层可连续编辑并提交版本；全部章节有内容不再隐式推进待核验",
    )
    check(
        "writing_review_handoff",
        "onReviewReady" in factcheck_panel
        and "提交审阅" in factcheck_panel
        and "onReviewReady={submitForReview}" in desk_tsx
        and 'to: "待审核"' in desk_tsx
        and "打开审阅" in desk_tsx
        and "审阅建议并定稿" in desk_tsx
        and '(to === "待核验" && reviewLane)' in desk_tsx,
        "核验完成可提交审阅；待审核点第 5 步不退回待核验，并给出定稿入口",
    )
    review_panel_tsx = (SRC / "shell" / "WritingReviewPanel.tsx").read_text(encoding="utf-8")
    check(
        "writing_review_drawer_route",
        'import { WritingReviewPanel } from "./WritingReviewPanel";' in desk_tsx
        and 'kind: "review"' in desk_tsx
        and 'case "review"' in desk_tsx
        and '<WritingReviewPanel' in desk_tsx
        and 'run: () => setDrawer({ kind: "review" })' in desk_tsx
        and "reviewLane" in desk_tsx
        and 'else if (reviewLane)' in desk_tsx
        and "setDrawer({ kind: \"review\" })" in desk_tsx[desk_tsx.find("else if (reviewLane)"):][:120]
        and 'case "versions"' in desk_tsx
        and "WritingVersionPanel" in desk_tsx
        and "shell.writingReview" in review_panel_tsx,
        "待审核下一步、提交审阅与第 6 步入审阅抽屉；版本面板入口保留",
    )
    check(
        "writing_canvas_replaces_next_card",
        ".wd-canvas-page" in theme_css
        and ".wd-canvas-paper" in theme_css
        and 'data-writing-canvas=""' in canvas_tsx
        and "wd-next" not in desk_tsx
        and "下一步 · 第" not in desk_tsx,
        "下一步大卡退出页面，正文画布成为主视觉",
    )
    check(
        "writing_desk_stage_labels",
        "FLOW_STEPS" in desk_tsx
        and all(label in desk_tsx for label in ("开始", "写作", "审校", "交付"))
        and "data-writing-stage=" in desk_tsx
        and 'aria-label="写作流程"' in desk_tsx,
        "顶部阶段简化为开始/写作/审校/交付，完整流程收进阶段菜单",
    )
    check(
        "writing_desk_three_column_canvas",
        "wd-context-rail" not in desk_tsx
        and "wd-paper-wrap" not in desk_tsx
        and 'data-writing-steps=""' in desk_tsx
        and 'data-writing-outline-rail=""' in canvas_tsx
        and 'data-writing-assistant-rail=""' in assistant_rail,
        "正文画布三栏，流程收进阶段菜单",
    )
    check(
        "writing_canvas_unstructured_empty",
        "这份稿件还没有结构化" in canvas_tsx
        and "拟大纲" in canvas_tsx
        and ".wd-canvas-empty" in theme_css
        and "这一步完成后进入" not in desk_tsx,
        "无大纲时画布如实说明并引导拟大纲",
    )

    # ---- OD-WT-811：助手侧栏、选中工具条、动作路由与停止 ----
    api_ts = (SRC / "api.ts").read_text(encoding="utf-8")
    check(
        "writing_assistant_rail_tabs",
        "export function WritingAssistantRail" in assistant_rail
        and all(label in assistant_rail for label in ("对话", "资料", "审校"))
        and 'data-writing-assistant-tab=' in assistant_rail
        and 'data-writing-assistant-context=' in assistant_rail
        and "选中 " in assistant_rail,
        "右栏三页签与上下文芯片（第 N 章·选中 X 字）",
    )
    check(
        "writing_assistant_history_from_host",
        "writingAssistantMessages" in assistant_rail
        and "writing_assistant_messages" in api_ts
        and "localStorage" not in assistant_rail,
        "对话历史只从宿主读取，前端不本地持久化",
    )
    check(
        "writing_assistant_action_whitelist",
        all(
            name in assistant_rail
            for name in (
                "search_knowledge",
                "search_worklog",
                "search_tasks",
                "search_web",
                "save_material",
                "generate_outline",
                "generate_section",
                "revise_selection",
            )
        )
        and "writingSectionRevise" in assistant_rail
        and "writingOutlineGenerate" in assistant_rail
        and "writingSectionGenerate" in assistant_rail
        and "writingCollectMaterials" in assistant_rail
        and "writingWebSearch" in assistant_rail,
        "首批八动作路由到既有命令",
    )
    check(
        "writing_assistant_stop_and_degrade",
        'data-writing-assistant-stop=""' in assistant_rail
        and "host.cancelTask" in assistant_rail
        and "runWritingPrompt" in assistant_rail
        and "助手需要新宿主" in assistant_rail
        and "writingAssistantPrompt" in api_ts
        and "writingAssistantParse" in api_ts,
        "生成中可停止；命令缺失时右栏降级",
    )
    check(
        "writing_assistant_materials_one_click",
        "materialCreate" in assistant_rail
        and "writingSelectMaterials" in assistant_rail
        and "adopt_knowledge_ids" in assistant_rail
        and 'data-writing-assistant-adopt=""' in assistant_rail
        and "writingConsistencyCheck" in assistant_rail
        and "深度审阅" in assistant_rail,
        "资料卡一次采纳，审校页签接一致性检查与深度审阅",
    )
    check(
        "writing_selection_toolbar",
        'data-writing-selection-toolbar=""' in canvas_tsx
        and all(action in canvas_tsx for action in ("润色", "精简", "扩写", "查证", "改写"))
        and 'data-writing-selection-preview=""' in desk_tsx
        and 'data-writing-selection-apply=""' in desk_tsx
        and "可能影响引用匹配" in desk_tsx
        and ".wd-assist-toolbar" in theme_css
        and ".wd-assist-preview" in theme_css,
        "选中文字浮出五动作，前后对照卡可应用/换一版/取消",
    )
    check(
        "writing_selection_suggestion_prefixes",
        all(
            token in desk_tsx
            for token in ("改写说明", "润色说明", "修改说明", "建议", "修订", "说明", "以下是")
        )
        and "function stripSuggestionPrefixes" in desk_tsx
        and "for (let pass = 0; pass < 4; pass += 1)" in desk_tsx,
        "选区建议循环剥离多层说明前缀与引导句",
    )
    check(
        "writing_selection_instruction_scope",
        "function selectionInstruction" in desk_tsx
        and "只改写用户选中的 ${chars} 字" in desk_tsx
        and "输出且仅输出替换这 ${chars} 字的新文字" in desk_tsx
        and "不要改写段落其他部分" in desk_tsx,
        "选区指令锁定选中字数与精确范围",
    )
    verify_card = desk_tsx.split("function SelectionVerifyCard", 1)[1].split(
        "function SelectionPreviewCard", 1
    )[0]
    check(
        "writing_selection_verification_card",
        'data-writing-selection-verify=""' in verify_card
        and "data-writing-selection-verdict=" in verify_card
        and 'data-writing-selection-explanation=""' in verify_card
        and 'data-writing-selection-copy=""' in verify_card
        and all(
            token in desk_tsx
            for token in ("知识库有来源", "互联网公开来源", "无法确认出处", "复制解释", "换一种解释")
        )
        and "不要改写文字" in desk_tsx
        and "SelectionVerifyCard" in desk_tsx
        and "应用" not in verify_card
        and "onApply" not in verify_card,
        "查证走独立结果卡，只读复制、无应用替换",
    )
    check(
        "writing_assistant_shortcuts",
        'key.toLowerCase() === "k"' in desk_tsx
        and "assistantFocusTick" in desk_tsx
        and "event.key === \"Enter\"" in assistant_rail
        and "metaKey" in assistant_rail,
        "Cmd+K 聚焦助手输入，Cmd+Enter 发送",
    )

    # ---- OD-WT-708/709：风格卡存储、生命周期与提示词注入 ----
    style_rs = (REPO / "desktop" / "src-tauri" / "src" / "style_card.rs").read_text(encoding="utf-8")
    review_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_review.rs").read_text(encoding="utf-8")
    check(
        "style_card_schema_and_dimensions",
        'pub const STYLE_CARD_SCHEMA: &str = "omnidesk.style-card.v1"' in style_rs
        and all(f'rename = "{key}"' in style_rs for key in ["用词", "句式", "段落结构", "论述方式", "格式惯例", "禁忌"])
        and "DIMENSION_SUMMARY_MAX_CHARS: usize = 200" in style_rs
        and "DIMENSION_RULE_MAX_CHARS: usize = 80" in style_rs
        and "DIMENSION_RULES_MAX: usize = 8" in style_rs
        and "EXAMPLES_MAX: usize = 20" in style_rs
        and "EXAMPLE_QUOTE_MAX_CHARS: usize = 300" in style_rs
        and "ANTI_EXAMPLES_MAX: usize = 10" in style_rs,
        "风格卡六维度、字数与条数上限按 Phase 3 契约落地",
    )
    check(
        "style_card_storage_and_atomic_write",
        "DIR_NAME: &str = \"风格卡\"" in style_rs
        and "is_safe_id(slug)" in style_rs
        and "write_new_atomically" in style_rs
        and "write_replace_atomically" in style_rs
        and "assert_outside_repo(&self.root)" in style_rs
        and "serde_json::from_str(&raw)" in style_rs,
        "每类文稿一张 JSON，文件名走安全 id，原子写且损坏文件明确报错",
    )
    check(
        "style_card_lifecycle",
        'pub const STATUS_CANDIDATE: &str = "candidate"' in style_rs
        and 'pub const STATUS_ACTIVE: &str = "active"' in style_rs
        and 'pub const STATUS_DISABLED: &str = "disabled"' in style_rs
        and "card.confirmed_at = Some(utc_iso8601(now))" in style_rs
        and "只有候选卡可以确认生效" in style_rs
        and "只有生效卡可以停用" in style_rs,
        "候选 → 生效 → 停用；生效必须用户确认并写 confirmed_at",
    )
    check(
        "style_card_general_scope",
        "pub const SCOPE_GENERAL: &str = \"general\"" in style_rs
        and "pub fn scope_for_document_type" in style_rs
        and "pub struct StyleCardListEntry" in style_rs,
        "通用卡复用同一组命令，列表输出单独标记 scope=general",
    )
    check(
        "style_card_prompt_injection_three_layers",
        "## 风格要求（三层组合）" in style_rs
        and "### 个人通用风格" in style_rs
        and "### 文稿类型风格：" in style_rs
        and "### 本次写作要求" in style_rs
        and "优先级：本次写作要求 > 文稿类型风格 > 个人通用风格" in style_rs
        and "LAYER_GENERAL_BUDGET: usize = 1_200" in style_rs
        and "LAYER_TYPE_BUDGET: usize = 2_000" in style_rs
        and "LAYER_TASK_BUDGET: usize = 400" in style_rs
        and "LAYERS_TOTAL_BUDGET: usize = 3_600" in style_rs
        and "LAYER_TRUNCATION_MARK: &str = \"（内容有节选）\"" in style_rs
        and "GENERAL_DOCUMENT_TYPE: &str = \"通用\"" in style_rs
        and "(GENERAL_DOCUMENT_TYPE, \"general\")" in style_rs
        and "include_str!(\"../../../knowledge/writing-style/style-guide.md\")" in style_rs,
        "通用、类型、本次三层按用途选维度，层预算 1200/2000/400，总预算 3600",
    )
    check(
        "style_card_injected_into_five_prompts",
        all(
            token in outline_rs
            for token in (
                "crate::style_card::style_layers_for(",
                "StylePurpose::Outline",
                "build_outline_prompt_with_style",
            )
        )
        and all(
            token in section_rs
            for token in (
                "crate::style_card::style_layers_for(",
                "StylePurpose::Section",
                "StylePurpose::Revise",
                "build_section_prompt_with_style",
            )
        )
        and all(
            token in review_rs
            for token in (
                "crate::style_card::style_layers_for(",
                "StylePurpose::Review",
                "render_review_prompt(",
                "style: Option<&str>",
            )
        )
        and "StylePurpose::Think" in (RUST / "writing_think.rs").read_text(encoding="utf-8"),
        "大纲、正文、修订、审校、思考五个调用点都改传用途参数",
    )
    check(
        "style_card_commands_gated_and_registered",
        all(
            name in lib_rs
            for name in [
                "style_card_list",
                "style_card_save",
                "style_card_confirm",
                "style_card_disable",
                "style_card_delete",
            ]
        )
        and "gate_style_draft(&mut draft, policy)?" in lib_rs
        and 'gate_user_text(&draft.document_type, policy, "风格卡文稿类型")' in lib_rs
        and "gate_user_text(&example.quote, policy, \"风格卡正例原文\")" in lib_rs
        and "style_card_list," in lib_rs[lib_rs.find("tauri::generate_handler!["):],
        "五个风格卡命令全部过红线/掩码并注册到 generate_handler",
    )
    check(
        "style_card_minimal_ui",
        'data-writing-style-panel=""' in desk_tsx
        and 'data-writing-style-save=""' in desk_tsx
        and 'data-writing-style-confirm=""' in desk_tsx
        and 'data-writing-style-disable=""' in desk_tsx
        and 'kind: "style"' in desk_tsx
        and "styleCardSave" in (SRC / "api.ts").read_text(encoding="utf-8")
        and "WritingStyleCardDraft" in (SRC / "types.ts").read_text(encoding="utf-8"),
        "更多/简报抽屉可打开风格管理：选类型、编辑六维度、保存候选、确认生效",
    )
    check("no_subtitle_props_in_studio", "subtitle" not in studio_tsx, "区块标题只用中文")
    check(
        "no_subtitle_props_in_scene",
        "def.subtitles" not in scene_tsx.split('scene === "writing" ? (')[1].split('scene === "weekly" ? (')[0],
        "写作台不接场景副标题",
    )
    check(
        "no_writing_english_keys",
        "studio:" not in scenes_ts.split('writing: {')[1].split("project: {")[0],
        "写作场景配置不再带英文小标",
    )

    # ---- OD-WT-810：写作助手后端与专题研究 ----
    assistant_rs = (RUST / "writing_assistant.rs").read_text(encoding="utf-8")
    research_rs = (RUST / "writing_research.rs").read_text(encoding="utf-8")
    check(
        "writing_assistant_budget_table",
        "pub const BUDGET_TOTAL: usize = 20_000" in assistant_rs
        and all(
            token in assistant_rs
            for token in [
                "BUDGET_BRIEF: usize = 800",
                "BUDGET_OUTLINE: usize = 1_500",
                "BUDGET_CURRENT_SECTION: usize = 8_000",
                "BUDGET_NEIGHBOR: usize = 400",
                "BUDGET_SELECTION: usize = 3_000",
                "BUDGET_MATERIAL_LIST: usize = 1_500",
                "BUDGET_STYLE: usize = 2_500",
                "BUDGET_HISTORY: usize = 4_000",
                "HISTORY_ROUNDS: usize = 6",
                "内容有节选",
            ]
        ),
        "助手上下文按 4.3 预算分段裁剪并标注节选",
    )
    check(
        "writing_assistant_host_action_whitelist",
        all(
            token in assistant_rs
            for token in [
                '("search_knowledge", &["keywords"])',
                '("search_worklog", &["keyword"])',
                '("search_tasks", &["keyword"])',
                '("search_web", &["query"])',
                '("save_material", &["material_id"])',
                '("generate_outline", &[])',
                '("generate_section", &["section_no"])',
                '("revise_selection", &["section_no", "instruction"])',
                "不在宿主白名单内",
            ]
        ),
        "八个动作与必要参数在宿主白名单内校验",
    )
    check(
        "writing_assistant_selection_contract",
        "五、用户精确选中的文字（含前后段作为理解上下文）" in assistant_rs
        and "用户选中：『{selection}』（{} 字）——只改写这部分，其余上下文仅用于理解，不得改写。"
        in assistant_rs
        and "只包含替换选区的新文字本身" in assistant_rs
        and "不要输出说明、前缀、引导语" in assistant_rs,
        "选中块标明精确范围，输出契约禁止说明混入",
    )
    check(
        "writing_assistant_message_log",
        'ASSISTANT_FILE: &str = "assistant.jsonl"' in assistant_rs
        and "LOG_MAX_MESSAGES: usize = 200" in assistant_rs
        and "LOG_MAX_BYTES: u64 = 2 * 1024 * 1024" in assistant_rs
        and "pub fn append_assistant_message" in assistant_rs
        and "pub fn list_assistant_messages" in assistant_rs
        and "trim_log_file" in assistant_rs,
        "assistant.jsonl 追加写并按 200 条或 2MB 保留最新记录",
    )
    check(
        "writing_assistant_consistency_rules",
        "pub fn check_consistency(" in assistant_rs
        and all(
            kind in assistant_rs
            for kind in [
                "length_deviation",
                "empty_section",
                "duplicate_paragraph",
                "citation_mismatch",
                "citation_superseded",
                "punctuation_missing",
            ]
        )
        and "SEVERITY_MUST: &str = \"必须处理\"" in assistant_rs
        and "SEVERITY_IMPORTANT: &str = \"重要\"" in assistant_rs
        and "SEVERITY_OPTIONAL: &str = \"可选\"" in assistant_rs
        and "writing_records::list_citations" in assistant_rs,
        "一致性检查六类规则与宿主严重度映射齐全，引用只读",
    )
    check(
        "writing_research_contracts",
        "pub const MAX_RESEARCH_QUERIES: usize = 6" in research_rs
        and "pub struct ResearchPlan" in research_rs
        and "pub struct ResearchBrief" in research_rs
        and "pub struct ResearchFinding" in research_rs
        and "source_refs" in research_rs
        and "open_questions" in research_rs
        and "ResearchStage::Plan" in research_rs
        and "ResearchStage::Synthesize" in research_rs,
        "研究 plan 最多 6 条检索词，brief 带 findings/source_refs/open_questions",
    )
    check(
        "writing_assistant_commands_registered",
        "pub mod writing_assistant;" in lib_rs
        and "pub mod writing_research;" in lib_rs
        and all(
            name + "," in lib_rs[lib_rs.find("tauri::generate_handler!["):]
            for name in [
                "writing_assistant_prompt",
                "writing_assistant_parse",
                "writing_assistant_messages",
                "writing_consistency_check",
                "writing_research_prompt",
                "writing_research_apply",
            ]
        ),
        "六个助手/研究命令注册到 generate_handler",
    )

    # ---- OD-WT-812 模型选择解耦与任务级切换 ----
    store_rs = (REPO / "desktop" / "src-tauri" / "src" / "writing_store.rs").read_text(
        encoding="utf-8"
    )
    adapter_py = (REPO / "engine" / "omnidesk_engine" / "web_api_adapter.py").read_text(
        encoding="utf-8"
    )
    model_picker = (SRC / "shell" / "ModelPicker.tsx").read_text(encoding="utf-8")
    rail_tsx = (SRC / "shell" / "WritingAssistantRail.tsx").read_text(encoding="utf-8")
    outline_tsx = (SRC / "shell" / "WritingOutlineEditor.tsx").read_text(encoding="utf-8")
    review_tsx = (SRC / "shell" / "WritingReviewPanel.tsx").read_text(encoding="utf-8")
    model_context = (SRC / "shell" / "writingModelContext.ts").read_text(encoding="utf-8")
    api_ts = (SRC / "api.ts").read_text(encoding="utf-8")

    check(
        "writing_model_host_decoupled",
        "fn engine_submit_params(" in lib_rs
        and 'params["provider"] = serde_json::json!(provider)' in lib_rs
        and 'params["model"] = serde_json::json!(model)' in lib_rs
        and 'params["reasoning_effort"] = serde_json::json!(effort)' in lib_rs,
        "provider/model/effort 三个可选参数独立组装，无档位也能切模型",
    )
    check(
        "writing_model_engine_session_default",
        "def _apply_session_model(" in adapter_py
        and "key = (provider, model, effort)" in adapter_py
        and "if not provider or not model:" in adapter_py
        and "self._apply_session_model(session_id, request)" in adapter_py,
        "引擎按 (provider, model, effort) 三元组应用会话模型，effort 可为空",
    )
    check(
        "writing_model_task_preference",
        "pub struct WritingModelPreference" in store_rs
        and "pub model_preference: Option<WritingModelPreference>" in store_rs
        and "pub fn save_model_preference(" in store_rs
        and "pub fn read_model_preference(" in store_rs
        and "model_preference_provider:" in store_rs
        and "fn is_model_token(" in store_rs,
        "任务偏好可读写、旧文件 default 兼容，provider/model 走字符白名单",
    )
    check(
        "writing_model_commands_registered",
        all(
            name + "," in lib_rs[lib_rs.find("tauri::generate_handler!["):]
            for name in [
                "writing_model_preference_get",
                "writing_model_preference_save",
            ]
        )
        and "writingModelPreferenceGet" in api_ts
        and "writingModelPreferenceSave" in api_ts,
        "偏好读写命令注册到宿主与前端 api",
    )
    check(
        "writing_model_scope_chip",
        'data-writing-model-chip=""' in desk_tsx
        and "<ModelPicker" in desk_tsx
        and "WRITING_MODEL_SCOPE_LABELS" in desk_tsx
        and all(
            label in desk_tsx for label in ("默认", "当前", "本任务", "仅本次")
        )
        and 'data-writing-model-scope={key}' in desk_tsx
        and "header={writingModelHeader}" in desk_tsx
        and "readOnly={modelScope" in desk_tsx,
        "顶部模型芯片复用 ModelPicker，展开四段作用域",
    )
    check(
        "writing_model_scope_default_honest",
        "默认模型在首页设置" in desk_tsx
        and 'data-writing-model-default-home=""' in desk_tsx
        and "onNavigateHome()" in desk_tsx,
        "默认作用域如实说明并跳首页，不在写作页静默重启引擎",
    )
    check(
        "writing_model_submit_settings",
        "WritingSubmitSettingsContext.Provider" in desk_tsx
        and "engineSessionId: writingEngineSession" in desk_tsx
        and "onSubmitStarted" in desk_tsx
        and "setOnceModel((previous) => (previous ? null : previous))" in desk_tsx,
        "写作台合成任务偏好 + 仅本次 + 引擎会话，一次提交后清空仅本次",
    )
    check(
        "writing_model_callsites_passthrough",
        all(
            "useWritingSubmitSettings" in source
            and "engineSessionId: settings" in source
            and "provider: settings" in source
            and "model: settings" in source
            and "reasoningEffort: settings" in source
            for source in (rail_tsx, section_editor, outline_tsx, review_tsx, workbench)
        )
        and "settings: submitSettings" in desk_tsx,
        "五个写作调用点从上下文透传 provider/model/effort/会话，签名只增可选字段",
    )
    check(
        "writing_model_picker_scopes",
        "header?: ReactNode" in model_picker
        and "readOnly?: boolean" in model_picker
        and "dropUp?: boolean" in model_picker
        and "badge?: string" in model_picker,
        "ModelPicker 只增加可选展示参数，首页调用形状不变",
    )
    check(
        "writing_model_context_module",
        "WritingSubmitSettingsContext" in model_context
        and "EMPTY_WRITING_SUBMIT_SETTINGS" in model_context
        and "useWritingSubmitSettings" in model_context,
        "设置对象集中在上下文，避免每个组件重复读取任务与路由",
    )

    # ---- OD-WT-815 写作 / 审校分时与批量应用 ----
    review_workspace_path = SRC / "shell" / "WritingReviewWorkspace.tsx"
    review_workspace = (
        review_workspace_path.read_text(encoding="utf-8")
        if review_workspace_path.exists()
        else ""
    )
    check(
        "writing_review_workspace_component",
        review_workspace_path.exists()
        and "export function WritingReviewWorkspace" in review_workspace
        and 'data-writing-review-workspace=""' in review_workspace,
        "新增审校工作区组件并保留稳定的页面标记",
    )
    check(
        "writing_review_mode_toggle",
        'data-writing-mode={key}' in desk_tsx
        and all(label in desk_tsx for label in ("写作", "审校"))
        and 'role="tablist" aria-label="写作与审校"' in desk_tsx
        and 'viewMode === "review"' in desk_tsx
        and "switchWritingMode" in desk_tsx,
        "顶部写作 / 审校分段开关切换右栏与正文只读状态",
    )
    check(
        "writing_review_mode_readonly_and_locate",
        "readOnly={readOnly || viewMode === \"review\"}" in desk_tsx
        and "reviewMode={viewMode === \"review\"}" in desk_tsx
        and "locateTarget" in desk_tsx
        and "locateTarget" in canvas_tsx
        and "setSelectionRange" in canvas_tsx
        and 'id={"wd-para-"' in canvas_tsx
        and "scrollIntoView" in canvas_tsx,
        "审校模式正文只读，问题定位滚动到段落；写作模式用选区定位",
    )
    check(
        "writing_review_sources_and_severity",
        "writingConsistencyCheck" in review_workspace
        and "writingReview" in review_workspace
        and "确定性" in review_workspace
        and "AI 判断" in review_workspace
        and all(level in review_workspace for level in ("必须处理", "重要", "可选"))
        and "事实准确性" in review_workspace
        and "政策制度表述" in review_workspace,
        "确定性问题与 AI 十维问题按宿主严重级别分组并标注来源",
    )
    check(
        "writing_review_single_apply_reused",
        "writingSectionRevise" in review_workspace
        and "writingReviewApplyFinding" in review_workspace
        and "确认应用" in review_workspace
        and "data-review-single-apply" in review_workspace,
        "AI 问题逐条复用生成修订稿与既有应用通道",
    )
    check(
        "writing_review_batch_and_undo",
        "selectedFindings" in review_workspace
        and "批量应用" in review_workspace
        and "data-review-batch-confirm" in review_workspace
        and "data-review-batch-progress" in review_workspace
        and "data-review-batch-summary" in review_workspace
        and "data-review-batch-undo" in review_workspace
        and "writingVersionList" in review_workspace
        and "writingVersionRestore" in review_workspace
        and "必须处理" in review_workspace,
        "勾选后批量逐条应用，记录批量前版本并可整体撤销",
    )
    check(
        "writing_assistant_review_mode_link",
        "onOpenReviewMode" in assistant_rail
        and "打开审校" in assistant_rail
        and "onOpenReviewMode={() => void switchWritingMode(\"review\")}" in desk_tsx
        and "WritingReviewWorkspace" in desk_tsx,
        "助手审校页签联动审校模式，轻量列表保留",
    )

    # ---- OD-WT-816 专题研究、带入内容与首页写作场景 ----
    research_panel_path = SRC / "shell" / "WritingResearchPanel.tsx"
    research_panel = (
        research_panel_path.read_text(encoding="utf-8")
        if research_panel_path.exists()
        else ""
    )
    home_chat = (SRC / "shell" / "HomeChat.tsx").read_text(encoding="utf-8")
    check(
        "writing_research_panel_component",
        research_panel_path.exists()
        and "export function WritingResearchPanel" in research_panel
        and 'data-writing-research-panel=""' in research_panel,
        "新增专题研究面板并保留稳定页面标记",
    )
    check(
        "writing_research_flow_order",
        all(
            label in research_panel
            for label in ("生成检索计划", "执行检索", "合成简报", "存为素材", "去写大纲 / 正文")
        )
        and "writingResearchPrompt" in research_panel
        and 'stage: "plan"' in research_panel
        and 'stage: "synthesize"' in research_panel
        and "writingResearchApply" in research_panel
        and "data-writing-research-query" in research_panel,
        "主题 → 可编辑检索词 → 逐条检索 → 合成简报，两段都走宿主提示词与解析",
    )
    check(
        "writing_research_sources_and_actions",
        "writingWebSearch" in research_panel
        and "writingWebExtract" in research_panel
        and "data-writing-research-extract" in research_panel
        and "data-writing-research-source" in research_panel
        and "materialCreate" in research_panel
        and "source_refs" in research_panel
        and "open_questions" in research_panel,
        "检索可读全文、勾选来源；简报可存待审核素材或带回助手",
    )
    check(
        "writing_research_tab_integration",
        "WritingResearchPanel" in assistant_rail
        and '["research", "研究"]' in assistant_rail
        and "researchSignal" in assistant_rail
        and "researchSignal={assistantResearchTick}" in desk_tsx
        and "onUseBrief" in assistant_rail,
        "助手侧栏新增研究页签，入口页可直接切过去",
    )
    check(
        "writing_source_panel_unified",
        'data-writing-source-panel=""' in desk_tsx
        and all(
            label in desk_tsx for label in ("对话", "工作记录", "任务", "知识库", "素材篮", "文件")
        )
        and "data-writing-source-tab=" in desk_tsx
        and "data-writing-source-use=" in desk_tsx
        and "writingWorklogCandidates" in desk_tsx
        and "writingTaskCandidates" in desk_tsx
        and "knowledgeVaultSearch" in desk_tsx
        and "materialList" in desk_tsx
        and "外部文件请先到工作记录页导入" in desk_tsx,
        "来源面板统一五类来源，外部文件给出诚实导入提示",
    )
    check(
        "writing_source_thread_link",
        "来源：对话《" in desk_tsx
        and "来源：对话《" in home_chat
        and 'data-writing-source-thread=' in desk_tsx
        and "requirements.match" in desk_tsx,
        "对话带入把来源写进需求首行，写作页据此显示来源",
    )
    check(
        "writing_home_entry_page",
        'data-testid="home-writing-entry"' in home_chat
        and all(
            marker in home_chat
            for marker in ('data-home-writing-entry="quick"', 'data-home-writing-entry="source"', 'data-home-writing-entry="research"')
        )
        and "writingList({})" in home_chat
        and "最近稿件" in home_chat
        and "data-home-writing-recent-item=" in home_chat
        and "带入写作" in home_chat
        and "想先聊聊思路？在这里聊，随时「带入写作」" in home_chat
        and "writingQuickStart" in home_chat,
        "首页写作场景改为入口页 + 最近稿件，对话留在下方并弱化",
    )

    # ---- OD-WT-820 实机问题：专注布局、命令参数与浮层跟随滚动 ----
    anchor_ts = (SRC / "shell" / "selectionAnchor.ts").read_text(encoding="utf-8")
    main_tsx = (SRC / "main.tsx").read_text(encoding="utf-8")
    tauri_conf = (DESKTOP / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8")
    writing_args = invoke_top_level_keys(api_ts)
    check(
        "writing_command_args_camel_case",
        writing_args.get("writing_consistency_check") == {"writingId"}
        and writing_args.get("writing_draft_get") == {"writingId"}
        and all(
            not any("_" in key for key in keys)
            for keys in writing_args.values()
        ),
        "writing 命令直接参数全用 camelCase；request 结构体内部字段不受影响",
    )
    check(
        "writing_selection_float_follows_scroll",
        "useFollowAnchor" in anchor_ts
        and "measureAnchor" in anchor_ts
        and "getBoundingClientRect" in anchor_ts
        and 'addEventListener("scroll", schedule' in anchor_ts
        and "useFollowAnchor" in canvas_tsx
        and "useFollowAnchor" in desk_tsx
        and "placeFloatingCard" in desk_tsx
        and "cardHeight" in desk_tsx,
        "工具条与预览卡按锚点元素实时测量，滚动与窗口变化时跟随并防底部遮挡",
    )
    check(
        "writing_focus_layout_guard",
        ".wd-canvas-page.is-focus .wd-canvas-main" in theme_css
        and ".wd-canvas-page.is-focus .wd-canvas-main-inner" in theme_css
        and theme_css.count("min-width: min(100%, 560px)") >= 3
        and theme_css.count(".wd-canvas-shell.is-focus") >= 6
        and ".wd-canvas-page.is-focus .wd-notice" in theme_css,
        "专注模式主栏与纸面有最小宽度，媒体查询保留单列，提示条收窄",
    )
    check(
        "writing_viewport_zoom_guard",
        "gesturestart" in main_tsx
        and "event.ctrlKey" in main_tsx
        and '"zoomHotkeysEnabled": false' in tauri_conf,
        "窗口禁用缩放手势热键，页面入口拦截触控板捏合与 Ctrl+滚轮",
    )

    # ---- 编译并执行真实派生模块 ----
    tmp = Path(tempfile.mkdtemp(prefix="od094-"))
    compiled = compile_ts([SRC / "writingStudio.ts"], tmp / "w")
    if compiled.returncode != 0:
        check("writing_module_compiles", False, compiled.stderr[-1500:])
    else:
        check("writing_module_compiles", True, "")
        probe = tmp / "probe.js"
        probe.write_text(PROBE, encoding="utf-8")
        proc = run(["node", str(probe), str(tmp / "w" / "writingStudio.js")], DESKTOP)
        if proc.returncode != 0:
            check("writing_probe_exit", False, (proc.stderr or proc.stdout)[-1500:])
        else:
            cases.extend(json.loads(proc.stdout.strip().splitlines()[-1])["cases"])

    failed = [c for c in cases if not c["ok"]]
    for c in cases:
        print(("PASS " if c["ok"] else "FAIL ") + "[WRITING-094] " + c["name"] +
              ((" :: " + c["detail"]) if (not c["ok"] and c["detail"]) else ""))
    print(f"cases={len(cases)} passed={len(cases)-len(failed)} failed={len(failed)}")

    EVID.mkdir(parents=True, exist_ok=True)
    out = Path(args.json) if args.json else EVID / "verify_writing_094.json"
    out.write_text(json.dumps({"cases": cases, "failed": len(failed)}, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    print(f"evidence -> {out}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
