//! Persisted goal contract: start / read / CAS update / status machine /
//! clear / usage accumulation and the due-resumption query.

use serde_json::json;

use super::*;
use crate::db::Database;
use crate::sessions;

struct Fixture {
    _dir: tempfile::TempDir,
    db: Database,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    Fixture { _dir: dir, db }
}

fn new_session(fx: &Fixture) -> String {
    sessions::create_session(&fx.db, Some("Goal".into()), None, None, None, None)
        .unwrap()
        .id
}

fn budget(max_turns: Option<i64>) -> GoalBudget {
    GoalBudget {
        max_turns,
        max_tokens: None,
    }
}

/// The wire `errorCode` a failure maps to, without its detail.
fn code(error: anyhow::Error) -> String {
    error
        .to_string()
        .split(':')
        .next()
        .unwrap()
        .trim()
        .to_string()
}

fn start(fx: &Fixture, session_id: &str, objective: &str) -> SessionGoal {
    start_goal(&fx.db, session_id, objective, None, budget(Some(5))).unwrap()
}

#[test]
fn start_reads_back_the_goal_and_its_wire_shape() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start_goal(
        &fx.db,
        &session,
        "Make the failing suite pass",
        Some("Every test is green"),
        GoalBudget {
            max_turns: Some(12),
            max_tokens: Some(50_000),
        },
    )
    .unwrap();
    assert_eq!(goal.revision, 1);
    assert_eq!(goal.status, GoalStatus::Active);
    assert_eq!(goal.turns_used, 0);
    assert_eq!(goal.tokens_used, 0);
    assert_eq!(goal.elapsed_ms, 0);
    assert_eq!(goal.next_due_at, None);
    assert_eq!(goal.last_run_id, None);
    assert_eq!(read_goal(&fx.db, &session).unwrap(), Some(goal.clone()));

    let wire = goal.wire();
    assert_eq!(wire["sessionId"], json!(session));
    assert_eq!(wire["objective"], json!("Make the failing suite pass"));
    assert_eq!(wire["acceptance"], json!("Every test is green"));
    assert_eq!(wire["status"], json!("active"));
    assert_eq!(wire["revision"], json!(1));
    assert_eq!(wire["maxTurns"], json!(12));
    assert_eq!(wire["maxTokens"], json!(50_000));
    assert_eq!(wire["nextDueAt"], json!(null));
    assert_eq!(wire["lastRunId"], json!(null));
    assert_eq!(wire["lastNote"], json!(null));
    assert!(wire["createdAt"].as_str().unwrap().ends_with('Z'));
}

#[test]
fn a_session_without_a_goal_reads_empty() {
    let fx = fixture();
    let session = new_session(&fx);
    assert_eq!(read_goal(&fx.db, &session).unwrap(), None);
    assert!(!clear_goal(&fx.db, &session).unwrap());
}

#[test]
fn a_second_active_goal_is_refused() {
    let fx = fixture();
    let session = new_session(&fx);
    start(&fx, &session, "First objective");
    let error = start_goal(&fx.db, &session, "Second objective", None, budget(None)).unwrap_err();
    assert_eq!(code(error), "GOAL_ACTIVE_EXISTS");
    assert_eq!(
        read_goal(&fx.db, &session).unwrap().unwrap().objective,
        "First objective"
    );
}

#[test]
fn replacing_an_inactive_goal_resets_counters_and_bumps_revision() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "First objective");
    let goal = set_goal_status(&fx.db, &session, GoalStatus::Paused, goal.revision).unwrap();
    assert_eq!(goal.revision, 2);
    record_goal_usage(&fx.db, &session, 3, 900, 1_500).unwrap();

    let replaced = start(&fx, &session, "Second objective");
    assert_eq!(replaced.revision, 3, "the revision must keep increasing");
    assert_eq!(replaced.status, GoalStatus::Active);
    assert_eq!(replaced.objective, "Second objective");
    assert_eq!(replaced.turns_used, 0);
    assert_eq!(replaced.tokens_used, 0);
    assert_eq!(replaced.elapsed_ms, 0);

    // The old revision can no longer act on the new objective.
    let stale = update_goal(
        &fx.db,
        &session,
        2,
        Some("Stale objective"),
        None,
        None,
        None,
    )
    .unwrap_err();
    assert_eq!(code(stale), "GOAL_REVISION_CONFLICT");
}

