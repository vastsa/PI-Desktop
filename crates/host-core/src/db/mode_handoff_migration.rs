//! Schema 38: one foreground slot and one explicitly parked Goal slot.
use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('mode_runs') WHERE name='parked_goal')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        tx.execute_batch("ALTER TABLE mode_runs ADD COLUMN parked_goal INTEGER NOT NULL DEFAULT 0
            CHECK (parked_goal=0 OR (parked_goal=1 AND mode_id='goal' AND state='paused' AND active_turn_id IS NULL));
            ALTER TABLE mode_runs ADD COLUMN pause_after_turn INTEGER NOT NULL DEFAULT 0 CHECK(pause_after_turn IN (0,1));")?;
    }
    tx.execute_batch("DROP INDEX IF EXISTS idx_mode_runs_one_open;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mode_runs_open_slot ON mode_runs(session_id, parked_goal)
        WHERE state IN ('running','waiting','paused','budget_exhausted');")?;
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 37)?;
    let tx = conn.unchecked_transaction()?;
    initialize(&tx).with_context(|| {
        format!(
            "upgrade schema v37 to v38; backup {} remains",
            backup.display()
        )
    })?;
    tx.pragma_update(None, "user_version", 38)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::{migration_backup_path, Database};
    use rusqlite::Connection;

    #[test]
    fn backs_up_populated_v37_before_allocating_the_second_slot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch("DROP INDEX idx_mode_runs_open_slot;
            ALTER TABLE mode_runs DROP COLUMN parked_goal;
            ALTER TABLE mode_runs DROP COLUMN pause_after_turn;
            CREATE UNIQUE INDEX idx_mode_runs_one_open ON mode_runs(session_id) WHERE state IN ('running','paused','waiting','budget_exhausted');
            INSERT INTO sessions(id,mode,created_at,updated_at) VALUES('s','plan',1,2);
            INSERT INTO mode_snapshots(hash,json,created_at) VALUES('h','{}','1');
            INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,state,wait_reason,rounds_completed,tokens_used,max_turns,artifact_paths,created_at,updated_at)
              VALUES('p','s','plan','h','original','work','waiting','approval',3,97,5,'{}',1,2);
            INSERT INTO mode_workflows(run_id,request,start_required,start_artifact_id,start_artifact_revision) VALUES('p','request',1,'plan',3);
            PRAGMA user_version=37;").unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        let backup = Connection::open(migration_backup_path(&path, 37)).unwrap();
        for (conn, version) in [(db.conn(), 38), (&backup, 37)] {
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                version
            );
            assert!(conn.query_row("SELECT rounds_completed=3 AND tokens_used=97 AND max_turns=5 AND start_required=1 AND start_artifact_revision=3 FROM mode_runs JOIN mode_workflows ON run_id=id WHERE id='p'",[],|r|r.get::<_,bool>(0)).unwrap());
        }
        assert!(backup.prepare("SELECT parked_goal FROM mode_runs").is_err());
        assert!(db
            .conn()
            .query_row(
                "SELECT parked_goal=0 AND pause_after_turn=0 FROM mode_runs WHERE id='p'",
                [],
                |r| r.get::<_, bool>(0)
            )
            .unwrap());
    }
}
