//! Durable autonomous goals (issue #1995).
//!
//! One goal per session. host-core is the authority for the persisted
//! objective, its acceptance criteria, the status machine and the usage
//! counters; the runtime only reports turns and Electron main only dispatches
//! them. Every mutation of the goal itself is a revision compare-and-swap, so a
//! stale window can never overwrite a newer decision.
//!
//! This module is data and protocol only: prompting, tools and the resumption
//! loop live above it.

mod audit;
mod model;
mod repository;

#[cfg(test)]
mod tests;

use anyhow::{anyhow, Result};

use crate::db::{now_ms, Connection, Database};
use crate::mode_runs::{self, claimed_run_only, ControlAction, ControlParams, ModeRun, RunState};

pub use audit::{audit_goal_artifact, GoalAudit};
pub use model::{
    CheckpointParams, DueSnapshot, GoalBudget, GoalStatus, ResumeDueParams, SessionGoal,
    SessionParams, SetDueParams, SetStatusParams, StartParams, UpdateParams, DUE_LIST_LIMIT,
    MAX_SAFE_INTEGER, MAX_TEXT_BYTES, MAX_TURNS,
};

/// Character bound for one checkpoint note; the runtime tool applies the same
/// bound so the model sees the limit before the Host refuses the call.
pub const MAX_NOTE_CHARS: usize = 2_000;
/// Shortest and longest `resumeInMinutes` a checkpoint may ask for.
pub const MIN_RESUME_MINUTES: i64 = 1;
pub const MAX_RESUME_MINUTES: i64 = 1_440;

/// Every goal failure is `CODE` or `CODE: detail`; the RPC adapter maps the
/// code onto the wire `errorCode`.
pub(crate) fn goal_error(code: &str) -> anyhow::Error {
    anyhow!(code.to_string())
}

pub(crate) fn goal_error_detail(code: &str, detail: impl std::fmt::Display) -> anyhow::Error {
    anyhow!("{code}: {detail}")
}

fn invalid(detail: &str) -> anyhow::Error {
    goal_error_detail("GOAL_INVALID_ARGUMENT", detail)
}

/// Bound the caller text the table also constrains: a non-blank value of at
/// most [`MAX_TEXT_BYTES`] characters.
fn valid_text(value: &str, name: &str) -> Result<()> {
    if value.trim().is_empty() {
        return Err(invalid(&format!("{name} is required")));
    }
    if value.chars().count() > MAX_TEXT_BYTES {
        return Err(invalid(&format!(
            "{name} is longer than {MAX_TEXT_BYTES} characters"
        )));
    }
    Ok(())
}

/// A blank acceptance is the same as none; anything else must be valid text.
fn optional_text(value: Option<&str>, name: &str) -> Result<Option<String>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.trim().is_empty() {
        return Ok(None);
    }
    valid_text(value, name)?;
    Ok(Some(value.to_string()))
}

fn require_goal(conn: &Connection, session_id: &str) -> Result<SessionGoal> {
    repository::read(conn, session_id)?.ok_or_else(|| goal_error("GOAL_NOT_FOUND"))
}

fn check_revision(goal: &SessionGoal, expected: i64) -> Result<()> {
    if goal.revision != expected {
        return Err(goal_error("GOAL_REVISION_CONFLICT"));
    }
    Ok(())
}

/// Never hand out a revision a JavaScript client cannot represent exactly.
fn next_revision(current: i64) -> Result<i64> {
    current
        .checked_add(1)
        .filter(|next| *next <= MAX_SAFE_INTEGER)
        .ok_or_else(|| goal_error("GOAL_REVISION_OVERFLOW"))
}

fn budget_turns(value: i64) -> Result<i64> {
    if !(1..=MAX_TURNS).contains(&value) {
        return Err(invalid(&format!(
            "maxTurns must be between 1 and {MAX_TURNS}"
        )));
    }
    Ok(value)
}

fn budget_tokens(value: i64) -> Result<i64> {
    if !(0..=MAX_SAFE_INTEGER).contains(&value) {
        return Err(invalid("maxTokens must be between 0 and 9007199254740991"));
    }
    Ok(value)
}

