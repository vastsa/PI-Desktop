//! Mockable Windows action-dispatch orchestration.
//!
//! Captures the exact Windows `perform` safety and dispatch order — target
//! handle verification, UIPI integrity check, hung-window timeout, disabled/
//! minimized checks, focus/foreground/password verification, `uid` vs
//! coordinate (`point` + `basis`) routing, pattern-first dispatch with
//! recorded physical fallback, and `long_press` pre-flight — so all branches
//! are testable on macOS and Linux as well as Windows.

use super::super::backend::{DesktopError, Dispatch, Dispatched, TargetRef};
use super::super::{Action, ActionKind, Rect};
use super::{plan_scroll_wheel, resolve_window_point, KeyStep, WheelStep};

/// Pointer button for physical input dispatch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PhysicalButton {
    Left,
    Right,
}

/// Platform hooks implemented by the real Windows backend and by mock hosts in
/// cross-platform simulation tests.
pub(crate) trait WindowsActionHost {
    type Window;
    type Element;

    /// Verify the bound handle is still live and owned by `target.pid`.
    fn verify_target(&self, target: &TargetRef) -> Result<(Self::Window, u32), DesktopError>;
    /// Check UIPI integrity for `pid`, failing closed on higher or unknown levels.
    fn ensure_integrity(&self, pid: u32, subject: &str) -> Result<(), DesktopError>;
    /// Return `true` when the window's UI thread is hung.
    fn is_window_hung(&self, window: &Self::Window) -> bool;
    /// Return `true` when the window is visible, not minimized, and enabled.
    fn is_window_interactable(&self, window: &Self::Window) -> bool;
    /// Read the window's live visible frame in physical desktop pixels.
    fn visible_bounds(&self, window: &Self::Window) -> Result<Rect, DesktopError>;
    /// Focus the granted window through UI Automation.
    fn focus_window(&self, window: &Self::Window) -> Result<(), DesktopError>;
    /// Re-verify foreground ownership, UIPI integrity, and non-password focus
    /// immediately before each key chord.
    fn verify_press_keys_ready(&self, window: &Self::Window) -> Result<(), DesktopError>;
    /// Send one planned key chord (including partial-send cleanup on failure).
    fn send_key_chord(&self, plan: &[KeyStep]) -> Result<(), DesktopError>;
    /// Optional settle pause between consecutive chords.
    fn settle_between_chords(&self);
    /// Re-walk and verify an element `uid` inside `window`.
    fn resolve_element(
        &self,
        window: &Self::Window,
        uid: &str,
    ) -> Result<Self::Element, DesktopError>;
    /// Check whether `element` is a password field.
    fn is_password(&self, element: &Self::Element) -> Result<bool, DesktopError>;
    /// Check whether `element` is enabled.
    fn is_enabled(&self, element: &Self::Element) -> bool;
    /// Read the element's live bounding rectangle.
    fn element_bounds(&self, element: &Self::Element) -> Option<Rect>;
    /// Locate a physical screen point for `element` (`GetClickablePoint` or
    /// bounding-rectangle centre).
    fn locate_element(&self, element: &Self::Element) -> Option<(f64, f64)>;
    /// Verify the screen point hits the granted window and its owner's
    /// integrity level permits physical input.
    fn ensure_point_is_granted(
        &self,
        window: &Self::Window,
        x: f64,
        y: f64,
    ) -> Result<(), DesktopError>;
    /// Invoke via UIA patterns (`Invoke` -> `Toggle` -> `LegacyIAccessible`).
    fn pattern_invoke(&self, element: &Self::Element) -> Result<Dispatched, DesktopError>;
    /// Set value via UIA patterns (`Value` -> `RangeValue` -> `LegacyIAccessible`).
    fn pattern_set_value(
        &self,
        element: &Self::Element,
        text: &str,
    ) -> Result<Dispatched, DesktopError>;
    /// Select via UIA patterns (`SelectionItem` -> `invoke`).
    fn pattern_select(&self, element: &Self::Element) -> Result<Dispatched, DesktopError>;
    /// Scroll via UIA patterns (`ScrollItem` -> `Scroll` across both axes).
    fn pattern_scroll(
        &self,
        element: &Self::Element,
        dx: f64,
        dy: f64,
    ) -> Result<Dispatched, DesktopError>;
    /// Move pointer and click physically.
    fn physical_click(
        &self,
        x: f64,
        y: f64,
        button: PhysicalButton,
        clicks: usize,
    ) -> Result<(), DesktopError>;
    /// Move pointer and dispatch physical wheel steps.
    fn physical_scroll(&self, x: f64, y: f64, steps: &[WheelStep]) -> Result<(), DesktopError>;
    /// Begin a bounded physical left-button hold on `window` at `(x, y)`.
    fn begin_long_press(
        &self,
        window: &Self::Window,
        x: f64,
        y: f64,
    ) -> Result<Dispatch, DesktopError>;
}

