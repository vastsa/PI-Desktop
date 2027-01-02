//! Simulated-boundary tests for Windows action dispatch orchestration.
//!
//! Runs on macOS, Linux, and Windows via `cargo test -p host-core --locked`.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use super::executor::{perform_action, PhysicalButton, WindowsActionHost};
use super::{KeyStep, WheelStep};
use crate::computer::backend::{DesktopError, Dispatch, Dispatched, TargetRef};
use crate::computer::long_press::{LeftButton, LongPress, PressSlot};
use crate::computer::{Action, ActionKind, Point, Rect, Refusal, Scroll};

fn sample_target() -> TargetRef {
    TargetRef {
        target_id: "12345".into(),
        pid: 4242,
        window: 4242 << 16 | 12345,
        app_key: "notepad.exe".into(),
    }
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

#[derive(Debug, Clone)]
struct MockButton {
    events: Arc<Mutex<Vec<&'static str>>>,
    on_target: Arc<AtomicBool>,
    stuck: Arc<AtomicBool>,
}

impl LeftButton for MockButton {
    fn press(&self) -> Result<(), DesktopError> {
        self.events.lock().unwrap().push("down");
        Ok(())
    }

    fn on_target(&self) -> bool {
        self.on_target.load(Ordering::Acquire)
    }

    fn release(&self) -> Result<(), DesktopError> {
        self.events.lock().unwrap().push("up");
        if self.stuck.load(Ordering::Acquire) {
            return Err(DesktopError::Failed("release failed".into()));
        }
        Ok(())
    }

    fn is_up(&self) -> bool {
        !self.stuck.load(Ordering::Acquire)
    }
}

struct MockHost {
    verify_result: Result<(u64, u32), DesktopError>,
    integrity_result: Result<(), DesktopError>,
    hung: bool,
    interactable: bool,
    bounds: Rect,
    focus_result: Result<(), DesktopError>,
    press_keys_ready: RefCell<Vec<Result<(), DesktopError>>>,
    element_password: bool,
    element_enabled: bool,
    element_bounds: Option<Rect>,
    element_point: Option<(f64, f64)>,
    point_granted_result: Result<(), DesktopError>,
    pattern_invoke_result: Result<Dispatched, DesktopError>,
    pattern_set_value_result: Result<Dispatched, DesktopError>,
    pattern_select_result: Result<Dispatched, DesktopError>,
    pattern_scroll_result: Result<Dispatched, DesktopError>,
    log: RefCell<Vec<String>>,
    hold_button: MockButton,
}

impl Default for MockHost {
    fn default() -> Self {
        Self {
            verify_result: Ok((12345, 4242)),
            integrity_result: Ok(()),
            hung: false,
            interactable: true,
            bounds: rect(100.0, 200.0, 500.0, 300.0),
            focus_result: Ok(()),
            press_keys_ready: RefCell::new(Vec::new()),
            element_password: false,
            element_enabled: true,
            element_bounds: Some(rect(120.0, 220.0, 80.0, 30.0)),
            element_point: Some((160.0, 235.0)),
            point_granted_result: Ok(()),
            pattern_invoke_result: Ok(Dispatched::AccessibilityAction),
            pattern_set_value_result: Ok(Dispatched::AccessibilityAction),
            pattern_select_result: Ok(Dispatched::AccessibilityAction),
            pattern_scroll_result: Ok(Dispatched::AccessibilityAction),
            log: RefCell::new(Vec::new()),
            hold_button: MockButton {
                events: Arc::new(Mutex::new(Vec::new())),
                on_target: Arc::new(AtomicBool::new(true)),
                stuck: Arc::new(AtomicBool::new(false)),
            },
        }
    }
}

impl WindowsActionHost for MockHost {
    type Window = u64;
    type Element = String;

    fn verify_target(&self, _target: &TargetRef) -> Result<(u64, u32), DesktopError> {
        self.verify_result.clone()
    }

    fn ensure_integrity(&self, _pid: u32, _subject: &str) -> Result<(), DesktopError> {
        self.integrity_result.clone()
    }

    fn is_window_hung(&self, _window: &u64) -> bool {
        self.hung
    }

    fn is_window_interactable(&self, _window: &u64) -> bool {
        self.interactable
    }

    fn visible_bounds(&self, _window: &u64) -> Result<Rect, DesktopError> {
        Ok(self.bounds)
    }

    fn focus_window(&self, _window: &u64) -> Result<(), DesktopError> {
        self.log.borrow_mut().push("focus".into());
        self.focus_result.clone()
    }

    fn verify_press_keys_ready(&self, _window: &u64) -> Result<(), DesktopError> {
        let mut queue = self.press_keys_ready.borrow_mut();
        if queue.is_empty() {
            Ok(())
        } else {
            queue.remove(0)
        }
    }

    fn send_key_chord(&self, plan: &[KeyStep]) -> Result<(), DesktopError> {
        self.log.borrow_mut().push(format!("keys:{}", plan.len()));
        Ok(())
    }

    fn settle_between_chords(&self) {
        self.log.borrow_mut().push("settle".into());
    }

    fn resolve_element(&self, _window: &u64, uid: &str) -> Result<String, DesktopError> {
        self.log.borrow_mut().push(format!("resolve:{uid}"));
        Ok(uid.to_string())
    }

    fn is_password(&self, _element: &String) -> Result<bool, DesktopError> {
        Ok(self.element_password)
    }

    fn is_enabled(&self, _element: &String) -> bool {
        self.element_enabled
    }

    fn element_bounds(&self, _element: &String) -> Option<Rect> {
        self.element_bounds
    }

    fn locate_element(&self, _element: &String) -> Option<(f64, f64)> {
        self.element_point
    }

    fn ensure_point_is_granted(&self, _window: &u64, x: f64, y: f64) -> Result<(), DesktopError> {
        self.log
            .borrow_mut()
            .push(format!("hit:{},{}", x as i32, y as i32));
        self.point_granted_result.clone()
    }

    fn pattern_invoke(&self, _element: &String) -> Result<Dispatched, DesktopError> {
        self.log.borrow_mut().push("pattern_invoke".into());
        self.pattern_invoke_result.clone()
    }

    fn pattern_set_value(
        &self,
        _element: &String,
        _text: &str,
    ) -> Result<Dispatched, DesktopError> {
        self.log.borrow_mut().push("pattern_set_value".into());
        self.pattern_set_value_result.clone()
    }

    fn pattern_select(&self, _element: &String) -> Result<Dispatched, DesktopError> {
        self.log.borrow_mut().push("pattern_select".into());
        self.pattern_select_result.clone()
    }

    fn pattern_scroll(
        &self,
        _element: &String,
        dx: f64,
        dy: f64,
    ) -> Result<Dispatched, DesktopError> {
        self.log
            .borrow_mut()
            .push(format!("pattern_scroll:{dx},{dy}"));
        self.pattern_scroll_result.clone()
    }

    fn physical_click(
        &self,
        x: f64,
        y: f64,
        button: PhysicalButton,
        clicks: usize,
    ) -> Result<(), DesktopError> {
        self.log.borrow_mut().push(format!(
            "click:{:?}:{clicks}:{},{}",
            button, x as i32, y as i32
        ));
        Ok(())
    }

    fn physical_scroll(&self, x: f64, y: f64, steps: &[WheelStep]) -> Result<(), DesktopError> {
        self.log
            .borrow_mut()
            .push(format!("wheel:{}:{:?}", steps.len(), (x as i32, y as i32)));
        Ok(())
    }

    fn begin_long_press(&self, _window: &u64, x: f64, y: f64) -> Result<Dispatch, DesktopError> {
        self.log
            .borrow_mut()
            .push(format!("hold:{},{}", x as i32, y as i32));
        LongPress::begin(self.hold_button.clone()).map(Dispatch::Holding)
    }
}

#[test]
fn simulated_target_verification_integrity_and_hung_window_refusals() {
    let target = sample_target();
    let click = Action {
        kind: Some(ActionKind::Click),
        uid: Some("0#ab".into()),
        ..Default::default()
    };

    let host = MockHost {
        verify_result: Err(DesktopError::TargetGone),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&host, &target, Some("0#ab"), &click).unwrap_err(),
        DesktopError::TargetGone
    );
    assert!(host.log.borrow().is_empty());

    let host = MockHost {
        integrity_result: Err(DesktopError::Elevated),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&host, &target, Some("0#ab"), &click).unwrap_err(),
        DesktopError::Elevated
    );
    assert!(host.log.borrow().is_empty());

    let host = MockHost {
        hung: true,
        ..Default::default()
    };
    assert_eq!(
        perform_action(&host, &target, Some("0#ab"), &click).unwrap_err(),
        DesktopError::Timeout
    );
    assert!(host.log.borrow().is_empty());
}

