use crate::db::Database;
use crate::scratch;
use crate::state::AppState;
use crate::tools::{ignore_rules, write_scope, ToolsExecuteParams};
use crate::workspace::simple_canonicalize;
use anyhow::{ensure, Result};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex as StdMutex;
use std::sync::{Arc, LazyLock};
use tokio::sync::Mutex;
use uuid::Uuid;

mod objects;
mod outputs;
pub(crate) mod query;
#[cfg(test)]
mod tests;

const MAX_FILES: usize = 256;
const MAX_ENTRIES: usize = 2048;
const MAX_DEPTH: usize = 12;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct ActiveExecutionKey {
    session: String,
    turn: String,
    execution: String,
}

static ACTIVE_EXECUTIONS: LazyLock<StdMutex<HashSet<ActiveExecutionKey>>> =
    LazyLock::new(|| StdMutex::new(HashSet::new()));

struct ActiveExecution(ActiveExecutionKey);

impl ActiveExecution {
    fn acquire(session: &str, turn: &str, execution: &str) -> Self {
        let key = ActiveExecutionKey {
            session: session.to_owned(),
            turn: turn.to_owned(),
            execution: execution.to_owned(),
        };
        let mut active = ACTIVE_EXECUTIONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.insert(key.clone());
        Self(key)
    }
}

impl Drop for ActiveExecution {
    fn drop(&mut self) {
        let mut active = ACTIVE_EXECUTIONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.remove(&self.0);
    }
}

pub(super) fn execution_is_active(session: &str, turn: &str, execution: &str) -> bool {
    let active = ACTIVE_EXECUTIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active.contains(&ActiveExecutionKey {
        session: session.to_owned(),
        turn: turn.to_owned(),
        execution: execution.to_owned(),
    })
}

pub(super) fn active_output_paths(session: &str) -> HashSet<PathBuf> {
    let active = ACTIVE_EXECUTIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    active
        .iter()
        .filter(|key| key.session == session)
        .map(|key| PathBuf::from(&key.turn).join(&key.execution))
        .collect()
}

pub(crate) struct Capture {
    state: Arc<Mutex<AppState>>,
    root: PathBuf,
    session_id: String,
    owner_turn_id: String,
    call_id: String,
    execution_id: String,
    notifications: tokio::sync::mpsc::UnboundedSender<String>,
    output_handle: Option<write_scope::ArtifactDirectory>,
    active: Option<ActiveExecution>,
}

#[derive(Clone, Copy)]
pub(crate) enum Outcome {
    Completed,
    Failed,
    Stopped,
}

pub(crate) fn capture_error() -> serde_json::Value {
    serde_json::json!({
        "code": "ARTIFACT_UNAVAILABLE",
        "message": "Some files could not be archived. Do not report them as delivered without verification."
    })
}

enum Registration {
    Recorded,
    MissingOwner,
}

impl Registration {
    fn require_recorded(self) -> Result<()> {
        ensure!(
            matches!(self, Self::Recorded),
            "missing artifact user round"
        );
        Ok(())
    }
}

impl Outcome {
    fn label(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }
}

fn session_root(data: &Path, session_id: &str) -> Result<PathBuf> {
    ensure!(
        scratch::safe_session_id(session_id),
        "invalid session identity"
    );
    Ok(simple_canonicalize(data)?
        .join("session-artifacts")
        .join(session_id))
}

pub(crate) fn visible_owner(
    connection: &rusqlite::Connection,
    session: &str,
    turn: &str,
) -> rusqlite::Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM turns AS origin JOIN messages AS prompt
           ON prompt.session_id=origin.session_id AND prompt.turn_id=origin.id
           WHERE origin.session_id=?1 AND origin.id=?2 AND prompt.role='user' AND prompt.user_round=1)",
        [session, turn],
        |row| row.get(0),
    )
}

