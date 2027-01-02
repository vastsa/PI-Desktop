//! Pure Windows computer-use logic and platform-neutral decision primitives.
//!
//! This module contains zero Win32/COM FFI calls so its rules — integrity RID
//! classification, HRESULT mapping and retry, interactive session detection,
//! window eligibility, DPI/coordinate/virtual-desktop math, key-chord guards
//! and partial-send release planning, multi-axis scrolling, UIA tree traversal
//! resilience, and action-dispatch orchestration — are compiled and verified
//! by unit and simulated-boundary tests on macOS, Linux, and Windows alike.

pub(crate) mod executor;
#[cfg(test)]
mod executor_tests;
#[cfg(test)]
mod tests;
pub(crate) mod traversal;

use super::backend::DesktopError;
use super::{ActionKind, Point, Rect, MAX_NODES};

/// How deep one UIA walk descends.
pub(crate) const MAX_DEPTH: usize = 32;
/// How many sibling steps one `uid` resolution may walk before giving up.
pub(crate) const MAX_RESOLVE_STEPS: usize = MAX_NODES;
/// Maximum characters kept from a UIA element name.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) const MAX_NAME_CHARS: usize = 200;

/// `UIA_E_TIMEOUT` — provider did not answer within the configured bound.
pub(crate) const UIA_E_TIMEOUT: i32 = 0x8013_1505_u32 as i32;
/// `ERROR_TIMEOUT` as an `HRESULT`.
pub(crate) const HRESULT_ERROR_TIMEOUT: i32 = 0x8007_05B4_u32 as i32;
/// `UIA_E_ELEMENTNOTAVAILABLE` — element went away between calls.
pub(crate) const UIA_E_ELEMENTNOTAVAILABLE: i32 = 0x8004_0201_u32 as i32;

/// `RO_E_CLOSED`, `RPC_E_CONNECTION_TERMINATED`, `RPC_E_SERVER_DIED`,
/// `RPC_E_DISCONNECTED`, `CO_E_OBJNOTCONNECTED`, `CO_E_RELEASED`.
pub(crate) const DISCONNECTED_HRESULTS: [i32; 6] = [
    0x8000_0013_u32 as i32,
    0x8001_0006_u32 as i32,
    0x8001_0007_u32 as i32,
    0x8001_0108_u32 as i32,
    0x8004_01FD_u32 as i32,
    0x8004_01FF_u32 as i32,
];

/// Provider temporarily busy: `RPC_E_CALL_REJECTED`, `RPC_E_SERVERCALL_REJECTED`,
/// `RPC_E_SERVERCALL_RETRYLATER`, `RPC_E_RETRY`.
pub(crate) const BUSY_HRESULTS: [i32; 4] = [
    0x8001_0001_u32 as i32,
    0x8001_0109_u32 as i32,
    0x8001_010A_u32 as i32,
    0x8001_010B_u32 as i32,
];

/// Default backoff pauses in milliseconds when retrying a busy UIA provider.
pub(crate) const BUSY_RETRY_PAUSES_MS: [u64; 2] = [30, 60];

/// `WS_EX_TOOLWINDOW`
pub(crate) const EX_STYLE_TOOLWINDOW: u32 = 0x0000_0080;
/// `WS_EX_NOACTIVATE`
pub(crate) const EX_STYLE_NOACTIVATE: u32 = 0x0800_0000;
/// `WHEEL_DELTA`
pub(crate) const WHEEL_DELTA: i64 = 120;
/// `WTSActive` from `WTS_CONNECTSTATE_CLASS`.
pub(crate) const WTS_CONNECT_ACTIVE: i32 = 0;

/// Transient UWP / system shell window class unconditionally excluded from
/// top-level enumeration (DeepSeek `DesktopWindows.IsExcludedWindowClass`).
pub(crate) const CORE_WINDOW_CLASS: &str = "Windows.UI.Core.CoreWindow";

