//! Backend tests that need the real desktop.
//!
//! They are kept apart from the pure unit tests because they depend on what the
//! session actually shows: window enumeration, a readable tree, and — for the
//! physical-input cases — a window that is neither elevated nor gone. The
//! dispatch test that has no such dependency lives here too, sorted by what it
//! touches rather than by size.

use super::*;
use crate::computer::uid::parse_uid;
use crate::computer::windows_core::{path_within_walk_budget, MAX_RESOLVE_STEPS};
use std::sync::{Mutex, MutexGuard};

/// Serialises the tests in this file.
///
/// They enumerate the real desktop, focus real windows and send real input. The
/// harness runs tests in parallel by default, and two of them doing that at once
/// makes the foreground window move under the other one — which shows up as an
/// unrelated failure ("no window could be read") in whichever test loses the
/// race. One lock makes the file's timing predictable without serialising the
/// rest of the suite.
static DESKTOP: Mutex<()> = Mutex::new(());

pub(super) fn desktop_lock() -> MutexGuard<'static, ()> {
    // A panicking test must not poison the others, so a poisoned lock is
    // recovered rather than propagated.
    DESKTOP
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn desktop() -> MutexGuard<'static, ()> {
    desktop_lock()
}

#[cfg(test)]
mod live {
    use super::*;

    #[test]
    fn control_types_map_to_stable_words() {
        assert_eq!(control_type_name(50000), "button");
        assert_eq!(control_type_name(50004), "edit");
        assert_eq!(control_type_name(50033), "pane");
        // An unknown id keeps its number instead of disappearing, so a new
        // control type is visible rather than silent.
        assert_eq!(control_type_name(59999), "control-59999");
    }

    #[test]
    fn a_uid_path_longer_than_the_walk_allows_is_refused() {
        // The bound exists to stop a hostile uid from asking for a million
        // descents; it is checked before any COM call is made.
        let deep = (0..MAX_DEPTH + 1)
            .map(|index| index.to_string())
            .collect::<Vec<_>>()
            .join(".");
        let uid = format!("{deep}#ff");
        let (path, _) = parse_uid(&uid).expect("parse");
        assert!(path.len() > MAX_DEPTH);
        assert!(!path_within_walk_budget(&path));
    }

    #[test]
    fn every_uid_the_walk_budget_can_emit_stays_resolvable() {
        // The inspection budget is the resolve budget: the sibling named last
        // within `MAX_NODES` must still pass the arithmetic check.
        assert!(path_within_walk_budget(&[MAX_RESOLVE_STEPS - 1]));
        assert!(!path_within_walk_budget(&[MAX_RESOLVE_STEPS]));
        // A path near `usize::MAX` must fail on the u128 total, not wrap.
        assert!(!path_within_walk_budget(&[usize::MAX, usize::MAX]));
    }

    #[test]
    fn a_vanished_element_is_gone_and_a_busy_provider_is_retried() {
        use super::super::ffi::{classify_code, Failure};
        // UIAutomationCoreApi.h: UIA_E_ELEMENTNOTAVAILABLE = 0x80040201.
        assert_eq!(classify_code(0x8004_0201_u32 as i32), Failure::Gone);
        // RPC_E_CALL_REJECTED and RPC_E_SERVERCALL_RETRYLATER: "try later".
        assert_eq!(classify_code(0x8001_0001_u32 as i32), Failure::Busy);
        assert_eq!(classify_code(0x8001_010A_u32 as i32), Failure::Busy);
        // RPC_E_SERVER_DIED is gone, not retryable.
        assert_eq!(classify_code(0x8001_0007_u32 as i32), Failure::Gone);
        // RPC_E_INVALID_PARAMETER is permanent and must not be retried.
        assert_eq!(classify_code(0x8001_0010_u32 as i32), Failure::Other);
        // A timeout keeps its own class.
        assert_eq!(classify_code(0x8013_1505_u32 as i32), Failure::Timeout);
    }

