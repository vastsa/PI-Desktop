use super::{failed, invalid, sessions, AppState, JsonRpcError};
use crate::{state::SessionContextWrite, transcripts::context_restore};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

const MAX_TEXT_BYTES: usize = 4096;

pub(super) fn resolve(state: &mut AppState, input: &Value) -> Result<Value, JsonRpcError> {
    let session = input["sessionId"].as_str().ok_or_else(invalid)?;
    let turn = input["turnId"].as_str().ok_or_else(invalid)?;
    let lease = input["lease"].as_str().ok_or_else(invalid)?;
    let anchor = input["anchor"]
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(invalid)?;
    let plugin = input["pluginId"].as_str().ok_or_else(invalid)?;
    let owner = state.plugins.get(plugin).ok_or_else(invalid)?;
    let summary = sessions::session_summary(&state.db, session)
        .map_err(failed)?
        .ok_or_else(invalid)?;
    if i64::from(anchor) >= summary.message_count
        || !owner.enabled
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
    if lease.len() != 64
        || !lease.bytes().all(|byte| byte.is_ascii_hexdigit())
        || key.is_empty()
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
    let active: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
            params![turn, session],
            |row| row.get(0),
        )
        .map_err(failed)?;
    if !active
        || context_restore::active_window(state.db.data_dir(), session).map_err(failed)? != window
    {
        return Err(invalid());
    }
    let slot = (session.to_owned(), plugin.to_owned());
    if let Some(value) = input.get("snapshot") {
        let pending = state
            .session_context_writes
            .get(&slot)
            .ok_or_else(invalid)?;
        let text = value["text"].as_str().ok_or_else(invalid)?;
        if pending.turn != turn
            || pending.lease != lease
            || pending.revision != revision
            || pending.anchor != anchor
            || value["permit"].as_str() != Some(&pending.permit)
            || text.len() > MAX_TEXT_BYTES
        {
            return Err(invalid());
        }
        state.session_context_writes.remove(&slot);
        let snapshot = json!({"text": text, "anchor": anchor});
        connection
            .execute(
                "INSERT OR REPLACE INTO context_strategy_cache
             (session_id,plugin_id,strategy_id,api_version,revision,payload)
             VALUES (?1,?2,'@session-context',1,?3,?4)",
                params![session, plugin, revision, snapshot.to_string()],
            )
            .map_err(failed)?;
        return Ok(snapshot);
    }
    state.session_context_writes.remove(&slot);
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
        let snapshot: Value = serde_json::from_str(&payload).map_err(failed)?;
        let saved_anchor = snapshot["anchor"].as_u64().ok_or_else(invalid)?;
        let text = snapshot["text"].as_str().ok_or_else(invalid)?;
        if saved_anchor > u64::from(anchor) || text.len() > MAX_TEXT_BYTES {
            return Err(invalid());
        }
        return Ok(json!({"text": text, "anchor": saved_anchor}));
    }
    let in_range: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND role='user' LIMIT 1 OFFSET ?2)",
        params![session, anchor], |row| row.get(0),
    ).map_err(failed)?;
    if !in_range {
        return Err(invalid());
    }
    let permit = uuid::Uuid::new_v4().to_string();
    state.session_context_writes.insert(
        slot,
        SessionContextWrite {
            turn: turn.to_owned(),
            revision,
            lease: lease.to_owned(),
            anchor,
            permit: permit.clone(),
        },
    );
    Ok(json!({"permit":permit}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(state: &AppState, session: &str, id: &str) -> Value {
        let turn = sessions::begin_turn(&state.db, session, None, None).unwrap();
        let message = serde_json::from_value(json!({"id":id, "role":"user", "content":"fixture",
            "createdAt":"2026-12-01T00:00:00Z"}))
        .unwrap();
        sessions::append_message(&state.db, session, &message, Some(&turn)).unwrap();
        json!({"sessionId":session,"turnId":turn,"pluginId":"demo.notes","projectPath":null,
            "key":"user","window":"","lease":"a".repeat(64),"anchor":0})
    }

    fn prepare(state: &mut AppState, request: &Value, text: &str) -> Value {
        let mut write = request.clone();
        let grant = resolve(state, request).unwrap();
        assert!(grant["permit"].is_string());
        write["snapshot"] = json!({"text":text,"permit":grant["permit"]});
        write
    }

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
        let mut request = start(&state, &first, "first");
        let other = start(&state, &second, "second");
        for key in ["", "bad/key", "line\n", "私", &"x".repeat(129)] {
            let mut invalid = request.clone();
            invalid["key"] = json!(key);
            assert!(resolve(&mut state, &invalid).is_err());
        }
        for (field, value) in [
            ("turnId", other["turnId"].clone()),
            ("projectPath", json!("/another")),
            ("anchor", json!(1)),
            ("anchor", json!(-1)),
            ("window", json!("unknown")),
            ("snapshot", json!({"text":"unauthorized","permit":"forged"})),
        ] {
            let mut invalid = request.clone();
            invalid[field] = value;
            assert!(resolve(&mut state, &invalid).is_err());
        }
        request["key"] = json!("Az9.-_".to_owned() + &"x".repeat(122));
        let write = prepare(&mut state, &request, "one");
        for (field, value) in [
            ("key", json!("unregistered")),
            ("anchor", json!(1)),
            ("lease", json!("b".repeat(64))),
        ] {
            let mut changed = write.clone();
            changed[field] = value;
            assert!(resolve(&mut state, &changed).is_err());
        }
        let saved = resolve(&mut state, &write).unwrap();
        assert_eq!(saved, json!({"text":"one", "anchor":0}));
        assert!(resolve(&mut state, &write).is_err());
        let mut invalid_hit = request.clone();
        invalid_hit["anchor"] = json!(u32::MAX);
        assert!(resolve(&mut state, &invalid_hit).is_err());
        let superseded = prepare(&mut state, &other, "superseded");
        let pending = prepare(&mut state, &other, "late");
        assert!(resolve(&mut state, &superseded).is_err());
        crate::rpc::session_turn_admission::end_owned(
            &mut state,
            &json!({
                "turnId":other["turnId"], "createNotification":false
            }),
        )
        .unwrap();
        assert!(state.session_context_writes.is_empty());
        assert!(resolve(&mut state, &pending).is_err());
        sessions::end_turn(
            &state.db,
            request["turnId"].as_str().unwrap(),
            "completed",
            None,
            None,
            false,
        )
        .unwrap();
        drop(state);
        let mut state = AppState::open(root.path()).unwrap();
        state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
        assert!(resolve(&mut state, &request).is_err());
        let next = start(&state, &first, "next");
        request["turnId"] = next["turnId"].clone();
        request["anchor"] = json!(1);
        assert_eq!(resolve(&mut state, &request).unwrap(), saved);
        let other = start(&state, &second, "another");
        let write = prepare(&mut state, &other, "two");
        assert_eq!(resolve(&mut state, &write).unwrap()["text"], "two");
        state.db.conn().execute(
            "UPDATE context_strategy_cache SET payload=?1 WHERE session_id=?2 AND strategy_id='@session-context'",
            params![json!({"text":"invalid", "anchor":1}).to_string(), second],
        ).unwrap();
        assert!(resolve(&mut state, &other).is_err());
        let mut changed = request.clone();
        changed["key"] = json!("updated");
        let prior_window = prepare(&mut state, &changed, "prior-window");
        let checkpoint = serde_json::from_value(json!({"id":"checkpoint", "summary":"summary",
            "throughMessageId":"first", "tokensBefore":100,"createdAt":"2026-12-01T00:01:00Z"}))
        .unwrap();
        sessions::append_compaction(&state.db, &first, &checkpoint).unwrap();
        assert!(resolve(&mut state, &prior_window).is_err());
        assert!(resolve(&mut state, &request).is_err());
        request["window"] = json!("checkpoint");
        request["anchor"] = json!(0);
        let oversized = prepare(&mut state, &request, &"测".repeat(1400));
        assert!(resolve(&mut state, &oversized).is_err());
        let empty = prepare(&mut state, &request, "");
        assert_eq!(resolve(&mut state, &empty).unwrap()["text"], "");
        assert_eq!(resolve(&mut state, &request).unwrap()["text"], "");
        state
            .plugins
            .revoke_permissions("demo.notes", vec!["agent.modelContext".to_owned()])
            .unwrap();
        assert!(resolve(&mut state, &request).is_err());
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
        let mut request = start(&state, &session.id, "first");
        request["pluginId"] = json!("demo.turn");
        assert!(resolve(&mut state, &request).is_err());
        request["snapshot"] = json!({"text":"forbidden", "permit":"forged"});
        assert!(resolve(&mut state, &request).is_err());
    }
}
