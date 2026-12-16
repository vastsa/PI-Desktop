use super::{
    append_draft_thread, authorization, authorize_workflow_tool, claim, command, complete_stage,
    configure, configure_recipe, decide, evidence_recipe, fixture, open_run, plan, session,
    sessions, settle, start_run, submit, CompleteStageParams, ControlAction, Fixture, ModeRun,
    Origin, ResolveAction, RunState, TurnOutcome,
};
use crate::mode_runs::{
    deferred, goal_acceptance, interrupt_stage,
    model::{ContinueResult, WaitReason},
    snapshot, start_goal,
    tests::{definition, mode_row},
    workflow_store, InterruptStageParams, StartParams,
};
use crate::session_goals::CheckpointParams;
use serde_json::{json, Value};

fn plan_with_stop(manual: bool) -> Value {
    let mut recipe = plan();
    for stage in recipe["stages"].as_array_mut().unwrap() {
        stage["composition"]["onInterrupt"] = json!("stop");
        if !manual && stage["id"] == "draft" {
            stage["composition"]["onPass"]["approval"] = json!("none");
        }
    }
    recipe
}

fn request(run: &ModeRun, turn: Option<&str>) -> InterruptStageParams {
    InterruptStageParams {
        session_id: run.session_id.clone(),
        run_id: run.id.clone(),
        stage_id: run.stage_id.clone(),
        expected_revision: run.revision,
        turn_id: turn.map(str::to_owned),
    }
}

fn interrupt(fx: &Fixture, run: &ModeRun, turn: Option<&str>) -> anyhow::Result<ContinueResult> {
    interrupt_stage(&fx.db, request(run, turn))
}

#[test]
fn plan_stop_after_reject_or_approve_preserves_the_decision_and_thread() {
    for (action, stage, verdict) in [
        (ResolveAction::Reject, "draft", "rejected"),
        (ResolveAction::Approve, "implement", "approved"),
    ] {
        let fx = fixture();
        let sid = configure_recipe(&fx, &plan_with_stop(false));
        let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
        let draft = start_run(&fx, &sid, &turn).run;
        append_draft_thread(&fx, &sid, &turn);
        let submitted = submit(&fx, &draft, &turn, &[("plan", "Original proposal")]).run;
        sessions::end_turn(&fx.db, &turn, "completed", None, None, false).unwrap();
        let submitted = settle(&fx, &submitted, &turn, TurnOutcome::Completed).run;
        let branch = decide(&fx, &submitted, Some(1), action).unwrap();
        assert!(branch.continue_run);
        assert_eq!(branch.run.stage_id, stage);
        let work = claim(&fx, &branch.run, "branch-turn", Origin::Approval);
        assert!(work.claimed);

        // Changing the selected snapshot does not change the frozen run policy.
        let mut edited = plan_with_stop(false);
        for stage in edited["stages"].as_array_mut().unwrap() {
            stage["composition"]["onInterrupt"] = json!("pause");
        }
        configure(&fx.db, &sid, &work.run.mode_id, Some(&edited)).unwrap();
        let stopped = interrupt(&fx, &work.run, Some("branch-turn")).unwrap();
        assert!(stopped.changed && !stopped.continue_run);
        assert_eq!(stopped.run.state, RunState::Stopped);
        assert_eq!(stopped.run.stage_id, stage);
        assert_eq!(stopped.run.active_turn_id.as_deref(), Some("branch-turn"));
        assert_eq!(stopped.wire()["interruptTurnId"], "branch-turn");
        assert!(stopped.run.finished_at.is_some());
        assert_eq!(stopped.run.rounds_completed, work.run.rounds_completed);
        assert_eq!(stopped.run.tokens_used, work.run.tokens_used);
        assert!(open_run(&fx.db, &sid).unwrap().is_none());
        assert_eq!(mode_row(&fx.db, &sid).0, "agent");
        assert!(!claim(&fx, &stopped.run, "unwanted", Origin::Host).claimed);
        let auth = authorization(&fx.db, &sid).unwrap().unwrap();
        assert!(authorize_workflow_tool(&fx.db, &auth, &sid, Some("branch-turn"), "Read").is_err());

        let settled = settle(&fx, &stopped.run, "branch-turn", TurnOutcome::Aborted);
        assert!(!settled.continue_run && settled.run.active_turn_id.is_none());
        assert_eq!(settled.run.state, RunState::Stopped);
        assert_eq!(settled.run.rounds_completed, work.run.rounds_completed);
        assert_eq!(settled.run.tokens_used, work.run.tokens_used + 100);
        assert!(!settle(&fx, &stopped.run, "branch-turn", TurnOutcome::Aborted).changed);
        let artifact = workflow_store::latest(fx.db.conn(), &work.run.id, "plan")
            .unwrap()
            .unwrap();
        assert_eq!(artifact.decision, verdict);
        assert_eq!(artifact.content, "Original proposal");
        assert_eq!(
            sessions::get_session(&fx.db, &sid)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            2
        );
    }
}

