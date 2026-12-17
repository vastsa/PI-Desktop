//! Composed stage decisions on the existing mode-run claim and settlement path.

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Map, Value};

use super::completion_report::{CompletionReport, CompletionStatus};
use super::composition_snapshot::{
    Destination, StageComposition, StartApproval, Storage, Terminal,
};
use super::engine::{apply_finish, finish};
use super::model::{
    CompleteStageParams, ContinueResult, ModeRun, ResolveAction, ResolveParams, RunState,
    StageOutcome, StageStatus, WaitReason,
};
use super::repository;
use super::snapshot::{self, ModeDefinition, ModeGate, ModeStage};
use super::workflow_store::{self as store, ArtifactVersion, Decision};
use super::{mode_error, mode_error_detail};
use crate::db::{now_ms, Database};

#[path = "workflow_gates.rs"]
mod gates;
#[path = "workflow_outputs.rs"]
mod outputs;
#[path = "workflow_publication.rs"]
pub(super) mod publication;
#[cfg(test)]
#[path = "workflow_rules_tests.rs"]
mod rules_tests;

fn stage<'a>(
    run: &ModeRun,
    definition: &'a ModeDefinition,
) -> Result<(&'a ModeStage, &'a StageComposition)> {
    definition
        .stage(&run.stage_id)
        .and_then(|stage| {
            stage
                .composition
                .as_ref()
                .map(|composition| (stage, composition))
        })
        .ok_or_else(|| snapshot::invalid("composed run's stage is missing"))
}

/// Resolve an objective source against the same transactional workflow state
/// as a claim. Only a reviewed snapshot may satisfy an approved binding.
pub(super) fn artifact_input(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
    id: &str,
    approved: bool,
    initial: bool,
) -> Result<String> {
    if approved {
        let artifact = definition
            .artifact(id)
            .ok_or_else(|| snapshot::invalid("unknown artifact input"))?;
        if artifact.storage != Some(Storage::Snapshot) {
            return Err(snapshot::invalid(
                "approved input must reference a snapshot",
            ));
        }
        return Ok(store::approved(conn, &run.id, id)?.content);
    }
    working_input(conn, run, definition, id, initial)?
        .ok_or_else(|| mode_error_detail("MODE_ARTIFACT_NOT_FOUND", id))
}

fn working_input(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
    id: &str,
    initial: bool,
) -> Result<Option<String>> {
    let artifact = definition
        .artifact(id)
        .ok_or_else(|| snapshot::invalid("unknown artifact input"))?;
    if artifact.storage == Some(Storage::Snapshot) {
        return Err(snapshot::invalid(
            "working input cannot reference a snapshot",
        ));
    }
    let workspace = store::working_workspace(conn, &run.session_id)?;
    let text = outputs::read_working(&workspace, outputs::relative(run, id)?)?;
    // Template files are seeded only after the start transaction commits.
    // Never revive a deleted file on subsequent turns or stage visits.
    Ok(if initial && text.is_none() {
        artifact.template.clone()
    } else {
        text
    })
}

pub(super) fn claim_inputs(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
) -> Result<Option<Value>> {
    collect_inputs(conn, run, definition, false)
}

pub(super) fn collect_inputs(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
    initial: bool,
) -> Result<Option<Value>> {
    if definition.composition.is_none() {
        return Ok(None);
    }
    let (_, composition) = stage(run, definition)?;
    let mut input = Map::new();
    let mut approved = BTreeMap::new();
    let mut working = BTreeMap::new();
    for source in &composition.inputs {
        match source.as_str() {
            "request" => {
                input.insert("request".into(), json!(store::request(conn, &run.id)?));
            }
            "objective" => {
                input.insert("objective".into(), json!(run.input));
            }
            "history" => {
                let history = store::history(conn, run)?;
                if !history.is_empty() {
                    input.insert("history".into(), json!(history));
                }
            }
            other => {
                if let Some(id) = other.strip_prefix("approved:") {
                    approved.insert(id, store::approved(conn, &run.id, id)?);
                } else if let Some(id) = other.strip_prefix("artifact:") {
                    if let Some(text) = working_input(conn, run, definition, id, initial)? {
                        working.insert(id, text);
                    }
                } else {
                    return Err(snapshot::invalid("invalid input source"));
                }
            }
        }
    }
    if !approved.is_empty() {
        input.insert("approved".into(), json!(approved));
    }
    if !working.is_empty() {
        input.insert("artifacts".into(), json!(working));
    }
    if let Some(revision) = store::revision_context(conn, run)? {
        input.insert("revisionContext".into(), json!(revision));
    }
    Ok(Some(Value::Object(input)))
}

