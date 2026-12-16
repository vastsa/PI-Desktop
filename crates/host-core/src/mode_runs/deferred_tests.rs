use serde_json::json;

use super::deferred::{checkpoint, due_at, due_runs};
use super::model::{
    ClaimParams, ControlAction, ControlParams, Origin, RunState, SettleParams, TurnOutcome,
};
use super::tests::{configure, fixture, session, settle, start_run, Fixture};
use super::{claim_deferred_turn, control, open_run, settle_turn, ModeRun};
use crate::session_goals::{read_goal, CheckpointParams};

fn recipe(objective: bool, work: bool, max_turns: u32, max_tokens: u32) -> serde_json::Value {
    json!({
        "version": 2, "id": "deferred-work", "label": "Deferred work", "description": "", "source": "user",
        "permission": "agent", "prompt": "", "returnTo": "agent", "artifacts": [],
        "budget": { "maxTurns": max_turns, "maxTokens": max_tokens },
        "composition": { "entry": "work", "objective": objective, "ui": { "icon": "target", "overlays": ["goal"] } },
        "stages": [{ "id": "work", "permission": if work { "agent" } else { "contract" },
            "prompt": "Work toward the requested result.", "loop": true, "onEnter": [], "onCompaction": [], "exit": [],
            "composition": { "inputs": [if objective { "objective" } else { "request" }], "output": { "history": false },
                "guidance": [], "roundReplyFallback": true, "onPass": "finish" } }],
    })
}

fn start(fx: &Fixture, objective: bool, work: bool, max_turns: u32, max_tokens: u32) -> ModeRun {
    let sid = session(fx, "agent");
    let recipe = recipe(objective, work, max_turns, max_tokens);
    configure(&fx.db, &sid, "deferred-work", Some(&recipe)).unwrap();
    start_run(fx, &sid, "work-1").run
}

fn request(run: &ModeRun) -> CheckpointParams {
    CheckpointParams {
        session_id: run.session_id.clone(),
        run_id: run.id.clone(),
        turn_id: run.active_turn_id.clone().unwrap(),
        note: Some("Waiting for an external result".into()),
        resume_in_minutes: Some(1),
    }
}

fn expire(fx: &Fixture, run: &ModeRun) {
    fx.db
        .conn()
        .execute(
            "UPDATE mode_workflows SET resume_at_ms=1 WHERE run_id=?1",
            [&run.id],
        )
        .unwrap();
}

fn claim(fx: &Fixture, run: &ModeRun, turn: &str) -> bool {
    claim_deferred_turn(
        &fx.db,
        ClaimParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            turn_id: turn.into(),
            origin: Origin::Host,
        },
    )
    .unwrap()
    .claimed
}

fn initialize_acceptance(
    fx: &Fixture,
    run: &ModeRun,
    turn: &str,
    text: &str,
) -> anyhow::Result<ModeRun> {
    super::goal_acceptance::initialize(
        &fx.db,
        super::goal_acceptance::InitializeParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            turn_id: turn.into(),
            acceptance: text.into(),
        },
    )
}

#[test]
fn goal_acceptance_initializes_once_and_edits_are_authoritative() {
    let fx = fixture();
    let first = start(&fx, true, true, 4, 1000);
    assert_eq!(first.wire()["details"]["mayInitializeAcceptance"], true);
    assert!(initialize_acceptance(&fx, &first, "other", "Wrong claim").is_err());
    assert!(initialize_acceptance(&fx, &first, "work-1", &"字".repeat(2667)).is_err());
    let initialized = initialize_acceptance(&fx, &first, "work-1", "- Initial criterion").unwrap();
    assert_eq!(
        initialized.wire()["details"]["acceptance"],
        "- Initial criterion"
    );
    assert!(initialized.wire()["details"]["mayInitializeAcceptance"].is_null());
    assert!(initialize_acceptance(&fx, &first, "work-1", "Overwrite").is_err());
    let update = |run: &ModeRun, text: &str| {
        super::update(
            &fx.db,
            super::model::UpdateParams {
                session_id: run.session_id.clone(),
                run_id: run.id.clone(),
                expected_revision: run.revision,
                input: None,
                acceptance: Some(text.into()),
                budget: None,
            },
        )
    };
    assert!(update(&first, "Stale edit").is_err());
    let edited = update(&initialized, "- 用户验收标准").unwrap().run;
    assert_eq!(edited.wire()["details"]["acceptance"], "- 用户验收标准");
    assert!(initialize_acceptance(&fx, &edited, "work-1", "Overwrite again").is_err());
    let cleared = update(&edited, "").unwrap().run;
    assert_eq!(cleared.wire()["details"]["acceptance"], "");
    assert!(initialize_acceptance(&fx, &cleared, "work-1", "Cannot restore").is_err());
    let user_first = start(&fx, true, true, 4, 1000);
    let saved = update(&user_first, "User entered it first").unwrap().run;
    assert!(initialize_acceptance(&fx, &saved, "work-1", "Late model").is_err());
    assert_eq!(
        open_run(&fx.db, &saved.session_id).unwrap().unwrap().wire()["details"]["acceptance"],
        "User entered it first"
    );
}

