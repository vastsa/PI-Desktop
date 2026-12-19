use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::model::{
    ControlAction, ControlParams, Origin, ResolveAction, ResolveParams, RunState, SettleParams,
    StageStatus, TurnOutcome, UpdateParams,
};
use super::tests::{claim, configure, fixture, session, settle, start_run, Fixture};
use super::{
    authorization, authorize_workflow_tool, complete_stage, control, open_run, recover, resolve,
    review_artifact, settle_turn, update, CompleteStageParams, ModeRun,
};
use crate::sessions;

fn plan() -> Value {
    serde_json::from_str(include_str!(
        "../../../../packages/agent-runtime/test/fixtures/composed-plan-snapshot.json"
    ))
    .unwrap()
}

fn configure_recipe(fx: &Fixture, recipe: &Value) -> String {
    let sid = session(fx, "agent");
    configure(&fx.db, &sid, recipe["id"].as_str().unwrap(), Some(recipe)).unwrap();
    sid
}

fn submit(
    fx: &Fixture,
    run: &ModeRun,
    turn: &str,
    outputs: &[(&str, &str)],
) -> super::model::StageOutcome {
    complete_stage(
        &fx.db,
        &fx.workspace,
        CompleteStageParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            turn_id: turn.into(),
            summary: format!("Handoff from {turn}"),
            artifacts: Some(
                outputs
                    .iter()
                    .map(|(id, text)| (id.to_string(), text.to_string()))
                    .collect::<BTreeMap<_, _>>(),
            ),
            input: Some(run.input.clone()),
            goal_acceptance_revision: None,
            report: None,
        },
    )
    .unwrap()
}

fn decide(
    fx: &Fixture,
    run: &ModeRun,
    revision: Option<i64>,
    action: ResolveAction,
) -> anyhow::Result<super::model::ContinueResult> {
    resolve(
        &fx.db,
        ResolveParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            artifact_revision: revision,
            feedback: None,
            action,
        },
    )
}

#[test]
fn replacement_retires_the_exact_run_but_preserves_its_mode() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let original = start_run(&fx, &sid, "old-turn").run;
    let replaced = command(&fx, &original, ControlAction::Replace);
    assert_eq!(replaced.interrupt_turn_id.as_deref(), Some("old-turn"));
    assert_eq!(replaced.run.state, RunState::Stopped);
    assert!(open_run(&fx.db, &sid).unwrap().is_none());
    let next = start_run(&fx, &sid, "new-turn").run;
    assert_ne!(original.id, next.id);
    assert_eq!(original.mode_id, next.mode_id);
    assert_eq!(next.stage_id, "draft");
    assert!(next.workflow_decision.is_none());
}

#[test]
fn replacement_does_not_discard_pending_artifact_approval() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let original = start_run(&fx, &sid, "old-turn").run;
    let submitted = submit(&fx, &original, "old-turn", &[("plan", "Review me.")]).run;
    let rejected = control(
        &fx.db,
        ControlParams {
            session_id: sid.clone(),
            run_id: submitted.id.clone(),
            expected_revision: submitted.revision,
            action: ControlAction::Replace,
        },
    );
    assert_eq!(rejected.unwrap_err().to_string(), "MODE_CLAIM_REJECTED");
    assert_eq!(
        open_run(&fx.db, &sid).unwrap().unwrap().wire()["workflowDecision"],
        submitted.wire()["workflowDecision"]
    );
}

fn command(fx: &Fixture, run: &ModeRun, action: ControlAction) -> super::model::ContinueResult {
    control(
        &fx.db,
        ControlParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            action,
        },
    )
    .unwrap()
}

