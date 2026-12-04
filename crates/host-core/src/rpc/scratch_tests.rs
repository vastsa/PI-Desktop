use super::*;
use std::fs;

#[tokio::test(flavor = "current_thread")]
async fn session_rpc_services_another_transcript_before_large_scratch_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let large = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
    let other = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
    let message = serde_json::from_value(json!({
        "id": "other-message",
        "role": "user",
        "content": "other transcript",
        "createdAt": "2026-10-26T00:00:00Z"
    }))
    .unwrap();
    sessions::append_message(&app.db, &other.id, &message, None).unwrap();

    let large_path = scratch::session_dir(dir.path(), &large.id).unwrap();
    let other_path = scratch::session_dir(dir.path(), &other.id).unwrap();
    fs::create_dir_all(&large_path).unwrap();
    fs::create_dir_all(&other_path).unwrap();
    fs::write(other_path.join("keep"), "other session").unwrap();
    for file in 0..2_048 {
        fs::File::create(large_path.join(file.to_string())).unwrap();
    }
    let state = Arc::new(Mutex::new(app));
    let (tx, _rx) = mpsc::unbounded_channel();

    let deleted = handle_request(
        state.clone(),
        "session.delete",
        json!({ "id": large.id }),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(deleted, json!({ "ok": true }));
    assert!(!large_path.exists());

    let absent = handle_request(
        state.clone(),
        "session.get",
        json!({ "id": large.id }),
        tx.clone(),
    )
    .await
    .unwrap();
    assert!(absent["session"].is_null());
    let readable = handle_request(state, "session.get", json!({ "id": other.id }), tx)
        .await
        .unwrap();
    assert_eq!(
        readable["session"]["messages"][0]["content"],
        "other transcript"
    );

    // The uncontended RPCs above can finish before the current-thread
    // executor first polls the deferred cleanup task.
    let detached = fs::read_dir(scratch::base_dir(dir.path()))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path != &other_path)
        .expect("recursive removal must not run before the other session can be read");
    assert!(detached.join("2047").is_file());
    fs::create_dir(&large_path).unwrap();
    fs::write(large_path.join("keep"), "reused path").unwrap();

    tokio::time::timeout(Duration::from_secs(10), async {
        while detached.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("background cleanup did not finish");
    assert_eq!(
        fs::read_to_string(large_path.join("keep")).unwrap(),
        "reused path"
    );
    assert_eq!(
        fs::read_to_string(other_path.join("keep")).unwrap(),
        "other session"
    );
}
