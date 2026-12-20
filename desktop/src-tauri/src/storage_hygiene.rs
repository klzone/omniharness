//! 存储卫生与空间清理（启动期静默维护 + 设置页按类清理）。

use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::app_paths::AppPaths;
use crate::reading_store;
use crate::rss_store;
use crate::settings;

const ORPHAN_TMP_AGE_SECS: u64 = 24 * 60 * 60;
const ENGINE_STATE_RETENTION_SECS: u64 = 14 * 24 * 60 * 60;
const RSS_RETENTION_DAYS: u64 = 30;
const TRASH_RETENTION_SECS: u64 = 30 * 24 * 60 * 60;
const EXPORT_RETENTION_SECS: u64 = 30 * 24 * 60 * 60;
const STAGING_RETENTION_SECS: u64 = 7 * 24 * 60 * 60;
const KEEP_RECENT_SNAPSHOTS: usize = 5;
const SAMPLE_LIMIT: usize = 5;

#[derive(Debug, Clone, Serialize)]
pub struct SpaceCleanupCategory {
    pub id: String,
    pub label: String,
    pub description: String,
    pub files: usize,
    pub bytes: u64,
    pub sample_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpaceCleanupPreview {
    pub total_files: usize,
    pub total_bytes: u64,
    pub categories: Vec<SpaceCleanupCategory>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpaceCleanupReport {
    pub ok: bool,
    pub deleted_files: usize,
    pub freed_bytes: u64,
    pub failures: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct RootScope {
    app_root: PathBuf,
    work_root: Option<PathBuf>,
    vault_root: Option<PathBuf>,
    artifacts_root: Option<PathBuf>,
    reading_root: Option<PathBuf>,
}

impl RootScope {
    fn from_app_paths(paths: &AppPaths) -> Self {
        let loaded = settings::load(&paths.config).ok();
        let work_root = loaded
            .as_ref()
            .and_then(|s| s.working_root.as_deref())
            .filter(|p| !p.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| paths.root.parent().map(|p| p.join("work")));
        let vault_root = loaded
            .as_ref()
            .and_then(|s| s.knowledge_vault_root.as_deref())
            .filter(|p| !p.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| paths.root.parent().map(|p| p.join("库")));
        let artifacts_root = loaded
            .as_ref()
            .and_then(|s| s.artifact_root.as_deref())
            .filter(|p| !p.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| paths.root.parent().map(|p| p.join("workspace/artifacts")));
        let reading_root = reading_store::resolve_reading_root(paths).ok();
        Self {
            app_root: paths.root.clone(),
            work_root,
            vault_root,
            artifacts_root,
            reading_root,
        }
    }

    fn all_sync_roots(&self) -> Vec<PathBuf> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for opt in [
            Some(self.app_root.clone()),
            self.work_root.clone(),
            self.vault_root.clone(),
            self.artifacts_root.clone(),
            self.reading_root.clone(),
        ] {
            if let Some(p) = opt {
                if p.is_dir() && seen.insert(p.clone()) {
                    out.push(p);
                }
            }
        }
        out
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn modified_secs(path: &Path) -> Option<u64> {
    fs::symlink_metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

fn is_orphan_tmp_name(name: &str) -> bool {
    if name.ends_with(".tmp") {
        return true;
    }
    if let Some(idx) = name.rfind(".tmp-") {
        let tail = &name[idx + 5..];
        return !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit() || c == '-');
    }
    false
}

fn walk_orphan_tmps(dir: &Path, cutoff_secs: u64, depth: usize, removed: &mut usize) {
    if depth > 8 || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if meta.is_dir() {
            if matches!(name.as_str(), ".git" | "node_modules" | "target" | "dist") {
                continue;
            }
            walk_orphan_tmps(&path, cutoff_secs, depth + 1, removed);
        } else if meta.is_file() && is_orphan_tmp_name(&name) {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(u64::MAX);
            if mtime < cutoff_secs && fs::remove_file(&path).is_ok() {
                *removed += 1;
            }
        }
    }
}

pub(crate) fn cleanup_orphan_temps_in(roots: &[PathBuf], now_secs: u64) -> usize {
    let cutoff = now_secs.saturating_sub(ORPHAN_TMP_AGE_SECS);
    let mut removed = 0usize;
    for root in roots {
        walk_orphan_tmps(root, cutoff, 0, &mut removed);
    }
    removed
}

pub(crate) fn cleanup_old_engine_state_at(app_root: &Path, now_secs: u64) -> usize {
    let state_dir = app_root.join("engine-state");
    if !state_dir.is_dir() {
        return 0;
    }
    let cutoff = now_secs.saturating_sub(ENGINE_STATE_RETENTION_SECS);
    let mut removed = 0usize;
    let terminal = ["succeeded", "failed", "cancelled", "interrupted", "timed_out", "stale"];

    if let Ok(entries) = fs::read_dir(&state_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("omni-") || !name.ends_with(".json") {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(u64::MAX);
            if mtime >= cutoff {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let st = val.get("state").and_then(|v| v.as_str()).unwrap_or("");
            if (terminal.contains(&st) || val.get("stale").and_then(|v| v.as_bool()) == Some(true))
                && fs::remove_file(&path).is_ok()
            {
                removed += 1;
            }
        }
    }

    let results_dir = state_dir.join("results");
    if let Ok(entries) = fs::read_dir(&results_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(u64::MAX);
            if mtime < cutoff && fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// 启动期静默维护：后台延迟 4 秒执行，零阻塞主线程。
pub(crate) fn spawn_startup_maintenance(paths: AppPaths) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(4));
        let now = now_epoch_secs();
        let scope = RootScope::from_app_paths(&paths);
        let _ = cleanup_orphan_temps_in(&scope.all_sync_roots(), now);
        let _ = cleanup_old_engine_state_at(&scope.app_root, now);
        let _ = rss_store::prune_expired_articles(&paths, RSS_RETENTION_DAYS);
    });
}

#[derive(Debug, Clone)]
struct CandidateTarget {
    path: PathBuf,
    is_dir: bool,
    files: usize,
    bytes: u64,
}

fn dir_stats(dir: &Path) -> (usize, u64) {
    let mut files = 0usize;
    let mut bytes = 0u64;
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let (f, b) = dir_stats(&path);
            files += f;
            bytes += b;
        } else if meta.is_file() {
            files += 1;
            bytes += meta.len();
        }
    }
    (files, bytes)
}