#[test]
fn rejects_revision_one_and_requires_approval_then_start_for_revision_two() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let first = start_run(&fx, &sid, "draft-1");
    assert_eq!(first.run.stage_id, "draft");
    assert_eq!(first.workflow_inputs.unwrap(), json!({"request":"ship it"}));
    let auth = authorization(&fx.db, &sid).unwrap().unwrap();
    authorize_workflow_tool(&fx.db, &auth, &sid, Some("draft-1"), "Read").unwrap();
    for tool in ["Write", "Edit", "Bash", "plugins__write", "BrowserPreview"] {
        assert_eq!(
            authorize_workflow_tool(&fx.db, &auth, &sid, Some("draft-1"), tool)
                .unwrap_err()
                .to_string(),
            "MODE_INSPECT_READ_ONLY"
        );
    }
    let submitted = submit(&fx, &first.run, "draft-1", &[("plan", "Revision one.")]);
    assert_eq!(submitted.status, StageStatus::AwaitingApproval);
    assert_eq!(
        submitted.run.wire()["workflowDecision"]["artifactRevision"],
        1
    );
    assert!(decide(&fx, &submitted.run, Some(1), ResolveAction::Approve).is_err());
    let first = settle(&fx, &submitted.run, "draft-1", TurnOutcome::Completed).run;
    assert!(!claim(&fx, &first, "ordinary-message", Origin::User).claimed);
    assert!(!command(&fx, &first, ControlAction::Resume).continue_run);
    let rejected = resolve(
        &fx.db,
        ResolveParams {
            session_id: sid.clone(),
            run_id: first.id.clone(),
            expected_revision: first.revision,
            artifact_revision: Some(1),
            action: ResolveAction::Reject,
            feedback: Some("  Narrow the scope.  ".into()),
        },
    )
    .unwrap();
    assert!(rejected.continue_run);
    assert_eq!(rejected.run.stage_id, "draft");
    recover(&fx.db).unwrap();
    let waiting = open_run(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(waiting.state, RunState::Paused);
    let resumed = command(&fx, &waiting, ControlAction::Resume);
    assert!(resumed.continue_run);
    let revised = claim(&fx, &resumed.run, "draft-2", Origin::Approval);
    assert_eq!(
        revised.workflow_inputs.as_ref().unwrap()["revisionContext"],
        json!({
            "artifact": {"artifactId":"plan","revision":1,"content":"Revision one."},
            "feedback":"Narrow the scope."
        })
    );
    let submitted = submit(
        &fx,
        &revised.run,
        "draft-2",
        &[(
            "plan",
            "Revision two, exact bytes.
",
        )],
    );
    let second = settle(&fx, &submitted.run, "draft-2", TurnOutcome::Completed).run;
    assert_eq!(
        review_artifact(&fx.db, &sid, &second.id, 2)
            .unwrap()
            .content,
        "Revision two, exact bytes.
"
    );
    assert!(review_artifact(&fx.db, &sid, &second.id, 1).is_err());
    let other = session(&fx, "agent");
    assert!(review_artifact(&fx.db, &other, &second.id, 2).is_err());
    assert!(decide(&fx, &second, Some(1), ResolveAction::Approve).is_err());
    let approved = decide(&fx, &second, Some(2), ResolveAction::Approve).unwrap();
    assert!(!approved.continue_run);
    assert_eq!(approved.run.wire()["workflowDecision"]["kind"], "start");
    for origin in [Origin::User, Origin::Host, Origin::Approval] {
        assert!(!claim(&fx, &approved.run, "not-started", origin).claimed);
    }
    assert!(!command(&fx, &approved.run, ControlAction::Resume).continue_run);
    assert!(decide(&fx, &second, Some(2), ResolveAction::Approve).is_err());
    recover(&fx.db).unwrap();
    let waiting = open_run(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(
        waiting.wire()["workflowDecision"],
        json!({"kind":"start", "artifactId":"plan", "artifactRevision":2})
    );
    for revision in [None, Some(1)] {
        let rejected_start = decide(&fx, &waiting, revision, ResolveAction::Start).unwrap_err();
        assert_eq!(
            rejected_start.to_string(),
            "MODE_ARTIFACT_REVISION_CONFLICT"
        );
    }
    let mut foreign = waiting.clone();
    foreign.session_id = other;
    assert!(decide(&fx, &foreign, Some(2), ResolveAction::Start).is_err());
    configure(&fx.db, &sid, "agent", None).unwrap();
    let started = decide(&fx, &waiting, Some(2), ResolveAction::Start).unwrap();
    assert!(decide(&fx, &waiting, Some(2), ResolveAction::Start).is_err());
    assert!(started.continue_run);
    assert!(!claim(&fx, &started.run, "user-after-detached-start", Origin::User).claimed);
    assert!(!claim(&fx, &started.run, "draft-2", Origin::Approval).claimed);
    let implementation = claim(&fx, &started.run, "implementation", Origin::Approval);
    let auth = authorization(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(auth.mode, "reviewed-change");
    assert_eq!(
        sessions::session_mode(&fx.db, &sid).unwrap().as_deref(),
        Some("agent")
    );
    assert!(authorize_workflow_tool(&fx.db, &auth, &sid, None, "Write").is_err());
    authorize_workflow_tool(&fx.db, &auth, &sid, Some("implementation"), "Write").unwrap();
    assert_eq!(
        implementation.workflow_inputs.unwrap()["approved"]["plan"],
        json!({
            "artifactId":"plan", "revision":2, "content":"Revision two, exact bytes.\n"
        })
    );
    let finished = settle(
        &fx,
        &implementation.run,
        "implementation",
        TurnOutcome::Completed,
    );
    assert_eq!(finished.run.state, RunState::Finished);
    assert_eq!(finished.run.rounds_completed, 3);
    assert!(!finished.continue_run);
    let auth = authorization(&fx.db, &sid).unwrap().unwrap();
    assert!(authorize_workflow_tool(&fx.db, &auth, &sid, Some("implementation"), "Write").is_err());
}

#[test]
fn composed_plan_decisions_and_claims_follow_the_frozen_run_not_the_input_mode() {
    for (action, destination) in [
        (ResolveAction::Approve, "implement"),
        (ResolveAction::Reject, "draft"),
    ] {
        let fx = fixture();
        let sid = session(&fx, "plan");
        let mut snapshot = builtin_recipe("plan");
        snapshot["stages"][1]["composition"]["onPass"]["approval"] = json!("none");
        let draft = super::start_builtin(
            &fx.db,
            &fx.workspace,
            super::StartParams {
                session_id: sid.clone(),
                input: "Only the original scope".into(),
                turn_id: "draft".into(),
            },
            &snapshot,
        )
        .unwrap()
        .run;
        let submitted = submit(&fx, &draft, "draft", &[("plan", "# Exact approved scope")]);
        let waiting = settle(&fx, &submitted.run, "draft", TurnOutcome::Completed).run;
        configure(&fx.db, &sid, "agent", None).unwrap();
        assert!(!claim(&fx, &waiting, "before-decision", Origin::Approval).claimed);
        assert_eq!(
            decide(&fx, &waiting, Some(9), action)
                .unwrap_err()
                .to_string(),
            "MODE_ARTIFACT_REVISION_CONFLICT"
        );
        let decided = decide(&fx, &waiting, Some(1), action).unwrap();
        assert!(decided.continue_run);
        assert_eq!(decided.run.stage_id, destination);
        assert!(!claim(&fx, &decided.run, "ordinary-user-turn", Origin::User).claimed);
        let next = claim(&fx, &decided.run, "continuation", Origin::Approval);
        assert!(next.claimed);
        assert_eq!(next.run.id, waiting.id);
        let auth = authorization(&fx.db, &sid).unwrap().unwrap();
        assert_eq!(auth.mode, "plan");
        assert!(authorize_workflow_tool(&fx.db, &auth, &sid, Some("draft"), "Read").is_err());
        authorize_workflow_tool(&fx.db, &auth, &sid, Some("continuation"), "Read").unwrap();
        if destination == "draft" {
            let denied =
                authorize_workflow_tool(&fx.db, &auth, &sid, Some("continuation"), "Write")
                    .unwrap_err();
            assert_eq!(denied.to_string(), "MODE_INSPECT_READ_ONLY");
            let revised = submit(
                &fx,
                &next.run,
                "continuation",
                &[("plan", "# Revised read-only scope")],
            );
            assert_eq!(revised.status, StageStatus::AwaitingApproval);
            assert_eq!(
                revised.run.wire()["workflowDecision"]["artifactRevision"],
                2
            );
        } else {
            authorize_workflow_tool(&fx.db, &auth, &sid, Some("continuation"), "Write").unwrap();
            assert_eq!(
                next.workflow_inputs.unwrap()["approved"]["plan"]["content"],
                "# Exact approved scope"
            );
        }
        assert_eq!(
            sessions::session_mode(&fx.db, &sid).unwrap().as_deref(),
            Some("agent")
        );
    }
}

#[test]
fn detached_decision_waits_for_an_unrelated_live_turn() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let draft = start_run(&fx, &sid, "draft").run;
    let draft = submit(&fx, &draft, "draft", &[("plan", "# Existing plan")]).run;
    let waiting = settle(&fx, &draft, "draft", TurnOutcome::Completed).run;
    configure(&fx.db, &sid, "agent", None).unwrap();
    sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    let refused = decide(&fx, &waiting, Some(1), ResolveAction::Approve).unwrap_err();
    assert_eq!(refused.to_string(), "MODE_TURN_ACTIVE");
    assert_eq!(open_run(&fx.db, &sid).unwrap(), Some(waiting));
}

#[test]
fn ptc_execution_is_frozen_but_never_grants_builtin_authority_to_custom_stages() {
    let fx = fixture();
    let mut ptc = builtin_recipe("ptc");
    ptc["artifacts"] = json!([]);
    ptc["composition"]["entry"] = json!("work");
    ptc["stages"].as_array_mut().unwrap().truncate(1);
    ptc["stages"][0]["id"] = json!("work");
    ptc["stages"][0]["execution"] = json!("ptc");
    ptc["stages"][0]["composition"]["inputs"] = json!(["request"]);
    let sid = session(&fx, "ptc");
    let params = |sid: &str| super::StartParams {
        session_id: sid.into(),
        input: "work".into(),
        turn_id: "turn".into(),
    };
    let run = super::start_explicit(&fx.db, &fx.workspace, params(&sid), &ptc, None)
        .unwrap()
        .run;
    configure(&fx.db, &sid, "plan", None).unwrap();
    assert_eq!(open_run(&fx.db, &sid).unwrap(), Some(run));
    assert!(super::allows_builtin_agent_tools(&fx.db, &sid).unwrap());
    assert_eq!(
        authorization(&fx.db, &sid).unwrap().unwrap().plugin_mode(),
        "ptc"
    );

    let sid = session(&fx, "ptc");
    let run = super::start_builtin(&fx.db, &fx.workspace, params(&sid), &ptc)
        .unwrap()
        .run;
    let done = submit(&fx, &run, "turn", &[]).run;
    settle(&fx, &done, "turn", TurnOutcome::Completed);
    assert_eq!(
        sessions::session_mode(&fx.db, &sid).unwrap().as_deref(),
        Some("ptc")
    );

    let mut custom = plan();
    custom["stages"][0]["execution"] = json!("direct");
    custom["stages"][1]["execution"] = json!("ptc");
    let sid = configure_recipe(&fx, &custom);
    start_run(&fx, &sid, "read");
    configure(&fx.db, &sid, "ptc", None).unwrap();
    let auth = authorization(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(auth.policy, super::ToolPolicy::Inspect);
    assert!(!super::allows_builtin_agent_tools(&fx.db, &sid).unwrap());
    assert!(authorize_workflow_tool(&fx.db, &auth, &sid, Some("read"), "Bash").is_err());
    custom["stages"][1]["execution"] = json!("invalid");
    assert!(super::snapshot::validate(&custom, "reviewed-change").is_err());
}

fn builtin_recipe(id: &str) -> Value {
    let mut value = plan();
    value["id"] = json!(id);
    value["source"] = json!("builtin");
    value
}

#[test]
fn composed_agent_cannot_enter_legacy_plan_mid_claim() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    super::start_builtin(
        &fx.db,
        &fx.workspace,
        super::StartParams {
            session_id: sid.clone(),
            input: "draft".into(),
            turn_id: turn.clone(),
        },
        &builtin_recipe("agent"),
    )
    .unwrap();
    let result = crate::plans::PlanManager.enter(&fx.db, &sid, &turn, "enter", "plan");
    assert!(result.is_err());
    assert_eq!(
        sessions::session_mode(&fx.db, &sid).unwrap().as_deref(),
        Some("agent")
    );
}

#[test]
fn composed_plan_entry_rejects_a_closed_turn_before_agent_accounting_finishes() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    let params = |input: &str| super::StartParams {
        session_id: sid.clone(),
        turn_id: turn.clone(),
        input: input.into(),
    };
    let agent = super::start_builtin(
        &fx.db,
        &fx.workspace,
        params("Original request"),
        &builtin_recipe("agent"),
    )
    .unwrap()
    .run;
    let mut plan = builtin_recipe("plan");
    plan["composition"]["objective"] = json!(true);
    plan["stages"][1]["composition"]["inputs"] = json!(["objective"]);
    sessions::end_turn(&fx.db, &turn, "completed", None, None, false).unwrap();
    let error = super::enter_plan(
        &fx.db,
        &fx.workspace,
        params("Draft only"),
        &agent.id,
        &plan,
    )
    .err()
    .unwrap();
    assert_eq!(error.to_string(), "MODE_CLAIM_MISMATCH");
    assert_eq!(super::list_open(&fx.db, &sid).unwrap(), vec![agent]);
    assert_eq!(
        sessions::session_mode(&fx.db, &sid).unwrap().as_deref(),
        Some("agent")
    );
}

