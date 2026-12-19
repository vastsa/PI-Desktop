//! Authoritative Host Task Slot state machine (`None | Plan | Goal`).
//!
//! Enforces strict mutual exclusion between Plan and Goal per session:
//! - Plan and Goal never coexist.
//! - A paused or blocked Goal continues to occupy the unique Task Slot until it
//!   reaches a terminal state (`completed` / `achieved` or `terminated` / `abandoned`).
//! - Entering/exiting Plan or Goal never overwrites `sessions.base_mode` or
//!   `sessions.expert_*`.
//! - Goal default budget is fixed by Host (aligned with DSH: 256 rounds +
//!   3 consecutive no-progress rounds auto-blocked).

use anyhow::{anyhow, bail, Result};
use rusqlite::{params, OptionalExtension};

use crate::db::{now_ms, Connection, Database};
use crate::session_experts::SessionTaskSlot;
use crate::session_goals::{self, GoalBudget};

pub const GOAL_DEFAULT_MAX_ROUNDS: i64 = 256;
pub const GOAL_BLOCKED_AFTER_CONSECUTIVE_ROUNDS: i64 = 3;

pub fn read_slot(conn: &Connection, session_id: &str) -> Result<SessionTaskSlot> {
    let row = conn
        .query_row(
            "SELECT task_kind, task_phase, plan_file_path,
                    (SELECT pa.request_id FROM plan_approvals pa
                     WHERE pa.session_id = sessions.id AND pa.status = 'pending'
                     ORDER BY pa.created_at DESC LIMIT 1)
             FROM sessions WHERE id = ?1 AND deleted_at IS NULL",
            params![session_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| anyhow!("SESSION_NOT_FOUND: session {session_id} not found"))?;
    Ok(match row.0.as_str() {
        "plan" => SessionTaskSlot::Plan {
            plan_id: row.3,
            file_path: row.2,
            phase: row.1.unwrap_or_else(|| "writing".to_string()),
        },
        "goal" => SessionTaskSlot::Goal {
            goal_id: Some(session_id.to_string()),
            phase: row.1.unwrap_or_else(|| "running".to_string()),
        },
        _ => SessionTaskSlot::None,
    })
}

pub fn is_plan_active_conn(conn: &Connection, session_id: &str) -> bool {
    conn.query_row(
        "SELECT task_kind = 'plan' OR mode = 'plan' FROM sessions WHERE id = ?1",
        params![session_id],
        |r| r.get::<_, bool>(0),
    )
    .unwrap_or(false)
}

pub fn is_goal_occupying_slot(conn: &Connection, session_id: &str) -> bool {
    let slot_goal: bool = conn
        .query_row(
            "SELECT task_kind = 'goal' AND COALESCE(task_phase, 'running') NOT IN ('completed', 'terminated')
             FROM sessions WHERE id = ?1",
            params![session_id],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if slot_goal {
        return true;
    }
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_goal_state WHERE session_id = ?1 AND status IN ('active', 'paused'))",
        params![session_id],
        |r| r.get(0),
    )
    .unwrap_or(false)
}

/// Enter Plan task without changing `base_mode` or `expert`.
/// Rejects with `TASK_SLOT_OCCUPIED` if a non-terminal Goal (including paused/blocked)
/// occupies the session's unique Task Slot.
pub fn enter_plan(
    db: &Database,
    session_id: &str,
    file_path: Option<&str>,
) -> Result<SessionTaskSlot> {
    let now = now_ms();
    let tx = db.conn().unchecked_transaction()?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND deleted_at IS NULL)",
        params![session_id],
        |r| r.get(0),
    )?;
    if !exists {
        bail!("SESSION_NOT_FOUND: session {session_id} not found");
    }
    if is_goal_occupying_slot(&tx, session_id) {
        bail!("TASK_SLOT_OCCUPIED: finish or terminate the active Goal before starting Plan");
    }
    // Idempotent if already in Plan: keep existing phase/file path unless updated.
    let current = read_slot(&tx, session_id)?;
    if let SessionTaskSlot::Plan { .. } = current {
        if let Some(fp) = file_path {
            tx.execute(
                "UPDATE sessions SET plan_file_path = ?1, updated_at = ?2 WHERE id = ?3",
                params![fp, now, session_id],
            )?;
            tx.commit()?;
            return read_slot(db.conn(), session_id);
        }
        tx.commit()?;
        return Ok(current);
    }
    tx.execute(
        "UPDATE sessions
         SET task_kind = 'plan', task_phase = 'writing',
             plan_file_path = COALESCE(?1, plan_file_path),
             updated_at = ?2
         WHERE id = ?3",
        params![file_path, now, session_id],
    )?;
    tx.commit()?;
    read_slot(db.conn(), session_id)
}

