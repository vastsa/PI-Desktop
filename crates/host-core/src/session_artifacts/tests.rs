use super::*;
#[cfg(unix)]
use crate::background_tasks::jobs;
use crate::{rpc::handle_request, sessions};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::fs;
use tokio::sync::mpsc;

struct Fixture {
    data: tempfile::TempDir,
    project: tempfile::TempDir,
    state: Arc<Mutex<AppState>>,
}

impl Fixture {
    fn new() -> Self {
        let data = tempfile::tempdir().unwrap();
        let mut app = AppState::open(data.path()).unwrap();
        app.handshook = true;
        Self {
            data,
            project: tempfile::tempdir().unwrap(),
            state: Arc::new(Mutex::new(app)),
        }
    }

    async fn call(&self, method: &str, params: Value) -> Value {
        handle_request(
            self.state.clone(),
            method,
            params,
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap()
    }

    async fn session(&self, project: bool) -> String {
        let created = self
            .call(
                "session.create",
                json!({"mode":"agent", "projectPath":project.then_some(self.project.path())}),
            )
            .await;
        let session = created["session"]["id"].as_str().unwrap().to_owned();
        self.call(
            "session.configure",
            json!({"id":session,"mode":"agent","permissionMode":"auto"}),
        )
        .await;
        session
    }

    async fn turn(&self, session: &str, user: &str) -> String {
        let turn = sessions::begin_turn(&self.state.lock().await.db, session, None, None).unwrap();
        self.call("session.appendMessage", json!({"sessionId":session,"turnId":turn,
            "message":{"id":user,"role":"user","content":"make report","createdAt":"2026-12-20T00:00:00Z"}})).await;
        turn
    }

    async fn end(&self, turn: &str) {
        sessions::end_turn(
            &self.state.lock().await.db,
            turn,
            "completed",
            None,
            None,
            false,
        )
        .unwrap();
    }

    #[cfg(unix)]
    async fn bash(&self, session: &str, turn: &str, command: &str, background: bool) -> Value {
        let shell = crate::tools::shell::default_shell_id();
        self.call("tools.execute", json!({"sessionId":session,"turnId":turn,
            "toolCallId":Uuid::new_v4().to_string(),"toolName":"Bash","mode":"agent",
            "expectedCommandShellId":shell,"expectedCommandShellDialect":crate::tools::shell::dialect_for_id(shell),
            "runInBackground":background,"args":{"command":command}})).await
    }

    async fn list(&self, session: &str, recent: Option<usize>) -> Value {
        self.call(
            "sessionArtifacts.list",
            json!({"sessionId":session,"recentTurns":recent}),
        )
        .await
    }

    async fn preview(&self, session: &str, item: &Value) -> Value {
        self.call(
            "sessionArtifacts.preview",
            json!({"sessionId":session,"versionId":item["versionId"]}),
        )
        .await
    }
}

#[tokio::test]
async fn internal_turn_without_a_user_round_does_not_publish_or_retain_files() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = sessions::begin_turn(&fixture.state.lock().await.db, &session, None, None).unwrap();
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let response = handle_request(fixture.state.clone(), "tools.execute", json!({
        "sessionId":session, "turnId":turn, "toolCallId":"internal", "toolName":"Write", "mode":"agent",
        "args":{"path":"internal.txt", "content":"internal"}
    }), sender).await.unwrap();
    assert_eq!(response["ok"], true);
    assert!(response["content"]["review"].is_object());
    assert!(!std::iter::from_fn(|| receiver.try_recv().ok())
        .any(|raw| raw.contains("sessionArtifacts.changed")));
    let current = fixture.state.lock().await;
    let retained: i64 = current.db.conn().query_row(
        "SELECT (SELECT count(*) FROM session_artifact_versions) + (SELECT count(*) FROM session_artifact_objects)",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(retained, 0);
}

#[tokio::test]
async fn ordinary_reads_and_protected_or_foreign_presentations_do_not_create_versions() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let other = fixture.session(true).await;
    let turn = fixture.turn(&session, "request").await;
    let foreign = scratch::session_dir(fixture.data.path(), &other)
        .unwrap()
        .join("private.txt");
    fs::create_dir_all(foreign.parent().unwrap()).unwrap();
    fs::write(&foreign, "other").unwrap();
    fs::write(fixture.project.path().join(".env"), "private").unwrap();
    fs::write(fixture.project.path().join("input.txt"), "input").unwrap();
    for (args, expected) in [
        (json!({"path":"input.txt"}), true),
        (json!({"path":".env","present":true}), false),
        (json!({"path":foreign,"present":true}), false),
    ] {
        let response = fixture
            .call(
                "tools.execute",
                json!({"sessionId":session,"turnId":turn,
            "toolCallId":Uuid::new_v4().to_string(),"toolName":"Read","mode":"agent","args":args}),
            )
            .await;
        assert_eq!(response["ok"], expected, "{response}");
    }
    assert_eq!(fixture.list(&session, None).await["items"], json!([]));
}

#[tokio::test]
async fn large_retained_files_are_exportable_but_not_previewable() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "export").await;
    let root = simple_canonicalize(fixture.project.path()).unwrap();
    let bytes = vec![37; 2 * 1024 * 1024 + 1];
    fs::write(root.join("large.bin"), &bytes).unwrap();
    let result = fixture.call("tools.execute", json!({"sessionId":session,"turnId":turn,
        "toolCallId":"large", "toolName":"Read","mode":"agent","args":{"path":"large.bin","present":true}})).await;
    assert_eq!(result["ok"], true);
    let item = &fixture.list(&session, None).await["items"][0];
    assert_eq!(
        fixture.preview(&session, item).await["unavailable"],
        "previewLimit"
    );
    let destination = root.join("export.bin");
    let saved = fixture
        .call(
            "sessionArtifacts.saveCopy",
            json!({"sessionId":session,"versionId":item["versionId"],"destination":destination}),
        )
        .await;
    assert_eq!(saved["saved"], true);
    assert!(fs::read(destination).unwrap() == bytes);
}