fn collect_older_files(dir: &Path, cutoff_secs: u64, depth: usize, out: &mut Vec<CandidateTarget>) {
    if depth > 6 || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_older_files(&path, cutoff_secs, depth + 1, out);
        } else if meta.is_file() {
            let mtime = modified_secs(&path).unwrap_or(u64::MAX);
            if mtime < cutoff_secs {
                out.push(CandidateTarget {
                    path,
                    is_dir: false,
                    files: 1,
                    bytes: meta.len(),
                });
            }
        }
    }
}

fn collect_trash_targets(scope: &RootScope, now_secs: u64) -> Vec<CandidateTarget> {
    let cutoff = now_secs.saturating_sub(TRASH_RETENTION_SECS);
    let mut trash_roots = vec![scope.app_root.join("threads/.trash")];
    if let Some(work) = &scope.work_root {
        trash_roots.push(work.join(".trash"));
    }
    if let Some(vault) = &scope.vault_root {
        trash_roots.push(vault.join(".trash"));
        trash_roots.push(vault.join("知识库/.trash"));
    }
    if let Some(art) = &scope.artifacts_root {
        trash_roots.push(art.join(".trash"));
    }
    if let Some(reading) = &scope.reading_root {
        trash_roots.push(reading.join(".trash"));
    }

    let mut out = Vec::new();
    for t_root in trash_roots {
        if !t_root.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&t_root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                collect_older_files(&path, cutoff, 0, &mut out);
            } else if meta.is_file() {
                let mtime = modified_secs(&path).unwrap_or(u64::MAX);
                if mtime < cutoff {
                    out.push(CandidateTarget {
                        path,
                        is_dir: false,
                        files: 1,
                        bytes: meta.len(),
                    });
                }
            }
        }
    }
    out
}

