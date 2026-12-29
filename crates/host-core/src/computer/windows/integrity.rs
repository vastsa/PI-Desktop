//! Integrity levels, and the UIPI boundary they draw.
//!
//! Windows refuses synthetic input to a window owned by a process at a *higher*
//! integrity level, and it does so silently: `SendInput` still reports every
//! event as inserted. A capability that trusts the return value therefore tells
//! its caller "clicked" about input that never arrived. This module is the
//! pre-flight that turns that silent drop into a named refusal.
//!
//! The comparison is on the integrity RID — the last sub-authority of the
//! token's mandatory label — not on `TokenElevation`. `TokenIsElevated` answers
//! "is this token split for elevation and currently elevated", which is a
//! different question: a medium-plus (0x2100) target reports *not* elevated
//! while still being above a medium sender, so an elevation boolean permits
//! input that UIPI will drop.
//!
//! Two deliberate choices, both following the same reasoning as the reference
//! implementation this was modelled on:
//!
//! * A sender with `TokenUIAccess` is exempt, because UIPI exempts it.
//! * A target whose token cannot be read is `Unknown`, never "higher": the
//!   refusal then says the level could not be read instead of naming an
//!   elevation that was never observed. Callers still refuse it — input to a
//!   window whose level could not be verified may be dropped silently — and
//!   the window list has no separate reason for it, so it is listed under
//!   `elevated`.

use std::ffi::c_void;
use std::sync::OnceLock;

use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TokenUIAccess, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};

use super::DesktopError;

// The named levels document the scale the comparison uses, and keep `rid_name`
// and the tests reading the same numbers. Only `rid_name` and the tests
// reference most of them directly.
/// `SECURITY_MANDATORY_UNTRUSTED_RID`
#[allow(dead_code)]
pub(super) const RID_UNTRUSTED: u32 = 0x0000;
/// `SECURITY_MANDATORY_LOW_RID`
#[allow(dead_code)]
pub(super) const RID_LOW: u32 = 0x1000;
/// `SECURITY_MANDATORY_MEDIUM_RID`
#[allow(dead_code)]
pub(super) const RID_MEDIUM: u32 = 0x2000;
/// `SECURITY_MANDATORY_MEDIUM_PLUS_RID`
#[allow(dead_code)]
pub(super) const RID_MEDIUM_PLUS: u32 = 0x2100;
/// `SECURITY_MANDATORY_HIGH_RID`
#[allow(dead_code)]
pub(super) const RID_HIGH: u32 = 0x3000;
/// `SECURITY_MANDATORY_SYSTEM_RID`
#[allow(dead_code)]
pub(super) const RID_SYSTEM: u32 = 0x4000;
/// `SECURITY_MANDATORY_PROTECTED_PROCESS_RID`
#[allow(dead_code)]
pub(super) const RID_PROTECTED: u32 = 0x5000;

/// What we are, for the comparison. Read once: a process's integrity level
/// cannot change after it starts.
#[derive(Debug, Clone, Copy)]
pub(super) struct Sender {
    pub rid: u32,
    /// `TokenUIAccess`: UIPI exempts such a process from the check.
    pub ui_access: bool,
}

/// The name Windows documentation gives an integrity RID.
///
/// Only the tests read this: `Refusal::TargetElevated` carries a fixed message,
/// so the name has no destination in the action path yet.
#[cfg(test)]
pub(super) fn rid_name(rid: u32) -> &'static str {
    match rid {
        RID_UNTRUSTED => "untrusted",
        RID_LOW => "low",
        RID_MEDIUM => "medium",
        RID_MEDIUM_PLUS => "medium-plus",
        RID_HIGH => "high",
        RID_SYSTEM => "system",
        RID_PROTECTED => "protected",
        _ => "unknown",
    }
}

/// The integrity RID of this process.
pub(super) fn sender() -> Option<Sender> {
    // A failed read must not be memoised: an early failure would otherwise
    // disable every later check for the life of the process. Only a
    // successful read is stored, so a transient failure is retried next time.
    static SENDER: OnceLock<Sender> = OnceLock::new();
    if let Some(sender) = SENDER.get() {
        return Some(*sender);
    }
    let sender = read_sender()?;
    let _ = SENDER.set(sender);
    Some(sender)
}

/// Read this process's own integrity level and UIPI exemption.
fn read_sender() -> Option<Sender> {
    // SAFETY: `GetCurrentProcess` returns a pseudo-handle that needs no
    // closing; the token handle is closed below.
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            tracing::warn!("computer use: failed to open own process token for integrity check");
            return None;
        }
        let rid = token_integrity_rid(token);
        let ui_access = rid.map(|_| token_ui_access(token));
        let _ = CloseHandle(token);
        match (rid, ui_access) {
            (Some(rid), Some(ui_access)) => Some(Sender { rid, ui_access }),
            _ => {
                tracing::warn!("computer use: failed to read own token integrity level");
                None
            }
        }
    }
}

