# 03. Plugin API

## Theme variables

`pi.themes.setVariables(themeId, values)` requires `ui.theme`. The host accepts
only values for declared variables on one of the caller's themes, persists them
in private plugin settings, and refreshes an active theme without selecting a
new theme or reloading the renderer. It never accepts stylesheet text, URLs,
selectors, images, fonts, or arbitrary property names.

## Local session context cards

Declare `contributes.contextCards` and request `ui.contextCards`. Export these
operation hooks from the ordinary plugin main module, not a renderer entry:

```ts
type CardItems = (input: { id: string; sessionId: string; locale: string }) =>
  PluginContextCardItem[] | Promise<PluginContextCardItem[]>; // onContextCardItems
type CardAction = (input: { id: string; sessionId: string; action: string; itemId?: string; locale: string }) =>
  void | Promise<void>; // onContextCardAction
```

The first hook returns the complete group, in display order, not a preview or
an envelope. Each row has exactly `id`, `title`, and optional `detail`, `status`
(`running`, `completed`, `failed`, `idle`), `onSelect`, `additions`, `deletions`,
and `value`. Counts are nonnegative safe integers; value is text ≤256 UTF-8 bytes. Row IDs are unique
within a group and match `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`. `onSelect` and
manifest `onAction` match `[A-Za-z][A-Za-z0-9_-]{0,63}`. Titles are nonblank
single-line text ≤256 UTF-8 bytes; detail is text ≤1,024 UTF-8 bytes. At most
100 rows and 64 KiB of JSON per group. Return `[]` for no records. Text is
literal: neither HTML nor Markdown is interpreted.

One shell read gathers up to 32 groups in ascending order (ties: plugin ID,
then group ID) from ready, granted plugins active in the selected local session's
project and the current workspace. Remote sessions/projects and native-pi
history are not queried. Unavailable, malformed or timed-out groups are omitted
individually, not partially truncated; the entire response is capped at 256 KiB.
The read timeout is 1.2 s per hook, in parallel; actions have 3 s. Return
values from action hooks are discarded. The plugin receives only the fields
shown above, never credentials, a project path, message bodies or other rows.

For a nonempty group with manifest `onAction`, **All** invokes that action
directly (no `itemId` and no host list dialog). Use it to open the plugin's
full view. Omit `onAction` to retain the host's list dialog when rows overflow
the preview.

An `inlineList` displays every admitted row in one scroller without **All**.
The host preserves source order within the running and non-running tiers and
does not look up native session status from third-party row IDs. Set
`maxVisibleRows` (3–8 in half-row steps; default 5.5) and `rowStyle`:

- `compact` (default): title, detail, and status in a compact layout.
- `collaboration`: relationship detail with a branch marker and status badge.
- `fileChange`: file label, source detail, and optional additions/deletions.
- `activity`: two-line activity with optional value (e.g. elapsed time).
- `checklist`: a read-only status marker; row clicks are still plugin callbacks.
- `keyValue`: a label and a literal value, with optional supporting detail.

Inline groups with `onAction` retain a separate complete-destination button.
Leave these fields out for older Desktop hosts; strict old validators reject
unknown manifest keys. No layout grants access to session data or custom code.

Only a click on the exact row from the last successful read sends its `onSelect`
and `itemId`. These are plugin-local messages, not host commands.
A callback still needs the existing permissions for any other work it performs.
Refresh, scope changes, selection changes and plugin/window reload invalidate
the grant. A hook that opens another session may finish normally; its reply
cannot update that new session. An action timeout is not proof that no side
effect occurred; do not retry automatically.

After a durable write, a process plugin may call
`pi.ui.refreshContextCard(cardId, sessionId)` with its own declared card and
the affected local session. This is a refresh hint, not a push payload or a
request to open the card. The host requires `ui.contextCards`, validates the
selected session and both project scopes, coalesces bursts, and drops hints
when the selection, registration, or scope no longer matches. The shell
pulls a fresh bounded snapshot; only newly admitted item IDs can qualify for
automatic reveal, which remains a shell decision.

## 1. Design principles

1. Small and stable
2. Permission-driven
3. Async-first
4. Auditable
5. Do not expose host internal objects

## 2. Runtime-injected object

Inside the plugin runtime, a global is available:

```ts
declare const pi: PluginHostApi;
```

## 3. API overview (MVP)

> Status legend: every section below is **shipped** and enforced by
> `PluginRuntime` unless its heading or text says **Planned**. A planned
> surface is documented ahead of implementation so plugin authors can see the
> direction; it throws `UNSUPPORTED` until it lands (see §9 for the
> per-surface list).

### app
```ts
pi.app.getVersion(): Promise<string>
pi.app.getLocale(): Promise<string>
pi.app.getAppearance(): Promise<PluginAppearance>
pi.app.setTheme(themeId: "system" | "light" | "dark" | `plugin:${string}`): Promise<void>
```

`app.getAppearance` returns the appearance the host is currently showing so a
plugin (or its panel) can mirror the app's language and color mode exactly:

```ts
type PluginAppearance = {
  theme: string        // raw preference: "light" | "dark" | "system" | "plugin:<pluginId>:<themeId>"
  base: "light" | "dark" | "system"  // palette the preference resolves to
  locale: string       // active language tag (e.g. "en", "zh-CN")
  fontScale?: number   // host Appearance type scale (1 = default); absent on older hosts
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null
}
```

Panels read the same value through the bridge channel `app.getAppearance` and
receive live updates on the `appearance:changed` event (below). Plugin processes
receive the same event on `pi.events`. On hosts older than the channel, the call
rejects with `UNSUPPORTED`; panels should fall back to the OS preference and
their own in-panel choice.

`fontScale` is the host's Appearance type scale (D343 / ADR 0180). A docked
plugin view page is already zoomed by that factor by the host, so a plugin must
**not** multiply its CSS font sizes or page zoom by it — the same content would
be scaled twice. Read it only where the surface needs a number instead of CSS:
canvas, PDF, image, or another non-CSS coordinate space.

`app.getLocale` is the same language tag as `getAppearance().locale`. Plugin-owned
UI (panels, views, widgets, settings destinations, toasts, runtime command titles)
localizes from this value. The host does not grow `{ en, "zh-CN" }` maps on more
contribution fields; generated `contributes.settings` titles stay plain strings
(ADR 0280). Host-owned identity (`manifest.i18n`) and already-shipped chrome
labels (`ui.title`, view titles, destinations) keep their existing contracts
(ADR 0267, ADR 0082).

`app.setTheme` (requires `ui.theme`, ADR 0260) applies the app theme
preference the Settings picker writes. It accepts a built-in preference or a
currently registered plugin theme id; unknown ids reject with
`INVALID_ARGUMENT`. The host persists `AppSettings.theme`, refreshes native
chrome / panel appearance, and emits `settingsChanged` to the renderer.

### themes (requires `ui.theme`)

Runtime registry for the calling plugin's own themes. Works in production
without unload/reload (ADR 0260).

```ts
pi.themes.upsert(input: {
  id: string;           // local id, same rules as contributes.themes[].id
  label: string;
  base: "light" | "dark";
  css: string;          // sanitized with sanitizeThemeCss
}): Promise<void>

pi.themes.remove(themeId: string): Promise<void>
pi.themes.list(): Promise<Array<{ id: string; themeId: string; label: string; base: "light" | "dark" }>>
```

- Full ids are namespaced `plugin:<pluginId>:<themeId>`.
- `upsert` of an existing id replaces label / base / css.
- There is no per-plugin theme count cap; the CSS size cap and sanitizer still apply.
- After upsert/remove the host emits `pluginChanged` (`reason: "themes"`) and
  refreshes panel appearance, so an updated **active** theme restyles immediately.

### plugin
```ts
pi.plugin.getId(): string
pi.plugin.getManifest(): PluginManifest
pi.plugin.getSettings(): Promise<Record<string, unknown>>
pi.plugin.setSettings(partial: Record<string, unknown>): Promise<void>
pi.plugin.getDataPath(): Promise<string> // plugin-private directory
```

The installed Plugins page renders every `contributes.settings` field and
persists edits in the plugin's private settings file. Supported generated
controls are `string`, `number`, `boolean`, `select`, `json`, and `shortcut`.
Generated `title` / `description` / `enum[].label` are author-language strings;
the host does not resolve locale maps on them. A plugin that needs a localized
settings surface uses its own panel/view and reads `pi.app.getLocale`.
The data-only `scenicThemes` contribution has a host-rendered Settings surface;
`settingsDestinations` is not an implemented public contribution (ADR 0287).
Shortcut settings are plugin-local: they invoke the declared
`command` only while the PI-Desktop app window is focused and while the plugin's
activation scope matches the current project. They are never registered as
OS-global shortcuts in this release. The host emits `plugin:settingsChanged`
after a user edit so a plugin can refresh in-memory configuration.

### commands
```ts
pi.commands.register(def: {
 id: string
 title: string
 keywords?: string[]
 run: () => Promise<void> | void
}): Promise<void>

pi.commands.unregister(id: string): Promise<void>
```

Command IDs are stored as supplied; the host does not add a prefix. Use a
plugin-specific namespace to avoid collisions. A plugin may replace its own
command, but registering an ID owned by another loaded plugin rejects with
`CONFLICT`. Unregistering another plugin's command rejects with
`PERMISSION_DENIED`. Unregistering an absent ID succeeds without changes.
Disabling or unloading a plugin removes its commands and releases their IDs.

### Renderer slots (`renderer.extension`)

`pi.slots.register` returns an idempotent callable disposer. The optional `id`
is unique among the plugin's live registrations (1–80 ASCII letters, digits,
dots, underscores or hyphens). A component registration supplies exactly one
of `component` or `load(signal)` returning a promise for the component function.
One registration shares its first load across all mounts. Errors stay local;
tool and code outlets keep the host fallback while pending or failed.

- `order` is a safe integer, default 0. Lower values come first, ties retain
  registration order. `handle.update({ order, when, visibility })` changes only
  supplied options, without changing identity. Dispose and re-register to
  change a key, component or position. Trigger providers have no such options.
- Only `userAction`, `assistantAction` and `entryExtra` accept `when`. The host
  tests the conjunction of optional `sessionId`, `messageId` (nonempty strings),
  `hasAttachments` and `hasCode` (booleans) before mounting. `hasCode` detects
  a triple-backtick or tilde fence at a line start with up to three spaces,
  not inline code. No plugin predicate runs and attachments are not passed.
- `visibility: "mounted"` is the default. `"visible"` unmounts outside the
  viewport margin or when the transcript pane hides. Local state can reset.
- `pi.slots.batch(fn)` coalesces notifications during synchronous work, including
  nested calls. It neither rolls back changes nor waits across `await`.
- `pi.slots.createScope()` returns `{ signal, add, dispose }`. `add(cleanup)`
  returns an early release. Disposal aborts the signal, then runs remaining
  cleanups once in reverse order. Dispose in the component's effect cleanup;
  renderer teardown is a backstop, not a substitute for that cleanup.
- `composerTrigger.items(query, signal)` gets a cancellation signal. Replacing
  the query, losing the provider or timing out invalidates late answers. Old
  one-argument providers still work.

See [manifest §3.3](02-plugin-manifest-schema.md) for data-only controls and
module activation, and [the author guide](../../plugin-development.md) for examples.

### Composer text transforms (`composer.transform`)

A plugin may contribute explicit, user-invoked text actions through
`manifest.contributes.composerTransforms`. A non-empty contribution requires
the `composer.transform` permission. The host only lists actions from a loaded
plugin whose permission is currently granted; the manifest supplies the action
title and optional undo title.

```ts
type PluginComposerTransformInput = {
  id: string;
  text: string;
  modelKey?: string; // current Composer provider/model key; no credentials
};

type PluginModule = {
  onComposerTransform?: (
    input: PluginComposerTransformInput,
  ) => Promise<string> | string;
};
```

The callback receives only the draft text and optional model key. It does not
receive a session id, transcript, or separate attachment and file-reference
metadata. The host removes inline file-reference tokens before dispatch and
restores them after success.
The callback returns a string; input and output are each capped at 100,000
characters and the call uses the 110-second plugin-tool timeout. The host
rechecks the plugin load, declaration, and grant, and audits both outcomes.
Composer discards results that arrive after an edit, send, or session switch and
provides one-step undo after success. A plugin that makes a model request
separately declares the permissions required by that API, such as
`agent.complete` and `models.list`.

```json
{
  "permissions": ["composer.transform"],
  "contributes": {
    "composerTransforms": [
      {
        "id": "enhance",
        "title": { "en": "Enhance prompt", "zh-CN": "增强提示词" },
        "undoTitle": { "en": "Undo", "zh-CN": "撤销" }
      }
    ]
  }
}
```

### Composer suggestions (`composer.suggest`)

A plugin may offer one short line for the Composer of the session the user is
looking at. It is drawn in the placeholder layer while the draft is empty, the
user takes it with `Tab` or drops it with `Esc`, and typing drops it too. It is
never a message, never a bubble, and the plugin cannot send it.

```ts
pi.composer.suggest(input: {
  sessionId: string;  // the session from session:turnEnded
  turnId?: string;    // the turn the text answers; an overtaken turn is refused
  text: string;       // one line; folded and cut at 200 characters
  ttlMs?: number;     // default 120000; clamped to 1000..600000
}): Promise<{ shown: true } | {
  shown: false;
  reason:
    | "session-not-visible" // that session is not on screen
    | "draft-not-empty"     // the user has text or an attachment in the draft
    | "stale-turn"          // the session ran a newer turn
    | "replaced"            // a newer suggestion took the slot first
    | "unsupported";        // no window, no composer, or no answer in time
}>

pi.composer.clearSuggestion(input?: { sessionId?: string }): Promise<{ ok: true }>
```

Both calls need `composer.suggest`. A place that will not show the line is not
an error: the call resolves `{ shown: false, reason }` so a plugin can log the
miss and decide whether to spend another completion. Malformed input (an empty
`sessionId`, text with nothing visible in it, a non-numeric `ttlMs`) throws
`INVALID_PARAMS` like every other host API, and a missing grant throws
`PERMISSION_DENIED`.

The host shows a suggestion only when all of the following hold, and checks
them again on every change: the named session is the one on screen, the draft
is empty (no text and no attachment), the named turn is still the session's
newest turn, and a composer is mounted and taking input. One suggestion exists
per session; a newer offer replaces it and answers the superseded caller with
`replaced`. The line is cleared by: any draft change (typing, pasting, an
attachment, `composer.insertText`, `composer.replaceDraft`), a send, a session
switch, a new turn starting, the plugin unloading or being disabled,
`pi.composer.clearSuggestion`, a renderer reload, a window close, and the
suggestion's own lifetime running out. Taking it (`Tab`) puts the text in the
draft with the caret at the end and keeps any attachment already staged.