fn walk_win_conflicts(dir: &Path, depth: usize, out: &mut Vec<CandidateTarget>) {
    if depth > 6 || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if meta.is_dir() {
            if matches!(name.as_str(), ".git" | "node_modules" | "target" | "dist") {
                continue;
            }
            walk_win_conflicts(&path, depth + 1, out);
        } else if meta.is_file() && name.contains(".win-conflict-") {
            out.push(CandidateTarget {
                path,
                is_dir: false,
                files: 1,
                bytes: meta.len(),
            });
        }
    }
}

fn collect_sync_backup_targets(scope: &RootScope) -> Vec<CandidateTarget> {
    let mut out = Vec::new();
    let sync_dir = scope.app_root.join("sync");
    if let Ok(entries) = fs::read_dir(&sync_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("first-align-backup-") {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            let (files, bytes) = dir_stats(&path);
            out.push(CandidateTarget {
                path,
                is_dir: true,
                files: files.max(1),
                bytes,
            });
        }
    }
    for root in scope.all_sync_roots() {
        walk_win_conflicts(&root, 0, &mut out);
    }
    out
}

fn collect_exports_and_staging_targets(scope: &RootScope, now_secs: u64) -> Vec<CandidateTarget> {
    let export_cutoff = now_secs.saturating_sub(EXPORT_RETENTION_SECS);
    let staging_cutoff = now_secs.saturating_sub(STAGING_RETENTION_SECS);
    let mut out = Vec::new();

    collect_older_files(&scope.app_root.join("exports/写作"), export_cutoff, 0, &mut out);
    if let Some(reading) = &scope.reading_root {
        collect_older_files(&reading.join("exports"), export_cutoff, 0, &mut out);
    }
    if let Some(art) = &scope.artifacts_root {
        if let Some(ws) = art.parent() {
            let consolidate_dir = ws.join("staging/kb-consolidate");
            if let Ok(entries) = fs::read_dir(&consolidate_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Ok(meta) = fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        continue;
                    }
                    let mtime = modified_secs(&path).unwrap_or(u64::MAX);
                    if mtime < staging_cutoff {
                        let (files, bytes) = dir_stats(&path);
                        out.push(CandidateTarget {
                            path,
                            is_dir: true,
                            files: files.max(1),
                            bytes,
                        });
                    }
                }
            }
        }
    }
    out
}

fn version_number_from_name(name: &str) -> u64 {
    let Some(rest) = name.strip_prefix('v') else {
        return 0;
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u64>().unwrap_or(0)
}

fn current_version_file(writing_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(writing_dir.join("manifest.json")).ok()?;
    let val = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let cur = val.get("current_version").and_then(|v| v.as_u64())?;
    let versions = val.get("versions").and_then(|v| v.as_array())?;
    for entry in versions {
        if entry.get("version").and_then(|v| v.as_u64()) == Some(cur) {
            if let Some(file) = entry.get("file").and_then(|v| v.as_str()) {
                return Path::new(file)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(str::to_string);
            }
        }
    }
    None
}

fn collect_history_leaf_dirs(dir: &Path, depth: usize, out: &mut Vec<CandidateTarget>) {
    if depth > 6 || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut snapshots: Vec<(u64, String, PathBuf, u64)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if meta.is_dir() {
            collect_history_leaf_dirs(&path, depth + 1, out);
        } else if meta.is_file() && name.ends_with(".md") {
            let mtime = modified_secs(&path).unwrap_or(0);
            snapshots.push((mtime, name, path, meta.len()));
        }
    }
    if snapshots.len() > KEEP_RECENT_SNAPSHOTS {
        snapshots.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        for (_, _, path, bytes) in snapshots.into_iter().skip(KEEP_RECENT_SNAPSHOTS) {
            out.push(CandidateTarget {
                path,
                is_dir: false,
                files: 1,
                bytes,
            });
        }
    }
}

