//! Background command tasks: long-lived processes started from a chat turn
//! (dev servers, watchers, builds) that must outlive the turn.
//!
//! A foreground `Bash` tool call belongs to its turn: the timeout kills it and
//! the abort path tears down the whole process group. Tasks registered here
//! are detached from that lifecycle — the registry owns the process, output is
//! kept in bounded ring buffers so reads never grow unbounded, and every
//! state change (start, exit, stop) bumps a counter that the RPC layer turns
//! into a `backgroundTasks.changed` notification for the renderer.
//!
//! Lifecycle: tasks live with the host process. `AppState::shutdown` stops
//! every running task, so an application exit never leaves orphans behind.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub(crate) mod continuations;
pub(crate) mod jobs;
pub(crate) mod output;
pub(crate) mod yielded;

pub use output::BackgroundTaskKind;

use crate::tools;
use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio::sync::{watch, Mutex};

/// Keep the last 256KB per stream. A server that logs fast for hours must not
/// grow host memory; a caller that needs earlier output re-runs the command.
const RING_MAX_BYTES: usize = 256 * 1024;
/// Upper bound on concurrently running background tasks **per session**. Each
/// task holds a process tree and two pipe readers, so a session that loops on
/// spawning servers must fail fast instead of exhausting the host.
pub(crate) const MAX_RUNNING_TASKS_PER_SESSION: usize = 10;
/// Process-wide ceiling across every session. It exists only to keep many
/// sessions from adding up to an exhausted host; it is not a per-session
/// limit and its refusal is reported separately so the cause stays readable.
pub(crate) const MAX_RUNNING_TASKS_TOTAL: usize = 64;
/// Bounded set of finished tasks kept so the UI can show what just exited.
const FINISHED_TASK_HISTORY: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BackgroundTaskState {
    Running,
    Exited,
    Failed,
    Stopped,
}

/// Shared between the registry entry and the detached supervisor task. The
/// supervisor writes output and the terminal state; RPC handlers read.
#[derive(Debug)]
pub(crate) struct TaskShared {
    pub(crate) state: BackgroundTaskState,
    pub(crate) exit_code: Option<i32>,
    pub(crate) stdout: VecDeque<String>,
    pub(crate) stderr: VecDeque<String>,
    stdout_bytes: usize,
    stderr_bytes: usize,
    pub(crate) stdout_total: u64,
    pub(crate) stderr_total: u64,
    pub(crate) truncated: bool,
}

impl TaskShared {
    fn push_text(
        ring: &mut VecDeque<String>,
        total: &mut usize,
        written: &mut u64,
        text: &str,
    ) -> bool {
        if text.is_empty() {
            return false;
        }
        ring.push_back(text.to_string());
        *total += text.len();
        *written = written.saturating_add(text.len() as u64);
        let mut dropped = false;
        while *total > RING_MAX_BYTES && ring.len() > 1 {
            if let Some(front) = ring.pop_front() {
                *total -= front.len();
                dropped = true;
            }
        }
        dropped
    }

    fn push_stdout(&mut self, text: &str) -> bool {
        Self::push_text(
            &mut self.stdout,
            &mut self.stdout_bytes,
            &mut self.stdout_total,
            text,
        )
    }

    fn push_stderr(&mut self, text: &str) -> bool {
        Self::push_text(
            &mut self.stderr,
            &mut self.stderr_bytes,
            &mut self.stderr_total,
            text,
        )
    }

    pub(crate) fn render(ring: &VecDeque<String>) -> String {
        ring.iter().map(String::as_str).collect()
    }
}

/// Immutable identity plus the shared cell. `started_at` is fixed at spawn.
#[derive(Debug, Clone)]
pub struct BackgroundTask {
    pub id: String,
    pub session_id: String,
    pub command: String,
    pub command_shell_id: String,
    pub kind: BackgroundTaskKind,
    pub started_at: Instant,
    pub shared: Arc<Mutex<TaskShared>>,
    pub(crate) stop: watch::Sender<bool>,
    pub(crate) settled: watch::Sender<Option<Duration>>,
}

