//! Turn admission RPC, shared by the desktop and headless runtime adapters.
use super::{rpc_err, session_collaboration_rpc_err, JsonRpcError};
use crate::{db::Database, session_collaboration, sessions, state::AppState, turn_permissions};
use serde_json::{json, Value};

/// Attach execution ownership only after a real durable turn was admitted.
pub(super) fn begin_owned(st: &mut AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let execution = params.get("executionId").and_then(Value::as_str);
    if let Some(execution) = execution {
        let valid: bool = st
            .db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM plan_approvals WHERE execution_id = ?1
             AND session_id = ?2 AND execution_state = 'running')",
                rusqlite::params![execution, params.get("sessionId").and_then(Value::as_str)],
                |row| row.get(0),
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        if !valid {
            return Err(rpc_err(
                1002,
                "execution is not claimed",
                "PLAN_CONFIGURATION_BLOCKED",
            ));
        }
    }
    let session = params.get("sessionId").and_then(Value::as_str);
    let owner = match (
        session,
        params.get("continuationRequestId").and_then(Value::as_str),
    ) {
        (Some(session), Some(owner)) if crate::scratch::safe_session_id(owner) => {
            crate::session_artifacts::visible_owner(st.db.conn(), session, owner)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
                .then_some(owner)
        }
        _ => None,
    };
    let result = begin(&st.db, params)?;
    if let (Some(session), Some(turn)) = (session, result["turnId"].as_str()) {
        if let Some(owner) = owner {
            st.continuation_roots
                .insert((session.to_owned(), turn.to_owned()), owner.to_owned());
        }
        if let Some(execution) = execution {
            st.model_execution_turns.insert(execution, session, turn);
        }
    }
    Ok(result)
}

/// Release only this admitted turn after settlement succeeds, including replays.
pub(super) fn end_owned(st: &mut AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
    let status = params
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("completed");
    let result = sessions::end_turn_settling(
        &st.db,
        turn_id,
        status,
        params.get("errorCode").and_then(Value::as_str),
        params.get("usage"),
        params
            .get("createNotification")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        params
            .get("recoverInflight")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    )
    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    st.model_execution_turns.release_turn(turn_id);
    st.continuation_roots.retain(|(_, turn), _| turn != turn_id);
    st.session_context_writes
        .retain(|_, write| write.turn != turn_id);
    let mut response = json!({ "ok": result.updated });
    if let Some(notification) = result.notification {
        response["notification"] = json!(notification);
    }
    if let Some(recovered) = result.recovered {
        response["recovered"] = json!(recovered);
    }
    Ok(response)
}

pub(super) fn begin(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let session = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let provider = params.get("providerId").and_then(Value::as_str);
    let model = params.get("modelId").and_then(Value::as_str);
    let ceiling = turn_permissions::parse_ceiling(params.get("permissionCeiling"))
        .map_err(|message| rpc_err(1002, message, "INVALID_PARAMS"))?;
    if let Some(value) = params.get("sessionMessageId") {
        let key = value
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| rpc_err(1002, "invalid sessionMessageId", "INVALID_PARAMS"))?;
        let (turn_id, input, ceiling) = session_collaboration::begin_delivery(
            db,
            session,
            key,
            provider,
            model,
            ceiling.as_deref(),
        )
        .map_err(session_collaboration_rpc_err)?;
        return Ok(json!({"turnId":turn_id, "permissionCeiling":ceiling, "sessionMessage":input}));
    }
    let turn_id = sessions::begin_turn(db, session, provider, model)
        .map_err(session_collaboration_rpc_err)?;
    if let Some(ceiling) = ceiling.as_deref() {
        // A turn that cannot hold its ceiling must not run at all.
        if let Err(error) = turn_permissions::record(db.conn(), &turn_id, ceiling) {
            let code = "PERMISSION_CEILING_UNAVAILABLE";
            let mut message = error.to_string();
            if let Err(end_error) =
                sessions::end_turn_settling(db, &turn_id, "error", Some(code), None, false, false)
            {
                message = format!("{message}; closing the turn failed: {end_error}");
            }
            return Err(rpc_err(1000, message, code));
        }
    }
    Ok(json!({"turnId":turn_id, "permissionCeiling":ceiling}))
}
