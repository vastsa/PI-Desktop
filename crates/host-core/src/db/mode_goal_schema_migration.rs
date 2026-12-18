//! Reconcile the mode and Goal schema forks and preserve per-run accounting semantics.
//!
//! Handle each feature's actual schema, not the ambiguous version stamp. The
//! pre-fork v36 schema uses the same path without stamping either fork's version.

use super::{
    create_migration_backup, mode_composition_migration, mode_handoff_migration,
    session_goal_migration, Connection, Context, Path, Result, SCHEMA_VERSION,
};
use rusqlite::Transaction;

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    session_goal_migration::initialize(tx)?;
    mode_composition_migration::initialize(tx)?;
    mode_handoff_migration::initialize(tx)?;

    for (name, ddl) in [
        (
            "logical_rounds",
            "ALTER TABLE mode_workflows ADD COLUMN logical_rounds INTEGER NOT NULL DEFAULT 0
             CHECK (logical_rounds IN (0, 1));",
        ),
        (
            "acceptance",
            "ALTER TABLE mode_workflows ADD COLUMN acceptance TEXT
             CHECK (acceptance IS NULL OR length(CAST(acceptance AS BLOB)) <= 8000);",
        ),
        (
            "acceptance_init_turn_id",
            "ALTER TABLE mode_workflows ADD COLUMN acceptance_init_turn_id TEXT;",
        ),
        (
            "resume_at_ms",
            "ALTER TABLE mode_workflows ADD COLUMN resume_at_ms INTEGER
             CHECK (resume_at_ms IS NULL OR (typeof(resume_at_ms) = 'integer' AND resume_at_ms >= 0));",
        ),
        (
            "resume_note",
            "ALTER TABLE mode_workflows ADD COLUMN resume_note TEXT
             CHECK (resume_note IS NULL OR length(resume_note) <= 2000);",
        ),
    ] {
        let present: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('mode_workflows') WHERE name=?1)",
            [name],
            |row| row.get(0),
        )?;
        if !present {
            tx.execute_batch(ddl)?;
        }
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_mode_workflows_due
         ON mode_workflows(resume_at_ms, run_id) WHERE resume_at_ms IS NOT NULL;",
    )?;
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path, version: i64) -> Result<()> {
    let backup = create_migration_backup(conn, path, version)?;
    (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        // Only official v40 already reserved PTC. Inspect the fork before
        // creating workflow tables, otherwise builtin preferences are lost.
        let already_ptc = version == 40
            && !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='mode_workflows')",
                [],
                |row| row.get::<_, bool>(0),
            )?;
        if version <= 40 {
            initialize(&tx)?;
        }
        if version <= 41 {
            super::mode_stage_usage_migration::initialize(&tx)?;
        }
        if version <= 42 {
            super::mode_nested_migration::initialize(&tx)?;
        }
        tx.execute_batch(super::context_strategy_migration::SCHEMA)?;
        if !already_ptc {
            super::ptc_migration::migrate(&tx)?;
        }
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        Ok(())
    })()
    .with_context(|| {
        format!(
            "upgrade schema v{version} to v{SCHEMA_VERSION}; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{
        completion_report_migration, migration_backup_path, mode_run_elapsed_migration,
        session_collaboration_migration, turn_permission_ceiling_migration, Database,
        MODE_RUNS_SCHEMA, PLAN_APPROVALS_SCHEMA, SCHEMA_LATEST, SESSION_GOAL_SCHEMA, WORKTREE_DDL,
    };
    use rusqlite::types::Value;

    // Start with the pre-fork DDL, not the current database with an older stamp.
    fn v36_base(path: &Path) -> Connection {
        let conn = Connection::open(path).unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        for ddl in [
            SCHEMA_LATEST,
            PLAN_APPROVALS_SCHEMA,
            crate::session_collaboration::SCHEMA,
            WORKTREE_DDL,
            MODE_RUNS_SCHEMA,
        ] {
            tx.execute_batch(ddl).unwrap();
        }
        mode_run_elapsed_migration::initialize(&tx).unwrap();
        completion_report_migration::initialize(&tx).unwrap();
        turn_permission_ceiling_migration::initialize(&tx).unwrap();
        session_collaboration_migration::initialize_batches(&tx).unwrap();
        tx.commit().unwrap();
        conn
    }

    const COMMON_DATA: &str = r#"
INSERT INTO sessions(id,title,mode,created_at,updated_at) VALUES('s','Kept','goal',1,2);
INSERT INTO turns(id,session_id,status,started_at,ended_at) VALUES('t','s','completed',1,2);
INSERT INTO mode_snapshots(hash,json,created_at) VALUES('h','{}','1');
INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,state,rounds_completed,
    tokens_used,max_turns,artifact_paths,created_at,updated_at,elapsed_ms)
  VALUES('g','s','goal','h','original','work','paused',3,97,5,'{}',1,2,1234);
INSERT INTO mode_gate_results(id,run_id,stage_id,gate_index,action,passed,evidence,tool_call_id,created_at)
  VALUES(7,'g','work',0,'require',1,'legacy evidence','tool',2);
INSERT INTO plan_approvals(request_id,session_id,turn_id,tool_call_id,kind,plan_json,status,
    action,target_permission_mode,feedback,created_at,updated_at,resolved_at,version,execution_id,execution_state)
  VALUES('p1','s','t','call1','plan','{ "a": 1 }','changes_requested','request_changes','ask','exact feedback',1,2,2,6,NULL,NULL),
        ('p2','s','t','call2','goal','{ "b": 2 }','approved','approve','accept-edits',NULL,1,2,2,9,'exec','completed');
"#;

    fn official_v38(path: &Path) -> Connection {
        let conn = v36_base(path);
        conn.execute_batch(COMMON_DATA).unwrap();
        conn.execute_batch(SESSION_GOAL_SCHEMA).unwrap();
        conn.execute_batch(
            "INSERT INTO session_goal_state(session_id,objective,acceptance,acceptance_revision,status,
                revision,max_turns,turns_used,tokens_used,elapsed_ms,next_due_at,last_run_id,
                run_base_turns,run_base_tokens,run_base_elapsed_ms,last_note,created_at,updated_at)
             VALUES('s','original goal','exact criteria',4,'active',9,7,4,100,1300,173,'g',3,97,1234,'note',1,2);
             CREATE TABLE session_goals(id TEXT PRIMARY KEY, payload BLOB NOT NULL);
             CREATE TABLE goal_turns(id TEXT PRIMARY KEY, payload BLOB NOT NULL);
             CREATE TABLE turn_execution(id TEXT PRIMARY KEY, payload BLOB NOT NULL);
             INSERT INTO session_goals VALUES('archived-goal',X'00FE');
             INSERT INTO goal_turns VALUES('archived-goal-turn',X'01FE');
             INSERT INTO turn_execution VALUES('archived-execution',X'02FE');
             PRAGMA user_version=38;",
        )
        .unwrap();
        conn
    }

    fn composed_v38(path: &Path) -> Connection {
        let conn = v36_base(path);
        let tx = conn.unchecked_transaction().unwrap();
        mode_composition_migration::initialize(&tx).unwrap();
        mode_handoff_migration::initialize(&tx).unwrap();
        tx.execute_batch(COMMON_DATA).unwrap();
        tx.execute_batch(
            "UPDATE mode_runs SET parked_goal=1 WHERE id='g';
             INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,state,wait_reason,
                artifact_paths,created_at,updated_at,pause_after_turn)
             VALUES('p','s','plan','h','plan input','draft','waiting','approval','{}',2,3,1);
             INSERT INTO mode_workflows(run_id,request,start_required,start_artifact_id,start_artifact_revision)
               VALUES('g','frozen goal',0,NULL,NULL), ('p','frozen plan',1,'plan',3);
             INSERT INTO mode_workflow_artifacts(run_id,artifact_id,revision,stage_id,turn_id,content,
                decision,created_at,rejection_feedback,revision_stage_id)
               VALUES('p','plan',2,'draft','t2','rejected bytes','rejected',2,'revise','draft'),
                     ('p','plan',3,'draft','t3','approved bytes','approved',3,NULL,NULL),
                     ('p','plan',4,'draft','t4','pending bytes','pending',4,NULL,NULL);
             INSERT INTO mode_workflow_turns VALUES('p','t3');
             INSERT INTO mode_workflow_handoffs VALUES('g','t',3,'saved handoff');
             INSERT INTO mode_gate_results(id,run_id,stage_id,gate_index,action,passed,evidence,created_at)
               VALUES(8,'p','draft',0,'approve',1,'plan revision 3',3),
                     (9,'p','draft',1,'check',0,'incomplete',4);
             PRAGMA user_version=38;",
        )
        .unwrap();
        tx.commit().unwrap();
        conn
    }

    fn version(conn: &Connection) -> i64 {
        conn.pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap()
    }

    fn rows(conn: &Connection, sql: &str) -> Vec<Vec<Value>> {
        let mut stmt = conn.prepare(sql).unwrap();
        let columns = stmt.column_count();
        stmt.query_map([], |row| (0..columns).map(|i| row.get(i)).collect())
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    fn assert_same_rows(expected: &Connection, actual: &Connection, queries: &[&str]) {
        for &query in queries {
            assert_eq!(rows(actual, query), rows(expected, query), "{query}");
        }
    }

    fn assert_v39(conn: &Connection) {
        assert_eq!(version(conn), SCHEMA_VERSION);
        assert!(rows(conn, "PRAGMA foreign_key_check").is_empty());
        assert!(rows(
            conn,
            "SELECT resume_at_ms, resume_note FROM mode_workflows LIMIT 0"
        )
        .is_empty());
        assert_eq!(
            rows(conn, "SELECT partial FROM pragma_index_list('mode_workflows') WHERE name='idx_mode_workflows_due'"),
            vec![vec![Value::Integer(1)]]
        );
    }

    #[test]
    fn fresh_v39_has_both_schemas_and_bounded_resume_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let conn = db.conn();
        assert_v39(conn);
        assert!(!migration_backup_path(&path, 0).exists());
        assert!(rows(conn, "SELECT * FROM session_goal_state").is_empty());
        conn.execute_batch(COMMON_DATA).unwrap();
        conn.execute(
            "INSERT INTO mode_workflows(run_id,request) VALUES('g','goal')",
            [],
        )
        .unwrap();
        assert_eq!(
            rows(conn, "SELECT resume_note FROM mode_workflows"),
            vec![vec![Value::Null]]
        );
        let due = "SELECT run_id FROM mode_workflows WHERE resume_at_ms <= 10 ORDER BY resume_at_ms, run_id";
        assert!(rows(conn, due).is_empty());
        for invalid in ["-1", "0.5", "'not a time'"] {
            assert!(conn
                .execute(
                    &format!("UPDATE mode_workflows SET resume_at_ms={invalid}"),
                    []
                )
                .is_err());
        }
        for (resume_at, is_due) in [(0, true), (10, true), (11, false)] {
            conn.execute("UPDATE mode_workflows SET resume_at_ms=?1", [resume_at])
                .unwrap();
            assert_eq!(rows(conn, due).is_empty(), !is_due);
        }
        let note = "é".repeat(2000);
        conn.execute("UPDATE mode_workflows SET resume_note=?1", [&note])
            .unwrap();
        assert!(conn
            .execute(
                "UPDATE mode_workflows SET resume_note=?1",
                ["x".repeat(2001)],
            )
            .is_err());
        assert_eq!(
            rows(conn, "SELECT resume_note FROM mode_workflows"),
            vec![vec![Value::Text(note)]]
        );
    }

    #[test]
    fn reconciles_official_and_preview_layouts_without_reinterpreting_ptc() {
        for (source, official) in [(39, true), (40, true)]
            .into_iter()
            .chain((39..=44).map(|v| (v, false)))
        {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("pi.sqlite");
            let old = if official {
                let conn = official_v38(&path);
                conn.execute_batch(super::super::context_strategy_migration::SCHEMA)
                    .unwrap();
                conn.execute_batch(
                    "INSERT INTO context_strategy_cache VALUES('s','plugin','strategy',1,'rev','{}');",
                )
                .unwrap();
                conn
            } else {
                let conn = v36_base(&path);
                let tx = conn.unchecked_transaction().unwrap();
                initialize(&tx).unwrap();
                if source >= 42 {
                    super::super::mode_stage_usage_migration::initialize(&tx).unwrap();
                }
                if source >= 43 {
                    super::super::mode_nested_migration::initialize(&tx).unwrap();
                }
                if source == 44 {
                    tx.execute_batch(super::super::context_strategy_migration::SCHEMA)
                        .unwrap();
                }
                if source <= 40 {
                    tx.execute_batch(
                        "ALTER TABLE mode_workflows DROP COLUMN logical_rounds;
                         ALTER TABLE mode_workflows DROP COLUMN acceptance;
                         ALTER TABLE mode_workflows DROP COLUMN acceptance_init_turn_id;",
                    )
                    .unwrap();
                }
                tx.commit().unwrap();
                conn.execute_batch(COMMON_DATA).unwrap();
                conn.execute_batch(
                    "INSERT INTO mode_workflows(run_id,request) VALUES('g','saved');",
                )
                .unwrap();
                conn
            };
            old.execute_batch(
                r#"INSERT INTO sessions(id,title,mode,created_at,updated_at)
                     VALUES('input','','ptc',1,2);
                   INSERT INTO scheduled_tasks(id,title,prompt,config_json,created_at,updated_at)
                     VALUES('task','test','test','{"mode":"ptc"}',1,2);"#,
            )
            .unwrap();
            old.pragma_update(None, "user_version", source).unwrap();
            drop(old);
            for _ in 0..2 {
                let db = Database::open(&path).unwrap();
                let conn = db.conn();
                assert_v39(conn);
                let builtin = official && source == 40;
                assert_eq!(
                    rows(conn, "SELECT mode FROM sessions WHERE id='input'"),
                    vec![vec![Value::Text(
                        if builtin { "ptc" } else { "plan" }.into()
                    )]]
                );
                assert_eq!(
                    crate::scheduled::get_task(&db, "task")
                        .unwrap()
                        .unwrap()
                        .mode,
                    if builtin { "ptc" } else { "agent" }
                );
                let cache = "SELECT name FROM sqlite_master WHERE name IN
                    ('context_strategy_cache','context_cache_delete','context_cache_edit')";
                assert_eq!(rows(conn, cache).len(), 3);
                for other in 36..SCHEMA_VERSION {
                    if other != source {
                        assert!(!migration_backup_path(&path, other).exists());
                    }
                }
                let backup = Connection::open(migration_backup_path(&path, source)).unwrap();
                assert_eq!(version(&backup), source);
                assert_same_rows(
                    &backup,
                    conn,
                    &["SELECT id, input, tokens_used FROM mode_runs"],
                );
                if official {
                    assert_same_rows(
                        &backup,
                        conn,
                        &[
                            "SELECT * FROM context_strategy_cache",
                            "SELECT * FROM session_goal_state",
                        ],
                    );
                } else {
                    assert_same_rows(
                        &backup,
                        conn,
                        &["SELECT run_id, request FROM mode_workflows"],
                    );
                }
            }
        }
    }

    #[test]
    fn upgrades_v40_without_reinterpreting_existing_workflow_rounds() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch(COMMON_DATA).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO mode_workflows(run_id,request) VALUES('g','goal');
             UPDATE mode_runs SET rounds_completed=3 WHERE id='g';
             ALTER TABLE mode_workflows DROP COLUMN logical_rounds;
             PRAGMA user_version=40;",
            )
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        assert!(migration_backup_path(&path, 40).is_file());
        assert_eq!(rows(db.conn(),
            "SELECT r.rounds_completed,w.logical_rounds FROM mode_runs r JOIN mode_workflows w ON r.id=w.run_id WHERE r.id='g'"),
            vec![vec![Value::Integer(3), Value::Integer(0)]]);
    }

    #[test]
    fn upgrades_official_v38_preserving_goal_state_legacy_history_and_approvals() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let old = official_v38(&path);
        assert!(old.prepare("SELECT * FROM mode_workflows").is_err());
        assert!(old.prepare("SELECT parked_goal FROM mode_runs").is_err());
        drop(old);

        let db = Database::open(&path).unwrap();
        let conn = db.conn();
        let backup = Connection::open(migration_backup_path(&path, 38)).unwrap();
        assert_v39(conn);
        assert_eq!(version(&backup), 38);
        assert!(backup.prepare("SELECT * FROM mode_workflows").is_err());
        assert!(backup.prepare("SELECT parked_goal FROM mode_runs").is_err());
        assert_same_rows(
            &backup,
            conn,
            &[
                "SELECT * FROM session_goal_state",
                "SELECT * FROM session_goals",
                "SELECT * FROM goal_turns",
                "SELECT * FROM turn_execution",
                "SELECT * FROM plan_approvals ORDER BY request_id",
                "SELECT * FROM mode_gate_results",
                "SELECT * FROM mode_snapshots",
                "SELECT * FROM turns",
            ],
        );
        assert!(rows(conn, "SELECT * FROM mode_workflows").is_empty());
        assert_eq!(
            rows(conn, "SELECT parked_goal,pause_after_turn FROM mode_runs"),
            vec![vec![Value::Integer(0), Value::Integer(0)]]
        );
    }

    #[test]
    fn upgrades_composed_v38_preserving_both_slots_and_exact_artifact_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let old = composed_v38(&path);
        assert!(old.prepare("SELECT * FROM session_goal_state").is_err());
        assert!(old
            .prepare("SELECT resume_at_ms FROM mode_workflows")
            .is_err());
        assert!(old
            .prepare("SELECT resume_note FROM mode_workflows")
            .is_err());
        drop(old);

        let db = Database::open(&path).unwrap();
        let conn = db.conn();
        let backup = Connection::open(migration_backup_path(&path, 38)).unwrap();
        assert_v39(conn);
        assert_eq!(version(&backup), 38);
        assert!(backup.prepare("SELECT * FROM session_goal_state").is_err());
        assert!(backup
            .prepare("SELECT resume_at_ms FROM mode_workflows")
            .is_err());
        assert!(backup
            .prepare("SELECT resume_note FROM mode_workflows")
            .is_err());
        assert_same_rows(
            &backup,
            conn,
            &[
                "SELECT id,session_id,mode_id,snapshot_hash,input,stage_id,state,wait_reason,
                        last_error,revision,active_turn_id,active_origin,stage_entered,
                        advanced_in_turn,pending_gate,retry_counts,rounds_completed,tokens_used,
                        max_turns,max_tokens,artifact_paths,settled_turns,created_at,updated_at,
                        finished_at,elapsed_ms,active_since_ms,completion_report_json,parked_goal,
                        pause_after_turn FROM mode_runs ORDER BY id",
                "SELECT * FROM mode_gate_results ORDER BY id",
                "SELECT * FROM mode_workflow_artifacts ORDER BY revision",
                "SELECT * FROM mode_workflow_turns",
                "SELECT * FROM mode_workflow_handoffs",
                "SELECT * FROM plan_approvals ORDER BY request_id",
                "SELECT run_id,request,start_required,start_artifact_id,start_artifact_revision
             FROM mode_workflows ORDER BY run_id",
            ],
        );
        assert!(rows(conn, "SELECT * FROM session_goal_state").is_empty());
        assert!(rows(
            conn,
            "SELECT run_id FROM mode_workflows WHERE resume_at_ms IS NOT NULL OR resume_note IS NOT NULL"
        )
        .is_empty());
    }

    #[test]
    fn late_failure_rolls_back_reconciliation_and_keeps_the_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let conn = official_v38(&path);
        // Collide at the last schema change, after workflow creation, gate
        // replacement, the two-slot upgrade and the resume columns.
        conn.execute_batch(
            "CREATE TABLE idx_mode_workflows_due(unused INTEGER);
             INSERT INTO plan_approvals(request_id,session_id,turn_id,tool_call_id,kind,plan_json,
                 status,created_at,updated_at,expires_at,version)
             VALUES('p3','s','t','call3','goal','pending bytes','pending',2,2,99,11);",
        )
        .unwrap();
        let before = rows(&conn, "SELECT * FROM plan_approvals ORDER BY request_id");
        assert!(migrate(&conn, &path, 38).is_err());
        assert_eq!(version(&conn), 38);
        assert!(conn.prepare("SELECT * FROM mode_workflows").is_err());
        assert!(conn.prepare("SELECT parked_goal FROM mode_runs").is_err());
        let backup = Connection::open(migration_backup_path(&path, 38)).unwrap();
        assert_eq!(version(&backup), 38);
        assert_same_rows(
            &backup,
            &conn,
            &[
                "SELECT sql FROM sqlite_master WHERE name='mode_gate_results'",
                "SELECT * FROM mode_gate_results",
                "SELECT * FROM session_goal_state",
                "SELECT * FROM plan_approvals ORDER BY request_id",
            ],
        );
        drop(backup);

        conn.execute_batch("DROP TABLE idx_mode_workflows_due;")
            .unwrap();
        // Test migration apart from existing boot recovery (which intentionally
        // interrupts pending legacy approvals on public Database::open).
        migrate(&conn, &path, 38).unwrap();
        assert_v39(&conn);
        assert_eq!(
            rows(&conn, "SELECT * FROM plan_approvals ORDER BY request_id"),
            before
        );
    }
}
