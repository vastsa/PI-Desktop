//! The Windows computer-use backend: window enumeration over Win32, tree
//! inspection over UI Automation, and actions dispatched through the element's
//! own patterns.
//!
//! The design follows what every maintained Windows desktop agent converges on,
//! with two deliberate departures:
//!
//! * **Patterns first, physical input only where no pattern exists.** A left
//!   click tries `InvokePattern`, then the legacy `DoDefaultAction`, and falls
//!   back to a real click at the element's clickable point when the provider has
//!   neither — custom-drawn controls and many modern toolkits expose no invoke
//!   pattern at all. `RightClick`, `DoubleClick`, and key chords have no pattern
//!   equivalent in Windows, so they are real input by definition. Every dispatch
//!   says which of the two happened (`Dispatched`), so nothing is silently
//!   physical.
//! * **A target we cannot drive is a target we name.** Five out of five surveyed
//!   implementations either ignore elevated windows or notice them only when
//!   input silently stops working. Here the integrity comparison runs during
//!   enumeration and again on every action, and a point is re-resolved to its
//!   window before any real input, so the model is told a window is out of reach
//!   instead of pressing a button that never moves.
//!
//! Windows has no accessibility permission to request, so
//! `request_permission` keeps the trait's `Unsupported` answer and the settings
//! row shows the platform as supported without a permission button.

mod actions;
pub(crate) use dpi::declare_process_awareness;
mod dpi;
mod ffi;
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
    IUIAutomationLegacyIAccessiblePattern, IUIAutomationScrollItemPattern,
    IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern, IUIAutomationTreeWalker,
    IUIAutomationValuePattern, UIA_InvokePatternId, UIA_LegacyIAccessiblePatternId,
    UIA_ScrollItemPatternId, UIA_ScrollPatternId, UIA_SelectionItemPatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, IsHungAppWindow, IsWindow,
    IsWindowVisible, WindowFromPoint, GA_ROOT,
};

use super::backend::{
    Desktop, DesktopError, Dispatch, Dispatched, Measured, RawInspection, RawTarget, TargetRef,
};
use super::uid::{identity_digest, make_uid, parse_uid};
use super::{Action, ActionKind, Capabilities, Fidelity, Node, PermissionState, Rect, MAX_NODES};

/// How deep one walk descends. A desktop application nests panes deeply, but a
/// path longer than this is a document tree that the node budget stops anyway;
/// the cap keeps a pathological provider from recursing without bound.
const MAX_DEPTH: usize = 32;
/// How many elements one action resolution re-walks before giving up.
///
/// This matches the inspection budget: a `uid` may name any node a walk emits,
/// and the walk stops at `MAX_NODES`, so a tighter bound here would advertise
/// nodes that the same backend then refuses to resolve.
const MAX_RESOLVE_STEPS: usize = MAX_NODES;
/// The window's own name is read separately from its tree; a name longer than
/// this is a hostile window padding a model context.
const MAX_NAME_CHARS: usize = 200;

