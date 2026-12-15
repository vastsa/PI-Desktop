//! Exit gates: `modes.completeStage` evaluates a stage's gates in order,
//! `modes.gateResult` resumes after a `run` gate whose exit code
//! `tools.execute` recorded. Every evaluated gate is persisted.

use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;

use anyhow::Result;

use super::artifacts;
use super::completion_report::{CompletionReport, CompletionStatus};
use super::engine::{apply_finish, pass_transition, run_mode_selected, Transition, GOAL_MODE_ID};
use super::model::{
    tail, CompleteStageParams, GateResultParams, ModeRun, RunState, StageOutcome, StageStatus,
    WaitReason, MAX_TEXT_BYTES,
};
use super::repository::{self, GateRecord, MAX_EVIDENCE_BYTES};
use super::snapshot::{self, GateFailure, ModeArtifact, ModeDefinition, ModeGate};
use super::{mode_error, mode_error_detail};
use crate::db::Database;
use crate::session_goals;

/// Gate exit codes waiting for their `modes.gateResult`. Process-local: a
/// restart releases every claim, so no pending gate survives it.
const MAX_PENDING_EXECUTIONS: usize = 64;

/// One `run` gate command `tools.execute` finished.
#[derive(Debug, Clone)]
pub struct GateExecution {
    pub run_id: String,
    pub gate_index: i64,
    pub exit_code: Option<i64>,
    pub output_tail: String,
    recorded_at: Instant,
}

impl GateExecution {
    pub fn new(run_id: &str, gate_index: i64, exit_code: Option<i64>, output: &str) -> Self {
        Self {
            run_id: run_id.to_string(),
            gate_index,
            exit_code,
            output_tail: tail(output, MAX_EVIDENCE_BYTES),
            recorded_at: Instant::now(),
        }
    }
}

/// `(session_id, tool_call_id)` → recorded execution, consumed once.
#[derive(Debug, Default)]
pub struct GateExecutions {
    entries: HashMap<(String, String), GateExecution>,
}

impl GateExecutions {
    pub fn record(&mut self, session_id: &str, tool_call_id: &str, execution: GateExecution) {
        if self.entries.len() >= MAX_PENDING_EXECUTIONS {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.recorded_at)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                self.entries.remove(&key);
            }
        }
        self.entries.insert(
            (session_id.to_string(), tool_call_id.to_string()),
            execution,
        );
    }

    fn get(&self, session_id: &str, tool_call_id: &str) -> Option<&GateExecution> {
        self.entries
            .get(&(session_id.to_string(), tool_call_id.to_string()))
    }

    fn remove(&mut self, session_id: &str, tool_call_id: &str) {
        self.entries
            .remove(&(session_id.to_string(), tool_call_id.to_string()));
    }
}

struct OwnedRecord {
    gate_index: usize,
    action: &'static str,
    passed: Option<bool>,
    evidence: String,
    tool_call_id: Option<String>,
}

/// Evaluation of one stage visit: the outcome plus the gate rows to persist.
struct Evaluation {
    status: StageStatus,
    records: Vec<OwnedRecord>,
}

/// Count one failure of gate `index` and decide what it means.
fn fail(run: &mut ModeRun, index: usize, on_fail: &GateFailure, message: String) -> StageStatus {
    let key = format!("{}:{index}", run.stage_id);
    let count = run
        .retry_counts
        .get(&key)
        .copied()
        .unwrap_or(0)
        .saturating_add(1);
    run.retry_counts.insert(key, count);
    run.last_error = Some(tail(&message, MAX_EVIDENCE_BYTES));
    if count > on_fail.retries {
        run.set_waiting(WaitReason::Retries);
        return StageStatus::Blocked {
            message: format!("gate {index} failed {count} times: {message}"),
        };
    }
    if let Some(goto) = &on_fail.goto {
        run.enter_stage(goto);
        return StageStatus::Goto {
            next_stage_id: goto.clone(),
            message,
        };
    }
    StageStatus::Failed {
        gate_index: index as i64,
        message,
        retries_left: on_fail.retries + 1 - count,
    }
}