#[tokio::test]
async fn presenting_an_authorized_file_notifies_and_exports_only_the_selected_snapshot() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "deliver").await;
    let root = simple_canonicalize(fixture.project.path()).unwrap();
    let original = root.join("report.bin");
    let copy = root.join("copy.bin");
    fs::write(&original, [0, 255, 1]).unwrap();
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let response = handle_request(fixture.state.clone(), "tools.execute", json!({
        "sessionId":session, "turnId":turn, "toolCallId":"deliver", "toolName":"Read", "mode":"agent",
        "args":{"path":"report.bin", "present":true}
    }), sender).await.unwrap();
    assert_eq!(response["ok"], true, "{response}");
    let item = fixture.list(&session, None).await["items"][0].clone();
    assert_eq!(item["source"], "declared");
    let notice = std::iter::from_fn(|| receiver.try_recv().ok())
        .find(|raw| raw.contains("sessionArtifacts.changed"))
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&notice).unwrap()["params"],
        json!({"sessionId":session,"revision":item["revision"]})
    );
    let selector = json!({"sessionId":session, "versionId":item["versionId"]});
    assert_eq!(
        fixture
            .call("sessionArtifacts.target", selector.clone())
            .await["path"],
        json!(original)
    );
    fs::remove_file(&original).unwrap();
    assert_eq!(
        fixture
            .call("sessionArtifacts.target", selector.clone())
            .await["unavailable"],
        "notFound"
    );
    let mut save = selector;
    save["destination"] = json!(copy);
    assert_eq!(
        fixture
            .call("sessionArtifacts.saveCopy", save.clone())
            .await["saved"],
        true
    );
    assert_eq!(fs::read(&copy).unwrap(), [0, 255, 1]);
    fs::write(&copy, b"keep").unwrap();
    assert_eq!(
        fixture.call("sessionArtifacts.saveCopy", save).await["unavailable"],
        "exists"
    );
    assert_eq!(fs::read(&copy).unwrap(), b"keep");
}

#[tokio::test]
async fn save_copy_rejects_the_resolved_host_storage_directory() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "deliver").await;
    fs::write(fixture.project.path().join("report.txt"), "report").unwrap();
    fixture.call("tools.execute", json!({
        "sessionId":session, "turnId":turn, "toolCallId":"deliver", "toolName":"Read", "mode":"agent",
        "args":{"path":"report.txt", "present":true}
    })).await;
    let item = fixture.list(&session, None).await["items"][0].clone();
    let root = simple_canonicalize(fixture.data.path()).unwrap();
    fixture.state.lock().await.data_dir = root.join("session-artifacts").join("..");
    let destination = root.join("private-copy.txt");
    let saved = fixture
        .call(
            "sessionArtifacts.saveCopy",
            json!({
                "sessionId":session, "versionId":item["versionId"], "destination":destination
            }),
        )
        .await;
    assert_eq!(saved["unavailable"], "saveFailed");
    assert!(!destination.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn bash_generated_binary_is_immutable_scoped_and_independent_of_scratch() {
    let fixture = Fixture::new();
    let session = fixture.session(false).await;
    let other = fixture.session(false).await;
    let turn = fixture.turn(&session, "report").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"
        set -eu
        test "$PI_OUTPUT_DIR" != "$PI_SCRATCH_DIR"
        mkdir "$PI_OUTPUT_DIR/exports"
        name="report-$$.bin"
        printf '\000\001\377' > "$PI_OUTPUT_DIR/exports/$name"
        printf 'private' > "$PI_OUTPUT_DIR/.env"
        printf 'not an output' > "$PI_SCRATCH_DIR/draft.txt"
        ln -s "$PI_SCRATCH_DIR/draft.txt" "$PI_OUTPUT_DIR/link"
        ln "$PI_SCRATCH_DIR/draft.txt" "$PI_OUTPUT_DIR/hardlink"
        printf '%s' "$PI_OUTPUT_DIR"
    "#,
            false,
        )
        .await;
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    assert!(result["content"].get("review").is_none());
    let list = fixture.list(&session, None).await;
    assert_eq!(list["items"].as_array().unwrap().len(), 1, "{list}");
    let item = &list["items"][0];
    assert!(item["path"]
        .as_str()
        .unwrap()
        .starts_with("exports/report-"));
    assert_eq!(item["source"], "managed-output");
    let output = PathBuf::from(result["content"]["stdout"].as_str().unwrap());
    assert!(output.starts_with(session_root(fixture.data.path(), &session).unwrap()));
    assert!(output.join("exports").is_dir());
    assert!(output.join(item["path"].as_str().unwrap()).is_file());
    assert!(!output.join(".env").exists());
    assert!(!output.join("link").exists());
    assert!(!output.join("hardlink").exists());
    fs::remove_dir_all(output).unwrap();
    assert_eq!(
        fixture.preview(&session, item).await["base64"],
        STANDARD.encode([0, 1, 255])
    );
    assert_eq!(fixture.list(&other, None).await["items"], json!([]));
    assert_eq!(
        fixture.preview(&other, item).await["unavailable"],
        "notFound"
    );
    let objects = session_root(fixture.data.path(), &session)
        .unwrap()
        .join("objects");
    let object = fs::read_dir(objects)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::write(object, [1, 2, 3]).unwrap();
    assert_eq!(
        fixture.preview(&session, item).await["unavailable"],
        "missingOrChanged"
    );
    let recovery = fixture
        .bash(
            &session,
            &turn,
            r#"printf '\000\001\377' > "$PI_OUTPUT_DIR/recovered.bin""#,
            false,
        )
        .await;
    assert_eq!(recovery["content"]["exitCode"], 0);
    assert_eq!(
        fixture.preview(&session, item).await["base64"],
        STANDARD.encode([0, 1, 255])
    );
}

