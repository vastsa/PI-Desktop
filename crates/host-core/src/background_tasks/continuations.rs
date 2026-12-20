//! Host-lifetime continuation intents. Pending results remain in the original
//! job registry, bounded independently from ordinary finished-job history.
use super::*;
use crate::state::AppState;
use rusqlite::OptionalExtension;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ContinuationState {
    Pending,
    Started,
    Consumed,
    Cancelled,
    Failed,
}

#[derive(Debug)]
pub struct Continuation {
    pub source_turn_id: String,
    source_run_id: Option<String>,
    pub state: ContinuationState,
    /// Explicit daemons report back only on abnormal termination (Failed).
    /// Yielded finite commands report every terminal state (Exited/Failed/Stopped).
    pub on_abnormal_exit_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Readiness {
    Pending,
    Busy,
    Revoked,
    Ready(BackgroundTaskState, Option<i32>),
}

impl Continuation {
    fn register(
        st: &AppState,
        task: &BackgroundTask,
        turn_id: &str,
    ) -> Result<Self, (String, String)> {
        let session_id = task.session_id.as_str();
        authorize_registration(st, session_id, turn_id)?;
        let internal = |e: rusqlite::Error| ("INTERNAL".to_owned(), e.to_string());
        // A handoff can leave two historical links for one turn. Pin its owner
        // now so a later handoff cannot transfer an already registered intent.
        let mut statement = st
            .db
            .conn()
            .prepare_cached(
                "SELECT r.id, r.active_turn_id IS ?2 AS owns_turn
             FROM mode_workflow_turns t JOIN mode_runs r ON r.id=t.run_id
             WHERE r.session_id=?1 AND t.turn_id=?2 ORDER BY owns_turn DESC LIMIT 2",
            )
            .map_err(internal)?;
        let mut rows = statement
            .query(rusqlite::params![session_id, turn_id])
            .map_err(internal)?;
        let source_run_id = if let Some(row) = rows.next().map_err(internal)? {
            let id = row.get(0).map_err(internal)?;
            let owns_turn: bool = row.get(1).map_err(internal)?;
            if let Some(other) = rows.next().map_err(internal)? {
                let other_owns_turn: bool = other.get(1).map_err(internal)?;
                if !owns_turn || other_owns_turn {
                    return Err((
                        "PERMISSION_DENIED".into(),
                        "The originating workflow is ambiguous".into(),
                    ));
                }
            }
            Some(id)
        } else {
            None
        };
        Ok(Self {
            source_turn_id: turn_id.into(),
            source_run_id,
            state: ContinuationState::Pending,
            on_abnormal_exit_only: task.kind == BackgroundTaskKind::Daemon,
        })
    }