/// Whether a caller-supplied `uid` path can have come from a walk within the
/// node budget.
///
/// Indices are accumulated in `u128` so a path near `usize::MAX` cannot wrap
/// into a passing sum; the strict comparison keeps this arithmetic check and
/// the per-sibling budget in `resolve` in agreement (a path that costs the
/// whole budget cannot have been walked).
fn path_within_walk_budget(path: &[usize]) -> bool {
    if path.len() > MAX_DEPTH {
        return false;
    }
    let total: u128 = path.iter().map(|index| *index as u128).sum();
    total < MAX_RESOLVE_STEPS as u128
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

    /// The element for one bound window, or the reason it cannot be opened.
    fn window_element(&self, target: &TargetRef) -> Result<IUIAutomationElement, DesktopError> {
        let automation = self.automation()?;
        let hwnd = hwnd_for(target)?;
        // Re-reading the process id is what turns a recycled handle into a
        // refusal: Windows reuses handles, so the same number can belong to a
        // different application by the time an action arrives.
        let mut pid: u32 = 0;
        // SAFETY: the handle was validated by the caller's grant and the out
        // pointer is sized; a destroyed window leaves pid at zero.
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 || pid as i32 != target.pid {
            return Err(DesktopError::TargetGone);
        }
        // SAFETY: `hwnd` names a live window and the automation object lives
        // for the duration of this call.
        let element = unsafe { automation.ElementFromHandle(hwnd) }.map_err(map_error)?;
        Ok(element)
    }

    /// Walk one window's control view into the node list policy will serve.
    ///
    /// The traversal uses the control-view walker rather than the raw view: the
    /// raw view includes every implementation detail a provider exposes
    /// (paragraphs, runs, text spans), which is both enormous and useless to a
    /// model that is choosing what to click.
    fn walk(
        &self,
        walker: &IUIAutomationTreeWalker,
        root: &IUIAutomationElement,
        path: &mut Vec<usize>,
        parent: Option<usize>,
        nodes: &mut Vec<Node>,
        max_nodes: usize,
    ) -> bool {
        if nodes.len() >= max_nodes {
            return true;
        }
        let role = role_of(root);
        let label = element_label(root);
        // A password field is described by its presence, never by its value:
        // the value is the thing the refusal exists to protect.
        let password = is_password(root).ok();
        let enabled = element_bool(root, |element| unsafe { element.CurrentIsEnabled() });
        let focused = element_bool(root, |element| unsafe { element.CurrentHasKeyboardFocus() });
        let bounds = element_bounds(root);
        let has_value = password != Some(true) && has_settable_value(root);
        let actions = available_actions(
            root,
            has_value,
            bounds.is_some(),
            enabled && password == Some(false),
        );
        let index = nodes.len();
        nodes.push(Node {
            uid: make_uid(path, &role, label.as_deref()),
            role,
            label,
            has_value,
            enabled,
            focused,
            bounds,
            parent,
            actions,
        });
        if path.len() >= MAX_DEPTH {
            return false;
        }
        // SAFETY: the walker and element are live for this call; a provider
        // that refuses to enumerate children simply ends this branch.
        let children = unsafe { walker.GetFirstChildElement(root) };
        let Ok(mut child) = children else {
            return false;
        };
        let mut child_index = 0usize;
        loop {
            path.push(child_index);
            let truncated = self.walk(walker, &child, path, Some(index), nodes, max_nodes);
            path.pop();
            if truncated {
                return true;
            }
            child_index += 1;
            // SAFETY: the previous sibling was produced by this walker.
            match unsafe { walker.GetNextSiblingElement(&child) } {
                Ok(next) => child = next,
                Err(_) => break,
            }
        }
        false
    }

    /// Re-walk `uid` from the window and confirm the element there is still the
    /// one the caller saw.
    fn resolve(
        &self,
        walker: &IUIAutomationTreeWalker,
        window: &IUIAutomationElement,
        uid: &str,
    ) -> Result<IUIAutomationElement, DesktopError> {
        let (path, digest) = parse_uid(uid).ok_or(DesktopError::ElementNotFound)?;
        // The bound is on the *work*, not on the number of entries: a path of
        // entries each naming a high sibling costs one COM call per preceding
        // sibling, every one of them able to wait for a transaction timeout and
        // to sleep under a retry. A legitimate tree never needs more than
        // `MAX_DEPTH` descents, and the sum bound below is exactly the number of
        // nodes one walk can visit, so every `uid` inspection emits resolves.
        //
        // The arithmetic must not overflow: a `uid` is caller-supplied and can
        // hold indices near `usize::MAX`, whose plain sum wraps in a release
        // build and would then pass the check it was meant to fail. Everything is
        // accumulated in `u128`, which cannot wrap for any input.
        if !path_within_walk_budget(&path) {
            return Err(DesktopError::ElementNotFound);
        }
        let mut current = window.clone();
        // The budget is also spent *during* the walk, so a path that passes the
        // arithmetic check can never do more sibling steps than it promised even
        // if the traversal logic later changes.
        let mut remaining = MAX_RESOLVE_STEPS;
        for index in path {
            // A descendant that cannot be read is either absent or momentarily
            // refused; retrying a busy provider is what keeps a healthy window
            // from being reported as "element not found".
            let mut child = ffi::with_retry(|| unsafe { walker.GetFirstChildElement(&current) })
                .map_err(map_error)?;
            for _ in 0..index {
                remaining = remaining.saturating_sub(1);
                if remaining == 0 {
                    return Err(DesktopError::ElementNotFound);
                }
                child = ffi::with_retry(|| unsafe { walker.GetNextSiblingElement(&child) })
                    .map_err(map_error)?;
            }
            current = child;
        }
        // The path still exists, but what sits there now may be something else:
        // the digest is the only thing that distinguishes "the same button,
        // still there" from "the list scrolled and a delete button took its
        // place".
        let role = role_of(&current);
        if identity_digest(&role, element_label(&current).as_deref()) != digest {
            return Err(DesktopError::ElementNotFound);
        }
        Ok(current)
    }
}

