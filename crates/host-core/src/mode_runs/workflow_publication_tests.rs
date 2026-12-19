//! Kill a separate test process while SQLite still owns the uncommitted stage.
use super::*;
use crate::db::Database;
use crate::mode_runs::tests::control_run;
use crate::mode_runs::ControlAction;
use std::process::Command;

const CHILD_DIR: &str = "PI_TEST_PUBLICATION_CHILD_DIR";

#[test]
fn crash_during_publication() {
    let Some(root) = std::env::var_os(CHILD_DIR) else {
        return;
    };
    let root = std::path::PathBuf::from(root);
    let db = Database::open(&root.join("pi.sqlite")).unwrap();
    let run = super::super::repository::by_id(db.conn(), &std::env::var("PI_TEST_RUN_ID").unwrap())
        .unwrap();
    let workspace = root.join("workspace");
    let note = workspace.join(&run.artifact_paths["note"]);
    let plan = workspace.join(format!("artifacts/{}/plan/1.md", run.id));
    let point = std::env::var("PI_TEST_INTERRUPT_POINT").unwrap();
    if point == "committed" || point == "partial" {
        // Exercise publication directly to stop on either side of SQL commit.
        let snapshot = super::super::snapshot::require(db.conn(), &run.snapshot_hash).unwrap();
        let definition = &snapshot.definition;
        let (_, composition) = super::super::stage(&run, definition).unwrap();
        let mut outputs =
            serde_json::from_value(json!({"note":"published","plan":"# Plan\nDraft"})).unwrap();
        let batch = super::super::publication::Batch::prepare(
            &db,
            &workspace,
            &run,
            definition,
            composition,
            &outputs,
        )
        .unwrap();
        let tx = db.conn().unchecked_transaction().unwrap();
        if point == "partial" {
            outputs.remove("plan");
            assert!(batch.publish(&tx, &outputs).is_err());
            assert_eq!(fs::read_to_string(&note).unwrap(), "published");
            assert!(!plan.exists());
            std::process::exit(83);
        }
        super::super::outputs::Submissions::write(
            &tx,
            &batch,
            &run,
            definition,
            run.active_turn_id.as_deref().unwrap(),
            outputs,
        )
        .unwrap();
        tx.commit().unwrap();
        std::process::exit(83);
    }
    db.conn()
        .create_scalar_function(
            "crash_after_publish",
            0,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8,
            move |_| -> rusqlite::Result<i64> {
                assert_eq!(fs::read_to_string(&note).unwrap(), "uncommitted");
                assert_eq!(fs::read_to_string(&plan).unwrap(), "# Plan\nDraft");
                std::process::exit(83);
            },
        )
        .unwrap();
    db.conn()
        .execute_batch(
            "CREATE TEMP TRIGGER interrupt_stage BEFORE UPDATE ON main.mode_runs
        BEGIN SELECT crash_after_publish(); END;",
        )
        .unwrap();
    mode_runs::complete_stage(&db, &workspace, serde_json::from_value(json!({
        "runId":run.id,"sessionId":run.session_id,"turnId":run.active_turn_id,
        "input":run.input,"summary":"Draft", "artifacts":{"note":"uncommitted","plan":"# Plan\nDraft"}
    })).unwrap()).unwrap();
    panic!("crash trigger not reached");
}

fn interrupt(fx: &Fixture, run: &ModeRun, point: &str) {
    let status = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!(
                "{}::crash_during_publication",
                module_path!().split_once("::").unwrap().1
            ),
        ])
        .env(CHILD_DIR, fx.db.data_dir())
        .env("PI_TEST_INTERRUPT_POINT", point)
        .env("PI_TEST_RUN_ID", &run.id)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(83));
}

#[test]
fn missing_output_directory_explains_recovery_and_preserves_retry() {
    let fx = fixture();
    let draft = start(&fx, &approval_recipe());
    interrupt(&fx, &draft, "before_commit");
    let plan_dir = fx.workspace.join(format!("artifacts/{}/plan", draft.id));
    let moved = fx.workspace.join("moved-plan");
    fs::rename(&plan_dir, &moved).unwrap();
    let fx = fx.restart();
    let error = super::super::publication::recover_run(&fx.db, &draft.id)
        .unwrap_err()
        .to_string();
    assert!(error.starts_with("MODE_ARTIFACT_WRITE:"), "{error}");
    assert!(
        error.contains("Restore the original output directory"),
        "{error}"
    );
    assert!(
        error.contains("artifacts/") && error.contains("/plan"),
        "{error}"
    );
    assert!(!error.contains(&fx.workspace.display().to_string()));
    assert!(!plan_dir.exists());
    assert!(moved.join("1.md").exists());
    fs::rename(moved, &plan_dir).unwrap();
    super::super::publication::recover_run(&fx.db, &draft.id).unwrap();
    assert!(!plan_dir.join("1.md").exists());
}