/// The session's goal, if it has one.
pub fn read_goal(db: &Database, session_id: &str) -> Result<Option<SessionGoal>> {
    repository::read(db.conn(), session_id)
}

/// `goals.start`: open a goal, or replace the session's previous inactive one.
///
/// A replaced goal keeps its counters reset, its checkpoint note cleared and
/// its revision monotonic (`old + 1`), so a client holding the old revision
/// cannot act on the new objective. An `active` goal is never replaced.
pub fn start_goal(
    db: &Database,
    session_id: &str,
    objective: &str,
    acceptance: Option<&str>,
    budget: GoalBudget,
) -> Result<SessionGoal> {
    valid_text(objective, "objective")?;
    let acceptance = optional_text(acceptance, "acceptance")?;
    let max_turns = budget.max_turns.map(budget_turns).transpose()?;
    let max_tokens = budget.max_tokens.map(budget_tokens).transpose()?;
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    if !repository::session_exists(&tx, session_id)? {
        return Err(goal_error("GOAL_SESSION_NOT_FOUND"));
    }
    let existing = repository::read(&tx, session_id)?;
    if existing
        .as_ref()
        .is_some_and(|goal| goal.status == GoalStatus::Active)
    {
        return Err(goal_error("GOAL_ACTIVE_EXISTS"));
    }
    let now = now_ms();
    let goal = SessionGoal {
        session_id: session_id.to_string(),
        objective: objective.to_string(),
        acceptance,
        status: GoalStatus::Active,
        revision: match existing {
            Some(goal) => next_revision(goal.revision)?,
            None => 1,
        },
        max_turns,
        max_tokens,
        turns_used: 0,
        tokens_used: 0,
        elapsed_ms: 0,
        next_due_at: None,
        last_run_id: None,
        run_base_turns: 0,
        run_base_tokens: 0,
        run_base_elapsed_ms: 0,
        last_note: None,
        created_at: now,
        updated_at: now,
    };
    repository::write(&tx, &goal)?;
    tx.commit()?;
    Ok(goal)
}

/// `goals.update`: edit the objective, the acceptance criteria or the budget.
/// Only the fields the caller supplied are written; a `null` clears a nullable
/// field. Editing a closed goal is refused, and an edit that changes nothing
/// leaves the revision untouched.
pub fn update_goal(
    db: &Database,
    session_id: &str,
    expected_revision: i64,
    objective: Option<&str>,
    acceptance: Option<Option<&str>>,
    max_turns: Option<Option<i64>>,
    max_tokens: Option<Option<i64>>,
) -> Result<SessionGoal> {
    if let Some(objective) = objective {
        valid_text(objective, "objective")?;
    }
    let acceptance = match acceptance {
        Some(text) => Some(optional_text(text, "acceptance")?),
        None => None,
    };
    let max_turns = match max_turns {
        Some(value) => Some(value.map(budget_turns).transpose()?),
        None => None,
    };
    let max_tokens = match max_tokens {
        Some(value) => Some(value.map(budget_tokens).transpose()?),
        None => None,
    };
    let conn = db.conn();
    let mut goal = require_goal(conn, session_id)?;
    check_revision(&goal, expected_revision)?;
    if goal.status.is_terminal() {
        return Err(goal_error("GOAL_CLOSED"));
    }
    let mut changed = false;
    if let Some(text) = objective.filter(|text| *text != goal.objective) {
        goal.objective = text.to_string();
        changed = true;
    }
    if let Some(value) = acceptance {
        if goal.acceptance != value {
            goal.acceptance = value;
            changed = true;
        }
    }
    if let Some(limit) = max_turns {
        if goal.max_turns != limit {
            goal.max_turns = limit;
            changed = true;
        }
    }
    if let Some(limit) = max_tokens {
        if goal.max_tokens != limit {
            goal.max_tokens = limit;
            changed = true;
        }
    }
    if !changed {
        return Ok(goal);
    }
    goal.revision = next_revision(goal.revision)?;
    goal.updated_at = now_ms();
    repository::update(conn, &goal, expected_revision)?;
    Ok(goal)
}

