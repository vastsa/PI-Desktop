//! Staged mode runs (ADR mode-definitions).
//!
//! host-core is the authority for user-definable modes: it validates and
//! stores the definition snapshot a session uses, derives the tool policy from
//! that snapshot (never from the mode a runtime claims), and owns the run state
//! machine and every gate decision. The runtime only reports turns and stage
//! completions; Electron main only dispatches the turns the Host allows.
//!
//! The claim / revision-CAS / budget / settlement design is ported from PR
//! #2141 by new-Beginner (`goals/*`), generalized from one autonomous goal to
//! staged definitions with gates.

pub(crate) mod artifacts;
mod budget;
mod claim;
mod completion_report;
mod composition_snapshot;
pub(crate) mod deferred;
mod engine;
mod gates;
pub(crate) mod goal_acceptance;
mod handoff;
mod model;
mod policy;
mod repository;
mod return_mode;
mod snapshot;
mod stage_usage;
mod workflow;
mod workflow_store;

pub(crate) use claim::claim_deferred_turn;
pub use claim::claim_turn;
pub(crate) use engine::control_in;

pub use engine::{
    configure_session_mode, control, enter_plan, interrupt_stage, open_run, prepare_session_mode,
    recover, reset_goal_input, resolve, settle_turn, start, start_builtin, start_goal,
    store_session_snapshot, update, verify_gate_command, PreparedMode,
};
pub(crate) use gates::claimed_run_only;
pub use gates::{complete_stage, gate_result, GateExecution, GateExecutions};
pub(crate) use handoff::changed_parent;
pub use handoff::{list_open, run_has_stage_transition, start_explicit};
pub use model::{
    CompleteStageParams, ControlAction, ControlParams, GateResultParams, HandoffParams,
    InterruptStageParams, ModeRun, RunState, SessionParams, StartParams,
};
pub use policy::{
    allows_builtin_agent_tools, authorization, authorize_workflow_tool, ptc_session_snapshot,
    tool_policy, tool_policy_conn, Authorization, ToolPolicy,
};
pub(crate) use return_mode::migrate_ptc_returns;
pub use return_mode::settle_return;
pub(crate) use workflow::defer_interlude;
pub(crate) use workflow::publication::SessionDeletion;
pub use workflow::review_artifact;

/// Mode ids are `^[a-z][a-z0-9-]{0,39}$`, shared with `MODE_ID_RE` in
/// `packages/shared/src/mode-definition.ts`.
pub fn is_mode_id(value: &str) -> bool {
    let mut chars = value.chars();
    value.len() <= 40
        && chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
}

/// Every mode-run failure is `CODE` or `CODE: detail`; the RPC adapter maps
/// the code onto the wire `errorCode`.
pub(crate) fn mode_error(code: &str) -> anyhow::Error {
    anyhow::anyhow!(code.to_string())
}

pub(crate) fn mode_error_detail(code: &str, detail: impl std::fmt::Display) -> anyhow::Error {
    anyhow::anyhow!("{code}: {detail}")
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod snapshot_tests;

#[cfg(test)]
mod edit_tests;

#[cfg(test)]
mod return_mode_tests;

#[cfg(test)]
mod elapsed_tests;

#[cfg(test)]
mod completion_report_tests;

#[cfg(test)]
mod deferred_tests;

#[cfg(test)]
mod goal_tests;
#[cfg(test)]
mod workflow_tests;

#[cfg(test)]
mod stage_usage_tests;