impl Capture {
    pub(crate) async fn bind(
        state: &Arc<Mutex<AppState>>,
        data: &Path,
        request: &ToolsExecuteParams,
        notifications: &tokio::sync::mpsc::UnboundedSender<String>,
    ) -> Option<Self> {
        let turn = request.turn_id.as_ref()?;
        if !scratch::safe_session_id(turn) || request.mode_gate.is_some() {
            return None;
        }
        let owner_turn_id = state
            .lock()
            .await
            .continuation_roots
            .get(&(request.session_id.clone(), turn.clone()))
            .unwrap_or(turn)
            .clone();
        let root = session_root(data, &request.session_id)
            .inspect_err(|_| {
                tracing::warn!("could not resolve session artifact storage");
            })
            .ok()?;
        Some(Self {
            state: state.clone(),
            root,
            session_id: request.session_id.clone(),
            owner_turn_id,
            call_id: request.tool_call_id.clone(),
            execution_id: Uuid::new_v4().to_string(),
            notifications: notifications.clone(),
            output_handle: None,
            active: None,
        })
    }

    fn outputs(&self) -> PathBuf {
        self.root
            .join("outputs")
            .join(&self.owner_turn_id)
            .join(&self.execution_id)
    }

    pub(crate) async fn prepare(&mut self, shell: &str) -> Option<String> {
        self.active = None;
        let directory = self.outputs();
        let base = self.root.parent()?.to_owned();
        let value = crate::tools::shell::format_scratch_dir_for_shell(
            crate::tools::shell::dialect_for_id(shell),
            &directory,
        );
        let active =
            ActiveExecution::acquire(&self.session_id, &self.owner_turn_id, &self.execution_id);
        let result = tokio::task::spawn_blocking(move || {
            write_scope::pin_artifact_directory(&directory, &base)
        })
        .await;
        let Ok(Ok(handle)) = result else {
            tracing::warn!("session output directory unavailable");
            return None;
        };
        self.output_handle = Some(handle);
        self.active = Some(active);
        Some(value.to_str()?.to_owned())
    }

    pub(crate) async fn finish(mut self, job_id: Option<String>, outcome: Outcome) -> Result<()> {
        tokio::task::spawn_blocking(move || self.collect(job_id.as_deref(), outcome))
            .await?
            .inspect_err(|_| tracing::warn!("session output collection failed"))
    }

    fn record_output(
        &self,
        name: &str,
        path: &Path,
        job_id: Option<&str>,
        outcome: Outcome,
    ) -> Result<Registration> {
        self.record(objects::Version {
            source: "managed-output",
            name,
            path,
            expected: None,
            job_id,
            outcome,
        })
    }

