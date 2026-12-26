use super::*;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

fn task_with_id(id: &str, started_at: Instant, state: BackgroundTaskState) -> BackgroundTask {
    let (stop, _) = tokio::sync::watch::channel(false);
    let (settled, _) = tokio::sync::watch::channel(None);
    BackgroundTask {
        id: id.to_string(),
        session_id: "session-order".into(),
        command: format!("echo {id}"),
        command_shell_id: "bash".into(),
        kind: BackgroundTaskKind::Daemon,
        started_at,
        shared: Arc::new(tokio::sync::Mutex::new(TaskShared {
            state,
            artifact_failed: false,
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

#[test]
fn summaries_break_equal_start_times_by_later_registration() {
    let mut registry = BackgroundTaskRegistry::default();
    let now = Instant::now();
    // IDs are again opposite to registration order so random-UUID tie-breaking
    // cannot accidentally satisfy the assertion.
    let earlier = task_with_id("zzz-earlier", now, BackgroundTaskState::Running);
    let later = task_with_id("aaa-later", now, BackgroundTaskState::Running);
    for task in [earlier, later] {
        registry.order.push(task.id.clone());
        registry.tasks.insert(task.id.clone(), task);
    }
    let ids: Vec<String> = registry
        .summaries()
        .into_iter()
        .map(|summary| summary.id)
        .collect();
    assert_eq!(ids, ["aaa-later", "zzz-earlier"]);
}
