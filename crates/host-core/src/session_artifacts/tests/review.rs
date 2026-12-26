use super::*;
#[cfg(unix)]
use crate::background_tasks::jobs;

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
    assert_eq!(
        result["content"]["artifactError"]["code"],
        "ARTIFACT_UNAVAILABLE"
    );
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
    assert!(recovery["content"]["artifactError"].is_null());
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
    assert!(!list["items"].as_array().unwrap().is_empty(), "{list}");
    assert!(list["items"].as_array().unwrap().len() <= 100, "{list}");
    let recorded: i64 = fixture
        .state
        .lock()
        .await
        .db
        .conn()
        .query_row(
            "SELECT count(*) FROM session_artifact_versions WHERE session_id=?1",
            [&session],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(recorded, super::super::MAX_FILES as i64);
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
        super::super::outputs::sweep(&state.db, &session).unwrap();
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
        super::super::outputs::sweep(&state.db, &session)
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
    assert_eq!(snapshot["artifactError"]["code"], "ARTIFACT_UNAVAILABLE");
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