#[test]
fn goal_acceptance_cannot_be_generated_after_the_initial_claim() {
    let fx = fixture();
    let run = start(&fx, true, true, 4, 1000);
    let settled = settle(&fx, &run, "work-1", TurnOutcome::Completed).run;
    let next = super::claim_turn(
        &fx.db,
        ClaimParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            expected_revision: settled.revision,
            turn_id: "work-2".into(),
            origin: Origin::Host,
        },
    )
    .unwrap();
    assert!(next.claimed);
    assert!(next.run.wire()["details"]["mayInitializeAcceptance"].is_null());
    assert!(initialize_acceptance(&fx, &run, "work-2", "Not the first claim").is_err());
    let no_objective = start(&fx, false, true, 4, 1000);
    assert!(initialize_acceptance(&fx, &no_objective, "work-1", "Not a Goal").is_err());
}

#[test]
fn composed_objective_checkpoint_resumes_only_once_for_the_exact_run() {
    let fx = fixture();
    let run = start(&fx, true, true, 1, 1000);
    assert!(read_goal(&fx.db, &run.session_id).unwrap().is_none());
    assert_eq!(run.wire()["details"]["multiRound"], true);
    let paused = checkpoint(&fx.db, &request(&run), false).unwrap().unwrap();
    assert_eq!(paused.state, RunState::Paused);
    expire(&fx, &paused);
    assert!(due_runs(&fx.db).unwrap().is_empty());
    let settled = settle(&fx, &paused, "work-1", TurnOutcome::Completed).run;
    assert_eq!(
        settled.rounds_completed, 0,
        "checkpoint leaves the last logical round open"
    );
    let due = due_runs(&fx.db).unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0]["runId"], settled.id);
    assert!(!claim(&fx, &paused, "stale"));
    assert!(!claim(&fx, &settled, "not-a-durable-turn"));
    let next = crate::sessions::begin_turn(&fx.db, &settled.session_id, None, None).unwrap();
    assert!(claim(&fx, &settled, &next));
    assert!(!claim(&fx, &settled, "duplicate"));
    assert!(due_at(fx.db.conn(), &run.id).unwrap().is_none());
    assert!(read_goal(&fx.db, &run.session_id).unwrap().is_none());
    assert_eq!(
        open_run(&fx.db, &run.session_id).unwrap().unwrap().input,
        run.input
    );
}

