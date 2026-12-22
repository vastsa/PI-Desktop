use super::*;

#[derive(Default)]
pub(crate) struct Launch<'a> {
    pub source_turn: Option<&'a str>,
    pub capture: Option<crate::session_artifacts::Capture>,
}

pub(super) fn resolve_runner_config(
    command_shell_id: &str,
    command: &str,
    workspace: &std::path::Path,
    scratch: Option<&std::path::Path>,
) -> Result<tools::ToolRunnerStartConfig, (String, String)> {
    let resolved = tools::shell::resolve_shell(command_shell_id)
        .map_err(|message| ("SHELL_NOT_FOUND".to_string(), message))?;
    let invocation = tools::shell::build_invocation_for_platform(
        tools::shell::current_platform(),
        command_shell_id,
        resolved.program,
        command,
    )
    .map_err(|message| ("INVALID_ARGUMENT".to_string(), message))?;
    Ok(tools::ToolRunnerStartConfig {
        program: invocation.program,
        args: invocation.args,
        workspace: workspace.to_path_buf(),
        scratch_dir: scratch.map(|path| {
            tools::shell::format_scratch_dir_for_shell(
                tools::shell::dialect_for_id(command_shell_id),
                path,
            )
        }),
        env_path: tools::shell::user_login_path().map(str::to_string),
        extra_env: Vec::new(),
    })
}