#[test]
fn interrupted_stage_restores_prior_bytes_and_frees_revision_for_retry() {
    let fx = fixture();
    let draft = start(&fx, &approval_recipe());
    let note = fx.workspace.join(&draft.artifact_paths["note"]);
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "Original notes").unwrap();
    interrupt(&fx, &draft, "before_commit");
    assert_eq!(fs::read_to_string(&note).unwrap(), "uncommitted");
    let fx = fx.restart();
    let run = mode_runs::open_run(&fx.db, &draft.session_id)
        .unwrap()
        .unwrap();
    assert_eq!(run.state, RunState::Paused);
    assert_eq!(fs::read_to_string(&note).unwrap(), "Original notes");
    assert!(!fx
        .workspace
        .join(format!("artifacts/{}/plan/1.md", draft.id))
        .exists());
    assert!(!super::super::store::has_submissions(fx.db.conn(), &draft.id).unwrap());
    let resumed = control_run(&fx, &run, ControlAction::Resume).unwrap();
    let retry = claim(&fx, &resumed.run, "retry", Origin::Approval);
    let pending = submit(
        &fx,
        &retry.run,
        json!({"note":"new notes","plan":"# Plan\nReady"}),
    )
    .unwrap();
    assert_eq!(
        pending.run.wire()["workflowDecision"]["artifactRevision"],
        1
    );
    assert_eq!(fs::read_to_string(&note).unwrap(), "new notes");
}

fn leftovers(path: &std::path::Path) -> Vec<std::path::PathBuf> {
    fs::read_dir(path.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".workflow-")
        })
        .collect()
}

#[test]
fn committed_publication_keeps_new_bytes_and_only_cleans_private_files() {
    let fx = fixture();
    let run = start(&fx, &approval_recipe());
    let note = fx.workspace.join(&run.artifact_paths["note"]);
    let plan = fx.workspace.join(format!("artifacts/{}/plan/1.md", run.id));
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "Original").unwrap();
    interrupt(&fx, &run, "committed");
    assert_eq!(leftovers(&note).len(), 2);
    assert_eq!(fs::read_to_string(&note).unwrap(), "published");
    fs::write(&note, "edited after commit").unwrap();
    let fx = fx.restart().restart();
    assert_eq!(fs::read_to_string(&note).unwrap(), "edited after commit");
    assert_eq!(fs::read_to_string(&plan).unwrap(), "# Plan\nDraft");
    assert!(super::super::store::has_submissions(fx.db.conn(), &run.id).unwrap());
    assert!(leftovers(&note).is_empty() && leftovers(&plan).is_empty());
}

#[test]
fn offline_workspace_retries_without_blocking_startup_or_other_runs() {
    let fx = fixture();
    let run = start(&fx, &approval_recipe());
    let note = fx.workspace.join(&run.artifact_paths["note"]);
    interrupt(&fx, &run, "before_commit");
    let offline = fx.workspace.with_file_name("offline");
    fs::rename(&fx.workspace, &offline).unwrap();
    let fx = fx.restart();
    fs::create_dir(&fx.workspace).unwrap();
    let other = start(&fx, &approval_recipe());
    submit(&fx, &other, json!({"note":"ok","plan":"# Plan\nReady"})).unwrap();
    fs::rename(&fx.workspace, fx.workspace.with_file_name("other")).unwrap();
    fs::rename(offline, &fx.workspace).unwrap();
    assert!(note.exists());
    let _fx = fx.restart().restart();
    assert!(!note.exists());
    assert!(leftovers(&note).is_empty());
}