#[test]
fn update_only_writes_the_fields_it_was_given() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    let goal = update_goal(
        &fx.db,
        &session,
        goal.revision,
        None,
        Some(Some("Acceptance")),
        Some(Some(20)),
        None,
    )
    .unwrap();
    assert_eq!(goal.revision, 2);
    assert_eq!(goal.objective, "Objective");
    assert_eq!(goal.acceptance.as_deref(), Some("Acceptance"));
    assert_eq!(goal.max_turns, Some(20));
    assert_eq!(goal.max_tokens, None);

    // An explicit null clears a nullable field; omitting it leaves it alone.
    let goal = update_goal(
        &fx.db,
        &session,
        goal.revision,
        None,
        Some(None),
        Some(None),
        None,
    )
    .unwrap();
    assert_eq!(goal.revision, 3);
    assert_eq!(goal.acceptance, None);
    assert_eq!(goal.max_turns, None);

    // An edit that changes nothing must not burn a revision.
    let unchanged = update_goal(
        &fx.db,
        &session,
        goal.revision,
        Some("Objective"),
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(unchanged.revision, 3);
}

#[test]
fn acceptance_revision_changes_only_when_the_acceptance_contract_changes() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    assert_eq!(goal.acceptance_revision, 1);
    let revised = update_goal(
        &fx.db,
        &session,
        goal.revision,
        None,
        Some(Some("criterion A")),
        None,
        None,
    )
    .unwrap();
    assert_eq!(revised.acceptance_revision, 2);
    let paused = set_goal_status(&fx.db, &session, GoalStatus::Paused, revised.revision).unwrap();
    assert_eq!(
        paused.acceptance_revision, 2,
        "status control does not invalidate an in-flight acceptance contract"
    );
    let restored = update_goal(
        &fx.db,
        &session,
        paused.revision,
        None,
        Some(None),
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        restored.acceptance_revision, 3,
        "clearing acceptance invalidates the previous contract revision"
    );
}

#[test]
fn update_is_a_compare_and_swap() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    update_goal(
        &fx.db,
        &session,
        goal.revision,
        Some("Edited"),
        None,
        None,
        None,
    )
    .unwrap();
    let error = update_goal(&fx.db, &session, 1, Some("Stale"), None, None, None).unwrap_err();
    assert_eq!(code(error), "GOAL_REVISION_CONFLICT");
    assert_eq!(
        read_goal(&fx.db, &session).unwrap().unwrap().objective,
        "Edited"
    );
}

#[test]
fn invalid_input_is_refused_before_it_reaches_the_table() {
    let fx = fixture();
    let session = new_session(&fx);
    let blank = start_goal(&fx.db, &session, "   ", None, budget(None)).unwrap_err();
    assert_eq!(code(blank), "GOAL_INVALID_ARGUMENT");
    let too_long = start_goal(
        &fx.db,
        &session,
        &"x".repeat(MAX_TEXT_BYTES + 1),
        None,
        budget(None),
    )
    .unwrap_err();
    assert_eq!(code(too_long), "GOAL_INVALID_ARGUMENT");
    let turns = start_goal(&fx.db, &session, "Objective", None, budget(Some(0))).unwrap_err();
    assert_eq!(code(turns), "GOAL_INVALID_ARGUMENT");
    assert_eq!(read_goal(&fx.db, &session).unwrap(), None);

    let missing =
        start_goal(&fx.db, "no-such-session", "Objective", None, budget(None)).unwrap_err();
    assert_eq!(code(missing), "GOAL_SESSION_NOT_FOUND");
}

