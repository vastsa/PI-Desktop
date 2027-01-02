//! The Windows computer-use backend: window enumeration over Win32, tree
//! inspection over UI Automation, and actions dispatched through the element's
//! own patterns with recorded physical-input fallback (ADR 0347).
//!
//! Platform-neutral rules, traversal resilience, and action orchestration live
//! in `windows_core` so they are unit- and simulation-tested on every platform;
//! this module binds those rules to real Win32 and UI Automation COM calls.

mod actions;
pub(crate) use dpi::declare_process_awareness;
mod dpi;
mod ffi;
#[cfg(test)]
mod fixture_tests;
mod input;
mod integrity;
#[cfg(test)]
mod tests;

use windows::Win32::Foundation::{HANDLE, HWND};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
    DESKTOP_READOBJECTS, HDESK, UOI_NAME,
};
use windows::Win32::UI::Accessibility::{
    IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationLegacyIAccessiblePattern, IUIAutomationRangeValuePattern,
    IUIAutomationScrollItemPattern, IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern,
    IUIAutomationTogglePattern, IUIAutomationTreeWalker, IUIAutomationValuePattern,
    UIA_InvokePatternId, UIA_LegacyIAccessiblePatternId, UIA_RangeValuePatternId,
    UIA_ScrollItemPatternId, UIA_ScrollPatternId, UIA_SelectionItemPatternId, UIA_TogglePatternId,
    UIA_ValuePatternId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, IsHungAppWindow, IsIconic,
    IsWindow, IsWindowVisible, WindowFromPoint, GA_ROOT,
};

use super::backend::{
    Desktop, DesktopError, Dispatch, Dispatched, Measured, RawInspection, RawTarget, TargetRef,
};
use super::windows_core::executor::{perform_action, PhysicalButton, WindowsActionHost};
use super::windows_core::traversal::{resolve_uid_in_tree, walk_tree, ElementProps, TreeSource};
use super::windows_core::{
    action_set, control_type_name, is_session_locked, map_hresult_failure, target_identity,
    KeyStep, WheelStep, MAX_DEPTH, MAX_NAME_CHARS,
};
use super::{Action, ActionKind, Capabilities, Fidelity, PermissionState, Rect};

/// `E_NOTIMPL`: provider does not implement child/sibling navigation for this node.
const E_NOTIMPL: i32 = 0x8000_4001_u32 as i32;

/// Adapter exposing UIA's control-view walker through `windows_core::traversal::TreeSource`.
struct UiaControlTree<'a> {
    walker: &'a IUIAutomationTreeWalker,
}

impl TreeSource<IUIAutomationElement> for UiaControlTree<'_> {
    fn read_props(&self, element: &IUIAutomationElement) -> Result<ElementProps, DesktopError> {
        let role = role_of_checked(element)?;
        let label = element_label(element);
        // A password field is described by its presence, never by its value.
        let password = is_password(element).ok();
        let enabled = element_bool(element, |node| unsafe { node.CurrentIsEnabled() });
        let focused = element_bool(element, |node| unsafe { node.CurrentHasKeyboardFocus() });
        let bounds = element_bounds(element);
        let has_value = password == Some(false) && has_settable_value(element);
        let actions = available_actions(
            element,
            has_value,
            bounds.is_some(),
            enabled && password == Some(false),
        );
        let runtime_id = element_runtime_id(element);
        Ok(ElementProps {
            role,
            label,
            has_value,
            enabled,
            focused,
            bounds,
            actions,
            runtime_id,
        })
    }

    fn read_identity(
        &self,
        element: &IUIAutomationElement,
    ) -> Result<(String, Option<String>), DesktopError> {
        let role = role_of_checked(element)?;
        let label = element_label(element);
        Ok((role, label))
    }

    fn first_child(
        &self,
        element: &IUIAutomationElement,
    ) -> Result<Option<IUIAutomationElement>, DesktopError> {
        // SAFETY: walker and element are live for this call.
        match ffi::with_retry(|| unsafe { self.walker.GetFirstChildElement(element) }) {
            Ok(child) => Ok(Some(child)),
            Err(error) => map_navigation_error(error),
        }
    }

    fn next_sibling(
        &self,
        element: &IUIAutomationElement,
    ) -> Result<Option<IUIAutomationElement>, DesktopError> {
        // SAFETY: walker and element are live for this call.
        match ffi::with_retry(|| unsafe { self.walker.GetNextSiblingElement(element) }) {
            Ok(next) => Ok(Some(next)),
            Err(error) => map_navigation_error(error),
        }
    }
}

