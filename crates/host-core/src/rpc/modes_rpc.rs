//! Thin adapter for staged mode runs (ADR mode-definitions): `modes.*`
//! methods, the `session.configure` mode snapshot, and the `tools.execute`
//! gate-command hooks. The run engine lives in `crate::mode_runs`.
//!
//! Adapter shape ported from PR #2141 by new-Beginner (`rpc/goals_rpc.rs`).

use std::path::PathBuf;
use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{emit_notification, remote_tools, resolve_tool_workspace, rpc_err, JsonRpcError};
use crate::mode_runs::{self, GateExecution, ModeRun, PreparedMode, SessionParams};
use crate::state::AppState;
use crate::tools::ToolsExecuteParams;

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(value)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))
}

/// `MODE_*` failures keep their code as the wire `errorCode`; anything else
/// is an internal error.
pub(super) fn error(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let code = message.split(':').next().unwrap_or_default().trim();
    if code.starts_with("MODE_") && code.chars().all(|ch| ch.is_ascii_uppercase() || ch == '_') {
        let rpc_code = if code.ends_with("_NOT_FOUND") {
            1007
        } else {
            1002
        };
        let code = code.to_string();
        rpc_err(rpc_code, message, &code)
    } else {
        rpc_err(1000, message, "INTERNAL")
    }
}

fn run_value(run: Option<&ModeRun>) -> Value {
    run.map(ModeRun::wire).unwrap_or(Value::Null)
}

/// `modes.changed { sessionId, run }` after a committed change.
pub(super) async fn notify(tx: &mpsc::UnboundedSender<String>, run: &ModeRun) {
    emit_notification(
        tx,
        "modes.changed",
        json!({ "sessionId": run.session_id, "run": run.wire() }),
    )
    .await;
}

fn require_local(st: &AppState, session_id: &str) -> Result<(), JsonRpcError> {
    if remote_tools::session_remote_workspace_optional(st, session_id)?.is_some() {
        return Err(rpc_err(
            1002,
            "staged modes are not supported on remote workspaces",
            "MODE_REMOTE_UNSUPPORTED",
        ));
    }
    Ok(())
}

