//! Public run actions exercise stage binding, accounting, and budget admission.

use serde_json::{json, Value};

use super::model::{
    ClaimParams, ClaimResult, CompleteStageParams, ControlAction, Origin, ResolveAction,
    ResolveParams, StageOutcome, TurnOutcome, UpdateParams, WaitReason,
};
use super::stage_usage::{StageArrival, StageUsage};
use super::tests::{claim, configure, control_run, fixture, session, settle, start_run, Fixture};
use super::{
    claim_deferred_turn, complete_stage, defer_interlude, open_run, resolve, update, ModeRun,
    RunState,
};
use crate::{session_goals::CheckpointParams, sessions};

fn plan() -> Value {
    serde_json::from_str(include_str!(
        "../../../../packages/agent-runtime/test/fixtures/composed-plan-snapshot.json"
    ))
    .unwrap()
}

fn recipe(stages: Value, artifacts: Value) -> Value {
    json!({
        "version": 2, "id": "stage-budget", "label": "Stage budget", "description": "",
        "source": "user", "permission": "agent", "prompt": "", "returnTo": "agent",
        "artifacts": artifacts, "budget": {"maxTurns": null, "maxTokens": null},
        "composition": {"rulesVersion": 2, "entry": "prepare", "objective": true,
            "ui": {"icon": "target", "overlays": []}}, "stages": stages
    })
}

fn stage(id: &str, next: Value) -> Value {
    json!({
        "id": id, "permission": "agent", "prompt": "Work toward the requested result.",
        "loop": false, "onEnter": [], "onCompaction": [], "exit": [],
        "composition": {"inputs": ["request"], "guidance": [],
            "output": {"history": false, "artifacts": [], "reply": true},
            "roundReplyFallback": true, "onPass": next}
    })
}

fn next(stage: &str) -> Value {
    json!({"stage": stage, "approval": "none"})
}

fn start(fx: &Fixture, recipe: &Value) -> ClaimResult {
    let sid = session(fx, "agent");
    configure(&fx.db, &sid, recipe["id"].as_str().unwrap(), Some(recipe)).unwrap();
    start_run(fx, &sid, "initial-turn")
}

fn complete(fx: &Fixture, run: &ModeRun, outputs: Value) -> StageOutcome {
    complete_stage(
        &fx.db,
        &fx.workspace,
        serde_json::from_value::<CompleteStageParams>(json!({
            "runId": run.id, "sessionId": run.session_id, "turnId": run.active_turn_id,
            "input": run.input, "artifacts": outputs,
        }))
        .unwrap(),
    )
    .unwrap()
}

fn usage(run: &ModeRun) -> StageUsage {
    run.stage_usage().unwrap()
}

