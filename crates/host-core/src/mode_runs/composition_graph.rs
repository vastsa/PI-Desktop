//! Validate only the routes that ordered evaluation can actually select.

use std::collections::{HashMap, HashSet, VecDeque};

use anyhow::Result;

use super::super::snapshot::{invalid, ModeDefinition, ModeGate, ModeStage};
use super::{Destination, Storage, Terminal};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Target<'a> {
    Stage(&'a str),
    Finish,
    Wait,
}

impl<'a> From<&'a Destination> for Target<'a> {
    fn from(destination: &'a Destination) -> Self {
        match destination {
            Destination::Stage(target) => Self::Stage(&target.stage),
            Destination::Terminal(Terminal::Finish) => Self::Finish,
            Destination::Terminal(Terminal::Wait) => Self::Wait,
        }
    }
}

#[derive(PartialEq, Eq, Hash)]
struct Route<'a> {
    target: Target<'a>,
    approved: Option<&'a str>,
}

fn routes(stage: &ModeStage) -> HashSet<Route<'_>> {
    let Some(composition) = &stage.composition else {
        return HashSet::new();
    };
    let aggregate_unmet = if composition.unmet_wait {
        Target::Wait
    } else {
        composition
            .on_unmet
            .as_ref()
            .map_or(Target::Finish, Target::from)
    };
    let mut routes = HashSet::new();
    // At most eight gates; enumerate the outcome vectors and deduplicate routes.
    // The empty vector (no gates) is an unconditional pass.
    let limit = 1_u16 << stage.exit.len();
    for mask in 0..limit {
        let mut approved = None;
        let mut named = None;
        for (index, gate) in stage.exit.iter().enumerate() {
            let passed = mask & (1 << index) != 0;
            if let (true, ModeGate::Approve { artifact }) = (passed, gate) {
                approved = Some(artifact.as_str());
            }
            if let Some(target) = composition.gate_destination(index, passed) {
                named = Some(Target::from(target));
                break;
            }
        }
        let target = named.unwrap_or_else(|| match mask {
            all if all == limit - 1 => Target::from(&composition.on_pass),
            0 => aggregate_unmet,
            // Mixed outcomes end without success, rather than taking either aggregate route.
            _ => Target::Finish,
        });
        routes.insert(Route { target, approved });
    }
    routes
}

pub(super) fn has_stage_transition(definition: &ModeDefinition) -> bool {
    definition.stages.iter().any(|stage| {
        routes(stage)
            .iter()
            .any(|route| matches!(route.target, Target::Stage(_)))
    })
}

struct Node<'a> {
    stage: &'a ModeStage,
    routes: HashSet<Route<'a>>,
}

type Graph<'a> = HashMap<&'a str, Node<'a>>;

pub(super) fn check(definition: &ModeDefinition, entry: &str) -> Result<()> {
    let graph: Graph<'_> = definition
        .stages
        .iter()
        .map(|stage| {
            (
                stage.id.as_str(),
                Node {
                    stage,
                    routes: routes(stage),
                },
            )
        })
        .collect();
    let mut reachable = HashSet::new();
    let mut queue = VecDeque::from([entry]);
    while let Some(stage) = queue.pop_front() {
        if reachable.insert(stage) {
            queue.extend(targets(&graph[stage]));
        }
    }
    for stage in &definition.stages {
        if !reachable.contains(stage.id.as_str()) {
            return Err(invalid(format!(
                "stages.{}: unreachable from entry",
                stage.id
            )));
        }
    }
    check_cycles(&graph, definition)?;
    for artifact in definition
        .artifacts
        .iter()
        .filter(|artifact| artifact.storage == Some(Storage::Snapshot))
    {
        check_approval(&graph, entry, &artifact.id)?;
    }
    Ok(())
}

fn targets<'node, 'a>(node: &'node Node<'a>) -> impl Iterator<Item = &'a str> + 'node {
    node.routes.iter().filter_map(|route| match route.target {
        Target::Stage(stage) => Some(stage),
        _ => None,
    })
}

fn check_cycles(graph: &Graph<'_>, definition: &ModeDefinition) -> Result<()> {
    let mut reaches_exit = HashSet::new();
    let mut previous = HashMap::<_, Vec<_>>::new();
    let mut queue = VecDeque::new();
    for (&id, node) in graph {
        if node
            .routes
            .iter()
            .any(|route| route.target == Target::Finish)
        {
            queue.push_back(id);
        }
        for stage in targets(node) {
            previous.entry(stage).or_default().push(id);
        }
    }
    while let Some(id) = queue.pop_front() {
        if reaches_exit.insert(id) {
            queue.extend(previous.get(id).into_iter().flatten().copied());
        }
    }
    for stage in &definition.stages {
        let id = stage.id.as_str();
        if reaches_exit.contains(id) {
            continue;
        }
        // Waiting is allowed, but it doesn't make a cycle escapable.
        let mut queue = VecDeque::from_iter(targets(&graph[id]));
        let mut seen = HashSet::new();
        while let Some(target) = queue.pop_front() {
            if target == id {
                return Err(invalid(format!(
                    "stages.{id}.next: cycle without a reachable normal exit"
                )));
            }
            if seen.insert(target) {
                queue.extend(targets(&graph[target]));
            }
        }
    }
    Ok(())
}

fn check_approval<'a>(graph: &Graph<'a>, entry: &'a str, artifact: &str) -> Result<()> {
    let input = format!("approved:{artifact}");
    let mut seen = HashSet::new();
    let mut queue = VecDeque::from([(entry, false, true)]);
    while let Some((id, approved, entering)) = queue.pop_front() {
        if !seen.insert((id, approved, entering)) {
            continue;
        }
        let node = &graph[id];
        let Some(composition) = &node.stage.composition else {
            continue;
        };
        if !approved {
            let field = if composition.inputs.contains(&input) {
                Some("inputs")
            } else if entering
                && composition
                    .objective
                    .as_ref()
                    .and_then(serde_json::Value::as_str)
                    == Some(input.as_str())
            {
                Some("objective")
            } else {
                None
            };
            if let Some(field) = field {
                return Err(invalid(format!(
                    "stages.{id}.{field}: {input} can be reached without approval"
                )));
            }
        }
        // A stage can submit a new revision before any gate runs. The previous
        // approval is no longer guaranteed on a route that skips or fails approval.
        let retained = approved && !composition.output.produces(artifact);
        for route in &node.routes {
            if let Target::Stage(target) = route.target {
                queue.push_back((
                    target,
                    retained || route.approved == Some(artifact),
                    target != id,
                ));
            }
        }
        // A missing submission can take the aggregate failure destination
        // without acquiring approval. It isn't an evaluated graph path.
        if let Some(target) = composition.on_unmet.as_ref().and_then(Destination::target) {
            queue.push_back((&target.stage, retained, target.stage != id));
        }
    }
    Ok(())
}
