use super::*;
use crate::mode_runs::{self, budget::RunBudget, StartParams};

fn start_goal(fx: &Fixture, sid: &str, self_transition: bool) -> ModeRun {
    let mut recipe = evidence_recipe();
    recipe["id"] = json!("goal");
    recipe["source"] = json!("builtin");
    if !self_transition {
        recipe["stages"][0]["composition"]["onUnmet"] = json!("finish");
    }
    mode_runs::start_goal(
        &fx.db,
        &fx.workspace,
        StartParams {
            session_id: sid.into(),
            turn_id: "goal-turn".into(),
            input: "original objective".into(),
        },
        &recipe,
    )
    .unwrap()
    .run
}

fn start_plan(fx: &Fixture, sid: &str, turn: &str) -> anyhow::Result<ModeRun> {
    Ok(mode_runs::start_builtin(
        &fx.db,
        &fx.workspace,
        StartParams {
            session_id: sid.into(),
            turn_id: turn.into(),
            input: "separate plan".into(),
        },
        &builtin_recipe("plan"),
    )?
    .run)
}

fn pair(fx: &Fixture, action: ControlAction) -> (ModeRun, ModeRun) {
    let sid = session(fx, "agent");
    let goal = start_goal(fx, &sid, true);
    let yield_result = command(fx, &goal, action);
    let auth = authorization(&fx.db, &sid).unwrap().unwrap();
    if action == ControlAction::Interrupt {
        assert_eq!(auth.policy, mode_runs::ToolPolicy::Inspect);
    }
    assert_eq!(
        authorize_workflow_tool(&fx.db, &auth, &sid, Some("goal-turn"), "Read").is_ok(),
        action == ControlAction::PauseAfterTurn
    );
    assert!(configure(&fx.db, &sid, "plan", None).is_err());
    assert_eq!(
        yield_result.interrupt_turn_id.is_some(),
        action == ControlAction::Interrupt
    );
    let settled = settle(fx, &goal, "goal-turn", TurnOutcome::Completed);
    assert!(!settled.continue_run);
    assert_eq!(settled.run.state, RunState::Paused);
    configure(&fx.db, &sid, "plan", None).unwrap();
    assert!(start_plan(fx, &sid, "goal-turn").is_err());
    let plan = start_plan(fx, &sid, "plan-turn").unwrap();
    let runs = mode_runs::list_open(&fx.db, &sid).unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].id, plan.id);
    assert_eq!(runs[1].id, goal.id);
    // The graceful yield has time to settle its configured unmet branch;
    // closure for an immediate interruption does not take that branch.
    assert_eq!(
        runs[1].rounds_completed,
        i64::from(action == ControlAction::PauseAfterTurn)
    );
    assert!(runs[1].revision > settled.run.revision);
    assert_eq!(runs[0].rounds_completed, 0);
    assert_ne!(goal.max_turns, plan.max_turns);
    (runs[1].clone(), plan)
}

#[test]
fn exhausted_interrupt_stops_but_preserves_the_exact_turn_for_final_accounting() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    let goal = start_goal(&fx, &sid, true);
    let paused = command(&fx, &goal, ControlAction::Interrupt).run;
    let stopped = command(&fx, &paused, ControlAction::Stop).run;
    assert_eq!(stopped.state, RunState::Stopped);
    assert_eq!(stopped.active_turn_id.as_deref(), Some("goal-turn"));
    assert!(open_run(&fx.db, &sid).unwrap().is_none());
    let end = settle(&fx, &stopped, "goal-turn", TurnOutcome::Aborted);
    assert!(!end.continue_run);
    assert_eq!(end.run.state, RunState::Stopped);
    assert!(end.run.active_turn_id.is_none());
    assert_eq!(end.run.tokens_used, 100);
    assert!(!settle(&fx, &stopped, "goal-turn", TurnOutcome::Aborted).changed);
    configure(&fx.db, &sid, "plan", None).unwrap();
    assert!(start_plan(&fx, &sid, "next-queued-turn").is_ok());
}

#[test]
fn a_terminal_goal_does_not_qualify_for_the_stage_transition_handoff() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    let goal = start_goal(&fx, &sid, false);
    command(&fx, &goal, ControlAction::Interrupt);
    let settled = settle(&fx, &goal, "goal-turn", TurnOutcome::Aborted);
    assert_eq!(settled.run.state, RunState::Paused);
    configure(&fx.db, &sid, "plan", None).unwrap();

    let error = start_plan(&fx, &sid, "plan-turn").unwrap_err();
    assert_eq!(error.to_string(), "MODE_RUN_ACTIVE");
    assert_eq!(
        mode_runs::list_open(&fx.db, &sid).unwrap(),
        vec![settled.run]
    );
}

