use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{rpc_err, JsonRpcError};
use crate::state::AppState;

pub(super) fn group_error(error: anyhow::Error) -> JsonRpcError {
    if let Some(conflict) = error.downcast_ref::<crate::db::ProjectPrimaryConflict>() {
        return JsonRpcError {
            code: 1008,
            message: error.to_string(),
            data: Some(json!({ "errorCode": "CONFLICT", "ownerName": conflict.owner_name })),
        };
    }
    if let Some(conflict) = error.downcast_ref::<crate::db::ProjectFolderOwnerConflict>() {
        // The folder keeps its chats with the project that owns it, so the UI
        // names that project and the reason picks the matching remedy.
        return JsonRpcError {
            code: 1008,
            message: error.to_string(),
            data: Some(json!({
                "errorCode": "CONFLICT",
                "reason": conflict.reason,
                "ownerName": conflict.owner_name,
            })),
        };
    }
    rpc_err(1002, error.to_string(), "INVALID_PARAMS")
}

pub(super) async fn create_remote(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
    let remote: crate::db::RemoteWorkspace =
        serde_json::from_value(params.get("remote").cloned().unwrap_or(Value::Null))
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
    let st = state.lock().await;
    let group = st
        .db
        .create_remote_project_group(name, remote)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
    Ok(json!({ "group": group }))
}

pub(super) async fn create(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
    let folders = params
        .get("folders")
        .and_then(Value::as_array)
        .ok_or_else(|| rpc_err(1002, "folders required", "INVALID_PARAMS"))?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect::<Vec<_>>();
    let st = state.lock().await;
    let group = st
        .db
        .create_project_group(name, &folders)
        .map_err(group_error)?;
    Ok(json!({ "group": group }))
}

pub(super) async fn update(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let group_id = params
        .get("groupId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "groupId required", "INVALID_PARAMS"))?;
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
    let folders = params
        .get("folders")
        .and_then(Value::as_array)
        .ok_or_else(|| rpc_err(1002, "folders required", "INVALID_PARAMS"))?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect::<Vec<_>>();
    let primary = params.get("primary").and_then(Value::as_str);
    let mut st = state.lock().await;
    // The active project's id survives an explicit relocation while its
    // stored path changes; detect that to follow it with the workspace.
    let active_project = match st.workspace.path.as_deref() {
        Some(path) => st
            .db
            .project_id_at_path(path)
            .and_then(|id| match id {
                Some(id) => Ok(st.db.project_path(id)?.map(|path| (id, path))),
                None => Ok(None),
            })
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
        None => None,
    };
    let group = st
        .db
        .update_project_group(group_id, name, &folders, primary)
        .map_err(group_error)?;
    if let Some((id, before)) = active_project {
        let relocated = st
            .db
            .project_path(id)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            .filter(|after| after != &before && group.roots.iter().any(|root| &root.path == after));
        if let Some(path) = relocated {
            // Mirror `workspace.set`: hashline anchors belong to the old
            // root, and the current project id follows the new path.
            st.hashline.drop_all();
            let ws = st.workspace.set(PathBuf::from(&path));
            let pid = st
                .db
                .ensure_project(&ws.path, true)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            st.db
                .kv_set("app", "currentProjectId", &json!(pid))
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
        }
    }
    Ok(json!({ "group": group }))
}