#[test]
fn status_moves_between_active_and_paused_and_closes_for_good() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    let paused = set_goal_status(&fx.db, &session, GoalStatus::Paused, goal.revision).unwrap();
    assert_eq!(paused.status, GoalStatus::Paused);
    assert_eq!(paused.revision, 2);
    let resumed = set_goal_status(&fx.db, &session, GoalStatus::Active, paused.revision).unwrap();
    assert_eq!(resumed.status, GoalStatus::Active);
    assert_eq!(resumed.revision, 3);
    let achieved =
        set_goal_status(&fx.db, &session, GoalStatus::Achieved, resumed.revision).unwrap();
    assert_eq!(achieved.status, GoalStatus::Achieved);
    assert_eq!(achieved.revision, 4);

    // Terminal is final: no reopen, no further edit, no further close.
    let reopen =
        set_goal_status(&fx.db, &session, GoalStatus::Paused, achieved.revision).unwrap_err();
    assert_eq!(code(reopen), "GOAL_CLOSED");
    let abandon =
        set_goal_status(&fx.db, &session, GoalStatus::Abandoned, achieved.revision).unwrap_err();
    assert_eq!(code(abandon), "GOAL_CLOSED");
    let edit = update_goal(
        &fx.db,
        &session,
        achieved.revision,
        Some("Later"),
        None,
        None,
        None,
    )
    .unwrap_err();
    assert_eq!(code(edit), "GOAL_CLOSED");

    // A closed goal is still readable and can be replaced by a new one.
    assert_eq!(
        read_goal(&fx.db, &session).unwrap().unwrap().status,
        GoalStatus::Achieved
    );
    let fresh = start(&fx, &session, "New objective");
    assert_eq!(fresh.status, GoalStatus::Active);
    assert_eq!(fresh.revision, 5);
}

#[test]
fn a_status_write_is_also_a_compare_and_swap() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    set_goal_status(&fx.db, &session, GoalStatus::Paused, goal.revision).unwrap();
    let error = set_goal_status(&fx.db, &session, GoalStatus::Active, 1).unwrap_err();
    assert_eq!(code(error), "GOAL_REVISION_CONFLICT");
    assert_eq!(
        read_goal(&fx.db, &session).unwrap().unwrap().status,
        GoalStatus::Paused
    );
}

#[test]
fn status_errors_name_a_missing_goal() {
    let fx = fixture();
    let session = new_session(&fx);
    let error = set_goal_status(&fx.db, &session, GoalStatus::Paused, 1).unwrap_err();
    assert_eq!(code(error), "GOAL_NOT_FOUND");
    let error = update_goal(&fx.db, &session, 1, Some("Objective"), None, None, None).unwrap_err();
    assert_eq!(code(error), "GOAL_NOT_FOUND");
}

#[test]
fn clear_removes_the_goal_and_reports_whether_it_existed() {
    let fx = fixture();
    let session = new_session(&fx);
    start(&fx, &session, "Objective");
    assert!(clear_goal(&fx.db, &session).unwrap());
    assert_eq!(read_goal(&fx.db, &session).unwrap(), None);
    assert!(!clear_goal(&fx.db, &session).unwrap());
}

#[test]
fn usage_accumulates_without_bumping_the_revision() {
    let fx = fixture();
    let session = new_session(&fx);
    start(&fx, &session, "Objective");
    record_goal_usage(&fx.db, &session, 1, 1_000, 2_000).unwrap();
    let goal = record_goal_usage(&fx.db, &session, 2, 500, 250)
        .unwrap()
        .unwrap();
    assert_eq!(goal.revision, 1, "usage is not a goal edit");
    assert_eq!(goal.turns_used, 3);
    assert_eq!(goal.tokens_used, 1_500);
    assert_eq!(goal.elapsed_ms, 2_250);

    // Negative deltas cannot rewind a counter past zero.
    let goal = record_goal_usage(&fx.db, &session, -5, -5, -5)
        .unwrap()
        .unwrap();
    assert_eq!(goal.turns_used, 3);

    // Recording for a session that has no goal is a no-op, not an error.
    let other = new_session(&fx);
    assert_eq!(record_goal_usage(&fx.db, &other, 1, 1, 1).unwrap(), None);
}

#[test]
fn next_due_is_set_and_cleared_without_bumping_the_revision() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    let due = set_goal_next_due(&fx.db, &session, Some(1_000)).unwrap();
    assert_eq!(due.next_due_at, Some(1_000));
    assert_eq!(due.revision, goal.revision);
    let cleared = set_goal_next_due(&fx.db, &session, None).unwrap();
    assert_eq!(cleared.next_due_at, None);
    assert_eq!(cleared.revision, goal.revision);

    let negative = set_goal_next_due(&fx.db, &session, Some(-1)).unwrap_err();
    assert_eq!(code(negative), "GOAL_INVALID_ARGUMENT");
    let other = new_session(&fx);
    let missing = set_goal_next_due(&fx.db, &other, Some(1)).unwrap_err();
    assert_eq!(code(missing), "GOAL_NOT_FOUND");
}

