use std::fmt::Debug;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::{ComputerResult, DesktopError, Refusal};

const HOLD: Duration = Duration::from_millis(650);
const CHECK_INTERVAL: Duration = Duration::from_millis(15);

pub trait LeftButton: Debug + Send + Sync {
    #[cfg(any(windows, test))]
    fn press(&self) -> Result<(), DesktopError>;
    fn on_target(&self) -> bool;
    fn release(&self) -> Result<(), DesktopError>;
    fn is_up(&self) -> bool;
}

#[derive(Debug)]
struct PressState {
    button: Box<dyn LeftButton>,
    cancelled: AtomicBool,
    released: AtomicBool,
}

#[derive(Default)]
pub struct PressSlot(Option<Arc<PressState>>);

impl PressSlot {
    pub fn ensure_idle(&mut self) -> ComputerResult<()> {
        if let Some(state) = &mut self.0 {
            let state = Arc::get_mut(state).ok_or(Refusal::GrantInUse)?;
            if !*state.released.get_mut() && !state.button.is_up() {
                return Err(Refusal::Internal(
                    "left button release unconfirmed; release the mouse button before continuing"
                        .into(),
                ));
            }
            self.0 = None;
        }
        Ok(())
    }

    pub fn track(&mut self, press: &LongPress) {
        self.0 = Some(press.state.clone());
    }

    pub fn cancel(&self) {
        if let Some(state) = &self.0 {
            state.cancelled.store(true, Ordering::Release);
        }
    }
}

#[derive(Debug)]
pub struct LongPress {
    state: Arc<PressState>,
    started: Instant,
}

impl LongPress {
    #[cfg(any(windows, test))]
    pub fn begin(button: impl LeftButton + 'static) -> Result<Self, DesktopError> {
        let state = Arc::new(PressState {
            button: Box::new(button),
            cancelled: AtomicBool::new(false),
            released: AtomicBool::new(false),
        });
        state.button.press()?;
        Ok(Self {
            state,
            started: Instant::now(),
        })
    }

    fn release(&self) -> Result<(), DesktopError> {
        self.state.button.release()?;
        self.state.released.store(true, Ordering::Release);
        Ok(())
    }

    pub async fn finish(self) -> ComputerResult<()> {
        let result = loop {
            if self.state.cancelled.load(Ordering::Acquire) {
                break Err(Refusal::NoGrant);
            }
            if !self.state.button.on_target() {
                break Err(Refusal::ElementNotActionable);
            }
            let remaining = HOLD.saturating_sub(self.started.elapsed());
            if remaining.is_zero() {
                break Ok(());
            }
            tokio::time::sleep(remaining.min(CHECK_INTERVAL)).await;
        };
        self.release().map_err(Refusal::from)?;
        result
    }
}

impl Drop for LongPress {
    fn drop(&mut self) {
        if !self.state.released.load(Ordering::Acquire) {
            if let Err(error) = self.release() {
                tracing::error!(?error, "computer-use left button release failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Debug, Clone, Default)]
    struct Button {
        events: Arc<Mutex<Vec<&'static str>>>,
        refuse: bool,
        moved: bool,
        fail_release: bool,
        stuck: Arc<AtomicBool>,
    }

    impl LeftButton for Button {
        fn press(&self) -> Result<(), DesktopError> {
            if self.refuse {
                return Err(DesktopError::NotActionable);
            }
            self.events.lock().unwrap().push("down");
            Ok(())
        }

        fn on_target(&self) -> bool {
            !self.moved
        }

        fn is_up(&self) -> bool {
            !self.stuck.load(Ordering::Acquire)
        }

        fn release(&self) -> Result<(), DesktopError> {
            let mut events = self.events.lock().unwrap();
            events.push("up");
            if self.stuck.load(Ordering::Acquire) || (self.fail_release && events.len() == 2) {
                return Err(DesktopError::Failed("release failed".into()));
            }
            Ok(())
        }
    }

    #[tokio::test]
    async fn completion_releases_once_and_drop_releases_an_unfinished_press() {
        let button = Button::default();
        let mut press = LongPress::begin(button.clone()).unwrap();
        assert_eq!(HOLD, Duration::from_millis(650));
        assert_eq!(*button.events.lock().unwrap(), ["down"]);
        press.started -= HOLD;
        press.finish().await.unwrap();
        assert_eq!(*button.events.lock().unwrap(), ["down", "up"]);
        drop(LongPress::begin(button.clone()).unwrap());
        assert_eq!(*button.events.lock().unwrap(), ["down", "up", "down", "up"]);
    }

    #[tokio::test]
    async fn stop_interrupts_a_pending_hold_and_blocks_overlap_until_release() {
        let button = Button::default();
        let press = LongPress::begin(button.clone()).unwrap();
        let mut slot = PressSlot::default();
        slot.track(&press);
        let mut pending = std::pin::pin!(press.finish());
        tokio::select! {
            biased;
            result = &mut pending => panic!("early completion: {result:?}"),
            _ = std::future::ready(()) => slot.cancel(),
        }
        assert_eq!(slot.ensure_idle(), Err(Refusal::GrantInUse));
        assert_eq!(pending.await, Err(Refusal::NoGrant));
        assert_eq!(*button.events.lock().unwrap(), ["down", "up"]);
        assert_eq!(slot.ensure_idle(), Ok(()));
    }

    #[tokio::test]
    async fn target_loss_and_release_failure_never_replay_the_down_event() {
        let mut button = Button {
            moved: true,
            ..Button::default()
        };
        let result = LongPress::begin(button.clone()).unwrap().finish().await;
        assert_eq!(result, Err(Refusal::ElementNotActionable));
        assert_eq!(*button.events.lock().unwrap(), ["down", "up"]);
        button.events.lock().unwrap().clear();
        button.fail_release = true;
        let result = LongPress::begin(button.clone()).unwrap().finish().await;
        assert!(matches!(result, Err(Refusal::Internal(_))));
        assert_eq!(*button.events.lock().unwrap(), ["down", "up", "up"]);
    }

    #[test]
    fn refusing_before_down_does_not_release_a_users_button() {
        let button = Button {
            refuse: true,
            ..Button::default()
        };
        assert!(LongPress::begin(button.clone()).is_err());
        assert!(button.events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn failed_cleanup_blocks_input_until_the_button_is_up() {
        for dropped in [false, true] {
            let button = Button {
                moved: true,
                stuck: Arc::new(AtomicBool::new(true)),
                ..Button::default()
            };
            let mut slot = PressSlot::default();
            let press = LongPress::begin(button.clone()).unwrap();
            slot.track(&press);
            if dropped {
                drop(press);
            } else {
                assert!(matches!(press.finish().await, Err(Refusal::Internal(_))));
            }
            assert!(matches!(slot.ensure_idle(), Err(Refusal::Internal(_))));
            slot.cancel();
            assert!(slot.ensure_idle().is_err());
            button.stuck.store(false, Ordering::Release);
            assert_eq!(slot.ensure_idle(), Ok(()));
            let events = button.events.lock().unwrap();
            assert_eq!(events.iter().filter(|event| **event == "down").count(), 1);
        }
    }
}
