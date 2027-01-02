use super::*;

#[test]
fn empty_buckets_follow_local_midnights_across_offset_changes() {
    // The system time zone is process-wide. Never change it in the test runner.
    const CHILD: &str = "PI_USAGE_CALENDAR_TEST";
    let Ok(zone) = std::env::var(CHILD) else {
        for zone in ["America/New_York", "America/Sao_Paulo", "America/Havana"] {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "sessions::usage_calendar_tests::empty_buckets_follow_local_midnights_across_offset_changes"])
                .env("TZ", zone)
                .env(CHILD, zone)
                .output().unwrap();
            assert!(
                result.status.success(),
                "{zone}: {}{}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
        }
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
    let check = |bucket: &str, from: &str, to: &str, rows: &[(&str, &str)]| {
        let history =
            get_token_usage_history(&db, Some(ts_to_ms(from)), Some(ts_to_ms(to)), bucket).unwrap();
        let items = history["items"].as_array().unwrap();
        assert_eq!(items.len(), rows.len(), "{zone} {bucket}");
        for (item, (key, midnight)) in items.iter().zip(rows) {
            assert_eq!(item["date"], *key);
            assert_eq!(item["timestamp"], ts_to_ms(midnight));
            assert_eq!(item["turnCount"], 0);
        }
    };
    match zone.as_str() {
        "America/New_York" => {
            check(
                "day",
                "2026-03-08T05:00:00Z",
                "2026-03-09T04:00:00Z",
                &[
                    ("2026-03-08", "2026-03-08T05:00:00Z"),
                    ("2026-03-09", "2026-03-09T04:00:00Z"),
                ],
            );
            check(
                "week",
                "2025-12-29T05:00:00Z",
                "2026-01-01T05:00:00Z",
                &[("2026-W01", "2025-12-29T05:00:00Z")],
            );
            check(
                "month",
                "2026-01-01T04:59:59Z",
                "2026-01-01T05:00:00Z",
                &[
                    ("2025-12", "2025-12-01T05:00:00Z"),
                    ("2026-01", "2026-01-01T05:00:00Z"),
                ],
            );
        }
        // At a forward transition exactly at midnight the old offset pins the
        // bucket to the transition instant. A repeated midnight uses the later one.
        "America/Sao_Paulo" => check(
            "day",
            "2018-11-04T12:00:00Z",
            "2018-11-05T12:00:00Z",
            &[
                ("2018-11-04", "2018-11-04T03:00:00Z"),
                ("2018-11-05", "2018-11-05T02:00:00Z"),
            ],
        ),
        "America/Havana" => check(
            "day",
            "2020-11-01T12:00:00Z",
            "2020-11-01T13:00:00Z",
            &[("2020-11-01", "2020-11-01T05:00:00Z")],
        ),
        _ => panic!("unexpected zone {zone}"),
    }
}