#[test]
fn normal_handoff_keeps_the_round_then_resume_displaces_only_the_plan_claim() {
    let fx = fixture();
    let (goal, plan) = pair(&fx, ControlAction::PauseAfterTurn);
    let sid = &goal.session_id;
    assert!(!claim(&fx, &goal, "not-yet", Origin::User).claimed);
    assert!(!settle(&fx, &goal, "goal-turn", TurnOutcome::Completed).changed);
    let resumed = command(&fx, &goal, ControlAction::Resume);
    assert_eq!(resumed.wire()["interruptTurnId"], "plan-turn");
    assert!(resumed.continue_run);
    assert_eq!(resumed.run.input, "original objective");
    assert!(!claim(&fx, &resumed.run, "premature", Origin::Host).claimed);
    let auth = authorization(&fx.db, sid).unwrap().unwrap();
    assert_eq!(auth.policy, mode_runs::ToolPolicy::Inspect);
    for turn in [None, Some("plan-turn")] {
        assert!(authorize_workflow_tool(&fx.db, &auth, sid, turn, "Write").is_err());
    }
    let late = settle(&fx, &plan, "plan-turn", TurnOutcome::Completed);
    assert_eq!(late.run.state, RunState::Stopped);
    assert_eq!((late.run.rounds_completed, late.run.tokens_used), (0, 100));
    assert!(!late.continue_run);
    assert!(!settle(&fx, &plan, "plan-turn", TurnOutcome::Completed).changed);
    assert!(!claim(&fx, &resumed.run, "plan-turn", Origin::Host).claimed);
    let next = claim(&fx, &resumed.run, "goal-next", Origin::Host);
    assert!(next.claimed);
    assert_eq!(
        (next.run.rounds_completed, next.run.tokens_used),
        (goal.rounds_completed, 100)
    );
}

#[test]
fn immediate_handoff_and_reopen_preserve_both_runs_and_pending_versioned_start() {
    let fx = fixture();
    let (goal, plan) = pair(&fx, ControlAction::Interrupt);
    let proposed = submit(&fx, &plan, "plan-turn", &[("plan", "exact bytes")]).run;
    let fx = fx.restart();
    let runs = mode_runs::list_open(&fx.db, &goal.session_id).unwrap();
    assert_eq!(runs[0].id, proposed.id);
    assert_eq!(runs[0].workflow_decision, proposed.workflow_decision);
    assert_eq!(
        review_artifact(&fx.db, &goal.session_id, &proposed.id, 1)
            .unwrap()
            .content,
        "exact bytes"
    );
    assert_eq!(runs[1], goal);
    assert!(!settle(&fx, &plan, "plan-turn", TurnOutcome::Completed).changed);
    let resume = || {
        control(
            &fx.db,
            ControlParams {
                session_id: goal.session_id.clone(),
                run_id: goal.id.clone(),
                expected_revision: goal.revision,
                action: ControlAction::Resume,
            },
        )
    };
    assert_eq!(resume().unwrap_err().to_string(), "MODE_CLAIM_REJECTED");
    let approved = decide(&fx, &runs[0], Some(1), ResolveAction::Approve)
        .unwrap()
        .run;
    assert_eq!(resume().unwrap_err().to_string(), "MODE_CLAIM_REJECTED");
    assert!(decide(&fx, &approved, None, ResolveAction::Start).is_err());
    command(&fx, &approved, ControlAction::Stop);
    assert!(resume().unwrap().continue_run);
}

