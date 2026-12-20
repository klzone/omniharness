//! 设置页「软件信息」：当前版本、平台与 GitHub 地址，以及手动更新检查。

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

const REPO_URL: &str = "https://github.com/klzone/omniharness";
const RELEASES_URL: &str = "https://github.com/klzone/omniharness/releases";
const ISSUES_URL: &str = "https://github.com/klzone/omniharness/issues";
const LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/klzone/omniharness/releases/latest";

#[derive(Debug, Clone, Serialize)]
pub(crate) struct AppSoftwareInfo {
    pub(crate) version: String,
    pub(crate) platform: String,
    pub(crate) arch: String,
    pub(crate) repo_url: String,
    pub(crate) releases_url: String,
    pub(crate) issues_url: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct AppUpdateInfo {
    pub(crate) current_version: String,
    pub(crate) latest_version: String,
    pub(crate) has_update: bool,
    pub(crate) release_url: String,
    pub(crate) published_at: String,
    pub(crate) notes: String,
    pub(crate) checked_at: f64,
    pub(crate) message: String,
}

fn platform_label() -> &'static str {
    if cfg!(target_os = "windows") {
        "Windows"
    } else if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(target_os = "linux") {
        "Linux"
    } else {
        std::env::consts::OS
    }
}

fn arch_label() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

#[tauri::command(async)]
pub(crate) fn app_software_info(app: tauri::AppHandle) -> AppSoftwareInfo {
    AppSoftwareInfo {
        version: app.package_info().version.to_string(),
        platform: platform_label().to_string(),
        arch: arch_label().to_string(),
        repo_url: REPO_URL.to_string(),
        releases_url: RELEASES_URL.to_string(),
        issues_url: ISSUES_URL.to_string(),
    }
}

fn parse_version(raw: &str) -> (u64, u64, u64) {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

fn now_epoch() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn check_latest_release(current_version: &str) -> Result<AppUpdateInfo, String> {
    let url =
        reqwest::Url::parse(LATEST_RELEASE_API).map_err(|e| format!("更新地址无效：{e}"))?;
    let addrs = crate::net_guard::assert_public_http_url(url.as_str())?;
    let builder = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .user_agent(format!("OmniDesk/{current_version} (+{REPO_URL})"));
    let client = crate::net_guard::pin_client(builder, &url, &addrs)
        .build()
        .map_err(|e| format!("创建更新检查客户端失败：{e}"))?;
    let response = client
        .get(url.clone())
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                "检查更新超时，请稍后重试或直接打开 Releases 页面查看。".to_string()
            } else {
                format!("无法连接 GitHub 检查更新：{e}")
            }
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "GitHub 更新检查返回 HTTP {status}，请稍后重试或直接打开 Releases 页面查看。"
        ));
    }
    let body = response
        .text()
        .map_err(|e| format!("读取更新信息失败：{e}"))?;
    let payload: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("解析更新信息失败：{e}"))?;
    let tag = payload
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if tag.is_empty() {
        return Err("GitHub 最新发布信息缺少版本号。".to_string());
    }
    let latest_version = tag.trim_start_matches(['v', 'V']).to_string();
    let has_update = parse_version(&latest_version) > parse_version(current_version);
    let release_url = payload
        .get("html_url")
        .and_then(|v| v.as_str())
        .filter(|v| !v.trim().is_empty())
        .unwrap_or(RELEASES_URL)
        .to_string();
    let published_at = payload
        .get("published_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw_notes = payload
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let notes: String = raw_notes.chars().take(600).collect();
    let message = if has_update {
        format!("发现新版本 v{latest_version}")
    } else {
        "当前已是最新版本".to_string()
    };
    Ok(AppUpdateInfo {
        current_version: current_version.to_string(),
        latest_version,
        has_update,
        release_url,
        published_at,
        notes,
        checked_at: now_epoch(),
        message,
    })
}

#[tauri::command]
pub(crate) async fn app_check_update(app: tauri::AppHandle) -> Result<AppUpdateInfo, String> {
    let current = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || check_latest_release(&current))
        .await
        .map_err(|e| format!("检查更新任务异常：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::parse_version;

    #[test]
    fn parse_version_handles_v_prefix_and_suffix() {
        assert_eq!(parse_version("v0.2.101"), (0, 2, 101));
        assert_eq!(parse_version("0.2.100-rc.1"), (0, 2, 100));
    }

    #[test]
    fn newer_version_compares_numerically() {
        assert!(parse_version("0.2.101") > parse_version("0.2.100"));
        assert!(parse_version("0.10.0") > parse_version("0.9.9"));
        assert_eq!(parse_version("0.2.101"), parse_version("v0.2.101"));
    }
}