// Integrity RIDs (`SECURITY_MANDATORY_*_RID`).
#[allow(dead_code)]
pub(crate) const RID_UNTRUSTED: u32 = 0x0000;
#[allow(dead_code)]
pub(crate) const RID_LOW: u32 = 0x1000;
#[allow(dead_code)]
pub(crate) const RID_MEDIUM: u32 = 0x2000;
#[allow(dead_code)]
pub(crate) const RID_MEDIUM_PLUS: u32 = 0x2100;
#[allow(dead_code)]
pub(crate) const RID_HIGH: u32 = 0x3000;
#[allow(dead_code)]
pub(crate) const RID_SYSTEM: u32 = 0x4000;
#[allow(dead_code)]
pub(crate) const RID_PROTECTED: u32 = 0x5000;

// Platform-neutral Windows virtual-key codes.
pub(crate) const VK_BACK: u16 = 0x08;
pub(crate) const VK_TAB: u16 = 0x09;
pub(crate) const VK_RETURN: u16 = 0x0D;
pub(crate) const VK_SHIFT: u16 = 0x10;
pub(crate) const VK_CONTROL: u16 = 0x11;
pub(crate) const VK_MENU: u16 = 0x12;
pub(crate) const VK_ESCAPE: u16 = 0x1B;
pub(crate) const VK_SPACE: u16 = 0x20;
pub(crate) const VK_PRIOR: u16 = 0x21;
pub(crate) const VK_NEXT: u16 = 0x22;
pub(crate) const VK_END: u16 = 0x23;
pub(crate) const VK_HOME: u16 = 0x24;
pub(crate) const VK_LEFT: u16 = 0x25;
pub(crate) const VK_UP: u16 = 0x26;
pub(crate) const VK_RIGHT: u16 = 0x27;
pub(crate) const VK_DOWN: u16 = 0x28;
pub(crate) const VK_DELETE: u16 = 0x2E;
pub(crate) const VK_LWIN: u16 = 0x5B;

/// How a failed UIA COM call should be classified.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Failure {
    /// The element or COM server is gone. Retrying cannot help.
    Gone,
    /// The provider is busy. A short bounded retry may succeed.
    Busy,
    /// The provider exceeded its connection or transaction timeout.
    Timeout,
    /// Any other permanent failure.
    Other,
}

/// Classify a raw Windows `HRESULT`.
pub(crate) fn classify_hresult(code: i32) -> Failure {
    if matches!(code, UIA_E_TIMEOUT | HRESULT_ERROR_TIMEOUT) {
        return Failure::Timeout;
    }
    if code == UIA_E_ELEMENTNOTAVAILABLE || DISCONNECTED_HRESULTS.contains(&code) {
        return Failure::Gone;
    }
    if BUSY_HRESULTS.contains(&code) {
        return Failure::Busy;
    }
    Failure::Other
}

/// Map a classified `HRESULT` to the host `DesktopError` contract.
pub(crate) fn map_hresult_failure(code: i32, describe: impl FnOnce() -> String) -> DesktopError {
    match classify_hresult(code) {
        Failure::Timeout => DesktopError::Timeout,
        Failure::Gone => DesktopError::ElementNotFound,
        Failure::Busy | Failure::Other => DesktopError::Failed(describe()),
    }
}

/// Retry an operation only when `is_busy` reports a transient busy failure.
pub(crate) fn retry_busy<T, E>(
    pauses_ms: &[u64],
    mut call: impl FnMut() -> Result<T, E>,
    is_busy: impl Fn(&E) -> bool,
    mut sleep: impl FnMut(u64),
) -> Result<T, E> {
    let mut attempt = 0;
    loop {
        match call() {
            Ok(value) => return Ok(value),
            Err(error) => {
                if !is_busy(&error) || attempt >= pauses_ms.len() {
                    return Err(error);
                }
                sleep(pauses_ms[attempt]);
                attempt += 1;
            }
        }
    }
}

/// Whether a caller-supplied `uid` path fits within the walk work budget.
///
/// Indices are summed in `u128` so indices near `usize::MAX` cannot wrap in
/// release builds and slip past the guard.
pub(crate) fn path_within_walk_budget(path: &[usize]) -> bool {
    if path.len() > MAX_DEPTH {
        return false;
    }
    let total: u128 = path.iter().map(|index| *index as u128).sum();
    total < MAX_RESOLVE_STEPS as u128
}

