//! Composed stage decisions on the existing mode-run claim and settlement path.

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Map, Value};

use super::artifacts;
use super::completion_report::{CompletionReport, CompletionStatus};
use super::composition_snapshot::{Check, Destination, StageComposition, StartApproval, Storage};
use super::engine::{apply_finish, finish};
use super::model::{
    CompleteStageParams, ContinueResult, ModeRun, ResolveAction, ResolveParams, RunState,
    StageOutcome, StageStatus, WaitReason,
};
use super::repository::{self, GateRecord};
use super::snapshot::{self, ModeArtifact, ModeDefinition, ModeGate, ModeStage};
use super::workflow_store::{self as store, ArtifactVersion, Decision};
use super::{mode_error, mode_error_detail};
use crate::db::{now_ms, Database, PLAN_APPROVAL_TIMEOUT_MS};
use crate::session_goals;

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

pub(super) fn claim_inputs(
    conn: &Connection,
    run: &ModeRun,
    definition: &ModeDefinition,
) -> Result<Option<Value>> {
    if definition.composition.is_none() {
        return Ok(None);
    }
    let (_, composition) = stage(run, definition)?;
    let mut input = Map::new();
    let mut approved = BTreeMap::new();
    for source in &composition.inputs {
        match source.as_str() {
            "request" => {
                input.insert("request".into(), json!(store::request(conn, &run.id)?));
            }
            "objective" => {
                input.insert("objective".into(), json!(run.input));
            }
            "history" => {
                let history = store::history(conn, &run.id)?;
                if !history.is_empty() {
                    input.insert("history".into(), json!(history));
                }
            }
            other => {
                let artifact = other
                    .strip_prefix("approved:")
                    .ok_or_else(|| snapshot::invalid("invalid input source"))?;
                approved.insert(artifact, store::approved(conn, &run.id, artifact)?);
            }
        }
    }
    if !approved.is_empty() {
        input.insert("approved".into(), json!(approved));
    }
    if let Some(revision) = store::revision_context(conn, run)? {
        input.insert("revisionContext".into(), json!(revision));
    }
    Ok(Some(Value::Object(input)))
}

fn advance(
    conn: &Connection,
    run: &mut ModeRun,
    branch: &Destination,
    approved: Option<&ArtifactVersion>,
) -> Result<StageStatus> {
    match branch {
        Destination::Terminal(_) => {
            store::clear_revision_context(conn, &run.id)?;
            // Keep the completing claim just long enough to settle its usage.
            let held = run.active_turn_id.clone().zip(run.active_origin);
            finish(run, RunState::Finished);
            if let Some((turn, origin)) = held {
                run.active_turn_id = Some(turn);
                run.active_origin = Some(origin);
            }
            Ok(StageStatus::Finished)
        }
        Destination::Stage(target) => {
            if run.stage_id != target.stage || approved.is_some() {
                store::clear_revision_context(conn, &run.id)?;
            }
            run.enter_stage(&target.stage);
            if target.approval == StartApproval::Manual {
                run.workflow_decision = Some(store::require_start(conn, &run.id, approved)?);
                run.set_waiting(WaitReason::Approval);
                Ok(StageStatus::AwaitingApproval)
            } else {
                run.set_state(RunState::Running);
                run.workflow_decision = None;
                Ok(StageStatus::Advanced {
                    next_stage_id: target.stage.clone(),
                })
            }
        }
    }
}

fn unmet(
    conn: &Connection,
    run: &mut ModeRun,
    composition: &StageComposition,
    message: String,
) -> Result<StageStatus> {
    run.last_error = Some(message.clone());
    if let Some(branch) = &composition.on_unmet {
        return match advance(conn, run, branch, None)? {
            StageStatus::Advanced { next_stage_id } => Ok(StageStatus::Goto {
                next_stage_id,
                message,
            }),
            StageStatus::Finished => Ok(StageStatus::FinishedUnmet { message }),
            StageStatus::AwaitingApproval => Ok(StageStatus::AwaitingStartUnmet { message }),
            status => Ok(status),
        };
    }
    run.set_waiting(WaitReason::TurnEnd);
    Ok(StageStatus::Blocked { message })
}