    fn collect(&mut self, job_id: Option<&str>, outcome: Outcome) -> Result<()> {
        let directory = self.outputs();
        let handle = self
            .output_handle
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing output handle"))?;
        handle.verify(&directory)?;
        let mut attempted = 0;
        let mut incomplete = false;
        let mut failed = false;
        let mut missing_owner = false;
        let mut retryable: Vec<(PathBuf, String)> = Vec::new();
        let entries = walkdir::WalkDir::new(&directory)
            .follow_root_links(false)
            .follow_links(false)
            .max_depth(MAX_DEPTH + 1)
            .into_iter();
        for (visited, entry) in entries.enumerate() {
            if visited == MAX_ENTRIES {
                tracing::warn!("session output entry limit reached; preserving unchecked outputs");
                incomplete = true;
                break;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    tracing::warn!(%error, "session output entry unavailable; preserving outputs");
                    incomplete = true;
                    continue;
                }
            };
            if entry.depth() > MAX_DEPTH {
                tracing::warn!("session output depth limit reached; preserving unchecked outputs");
                incomplete = true;
                break;
            }
            if !entry.file_type().is_file() || ignore_rules::is_sensitive_path(entry.path()) {
                continue;
            }
            let relative = entry.path().strip_prefix(&directory)?;
            let Some(name) = relative.to_str() else {
                tracing::warn!("session output path is not UTF-8; preserving it");
                incomplete = true;
                continue;
            };
            if attempted == MAX_FILES {
                tracing::warn!("session output file limit reached; preserving unchecked outputs");
                incomplete = true;
                break;
            }
            match write_scope::artifact_entry_single_link(entry.path()) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(error) => {
                    tracing::warn!(%error, "session output could not be classified; preserving it");
                    failed = true;
                    continue;
                }
            }
            attempted += 1;
            match self.record_output(name, entry.path(), job_id, outcome) {
                Ok(Registration::Recorded) => {}
                Ok(Registration::MissingOwner) => missing_owner = true,
                Err(error) => {
                    tracing::warn!(%error, %name, "session output capture failed; preserving it");
                    retryable.push((entry.path().to_path_buf(), name.to_owned()));
                }
            }
        }
        if !incomplete {
            for (path, name) in retryable {
                match self.record_output(&name, &path, job_id, outcome) {
                    Ok(Registration::Recorded) => {}
                    Ok(Registration::MissingOwner) => missing_owner = true,
                    Err(error) => {
                        tracing::warn!(%error, %name, "session output retry failed; preserving it");
                        failed = true;
                    }
                }
            }
        } else {
            failed = true;
        }
        self.active = None;
        if failed || incomplete {
            tracing::warn!(
                failed,
                incomplete,
                "session outputs preserved after incomplete capture"
            );
            anyhow::bail!("incomplete session output capture");
        }
        drop(handle);
        // Prune unrecorded entries from this execution only, so a concurrent
        // execution's in-flight output directory is never touched.
        let swept = {
            let state = self.state.blocking_lock();
            outputs::sweep_execution(
                &state.db,
                &self.session_id,
                &self.owner_turn_id,
                &self.execution_id,
            )
        };
        if let Err(error) = swept {
            tracing::warn!(%error, "could not prune unrecorded session outputs");
        } else if attempted == 0 {
            let _ = std::fs::remove_dir(&directory);
        }
        ensure!(!missing_owner, "missing artifact user round");
        Ok(())
    }

    pub(crate) fn declare(&self, path: &Path) -> Result<()> {
        let name = path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("invalid file name"))?;
        self.record(objects::Version {
            source: "declared",
            name,
            path,
            expected: None,
            job_id: None,
            outcome: Outcome::Completed,
        })?
        .require_recorded()
    }

    pub(crate) async fn native(
        mut self,
        snapshot: String,
        path: PathBuf,
        digest: String,
    ) -> Result<()> {
        self.execution_id = snapshot;
        let result = tokio::task::spawn_blocking(move || {
            let name = path
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("invalid file name"))?;
            self.record(objects::Version {
                source: "native",
                name,
                path: &path,
                expected: Some(&digest),
                job_id: None,
                outcome: Outcome::Completed,
            })?
            .require_recorded()
        })
        .await?;
        result.inspect_err(|_| tracing::warn!("native session artifact unavailable"))
    }
}

pub(crate) fn remove_session(data: &Path, session_id: &str) {
    if let Ok(root) = session_root(data, session_id) {
        scratch::retire_owned_directory(&root);
    }
}

/// Drop versions whose turn no longer has a visible top-level user round,
/// then reconcile the object store and managed output directories.
pub(crate) fn prune_invisible(db: &Database, session_id: &str) -> Result<()> {
    ensure!(
        scratch::safe_session_id(session_id),
        "invalid session identity"
    );
    db.conn().execute(
        "DELETE FROM session_artifact_versions AS ver
         WHERE ver.session_id=?1 AND NOT EXISTS
           (SELECT 1 FROM messages AS prompt
            WHERE prompt.session_id=?1 AND prompt.turn_id=ver.turn_id
              AND prompt.role='user' AND prompt.user_round=1)",
        [session_id],
    )?;
    let mut result = Ok(());
    if let Err(error) = objects::sweep(db, session_id) {
        result = Err(error);
    }
    if let Err(error) = outputs::sweep(db, session_id) {
        if result.is_ok() {
            result = Err(error);
        }
    }
    result
}

/// Transcript rewrites prune hidden versions without failing the user's edit.
pub(crate) fn prune_after_rewrite(db: &Database, session_id: &str) {
    if let Err(error) = prune_invisible(db, session_id) {
        tracing::warn!(%error, "could not prune hidden session artifacts");
    }
}

pub(crate) fn sweep(db: &Database, live: &HashSet<String>) {
    let base = db.data_dir().join("session-artifacts");
    if !base
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.is_dir())
    {
        return;
    }
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(session_id) = name.to_str() else {
            continue;
        };
        if scratch::is_pending_removal(session_id)
            || (scratch::safe_session_id(session_id) && !live.contains(session_id))
        {
            scratch::retire_owned_directory(&entry.path());
        } else if scratch::safe_session_id(session_id)
            && live.contains(session_id)
            && prune_invisible(db, session_id).is_err()
        {
            tracing::warn!(%session_id, "could not prune and reconcile session artifacts");
        }
    }
}