#[test]
fn stage_budgets_follow_the_claim_across_transitions_and_revisits() {
    for budget in [json!({"maxTurns": 1}), json!({"maxTokens": 100})] {
        let fx = fixture();
        let mut prepare = stage("prepare", next("review"));
        prepare["composition"]["objective"] = json!({"text": "Stage-local objective"});
        prepare["composition"]["inputs"] = json!(["objective", "request"]);
        prepare["composition"]["budget"] = budget;
        let mut review = stage("review", next("prepare"));
        review["composition"]["objective"] = json!("fromRequest");
        review["composition"]["output"]["artifacts"] = json!(["notes"]);
        review["composition"]["onUnmet"] = json!("finish");
        review["exit"] =
            json!([{"kind": "check", "name": "artifact:nonempty", "artifact": "notes"}]);
        let entry = start(
            &fx,
            &recipe(
                json!([prepare, review]),
                json!([{"id": "notes", "path": "artifacts/{{run.id}}/notes.md", "requiredHeadings": []}]),
            ),
        );
        let initial = &entry.run;
        assert_eq!(initial.input, "Stage-local objective");
        let inputs = entry.workflow_inputs.unwrap();
        assert_eq!(inputs["objective"], "Stage-local objective");
        assert_eq!(inputs["request"], "ship it");
        assert!(initial.wire()["stageUsage"].get("arrival").is_none());
        let moved = complete(&fx, initial, Value::Null).run;
        assert_eq!(moved.stage_id, "review");
        assert_eq!(moved.input, "ship it");
        assert_eq!(moved.rounds_completed, 1);
        assert_eq!(usage(&moved).rounds_completed, 0);
        assert_eq!(usage(&moved).arrival, Some(StageArrival::OnPass));
        let first_end = settle(&fx, &moved, "initial-turn", TurnOutcome::Completed);
        assert!(first_end.continue_run);
        assert_eq!(usage(&first_end.run).tokens_used, 0);
        assert_eq!(first_end.run.tokens_used, 100);
        assert!(!settle(&fx, &moved, "initial-turn", TurnOutcome::Completed).changed);

        let review = claim(&fx, &first_end.run, "review-turn", Origin::Host).run;
        let revisited = complete(&fx, &review, json!({"notes": "All checks passed"})).run;
        let stopped = settle(&fx, &revisited, "review-turn", TurnOutcome::Completed);
        assert_eq!(stopped.run.stage_id, "prepare");
        assert_eq!(stopped.run.input, "Stage-local objective");
        assert_eq!(stopped.run.state, RunState::BudgetExhausted);
        assert!(!stopped.continue_run);
        assert_eq!(stopped.run.rounds_completed, 2);
        assert_eq!(stopped.run.tokens_used, 200);
        assert_eq!(usage(&stopped.run).rounds_completed, 1);
        assert_eq!(usage(&stopped.run).tokens_used, 100);
        assert!(!claim(&fx, &stopped.run, "over-budget", Origin::User).claimed);
        assert!(
            !control_run(&fx, &stopped.run, ControlAction::Resume)
                .unwrap()
                .changed
        );
    }
}

#[test]
fn global_limit_still_blocks_an_unspent_destination() {
    let fx = fixture();
    let mut yaml = recipe(
        json!([
            stage("prepare", next("review")),
            stage("review", json!("finish"))
        ]),
        json!([]),
    );
    yaml["budget"]["maxTurns"] = json!(1);
    let first = start(&fx, &yaml).run;
    let ended = settle(&fx, &first, "initial-turn", TurnOutcome::Completed);
    assert_eq!(ended.run.stage_id, "review");
    assert_eq!(ended.run.state, RunState::BudgetExhausted);
    assert_eq!(usage(&ended.run).rounds_completed, 0);
    assert!(!ended.continue_run);
    assert!(!claim(&fx, &ended.run, "no-work", Origin::Host).claimed);
}

