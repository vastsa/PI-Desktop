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
pub const TASK_SLOT_OCCUPIED_CODE: &str = "TASK_SLOT_OCCUPIED";
pub const TASK_SLOT_OCCUPIED_RPC_CODE: i64 = 1009;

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

pub fn is_plan_active_conn(conn: &Connection, session_id: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT task_kind = 'plan' OR mode = 'plan' FROM sessions WHERE id = ?1",
            params![session_id],
            |r| r.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false))
}

/// True ONLY while Plan is authoring/reviewing its contract (`writing` or
/// `awaiting_approval`, or legacy `mode = 'plan'`). Once approved and
/// executing (`task_phase = 'executing'`), the session gets full Agent tools
/// while `is_plan_active_conn` keeps the Goal slot excluded until completion.
pub fn is_plan_contract_active_conn(conn: &Connection, session_id: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT (task_kind = 'plan' AND COALESCE(task_phase, 'writing') != 'executing')
                    OR mode = 'plan'
             FROM sessions WHERE id = ?1",
            params![session_id],
            |r| r.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false))
}

pub fn is_goal_occupying_slot(conn: &Connection, session_id: &str) -> Result<bool> {
    let slot_goal: bool = conn
        .query_row(
            "SELECT task_kind = 'goal' AND COALESCE(task_phase, 'running') NOT IN ('completed', 'terminated')
             FROM sessions WHERE id = ?1",
            params![session_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(false);
    if slot_goal {
        return Ok(true);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_goal_state WHERE session_id = ?1 AND status IN ('active', 'paused'))",
        params![session_id],
        |r| r.get(0),
    )?)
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
    if is_goal_occupying_slot(&tx, session_id)? {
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
        "UPDATE plan_approvals
         SET execution_state = 'interrupted', updated_at = ?1,
             error_code = COALESCE(error_code, 'PLAN_EXITED_KEEP_FILE'),
             version = version + 1
         WHERE session_id = ?2 AND execution_state IN ('queued', 'running')",
        params![now, session_id],
    )?;
    tx.execute(
        "UPDATE sessions
         SET task_kind = 'none', task_phase = NULL, plan_file_path = NULL,
             mode = base_mode, updated_at = ?1
         WHERE id = ?2 AND (task_kind = 'plan' OR mode = 'plan')",
        params![now, session_id],
    )?;
    tx.commit()?;
    read_slot(db.conn(), session_id)
}

/// Start a Goal task with strict mutual exclusion against Plan (including
/// pending/queued/running approvals) and any existing non-terminal Goal
/// (including paused/blocked), atomically in one SQLite transaction. Uses
/// DSH-aligned fixed default budget (256 rounds) when `max_turns` is omitted.
pub fn start_goal_with_budget(
    db: &Database,
    session_id: &str,
    objective: &str,
    acceptance: Option<&str>,
    budget: GoalBudget,
) -> Result<(SessionTaskSlot, session_goals::SessionGoal)> {
    let tx = db.conn().unchecked_transaction()?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND deleted_at IS NULL)",
        params![session_id],
        |r| r.get(0),
    )?;
    if !exists {
        bail!("SESSION_NOT_FOUND: session {session_id} not found");
    }
    if is_plan_active_conn(&tx, session_id)? {
        bail!("TASK_SLOT_OCCUPIED: finish or exit Plan before starting Goal");
    }
    let has_pending_plan: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM plan_approvals WHERE session_id = ?1 AND (status = 'pending' OR execution_state IN ('queued', 'running')))",
        params![session_id],
        |r| r.get(0),
    )?;
    if has_pending_plan {
        bail!("TASK_SLOT_OCCUPIED: finish or exit Plan before starting Goal");
    }
    if is_goal_occupying_slot(&tx, session_id)? {
        bail!("TASK_SLOT_OCCUPIED: a Goal is already active or paused in this session");
    }
    let effective_budget = GoalBudget {
        max_turns: Some(budget.max_turns.unwrap_or(GOAL_DEFAULT_MAX_ROUNDS)),
        max_tokens: budget.max_tokens,
    };
    let goal =
        session_goals::start_goal_in_tx(&tx, session_id, objective, acceptance, effective_budget)?;
    sync_goal_phase_conn(&tx, session_id, "active")?;
    let slot = read_slot(&tx, session_id)?;
    tx.commit()?;
    Ok((slot, goal))
}