/// Sender process integrity profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Sender {
    pub rid: u32,
    pub ui_access: bool,
}

/// Decision for whether UIPI allows input to a target process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Verdict {
    Allowed,
    Blocked(u32, u32),
    Unknown,
}

/// Pure UIPI integrity comparison without OS token calls.
pub(crate) fn classify_integrity(sender: Sender, target: Option<u32>) -> Verdict {
    if sender.ui_access {
        return Verdict::Allowed;
    }
    match target {
        Some(target) if target > sender.rid => Verdict::Blocked(sender.rid, target),
        Some(_) => Verdict::Allowed,
        None => Verdict::Unknown,
    }
}

/// Whether the target integrity verdict must be refused in window listings.
pub(crate) fn elevated_refusal(verdict: Verdict) -> bool {
    !matches!(verdict, Verdict::Allowed)
}

/// Turn an integrity verdict into an action-path result, failing closed on
/// higher or unreadable integrity levels.
pub(crate) fn ensure_integrity_verdict(
    verdict: Verdict,
    subject: &str,
) -> Result<(), DesktopError> {
    match verdict {
        Verdict::Blocked(_, _) => Err(DesktopError::Elevated),
        Verdict::Unknown => Err(DesktopError::Failed(format!(
            "the integrity level of {subject} could not be read"
        ))),
        Verdict::Allowed => Ok(()),
    }
}

/// Human-readable label for a documented Windows mandatory integrity RID.
#[cfg(test)]
pub(crate) fn rid_name(rid: u32) -> &'static str {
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

/// Fail-closed interactive desktop / session-lock determination.
///
/// Both conditions must prove an interactive user desktop:
/// 1. WTS session connect state is `WTSActive` (`0`), when readable.
/// 2. The current input desktop is readable and named `Default` (case-insensitive).
///
/// Any error, non-active connect state, or non-default desktop (e.g. `Winlogon`
/// for UAC or lock screen) reports locked/secure (`true`).
pub(crate) fn is_session_locked(
    connect_state: Option<i32>,
    input_desktop_name: Option<&str>,
) -> bool {
    if connect_state != Some(WTS_CONNECT_ACTIVE) {
        return true;
    }
    match input_desktop_name {
        Some(name) => !name.eq_ignore_ascii_case("default"),
        None => true,
    }
}

/// Whether a top-level Win32 window class is unconditionally excluded.
pub(crate) fn is_excluded_window_class(class_name: &str) -> bool {
    class_name.eq_ignore_ascii_case(CORE_WINDOW_CLASS)
}

/// Snapshot of Win32 attributes used to decide if a window belongs in the
/// top-level target enumeration.
#[derive(Debug, Clone, Copy)]
pub(crate) struct WindowEligibility<'a> {
    pub visible: bool,
    pub is_root: bool,
    pub ex_style: u32,
    pub cloaked: bool,
    pub pid: u32,
    pub session_id: Option<u32>,
    pub current_session_id: Option<u32>,
    pub class_name: &'a str,
    pub iconic: bool,
    pub width: i32,
    pub height: i32,
}

/// Pure top-level window eligibility predicate.
pub(crate) fn is_window_eligible(window: &WindowEligibility<'_>) -> bool {
    if !window.visible || !window.is_root || window.cloaked || window.pid == 0 {
        return false;
    }
    if window.ex_style & EX_STYLE_TOOLWINDOW != 0 || window.ex_style & EX_STYLE_NOACTIVATE != 0 {
        return false;
    }
    if is_excluded_window_class(window.class_name) {
        return false;
    }
    if let (Some(win_session), Some(our_session)) = (window.session_id, window.current_session_id) {
        if win_session != our_session {
            return false;
        }
    }
    if !window.iconic && (window.width < 1 || window.height < 1) {
        return false;
    }
    true
}

/// Application identity used by policy's denylist and self-target checks.
pub(crate) fn target_identity(exe_name: Option<&str>, class_name: &str) -> (String, String) {
    let name = exe_name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(class_name);
    (name.to_ascii_lowercase(), name.to_string())
}