#[test]
fn approval_and_interlude_preserve_usage_and_the_exact_bound_objective() {
    let fx = fixture();
    let mut yaml = plan();
    yaml["composition"]["rulesVersion"] = json!(2);
    yaml["composition"]["objective"] = json!(true);
    yaml["stages"][0]["composition"]["output"] =
        json!({"history": false, "artifacts": [], "reply": true});
    yaml["stages"][0]["composition"]["objective"] = json!("approved:plan");
    yaml["stages"][0]["composition"]["inputs"] = json!(["request", "objective", "approved:plan"]);
    yaml["stages"][1]["composition"]["output"] =
        json!({"history": false, "artifacts": ["plan"], "reply": true});
    yaml["stages"][1]["composition"]["objective"] = json!({"text": "Draft the plan"});
    yaml["stages"][1]["composition"]["budget"] = json!({"maxTurns": 2});
    let first = start(&fx, &yaml).run;
    let edited = update(
        &fx.db,
        UpdateParams {
            session_id: first.session_id.clone(),
            run_id: first.id.clone(),
            expected_revision: first.revision,
            input: Some("Edited draft objective".into()),
            budget: None,
            acceptance: None,
        },
    )
    .unwrap()
    .run;
    let decision = |fx: &Fixture, run: &ModeRun, action, revision| {
        resolve(
            &fx.db,
            ResolveParams {
                session_id: run.session_id.clone(),
                run_id: run.id.clone(),
                expected_revision: run.revision,
                artifact_revision: revision,
                action,
                feedback: None,
            },
        )
        .unwrap()
        .run
    };
    let pending = complete(&fx, &edited, json!({"plan": "rejected bytes"})).run;
    let waiting = settle(&fx, &pending, "initial-turn", TurnOutcome::Completed).run;
    assert_eq!(usage(&waiting).rounds_completed, 0);
    assert_eq!(usage(&waiting).tokens_used, 100);
    let revise = decision(&fx, &waiting, ResolveAction::Reject, Some(1));
    assert_eq!(revise.stage_id, "draft");
    assert_eq!(revise.input, "Edited draft objective");
    assert_eq!(usage(&revise).rounds_completed, 1);
    assert_eq!(usage(&revise).arrival, Some(StageArrival::OnUnmet));

    let draft = claim(&fx, &revise, "draft-again", Origin::Host).run;
    let pending = complete(&fx, &draft, json!({"plan": "approved bytes"})).run;
    let waiting = settle(&fx, &pending, "draft-again", TurnOutcome::Completed).run;
    let fx = fx.restart();
    let waiting_after_restart = open_run(&fx.db, &waiting.session_id).unwrap().unwrap();
    assert_eq!(usage(&waiting_after_restart).rounds_completed, 1);
    assert_eq!(usage(&waiting_after_restart).tokens_used, 200);
    assert_eq!(waiting_after_restart.input, "Edited draft objective");
    let approved = decision(&fx, &waiting_after_restart, ResolveAction::Approve, Some(2));
    assert_eq!(approved.stage_id, "implement");
    assert_eq!(approved.input, "approved bytes");
    assert_eq!(approved.rounds_completed, 2);
    assert_eq!(usage(&approved).arrival, Some(StageArrival::OnPass));
    assert!(!claim(&fx, &approved, "before-start", Origin::User).claimed);
    let started = decision(&fx, &approved, ResolveAction::Start, Some(2));
    let held = defer_interlude(
        &fx.db,
        &started.session_id,
        &started.id,
        "implement",
        started.revision,
    )
    .unwrap();
    let resumed = decision(&fx, &held, ResolveAction::Start, None);
    assert_eq!(resumed.rounds_completed, 2);
    assert_eq!(resumed.tokens_used, 200);
    let implement = claim(&fx, &resumed, "work-turn", Origin::Approval);
    assert!(implement.claimed);
    assert_eq!(usage(&implement.run), usage(&approved));
    let inputs = implement.workflow_inputs.unwrap();
    assert_eq!(inputs["request"], "ship it");
    assert_eq!(inputs["objective"], "approved bytes");
    assert_eq!(inputs["approved"]["plan"]["revision"], 2);
    let finished = complete(&fx, &implement.run, Value::Null).run;
    let final_run = settle(&fx, &finished, "work-turn", TurnOutcome::Completed).run;
    assert_eq!(final_run.state, RunState::Finished);
    assert_eq!(final_run.rounds_completed, 3);
    assert_eq!(usage(&final_run).rounds_completed, 1);
    assert_eq!(usage(&final_run).tokens_used, 100);
}

#[test]
fn missing_entry_binding_is_a_technical_failure_without_a_settlement_leak() {
    let fx = fixture();
    let mut review = stage("review", json!("finish"));
    review["composition"]["objective"] = json!("artifact:notes");
    review["composition"]["inputs"] = json!(["objective", "request"]);
    let recipe = recipe(
        json!([stage("prepare", next("review")), review]),
        json!([{"id": "notes", "path": "artifacts/{{run.id}}/notes.md", "requiredHeadings": []}]),
    );
    let initial = start(&fx, &recipe).run;
    let ended = settle(&fx, &initial, "initial-turn", TurnOutcome::Completed);
    assert_eq!(ended.run.stage_id, "prepare");
    assert_eq!(ended.run.wait_reason, Some(WaitReason::Error));
    assert!(ended.run.active_turn_id.is_none());
    assert_eq!(ended.run.rounds_completed, 0);
    assert_eq!(usage(&ended.run).tokens_used, 100);
    assert!(!ended.continue_run);
    assert!(!settle(&fx, &initial, "initial-turn", TurnOutcome::Completed).changed);

    let path = &initial.artifact_paths["notes"];
    super::artifacts::write(&fx.workspace, path, "Working notes at entry").unwrap();
    let retry = claim(&fx, &ended.run, "retry", Origin::User).run;
    let advanced = settle(&fx, &retry, "retry", TurnOutcome::Completed);
    assert!(advanced.continue_run);
    assert_eq!(advanced.run.input, "Working notes at entry");
    assert_eq!(advanced.run.rounds_completed, 1);
    assert_eq!(advanced.run.tokens_used, 200);
    super::artifacts::write(&fx.workspace, path, "Changed after entry").unwrap();
    let fx = fx.restart();
    let recovered = open_run(&fx.db, &initial.session_id).unwrap().unwrap();
    let resumed = control_run(&fx, &recovered, ControlAction::Resume).unwrap();
    let acquired = claim(&fx, &resumed.run, "review-after-restart", Origin::Host);
    assert!(acquired.claimed);
    assert_eq!(
        acquired.workflow_inputs.unwrap()["objective"],
        "Working notes at entry"
    );
}