    #[test]
    fn a_patternless_element_with_bounds_advertises_the_physical_fallbacks() {
        let actions = action_set(false, false, false, false, false, false, true, true);
        assert!(actions.contains(&ActionKind::Click));
        assert!(actions.contains(&ActionKind::RightClick));
        assert!(actions.contains(&ActionKind::DoubleClick));
        assert!(actions.contains(&ActionKind::LongPress));
        // Without bounds there is nothing to point at, so nothing is promised.
        assert!(action_set(false, false, false, false, false, false, false, true).is_empty());
        assert!(
            !action_set(false, false, false, false, false, false, true, false)
                .contains(&ActionKind::LongPress)
        );
        // A pattern keeps Click even where the element reports no rectangle.
        let patterned = action_set(true, false, false, false, false, false, false, true);
        assert_eq!(patterned, vec![ActionKind::Click]);
        let toggled = action_set(false, true, false, false, false, false, false, false);
        assert_eq!(toggled, vec![ActionKind::Click]);
    }

    #[test]
    fn the_application_identity_is_the_executable_name() {
        let (key, name) = target_identity(Some("Notepad.exe"), "Notepad");
        assert_eq!(key, "notepad.exe");
        assert_eq!(name, "Notepad.exe");
        // A process whose image name cannot be read falls back to its class.
        let (key, name) = target_identity(None, "Notepad");
        assert_eq!(key, "notepad");
        assert_eq!(name, "Notepad");
    }

    /// Only a level above ours, or one that cannot be read, is a refusal.
    /// A fully elevated desktop has every process at our own level, and the
    /// token's elevation flag would refuse all of them.
    #[test]
    fn only_an_unreadable_or_higher_level_is_refused_as_elevated() {
        assert!(!super::integrity::elevated_refusal(
            super::integrity::Verdict::Allowed
        ));
        assert!(super::integrity::elevated_refusal(
            super::integrity::Verdict::Blocked(0x2000, 0x3000)
        ));
        assert!(super::integrity::elevated_refusal(
            super::integrity::Verdict::Unknown
        ));
    }

