use crate::tools::*;

// Regression for #2931: resetting in-memory hashline snapshots must not
// lose the lines the session already displayed.
#[tokio::test]
async fn hashline_provenance_survives_workspace_reset() {
    let dir = tempfile::tempdir().unwrap();
    let lines: String = (1..=40).map(|n| format!("line {n}\n")).collect();
    std::fs::write(dir.path().join("notes.txt"), &lines).unwrap();

    let store = hashline::HashlineStore::with_data_dir(&dir.path().join("host-data"));
    fn options<'a>(ctx: HashlineContext<'a>) -> ToolExecutionOptions<'a> {
        ToolExecutionOptions {
            timeout_ms: Some(5_000),
            bash_options: None,
            allow_external_paths: false,
            hashline: Some(ctx),
            visualization_root: None,
            write_scope: None,
        }
    }
    let ctx = || HashlineContext {
        session_id: "s",
        store: &store,
    };

    let read = execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "notes.txt" }),
        options(ctx()),
    )
    .await;
    assert!(read.ok, "Read failed: {:?}", read.content);
    let tag = read.content["tag"].as_str().unwrap().to_string();

    // workspace.set drops the in-memory snapshot store.
    store.drop_all();

    let partial = execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "notes.txt", "offset": 0, "limit": 5 }),
        options(ctx()),
    )
    .await;
    assert!(partial.ok, "partial Read failed: {:?}", partial.content);

    let edit = execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "notes.txt",
            "tag": tag,
            "ops": "PUT 30.=30:\n+changed\n"
        }),
        options(ctx()),
    )
    .await;
    assert!(
        edit.ok,
        "line 30 was displayed before the reset: {:?}",
        edit.content
    );
    let written = std::fs::read_to_string(dir.path().join("notes.txt")).unwrap();
    let mut expected: Vec<String> = (1..=40).map(|n| format!("line {n}")).collect();
    expected[29] = "changed".to_string();
    assert_eq!(written, format!("{}\n", expected.join("\n")));
}

// Regression for #2931: after a host restart the session's displayed-line
// provenance is reloaded from disk, so a partial Read does not make
// previously displayed lines look unseen.
#[tokio::test]
async fn hashline_provenance_survives_process_restart() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("host-data");
    let lines: String = (1..=40).map(|n| format!("line {n}\n")).collect();
    std::fs::write(dir.path().join("notes.txt"), &lines).unwrap();

    fn options<'a>(ctx: HashlineContext<'a>) -> ToolExecutionOptions<'a> {
        ToolExecutionOptions {
            timeout_ms: Some(5_000),
            bash_options: None,
            allow_external_paths: false,
            hashline: Some(ctx),
            visualization_root: None,
            write_scope: None,
        }
    }

    let before = hashline::HashlineStore::with_data_dir(&data_dir);
    let read = execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "notes.txt" }),
        options(HashlineContext {
            session_id: "s",
            store: &before,
        }),
    )
    .await;
    assert!(read.ok, "Read failed: {:?}", read.content);
    let tag = read.content["tag"].as_str().unwrap().to_string();

    // New store over the same data directory models a host restart.
    let after = hashline::HashlineStore::with_data_dir(&data_dir);
    let ctx = || HashlineContext {
        session_id: "s",
        store: &after,
    };
    let partial = execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "notes.txt", "offset": 0, "limit": 5 }),
        options(ctx()),
    )
    .await;
    assert!(partial.ok, "partial Read failed: {:?}", partial.content);

    let edit = execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "notes.txt",
            "tag": tag,
            "ops": "PUT 30.=30:\n+changed\n"
        }),
        options(ctx()),
    )
    .await;
    assert!(
        edit.ok,
        "line 30 was displayed before the restart: {:?}",
        edit.content
    );
    let written = std::fs::read_to_string(dir.path().join("notes.txt")).unwrap();
    let mut expected: Vec<String> = (1..=40).map(|n| format!("line {n}")).collect();
    expected[29] = "changed".to_string();
    assert_eq!(written, format!("{}\n", expected.join("\n")));
}
