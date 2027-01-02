//! Real pointer and keyboard input, for the actions UI Automation cannot express.
//!
//! Pure chord parsing, OS-shortcut guards, partial-send release planning, click
//! safety, wheel planning, and virtual-desktop coordinate normalization live in
//! `windows_core` so they run on every OS; this module owns `SetCursorPos`,
//! `SendInput`, and `HoldTarget`.

use std::time::Duration;

use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetDoubleClickTime, SendInput, INPUT, INPUT_KEYBOARD, INPUT_MOUSE,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetCursorPos, GetSystemMetrics, SetCursorPos, GA_ROOT, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

use super::super::long_press::{LeftButton, LongPress};
use super::super::windows_core::executor::PhysicalButton;
use super::super::windows_core::{
    clickable_point as core_clickable_point, dispatch_clicks, unreleased_after_partial_send,
    virtual_desktop_absolute, KeyStep, WheelStep,
};
use super::{foreground_is, secure_desktop_active, window_at, DesktopError};

/// Pause between consecutive chords in a multi-chord sequence so the target
/// window's UI thread processes focus transitions before the next guard runs.
pub(super) const INTER_CHORD_SETTLE: Duration = Duration::from_millis(20);

fn button_flags(button: PhysicalButton) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    match button {
        PhysicalButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        PhysicalButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
    }
}