#[test]
fn composed_plan_entry_transfers_only_the_live_claim_and_preserves_the_request() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
    let start = |turn: &str, input: &str| super::StartParams {
        session_id: sid.clone(),
        turn_id: turn.into(),
        input: input.into(),
    };
    let agent = super::start_builtin(
        &fx.db,
        &fx.workspace,
        start(&turn, "Original request"),
        &builtin_recipe("agent"),
    )
    .unwrap()
    .run;
    let mut plan = builtin_recipe("plan");
    plan["composition"]["objective"] = json!(true);
    plan["stages"][1]["composition"]["inputs"] = json!(["objective"]);
    let enter = |turn: &str, objective: &str, definition: &Value| {
        super::enter_plan(
            &fx.db,
            &fx.workspace,
            start(turn, objective),
            &agent.id,
            definition,
        )
    };
    let mut custom = plan.clone();
    custom["source"] = json!("user");
    let mut incomplete = plan.clone();
    incomplete.as_object_mut().unwrap().remove("composition");
    for invalid in [&custom, &incomplete] {
        let error = enter(&turn, "Draft only", invalid).err().unwrap();
        assert!(
            error.to_string().starts_with("MODE_SNAPSHOT_INVALID"),
            "{error}"
        );
        assert_eq!(super::open_run(&fx.db, &sid).unwrap(), Some(agent.clone()));
    }
    let mut writable = plan.clone();
    writable["stages"][1]["permission"] = json!("agent");
    assert!(enter(&turn, "Draft only", &writable).is_err());
    assert!(enter("another-turn", "Draft only", &plan).is_err());
    assert!(enter(&turn, "  ", &plan).is_err());
    assert_eq!(super::open_run(&fx.db, &sid).unwrap(), Some(agent.clone()));
    assert_eq!(
        sessions::session_mode(&fx.db, &sid).unwrap().as_deref(),
        Some("agent")
    );

    let claim = enter(&turn, "Draft only", &plan).unwrap();
    assert!(claim.run.claimed_by(&turn));
    assert_eq!(claim.run.stage_id, "draft");
    assert_eq!(claim.workflow_inputs.unwrap()["objective"], "Draft only");
    assert_eq!(
        super::workflow_store::request(fx.db.conn(), &claim.run.id).unwrap(),
        "Original request"
    );
    assert_eq!(
        super::list_open(&fx.db, &sid).unwrap(),
        vec![claim.run.clone()]
    );
    assert!(enter(&turn, "Duplicate", &plan).is_err());
    let auth = authorization(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(auth.policy, super::ToolPolicy::Inspect);
    assert!(authorize_workflow_tool(&fx.db, &auth, &sid, Some(&turn), "Read").is_ok());
    assert!(authorize_workflow_tool(&fx.db, &auth, &sid, Some(&turn), "Write").is_err());
    let draft = submit(&fx, &claim.run, &turn, &[("plan", "# Exact draft")]);
    assert!(draft.run.workflow_decision.is_some());
    // Main may still hold the retired run ID if the notification was delayed.
    let settled = settle(&fx, &agent, &turn, TurnOutcome::Completed);
    assert_eq!(settled.run.id, draft.run.id);
    assert_eq!(settled.run.rounds_completed, 0);
    assert!(!settled.continue_run);
    assert!(!settle(&fx, &draft.run, &turn, TurnOutcome::Completed).changed);
    assert!(!settle(&fx, &agent, &turn, TurnOutcome::Completed).changed);
}

