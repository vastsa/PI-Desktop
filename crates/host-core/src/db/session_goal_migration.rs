//! Schema 37: the durable autonomous goal of a session (issue #1995).
//!
//! One goal per session: the primary key is `session_id`, and deleting the
//! session deletes its goal. `revision` drives the compare-and-swap every
//! mutation uses, `next_due_at` is the epoch-ms point after which the Host may
//! resume the goal, `last_run_id` is the staged-mode run that last carried it
//! (set to NULL when that run is deleted), and `last_note` is the progress
//! statement of the most recent checkpoint. `run_base_*` are the usage counts
//! of the run named by `last_run_id`, so a checkpoint can measure only that
//! run's new usage even after earlier runs already grew the goal's counters.
//!
//! The table is called `session_goal_state`, not `session_goals`, because the
//! withdrawn PR #2141 candidate wrote a table of that exact name at schema 32
//! (`legacy_goal_migration`), and its rows are kept forever as history. Reusing
//! the name would collide with the retired shape on a real upgrade: the new
//! `CREATE INDEX ... ON session_goals(status, ...)` would fail with `no such
//! column: status` against the two-column legacy table. A distinct name lets
//! both records coexist without touching a single legacy row.

use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// Shared by fresh initialization and the additive v36 -> v38 migration so a
/// new database and an upgraded one cannot drift in tables, checks or indexes.
pub(crate) const SESSION_GOAL_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS session_goal_state (
  session_id   TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  objective    TEXT NOT NULL CHECK (length(objective) > 0 AND length(objective) <= 8000),
  acceptance   TEXT CHECK (acceptance IS NULL OR length(acceptance) <= 8000),
  acceptance_revision INTEGER NOT NULL DEFAULT 1 CHECK (acceptance_revision > 0),
  status       TEXT NOT NULL CHECK (status IN ('active','paused','achieved','abandoned')),
  revision     INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  max_turns    INTEGER CHECK (max_turns IS NULL OR max_turns > 0),
  max_tokens   INTEGER CHECK (max_tokens IS NULL OR max_tokens >= 0),
  turns_used   INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
  tokens_used  INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  elapsed_ms   INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_ms >= 0),
  next_due_at  INTEGER,
  due_id TEXT,
  last_run_id  TEXT REFERENCES mode_runs(id) ON DELETE SET NULL,
  -- Usage counts of the run named by last_run_id at its last checkpoint.
  run_base_turns INTEGER NOT NULL DEFAULT 0 CHECK (run_base_turns >= 0),
  run_base_tokens INTEGER NOT NULL DEFAULT 0 CHECK (run_base_tokens >= 0),
  run_base_elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (run_base_elapsed_ms >= 0),
  last_note    TEXT CHECK (last_note IS NULL OR length(last_note) <= 2000),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_goal_state_status
  ON session_goal_state(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_goal_state_due
  ON session_goal_state(next_due_at) WHERE next_due_at IS NOT NULL;
"#;

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(SESSION_GOAL_SCHEMA)?;
    Ok(())
}

/// Run-base and acceptance-version columns are checked even on stamped v37
/// databases so partially repaired files are upgraded safely.
const RUN_BASE_COLUMNS: &[(&str, &str)] = &[
    (
        "run_base_turns",
        "INTEGER NOT NULL DEFAULT 0 CHECK (run_base_turns >= 0)",
    ),
    (
        "run_base_tokens",
        "INTEGER NOT NULL DEFAULT 0 CHECK (run_base_tokens >= 0)",
    ),
    (
        "run_base_elapsed_ms",
        "INTEGER NOT NULL DEFAULT 0 CHECK (run_base_elapsed_ms >= 0)",
    ),
    (
        "acceptance_revision",
        "INTEGER NOT NULL DEFAULT 1 CHECK (acceptance_revision > 0)",
    ),
];

/// Schema 46: every timed Goal checkpoint has independent durable identity.
pub(super) fn migrate_v45_to_v46(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 45)?;
    let tx = conn.unchecked_transaction()?;
    let present: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_goal_state') WHERE name = 'due_id')",
        [],
        |row| row.get(0),
    )?;
    if !present {
        tx.execute("ALTER TABLE session_goal_state ADD COLUMN due_id TEXT", [])?;
    }
    tx.execute(
        "UPDATE session_goal_state SET due_id = lower(hex(randomblob(16)))
         WHERE next_due_at IS NOT NULL AND due_id IS NULL",
        [],
    )?;
    tx.pragma_update(None, "user_version", 46)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v45 to v46 goal deadline identity migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

