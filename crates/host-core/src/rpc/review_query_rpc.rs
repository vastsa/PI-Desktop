//! Read-only review projections executed off the global AppState lock.
use super::*;

pub(super) async fn handle(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let request = review::query::Request::parse(method, params)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
    let (data_dir, root, indexed_turns) = {
        let st = state.lock().await;
        if remote_tools::session_remote_workspace(&st, &request.session_id)?.is_some() {
            return Err(rpc_err(
                1002,
                "remote workspace review is unavailable",
                "CAPABILITY_UNAVAILABLE",
            ));
        }
        let root = resolve_tool_workspace(&st, &request.session_id)?;
        let indexed_turns = if method == "review.context" {
            std::collections::HashMap::new()
        } else {
            review::query::load_indexed_turns(&st.db, &request.session_id)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
        };
        (st.db.data_dir().to_path_buf(), root, indexed_turns)
    };
    let method_owned = method.to_owned();
    tokio::task::spawn_blocking(move || {
        review::query::execute_detached(
            &data_dir,
            &indexed_turns,
            &method_owned,
            request,
            root.as_deref().map(Path::new),
        )
    })
    .await
    .map_err(|error| {
        rpc_err(
            1000,
            format!("review query task failed: {error}"),
            "INTERNAL",
        )
    })?
    .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))
}
