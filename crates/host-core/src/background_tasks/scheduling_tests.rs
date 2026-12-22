//! Unit and RPC integration tests for decoupled async background task scheduling:
//! yielded finite Bash auto-delivery, explicit daemon abnormal-only delivery,
//! 24h timeout bounds, incremental ring output, `backgroundJobs.output`,
//! dual Stop semantics, `backgroundContinuations.claimBatch`, and settings persistence.

use super::*;
use crate::background_tasks::continuations::ContinuationState;
use crate::rpc::handle_request;
use crate::sessions;
use crate::state::AppState;
use crate::tools::{
    effective_timeout_ms, validate_bash_timeout_ms, DEFAULT_BASH_TIMEOUT_MS, MAX_BASH_TIMEOUT_MS,
    MIN_BASH_TIMEOUT_MS, YIELDED_BASH_DEFAULT_TIMEOUT_MS,
};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use tokio::sync::mpsc;

struct RpcFixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    state: Arc<Mutex<AppState>>,
}

impl RpcFixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        fs::create_dir(&root).unwrap();
        let mut app = AppState::open(&dir.path().join("data")).unwrap();
        app.handshook = true;
        Self {
            _dir: dir,
            root,
            state: Arc::new(Mutex::new(app)),
        }
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value, crate::rpc::JsonRpcError> {
        handle_request(
            self.state.clone(),
            method,
            params,
            mpsc::unbounded_channel().0,
        )
        .await
    }

    async fn create_session(&self, mode: &str) -> String {
        let created = self
            .rpc(
                "session.create",
                json!({ "projectPath": self.root, "mode": mode }),
            )
            .await
            .unwrap();
        created["session"]["id"].as_str().unwrap().to_owned()
    }

    async fn begin_turn(&self, session_id: &str) -> String {
        let st = self.state.lock().await;
        sessions::begin_turn(&st.db, session_id, None, None).unwrap()
    }

    async fn end_turn(&self, turn_id: &str, reason: &str) {
        let st = self.state.lock().await;
        sessions::end_turn(&st.db, turn_id, reason, None, None, false).unwrap();
    }

    async fn register_yielded(
        &self,
        session_id: &str,
        turn_id: &str,
        command: &str,
        initial_stdout: &str,
        initial_stderr: &str,
    ) -> (BackgroundTask, watch::Receiver<bool>, Value) {
        yielded::register_yielded_task(
            &self.state,
            session_id,
            command,
            tools::shell::default_shell_id(),
            Instant::now(),
            None,
            [
                (initial_stdout.to_owned(), false),
                (initial_stderr.to_owned(), false),
            ],
            Some(turn_id),
        )
        .await
        .unwrap()
        .expect("yielded task should register for local Agent session")
    }

    async fn spawn_daemon(&self, session_id: &str, turn_id: &str, command: &str) -> String {
        spawn_background_task_with_continuation(
            &self.state,
            session_id,
            command,
            tools::shell::default_shell_id(),
            &self.root,
            None,
            Launch {
                source_turn: Some(turn_id),
                capture: None,
            },
        )
        .await
        .unwrap()
    }

    async fn wait_settled(&self, session_id: &str, task_id: &str) {
        let task = jobs::find(
            &self.state.lock().await.background_tasks,
            session_id,
            task_id,
        )
        .expect("task must exist");
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                jobs::wait(&task, 200).await;
                if jobs::snapshot(&task, false).await["state"] != "running" {
                    break;
                }
            }
        })
        .await
        .expect("daemon task must settle");
    }

    async fn continuation_state(&self, task_id: &str) -> Option<ContinuationState> {
        self.state
            .lock()
            .await
            .background_tasks
            .continuations
            .get(task_id)
            .map(|entry| entry.state)
    }
}

fn error_code(err: &crate::rpc::JsonRpcError) -> Option<&str> {
    err.data
        .as_ref()
        .and_then(|d| d.get("errorCode"))
        .and_then(Value::as_str)
}

