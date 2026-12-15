use std::fmt::Debug;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use super::{ComputerResult, DesktopError, Refusal};

const HOLD: Duration = Duration::from_millis(650);
const CHECK_INTERVAL: Duration = Duration::from_millis(15);

pub trait LeftButton: Debug + Send {
    #[cfg(any(windows, test))]
    fn press(&self) -> Result<(), DesktopError>;
    fn on_target(&self) -> bool;
    fn release(&self) -> Result<(), DesktopError>;
}

#[derive(Default)]
pub struct PressSlot(Weak<AtomicBool>);

impl PressSlot {
    pub fn ensure_idle(&self) -> ComputerResult<()> {
        if self.0.strong_count() != 0 {
            return Err(Refusal::GrantInUse);
        }
        Ok(())
    }

    pub fn track(&mut self, press: &LongPress) {
        self.0 = Arc::downgrade(&press.cancelled);
    }

    pub fn cancel(&self) {
        if let Some(cancelled) = self.0.upgrade() {
            cancelled.store(true, Ordering::Release);
        }
    }
}

#[derive(Debug)]
pub struct LongPress {
    button: Box<dyn LeftButton>,
    started: Instant,
    cancelled: Arc<AtomicBool>,
    released: bool,
}

impl LongPress {
    #[cfg(any(windows, test))]
    pub fn begin(button: impl LeftButton + 'static) -> Result<Self, DesktopError> {
        let mut press = Self {
            button: Box::new(button),
            started: Instant::now(),
            cancelled: Arc::default(),
            released: true,
        };
        press.button.press()?;
        press.released = false;
        press.started = Instant::now();
        Ok(press)
    }

    pub async fn finish(mut self) -> ComputerResult<()> {
        let result = loop {
            if self.cancelled.load(Ordering::Acquire) {
                break Err(Refusal::NoGrant);
            }
            if !self.button.on_target() {
                break Err(Refusal::ElementNotActionable);
            }
            let remaining = HOLD.saturating_sub(self.started.elapsed());
            if remaining.is_zero() {
                break Ok(());
            }
            tokio::time::sleep(remaining.min(CHECK_INTERVAL)).await;
        };
        self.button.release().map_err(Refusal::from)?;
        self.released = true;
        result
    }
}

impl Drop for LongPress {
    fn drop(&mut self) {
        if !self.released {
            if let Err(error) = self.button.release() {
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

        fn release(&self) -> Result<(), DesktopError> {
            let mut events = self.events.lock().unwrap();
            events.push("up");
            if self.fail_release && events.len() == 2 {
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
}
