//! `modes.*` through the real RPC entry point: configure with a snapshot,
//! run gates through `tools.execute`, the Host-turn permission cap, the
//! notification stream, legacy Goal activation and startup recovery.

use std::fs;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::super::handle_request;
use crate::sessions;
use crate::state::AppState;

struct Harness {
    _dir: tempfile::TempDir,
    data_dir: std::path::PathBuf,
    state: Arc<Mutex<AppState>>,
    tx: mpsc::UnboundedSender<String>,
    rx: mpsc::UnboundedReceiver<String>,
    session_id: String,
}

impl Harness {
    fn new(mode: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_path_buf();
        let project = dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Modes".into()),
            Some(mode.into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        Self {
            _dir: dir,
            data_dir,
            state: Arc::new(Mutex::new(app_state)),
            tx,
            rx,
            session_id: session.id,
        }
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
        handle_request(self.state.clone(), method, params, self.tx.clone())
            .await
            .map_err(|error| serde_json::to_value(error).unwrap())
    }

    fn mode_events(&mut self) -> Vec<Value> {
        let mut events = Vec::new();
        while let Ok(line) = self.rx.try_recv() {
            let note: Value = serde_json::from_str(line.trim()).unwrap();
            if note["method"] == "modes.changed" {
                events.push(note["params"].clone());
            }
        }
        events
    }

    async fn configure(&self, mode: &str, snapshot: Option<Value>) -> Result<Value, Value> {
        let mut params = json!({
            "id": self.session_id,
            "mode": mode,
            "permissionMode": "auto",
        });
        if let Some(snapshot) = snapshot {
            params["modeSnapshot"] = snapshot;
        }
        self.call("session.configure", params).await
    }

    async fn start(&self, turn: &str) -> Value {
        self.call(
            "modes.start",
            json!({ "sessionId": self.session_id, "input": "go", "turnId": turn }),
        )
        .await
        .unwrap()
    }

    async fn bash(
        &self,
        call_id: &str,
        command: &str,
        gate: Option<Value>,
    ) -> Result<Value, Value> {
        let shell = crate::tools::shell::default_shell_id();
        let mut params = json!({
            "sessionId": self.session_id,
            "toolCallId": call_id,
            "toolName": "Bash",
            "args": { "command": command },
            "expectedCommandShellId": shell,
            "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(shell),
            "mode": "agent"
        });
        if let Some(gate) = gate {
            params["modeGate"] = gate;
        }
        self.call("tools.execute", params).await
    }
}

#[cfg(windows)]
const PASS: &str = "[Console]::Out.Write('gate-ok')";
#[cfg(not(windows))]
const PASS: &str = "printf gate-ok";
const FAIL: &str = "exit 3";

fn run_gate(command: &str, retries: i64) -> Value {
    json!({ "kind": "run", "command": command, "timeoutMinutes": 1, "onFail": { "retries": retries } })
}

fn checks() -> Value {
    json!({
        "version": 1, "id": "checks", "label": "Checks", "description": "", "permission": "agent",
        "prompt": "", "source": "user", "artifacts": [],
        "budget": { "maxTurns": 20, "maxTokens": null }, "returnTo": "agent",
        "stages": [
            { "id": "build", "permission": "agent", "exit": [run_gate(PASS, 0)], "next": "verify" },
            { "id": "verify", "permission": "agent", "exit": [run_gate(FAIL, 0)] }
        ]
    })
}

fn error_code(error: &Value) -> &str {
    error["data"]["errorCode"].as_str().unwrap_or_default()
}

#[tokio::test]
async fn run_gates_use_the_exit_code_tools_execute_recorded() {
    let mut h = Harness::new("agent");
    h.configure("checks", Some(checks())).await.unwrap();
    let started = h.start("t1").await;
    assert_eq!(started["claimed"], true);
    assert_eq!(started["enteredStage"], true);
    assert_eq!(started["definition"]["id"], "checks");
    let run_id = started["run"]["id"].as_str().unwrap().to_string();
    let events = h.mode_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["sessionId"], h.session_id);
    assert_eq!(events[0]["run"]["id"], run_id.as_str());

    let gate = json!({ "runId": run_id, "gateIndex": 0 });
    // Nothing is pending yet: the gate call is refused without running.
    let early = h.bash("early", PASS, Some(gate.clone())).await.unwrap_err();
    assert_eq!(error_code(&early), "MODE_GATE_MISMATCH");

    let outcome = h
        .call(
            "modes.completeStage",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t1", "summary": "built" }),
        )
        .await
        .unwrap();
    assert_eq!(outcome["status"], "run");
    assert_eq!(outcome["command"], PASS);
    assert_eq!(outcome["timeoutMinutes"], 1);

