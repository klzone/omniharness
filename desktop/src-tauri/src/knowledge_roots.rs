//! 知识库根解析（从 commands/knowledge.rs 迁出；knowledge 与 worklog 命令共用，避免命令模块互环）。

use crate::knowledge_vault;
use crate::settings;

/// 读取已保存且仍通过边界校验的知识库根。
///
/// 每次扫描/读取都重新走一遍校验：设置文件被手改、根被换成符号链接或目录被移走
/// 时，宿主如实报错，而不是继续使用过期路径。
pub fn configured_vault_root(paths: &crate::app_paths::AppPaths) -> Result<std::path::PathBuf, String> {
    match settings::configured_knowledge_vault_root(&paths.config)? {
        Some(root) => knowledge_vault::assert_vault_root_allowed(&root, Some(&paths.root)),
        None => Err("还没有选择知识库目录；请先在设置里选择一个已有的 Markdown 目录。".to_string()),
    }
}
