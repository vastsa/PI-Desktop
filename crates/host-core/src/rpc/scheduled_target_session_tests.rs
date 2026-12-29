use super::*;

fn finish(st: &AppState, run: &Value) {
    handle(
        st,
        "scheduled.finishRun",
        json!({"runId": run["runId"].as_str().unwrap(), "status": "completed"}),
    )
    .unwrap();
}

#[tokio::test]
async fn target_session_persists_routes_without_creating_extra_session_and_stays_in_sidebar() {
    let dir = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let workspace = st.workspace.set(project.path()).path;

    let user_session = sessions::create_session(
        &st.db,
        Some("Working chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(workspace.clone()),
    )
    .unwrap();

    let created = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Hourly check",
            "prompt": "Check status",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": workspace,
            "sessionMode": "reuse",
            "targetSessionId": user_session.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let task_id = created["id"].as_str().unwrap();
    assert_eq!(created["targetSessionId"], json!(user_session.id));

    let listed = handle(&st, "scheduled.list", json!({})).unwrap();
    let found = listed["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == json!(task_id))
        .unwrap();
    assert_eq!(found["targetSessionId"], json!(user_session.id));

    let before_count = sessions::list_sessions(&st.db).unwrap().len();
    let run1 = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_eq!(run1["sessionId"], json!(user_session.id));
    assert_eq!(
        sessions::list_sessions(&st.db).unwrap().len(),
        before_count,
        "targeting an existing session must not create a spare scheduler session"
    );
    finish(&st, &run1);

    let run2 = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_eq!(run2["sessionId"], json!(user_session.id));
    finish(&st, &run2);

    // Targeted user session remains visible in sidebar and search (not hidden as scheduled_run).
    let summary = sessions::list_sessions(&st.db)
        .unwrap()
        .into_iter()
        .find(|s| s.id == user_session.id)
        .unwrap();
    assert!(
        !summary.scheduled_run,
        "a targeted existing user session must stay visible in the sidebar"
    );
    let search = crate::session_search::search(&st.db, "Working chat", 0, 20).unwrap();
    let hit = search
        .hits
        .iter()
        .find(|h| h.session.id == user_session.id)
        .expect("search finds targeted user session");
    assert!(!hit.session.scheduled_run);

    // Run history still links to the targeted session.
    let runs = scheduled::list_runs(&st.db, Some(task_id), 10).unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(
        runs[0].session_id.as_deref(),
        Some(user_session.id.as_str())
    );

    // Clearing targetSessionId persists removal and returns to Auto (scheduler-owned session).
    let cleared = handle(
        &st,
        "scheduled.update",
        json!({"id": task_id, "targetSessionId": null}),
    )
    .unwrap()["task"]
        .clone();
    assert!(cleared.get("targetSessionId").is_none());

    let auto_run = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_ne!(
        auto_run["sessionId"],
        json!(user_session.id),
        "clearing targetSessionId returns to a scheduler-owned session instead of reusing the user chat"
    );
    finish(&st, &auto_run);

    let auto_summary = sessions::list_sessions(&st.db)
        .unwrap()
        .into_iter()
        .find(|s| s.id == auto_run["sessionId"].as_str().unwrap())
        .unwrap();
    assert!(auto_summary.scheduled_run);
}

#[tokio::test]
async fn target_session_fallback_on_delete_workspace_mismatch_per_run_and_scoped_rpc() {
    let dir = tempfile::tempdir().unwrap();
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let path_a = st.workspace.set(project_a.path()).path;
    let path_b = st.workspace.set(project_b.path()).path;

    let session_a = sessions::create_session(
        &st.db,
        Some("Project A chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(path_a.clone()),
    )
    .unwrap();
    let session_b = sessions::create_session(
        &st.db,
        Some("Project B chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(path_b.clone()),
    )
    .unwrap();

    // Invalid targetSessionId values are refused.
    assert!(handle(
        &st,
        "scheduled.create",
        json!({"title":"Bad","prompt":"Check","cadence":"manual","schedule":null,"targetSessionId":""}),
    )
    .is_err());
    assert!(handle(
        &st,
        "scheduled.create",
        json!({"title":"Bad","prompt":"Check","cadence":"manual","schedule":null,"targetSessionId":123}),
    )
    .is_err());

    // Workspace-scoped RPC (mobile/LAN/tools) cannot target a session in another workspace.
    assert!(handle_in_workspace(
        &st,
        "scheduled.create",
        json!({
            "title": "Cross workspace",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "sessionMode": "reuse",
            "targetSessionId": session_b.id
        }),
        Some(path_a.clone()),
    )
    .is_err());

    // perRun ignores targetSessionId and opens a fresh session.
    let per_run = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Per run",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": path_a,
            "sessionMode": "perRun",
            "targetSessionId": session_a.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let per_run_exec = handle(&st, "scheduled.run", json!({"id": per_run["id"]})).unwrap();
    assert_ne!(per_run_exec["sessionId"], json!(session_a.id));
    finish(&st, &per_run_exec);

    // Cross-workspace target in reuse mode falls back to Auto in task's workspace.
    let cross_task = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Workspace A task",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": path_a,
            "sessionMode": "reuse",
            "targetSessionId": session_b.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let cross_run = handle(&st, "scheduled.run", json!({"id": cross_task["id"]})).unwrap();
    assert_ne!(
        cross_run["sessionId"],
        json!(session_b.id),
        "must never deliver a run into a session from another workspace"
    );
    let fallback_session =
        sessions::session_summary(&st.db, cross_run["sessionId"].as_str().unwrap())
            .unwrap()
            .unwrap();
    assert_eq!(
        fallback_session
            .project_path
            .as_deref()
            .and_then(crate::db::canonical_project_path),
        crate::db::canonical_project_path(&path_a)
    );
    finish(&st, &cross_run);

    // Deleting the target session falls back safely to Auto.
    let task = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Delete fallback",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": path_a,
            "sessionMode": "reuse",
            "targetSessionId": session_a.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let task_id = task["id"].as_str().unwrap();
    let first = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_eq!(first["sessionId"], json!(session_a.id));
    finish(&st, &first);

    sessions::delete_session(&st.db, &session_a.id).unwrap();
    let after_delete = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_ne!(after_delete["sessionId"], json!(session_a.id));
    finish(&st, &after_delete);
}
