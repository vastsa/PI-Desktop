//! Run state machine: start, claims, settlement, control, approval and the
//! session-mode coupling. Gate evaluation lives in `gates.rs`.
//!
//! The claim / revision-CAS / budget / settlement design is ported from PR
//! #2141 by new-Beginner (`goals/lifecycle.rs`, `goals/execution.rs`).

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;
use serde_json::Value;

use super::artifacts;
use super::budget::RunBudget;
use super::composition_snapshot::StageInterruptAction;
use super::model::{
    ClaimResult, ContinueResult, ControlAction, ControlParams, HandoffParams, InterruptStageParams,
    ModeRun, NestedKind, Origin, ResolveAction, ResolveParams, RunState, SettleParams, StartParams,
    TurnOutcome, UpdateParams, WaitReason, MAX_SAFE_INTEGER, MAX_TEXT_BYTES, SETTLED_TURNS_KEPT,
};
use super::repository::{self, GateRecord};
use super::snapshot::{self, ModeDefinition, Snapshot};
use super::{mode_error, mode_error_detail};
use super::{stage_usage, workflow, workflow_store};
use crate::db::{now_ms, Database};

/// The builtin Goal mode id.
pub(super) const GOAL_MODE_ID: &str = "goal";

/// Where a passed stage leads.
pub(super) enum Transition {
    Advanced(String),
    Finished,
}

fn invalid_argument(detail: &str) -> anyhow::Error {
    mode_error_detail("MODE_INVALID_ARGUMENT", detail)
}

pub(super) fn require_text(value: &str, name: &str) -> Result<()> {
    if value.trim().is_empty() {
        return Err(invalid_argument(&format!("{name} is required")));
    }
    if value.len() > MAX_TEXT_BYTES {
        return Err(invalid_argument(&format!("{name} is too long")));
    }
    Ok(())
}

/// Leave the stage after every gate passed: advance to `next`, or finish the
/// run and hand the session back to `returnTo`. The caller persists `run`
/// and calls `apply_finish` inside the same transaction.
pub(super) fn pass_transition(run: &mut ModeRun, definition: &ModeDefinition) -> Transition {
    let next = definition
        .stage(&run.stage_id)
        .and_then(|stage| stage.next.clone());
    match next {
        Some(next) => {
            let previous = run.stage_id.clone();
            run.clear_retries(&previous);
            run.enter_stage(&next);
            run.set_state(RunState::Running);
            Transition::Advanced(next)
        }
        None => {
            finish(run, RunState::Finished);
            Transition::Finished
        }
    }
}

pub(super) fn finish(run: &mut ModeRun, state: RunState) {
    close_run(run, state);
    run.clear_claim();
}

fn close_run(run: &mut ModeRun, state: RunState) {
    run.set_state(state);
    run.advanced_in_turn = false;
    run.finished_at = Some(now_ms());
}

/// Session-side effect of a closed run.
pub(super) fn apply_finish(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
) -> Result<()> {
    if run.state.is_open() || run.independent_input {
        return Ok(());
    }
    repository::return_session_mode(conn, &run.session_id, &run.mode_id, &definition.return_to)
}

pub(super) fn load_run(
    conn: &Connection,
    session_id: &str,
    run_id: &str,
) -> Result<(ModeRun, Snapshot)> {
    let run = repository::owned(conn, session_id, run_id)?;
    let snapshot = snapshot::require(conn, &run.snapshot_hash)?;
    Ok((run, snapshot))
}

/// The session's open run.
pub fn open_run(db: &Database, session_id: &str) -> Result<Option<ModeRun>> {
    repository::open_run(db.conn(), session_id)
}

/// `modes.start`: open a run of the session's staged mode for the user turn
/// that started it. `workspace` receives template artifacts.
pub fn start(db: &Database, workspace: &Path, params: StartParams) -> Result<ClaimResult> {
    start_with_snapshot(db, workspace, params, None, None, None, false)
}