fn add_missing_run_base_columns(tx: &Transaction<'_>) -> Result<()> {
    for (name, definition) in RUN_BASE_COLUMNS {
        let present: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_goal_state') WHERE name = ?1)",
            [name],
            |row| row.get(0),
        )?;
        if !present {
            tx.execute(
                &format!("ALTER TABLE session_goal_state ADD COLUMN {name} {definition}"),
                [],
            )?;
        }
    }
    Ok(())
}

/// v36 -> v38 adds goals and acceptance versioning without touching existing
/// rows; a stamped v37 database receives missing run-base and acceptance
/// revision columns. A session without a Goal keeps its prior behavior.
pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let backup = create_migration_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    initialize(&tx)?;
    add_missing_run_base_columns(&tx)?;
    tx.pragma_update(None, "user_version", 38)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v{version} to v38 session goal migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::*;

    fn version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    fn has_table(conn: &Connection, table: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [table],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn has_index(conn: &Connection, index: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?1)",
            [index],
            |row| row.get(0),
        )
        .unwrap()
    }

    /// Build a genuine v36 file: the goal objects are removed again, so the
    /// upgrade has to create every one of them.
    fn v36_database(path: &Path) {
        let db = Database::open(path).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO sessions(id,title,mode,created_at,updated_at)
                   VALUES ('kept-session','Kept','goal',1,1);
                 INSERT INTO turns(id,session_id,status,started_at,ended_at)
                   VALUES ('saved-turn','kept-session','completed',1,2);
                 DROP INDEX idx_session_goal_state_due;
                 DROP INDEX idx_session_goal_state_status;
                 DROP TABLE session_goal_state;
                 PRAGMA user_version=36;",
            )
            .unwrap();
    }

    #[test]
    fn schema_45_backfills_only_timed_goals_and_preserves_their_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch(
            "INSERT INTO sessions(id,title,mode,created_at,updated_at)
               VALUES ('timed','Timed','goal',1,1), ('timed-2','Second','goal',1,1),
                      ('paused','Paused','goal',1,1), ('untimed','Untimed','goal',1,1);
             INSERT INTO session_goal_state(session_id,objective,status,revision,next_due_at,created_at,updated_at)
               VALUES ('timed','Keep this','active',7,1,1,1),
                      ('timed-2','Second timed','active',7,1,1,1),
                      ('paused','Paused with deadline','paused',8,1,1,1),
                      ('untimed','Keep this too','paused',8,NULL,1,1);
             ALTER TABLE session_goal_state DROP COLUMN due_id;
             PRAGMA user_version=45;",
        ).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        assert!(migration_backup_path(&path, 45).exists());
        let read_due = |conn: &Connection| {
            conn.query_row(
                "SELECT objective, revision, next_due_at, due_id FROM session_goal_state WHERE session_id = 'timed'",
                [], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?,
                              row.get::<_, i64>(2)?, row.get::<_, String>(3)?)),
            ).unwrap()
        };
        let timed = read_due(db.conn());
        assert_eq!((&*timed.0, timed.1, timed.2), ("Keep this", 7, 1));
        assert!(!timed.3.is_empty());
        let second_id: String = db
            .conn()
            .query_row(
                "SELECT due_id FROM session_goal_state WHERE session_id = 'timed-2'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_ne!(timed.3, second_id);
        let due = crate::session_goals::list_due_goals(&db, 1, 50).unwrap();
        assert_eq!(due.len(), 2, "paused and untimed rows are never admitted");
        assert!(due
            .iter()
            .all(|goal| goal.status == crate::session_goals::GoalStatus::Active));
        let untimed: Option<String> = db
            .conn()
            .query_row(
                "SELECT due_id FROM session_goal_state WHERE session_id = 'untimed'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(untimed, None);
        let backup = Connection::open(migration_backup_path(&path, 45)).unwrap();
        assert_eq!(version(&backup), 45);
        drop(db);
        let reopened = Database::open(&path).unwrap();
        assert_eq!(read_due(reopened.conn()), timed);
        // The backup is a real pre-migration database and remains restorable.
        let restored_dir = tempfile::tempdir().unwrap();
        let restored_path = restored_dir.path().join("pi.sqlite");
        drop(backup);
        std::fs::copy(migration_backup_path(&path, 45), &restored_path).unwrap();
        let restored = Database::open(&restored_path).unwrap();
        let restored_due = read_due(restored.conn());
        assert_eq!(
            (&*restored_due.0, restored_due.1, restored_due.2),
            ("Keep this", 7, 1)
        );
        assert!(!restored_due.3.is_empty());
        assert!(migration_backup_path(&restored_path, 45).exists());
    }

    #[test]
    fn fresh_database_has_the_goal_table_and_indexes() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        assert!(has_table(db.conn(), "session_goal_state"));
        assert!(has_index(db.conn(), "idx_session_goal_state_status"));
        assert!(has_index(db.conn(), "idx_session_goal_state_due"));
        assert!(
            !has_table(db.conn(), "session_goals"),
            "the retired v32 goal table name stays reserved for its history"
        );
    }

    #[test]
    fn schema_36_upgrades_with_data_preserved_and_a_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        v36_database(&path);
        assert!(!has_table(
            &Connection::open(&path).unwrap(),
            "session_goal_state"
        ));

        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        assert!(has_table(db.conn(), "session_goal_state"));
        assert!(has_index(db.conn(), "idx_session_goal_state_status"));
        assert!(has_index(db.conn(), "idx_session_goal_state_due"));

        let sessions: Vec<(String, String)> = db
            .conn()
            .prepare("SELECT id, mode FROM sessions ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(sessions, vec![("kept-session".into(), "agent".into())]);
        let turns: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM turns", [], |row| row.get(0))
            .unwrap();
        assert_eq!(turns, 1);
        let goals: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM session_goal_state", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(goals, 0, "an upgrade never invents a goal");

        let backup = Connection::open(migration_backup_path(&path, 36)).unwrap();
        assert_eq!(version(&backup), 36);
        assert!(!has_table(&backup, "session_goal_state"));
    }

    /// A real user database can still carry the retired PR #2141
    /// `session_goals(id, payload)` table. Its history is kept, and the new goal
    /// table has a different name so its indexes can be created at all.
    #[test]
    fn the_retired_legacy_goal_table_keeps_its_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        v36_database(&path);
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE session_goals(id TEXT PRIMARY KEY, payload BLOB NOT NULL);
                 INSERT INTO session_goals VALUES('saved-goal',X'00FE');",
            )
            .unwrap();

        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        assert!(has_table(db.conn(), "session_goal_state"));
        assert!(has_index(db.conn(), "idx_session_goal_state_status"));
        assert!(has_index(db.conn(), "idx_session_goal_state_due"));
        let payload: Vec<u8> = db
            .conn()
            .query_row(
                "SELECT payload FROM session_goals WHERE id = 'saved-goal'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(payload, vec![0x00, 0xFE]);
    }

    #[test]
    fn failed_version_stamp_keeps_schema_36() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        v36_database(&path);
        let conn = Connection::open(&path).unwrap();
        conn.pragma_update(None, "query_only", true).unwrap();
        assert!(super::migrate(&conn, &path).is_err());
        assert_eq!(version(&conn), 36);
        assert!(!has_table(&conn, "session_goal_state"));
        conn.pragma_update(None, "query_only", false).unwrap();
        super::migrate(&conn, &path).unwrap();
        assert_eq!(version(&conn), 38);
        assert!(has_table(&conn, "session_goal_state"));
    }

    #[test]
    fn deleting_a_session_deletes_its_goal() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO sessions(id,created_at,updated_at) VALUES ('s',1,1);
                 INSERT INTO session_goal_state(session_id,objective,status,created_at,updated_at)
                   VALUES ('s','Ship it','active',1,1);",
            )
            .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = 's'", [])
            .unwrap();
        let goals: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM session_goal_state", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(goals, 0);
    }

    #[test]
    fn deleting_the_mode_run_clears_the_goal_reference() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO sessions(id,created_at,updated_at) VALUES ('s',1,1);
                 INSERT INTO mode_snapshots(hash,json,created_at) VALUES ('h','{}','t');
                 INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,
                   state,artifact_paths,created_at,updated_at)
                   VALUES ('r','s','goal','h','go','draft','paused','{}',1,1);
                 INSERT INTO session_goal_state(session_id,objective,status,last_run_id,
                   created_at,updated_at)
                   VALUES ('s','Ship it','active','r',1,1);",
            )
            .unwrap();
        db.conn()
            .execute("DELETE FROM mode_runs WHERE id = 'r'", [])
            .unwrap();
        let run: Option<String> = db
            .conn()
            .query_row("SELECT last_run_id FROM session_goal_state", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(run.is_none());
    }

    /// The table bound and the Rust bound agree: 2000 characters fit, one more
    /// is refused, and no note is `NULL`.
    #[test]
    fn a_checkpoint_note_is_bounded_by_the_schema() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        db.conn()
            .execute_batch("INSERT INTO sessions(id,created_at,updated_at) VALUES ('s',1,1);")
            .unwrap();
        let insert = |note: Option<String>| {
            db.conn()
                .execute(
                    "INSERT INTO session_goal_state(
                       session_id,objective,status,last_note,created_at,updated_at)
                     VALUES ('s','Ship it','active',?1,1,1)",
                    rusqlite::params![note],
                )
                .map(|_| ())
        };
        assert!(insert(Some("waiting for the build".repeat(95))).is_ok());
        db.conn()
            .execute("DELETE FROM session_goal_state", [])
            .unwrap();
        let too_long = "x".repeat(2_001);
        assert!(
            insert(Some(too_long)).is_err(),
            "the schema must refuse a note longer than 2000 characters"
        );
        assert!(insert(None).is_ok());
    }

    #[test]
    fn future_schema_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .pragma_update(None, "user_version", SCHEMA_VERSION + 1)
            .unwrap();
        drop(db);
        let error = Database::open(&path)
            .err()
            .expect("future schema must be refused");
        assert!(error.to_string().contains("is newer than supported"));
    }

    /// A v37 database may be stamped without run-base and acceptance revision
    /// columns. Reopening adds them in place, preserves its Goal row, and then
    /// continues into the shared-root schema.
    #[test]
    fn schema_37_without_run_base_or_acceptance_columns_is_repaired_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        {
            let db = Database::open(&path).unwrap();
            db.conn()
                .execute_batch(
                    "INSERT INTO sessions(id,created_at,updated_at) VALUES ('s',1,1);
                     INSERT INTO session_goal_state(session_id,objective,status,created_at,updated_at)
                       VALUES ('s','Ship it','active',1,1);",
                )
                .unwrap();
            for column in [
                "run_base_turns",
                "run_base_tokens",
                "run_base_elapsed_ms",
                "acceptance_revision",
            ] {
                db.conn()
                    .execute(
                        &format!("ALTER TABLE session_goal_state DROP COLUMN {column}"),
                        [],
                    )
                    .unwrap();
            }
            db.conn().pragma_update(None, "user_version", 37).unwrap();
        }
        let conn = Connection::open(&path).unwrap();
        assert_eq!(version(&conn), 37);
        for column in ["run_base_turns", "run_base_tokens", "run_base_elapsed_ms"] {
            let present: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_goal_state') WHERE name = ?1)",
                    [column],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(!present, "fixture must lack {column}");
        }
        drop(conn);

        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        for column in [
            "run_base_turns",
            "run_base_tokens",
            "run_base_elapsed_ms",
            "acceptance_revision",
        ] {
            let present: bool = db
                .conn()
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_goal_state') WHERE name = ?1)",
                    [column],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(present, "{column} was not restored");
        }
        let (objective, status, turns): (String, String, i64) = db
            .conn()
            .query_row(
                "SELECT objective, status, run_base_turns FROM session_goal_state WHERE session_id = 's'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            (objective.as_str(), status.as_str(), turns),
            ("Ship it", "abandoned", 0)
        );

        // A second open with all columns present is a no-op.
        drop(db);
        let reopened = Database::open(&path).unwrap();
        assert_eq!(version(reopened.conn()), SCHEMA_VERSION);
    }
}
