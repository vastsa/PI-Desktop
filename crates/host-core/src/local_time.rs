//! A host-local calendar for a single scheduling, reporting or naming operation.
use jiff::{
    civil::{Date, DateTime},
    tz::{AmbiguousOffset, TimeZone},
    SignedDuration, Timestamp,
};

#[cfg(windows)]
mod windows;

pub(crate) enum Zone {
    Named(TimeZone),
    #[cfg(windows)]
    Windows(windows::AnnualRules),
}

impl Zone {
    pub(crate) fn system() -> Self {
        #[cfg(windows)]
        if let Some(rules) = windows::AnnualRules::system() {
            return Self::Windows(rules);
        }
        Self::Named(TimeZone::system())
    }

    pub(crate) fn local(&self, instant: Timestamp) -> DateTime {
        match self {
            Self::Named(tz) => tz.to_datetime(instant),
            #[cfg(windows)]
            Self::Windows(rules) => rules
                .local(instant)
                .unwrap_or_else(|| TimeZone::system().to_datetime(instant)),
        }
    }

    /// Preserve the old local-calendar boundaries for empty usage buckets.
    pub(crate) fn midnight(&self, date: Date) -> Option<i64> {
        let midnight = date.at(0, 0, 0, 0);
        let instant = match self {
            Self::Named(tz) => {
                let ambiguous = tz.to_ambiguous_timestamp(midnight);
                let instant = ambiguous.later().ok()?;
                if matches!(ambiguous.offset(), AmbiguousOffset::Gap { .. }) {
                    // Only the exact leading edge of a gap had a midnight bucket.
                    let second = SignedDuration::from_secs(1);
                    if tz.to_datetime(instant.checked_sub(second).ok()?)
                        != midnight.checked_sub(second).ok()?
                    {
                        return None;
                    }
                }
                instant
            }
            #[cfg(windows)]
            Self::Windows(rules) => rules.midnight(midnight)?,
        };
        Some(instant.as_millisecond())
    }
}

pub(crate) fn now() -> DateTime {
    Zone::system().local(Timestamp::now())
}
