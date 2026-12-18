//! Run state, RPC parameters and wire shapes (`packages/shared/src/types/mode-runs.ts`).

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::stage_usage::{StageAccounting, StageUsage};
use crate::db::ms_to_ts;

pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
/// Settled turn ids kept for idempotent settlement.
pub const SETTLED_TURNS_KEPT: usize = 32;
/// Upper bound for caller text stored on a run (input, summary, error).
pub const MAX_TEXT_BYTES: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunState {
    Running,
    Waiting,
    Paused,
    BudgetExhausted,
    Finished,
    Stopped,
}

impl RunState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Paused => "paused",
            Self::BudgetExhausted => "budget_exhausted",
            Self::Finished => "finished",
            Self::Stopped => "stopped",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "running" => Self::Running,
            "waiting" => Self::Waiting,
            "paused" => Self::Paused,
            "budget_exhausted" => Self::BudgetExhausted,
            "finished" => Self::Finished,
            "stopped" => Self::Stopped,
            _ => return None,
        })
    }

    pub fn is_open(self) -> bool {
        matches!(
            self,
            Self::Running | Self::Waiting | Self::Paused | Self::BudgetExhausted
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitReason {
    Approval,
    Retries,
    TurnEnd,
    Error,
    Blocked,
}

impl WaitReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Approval => "approval",
            Self::Retries => "retries",
            Self::TurnEnd => "turn_end",
            Self::Error => "error",
            Self::Blocked => "blocked",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "approval" => Self::Approval,
            "retries" => Self::Retries,
            "turn_end" => Self::TurnEnd,
            "error" => Self::Error,
            "blocked" => Self::Blocked,
            _ => return None,
        })
    }
}

/// Who started the turn holding the claim. Custom Host-started modes are capped
/// at `accept-edits`; builtin Goal keeps the selected session permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    User,
    Approval,
    Host,
}