/// Explicit "Keep plan file and exit Plan without executing" transition.
/// Preserves the `.pi/plan/*.md` file on disk, marks any pending plan approval
/// as rejected/exited, and releases the unique Task Slot back to `None`.
pub fn exit_plan_keep_file(db: &Database, session_id: &str) -> Result<SessionTaskSlot> {
    let now = now_ms();
    let tx = db.conn().unchecked_transaction()?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND deleted_at IS NULL)",
        params![session_id],
        |r| r.get(0),
    )?;
    if !exists {
        bail!("SESSION_NOT_FOUND: session {session_id} not found");
    }
    tx.execute(
        "UPDATE plan_approvals
         SET status = 'rejected', action = 'reject', resolved_at = ?1,
             updated_at = ?1, error_code = 'PLAN_EXITED_KEEP_FILE',
             version = version + 1
         WHERE session_id = ?2 AND status = 'pending'",
        params![now, session_id],
    )?;
    tx.execute(
        "UPDATE sessions
         SET task_kind = 'none', task_phase = NULL,
             mode = base_mode, updated_at = ?1
         WHERE id = ?2 AND (task_kind = 'plan' OR mode = 'plan')",
        params![now, session_id],
    )?;
    tx.commit()?;
    read_slot(db.conn(), session_id)
}

/// Start a Goal task with strict mutual exclusion against Plan and any
/// existing non-terminal Goal (including paused/blocked). Uses DSH-aligned
/// fixed default budget (256 rounds) when `max_turns` is omitted.
pub fn start_goal(
    db: &Database,
    session_id: &str,
    objective: String,
    acceptance: Option<String>,
    max_turns: Option<i64>,
) -> Result<(SessionTaskSlot, session_goals::SessionGoal)> {
    {
        let conn = db.conn();
        if is_plan_active_conn(conn, session_id) {
            bail!("TASK_SLOT_OCCUPIED: finish or exit Plan before starting Goal");
        }
        let has_pending_plan: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM plan_approvals WHERE session_id = ?1 AND (status = 'pending' OR execution_state IN ('queued', 'running')))",
                params![session_id],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if has_pending_plan {
            bail!("TASK_SLOT_OCCUPIED: finish or exit Plan before starting Goal");
        }
        if is_goal_occupying_slot(conn, session_id) {
            bail!("TASK_SLOT_OCCUPIED: a Goal is already active or paused in this session");
        }
    }

    let effective_max_turns = Some(max_turns.unwrap_or(GOAL_DEFAULT_MAX_ROUNDS));
    let goal = session_goals::start_goal(
        db,
        session_id,
        &objective,
        acceptance.as_deref(),
        GoalBudget {
            max_turns: effective_max_turns,
            max_tokens: None,
        },
    )?;

    db.conn().execute(
        "UPDATE sessions
         SET task_kind = 'goal', task_phase = 'running', updated_at = ?1
         WHERE id = ?2",
        params![now_ms(), session_id],
    )?;
    let slot = read_slot(db.conn(), session_id)?;
    Ok((slot, goal))
}

/// Synchronize `sessions.task_kind` / `task_phase` when a Goal transitions state.
/// Paused and blocked Goals KEEP occupying the slot; ONLY `achieved` (Completed)
/// or `abandoned` (Terminated) releases the slot back to `None`.
pub fn sync_goal_phase(db: &Database, session_id: &str, status: &str) -> Result<()> {
    let now = now_ms();
    match status {
        "active" => {
            db.conn().execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'running', updated_at = ?1
                 WHERE id = ?2",
                params![now, session_id],
            )?;
        }
        "paused" => {
            db.conn().execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'paused', updated_at = ?1
                 WHERE id = ?2",
                params![now, session_id],
            )?;
        }
        "blocked" => {
            db.conn().execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'blocked', updated_at = ?1
                 WHERE id = ?2",
                params![now, session_id],
            )?;
        }
        "achieved" | "abandoned" | "completed" | "terminated" => {
            db.conn().execute(
                "UPDATE sessions SET task_kind = 'none', task_phase = NULL, updated_at = ?1
                 WHERE id = ?2 AND task_kind = 'goal'",
                params![now, session_id],
            )?;
        }
        _ => {}
    }
    Ok(())
}

/// Update `sessions.task_kind` / `task_phase` during Plan lifecycle without
/// altering `sessions.base_mode`.
pub fn sync_plan_phase(
    conn: &Connection,
    session_id: &str,
    phase: Option<&str>,
    file_path: Option<&str>,
) -> Result<()> {
    let now = now_ms();
    match phase {
        Some(p) => {
            conn.execute(
                "UPDATE sessions
                 SET task_kind = 'plan', task_phase = ?1,
                     plan_file_path = COALESCE(?2, plan_file_path),
                     updated_at = ?3
                 WHERE id = ?4",
                params![p, file_path, now, session_id],
            )?;
        }
        None => {
            conn.execute(
                "UPDATE sessions
                 SET task_kind = 'none', task_phase = NULL, updated_at = ?1
                 WHERE id = ?2 AND task_kind = 'plan'",
                params![now, session_id],
            )?;
        }
    }
    Ok(())
}