#[test]
fn restart_cancels_composed_appointments_with_or_without_a_claim() {
    for status in ["aborted", "error", "completed"] {
        let fx = fixture();
        let sid = session(&fx, "agent");
        configure(
            &fx.db,
            &sid,
            "deferred-work",
            Some(&recipe(true, true, 4, 1000)),
        )
        .unwrap();
        let turn = crate::sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
        let run = start_run(&fx, &sid, &turn).run;
        let paused = checkpoint(&fx.db, &request(&run), false).unwrap().unwrap();
        crate::sessions::end_turn(&fx.db, &turn, status, None, None, false).unwrap();
        // Reproduce the crash window after the turn end was persisted, and the
        // independent case of an already settled but not yet due appointment.
        let before = if status == "completed" {
            settle(&fx, &paused, &turn, TurnOutcome::Completed).run
        } else {
            paused
        };
        assert!(due_at(fx.db.conn(), &run.id).unwrap().unwrap() > crate::db::now_ms());

        let fx = fx.restart();
        let after = open_run(&fx.db, &sid).unwrap().unwrap();
        assert_eq!(after.state, RunState::Paused);
        assert!(after.active_turn_id.is_none());
        assert!(after.revision > before.revision);
        assert_eq!(after.settled_turns, before.settled_turns);
        assert_eq!(after.rounds_completed, before.rounds_completed);
        assert_eq!(after.tokens_used, before.tokens_used);
        assert!(due_at(fx.db.conn(), &run.id).unwrap().is_none(), "{status}");
        assert!(due_runs(&fx.db).unwrap().is_empty());

        let next = crate::sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
        assert!(!claim(&fx, &after, &next));
        assert!(!super::tests::claim(&fx, &after, &next, Origin::Host).claimed);
        let resumed = control(
            &fx.db,
            ControlParams {
                session_id: sid,
                run_id: after.id,
                expected_revision: after.revision,
                action: ControlAction::Resume,
            },
        )
        .unwrap();
        assert!(resumed.continue_run);
        assert!(super::tests::claim(&fx, &resumed.run, &next, Origin::Host).claimed);
    }
}

#[test]
fn read_only_missing_objective_and_background_notification_cannot_schedule() {
    for (objective, work, limit, notify, error) in [
        (true, false, 4, false, "MODE_CLAIM_MISMATCH"),
        (false, true, 4, false, "MODE_CLAIM_MISMATCH"),
        (true, true, 4, true, "MODE_DELAY_BACKGROUND_PENDING"),
    ] {
        let fx = fixture();
        let run = start(&fx, objective, work, limit, 1000);
        assert!(checkpoint(&fx.db, &request(&run), notify)
            .unwrap_err()
            .to_string()
            .starts_with(error));
        assert!(due_at(fx.db.conn(), &run.id).unwrap().is_none());
        assert_eq!(
            open_run(&fx.db, &run.session_id).unwrap().unwrap().state,
            RunState::Running
        );
    }
}

#[test]
fn token_settlement_exhausts_the_budget_and_stop_cancels_the_appointment() {
    let fx = fixture();
    let first = start(&fx, true, true, 4, 1000);
    let paused = checkpoint(&fx.db, &request(&first), false)
        .unwrap()
        .unwrap();
    let exhausted = settle_turn(
        &fx.db,
        SettleParams {
            session_id: first.session_id.clone(),
            run_id: first.id.clone(),
            turn_id: "work-1".into(),
            outcome: TurnOutcome::Completed,
            tokens: 1000,
            error: None,
            handoff: None,
        },
    )
    .unwrap();
    assert_eq!(exhausted.run.state, RunState::BudgetExhausted);
    assert!(!exhausted.continue_run);
    assert!(due_at(fx.db.conn(), &paused.id).unwrap().is_none());
    assert!(!claim(&fx, &exhausted.run, "over-budget"));

    let another = start(&fx, true, true, 4, 1000);
    let paused = checkpoint(&fx.db, &request(&another), false)
        .unwrap()
        .unwrap();
    let settled = settle(&fx, &paused, "work-1", TurnOutcome::Completed).run;
    expire(&fx, &settled);
    let stopped = control(
        &fx.db,
        ControlParams {
            session_id: settled.session_id.clone(),
            run_id: settled.id.clone(),
            expected_revision: settled.revision,
            action: ControlAction::Stop,
        },
    )
    .unwrap();
    assert_eq!(stopped.run.state, RunState::Stopped);
    assert!(due_at(fx.db.conn(), &settled.id).unwrap().is_none());
    assert!(due_runs(&fx.db).unwrap().is_empty());

    let persisted = [&exhausted.run, &stopped.run]
        .map(|run| super::repository::by_id(fx.db.conn(), &run.id).unwrap());
    let fx = fx.restart();
    for run in persisted {
        assert_eq!(
            super::repository::by_id(fx.db.conn(), &run.id).unwrap(),
            run
        );
    }
}