#[test]
fn list_due_returns_only_due_active_goals_in_order() {
    let fx = fixture();
    let now = 10_000;
    let due_first = new_session(&fx);
    let due_second = new_session(&fx);
    let future = new_session(&fx);
    let paused = new_session(&fx);
    let achieved = new_session(&fx);
    for (session, objective) in [
        (&due_first, "first"),
        (&due_second, "second"),
        (&future, "future"),
        (&paused, "paused"),
        (&achieved, "achieved"),
    ] {
        start(&fx, session, objective);
    }
    set_goal_next_due(&fx.db, &due_first, Some(now - 50)).unwrap();
    set_goal_next_due(&fx.db, &due_second, Some(now - 10)).unwrap();
    set_goal_next_due(&fx.db, &future, Some(now + 1)).unwrap();
    set_goal_next_due(&fx.db, &paused, Some(now - 1)).unwrap();
    set_goal_next_due(&fx.db, &achieved, Some(now - 1)).unwrap();
    let goal = read_goal(&fx.db, &paused).unwrap().unwrap();
    set_goal_status(&fx.db, &paused, GoalStatus::Paused, goal.revision).unwrap();
    let goal = read_goal(&fx.db, &achieved).unwrap().unwrap();
    set_goal_status(&fx.db, &achieved, GoalStatus::Achieved, goal.revision).unwrap();
    // Closing cancels a pending resumption.
    assert_eq!(
        read_goal(&fx.db, &achieved).unwrap().unwrap().next_due_at,
        None
    );

    let due = list_due_goals(&fx.db, now, 10).unwrap();
    assert_eq!(
        due.iter()
            .map(|goal| goal.objective.as_str())
            .collect::<Vec<_>>(),
        vec!["first", "second"]
    );

    // The page is capped at DUE_LIST_LIMIT.
    assert_eq!(list_due_goals(&fx.db, now, 500).unwrap().len(), 2);
    assert!(list_due_goals(&fx.db, now, 0).unwrap().is_empty());
    assert_eq!(list_due_goals(&fx.db, now - 100, 10).unwrap().len(), 0);
}

#[test]
fn last_run_must_belong_to_the_session() {
    let fx = fixture();
    let session = new_session(&fx);
    let other = new_session(&fx);
    start(&fx, &session, "Objective");
    fx.db
        .conn()
        .execute_batch(&format!(
            "INSERT INTO mode_snapshots(hash,json,created_at) VALUES ('h','{{}}','t');
             INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,
               state,artifact_paths,created_at,updated_at)
               VALUES ('run-1','{other}','goal','h','go','draft','paused','{{}}',1,1);"
        ))
        .unwrap();

    let foreign = set_goal_last_run(&fx.db, &session, Some("run-1")).unwrap_err();
    assert_eq!(code(foreign), "GOAL_RUN_NOT_FOUND");
    assert_eq!(
        read_goal(&fx.db, &session).unwrap().unwrap().last_run_id,
        None
    );

    let missing = set_goal_last_run(&fx.db, &session, Some("no-such-run")).unwrap_err();
    assert_eq!(code(missing), "GOAL_RUN_NOT_FOUND");

    fx.db
        .conn()
        .execute(
            "INSERT INTO mode_runs(id,session_id,mode_id,snapshot_hash,input,stage_id,
               state,artifact_paths,created_at,updated_at)
               VALUES ('run-2',?1,'goal','h','go','draft','paused','{}',1,1)",
            [&session],
        )
        .unwrap();
    assert!(set_goal_last_run(&fx.db, &session, Some("run-2")).unwrap());
    let goal = read_goal(&fx.db, &session).unwrap().unwrap();
    assert_eq!(goal.last_run_id.as_deref(), Some("run-2"));
    assert_eq!(goal.revision, 1, "the run reference is not a goal edit");
    assert!(set_goal_last_run(&fx.db, &session, None).unwrap());
    assert_eq!(
        read_goal(&fx.db, &session).unwrap().unwrap().last_run_id,
        None
    );
}