/// Execute one Windows `computer.act` dispatch through `host`.
pub(crate) fn perform_action<H: WindowsActionHost>(
    host: &H,
    target: &TargetRef,
    uid: Option<&str>,
    action: &Action,
) -> Result<Dispatch, DesktopError> {
    let kind = action.kind.ok_or(DesktopError::NotActionable)?;
    let (window, target_pid) = host.verify_target(target)?;
    host.ensure_integrity(target_pid, "the target")?;
    if host.is_window_hung(&window) {
        return Err(DesktopError::Timeout);
    }

    if kind == ActionKind::PressKeys {
        let keys = action.keys.as_deref().ok_or(DesktopError::NotActionable)?;
        if !host.is_window_interactable(&window) {
            return Err(DesktopError::NotActionable);
        }
        host.focus_window(&window)?;
        super::dispatch_chords(
            keys,
            |index| {
                if index > 0 {
                    host.settle_between_chords();
                }
                host.verify_press_keys_ready(&window)
            },
            |plan| host.send_key_chord(plan),
            DesktopError::Failed,
        )?;
        return Ok(Dispatch::Complete(Dispatched::PhysicalInput));
    }

    // Coordinate-addressed actions (when `uid` is absent and `point` is given).
    if uid.is_none() {
        let point = action.point.ok_or(DesktopError::ElementNotFound)?;
        return match kind {
            ActionKind::Click | ActionKind::DoubleClick | ActionKind::RightClick => {
                if !host.is_window_interactable(&window) {
                    return Err(DesktopError::NotActionable);
                }
                let bounds = host.visible_bounds(&window)?;
                let (x, y) = resolve_window_point(bounds, point)?;
                host.focus_window(&window)?;
                host.ensure_point_is_granted(&window, x, y)?;
                let (button, clicks) = match kind {
                    ActionKind::Click => (PhysicalButton::Left, 1),
                    ActionKind::DoubleClick => (PhysicalButton::Left, 2),
                    ActionKind::RightClick => (PhysicalButton::Right, 1),
                    _ => unreachable!(),
                };
                host.physical_click(x, y, button, clicks)?;
                Ok(Dispatch::Complete(Dispatched::PhysicalInput))
            }
            ActionKind::Scroll => {
                let scroll = action.scroll.ok_or(DesktopError::NotActionable)?;
                let steps =
                    plan_scroll_wheel(scroll.dx, scroll.dy).map_err(DesktopError::Failed)?;
                if !host.is_window_interactable(&window) {
                    return Err(DesktopError::NotActionable);
                }
                let bounds = host.visible_bounds(&window)?;
                let (x, y) = resolve_window_point(bounds, point)?;
                host.focus_window(&window)?;
                host.ensure_point_is_granted(&window, x, y)?;
                host.physical_scroll(x, y, &steps)?;
                Ok(Dispatch::Complete(Dispatched::PhysicalInput))
            }
            ActionKind::LongPress | ActionKind::SetValue | ActionKind::Select => {
                Err(DesktopError::ElementNotFound)
            }
            ActionKind::PressKeys => unreachable!("handled above"),
        };
    }

    let uid = uid.expect("checked Some above");
    let element = host.resolve_element(&window, uid)?;
    match kind {
        ActionKind::Click => match host.pattern_invoke(&element) {
            Ok(dispatched) => Ok(Dispatch::Complete(dispatched)),
            Err(DesktopError::NotActionable) => {
                click_element_physically(host, &window, &element, PhysicalButton::Left, 1)
            }
            Err(other) => Err(other),
        },
        ActionKind::DoubleClick => {
            click_element_physically(host, &window, &element, PhysicalButton::Left, 2)
        }
        ActionKind::RightClick => {
            click_element_physically(host, &window, &element, PhysicalButton::Right, 1)
        }
        ActionKind::LongPress => {
            if host.is_password(&element)? {
                return Err(DesktopError::SecureInput);
            }
            if !host.is_enabled(&element) || !host.is_window_interactable(&window) {
                return Err(DesktopError::NotActionable);
            }
            host.focus_window(&window)?;
            let (left, top) = host
                .locate_element(&element)
                .ok_or(DesktopError::NotActionable)?;
            let bounds = host
                .element_bounds(&element)
                .ok_or(DesktopError::NotActionable)?;
            if !bounds.contains(left - bounds.x, top - bounds.y) {
                return Err(DesktopError::NotActionable);
            }
            host.ensure_point_is_granted(&window, left, top)?;
            host.begin_long_press(&window, left, top)
        }
        ActionKind::SetValue => {
            let text = action.text.as_deref().ok_or(DesktopError::NotActionable)?;
            if host.is_password(&element)? {
                return Err(DesktopError::SecureInput);
            }
            host.pattern_set_value(&element, text)
                .map(Dispatch::Complete)
        }
        ActionKind::Select => host.pattern_select(&element).map(Dispatch::Complete),
        ActionKind::Scroll => {
            let scroll = action.scroll.ok_or(DesktopError::NotActionable)?;
            match host.pattern_scroll(&element, scroll.dx, scroll.dy) {
                Ok(dispatched) => Ok(Dispatch::Complete(dispatched)),
                Err(DesktopError::NotActionable) => {
                    let steps =
                        plan_scroll_wheel(scroll.dx, scroll.dy).map_err(DesktopError::Failed)?;
                    if !host.is_window_interactable(&window) {
                        return Err(DesktopError::NotActionable);
                    }
                    host.focus_window(&window)?;
                    let (x, y) = host
                        .locate_element(&element)
                        .ok_or(DesktopError::NotActionable)?;
                    host.ensure_point_is_granted(&window, x, y)?;
                    host.physical_scroll(x, y, &steps)?;
                    Ok(Dispatch::Complete(Dispatched::PhysicalInput))
                }
                Err(other) => Err(other),
            }
        }
        ActionKind::PressKeys => unreachable!("handled above"),
    }
}

fn click_element_physically<H: WindowsActionHost>(
    host: &H,
    window: &H::Window,
    element: &H::Element,
    button: PhysicalButton,
    clicks: usize,
) -> Result<Dispatch, DesktopError> {
    if !host.is_window_interactable(window) {
        return Err(DesktopError::NotActionable);
    }
    host.focus_window(window)?;
    let (x, y) = host
        .locate_element(element)
        .ok_or(DesktopError::NotActionable)?;
    host.ensure_point_is_granted(window, x, y)?;
    host.physical_click(x, y, button, clicks)?;
    Ok(Dispatch::Complete(Dispatched::PhysicalInput))
}