impl Desktop for WindowsDesktop {
    fn capabilities(&self) -> Capabilities {
        // Windows has no per-application accessibility grant. UI Automation is
        // available to any desktop process, so the answer is `granted` when the
        // automation object came up and `unsupported` when it did not — the
        // latter is the only case the settings page should call unsupported.
        let available = ffi::automation().is_some();
        Capabilities {
            platform: "win32".into(),
            backend: if available {
                "windows-uia".into()
            } else {
                "unsupported".into()
            },
            // Pattern-driven input cannot drive a custom-drawn canvas, and this
            // backend never moves the pointer, so it declares what it is.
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
            // Capture is Chromium's in main and works without any grant here.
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
                    // The handle is the identity Windows itself uses, and it is
                    // re-validated against the process id on every use.
                    target_id: window.handle().to_string(),
                    pid: window.pid as i32,
                    // Kept for the shared identity convention: the low word of
                    // the handle plus the process id is as close to a stable
                    // window number as Win32 offers.
                    window: u64::from(window.pid) << 16 | u64::from(window.hwnd.0 as u32 & 0xffff),
                    app_key,
                },
                app_name,
                title: window.title,
                bounds: rect,
                elevated: elevated_refusal(integrity::verdict(window.pid)),
            });
        }
        Ok(targets)
    }

    fn measure(&self, target: &TargetRef) -> Result<Measured, DesktopError> {
        let hwnd = hwnd_for(target)?;
        // SAFETY: the handle was validated just above; a destroyed window
        // answers false rather than touching freed state.
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() || !unsafe { IsWindowVisible(hwnd) }.as_bool()
        {
            return Err(DesktopError::TargetGone);
        }
        // The same visible frame enumeration reported, so a re-measure of a
        // window that did not move produces the same rectangle the grant holds.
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
        let window = self.window_element(target)?;
        let automation = self.automation()?;
        // SAFETY: both objects are live; a provider that offers no walker is
        // reported as an unreadable tree rather than an empty one.
        let walker = unsafe { automation.ControlViewWalker() }.map_err(map_error)?;
        let mut nodes = Vec::new();
        let mut path = Vec::new();
        let truncated = self.walk(&walker, &window, &mut path, None, &mut nodes, max_nodes);
        Ok(RawInspection {
            nodes,
            truncated,
            fidelity: Fidelity::Partial,
        })
    }

    fn secure_input_active(&self) -> bool {
        // The macOS backend answers this by asking whether a secure *input*
        // state is up (a password field holding the keyboard). Windows has no
        // equivalent flag, so the question is answered the way the platform does
        // express it: the secure *desktop* — the screen UAC and the lock screen
        // run on — takes the input desktop away from this process, and input
        // sent while it is up cannot reach the target.
        //
        // Answering `true` unconditionally (the trait's default for "cannot
        // tell") would be safe but would refuse every inspection and every action
        // for the whole session, because policy checks this on both paths. The
        // narrower protection against typing into a credential field is enforced
        // where it can be seen: `is_password` withholds `SetValue` from such a
        // node, and `PressKeys` refuses when the focused element is one.
        secure_desktop_active()
    }

    fn perform(
        &self,
        target: &TargetRef,
        uid: Option<&str>,
        action: &Action,
    ) -> Result<Dispatch, DesktopError> {
        let kind = action.kind.ok_or(DesktopError::NotActionable)?;
        // An action into a higher-integrity window is refused before anything
        // else is attempted — including opening the element — because UIPI would
        // drop the input silently and `SendInput` would still report it sent. The
        // check has to come first so the reason is the integrity gap rather than
        // whatever generic error the blocked call happened to produce.
        match integrity::verdict(target.pid as u32) {
            integrity::Verdict::Blocked(_, _) => return Err(DesktopError::Elevated),
            // The level could not be read. Pending an answer is not the same as
            // "safe": UIPI drops input to a higher target without telling us, so
            // an unverified target is refused rather than guessed at.
            integrity::Verdict::Unknown => {
                return Err(DesktopError::Failed(
                    "the target's integrity level could not be read".into(),
                ))
            }
            integrity::Verdict::Allowed => {}
        }
        let window = self.window_element(target)?;
        // A window whose UI thread has stopped pumping makes every later call pay
        // the full connection timeout, and an action re-walks its path to resolve
        // the element; refuse now instead of after a minute of waiting.
        if window_is_hung(hwnd_for(target)?) {
            return Err(DesktopError::Timeout);
        }
        // A key chord targets the granted window as a whole, so it needs no
        // element; it is delivered as real input because Windows publishes no
        // pattern that presses a key.
        if kind == ActionKind::PressKeys {
            let keys = action.keys.as_deref().ok_or(DesktopError::NotActionable)?;
            focus_window(&window)?;
            // The chord goes to the foreground window, so focusing has to have
            // worked; otherwise it would be typed into whatever was in front.
            if !foreground_is(hwnd_for(target)?) {
                return Err(DesktopError::NotActionable);
            }
            if let Some(pid) = foreground_process_id() {
                match integrity::verdict(pid) {
                    integrity::Verdict::Blocked(_, _) => return Err(DesktopError::Elevated),
                    integrity::Verdict::Unknown => {
                        return Err(DesktopError::Failed(
                            "the integrity level of the foreground window could not be read".into(),
                        ))
                    }
                    integrity::Verdict::Allowed => {}
                }
            }

            // A key chord is typing, and typing into a password field is the
            // input this capability never synthesises. Windows has no
            // secure-input flag to consult, so the focused element is asked.
            let automation = self.automation()?;
            // SAFETY: the automation object is live for this call; the focused
            // element it returns is a COM interface, not a borrowed pointer.
            let focused = unsafe { automation.GetFocusedElement() }.map_err(map_error)?;
            if is_password(&focused)? {
                return Err(DesktopError::NotActionable);
            }
            input::press_chords(keys).map_err(DesktopError::Failed)?;
            return Ok(Dispatch::Complete(Dispatched::PhysicalInput));
        }
        let uid = uid.ok_or(DesktopError::ElementNotFound)?;
        let automation = self.automation()?;
        // SAFETY: both objects are live for the duration of this call.
        let walker = unsafe { automation.ControlViewWalker() }.map_err(map_error)?;
        let element = self.resolve(&walker, &window, uid)?;
        match kind {
            // A left click prefers the control's own interface, and falls back to
            // a real click when the provider has none: custom-drawn controls and
            // many modern toolkits expose no invoke pattern at all, and a click
            // that silently does nothing is worse than one that moves the pointer.
            ActionKind::Click => match actions::invoke(&element) {
                Ok(dispatched) => Ok(dispatched),
                Err(DesktopError::NotActionable) => click_for_real(&element, &window, 1),
                Err(other) => Err(other),
            },
            // No pattern expresses "secondary click" or "two clicks": both are
            // pointer concepts, so they go straight to real input.
            ActionKind::DoubleClick => click_for_real(&element, &window, 2),
            ActionKind::LongPress => {
                let enabled = element_bool(&element, |node| unsafe { node.CurrentIsEnabled() });
                if !enabled || is_password(&element)? {
                    return Err(DesktopError::NotActionable);
                }
                let (left, top) = focus_and_locate(&element, &window)?;
                let bounds = element_bounds(&element).ok_or(DesktopError::NotActionable)?;
                if !bounds.contains(left - bounds.x, top - bounds.y) {
                    return Err(DesktopError::NotActionable);
                }
                ensure_point_is_granted(&window, left, top)?;
                return input::long_press(hwnd_for(target)?, left, top).map(Dispatch::Holding);
            }
            ActionKind::RightClick => {
                let (x, y) = focus_and_locate(&element, &window)?;
                ensure_point_is_granted(&window, x, y)?;
                input::move_pointer(x, y).map_err(DesktopError::Failed)?;
                input::click(input::Button::Right, 1).map_err(DesktopError::Failed)?;
                Ok(Dispatched::PhysicalInput)
            }
            ActionKind::SetValue => {
                let text = action.text.as_deref().ok_or(DesktopError::NotActionable)?;
                // The advertised action set withholds SetValue from a password
                // field: a uid alone must not turn the refused request into a
                // delivered one.
                if is_password(&element)? {
                    return Err(DesktopError::NotActionable);
                }
                actions::set_value(&element, text)
            }
            ActionKind::Select => actions::select(&element),
            ActionKind::Scroll => {
                let scroll = action.scroll.ok_or(DesktopError::NotActionable)?;
                // The scroll pattern is the only way to scroll a control without
                // moving the pointer, but browsers and custom-drawn surfaces
                // publish none, so a wheel notch is the fallback — and the only
                // path that honours the magnitude of the request.
                match actions::scroll(&element, scroll.dy) {
                    Ok(dispatched) => Ok(dispatched),
                    Err(DesktopError::NotActionable) => {
                        let (x, y) = focus_and_locate(&element, &window)?;
                        ensure_point_is_granted(&window, x, y)?;
                        input::move_pointer(x, y).map_err(DesktopError::Failed)?;
                        input::scroll_wheel(scroll.dy).map_err(DesktopError::Failed)?;
                        Ok(Dispatched::PhysicalInput)
                    }
                    Err(other) => Err(other),
                }
            }
            ActionKind::PressKeys => unreachable!("handled above"),
        }
        .map(Dispatch::Complete)
    }
}

