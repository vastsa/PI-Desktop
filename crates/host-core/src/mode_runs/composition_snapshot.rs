//! Versioned workflow snapshot contracts. The parser is not an authorization source.

use std::collections::{BTreeMap, HashSet, VecDeque};

use anyhow::Result;
use serde::Deserialize;
use serde_json::Value;

use super::snapshot::{invalid, ModeArtifact, ModeDefinition, ModeGate, ModePermission, ModeStage};

#[path = "composition_graph.rs"]
mod composition_graph;
#[path = "composition_rules.rs"]
mod composition_rules;

pub(super) const VERSION: i64 = 2;
pub(super) const ORDERED_RULES_VERSION: i64 = 2;
const RUN: &str = "{{run.id}}";
const REVISION: &str = "{{artifact.revision}}";
const PROMPT_BYTES: usize = 16 * 1024;
const LIST_LIMIT: usize = 32;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Composition {
    pub entry: String,
    #[serde(default, deserialize_with = "present")]
    pub rules_version: Option<i64>,
    pub objective: bool,
    pub ui: CompositionUi,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompositionUi {
    #[serde(rename = "icon")]
    pub _icon: Icon,
    pub overlays: Vec<Overlay>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Icon {
    Terminal,
    Clipboard,
    Target,
    Search,
    Workflow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Overlay {
    Goal,
    Todo,
    Background,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Guidance {
    Builtin(BuiltinGuidance),
    Custom(GuidanceText),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GuidanceText {
    text: String,
    #[serde(default)]
    when: GuidanceCondition,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
enum GuidanceCondition {
    #[default]
    #[serde(skip)]
    Unconditional,
    FirstTurn,
    FirstStageTurn,
    HasHistory,
    LastTurn,
    LastStageTurn,
    AfterOnPass,
    AfterOnUnmet,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BuiltinGuidance {
    Plan,
    Review,
    CompletionAudit,
    BlockerAudit,
    BudgetInPrompt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Storage {
    Snapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum Check {
    #[serde(rename = "artifact:nonempty")]
    ArtifactNonempty,
    #[serde(rename = "artifact:evidence")]
    ArtifactEvidence,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageComposition {
    pub inputs: Vec<String>,
    pub output: Output,
    pub guidance: Vec<Guidance>,
    #[serde(rename = "roundReplyFallback")]
    pub _round_reply_fallback: bool,
    pub on_pass: Destination,
    pub on_unmet: Option<Destination>,
    #[serde(default, deserialize_with = "present")]
    pub gate_ids: Option<Vec<Option<String>>>,
    #[serde(default, deserialize_with = "present")]
    pub pass_by_id: Option<BTreeMap<String, Destination>>,
    #[serde(default, deserialize_with = "present")]
    pub unmet_by_id: Option<BTreeMap<String, Destination>>,
    #[serde(default)]
    pub unmet_wait: bool,
    #[serde(default, deserialize_with = "present")]
    pub objective: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    pub budget: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    pub on_interrupt: Option<StageInterruptAction>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StageInterruptAction {
    Pause,
    Stop,
}

fn present<'de, D, T>(deserializer: D) -> std::result::Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

impl StageComposition {
    pub(crate) fn gate_destination(&self, index: usize, passed: bool) -> Option<&Destination> {
        let id = self.gate_ids.as_ref()?.get(index)?.as_ref()?;
        if passed {
            self.pass_by_id.as_ref()
        } else {
            self.unmet_by_id.as_ref()
        }?
        .get(id)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Output {
    pub artifact: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub artifacts: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub reply: Option<bool>,
    pub history: bool,
}

impl Output {
    fn produces(&self, id: &str) -> bool {
        self.artifact.as_deref() == Some(id)
            || self
                .artifacts
                .as_ref()
                .is_some_and(|ids| ids.iter().any(|output| output == id))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Destination {
    Terminal(Terminal),
    Stage(StageDestination),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Terminal {
    Finish,
    Wait,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageDestination {
    pub stage: String,
    pub approval: StartApproval,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StartApproval {
    None,
    Manual,
}

impl Destination {
    fn target(&self) -> Option<&StageDestination> {
        match self {
            Self::Stage(target) => Some(target),
            Self::Terminal(_) => None,
        }
    }
}

/// A composed workflow is multi-stage when a branch targets a declared stage,
/// even when that target is the current stage.
pub(super) fn has_stage_transition(definition: &ModeDefinition) -> bool {
    if definition
        .composition
        .as_ref()
        .and_then(|root| root.rules_version)
        == Some(ORDERED_RULES_VERSION)
    {
        return composition_graph::has_stage_transition(definition);
    }
    definition.stages.iter().any(|stage| {
        stage.composition.as_ref().is_some_and(|composition| {
            std::iter::once(&composition.on_pass)
                .chain(composition.on_unmet.as_ref())
                .filter_map(Destination::target)
                .any(|target| definition.stage(&target.stage).is_some())
        })
    })
}

fn unique<T: Eq + std::hash::Hash>(items: &[T]) -> bool {
    items.iter().collect::<HashSet<_>>().len() == items.len()
}

pub(super) fn ordered_stage_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 40
        && bytes.next().is_some_and(|first| first.is_ascii_lowercase())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn portable_segment(segment: &str) -> bool {
    if segment.is_empty()
        || segment.ends_with('.')
        || !segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return false;
    }
    let basename = segment
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    !matches!(basename.as_str(), "con" | "prn" | "aux" | "nul")
        && !(basename.len() == 4
            && (basename.starts_with("com") || basename.starts_with("lpt"))
            && basename.as_bytes()[3].is_ascii_digit())
}

fn paths_overlap(left: &str, right: &str) -> bool {
    // Matching prefixes include an artifact file that would also need to be
    // a directory for another artifact. Compare case-insensitively on every OS.
    let uuid = |segment: &str| {
        segment.len() == 36
            && segment.bytes().enumerate().all(|(index, byte)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
    };
    let revision = |pattern: &str, fixed: &str| {
        pattern
            .strip_prefix(REVISION)
            .and_then(|suffix| fixed.strip_suffix(suffix))
            .is_some_and(|number| {
                !number.is_empty()
                    && !number.starts_with('0')
                    && number.bytes().all(|byte| byte.is_ascii_digit())
            })
    };
    left.to_ascii_lowercase()
        .split('/')
        .zip(right.to_ascii_lowercase().split('/'))
        .all(|(a, b)| {
            a == b
                || revision(a, b)
                || revision(b, a)
                || (a == RUN && uuid(b))
                || (b == RUN && uuid(a))
        })
}

fn valid_versioned_path(artifact: &ModeArtifact) -> bool {
    let path = artifact.path.as_str();
    let is_snapshot = artifact.storage == Some(Storage::Snapshot);
    let revision_segment = |segment: &str| {
        segment.strip_prefix(REVISION).is_some_and(|tail| {
            tail.is_empty()
                || tail.strip_prefix('.').is_some_and(|suffix| {
                    !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
                })
        })
    };
    // Validate both the stored template and its worst-case expansion (a UUID and an i64).
    let expanded = path
        .replace(RUN, "00000000-0000-0000-0000-000000000000")
        .replace(REVISION, "9223372036854775807");
    path.matches(RUN).count() == 1
        && path.matches(REVISION).count() == usize::from(is_snapshot)
        && expanded.len() <= 300
        && !path.ends_with(RUN)
        && path.split('/').any(|segment| segment == RUN)
        && path
            .split('/')
            .filter(|segment| revision_segment(segment))
            .count()
            == usize::from(is_snapshot)
        && expanded.split('/').all(portable_segment)
        && (!is_snapshot || artifact.template.is_none())
}

fn stages_from<'a>(
    definition: &'a ModeDefinition,
    entry: &'a str,
    approval: Option<&str>,
) -> HashSet<&'a str> {
    let mut visited = HashSet::new();
    let mut unapproved = HashSet::new();
    let mut queue = VecDeque::from([(entry, false)]);
    while let Some((id, approved)) = queue.pop_front() {
        if !visited.insert((id, approved)) {
            continue;
        }
        if !approved {
            unapproved.insert(id);
        }
        let Some(stage) = definition.stage(id) else {
            continue;
        };
        let Some(composition) = &stage.composition else {
            continue;
        };
        let retained = approved && composition.output.artifact.as_deref() != approval;
        let approves = approval.is_some_and(|id| {
            stage
                .exit
                .iter()
                .any(|gate| matches!(gate, ModeGate::Approve { artifact } if artifact == id))
        });
        if let Some(target) = composition.on_pass.target() {
            queue.push_back((&target.stage, approves || retained));
        }
        if let Some(target) = composition.on_unmet.as_ref().and_then(Destination::target) {
            queue.push_back((&target.stage, retained));
        }
    }
    unapproved
}

fn check_stage(
    definition: &ModeDefinition,
    root: &Composition,
    stage: &ModeStage,
    raw: &Value,
) -> Result<()> {
    let id = &stage.id;
    let fail = |detail: &str| invalid(format!("stages.{id}.{detail}"));
    let composition = stage
        .composition
        .as_ref()
        .ok_or_else(|| fail("composition: required"))?;
    let ordered = root.rules_version == Some(ORDERED_RULES_VERSION);
    if raw.get("next").is_some()
        || stage.exit.is_empty() && (composition.on_unmet.is_some() || composition.unmet_wait)
    {
        return Err(fail("next: conflicting transition"));
    }
    if !raw
        .get("prompt")
        .and_then(Value::as_str)
        .is_some_and(|text| !text.trim().is_empty() && text.len() <= PROMPT_BYTES)
        || !raw.get("loop").is_some_and(Value::is_boolean)
    {
        return Err(fail("prompt or loop: missing or invalid"));
    }
    if composition.inputs.len() > LIST_LIMIT || !unique(&composition.inputs) {
        return Err(fail("inputs: duplicate or oversized list"));
    }
    let mut builtins = HashSet::new();
    let mut bytes = 0;
    if composition.guidance.len() > LIST_LIMIT
        || composition.guidance.iter().any(|item| match item {
            Guidance::Builtin(id) => !builtins.insert(id),
            Guidance::Custom(fragment) => {
                bytes += fragment.text.len();
                fragment.text.trim().is_empty()
                    || bytes > PROMPT_BYTES
                    || !ordered
                        && matches!(
                            fragment.when,
                            GuidanceCondition::FirstStageTurn
                                | GuidanceCondition::LastStageTurn
                                | GuidanceCondition::AfterOnPass
                                | GuidanceCondition::AfterOnUnmet
                        )
            }
        })
    {
        return Err(fail("composition.guidance: duplicate, empty, or oversized"));
    }
    if !composition.inputs.iter().all(|input| match input.as_str() {
        "request" | "history" => true,
        "objective" => root.objective,
        input => composition_rules::artifact_source(definition, input, ordered),
    }) {
        return Err(fail("inputs: invalid source or missing binding"));
    }
    if ordered {
        composition_rules::check_stage(definition, root, stage, composition, raw, &fail)?;
    } else {
        composition_rules::check_legacy_fields(&raw["composition"], &fail)?;
        if composition
            .output
            .artifact
            .as_ref()
            .is_some_and(|id| definition.artifact(id).is_none())
        {
            return Err(fail("output.artifact: unknown artifact"));
        }
    }
    for destination in std::iter::once(&composition.on_pass).chain(composition.on_unmet.as_ref()) {
        composition_rules::check_destination(definition, destination, false, &fail)?;
    }
    for (index, gate) in stage.exit.iter().enumerate() {
        let artifact = match gate {
            ModeGate::Require { artifact, on_fail }
                if on_fail.retries == 0 && on_fail.goto.is_none() =>
            {
                artifact
            }
            ModeGate::Check { artifact, .. } => artifact,
            ModeGate::Approve { artifact } if index + 1 == stage.exit.len() => artifact,
            _ => return Err(fail("exit: unsupported gate or invalid ordering")),
        };
        let declared = definition
            .artifact(artifact)
            .ok_or_else(|| fail("exit: unknown artifact"))?;
        let snapshot = declared.storage == Some(Storage::Snapshot);
        if (snapshot && !composition.output.produces(artifact))
            || (matches!(gate, ModeGate::Approve { .. }) && !snapshot)
        {
            return Err(fail("exit: approval requires this stage's snapshot output"));
        }
    }
    for event in ["onEnter", "onCompaction"] {
        let Some(injects) = raw.get(event).and_then(Value::as_array) else {
            return Err(fail("injection: expected an array"));
        };
        if ordered && !injects.is_empty() {
            return Err(fail("injection: context is not supported by ordered rules"));
        }
        if injects.len() > 8
            || injects
                .iter()
                .any(|inject| match inject.get("kind").and_then(Value::as_str) {
                    Some("text") => !inject.get("text").is_some_and(Value::is_string),
                    Some("artifact") => !inject
                        .get("artifact")
                        .and_then(Value::as_str)
                        .and_then(|id| definition.artifact(id))
                        .is_some_and(|artifact| artifact.storage.is_none()),
                    _ => true,
                })
        {
            return Err(fail("injection: invalid or snapshot source"));
        }
    }
    Ok(())
}

pub(super) fn check(definition: &ModeDefinition, value: &Value) -> Result<()> {
    let root = definition
        .composition
        .as_ref()
        .ok_or_else(|| invalid("composition: required"))?;
    if root
        .rules_version
        .is_some_and(|version| version != ORDERED_RULES_VERSION)
    {
        return Err(invalid("composition.rulesVersion: unsupported version"));
    }
    if definition.stage(&root.entry).is_none() {
        return Err(invalid("composition.entry: unknown stage"));
    }
    if !unique(&root.ui.overlays) {
        return Err(invalid("composition.ui.overlays: duplicate value"));
    }
    // A pre-reservation user snapshot named ptc stays a user snapshot.
    let builtin = matches!(definition.id.as_str(), "agent" | "plan" | "goal")
        || (definition.id == "ptc" && value["source"] == "builtin");
    if builtin
        && definition.id == "ptc"
        && (definition.stages.len() != 1
            || root.entry != "work"
            || definition.stages[0].permission != ModePermission::Agent
            || value["stages"][0]["execution"] != "ptc"
            || has_stage_transition(definition))
    {
        return Err(invalid("builtin PTC requires one PTC work stage"));
    }
    if value["source"] != (if builtin { "builtin" } else { "user" }) {
        return Err(invalid(
            "composed snapshot source does not match the mode identity",
        ));
    }
    if builtin && definition.return_to != "agent" {
        return Err(invalid("composed builtins must return to agent"));
    }
    if definition.id == "plan"
        && (definition
            .stage(&root.entry)
            .is_none_or(|stage| stage.permission != ModePermission::Contract)
            || definition.stages.iter().any(|stage| {
                stage.permission == ModePermission::Agent
                    && stage.composition.as_ref().is_none_or(|stage| {
                        !stage.inputs.iter().any(|input| input == "approved:plan")
                    })
            }))
    {
        return Err(invalid(
            "builtin Plan requires an inspect entry and approved plan input for work",
        ));
    }
    for key in ["maxTurns", "maxTokens"] {
        if value["budget"].get(key).is_none() {
            return Err(invalid(format!(
                "budget.{key}: required; use null for unlimited"
            )));
        }
    }
    for (index, artifact) in definition.artifacts.iter().enumerate() {
        if !valid_versioned_path(artifact)
            || definition.artifacts[..index]
                .iter()
                .any(|other| paths_overlap(&artifact.path, &other.path))
        {
            return Err(invalid(format!(
                "artifacts.{}.path: unsafe, unversioned or conflicting",
                artifact.id
            )));
        }
    }
    for (index, stage) in definition.stages.iter().enumerate() {
        check_stage(definition, root, stage, &value["stages"][index])?;
    }
    if root.rules_version == Some(ORDERED_RULES_VERSION) {
        return composition_graph::check(definition, &root.entry);
    }
    if stages_from(definition, &root.entry, None).len() != definition.stages.len() {
        return Err(invalid("stages: unreachable from entry"));
    }
    for stage in &definition.stages {
        let mut next = Some(stage);
        let mut visited = HashSet::new();
        while let Some(current) = next {
            if !visited.insert(&current.id) {
                return Err(invalid(format!(
                    "stages.{}.next.onPass: automatic success cycle",
                    stage.id
                )));
            }
            next = current
                .composition
                .as_ref()
                .and_then(|composition| composition.on_pass.target())
                .filter(|target| target.approval == StartApproval::None)
                .and_then(|target| definition.stage(&target.stage));
        }
    }
    for artifact in definition
        .artifacts
        .iter()
        .filter(|artifact| artifact.storage == Some(Storage::Snapshot))
    {
        let input = format!("approved:{}", artifact.id);
        let unapproved = stages_from(definition, &root.entry, Some(&artifact.id));
        for stage in &definition.stages {
            if unapproved.contains(stage.id.as_str())
                && stage
                    .composition
                    .as_ref()
                    .is_some_and(|composition| composition.inputs.contains(&input))
            {
                return Err(invalid(format!(
                    "stages.{}.inputs: {input} can be reached without approval",
                    stage.id
                )));
            }
        }
    }
    Ok(())
}

fn check_keys(raw: &Value, path: &str, allowed: &[&str]) -> Result<()> {
    if let Some(key) = raw
        .as_object()
        .and_then(|map| map.keys().find(|key| !allowed.contains(&key.as_str())))
    {
        return Err(invalid(format!("{path}{key}: unknown key")));
    }
    Ok(())
}

fn check_transition_cycles<'a>(
    definition: &'a ModeDefinition,
    stage: &'a ModeStage,
    active: &mut Vec<&'a str>,
    complete: &mut HashSet<&'a str>,
) -> Result<()> {
    let id = stage.id.as_str();
    if complete.contains(id) {
        return Ok(());
    }
    let Some(composition) = &stage.composition else {
        return Err(invalid(format!("stages.{id}.composition: required")));
    };
    active.push(id);
    for (outcome, destination) in std::iter::once(("onPass", &composition.on_pass)).chain(
        composition
            .on_unmet
            .as_ref()
            .map(|value| ("onUnmet", value)),
    ) {
        let Some(target) = destination
            .target()
            .and_then(|target| definition.stage(&target.stage))
        else {
            continue;
        };
        if outcome == "onUnmet" && target.id == id {
            continue;
        }
        if let Some(index) = active.iter().position(|id| *id == target.id) {
            let chain = active[index..]
                .iter()
                .copied()
                .chain([target.id.as_str()])
                .collect::<Vec<_>>();
            return Err(invalid(format!(
                "stages.{id}.composition.{outcome}: cycle {}",
                chain.join(" -> ")
            )));
        }
        check_transition_cycles(definition, target, active, complete)?;
    }
    active.pop();
    complete.insert(id);
    Ok(())
}

/// Check canonical fields on incoming snapshots. Frozen legacy snapshots
/// predate these additional checks.
pub(super) fn check_incoming(definition: &ModeDefinition, value: &Value) -> Result<()> {
    check_keys(
        value,
        "",
        &[
            "version",
            "id",
            "label",
            "description",
            "permission",
            "prompt",
            "source",
            "artifacts",
            "budget",
            "returnTo",
            "stages",
            "composition",
            "bundle",
        ],
    )?;
    check_keys(&value["budget"], "budget.", &["maxTurns", "maxTokens"])?;
    for (index, artifact) in definition.artifacts.iter().enumerate() {
        check_keys(
            &value["artifacts"][index],
            &format!("artifacts.{}.", artifact.id),
            &["id", "path", "storage", "requiredHeadings", "template"],
        )?;
    }
    for (index, stage) in definition.stages.iter().enumerate() {
        let id = &stage.id;
        let raw = &value["stages"][index];
        if raw
            .get("execution")
            .is_some_and(|execution| !matches!(execution.as_str(), Some("direct" | "ptc")))
        {
            return Err(invalid(format!(
                "stages.{id}.execution: expected direct or ptc"
            )));
        }
        check_keys(
            raw,
            &format!("stages.{id}."),
            &[
                "id",
                "prompt",
                "permission",
                "execution",
                "loop",
                "onEnter",
                "onCompaction",
                "exit",
                "composition",
            ],
        )?;
        if stage.looping
            && stage
                .composition
                .as_ref()
                .is_some_and(|stage| stage.on_unmet.is_some())
        {
            return Err(invalid(format!(
                "stages.{id}.loop: cannot combine with composition.onUnmet"
            )));
        }
        for event in ["onEnter", "onCompaction"] {
            if let Some(injects) = raw[event].as_array() {
                for (index, inject) in injects.iter().enumerate() {
                    if inject["kind"] != "artifact" {
                        return Err(invalid(format!(
                            "stages.{id}.{event}[{index}]: expected a working artifact"
                        )));
                    }
                    check_keys(
                        inject,
                        &format!("stages.{id}.{event}[{index}]."),
                        &["kind", "artifact"],
                    )?;
                }
            }
        }
        for (index, gate) in stage.exit.iter().enumerate() {
            let field = format!("stages.{id}.exit[{index}].");
            let raw = &raw["exit"][index];
            match gate {
                ModeGate::Require { .. } => {
                    check_keys(raw, &field, &["kind", "artifact", "onFail"])?;
                    check_keys(&raw["onFail"], &format!("{field}onFail."), &["retries"])?;
                }
                ModeGate::Approve { .. } => check_keys(raw, &field, &["kind", "artifact"])?,
                ModeGate::Check { .. } => check_keys(raw, &field, &["kind", "artifact", "name"])?,
                _ => return Err(invalid(format!("{field}kind: unsupported gate"))),
            }
        }
    }
    if definition
        .composition
        .as_ref()
        .and_then(|root| root.rules_version)
        == Some(ORDERED_RULES_VERSION)
    {
        return Ok(());
    }
    let mut complete = HashSet::new();
    for stage in &definition.stages {
        check_transition_cycles(definition, stage, &mut Vec::new(), &mut complete)?;
    }
    Ok(())
}