/// UIA tree walkers return `Ok(element)` when a child/sibling exists and
/// `Err(Error::empty())` (`S_OK`) when the end of the list is reached.
fn map_navigation_error(
    error: windows::core::Error,
) -> Result<Option<IUIAutomationElement>, DesktopError> {
    if error.code().is_ok() || error.code().0 == E_NOTIMPL {
        return Ok(None);
    }
    Err(map_error(error))
}

pub struct WindowsDesktop;

impl WindowsDesktop {
    pub fn new() -> Self {
        Self
    }

    fn automation(&self) -> Result<IUIAutomation, DesktopError> {
        ffi::automation().ok_or_else(|| {
            DesktopError::Failed("UI Automation is not available on this system".into())
        })
    }

    fn window_element(&self, hwnd: HWND) -> Result<IUIAutomationElement, DesktopError> {
        let automation = self.automation()?;
        // SAFETY: `hwnd` names a live window verified by `verified_target_hwnd`.
        unsafe { automation.ElementFromHandle(hwnd) }.map_err(map_error)
    }
}

impl WindowsActionHost for WindowsDesktop {
    type Window = HWND;
    type Element = IUIAutomationElement;

    fn verify_target(&self, target: &TargetRef) -> Result<(HWND, u32), DesktopError> {
        // Pure Win32 handle/PID check only — COM `ElementFromHandle` must NOT
        // run before `ensure_integrity` and `is_window_hung`.
        verified_target_hwnd(target)
    }

    fn ensure_integrity(&self, pid: u32, subject: &str) -> Result<(), DesktopError> {
        integrity::ensure_allowed(pid, subject)
    }

    fn is_window_hung(&self, window: &HWND) -> bool {
        window_is_hung(*window)
    }

    fn is_window_interactable(&self, window: &HWND) -> bool {
        // SAFETY: `window` is a verified window handle.
        unsafe {
            IsWindow(Some(*window)).as_bool()
                && IsWindowVisible(*window).as_bool()
                && !IsIconic(*window).as_bool()
                && IsWindowEnabled(*window).as_bool()
        }
    }

    fn visible_bounds(&self, window: &HWND) -> Result<Rect, DesktopError> {
        let rect = ffi::visible_frame(*window).ok_or(DesktopError::TargetGone)?;
        Ok(Rect {
            x: f64::from(rect.left),
            y: f64::from(rect.top),
            width: f64::from(rect.right - rect.left),
            height: f64::from(rect.bottom - rect.top),
        })
    }

    fn focus_window(&self, window: &HWND) -> Result<(), DesktopError> {
        let element = self.window_element(*window)?;
        focus_window(&element)
    }

    fn verify_press_keys_ready(&self, window: &HWND) -> Result<(), DesktopError> {
        let automation = self.automation()?;
        verify_press_keys_ready(&automation, *window)
    }

    fn send_key_chord(&self, plan: &[KeyStep]) -> Result<(), DesktopError> {
        input::send_key_chord(plan).map_err(DesktopError::Failed)
    }

    fn settle_between_chords(&self) {
        std::thread::sleep(input::INTER_CHORD_SETTLE);
    }

    fn resolve_element(
        &self,
        window: &HWND,
        uid: &str,
    ) -> Result<IUIAutomationElement, DesktopError> {
        let element = self.window_element(*window)?;
        let automation = self.automation()?;
        // SAFETY: automation and window element are live for this call.
        let walker = unsafe { automation.ControlViewWalker() }.map_err(map_error)?;
        let tree = UiaControlTree { walker: &walker };
        resolve_uid_in_tree(&tree, &element, uid)
    }

    fn is_password(&self, element: &IUIAutomationElement) -> Result<bool, DesktopError> {
        is_password_with_retry(element)
    }

    fn is_enabled(&self, element: &IUIAutomationElement) -> bool {
        element_bool(element, |node| unsafe { node.CurrentIsEnabled() })
    }