/// The process that spawned this one, for the unconditional self-target refusal.
///
/// host-core draws no windows; the windows that must never be driven belong to
/// the Electron process that launched this sidecar, so its pid has to be part of
/// the answer `Desktop::self_pids` gives.
pub(super) fn parent_process_id() -> Option<u32> {
    ffi::parent_process_id()
}

/// Bring a window forward, and fail when the interface refuses.
///
/// Real input is delivered to whatever is in front, so a click or a key chord
/// must make its own window active first; otherwise the event lands in a
/// different application. `SetFocus` can also fail silently — a window on another
/// virtual desktop, a hung UI thread, or `WS_EX_NOACTIVATE` — which is why the
/// caller verifies the foreground window afterwards rather than trusting this.
fn focus_window(window: &IUIAutomationElement) -> Result<(), DesktopError> {
    // SAFETY: the element is live for this call, and setting focus is the
    // accessibility interface's own request, not a synthetic click.
    unsafe {
        window.SetFocus().map_err(map_error)?;
    }
    Ok(())
}

/// Whether the foreground window is the granted target's window.
///
/// A key chord and a real click are delivered to the foreground window, not to
/// the window the caller named. If focusing did not take, the input would land
/// somewhere the grant does not cover — possibly a window that silently discards
/// it — so the caller is refused instead.
fn foreground_is(hwnd: HWND) -> bool {
    // SAFETY: both calls take handles and read no caller memory.
    unsafe {
        let foreground = GetForegroundWindow();
        if foreground.0.is_null() {
            return false;
        }
        GetAncestor(foreground, GA_ROOT).0 == GetAncestor(hwnd, GA_ROOT).0
    }
}

