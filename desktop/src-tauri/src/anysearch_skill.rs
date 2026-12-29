//! AnySearch Skill 一键安装（设置 → 技能与插件）。
//!
//! 只从上游固定 tag 拉取白名单文件，写入用户本机技能目录；不打包 CLI、不执行
//! 下载的文件、不改 `.env`。安装后生成 `runtime.conf`，让模型在 macOS / Linux
//! 与 Windows 上都能用同一套 Node.js CLI（OmniDesk 已要求 Node.js 24.9+）。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

pub const ANYSEARCH_VERSION: &str = "2.1.0";
pub const ANYSEARCH_RELEASES_URL: &str =
    "https://github.com/anysearch-ai/anysearch-skill/releases";
const RAW_BASE: &str = "https://raw.githubusercontent.com/anysearch-ai/anysearch-skill/v2.1.0";
const MAX_FILE_BYTES: usize = 1024 * 1024;
const VERSION_MARKER: &str = ".omnidesk-release";

/// 固定发布内容中的最小运行文件集（全部是公开仓库文件）。
const RELEASE_FILES: &[&str] = &[
    "SKILL.md",
    "README.md",
    ".env.example",
    "runtime.conf.example",
    "scripts/anysearch_cli.js",
    "scripts/anysearch_cli.py",
    "scripts/anysearch_cli.ps1",
    "scripts/anysearch_cli.sh",
    "scripts/generate.py",
    "scripts/shared/constants.json",
    "scripts/shared/doc_spec.md",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AnySearchStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub path: Option<String>,
    pub releases_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AnySearchInstallReceipt {
    pub ok: bool,
    pub version: String,
    pub path: String,
    pub note: String,
}

fn has_cli(dir: &Path) -> bool {
    dir.join("scripts").join("anysearch_cli.js").is_file()
        || dir.join("scripts").join("anysearch_cli.py").is_file()
}

fn read_version(dir: &Path) -> Option<String> {
    if let Ok(value) = fs::read_to_string(dir.join(VERSION_MARKER)) {
        let value = value.trim();
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    let text = fs::read_to_string(dir.join("SKILL.md")).ok()?;
    for line in text.lines().take(40) {
        if let Some(rest) = line.strip_prefix("version:") {
            let value = rest.trim().trim_matches('"').trim_matches('\'');
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn find_in_home(home: &Path) -> Option<PathBuf> {
    for base in [".codex", ".agents"] {
        let dir = home.join(base).join("skills").join("anysearch");
        if has_cli(&dir) {
            return Some(dir);
        }
    }
    None
}

fn status_of(dir: Option<PathBuf>) -> AnySearchStatus {
    match dir {
        Some(path) if has_cli(&path) => AnySearchStatus {
            installed: true,
            version: read_version(&path),
            path: Some(path.display().to_string()),
            releases_url: ANYSEARCH_RELEASES_URL.to_string(),
        },
        _ => AnySearchStatus {
            installed: false,
            version: None,
            path: None,
            releases_url: ANYSEARCH_RELEASES_URL.to_string(),
        },
    }
}

/// 读取当前本机 AnySearch Skill 安装状态（只读）。
pub fn status() -> AnySearchStatus {
    if let Ok(configured) = std::env::var("ANYSEARCH_SKILL_DIR") {
        let dir = PathBuf::from(configured.trim());
        if !configured.trim().is_empty() && has_cli(&dir) {
            return status_of(Some(dir));
        }
    }
    status_of(crate::platform::home_dir().and_then(|home| find_in_home(&home)))
}

fn render_runtime_conf(node: &str, cli: &Path, windows: bool) -> String {
    let command = if windows {
        format!("& \"{}\" \"{}\"", node, cli.display())
    } else {
        format!("\"{}\" \"{}\"", node, cli.display())
    };
    format!("Runtime: Node.js\nCommand: {command}\n")
}

fn download_release() -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut files = Vec::with_capacity(RELEASE_FILES.len());
    for rel in RELEASE_FILES {
        let url_text = format!("{RAW_BASE}/{rel}");
        let url = reqwest::Url::parse(&url_text)
            .map_err(|e| format!("AnySearch 下载地址无效：{e}"))?;
        let addrs = crate::net_guard::assert_public_http_url(&url_text)?;
        let builder = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(8))
            .user_agent(format!("OmniDesk/{ANYSEARCH_VERSION}"))
            .redirect(reqwest::redirect::Policy::none());
        let client = crate::net_guard::pin_client(builder, &url, &addrs)
            .build()
            .map_err(|e| format!("创建 AnySearch 下载客户端失败：{e}"))?;
        let response = client.get(url).send().map_err(|e| {
            if e.is_timeout() {
                format!("下载 AnySearch Skill 超时（{rel}）；请检查网络后重试，或打开项目页手动安装。")
            } else {
                format!("下载 AnySearch Skill 失败（{rel}）：{e}；可稍后重试或打开项目页手动安装。")
            }
        })?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!(
                "下载 AnySearch Skill 失败（{rel}）：HTTP {status}；可稍后重试或打开项目页手动安装。"
            ));
        }
        let bytes = response
            .bytes()
            .map_err(|e| format!("读取 AnySearch Skill 文件失败（{rel}）：{e}"))?;
        if bytes.is_empty() {
            return Err(format!("AnySearch Skill 文件为空（{rel}）。"));
        }
        if bytes.len() > MAX_FILE_BYTES {
            return Err(format!("AnySearch Skill 文件超出大小限制（{rel}）。"));
        }
        files.push(((*rel).to_string(), bytes.to_vec()));
    }
    let skill_md = files
        .iter()
        .find(|(rel, _)| rel == "SKILL.md")
        .map(|(_, bytes)| String::from_utf8_lossy(bytes).into_owned())
        .unwrap_or_default();
    if !skill_md.contains("name: anysearch") && !skill_md.contains("name: \"anysearch\"") {
        return Err("AnySearch Skill 内容校验失败：缺少 SKILL.md 标识。".to_string());
    }
    Ok(files)
}

/// 下载并安装到指定目录。先完整下载到内存，全部成功后才开始写盘。
pub fn install_to(target: &Path, node: &str) -> Result<AnySearchInstallReceipt, String> {
    let files = download_release()?;
    for (rel, bytes) in &files {
        crate::model_settings::write_atomic(&target.join(rel), bytes)?;
    }
    let cli = target.join("scripts").join("anysearch_cli.js");
    let runtime_conf = render_runtime_conf(node, &cli, cfg!(windows));
    crate::model_settings::write_atomic(&target.join("runtime.conf"), runtime_conf.as_bytes())?;
    crate::model_settings::write_atomic(
        &target.join(VERSION_MARKER),
        ANYSEARCH_VERSION.as_bytes(),
    )?;
    let version = read_version(target).unwrap_or_else(|| ANYSEARCH_VERSION.to_string());
    Ok(AnySearchInstallReceipt {
        ok: true,
        version: version.clone(),
        path: target.display().to_string(),
        note: format!(
            "AnySearch Skill v{version} 已安装；新对话可直接联网检索，写作素材检索也会自动使用。"
        ),
    })
}

/// 一键安装：已有安装则覆盖其包文件（保留 .env），否则安装到 ~/.codex/skills/anysearch。
pub fn install() -> Result<AnySearchInstallReceipt, String> {
    let home = crate::platform::home_dir().ok_or_else(|| "无法定位用户主目录。".to_string())?;
    let target = if let Ok(configured) = std::env::var("ANYSEARCH_SKILL_DIR") {
        let dir = PathBuf::from(configured.trim());
        if !configured.trim().is_empty() && has_cli(&dir) {
            dir
        } else {
            find_in_home(&home)
                .unwrap_or_else(|| home.join(".codex").join("skills").join("anysearch"))
        }
    } else {
        find_in_home(&home)
            .unwrap_or_else(|| home.join(".codex").join("skills").join("anysearch"))
    };
    let node = crate::platform::resolve_node().map_err(|e| {
        format!("未找到 Node.js，无法生成 AnySearch 运行配置：{e}")
    })?;
    install_to(&target, &node)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "omnidesk-anysearch-{label}-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_version_from_skill_frontmatter() {
        let dir = temp_dir("version");
        fs::write(dir.join("SKILL.md"), "---\nname: anysearch\nversion: 2.1.0\n---\n").unwrap();
        assert_eq!(read_version(&dir).as_deref(), Some("2.1.0"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn finds_existing_install_and_reports_status() {
        let home = temp_dir("home");
        assert!(!status_of(find_in_home(&home)).installed);
        let dir = home.join(".codex/skills/anysearch/scripts");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("anysearch_cli.js"), "// cli").unwrap();
        let found = find_in_home(&home).unwrap();
        let status = status_of(Some(found));
        assert!(status.installed);
        assert!(status.path.unwrap().ends_with("anysearch"));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn runtime_conf_quotes_paths_and_uses_call_operator_on_windows() {
        let cli = Path::new("C:\\Users\\a b\\.codex\\skills\\anysearch\\scripts\\anysearch_cli.js");
        let text = render_runtime_conf("C:\\Program Files\\nodejs\\node.exe", cli, true);
        assert!(text.starts_with("Runtime: Node.js\nCommand: & \"C:\\Program Files"));
        let unix = render_runtime_conf("/opt/homebrew/bin/node", Path::new("/tmp/a b/cli.js"), false);
        assert!(unix.contains("Command: \"/opt/homebrew/bin/node\" \"/tmp/a b/cli.js\""));
    }

    #[test]
    #[ignore]
    fn live_download_verifies_release_shape() {
        let target = temp_dir("live");
        let node = crate::platform::resolve_node().expect("node");
        let receipt = install_to(&target, &node).expect("live install");
        assert!(receipt.ok);
        assert_eq!(receipt.version, "2.1.0");
        for rel in RELEASE_FILES {
            assert!(target.join(rel).is_file(), "missing {rel}");
        }
        assert!(target.join("runtime.conf").is_file());
        let output = std::process::Command::new(&node)
            .arg(target.join("scripts/anysearch_cli.js"))
            .arg("doc")
            .output()
            .expect("run installed cli doc");
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("AnySearch"));
        let _ = fs::remove_dir_all(&target);
    }
}