/// The integrity RID of a process, or `None` when its token cannot be read.
///
/// `None` is an explicit "unknown", never a guess: the caller decides what an
/// unreadable target means, and the answer is documented on the module.
pub(super) fn process_integrity_rid(pid: u32) -> Option<u32> {
    if pid == 0 {
        return None;
    }
    // SAFETY: the process handle is closed below; the token query only reads.
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return None;
        };
        let mut token = HANDLE::default();
        let opened = OpenProcessToken(process, TOKEN_QUERY, &mut token).is_ok();
        let _ = CloseHandle(process);
        if !opened {
            return None;
        }
        let rid = token_integrity_rid(token);
        let _ = CloseHandle(token);
        rid
    }
}

/// Whether input to a process at this RID would be dropped by UIPI.
///
/// Returns `None` when the answer cannot be known, so the caller can say
/// "unverified" rather than either refusing or pretending to have checked.
/// Shorthand for "would this be blocked", used by the tests and by callers that
/// do not need to distinguish "allowed" from "unknown".
#[cfg(test)]
pub(super) fn blocks(pid: u32) -> Option<(u32, u32)> {
    match verdict(pid) {
        Verdict::Blocked(sender, target) => Some((sender, target)),
        Verdict::Allowed | Verdict::Unknown => None,
    }
}

/// The full answer to "would UIPI drop input to this process".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Verdict {
    /// Within our level, or this process is UIPI-exempt.
    Allowed,
    /// Above our level: input would be dropped silently.
    Blocked(u32, u32),
    /// The level could not be read, so the answer is not known.
    Unknown,
}

/// Decide whether input to this process can be delivered.
///
/// This is separate from [`blocks`] (used only by tests) because "allowed" and
/// "cannot tell" lead to different outcomes: sending input whose delivery is
/// unverified is exactly the silent failure the module exists to prevent.
pub(super) fn verdict(pid: u32) -> Verdict {
    if pid == 0 {
        return Verdict::Unknown;
    }
    let Some(sender) = sender() else {
        return Verdict::Unknown;
    };
    if sender.ui_access {
        return Verdict::Allowed;
    }
    classify(sender, process_integrity_rid(pid))
}

/// Whether the integrity comparison puts a window out of reach.
///
/// The window list and the bind path ask the same question the action path
/// does: a target is out of reach only when its integrity level really is
/// above ours, or when the level cannot be read. A window at our own level
/// stays reachable even when both processes run elevated — the token's
/// elevation flag cannot tell those apart, and using it here left a fully
/// elevated desktop with no usable window at all. The shared target-refusal
/// contract has no separate reason for an unreadable level, so it is listed
/// under `elevated`.
pub(super) fn elevated_refusal(verdict: Verdict) -> bool {
    !matches!(verdict, Verdict::Allowed)
}

/// Fail closed when the target process's integrity level blocks or cannot be verified.
pub(super) fn ensure_allowed(pid: u32, subject: &str) -> Result<(), DesktopError> {
    match verdict(pid) {
        Verdict::Blocked(_, _) => Err(DesktopError::Elevated),
        // Pending an answer is not the same as "safe": UIPI drops input to a
        // higher target without telling us, so an unverified target is refused
        // rather than guessed at.
        Verdict::Unknown => Err(DesktopError::Failed(format!(
            "the integrity level of {subject} could not be read"
        ))),
        Verdict::Allowed => Ok(()),
    }
}

/// The comparison itself, without reading any token.
///
/// Split out so the whole scale — below, equal, above, unreadable, and the
/// `TokenUIAccess` exemption — is tested on synthetic levels instead of only
/// on whatever level this process happens to run at.
fn classify(sender: Sender, target: Option<u32>) -> Verdict {
    if sender.ui_access {
        return Verdict::Allowed;
    }
    match target {
        Some(target) if target > sender.rid => Verdict::Blocked(sender.rid, target),
        Some(_) => Verdict::Allowed,
        None => Verdict::Unknown,
    }
}