#[tokio::test]
async fn native_history_counts_empty_rounds_deduplicates_bytes_and_survives_restart() {
    let mut fixture = Fixture::new();
    let session = fixture.session(true).await;
    let other = fixture.session(true).await;
    let external = tempfile::tempdir().unwrap();
    let paths = [
        fixture.project.path().join("same.txt"),
        external.path().join("same.txt"),
        crate::scratch::session_dir(fixture.data.path(), &session)
            .unwrap()
            .join("same.txt"),
    ];
    for (index, target) in paths.iter().enumerate() {
        let turn = fixture.turn(&session, &format!("user-{index}")).await;
        let result = fixture
            .call(
                "tools.execute",
                json!({"sessionId":session,"turnId":turn,"toolCallId":format!("write-{index}"),
            "toolName":"Write","mode":"agent","args":{"path":target,"content":"original"}}),
            )
            .await;
        assert_eq!(result["ok"], true, "{result}");
        assert!(result["content"]["review"].is_object());
        fixture.end(&turn).await;
    }
    let empty = fixture.turn(&session, "empty").await;
    fixture.end(&empty).await;
    fixture
        .state
        .lock()
        .await
        .db
        .conn()
        .execute(
            "UPDATE messages SET user_round=NULL WHERE session_id=?1",
            [&session],
        )
        .unwrap();
    fs::write(&paths[0], "user edit").unwrap();
    fs::remove_file(&paths[1]).unwrap();
    let mut reopened = AppState::open(fixture.data.path()).unwrap();
    reopened.handshook = true;
    fixture.state = Arc::new(Mutex::new(reopened));
    assert_eq!(fixture.list(&session, Some(1)).await["items"], json!([]));
    let recent = fixture.list(&session, Some(2)).await;
    assert_eq!(recent["items"].as_array().unwrap().len(), 1);
    assert_eq!(recent["items"][0]["turnId"], "user-2");
    let all = fixture.list(&session, None).await;
    assert_eq!(all["turnCount"], 4);
    assert_eq!(all["items"].as_array().unwrap().len(), 3);
    for item in all["items"].as_array().unwrap() {
        assert_eq!(
            fixture.preview(&session, item).await["base64"],
            STANDARD.encode("original")
        );
        assert_eq!(
            fixture.preview(&other, item).await["unavailable"],
            "notFound"
        );
    }
    let root = session_root(fixture.data.path(), &session).unwrap();
    assert_eq!(fs::read_dir(root.join("objects")).unwrap().count(), 1);
    fixture.call("session.delete", json!({"id":session})).await;
    assert!(!root.exists());
    assert_eq!(fs::read_to_string(&paths[0]).unwrap(), "user edit");
}

#[cfg(unix)]
#[tokio::test]
async fn oversized_output_is_metadata_only_locatable_and_a_replaced_output_root_is_rejected() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "large").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"
        set -eu
        dd if=/dev/zero of="$PI_OUTPUT_DIR/big" bs=1 count=1 seek=16777216 2>/dev/null
        printf 'private' > "$PI_OUTPUT_DIR/.env"
        printf 'draft' > "$PI_SCRATCH_DIR/draft.txt"
        ln -s "$PI_SCRATCH_DIR/draft.txt" "$PI_OUTPUT_DIR/link"
        ln "$PI_SCRATCH_DIR/draft.txt" "$PI_OUTPUT_DIR/hardlink"
        printf '%s' "$PI_OUTPUT_DIR"
    "#,
            false,
        )
        .await;
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    let output = PathBuf::from(result["content"]["stdout"].as_str().unwrap());
    let big = output.join("big");
    assert!(big.is_file());
    assert_eq!(fs::metadata(&big).unwrap().len(), 16_777_217);
    assert!(!output.join(".env").exists());
    assert!(!output.join("link").exists());
    assert!(!output.join("hardlink").exists());
    let items = fixture.list(&session, None).await;
    let item = &items["items"][0];
    assert_eq!(item["size"], 16_777_217);
    assert_eq!(item["unavailable"], "tooLarge");
    assert_eq!(
        fixture.preview(&session, item).await["unavailable"],
        "tooLarge"
    );
    let selector = json!({"sessionId": session, "versionId": item["versionId"]});
    assert_eq!(
        fixture
            .call("sessionArtifacts.target", selector.clone())
            .await["path"],
        json!(big)
    );
    fs::remove_file(&big).unwrap();
    assert_eq!(
        fixture.call("sessionArtifacts.target", selector).await["unavailable"],
        "notFound"
    );
    fs::write(fixture.project.path().join("private.txt"), "not a delivery").unwrap();
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"rmdir "$PI_OUTPUT_DIR" && ln -s "$PWD" "$PI_OUTPUT_DIR""#,
            false,
        )
        .await;
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    assert_eq!(fixture.list(&session, None).await, items);
    let replaced = fixture.bash(&session, &turn,
        r#"mv "$PI_OUTPUT_DIR" "$PI_OUTPUT_DIR.old" && mkdir "$PI_OUTPUT_DIR" && echo other > "$PI_OUTPUT_DIR/foreign.txt""#, false).await;
    assert_eq!(replaced["content"]["exitCode"], 0);
    assert_eq!(fixture.list(&session, None).await, items);
}

