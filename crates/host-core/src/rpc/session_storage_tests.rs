use super::*;

fn open(dir: &std::path::Path) -> Arc<Mutex<AppState>> {
    let mut state = AppState::open(dir).unwrap();
    state.handshook = true;
    Arc::new(Mutex::new(state))
}

async fn create(state: &Arc<Mutex<AppState>>) -> String {
    sessions::create_session(&state.lock().await.db, None, None, None, None, None)
        .unwrap()
        .id
}

fn request(session: &str, op: &str) -> Value {
    json!({"sessionId": session,"extensionId": "/extensions/a.ts", "op":op, "key":"blocks"})
}

async fn call(state: &Arc<Mutex<AppState>>, params: Value) -> Result<Value, JsonRpcError> {
    let (tx, _rx) = mpsc::unbounded_channel();
    handle_request(state.clone(), "session.extensionStorage", params, tx).await
}

#[tokio::test]
async fn session_storage_is_private_durable_and_invalidated_by_rewrites() {
    let dir = tempfile::tempdir().unwrap();
    let state = open(dir.path());
    let id = create(&state).await;
    let mut set = request(&id, "set");
    set["value"] = json!([{"start": "m1", "summary": "earlier"}]);
    let get = request(&id, "get");
    let message: sessions::UiMessage = serde_json::from_value(json!({
        "id":"m1", "role":"user", "content":"original", "createdAt":"2026-10-01T00:00:00Z"
    }))
    .unwrap();
    sessions::append_message(&state.lock().await.db, &id, &message, None).unwrap();
    call(&state, set.clone()).await.unwrap();
    drop(state);

    let state = open(dir.path());
    assert_eq!(
        call(&state, get.clone()).await.unwrap()["value"],
        set["value"]
    );
    let mut other = get.clone();
    other["extensionId"] = json!("/extensions/b.ts");
    assert_eq!(call(&state, other).await.unwrap(), json!({}));
    let sessions::ForkSessionResult::Created(child) =
        sessions::fork_session_through(&state.lock().await.db, &id, None, None).unwrap()
    else {
        panic!("expected fork")
    };
    let child_id = &child.summary.id;
    let child_get = request(child_id, "get");
    assert_eq!(call(&state, child_get.clone()).await.unwrap(), json!({}));
    let mut child_set = request(child_id, "set");
    child_set["value"] = Value::Null;
    call(&state, child_set).await.unwrap();
    let mut next = message.clone();
    next.id = "m2".into();
    sessions::append_message(&state.lock().await.db, &id, &next, None).unwrap();
    assert_eq!(
        call(&state, get.clone()).await.unwrap()["value"],
        set["value"]
    );
    let mut edited = message;
    edited.content = "edited".into();
    sessions::replace_messages(&state.lock().await.db, &id, &[edited, next]).unwrap();
    assert_eq!(call(&state, get).await.unwrap(), json!({}));
    assert_eq!(
        call(&state, child_get.clone()).await.unwrap(),
        json!({"value":null})
    );
    call(&state, request(child_id, "delete")).await.unwrap();
    assert_eq!(call(&state, child_get).await.unwrap(), json!({}));
}

#[tokio::test]
async fn session_storage_never_recreates_deleted_or_trashed_state() {
    let dir = tempfile::tempdir().unwrap();
    let state = open(dir.path());
    let id = create(&state).await;
    let mut set = request(&id, "set");
    set["value"] = json!(true);
    call(&state, set.clone()).await.unwrap();
    state
        .lock()
        .await
        .db
        .conn()
        .execute("UPDATE sessions SET deleted_at=1 WHERE id=?1", [&id])
        .unwrap();
    assert!(call(&state, request(&id, "get")).await.is_err());
    assert!(call(&state, set.clone()).await.is_err());
    sessions::delete_session(&state.lock().await.db, &id).unwrap();
    assert!(call(&state, set).await.is_err());
    let count: i64 = state
        .lock()
        .await
        .db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM kv WHERE ns LIKE 'extensionStorage:%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn session_storage_validates_keys_and_enforces_aggregate_quota_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let state = open(dir.path());
    let id = create(&state).await;
    let mut set = request(&id, "set");
    assert!(call(&state, set.clone()).await.is_err());
    set["value"] = json!("a".repeat(150_000));
    call(&state, set.clone()).await.unwrap();
    let mut other = set.clone();
    other["key"] = json!("other");
    assert!(call(&state, other).await.is_err());
    let mut invalid = set.clone();
    invalid["value"] = (0..33).fold(Value::Null, |inner, _| json!([inner]));
    assert!(call(&state, invalid).await.is_err());
    for key in [" ", "a\0b", &"x".repeat(129)] {
        let mut invalid = set.clone();
        invalid["key"] = json!(key);
        assert!(call(&state, invalid).await.is_err());
    }
    assert_eq!(
        call(&state, request(&id, "get")).await.unwrap()["value"],
        set["value"]
    );
}
