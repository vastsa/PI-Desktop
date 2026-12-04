use super::*;
use std::fs;

#[tokio::test(flavor = "current_thread")]
async fn session_rpc_reads_another_transcript_while_scratch_cleanup_is_running() {
    let deadline = Duration::from_secs(10);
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
    let (started, resume_cleanup) =
        scratch::test_support::pause_removal_under(scratch::base_dir(dir.path()));

    let deleted = tokio::time::timeout(
        deadline,
        handle_request(
            state.clone(),
            "session.delete",
            json!({ "id": large.id }),
            tx.clone(),
        ),
    )
    .await
    .expect("session deletion waited for recursive cleanup")
    .unwrap();
    assert_eq!(deleted, json!({ "ok": true }));
    assert!(!large_path.exists());

    let detached = tokio::time::timeout(deadline, started)
        .await
        .expect("the cleanup worker did not reach recursive removal")
        .unwrap();
    assert!(detached.join("2047").is_file());
    fs::create_dir(&large_path).unwrap();
    fs::write(large_path.join("keep"), "reused path").unwrap();

    let (absent, readable) = tokio::time::timeout(deadline, async {
        let absent = handle_request(
            state.clone(),
            "session.get",
            json!({ "id": large.id }),
            tx.clone(),
        )
        .await
        .unwrap();
        let readable = handle_request(state, "session.get", json!({ "id": other.id }), tx)
            .await
            .unwrap();
        (absent, readable)
    })
    .await
    .expect("the active cleanup worker blocked unrelated Host reads");
    assert!(absent["session"].is_null());
    assert_eq!(
        readable["session"]["messages"][0]["content"],
        "other transcript"
    );
    assert!(detached.join("2047").is_file());
    resume_cleanup.send(()).unwrap();

    tokio::time::timeout(deadline, async {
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