pub fn start_goal(
    db: &Database,
    session_id: &str,
    objective: String,
    acceptance: Option<String>,
    max_turns: Option<i64>,
) -> Result<(SessionTaskSlot, session_goals::SessionGoal)> {
    start_goal_with_budget(
        db,
        session_id,
        &objective,
        acceptance.as_deref(),
        GoalBudget {
            max_turns,
            max_tokens: None,
        },
    )
}

/// Synchronize `sessions.task_kind` / `task_phase` on an existing connection or
/// transaction when a Goal transitions state. Paused and blocked Goals KEEP
/// occupying the slot; ONLY `achieved` (Completed) or `abandoned` (Terminated)
/// releases the slot back to `None`.
pub fn sync_goal_phase_conn(conn: &Connection, session_id: &str, status: &str) -> Result<()> {
    let now = now_ms();
    match status {
        "active" => {
            conn.execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'running', updated_at = ?1
                 WHERE id = ?2",
                params![now, session_id],
            )?;
        }
        "paused" => {
            conn.execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'paused', updated_at = ?1
                 WHERE id = ?2",
                params![now, session_id],
            )?;
        }
        "blocked" => {
            conn.execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'blocked', updated_at = ?1
                 WHERE id = ?2",
                params![now, session_id],
            )?;
        }
        "achieved" | "abandoned" | "completed" | "terminated" => {
            conn.execute(
                "UPDATE sessions SET task_kind = 'none', task_phase = NULL, updated_at = ?1
                 WHERE id = ?2 AND task_kind = 'goal'",
                params![now, session_id],
            )?;
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
pub fn sync_goal_phase(db: &Database, session_id: &str, status: &str) -> Result<()> {
    sync_goal_phase_conn(db.conn(), session_id, status)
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
                 SET task_kind = 'none', task_phase = NULL, plan_file_path = NULL, updated_at = ?1
                 WHERE id = ?2 AND task_kind = 'plan'",
                params![now, session_id],
            )?;
        }
    }
    Ok(())
}

const MAX_SAFE_GOAL_REVISION: i64 = 9_007_199_254_740_991;

/// Atomically pause a session's active Goal within an existing transaction,
/// advancing its CAS `revision` (bounded by JavaScript's `Number.MAX_SAFE_INTEGER`)
/// and synchronizing `sessions.task_phase`.
pub(crate) fn pause_active_goal_in_tx(
    tx: &rusqlite::Transaction<'_>,
    session_id: &str,
    now: i64,
) -> Result<bool> {
    let session_changed = tx.execute(
        "UPDATE sessions SET task_phase = 'paused', updated_at = ?1
         WHERE id = ?2 AND task_kind = 'goal' AND task_phase = 'running'",
        params![now, session_id],
    )?;
    let current_rev: Option<i64> = tx
        .prepare_cached(
            "SELECT revision FROM session_goal_state
             WHERE session_id = ?1 AND status = 'active'",
        )?
        .query_row(params![session_id], |r| r.get(0))
        .optional()?;
    let goal_changed = if let Some(rev) = current_rev {
        let next_rev = rev
            .checked_add(1)
            .filter(|next| *next <= MAX_SAFE_GOAL_REVISION)
            .ok_or_else(|| {
                anyhow!("GOAL_REVISION_OVERFLOW: goal revision exceeds safe integer range")
            })?;
        tx.execute(
            "UPDATE session_goal_state
             SET status = 'paused', updated_at = ?1, revision = ?2
             WHERE session_id = ?3 AND status = 'active'",
            params![now, next_rev, session_id],
        )?
    } else {
        0
    };
    Ok(session_changed > 0 || goal_changed > 0)
}

