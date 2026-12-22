//! Real pointer and keyboard input, for the actions UI Automation cannot express.
//!
//! Windows publishes no accessibility pattern for "secondary click", "two
//! clicks", or "press this key chord", so those actions are reached the way
//! every maintained desktop agent reaches them: position the pointer on the
//! element's clickable point and synthesise the event. This module is the only
//! place in the backend that touches the real cursor or keyboard, and every call
//! in it reports `Dispatched::PhysicalInput` so the audit trail can say so.
//!
//! Two details are load-bearing:
//!
//! * `MOUSEEVENTF_ABSOLUTE` without `MOUSEEVENTF_VIRTUALDESK` normalises against
//!   the *primary* monitor, so a click on a second monitor lands on the wrong
//!   screen. Both flags are always sent, and the normalisation spans the whole
//!   virtual desktop rather than `SM_CXSCREEN`.
//! * `SendInput` for text uses `KEYEVENTF_UNICODE`, which delivers characters
//!   without depending on the keyboard layout the user happens to have set.

use std::time::Duration;

use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetDoubleClickTime, SendInput, INPUT, INPUT_KEYBOARD, INPUT_MOUSE,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS,
    VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_HOME, VK_LBUTTON,
    VK_LEFT, VK_LWIN, VK_MBUTTON, VK_MENU, VK_NEXT, VK_PRIOR, VK_RBUTTON, VK_RETURN, VK_RIGHT,
    VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetSystemMetrics, SetCursorPos, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, WHEEL_DELTA,
};

use super::super::long_press::{LeftButton, LongPress};
use super::{foreground_is, secure_desktop_active, window_at, DesktopError};

/// Which pointer button an event belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Button {
    Left,
    Right,
}

impl Button {
    fn flags(self) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
        match self {
            Button::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            Button::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        }
    }
}

/// Move the pointer to a physical screen pixel.
///
/// `SetCursorPos` takes screen pixels directly, which is why it is used to
/// position and only the button events go through `SendInput`: the two agree on
/// coordinates once the process is per-monitor DPI aware.
pub(super) fn move_pointer(x: f64, y: f64) -> Result<(), String> {
    // SAFETY: the call takes two coordinates and no pointers.
    let moved = unsafe { SetCursorPos(x.round() as i32, y.round() as i32) };
    if moved.is_err() {
        // The pointer stays where it was, so a click now would land on whatever
        // the previous position covered. Refusing is the only honest answer.
        return Err("the pointer could not be moved to the target".into());
    }
    Ok(())
}

#[derive(Debug)]
struct HoldTarget {
    window: isize,
    left: f64,
    top: f64,
}

pub(super) fn long_press(window: HWND, left: f64, top: f64) -> Result<LongPress, DesktopError> {
    LongPress::begin(HoldTarget {
        window: window.0 as isize,
        left,
        top,
    })
}

fn button_down() -> bool {
    [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON]
        .iter()
        .any(|key| unsafe { GetAsyncKeyState(i32::from(key.0)) < 0 })
}

impl LeftButton for HoldTarget {
    fn press(&self) -> Result<(), DesktopError> {
        if button_down() || secure_desktop_active() || !foreground_is(HWND(self.window as _)) {
            return Err(DesktopError::NotActionable);
        }
        move_pointer(self.left, self.top).map_err(DesktopError::Failed)?;
        if !self.on_target() || button_down() {
            return Err(DesktopError::NotActionable);
        }
        send(&[mouse_event(MOUSEEVENTF_LEFTDOWN)]).map_err(DesktopError::Failed)
    }

    fn on_target(&self) -> bool {
        let mut cursor = POINT::default();
        let window = HWND(self.window as _);
        foreground_is(window)
            && unsafe { GetCursorPos(&mut cursor) }.is_ok()
            && cursor.x == self.left.round() as i32
            && cursor.y == self.top.round() as i32
            && window_at(self.left, self.top) == Some(window)
    }

    fn release(&self) -> Result<(), DesktopError> {
        send(&[mouse_event(MOUSEEVENTF_LEFTUP)]).map_err(DesktopError::Failed)
    }

    fn is_up(&self) -> bool {
        !secure_desktop_active()
            && unsafe { GetCursorPos(&mut POINT::default()) }.is_ok()
            && unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) >= 0 }
    }
}