#[tokio::test]
async fn snapshots_report_actual_registration_and_revocation_not_just_job_kind() {
    let fx = RpcFixture::new();
    let session = fx.create_session("agent").await;
    let turn = fx.begin_turn(&session).await;
    let (task, _receiver, launch) = fx.register_yielded(&session, &turn, "build", "", "").await;
    assert_eq!(launch["delivery"], "on_settle");
    let params = json!({"sessionId": session, "id": task.id});
    let list = fx.rpc("backgroundJobs.list", params.clone()).await.unwrap();
    assert_eq!(list["tasks"][0]["delivery"], "on_settle");
    let output = fx
        .rpc("backgroundJobs.output", params.clone())
        .await
        .unwrap();
    assert_eq!(output["delivery"], "on_settle");
    fx.state.lock().await.background_tasks.cancel_continuations(
        Some(&session),
        None,
        Some(&task.id),
    );
    let revoked = fx.rpc("backgroundJobs.output", params).await.unwrap();
    assert_eq!(revoked["delivery"], "none");
    fx.end_turn(&turn, "completed").await;
    let (_, _other, late) = fx.register_yielded(&session, &turn, "late", "", "").await;
    assert_eq!(late["delivery"], "none");
    assert!(!late["message"]
        .as_str()
        .unwrap()
        .contains("will be delivered"));
}

