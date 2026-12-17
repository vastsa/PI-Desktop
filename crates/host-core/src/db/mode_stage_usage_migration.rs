//! Schema 42 adds stage-local accounting and durable in-flight gate verdicts.

use super::{create_migration_backup, Connection, Context, Path, Result, SCHEMA_VERSION};
use rusqlite::Transaction;

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    for (table, column, ddl) in [
        (
            "mode_runs",
            "stage_accounting_json",
            "ALTER TABLE mode_runs ADD COLUMN stage_accounting_json TEXT",
        ),
        (
            "mode_workflows",
            "gate_results_json",
            "ALTER TABLE mode_workflows ADD COLUMN gate_results_json TEXT",
        ),
    ] {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
            [table, column],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute_batch(ddl)?;
        }
    }
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 41)?;
    (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        initialize(&tx)?;
        super::mode_nested_migration::initialize(&tx)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        Ok(())
    })()
    .with_context(|| {
        format!(
            "upgrade schema v41 to v{SCHEMA_VERSION}; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{migration_backup_path, Database};

    #[test]
    fn upgrades_v41_without_inventing_usage_or_gate_results_for_existing_runs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "ALTER TABLE mode_runs DROP COLUMN stage_accounting_json;
                 ALTER TABLE mode_workflows DROP COLUMN gate_results_json;
                 PRAGMA user_version=41;
                 INSERT INTO sessions(id,mode,created_at,updated_at) VALUES('s','agent',1,2);
                 INSERT INTO mode_snapshots(hash,json,created_at) VALUES('h','{}','1');
                 INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,state,
                     rounds_completed,tokens_used,artifact_paths,created_at,updated_at)
                   VALUES('r','s','agent','h','objective','work','paused',3,100,'{}',1,2);
                 INSERT INTO mode_workflows(run_id,request,logical_rounds)
                   VALUES('r','original request',1);",
            )
            .unwrap();
        drop(db);

        let upgraded = Database::open(&path).unwrap();
        let read_version = |conn: &Connection| {
            conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(read_version(upgraded.conn()), SCHEMA_VERSION);
        let backup = Connection::open(migration_backup_path(&path, 41)).unwrap();
        assert_eq!(read_version(&backup), 41);
        assert!(backup
            .prepare("SELECT gate_results_json FROM mode_workflows")
            .is_err());
        let (rounds, tokens, request, logical, stage, gates) = upgraded
            .conn()
            .query_row(
                "SELECT rounds_completed,tokens_used,request,logical_rounds,
                        stage_accounting_json,gate_results_json
                   FROM mode_runs JOIN mode_workflows ON run_id=id WHERE id='r'",
                [],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, bool>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            (rounds, tokens, request.as_str(), logical),
            (3, 100, "original request", true)
        );
        assert_eq!((stage, gates), (None, None));
    }
}
