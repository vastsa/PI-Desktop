use super::*;

/// A resumed goal has no deadline left and its run no turn, so the answer of
/// `goals.setStatus` is the only thing that can tell Main to start one.
#[tokio::test]
async fn resuming_a_goal_whose_run_no_turn_holds_asks_main_to_continue_it() {
    let h = Harness::new("agent");
    h.configure("goal", Some(goal_definition())).await.unwrap();
    let started = h.start("t1").await;
    let run = started["run"]["id"].as_str().unwrap();
    h.call(
        "goals.start",
        json!({"sessionId": h.session_id, "objective": "Make the suite pass"}),
    )
    .await
    .unwrap();
    // The model checkpoints and its turn ends: the run is paused and the
    // resumption is 30 minutes out.
    h.call(
        "goals.checkpoint",
        json!({
            "sessionId": h.session_id, "runId": run, "turnId": "t1",
            "note": "waiting for the build", "resumeInMinutes": 30,
        }),
    )
    .await
    .unwrap();
    h.call("modes.settleTurn", json!({
        "sessionId": h.session_id, "runId": run, "turnId": "t1", "tokens": 7, "outcome": "completed",
    }))
    .await
    .unwrap();

    // The user pauses the goal and resumes it before the resumption is due.
    let goal = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap()["goal"]
        .clone();
    let paused = h
        .call(
            "goals.setStatus",
            json!({
                "sessionId": h.session_id, "status": "paused", "expectedRevision": goal["revision"],
            }),
        )
        .await
        .unwrap();
    assert_ne!(paused["continue"], json!(true), "a pause continues nothing");
    let resumed = h
        .call("goals.setStatus", json!({
            "sessionId": h.session_id, "status": "active", "expectedRevision": paused["goal"]["revision"],
        }))
        .await
        .unwrap();
    assert_eq!(resumed["goal"]["status"], "active");
    assert_eq!(
        resumed["goal"]["nextDueAt"],
        Value::Null,
        "the old deadline is not inherited"
    );
    let current = h
        .call("modes.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(
        current["run"]["state"], "running",
        "the goal resumes its run"
    );
    assert!(
        current["run"]["activeTurnId"].is_null(),
        "but no turn holds it"
    );
    assert_eq!(resumed["continue"], true, "nothing else continues the goal");
    let resumed_run = json!({"id":run, "revision":current["run"]["revision"]});
    assert_eq!(resumed["resumedRun"], resumed_run);
    let mut restore = json!({
        "sessionId":h.session_id, "status":"paused", "expectedRevision":resumed["goal"]["revision"],
        "expectedIdleRun":resumed_run
    });
    for field in ["id", "revision"] {
        let mut stale = restore.clone();
        stale["expectedIdleRun"][field] = if field == "id" {
            json!("other")
        } else {
            json!(0)
        };
        let error = h.call("goals.setStatus", stale).await.unwrap_err();
        assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    }
    let mut stale = restore.clone();
    stale["expectedRevision"] = json!(0);
    let error = h.call("goals.setStatus", stale).await.unwrap_err();
    assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    // Setting a new deadline intentionally does not change the revision.
    let scheduled = h
        .call(
            "goals.setNextDue",
            json!({"sessionId": h.session_id, "nextDueAt": 1234}),
        )
        .await
        .unwrap();
    assert_eq!(scheduled["goal"]["revision"], resumed["goal"]["revision"]);
    let error = h
        .call("goals.setStatus", restore.clone())
        .await
        .unwrap_err();
    assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    let unchanged = h
        .call("goals.get", json!({"sessionId": h.session_id}))
        .await
        .unwrap();
    assert_eq!(unchanged["goal"]["status"], "active");
    assert_eq!(unchanged["goal"]["nextDueAt"], 1234);
    h.call(
        "goals.setNextDue",
        json!({"sessionId": h.session_id, "nextDueAt": Value::Null}),
    )
    .await
    .unwrap();
    let restored = h.call("goals.setStatus", restore.clone()).await.unwrap();
    assert_eq!(restored["goal"]["status"], "paused");
    assert_eq!(restored["continue"], false);
    let retried = h.call("goals.setStatus", json!({
        "sessionId":h.session_id, "status":"active", "expectedRevision":restored["goal"]["revision"]
    })).await.unwrap();
    assert_eq!(retried["continue"], true);
    restore["expectedRevision"] = retried["goal"]["revision"].clone();
    restore["expectedIdleRun"] = retried["resumedRun"].clone();
    let claim = h
        .call(
            "modes.claimTurn",
            json!({
                "sessionId": h.session_id, "runId": run, "turnId": "t2", "origin": "host",
                "expectedRevision": retried["resumedRun"]["revision"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(claim["claimed"], true);
    let error = h.call("goals.setStatus", restore).await.unwrap_err();
    assert_eq!(error_code(&error), "GOAL_REVISION_CONFLICT");
    let goal = h
        .call("goals.get", json!({"sessionId":h.session_id}))
        .await
        .unwrap();
    assert_eq!(goal["goal"]["status"], "active");
}