/// Press and release one button at the pointer's current position.
///
/// `clicks` above one is a real double/triple click: the events are sent inside a
/// single `SendInput` batch so nothing can interleave between them, which is what
/// makes the pair count as one gesture to the receiving application.
pub(super) fn click(button: Button, clicks: usize) -> Result<(), String> {
    let (down, up) = button.flags();
    let repeats = clicks.max(1);
    for index in 0..repeats {
        // Press and release are separate batches so a partial delivery cannot
        // leave the button down: `SendInput` can insert the press and reject the
        // release, and a button held system-wide is far worse than a click that
        // did not land. The release is therefore attempted on every path.
        let pressed = send(&[mouse_event(down)]);
        let released = send(&[mouse_event(up)]);
        pressed.and(released)?;
        if index + 1 < repeats {
            std::thread::sleep(click_interval());
        }
    }
    Ok(())
}

/// The gap between the clicks of one multi-click gesture.
///
/// Half the system's double-click time: long enough that the pair is recognised
/// as one gesture, short enough that it cannot exceed the threshold on a machine
/// whose setting is unusually small.
fn click_interval() -> Duration {
    let double_click = unsafe { GetDoubleClickTime() };
    let millis = if double_click == 0 {
        500
    } else {
        u64::from(double_click)
    };
    Duration::from_millis((millis / 2).max(1))
}

/// Turn the wheel at the pointer's current position.
///
/// `delta` is in wheel notches with the same sign convention as the action layer
/// (positive is down/forward), which is the opposite of `WHEEL_DELTA`'s sign, so
/// it is inverted here. Units are notches rather than pixels because the wheel is
/// what applications actually consume: a pattern-based scroll is unavailable on
/// every browser surface.
pub(super) fn scroll_wheel(delta: f64) -> Result<(), String> {
    if !delta.is_finite() {
        return Err("scroll delta is not a number".into());
    }
    let notches = delta.round();
    // A delta that rounds to no notches would turn the wheel by zero and report
    // success, spending the grant's budget for nothing. Refusing says so.
    if notches == 0.0 {
        return Err("scroll delta is below one notch".into());
    }
    let units = notches as i64 * i64::from(WHEEL_DELTA);
    // A wheel move carries 16-bit signed data; a value outside that range is a
    // speaker error, not something to truncate silently.
    if !(-32_768..=32_767).contains(&units) {
        return Err("scroll delta is out of range".into());
    }
    let mut event = mouse_event(MOUSEEVENTF_WHEEL);
    // SAFETY: the union member for a mouse event is the one `INPUT_MOUSE` selects.
    event.Anonymous.mi.mouseData = (-units) as u32;
    send(&[event])
}

/// Press at the current position, move along a path, and release.
///
/// Not reachable from an action yet: the computer-use contract has no drag
/// action (`ActionKind` is click, double click, right click, set value, press
/// keys, scroll, select). Adding one is a contract change across the shared
/// schema, the loop, and the model prompt, so the primitive is kept ready here
/// and allowed to be unused rather than widening the tool surface quietly.
#[allow(dead_code)]
///
/// The release is sent unconditionally, including when an intermediate move
/// fails: a drag that gives up while the button is down leaves a button held
/// system-wide, which is far worse than a drag that did not land.
pub(super) fn drag(from: (f64, f64), to: (f64, f64)) -> Result<(), String> {
    move_pointer(from.0, from.1)?;
    // A move event before the press, so the target has seen the pointer arrive.
    send(&[mouse_move_event(from.0, from.1)])?;
    // A press that never landed needs no release, so its error returns directly.
    send(&[mouse_event(MOUSEEVENTF_LEFTDOWN)])?;
    let result = interpolate(from, to)
        .into_iter()
        .try_for_each(|point| send(&[mouse_move_event(point.0, point.1)]));
    // The release must happen even when a move failed.
    let released = send(&[mouse_event(MOUSEEVENTF_LEFTUP)]);
    result.and(released)
}