#[tokio::test]
async fn yielded_task_auto_registers_and_delivers_on_exited_failed_and_stopped() {
    let fx = RpcFixture::new();
    let session = fx.create_session("agent").await;
    let turn = fx.begin_turn(&session).await;

    let (task_ok, _stop_ok, snap_ok) = fx
        .register_yielded(&session, &turn, "build ok", "ok-out", "")
        .await;
    let (task_fail, _stop_fail, _snap_fail) = fx
        .register_yielded(&session, &turn, "build fail", "fail-out", "fail-err")
        .await;
    let (task_stop, _stop_stop, _snap_stop) = fx
        .register_yielded(&session, &turn, "long test", "partial-out", "")
        .await;

    assert_eq!(snap_ok["kind"], "yielded");
    assert_eq!(snap_ok["backgroundTaskId"], task_ok.id);
    assert!(snap_ok.get("exitCode").is_none());

    {
        let st = fx.state.lock().await;
        for id in [&task_ok.id, &task_fail.id, &task_stop.id] {
            let entry = &st.background_tasks.continuations[id];
            assert_eq!(entry.state, ContinuationState::Pending);
            assert!(
                !entry.on_abnormal_exit_only,
                "yielded finite tasks must deliver every terminal state"
            );
        }
    }

    task_ok
        .finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;
    task_fail
        .finish_yielded(BackgroundTaskState::Failed, Some(2), None)
        .await;
    task_stop
        .finish_yielded(BackgroundTaskState::Stopped, None, Some("stopped by user"))
        .await;

    // Not ready while originating turn is still running.
    let while_running = fx
        .rpc("backgroundContinuations.list", json!({}))
        .await
        .unwrap();
    assert_eq!(while_running["tasks"], json!([]));

    fx.end_turn(&turn, "completed").await;

    let ready = fx
        .rpc("backgroundContinuations.list", json!({}))
        .await
        .unwrap();
    let ready_ids: Vec<&str> = ready["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert_eq!(ready_ids.len(), 3);
    assert!(ready_ids.contains(&task_ok.id.as_str()));
    assert!(ready_ids.contains(&task_fail.id.as_str()));
    assert!(ready_ids.contains(&task_stop.id.as_str()));

    let next_turn = fx.begin_turn(&session).await;
    let claimed_ok = fx
        .rpc(
            "backgroundContinuations.claim",
            json!({ "sessionId": session, "id": task_ok.id, "turnId": next_turn }),
        )
        .await
        .unwrap();
    assert_eq!(claimed_ok["kind"], "yielded");
    assert_eq!(claimed_ok["state"], "exited");
    assert_eq!(claimed_ok["exitCode"], 0);
    assert_eq!(claimed_ok["stdout"], "ok-out");

    let claimed_fail = fx
        .rpc(
            "backgroundContinuations.claim",
            json!({ "sessionId": session, "id": task_fail.id, "turnId": next_turn }),
        )
        .await
        .unwrap();
    assert_eq!(claimed_fail["state"], "failed");
    assert_eq!(claimed_fail["exitCode"], 2);
    assert_eq!(claimed_fail["stderr"], "fail-err");

    let claimed_stop = fx
        .rpc(
            "backgroundContinuations.claim",
            json!({ "sessionId": session, "id": task_stop.id, "turnId": next_turn }),
        )
        .await
        .unwrap();
    assert_eq!(claimed_stop["state"], "stopped");
    assert!(claimed_stop["exitCode"].is_null());
    assert!(claimed_stop["stderr"]
        .as_str()
        .unwrap()
        .contains("stopped by user"));
}

#[tokio::test]
async fn explicit_daemon_delivers_only_on_abnormal_failure() {
    let fx = RpcFixture::new();
    let session = fx.create_session("agent").await;
    let turn = fx.begin_turn(&session).await;

    let (cmd_ok, cmd_fail, cmd_sleep) = if cfg!(windows) {
        (
            "[Console]::Out.Write('daemon-ok'); exit 0",
            "[Console]::Out.Write('daemon-out'); [Console]::Error.Write('daemon-crash'); exit 5",
            "Start-Sleep -Seconds 30",
        )
    } else {
        (
            "printf daemon-ok; exit 0",
            "printf daemon-out; printf daemon-crash >&2; exit 5",
            "sleep 30",
        )
    };

    let daemon_ok = fx.spawn_daemon(&session, &turn, cmd_ok).await;
    let daemon = fx
        .rpc(
            "backgroundJobs.output",
            json!({"sessionId": session, "id": daemon_ok}),
        )
        .await
        .unwrap();
    assert_eq!(daemon["delivery"], "on_failure");
    let daemon_fail = fx.spawn_daemon(&session, &turn, cmd_fail).await;
    let daemon_stopped = fx.spawn_daemon(&session, &turn, cmd_sleep).await;

    {
        let st = fx.state.lock().await;
        for id in [&daemon_ok, &daemon_fail, &daemon_stopped] {
            let task = &st.background_tasks.tasks[id];
            assert_eq!(task.kind, BackgroundTaskKind::Daemon);
            let entry = &st.background_tasks.continuations[id];
            assert_eq!(entry.state, ContinuationState::Pending);
            assert!(
                entry.on_abnormal_exit_only,
                "explicit daemons must only auto-deliver on abnormal failure"
            );
        }
    }

    fx.wait_settled(&session, &daemon_ok).await;
    fx.wait_settled(&session, &daemon_fail).await;

    let stop_res = fx
        .rpc(
            "backgroundTasks.stop",
            json!({ "id": daemon_stopped, "suppressDelivery": false }),
        )
        .await
        .unwrap();
    assert_eq!(stop_res["found"], true);
    fx.wait_settled(&session, &daemon_stopped).await;

    fx.end_turn(&turn, "completed").await;

    let ready = fx
        .rpc("backgroundContinuations.list", json!({}))
        .await
        .unwrap();
    let tasks = ready["tasks"].as_array().unwrap();
    assert_eq!(
        tasks.len(),
        1,
        "only Failed daemon should be ready: {tasks:?}"
    );
    assert_eq!(tasks[0]["id"], daemon_fail);
    assert_eq!(tasks[0]["sessionId"], session);

    assert_eq!(
        fx.continuation_state(&daemon_ok).await,
        Some(ContinuationState::Cancelled)
    );
    assert_eq!(
        fx.continuation_state(&daemon_stopped).await,
        Some(ContinuationState::Cancelled)
    );

    let next_turn = fx.begin_turn(&session).await;
    let claimed = fx
        .rpc(
            "backgroundContinuations.claim",
            json!({ "sessionId": session, "id": daemon_fail, "turnId": next_turn }),
        )
        .await
        .unwrap();
    assert_eq!(claimed["kind"], "daemon");
    assert_eq!(claimed["state"], "failed");
    assert_eq!(claimed["exitCode"], 5);
    assert_eq!(claimed["stdout"], "daemon-out");
    assert_eq!(claimed["stderr"], "daemon-crash");
}

#[test]
fn bash_timeout_constants_and_24h_bounds() {
    assert_eq!(YIELDED_BASH_DEFAULT_TIMEOUT_MS, 1_800_000);
    assert_eq!(MAX_BASH_TIMEOUT_MS, 86_400_000);

    assert_eq!(
        effective_timeout_ms("Bash", None),
        Some(DEFAULT_BASH_TIMEOUT_MS)
    );
    assert_eq!(
        effective_timeout_ms("Bash", Some(86_400_000)),
        Some(86_400_000)
    );
    assert_eq!(effective_timeout_ms("Read", None), None);

    assert!(validate_bash_timeout_ms(MIN_BASH_TIMEOUT_MS).is_ok());
    assert!(validate_bash_timeout_ms(86_400_000).is_ok());
    assert!(validate_bash_timeout_ms(MIN_BASH_TIMEOUT_MS - 1).is_err());
    assert!(validate_bash_timeout_ms(86_400_001).is_err());
}

#[tokio::test]
async fn incremental_output_reads_initial_and_deltas() {
    let fx = RpcFixture::new();
    let session = fx.create_session("agent").await;
    let turn = fx.begin_turn(&session).await;
    let (task, _stop_rx, _) = fx
        .register_yielded(&session, &turn, "echo hi", "line1\n", "err1\n")
        .await;

    // Initial full read from None and from explicit 0.
    let from_none = {
        let st = fx.state.lock().await;
        task_output_incremental(&st.background_tasks, &task.id, None, None)
            .await
            .unwrap()
            .unwrap()
    };
    let from_zero = {
        let st = fx.state.lock().await;
        task_output_incremental(&st.background_tasks, &task.id, Some(0), Some(0))
            .await
            .unwrap()
            .unwrap()
    };
    for snap in [&from_none, &from_zero] {
        assert_eq!(snap["kind"], "yielded");
        assert_eq!(snap["state"], "running");
        assert_eq!(snap["stdout"], "line1\n");
        assert_eq!(snap["stderr"], "err1\n");
        assert_eq!(snap["stdoutOffset"], 6);
        assert_eq!(snap["stderrOffset"], 5);
        assert_eq!(snap["reset"], false);
        assert_eq!(snap["truncated"], false);
    }

    // Append more output and verify incremental delta via both helper and RPC.
    task.append_yielded_output(true, "line2\n", false).await;
    task.append_yielded_output(false, "err2\n", false).await;

    let delta = fx
        .rpc(
            "backgroundTasks.output",
            json!({ "id": task.id, "stdoutOffset": 6, "stderrOffset": 5 }),
        )
        .await
        .unwrap();
    assert_eq!(delta["stdout"], "line2\n");
    assert_eq!(delta["stderr"], "err2\n");
    assert_eq!(delta["stdoutOffset"], 12);
    assert_eq!(delta["stderrOffset"], 10);
    assert_eq!(delta["reset"], false);

    // Subsequent read at current offsets and beyond total returns empty without reset.
    let at_end = {
        let st = fx.state.lock().await;
        task_output_incremental(&st.background_tasks, &task.id, Some(12), Some(10))
            .await
            .unwrap()
            .unwrap()
    };
    assert_eq!(at_end["stdout"], "");
    assert_eq!(at_end["stderr"], "");
    assert_eq!(at_end["stdoutOffset"], 12);
    assert_eq!(at_end["stderrOffset"], 10);
    assert_eq!(at_end["reset"], false);

    let beyond_end = {
        let st = fx.state.lock().await;
        task_output_incremental(&st.background_tasks, &task.id, Some(999), Some(999))
            .await
            .unwrap()
            .unwrap()
    };
    assert_eq!(beyond_end["stdout"], "");
    assert_eq!(beyond_end["stderr"], "");
    assert_eq!(beyond_end["stdoutOffset"], 12);
    assert_eq!(beyond_end["stderrOffset"], 10);
    assert_eq!(beyond_end["reset"], false);
}

#[tokio::test]
async fn incremental_output_handles_multibyte_utf8_boundaries_without_panicking() {
    let mut registry = BackgroundTaskRegistry::default();
    let (task, _stop_rx) = register_task(
        &mut registry,
        "session-utf8",
        "utf8-fixture",
        "bash",
        BackgroundTaskKind::Yielded,
        Instant::now(),
    );
    let payload = "你好世界🚀🔥";
    assert_eq!(payload.len(), 20); // 4 * 3 bytes + 2 * 4 bytes
    {
        let mut shared = task.shared.lock().await;
        shared.push_stdout(payload);
        shared.push_stderr(payload);
    }

    for byte_offset in 0..=(payload.len() as u64) {
        let out =
            task_output_incremental(&registry, &task.id, Some(byte_offset), Some(byte_offset))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(out["reset"], false);
        assert_eq!(out["stdoutOffset"], payload.len() as u64);
        assert_eq!(out["stderrOffset"], payload.len() as u64);
        let stdout = out["stdout"].as_str().unwrap();
        let stderr = out["stderr"].as_str().unwrap();
        assert_eq!(stdout, stderr);
        assert!(payload.ends_with(stdout));
    }

    // Offset 1 falls inside 3-byte '你' (0..3) -> advances cleanly to '好'.
    let mid_cjk = task_output_incremental(&registry, &task.id, Some(1), Some(2))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(mid_cjk["stdout"], "好世界🚀🔥");
    assert_eq!(mid_cjk["stderr"], "好世界🚀🔥");

    // Offset 13 falls inside 4-byte '🚀' (12..16) -> advances cleanly to '🔥'.
    let mid_emoji = task_output_incremental(&registry, &task.id, Some(13), Some(15))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(mid_emoji["stdout"], "🔥");
    assert_eq!(mid_emoji["stderr"], "🔥");
}

#[tokio::test]
async fn incremental_output_detects_ring_wrap_and_recovers() {
    let mut registry = BackgroundTaskRegistry::default();
    let (task, _stop_rx) = register_task(
        &mut registry,
        "session-wrap",
        "noisy-command",
        "bash",
        BackgroundTaskKind::Daemon,
        Instant::now(),
    );

    let chunk_size = 64 * 1024;
    let total_chunks = 6usize; // 384 KiB > 256 KiB RING_MAX_BYTES
    {
        let mut shared = task.shared.lock().await;
        for i in 0..total_chunks {
            let marker = char::from(b'A' + i as u8);
            let chunk = marker.to_string().repeat(chunk_size);
            if shared.push_stdout(&chunk) {
                shared.truncated = true;
            }
        }
    }

    // Offset 1024 was evicted when the ring wrapped -> must report reset: true.
    let wrapped = task_output_incremental(&registry, &task.id, Some(1024), Some(0))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(wrapped["reset"], true);
    assert_eq!(wrapped["truncated"], true);
    let expected_total = (chunk_size * total_chunks) as u64;
    assert_eq!(wrapped["stdoutOffset"], expected_total);
    let rendered = wrapped["stdout"].as_str().unwrap();
    assert!(rendered.len() <= RING_MAX_BYTES);
    assert!(rendered.ends_with(&"F".repeat(16)));
    assert!(!rendered.contains('A'));

    // Subsequent read from recovered offset returns only new bytes with reset: false.
    {
        let mut shared = task.shared.lock().await;
        shared.push_stdout("after-recovery");
    }
    let recovered = task_output_incremental(&registry, &task.id, Some(expected_total), Some(0))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered["reset"], false);
    assert_eq!(recovered["stdout"], "after-recovery");
    assert_eq!(
        recovered["stdoutOffset"],
        expected_total + "after-recovery".len() as u64
    );

    // Independent stderr ring wrap also sets reset: true even when stdout is current.
    let current_stdout = recovered["stdoutOffset"].as_u64().unwrap();
    {
        let mut shared = task.shared.lock().await;
        for _ in 0..total_chunks {
            if shared.push_stderr(&"E".repeat(chunk_size)) {
                shared.truncated = true;
            }
        }
    }
    let stderr_wrapped =
        task_output_incremental(&registry, &task.id, Some(current_stdout), Some(0))
            .await
            .unwrap()
            .unwrap();
    assert_eq!(stderr_wrapped["reset"], true);
    assert_eq!(stderr_wrapped["stdout"], "");
    assert!(stderr_wrapped["stderr"].as_str().unwrap().len() <= RING_MAX_BYTES);
    assert_eq!(stderr_wrapped["stderrOffset"], expected_total);
}

