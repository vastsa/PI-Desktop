use super::*;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;

fn open_state(path: &std::path::Path) -> State {
    let mut st = AppState::open(path).unwrap();
    st.handshook = true;
    Arc::new(Mutex::new(st))
}

async fn request(state: &State, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    super::super::handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

async fn call(state: &State, method: &str, params: Value) -> Value {
    request(state, method, params).await.unwrap()
}

async fn seed_legacy_settings(state: &State) {
    state
        .lock()
        .await
        .db
        .set_setting(
            "app",
            &json!({
                "scheduledTasksEnabled":false, "sidebarModules":{"scheduled":false},
                "defaultPermissionMode":"auto", "theme":"dark", "transcriptDisplayMode":"flat",
                "sidebarRecentSessionsFoldable":false, "radialMenu":{}, "smoothStreaming":false,
                "autoCollapseSettledGroups":false, "sidebarRunningRail":true,
                "recentSessionsPageSize":20
            }),
        )
        .unwrap();
}

fn scheduled_names(definitions: &Value) -> Vec<&str> {
    definitions["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .filter(|name| name.starts_with("ScheduledTask"))
        .collect()
}

async fn tool(state: &State, session: &str, name: &str, args: Value) -> Value {
    call(
        state,
        "tools.execute",
        json!({"sessionId":session,"toolCallId":name,"toolName":name,"args":args,"mode":"agent"}),
    )
    .await
}

#[tokio::test]
async fn legacy_scheduled_import_preserves_the_pre_ptc_effective_mode() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let state = open_state(dir.path());
    let payload = json!({"tasks": [
        {"id":"direct", "prompt":"Old", "mode":"ptc"},
        {"id":"alias", "prompt":"Old", "operatingMode":"ptc"},
        {"id":"nested", "prompt":"Old", "configJson":{"operatingMode":"ptc"}},
        {"id":"string", "prompt":"Old", "config_json":"{\"mode\":\"ptc\"}"},
        {"id":"plan", "prompt":"Plan", "mode":"plan", "config":{"mode":"ptc"}}
    ]});
    let imported = call(&state, "scheduled.import", payload.clone()).await;
    assert_eq!(imported["imported"], 5);
    let listed = call(&state, "scheduled.list", json!({})).await;
    let tasks = listed["tasks"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("missing scheduled tasks"))?;
    assert_eq!(tasks.len(), 5);
    for task in tasks {
        let expected = if task["id"] == "plan" {
            "plan"
        } else {
            "agent"
        };
        assert_eq!(task["mode"], expected, "{}", task["id"]);
    }
    let update = json!({"id":"direct", "mode":"ptc"});
    let updated = call(&state, "scheduled.update", update).await;
    assert_eq!(updated["task"]["mode"], "ptc");
    let repeated = call(&state, "scheduled.import", payload).await;
    assert_eq!(repeated["imported"], 0);
    let session = run_and_finish(&state, &updated["task"]["id"], false).await;
    assert_eq!(session["mode"], "ptc");
    Ok(())
}

async fn run_and_finish(state: &State, id: &Value, automatic: bool) -> Value {
    let run = call(
        state,
        "scheduled.run",
        json!({"id":id,"automatic":automatic}),
    )
    .await;
    let saved = call(state, "session.get", json!({"id":run["sessionId"]})).await;
    let finished = call(state, "scheduled.finishRun", json!({"runId":run["runId"]})).await;
    assert_eq!(finished["ok"], true);
    saved["session"].clone()
}

#[tokio::test]
async fn scheduled_ptc_due_run_only_reuses_builtin_ptc_sessions() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let state = open_state(dir.path());
    let created = call(
        &state,
        "scheduled.create",
        json!({"prompt":"Review","cadence":"hourly","enabled":true,"mode":"ptc",
               "sessionMode":"reuse","schedule":{"hour":0,"minute":0,"weekday":0}}),
    )
    .await;
    let id = &created["task"]["id"];
    state.lock().await.db.conn().execute(
        "UPDATE scheduled_tasks SET config_json = json_set(config_json, '$.nextRunAt', ?1) WHERE id = ?2",
        rusqlite::params![crate::db::now_ms() - 1_000, id.as_str()],
    )?;
    let first = run_and_finish(&state, id, true).await;
    assert_eq!(first["mode"], "ptc");
    assert_eq!(first["permissionMode"], "ask");
    assert_eq!(run_and_finish(&state, id, false).await["id"], first["id"]);

    call(
        &state,
        "session.configure",
        json!({"id":first["id"],"mode":"agent"}),
    )
    .await;
    let replacement = run_and_finish(&state, id, false).await;
    assert_ne!(replacement["id"], first["id"]);
    assert_eq!(replacement["mode"], "ptc");
    let original = call(&state, "session.get", json!({"id":first["id"]})).await;
    assert_eq!(original["session"]["mode"], "agent");

    state.lock().await.db.conn().execute(
        "UPDATE sessions SET mode_snapshot_hash = 'legacy' WHERE id = ?1",
        [replacement["id"].as_str()],
    )?;
    let builtin = run_and_finish(&state, id, false).await;
    assert_ne!(builtin["id"], replacement["id"]);
    assert_eq!(builtin["mode"], "ptc");
    Ok(())
}