#[tokio::test]
async fn native_edit_preserves_both_versions_and_omits_identical_content() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "prompt").await;
    let execute = |call: &str, tool: &str, args: Value| {
        fixture.call("tools.execute",
        json!({"sessionId":session,"turnId":turn,"toolCallId":call,"toolName":tool,"args":args,"mode":"agent"}))
    };
    let write = execute(
        "initial",
        "Write",
        json!({"path":"sample.txt","content":"before\n"}),
    )
    .await;
    assert_eq!(write["ok"], true, "{write}");
    let edit = execute(
        "edit",
        "Edit",
        json!({"path":"sample.txt","tag":write["content"]["tag"],"ops":"PUT 1.=1:\n+after\n"}),
    )
    .await;
    assert_eq!(edit["ok"], true, "{edit}");
    let repeated = execute(
        "same",
        "Write",
        json!({"path":"sample.txt","content":"after\n"}),
    )
    .await;
    assert_eq!(repeated["ok"], true, "{repeated}");
    let list = fixture.list(&session, None).await;
    let items = list["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(
        fixture.preview(&session, &items[0]).await["base64"],
        STANDARD.encode("after\n")
    );
    assert_eq!(
        fixture.preview(&session, &items[1]).await["base64"],
        STANDARD.encode("before\n")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn failed_background_job_keeps_origin_turn_and_never_claims_workspace_writes() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "original").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"
        while [ ! -e ready ]; do :; done
        printf 'partial' > "$PI_OUTPUT_DIR/partial.csv"
        exit 7
    "#,
            true,
        )
        .await;
    assert_eq!(result["ok"], true, "{result}");
    let id = result["content"]["backgroundTaskId"].as_str().unwrap();
    let task = jobs::find(&fixture.state.lock().await.background_tasks, &session, id).unwrap();
    fixture.end(&turn).await;
    fixture.turn(&session, "later").await;
    fs::write(fixture.project.path().join("ready"), "unrelated user file").unwrap();
    jobs::wait(&task, 10_000).await;
    assert_eq!(jobs::snapshot(&task, false).await["state"], "failed");
    let list = fixture.list(&session, None).await;
    assert_eq!(list["items"].as_array().unwrap().len(), 1, "{list}");
    assert_eq!(list["items"][0]["turnId"], "original");
    assert_eq!(list["items"][0]["outcome"], "failed");
    assert_eq!(fixture.list(&session, Some(1)).await["items"], json!([]));
}

#[cfg(unix)]
#[tokio::test]
async fn captures_retain_bytes_beyond_the_removed_capture_budget() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "batch").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"
        set -eu
        for i in 1 2 3 4 5; do
            dd if=/dev/zero of="$PI_OUTPUT_DIR/file-$i.bin" bs=1048576 count=13 2>/dev/null
        done
        printf '%s' "$PI_OUTPUT_DIR"
    "#,
            false,
        )
        .await;
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    let list = fixture.list(&session, None).await;
    let items = list["items"].as_array().unwrap();
    assert_eq!(items.len(), 5, "{list}");
    for item in items {
        assert!(item["unavailable"].is_null(), "{item}");
    }
    assert_eq!(
        fixture.preview(&session, &items[0]).await["unavailable"],
        "previewLimit"
    );
    let current = fixture.state.lock().await;
    let (objects, bytes, versions, source_bytes, unavailable): (i64, i64, i64, i64, i64) =
        current
            .db
            .conn()
            .query_row(
                "SELECT
                   (SELECT count(*) FROM session_artifact_objects WHERE session_id=?1),
                   (SELECT COALESCE(sum(size),0) FROM session_artifact_objects WHERE session_id=?1),
                   (SELECT count(*) FROM session_artifact_versions WHERE session_id=?1 AND digest IS NOT NULL),
                   (SELECT COALESCE(sum(size),0) FROM session_artifact_versions WHERE session_id=?1 AND digest IS NOT NULL),
                   (SELECT count(*) FROM session_artifact_versions WHERE session_id=?1 AND unavailable IS NOT NULL)",
                [&session],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
    assert_eq!(
        objects, 1,
        "identical zero-filled outputs deduplicate to one object"
    );
    assert_eq!(bytes, 13 * 1024 * 1024);
    assert_eq!(versions, 5);
    assert_eq!(source_bytes, 5 * 13 * 1024 * 1024);
    assert_eq!(unavailable, 0);
}

