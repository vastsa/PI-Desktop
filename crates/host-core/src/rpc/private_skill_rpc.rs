use super::{rpc_err, subagent_err, AppState, JsonRpcError};
use crate::user_subagents::SourceKind;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preview {
    path: PathBuf,
    source_kind: SourceKind,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    id: String,
    skill_id: String,
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(params).map_err(|err| rpc_err(1002, err.to_string(), "INVALID_PARAMS"))
}

pub(super) async fn preview(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let Preview { path, source_kind } = parse(params)?;
    let skill = state
        .lock()
        .await
        .user_subagents
        .preview_private_skill(&path, source_kind)
        .map_err(subagent_err)?;
    Ok(json!({ "skill": skill }))
}

pub(super) async fn read(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let Read { id, skill_id } = parse(params)?;
    let skill = state
        .lock()
        .await
        .user_subagents
        .read_private_skill(&id, &skill_id)
        .map_err(subagent_err)?;
    Ok(json!({ "skill": skill }))
}
