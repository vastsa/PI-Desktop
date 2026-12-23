use super::*;

async fn due_checkpoint(h: &Harness) -> Value {
    h.configure("goal", Some(goal_definition())).await.unwrap();
    let started = h.start("t1").await;
    let run = &started["run"]["id"];
    h.call(
        "goals.start",
        json!({"sessionId": h.session_id, "objective": "Wait for a build"}),
    )
    .await
    .unwrap();
    h.call(
        "goals.checkpoint",
        json!({
            "sessionId": h.session_id, "runId": run, "turnId": "t1", "resumeInMinutes": 1
        }),
    )
    .await
    .unwrap();
    h.call("modes.settleTurn", json!({
        "sessionId": h.session_id, "runId": run, "turnId": "t1", "tokens": 7, "outcome": "completed"
    })).await.unwrap();
    h.call(
        "goals.setNextDue",
        json!({"sessionId": h.session_id, "nextDueAt": 1}),
    )
    .await
    .unwrap();
    let due = h.call("goals.due", json!({})).await.unwrap();
    let goal = &due["goals"][0];
    assert_eq!(goal["lastRunId"], *run);
    json!({ "sessionId": h.session_id, "expectedDue": {
        "revision": goal["revision"], "nextDueAt": goal["nextDueAt"], "lastRunId": goal["lastRunId"], "dueId": goal["dueId"]
    }})
}

#[tokio::test]
async fn due_resume_respects_pause_after_poll() {
    let mut h = Harness::new("agent");
    let request = due_checkpoint(&h).await;
    let session = json!({"sessionId": h.session_id});
    let before = h.call("modes.get", session.clone()).await.unwrap();
    assert_eq!(before["run"]["state"], "paused");
    let paused = h.call("goals.setStatus", json!({
        "sessionId": h.session_id, "status": "paused", "expectedRevision": request["expectedDue"]["revision"]
    })).await.unwrap();
    assert_eq!(paused["goal"]["status"], "paused");
    assert!(paused["goal"]["nextDueAt"].is_null());
    // The run was already paused by the checkpoint. Its revision cannot
    // distinguish the user's pause from the scheduled wait.
    assert_eq!(h.call("modes.get", session.clone()).await.unwrap(), before);
    h.mode_events();
    let result = h.call("goals.resumeDue", request).await.unwrap();
    assert_eq!(result["continue"], false);
    assert_eq!(h.call("modes.get", session).await.unwrap(), before);
    assert!(h.mode_events().is_empty());
}

#[tokio::test]
async fn due_resume_guards_retries_and_late_writes() {
    let mut h = Harness::new("agent");
    let request = due_checkpoint(&h).await;
    h.mode_events();
    for field in ["revision", "lastRunId", "nextDueAt", "dueId"] {
        let mut stale = request.clone();
        stale["expectedDue"][field] = if field == "lastRunId" || field == "dueId" {
            json!("other")
        } else {
            json!(0)
        };
        assert_eq!(
            h.call("goals.resumeDue", stale).await.unwrap()["continue"],
            false
        );
    }
    assert!(h.mode_events().is_empty());
    // A dispatch retry may see the same checkpoint with the run already running.
    for _ in 0..2 {
        assert_eq!(
            h.call("goals.resumeDue", request.clone()).await.unwrap()["continue"],
            true
        );
    }
    let events = h.mode_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["run"]["state"], "running");

    // A newer deadline can have the same goal revision and run.
    let future = crate::db::now_ms() + 60_000;
    h.call(
        "goals.setNextDue",
        json!({"sessionId": h.session_id, "nextDueAt": future}),
    )
    .await
    .unwrap();
    let mut early = request.clone();
    early["expectedDue"]["nextDueAt"] = json!(future);
    assert_eq!(
        h.call("goals.resumeDue", early).await.unwrap()["continue"],
        false
    );
    for next in [Value::Null, json!(2)] {
        let mut write = request.clone();
        write["nextDueAt"] = next;
        let error = h.call("goals.setNextDue", write).await.unwrap_err();
        assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    }
    let mut pause = request;
    pause["status"] = json!("paused");
    pause["expectedRevision"] = pause["expectedDue"]["revision"].clone();
    let error = h.call("goals.setStatus", pause).await.unwrap_err();
    assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(goal["goal"]["status"], "active");
    assert_eq!(goal["goal"]["nextDueAt"], future);
}