fn collect_old_snapshot_targets(scope: &RootScope) -> Vec<CandidateTarget> {
    let mut out = Vec::new();
    if let Some(work) = &scope.work_root {
        let writing_root = work.join("写作");
        if let Ok(entries) = fs::read_dir(&writing_root) {
            for entry in entries.flatten() {
                let doc_dir = entry.path();
                if !doc_dir.is_dir() {
                    continue;
                }
                let versions_dir = doc_dir.join("versions");
                if !versions_dir.is_dir() {
                    continue;
                }
                let protected = current_version_file(&doc_dir);
                let Ok(v_entries) = fs::read_dir(&versions_dir) else {
                    continue;
                };
                let mut items: Vec<(u64, String, PathBuf, u64)> = Vec::new();
                for v in v_entries.flatten() {
                    let path = v.path();
                    let Ok(meta) = fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if meta.file_type().is_symlink() || !meta.is_file() {
                        continue;
                    }
                    let name = v.file_name().to_string_lossy().to_string();
                    if !name.ends_with(".md") {
                        continue;
                    }
                    items.push((version_number_from_name(&name), name, path, meta.len()));
                }
                if items.len() <= KEEP_RECENT_SNAPSHOTS {
                    continue;
                }
                items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
                for (_, name, path, bytes) in items.into_iter().skip(KEEP_RECENT_SNAPSHOTS) {
                    if protected.as_deref() == Some(name.as_str()) {
                        continue;
                    }
                    out.push(CandidateTarget {
                        path,
                        is_dir: false,
                        files: 1,
                        bytes,
                    });
                }
            }
        }
    }
    if let Some(vault) = &scope.vault_root {
        let kb_history = vault.join("知识库/.history");
        collect_history_leaf_dirs(&kb_history, 0, &mut out);
    }
    out
}

fn summarize_category(
    id: &str,
    label: &str,
    description: &str,
    targets: &[CandidateTarget],
) -> SpaceCleanupCategory {
    let mut files = 0usize;
    let mut bytes = 0u64;
    let mut sample_paths = Vec::new();
    for t in targets {
        files += t.files;
        bytes += t.bytes;
        if sample_paths.len() < SAMPLE_LIMIT {
            sample_paths.push(t.path.display().to_string());
        }
    }
    SpaceCleanupCategory {
        id: id.to_string(),
        label: label.to_string(),
        description: description.to_string(),
        files,
        bytes,
        sample_paths,
    }
}

pub(crate) fn space_cleanup_scan_scope(scope: &RootScope, now_secs: u64) -> SpaceCleanupPreview {
    let trash = collect_trash_targets(scope, now_secs);
    let sync_backups = collect_sync_backup_targets(scope);
    let exports_staging = collect_exports_and_staging_targets(scope, now_secs);
    let old_snapshots = collect_old_snapshot_targets(scope);

    let categories = vec![
        summarize_category(
            "trash",
            "各域回收站（超过 30 天）",
            "工作区、知识库、成果与阅读目录下超过 30 天的软删文件",
            &trash,
        ),
        summarize_category(
            "sync_backups",
            "同步对齐备份与冲突副本",
            "首次对齐备份目录与双端同步产生的 .win-conflict-* 副本",
            &sync_backups,
        ),
        summarize_category(
            "exports_staging",
            "旧导出副本（超过 30 天）与残留暂存",
            "超过 30 天的写作/阅读导出文件，以及超过 7 天的知识整理暂存目录",
            &exports_staging,
        ),
        summarize_category(
            "old_snapshots",
            "旧版本与知识库历史快照（保留最近 5 版）",
            "写作历史版本与知识库页面历史，均保留最新 5 版与当前版",
            &old_snapshots,
        ),
    ];

    let total_files = categories.iter().map(|c| c.files).sum();
    let total_bytes = categories.iter().map(|c| c.bytes).sum();
    SpaceCleanupPreview {
        total_files,
        total_bytes,
        categories,
    }
}