#[test]
fn simulated_coordinate_actions_dispatch_physically_and_refuse_occlusion_or_disabled() {
    let target = sample_target();
    let host = MockHost::default();
    let coord_click = Action {
        kind: Some(ActionKind::Click),
        point: Some(Point { x: 25.0, y: 40.0 }),
        ..Default::default()
    };
    let result = perform_action(&host, &target, None, &coord_click).expect("coord click");
    assert!(matches!(
        result,
        Dispatch::Complete(Dispatched::PhysicalInput)
    ));
    assert_eq!(
        *host.log.borrow(),
        vec!["focus", "hit:125,240", "click:Left:1:125,240"]
    );

    // Coordinate horizontal scroll dispatches physical wheel.
    host.log.borrow_mut().clear();
    let coord_scroll = Action {
        kind: Some(ActionKind::Scroll),
        point: Some(Point { x: 10.0, y: 20.0 }),
        scroll: Some(Scroll { dx: 2.0, dy: 0.0 }),
        ..Default::default()
    };
    let result = perform_action(&host, &target, None, &coord_scroll).expect("coord scroll");
    assert!(matches!(
        result,
        Dispatch::Complete(Dispatched::PhysicalInput)
    ));
    assert_eq!(
        *host.log.borrow(),
        vec!["focus", "hit:110,220", "wheel:1:(110, 220)"]
    );

    // Coordinate set_value / long_press require a uid.
    let coord_set = Action {
        kind: Some(ActionKind::SetValue),
        point: Some(Point { x: 10.0, y: 20.0 }),
        text: Some("hi".into()),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&host, &target, None, &coord_set).unwrap_err(),
        DesktopError::ElementNotFound
    );

    // Obscured window under click point refuses before clicking.
    let obscured = MockHost {
        point_granted_result: Err(DesktopError::NotActionable),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&obscured, &target, None, &coord_click).unwrap_err(),
        DesktopError::NotActionable
    );

    // Elevated window covering click point refuses with Elevated.
    let elevated_cover = MockHost {
        point_granted_result: Err(DesktopError::Elevated),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&elevated_cover, &target, None, &coord_click).unwrap_err(),
        DesktopError::Elevated
    );

    // Disabled / minimized window refuses before focusing or clicking.
    let disabled = MockHost {
        interactable: false,
        ..Default::default()
    };
    assert_eq!(
        perform_action(&disabled, &target, None, &coord_click).unwrap_err(),
        DesktopError::NotActionable
    );
    assert!(disabled.log.borrow().is_empty());
}