/// Route a normal turn with no CompleteStage. Missing a submission is not a
/// gate evaluation and cannot create an artifact revision or approve one.
pub(super) fn settle_without_submission(
    conn: &Connection,
    run: &mut ModeRun,
    definition: &ModeDefinition,
) -> Result<bool> {
    let (stage, composition) = stage(run, definition)?;
    let status = if composition.on_unmet.is_some() {
        unmet(
            conn,
            run,
            composition,
            "The turn ended without a stage submission.".into(),
        )?
    } else if stage.exit.is_empty() && composition.output.artifact.is_none() {
        advance(conn, run, &composition.on_pass, None)?
    } else {
        run.set_waiting(WaitReason::TurnEnd);
        return Ok(false);
    };
    Ok(matches!(
        status,
        StageStatus::Advanced { .. } | StageStatus::Goto { .. }
    ))
}

fn artifact_text(
    workspace: &Path,
    run: &ModeRun,
    artifact: &ModeArtifact,
    submission: Option<&ArtifactVersion>,
) -> Result<Option<String>> {
    if artifact.storage == Some(Storage::Snapshot) {
        return Ok(submission
            .filter(|version| version.artifact_id == artifact.id)
            .map(|version| version.content.clone()));
    }
    let relative = run
        .artifact_paths
        .get(&artifact.id)
        .ok_or_else(|| snapshot::invalid("missing artifact path"))?;
    artifacts::read(workspace, relative)
}

fn record(
    conn: &Connection,
    run: &ModeRun,
    index: usize,
    action: &'static str,
    passed: Option<bool>,
    evidence: &str,
) -> Result<()> {
    repository::record_gate(
        conn,
        &run.id,
        GateRecord {
            stage_id: &run.stage_id,
            gate_index: index,
            action,
            passed,
            evidence: Some(evidence),
            tool_call_id: None,
        },
    )
}

fn require_headings(artifact: &ModeArtifact, content: &str) -> Result<(), String> {
    let missing = artifacts::missing_headings(content, &artifact.required_headings);
    if missing.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "artifact {} is missing headings: {}",
            artifact.id,
            missing.join(", ")
        ))
    }
}

fn check_evidence(artifact: &ModeArtifact, content: &str) -> Result<(), String> {
    require_headings(artifact, content)?;
    let audit = session_goals::audit_goal_artifact(content);
    // The legacy audit accepts prose-only criteria; this explicit check does not.
    if audit.criteria_count == 0 {
        return Err(format!(
            "artifact {} needs at least one nonempty list item under `Acceptance criteria`",
            artifact.id
        ));
    }
    if audit.is_insufficient() {
        return Err(format!("artifact {}: {}", artifact.id, audit.reason));
    }
    Ok(())
}

