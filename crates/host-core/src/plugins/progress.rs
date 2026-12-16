//! Progress an install reports while it runs, and the way a user cancels one.
//!
//! The install path is a single request: it resolves where the package is,
//! downloads it from one mirror after another, verifies it, extracts it and
//! registers it. Only the last step answers the caller, so a download that takes
//! a minute looks like a frozen window unless the work reports itself. That is
//! what an [`InstallObserver`] is for: the install calls it, and whoever owns
//! the interface decides what to do with it.
//!
//! Nothing here knows about JSON, RPC or the renderer on purpose: the caller
//! that emits an event is the RPC layer, and the tests use a recorder.

use super::*;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Instant;
use tokio::sync::Notify;

/// What an install is doing right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InstallPhase {
    /// Asking the plugin center where the package is (official channel).
    Resolve,
    /// Downloading from a mirror.
    Download,
    /// Checking the bytes against the digest the catalog or the platform named.
    Verify,
    /// Unpacking the package and writing the plugin's row.
    Install,
    /// Loading the plugin so it is live.
    Enable,
}

impl InstallPhase {
    /// Wire name, and the name the dialog shows.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            InstallPhase::Resolve => "resolve",
            InstallPhase::Download => "download",
            InstallPhase::Verify => "verify",
            InstallPhase::Install => "install",
            InstallPhase::Enable => "enable",
        }
    }
}

/// A mirror that was tried, and what it answered.
#[derive(Clone, Debug)]
pub(crate) struct TriedMirror {
    pub source: String,
    pub url: String,
    /// `None` while this mirror is the one being tried.
    pub error: Option<String>,
}

/// One report from an install.
#[derive(Clone, Debug)]
pub(crate) struct InstallProgress {
    pub plugin_id: String,
    pub version: String,
    pub phase: InstallPhase,
    /// Mirror the download is coming from, when one is in use.
    pub source: Option<String>,
    /// 1-based index of the mirror being tried, within `attempts`.
    pub attempt: u32,
    pub attempts: u32,
    pub received_bytes: u64,
    pub total_bytes: u64,
    /// Every mirror tried so far, in order, with what each answered.
    pub tried: Vec<TriedMirror>,
    /// Set on the report that ends the install with a failure.
    pub error: Option<String>,
}

impl InstallProgress {
    /// The report that starts a phase for a plugin.
    pub(crate) fn phase(plugin_id: &str, version: &str, phase: InstallPhase) -> Self {
        Self {
            plugin_id: plugin_id.to_string(),
            version: version.to_string(),
            phase,
            source: None,
            attempt: 0,
            attempts: 0,
            received_bytes: 0,
            total_bytes: 0,
            tried: Vec::new(),
            error: None,
        }
    }
}

/// Receives progress from an install, and answers whether it should stop.
pub(crate) trait InstallObserver {
    /// Report progress. Called often while bytes arrive, so an implementation
    /// that talks to an interface has to throttle.
    fn progress(&mut self, event: InstallProgress);

    fn stop_reason(&self) -> Option<InstallStop> {
        None
    }

    fn check_stopped(&self) -> Result<()> {
        self.stop_reason()
            .map_or(Ok(()), |reason| Err(reason.into()))
    }

    fn finish(&self) -> Option<InstallStop> {
        self.stop_reason()
    }

    fn begin_install(&self) -> Result<()> {
        self.finish().map_or(Ok(()), |reason| Err(reason.into()))
    }
}

/// An observer for a caller with no interface to report to.
pub(crate) struct NoProgress;

impl InstallObserver for NoProgress {
    fn progress(&mut self, _event: InstallProgress) {}
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum InstallStop {
    #[error("PLUGIN_CANCELLED: the install was cancelled")]
    Cancelled,
    #[error("HOST_RPC_TIMEOUT: the plugin install deadline expired")]
    Deadline,
}

#[derive(Debug, Default)]
enum InstallState {
    #[default]
    Pending,
    Stopped(InstallStop),
    Replied(InstallStop),
    Closed,
}

/// Cancellation, expiry, and the last safe point share one transition.
#[derive(Clone, Default, Debug)]
pub(crate) struct CancelToken {
    state: Arc<Mutex<InstallState>>,
    deadline: Option<Instant>,
}

impl CancelToken {
    pub(crate) fn with_deadline(deadline: Instant) -> Self {
        Self {
            deadline: Some(deadline),
            ..Self::default()
        }
    }

    fn state(&self) -> MutexGuard<'_, InstallState> {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if matches!(*state, InstallState::Pending)
            && self
                .deadline
                .is_some_and(|deadline| Instant::now() >= deadline)
        {
            *state = InstallState::Stopped(InstallStop::Deadline);
        }
        state
    }

    pub(crate) fn cancel(&self) -> bool {
        let mut state = self.state();
        if !matches!(*state, InstallState::Pending) {
            return false;
        }
        *state = InstallState::Stopped(InstallStop::Cancelled);
        true
    }

