use super::{
    json, provider_rpc_err, providers, rpc_err, AppState, Arc, JsonRpcError, Mutex, Value,
};

pub(super) async fn context_percent(
    state: &Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let input: providers::ModelContextPercentInput = serde_json::from_value(params)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
    let state = state.lock().await;
    let provider = providers::set_model_context_percent(&state.db, &state.secrets, input)
        .map_err(provider_rpc_err)?;
    Ok(json!({ "provider": provider }))
}

pub(super) async fn reorder(
    state: &Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let input: providers::ProviderReorderInput = serde_json::from_value(params)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
    let state = state.lock().await;
    let moved = providers::reorder_providers(&state.db, &state.secrets, input)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
    if !moved {
        return Err(rpc_err(
            1002,
            "provider or reorder target not found",
            "INVALID_PARAMS",
        ));
    }
    Ok(json!({ "ok": true }))
}
