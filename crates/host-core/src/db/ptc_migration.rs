use super::{create_migration_backup, Connection, Context, Path, Result};
use serde_json::Value;

fn preserve_scheduled_modes(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let mut updates = Vec::new();
    let mut query = tx.prepare("SELECT id, config_json FROM scheduled_tasks")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let Ok(raw) = row.get_ref(1)?.as_str() else {
            continue;
        };
        let Ok(Value::Object(mut config)) = serde_json::from_str(raw) else {
            continue;
        };
        let field = if config.contains_key("mode") {
            "mode"
        } else {
            "operatingMode"
        };
        if config.get(field).and_then(Value::as_str) == Some("ptc") {
            config.insert(field.into(), Value::String("agent".into()));
            updates.push((row.get::<_, String>(0)?, Value::Object(config).to_string()));
        }
    }
    for (id, config) in updates {
        tx.execute(
            "UPDATE scheduled_tasks SET config_json=?1 WHERE id=?2",
            [config, id],
        )?;
    }
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 39)?;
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
    crate::mode_runs::migrate_ptc_returns(&tx)?;
    tx.execute(
        "UPDATE kv SET value_json = json_set(value_json, '$.defaultMode', 'agent')
         WHERE ns = 'app' AND key = 'app'
           AND json_extract(CASE WHEN json_valid(value_json) THEN value_json END, '$.defaultMode') = 'ptc'",
        [],
    )?;
    preserve_scheduled_modes(&tx)?;
    tx.pragma_update(None, "user_version", 40)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v39 to v40 PTC migration; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use crate::db::{Connection, Database};
    use crate::scheduled::get_task;

    #[test]
    fn only_the_unsupported_pre_ptc_default_falls_back_to_agent() {
        for mode in ["ptc", "plan", "goal", "agent"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("pi.sqlite");
            let db = Database::open(&path).unwrap();
            let mut settings = serde_json::json!({
                "defaultMode": mode, "codemodeEnabled": true, "extension": {"defaultMode": "ptc"}
            });
            db.set_setting("app", &settings).unwrap();
            db.conn().pragma_update(None, "user_version", 39).unwrap();
            drop(db);
            let db = Database::open(&path).unwrap();
            // Schema v41 (Epoch 2) normalizes all non-builtin-PTC defaultMode values to `agent`.
            if mode != "ptc" {
                settings["defaultMode"] = serde_json::json!("agent");
            } else {
                // v39->v40 moved pre-PTC defaultMode='ptc' to 'agent' before v41 ran.
                settings["defaultMode"] = serde_json::json!("agent");
            }
            assert_eq!(db.get_setting("app").unwrap(), Some(settings));
        }
    }

    #[test]
    fn old_schedules_keep_their_effective_mode_but_new_ptc_tasks_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let insert = |db: &Database, id: &str, raw: &str| {
            db.conn()
                .execute(
                    "INSERT INTO scheduled_tasks(id,title,prompt,config_json,created_at,updated_at)
                     VALUES (?1,'fixture','test',?2,1,2)",
                    [id, raw],
                )
                .unwrap();
        };
        let config = |db: &Database, id: &str| -> String {
            db.conn()
                .query_row(
                    "SELECT config_json FROM scheduled_tasks WHERE id=?1 AND updated_at=2",
                    [id],
                    |row| row.get(0),
                )
                .unwrap()
        };
        insert(&db, "old", r#"{"mode":"ptc","extra":{"mode":"ptc"}}"#);
        insert(&db, "alias", r#"{"operatingMode":"ptc"}"#);
        let other = r#"{ "mode": "plan", "operatingMode": "ptc" }"#;
        insert(&db, "other", other);
        insert(&db, "malformed", "{bad");
        db.conn().pragma_update(None, "user_version", 39).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        for (id, mode) in [("old", "agent"), ("alias", "agent"), ("other", "plan")] {
            assert_eq!(get_task(&db, id).unwrap().unwrap().mode, mode);
        }
        assert_eq!(config(&db, "malformed"), "{bad");
        assert_eq!(config(&db, "other"), other);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&config(&db, "old")).unwrap(),
            serde_json::json!({"mode":"agent","extra":{"mode":"ptc"}})
        );
        insert(&db, "new", r#"{"mode":"ptc"}"#);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(get_task(&db, "new").unwrap().unwrap().mode, "ptc");
    }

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
                 PRAGMA user_version=39;",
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
        assert_eq!(version, 39);
        assert_eq!(mode, "ptc");
        conn.execute_batch("DROP TRIGGER refuse_update").unwrap();
        drop(conn);
        let recovered = Database::open(&path).unwrap();
        let read_mode = |conn: &Connection| -> String {
            conn.query_row("SELECT mode FROM sessions WHERE id='s'", [], |row| {
                row.get(0)
            })
            .unwrap()
        };
        // v39->v40 moved unresolved `ptc` to `plan` (preserved in v40 backup);
        // v40->v41 Epoch 2 normalizes `plan` to base_mode `agent`.
        assert_eq!(read_mode(recovered.conn()), "agent");
        let backup39 = Connection::open(path.with_extension("sqlite.v39.bak")).unwrap();
        assert_eq!(read_mode(&backup39), "ptc");
        let backup40 = Connection::open(path.with_extension("sqlite.v40.bak")).unwrap();
        assert_eq!(read_mode(&backup40), "plan");
    }
}