/// Local workspace root for methods that access run artifacts.
fn local_workspace(st: &AppState, session_id: &str) -> Result<PathBuf, JsonRpcError> {
    require_local(st, session_id)?;
    resolve_tool_workspace(st, session_id)?
        .map(PathBuf::from)
        .ok_or_else(|| rpc_err(1002, "session has no workspace", "MODE_REMOTE_UNSUPPORTED"))
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let mut guard = state.lock().await;
    let st = &mut *guard;
    let mut paused_parent = None;
    let mut resumed_parent = None;
    let (response, changed) = match method {
        "modes.get" => {
            let p: SessionParams = parse(params)?;
            let run = mode_runs::open_run(&st.db, &p.session_id).map_err(error)?;
            let mut response = json!({ "run": run_value(run.as_ref()) });
            if p.include_ptc_snapshot {
                if let Some(snapshot) =
                    mode_runs::ptc_session_snapshot(&st.db, &p.session_id).map_err(error)?
                {
                    response["ptcSnapshot"] = snapshot;
                }
            }
            if let Some(run) = &run {
                if mode_runs::run_has_stage_transition(&st.db, run).map_err(error)? {
                    response["hasStageTransition"] = json!(true);
                }
            }
            return Ok(response);
        }
        "modes.listOpen" => {
            let p: SessionParams = parse(params)?;
            let runs = mode_runs::list_open(&st.db, &p.session_id).map_err(error)?;
            return Ok(json!({"runs": runs.iter().map(ModeRun::wire).collect::<Vec<_>>() }));
        }
        "modes.enterPlan" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct EnterPlanParams {
                session_id: String,
                turn_id: String,
                run_id: String,
                objective: String,
                mode_snapshot: Value,
            }
            let p: EnterPlanParams = parse(params)?;
            let workspace = local_workspace(st, &p.session_id)?;
            let start = mode_runs::StartParams {
                session_id: p.session_id,
                turn_id: p.turn_id,
                input: p.objective.trim().into(),
            };
            let result =
                mode_runs::enter_plan(&st.db, &workspace, start, &p.run_id, &p.mode_snapshot)
                    .map_err(error)?;
            (result.wire(), Some(result.run))
        }
        "modes.start" | "modes.startGoal" => {
            let p: mode_runs::StartParams = parse(params.clone())?;
            let handoff: Option<mode_runs::HandoffParams> =
                params.get("handoff").cloned().map(parse).transpose()?;
            let workspace = local_workspace(st, &p.session_id)?;
            let snapshot = params.get("modeSnapshot");
            let result = if method == "modes.startGoal" {
                if handoff.is_some() {
                    return Err(error(mode_runs::mode_error("MODE_INVALID_ARGUMENT")));
                }
                mode_runs::start_goal(
                    &st.db,
                    &workspace,
                    p,
                    snapshot
                        .ok_or_else(|| error(mode_runs::mode_error("MODE_SNAPSHOT_REQUIRED")))?,
                )
            } else if let Some(value) = snapshot {
                mode_runs::start_explicit(&st.db, &workspace, p, value, handoff)
            } else if handoff.is_some() {
                return Err(error(mode_runs::mode_error("MODE_SNAPSHOT_REQUIRED")));
            } else {
                mode_runs::start(&st.db, &workspace, p)
            }
            .map_err(error)?;
            if result.changed {
                paused_parent = mode_runs::changed_parent(&st.db, &result.run).map_err(error)?;
            }
            (result.wire(), result.changed.then_some(result.run))
        }
        "modes.resetGoalInput" => {
            let p: SessionParams = parse(params)?;
            mode_runs::reset_goal_input(&st.db, &p.session_id).map_err(error)?;
            return Ok(json!({ "ok": true }));
        }
        "modes.due" => {
            let runs = mode_runs::deferred::due_runs(&st.db).map_err(error)?;
            return Ok(json!({"runs": runs}));
        }
        "modes.claimDue" => {
            let result = mode_runs::claim_deferred_turn(&st.db, parse(params)?).map_err(error)?;
            (result.wire(), result.changed.then_some(result.run))
        }
        "modes.claimTurn" => {
            let result = mode_runs::claim_turn(&st.db, parse(params)?).map_err(error)?;
            (result.wire(), result.changed.then_some(result.run))
        }
        "modes.completeStage" => {
            let p: mode_runs::CompleteStageParams = parse(params)?;
            let workspace = local_workspace(st, &p.session_id)?;
            let outcome = mode_runs::complete_stage(&st.db, &workspace, p).map_err(error)?;
            (outcome.wire(), Some(outcome.run))
        }
        "modes.gateResult" => {
            let p: mode_runs::GateResultParams = parse(params)?;
            let workspace = local_workspace(st, &p.session_id)?;
            let outcome =
                mode_runs::gate_result(&st.db, &mut st.mode_gate_executions, &workspace, p)
                    .map_err(error)?;
            (outcome.wire(), Some(outcome.run))
        }
        "modes.settleTurn" => {
            let result = mode_runs::settle_turn(&st.db, parse(params)?).map_err(error)?;
            let response = result.wire();
            resumed_parent = result.resumed_parent;
            (response, result.changed.then_some(result.run))
        }
        "modes.deferInterlude" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct InterludeBoundary {
                session_id: String,
                run_id: String,
                stage_id: String,
                expected_revision: i64,
            }
            let p: InterludeBoundary = parse(params)?;
            require_local(st, &p.session_id)?;
            let run = mode_runs::defer_interlude(
                &st.db,
                &p.session_id,
                &p.run_id,
                &p.stage_id,
                p.expected_revision,
            )
            .map_err(error)?;
            (json!({"run": run.wire(), "continue": false}), Some(run))
        }
        "modes.interruptStage" => {
            let p: mode_runs::InterruptStageParams = parse(params)?;
            require_local(st, &p.session_id)?;
            let result = mode_runs::interrupt_stage(&st.db, p).map_err(error)?;
            let mut response = result.wire();
            response["changed"] = json!(result.changed);
            (response, result.changed.then_some(result.run))
        }
        "modes.control" => {
            let result = mode_runs::control(&st.db, parse(params)?).map_err(error)?;
            (result.wire(), result.changed.then_some(result.run))
        }
        "modes.initializeGoalAcceptance" => {
            let run =
                mode_runs::goal_acceptance::initialize(&st.db, parse(params)?).map_err(error)?;
            (json!({"run": run.wire()}), Some(run))
        }
        "modes.update" => {
            let result = mode_runs::update(&st.db, parse(params)?).map_err(error)?;
            (result.wire(), result.changed.then_some(result.run))
        }
        "modes.settleReturn" => {
            let result = mode_runs::settle_return(&st.db, parse(params)?).map_err(error)?;
            return Ok(result.wire());
        }
        "modes.reviewArtifact" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ReviewParams {
                session_id: String,
                run_id: String,
                artifact_revision: i64,
            }
            let p: ReviewParams = parse(params)?;
            local_workspace(st, &p.session_id)?;
            let artifact =
                mode_runs::review_artifact(&st.db, &p.session_id, &p.run_id, p.artifact_revision)
                    .map_err(error)?;
            return Ok(json!({ "artifact": artifact }));
        }
        "modes.resolve" => {
            let result = mode_runs::resolve(&st.db, parse(params)?).map_err(error)?;
            let response = result.wire();
            resumed_parent = result.resumed_parent;
            (response, result.changed.then_some(result.run))
        }
        _ => {
            return Err(rpc_err(
                -32601,
                format!("method not found: {method}"),
                "NOT_FOUND",
            ))
        }
    };
    let goal_session = changed
        .iter()
        .chain(paused_parent.iter())
        .chain(resumed_parent.iter())
        .find(|run| run.mode_id == "goal")
        .map(|run| run.session_id.clone());
    drop(guard);
    if let Some(run) = paused_parent {
        notify(tx, &run).await;
    }
    if let Some(run) = changed {
        notify(tx, &run).await;
    }
    if let Some(run) = resumed_parent {
        notify(tx, &run).await;
    }
    if let Some(session_id) = goal_session {
        let goal = {
            let guard = state.lock().await;
            crate::session_goals::read_goal(&guard.db, &session_id).map_err(error)?
        };
        super::goals_rpc::notify(tx, &session_id, goal.as_ref()).await;
    }
    Ok(response)
}