#[cfg(unix)]
#[tokio::test]
async fn transcript_rewrites_reclaim_hidden_versions_objects_and_outputs() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let other = fixture.session(true).await;
    let objects = |root: &Path| {
        fs::read_dir(root.join("objects"))
            .map(|entries| entries.flatten().count())
            .unwrap_or(0)
    };
    let first = fixture.turn(&session, "first").await;
    let one = fixture
        .bash(
            &session,
            &first,
            r#"printf 'one' > "$PI_OUTPUT_DIR/one.txt"; printf '%s' "$PI_OUTPUT_DIR""#,
            false,
        )
        .await;
    assert_eq!(one["content"]["exitCode"], 0, "{one}");
    let out1 = PathBuf::from(one["content"]["stdout"].as_str().unwrap());
    fixture.end(&first).await;
    let second = fixture.turn(&session, "second").await;
    let two = fixture
        .bash(
            &session,
            &second,
            r#"printf 'two' > "$PI_OUTPUT_DIR/two.txt"; printf '%s' "$PI_OUTPUT_DIR""#,
            false,
        )
        .await;
    assert_eq!(two["content"]["exitCode"], 0, "{two}");
    let out2 = PathBuf::from(two["content"]["stdout"].as_str().unwrap());
    fixture.end(&second).await;
    let other_turn = fixture.turn(&other, "other").await;
    let three = fixture
        .bash(
            &other,
            &other_turn,
            r#"printf 'other' > "$PI_OUTPUT_DIR/other.txt"; printf '%s' "$PI_OUTPUT_DIR""#,
            false,
        )
        .await;
    assert_eq!(three["content"]["exitCode"], 0, "{three}");
    let out3 = PathBuf::from(three["content"]["stdout"].as_str().unwrap());
    fixture.end(&other_turn).await;
    let root = session_root(fixture.data.path(), &session).unwrap();
    let other_root = session_root(fixture.data.path(), &other).unwrap();
    assert_eq!(objects(&root), 2);
    assert_eq!(objects(&other_root), 1);
    assert_eq!(
        fixture.list(&session, None).await["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let deleted = fixture
        .call(
            "session.deleteMessage",
            json!({"sessionId":session,"messageId":"second"}),
        )
        .await;
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert_eq!(deleted["deleted"], true);
    let remaining = fixture.list(&session, None).await;
    assert_eq!(remaining["items"].as_array().unwrap().len(), 1);
    assert_eq!(remaining["items"][0]["path"], "one.txt");
    assert!(!out2.exists());
    assert!(out1.join("one.txt").is_file());
    assert_eq!(objects(&root), 1);
    assert!(out3.join("other.txt").is_file());
    assert_eq!(objects(&other_root), 1);
    let truncated = fixture
        .call(
            "session.truncateFrom",
            json!({"sessionId":session,"fromMessageId":"first"}),
        )
        .await;
    assert_eq!(truncated["ok"], true, "{truncated}");
    assert_eq!(fixture.list(&session, None).await["items"], json!([]));
    assert!(!out1.exists());
    assert_eq!(objects(&root), 0);
    assert_eq!(
        fixture.list(&other, None).await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(objects(&other_root), 1);
    assert!(out3.join("other.txt").is_file());
}

#[cfg(unix)]
#[tokio::test]
async fn startup_sweep_reconciles_orphan_outputs_and_hidden_versions() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "turn").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"printf 'keep' > "$PI_OUTPUT_DIR/recorded.txt"; printf '%s' "$PI_OUTPUT_DIR""#,
            false,
        )
        .await;
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    let output = PathBuf::from(result["content"]["stdout"].as_str().unwrap());
    fixture.end(&turn).await;
    fs::write(output.join(".env"), "private").unwrap();
    fs::write(output.join("unrecorded.txt"), "draft").unwrap();
    let root = session_root(fixture.data.path(), &session).unwrap();
    let orphan = root.join("outputs/orphan-turn/orphan-exec");
    fs::create_dir_all(&orphan).unwrap();
    fs::write(orphan.join("junk.txt"), "junk").unwrap();
    let live = std::collections::HashSet::from([session.clone()]);
    {
        let state = fixture.state.lock().await;
        crate::session_artifacts::sweep(&state.db, &live);
    }
    assert!(output.join("recorded.txt").is_file());
    assert!(!output.join(".env").exists());
    assert!(
        output.join("unrecorded.txt").is_file(),
        "legacy or incomplete regular outputs are preserved"
    );
    assert!(!root.join("outputs/orphan-turn").exists());
    assert_eq!(
        fixture.list(&session, None).await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    fixture
        .state
        .lock()
        .await
        .db
        .conn()
        .execute(
            "UPDATE messages SET user_round=0 WHERE session_id=?1",
            [&session],
        )
        .unwrap();
    {
        let state = fixture.state.lock().await;
        crate::session_artifacts::sweep(&state.db, &live);
    }
    assert_eq!(fixture.list(&session, None).await["items"], json!([]));
    assert!(!output.exists());
    assert_eq!(fs::read_dir(root.join("objects")).unwrap().count(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn output_sweep_rejects_symlinked_roots_and_unlinks_nested_symlinks() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let root = session_root(fixture.data.path(), &session).unwrap();
    let outside = fixture.project.path();
    fs::write(outside.join("keep.txt"), "keep").unwrap();
    fs::create_dir_all(root.join("outputs")).unwrap();
    let link = root.join("outputs/linked");
    std::os::unix::fs::symlink(outside, &link).unwrap();
    {
        let state = fixture.state.lock().await;
        super::outputs::sweep(&state.db, &session).unwrap();
    }
    assert!(!link.exists());
    assert_eq!(
        fs::read_to_string(outside.join("keep.txt")).unwrap(),
        "keep"
    );
    fs::remove_dir(root.join("outputs")).unwrap();
    std::os::unix::fs::symlink(outside, root.join("outputs")).unwrap();
    {
        let state = fixture.state.lock().await;
        let error = super::outputs::sweep(&state.db, &session).unwrap_err();
        assert!(error.to_string().contains("ordinary directory"), "{error}");
    }
    assert_eq!(
        fs::read_to_string(outside.join("keep.txt")).unwrap(),
        "keep"
    );
}

#[tokio::test]
async fn legacy_user_round_marker_is_backfilled_once_without_rereading_the_transcript() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "prompt").await;
    fixture.end(&turn).await;
    {
        let state = fixture.state.lock().await;
        let conn = state.db.conn();
        conn.execute(
            "INSERT INTO messages(id,session_id,turn_id,seq,role,text,created_at,streaming,user_round)
             SELECT 'orphan-user', ?1, NULL, COALESCE(MAX(seq),0)+1, 'user', 'orphan', 0, 0, NULL
             FROM messages WHERE session_id=?1",
            [&session],
        )
        .unwrap();
        conn.execute(
            "UPDATE messages SET user_round=NULL WHERE session_id=?1 AND role='user'",
            [&session],
        )
        .unwrap();
    }
    let state = fixture.state.clone();
    let session_for_index = session.clone();
    tokio::task::spawn_blocking(move || {
        sessions::rounds::index_legacy_users(&state, &session_for_index)
    })
    .await
    .unwrap()
    .unwrap();
    let (real, orphan, remaining) = {
        let state = fixture.state.lock().await;
        let conn = state.db.conn();
        (
            conn.query_row(
                "SELECT user_round FROM messages WHERE session_id=?1 AND id='prompt'",
                [&session],
                |row| row.get::<_, Option<i64>>(0),
            )
            .unwrap(),
            conn.query_row(
                "SELECT user_round FROM messages WHERE session_id=?1 AND id='orphan-user'",
                [&session],
                |row| row.get::<_, Option<i64>>(0),
            )
            .unwrap(),
            conn.query_row(
                "SELECT count(*) FROM messages
                 WHERE session_id=?1 AND role='user' AND user_round IS NULL",
                [&session],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        )
    };
    assert_eq!(real, Some(1));
    assert_eq!(orphan, Some(0));
    assert_eq!(remaining, 0);
    let transcript = crate::transcripts::transcript_path(fixture.data.path(), &session).unwrap();
    fs::remove_file(&transcript).unwrap();
    fs::create_dir(&transcript).unwrap();
    let state = fixture.state.clone();
    let session_for_index = session.clone();
    tokio::task::spawn_blocking(move || {
        sessions::rounds::index_legacy_users(&state, &session_for_index)
    })
    .await
    .unwrap()
    .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn timed_out_bash_output_is_recorded_as_stopped_and_locatable() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "timeout").await;
    let shell = crate::tools::shell::default_shell_id();
    let result = fixture
        .call(
            "tools.execute",
            json!({
                "sessionId": session, "turnId": turn, "toolCallId": "timeout-call",
                "toolName": "Bash", "mode": "agent",
                "expectedCommandShellId": shell,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(shell),
                "timeoutMs": 1000,
                "args": {
                    "command": r#"printf 'partial' > "$PI_OUTPUT_DIR/partial.txt"; sleep 5"#
                }
            }),
        )
        .await;
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(result["errorCode"], "TOOL_TIMEOUT");
    let list = fixture.list(&session, None).await;
    assert_eq!(list["items"].as_array().unwrap().len(), 1, "{list}");
    let item = &list["items"][0];
    assert_eq!(item["outcome"], "stopped");
    assert_eq!(item["path"], "partial.txt");
    let target = fixture
        .call(
            "sessionArtifacts.target",
            json!({"sessionId": session, "versionId": item["versionId"]}),
        )
        .await;
    let path = PathBuf::from(target["path"].as_str().unwrap());
    assert_eq!(fs::read_to_string(path).unwrap(), "partial");
}
#[cfg(unix)]
fn wait_for_path(path: &Path) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !path.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for {}",
            path.display()
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[cfg(unix)]
fn wait_for_execution_dir(root: &Path, turn: &str) -> PathBuf {
    let turn_dir = root.join("outputs").join(turn);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if let Ok(entries) = fs::read_dir(&turn_dir) {
            if let Some(path) = entries.flatten().map(|entry| entry.path()).find(|path| {
                fs::symlink_metadata(path)
                    .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
            }) {
                return path;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for execution output under {}",
            turn_dir.display()
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn capture_failure_preserves_original_output_and_later_capture_recovers() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "original").await;
    let root = session_root(fixture.data.path(), &session).unwrap();
    fs::create_dir_all(&root).unwrap();
    // Force object publication to fail while the command itself succeeds.
    fs::write(root.join("objects"), "blocked").unwrap();
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"printf 'original' > "$PI_OUTPUT_DIR/original.txt"; printf '%s' "$PI_OUTPUT_DIR""#,
            false,
        )
        .await;
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    let output = PathBuf::from(result["content"]["stdout"].as_str().unwrap());
    assert_eq!(
        fs::read_to_string(output.join("original.txt")).unwrap(),
        "original"
    );
    assert!(fixture.list(&session, None).await["items"]
        .as_array()
        .unwrap()
        .is_empty());
    fs::remove_file(root.join("objects")).unwrap();
    fs::create_dir(root.join("objects")).unwrap();
    {
        let state = fixture.state.lock().await;
        crate::session_artifacts::prune_invisible(&state.db, &session).unwrap();
    }
    assert!(
        output.join("original.txt").is_file(),
        "failed capture output must survive reconciliation"
    );
    let recovery = fixture
        .bash(
            &session,
            &turn,
            r#"printf 'later' > "$PI_OUTPUT_DIR/later.txt"; printf '%s' "$PI_OUTPUT_DIR""#,
            false,
        )
        .await;
    assert_eq!(recovery["content"]["exitCode"], 0, "{recovery}");
    let items = fixture.list(&session, None).await;
    assert_eq!(items["items"].as_array().unwrap().len(), 1, "{items}");
    assert_eq!(items["items"][0]["path"], "later.txt");
    assert!(output.join("original.txt").is_file());
}

