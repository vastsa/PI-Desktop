//! Integrity levels, and the UIPI boundary they draw.
//!
//! Pure classification lives in `windows_core` so every platform runs the full
//! RID comparison tests; this module handles Win32 process/token queries.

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

pub(super) use super::super::windows_core::{
    classify_integrity as classify, elevated_refusal, ensure_integrity_verdict, Sender, Verdict,
};
#[cfg(test)]
pub(super) use super::super::windows_core::{
    rid_name, RID_HIGH, RID_LOW, RID_MEDIUM, RID_MEDIUM_PLUS, RID_PROTECTED, RID_SYSTEM,
    RID_UNTRUSTED,
};
use super::DesktopError;

/// The integrity RID of this process.
pub(super) fn sender() -> Option<Sender> {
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

#[cfg(test)]
pub(super) fn blocks(pid: u32) -> Option<(u32, u32)> {
    match verdict(pid) {
        Verdict::Blocked(sender, target) => Some((sender, target)),
        Verdict::Allowed | Verdict::Unknown => None,
    }
}

/// Decide whether input to this process can be delivered.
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

/// Fail closed when the target process's integrity level blocks or cannot be verified.
pub(super) fn ensure_allowed(pid: u32, subject: &str) -> Result<(), DesktopError> {
    ensure_integrity_verdict(verdict(pid), subject)
}

/// Read the mandatory label's last sub-authority.
fn token_integrity_rid(token: HANDLE) -> Option<u32> {
    let mut needed: u32 = 0;
    // SAFETY: a null buffer with zero length asks only for the size.
    let sized = unsafe { GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed) };
    let min_size = std::mem::size_of::<TOKEN_MANDATORY_LABEL>();
    if sized.is_ok() || (needed as usize) < min_size {
        return None;
    }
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

    #[test]
    fn the_sender_level_is_readable_and_stable() {
        let first = sender().expect("own token must be readable");
        let second = sender().expect("own token must be readable");
        assert_eq!(first.rid, second.rid);
        assert!(first.rid >= RID_LOW, "a desktop process is at least low");
    }

    #[test]
    fn an_unreadable_target_is_unknown_rather_than_elevated() {
        assert_eq!(process_integrity_rid(0), None);
        assert_eq!(verdict(0), Verdict::Unknown);
        assert_eq!(blocks(0), None);
    }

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
