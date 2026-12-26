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

mod durable;
pub(crate) use durable::remove_hidden_sessions;
mod project;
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
    required_grants: Vec<&'static str>,
    project: Option<project::Project>,
    boundary: project::Boundary,
    durable: Option<durable::Lease>,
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
            now < run.expires
                && run
                    .required_grants
                    .iter()
                    .all(|grant| plugins.has_enabled_grant(&run.plugin_id, grant))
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
    agent_id: Option<String>,
    session: Option<durable::Request>,
    scope: Option<project::Scope>,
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

fn begin(state: &mut AppState, input: Begin) -> Result<Value> {
    require_permission(&state.plugins, &input.plugin_id, RUN_PERMISSION)?;
    if input.tools.len() > files::NAMES.len()
        || input
            .tools
            .iter()
            .any(|name| !files::NAMES.contains(&name.as_str()))
    {
        bail!("PERMISSION_DENIED: only isolated file tools can be registered with the host");
    }
    let runs = &mut state.plugin_agent_runs.0;
    if runs.contains_key(&input.run_id) {
        bail!("CONFLICT: plugin agent run already active");
    }
    if runs.len() >= MAX_RUNS {
        bail!("LIMIT_EXCEEDED: too many active plugin agent runs");
    }
    let request = input.session.unwrap_or_default();
    let scope = input.scope.unwrap_or_default();
    let persistent = request.persist || request.id.is_some();
    let mut required_grants = vec![RUN_PERMISSION];
    let agent_id = if persistent {
        require_permission(
            &state.plugins,
            &input.plugin_id,
            durable::SESSION_PERMISSION,
        )?;
        required_grants.push(durable::SESSION_PERMISSION);
        Some(
            input
                .agent_id
                .filter(|id| {
                    !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
                })
                .ok_or_else(|| {
                    anyhow!("INVALID_PARAMS: persistent plugin agent sessions require agentId")
                })?,
        )
    } else {
        None
    };
    let located = match (request.id, &agent_id) {
        (Some(id), Some(agent_id)) => {
            Some(durable::lookup(&state.db, id, &input.plugin_id, agent_id)?)
        }
        _ => None,
    };
    let visible = located
        .as_ref()
        .map(durable::Located::visible)
        .or(request.visible)
        .unwrap_or(false);
    if request.visible.is_some_and(|value| value != visible) {
        bail!("PERMISSION_DENIED: plugin agent session visibility mismatch");
    }
    if visible {
        if !persistent {
            bail!("INVALID_PARAMS: visible plugin agent sessions must persist");
        }
        require_permission(&state.plugins, &input.plugin_id, SAVE_PERMISSION)?;
        required_grants.push(SAVE_PERMISSION);
    }
    let requested_project = request
        .project_id
        .as_deref()
        .map(|value| {
            value
                .parse::<i64>()
                .ok()
                .filter(|id| *id > 0 && id.to_string() == value)
                .ok_or_else(|| {
                    anyhow!("INVALID_PARAMS: projectId must be a registered project ID string")
                })
        })
        .transpose()?;
    let previous_project = located
        .as_ref()
        .and_then(|located| located.binding.project.as_ref());
    if located.is_some()
        && requested_project.is_some()
        && requested_project != previous_project.map(|project| project.id)
    {
        bail!("PERMISSION_DENIED: plugin agent session project mismatch");
    }
    let project_id = requested_project.or(previous_project.map(|project| project.id));
    if visible && project_id.is_none() {
        bail!("INVALID_PARAMS: visible plugin agent sessions require a projectId");
    }
    let previous_boundary = located.as_ref().map(|located| &located.binding.boundary);
    let read_only = scope
        .read_only
        .or_else(|| previous_boundary.map(|scope| scope.read_only))
        .unwrap_or(false);
    let project = if let Some(id) = project_id {
        require_permission(
            &state.plugins,
            &input.plugin_id,
            project::PROJECT_PERMISSION,
        )?;
        required_grants.push(project::PROJECT_PERMISSION);
        if !read_only
            && input
                .tools
                .iter()
                .any(|name| matches!(name.as_str(), "Write" | "Edit"))
        {
            require_permission(&state.plugins, &input.plugin_id, project::WRITE_PERMISSION)?;
            required_grants.push(project::WRITE_PERMISSION);
        }
        let project = project::Project::open(&state.db, id)?;
        if previous_project.is_some_and(|key| project.key != *key) {
            bail!("PERMISSION_DENIED: plugin agent session project registration changed");
        }
        Some(project)
    } else {
        None
    };
    let boundary = project::Boundary::narrow(previous_boundary, scope, project.as_ref())?;
    let token = Uuid::new_v4();
    let mut response = json!({"token": token});
    if let Some(project) = &project {
        response["projectId"] = json!(project.key.id.to_string());
        response["projectPath"] = json!(project.root);
        response["pathsRestricted"] = json!(boundary.prefixes().is_some());
    }
    let durable = if let Some(agent_id) = agent_id {
        let id = request.id.unwrap_or_else(Uuid::new_v4);
        if runs
            .values()
            .any(|run| run.durable.as_ref().is_some_and(|lease| lease.id == id))
        {
            bail!("CONFLICT: plugin agent session already active");
        }
        let title = request.title.unwrap_or_else(|| "Plugin agent run".into());
        if title.trim().is_empty()
            || title.chars().count() > crate::plugin_sessions::MAX_TITLE_CHARS
        {
            bail!("INVALID_PARAMS: invalid plugin agent session title");
        }
        let (previous, messages) = match located {
            Some(located) => located.load(&state.db, id)?,
            None => (None, Vec::new()),
        };
        response["sessionId"] = json!(id);
        response["visible"] = json!(visible);
        response["messages"] = json!(messages);
        Some(durable::Lease {
            id,
            binding: durable::Binding {
                agent_id,
                project: project.as_ref().map(|project| project.key.clone()),
                boundary: boundary.clone(),
            },
            previous,
            title,
            visible,
            saved: false,
            history_size: durable::history_size(&messages),
        })
    } else {
        None
    };
    runs.insert(
        input.run_id,
        Run {
            plugin_id: input.plugin_id,
            token,
            tools: input.tools.into_iter().collect(),
            expires: Instant::now() + MAX_RUN_AGE,
            calls: 0,
            workspace: None,
            required_grants,
            project,
            boundary,
            durable,
        },
    );
    Ok(response)
}