#[test]
fn deferred_resume_counts_usage_but_does_not_rebind_or_complete_a_round() {
    let fx = fixture();
    let mut prepare = stage("prepare", json!("finish"));
    prepare["exit"] = json!([{"kind": "check", "name": "artifact:nonempty", "artifact": "notes"}]);
    prepare["composition"]["gateIds"] = json!(["ready"]);
    prepare["composition"]["passById"] = json!({"ready": next("review")});
    prepare["composition"]["objective"] = json!({"text": "Initial objective"});
    prepare["composition"]["inputs"] = json!(["objective", "request"]);
    prepare["composition"]["budget"] = json!({"maxTokens": 200});
    let initial = start(
        &fx,
        &recipe(
            json!([prepare, stage("review", json!("finish"))]),
            json!([{"id": "notes", "path": "artifacts/{{run.id}}/notes.md", "requiredHeadings": []}]),
        ),
    )
    .run;
    let pause = |run: &ModeRun, turn: &str| {
        super::deferred::checkpoint(
            &fx.db,
            &CheckpointParams {
                session_id: run.session_id.clone(),
                run_id: run.id.clone(),
                turn_id: turn.into(),
                note: None,
                resume_in_minutes: Some(1),
            },
            false,
        )
        .unwrap()
        .unwrap()
    };
    let waiting = pause(&initial, "initial-turn");
    let paused = settle(&fx, &waiting, "initial-turn", TurnOutcome::Completed).run;
    assert_eq!(usage(&paused).rounds_completed, 0);
    assert_eq!(usage(&paused).tokens_used, 100);
    let edited = update(
        &fx.db,
        UpdateParams {
            session_id: paused.session_id.clone(),
            run_id: paused.id.clone(),
            expected_revision: paused.revision,
            input: Some("Changed while paused".into()),
            budget: None,
            acceptance: None,
        },
    )
    .unwrap()
    .run;
    fx.db
        .conn()
        .execute(
            "UPDATE mode_workflows SET resume_at_ms=1 WHERE run_id=?1",
            [&edited.id],
        )
        .unwrap();
    let turn = sessions::begin_turn(&fx.db, &edited.session_id, None, None).unwrap();
    let claimed = claim_deferred_turn(
        &fx.db,
        ClaimParams {
            session_id: edited.session_id.clone(),
            run_id: edited.id.clone(),
            expected_revision: edited.revision,
            turn_id: turn.clone(),
            origin: Origin::Host,
        },
    )
    .unwrap();
    assert!(claimed.claimed);
    assert_eq!(
        claimed.workflow_inputs.unwrap()["objective"],
        "Changed while paused"
    );
    let waiting = pause(&claimed.run, &turn);
    let exhausted = settle(&fx, &waiting, &turn, TurnOutcome::Completed).run;
    assert_eq!(exhausted.state, RunState::BudgetExhausted);
    assert_eq!(exhausted.rounds_completed, 0);
    assert_eq!(usage(&exhausted).tokens_used, 200);
    assert!(super::deferred::due_at(fx.db.conn(), &exhausted.id)
        .unwrap()
        .is_none());
}
