use super::{rpc_err, AppState, JsonRpcError};
use crate::{scratch, sessions};
use serde_json::{json, Value};

pub(super) fn resolve(
    state: &AppState,
    params: &Value,
    ensure: bool,
) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let path = scratch::session_dir(&state.data_dir, session_id)
        .ok_or_else(|| rpc_err(1002, "invalid session id", "INVALID_PARAMS"))?;
    if ensure {
        let project = match params.get("projectPath") {
            Some(Value::Null) => None,
            Some(Value::String(path)) if !path.is_empty() => Some(path.as_str()),
            _ => return Err(rpc_err(1002, "projectPath required", "INVALID_PARAMS")),
        };
        let Some(session) = sessions::session_summary(&state.db, session_id)
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
        else {
            return Ok(json!({"path":null}));
        };
        if session.project_path.as_deref() != project
            || project.is_some_and(|path| path.starts_with(crate::db::REMOTE_PROJECT_PREFIX))
            || !scratch::ensure_directory(&path)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
        {
            return Ok(json!({"path":null}));
        }
    }
    Ok(json!({"path":path.to_string_lossy()}))
}