/// Evaluate the current stage's gates from `start`. Stops at the first
/// failure, `run` gate or `ask` gate; all passing leaves the stage.
fn evaluate_from(
    workspace: &Path,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    start: usize,
    mut records: Vec<OwnedRecord>,
) -> Result<Evaluation> {
    let stage = definition
        .stage(&run.stage_id)
        .ok_or_else(|| mode_error_detail("MODE_SNAPSHOT_INVALID", "run stage is missing"))?
        .clone();
    for (index, gate) in stage.exit.iter().enumerate().skip(start) {
        match gate {
            ModeGate::Require { artifact, on_fail } => {
                let declared = definition.artifact(artifact);
                let relative = run.artifact_paths.get(artifact).cloned();
                let outcome = match (declared, relative) {
                    (Some(declared), Some(relative)) => artifacts::check_required(
                        workspace,
                        artifact,
                        &relative,
                        &declared.required_headings,
                    )?,
                    _ => Err(format!("artifact `{artifact}` is not declared")),
                };
                let passed = outcome.is_ok();
                records.push(OwnedRecord {
                    gate_index: index,
                    action: "require",
                    passed: Some(passed),
                    evidence: outcome.clone().err().unwrap_or_else(|| "present".into()),
                    tool_call_id: None,
                });
                if let Err(message) = outcome {
                    let status = fail(run, index, on_fail, message);
                    return Ok(Evaluation { status, records });
                }
            }
            ModeGate::Run {
                command,
                timeout_minutes,
                ..
            } => {
                run.pending_gate = Some(index as i64);
                return Ok(Evaluation {
                    status: StageStatus::Run {
                        gate_index: index as i64,
                        command: command.clone(),
                        timeout_minutes: *timeout_minutes,
                    },
                    records,
                });
            }
            ModeGate::Ask => {
                run.set_waiting(WaitReason::Approval);
                records.push(OwnedRecord {
                    gate_index: index,
                    action: "ask",
                    passed: None,
                    evidence: "awaiting approval".into(),
                    tool_call_id: None,
                });
                return Ok(Evaluation {
                    status: StageStatus::AwaitingApproval,
                    records,
                });
            }
            ModeGate::Approve { .. } | ModeGate::Check { .. } => {
                return Err(snapshot::invalid("composed gates require a v2 stage"));
            }
        }
    }
    let status = match pass_transition(run, definition) {
        Transition::Advanced(next_stage_id) => StageStatus::Advanced { next_stage_id },
        Transition::Finished => StageStatus::Finished,
    };
    Ok(Evaluation { status, records })
}

fn persist(
    db: &Database,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    stage_id: &str,
    records: &[OwnedRecord],
) -> Result<()> {
    let tx = db.conn().unchecked_transaction()?;
    for record in records {
        repository::record_gate(
            &tx,
            &run.id,
            GateRecord {
                stage_id,
                gate_index: record.gate_index,
                action: record.action,
                passed: record.passed,
                evidence: Some(&record.evidence),
                tool_call_id: record.tool_call_id.as_deref(),
            },
        )?;
    }
    repository::save(&tx, run)?;
    apply_finish(&tx, run, definition)?;
    crate::session_goals::sync_goal_run_settlement(&tx, run)?;
    tx.commit()?;
    Ok(())
}

/// The ownership and claim half of [`claimed_run`]. Shared with the goal
/// checkpoint so both callers enforce exactly the same rule.
pub(crate) fn claimed_run_only(
    db: &Database,
    session_id: &str,
    run_id: &str,
    turn_id: &str,
) -> Result<ModeRun> {
    let run = repository::owned(db.conn(), session_id, run_id)?;
    if run.state != RunState::Running || !run.claimed_by(turn_id) {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    Ok(run)
}

fn claimed_run(
    db: &Database,
    session_id: &str,
    run_id: &str,
    turn_id: &str,
) -> Result<(ModeRun, ModeDefinition)> {
    let run = claimed_run_only(db, session_id, run_id, turn_id)?;
    if repository::session_mode_row(db.conn(), session_id)?.is_none() {
        return Err(mode_error("MODE_SESSION_NOT_FOUND"));
    }
    let definition = snapshot::require(db.conn(), &run.snapshot_hash)?.definition;
    if definition.id != run.mode_id || definition.stage(&run.stage_id).is_none() {
        return Err(mode_error_detail(
            "MODE_SNAPSHOT_INVALID",
            "run stage is missing or mismatched",
        ));
    }
    if definition.composition.is_some()
        && (run.advanced_in_turn
            || run.workflow_decision.is_some()
            || (!run.has_continuation_claim() && !run_mode_selected(db.conn(), &run, true)?))
    {
        return Err(mode_error("MODE_CLAIM_MISMATCH"));
    }
    Ok((run, definition))
}

/// Headings a goal artifact carries: the criteria and the evidence for them.
const GOAL_ARTIFACT_HEADINGS: [&str; 2] = ["acceptance criteria", "evidence"];

/// The Goal artifact a run writes: the declared artifact whose required
/// headings are the criteria and evidence sections. Any other mode has none, so
/// a custom staged mode is never audited.
fn goal_artifact<'a>(
    definition: &'a ModeDefinition,
    run: &'a ModeRun,
) -> Option<(&'a ModeArtifact, &'a str)> {
    if definition.id != GOAL_MODE_ID {
        return None;
    }
    let artifact = definition.artifacts.iter().find(|artifact| {
        GOAL_ARTIFACT_HEADINGS.iter().all(|hint| {
            artifact
                .required_headings
                .iter()
                .any(|heading| heading.trim().eq_ignore_ascii_case(hint))
        })
    })?;
    let relative = run.artifact_paths.get(&artifact.id)?;
    Some((artifact, relative.as_str()))
}

