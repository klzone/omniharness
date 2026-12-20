#!/usr/bin/env python3
"""OD-HARDEN-2043：发布门禁、外联校验与宿主授权的静态/脚本验证。

本脚本只做静态源码与 YAML 结构核对，外加本仓库内可离线运行的子检查；
需要真实窗口、Linux 主机或联网的项在 STATUS.md 中标「未验证」。
"""

import json
import re
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"
SRC = ROOT / "desktop" / "src-tauri" / "src"

FAILS = []
TOTAL = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global TOTAL
    TOTAL += 1
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if not ok and detail else ""))
    if not ok:
        FAILS.append(name)


def job_block(text: str, name: str) -> str:
    """按两格缩进的 job 名切出 YAML 片段，避免跨 job 误判。"""
    lines = text.splitlines()
    start = None
    for idx, line in enumerate(lines):
        if line.startswith("  " + name + ":"):
            start = idx
            break
    if start is None:
        return ""
    out = [lines[start]]
    for line in lines[start + 1:]:
        if line.strip() and not line.startswith("    ") and not line.startswith("  " + name):
            if line.startswith("  ") and not line.startswith("   "):
                break
            if not line.startswith(" "):
                break
        out.append(line)
    return "\n".join(out)


def production(source: str) -> str:
    return source.split("\n#[cfg(test)]", 1)[0]


def function_block(source: str, name: str) -> str:
    for marker in ("fn " + name + "(", "fn " + name + "<"):
        start = source.find(marker)
        if start >= 0:
            break
    else:
        return ""
    tail = source[start + len(marker) :]
    for separator in [
        "\n#[tauri::command",
        "\n#[cfg(test)]",
        "\npub(crate) fn ",
        "\npub(crate) struct ",
        "\npub fn ",
        "\nfn ",
        "\nstruct ",
        "\n/// ",
    ]:
        index = tail.find(separator)
        if index >= 0:
            tail = tail[:index]
    return source[start : start + len(marker) + len(tail)]


