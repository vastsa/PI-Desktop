use super::*;
use crate::session_artifacts::{query, Capture};

pub(super) fn presents_file(request: &ToolsExecuteParams) -> bool {
    request.tool_name == "Read" && request.args.get("present") == Some(&Value::Bool(true))
}

pub(super) async fn bind_capture(
    state: &Arc<Mutex<AppState>>,
    data: &Path,
    request: &ToolsExecuteParams,
    tx: &mpsc::UnboundedSender<String>,
    local: bool,
    reviewing: bool,
) -> Option<Capture> {
    if !local
        || !(reviewing
            || request.tool_name == "Bash"
            || (presents_file(request) && !request.workspace_only))
    {
        return None;
    }
    Capture::bind(state, data, request, tx).await
}

pub(super) async fn present(
    capture: Option<Capture>,
    request: &ToolsExecuteParams,
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    visualization: Option<&Path>,
    external: bool,
    started: Instant,
) -> tools::ToolsExecuteResult {
    use crate::workspace::{resolve_tool_path_with_external, ContainedRoots, ToolRoot};
    let roots = ContainedRoots::scratch_only(scratch)
        .with(ToolRoot::Visualization, visualization.map(Path::to_owned));
    let workspace = workspace.map(Path::to_owned);
    let input = request
        .args
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let result = tokio::task::spawn_blocking(move || {
        let (Some(capture), Some(input), Some(root)) = (capture, input, workspace) else {
            return false;
        };
        let Ok((path, _)) = resolve_tool_path_with_external(&root, &roots, &input, external) else {
            return false;
        };
        capture.declare(&path).is_ok()
    })
    .await;
    let ok = matches!(result, Ok(true));
    tools::ToolsExecuteResult {
        tool_call_id: request.tool_call_id.clone(),
        ok,
        is_error: (!ok).then_some(true),
        content: if ok {
            json!({"presented":true,"path":request.args["path"]})
        } else {
            json!({"error":"Cannot present this file", "code":"ARTIFACT_UNAVAILABLE"})
        },
        duration_ms: started.elapsed().as_millis() as u64,
        denied: None,
        error_code: (!ok).then(|| "ARTIFACT_UNAVAILABLE".into()),
        command_shell_id: None,
    }
}

pub(super) async fn finalize_review(
    capture: Option<Capture>,
    request: &tools::ToolsExecuteParams,
    pending: Option<review::PendingChange>,
    result: &mut tools::ToolsExecuteResult,
) -> Result<(), JsonRpcError> {
    let Some(pending) = pending else {
        return Ok(());
    };
    if !result.ok {
        review::discard_change(pending);
        return Ok(());
    }
    match review::finalize_with_artifact(&pending) {
        Ok((change, postimage)) => {
            if let (Some((path, digest)), Some(capture)) = (postimage, capture) {
                if capture
                    .native(change.snapshot_id.clone(), path, digest)
                    .await
                    .is_err()
                {
                    result.content["artifactError"] = crate::session_artifacts::capture_error();
                }
            }
            if let Some(object) = result.content.as_object_mut() {
                object.insert(
                    "review".to_string(),
                    serde_json::to_value(change)
                        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?,
                );
            }
        }
        Err(error) => {
            tracing::warn!(session_id = %request.session_id, tool_call_id = %request.tool_call_id,
                %error, "review snapshot finalization failed");
            review::discard_change(pending);
        }
    }
    Ok(())
}

pub(super) async fn handle(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let request = query::Request::parse(method, params)
        .map_err(|_| rpc_err(1002, "Invalid session artifact query", "INVALID_PARAMS"))?;
    {
        let current = state.lock().await;
        if remote_tools::session_remote_workspace(&current, request.session())?.is_some() {
            return Err(rpc_err(
                1002,
                "Remote session artifacts unavailable",
                "CAPABILITY_UNAVAILABLE",
            ));
        }
    }
    let state = state.clone();
    tokio::task::spawn_blocking(move || request.execute(&state))
        .await
        .map_err(|_| rpc_err(1000, "Session artifact query interrupted", "INTERNAL"))?
        .map_err(|_| rpc_err(1000, "Session artifact query failed", "INTERNAL"))
}