/// The pid of the process that owns the foreground window.
fn foreground_process_id() -> Option<u32> {
    // SAFETY: both calls take handles and read no caller memory.
    unsafe {
        let foreground = GetForegroundWindow();
        if foreground.0.is_null() {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(foreground, Some(&mut pid));
        (pid != 0).then_some(pid)
    }
}

/// Whether a secure desktop currently holds the input.
///
/// `OpenInputDesktop` fails with `ERROR_ACCESS_DENIED` when another desktop holds
/// the input, and a desktop whose name is not `default` is not the one this
/// process draws on. Both mean the same thing here: input would not reach a
/// granted window, so the capability refuses until the user dismisses the prompt
/// or unlocks.
fn secure_desktop_active() -> bool {
    // SAFETY: the call returns an owned handle that is closed below.
    let desktop = unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) };
    let Ok(desktop) = desktop else {
        return true;
    };
    let active = input_desktop_name(desktop)
        .map(|name| !name.eq_ignore_ascii_case("default"))
        .unwrap_or(true);
    // SAFETY: the handle came from `OpenInputDesktop` and is not used again.
    unsafe {
        let _ = CloseDesktop(desktop);
    }
    active
}

/// The name of an input desktop, or `None` when it cannot be read.
fn input_desktop_name(desktop: HDESK) -> Option<String> {
    // The call reports the required byte length on a zero-length query.
    let mut needed: u32 = 0;
    // SAFETY: a null buffer with zero length asks only for the size.
    unsafe {
        let _ = GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, None, 0, Some(&mut needed));
    }
    if needed == 0 {
        return None;
    }
    let mut buffer = vec![0u16; (needed as usize).div_ceil(2)];
    // SAFETY: the buffer is at least `needed` bytes and outlives the call.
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

