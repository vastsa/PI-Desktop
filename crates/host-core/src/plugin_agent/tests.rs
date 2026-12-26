use std::sync::Arc;

use tempfile::{tempdir, TempDir};
use tokio::sync::{mpsc, Mutex};

use super::*;
use crate::{rpc, sessions, transcripts};

struct Host {
    dir: TempDir,
    state: Arc<Mutex<AppState>>,
}

impl Host {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let mut state = AppState::open(dir.path()).unwrap();
        state.handshook = true;
        for (id, grants) in [
            ("test.agent", vec![RUN_PERMISSION, "agent.run.mcp"]),
            ("test.other", vec![RUN_PERMISSION]),
            ("test.complete", vec!["agent.complete", SAVE_PERMISSION]),
        ] {
            let root = dir.path().join(id);
            fs::create_dir(&root).unwrap();
            fs::write(root.join("main.js"), "").unwrap();
            fs::write(
                root.join("manifest.json"),
                json!({
                    "schemaVersion": 1, "id": id, "name": "Test plugin", "version": "0.1.0",
                    "main": "main.js", "permissions": grants,
                })
                .to_string(),
            )
            .unwrap();
            state.plugins.load_dev(root.to_str().unwrap()).unwrap();
        }
        Self {
            dir,
            state: Arc::new(Mutex::new(state)),
        }
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let (tx, _) = mpsc::unbounded_channel();
        rpc::handle_request(self.state.clone(), method, params, tx)
            .await
            .map_err(|error| error.message)
    }

    async fn begin(&self, plugin: &str, names: &[&str]) -> Value {
        let run_id = Uuid::new_v4();
        let response = self
            .rpc(
                "pluginAgent.begin",
                json!({
                    "runId": run_id, "pluginId": plugin, "tools": names,
                }),
            )
            .await
            .unwrap();
        json!({"runId": run_id, "pluginId": plugin, "token": response["token"]})
    }

    async fn tool(&self, run: &Value, name: &str, args: Value) -> Result<Value, String> {
        let mut params = run.clone();
        params["name"] = json!(name);
        params["args"] = args;
        self.rpc("pluginAgent.execute", params).await
    }

    async fn workspace(&self, run: &Value) -> PathBuf {
        let id: Uuid = serde_json::from_value(run["runId"].clone()).unwrap();
        self.state.lock().await.plugin_agent_runs.0[&id]
            .workspace
            .as_ref()
            .unwrap()
            .0
            .clone()
    }
}