const FINISH: Destination = Destination::Terminal(Terminal::Finish);
const WAIT: Destination = Destination::Terminal(Terminal::Wait);

fn aggregate_unmet(composition: &StageComposition) -> &Destination {
    composition.on_unmet.as_ref().unwrap_or_else(|| {
        if composition.unmet_wait || composition.output.reply.is_none() {
            &WAIT
        } else {
            &FINISH
        }
    })
}

#[derive(Clone, Copy)]
struct Route<'a> {
    branch: &'a Destination,
    passed: bool,
    failure: Option<&'a str>,
    approved: Option<&'a ArtifactVersion>,
}

impl<'a> Route<'a> {
    fn pass(branch: &'a Destination) -> Self {
        Self {
            branch,
            passed: true,
            failure: None,
            approved: None,
        }
    }

    fn unmet(branch: &'a Destination, message: &'a str) -> Self {
        Self {
            branch,
            passed: false,
            failure: Some(message),
            approved: None,
        }
    }
}

fn route(
    conn: &Connection,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    selection: Route<'_>,
) -> Result<StageStatus> {
    let Route {
        branch,
        passed,
        failure,
        approved,
    } = selection;
    if let Some(message) = failure {
        run.last_error = Some(message.into());
    }
    if matches!(branch, Destination::Terminal(Terminal::Wait)) {
        run.set_waiting(WaitReason::TurnEnd);
        return Ok(StageStatus::Blocked {
            message: failure
                .unwrap_or("The workflow is waiting for another turn.")
                .into(),
        });
    }
    run.settle_workflow_round();
    let status = match branch {
        Destination::Terminal(_) => {
            store::clear_revision_context(conn, &run.id)?;
            // Keep the completing claim just long enough to settle its usage.
            let held = run.active_turn_id.clone().zip(run.active_origin);
            finish(run, RunState::Finished);
            if let Some((turn, origin)) = held {
                run.active_turn_id = Some(turn);
                run.active_origin = Some(origin);
            }
            StageStatus::Finished
        }
        Destination::Stage(target) => {
            let from = run.stage_id.clone();
            if from != target.stage || approved.is_some() {
                store::clear_revision_context(conn, &run.id)?;
            }
            run.enter_stage(&target.stage);
            super::stage_usage::transition(conn, run, definition, &from, passed)?;
            if target.approval == StartApproval::Manual {
                run.workflow_decision = Some(store::require_start(conn, &run.id, approved)?);
                run.set_waiting(WaitReason::Approval);
                StageStatus::AwaitingApproval
            } else {
                run.set_state(RunState::Running);
                run.workflow_decision = None;
                StageStatus::Advanced {
                    next_stage_id: target.stage.clone(),
                }
            }
        }
    };
    Ok(match (failure.map(str::to_owned), status) {
        (Some(message), StageStatus::Advanced { next_stage_id }) => StageStatus::Goto {
            next_stage_id,
            message,
        },
        (Some(message), StageStatus::Finished) => StageStatus::FinishedUnmet { message },
        (Some(message), StageStatus::AwaitingApproval) => {
            StageStatus::AwaitingStartUnmet { message }
        }
        (_, status) => status,
    })
}

