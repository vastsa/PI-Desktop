//! Exercises ordered workflow rules through public Host run actions.

use std::fs;

use serde_json::{json, Value};

use crate::mode_runs::model::{ContinueResult, Origin, ResolveAction, ResolveParams, TurnOutcome};
use crate::mode_runs::tests::{claim, configure, fixture, session, settle, start_run, Fixture};
use crate::mode_runs::{self, CompleteStageParams};

use super::{ModeRun, RunState, StageOutcome, StageStatus, WaitReason};

fn stage(id: &str) -> Value {
    json!({
        "id": id, "permission": "agent", "prompt": "Complete the current stage.", "loop": false,
        "onEnter": [], "onCompaction": [], "exit": [],
        "composition": { "inputs": ["request"], "guidance": [], "roundReplyFallback": true,
            "output": { "history": false, "reply": true, "artifacts": [] }, "onPass": "finish" }
    })
}

fn target(stage: &str, approval: &str) -> Value {
    json!({"stage": stage, "approval": approval})
}

fn recipe(stages: Value, artifacts: Value) -> Value {
    json!({
        "version": 2, "id": "ordered-workflow", "label": "Ordered workflow", "description": "",
        "source": "user", "permission": "agent", "prompt": "", "returnTo": "agent",
        "budget": {"maxTurns": null, "maxTokens": null}, "artifacts": artifacts,
        "composition": { "rulesVersion": 2, "entry": "draft", "objective": false,
            "ui": { "icon": "workflow", "overlays": [] } }, "stages": stages
    })
}

fn start(fx: &Fixture, recipe: &Value) -> ModeRun {
    let sid = session(fx, "agent");
    configure(&fx.db, &sid, "ordered-workflow", Some(recipe)).unwrap();
    start_run(fx, &sid, "draft-turn").run
}

fn submit(fx: &Fixture, run: &ModeRun, artifacts: Value) -> anyhow::Result<StageOutcome> {
    mode_runs::complete_stage(
        &fx.db,
        &fx.workspace,
        serde_json::from_value::<CompleteStageParams>(json!({
            "runId": run.id, "sessionId": run.session_id, "turnId": run.active_turn_id,
            "input": run.input, "artifacts": artifacts, "summary": "Submission for review"
        }))
        .unwrap(),
    )
}

fn decide(
    fx: &Fixture,
    run: &ModeRun,
    action: ResolveAction,
    revision: Option<i64>,
) -> anyhow::Result<ContinueResult> {
    mode_runs::resolve(
        &fx.db,
        ResolveParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            action,
            artifact_revision: revision,
            feedback: (action == ResolveAction::Reject).then(|| "  Revise the scope.  ".into()),
        },
    )
}