#[tokio::test]
async fn rpc_files_are_opt_in_isolated_and_leave_no_conversation() {
    let host = Host::new();
    assert!(host
        .rpc(
            "pluginAgent.begin",
            json!({
                "runId": "../not-a-uuid", "pluginId": "test.agent", "tools": [],
            })
        )
        .await
        .unwrap_err()
        .starts_with("INVALID_PARAMS"));
    for (plugin, names) in [("test.complete", vec![]), ("test.agent", vec!["Bash"])] {
        assert!(host
            .rpc(
                "pluginAgent.begin",
                json!({
                    "runId": Uuid::new_v4(), "pluginId": plugin, "tools": names,
                })
            )
            .await
            .unwrap_err()
            .starts_with("PERMISSION_DENIED"));
    }
    let inert = host.begin("test.agent", &[]).await;
    assert!(host
        .tool(&inert, "Read", json!({"path":"note.txt"}))
        .await
        .is_err());
    assert!(!workspace_base(host.dir.path()).unwrap().exists());
    let a = host.begin("test.agent", files::NAMES).await;
    let b = host.begin("test.agent", &["Read"]).await;
    let path = "nested/note.txt";
    host.tool(&a, "Write", json!({"path":path,"content":"a needle\n"}))
        .await
        .unwrap();
    host.tool(
        &a,
        "Edit",
        json!({"path":path,"old_string":"a needle","new_string":"two needles"}),
    )
    .await
    .unwrap();
    assert_eq!(
        host.tool(&a, "Read", json!({"path":path})).await.unwrap()["text"],
        "two needles\n"
    );
    assert_eq!(
        host.tool(&a, "Glob", json!({"pattern":"**/*.txt"}))
            .await
            .unwrap()["text"],
        "nested/note.txt\n"
    );
    assert_eq!(
        host.tool(&a, "Grep", json!({"pattern":"needle","path":"nested"}))
            .await
            .unwrap()["text"],
        "nested/note.txt:1: two needles\n"
    );
    assert!(host
        .tool(&b, "Read", json!({"path":path}))
        .await
        .unwrap_err()
        .starts_with("NOT_FOUND"));
    for denied in [
        "../data",
        "nested/../note.txt",
        "/absolute",
        "C:relative",
        "dir\\..\\data",
        "data:stream",
        "CON.txt",
    ] {
        assert!(host
            .tool(&a, "Write", json!({"path":denied,"content":"bad"}))
            .await
            .is_err());
    }
    let mut impersonator = a.clone();
    impersonator["pluginId"] = json!("test.other");
    assert!(host.rpc("pluginAgent.end", impersonator).await.is_err());
    let mut invalid_token = a.clone();
    invalid_token["token"] = json!(Uuid::new_v4());
    assert!(host
        .tool(&invalid_token, "Read", json!({"path":path}))
        .await
        .is_err());
    let workspace = host.workspace(&a).await;
    let outside = host.dir.path().join("outside.txt");
    fs::write(&outside, "outside").unwrap();
    fs::hard_link(&outside, workspace.join("linked.txt")).unwrap();
    assert!(host
        .tool(&a, "Read", json!({"path":"linked.txt"}))
        .await
        .is_err());
    assert!(host
        .tool(&a, "Write", json!({"path":"linked.txt","content":"oops"}))
        .await
        .is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(host.dir.path(), workspace.join("escape")).unwrap();
        assert!(host
            .tool(&a, "Read", json!({"path":"escape/outside.txt"}))
            .await
            .is_err());
        assert!(host
            .tool(&a, "Glob", json!({"path":"escape","pattern":"*"}))
            .await
            .is_err());
    }
    host.rpc("pluginAgent.end", a.clone()).await.unwrap();
    assert!(!workspace.exists());
    assert!(host.tool(&a, "Read", json!({"path":path})).await.is_err());
    assert_eq!(fs::read_to_string(outside).unwrap(), "outside");
    let state = host.state.lock().await;
    assert!(sessions::list_sessions(&state.db).unwrap().is_empty());
    let projects: u32 = state
        .db
        .conn()
        .query_row("SELECT count(*) FROM projects", [], |row| row.get(0))
        .unwrap();
    assert_eq!(projects, 0);
}

#[tokio::test]
async fn retained_chat_is_authorized_atomic_idempotent_and_reopens() {
    let host = Host::new();
    let run = host.begin("test.agent", &[]).await;
    let mut save = run.clone();
    save["messages"] = json!([{"role":"user","content":"Question"}]);
    save["text"] = json!("Answer");
    save["toolNames"] = json!(["Read", "Read", "plugin_other_lookup"]);
    save["stopReason"] = json!("completed");
    assert!(host
        .rpc("pluginAgent.save", save.clone())
        .await
        .unwrap_err()
        .contains(SAVE_PERMISSION));
    host.rpc(
        "plugins.grantPermissions",
        json!({"id":"test.agent","permissions":[SAVE_PERMISSION]}),
    )
    .await
    .unwrap();
    // Inject a failure after the session and messages were inserted into the
    // transaction; neither the rows nor the transcript may survive it.
    host.state.lock().await.db.conn().execute_batch("CREATE TRIGGER fail_saved_chat BEFORE INSERT ON session_import_origins BEGIN SELECT RAISE(ABORT, 'injected save failure'); END;").unwrap();
    assert!(host
        .rpc("pluginAgent.save", save.clone())
        .await
        .unwrap_err()
        .contains("injected save failure"));
    {
        let state = host.state.lock().await;
        assert!(sessions::list_sessions(&state.db).unwrap().is_empty());
        assert!(transcripts::list_transcript_sessions(&state.data_dir)
            .unwrap()
            .is_empty());
        state
            .db
            .conn()
            .execute_batch("DROP TRIGGER fail_saved_chat;")
            .unwrap();
    }
    let mut invalid = save.clone();
    invalid["messages"][0]["role"] = json!("system");
    assert!(host
        .rpc("pluginAgent.save", invalid)
        .await
        .unwrap_err()
        .starts_with("INVALID_PARAMS"));
    let saved = host.rpc("pluginAgent.save", save.clone()).await.unwrap();
    assert_eq!(
        host.rpc("pluginAgent.save", save.clone()).await.unwrap(),
        saved
    );
    host.rpc("pluginAgent.end", run).await.unwrap();
    assert!(host.rpc("pluginAgent.save", save).await.is_err());
    let id = saved["sessionId"].as_str().unwrap();
    drop(host.state);
    let reopened = AppState::open(host.dir.path()).unwrap();
    assert_eq!(sessions::list_sessions(&reopened.db).unwrap().len(), 1);
    let detail = sessions::get_session(&reopened.db, id).unwrap().unwrap();
    assert!(detail.summary.project_path.is_none());
    assert_eq!(detail.messages.len(), 2);
    let view = serde_json::to_value(detail).unwrap();
    assert!(view.to_string().contains("Question"));
    assert!(view.to_string().contains("Answer"));
    let summary: String = reopened
        .db
        .conn()
        .query_row(
            "SELECT origin_json FROM session_import_origins WHERE session_id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&summary).unwrap(),
        json!({
            "toolNames": ["Read", "plugin_other_lookup"], "stopReason": "completed",
        })
    );
}