#[test]
fn deleting_the_session_removes_its_goal() {
    let fx = fixture();
    let session = new_session(&fx);
    start(&fx, &session, "Objective");
    fx.db
        .conn()
        .execute("DELETE FROM sessions WHERE id = ?1", [&session])
        .unwrap();
    let goals: i64 = fx
        .db
        .conn()
        .query_row("SELECT COUNT(*) FROM session_goal_state", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(goals, 0);
}

/// The audit is a structural check: it counts what the artifact claims, and a
/// `reported` verdict must never read as verification.
#[test]
fn an_evidence_line_per_criterion_is_reported_not_verified() {
    use super::audit::GoalAuditVerdict;
    let markdown = "# Objective\nship it\n# Acceptance criteria\n- the suite passes\n- the tray opens\n# Evidence\n- `cargo test`: 42 passed\n- launched the app and opened the tray\n";
    let audit = audit_goal_artifact(markdown);
    assert_eq!(audit.criteria_count, 2);
    assert_eq!(audit.evidence_lines, 2);
    assert_eq!(audit.verdict, GoalAuditVerdict::Reported);
    assert!(!audit.is_insufficient());
    assert!(
        audit.reason.contains("not independent verification"),
        "{}",
        audit.reason
    );
    assert!(audit
        .gate_evidence()
        .starts_with("verdict=reported; criteria=2; evidenceLines=2; reason="));
}

#[test]
fn fewer_evidence_lines_than_criteria_is_insufficient() {
    let markdown = "# Acceptance criteria\n1. the suite passes\n2. the tray opens\n# Evidence\nonly the suite ran\n";
    let audit = audit_goal_artifact(markdown);
    assert_eq!((audit.criteria_count, audit.evidence_lines), (2, 1));
    assert!(audit.is_insufficient());
    assert!(
        audit
            .reason
            .contains("1 evidence lines for 2 acceptance criteria"),
        "{}",
        audit.reason
    );
}

#[test]
fn a_missing_or_empty_evidence_section_is_insufficient() {
    let missing = audit_goal_artifact("# Objective\nship it\n# Acceptance criteria\n- works\n");
    assert!(missing.is_insufficient());
    assert_eq!(missing.evidence_lines, 0);
    assert!(
        missing.reason.contains("no `# Evidence` section"),
        "{}",
        missing.reason
    );

    let empty = audit_goal_artifact("# Acceptance criteria\n- works\n# Evidence\n\n.\n");
    assert!(empty.is_insufficient());
    assert_eq!(empty.evidence_lines, 0);
    assert!(
        empty.reason.contains("no evidence line"),
        "{}",
        empty.reason
    );
}

#[test]
fn placeholder_punctuation_and_fence_lines_are_not_evidence() {
    let markdown = concat!(
        "# Acceptance criteria\n- works\n# Evidence\n",
        "- TODO\n",
        "* TBD: rerun later\n",
        "...\n",
        "—\n",
        "```\n",
        "TODO\n",
        "```\n",
    );
    let audit = audit_goal_artifact(markdown);
    assert_eq!(audit.evidence_lines, 0, "{}", audit.reason);
    assert!(audit.is_insufficient());

    let real =
        audit_goal_artifact("# Acceptance criteria\n- works\n# Evidence\n- npm test: 12 passing\n");
    assert_eq!(real.evidence_lines, 1);
    assert!(!real.is_insufficient());
}

#[test]
fn sections_are_case_insensitive_and_a_fenced_heading_is_not_a_section() {
    let markdown = concat!(
        "## acceptance CRITERIA ##\n",
        "- works\n",
        "## Evidence ##\n",
        "```\n",
        "# Evidence\n",
        "```\n",
        "- the suite ran\n",
    );
    let audit = audit_goal_artifact(markdown);
    // The fenced heading is content, not a section start: both lines stay in
    // the same Evidence section.
    assert_eq!((audit.criteria_count, audit.evidence_lines), (1, 2));
    assert!(!audit.is_insufficient());
}

#[test]
fn only_list_items_count_as_acceptance_criteria() {
    // A prose line declares nothing to match, so the audit has no claim to
    // refuse; list items are what an evidence line is attributed to.
    let prose =
        audit_goal_artifact("# Acceptance criteria\nnone yet\n# Evidence\n- the suite ran\n");
    assert_eq!(prose.criteria_count, 0);
    assert!(!prose.is_insufficient());

    let items = audit_goal_artifact(
        "# Acceptance criteria\n- one\n* two\n3. three\n# Evidence\n- the suite ran\n",
    );
    assert_eq!(items.criteria_count, 3);
    assert!(items.is_insufficient());
}

#[test]
fn every_status_transition_clears_the_pending_due_time() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    // Pause clears the timer; resuming does not inherit the old one.
    set_goal_next_due(&fx.db, &session, Some(1_000)).unwrap();
    let paused = set_goal_status(&fx.db, &session, GoalStatus::Paused, goal.revision).unwrap();
    assert_eq!(paused.next_due_at, None);
    assert_eq!(
        read_goal(&fx.db, &session).unwrap().unwrap().next_due_at,
        None
    );

    let active = set_goal_status(&fx.db, &session, GoalStatus::Active, paused.revision).unwrap();
    assert_eq!(active.next_due_at, None);
    assert!(list_due_goals(&fx.db, 10_000, 10).unwrap().is_empty());

    // Closing from active also cancels a pending timer.
    set_goal_next_due(&fx.db, &session, Some(2_000)).unwrap();
    assert_eq!(list_due_goals(&fx.db, 10_000, 10).unwrap().len(), 1);
    let achieved =
        set_goal_status(&fx.db, &session, GoalStatus::Achieved, active.revision).unwrap();
    assert_eq!(achieved.next_due_at, None);
    assert!(list_due_goals(&fx.db, 10_000, 10).unwrap().is_empty());

    // The same holds when closing from paused.
    let replacement = start(&fx, &session, "Replacement");
    set_goal_next_due(&fx.db, &session, Some(3_000)).unwrap();
    let paused =
        set_goal_status(&fx.db, &session, GoalStatus::Paused, replacement.revision).unwrap();
    assert_eq!(paused.next_due_at, None);
    set_goal_next_due(&fx.db, &session, Some(4_000)).unwrap();
    let abandoned =
        set_goal_status(&fx.db, &session, GoalStatus::Abandoned, paused.revision).unwrap();
    assert_eq!(abandoned.next_due_at, None);
    assert!(list_due_goals(&fx.db, 10_000, 10).unwrap().is_empty());
}