pub(crate) fn space_cleanup_apply_scope(
    scope: &RootScope,
    categories: &[String],
    now_secs: u64,
) -> SpaceCleanupReport {
    let wanted: BTreeSet<&str> = categories.iter().map(|s| s.trim()).collect();
    let mut targets = Vec::new();
    if wanted.contains("trash") {
        targets.extend(collect_trash_targets(scope, now_secs));
    }
    if wanted.contains("sync_backups") {
        targets.extend(collect_sync_backup_targets(scope));
    }
    if wanted.contains("exports_staging") {
        targets.extend(collect_exports_and_staging_targets(scope, now_secs));
    }
    if wanted.contains("old_snapshots") {
        targets.extend(collect_old_snapshot_targets(scope));
    }

    let mut deleted_files = 0usize;
    let mut freed_bytes = 0u64;
    let mut failures = Vec::new();
    for target in targets {
        let res = if target.is_dir {
            fs::remove_dir_all(&target.path)
        } else {
            fs::remove_file(&target.path)
        };
        match res {
            Ok(()) => {
                deleted_files += target.files;
                freed_bytes += target.bytes;
            }
            Err(e) => failures.push(format!("{}：{e}", target.path.display())),
        }
    }
    SpaceCleanupReport {
        ok: failures.is_empty(),
        deleted_files,
        freed_bytes,
        failures,
    }
}

pub fn space_cleanup_scan(paths: &AppPaths) -> SpaceCleanupPreview {
    let scope = RootScope::from_app_paths(paths);
    space_cleanup_scan_scope(&scope, now_epoch_secs())
}

