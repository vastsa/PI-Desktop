use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{rpc_err, JsonRpcError};
use crate::providers::{self, DiscoveredModelInput, ModelDiscoveryEndpoint};
use crate::state::AppState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheModelsParams {
    #[serde(default)]
    complete: bool,
    #[serde(default)]
    discovery_failed: bool,
    provider_id: String,
    models: Vec<DiscoveredModelInput>,
    endpoint: Option<ModelDiscoveryEndpoint>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportedContextParams {
    provider_id: String,
    model_id: String,
    endpoint: ModelDiscoveryEndpoint,
}

pub(super) async fn cache_models(
    state: &Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let input: CacheModelsParams = serde_json::from_value(params)
        .map_err(|err| rpc_err(1002, err.to_string(), "INVALID_PARAMS"))?;
    if input.endpoint.is_none()
        && (input.discovery_failed
            || input
                .models
                .iter()
                .any(|model| model.reported_context_window.is_some()))
    {
        return Err(rpc_err(
            1002,
            "endpoint required for reported context",
            "INVALID_PARAMS",
        ));
    }
    let st = state.lock().await;
    let (cached, models) = providers::cache_model_discovery(
        &st.db,
        &input.provider_id,
        input.endpoint.as_ref(),
        &input.models,
        input.complete,
        input.discovery_failed,
    )
    .map_err(|err| rpc_err(1000, err.to_string(), "INTERNAL"))?;
    Ok(json!({ "cached": cached, "models": models }))
}

pub(super) async fn reported_context_window(
    state: &Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let input: ReportedContextParams = serde_json::from_value(params)
        .map_err(|err| rpc_err(1002, err.to_string(), "INVALID_PARAMS"))?;
    let st = state.lock().await;
    let window = providers::saved_reported_context_window(
        &st.db,
        &input.provider_id,
        &input.model_id,
        &input.endpoint,
    )
    .map_err(|err| rpc_err(1000, err.to_string(), "INTERNAL"))?;
    Ok(json!({ "contextWindow": window }))
}
