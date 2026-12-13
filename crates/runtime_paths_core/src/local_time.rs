//! 进程内可重入本地时区转换原语。
//!
//! 在 Linux 多线程进程（如 Tokio multi-thread runtime）下，`time` crate 的
//! `OffsetDateTime::now_local()` 与 `UtcOffset::current_local_offset()` 会因
//! `num_threads > 1` 返回 `IndeterminateOffset` 并退化为 UTC 或空值。
//! 本模块在 Unix 上通过一次性 `tzset()` + 可重入 `libc::localtime_r` / `libc::mktime`
//! 解析本地时间与偏移量；非 Unix 平台回退 `time::UtcOffset::current_local_offset()`。

use std::time::{SystemTime, UNIX_EPOCH};

use time::{Date, Month, OffsetDateTime, Time, UtcOffset};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalDateTimeParts {
    pub year: i32,
    pub month: u8,
    pub day: u8,
    pub hour: u8,
    pub minute: u8,
    pub second: u8,
    /// ISO 星期：1 = 周一 ..= 7 = 周日。
    pub weekday_from_monday: u8,
    pub utc_offset_secs: i32,
}

#[cfg(unix)]
unsafe extern "C" {
    fn tzset();
}

#[cfg(unix)]
fn ensure_tz_initialized() {
    static TZ_INIT: std::sync::Once = std::sync::Once::new();
    TZ_INIT.call_once(|| {
        // SAFETY: tzset() initializes process timezone tables once before reentrant
        // localtime_r / mktime calls.
        unsafe {
            tzset();
        }
    });
}

#[cfg(unix)]
pub fn unix_epoch_to_local_parts(epoch_secs: i64) -> Option<LocalDateTimeParts> {
    ensure_tz_initialized();
    let time_val = libc::time_t::try_from(epoch_secs).ok()?;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: time_val and tm are valid stack locals; tzset() already ran.
    let ptr = unsafe { libc::localtime_r(&time_val, &mut tm) };
    if ptr.is_null() {
        return None;
    }
    let weekday_from_monday = if tm.tm_wday == 0 {
        7
    } else if (1..=6).contains(&tm.tm_wday) {
        tm.tm_wday as u8
    } else {
        return None;
    };
    let utc_offset_secs = i32::try_from(tm.tm_gmtoff).ok()?;
    Some(LocalDateTimeParts {
        year: tm.tm_year + 1900,
        month: u8::try_from(tm.tm_mon + 1).ok()?,
        day: u8::try_from(tm.tm_mday).ok()?,
        hour: u8::try_from(tm.tm_hour).ok()?,
        minute: u8::try_from(tm.tm_min).ok()?,
        second: u8::try_from(tm.tm_sec).ok()?,
        weekday_from_monday,
        utc_offset_secs,
    })
}

#[cfg(not(unix))]
pub fn unix_epoch_to_local_parts(epoch_secs: i64) -> Option<LocalDateTimeParts> {
    let utc = OffsetDateTime::from_unix_timestamp(epoch_secs).ok()?;
    let offset = UtcOffset::current_local_offset().unwrap_or(UtcOffset::UTC);
    let local = utc.to_offset(offset);
    Some(LocalDateTimeParts {
        year: local.year(),
        month: u8::from(local.month()),
        day: local.day(),
        hour: local.hour(),
        minute: local.minute(),
        second: local.second(),
        weekday_from_monday: local.weekday().number_from_monday(),
        utc_offset_secs: offset.whole_seconds(),
    })
}

pub fn now_local_parts() -> Option<LocalDateTimeParts> {
    let epoch_secs =
        i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs()).ok()?;
    unix_epoch_to_local_parts(epoch_secs)
}

#[cfg(unix)]
pub fn now_local_offset_datetime() -> OffsetDateTime {
    let utc = OffsetDateTime::from(SystemTime::now());
    if let Some(parts) = unix_epoch_to_local_parts(utc.unix_timestamp())
        && let Ok(offset) = UtcOffset::from_whole_seconds(parts.utc_offset_secs)
    {
        return utc.to_offset(offset);
    }
    utc
}

