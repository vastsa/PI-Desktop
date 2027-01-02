//! Cross-platform unit and simulated-boundary tests for Windows computer use.
//!
//! Runs on macOS, Linux, and Windows via `cargo test -p host-core --locked`.
//! Real Win32/COM/UIA/desktop execution tests live in `windows/tests.rs` and
//! run in the `rust-windows` CI job on `windows-latest`.

use std::cell::RefCell;
use std::collections::HashMap;

use super::traversal::{resolve_uid_in_tree, walk_tree, ElementProps, TreeSource};
use super::*;
use crate::computer::uid::make_uid;
use crate::computer::{ActionKind, Point, Rect};

fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

// ---------------------------------------------------------------------------
// Integrity RIDs & UIPI boundary
// ---------------------------------------------------------------------------

#[test]
fn integrity_rid_names_and_uipi_comparison() {
    assert_eq!(rid_name(RID_UNTRUSTED), "untrusted");
    assert_eq!(rid_name(RID_LOW), "low");
    assert_eq!(rid_name(RID_MEDIUM), "medium");
    assert_eq!(rid_name(RID_MEDIUM_PLUS), "medium-plus");
    assert_eq!(rid_name(RID_HIGH), "high");
    assert_eq!(rid_name(RID_SYSTEM), "system");
    assert_eq!(rid_name(RID_PROTECTED), "protected");
    assert_eq!(rid_name(0x1234), "unknown");

    let high = Sender {
        rid: RID_HIGH,
        ui_access: false,
    };
    assert_eq!(classify_integrity(high, Some(RID_HIGH)), Verdict::Allowed);
    assert_eq!(classify_integrity(high, Some(RID_MEDIUM)), Verdict::Allowed);
    assert_eq!(
        classify_integrity(high, Some(RID_SYSTEM)),
        Verdict::Blocked(RID_HIGH, RID_SYSTEM)
    );
    assert_eq!(classify_integrity(high, None), Verdict::Unknown);

    let medium = Sender {
        rid: RID_MEDIUM,
        ui_access: false,
    };
    assert_eq!(
        classify_integrity(medium, Some(RID_MEDIUM_PLUS)),
        Verdict::Blocked(RID_MEDIUM, RID_MEDIUM_PLUS)
    );

    let ui_access = Sender {
        rid: RID_MEDIUM,
        ui_access: true,
    };
    assert_eq!(
        classify_integrity(ui_access, Some(RID_SYSTEM)),
        Verdict::Allowed
    );
    assert_eq!(classify_integrity(ui_access, None), Verdict::Allowed);

    assert!(!elevated_refusal(Verdict::Allowed));
    assert!(elevated_refusal(Verdict::Blocked(RID_MEDIUM, RID_HIGH)));
    assert!(elevated_refusal(Verdict::Unknown));

    assert_eq!(ensure_integrity_verdict(Verdict::Allowed, "target"), Ok(()));
    assert_eq!(
        ensure_integrity_verdict(Verdict::Blocked(RID_MEDIUM, RID_HIGH), "target"),
        Err(DesktopError::Elevated)
    );
    assert!(matches!(
        ensure_integrity_verdict(Verdict::Unknown, "the target"),
        Err(DesktopError::Failed(msg)) if msg.contains("the target")
    ));
}

// ---------------------------------------------------------------------------
// Interactive session / secure desktop detection
// ---------------------------------------------------------------------------

#[test]
fn session_lock_fails_closed_on_non_active_or_non_default_desktop() {
    assert!(!is_session_locked(
        Some(WTS_CONNECT_ACTIVE),
        Some("Default")
    ));
    assert!(!is_session_locked(
        Some(WTS_CONNECT_ACTIVE),
        Some("default")
    ));
    // Non-active WTS states (e.g. WTSDisconnected = 4) must refuse.
    assert!(is_session_locked(Some(4), Some("Default")));
    assert!(is_session_locked(None, Some("Default")));
    // UAC / Winlogon / screensaver desktops must refuse.
    assert!(is_session_locked(
        Some(WTS_CONNECT_ACTIVE),
        Some("Winlogon")
    ));
    assert!(is_session_locked(Some(WTS_CONNECT_ACTIVE), Some("")));
    assert!(is_session_locked(Some(WTS_CONNECT_ACTIVE), None));
}

