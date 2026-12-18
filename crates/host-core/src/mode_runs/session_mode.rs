//! Validate and apply session mode changes without disturbing a pending decision.

use anyhow::Result;
use serde_json::Value;

use super::super::model::{ModeRun, RunState};
use super::super::snapshot::{self, Snapshot};
use super::super::{mode_error, repository};
use super::GOAL_MODE_ID;
use crate::db::Database;

/// A validated `session.configure` mode change, before anything is written.
#[derive(Debug)]
pub struct PreparedMode {
    snapshot: Option<Snapshot>,
    pause: Option<ModeRun>,
}

impl PreparedMode {
    pub fn snapshot_hash(&self) -> Option<&str> {
        self.snapshot
            .as_ref()
            .map(|snapshot| snapshot.hash.as_str())
    }
}

/// Validate the mode a `session.configure` asks for. Builtin `agent` and
/// `plan` never take a snapshot (their behavior is fixed); `goal` and custom
/// ids use the snapshot Main sends, and a custom id without one is refused.
pub fn prepare_session_mode(
    db: &Database,
    session_id: &str,
    requested: &str,
    snapshot_value: Option<&Value>,
) -> Result<PreparedMode> {
    let mode = crate::sessions::normalize_mode(Some(requested));
    let snapshot = match snapshot_value.filter(|value| !value.is_null()) {
        _ if mode == "ptc" => match repository::session_mode_row(db.conn(), session_id)? {
            Some((previous, Some(hash))) if previous == mode => {
                let saved = snapshot::require(db.conn(), &hash)?;
                if saved.definition.id != mode {
                    return Err(mode_error("MODE_SNAPSHOT_INVALID"));
                }
                Some(saved)
            }
            _ => None,
        },
        Some(_) if matches!(mode.as_str(), "agent" | "plan") => None,
        Some(value) => Some(snapshot::validate(value, &mode)?),
        None if crate::sessions::is_builtin_mode(&mode) => None,
        None => return Err(mode_error("MODE_SNAPSHOT_REQUIRED")),
    };
    let mut pause = None;
    if let Some(run) = repository::open_run(db.conn(), session_id)? {
        if run.workflow_decision.is_some()
            || run.independent_input
            || (run.composition.is_some()
                && (run.active_turn_id.is_some()
                    || super::super::handoff::run_has_stage_transition(db, &run)?)
                && !super::super::handoff::draining(db.conn(), &run.id)?)
        {
            // The selection changes only the next input. The frozen decision
            // owns the current workflow and may still authorize its own branch.
            return Ok(PreparedMode { snapshot, pause });
        }
        if run.mode_id != mode && !(run.mode_id == GOAL_MODE_ID && mode == "agent") {
            if run.mode_id == GOAL_MODE_ID && run.composition.is_some() && mode == "plan" {
                if run.workflow_decision.is_some() {
                    return Err(mode_error("MODE_CLAIM_REJECTED"));
                }
                if run.active_turn_id.is_some() {
                    return Err(mode_error("MODE_TURN_ACTIVE"));
                }
            }
            if snapshot
                .as_ref()
                .is_some_and(|snapshot| snapshot.definition.is_staged())
            {
                return Err(mode_error("MODE_RUN_ACTIVE"));
            }
            if run.state != RunState::Paused && run.workflow_decision.is_none() {
                pause = Some(run);
            }
        }
    }
    Ok(PreparedMode { snapshot, pause })
}

/// Persist the snapshot before the session row references it.
pub fn store_session_snapshot(db: &Database, prepared: &PreparedMode) -> Result<()> {
    if let Some(snapshot) = &prepared.snapshot {
        snapshot::store(db.conn(), snapshot)?;
    }
    Ok(())
}

/// After the session switched away from an open run's mode, pause that run.
/// Returns the run when it changed.
pub fn configure_session_mode(db: &Database, prepared: PreparedMode) -> Result<Option<ModeRun>> {
    let Some(mut run) = prepared.pause else {
        return Ok(None);
    };
    run.set_state(RunState::Paused);
    repository::save(db.conn(), &mut run)?;
    Ok(Some(run))
}

/// Compare-and-reset only the builtin Goal input preference, never model or permission.
pub fn reset_goal_input(db: &Database, session_id: &str) -> Result<()> {
    repository::return_session_mode(db.conn(), session_id, GOAL_MODE_ID, "agent")
}