#[test]
fn simulated_pattern_first_dispatch_and_physical_fallback() {
    let target = sample_target();
    let click = Action {
        kind: Some(ActionKind::Click),
        uid: Some("0#ab".into()),
        ..Default::default()
    };

    // Pattern succeeds -> AccessibilityAction, no physical click.
    let host = MockHost::default();
    let res = perform_action(&host, &target, Some("0#ab"), &click).expect("invoke");
    assert!(matches!(
        res,
        Dispatch::Complete(Dispatched::AccessibilityAction)
    ));
    assert_eq!(*host.log.borrow(), vec!["resolve:0#ab", "pattern_invoke"]);

    // Pattern NotActionable -> physical click fallback.
    let fallback = MockHost {
        pattern_invoke_result: Err(DesktopError::NotActionable),
        ..Default::default()
    };
    let res = perform_action(&fallback, &target, Some("0#ab"), &click).expect("fallback");
    assert!(matches!(res, Dispatch::Complete(Dispatched::PhysicalInput)));
    assert_eq!(
        *fallback.log.borrow(),
        vec![
            "resolve:0#ab",
            "pattern_invoke",
            "focus",
            "hit:160,235",
            "click:Left:1:160,235"
        ]
    );

    // Pattern Timeout -> propagates Timeout without physical fallback.
    let timeout = MockHost {
        pattern_invoke_result: Err(DesktopError::Timeout),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&timeout, &target, Some("0#ab"), &click).unwrap_err(),
        DesktopError::Timeout
    );

    // Scroll pattern NotActionable -> physical wheel fallback for both axes.
    let scroll_fallback = MockHost {
        pattern_scroll_result: Err(DesktopError::NotActionable),
        ..Default::default()
    };
    let scroll = Action {
        kind: Some(ActionKind::Scroll),
        uid: Some("0#ab".into()),
        scroll: Some(Scroll { dx: 1.0, dy: 2.0 }),
        ..Default::default()
    };
    let res = perform_action(&scroll_fallback, &target, Some("0#ab"), &scroll).expect("scroll");
    assert!(matches!(res, Dispatch::Complete(Dispatched::PhysicalInput)));
    assert!(scroll_fallback
        .log
        .borrow()
        .iter()
        .any(|s| s == "wheel:2:(160, 235)"));
}

