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
            (
                "test.durable",
                vec![
                    RUN_PERMISSION,
                    durable::SESSION_PERMISSION,
                    project::PROJECT_PERMISSION,
                    project::WRITE_PERMISSION,
                    SAVE_PERMISSION,
                ],
            ),
            (
                "test.reader",
                vec![
                    RUN_PERMISSION,
                    durable::SESSION_PERMISSION,
                    project::PROJECT_PERMISSION,
                ],
            ),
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

impl Host {
    async fn open_run(
        &self,
        plugin: &str,
        agent: &str,
        session: Value,
        scope: Value,
        tools: &[&str],
    ) -> Result<(Value, Value), String> {
        let run_id = Uuid::new_v4();
        let opened = self
            .rpc(
                "pluginAgent.begin",
                json!({
                    "runId": run_id, "pluginId": plugin, "agentId": agent, "tools": tools,
                    "session": session, "scope": scope,
                }),
            )
            .await?;
        let credentials = json!({"runId": run_id, "pluginId": plugin, "token": opened["token"]});
        Ok((credentials, opened))
    }

    async fn save_turn(&self, run: &Value, prompt: &str, reply: &str) -> Result<Value, String> {
        let mut request = run.clone();
        request["messages"] = json!([{"role": "user", "content": prompt}]);
        request["text"] = json!(reply);
        request["toolNames"] = json!([]);
        request["stopReason"] = json!("max_tokens");
        self.rpc("pluginAgent.save", request).await
    }

    async fn project(&self, root: &Path) -> String {
        self.state
            .lock()
            .await
            .db
            .ensure_project(root.to_str().unwrap(), false)
            .unwrap()
            .to_string()
    }
}