#[test]
fn restart_revokes_a_parked_goal_appointment_without_switching_slots() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    let goal = start_goal(&fx, &sid, true);
    let paused = mode_runs::deferred::checkpoint(
        &fx.db,
        &crate::session_goals::CheckpointParams {
            session_id: sid.clone(),
            run_id: goal.id.clone(),
            turn_id: "goal-turn".into(),
            note: Some("Parked checkpoint".into()),
            resume_in_minutes: Some(1),
        },
        false,
    )
    .unwrap()
    .unwrap();
    assert!(!settle(&fx, &paused, "goal-turn", TurnOutcome::Completed).continue_run);
    configure(&fx.db, &sid, "plan", None).unwrap();
    let plan = start_plan(&fx, &sid, "plan-turn").unwrap();
    let before = mode_runs::list_open(&fx.db, &sid).unwrap();
    assert_eq!(before[1].id, goal.id);
    assert!(mode_runs::deferred::due_at(fx.db.conn(), &goal.id)
        .unwrap()
        .is_some());

    let fx = fx.restart();
    let runs = mode_runs::list_open(&fx.db, &sid).unwrap();
    assert_eq!((&runs[0].id, runs[0].state), (&plan.id, RunState::Paused));
    assert_eq!((&runs[1].id, runs[1].state), (&goal.id, RunState::Paused));
    assert!(mode_runs::deferred::due_at(fx.db.conn(), &goal.id)
        .unwrap()
        .is_none());
    assert!(mode_runs::deferred::due_runs(&fx.db).unwrap().is_empty());
    assert!(!claim(&fx, &runs[0], "auto-plan", Origin::Host).claimed);
    assert!(!claim(&fx, &runs[1], "auto-goal", Origin::Host).claimed);

    let resumed = command(&fx, &runs[1], ControlAction::Resume);
    assert_eq!(resumed.run.id, goal.id);
    assert!(resumed.continue_run);
    assert!(resumed.interrupt_turn_id.is_none());
    assert!(claim(&fx, &resumed.run, "goal-next", Origin::Host).claimed);
    assert_eq!(open_run(&fx.db, &sid).unwrap().unwrap().id, goal.id);
}

#[test]
fn exhausted_manual_start_preserves_binding_until_budget_edit_or_explicit_abandon() {
    for abandon in [false, true] {
        let fx = fixture();
        let mut recipe = plan();
        recipe["budget"]["maxTurns"] = json!(1);
        let sid = configure_recipe(&fx, &recipe);
        let first = start_run(&fx, &sid, "proposal").run;
        let submitted = submit(&fx, &first, "proposal", &[("plan", "Approved scope")]).run;
        let waiting = settle(&fx, &submitted, "proposal", TurnOutcome::Completed).run;
        let approved = decide(&fx, &waiting, Some(1), ResolveAction::Approve)
            .unwrap()
            .run;
        let fx = fx.restart();
        assert_eq!(open_run(&fx.db, &sid).unwrap().unwrap(), approved);
        assert!(!claim(&fx, &approved, "automatic", Origin::Host).claimed);
        assert_eq!(
            decide(&fx, &approved, Some(1), ResolveAction::Start)
                .unwrap_err()
                .to_string(),
            "MODE_BUDGET_EXHAUSTED"
        );
        if abandon {
            command(&fx, &approved, ControlAction::Stop);
            assert!(open_run(&fx.db, &sid).unwrap().is_none());
            assert!(decide(&fx, &approved, Some(1), ResolveAction::Start).is_err());
        } else {
            let adjusted = update(
                &fx.db,
                UpdateParams {
                    acceptance: None,
                    session_id: sid,
                    run_id: approved.id.clone(),
                    expected_revision: approved.revision,
                    input: None,
                    budget: Some(RunBudget {
                        max_turns: Some(2),
                        max_tokens: None,
                    }),
                },
            )
            .unwrap();
            assert!(!adjusted.continue_run);
            assert_eq!(adjusted.run.workflow_decision, approved.workflow_decision);
            assert!(decide(&fx, &adjusted.run, Some(2), ResolveAction::Start).is_err());
            assert!(
                decide(&fx, &adjusted.run, Some(1), ResolveAction::Start)
                    .unwrap()
                    .continue_run
            );
        }
    }
}

fn nested_start(
    fx: &Fixture,
    parent: &ModeRun,
    turn: &str,
    recipe: &Value,
    kind: &str,
) -> anyhow::Result<ModeRun> {
    Ok(mode_runs::start_explicit(
        &fx.db,
        &fx.workspace,
        StartParams {
            session_id: parent.session_id.clone(),
            turn_id: turn.into(),
            input: format!("Request for {turn}"),
        },
        recipe,
        Some(serde_json::from_value(json!({
            "parentRunId": parent.id, "expectedRevision": parent.revision, "kind": kind
        }))?),
    )?
    .run)
}

fn running_parent(fx: &Fixture) -> ModeRun {
    let sid = configure_recipe(fx, &evidence_recipe());
    let run = start_run(fx, &sid, "parent-1").run;
    assert!(nested_start(fx, &run, "too-soon", &evidence_recipe(), "staged").is_err());
    let boundary = settle(fx, &run, "parent-1", TurnOutcome::Completed);
    assert!(boundary.continue_run);
    assert!(nested_start(fx, &run, "stale-revision", &evidence_recipe(), "staged").is_err());
    assert!(nested_start(fx, &boundary.run, "parent-1", &evidence_recipe(), "staged").is_err());
    assert!(nested_start(
        fx,
        &boundary.run,
        "wrong-kind",
        &evidence_recipe(),
        "single"
    )
    .is_err());
    boundary.run
}

