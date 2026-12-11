use super::*;

#[test]
fn spawn_applies_only_supported_explicit_thinking_levels_and_reports_effective_state() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    db.conn().execute(
        "INSERT INTO providers(id,name,created_at,updated_at,default_model_id,config_json)
         VALUES(?1,?2,?3,?3,?4,?5)",
        params!["thinking-provider", "Thinking Provider", now_ms(), "reasoning-model",
            r#"{"models":[{"id":"reasoning-model","thinkingLevels":["off","low","high"],"defaultThinkingLevel":"low"},{"id":"plain-model","thinkingLevels":["off"]}]}"#],
    ).unwrap();

    let spawned = spawn(
        &db,
        &json!({
            "sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
            "providerId":"thinking-provider","modelId":"reasoning-model",
            "content":"Review","idempotencyKey":"explicit-high","thinkingLevel":"high"
        }),
    )
    .unwrap();
    let worker = spawned["sessionId"].as_str().unwrap();
    assert_eq!(spawned["modelKey"], "thinking-provider/reasoning-model");
    assert_eq!(spawned["thinkingLevel"], "high");
    assert_eq!(
        sessions::get_session_with_options(&db, worker, Default::default())
            .unwrap()
            .unwrap()
            .summary
            .thinking_level,
        "high"
    );
    assert_eq!(
        handle(
            &db,
            "session.collaboration.status",
            &json!({"sessionId":worker})
        )
        .unwrap()["thinkingLevel"],
        "high"
    );
    assert_eq!(
        spawn(
            &db,
            &json!({
                "sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
                "providerId":"thinking-provider","modelId":"reasoning-model",
                "content":"Review","idempotencyKey":"explicit-high","thinkingLevel":"high"
            })
        )
        .unwrap()["sessionId"],
        worker
    );
    assert!(spawn(
        &db,
        &json!({
            "sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
            "providerId":"thinking-provider","modelId":"reasoning-model",
            "content":"Different","idempotencyKey":"unsupported-high","thinkingLevel":"max"
        })
    )
    .unwrap_err()
    .to_string()
    .starts_with("UNSUPPORTED_THINKING_LEVEL"));
    assert!(spawn(
        &db,
        &json!({
            "sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
            "providerId":"thinking-provider","modelId":"plain-model",
            "content":"Plain","idempotencyKey":"unsupported-plain","thinkingLevel":"low"
        })
    )
    .unwrap_err()
    .to_string()
    .starts_with("UNSUPPORTED_THINKING_LEVEL"));
    assert!(spawn(
        &db,
        &json!({
            "sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
            "providerId":"thinking-provider","modelId":"reasoning-model",
            "content":"Invalid","idempotencyKey":"invalid-level","thinkingLevel":"omit"
        })
    )
    .unwrap_err()
    .to_string()
    .starts_with("INVALID_ARGUMENT"));

    db.conn()
        .execute(
            "UPDATE sessions SET thinking_level='high' WHERE id=?1",
            params![parent],
        )
        .unwrap();
    let inherited = spawn(
        &db,
        &json!({
            "sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
            "content":"Inherited","idempotencyKey":"inherited-level"
        }),
    )
    .unwrap();
    assert_eq!(inherited["thinkingLevel"], "high");
}