The call is audited with the plugin id, the session, and whether the line was
shown. A plugin that generates the text with a model also declares that API's
permissions, such as `agent.complete` and `models.list`.

```js
pi.events.on("session:turnEnded", async (event) => {
  if (event.reason !== "completed") return;
  const active = await pi.session.getActive();
  if (active?.sessionId !== event.sessionId) return;
  const text = await writeNextLine(active); // the plugin's own model request
  if (!text) return;
  await pi.composer.suggest({
    sessionId: event.sessionId,
    turnId: event.turnId,
    text,
  });
});
```

For grouped offers, check `await pi.app.getCapabilities?.()` for
`composerSuggestionCandidates`. Both new calls use the same `composer.suggest`
grant. Probe before generating so an inactive, nonempty, or stale Composer
does not consume a completion. The probe never returns draft text.

```js
pi.events.on("session:turnEnded", async ({ sessionId, turnId, reason }) => {
  if (reason !== "completed") return;
  const target = await pi.composer.getSuggestionTarget({ sessionId, turnId });
  if (!target) return;
  const candidates = await writeFollowUps(sessionId); // one call, up to 3 lines
  if (candidates.length) await pi.composer.suggestCandidates({ target, candidates });
});
```

The opaque target belongs to the plugin, session, turn, and Composer revision.
Revisiting the session or clearing text after an edit cannot restore an old
target. Up to three folded, bounded, distinct candidates share one slot and
lifetime; a newer offer replaces the group. With more than one candidate,
arrow buttons or Up/Down cycle it. Autocomplete and IME keep key ownership;
Tab fills only the selected text and Escape dismisses the group. A single
candidate does not take the history keys. Candidates cannot send messages.

### Session-retained suggestions (`composer.suggest`)

If `composerSessionSuggestions` is true, opt in at the probe, not at delivery:

```js
const target = await pi.composer.getSuggestionTarget({ sessionId, turnId, retainForSession: true });
if (target) {
  const candidates = await writeFollowUps(sessionId);
  if (candidates.length) await pi.composer.suggestCandidates({
    target, candidates, controls: { navigate: true, regenerate: true },
  });
}
```

Only a visible, empty draft can issue a target. Unlike the ordinary target,
this single-use target can deliver within 60 seconds after issuance even if
the session is no longer selected. `ttlMs` bounds delivery, not the lifetime
of an accepted retained group. An inactive delivery returns `shown: false`,
`reason: "session-not-visible"`; do not retry on activation. At most 64
sessions are retained in renderer memory. Changing the project or draft,
starting another turn, accepting, dismissing, clearing, disabling or reloading
invalidates the corresponding group. A session hop alone preserves its index.
`clearSuggestion({ sessionId })` targets one session; `clearSuggestion()`
invalidates all offers and pending targets owned by the calling plugin.

Both `controls` flags default to false. `navigate` requests the left
`composerControl` slot's previous/accept/next group (accept only for a single
candidate). `regenerate` independently requests a refresh button. The owner
receives `composer:suggestionRegenerate` with `{ sessionId, turnId, requestId }`.
Probe again with `retainForSession: true` and `replaceRequestId: requestId`
before generating. A stale request returns no target. Only successful delivery
replaces the group. No `renderer.extension` grant is needed.

### speech (`speech.adapter.register`)
```ts
pi.speech.registerAdapter(adapter: {
  protocol: string
  label: string
  roles: Array<"transcribe" | "synthesize">
  handle: (input) => Promise<{ kind: "text"; text: string } | { kind: "audio"; mimeType: string; data: string } | { kind: "http"; call: SpeechHttpCall }>
}): Promise<void>
pi.speech.unregisterAdapter(protocol: string): Promise<void>
```

The handle stays in the plugin process. Built-in protocol ids `openai_audio`
and `openai_chat_audio` are reserved. HTTP plans are executed by the host with
the bound provider key and must stay on that origin.

### ui

```ts
pi.ui.openPanel(options?: { title?: string }): Promise<void>
pi.ui.closePanel(): Promise<void>
pi.ui.showToast(message: string, level?: "info"|"warn"|"error"): Promise<void>
pi.ui.notify(input: { title: string; body?: string }): Promise<void>
pi.ui.getNotificationPermission(): Promise<PluginNotificationPermission>
pi.ui.requestNotificationPermission(): Promise<PluginNotificationPermission>
pi.ui.showNativeNotification(input: {
  title: string
  body?: string
}): Promise<{ shown: boolean; permission: PluginNotificationPermission }>

type PluginNotificationPermission = "granted" | "denied" | "unknown" | "unsupported"
```

`ui.notify` remains an in-app Toast. Native delivery is opt-in through
`ui.showNativeNotification` and is guarded by the same manifest `notify`
permission. `requestNotificationPermission` performs the platform-native
permission probe by showing a short confirmation notification; Electron does
not expose a cross-platform read-only notification permission API, so
`unknown` is returned before the first probe and when the operating system does
not report a result. Native delivery is best-effort: an OS policy may suppress
the banner without changing the durable task notification inbox. Clicking a
delivered plugin notification restores and focuses the main window, but never
activates a session or creates a durable task notification.

`pi.ui.revealView` shows one of the plugin's own `contributes.views` — a work
panel view in the work panel of a session, or a sidebar view as its center page
(§6.0), which is the supported replacement for reaching into the host's own
navigation:

```ts
pi.ui.revealView(input?: {
  viewId?: string   // one of contributes.views, either placement
  location?: string // the same opaque subject a work panel view receives
  sessionId?: string // the session whose panel shows it; defaults to the active one
}): Promise<void>
```

Requires `ui.view`, like the view itself. Naming `viewId` may select either
placement; omitting it keeps the work panel rule first — one work panel view is
named even beside sidebar pages — and falls back to the plugin's sole sidebar
page when it declares no work panel view. The host refuses a `viewId` that
names no declared view (`NOT_FOUND`) and a call that names none beside several
views (`INVALID_ARGUMENT`). `location` is capped at 8 KiB and applies to both
placements: a sidebar reveal forwards it to the page the same way a work panel
view does.

A work panel reveal behaves as before. `sessionId` is compared with the session
the user is looking at: a session that is no longer the active one rejects with
`INVALID_ARGUMENT` instead of opening a tab nobody is watching, and a work panel
reveal made with no active session rejects the same way. The tab belongs to the
shell — the plugin names the view and the subject, the shell opens and focuses
it — so the `location` still travels through `piViewOpen` / `view:open` and a
live view is never reloaded.

A sidebar view is a navigation destination, and opens like a work panel view:
from the plugin process, its panel or view bridge
(`window.pluginBridge.invoke("ui.revealView", { viewId })`), or a renderer
slot, with no gesture required. A trusted user gesture — a real input event
handled in the current task, forwarded by the panel preload, the panel invoke
relay, or a renderer slot call — raises the main window through the same
lifecycle path `session/open` uses before the reveal is delivered. A timer,
background refresh, synthetic event, or plugin-process call without a
validated gesture token still navigates to the page, but stays focus-neutral
and never steals focus. A global sidebar page needs no active session; the
shell opens it through the same route as its sidebar entry (history, focus and
stale-view guard), and a project- or session-scoped page follows the current
project or conversation, never one the plugin names. A named `sessionId` that
is no longer the active session still rejects with `INVALID_ARGUMENT`, the
same as a work panel reveal.

`pi.ui.openPanel()` opens a separate window, `pi.browser.reveal()` activates the
Browser, and `pi.fs.openDefault` / `pi.fs.reveal` hand a file to the operating
system; none of them is this.

### project (requires `project.create`)

```ts
pi.project.create(input: { path: string }): Promise<{
  projectId: number
  path: string
  name: string
}>
```

This creates or reuses a durable host project record without changing the
active workspace. The returned `projectId` may be passed explicitly to
`pi.session.import()` or an item in `pi.session.importBatch()`. The plugin must
hold `project.create` when it supplies a project id. Omitting `projectId` keeps
the imported session unbound; `projectPath` remains historical source metadata
and never creates a project by itself.

### projects / workspace / fs
```ts
pi.projects.list(): Promise<PluginProjectInfo[]>

type PluginProjectInfo = {
  projectId: string; // Base-10 projects.id, no prefix; stable for this row's lifetime.
  name: string;
  primaryPath: string;
  roots: Array<{ path: string; name: string; primary: boolean }>;
}

pi.workspace.get(): Promise<{
  path: string;
  name: string;
  projectId?: string;
  roots?: Array<{ path: string; name: string; primary: boolean }>;
  remote?: { path: string; readOnly: true }; // SSH projects only, see below
} | null>

pi.fs.readText(pathFromRoot: string): Promise<string>
pi.fs.stat(pathFromRoot: string, grantId?: string): Promise<{
  size: number;
  mtimeMs: number;
}>
pi.fs.readRange(
  pathFromRoot: string,
  byteOffset: number,
  length: number,
  grantId?: string,
): Promise<{ bytes: Uint8Array; totalSize: number }>
pi.fs.readPreview(pathFromRoot: string, options?: { workspacePath: string }): Promise<{
  kind: "text" | "image" | "binary" | "tooLarge"
  content?: string     // UTF-8 when kind is "text"
  dataUrl?: string     // data URL when kind is "image"
  size: number
  mtimeMs?: number     // Remote previews include the Host's file timestamp.
}>
pi.fs.openDefault(pathFromRoot: string): Promise<void>
pi.fs.openInBrowser(pathFromRoot: string): Promise<void>
pi.fs.reveal(pathFromRoot: string): Promise<void>
pi.fs.writeText(pathFromRoot: string, content: string): Promise<void>
pi.fs.glob(pattern: string): Promise<string[]>
pi.fs.list(pathFromRoot: string, options?: { workspacePath: string }): Promise<Array<{
  name: string;
  path: string;        // root-relative, usable directly with readText / list
  isDirectory: boolean;
  size?: number;       // files only
  mtimeMs?: number;    // files only; Unix epoch milliseconds
}>>
pi.fs.remove(pathFromRoot: string): Promise<void>
pi.fs.requestDirectory(): Promise<{ path: string; name: string } | null>
```

`projects.list` returns one entry per durable `projects` row, including rows
without a group, ordered by `lastOpenedAt` descending (numeric id ascending on
ties), independently of pinning. `projectId` is the base-10 database primary key
without a prefix, always non-empty and stable across rename and restart while
that row exists. It is distinct from the optional **group** id reported by
`workspace.get`; it is the string form of `project.create`'s numeric project id.
`name` uses the matching primary group's display name, falling back to the row's
name. `primaryPath` is that row's path. `roots` always starts with that path marked
primary, followed by any additional roots of the group whose primary matches
the row, in group order. Secondary-folder rows keep their own identity and
single root. Group lookup failure falls back to single roots; unavailable or
failed project lookup returns `[]`, with a host diagnostic. A result from a
replaced or stopped Host is discarded. Remote identities remain opaque
`remote-project:` paths; no Host keys or credentials are returned.

This read-only metadata needs no permission and is also available through the
panel bridge channel `projects.list`. It never creates, opens, switches, or
grants access to a project. Filesystem and session permissions are unchanged.

`workspace.get` uses the same trusted tool-session project as workspace-rooted
filesystem calls (ADR 0266). A background session therefore receives its own
`path`, `name`, `projectId`, group `roots`, and remote metadata even when another
project is visible or no project is selected. Tool arguments do not select a
workspace or impersonate a session. Panel calls and untracked sessions retain
the visible-workspace fallback; `workspace:changed` continues to describe that
visible workspace, so a background tool's pull can intentionally differ from
the foreground event.

Group metadata is resolved from the host-owned group snapshot for the selected
path. An older metadata provider that answers for a different path is discarded
in favor of the session's `{ path, name }`, without copying another group's
roots or remote identity. The existing return shape, SDK method, permissions,
and storage schema do not change. Absolute `openDefault`, `openInBrowser`, and
`reveal` requests use the same invoking project's registered roots.

`fs.readPreview` classifies one existing readable file for in-app display. It
uses the same `fs.read` checks as `fs.readText`, rejects directories, and
returns `text` (capped at 512 KiB), `image` (capped at 5 MiB, as a data URL),
`binary`, or `tooLarge`. The plugin never receives an absolute path.

For an SSH project, `workspace.get` preserves the opaque `remote-project:`
identity and adds `remote: { path, readOnly: true }`; `remote.path` is a display
path, never a local filesystem root. `fs.list` and `fs.readPreview` route these
roots through the paired owner Host's optional `workspacePluginFiles`
capability. The Host enforces canonical containment, protected paths, credential
denials and the plugin's declared scope. The root must be below the Host's folder
picker browse root or exactly match a canonical project root registered on that
Host. Other filesystem channels remain local and reject opaque remote roots. A
missing capability reports `HOST_VERSION_MISMATCH`; no request falls back to the
Desktop filesystem.

The optional `workspacePath` must equal the workspace identity captured by the
view. A mismatch reports `WORKSPACE_CHANGED`. All reads capture their root
before awaiting, including calls without this option, and discard results after
a root change, remote binding replacement or plugin unload. See
[the decision](/adr/plugin-remote-workspace-reads).

`fs.openDefault` opens one existing file with the operating system's default
associated application. It uses the same `fs.read` root, symlink, protected-path,
deny-list, and scope checks as `fs.readText`; directories are rejected. The host
audits the operation. A path is root-relative by default, and an absolute path is
accepted only by `fs.openDefault`, `fs.openInBrowser`, and `fs.reveal` (no other mode takes one) when it lies
inside a registered folder root of the open project — which then becomes the
containment base for the request (ADR 0249 §5, ADR 0264). That is the shape a view
uses to name a file in a project folder other than the primary one.

`fs.openInBrowser` opens one existing `.html`, `.htm`, or `.xhtml` file in a new
resource tab in the active local session's bundled work-panel Browser. It uses
the same `fs.read` root, symlink, protected-path, deny-list, and scope checks as
`fs.openDefault`; directories and other file types are rejected. An absolute
path is accepted only when it lies inside a registered folder root of the open
project, with the matched folder as the containment base. The Browser plugin
must be enabled. This host-mediated preview does not grant `browser.cdp` or expose
Browser actions or page contents to the caller. The Browser itself retains its
existing local-file navigation policy (ADR 0328).

`fs.reveal` reveals one existing readable file in the operating system's file
manager and selects it when the platform supports that behavior. It uses the
same `fs.read` checks, rejects directories, and audits both success and failure.
It takes a path exactly as `fs.openDefault` does: root-relative by default, and
absolute when the file lies inside another registered folder root of the open
project (ADR 0264).