#[tokio::test]
async fn scheduled_mode_changes_never_revive_older_reuse_sessions() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let state = open_state(dir.path());
    let created = call(
        &state,
        "scheduled.create",
        json!({"prompt":"Review","cadence":"manual","sessionMode":"reuse"}),
    )
    .await;
    let id = &created["task"]["id"];
    let first = run_and_finish(&state, id, false).await;
    assert_eq!(first["mode"], "agent");
    call(&state, "scheduled.update", json!({"id":id,"mode":"ptc"})).await;
    let second = run_and_finish(&state, id, false).await;
    assert_ne!(second["id"], first["id"]);
    assert_eq!(second["mode"], "ptc");
    call(&state, "scheduled.update", json!({"id":id,"mode":"agent"})).await;
    let third = run_and_finish(&state, id, false).await;
    assert_ne!(third["id"], first["id"]);
    assert_ne!(third["id"], second["id"]);
    assert_eq!(third["mode"], "agent");
    call(&state, "session.delete", json!({"id":third["id"]})).await;
    call(&state, "scheduled.update", json!({"id":id,"mode":"ptc"})).await;
    let fourth = run_and_finish(&state, id, false).await;
    assert_ne!(fourth["id"], second["id"]);
    assert_eq!(fourth["mode"], "ptc");
    Ok(())
}

#[tokio::test]
async fn scheduled_settings_retired_writes_are_atomic_and_legacy_reads_preserve_other_fields() {
    let dir = tempfile::tempdir().unwrap();
    let state = open_state(dir.path());
    seed_legacy_settings(&state).await;
    let before = call(&state, "settings.get", json!({})).await;
    assert_eq!(before["theme"], "dark");
    assert_eq!(before["transcriptDisplayMode"], "fully-folded");
    for key in [
        "scheduledTasksEnabled",
        "radialMenu",
        "sidebarRunningRail",
        "sidebarRecentSessionsFoldable",
        "smoothStreaming",
        "autoCollapseSettledGroups",
        "recentSessionsPageSize",
        "transcriptDisplayMode",
    ] {
        let value = match key {
            "transcriptDisplayMode" => json!("flat"),
            "radialMenu" => json!({}),
            _ => json!(false),
        };
        if key != "transcriptDisplayMode" {
            assert!(before.get(key).is_none());
        }
        let error = request(&state, "settings.set", json!({(key):value,"theme":"light"}))
            .await
            .unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
        assert_eq!(call(&state, "settings.get", json!({})).await, before);
    }
    call(&state, "settings.set", json!({"theme":"light"})).await;
    let saved = call(&state, "settings.get", json!({})).await;
    assert_eq!(saved["theme"], "light");
    assert_eq!(saved["sidebarModules"]["scheduled"], false);
}