    /// Our own process is the one target whose integrity level is known to
    /// equal the sender's on every desktop, so the comparison must answer
    /// "allowed" — not merely "not blocked", which is also what an unreadable
    /// level says. A comparison on the token's elevation flag, or one that
    /// treats an equal level as above, refuses this on a fully elevated
    /// desktop.
    #[test]
    fn a_process_at_our_own_level_is_allowed_rather_than_elevated() {
        let own = super::integrity::verdict(std::process::id());
        assert_eq!(
            own,
            super::integrity::Verdict::Allowed,
            "a process at our own integrity level is not above us"
        );
        assert!(!super::integrity::elevated_refusal(own));
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    /// The backend is really the Windows one, not the unsupported fallback.
    #[test]
    fn the_active_backend_is_ui_automation() {
        let _guard = desktop();
        let desktop = super::super::super::backend::active();
        let capabilities = desktop.capabilities();
        assert_eq!(capabilities.platform, "win32");
        assert_eq!(capabilities.backend, "windows-uia");
        assert!(!capabilities.accessibility.eq(&PermissionState::Unsupported));
    }

    /// A real desktop yields real windows, and every one of them carries the
    /// identity the policy layer needs.
    #[test]
    fn enumeration_returns_live_windows() {
        let _guard = desktop();
        let desktop = WindowsDesktop::new();
        let targets = desktop.list_targets().expect("enumerate");
        assert!(
            !targets.is_empty(),
            "a desktop with no visible top-level windows at all \
             (session_id={:?}, wts_connect_state={:?}, input_desktop={:?})",
            super::ffi::process_session_id(std::process::id()),
            super::ffi::session_connect_state(),
            super::active_input_desktop_name(),
        );
        let first = &targets[0];
        assert!(!first.target.target_id.is_empty());
        assert!(first.target.pid != 0);
        assert!(first.bounds.width > 0.0 && first.bounds.height > 0.0);
    }

    /// Reading a real window's tree is the whole point of the backend, so it is
    /// proved against whatever the session actually shows rather than a fake.
    #[test]
    fn inspection_reads_a_live_tree() {
        let _guard = desktop();
        let desktop = WindowsDesktop::new();
        let targets = desktop.list_targets().expect("enumerate");
        let mut read_any = false;
        for target in targets.iter().take(12) {
            if let Ok(inspection) = desktop.inspect(&target.target, 64) {
                assert!(
                    !inspection.nodes.is_empty(),
                    "empty tree for {}",
                    target.title
                );
                // The window itself is the root node, so a readable tree always
                // has a parent-less first node.
                assert_eq!(inspection.nodes[0].parent, None);
                read_any = true;
                break;
            }
        }
        assert!(read_any, "no window on this desktop could be read");
    }

    /// The window list's elevation flag is the same comparison the action
    /// path makes. On an elevated desktop ordinary windows are at our own
    /// level; a list that still calls them elevated leaves the automatic
    /// grant with nothing to bind to.
    #[test]
    fn the_window_list_agrees_with_the_action_path_about_elevation() {
        let _guard = desktop();
        let desktop = WindowsDesktop::new();
        let targets = desktop.list_targets().expect("enumerate");
        assert!(!targets.is_empty(), "a desktop with no windows at all");
        let mut checked = 0;
        for target in &targets {
            let pid = target.target.pid as u32;
            // A process that exited since the enumeration, or whose token
            // cannot be read now, says nothing about the list's comparison.
            let verdict = super::integrity::verdict(pid);
            if matches!(verdict, super::integrity::Verdict::Unknown) {
                continue;
            }
            let out_of_reach = !matches!(verdict, super::integrity::Verdict::Allowed);
            assert_eq!(
                target.elevated, out_of_reach,
                "the window list and the action path disagree about pid {pid}"
            );
            checked += 1;
        }
        assert!(
            checked > 0,
            "no window's integrity verdict could be checked"
        );
    }

    /// The list's elevation flag is the raw integrity comparison, not the
    /// token's elevation flag. The expectation here is derived from the RIDs
    /// themselves rather than from `verdict`, so a `verdict` that regressed to
    /// refusing an equal level, or to reading `TokenElevation`, cannot move
    /// both sides of the assertion together. On a fully elevated desktop every
    /// ordinary window is at our own level and must stay reachable.
    #[test]
    fn a_window_at_our_own_level_is_not_listed_as_elevated() {
        let _guard = desktop();
        let ours = super::integrity::sender().expect("own token readable");
        let desktop = WindowsDesktop::new();
        let targets = desktop.list_targets().expect("enumerate");
        assert!(!targets.is_empty(), "a desktop with no windows at all");
        let mut checked = 0;
        for target in &targets {
            let pid = target.target.pid as u32;
            // A window whose process has gone, or whose token cannot be read
            // now, says nothing about the list's comparison; the pure test in
            // `live` covers the unreadable verdict.
            let Some(level) = super::integrity::process_integrity_rid(pid) else {
                continue;
            };
            let above_us = !ours.ui_access && level > ours.rid;
            assert_eq!(
                target.elevated, above_us,
                "pid {pid} at {level:#x} against our {:#x} (ui_access {})",
                ours.rid, ours.ui_access
            );
            if pid == std::process::id() {
                assert!(!target.elevated, "our own window is listed as elevated");
            }
            checked += 1;
        }
        assert!(checked > 0, "no window's integrity level could be read");
    }
}

#[cfg(test)]
mod physical_live_tests {
    use super::*;

