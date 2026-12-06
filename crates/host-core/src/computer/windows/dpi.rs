//! Process DPI awareness, and the coordinate space every geometry value uses.
//!
//! Every rectangle this backend reads or writes — window bounds, element bounds,
//! clickable points, cursor positions, and the capture crop — is expressed in
//! **physical desktop pixels**. That is only true if the process declares itself
//! per-monitor DPI aware: an unaware process has its whole coordinate space
//! silently scaled by the system, so on a 150% display a window reported at
//! `x = 300` is really at `x = 450`, and a click aimed at the reading lands a
//! third of the distance from the origin away from the control.
//!
//! The declaration therefore happens before any window or element is measured.
//! A host that already set its own awareness wins: `SetProcessDpiAwarenessContext`
//! then fails with access denied, which is not an error here — the host made a
//! choice and the coordinates follow it.

use std::sync::Once;

use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

/// Declare per-monitor v2 awareness, once per process.
///
/// Called from the entry point rather than lazily: the first measurement must
/// not be the call that discovers the process was unaware.
pub(crate) fn declare_process_awareness() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // SAFETY: the call takes a constant and reads no caller memory.
        let result =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if let Err(error) = result {
            // Not fatal and not unusual: an embedder that already declared its
            // own awareness, or a manifest that did, fails here. Every geometry
            // value is then read *in the host's* space, which is still
            // self-consistent as long as one process reads and writes them.
            tracing::debug!(
                error = %error,
                "computer use: DPI awareness not set by host-core; keeping the host's"
            );
        }
    });
}