/// The committed goal of `goals.setStatus`, and whether Main must start the
/// next turn of the goal's run now.
#[derive(Debug, Clone, PartialEq)]
pub struct GoalStatusChange {
    pub goal: SessionGoal,
    pub continue_run: bool,
}

/// `goals.setStatus`: pause, resume or close the goal.
///
/// `active` and `paused` convert freely into each other; either may close the
/// goal as `achieved` or `abandoned`. A closed goal is final, so it can never
/// be reopened (`GOAL_CLOSED`). Every transition clears a pending resumption;
/// pausing also pauses the session's open goal run through the run controller,
/// and resuming restores a run paused by the goal. Closing leaves an open run
/// as it is, but logs the fact that it is out of step with the goal.
///
/// A resumed run that no turn holds has nothing else to continue it: the same
/// transition cleared the goal's deadline, so the due tick will not resume it.
/// Main starts that turn, as it does for `modes.control`.
pub fn change_goal_status(
    db: &Database,
    session_id: &str,
    status: GoalStatus,
    expected_revision: i64,
) -> Result<GoalStatusChange> {
    let conn = db.conn();
    let mut goal = require_goal(conn, session_id)?;
    check_revision(&goal, expected_revision)?;
    if goal.status.is_terminal() {
        return Err(goal_error("GOAL_CLOSED"));
    }
    if goal.status == status {
        return Ok(GoalStatusChange {
            goal,
            continue_run: false,
        });
    }
    goal.status = status;
    goal.next_due_at = None;
    goal.revision = next_revision(goal.revision)?;
    goal.updated_at = now_ms();
    repository::update(conn, &goal, expected_revision)?;
    // The goal is committed first: a run-control failure must not leave the
    // user's pause unreported. The next tick cannot resume a paused goal, so
    // the run controller is the only remaining continuation path.
    let mut continue_run = false;
    if let Some(run) = mode_runs::open_run(db, session_id)? {
        if run.mode_id == "goal" {
            let action = match status {
                GoalStatus::Paused => Some(ControlAction::Pause),
                GoalStatus::Active if run.state == RunState::Paused => Some(ControlAction::Resume),
                _ => None,
            };
            if let Some(action) = action {
                let result = mode_runs::control(
                    db,
                    ControlParams {
                        session_id: session_id.to_string(),
                        run_id: run.id.clone(),
                        expected_revision: run.revision,
                        action,
                    },
                );
                match result {
                    Ok(result) => continue_run = result.continue_run,
                    Err(error) => tracing::warn!(session_id, run_id = %run.id, %error,
                        "goal status changed but the goal run could not follow it"),
                }
            } else if status.is_terminal() {
                tracing::warn!(session_id, run_id = %run.id, state = run.state.as_str(),
                    "goal closed while its goal run is still open");
            }
        }
    }
    Ok(GoalStatusChange { goal, continue_run })
}

/// [`change_goal_status`] without the continuation, for a test that only reads
/// the goal.
#[cfg(test)]
pub fn set_goal_status(
    db: &Database,
    session_id: &str,
    status: GoalStatus,
    expected_revision: i64,
) -> Result<SessionGoal> {
    Ok(change_goal_status(db, session_id, status, expected_revision)?.goal)
}

/// `goals.clear`: forget the goal entirely. Returns whether there was one.
pub fn clear_goal(db: &Database, session_id: &str) -> Result<bool> {
    repository::delete(db.conn(), session_id)
}

/// Accumulate what the goal consumed. This is a settlement side fact: it never
/// changes the revision and never fails because the goal is gone.
pub fn record_goal_usage(
    db: &Database,
    session_id: &str,
    turns_delta: i64,
    tokens_delta: i64,
    elapsed_ms: i64,
) -> Result<Option<SessionGoal>> {
    let conn = db.conn();
    if !repository::add_usage(conn, session_id, turns_delta, tokens_delta, elapsed_ms)? {
        return Ok(None);
    }
    repository::read(conn, session_id)
}

