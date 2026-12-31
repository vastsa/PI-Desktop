//! Usage history: fixed elapsed lookback windows, but local calendar buckets.
use crate::{db::now_ms, local_time::Zone};
use jiff::{civil::Date, Timestamp, ToSpan};

pub(super) fn range(start: Option<i64>, end: Option<i64>, bucket: &str) -> (i64, i64) {
    let valid = |ms: &i64| *ms > 0 && Timestamp::from_millisecond(*ms).is_ok();
    let end = end.filter(valid).unwrap_or_else(now_ms);
    let start = start.filter(valid).unwrap_or_else(|| {
        let days = match bucket {
            "month" => 365 * 2,
            "week" => 52 * 7,
            _ => 53 * 7,
        };
        end - days * 86_400_000_i64
    });
    (start.min(end), start.max(end))
}

pub(super) fn key(date: Date, bucket: &str) -> String {
    date.strftime(match bucket {
        "month" => "%Y-%m",
        "week" => "%G-W%V",
        _ => "%Y-%m-%d",
    })
    .to_string()
}

pub(super) fn keys(zone: &Zone, start_ms: i64, end_ms: i64, bucket: &str) -> Vec<(String, i64)> {
    let local_date = |ms| {
        zone.local(Timestamp::from_millisecond(ms).unwrap_or_else(|_| Timestamp::now()))
            .date()
    };
    let start = local_date(start_ms);
    let end = local_date(end_ms);
    let (mut cursor, step) = match bucket {
        "month" => (start.first_of_month(), 1.month()),
        "week" => {
            let days = start.weekday().to_monday_zero_offset();
            (start.saturating_sub(days.days()), 7.days())
        }
        _ => (start, 1.day()),
    };
    let mut keys = Vec::new();
    while cursor <= end {
        if let Some(ms) = zone.midnight(cursor) {
            keys.push((key(cursor, bucket), ms));
        }
        let Ok(next) = cursor.checked_add(step) else {
            break;
        };
        cursor = next;
    }
    keys
}
