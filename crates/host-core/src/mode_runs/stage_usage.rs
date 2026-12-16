//! Stage-local counters and entry bindings for newly compiled workflows.

use std::collections::BTreeMap;

use anyhow::Result;
use rusqlite::{Connection, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::composition_snapshot::StageComposition;
use super::model::{tail, ModeRun, WaitReason, MAX_SAFE_INTEGER};
use super::snapshot::{invalid, ModeDefinition};
use super::{workflow, workflow_store};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StageArrival {
    OnPass,
    OnUnmet,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageUsage {
    pub rounds_completed: i64,
    pub tokens_used: i64,
    pub max_turns: Option<i64>,
    pub max_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arrival: Option<StageArrival>,
}

impl StageUsage {
    pub(super) fn budget_exhausted(self) -> bool {
        self.max_turns
            .is_some_and(|limit| self.rounds_completed >= limit)
            || self
                .max_tokens
                .is_some_and(|limit| self.tokens_used >= limit)
    }
}

/// Stored under the run revision CAS. The model turn may settle after its
/// round advanced to another stage. Keep the claim's source stage separately.
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StageAccounting {
    stages: BTreeMap<String, StageUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    claim_stage: Option<String>,
}

impl StageAccounting {
    pub(super) fn usage(&self, stage: &str) -> Option<StageUsage> {
        self.stages.get(stage).copied()
    }

    pub(super) fn claim(&mut self, stage: &str) {
        self.claim_stage = Some(stage.into());
    }

    pub(super) fn release(&mut self) {
        self.claim_stage = None;
    }

    pub(super) fn settle_turn(&mut self, tokens: i64) {
        if let Some(usage) = self
            .claim_stage
            .take()
            .and_then(|stage| self.stages.get_mut(&stage))
        {
            usage.tokens_used = usage
                .tokens_used
                .saturating_add(tokens.max(0))
                .min(MAX_SAFE_INTEGER);
        }
    }

    pub(super) fn settle_round(&mut self, stage: &str) {
        if let Some(usage) = self.stages.get_mut(stage) {
            usage.rounds_completed = usage
                .rounds_completed
                .saturating_add(1)
                .min(MAX_SAFE_INTEGER);
        }
    }

    fn enter(
        &mut self,
        stage: &str,
        composition: &StageComposition,
        arrival: Option<StageArrival>,
    ) {
        let usage = self.stages.entry(stage.into()).or_insert_with(|| {
            let limit = |name| composition.budget.as_ref()?.get(name)?.as_i64();
            StageUsage {
                max_turns: limit("maxTurns"),
                max_tokens: limit("maxTokens"),
                ..StageUsage::default()
            }
        });
        usage.arrival = arrival;
    }
}

fn composition<'a>(definition: &'a ModeDefinition, stage: &str) -> Result<&'a StageComposition> {
    definition
        .stage(stage)
        .and_then(|stage| stage.composition.as_ref())
        .ok_or_else(|| invalid("composed run's stage is missing"))
}

fn bind_objective(
    conn: &Connection,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    objective: &Value,
    initial_request: Option<&str>,
) -> Result<()> {
    run.input = match objective.as_str() {
        Some("fromRequest") => match initial_request {
            Some(request) => request.to_owned(),
            None => workflow_store::request(conn, &run.id)?,
        },
        Some(source) => {
            let (kind, id) = source
                .split_once(':')
                .filter(|(kind, _)| matches!(*kind, "artifact" | "approved"))
                .ok_or_else(|| invalid("invalid objective source"))?;
            workflow::artifact_input(
                conn,
                run,
                definition,
                id,
                kind == "approved",
                initial_request.is_some(),
            )?
        }
        None => objective
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("invalid objective text"))?
            .to_owned(),
    };
    Ok(())
}

pub(super) fn initialize(
    conn: &Connection,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    original_request: &str,
) -> Result<()> {
    if definition.composition.is_none() {
        return Ok(());
    }
    let stage = composition(definition, &run.stage_id)?;
    if stage.output.reply.is_none() {
        return Ok(());
    }
    if let Some(objective) = &stage.objective {
        bind_objective(conn, run, definition, objective, Some(original_request))?;
    }
    let mut accounting = StageAccounting::default();
    accounting.enter(&run.stage_id, stage, None);
    accounting.claim(&run.stage_id);
    run.stage_accounting = Some(accounting);
    Ok(())
}

/// Called after selecting a stage destination and before deciding whether its
/// first claim can start. A self-loop selects an arrival but never rebinds.
pub(super) fn transition(
    conn: &Connection,
    run: &mut ModeRun,
    definition: &ModeDefinition,
    from: &str,
    passed: bool,
) -> Result<()> {
    if run.stage_accounting.is_none() {
        return Ok(());
    }
    let stage = composition(definition, &run.stage_id)?;
    if run.stage_id != from {
        if let Some(objective) = &stage.objective {
            bind_objective(conn, run, definition, objective, None)?;
        }
    }
    if let Some(accounting) = &mut run.stage_accounting {
        let arrival = if passed {
            StageArrival::OnPass
        } else {
            StageArrival::OnUnmet
        };
        accounting.enter(&run.stage_id, stage, Some(arrival));
    }
    Ok(())
}

/// Route an implicit stage verdict without stranding an already ended turn
/// if the destination cannot be bound. Roll back the branch, not the usage.
pub(super) fn settle_without_submission(
    tx: &mut Transaction<'_>,
    run: &mut ModeRun,
    definition: &ModeDefinition,
) -> Result<bool> {
    if run.stage_accounting.is_none() {
        return workflow::settle_without_submission(tx, run, definition);
    }
    let mut savepoint = tx.savepoint()?;
    let mut routed = run.clone();
    match workflow::settle_without_submission(&savepoint, &mut routed, definition) {
        Ok(continue_run) => {
            savepoint.commit()?;
            *run = routed;
            Ok(continue_run)
        }
        Err(error) => {
            savepoint.rollback()?;
            run.set_waiting(WaitReason::Error);
            run.last_error = Some(tail(&error.to_string(), 2_000));
            Ok(false)
        }
    }
}