/// Whether a window's UI thread has stopped pumping messages.
///
/// A hung window makes every UIA call pay its full connection timeout, and an
/// action re-walks the element path first, so the cost compounds. Asking costs
/// one cheap call and turns a minute of waiting into an immediate refusal.
fn window_is_hung(hwnd: HWND) -> bool {
    // SAFETY: the call takes a handle and reads no caller memory.
    unsafe { IsHungAppWindow(hwnd).as_bool() }
}

/// The top-level window under a screen point, or `None` when nothing is there.
///
/// Physical input is aimed at a point, but the grant is about a window. Between
/// the inspection that produced the point and the click that uses it, the target
/// can move, be covered by a modal, or be replaced — so the point is resolved at
/// send time and compared with the window the grant is bound to.
fn window_at(x: f64, y: f64) -> Option<HWND> {
    let point = windows::Win32::Foundation::POINT {
        x: x.round() as i32,
        y: y.round() as i32,
    };
    // SAFETY: the call takes a point by value and reads no caller memory.
    unsafe {
        let under = WindowFromPoint(point);
        if under.0.is_null() {
            return None;
        }
        Some(GetAncestor(under, GA_ROOT))
    }
}

/// The window handle behind an accessibility element.
///
/// Only the window element itself carries one; a child control reports a null
/// handle, which is why the caller falls back to the foreground comparison.
fn element_window(element: &IUIAutomationElement) -> Option<HWND> {
    // SAFETY: the element is live for this call and the handle is returned by value.
    let hwnd = unsafe { element.CurrentNativeWindowHandle() }.ok()?;
    (!hwnd.0.is_null()).then_some(hwnd)
}

