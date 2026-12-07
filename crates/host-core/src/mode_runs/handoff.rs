//! Host-owned handoffs between composed runs, serialized with their claims.
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};

use super::composition_snapshot::has_stage_transition;
use super::model::{ContinueResult, ControlAction, RunState};
use super::snapshot::{self, Snapshot};
use super::{mode_error, repository, ModeRun};
use crate::db::Database;

pub fn list_open(db: &Database, session: &str) -> Result<Vec<ModeRun>> {
    repository::list_open(db.conn(), session)
}

/// Read from the run's frozen snapshot, never the editable catalog.
pub fn run_has_stage_transition(db: &Database, run: &ModeRun) -> Result<bool> {
    if run.composition.is_none() {
        return Ok(false);
    }
    let snapshot = snapshot::require(db.conn(), &run.snapshot_hash)?;
    Ok(has_stage_transition(&snapshot.definition))
}

fn builtin(snapshot: &Snapshot, id: &str) -> bool {
    snapshot.definition.id == id
        && snapshot.definition.composition.is_some()
        && snapshot.value["source"] == "builtin"
}

fn staged_builtin(snapshot: &Snapshot, id: &str) -> bool {
    builtin(snapshot, id) && has_stage_transition(&snapshot.definition)
}

// A terminal stage may already be closed but still own its final accounting claim.
// A turn ID already bound to another composed run must never gain new authority.
pub(super) fn other_owner(conn: &Connection, run: &ModeRun, turn: Option<&str>) -> Result<bool> {
    Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM mode_runs r WHERE r.session_id=?1 AND r.id<>?2 AND
        ((r.parked_goal=0 AND r.state IN ('running','paused','waiting','budget_exhausted')) OR r.active_turn_id IS NOT NULL OR
        EXISTS(SELECT 1 FROM mode_workflow_turns t WHERE t.run_id=r.id AND t.turn_id=?3)))", params![run.session_id,run.id,turn], |row| row.get(0))?)
}