    let altered = h
        .bash("altered", "echo different", Some(gate.clone()))
        .await
        .unwrap_err();
    assert_eq!(error_code(&altered), "MODE_GATE_MISMATCH");
    let missing = h
        .call(
            "modes.gateResult",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t1", "gateIndex": 0, "toolCallId": "altered" }),
        )
        .await
        .unwrap_err();
    assert_eq!(error_code(&missing), "MODE_GATE_RESULT_MISSING");

    let ran = h.bash("gate-0", PASS, Some(gate)).await.unwrap();
    assert_eq!(ran["ok"], true);
    let advanced = h
        .call(
            "modes.gateResult",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t1", "gateIndex": 0, "toolCallId": "gate-0" }),
        )
        .await
        .unwrap();
    assert_eq!(advanced["status"], "advanced");
    assert_eq!(advanced["nextStageId"], "verify");
    // Consumed once.
    let replay = h
        .call(
            "modes.gateResult",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t1", "gateIndex": 0, "toolCallId": "gate-0" }),
        )
        .await
        .unwrap_err();
    assert_eq!(error_code(&replay), "MODE_GATE_MISMATCH");

    let settled = h
        .call(
            "modes.settleTurn",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t1", "tokens": 10, "outcome": "completed" }),
        )
        .await
        .unwrap();
    assert_eq!(settled["continue"], true);
    let revision = settled["run"]["revision"].as_i64().unwrap();
    let claimed = h
        .call(
            "modes.claimTurn",
            json!({ "sessionId": h.session_id, "runId": run_id, "expectedRevision": revision, "turnId": "t2", "origin": "host" }),
        )
        .await
        .unwrap();
    assert_eq!(claimed["claimed"], true);
    assert_eq!(claimed["enteredStage"], true);
    let verify = h
        .call(
            "modes.completeStage",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t2", "summary": "verify" }),
        )
        .await
        .unwrap();
    assert_eq!(verify["status"], "run");
    // Host-origin continuations use accept-edits even in an Auto session.
    // Resolve the real permission request instead of leaving this test waiting.
    let state = h.state.clone();
    let tx = h.tx.clone();
    let shell = crate::tools::shell::default_shell_id();
    let execute = tokio::spawn(handle_request(
        state,
        "tools.execute",
        json!({
            "sessionId": h.session_id, "turnId": "t2", "toolCallId": "gate-1",
            "toolName": "Bash", "args": { "command": FAIL }, "mode": "agent",
            "expectedCommandShellId": shell,
            "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(shell),
            "modeGate": { "runId": run_id, "gateIndex": 0 }
        }),
        tx,
    ));
    let mut observed_mode_events = Vec::new();
    let approval = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let line = h.rx.recv().await.expect("permission stream remains open");
            let event: Value = serde_json::from_str(&line).unwrap();
            if event["method"] == "modes.changed" {
                observed_mode_events.push(event["params"].clone());
            }
            if event["method"] == "permissions.request" {
                break event;
            }
        }
    })
    .await
    .expect("host continuation must request approval");
    h.call(
        "permissions.resolve",
        json!({
            "requestId": approval["params"]["requestId"], "decision": "allow-once"
        }),
    )
    .await
    .unwrap();
    let failed = tokio::time::timeout(std::time::Duration::from_secs(10), execute)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(failed["ok"], false);
    let blocked = h
        .call(
            "modes.gateResult",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t2", "gateIndex": 0, "toolCallId": "gate-1" }),
        )
        .await
        .unwrap();
    assert_eq!(blocked["status"], "blocked");
    assert!(blocked["message"]
        .as_str()
        .unwrap()
        .contains("exited with code 3"));
    assert_eq!(blocked["run"]["state"], "waiting");
    assert_eq!(blocked["run"]["waitReason"], "retries");
    observed_mode_events.extend(h.mode_events());
    assert!(observed_mode_events.len() >= 6);

    let got = h
        .call("modes.get", json!({ "sessionId": h.session_id }))
        .await
        .unwrap();
    assert_eq!(got["run"]["id"], run_id.as_str());
}