/// Refuse a point that does not belong to the granted window, or that lands in a
/// process whose integrity level would drop the input anyway.
fn ensure_point_is_granted(
    window: &IUIAutomationElement,
    x: f64,
    y: f64,
) -> Result<(), DesktopError> {
    let actual = window_at(x, y).ok_or(DesktopError::TargetGone)?;
    if !foreground_is_window(window, actual) {
        return Err(DesktopError::NotActionable);
    }
    let mut pid: u32 = 0;
    // SAFETY: `actual` is a live top-level window handle.
    unsafe { GetWindowThreadProcessId(actual, Some(&mut pid)) };
    if pid != 0 {
        match integrity::verdict(pid) {
            integrity::Verdict::Blocked(_, _) => return Err(DesktopError::Elevated),
            integrity::Verdict::Unknown => {
                return Err(DesktopError::Failed(
                    "the integrity level of the window under the click point could not be read"
                        .into(),
                ))
            }
            integrity::Verdict::Allowed => {}
        }
    }
    Ok(())
}

/// Whether a point's window is the same window the element belongs to.
///
/// An element that reports no native handle is compared through the top-level
/// ancestor of the point instead: the granted window is the scope, so a point
/// inside a child control of that window is still the same window.
fn foreground_is_window(window: &IUIAutomationElement, actual: HWND) -> bool {
    match element_window(window) {
        Some(expected) => {
            // SAFETY: both handles were produced by the calls above.
            unsafe { GetAncestor(actual, GA_ROOT).0 == GetAncestor(expected, GA_ROOT).0 }
        }
        // No handle published: fall back to the foreground check, which is the
        // same top-level comparison the key-chord path uses.
        None => {
            // SAFETY: the call takes a handle and reads no caller memory.
            unsafe {
                let foreground = GetForegroundWindow();
                !foreground.0.is_null()
                    && GetAncestor(foreground, GA_ROOT).0 == GetAncestor(actual, GA_ROOT).0
            }
        }
    }
}

/// Make the granted window active and report where inside the element a click
/// should land.
fn focus_and_locate(
    element: &IUIAutomationElement,
    window: &IUIAutomationElement,
) -> Result<(f64, f64), DesktopError> {
    focus_window(window)?;
    let mut point = windows::Win32::Foundation::POINT::default();
    // SAFETY: the out pointer is sized and the element is live.
    let reported = unsafe { element.GetClickablePoint(&mut point) }
        .ok()
        .filter(|ok| ok.as_bool())
        .map(|_| point);
    input::clickable_point(reported, element_bounds(element)).ok_or(DesktopError::NotActionable)
}