impl BackgroundTask {
    fn elapsed_ms(&self) -> u64 {
        self.settled
            .borrow()
            .unwrap_or_else(|| self.started_at.elapsed())
            .as_millis() as u64
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskSummary {
    pub id: String,
    pub session_id: String,
    pub command: String,
    pub command_shell_id: String,
    pub kind: BackgroundTaskKind,
    pub state: BackgroundTaskState,
    /// Milliseconds since the task started, not a wall-clock timestamp.
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continuation: Option<continuations::ContinuationState>,
}

#[derive(Default, Debug)]
pub struct BackgroundTaskRegistry {
    pub(crate) tasks: HashMap<String, BackgroundTask>,
    /// Insertion order, for stable oldest-first pruning of finished entries.
    order: Vec<String>,
    pub(crate) continuations: HashMap<String, continuations::Continuation>,
}

/// Process-wide change counter. Every start, exit, and stop bumps it; the RPC
/// layer reads it to decide whether a `backgroundTasks.changed` notification is
/// due. A static keeps the detached supervisors independent of the AppState
/// mutex — they can never deadlock against a tool call that holds it.
static CHANGE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn bump_change_counter() {
    CHANGE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}

pub fn change_counter() -> u64 {
    CHANGE_COUNTER.load(std::sync::atomic::Ordering::Relaxed)
}

impl BackgroundTaskRegistry {
    /// A snapshot is a `try_lock` on a short critical section; a contended
    /// cell reports "running" so a concurrent read never hides a live task.
    fn snapshot(task: &BackgroundTask) -> (BackgroundTaskState, Option<i32>) {
        task.shared
            .try_lock()
            .map(|shared| (shared.state, shared.exit_code))
            .unwrap_or((BackgroundTaskState::Running, None))
    }

    fn is_running(task: &BackgroundTask) -> bool {
        Self::snapshot(task).0 == BackgroundTaskState::Running
    }
    pub fn running_count(&self) -> usize {
        self.tasks
            .values()
            .filter(|task| Self::is_running(task))
            .count()
    }

    /// Running tasks owned by one session. This is the limit a user hits in
    /// the UI, so the count is scoped rather than global.
    pub fn running_count_for(&self, session_id: &str) -> usize {
        self.tasks
            .values()
            .filter(|task| task.session_id == session_id && Self::is_running(task))
            .count()
    }

    /// Stop signals for every running task of one session. Signal-only on
    /// purpose: the supervisor kills and reaps, and no output lock is taken
    /// here, so a caller holding the state mutex cannot deadlock against a
    /// task that is mid-write. Idempotent — already-stopping tasks ignore it.
    pub fn stop_session_running(&self, session_id: &str) -> usize {
        let mut signalled = 0;
        for task in self.tasks.values() {
            if task.session_id != session_id || !Self::is_running(task) {
                continue;
            }
            if *task.stop.borrow() {
                continue;
            }
            if task.stop.send(true).is_ok() {
                signalled += 1;
            }
        }
        signalled
    }

    pub fn summaries(&self) -> Vec<BackgroundTaskSummary> {
        let mut tasks: Vec<&BackgroundTask> = self.tasks.values().collect();
        // Newest starts first, regardless of state. Map iteration and UUIDs
        // (generated independently of creation order) must not set the bar order.
        tasks.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        tasks
            .into_iter()
            .map(|task| {
                let (state, exit_code) = Self::snapshot(task);
                BackgroundTaskSummary {
                    id: task.id.clone(),
                    session_id: task.session_id.clone(),
                    command: task.command.clone(),
                    command_shell_id: task.command_shell_id.clone(),
                    kind: task.kind,
                    state,
                    elapsed_ms: task.elapsed_ms(),
                    exit_code,
                    continuation: self.continuations.get(&task.id).map(|entry| entry.state),
                }
            })
            .collect()
    }
}

#[cfg(test)]
pub(crate) async fn spawn_background_task_detached(
    state: &tokio::sync::Mutex<crate::state::AppState>,
    session_id: &str,
    command: &str,
    command_shell_id: &str,
    workspace: &std::path::Path,
    scratch: Option<&std::path::Path>,
) -> Result<String, (String, String)> {
    spawn_background_task_with_continuation(
        state,
        session_id,
        command,
        command_shell_id,
        workspace,
        scratch,
        None,
    )
    .await
}

pub(crate) async fn spawn_background_task_with_continuation(
    state: &tokio::sync::Mutex<crate::state::AppState>,
    session_id: &str,
    command: &str,
    command_shell_id: &str,
    workspace: &std::path::Path,
    scratch: Option<&std::path::Path>,
    source_turn: Option<&str>,
) -> Result<String, (String, String)> {
    let on_changed: Arc<dyn Fn() + Send + Sync> = Arc::new(bump_change_counter);
    let config = resolve_runner_config(command_shell_id, command, workspace, scratch)?;
    let runner = tools::spawn_tool_runner(&config).await?;
    let mut st = state.lock().await;
    // A task started for a session that no longer exists would belong to no
    // visible container and outlive the thing it was started from, so refuse it
    let session_alive = crate::sessions::session_exists(&st.db, session_id)
        .map_err(|error| ("INTERNAL".to_string(), error.to_string()))?;
    if !session_alive {
        drop(runner);
        return Err((
            "TOOL_FAILED".into(),
            "cannot start a background task for a session that no longer exists".into(),
        ));
    }
    // Explicit daemon spawn never fails merely because automatic continuation
    // is unavailable; abnormal-exit reporting attaches best-effort below.
    let running_here = st.background_tasks.running_count_for(session_id);
    if running_here >= MAX_RUNNING_TASKS_PER_SESSION {
        // Runner dropped here kills its process tree (kill-on-drop / job close).
        drop(runner);
        return Err((
            "TOOL_FAILED".into(),
            format!(
                "this session already runs {running_here} background tasks \
                 (limit {MAX_RUNNING_TASKS_PER_SESSION}); stop one first"
            ),
        ));
    }
    // The process-wide ceiling is a host safety net, not a session rule, so it
    // reports itself separately instead of reading like the per-session limit.
    if st.background_tasks.running_count() >= MAX_RUNNING_TASKS_TOTAL {
        drop(runner);
        return Err((
            "TOOL_FAILED".into(),
            format!(
                "the host is already running its maximum of {MAX_RUNNING_TASKS_TOTAL} background tasks \
                 across all sessions; stop one first"
            ),
        ));
    }
    let task = register_spawned_task(
        &mut st.background_tasks,
        session_id,
        command,
        command_shell_id,
        runner,
        on_changed,
    );
    if let Some(turn_id) = source_turn {
        if continuations::can_auto_register(&st, session_id, turn_id) {
            st.background_tasks.continuations.insert(
                task.id.clone(),
                continuations::Continuation {
                    source_turn_id: turn_id.to_owned(),
                    state: continuations::ContinuationState::Pending,
                    on_abnormal_exit_only: true,
                },
            );
        }
    }
    // A start is a state change too. Without this bump the renderer would only
    // learn about the task once it finished, so the running-tasks bar would stay
    // empty for exactly as long as the process was alive.
    bump_change_counter();
    Ok(task.id)
}

fn resolve_runner_config(
    command_shell_id: &str,
    command: &str,
    workspace: &std::path::Path,
    scratch: Option<&std::path::Path>,
) -> Result<tools::ToolRunnerStartConfig, (String, String)> {
    let resolved = tools::shell::resolve_shell(command_shell_id)
        .map_err(|message| ("SHELL_NOT_FOUND".to_string(), message))?;
    let invocation = tools::shell::build_invocation_for_platform(
        tools::shell::current_platform(),
        command_shell_id,
        resolved.program,
        command,
    )
    .map_err(|message| ("INVALID_ARGUMENT".to_string(), message))?;
    Ok(tools::ToolRunnerStartConfig {
        program: invocation.program,
        args: invocation.args,
        workspace: workspace.to_path_buf(),
        scratch_dir: scratch.map(|path| {
            tools::shell::format_scratch_dir_for_shell(
                tools::shell::dialect_for_id(command_shell_id),
                path,
            )
        }),
        env_path: tools::shell::user_login_path().map(str::to_string),
        extra_env: Vec::new(),
    })
}

fn register_spawned_task(
    registry: &mut BackgroundTaskRegistry,
    session_id: &str,
    command: &str,
    command_shell_id: &str,
    runner: tools::SpawnedToolRunner,
    on_changed: Arc<dyn Fn() + Send + Sync>,
) -> BackgroundTask {
    let (task, stop_rx) = register_task(
        registry,
        session_id,
        command,
        command_shell_id,
        BackgroundTaskKind::Daemon,
        Instant::now(),
    );
    tokio::spawn(supervise(task.clone(), runner, stop_rx, on_changed));
    task
}

fn register_task(
    registry: &mut BackgroundTaskRegistry,
    session_id: &str,
    command: &str,
    command_shell_id: &str,
    kind: BackgroundTaskKind,
    started_at: Instant,
) -> (BackgroundTask, watch::Receiver<bool>) {
    let (stop, stop_rx) = watch::channel(false);
    let task = BackgroundTask {
        id: uuid::Uuid::new_v4().to_string(),
        session_id: session_id.to_string(),
        command: command.to_string(),
        command_shell_id: command_shell_id.to_string(),
        kind,
        started_at,
        shared: Arc::new(Mutex::new(TaskShared {
            state: BackgroundTaskState::Running,
            exit_code: None,
            stdout: VecDeque::new(),
            stderr: VecDeque::new(),
            stdout_bytes: 0,
            stderr_bytes: 0,
            stdout_total: 0,
            stderr_total: 0,
            truncated: false,
        })),
        stop,
        settled: watch::channel(None).0,
    };
    registry.order.push(task.id.clone());
    registry.tasks.insert(task.id.clone(), task.clone());
    registry.prune_finished();
    (task, stop_rx)
}

/// A daemon descendant may keep the launcher's output pipes open long after a
/// normal exit. Once the launcher has exited and its job is released, output
/// draining is bounded instead of waiting forever for EOF.
const OUTPUT_DRAIN_AFTER_EXIT_TIMEOUT: Duration = Duration::from_secs(2);

/// Drain pipes into the shared rings, honour the stop signal, and record the
/// terminal state. Detached from any turn: only a stop request or host
/// shutdown ends it.
async fn supervise(
    task: BackgroundTask,
    mut runner: tools::SpawnedToolRunner,
    mut stop_rx: watch::Receiver<bool>,
    on_changed: Arc<dyn Fn() + Send + Sync>,
) {
    let stdout_pipe = runner.stdout.take();
    let stderr_pipe = runner.stderr.take();
    let (chunk_tx, mut chunk_rx) = tokio::sync::mpsc::channel::<(bool, Vec<u8>)>(64);
    let stdout_reader = tokio::spawn(output::drain_pipe(stdout_pipe, true, chunk_tx.clone()));
    let stderr_reader = tokio::spawn(output::drain_pipe(stderr_pipe, false, chunk_tx.clone()));
    drop(chunk_tx);

    let mut wait = runner.wait_task;
    let mut exit = None;
    // Fixed post-exit drain deadline: set once from the observed exit so
    // continuous output cannot keep resetting the clock (#2738 review).
    let mut drain_deadline: Option<tokio::time::Instant> = None;
    let mut output_closed = false;
    let mut stopping = false;
    let mut stop_signal_sent = false;
    let mut lifecycle_failed = false;
    let mut output_abandoned = false;
    let mut stdout_decoder = tools::Utf8Decoder::default();
    let mut stderr_decoder = tools::Utf8Decoder::default();
    // Reaping the process and draining its output are separate completion
    // conditions. Keep receiving after exit/stop so a full channel cannot
    // deadlock the readers, and disable recv after EOF to avoid a busy loop.
    while exit.is_none() || !output_closed {
        tokio::select! {
            // An already observed exit takes precedence over a concurrent
            // stop, and stopping takes precedence over a busy output pipe.
            biased;
            waited = &mut wait, if exit.is_none() => {
                let cleanup = if stop_signal_sent && matches!(waited, Ok(Ok(_))) {
                    runner.ownership.cleanup_after_stopped_exit(runner.pid).await
                } else if stop_signal_sent
                    || stopping
                    || lifecycle_failed
                    || !matches!(waited, Ok(Ok(_)))
                {
                    // Only a confirmed normal launcher exit outside any stop
                    // or failure path may release the containment. A wait
                    // JoinError/IO error, a failed stop request, or a stop
                    // already in flight must fail closed instead (#2738
                    // review): releasing here would drop kill-on-close and
                    // mark the job Failed with no way to recover it.
                    runner.ownership.terminate_fail_closed(runner.pid)
                } else {
                    // A normal exit must not kill detached descendants the
                    // launcher left behind (daemons, orphaned grandchildren):
                    // drop the job's kill-on-close containment instead of
                    // terminating the tree. Stop, host shutdown, and a failed
                    // stop keep the fail-closed semantics above.
                    runner.ownership.release()
                };
                exit = Some(waited);
                if drain_deadline.is_none() {
                    drain_deadline =
                        Some(tokio::time::Instant::now() + OUTPUT_DRAIN_AFTER_EXIT_TIMEOUT);
                }
                if let Err(error) = cleanup {
                    tracing::error!(task_id = %task.id, %error, "background task exit cleanup failed");
                    lifecycle_failed = true;
                }
            }
            changed = stop_rx.changed(), if exit.is_none() && !stopping => {
                if changed.is_err() || *stop_rx.borrow() {
                    stopping = true;
                    match runner.ownership.request_background_stop(runner.pid) {
                        Ok(sent) => stop_signal_sent = sent,
                        Err(error) => {
                            tracing::error!(task_id = %task.id, %error, "background task stop failed");
                            lifecycle_failed = true;
                        }
                    }
                }
            }
            chunk = async {
                if exit.is_some() {
                    // The launcher is gone and its containment settled: a
                    // daemon descendant may hold the pipes forever, so bound
                    // the wait instead of blocking the supervisor on EOF.
                    // The deadline is fixed at the observed exit (#2738
                    // review): continuous output must not keep resetting the
                    // clock, and once the deadline has passed it wins over
                    // further output.
                    let Some(deadline) = drain_deadline else {
                        output_abandoned = true;
                        return None;
                    };
                    match tokio::time::timeout_at(deadline, chunk_rx.recv()).await {
                        Ok(chunk) => chunk,
                        Err(_) => {
                            output_abandoned = true;
                            None
                        }
                    }
                } else {
                    chunk_rx.recv().await
                }
            }, if !output_closed => {
                let Some((is_stdout, bytes)) = chunk else {
                    output_closed = true;
                    continue;
                };
                let decoder = if is_stdout { &mut stdout_decoder } else { &mut stderr_decoder };
                let text = decoder.push(&bytes).replace('\r', "");
                let mut shared = task.shared.lock().await;
                let dropped = if is_stdout {
                    shared.push_stdout(&text)
                } else {
                    shared.push_stderr(&text)
                };
                if dropped {
                    shared.truncated = true;
                }
            }
        }
    }
    for reader in [stdout_reader, stderr_reader] {
        if output_abandoned {
            // The readers keep the abandoned pipes' read ends; aborting drops
            // them so a daemon descendant's next write fails instead of
            // buffering unbounded. This is an expected post-exit drain give-up,
            // not a lifecycle failure.
            reader.abort();
            continue;
        }
        match reader.await {
            Ok(Ok(())) => {}
            result => {
                tracing::error!(task_id = %task.id, ?result, "background task output reader failed");
                lifecycle_failed = true;
            }
        }
    }
    let exit_code = match exit {
        Some(Ok(Ok(status))) => status.code(),
        result => {
            tracing::error!(task_id = %task.id, ?result, "background task wait failed");
            lifecycle_failed = true;
            None
        }
    };

    let state = match (exit_code, stopping, lifecycle_failed) {
        (_, _, true) => BackgroundTaskState::Failed,
        (_, true, false) => BackgroundTaskState::Stopped,
        (Some(0), false, false) => BackgroundTaskState::Exited,
        _ => BackgroundTaskState::Failed,
    };
    {
        let mut shared = task.shared.lock().await;
        let stdout_dropped = shared.push_stdout(&stdout_decoder.finish());
        let stderr_dropped = shared.push_stderr(&stderr_decoder.finish());
        shared.truncated |= stdout_dropped || stderr_dropped;
        shared.state = state;
        shared.exit_code = exit_code;
    }
    task.settled.send_replace(Some(task.started_at.elapsed()));
    on_changed();
}

/// Registry operations that read or signal a task. Output reads and state
/// snapshots go through the per-task shared cell and never block the registry.
pub async fn stop_task(registry: &BackgroundTaskRegistry, id: &str) -> Result<bool, String> {
    let Some(task) = registry.tasks.get(id).cloned() else {
        return Ok(false);
    };
    jobs::stop(&task).await
}

#[cfg(test)]
pub async fn task_output(
    registry: &BackgroundTaskRegistry,
    id: &str,
) -> Result<Option<serde_json::Value>, String> {
    output::task_output_incremental(registry, id, None, None).await
}

/// Best-effort stop used by `AppState::shutdown`, which cannot await. The
/// signal wakes each supervisor; the tree is killed and reaped there, so
/// shutdown never blocks on the AppState mutex and never leaves an orphan.
pub fn stop_all_running_sync(registry: &BackgroundTaskRegistry) {
    for task in registry.tasks.values() {
        let _ = task.stop.send(true);
    }
}

#[cfg(all(windows, test))]
mod windows_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// A real session row, because a background spawn now refuses to start for
    /// a session that no longer exists.
    pub(super) fn new_session(st: &crate::state::AppState) -> String {
        crate::sessions::create_session(&st.db, Some("test".into()), None, None, None, None)
            .unwrap()
            .id
    }

    fn task_with_id(id: &str, started_at: Instant, state: BackgroundTaskState) -> BackgroundTask {
        let (stop, _) = watch::channel(false);
        let (settled, _) = watch::channel(None);
        BackgroundTask {
            id: id.to_string(),
            session_id: "session-order".into(),
            command: format!("echo {id}"),
            command_shell_id: "bash".into(),
            kind: BackgroundTaskKind::Daemon,
            started_at,
            shared: Arc::new(Mutex::new(TaskShared {
                state,
                exit_code: None,
                stdout: VecDeque::new(),
                stderr: VecDeque::new(),
                stdout_bytes: 0,
                stderr_bytes: 0,
                stdout_total: 0,
                stderr_total: 0,
                truncated: false,
            })),
            stop,
            settled,
        }
    }

    #[test]
    fn summaries_put_the_newest_started_task_first() {
        let mut registry = BackgroundTaskRegistry::default();
        let base = Instant::now();
        // IDs are deliberately opposite to start order: ordering by running
        // state or by random UUID assignment would put an older row first.
        let older = task_with_id("zzz-older", base, BackgroundTaskState::Running);
        let middle = task_with_id(
            "mmm-middle",
            base + Duration::from_millis(10),
            BackgroundTaskState::Exited,
        );
        let newer = task_with_id(
            "aaa-newer",
            base + Duration::from_millis(20),
            BackgroundTaskState::Running,
        );
        for task in [older, middle, newer] {
            registry.order.push(task.id.clone());
            registry.tasks.insert(task.id.clone(), task);
        }
        let ids: Vec<String> = registry
            .summaries()
            .into_iter()
            .map(|summary| summary.id)
            .collect();
        assert_eq!(ids, ["aaa-newer", "mmm-middle", "zzz-older"]);
    }

    #[tokio::test]
    async fn retains_output_when_the_process_exits_before_supervision_starts() {
        let dir = tempfile::tempdir().unwrap();
        let shell = crate::tools::shell::default_shell_id();
        let command = if cfg!(windows) {
            "[Console]::Out.Write('final-stdout'); [Console]::Error.Write('final-stderr')"
        } else {
            "printf final-stdout; printf final-stderr >&2"
        };
        let config = resolve_runner_config(shell, command, dir.path(), None).unwrap();
        let runner = tools::spawn_tool_runner(&config).await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while !runner.wait_task.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let mut registry = BackgroundTaskRegistry::default();
        let changed = Arc::new(tokio::sync::Notify::new());
        let notify = changed.clone();
        let task = register_spawned_task(
            &mut registry,
            "session-output",
            command,
            shell,
            runner,
            Arc::new(move || notify.notify_one()),
        );
        // On this current-thread runtime the stop is queued before the
        // supervisor first polls the already-finished child.
        assert!(jobs::stop(&task).await.unwrap());
        tokio::time::timeout(Duration::from_secs(5), changed.notified())
            .await
            .expect("the process must settle after draining both pipes");
        let output = task_output(&registry, &task.id).await.unwrap().unwrap();
        assert_eq!(output["state"], "exited");
        assert_eq!(output["stdout"], "final-stdout");
        assert_eq!(output["stderr"], "final-stderr");
        let elapsed = jobs::snapshot(&task, false).await["elapsedMs"].clone();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(jobs::snapshot(&task, false).await["elapsedMs"], elapsed);
        assert_eq!(
            serde_json::json!(registry.summaries()[0].elapsed_ms),
            elapsed
        );
    }

    #[tokio::test]
    async fn an_aborted_wait_fails_closed_and_reaps_the_process() {
        let dir = tempfile::tempdir().unwrap();
        let shell = crate::tools::shell::default_shell_id();
        let config = resolve_runner_config(shell, "sleep 30", dir.path(), None).unwrap();
        let runner = tools::spawn_tool_runner(&config).await.unwrap();
        let pid = runner.pid;
        let mut registry = BackgroundTaskRegistry::default();
        let changed = Arc::new(tokio::sync::Notify::new());
        let notify = changed.clone();
        let (task, stop_rx) = register_task(
            &mut registry,
            "session-wait-failure",
            "sleep 30",
            shell,
            BackgroundTaskKind::Daemon,
            Instant::now(),
        );
        // Simulate the wait failing without a stop signal: the launcher's
        // wait JoinHandle dies (JoinError). The containment must fail closed
        // — terminate the tree and settle the task — instead of releasing
        // the job and leaving it unrecoverable (#2738 review).
        runner.wait_task.abort();
        let supervisor = tokio::spawn(supervise(
            task.clone(),
            runner,
            stop_rx,
            Arc::new(move || notify.notify_one()),
        ));
        tokio::time::timeout(Duration::from_secs(10), changed.notified())
            .await
            .expect("the task must settle after the wait failed");
        supervisor.await.unwrap();
        let output = task_output(&registry, &task.id).await.unwrap().unwrap();
        assert_eq!(output["state"], "failed");
        // The fail-closed path must have reclaimed the process, not released
        // it. The aborted wait means nobody reaps the child, so a surviving
        // zombie (kernel state Z, SIGKILL delivered) counts as reclaimed.
        // A vanished /proc/<pid> also counts: ENOENT means the kernel no
        // longer lists the PID, which only happens after SIGKILL landed and
        // someone reaped it (tokio's orphan reaper can beat this poll loop
        // on a loaded CI runner).
        // Linux only: the kernel state file is the proof; on macOS no
        // equivalent in-process liveness read exists, so this platform
        // carries no assertion here (the Windows job-handle paths have their
        // own tests in background_tasks/windows_tests.rs).
        #[cfg(target_os = "linux")]
        {
            let mut reclaimed = false;
            for _ in 0..40 {
                // A failed read only counts as reclaimed when the kernel
                // reports the PID gone (ENOENT): that is proof the SIGKILL
                // landed and the entry was reaped. Other read errors prove
                // nothing and must not count.
                match std::fs::File::open(format!("/proc/{pid}/stat")) {
                    Ok(mut file) => {
                        use std::io::Read as _;
                        let mut stat = String::new();
                        if file.read_to_string(&mut stat).is_ok() {
                            let state = stat.rsplit(')').next().unwrap_or("").trim();
                            if state.starts_with('Z') || state.starts_with('X') {
                                reclaimed = true;
                                break;
                            }
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        reclaimed = true;
                        break;
                    }
                    Err(_) => {}
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(
                reclaimed,
                "the process must be SIGKILLed after a failed wait"
            );
        }
    }

    /// A detached descendant that keeps writing after a normal launcher exit
    /// must not keep the supervisor alive forever: the post-exit drain uses a
    /// deadline fixed at the observed exit, so continuous output cannot reset
    /// the clock (#2738 review).
    /// Kills exactly the detached writer PID recorded by the
    /// continuous-output test — even when an assertion fails before the
    /// explicit cleanup runs. Killing by recorded PID (not a command-line
    /// pattern) cannot touch concurrent tests or unrelated processes.
    struct WriterGuard(std::path::PathBuf);
    impl Drop for WriterGuard {
        fn drop(&mut self) {
            if let Ok(pid) = std::fs::read_to_string(&self.0) {
                if let Ok(pid) = pid.trim().parse::<u32>() {
                    let _ = std::process::Command::new("kill")
                        .args(["-9", &pid.to_string()])
                        .status();
                }
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn continuous_output_settles_on_the_fixed_post_exit_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let shell = crate::tools::shell::default_shell_id();
        let pid_path = dir.path().join("writer.pid");
        let command = format!(
            "printf started; sh -c 'echo $$ > {}; while :; do echo background-tick; sleep 0.05; done' &",
            pid_path.display(),
        );
        let command = command.as_str();
        let config = resolve_runner_config(shell, command, dir.path(), None).unwrap();
        let runner = tools::spawn_tool_runner(&config).await.unwrap();
        let mut registry = BackgroundTaskRegistry::default();
        let changed = Arc::new(tokio::sync::Notify::new());
        let notify = changed.clone();
        let task = register_spawned_task(
            &mut registry,
            "session-continuous-output",
            command,
            shell,
            runner,
            Arc::new(move || notify.notify_one()),
        );
        // Armed before any assertion: the recorded writer PID is reclaimed
        // even when a check below panics.
        let writer = WriterGuard(pid_path.clone());
        tokio::time::timeout(Duration::from_secs(15), changed.notified())
            .await
            .expect("continuous output must not keep the task unsettled past the fixed deadline");
        let output = task_output(&registry, &task.id).await.unwrap().unwrap();
        assert_eq!(output["state"], "exited");
        assert_eq!(output["exitCode"], serde_json::json!(0));
        assert!(
            String::from(output["stdout"].as_str().unwrap_or_default()).contains("started"),
            "pre-exit output must be preserved"
        );
        // The detached writer may legitimately outlive the task: a normal
        // exit releases the job's kill-on-close containment on purpose, so
        // no supervisor teardown is asserted here. This test only verifies
        // that the task still settles on the fixed deadline; the writer is
        // reclaimed solely by the guard on every path (success, assertion
        // failure, or panic). Abnormal-exit reclamation is covered separately
        // by an_aborted_wait_fails_closed_and_reaps_the_process.
        drop(writer);
    }

    #[tokio::test]
    async fn shutdown_signals_a_task_while_its_output_is_locked() {
        let dir = tempfile::tempdir().unwrap();
        let shell = crate::tools::shell::default_shell_id();
        let config = resolve_runner_config(shell, "sleep 30", dir.path(), None).unwrap();
        let runner = tools::spawn_tool_runner(&config).await.unwrap();
        let mut registry = BackgroundTaskRegistry::default();
        let changed = Arc::new(tokio::sync::Notify::new());
        let notify = changed.clone();
        let task = register_spawned_task(
            &mut registry,
            "session-output",
            "sleep 30",
            shell,
            runner,
            Arc::new(move || notify.notify_one()),
        );
        let output_lock = task.shared.lock().await;
        stop_all_running_sync(&registry);
        drop(output_lock);
        let settled = tokio::time::timeout(Duration::from_secs(3), changed.notified()).await;
        if settled.is_err() {
            // Clean up the real child even when the regression is present.
            stop_task(&registry, &task.id).await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), changed.notified())
                .await
                .unwrap();
        }
        assert!(
            settled.is_ok(),
            "shutdown must not skip a contended output lock"
        );
        assert_eq!(registry.summaries()[0].state, BackgroundTaskState::Stopped);
    }

    /// A start must bump the change counter. The renderer only learns about a
    /// running task through `backgroundTasks.changed`; a start that stays
    /// silent leaves the running-tasks bar empty while the process is alive —
    /// the exact regression this test locks down.
    #[tokio::test]
    async fn start_notifies_stop_settles_and_shutdown_reaps() {
        let dir = tempfile::tempdir().unwrap();
        let state = tokio::sync::Mutex::new(crate::state::AppState::open(dir.path()).unwrap());
        let session_id = {
            let st = state.lock().await;
            new_session(&st)
        };

        let before_start = change_counter();
        let id = spawn_background_task_detached(
            &state,
            &session_id,
            "sleep 30",
            crate::tools::shell::default_shell_id(),
            dir.path(),
            None,
        )
        .await
        .unwrap();
        assert!(
            change_counter() > before_start,
            "registering a task must notify listeners"
        );

        {
            let st = state.lock().await;
            let summaries = st.background_tasks.summaries();
            assert_eq!(summaries.len(), 1, "the registry owns the started task");
            assert_eq!(summaries[0].id, id);
            assert_eq!(summaries[0].state, BackgroundTaskState::Running);
            assert_eq!(summaries[0].command, "sleep 30");
            assert_eq!(summaries[0].session_id, session_id);
            assert_eq!(st.background_tasks.running_count(), 1);
        }

        let before_stop = change_counter();
        {
            let st = state.lock().await;
            assert!(stop_task(&st.background_tasks, &id).await.unwrap());
            assert!(
                !stop_task(&st.background_tasks, &id).await.unwrap(),
                "a task that is already stopping is not stopped twice"
            );
        }

        // The detached supervisor kills the tree and records the terminal
        // state; nothing here blocks the turn that started the task.
        let mut settled = None;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let st = state.lock().await;
            let summary = st.background_tasks.summaries().remove(0);
            if summary.state != BackgroundTaskState::Running {
                settled = Some(summary);
                break;
            }
        }
        let settled = settled.expect("the stopped task reaches a terminal state");
        assert_eq!(settled.state, BackgroundTaskState::Stopped);
        assert!(
            change_counter() > before_stop,
            "the terminal state must notify listeners"
        );

        {
            let st = state.lock().await;
            let output = task_output(&st.background_tasks, &id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(output["id"], serde_json::json!(id));
            assert_eq!(output["state"], serde_json::json!("stopped"));
            assert_eq!(st.background_tasks.running_count(), 0);
        }
    }

    /// Application exit must not leave an orphan: `AppState::shutdown` signals
    /// every running supervisor, which kills and reaps its process tree.
    #[tokio::test]
    async fn shutdown_stops_every_running_task() {
        let dir = tempfile::tempdir().unwrap();
        let state = tokio::sync::Mutex::new(crate::state::AppState::open(dir.path()).unwrap());
        let session_id = {
            let st = state.lock().await;
            new_session(&st)
        };
        spawn_background_task_detached(
            &state,
            &session_id,
            "sleep 30",
            crate::tools::shell::default_shell_id(),
            dir.path(),
            None,
        )
        .await
        .unwrap();

        {
            let mut st = state.lock().await;
            assert_eq!(st.background_tasks.running_count(), 1);
            st.shutdown();
        }

        let mut settled = None;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let st = state.lock().await;
            if st.background_tasks.running_count() == 0 {
                settled = Some(st.background_tasks.summaries().remove(0).state);
                break;
            }
        }
        assert_eq!(
            settled.expect("shutdown stops the running task"),
            BackgroundTaskState::Stopped
        );
    }

    /// The limit is per session: one full session must not block another, and
    /// the error must name the session dimension rather than a global cap.
    #[tokio::test]
    async fn the_running_limit_is_per_session() {
        let dir = tempfile::tempdir().unwrap();
        let state = tokio::sync::Mutex::new(crate::state::AppState::open(dir.path()).unwrap());
        let shell = crate::tools::shell::default_shell_id().to_string();
        let (session_a, session_b) = {
            let st = state.lock().await;
            (new_session(&st), new_session(&st))
        };

        for _ in 0..MAX_RUNNING_TASKS_PER_SESSION {
            spawn_background_task_detached(
                &state,
                &session_a,
                "sleep 30",
                &shell,
                dir.path(),
                None,
            )
            .await
            .unwrap();
        }

        // The other session is untouched by A being full.
        spawn_background_task_detached(&state, &session_b, "sleep 30", &shell, dir.path(), None)
            .await
            .expect("a full session must not block a different session");

        let refused = spawn_background_task_detached(
            &state,
            &session_a,
            "sleep 30",
            &shell,
            dir.path(),
            None,
        )
        .await
        .expect_err("the session limit must refuse one more");
        assert_eq!(refused.0, "TOOL_FAILED");
        assert!(
            refused.1.contains("this session already runs"),
            "the refusal must name the per-session limit, got: {}",
            refused.1
        );

        {
            let st = state.lock().await;
            assert_eq!(
                st.background_tasks.running_count_for(&session_a),
                MAX_RUNNING_TASKS_PER_SESSION
            );
            assert_eq!(st.background_tasks.running_count_for(&session_b), 1);
            // A refused spawn leaves no registry entry behind.
            assert_eq!(
                st.background_tasks.running_count(),
                MAX_RUNNING_TASKS_PER_SESSION + 1
            );
            st.background_tasks.stop_session_running(&session_a);
            st.background_tasks.stop_session_running(&session_b);
        }
    }

    /// Deleting a session stops only that session's tasks; the signal must not
    /// reach tasks another session owns.
    #[tokio::test]
    async fn stopping_a_session_spares_other_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let state = tokio::sync::Mutex::new(crate::state::AppState::open(dir.path()).unwrap());
        let shell = crate::tools::shell::default_shell_id().to_string();
        let (session_a, session_b) = {
            let st = state.lock().await;
            (new_session(&st), new_session(&st))
        };

        spawn_background_task_detached(&state, &session_a, "sleep 30", &shell, dir.path(), None)
            .await
            .unwrap();
        spawn_background_task_detached(&state, &session_b, "sleep 30", &shell, dir.path(), None)
            .await
            .unwrap();

        let signalled = {
            let st = state.lock().await;
            st.background_tasks.stop_session_running(&session_a)
        };
        assert_eq!(
            signalled, 1,
            "exactly the deleted session's task is signalled"
        );

        // A is stopping, B keeps running — the signal did not fan out.
        let mut a_settled = false;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let st = state.lock().await;
            if st.background_tasks.running_count_for(&session_a) == 0 {
                a_settled = true;
                assert_eq!(
                    st.background_tasks.running_count_for(&session_b),
                    1,
                    "the other session's task must still be running"
                );
                break;
            }
        }
        assert!(
            a_settled,
            "the deleted session's task reaches a terminal state"
        );

        {
            let mut st = state.lock().await;
            st.shutdown();
        }
    }

    /// A task may not be started for a session that is already gone: it would
    /// belong to no visible container and outlive its owner.
    #[tokio::test]
    async fn spawning_for_a_deleted_session_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let state = tokio::sync::Mutex::new(crate::state::AppState::open(dir.path()).unwrap());
        let shell = crate::tools::shell::default_shell_id().to_string();
        let session_id = {
            let st = state.lock().await;
            let id = new_session(&st);
            crate::sessions::delete_session(&st.db, &id).unwrap();
            id
        };

        let refused = spawn_background_task_detached(
            &state,
            &session_id,
            "sleep 30",
            &shell,
            dir.path(),
            None,
        )
        .await
        .expect_err("a deleted session must not accept a background task");
        assert_eq!(refused.0, "TOOL_FAILED");
        assert!(
            refused.1.contains("no longer exists"),
            "the refusal must explain the missing session, got: {}",
            refused.1
        );

        let st = state.lock().await;
        assert_eq!(st.background_tasks.running_count(), 0);
    }
}
