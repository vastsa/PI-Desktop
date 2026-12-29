//! Desktop-scope binding, rebind refusal, elevation, and secure-input mapping
//! tests split out from `computer/tests.rs` to keep the root test module within
//! the Rust architecture size limit.

use super::*;
use crate::computer::{GrantScope, TargetRefusal};

#[test]
fn a_desktop_grant_binds_the_frontmost_usable_window() {
    // Our own window is in front, which is exactly the case the automatic
    // grant must not take: "the whole desktop" never includes us.
    let desktop = FakeDesktop::new(vec![
        target(OWN_PID, "com.pi-desktop", "PI-Desktop", "self-window"),
        target(99, "com.example.app", "Example", "front"),
        target(98, "com.other.app", "Other", "back"),
    ]);
    let grant = desktop_grant(&desktop, &Denylist::default());
    assert_eq!(grant.scope, GrantScope::Desktop);
    assert_eq!(grant.target.target_id, "front");
    assert_eq!(grant.view(Instant::now()).scope, GrantScope::Desktop);
}

#[test]
fn an_automatic_grant_skips_a_window_whose_tree_cannot_be_opened() {
    // The device case: the window server lists Stage Manager's own surfaces in
    // front of the user's windows, and nothing can read them.
    struct OnlySecondOpens(FakeDesktop);
    impl Desktop for OnlySecondOpens {
        fn capabilities(&self) -> Capabilities {
            self.0.capabilities()
        }
        fn list_targets(&self) -> Result<Vec<RawTarget>, DesktopError> {
            self.0.list_targets()
        }
        fn measure(&self, target: &TargetRef) -> Result<Measured, DesktopError> {
            self.0.measure(target)
        }
        fn inspect(
            &self,
            target: &TargetRef,
            max_nodes: usize,
        ) -> Result<RawInspection, DesktopError> {
            if target.target_id == "overlay" {
                return Err(DesktopError::TargetGone);
            }
            self.0.inspect(target, max_nodes)
        }
        fn secure_input_active(&self) -> bool {
            self.0.secure_input_active()
        }
        fn perform(
            &self,
            target: &TargetRef,
            uid: Option<&str>,
            action: &Action,
        ) -> Result<Dispatch, DesktopError> {
            self.0.perform(target, uid, action)
        }
        fn self_pids(&self) -> Vec<i32> {
            self.0.self_pids()
        }
    }

    let desktop = OnlySecondOpens(FakeDesktop::new(vec![
        target(404, "windowmanager", "WindowManager", "overlay"),
        target(5, "com.example.app", "Example", "w1"),
    ]));
    let grant = policy::create_grant(
        &desktop,
        None,
        &Denylist::default(),
        GrantRequest {
            target_id: None,
            session_id: "s".into(),
            input_policy: InputPolicy::AutonomousInScope,
            capture: CaptureMode::A11yOnly,
            action_budget: 3,
            idle_expiry: Duration::from_secs(600),
        },
        Instant::now(),
    )
    .expect("grant");
    assert_eq!(
        grant.target.target_id, "w1",
        "the unreadable surface is skipped"
    );
}

#[test]
fn a_desktop_grant_refuses_when_every_window_is_refused() {
    let desktop = FakeDesktop::new(vec![
        target(OWN_PID, "com.pi-desktop", "PI-Desktop", "self-window"),
        target(31, "com.apple.keychainaccess", "Keychain Access", "kc"),
    ]);
    let error = policy::create_grant(
        &desktop,
        None,
        &Denylist::default(),
        GrantRequest {
            target_id: None,
            session_id: "s".into(),
            input_policy: InputPolicy::AutonomousInScope,
            capture: CaptureMode::A11yOnly,
            action_budget: 1,
            idle_expiry: Duration::from_secs(60),
        },
        Instant::now(),
    )
    .expect_err("nothing usable");
    assert_eq!(error, Refusal::ScopeViolation);
}

#[test]
fn an_elevated_window_is_refused_and_a_named_grant_does_not_bind_it() {
    // The elevated flag is the policy's input: a window whose owner is out
    // of reach must be listed with its reason and never become the bound one.
    let desktop = FakeDesktop::new(vec![RawTarget {
        elevated: true,
        ..target(7, "com.example.app", "Example", "higher")
    }]);
    let listed = policy::list_targets(&desktop, &Denylist::default()).expect("targets");
    assert_eq!(listed[0].refused_reason, Some(TargetRefusal::Elevated));

    let error = policy::create_grant(
        &desktop,
        None,
        &Denylist::default(),
        GrantRequest {
            target_id: Some("higher".into()),
            session_id: "s".into(),
            input_policy: InputPolicy::AutonomousInScope,
            capture: CaptureMode::A11yOnly,
            action_budget: 1,
            idle_expiry: Duration::from_secs(60),
        },
        Instant::now(),
    )
    .expect_err("an elevated window cannot anchor a grant");
    assert_eq!(error, Refusal::TargetElevated);
}

#[test]
fn binding_another_window_moves_the_revision() {
    let desktop = FakeDesktop::new(vec![
        target(5, "com.example.app", "Example", "w1"),
        target(6, "com.other.app", "Other", "w2"),
    ]);
    let mut grant = desktop_grant(&desktop, &Denylist::default());
    let before = grant.revision;
    policy::bind_target(&desktop, &mut grant, &Denylist::default(), "w2").expect("rebind");
    assert_eq!(grant.target.target_id, "w2");
    assert_eq!(grant.target_label, "Other — Document");
    assert!(
        grant.revision > before,
        "every uid from w1 must stop validating"
    );

    // An action still holding the previous revision is refused, so a uid read
    // from the old window cannot land in the new one.
    let error = policy::act(
        &desktop,
        &mut grant,
        &Denylist::default(),
        Some(before),
        &click_uid("0.1"),
        Instant::now(),
    )
    .expect_err("stale revision");
    assert_eq!(error, Refusal::StaleRevision);
    assert_eq!(desktop.performed_count(), 0);
}