pub fn space_cleanup_apply(paths: &AppPaths, categories: &[String]) -> SpaceCleanupReport {
    let scope = RootScope::from_app_paths(paths);
    space_cleanup_apply_scope(&scope, categories, now_epoch_secs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omnidesk-hygiene-{tag}-{}-{}",
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_scope(base: &Path) -> RootScope {
        let app_root = base.join("app");
        let work_root = base.join("work");
        let vault_root = base.join("库");
        let artifacts_root = base.join("workspace/artifacts");
        let reading_root = base.join("reading");
        for p in [&app_root, &work_root, &vault_root, &artifacts_root, &reading_root] {
            fs::create_dir_all(p).unwrap();
        }
        RootScope {
            app_root,
            work_root: Some(work_root),
            vault_root: Some(vault_root),
            artifacts_root: Some(artifacts_root),
            reading_root: Some(reading_root),
        }
    }

    #[test]
    fn cleanup_orphan_temps_removes_only_old_tmp_files() {
        let base = temp_root("tmp");
        let scope = make_scope(&base);
        let old_tmp = scope.work_root.as_ref().unwrap().join(".a.tmp-123");
        let fresh_tmp = scope.work_root.as_ref().unwrap().join(".b.tmp");
        let normal = scope.work_root.as_ref().unwrap().join("keep.md");
        fs::write(&old_tmp, "old").unwrap();
        fs::write(&fresh_tmp, "fresh").unwrap();
        fs::write(&normal, "keep").unwrap();

        // 把“当前时间”设到 2 天后，确保 0s 的 old_tmp 被判为过期，而我们测试时用 now_secs=mtime+3600 测 fresh
        let file_mtime = modified_secs(&old_tmp).unwrap();
        let removed_fresh = cleanup_orphan_temps_in(&scope.all_sync_roots(), file_mtime + 60);
        assert_eq!(removed_fresh, 0);
        assert!(old_tmp.exists());

        // 删除 normal 不受影响
        let removed_old =
            cleanup_orphan_temps_in(&scope.all_sync_roots(), file_mtime + ORPHAN_TMP_AGE_SECS + 10);
        assert_eq!(removed_old, 2);
        assert!(!old_tmp.exists());
        assert!(!fresh_tmp.exists());
        assert!(normal.exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cleanup_old_engine_state_keeps_running_and_recent_removes_old_terminal() {
        let base = temp_root("eng");
        let scope = make_scope(&base);
        let state_dir = scope.app_root.join("engine-state");
        let results_dir = state_dir.join("results");
        fs::create_dir_all(&results_dir).unwrap();

        let old_done = state_dir.join("omni-1.json");
        let old_running = state_dir.join("omni-2.json");
        let old_result = results_dir.join("omni-1.txt");
        fs::write(&old_done, r#"{"state":"succeeded"}"#).unwrap();
        fs::write(&old_running, r#"{"state":"running"}"#).unwrap();
        fs::write(&old_result, "big result").unwrap();

        let mtime = modified_secs(&old_done).unwrap();
        let removed = cleanup_old_engine_state_at(
            &scope.app_root,
            mtime + ENGINE_STATE_RETENTION_SECS + 10,
        );
        assert_eq!(removed, 2);
        assert!(!old_done.exists());
        assert!(!old_result.exists());
        assert!(old_running.exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn space_cleanup_scan_and_apply_respects_categories_and_keep_limits() {
        let base = temp_root("space");
        let scope = make_scope(&base);
        let work = scope.work_root.as_ref().unwrap();
        let vault = scope.vault_root.as_ref().unwrap();

        // 1. 回收站
        let trash_file = work.join(".trash/任务/t1.md");
        fs::create_dir_all(trash_file.parent().unwrap()).unwrap();
        fs::write(&trash_file, "trashed").unwrap();

        // 2. 同步备份与冲突副本
        let align_bak = scope.app_root.join("sync/first-align-backup-20261220");
        fs::create_dir_all(&align_bak).unwrap();
        fs::write(align_bak.join("a.md"), "bak").unwrap();
        let conflict = work.join("note.win-conflict-123.md");
        fs::write(&conflict, "conflict").unwrap();

        // 3. 写作版本保留最近 5 版（7 -> 留 3..7，删 1..2）
        let doc_dir = work.join("写作/w1");
        let ver_dir = doc_dir.join("versions");
        fs::create_dir_all(&ver_dir).unwrap();
        fs::write(
            doc_dir.join("manifest.json"),
            r#"{"current_version": 7, "versions": [{"version": 7, "file": "versions/v7_final.md"}]}"#,
        )
        .unwrap();
        for i in 1..=7 {
            let name = if i == 7 {
                "v7_final.md".to_string()
            } else {
                format!("v{i}_draft.md")
            };
            fs::write(ver_dir.join(name), format!("content {i}")).unwrap();
        }

        // 4. 知识库历史保留最近 5 版
        let kb_hist = vault.join("知识库/.history/概念/card");
        fs::create_dir_all(&kb_hist).unwrap();
        for i in 1..=6 {
            fs::write(kb_hist.join(format!("10000{i}-abc.md")), format!("hist {i}")).unwrap();
        }

        let mtime = modified_secs(&trash_file).unwrap();
        let future = mtime + TRASH_RETENTION_SECS + 100;
        let preview = space_cleanup_scan_scope(&scope, future);
        assert_eq!(preview.categories[0].files, 1); // trash
        assert_eq!(preview.categories[1].files, 2); // sync_backups
        assert_eq!(preview.categories[3].files, 3); // 2 old writing versions + 1 old kb history

        let report = space_cleanup_apply_scope(
            &scope,
            &["sync_backups".to_string(), "old_snapshots".to_string()],
            future,
        );
        assert!(report.ok);
        assert_eq!(report.deleted_files, 5);
        assert!(!align_bak.exists());
        assert!(!conflict.exists());
        assert!(!ver_dir.join("v1_draft.md").exists());
        assert!(!ver_dir.join("v2_draft.md").exists());
        assert!(ver_dir.join("v7_final.md").exists());
        assert!(trash_file.exists(), "未勾选 trash 不应删除");
        let _ = fs::remove_dir_all(&base);
    }
}