/// Route a normal turn with no CompleteStage. Missing a submission is not a
/// gate evaluation and cannot create an artifact revision or approve one.
pub(super) fn settle_without_submission(
    conn: &Connection,
    run: &mut ModeRun,
    definition: &ModeDefinition,
) -> Result<bool> {
    let (stage, composition) = stage(run, definition)?;
    let status = if composition.output.reply.is_some() {
        if stage.exit.is_empty() && outputs::declared(composition).is_empty() {
            route(conn, run, definition, Route::pass(&composition.on_pass))?
        } else {
            route(
                conn,
                run,
                definition,
                Route::unmet(
                    aggregate_unmet(composition),
                    "The turn ended without a stage submission.",
                ),
            )?
        }
    } else if let Some(branch) = &composition.on_unmet {
        route(
            conn,
            run,
            definition,
            Route::unmet(branch, "The turn ended without a stage submission."),
        )?
    } else if stage.exit.is_empty() && composition.output.artifact.is_none() {
        route(conn, run, definition, Route::pass(&composition.on_pass))?
    } else {
        run.set_waiting(WaitReason::TurnEnd);
        return Ok(false);
    };
    Ok(matches!(
        status,
        StageStatus::Advanced { .. } | StageStatus::Goto { .. }
    ))
}

pub(super) fn complete(
    db: &Database,
    workspace: &Path,
    mut run: ModeRun,
    definition: &ModeDefinition,
    params: CompleteStageParams,
    report: Option<CompletionReport>,
) -> Result<StageOutcome> {
    let (_, composition) = stage(&run, definition)?;
    let outputs = params.artifacts.unwrap_or_default();
    // The intent has its own durable commit. Drop the stage transaction before
    // the batch so recovery always observes SQLite's actual commit outcome.
    let batch =
        publication::Batch::prepare(db, workspace, &run, definition, composition, &outputs)?;
    let tx = db.conn().unchecked_transaction()?;
    let submission =
        outputs::Submissions::write(&tx, &batch, &run, definition, &params.turn_id, outputs)?;
    let blocked_reason = report
        .as_ref()
        .filter(|report| report.status == CompletionStatus::Blocked)
        .and_then(|report| report.blocker_reason.clone());
    if let Some(report) = report {
        run.completion_report = Some(report);
    }
    if composition.output.history && blocked_reason.is_none() {
        store::append_handoff(&tx, &run, &params.turn_id, &params.summary)?;
    }
    let status = if let Some(message) = blocked_reason {
        run.set_waiting(WaitReason::Blocked);
        run.last_error = Some(message.clone());
        StageStatus::Blocked { message }
    } else {
        gates::evaluate_stage(&tx, workspace, &mut run, definition, &submission)?
    };
    repository::save(&tx, &mut run)?;
    apply_finish(&tx, &run, definition)?;
    tx.commit()?;
    Ok(StageOutcome { status, run })
}

