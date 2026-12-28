# ADR: A transient wide split for docked plugin editors

- Status: Proposed

## Context

An editor needs the widest dock without removing the conversation. Maximized preview unmounts chat, and committing a large width changes all other tools.

## Decision

Extend ADR 0151 with mutually exclusive initial layouts: `split`, `wideSplit` and `focus`. Only a visible local conversation's active, available tab owns a wide split. The shell folds the sidebar and uses its measured column budget. A sidebar view can declare `dockTarget` naming a sibling work-panel view. Resolve it against the granted view list or fall back to the sidebar page. A direct shortcut uses the same routing logic without requiring a second page.

## Consequences

Manual resizing and sidebar toggles remain available. Width changes are temporary; leaving the view restores the ordinary preference. Neither hint changes native window bounds, adds privileges or permits selecting a different session.