#[tokio::test]
async fn host_started_turns_are_capped_at_accept_edits() {
    let h = Harness::new("agent");
    let def = json!({
        "version": 1, "id": "grind", "label": "Grind", "description": "", "permission": "agent",
        "prompt": "", "source": "user", "artifacts": [],
        "budget": { "maxTurns": 20, "maxTokens": null }, "returnTo": "agent",
        "stages": [{ "id": "work", "permission": "agent", "loop": true, "exit": [] }]
    });
    h.configure("grind", Some(def)).await.unwrap();
    let evaluate = || {
        h.call(
            "permissions.evaluate",
            json!({ "sessionId": h.session_id, "toolName": "Bash", "args": { "command": "ls" } }),
        )
    };
    let started = h.start("t1").await;
    // A user turn keeps the session's `auto`.
    assert!(!evaluate().await.unwrap()["decision"].is_null());
    let run_id = started["run"]["id"].as_str().unwrap().to_string();
    let settled = h
        .call(
            "modes.settleTurn",
            json!({ "sessionId": h.session_id, "runId": run_id, "turnId": "t1", "tokens": 0, "outcome": "completed" }),
        )
        .await
        .unwrap();
    assert_eq!(settled["continue"], true);
    let claimed = h
        .call(
            "modes.claimTurn",
            json!({
                "sessionId": h.session_id, "runId": run_id,
                "expectedRevision": settled["run"]["revision"], "turnId": "t2", "origin": "host"
            }),
        )
        .await
        .unwrap();
    assert_eq!(claimed["claimed"], true);
    assert_eq!(claimed["run"]["activeOrigin"], "host");
    // Nobody watches a continuation: Bash prompts again under accept-edits.
    assert!(evaluate().await.unwrap()["decision"].is_null());
}

#[tokio::test]
async fn configure_validates_the_mode_snapshot() {
    let h = Harness::new("agent");
    let required = h.configure("custom", None).await.unwrap_err();
    assert_eq!(error_code(&required), "MODE_SNAPSHOT_REQUIRED");
    assert_eq!(required["code"], 1002);
    let mut bad = checks();
    bad["stages"][0]["exit"][0]["timeoutMinutes"] = json!(600);
    let invalid = h.configure("checks", Some(bad)).await.unwrap_err();
    assert_eq!(error_code(&invalid), "MODE_SNAPSHOT_INVALID");
    assert_eq!(invalid["code"], 1002);
    let mismatched = h.configure("other", Some(checks())).await.unwrap_err();
    assert_eq!(error_code(&mismatched), "MODE_SNAPSHOT_INVALID");

    let configured = h.configure("checks", Some(checks())).await.unwrap();
    assert_eq!(configured["session"]["mode"], "checks");
    let st = h.state.lock().await;
    assert_eq!(
        sessions::session_mode(&st.db, &h.session_id)
            .unwrap()
            .as_deref(),
        Some("checks")
    );
}