pub(crate) fn handle(state: &mut AppState, method: &str, params: Value) -> Result<Value> {
    if state.shutting_down {
        bail!("PERMISSION_DENIED: host is shutting down");
    }
    state.prune_plugin_agent_runs();
    match method {
        "pluginAgent.begin" => begin(state, parse(params)?),
        "pluginAgent.check" => {
            let memory = params.get("includeMemory").and_then(Value::as_bool) == Some(true);
            let credentials = parse(params)?;
            let run = state.plugin_agent_runs.authorized(&credentials)?;
            if memory && (run.project.is_none() || run.boundary.prefixes().is_some()) {
                bail!("PERMISSION_DENIED: project memory requires an unrestricted project run");
            }
            match &run.project {
                Some(project) => {
                    project.verify(&state.db)?;
                    let mut response = json!({"projectPath": project.root});
                    if memory {
                        response["memory"] = json!({"content": project.memory(&state.db)?});
                    }
                    Ok(response)
                }
                None => Ok(json!({})),
            }
        }
        "pluginAgent.execute" => {
            let input: Execute = parse(params)?;
            let run = state.plugin_agent_runs.authorized(&input.credentials)?;
            if !run.tools.contains(&input.name) {
                bail!("PERMISSION_DENIED: file tool is not enabled for this run");
            }
            if run.boundary.read_only && matches!(input.name.as_str(), "Write" | "Edit") {
                bail!("PERMISSION_DENIED: plugin agent file scope is read-only");
            }
            if run.calls >= MAX_CALLS {
                bail!("LIMIT_EXCEEDED: plugin agent file call limit reached");
            }
            run.calls += 1;
            if let Some(project) = &run.project {
                project.verify(&state.db)?;
                let text = files::execute(
                    &project.root,
                    &input.name,
                    &input.args,
                    run.boundary.prefixes(),
                )?;
                return Ok(json!({"text": text}));
            }
            let workspace = match &mut run.workspace {
                Some(workspace) => workspace,
                slot @ None => {
                    slot.insert(Workspace::create(&state.data_dir).map_err(|error| {
                        tracing::warn!(%error, "plugin agent workspace allocation failed");
                        anyhow!("INTERNAL: could not allocate private run storage")
                    })?)
                }
            };
            let text = files::execute(&workspace.0, &input.name, &input.args, None)?;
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
            let run = state.plugin_agent_runs.authorized(&input.credentials)?;
            if let Some(project) = &run.project {
                project.verify(&state.db)?;
            }
            if let Some(lease) = &mut run.durable {
                let session_id = lease.save(&state.db, input)?;
                return Ok(json!({"sessionId": session_id}));
            }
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