fn append_draft_thread(fx: &Fixture, sid: &str, turn: &str) {
    for (id, role, content) in [
        ("u1", "user", "ship it"),
        ("a1", "assistant", "Draft ready"),
    ] {
        let message = serde_json::from_value(json!({
            "id": id, "role": role, "content": content, "createdAt": "2025-05-01T00:00:00Z"
        }))
        .unwrap();
        sessions::append_message(&fx.db, sid, &message, Some(turn)).unwrap();
    }
}

#[path = "workflow_history_tests.rs"]
mod history;

#[test]
fn restart_retains_an_unsettled_review_but_stale_tools_and_expired_approval_fail_closed() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let run = start_run(&fx, &sid, "propose").run;
    let waiting = submit(&fx, &run, "propose", &[("plan", "Review this exact text.")]).run;
    assert_eq!(waiting.active_turn_id.as_deref(), Some("propose"));
    recover(&fx.db).unwrap();
    let waiting = open_run(&fx.db, &sid).unwrap().unwrap();
    assert_eq!(waiting.state, RunState::Waiting);
    assert!(waiting.active_turn_id.is_none());
    assert_eq!(waiting.wire()["workflowDecision"]["kind"], "approval");
    let auth = authorization(&fx.db, &sid).unwrap().unwrap();
    assert!(authorize_workflow_tool(&fx.db, &auth, &sid, Some("propose"), "Read").is_err());
    fx.db
        .conn()
        .execute(
            "UPDATE mode_workflow_artifacts SET created_at=0 WHERE run_id=?1",
            [&waiting.id],
        )
        .unwrap();
    let expired = decide(&fx, &waiting, Some(1), ResolveAction::Approve).unwrap();
    assert!(!expired.continue_run);
    assert_eq!(expired.run.stage_id, "draft");
    assert!(expired.run.workflow_decision.is_none());
    assert!(expired.run.last_error.unwrap().contains("expired"));
}

