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
use super::model::{
    ClaimParams, ClaimResult, ContinueResult, ControlAction, ControlParams, ModeRun, Origin,
    ResolveAction, ResolveParams, RunState, SettleParams, StartParams, TurnOutcome, UpdateParams,
    WaitReason, MAX_SAFE_INTEGER, MAX_TEXT_BYTES, SETTLED_TURNS_KEPT,
};
use super::repository::{self, GateRecord};
use super::snapshot::{self, ModeDefinition, Snapshot};
use super::{mode_error, mode_error_detail};
use super::{workflow, workflow_store};
use crate::db::{now_ms, Database};

/// The builtin Goal mode id.
const GOAL_MODE_ID: &str = "goal";

/// Where a passed stage leads.
pub(super) enum Transition {
    Advanced(String),
    Finished,
}

fn invalid_argument(detail: &str) -> anyhow::Error {
    mode_error_detail("MODE_INVALID_ARGUMENT", detail)
}

fn require_text(value: &str, name: &str) -> Result<()> {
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
    run.set_state(state);
    run.clear_claim();
    run.advanced_in_turn = false;
    run.finished_at = Some(now_ms());
}

/// Session-side effect of a closed run.
pub(super) fn apply_finish(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
) -> Result<()> {
    if run.state.is_open() {
        return Ok(());
    }
    repository::return_session_mode(conn, &run.session_id, &run.mode_id, &definition.return_to)
}

fn load_run(conn: &Connection, session_id: &str, run_id: &str) -> Result<(ModeRun, Snapshot)> {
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
    start_with_snapshot(db, workspace, params, None, None)
}

/// Start a shipped Agent or Plan recipe without changing the stored input preference.
pub fn start_builtin(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    value: &Value,
) -> Result<ClaimResult> {
    let (mode, _) = repository::session_mode_row(db.conn(), &params.session_id)?
        .ok_or_else(|| mode_error("MODE_SESSION_NOT_FOUND"))?;
    if !matches!(mode.as_str(), "agent" | "plan") || value["source"] != "builtin" {
        return Err(mode_error("MODE_SNAPSHOT_INVALID"));
    }
    let selected = snapshot::validate(value, &mode)?;
    if selected.definition.composition.is_none() {
        return Err(mode_error("MODE_SNAPSHOT_INVALID"));
    }
    start_with_snapshot(db, workspace, params, Some(selected), None)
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
    start_with_snapshot(db, workspace, params, Some(selected), Some(agent_run_id))
}

fn start_with_snapshot(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    explicit: Option<Snapshot>,
    agent_run_id: Option<&str>,
) -> Result<ClaimResult> {
    require_text(&params.turn_id, "turnId")?;
    if params.input.len() > MAX_TEXT_BYTES {
        return Err(invalid_argument("input is too long"));
    }
    let conn = db.conn();
    let (mode, hash) = repository::session_mode_row(conn, &params.session_id)?
        .ok_or_else(|| mode_error("MODE_SESSION_NOT_FOUND"))?;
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
    // A new run starts with its definition's budget; updates only affect that run.
    let budget = RunBudget {
        max_turns: definition.budget.max_turns,
        max_tokens: definition.budget.max_tokens,
    };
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
    let run = ModeRun {
        workflow_decision: None,
        composition: snapshot
            .value
            .get("composition")
            .filter(|_| definition.composition.is_some())
            .cloned(),
        id,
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
        rounds_completed: 0,
        tokens_used: 0,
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
    let original_request = if let Some(agent_run_id) = agent_run_id {
        Some(super::handoff::transfer_agent_claim(
            &tx,
            &run,
            agent_run_id,
        )?)
    } else {
        super::handoff::admit_start(&tx, &run, &snapshot)?;
        None
    };
    repository::insert(&tx, &run)?;
    if definition.composition.is_some() {
        workflow_store::insert(&tx, &run, original_request.as_deref().unwrap_or(&run.input))?;
        let turn = run
            .active_turn_id
            .as_deref()
            .ok_or_else(|| mode_error("MODE_CLAIM_MISMATCH"))?;
        workflow_store::record_claim(&tx, &run.id, turn)?;
    }
    let workflow_inputs = workflow::claim_inputs(&tx, &run, definition)?;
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
    })
}

fn not_claimed(run: ModeRun) -> ClaimResult {
    ClaimResult {
        claimed: false,
        run,
        entered_stage: false,
        definition: None,
        workflow_inputs: None,
        changed: false,
    }
}

