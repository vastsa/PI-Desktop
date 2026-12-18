//! Host-owned handoffs between composed runs, serialized with their claims.
use std::path::Path;

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};

use super::composition_snapshot::has_stage_transition;
use super::model::{
    ClaimResult, ContinueResult, ControlAction, HandoffParams, NestedKind, RunState, StartParams,
    WaitReason,
};
use super::snapshot::{self, Snapshot};
use super::{engine, mode_error, repository, ModeRun};
use crate::db::{Database, MODE_RUN_SLOT};
use serde_json::Value;

pub fn list_open(db: &Database, session: &str) -> Result<Vec<ModeRun>> {
    repository::list_open(db.conn(), session)
}

pub fn start_explicit(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    value: &Value,
    handoff: Option<HandoffParams>,
) -> Result<ClaimResult> {
    let id = value["id"]
        .as_str()
        .ok_or_else(|| snapshot::invalid("missing mode id"))?;
    // Keep the old selected Agent/Plan RPC behavior. A queue-bound recipe
    // for a different picker, or any explicit nested recipe, is independent.
    if handoff.is_none()
        && matches!(id, "agent" | "plan" | "ptc")
        && value["source"] == "builtin"
        && repository::session_mode_row(db.conn(), &params.session_id)?
            .is_some_and(|(mode, _)| mode == id)
    {
        return super::start_builtin(db, workspace, params, value);
    }
    let selected = snapshot::validate(value, id)?;
    if id == "ptc" {
        let legacy = repository::session_mode_row(db.conn(), &params.session_id)?
            .filter(|(mode, _)| mode == id)
            .and_then(|(_, hash)| hash);
        if (value["source"] == "builtin" && legacy.is_some())
            || (value["source"] != "builtin" && legacy.as_ref() != Some(&selected.hash))
        {
            return Err(super::mode_error("MODE_SNAPSHOT_INVALID"));
        }
    }
    if selected.definition.composition.is_none() {
        return Err(mode_error("MODE_NOT_STAGED"));
    }
    engine::start_with_snapshot(db, workspace, params, Some(selected), None, handoff, true)
}

pub fn changed_parent(db: &Database, run: &ModeRun) -> Result<Option<ModeRun>> {
    run.parent_run_id
        .as_deref()
        .map(|id| repository::owned(db.conn(), &run.session_id, id))
        .transpose()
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
    Ok(conn.query_row(&format!("SELECT EXISTS(SELECT 1 FROM mode_runs r WHERE r.session_id=?1 AND r.id<>?2 AND
        ((r.state IN ('running','paused','waiting','budget_exhausted') AND ({MODE_RUN_SLOT}) >=
         coalesce((SELECT {MODE_RUN_SLOT} FROM mode_runs WHERE id=?2),1)) OR r.active_turn_id IS NOT NULL OR
        EXISTS(SELECT 1 FROM mode_workflow_turns t WHERE t.run_id=r.id AND t.turn_id=?3)))"), params![run.session_id,run.id,turn], |row| row.get(0))?)
}

fn unrelated_work(conn: &Connection, session: &str, turn: Option<&str>) -> Result<bool> {
    Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running' AND id IS NOT ?2)
        OR EXISTS(SELECT 1 FROM plan_approvals WHERE session_id=?1 AND (status='pending' OR execution_state IN ('queued','running')))",
        params![session, turn], |row| row.get(0))?)
}

pub(super) fn admit_nested(
    conn: &Connection,
    run: &mut ModeRun,
    selected: &Snapshot,
    handoff: HandoffParams,
) -> Result<bool> {
    let actual = if has_stage_transition(&selected.definition) {
        NestedKind::Staged
    } else {
        NestedKind::Single
    };
    if selected.definition.composition.is_none() || handoff.kind != actual {
        return Err(mode_error("MODE_INVALID_ARGUMENT"));
    }
    let mut parent = repository::open_run(conn, &run.session_id)?
        .filter(|parent| parent.id == handoff.parent_run_id)
        .ok_or_else(|| mode_error("MODE_RUN_ACTIVE"))?;
    engine::check_revision(&parent, handoff.expected_revision)?;
    if parent.nested_kind == Some(NestedKind::Single)
        || (actual == NestedKind::Staged && parent.nested_kind.is_some())
        || !has_stage_transition(&snapshot::require(conn, &parent.snapshot_hash)?.definition)
        || parent.composition.is_none()
        || parent.workflow_decision.is_some()
        || parent.wait_reason == Some(WaitReason::Approval)
        || parent.active_turn_id.is_some()
        || other_owner(conn, &parent, run.active_turn_id.as_deref())?
        || unrelated_work(conn, &run.session_id, run.active_turn_id.as_deref())?
    {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    if let Some(turn) = &run.active_turn_id {
        if super::workflow_store::already_claimed(conn, &parent.id, turn)? {
            return Err(mode_error("MODE_RUN_ACTIVE"));
        }
    }
    let auto_resume = parent.state == RunState::Running;
    if auto_resume {
        parent.set_state(RunState::Paused);
    }
    super::deferred::clear(conn, &parent.id)?;
    repository::save(conn, &mut parent)?;
    run.parent_run_id = Some(parent.id);
    run.nested_kind = Some(actual);
    Ok(auto_resume)
}

/// Revoke the automatic handoff for either side of a manual pause or stop.
pub(super) fn revoke_resume(conn: &Connection, run: &ModeRun) -> Result<bool> {
    Ok(conn.execute("UPDATE mode_runs SET resume_parent=0 WHERE resume_parent=1 AND (id=?1 OR parent_run_id=?1)", [&run.id])? > 0)
}

pub(super) fn resume_parent(
    conn: &Connection,
    child: &ModeRun,
    settled_turn: Option<&str>,
) -> Result<Option<ModeRun>> {
    let Some(parent_id) = &child.parent_run_id else {
        return Ok(None);
    };
    if child.state != RunState::Finished
        || child.active_turn_id.is_some()
        || child.last_error.is_some()
    {
        return Ok(None);
    }
    if conn.execute(
        "UPDATE mode_runs SET resume_parent=0 WHERE id=?1 AND resume_parent=1",
        [&child.id],
    )? == 0
    {
        return Ok(None);
    }
    let mut parent = repository::owned(conn, &child.session_id, parent_id)?;
    if parent.state != RunState::Paused
        || parent.budget_exhausted()
        || parent.active_turn_id.is_some()
        || parent.workflow_decision.is_some()
        || other_owner(conn, &parent, None)?
        || unrelated_work(conn, &parent.session_id, settled_turn)?
    {
        return Ok(None);
    }
    parent.set_state(RunState::Running);
    repository::save(conn, &mut parent)?;
    Ok(Some(parent))
}

/// Previously handed-off runs can be explicitly resumed from their frozen
/// definition even if the picker or a catalog entry has subsequently moved.
pub(super) fn frozen_resume(conn: &Connection, run: &ModeRun) -> Result<bool> {
    Ok(run.independent_input
        || conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM mode_runs WHERE parent_run_id=?1 OR (id=?1 AND parked_goal=1))",
            [&run.id],
            |row| row.get(0),
        )?)
}