/// Validate `session.configure`'s mode and optional `modeSnapshot`, and
/// store the snapshot so the session row can reference it.
pub(super) fn prepare_configure(
    st: &AppState,
    session_id: &str,
    mode: &str,
    params: &Value,
) -> Result<PreparedMode, JsonRpcError> {
    let prepared =
        mode_runs::prepare_session_mode(&st.db, session_id, mode, params.get("modeSnapshot"))
            .map_err(error)?;
    mode_runs::store_session_snapshot(&st.db, &prepared).map_err(error)?;
    Ok(prepared)
}

/// After the session row changed: pause a run whose mode the session left.
/// Returns the run to announce.
pub(super) fn finish_configure(
    st: &AppState,
    prepared: PreparedMode,
) -> Result<Option<ModeRun>, JsonRpcError> {
    mode_runs::configure_session_mode(&st.db, prepared).map_err(error)
}

/// Legacy Goal negotiation is closed to new work; the staged builtin Goal
/// replaces it. Existing goal approvals stay readable and resolvable.
pub(super) fn reject_goal_activation(kind: &str) -> Result<(), JsonRpcError> {
    if kind == crate::plans::KIND_GOAL {
        return Err(rpc_err(
            1015,
            "PLAN_GOAL_ACTIVATION_DISABLED: Goal now runs as a staged mode",
            "PLAN_GOAL_ACTIVATION_DISABLED",
        ));
    }
    Ok(())
}

fn gate_mismatch() -> JsonRpcError {
    rpc_err(1002, "MODE_GATE_MISMATCH", "MODE_GATE_MISMATCH")
}