/// Click an element for real, after trying the control's own interface.
fn click_for_real(
    element: &IUIAutomationElement,
    window: &IUIAutomationElement,
    clicks: usize,
) -> Result<Dispatched, DesktopError> {
    let (x, y) = focus_and_locate(element, window)?;
    ensure_point_is_granted(window, x, y)?;
    input::move_pointer(x, y).map_err(DesktopError::Failed)?;
    input::click(input::Button::Left, clicks).map_err(DesktopError::Failed)?;
    Ok(Dispatched::PhysicalInput)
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

fn role_of(element: &IUIAutomationElement) -> String {
    // SAFETY: the element is live for the duration of the call.
    match unsafe { element.CurrentControlType() } {
        Ok(control_type) => control_type_name(control_type.0),
        Err(_) => "unknown".into(),
    }
}

/// The UIA control type as a stable, model-friendly word.
///
/// A fixed table rather than `CurrentLocalizedControlType`: the localized name
/// changes with the system language, and a model that is told "Knopf" in German
/// and "Button" in English cannot learn one consistent vocabulary.
fn control_type_name(id: i32) -> String {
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

fn element_label(element: &IUIAutomationElement) -> Option<String> {
    // SAFETY: the element is live for the duration of the call.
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

fn element_bool(
    element: &IUIAutomationElement,
    read: impl Fn(&IUIAutomationElement) -> windows::core::Result<windows::core::BOOL>,
) -> bool {
    read(element).map(|value| value.as_bool()).unwrap_or(false)
}

fn element_bounds(element: &IUIAutomationElement) -> Option<Rect> {
    // SAFETY: the element is live for the duration of the call.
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

/// Whether this element offers a writable value.
fn has_settable_value(element: &IUIAutomationElement) -> bool {
    // SAFETY: the element is live for the duration of the call.
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
    {
        // SAFETY: the pattern belongs to the live element.
        let read_only = unsafe { pattern.CurrentIsReadOnly() }
            .map(|value| value.as_bool())
            .unwrap_or(true);
        return !read_only;
    }
    false
}

/// The actions this element can actually perform.
///
/// Only patterns that are really present are advertised: a model that is told a
/// pane is clickable, and then refused, spends a step learning nothing.
fn available_actions(
    element: &IUIAutomationElement,
    has_value: bool,
    has_bounds: bool,
    allow_hold: bool,
) -> Vec<ActionKind> {
    // SAFETY: the element is live for the duration of the call.
    let can_invoke = unsafe {
        element
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .is_ok()
    };
    let can_legacy = unsafe {
        element
            .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
            .is_ok()
    };
    // SAFETY: as above.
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
        can_invoke, can_legacy, has_value, can_select, can_scroll, has_bounds, allow_hold,
    )
}

/// The advertised action set, split from the element so the policy is testable.
fn action_set(
    can_invoke: bool,
    can_legacy: bool,
    has_value: bool,
    can_select: bool,
    can_scroll: bool,
    has_bounds: bool,
    allow_hold: bool,
) -> Vec<ActionKind> {
    let mut actions = Vec::new();
    if can_invoke || can_legacy || has_bounds {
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
fn elevated_refusal(verdict: integrity::Verdict) -> bool {
    !matches!(verdict, integrity::Verdict::Allowed)
}

/// The application identity the denylist and the self-target check match.
///
/// Windows names an application by its executable (`Notepad.exe`,
/// `1Password.exe`), which is also how the built-in denylist entries are
/// spelled. The window class is kept only as a fallback for a process whose
/// image name could not be read — an elevated or protected process, which the
/// elevation refusal already covers.
fn target_identity(exe_name: Option<&str>, class_name: &str) -> (String, String) {
    let name = exe_name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(class_name);
    (name.to_ascii_lowercase(), name.to_string())
}

/// Map a UI Automation failure onto the contract's refusals.
///
/// The distinction that matters is timeout versus everything else: a provider
/// that did not answer must not read as "that element is gone", because the
/// caller would then re-inspect a window that is still perfectly fine.
/// Map a UI Automation failure onto the contract's refusals.
///
/// The distinction that matters is what the caller should do next: a provider
/// that did not answer is a timeout, an element that went away is "not found",
/// and everything else is a failure worth reporting verbatim. Collapsing these
/// makes a momentarily busy window indistinguishable from a deleted button.
fn map_error(error: windows::core::Error) -> DesktopError {
    match ffi::classify(&error) {
        ffi::Failure::Timeout => DesktopError::Timeout,
        ffi::Failure::Gone => DesktopError::ElementNotFound,
        ffi::Failure::Busy | ffi::Failure::Other => DesktopError::Failed(ffi::describe(&error)),
    }
}