    pub(crate) fn stop_reason(&self) -> Option<InstallStop> {
        match *self.state() {
            InstallState::Stopped(reason) | InstallState::Replied(reason) => Some(reason),
            _ => None,
        }
    }

    pub(crate) fn close(&self) -> Option<InstallStop> {
        let mut state = self.state();
        if let InstallState::Stopped(reason) | InstallState::Replied(reason) = *state {
            return Some(reason);
        }
        *state = InstallState::Closed;
        None
    }

    /// Detach progress before replying while the worker still unwinds.
    pub(crate) fn reply_if_stopped(&self) -> Option<InstallStop> {
        let mut state = self.state();
        if let InstallState::Stopped(reason) = *state {
            *state = InstallState::Replied(reason);
            return Some(reason);
        }
        None
    }

    pub(crate) fn report_if_attached(&self, emit: impl FnOnce()) {
        let state = self.state();
        if !matches!(*state, InstallState::Replied(_)) {
            emit();
        }
    }
}

type ActiveInstalls = HashMap<usize, (String, CancelToken)>;
static INSTALL_REGISTERED: Notify = Notify::const_new();

fn active_installs() -> std::sync::MutexGuard<'static, ActiveInstalls> {
    static ACTIVE: OnceLock<Mutex<ActiveInstalls>> = OnceLock::new();
    ACTIVE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

pub(crate) struct ActiveInstall {
    owner: usize,
    token: CancelToken,
}

impl Drop for ActiveInstall {
    fn drop(&mut self) {
        let mut installs = active_installs();
        // Aborting an unstarted worker can release AppState before this guard.
        if installs
            .get(&self.owner)
            .is_some_and(|(_, token)| Arc::ptr_eq(&token.state, &self.token.state))
        {
            installs.remove(&self.owner);
        }
    }
}

/// Call only while holding the authenticated owner's AppState lock.
pub(crate) fn arm_active_cancel(owner: usize, id: &str, token: &CancelToken) -> ActiveInstall {
    active_installs().insert(owner, (id.to_owned(), token.clone()));
    INSTALL_REGISTERED.notify_waiters();
    ActiveInstall {
        owner,
        token: token.clone(),
    }
}

pub(crate) fn install_registered() -> impl Future<Output = ()> {
    INSTALL_REGISTERED.notified()
}

/// An active slot proves Host authorization. Flip only a matching token.
pub(crate) fn cancel_active_install(owner: usize, id: Option<&str>) -> Option<bool> {
    active_installs()
        .get(&owner)
        .map(|(active_id, token)| Some(active_id.as_str()) == id && token.cancel())
}

/// Everything one download reports against.
///
/// Bundled so the download call sites stay readable: a package is fetched by
/// mirror `attempt` of `attempts`, for a plugin, on behalf of an observer.
pub(crate) struct DownloadReport<'a> {
    pub observer: &'a mut dyn InstallObserver,
    pub plugin_id: String,
    pub version: String,
    pub source: Option<String>,
    pub attempt: u32,
    pub attempts: u32,
}

impl<'a> DownloadReport<'a> {
    pub(crate) fn new(
        observer: &'a mut dyn InstallObserver,
        plugin_id: &str,
        version: &str,
    ) -> Self {
        Self {
            observer,
            plugin_id: plugin_id.to_string(),
            version: version.to_string(),
            source: None,
            attempt: 0,
            attempts: 0,
        }
    }

    /// Point the report at one mirror of a list.
    pub(crate) fn mirror(&mut self, source: Option<&str>, attempt: u32, attempts: u32) {
        self.source = source.map(str::to_string);
        self.attempt = attempt;
        self.attempts = attempts;
    }

    /// A phase with no bytes to report.
    pub(crate) fn phase(&mut self, phase: InstallPhase) {
        let mut event = InstallProgress::phase(&self.plugin_id, &self.version, phase);
        event.source = self.source.clone();
        event.attempt = self.attempt;
        event.attempts = self.attempts;
        self.observer.progress(event);
    }

    /// Bytes received so far, out of the announced total (0 when unknown).
    pub(crate) fn bytes(&mut self, received: u64, total: u64) {
        let mut event =
            InstallProgress::phase(&self.plugin_id, &self.version, InstallPhase::Download);
        event.source = self.source.clone();
        event.attempt = self.attempt;
        event.attempts = self.attempts;
        event.received_bytes = received;
        event.total_bytes = total;
        self.observer.progress(event);
    }
    /// Report the failure that ends the install, and hand it back.
    ///
    /// Exactly one terminal report per install: whoever knows the final error
    /// reports it, so a surface showing progress is never told twice — or never
    /// told at all.
    pub(crate) fn failed(
        &mut self,
        tried: Vec<TriedMirror>,
        error: anyhow::Error,
    ) -> anyhow::Error {
        let error = self.observer.finish().map_or(error, anyhow::Error::new);
        let mut event =
            InstallProgress::phase(&self.plugin_id, &self.version, InstallPhase::Download);
        event.source = self.source.clone();
        event.attempt = self.attempt;
        event.attempts = self.attempts;
        event.tried = tried;
        event.error = Some(error.to_string());
        self.observer.progress(event);
        error
    }