/// Pause any Goal task that was `running` when the host process terminated so
/// restart never silently resumes autonomous work (D5, D6). Timed checkpoints
/// (`next_due_at IS NOT NULL`) retain their schedule and stay in sync.
pub fn pause_running_goals_on_startup(db: &Database) -> Result<usize> {
    let now = now_ms();
    let tx = db.conn().unchecked_transaction()?;
    let session_ids: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT session_id FROM session_goal_state
             WHERE status = 'active' AND next_due_at IS NULL",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut paused = 0usize;
    for sid in session_ids {
        if pause_active_goal_in_tx(&tx, &sid, now)? {
            paused += 1;
        }
    }
    tx.commit()?;
    Ok(paused)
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
            session_goals::change_goal_status(&db, &s.id, GoalStatus::Paused, goal.revision, None)
                .unwrap();
        sync_goal_phase(&db, &s.id, "paused").unwrap();
        let err = enter_plan(&db, &s.id, None).unwrap_err();
        assert!(err.to_string().contains("TASK_SLOT_OCCUPIED"));

        // Terminate (abandon) Goal -> releases slot -> Plan now allowed.
        session_goals::change_goal_status(
            &db,
            &s.id,
            GoalStatus::Abandoned,
            paused.goal.revision,
            None,
        )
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

    #[test]
    fn approved_plan_executing_resolves_agent_policy_while_authoring_resolves_contract() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let s = crate::sessions::create_session(
            &db,
            Some("PlanExec".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();

        // Writing phase -> ToolPolicy::Contract, SubmitPlan allowed.
        enter_plan(&db, &s.id, Some(".pi/plan/exec.md")).unwrap();
        assert_eq!(
            crate::mode_runs::tool_policy(&db, &s.id).unwrap(),
            Some(crate::mode_runs::ToolPolicy::Contract)
        );
        assert_eq!(
            crate::plans::PlanManager.active_kind(&db, &s.id).unwrap(),
            Some("plan")
        );

        // Awaiting approval -> ToolPolicy::Contract, SubmitPlan kind is plan.
        sync_plan_phase(db.conn(), &s.id, Some("awaiting_approval"), None).unwrap();
        assert_eq!(
            crate::mode_runs::tool_policy(&db, &s.id).unwrap(),
            Some(crate::mode_runs::ToolPolicy::Contract)
        );

        // Executing phase -> ToolPolicy::Agent (Write/Edit/Bash allowed!), SubmitPlan disallowed,
        // while Goal slot remains occupied until completion.
        sync_plan_phase(db.conn(), &s.id, Some("executing"), None).unwrap();
        assert_eq!(
            crate::mode_runs::tool_policy(&db, &s.id).unwrap(),
            Some(crate::mode_runs::ToolPolicy::Agent)
        );
        assert_eq!(
            crate::plans::PlanManager.active_kind(&db, &s.id).unwrap(),
            None
        );
        let pm = crate::permissions::PermissionManager::default();
        let auth = crate::mode_runs::authorization(&db, &s.id)
            .unwrap()
            .unwrap();
        for tool in ["Write", "Edit", "Bash"] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode(
                    &s.id,
                    tool,
                    auth.permission_mode(),
                    "auto",
                    &std::collections::HashMap::new(),
                ),
                Some(crate::permissions::PermissionDecision::AllowOnce),
                "{tool} must be allowed during approved plan execution"
            );
        }
        assert!(start_goal(&db, &s.id, "Blocked during plan exec".into(), None, None).is_err());

        // Clearing phase releases slot and clears plan_file_path.
        sync_plan_phase(db.conn(), &s.id, None, None).unwrap();
        let file_path: Option<String> = db
            .conn()
            .query_row(
                "SELECT plan_file_path FROM sessions WHERE id = ?1",
                [&s.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(file_path, None);
    }

    #[test]
    fn exit_plan_keep_file_interrupts_queued_and_running_plans_and_clears_path() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        for exec_state in ["queued", "running"] {
            let s = crate::sessions::create_session(
                &db,
                Some(format!("Plan-{exec_state}")),
                Some("agent".into()),
                None,
                None,
                None,
            )
            .unwrap();
            enter_plan(&db, &s.id, Some(".pi/plan/kept.md")).unwrap();
            sync_plan_phase(db.conn(), &s.id, Some("executing"), None).unwrap();
            db.conn()
                .execute(
                    "INSERT INTO plan_approvals (
                        request_id, session_id, turn_id, tool_call_id, kind, plan_json,
                        title, question, status, created_at, updated_at, expires_at, version,
                        execution_id, execution_state
                     ) VALUES (?1, ?2, 't1', ?3, 'plan', '# Plan', 'T', 'Q', 'approved', 1, 1, 9999999999999, 1, ?4, ?5)",
                    params![
                        format!("req-{exec_state}"),
                        s.id,
                        format!("tc-{exec_state}"),
                        format!("exec-{exec_state}"),
                        exec_state
                    ],
                )
                .unwrap();

            // Goal blocked while Plan execution is queued/running.
            assert!(start_goal(&db, &s.id, "Too early".into(), None, None).is_err());

            // Exiting Plan keeping file atomically interrupts queued/running execution,
            // clears plan_file_path, and releases slot so Goal succeeds.
            let slot = exit_plan_keep_file(&db, &s.id).unwrap();
            assert_eq!(slot, SessionTaskSlot::None);
            let stored_path: Option<String> = db
                .conn()
                .query_row(
                    "SELECT plan_file_path FROM sessions WHERE id = ?1",
                    [&s.id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(stored_path, None);
            let stored_exec: String = db
                .conn()
                .query_row(
                    "SELECT execution_state FROM plan_approvals WHERE request_id = ?1",
                    [format!("req-{exec_state}")],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(stored_exec, "interrupted");

            let (goal_slot, _goal) =
                start_goal(&db, &s.id, "Now allowed".into(), None, None).unwrap();
            assert!(matches!(goal_slot, SessionTaskSlot::Goal { .. }));
        }
    }

    #[test]
    fn startup_goal_pause_preserves_timed_checkpoints_and_boot_resets_interrupted_plans() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("pi.sqlite");
        let db = Database::open(&db_path).unwrap();

        let s_untimed = crate::sessions::create_session(
            &db,
            Some("Untimed".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let s_timed = crate::sessions::create_session(
            &db,
            Some("Timed".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        start_goal(&db, &s_untimed.id, "Untimed goal".into(), None, None).unwrap();
        start_goal(&db, &s_timed.id, "Timed goal".into(), None, None).unwrap();
        session_goals::set_goal_next_due(&db, &s_timed.id, Some(now_ms() + 60_000)).unwrap();

        assert_eq!(pause_running_goals_on_startup(&db).unwrap(), 1);
        assert!(matches!(
            read_slot(db.conn(), &s_untimed.id).unwrap(),
            SessionTaskSlot::Goal { phase, .. } if phase == "paused"
        ));
        assert!(matches!(
            read_slot(db.conn(), &s_timed.id).unwrap(),
            SessionTaskSlot::Goal { phase, .. } if phase == "running"
        ));

        // Seed pending and running plan approvals, then reopen DB to trigger boot_maintenance.
        let s_pending = crate::sessions::create_session(
            &db,
            Some("PendingPlan".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        enter_plan(&db, &s_pending.id, Some(".pi/plan/pending.md")).unwrap();
        sync_plan_phase(db.conn(), &s_pending.id, Some("awaiting_approval"), None).unwrap();
        db.conn()
            .execute(
                "INSERT INTO plan_approvals (
                    request_id, session_id, turn_id, tool_call_id, kind, plan_json,
                    title, question, status, created_at, updated_at, expires_at, version
                 ) VALUES ('p-pend', ?1, 't1', 'tc-pend', 'plan', '# P', 'T', 'Q', 'pending', 1, 1, 9999999999999, 1)",
                [&s_pending.id],
            )
            .unwrap();

        let s_running = crate::sessions::create_session(
            &db,
            Some("RunningPlan".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        enter_plan(&db, &s_running.id, Some(".pi/plan/run.md")).unwrap();
        sync_plan_phase(db.conn(), &s_running.id, Some("executing"), None).unwrap();
        db.conn()
            .execute(
                "INSERT INTO plan_approvals (
                    request_id, session_id, turn_id, tool_call_id, kind, plan_json,
                    title, question, status, created_at, updated_at, expires_at, version,
                    execution_id, execution_state
                 ) VALUES ('p-run', ?1, 't1', 'tc-run', 'plan', '# R', 'T', 'Q', 'approved', 1, 1, 9999999999999, 1, 'e-run', 'running')",
                [&s_running.id],
            )
            .unwrap();
        drop(db);

        let reopened = Database::open(&db_path).unwrap();
        assert!(matches!(
            read_slot(reopened.conn(), &s_pending.id).unwrap(),
            SessionTaskSlot::Plan { phase, .. } if phase == "writing"
        ));
        assert_eq!(
            read_slot(reopened.conn(), &s_running.id).unwrap(),
            SessionTaskSlot::None
        );

        // Expiring a pending approval also resets awaiting_approval -> writing.
        enter_plan(&reopened, &s_running.id, Some(".pi/plan/exp.md")).unwrap();
        sync_plan_phase(
            reopened.conn(),
            &s_running.id,
            Some("awaiting_approval"),
            None,
        )
        .unwrap();
        reopened
            .conn()
            .execute(
                "INSERT INTO plan_approvals (
                    request_id, session_id, turn_id, tool_call_id, kind, plan_json,
                    title, question, status, created_at, updated_at, expires_at, version
                 ) VALUES ('p-exp', ?1, 't1', 'tc-exp', 'plan', '# E', 'T', 'Q', 'pending', 1, 1, 1, 1)",
                [&s_running.id],
            )
            .unwrap();
        crate::plans::expire_pending_approvals(&reopened).unwrap();
        assert!(matches!(
            read_slot(reopened.conn(), &s_running.id).unwrap(),
            SessionTaskSlot::Plan { phase, .. } if phase == "writing"
        ));
    }

    #[test]
    fn start_goal_fails_closed_when_plan_approvals_query_fails() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let session = crate::sessions::create_session(
            &db,
            Some("GoalFailClosed".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();

        // Inject a query failure on `plan_approvals` inside `start_goal_with_budget`.
        db.conn().execute("DROP TABLE plan_approvals", []).unwrap();

        let err = start_goal_with_budget(
            &db,
            &session.id,
            "must fail closed",
            None,
            GoalBudget::default(),
        )
        .unwrap_err();
        assert!(
            err.to_string().contains("plan_approvals"),
            "expected SQLite error propagating plan_approvals failure, got: {err}"
        );

        // Transaction rolled back: no Goal row was created and task slot stays None.
        assert_eq!(
            read_goal_count(db.conn(), &session.id),
            0,
            "failed start_goal_with_budget must not leave a goal row behind"
        );
        let task_kind: String = db
            .conn()
            .query_row(
                "SELECT task_kind FROM sessions WHERE id = ?1",
                [&session.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(task_kind, "none");
    }

    #[test]
    fn enter_plan_and_start_goal_fail_closed_when_goal_state_query_fails() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let session = crate::sessions::create_session(
            &db,
            Some("SlotQueryFailClosed".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();

        // Inject a query failure on `session_goal_state` inside `is_goal_occupying_slot`.
        db.conn()
            .execute("DROP TABLE session_goal_state", [])
            .unwrap();

        assert!(is_goal_occupying_slot(db.conn(), &session.id).is_err());

        let plan_err = enter_plan(&db, &session.id, Some(".pi/plan/fail.md")).unwrap_err();
        assert!(
            plan_err.to_string().contains("session_goal_state"),
            "expected enter_plan to propagate session_goal_state error, got: {plan_err}"
        );
        assert_eq!(
            read_slot(db.conn(), &session.id).unwrap(),
            SessionTaskSlot::None
        );

        let goal_err = start_goal_with_budget(
            &db,
            &session.id,
            "must also fail closed",
            None,
            GoalBudget::default(),
        )
        .unwrap_err();
        assert!(
            goal_err.to_string().contains("session_goal_state"),
            "expected start_goal_with_budget to propagate session_goal_state error, got: {goal_err}"
        );
        assert_eq!(
            read_slot(db.conn(), &session.id).unwrap(),
            SessionTaskSlot::None
        );
    }

    fn read_goal_count(conn: &Connection, session_id: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM session_goal_state WHERE session_id = ?1",
            [session_id],
            |r| r.get(0),
        )
        .unwrap()
    }
}