    pub(crate) fn readiness(
        &self,
        st: &AppState,
        task: &BackgroundTask,
        destination_turn: Option<&str>,
    ) -> Result<Readiness, String> {
        let internal = |e: rusqlite::Error| e.to_string();
        let session_id = &task.session_id;
        let status = turn_status(st, session_id, &self.source_turn_id)?;
        if status.is_none() || !agent_session(st, session_id)? {
            return Ok(Readiness::Revoked);
        }
        if let Some(run_id) = &self.source_run_id {
            let source_run: Option<(String, bool, bool)> = st
                .db
                .conn()
                .query_row(
                    "SELECT r.state, r.active_turn_id IS NOT NULL, r.last_error IS NOT NULL
                 FROM mode_workflow_turns t JOIN mode_runs r ON r.id=t.run_id
                 WHERE r.session_id=?1 AND t.turn_id=?2 AND r.id=?3",
                    rusqlite::params![session_id, self.source_turn_id, run_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(internal)?;
            match source_run
                .as_ref()
                .map(|(state, active, failed)| (state.as_str(), *active, *failed))
            {
                Some(("finished", false, false)) => {}
                Some(("running", _, _) | ("finished", true, false)) => {
                    return Ok(Readiness::Busy);
                }
                _ => return Ok(Readiness::Revoked),
            }
        }
        // Desktop may already have a claim on the destination turn. Only a
        // fresh Agent run for that exact turn can be the independent receipt.
        let busy: bool = st.db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running' AND id IS NOT ?2)
                 OR EXISTS(SELECT 1 FROM mode_runs r WHERE r.session_id=?1
                   AND (r.state='running' OR r.active_turn_id IS NOT NULL)
                   AND NOT (r.state='running' AND r.mode_id='agent' AND r.active_turn_id IS ?2
                            AND EXISTS(SELECT 1 FROM mode_workflow_turns WHERE run_id=r.id AND turn_id=?2)
                            AND NOT EXISTS(SELECT 1 FROM mode_workflow_turns WHERE run_id=r.id AND turn_id<>?2)))",
            rusqlite::params![session_id, destination_turn],
            |row| row.get(0),
        ).map_err(internal)?;
        if busy {
            return Ok(Readiness::Busy);
        }
        if crate::sessions::tool_policy(&st.db, session_id).map_err(|e| e.to_string())?
            != Some(crate::sessions::ToolPolicy::Agent)
        {
            return Ok(Readiness::Revoked);
        }
        if status.as_deref() == Some("running") || task.settled.borrow().is_none() {
            return Ok(Readiness::Pending);
        }
        let Ok(shared) = task.shared.try_lock() else {
            return Ok(Readiness::Pending);
        };
        if self.on_abnormal_exit_only && shared.state != BackgroundTaskState::Failed {
            return Ok(Readiness::Revoked);
        }
        Ok(Readiness::Ready(shared.state, shared.exit_code))
    }
}

pub fn enabled(st: &AppState) -> Result<bool, String> {
    // Automatic background completion delivery is enabled by default for local
    // Agent sessions; an explicit `false` opt-out is still respected if set.
    Ok(st
        .db
        .get_setting("app")
        .map_err(|e| e.to_string())?
        .and_then(|v| {
            v.get("backgroundJobContinuationEnabled")
                .and_then(serde_json::Value::as_bool)
        })
        != Some(false))
}

/// Registration is best-effort; the already running task remains observable.
pub(super) fn auto_register(st: &mut AppState, task: &BackgroundTask, source_turn: Option<&str>) {
    let Some(turn) = source_turn else { return };
    match Continuation::register(st, task, turn) {
        Ok(entry) => {
            st.background_tasks
                .continuations
                .insert(task.id.clone(), entry);
        }
        Err((code, message)) if code == "INTERNAL" => {
            tracing::warn!(%message, "Could not register background continuation");
        }
        Err(_) => {}
    }
}

pub fn turn_status(
    st: &AppState,
    session_id: &str,
    turn_id: &str,
) -> Result<Option<String>, String> {
    st.db
        .conn()
        .query_row(
            "SELECT status FROM turns WHERE id = ?1 AND session_id = ?2",
            rusqlite::params![turn_id, session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
}

pub fn agent_session(st: &AppState, session_id: &str) -> Result<bool, String> {
    let mode: Option<String> = st
        .db
        .conn()
        .query_row(
            "SELECT mode FROM sessions WHERE id = ?1",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(mode.as_deref() == Some("agent"))
}

pub fn authorize_registration(
    st: &AppState,
    session_id: &str,
    turn_id: &str,
) -> Result<(), (String, String)> {
    let internal = |e| ("INTERNAL".to_owned(), e);
    if !enabled(st).map_err(internal)? || !agent_session(st, session_id).map_err(internal)? {
        return Err((
            "PERMISSION_DENIED".into(),
            "Background completion continuation is unavailable for this session".into(),
        ));
    }
    if turn_status(st, session_id, turn_id)
        .map_err(internal)?
        .as_deref()
        != Some("running")
    {
        return Err((
            "TOOL_ABORTED".into(),
            "The originating turn is no longer running".into(),
        ));
    }
    // The continuation starts a later Desktop turn under the session mode, so
    // a turn held to a remote permission ceiling cannot arrange one.
    if crate::turn_permissions::for_call(st.db.conn(), session_id, Some(turn_id))
        .map_err(|e| internal(e.to_string()))?
        .is_some()
    {
        return Err((
            "PERMISSION_DENIED".into(),
            "Automatic continuation is unavailable under a remote permission ceiling".into(),
        ));
    }
    if st
        .background_tasks
        .continuations
        .values()
        .filter(|entry| entry.state == ContinuationState::Pending)
        .count()
        >= 64
    {
        return Err((
            "TOOL_FAILED".into(),
            "Too many pending background continuations; wait for or cancel an existing one".into(),
        ));
    }
    Ok(())
}

impl BackgroundTaskRegistry {
    pub(crate) fn delivery(&self, id: &str) -> &'static str {
        match self.continuations.get(id) {
            Some(entry) if entry.state == ContinuationState::Pending => {
                if entry.on_abnormal_exit_only {
                    "on_failure"
                } else {
                    "on_settle"
                }
            }
            _ => "none",
        }
    }

    pub fn cancel_continuations(
        &mut self,
        session_id: Option<&str>,
        source_turn: Option<&str>,
        id: Option<&str>,
    ) {
        let mut changed = false;
        for (job_id, entry) in &mut self.continuations {
            if entry.state != ContinuationState::Pending
                || id.is_some_and(|id| id != job_id)
                || source_turn.is_some_and(|turn| turn != entry.source_turn_id)
                || session_id.is_some_and(|session| {
                    self.tasks
                        .get(job_id)
                        .is_none_or(|task| task.session_id != session)
                })
            {
                continue;
            }
            entry.state = ContinuationState::Cancelled;
            changed = true;
        }
        if changed {
            bump_change_counter();
        }
    }
}