#[tokio::test]
async fn background_jobs_output_rpc_is_immediate_and_session_isolated() {
    let fx = RpcFixture::new();
    let session_a = fx.create_session("agent").await;
    let session_b = fx.create_session("agent").await;
    let session_plan = fx.create_session("plan").await;
    let turn_a = fx.begin_turn(&session_a).await;

    let (running_task, _stop_run, _) = fx
        .register_yielded(&session_a, &turn_a, "watch server", "running-log\n", "")
        .await;
    let (settled_task, _stop_done, _) = fx
        .register_yielded(&session_a, &turn_a, "echo done", "done-out\n", "done-err\n")
        .await;
    settled_task
        .finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;

    let started = Instant::now();
    let live = fx
        .rpc(
            "backgroundJobs.output",
            json!({ "sessionId": session_a, "id": running_task.id }),
        )
        .await
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "backgroundJobs.output must be an immediate non-blocking snapshot"
    );
    assert_eq!(live["kind"], "yielded");
    assert_eq!(live["state"], "running");
    assert_eq!(live["stdout"], "running-log\n");

    let settled = fx
        .rpc(
            "backgroundJobs.output",
            json!({ "sessionId": session_a, "id": settled_task.id }),
        )
        .await
        .unwrap();
    assert_eq!(settled["state"], "exited");
    assert_eq!(settled["exitCode"], 0);
    assert_eq!(settled["stdout"], "done-out\n");
    assert_eq!(settled["stderr"], "done-err\n");

    // Cross-session access must fail with NOT_FOUND.
    let foreign_err = fx
        .rpc(
            "backgroundJobs.output",
            json!({ "sessionId": session_b, "id": running_task.id }),
        )
        .await
        .unwrap_err();
    assert_eq!(foreign_err.code, 1007);
    assert_eq!(error_code(&foreign_err), Some("NOT_FOUND"));

    // Non-Agent mode session must be refused with PERMISSION_DENIED.
    let plan_err = fx
        .rpc(
            "backgroundJobs.output",
            json!({ "sessionId": session_plan, "id": running_task.id }),
        )
        .await
        .unwrap_err();
    assert_eq!(plan_err.code, 1001);
    assert_eq!(error_code(&plan_err), Some("PERMISSION_DENIED"));
}