#[test]
fn a_window_that_cannot_be_read_does_not_become_the_bound_one() {
    // The macOS case this came from: `CGWindowList` enumerates an off-stage
    // window that the accessibility client cannot open. The bind is allowed,
    // the read fails, and the grant must stay where the caller last saw it.
    let desktop = FakeDesktop::new(vec![
        target(5, "com.example.app", "Example", "w1"),
        target(6, "com.other.app", "Other", "w2"),
    ]);
    let mut grant = desktop_grant(&desktop, &Denylist::default());
    assert_eq!(grant.target.target_id, "w1");
    let revision_before = grant.revision;
    desktop.set_inspect_error(Some(DesktopError::TargetGone));

    let error = policy::inspect_bound(
        &desktop,
        &mut grant,
        &Denylist::default(),
        Some("w2"),
        None,
        Instant::now(),
    )
    .expect_err("the unreadable window must refuse");
    assert_eq!(error, Refusal::ScopeViolation);
    assert_eq!(grant.target.target_id, "w1", "the grant stays where it was");
    assert_eq!(grant.target_label, "Example — Document");
    assert!(
        grant.revision > revision_before,
        "the attempted move still invalidates held ids"
    );

    // And the window it stayed on is still readable.
    desktop.set_inspect_error(None);
    let inspection = policy::inspect_bound(
        &desktop,
        &mut grant,
        &Denylist::default(),
        None,
        None,
        Instant::now(),
    )
    .expect("the original window still inspects");
    assert_eq!(inspection.nodes.len(), 1);
}

#[test]
fn a_rebind_re_applies_every_refusal() {
    let desktop = FakeDesktop::new(vec![
        target(5, "com.example.app", "Example", "w1"),
        target(OWN_PID, "com.pi-desktop", "PI-Desktop", "self-window"),
        target(31, "com.apple.keychainaccess", "Keychain Access", "kc"),
        target(7, "com.secret.notes", "Secret Notes", "notes"),
        RawTarget {
            elevated: true,
            ..target(8, "com.example.admin", "Admin", "higher")
        },
    ]);
    let denylist = Denylist::new(&["Secret Notes".to_string()]);
    let mut grant = desktop_grant(&desktop, &denylist);
    for (target_id, expected) in [
        ("self-window", Refusal::SelfTargetRefused),
        ("kc", Refusal::TargetDenylisted),
        ("notes", Refusal::TargetDenylisted),
        ("higher", Refusal::TargetElevated),
        ("no-such-window", Refusal::ScopeViolation),
    ] {
        let error = policy::bind_target(&desktop, &mut grant, &denylist, target_id)
            .expect_err("refused rebind");
        assert_eq!(error, expected, "{target_id}");
        assert_eq!(
            grant.target.target_id, "w1",
            "a refused rebind changes nothing"
        );
    }
}

#[test]
fn a_window_grant_refuses_a_rebind() {
    let desktop = FakeDesktop::new(vec![
        target(5, "com.example.app", "Example", "w1"),
        target(6, "com.other.app", "Other", "w2"),
    ]);
    let mut grant = grant_for(&desktop, "w1");
    let error = policy::bind_target(&desktop, &mut grant, &Denylist::default(), "w2")
        .expect_err("window scope cannot move");
    assert_eq!(error, Refusal::ScopeViolation);
    assert_eq!(grant.target.target_id, "w1");
}

#[test]
fn a_desktop_grant_whose_window_closes_rebinds_and_refuses_the_action() {
    let desktop = FakeDesktop::new(vec![
        target(5, "com.example.app", "Example", "w1"),
        target(6, "com.other.app", "Other", "w2"),
    ]);
    let mut grant = desktop_grant(&desktop, &Denylist::default());
    assert_eq!(grant.target.target_id, "w1");
    // w1 is gone; only w2 is left on screen.
    desktop.set_measured(None);
    desktop.set_targets(vec![target(6, "com.other.app", "Other", "w2")]);

    let error = policy::act(
        &desktop,
        &mut grant,
        &Denylist::default(),
        None,
        &click_uid("0.1"),
        Instant::now(),
    )
    .expect_err("the action was aimed at the window that closed");
    assert_eq!(error, Refusal::StaleRevision);
    assert_eq!(desktop.performed_count(), 0, "nothing may be dispatched");
    // The grant survives, bound to what is actually there now.
    assert_eq!(grant.state, GrantState::Active);
    assert_eq!(grant.target.target_id, "w2");
}

#[test]
fn a_backend_secure_input_error_surfaces_as_secure_input_refused() {
    let desktop = FakeDesktop::new(vec![target(5, "com.example.app", "Example", "w1")]);
    let mut grant = grant_for(&desktop, "w1");
    *desktop.perform_result.lock().unwrap() = Err(DesktopError::SecureInput);

    let action = Action {
        kind: Some(ActionKind::PressKeys),
        uid: Some("0.1".into()),
        keys: Some(vec!["a".into()]),
        ..Default::default()
    };
    let revision = grant.revision;
    let error = policy::act(
        &desktop,
        &mut grant,
        &Denylist::default(),
        Some(revision),
        &action,
        Instant::now(),
    )
    .expect_err("password-field synthesis must refuse as secure input");
    assert_eq!(error, Refusal::SecureInputRefused);
    assert_eq!(error.code(), "COMPUTER_SECURE_INPUT_REFUSED");
    assert_eq!(grant.remaining_budget, 3);
}