/// Pause any Goal task that was `running` when the host process terminated so
/// restart never silently resumes autonomous work (D5, D6). Timed checkpoints
/// (`next_due_at IS NOT NULL`) retain their schedule.
pub fn pause_running_goals_on_startup(db: &Database) -> Result<usize> {
    let now = now_ms();
    let paused_sessions = db.conn().execute(
        "UPDATE sessions SET task_phase = 'paused', updated_at = ?1
         WHERE task_kind = 'goal' AND task_phase = 'running'",
        params![now],
    )?;
    let paused_goals = db.conn().execute(
        "UPDATE session_goal_state
         SET status = 'paused', updated_at = ?1, revision = revision + 1
         WHERE status = 'active' AND next_due_at IS NULL",
        params![now],
    )?;
    Ok(paused_sessions.max(paused_goals))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_goals::GoalStatus;

    #[test]
    fn enforces_bidirectional_mutual_exclusion_and_paused_goal_slot_hold() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let s = crate::sessions::create_session(
            &db,
            Some("T".into()),
            Some("ptc".into()),
            None,
            None,
            None,
        )
        .unwrap();

        // Enter Plan preserves base_mode = ptc.
        let slot = enter_plan(&db, &s.id, Some(".pi/plan/demo.md")).unwrap();
        assert!(matches!(slot, SessionTaskSlot::Plan { .. }));
        let base_mode: String = db
            .conn()
            .query_row(
                "SELECT base_mode FROM sessions WHERE id = ?1",
                [&s.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(base_mode, "ptc");

        // Starting Goal while Plan is active fails with TASK_SLOT_OCCUPIED.
        let err = start_goal(&db, &s.id, "Ship it".into(), None, None).unwrap_err();
        assert!(err.to_string().contains("TASK_SLOT_OCCUPIED"));

        // Exit Plan keeping file releases the slot.
        let slot = exit_plan_keep_file(&db, &s.id).unwrap();
        assert_eq!(slot, SessionTaskSlot::None);

        // Start Goal succeeds with fixed DSH default 256 rounds.
        let (slot, goal) = start_goal(&db, &s.id, "Ship it".into(), None, None).unwrap();
        assert!(matches!(slot, SessionTaskSlot::Goal { .. }));
        assert_eq!(goal.max_turns, Some(GOAL_DEFAULT_MAX_ROUNDS));

        // Pause Goal -> STILL occupies slot -> entering Plan must fail!
        let paused =
            session_goals::change_goal_status(&db, &s.id, GoalStatus::Paused, goal.revision)
                .unwrap();
        sync_goal_phase(&db, &s.id, "paused").unwrap();
        let err = enter_plan(&db, &s.id, None).unwrap_err();
        assert!(err.to_string().contains("TASK_SLOT_OCCUPIED"));

        // Terminate (abandon) Goal -> releases slot -> Plan now allowed.
        session_goals::change_goal_status(&db, &s.id, GoalStatus::Abandoned, paused.goal.revision)
            .unwrap();
        sync_goal_phase(&db, &s.id, "abandoned").unwrap();
        let slot = enter_plan(&db, &s.id, None).unwrap();
        assert!(matches!(slot, SessionTaskSlot::Plan { .. }));
    }

    #[test]
    fn startup_auto_pauses_running_goals_and_rejects_moving_expert_to_remote() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let mut s = crate::sessions::create_session(
            &db,
            Some("G".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        crate::session_experts::bind_created_session(
            &db,
            &mut s,
            Some(&crate::session_experts::SessionExpertBinding {
                plugin_id: "acme.rust".into(),
                expert_id: "rust-reviewer".into(),
                bound_version: "2.0.0".into(),
            }),
        )
        .unwrap();

        let err = crate::session_experts::ensure_move_project_allowed(
            &db,
            &s.id,
            Some("remote-project:h1:/repo"),
        )
        .unwrap_err();
        assert!(err.to_string().contains("EXPERT_UNSUPPORTED_SURFACE"));

        let (_slot, _goal) = start_goal(&db, &s.id, "Auto pause check".into(), None, None).unwrap();
        assert_eq!(pause_running_goals_on_startup(&db).unwrap(), 1);
        let after_slot = read_slot(db.conn(), &s.id).unwrap();
        assert!(matches!(after_slot, SessionTaskSlot::Goal { phase, .. } if phase == "paused"));
        let after_goal = session_goals::read_goal(&db, &s.id).unwrap().unwrap();
        assert_eq!(after_goal.status, GoalStatus::Paused);
    }
}