/// `modes.claimTurn`: bind a turn to the run. A refused claim is a normal
/// answer (`claimed: false`), never an error.
pub fn claim_turn(db: &Database, params: ClaimParams) -> Result<ClaimResult> {
    require_text(&params.turn_id, "turnId")?;
    let conn = db.conn();
    let (mut run, snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    let composed = snapshot.definition.composition.is_some();
    if composed && super::handoff::other_owner(conn, &run, Some(&params.turn_id))? {
        return Ok(not_claimed(run));
    }
    if composed
        && (run.workflow_decision.is_some()
            || run.advanced_in_turn
            || run.budget_exhausted()
            || (params.origin == Origin::User && !run_mode_selected(conn, &run, false)?))
    {
        return Ok(not_claimed(run));
    }
    if run.claimed_by(&params.turn_id) && run.state == RunState::Running {
        let workflow_inputs = workflow::claim_inputs(conn, &run, &snapshot.definition)?;
        return Ok(ClaimResult {
            claimed: true,
            run,
            entered_stage: false,
            workflow_inputs: workflow_inputs.clone(),
            definition: Some(snapshot.value),
            changed: false,
        });
    }
    if !run.state.is_open()
        || run.active_turn_id.is_some()
        || run.revision != params.expected_revision
        || run.wait_reason == Some(WaitReason::Blocked)
    {
        return Ok(not_claimed(run));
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
        let turn = run
            .active_turn_id
            .as_deref()
            .ok_or_else(|| mode_error("MODE_CLAIM_MISMATCH"))?;
        workflow_store::record_claim(&tx, &run.id, turn)?;
    }
    repository::save(&tx, &mut run)?;
    tx.commit()?;
    Ok(ClaimResult {
        claimed: true,
        run,
        entered_stage,
        definition: Some(snapshot.value),
        workflow_inputs,
        changed: true,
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
        return Ok(ContinueResult {
            interrupt_turn_id: None,
            run,
            continue_run: false,
            changed: false,
        });
    }
    let held = run.claimed_by(&params.turn_id);
    let was_open = run.state.is_open();
    let tx = conn.unchecked_transaction()?;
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
            workflow_store::append_handoff(
                &tx,
                &run.id,
                &params.turn_id,
                run.rounds_completed.saturating_add(1),
                handoff,
            )?;
        }
    }
    remember_settled(&mut run, &params.turn_id);
    run.tokens_used = run
        .tokens_used
        .saturating_add(params.tokens.max(0))
        .min(MAX_SAFE_INTEGER);
    if params.outcome == TurnOutcome::Completed {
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
                    continue_run = true;
                } else if composed {
                    continue_run = workflow::settle_without_submission(&tx, &mut run, definition)?;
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
    repository::save(&tx, &mut run)?;
    if !composed || was_open {
        apply_finish(&tx, &run, definition)?;
    }
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
        run,
        continue_run,
        changed: true,
    })
}

fn check_revision(run: &ModeRun, expected: i64) -> Result<()> {
    if run.revision != expected {
        return Err(mode_error("MODE_REVISION_CONFLICT"));
    }
    Ok(())
}

fn unchanged(run: ModeRun) -> ContinueResult {
    ContinueResult {
        interrupt_turn_id: None,
        run,
        continue_run: false,
        changed: false,
    }
}

/// `modes.control`: user pause / resume / stop.
pub fn control(db: &Database, params: ControlParams) -> Result<ContinueResult> {
    let conn = db.conn();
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
    if composed && run.active_turn_id.is_some() && super::handoff::draining(conn, &run.id)? {
        return Err(mode_error("MODE_TURN_ACTIVE"));
    }
    let replacing = params.action == ControlAction::Replace;
    let interrupt_turn_id = if replacing {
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
            if !run_mode_selected(conn, &run, true)? {
                return Err(mode_error("MODE_NOT_SELECTED"));
            }
        }
    }
    let mut continue_run = false;
    match params.action {
        ControlAction::PauseAfterTurn | ControlAction::Interrupt => unreachable!(),
        // The current turn runs to its end; only Host continuation stops.
        ControlAction::Pause => match run.state {
            RunState::Running | RunState::Waiting | RunState::BudgetExhausted => {
                run.set_state(RunState::Paused)
            }
            _ => return Ok(unchanged(run)),
        },
        ControlAction::Resume => match (run.state, run.wait_reason) {
            (RunState::Paused | RunState::BudgetExhausted, _)
            | (RunState::Waiting, Some(WaitReason::Blocked)) => {
                run.set_state(RunState::Running);
                continue_run = run.active_turn_id.is_none();
            }
            _ => return Ok(unchanged(run)),
        },
        ControlAction::Stop | ControlAction::Remove | ControlAction::Replace => {
            finish(&mut run, RunState::Stopped)
        }
    }
    let tx = conn.unchecked_transaction()?;
    if composed && !run.state.is_open() {
        workflow_store::clear_decision(&tx, &run.id)?;
        run.workflow_decision = None;
    }
    repository::save(&tx, &mut run)?;
    if !replacing {
        apply_finish(&tx, &run, &snapshot.definition)?;
    }
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id,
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
        budget.validate().map_err(invalid_argument)?;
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
    if !changed {
        return Ok(unchanged(run));
    }
    repository::save(conn, &mut run)?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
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
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
        run,
        continue_run,
        changed: true,
    })
}

/// Startup recovery: claims die with the process that held them. Runs pause
/// unless already blocked waiting for the user; nothing is replayed.
pub fn recover(db: &Database) -> Result<usize> {
    Ok(repository::release_stale_claims(db.conn())?.len())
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
        Some(_) if matches!(mode.as_str(), "agent" | "plan") => None,
        Some(value) => Some(snapshot::validate(value, &mode)?),
        None if crate::sessions::is_builtin_mode(&mode) => None,
        None => return Err(mode_error("MODE_SNAPSHOT_REQUIRED")),
    };
    let mut pause = None;
    if let Some(run) = repository::open_run(db.conn(), session_id)? {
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