    pub(crate) fn check_stopped(&self) -> Result<()> {
        self.observer.check_stopped()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Recorder {
        events: Vec<InstallProgress>,
        cancel_after: Option<usize>,
    }

    impl InstallObserver for Recorder {
        fn progress(&mut self, event: InstallProgress) {
            self.events.push(event);
        }

        fn stop_reason(&self) -> Option<InstallStop> {
            self.cancel_after
                .is_some_and(|after| self.events.len() >= after)
                .then_some(InstallStop::Cancelled)
        }
    }

    #[test]
    fn a_report_carries_the_mirror_it_is_about() {
        let mut recorder = Recorder::default();
        {
            let mut report = DownloadReport::new(&mut recorder, "acme.todo", "1.2.0");
            report.mirror(Some("cnb"), 2, 3);
            report.bytes(120, 480);
            report.phase(InstallPhase::Verify);
        }
        assert_eq!(recorder.events.len(), 2);
        let bytes = &recorder.events[0];
        assert_eq!(bytes.plugin_id, "acme.todo");
        assert_eq!(bytes.phase, InstallPhase::Download);
        assert_eq!(bytes.source.as_deref(), Some("cnb"));
        assert_eq!((bytes.attempt, bytes.attempts), (2, 3));
        assert_eq!((bytes.received_bytes, bytes.total_bytes), (120, 480));
        assert_eq!(recorder.events[1].phase, InstallPhase::Verify);
    }

    #[test]
    fn a_cancel_after_the_first_report_is_visible_to_the_install() {
        let mut recorder = Recorder {
            cancel_after: Some(1),
            ..Recorder::default()
        };
        {
            let mut report = DownloadReport::new(&mut recorder, "acme.todo", "1.2.0");
            assert!(report.check_stopped().is_ok(), "nothing reported yet");
            report.bytes(1, 10);
            assert!(
                report.check_stopped().is_err(),
                "the user asked to stop after one report"
            );
        }
    }

    #[test]
    fn cancel_active_install_flips_the_armed_token() {
        let owner_handle = Box::new(0_u8);
        let other_handle = Box::new(0_u8);
        let owner = std::ptr::from_ref(owner_handle.as_ref()) as usize;
        let other_owner = std::ptr::from_ref(other_handle.as_ref()) as usize;
        let id = "demo.hello";
        assert_eq!(cancel_active_install(owner, Some(id)), None);
        let token = CancelToken::default();
        let active = arm_active_cancel(owner, id, &token);
        assert_eq!(cancel_active_install(other_owner, Some(id)), None);
        assert_eq!(
            cancel_active_install(owner, Some("demo.other")),
            Some(false)
        );
        assert_eq!(cancel_active_install(owner, None), Some(false));
        assert_eq!(cancel_active_install(owner, Some(id)), Some(true));
        assert_eq!(token.close(), Some(InstallStop::Cancelled));
        assert_eq!(cancel_active_install(owner, Some(id)), Some(false));
        drop(active);
        assert_eq!(cancel_active_install(owner, Some(id)), None);
        let committed = CancelToken::default();
        let _active = arm_active_cancel(owner, id, &committed);
        assert_eq!(committed.close(), None);
        assert_eq!(cancel_active_install(owner, Some(id)), Some(false));
    }

    #[test]
    fn an_expired_deadline_cannot_override_a_closed_install() {
        let mut committed = CancelToken::default();
        assert_eq!(committed.close(), None);
        let deadline = Instant::now();
        committed.deadline = Some(deadline);
        assert_eq!(committed.close(), None);
        assert_eq!(
            CancelToken::with_deadline(deadline).close(),
            Some(InstallStop::Deadline)
        );
    }

    #[test]
    fn a_timeout_reply_detaches_progress_without_reopening_the_write() {
        let token = CancelToken::with_deadline(Instant::now());
        assert_eq!(token.reply_if_stopped(), Some(InstallStop::Deadline));
        token.report_if_attached(|| panic!("late progress after reply"));
        assert_eq!(token.close(), Some(InstallStop::Deadline));
    }

    #[test]
    fn an_old_guard_cannot_remove_the_next_install() {
        let owner_handle = Box::new(0_u8);
        let owner = std::ptr::from_ref(owner_handle.as_ref()) as usize;
        let id = "demo.hello";
        let old = arm_active_cancel(owner, id, &CancelToken::default());
        let token = CancelToken::default();
        let _new = arm_active_cancel(owner, id, &token);
        drop(old);
        assert_eq!(cancel_active_install(owner, Some(id)), Some(true));
        assert_eq!(token.stop_reason(), Some(InstallStop::Cancelled));
    }
}