    fn element_bounds(&self, element: &IUIAutomationElement) -> Option<Rect> {
        element_bounds(element)
    }

    fn locate_element(&self, element: &IUIAutomationElement) -> Option<(f64, f64)> {
        let mut point = windows::Win32::Foundation::POINT::default();
        // SAFETY: the out pointer is sized and the element is live.
        let reported = unsafe { element.GetClickablePoint(&mut point) }
            .ok()
            .filter(|ok| ok.as_bool())
            .map(|_| point);
        input::clickable_point(reported, element_bounds(element))
    }

    fn ensure_point_is_granted(&self, window: &HWND, x: f64, y: f64) -> Result<(), DesktopError> {
        ensure_point_is_granted(*window, x, y)
    }

    fn pattern_invoke(&self, element: &IUIAutomationElement) -> Result<Dispatched, DesktopError> {
        actions::invoke(element)
    }

    fn pattern_set_value(
        &self,
        element: &IUIAutomationElement,
        text: &str,
    ) -> Result<Dispatched, DesktopError> {
        actions::set_value(element, text)
    }

    fn pattern_select(&self, element: &IUIAutomationElement) -> Result<Dispatched, DesktopError> {
        actions::select(element)
    }

    fn pattern_scroll(
        &self,
        element: &IUIAutomationElement,
        dx: f64,
        dy: f64,
    ) -> Result<Dispatched, DesktopError> {
        actions::scroll(element, dx, dy)
    }

    fn physical_click(
        &self,
        x: f64,
        y: f64,
        button: PhysicalButton,
        clicks: usize,
    ) -> Result<(), DesktopError> {
        input::move_pointer(x, y).map_err(DesktopError::Failed)?;
        input::click(button, clicks).map_err(DesktopError::Failed)
    }

    fn physical_scroll(&self, x: f64, y: f64, steps: &[WheelStep]) -> Result<(), DesktopError> {
        input::move_pointer(x, y).map_err(DesktopError::Failed)?;
        input::scroll_wheel(steps).map_err(DesktopError::Failed)
    }

    fn begin_long_press(&self, window: &HWND, x: f64, y: f64) -> Result<Dispatch, DesktopError> {
        input::long_press(*window, x, y).map(Dispatch::Holding)
    }
}

impl Desktop for WindowsDesktop {
    fn capabilities(&self) -> Capabilities {
        let available = ffi::automation().is_some();
        Capabilities {
            platform: "win32".into(),
            backend: if available {
                "windows-uia".into()
            } else {
                "unsupported".into()
            },
            fidelity: if available {
                Fidelity::Partial
            } else {
                Fidelity::None
            },
            accessibility: if available {
                PermissionState::Granted
            } else {
                PermissionState::Unsupported
            },
            capture: PermissionState::NotRequested,
            session_type: None,
            input_unsupported_reason: if available {
                None
            } else {
                Some("UI Automation is unavailable".into())
            },
        }
    }

    fn list_targets(&self) -> Result<Vec<RawTarget>, DesktopError> {
        let windows = ffi::enumerate_windows();
        let mut targets = Vec::with_capacity(windows.len());
        for window in windows {
            let rect = window.rect();
            let (app_key, app_name) =
                target_identity(window.exe_name.as_deref(), &window.class_name);
            targets.push(RawTarget {
                target: TargetRef {
                    target_id: window.handle().to_string(),
                    pid: window.pid as i32,
                    window: u64::from(window.pid) << 16 | u64::from(window.hwnd.0 as u32 & 0xffff),
                    app_key,
                },
                app_name,
                title: window.title,
                bounds: rect,
                elevated: integrity::elevated_refusal(integrity::verdict(window.pid)),
            });
        }
        Ok(targets)
    }