#[test]
fn a_failed_usage_settlement_leaves_the_goal_untouched() {
    let fx = fixture();
    let session = new_session(&fx);
    let goal = start(&fx, &session, "Objective");
    // Force the baseline write of a checkpoint-like settlement to fail after
    // the usage update: a read-only connection refuses both statements, and
    // the transaction must not leave a half-written counter.
    fx.db
        .conn()
        .pragma_update(None, "query_only", true)
        .unwrap();
    let result = (|| -> anyhow::Result<()> {
        let tx = fx.db.conn().unchecked_transaction()?;
        repository::add_usage(&tx, &session, 3, 300, 30)?;
        repository::set_usage_baseline(&tx, &session, "run-1", 3, 300, 30)?;
        tx.commit()?;
        Ok(())
    })();
    assert!(result.is_err());
    fx.db
        .conn()
        .pragma_update(None, "query_only", false)
        .unwrap();
    let current = read_goal(&fx.db, &session).unwrap().unwrap();
    assert_eq!(
        (current.turns_used, current.tokens_used, current.elapsed_ms),
        (0, 0, 0)
    );
    assert_eq!(current.last_run_id, goal.last_run_id);
    assert_eq!(current.revision, goal.revision);
}

#[test]
fn pausing_and_resuming_the_goal_pauses_and_resumes_its_open_run() {
    use crate::mode_runs::{self, StartParams};

    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let session = sessions::create_session(
        &db,
        Some("Goal".into()),
        Some("goal".into()),
        None,
        None,
        Some(workspace.to_string_lossy().into_owned()),
    )
    .unwrap()
    .id;
    let snapshot = serde_json::json!({
        "version": 1, "id": "goal", "label": "Goal", "description": "",
        "permission": "agent", "prompt": "", "source": "builtin",
        "artifacts": [{ "id": "goal", "path": ".pi/goals/{{run.id}}.md",
                        "requiredHeadings": ["Objective"] }],
        "budget": { "maxTurns": 10, "maxTokens": null },
        "returnTo": "agent",
        "stages": [{ "id": "work", "permission": "agent", "loop": true }],
    });
    let prepared = mode_runs::prepare_session_mode(&db, &session, "goal", Some(&snapshot)).unwrap();
    mode_runs::store_session_snapshot(&db, &prepared).unwrap();
    sessions::configure_session_with_mode_snapshot(
        &db,
        &session,
        "goal",
        None,
        None,
        None,
        None,
        None,
        prepared.snapshot_hash(),
    )
    .unwrap();
    mode_runs::configure_session_mode(&db, prepared).unwrap();
    let run = mode_runs::start(
        &db,
        &workspace,
        StartParams {
            session_id: session.clone(),
            input: "work".into(),
            turn_id: "t1".into(),
        },
    )
    .unwrap()
    .run;
    let goal = start_goal(&db, &session, "Objective", None, budget(Some(5))).unwrap();

    let paused = set_goal_status(&db, &session, GoalStatus::Paused, goal.revision).unwrap();
    assert_eq!(
        mode_runs::open_run(&db, &session).unwrap().unwrap().state,
        crate::mode_runs::RunState::Paused,
        "pausing the goal must pause its open run"
    );
    let resumed = set_goal_status(&db, &session, GoalStatus::Active, paused.revision).unwrap();
    assert_eq!(
        mode_runs::open_run(&db, &session).unwrap().unwrap().state,
        crate::mode_runs::RunState::Running,
        "resuming the goal must resume its paused run"
    );
    // Closing leaves the run alone, but the goal has no pending timer.
    set_goal_next_due(&db, &session, Some(10_000)).unwrap();
    let closed = set_goal_status(&db, &session, GoalStatus::Achieved, resumed.revision).unwrap();
    assert_eq!(closed.next_due_at, None);
    assert_eq!(
        mode_runs::open_run(&db, &session).unwrap().unwrap().state,
        crate::mode_runs::RunState::Running,
        "closing does not forcibly stop an open run"
    );
    drop(run);
}

