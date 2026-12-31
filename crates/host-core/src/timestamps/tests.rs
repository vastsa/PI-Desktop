use super::*;
use crate::db::{ms_to_ts, now_ms, ts_to_ms};

#[test]
fn wire_timestamps_always_have_milliseconds_and_zulu_suffix() {
    for (ms, wire) in [
        (-1, "1969-12-31T23:59:59.999Z"),
        (0, "1970-01-01T00:00:00.000Z"),
        (120, "1970-01-01T00:00:00.120Z"),
        (951_782_400_001, "2000-02-29T00:00:00.001Z"),
        (253_402_300_799_999, "9999-12-31T23:59:59.999Z"),
    ] {
        assert_eq!(ms_to_ts(ms), wire);
        assert_eq!(parse_millis(wire), Some(ms));
        assert_eq!(ts_to_ms(wire), ms);
    }
}

#[test]
fn expanded_database_years_keep_their_legacy_spelling() {
    // Expanded years can be emitted from legacy SQLite values even though
    // imports only accept four-digit years.
    assert_eq!(ms_to_ts(253_402_300_800_000), "+10000-01-01T00:00:00.000Z");
    assert_eq!(ms_to_ts(-62_167_219_200_001), "-0001-12-31T23:59:59.999Z");
}

#[test]
fn historical_offsets_fractions_and_leap_seconds_keep_their_epoch_values() {
    for (input, expected) in [
        ("1970-01-01T05:30:00+05:30", 0),
        ("1969-12-31 20:00:00−04:00", 0),
        ("1970-01-01t00:00:00.123456789123z", 123),
        ("1969-12-31T23:59:59.999999999Z", -1),
        ("2016-12-31T23:59:60.250Z", 1_483_228_800_250),
        ("0000-01-01T00:00:00Z", -62_167_219_200_000),
    ] {
        assert_eq!(parse_millis(input), Some(expected), "{input}");
    }
}

#[test]
fn strict_inputs_reject_relaxed_iso_forms_but_db_reads_keep_the_now_fallback() {
    for value in [
        "",
        "not-a-timestamp",
        "2026-02-29T12:34:00Z",
        "2025-01-01T12:34Z",
        "2025-01-01T12:34:00",
        "20250101T123400Z",
        "2025-01-01T12:34:00Z[UTC]",
        "2025-01-01T12:34:00+01",
        "2025-01-01T12:34:00+24:00",
        "2025-01-01T12:34:00+0100",
        "2025-01-01T12:34:00,5Z",
        "2025-01-01T12:34:00.Z",
        "2025-01-01T12:34:00Z\n",
    ] {
        assert_eq!(parse_millis(value), None, "{value}");
    }
    let before = now_ms();
    let invalid = ts_to_ms("not-a-timestamp");
    let out_of_range = parse_millis(&ms_to_ts(i64::MAX)).unwrap();
    let window = before..=now_ms();
    assert!(window.contains(&invalid) && window.contains(&out_of_range));
}

#[test]
fn utc_metadata_retains_offset_and_three_digit_precision_groups() {
    for (input, expected) in [
        ("0000-01-01T00:00:00+08:00", "-0001-12-31T16:00:00+00:00"),
        ("1970-01-01T00:00:00Z", "1970-01-01T00:00:00+00:00"),
        ("1970-01-01T00:00:00.1Z", "1970-01-01T00:00:00.100+00:00"),
        (
            "1970-01-01T00:00:00.1234Z",
            "1970-01-01T00:00:00.123400+00:00",
        ),
        (
            "1969-12-31T23:59:59.9999999Z",
            "1969-12-31T23:59:59.999999900+00:00",
        ),
    ] {
        assert_eq!(utc_string(input.parse().unwrap()), expected);
    }
    assert!(utc_now().ends_with("+00:00"));
}
