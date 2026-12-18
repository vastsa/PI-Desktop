//! Apply the frozen stage interruption policy to the exact Composer Stop target.

use anyhow::Result;

use super::super::composition_snapshot::StageInterruptAction;
use super::super::model::{ContinueResult, InterruptStageParams, RunState, WaitReason};
use super::super::{deferred, handoff, mode_error, repository};
use super::{apply_finish, check_revision, close_run, load_run, require_text, unchanged};
use crate::db::Database;

/// Explicit Composer Stop. Unlike settlement or a foreground handoff, this
/// acts on the authored policy of the exact stage the user interrupted.
pub fn interrupt_stage(db: &Database, params: InterruptStageParams) -> Result<ContinueResult> {
    if let Some(turn_id) = &params.turn_id {
        require_text(turn_id, "turnId")?;
    }
    let tx = db.conn().unchecked_transaction()?;
    let (mut run, snapshot) = load_run(&tx, &params.session_id, &params.run_id)?;
    if !run.state.is_open() {
        return Err(mode_error("MODE_RUN_CLOSED"));
    }
    if run.stage_id != params.stage_id {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    let just_settled = match (run.active_turn_id.as_ref(), params.turn_id.as_ref()) {
        (Some(active), Some(target)) if active == target => false,
        (None, Some(target)) if run.settled_turns.last() == Some(target) => true,
        (None, None) => false,
        _ => return Err(mode_error("MODE_CLAIM_MISMATCH")),
    };
    // Settlement writes one revision. It must not invalidate a Stop already
    // bound to that turn, but a later revision is not that settlement race.
    if !just_settled || params.expected_revision.checked_add(1) != Some(run.revision) {
        check_revision(&run, params.expected_revision)?;
    }
    let definition = &snapshot.definition;
    let Some(action) = definition
        .stage(&run.stage_id)
        .and_then(|stage| stage.composition.as_ref())
        .and_then(|composition| composition.on_interrupt)
    else {
        return Ok(unchanged(run));
    };
    // Neither a tool's blocker nor an outstanding user decision can be
    // replaced by Stop, even if it appeared while the turn was closing.
    if run.workflow_decision.is_some() || run.wait_reason == Some(WaitReason::Blocked) {
        return Ok(unchanged(run));
    }
    if handoff::other_owner(&tx, &run, None)? {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }

    let resume_revoked = handoff::revoke_resume(&tx, &run)?;
    let interrupt_turn_id = run.active_turn_id.clone();
    if action == StageInterruptAction::Pause
        && run.state == RunState::Paused
        && deferred::due_at(&tx, &run.id)?.is_none()
        && !resume_revoked
    {
        return Ok(ContinueResult {
            interrupt_turn_id,
            ..unchanged(run)
        });
    }
    match action {
        StageInterruptAction::Pause => run.set_state(RunState::Paused),
        StageInterruptAction::Stop => {
            // A stopped claim is denied execution; keep it only so the ending
            // turn can settle its usage without touching any later run.
            close_run(&mut run, RunState::Stopped);
            run.pending_gate = None;
        }
    }
    deferred::clear(&tx, &run.id)?;
    repository::save(&tx, &mut run)?;
    apply_finish(&tx, &run, definition)?;
    tx.commit()?;
    Ok(ContinueResult {
        run,
        interrupt_turn_id,
        resumed_parent: None,
        continue_run: false,
        changed: true,
    })
}
