//! A composed objective's checkpoint belongs to its run, not to the session's legacy Goal.
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::composition_snapshot::Destination;
use super::model::{ModeRun, RunState};
use super::snapshot::{self, ModeDefinition, ModePermission};
use super::{claimed_run_only, mode_error, repository};
use crate::db::{now_ms, Database, MODE_RUN_SLOT};
use crate::session_goals::{optional_note, resume_minutes, CheckpointParams, DUE_LIST_LIMIT};

pub(super) fn multi_round(definition: &ModeDefinition) -> bool {
    let Some(stage) = definition
        .composition
        .as_ref()
        .and_then(|composition| definition.stage(&composition.entry))
    else {
        return false;
    };
    if stage
        .composition
        .as_ref()
        .is_some_and(|composition| composition.output.reply.is_some())
    {
        return super::composition_snapshot::has_stage_transition(definition);
    }
    stage.looping || stage.composition.as_ref().is_some_and(|composition| {
        std::iter::once(&composition.on_pass)
            .chain(composition.on_unmet.iter())
            .any(|destination| matches!(destination, Destination::Stage(target) if definition.stage(&target.stage).is_some()))
    })
}

pub(super) fn details(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
) -> Result<Option<Value>> {
    let Some(composition) = &definition.composition else {
        return Ok(None);
    };
    let gates: Vec<Value> = definition
        .stage(&run.stage_id)
        .into_iter()
        .flat_map(|stage| &stage.exit)
        .filter_map(|gate| {
            let (kind, id, check) = match gate {
                snapshot::ModeGate::Require { artifact, .. } => ("require", artifact, None),
                snapshot::ModeGate::Check { artifact, name } => ("check", artifact, Some(name)),
                snapshot::ModeGate::Approve { artifact } => ("approve", artifact, None),
                _ => return None,
            };
            let artifact = definition.artifact(id)?;
            let mut item =
                json!({"kind": kind, "artifactId": id, "headings": artifact.required_headings});
            if let Some(name) = check {
                item["check"] = json!(match name {
                    super::composition_snapshot::Check::ArtifactNonempty => "artifact:nonempty",
                    super::composition_snapshot::Check::ArtifactEvidence => "artifact:evidence",
                });
            }
            Some(item)
        })
        .collect();
    let mut details = json!({"multiRound": multi_round(definition),
        "objectiveEditable": composition.objective && run.state.is_open() && run.workflow_decision.is_none() && !super::workflow_store::has_submissions(conn, &run.id)?,
        "gates": gates});
    if super::goal_acceptance::supports(definition) {
        super::goal_acceptance::add_details(conn, run, &mut details)?;
    }
    Ok(Some(details))
}