/// Read the mandatory label's last sub-authority.
fn token_integrity_rid(token: HANDLE) -> Option<u32> {
    // `TOKEN_MANDATORY_LABEL` holds a `SID*`; the buffer is sized by a first
    // call that reports the required length.
    let mut needed: u32 = 0;
    // SAFETY: a null buffer with zero length asks only for the size.
    let sized = unsafe { GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed) };
    let min_size = std::mem::size_of::<TOKEN_MANDATORY_LABEL>();
    if sized.is_ok() || (needed as usize) < min_size {
        return None;
    }
    // Back the query with `u64` words so the buffer satisfies the alignment of
    // `TOKEN_MANDATORY_LABEL` (which carries a `PSID` pointer) and the inline
    // `SID` that follows it.
    let words = (needed as usize).div_ceil(std::mem::size_of::<u64>());
    let mut buffer = vec![0u64; words];
    let mut returned: u32 = 0;
    // SAFETY: the buffer is at least `needed` bytes, 8-byte aligned, and
    // outlives the call.
    unsafe {
        GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buffer.as_mut_ptr().cast::<c_void>()),
            needed,
            &mut returned,
        )
    }
    .ok()?;
    if (returned as usize) < min_size {
        return None;
    }
    // SAFETY: the call filled a `TOKEN_MANDATORY_LABEL` at the aligned start of
    // the buffer and wrote at least `size_of::<TOKEN_MANDATORY_LABEL>()` bytes.
    // The SID is validated by the count read below before any sub-authority is
    // addressed.
    unsafe {
        let label = buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>();
        let sid = (*label).Label.Sid;
        if sid.is_invalid() {
            return None;
        }
        let count = GetSidSubAuthorityCount(sid);
        if count.is_null() {
            return None;
        }
        let count = *count;
        if count == 0 {
            return None;
        }
        let last = GetSidSubAuthority(sid, u32::from(count) - 1);
        if last.is_null() {
            None
        } else {
            Some(*last)
        }
    }
}

/// `TokenUIAccess`, as a boolean.
fn token_ui_access(token: HANDLE) -> bool {
    let mut value: u32 = 0;
    let mut returned: u32 = 0;
    // SAFETY: the out pointer is sized for the DWORD being queried.
    let result = unsafe {
        GetTokenInformation(
            token,
            TokenUIAccess,
            Some(std::ptr::from_mut(&mut value).cast::<c_void>()),
            std::mem::size_of::<u32>() as u32,
            &mut returned,
        )
    };
    result.is_ok() && returned == std::mem::size_of::<u32>() as u32 && value != 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_documented_rid_has_a_name() {
        assert_eq!(rid_name(RID_UNTRUSTED), "untrusted");
        assert_eq!(rid_name(RID_MEDIUM), "medium");
        assert_eq!(rid_name(RID_MEDIUM_PLUS), "medium-plus");
        assert_eq!(rid_name(RID_HIGH), "high");
        assert_eq!(rid_name(RID_SYSTEM), "system");
        assert_eq!(rid_name(RID_PROTECTED), "protected");
        assert_eq!(rid_name(0x1234), "unknown");
    }

    /// Our own level is readable on any healthy process, and reading it twice
    /// yields the same answer.
    #[test]
    fn the_sender_level_is_readable_and_stable() {
        let first = sender().expect("own token must be readable");
        let second = sender().expect("own token must be readable");
        assert_eq!(first.rid, second.rid);
        assert!(first.rid >= RID_LOW, "a desktop process is at least low");
    }

    /// A process we are told about but cannot open is "unknown", not "higher".
    #[test]
    fn an_unreadable_target_is_unknown_rather_than_elevated() {
        // pid 0 is the idle process; it is never readable and never a target.
        assert_eq!(process_integrity_rid(0), None);
        assert_eq!(verdict(0), Verdict::Unknown);
        assert_eq!(blocks(0), None);
    }

    /// The rule is "strictly above us is blocked": the same level is allowed,
    /// which is what keeps a fully elevated desktop operable, and an unreadable
    /// level is unknown rather than blocked.
    #[test]
    fn only_a_strictly_higher_level_is_blocked() {
        let sender = Sender {
            rid: RID_HIGH,
            ui_access: false,
        };
        assert_eq!(classify(sender, Some(RID_HIGH)), Verdict::Allowed);
        assert_eq!(classify(sender, Some(RID_MEDIUM)), Verdict::Allowed);
        assert_eq!(
            classify(sender, Some(RID_SYSTEM)),
            Verdict::Blocked(RID_HIGH, RID_SYSTEM)
        );
        assert_eq!(classify(sender, None), Verdict::Unknown);
        let medium = Sender {
            rid: RID_MEDIUM,
            ui_access: false,
        };
        assert_eq!(
            classify(medium, Some(RID_MEDIUM_PLUS)),
            Verdict::Blocked(RID_MEDIUM, RID_MEDIUM_PLUS)
        );
        let ui_access = Sender {
            rid: RID_MEDIUM,
            ui_access: true,
        };
        assert_eq!(classify(ui_access, Some(RID_SYSTEM)), Verdict::Allowed);
        assert_eq!(classify(ui_access, None), Verdict::Allowed);
    }
}
