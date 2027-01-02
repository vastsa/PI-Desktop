//! Host timestamp contracts. DB wire values and UTC metadata have different spelling.
use jiff::{civil::date, fmt::temporal::Pieces, tz::Offset, SignedDuration, Timestamp};
use regex::Regex;
use std::sync::LazyLock;

// Jiff's general ISO parser also accepts compact dates, missing seconds, zone
// annotations and sub-minute offsets. Those are not valid plugin or DB inputs.
static RFC3339: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\A([0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?)",
        r"([Zz]|[+−-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z",
    ))
    .expect("static RFC3339 pattern")
});

// Civil time plus the numeric offset covers the full four-digit year range,
// including the last day of 9999 outside Jiff's narrower zoned timestamp range.
fn since_epoch(value: &str) -> Option<SignedDuration> {
    let fields = RFC3339.captures(value)?;
    let local = &fields[1];
    // Only old values with excess precision or a Unicode minus need a copy.
    let suffix = &fields[2];
    let normalized;
    let input = if local.len() > 29 || !suffix.is_ascii() {
        normalized = format!(
            "{}{}",
            &local[..local.len().min(29)],
            suffix.replace('−', "-")
        );
        &normalized
    } else {
        value
    };
    let parts = Pieces::parse(input).ok()?;
    let dt = parts.date().to_datetime(parts.time()?);
    let offset = parts.to_numeric_offset()?;
    // The parser clamps :60 to :59; imported leap seconds historically rolled over.
    let leap = i64::from(&local[17..19] == "60");
    let elapsed = dt.duration_since(date(1970, 1, 1).at(0, 0, 0, 0));
    Some(elapsed + SignedDuration::from_secs(leap - i64::from(offset.seconds())))
}

pub(crate) fn parse_millis(value: &str) -> Option<i64> {
    // Before the epoch a partial millisecond rounds down, not toward zero.
    since_epoch(value)?
        .as_nanos()
        .div_euclid(1_000_000)
        .try_into()
        .ok()
}

pub(crate) fn parse_utc(value: &str) -> Option<Timestamp> {
    Timestamp::from_duration(since_epoch(value)?).ok()
}

// Jiff prints negative years with six digits. Existing metadata and wire
// values use a sign followed by four digits within Jiff's year range.
fn legacy_year(mut text: String) -> String {
    if text.starts_with("-00") {
        text.drain(1..3);
    }
    text
}

pub(crate) fn wire_from_millis(ms: i64) -> Option<String> {
    if let Ok(ts) = Timestamp::from_millisecond(ms) {
        return Some(legacy_year(format!("{ts:.3}")));
    }
    // SQLite can contain older extended years. Gregorian dates repeat every
    // 400 years; format the same day in 1970..=2369, then restore the old year.
    const CYCLE_MS: i64 = 146_097 * 86_400_000;
    let base = Timestamp::from_millisecond(ms.rem_euclid(CYCLE_MS)).ok()?;
    let year = i64::from(Offset::UTC.to_datetime(base).year()) + 400 * ms.div_euclid(CYCLE_MS);
    let prefix = match year {
        0..=9999 => format!("{year:04}"),
        -262143..=262142 => format!("{year:+05}"),
        _ => return None,
    };
    Some(format!("{prefix}{}", &format!("{base:.3}")[4..]))
}

pub(crate) fn utc_string(timestamp: Timestamp) -> String {
    let nanos = timestamp.subsec_nanosecond();
    let precision = if nanos == 0 {
        0
    } else if nanos % 1_000_000 == 0 {
        3
    } else if nanos % 1_000 == 0 {
        6
    } else {
        9
    };
    legacy_year(format!(
        "{:.*}",
        precision,
        timestamp.display_with_offset(Offset::UTC)
    ))
}

pub(crate) fn utc_now() -> String {
    utc_string(Timestamp::now())
}

#[cfg(test)]
mod tests;