fn gate_log(fx: &Fixture, run: &ModeRun) -> Vec<(i64, Option<bool>)> {
    fx.db
        .conn()
        .prepare("SELECT gate_index, passed FROM mode_gate_results WHERE run_id=?1 ORDER BY id")
        .unwrap()
        .query_map([&run.id], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn note() -> Value {
    json!({"id":"note", "path":"artifacts/{{run.id}}/note.md", "requiredHeadings":["Outline"]})
}

fn note_draft() -> Value {
    let mut draft = stage("draft");
    draft["composition"]["output"]["artifacts"] = json!(["note"]);
    draft["composition"]["gateIds"] = json!(["format", "content"]);
    draft["exit"] = json!([
        {"kind":"require", "artifact":"note", "onFail":{"retries":0}},
        {"kind":"check", "name":"artifact:nonempty", "artifact":"note"}
    ]);
    draft
}

#[test]
fn only_unanimous_outcomes_take_aggregate_transitions() {
    for (text, verdicts, destination) in [
        ("# Outline\nScope", [true, true], Some("finishWork")),
        (" ", [false, false], Some("fixFormat")),
        ("Not a heading", [false, true], None),
    ] {
        let fx = fixture();
        let mut draft = note_draft();
        draft["composition"]["onPass"] = target("finishWork", "none");
        draft["composition"]["onUnmet"] = target("fixFormat", "none");
        let run = start(
            &fx,
            &recipe(
                json!([draft, stage("finishWork"), stage("fixFormat")]),
                json!([note()]),
            ),
        );
        let done = submit(&fx, &run, json!({"note":text})).unwrap();
        assert_eq!(
            gate_log(&fx, &run),
            vec![(0, Some(verdicts[0])), (1, Some(verdicts[1]))]
        );
        match destination {
            Some(stage_id) => {
                assert_eq!(done.run.stage_id, stage_id);
                assert!(settle(&fx, &done.run, "draft-turn", TurnOutcome::Completed).continue_run);
            }
            None => {
                assert!(matches!(done.status, StageStatus::FinishedUnmet { .. }));
                assert_eq!(done.run.state, RunState::Finished);
                assert!(!settle(&fx, &done.run, "draft-turn", TurnOutcome::Completed).continue_run);
            }
        }
    }
}

#[test]
fn first_matching_outcome_id_routes_and_a_later_pass_does_not_hide_prior_failure() {
    for (early_wait, expected_gates) in [(true, 1), (false, 2)] {
        let fx = fixture();
        let mut draft = note_draft();
        if early_wait {
            draft["composition"]["unmetById"] = json!({"format":"wait"});
        } else {
            draft["composition"]["passById"] = json!({"content":target("fixFormat", "none")});
        }
        let stages = if early_wait {
            json!([draft])
        } else {
            json!([draft, stage("fixFormat")])
        };
        let run = start(&fx, &recipe(stages, json!([note()])));
        let done = submit(&fx, &run, json!({"note":"No heading"})).unwrap();
        assert_eq!(gate_log(&fx, &run).len(), expected_gates);
        if early_wait {
            assert!(matches!(done.status, StageStatus::Blocked { .. }));
            assert_eq!(done.run.wait_reason, Some(WaitReason::TurnEnd));
        } else {
            assert!(
                matches!(done.status, StageStatus::Goto { next_stage_id, .. } if next_stage_id == "fixFormat")
            );
            assert_eq!(done.run.wire()["stageUsage"]["arrival"], "onPass");
        }
    }
}

#[test]
fn normal_end_without_submission_can_finish_or_wait_but_does_not_evaluate_gates() {
    for (wait, outcome, expected) in [
        (true, TurnOutcome::Completed, RunState::Waiting),
        (false, TurnOutcome::Completed, RunState::Finished),
        (false, TurnOutcome::Error, RunState::Waiting),
    ] {
        let fx = fixture();
        let mut draft = note_draft();
        if wait {
            draft["composition"]["unmetWait"] = json!(true);
        }
        let run = start(&fx, &recipe(json!([draft]), json!([note()])));
        let ended = settle(&fx, &run, "draft-turn", outcome);
        assert_eq!(ended.run.state, expected);
        assert_eq!(
            ended.run.wait_reason,
            if wait {
                Some(WaitReason::TurnEnd)
            } else if outcome == TurnOutcome::Error {
                Some(WaitReason::Error)
            } else {
                None
            }
        );
        assert!(gate_log(&fx, &run).is_empty());
        assert!(!ended.continue_run);
    }
}

fn approval_recipe() -> Value {
    let mut draft = stage("draft");
    draft["exit"] = json!([
        {"kind":"require", "artifact":"plan", "onFail":{"retries":0}},
        {"kind":"approve", "artifact":"plan"}
    ]);
    draft["composition"]["output"]["artifacts"] = json!(["note", "plan"]);
    draft["composition"]["gateIds"] = json!([null, "review"]);
    draft["composition"]["onPass"] = target("implement", "manual");
    draft["composition"]["unmetById"] = json!({"review":target("draft", "manual")});
    let mut implement = stage("implement");
    implement["composition"]["inputs"] =
        json!(["request", "objective", "artifact:note", "approved:plan"]);
    implement["composition"]["objective"] = json!("approved:plan");
    let mut out = recipe(
        json!([draft, implement]),
        json!([
            note(), {"id":"plan", "path":"artifacts/{{run.id}}/plan/{{artifact.revision}}.md", "storage":"snapshot", "requiredHeadings":["Plan"]}
        ]),
    );
    out["composition"]["objective"] = json!(true);
    out
}

#[test]
fn approval_cannot_turn_a_persisted_mixed_result_into_aggregate_success() {
    let fx = fixture();
    let draft = start(&fx, &approval_recipe());
    let pending = submit(
        &fx,
        &draft,
        json!({"note":"working notes", "plan":"No heading"}),
    )
    .unwrap();
    assert_eq!(pending.status, StageStatus::AwaitingApproval);
    assert_eq!(gate_log(&fx, &draft), vec![(0, Some(false)), (1, None)]);
    let waiting = settle(&fx, &pending.run, "draft-turn", TurnOutcome::Completed).run;
    let fx = fx.restart();
    let recovered = mode_runs::open_run(&fx.db, &waiting.session_id)
        .unwrap()
        .unwrap();
    let approved = decide(&fx, &recovered, ResolveAction::Approve, Some(1)).unwrap();
    assert!(!approved.continue_run);
    assert_eq!(approved.run.state, RunState::Finished);
    assert_eq!(approved.run.stage_id, "draft");
    assert!(approved
        .run
        .last_error
        .unwrap()
        .contains("missing headings"));
    assert_eq!(
        gate_log(&fx, &draft),
        vec![(0, Some(false)), (1, None), (1, Some(true))]
    );
}

#[test]
fn rejection_id_routes_feedback_then_manual_start_binds_only_the_reviewed_bytes() {
    let fx = fixture();
    let draft = start(&fx, &approval_recipe());
    let pending = submit(
        &fx,
        &draft,
        json!({"note":"first notes", "plan":"# Plan\nFirst"}),
    )
    .unwrap();
    let waiting = settle(&fx, &pending.run, "draft-turn", TurnOutcome::Completed).run;
    let rejected = decide(&fx, &waiting, ResolveAction::Reject, Some(1)).unwrap();
    assert!(!rejected.continue_run);
    assert_eq!(rejected.run.stage_id, "draft");
    let started = decide(&fx, &rejected.run, ResolveAction::Start, None).unwrap();
    let draft2 = claim(&fx, &started.run, "revision-two", Origin::Approval);
    assert_eq!(
        draft2.workflow_inputs.unwrap()["revisionContext"],
        json!({
            "artifact": {"artifactId":"plan", "revision":1, "content":"# Plan\nFirst"}, "feedback":"Revise the scope."
        })
    );
    let plan = "# Plan\nExact second revision.\n";
    let pending2 = submit(
        &fx,
        &draft2.run,
        json!({"note":"second notes", "plan":plan}),
    )
    .unwrap();
    let waiting2 = settle(&fx, &pending2.run, "revision-two", TurnOutcome::Completed).run;
    let revision_path = fx
        .workspace
        .join(format!("artifacts/{}/plan/2.md", draft.id));
    assert_eq!(fs::read_to_string(&revision_path).unwrap(), plan);
    fs::write(
        &revision_path,
        "A workspace edit that did not receive approval",
    )
    .unwrap();
    assert_eq!(
        mode_runs::review_artifact(&fx.db, &draft.session_id, &draft.id, 2)
            .unwrap()
            .content,
        plan
    );
    assert!(decide(&fx, &waiting2, ResolveAction::Approve, Some(1)).is_err());
    let approved = decide(&fx, &waiting2, ResolveAction::Approve, Some(2)).unwrap();
    assert_eq!(approved.run.input, plan);
    assert!(!approved.continue_run);
    let fx = fx.restart();
    let recovered = mode_runs::open_run(&fx.db, &draft.session_id)
        .unwrap()
        .unwrap();
    assert!(decide(&fx, &recovered, ResolveAction::Start, Some(1)).is_err());
    let started = decide(&fx, &recovered, ResolveAction::Start, Some(2)).unwrap();
    fs::write(
        fx.workspace.join(&draft.artifact_paths["note"]),
        "live working bytes",
    )
    .unwrap();
    let work = claim(&fx, &started.run, "implementation", Origin::Approval);
    let inputs = work.workflow_inputs.unwrap();
    assert_eq!(inputs["request"], "ship it");
    assert_eq!(inputs["objective"], plan);
    assert_eq!(
        inputs["approved"]["plan"],
        json!({"artifactId":"plan", "revision":2, "content":plan})
    );
    assert_eq!(inputs["artifacts"]["note"], "live working bytes");
    assert!(inputs.get("revisionContext").is_none());
}

#[test]
fn batch_failure_restores_working_output_and_rolls_back_snapshot_and_gates() {
    let fx = fixture();
    let draft = start(&fx, &approval_recipe());
    let note = fx.workspace.join(&draft.artifact_paths["note"]);
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, "Original notes").unwrap();
    let colliding_revision = fx
        .workspace
        .join(format!("artifacts/{}/plan/1.md", draft.id));
    fs::create_dir_all(&colliding_revision).unwrap();
    assert!(submit(
        &fx,
        &draft,
        json!({"note":"Do not partially publish", "plan":"# Plan\nDraft"})
    )
    .is_err());
    assert_eq!(fs::read_to_string(&note).unwrap(), "Original notes");
    assert!(gate_log(&fx, &draft).is_empty());
    assert!(!super::store::has_submissions(fx.db.conn(), &draft.id).unwrap());
    fs::remove_dir(&colliding_revision).unwrap();
    let retry = submit(
        &fx,
        &draft,
        json!({"note":"Complete batch", "plan":"# Plan\nDraft"}),
    )
    .unwrap();
    assert_eq!(retry.run.wire()["workflowDecision"]["artifactRevision"], 1);
    assert_eq!(fs::read_to_string(&note).unwrap(), "Complete batch");
}

#[test]
fn separate_snapshot_outputs_are_available_to_their_own_gates() {
    let fx = fixture();
    let mut draft = note_draft();
    draft["exit"][1]["artifact"] = json!("plan");
    draft["composition"]["output"]["artifacts"] = json!(["note", "plan"]);
    let mut note = note();
    note["path"] = json!("artifacts/{{run.id}}/note/{{artifact.revision}}.md");
    note["storage"] = json!("snapshot");
    let mut plan = note.clone();
    plan["id"] = json!("plan");
    plan["path"] = json!("artifacts/{{run.id}}/plan/{{artifact.revision}}.md");
    let run = start(&fx, &recipe(json!([draft]), json!([note, plan])));
    let done = submit(&fx, &run, json!({"note":"# Outline", "plan":"Plan text"})).unwrap();
    assert_eq!(done.status, StageStatus::Finished);
    assert_eq!(gate_log(&fx, &run), [(0, Some(true)), (1, Some(true))]);
    for (id, expected) in [("note", "# Outline"), ("plan", "Plan text")] {
        let stored = super::store::latest(fx.db.conn(), &run.id, id)
            .unwrap()
            .unwrap();
        assert_eq!((stored.revision, stored.content.as_str()), (1, expected));
        assert!(super::store::approved(fx.db.conn(), &run.id, id).is_err());
    }
}

#[test]
fn a_working_artifact_read_error_is_not_an_unmet_gate() {
    let fx = fixture();
    let mut draft = note_draft();
    draft["composition"]["onUnmet"] = target("fixFormat", "none");
    let run = start(
        &fx,
        &recipe(json!([draft, stage("fixFormat")]), json!([note()])),
    );
    let path = fx.workspace.join(&run.artifact_paths["note"]);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, [0xff]).unwrap();
    assert!(submit(&fx, &run, json!({}))
        .unwrap_err()
        .to_string()
        .starts_with("MODE_ARTIFACT_READ"));
    assert!(gate_log(&fx, &run).is_empty());
    assert_eq!(
        mode_runs::open_run(&fx.db, &run.session_id)
            .unwrap()
            .unwrap(),
        run
    );
}

#[path = "workflow_publication_tests.rs"]
mod publication_tests;