/// Start a shipped Agent, PTC or Plan recipe without changing the input preference.
pub fn start_builtin(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    value: &Value,
) -> Result<ClaimResult> {
    let (mode, hash) = repository::session_mode_row(db.conn(), &params.session_id)?
        .ok_or_else(|| mode_error("MODE_SESSION_NOT_FOUND"))?;
    if !matches!(mode.as_str(), "agent" | "ptc" | "plan")
        || (mode == "ptc" && hash.is_some())
        || value["source"] != "builtin"
    {
        return Err(mode_error("MODE_SNAPSHOT_INVALID"));
    }
    let selected = snapshot::validate(value, &mode)?;
    if selected.definition.composition.is_none() {
        return Err(mode_error("MODE_SNAPSHOT_INVALID"));
    }
    // PTC, like Agent, is a persistent input preference. Its one-turn
    // recipe must not switch the session (or a reused scheduled task) to Agent.
    start_with_snapshot(
        db,
        workspace,
        params,
        Some(selected),
        None,
        None,
        mode == "ptc",
    )
}

pub(super) fn run_mode_selected(
    conn: &Connection,
    run: &ModeRun,
    allow_goal_input_reset: bool,
) -> Result<bool> {
    Ok(
        repository::session_mode_row(conn, &run.session_id)?.is_some_and(|(mode, _)| {
            mode == run.mode_id
                || (allow_goal_input_reset && run.mode_id == GOAL_MODE_ID && mode == "agent")
        }),
    )
}

/// An explicit queued Goal starts independently from the input preference.
pub fn start_goal(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    value: &Value,
) -> Result<ClaimResult> {
    start_with_snapshot(
        db,
        workspace,
        params,
        Some(snapshot::validate(value, GOAL_MODE_ID)?),
        None,
        None,
        false,
    )
}

/// Transfer an already-running composed Agent turn to the shipped read-only Plan.
pub fn enter_plan(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    agent_run_id: &str,
    value: &Value,
) -> Result<ClaimResult> {
    require_text(&params.input, "objective")?;
    let selected = snapshot::validate(value, "plan")?;
    let draft = selected
        .definition
        .composition
        .as_ref()
        .filter(|c| c.objective)
        .and_then(|c| selected.definition.stage(&c.entry));
    if value["source"] != "builtin"
        || !draft.is_some_and(|stage| {
            stage.permission == snapshot::ModePermission::Contract
                && stage
                    .composition
                    .as_ref()
                    .is_some_and(|c| c.inputs.iter().any(|input| input == "objective"))
        })
    {
        return Err(mode_error("MODE_SNAPSHOT_INVALID"));
    }
    start_with_snapshot(
        db,
        workspace,
        params,
        Some(selected),
        Some(agent_run_id),
        None,
        false,
    )
}