#[cfg(unix)]
#[tokio::test]
async fn capture_limits_preserve_unchecked_outputs() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "many").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"
        i=1
        while [ "$i" -le 260 ]; do
            printf 'x' > "$PI_OUTPUT_DIR/file-$i"
            i=$((i + 1))
        done
        printf '%s' "$PI_OUTPUT_DIR"
    "#,
            false,
        )
        .await;
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    let output = PathBuf::from(result["content"]["stdout"].as_str().unwrap());
    let list = fixture.list(&session, None).await;
    assert_eq!(
        list["items"].as_array().unwrap().len(),
        super::MAX_FILES,
        "{list}"
    );
    for index in 1..=260 {
        assert!(
            output.join(format!("file-{index}")).is_file(),
            "file-{index}"
        );
    }
    {
        let state = fixture.state.lock().await;
        crate::session_artifacts::prune_after_rewrite(&state.db, &session);
    }
    for index in 1..=260 {
        assert!(
            output.join(format!("file-{index}")).is_file(),
            "file-{index}"
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn capture_entry_limit_preserves_unvisited_outputs() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "entries").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"
        i=1
        while [ "$i" -le 2050 ]; do
            mkdir "$PI_OUTPUT_DIR/d$i"
            i=$((i + 1))
        done
        printf 'x' > "$PI_OUTPUT_DIR/tail.txt"
        printf '%s' "$PI_OUTPUT_DIR"
    "#,
            false,
        )
        .await;
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    let output = PathBuf::from(result["content"]["stdout"].as_str().unwrap());
    assert!(output.join("tail.txt").is_file());
    let dirs = fs::read_dir(&output)
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .count();
    assert_eq!(dirs, 2050);
    {
        let state = fixture.state.lock().await;
        crate::session_artifacts::prune_after_rewrite(&state.db, &session);
    }
    assert!(output.join("tail.txt").is_file());
    assert_eq!(
        fs::read_dir(&output)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .count(),
        2050
    );
}

