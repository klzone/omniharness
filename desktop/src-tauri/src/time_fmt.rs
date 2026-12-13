//! 时间格式化工具（从 knowledge_ingest 迁出，保持知识库模块间无环）。

use crate::worklog::civil_from_days;

/// 把 Unix 秒按固定分钟偏移换算成 RFC3339 本地时间。
///
/// 纯函数，不读系统时区、不引时间库；负偏移与纪元前时间都按 civil 历法算。
pub fn rfc3339_local(unix_seconds: i64, utc_offset_minutes: i32) -> String {
    let shifted = unix_seconds + i64::from(utc_offset_minutes) * 60;
    let days = shifted.div_euclid(86_400);
    let seconds_of_day = shifted.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = seconds_of_day / 3_600;
    let minute = (seconds_of_day % 3_600) / 60;
    let second = seconds_of_day % 60;
    let (offset_sign, offset_abs) = if utc_offset_minutes < 0 {
        ('-', -i64::from(utc_offset_minutes))
    } else {
        ('+', i64::from(utc_offset_minutes))
    };
    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}{offset_sign}{:02}:{:02}",
        offset_abs / 60,
        offset_abs % 60
    )
}
