//! SQL for `session_goal_state`. Every mutation that changes the goal itself is
//! a revision compare-and-swap, so a stale writer can never overwrite a newer
//! decision. Usage accounting, `last_run_id`, `last_note` and `next_due_at` are
//! recorded side facts and deliberately leave the revision alone.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Row};

use super::goal_error;
use super::model::{GoalStatus, SessionGoal};
use crate::db::now_ms;

const COLUMNS: &str = "session_id, objective, acceptance, status, revision, max_turns, \
    max_tokens, turns_used, tokens_used, elapsed_ms, next_due_at, last_run_id, last_note, \
    created_at, updated_at, run_base_turns, run_base_tokens, run_base_elapsed_ms, acceptance_revision";

fn conversion(
    index: usize,
    error: impl std::error::Error + Send + Sync + 'static,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(error))
}

#[derive(Debug)]
struct UnknownValue(String);

impl std::fmt::Display for UnknownValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "unknown stored value `{}`", self.0)
    }
}

impl std::error::Error for UnknownValue {}

fn from_row(row: &Row<'_>) -> rusqlite::Result<SessionGoal> {
    let status: String = row.get(3)?;
    Ok(SessionGoal {
        session_id: row.get(0)?,
        objective: row.get(1)?,
        acceptance: row.get(2)?,
        status: GoalStatus::parse(&status).ok_or_else(|| conversion(3, UnknownValue(status)))?,
        revision: row.get(4)?,
        max_turns: row.get(5)?,
        max_tokens: row.get(6)?,
        turns_used: row.get(7)?,
        tokens_used: row.get(8)?,
        elapsed_ms: row.get(9)?,
        next_due_at: row.get(10)?,
        last_run_id: row.get(11)?,
        last_note: row.get(12)?,
        created_at: row.get(13)?,
        updated_at: row.get(14)?,
        run_base_turns: row.get(15)?,
        run_base_tokens: row.get(16)?,
        run_base_elapsed_ms: row.get(17)?,
        acceptance_revision: row.get(18)?,
    })
}

/// The session's goal, if it has one.
pub(super) fn read(conn: &Connection, session_id: &str) -> Result<Option<SessionGoal>> {
    Ok(conn
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM session_goal_state WHERE session_id = ?1"
        ))?
        .query_row(params![session_id], from_row)
        .optional()?)
}

/// Insert the goal or replace the session's previous one wholesale. Callers
/// have already decided the resulting revision.
pub(super) fn write(conn: &Connection, goal: &SessionGoal) -> Result<()> {
    conn.prepare_cached(&format!(
        "INSERT INTO session_goal_state ({COLUMNS})
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                 ?16, ?17, ?18, ?19)
         ON CONFLICT(session_id) DO UPDATE SET
           objective = excluded.objective,
           acceptance = excluded.acceptance,
           status = excluded.status,
           revision = excluded.revision,
           max_turns = excluded.max_turns,
           max_tokens = excluded.max_tokens,
           turns_used = excluded.turns_used,
           tokens_used = excluded.tokens_used,
           elapsed_ms = excluded.elapsed_ms,
           next_due_at = excluded.next_due_at,
           last_run_id = excluded.last_run_id,
           last_note = excluded.last_note,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           run_base_turns = excluded.run_base_turns,
           run_base_tokens = excluded.run_base_tokens,
           run_base_elapsed_ms = excluded.run_base_elapsed_ms,
           acceptance_revision = excluded.acceptance_revision"
    ))?
    .execute(params![
        goal.session_id,
        goal.objective,
        goal.acceptance,
        goal.status.as_str(),
        goal.revision,
        goal.max_turns,
        goal.max_tokens,
        goal.turns_used,
        goal.tokens_used,
        goal.elapsed_ms,
        goal.next_due_at,
        goal.last_run_id,
        goal.last_note,
        goal.created_at,
        goal.updated_at,
        goal.run_base_turns,
        goal.run_base_tokens,
        goal.run_base_elapsed_ms,
        goal.acceptance_revision,
    ])?;
    Ok(())
}

/// Persist `goal` only while the stored revision is still `expected`; a lost
/// race surfaces as `GOAL_REVISION_CONFLICT`.
pub(super) fn update(conn: &Connection, goal: &SessionGoal, expected: i64) -> Result<()> {
    let changed = conn
        .prepare_cached(
            "UPDATE session_goal_state SET objective = ?3, acceptance = ?4, status = ?5,
               revision = ?6, max_turns = ?7, max_tokens = ?8, next_due_at = ?9,
               updated_at = ?10, acceptance_revision = ?11
             WHERE session_id = ?1 AND revision = ?2",
        )?
        .execute(params![
            goal.session_id,
            expected,
            goal.objective,
            goal.acceptance,
            goal.status.as_str(),
            goal.revision,
            goal.max_turns,
            goal.max_tokens,
            goal.next_due_at,
            goal.updated_at,
            goal.acceptance_revision,
        ])?;
    if changed != 1 {
        return Err(goal_error("GOAL_REVISION_CONFLICT"));
    }
    Ok(())
}