#[tokio::test]
async fn revocation_expiry_shutdown_and_restart_clean_runs() {
    let host = Host::new();
    let run = host.begin("test.agent", &["Write"]).await;
    host.tool(&run, "Write", json!({"path":"a","content":"first"}))
        .await
        .unwrap();
    let workspace = host.workspace(&run).await;
    host.rpc(
        "plugins.revokePermissions",
        json!({"id":"test.agent","permissions":[RUN_PERMISSION]}),
    )
    .await
    .unwrap();
    assert!(!workspace.exists());
    assert!(host
        .state
        .lock()
        .await
        .plugins
        .get("test.agent")
        .unwrap()
        .permissions
        .contains(&"agent.run.mcp".to_owned()));
    host.rpc(
        "plugins.grantPermissions",
        json!({"id":"test.agent","permissions":[RUN_PERMISSION]}),
    )
    .await
    .unwrap();
    assert!(host
        .tool(&run, "Write", json!({"path":"b","content":"stale"}))
        .await
        .is_err());

    let expired = host.begin("test.agent", &["Write"]).await;
    host.tool(&expired, "Write", json!({"path":"a","content":"expired"}))
        .await
        .unwrap();
    let workspace = host.workspace(&expired).await;
    let id: Uuid = serde_json::from_value(expired["runId"].clone()).unwrap();
    {
        let mut s = host.state.lock().await;
        s.plugin_agent_runs.0.get_mut(&id).unwrap().expires = Instant::now();
        s.prune_plugin_agent_runs();
    }
    assert!(!workspace.exists());
    let active = host.begin("test.agent", &["Write"]).await;
    host.tool(&active, "Write", json!({"path":"a","content":"shutdown"}))
        .await
        .unwrap();
    let workspace = host.workspace(&active).await;
    host.state.lock().await.shutdown();
    assert!(!workspace.exists());

    let orphan = workspace_base(host.dir.path())
        .unwrap()
        .join(Uuid::new_v4().to_string());
    fs::create_dir(&orphan).unwrap();
    fs::write(orphan.join("crashed-run-data"), "crash").unwrap();
    let interrupted = Uuid::new_v4().to_string();
    {
        let state = host.state.lock().await;
        mark_pending(&state.db, &interrupted).unwrap();
        transcripts::write_transcript(&state.data_dir, &interrupted, "2026-12-01T00:00:00Z", &[])
            .unwrap();
    }
    drop(host.state);
    let reopened = AppState::open(host.dir.path()).unwrap();
    assert!(!orphan.exists());
    assert!(sessions::list_sessions(&reopened.db).unwrap().is_empty());
    assert!(transcripts::list_transcript_sessions(&reopened.data_dir)
        .unwrap()
        .is_empty());
}
