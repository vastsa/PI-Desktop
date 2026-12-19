//! Canonical fields specific to the ordered composition rules.

use std::collections::HashSet;

use anyhow::Result;
use serde_json::Value;

use super::super::is_mode_id;
use super::super::snapshot::{check_budget, invalid, ModeBudget, ModeDefinition, ModeStage};
use super::{
    check_keys, unique, Composition, Destination, StageComposition, Storage, Terminal, PROMPT_BYTES,
};

type Fail<'a> = &'a dyn Fn(&str) -> anyhow::Error;

pub(super) fn artifact_source(
    definition: &ModeDefinition,
    source: &str,
    working_allowed: bool,
) -> bool {
    let Some((kind, id)) = source.split_once(':') else {
        return false;
    };
    definition.artifact(id).is_some_and(|artifact| match kind {
        "approved" => artifact.storage == Some(Storage::Snapshot),
        "artifact" => working_allowed && artifact.storage.is_none(),
        _ => false,
    })
}

pub(super) fn check_destination(
    definition: &ModeDefinition,
    destination: &Destination,
    wait_allowed: bool,
    fail: Fail<'_>,
) -> Result<()> {
    match destination {
        Destination::Terminal(Terminal::Wait) if !wait_allowed => {
            Err(fail("next: wait is only allowed on unmet routes"))
        }
        Destination::Stage(target) if definition.stage(&target.stage).is_none() => {
            Err(fail("next: unknown stage"))
        }
        _ => Ok(()),
    }
}

pub(super) fn check_legacy_fields(raw: &Value, fail: Fail<'_>) -> Result<()> {
    if [
        "gateIds",
        "passById",
        "unmetById",
        "unmetWait",
        "objective",
        "budget",
    ]
    .iter()
    .any(|key| raw.get(key).is_some())
        || ["reply", "artifacts"]
            .iter()
            .any(|key| raw["output"].get(key).is_some())
    {
        return Err(fail("composition: ordered fields require rulesVersion 2"));
    }
    Ok(())
}

pub(super) fn check_stage(
    definition: &ModeDefinition,
    root: &Composition,
    stage: &ModeStage,
    composition: &StageComposition,
    raw: &Value,
    fail: Fail<'_>,
) -> Result<()> {
    if stage.looping {
        return Err(fail("loop: not supported by ordered rules"));
    }
    let raw = &raw["composition"];
    if raw["output"].get("artifact").is_some() || composition.output.reply.is_none() {
        return Err(fail("output: ordered rules require artifacts and reply"));
    }
    let outputs = composition
        .output
        .artifacts
        .as_ref()
        .ok_or_else(|| fail("output.artifacts: required"))?;
    if !unique(outputs) || outputs.iter().any(|id| definition.artifact(id).is_none()) {
        return Err(fail("output.artifacts: unknown or duplicate artifact"));
    }

    if let Some(objective) = &composition.objective {
        let valid = if let Some(source) = objective.as_str() {
            source == "fromRequest" || artifact_source(definition, source, true)
        } else {
            objective.as_object().is_some_and(|fields| {
                fields.len() == 1
                    && fields
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.trim().is_empty() && text.len() <= PROMPT_BYTES)
            })
        };
        if !root.objective || !valid {
            return Err(fail("objective: invalid source or missing binding"));
        }
    }
    if let Some(budget) = &composition.budget {
        let path = format!("stages.{}.composition.budget", stage.id);
        if !budget.is_object() {
            return Err(fail("composition.budget: expected a budget object"));
        }
        check_keys(budget, &format!("{path}."), &["maxTurns", "maxTokens"])?;
        let budget: ModeBudget = serde_json::from_value(budget.clone())
            .map_err(|error| invalid(format!("{path}: {error}")))?;
        check_budget(&budget, &path, 1)?;
    }

    if raw.get("unmetWait").is_some() && (!composition.unmet_wait || raw.get("onUnmet").is_some()) {
        return Err(fail(
            "next: unmetWait must be true and cannot be combined with onUnmet",
        ));
    }
    if raw.get("onUnmet").is_some_and(Value::is_null) {
        return Err(fail("next.onUnmet: omit an absent route"));
    }
    let mut declared = HashSet::new();
    if let Some(ids) = &composition.gate_ids {
        if ids.len() != stage.exit.len() {
            return Err(fail("gateIds: expected one entry per gate"));
        }
        for id in ids.iter().flatten() {
            if !is_mode_id(id)
                || matches!(
                    id.as_str(),
                    "all" | "default" | "stage" | "approval" | "start"
                )
                || !declared.insert(id.as_str())
            {
                return Err(fail("gateIds: invalid, reserved, or duplicate gate id"));
            }
        }
    }
    for (map, wait_allowed) in [
        (&composition.pass_by_id, false),
        (&composition.unmet_by_id, true),
    ] {
        for (id, destination) in map.iter().flatten() {
            if !declared.contains(id.as_str()) {
                return Err(fail("next: route names an unknown gate"));
            }
            check_destination(definition, destination, wait_allowed, fail)?;
        }
    }
    Ok(())
}