pub(super) fn resolve(
    db: &Database,
    mut run: ModeRun,
    definition: &ModeDefinition,
    params: ResolveParams,
) -> Result<ContinueResult> {
    publication::recover_run(db, &run.id)?;
    if run.active_turn_id.is_some() {
        return Err(mode_error("MODE_TURN_ACTIVE"));
    }
    let conn = db.conn();
    // The visible decision belongs to the foreground run, not the Composer's
    // input preference. A parked or competing run still cannot take over.
    if !repository::open_run(conn, &run.session_id)?.is_some_and(|front| front.id == run.id)
        || super::handoff::other_owner(conn, &run, None)?
    {
        return Err(mode_error("MODE_RUN_ACTIVE"));
    }
    if crate::sessions::session_has_running_turn(db, &run.session_id)? {
        return Err(mode_error("MODE_TURN_ACTIVE"));
    }
    let tx = conn.unchecked_transaction()?;
    let status = match store::decision(&tx, &run.id)? {
        Some(Decision::Start { approval }) if params.action == ResolveAction::Start => {
            if approval.as_ref().map(|version| version.artifact_revision)
                != params.artifact_revision
            {
                return Err(mode_error("MODE_ARTIFACT_REVISION_CONFLICT"));
            }
            if let Some(approved) = approval {
                let current = store::latest(&tx, &run.id, &approved.artifact_id)?;
                if !current.is_some_and(|version| {
                    version.revision == approved.artifact_revision && version.decision == "approved"
                }) {
                    return Err(mode_error("MODE_ARTIFACT_REVISION_CONFLICT"));
                }
            }
            if run.budget_exhausted() {
                return Err(mode_error("MODE_BUDGET_EXHAUSTED"));
            }
            claim_inputs(&tx, &run, definition)?;
            store::clear_start(&tx, &run.id)?;
            run.workflow_decision = None;
            run.set_state(RunState::Running);
            StageStatus::Advanced {
                next_stage_id: run.stage_id.clone(),
            }
        }
        Some(Decision::Approval {
            artifact_id,
            artifact_revision,
            expires_at_ms,
        }) if params.action != ResolveAction::Start => {
            if Some(artifact_revision) != params.artifact_revision {
                return Err(mode_error("MODE_ARTIFACT_REVISION_CONFLICT"));
            }
            let (stage, _) = stage(&run, definition)?;
            let Some((index, ModeGate::Approve { artifact })) =
                stage.exit.iter().enumerate().last()
            else {
                return Err(snapshot::invalid("pending approval gate is missing"));
            };
            let version = store::latest(&tx, &run.id, &artifact_id)?
                .filter(|version| {
                    artifact == &artifact_id
                        && version.revision == artifact_revision
                        && version.stage_id == run.stage_id
                        && version.decision == "pending"
                })
                .ok_or_else(|| mode_error("MODE_ARTIFACT_REVISION_CONFLICT"))?;
            let expired = now_ms() >= expires_at_ms;
            let approved = !expired && params.action == ResolveAction::Approve;
            let verdict = if expired {
                "expired"
            } else if approved {
                "approved"
            } else {
                "rejected"
            };
            gates::resolve_approval(
                &tx,
                &mut run,
                definition,
                index,
                &version,
                verdict,
                params.feedback.as_deref(),
            )?
        }
        _ => return Err(mode_error("MODE_NOT_AWAITING_APPROVAL")),
    };
    let mut continue_run = matches!(
        status,
        StageStatus::Advanced { .. } | StageStatus::Goto { .. }
    );
    if continue_run && run.budget_exhausted() {
        run.set_state(RunState::BudgetExhausted);
        continue_run = false;
    }
    run.advanced_in_turn = false;
    repository::save(&tx, &mut run)?;
    apply_finish(&tx, &run, definition)?;
    let resumed_parent = super::handoff::resume_parent(&tx, &run, None)?;
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
        run,
        continue_run: continue_run || resumed_parent.is_some(),
        resumed_parent,
        changed: true,
    })
}

