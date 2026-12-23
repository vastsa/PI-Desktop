use super::{create_migration_backup, now_ms, Connection, Context, Path, Result};
use rusqlite::{params, Transaction};
use serde_json::Value;

/// Session Epoch 2: orthogonal Base Mode (`agent` | `ptc`), multi-version
/// Session Experts, and exclusive Host Task Slot (`none` | `plan` | `goal`).
pub const CURRENT_SESSION_EPOCH: i64 = 2;

pub(crate) const EXPERT_CONFIRMATIONS_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS expert_confirmations (
  confirmation_id   TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id           TEXT NOT NULL,
  check_id          TEXT NOT NULL,
  plugin_id         TEXT NOT NULL,
  expert_id         TEXT NOT NULL,
  expert_label      TEXT NOT NULL DEFAULT '',
  expert_version    TEXT NOT NULL DEFAULT '',
  kind              TEXT NOT NULL DEFAULT 'expert_confirmation'
                    CHECK (kind IN ('expert_confirmation', 'revision_loop_guard')),
  title             TEXT NOT NULL,
  summary           TEXT NOT NULL,
  preview_file_path TEXT,
  actions_json      TEXT NOT NULL,
  status            TEXT NOT NULL
                    CHECK (status IN ('pending', 'resolved', 'interrupted', 'cancelled')),
  selected_action_id TEXT,
  note              TEXT,
  created_at        INTEGER NOT NULL,
  resolved_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_expert_confirmations_session
  ON expert_confirmations(session_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_expert_confirmations_one_pending
  ON expert_confirmations(session_id) WHERE status = 'pending';
"#;

pub(crate) const SESSION_EXPERT_KV_SCHEMA: &str = r#"
CREATE INDEX IF NOT EXISTS idx_sessions_active_task
  ON sessions(task_kind, task_phase) WHERE task_kind != 'none';
CREATE TABLE IF NOT EXISTS session_expert_kv (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, key)
);
"#;

pub(crate) fn ensure_boot_schema(conn: &Connection) {
    let _ = conn.execute_batch(SESSION_EXPERT_KV_SCHEMA);
}

pub(crate) fn reset_interrupted_plan_session(
    tx: &Transaction<'_>,
    now: i64,
    session_id: &str,
    was_pending: bool,
    was_executing: bool,
) -> Result<()> {
    if was_executing {
        tx.execute(
            "UPDATE sessions
             SET task_kind = 'none', task_phase = NULL, plan_file_path = NULL, updated_at = ?1
             WHERE id = ?2 AND task_kind != 'goal'",
            params![now, session_id],
        )?;
    } else if was_pending {
        tx.execute(
            "UPDATE sessions
             SET task_phase = 'writing', updated_at = ?1
             WHERE id = ?2 AND task_kind = 'plan' AND task_phase = 'awaiting_approval'",
            params![now, session_id],
        )?;
    }
    Ok(())
}

fn has_column(tx: &Transaction<'_>, table: &str, column: &str) -> Result<bool> {
    let mut stmt = tx.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(1)? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn add_session_columns(tx: &Transaction<'_>) -> Result<()> {
    let columns = [
        ("epoch", "INTEGER NOT NULL DEFAULT 2"),
        (
            "base_mode",
            "TEXT NOT NULL DEFAULT 'agent' CHECK (base_mode IN ('agent', 'ptc'))",
        ),
        ("expert_plugin_id", "TEXT"),
        ("expert_id", "TEXT"),
        ("expert_bound_version", "TEXT"),
        (
            "task_kind",
            "TEXT NOT NULL DEFAULT 'none' CHECK (task_kind IN ('none', 'plan', 'goal'))",
        ),
        ("task_phase", "TEXT"),
        ("plan_file_path", "TEXT"),
    ];
    for (name, ddl) in columns {
        if !has_column(tx, "sessions", name)? {
            tx.execute(&format!("ALTER TABLE sessions ADD COLUMN {name} {ddl}"), [])?;
        }
    }
    Ok(())
}

/// Fresh schema v41 initialization called inside `Database::open` when `user_version == 0`.
pub(crate) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    add_session_columns(tx)?;
    tx.execute_batch(EXPERT_CONFIRMATIONS_SCHEMA)?;
    tx.execute_batch(SESSION_EXPERT_KV_SCHEMA)?;
    Ok(())
}

fn normalize_app_default_mode(tx: &Transaction<'_>) -> Result<()> {
    let raw: Option<String> = tx
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .ok();
    let Some(raw) = raw else {
        return Ok(());
    };
    let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(&raw) else {
        return Ok(());
    };
    let changed = match obj.get("defaultMode").and_then(Value::as_str) {
        Some("agent" | "ptc") | None => false,
        Some(_) => {
            obj.insert("defaultMode".into(), Value::String("agent".into()));
            true
        }
    };
    if changed {
        tx.execute(
            "UPDATE kv SET value_json = ?1, updated_at = ?2 WHERE ns = 'app' AND key = 'app'",
            params![Value::Object(obj).to_string(), now_ms()],
        )?;
    }
    Ok(())
}

/// Apply the Epoch 2 rewrite inside the caller's v40 -> v41 transaction:
/// - Preserves all transcripts, messages, artifacts, and historical task rows
/// - Archives legacy active Plan / Goal / ModeRun execution states (read-only)
/// - Clears active Task Slot (`task_kind = 'none'`) and invalidates legacy
///   approvals, scheduled Goal resumptions (`next_due_at`), and queued `start_goal` rows
/// - Enters Epoch 2 idempotently
fn apply(tx: &Transaction<'_>, now: i64) -> Result<()> {
    add_session_columns(tx)?;
    tx.execute_batch(EXPERT_CONFIRMATIONS_SCHEMA)?;
    tx.execute_batch(SESSION_EXPERT_KV_SCHEMA)?;

    // Preserve built-in PTC (`mode = 'ptc'` without custom snapshot); move Plan,
    // Goal, and deprecated custom modes to base_mode = 'agent'. Lock historical
    // sessions to no expert and clear active Task Slot in Epoch 2.
    tx.execute(
        "UPDATE sessions
         SET base_mode = CASE
               WHEN mode = 'ptc' AND mode_snapshot_hash IS NULL THEN 'ptc'
               ELSE 'agent'
             END,
             mode = CASE
               WHEN mode = 'ptc' AND mode_snapshot_hash IS NULL THEN 'ptc'
               ELSE 'agent'
             END,
             mode_snapshot_hash = NULL,
             epoch = ?1,
             task_kind = 'none',
             task_phase = NULL,
             plan_file_path = NULL
         WHERE mode != 'agent' OR mode_snapshot_hash IS NOT NULL",
        params![CURRENT_SESSION_EPOCH],
    )?;

    // Archive legacy pending Plan approvals & queued/running Plan executions so
    // they stay readable as history without resurfacing as live approval cards.
    tx.execute(
        "UPDATE plan_approvals
         SET status = 'interrupted',
             resolved_at = COALESCE(resolved_at, ?1),
             updated_at = ?1,
             error_code = COALESCE(error_code, 'EPOCH_MIGRATED'),
             version = version + 1
         WHERE status = 'pending'",
        params![now],
    )?;
    tx.execute(
        "UPDATE plan_approvals
         SET execution_state = 'interrupted',
             updated_at = ?1,
             error_code = COALESCE(error_code, 'EPOCH_MIGRATED')
         WHERE execution_state IN ('queued', 'running')",
        params![now],
    )?;

    // Archive open legacy mode runs (including Goal runs hidden under an Agent
    // session) and drop stale turn claims.
    tx.execute(
        "UPDATE mode_runs
         SET state = 'stopped',
             wait_reason = NULL,
             active_turn_id = NULL,
             active_origin = NULL,
             active_since_ms = NULL,
             finished_at = COALESCE(finished_at, ?1),
             updated_at = ?1
         WHERE state IN ('running', 'waiting', 'paused', 'budget_exhausted')",
        params![now],
    )?;

    // Archive active/paused legacy Goals and clear scheduled resumption timers.
    tx.execute(
        "UPDATE session_goal_state
         SET status = 'abandoned',
             next_due_at = NULL,
             updated_at = ?1
         WHERE status IN ('active', 'paused')",
        params![now],
    )?;
    tx.execute(
        "UPDATE session_goal_state
         SET next_due_at = NULL
         WHERE next_due_at IS NOT NULL",
        [],
    )?;

    // Discard legacy queued Goal starts while keeping ordinary queued messages.
    tx.execute("DELETE FROM turn_queue WHERE start_goal = 1", [])?;

    // Normalize app defaultMode to base modes only (`agent` | `ptc`).
    normalize_app_default_mode(tx)?;
    Ok(())
}

/// Schema v40 -> v41: Epoch 2 and the turn steering columns both entered at
/// v41 on their respective branches. Back up the v40 database once and apply
/// both halves in a single transaction, so a crash cannot leave a v41 file
/// with only one of the two schemas. Later steps then continue from v41.
pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 40)?;
    let tx = conn.unchecked_transaction()?;
    super::turn_steering_migration::apply(&tx)?;
    apply(&tx, now_ms())?;
    tx.pragma_update(None, "user_version", 41)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v40 to v41 steering and Epoch 2 migration; backup {} remains",
            backup.display()
        )
    })
}

