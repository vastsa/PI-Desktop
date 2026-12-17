//! Schema 43 retains legacy parked runs and adds identity-based nesting.
use rusqlite::Transaction;

use super::{create_migration_backup, Connection, Context, Path, Result, SCHEMA_VERSION};

// Shared with claim admission and foreground ordering. The old parked Goal
// slot remains readable and never confers explicit nested-run authority.
pub(crate) const MODE_RUN_SLOT: &str = "CASE nested_kind WHEN 'single' THEN 3
    WHEN 'staged' THEN 2 WHEN 'legacy' THEN 2 ELSE 1 - parked_goal END";

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    for (table, column, ddl) in [
        ("mode_runs", "parent_run_id", "ALTER TABLE mode_runs ADD COLUMN parent_run_id TEXT"),
        ("mode_runs", "nested_kind", "ALTER TABLE mode_runs ADD COLUMN nested_kind TEXT
         CHECK (nested_kind IS NULL OR (nested_kind IN ('staged', 'single', 'legacy') AND parent_run_id IS NOT NULL))"),
        ("mode_runs", "resume_parent", "ALTER TABLE mode_runs ADD COLUMN resume_parent INTEGER NOT NULL DEFAULT 0
         CHECK (resume_parent=0 OR (resume_parent=1 AND nested_kind IS NOT NULL AND nested_kind IN ('staged','single')))"),
        ("turn_queue", "queued_mode_id", "ALTER TABLE turn_queue ADD COLUMN queued_mode_id TEXT"),
        ("mode_runs", "independent_input", "ALTER TABLE mode_runs ADD COLUMN independent_input INTEGER NOT NULL DEFAULT 0 CHECK (independent_input IN (0,1))"),
        ("turn_queue", "queued_staged", "ALTER TABLE turn_queue ADD COLUMN queued_staged INTEGER"),
    ] {
        let present: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
            [table, column],
            |row| row.get(0),
        )?;
        if !present {
            tx.execute_batch(ddl)?;
        }
    }
    let old_slot: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_index_info('idx_mode_runs_open_slot') WHERE name='parked_goal')",
        [], |row| row.get(0),
    )?;
    if old_slot {
        tx.execute_batch("DROP INDEX idx_mode_runs_open_slot;")?;
    }
    tx.execute_batch(&format!(
        "UPDATE mode_runs AS plan SET nested_kind='legacy', parent_run_id=(
           SELECT goal.id FROM mode_runs goal WHERE goal.session_id=plan.session_id AND goal.parked_goal=1
         ) WHERE plan.mode_id='plan' AND plan.parked_goal=0 AND plan.nested_kind IS NULL
           AND plan.state IN ('running','waiting','paused','budget_exhausted')
           AND EXISTS (SELECT 1 FROM mode_runs goal WHERE goal.session_id=plan.session_id AND goal.parked_goal=1);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_mode_runs_open_slot ON mode_runs(session_id, {MODE_RUN_SLOT})
         WHERE state IN ('running','waiting','paused','budget_exhausted');
         CREATE INDEX IF NOT EXISTS idx_mode_runs_parent ON mode_runs(parent_run_id) WHERE parent_run_id IS NOT NULL;"
    ))?;
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 42)?;
    (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        initialize(&tx)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        Ok(())
    })()
    .with_context(|| {
        format!(
            "upgrade schema v42 to v43; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{migration_backup_path, Database};

    #[test]
    fn v42_preserves_parked_pair_and_unbound_queue_with_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch(
            "DROP INDEX idx_mode_runs_open_slot;
             DROP INDEX idx_mode_runs_parent;
             ALTER TABLE mode_runs DROP COLUMN resume_parent;
             ALTER TABLE mode_runs DROP COLUMN nested_kind;
             ALTER TABLE mode_runs DROP COLUMN independent_input;
             ALTER TABLE mode_runs DROP COLUMN parent_run_id;
             ALTER TABLE turn_queue DROP COLUMN queued_mode_id;
             ALTER TABLE turn_queue DROP COLUMN queued_staged;
             CREATE UNIQUE INDEX idx_mode_runs_open_slot ON mode_runs(session_id, parked_goal)
             WHERE state IN ('running','waiting','paused','budget_exhausted');
             PRAGMA user_version=42;
             INSERT INTO sessions(id,mode,created_at,updated_at) VALUES('s','agent',1,2);
             INSERT INTO mode_snapshots(hash,json,created_at) VALUES('h','{}',1);
             INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,state,
               parked_goal,tokens_used,artifact_paths,created_at,updated_at)
             VALUES ('g','s','goal','h','objective','work','paused',1,32,'{}',1,2),
                    ('p','s','plan','h','request','draft','running',0,17,'{}',1,2);
             INSERT INTO turn_queue(id,session_id,principal,input_hash,content,permission_mode,position,created_at)
             VALUES('q','s','local','hash','queued','default',1,2);"
        ).unwrap();
        drop(db);

        let db = Database::open(&path).unwrap();
        let backup = Connection::open(migration_backup_path(&path, 42)).unwrap();
        for (conn, version) in [(db.conn(), 43), (&backup, 42)] {
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                version
            );
            assert_eq!(
                conn.query_row("SELECT SUM(tokens_used) FROM mode_runs", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                49
            );
        }
        assert!(backup
            .prepare("SELECT queued_mode_id FROM turn_queue")
            .is_err());
        assert!(db.conn().query_row("SELECT parent_run_id='g' AND nested_kind='legacy' AND resume_parent=0 FROM mode_runs WHERE id='p'", [], |row| row.get::<_, bool>(0)).unwrap());
        assert!(db.conn().query_row("SELECT content='queued' AND queued_mode_id IS NULL AND queued_staged IS NULL FROM turn_queue WHERE id='q'", [], |row| row.get::<_, bool>(0)).unwrap());
    }
}
