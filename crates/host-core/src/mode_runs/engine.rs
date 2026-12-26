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

fn finish(run: &mut ModeRun, state: RunState) {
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
    start_with_snapshot(db, workspace, params, None)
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
    )
}

fn start_with_snapshot(
    db: &Database,
    workspace: &Path,
    params: StartParams,
    explicit: Option<Snapshot>,
) -> Result<ClaimResult> {
    require_text(&params.turn_id, "turnId")?;
    if params.input.len() > MAX_TEXT_BYTES {
        return Err(invalid_argument("input is too long"));
    }
    let conn = db.conn();
    let (mode, hash) = repository::session_mode_row(conn, &params.session_id)?
        .ok_or_else(|| mode_error("MODE_SESSION_NOT_FOUND"))?;
    let explicit_goal_start = explicit.is_some();
    // An explicit Goal turn normally replaces the durable Goal, unless the
    // caller is starting the first run for a Goal already occupying the slot.
    let replace_goal = explicit_goal_start && !params.bind_existing_goal;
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
    if repository::open_run(conn, &params.session_id)?.is_some() {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    let definition = &snapshot.definition;
    // A persistent, editable Goal budget wins over the shipped default when
    // resuming an existing Goal. Zero token budget is preserved as a strict
    // zero cap; new Goals have no durable row yet and use the snapshot default.
    let saved_goal_budget = if definition.id == GOAL_MODE_ID && !replace_goal {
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
    let first = definition
        .stages
        .first()
        .ok_or_else(|| mode_error("MODE_NOT_STAGED"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let artifact_paths: BTreeMap<String, String> = definition
        .artifacts
        .iter()
        .map(|artifact| {
            (
                artifact.id.clone(),
                snapshot::substitute_run_id(&artifact.path, &id),
            )
        })
        .collect();
    let now = now_ms();
    let run = ModeRun {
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
    repository::insert(&tx, &run)?;
    if definition.id == GOAL_MODE_ID {
        if replace_goal {
            crate::session_goals::replace_goal_for_run(&tx, &run)?;
        } else if crate::session_goals::read_goal_conn(&tx, &run.session_id)?.is_some() {
            crate::session_goals::bind_goal_run(&tx, &run)?;
        } else if params.bind_existing_goal {
            return Err(mode_error("MODE_GOAL_NOT_FOUND"));
        }
    }
    let goal_contract = if definition.id == GOAL_MODE_ID {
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
        changed: true,
        goal_acceptance,
        goal_acceptance_revision,
    })
}

fn not_claimed(run: ModeRun) -> ClaimResult {
    ClaimResult {
        claimed: false,
        run,
        entered_stage: false,
        definition: None,
        changed: false,
        goal_acceptance: None,
        goal_acceptance_revision: None,
    }
}

/// `modes.claimTurn`: bind a turn to the run. A refused claim is a normal
/// answer (`claimed: false`), never an error.
pub fn claim_turn(db: &Database, params: ClaimParams) -> Result<ClaimResult> {
    require_text(&params.turn_id, "turnId")?;
    let conn = db.conn();
    let (mut run, snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    if run.mode_id == GOAL_MODE_ID {
        if let Some(goal) = crate::session_goals::read_goal(db, &run.session_id)? {
            if goal.status.is_terminal()
                || goal.last_run_id.as_deref() != Some(&run.id)
                || run.budget_exhausted()
            {
                return Ok(not_claimed(run));
            }
        }
    }
    if run.claimed_by(&params.turn_id) && run.state == RunState::Running {
        let goal_contract = if run.mode_id == GOAL_MODE_ID {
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
    repository::save(&tx, &mut run)?;
    let goal_contract = if run.mode_id == GOAL_MODE_ID {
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
    let (mut run, snapshot) = load_run(conn, &params.session_id, &params.run_id)?;
    if run.settled_turns.iter().any(|turn| turn == &params.turn_id) {
        return Ok(ContinueResult {
            run,
            continue_run: false,
            changed: false,
        });
    }
    let held = run.claimed_by(&params.turn_id);
    if params.outcome == TurnOutcome::Handoff && run.mode_id != GOAL_MODE_ID {
        return Err(invalid_argument("handoff requires a Goal run"));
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
                } else if stage.is_some_and(|stage| stage.exit.is_empty())
                    && !run.has_blocked_report()
                {
                    continue_run = matches!(
                        pass_transition(&mut run, definition),
                        Transition::Advanced(_)
                    );
                } else {
                    run.set_waiting(WaitReason::TurnEnd);
                }
            }
            TurnOutcome::Handoff if run.state == RunState::Running && run.budget_exhausted() => {
                run.set_state(RunState::BudgetExhausted);
            }
            TurnOutcome::Completed | TurnOutcome::Handoff => {}
        }
        if continue_run && run.budget_exhausted() {
            run.set_state(RunState::BudgetExhausted);
            continue_run = false;
        }
        run.advanced_in_turn = false;
    } else if held {
        run.clear_claim();
    }
    let tx = conn.unchecked_transaction()?;
    if run.mode_id == GOAL_MODE_ID && run.state.is_open() {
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
    repository::save(&tx, &mut run)?;
    apply_finish(&tx, &run, definition)?;
    if run.mode_id == GOAL_MODE_ID {
        crate::session_goals::sync_goal_run_settlement(&tx, &run)?;
    }
    tx.commit()?;
    Ok(ContinueResult {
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
        run,
        continue_run: false,
        changed: false,
    }
}

/// `modes.control`: user pause / resume / stop.
pub fn control(db: &Database, params: ControlParams) -> Result<ContinueResult> {
    let tx = db.conn().unchecked_transaction()?;
    let pause = params.action == ControlAction::Pause;
    let result = control_in(&tx, params)?;
    if pause && result.changed && result.run.mode_id == GOAL_MODE_ID {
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
    let mut continue_run = false;
    match params.action {
        // The current turn runs to its end; only Host continuation stops.
        ControlAction::Pause => match run.state {
            RunState::Running | RunState::Waiting | RunState::BudgetExhausted => {
                run.set_state(RunState::Paused)
            }
            _ => return Ok(unchanged(run)),
        },
        ControlAction::Resume
            if run.mode_id == GOAL_MODE_ID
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
        ControlAction::Stop | ControlAction::Remove => finish(&mut run, RunState::Stopped),
    }
    repository::save(conn, &mut run)?;
    apply_finish(conn, &run, &snapshot.definition)?;
    if run.mode_id == GOAL_MODE_ID && params.action != ControlAction::Pause {
        crate::session_goals::sync_goal_run_settlement(conn, &run)?;
    }
    Ok(ContinueResult {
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
        let (run, _) = load_run(db.conn(), &params.session_id, &params.run_id)?;
        if run.mode_id == GOAL_MODE_ID {
            if budget
                .max_turns
                .is_some_and(|turns| !(1..=snapshot::MAX_TURNS).contains(&turns))
                || budget
                    .max_tokens
                    .is_some_and(|tokens| !(0..=MAX_SAFE_INTEGER).contains(&tokens))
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
    let (mut run, _) = load_run(conn, &params.session_id, &params.run_id)?;
    check_revision(&run, params.expected_revision)?;
    if !run.state.is_open() {
        return Err(mode_error("MODE_RUN_CLOSED"));
    }
    let mut changed = false;
    if let Some(input) = params.input.filter(|input| *input != run.input) {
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
        run,
        continue_run,
        changed: true,
    })
}

/// Startup recovery: claims die with the process that held them. Runs pause
/// unless already blocked waiting for the user; nothing is replayed.
pub fn recover(db: &Database) -> Result<usize> {
    let tx = db.conn().unchecked_transaction()?;
    let ids = repository::release_stale_claims(&tx)?;
    for id in &ids {
        let run = repository::by_id(&tx, id)?;
        crate::session_goals::sync_goal_run_settlement(&tx, &run)?;
    }
    tx.commit()?;
    Ok(ids.len())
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

/// Validate the mode a `session.configure` asks for. Simple builtins ignore
/// supplied snapshots. Reconfiguring a pre-builtin PTC session without a mode
/// change must retain its original policy, even on a model-only change.
pub fn prepare_session_mode(
    db: &Database,
    session_id: &str,
    requested: &str,
    snapshot_value: Option<&Value>,
) -> Result<PreparedMode> {
    let mode = crate::sessions::normalize_mode(Some(requested));
    let snapshot = match mode.as_str() {
        "agent" | "plan" => None,
        "ptc" => match repository::session_mode_row(db.conn(), session_id)? {
            Some((previous, Some(hash))) if previous == mode => {
                let previous = snapshot::require(db.conn(), &hash)?;
                if previous.definition.id != mode {
                    return Err(mode_error("MODE_SNAPSHOT_INVALID"));
                }
                Some(previous)
            }
            _ => None,
        },
        _ => match snapshot_value.filter(|value| !value.is_null()) {
            Some(value) => Some(snapshot::validate(value, &mode)?),
            None if crate::sessions::is_builtin_mode(&mode) => None,
            None => return Err(mode_error("MODE_SNAPSHOT_REQUIRED")),
        },
    };
    let mut pause = None;
    if let Some(run) = repository::open_run(db.conn(), session_id)? {
        if run.mode_id != mode && !(run.mode_id == GOAL_MODE_ID && mode == "agent") {
            if snapshot
                .as_ref()
                .is_some_and(|snapshot| snapshot.definition.is_staged())
            {
                return Err(mode_error("MODE_RUN_ACTIVE"));
            }
            if run.state != RunState::Paused {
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
