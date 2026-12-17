use super::{rpc_err, AppState, JsonRpcError};
use crate::{
    db::Database,
    sessions,
    transcripts::{layout, restore, CompactionRecord},
};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

pub(super) fn validate_setting(settings: &Value) -> Result<(), JsonRpcError> {
    let Some(value) = settings.get("contextStrategy") else {
        return Ok(());
    };
    if let Some(key) = value.as_str() {
        if matches!(key, "pi-desktop" | "codex")
            || key
                .strip_prefix("plugin:")
                .and_then(|key| key.split_once('/'))
                .is_some_and(|(plugin, id)| {
                    !plugin.is_empty()
                        && plugin
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
                        && id.len() <= 64
                        && id.starts_with(|first: char| first.is_ascii_alphabetic())
                        && id
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
                })
        {
            return Ok(());
        }
    }
    Err(invalid())
}

fn invalid() -> JsonRpcError {
    rpc_err(
        1002,
        "Invalid or unavailable context strategy",
        "INVALID_PARAMS",
    )
}

fn failed(error: impl std::fmt::Display) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

pub(super) fn uninstall_plugin(state: &mut AppState, plugin: &str) -> Result<bool, JsonRpcError> {
    if !state.plugins.bundled_ids.contains(plugin) {
        uninstall(&state.db, plugin)?;
    }
    state.plugins.uninstall(plugin).map_err(failed)
}

fn uninstall(db: &Database, plugin: &str) -> Result<(), JsonRpcError> {
    db.conn()
        .execute(
            "DELETE FROM context_strategy_cache WHERE plugin_id = ?1",
            [plugin],
        )
        .map_err(failed)?;
    Ok(())
}

pub(super) fn append_compaction(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session = params["sessionId"]
        .as_str()
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let compaction: CompactionRecord = serde_json::from_value(
        params
            .get("compaction")
            .cloned()
            .ok_or_else(|| rpc_err(1002, "compaction required", "INVALID_PARAMS"))?,
    )
    .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
    let mut transaction = None;
    if let Some(staged) = params.get("strategyState") {
        let mut snapshot = staged.as_object().cloned().ok_or_else(invalid)?;
        snapshot.insert("sessionId".into(), json!(session));
        let method = if snapshot.contains_key("values") {
            transaction = Some(state.db.conn().unchecked_transaction().map_err(failed)?);
            "contextStrategy.write"
        } else {
            "contextStrategy.validate"
        };
        handle(state, method, &Value::Object(snapshot))?;
    }
    sessions::append_compaction(&state.db, session, &compaction).map_err(failed)?;
    if let Some(transaction) = transaction {
        transaction.commit().map_err(failed)?;
    }
    Ok(json!({ "ok": true }))
}

pub(super) fn handle(
    state: &AppState,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    let session = params["sessionId"].as_str().ok_or_else(invalid)?;
    let plugin = params["pluginId"].as_str().ok_or_else(invalid)?;
    let strategy = params["strategyId"].as_str().ok_or_else(invalid)?;
    let db = &state.db;
    let owner = state.plugins.get(plugin).ok_or_else(invalid)?;
    let summary = sessions::session_summary(db, session)
        .map_err(failed)?
        .ok_or_else(invalid)?;
    let setting = db.get_setting("app").map_err(failed)?.ok_or_else(invalid)?;
    if !owner.enabled
        || !owner.context_strategy_ids.iter().any(|id| id == strategy)
        || !owner
            .permissions
            .iter()
            .any(|permission| permission == "agent.extension")
        || !owner.scope.matches(summary.project_path.as_deref())
        || setting["contextStrategy"] != format!("plugin:{plugin}/{strategy}")
    {
        return Err(invalid());
    }
    if method == "contextStrategy.history" {
        let page =
            restore::history_page(db.data_dir(), session, params["beforeItemId"].as_str(), 32)
                .map_err(failed)?;
        let messages: Vec<Value> = page
            .messages
            .into_iter()
            .map(|record| {
                let text = record
                    .blocks
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str())
                    .flat_map(str::chars)
                    .take(8192)
                    .collect::<String>();
                json!({"id":record.id, "role":record.role, "text":text})
            })
            .collect();
        return Ok(json!({"messages":messages,"hasMoreBefore":page.has_more_before}));
    }
    cache(db, session, plugin, strategy, method, params)
}

