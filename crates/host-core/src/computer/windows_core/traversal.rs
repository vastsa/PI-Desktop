//! Bounded UIA tree traversal and `uid` resolution with disappeared-element resilience.
//!
//! Adapted from DeepSeek `AccessibilityTraversal` semantics into PI-Desktop's
//! `Node` / `uid` contract:
//! - A disappeared root element fails the observation (`DesktopError::TargetGone`).
//! - Non-disappearance failures (such as `DesktopError::Timeout`) propagate.
//! - A disappeared descendant is skipped without emitting a phantom `"unknown"`
//!   node, and later siblings remain observable.
//! - A failed `first_child` or `next_sibling` stops only that child list and
//!   preserves the parent's remaining siblings.
//! - Duplicate runtime ids (cyclic providers) are skipped without looping.
//! - Reaching `max_nodes` or `max_depth` when children exist sets `truncated`.

use std::collections::HashSet;

use super::super::backend::DesktopError;
use super::super::uid::{identity_digest, make_uid, parse_uid};
use super::super::{ActionKind, Node, Rect};
use super::{path_within_walk_budget, MAX_RESOLVE_STEPS};

/// Properties read from one UIA element.
#[derive(Debug, Clone)]
pub(crate) struct ElementProps {
    pub role: String,
    pub label: Option<String>,
    pub has_value: bool,
    pub enabled: bool,
    pub focused: bool,
    pub bounds: Option<Rect>,
    pub actions: Vec<ActionKind>,
    /// Optional provider RuntimeId string used to guard against cyclic trees.
    pub runtime_id: Option<String>,
}

/// Abstract UIA tree provider so traversal and `uid` resolution can be tested
/// deterministically on every OS without COM.
pub(crate) trait TreeSource<E> {
    fn read_props(&self, element: &E) -> Result<ElementProps, DesktopError>;
    fn read_identity(&self, element: &E) -> Result<(String, Option<String>), DesktopError>;
    fn first_child(&self, element: &E) -> Result<Option<E>, DesktopError>;
    fn next_sibling(&self, element: &E) -> Result<Option<E>, DesktopError>;
}

/// Output of one bounded tree walk.
#[derive(Debug)]
pub(crate) struct WalkOutput {
    pub nodes: Vec<Node>,
    pub truncated: bool,
    pub had_unreadable_elements: bool,
}

fn is_disappeared(error: &DesktopError) -> bool {
    matches!(
        error,
        DesktopError::ElementNotFound | DesktopError::TargetGone
    )
}

/// Walk a window's control tree under `max_nodes` and `max_depth`.
pub(crate) fn walk_tree<E, S: TreeSource<E>>(
    source: &S,
    root: &E,
    max_nodes: usize,
    max_depth: usize,
) -> Result<WalkOutput, DesktopError> {
    let mut nodes = Vec::new();
    let mut path = Vec::new();
    let mut visited = HashSet::new();
    let mut truncated = false;
    let mut had_unreadable_elements = false;
    if max_nodes == 0 {
        return Ok(WalkOutput {
            nodes,
            truncated: true,
            had_unreadable_elements,
        });
    }
    walk_node(
        source,
        root,
        &mut path,
        None,
        max_nodes,
        max_depth,
        &mut nodes,
        &mut visited,
        &mut truncated,
        &mut had_unreadable_elements,
    )?;
    Ok(WalkOutput {
        nodes,
        truncated,
        had_unreadable_elements,
    })
}

#[allow(clippy::too_many_arguments)]
fn walk_node<E, S: TreeSource<E>>(
    source: &S,
    element: &E,
    path: &mut Vec<usize>,
    parent: Option<usize>,
    max_nodes: usize,
    max_depth: usize,
    nodes: &mut Vec<Node>,
    visited: &mut HashSet<String>,
    truncated: &mut bool,
    had_unreadable_elements: &mut bool,
) -> Result<bool, DesktopError> {
    if nodes.len() >= max_nodes {
        *truncated = true;
        return Ok(true);
    }
    let props = match source.read_props(element) {
        Ok(props) => props,
        Err(error) if path.is_empty() => {
            return Err(if is_disappeared(&error) {
                DesktopError::TargetGone
            } else {
                error
            });
        }
        Err(error) if is_disappeared(&error) => {
            *had_unreadable_elements = true;
            return Ok(false);
        }
        Err(error) => return Err(error),
    };
    if let Some(runtime_id) = props.runtime_id {
        if !visited.insert(runtime_id) {
            return Ok(false);
        }
    }
    let index = nodes.len();
    nodes.push(Node {
        uid: make_uid(path, &props.role, props.label.as_deref()),
        role: props.role,
        label: props.label,
        has_value: props.has_value,
        enabled: props.enabled,
        focused: props.focused,
        bounds: props.bounds,
        parent,
        actions: props.actions,
    });
    let first = match source.first_child(element) {
        Ok(Some(child)) => child,
        Ok(None) => return Ok(false),
        Err(error) if is_disappeared(&error) => {
            *had_unreadable_elements = true;
            return Ok(false);
        }
        Err(error) => return Err(error),
    };
    if path.len() >= max_depth {
        *truncated = true;
        return Ok(false);
    }
    let mut child = first;
    let mut child_index = 0usize;
    loop {
        if nodes.len() >= max_nodes {
            *truncated = true;
            return Ok(true);
        }
        path.push(child_index);
        let hit_limit = walk_node(
            source,
            &child,
            path,
            Some(index),
            max_nodes,
            max_depth,
            nodes,
            visited,
            truncated,
            had_unreadable_elements,
        )?;
        path.pop();
        if hit_limit {
            return Ok(true);
        }
        child_index += 1;
        match source.next_sibling(&child) {
            Ok(Some(next)) => child = next,
            Ok(None) => break,
            Err(error) if is_disappeared(&error) => {
                *had_unreadable_elements = true;
                break;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(false)
}

/// Re-walk a `uid` path from `root` while enforcing the walk work budget and
/// verifying the role/label digest still matches.
pub(crate) fn resolve_uid_in_tree<E: Clone, S: TreeSource<E>>(
    source: &S,
    root: &E,
    uid: &str,
) -> Result<E, DesktopError> {
    let (path, digest) = parse_uid(uid).ok_or(DesktopError::ElementNotFound)?;
    if !path_within_walk_budget(&path) {
        return Err(DesktopError::ElementNotFound);
    }
    let mut current = root.clone();
    let mut remaining = MAX_RESOLVE_STEPS;
    for index in path {
        let mut child = source
            .first_child(&current)?
            .ok_or(DesktopError::ElementNotFound)?;
        for _ in 0..index {
            remaining = remaining.saturating_sub(1);
            if remaining == 0 {
                return Err(DesktopError::ElementNotFound);
            }
            child = source
                .next_sibling(&child)?
                .ok_or(DesktopError::ElementNotFound)?;
        }
        current = child;
    }
    let (role, label) = source.read_identity(&current)?;
    if identity_digest(&role, label.as_deref()) != digest {
        return Err(DesktopError::ElementNotFound);
    }
    Ok(current)
}