#[test]
fn interrupt_honors_a_settlement_race_and_the_unclaimed_transition() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan_with_stop(false));
    let draft = start_run(&fx, &sid, "draft-turn").run;
    let submitted = submit(&fx, &draft, "draft-turn", &[("plan", "Proposal")]).run;
    let settled = settle(&fx, &submitted, "draft-turn", TurnOutcome::Completed).run;
    let branch = decide(&fx, &settled, Some(1), ResolveAction::Approve)
        .unwrap()
        .run;
    assert_eq!(branch.stage_id, "implement");
    assert!(branch.active_turn_id.is_none());
    let mut wrong_stage = request(&branch, None);
    wrong_stage.stage_id = draft.stage_id;
    assert!(interrupt_stage(&fx.db, wrong_stage).is_err());
    let mut stale = request(&branch, None);
    stale.expected_revision -= 1;
    assert_eq!(
        interrupt_stage(&fx.db, stale).unwrap_err().to_string(),
        "MODE_REVISION_CONFLICT"
    );
    let stopped = interrupt(&fx, &branch, None).unwrap();
    assert!(stopped.changed && !stopped.continue_run);
    assert_eq!(stopped.run.state, RunState::Stopped);
    assert!(stopped.interrupt_turn_id.is_none());
    assert!(!claim(&fx, &branch, "not-admitted", Origin::Approval).claimed);

    let sid = configure_recipe(&fx, &plan_with_stop(false));
    let draft = start_run(&fx, &sid, "just-ended").run;
    let settled = settle(&fx, &draft, "just-ended", TurnOutcome::Aborted).run;
    assert_eq!(
        settled.state,
        RunState::Paused,
        "generic abort must not stop an opted-in draft"
    );
    let stopped = interrupt(&fx, &draft, Some("just-ended")).unwrap();
    assert!(stopped.changed && !stopped.continue_run);
    assert_eq!(stopped.run.state, RunState::Stopped);
    assert_eq!(stopped.run.rounds_completed, settled.rounds_completed);
    assert_eq!(stopped.run.tokens_used, settled.tokens_used);
    assert!(stopped.interrupt_turn_id.is_none());
}

#[test]
fn stale_bindings_cannot_stop_a_replacement_turn_or_run() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan_with_stop(false));
    let old = start_run(&fx, &sid, "old").run;
    assert!(interrupt(&fx, &old, None).is_err());
    let settled = settle(&fx, &old, "old", TurnOutcome::Aborted).run;
    let newer = claim(&fx, &settled, "newer", Origin::User).run;
    assert!(interrupt(&fx, &newer, Some("old")).is_err());
    let newer = settle(&fx, &newer, "newer", TurnOutcome::Aborted).run;
    assert!(interrupt(&fx, &newer, Some("old")).is_err());
    let to_replace = claim(&fx, &newer, "replace", Origin::User).run;
    command(&fx, &to_replace, ControlAction::Replace);
    let replacement = start_run(&fx, &sid, "replacement").run;
    assert!(interrupt(&fx, &to_replace, Some("replace")).is_err());
    assert!(interrupt(&fx, &replacement, Some("replace")).is_err());
    let mut wrong_session = request(&replacement, Some("replacement"));
    wrong_session.session_id = session(&fx, "agent");
    assert_eq!(
        interrupt_stage(&fx.db, wrong_session)
            .unwrap_err()
            .to_string(),
        "MODE_RUN_NOT_FOUND"
    );
    assert_eq!(open_run(&fx.db, &sid).unwrap().unwrap(), replacement);
}

fn goal(fx: &Fixture, on_interrupt: &str) -> ModeRun {
    let sid = session(fx, "agent");
    let mut recipe = evidence_recipe();
    recipe["id"] = json!("goal");
    recipe["source"] = json!("builtin");
    recipe["stages"][0]["composition"]["onInterrupt"] = json!(on_interrupt);
    start_goal(
        &fx.db,
        &fx.workspace,
        StartParams {
            session_id: sid,
            turn_id: "goal-turn".into(),
            input: "Keep my objective".into(),
        },
        &recipe,
    )
    .unwrap()
    .run
}