#[test]
fn restart_pauses_legacy_goal_appointments_without_losing_the_checkpoint() {
    let fx = fixture();
    let sid = new_session(&fx);
    let snapshot = json!({
        "version": 1, "id": "goal", "label": "Goal", "description": "",
        "permission": "agent", "prompt": "", "source": "builtin",
        "artifacts": [{ "id": "goal", "path": ".pi/goals/{{run.id}}.md", "requiredHeadings": ["Objective"] }],
        "budget": { "maxTurns": 10, "maxTokens": null }, "returnTo": "agent",
        "stages": [{ "id": "work", "permission": "agent", "loop": true }],
    });
    let workspace = fx._dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let source_turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    let run = mode_runs::start_goal(
        &fx.db,
        &workspace,
        mode_runs::StartParams {
            session_id: sid.clone(),
            turn_id: source_turn.clone(),
            input: "Persistent goal".into(),
        },
        &snapshot,
    )
    .unwrap()
    .run;
    let checkpoint = checkpoint_goal(
        &fx.db,
        CheckpointParams {
            session_id: sid.clone(),
            run_id: run.id.clone(),
            turn_id: source_turn.clone(),
            note: Some("Preserve this note".into()),
            resume_in_minutes: Some(1),
        },
    )
    .unwrap();
    sessions::end_turn(&fx.db, &source_turn, "error", None, None, false).unwrap();
    assert!(checkpoint.goal.next_due_at.unwrap() > now_ms());
    let detached = new_session(&fx);
    start(&fx, &detached, "No current execution");
    set_goal_next_due(&fx.db, &detached, Some(1)).unwrap();
    let terminal = new_session(&fx);
    let goal = start(&fx, &terminal, "Already done");
    let terminal = set_goal_status(&fx.db, &terminal, GoalStatus::Achieved, goal.revision).unwrap();

    let Fixture { _dir, db } = fx;
    drop(db);
    let host = crate::state::AppState::open(_dir.path()).unwrap();
    let db = &host.db;
    let recovered = read_goal(db, &sid).unwrap().unwrap();
    assert_eq!(recovered.status, GoalStatus::Paused);
    assert_eq!(recovered.next_due_at, None);
    assert_eq!(recovered.last_note, checkpoint.goal.last_note);
    assert_eq!(
        recovered.acceptance_revision,
        checkpoint.goal.acceptance_revision
    );
    assert_eq!(recovered.last_run_id.as_deref(), Some(run.id.as_str()));
    let detached = read_goal(db, &detached).unwrap().unwrap();
    assert_eq!(
        (detached.status, detached.next_due_at),
        (GoalStatus::Paused, None)
    );
    assert!(list_due_goals(db, i64::MAX, 10).unwrap().is_empty());
    assert_eq!(read_goal(db, &terminal.session_id).unwrap(), Some(terminal));

    let resumed = change_goal_status(db, &sid, GoalStatus::Active, recovered.revision).unwrap();
    assert!(resumed.continue_run);
    assert_eq!(resumed.goal.next_due_at, None);
    let resumed = resumed.changed_run.unwrap();
    assert_eq!((resumed.id, resumed.state), (run.id, RunState::Running));
}
