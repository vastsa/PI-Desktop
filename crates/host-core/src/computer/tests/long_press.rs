use super::*;
use crate::computer::long_press::{LeftButton, LongPress, PressSlot};

#[derive(Debug)]
struct Button;

impl LeftButton for Button {
    fn press(&self) -> Result<(), DesktopError> {
        Ok(())
    }

    fn on_target(&self) -> bool {
        true
    }

    fn release(&self) -> Result<(), DesktopError> {
        Ok(())
    }

    fn is_up(&self) -> bool {
        true
    }
}

pub(super) fn dispatch() -> Result<Dispatch, DesktopError> {
    LongPress::begin(Button).map(Dispatch::Holding)
}

#[tokio::test]
async fn a_real_down_costs_one_input_even_when_stopped_during_the_hold() {
    let desktop = FakeDesktop::new(vec![target(5, "app.exe", "Example", "w1")]);
    let mut grant = grant_for(&desktop, "w1");
    let action: Action = serde_json::from_str(r#"{"kind":"long_press","uid":"0.1"}"#).unwrap();
    assert_eq!(action.kind.unwrap().as_str(), "long_press");
    for missing_or_stale in [None, Some(grant.revision + 1)] {
        let result = policy::act(
            &desktop,
            &mut grant,
            &Denylist::default(),
            missing_or_stale,
            &action,
            Instant::now(),
        );
        assert_eq!(result.unwrap_err(), Refusal::StaleRevision);
    }
    let send = |grant: &mut Grant, action: &Action| {
        policy::act(
            &desktop,
            grant,
            &Denylist::default(),
            Some(grant.revision),
            action,
            Instant::now(),
        )
    };
    let mut malformed = action.clone();
    malformed.point = Some(Point { x: 10.0, y: 10.0 });
    assert!(matches!(
        send(&mut grant, &malformed),
        Err(Refusal::ActionRejected(_))
    ));
    malformed.uid = None;
    assert!(matches!(
        send(&mut grant, &malformed),
        Err(Refusal::ActionRejected(_))
    ));
    *desktop.perform_result.lock().unwrap() = Err(DesktopError::NotActionable);
    assert_eq!(
        send(&mut grant, &action).unwrap_err(),
        Refusal::ElementNotActionable
    );
    assert_eq!(grant.remaining_budget, 3);
    *desktop.perform_result.lock().unwrap() = Ok(Dispatched::PhysicalInput);
    let (result, pending) = send(&mut grant, &action).unwrap();
    assert_eq!(result.dispatched, Dispatched::PhysicalInput);
    assert_eq!(result.remaining_budget, 2);
    let press = pending.unwrap();
    let mut slot = PressSlot::default();
    slot.track(&press);
    slot.cancel();
    assert_eq!(press.finish().await, Err(Refusal::NoGrant));
    assert_eq!(grant.remaining_budget, 2);
}
