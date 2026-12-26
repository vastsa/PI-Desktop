//! Process-local authority for Electron's headless plugin agent broker.
//! Only explicit save may touch session storage.
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::plugins::PluginManager;
use crate::state::AppState;
use crate::tools::{plugin_agent as files, write_scope};

mod saved_chat;
pub(crate) use saved_chat::{finish_pending, mark_pending, recover_pending_saves};

#[cfg(test)]
mod tests;

const RUN_PERMISSION: &str = "agent.run";
const SAVE_PERMISSION: &str = "session.import";
const MAX_RUNS: usize = 64;
const MAX_CALLS: usize = 128;
// Main owns the requested timeout; this is an independent orphan bound.
const MAX_RUN_AGE: Duration = Duration::from_secs(600);

#[derive(Default)]
pub(crate) struct Runs(HashMap<Uuid, Run>);

struct Run {
    plugin_id: String,
    token: Uuid,
    tools: HashSet<String>,
    expires: Instant,
    calls: usize,
    workspace: Option<Workspace>,
}

struct Workspace(PathBuf);

impl Drop for Workspace {
    fn drop(&mut self) {
        remove_workspace(&self.0);
    }
}

fn remove_workspace(path: &Path) {
    if let Some(parent) = path.parent() {
        // Do not recurse via a substituted base. remove_dir_all does not
        // follow leaf or descendant symlinks.
        if write_scope::check_artifact_directory(parent, None).is_ok() {
            if let Err(error) = fs::remove_dir_all(path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(%error, "plugin agent workspace cleanup failed");
                }
            }
        }
    }
}

fn workspace_base(data_dir: &Path) -> Result<PathBuf> {
    Ok(crate::workspace::simple_canonicalize(data_dir)?.join("plugin-agent-runs"))
}

pub(crate) fn sweep_workspaces(data_dir: &Path) -> Result<()> {
    let base = workspace_base(data_dir)?;
    match write_scope::check_artifact_directory(&base, None) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    }
    for entry in fs::read_dir(base)? {
        let entry = entry?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| Uuid::parse_str(name).is_ok())
        {
            remove_workspace(&entry.path());
        }
    }
    Ok(())
}

impl Workspace {
    fn create(data_dir: &Path) -> Result<Self> {
        let base = workspace_base(data_dir)?;
        let pinned = write_scope::pin_artifact_directory(&base, &base)?;
        let root = base.join(Uuid::new_v4().to_string());
        pinned.verify(&base)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&root)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(&root)?;
        Ok(Self(root))
    }
}

fn require_permission(plugins: &PluginManager, plugin_id: &str, permission: &str) -> Result<()> {
    if !plugins.has_enabled_grant(plugin_id, permission) {
        bail!("PERMISSION_DENIED: active plugin lacks {permission}");
    }
    Ok(())
}

impl Runs {
    pub(crate) fn clear(&mut self) {
        self.0.clear();
    }

    pub(crate) fn prune(&mut self, plugins: &PluginManager) {
        let now = Instant::now();
        self.0.retain(|_, run| {
            now < run.expires && plugins.has_enabled_grant(&run.plugin_id, RUN_PERMISSION)
        });
    }

    fn authorized(&mut self, credentials: &Credentials) -> Result<&mut Run> {
        self.0
            .get_mut(&credentials.run_id)
            .filter(|run| {
                run.plugin_id == credentials.plugin_id
                    && run.token == credentials.token
                    && Instant::now() < run.expires
            })
            .ok_or_else(|| {
                anyhow!("PERMISSION_DENIED: plugin agent run is not active for this caller")
            })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Begin {
    run_id: Uuid,
    plugin_id: String,
    tools: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credentials {
    run_id: Uuid,
    plugin_id: String,
    token: Uuid,
}

#[derive(Deserialize)]
struct Execute {
    #[serde(flatten)]
    credentials: Credentials,
    name: String,
    args: Value,
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T> {
    serde_json::from_value(params)
        .map_err(|_| anyhow!("INVALID_PARAMS: invalid plugin agent request"))
}

pub(crate) fn handle(state: &mut AppState, method: &str, params: Value) -> Result<Value> {
    if state.shutting_down {
        bail!("PERMISSION_DENIED: host is shutting down");
    }
    state.prune_plugin_agent_runs();
    match method {
        "pluginAgent.begin" => {
            let input: Begin = parse(params)?;
            require_permission(&state.plugins, &input.plugin_id, RUN_PERMISSION)?;
            if input.tools.len() > files::NAMES.len()
                || input
                    .tools
                    .iter()
                    .any(|name| !files::NAMES.contains(&name.as_str()))
            {
                bail!(
                    "PERMISSION_DENIED: only isolated file tools can be registered with the host"
                );
            }
            let runs = &mut state.plugin_agent_runs.0;
            if runs.contains_key(&input.run_id) {
                bail!("CONFLICT: plugin agent run already active");
            }
            if runs.len() >= MAX_RUNS {
                bail!("LIMIT_EXCEEDED: too many active plugin agent runs");
            }
            let token = Uuid::new_v4();
            runs.insert(
                input.run_id,
                Run {
                    plugin_id: input.plugin_id,
                    token,
                    tools: input.tools.into_iter().collect(),
                    expires: Instant::now() + MAX_RUN_AGE,
                    calls: 0,
                    workspace: None,
                },
            );
            Ok(json!({"token": token}))
        }
        "pluginAgent.execute" => {
            let input: Execute = parse(params)?;
            let run = state.plugin_agent_runs.authorized(&input.credentials)?;
            if !run.tools.contains(&input.name) {
                bail!("PERMISSION_DENIED: file tool is not enabled for this run");
            }
            if run.calls >= MAX_CALLS {
                bail!("LIMIT_EXCEEDED: plugin agent file call limit reached");
            }
            run.calls += 1;
            let workspace = match &mut run.workspace {
                Some(workspace) => workspace,
                slot @ None => {
                    slot.insert(Workspace::create(&state.data_dir).map_err(|error| {
                        tracing::warn!(%error, "plugin agent workspace allocation failed");
                        anyhow!("INTERNAL: could not allocate private run storage")
                    })?)
                }
            };
            let text = files::execute(&workspace.0, &input.name, &input.args)?;
            Ok(json!({"text": text}))
        }
        "pluginAgent.end" => {
            let credentials: Credentials = parse(params)?;
            if state.plugin_agent_runs.0.contains_key(&credentials.run_id) {
                state.plugin_agent_runs.authorized(&credentials)?;
                state.plugin_agent_runs.0.remove(&credentials.run_id);
            }
            Ok(json!({"ok": true}))
        }
        "pluginAgent.save" => {
            let input: saved_chat::Input = parse(params)?;
            state.plugin_agent_runs.authorized(&input.credentials)?;
            require_permission(
                &state.plugins,
                &input.credentials.plugin_id,
                SAVE_PERMISSION,
            )?;
            let session_id = saved_chat::save(&state.db, input)?;
            Ok(json!({"sessionId": session_id}))
        }
        _ => bail!("INVALID_PARAMS: unknown plugin agent method"),
    }
}