    /// Every action ends in a dispatch or in a refusal that names its reason.
    ///
    /// The invariant is not "elevated windows are refused" — that would be wrong
    /// whenever the agent itself runs above them, which is exactly the case on an
    /// administrator's own session. It is that a refusal is *justified*: the
    /// window is refused only when its integrity level really is above ours, so
    /// either the level differs and we refuse, or it does not and the input is
    /// dispatched. A same-level target that we refused would be a capability that
    /// looks broken; a higher-level target that we drove would report success for
    /// input UIPI silently dropped.
    #[test]
    fn a_refusal_is_justified_by_the_integrity_gap() {
        let _guard = desktop();
        let desktop = WindowsDesktop::new();
        let targets = desktop.list_targets().expect("enumerate");
        let action = Action {
            kind: Some(ActionKind::PressKeys),
            keys: Some(vec!["escape".to_string()]),
            ..Default::default()
        };
        assert!(!targets.is_empty(), "a desktop with no windows at all");
        let mut exercised = 0;
        for target in targets.iter().take(6) {
            let outcome = desktop.perform(&target.target, None, &action);
            let pid = target.target.pid as u32;
            match outcome {
                Ok(dispatched) => {
                    assert!(matches!(
                        dispatched,
                        Dispatch::Complete(Dispatched::PhysicalInput)
                    ));
                    assert_eq!(
                        super::integrity::blocks(pid),
                        None,
                        "dispatched to a window whose level is above ours"
                    );
                }
                Err(DesktopError::Elevated) => {
                    assert!(
                        super::integrity::blocks(pid).is_some(),
                        "refused as elevated without an integrity gap"
                    );
                }
                // A window that cannot be focused, has a focused password box,
                // or whose tree is unreadable is a different refusal, not
                // evidence about the integrity check.
                Err(
                    DesktopError::NotActionable
                    | DesktopError::TargetGone
                    | DesktopError::SecureInput,
                ) => continue,
                Err(DesktopError::Failed(_))
                    if super::integrity::verdict(pid) == super::integrity::Verdict::Unknown =>
                {
                    continue;
                }
                Err(other) => panic!("unexpected refusal: {other:?}"),
            }
            exercised += 1;
        }
        assert!(
            exercised > 0,
            "no window was exercised at all out of {} enumerated targets \
             (session_id={:?}, wts_connect_state={:?}, input_desktop={:?})",
            targets.len(),
            super::ffi::process_session_id(std::process::id()),
            super::ffi::session_connect_state(),
            super::active_input_desktop_name(),
        );
    }

    /// The level we read for ourselves is the one the comparison uses, and a
    /// window at the same level is not blocked.
    #[test]
    fn our_own_level_never_blocks_itself() {
        let ours = super::integrity::sender().expect("own token readable");
        assert_eq!(
            super::integrity::blocks(std::process::id()),
            None,
            "a process cannot be above itself"
        );
        assert!(ours.rid >= super::integrity::RID_LOW);
    }

    /// A real right-click on a driveable window is delivered and reported as
    /// physical input; an elevated window is refused before anything is sent.
    ///
    /// Ignored by default: it depends on the desktop actually having a window
    /// with a readable tree, which a headless or locked session does not, so it
    /// is evidence to collect on a real desktop (`cargo test -- --ignored`)
    /// rather than a gate that fails for reasons unrelated to this code.
    #[test]
    #[ignore = "needs a live desktop with at least one inspectable window"]
    fn a_right_click_either_dispatches_or_is_refused_for_elevation() {
        let _guard = desktop();
        let desktop = WindowsDesktop::new();
        let targets = desktop.list_targets().expect("enumerate");
        let mut exercised = false;
        for target in targets.iter().take(8) {
            let inspection = match desktop.inspect(&target.target, 64) {
                Ok(inspection) => inspection,
                Err(_) => continue,
            };
            let Some(node) = inspection
                .nodes
                .iter()
                .find(|node| node.bounds.is_some() && node.uid.len() < 128)
            else {
                continue;
            };
            let action = Action {
                kind: Some(ActionKind::RightClick),
                uid: Some(node.uid.clone()),
                ..Default::default()
            };
            match desktop.perform(&target.target, Some(&node.uid), &action) {
                Ok(dispatched) => {
                    assert!(matches!(
                        dispatched,
                        Dispatch::Complete(Dispatched::PhysicalInput)
                    ));
                    exercised = true;
                    break;
                }
                Err(DesktopError::Elevated) => {
                    assert!(target.elevated, "a non-elevated window refused as elevated");
                    exercised = true;
                    continue;
                }
                Err(DesktopError::NotActionable | DesktopError::ElementNotFound) => continue,
                Err(other) => panic!("right click failed unexpectedly: {other:?}"),
            }
        }
        assert!(exercised, "no window offered a node to right-click");
    }
}

#[cfg(test)]
mod uid_budget {

