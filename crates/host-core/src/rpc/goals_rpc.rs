//! Thin adapter for the persisted autonomous goal (issue #1995): the
//! `goals.*` methods and the `goals.changed` notification. Every rule lives in
//! `crate::session_goals`; this module only parses, dispatches and announces.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::{emit_notification, rpc_err, JsonRpcError};
use crate::db::now_ms;
use crate::session_goals::{self, SessionGoal, DUE_LIST_LIMIT};
use crate::state::AppState;

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(value)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))
}

/// `GOAL_*` and `MODE_*` failures keep their code as the wire `errorCode`; a
/// checkpoint drives a run, so its run failures must reach the client intact.
/// Anything else is an internal error.
pub(super) fn error(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let code = message.split(':').next().unwrap_or_default().trim();
    let known = code.starts_with("GOAL_") || code.starts_with("MODE_");
    if known && code.chars().all(|ch| ch.is_ascii_uppercase() || ch == '_') {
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

fn goal_value(goal: Option<&SessionGoal>) -> Value {
    goal.map(SessionGoal::wire).unwrap_or(Value::Null)
}

/// `goals.changed { sessionId, goal }`; `goal` is null when the session has no
/// goal left after the change.
pub(super) async fn notify(
    tx: &mpsc::UnboundedSender<String>,
    session_id: &str,
    goal: Option<&SessionGoal>,
) {
    emit_notification(
        tx,
        "goals.changed",
        json!({ "sessionId": session_id, "goal": goal_value(goal) }),
    )
    .await;
}

/// The committed goal to announce after the state lock is released.
struct Announce {
    session_id: String,
    goal: Option<SessionGoal>,
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let mut guard = state.lock().await;
    let st = &mut *guard;
    let mut changed_run = None;
    let (response, announce) = match method {
        "goals.get" => {
            let p: session_goals::SessionParams = parse(params)?;
            let goal = session_goals::read_goal(&st.db, &p.session_id).map_err(error)?;
            return Ok(json!({ "goal": goal_value(goal.as_ref()) }));
        }
        "goals.start" => {
            let p: session_goals::StartParams = parse(params)?;
            let goal = session_goals::start_goal(
                &st.db,
                &p.session_id,
                &p.objective,
                p.acceptance.as_deref(),
                p.budget.unwrap_or_default(),
            )
            .map_err(error)?;
            let announce = Announce {
                session_id: goal.session_id.clone(),
                goal: Some(goal.clone()),
            };
            (json!({ "goal": goal.wire() }), announce)
        }
        "goals.update" => {
            let p: session_goals::UpdateParams = parse(params)?;
            let acceptance = p.acceptance.as_ref().map(|text| text.as_deref());
            let goal = session_goals::update_goal(
                &st.db,
                &p.session_id,
                p.expected_revision,
                p.objective.as_deref(),
                acceptance,
                p.max_turns,
                p.max_tokens,
            )
            .map_err(error)?;
            let announce = Announce {
                session_id: goal.session_id.clone(),
                goal: Some(goal.clone()),
            };
            (json!({ "goal": goal.wire() }), announce)
        }
        "goals.setStatus" => {
            let p: session_goals::SetStatusParams = parse(params)?;
            let change = session_goals::change_goal_status(
                &st.db,
                &p.session_id,
                p.status,
                p.expected_revision,
            )
            .map_err(error)?;
            changed_run = change.changed_run;
            let announce = Announce {
                session_id: change.goal.session_id.clone(),
                goal: Some(change.goal.clone()),
            };
            (
                json!({ "goal": change.goal.wire(), "continue": change.continue_run }),
                announce,
            )
        }
        "goals.clear" => {
            let p: session_goals::SessionParams = parse(params)?;
            let (_, run) =
                session_goals::clear_goal_and_run(&st.db, &p.session_id).map_err(error)?;
            changed_run = run;
            let announce = Announce {
                session_id: p.session_id,
                goal: None,
            };
            (json!({ "ok": true }), announce)
        }
        "goals.checkpoint" => {
            let p: session_goals::CheckpointParams = parse(params)?;
            let mut notify_on_exit = false;
            if p.resume_in_minutes.is_some() {
                use crate::background_tasks::continuations::ContinuationState;
                for entry in st.background_tasks.continuations.values() {
                    if matches!(
                        entry.state,
                        ContinuationState::Pending | ContinuationState::Started
                    ) && (entry.source_turn_id == p.turn_id
                        || crate::mode_runs::deferred::tracks_turn(
                            &st.db,
                            &p.run_id,
                            &entry.source_turn_id,
                        )
                        .map_err(error)?)
                    {
                        notify_on_exit = true;
                        break;
                    }
                }
            }
            if let Some(run) =
                crate::mode_runs::deferred::checkpoint(&st.db, &p, notify_on_exit).map_err(error)?
            {
                let response = json!({"run": run.wire()});
                drop(guard);
                crate::rpc::modes_rpc::notify(tx, &run).await;
                return Ok(response);
            }
            let checkpoint = session_goals::checkpoint_goal(&st.db, p).map_err(error)?;
            let announce = Announce {
                session_id: checkpoint.goal.session_id.clone(),
                goal: Some(checkpoint.goal.clone()),
            };
            (
                json!({ "goal": checkpoint.goal.wire(), "run": checkpoint.run.wire() }),
                announce,
            )
        }
        "goals.setNextDue" => {
            let p: session_goals::SetDueParams = parse(params)?;
            let goal = session_goals::set_goal_next_due(&st.db, &p.session_id, p.next_due_at)
                .map_err(error)?;
            let announce = Announce {
                session_id: goal.session_id.clone(),
                goal: Some(goal.clone()),
            };
            (json!({ "goal": goal.wire() }), announce)
        }
        "goals.due" => {
            // Read-only: Main polls this from its existing tick and owns the
            // dispatch, so nothing is announced here.
            let due =
                session_goals::list_due_goals(&st.db, now_ms(), DUE_LIST_LIMIT).map_err(error)?;
            let goals: Vec<Value> = due.iter().map(SessionGoal::wire).collect();
            return Ok(json!({ "goals": goals }));
        }
        _ => {
            return Err(rpc_err(
                -32601,
                format!("method not found: {method}"),
                "NOT_FOUND",
            ))
        }
    };
    drop(guard);
    if let Some(run) = changed_run.as_ref() {
        crate::rpc::modes_rpc::notify(tx, run).await;
    }
    notify(tx, &announce.session_id, announce.goal.as_ref()).await;
    Ok(response)
}