#[tokio::test]
async fn due_resume_pause_before_claim_blocks_the_turn_and_retry() {
    let h = Harness::new("agent");
    let mut request = due_checkpoint(&h).await;
    let session = json!({"sessionId": h.session_id});
    let resume = h.call("goals.resumeDue", request.clone()).await.unwrap();
    assert_eq!(resume["continue"], true);
    h.call("goals.setStatus", json!({
        "sessionId": h.session_id, "status": "paused", "expectedRevision": request["expectedDue"]["revision"]
    })).await.unwrap();
    // Even a fresh run revision must not claim a turn after the user's pause.
    let current = h.call("modes.get", session.clone()).await.unwrap();
    let claim = h
        .call(
            "modes.claimTurn",
            json!({
                "sessionId": h.session_id, "runId": current["run"]["id"], "turnId": "t2",
                "expectedRevision": current["run"]["revision"], "origin": "host"
            }),
        )
        .await
        .unwrap();
    assert_eq!(claim["claimed"], false);
    request["nextDueAt"] = json!(2);
    let error = h.call("goals.setNextDue", request).await.unwrap_err();
    assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    let goal = h.call("goals.get", session).await.unwrap();
    assert!(goal["goal"]["nextDueAt"].is_null());
}

#[tokio::test]
async fn accepted_due_cleanup_survives_metadata_edit_and_restart() {
    let mut h = Harness::new("agent");
    let request = due_checkpoint(&h).await;
    assert_eq!(
        h.call("goals.resumeDue", request.clone()).await.unwrap()["continue"],
        true
    );
    let current = h
        .call("modes.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    let claim = h
        .call(
            "modes.claimTurn",
            json!({
                "sessionId": h.session_id, "runId": current["run"]["id"], "turnId": "t2",
                "expectedRevision": current["run"]["revision"], "origin": "host"
            }),
        )
        .await
        .unwrap();
    assert_eq!(claim["claimed"], true);
    let edited = h
        .call(
            "goals.update",
            json!({
                "sessionId": h.session_id, "expectedRevision": request["expectedDue"]["revision"],
                "objective": "Edited objective", "maxTurns": 50,
            }),
        )
        .await
        .unwrap();
    assert_eq!(edited["goal"]["dueId"], request["expectedDue"]["dueId"]);
    assert_eq!(edited["goal"]["nextDueAt"], 1);
    let mut clear = request.clone();
    clear["nextDueAt"] = Value::Null;
    assert_eq!(
        error_code(&h.call("goals.setNextDue", clear.clone()).await.unwrap_err()),
        "GOAL_REVISION_CONFLICT"
    );
    clear["expectedDue"]["revision"] = edited["goal"]["revision"].clone();
    let cleared = h.call("goals.setNextDue", clear).await.unwrap();
    assert!(cleared["goal"]["nextDueAt"].is_null());
    assert!(cleared["goal"]["dueId"].is_null());
    // Restart from the actual persisted database while the accepted turn was
    // in progress. Startup must park it, not resurrect the deadline.
    drop(h.state);
    let mut restarted = AppState::open(&h.data_dir).unwrap();
    restarted.handshook = true;
    h.state = Arc::new(Mutex::new(restarted));
    let goals = h.call("goals.due", json!({})).await.unwrap();
    assert_eq!(goals["goals"], json!([]));
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(goal["goal"]["status"], "paused");
    assert_eq!(goal["goal"]["objective"], "Edited objective");
    assert_eq!(goal["goal"]["maxTurns"], 50);
}

#[tokio::test]
async fn replacing_the_same_deadline_and_run_invalidates_old_identity() {
    let h = Harness::new("agent");
    let request = due_checkpoint(&h).await;
    let replacement = h
        .call(
            "goals.setNextDue",
            json!({
                "sessionId": h.session_id, "nextDueAt": 1,
            }),
        )
        .await
        .unwrap();
    let goal = &replacement["goal"];
    assert_eq!(goal["revision"], request["expectedDue"]["revision"]);
    assert_eq!(goal["lastRunId"], request["expectedDue"]["lastRunId"]);
    assert_ne!(goal["dueId"], request["expectedDue"]["dueId"]);
    assert_eq!(
        h.call("goals.resumeDue", request.clone()).await.unwrap()["continue"],
        false
    );
    let mut clear = request;
    clear["nextDueAt"] = Value::Null;
    assert_eq!(
        error_code(&h.call("goals.setNextDue", clear).await.unwrap_err()),
        "GOAL_REVISION_CONFLICT"
    );
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(goal["goal"]["nextDueAt"], 1);
}