def main() -> int:
    text = WORKFLOW.read_text(encoding="utf-8")
    test = job_block(text, "test")
    macos = job_block(text, "macos")
    windows = job_block(text, "windows")
    publish = job_block(text, "publish")
    meta = job_block(text, "meta")

    check("workflow_pull_request_trigger", "  pull_request:" in text)
    check("workflow_test_job", test.startswith("  test:"), "test job 缺失")
    check("test_runs_ubuntu", "runs-on: ubuntu-latest" in test)
    apt = [
        "libwebkit2gtk-4.1-dev",
        "libgtk-3-dev",
        "libayatana-appindicator3-dev",
        "librsvg2-dev",
        "patchelf",
    ]
    check("test_apt_deps", all(dep in test for dep in apt), "缺少：" + ",".join(d for d in apt if d not in test))
    check("test_cargo_lib_single_thread", "cargo test --lib -- --test-threads=1" in test)
    check("test_cargo_not_offline", "--offline" not in test, "CI 不应带 --offline")
    check("test_npm_ci_and_build", "npm ci" in test and "npm run build" in test)
    check("test_python_requirements", "scripts/python-requirements.txt" in test)
    check("test_runs_verify_scripts", "python3 verify_hardening_2043.py" in test)
    check("test_script_exists", (ROOT / "tests" / "verification" / "desktop" / "verify_hardening_2043.py").is_file())
    check("no_continue_on_error", "continue-on-error" not in text)
    check("meta_not_on_pull_request", "github.event_name != 'pull_request'" in meta)
    check("macos_needs_test", re.search(r"needs:\s*\[\s*meta\s*,\s*test\s*\]", macos) is not None)
    check("windows_needs_test", re.search(r"needs:\s*\[\s*meta\s*,\s*test\s*\]", windows) is not None)
    check(
        "publish_needs_test",
        re.search(r"needs:\s*\[\s*meta\s*,\s*test\s*,\s*macos\s*,\s*windows\s*\]", publish) is not None,
    )
    check("publish_guarded_by_meta", "needs.meta.outputs.publish == 'true'" in publish)

    # T2：令牌最小化、Action 固定 SHA、Dependabot。
    check("default_permissions_read", "permissions:\n  contents: read" in text)
    check("publish_only_write", "contents: write" in publish)
    other_jobs_write = sum(
        "contents: write" in job_block(text, name)
        for name in ("meta", "test", "macos", "windows")
    )
    check("build_jobs_no_write", other_jobs_write == 0)
    tag_uses = re.findall(r"uses: [^\s@]+@(v\d+|stable|main|master)\s", text)
    check("no_tag_pinned_uses", not tag_uses, ",".join(tag_uses[:3]))
    check("uses_pinned_sha", len(re.findall(r"uses: [^\s@]+@[0-9a-f]{40}(\s|\n)", text)) >= 15)
    check("rust_toolchain_pinned_version", "toolchain: 1.99.1" in test)
    check("dependabot_actions", (ROOT / ".github" / "dependabot.yml").is_file())

    # 任务 C：外联 URL 统一校验。
    guard = (SRC / "net_guard.rs").read_text(encoding="utf-8")
    rss = (SRC / "rss_store.rs").read_text(encoding="utf-8")
    shell = (SRC / "task_shell.rs").read_text(encoding="utf-8")
    lib = (SRC / "lib.rs").read_text(encoding="utf-8")
    check("net_guard_module_registered", "pub mod net_guard;" in lib)
    check(
        "net_guard_entry",
        "pub fn assert_public_http_url(raw: &str)" in guard
        and "pub fn assert_url_addresses(" in guard
    )
    check("net_guard_denies_cgnat", "CGNAT" in guard and "100" in guard)
    check("net_guard_maps_ipv4_mapped", "to_ipv4_mapped()" in guard)
    check("net_guard_pins_resolved", "fn pin_client(" in guard and ".resolve(" in guard)
    check("rss_manual_redirect", "redirect::Policy::none()" in rss and "MAX_FEED_REDIRECTS" in rss)
    check(
        "rss_revalidates_each_hop",
        "authorize_external_fetch(url, policy, audit_dir)" in rss
        and "feed_client(policy, &current, audit_dir)" in rss
        and "assert_url_addresses" not in rss,
    )
    # 0.2.46：同主机降级放行，跨主机仍拒绝（判定在 net_guard::downgrade_permitted）。
    check(
        "rss_downgrade_policy",
        "downgrade_permitted" in rss and "downgrade_permitted" in guard,
    )
    check("rss_private_toggle_persisted", "allow_private_feeds" in rss)
    reading_cmd = (SRC / "commands" / "reading.rs")
    reading_src = reading_cmd.read_text(encoding="utf-8") if reading_cmd.is_file() else ""
    check(
        "rss_toggle_commands",
        "fn rss_settings_get(" in reading_src
        and "fn rss_settings_set_allow_private_feeds(" in reading_src
        and "commands::reading::rss_settings_set_allow_private_feeds," in lib
    )
    check(
        "media_guarded_each_hop",
        "authorize_external_fetch(" in shell
        and "&current," in shell
        and "assert_url_addresses" not in shell,
    )
    check("media_public_only", "NetPolicy::PublicOnly" in shell)
    check("media_limit_8_mib", "REMOTE_IMAGE_MAX_BYTES: usize = 8 * 1024 * 1024" in shell)
    check(
        "media_no_stale_32_mib_text",
        "媒体超过 32 MiB" not in shell and '"32 MiB' not in shell,
    )

    # 任务 B：宿主授权的本地读取。
    access = (SRC / "host_access.rs").read_text(encoding="utf-8")
    caps = (ROOT / "desktop" / "src-tauri" / "capabilities" / "default.json").read_text(encoding="utf-8")
    check("host_access_module_registered", "pub mod host_access;" in lib)
    check("host_access_registry", "pub struct HostAccess" in access and "SELECTION_TTL" in access)
    check(
        "host_pick_commands_registered",
        "host_pick_files," in lib and "host_pick_directory," in lib,
    )
    cmd_sources = [lib] + [
        p.read_text(encoding="utf-8")
        for p in sorted((SRC / "commands").glob("*.rs"))
    ]

    def command_body(fn_name: str) -> str:
        for text in cmd_sources:
            start = text.find("fn " + fn_name + "(")
            if start >= 0:
                end = text.find("\n}\n", start)
                return text[start:] if end < 0 else text[start:end]
        return ""

    gated = [
        "task_read_attachment",
        "reading_import_book",
        "profile_import",
        "knowledge_vault_set_root",
        "task_set_library_root",
        "task_set_working_root",
        "task_set_artifact_root",
    ]
    for name in gated:
        body = command_body(name)
        check(
            "gate_" + name,
            "authorize_selected_path(&path)?" in body
            or "authorize_selected_or_known_root(&state, &path)?" in body,
            "命令没有宿主授权门",
        )
    check("dialog_capability_removed", "dialog:allow-open" not in caps)
    check(
        "no_frontend_plugin_dialog",
        all(
            '@tauri-apps/plugin-dialog' not in (ROOT / "desktop" / "src" / name).read_text(encoding="utf-8")
            for name in ["shell/HomeChat.tsx", "shell/ReadingPage.tsx", "shell/KnowledgeVaultPage.tsx", "SettingsPanel.tsx"]
        ),
    )
    check("frontend_uses_host_picks", (ROOT / "desktop" / "src" / "shell" / "HomeChat.tsx").read_text(encoding="utf-8").count("host.pickFiles(") >= 1)
    check("dropped_paths_registered_in_host", "tauri::WindowEvent::DragDrop" in lib)
    for fragment in ["/.ssh", "/.aws", "/.gnupg", "/.kube", "/.config/gcloud", "/.docker", "/library/keychains", "id_rsa", "id_ed25519", ".env"]:
        check("credential_fragment_" + fragment.strip("/."), fragment in shell)

    # 任务 E：小项加固。
    outline = (SRC / "writing_outline.rs").read_text(encoding="utf-8")
    engine = (SRC / "engine_ipc.rs").read_text(encoding="utf-8")
    extract = (ROOT / "scripts" / "reading_attachment_extract.py").read_text(encoding="utf-8")
    check("docx_entity_full_scan", 'b"<!ENTITY" in raw.upper()' in extract)
    check("docx_doctype_not_rejected", "docx 正文含 DOCTYPE/ENTITY" not in extract)
    xml_guard = extract[extract.find("def _parse_xml") : extract.find("def _parse_xml") + 400]
    check("epub_entity_full_scan", 'if b"<!ENTITY" in raw.upper():' in xml_guard)
    check("epub_doctype_stripped", "DOCTYPE" in xml_guard)
    check("extract_entity_tests_exist", (ROOT / "tests" / "verification" / "desktop" / "verify_reading_entity_2043.py").is_file())
    check("engine_ipc_spawn_expects_gone", '"spawn stdout reader"' not in engine and '"spawn stderr reader"' not in engine)
    check("rss_html_unwraps_gone", ".chars().next().unwrap()" not in rss and "stack.pop().unwrap()" not in rss)
    check("outline_template_expect_gone", 'expect("内嵌默认类型模板必须是合法 JSON")' not in outline)

    def read_src(rel: str) -> str:
        return (ROOT / rel).read_text(encoding="utf-8")

    host_runtime = read_src("desktop/src-tauri/src/host_runtime.rs")
    lib_prod = lib
    cmd_prod_texts = [production(t) for t in cmd_sources[1:]]
    prod_all = "\n".join(cmd_prod_texts)
    registry = lib.split("tauri::generate_handler![")[1].split("])", 1)[0]
    gate = function_block(host_runtime, "gate_user_text")
    check(
        "gate_definition",
        "fn gate_user_text(" in gate and "red_line_scan_with" in gate and "mask_privacy" in gate,
        "统一闸门仍是红线扫描 + 隐私掩码",
    )
    check(
        "gate_error_does_not_echo_text",
        "{detail}" in gate and "{text}" not in gate and "hit.label" in gate and "hit.count" in gate,
        "拒绝信息只报命中标签与次数，不回显原文",
    )
    for command in ["task_set_importance", "task_set_quadrant", "task_set_due"]:
        check(
            "gate_covers_" + command,
            "gate_user_text(" in function_block(prod_all, command),
            f"{command} 的自由文本经过统一闸门",
        )
    task_store = read_src("desktop/src-tauri/src/task_store.rs")
    check(
        "dependency_validated",
        "fn set_depends_on(" in task_store
        and "assert_no_dependency_cycle" in task_store
        and "assert_task_exists" in task_store,
        "依赖写入前校验存在、无环与不自依赖",
    )
    task_extract_rs = read_src("desktop/src-tauri/src/task_extract.rs")
    task_extract_py = read_src("engine/omnidesk_engine/task_extract.py")
    task_extract_rs_prod = production(task_extract_rs)
    check(
        "ai_has_no_schedule_write",
        all(
            token not in task_extract_rs_prod
            for token in ["schedule_store", "schedule_generate", "create_entry", "confirm_entry"]
        )
        and all(token not in task_extract_py for token in ["schedule", "start_at", "end_at"]),
        "AI 提取链路只产任务候选，不写排期",
    )
    schedule_store = read_src("desktop/src-tauri/src/schedule_store.rs")
    schedule_prod = production(schedule_store)
    check(
        "schedule_writes_do_not_mutate_tasks",
        all(
            token not in schedule_prod
            for token in ["create_task(", "update_task(", "transition_task("]
        ),
        "排期存储写入不改任务文件",
    )
    priority = read_src("desktop/src-tauri/src/priority_rules.rs")
    priority_prod = production(priority)
    task_manager = read_src("desktop/src/shell/TaskManager.tsx")
    check(
        "task_schedule_no_sensitive_logs",
        all(token not in priority_prod + schedule_prod for token in ["println!", "eprintln!", "dbg!"])
        and "console.log" not in task_manager,
        "任务优先级、排期存储与任务界面不写调试日志",
    )
    check(
        "schedule_tests_use_temp_roots",
        "std::env::temp_dir()" in schedule_store and "std::env::temp_dir()" in priority,
        "排期相关测试数据只落临时目录",
    )
    check(
        "schedule_no_waivers",
        "#[allow(" not in schedule_store and "#[allow(" not in priority,
        "排期相关模块没有 lint 豁免",
    )

    material_store = read_src("desktop/src-tauri/src/material_store.rs")
    material_query = read_src("desktop/src-tauri/src/material_query.rs")
    material_prod = production(material_store)
    material_query_prod = production(material_query)
    project_store = read_src("desktop/src-tauri/src/project_store.rs")
    project_prod = production(project_store)
    knowledge_link = read_src("desktop/src-tauri/src/knowledge_link.rs")
    link_prod = production(knowledge_link)
    knowledge_link_store = read_src("desktop/src-tauri/src/knowledge_link_store.rs")
    link_store_prod = production(knowledge_link_store)
    gate_material = function_block(prod_all, "gate_material_text")
    gate_tags = function_block(prod_all, "gate_material_tags")
    create_impl = function_block(prod_all, "material_create_impl")
    review_impl = function_block(prod_all, "material_review_impl")
    check(
        "gate_covers_material_create",
        all(
            token in create_impl
            for token in [
                'gate_material_text(&draft.title, policy, "素材标题")',
                'gate_material_text(&draft.content, policy, "素材正文")',
                'gate_material_text(&draft.source_quote, policy, "素材来源引用")',
                'gate_material_text(&location, policy, "素材来源定位")',
                "gate_material_tags(&draft.tags, policy)",
            ]
        )
        and "gate_user_text(" in gate_material
        and "gate_material_text(" in gate_tags,
        "material_create 全部落盘文本先过统一闸门",
    )
    check(
        "gate_covers_material_review_confirm",
        'gate_material_text(&value, policy, "素材审核理由")' in review_impl
        and "normalize_material_review_action" in review_impl
        and "material_store::review_material(" in review_impl,
        "素材审核退回/拒绝理由过闸门；确认走同一用户审核入口",
    )
    link_suggest = function_block(prod_all, "knowledge_link_suggest_impl")
    link_confirm = function_block(prod_all, "knowledge_link_confirm_impl")
    check(
        "gate_covers_knowledge_link",
        'gate_user_text(&hint, policy, "知识主题提示")' in link_suggest
        and 'gate_user_text(reason, policy, "关联理由")' in link_confirm,
        "知识关联推荐提示与确认理由过闸门",
    )
    project_create = function_block(prod_all, "project_create_impl")
    project_update = function_block(prod_all, "project_update_impl")
    check(
        "gate_covers_project_text",
        'gate_user_text(&draft.name, policy, "项目名称")' in project_create
        and 'gate_user_text(&draft.goal, policy, "项目目标")' in project_create
        and 'gate_user_text(&name, policy, "项目名称")' in project_update
        and 'gate_user_text(&goal, policy, "项目目标")' in project_update,
        "项目名称与目标过统一闸门",
    )
    check(
        "phase3_live_ipc_registered",
        all(
            name + "," in registry
            for name in [
                "material_create",
                "material_list",
                "material_get",
                "material_review",
                "project_create",
                "project_update",
                "project_list",
                "project_overview",
                "knowledge_link_suggest",
                "knowledge_link_confirm",
                "knowledge_link_remove",
            ]
        ),
        "素材/项目/知识关联存活 IPC 均已注册",
    )
    check(
        "material_review_only_user_command",
        prod_all.count("material_store::review_material(") == 1
        and "material_store::review_material(" in review_impl
        and "review_material" not in task_extract_rs_prod
        and "review_material" not in task_extract_py,
        "素材审核状态只经 material_review 用户命令推进，AI 无写入口",
    )
    stage_material = function_block(task_extract_rs, "stage_material_candidates")
    check(
        "ai_output_only_stages_candidates",
        "stage_material_candidates(" in task_extract_rs_prod
        and "material_candidates_dir(" in task_extract_rs_prod
        and "MATERIAL_CANDIDATES_DIR" in task_extract_rs_prod
        and all(
            token not in task_extract_rs_prod
            for token in [
                "material_store::create_material(",
                "material_store::update_material(",
                "review_status",
                "REVIEW_CONFIRMED",
                "ACTION_CONFIRM",
            ]
        )
        and "不确认状态" in task_extract_py
        and "review_status" not in task_extract_py,
        "模型输出只落素材候选，不生成正式素材、不写审核状态",
    )
    check(
        "candidate_defaults_pending",
        "status: MATERIAL_CANDIDATE_PENDING.to_string()" in stage_material
        and "stage_material_candidates(" in task_extract_rs_prod
        and "material_store::create_material(" not in task_extract_rs_prod
        and "material_store::review_material(" not in task_extract_rs_prod,
        "候选暂存默认待审核，提取链路不直接写正式素材",
    )
    phase3_rust_prod = "\n".join(
        [material_prod, material_query_prod, project_prod, link_prod, link_store_prod, task_extract_rs_prod]
    )
    check(
        "knowledge_write_paths_untouched",
        all(
            token not in phase3_rust_prod
            for token in [
                "vault_write::",
                "knowledge_ingest::init_vault",
                "knowledge_ingest::apply_payload",
                "knowledge_ingest::admit_raw_files",
                "knowledge_vault_create_note_for",
                "knowledge_vault_save_note_for",
            ]
        ),
        "素材/项目/关联模块不调用知识库写路径",
    )
    check(
        "knowledge_link_is_read_only",
        "read_vault_note" in link_prod
        and "search_vault" in link_prod
        and "vault_write" not in link_prod
        and "fs::write" not in link_prod,
        "知识关联推荐只读，不写回知识库",
    )
    check(
        "material_query_read_only",
        "material_store::list_materials" in material_query_prod
        and "create_material" not in material_query_prod
        and "update_material" not in material_query_prod
        and "review_material" not in material_query_prod,
        "素材查询只读，不产生写入",
    )
    work_cleanup = read_src("desktop/src-tauri/src/work_cleanup.rs")
    cleanup_prod = production(work_cleanup)
    preview = function_block(work_cleanup, "cleanup_preview")
    apply_cleanup = function_block(work_cleanup, "cleanup_apply")
    check(
        "cleanup_excludes_material_dir",
        "CLEANUP_EXCLUDED_DIRS" in work_cleanup
        and "material_store::MATERIAL_DIR" in work_cleanup
        and "pub fn is_cleanup_excluded(" in work_cleanup
        and "is_cleanup_excluded(&source)" in apply_cleanup,
        "工作记录清理显式排除素材篮",
    )
    check(
        "cleanup_material_test_exists",
        "fn materials_dir_is_excluded_from_preview_and_apply" in work_cleanup
        and "素材篮文件不得被清理移动" in work_cleanup
        and "素材篮文件字节不得变化" in work_cleanup
        and "!material_trash.exists()" in work_cleanup,
        "既有测试覆盖素材目录不被清理移动",
    )
    check(
        "cleanup_scope_does_not_scan_link_dir",
        "worklog_records::list_records" in preview
        and "task_store::list_tasks" in preview
        and "read_dir" not in preview
        and "知识关联" not in cleanup_prod
        and "link_dir" not in cleanup_prod,
        "清理只列记录与任务，不遍历知识关联目录",
    )
    rebuild_for = function_block(prod_all, "knowledge_vault_rebuild_index_for")
    rebuild_cmd = function_block(prod_all, "knowledge_vault_rebuild_index")
    knowledge_vault = read_src("desktop/src-tauri/src/knowledge_vault.rs")
    check(
        "rebuild_index_separated_from_work",
        "configured_vault_root" in rebuild_for
        and "knowledge_vault::scan_vault" in rebuild_for
        and "vault_index::build_from_scan" in rebuild_for
        and all(
            token not in rebuild_for
            for token in ["work_root", "material_store", "worklog_records", "task_store"]
        )
        and "configured_vault_root" in rebuild_cmd
        and "work_root" not in rebuild_cmd,
        "索引重建只读知识库根，不进入 work/ 数据",
    )
    check(
        "vault_root_outside_app_root",
        "assert_vault_root_allowed" in knowledge_vault
        and "不能放在应用自身数据目录内" in knowledge_vault,
        "知识库根禁止落在应用数据目录内",
    )
    vault_index_tests = read_src("desktop/src-tauri/src/vault_index/tests.rs")
    check(
        "rebuild_links_recoverable_test",
        "fn rebuild_after_add_modify_delete_matches_from_scratch" in vault_index_tests
        and "note_links(" in vault_index_tests
        and "fn external_edits_are_visible_after_rebuild" in vault_index_tests,
        "既有测试覆盖重建后链接恢复与外部编辑可见",
    )
    task_extract_test = read_src("tests/verification/engine-interface/adapter/test_task_extract_unit.py")
    ui_security_paths = [
        "shell/KnowledgeLinkPanel.tsx",
        "shell/WritingStudio.tsx",
        "shell/WorkRecordLibrary.tsx",
        "shell/TaskManager.tsx",
        "shell/KnowledgeVaultPage.tsx",
        "shell/WritingVersionPanel.tsx",
        "shell/WritingArchivePanel.tsx",
        "shell/WritingDesk.tsx",
        "shell/WritingAssistantRail.tsx",
        "shell/WritingExportPanel.tsx",
    ]
    ui_security_text = "\n".join(read_src("desktop/src/" + path) for path in ui_security_paths)
    synthetic_terms = ["110101199003077777", "13800138000"]
    check(
        "phase3_no_sensitive_logs",
        all(token not in phase3_rust_prod for token in ["println!", "eprintln!", "dbg!", "log::"])
        and "console.log" not in ui_security_text
        and "print(" not in task_extract_py
        and not any(term in phase3_rust_prod or term in task_extract_py for term in synthetic_terms),
        "素材/项目/关联模块与界面无调试日志，无合成敏感样本",
    )
    forbidden_terms = ["案件", "线索", "人物画像"]
    check(
        "phase3_no_forbidden_material_terms",
        all(term not in phase3_rust_prod for term in forbidden_terms)
        and all(term not in task_extract_py for term in forbidden_terms),
        "素材提取与关联源码不含禁入材料字段",
    )
    check(
        "phase3_tests_use_temp_roots",
        all(
            "#[cfg(test)]" in source and "std::env::temp_dir()" in source
            for source in [
                material_store,
                material_query,
                project_store,
                knowledge_link,
                knowledge_link_store,
                task_extract_rs,
            ]
        ),
        "素材/项目/关联/提取测试只落临时目录",
    )
    check(
        "phase3_test_data_fictional_declared",
        "全部虚构数据" in task_extract_test
        and all(
            "虚构" in source or "合成" in source
            for source in [material_store, project_store, knowledge_link_store, material_query]
        ),
        "Python 与 Rust 夹具声明并保持虚构数据",
    )

    writing_store = read_src("desktop/src-tauri/src/writing_store.rs")
    store_prod = production(writing_store)
    document_store = read_src("desktop/src-tauri/src/document_store.rs")
    writing_collect = read_src("desktop/src-tauri/src/writing_collect.rs")
    collect_prod = production(writing_collect)
    writing_outline = read_src("desktop/src-tauri/src/writing_outline.rs")
    outline_prod = production(writing_outline)
    writing_section = read_src("desktop/src-tauri/src/writing_section.rs")
    section_prod = production(writing_section)
    writing_review = read_src("desktop/src-tauri/src/writing_review.rs")
    review_prod = production(writing_review)
    export_engine = read_src("desktop/src-tauri/src/export_engine.rs")
    export_prod = production(export_engine)
    writing_records = read_src("desktop/src-tauri/src/writing_records.rs")
    records_prod = production(writing_records)
    vault_archive = read_src("desktop/src-tauri/src/vault_archive.rs")
    archive_prod = production(vault_archive)
    docx_helper = read_src("desktop/src-tauri/scripts/writing_docx_export.py")
    api_shell = read_src("desktop/src/api/shell.ts")
    check(
        "gate_covers_model_preference",
        "fn writing_model_preference_save_impl(" in prod_all
        and 'gate_user_text(&request.writing_id, policy, "写作任务编号")' in prod_all
        and "writing_store::save_model_preference(" in prod_all
        and "fn is_model_token(" in store_prod
        and "pub fn validate_model_preference(" in store_prod,
        "任务级模型偏好的令牌白名单与统一闸门仍生效",
    )
    check(
        "gate_covers_collect_select",
        'gate_user_text(&request.writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_collect_materials_impl")
        and 'gate_user_text(&note, policy, "素材选择说明")' in function_block(prod_all, "writing_select_materials_impl"),
        "素材收集编号与采纳说明过闸门",
    )
    check(
        "gate_covers_collect_candidates",
        all(
            'gate_user_text(keyword, policy, "素材候选检索词")' in function_block(prod_all, name)
            for name in ["writing_worklog_candidates_impl", "writing_task_candidates_impl"]
        )
        and "worklog_candidates(root, &keyword)" in function_block(prod_all, "writing_worklog_candidates_impl")
        and "task_candidates(root, &keyword)" in function_block(prod_all, "writing_task_candidates_impl"),
        "候选检索词过闸门后只读检索",
    )
    check(
        "gate_covers_outline",
        'gate_user_text(&request.writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_outline_generate_impl")
        and "gate_outline_text(&mut request.outline, policy)" in function_block(prod_all, "writing_outline_confirm_impl")
        and 'gate_user_text(&note, policy, "大纲确认说明")' in function_block(prod_all, "writing_outline_confirm_impl")
        and all(
            token in function_block(prod_all, "gate_outline_text")
            for token in [
                'apply(&mut outline.title, "大纲标题")',
                'apply(&mut outline.writing_purpose, "大纲写作目的")',
                "for point in outline.core_points.iter_mut()",
                'apply(point, "大纲核心观点")',
                'apply(&mut section.heading, "大纲章节标题")',
                'apply(&mut section.focus, "大纲章节写作重点")',
                'apply(value, "大纲小节标题")',
            ]
        ),
        "大纲生成/确认的用户文本全部过闸门",
    )
    check(
        "gate_covers_section_live",
        'gate_user_text(&request.writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_section_generate_impl")
        and 'gate_user_text(writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_section_get_impl")
        and 'gate_user_text(&request.writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_section_revise_impl")
        and 'gate_user_text(&request.instruction, policy, "修订补充说明")' in function_block(prod_all, "writing_section_revise_impl"),
        "章节生成/读取/修订的用户文本全部过闸门",
    )
    check(
        "gate_covers_version",
        all(
            "gate_user_text(" in function_block(prod_all, name)
            for name in [
                "writing_version_list_impl",
                "writing_version_diff_impl",
                "writing_version_restore_impl",
            ]
        ),
        "版本列表/对比/恢复均先过写作编号闸门",
    )
    check(
        "gate_covers_transition_export",
        'gate_user_text(&value, policy, "状态迁移理由")' in function_block(prod_all, "writing_status_transition_impl")
        and 'gate_user_text(&request.writing_id, &policy, "写作任务编号")' in function_block(prod_all, "writing_export"),
        "状态迁移理由与导出编号均过闸门",
    )
    check(
        "gate_covers_archive_feedback",
        'gate_user_text(&request.writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_archive_impl")
        and all(
            token in function_block(prod_all, "writing_knowledge_feedback_impl")
            for token in [
                'gate_user_text(&selection.title, policy, "知识回流标题")',
                'gate_user_text(&selection.content, policy, "知识回流内容")',
                'gate_user_text(&selection.source_quote, policy, "知识回流来源原文")',
            ]
        ),
        "归档编号与知识回流标题/正文/来源原文过闸门",
    )
    check(
        "phase4_live_ipc_registered",
        all(
            name + "," in registry
            for name in [
                "writing_list",
                "writing_update",
                "writing_collect_materials",
                "writing_worklog_candidates",
                "writing_task_candidates",
                "writing_select_materials",
                "writing_outline_generate",
                "writing_outline_confirm",
                "writing_outline_get",
                "writing_section_generate",
                "writing_section_get",
                "writing_section_revise",
                "writing_draft_get",
                "writing_draft_save",
                "writing_draft_commit",
                "writing_quick_start",
                "writing_version_list",
                "writing_version_diff",
                "writing_version_restore",
                "writing_status_transition",
                "writing_export",
                "writing_archive",
                "writing_knowledge_feedback",
                "writing_model_preference_save",
                "writing_assistant_prompt",
                "writing_assistant_parse",
                "writing_assistant_messages",
                "writing_research_prompt",
                "writing_research_apply",
            ]
        )
        and "pub mod writing_assistant;" in lib_prod
        and "pub mod writing_research;" in lib_prod,
        "写作存活 IPC 均已注册且助手/研究模块仍在",
    )
    check(
        "writing_draft_ipc_gates_user_text",
        'gate_user_text(&request.writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_draft_save_impl")
        and 'gate_user_text(&section.content, policy, "草稿章节正文")' in function_block(prod_all, "writing_draft_save_impl")
        and 'gate_user_text(&note, policy, "草稿提交说明")' in function_block(prod_all, "writing_draft_commit_impl")
        and 'gate_user_text(writing_id, policy, "写作任务编号")' in function_block(prod_all, "writing_draft_get_impl")
        and 'gate_user_text(&title, policy, "文稿标题")' in function_block(prod_all, "writing_quick_start_impl")
        and 'gate_user_text(&document_type, policy, "文稿类型")' in function_block(prod_all, "writing_quick_start_impl")
        and 'gate_user_text(&seed, policy, "起稿首句")' in function_block(prod_all, "writing_quick_start_impl"),
        "草稿与快速起稿的用户文本全部过闸门",
    )
    check(
        "gate_covers_assistant_research",
        all(
            token in function_block(prod_all, "writing_assistant_prompt_impl")
            for token in [
                'gate_user_text(&request.writing_id, policy, "写作任务编号")',
                '"写作助手选中文字"',
                '"写作助手消息"',
                "worklog_records::is_safe_id",
                "writing_assistant::build_assistant_prompt",
            ]
        )
        and all(
            token in function_block(prod_all, "writing_assistant_parse")
            for token in [
                'gate_user_text(&result_text, &policy, "写作助手结果")',
                "writing_assistant::validate_assistant_result",
            ]
        )
        and all(
            token in function_block(prod_all, "writing_assistant_messages_impl")
            for token in [
                'gate_user_text(&request.writing_id, policy, "写作任务编号")',
                '"写作助手消息内容"',
                '"写作助手模型名"',
                "worklog_records::is_safe_id",
                "writing_assistant::append_assistant_message",
                "writing_assistant::list_assistant_messages",
            ]
        )
        and all(
            token in function_block(prod_all, "writing_research_prompt_impl")
            for token in [
                'gate_user_text(&request.writing_id, policy, "写作任务编号")',
                '"研究主题"',
                '"研究阶段"',
                "worklog_records::is_safe_id",
                "writing_store::read_writing_task",
            ]
        )
        and all(
            token in function_block(prod_all, "writing_research_apply")
            for token in [
                'gate_user_text(&request.stage, &policy, "研究阶段")',
                'gate_user_text(&request.result_text, &policy, "研究结果")',
                "writing_research::validate_research_result",
            ]
        ),
        "助手/研究命令的用户文本全部过闸门",
    )
    check(
        "writing_update_gates_brief_text",
        all(
            token in function_block(prod_all, "writing_update_impl")
            for token in [
                'gate_user_text(&request.writing_id, policy, "写作任务编号")',
                '(&mut patch.title, "写作标题")',
                '(&mut patch.document_type, "文稿类型")',
                '(&mut patch.writing_purpose, "写作目的")',
                '(&mut patch.audience, "目标受众")',
                '(&mut patch.writing_period, "写作周期")',
                '(&mut patch.topic, "写作主题")',
                '(&mut patch.requirements, "写作要点")',
                '(&mut patch.expected_length, "预计篇幅")',
                '(&mut patch.writing_style, "写作风格")',
                'gate_user_text(reason, policy, "简报修改说明")',
            ]
        )
        and "update_writing_brief" in function_block(prod_all, "writing_update_impl"),
        "简报编辑的用户文本与修改说明全部过闸门",
    )
    prompt_impls = "\n".join(
        [
            function_block(prod_all, name)
            for name in [
                "writing_outline_generate_impl",
                "writing_section_generate_impl",
                "writing_section_revise_impl",
                "writing_outline_confirm_impl",
                "writing_assistant_prompt_impl",
                "writing_research_prompt_impl",
                "writing_research_apply",
                "writing_draft_save_impl",
                "writing_draft_commit_impl",
                "writing_quick_start_impl",
            ]
        ]
    )
    finalize_block = function_block(prod_all, "writing_status_transition_impl")
    export_cmd = function_block(prod_all, "writing_export")
    archive_impl = function_block(prod_all, "writing_archive_impl")
    check(
        "ai_no_finalize_channel",
        prod_all.count("export_engine::finalize_snapshot(") == 1
        and "export_engine::finalize_snapshot(" in finalize_block
        and "finalize" not in prompt_impls,
        "定稿快照只在用户状态迁移命令里写，AI 提示路径无通道",
    )
    check(
        "ai_no_archive_channel",
        prod_all.count("vault_archive::archive_writing_final(") == 1
        and "vault_archive::archive_writing_final(" in archive_impl
        and "archive_writing_final" not in prompt_impls,
        "归档只在用户归档命令里写，AI 提示路径无通道",
    )
    check(
        "ai_no_export_channel",
        prod_all.count("export_engine::export_writing(") == 1
        and "export_engine::export_writing(" in export_cmd
        and "export_writing(" not in prompt_impls,
        "导出只在用户导出命令里执行，AI 提示路径无通道",
    )
    check(
        "finalize_requires_pending_review",
        "to == writing_store::STATUS_FINALIZED" in finalize_block
        and "task.status == writing_store::STATUS_PENDING_REVIEW" in finalize_block
        and "is_allowed_transition(&task.status, &to, outline_confirmed)" in finalize_block,
        "定稿快照只在待审核到已定稿的合法迁移时写",
    )
    check(
        "outline_confirmed_required_for_section",
        "if task.status != writing_store::STATUS_WRITING" in function_block(section_prod, "generate_section_prompt")
        and "writing_outline::read_confirmed_outline(root, writing_id)?" in function_block(section_prod, "generate_section_prompt"),
        "章节生成前要求任务在写作中，并强制读取已确认大纲",
    )
    check(
        "unconfirmed_outline_is_absent",
        'ok_or_else(|| "尚未确认大纲：当前没有 outline.md。".to_string())' in function_block(outline_prod, "read_confirmed_outline"),
        "没有 outline.md 时读取已确认大纲直接报错",
    )
    check(
        "transition_requires_outline",
        "writing_outline::read_confirmed_outline(root, &writing_id).is_ok()" in finalize_block
        and "(STATUS_OUTLINE_PENDING, STATUS_WRITING) => outline_confirmed" in store_prod
        and "从大纲待确认进入写作中必须确认大纲。" in writing_store,
        "大纲待确认到写作中必须已确认大纲",
    )
    check(
        "unconfirmed_material_rejected_on_adopt",
        "if material.review_status != REVIEW_CONFIRMED" in collect_prod
        and "只有已确认素材可以加入可信素材包。" in collect_prod,
        "未确认素材不能加入可信素材包",
    )
    check(
        "unconfirmed_material_rejected_in_prompts",
        "if material.review_status != REVIEW_CONFIRMED" in function_block(outline_prod, "generate_outline_prompt")
        and "if material.review_status != REVIEW_CONFIRMED" in function_block(section_prod, "load_section_materials"),
        "大纲与章节提示词再次拒绝非已确认素材",
    )
    check(
        "query_defaults_to_confirmed",
        "or_else(|| Some(REVIEW_CONFIRMED.to_string()))" in material_query_prod
        and "None => vec![REVIEW_CONFIRMED]" in collect_prod,
        "素材查询/收集默认只取已确认",
    )
    check(
        "export_sensitive_scan",
        "red_line_scan_with(&scan_text, policy)" in export_prod
        and r'format!("{}\n{}", source.title, text)' in export_prod
        and "已拒绝导出（不回显命中原文）" in export_prod,
        "导出前对标题与正文做红线扫描，命中即拒绝且不回显原文",
    )
    check(
        "export_no_network",
        all(
            token not in export_prod
            for token in ["reqwest", "ureq", "TcpStream", "UdpSocket", "std::net", "http://", "https://"]
        )
        and "Command::new(program)" in export_prod
        and r'lower.contains("src=\"http")' in export_prod
        and "公众号模板不得引用远程资源。" in export_prod
        and all(token not in docx_helper for token in ["requests", "urllib", "httpx", "socket", "urlopen"]),
        "导出只走本地渲染与本机进程，无 HTTP 客户端，远程资源被拒",
    )
    check(
        "export_receipt_local_only",
        "document_store::record_export_receipt(" in export_prod
        and "write_new_atomically(" in export_prod
        and "resolve_target_dir(app_root, config_dir, writing_id, request.target_dir.as_deref())?" in export_prod,
        "导出结果只写用户指定目录或默认导出目录并追加本地回执",
    )
    check(
        "archive_only_markdown",
        'if !name.ends_with(".md")' in archive_prod
        and "只归档 Markdown 文件：" in archive_prod
        and 'format!("文稿-{cleaned}-{}.md", writing_archive_date(now))' in archive_prod,
        "归档文件名强制 .md",
    )
    check(
        "archive_rejects_docx_pdf_html",
        '!entries[0].ends_with(".docx")' in vault_archive
        and '!entries[0].ends_with(".pdf")' in vault_archive
        and '!entries[0].ends_with(".html")' in vault_archive
        and "fn writing_archive_sanitizes_title_paths_and_only_writes_markdown(" in vault_archive,
        "既有测试断言归档目录只有 Markdown",
    )
    check(
        "archive_rejects_dirty_markdown",
        "if stripped != normalized" in archive_prod
        and "文稿不是干净 Markdown" in archive_prod
        and "归档前敏感词扫描命中" in prod_all,
        "归档前剥离校验与敏感词扫描双门禁",
    )
    check(
        "archive_request_has_no_format",
        "struct WritingArchiveRequest" in prod_all
        and all(
            token in function_block(prod_all, "writing_archive")
            for token in ["request.preview", "writing_archive_impl("]
        )
        and "format" not in function_block(prod_all, "writing_archive"),
        "归档请求只接受 writing_id/preview，不接受格式参数",
    )
    phase4_rust = "\n".join(
        [
            store_prod,
            production(document_store),
            collect_prod,
            outline_prod,
            section_prod,
            review_prod,
            export_prod,
            records_prod,
            archive_prod,
        ]
    )
    check(
        "phase4_no_sensitive_logs",
        all(
            token not in phase4_rust
            for token in ["println!", "eprintln!", "dbg!", "log::warn", "log::info", "log::error", "log::debug"]
        )
        and "console.log" not in ui_security_text
        and not any(term in phase4_rust for term in synthetic_terms),
        "写作落盘/导出/归档模块与界面无调试日志及合成敏感样本",
    )
    check(
        "phase4_no_forbidden_material_terms",
        all(term not in phase4_rust for term in forbidden_terms)
        and all(
            term not in read_src("desktop/src/shell/WritingVersionPanel.tsx")
            + read_src("desktop/src/shell/WritingArchivePanel.tsx")
            for term in forbidden_terms
        ),
        "写作落盘/导出/归档源码及相关界面不含禁入材料字段",
    )
    check(
        "phase4_tests_use_temp_roots",
        all(
            "#[cfg(test)]" in source and "std::env::temp_dir()" in source
            for source in [
                writing_store,
                document_store,
                writing_collect,
                writing_outline,
                writing_section,
                writing_review,
                export_engine,
                writing_records,
                vault_archive,
            ]
        ),
        "写作落盘/归档测试只写系统临时目录",
    )
    check(
        "phase4_test_data_fictional_declared",
        all(
            "虚构" in source or "合成" in source
            for source in [
                writing_store,
                writing_collect,
                writing_outline,
                writing_section,
                writing_review,
                export_engine,
                writing_records,
                vault_archive,
            ]
        ),
        "写作 Rust 夹具使用虚构/合成标记",
    )
    check(
        "ui_ipc_only",
        all(
            token in api_shell
            for token in [
                'invoke<WritingTask>("writing_status_transition"',
                'invoke<WritingExportOutcome>("writing_export"',
                'invoke<WritingArchiveOutcome>("writing_archive"',
                'invoke<WritingKnowledgeFeedbackOutcome>("writing_knowledge_feedback"',
            ]
        )
        and all(
            token not in ui_security_text
            for token in ["plugin-fs", "writeTextFile", "writeFile(", "readTextFile("]
        ),
        "写作状态迁移/导出/归档/回流均经 IPC，前端无直接文件系统写",
    )


    # 任务 D：拆分 lib.rs（第 1 步）。命令名集合必须与基线一致。
    baseline_path = ROOT / "tests" / "verification" / "desktop" / "evidence" / "od-harden-2043" / "commands-baseline.json"
    if baseline_path.is_file():
        baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
        current = []
        for path in sorted(SRC.rglob("*.rs")):
            current.extend(
                re.findall(
                    r"#\[tauri::command[^]]*\]\s*(?:pub(?:\([^)]*\))?\s*)?(?:async )?fn ([a-zA-Z0-9_]+)\(",
                    path.read_text(encoding="utf-8"),
                )
            )
        current = sorted(set(current))
        # 基线自 OD-GROW-301 G1 起改为「当前源码全集」口径：每次有意更新命令
        # （新增命令模块）时用 export_commands_2043.py --write 重新生成，历史
        # 的 retired/added 差额（当日摘要下线、engine_describe_if_running 新增）
        # 已包含在基线内，这里不再重复加减。命令名集合仍须与基线一一对应。
        retired: set[str] = set()
        added: set[str] = set()
        expected_names = sorted((set(baseline["names"]) - retired) | added)
        expected_count = baseline["count"] - len(retired) + len(added)
        check("d_modules_exist", (SRC / "commands" / "mod.rs").is_file() and (SRC / "commands" / "reading.rs").is_file())
        check("d_command_count_matches_baseline", len(current) == expected_count, f"{len(current)} != {expected_count}")
        check(
            "d_command_names_match_baseline",
            expected_names == current,
            str(sorted(set(expected_names) ^ set(current))[:5]),
        )

    print(f"cases={TOTAL} failures={len(FAILS)}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