    fn measure(&self, target: &TargetRef) -> Result<Measured, DesktopError> {
        let (hwnd, _) = verified_target_hwnd(target)?;
        // SAFETY: the handle was verified above.
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() || !unsafe { IsWindowVisible(hwnd) }.as_bool()
        {
            return Err(DesktopError::TargetGone);
        }
        let rect = ffi::visible_frame(hwnd).ok_or(DesktopError::TargetGone)?;
        let title = ffi::read_window_title(hwnd);
        let (app_key, _) = target_identity(
            ffi::process_image_name(target.pid as u32).as_deref(),
            &ffi::read_window_class(hwnd),
        );
        Ok(Measured {
            bounds: Rect {
                x: f64::from(rect.left),
                y: f64::from(rect.top),
                width: f64::from(rect.right - rect.left),
                height: f64::from(rect.bottom - rect.top),
            },
            app_key,
            title,
        })
    }

    fn inspect(&self, target: &TargetRef, max_nodes: usize) -> Result<RawInspection, DesktopError> {
        let (hwnd, _) = verified_target_hwnd(target)?;
        if window_is_hung(hwnd) {
            return Err(DesktopError::Timeout);
        }
        let before_rect =
            rect_from_win32(ffi::visible_frame(hwnd).ok_or(DesktopError::TargetGone)?);
        let window = self.window_element(hwnd)?;
        let automation = self.automation()?;
        // SAFETY: both objects are live for this call.
        let walker = unsafe { automation.ControlViewWalker() }.map_err(map_error)?;
        let tree = UiaControlTree { walker: &walker };
        let walked = walk_tree(&tree, &window, max_nodes, MAX_DEPTH)?;
        let after_rect = rect_from_win32(ffi::visible_frame(hwnd).ok_or(DesktopError::TargetGone)?);
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() || !unsafe { IsWindowVisible(hwnd) }.as_bool()
        {
            return Err(DesktopError::TargetGone);
        }
        if !before_rect.matches(&after_rect) {
            return Err(DesktopError::Failed(
                "window geometry changed during inspection; inspect again".into(),
            ));
        }
        if walked.had_unreadable_elements {
            tracing::debug!(
                target_id = %target.target_id,
                nodes = walked.nodes.len(),
                "computer use: skipped disappeared UIA descendants during inspection"
            );
        }
        Ok(RawInspection {
            nodes: walked.nodes,
            truncated: walked.truncated,
            fidelity: Fidelity::Partial,
        })
    }

    fn secure_input_active(&self) -> bool {
        secure_desktop_active()
    }

    fn perform(
        &self,
        target: &TargetRef,
        uid: Option<&str>,
        action: &Action,
    ) -> Result<Dispatch, DesktopError> {
        perform_action(self, target, uid, action)
    }
}

/// The process that spawned this one, for the unconditional self-target refusal.
pub(super) fn parent_process_id() -> Option<u32> {
    ffi::parent_process_id()
}

fn focus_window(window: &IUIAutomationElement) -> Result<(), DesktopError> {
    // SAFETY: the element is live for this call.
    unsafe {
        window.SetFocus().map_err(map_error)?;
    }
    Ok(())
}

/// Confirm a bound target's handle is still live and owned by the same process.
fn verified_target_hwnd(target: &TargetRef) -> Result<(HWND, u32), DesktopError> {
    let hwnd = hwnd_for(target)?;
    let mut pid: u32 = 0;
    // SAFETY: `hwnd` was parsed from the host's target ref; destroyed handles
    // leave `pid` at 0.
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if pid == 0 || pid as i32 != target.pid {
        return Err(DesktopError::TargetGone);
    }
    Ok((hwnd, pid))
}

/// Re-verify foreground ownership, UIPI reachability, and password-field safety
/// immediately before each key chord is sent.
fn verify_press_keys_ready(
    automation: &IUIAutomation,
    target_hwnd: HWND,
) -> Result<(), DesktopError> {
    let pid = foreground_target_pid(target_hwnd).ok_or(DesktopError::NotActionable)?;
    integrity::ensure_allowed(pid, "the foreground window")?;
    let focused =
        ffi::with_retry(|| unsafe { automation.GetFocusedElement() }).map_err(|error| {
            match map_error(error) {
                DesktopError::ElementNotFound => DesktopError::NotActionable,
                other => other,
            }
        })?;
    if is_password_with_retry(&focused)? {
        return Err(DesktopError::SecureInput);
    }
    let pid = foreground_target_pid(target_hwnd).ok_or(DesktopError::NotActionable)?;
    integrity::ensure_allowed(pid, "the foreground window")
}