#[test]
fn goal_interrupt_pauses_in_place_and_cancels_any_scheduled_resume() {
    for scheduled in [false, true] {
        let fx = fixture();
        let run = goal(&fx, "pause");
        let sid = &run.session_id;
        let mut run = goal_acceptance::initialize(
            &fx.db,
            goal_acceptance::InitializeParams {
                session_id: sid.clone(),
                run_id: run.id,
                turn_id: "goal-turn".into(),
                acceptance: "- Keep my acceptance".into(),
            },
        )
        .unwrap();
        if scheduled {
            run = deferred::checkpoint(
                &fx.db,
                &CheckpointParams {
                    session_id: sid.clone(),
                    run_id: run.id.clone(),
                    turn_id: "goal-turn".into(),
                    note: Some("Waiting for an external result".into()),
                    resume_in_minutes: Some(1),
                },
                false,
            )
            .unwrap()
            .unwrap();
            assert!(deferred::due_at(fx.db.conn(), &run.id).unwrap().is_some());
        }
        let paused = interrupt(&fx, &run, Some("goal-turn")).unwrap();
        assert!(paused.changed && !paused.continue_run);
        assert_eq!(paused.run.state, RunState::Paused);
        assert_eq!(paused.run.stage_id, run.stage_id);
        assert_eq!(paused.run.input, run.input);
        assert_eq!(paused.run.rounds_completed, run.rounds_completed);
        assert_eq!(paused.run.tokens_used, run.tokens_used);
        assert_eq!(paused.run.active_turn_id, run.active_turn_id);
        assert_eq!(
            paused.run.wire()["details"]["acceptance"],
            "- Keep my acceptance"
        );
        assert!(deferred::due_at(fx.db.conn(), &run.id).unwrap().is_none());
        let settled = settle(&fx, &paused.run, "goal-turn", TurnOutcome::Aborted);
        assert_eq!(settled.run.state, RunState::Paused);
        assert!(settled.run.active_turn_id.is_none());
        assert_eq!(settled.run.rounds_completed, run.rounds_completed);
        assert!(!settled.continue_run);
    }
}

#[test]
fn pending_approval_manual_start_and_model_blocker_are_not_overridden() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan_with_stop(true));
    let draft = start_run(&fx, &sid, "proposal").run;
    let submitted = submit(&fx, &draft, "proposal", &[("plan", "Pending proposal")]).run;
    let skipped = interrupt(&fx, &submitted, Some("proposal")).unwrap();
    assert!(!skipped.changed && skipped.run.workflow_decision.is_some());
    let waiting = settle(&fx, &submitted, "proposal", TurnOutcome::Aborted).run;
    assert_eq!(waiting.workflow_decision, submitted.workflow_decision);
    let start = decide(&fx, &waiting, Some(1), ResolveAction::Approve)
        .unwrap()
        .run;
    let skipped = interrupt(&fx, &start, None).unwrap();
    assert!(!skipped.changed && skipped.run.workflow_decision == start.workflow_decision);

    let blocked = goal(&fx, "stop");
    let blocked = complete_stage(
        &fx.db,
        &fx.workspace,
        CompleteStageParams {
            session_id: blocked.session_id,
            run_id: blocked.id,
            turn_id: "goal-turn".into(),
            summary: "Service unavailable".into(),
            artifacts: None,
            input: Some(blocked.input),
            goal_acceptance_revision: None,
            report: Some(json!({
                "status": "blocked",
                "outcomes": [{"criterion": "works", "outcome": "unverified", "evidence": "service unavailable"}],
                "remainingWork": ["run integration tests"],
                "blockerReason": "service unavailable"
            })),
        },
    )
    .unwrap()
    .run;
    assert_eq!(blocked.wait_reason, Some(WaitReason::Blocked));
    let skipped = interrupt(&fx, &blocked, Some("goal-turn")).unwrap();
    assert!(!skipped.changed);
    let settled = settle(&fx, &blocked, "goal-turn", TurnOutcome::Aborted);
    assert_eq!(settled.run.wait_reason, Some(WaitReason::Blocked));
    assert!(settled.run.completion_report.is_some());
}

#[test]
fn optional_snapshot_policy_is_strict_and_legacy_aborts_are_unchanged() {
    let mut old_v2 = plan();
    for stage in old_v2["stages"].as_array_mut().unwrap() {
        stage["composition"]
            .as_object_mut()
            .unwrap()
            .remove("onInterrupt");
    }
    for invalid in [json!("Pause"), json!("finish"), json!(false), Value::Null] {
        let mut recipe = old_v2.clone();
        recipe["stages"][0]["composition"]["onInterrupt"] = invalid;
        let id = recipe["id"].as_str().unwrap();
        assert!(snapshot::validate(&recipe, id).is_err());
    }
    let v1 = definition(
        "review",
        "contract",
        json!([{ "id": "draft", "permission": "contract", "loop": false, "exit": [] }]),
    );
    for recipe in [v1, old_v2] {
        let fx = fixture();
        let sid = configure_recipe(&fx, &recipe);
        let run = start_run(&fx, &sid, "legacy-turn").run;
        let skipped = interrupt(&fx, &run, Some("legacy-turn")).unwrap();
        assert!(!skipped.changed && !skipped.continue_run);
        assert_eq!(skipped.run.revision, run.revision);
        assert_eq!(skipped.run.state, RunState::Running);
        let settled = settle(&fx, &run, "legacy-turn", TurnOutcome::Aborted);
        assert_eq!(settled.run.state, RunState::Paused);
    }
}
