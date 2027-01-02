use crate::local_time::Zone;
use anyhow::{bail, Result};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};

/// Elapsed minutes between runs of an `interval` task: five minutes to 24
/// hours. The floor keeps an occurrence from being skipped the moment it is
/// admitted, because the host polls every 30 s and drops one more than 90 s
/// late. Mirrored by `SCHEDULED_INTERVAL_MINUTES` in the renderer.
pub const INTERVAL_MIN_MINUTES: u32 = 5;
pub const INTERVAL_MAX_MINUTES: u32 = 1440;

/// Daily/weekly schedules use local time; hourly and interval schedules count
/// elapsed time.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Schedule {
    pub hour: u32,
    pub minute: u32,
    /// Monday = 0, Sunday = 6.
    pub weekday: u32,
    /// When present, replaces the legacy single weekday. Monday = 0.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekdays: Option<Vec<u32>>,
    /// Elapsed minutes between runs of an `interval` task. Only that cadence
    /// reads it, so switching cadence keeps the value for the way back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_minutes: Option<u32>,
}

impl Schedule {
    pub fn validate(&self) -> Result<()> {
        if self.hour > 23 || self.minute > 59 || self.weekday > 6 {
            bail!("invalid schedule time or weekday");
        }
        if let Some(days) = &self.weekdays {
            if days.is_empty()
                || days.len() > 7
                || days.iter().any(|day| *day > 6)
                || days
                    .iter()
                    .enumerate()
                    .any(|(index, day)| days[..index].contains(day))
            {
                bail!("weekdays must contain unique days from 0 to 6");
            }
        }
        if let Some(minutes) = self.interval_minutes {
            if !(INTERVAL_MIN_MINUTES..=INTERVAL_MAX_MINUTES).contains(&minutes) {
                bail!("intervalMinutes must be between {INTERVAL_MIN_MINUTES} and {INTERVAL_MAX_MINUTES}");
            }
        }
        Ok(())
    }

    pub fn next(&self, cadence: &str, after: i64) -> Option<i64> {
        self.next_in(cadence, after, &Zone::system())
    }

