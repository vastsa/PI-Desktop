//! Admission for ordinary and scheduled mode turns.
use anyhow::Result;

use super::engine::{load_run, require_text, run_mode_selected, GOAL_MODE_ID};
use super::model::{ClaimParams, ClaimResult, ModeRun, Origin, RunState, WaitReason};
use super::repository::{self, GateRecord};
use super::{mode_error, workflow, workflow_store};
use crate::db::{now_ms, Database};

fn not_claimed(run: ModeRun) -> ClaimResult {
    ClaimResult {
        claimed: false,
        run,
        entered_stage: false,
        definition: None,
        workflow_inputs: None,
        changed: false,
        goal_acceptance: None,
        goal_acceptance_revision: None,
    }
}

/// `modes.claimTurn`: bind a turn to the run. A refused claim is a normal
/// answer (`claimed: false`), never an error.
pub fn claim_turn(db: &Database, params: ClaimParams) -> Result<ClaimResult> {
    claim(db, params, false)
}

pub(crate) fn claim_deferred_turn(db: &Database, params: ClaimParams) -> Result<ClaimResult> {
    claim(db, params, true)
}

fn claim(db: &Database, params: ClaimParams, deferred: bool) -> Result<ClaimResult> {
    require_text(&params.turn_id, "turnId")?;
    let conn = db.conn();
    let (mut run, snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    let composed = snapshot.definition.composition.is_some();
    if !composed && run.mode_id == GOAL_MODE_ID {
        if let Some(goal) = crate::session_goals::read_goal(db, &run.session_id)? {
            if goal.status.is_terminal()
                || goal.last_run_id.as_deref() != Some(&run.id)
                || run.budget_exhausted()
            {
                return Ok(not_claimed(run));
            }
        }
    }
    if composed {
        workflow::publication::recover_run(db, &run.id)?;
    }
    if super::handoff::other_owner(conn, &run, Some(&params.turn_id))? {
        return Ok(not_claimed(run));
    }
    if composed
        && (run.workflow_decision.is_some()
            || run.advanced_in_turn
            || run.budget_exhausted()
            || (params.origin == Origin::User
                && !run.independent_input
                && !run_mode_selected(conn, &run, false)?))
    {
        return Ok(not_claimed(run));
    }
    if run.claimed_by(&params.turn_id) && run.state == RunState::Running {
        let workflow_inputs = workflow::claim_inputs(conn, &run, &snapshot.definition)?;
        let goal_contract = if !composed && run.mode_id == GOAL_MODE_ID {
            crate::session_goals::read_goal(db, &run.session_id)?
                .map(|g| (g.acceptance, g.acceptance_revision))
        } else {
            None
        };
        let goal_acceptance = goal_contract.as_ref().and_then(|v| v.0.clone());
        let goal_acceptance_revision = goal_contract.map(|v| v.1);
        return Ok(ClaimResult {
            claimed: true,
            run,
            entered_stage: false,
            workflow_inputs: workflow_inputs.clone(),
            definition: Some(snapshot.value),
            changed: false,
            goal_acceptance,
            goal_acceptance_revision,
        });
    }
    if !run.state.is_open()
        || run.active_turn_id.is_some()
        || run.revision != params.expected_revision
        || run.wait_reason == Some(WaitReason::Blocked)
    {
        return Ok(not_claimed(run));
    }
    if deferred {
        if !composed
            || params.origin != Origin::Host
            || run.state != RunState::Paused
            || !snapshot
                .definition
                .composition
                .as_ref()
                .is_some_and(|composition| composition.objective)
            || !super::deferred::due_at(conn, &run.id)?.is_some_and(|due| due <= now_ms())
            || !super::deferred::can_admit(conn, &run.session_id, &params.turn_id)?
        {
            return Ok(not_claimed(run));
        }
        run.set_state(RunState::Running);
    }
    let mut superseded_ask = None;
    match params.origin {
        Origin::Host => {
            if run.state != RunState::Running || run.budget_exhausted() {
                return Ok(not_claimed(run));
            }
        }
        Origin::Approval => {
            if run.state != RunState::Running {
                return Ok(not_claimed(run));
            }
        }
        Origin::User => {
            match (run.state, run.wait_reason) {
                (RunState::Waiting, Some(WaitReason::Approval)) => {
                    // A message instead of a decision rejects the ask gate.
                    superseded_ask = snapshot
                        .definition
                        .stage(&run.stage_id)
                        .and_then(|stage| stage.exit.len().checked_sub(1));
                }
                (RunState::Waiting, Some(WaitReason::Retries)) => {
                    let stage = run.stage_id.clone();
                    run.clear_retries(&stage);
                }
                _ => {}
            }
            run.set_state(RunState::Running);
        }
    }
    if composed && workflow_store::already_claimed(conn, &run.id, &params.turn_id)? {
        return Ok(not_claimed(run));
    }
    let workflow_inputs = workflow::claim_inputs(conn, &run, &snapshot.definition)?;
    let entered_stage = run.stage_entered;
    run.stage_entered = false;
    run.advanced_in_turn = false;
    run.pending_gate = None;
    run.last_error = None;
    run.active_turn_id = Some(params.turn_id);
    run.active_origin = Some(params.origin);
    let tx = conn.unchecked_transaction()?;
    if let Some(gate_index) = superseded_ask {
        repository::record_gate(
            &tx,
            &run.id,
            GateRecord {
                stage_id: &run.stage_id,
                gate_index,
                action: "ask",
                passed: Some(false),
                evidence: Some("superseded by a user message"),
                tool_call_id: None,
            },
        )?;
    }
    if composed {
        if let Some(accounting) = &mut run.stage_accounting {
            accounting.claim(&run.stage_id);
        }
        let turn = run
            .active_turn_id
            .as_deref()
            .ok_or_else(|| mode_error("MODE_CLAIM_MISMATCH"))?;
        workflow_store::record_claim(&tx, &run.id, turn)?;
        super::deferred::clear(&tx, &run.id)?;
    }
    repository::save(&tx, &mut run)?;
    let goal_contract = if !composed && run.mode_id == GOAL_MODE_ID {
        crate::session_goals::read_goal_conn(&tx, &run.session_id)?
            .map(|g| (g.acceptance, g.acceptance_revision))
    } else {
        None
    };
    let goal_acceptance = goal_contract.as_ref().and_then(|v| v.0.clone());
    let goal_acceptance_revision = goal_contract.map(|v| v.1);
    tx.commit()?;
    Ok(ClaimResult {
        claimed: true,
        run,
        entered_stage,
        definition: Some(snapshot.value),
        workflow_inputs,
        changed: true,
        goal_acceptance,
        goal_acceptance_revision,
    })
}