impl Origin {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Approval => "approval",
            Self::Host => "host",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "user" => Self::User,
            "approval" => Self::Approval,
            "host" => Self::Host,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ModeRun {
    pub workflow_decision: Option<super::workflow_store::Decision>,
    pub composition: Option<Value>,
    pub details: Option<Value>,
    pub id: String,
    pub(super) parent_run_id: Option<String>,
    pub(super) nested_kind: Option<NestedKind>,
    pub(super) independent_input: bool,
    pub session_id: String,
    pub mode_id: String,
    pub snapshot_hash: String,
    pub input: String,
    pub stage_id: String,
    pub state: RunState,
    pub wait_reason: Option<WaitReason>,
    pub last_error: Option<String>,
    pub revision: i64,
    pub active_turn_id: Option<String>,
    pub active_origin: Option<Origin>,
    pub stage_entered: bool,
    pub advanced_in_turn: bool,
    pub pending_gate: Option<i64>,
    pub retry_counts: BTreeMap<String, i64>,
    /// Existing workflows keep the accounting policy they started with.
    pub logical_rounds: bool,
    pub rounds_completed: i64,
    pub tokens_used: i64,
    pub max_turns: Option<i64>,
    pub max_tokens: Option<i64>,
    pub(super) stage_accounting: Option<StageAccounting>,
    pub artifact_paths: BTreeMap<String, String>,
    pub settled_turns: Vec<String>,
    /// Model evidence only; never an independent Host gate verdict.
    pub completion_report: Option<super::completion_report::CompletionReport>,
    /// Checkpointed running time, bounded to a JavaScript-safe integer.
    pub elapsed_ms: i64,
    /// Epoch ms at the latest running checkpoint; absent while frozen.
    pub active_since_ms: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub finished_at: Option<i64>,
}

impl ModeRun {
    /// `ModeRun` wire shape; optional fields are omitted when absent.
    pub fn wire(&self) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), json!(self.id));
        if let Some(parent) = &self.parent_run_id {
            out.insert("parentRunId".into(), json!(parent));
        }
        if let Some(kind) = self.nested_kind {
            out.insert(
                "nestedKind".into(),
                json!(if kind == NestedKind::Legacy {
                    "staged"
                } else {
                    kind.as_str()
                }),
            );
        }
        out.insert("sessionId".into(), json!(self.session_id));
        out.insert("modeId".into(), json!(self.mode_id));
        out.insert("snapshotHash".into(), json!(self.snapshot_hash));
        out.insert("input".into(), json!(self.input));
        out.insert("stageId".into(), json!(self.stage_id));
        out.insert("state".into(), json!(self.state.as_str()));
        if let Some(reason) = self.wait_reason {
            out.insert("waitReason".into(), json!(reason.as_str()));
        }
        if let Some(decision) = &self.workflow_decision {
            out.insert("workflowDecision".into(), json!(decision));
        }
        if let Some(details) = &self.details {
            out.insert("details".into(), details.clone());
        }
        if let Some(composition) = &self.composition {
            out.insert("composition".into(), composition.clone());
        }
        if let Some(error) = &self.last_error {
            out.insert("lastError".into(), json!(error));
        }
        out.insert("revision".into(), json!(self.revision));
        if let Some(turn) = &self.active_turn_id {
            out.insert("activeTurnId".into(), json!(turn));
        }
        if let Some(origin) = self.active_origin {
            out.insert("activeOrigin".into(), json!(origin.as_str()));
        }
        out.insert("roundsCompleted".into(), json!(self.rounds_completed));
        if self.logical_rounds {
            let working = self.state == RunState::Running
                && self.active_turn_id.is_some()
                && !self.advanced_in_turn;
            let waiting = self.state == RunState::Waiting
                && !matches!(
                    self.workflow_decision,
                    Some(super::workflow_store::Decision::Start { .. })
                );
            out.insert(
                "currentRound".into(),
                json!((working || waiting).then(|| self.rounds_completed.saturating_add(1))),
            );
        }
        out.insert("tokensUsed".into(), json!(self.tokens_used));
        if let Some(usage) = self.stage_usage() {
            out.insert("stageUsage".into(), json!(usage));
        }
        out.insert("elapsedMs".into(), json!(self.elapsed_ms));
        if let Some(since) = self.active_since_ms {
            out.insert("activeSinceMs".into(), json!(since));
        }
        out.insert("maxTurns".into(), json!(self.max_turns));
        out.insert("maxTokens".into(), json!(self.max_tokens));
        out.insert("artifactPaths".into(), json!(self.artifact_paths));
        if let Some(report) = &self.completion_report {
            out.insert("completionReport".into(), json!(report));
        }
        out.insert("createdAt".into(), json!(ms_to_ts(self.created_at)));
        out.insert("updatedAt".into(), json!(ms_to_ts(self.updated_at)));
        if let Some(finished) = self.finished_at {
            out.insert("finishedAt".into(), json!(ms_to_ts(finished)));
        }
        Value::Object(out)
    }

    pub(super) fn settle_workflow_round(&mut self) {
        if self.logical_rounds {
            self.rounds_completed = self
                .rounds_completed
                .saturating_add(1)
                .min(MAX_SAFE_INTEGER);
            if let Some(accounting) = &mut self.stage_accounting {
                accounting.settle_round(&self.stage_id);
            }
        }
    }

    pub(super) fn stage_usage(&self) -> Option<StageUsage> {
        self.stage_accounting.as_ref()?.usage(&self.stage_id)
    }

    pub fn budget_exhausted(&self) -> bool {
        self.max_turns
            .is_some_and(|limit| self.rounds_completed >= limit)
            || self
                .max_tokens
                .is_some_and(|limit| self.tokens_used >= limit)
            || self.stage_usage().is_some_and(StageUsage::budget_exhausted)
    }

    pub fn claimed_by(&self, turn_id: &str) -> bool {
        self.active_turn_id.as_deref() == Some(turn_id)
    }

    pub fn clear_claim(&mut self) {
        self.active_turn_id = None;
        self.active_origin = None;
        self.pending_gate = None;
    }

    pub fn set_waiting(&mut self, reason: WaitReason) {
        self.state = RunState::Waiting;
        self.wait_reason = Some(reason);
    }

    pub fn set_state(&mut self, state: RunState) {
        self.state = state;
        self.wait_reason = None;
    }

    /// Move to `stage`; the next claim reports `enteredStage` and the turn
    /// that moved it may continue.
    pub fn enter_stage(&mut self, stage: &str) {
        self.stage_id = stage.to_string();
        self.stage_entered = true;
        self.advanced_in_turn = true;
        self.pending_gate = None;
    }

    pub fn clear_retries(&mut self, stage: &str) {
        let prefix = format!("{stage}:");
        self.retry_counts.retain(|key, _| !key.starts_with(&prefix));
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionParams {
    pub session_id: String,
    #[serde(default)]
    pub include_ptc_snapshot: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartParams {
    pub session_id: String,
    pub input: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NestedKind {
    Staged,
    Single,
    #[serde(skip)]
    Legacy,
}

impl NestedKind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Staged => "staged",
            Self::Single => "single",
            Self::Legacy => "legacy",
        }
    }

    pub(super) fn parse(value: &str) -> Option<Self> {
        [Self::Staged, Self::Single, Self::Legacy]
            .into_iter()
            .find(|kind| kind.as_str() == value)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffParams {
    pub parent_run_id: String,
    pub expected_revision: i64,
    pub kind: NestedKind,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimParams {
    pub session_id: String,
    pub run_id: String,
    pub expected_revision: i64,
    pub turn_id: String,
    pub origin: Origin,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteStageParams {
    pub session_id: String,
    pub run_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub artifacts: Option<BTreeMap<String, String>>,
    /// The run input the calling turn was claimed with. A mismatch means the
    /// user edited the objective during the turn (`MODE_INPUT_CHANGED`).
    #[serde(default)]
    pub input: Option<String>,
    #[serde(default)]
    pub goal_acceptance_revision: Option<i64>,
    /// Kept raw until independent Host validation, including explicit null.
    #[serde(
        default,
        deserialize_with = "super::completion_report::deserialize_report"
    )]
    pub report: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateResultParams {
    pub session_id: String,
    pub run_id: String,
    pub turn_id: String,
    pub gate_index: i64,
    pub tool_call_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResolveAction {
    Approve,
    Reject,
    Start,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveParams {
    pub session_id: String,
    pub run_id: String,
    pub expected_revision: i64,
    pub action: ResolveAction,
    pub artifact_revision: Option<i64>,
    pub feedback: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnOutcome {
    Completed,
    Error,
    Aborted,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettleParams {
    pub session_id: String,
    pub run_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub tokens: i64,
    pub outcome: TurnOutcome,
    #[serde(default)]
    pub error: Option<String>,
    pub handoff: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ControlAction {
    Pause,
    #[serde(rename = "pauseAfterTurn")]
    PauseAfterTurn,
    Interrupt,
    Resume,
    /// End the run and interrupt its active turn.
    Stop,
    /// Retire the active run for new input without resetting the selected mode.
    Replace,
    /// End the run without interrupting its active turn, which finishes as
    /// an ordinary turn of the mode the session returns to.
    Remove,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlParams {
    pub session_id: String,
    pub run_id: String,
    pub expected_revision: i64,
    pub action: ControlAction,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InterruptStageParams {
    pub session_id: String,
    pub run_id: String,
    pub stage_id: String,
    pub expected_revision: i64,
    pub turn_id: Option<String>,
}

/// `modes.update`: the user edits an open run. The input (the objective) and
/// the budget apply from the next claim; the turn holding the claim keeps the
/// input it started with and cannot complete the stage for the new one.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateParams {
    pub session_id: String,
    pub run_id: String,
    pub expected_revision: i64,
    #[serde(default)]
    pub input: Option<String>,
    #[serde(default)]
    pub budget: Option<super::budget::RunBudget>,
    #[serde(default)]
    pub acceptance: Option<String>,
}

/// `ModeClaimResult`. `changed` is Host-internal: a committed state change
/// that must be announced with `modes.changed`.
#[derive(Debug, Clone)]
pub struct ClaimResult {
    pub claimed: bool,
    pub run: ModeRun,
    pub entered_stage: bool,
    pub definition: Option<Value>,
    pub workflow_inputs: Option<Value>,
    pub changed: bool,
    pub goal_acceptance: Option<String>,
    pub goal_acceptance_revision: Option<i64>,
}

impl ClaimResult {
    pub fn wire(&self) -> Value {
        let mut out = json!({
            "claimed": self.claimed,
            "run": self.run.wire(),
            "enteredStage": self.entered_stage,
        });
        if let Some(definition) = &self.definition {
            out["definition"] = definition.clone();
        }
        if let Some(criteria) = &self.goal_acceptance {
            out["goalAcceptance"] = json!(criteria);
        }
        if let Some(revision) = self.goal_acceptance_revision {
            out["goalAcceptanceRevision"] = json!(revision);
        }
        if let Some(inputs) = &self.workflow_inputs {
            out["workflowInputs"] = inputs.clone();
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum StageStatus {
    Failed {
        gate_index: i64,
        message: String,
        retries_left: i64,
    },
    Run {
        gate_index: i64,
        command: String,
        timeout_minutes: i64,
    },
    AwaitingApproval,
    Advanced {
        next_stage_id: String,
    },
    Goto {
        next_stage_id: String,
        message: String,
    },
    Blocked {
        message: String,
    },
    Finished,
    FinishedUnmet {
        message: String,
    },
    AwaitingStartUnmet {
        message: String,
    },
}

/// `ModeStageOutcome`.
#[derive(Debug, Clone)]
pub struct StageOutcome {
    pub status: StageStatus,
    pub run: ModeRun,
}

impl StageOutcome {
    pub fn wire(&self) -> Value {
        let mut out = match &self.status {
            StageStatus::Failed {
                gate_index,
                message,
                retries_left,
            } => json!({
                "status": "failed",
                "gateIndex": gate_index,
                "message": message,
                "retriesLeft": retries_left,
            }),
            StageStatus::Run {
                gate_index,
                command,
                timeout_minutes,
            } => json!({
                "status": "run",
                "gateIndex": gate_index,
                "command": command,
                "timeoutMinutes": timeout_minutes,
            }),
            StageStatus::AwaitingApproval => json!({ "status": "awaiting_approval" }),
            StageStatus::Advanced { next_stage_id } => {
                json!({ "status": "advanced", "nextStageId": next_stage_id })
            }
            StageStatus::Goto {
                next_stage_id,
                message,
            } => json!({ "status": "goto", "nextStageId": next_stage_id, "message": message }),
            StageStatus::Blocked { message } => json!({ "status": "blocked", "message": message }),
            StageStatus::Finished => json!({ "status": "finished" }),
            StageStatus::FinishedUnmet { message } => {
                json!({ "status": "finished", "unmetReason": message })
            }
            StageStatus::AwaitingStartUnmet { message } => {
                json!({ "status": "awaiting_approval", "unmetReason": message })
            }
        };
        out["run"] = self.run.wire();
        out
    }
}

/// `{ run, continue }` for settle / resolve / control.
#[derive(Debug, Clone)]
pub struct ContinueResult {
    pub run: ModeRun,
    pub resumed_parent: Option<ModeRun>,
    pub interrupt_turn_id: Option<String>,
    pub continue_run: bool,
    pub changed: bool,
}

impl ContinueResult {
    pub fn wire(&self) -> Value {
        let mut result = json!({ "run": self.run.wire(), "continue": self.continue_run });
        if let Some(parent) = &self.resumed_parent {
            result["resumedParent"] = parent.wire();
        }
        let continuation = self.resumed_parent.as_ref().unwrap_or(&self.run);
        if self.continue_run && continuation.composition.is_some() && continuation.stage_entered {
            result["stageTransition"] = json!(true);
        }
        if let Some(turn) = &self.interrupt_turn_id {
            result["interruptTurnId"] = json!(turn);
        }
        result
    }
}

/// Keep the last `max` bytes of `text` on a character boundary.
pub fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}