/// Move the pointer to a physical screen pixel.
pub(super) fn move_pointer(x: f64, y: f64) -> Result<(), String> {
    // SAFETY: the call takes two coordinates and no pointers.
    let moved = unsafe { SetCursorPos(x.round() as i32, y.round() as i32) };
    if moved.is_err() {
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
        // SAFETY: `GetAncestor` and `GetCursorPos` take handles / local point.
        let expected_root = unsafe { GetAncestor(window, GA_ROOT) };
        !expected_root.0.is_null()
            && foreground_is(window)
            && unsafe { GetCursorPos(&mut cursor) }.is_ok()
            && cursor.x == self.left.round() as i32
            && cursor.y == self.top.round() as i32
            && window_at(self.left, self.top) == Some(expected_root)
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
/// A refused `down` NEVER emits a spurious `up` (which could release the user's
/// own button); a delivered `down` always attempts its matching `up`.
pub(super) fn click(button: PhysicalButton, clicks: usize) -> Result<(), String> {
    let (down, up) = button_flags(button);
    dispatch_clicks(
        clicks,
        || send(&[mouse_event(down)]),
        || send(&[mouse_event(up)]),
        || std::thread::sleep(click_interval()),
    )
}

fn click_interval() -> Duration {
    let double_click = unsafe { GetDoubleClickTime() };
    let millis = if double_click == 0 {
        500
    } else {
        u64::from(double_click)
    };
    Duration::from_millis((millis / 2).max(1))
}

/// Turn the vertical and/or horizontal wheel at the pointer's current position.
pub(super) fn scroll_wheel(steps: &[WheelStep]) -> Result<(), String> {
    if steps.is_empty() {
        return Err("scroll delta is below one notch".into());
    }
    let events: Vec<INPUT> = steps
        .iter()
        .map(|step| {
            let mut event = mouse_event(if step.horizontal {
                MOUSEEVENTF_HWHEEL
            } else {
                MOUSEEVENTF_WHEEL
            });
            event.Anonymous.mi.mouseData = step.mouse_data;
            event
        })
        .collect();
    send(&events)
}

/// Send one planned key chord, releasing any keys that were pressed down if
/// `SendInput` only delivered a prefix of the batch.
pub(super) fn send_key_chord(plan: &[KeyStep]) -> Result<(), String> {
    if plan.is_empty() {
        return Ok(());
    }
    let events: Vec<INPUT> = plan.iter().copied().map(key_step_to_input).collect();
    let inserted = send_raw(&events);
    if inserted == events.len() {
        return Ok(());
    }
    let cleanup = unreleased_after_partial_send(plan, inserted);
    if !cleanup.is_empty() {
        let release_events: Vec<INPUT> = cleanup.into_iter().map(key_step_to_input).collect();
        let _ = send_raw(&release_events);
    }
    Err("the input was not delivered".into())
}

fn key_step_to_input(step: KeyStep) -> INPUT {
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if step.extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if step.key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    keyboard_event(step.vk, 0, flags)
}

/// Press at `from`, move along an interpolated path, and release at `to`.
/// Kept ready for a future contract decision (ADR 0347).
#[allow(dead_code)]
pub(super) fn drag(from: (f64, f64), to: (f64, f64)) -> Result<(), String> {
    move_pointer(from.0, from.1)?;
    send(&[mouse_move_event(from.0, from.1)?])?;
    send(&[mouse_event(MOUSEEVENTF_LEFTDOWN)])?;
    let result = interpolate(from, to)
        .into_iter()
        .try_for_each(|point| send(&[mouse_move_event(point.0, point.1)?]));
    let released = send(&[mouse_event(MOUSEEVENTF_LEFTUP)]);
    result.and(released)
}

#[allow(dead_code)]
fn interpolate(from: (f64, f64), to: (f64, f64)) -> Vec<(f64, f64)> {
    const STEPS: usize = 8;
    let mut path = Vec::with_capacity(STEPS + 1);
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

#[allow(dead_code)]
fn mouse_move_event(x: f64, y: f64) -> Result<INPUT, String> {
    let mut event = mouse_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
    let (nx, ny) = absolute_axis(x, y)?;
    event.Anonymous.mi.dx = nx;
    event.Anonymous.mi.dy = ny;
    Ok(event)
}

#[allow(dead_code)]
fn absolute_axis(x: f64, y: f64) -> Result<(i32, i32), String> {
    // SAFETY: `GetSystemMetrics` takes an index and reads no caller memory.
    let (left, top, width, height) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    virtual_desktop_absolute(x, y, left, top, width, height)
}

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

fn send_raw(events: &[INPUT]) -> usize {
    if events.is_empty() {
        return 0;
    }
    let size = std::mem::size_of::<INPUT>() as i32;
    // SAFETY: the slice is valid for its whole length and matches `INPUT`.
    unsafe { SendInput(events, size) as usize }
}

fn send(events: &[INPUT]) -> Result<(), String> {
    if events.is_empty() {
        return Ok(());
    }
    if send_raw(events) == events.len() {
        Ok(())
    } else {
        Err("the input was not delivered".into())
    }
}

pub(super) fn clickable_point(
    reported: Option<POINT>,
    bounds: Option<super::Rect>,
) -> Option<(f64, f64)> {
    core_clickable_point(reported.map(|p| (p.x, p.y)), bounds)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer::windows_core::{dispatch_chords, parse_chord, VK_TAB};

    #[test]
    fn chords_accept_known_keys_and_refuse_everything_else() {
        assert!(parse_chord("ctrl+a").is_some());
        assert!(parse_chord("Shift+Tab").is_some());
        assert!(parse_chord("escape").is_some());
        assert!(parse_chord("win+r").is_some());
        assert!(parse_chord("ctrl+shift+pagedown").is_some());
        for chord in [
            "",
            "ctrl",
            "ctrl+",
            "ctrl+a+b",
            "f13",
            "eject",
            "power",
            "alt+tab",
            "ctrl+alt+delete",
        ] {
            assert!(parse_chord(chord).is_none(), "accepted {chord}");
        }
    }

    #[test]
    fn a_failing_pre_chord_guard_stops_multi_chord_sequences() {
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
            |plan| {
                sent_keys.push(plan[0].vk);
                Ok(())
            },
            |_| "parse-error",
        );
        assert_eq!(result, Err("secure-input"));
        assert_eq!(sent_keys, vec![VK_TAB]);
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
}