#[test]
fn interrupted_publication_preserves_edits_and_identical_replacements() {
    for replace in [false, true] {
        let fx = fixture();
        let run = start(&fx, &approval_recipe());
        let note = fx.workspace.join(&run.artifact_paths["note"]);
        fs::create_dir_all(note.parent().unwrap()).unwrap();
        fs::write(&note, "Original").unwrap();
        interrupt(&fx, &run, "before_commit");
        let content = if replace {
            fs::remove_file(&note).unwrap();
            "uncommitted"
        } else {
            "my edit"
        };
        fs::write(&note, content).unwrap();
        let fx = fx.restart();
        assert!(super::super::publication::recover_run(&fx.db, &run.id).is_err());
        assert_eq!(fs::read_to_string(&note).unwrap(), content);
        let backup = leftovers(&note)
            .into_iter()
            .find(|p| p.extension().unwrap() == "bak")
            .unwrap();
        assert_eq!(fs::read_to_string(backup).unwrap(), "Original");
    }
}

#[test]
fn interrupted_partial_batch_restores_only_the_published_output() {
    let fx = fixture();
    let run = start(&fx, &approval_recipe());
    let note = fx.workspace.join(&run.artifact_paths["note"]);
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "Original").unwrap();
    interrupt(&fx, &run, "partial");
    let fx = fx.restart();
    assert_eq!(fs::read_to_string(&note).unwrap(), "Original");
    assert!(leftovers(&note).is_empty());
    assert!(!fx
        .workspace
        .join(format!("artifacts/{}/plan/1.md", run.id))
        .exists());
}

const PUBLICATION: &str = "modeOutputPublication.v1";
const DISCARD: &str = "modeOutputDiscard.v1";

fn pending(fx: &Fixture) -> i64 {
    fx.db
        .conn()
        .query_row("SELECT count(*) FROM kv WHERE ns=?1", [DISCARD], |r| {
            r.get(0)
        })
        .unwrap()
}

fn interrupted_note(fx: &Fixture, point: &str) -> (ModeRun, std::path::PathBuf) {
    let run = start(fx, &approval_recipe());
    let note = fx.workspace.join(&run.artifact_paths["note"]);
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "Original").unwrap();
    interrupt(fx, &run, point);
    assert_eq!(leftovers(&note).len(), 2);
    (run, note)
}

#[test]
fn deletion_discards_both_private_names_without_restoring_public_outputs() {
    for point in ["committed", "before_commit", "partial"] {
        let fx = fixture();
        let (run, note) = interrupted_note(&fx, point);
        let plan = fx.workspace.join(format!("artifacts/{}/plan/1.md", run.id));
        if point == "before_commit" {
            fs::remove_file(&note).unwrap();
        }
        if point == "partial" {
            fs::remove_file(&note).unwrap();
            fs::write(&note, "replacement").unwrap();
        } else if point == "committed" {
            fs::write(&note, "in-place edit").unwrap();
        }
        let visible = (fs::read(&note).ok(), fs::read(&plan).ok());
        assert!(crate::sessions::delete_session(&fx.db, &run.session_id).unwrap());
        assert!(leftovers(&note).is_empty() && leftovers(&plan).is_empty());
        assert!(fx.db.kv_get(PUBLICATION, &run.id).unwrap().is_none());
        assert_eq!(pending(&fx), 0);
        let _fx = fx.restart();
        assert_eq!((fs::read(&note).ok(), fs::read(&plan).ok()), visible);
    }
}

#[test]
fn deletion_retries_only_original_directories_after_restart() {
    let fx = fixture();
    let (run, note) = interrupted_note(&fx, "before_commit");
    let offline = fx.workspace.with_file_name("offline");
    fs::rename(&fx.workspace, &offline).unwrap();
    let fx = fx.restart();
    assert!(crate::sessions::delete_session(&fx.db, &run.session_id).unwrap());
    assert!(fx.db.kv_get(PUBLICATION, &run.id).unwrap().is_none());
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    let fx = fx.restart();
    assert!(pending(&fx) > 0);
    fs::rename(&fx.workspace, fx.workspace.with_file_name("another")).unwrap();
    fs::rename(offline, &fx.workspace).unwrap();
    let fx = fx.restart().restart();
    assert!(leftovers(&note).is_empty());
    assert_eq!(fs::read_to_string(note).unwrap(), "uncommitted");
    assert_eq!(pending(&fx), 0);
}

