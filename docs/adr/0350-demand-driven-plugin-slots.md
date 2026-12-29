# ADR 0350: Pay for plugin UI at the point of demand

- Status: Proposed
- Date: 2026-12-16
- Related: [Manifest](../spec/07-plugins/02-plugin-manifest-schema.md),
  [Plugin API](../spec/07-plugins/03-plugin-api.md),
  [Lifecycle](../spec/07-plugins/05-plugin-lifecycle.md)

## Context

A single mutable catalog woke unrelated outlets. Each message could subscribe
before any plugin offered UI. Showing a command button required an in-window
module, and importing that module could start work before a matching message
existed. An installed plugin, a loaded module and a visible contribution have
different lifetimes.

## Decision

Keep the seven outlets and the existing process boundary. The SDK defines
slot placement and message eligibility. Host-core and the SDK validate optional
manifest declarations. Electron main publishes the current project's eligible
contributions through the existing plugin list and checks command ownership at
execution. The renderer filters by project and owns presentation and teardown.

Use bounded, data-only labels, badges, buttons and command lists for common
controls. No arbitrary markup, handler, session payload or additional privilege
crosses this path. Keep custom React UI behind `renderer.extension`. Authors
may defer the window module until a matching key, then defer a component until
its own conditions and visibility match. Do not schedule the background plugin
process from UI demand.

Subscribe by outlet, side or key and share transcript catalogs at the pane.
Batch synchronous changes. Give each registration a lifetime separate from
its optional stable name. Abort pending component work on disposal, not when
one of several consumers scrolls away. Visible-only components release their
own effects on unmount; scopes also close at renderer teardown.

## Alternatives

Always deferring old renderers would break startup registrations. Keeping
everything mounted but hidden would leave effects running. A nested extension
tree would introduce new ownership and ordering rules without a concrete need.

## Consequences

Instead, legacy entries remain eager, and components stay mounted by default.
The trade-offs are first-use latency, and loss of local component state when
opting into visible-only mounts. An imported ES module can remain cached by
the browser; teardown releases owned resources, not browser module memory.
There is no persisted-data migration. Older hosts need feature detection or an
author-specified minimum version; they may ignore new manifest fields.
