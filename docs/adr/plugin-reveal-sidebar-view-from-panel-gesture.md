# ADR: A plugin panel can open its own sidebar page from a user gesture

- Status: Accepted
- Date: 2026-12-22
- Related: extends [Plugin views declare placement and scope](plugin-view-placement-and-scope.md) · [ADR 0331](0331-plugin-session-follow-and-work-panel-reveal.md)

## Context

A view with `placement: "sidebar"` is a full center page the user reaches
from the left navigation. Its own panel or docked view often has a button that
belongs to the same destination — a settings page, a board, a dashboard — and
sending the user back to hunt for the sidebar entry is needless friction.
`pi.ui.revealView` only named work panel views, so a plugin could not take the
user to its own page.

Opening a center page is also a visible focus change. The earlier decision
kept it away from plugins because a background timer, service, or tool call
must not take over the main area on its own.

## Decision

- `pi.ui.revealView` accepts an explicit `viewId` for either placement of the
  plugin's own views. A work panel view keeps its existing contract: active
  session required, stale `sessionId` refused, `location` transported through
  `piViewOpen` / `view:open`, the session's tab opened and focused.
- A sidebar view opens only from one of the plugin's own surfaces that load the
  shared panel preload bridge — its panel window, a docked view, or a plugin
  view page: the page calls `window.pluginBridge.invoke("ui.revealView", { viewId })`
  inside a trusted user gesture. Main accepts only the task-scoped trusted
  gesture the panel preload already forwards from a real `isTrusted` DOM input
  event in the current task; a timer, background refresh, or synthetic event
  carries no gesture. A background `pi.ui.revealView` call from the plugin
  process (including any extra argument a plugin supplies), or a panel call
  outside such a gesture, rejects a sidebar view with `PERMISSION_DENIED`.
- A sidebar reveal raises the main window through the same lifecycle path
  `session/open` uses — recreate when closed, wait for the renderer, restore,
  show, and focus — before sending the one renderer reveal event. A work-panel
  reveal stays focus-neutral.
- A sidebar reveal takes no `location` (`INVALID_ARGUMENT`) and needs no active
  session when the view is global; a project- or session-scoped page follows
  the current project or conversation, never one the plugin names.
- Omitting `viewId` keeps the work panel rule first (one work panel view is
  named even beside sidebar pages), then falls back to a plugin's sole sidebar
  page when it declares no work panel view.
- The shell opens the page through the same `openPluginPage` route its sidebar
  entry uses: history, focus, stale-view guard, and the hidden work panel are
  unchanged. `ui.view` and the plugin's activation scope still gate the call.

## Consequences

- A plugin can take the user from its panel to its own page with one click,
  while a background extension cannot steal focus.
- No new permission, manifest field, or separate page surface is added.
- Work panel reveals keep working from both the plugin process and the panel
  bridge.
- The main-to-renderer `pluginViewReveal` event carries the placement so the
  shell routes to the page or tab without guessing.
