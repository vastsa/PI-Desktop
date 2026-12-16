//! Host-only gate evaluation. Approval suspends the same logical round.

use std::path::Path;

use anyhow::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use super::super::composition_snapshot::{Check, Destination, StageComposition};
use super::super::model::{ModeRun, StageStatus, WaitReason};
use super::super::repository::{self, GateRecord};
use super::super::snapshot::{self, ModeArtifact, ModeDefinition, ModeGate};
use super::super::workflow_store::{self as store, ArtifactVersion, Decision};
use super::outputs::{self, Submissions};
use super::{aggregate_unmet, route, stage, Route, FINISH};
use crate::{db::PLAN_APPROVAL_TIMEOUT_MS, session_goals};

#[derive(Default, Serialize, Deserialize)]
struct GateProgress {
    verdicts: Vec<bool>,
    first_failure: Option<String>,
    missing_output: Option<String>,
}

impl GateProgress {
    fn push(&mut self, result: std::result::Result<(), String>) {
        self.verdicts.push(result.is_ok());
        if self.first_failure.is_none() {
            self.first_failure = result.err();
        }
    }

    fn failure(&self) -> Option<&str> {
        self.first_failure
            .as_deref()
            .or(self.missing_output.as_deref())
    }
}

/// The per-ID branch has priority; aggregate routes only see unanimous verdicts.
/// Keep the selected branch and whether the round can report success distinct:
/// an onPass-by-ID after an earlier failure can route, but is still unmet.
fn select<'a>(
    composition: &'a StageComposition,
    progress: &'a GateProgress,
    individual: Option<(&'a Destination, bool)>,
    approved: Option<&'a ArtifactVersion>,
) -> Route<'a> {
    if let Some((branch, passed)) = individual {
        return Route {
            branch,
            passed,
            failure: progress.failure(),
            approved,
        };
    }
    if progress.verdicts.iter().all(|passed| *passed) {
        if let Some(message) = &progress.missing_output {
            return Route::unmet(aggregate_unmet(composition), message);
        }
        return Route {
            approved,
            ..Route::pass(&composition.on_pass)
        };
    }
    let failure = progress.failure().unwrap_or("A stage gate did not pass.");
    if progress.verdicts.iter().all(|passed| !*passed) {
        Route::unmet(aggregate_unmet(composition), failure)
    } else {
        Route::unmet(&FINISH, failure)
    }
}

pub(super) fn evaluate_stage(
    conn: &Connection,
    workspace: &Path,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    submission: &Submissions,
) -> Result<StageStatus> {
    let (stage, composition) = stage(run, definition)?;
    let mut progress = GateProgress::default();
    let modern = composition.output.reply.is_some();
    let missing_output = || -> Result<Option<String>> {
        for id in outputs::declared(composition) {
            let output = definition
                .artifact(id)
                .ok_or_else(|| snapshot::invalid("unknown output"))?;
            if submission.text(workspace, run, output, modern)?.is_none() {
                return Ok(Some(format!("output artifact {id} is missing")));
            }
        }
        Ok(None)
    };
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
        let result = evaluate_gate(
            gate,
            artifact,
            submission.text(workspace, run, artifact, modern)?,
        );
        if result.is_ok() && action == "approve" {
            let version = submission
                .version(id)
                .ok_or_else(|| snapshot::invalid("approval has no submission"))?;
            if modern {
                progress.missing_output = missing_output()?;
                store::set_gate_results(conn, &run.id, Some(&progress))?;
                run.last_error = progress.failure().map(str::to_owned);
            }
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
        let passed = result.is_ok();
        record(
            conn,
            run,
            index,
            action,
            Some(passed),
            result.as_ref().err().map_or("passed", String::as_str),
        )?;
        if !modern {
            if let Err(message) = result {
                return route(
                    conn,
                    run,
                    definition,
                    Route::unmet(aggregate_unmet(composition), &message),
                );
            }
            continue;
        }
        progress.push(result);
        if let Some(branch) = composition.gate_destination(index, passed) {
            if passed && progress.first_failure.is_none() {
                progress.missing_output = missing_output()?;
            }
            let selection = select(composition, &progress, Some((branch, passed)), None);
            return route(conn, run, definition, selection);
        }
    }
    if progress.first_failure.is_none() {
        progress.missing_output = missing_output()?;
    }
    let selection = select(composition, &progress, None, None);
    route(conn, run, definition, selection)
}

