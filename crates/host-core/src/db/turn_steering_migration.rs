//! Schema 41: `turn_queue.steer_attempted` distinguishes a promoted row handed
//! to steering delivery from a promoted row that only ever waited for its turn
//! boundary. NULL marks rows restored from older schemas, whose promotion
//! history must keep the conservative recovery rule.

use super::{create_migration_backup, Connection, Context, Path, Result};

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 40)?;
    let tx = conn.unchecked_transaction()?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turn_queue') WHERE name = 'steer_attempted')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        tx.execute_batch("ALTER TABLE turn_queue ADD COLUMN steer_attempted INTEGER;")?;
    }
    tx.pragma_update(None, "user_version", 41i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v40 to v41 turn steering migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};
    use rusqlite::Connection;

    fn version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn v40_upgrade_adds_steering_attempt_without_guessing_legacy_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "ALTER TABLE turn_queue DROP COLUMN steer_attempted;
                 INSERT INTO sessions(id, title, mode, created_at, updated_at)
                   VALUES ('s', 'legacy', 'agent', 1, 2);
                 INSERT INTO turn_queue(id, session_id, principal, input_hash, content,
                   permission_mode, position, created_at, priority, user_message_id)
                   VALUES ('legacy', 's', 'desktop', 'h1', 'promoted earlier', 'ask', 1, 2, 1, 'legacy');
                 PRAGMA user_version = 40;",
            )
            .unwrap();
        drop(db);

        let upgraded = Database::open(&path).unwrap();
        assert_eq!(version(upgraded.conn()), SCHEMA_VERSION);
        let attempt: Option<i64> = upgraded
            .conn()
            .query_row(
                "SELECT steer_attempted FROM turn_queue WHERE id = 'legacy'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(attempt, None);
        let backup = Connection::open(migration_backup_path(&path, 40)).unwrap();
        assert_eq!(version(&backup), 40);
    }

    #[test]
    fn a_fresh_database_carries_the_steering_attempt_column() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let exists: bool = db
            .conn()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turn_queue') WHERE name = 'steer_attempted')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(exists);
    }
}