#[tokio::test]
async fn scheduled_settings_legacy_opt_out_does_not_block_manual_runs_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let state = open_state(dir.path());
    let task = call(
        &state,
        "scheduled.create",
        json!({"title":"Keep","prompt":"Review","cadence":"manual","schedule":null}),
    )
    .await["task"]
        .clone();
    call(
        &state,
        "scheduled.create",
        json!({"prompt":"Paused","cadence":"manual","schedule":null,"enabled":false}),
    )
    .await;
    let before = call(&state, "scheduled.list", json!({})).await;
    seed_legacy_settings(&state).await;
    drop(state);
    let state = open_state(dir.path());
    assert_eq!(call(&state, "scheduled.list", json!({})).await, before);
    assert_eq!(
        scheduled_names(&call(&state, "tools.list", json!({})).await).len(),
        4
    );
    let run = call(&state, "scheduled.run", json!({"id":task["id"]})).await;
    assert_eq!(run["task"]["id"], task["id"]);
    assert_eq!(run["task"]["enabled"], true);
    assert!(call(&state, "scheduled.list", json!({})).await["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|task| task["prompt"] == "Paused" && task["enabled"] == false));
}

#[tokio::test]
async fn scheduled_settings_hidden_module_does_not_block_due_work() {
    let dir = tempfile::tempdir().unwrap();
    let state = open_state(dir.path());
    let mut tasks = Vec::new();
    for (title, enabled, age) in [
        ("Due", true, 1_000),
        ("Missed", true, 120_000),
        ("Paused", false, 1_000),
    ] {
        let task = call(
            &state,
            "scheduled.create",
            json!({"title":title,"prompt":"Review","cadence":"hourly","enabled":enabled,
                   "schedule":{"hour":0,"minute":0,"weekday":0}}),
        )
        .await["task"]
            .clone();
        state.lock().await.db.conn().execute(
            "UPDATE scheduled_tasks SET config_json = json_set(config_json, '$.nextRunAt', ?1) WHERE id = ?2",
            rusqlite::params![crate::db::now_ms() - age, task["id"].as_str().unwrap()],
        ).unwrap();
        tasks.push(task);
    }
    let before = call(&state, "scheduled.list", json!({})).await;
    seed_legacy_settings(&state).await;
    let due = call(&state, "scheduled.due", json!({})).await;
    assert_eq!(due["ids"], json!([tasks[0]["id"]]));
    let run = call(
        &state,
        "scheduled.run",
        json!({"id":tasks[0]["id"],"automatic":true}),
    )
    .await;
    assert!(run["sessionId"].is_string());
    assert_ne!(
        run["task"]["nextRunAt"],
        before["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|task| task["id"] == tasks[0]["id"])
            .unwrap()["nextRunAt"]
    );
    assert_eq!(run["task"]["enabled"], true);
}

#[tokio::test]
async fn scheduled_settings_legacy_opt_out_keeps_tools_available() {
    let dir = tempfile::tempdir().unwrap();
    let state = open_state(dir.path());
    seed_legacy_settings(&state).await;
    let session = {
        let st = state.lock().await;
        sessions::create_session(&st.db, None, Some("agent".into()), None, None, None)
            .unwrap()
            .id
    };
    assert_eq!(
        scheduled_names(&call(&state, "tools.list", json!({})).await).len(),
        4
    );
    let created = tool(
        &state,
        &session,
        "ScheduledTaskCreate",
        json!({"title":"Keep","prompt":"Review","cadence":"manual"}),
    )
    .await;
    assert_eq!(created["ok"], true, "{created}");
    let id = &created["content"]["task"]["id"];
    assert_eq!(
        tool(&state, &session, "ScheduledTaskList", json!({})).await["ok"],
        true
    );
    let before = call(&state, "scheduled.list", json!({})).await;
    assert_eq!(
        tool(&state, &session, "ScheduledTaskList", json!({})).await["content"],
        before
    );
    assert_eq!(
        tool(&state, &session, "ScheduledTaskDelete", json!({"id":id})).await["ok"],
        true
    );
}

#[tokio::test]
async fn scheduled_settings_hidden_module_keeps_import_history_and_in_flight_completion_available()
{
    let dir = tempfile::tempdir().unwrap();
    let state = open_state(dir.path());
    let task = call(
        &state,
        "scheduled.create",
        json!({"prompt":"Review","cadence":"manual","schedule":null}),
    )
    .await["task"]
        .clone();
    let run = call(&state, "scheduled.run", json!({"id":task["id"]})).await;
    let task_before = call(&state, "scheduled.list", json!({})).await;
    call(
        &state,
        "settings.set",
        json!({"sidebarModules":{"scheduled":false}}),
    )
    .await;
    assert_eq!(
        call(
            &state,
            "scheduled.finishRun",
            json!({"runId":run["runId"],"status":"completed"})
        )
        .await["ok"],
        true
    );
    let history = call(&state, "scheduled.listRuns", json!({"taskId":task["id"]})).await;
    assert_eq!(history["runs"][0]["status"], "completed");
    assert_eq!(history["runs"][0]["sessionId"], run["sessionId"]);
    assert_eq!(call(&state, "scheduled.list", json!({})).await, task_before);
    assert_eq!(call(&state, "scheduled.import", json!({"tasks":[{"id":"legacy","prompt":"Keep imported","cadence":"manual","enabled":false}]})).await["imported"], 1);
    assert_eq!(
        call(&state, "scheduled.list", json!({})).await["tasks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    drop(state);
    let state = open_state(dir.path());
    assert_eq!(
        call(&state, "scheduled.listRuns", json!({"taskId":task["id"]})).await,
        history
    );
}
