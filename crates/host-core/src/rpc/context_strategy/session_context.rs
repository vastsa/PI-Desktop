use super::{failed, invalid, sessions, AppState, JsonRpcError};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

pub(super) fn resolve(
    state: &AppState,
    session: &str,
    input: &Value,
) -> Result<Value, JsonRpcError> {
    let plugin = input["pluginId"].as_str().ok_or_else(invalid)?;
    let owner = state.plugins.get(plugin).ok_or_else(invalid)?;
    let summary = sessions::session_summary(&state.db, session)
        .map_err(failed)?
        .ok_or_else(invalid)?;
    if !owner.enabled
        || !owner.provides_session_context
        || !owner
            .permissions
            .iter()
            .any(|grant| grant == "agent.modelContext")
        || !owner.scope.matches(summary.project_path.as_deref())
        || input.get("projectPath") != Some(&json!(summary.project_path))
    {
        return Err(invalid());
    }
    let key = input["key"].as_str().ok_or_else(invalid)?;
    let window = input["window"].as_str().ok_or_else(invalid)?;
    if key.is_empty()
        || key.len() > 128
        || !key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        || window.len() > 256
    {
        return Err(invalid());
    }
    let revision = json!([summary.project_path, window, key]).to_string();
    let connection = state.db.conn();
    let saved = connection
        .query_row(
            "SELECT payload FROM context_strategy_cache WHERE session_id=?1 AND plugin_id=?2
         AND strategy_id='@session-context' AND api_version=1 AND revision=?3",
            params![session, plugin, revision],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(failed)?;
    if let Some(payload) = saved {
        return serde_json::from_str(&payload).map_err(failed);
    }
    let Some(value) = input.get("snapshot") else {
        return Ok(Value::Null);
    };
    let text = value["text"].as_str().ok_or_else(invalid)?;
    let anchor = value["anchor"].as_u64().ok_or_else(invalid)?;
    if text.len() > 4096 || anchor > u32::MAX as u64 {
        return Err(invalid());
    }
    let snapshot = json!({"text": text, "anchor": anchor});
    connection
        .execute(
            "INSERT OR REPLACE INTO context_strategy_cache
         (session_id,plugin_id,strategy_id,api_version,revision,payload)
         VALUES (?1,?2,'@session-context',1,?3,?4)",
            params![session, plugin, revision, snapshot.to_string()],
        )
        .map_err(failed)?;
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_freeze_per_window_and_recheck_owner_on_replay() {
        let root = tempfile::tempdir().unwrap();
        let mut state = AppState::open(root.path()).unwrap();
        let plugin = root.path().join("notes");
        std::fs::create_dir(&plugin).unwrap();
        std::fs::write(plugin.join("main.js"), "export function onLoad() {}").unwrap();
        let manifest = json!({"schemaVersion":1,"id":"demo.notes","name":"Notes","version":"1.0.0",
            "main":"main.js","permissions":["agent.modelContext"],"contributes":{"sessionContext":true}});
        std::fs::write(plugin.join("manifest.json"), manifest.to_string()).unwrap();
        state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
        let create = || {
            sessions::create_session(&state.db, None, None, None, None, None)
                .unwrap()
                .id
        };
        let first = create();
        let second = create();
        let mut request = json!({"pluginId":"demo.notes","projectPath":null,"key":"user","window":"",
            "snapshot":{"text":"one","anchor":2}});
        for key in ["", "bad/key", "line\n", "私", &"x".repeat(129)] {
            let mut invalid = request.clone();
            invalid["key"] = json!(key);
            assert!(resolve(&state, &first, &invalid).is_err());
        }
        request["key"] = json!("Az9.-_".to_owned() + &"x".repeat(122));
        let saved = resolve(&state, &first, &request).unwrap();
        drop(state);
        let mut state = AppState::open(root.path()).unwrap();
        state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
        request["snapshot"] = json!({"text":"two","anchor":3});
        assert_eq!(resolve(&state, &first, &request).unwrap(), saved);
        assert_eq!(
            resolve(&state, &second, &request).unwrap(),
            request["snapshot"]
        );
        request["window"] = json!("checkpoint");
        assert_eq!(
            resolve(&state, &first, &request).unwrap(),
            request["snapshot"]
        );
        request["key"] = json!("changed");
        request["snapshot"]["text"] = json!("测".repeat(1400));
        assert!(resolve(&state, &first, &request).is_err());
        request.as_object_mut().unwrap().remove("snapshot");
        assert!(resolve(&state, &first, &request).unwrap().is_null());
        request["projectPath"] = json!("/another");
        assert!(resolve(&state, &first, &request).is_err());
        request["projectPath"] = Value::Null;
        request["snapshot"] = json!({"text":"", "anchor":1});
        let empty = resolve(&state, &first, &request).unwrap();
        request["snapshot"] = json!({"text":"do not refill", "anchor":2});
        assert_eq!(resolve(&state, &first, &request).unwrap(), empty);
        state
            .plugins
            .revoke_permissions("demo.notes", vec!["agent.modelContext".to_owned()])
            .unwrap();
        assert!(resolve(&state, &first, &request).is_err());
    }

    #[test]
    fn a_turn_provider_cannot_read_or_write_session_snapshots() {
        let root = tempfile::tempdir().unwrap();
        let mut state = AppState::open(root.path()).unwrap();
        let plugin = root.path().join("turn");
        std::fs::create_dir(&plugin).unwrap();
        std::fs::write(plugin.join("main.js"), "export function onLoad() {}").unwrap();
        let manifest = json!({"schemaVersion":1,"id":"demo.turn","name":"Turn","version":"1.0.0",
            "main":"main.js","permissions":["agent.modelContext"],"contributes":{"modelContext":true}});
        std::fs::write(plugin.join("manifest.json"), manifest.to_string()).unwrap();
        state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
        let session = sessions::create_session(&state.db, None, None, None, None, None).unwrap();
        let mut request =
            json!({"pluginId":"demo.turn","projectPath":null,"key":"user","window":""});
        assert!(resolve(&state, &session.id, &request).is_err());
        request["snapshot"] = json!({"text":"forbidden", "anchor":0});
        assert!(resolve(&state, &session.id, &request).is_err());
    }
}
