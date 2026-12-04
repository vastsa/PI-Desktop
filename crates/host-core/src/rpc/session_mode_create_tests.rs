use super::*;

fn definition(mode: &str) -> Value {
    json!({ "version": 1, "id": mode, "permission": "contract", "stages": [] })
}

#[tokio::test]
async fn plan_revision_admits_one_turn_and_replaying_the_rejection_preserves_the_next_proposal() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let session = sessions::create_session(
        &app.db,
        None,
        Some("plan".into()),
        None,
        None,
        Some(dir.path().to_string_lossy().into_owned()),
    )
    .unwrap();
    let state = Arc::new(Mutex::new(app));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rpc = |method, params| handle_request(state.clone(), method, params, tx.clone());
    let submit = |turn: &Value, name: &str| {
        rpc(
            "plans.submit",
            json!({"sessionId":session.id,
        "turnId":turn["turnId"],"toolCallId":name,"title":name,"markdown":"# A plan","question":"Approve?"}),
        )
    };
    let end = |turn: &Value| {
        rpc(
            "session.endTurn",
            json!({"turnId":turn["turnId"],"status":"completed","createNotification":false}),
        )
    };
    let t1 = rpc("session.beginTurn", json!({"sessionId":session.id}))
        .await
        .unwrap();
    let p1 = submit(&t1, "first").await.unwrap()["proposal"].clone();
    end(&t1).await.unwrap();
    let reject = || {
        rpc(
            "plans.resolve",
            json!({"proposalId":p1["id"], "sessionId":session.id,
        "turnId":t1["turnId"],"toolCallId":"first","version":p1["version"],"action":"reject"}),
        )
    };
    let revise = || {
        rpc(
            "session.beginTurn",
            json!({"sessionId":session.id,"revisionOfProposalId":p1["id"]}),
        )
    };
    let first_rejection = reject().await.unwrap();
    for mode in ["agent", "plan"] {
        rpc("session.configure", json!({"id":session.id,"mode":mode}))
            .await
            .unwrap();
        if mode == "agent" {
            assert_eq!(
                revise().await.unwrap_err().data.unwrap()["errorCode"],
                "CONFLICT"
            );
        }
    }
    let t2 = revise().await.unwrap();
    let p2 = submit(&t2, "second").await.unwrap()["proposal"].clone();
    end(&t2).await.unwrap();
    while rx.try_recv().is_ok() {}
    assert_eq!(reject().await.unwrap(), first_rejection);
    assert!(
        rx.try_recv().is_err(),
        "an idempotent reply must not broadcast the first rejection over P2"
    );
    assert_eq!(
        revise().await.unwrap_err().data.unwrap()["errorCode"],
        "CONFLICT"
    );
    let pending = {
        let st = state.lock().await;
        st.plans
            .pending_for_session(&st.db, Some(&session.id))
            .unwrap()
    };
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, p2["id"]);
    rpc(
        "plans.resolve",
        json!({"proposalId":p2["id"], "sessionId":session.id,
        "turnId":t2["turnId"],"toolCallId":"second","action":"reject"}),
    )
    .await
    .unwrap();
    let revise_p2 = || {
        rpc(
            "session.beginTurn",
            json!({"sessionId":session.id,"revisionOfProposalId":p2["id"]}),
        )
    };
    let t3 = revise_p2().await.unwrap();
    end(&t3).await.unwrap();
    // No new proposal was produced. A second window still cannot submit the same revision twice.
    assert_eq!(
        revise_p2().await.unwrap_err().data.unwrap()["errorCode"],
        "CONFLICT"
    );
}

#[tokio::test]
async fn session_create_persists_mode_snapshot_and_policy() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, _rx) = mpsc::unbounded_channel();
    for mode in ["goal", "review"] {
        let result = handle_request(
            state.clone(),
            "session.create",
            json!({
                "mode": mode, "modeSnapshot": definition(mode)
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        let app = state.lock().await;
        let id = result["session"]["id"].as_str().unwrap();
        let hash: Option<String> = app
            .db
            .conn()
            .query_row(
                "SELECT mode_snapshot_hash FROM sessions WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(hash.is_some(), "{mode} must have its snapshot at creation");
        assert_eq!(
            crate::mode_runs::tool_policy(&app.db, id).unwrap(),
            Some(crate::mode_runs::ToolPolicy::Contract)
        );
    }
}

#[tokio::test]
async fn session_create_rejects_invalid_snapshot_without_leaving_a_session() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, _rx) = mpsc::unbounded_channel();
    let error = handle_request(
        state.clone(),
        "session.create",
        json!({
            "mode": "review", "modeSnapshot": definition("other")
        }),
        tx,
    )
    .await
    .unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "MODE_SNAPSHOT_INVALID");
    assert!(sessions::list_sessions(&state.lock().await.db)
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn session_create_rolls_back_snapshot_when_session_insert_fails() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    app.db
        .conn()
        .execute_batch(
            "CREATE TRIGGER reject_session BEFORE INSERT ON sessions
         BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END;",
        )
        .unwrap();
    let state = Arc::new(Mutex::new(app));
    let (tx, _rx) = mpsc::unbounded_channel();
    assert!(handle_request(
        state.clone(),
        "session.create",
        json!({
            "mode": "review", "modeSnapshot": definition("review")
        }),
        tx
    )
    .await
    .is_err());
    let app = state.lock().await;
    assert!(sessions::list_sessions(&app.db).unwrap().is_empty());
    let count: i64 = app
        .db
        .conn()
        .query_row("SELECT count(*) FROM mode_snapshots", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}
