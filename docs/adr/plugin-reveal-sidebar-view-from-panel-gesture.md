# ADR: A plugin panel can open its own sidebar page

- Status: Accepted (amends [Plugin views declare placement and scope](plugin-view-placement-and-scope.md) and [ADR 0331](0331-plugin-session-follow-and-work-panel-reveal.md))
- Date: 2026-12-22
- Related: extends [Plugin views declare placement and scope](plugin-view-placement-and-scope.md) · [ADR 0331](0331-plugin-session-follow-and-work-panel-reveal.md)

## Context

A view with `placement: "sidebar"` is a full center page the user reaches
from the left navigation. Its own panel or docked view often has a button that
belongs to the same destination — a settings page, a board, a dashboard — and
sending the user back to hunt for the sidebar entry is needless friction.
`pi.ui.revealView` only named work panel views, so a plugin could not take the
user to its own page.

The original requirement ([#3084](https://github.com/vastsa/PI-Desktop/issues/3084))
restricted sidebar reveals to user gestures and excluded `location`. That
protected against a background timer, service, or tool call unexpectedly
bringing the main window to the foreground, but also prevented permitted
backend calls from navigating to a plugin's own page.

On 2026-12-23, the [maintainer clarified the contract in #3085](https://github.com/vastsa/PI-Desktop/pull/3085#issuecomment-7992975718):
match work-panel navigation and the `session/open` gesture model. This
supersedes those two original acceptance constraints. A permitted background
call may change the center page even when the window is already visible;
it must not restore, raise, or steal OS focus. A trusted user gesture gates
window activation, not navigation. Sidebar `location` is accepted under the
same bound and delivery contract as work-panel views. Existing permission,
own-view, activation-scope, and stale-session checks remain in force.

## Decision

- `pi.ui.revealView` accepts an explicit `viewId` for either placement of the
  plugin's own views. A work panel view keeps its existing contract: active
  session required, stale `sessionId` refused, `location` transported through
  `piViewOpen` / `view:open`, the session's tab opened and focused.
- A sidebar view opens from any call that passes the `ui.view` and activation
  scope checks — the plugin process (`pi.ui.revealView`), its panel or view
  bridge (`window.pluginBridge.invoke("ui.revealView", { viewId })`), or a
  renderer slot — just like a work panel view. A gesture is never required to
  navigate to the page.
- Only a trusted user gesture raises the main window. A sidebar reveal that
  began inside a real input event handled in the current task — the panel
  preload's task-scoped gesture, the panel invoke relay, or a renderer slot
  call — raises the main window through the same lifecycle path `session/open`
  uses (recreate when closed, wait for the renderer, restore, show, focus)
  before sending the one renderer reveal event. A timer, background refresh,
  synthetic event, or plugin-process call without a validated gesture token
  still navigates to the page, but stays focus-neutral. Work-panel reveals
  are always focus-neutral.
- A sidebar reveal accepts `location` with the same 8 KiB cap as a work panel
  view and forwards it through `piViewOpen` / `view:open` (`openRequest`) to
  the sidebar page, which mounts the same native surface. It needs no active
  session when the view is global; a project- or session-scoped page follows
  the current project or conversation, never one the plugin names. A named
  `sessionId` that is no longer the active session is still refused with
  `INVALID_ARGUMENT`, for both placements.
- Omitting `viewId` keeps the work panel rule first (one work panel view is
  named even beside sidebar pages), then falls back to a plugin's sole sidebar
  page when it declares no work panel view.
- The shell opens the page through the same `openPluginPage` route its sidebar
  entry uses: history, focus, stale-view guard, and the hidden work panel are
  unchanged. `ui.view` and the plugin's activation scope still gate the call.

## Consequences

- A plugin can take the user from its panel or a background task to its own
  page, and a trusted click brings the main window forward; a background
  extension navigates without stealing focus.
- Trade-off: a permitted background call may replace the center page while the
  window is visible. That is accepted because the navigation is reversible and
  focus-neutral, while restoring or raising the main window still requires a
  trusted user gesture.
- No new permission, manifest field, or separate page surface is added.
- Work panel reveals keep working from both the plugin process and the panel
  bridge.
- The main-to-renderer `pluginViewReveal` event carries the placement and
  optional `location` so the shell routes to the page or tab without guessing.