fn evaluate_stage(
    conn: &Connection,
    workspace: &Path,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    submission: Option<&ArtifactVersion>,
) -> Result<StageStatus> {
    let (stage, composition) = stage(run, definition)?;
    for (index, gate) in stage.exit.iter().enumerate() {
        let (action, id) = match gate {
            ModeGate::Require { artifact, .. } => ("require", artifact),
            ModeGate::Check { artifact, .. } => ("check", artifact),
            ModeGate::Approve { artifact } => ("approve", artifact),
            _ => return Err(snapshot::invalid("unsupported composed gate")),
        };
        let artifact = definition
            .artifact(id)
            .ok_or_else(|| snapshot::invalid("unknown artifact"))?;
        let result = match (gate, artifact_text(workspace, run, artifact, submission)?) {
            (_, None) => Err(format!("artifact {id} is missing")),
            (ModeGate::Require { .. }, Some(content)) => require_headings(artifact, &content),
            (
                ModeGate::Check {
                    name: Check::ArtifactEvidence,
                    ..
                },
                Some(content),
            ) => check_evidence(artifact, &content),
            (
                ModeGate::Check {
                    name: Check::ArtifactNonempty,
                    ..
                }
                | ModeGate::Approve { .. },
                Some(content),
            ) => {
                if content.trim().is_empty() {
                    Err(format!("artifact {id} is empty"))
                } else {
                    Ok(())
                }
            }
            _ => return Err(snapshot::invalid("unsupported composed gate")),
        };
        if let Err(message) = result {
            record(conn, run, index, action, Some(false), &message)?;
            return unmet(conn, run, composition, message);
        }
        if let ModeGate::Approve { .. } = gate {
            let version =
                submission.ok_or_else(|| snapshot::invalid("approval has no submission"))?;
            store::change_decision(conn, &run.id, version, "pending")?;
            run.set_waiting(WaitReason::Approval);
            run.workflow_decision = Some(Decision::Approval {
                artifact_id: version.artifact_id.clone(),
                artifact_revision: version.revision,
                expires_at_ms: version.created_at.saturating_add(PLAN_APPROVAL_TIMEOUT_MS),
            });
            record(
                conn,
                run,
                index,
                action,
                None,
                &format!("awaiting revision {}", version.revision),
            )?;
            return Ok(StageStatus::AwaitingApproval);
        }
        record(conn, run, index, action, Some(true), "passed")?;
    }
    if let Some(id) = &composition.output.artifact {
        let output = definition
            .artifact(id)
            .ok_or_else(|| snapshot::invalid("unknown output"))?;
        if artifact_text(workspace, run, output, submission)?.is_none() {
            return unmet(
                conn,
                run,
                composition,
                format!("output artifact {id} is missing"),
            );
        }
    }
    advance(conn, run, &composition.on_pass, None)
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
    let tx = db.conn().unchecked_transaction()?;
    let mut submission = None;
    for (id, text) in params.artifacts.into_iter().flatten() {
        if composition.output.artifact.as_deref() != Some(id.as_str()) {
            return Err(mode_error_detail("MODE_ARTIFACT_UNKNOWN", id));
        }
        if text.len() > artifacts::MAX_ARTIFACT_BYTES {
            return Err(mode_error("MODE_ARTIFACT_TOO_LARGE"));
        }
        let artifact = definition
            .artifact(&id)
            .ok_or_else(|| snapshot::invalid("unknown output"))?;
        if artifact.storage == Some(Storage::Snapshot) {
            submission = Some(store::submit(&tx, &run, &params.turn_id, &id, &text)?);
        } else {
            let relative = run
                .artifact_paths
                .get(&id)
                .ok_or_else(|| snapshot::invalid("missing artifact path"))?;
            artifacts::write(workspace, relative, &text)?;
        }
    }
    let blocked_reason = report
        .as_ref()
        .filter(|report| report.status == CompletionStatus::Blocked)
        .and_then(|report| report.blocker_reason.clone());
    if let Some(report) = report {
        run.completion_report = Some(report);
    }
    if composition.output.history && blocked_reason.is_none() {
        store::append_handoff(
            &tx,
            &run.id,
            &params.turn_id,
            run.rounds_completed.saturating_add(1),
            &params.summary,
        )?;
    }
    let status = if let Some(message) = blocked_reason {
        run.set_waiting(WaitReason::Blocked);
        run.last_error = Some(message.clone());
        StageStatus::Blocked { message }
    } else {
        evaluate_stage(&tx, workspace, &mut run, definition, submission.as_ref())?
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
    if !super::engine::run_mode_selected(conn, &run, false)?
        && crate::sessions::session_has_running_turn(db, &run.session_id)?
    {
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
            let (stage, composition) = stage(&run, definition)?;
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
            store::change_decision(&tx, &run.id, &version, verdict)?;
            record(
                &tx,
                &run,
                index,
                "approve",
                Some(approved),
                &format!("revision {artifact_revision}: {verdict}"),
            )?;
            run.workflow_decision = None;
            if approved {
                advance(&tx, &mut run, &composition.on_pass, Some(&version))?
            } else if expired {
                let message = "The artifact approval expired; submit a new revision.".to_owned();
                run.last_error = Some(message.clone());
                run.set_waiting(WaitReason::TurnEnd);
                StageStatus::Blocked { message }
            } else {
                let status = unmet(
                    &tx,
                    &mut run,
                    composition,
                    "The user rejected the submitted revision.".into(),
                )?;
                let revision_stage = match &composition.on_unmet {
                    Some(Destination::Stage(target)) => Some(target.stage.as_str()),
                    _ => None,
                };
                let feedback = params
                    .feedback
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty());
                store::record_rejection(&tx, &run.id, &version, feedback, revision_stage)?;
                status
            }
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
    tx.commit()?;
    Ok(ContinueResult {
        interrupt_turn_id: None,
        run,
        continue_run,
        changed: true,
    })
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