/// A queued answer is not a workflow claim. If it fails, preserve the exact
/// authorized stage and require an explicit Start without re-running its gates.
pub(crate) fn defer_interlude(
    db: &Database,
    session_id: &str,
    run_id: &str,
    stage_id: &str,
    expected_revision: i64,
) -> Result<ModeRun> {
    let tx = db.conn().unchecked_transaction()?;
    let mut run = repository::owned(&tx, session_id, run_id)?;
    if run.revision != expected_revision {
        return Err(mode_error("MODE_REVISION_CONFLICT"));
    }
    if run.composition.is_none()
        || run.state != RunState::Running
        || !run.stage_entered
        || run.stage_id != stage_id
        || run.active_turn_id.is_some()
        || run.workflow_decision.is_some()
        || super::handoff::other_owner(&tx, &run, None)?
        || crate::sessions::session_has_running_turn(db, session_id)?
    {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    run.workflow_decision = Some(store::require_start(&tx, run_id, None)?);
    run.set_waiting(WaitReason::Approval);
    run.last_error = Some("MODE_INTERLUDE_INTERRUPTED".into());
    repository::save(&tx, &mut run)?;
    tx.commit()?;
    Ok(run)
}

pub fn review_artifact(
    db: &Database,
    session_id: &str,
    run_id: &str,
    revision: i64,
) -> Result<ArtifactVersion> {
    let run = repository::owned(db.conn(), session_id, run_id)?;
    let Some(Decision::Approval {
        artifact_id,
        artifact_revision,
        ..
    }) = run.workflow_decision
    else {
        return Err(mode_error("MODE_NOT_AWAITING_APPROVAL"));
    };
    store::latest(db.conn(), run_id, &artifact_id)?
        .filter(|version| {
            run.state.is_open()
                && revision == artifact_revision
                && version.revision == revision
                && version.decision == "pending"
        })
        .ok_or_else(|| mode_error("MODE_ARTIFACT_REVISION_CONFLICT"))
}

#[cfg(test)]
mod interlude_tests {
    use super::*;
    use crate::mode_runs::tests::{configure, fixture, session, settle, start_run};
    use crate::mode_runs::{self, model::TurnOutcome};
    use crate::sessions;

    #[test]
    fn selected_mode_cannot_approve_over_an_unrelated_turn() {
        let fx = fixture();
        let sid = session(&fx, "agent");
        let recipe: Value = serde_json::from_str(include_str!(
            "../../../../packages/agent-runtime/test/fixtures/composed-plan-snapshot.json"
        ))
        .unwrap();
        configure(&fx.db, &sid, recipe["id"].as_str().unwrap(), Some(&recipe)).unwrap();
        let run = start_run(&fx, &sid, "draft").run;
        let result = mode_runs::complete_stage(
            &fx.db,
            &fx.workspace,
            serde_json::from_value(json!({
                "sessionId": sid, "runId": run.id, "turnId": "draft", "input": run.input,
                "summary": "For review", "artifacts": {"plan":"Only this revision"}
            }))
            .unwrap(),
        )
        .unwrap();
        let waiting = settle(&fx, &result.run, "draft", TurnOutcome::Completed).run;
        let turn = sessions::begin_turn(&fx.db, &sid, None, None).unwrap();
        let decide = |run: &ModeRun, action, artifact_revision| {
            mode_runs::resolve(
                &fx.db,
                ResolveParams {
                    session_id: sid.clone(),
                    run_id: run.id.clone(),
                    expected_revision: run.revision,
                    action,
                    artifact_revision,
                    feedback: None,
                },
            )
        };
        assert_eq!(
            decide(&waiting, ResolveAction::Approve, Some(1))
                .unwrap_err()
                .to_string(),
            "MODE_TURN_ACTIVE"
        );
        assert_eq!(
            mode_runs::open_run(&fx.db, &sid).unwrap(),
            Some(waiting.clone())
        );
        sessions::end_turn(&fx.db, &turn, "completed", None, None, false).unwrap();
        let ready = decide(&waiting, ResolveAction::Approve, Some(1))
            .unwrap()
            .run;
        let started = decide(&ready, ResolveAction::Start, Some(1)).unwrap().run;
        assert_eq!(started.stage_id, "implement");
        let defer = || defer_interlude(&fx.db, &sid, &started.id, "implement", started.revision);
        let held = defer().unwrap();
        assert!(defer().is_err());
        assert_eq!(held.rounds_completed, started.rounds_completed);
        assert_eq!(held.tokens_used, started.tokens_used);
        assert_eq!(held.wire()["workflowDecision"]["kind"], "start");
        assert!(decide(&held, ResolveAction::Approve, Some(1)).is_err());
        let restart = decide(&held, ResolveAction::Start, None).unwrap();
        assert!(restart.continue_run);
        let claim = mode_runs::tests::claim(
            &fx,
            &restart.run,
            "next",
            mode_runs::model::Origin::Approval,
        );
        assert_eq!(
            claim.workflow_inputs.unwrap()["approved"]["plan"]["content"],
            "Only this revision"
        );
    }
}
