//! Task classification, incremental ring output reads, and session-scoped stops.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BackgroundTaskKind {
    Yielded,
    Daemon,
}

pub(super) fn suffix(ring: &VecDeque<String>, bytes: usize) -> String {
    if bytes == 0 {
        return String::new();
    }
    let mut remaining = bytes;
    let mut first = ring.len();
    let mut start = 0;
    for chunk in ring.iter().rev() {
        first -= 1;
        if remaining <= chunk.len() {
            start = chunk.len() - remaining;
            while !chunk.is_char_boundary(start) {
                start += 1;
            }
            break;
        }
        remaining -= chunk.len();
    }
    let mut result = String::with_capacity(bytes);
    for chunk in ring.range(first..) {
        result.push_str(&chunk[start..]);
        start = 0;
    }
    result
}

fn slice_from_offset(
    ring: &VecDeque<String>,
    retained: usize,
    total_written: u64,
    offset: Option<u64>,
) -> (String, u64, bool) {
    let oldest = total_written.saturating_sub(retained as u64);
    let requested = offset.unwrap_or(oldest);
    let count = total_written.saturating_sub(requested.max(oldest));
    (
        suffix(ring, count as usize),
        total_written,
        requested < oldest,
    )
}

pub(crate) async fn read_output(
    task: &BackgroundTask,
    stdout_offset: Option<u64>,
    stderr_offset: Option<u64>,
) -> serde_json::Value {
    let shared = task.shared.lock().await;
    let (stdout, next_stdout, stdout_reset) = slice_from_offset(
        &shared.stdout,
        shared.stdout_bytes,
        shared.stdout_total,
        stdout_offset,
    );
    let (stderr, next_stderr, stderr_reset) = slice_from_offset(
        &shared.stderr,
        shared.stderr_bytes,
        shared.stderr_total,
        stderr_offset,
    );
    let (state, exit_code, truncated) = (shared.state, shared.exit_code, shared.truncated);
    drop(shared);
    serde_json::json!({
        "id": task.id,
        "kind": task.kind,
        "state": state,
        "exitCode": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "stdoutOffset": next_stdout,
        "stderrOffset": next_stderr,
        "stdoutReset": stdout_reset,
        "stderrReset": stderr_reset,
        "reset": stdout_reset || stderr_reset,
        "truncated": truncated,
    })
}

pub fn stop_session_tasks(
    registry: &mut BackgroundTaskRegistry,
    session_id: &str,
    suppress_delivery: bool,
) -> usize {
    if suppress_delivery {
        registry.cancel_continuations(Some(session_id), None, None);
    }
    registry.stop_session_running(session_id)
}

pub(super) async fn drain_pipe<R>(
    pipe: Option<R>,
    is_stdout: bool,
    tx: tokio::sync::mpsc::Sender<(bool, Vec<u8>)>,
) -> std::io::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let Some(mut pipe) = pipe else { return Ok(()) };
    let mut buffer = [0u8; 8192];
    loop {
        match pipe.read(&mut buffer).await? {
            0 => break,
            read => {
                if tx.send((is_stdout, buffer[..read].to_vec())).await.is_err() {
                    break;
                }
            }
        }
    }
    Ok(())
}

impl BackgroundTaskRegistry {
    pub(super) fn prune_finished(&mut self) {
        let finished: Vec<String> =
            self.order
                .iter()
                .filter(|id| {
                    !self.continuations.get(*id).is_some_and(|entry| {
                        entry.state == continuations::ContinuationState::Pending
                    }) && self
                        .tasks
                        .get(*id)
                        .is_some_and(|task| !BackgroundTaskRegistry::is_running(task))
                })
                .cloned()
                .collect();
        if finished.len() <= FINISHED_TASK_HISTORY {
            return;
        }
        for id in &finished[..finished.len() - FINISHED_TASK_HISTORY] {
            self.order.retain(|existing| existing != id);
            self.tasks.remove(id);
            self.continuations.remove(id);
        }
    }
}

#[cfg(test)]
#[path = "scheduling_tests.rs"]
mod scheduling_tests;
