//! Task classification, incremental ring output reads, and session-scoped stops.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BackgroundTaskKind {
    Yielded,
    Daemon,
}

fn slice_from_offset(
    ring: &VecDeque<String>,
    total_written: u64,
    offset: Option<u64>,
) -> (String, u64, bool) {
    let rendered = TaskShared::render(ring);
    let ring_len = rendered.len() as u64;
    let ring_start = total_written.saturating_sub(ring_len);
    let Some(requested) = offset else {
        return (rendered, total_written, false);
    };
    if requested < ring_start {
        return (rendered, total_written, true);
    }
    if requested >= total_written {
        return (String::new(), total_written, false);
    }
    let mut rel = (requested - ring_start) as usize;
    while rel < rendered.len() && !rendered.is_char_boundary(rel) {
        rel += 1;
    }
    (rendered[rel..].to_owned(), total_written, false)
}

pub async fn task_output_incremental(
    registry: &BackgroundTaskRegistry,
    id: &str,
    stdout_offset: Option<u64>,
    stderr_offset: Option<u64>,
) -> Result<Option<serde_json::Value>, String> {
    let Some(task) = registry.tasks.get(id) else {
        return Ok(None);
    };
    let shared = task.shared.lock().await;
    let (stdout, next_stdout, stdout_reset) =
        slice_from_offset(&shared.stdout, shared.stdout_total, stdout_offset);
    let (stderr, next_stderr, stderr_reset) =
        slice_from_offset(&shared.stderr, shared.stderr_total, stderr_offset);
    Ok(Some(serde_json::json!({
        "id": task.id,
        "kind": task.kind,
        "state": shared.state,
        "exitCode": shared.exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "stdoutOffset": next_stdout,
        "stderrOffset": next_stderr,
        "stdoutReset": stdout_reset,
        "stderrReset": stderr_reset,
        "reset": stdout_reset || stderr_reset,
        "truncated": shared.truncated,
    })))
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