fn evidence_recipe() -> Value {
    json!({
        "version":2,"id":"evidence","label":"Evidence","description":"","source":"user","permission":"agent","prompt":"",
        "budget":{"maxTurns":3,"maxTokens":null},"returnTo":"agent",
        "composition":{"entry":"work","objective":true,"ui":{"icon":"target","overlays":["goal"]}},
        "artifacts":[{"id":"proof","path":"reports/{{run.id}}/proof.md","requiredHeadings":["Proof"]}],
        "stages":[{"id":"work","prompt":"Check evidence.","permission":"agent","loop":false,"onEnter":[],"onCompaction":[],
            "exit":[{"kind":"check","name":"artifact:nonempty","artifact":"proof"},{"kind":"require","artifact":"proof","onFail":{"retries":0}}],
            "composition":{"inputs":["request","objective","history"],"output":{"artifact":"proof","history":true},
                "guidance":[],"roundReplyFallback":true,"onPass":"finish","onUnmet":{"stage":"work","approval":"none"}}}]
    })
}

#[test]
fn host_gates_retry_in_the_same_run_with_frozen_request_and_handoff() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &evidence_recipe());
    let first = start_run(&fx, &sid, "work-1");
    assert_eq!(
        first.workflow_inputs.unwrap(),
        json!({"request":"ship it", "objective":"ship it"})
    );
    let first = submit(&fx, &first.run, "work-1", &[("proof", " ")]);
    assert!(matches!(first.status, StageStatus::Goto { .. }));
    let next = settle(&fx, &first.run, "work-1", TurnOutcome::Completed);
    assert!(next.continue_run);
    assert!(!settle(&fx, &next.run, "work-1", TurnOutcome::Completed).changed);
    let edited = update(
        &fx.db,
        UpdateParams {
            acceptance: None,
            session_id: sid.clone(),
            run_id: next.run.id.clone(),
            expected_revision: next.run.revision,
            input: Some("new objective".into()),
            budget: None,
        },
    )
    .unwrap();
    let second = claim(&fx, &edited.run, "work-2", Origin::Host);
    assert_eq!(second.run.id, first.run.id);
    assert_eq!(
        second.workflow_inputs.unwrap(),
        json!({"request":"ship it", "objective":"new objective", "history":["Handoff from work-1"]})
    );
    let result = submit(
        &fx,
        &second.run,
        "work-2",
        &[(
            "proof",
            "# Proof
Checked.",
        )],
    );
    assert_eq!(result.status, StageStatus::Finished);
    let settled = settle(&fx, &result.run, "work-2", TurnOutcome::Completed);
    assert_eq!(settled.run.rounds_completed, 2);
    assert!(!settled.continue_run);
    assert!(!settle(&fx, &settled.run, "work-2", TurnOutcome::Completed).changed);
}

