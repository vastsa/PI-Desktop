# ADR: Plugin views declare placement and scope

- Status: Accepted (amended by [plugin-reveal-sidebar-view-from-panel-gesture](plugin-reveal-sidebar-view-from-panel-gesture.md))
- Date: 2026-11-28
- Related: extends ADR 0104; ADR 0263, ADR 0331, GitHub #2472

## Context

Every contributed view was a work panel tab with one page for the whole app.
Two kinds of plugin do not fit that shape. A dashboard or knowledge base wants
a full page of its own instead of a narrow tab. A file manager or Git panel
belongs to one project, and a context or subagent monitor belongs to one
conversation; with a single page each plugin has to track the active
conversation itself, and a project tool reloads or loses its state whenever
the user moves between conversations of the same project.

## Decision

A view declares two independent manifest fields:

- `placement`: `workPanel` (default) or `sidebar`. A sidebar view is an entry
  in the left navigation that opens as a full center page with host-drawn
  header.
- `scope`: `global` (default), `project`, or `session`. The host keeps one page
  per app, per local project, or per local conversation, and names the project
  or conversation in the entry URL (`piViewScope`, `piProjectPath`,
  `piSessionId`).

A sidebar page is a center-page route like the plugin marketplace. Its history
entry carries the view ref, so back / forward return to the same plugin page;
activating the open entry again goes back. A page whose view disappears (plugin
disabled or uninstalled, view grant revoked, plugin not active in the project)
returns to the conversation and is dropped from history. Sidebar pages are not
work panel views: a sidebar view cannot accept transcript selection, and a
reveal accepts `location` with the same 8 KiB cap as a work panel view. A
plugin opens its own sidebar page from any call that passes the `ui.view` and
activation scope checks, with or without a gesture; only a trusted user gesture
raises the main window, while background calls navigate focus-neutrally (see
[plugin-reveal-sidebar-view-from-panel-gesture](plugin-reveal-sidebar-view-from-panel-gesture.md)).
Host overlays
(Settings, search, dialogs) detach the page while open, and a page that fails to
load offers a retry.

The main process derives the page from the conversation a request names, so a
plugin can never address another context's page. The renderer re-targets a
view only when its page key changes: a project view on screen stays attached,
unreloaded, across conversations of the same project. Pages are released with
their conversation or project, and with the plugin.

## Consequences

Both fields are optional and default to the previous behavior, so existing
manifests, URLs, tab state, and `pi.ui.revealView` calls are unchanged. A
sidebar page grants no capability a work panel view lacks. Only one plugin
surface is on screen at a time, so the work panel is hidden while a plugin page
is open, as it is on the marketplace. Remote projects and
conversations have no scoped pages. Each scoped page costs one web contents
within the existing LRU budget. The SDK runtime API (`session.getActive`,
`session:activated`) is unchanged.

## Alternatives

- A `session: "bound"` flag only (the first prototype): covers conversation
  tools but not project tools, and would need a second flag later.
- Let plugins pick the page at runtime through a new API: more surface, and the
  host would still have to decide reload and cleanup semantics.
- Share one tab list across all conversations of a project: would change how
  existing work panel tabs behave for every view, not only scoped ones.
- Let a sidebar page take over the center area on its own (deep links, opening
  itself): out of scope for the first version; the user opens pages from the
  sidebar. *(Superseded by [plugin-reveal-sidebar-view-from-panel-gesture](plugin-reveal-sidebar-view-from-panel-gesture.md): a plugin can now open its own sidebar page from its panel or view, with a gesture required only to raise the main window.)*