#[cfg(unix)]
#[tokio::test]
async fn capture_depth_limit_preserves_deep_outputs() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "depth").await;
    let result = fixture
        .bash(
            &session,
            &turn,
            r#"
        mkdir -p "$PI_OUTPUT_DIR/a/b/c/d/e/f/g/h/i/j/k/l/m"
        printf 'deep' > "$PI_OUTPUT_DIR/a/b/c/d/e/f/g/h/i/j/k/l/m/deep.txt"
        printf 'sibling' > "$PI_OUTPUT_DIR/sibling.txt"
        printf '%s' "$PI_OUTPUT_DIR"
    "#,
            false,
        )
        .await;
    assert_eq!(result["content"]["exitCode"], 0, "{result}");
    let output = PathBuf::from(result["content"]["stdout"].as_str().unwrap());
    let deep = output.join("a/b/c/d/e/f/g/h/i/j/k/l/m/deep.txt");
    assert_eq!(fs::read_to_string(&deep).unwrap(), "deep");
    assert_eq!(
        fs::read_to_string(output.join("sibling.txt")).unwrap(),
        "sibling"
    );
    {
        let state = fixture.state.lock().await;
        crate::session_artifacts::prune_after_rewrite(&state.db, &session);
    }
    assert_eq!(fs::read_to_string(&deep).unwrap(), "deep");
    assert!(output.join("sibling.txt").is_file());
}