/// A `tools.execute` call that carries `modeGate` must be exactly the
/// pending gate's command, run in the foreground of a local Bash.
pub(super) fn verify_gate_call(
    st: &AppState,
    p: &ToolsExecuteParams,
    remote: bool,
) -> Result<(), JsonRpcError> {
    let Some(gate) = p.mode_gate.as_ref() else {
        return Ok(());
    };
    if p.tool_name != "Bash" || p.run_in_background || remote {
        return Err(gate_mismatch());
    }
    let command = p
        .args
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(gate_mismatch)?;
    mode_runs::verify_gate_command(
        &st.db,
        &p.session_id,
        p.turn_id.as_deref(),
        &gate.run_id,
        gate.gate_index,
        command,
    )
    .map_err(|_| gate_mismatch())
}

/// Remember the gate command's exit code for `modes.gateResult`.
pub(super) async fn record_gate_call(
    state: &Arc<Mutex<AppState>>,
    p: &ToolsExecuteParams,
    outcome: &Result<Value, JsonRpcError>,
) {
    let Some(gate) = p.mode_gate.as_ref() else {
        return;
    };
    let (exit_code, output) = match outcome {
        Ok(result) => {
            let content = &result["content"];
            let exit_code = content.get("exitCode").and_then(Value::as_i64);
            let mut output = String::new();
            for key in ["stdout", "stderr", "error"] {
                if let Some(text) = content.get(key).and_then(Value::as_str) {
                    if !text.is_empty() {
                        if !output.is_empty() {
                            output.push('\n');
                        }
                        output.push_str(text);
                    }
                }
            }
            (exit_code, output)
        }
        Err(error) => (None, error.message.clone()),
    };
    let mut st = state.lock().await;
    st.mode_gate_executions.record(
        &p.session_id,
        &p.tool_call_id,
        GateExecution::new(&gate.run_id, gate.gate_index, exit_code, &output),
    );
}

#[cfg(test)]
#[path = "modes_rpc_tests.rs"]
mod tests;

#[cfg(test)]
mod stage_interrupt_rpc_tests {
    use super::*;

    #[tokio::test]
    async fn stage_interrupt_wires_the_exact_claim_and_only_notifies_on_change() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let session = crate::sessions::create_session(
            &app.db,
            None,
            Some("agent".into()),
            None,
            None,
            Some(dir.path().to_string_lossy().into_owned()),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let call = |method: &'static str, params| {
            super::super::handle_request(state.clone(), method, params, tx.clone())
        };
        let mut recipe: Value = serde_json::from_str(include_str!(
            "../../../../packages/agent-runtime/test/fixtures/composed-plan-snapshot.json"
        ))
        .unwrap();
        for stage in recipe["stages"].as_array_mut().unwrap() {
            stage["composition"]["onInterrupt"] = json!("pause");
        }
        call(
            "session.configure",
            json!({"id": session.id, "mode": recipe["id"], "modeSnapshot": recipe}),
        )
        .await
        .unwrap();
        let started = call(
            "modes.start",
            json!({"sessionId": session.id, "turnId": "draft", "input": "Write a proposal"}),
        )
        .await
        .unwrap();
        while rx.try_recv().is_ok() {}

        let mut request = json!({
            "sessionId": session.id, "runId": started["run"]["id"], "stageId": "draft",
            "expectedRevision": started["run"]["revision"], "turnId": "draft"
        });
        let result = call("modes.interruptStage", request.clone()).await.unwrap();
        assert_eq!(result["continue"], false);
        assert_eq!(result["changed"], true);
        assert_eq!(result["interruptTurnId"], "draft");
        assert_eq!(result["run"]["state"], "paused");
        let event: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(event["method"], "modes.changed");
        assert_eq!(event["params"]["run"], result["run"]);

        request["expectedRevision"] = result["run"]["revision"].clone();
        let no_change = call("modes.interruptStage", request).await.unwrap();
        assert_eq!(no_change["changed"], false);
        assert_eq!(no_change["run"], result["run"]);
        assert!(rx.try_recv().is_err());
    }
}

