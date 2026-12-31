# ADR: Move an existing work-panel view between native parents

- Status: Proposed

## Context

ADR 0104 caches live plugin pages. Reopening a view as an independent panel would lose its DOM, undo history and unsaved state, and consume the plugin's independent panel slot.

## Decision

Move the original `WebContentsView` into a native framed shell. `view.setPlacement` uses the invoking page's main-frame identity and a trusted gesture, not a plugin-supplied ID. Require `ui.view` and `ui.panel`. Only one moved view per plugin is allowed. Exclude the browser guest and sidebar. The shell has no plugin document of its own, preserving the bridge, egress filter, partition and sender identity at the cost of a blank window renderer.

## Consequences

For distinct entries the tab remains the docking target. Closing the shell returns its child without overriding the renderer's visibility decision. A unique global focus view sharing a non-widget panel entry instead uses that panel's lifecycle: it can launch independently, relinquishes its tab and closes with the window. Both paths use the same native placement implementation and `view:placement` event. Placement is not persisted.