#[tokio::test]
async fn uninstall_removes_only_owned_hidden_chats() {
    let host = Host::new();
    for plugin in ["test.durable", "test.reader"] {
        let (run, _) = host
            .open_run(plugin, "bot", json!({"persist": true}), Value::Null, &[])
            .await
            .unwrap();
        host.save_turn(&run, "question", "reply").await.unwrap();
        host.rpc("pluginAgent.end", run).await.unwrap();
    }
    host.rpc("plugins.uninstall", json!({"id":"test.durable"}))
        .await
        .unwrap();
    let state = host.state.lock().await;
    let owners: String = state
        .db
        .conn()
        .query_row(
            "SELECT group_concat(json_extract(value_json, '$.plugin_id')) FROM kv WHERE ns = 'host.plugin-agent.sessions.v1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owners, "test.reader");
}

#[tokio::test]
async fn hidden_chat_continues_after_restart_and_isolated_by_plugin_and_agent() {
    let host = Host::new();
    let plugin = "test.durable";
    let (first, opened) = host
        .open_run(plugin, "bot", json!({"persist": true}), Value::Null, &[])
        .await
        .unwrap();
    let id = opened["sessionId"].clone();
    let resume = json!({"id": id});
    assert_eq!(opened["visible"], false);
    assert_eq!(opened["messages"], json!([]));
    assert_eq!(
        host.rpc("pluginAgent.check", first.clone()).await.unwrap(),
        json!({})
    );
    assert_eq!(
        host.save_turn(&first, "one", "reply one").await.unwrap()["sessionId"],
        id
    );
    assert_eq!(
        host.save_turn(&first, "ignored retry", "ignored")
            .await
            .unwrap()["sessionId"],
        id
    );
    let error = host
        .open_run(plugin, "bot", resume.clone(), Value::Null, &[])
        .await
        .unwrap_err();
    assert!(error.starts_with("CONFLICT"), "{error}");
    for (caller, agent) in [(plugin, "other bot"), ("test.reader", "bot")] {
        let error = host
            .open_run(caller, agent, resume.clone(), Value::Null, &[])
            .await
            .unwrap_err();
        assert!(error.starts_with("PERMISSION_DENIED"), "{error}");
    }
    {
        let mut restarted = AppState::open(host.dir.path()).unwrap();
        restarted.handshook = true;
        restarted
            .plugins
            .load_dev(host.dir.path().join(plugin).to_str().unwrap())
            .unwrap();
        *host.state.lock().await = restarted;
    }
    assert!(host.rpc("pluginAgent.check", first).await.is_err());
    let (second, opened) = host
        .open_run(plugin, "bot", resume.clone(), Value::Null, &[])
        .await
        .unwrap();
    assert_eq!(
        opened["messages"],
        json!([{"role":"user","content":"one"},{"role":"assistant","content":"reply one"}])
    );
    assert_eq!(
        host.save_turn(&second, "two", "reply two").await.unwrap()["sessionId"],
        id
    );
    host.rpc("pluginAgent.end", second).await.unwrap();
    let (_, opened) = host
        .open_run(plugin, "bot", resume, Value::Null, &[])
        .await
        .unwrap();
    assert_eq!(opened["messages"].as_array().unwrap().len(), 4);
    assert_eq!(opened["messages"][3]["content"], "reply two");
    let state = host.state.lock().await;
    let count: i64 = state
        .db
        .conn()
        .query_row("SELECT count(*) FROM sessions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
    assert!(
        !transcripts::transcript_path(host.dir.path(), id.as_str().unwrap())
            .unwrap()
            .exists()
    );
}

#[tokio::test]
async fn project_access_checks_live_grants_read_only_and_inherited_prefixes() {
    let host = Host::new();
    let project_root = tempdir().unwrap();
    let root = project_root.path();
    fs::create_dir(root.join("allowed")).unwrap();
    fs::write(root.join("allowed/note.txt"), "public").unwrap();
    fs::write(root.join("private.txt"), "private").unwrap();
    let project_id = host.project(root).await;
    let request = json!({"projectId": project_id, "persist": true});
    let scope = json!({"paths":["allowed"]});
    let reader = "test.reader";
    let (read, opened) = host
        .open_run(
            reader,
            "bot",
            request.clone(),
            scope.clone(),
            &["Read", "Grep"],
        )
        .await
        .unwrap();
    assert_eq!(opened["projectId"], project_id);
    assert_eq!(opened["pathsRestricted"], true);
    assert_eq!(
        host.rpc("pluginAgent.check", read.clone()).await.unwrap()["projectPath"],
        opened["projectPath"]
    );
    let mut restricted = read.clone();
    restricted["includeMemory"] = json!(true);
    assert!(host.rpc("pluginAgent.check", restricted).await.is_err());
    assert_eq!(
        host.tool(&read, "Read", json!({"path":"allowed/note.txt"}))
            .await
            .unwrap()["text"],
        "public"
    );
    assert!(host
        .tool(&read, "Read", json!({"path":"private.txt"}))
        .await
        .is_err());
    for bad in ["../private.txt", "C:\\Windows", "allowed/../private.txt"] {
        assert!(host
            .open_run(
                reader,
                "bot",
                request.clone(),
                json!({"paths": [bad]}),
                &["Read"]
            )
            .await
            .is_err());
    }
    assert!(host
        .open_run(reader, "bot", request.clone(), scope.clone(), &["Write"])
        .await
        .unwrap_err()
        .contains(project::WRITE_PERMISSION));
    let hidden_id = opened["sessionId"].clone();
    host.save_turn(&read, "prompt", "reply").await.unwrap();
    host.rpc("pluginAgent.end", read).await.unwrap();
    let resume = json!({"id": hidden_id});
    assert!(host
        .open_run(
            reader,
            "bot",
            resume.clone(),
            json!({"paths":["."]}),
            &["Read"]
        )
        .await
        .is_err());
    let other_root = tempdir().unwrap();
    let other_project = host.project(other_root.path()).await;
    assert!(host
        .open_run(
            reader,
            "bot",
            json!({"id": hidden_id, "projectId": other_project}),
            Value::Null,
            &[]
        )
        .await
        .is_err());
    let (read, reopened) = host
        .open_run(
            reader,
            "bot",
            resume.clone(),
            json!({"readOnly": true}),
            &["Read", "Write"],
        )
        .await
        .unwrap();
    assert_eq!(reopened["projectId"], project_id);
    assert_eq!(reopened["pathsRestricted"], true);
    assert_eq!(reopened["messages"].as_array().unwrap().len(), 2);
    assert!(host
        .tool(
            &read,
            "Write",
            json!({"path":"allowed/note.txt", "content":"denied"})
        )
        .await
        .unwrap_err()
        .contains("read-only"));
    host.save_turn(&read, "tighten", "ok").await.unwrap();
    host.rpc("pluginAgent.end", read).await.unwrap();
    let error = host
        .open_run(reader, "bot", resume, json!({"readOnly": false}), &["Read"])
        .await
        .unwrap_err();
    assert!(error.contains("cannot be widened"), "{error}");
    let (write, _) = host
        .open_run(
            "test.durable",
            "bot",
            request,
            scope,
            &["Write", "Edit", "Read"],
        )
        .await
        .unwrap();
    host.tool(
        &write,
        "Write",
        json!({"path":"allowed/note.txt", "content":"new text"}),
    )
    .await
    .unwrap();
    host.tool(
        &write,
        "Edit",
        json!({"path":"allowed/note.txt", "old_string":"new", "new_string":"changed"}),
    )
    .await
    .unwrap();
    assert!(host
        .tool(
            &write,
            "Write",
            json!({"path":"private.txt", "content":"denied"})
        )
        .await
        .is_err());
    assert_eq!(
        fs::read_to_string(root.join("allowed/note.txt")).unwrap(),
        "changed text"
    );
    assert_eq!(
        fs::read_to_string(root.join("private.txt")).unwrap(),
        "private"
    );
    fs::hard_link(root.join("private.txt"), root.join("allowed/link.txt")).unwrap();
    assert!(host
        .tool(&write, "Read", json!({"path":"allowed/link.txt"}))
        .await
        .is_err());
    assert!(host
        .tool(
            &write,
            "Write",
            json!({"path":"allowed/link.txt", "content":"denied"})
        )
        .await
        .is_err());
    host.rpc(
        "plugins.revokePermissions",
        json!({"id":"test.durable","permissions":[project::WRITE_PERMISSION]}),
    )
    .await
    .unwrap();
    assert!(host.rpc("pluginAgent.check", write).await.is_err());
}

#[tokio::test]
async fn visible_chat_continues_in_its_project_and_refuses_other_or_edited_chats() {
    let host = Host::new();
    let root = tempdir().unwrap();
    let project_id = host.project(root.path()).await;
    let request =
        json!({"projectId": project_id, "persist": true, "visible": true, "title":"Bot chat"});
    let plugin = "test.durable";
    assert!(host
        .open_run("test.reader", "bot", request.clone(), Value::Null, &[])
        .await
        .unwrap_err()
        .contains(SAVE_PERMISSION));
    assert!(host
        .open_run(
            plugin,
            "bot",
            json!({"persist": true, "visible": true}),
            Value::Null,
            &[]
        )
        .await
        .is_err());
    let (first, opened) = host
        .open_run(plugin, "bot", request, Value::Null, &[])
        .await
        .unwrap();
    let id = opened["sessionId"].as_str().unwrap();
    assert_eq!(opened["visible"], true);
    host.save_turn(&first, "one", "first reply").await.unwrap();
    host.rpc("pluginAgent.end", first).await.unwrap();
    let resume = json!({"id": id});
    assert!(host
        .open_run(plugin, "other", resume.clone(), Value::Null, &[])
        .await
        .is_err());
    let (second, continued) = host
        .open_run(plugin, "bot", resume.clone(), Value::Null, &[])
        .await
        .unwrap();
    assert_eq!(continued["projectId"], project_id);
    assert_eq!(continued["messages"][1]["content"], "first reply");
    assert_eq!(
        host.save_turn(&second, "two", "second reply")
            .await
            .unwrap()["sessionId"],
        id
    );
    host.rpc("pluginAgent.end", second).await.unwrap();
    let (third, continued) = host
        .open_run(plugin, "bot", resume.clone(), Value::Null, &[])
        .await
        .unwrap();
    assert_eq!(continued["messages"].as_array().unwrap().len(), 4);
    host.rpc("session.appendMessage", json!({"sessionId": id,"message": {
        "id": Uuid::new_v4(), "role":"user","content":"desktop edit","createdAt":"2026-08-01T00:00:00Z"
    }})).await.unwrap();
    assert!(host
        .save_turn(&third, "three", "not committed")
        .await
        .unwrap_err()
        .starts_with("CONFLICT"));
    host.rpc("pluginAgent.end", third).await.unwrap();
    assert!(host
        .open_run(plugin, "bot", resume, Value::Null, &[])
        .await
        .is_err());
    let ordinary = sessions::create_session_with_options(
        &host.state.lock().await.db,
        sessions::SessionCreateOptions {
            project_path: Some(root.path().to_string_lossy().into_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(host
        .open_run(plugin, "bot", json!({"id": ordinary.id}), Value::Null, &[])
        .await
        .is_err());
    let state = host.state.lock().await;
    let (title, actual_project): (String, i64) = state
        .db
        .conn()
        .query_row(
            "SELECT title, project_id FROM sessions WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(title, "Bot chat");
    assert_eq!(actual_project.to_string(), project_id);
    let history = transcripts::read_transcript(host.dir.path(), id).unwrap();
    assert_eq!(history.len(), 5);
    assert_eq!(
        sessions::record_to_ui(history.into_iter().last().unwrap()).content,
        "desktop edit"
    );
}