/// Resolve a window-relative `Point` against live window `bounds` into a
/// physical screen coordinate strictly inside the window's pixel rectangle.
pub(crate) fn resolve_window_point(bounds: Rect, point: Point) -> Result<(f64, f64), DesktopError> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
        || bounds.width < 1.0
        || bounds.height < 1.0
    {
        return Err(DesktopError::TargetGone);
    }
    if !point.x.is_finite() || !point.y.is_finite() || !bounds.contains(point.x, point.y) {
        return Err(DesktopError::NotActionable);
    }
    let max_x = (bounds.width - 1.0).max(0.0);
    let max_y = (bounds.height - 1.0).max(0.0);
    let offset_x = point.x.round().clamp(0.0, max_x);
    let offset_y = point.y.round().clamp(0.0, max_y);
    Ok((bounds.x + offset_x, bounds.y + offset_y))
}

/// Pick the physical screen click target for an element: UIA clickable point
/// first, then bounding-rectangle centre.
pub(crate) fn clickable_point(
    reported: Option<(i32, i32)>,
    bounds: Option<Rect>,
) -> Option<(f64, f64)> {
    if let Some((x, y)) = reported {
        return Some((f64::from(x), f64::from(y)));
    }
    let bounds = bounds?;
    if bounds.width < 1.0 || bounds.height < 1.0 {
        return None;
    }
    Some((
        bounds.x + bounds.width / 2.0,
        bounds.y + bounds.height / 2.0,
    ))
}

/// Scale a client/window coordinate pair between two Windows DPI values.
#[allow(dead_code)]
pub(crate) fn scale_for_dpi(
    x: i32,
    y: i32,
    source_dpi: u32,
    target_dpi: u32,
) -> Option<(i32, i32)> {
    if source_dpi == 0 || target_dpi == 0 {
        return None;
    }
    if source_dpi == target_dpi {
        return Some((x, y));
    }
    let sx = (f64::from(x) * f64::from(target_dpi) / f64::from(source_dpi)).round();
    let sy = (f64::from(y) * f64::from(target_dpi) / f64::from(source_dpi)).round();
    if !sx.is_finite()
        || !sy.is_finite()
        || sx < f64::from(i32::MIN)
        || sx > f64::from(i32::MAX)
        || sy < f64::from(i32::MIN)
        || sy > f64::from(i32::MAX)
    {
        return None;
    }
    Some((sx as i32, sy as i32))
}

/// Map a physical desktop pixel onto `SendInput`'s `0..=65535` virtual-desktop
/// space (`MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`).
///
/// Uses `(width - 1)` / `(height - 1)` so the last pixel maps to `65535`, and
/// fails closed when the virtual desktop has unusable dimensions (`<= 1`).
pub(crate) fn virtual_desktop_absolute(
    x: f64,
    y: f64,
    left: i32,
    top: i32,
    width: i32,
    height: i32,
) -> Result<(i32, i32), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("pointer coordinate is not finite".into());
    }
    if width <= 1 || height <= 1 {
        return Err("the virtual desktop has no usable bounds".into());
    }
    let nx = (x - f64::from(left)) * 65_535.0 / f64::from(width - 1);
    let ny = (y - f64::from(top)) * 65_535.0 / f64::from(height - 1);
    Ok((
        nx.round().clamp(0.0, 65_535.0) as i32,
        ny.round().clamp(0.0, 65_535.0) as i32,
    ))
}

/// One keyboard event step in a chord press/release plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct KeyStep {
    pub vk: u16,
    pub extended: bool,
    pub key_up: bool,
}

/// Whether a virtual key requires `KEYEVENTF_EXTENDEDKEY`.
pub(crate) fn is_extended_vk(key: u16) -> bool {
    matches!(
        key,
        VK_LEFT
            | VK_RIGHT
            | VK_UP
            | VK_DOWN
            | VK_HOME
            | VK_END
            | VK_PRIOR
            | VK_NEXT
            | VK_DELETE
            | VK_LWIN
    )
}

