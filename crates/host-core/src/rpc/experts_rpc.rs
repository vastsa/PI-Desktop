//! Host RPC handlers for Session Experts (`experts.*`) and the exclusive
//! Host Task Slot (`task.*`).

use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

use super::{emit_notification, rpc_err, JsonRpcError};
use crate::session_experts::{self, CreateConfirmationInput};
use crate::state::AppState;
use crate::task_slot;

pub(super) fn map_err(err: anyhow::Error) -> JsonRpcError {
    let msg = err.to_string();
    let code_str = msg.split(':').next().unwrap_or("INTERNAL").trim();
    let (num, detail) = match code_str {
        "INVALID_ARGUMENT" => (1002, "INVALID_ARGUMENT"),
        "SESSION_NOT_FOUND" => (1003, "SESSION_NOT_FOUND"),
        "TASK_SLOT_OCCUPIED" => (1009, "TASK_SLOT_OCCUPIED"),
        "EXPERT_CONFIRMATION_STALE" => (1009, "EXPERT_CONFIRMATION_STALE"),
        "EXPERT_LOCKED" => (1009, "EXPERT_LOCKED"),
        "EXPERT_UNSUPPORTED_SURFACE" => (1012, "EXPERT_UNSUPPORTED_SURFACE"),
        "LIMIT_EXCEEDED" => (1013, "LIMIT_EXCEEDED"),
        _ => (1001, "INTERNAL"),
    };
    rpc_err(num, msg, detail)
}

