use super::*;

pub(super) async fn settle_outputs(
    capture: crate::session_artifacts::Capture,
    job: Option<&BackgroundTask>,
    result: &mut Result<Value, (String, String)>,
    was_stopped: bool,
) {
    use crate::session_artifacts::Outcome;
    let outcome = match &*result {
        Ok(value) if value["exitCode"] == 0 => Outcome::Completed,
        Err((code, _)) if code == "TOOL_TIMEOUT" || was_stopped => Outcome::Stopped,
        _ => Outcome::Failed,
    };
    if capture
        .finish(job.map(|task| task.id.clone()), outcome)
        .await
        .is_err()
    {
        if let Some(task) = job {
            task.shared.lock().await.artifact_failed = true;
        } else if let Ok(value) = result {
            value["artifactError"] = crate::session_artifacts::capture_error();
        }
    }
}

pub(crate) async fn spawn_bash_runner(
    mut config: ToolRunnerStartConfig,
    shell: &str,
    capture: Option<crate::session_artifacts::Capture>,
) -> Result<SpawnedToolRunner, (String, String)> {
    let mut prepared = None;
    if let Some(mut capture) = capture {
        if let Some(directory) = capture.prepare(shell).await {
            config.extra_env.push(("PI_OUTPUT_DIR".into(), directory));
            prepared = Some(capture);
        }
    }
    let mut runner = spawn_tool_runner(&config).await?;
    runner.artifact_capture = prepared;
    Ok(runner)
}

pub(super) async fn tool_bash(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    args: &Value,
    options: BashExecutionOptions,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let command = args
        .get("command")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "command required".into()))?;

    if options.run_in_background {
        let Some(app_state) = options.app_state.as_ref() else {
            return Err((
                "INVALID_ARGUMENT".into(),
                "background execution requires host state (not available for local calls)".into(),
            ));
        };
        let started = crate::background_tasks::spawn_background_task_with_continuation(
            app_state,
            &options.session_id,
            command,
            &options.command_shell_id,
            root,
            scratch,
            crate::background_tasks::Launch {
                source_turn: options.continuation_turn_id.as_deref(),
                capture: options.artifact_capture,
            },
        )
        .await?;
        let delivery = app_state.lock().await.background_tasks.delivery(&started);
        return Ok(serde_json::json!({
            "backgroundTaskId": started,
            "kind": "daemon",
            "delivery": delivery,
            "continuationRequested": options.continuation_turn_id.is_some(),
            "job": { "kind": "bash", "id": started },
            "command": command,
            "commandShellId": options.command_shell_id,
        }));
    }

    let timeout_ms = options.timeout_ms.unwrap_or(DEFAULT_BASH_TIMEOUT_MS);
    validate_bash_timeout_ms(timeout_ms)?;

    let resolved = shell::resolve_shell(&options.command_shell_id)
        .map_err(|message| ("SHELL_NOT_FOUND".to_string(), message))?;
    let invocation = shell::build_invocation_for_platform(
        shell::current_platform(),
        &options.command_shell_id,
        resolved.program,
        command,
    )
    .map_err(|message| {
        let code = if message.contains("NUL") || message.contains("too long") {
            "INVALID_ARGUMENT"
        } else {
            "SHELL_NOT_FOUND"
        };
        (code.into(), message)
    })?;

    let config = ToolRunnerStartConfig {
        program: invocation.program,
        args: invocation.args,
        workspace: root.to_path_buf(),
        scratch_dir: scratch.map(|path| {
            shell::format_scratch_dir_for_shell(
                shell::dialect_for_id(&options.command_shell_id),
                path,
            )
        }),
        env_path: shell::user_login_path().map(str::to_string),
        extra_env: options.extra_env.clone(),
    };
    let (early, mut early_result) = oneshot::channel();
    let mut execution = Box::pin(run_foreground_bash(
        config,
        scratch.map(Path::to_path_buf),
        command.to_owned(),
        options,
        timeout_ms,
        early,
    ));
    let yielded = poll_fn(|cx| {
        // Observe the handoff in the same poll that performs it. Dropping an
        // outstanding request must not strand a registered job with no owner.
        if let Poll::Ready(result) = execution.as_mut().poll(cx) {
            return Poll::Ready(Err(result));
        }
        match std::pin::Pin::new(&mut early_result).poll(cx) {
            Poll::Ready(Ok(result)) => Poll::Ready(Ok(result)),
            Poll::Ready(Err(_)) | Poll::Pending => Poll::Pending,
        }
    })
    .await;
    match yielded {
        Ok(result) => {
            // The same future retains the process, pipes and original deadline.
            tokio::spawn(execution);
            Ok(result)
        }
        Err(finished) => finished,
    }
}