#[test]
fn deletion_rollback_preserves_recovery_and_other_sessions() {
    let fx = fixture();
    let (run, note) = interrupted_note(&fx, "before_commit");
    let other = start(&fx, &approval_recipe());
    assert!(crate::sessions::delete_session(&fx.db, &other.session_id).unwrap());
    fx.db.conn().execute_batch("CREATE TEMP TRIGGER fail_delete AFTER DELETE ON sessions BEGIN SELECT RAISE(ABORT,'blocked'); END;").unwrap();
    assert!(crate::sessions::delete_session(&fx.db, &run.session_id).is_err());
    assert!(fx.db.kv_get(PUBLICATION, &run.id).unwrap().is_some());
    assert_eq!(pending(&fx), 0);
    assert_eq!(leftovers(&note).len(), 2);
    let _fx = fx.restart();
    assert_eq!(fs::read_to_string(note).unwrap(), "Original");
}

#[test]
fn deletion_preserves_private_replacements_unregistered_names_and_redirected_targets() {
    let fx = fixture();
    let (run, note) = interrupted_note(&fx, "before_commit");
    let unrelated = note.with_file_name(".workflow-00000000-0000-4000-8000-000000000001.tmp");
    fs::write(&unrelated, "uncommitted").unwrap();
    for path in leftovers(&note).into_iter().filter(|p| *p != unrelated) {
        let bytes = fs::read(&path).unwrap();
        fs::rename(
            &path,
            path.with_extension(format!(
                "old-{}",
                path.extension().unwrap().to_string_lossy()
            )),
        )
        .unwrap();
        fs::write(path, bytes).unwrap();
    }
    let plan = fx.workspace.join(format!("artifacts/{}/plan/1.md", run.id));
    let redirected = fx.workspace.join("elsewhere");
    fs::rename(plan.parent().unwrap(), &redirected).unwrap();
    let mut intent = fx.db.kv_get(PUBLICATION, &run.id).unwrap().unwrap();
    intent["files"][1]["target"] = json!(fs::canonicalize(&redirected).unwrap().join("1.md"));
    fx.db.kv_set(PUBLICATION, &run.id, &intent).unwrap();
    assert!(crate::sessions::delete_session(&fx.db, &run.session_id).unwrap());
    let _fx = fx.restart();
    assert_eq!(leftovers(&note).len(), 5);
    assert_eq!(leftovers(&redirected.join("1.md")).len(), 1);
}

#[test]
fn deletion_retries_one_parent_without_revisiting_cleaned_names() {
    let fx = fixture();
    let (run, note) = interrupted_note(&fx, "before_commit");
    let plan = fx.workspace.join(format!("artifacts/{}/plan/1.md", run.id));
    let moved = fx.workspace.join("moved-plan");
    fs::rename(plan.parent().unwrap(), &moved).unwrap();
    let tmp = leftovers(&note)
        .into_iter()
        .find(|p| p.extension().unwrap() == "tmp")
        .unwrap();
    assert!(crate::sessions::delete_session(&fx.db, &run.session_id).unwrap());
    assert_eq!(pending(&fx), 1);
    assert!(leftovers(&note).is_empty());
    assert!(!plan.parent().unwrap().exists());
    fs::hard_link(&note, &tmp).unwrap();
    fs::rename(moved, plan.parent().unwrap()).unwrap();
    let fx = fx.restart();
    assert_eq!(pending(&fx), 0);
    assert!(tmp.exists());
    assert!(leftovers(&plan).is_empty());
    assert_eq!(fs::read_to_string(plan).unwrap(), "# Plan\nDraft");
}

#[test]
fn deletion_supports_legacy_live_intents_but_never_adopts_orphans() {
    let fx = fixture();
    let (run, note) = interrupted_note(&fx, "before_commit");
    let mut intent = fx.db.kv_get(PUBLICATION, &run.id).unwrap().unwrap();
    intent.as_object_mut().unwrap().remove("root_id");
    for file in intent["files"].as_array_mut().unwrap() {
        for field in ["parent_id", "original_id", "staged_id"] {
            file.as_object_mut().unwrap().remove(field);
        }
    }
    fx.db.kv_set(PUBLICATION, &run.id, &intent).unwrap();
    fx.db.kv_set(PUBLICATION, "historical", &intent).unwrap();
    assert!(crate::sessions::delete_session(&fx.db, &run.session_id).unwrap());
    assert!(leftovers(&note).is_empty());
    let fx = fx.restart();
    assert_eq!(
        fx.db.kv_get(PUBLICATION, "historical").unwrap(),
        Some(intent)
    );
    assert_eq!(pending(&fx), 0);
}