    /// A caller-supplied uid with indices near `usize::MAX` must be refused by
    /// the work bound, not accepted because the sum wrapped.
    ///
    /// The bound is evaluated before any COM call, so this test needs no
    /// desktop: it asserts the arithmetic that decides whether a walk starts.
    #[test]
    fn a_uid_whose_indices_would_overflow_is_refused() {
        // Two segments of `usize::MAX` (20 digits each) already overshoot the
        // bound and wrap a plain `usize` sum; 12 of them is 251 characters,
        // inside the contract's 256.
        let huge = usize::MAX.to_string();
        assert_eq!(huge.len(), 20);
        let path = [huge.as_str(); 12].join(".");
        assert!(path.len() <= 256, "the hostile uid must be contract-legal");
        let (indices, _) =
            super::super::super::uid::parse_uid(&format!("{path}#ff")).expect("parse");
        let total: u128 = indices.iter().map(|index| *index as u128).sum();
        assert!(
            total > crate::computer::windows_core::MAX_RESOLVE_STEPS as u128,
            "a plain usize sum would have wrapped here; the u128 total must not"
        );
    }
}

#[cfg(test)]
mod secure_desktop {
    use super::*;

    /// On an ordinary unlocked interactive session the WTS session is active
    /// (`0`) and the input desktop is `Default`, so the capability is
    /// available. If a runner executes in a non-interactive service session,
    /// fail diagnostically with the live session/desktop readings instead of
    /// silently skipping.
    #[test]
    fn a_normal_session_is_not_a_secure_desktop() {
        let _guard = desktop();
        let connect_state = super::ffi::session_connect_state();
        let session_id = super::ffi::process_session_id(std::process::id());
        let desktop_name = super::active_input_desktop_name();
        assert!(
            !WindowsDesktop::new().secure_input_active(),
            "interactive desktop required for Windows computer-use tests \
             (session_id={session_id:?}, wts_connect_state={connect_state:?}, \
             input_desktop={desktop_name:?})"
        );
    }
}

#[cfg(test)]
mod native_validation {
    use super::*;
    use crate::computer::policy::{refusal_for_target, Denylist};
    use crate::computer::TargetRefusal;
    use std::process::{Child, Command};
    use std::time::{Duration, Instant};

    /// An isolated top-level window with 70 child buttons, so a uid past the
    /// former 64-sibling resolve bound exists on a real desktop. WinForms
    /// exposes the buttons to UI Automation through the MSAA bridge.
    struct ButtonWindow(Child);

    impl ButtonWindow {
        fn spawn() -> Self {
            let script = concat!(
                "Add-Type -AssemblyName System.Windows.Forms;",
                "$f = New-Object System.Windows.Forms.Form;",
                "$f.Text = 'PI computer validation';",
                "$f.Width = 420; $f.Height = 900;",
                "for ($i = 0; $i -lt 70; $i++) {",
                "$b = New-Object System.Windows.Forms.Button;",
                "$b.Text = 'b' + $i; $b.Left = 10; $b.Top = 10 + ($i * 10);",
                "$b.Width = 380; $b.Height = 9; $f.Controls.Add($b) };",
                "$clock = New-Object System.Diagnostics.Stopwatch;",
                "$f.Controls[0].Add_MouseDown({ if ($_.Button -eq 'Left') { $clock.Restart() } });",
                "$f.Controls[0].Add_MouseUp({ if ($_.Button -eq 'Left' -and $clock.IsRunning) {",
                "$clock.Stop(); $f.Text = 'Held ' + $clock.ElapsedMilliseconds } });",
                "[System.Windows.Forms.Application]::Run($f)",
            );
            let child = Command::new("powershell.exe")
                .args(["-NoProfile", "-STA", "-Command", script])
                .spawn()
                .expect("powershell.exe");
            Self(child)
        }
    }