/// The exit gate that requires the goal artifact, so the audit row sits next to
/// the check it belongs to.
fn goal_gate_index(definition: &ModeDefinition, run: &ModeRun, artifact_id: &str) -> usize {
    let exit = definition
        .stage(&run.stage_id)
        .map(|stage| stage.exit.as_slice())
        .unwrap_or_default();
    exit.iter()
        .position(
            |gate| matches!(gate, ModeGate::Require { artifact, .. } if artifact == artifact_id),
        )
        .unwrap_or(exit.len())
}

/// Structural audit of what the completion claims (issue #1995).
///
/// `None` when this is not a Goal run, or when the artifact is missing or
/// lacking a required heading: those stay the `require` gate's business, with
/// its own retry accounting and message. Otherwise the audit is a *shape*
/// check — one evidence line per acceptance criterion — and never proof that a
/// criterion holds.
fn audit_goal(
    workspace: &Path,
    run: &ModeRun,
    definition: &ModeDefinition,
) -> Result<Option<(session_goals::GoalAudit, usize)>> {
    let Some((artifact, relative)) = goal_artifact(definition, run) else {
        return Ok(None);
    };
    if artifacts::check_required(
        workspace,
        &artifact.id,
        relative,
        &artifact.required_headings,
    )?
    .is_err()
    {
        return Ok(None);
    }
    let Some(markdown) = artifacts::read(workspace, relative)? else {
        return Ok(None);
    };
    Ok(Some((
        session_goals::audit_goal_artifact(&markdown),
        goal_gate_index(definition, run, &artifact.id),
    )))
}

/// Persist one `mode_gate_results` row for an audit that refused a completion.
/// The run itself is untouched, so it stays open for a completion with better
/// evidence.
fn record_refused_audit(
    db: &Database,
    run: &ModeRun,
    stage_id: &str,
    gate_index: usize,
    audit: &session_goals::GoalAudit,
) -> Result<()> {
    let tx = db.conn().unchecked_transaction()?;
    repository::record_gate(
        &tx,
        &run.id,
        GateRecord {
            stage_id,
            gate_index,
            action: "require",
            passed: Some(false),
            evidence: Some(&audit.gate_evidence()),
            tool_call_id: None,
        },
    )?;
    tx.commit()?;
    Ok(())
}

