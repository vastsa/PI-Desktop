//! Acceptance text is owned by a composed objective, not the evidence artifact.
use anyhow::Result;
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};

use super::model::{ModeRun, RunState};
use super::snapshot::ModeDefinition;
use super::{claimed_run_only, handoff, mode_error, repository, snapshot};
use crate::db::Database;

pub(super) fn supports(definition: &ModeDefinition) -> bool {
    definition.composition.as_ref().is_some_and(|c| c.objective)
}

pub(super) fn validate(text: &str) -> Result<()> {
    if text.len() > 8_000 || text.contains('\0') {
        return Err(mode_error("MODE_INVALID_ARGUMENT"));
    }
    Ok(())
}

/// Called only when inserting a new workflow in the initial claim transaction.
pub(super) fn allow_initialization(conn: &Connection, id: &str, turn: &str) -> Result<()> {
    conn.execute(
        "UPDATE mode_workflows SET acceptance_init_turn_id=?2 WHERE run_id=?1",
        params![id, turn],
    )?;
    Ok(())
}

pub(super) fn add_details(conn: &Connection, run: &ModeRun, details: &mut Value) -> Result<()> {
    let (acceptance, init_turn): (Option<String>, Option<String>) = conn.query_row(
        "SELECT acceptance, acceptance_init_turn_id FROM mode_workflows WHERE run_id=?1",
        [&run.id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if let Some(text) = acceptance {
        details["acceptance"] = json!(text);
    } else if init_turn.is_some()
        && init_turn == run.active_turn_id
        && run.state == RunState::Running
        && !run.advanced_in_turn
        && run.workflow_decision.is_none()
    {
        details["mayInitializeAcceptance"] = json!(true);
    }
    Ok(())
}

/// Human edits transfer ownership even when explicitly clearing the text.
pub(super) fn save_user(conn: &Connection, id: &str, text: &str) -> Result<bool> {
    Ok(conn.execute(
        "UPDATE mode_workflows SET acceptance=?2, acceptance_init_turn_id=NULL
         WHERE run_id=?1 AND (acceptance IS NOT ?2 OR acceptance_init_turn_id IS NOT NULL)",
        params![id, text],
    )? == 1)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InitializeParams {
    pub(super) session_id: String,
    pub(super) run_id: String,
    pub(super) turn_id: String,
    pub(super) acceptance: String,
}

pub(crate) fn initialize(db: &Database, params: InitializeParams) -> Result<ModeRun> {
    let text = params.acceptance.trim();
    validate(text)?;
    if text.is_empty() {
        return Err(mode_error("MODE_INVALID_ARGUMENT"));
    }
    let mut run = claimed_run_only(db, &params.session_id, &params.run_id, &params.turn_id)?;
    let definition = snapshot::require(db.conn(), &run.snapshot_hash)?.definition;
    if !supports(&definition)
        || run.advanced_in_turn
        || run.workflow_decision.is_some()
        || handoff::draining(db.conn(), &run.id)?
    {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    let tx = db.conn().unchecked_transaction()?;
    if tx.execute(
        "UPDATE mode_workflows SET acceptance=?3, acceptance_init_turn_id=NULL
         WHERE run_id=?1 AND acceptance_init_turn_id=?2 AND acceptance IS NULL",
        params![run.id, params.turn_id, text],
    )? != 1
    {
        return Err(mode_error("MODE_GOAL_ACCEPTANCE_LOCKED"));
    }
    repository::save(&tx, &mut run)?;
    tx.commit()?;
    Ok(run)
}