pub(super) fn resolve_approval(
    conn: &Connection,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    index: usize,
    version: &ArtifactVersion,
    verdict: &str,
    feedback: Option<&str>,
) -> Result<StageStatus> {
    let (_, composition) = stage(run, definition)?;
    let approved = verdict == "approved";
    let expired = verdict == "expired";
    let modern = composition.output.reply.is_some();
    let mut progress = if modern {
        let progress: GateProgress = store::take_gate_results(conn, &run.id)?;
        if progress.verdicts.len() != index {
            return Err(snapshot::invalid(
                "pending approval gate results do not match the stage",
            ));
        }
        progress
    } else {
        GateProgress::default()
    };
    // Bind any destination objective from the just-approved revision in this
    // transaction, not from the pending verdict or the workspace copy.
    store::change_decision(conn, &run.id, version, verdict)?;
    record(
        conn,
        run,
        index,
        "approve",
        Some(approved),
        &format!("revision {}: {verdict}", version.revision),
    )?;
    run.workflow_decision = None;
    if expired {
        let message = "The artifact approval expired; submit a new revision.".to_owned();
        run.last_error = Some(message.clone());
        run.set_waiting(WaitReason::TurnEnd);
        return Ok(StageStatus::Blocked { message });
    }
    let rejected = "The user rejected the submitted revision.";
    let selection = if modern {
        progress.push(if approved {
            Ok(())
        } else {
            Err(rejected.to_owned())
        });
        select(
            composition,
            &progress,
            composition
                .gate_destination(index, approved)
                .map(|target| (target, approved)),
            approved.then_some(version),
        )
    } else if approved {
        Route {
            approved: Some(version),
            ..Route::pass(&composition.on_pass)
        }
    } else {
        Route::unmet(aggregate_unmet(composition), rejected)
    };
    let status = route(conn, run, definition, selection)?;
    if !approved {
        let revision_stage = match selection.branch {
            Destination::Stage(target) => Some(target.stage.as_str()),
            _ if modern && matches!(status, StageStatus::Blocked { .. }) => {
                Some(run.stage_id.as_str())
            }
            _ => None,
        };
        let feedback = feedback.map(str::trim).filter(|text| !text.is_empty());
        store::record_rejection(conn, &run.id, version, feedback, revision_stage)?;
    }
    Ok(status)
}

fn evaluate_gate(
    gate: &ModeGate,
    artifact: &ModeArtifact,
    content: Option<String>,
) -> std::result::Result<(), String> {
    let id = &artifact.id;
    let Some(content) = content else {
        return Err(format!("artifact {id} is missing"));
    };
    match gate {
        ModeGate::Require { .. } => require_headings(artifact, &content),
        ModeGate::Check {
            name: Check::ArtifactEvidence,
            ..
        } => check_evidence(artifact, &content),
        ModeGate::Check {
            name: Check::ArtifactNonempty,
            ..
        }
        | ModeGate::Approve { .. } => {
            if content.trim().is_empty() {
                Err(format!("artifact {id} is empty"))
            } else {
                Ok(())
            }
        }
        _ => unreachable!("unsupported composed gates are rejected before evaluation"),
    }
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

fn require_headings(artifact: &ModeArtifact, content: &str) -> std::result::Result<(), String> {
    let missing = super::super::artifacts::missing_headings(content, &artifact.required_headings);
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

fn check_evidence(artifact: &ModeArtifact, content: &str) -> std::result::Result<(), String> {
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