/// Point the goal at the run that last carried it. A run belonging to another
/// session is refused rather than stored.
pub fn set_goal_last_run(db: &Database, session_id: &str, run_id: Option<&str>) -> Result<bool> {
    let conn = db.conn();
    if let Some(run_id) = run_id {
        if !repository::run_owned(conn, session_id, run_id)? {
            return Err(goal_error("GOAL_RUN_NOT_FOUND"));
        }
    }
    repository::set_last_run(conn, session_id, run_id)
}

/// Schedule (or cancel, with `None`) the Host's next resumption. Like usage,
/// this is not part of the goal's own contract and leaves the revision alone.
pub fn set_goal_next_due(
    db: &Database,
    session_id: &str,
    next_due_at: Option<i64>,
) -> Result<SessionGoal> {
    if next_due_at.is_some_and(|due| due < 0) {
        return Err(invalid("nextDueAt must not be negative"));
    }
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    if !repository::set_next_due(&tx, session_id, next_due_at)? {
        return Err(goal_error("GOAL_NOT_FOUND"));
    }
    let goal = require_goal(&tx, session_id)?;
    tx.commit()?;
    Ok(goal)
}

impl DueSnapshot {
    fn matches(&self, db: &Database, session_id: &str) -> Result<bool> {
        Ok(read_goal(db, session_id)?.is_some_and(|goal| {
            goal.status == GoalStatus::Active
                && goal.revision == self.revision
                && goal.next_due_at == Some(self.next_due_at)
                && goal.last_run_id == self.last_run_id
        }))
    }

