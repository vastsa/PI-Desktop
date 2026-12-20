//! A closed run's `returnTo` (#2204): a deleted mode falls back to `agent`,
//! an existing custom mode gets its snapshot and policy back.

use serde_json::{json, Value};

use super::model::*;
use super::return_mode::{SettleReturnParams, SettleReturnResult};
use super::tests::{control_run, definition, fixture, mode_row, session, start_run, Fixture};
use super::*;

fn returning_to(target: &str) -> Value {
    let mut def = definition(
        "feature",
        "contract",
        json!([{ "id": "work", "permission": "agent", "loop": true, "exit": [] }]),
    );
    def["returnTo"] = json!(target);
    def
}

fn review() -> Value {
    definition("review", "agent", json!([]))
}

/// A run of `feature` that the user stopped; the session sits on `review`.
fn closed_run(fx: &Fixture) -> (String, ModeRun) {
    let sid = session(fx, "agent");
    super::tests::configure(&fx.db, &sid, "feature", Some(&returning_to("review"))).unwrap();
    let run = start_run(fx, &sid, "t1").run;
    let stopped = control_run(fx, &run, ControlAction::Stop).unwrap().run;
    assert_eq!(mode_row(&fx.db, &sid), ("review".into(), None));
    (sid, stopped)
}

fn settle(
    fx: &Fixture,
    run: &ModeRun,
    mode: Option<&str>,
    snapshot: Option<Value>,
) -> SettleReturnResult {
    settle_return(
        &fx.db,
        SettleReturnParams {
            session_id: run.session_id.clone(),
            run_id: run.id.clone(),
            mode: mode.map(str::to_owned),
            mode_snapshot: snapshot,
        },
    )
    .unwrap()
}

#[test]
fn legacy_ptc_returns_fail_closed_without_rewriting_history_or_new_runs() {
    let mut fx = fixture();
    let path = fx.workspace.parent().unwrap().join("pi.sqlite");
    let original = returning_to("ptc");
    let configured = |fx: &Fixture| {
        let sid = session(fx, "agent");
        super::tests::configure(&fx.db, &sid, "feature", Some(&original)).unwrap();
        sid
    };
    let idle = configured(&fx);
    let active = configured(&fx);
    let open = start_run(&fx, &active, "work").run;
    let past = configured(&fx);
    let closed = start_run(&fx, &past, "past").run;
    control_run(&fx, &closed, ControlAction::Stop).unwrap();
    fx.db
        .conn()
        .pragma_update(None, "user_version", 39)
        .unwrap();
    fx.db = crate::db::Database::open(&path).unwrap();

    let restored = open_run(&fx.db, &active).unwrap().unwrap();
    assert_ne!(restored.snapshot_hash, open.snapshot_hash);
    for sid in [&active, &idle] {
        assert_eq!(
            mode_row(&fx.db, sid).1.as_ref(),
            Some(&restored.snapshot_hash)
        );
    }
    assert_eq!(
        snapshot::require(fx.db.conn(), &open.snapshot_hash)
            .unwrap()
            .value,
        original
    );
    assert_eq!(
        repository::owned(fx.db.conn(), &past, &closed.id)
            .unwrap()
            .snapshot_hash,
        open.snapshot_hash
    );
    assert_eq!(mode_row(&fx.db, &past), ("plan".into(), None));
    control_run(&fx, &restored, ControlAction::Remove).unwrap();
    let started = start_run(&fx, &idle, "next").run;
    super::tests::complete(&fx, &started, "next", None).unwrap();
    let fresh = configured(&fx);
    let new_run = start_run(&fx, &fresh, "fresh").run;
    control_run(&fx, &new_run, ControlAction::Stop).unwrap();
    fx.db = crate::db::Database::open(&path).unwrap();
    for sid in [&active, &idle] {
        assert_eq!(mode_row(&fx.db, sid), ("plan".into(), None));
        assert_eq!(
            tool_policy(&fx.db, sid).unwrap(),
            Some(ToolPolicy::Contract)
        );
    }
    assert_eq!(mode_row(&fx.db, &fresh), ("ptc".into(), None));
    assert!(allows_builtin_agent_tools(&fx.db, &fresh).unwrap());
}

