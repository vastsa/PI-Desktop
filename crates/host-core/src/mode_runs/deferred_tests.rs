use serde_json::json;

use super::deferred::{checkpoint, due_at, due_runs};
use super::model::{
    ClaimParams, ControlAction, ControlParams, Origin, RunState, SettleParams, TurnOutcome,
};
use super::tests::{configure, fixture, session, settle, start_run, Fixture};
use super::{claim_deferred_turn, control, open_run, settle_turn, ModeRun};
use crate::session_goals::{read_goal, CheckpointParams};

fn start(fx: &Fixture, objective: bool, work: bool, max_turns: u32, max_tokens: u32) -> ModeRun {
    let sid = session(fx, "agent");
    let recipe = json!({
        "version": 2, "id": "deferred-work", "label": "Deferred work", "description": "", "source": "user",
        "permission": "agent", "prompt": "", "returnTo": "agent", "artifacts": [],
        "budget": { "maxTurns": max_turns, "maxTokens": max_tokens },
        "composition": { "entry": "work", "objective": objective, "ui": { "icon": "target", "overlays": ["goal"] } },
        "stages": [{ "id": "work", "permission": if work { "agent" } else { "contract" },
            "prompt": "Work toward the requested result.", "loop": true, "onEnter": [], "onCompaction": [], "exit": [],
            "composition": { "inputs": [if objective { "objective" } else { "request" }], "output": { "history": false },
                "guidance": [], "roundReplyFallback": true, "onPass": "finish" } }],
    });
    configure(&fx.db, &sid, "deferred-work", Some(&recipe)).unwrap();
    start_run(fx, &sid, "work-1").run
}

fn request(run: &ModeRun) -> CheckpointParams {
    CheckpointParams {
        session_id: run.session_id.clone(),
        run_id: run.id.clone(),
        turn_id: "work-1".into(),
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

#[test]
fn composed_objective_checkpoint_resumes_only_once_for_the_exact_run() {
    let fx = fixture();
    let run = start(&fx, true, true, 4, 1000);
    assert!(read_goal(&fx.db, &run.session_id).unwrap().is_none());
    assert_eq!(run.wire()["details"]["multiRound"], true);
    let paused = checkpoint(&fx.db, &request(&run), false).unwrap().unwrap();
    assert_eq!(paused.state, RunState::Paused);
    expire(&fx, &paused);
    assert!(due_runs(&fx.db).unwrap().is_empty());
    let settled = settle(&fx, &paused, "work-1", TurnOutcome::Completed).run;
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
fn last_round_read_only_missing_objective_and_background_notification_cannot_schedule() {
    for (objective, work, limit, notify, error) in [
        (true, true, 1, false, "MODE_BUDGET_EXHAUSTED"),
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
}