fn require_str<'a>(params: &'a Value, key: &str) -> Result<&'a str, JsonRpcError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| rpc_err(1002, format!("{key} is required"), "INVALID_ARGUMENT"))
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let mut notify_events: Vec<(&'static str, Value)> = Vec::new();
    let response = {
        let st = state.lock().await;
        match method {
            // ---- Controlled Session State API ------------------------------
            "experts.state.get" => {
                let sid = require_str(&params, "sessionId")?;
                let key = require_str(&params, "key")?;
                let value =
                    session_experts::state_get(st.db.data_dir(), sid, key).map_err(map_err)?;
                json!({ "value": value })
            }
            "experts.state.set" => {
                let sid = require_str(&params, "sessionId")?;
                let key = require_str(&params, "key")?;
                let value = params.get("value").cloned().unwrap_or(Value::Null);
                session_experts::state_set(st.db.data_dir(), sid, key, value).map_err(map_err)?;
                json!({ "ok": true })
            }
            "experts.state.delete" => {
                let sid = require_str(&params, "sessionId")?;
                let key = require_str(&params, "key")?;
                let deleted =
                    session_experts::state_delete(st.db.data_dir(), sid, key).map_err(map_err)?;
                json!({ "deleted": deleted })
            }
            "experts.state.list" => {
                let sid = require_str(&params, "sessionId")?;
                let keys = session_experts::state_list(st.db.data_dir(), sid).map_err(map_err)?;
                json!({ "keys": keys })
            }
            "experts.state.readFile" => {
                let sid = require_str(&params, "sessionId")?;
                let name = require_str(&params, "name")?;
                let content = session_experts::state_read_file(st.db.data_dir(), sid, name)
                    .map_err(map_err)?;
                json!({ "content": content })
            }
            "experts.state.writeFile" => {
                let sid = require_str(&params, "sessionId")?;
                let name = require_str(&params, "name")?;
                let content = params
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| rpc_err(1002, "content is required", "INVALID_ARGUMENT"))?;
                session_experts::state_write_file(st.db.data_dir(), sid, name, content)
                    .map_err(map_err)?;
                json!({ "ok": true })
            }
            "experts.state.deleteFile" => {
                let sid = require_str(&params, "sessionId")?;
                let name = require_str(&params, "name")?;
                let deleted = session_experts::state_delete_file(st.db.data_dir(), sid, name)
                    .map_err(map_err)?;
                json!({ "deleted": deleted })
            }
            "experts.binding.get" => {
                let sid = require_str(&params, "sessionId")?;
                let binding = session_experts::read_binding(&st.db, sid).map_err(map_err)?;
                json!({ "expert": binding })
            }
            "experts.updateBoundVersion" => {
                let sid = require_str(&params, "sessionId")?;
                let plugin_id = require_str(&params, "pluginId")?;
                let expert_id = require_str(&params, "expertId")?;
                let version = require_str(&params, "version")?;
                let updated = session_experts::update_bound_version(
                    &st.db, sid, plugin_id, expert_id, version,
                )
                .map_err(map_err)?;
                json!({ "updated": updated })
            }

            // ---- Business Confirmations (`requestConfirmation`) ------------
            "experts.confirmations.create" => {
                let sid = require_str(&params, "sessionId")?;
                let turn_id = require_str(&params, "turnId")?;
                let check_id = require_str(&params, "checkId")?;
                let plugin_id = require_str(&params, "pluginId")?;
                let expert_id = require_str(&params, "expertId")?;
                let expert_label = params
                    .get("expertLabel")
                    .and_then(Value::as_str)
                    .unwrap_or(expert_id);
                let expert_version = params
                    .get("expertVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let kind = params
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("expert_confirmation");
                let title = require_str(&params, "title")?;
                let summary = params.get("summary").and_then(Value::as_str).unwrap_or("");
                let preview_file_path = params.get("previewFilePath").and_then(Value::as_str);
                let actions = params
                    .get("actions")
                    .filter(|v| v.is_array())
                    .ok_or_else(|| {
                        rpc_err(1002, "actions array is required", "INVALID_ARGUMENT")
                    })?;
                let record = session_experts::create_confirmation(
                    &st.db,
                    CreateConfirmationInput {
                        session_id: sid,
                        turn_id,
                        check_id,
                        plugin_id,
                        expert_id,
                        expert_label,
                        expert_version,
                        kind,
                        title,
                        summary,
                        preview_file_path,
                        actions,
                    },
                )
                .map_err(map_err)?;
                json!({ "confirmation": record })
            }
            "experts.confirmations.list" => {
                let sid = require_str(&params, "sessionId")?;
                let list = session_experts::list_confirmations(&st.db, sid).map_err(map_err)?;
                json!({ "confirmations": list })
            }
            "experts.confirmations.resolve" => {
                let cid = require_str(&params, "confirmationId")?;
                let sid = require_str(&params, "sessionId")?;
                let action_id = require_str(&params, "actionId")?;
                let note = params.get("note").and_then(Value::as_str);
                let record =
                    session_experts::resolve_confirmation(&st.db, cid, sid, action_id, note)
                        .map_err(map_err)?;
                json!({ "confirmation": record })
            }
            "experts.confirmations.cancel" => {
                let sid = require_str(&params, "sessionId")?;
                let cancelled = session_experts::cancel_confirmations_for_session(&st.db, sid)
                    .map_err(map_err)?;
                json!({ "cancelled": cancelled })
            }

            // ---- Exclusive Host Task Slot (`None | Plan | Goal`) -----------
            "task.get" => {
                let sid = require_str(&params, "sessionId")?;
                let task = task_slot::read_slot(st.db.conn(), sid).map_err(map_err)?;
                json!({
                    "task": task,
                    "goalDefaults": {
                        "maxRounds": task_slot::GOAL_DEFAULT_MAX_ROUNDS,
                        "blockedAfterConsecutiveRounds": task_slot::GOAL_BLOCKED_AFTER_CONSECUTIVE_ROUNDS,
                    }
                })
            }
            "task.enterPlan" => {
                let sid = require_str(&params, "sessionId")?;
                let file_path = params.get("filePath").and_then(Value::as_str);
                let task = task_slot::enter_plan(&st.db, sid, file_path).map_err(map_err)?;
                notify_events.push(("task.changed", json!({ "sessionId": sid, "task": task })));
                json!({ "ok": true, "task": task })
            }
            "task.exitPlan" => {
                let sid = require_str(&params, "sessionId")?;
                let task = task_slot::exit_plan_keep_file(&st.db, sid).map_err(map_err)?;
                notify_events.push(("task.changed", json!({ "sessionId": sid, "task": task })));
                notify_events.push((
                    "plans.changed",
                    json!({ "sessionId": sid, "state": "inactive" }),
                ));
                json!({ "ok": true, "task": task })
            }
            "task.startGoal" => {
                let sid = require_str(&params, "sessionId")?;
                let objective = require_str(&params, "objective")?.to_string();
                let acceptance = params
                    .get("acceptance")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let max_turns = params.get("maxTurns").and_then(Value::as_i64);
                let (task, goal) =
                    task_slot::start_goal(&st.db, sid, objective, acceptance, max_turns)
                        .map_err(map_err)?;
                notify_events.push(("task.changed", json!({ "sessionId": sid, "task": task })));
                notify_events.push((
                    "goals.changed",
                    json!({ "sessionId": sid, "goal": goal.wire() }),
                ));
                json!({ "ok": true, "task": task, "goal": goal.wire() })
            }
            _ => {
                return Err(rpc_err(
                    -32601,
                    format!("method not found: {method}"),
                    "NOT_FOUND",
                ))
            }
        }
    };
    for (event_name, payload) in notify_events {
        emit_notification(tx, event_name, payload).await;
    }
    Ok(response)
}

pub(super) fn plan_file_modified_response(
    resolution: &crate::plans::PlanResolution,
) -> Option<Value> {
    let detail = resolution.file_modified.as_ref()?;
    Some(json!({
        "ok": false,
        "errorCode": "PLAN_FILE_MODIFIED",
        "proposal": resolution.proposal,
        "state": "awaiting_approval",
        "fileModified": detail,
    }))
}