pub(super) fn admit_start(conn: &Connection, run: &ModeRun, selected: &Snapshot) -> Result<()> {
    if let Some(mut other) = repository::open_run(conn, &run.session_id)? {
        if !staged_builtin(selected, "plan")
            || other.mode_id != "goal"
            || other.state != RunState::Paused
            || other.active_turn_id.is_some()
            || other.workflow_decision.is_some()
            || !staged_builtin(&snapshot::require(conn, &other.snapshot_hash)?, "goal")
        {
            return Err(mode_error("MODE_RUN_ACTIVE"));
        }
        // Invalidate a Resume prepared before this particular Plan existed.
        repository::save(conn, &mut other)?;
        conn.execute(
            "UPDATE mode_runs SET parked_goal=1 WHERE id=?1",
            [&other.id],
        )?;
    }
    if selected.definition.composition.is_some()
        && other_owner(conn, run, run.active_turn_id.as_deref())?
    {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    Ok(())
}

/// Retire the old Agent claim and select Plan inside the new claim's transaction.
/// The old workflow/turn association is kept for audit and cannot be reclaimed.
pub(super) fn transfer_agent_claim(
    conn: &Connection,
    plan: &ModeRun,
    agent_run_id: &str,
) -> Result<String> {
    let sid = &plan.session_id;
    let turn = plan
        .active_turn_id
        .as_deref()
        .ok_or_else(|| mode_error("MODE_CLAIM_MISMATCH"))?;
    let mut agent = repository::owned(conn, sid, agent_run_id)?;
    let previous = snapshot::require(conn, &agent.snapshot_hash)?;
    if agent.mode_id != "agent"
        || !builtin(&previous, "agent")
        || !agent.claimed_by(turn)
        || agent.state != RunState::Running
        || agent.advanced_in_turn
        || agent.workflow_decision.is_some()
        || draining(conn, &agent.id)?
        || !super::workflow_store::already_claimed(conn, &agent.id, turn)?
    {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    if other_owner(conn, &agent, Some(turn))? || repository::list_open(conn, sid)?.len() != 1 {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    let now = crate::db::now_ms();
    let selected = conn.execute(
        "UPDATE sessions SET mode='plan', mode_snapshot_hash=NULL, updated_at=?1
         WHERE id=?2 AND mode='agent'
           AND EXISTS (SELECT 1 FROM turns WHERE session_id=?2 AND id=?3 AND status='running')
           AND NOT EXISTS (SELECT 1 FROM plan_approvals WHERE session_id=?2
               AND (status='pending' OR execution_state IN ('queued','running')))",
        params![now, sid, turn],
    )?;
    if selected != 1 {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    let request = super::workflow_store::request(conn, &agent.id)?;
    super::engine::finish(&mut agent, RunState::Stopped);
    repository::save(conn, &mut agent)?;
    Ok(request)
}

/// A late Main settlement may still name the retired Agent. Resolve only the
/// exact turn with both historical associations and a live builtin Plan claim.
pub(super) fn transferred_plan_owner(
    conn: &Connection,
    original: &ModeRun,
    snapshot: &Snapshot,
    turn: &str,
) -> Result<Option<(ModeRun, Snapshot)>> {
    if original.state != RunState::Stopped
        || !builtin(snapshot, "agent")
        || !super::workflow_store::already_claimed(conn, &original.id, turn)?
    {
        return Ok(None);
    }
    let owner_id: Option<String> = conn
        .query_row(
            "SELECT r.id FROM mode_runs r JOIN mode_workflow_turns t ON t.run_id=r.id
         WHERE r.session_id=?1 AND r.mode_id='plan' AND r.active_turn_id=?2 AND t.turn_id=?2",
            params![original.session_id, turn],
            |row| row.get(0),
        )
        .optional()?;
    let Some(owner_id) = owner_id else {
        return Ok(None);
    };
    let plan = repository::owned(conn, &original.session_id, &owner_id)?;
    let plan_snapshot = snapshot::require(conn, &plan.snapshot_hash)?;
    Ok(builtin(&plan_snapshot, "plan").then_some((plan, plan_snapshot)))
}

pub(super) fn draining(conn: &Connection, id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT pause_after_turn FROM mode_runs WHERE id=?1",
        [id],
        |row| row.get(0),
    )?)
}

pub(super) fn yield_run(
    conn: &Connection,
    mut run: ModeRun,
    snapshot: &Snapshot,
    action: ControlAction,
) -> Result<ContinueResult> {
    if !(builtin(snapshot, "goal") || builtin(snapshot, "plan")) {
        return Err(mode_error("MODE_INVALID_ARGUMENT"));
    }
    if run.workflow_decision.is_some() {
        return Err(mode_error("MODE_CLAIM_REJECTED"));
    }
    let tx = conn.unchecked_transaction()?;
    if run.active_turn_id.is_some() {
        tx.execute(
            "UPDATE mode_runs SET pause_after_turn=1 WHERE id=?1",
            [&run.id],
        )?;
    }
    if action == ControlAction::Interrupt || run.active_turn_id.is_none() {
        run.set_state(RunState::Paused);
    }
    repository::save(&tx, &mut run)?;
    tx.commit()?;
    let interrupt_turn_id = if action == ControlAction::Interrupt {
        run.active_turn_id.clone()
    } else {
        None
    };
    Ok(ContinueResult {
        run,
        changed: true,
        continue_run: false,
        interrupt_turn_id,
    })
}

/// Atomically revoke the foreground Plan and restore the exact parked Goal.
/// The closed Plan retains only an accounting claim; it cannot run tools or
/// continue. No new Goal claim is admitted until that claim settles.
pub(super) fn resume_parked(
    conn: &Connection,
    mut goal: ModeRun,
    snapshot: &Snapshot,
) -> Result<ContinueResult> {
    if !builtin(snapshot, "goal")
        || goal.state != RunState::Paused
        || goal.active_turn_id.is_some()
        || goal.workflow_decision.is_some()
    {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    let tx = conn.unchecked_transaction()?;
    let mut runs = repository::list_open(&tx, &goal.session_id)?.into_iter();
    let mut plan = runs.next().ok_or_else(|| mode_error("MODE_RUN_ACTIVE"))?;
    if !runs.next().is_some_and(|parked| parked.id == goal.id)
        || !builtin(&snapshot::require(&tx, &plan.snapshot_hash)?, "plan")
    {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    if plan.workflow_decision.is_some() {
        return Err(mode_error("MODE_CLAIM_REJECTED"));
    }
    if goal.budget_exhausted() {
        return Err(mode_error("MODE_BUDGET_EXHAUSTED"));
    }
    if !repository::session_mode_row(&tx, &goal.session_id)?.is_some_and(|(mode, _)| mode == "plan")
    {
        return Err(mode_error("MODE_NOT_SELECTED"));
    }
    // Only the displaced claim may be interrupted. Legacy permission and
    // execution decisions, and unrelated running turns, still block changes.
    let blocked:bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM plan_approvals WHERE session_id=?1 AND (status='pending' OR execution_state IN ('queued','running'))) OR EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running' AND id IS NOT ?2)", params![goal.session_id, plan.active_turn_id], |row| row.get(0))?;
    if blocked {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    let interrupt_turn_id = plan.active_turn_id.clone();
    plan.set_state(RunState::Stopped);
    plan.finished_at = Some(crate::db::now_ms());
    repository::save(&tx, &mut plan)?;
    repository::return_session_mode(&tx, &goal.session_id, "plan", "agent")?;
    goal.set_state(RunState::Running);
    repository::save(&tx, &mut goal)?;
    tx.commit()?;
    Ok(ContinueResult {
        run: goal,
        changed: true,
        continue_run: true,
        interrupt_turn_id,
    })
}