pub(super) fn start_with_snapshot(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    explicit: Option<Snapshot>,
    agent_run_id: Option<&str>,
    handoff: Option<HandoffParams>,
    independent_input: bool,
) -> Result<ClaimResult> {
    require_text(&params.turn_id, "turnId")?;
    if params.input.len() > MAX_TEXT_BYTES {
        return Err(invalid_argument("input is too long"));
    }
    let conn = db.conn();
    let (mode, hash) = repository::session_mode_row(conn, &params.session_id)?
        .ok_or_else(|| mode_error("MODE_SESSION_NOT_FOUND"))?;
    let explicit_goal_start = explicit.is_some();
    let snapshot = match explicit {
        Some(snapshot) => snapshot,
        None => match hash {
            Some(hash) => snapshot::load(conn, &hash)?,
            None => None,
        }
        .filter(|snapshot| snapshot.definition.id == mode && snapshot.definition.is_staged())
        .ok_or_else(|| mode_error("MODE_NOT_STAGED"))?,
    };
    if !snapshot.definition.is_staged() {
        return Err(mode_error("MODE_NOT_STAGED"));
    }
    let definition = &snapshot.definition;
    let legacy_goal = definition.composition.is_none() && definition.id == GOAL_MODE_ID;
    // A persistent, editable Goal budget wins over the shipped default when
    // resuming an existing Goal. Zero token budget is preserved as a strict
    // zero cap; new Goals have no durable row yet and use the snapshot default.
    let saved_goal_budget = if legacy_goal && !explicit_goal_start {
        crate::session_goals::read_goal(db, &params.session_id)?
            .filter(|goal| {
                matches!(
                    goal.status,
                    crate::session_goals::GoalStatus::Active
                        | crate::session_goals::GoalStatus::Paused
                )
            })
            .map(|goal| RunBudget {
                max_turns: goal
                    .max_turns
                    .map(|limit| limit.saturating_sub(goal.turns_used).max(0)),
                max_tokens: goal
                    .max_tokens
                    .map(|limit| limit.saturating_sub(goal.tokens_used).max(0)),
            })
    } else {
        None
    };
    let persistent = saved_goal_budget.is_some();
    let budget = saved_goal_budget.unwrap_or(RunBudget {
        max_turns: definition.budget.max_turns,
        max_tokens: definition.budget.max_tokens,
    });
    if persistent && (budget.max_turns == Some(0) || budget.max_tokens == Some(0)) {
        return Err(mode_error("MODE_BUDGET_EXHAUSTED"));
    }
    let first = match &definition.composition {
        Some(composition) => definition.stage(&composition.entry),
        None => definition.stages.first(),
    }
    .ok_or_else(|| mode_error("MODE_NOT_STAGED"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let artifact_paths: BTreeMap<String, String> = definition
        .artifacts
        .iter()
        .filter(|artifact| artifact.storage.is_none())
        .map(|artifact| {
            (
                artifact.id.clone(),
                snapshot::substitute_run_id(&artifact.path, &id),
            )
        })
        .collect();
    let now = now_ms();
    let mut run = ModeRun {
        details: None,
        workflow_decision: None,
        composition: snapshot
            .value
            .get("composition")
            .filter(|_| definition.composition.is_some())
            .cloned(),
        id,
        parent_run_id: None,
        nested_kind: None,
        independent_input,
        session_id: params.session_id,
        mode_id: definition.id.clone(),
        snapshot_hash: snapshot.hash.clone(),
        input: params.input,
        stage_id: first.id.clone(),
        state: RunState::Running,
        wait_reason: None,
        last_error: None,
        revision: 1,
        active_turn_id: Some(params.turn_id),
        active_origin: Some(Origin::User),
        // This claim reports the entry itself.
        stage_entered: false,
        advanced_in_turn: false,
        pending_gate: None,
        retry_counts: BTreeMap::new(),
        logical_rounds: definition.composition.is_some(),
        rounds_completed: 0,
        tokens_used: 0,
        stage_accounting: None,
        elapsed_ms: 0,
        active_since_ms: Some(now),
        max_turns: budget.max_turns,
        max_tokens: budget.max_tokens,
        artifact_paths,
        settled_turns: Vec::new(),
        completion_report: None,
        created_at: now,
        updated_at: now,
        finished_at: None,
    };
    let tx = conn.unchecked_transaction()?;
    snapshot::store(&tx, &snapshot)?;
    let auto_resume;
    let original_request = if let Some(agent_run_id) = agent_run_id {
        auto_resume = false;
        Some(super::handoff::transfer_agent_claim(
            &tx,
            &run,
            agent_run_id,
        )?)
    } else {
        auto_resume = if let Some(handoff) = handoff {
            super::handoff::admit_nested(&tx, &mut run, &snapshot, handoff)?
        } else {
            super::handoff::admit_start(&tx, &mut run, &snapshot)?;
            false
        };
        None
    };
    if definition.composition.is_some() {
        let request = original_request.unwrap_or_else(|| run.input.clone());
        stage_usage::initialize(&tx, &mut run, definition, &request)?;
        if run.stage_accounting.is_some() && run.budget_exhausted() {
            return Err(mode_error("MODE_BUDGET_EXHAUSTED"));
        }
        repository::insert(&tx, &run)?;
        if auto_resume {
            tx.execute(
                "UPDATE mode_runs SET resume_parent=1 WHERE id=?1",
                [&run.id],
            )?;
        }
        workflow_store::insert(&tx, &run, &request)?;
        let turn = run
            .active_turn_id
            .as_deref()
            .ok_or_else(|| mode_error("MODE_CLAIM_MISMATCH"))?;
        workflow_store::record_claim(&tx, &run.id, turn)?;
        if super::goal_acceptance::supports(definition) {
            super::goal_acceptance::allow_initialization(&tx, &run.id, turn)?;
        }
    } else {
        repository::insert(&tx, &run)?;
    }
    run.details = super::deferred::details(&tx, &run, definition)?;
    let workflow_inputs = workflow::collect_inputs(&tx, &run, definition, true)?;
    if legacy_goal {
        if explicit_goal_start {
            crate::session_goals::replace_goal_for_run(&tx, &run)?;
        } else if crate::session_goals::read_goal_conn(&tx, &run.session_id)?.is_some() {
            crate::session_goals::bind_goal_run(&tx, &run)?;
        }
    }
    let goal_contract = if legacy_goal {
        crate::session_goals::read_goal_conn(&tx, &run.session_id)?
            .map(|g| (g.acceptance, g.acceptance_revision))
    } else {
        None
    };
    let goal_acceptance = goal_contract.as_ref().and_then(|v| v.0.clone());
    let goal_acceptance_revision = goal_contract.map(|v| v.1);
    tx.commit()?;
    if let Err(error) = artifacts::seed_templates(workspace, definition, &run.artifact_paths) {
        // The run is valid without its templates; the agent writes the file.
        tracing::warn!(run_id = %run.id, %error, "mode run template seeding failed");
    }
    Ok(ClaimResult {
        claimed: true,
        run,
        entered_stage: true,
        definition: Some(snapshot.value),
        workflow_inputs,
        changed: true,
        goal_acceptance,
        goal_acceptance_revision,
    })
}

fn remember_settled(run: &mut ModeRun, turn_id: &str) {
    run.settled_turns.push(turn_id.to_string());
    let excess = run.settled_turns.len().saturating_sub(SETTLED_TURNS_KEPT);
    if excess > 0 {
        run.settled_turns.drain(..excess);
    }
}

/// `modes.settleTurn`: account a finished turn and decide whether the Host
/// should start the next one. Idempotent per turn id.
pub fn settle_turn(db: &Database, params: SettleParams) -> Result<ContinueResult> {
    require_text(&params.turn_id, "turnId")?;
    let conn = db.conn();
    let (mut run, mut snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    if let Some(owner) =
        super::handoff::transferred_plan_owner(conn, &run, &snapshot, &params.turn_id)?
    {
        (run, snapshot) = owner;
    }
    if run.settled_turns.iter().any(|turn| turn == &params.turn_id) {
        return Ok(unchanged(run));
    }
    let held = run.claimed_by(&params.turn_id);
    let was_open = run.state.is_open();
    let mut tx = conn.unchecked_transaction()?;
    let composed = snapshot.definition.composition.is_some();
    if composed && !held {
        return Ok(unchanged(run));
    }
    if composed
        && run.state != RunState::Stopped
        && !(run.state == RunState::Paused && super::handoff::draining(&tx, &run.id)?)
        && params.outcome == TurnOutcome::Completed
        && !run.advanced_in_turn
        && snapshot
            .definition
            .stage(&run.stage_id)
            .and_then(|stage| stage.composition.as_ref())
            .is_some_and(|composition| composition.output.history)
    {
        if let Some(handoff) = params.handoff.as_deref() {
            workflow_store::append_handoff(&tx, &run, &params.turn_id, handoff)?;
        }
    }
    remember_settled(&mut run, &params.turn_id);
    run.tokens_used = run
        .tokens_used
        .saturating_add(params.tokens.max(0))
        .min(MAX_SAFE_INTEGER);
    if let Some(accounting) = &mut run.stage_accounting {
        accounting.settle_turn(params.tokens);
    }
    if !run.logical_rounds && params.outcome == TurnOutcome::Completed {
        run.rounds_completed = run.rounds_completed.saturating_add(1);
    }
    let definition = &snapshot.definition;
    let mut continue_run = false;
    if held && run.state.is_open() {
        run.clear_claim();
        match params.outcome {
            // A model blocker is durable even if closing its turn aborts or errors.
            _ if run.wait_reason == Some(WaitReason::Blocked) => {}
            _ if composed && run.workflow_decision.is_some() => {}
            TurnOutcome::Aborted => run.set_state(RunState::Paused),
            TurnOutcome::Error => {
                run.set_waiting(WaitReason::Error);
                let error = params.error.as_deref().unwrap_or("the turn failed");
                run.last_error = Some(super::model::tail(error, 2_000));
            }
            TurnOutcome::Completed if run.state == RunState::Running => {
                let stage = definition.stage(&run.stage_id);
                if run.advanced_in_turn || stage.is_some_and(|stage| stage.looping) {
                    if !run.advanced_in_turn {
                        run.settle_workflow_round();
                    }
                    continue_run = true;
                } else if composed {
                    continue_run =
                        stage_usage::settle_without_submission(&mut tx, &mut run, definition)?;
                } else if stage.is_some_and(|stage| stage.exit.is_empty()) {
                    continue_run = matches!(
                        pass_transition(&mut run, definition),
                        Transition::Advanced(_)
                    );
                } else {
                    run.set_waiting(WaitReason::TurnEnd);
                }
            }
            TurnOutcome::Completed => {}
        }
        if super::handoff::draining(&tx, &run.id)?
            && run.workflow_decision.is_none()
            && run.state.is_open()
            && run.wait_reason != Some(WaitReason::Blocked)
        {
            run.set_state(RunState::Paused);
            continue_run = false;
        }
        if continue_run && run.budget_exhausted() {
            run.set_state(RunState::BudgetExhausted);
            continue_run = false;
        }
        run.advanced_in_turn = false;
    } else if held {
        run.clear_claim();
    }
    if !composed && run.mode_id == GOAL_MODE_ID && run.state.is_open() {
        if let Some(goal) = crate::session_goals::read_goal_conn(&tx, &run.session_id)? {
            if goal.status.is_terminal() || goal.last_run_id.as_deref() != Some(&run.id) {
                finish(&mut run, RunState::Stopped);
                continue_run = false;
            } else if run.budget_exhausted()
                && run.state == RunState::Paused
                && goal.next_due_at.is_some()
            {
                run.set_state(RunState::BudgetExhausted);
            }
        }
    }
    if composed && super::deferred::due_at(&tx, &run.id)?.is_some() {
        if run.state == RunState::Paused && run.budget_exhausted() {
            run.set_state(RunState::BudgetExhausted);
            continue_run = false;
        }
        if run.state != RunState::Paused || params.outcome != TurnOutcome::Completed {
            super::deferred::clear(&tx, &run.id)?;
        }
    }
    if composed && params.outcome != TurnOutcome::Completed {
        super::handoff::revoke_resume(&tx, &run)?;
    }
    repository::save(&tx, &mut run)?;
    if !composed || was_open {
        apply_finish(&tx, &run, definition)?;
    }
    if !composed && run.mode_id == GOAL_MODE_ID {
        crate::session_goals::sync_goal_run_settlement(&tx, &run)?;
    }
    let resumed_parent = if params.outcome == TurnOutcome::Completed {
        super::handoff::resume_parent(&tx, &run, Some(&params.turn_id))?
    } else {
        None
    };
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
        run,
        continue_run: continue_run || resumed_parent.is_some(),
        resumed_parent,
        changed: true,
    })
}

pub(super) fn check_revision(run: &ModeRun, expected: i64) -> Result<()> {
    if run.revision != expected {
        return Err(mode_error("MODE_REVISION_CONFLICT"));
    }
    Ok(())
}

fn unchanged(run: ModeRun) -> ContinueResult {
    ContinueResult {
        interrupt_turn_id: None,
        resumed_parent: None,
        run,
        continue_run: false,
        changed: false,
    }
}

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
    if super::handoff::other_owner(&tx, &run, None)? {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }

    let resume_revoked = super::handoff::revoke_resume(&tx, &run)?;
    let interrupt_turn_id = run.active_turn_id.clone();
    if action == StageInterruptAction::Pause
        && run.state == RunState::Paused
        && super::deferred::due_at(&tx, &run.id)?.is_none()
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
    super::deferred::clear(&tx, &run.id)?;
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

/// `modes.control`: user pause / resume / stop.
pub fn control(db: &Database, params: ControlParams) -> Result<ContinueResult> {
    let tx = db.conn().unchecked_transaction()?;
    let pause = params.action == ControlAction::Pause;
    let result = control_in(&tx, params)?;
    if (result.changed || pause) && result.run.composition.is_some() {
        super::deferred::clear(&tx, &result.run.id)?;
    }
    if pause
        && result.changed
        && result.run.composition.is_none()
        && result.run.mode_id == GOAL_MODE_ID
    {
        crate::session_goals::pause_goal_run(&tx, &result.run)?;
    }
    tx.commit()?;
    Ok(result)
}

pub(crate) fn control_in(conn: &Connection, params: ControlParams) -> Result<ContinueResult> {
    let (mut run, snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    check_revision(&run, params.expected_revision)?;
    if !run.state.is_open() {
        return Err(mode_error("MODE_RUN_CLOSED"));
    }
    let composed = snapshot.definition.composition.is_some();
    if matches!(
        params.action,
        ControlAction::PauseAfterTurn | ControlAction::Interrupt
    ) {
        return super::handoff::yield_run(conn, run, &snapshot, params.action);
    }
    let draining =
        composed && run.active_turn_id.is_some() && super::handoff::draining(conn, &run.id)?;
    if draining && !(params.action == ControlAction::Stop && run.state == RunState::Paused) {
        return Err(mode_error("MODE_TURN_ACTIVE"));
    }
    let replacing = params.action == ControlAction::Replace;
    let interrupt_turn_id = if replacing {
        if run.nested_kind.is_some() || super::handoff::other_owner(conn, &run, None)? {
            return Err(mode_error("MODE_RUN_ACTIVE"));
        }
        if run.workflow_decision.is_some() || !run_mode_selected(conn, &run, true)? {
            return Err(mode_error("MODE_CLAIM_REJECTED"));
        }
        Some(
            run.active_turn_id
                .clone()
                .ok_or_else(|| mode_error("MODE_CLAIM_MISMATCH"))?,
        )
    } else {
        None
    };
    if composed
        && params.action == ControlAction::Resume
        && super::handoff::other_owner(conn, &run, None)?
    {
        return super::handoff::resume_parked(conn, run, &snapshot);
    }
    if composed && matches!(params.action, ControlAction::Pause | ControlAction::Resume) {
        if run.workflow_decision.is_some() {
            return Ok(unchanged(run));
        }
        if params.action == ControlAction::Resume {
            if run.budget_exhausted() {
                return Ok(unchanged(run));
            }
            if !super::handoff::frozen_resume(conn, &run)? && !run_mode_selected(conn, &run, true)?
            {
                return Err(mode_error("MODE_NOT_SELECTED"));
            }
        }
    }
    let resume_revoked = composed
        && params.action != ControlAction::Resume
        && super::handoff::revoke_resume(conn, &run)?;
    let mut continue_run = false;
    match params.action {
        ControlAction::PauseAfterTurn | ControlAction::Interrupt => unreachable!(),
        // The current turn runs to its end; only Host continuation stops.
        ControlAction::Pause => match run.state {
            RunState::Running | RunState::Waiting | RunState::BudgetExhausted => {
                run.set_state(RunState::Paused)
            }
            RunState::Paused if resume_revoked => {}
            _ => return Ok(unchanged(run)),
        },
        ControlAction::Resume
            if !composed
                && run.mode_id == GOAL_MODE_ID
                && crate::session_goals::read_goal_conn(conn, &run.session_id)?.is_some()
                && run.budget_exhausted() =>
        {
            return Err(mode_error("MODE_BUDGET_EXHAUSTED"));
        }
        ControlAction::Resume => match (run.state, run.wait_reason) {
            (RunState::Paused | RunState::BudgetExhausted, _)
            | (RunState::Waiting, Some(WaitReason::Blocked)) => {
                run.set_state(RunState::Running);
                continue_run = run.active_turn_id.is_none();
            }
            _ => return Ok(unchanged(run)),
        },
        ControlAction::Stop | ControlAction::Remove | ControlAction::Replace => {
            if draining
                || matches!(
                    run.nested_kind,
                    Some(NestedKind::Staged | NestedKind::Single)
                )
            {
                // The closed run retains its own final usage claim, not execution.
                close_run(&mut run, RunState::Stopped);
                run.pending_gate = None;
            } else {
                finish(&mut run, RunState::Stopped);
            }
        }
    }
    if composed && !run.state.is_open() {
        workflow_store::clear_decision(conn, &run.id)?;
        run.workflow_decision = None;
    }
    repository::save(conn, &mut run)?;
    if !replacing {
        apply_finish(conn, &run, &snapshot.definition)?;
    }
    if !composed && run.mode_id == GOAL_MODE_ID && params.action != ControlAction::Pause {
        crate::session_goals::sync_goal_run_settlement(conn, &run)?;
    }
    Ok(ContinueResult {
        interrupt_turn_id,
        resumed_parent: None,
        run,
        continue_run,
        changed: true,
    })
}

/// `modes.update`: the user edits the objective or the budget of an open run.
/// Both apply from the next claim. An empty update is a no-op.
pub fn update(db: &Database, params: UpdateParams) -> Result<ContinueResult> {
    if let Some(input) = &params.input {
        require_text(input, "input")?;
    }
    if let Some(budget) = &params.budget {
        let (run, snapshot) = load_run(db.conn(), &params.session_id, &params.run_id)?;
        if snapshot.definition.composition.is_some() || run.mode_id == GOAL_MODE_ID {
            let min_tokens = if snapshot.definition.composition.is_some() {
                1
            } else {
                0
            };
            if budget
                .max_turns
                .is_some_and(|turns| !(1..=snapshot::MAX_TURNS).contains(&turns))
                || budget
                    .max_tokens
                    .is_some_and(|tokens| !(min_tokens..=MAX_SAFE_INTEGER).contains(&tokens))
            {
                return Err(invalid_argument(
                    "Goal budget is outside its supported range",
                ));
            }
        } else {
            budget.validate().map_err(invalid_argument)?;
        }
    }
    let conn = db.conn();
    let (mut run, snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    check_revision(&run, params.expected_revision)?;
    if !run.state.is_open() {
        return Err(mode_error("MODE_RUN_CLOSED"));
    }
    let mut changed = false;
    if let Some(input) = params.input.filter(|input| *input != run.input) {
        if let Some(composition) = &snapshot.definition.composition {
            if !composition.objective
                || workflow_store::has_submissions(conn, &run.id)?
                || run.workflow_decision.is_some()
            {
                return Err(mode_error("MODE_OBJECTIVE_LOCKED"));
            }
        }
        run.input = input;
        changed = true;
    }
    if let Some(budget) = params.budget {
        if (run.max_turns, run.max_tokens) != (budget.max_turns, budget.max_tokens) {
            run.max_turns = budget.max_turns;
            run.max_tokens = budget.max_tokens;
            // A raised limit lets an exhausted run be resumed; it does not
            // resume it by itself.
            changed = true;
        }
    }
    let acceptance = params.acceptance.as_deref().map(str::trim);
    if let Some(text) = acceptance {
        if !super::goal_acceptance::supports(&snapshot.definition) {
            return Err(mode_error("MODE_INVALID_ARGUMENT"));
        }
        super::goal_acceptance::validate(text)?;
    }
    let tx = conn.unchecked_transaction()?;
    if let Some(text) = acceptance {
        changed |= super::goal_acceptance::save_user(&tx, &run.id, text)?;
    }
    if !changed {
        return Ok(unchanged(run));
    }
    if snapshot.definition.composition.is_some()
        && run.budget_exhausted()
        && super::deferred::due_at(&tx, &run.id)?.is_some()
    {
        if run.active_turn_id.is_none() && run.state == RunState::Paused {
            run.set_state(RunState::BudgetExhausted);
        }
        super::deferred::clear(&tx, &run.id)?;
    }
    repository::save(&tx, &mut run)?;
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
        resumed_parent: None,
        run,
        continue_run: false,
        changed: true,
    })
}

/// `modes.resolve`: the user's answer to an `ask` gate.
pub fn resolve(db: &Database, params: ResolveParams) -> Result<ContinueResult> {
    let conn = db.conn();
    let (mut run, snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    check_revision(&run, params.expected_revision)?;
    if run.state != RunState::Waiting || run.wait_reason != Some(WaitReason::Approval) {
        return Err(mode_error("MODE_NOT_AWAITING_APPROVAL"));
    }
    let definition = &snapshot.definition;
    if params.feedback.as_ref().is_some_and(|feedback| {
        definition.composition.is_none()
            || params.action != ResolveAction::Reject
            || feedback.len() > 4096
    }) {
        return Err(mode_error("MODE_INVALID_ARGUMENT"));
    }
    if definition.composition.is_some() {
        return workflow::resolve(db, run, definition, params);
    }
    if params.action == ResolveAction::Start || params.artifact_revision.is_some() {
        return Err(mode_error("MODE_NOT_AWAITING_APPROVAL"));
    }
    let gate_index = definition
        .stage(&run.stage_id)
        .and_then(|stage| stage.exit.len().checked_sub(1))
        .unwrap_or(0);
    let stage_id = run.stage_id.clone();
    let approved = params.action == ResolveAction::Approve;
    let mut continue_run = false;
    if approved {
        if let Transition::Advanced(_) = pass_transition(&mut run, definition) {
            // A turn still holding the claim continues from its own
            // settlement; otherwise Main starts the next turn now.
            let claimed = run.active_turn_id.is_some();
            run.advanced_in_turn = claimed;
            continue_run = !claimed;
        }
    } else {
        run.set_waiting(WaitReason::TurnEnd);
    }
    let tx = conn.unchecked_transaction()?;
    repository::record_gate(
        &tx,
        &run.id,
        GateRecord {
            stage_id: &stage_id,
            gate_index,
            action: "ask",
            passed: Some(approved),
            evidence: Some(if approved { "approved" } else { "rejected" }),
            tool_call_id: None,
        },
    )?;
    repository::save(&tx, &mut run)?;
    apply_finish(&tx, &run, definition)?;
    crate::session_goals::sync_goal_run_settlement(&tx, &run)?;
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
        resumed_parent: None,
        run,
        continue_run,
        changed: true,
    })
}