pub(super) fn admit_start(conn: &Connection, run: &mut ModeRun, selected: &Snapshot) -> Result<()> {
    if let Some(mut other) = repository::open_run(conn, &run.session_id)? {
        if run.independent_input
            || !staged_builtin(selected, "plan")
            || other.nested_kind.is_some()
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
        run.parent_run_id = Some(other.id);
        run.nested_kind = Some(NestedKind::Legacy);
    }
    if other_owner(conn, run, run.active_turn_id.as_deref())?
        || (run.independent_input
            && unrelated_work(conn, &run.session_id, run.active_turn_id.as_deref())?)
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
    if !crate::sessions::is_agent_like_mode(&agent.mode_id)
        || !builtin(&previous, &agent.mode_id)
        || !agent.claimed_by(turn)
        || agent.state != RunState::Running
        || agent.nested_kind.is_some()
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
         WHERE id=?2 AND mode=?4 AND mode_snapshot_hash IS NULL
           AND EXISTS (SELECT 1 FROM turns WHERE session_id=?2 AND id=?3 AND status='running')
           AND NOT EXISTS (SELECT 1 FROM plan_approvals WHERE session_id=?2
               AND (status='pending' OR execution_state IN ('queued','running')))",
        params![now, sid, turn, agent.mode_id],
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
        || !crate::sessions::is_agent_like_mode(&original.mode_id)
        || !builtin(snapshot, &original.mode_id)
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
    if !(builtin(snapshot, "goal")
        || builtin(snapshot, "plan")
        || has_stage_transition(&snapshot.definition))
    {
        return Err(mode_error("MODE_INVALID_ARGUMENT"));
    }
    if run.workflow_decision.is_some() {
        return Err(mode_error("MODE_CLAIM_REJECTED"));
    }
    revoke_resume(conn, &run)?;
    if run.active_turn_id.is_some() {
        conn.execute(
            "UPDATE mode_runs SET pause_after_turn=1 WHERE id=?1",
            [&run.id],
        )?;
    }
    if action == ControlAction::Interrupt || run.active_turn_id.is_none() {
        run.set_state(RunState::Paused);
    }
    repository::save(conn, &mut run)?;
    let interrupt_turn_id = if action == ControlAction::Interrupt {
        run.active_turn_id.clone()
    } else {
        None
    };
    Ok(ContinueResult {
        run,
        resumed_parent: None,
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
    let mut runs = repository::list_open(conn, &goal.session_id)?.into_iter();
    let mut plan = runs.next().ok_or_else(|| mode_error("MODE_RUN_ACTIVE"))?;
    if !runs.next().is_some_and(|parked| parked.id == goal.id)
        || runs.next().is_some()
        || plan.nested_kind != Some(NestedKind::Legacy)
        || plan.parent_run_id.as_deref() != Some(&goal.id)
        || !builtin(&snapshot::require(conn, &plan.snapshot_hash)?, "plan")
    {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    if plan.workflow_decision.is_some() {
        return Err(mode_error("MODE_CLAIM_REJECTED"));
    }
    if goal.budget_exhausted() {
        return Err(mode_error("MODE_BUDGET_EXHAUSTED"));
    }
    // Only the displaced claim may be interrupted. Legacy permission and
    // execution decisions, and unrelated running turns, still block changes.
    if other_owner(conn, &plan, None)?
        || unrelated_work(conn, &goal.session_id, plan.active_turn_id.as_deref())?
    {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    let interrupt_turn_id = plan.active_turn_id.clone();
    plan.set_state(RunState::Stopped);
    plan.finished_at = Some(crate::db::now_ms());
    repository::save(conn, &mut plan)?;
    repository::return_session_mode(conn, &goal.session_id, "plan", "agent")?;
    goal.set_state(RunState::Running);
    repository::save(conn, &mut goal)?;
    Ok(ContinueResult {
        run: goal,
        resumed_parent: None,
        changed: true,
        continue_run: true,
        interrupt_turn_id,
    })
}
