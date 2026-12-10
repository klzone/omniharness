#!/usr/bin/env python3
"""OD-WT-610 写作工作台页：静态源码检查。

证据等级：静态源码检查。不开窗口、不调用模型、不读用户数据、不写业务数据。
检查点覆盖任务卡：
  * WritingStudio 页签组新增「任务」工作台；
  * 九态分组、十二类筛选、进行中在前/已定稿与已归档置后；
  * 自然语言 -> 604 解析 -> 问题清单补全 -> 用户确认 -> 604 创建 -> 列表刷新；
  * 任务详情显示状态/类型/周期/素材数量，大纲与正文入口调用 606/607 只读命令；
  * 无任务/解析失败/读取失败/筛选为空各自空态；
  * 只经 shell/api 封装，不直连 Tauri invoke；不造演示数据。

用法：python3 tests/verification/desktop/verify_writing_ui_610.py [--json PATH]
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
SRC = REPO / "desktop" / "src"

CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((name, bool(ok), detail))


def css_radius(css: str, selector: str) -> str | None:
    """Return the first border-radius declared for an exact selector."""
    cleaned = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    for match in re.finditer(r"([^{}]+)\{([^{}]*)\}", cleaned):
        selectors = [part.strip() for part in match.group(1).split(",")]
        if selector not in selectors or "border-radius" not in match.group(2):
            continue
        radius = re.search(r"border-radius:\s*([^;]+);", match.group(2))
        if radius:
            return radius.group(1).strip()
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", type=Path)
    args = ap.parse_args()

    workbench_path = SRC / "shell" / "WritingWorkbench.tsx"
    workbench = workbench_path.read_text(encoding="utf-8") if workbench_path.exists() else ""
    outline_editor = (SRC / "shell" / "WritingOutlineEditor.tsx").read_text(encoding="utf-8")
    section_editor = (SRC / "shell" / "WritingSectionEditor.tsx").read_text(encoding="utf-8")
    studio = (SRC / "shell" / "WritingStudio.tsx").read_text(encoding="utf-8")
    desk = (SRC / "shell" / "WritingDesk.tsx").read_text(encoding="utf-8") + "\n" + (SRC / "shell" / "WritingDeskPanels.tsx").read_text(encoding="utf-8")
    canvas = (SRC / "shell" / "WritingCanvas.tsx").read_text(encoding="utf-8")
    assistant_rail = (SRC / "shell" / "WritingAssistantRail.tsx").read_text(encoding="utf-8")
    theme = (SRC / "theme.css").read_text(encoding="utf-8")
    api = (SRC / "api.ts").read_text(encoding="utf-8")
    lib = (REPO / "desktop" / "src-tauri" / "src" / "lib.rs").read_text(encoding="utf-8") + "\n" + "\n".join(
        p.read_text(encoding="utf-8")
        for p in sorted((REPO / "desktop" / "src-tauri" / "src" / "commands").glob("*.rs"))
    )

    check(
        "workbench_component_exists",
        workbench_path.exists() and "export function WritingWorkbench" in workbench,
        "新增 WritingWorkbench.tsx 并导出工作台组件",
    )
    check(
        "writing_studio_tab_integration",
        'import { WritingWorkbench } from "./WritingWorkbench"' in studio
        and 'data-writing-tab="workbench"' in studio
        and "<WritingWorkbench />" in studio
        and 'workspaceTab === "workbench"' in studio,
        "WritingStudio 页签组新增「任务」页签并渲染工作台",
    )
    check(
        "tab_group_keeps_pipeline_and_materials",
        'role="tablist"' in studio
        and 'data-writing-tab="pipeline"' in studio
        and 'data-writing-tab="materials"' in studio
        and 'aria-selected={workspaceTab === "pipeline"}' in studio
        and 'aria-selected={workspaceTab === "materials"}' in studio,
        "原稿件与素材篮页签保留，只新增任务视图",
    )
    check(
        "workbench_no_direct_invoke",
        "invoke<" not in workbench and "invoke(" not in workbench,
        "工作台只经 shell/api 封装，不直连 Tauri invoke",
    )
    check(
        "list_uses_writing_list",
        ".writingList({})" in workbench
        and 'data-writing-task-list=""' in workbench
        and "setItems(listing.items)" in workbench,
        "任务列表经 writingList 读取并落入列表状态",
    )
    check(
        "api_wrapper_and_command",
        "writingList(" in api
        and '"writing_list"' in api
        and "fn writing_list(" in lib
        and "writing_list," in lib
        and "list_writing_tasks" in lib,
        "api 封装 writingList 与宿主 writing_list 命令注册齐全",
    )
    check(
        "brief_editor_editable",
        "<WritingBriefPanel" in desk
        and "shell.writingUpdate({" in desk
        and 'data-writing-brief-edit=""' in desk
        and 'task.status !== "已归档" && task.status !== "已取消"' in desk
        and '"writing_update"' in api
        and "fn writing_update(" in lib
        and "writing_update," in lib,
        "文档简报可编辑；终态隐藏编辑入口；命令封装与注册齐全",
    )
    check(
        "status_grouping_all_nine",
        all(
            status in workbench
            for status in (
                "需求待整理",
                "素材收集中",
                "大纲待确认",
                "写作中",
                "待核验",
                "待审核",
                "已定稿",
                "已归档",
                "已取消",
            )
        )
        and "STATUS_ORDER.map" in workbench
        and "data-writing-status-group={group.status}" in workbench,
        "九个写作状态都进入分组渲染",
    )
    check(
        "active_before_closed",
        workbench.index('"需求待整理"') < workbench.index('"已定稿"')
        and workbench.index('"写作中"') < workbench.index('"已归档"')
        and workbench.index('"待审核"') < workbench.index('"已定稿"'),
        "进行中状态排在已定稿/已归档之前",
    )
    check(
        "type_filter_all_twelve",
        all(
            value in workbench
            for value in (
                "月度总结",
                "年度总结",
                "专项汇报",
                "经验交流",
                "典型案例",
                "调研报告",
                "工作方案",
                "领导讲话",
                "工作简报",
                "专题分析",
                "会议发言",
                "个人述职",
            )
        )
        and "DOCUMENT_TYPES.map" in workbench
        and "data-writing-type-filter={type}" in workbench,
        "十二类文体都可筛选",
    )
    check(
        "type_filter_toggle",
        "setTypeFilter(typeFilter === type ? null : type)" in workbench
        and "aria-pressed={typeFilter === type}" in workbench,
        "类型筛选选中态可再次取消",
    )
    check(
        "create_flow_parse",
        "shell.writingRequirementPrepare(text)" in workbench
        and "host.submitTask({" in workbench
        and 'intent: "material_writing"' in workbench
        and "shell.writingRequirementApply(result.content)" in workbench,
        "自然语言先经 604 准备提示词、模型解析、宿主校验落地",
    )
    check(
        "create_flow_questions",
        "data-writing-questions=\"\"" in workbench
        and "draft.questions.map" in workbench
        and "data-writing-question-answer={index}" in workbench,
        "问题清单逐项渲染并可补全",
    )
    check(
        "create_flow_confirm",
        "data-writing-create-submit=\"\"" in workbench
        and "shell.writingCreateFromRequirement" in workbench
        and "!draft.title?.trim() || !draft.document_type" in workbench,
        "用户确认后调用 604 创建，类型与标题未定不能提交",
    )
    check(
        "list_refresh_after_create",
        "setReloadTick((n) => n + 1)" in workbench
        and "}, [reloadTick]);" in workbench,
        "创建成功后刷新任务列表",
    )
    check(
        "detail_meta",
        "data-writing-task-detail={task.writing_id}" in workbench
        and "task.selected_material_ids.length" in workbench
        and "task.selected_knowledge_ids.length" in workbench
        and "task.writing_period" in workbench,
        "详情显示状态/类型/周期/素材与知识数量",
    )
    can_think_at = workbench.find("const canThink")
    can_think_block = workbench[can_think_at:can_think_at + 220] if can_think_at >= 0 else ""
    default_tab_at = workbench.find("setTab(")
    default_tab_block = workbench[default_tab_at:default_tab_at + 260] if default_tab_at >= 0 else ""
    check(
        "detail_think_for_demand",
        "需求待整理" in can_think_block
        and "需求待整理" in default_tab_block
        and '[{ key: "think" as DetailTab, label: "思考" }' in workbench,
        "需求待整理也显示思考页签，并默认停在思考",
    )
    check(
        "detail_outline_entry",
        "<WritingOutlineEditor writingId={task.writing_id}" in workbench
        and 'tab === "outline"' in workbench
        and ".writingOutlineGet(writingId)" in outline_editor
        and 'data-writing-outline-editor=""' in outline_editor,
        "详情大纲页签挂载 611 编辑器，编辑器调用 606 只读命令",
    )
    check(
        "detail_section_entry",
        "<WritingSectionEditor writingId={task.writing_id}" in workbench
        and 'tab === "section"' in workbench
        and ".writingSectionGet(writingId, selectedNo)" in section_editor
        and 'data-writing-section-editor=""' in section_editor,
        "详情正文页签挂载 611 编辑器，编辑器调用 607 只读命令",
    )
    check(
        "empty_state_no_tasks",
        "还没有写作任务。在上面描述要写什么，解析后创建。" in workbench
        and 'data-writing-empty=""' in workbench,
        "无任务空态真实，不展示占位任务",
    )
    check(
        "empty_state_filter",
        "这个类型下还没有任务。" in workbench,
        "类型筛选为空单独提示",
    )
    check(
        "empty_state_list_error",
        "读取写作任务失败：" in workbench
        and 'data-writing-list-error=""' in workbench
        and "正在读取写作任务…" in workbench,
        "读取中、读取失败与空态分开呈现",
    )
    check(
        "empty_state_parse_error",
        "解析失败：" in workbench
        and 'data-writing-parse-error=""' in workbench,
        "解析失败有独立错误态与重试入口",
    )
    check(
        "broken_files_reported",
        'data-writing-list-broken=""' in workbench
        and "未计入列表" in workbench,
        "损坏任务文件如实计数，不静默丢弃",
    )
    check(
        "sort_by_updated",
        "b.updated_at.localeCompare(a.updated_at)" in workbench,
        "同状态内按更新时间倒序",
    )
    check(
        "material_count_helper",
        "task.selected_material_ids.length + task.selected_knowledge_ids.length" in workbench,
        "素材包数量由任务已选素材与知识计数派生",
    )
    check(
        "no_fixture_data",
        not any(
            token in workbench
            for token in ("const SAMPLE", "mockTasks", "fixture", "示例任务", "演示任务")
        ),
        "组件内没有虚构任务或演示数据",
    )
    check(
        "style_uses_theme_tokens",
        "neu-inset-field" in workbench,
        "输入与新建表单使用既有 theme.css 新拟物令牌",
    )
    check(
        "canvas_three_column_layout",
        "wd-canvas-shell" in desk
        and "OutlineRail" in desk
        and "AssistantRail" in desk
        and "CanvasStatusBar" in desk
        and 'data-writing-canvas=""' in canvas
        and ".wd-canvas-shell" in theme
        and ".wd-canvas-statusbar" in theme,
        "写作台改为正文画布三栏与底部状态条",
    )
    check(
        "canvas_quiet_stage_and_detail_polish",
        'className="wd-canvas-stage-dot"' in desk
        and 'className="wd-canvas-stage-label"' in desk
        and "stageLabel" not in canvas
        and 'wd-outline-dot is-' in canvas
        and "wd-canvas-more-group" in desk
        and "wd-canvas-more-sep" in theme
        and "向 AI 助手提问" in assistant_rail
        and ".wd-canvas-stage-dot" in theme
        and ".wd-outline-dot.is-done" in theme,
        "写作分页精修：阶段点、目录状态点、菜单分组与短占位落地",
    )
    check(
        "canvas_draft_layer",
        "writingDraftGet" in api
        and "writingDraftSave" in api
        and "writingDraftCommit" in api
        and "writingQuickStart" in api
        and "WritingDraftState" in (SRC / "types.ts").read_text(encoding="utf-8")
        and "画布需要新宿主" in desk
        and "writingCanvasWords" in desk,
        "草稿读取/保存/提交/快速开始有前端封装，宿主缺失时诚实降级",
    )
    check(
        "canvas_focus_mode",
        "setFullscreen" in desk
        and "Cmd+Shift+F" in desk
        and "wd-canvas-focus-para" in theme
        and "wd-canvas-save-dot" in theme,
        "专注模式全屏、快捷键与段落聚焦样式就位",
    )
    check(
        "canvas_assistant_rail",
        "WritingAssistantRail" in desk
        and 'data-writing-assistant-rail=""' in assistant_rail
        and all(token in assistant_rail for token in ("对话", "资料", "审校"))
        and 'data-writing-assistant-context=' in assistant_rail
        and ".wd-assist-rail" in theme,
        "右栏占位升级为三页签 AI 助手侧栏",
    )
    check(
        "canvas_assistant_actions",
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
        and "materialCreate" in assistant_rail
        and "writingSelectMaterials" in assistant_rail,
        "首批八动作路由到既有命令；资料一次采纳",
    )
    check(
        "canvas_assistant_stop",
        'data-writing-assistant-stop=""' in assistant_rail
        and "host.cancelTask" in assistant_rail
        and "助手需要新宿主" in assistant_rail
        and "assistantFocusTick" in desk
        and "runWritingPrompt" in assistant_rail,
        "生成过程有停止与已用时；宿主缺失时降级；Cmd+K 聚焦",
    )
    check(
        "canvas_selection_toolbar",
        'data-writing-selection-toolbar=""' in canvas
        and 'data-writing-selection-preview=""' in desk
        and "writingAssistantPrompt" in assistant_rail
        and all(action in canvas for action in ("润色", "精简", "扩写", "查证", "改写")),
        "选中文字轻量工具条与对照预览",
    )
    check(
        "canvas_co_creation_default_and_drop",
        "const [assistantCollapsed, setAssistantCollapsed] = useState(false)" in desk
        and "wd-rail-handle-label\">AI 助手" in assistant_rail
        and 'data-writing-assistant-drop={dropAction.kind}' in assistant_rail
        and 'data-writing-assistant-undo=""' in assistant_rail
        and "dropActionFor" in assistant_rail
        and "appendParagraphs" in assistant_rail
        and ".wd-assist-drop" in theme,
        "搭档默认展开；空稿铺入、有稿插末尾、选区替换，并可撤销上次落纸",
    )
    check(
        "canvas_selection_ask_assistant",
        'data-writing-selection-ask=""' in canvas
        and "onAskAssistant" in canvas
        and "onAskAssistant" in desk
        and "assistantSelection" in desk
        and "assistantSelectionRange" in desk
        and "selectionRange={assistantSelectionRange ?? canvasSelectionRange}" in desk
        and "onApplySectionRange" in assistant_rail
        and "assistantFocusTick" in desk,
        "划词工具条增加「问搭档」，引用上下文与实时选区分离，替换保留精确范围",
    )
    check(
        "canvas_dual_writing_mode",
        'const [writingMode, setWritingMode] = useState<WritingMode>("light")' in desk
        and "defaultWritingMode(task" in desk
        and "toggleWritingMode" in desk
        and 'data-writing-mode-toggle={mode}' in canvas
        and 'data-writing-mode-toggle="light"' in desk
        and 'minimal={writingMode === "light"}' in desk
        and 'writingMode === "light" ? "← 作品"' in desk
        and 'writingMode === "light" ? modelChip(true) : null' in desk
        and 'earlyStage && writingMode === "formal"' in desk
        and '!focusMode && writingMode === "formal"' in desk
        and 'data-writing-export=""' in desk
        and ".wd-canvas-mode-chip" in theme,
        "轻写作/严肃材料双模式：轻写作收敛顶栏底栏，严肃材料保留全部流程与侧栏",
    )
    check(
        "canvas_assistant_streaming",
        "onTaskEvent" in assistant_rail
        and "shouldAcceptTaskEvent" in assistant_rail
        and "extractStreamingReply" in assistant_rail
        and "streamingFailure" in assistant_rail
        and "busyRef" in assistant_rail
        and "writingIdRef.current !== originId" in assistant_rail
        and 'data-writing-assistant-streaming={run ? "" : undefined}' in assistant_rail
        and "host.cancelTask" in assistant_rail,
        "助手对话逐字流式渲染，seq 防串台，取消/失败保留片段",
    )
    export_panel_path = SRC / "shell" / "WritingExportPanel.tsx"
    export_panel = (
        export_panel_path.read_text(encoding="utf-8") if export_panel_path.exists() else ""
    )
    check(
        "canvas_export_wiring",
        export_panel_path.exists()
        and "WritingExportPanel" in desk
        and "writingExport" in export_panel
        and all(fmt in export_panel for fmt in ('"md"', '"docx"', '"pdf"', '"html"'))
        and 'data-writing-export-format={item.key}' in export_panel
        and 'data-writing-export-panel=""' in export_panel
        and "finishLightAndExport" in desk
        and "轻写作完成并导出" in desk
        and 'testId="writing-finish-export"' in desk
        and ".wd-export-formats" in theme,
        "四格式导出复用既有 writing_export；轻写作可先提交草稿并定稿再导出",
    )
    check(
        "canvas_selection_verify_card",
        'data-writing-selection-verify=""' in desk
        and "data-writing-selection-verdict=" in desk
        and 'data-writing-selection-explanation=""' in desk
        and 'data-writing-selection-copy=""' in desk
        and all(token in desk for token in ("知识库有来源", "互联网公开来源", "无法确认出处"))
        and "复制解释" in desk
        and "不要改写文字" in desk,
        "查证结果为独立只读卡，复制解释不改正文",
    )
    check(
        "canvas_assistant_review_tab",
        "writingConsistencyCheck" in assistant_rail
        and 'data-writing-consistency-item=' in assistant_rail
        and "深度审阅" in assistant_rail
        and 'data-writing-assistant-deep-review=""' in assistant_rail,
        "审校页签展示一致性问题并可跳深度审阅",
    )
    check(
        "canvas_entry_sources_and_research",
        'data-writing-entry="library"' in desk
        and 'data-writing-entry="research"' in desk
        and "data-writing-source-panel" in desk
        and 'setDrawer({ kind: "sources" })' in desk
        and "assistantResearchTick" in desk,
        "入口页「带入内容」接来源面板，「专题研究」切右栏研究页签",
    )
    check(
        "canvas_study_entry",
        'data-writing-study=""' in desk
        and 'data-writing-quick-seed=""' in desk
        and 'data-writing-blank-paper=""' in desk
        and 'data-writing-formal-entry=""' in desk
        and 'data-writing-shelf=""' in desk
        and "data-writing-shelf-card={item.writing_id}" in desk
        and "今天想写点什么" in desk
        and "seedPrompt" in desk
        and "onSeedConsumed" in desk
        and "firstSentence" in desk
        and "relativeTime" in desk
        and "const [entryOpen, setEntryOpen] = useState(true)" in desk
        and "if (entryOpen) return;" in desk
        and "if (showStudy || !task)" in desk
        and "setEntryOpen(true)" in desk
        and ".wd-study-paper" in theme
        and ".wd-shelf-grid" in theme,
        "书房入口：灵感大输入框、轻次入口与作品书架",
    )
    research_panel_path = SRC / "shell" / "WritingResearchPanel.tsx"
    research_panel = (
        research_panel_path.read_text(encoding="utf-8")
        if research_panel_path.exists()
        else ""
    )
    check(
        "research_panel_contract",
        research_panel_path.exists()
        and "WritingResearchPanel" in assistant_rail
        and "writingResearchPrompt" in research_panel
        and "writingResearchApply" in research_panel
        and "writingWebSearch" in research_panel
        and "materialCreate" in research_panel,
        "研究面板复用宿主计划/合成提示词与素材创建通道",
    )
    home_chat = (SRC / "shell" / "HomeChat.tsx").read_text(encoding="utf-8")
    check(
        "home_writing_scene_entry",
        'data-testid="home-writing-entry"' in home_chat
        and "最近稿件" in home_chat
        and "writingList({})" in home_chat
        and "带入写作" in home_chat
        and "想先聊聊思路" in home_chat,
        "首页写作场景显示入口页与最近稿件，保留带入写作",
    )

    radius_rules = {
        ".wd-canvas-section-input": "2px",
        ".wd-canvas-focus-para": "2px",
        ".wd-research-query": "2px",
        ".wd-assist-msg": "2px",
        ".wd-assist-preview": "2px",
        ".wd-assist-brief": "2px",
        ".wd-assist-issue": "2px",
        ".wd-assist-input": "4px",
        ".wd-canvas-stage": "8px",
        ".wd-drawer": "16px",
        ".wd-drawer-left": "0 16px 16px 0",
        ".wd-assist-rail": "12px",
        ".wd-canvas-outline": "12px",
        ".wd-rail": "12px",
        ".wd-review-workspace": "12px",
        ".wd-canvas-paper": "12px",
        ".wd-paper": "12px",
        ".wd-progress-track": "3px",
    }
    radius_mismatch = [
        f"{selector}={css_radius(theme, selector)}"
        for selector, expected in radius_rules.items()
        if css_radius(theme, selector) != expected
    ]
    check(
        "writing_radius_scale",
        not radius_mismatch,
        "; ".join(radius_mismatch),
    )

    capsule_selectors = (
        ".wd-step-chip",
        ".wd-current-mark",
        ".wd-mode-switch",
        ".wd-assist-kind",
        ".wd-review-severity",
    )
    capsule_mismatch = [
        f"{selector}={css_radius(theme, selector)}"
        for selector in capsule_selectors
        if css_radius(theme, selector) != "999px"
    ]
    check(
        "writing_radius_capsule_whitelist",
        not capsule_mismatch,
        "; ".join(capsule_mismatch),
    )

    wd_start = theme.find(".wd-page {")
    wd_end = theme.find(".home-writing-entry {")
    wd_section = theme[wd_start:wd_end] if wd_start >= 0 and wd_end > wd_start else ""
    oversized = [
        value
        for value in re.findall(r"border-radius:\s*([^;]+);", wd_section)
        if any(14 <= int(px) <= 29 for px in re.findall(r"(\d+)px", value))
        and "16px" not in value
    ]
    check(
        "writing_radius_no_large_frame",
        wd_start >= 0 and wd_end > wd_start and not oversized,
        ", ".join(oversized),
    )

    failed = [name for name, ok, _ in CHECKS if not ok]
    payload = {
        "plan": "OD-WT-610",
        "evidence_level": "静态源码检查",
        "passed": not failed,
        "total": len(CHECKS),
        "failed": failed,
        "checks": [{"name": n, "ok": ok, "detail": d} for n, ok, d in CHECKS],
    }
    for name, ok, detail in CHECKS:
        print(("PASS  " if ok else "FAIL  ") + name + ("  — " + detail if detail and not ok else ""))
    print(f"\n{len(CHECKS) - len(failed)}/{len(CHECKS)} 通过")
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())