/// Schema v43 -> v44: v43 shipped as a stable release before Epoch 2, so an
/// existing database can already sit at v43 without the Epoch 2 columns and
/// tables. Back up the v43 file and run the same rewrite as the v40 -> v41
/// path only when the columns are missing. A v43 database that came through
/// that path already carries Epoch 2 state, and re-running the rewrite would
/// archive tasks started after the upgrade.
pub(super) fn migrate_v43_to_v44(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 43)?;
    let tx = conn.unchecked_transaction()?;
    if has_column(&tx, "sessions", "epoch")? {
        initialize(&tx)?;
    } else {
        super::turn_steering_migration::apply(&tx)?;
        apply(&tx, now_ms())?;
    }
    tx.pragma_update(None, "user_version", 44)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v43 to v44 Epoch 2 upgrade; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};

    #[test]
    fn v40_to_v41_archives_legacy_tasks_preserves_history_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();

        // Simulate a v40 database containing mixed legacy sessions and active tasks.
        db.conn().execute_batch(
            "INSERT INTO sessions(id, title, mode, thinking_level, permission_mode, fast_mode, last_seq, created_at, updated_at)
             VALUES
               ('s-plan', 'Old Plan', 'plan', 'off', 'ask', 0, 2, 1, 2),
               ('s-goal', 'Old Goal', 'goal', 'off', 'auto', 0, 3, 1, 2),
               ('s-hidden-goal', 'Agent With Goal', 'agent', 'off', 'ask', 0, 4, 1, 2),
               ('s-custom', 'Custom Mode', 'my-custom', 'off', 'ask', 0, 1, 1, 2),
               ('s-ptc', 'Builtin PTC', 'ptc', 'off', 'ask', 0, 1, 1, 2);
             INSERT INTO plan_approvals(request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question, status, created_at, updated_at, expires_at, version)
             VALUES ('p1', 's-plan', 't1', 'tc1', 'plan', '# Plan', 'T', 'Q', 'pending', 1, 1, 9999999999999, 1);
             INSERT INTO session_goal_state(session_id, objective, status, revision, next_due_at, created_at, updated_at)
             VALUES
               ('s-goal', 'Ship app', 'paused', 1, 9999999999, 1, 1),
               ('s-hidden-goal', 'Hidden goal', 'active', 1, 9999999999, 1, 1);
             INSERT INTO turn_queue(id, session_id, principal, input_hash, content, permission_mode, position, start_goal, created_at)
             VALUES
               ('q-goal', 's-goal', 'desktop', 'h1', 'start goal', 'auto', 0, 1, 1),
               ('q-normal', 's-plan', 'desktop', 'h2', 'hello', 'ask', 0, 0, 1);",
        )
        .unwrap();
        db.set_setting("app", &serde_json::json!({ "defaultMode": "plan" }))
            .unwrap();
        db.conn().pragma_update(None, "user_version", 40).unwrap();
        drop(db);

        // First reopen runs the combined v40 -> v41 migration and continues
        // through every later step up to the current schema version.
        let db = Database::open(&path).unwrap();
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);

        let check_session = |id: &str| -> (String, String, i64, String) {
            db.conn()
                .query_row(
                    "SELECT mode, base_mode, epoch, task_kind FROM sessions WHERE id = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap()
        };
        assert_eq!(
            check_session("s-plan"),
            ("agent".into(), "agent".into(), 2, "none".into())
        );
        assert_eq!(
            check_session("s-goal"),
            ("agent".into(), "agent".into(), 2, "none".into())
        );
        assert_eq!(
            check_session("s-custom"),
            ("agent".into(), "agent".into(), 2, "none".into())
        );
        assert_eq!(
            check_session("s-ptc"),
            ("ptc".into(), "ptc".into(), 2, "none".into())
        );

        let plan_status: String = db
            .conn()
            .query_row(
                "SELECT status FROM plan_approvals WHERE request_id = 'p1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(plan_status, "interrupted");

        let active_goals: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM session_goal_state WHERE status IN ('active','paused') OR next_due_at IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active_goals, 0);

        let queued_goal: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM turn_queue WHERE start_goal = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued_goal, 0);
        let queued_normal: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM turn_queue WHERE id = 'q-normal'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued_normal, 1);
        assert_eq!(
            db.get_setting("app")
                .unwrap()
                .unwrap()
                .get("defaultMode")
                .and_then(Value::as_str),
            Some("agent")
        );

        // Create a fresh Epoch 2 task, reopen again, verify it is NOT wiped.
        // Also exercise an external reader opening/closing the DB after migration
        // backup so Linux POSIX `fcntl` WAL lock regressions fail immediately.
        if let Ok(output) = std::process::Command::new("sqlite3")
            .arg(&path)
            .arg("PRAGMA user_version;")
            .output()
        {
            if output.status.success() {
                assert_eq!(
                    String::from_utf8_lossy(&output.stdout).trim(),
                    SCHEMA_VERSION.to_string()
                );
            }
        }
        db.conn()
            .execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'paused' WHERE id = 's-ptc'",
                [],
            )
            .unwrap();
        drop(db);
        let db2 = Database::open(&path).unwrap();
        let (task_kind, task_phase): (String, Option<String>) = db2
            .conn()
            .query_row(
                "SELECT task_kind, task_phase FROM sessions WHERE id = 's-ptc'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(task_kind, "goal");
        assert_eq!(task_phase.as_deref(), Some("paused"));
    }

    #[test]
    fn v43_stable_upgrade_adds_epoch2_schema_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();

        // Simulate the stable 0.25.1 database: schema 43 without the Epoch 2
        // columns, tables or index, carrying legacy Plan/Goal task state.
        db.conn()
            .execute_batch(
                "DROP INDEX IF EXISTS idx_sessions_active_task;
                 DROP TABLE expert_confirmations;
                 DROP TABLE session_expert_kv;
                 ALTER TABLE sessions DROP COLUMN epoch;
                 ALTER TABLE sessions DROP COLUMN base_mode;
                 ALTER TABLE sessions DROP COLUMN expert_plugin_id;
                 ALTER TABLE sessions DROP COLUMN expert_id;
                 ALTER TABLE sessions DROP COLUMN expert_bound_version;
                 ALTER TABLE sessions DROP COLUMN task_kind;
                 ALTER TABLE sessions DROP COLUMN task_phase;
                 ALTER TABLE sessions DROP COLUMN plan_file_path;
                 INSERT INTO sessions(id, title, mode, thinking_level, permission_mode, fast_mode, last_seq, created_at, updated_at)
                 VALUES ('legacy-plan', 'Old Plan', 'plan', 'off', 'ask', 0, 1, 1, 2);
                 INSERT INTO plan_approvals(request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question, status, created_at, updated_at, expires_at, version)
                 VALUES ('p1', 'legacy-plan', 't1', 'tc1', 'plan', '# Plan', 'T', 'Q', 'pending', 1, 1, 9999999999999, 1);
                 INSERT INTO session_goal_state(session_id, objective, status, revision, next_due_at, created_at, updated_at)
                 VALUES ('legacy-plan', 'Ship app', 'paused', 1, 9999999999, 1, 1);
                 PRAGMA user_version = 43;",
            )
            .unwrap();
        drop(db);

        let version = |conn: &Connection| -> i64 {
            conn.query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap()
        };
        let upgraded = Database::open(&path).unwrap();
        assert_eq!(version(upgraded.conn()), SCHEMA_VERSION);
        let (mode, base_mode, epoch, task_kind): (String, String, i64, String) = upgraded
            .conn()
            .query_row(
                "SELECT mode, base_mode, epoch, task_kind FROM sessions WHERE id = 'legacy-plan'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (mode.as_str(), base_mode.as_str(), epoch, task_kind.as_str()),
            ("agent", "agent", 2, "none")
        );
        let tables: i64 = upgraded
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'
                 AND name IN ('expert_confirmations', 'session_expert_kv')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tables, 2);
        let pending: i64 = upgraded
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM plan_approvals WHERE status = 'pending'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending, 0);
        let active_goals: i64 = upgraded
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM session_goal_state WHERE status IN ('active','paused') OR next_due_at IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active_goals, 0);
        let backup = Connection::open(migration_backup_path(&path, 43)).unwrap();
        assert_eq!(version(&backup), 43);

        // A task created after the upgrade must survive the next open: the
        // v43 -> v44 step must not replay the legacy-task archive.
        upgraded
            .conn()
            .execute(
                "UPDATE sessions SET task_kind = 'goal', task_phase = 'paused' WHERE id = 'legacy-plan'",
                [],
            )
            .unwrap();
        drop(upgraded);
        let reopened = Database::open(&path).unwrap();
        let task: (String, Option<String>) = reopened
            .conn()
            .query_row(
                "SELECT task_kind, task_phase FROM sessions WHERE id = 'legacy-plan'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(task.0, "goal");
        assert_eq!(task.1.as_deref(), Some("paused"));
    }
}