#[test]
fn upgrade_isolates_damaged_returns_and_preserves_other_modes() -> anyhow::Result<()> {
    let fx = fixture();
    let path = fx.workspace.parent().unwrap().join("pi.sqlite");
    let mut original = returning_to("ptc");
    let active = session(&fx, "agent");
    let idle = session(&fx, "agent");
    let moved = session(&fx, "agent");
    for sid in [&active, &idle, &moved] {
        super::tests::configure(&fx.db, sid, "feature", Some(&original))?;
    }
    let open = start_run(&fx, &active, "active").run;
    fx.db.conn().execute(
        "UPDATE sessions SET mode_snapshot_hash=NULL WHERE id=?1",
        [&active],
    )?;
    fx.db.conn().execute(
        "UPDATE mode_runs SET elapsed_ms=123, active_since_ms=1 WHERE id=?1",
        [&open.id],
    )?;
    let paused = start_run(&fx, &moved, "paused").run;
    super::tests::configure(&fx.db, &moved, "agent", None)?;
    let healthy = session(&fx, "agent");
    original["prompt"] = json!("Keep this definition");
    super::tests::configure(&fx.db, &healthy, "feature", Some(&original))?;
    let other = start_run(&fx, &healthy, "healthy").run;
    let damaged = r#"{"id":"feature","returnTo":"ptc","permission":"invalid"}"#;
    fx.db.conn().execute(
        "UPDATE mode_snapshots SET json=?1 WHERE hash=?2",
        [damaged, &open.snapshot_hash],
    )?;
    fx.db.conn().pragma_update(None, "user_version", 39)?;
    drop(fx.db);
    let db = crate::db::Database::open(&path)?;
    for sid in [&active, &idle] {
        assert_eq!(mode_row(&db, sid), ("plan".into(), None));
        assert_eq!(tool_policy(&db, sid)?, Some(ToolPolicy::Contract));
    }
    assert_eq!(mode_row(&db, &moved), ("agent".into(), None));
    for run in [&open, &paused] {
        let saved = repository::by_id(db.conn(), &run.id)?;
        assert_eq!(saved.state, RunState::Stopped);
        assert_eq!(saved.snapshot_hash, run.snapshot_hash);
        assert_eq!(saved.last_error.as_deref(), Some("MODE_SNAPSHOT_INVALID"));
        assert!(saved.active_turn_id.is_none() && saved.active_since_ms.is_none());
    }
    let valid = repository::by_id(db.conn(), &other.id)?;
    assert_eq!(repository::by_id(db.conn(), &open.id)?.elapsed_ms, 123);
    assert_ne!(valid.snapshot_hash, other.snapshot_hash);
    assert_eq!(
        snapshot::require(db.conn(), &valid.snapshot_hash)?
            .definition
            .return_to,
        "plan"
    );
    drop(db);
    let reopened = crate::db::Database::open(&path)?;
    assert!(open_run(&reopened, &active)?.is_none());
    assert_eq!(mode_row(&reopened, &active), ("plan".into(), None));
    let backup = rusqlite::Connection::open(path.with_extension("sqlite.v39.bak"))?;
    for conn in [reopened.conn(), &backup] {
        let raw: String = conn.query_row(
            "SELECT json FROM mode_snapshots WHERE hash=?1",
            [&open.snapshot_hash],
            |row| row.get(0),
        )?;
        assert_eq!(raw, damaged);
    }
    assert_eq!(
        repository::by_id(&backup, &open.id)?.state,
        RunState::Running
    );
    Ok(())
}

#[test]
fn return_migration_never_trusts_a_damaged_source_or_destination_hash() -> anyhow::Result<()> {
    for target in ["ptc", "plan"] {
        let fx = fixture();
        let path = fx.workspace.parent().unwrap().join("pi.sqlite");
        let sid = session(&fx, "agent");
        super::tests::configure(&fx.db, &sid, "feature", Some(&returning_to("ptc")))?;
        let saved = snapshot::validate(&returning_to(target), "feature")?;
        snapshot::store(fx.db.conn(), &saved)?;
        fx.db.conn().execute(
            "UPDATE mode_snapshots SET json=json_set(json,'$.permission','agent') WHERE hash=?1",
            [&saved.hash],
        )?;
        fx.db.conn().pragma_update(None, "user_version", 39)?;
        drop(fx.db);
        let db = crate::db::Database::open(&path)?;
        assert_eq!(mode_row(&db, &sid), ("plan".into(), None));
        assert_eq!(tool_policy(&db, &sid)?, Some(ToolPolicy::Contract));
    }
    Ok(())
}