#[cfg(not(unix))]
pub fn now_local_offset_datetime() -> OffsetDateTime {
    let utc = OffsetDateTime::from(SystemTime::now());
    let offset = UtcOffset::current_local_offset().unwrap_or(UtcOffset::UTC);
    utc.to_offset(offset)
}

#[cfg(unix)]
pub fn local_calendar_to_epoch_secs(
    year: i32,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
) -> Option<i64> {
    let month_enum = Month::try_from(month).ok()?;
    let _ = Date::from_calendar_date(year, month_enum, day).ok()?;
    let _ = Time::from_hms(hour, minute, second).ok()?;
    ensure_tz_initialized();
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    tm.tm_year = year.checked_sub(1900)?;
    tm.tm_mon = i32::from(month) - 1;
    tm.tm_mday = i32::from(day);
    tm.tm_hour = i32::from(hour);
    tm.tm_min = i32::from(minute);
    tm.tm_sec = i32::from(second);
    tm.tm_isdst = -1;
    tm.tm_wday = -1;
    // SAFETY: tm is initialized with valid calendar fields and tm_isdst = -1.
    let epoch = unsafe { libc::mktime(&mut tm) };
    if epoch == -1 && tm.tm_wday < 0 {
        return None;
    }
    Some(i64::from(epoch))
}

#[cfg(not(unix))]
pub fn local_calendar_to_epoch_secs(
    year: i32,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
    second: u8,
) -> Option<i64> {
    let month_enum = Month::try_from(month).ok()?;
    let date = Date::from_calendar_date(year, month_enum, day).ok()?;
    let clock = Time::from_hms(hour, minute, second).ok()?;
    let offset = UtcOffset::current_local_offset().unwrap_or(UtcOffset::UTC);
    Some(date.with_time(clock).assume_offset(offset).unix_timestamp())
}

pub fn local_day_string() -> String {
    let Some(parts) = now_local_parts() else {
        return String::new();
    };
    format!("{:04}-{:02}-{:02}", parts.year, parts.month, parts.day)
}