/// Whether a chord is an OS/shell-level shortcut that escapes the granted
/// application window (SAS, Alt+Tab switcher, Alt+Esc, Ctrl+Esc Start Menu).
pub(crate) fn is_blocked_system_chord(modifiers: &[u16], key: u16) -> bool {
    let has_ctrl = modifiers.contains(&VK_CONTROL);
    let has_alt = modifiers.contains(&VK_MENU);
    (has_alt && matches!(key, VK_TAB | VK_ESCAPE))
        || (has_ctrl && key == VK_ESCAPE)
        || (has_ctrl && has_alt && key == VK_DELETE)
}

/// Parse one chord (`ctrl+shift+a`) into deduplicated modifiers and final key.
pub(crate) fn parse_chord(chord: &str) -> Option<(Vec<u16>, u16)> {
    let mut modifiers = Vec::new();
    let mut key: Option<u16> = None;
    for part in chord.split('+') {
        let token = part.trim().to_ascii_lowercase();
        match token.as_str() {
            "" => return None,
            "ctrl" | "control" => {
                if !modifiers.contains(&VK_CONTROL) {
                    modifiers.push(VK_CONTROL);
                }
            }
            "shift" => {
                if !modifiers.contains(&VK_SHIFT) {
                    modifiers.push(VK_SHIFT);
                }
            }
            "alt" | "option" | "opt" => {
                if !modifiers.contains(&VK_MENU) {
                    modifiers.push(VK_MENU);
                }
            }
            "cmd" | "command" | "meta" | "win" => {
                if !modifiers.contains(&VK_LWIN) {
                    modifiers.push(VK_LWIN);
                }
            }
            other => {
                if key.is_some() {
                    return None;
                }
                key = virtual_key(other);
                key?;
            }
        }
    }
    let key = key?;
    if is_blocked_system_chord(&modifiers, key) {
        return None;
    }
    Some((modifiers, key))
}

/// Map a named key in the closed vocabulary onto its Windows virtual-key code.
pub(crate) fn virtual_key(name: &str) -> Option<u16> {
    let code = match name {
        "a" => 0x41,
        "b" => 0x42,
        "c" => 0x43,
        "d" => 0x44,
        "e" => 0x45,
        "f" => 0x46,
        "g" => 0x47,
        "h" => 0x48,
        "i" => 0x49,
        "j" => 0x4A,
        "k" => 0x4B,
        "l" => 0x4C,
        "m" => 0x4D,
        "n" => 0x4E,
        "o" => 0x4F,
        "p" => 0x50,
        "q" => 0x51,
        "r" => 0x52,
        "s" => 0x53,
        "t" => 0x54,
        "u" => 0x55,
        "v" => 0x56,
        "w" => 0x57,
        "x" => 0x58,
        "y" => 0x59,
        "z" => 0x5A,
        "0" => 0x30,
        "1" => 0x31,
        "2" => 0x32,
        "3" => 0x33,
        "4" => 0x34,
        "5" => 0x35,
        "6" => 0x36,
        "7" => 0x37,
        "8" => 0x38,
        "9" => 0x39,
        "return" | "enter" => VK_RETURN,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "delete" | "forwarddelete" => VK_DELETE,
        "backspace" => VK_BACK,
        "escape" | "esc" => VK_ESCAPE,
        "left" | "arrowleft" => VK_LEFT,
        "right" | "arrowright" => VK_RIGHT,
        "up" | "arrowup" => VK_UP,
        "down" | "arrowdown" => VK_DOWN,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        _ => return None,
    };
    Some(code)
}

/// Parse all chords before sending any key so a trailing invalid chord never
/// leaves a partial sequence typed.
pub(crate) fn parse_chords(chords: &[String]) -> Result<Vec<(Vec<u16>, u16)>, String> {
    chords
        .iter()
        .map(|chord| parse_chord(chord).ok_or_else(|| format!("unsupported key chord: {chord}")))
        .collect()
}

/// Build the ordered key-down / key-up plan for a single parsed chord.
pub(crate) fn chord_plan(modifiers: &[u16], key: u16) -> Vec<KeyStep> {
    let mut plan = Vec::with_capacity(modifiers.len() * 2 + 2);
    for &modifier in modifiers {
        plan.push(KeyStep {
            vk: modifier,
            extended: is_extended_vk(modifier),
            key_up: false,
        });
    }
    let ext = is_extended_vk(key);
    plan.push(KeyStep {
        vk: key,
        extended: ext,
        key_up: false,
    });
    plan.push(KeyStep {
        vk: key,
        extended: ext,
        key_up: true,
    });
    for &modifier in modifiers.iter().rev() {
        plan.push(KeyStep {
            vk: modifier,
            extended: is_extended_vk(modifier),
            key_up: true,
        });
    }
    plan
}