#[tokio::test]
async fn output_sweep_unlinks_directory_links_and_continues_with_siblings() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "visible").await;
    fixture.end(&turn).await;
    let root = session_root(fixture.data.path(), &session).unwrap();
    let outputs = root.join("outputs");
    let outside = fixture.project.path();
    fs::write(outside.join("keep.txt"), "keep").unwrap();
    let linked_root = outputs.join("linked-root");
    fs::create_dir_all(&outputs).unwrap();
    crate::session_worktrees::test_support::link_dir(outside, &linked_root);
    let execution = outputs.join(&turn).join("exec");
    fs::create_dir_all(&execution).unwrap();
    let nested_link = execution.join("linked");
    crate::session_worktrees::test_support::link_dir(outside, &nested_link);
    fs::write(execution.join(".env"), "secret").unwrap();
    fs::write(execution.join("kept.txt"), "legacy").unwrap();
    let file_link = execution.join("file-link.txt");
    let has_file_link = crate::session_worktrees::test_support::try_link_file(
        &outside.join("keep.txt"),
        &file_link,
    );
    {
        let state = fixture.state.lock().await;
        super::outputs::sweep(&state.db, &session).unwrap();
    }
    assert!(fs::symlink_metadata(&linked_root).is_err());
    assert!(fs::symlink_metadata(&nested_link).is_err());
    if has_file_link {
        assert!(fs::symlink_metadata(&file_link).is_err());
    }
    assert_eq!(
        fs::read_to_string(outside.join("keep.txt")).unwrap(),
        "keep"
    );
    assert!(!execution.join(".env").exists());
    assert_eq!(
        fs::read_to_string(execution.join("kept.txt")).unwrap(),
        "legacy"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn output_sweep_isolates_unreadable_directories() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let turn = fixture.turn(&session, "visible").await;
    fixture.end(&turn).await;
    let root = session_root(fixture.data.path(), &session).unwrap();
    let execution = root.join("outputs").join(&turn).join("exec");
    let locked = execution.join("locked");
    fs::create_dir_all(&locked).unwrap();
    fs::write(locked.join("inside.txt"), "inside").unwrap();
    fs::write(execution.join(".env"), "secret").unwrap();
    fs::write(execution.join("kept.txt"), "legacy").unwrap();
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
    let result = {
        let state = fixture.state.lock().await;
        super::outputs::sweep(&state.db, &session)
    };
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    result.unwrap();
    assert!(!execution.join(".env").exists());
    assert!(execution.join("kept.txt").is_file());
    assert_eq!(
        fs::read_to_string(locked.join("inside.txt")).unwrap(),
        "inside"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn rewrite_of_unrelated_round_preserves_live_background_output() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let first = fixture.turn(&session, "first").await;
    let result = fixture
        .bash(
            &session,
            &first,
            r#"
        printf 'started' > "$PI_OUTPUT_DIR/partial.txt"
        printf 'ready' > bg-ready
        while [ ! -e bg-release ]; do :; done
        printf 'finished' >> "$PI_OUTPUT_DIR/partial.txt"
    "#,
            true,
        )
        .await;
    assert_eq!(result["ok"], true, "{result}");
    let id = result["content"]["backgroundTaskId"].as_str().unwrap();
    wait_for_path(&fixture.project.path().join("bg-ready"));
    let root = session_root(fixture.data.path(), &session).unwrap();
    let output = wait_for_execution_dir(&root, &first);
    assert_eq!(
        fs::read_to_string(output.join("partial.txt")).unwrap(),
        "started"
    );
    fixture.end(&first).await;
    let second = fixture.turn(&session, "second").await;
    fixture.end(&second).await;
    let deleted = fixture
        .call(
            "session.deleteMessage",
            json!({"sessionId": session, "messageId": "second"}),
        )
        .await;
    assert_eq!(deleted["deleted"], true, "{deleted}");
    assert_eq!(
        fs::read_to_string(output.join("partial.txt")).unwrap(),
        "started",
        "a rewrite of a later round must not delete a live background output"
    );
    fs::write(fixture.project.path().join("bg-release"), "go").unwrap();
    let task = jobs::find(&fixture.state.lock().await.background_tasks, &session, id).unwrap();
    jobs::wait(&task, 10_000).await;
    let snapshot = jobs::snapshot(&task, false).await;
    assert_eq!(snapshot["state"], "exited", "{snapshot}");
    assert_eq!(snapshot["exitCode"], 0);
    assert_eq!(
        fs::read_to_string(output.join("partial.txt")).unwrap(),
        "startedfinished"
    );
    let list = fixture.list(&session, None).await;
    assert_eq!(list["items"].as_array().unwrap().len(), 1, "{list}");
    assert_eq!(list["items"][0]["turnId"], "first");
    assert_eq!(list["items"][0]["path"], "partial.txt");
    let target = fixture
        .call(
            "sessionArtifacts.target",
            json!({"sessionId": session, "versionId": list["items"][0]["versionId"]}),
        )
        .await;
    assert_eq!(
        fs::read_to_string(target["path"].as_str().unwrap()).unwrap(),
        "startedfinished"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn hiding_a_live_background_turn_reclaims_after_settlement() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let first = fixture.turn(&session, "first").await;
    let result = fixture
        .bash(
            &session,
            &first,
            r#"
        printf 'started' > "$PI_OUTPUT_DIR/partial.txt"
        printf 'ready' > hide-ready
        while [ ! -e hide-release ]; do :; done
        printf 'finished' >> "$PI_OUTPUT_DIR/partial.txt"
    "#,
            true,
        )
        .await;
    assert_eq!(result["ok"], true, "{result}");
    let id = result["content"]["backgroundTaskId"].as_str().unwrap();
    wait_for_path(&fixture.project.path().join("hide-ready"));
    let root = session_root(fixture.data.path(), &session).unwrap();
    let output = wait_for_execution_dir(&root, &first);
    fixture.end(&first).await;
    let deleted = fixture
        .call(
            "session.deleteMessage",
            json!({"sessionId": session, "messageId": "first"}),
        )
        .await;
    assert_eq!(deleted["deleted"], true, "{deleted}");
    assert!(
        output.join("partial.txt").is_file(),
        "a hidden live execution must be retained until settlement"
    );
    fs::write(fixture.project.path().join("hide-release"), "go").unwrap();
    let task = jobs::find(&fixture.state.lock().await.background_tasks, &session, id).unwrap();
    jobs::wait(&task, 10_000).await;
    let snapshot = jobs::snapshot(&task, false).await;
    assert_eq!(snapshot["state"], "exited", "{snapshot}");
    assert_eq!(snapshot["exitCode"], 0);
    assert!(
        !output.exists(),
        "hidden output is reclaimed after the background task settles"
    );
    assert!(!root.join("outputs").join(&first).exists());
    assert_eq!(fixture.list(&session, None).await["items"], json!([]));
}

#[cfg(unix)]
#[tokio::test]
async fn hiding_a_live_background_turn_reclaims_after_cancellation() {
    let fixture = Fixture::new();
    let session = fixture.session(true).await;
    let first = fixture.turn(&session, "first").await;
    let result = fixture
        .bash(
            &session,
            &first,
            r#"
        printf 'started' > "$PI_OUTPUT_DIR/partial.txt"
        printf 'ready' > cancel-ready
        while [ ! -e cancel-release ]; do :; done
    "#,
            true,
        )
        .await;
    assert_eq!(result["ok"], true, "{result}");
    let id = result["content"]["backgroundTaskId"].as_str().unwrap();
    wait_for_path(&fixture.project.path().join("cancel-ready"));
    let root = session_root(fixture.data.path(), &session).unwrap();
    let output = wait_for_execution_dir(&root, &first);
    fixture.end(&first).await;
    let deleted = fixture
        .call(
            "session.deleteMessage",
            json!({"sessionId": session, "messageId": "first"}),
        )
        .await;
    assert_eq!(deleted["deleted"], true, "{deleted}");
    assert!(output.join("partial.txt").is_file());
    let task = jobs::find(&fixture.state.lock().await.background_tasks, &session, id).unwrap();
    assert!(jobs::stop(&task).await.unwrap());
    jobs::wait(&task, 10_000).await;
    let snapshot = jobs::snapshot(&task, false).await;
    assert_eq!(snapshot["state"], "stopped", "{snapshot}");
    assert!(
        !output.exists(),
        "hidden output is reclaimed after the background task is canceled"
    );
    assert!(!root.join("outputs").join(&first).exists());
    assert_eq!(fixture.list(&session, None).await["items"], json!([]));
}
