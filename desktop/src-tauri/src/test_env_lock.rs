//! 单元测试共用的进程环境互斥量（OD-ARCH-133，从 lib.rs 迁出以保持 lib 与模块间无环）。
//!
/// `cargo test` 的用例跑在同一进程里，环境变量是全局状态。凡是写 `OMNIDESK_*` / `HOME`
/// 的用例都必须经过这里，否则并行时分不清自己读到的是自己的临时根还是别人的。
/// 注意不可重入：已持锁的用例不要再调用会取锁的辅助函数。

use std::sync::Mutex;

pub(crate) static ENV_LOCK: Mutex<()> = Mutex::new(());
