use super::{create_migration_backup, Connection, Context, Path, Result};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS session_artifact_objects (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    digest TEXT NOT NULL,
    object_id TEXT NOT NULL,
    size INTEGER NOT NULL CHECK(size >= 0),
    PRIMARY KEY(session_id, digest)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS session_artifact_versions (
    revision INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    tool_call_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    job_id TEXT,
    source TEXT NOT NULL CHECK(source IN ('native','managed-output','declared')),
    path TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('completed','failed','stopped')),
    digest TEXT,
    size INTEGER NOT NULL CHECK(size >= 0),
    unavailable TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(session_id, digest) REFERENCES session_artifact_objects(session_id, digest),
    UNIQUE(session_id, execution_id, path)
);
CREATE INDEX IF NOT EXISTS idx_session_artifact_recent
    ON session_artifact_versions(session_id, revision DESC);
CREATE INDEX IF NOT EXISTS idx_session_artifact_turn
    ON session_artifact_versions(turn_id, session_id);
CREATE INDEX IF NOT EXISTS idx_session_artifact_digest
    ON session_artifact_versions(session_id, digest);
"#;

pub(super) fn initialize(transaction: &rusqlite::Transaction<'_>) -> Result<()> {
    let has_round: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name='user_round')",
        [],
        |row| row.get(0),
    )?;
    if !has_round {
        transaction.execute_batch(
            "ALTER TABLE messages ADD COLUMN user_round INTEGER CHECK(user_round IN (0,1))",
        )?;
    }
    transaction.execute_batch(SCHEMA)?;
    transaction.execute_batch("CREATE INDEX IF NOT EXISTS idx_messages_round ON messages(session_id,user_round,seq) WHERE role='user'")?;
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 41)?;
    let transaction = conn.unchecked_transaction()?;
    initialize(&transaction)?;
    transaction.pragma_update(None, "user_version", 42)?;
    transaction.commit().with_context(|| {
        format!(
            "commit session artifact migration; backup {} remains",
            backup.display()
        )
    })
}

pub(super) fn migrate_unavailable(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 42)?;
    let transaction = conn.unchecked_transaction()?;
    transaction.execute(
        "UPDATE session_artifact_versions
         SET unavailable = 'tooLarge'
         WHERE unavailable IN ('quotaExceeded', 'captureLimit')",
        [],
    )?;
    transaction.pragma_update(None, "user_version", 43)?;
    transaction.commit().with_context(|| {
        format!(
            "commit session artifact unavailable migration; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use crate::db::{Database, SCHEMA_VERSION};

    #[test]
    fn upgrades_v41_without_changing_queued_prompts_or_synthesizing_history() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pi.sqlite");
        let database = Database::open(&path).unwrap();
        database.conn().execute_batch(
            "DROP TABLE session_artifact_versions; DROP TABLE session_artifact_objects;
             DROP INDEX idx_messages_round; ALTER TABLE messages DROP COLUMN user_round;
             INSERT INTO sessions(id,title,mode,created_at,updated_at) VALUES ('session','','agent',1,1);
             INSERT INTO artifacts(session_id,path,op,updated_at) VALUES ('session','report.csv','write',1);
             INSERT INTO turn_queue(id,session_id,principal,input_hash,content,permission_mode,position,
               created_at,priority,user_message_id,steer_attempted,steering_message_id)
               VALUES ('queued','session','desktop','hash','retain me','ask',1,1,1,'client',1,'steering');
             PRAGMA user_version=41;",
        ).unwrap();
        drop(database);
        for _ in 0..2 {
            let database = Database::open(&path).unwrap();
            let count = |sql| {
                database
                    .conn()
                    .query_row(sql, [], |row| row.get::<_, i64>(0))
                    .unwrap()
            };
            assert_eq!(count("PRAGMA user_version"), SCHEMA_VERSION);
            assert_eq!(count("SELECT count(*) FROM artifacts"), 1);
            assert_eq!(
                count(
                    "SELECT count(*) FROM turn_queue WHERE id='queued' AND steer_attempted=1
                AND steering_message_id='steering' AND content='retain me' AND position=1"
                ),
                1
            );
            assert_eq!(count("SELECT count(*) FROM session_artifact_versions"), 0);
        }
        let backup = rusqlite::Connection::open_with_flags(
            path.with_extension("sqlite.v41.bak"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        assert_eq!(
            backup
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            41
        );
    }

    #[test]
    fn upgrades_v42_by_normalizing_removed_quota_statuses() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pi.sqlite");
        let database = Database::open(&path).unwrap();
        database.conn().execute_batch(
            "INSERT INTO sessions(id,title,mode,created_at,updated_at)
               VALUES ('session','','agent',1,1);
             INSERT INTO turns(id,session_id,status,started_at)
               VALUES ('turn','session','completed',1);
             INSERT INTO session_artifact_versions
               (id,session_id,turn_id,tool_call_id,execution_id,source,path,outcome,size,unavailable,created_at)
               VALUES
               ('quota','session','turn','call','exec-1','managed-output','a.txt','completed',1,'quotaExceeded',1),
               ('capture','session','turn','call','exec-2','managed-output','b.txt','completed',1,'captureLimit',1),
               ('large','session','turn','call','exec-3','managed-output','c.txt','completed',1,'tooLarge',1),
               ('ready','session','turn','call','exec-4','managed-output','d.txt','completed',1,NULL,1);
             PRAGMA user_version=42;",
        )
        .unwrap();
        drop(database);
        for _ in 0..2 {
            let database = Database::open(&path).unwrap();
            let version: i64 = database
                .conn()
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(version, SCHEMA_VERSION);
            let statuses: Vec<(String, Option<String>)> = database
                .conn()
                .prepare("SELECT id, unavailable FROM session_artifact_versions ORDER BY id")
                .unwrap()
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert_eq!(
                statuses,
                vec![
                    ("capture".into(), Some("tooLarge".into())),
                    ("large".into(), Some("tooLarge".into())),
                    ("quota".into(), Some("tooLarge".into())),
                    ("ready".into(), None),
                ]
            );
        }
        let backup = rusqlite::Connection::open_with_flags(
            path.with_extension("sqlite.v42.bak"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let old: String = backup
            .query_row(
                "SELECT unavailable FROM session_artifact_versions WHERE id='quota'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(old, "quotaExceeded");
    }
}
