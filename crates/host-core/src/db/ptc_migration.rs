use super::{create_migration_backup, Connection, Context, Path, Result};

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 38)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE sessions SET mode_snapshot_hash = run.snapshot_hash FROM mode_runs AS run
         WHERE sessions.mode = 'ptc' AND sessions.id = run.session_id AND run.mode_id = 'ptc'
           AND run.state IN ('running', 'waiting', 'paused', 'budget_exhausted')
           AND sessions.mode_snapshot_hash IS NULL",
        [],
    )?;
    tx.execute(
        "UPDATE sessions SET mode = 'plan', mode_snapshot_hash = NULL
         WHERE mode = 'ptc' AND NOT EXISTS (
           SELECT 1 FROM mode_snapshots WHERE hash = sessions.mode_snapshot_hash
             AND json_extract(CASE WHEN json_valid(json) THEN json END, '$.id') = 'ptc'
         )",
        [],
    )?;
    tx.pragma_update(None, "user_version", 39)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v38 to v39 PTC migration; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use crate::db::{Connection, Database};

    #[test]
    fn failed_ptc_update_preserves_original_rows_and_schema() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO sessions(id,title,mode,created_at,updated_at) VALUES ('s','','ptc',1,1);
                 CREATE TRIGGER refuse_update BEFORE UPDATE OF mode ON sessions
                 BEGIN SELECT RAISE(ABORT, 'locked mode'); END;
                 PRAGMA user_version=38;",
            )
            .unwrap();
        drop(db);
        assert!(Database::open(&path)
            .err()
            .unwrap()
            .to_string()
            .contains("locked mode"));
        let conn = Connection::open(&path).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        let mode: String = conn
            .query_row("SELECT mode FROM sessions WHERE id='s'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, 38);
        assert_eq!(mode, "ptc");
    }
}