/// None selects the unchanged legacy checkpoint contract. A composed run may
/// never fall through to the session Goal even if it is named `goal`.
pub(crate) fn checkpoint(
    db: &Database,
    request: &CheckpointParams,
    notify_on_exit: bool,
) -> Result<Option<ModeRun>> {
    let conn = db.conn();
    let run = repository::owned(conn, &request.session_id, &request.run_id)?;
    let snapshot = snapshot::require(conn, &run.snapshot_hash)?;
    let definition = &snapshot.definition;
    let Some(composition) = &definition.composition else {
        return Ok(None);
    };
    let mut run = claimed_run_only(db, &request.session_id, &request.run_id, &request.turn_id)?;
    if !composition.objective
        || !multi_round(definition)
        || !definition
            .stage(&run.stage_id)
            .is_some_and(|stage| stage.permission == ModePermission::Agent)
        || run.workflow_decision.is_some()
        || run.advanced_in_turn
        || super::handoff::draining(conn, &run.id)?
    {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    // Legacy checkpoints used the ending model turn as a round. A logical
    // round paused here can resume on its last round without counting twice.
    if run.budget_exhausted()
        || (!run.logical_rounds
            && run
                .max_turns
                .is_some_and(|limit| run.rounds_completed.saturating_add(1) >= limit))
    {
        return Err(mode_error("MODE_BUDGET_EXHAUSTED"));
    }
    let note = optional_note(request.note.as_deref())?;
    if notify_on_exit && request.resume_in_minutes.is_some() {
        return Err(super::mode_error_detail(
            "MODE_DELAY_BACKGROUND_PENDING",
            "a background job already has a completion notification for this turn",
        ));
    }
    let minutes = request.resume_in_minutes.map(resume_minutes).transpose()?;
    let due = minutes.map(|minutes| now_ms().saturating_add(minutes * 60_000));
    let tx = conn.unchecked_transaction()?;
    run.set_state(RunState::Paused);
    repository::save(&tx, &mut run)?;
    tx.execute(
        "UPDATE mode_workflows SET resume_at_ms=?2, resume_note=coalesce(?3,resume_note) WHERE run_id=?1",
        params![run.id, due, note],
    )?;
    tx.commit()?;
    Ok(Some(run))
}

pub(crate) fn tracks_turn(db: &Database, run_id: &str, turn_id: &str) -> Result<bool> {
    super::workflow_store::already_claimed(db.conn(), run_id, turn_id)
}

pub(super) fn due_at(conn: &Connection, run_id: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT resume_at_ms FROM mode_workflows WHERE run_id=?1",
            [run_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten())
}

pub(super) fn clear(conn: &Connection, run_id: &str) -> Result<()> {
    conn.execute(
        "UPDATE mode_workflows SET resume_at_ms=NULL WHERE run_id=?1 AND resume_at_ms IS NOT NULL",
        [run_id],
    )?;
    Ok(())
}

pub(crate) fn due_runs(db: &Database) -> Result<Vec<Value>> {
    let conn = db.conn();
    let mut statement = conn.prepare_cached(&format!(
        "SELECT r.session_id,r.id,r.revision FROM mode_workflows w JOIN mode_runs r ON r.id=w.run_id
         WHERE w.resume_at_ms <= ?1 AND r.state='paused' AND r.active_turn_id IS NULL
           AND (r.max_turns IS NULL OR r.rounds_completed < r.max_turns)
           AND (r.max_tokens IS NULL OR r.tokens_used < r.max_tokens)
           AND NOT EXISTS (SELECT 1 FROM mode_runs other WHERE other.session_id=r.session_id AND other.id<>r.id
                           AND (other.active_turn_id IS NOT NULL OR (other.state IN ('running','waiting','paused','budget_exhausted')
                             AND ({MODE_RUN_SLOT}) >= (SELECT {MODE_RUN_SLOT} FROM mode_runs WHERE id=r.id))))
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.session_id=r.session_id AND t.status='running')
           AND NOT EXISTS (SELECT 1 FROM plan_approvals p WHERE p.session_id=r.session_id
                           AND (p.status='pending' OR p.execution_state IN ('queued','running')))
         ORDER BY w.resume_at_ms,r.id LIMIT ?2",
    ))?;
    let rows = statement.query_map(params![now_ms(), DUE_LIST_LIMIT as i64], |row| {
        Ok(json!({"sessionId": row.get::<_,String>(0)?, "runId": row.get::<_,String>(1)?, "expectedRevision": row.get::<_,i64>(2)?}))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// The desktop has reserved a durable turn; any *other* running turn means
/// this appointment cannot resume yet. No foreground run is ever interrupted.
pub(super) fn can_admit(conn: &Connection, session_id: &str, turn_id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND id=?2 AND status='running')
            AND NOT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND id<>?2 AND status='running')
            AND NOT EXISTS(SELECT 1 FROM plan_approvals WHERE session_id=?1
                           AND (status='pending' OR execution_state IN ('queued','running')))",
        params![session_id, turn_id],
        |row| row.get(0),
    )?)
}