`fs.stat` returns the size and modification time of one existing readable file
without loading its contents. `fs.readRange` returns at most 8 MiB of bytes and
the total file size. Both use the same root, symlink, protected-path, deny-list,
scope, consent, and audit gates as `fs.readText`; offsets and lengths are
non-negative safe integers. An offset at or beyond EOF returns an empty byte
array. A `grantId` is only valid for a host-issued dropped-file grant and then
requires the matching absolute path.

Paths are relative to the mode's root — the workspace, or the directory the user
picked through `requestDirectory()` when the mode declares
`root: "userSelected"`. Which paths each mode may reach comes from `manifest.fs`;
anything outside it prompts the user, and the credential deny-list overrides both
(see [04-plugin-security.md](04-plugin-security.md) §6). `remove` is
non-recursive and moves the path to the OS trash.
Under the `workspace` root, paths are relative to the project of the tool session
that invoked the call, falling back to the visible workspace for a panel call,
which has no tool session (ADR 0266).

`glob` walks the current root without blocking the main process on directory
and file metadata reads. It returns at most 500 matches. If the plugin
unloads or its workspace changes during the scan, the host rejects the
request rather than returning a partial or stale result.
Its `fs.glob` audit entry also records `durationMs`, `directories`, `entries`,
`skippedDirs`, and `truncated` alongside the pattern and match count, never
matched file names.

`list` returns one directory's entries, name-sorted, so a plugin can walk a tree
lazily instead of pulling a whole-repo `glob` and reassembling it. It applies the
same guards as `glob`, because a listing is a read: files outside the declared
read scope are omitted, denied names and protected paths are omitted, and heavy
directories (`node_modules` and friends) are skipped. Directories are always
returned so a narrow scope still yields a navigable tree, and at most 1000
entries come back per call.

### agent
```ts
pi.agent.registerTool(tool: {
 name: string
 description: string
 risk: "low"|"medium"|"high"
 schema: unknown
 planSafeActions?: readonly string[]
 execute: (args: unknown, ctx?: PluginToolExecContext) => Promise<unknown> | unknown
}): Promise<void>

pi.agent.unregisterTool(name: string): Promise<void>
```

Plugin tools are hidden and denied in Plan/Goal by default. A runtime tool
registration may opt in with non-empty `planSafeActions`; only an `args.action`
in that list may execute in those modes. The list is checked against the schema's
action enum when present. Keep the manifest descriptor and runtime registration
in sync: the runtime registration drives the executable tool. Risk `low`, session
grants, and `auto` do not substitute for the declaration. Host policy and the
plugin runner both check it; a disallowed runner action is `PERMISSION_DENIED`.
The declaration is an author assertion of read-only behavior, not a side-effect
sandbox (ADR 0211).

```ts
type PluginToolExecContext = {
 sessionId?: string
 turnId?: string
 agentId?: string
 toolCallId?: string
 mode?: "agent" | "plan" | "goal"
 /** Executor model for this session, `providerId/modelId`. Configuration, not transcript. */
 modelKey?: string
 thinkingLevel?: ThinkingLevel
 signal?: AbortSignal
 log: (msg: string) => void
}
```

For managed tool calls, `sessionId` and `turnId` identify the root session and
originating turn, matching `session:turnStarted` and `session:turnEnded` (§5).
A background Task can call tools after that turn ends. Its `agentId` is the
existing delegation ID for this run, not a role name or a stable identity across
resumes. Root calls have no `agentId`. `toolCallId` identifies this runtime tool
call, not the parent Task call, plugin invocation, or transport request.

These identifiers come from the host, never from tool arguments. Treat missing
IDs as unavailable on older hosts or outside managed dispatch. Correlation
does not grant session access or event subscriptions: `session:turnStarted`
requires `session.observe` and project scope; `session:turnEnded` needs no
additional permission.

`PluginToolExecContext.mode` is the Host-resolved plugin policy, not the
Composer selection. Agent and built-in PTC both deliver `agent`; PTC changes
how the call is made, not the plugin's privileges. A contract call gets `plan`
or `goal`, including `plan` for a custom contract. A plugin cannot infer that
a call was direct from `mode === "agent"`. Host approval, project scope and
the plugin's own authorization checks still apply to every call.

### models (requires `models.list`)
```ts
pi.models.list(): Promise<PluginModelInfo[]>

type PluginModelInfo = {
  key: string                 // `${providerId}/${modelId}` — first slash splits
  providerId: string
  providerName: string
  modelId: string
  label: string
  alias?: string
  availableForSubagents?: boolean
  isDefault?: boolean
  supportsReasoning: boolean
  thinkingLevels: ThinkingLevel[]
}
```

Only enabled, authenticated provider rows are returned (API key, OAuth, or
`authKind: "none"`). No secrets. `models.list` is also a panel-bridge channel
so a picker page can populate itself. When the host transport is unavailable,
the call returns an empty list instead of warning (D080).

### Provider entries in Add Service

The Host exposes unconfigured, manifest-declared API-key providers in Settings
→ Models → Add Service. This is a data-only projection of
`contributes.providers`; plugins do not register chooser entries at runtime and
receive no API key. `category` groups the entries and may be a plain string or
an `{ en, "zh-CN" }` label. The Host saves the key in its existing encrypted
provider secret store. A configured row remains in the provider list and is
hidden from Add Service. The `provider.register` grant is sufficient; there is
no additional permission or plugin API method.

Tiles show the provider name only. Optional `description` copy appears as a
single-sentence tooltip on hover or keyboard focus; search also checks the
description. The selected key form shows the endpoint and plugin name for a
final destination check before saving.

A provider may declare an empty `models` list only when it is API-key based and
has a `baseUrl`. After the user saves a key, the Host requests that endpoint's
model list and caches the answer. The cached models are available to the
plugin-owned row, whose manifest continues to own its endpoint and other
provider fields. If discovery returns no models, the key remains saved and the
user can retry from the provider's model controls. Provider count is not capped
per plugin; the package's existing size limit bounds the manifest.

### provider OAuth (requires `provider.oauth`)

An OAuth provider contribution needs both `provider.register` and
`provider.oauth`, a `baseUrl`, and an `onProviderOAuth` export from the plugin's
main module. The host invokes the hook only for a declared contribution:

```ts
type PluginProviderOAuthRequest = {
  operation: "login" | "refresh"
  providerId: string       // plugin-local contribution id
  loginId?: string         // login only; pass to prompt/notify
  credential?: PluginProviderOAuthCredential // refresh only; this provider's credential
}

type PluginProviderOAuthCredential = {
  accessToken: string
  refreshToken?: string
  expiresAt?: number       // Unix epoch milliseconds
  accountLabel?: string
  headers?: Record<string, string>
}

type PluginProviderOAuthContext = { signal: AbortSignal }

onProviderOAuth(request, { signal }): Promise<PluginProviderOAuthCredential>
```

During login, return the credential after the user authorizes it. During
refresh, the host passes the current credential to the same callback; return the
updated credential. The host encrypts it under the provider row's OAuth secret
reference and serializes refreshes. A callback can access only its own
contribution's credential. The host sends the resolved access token to the
Agent Runtime per request; refresh tokens never reach the renderer or Agent
Runtime. One account is stored for each provider contribution; sign out clears
that credential while the manifest-owned provider row remains.

The plugin can use host-owned login UI without opening its own window:

```ts
if (!request.loginId) throw new Error("loginId is required for sign-in")
const loginId = request.loginId

await pi.providers.oauth.notify(loginId, {
  kind: "deviceCode",
  userCode,
  verificationUri,
  intervalSeconds,
  expiresInSeconds,
})

const code = await pi.providers.oauth.prompt(loginId, {
  type: "secret",
  message: "Enter the verification code",
})
```

`prompt` supports `text`, `secret`, `select`, and `manual_code`. `notify`
supports non-secret `info`, `authUrl`, `deviceCode`, and `progress` events; the
host opens valid HTTP(S) authorization URLs and reports whether the browser
opened. The callback context signal is aborted when the user cancels, the plugin
unloads, or the host call times out. OAuth token requests still require
`net.fetch` and the manifest's `net.domains` when they use the host network API.
This permission does not grant a general host secret API. Plugin entry code is
not an OS sandbox and can use raw Node APIs, so grant it only to code you trust.

### session (requires `session.read`)
```ts
pi.session.getLlmContext(): Promise<PluginLlmContext>

type PluginLlmMessage = {
  role: "user" | "assistant" | "tool" | "system"
  content: string
  toolName?: string
}

type PluginLlmContext = {
  sessionId: string
  modelKey: string | null
  thinkingLevel?: ThinkingLevel
  messages: PluginLlmMessage[]
  truncated: boolean
}
```

The plugin cannot pass a session id. Identity is the in-flight `plugins.execute`
session (D333 / D336). Calling this outside a tool execution fails with
`INVALID_ARGUMENT`. Subagent rows are omitted. An in-flight call of the
plugin's own tool is stripped from the tail. A compaction summary replaces
pre-checkpoint history. Combined content is capped at 200k characters.

### Session artifacts (local, selected session only)

`pi.session.artifacts` is optional on older hosts. A process or docked view
reads `session.getActive()` first. Every artifact operation requires
`expectedSessionId`, an assertion about the selection, never a lookup key.
Unknown fields, including `sessionId`, paths and destinations, are invalid.
The host checks the plugin instance, current grants, project, host generation
and selection revision across asynchronous boundaries, including A → B → A.
After a selection change, discard the list, version IDs and preview together.