    /// A late retry, cleanup or pause must not overwrite a newer checkpoint.
    pub fn check(&self, db: &Database, session_id: &str) -> Result<()> {
        if !self.matches(db, session_id)? {
            return Err(goal_error("GOAL_REVISION_CONFLICT"));
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct DueResume {
    pub continue_run: bool,
    pub changed_run: Option<ModeRun>,
}

/// Validate and resume under the same Host state lock. A user pause after
/// a checkpoint changes the goal even when the run was already paused.
pub fn resume_due(db: &Database, params: ResumeDueParams) -> Result<DueResume> {
    let ResumeDueParams {
        session_id,
        expected_due,
    } = params;
    if expected_due.next_due_at > now_ms() || !expected_due.matches(db, &session_id)? {
        return Ok(DueResume::default());
    }
    let run = mode_runs::open_run(db, &session_id)?
        .filter(|run| run.mode_id == "goal")
        .ok_or_else(|| mode_runs::mode_error("MODE_RUN_NOT_FOUND"))?;
    if expected_due.last_run_id.as_deref() != Some(run.id.as_str()) {
        return Ok(DueResume::default());
    }
    if run.active_turn_id.is_some() {
        return Err(mode_runs::mode_error("MODE_CLAIM_REJECTED"));
    }
    match run.state {
        // A previous dispatch may have failed after resuming the run.
        RunState::Running => Ok(DueResume {
            continue_run: true,
            changed_run: None,
        }),
        RunState::Paused => {
            let result = mode_runs::control(
                db,
                ControlParams {
                    session_id,
                    run_id: run.id,
                    expected_revision: run.revision,
                    action: ControlAction::Resume,
                },
            )?;
            Ok(DueResume {
                continue_run: result.continue_run,
                changed_run: result.changed.then_some(result.run),
            })
        }
        _ => Err(mode_runs::mode_error("MODE_RUN_CLOSED")),
    }
}

/// Active goals whose resumption is due at `due_before`, soonest first. The
/// page is capped at [`DUE_LIST_LIMIT`].
pub fn list_due_goals(db: &Database, due_before: i64, limit: usize) -> Result<Vec<SessionGoal>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    repository::list_due(db.conn(), due_before, limit.min(DUE_LIST_LIMIT))
}

/// A blank note is the same as none; anything else must fit the tool's bound.
fn optional_note(note: Option<&str>) -> Result<Option<&str>> {
    let Some(note) = note.filter(|note| !note.trim().is_empty()) else {
        return Ok(None);
    };
    if note.chars().count() > MAX_NOTE_CHARS {
        return Err(invalid(&format!(
            "note is longer than {MAX_NOTE_CHARS} characters"
        )));
    }
    Ok(Some(note))
}

fn resume_minutes(minutes: i64) -> Result<i64> {
    if !(MIN_RESUME_MINUTES..=MAX_RESUME_MINUTES).contains(&minutes) {
        return Err(invalid(&format!(
            "resumeInMinutes must be between {MIN_RESUME_MINUTES} and {MAX_RESUME_MINUTES}"
        )));
    }
    Ok(minutes)
}

/// How far `run_total` grew past the baseline recorded for this same run.
/// Repeated checkpoints of one run never count a turn twice, while a new run
/// starts from a zero baseline; a counter that cannot grow saturates at zero
/// instead of rewinding the goal's cumulative total.
fn growth(run_total: i64, baseline: i64) -> i64 {
    run_total.saturating_sub(baseline).max(0)
}

/// The goal after a model checkpoint: the goal it settled and the run it left.
#[derive(Debug, Clone, PartialEq)]
pub struct GoalCheckpoint {
    pub goal: SessionGoal,
    pub run: ModeRun,
}

/// `goals.checkpoint`: the model reports progress and stops for now.
///
/// The durable effects are, in this order: the run stops continuing, the run's
/// usage is mirrored into the goal, the goal points at the run and records the
/// checkpoint's note, and (when the caller asked for one) the Host schedules
/// the next resumption. Pausing before the accounting means a failure halfway
/// cannot leave a turn running while the goal already counts it. The `note` is
/// the model's own progress statement for this turn: an omitted or blank note
/// keeps whatever the previous checkpoint said rather than clearing it.
pub fn checkpoint_goal(db: &Database, params: CheckpointParams) -> Result<GoalCheckpoint> {
    let note = optional_note(params.note.as_deref())?;
    let minutes = params.resume_in_minutes.map(resume_minutes).transpose()?;
    let goal = repository::read(db.conn(), &params.session_id)?
        .filter(|goal| goal.status == GoalStatus::Active)
        .ok_or_else(|| goal_error("GOAL_NOT_FOUND"))?;
    let run = claimed_run_only(db, &params.session_id, &params.run_id, &params.turn_id)?;
    let paused = mode_runs::control(
        db,
        ControlParams {
            session_id: params.session_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            action: ControlAction::Pause,
        },
    )?
    .run;
    // The baseline belongs to the run named by last_run_id. A different run
    // starts from zero even though the goal's own counters already include the
    // earlier runs' usage.
    let same_run = goal.last_run_id.as_deref() == Some(run.id.as_str());
    let (base_turns, base_tokens, base_elapsed_ms) = if same_run {
        (
            goal.run_base_turns,
            goal.run_base_tokens,
            goal.run_base_elapsed_ms,
        )
    } else {
        (0, 0, 0)
    };
    // One transaction carries both the accumulated usage and the baseline:
    // a failed baseline write must never leave the next checkpoint to count
    // the same turns again.
    let tx = db.conn().unchecked_transaction()?;
    repository::add_usage(
        &tx,
        &params.session_id,
        growth(run.rounds_completed, base_turns),
        growth(run.tokens_used, base_tokens),
        growth(run.elapsed_ms, base_elapsed_ms),
    )?;
    repository::set_usage_baseline(
        &tx,
        &params.session_id,
        &run.id,
        run.rounds_completed,
        run.tokens_used,
        run.elapsed_ms,
    )?;
    tx.commit()?;
    // Keep the existing last-run contract (including its ownership check) in
    // step with the baseline written above.
    set_goal_last_run(db, &params.session_id, Some(&run.id))?;
    if let Some(note) = note {
        repository::set_last_note(db.conn(), &params.session_id, Some(note))?;
    }
    let next_due = minutes.map(|minutes| now_ms().saturating_add(minutes.saturating_mul(60_000)));
    let goal = set_goal_next_due(db, &params.session_id, next_due)?;
    Ok(GoalCheckpoint { goal, run: paused })
}