/// `modes.completeStage`: write the declared artifacts, then evaluate the
/// stage's exit gates from the first one.
pub fn complete_stage(
    db: &Database,
    workspace: &Path,
    mut params: CompleteStageParams,
) -> Result<StageOutcome> {
    if params.summary.len() > MAX_TEXT_BYTES {
        return Err(mode_error_detail(
            "MODE_INVALID_ARGUMENT",
            "summary is too long",
        ));
    }
    let report = params
        .report
        .take()
        .map(CompletionReport::parse)
        .transpose()?;
    let (mut run, definition) =
        claimed_run(db, &params.session_id, &params.run_id, &params.turn_id)?;
    let composed = definition.composition.is_some();
    // Only legacy Goal claims carry the session Goal's acceptance revision.
    if !composed && run.mode_id == GOAL_MODE_ID {
        let actual = session_goals::read_goal(db, &params.session_id)?;
        if actual.as_ref().map(|goal| goal.acceptance_revision) != params.goal_acceptance_revision {
            return Err(mode_error("MODE_GOAL_CONTRACT_CHANGED"));
        }
    }
    // Composed stages and completion reports require the exact claim input.
    // Legacy calls without a report may omit it, but cannot send a stale one.
    if ((report.is_some() || composed) && params.input.is_none())
        || params
            .input
            .as_ref()
            .is_some_and(|input| *input != run.input)
    {
        return Err(mode_error("MODE_INPUT_CHANGED"));
    }
    if composed {
        return super::workflow::complete(db, workspace, run, &definition, params, report);
    }
    if let Some(artifacts) = &params.artifacts {
        artifacts::write_declared(workspace, &run.artifact_paths, artifacts)?;
    }
    run.pending_gate = None;
    let blocked_reason = report
        .as_ref()
        .filter(|report| report.status == CompletionStatus::Blocked)
        .and_then(|report| report.blocker_reason.clone());
    if let Some(report) = report {
        run.completion_report = Some(report);
    }
    if let Some(message) = blocked_reason {
        run.set_waiting(WaitReason::Blocked);
        run.last_error = Some(message.clone());
        run.advanced_in_turn = false;
        let stage_id = run.stage_id.clone();
        persist(db, &mut run, &definition, &stage_id, &[])?;
        return Ok(StageOutcome {
            status: StageStatus::Blocked { message },
            run,
        });
    }
    let stage_id = run.stage_id.clone();
    // A Goal completion must report one evidence line per criterion. The audit
    // is structural: a `reported` verdict is still a model report, and every
    // configured gate still runs on it.
    let mut audit_records = Vec::new();
    if let Some((audit, gate_index)) = audit_goal(workspace, &run, &definition)? {
        if audit.is_insufficient() {
            record_refused_audit(db, &run, &stage_id, gate_index, &audit)?;
            return Err(mode_error_detail(
                "MODE_EVIDENCE_INSUFFICIENT",
                &audit.reason,
            ));
        }
        audit_records.push(OwnedRecord {
            gate_index,
            action: "require",
            passed: Some(true),
            evidence: audit.gate_evidence(),
            tool_call_id: None,
        });
    }
    let evaluation = evaluate_from(workspace, &mut run, &definition, 0, audit_records)?;
    persist(db, &mut run, &definition, &stage_id, &evaluation.records)?;
    Ok(StageOutcome {
        status: evaluation.status,
        run,
    })
}

/// `modes.gateResult`: consume the exit code of the pending `run` gate and
/// continue with the next gate, or apply the gate's failure handling.
pub fn gate_result(
    db: &Database,
    executions: &mut GateExecutions,
    workspace: &Path,
    params: GateResultParams,
) -> Result<StageOutcome> {
    let (mut run, definition) =
        claimed_run(db, &params.session_id, &params.run_id, &params.turn_id)?;
    if run.pending_gate != Some(params.gate_index) {
        return Err(mode_error("MODE_GATE_MISMATCH"));
    }
    let execution = executions
        .get(&params.session_id, &params.tool_call_id)
        .cloned()
        .ok_or_else(|| mode_error("MODE_GATE_RESULT_MISSING"))?;
    if execution.run_id != run.id || execution.gate_index != params.gate_index {
        return Err(mode_error("MODE_GATE_MISMATCH"));
    }
    let index = usize::try_from(params.gate_index).map_err(|_| mode_error("MODE_GATE_MISMATCH"))?;
    let stage_id = run.stage_id.clone();
    let (command, on_fail) = match definition
        .stage(&stage_id)
        .and_then(|stage| stage.exit.get(index))
    {
        Some(ModeGate::Run {
            command, on_fail, ..
        }) => (command.clone(), on_fail.clone()),
        _ => return Err(mode_error("MODE_GATE_MISMATCH")),
    };
    run.pending_gate = None;
    let passed = execution.exit_code == Some(0);
    let records = vec![OwnedRecord {
        gate_index: index,
        action: "run",
        passed: Some(passed),
        evidence: execution.output_tail.clone(),
        tool_call_id: Some(params.tool_call_id.clone()),
    }];
    let evaluation = if passed {
        evaluate_from(workspace, &mut run, &definition, index + 1, records)?
    } else {
        let code = execution
            .exit_code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "none (the command did not exit normally)".into());
        let message = format!(
            "`{command}` exited with code {code}\n{}",
            execution.output_tail
        );
        Evaluation {
            status: fail(&mut run, index, &on_fail, message),
            records,
        }
    };
    persist(db, &mut run, &definition, &stage_id, &evaluation.records)?;
    executions.remove(&params.session_id, &params.tool_call_id);
    Ok(StageOutcome {
        status: evaluation.status,
        run,
    })
}