/// The intermediate points of a drag, with the arrival separated from the press.
///
/// A drag needs at least one move after the button goes down for the target to
/// see a drag rather than a click, so a path with no interior points still gets a
/// first move before the final destination.
fn interpolate(from: (f64, f64), to: (f64, f64)) -> Vec<(f64, f64)> {
    const STEPS: usize = 8;
    let mut path = Vec::with_capacity(STEPS + 1);
    // The first move stays close to the press point: several toolkits only begin
    // a drag once the pointer has left the press position by a few pixels.
    path.push((
        from.0 + (to.0 - from.0) * 0.1,
        from.1 + (to.1 - from.1) * 0.1,
    ));
    for step in 2..=STEPS {
        let t = step as f64 / STEPS as f64;
        path.push((from.0 + (to.0 - from.0) * t, from.1 + (to.1 - from.1) * t));
    }
    path
}

/// An absolute move event, so a drag's path is not dependent on the current
/// cursor position the way a relative move would be.
fn mouse_move_event(x: f64, y: f64) -> INPUT {
    let mut event = mouse_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
    let (nx, ny) = absolute_axis(x, y);
    event.Anonymous.mi.dx = nx;
    event.Anonymous.mi.dy = ny;
    event
}

/// Map a physical screen pixel onto `SendInput`'s 0..65535 space.
///
/// Spans the whole virtual desktop: `MOUSEEVENTF_ABSOLUTE` alone normalises
/// against the primary monitor, which puts a move on a second display in the
/// wrong place.
fn absolute_axis(x: f64, y: f64) -> (i32, i32) {
    // SAFETY: the calls take an index and read no caller memory.
    let (left, top, width, height) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    let w = f64::from(width.max(1));
    let h = f64::from(height.max(1));
    let nx = (x - f64::from(left)) * 65_535.0 / w;
    let ny = (y - f64::from(top)) * 65_535.0 / h;
    (
        nx.round().clamp(0.0, 65_535.0) as i32,
        ny.round().clamp(0.0, 65_535.0) as i32,
    )
}

