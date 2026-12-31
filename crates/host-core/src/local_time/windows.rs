//! Keep the Windows control panel's per-year rules, including disabled DST and
//! custom zones. Mapping the zone name to IANA alone loses those settings.
use jiff::{civil::DateTime, tz::Offset, SignedDuration, Timestamp};
use std::cell::Cell;
use windows_sys::Win32::{
    Foundation::SYSTEMTIME,
    System::Time::{
        GetTimeZoneInformationForYear, SystemTimeToTzSpecificLocalTime, TIME_ZONE_INFORMATION,
    },
};

#[derive(Default)]
pub(crate) struct AnnualRules(Cell<Option<(u16, TIME_ZONE_INFORMATION)>>);

impl AnnualRules {
    pub(super) fn system() -> Option<Self> {
        let rules = Self::default();
        // If the current rules are unavailable, use one fallback zone for both
        // local dates and midnight boundaries throughout this operation.
        rules.for_year(Offset::UTC.to_datetime(Timestamp::now()).year())?;
        Some(rules)
    }

    fn for_year(&self, year: i16) -> Option<TIME_ZONE_INFORMATION> {
        let year = year.max(1601) as u16;
        if let Some((cached, rules)) = self.0.get() {
            if cached == year {
                return Some(rules);
            }
        }
        let mut rules = TIME_ZONE_INFORMATION::default();
        // SAFETY: null selects the user's current zone, and the output lives through the call.
        if unsafe { GetTimeZoneInformationForYear(year, std::ptr::null(), &mut rules) } == 0 {
            tracing::warn!(year, error = %std::io::Error::last_os_error(), "cannot read Windows time zone rules");
            return None;
        }
        self.0.set(Some((year, rules)));
        Some(rules)
    }

    pub(super) fn local(&self, instant: Timestamp) -> Option<DateTime> {
        let utc = Offset::UTC.to_datetime(instant);
        let rules = self.for_year(utc.year())?;
        let input = SYSTEMTIME {
            wYear: utc.year().try_into().ok()?,
            wMonth: utc.month() as u16,
            wDay: utc.day() as u16,
            wHour: utc.hour() as u16,
            wMinute: utc.minute() as u16,
            wSecond: utc.second() as u16,
            wMilliseconds: (utc.subsec_nanosecond() / 1_000_000) as u16,
            ..Default::default()
        };
        let mut output = SYSTEMTIME::default();
        // SAFETY: all pointers refer to separate live, initialized Win32 structures.
        if unsafe { SystemTimeToTzSpecificLocalTime(&rules, &input, &mut output) } == 0 {
            return None;
        }
        DateTime::new(
            output.wYear as i16,
            output.wMonth as i8,
            output.wDay as i8,
            output.wHour as i8,
            output.wMinute as i8,
            output.wSecond as i8,
            utc.subsec_nanosecond(),
        )
        .ok()
    }

    pub(super) fn midnight(&self, midnight: DateTime) -> Option<Timestamp> {
        let rules = self.for_year(midnight.year())?;
        let second = SignedDuration::from_secs(1);
        // Probe both biases instead of letting Windows silently resolve gaps or folds.
        // A fold used the first occurrence; an exact transition kept the prior offset.
        [rules.StandardBias, rules.DaylightBias]
            .into_iter()
            .filter_map(|bias| {
                let offset =
                    Offset::from_seconds(rules.Bias.checked_add(bias)?.checked_mul(-60)?).ok()?;
                let instant = offset.to_timestamp(midnight).ok()?;
                (self.local(instant)? == midnight
                    || self.local(instant.checked_sub(second).ok()?)?
                        == midnight.checked_sub(second).ok()?)
                .then_some(instant)
            })
            .min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::civil::date;

    #[test]
    fn windows_system_rules_control_summer_time_and_midnight() {
        let transition = |month, week| SYSTEMTIME {
            wMonth: month,
            wDay: week,
            wHour: 2,
            ..Default::default()
        };
        let rules = AnnualRules::default();
        let summer: Timestamp = "2026-07-01T04:30:00.123Z".parse().unwrap();
        let july = date(2026, 7, 1);
        let standard = TIME_ZONE_INFORMATION {
            Bias: 300,
            ..Default::default()
        };
        rules.0.set(Some((2026, standard)));
        assert_eq!(
            rules.local(summer),
            Some(date(2026, 6, 30).at(23, 30, 0, 123_000_000))
        );
        assert_eq!(
            rules.midnight(july.at(0, 0, 0, 0)).unwrap().to_string(),
            "2026-07-01T05:00:00Z"
        );
        rules.0.set(Some((
            2026,
            TIME_ZONE_INFORMATION {
                DaylightDate: transition(3, 2),
                StandardDate: transition(11, 1),
                DaylightBias: -60,
                ..standard
            },
        )));
        assert_eq!(rules.local(summer), Some(july.at(0, 30, 0, 123_000_000)));
        assert_eq!(
            rules.midnight(july.at(0, 0, 0, 0)).unwrap().to_string(),
            "2026-07-01T04:00:00Z"
        );
    }
}