#[test]
fn single_interlude_resumes_only_its_immediate_owner_after_accounting() {
    let fx = fixture();
    let parent = running_parent(&fx);
    let child = nested_start(&fx, &parent, "child-1", &evidence_recipe(), "staged").unwrap();
    let child = settle(&fx, &child, "child-1", TurnOutcome::Completed).run;
    assert!(nested_start(&fx, &child, "deeper", &evidence_recipe(), "staged").is_err());
    let mut reply = evidence_recipe();
    reply["stages"][0]["exit"] = json!([]);
    reply["stages"][0]["composition"]["output"] = json!({"history":true});
    reply["stages"][0]["composition"]
        .as_object_mut()
        .unwrap()
        .remove("onUnmet");
    let single = nested_start(&fx, &child, "single-1", &reply, "single").unwrap();
    let runs = mode_runs::list_open(&fx.db, &parent.session_id).unwrap();
    assert_eq!(
        runs.iter().map(|run| &run.id).collect::<Vec<_>>(),
        vec![&single.id, &child.id, &parent.id]
    );
    assert!(nested_start(&fx, &single, "another", &reply, "single").is_err());
    assert!(!claim(&fx, &runs[1], "wrong-owner", Origin::User).claimed);
    assert!(!claim(&fx, &runs[2], "old-owner", Origin::Host).claimed);
    let interlude = settle(&fx, &single, "single-1", TurnOutcome::Completed);
    assert_eq!(interlude.run.state, RunState::Finished);
    let resumed = interlude.resumed_parent.unwrap();
    assert_eq!(resumed.id, child.id);
    assert_eq!(resumed.tokens_used, 100);
    assert!(!claim(&fx, &resumed, "single-1", Origin::Host).claimed);
    let child = claim(&fx, &resumed, "child-2", Origin::Host).run;
    let submitted = submit(&fx, &child, "child-2", &[("proof", "# Proof\nVerified")]);
    assert_eq!(submitted.run.state, RunState::Finished);
    let parent_before_settle = open_run(&fx.db, &parent.session_id).unwrap().unwrap();
    assert_eq!(parent_before_settle.state, RunState::Paused);
    assert!(!claim(&fx, &parent_before_settle, "too-early", Origin::User).claimed);
    let done = settle(&fx, &submitted.run, "child-2", TurnOutcome::Completed);
    assert_eq!(done.run.tokens_used, 200);
    assert_eq!(done.resumed_parent.unwrap().id, parent.id);
    assert!(!settle(&fx, &done.run, "child-2", TurnOutcome::Completed).continue_run);
}

#[test]
fn interrupted_or_manually_paused_handoffs_never_restart_the_parent() {
    for case in [
        "paused-before",
        "paused-during",
        "stopped",
        "error",
        "restart",
    ] {
        let fx = fixture();
        let mut parent = running_parent(&fx);
        if case == "paused-before" {
            parent = command(&fx, &parent, ControlAction::Pause).run;
        }
        let mut child =
            nested_start(&fx, &parent, "child-1", &evidence_recipe(), "staged").unwrap();
        let fx = match case {
            "paused-during" => {
                let paused = mode_runs::list_open(&fx.db, &parent.session_id)
                    .unwrap()
                    .remove(1);
                assert!(command(&fx, &paused, ControlAction::Pause).changed);
                fx
            }
            "stopped" => {
                child = command(&fx, &child, ControlAction::Stop).run;
                fx
            }
            "restart" => {
                let fx = fx.restart();
                child = open_run(&fx.db, &parent.session_id).unwrap().unwrap();
                assert_eq!(child.state, RunState::Paused);
                assert!(!claim(&fx, &child, "unattended", Origin::Host).claimed);
                let resumed = command(&fx, &child, ControlAction::Resume).run;
                child = claim(&fx, &resumed, "after-restart", Origin::Host).run;
                fx
            }
            _ => fx,
        };
        let turn = child.active_turn_id.clone().unwrap();
        if !matches!(case, "stopped" | "error") {
            child = submit(&fx, &child, &turn, &[("proof", "# Proof\nVerified")]).run;
        }
        let outcome = if case == "error" {
            TurnOutcome::Error
        } else {
            TurnOutcome::Completed
        };
        let done = settle(&fx, &child, &turn, outcome);
        assert!(done.resumed_parent.is_none(), "{case}");
        let runs = mode_runs::list_open(&fx.db, &parent.session_id).unwrap();
        assert_eq!(runs.last().unwrap().state, RunState::Paused, "{case}");
        assert_eq!(runs.last().unwrap().id, parent.id);
    }
}