#[test]
fn a_maximum_size_snapshot_cannot_block_the_upgrade_when_plan_adds_a_byte() -> anyhow::Result<()> {
    let fx = fixture();
    let path = fx.workspace.parent().unwrap().join("pi.sqlite");
    let mut original = returning_to("ptc");
    let padding = snapshot::MAX_SNAPSHOT_BYTES - serde_json::to_vec(&original)?.len();
    original["prompt"] = json!("x".repeat(padding));
    let sid = session(&fx, "agent");
    super::tests::configure(&fx.db, &sid, "feature", Some(&original))?;
    let hash = mode_row(&fx.db, &sid).1.unwrap();
    fx.db.conn().pragma_update(None, "user_version", 39)?;
    drop(fx.db);
    let db = crate::db::Database::open(&path)?;
    assert_eq!(mode_row(&db, &sid), ("plan".into(), None));
    assert_eq!(snapshot::require(db.conn(), &hash)?.value, original);
    Ok(())
}

#[test]
fn a_deleted_return_mode_falls_back_to_agent() {
    let fx = fixture();
    let (sid, run) = closed_run(&fx);
    // Without a snapshot the stranded custom id fails closed (the bug).
    assert_eq!(
        tool_policy(&fx.db, &sid).unwrap(),
        Some(ToolPolicy::Contract)
    );

    assert_eq!(
        settle(&fx, &run, None, None),
        SettleReturnResult::Pending("review".into())
    );
    assert_eq!(
        settle(&fx, &run, Some("review"), None),
        SettleReturnResult::Applied("agent".into())
    );
    assert_eq!(mode_row(&fx.db, &sid), ("agent".into(), None));
    assert_eq!(tool_policy(&fx.db, &sid).unwrap(), Some(ToolPolicy::Agent));
    assert_eq!(settle(&fx, &run, None, None), SettleReturnResult::Settled);
}

#[test]
fn an_existing_return_mode_gets_its_snapshot_and_policy() {
    let fx = fixture();
    let (sid, run) = closed_run(&fx);
    assert_eq!(
        settle(&fx, &run, Some("review"), Some(review())),
        SettleReturnResult::Applied("review".into())
    );
    let (mode, hash) = mode_row(&fx.db, &sid);
    assert_eq!(mode, "review");
    assert!(hash.is_some());
    assert_eq!(tool_policy(&fx.db, &sid).unwrap(), Some(ToolPolicy::Agent));
}

#[test]
fn settling_never_overrides_a_mode_the_user_chose() {
    let fx = fixture();
    let (sid, run) = closed_run(&fx);
    super::tests::configure(&fx.db, &sid, "plan", None).unwrap();
    assert_eq!(settle(&fx, &run, None, None), SettleReturnResult::Settled);
    assert_eq!(
        settle(&fx, &run, Some("review"), None),
        SettleReturnResult::Settled
    );
    assert_eq!(mode_row(&fx.db, &sid), ("plan".into(), None));
}

#[test]
fn an_open_run_or_a_builtin_return_mode_needs_nothing() {
    let fx = fixture();
    let sid = session(&fx, "agent");
    super::tests::configure(&fx.db, &sid, "feature", Some(&returning_to("review"))).unwrap();
    let open = start_run(&fx, &sid, "t1").run;
    assert_eq!(
        settle(&fx, &open, Some("feature"), None),
        SettleReturnResult::Settled
    );
    assert_eq!(mode_row(&fx.db, &sid).0, "feature");

    let other = session(&fx, "agent");
    super::tests::configure(&fx.db, &other, "feature", Some(&returning_to("agent"))).unwrap();
    let run = start_run(&fx, &other, "t1").run;
    let stopped = control_run(&fx, &run, ControlAction::Stop).unwrap().run;
    assert_eq!(
        settle(&fx, &stopped, None, None),
        SettleReturnResult::Settled
    );
}

#[test]
fn a_snapshot_for_another_mode_is_rejected() {
    let fx = fixture();
    let (sid, run) = closed_run(&fx);
    let err = settle_return(
        &fx.db,
        SettleReturnParams {
            session_id: sid.clone(),
            run_id: run.id.clone(),
            mode: Some("review".into()),
            mode_snapshot: Some(definition("other", "agent", json!([]))),
        },
    );
    assert!(err.is_err());
    assert_eq!(mode_row(&fx.db, &sid), ("review".into(), None));
}