/// Compute the key-up cleanup events needed when `SendInput` accepted only a
/// prefix (`inserted`) of `plan`.
///
/// Keys already pressed down without a matching key-up are returned in reverse
/// press order. If `inserted == 0`, returns empty so we never synthesize an
/// orphan key-up for a key we did not press.
pub(crate) fn unreleased_after_partial_send(plan: &[KeyStep], inserted: usize) -> Vec<KeyStep> {
    let count = inserted.min(plan.len());
    let mut held: Vec<KeyStep> = Vec::new();
    for &step in &plan[..count] {
        if !step.key_up {
            held.push(step);
        } else if let Some(pos) = held.iter().rposition(|down| down.vk == step.vk) {
            held.remove(pos);
        }
    }
    held.into_iter()
        .rev()
        .map(|down| KeyStep {
            vk: down.vk,
            extended: down.extended,
            key_up: true,
        })
        .collect()
}

/// Dispatch parsed chords with a pre-chord guard before every chord.
pub(crate) fn dispatch_chords<E>(
    chords: &[String],
    mut before_each: impl FnMut(usize) -> Result<(), E>,
    mut send_chord: impl FnMut(&[KeyStep]) -> Result<(), E>,
    map_parse_error: impl Fn(String) -> E,
) -> Result<(), E> {
    let parsed = parse_chords(chords).map_err(map_parse_error)?;
    for (index, (modifiers, key)) in parsed.into_iter().enumerate() {
        before_each(index)?;
        let plan = chord_plan(&modifiers, key);
        send_chord(&plan)?;
    }
    Ok(())
}

/// Dispatch a 1-or-more click sequence while ensuring a refused `down` NEVER
/// emits a spurious `up` (which could release a user's held mouse button), and
/// a delivered `down` ALWAYS attempts its matching `up`.
pub(crate) fn dispatch_clicks<E>(
    clicks: usize,
    mut send_down: impl FnMut() -> Result<(), E>,
    mut send_up: impl FnMut() -> Result<(), E>,
    mut sleep_between: impl FnMut(),
) -> Result<(), E> {
    let repeats = clicks.max(1);
    for index in 0..repeats {
        // Never send `up` when `down` was refused/not inserted.
        send_down()?;
        send_up()?;
        if index + 1 < repeats {
            sleep_between();
        }
    }
    Ok(())
}

/// Direction for one axis of `IUIAutomationScrollPattern::Scroll`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScrollAxis {
    NoAmount,
    LargeIncrement,
    LargeDecrement,
}

/// Plan horizontal and vertical scroll amounts for `IUIAutomationScrollPattern`.
pub(crate) fn plan_scroll_pattern(
    dx: f64,
    dy: f64,
) -> Result<(ScrollAxis, ScrollAxis), DesktopError> {
    if !dx.is_finite() || !dy.is_finite() {
        return Err(DesktopError::NotActionable);
    }
    let axis = |delta: f64| {
        if delta > 0.0 {
            ScrollAxis::LargeIncrement
        } else if delta < 0.0 {
            ScrollAxis::LargeDecrement
        } else {
            ScrollAxis::NoAmount
        }
    };
    let horizontal = axis(dx);
    let vertical = axis(dy);
    if horizontal == ScrollAxis::NoAmount && vertical == ScrollAxis::NoAmount {
        return Err(DesktopError::NotActionable);
    }
    Ok((horizontal, vertical))
}

/// One physical wheel event (`MOUSEEVENTF_WHEEL` or `MOUSEEVENTF_HWHEEL`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct WheelStep {
    pub horizontal: bool,
    pub mouse_data: u32,
}