#[test]
fn evidence_check_retries_until_the_artifact_has_headings_and_evidence_for_its_criteria() {
    let fx = fixture();
    let mut recipe = evidence_recipe();
    recipe["budget"]["maxTurns"] = json!(4);
    recipe["budget"]["maxTurns"] = json!(5);
    recipe["stages"][0]["exit"][0]["name"] = json!("artifact:evidence");
    let sid = configure_recipe(&fx, &recipe);
    let mut round = start_run(&fx, &sid, "work-1");
    let run_id = round.run.id.clone();
    let mut turn = "work-1";
    for (markdown, expected, next_turn) in [
        (
            "# Acceptance criteria\n- Suite passes\n# Evidence\n- Suite passed\n",
            "missing headings: Proof",
            "work-2",
        ),
        (
            "# Proof\n# Evidence\n- Suite passed\n",
            "nonempty list item",
            "work-3",
        ),
        (
            "# Proof\n# Acceptance criteria\nNot a list\n-\n# Evidence\n- Suite passed\n",
            "nonempty list item",
            "work-4",
        ),
        (
            "# Proof\n# Acceptance criteria\n- Suite passes\n- App opens\n# Evidence\n- Suite passed\n- TODO\n",
            "evidence lines for 2 acceptance criteria",
            "work-5",
        ),
    ] {
        assert!(round.claimed);
        assert_eq!(round.run.id, run_id);
        let submitted = submit(&fx, &round.run, turn, &[("proof", markdown)]);
        assert!(matches!(
            submitted.status,
            StageStatus::Goto { next_stage_id, message }
                if next_stage_id == "work" && message.contains(expected)
        ));
        let settled = settle(&fx, &submitted.run, turn, TurnOutcome::Completed);
        assert!(settled.continue_run);
        turn = next_turn;
        round = claim(&fx, &settled.run, turn, Origin::Host);
    }
    assert!(round.claimed);
    assert_eq!(round.run.id, run_id);
    let adequate = "# Proof\n# Acceptance criteria\n1. Suite passes\n2. App opens\n# Evidence\n- Suite passed\n- App opened\n";
    let submitted = submit(&fx, &round.run, turn, &[("proof", adequate)]);
    assert_eq!(submitted.status, StageStatus::Finished);
    assert!(!settle(&fx, &submitted.run, turn, TurnOutcome::Completed).continue_run);

    let mut stmt = fx
        .db
        .conn()
        .prepare("SELECT action, passed FROM mode_gate_results WHERE run_id = ?1 ORDER BY id")
        .unwrap();
    let records: Vec<(String, bool)> = stmt
        .query_map([&run_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        records
            .iter()
            .map(|(action, passed)| (action.as_str(), *passed))
            .collect::<Vec<_>>(),
        [
            ("check", false),
            ("check", false),
            ("check", false),
            ("check", false),
            ("check", true),
            ("require", true),
        ]
    );
}

#[test]
fn bounded_read_only_reviews_keep_handoff_and_cannot_resume_past_budget() {
    let fx = fixture();
    let mut recipe = evidence_recipe();
    recipe["budget"]["maxTurns"] = json!(2);
    recipe["stages"][0]["permission"] = json!("contract");
    recipe["stages"][0]["loop"] = json!(true);
    recipe["stages"][0]["exit"] = json!([]);
    recipe["stages"][0]["composition"]["output"] = json!({"history":true});
    recipe["stages"][0]["composition"]
        .as_object_mut()
        .unwrap()
        .remove("onUnmet");
    let sid = configure_recipe(&fx, &recipe);
    let first = start_run(&fx, &sid, "review-1");
    let next = settle_turn(
        &fx.db,
        SettleParams {
            session_id: sid.clone(),
            run_id: first.run.id.clone(),
            turn_id: "review-1".into(),
            tokens: 0,
            outcome: TurnOutcome::Completed,
            error: None,
            handoff: Some("finding one".into()),
        },
    )
    .unwrap();
    assert!(next.continue_run);
    let second = claim(&fx, &next.run, "review-2", Origin::Host);
    assert_eq!(
        second.workflow_inputs.unwrap()["history"],
        json!(["finding one"])
    );
    let exhausted = settle(&fx, &second.run, "review-2", TurnOutcome::Completed);
    assert_eq!(exhausted.run.state, RunState::BudgetExhausted);
    assert!(!command(&fx, &exhausted.run, ControlAction::Resume).continue_run);
    assert!(!claim(&fx, &exhausted.run, "review-3", Origin::User).claimed);
}

#[test]
fn explicit_unmet_without_branch_does_not_repeat() {
    let fx = fixture();
    let mut recipe = evidence_recipe();
    recipe["stages"][0]["loop"] = json!(true);
    recipe["stages"][0]["composition"]
        .as_object_mut()
        .unwrap()
        .remove("onUnmet");
    let sid = configure_recipe(&fx, &recipe);
    let first = start_run(&fx, &sid, "work-1");
    let repeated = settle(&fx, &first.run, "work-1", TurnOutcome::Completed);
    assert!(repeated.continue_run);
    let second = claim(&fx, &repeated.run, "work-2", Origin::Host);
    assert_eq!(second.run.id, first.run.id);
    let rejected = submit(&fx, &second.run, "work-2", &[("proof", " ")]);
    assert!(matches!(rejected.status, StageStatus::Blocked { .. }));
    assert!(!settle(&fx, &rejected.run, "work-2", TurnOutcome::Completed).continue_run);
}

#[test]
fn explicit_unmet_can_finish_or_wait_for_manual_start_without_accepting_submission() {
    for (destination, status, open) in [
        (json!("finish"), "finished", false),
        (
            json!({"stage":"work","approval":"manual"}),
            "awaiting_approval",
            true,
        ),
    ] {
        let fx = fixture();
        let mut recipe = evidence_recipe();
        recipe["stages"][0]["composition"]["onUnmet"] = destination;
        let sid = configure_recipe(&fx, &recipe);
        let first = start_run(&fx, &sid, "work-1");
        let unmet = submit(&fx, &first.run, "work-1", &[("proof", " ")]);
        assert_eq!(unmet.wire()["status"], status);
        assert_eq!(unmet.wire()["unmetReason"], "artifact proof is empty");
        assert_eq!(unmet.run.state.is_open(), open);
        let settled = settle(&fx, &unmet.run, "work-1", TurnOutcome::Completed);
        assert!(!settled.continue_run);
        if open {
            assert_eq!(
                settled.run.wire()["workflowDecision"],
                json!({"kind":"start"})
            );
            assert!(decide(&fx, &settled.run, Some(1), ResolveAction::Start).is_err());
            assert!(
                decide(&fx, &settled.run, None, ResolveAction::Start)
                    .unwrap()
                    .continue_run
            );
        }
    }
}

#[test]
fn stopping_a_versioned_start_revokes_the_pending_decision() {
    let fx = fixture();
    let sid = configure_recipe(&fx, &plan());
    let first = start_run(&fx, &sid, "propose");
    let pending = submit(&fx, &first.run, "propose", &[("plan", "Scope.")]);
    let waiting = settle(&fx, &pending.run, "propose", TurnOutcome::Completed).run;
    let approved = decide(&fx, &waiting, Some(1), ResolveAction::Approve).unwrap();
    let stopped = command(&fx, &approved.run, ControlAction::Stop);
    assert_eq!(stopped.run.state, RunState::Stopped);
    assert!(stopped.run.workflow_decision.is_none());
    assert!(!stopped.continue_run);
    assert!(decide(&fx, &approved.run, Some(1), ResolveAction::Start).is_err());
}

#[test]
fn ordinary_plan_reply_retries_draft_without_creating_a_review() {
    let fx = fixture();
    let sid = session(&fx, "plan");
    let mut recipe = plan();
    recipe["id"] = json!("plan");
    recipe["source"] = json!("builtin");
    let draft = super::start_builtin(
        &fx.db,
        &fx.workspace,
        super::StartParams {
            session_id: sid.clone(),
            turn_id: "reply".into(),
            input: "ship it".into(),
        },
        &recipe,
    )
    .unwrap();
    let retry = settle(&fx, &draft.run, "reply", TurnOutcome::Completed);
    assert!(
        retry.continue_run,
        "ordinary draft settled as {:?}",
        retry.run.wait_reason
    );
    assert_eq!(retry.run.stage_id, "draft");
    assert!(retry.run.workflow_decision.is_none());
    let gate_count: i64 = fx
        .db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM mode_gate_results WHERE run_id = ?1",
            [&retry.run.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(gate_count, 0, "no gate ran on the ordinary reply");
    assert!(review_artifact(&fx.db, &sid, &retry.run.id, 1).is_err());
    assert!(decide(&fx, &retry.run, Some(1), ResolveAction::Approve).is_err());
    assert!(!claim(&fx, &draft.run, "stale", Origin::Host).claimed);
    let next = claim(&fx, &retry.run, "submit", Origin::Host);
    assert!(next.claimed && next.entered_stage);
    assert_eq!(next.workflow_inputs.unwrap(), json!({"request":"ship it"}));
    let duplicate = settle(&fx, &next.run, "reply", TurnOutcome::Completed);
    assert!(!duplicate.changed && !duplicate.continue_run);
    assert_eq!(duplicate.run.revision, next.run.revision);
    assert_eq!(duplicate.run.active_turn_id.as_deref(), Some("submit"));
    let submitted = submit(&fx, &next.run, "submit", &[("plan", "First proposal")]);
    assert_eq!(submitted.status, StageStatus::AwaitingApproval);
    assert_eq!(
        submitted.run.wire()["workflowDecision"]["artifactRevision"],
        1
    );
}

#[test]
fn ordinary_unmet_charges_usage_before_another_automatic_claim() {
    for budget in [
        json!({"maxTurns":2,"maxTokens":null}),
        json!({"maxTurns":null,"maxTokens":1000}),
    ] {
        let fx = fixture();
        let mut recipe = evidence_recipe();
        recipe["budget"] = budget;
        let sid = configure_recipe(&fx, &recipe);
        let first = start_run(&fx, &sid, "first");
        let retry = settle(&fx, &first.run, "first", TurnOutcome::Completed);
        assert!(retry.continue_run);
        let last = claim(&fx, &retry.run, "last", Origin::Host);
        assert!(last.claimed);
        let exhausted = settle_turn(
            &fx.db,
            SettleParams {
                session_id: sid,
                run_id: last.run.id,
                turn_id: "last".into(),
                tokens: 900,
                outcome: TurnOutcome::Completed,
                error: None,
                handoff: None,
            },
        )
        .unwrap();
        assert_eq!(exhausted.run.state, RunState::BudgetExhausted);
        assert_eq!(
            (exhausted.run.rounds_completed, exhausted.run.tokens_used),
            (2, 1000)
        );
        assert!(!exhausted.continue_run);
        assert!(!claim(&fx, &exhausted.run, "extra", Origin::Host).claimed);
    }
}

#[test]
fn only_normal_turn_end_takes_the_configured_unmet_branch() {
    use super::model::WaitReason;
    for (outcome, branch, state, wait) in [
        (
            TurnOutcome::Completed,
            None,
            RunState::Waiting,
            Some(WaitReason::TurnEnd),
        ),
        (TurnOutcome::Aborted, Some("finish"), RunState::Paused, None),
        (
            TurnOutcome::Error,
            Some("finish"),
            RunState::Waiting,
            Some(WaitReason::Error),
        ),
        (
            TurnOutcome::Completed,
            Some("finish"),
            RunState::Finished,
            None,
        ),
    ] {
        let fx = fixture();
        let mut recipe = evidence_recipe();
        let composition = recipe["stages"][0]["composition"].as_object_mut().unwrap();
        if let Some(branch) = branch {
            composition.insert("onUnmet".into(), json!(branch));
        } else {
            composition.remove("onUnmet");
        }
        let sid = configure_recipe(&fx, &recipe);
        let run = start_run(&fx, &sid, "turn").run;
        let end = settle(&fx, &run, "turn", outcome);
        assert_eq!((end.run.state, end.run.wait_reason), (state, wait));
        assert!(!end.continue_run);
        assert!(!claim(&fx, &end.run, "extra", Origin::Host).claimed);
        if state == RunState::Finished {
            assert!(
                end.run.last_error.is_some(),
                "unmet finish isn't a gate pass"
            );
        }
    }
}

#[path = "handoff_tests.rs"]
mod handoff_tests;

#[path = "interrupt_tests.rs"]
mod interrupt_tests;