- `list({expectedSessionId, recentTurns?, limit?, beforeRevision?})` requires
  `session.artifacts.read`. See the [Host page and version fields](../03-runtime/06-host-rpc-protocol.md#session-artifacts-local-host-only).
  Native and declared paths are absolute; command outputs are relative to
  their execution directory. Paths are display data, not read capabilities.
- `reveal({expectedSessionId, versionId})` uses the same grant. The host
  resolves the original and reveals it without opening or returning its path.
- `preview({expectedSessionId, versionId})` additionally requires
  `session.artifacts.preview`. Returns `{base64}` or `{unavailable}`. Never
  treat an untrusted snapshot as executable HTML or as current disk contents.
- `saveAs({expectedSessionId, versionId})` requires both grants. The system
  dialog proposes the stored basename. A cancelled dialog returns `{saved:false}`;
  otherwise the host creates a new copy from verified bytes, never replacing
  an existing file. An unavailable snapshot, `exists` or `saveFailed` is explicit.
- `session:artifactsChanged` carries only `{sessionId, revision}` after commit,
  including background settlement. It requires the read grant, the current
  session and project scope. It reaches processes and docked views, not detached
  panels. Requery on activation or turn completion too: empty rounds matter.

### Active session directory (workspace `fs.read`)

`await pi.session.getActiveDirectory?.()` returns `{ sessionId, projectPath,
path }` for the selected local Desktop session. `path` is its absolute scratch
directory, created on demand only while the session still exists with the
same project binding. `projectPath` remains null for temporary chats.
This process API takes no target id. Older hosts omit the method. Refresh on
`session:activated`; compare the returned identity before using cached state.
No selection, a native or remote session, stale selection, missing metadata or
an unsafe directory yields null. A missing workspace read grant or inactive
plugin is refused. Unexpected I/O or RPC errors reject the call.

Discovery is metadata only: neither `workspace.get()` nor project roots,
`pi.fs` containment, permissions, or session cleanup change. Do not persist the
directory as a project or infer another session's path from it.

### session follow (no extra permission)

The selected session is what the user is looking at, and the host already shows
it; following it needs no permission, the same way `workspace.get` reports the
open folder.

```ts
pi.session.getActive(): Promise<PluginActiveSession | null>

type PluginActiveSession = {
  sessionId: string
  projectPath: string | null   // working directory of the session's project
  activeTurn: { turnId: string; startedAt: number } | null
}
```

It takes no session id: the host reports the selection instead of letting a
plugin address a session the user is not looking at. A plugin whose activation
scope does not match the project on screen gets `PERMISSION_DENIED`, the same
answer `pi.ui.revealView` and the view IPC give, so a project-scoped plugin never
learns which session another project has open. `null` means home, the
Settings page, or no chat session selected. `activeTurn` names the durable host
turn that session is running, and is `null` while the session is idle, so a
plugin does not have to infer a running task from the previous turn's end event
or from draft changes. `startedAt` is the host clock in epoch ms at the moment
that turn opened.

A snapshot is a value, not a handle: the session can switch or finish between
two calls, so a plugin compares `sessionId` and treats a mismatch as "this
answer belongs to a session the user left". The `session:activated` event below
delivers the same payload whenever the snapshot changes, which is what makes
polling unnecessary. `session.getLlmContext` is a different capability: it is
scoped to the plugin's own in-flight tool call and cannot address the selected
session.
### session auto-title (requires `session.autoTitle`)

This capability is separate from `session.read`: it never exposes a transcript
window or arbitrary message lookup. It exists for plugins that generate a title
after a completed turn.

```ts
type PluginAutoTitleContext = {
  sessionId: string
  expectedTitle: string
  userPrompt: string // first user message, at most 1,000 characters
  assistantReply?: string // first assistant reply, at most 500 characters
  modelKey?: string // providerId/modelId from the session configuration
}

pi.session.getAutoTitleContext(input: {
  sessionId: string
}): Promise<PluginAutoTitleContext | null>

pi.session.setAutoTitle(input: {
  sessionId: string
  expectedTitle: string
  title: string
}): Promise<{ updated: boolean }>
```

Context is returned only for an active session whose title source is still
`default`. That source covers both a new session's placeholder and the
deterministic first-prompt fallback the core writes itself, so a plugin must
expect `expectedTitle` to be the current derived text rather than a localized
placeholder. The host does not return attachments, tool calls, later turns, or
the rest of the transcript. Title updates accept 1–80 Unicode code points and
use the exact `expectedTitle` as a compare-and-set; a manual rename or another
update makes the result `{ updated: false }`. Both methods require
`session.autoTitle`, which is high risk because the first-turn text can be sent
to a model by a plugin holding `agent.complete`.

### plugin-owned and host-wide sessions (requires the matching permission)

Plugins address sessions through two grants that share one set of verbs:

- `session.read.own` / `session.update.own` / `session.delete.own` — the
  ADR 0200 boundary: only sessions whose origin belongs to the calling plugin.
- `session.read.all` / `session.update.all` / `session.delete.all` — every live
  session, including the conversations the user created in this app (ADR 0340).

`.all` is a separate grant, never a widening of `.own`, so an existing install
keeps exactly the reach it was reviewed for. A manifest may declare both, and
`.all` wins. The Electron broker resolves the scope from the granted
permissions; a plugin never passes one, and a `scope` field in the payload is
dropped. Every call is audited with the scope that authorised it.

Import additionally requires the source to be declared in
`manifest.contributes.sessionSources`; the host supplies the localized source
label and generates the durable session and message ids. Imported sessions never
bind a workspace, provider, or model; they bind a project only when the caller
supplies an existing `projectId`. The original import values remain available in
`get().history`.

```ts
type PluginSessionSourceContrib = {
  id: string
  label?: string | { en: string; "zh-CN": string }
}

pi.session.import(input: {
  source: string
  externalId: string
  title: string
  projectId?: number | null // explicit id from pi.project.create; omitted is unbound
  projectPath?: string | null
  modelId?: string | null
  providerId?: string | null
  createdAt: string // strict RFC3339
  updatedAt: string // >= createdAt
  messages: Array<{
    role: "user" | "assistant" | "tool"
    content: string
    createdAt: string // monotonic within the session
    modelId?: string
    providerId?: string
    toolName?: string
    toolCallId?: string
    toolStatus?: "success" | "error"
    toolArgs?: unknown
    toolResult?: unknown
  }>
}): Promise<{ sessionId: string; imported: boolean; skipped: boolean }>

pi.session.importBatch(input: {
  source: string
  sessions: Array<Omit<PluginSessionImportInput, "source">>
  mode?: "skip" | "fail"
}): Promise<PluginSessionBatchImportResult>

// session.read.own or session.read.all
pi.session.list(input?: {
  limit?: number; cursor?: string; source?: string; updatedAfter?: string
}): Promise<PluginSessionListResult>
pi.session.get(input: { sessionId: string }): Promise<PluginSessionGetResult>
pi.session.listMessages(input: {
  sessionId: string; limit?: number; cursor?: string
  order?: "asc" | "desc"; contentLimit?: number
}): Promise<PluginSessionMessageListResult>

// session.update.own or session.update.all
pi.session.rename(input: { sessionId: string; title: string }): Promise<{ updated: boolean }>

// session.delete.own or session.delete.all
pi.session.delete(input: {
  sessionId: string; mode?: "trash" | "purge"
}): Promise<{ deleted: boolean }>

// Message-level writes exist only under `.all`: rewriting a transcript is never
// an imported-session operation.
type PluginSessionMessageInput = {
  id?: string // host-generated when omitted; a supplied id makes a retry a no-op
  role: "user" | "assistant" | "tool"
  content: string
  createdAt: string // monotonic within one call, newest last
  modelId?: string
  providerId?: string
  toolName?: string
  toolCallId?: string
  toolStatus?: "success" | "error"
  toolArgs?: unknown
  toolResult?: unknown
}

// session.update.all
pi.session.appendMessage(input: {
  sessionId: string; message: PluginSessionMessageInput
}): Promise<{ messageId: string }>
pi.session.replaceMessages(input: {
  sessionId: string; messages: PluginSessionMessageInput[] // at most 2,000
}): Promise<{ messageCount: number }>

// session.delete.all
pi.session.deleteMessage(input: {
  sessionId: string; messageId: string
}): Promise<{ deleted: boolean; deletedCount: number }>
pi.session.truncateFrom(input: {
  sessionId: string; fromMessageId?: string; keepCount?: number
}): Promise<{ keptCount: number; discardedCount: number }>
```

Import is idempotent on `(pluginId, source, externalId)`. `skip` batches
continue per item; `fail` batches validate and commit atomically. `trash` hides
the session while retaining its transcript and origin; `purge` removes both and
allows a later re-import. Reads, rename, and delete are scope-checked, and
undeclared sources fail with `PERMISSION_DENIED`. A session outside the scope is
reported as `NOT_FOUND`, never as a permission error, so a plugin cannot probe
for the existence of a row it may not see.

Non-imported sessions report their real shape instead of an import projection:
`originKind` is `"created"`, `source` is `"desktop"`, `externalId` is `null`,
`modelId` / `providerId` / `bound.model` come from the session row, and every
message carries `origin: "desktop"`. Imported sessions keep
`originKind: "imported"`, their declared source id, and `origin: "external"`.

When a session has an explicit project binding, `projectId` and
`bound.workspace` report that binding, and `get().projectPath` resolves the
bound project's current path. The original import `projectPath` remains in
`get().history`.

After a successful import, rename, delete, or message-level write, Electron main
emits one host-owned `sessionsChanged` event for the affected mutation, naming
the `sessionId` it touched so the shell can repaint an open transcript. The
renderer refreshes its authoritative session list and the Projects page
refreshes its durable project index from that list. Plugins do not emit or
coordinate this event themselves. A project created through this API is not
automatically opened as a sidebar tab, preserving the existing closed-project
behavior.

`rename` claims the manual title source, so an installed `session.autoTitle`
plugin cannot replace a title this plugin — and therefore the user — chose.

The host enforces a 2,000-message/session, 100-session/batch, 512 KiB/message,
256 KiB/tool-value, 32 MiB/payload, and JSON-depth-8 limit. Import is limited
to 10 calls/minute plus 5 batch calls/minute per plugin; delete is limited to
20 calls/minute; the four message-level writes share a 60 calls/minute budget.
Tool `__pi*` and `piDesktop.*` object keys are removed before storage.

Every message-level rewrite is refused with `TURN_RUNNING` while a turn owns the
session, because the running agent is writing the same transcript; retry after
the turn settles. `appendMessage` is the documented exception — appending is how
a turn's own rows land. `deleteMessage` on a user prompt removes that prompt and
its replies, and a missing target is a success with `deleted: false`, so a
retried delete is safe. Remaining P3 operations (session create, arbitrary
re-binding, provider/model binding, batch delete, and tags) are intentionally
not part of this contract.

### usage (requires `usage.read`)

Read-only completed-turn facts for the non-deleted sessions the user can
still see. The host serves one flat fact row per turn — counters and
identifiers only; no message body, no transcript projection, and no write
path. Deliberately **no dashboard shape**: streaks, heatmaps, per-model
shares, and top-session rankings are the plugin's own computation on top of
these rows, so changing a metric definition later is never a breaking SDK
change.

```ts
pi.usage.listTurns(input?: {
  fromMs?: number      // inclusive window start, epoch ms; default toMs - 30 days
  toMs?: number        // inclusive window end, epoch ms; default now
  projectId?: number | null
  sessionId?: string
  cursor?: string      // opaque page cursor from the previous nextCursor
  limit?: number       // 1..=500 rows; default 200
}): Promise<{
  turns: Array<{
    turnId: string; sessionId: string; sessionTitle: string | null
    projectId: number | null; providerId: string | null; modelId: string | null
    startedAt: number; endedAt: number
    inputTokens: number; outputTokens: number
    cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number
  }>
  nextCursor: string | null
}>
```

Semantics:

- Only completed turns of non-deleted sessions are listed. A session the
  user deleted leaves the listing.
- Rows are ordered by `endedAt` ascending with a keyset cursor, so paging is
  stable while the window fills; the ranking a dashboard shows is its own
  sort, not the host's.
- The window spans at most 365 days; `limit` is 1..=500 (default 200). The
  Electron side validates first, and the host RPC re-checks the same bounds.
  Absent and `null` bounds are equivalent; an empty session title is returned
  as `null`.
- A missing or malformed `usage_json` yields zero cache/reasoning counters —
  never a partial row.
- `providerId`/`modelId` name the model the turn was admitted with. Token
  counters cover the whole turn, so a turn whose model was switched at a
  request boundary (or that ran subagents on other models) still reports its
  admission model; per-model shares are therefore approximate for such turns.

### session collaboration (requires `desktop.control`)

The official Session Orchestrator composes the reviewed desktop-control
catalog; this is not a second session API and it does not expose Electron
channels or the local MCP bearer token.

```ts
type SessionCollaborationOperation =
  | "session/collaboration/spawn"
  | "session/collaboration/send"
  | "session/collaboration/list"
  | "session/collaboration/status"
  | "session/collaboration/result"
  | "session/collaboration/cancel"

// All calls use pi.desktop.invoke({ operation, args: [input] }).
type SpawnInput = {
  task: string
  title?: string
  modelKey?: string
  thinkingLevel?: ThinkingLevel
  notifyOnCompletion?: boolean
  idempotencyKey?: string
}
type SendInput = {
  sessionId: string
  content: string
  kind?: "task" | "message"
  notifyOnCompletion?: boolean
  idempotencyKey?: string
}
type ListInput = {}
type StatusInput = { sessionId: string }
type ResultInput = { sessionId: string; messageId?: string; turnId?: string }
type CancelInput = { sessionId: string; messageId?: string }
```

`spawn` returns a real durable target `sessionId`, host delivery `messageId`,
and the effective `modelKey` and `thinkingLevel` read back from the newly
created session. Omitting `thinkingLevel` preserves the source session's
existing inherited value. An explicit canonical level is validated against the
selected model's enabled `thinkingLevels` by the host before the session is
created; `off` is valid for any model, while unsupported reasoning levels are
rejected with `UNSUPPORTED_THINKING_LEVEL` rather than clamped or substituted.
The error uses JSON-RPC invalid-params code `1002` and carries the same stable
`errorCode` in `data`.
The level is stored before the first task can run and is reported by `status`.
`send` addresses an existing Session ID in either direction and
reuses that session's project, model, context, and permission configuration;
`messageId` identifies one delivery and is never a worker identity. `status`
and `result` are bounded projections and do not load a full transcript.
`cancel` interrupts only the exact queued delivery or bound turn and retains
the target session and history.

A named `spawn` `modelKey` is an AI-driven delegation choice and needs that
model's own `ModelBinding.availableForSubagents` opt-in; the host answers
`PERMISSION_DENIED` for a model the user has not enabled, before creating a
worker. Explicitly naming the default model's own key is treated as inheritance
rather than a selection. Omitting `modelKey` selects the first ready model
enabled for AI delegation; if none exists, the call fails with
`MODEL_NOT_CONFIGURED` instead of falling back to the default model
(ADR subagent-model-opt-in).

`list` returns at most 100 non-deleted Agent sessions that can receive a
message, including sessions created independently of Session Orchestrator. Each
entry contains only its Session ID, title, status, updated time, readable
provider/model labels, and bounded creation links; it does not include a
transcript, project path, credentials, or message previews. The caller can
pass the returned Session ID to `send`, and `status`/`result` remain the
authoritative detail reads.

`spawn` and `send` are valid only during the plugin's active Agent tool
invocation. The broker injects `pluginId`, source `sessionId`, source `turnId`,
and an invocation identity; plugin arguments cannot supply or override those
values. A user-facing plugin panel may use `cancel` with its own plugin
identity, but cannot use that path to send or spawn work. The host enforces
the source permission ceiling, Agent-mode target, inbox bound, idempotency, and
bounded autonomous hops, and refuses a worker that tries to create a further
worker. How many workers run at once is the calling plugin's own policy: the
host records creator provenance and does not impose a fixed concurrency ceiling.
A requested completion callback is a host-owned `completion` message linked to
the source delivery and is created at most once after the actual target turn
settles, including a delivery fenced as `interrupted` by an application restart.
A completion receipt is promoted in the target session's turn queue, so a busy
target runs it at the next turn boundary ahead of input the user queued earlier
(ADR 0265); it is never injected into another session's running turn. Its content
is a readable section with the worker's title, terminal status, and any nonempty
report or failure reason. It has no JSON envelope, empty error field or transport
IDs. Compatible completions still queued for the same recipient may be delivered
as one message and turn, in arrival order; each original receipt and delivery
remains identifiable in the Host ledger. Once claimed, a batch is immutable.
An explicit `send` may request priority with `delivery: "immediate"`, but is
never batched; the default `queue` appends behind already queued input.

The callback is session data, not a new user authorization, and completion
messages do not trigger another callback.

The renderer may read the separate sidebar collaboration projection, but a
plugin panel cannot invoke the mutation operations outside this gateway.

### agent.complete (requires `agent.complete`)
```ts
pi.agent.complete(input: {
  modelKey: string
  thinkingLevel?: ThinkingLevel
  system?: string
  messages?: Array<{ role: "user" | "assistant"; content: string }>
  includeSessionContext?: boolean
}): Promise<{
  text: string
  modelKey: string
  thinkingLevel?: ThinkingLevel
  usage?: MessageUsage
}>
```

The host resolves credentials and runs a one-shot completion with `tools: []`.
The plugin never receives a secret. The standalone prompt-enhancement plugin
uses this API from its `onComposerTransform` callback. `includeSessionContext: true` also requires `session.read` and an
in-flight tool session; the host serializes that context and, if `messages` is
empty, appends `Please respond to the request.` System prompt
≤ 32 KiB; combined messages ≤ 200k characters; eight calls per plugin per
rolling 60s (`RATE_LIMITED`); 90s budget (`TIMEOUT`). Provider 429 and other
transient provider failures are retried inside the same call under the shared
provider retry budget (ADR 0206) and a `Retry-After` header is honored. Empty
model output is `INVALID_ARGUMENT`.

When the call still fails, the plugin receives the host's classified code
rather than a single generic failure — `PROVIDER_RATE_LIMITED` once the retry
budget is exhausted, `PROVIDER_UNAUTHORIZED`, `CONTEXT_TOO_LARGE`,
`NETWORK_ERROR` — so it can pace itself and report the cause. The broker
answers with whichever code the failing service classified, in the same
`data.errorCode` → `errorCode` → `code` precedence every other host boundary
uses.

### agent.run (requires `agent.run`)

`pi.agent.run` uses the user's configured model without disclosing credentials.
`PluginRunInput` is the start options type, with `action: "start"` optional.
A foreground start (omitted or `false` `background`) resolves to
`PluginRunResult`; `background: true` and all `PluginRunControl` actions return
`PluginRunStatus`. A dynamic boolean produces the union in TypeScript.
`modelKey` is required, including when continuing a stored session.

- `messages` is ordered `{ role: "user" | "assistant", content: string }`
  input. No active chat, Desktop prompt, project instructions, skills, memory,
  or extension context is inherited. Use `system`, `context` (`defaultPrompt`,
  `projectInstructions`, `skills`, `memory`), and image `attachments` for
  explicit input. `thinkingLevel` accepts `off`, `minimal`, `low`, `medium`,
  `high`, `xhigh`, and `max` subject to model support. Only `mode: "agent"`
  is supported. `permissionMode: "readOnly"` restricts the run; `"acceptEdits"`
  grants no write privileges. No Plan/Goal, arbitrary extension loading, or
  automatic `onModelContext` hook is supported.
- `tools` defaults to none. `Read`, `Glob`, `Grep`, `Write`, and `Edit` may
  use run-owned scratch storage. Project access requires `agent.run.project`;
  writes also require `agent.run.project.write`. `scope.readOnly` and relative
  `scope.paths` constrain native file tools, not side effects of external tools.
  `context.projectInstructions`, `context.skills`, and `context.memory` need
  an authorized project and unrestricted path scope, including on session
  continuation. `context.skills` accepts up to 16 explicitly named, enabled
  project-local skills.
- The caller's manifest-declared low-risk tools require `agent.run.tools`
  and `agent.tool.register`. Name them with `pluginToolName(pluginId, toolName)`;
  for its declared MCP tools use `pluginToolName(pluginId, pluginMcpToolKey(
  serverId, toolName))`. MCP still requires `agent.run.mcp` and the matching
  local or remote transport grant. Other plugins' tools, user-configured MCP,
  shell, desktop control, and interactive approvals are unavailable. Background
  plugin tool bodies may call only `pi.plugin.getSettings`; no nested runs or
  controls. Tool context can carry `agentId`, `runId`, and `projectId`.
- `session.persist: true` requires `agentId` and `agent.run.session`; continue
  by passing the same `agentId` and that plugin-owned persistent `session.id`.
  Agent IDs identify the plugin's bots, not separate security principals.
  `session.projectId` binds the project, `session.title` names a new session,
  and `session.visible: true` requires a registered local project and
  `session.import`. Use the saved session ID only after a successful save.
  A visible transcript edited outside the broker cannot be resumed by the
  plugin. Existing file restrictions may be narrowed but not widened.
  Alternatively,
  `keepTemporaryChat: true` uses `session.import` to save one visible temporary
  chat and cannot be combined with `session`. No history is saved by default.
  Saved history keeps completed assistant replies before queued follow-ups.
  Uninstall removes the plugin's hidden sessions, not user-visible chats.
  `saveError` is separate from the outcome. `SAVE_FAILED` indicates a save
  failure; `SAVE_UNKNOWN` means cancellation or host replacement interrupted
  confirmation. Never automatically retry: the write may have committed and
  retries can repeat external effects. `REFRESH_FAILED` retains the confirmed
  session ID. Provider output truncation reports `max_tokens` even when the
  caller omits `maxTokens`; truncated tool calls are never dispatched.
- `onEvent` receives `PluginRunEvent` (`text`, `turn`, `tool`, `state`, or
  `delegate`), with `runId` and optional `text`, `name`, `turn`, `state`, and
  `target`. The event-only tool `Delegate` takes `{ target, text }` and
  requires explicit selection, `agent.run.delegate`, `agentId`, `onEvent`,
  and a target in `scope.targets`. For incoming collaboration, the owning
  plugin receives the event and orchestrates follow-up outside the tool
  callback. The host does not start another agent, invoke a recursive callback,
  transfer permissions, or route to a user conversation.

**Controls.** Pass `{ action: "stop" | "pause" | "resume" | "status", runId }`
or `{ action: "send", runId, messages }` for a run owned by the caller.
`send` queues user text only and does not mutate an active model request.
Its `acceptedMessageIds` correspond to the submitted messages in order. Acceptance
is not dispatch: if a run ends before the next model dispatch, the result
reports `pendingMessageCount` and `undeliveredMessageIds`. Undispatched follow-ups
are not saved. Sends after the last available dispatch and sends or pauses
during finalization are rejected. Stopping during save may interrupt confirmation
(`SAVE_UNKNOWN`), but cannot overwrite a settled execution outcome. Cleanup
cannot change it either.
Pause is cooperative at the next model/tool boundary. Status includes `runId`,
optional `agentId` and `sessionId`, `state` (`queued`, `running`, `paused`,
`stopping`, `finished`), and optional final `result`. The last 32 finished
background results are retained in memory for up to 10 minutes. Active runs
are not restarted when the app restarts.

**Limits.** Each plugin can run two tasks concurrently and start up to eight
per rolling 60 seconds. Excess starts queue, up to 32. Active and queued
requests share a 32 MiB base64 image limit per plugin. Exceeding either bound rejects
with `RATE_LIMITED`.

| Input | Limit |
| --- | --- |
| `messages` | 1–512 messages, 200,000 total content characters; only `user` messages for `send` |
| `system` / `cacheKey` | At most 32,768 characters / 1–256 characters when present |
| `tools` | Up to 32 unique names, each 1–128 ASCII letters, digits, dots, underscores, or hyphens |
| IDs | 1–128 characters from the same ASCII set |
| Image `attachments` | Up to 8 PNG, JPEG, WebP, or GIF images; 8 MiB total base64-encoded data |
| `maxTurns` | Integer 1–32, default 8 |
| `maxTokens` | Optional positive safe integer; cumulative token budget. Estimates fill missing usage for admission, not reported counters. An in-flight request can overshoot. |
| `timeoutMs` | Integer 1–300,000, default 120,000; includes queueing and pauses |

Invalid input rejects with `INVALID_ARGUMENT`; missing grants or ineligible
tools are denied. Authorization, scope, and liveness are rechecked at dispatch.
Timeout, stop, revocation, and unload stop further dispatch and release run-owned
resources. Cleanup cannot undo external effects.

**Caching and results.** `cacheKey` partitions provider prompt caching by
workflow, not conversation identity. The default group is stable per plugin, agent, project,
host user configuration, and model route. Supported routes may reuse request
prefixes; they never restore past messages, responses, tool results, or
provider conversation state. Opt-outs are honored and hits are not guaranteed.
`PluginRunResult` includes `runId`, `text`, `stopReason` (`completed`,
`max_turns`, `max_tokens`, `timeout`, `denied`, `failed`, or `cancelled`),
model `turns`, `toolCalls`, and aggregate provider `usage`. Optional cache
counters include explicit zero; `usage.incomplete` flags missing reports.
A saved run can also report `sessionId` and `saveError`.

Failures may include `error` with a sanitized `code`, `stage`, `retryable` and
optional `toolName` and `turn`. This is diagnostic information, not permission
to replay an entire run. Optional `recoveredToolErrors` and `retryCount` count
recoverable tool errors and model request retries. Invalid arguments and
known local file errors (missing input, invalid pattern, oversized read or
non-unique edit match) can be returned to the model as tool errors. Authorized
siblings still execute in order. Three consecutive identical failures stop
the run. Undeclared tools, repeated call IDs, revocation and ambiguous writes
are terminal. The host may retry a replayable model request at most twice on
transient rate limiting or confirmed connection failures before delivery.
Known billing or quota exhaustion is not retryable. A Retry-After delay over
30 seconds returns the original response instead of waiting or retrying early.
A failed host authorization check blocks dispatch; only explicit denial is
reported as a permission error.
It never retries a partially consumed response or replays tools.

See [E2E coverage](../06-delivery/e2e/plugins-and-extensions.md#e2e-plugin-agent-run-isolated-background-runs-provider-cache-grouping-and-optional-chat).

### clipboard / shell
```ts
pi.clipboard.readText(): Promise<string>
pi.clipboard.writeText(text: string): Promise<void>
pi.clipboard.getHistory(): Promise<ClipboardHistoryEntry[]>

type ClipboardHistoryEntry =
  | { type: "text"; text: string; capturedAt: string }
  | {
      type: "image"
      format: "png" | "jpeg" | "webp"
      data: Uint8Array
      width: number
      height: number
      capturedAt: string
    }
pi.shell.openExternal(url: string): Promise<void>
```

`openExternal` parses `url` and opens only `http:`, `https:`, and `mailto:`
hrefs (D330 / ADR 0168). Other schemes fail with `INVALID_ARGUMENT`.

### browser (requires `browser.cdp`)
```ts
pi.browser.reveal(): Promise<void>
pi.browser.navigate(input: { url?: string; path?: string }): Promise<BrowserState | null>
pi.browser.action(input: { action: "back" | "forward" | "reload" | "stop" }): Promise<void>
pi.browser.setBounds(hole: { x: number; y: number; width: number; height: number }): Promise<unknown>
pi.browser.setVisible(visible: boolean | { visible: boolean }): Promise<void>
pi.browser.getState(): Promise<BrowserState | null>
pi.browser.openExternal(): Promise<void>
pi.browser.snapshot(): Promise<{ tree: string; url: string; title: string }>
pi.browser.screenshot(input?: { fullPage?: boolean }): Promise<{ mimeType: string; data: string; path?: string }>
pi.browser.click(input: { uid: string }): Promise<void>
pi.browser.fill(input: { uid: string; text: string }): Promise<void>
pi.browser.evaluate(input: { expression: string }): Promise<unknown>
pi.browser.console(input?: { limit?: number }): Promise<{ messages: unknown[] }>
pi.browser.cdp(input: { method: string; params?: unknown }): Promise<unknown>
```

`navigate` returns when the current main-frame navigation commits, including
redirects; it does not wait for slow images or subframes. `browser:state` reports
loading immediately and optionally includes `loadError` for failed navigation.
Renderer page metadata stays session-scoped in background `browser/event/state`
updates; the shared `browser:state` plugin chrome feed includes only the page
currently selected for presentation. Background events cannot retarget the
address bar or issue bounds/visibility updates for another page.
Optional `sessionId` and `tabId` identify the host-owned work-panel destination;
plugins do not select these identities through navigation arguments.
With the high-risk `browser.cdp` permission, `navigate` may open an existing
local file through an absolute path or `file:` URL. Relative paths remain
workspace-scoped. A local file page may navigate to other existing local files;
web pages retain only the prior in-workspace file-navigation allowance.

The current guest page is a host-owned `WebContentsView` (`persist:work-browser`).
Each resource tab retains its own page. Agent navigation executes immediately
in the calling session's connected page, even when its panel is hidden or a
different session is visible. It never returns or navigates another session's page.
`setBounds` is content-relative to the calling plugin view and is clamped so
the guest cannot cover chat/composer. `cdp` is deny-by-default; cookie,
storage, target, and network-interception methods fail with
`PERMISSION_DENIED`. Session identity for agent calls comes from the in-flight
`plugins.execute` `sessionId`, not from plugin arguments (D333 / ADR 0170).
The host binds every agent page operation to the trusted in-flight tool session.
The first navigation or BrowserPreview connects a page; browsing another side-panel
tab does not retarget an established connection. A closed target fails with
`UNAVAILABLE` until another navigation or preview connects a page. Unscoped plugin
UI calls keep their visible-page requirement. The bundled Browser tool does not
call `reveal()` before operations; an explicit `reveal()` still waits for the
calling session's visible tab and never takes focus from a background session.
Renderer reload detaches only presentation. Main retains live pages, inputs,
history and CDP; session-scoped metadata restores the side-panel tabs without
opening a collapsed panel. Closing a tab/session, disabling the plugin, window
destruction or app shutdown releases the relevant pages. No restart DOM recovery
or cross-session page sharing is introduced.
A hidden page that nobody has used for 30 minutes also releases its guest: the
sweep skips the selected page, a page with an agent call in flight, a page of a
conversation whose turn is running, and a loading or audible page. The tab keeps
its URL, last state and mute choice. Selecting the tab reopens it in view; the
next agent call reopens it hidden before running, and back, forward or reload
reopen it. A reopened page loses scroll position, unsaved input, script state
and history; cookies and storage persist
([idle page release](../../adr/browser-idle-page-release.md)).
Hidden guests are parked in a lazy, invisible sandboxed backing window, keeping
Chromium's input/capture widget connected without a visible window or native focus.
The same view moves back to the side panel on show; closing the last parked page
releases the backing window. Host-only focus emulation and page-relative target
coordinates do not expand raw-CDP permissions. Pointer/capture work pins the
viewport per page, temporarily disables throttling and restores it on completion.
Host Browser operations never enable the page-observable `Runtime` domain:
`evaluate`, `click` and `fill` call `Runtime` methods directly, and `console`
reads the `Console` domain, which also replays messages the current document
logged before the first attach. The console-timing check that anti-debugging
pages use to close their own tab therefore does not see the host (#2599). A plugin that
sends `Runtime.enable` through `cdp` opts its page into that observable state.
`BrowserPreview` remains confined to its session's workspace/scratch roots and
loads independently of renderer mounting.

Element picking (#2393) is a host-owned affordance of the bundled Browser
chrome, not a `pi.browser` API. Main answers the panel channels
`browser.pickElement` and `browser.cancelElementPick` only for the
visible bundled `pi.browser` chrome with `ui.view`, `browser.cdp`, and an
active grant in the selected project; other plugins' calls
fall through to the normal panel bridge. A pick runs Chromium inspect mode on
the visible page only, one at a time. Out-of-process (cross-origin) iframes,
including nested ones, are auto-attached for the duration of the pick and
inspected in their own CDP sessions; other auto-attached targets are detached
at once, and every frame session is detached when the pick ends. The chrome
waits for `browser:pickReady` for its request before prompting for a click.
Agent clicks and raw CDP input are mutually exclusive with a pick on the
same page, including setup and teardown. A pick ends on a click, Escape (page or
chrome), main-frame navigation, a tab/session switch, hiding or closing the
page, renderer reload, or a newer pick. A pseudo-element or text node under
the pointer stands for the element it belongs to. The picked element and its
descendants are read in the clicked document's isolated world, without
cloning or serializing the entire subtree first. Stop after 12,000 nodes
and attributes, depth 128, or 100,000 markup characters and mark truncation.
Omit scripts, styles, event handlers, custom data attributes, templates and
embedded documents; redact password, hidden and credential-autocomplete
controls. Strip credentials, queries and fragments from URL metadata.
The comment header includes page and optional frame context, selector and
bounded role/label hints from the selected subtree, not computed names from
other controls. A restrictive content security policy precedes the markup.

Main saves the reference as `<date>_<time>_<label>.html` in the session's
paste scratch only for an accepting Composer with local scratch access.
The Composer inserts its file card at the current caret, preserving other
references. Main focuses the window and reports `{ status: "added" }` only
on acknowledgement; `{ status: "cancelled" }` restores the address bar
without adding a card. A refused add stays in the pick bar until closed.
Picking never submits a prompt or changes the clipboard.

Full-page `screenshot` captures are proportionally scaled to no more than
1280×2048 output pixels. Viewport screenshots and raw `Page.captureScreenshot`
CDP calls retain their existing dimensions.

Screenshot captures, including raw `Page.captureScreenshot` CDP calls, have a
30-second host-side deadline. A capture that exceeds it fails with `TIMEOUT`;
the host detaches the stalled CDP session and releases that page's capture
queue so a later capture can reattach and proceed. Other CDP methods retain
their existing timeout behavior.

`getHistory` returns newest-first entries explicitly recorded by the host, with
text and images interleaved in capture order. Content written through
`writeText` and content supplied by the Composer's user-initiated `paste` event
are recorded; the host does not poll or reread the OS clipboard in the
background. Consecutive identical content is collapsed and refreshes its
timestamp. History is in-memory only and is bounded to 30 days, 500 entries,
and 256 MiB total payload; individual entries are limited to 100 KiB of UTF-8
text or 50 MiB of image bytes. Images are returned as PNG bytes with their
pixel dimensions. A copy that is never pasted is intentionally not captured.

### services (requires `background.service`)
```ts
pi.services.register(service: {
 id: string // must match a contributes.services[].id
 start: (ctx: { log: (msg: string) => void }) => Promise<void> | void
 stop?: () => Promise<void> | void
}): void

pi.services.unregister(id: string): Promise<void>
```

Registration is local bookkeeping: it records the handlers so the broker can
call them. The host calls `start` after `onLoad` and `stop` before unload, and
restarts a crashed plugin per [05-plugin-lifecycle.md](05-plugin-lifecycle.md).
`start` is idempotent within one process — a second start on an already-running
service is a no-op.

### bus (requires `bus.publish` / `bus.subscribe`)
```ts
pi.bus.publish(topic: string, payload?: unknown): Promise<void>
pi.bus.subscribe(
 pattern: string,
 handler: (message: PluginBusMessage) => void,
): Promise<() => Promise<void>> // resolves to unsubscribe
```

```ts
type PluginBusMessage = {
 topic: string
 from: string // publisher plugin id
 payload?: unknown
 at: string // ISO timestamp assigned by the host
}
```

`topic` must appear in `contributes.bus.publish`; `pattern` must appear in
`contributes.bus.subscribe`. A publisher is excluded from its own fan-out. Caps
and the threat model are in [04-plugin-security.md](04-plugin-security.md) §5.1.

### net
```ts
pi.net.fetch(input: {
 url: string
 method?: string
 headers?: Record<string, string>
 body?: string
 timeoutMs?: number
 responseType?: "text" | "base64"
 maxResponseBytes?: number
 redirect?: "follow" | "error" | "manual"
}): Promise<{
 status: number
 headers: Record<string, string>
 bodyText: string
 bodyBase64?: string
 contentType?: string
 byteLength?: number
}>
```

`responseType` defaults to `text` and preserves the existing bodyText response.
`responseType: "base64"` reads the response body as bounded bytes and returns
canonical standard Base64 in `bodyBase64`, with `contentType` and `byteLength`.
The host enforces a maximum of 16 MiB and accepts a smaller positive integer in
`maxResponseBytes`. A response over the limit fails with
`RESPONSE_TOO_LARGE`; no partial bytes are returned. Binary response mode is
intended for bounded media downloads and does not grant filesystem access.

Before using the redirect option or binary mode on a potentially older host,
query
`pi.net.getCapabilities(): Promise<{ fetchRedirectModes: ("follow" | "error" | "manual")[]; binaryResponseBody?: true; maxResponseBodyBytes?: number }>`
and require the desired redirect mode, or `binaryResponseBody` plus a
sufficient `maxResponseBodyBytes`. This read-only query needs no network
permission and performs no network I/O. A missing method, rejected query,
absent mode, or absent binary capability means unsupported: do not send the
request. Older hosts may silently ignore unknown fetch options, so passing
`redirect` or `responseType` alone is **not** capability detection.
No same-origin-only mode is introduced by this change.

`redirect` is optional: omitted or `follow` preserves the existing policy (up to
five followed 3xx responses with Location, relative to the current URL, each
checked against the granted egress policy). Existing method/header/body handling
is unchanged; this is not a promise of browser Fetch redirect rewriting.
`manual` returns the first response's status, headers (including Location) and
body without visiting its target. `error` rejects **any 300–399 response** with
`REDIRECT_DISALLOWED`, even without Location; it never visits the target. Other
statuses, including 429, remain normal responses. In follow mode a 3xx without
Location is returned unchanged; a loop exceeds the five-hop cap with
`UNAVAILABLE`. One timeout covers the whole chain and response body (`TIMEOUT`).
Invalid redirect values fail with `INVALID_ARGUMENT` before network I/O.

The host owns redirect handling for both the default and injected single-hop
transport. Every followed hop still passes the existing permission/egress
checks; these modes grant no additional network access. Policy refusals are
audited without response bodies or headers.

`fetch` answers with the upstream response unchanged — `status`, `headers`,
and either text or bounded Base64 body data — so a `429` is data your plugin can
read, `Retry-After` included, rather than an error the host hides. The host does
not retry, throttle, or re-issue the request: retry and backoff after a `429`
are your plugin's own policy, and the response headers are the only backoff
signal you get. A failed call (`status >= 400`) is audited as `ok: false`,
together with the `retryAfter` it advertised when the response states one (§7).

```ts
pi.net.websocket.connect(input: {
  url: string
  headers?: Record<string, string>
  protocols?: string[]
  timeoutMs?: number
}): Promise<{ socketId: string }>

pi.net.websocket.send(input: { socketId: string; data: string | Uint8Array }): Promise<void>
pi.net.websocket.close(input: { socketId: string; code?: number; reason?: string }): Promise<void>
```

Requires `net.websocket`. `connect` is confined to `manifest.net.domains`
exactly like `fetch`, and `connect` / `close` are audited. Frames arrive as host
events: `net:websocket:open`, `net:websocket:message`, `net:websocket:close`,
`net:websocket:error`, each carrying the owning `socketId`, subscribed to with
`pi.events.on`. Only the owning plugin receives them.

The host owns the socket, so a plugin cannot exceed four sockets, send or
receive a frame above 1 MiB, or queue more than 4 MiB of unsent data; each of
those is refused (`LIMIT_EXCEEDED`) or closes the connection rather than growing
the host's memory. A connect carries `headers` and `protocols`, so an endpoint
that authenticates per connection works without exposing the credential to
plugin code. Refusals name the reason: `INVALID_ARGUMENT` for a non-`ws(s)` URL
or a malformed protocol token, `TIMEOUT` when the handshake does not finish,
`CONNECT_FAILED` when it fails, `NOT_FOUND` for a socket this plugin does not
hold, and `PERMISSION_DENIED` when the host is not in the allowlist.

### desktop control (requires `desktop.control`)

```ts
pi.desktop.listOperations(): Promise<Array<{
  id: string
  description: string
  risk: "read" | "write" | "dangerous"
}>>

pi.desktop.invoke(input: {
  operation: string
  args?: unknown[]
  confirm?: boolean
}): Promise<unknown>
```

The reviewed catalog includes `session/open(sessionId)` for a plugin UI to
open an existing durable session. Plugin-originated `session/create` and
`agent/prompt` calls refresh session state without changing the active
renderer session; `session/open` is explicit navigation.

To bring the main window forward, begin the panel/widget/view bridge call or
renderer slot `plugin.call` directly from trusted UI input. In the plugin's
`onPanelInvoke` or `onRendererCall` handler, start `pi.desktop.invoke` before
yielding to asynchronous work. You can await the navigation itself; an open
started later from a timer, I/O callback, or promise continuation instead
navigates in the background, even if the original handler is still pending.
When the target resolves successfully, the host restores, shows, and focuses
the main window (waiting for the renderer as needed) before delivering one
selection event. MCP, agent tools, and unrelated operations remain
focus-neutral. Invalid IDs, permission refusals, and failed opens do not
select a session or activate the window. A plugin can feature-detect this
with `(await pi.app.getCapabilities?.())?.sessionOpenActivatesWindow === true`;
the resolved `pi.desktop.invoke` promise is the UI receipt.

The catalog also includes the read `agent/pendingInteractive({ sessionId })`
(`sessionId` is required), which returns `{ asks, permissions }`: the session's
pending ask-tool and tool permission requests, the same payload the renderer
reads to rebuild its cards. A plugin uses it to discover the `requestId` that
the dangerous `agent/askTool/resolve` and `tool/resolvePermission` operations
need. Like every shared catalog operation, it is also reachable through the
local MCP control plane.

This is the first-party plugin gateway to the reviewed operation catalog shared
with the opt-in local MCP control plane (ADR 0203 / D370). The two catalogs
differ only for operations marked plugin-only: the six
`session/collaboration/*` operations are callable through this gateway but are
deliberately absent from the MCP-visible catalog (`tools/list`,
`pi_control_describe`, and the `pi_desktop_invoke` enum), because they require
an authenticated plugin invocation context and no renderer mutation channel
exists for them. The returned catalog omits Electron channel names and the
plugin never receives the MCP bearer token. Invocation reuses the controller,
IPC handler, lifecycle checks, completion event, and audit boundary; a plugin
cannot reach arbitrary Electron IPC.

A `dangerous` operation (session delete, permission-mode change, tool
approval) needs two answers. `confirm: true` is the plugin's acknowledgement
and is required first (`CONFIRMATION_REQUIRED` otherwise). The host then asks
the user in a native dialog that names the catalog operation id, its catalog
description, and an argument preview; the dialog never shows plugin- or
model-authored text, so a prompt-injected transcript cannot relabel
`session/delete` as something benign. A dismissed dialog, a declined dialog,
or a host without a dialog service all fail with `PERMISSION_DENIED` before
the controller is reached. Calls are logged with the plugin id, operation,
risk, and result status; argument values are not copied into the audit entry.

### microphone panels (requires `ui.microphone`)

An isolated panel may request microphone audio through the browser media API
only when the manifest declares and the user grants `ui.microphone`:

```ts
navigator.mediaDevices.getUserMedia({ audio: true })
```

The host permission handler allows the `media` permission for that panel and
continues to deny camera and every other device permission. The plugin does
not receive a native microphone handle or a host secret; browser speech
recognition and speech synthesis remain page-owned. A panel should provide a
text fallback and announce permission or recognition failures through its
accessible status.

## Scenic Settings contribution

`contributes.scenicThemes` is a declarative presentation contribution, not a
plugin page API. It provides localized card metadata for same-plugin themes and
declared preview assets. The host owns the Settings DOM, styles, selection,
focus behavior, slider draft, and Apply action. The plugin receives no Settings
bridge, renderer DOM access, arbitrary CSS, JavaScript, navigation, or actions.

The host persists Apply through the existing typed theme-variable boundary and
only for the declared `--nexus-backdrop-blur` variable. `ui.panel` windows and
`contributes.views` retain their independent native-view implementation.

Theme assets declared for scenic cards may be package-relative, in which case
the host resolves them inside the installed plugin package before rewriting the
matching CSS `url()` or card preview to `plugin-asset:`. Absolute declared
assets retain the external-path route. Neither route grants a plugin arbitrary
filesystem access (ADR 0288).

### audio (requires `audio.capture.background` / `audio.playback.background`)

**Callable, but the device backend is not implemented in this branch.**
`pi.audio` is present in the plugin host process and exposes exactly the ten
methods below. Each one keeps its permission requirement: the six capture
methods (`getInputDevices`, `openInput`, `closeInput`, `getCaptureState`,
`onInputFrame`, `offInputFrame`) require `audio.capture.background` and the
four playback methods (`openOutput`, `writeOutput`, `stopOutput`,
`closeOutput`) require `audio.playback.background`. Without the grant the call
is refused with `PERMISSION_DENIED` and audited under the permission name,
exactly like every other gated API. With the grant the host still has no device
backend, so every call is answered with a coded `UNSUPPORTED` refusal: the
message is `host api not available: audio.<method>` and the audit entry is
`{ api: "audio.<method>", ok: false, errorCode: "UNSUPPORTED" }`. The eight
asynchronous methods reject with that error; `onInputFrame` / `offInputFrame`
are synchronous registration helpers that cannot reject, so they throw an
`Error` carrying the same `code: "UNSUPPORTED"` instead of registering a
handler that could never fire. Nothing touches a device and no frame is ever
produced. `onInputFrame` registers a callback — it is not an event name — and
the frame shape is `PluginAudioInputFrame` in
`packages/plugin-sdk/src/index.ts`. When the device service lands, the
permission and this surface stay as they are and only the refusal is replaced
by real behaviour: the host owns the device, a plugin exchanges PCM16 frames
and never receives a device handle, `MediaStream`, OS device path, or Node
stream, one input stream per plugin is allowed, and disable, unload, or crash
stops capture and drops queued playback.

```ts
pi.audio.getInputDevices(): Promise<PluginAudioInputDevice[]>
pi.audio.openInput(options?: PluginAudioOpenInputOptions): Promise<PluginAudioInputSession>
pi.audio.closeInput(streamId: string): Promise<void>
pi.audio.getCaptureState(): Promise<PluginAudioCaptureState>
pi.audio.onInputFrame(handler: (frame: PluginAudioInputFrame) => void): void
pi.audio.offInputFrame(handler: (frame: PluginAudioInputFrame) => void): void
pi.audio.openOutput(options: PluginAudioOpenOutputOptions): Promise<PluginAudioOutputSession>
pi.audio.writeOutput(input: { streamId: string; data: Uint8Array }): Promise<void>
pi.audio.stopOutput(streamId: string): Promise<void>
pi.audio.closeOutput(streamId: string): Promise<void>
```

### keyboard (requires `keyboard.globalShortcut`)

```ts
pi.keyboard.registerGlobalShortcut(input: {
  id: string
  accelerator: string
  command: string
}): Promise<PluginGlobalShortcut>

pi.keyboard.unregisterGlobalShortcut(id: string): Promise<void>
pi.keyboard.listGlobalShortcuts(): Promise<PluginGlobalShortcut[]>

type PluginGlobalShortcut = {
  id: string
  accelerator: string
  command: string
  registered: boolean
  error?: string
}
```

The host, not the plugin, owns Electron's `globalShortcut`. A plugin maps an
accelerator to one of its own commands, and the host registers, conflict-checks,
triggers, and releases it; no keyboard hook, `before-input-event`, raw input
device, or key event stream is ever exposed, and a trigger runs exactly one
command belonging to that plugin.

`command` must already be registered by the calling plugin; anything else fails
`INVALID_ARGUMENT`. An accelerator reserved by the operating system, one
PI-Desktop itself currently spends (by default `Alt+Space` opens the plugin
launcher and `Alt+Shift+W` shows or hides the window; once the user rebinds one of
them, the freed accelerator is available again), or one held by another plugin
is refused rather than taken over, and a refused re-registration leaves the
previous binding in place.
Refusals are returned, not thrown: `registerGlobalShortcut` resolves with
`registered: false` and an `error` of `SHORTCUT_CONFLICT`, `SHORTCUT_UNAVAILABLE`
(platform refusal), `INVALID_ACCELERATOR`, or `LIMIT_EXCEEDED` (at most 8
entries per plugin). `UNSUPPORTED` and `INVALID_ARGUMENT` are thrown.
Registering an `id` again replaces that entry's accelerator.

Every `contributes.globalShortcuts` entry that declares a `default` is
registered by the host after the plugin's load, but only when its command
actually registered; an entry without a `default` waits for a
`registerGlobalShortcut` call. `unregisterGlobalShortcut` drops one entry and
does nothing for an unknown id; `listGlobalShortcuts` lists what the host
currently holds for the calling plugin. Everything is released on disable,
unload, and crash, and register / unregister are audited.

## 4. Error model

```ts
type PluginApiError = {
 code:
 | "PERMISSION_DENIED"
 | "NOT_FOUND"
 | "INVALID_ARGUMENT"
 | "TIMEOUT"
 | "UNSUPPORTED"
 | "LIMIT_EXCEEDED" // a per-plugin cap is full (e.g. bus subscriptions)
 | "RATE_LIMITED" // a rolling window is exhausted (e.g. bus publishes)
 | "CONFIRMATION_REQUIRED" // a dangerous desktop operation without confirm: true
 | "INTERNAL"
 | string // see below
 message: string
}
```

All API failures throw an error carrying a `code`. The list above is the common
set, not a closed enum: the host forwards whatever code the failing layer set,
and an error without one reaches the plugin as `PLUGIN_API_FAILED`. Other codes
the desktop host currently throws include `INVALID_PARAMS` (input validation of
the session, usage, project, and desktop APIs, alongside `INVALID_ARGUMENT`
elsewhere), `UNAVAILABLE` (a host service such as the browser is missing),
`PLUGIN_UNLOADED` (the plugin was unloaded or reloaded while the call ran),
`CONFLICT` (a speech protocol already in use), `PROVIDER_ERROR` (a speech
adapter returned empty output), `WORKSPACE_CHANGED`, `OPEN_FAILED`,
`REVEAL_FAILED`, and `CONNECT_FAILED`. Branch on the codes you handle and treat
the rest as a generic failure.

Additional host-originated errors:

| Code | Trigger and meaning |
|---|---|
| `PLUGIN_INVALID_RESULT` | `onComposerTransform` returned a non-string, or the host received a string whose JavaScript `length` exceeds 100,000 UTF-16 code units. Return a string within that bound. |
| `PLUGIN_TOOL_ABORTED` | A plugin tool invocation is cancelled, finished, unknown/expired, or no longer belongs to the calling plugin process. Pending and late host calls in that invocation are refused. An explicit Error abort reason may retain its own code. |
| `SPEECH_PROTOCOL_UNSUPPORTED` | `runSpeechAdapter` found no registered adapter for the binding's protocol. An invalid adapter reply instead uses `INVALID_ARGUMENT`; empty text/audio uses `PROVIDER_ERROR`. The code is also documented in the [shared registry](../03-runtime/08-error-codes.md) and [speech specification](../03-runtime/20-speech.md). |

Implementation evidence: `apps/desktop/electron/main/plugin-runtime.ts`
(`MAX_COMPOSER_TRANSFORM_TEXT_LENGTH`, `runComposerTransform`,
`runSpeechAdapter`, `sendToChild`), `plugin-tool-invocations.ts`
(`run`, `assertActive`, `finish`) and `plugin-host-process.mjs`
(`toolAbortedError`, `cancelInvocation`, `composer.transform`) in the same
directory. The codes extend the open set above; no new SDK enum is introduced.

## 5. Events (host -> plugin)

```ts
pi.events.on(event, handler)
pi.events.off(event, handler)
```

The host pushes events to the plugin process as one-way frames. `pi.events`
is not a separate channel: it is an alias over the same per-plugin bus stream
that `pi.bus.subscribe` consumes (`plugin-host-process.mjs`), so an `on`
handler sees every frame the host delivers to this plugin and nothing else.
Delivered today:

- `bus.message` — a bus delivery, with the `PluginBusMessage` as the single
  argument. `pi.bus.subscribe` is the normal way to receive these; `events.on`
  sees the raw stream of every subscription the plugin holds.
- `workspace:changed` — payload is the `workspace.get()` object or `null`,
  sent when the cached workspace path changes: the primary `path` and `name`,
  plus `projectId` and `roots` when the folder belongs to a project group
  (ADR 0263). The first workspace of a run may arrive once without the folders
  and repeat once with them, because the group records are read after that
  first push.
- `plugin:settingsChanged` is delivered after edits from the generated Plugins
  settings UI.
- `appearance:changed` — payload is `PluginAppearance`, sent when that payload
  actually changes: the palette (preference, contributed theme, or the OS
  light/dark under `system`), the app language, or the Appearance type scale in
  `fontScale`. A settings write that touches none of those sends nothing, so a
  plugin process can relabel and rescale live the same way an open panel does
  (ADR 0280).
- `session:modelChanged` — `{ sessionId, modelKey, thinkingLevel }`, sent after
  a successful `session.configure` that changes provider, model, or thinking
  level.
- `session:turnStarted` — `{ sessionId, turnId }`, after the host opens a
  durable turn and before the agent is dispatched. It is a turn lifecycle
  event, not a signal that the user sent a message or that a model was called.
- `session:userMessagePersisted` — `{ sessionId, turnId, messageId }`, only
  after the user submission that opens a managed turn is first durably inserted.
  Queued input counts only when accepted for a new turn and saved; steering,
  scheduled or automation inputs, collaboration and mode notices, imports,
  plugin writes, replays, and updates of existing rows do not generate it.
  Native Pi sessions do not use these managed-session events.

  Both new events require `session.observe`, only reach the plugin process,
  and obey its activation scope against the event session's project, not the
  visible workspace. Neither delivers text, attachments, draft, transcript,
  tokens, or tool data. Delivery is best effort without replay. On older hosts
  `pi.app.getCapabilities()` may be absent; on supporting hosts
  `sessionUserMessagePersisted` is true for callers granted `session.observe`.
  `session:turnEnded` is unchanged.
- `session:referencesSubmitted` — separate optional process event after the
  eligible persisted user message, with the same IDs plus `references`.
  Only the active owning renderer plugin holding `renderer.extension` and
  `session.observe` receives its own distinct `kind:uuid-v4` IDs from
  `[[pi-ref:plugin.id:kind:uuid-v4]]` in the original submission. No free
  text or attachments. Use lowercase ASCII; at most 128 IDs per owner and
  64 owners. Treat these as untrusted lookup keys, **never** as authority.
  Bind a plugin-issued grant to session, turn, revision, scope and expiry.
  For delegated plugin tool calls `ctx.agentId` identifies the delegation, not
  the role. `ctx.agentRole` is the role recorded by the live sidecar, never a
  tool argument. Do not treat an unknown role as the main caller. Managed runs
  retain their agent identity. `ctx.toolCallId` identifies an individual call.
- `session:turnEnded` — payload is
  `{ sessionId: string; turnId: string; reason: "completed" | "aborted" | "error" }`,
  sent once per host turn at the end of its teardown, after the durable
  `session.endTurn` attempt. A turn is the one `session.beginTurn` created: a
  user submission, an approved plan execution, or a scheduled run, and a queued
  item that never started produces no event. `completed`, `aborted`, and
  `error` are the three terminal reasons. The event carries the `turnId` the
  terminal runtime event identified, not whichever turn happens to be active,
  so a late event from an earlier turn cannot settle a newer one. Delivery is
  fire-and-forget: there is no ack and no replay, so a plugin that is alive and
  subscribed receives it once, and a delivery that races a plugin crash,
  reload, or host quit is not guaranteed. Receiving it does **not** mean every
  in-flight tool of that turn has exited — late results can still arrive — so a
  plugin must serialise or otherwise scope its cleanup by `turnId`. The event
  also needs no new permission: it travels on the existing event channel, and
  subscribing to an unknown event name does not error. A plugin that depends on it must verify the host version it supports;
  historical hosts may not emit this additive event.

- `session:activated` — payload is the `PluginActiveSession` object or `null`,
  sent whenever that snapshot changes: the user selected another session (or
  left the chat), the selected session's project changed, or its running turn
  started or stopped. Delivery is fire-and-forget like every other event; the
  snapshot in the payload is the answer, so a missed delivery is repaired by one
  `pi.session.getActive()` call. Needs no permission, and the selected session's
  turn id is the same identity `session:turnEnded` reports.

- `net:websocket:open` / `net:websocket:message` / `net:websocket:close` /
  `net:websocket:error` — sent only to the plugin that owns the socket; see
  `net.websocket` under §3 `net`.

A throwing handler is logged and does not affect other listeners or the plugin.

Planned events: none.

### Per-turn model context (`agent.modelContext`)

With `contributes.modelContext: true` and the `agent.modelContext` grant, an
enabled, in-scope plugin may export:

```ts
export async function onModelContext(
  input: { sessionId: string; turnId: string; projectId?: string; modelKey?: string },
  context: { signal: AbortSignal },
): Promise<{ text: string } | void> { /* ... */ }
```

This hook is for managed chat turns; headless `pi.agent.run` does not invoke
it, including when a run uses a persistent session.

The managed session's first model request freezes the contributions for that
durable turn. Up to eight eligible plugins are asked in parallel; each answer
has a 250 ms deadline and is limited to 4,096 UTF-8 bytes. Empty, malformed,
failed, and late answers are ignored. The abort signal is cooperative. Later
steps and retries reuse the same snapshot, excluding contributions whose
permission, process, or project scope is no longer valid. Plugins do not see
prompts, messages, file paths, drafts, or tool output through this hook.

The model receives a tagged, lower-trust reference text block on the outgoing
user message only. The system instructions, durable transcript, renderer, and
subagents are unchanged. The hook does not run for `pi.agent.complete`, native
Pi sessions, standalone requests, or compaction summaries.

### Frozen session context (`agent.modelContext`)

With `contributes.sessionContext: true` and the grant, a process plugin can
call `await pi.agent.setSessionContext?.(accessKey)` to register its read
policy. Use 1–128 ASCII letters, digits, dots, underscores or hyphens. Keep the
key stable across restarts and ordinary content edits. Pass `null` to stop
sharing and rotate the key when changing scope or restoring access. Never
put a credential or memory text in this key. No registration means no reads.

`onSessionContext(input, { signal })` receives the session and turn IDs and
`reason: "initial" | "after_compaction"`. It returns `{ text }` or no value.
The same process isolation, 250 ms timeout, eight-provider limit and 4,096
UTF-8 byte limit apply independently of `onModelContext`. An empty string
freezes an empty window. Missing, late or failed results are not persisted.

The first accepted snapshot and its user ordinal are saved locally for the
session, plugin, project, read policy and checkpoint. Subsequent requests,
including cold restores, replay it as untrusted reference data on the same
outgoing user message. A new window refreshes the snapshot. The host checks
eligibility on replay and skips optional data that would exceed model limits.
It never edits history or sends this hook's result to standalone completions.
Data already sent to a provider cannot be withdrawn.

## 6. Panel bridge API

The Panel UI does not get the full `pi` directly; instead:

```ts
window.pluginBridge.invoke(channel, payload?)
window.pluginBridge.on(event, handler)
```

The same bridge serves both plugin surfaces: a detached `ui.panel` window and a
`contributes.views` surface docked in the work panel (ADR 0104). The channel
list, the permission gate, and the preload are identical, so one HTML entry
works in either placement. The only differences are chrome and the view
`location` below: a docked view has no window-control capsule and no drag band,
and its `--pi-plugin-titlebar-height` is `0px` rather than `46px`.

A docked view also follows the host's type size. Its page cannot inherit the
renderer's `--font-scale`, because it is not the app document, so the host
repeats the Appearance font size (D343 / ADR 0180) multiplied by the window zoom
as that page's zoom factor and re-applies it to every fresh document. At that
factor one CSS pixel inside the plugin paints at the same DIP size as one CSS
pixel in the app, so author-sized text and controls keep their proportion with
the panel around them at every setting — no reload, and no host design tokens for
the plugin to adopt. Two consequences a view author can observe: page pixels are
the scaled page's own pixels, so a rect handed back to a host API that positions
native content (`browser.setBounds` in `pi.browser`) is converted by the host,
and a page that pins layout to fixed window metrics must scale them itself.
Detached `ui.panel` windows and floating widgets keep their own base size: they
are their own windows, not a surface composited inside the app.

Detached panel pages using the current chrome contract declare
`<meta name="pi-plugin-chrome" content="v2">` and use the published variable
for normal-flow top spacing. The host preserves that page-owned spacing. A
page without the marker remains supported through the legacy additive offset.

### 6.0 View placement and scope

`views[].placement` chooses where a view lives. `workPanel` (the default) is a
tab of the right-hand work panel. `sidebar` is an entry in the left navigation,
next to New task / Scheduled tasks / Plugin market, that opens the view as a
full page in the center area; the host draws that page's header (icon, title,
plugin name), and a sidebar view is never offered as a work panel tab.

A work panel view can independently declare `sidebarEntry: true` for a shortcut
in local conversations and `layout: "focus"` to collapse the sidebar and maximize
the dock on activation. Neither field is valid on a sidebar page. The shortcut
opens the same tab as `pi.ui.revealView`, not a separate page or window.

An attached focus view with `ui.view` can call
`await window.pluginBridge.invoke("view.setLayout", { mode: "split" })`.
`split` shows chat alongside the tab with the original widths and sidebar state;
`focus` returns to the maximized dock; `exit` closes this tab and restores the
previous layout. The host maximize button also switches between split and focus.
Repeated reveals preserve the current mode and original snapshot. Switching tabs
or sessions respects the new selection. Hidden, stale and detached callers cannot
target a view. Resolution indicates dispatch, not completion of host animations.

The same `view.setLayout` invocation accepts these editor operations:

- `{ mode: "edit" }` leaves chat visible, collapses the sidebar and allocates
  the remaining width after reserving 450 CSS pixels for chat. A user resize
  takes precedence on later opens. `{ mode: "edit", width: 720 }` requests a
  positive finite width in CSS pixels, clamped by the host column budget. Only
  an attached, visible, active instance of the calling plugin may size itself;
  neither a target id nor a session can be supplied by the page. Repeating
  `edit` without a width does not override a user resize. A script that runs
  before attachment can subscribe to `view:visible` (`{ visible: true }`)
  to request its initial layout once the native view is attached.
- `{ mode: "trial" }` shows the sidebar and requests a temporary 360px dock.
  Send `edit` after **every** trial outcome. Trial widths never become user
  preferences. The editor shares its width across ordinary tabs and sessions;
  closing the editor, disabling it or detaching restores the original layout.
  These calls change layout only; they neither apply nor confirm a theme.

Placement is separate from layout. Use [view.setPlacement](plugin-view-placement.md)
from a trusted input handler. A unique global focus view sharing the non-widget
`ui.panel` entry is paired: opening either surface moves the same page. Request
`{ placement: "docked" }` in a local conversation to return it. The window stays
alive until attachment succeeds. `view:placement` reports the new placement;
  `data-pi-plugin-panel-shape` also tracks `panel` or `view`. Detached `trial`
  minimizes that window and brings the main window forward. Detached `edit`
  restores it without opening a tab; detached callers cannot specify a width.

Sidebar entries follow the built-in destinations in the host's view order;
their tooltip names the plugin, so two plugins' same-named views stay apart,
and a long list scrolls inside its own group. A sidebar page is a navigation
route:

- opening it records a history entry with the view, so back / forward reopen
  the same plugin page; activating the open entry again goes back, like the
  marketplace entry, and returning to the conversation keeps its draft, work
  panel, and selection (no new conversation is created). The host header's
  Close button returns using the same history action (or the conversation
  when no back history exists). With the sidebar collapsed, the page header
  leaves the expand-sidebar and new-task controls unobstructed; on Windows
  and Linux its drag rectangle also leaves the window controls clear. On all
  platforms the fixed work-panel toggle and the page Close button have
  separate hit rectangles, whether the sidebar is open or collapsed.
- a page whose view is no longer offered (plugin disabled or uninstalled, view
  grant revoked, plugin not active in the current project) returns to the
  conversation and leaves the history, so back / forward cannot reopen it.
- Settings, search, and blocking dialogs hide the native page while open and
  restore it when they close. A page that fails to load shows a retry action.
- the work panel is hidden while a plugin page is open; it reappears unchanged
  on return.

A sidebar view cannot set `acceptsTranscriptSelection`. It takes `location`
like a work panel view (`piViewOpen` with a `location` above 8 KiB rejects with
`INVALID_ARGUMENT`). It opens from its sidebar entry or from `ui.revealView`
made by the plugin process or its own panel or view (§ui); only a trusted user
gesture raises the main window.

`views[].scope` chooses how many pages a view has. It is independent of
placement:

| scope | pages | entry URL parameters |
| --- | --- | --- |
| `global` (default) | one for the app | none — the URL is exactly what it was before scopes existed |
| `project` | one per local project | `piViewScope=project`, `piProjectPath` |
| `session` | one per local conversation | `piViewScope=session`, `piSessionId`, `piProjectPath` |

The host derives the page from the conversation the request names (or the
current project when none is selected); a plugin cannot address another
project's or conversation's page. A project or session view cannot open without
a local project / conversation: the work panel tab shows its load-failure
state, and a sidebar page shows an "open a project / conversation" empty state.
Remote projects and conversations have no scoped pages.

Switching conversations re-targets a view only when its page changes:

- a `project` view that is on screen stays attached, and is neither replaced nor
  reloaded, when the user switches to another conversation of the same project;
  the incoming conversation's panel opens on that view (adding its tab if it
  never had one). Switching to another project shows that project's page.
- a `session` view shows the incoming conversation's own page.
- a `global` view keeps the per-conversation tab behavior it always had.

Pages are kept with the same LRU budget as other docked views. A session page
is released when its conversation is deleted, project and session pages are
released when their project is removed, and all of a plugin's pages are
released when it is disabled, reloaded, or uninstalled.

### 6.1 Floating widgets

A manifest may declare `"ui": { "shape": "widget" }`. The panel then opens as a
floating widget: the same sandboxed, permission-gated page in a transparent,
frameless window with no 46px drag band, no control capsule, and no rectangular
native shadow. The page owns its whole rectangle and normally paints a
silhouette smaller than it — a round orb, for instance — so the host must not
draw a frame around that silhouette.

- `--pi-plugin-titlebar-height` is `0px`, and the legacy additive top offset is
  not applied either, whatever chrome marker the page declares.
- The placement is published before page scripts run as
  `document.documentElement.dataset.piPluginPanelShape`: `panel`, `widget`, or
  `view`.
- Dragging uses a whole-window drag map: empty space moves the window, while
  standard controls (`button`, `input`, `a`, `[tabindex]`, …) and every element
  marked `data-pi-plugin-no-drag` stay clickable.
- A widget has no capsule, so the host owns an equivalent menu behind the
  surface's own context menu: close, minimize, and always on top. A plugin may
  still close its own widget through `ui.closePanel()`.
- `ui.width` / `ui.height` are honoured down to 120×120 (a panel's minimum stays
  360×280). `ui.alwaysOnTop` pins a widget above other windows, and
  `ui.resizable` defaults to `false` for a widget and `true` for a panel.
- Nothing else changes: same preload, same `pluginBridge` channels, same
  permission gate, same session partition and egress policy.

A docked view may also be given one subject to show. The `location` a work-panel
tab already carries is delivered to any contributed view — not only
`pi.browser`, whose address bar keeps its own navigation channel: on creation it
travels as the view entry URL's `piViewOpen` query parameter, and once the
document has finished loading it arrives as the `view:open` event. If the page
has not installed its first `view:open` subscription yet, preload retains the
latest request for both ordinary and standby pages. It delivers that request
in a microtask after subscription, allowing the plugin to consume its older
initial URL first; unsubscribing before delivery cancels that callback. A location
that reaches the host before the first load restarts the load instead, and a
view that is already loaded is never navigated, so unsaved work inside a plugin
is not discarded. Explicit opens carry an optional request identity: distinct
ids deliver even for the same path; a repeated id is idempotent. Legacy calls
without an id retain path deduplication. The payload is
opaque to the host — each plugin decides what its `location` means — and it
needs no permission and adds no SDK method.

The host validates the sender and forwards calls to the plugin runtime,
which handles these built-in channels before falling back to `onPanelInvoke`:

| Channel | Required permission |
|---|---|
| `ui.showToast`, `ui.closePanel` | None beyond the loaded panel |
| `ui.notify` | `notify` |
| `ui.getNotificationPermission`, `ui.requestNotificationPermission`, `ui.showNativeNotification` | `notify` |
| `plugin.getSettings`, `workspace.get`, `projects.list`, `app.getAppearance` | None |
| `app.setTheme`, `themes.upsert`, `themes.remove`, `themes.list`, `themes.setVariables` | `ui.theme` |
| `models.list` | `models.list` |
| `fs.readText`, `fs.stat`, `fs.readRange`, `fs.readPreview`, `fs.openDefault`, `fs.openInBrowser`, `fs.reveal`, `fs.glob`, `fs.list`, `fs.requestDirectory`, `fs.registerDropped` | `fs.read` |
| `fs.writeText` | `fs.write` |
| `clipboard.readText`, `clipboard.getHistory` | `clipboard.read` |
| `clipboard.writeText` | `clipboard.write` |
| `shell.openExternal` | `shell.openExternal` |
| `net.fetch` | `net.fetch` |
| `net.getCapabilities` | None |
| `session.getActive` | None |
| `session.artifacts.list`, `session.artifacts.reveal` | `session.artifacts.read` |
| `session.artifacts.preview`, `session.artifacts.saveAs` | `session.artifacts.read` and `session.artifacts.preview` |
| `ui.revealView` | `ui.view` |

`plugin.setSettings`, `fs.remove`, and arbitrary Electron IPC are not exposed. A
channel the host does not implement itself is forwarded to the plugin's
`onPanelInvoke(channel, payload)`, so a plugin may define its own panel ↔ main
channels. Electron main brokers every custom channel call before the handler
executes in the plugin's child process; the panel never calls the child directly.
A plugin that exports no `onPanelInvoke` gets `UNSUPPORTED` from its own
process. The `skill.list` / `read` / `create` / `update` / `remove` / `setEnabled`
operations used by the bundled skill manager are plugin-owned `onPanelInvoke`
channels, not general host bridge APIs.

### Panel events (host -> panel)

`window.pluginBridge.on(event, handler)` receives host-pushed events. The host
sends the same events to detached panel windows and to docked work-panel views.
Delivered today:

- `appearance:changed` — payload is the `PluginAppearance` above, sent when it
  actually changes: palette, language, or the Appearance type scale
  (`fontScale`); an unrelated settings write sends nothing. A panel restyles and
  relabels live, and redraws its non-CSS surfaces (canvas, PDF, image) with the
  new `fontScale`. Do not multiply page CSS by it: the host already zoomed the
  page.
- `workspace:changed` — payload is the `workspace.get()` object or `null`,
  sent when the open project changes: the primary `path` and `name`, plus
  `projectId` and `roots` when the folder belongs to a project group
  (ADR 0263).
- `view:open` (docked work-panel views only; a detached `ui.panel` window never
  receives it) — payload is `{ path: string; requestId?: string }`. A cold
  entry carries the path in `piViewOpen` and its optional id in
  `piViewOpenRequestId`. Treat different ids as distinct requests, including
  identical paths; deduplicate repeated ids, not their paths. Without an id,
  retain legacy path deduplication. Ids are non-empty and at most 256 characters.
  The host consumes identified requests in their owning tab, so ordinary
  remounts and A-to-B-to-A session switches do not replay delivered commands.
  A plugin recreation may restore the last subject into a new page; a live
  page is never navigated to execute an open.
- `view:selection` — payload is `{ sessionId: string; text: string }`. A view
  with `acceptsTranscriptSelection: true` receives this only when the user
  selects its item in the transcript menu. Register the listener in the
  view's initial script. The host waits for the document to load, discards
  a pending excerpt if the user has switched sessions, and delivers each
  accepted click to that view only. The text is under 64 KiB in UTF-8.
- `session:turnEnded` — the same payload as the plugin-process event in §5,
  sent when a host turn reaches a terminal state.
- `session:activated` — the same payload as the plugin-process event in §5, sent
  to docked views whenever the selected session, its project, or its running
  turn changes. A detached `ui.panel` window is application-scoped and does not
  belong to a session, so it is the one surface that never receives this event.

## 7. Call auditing

Any of the following calls must be logged for audit:

- fs.writeText
- fs.stat, fs.readRange, fs.remove, fs.requestDirectory, and every refused fs call (with its path and
  `errorCode`), plus each consent answer and why it was asked (`scope` / `rate`)
- fs.openDefault (with its root-relative path and whether the OS open succeeded)
- fs.openInBrowser (with its root-relative path and whether the Browser open was accepted)
- fs.reveal (with its root-relative path and whether the file manager reveal succeeded)
- fs.readPreview (with its root-relative path and classified `kind`)
- execute after agent.registerTool (including tools discovered from a plugin's
  MCP servers)
- net.fetch
- shell.openExternal
- clipboard.read/write (may be sampled)
- clipboard.getHistory (with the returned entry count)
- bus.publish / bus.subscribe / bus.unsubscribe (with the topic and fan-out size)
- browser.navigate / evaluate / cdp / openExternal
- service start / stop / restart
- models.list (returned row count)
- session.getLlmContext (session id, message count, truncated flag — never transcript text)
- session.getActive (the selected session's presence, never its transcript)
- ui.revealView (view id, placement, session id for a work panel view, whether a location was carried)
- agent.complete (model key, sizes, usage — never prompt or completion text)
- agent.run (run metadata and outcome only — never prompt, completion text, tool arguments, or raw cache key)
- provider.oauth (plugin id, declared provider id, operation, result/error code — never credential contents)

Log fields:
- pluginId
- api
- ts
- sessionId?
- ok / errorCode
- status / retryAfter (`net.fetch`: the upstream status of a completed call, and
  for a failed one the `Retry-After` it stated — never the header set or body)

## 8. Versioning strategy

The manifest authoring contract uses `schemaVersion: 1`; the current injected
API has no `apiVersion` property or negotiation call. Prefer additive APIs,
feature-detect optional methods, query `net.getCapabilities` for redirect modes,
and handle `UNSUPPORTED` on older hosts. Public SDK types and runtime dispatch
are the current callable surface; planned names do not become callable by being
listed in a document.

## 9. Implementation status

The desktop plugin runtime now implements the MVP host API surface used by local and marketplace plugins:

- `app.*`, `plugin.*`, `commands.*`, `ui.*`, `workspace.*`
- `fs.readText` / `fs.stat` / `fs.readRange` / `fs.readPreview` / `fs.openDefault` / `fs.openInBrowser` / `fs.reveal` /
  `fs.writeText` / `fs.glob` / `fs.list` / `fs.remove` / `fs.requestDirectory`,
  bounded by `manifest.fs` (ADR 0088)
- `agent.registerTool` / `unregisterTool` / `agent.complete` / `agent.run`
- `speech.registerAdapter` / `unregisterAdapter` (`speech.adapter.register`)
- `models.list`, `session.getLlmContext`
- `session.getActive` and the `session:activated` event (`ui.revealView` needs `ui.view`)
- `onProviderOAuth` and `pi.providers.oauth.prompt` / `notify` (`provider.oauth`)
- `clipboard.*`, `shell.openExternal`, `net.fetch`
- `browser.*` (guest CDP; `browser.cdp`)
- `services.register` / `unregister`, `bus.publish` / `subscribe`, `events.on` / `off`
- `keyboard.registerGlobalShortcut` / `unregisterGlobalShortcut` / `listGlobalShortcuts`
  (`keyboard.globalShortcut`; the host owns Electron `globalShortcut`)
- `net.websocket.connect` / `send` / `close` (`net.websocket`; host-owned
  sockets, allowlist-confined, bounded, released with the plugin)

`pi.audio.*` is present in the plugin host process and callable: all ten
methods are gated by `audio.capture.background` / `audio.playback.background`,
and this branch ships no device backend, so an authorized call is answered with
a coded `UNSUPPORTED` refusal under the method's own audit entry
(`audio.<method>`, `ok: false`); `onInputFrame` / `offInputFrame` throw the same
code synchronously because they cannot reject. No device is opened.

Native plugin notifications use the Electron main-process notification surface;
they do not create durable rows in the task notification inbox and do not
activate a session on click.

Skills and MCP servers are manifest contributions with no general runtime
registration API. Themes also support the permission-gated `pi.themes` runtime
registry, and providers remain manifest-owned. Composer, session import/read/
update/delete, usage, project, and desktop APIs follow their separate grants.

All high-risk entry points assert declared+granted permissions and emit audit log lines.
Plugin panels no longer receive the full `pi` object; they use `window.pluginBridge.invoke`.

Renderer ES modules may import `react/jsx-runtime` or
`react/jsx-dev-runtime` for automatic JSX. The host import map exposes both of
its runtimes alongside `react`, `react-dom`, and `react-dom/client`, before
evaluating plugin entries. This keeps compiled JSX, hooks and context on the
host React instance in production and development builds.

A renderer may set optional `restoreOnly: true` when ensuring a consumed tab
surface. Main validates this as a boolean. The retained location and request id
initialize a newly created page, but do not deliver a command to an existing
page. This prevents A-to-B-to-A navigation from replaying consumed requests.