/// Plan physical vertical and/or horizontal wheel events from notch deltas.
///
/// Sign convention: positive `dy` scrolls down (negative Win32 `WHEEL_DELTA`),
/// positive `dx` scrolls right (positive Win32 `HWHEEL` delta).
pub(crate) fn plan_scroll_wheel(dx: f64, dy: f64) -> Result<Vec<WheelStep>, String> {
    if !dx.is_finite() || !dy.is_finite() {
        return Err("scroll delta is not a number".into());
    }
    let notches_x = dx.round();
    let notches_y = dy.round();
    if notches_x == 0.0 && notches_y == 0.0 {
        return Err("scroll delta is below one notch".into());
    }
    let to_units = |notches: f64| -> Result<i64, String> {
        let units = (notches as i64).saturating_mul(WHEEL_DELTA);
        if !(-32_768..=32_767).contains(&units) {
            return Err("scroll delta is out of range".into());
        }
        Ok(units)
    };
    let mut steps = Vec::new();
    if notches_y != 0.0 {
        let units = to_units(notches_y)?;
        steps.push(WheelStep {
            horizontal: false,
            mouse_data: (-units) as i32 as u32,
        });
    }
    if notches_x != 0.0 {
        let units = to_units(notches_x)?;
        steps.push(WheelStep {
            horizontal: true,
            mouse_data: units as i32 as u32,
        });
    }
    Ok(steps)
}

/// Parse a finite numeric string for `RangeValuePattern::SetValue` and check it
/// against `[min, max]`.
pub(crate) fn parse_range_value(
    text: &str,
    read_only: bool,
    min: f64,
    max: f64,
) -> Result<f64, DesktopError> {
    if read_only {
        return Err(DesktopError::NotActionable);
    }
    let parsed: f64 = text
        .trim()
        .parse()
        .map_err(|_| DesktopError::NotActionable)?;
    if !parsed.is_finite() || !min.is_finite() || !max.is_finite() || parsed < min || parsed > max {
        return Err(DesktopError::NotActionable);
    }
    Ok(parsed)
}

/// Map a UI Automation control type id onto a stable, locale-independent word.
pub(crate) fn control_type_name(id: i32) -> String {
    let name = match id {
        50000 => "button",
        50001 => "calendar",
        50002 => "checkbox",
        50003 => "combobox",
        50004 => "edit",
        50005 => "link",
        50006 => "image",
        50007 => "listitem",
        50008 => "list",
        50009 => "menu",
        50010 => "menubar",
        50011 => "menuitem",
        50012 => "progressbar",
        50013 => "radiobutton",
        50014 => "scrollbar",
        50015 => "slider",
        50016 => "spinner",
        50017 => "statusbar",
        50018 => "tab",
        50019 => "tabitem",
        50020 => "text",
        50021 => "toolbar",
        50022 => "tooltip",
        50023 => "tree",
        50024 => "treeitem",
        50025 => "custom",
        50026 => "group",
        50027 => "thumb",
        50028 => "datagrid",
        50029 => "dataitem",
        50030 => "document",
        50031 => "splitbutton",
        50032 => "window",
        50033 => "pane",
        50034 => "header",
        50035 => "headeritem",
        50036 => "table",
        50037 => "titlebar",
        50038 => "separator",
        _ => return format!("control-{id}"),
    };
    name.into()
}

/// Compute the advertised action set for a Windows UIA node.
#[allow(clippy::too_many_arguments)]
pub(crate) fn action_set(
    can_invoke: bool,
    can_toggle: bool,
    can_legacy: bool,
    has_value: bool,
    can_select: bool,
    can_scroll: bool,
    has_bounds: bool,
    allow_hold: bool,
) -> Vec<ActionKind> {
    let mut actions = Vec::new();
    if can_invoke || can_toggle || can_legacy || has_bounds {
        actions.push(ActionKind::Click);
    }
    if has_bounds {
        actions.push(ActionKind::RightClick);
        actions.push(ActionKind::DoubleClick);
        if allow_hold {
            actions.push(ActionKind::LongPress);
        }
    }
    if has_value {
        actions.push(ActionKind::SetValue);
    }
    if can_select {
        actions.push(ActionKind::Select);
    }
    if can_scroll {
        actions.push(ActionKind::Scroll);
    }
    actions
}