    fn next_in(&self, cadence: &str, after: i64, zone: &Zone) -> Option<i64> {
        if self.validate().is_err()
            || !matches!(cadence, "hourly" | "daily" | "weekly" | "interval")
        {
            return None;
        }
        if cadence == "hourly" {
            return after.checked_add(3_600_000);
        }
        if cadence == "interval" {
            let minutes = i64::from(self.interval_minutes?);
            return after.checked_add(minutes.checked_mul(60_000)?);
        }
        let first = after
            .div_euclid(60_000)
            .checked_add(1)?
            .checked_mul(60_000)?;
        let current = zone.local(Timestamp::from_millisecond(after).ok()?);
        let target = (self.hour as i8, self.minute as i8);
        let passed_today = (current.hour(), current.minute()) >= target;
        // Walk instants rather than constructing nonexistent local DST times.
        for offset in 0..(8 * 24 * 60) {
            let timestamp = first.checked_add(offset * 60_000)?;
            let local = zone.local(Timestamp::from_millisecond(timestamp).ok()?);
            if (local.hour(), local.minute()) != target
                || (passed_today && local.date() == current.date())
            {
                continue;
            }
            let weekday = local.weekday().to_monday_zero_offset() as u32;
            if cadence != "weekly"
                || self
                    .weekdays
                    .as_ref()
                    .map_or_else(|| weekday == self.weekday, |days| days.contains(&weekday))
            {
                return Some(timestamp);
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::tz::TimeZone;

    const UTC: Zone = Zone::Named(TimeZone::UTC);

    fn timestamp(value: &str) -> i64 {
        value.parse::<Timestamp>().unwrap().as_millisecond()
    }

    #[test]
    fn weekly_selection_skips_unselected_days_and_wraps_the_week() {
        let mut schedule = Schedule {
            hour: 9,
            minute: 15,
            weekday: 0,
            weekdays: Some(vec![0, 2, 4]),
            interval_minutes: None,
        };
        let monday = timestamp("2026-09-21T09:15:00Z");
        let day = 86_400_000;
        assert_eq!(schedule.next_in("weekly", monday - 1, &UTC), Some(monday));
        assert_eq!(
            schedule.next_in("weekly", monday, &UTC),
            Some(monday + 2 * day)
        );
        assert_eq!(
            schedule.next_in("weekly", monday + 4 * day, &UTC),
            Some(monday + 7 * day)
        );
        schedule.weekdays = Some(vec![5, 6]);
        assert_eq!(
            schedule.next_in("weekly", monday, &UTC),
            Some(monday + 5 * day)
        );
        assert_eq!(
            schedule.next_in("weekly", monday + 5 * day, &UTC),
            Some(monday + 6 * day)
        );
        schedule.weekdays = Some(vec![0, 1, 2, 3, 4]);
        assert_eq!(
            schedule.next_in("weekly", monday + 4 * day, &UTC),
            Some(monday + 7 * day)
        );
        schedule.weekdays = Some((0..7).collect());
        assert_eq!(schedule.next_in("weekly", monday, &UTC), Some(monday + day));
    }

    #[test]
    fn legacy_weekday_survives_and_invalid_day_selections_are_rejected() {
        let raw = serde_json::json!({"hour":9,"minute":15,"weekday":4});
        let legacy: Schedule = serde_json::from_value(raw.clone()).unwrap();
        assert!(legacy.weekdays.is_none());
        let monday = timestamp("2026-09-21T09:15:00Z");
        assert_eq!(
            legacy.next_in("weekly", monday, &UTC),
            Some(monday + 4 * 86_400_000)
        );
        for days in [vec![], vec![0, 0], vec![7], vec![0, 1, 2, 3, 4, 5, 6, 0]] {
            let mut input = raw.clone();
            input["weekdays"] = serde_json::json!(days);
            let schedule: Schedule = serde_json::from_value(input).unwrap();
            assert!(schedule.validate().is_err());
            assert_eq!(schedule.next_in("weekly", monday, &UTC), None);
        }
    }

    #[test]
    fn hourly_waits_a_full_hour_independent_of_calendar_fields() {
        let schedule = Schedule {
            hour: 9,
            minute: 15,
            weekday: 0,
            weekdays: None,
            interval_minutes: None,
        };
        let start = timestamp("2026-09-21T10:42:37.123Z");
        assert_eq!(
            schedule.next_in("hourly", start, &UTC),
            Some(start + 3_600_000)
        );
        assert_eq!(
            schedule.next_in("hourly", start + 3_600_000, &UTC),
            Some(start + 7_200_000)
        );
        assert_eq!(schedule.next_in("hourly", i64::MAX, &UTC), None);
    }

    #[test]
    fn daylight_saving_skips_missing_and_duplicate_daily_times() {
        let zone = Zone::Named(TimeZone::get("America/New_York").unwrap());
        let spring = Schedule {
            hour: 2,
            minute: 30,
            weekday: 0,
            weekdays: None,
            interval_minutes: None,
        };
        assert_eq!(
            spring.next_in("daily", timestamp("2026-03-08T06:00:00Z"), &zone),
            Some(timestamp("2026-03-09T06:30:00Z"))
        );
        let fall = Schedule {
            hour: 1,
            minute: 30,
            weekday: 0,
            weekdays: None,
            interval_minutes: None,
        };
        assert_eq!(
            fall.next_in("daily", timestamp("2026-11-01T05:30:00Z"), &zone),
            Some(timestamp("2026-11-02T06:30:00Z"))
        );
        assert_eq!(
            fall.next_in("hourly", timestamp("2026-11-01T05:30:00Z"), &zone),
            Some(timestamp("2026-11-01T06:30:00Z"))
        );
    }

    #[test]
    fn next_occurrence_is_strictly_future_and_obeys_cadence() {
        let schedule = Schedule {
            hour: 9,
            minute: 15,
            weekday: 0,
            weekdays: None,
            interval_minutes: None,
        };
        let monday = timestamp("2026-09-21T09:15:00Z");
        assert_eq!(
            schedule.next_in("hourly", monday, &UTC),
            Some(monday + 3_600_000)
        );
        assert_eq!(
            schedule.next_in("daily", monday, &UTC),
            Some(monday + 86_400_000)
        );
        assert_eq!(
            schedule.next_in("weekly", monday, &UTC),
            Some(monday + 7 * 86_400_000)
        );
        assert_eq!(schedule.next_in("manual", monday, &UTC), None);
    }

    #[test]
    fn rejects_invalid_times_instead_of_silently_running() {
        assert!(Schedule {
            hour: 24,
            minute: 0,
            weekday: 0,
            weekdays: None,
            interval_minutes: None,
        }
        .validate()
        .is_err());
        assert!(Schedule {
            hour: 9,
            minute: 60,
            weekday: 0,
            weekdays: None,
            interval_minutes: None,
        }
        .validate()
        .is_err());
        assert!(Schedule {
            hour: 9,
            minute: 0,
            weekday: 7,
            weekdays: None,
            interval_minutes: None,
        }
        .validate()
        .is_err());
    }

    #[test]
    fn interval_cadence_waits_its_own_minutes_and_requires_them() {
        let start = timestamp("2026-09-21T10:42:37Z");
        let mut schedule = Schedule {
            hour: 0,
            minute: 0,
            weekday: 0,
            weekdays: None,
            interval_minutes: Some(30),
        };
        assert_eq!(
            schedule.next_in("interval", start, &UTC),
            Some(start + 30 * 60_000),
            "an interval task counts elapsed time, not a calendar"
        );
        schedule.interval_minutes = Some(INTERVAL_MIN_MINUTES);
        assert_eq!(
            schedule.next_in("interval", start, &UTC),
            Some(start + 300_000)
        );
        schedule.interval_minutes = Some(INTERVAL_MAX_MINUTES);
        assert_eq!(
            schedule.next_in("interval", start, &UTC),
            Some(start + 86_400_000)
        );
        assert_eq!(
            schedule.next_in("hourly", start, &UTC),
            Some(start + 3_600_000),
            "another cadence spends its own rule, not the interval"
        );
        for minutes in [
            Some(0),
            Some(INTERVAL_MIN_MINUTES - 1),
            Some(INTERVAL_MAX_MINUTES + 1),
        ] {
            schedule.interval_minutes = minutes;
            assert!(schedule.validate().is_err());
            assert_eq!(schedule.next_in("interval", start, &UTC), None);
        }
        schedule.interval_minutes = None;
        assert!(schedule.validate().is_ok(), "the value is optional");
        assert_eq!(
            schedule.next_in("interval", start, &UTC),
            None,
            "an interval task without its value never fires"
        );
        schedule.interval_minutes = Some(30);
        assert_eq!(schedule.next_in("interval", i64::MAX, &UTC), None);
    }
}