pub fn format_local_datetime(epoch_secs: i64) -> String {
    let Some(parts) = unix_epoch_to_local_parts(epoch_secs) else {
        return String::new();
    };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::thread;

    #[test]
    fn multi_threaded_local_time_succeeds_without_utc_degradation() {
        // Hold multiple live threads concurrently to simulate Tokio's multi-threaded
        // environment where `time::OffsetDateTime::now_local()` fails with IndeterminateOffset.
        let thread_count = 4;
        let barrier = Arc::new(Barrier::new(thread_count + 1));
        let mut handles = Vec::with_capacity(thread_count);

        for _ in 0..thread_count {
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                let dt = now_local_offset_datetime();
                let parts = now_local_parts().expect("now_local_parts must succeed");
                let day = local_day_string();
                assert_eq!(day.len(), 10);
                assert_eq!(
                    day,
                    format!("{:04}-{:02}-{:02}", dt.year(), u8::from(dt.month()), dt.day())
                );
                let expected_parts = unix_epoch_to_local_parts(dt.unix_timestamp())
                    .expect("unix_epoch_to_local_parts must succeed");
                assert_eq!(dt.offset().whole_seconds(), expected_parts.utc_offset_secs);
                assert_eq!(dt.weekday().number_from_monday(), expected_parts.weekday_from_monday);
                assert_eq!(parts.weekday_from_monday, dt.weekday().number_from_monday());
                (dt, day)
            }));
        }

        barrier.wait();
        let main_dt = now_local_offset_datetime();
        let main_day = local_day_string();
        assert_eq!(main_day.len(), 10);
        let main_parts = unix_epoch_to_local_parts(main_dt.unix_timestamp())
            .expect("main unix_epoch_to_local_parts must succeed");
        assert_eq!(main_dt.offset().whole_seconds(), main_parts.utc_offset_secs);

        for handle in handles {
            let (dt, day) = handle.join().expect("worker thread should succeed");
            assert!(!day.is_empty());
            assert_eq!(dt.offset().whole_seconds(), main_dt.offset().whole_seconds());
        }
    }

    #[test]
    fn calendar_to_epoch_and_epoch_to_local_parts_roundtrip() {
        let cases = [
            (2024, 2, 29, 23, 59, 59),
            (2026, 1, 15, 8, 30, 0),
            (2026, 7, 19, 14, 45, 12),
            (2099, 6, 21, 10, 27, 11),
        ];

        for (year, month, day, hour, minute, second) in cases {
            let epoch = local_calendar_to_epoch_secs(year, month, day, hour, minute, second)
                .expect("valid local calendar date should convert");
            let parts =
                unix_epoch_to_local_parts(epoch).expect("epoch should convert back to local parts");
            assert_eq!(parts.year, year);
            assert_eq!(parts.month, month);
            assert_eq!(parts.day, day);
            assert_eq!(parts.hour, hour);
            assert_eq!(parts.minute, minute);
            assert_eq!(parts.second, second);

            let date = Date::from_calendar_date(year, Month::try_from(month).unwrap(), day)
                .expect("valid calendar date");
            assert_eq!(parts.weekday_from_monday, date.weekday().number_from_monday());

            let formatted = format_local_datetime(epoch);
            assert_eq!(
                formatted,
                format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}")
            );

            let offset = UtcOffset::from_whole_seconds(parts.utc_offset_secs)
                .expect("valid utc offset seconds");
            let reconstructed = OffsetDateTime::from_unix_timestamp(epoch)
                .unwrap()
                .to_offset(offset);
            assert_eq!(reconstructed.year(), year);
            assert_eq!(u8::from(reconstructed.month()), month);
            assert_eq!(reconstructed.day(), day);
            assert_eq!(reconstructed.hour(), hour);
            assert_eq!(reconstructed.minute(), minute);
            assert_eq!(reconstructed.second(), second);
        }
    }

    #[test]
    fn unix_epoch_to_local_parts_matches_offset_datetime_for_known_epochs() {
        for epoch in [0_i64, 1_700_000_000_i64, 1_786_781_764_i64] {
            let parts = unix_epoch_to_local_parts(epoch).expect("known epoch should resolve");
            let offset = UtcOffset::from_whole_seconds(parts.utc_offset_secs)
                .expect("valid utc offset seconds");
            let dt = OffsetDateTime::from_unix_timestamp(epoch)
                .unwrap()
                .to_offset(offset);
            assert_eq!(parts.year, dt.year());
            assert_eq!(parts.month, u8::from(dt.month()));
            assert_eq!(parts.day, dt.day());
            assert_eq!(parts.hour, dt.hour());
            assert_eq!(parts.minute, dt.minute());
            assert_eq!(parts.second, dt.second());
            assert_eq!(parts.weekday_from_monday, dt.weekday().number_from_monday());
        }
    }

    #[test]
    fn local_calendar_to_epoch_secs_rejects_invalid_dates_and_times() {
        assert_eq!(local_calendar_to_epoch_secs(2026, 2, 29, 0, 0, 0), None);
        assert_eq!(local_calendar_to_epoch_secs(2099, 2, 31, 10, 0, 0), None);
        assert_eq!(local_calendar_to_epoch_secs(2026, 13, 1, 0, 0, 0), None);
        assert_eq!(local_calendar_to_epoch_secs(2026, 6, 21, 24, 0, 0), None);
        assert_eq!(local_calendar_to_epoch_secs(2026, 6, 21, 10, 60, 0), None);
        assert_eq!(local_calendar_to_epoch_secs(2026, 6, 21, 10, 0, 60), None);
    }
}
