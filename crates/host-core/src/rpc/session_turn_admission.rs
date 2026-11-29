//! Turn admission RPC, shared by the desktop and headless runtime adapters.
use super::{rpc_err, session_collaboration_rpc_err, JsonRpcError};
use crate::{db::Database, session_collaboration, sessions, turn_permissions};
use serde_json::{json, Value};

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