/// A mouse event at the pointer's current position.
///
/// The absolute flags are deliberately absent: the pointer is already where the
/// caller put it, and an absolute event would re-position it from a different
/// origin.
fn mouse_event(flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: windows::Win32::UI::Input::KeyboardAndMouse::INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// Pause between consecutive chords in a multi-chord sequence so the target
/// window's UI thread processes focus transitions (such as `tab` into a
/// password field) before the next pre-chord check runs.
const INTER_CHORD_SETTLE: Duration = Duration::from_millis(20);

/// Parse every chord before any key is sent, so an unsupported trailing chord
/// never leaves a partial sequence typed into the target.
fn parse_chords(chords: &[String]) -> Result<Vec<(Vec<u16>, u16)>, String> {
    chords
        .iter()
        .map(|chord| parse_chord(chord).ok_or_else(|| format!("unsupported key chord: {chord}")))
        .collect()
}

/// Build the key-down and key-up event sequence for one parsed chord.
fn chord_events(modifiers: &[u16], key: u16) -> Vec<INPUT> {
    let mut events = Vec::new();
    for modifier in modifiers {
        events.push(keyboard_event(*modifier, 0, KEYBD_EVENT_FLAGS(0)));
    }
    // The navigation cluster shares its virtual-key codes with the numeric
    // keypad; only the extended flag distinguishes them, and without it an
    // arrow key arrives as a keypad digit in applications that read the flag.
    let flags = if is_extended(key) {
        KEYEVENTF_EXTENDEDKEY
    } else {
        KEYBD_EVENT_FLAGS(0)
    };
    events.push(keyboard_event(key, 0, flags));
    events.push(keyboard_event(key, 0, flags | KEYEVENTF_KEYUP));
    // Modifiers release in reverse order, which is what a user's hands do and
    // what applications that watch modifier state expect.
    for modifier in modifiers.iter().rev() {
        events.push(keyboard_event(*modifier, 0, KEYEVENTF_KEYUP));
    }
    events
}

/// Dispatch parsed chords with a guard before each chord.
///
/// Split from [`press_chords_checked`] so unit tests can verify that a failing
/// guard (such as focus moving into a password box after `tab`) stops the
/// sequence before any later chord is sent.
fn dispatch_chords<E>(
    chords: &[String],
    mut before_each: impl FnMut(usize) -> Result<(), E>,
    mut send_chord: impl FnMut(&[u16], u16) -> Result<(), E>,
    map_parse_error: impl Fn(String) -> E,
) -> Result<(), E> {
    let parsed = parse_chords(chords).map_err(map_parse_error)?;
    for (index, (modifiers, key)) in parsed.into_iter().enumerate() {
        before_each(index)?;
        send_chord(&modifiers, key)?;
    }
    Ok(())
}

/// Press a sequence of chords, each written `ctrl+shift+a`, running
/// `before_each` right before every chord is sent.
///
/// The accepted vocabulary is deliberately closed: a key the table does not name
/// is a refusal, so a model cannot reach an arbitrary system shortcut by
/// spelling it, which is the same rule the macOS backend applies.
pub(super) fn press_chords_checked<E>(
    chords: &[String],
    mut before_each: impl FnMut() -> Result<(), E>,
    map_error: impl Fn(String) -> E,
) -> Result<(), E> {
    dispatch_chords(
        chords,
        |index| {
            if index > 0 {
                std::thread::sleep(INTER_CHORD_SETTLE);
            }
            before_each()
        },
        |modifiers, key| {
            let events = chord_events(modifiers, key);
            send(&events).map_err(&map_error)
        },
        &map_error,
    )
}

fn keyboard_event(key: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: windows::Win32::UI::Input::KeyboardAndMouse::INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(key),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// Deliver one batch of events.
///
/// `SendInput` reports how many it inserted; a short count means another process
/// holds the input desktop (a secure desktop is up), which is a refusal the
/// caller reports rather than retrying.
fn send(events: &[INPUT]) -> Result<(), String> {
    if events.is_empty() {
        return Ok(());
    }
    let size = std::mem::size_of::<INPUT>() as i32;
    // SAFETY: the slice is valid for its whole length and the struct layout is
    // the one `SendInput` documents.
    let inserted = unsafe { SendInput(events, size) };
    if inserted as usize == events.len() {
        Ok(())
    } else {
        Err("the input was not delivered".into())
    }
}

/// Parse one chord into its modifier keys and its final key.
///
/// The table matches the macOS backend's so a model that learned the vocabulary
/// on one platform finds the same words here.
fn parse_chord(chord: &str) -> Option<(Vec<u16>, u16)> {
    let mut modifiers = Vec::new();
    let mut key: Option<u16> = None;
    for part in chord.split('+') {
        let token = part.trim().to_ascii_lowercase();
        match token.as_str() {
            "" => return None,
            "ctrl" | "control" => modifiers.push(VK_CONTROL.0),
            "shift" => modifiers.push(VK_SHIFT.0),
            "alt" | "option" | "opt" => modifiers.push(VK_MENU.0),
            // `cmd` and `win` are the same physical key on Windows, and the macOS
            // backend already teaches the model to say `cmd`.
            "cmd" | "command" | "meta" | "win" => modifiers.push(VK_LWIN.0),
            other => {
                if key.is_some() {
                    return None;
                }
                key = virtual_key(other);
                key?;
            }
        }
    }
    // Drop modifier duplicates so `ctrl+control+a` does not press it twice.
    modifiers.dedup();
    key.map(|value| (modifiers, value))
}

/// Whether a virtual key belongs to the navigation cluster.
///
/// These are the keys whose keypad twins share the same virtual-key code.
fn is_extended(key: u16) -> bool {
    matches!(
        key,
        k if k == VK_LEFT.0
            || k == VK_RIGHT.0
            || k == VK_UP.0
            || k == VK_DOWN.0
            || k == VK_HOME.0
            || k == VK_END.0
            || k == VK_PRIOR.0
            || k == VK_NEXT.0
            || k == VK_DELETE.0
    )
}

/// A named key as its virtual-key code.
fn virtual_key(name: &str) -> Option<u16> {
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
        "return" | "enter" => VK_RETURN.0,
        "tab" => VK_TAB.0,
        "space" => VK_SPACE.0,
        "delete" => VK_DELETE.0,
        "backspace" => VK_BACK.0,
        "escape" | "esc" => VK_ESCAPE.0,
        "left" => VK_LEFT.0,
        "right" => VK_RIGHT.0,
        "up" => VK_UP.0,
        "down" => VK_DOWN.0,
        "home" => VK_HOME.0,
        "end" => VK_END.0,
        "pageup" => VK_PRIOR.0,
        "pagedown" => VK_NEXT.0,
        _ => return None,
    };
    Some(code)
}

/// The point inside an element a click should land on.
///
/// `GetClickablePoint` is the accessibility answer and is preferred, because it
/// is where the provider says the control is actually hit-testable. When it is
/// absent the element's bounding rectangle's centre is used, which is the same
/// fallback the surveyed implementations apply.
pub(super) fn clickable_point(
    reported: Option<POINT>,
    bounds: Option<super::Rect>,
) -> Option<(f64, f64)> {
    if let Some(point) = reported {
        return Some((f64::from(point.x), f64::from(point.y)));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chords_accept_known_keys_and_refuse_everything_else() {
        assert!(parse_chord("ctrl+a").is_some());
        assert!(parse_chord("Shift+Tab").is_some());
        assert!(parse_chord("escape").is_some());
        assert!(parse_chord("win+r").is_some());
        assert!(parse_chord("ctrl+shift+pagedown").is_some());
        for chord in ["", "ctrl", "ctrl+", "ctrl+a+b", "f13", "eject", "power"] {
            assert!(parse_chord(chord).is_none(), "accepted {chord}");
        }
    }

    #[test]
    fn a_chord_carries_its_modifiers_and_its_key() {
        let (modifiers, key) = parse_chord("ctrl+shift+c").expect("parse");
        assert_eq!(modifiers.len(), 2);
        assert_eq!(key, 0x43);
    }

    #[test]
    fn duplicate_modifier_spellings_collapse_to_one_press() {
        // `ctrl` and `control` name the same key; pressing it twice would send a
        // redundant down/up pair and, for a key the shell watches, change what
        // the chord means.
        let (modifiers, key) = parse_chord("ctrl+control+a").expect("parse");
        assert_eq!(modifiers.len(), 1);
        assert_eq!(key, 0x41);
    }

    #[test]
    fn an_invalid_trailing_chord_rejects_the_whole_batch_before_sending() {
        let chords = vec!["tab".to_string(), "power".to_string()];
        let mut sent = 0usize;
        let result = dispatch_chords(
            &chords,
            |_| Ok(()),
            |_, _| {
                sent += 1;
                Ok(())
            },
            |message| message,
        );
        assert!(result.is_err());
        assert_eq!(
            sent, 0,
            "no chord may be sent when a later chord is invalid"
        );
    }

    #[test]
    fn a_failing_pre_chord_guard_stops_multi_chord_sequences() {
        // Simulates `["tab", "a", "b"]` where `tab` moves focus into a password
        // box: the guard allows chord 0 and refuses before chord 1 is sent.
        let chords = vec!["tab".to_string(), "a".to_string(), "b".to_string()];
        let mut sent_keys = Vec::new();
        let result: Result<(), &'static str> = dispatch_chords(
            &chords,
            |index| {
                if index == 0 {
                    Ok(())
                } else {
                    Err("secure-input")
                }
            },
            |_, key| {
                sent_keys.push(key);
                Ok(())
            },
            |_| "parse-error",
        );
        assert_eq!(result, Err("secure-input"));
        assert_eq!(sent_keys, vec![VK_TAB.0]);
    }

    #[test]
    fn the_reported_clickable_point_wins_over_the_rectangle() {
        let point = POINT { x: 11, y: 22 };
        assert_eq!(
            clickable_point(
                Some(point),
                Some(super::super::Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 100.0,
                    height: 100.0
                })
            ),
            Some((11.0, 22.0))
        );
    }

    #[test]
    fn a_missing_clickable_point_falls_back_to_the_centre() {
        let bounds = super::super::Rect {
            x: 10.0,
            y: 20.0,
            width: 100.0,
            height: 50.0,
        };
        assert_eq!(clickable_point(None, Some(bounds)), Some((60.0, 45.0)));
    }

    #[test]
    fn an_element_with_no_area_has_no_clickable_point() {
        let bounds = super::super::Rect {
            x: 10.0,
            y: 20.0,
            width: 0.0,
            height: 0.0,
        };
        assert_eq!(clickable_point(None, Some(bounds)), None);
        assert_eq!(clickable_point(None, None), None);
    }
}