// ---------------------------------------------------------------------------
// Window enumeration eligibility & target identity
// ---------------------------------------------------------------------------

#[test]
fn window_eligibility_excludes_corewindow_other_sessions_and_non_targets() {
    let base = WindowEligibility {
        visible: true,
        is_root: true,
        ex_style: 0,
        cloaked: false,
        pid: 1000,
        session_id: Some(1),
        current_session_id: Some(1),
        class_name: "Notepad",
        iconic: false,
        width: 800,
        height: 600,
    };
    assert!(is_window_eligible(&base));
    assert!(!is_window_eligible(&WindowEligibility {
        class_name: "Windows.UI.Core.CoreWindow",
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility {
        class_name: "windows.ui.core.corewindow",
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility {
        session_id: Some(2),
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility {
        ex_style: EX_STYLE_TOOLWINDOW,
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility {
        ex_style: EX_STYLE_NOACTIVATE,
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility {
        cloaked: true,
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility {
        visible: false,
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility {
        is_root: false,
        ..base
    }));
    assert!(!is_window_eligible(&WindowEligibility { pid: 0, ..base }));
    assert!(!is_window_eligible(&WindowEligibility {
        width: 0,
        height: 100,
        ..base
    }));
    // Minimized windows remain enumerable so policy can see them.
    assert!(is_window_eligible(&WindowEligibility {
        iconic: true,
        width: 0,
        height: 0,
        ..base
    }));

    assert_eq!(
        target_identity(Some("Notepad.exe"), "Notepad"),
        ("notepad.exe".into(), "Notepad.exe".into())
    );
    assert_eq!(
        target_identity(None, "Notepad"),
        ("notepad".into(), "Notepad".into())
    );
    assert_eq!(
        target_identity(Some("  "), "CabinetWClass"),
        ("cabinetwclass".into(), "CabinetWClass".into())
    );
}

// ---------------------------------------------------------------------------
// HRESULT classification & bounded busy retry
// ---------------------------------------------------------------------------

#[test]
fn hresult_classification_and_retry_behavior() {
    assert_eq!(classify_hresult(UIA_E_TIMEOUT), Failure::Timeout);
    assert_eq!(classify_hresult(HRESULT_ERROR_TIMEOUT), Failure::Timeout);
    assert_eq!(classify_hresult(UIA_E_ELEMENTNOTAVAILABLE), Failure::Gone);
    for code in DISCONNECTED_HRESULTS {
        assert_eq!(classify_hresult(code), Failure::Gone);
    }
    for code in BUSY_HRESULTS {
        assert_eq!(classify_hresult(code), Failure::Busy);
    }
    assert_eq!(classify_hresult(0x8001_0010_u32 as i32), Failure::Other);

    assert_eq!(
        map_hresult_failure(UIA_E_TIMEOUT, || "t".into()),
        DesktopError::Timeout
    );
    assert_eq!(
        map_hresult_failure(UIA_E_ELEMENTNOTAVAILABLE, || "g".into()),
        DesktopError::ElementNotFound
    );
    assert_eq!(
        map_hresult_failure(0x8001_0010_u32 as i32, || "other".into()),
        DesktopError::Failed("other".into())
    );

    // Busy succeeds on third attempt after two recorded sleeps.
    let mut attempts = 0;
    let mut sleeps = Vec::new();
    let result = retry_busy(
        &BUSY_RETRY_PAUSES_MS,
        || {
            attempts += 1;
            if attempts < 3 {
                Err(BUSY_HRESULTS[0])
            } else {
                Ok("ok")
            }
        },
        |&code| classify_hresult(code) == Failure::Busy,
        |ms| sleeps.push(ms),
    );
    assert_eq!(result, Ok("ok"));
    assert_eq!(sleeps, vec![30, 60]);

    // Non-busy errors (Gone / Timeout) never retry.
    let mut gone_attempts = 0;
    let mut gone_sleeps = Vec::new();
    let gone: Result<(), i32> = retry_busy(
        &BUSY_RETRY_PAUSES_MS,
        || {
            gone_attempts += 1;
            Err(UIA_E_ELEMENTNOTAVAILABLE)
        },
        |&code| classify_hresult(code) == Failure::Busy,
        |ms| gone_sleeps.push(ms),
    );
    assert_eq!(gone, Err(UIA_E_ELEMENTNOTAVAILABLE));
    assert_eq!(gone_attempts, 1);
    assert!(gone_sleeps.is_empty());
}

// ---------------------------------------------------------------------------
// Coordinates, DPI scaling, virtual desktop mapping & uid budget
// ---------------------------------------------------------------------------

#[test]
fn coordinate_dpi_and_virtual_desktop_math() {
    let bounds = rect(100.0, 200.0, 500.0, 300.0);
    assert_eq!(
        resolve_window_point(bounds, Point { x: 0.0, y: 0.0 }),
        Ok((100.0, 200.0))
    );
    assert_eq!(
        resolve_window_point(bounds, Point { x: 25.4, y: 49.6 }),
        Ok((125.0, 250.0))
    );
    // Right/bottom boundary clamps inside [left..left+width-1, top..top+height-1].
    assert_eq!(
        resolve_window_point(bounds, Point { x: 500.0, y: 300.0 }),
        Ok((599.0, 499.0))
    );
    assert_eq!(
        resolve_window_point(bounds, Point { x: -1.0, y: 10.0 }),
        Err(DesktopError::NotActionable)
    );
    assert_eq!(
        resolve_window_point(bounds, Point { x: 501.0, y: 10.0 }),
        Err(DesktopError::NotActionable)
    );
    assert_eq!(
        resolve_window_point(
            bounds,
            Point {
                x: f64::NAN,
                y: 10.0
            }
        ),
        Err(DesktopError::NotActionable)
    );
    assert_eq!(
        resolve_window_point(rect(0.0, 0.0, 0.0, 100.0), Point { x: 0.0, y: 0.0 }),
        Err(DesktopError::TargetGone)
    );

    // DPI scaling (matches DeepSeek Program.cs 144->144, 144->96, 96->120).
    assert_eq!(scale_for_dpi(144, -72, 144, 144), Some((144, -72)));
    assert_eq!(scale_for_dpi(144, -72, 144, 96), Some((96, -48)));
    assert_eq!(scale_for_dpi(144, -72, 96, 120), Some((180, -90)));
    assert_eq!(scale_for_dpi(10, 10, 0, 96), None);
    assert_eq!(scale_for_dpi(10, 10, 96, 0), None);

    // Virtual desktop 0..=65535 normalization with negative secondary monitor origin.
    assert_eq!(
        virtual_desktop_absolute(-1920.0, 0.0, -1920, 0, 3840, 1080),
        Ok((0, 0))
    );
    assert_eq!(
        virtual_desktop_absolute(1919.0, 1079.0, -1920, 0, 3840, 1080),
        Ok((65_535, 65_535))
    );
    assert!(virtual_desktop_absolute(10.0, 10.0, 0, 0, 1, 1080).is_err());
    assert!(virtual_desktop_absolute(f64::NAN, 10.0, 0, 0, 1920, 1080).is_err());

    // Clickable point resolution.
    assert_eq!(
        clickable_point(Some((11, 22)), Some(bounds)),
        Some((11.0, 22.0))
    );
    assert_eq!(clickable_point(None, Some(bounds)), Some((350.0, 350.0)));
    assert_eq!(clickable_point(None, Some(rect(0.0, 0.0, 0.0, 0.0))), None);
    assert_eq!(clickable_point(None, None), None);

    // Walk budget u128 overflow guard.
    assert!(path_within_walk_budget(&[MAX_RESOLVE_STEPS - 1]));
    assert!(!path_within_walk_budget(&[MAX_RESOLVE_STEPS]));
    assert!(!path_within_walk_budget(&vec![0; MAX_DEPTH + 1]));
    assert!(!path_within_walk_budget(&[usize::MAX, usize::MAX]));
}

// ---------------------------------------------------------------------------
// Key chords, OS-shortcut guard, partial-send release & click safety
// ---------------------------------------------------------------------------

#[test]
fn key_chords_block_os_shortcuts_and_release_partial_sends_safely() {
    assert!(parse_chord("ctrl+a").is_some());
    assert!(parse_chord("Shift+Tab").is_some());
    assert!(parse_chord("escape").is_some());
    assert!(parse_chord("win+r").is_some());
    assert!(parse_chord("ctrl+shift+pagedown").is_some());
    assert_eq!(parse_chord("arrowleft"), parse_chord("left"));
    assert_eq!(parse_chord("forwarddelete"), parse_chord("delete"));

    // Duplicate modifiers collapse cleanly.
    let (mods, key) = parse_chord("ctrl+control+a").expect("parse");
    assert_eq!(mods, vec![VK_CONTROL]);
    assert_eq!(key, 0x41);

    // Invalid keys & dangerous OS-level shortcuts refused.
    for blocked in [
        "",
        "ctrl",
        "ctrl+",
        "ctrl+a+b",
        "f13",
        "eject",
        "power",
        "printscreen",
        "fn+a",
        "alt+tab",
        "alt+escape",
        "alt+esc",
        "ctrl+escape",
        "ctrl+esc",
        "ctrl+alt+delete",
        "control+alt+forwarddelete",
    ] {
        assert!(parse_chord(blocked).is_none(), "accepted {blocked}");
    }

    // VK_LWIN and navigation keys set extended flag.
    assert!(is_extended_vk(VK_LWIN));
    assert!(is_extended_vk(VK_DELETE));
    assert!(!is_extended_vk(VK_CONTROL));

    // Partial-send cleanup computes exact reverse-order releases.
    let plan = chord_plan(&[VK_CONTROL, VK_SHIFT], 0x43);
    assert_eq!(plan.len(), 6);
    // Zero inserted -> NO orphan key-ups.
    assert!(unreleased_after_partial_send(&plan, 0).is_empty());
    // Full batch inserted -> nothing left to release.
    assert!(unreleased_after_partial_send(&plan, 6).is_empty());
    // Stopped right after key_down (ctrl down, shift down, C down): release C, shift, ctrl.
    let release = unreleased_after_partial_send(&plan, 3);
    assert_eq!(
        release.iter().map(|s| (s.vk, s.key_up)).collect::<Vec<_>>(),
        vec![(0x43, true), (VK_SHIFT, true), (VK_CONTROL, true)]
    );
    // Stopped after key_up (only ctrl & shift still down): release shift, ctrl.
    let release = unreleased_after_partial_send(&plan, 4);
    assert_eq!(
        release.iter().map(|s| (s.vk, s.key_up)).collect::<Vec<_>>(),
        vec![(VK_SHIFT, true), (VK_CONTROL, true)]
    );

    // Trailing invalid chord refuses entire batch before sending any chord.
    let mut sent = 0usize;
    let res = dispatch_chords(
        &["tab".into(), "ctrl+alt+delete".into()],
        |_| Ok(()),
        |_| {
            sent += 1;
            Ok(())
        },
        |msg| msg,
    );
    assert!(res.is_err());
    assert_eq!(sent, 0);

    // Click dispatch: refused down NEVER sends an up.
    let mouse_events = RefCell::new(Vec::new());
    let failed_click: Result<(), &str> = dispatch_clicks(
        1,
        || {
            mouse_events.borrow_mut().push("down-fail");
            Err("blocked")
        },
        || {
            mouse_events.borrow_mut().push("up");
            Ok(())
        },
        || mouse_events.borrow_mut().push("sleep"),
    );
    assert_eq!(failed_click, Err("blocked"));
    assert_eq!(*mouse_events.borrow(), vec!["down-fail"]);

    // Successful double click sends down, up, sleep, down, up.
    mouse_events.borrow_mut().clear();
    let double_click: Result<(), &str> = dispatch_clicks(
        2,
        || {
            mouse_events.borrow_mut().push("down");
            Ok(())
        },
        || {
            mouse_events.borrow_mut().push("up");
            Ok(())
        },
        || mouse_events.borrow_mut().push("sleep"),
    );
    assert_eq!(double_click, Ok(()));
    assert_eq!(
        *mouse_events.borrow(),
        vec!["down", "up", "sleep", "down", "up"]
    );
}

// ---------------------------------------------------------------------------
// Multi-axis scrolling, range value parsing & control types / action sets
// ---------------------------------------------------------------------------

#[test]
fn scroll_planning_range_value_and_action_sets() {
    assert_eq!(
        plan_scroll_pattern(0.0, 3.0),
        Ok((ScrollAxis::NoAmount, ScrollAxis::LargeIncrement))
    );
    assert_eq!(
        plan_scroll_pattern(-2.0, 0.0),
        Ok((ScrollAxis::LargeDecrement, ScrollAxis::NoAmount))
    );
    assert_eq!(
        plan_scroll_pattern(1.0, -1.0),
        Ok((ScrollAxis::LargeIncrement, ScrollAxis::LargeDecrement))
    );
    assert_eq!(
        plan_scroll_pattern(0.0, 0.0),
        Err(DesktopError::NotActionable)
    );
    assert_eq!(
        plan_scroll_pattern(f64::NAN, 1.0),
        Err(DesktopError::NotActionable)
    );

    // Wheel planning supports vertical, horizontal, and combined axes.
    let v_only = plan_scroll_wheel(0.0, 2.0).expect("vertical");
    assert_eq!(
        v_only,
        vec![WheelStep {
            horizontal: false,
            mouse_data: (-240i32) as u32
        }]
    );
    let h_only = plan_scroll_wheel(3.0, 0.0).expect("horizontal");
    assert_eq!(
        h_only,
        vec![WheelStep {
            horizontal: true,
            mouse_data: 360u32
        }]
    );
    let both = plan_scroll_wheel(-1.0, -1.0).expect("both");
    assert_eq!(both.len(), 2);
    assert!(plan_scroll_wheel(0.0, 0.0).is_err());
    assert!(plan_scroll_wheel(0.1, 0.2).is_err());
    assert!(plan_scroll_wheel(0.0, 500.0).is_err());
    assert!(plan_scroll_wheel(f64::INFINITY, 0.0).is_err());

    // RangeValue parsing.
    assert_eq!(parse_range_value("42.5", false, 0.0, 100.0), Ok(42.5));
    assert_eq!(
        parse_range_value("42.5", true, 0.0, 100.0),
        Err(DesktopError::NotActionable)
    );
    assert_eq!(
        parse_range_value("101", false, 0.0, 100.0),
        Err(DesktopError::NotActionable)
    );
    assert_eq!(
        parse_range_value("NaN", false, 0.0, 100.0),
        Err(DesktopError::NotActionable)
    );

    // Control type names & advertised actions (including TogglePattern).
    assert_eq!(control_type_name(50000), "button");
    assert_eq!(control_type_name(50002), "checkbox");
    assert_eq!(control_type_name(59999), "control-59999");

    let toggle_only = action_set(false, true, false, false, false, false, false, false);
    assert_eq!(toggle_only, vec![ActionKind::Click]);
    let bounded_no_hold = action_set(false, false, false, false, false, false, true, false);
    assert!(bounded_no_hold.contains(&ActionKind::Click));
    assert!(bounded_no_hold.contains(&ActionKind::RightClick));
    assert!(bounded_no_hold.contains(&ActionKind::DoubleClick));
    assert!(!bounded_no_hold.contains(&ActionKind::LongPress));
}

// ---------------------------------------------------------------------------
// UIA Tree Traversal Resilience (DeepSeek AccessibilityTraversalChecks)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct FakeNode {
    id: &'static str,
    role: &'static str,
    runtime_id: Option<&'static str>,
    read_error: Option<DesktopError>,
    first_child_error: Option<DesktopError>,
    next_sibling_error: Option<DesktopError>,
    children: Vec<&'static str>,
}

struct FakeTree {
    nodes: HashMap<&'static str, FakeNode>,
    siblings: HashMap<&'static str, &'static str>,
}

impl FakeTree {
    fn build(list: Vec<FakeNode>) -> Self {
        let mut siblings = HashMap::new();
        for node in &list {
            for pair in node.children.windows(2) {
                siblings.insert(pair[0], pair[1]);
            }
        }
        let nodes = list.into_iter().map(|n| (n.id, n)).collect();
        Self { nodes, siblings }
    }
}

impl TreeSource<&'static str> for FakeTree {
    fn read_props(&self, element: &&'static str) -> Result<ElementProps, DesktopError> {
        let n = &self.nodes[element];
        if let Some(err) = &n.read_error {
            return Err(err.clone());
        }
        Ok(ElementProps {
            role: n.role.into(),
            label: Some(n.id.into()),
            has_value: false,
            enabled: true,
            focused: false,
            bounds: Some(rect(0.0, 0.0, 100.0, 30.0)),
            actions: vec![ActionKind::Click],
            runtime_id: n.runtime_id.map(str::to_string),
        })
    }

    fn read_identity(
        &self,
        element: &&'static str,
    ) -> Result<(String, Option<String>), DesktopError> {
        let props = self.read_props(element)?;
        Ok((props.role, props.label))
    }

    fn first_child(&self, element: &&'static str) -> Result<Option<&'static str>, DesktopError> {
        let n = &self.nodes[element];
        if let Some(err) = &n.first_child_error {
            return Err(err.clone());
        }
        Ok(n.children.first().copied())
    }

    fn next_sibling(&self, element: &&'static str) -> Result<Option<&'static str>, DesktopError> {
        let n = &self.nodes[element];
        if let Some(err) = &n.next_sibling_error {
            return Err(err.clone());
        }
        Ok(self.siblings.get(element).copied())
    }
}

fn fake_node(id: &'static str, children: Vec<&'static str>) -> FakeNode {
    FakeNode {
        id,
        role: "button",
        runtime_id: Some(id),
        read_error: None,
        first_child_error: None,
        next_sibling_error: None,
        children,
    }
}

#[test]
fn traversal_skips_vanished_descendants_and_preserves_siblings() {
    let mut b = fake_node("B", vec![]);
    b.read_error = Some(DesktopError::ElementNotFound);
    let tree = FakeTree::build(vec![
        fake_node("R", vec!["A", "B", "C"]),
        fake_node("A", vec![]),
        b,
        fake_node("C", vec![]),
    ]);
    let out = walk_tree(&tree, &"R", 100, 10).expect("walk");
    let labels: Vec<_> = out
        .nodes
        .iter()
        .filter_map(|n| n.label.as_deref())
        .collect();
    assert_eq!(labels, vec!["R", "A", "C"]);
    assert!(!out.truncated);
    assert!(out.had_unreadable_elements);

    // `C` still resolves by its emitted uid (`2#digest`).
    let resolved = resolve_uid_in_tree(&tree, &"R", &out.nodes[2].uid).expect("resolve C");
    assert_eq!(resolved, "C");
}

#[test]
fn traversal_isolates_child_and_sibling_enumeration_failures() {
    // Sibling failure inside P1 keeps P2 readable.
    let mut a1 = fake_node("A1", vec![]);
    a1.next_sibling_error = Some(DesktopError::ElementNotFound);
    let tree = FakeTree::build(vec![
        fake_node("R", vec!["P1", "P2"]),
        fake_node("P1", vec!["A1", "A2"]),
        a1,
        fake_node("A2", vec![]),
        fake_node("P2", vec![]),
    ]);
    let out = walk_tree(&tree, &"R", 100, 10).expect("walk");
    let labels: Vec<_> = out
        .nodes
        .iter()
        .filter_map(|n| n.label.as_deref())
        .collect();
    assert_eq!(labels, vec!["R", "P1", "A1", "P2"]);
    assert!(out.had_unreadable_elements);

    // First-child failure on P1 keeps P2 readable.
    let mut p1 = fake_node("P1", vec!["A1"]);
    p1.first_child_error = Some(DesktopError::ElementNotFound);
    let tree2 = FakeTree::build(vec![
        fake_node("R", vec!["P1", "P2"]),
        p1,
        fake_node("A1", vec![]),
        fake_node("P2", vec![]),
    ]);
    let out2 = walk_tree(&tree2, &"R", 100, 10).expect("walk");
    let labels2: Vec<_> = out2
        .nodes
        .iter()
        .filter_map(|n| n.label.as_deref())
        .collect();
    assert_eq!(labels2, vec!["R", "P1", "P2"]);
    assert!(out2.had_unreadable_elements);
}

#[test]
fn traversal_fails_on_vanished_root_and_propagates_timeout_and_truncates() {
    let mut root_gone = fake_node("R", vec!["A"]);
    root_gone.read_error = Some(DesktopError::ElementNotFound);
    let tree_gone = FakeTree::build(vec![root_gone, fake_node("A", vec![])]);
    assert_eq!(
        walk_tree(&tree_gone, &"R", 100, 10).unwrap_err(),
        DesktopError::TargetGone
    );

    let mut child_timeout = fake_node("A", vec![]);
    child_timeout.read_error = Some(DesktopError::Timeout);
    let tree_timeout = FakeTree::build(vec![fake_node("R", vec!["A"]), child_timeout]);
    assert_eq!(
        walk_tree(&tree_timeout, &"R", 100, 10).unwrap_err(),
        DesktopError::Timeout
    );

    // Node limit stops before visiting vanished descendant B.
    let mut b_gone = fake_node("B", vec![]);
    b_gone.read_error = Some(DesktopError::ElementNotFound);
    let tree_limit = FakeTree::build(vec![
        fake_node("R", vec!["A", "B", "C"]),
        fake_node("A", vec![]),
        b_gone,
        fake_node("C", vec![]),
    ]);
    let limited = walk_tree(&tree_limit, &"R", 2, 10).expect("limited");
    assert_eq!(limited.nodes.len(), 2);
    assert!(limited.truncated);
    assert!(!limited.had_unreadable_elements);

    // Depth limit sets truncated when deeper children exist.
    let tree_depth = FakeTree::build(vec![
        fake_node("R", vec!["A"]),
        fake_node("A", vec!["Deep"]),
        fake_node("Deep", vec![]),
    ]);
    let depth_limited = walk_tree(&tree_depth, &"R", 100, 1).expect("depth");
    assert_eq!(depth_limited.nodes.len(), 2);
    assert!(depth_limited.truncated);

    // Duplicate runtime IDs (cyclic provider) stop without infinite recursion.
    let mut child_dup = fake_node("A", vec![]);
    child_dup.runtime_id = Some("R");
    let tree_dup = FakeTree::build(vec![fake_node("R", vec!["A"]), child_dup]);
    let deduped = walk_tree(&tree_dup, &"R", 100, 10).expect("deduped");
    assert_eq!(deduped.nodes.len(), 1);
}

#[test]
fn resolve_uid_rejects_digest_mismatch_and_overflow_path() {
    let tree = FakeTree::build(vec![fake_node("R", vec!["A"]), fake_node("A", vec![])]);
    let stale_uid = make_uid(&[0], "button", Some("Other"));
    assert_eq!(
        resolve_uid_in_tree(&tree, &"R", &stale_uid),
        Err(DesktopError::ElementNotFound)
    );
    let overflow_uid = format!("{}.{}#ff", usize::MAX, usize::MAX);
    assert_eq!(
        resolve_uid_in_tree(&tree, &"R", &overflow_uid),
        Err(DesktopError::ElementNotFound)
    );
}