fn cache(
    db: &Database,
    session: &str,
    plugin: &str,
    strategy: &str,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    let layout = layout::session_layout(db.data_dir(), session).map_err(failed)?;
    let (revision, data) = db.conn().query_row(
        "SELECT revision, payload FROM context_strategy_cache WHERE session_id=?1 AND plugin_id=?2 AND strategy_id=?3 AND api_version=1",
        params![session, plugin, strategy], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))
    ).optional().map_err(failed)?.unwrap_or_else(|| (String::new(), "{}".to_owned()));
    if method == "contextStrategy.read" {
        let (history, _) = layout.window_revision(None).map_err(failed)?;
        let values: Value = serde_json::from_str(&data).map_err(failed)?;
        return Ok(json!({"history":history, "revision":revision, "values":values}));
    }
    layout
        .window_revision(Some(params["history"].as_str().ok_or_else(invalid)?))
        .map_err(failed)?;
    if params["revision"] != revision {
        return Err(invalid());
    }
    if method == "contextStrategy.validate" {
        return Ok(json!({"ok":true}));
    }
    let values = params["values"].as_object().ok_or_else(invalid)?;
    let payload = serde_json::to_string(values).map_err(failed)?;
    if values.len() > 128
        || payload.len() > 256 * 1024
        || values
            .iter()
            .any(|(key, value)| key.is_empty() || key.len() > 128 || !value.is_string())
    {
        return Err(invalid());
    }
    db.conn().execute("INSERT OR REPLACE INTO context_strategy_cache(session_id,plugin_id,strategy_id,api_version,revision,payload) VALUES (?1,?2,?3,1,?4,?5)",
        params![session,plugin,strategy,uuid::Uuid::new_v4().to_string(),payload]).map_err(failed)?;
    Ok(json!({"ok":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcripts::{append_message, MessageRecord};

    #[test]
    fn context_strategy_setting_is_global_and_namespaced() {
        for key in ["pi-desktop", "codex", "plugin:example.demo/summary"] {
            assert!(validate_setting(&json!({"contextStrategy":key})).is_ok());
        }
        for invalid in [
            json!(null),
            json!(42),
            json!("../summary"),
            json!("plugin:demo/foo/bar"),
        ] {
            assert!(validate_setting(&json!({"contextStrategy":invalid})).is_err());
        }
    }

    #[test]
    fn manual_state_follows_the_checkpoint_and_cannot_outlive_uninstall() {
        let root = tempfile::tempdir().unwrap();
        let mut state = AppState::open(root.path()).unwrap();
        let plugin = root.path().join("demo");
        std::fs::create_dir(&plugin).unwrap();
        std::fs::write(plugin.join("main.js"), "export function onLoad() {}").unwrap();
        std::fs::write(plugin.join("agent.ts"), "export default function() {}").unwrap();
        let manifest = json!({
            "schemaVersion":1, "id":"demo.notes", "name":"Demo", "version":"1.0.0",
            "main":"main.js", "permissions":["agent.extension"], "contributes":{
                "agentExtensions":["agent.ts"],
                "contextStrategies":[{"id":"notes", "name":"Notes", "apiVersion":1}]
            }
        });
        std::fs::write(plugin.join("manifest.json"), manifest.to_string()).unwrap();
        state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
        state
            .db
            .set_setting("app", &json!({"contextStrategy":"plugin:demo.notes/notes"}))
            .unwrap();
        let session = sessions::create_session(&state.db, None, None, None, None, None).unwrap();
        let owner = json!({"sessionId":session.id,"pluginId":"demo.notes","strategyId":"notes"});
        let message: MessageRecord = serde_json::from_value(json!({
            "id":"original", "role":"user", "createdAt":"2026-12-01T00:00:00Z",
            "blocks":[{"type":"text","text":"🧭".repeat(8193)}]
        }))
        .unwrap();
        append_message(root.path(), &session.id, &message.created_at, &message).unwrap();
        let page = handle(&state, "contextStrategy.history", &owner).unwrap();
        assert_eq!(page["messages"][0]["text"], "🧭".repeat(8192));
        let read = |state: &AppState| handle(state, "contextStrategy.read", &owner).unwrap();
        let original = read(&state);
        let mut snapshot = original.clone();
        snapshot["pluginId"] = owner["pluginId"].clone();
        snapshot["strategyId"] = owner["strategyId"].clone();
        snapshot["values"] = json!({"key":"cache-only"});
        let mut request = json!({
            "sessionId":session.id,"strategyState":snapshot,"compaction":{
                "id":"checkpoint","summary":"","throughMessageId":"original",
                "tokensBefore":100,"createdAt":"2026-12-01T00:01:00Z"
            }
        });
        assert!(append_compaction(&state, &request).is_err());
        assert_eq!(read(&state), original);
        request["compaction"]["summary"] = json!("summary");
        append_compaction(&state, &request).unwrap();
        assert_eq!(read(&state)["values"], snapshot["values"]);
        assert!(append_compaction(&state, &request).is_err());
        let sessions::ForkSessionResult::Created(fork) =
            sessions::fork_session_through(&state.db, &session.id, None, None).unwrap()
        else {
            panic!("expected fork");
        };
        let mut fork_owner = owner.clone();
        fork_owner["sessionId"] = json!(fork.summary.id);
        assert_eq!(
            handle(&state, "contextStrategy.read", &fork_owner).unwrap()["values"],
            json!({})
        );
        state.db.conn().execute_batch("CREATE TRIGGER block_cleanup BEFORE DELETE ON context_strategy_cache BEGIN SELECT RAISE(ABORT, 'blocked'); END;").unwrap();
        assert!(uninstall_plugin(&mut state, "demo.notes").is_err());
        assert_eq!(read(&state)["values"], snapshot["values"]);
        state
            .db
            .conn()
            .execute_batch("DROP TRIGGER block_cleanup")
            .unwrap();
        assert!(uninstall_plugin(&mut state, "demo.notes").unwrap());
        assert!(!uninstall_plugin(&mut state, "demo.notes").unwrap());
        state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
        assert_eq!(read(&state)["values"], json!({}));
    }

    #[test]
    fn deleted_history_cannot_reappear_in_state_after_a_failed_index_rewrite() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open_in_dir(root.path()).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let id = session.id.as_str();
        let append = |key: &str| {
            let message = serde_json::from_value(json!({
                "id":key,"role":"user","content":key,"createdAt":"2026-12-01T00:00:00Z"
            }))
            .unwrap();
            sessions::append_message(&db, id, &message, None).unwrap();
        };
        let read = |db: &Database| {
            cache(
                db,
                id,
                "demo",
                "notes",
                "contextStrategy.read",
                &Value::Null,
            )
            .unwrap()
        };
        append("remove");
        let mut snapshot = read(&db);
        snapshot["values"] = json!({"note":"from removed history"});
        cache(&db, id, "demo", "notes", "contextStrategy.write", &snapshot).unwrap();
        append("keep");
        let saved = read(&db);
        assert_eq!(saved["values"], snapshot["values"]);
        db.conn()
            .execute_batch(
                "CREATE TRIGGER fail_cleanup BEFORE DELETE ON context_strategy_cache
                 BEGIN SELECT RAISE(ABORT, 'failed cache cleanup'); END;",
            )
            .unwrap();
        assert!(sessions::delete_message(&db, id, "remove").is_err());
        let unchanged = crate::transcripts::read_transcript(root.path(), id).unwrap();
        assert_eq!(unchanged.len(), 2);
        assert_eq!(read(&db), saved);
        db.conn()
            .execute_batch(
                "DROP TRIGGER fail_cleanup;
                 CREATE TRIGGER fail_index BEFORE DELETE ON messages
                 BEGIN SELECT RAISE(ABORT, 'failed index rewrite'); END;",
            )
            .unwrap();
        assert!(sessions::delete_message(&db, id, "remove").is_err());
        drop(db);
        let db = Database::open_in_dir(root.path()).unwrap();
        let remaining = crate::transcripts::read_transcript(root.path(), id).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "keep");
        assert_eq!(read(&db)["values"], json!({}));
        assert!(cache(&db, id, "demo", "notes", "contextStrategy.write", &saved).is_err());
    }

    #[test]
    fn context_strategy_cache_survives_upgrade_and_restart_but_not_history_edits_or_uninstall() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open_in_dir(root.path()).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let id = session.id.as_str();
        db.conn().execute_batch("DROP TRIGGER context_cache_delete; DROP TRIGGER context_cache_edit; DROP TABLE context_strategy_cache; PRAGMA user_version=38;").unwrap();
        drop(db);
        let db = Database::open_in_dir(root.path()).unwrap();
        let message: MessageRecord = serde_json::from_value(json!({
            "id":"original", "role":"user", "blocks":[], "createdAt":"2026-12-01T00:00:00Z"
        }))
        .unwrap();
        append_message(root.path(), id, &message.created_at, &message).unwrap();
        db.conn().execute("INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES('original',?1,1,'user','first',1)", [id]).unwrap();
        let read = |db: &Database, plugin| {
            cache(
                db,
                id,
                plugin,
                "notes",
                "contextStrategy.read",
                &Value::Null,
            )
            .unwrap()
        };
        let write = |db: &Database, snapshot: &Value| {
            cache(db, id, "demo", "notes", "contextStrategy.write", snapshot)
        };
        let mut snapshot = read(&db, "demo");
        snapshot["values"] = json!({"notes":"saved"});
        write(&db, &snapshot).unwrap();
        assert!(write(&db, &snapshot).is_err());
        drop(db);
        let db = Database::open_in_dir(root.path()).unwrap();
        let saved = read(&db, "demo");
        assert_eq!(saved["values"], snapshot["values"]);
        assert_eq!(read(&db, "other")["values"], json!({}));
        let mut oversized = saved.clone();
        oversized["values"] = json!({"notes":"x".repeat(256*1024)});
        assert!(write(&db, &oversized).is_err());
        db.conn()
            .execute("UPDATE messages SET text='edited' WHERE id='original'", [])
            .unwrap();
        assert_eq!(read(&db, "demo")["values"], json!({}));
        assert!(write(&db, &saved).is_err());
        let mut next = read(&db, "demo");
        next["values"] = json!({"notes":"new"});
        write(&db, &next).unwrap();
        uninstall(&db, "demo").unwrap();
        assert_eq!(read(&db, "demo")["values"], json!({}));
    }
}