/// Startup fence: interrupted and timed mode work needs fresh user intent.
/// This revokes dispatch authority; it does not replay or settle old turns.
pub fn recover(db: &Database) -> Result<usize> {
    workflow::publication::recover_all(db)?;
    let tx = db.conn().unchecked_transaction()?;
    let ids = repository::release_stale_claims(&tx)?;
    for id in &ids {
        let run = repository::by_id(&tx, id)?;
        if run.composition.is_none() {
            crate::session_goals::sync_goal_run_settlement(&tx, &run)?;
        }
    }
    let paused_goals = crate::session_goals::pause_at_startup(&tx)?;
    tx.commit()?;
    Ok(ids.len() + paused_goals)
}

/// Verify a `tools.execute` Bash call that claims to run a pending `run`
/// gate: same run, claim held, the gate pending, the snapshot command
/// byte-for-byte. Anything else is `MODE_GATE_MISMATCH`.
pub fn verify_gate_command(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    run_id: &str,
    gate_index: i64,
    command: &str,
) -> Result<()> {
    let mismatch = || mode_error("MODE_GATE_MISMATCH");
    let (run, snapshot) = load_run(db.conn(), session_id, run_id).map_err(|_| mismatch())?;
    let claim_ok = run.state == RunState::Running
        && run.active_turn_id.is_some()
        && turn_id.is_none_or(|turn| run.claimed_by(turn));
    if !claim_ok || run.pending_gate != Some(gate_index) {
        return Err(mismatch());
    }
    let expected = usize::try_from(gate_index)
        .ok()
        .and_then(|index| snapshot.definition.stage(&run.stage_id)?.exit.get(index));
    match expected {
        Some(snapshot::ModeGate::Run {
            command: expected, ..
        }) if expected == command => Ok(()),
        _ => Err(mismatch()),
    }
}

#[path = "session_mode.rs"]
mod session_mode;
pub use session_mode::{
    configure_session_mode, prepare_session_mode, reset_goal_input, store_session_snapshot,
    PreparedMode,
};