    impl Drop for ButtonWindow {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// Wait for the child's window to be enumerated as a target.
    fn wait_for_target(desktop: &WindowsDesktop, pid: u32) -> Option<RawTarget> {
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if let Ok(targets) = desktop.list_targets() {
                if let Some(found) = targets.into_iter().find(|target| {
                    target.target.pid == pid as i32 && target.title == "PI computer validation"
                }) {
                    return Some(found);
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        None
    }

    #[test]
    #[ignore = "moves the real pointer and holds the left button on a disposable WinForms window"]
    fn the_target_receives_a_timed_left_press_and_release() {
        let _guard = desktop();
        let window = ButtonWindow::spawn();
        let desktop = WindowsDesktop::new();
        let raw = wait_for_target(&desktop, window.0.id()).expect("the test window appears");
        let tree = desktop
            .inspect(&raw.target, 400)
            .expect("inspect the test window");
        let button = tree
            .nodes
            .iter()
            .find(|node| {
                node.label.as_deref() == Some("b0") && node.actions.contains(&ActionKind::LongPress)
            })
            .expect("a button offering long_press");
        let action = Action {
            kind: Some(ActionKind::LongPress),
            uid: Some(button.uid.clone()),
            ..Default::default()
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let Dispatch::Holding(press) = desktop
            .perform(&raw.target, action.uid.as_deref(), &action)
            .unwrap()
        else {
            panic!("a long press must wait for release");
        };
        runtime
            .block_on(press.finish())
            .expect("release the button");
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let title = desktop.measure(&raw.target).unwrap().title;
            if let Some(duration) = title.strip_prefix("Held ") {
                assert!((550..1500).contains(&duration.parse::<u64>().unwrap()));
                break;
            }
            assert!(Instant::now() < deadline, "no left-button release received");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The full native path on one isolated window: the pointer actions are
    /// advertised for a node with bounds, a uid past the former 64-sibling
    /// bound resolves and dispatches, and the executable identity is what the
    /// denylist matches (#2727).
    #[test]
    #[ignore = "opens an isolated WinForms window on the live desktop"]
    fn the_native_flow_advertises_pointer_actions_and_resolves_a_far_uid() {
        let _guard = desktop();
        let window = ButtonWindow::spawn();
        let desktop = WindowsDesktop::new();
        let raw = wait_for_target(&desktop, window.0.id()).expect("the test window appears");
        let inspection = desktop
            .inspect(&raw.target, 400)
            .expect("inspect the test window");
        assert!(
            inspection.nodes.iter().any(|node| {
                node.actions.contains(&ActionKind::RightClick)
                    && node.actions.contains(&ActionKind::DoubleClick)
            }),
            "a node with bounds advertises the physical pointer actions"
        );
        let far = inspection
            .nodes
            .iter()
            .find(|node| {
                parse_uid(&node.uid)
                    .map(|(path, _)| path.iter().sum::<usize>() > 64)
                    .unwrap_or(false)
            })
            .expect("a uid past the former 64-sibling bound");
        let action = Action {
            kind: Some(ActionKind::Click),
            uid: Some(far.uid.clone()),
            ..Default::default()
        };
        desktop
            .perform(&raw.target, Some(&far.uid), &action)
            .expect("resolve and dispatch a uid past the former bound");
        assert_eq!(
            super::super::ffi::process_image_name(window.0.id()).as_deref(),
            Some("powershell.exe"),
            "the executable identity is what the denylist matches"
        );
        let denylist = Denylist::new(&["powershell.exe".to_string()]);
        assert_eq!(
            refusal_for_target(&raw, &[], &denylist),
            Some(TargetRefusal::Denylisted)
        );
        drop(window);
    }

    /// A password box refuses both ways of typing into it: the value action
    /// asked for by uid, and a key chord while it holds the keyboard (including
    /// a multi-chord sequence that tabs into the password field first). The
    /// advertised action set already withholds `set_value`; this proves the
    /// dispatch refuses it too with `SecureInput` instead of trusting the caller.
    #[test]
    #[ignore = "opens an isolated WinForms password window on the live desktop"]
    fn a_password_box_refuses_value_and_keys() {
        struct PasswordWindow(Child);
        impl PasswordWindow {
            fn spawn() -> Self {
                let script = concat!(
                    "Add-Type -AssemblyName System.Windows.Forms;",
                    "$f = New-Object System.Windows.Forms.Form;",
                    "$f.Text = 'PI password validation';",
                    "$f.Width = 360; $f.Height = 180;",
                    "$u = New-Object System.Windows.Forms.TextBox;",
                    "$u.Name = 'Username'; $u.AccessibleName = 'Username';",
                    "$u.Location = New-Object System.Drawing.Point(10, 10);",
                    "$u.Width = 240; $u.TabIndex = 0;",
                    "$t = New-Object System.Windows.Forms.TextBox;",
                    "$t.Name = 'Password'; $t.AccessibleName = 'Password';",
                    "$t.Location = New-Object System.Drawing.Point(10, 46);",
                    "$t.Width = 240; $t.TabIndex = 1;",
                    "$t.UseSystemPasswordChar = $true;",
                    "$t.Add_GotFocus({ $f.Text = 'PWlen=' + $t.Text.Length });",
                    "$t.Add_TextChanged({ $f.Text = 'PWlen=' + $t.Text.Length });",
                    "$f.Controls.Add($u); $f.Controls.Add($t);",
                    "[System.Windows.Forms.Application]::Run($f)",
                );
                Self(
                    Command::new("powershell.exe")
                        .args(["-NoProfile", "-STA", "-Command", script])
                        .spawn()
                        .expect("powershell.exe"),
                )
            }
        }
        impl Drop for PasswordWindow {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let _guard = desktop();
        let window = PasswordWindow::spawn();
        let desktop = WindowsDesktop::new();
        let pid = window.0.id();
        let deadline = Instant::now() + Duration::from_secs(20);
        let raw = loop {
            let found = desktop.list_targets().ok().and_then(|targets| {
                targets.into_iter().find(|target| {
                    target.target.pid == pid as i32
                        && (target.title == "PI password validation"
                            || target.title.starts_with("PWlen="))
                })
            });
            if let Some(found) = found {
                break found;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for the password window"
            );
            std::thread::sleep(Duration::from_millis(100));
        };
        let tree = desktop.inspect(&raw.target, 64).expect("inspect");
        let username = tree
            .nodes
            .iter()
            .find(|node| node.role == "edit" && node.label.as_deref() == Some("Username"))
            .expect("a username box");
        let password = tree
            .nodes
            .iter()
            .find(|node| node.role == "edit" && node.label.as_deref() == Some("Password"))
            .expect("a password box");
        assert!(
            !password.actions.contains(&ActionKind::SetValue),
            "a password box must not advertise set_value"
        );
        assert!(!password.has_value, "a password box never reports a value");

        let set = Action {
            kind: Some(ActionKind::SetValue),
            uid: Some(password.uid.clone()),
            text: Some("secret".into()),
            ..Default::default()
        };
        assert!(
            matches!(
                desktop.perform(&raw.target, Some(&password.uid), &set),
                Err(DesktopError::SecureInput)
            ),
            "set_value asked for by uid must be refused as secure input"
        );

        // Put the keyboard in the username box, then try to tab into the
        // password box and type in one multi-chord request.
        let focus_user = Action {
            kind: Some(ActionKind::DoubleClick),
            uid: Some(username.uid.clone()),
            ..Default::default()
        };
        desktop
            .perform(&raw.target, Some(&username.uid), &focus_user)
            .expect("focus the username box");
        let tab_then_type = Action {
            kind: Some(ActionKind::PressKeys),
            keys: Some(vec!["tab".into(), "a".into()]),
            ..Default::default()
        };
        assert!(
            matches!(
                desktop.perform(&raw.target, None, &tab_then_type),
                Err(DesktopError::SecureInput)
            ),
            "a multi-chord sequence that tabs into a password box must stop before typing"
        );
        let focused = wait_title(&desktop, &raw.target, |title| title == "PWlen=0");
        assert_eq!(focused, "PWlen=0", "the password box never took focus");

        let keys = Action {
            kind: Some(ActionKind::PressKeys),
            uid: Some(password.uid.clone()),
            keys: Some(vec!["a".into()]),
            ..Default::default()
        };
        assert!(
            matches!(
                desktop.perform(&raw.target, Some(&password.uid), &keys),
                Err(DesktopError::SecureInput)
            ),
            "a key chord into a focused password box must be refused as secure input"
        );
        std::thread::sleep(Duration::from_millis(300));
        let after = desktop.measure(&raw.target).expect("measure").title;
        assert_eq!(after, "PWlen=0", "a key reached the password box: {after}");
    }

    fn wait_title(
        desktop: &WindowsDesktop,
        target: &TargetRef,
        accept: impl Fn(&str) -> bool,
    ) -> String {
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let title = desktop.measure(target).map(|m| m.title).unwrap_or_default();
            if accept(&title) || Instant::now() >= deadline {
                return title;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