#[cfg(test)]
mod nested_rpc_tests {
    use super::*;

    #[tokio::test]
    async fn queued_same_mode_child_is_distinct_and_resumes_the_frozen_parent() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let session = crate::sessions::create_session(
            &app.db,
            None,
            Some("agent".into()),
            None,
            None,
            Some(dir.path().to_string_lossy().into_owned()),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let call = |method: &'static str, params| {
            super::super::handle_request(state.clone(), method, params, tx.clone())
        };
        // The draft's unmet self-edge leaves a boundary without a decision.
        let recipe: Value = serde_json::from_str(include_str!(
            "../../../../packages/agent-runtime/test/fixtures/composed-plan-snapshot.json"
        ))
        .unwrap();
        let started = call(
            "modes.start",
            json!({"sessionId":session.id,"turnId":"p1","input":"parent","modeSnapshot":recipe}),
        )
        .await
        .unwrap();
        let parent = call("modes.settleTurn", json!({"sessionId":session.id,"runId":started["run"]["id"],"turnId":"p1","outcome":"completed","tokens":7})).await.unwrap();
        assert_eq!(parent["continue"], true);
        let mut child_recipe = recipe.clone();
        // The child can finish via a successful approval of its draft.
        child_recipe["stages"][1]["composition"]["onPass"] = json!("finish");
        child_recipe["stages"].as_array_mut().unwrap().remove(0);
        let child = call("modes.start", json!({"sessionId":session.id,"turnId":"c1","input":"child","modeSnapshot":child_recipe,
            "handoff":{"parentRunId":parent["run"]["id"],"expectedRevision":parent["run"]["revision"],"kind":"staged"}})).await.unwrap();
        assert_eq!(child["run"]["parentRunId"], parent["run"]["id"]);
        assert_eq!(child["run"]["nestedKind"], "staged");
        assert_ne!(child["run"]["id"], parent["run"]["id"]);
        let opened = call("modes.listOpen", json!({"sessionId":session.id}))
            .await
            .unwrap();
        assert_eq!(opened["runs"][1]["state"], "paused");
        assert_eq!(opened["runs"][1]["tokensUsed"], 7);
        assert!(opened["runs"][1]["activeSinceMs"].is_null());
        let resume = call("modes.control", json!({"sessionId":session.id,"runId":parent["run"]["id"],"expectedRevision":opened["runs"][1]["revision"],"action":"resume"})).await;
        assert!(resume.is_err());
        call("modes.completeStage", json!({"sessionId":session.id,"runId":child["run"]["id"],"turnId":"c1","input":"child","artifacts":{"plan":"Exact proposal"}})).await.unwrap();
        let waiting = call("modes.settleTurn", json!({"sessionId":session.id,"runId":child["run"]["id"],"turnId":"c1","outcome":"completed","tokens":13})).await.unwrap();
        while rx.try_recv().is_ok() {}
        let done = call("modes.resolve", json!({"sessionId":session.id,"runId":child["run"]["id"],"expectedRevision":waiting["run"]["revision"],"artifactRevision":1,"action":"approve"})).await.unwrap();
        assert_eq!(done["run"]["id"], child["run"]["id"]);
        assert_eq!(done["run"]["state"], "finished");
        assert_eq!(done["run"]["tokensUsed"], 13);
        assert_eq!(done["continue"], true);
        assert_eq!(done["resumedParent"]["id"], parent["run"]["id"]);
        let changed = [rx.try_recv().unwrap(), rx.try_recv().unwrap()]
            .map(|msg| serde_json::from_str::<Value>(&msg).unwrap());
        assert!(changed
            .iter()
            .any(|event| event["params"]["run"] == done["resumedParent"]));
        let claimed = call("modes.claimTurn", json!({"sessionId":session.id,"runId":parent["run"]["id"],"expectedRevision":done["resumedParent"]["revision"],"turnId":"p2","origin":"host"})).await.unwrap();
        assert_eq!(claimed["definition"], recipe);
    }
}