#[tokio::test]
async fn legacy_goal_activation_is_disabled() {
    let h = Harness::new("agent");
    let turn_id = {
        let st = h.state.lock().await;
        sessions::begin_turn(&st.db, &h.session_id, None, None).unwrap()
    };
    let entered = h
        .call(
            "plans.enter",
            json!({ "sessionId": h.session_id, "turnId": turn_id, "toolCallId": "enter", "kind": "goal" }),
        )
        .await
        .unwrap_err();
    assert_eq!(error_code(&entered), "PLAN_GOAL_ACTIVATION_DISABLED");
    let submitted = h
        .call(
            "plans.submit",
            json!({
                "sessionId": h.session_id, "turnId": turn_id, "toolCallId": "submit", "kind": "goal",
                "title": "Goal", "markdown": "# Goal", "question": "Approve?"
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(error_code(&submitted), "PLAN_GOAL_ACTIVATION_DISABLED");
    let st = h.state.lock().await;
    assert_eq!(
        sessions::session_mode(&st.db, &h.session_id)
            .unwrap()
            .as_deref(),
        Some("agent")
    );
}

#[tokio::test]
async fn reopening_the_host_pauses_claimed_runs() {
    let h = Harness::new("agent");
    h.configure("checks", Some(checks())).await.unwrap();
    let started = h.start("t1").await;
    assert_eq!(started["run"]["state"], "running");
    let data_dir = h.data_dir.clone();
    let session_id = h.session_id.clone();
    drop(h.state);
    let reopened = AppState::open(&data_dir).unwrap();
    let run = crate::mode_runs::open_run(&reopened.db, &session_id)
        .unwrap()
        .unwrap();
    let wire = run.wire();
    assert_eq!(wire["state"], "paused");
    assert!(wire.get("activeTurnId").is_none() && wire.get("activeOrigin").is_none());
}

#[tokio::test]
async fn builtin_goal_continuations_inherit_the_session_permission() {
    for permission in ["auto", "ask", "accept-edits"] {
        let h = Harness::new("agent");
        let definition = goal_definition();
        h.call("session.configure", json!({
            "id": h.session_id, "mode": "goal", "modeSnapshot": definition, "permissionMode": permission
        })).await.unwrap();
        let first = h.start("first-goal-turn").await;
        let run_id = first["run"]["id"].as_str().unwrap();
        let evaluate = || {
            h.call("permissions.evaluate", json!({
            "sessionId": h.session_id, "toolName": "Bash", "args": { "command": "echo goal" }
        }))
        };
        let expected = if permission == "auto" {
            json!("allow-once")
        } else {
            Value::Null
        };
        assert_eq!(evaluate().await.unwrap()["decision"], expected);
        h.call("modes.resetGoalInput", json!({ "sessionId": h.session_id }))
            .await
            .unwrap();
        assert_eq!(
            h.call(
                "session.get",
                json!({ "id": h.session_id, "messageLimit": 1 })
            )
            .await
            .unwrap()["session"]["mode"],
            "agent"
        );
        let settled = h.call("modes.settleTurn", json!({
            "sessionId": h.session_id, "runId": run_id, "turnId": "first-goal-turn", "tokens": 0, "outcome": "completed"
        })).await.unwrap();
        assert_eq!(settled["continue"], true);
        let second = h
            .call(
                "modes.claimTurn",
                json!({
                    "sessionId": h.session_id, "runId": run_id, "turnId": "second-goal-turn",
                    "expectedRevision": settled["run"]["revision"], "origin": "host"
                }),
            )
            .await
            .unwrap();
        assert_eq!(second["claimed"], true);
        assert_eq!(
            evaluate().await.unwrap()["decision"],
            expected,
            "Goal + {permission}"
        );
        assert_eq!(
            h.call(
                "session.get",
                json!({"id": h.session_id, "messageLimit": 1})
            )
            .await
            .unwrap()["session"]["permissionMode"],
            permission
        );
    }
}

fn goal_definition() -> Value {
    json!({
        "version": 1, "id": "goal", "label": "Goal", "description": "", "permission": "agent",
        "prompt": "", "source": "builtin", "artifacts": [],
        "budget": { "maxTurns": 20, "maxTokens": null }, "returnTo": "agent",
        "stages": [{ "id": "work", "permission": "agent", "loop": true, "exit": [] }]
    })
}

#[tokio::test]
async fn goal_input_reset_and_replacement_keep_claims_accounting_and_plan_policy_separate() {
    let h = Harness::new("agent");
    h.configure("goal", Some(goal_definition())).await.unwrap();
    let first = h.start("old-turn").await;
    let old = first["run"]["id"].as_str().unwrap();
    h.call("modes.resetGoalInput", json!({ "sessionId": h.session_id }))
        .await
        .unwrap();
    h.configure("agent", None).await.unwrap();
    assert_eq!(
        h.call("modes.get", json!({"sessionId": h.session_id}))
            .await
            .unwrap()["run"]["state"],
        "running"
    );
    h.configure("plan", None).await.unwrap();
    let paused = h
        .call("modes.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(paused["run"]["state"], "paused");
    {
        let st = h.state.lock().await;
        assert_eq!(
            crate::mode_runs::tool_policy(&st.db, &h.session_id).unwrap(),
            Some(crate::mode_runs::ToolPolicy::Contract)
        );
    }
    h.call("modes.control", json!({"sessionId": h.session_id, "runId": old, "expectedRevision": paused["run"]["revision"], "action": "stop"})).await.unwrap();
    let second = h.call("modes.startGoal", json!({"sessionId": h.session_id, "turnId": "new-turn", "input": "replacement", "modeSnapshot": goal_definition()})).await.unwrap();
    let new = second["run"]["id"].as_str().unwrap();
    assert_ne!(new, old);
    h.call("modes.resetGoalInput", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(
        h.call(
            "session.get",
            json!({"id": h.session_id, "messageLimit": 1})
        )
        .await
        .unwrap()["session"]["mode"],
        "plan",
        "newer Plan selection wins"
    );
    let settlement = json!({"sessionId": h.session_id, "runId": old, "turnId": "old-turn", "tokens": 7, "outcome": "aborted"});
    let ended = h
        .call("modes.settleTurn", settlement.clone())
        .await
        .unwrap();
    assert_eq!(ended["run"]["state"], "stopped");
    assert_eq!(ended["run"]["tokensUsed"], 7);
    assert_eq!(ended["continue"], false);
    assert_eq!(
        h.call("modes.settleTurn", settlement).await.unwrap()["run"]["tokensUsed"],
        7
    );
    let current = h
        .call("modes.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(current["run"]["id"], new);
    assert_eq!(current["run"]["input"], "replacement");
    assert_eq!(current["run"]["tokensUsed"], 0);
    assert_eq!(current["run"]["roundsCompleted"], 0);
}

#[tokio::test]
async fn bind_existing_goal_starts_a_run_without_replacing_the_goal() {
    let h = Harness::new("agent");
    let created = h
        .call(
            "task.startGoal",
            json!({
                "sessionId": h.session_id,
                "objective": "Audit auth tokens v2",
                "acceptance": "Zero weak token checks remain",
                "maxTurns": 128,
            }),
        )
        .await
        .unwrap();
    assert_eq!(created["goal"]["revision"], 1);

    let conflict = h
        .call(
            "modes.startGoal",
            json!({
                "sessionId": h.session_id, "turnId": "other-turn",
                "input": "replacement", "modeSnapshot": goal_definition(),
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(error_code(&conflict), "TASK_SLOT_OCCUPIED");
    assert_eq!(
        conflict["code"],
        crate::task_slot::TASK_SLOT_OCCUPIED_RPC_CODE
    );

    let started = h
        .call(
            "modes.startGoal",
            json!({
                "sessionId": h.session_id,
                "turnId": "goal-user-turn",
                "input": "follow-up prompt inside active Goal",
                "modeSnapshot": goal_definition(),
                "bindExistingGoal": true,
            }),
        )
        .await
        .unwrap();
    assert_eq!(started["claimed"], true);
    assert_eq!(started["run"]["modeId"], "goal");
    assert_eq!(started["run"]["maxTurns"], 128);
    assert_eq!(started["goalAcceptance"], "Zero weak token checks remain");

    let goal = h
        .call("goals.get", json!({ "sessionId": h.session_id }))
        .await
        .unwrap()["goal"]
        .clone();
    assert_eq!(goal["revision"], 1, "binding a run is not a Goal edit");
    assert_eq!(goal["objective"], "Audit auth tokens v2");
    assert_eq!(goal["acceptance"], "Zero weak token checks remain");
    assert_eq!(goal["maxTurns"], 128);
    assert_eq!(goal["status"], "active");

    let missing = h
        .call(
            "modes.startGoal",
            json!({
                "sessionId": "no-such-session",
                "turnId": "missing-goal",
                "input": "follow-up",
                "modeSnapshot": goal_definition(),
                "bindExistingGoal": true,
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(error_code(&missing), "SESSION_NOT_FOUND");

    let session = Harness::new("agent");
    let no_goal = session
        .call(
            "modes.startGoal",
            json!({
                "sessionId": session.session_id,
                "turnId": "missing-goal",
                "input": "follow-up",
                "modeSnapshot": goal_definition(),
                "bindExistingGoal": true,
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(error_code(&no_goal), "MODE_GOAL_NOT_FOUND");
}

/// A resumed goal has no deadline left and its run no turn, so the answer of
/// `goals.setStatus` is the only thing that can tell Main to start one.
#[tokio::test]
async fn resuming_a_goal_whose_run_no_turn_holds_asks_main_to_continue_it() {
    let h = Harness::new("agent");
    h.configure("goal", Some(goal_definition())).await.unwrap();
    let started = h.start("t1").await;
    let run = started["run"]["id"].as_str().unwrap();
    h.call(
        "goals.start",
        json!({"sessionId": h.session_id, "objective": "Make the suite pass"}),
    )
    .await
    .unwrap();
    // The model checkpoints and its turn ends: the run is paused and the
    // resumption is 30 minutes out.
    h.call(
        "goals.checkpoint",
        json!({
            "sessionId": h.session_id, "runId": run, "turnId": "t1",
            "note": "waiting for the build", "resumeInMinutes": 30,
        }),
    )
    .await
    .unwrap();
    h.call("modes.settleTurn", json!({
        "sessionId": h.session_id, "runId": run, "turnId": "t1", "tokens": 7, "outcome": "completed",
    }))
    .await
    .unwrap();

    // The user pauses the goal and resumes it before the resumption is due.
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap()["goal"]
        .clone();
    let paused = h
        .call(
            "goals.setStatus",
            json!({
                "sessionId": h.session_id, "status": "paused", "expectedRevision": goal["revision"],
            }),
        )
        .await
        .unwrap();
    assert_ne!(paused["continue"], json!(true), "a pause continues nothing");
    let resumed = h
        .call("goals.setStatus", json!({
            "sessionId": h.session_id, "status": "active", "expectedRevision": paused["goal"]["revision"],
        }))
        .await
        .unwrap();
    assert_eq!(resumed["goal"]["status"], "active");
    assert_eq!(
        resumed["goal"]["nextDueAt"],
        Value::Null,
        "the old deadline is not inherited"
    );
    let current = h
        .call("modes.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(
        current["run"]["state"], "running",
        "the goal resumes its run"
    );
    assert!(
        current["run"]["activeTurnId"].is_null(),
        "but no turn holds it"
    );
    assert_eq!(resumed["continue"], true, "nothing else continues the goal");
}

/// A turn that still runs carries the run; its own settlement continues it.
#[tokio::test]
async fn resuming_a_goal_whose_turn_still_runs_asks_main_for_nothing() {
    let h = Harness::new("agent");
    h.configure("goal", Some(goal_definition())).await.unwrap();
    let started = h.start("t1").await;
    let run = started["run"]["id"].as_str().unwrap();
    h.call(
        "goals.start",
        json!({"sessionId": h.session_id, "objective": "Make the suite pass"}),
    )
    .await
    .unwrap();
    h.call(
        "goals.checkpoint",
        json!({"sessionId": h.session_id, "runId": run, "turnId": "t1", "resumeInMinutes": 30}),
    )
    .await
    .unwrap();
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap()["goal"]
        .clone();
    let paused = h
        .call(
            "goals.setStatus",
            json!({
                "sessionId": h.session_id, "status": "paused", "expectedRevision": goal["revision"],
            }),
        )
        .await
        .unwrap();
    let resumed = h
        .call("goals.setStatus", json!({
            "sessionId": h.session_id, "status": "active", "expectedRevision": paused["goal"]["revision"],
        }))
        .await
        .unwrap();
    let current = h
        .call("modes.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(
        current["run"]["activeTurnId"], "t1",
        "the turn outlives the pause"
    );
    assert_eq!(
        resumed["continue"], false,
        "its settlement continues the run"
    );
}

/// The user's way there: Pause while a goal turn runs, the turn ends, Resume.
#[tokio::test]
async fn resuming_a_goal_paused_mid_turn_asks_main_to_continue_it() {
    let h = Harness::new("agent");
    h.configure("goal", Some(goal_definition())).await.unwrap();
    let started = h.start("t1").await;
    let run = started["run"]["id"].as_str().unwrap();
    h.call(
        "goals.start",
        json!({"sessionId": h.session_id, "objective": "Make the suite pass"}),
    )
    .await
    .unwrap();
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap()["goal"]
        .clone();
    let paused = h
        .call(
            "goals.setStatus",
            json!({
                "sessionId": h.session_id, "status": "paused", "expectedRevision": goal["revision"],
            }),
        )
        .await
        .unwrap();
    // The turn runs to its end, and a paused run's settlement continues nothing.
    let settled = h
        .call(
            "modes.settleTurn",
            json!({
                "sessionId": h.session_id, "runId": run, "turnId": "t1", "tokens": 7, "outcome": "completed",
            }),
        )
        .await
        .unwrap();
    assert_eq!(settled["continue"], false);
    assert_eq!(settled["run"]["state"], "paused");
    let resumed = h
        .call("goals.setStatus", json!({
            "sessionId": h.session_id, "status": "active", "expectedRevision": paused["goal"]["revision"],
        }))
        .await
        .unwrap();
    assert_eq!(resumed["continue"], true, "nothing else continues the goal");
}

#[tokio::test]
async fn completion_report_rpc_rejects_invalid_content_without_state_or_notifications() {
    let mut h = Harness::new("agent");
    h.configure("checks", Some(checks())).await.unwrap();
    let started = h.start("report-invalid").await;
    h.mode_events();
    for report in [
        json!({}),
        Value::Null,
        json!({
            "status":"completed", "outcomes":[{"criterion":"works", "outcome":"met", "evidence":"ok", "unknown":true}], "remainingWork":[]
        }),
    ] {
        let error = h.call("modes.completeStage", json!({
            "sessionId":h.session_id, "runId":started["run"]["id"], "turnId":"report-invalid", "input":"go", "report":report
        })).await.unwrap_err();
        assert_eq!(error_code(&error), "MODE_INVALID_ARGUMENT");
        assert!(h.mode_events().is_empty());
        let current = h
            .call("modes.get", json!({"sessionId":h.session_id}))
            .await
            .unwrap();
        assert_eq!(current["run"], started["run"]);
    }
}

#[tokio::test]
async fn completion_report_rpc_completed_keeps_command_gate_and_blocked_settles_without_continue() {
    let mut h = Harness::new("agent");
    h.configure("checks", Some(checks())).await.unwrap();
    let started = h.start("report-turn").await;
    let run_id = started["run"]["id"].clone();
    let report = json!({"status":"completed", "outcomes":[{"criterion":"build", "outcome":"met", "evidence":"model claim"}], "remainingWork":[]});
    let completed = h.call("modes.completeStage", json!({
        "sessionId":h.session_id, "runId":run_id, "turnId":"report-turn", "input":"go", "report":report
    })).await.unwrap();
    assert_eq!(completed["status"], "run");
    assert_eq!(completed["command"], PASS);
    assert_eq!(completed["run"]["completionReport"], report);
    let report = json!({"status":"blocked", "outcomes":[{"criterion":"build", "outcome":"unmet", "evidence":"missing service"}], "remainingWork":[], "blockerReason":"missing service"});
    let blocked = h.call("modes.completeStage", json!({
        "sessionId":h.session_id, "runId":run_id, "turnId":"report-turn", "input":"go", "report":report
    })).await.unwrap();
    assert_eq!(blocked["status"], "blocked");
    assert_eq!(blocked["message"], "missing service");
    assert_eq!(blocked["run"]["waitReason"], "blocked");
    assert_eq!(blocked["run"]["completionReport"], report);
    let events = h.mode_events();
    assert_eq!(events.last().unwrap()["run"], blocked["run"]);
    let settled = h.call("modes.settleTurn", json!({
        "sessionId":h.session_id, "runId":run_id, "turnId":"report-turn", "tokens":42, "outcome":"completed"
    })).await.unwrap();
    assert_eq!(settled["continue"], false);
    assert_eq!(settled["run"]["tokensUsed"], 42);
    assert_eq!(settled["run"]["roundsCompleted"], 1);
    assert!(settled["run"].get("activeTurnId").is_none());
    let reopened = AppState::open(&h.data_dir).unwrap();
    let run = crate::mode_runs::open_run(&reopened.db, &h.session_id)
        .unwrap()
        .unwrap();
    assert_eq!(run.wire(), settled["run"]);
}

#[tokio::test]
async fn guarded_model_change_refuses_stale_model_and_mode() {
    let h = Harness::new("agent");
    let before = h
        .call("session.get", json!({ "id": h.session_id }))
        .await
        .unwrap();
    let mut params = json!({
        "id": h.session_id,
        "mode": "agent",
        "providerId": "local-ai",
        "modelId": "steady-chat",
        "expectedAgentModel": {
            "projectPath": before["session"]["projectPath"],
            "providerId": null,
            "modelId": null,
        },
    });
    let updated = h.call("session.configure", params.clone()).await.unwrap();
    assert_eq!(updated["session"]["modelId"], "steady-chat");

    params["modelId"] = json!("swift-chat");
    let error = h
        .call("session.configure", params.clone())
        .await
        .unwrap_err();
    assert_eq!(error["data"]["errorCode"], "CONFLICT");

    params["expectedAgentModel"]["providerId"] = json!("local-ai");
    params["expectedAgentModel"]["modelId"] = json!("steady-chat");
    h.call("task.enterPlan", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    let error = h
        .call("session.configure", params.clone())
        .await
        .unwrap_err();
    assert_eq!(error["data"]["errorCode"], "CONFLICT");
    h.call("task.exitPlan", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    h.configure("plan", None).await.unwrap();
    let error = h.call("session.configure", params).await.unwrap_err();
    assert_eq!(error["data"]["errorCode"], "CONFLICT");
}

async fn due_checkpoint(h: &Harness) -> Value {
    h.configure("goal", Some(goal_definition())).await.unwrap();
    let started = h.start("t1").await;
    let run = &started["run"]["id"];
    h.call(
        "goals.start",
        json!({"sessionId": h.session_id, "objective": "Wait for a build"}),
    )
    .await
    .unwrap();
    h.call(
        "goals.checkpoint",
        json!({
            "sessionId": h.session_id, "runId": run, "turnId": "t1", "resumeInMinutes": 1
        }),
    )
    .await
    .unwrap();
    h.call("modes.settleTurn", json!({
        "sessionId": h.session_id, "runId": run, "turnId": "t1", "tokens": 7, "outcome": "completed"
    })).await.unwrap();
    h.call(
        "goals.setNextDue",
        json!({"sessionId": h.session_id, "nextDueAt": 1}),
    )
    .await
    .unwrap();
    let due = h.call("goals.due", json!({})).await.unwrap();
    let goal = &due["goals"][0];
    assert_eq!(goal["lastRunId"], *run);
    json!({ "sessionId": h.session_id, "expectedDue": {
        "revision": goal["revision"], "nextDueAt": goal["nextDueAt"], "lastRunId": goal["lastRunId"]
    }})
}

#[tokio::test]
async fn due_resume_respects_pause_after_poll() {
    let mut h = Harness::new("agent");
    let request = due_checkpoint(&h).await;
    let session = json!({"sessionId": h.session_id});
    let before = h.call("modes.get", session.clone()).await.unwrap();
    assert_eq!(before["run"]["state"], "paused");
    let paused = h.call("goals.setStatus", json!({
        "sessionId": h.session_id, "status": "paused", "expectedRevision": request["expectedDue"]["revision"]
    })).await.unwrap();
    assert_eq!(paused["goal"]["status"], "paused");
    assert!(paused["goal"]["nextDueAt"].is_null());
    // The run was already paused by the checkpoint. Its revision cannot
    // distinguish the user's pause from the scheduled wait.
    assert_eq!(h.call("modes.get", session.clone()).await.unwrap(), before);
    h.mode_events();
    let result = h.call("goals.resumeDue", request).await.unwrap();
    assert_eq!(result["continue"], false);
    assert_eq!(h.call("modes.get", session).await.unwrap(), before);
    assert!(h.mode_events().is_empty());
}

#[tokio::test]
async fn due_resume_guards_retries_and_late_writes() {
    let mut h = Harness::new("agent");
    let request = due_checkpoint(&h).await;
    h.mode_events();
    for field in ["revision", "lastRunId", "nextDueAt"] {
        let mut stale = request.clone();
        stale["expectedDue"][field] = if field == "lastRunId" {
            json!("other")
        } else {
            json!(0)
        };
        assert_eq!(
            h.call("goals.resumeDue", stale).await.unwrap()["continue"],
            false
        );
    }
    assert!(h.mode_events().is_empty());
    // A dispatch retry may see the same checkpoint with the run already running.
    for _ in 0..2 {
        assert_eq!(
            h.call("goals.resumeDue", request.clone()).await.unwrap()["continue"],
            true
        );
    }
    let events = h.mode_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["run"]["state"], "running");

    // A newer deadline can have the same goal revision and run.
    let future = crate::db::now_ms() + 60_000;
    h.call(
        "goals.setNextDue",
        json!({"sessionId": h.session_id, "nextDueAt": future}),
    )
    .await
    .unwrap();
    let mut early = request.clone();
    early["expectedDue"]["nextDueAt"] = json!(future);
    assert_eq!(
        h.call("goals.resumeDue", early).await.unwrap()["continue"],
        false
    );
    for next in [Value::Null, json!(2)] {
        let mut write = request.clone();
        write["nextDueAt"] = next;
        let error = h.call("goals.setNextDue", write).await.unwrap_err();
        assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    }
    let mut pause = request;
    pause["status"] = json!("paused");
    pause["expectedRevision"] = pause["expectedDue"]["revision"].clone();
    let error = h.call("goals.setStatus", pause).await.unwrap_err();
    assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(goal["goal"]["status"], "active");
    assert_eq!(goal["goal"]["nextDueAt"], future);
}

#[tokio::test]
async fn due_resume_pause_before_claim_blocks_the_turn_and_retry() {
    let h = Harness::new("agent");
    let mut request = due_checkpoint(&h).await;
    let session = json!({"sessionId": h.session_id});
    let resume = h.call("goals.resumeDue", request.clone()).await.unwrap();
    assert_eq!(resume["continue"], true);
    h.call("goals.setStatus", json!({
        "sessionId": h.session_id, "status": "paused", "expectedRevision": request["expectedDue"]["revision"]
    })).await.unwrap();
    // Even a fresh run revision must not claim a turn after the user's pause.
    let current = h.call("modes.get", session.clone()).await.unwrap();
    let claim = h
        .call(
            "modes.claimTurn",
            json!({
                "sessionId": h.session_id, "runId": current["run"]["id"], "turnId": "t2",
                "expectedRevision": current["run"]["revision"], "origin": "host"
            }),
        )
        .await
        .unwrap();
    assert_eq!(claim["claimed"], false);
    request["nextDueAt"] = json!(2);
    let error = h.call("goals.setNextDue", request).await.unwrap_err();
    assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    let goal = h.call("goals.get", session).await.unwrap();
    assert!(goal["goal"]["nextDueAt"].is_null());
}

#[tokio::test]
async fn guarded_reasoning_change_keeps_model_and_refuses_policy_fields() {
    let h = Harness::new("agent");
    let before = h
        .call("session.get", json!({ "id": h.session_id }))
        .await
        .unwrap();
    let expected = json!({
        "projectPath": before["session"]["projectPath"],
        "providerId": null,
        "modelId": null,
    });
    let pick = json!({
        "id": h.session_id, "mode": "agent", "providerId": "local-ai", "modelId": "steady-chat",
        "expectedAgentModel": expected,
    });
    h.call("session.configure", pick).await.unwrap();

    let current = json!({
        "projectPath": before["session"]["projectPath"],
        "providerId": "local-ai",
        "modelId": "steady-chat",
    });
    let mut params = json!({
        "id": h.session_id, "mode": "agent", "providerId": "local-ai", "modelId": "steady-chat",
        "thinkingLevel": "high", "expectedAgentModel": current,
    });
    let updated = h.call("session.configure", params.clone()).await.unwrap();
    assert_eq!(updated["session"]["thinkingLevel"], "high");
    assert_eq!(updated["session"]["modelId"], "steady-chat");
    assert_eq!(updated["session"]["mode"], "agent");

    params["permissionMode"] = json!("auto");
    let error = h
        .call("session.configure", params.clone())
        .await
        .unwrap_err();
    assert_eq!(error["data"]["errorCode"], "INVALID_PARAMS");

    // A level chosen for one model is never applied after the model moved.
    params.as_object_mut().unwrap().remove("permissionMode");
    params["thinkingLevel"] = json!("low");
    params["expectedAgentModel"]["modelId"] = json!("swift-chat");
    let error = h.call("session.configure", params).await.unwrap_err();
    assert_eq!(error["data"]["errorCode"], "CONFLICT");
    let after = h
        .call("session.get", json!({ "id": h.session_id }))
        .await
        .unwrap();
    assert_eq!(after["session"]["thinkingLevel"], "high");
}