/// Remove the goal; returns whether the session had one.
pub(super) fn delete(conn: &Connection, session_id: &str) -> Result<bool> {
    let removed = conn
        .prepare_cached("DELETE FROM session_goal_state WHERE session_id = ?1")?
        .execute(params![session_id])?;
    Ok(removed > 0)
}

/// Accumulate usage without touching the revision. Counter saturation keeps
/// the persisted values inside the JavaScript-safe range.
pub(super) fn add_usage(
    conn: &Connection,
    session_id: &str,
    turns_delta: i64,
    tokens_delta: i64,
    elapsed_ms: i64,
) -> Result<bool> {
    let changed = conn
        .prepare_cached(
            "UPDATE session_goal_state SET
               turns_used = min(?2, turns_used + ?3),
               tokens_used = min(?2, tokens_used + ?4),
               elapsed_ms = min(?2, elapsed_ms + ?5),
               updated_at = ?6
             WHERE session_id = ?1",
        )?
        .execute(params![
            session_id,
            super::model::MAX_SAFE_INTEGER,
            turns_delta.max(0),
            tokens_delta.max(0),
            elapsed_ms.max(0),
            now_ms(),
        ])?;
    Ok(changed > 0)
}

/// Point the goal at the run that last carried it; `None` clears it.
#[cfg(test)]
pub(super) fn set_last_run(
    conn: &Connection,
    session_id: &str,
    run_id: Option<&str>,
) -> Result<bool> {
    let now = now_ms();
    let changed = conn
        .prepare_cached(
            "UPDATE session_goal_state SET last_run_id = ?2, updated_at = ?3 WHERE session_id = ?1",
        )?
        .execute(params![session_id, run_id, now])?;
    Ok(changed > 0)
}

/// Point the goal at the run that last carried it and record that run's usage
/// counts as the checkpoint baseline. Only these side facts and `updated_at`
/// change; the revision is untouched.
pub(super) fn set_usage_baseline(
    conn: &Connection,
    session_id: &str,
    run_id: &str,
    turns: i64,
    tokens: i64,
    elapsed_ms: i64,
) -> Result<bool> {
    let now = now_ms();
    let changed = conn
        .prepare_cached(
            "UPDATE session_goal_state SET last_run_id = ?2,
               run_base_turns = ?3, run_base_tokens = ?4, run_base_elapsed_ms = ?5,
               updated_at = ?6
             WHERE session_id = ?1",
        )?
        .execute(params![
            session_id,
            run_id,
            turns.max(0),
            tokens.max(0),
            elapsed_ms.max(0),
            now,
        ])?;
    Ok(changed > 0)
}

/// Record the progress statement of the most recent checkpoint. `None` clears
/// it; like usage this is a side fact and leaves the revision alone.
pub(super) fn set_last_note(
    conn: &Connection,
    session_id: &str,
    note: Option<&str>,
) -> Result<bool> {
    let now = now_ms();
    let changed = conn
        .prepare_cached(
            "UPDATE session_goal_state SET last_note = ?2, updated_at = ?3
             WHERE session_id = ?1",
        )?
        .execute(params![session_id, note, now])?;
    Ok(changed > 0)
}

/// Schedule (or cancel) the Host's next resumption without touching the
/// revision.
pub(super) fn set_next_due(
    conn: &Connection,
    session_id: &str,
    next_due_at: Option<i64>,
) -> Result<bool> {
    let now = now_ms();
    let changed = conn
        .prepare_cached(
            "UPDATE session_goal_state SET next_due_at = ?2, updated_at = ?3 WHERE session_id = ?1",
        )?
        .execute(params![session_id, next_due_at, now])?;
    Ok(changed > 0)
}

/// Invalidate persisted dispatch for legacy Goals, including those with no
/// matching mode claim. An unfinished Goal is opt-in again after startup.
pub(super) fn pause_at_startup(conn: &Connection) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE session_goal_state SET status='paused', next_due_at=NULL,
             revision=revision+1, updated_at=?1
         WHERE status='active' OR (status='paused' AND next_due_at IS NOT NULL)",
        [now_ms()],
    )?)
}

/// Active goals whose resumption is due at `now`, soonest first.
pub(super) fn list_due(conn: &Connection, now: i64, limit: usize) -> Result<Vec<SessionGoal>> {
    let rows = conn
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM session_goal_state
             WHERE status = 'active' AND next_due_at IS NOT NULL AND next_due_at <= ?1
             ORDER BY next_due_at ASC
             LIMIT ?2"
        ))?
        .query_map(params![now, limit as i64], from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub(super) fn session_exists(conn: &Connection, session_id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
        params![session_id],
        |row| row.get(0),
    )?)
}

/// A staged-mode run that belongs to `session_id`.
#[cfg(test)]
pub(super) fn run_owned(conn: &Connection, session_id: &str, run_id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM mode_runs WHERE id = ?1 AND session_id = ?2)",
        params![run_id, session_id],
        |row| row.get(0),
    )?)
}