fn foreground_is(hwnd: HWND) -> bool {
    foreground_target_pid(hwnd).is_some()
}

fn foreground_target_pid(expected: HWND) -> Option<u32> {
    // SAFETY: Win32 window queries read no caller memory.
    unsafe {
        let foreground = GetForegroundWindow();
        if foreground.0.is_null() {
            return None;
        }
        let root = GetAncestor(foreground, GA_ROOT);
        if root.0.is_null() || root.0 != GetAncestor(expected, GA_ROOT).0 {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(foreground, Some(&mut pid));
        (pid != 0).then_some(pid)
    }
}

/// Read the active input desktop name, or `None` when inaccessible (e.g. UAC /
/// lock screen / non-interactive service session).
pub(super) fn active_input_desktop_name() -> Option<String> {
    // SAFETY: handle returned by `OpenInputDesktop` is closed before returning.
    let desktop = unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) };
    let Ok(desktop) = desktop else {
        return None;
    };
    let name = input_desktop_name(desktop);
    unsafe {
        let _ = CloseDesktop(desktop);
    }
    name
}

/// Whether the session is locked/disconnected or a secure desktop holds input.
fn secure_desktop_active() -> bool {
    let connect_state = ffi::session_connect_state();
    let desktop_name = active_input_desktop_name();
    is_session_locked(connect_state, desktop_name.as_deref())
}

fn input_desktop_name(desktop: HDESK) -> Option<String> {
    let mut needed: u32 = 0;
    unsafe {
        let _ = GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, None, 0, Some(&mut needed));
    }
    if needed == 0 {
        return None;
    }
    let mut buffer = vec![0u16; (needed as usize).div_ceil(2)];
    unsafe {
        GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(buffer.as_mut_ptr().cast::<std::ffi::c_void>()),
            needed,
            Some(&mut needed),
        )
    }
    .ok()?;
    let end = buffer
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..end]))
}

fn window_is_hung(hwnd: HWND) -> bool {
    // SAFETY: takes a handle and reads no caller memory.
    unsafe { IsHungAppWindow(hwnd).as_bool() }
}

fn window_at(x: f64, y: f64) -> Option<HWND> {
    let point = windows::Win32::Foundation::POINT {
        x: x.round() as i32,
        y: y.round() as i32,
    };
    // SAFETY: takes a point by value and reads no caller memory.
    unsafe {
        let under = WindowFromPoint(point);
        if under.0.is_null() {
            return None;
        }
        Some(GetAncestor(under, GA_ROOT))
    }
}

fn rect_from_win32(frame: windows::Win32::Foundation::RECT) -> Rect {
    Rect {
        x: f64::from(frame.left),
        y: f64::from(frame.top),
        width: f64::from(frame.right - frame.left),
        height: f64::from(frame.bottom - frame.top),
    }
}

fn ensure_point_is_granted(target_hwnd: HWND, x: f64, y: f64) -> Result<(), DesktopError> {
    let actual = window_at(x, y).ok_or(DesktopError::TargetGone)?;
    // SAFETY: both handles are live window handles.
    let same_root = unsafe {
        let expected_root = GetAncestor(target_hwnd, GA_ROOT);
        !expected_root.0.is_null() && GetAncestor(actual, GA_ROOT).0 == expected_root.0
    };
    if !same_root {
        return Err(DesktopError::NotActionable);
    }
    let mut pid: u32 = 0;
    // SAFETY: `actual` is a live top-level window handle.
    unsafe { GetWindowThreadProcessId(actual, Some(&mut pid)) };
    if pid == 0 {
        return Err(DesktopError::TargetGone);
    }
    integrity::ensure_allowed(pid, "the window under the click point")
}

fn hwnd_for(target: &TargetRef) -> Result<HWND, DesktopError> {
    let raw: isize = target
        .target_id
        .parse()
        .map_err(|_| DesktopError::TargetGone)?;
    if raw == 0 {
        return Err(DesktopError::TargetGone);
    }
    Ok(HWND(raw as *mut std::ffi::c_void))
}

