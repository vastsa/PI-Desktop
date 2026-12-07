//! Schema 37 separates frozen request, workflow decisions and round handoffs
//! from the legacy run row. Existing mode and Plan data retain their meaning.

use rusqlite::Transaction;

use super::{create_migration_backup, Connection, Context, Path, Result};

const WORKFLOW_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS mode_workflows (
  run_id         TEXT PRIMARY KEY REFERENCES mode_runs(id) ON DELETE CASCADE,
  request        TEXT NOT NULL CHECK (length(CAST(request AS BLOB)) <= 100000),
  start_required INTEGER NOT NULL DEFAULT 0 CHECK (start_required IN (0, 1)),
  start_artifact_id TEXT,
  start_artifact_revision INTEGER,
  CHECK ((start_artifact_id IS NULL AND start_artifact_revision IS NULL) OR
         (start_required = 1 AND start_artifact_id IS NOT NULL AND
          start_artifact_revision IS NOT NULL AND start_artifact_revision > 0))
);
CREATE TABLE IF NOT EXISTS mode_workflow_artifacts (
  run_id      TEXT NOT NULL REFERENCES mode_workflows(run_id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL,
  revision    INTEGER NOT NULL CHECK (revision > 0),
  stage_id    TEXT NOT NULL,
  turn_id     TEXT NOT NULL,
  content     TEXT NOT NULL CHECK (length(CAST(content AS BLOB)) <= 262144),
  decision    TEXT NOT NULL CHECK (decision IN ('submitted', 'pending', 'approved', 'rejected', 'expired')),
  created_at  INTEGER NOT NULL,
  rejection_feedback TEXT CHECK (rejection_feedback IS NULL OR
    (decision = 'rejected' AND length(CAST(rejection_feedback AS BLOB)) BETWEEN 1 AND 4096)),
  revision_stage_id TEXT CHECK (revision_stage_id IS NULL OR decision = 'rejected'),
  PRIMARY KEY (run_id, artifact_id, revision),
  UNIQUE (run_id, artifact_id, turn_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mode_workflow_pending_approval
  ON mode_workflow_artifacts(run_id) WHERE decision = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_mode_workflow_revision_stage
  ON mode_workflow_artifacts(run_id) WHERE revision_stage_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS mode_workflow_turns (
  run_id  TEXT NOT NULL REFERENCES mode_workflows(run_id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  PRIMARY KEY (run_id, turn_id)
);
CREATE INDEX IF NOT EXISTS idx_mode_workflow_turn_id ON mode_workflow_turns(turn_id);
CREATE TABLE IF NOT EXISTS mode_workflow_handoffs (
  run_id           TEXT NOT NULL REFERENCES mode_workflows(run_id) ON DELETE CASCADE,
  turn_id          TEXT NOT NULL,
  round            INTEGER NOT NULL CHECK (round > 0),
  content          TEXT NOT NULL CHECK (length(CAST(content AS BLOB)) BETWEEN 1 AND 8192),
  PRIMARY KEY (run_id, turn_id)
);
"#;

fn upgrade_gate_actions(tx: &Transaction<'_>) -> Result<()> {
    // No table references gate rows. Swap only this child table with foreign
    // keys on; the immutable run/snapshot rows are not rebuilt.
    let schema: String = tx.query_row(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='mode_gate_results'",
        [],
        |row| row.get(0),
    )?;
    if !schema.contains("'approve'") || !schema.contains("'check'") {
        tx.execute_batch(
            r#"
CREATE TABLE mode_gate_results_v37 (
  id           INTEGER PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES mode_runs(id) ON DELETE CASCADE,
  stage_id     TEXT NOT NULL,
  gate_index   INTEGER NOT NULL CHECK (gate_index >= 0),
  action       TEXT NOT NULL CHECK (action IN ('require', 'run', 'ask', 'approve', 'check')),
  passed       INTEGER CHECK (passed IN (0, 1)),
  evidence     TEXT CHECK (evidence IS NULL OR length(evidence) <= 8192),
  tool_call_id TEXT,
  created_at   INTEGER NOT NULL
);
INSERT INTO mode_gate_results_v37
  (id, run_id, stage_id, gate_index, action, passed, evidence, tool_call_id, created_at)
  SELECT id, run_id, stage_id, gate_index, action, passed, evidence, tool_call_id, created_at
  FROM mode_gate_results;
DROP TABLE mode_gate_results;
ALTER TABLE mode_gate_results_v37 RENAME TO mode_gate_results;
"#,
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_mode_gate_results_run ON mode_gate_results(run_id, id);",
    )?;
    Ok(())
}

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(WORKFLOW_SCHEMA)?;
    upgrade_gate_actions(tx)
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 36)?;
    (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        initialize(&tx)?;
        tx.pragma_update(None, "user_version", 37)?;
        tx.commit()?;
        Ok(())
    })()
    .with_context(|| {
        format!(
            "upgrade schema v36 to v37; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use crate::db::{migration_backup_path, Database, MODE_RUNS_SCHEMA, SCHEMA_VERSION};
    use rusqlite::Connection;

    const INSERT_LEGACY: &str = r#"
INSERT INTO sessions(id, title, mode, created_at, updated_at) VALUES ('session', 'Legacy', 'goal', 1, 2);
INSERT INTO mode_snapshots(hash, json, created_at) VALUES ('legacy-hash', '{}', '1');
INSERT INTO mode_runs(id, session_id, mode_id, snapshot_hash, input, stage_id, state,
    rounds_completed, artifact_paths, created_at, updated_at)
  VALUES ('run', 'session', 'goal', 'legacy-hash', 'unchanged', 'work', 'paused', 2, '{}', 1, 2);
INSERT INTO mode_gate_results(id, run_id, stage_id, gate_index, action, passed, evidence, tool_call_id, created_at)
  VALUES (7, 'run', 'work', 0, 'require', 1, 'legacy evidence', 'tool', 2);
"#;

    fn version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    fn gate_actions(conn: &Connection) -> Vec<(i64, String, Option<String>)> {
        conn.prepare("SELECT id, action, evidence FROM mode_gate_results ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    #[test]
    fn upgrades_a_populated_v36_without_rewriting_legacy_runs_or_gates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "DROP TABLE mode_workflow_handoffs; DROP TABLE mode_workflow_artifacts; DROP TABLE mode_workflow_turns;
             DROP TABLE mode_workflows; DROP TABLE mode_gate_results;",
            )
            .unwrap();
        db.conn().execute_batch(MODE_RUNS_SCHEMA).unwrap();
        db.conn().execute_batch(INSERT_LEGACY).unwrap();
        db.conn().pragma_update(None, "user_version", 36).unwrap();
        let gates = gate_actions(db.conn());
        drop(db);

        let upgraded = Database::open(&path).unwrap();
        assert_eq!(version(upgraded.conn()), SCHEMA_VERSION);
        assert_eq!(gate_actions(upgraded.conn()), gates);
        let result: (String, String, i64, String) = upgraded.conn().query_row(
            "SELECT state, input, rounds_completed, snapshot_hash FROM mode_runs WHERE id='run'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).unwrap();
        assert_eq!(
            result,
            ("paused".into(), "unchanged".into(), 2, "legacy-hash".into())
        );
        upgraded.conn().execute(
            "INSERT INTO mode_gate_results(run_id, stage_id, gate_index, action, passed, created_at)
               VALUES ('run','work',1,'check',1,3)", [],
        ).unwrap();
        let backup = Connection::open(migration_backup_path(&path, 36)).unwrap();
        assert_eq!(version(&backup), 36);
        assert_eq!(gate_actions(&backup), gates);
    }

    #[test]
    fn new_workflow_rows_are_owned_and_cascade_with_the_run() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let conn = db.conn();
        conn.execute_batch(INSERT_LEGACY).unwrap();
        assert!(conn
            .execute(
                "INSERT INTO mode_workflows(run_id, request) VALUES ('missing','invalid')",
                []
            )
            .is_err());
        conn.execute_batch(
            "INSERT INTO mode_workflows(run_id, request) VALUES ('run','original');
             INSERT INTO mode_workflow_artifacts(run_id, artifact_id, revision, stage_id, turn_id, content, decision, created_at)
               VALUES ('run','plan',1,'draft','turn','first plan','pending',1);
             INSERT INTO mode_workflow_handoffs(run_id, turn_id, round, content) VALUES ('run','turn',1,'handoff');",
        ).unwrap();
        assert!(conn.execute(
            "INSERT INTO mode_workflow_artifacts(run_id, artifact_id, revision, stage_id, turn_id, content, decision, created_at)
               VALUES ('run','plan',2,'draft','next','second plan','pending',2)", [],
        ).is_err());
        conn.execute("DELETE FROM mode_runs WHERE id='run'", [])
            .unwrap();
        for table in [
            "mode_workflows",
            "mode_workflow_artifacts",
            "mode_workflow_handoffs",
            "mode_workflow_turns",
            "mode_gate_results",
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "{table}");
        }
    }
}