#[tokio::test]
async fn dual_stop_single_task_default_preserves_continuation_while_suppress_cancels() {
    let fx = RpcFixture::new();
    let session = fx.create_session("agent").await;
    let turn = fx.begin_turn(&session).await;

    let (task_keep, stop_rx_keep, _) = fx
        .register_yielded(&session, &turn, "npm test", "running tests", "")
        .await;
    let (task_suppress, stop_rx_suppress, _) = fx
        .register_yielded(&session, &turn, "npm build", "building", "")
        .await;

    // Default suppressDelivery = false: stops task, keeps continuation pending.
    let res_keep = fx
        .rpc("backgroundTasks.stop", json!({ "id": task_keep.id }))
        .await
        .unwrap();
    assert_eq!(res_keep["ok"], true);
    assert_eq!(res_keep["found"], true);
    assert!(*stop_rx_keep.borrow());
    assert_eq!(
        fx.continuation_state(&task_keep.id).await,
        Some(ContinuationState::Pending)
    );

    // Explicit suppressDelivery = true: stops task AND cancels continuation.
    let res_suppress = fx
        .rpc(
            "backgroundTasks.stop",
            json!({ "id": task_suppress.id, "suppressDelivery": true }),
        )
        .await
        .unwrap();
    assert_eq!(res_suppress["ok"], true);
    assert_eq!(res_suppress["found"], true);
    assert!(*stop_rx_suppress.borrow());
    assert_eq!(
        fx.continuation_state(&task_suppress.id).await,
        Some(ContinuationState::Cancelled)
    );

    task_keep
        .finish_yielded(BackgroundTaskState::Stopped, None, Some("stopped"))
        .await;
    task_suppress
        .finish_yielded(BackgroundTaskState::Stopped, None, Some("stopped"))
        .await;
    fx.end_turn(&turn, "completed").await;

    let ready = fx
        .rpc("backgroundContinuations.list", json!({}))
        .await
        .unwrap();
    let tasks = ready["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["id"], task_keep.id);

    let next_turn = fx.begin_turn(&session).await;
    let claimed = fx
        .rpc(
            "backgroundContinuations.claim",
            json!({ "sessionId": session, "id": task_keep.id, "turnId": next_turn }),
        )
        .await
        .unwrap();
    assert_eq!(claimed["state"], "stopped");
}

#[tokio::test]
async fn stop_session_isolates_target_session_and_suppresses_continuations() {
    let fx = RpcFixture::new();
    let session_a = fx.create_session("agent").await;
    let session_b = fx.create_session("agent").await;
    let turn_a = fx.begin_turn(&session_a).await;
    let turn_b = fx.begin_turn(&session_b).await;

    let (task_a1, stop_a1, _) = fx.register_yielded(&session_a, &turn_a, "a1", "", "").await;
    let (task_a2, stop_a2, _) = fx.register_yielded(&session_a, &turn_a, "a2", "", "").await;
    let (task_b1, stop_b1, _) = fx.register_yielded(&session_b, &turn_b, "b1", "", "").await;
    let (task_b2, stop_b2, _) = fx.register_yielded(&session_b, &turn_b, "b2", "", "").await;

    let stopped = fx
        .rpc(
            "backgroundTasks.stopSession",
            json!({ "sessionId": session_a, "suppressDelivery": true }),
        )
        .await
        .unwrap();
    assert_eq!(stopped["ok"], true);
    assert_eq!(stopped["stopped"], 2);

    assert!(*stop_a1.borrow());
    assert!(*stop_a2.borrow());
    assert!(!*stop_b1.borrow());
    assert!(!*stop_b2.borrow());

    assert_eq!(
        fx.continuation_state(&task_a1.id).await,
        Some(ContinuationState::Cancelled)
    );
    assert_eq!(
        fx.continuation_state(&task_a2.id).await,
        Some(ContinuationState::Cancelled)
    );
    assert_eq!(
        fx.continuation_state(&task_b1.id).await,
        Some(ContinuationState::Pending)
    );
    assert_eq!(
        fx.continuation_state(&task_b2.id).await,
        Some(ContinuationState::Pending)
    );

    task_a1
        .finish_yielded(BackgroundTaskState::Stopped, None, None)
        .await;
    task_a2
        .finish_yielded(BackgroundTaskState::Stopped, None, None)
        .await;
    task_b1
        .finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;
    task_b2
        .finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;
    fx.end_turn(&turn_a, "aborted").await;
    fx.end_turn(&turn_b, "completed").await;

    let ready = fx
        .rpc("backgroundContinuations.list", json!({}))
        .await
        .unwrap();
    let tasks = ready["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 2);
    for entry in tasks {
        assert_eq!(entry["sessionId"], session_b);
    }
}

#[tokio::test]
async fn claim_batch_atomically_claims_multiple_tasks_and_rejects_duplicate_claims() {
    let fx = RpcFixture::new();
    let session_a = fx.create_session("agent").await;
    let session_b = fx.create_session("agent").await;
    let turn_a = fx.begin_turn(&session_a).await;
    let turn_b = fx.begin_turn(&session_b).await;

    let (a1, _, _) = fx
        .register_yielded(&session_a, &turn_a, "cmd-a1", "out-a1", "")
        .await;
    let (a2, _, _) = fx
        .register_yielded(&session_a, &turn_a, "cmd-a2", "out-a2", "")
        .await;
    let (a3_running, _, _) = fx
        .register_yielded(&session_a, &turn_a, "cmd-a3", "out-a3", "")
        .await;
    let (b1, _, _) = fx
        .register_yielded(&session_b, &turn_b, "cmd-b1", "out-b1", "")
        .await;

    a1.finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;
    a2.finish_yielded(BackgroundTaskState::Failed, Some(1), None)
        .await;
    b1.finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;
    fx.end_turn(&turn_a, "completed").await;
    fx.end_turn(&turn_b, "completed").await;

    let next_a = fx.begin_turn(&session_a).await;
    let batch = fx
        .rpc(
            "backgroundContinuations.claimBatch",
            json!({
                "sessionId": session_a,
                "ids": [a1.id, a2.id, a3_running.id, b1.id],
                "turnId": next_a
            }),
        )
        .await
        .unwrap();
    let jobs_claimed = batch["jobs"].as_array().unwrap();
    assert_eq!(jobs_claimed.len(), 2);
    let claimed_ids: Vec<&str> = jobs_claimed
        .iter()
        .map(|job| job["job"]["id"].as_str().unwrap())
        .collect();
    assert!(claimed_ids.contains(&a1.id.as_str()));
    assert!(claimed_ids.contains(&a2.id.as_str()));

    assert_eq!(
        fx.continuation_state(&a1.id).await,
        Some(ContinuationState::Started)
    );
    assert_eq!(
        fx.continuation_state(&a2.id).await,
        Some(ContinuationState::Started)
    );
    assert_eq!(
        fx.continuation_state(&a3_running.id).await,
        Some(ContinuationState::Pending)
    );
    assert_eq!(
        fx.continuation_state(&b1.id).await,
        Some(ContinuationState::Pending)
    );

    // Duplicate claimBatch and duplicate single claim must both fail.
    let dup_batch = fx
        .rpc(
            "backgroundContinuations.claimBatch",
            json!({
                "sessionId": session_a,
                "ids": [a1.id, a2.id],
                "turnId": next_a
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(dup_batch.code, 1001);
    assert_eq!(error_code(&dup_batch), Some("PERMISSION_DENIED"));

    let dup_single = fx
        .rpc(
            "backgroundContinuations.claim",
            json!({ "sessionId": session_a, "id": a1.id, "turnId": next_a }),
        )
        .await
        .unwrap_err();
    assert_eq!(dup_single.code, 1001);
    assert_eq!(error_code(&dup_single), Some("PERMISSION_DENIED"));

    // Omitting `ids` claims all remaining ready tasks for session_a without touching session_b.
    a3_running
        .finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;
    let auto_batch = fx
        .rpc(
            "backgroundContinuations.claimBatch",
            json!({ "sessionId": session_a, "turnId": next_a }),
        )
        .await
        .unwrap();
    let auto_jobs = auto_batch["jobs"].as_array().unwrap();
    assert_eq!(auto_jobs.len(), 1);
    assert_eq!(auto_jobs[0]["job"]["id"], a3_running.id);
    assert_eq!(
        fx.continuation_state(&b1.id).await,
        Some(ContinuationState::Pending)
    );
}

#[tokio::test]
async fn settings_update_without_continuation_flag_preserves_pending_continuations() {
    let fx = RpcFixture::new();
    let session = fx.create_session("agent").await;
    let turn = fx.begin_turn(&session).await;

    let (task, _, _) = fx
        .register_yielded(&session, &turn, "cargo check", "ok", "")
        .await;
    assert_eq!(
        fx.continuation_state(&task.id).await,
        Some(ContinuationState::Pending)
    );

    // Saving settings with backgroundJobContinuationEnabled omitted (None)
    // must NOT cancel pending continuations.
    fx.rpc("settings.set", json!({ "language": "en" }))
        .await
        .unwrap();
    assert_eq!(
        fx.continuation_state(&task.id).await,
        Some(ContinuationState::Pending)
    );

    // Explicit `true` also preserves pending continuations.
    fx.rpc(
        "settings.set",
        json!({ "backgroundJobContinuationEnabled": true }),
    )
    .await
    .unwrap();
    assert_eq!(
        fx.continuation_state(&task.id).await,
        Some(ContinuationState::Pending)
    );

    task.finish_yielded(BackgroundTaskState::Exited, Some(0), None)
        .await;
    fx.end_turn(&turn, "completed").await;

    let ready_before = fx
        .rpc("backgroundContinuations.list", json!({}))
        .await
        .unwrap();
    assert_eq!(ready_before["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(ready_before["tasks"][0]["id"], task.id);

    // Only explicit `false` cancels pending continuations.
    fx.rpc(
        "settings.set",
        json!({ "backgroundJobContinuationEnabled": false }),
    )
    .await
    .unwrap();
    assert_eq!(
        fx.continuation_state(&task.id).await,
        Some(ContinuationState::Cancelled)
    );
    let ready_after = fx
        .rpc("backgroundContinuations.list", json!({}))
        .await
        .unwrap();
    assert_eq!(ready_after["tasks"], json!([]));
}