fn role_of_checked(element: &IUIAutomationElement) -> Result<String, DesktopError> {
    // SAFETY: the element is live for the duration of the call.
    match ffi::with_retry(|| unsafe { element.CurrentControlType() }) {
        Ok(control_type) => Ok(control_type_name(control_type.0)),
        Err(error) => Err(map_error(error)),
    }
}

fn element_runtime_id(element: &IUIAutomationElement) -> Option<String> {
    // SAFETY: `GetRuntimeId` returns an owned `SAFEARRAY*` of `i32`s or error.
    let psa = unsafe { element.GetRuntimeId() }.ok()?;
    if psa.is_null() {
        return None;
    }
    // SAFETY: reading bounds and elements of a 1D `VT_I4` SAFEARRAY, then destroying it.
    unsafe {
        let mut parts = Vec::new();
        if let (Ok(lbound), Ok(ubound)) = (
            windows::Win32::System::Ole::SafeArrayGetLBound(psa, 1),
            windows::Win32::System::Ole::SafeArrayGetUBound(psa, 1),
        ) {
            if ubound >= lbound {
                for idx in lbound..=ubound {
                    let mut val = 0i32;
                    if windows::Win32::System::Ole::SafeArrayGetElement(
                        psa,
                        &idx,
                        std::ptr::from_mut(&mut val).cast(),
                    )
                    .is_ok()
                    {
                        parts.push(val.to_string());
                    }
                }
            }
        }
        let _ = windows::Win32::System::Ole::SafeArrayDestroy(psa);
        (!parts.is_empty()).then(|| parts.join("/"))
    }
}

fn element_label(element: &IUIAutomationElement) -> Option<String> {
    let name = unsafe { element.CurrentName() }.ok()?;
    let text = name.to_string();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_NAME_CHARS).collect())
}

fn is_password(element: &IUIAutomationElement) -> Result<bool, DesktopError> {
    unsafe { element.CurrentIsPassword() }
        .map(|value| value.as_bool())
        .map_err(map_error)
}

fn is_password_with_retry(element: &IUIAutomationElement) -> Result<bool, DesktopError> {
    ffi::with_retry(|| unsafe { element.CurrentIsPassword() })
        .map(|value| value.as_bool())
        .map_err(map_error)
}

fn element_bool(
    element: &IUIAutomationElement,
    read: impl Fn(&IUIAutomationElement) -> windows::core::Result<windows::core::BOOL>,
) -> bool {
    read(element).map(|value| value.as_bool()).unwrap_or(false)
}

fn element_bounds(element: &IUIAutomationElement) -> Option<Rect> {
    let rect = unsafe { element.CurrentBoundingRectangle() }.ok()?;
    let width = f64::from(rect.right - rect.left);
    let height = f64::from(rect.bottom - rect.top);
    if width < 1.0 || height < 1.0 {
        return None;
    }
    Some(Rect {
        x: f64::from(rect.left),
        y: f64::from(rect.top),
        width,
        height,
    })
}

fn has_settable_value(element: &IUIAutomationElement) -> bool {
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
    {
        let read_only = unsafe { pattern.CurrentIsReadOnly() }
            .map(|value| value.as_bool())
            .unwrap_or(true);
        if !read_only {
            return true;
        }
    }
    if let Ok(range) = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
    } {
        let read_only = unsafe { range.CurrentIsReadOnly() }
            .map(|value| value.as_bool())
            .unwrap_or(true);
        if !read_only {
            return true;
        }
    }
    false
}

fn available_actions(
    element: &IUIAutomationElement,
    has_value: bool,
    has_bounds: bool,
    allow_hold: bool,
) -> Vec<ActionKind> {
    let can_invoke = unsafe {
        element
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .is_ok()
    };
    let can_toggle = unsafe {
        element
            .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            .is_ok()
    };
    let can_legacy = unsafe {
        element
            .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
            .is_ok()
    };
    let can_select = unsafe {
        element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .is_ok()
    };
    let can_scroll = unsafe {
        element
            .GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
            .is_ok()
            || element
                .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                .is_ok()
    };
    action_set(
        can_invoke, can_toggle, can_legacy, has_value, can_select, can_scroll, has_bounds,
        allow_hold,
    )
}

fn map_error(error: windows::core::Error) -> DesktopError {
    map_hresult_failure(error.code().0, || ffi::describe(&error))
}