#[test]
fn simulated_password_and_multi_chord_guards() {
    let target = sample_target();
    let pw_host = MockHost {
        element_password: true,
        ..Default::default()
    };
    let set = Action {
        kind: Some(ActionKind::SetValue),
        uid: Some("0#ab".into()),
        text: Some("secret".into()),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&pw_host, &target, Some("0#ab"), &set).unwrap_err(),
        DesktopError::SecureInput
    );

    // Multi-chord `tab` into password field stops before sending second chord.
    let host = MockHost {
        press_keys_ready: RefCell::new(vec![Ok(()), Err(DesktopError::SecureInput)]),
        ..Default::default()
    };
    let keys = Action {
        kind: Some(ActionKind::PressKeys),
        keys: Some(vec!["tab".into(), "a".into()]),
        ..Default::default()
    };
    assert_eq!(
        perform_action(&host, &target, None, &keys).unwrap_err(),
        DesktopError::SecureInput
    );
    assert_eq!(*host.log.borrow(), vec!["focus", "keys:2", "settle"]);

    // Blocked OS shortcut fails before sending any chord.
    let host2 = MockHost::default();
    let blocked = Action {
        kind: Some(ActionKind::PressKeys),
        keys: Some(vec!["tab".into(), "alt+tab".into()]),
        ..Default::default()
    };
    assert!(matches!(
        perform_action(&host2, &target, None, &blocked),
        Err(DesktopError::Failed(_))
    ));
    assert_eq!(*host2.log.borrow(), vec!["focus"]);
}

#[tokio::test]
async fn simulated_long_press_guards_cancellation_and_stuck_release() {
    let target = sample_target();
    let hold_action = Action {
        kind: Some(ActionKind::LongPress),
        uid: Some("0#ab".into()),
        ..Default::default()
    };

    // Password or disabled element refused before down.
    let pw = MockHost {
        element_password: true,
        ..Default::default()
    };
    assert_eq!(
        perform_action(&pw, &target, Some("0#ab"), &hold_action).unwrap_err(),
        DesktopError::SecureInput
    );
    let disabled = MockHost {
        element_enabled: false,
        ..Default::default()
    };
    assert_eq!(
        perform_action(&disabled, &target, Some("0#ab"), &hold_action).unwrap_err(),
        DesktopError::NotActionable
    );

    // Valid hold cancelled by Stop releases once and frees slot.
    let host = MockHost::default();
    let Dispatch::Holding(press) =
        perform_action(&host, &target, Some("0#ab"), &hold_action).expect("hold")
    else {
        panic!("expected holding dispatch");
    };
    let mut slot = PressSlot::default();
    slot.track(&press);
    slot.cancel();
    assert_eq!(press.finish().await, Err(Refusal::NoGrant));
    assert_eq!(*host.hold_button.events.lock().unwrap(), vec!["down", "up"]);
    assert_eq!(slot.ensure_idle(), Ok(()));

    // Focus/target loss during hold releases immediately with ElementNotActionable.
    let host2 = MockHost::default();
    host2.hold_button.on_target.store(false, Ordering::Release);
    let Dispatch::Holding(press2) =
        perform_action(&host2, &target, Some("0#ab"), &hold_action).expect("hold")
    else {
        panic!("expected holding dispatch");
    };
    assert_eq!(press2.finish().await, Err(Refusal::ElementNotActionable));
    assert_eq!(
        *host2.hold_button.events.lock().unwrap(),
        vec!["down", "up"]
    );
}
