# 01. Plugin System

## 0. Frozen implementation defaults

- Plugin tool exposed names use forced prefix `plugin_<pluginIdSafe>_<toolName>` (D015)
- enable→load failure auto-disables plugin (D017)
- uninstall deletes plugin data by default (D016)
- plugin settings secrets not allowed in MVP (D018)
- runtime target remains separate process; M4 may use host-managed sandboxed runtime (D009)
- every extension carries `enabled` plus an activation scope; both plugins and the
  user's own MCP servers and skills are global or limited to named projects (D192)
- user MCP tools use the prefix `mcp_<serverId>_<toolName>`, disjoint from D015's
  plugin namespace (D193)

Plugin tools are hidden and denied in Plan/Goal by default. A runtime tool
registration may opt in with non-empty `planSafeActions`; only an `args.action`
in that list may execute in those modes. The list is checked against the schema's
action enum when present. Keep the manifest descriptor and runtime registration
in sync: the runtime registration drives the executable tool. Risk `low`, session
grants, and `auto` do not substitute for the declaration. Host policy and the
plugin runner both check it; a disallowed runner action is `PERMISSION_DENIED`.
The declaration is an author assertion of read-only behavior, not a side-effect
sandbox (ADR 0211).

## 1. Goals

Give PI-Desktop extensibility similar to established desktop plugin ecosystems (e.g. VS Code extensions):

- Users can install / enable / disable / uninstall plugins
- Developers can build custom plugins
- Plugins can extend commands, panels, tools, and Agent capabilities
- The platform keeps a security boundary and does not hand full system privileges directly to arbitrary third-party code

In one sentence:

> **PI-Desktop is the host; plugins are capability packs.**

## 2. Design goals

### Patterns adopted from established plugin ecosystems
- Directory-based plugin installation
- Capabilities declared in a manifest file
- Feature keyword / command triggers
- A dedicated plugin management page
- Developer mode for loading local plugins

### Differences (because we are an Agent desktop)
- Plugins are not just small utility panels; they can also extend:
 - Agent Tools
 - Skills
 - MCP bridge
 - Session commands
 - Settings
- High-risk capabilities must go through the permission framework
- Brokered host APIs require declared grants; raw Node code in the plugin process
  is trusted user-privileged code, while isolated panels have no Node integration

## 3. What plugins can do

### MVP-Plugin scope (first iteration of the plugin system)
1. **Command plugins**: register command palette actions
2. **Panel plugins**: open a plugin UI panel (iframe / webview sandboxed page)
3. **AgentTool plugins**: provide new tools to the agent
4. **Skill plugins**: provide loadable skill documents/flows
5. **Theme plugins**: ship a CSS file that overrides the design tokens

### Beyond the MVP scope (implemented)
6. **Work panel view plugins**: dock isolated HTML views in the app's work panel
7. **MCP server plugins**: declare stdio or remote HTTP MCP servers whose tools
   join the agent's tool set
8. **Background service plugins**: keep a supervised resident worker alive
9. **Inter-plugin message bus**: publish/subscribe over declared topics

### Later
- Billing / signed plugins
- Enterprise private plugin sources

**Current implementation:** the Plugins page can browse and install packages
from the official marketplace provider. Per-plugin auto-update is opt-in and
refuses silent permission expansion. This is not a capability-sandboxed runtime:
plugin main processes retain raw Node built-ins, so marketplace packages are
unrestricted user-privileged code until the planned sandbox is implemented.

## 4. Plugin shape

Each plugin is a directory:

```text
my-plugin/
├── manifest.json # required
├── package.json # optional (if it carries build artifacts / dependency metadata)
├── main.js # plugin entry; host injects the brokered pi API
├── renderer/ # plugin UI (static assets)
│ ├── index.html
│ └── assets/
├── skills/ # optional
├── themes/ # optional (`.css` files declared in contributes.themes)
├── tools/ # optional (declarative tool schema)
├── icon.png
└── README.md
```

### Install location

```text
<dataRoot>/plugins/
 ├── installed/
 │ └── <plugin-id>/
 ├── disabled/
 └── cache/
```

Developer mode can load a local path directly, without copying it into `installed`.

## 5. manifest.json (core contract)

```json
{
 "schemaVersion": 1,
 "id": "demo.hello",
 "name": "Hello Plugin",
 "version": "0.1.0",
 "description": "Example plugin",
 "author": "you",
 "main": "main.js",
 "ui": {
 "panel": "renderer/index.html",
 "width": 480,
 "height": 360
 },
 "contributes": {
 "commands": [
 {
 "id": "hello.say",
 "title": "Hello: Say",
 "keywords": ["hello", "hi"],
 "category": "Demo"
 }
 ],
 "agentTools": [
 {
 "name": "hello_echo",
 "description": "Echo text back",
 "risk": "low",
 "schema": {
 "type": "object",
 "properties": {
 "text": { "type": "string" }
 },
 "required": ["text"]
 }
 }
 ],
 "skills": ["./skills/hello.md"],
 "settings": [
 {
 "key": "greeting",
 "type": "string",
 "default": "Hello",
 "title": "Greeting"
 }
 ]
 },
 "permissions": [
 "ui.panel",
 "agent.prompt.inject",
 "clipboard.read",
 "clipboard.write",
 "notify",
 "fs.read",
 "fs.delete",
 "agent.tool.register"
 ],
 "fs": {
 "read": { "scope": ["**/*"] },
 "delete": { "own": true }
 },
 "engines": {
 "piDesktop": ">=0.1.0"
 }
}
```

### Field constraints
- `schemaVersion` is required; the current format is `1`. The Rust host
  (`crates/host-core/src/plugins/manifest.rs`) rejects a missing field but does
  not currently compare its value with `1` (manifest spec §7).
- `id` is globally unique; reverse-domain naming is recommended
- `version` follows semver
- `permissions` must be declared explicitly
- Undeclared permissions default to none
- A manifest that fails validation is refused

## 6. Plugin runtime model

Uses **three-layer isolation**:

```text
Host Main (PI-Desktop)
 ├─ PluginManager
 ├─ PluginPermissionGateway
 ├─ Plugin Sandbox / Worker
 └─ Plugin Panel (Renderer iframe/webview)
```

### 6.1 Host Main
- Install / uninstall / enable / disable
- Validate manifest
- Authorization management
- Route command and tool calls

### 6.2 Plugin Runtime (separate process)
The plugin has no live Electron Main objects. Its `pi.*` calls are brokered,
but raw Node built-ins run with the user account's privileges; process isolation
is not an OS capability sandbox.

**Implemented today (ADR 0008):** each plugin's main module runs in its own
`utilityProcess` (`electron/main/plugin-host-process.mjs`) and reaches the host
only through JSON RPC to the broker in `electron/main/plugin-runtime.ts`, which
enforces the API allowlist and the permission gateway. Plugin code never gets a
host object. Importing private host modules is not a supported plugin contract.

Still open: capability sandboxing inside the plugin process (raw Node built-ins
are reachable there) and CPU/memory limits.

### 6.3 Plugin Panel UI
- Load the plugin page in a dedicated sandboxed `BrowserWindow` and isolated
  per-plugin session partition
- Keep a newly created panel hidden until its initial page load settles. Bound
  that wait to 15 seconds; if it does not settle, destroy the hidden window and
  reject the open request with `PANEL_LOAD_TIMEOUT`. Preserve the original error
  when the page load fails on its own.
- Closing a panel (capsule close, disable, uninstall, or crash teardown) must
  not read a destroyed `BrowserWindow` or its `webContents`. The host copies
  any contents identity needed for drop-record cleanup while the window is
  still alive so the `closed` handler cannot raise `Object has been destroyed`.
- Use a frameless window on macOS, Windows, and Linux. The preload reserves
  exactly a transparent 46px drag band and renders only a minimal fixed
  top-right capsule with three controls: minimize, maximize/restore, and close.
  Native traffic lights and host-rendered panel titles are not shown. The drag
  band is not clickable outside the capsule; development panels show a
  localized reminder.
- Panel titles may remain a legacy string or a localized `{ "en": string,
  "zh-CN": string }` object for the native window identity and launcher
  metadata, but the host does not render that title inside the panel.
- The capsule follows the loaded plugin page's computed background and text
  colors. The active PI-Desktop theme (`light` / `dark`, including a plugin
  theme's base palette) is the fallback while the page is transparent.
- Expose the drag-band height as `--pi-plugin-titlebar-height: 46px`;
  normal-flow content is offset automatically, while fixed/sticky plugin UI
  must use `top: var(--pi-plugin-titlebar-height, 46px)` rather than `top: 0`.
  A plugin-owned toolbar may use `-webkit-app-region: drag`, with
  `-webkit-app-region: no-drag` on its interactive controls.
- Current panel pages declare `<meta name="pi-plugin-chrome" content="v2">`
  and use the published variable for their own top spacing. The host does not
  add padding to these pages, avoiding a duplicated safe band; pages without
  the marker retain the legacy additive offset for compatibility.
- A panel that needs to paint a full-bleed surface beneath the host band may
  opt into `<meta name="pi-plugin-chrome" content="v3">`. The host keeps the
  same 46px capsule geometry but splits native dragging into empty-space
  segments. Standard controls and elements marked with
  `data-pi-plugin-no-drag` are holes in that map, so they can receive pointer
  input while blank space remains draggable. The default `v2` contract remains
  strict for existing panels.
- Stable scrollbar gutters belong on the panel's actual content scroller, not
  on the root `html`/`body` viewport as well. Windows' classic scrollbar
  rendering makes a duplicated root reservation visible as an empty right-side
  rail outside the plugin surface.
- The host preload applies the global 6px, trackless, reveal-while-interacting
  scrollbar contract to docked and detached plugin panel documents. External
  pages loaded inside the Browser guest remain page-owned and are not restyled.
- The plugin owns its title, toolbar, and every other visible panel surface.
- Render the host capsule in a closed preload-owned Shadow DOM so plugin CSS
  cannot restyle its controls
- Can only call the safe APIs exposed by the plugin preload
- Cannot access the host DOM / host store by default

## 7. Host API (callable by plugins)

Injected global: `pi`; `plugin` is one namespace within it. The complete method
index is in the [development guide](../../plugin-development.md#13-complete-sdk-surface-and-source-map).

### Basics
- `pi.app.getVersion()`
- `pi.plugin.getManifest()`
- `pi.plugin.getSettings()`
- `pi.plugin.setSettings(partial)`
- `pi.commands.register(command)`
- `pi.ui.openPanel(options?)`
- `pi.ui.showToast(message)`
- `pi.ui.notify({ title, body })`
- `pi.ui.getNotificationPermission()`
- `pi.ui.requestNotificationPermission()`
- `pi.ui.showNativeNotification({ title, body? })`

### Workspace metadata and scoped files

Metadata reads need no permission; file operations require their declared grants.

- `pi.workspace.get()`
- `pi.projects.list()` — read-only durable project metadata, including ungrouped rows
- `pi.fs.readText(path)`
- `pi.fs.openDefault(path)` // open the selected file with the OS-associated app
- `pi.fs.openInBrowser(path)` // open an HTML file in the work-panel Browser
- `pi.fs.reveal(path)` // show the selected file in the OS file manager
- `pi.fs.writeText(path, content)` // high risk
- `pi.fs.glob(pattern)`

### Agent (requires permission)
- `pi.project.create({ path })` // `project.create`; returns a durable project id without activating it
- `pi.agent.registerTool(tool)`
- `pi.agent.unregisterTool(name)`
- `pi.models.list()` // `models.list`
- `pi.session.getLlmContext()` // `session.read`; in-flight tool session only
- `pi.session.import()` / `importBatch()` // `session.import`; declared sources only
- `pi.session.list()` / `get()` / `listMessages()` // `session.read.own`
- `pi.session.rename()` // `session.update.own`
- `pi.session.delete()` // `session.delete.own`
- `pi.usage.listTurns()` // `usage.read`; read-only completed-turn facts, no message bodies
- `pi.agent.complete(input)` // `agent.complete`; host-owned one-shot

Skills are contributed declaratively (`contributes.skills` + `agent.prompt.inject`),
not invoked by the plugin: the host puts the catalog in the system prompt and the
model loads a body through the built-in `Skill` tool (D174). There is no
imperative `appendSystemHint` host API. When the body is loaded,
the tool result also identifies the `SKILL.md` location and the directory to use
when resolving relative references; the catalog remains metadata-only.

### Background services (requires `background.service`)
- `pi.services.register({ id, start, stop? })`
- `pi.services.unregister(id)`

Registration is local bookkeeping; the broker starts a service only when the
manifest declared it and the permission was granted, and supervises restarts.

### Message bus (requires permission)
- `pi.bus.publish(topic, payload)` // `bus.publish`
- `pi.bus.subscribe(pattern, handler)` → `unsubscribe()` // `bus.subscribe`
- `pi.events.on(event, handler)` / `pi.events.off(event, handler)` // host pushes,
  including the raw `bus.message` stream

### Clipboard / system (requires permission)
- `pi.clipboard.readText()`
- `pi.clipboard.getHistory()` // text and images, newest first
- `pi.clipboard.writeText(text)`
- `pi.shell.openExternal(url)` // confirmation by default
- `pi.net.fetch(input)`

`pi.ui.notify` is an in-app Toast. Native plugin notifications use the
Electron main-process notification API and share the manifest `notify`
permission. `requestNotificationPermission()` returns the best-effort native
permission state (`granted`, `denied`, `unknown`, or `unsupported`) after
performing a short native probe. These notifications are not durable task
inbox records and do not activate a session when clicked.

### Explicitly not provided directly
- Arbitrary host-internal Electron objects
- Arbitrary absolute-path access through the brokered `pi.fs` APIs

The broker does not provide Node capabilities directly. However, the current
utility-process plugin runtime is not a Node capability sandbox: plugin code can
reach raw Node built-ins independently of `pi.*`. The permission model below
therefore applies only to brokered APIs until runtime sandboxing is delivered.

## 8. Permission model

### Permission list

| permission | Risk | Description |
|---|---|---|
| `ui.panel` | low | Show panel |
| `ui.view` | low | Contribute work panel views |
| `ui.theme` | low | Contribute a theme CSS file |
| `clipboard.read` | medium | Read the current clipboard and host-retained clipboard history |
| `clipboard.write` | medium | Write clipboard |
| `notify` | low | System notification |
| `fs.read` | medium | Read the paths `manifest.fs.read` lists |
| `fs.write` | high | Write the paths `manifest.fs.write` lists |
| `fs.delete` | high | Delete the paths `manifest.fs.delete` lists, to the OS trash |
| `agent.tool.register` | high | Register agent tool |
| `agent.prompt.inject` | high | Inject prompt; activates `contributes.skills` |
| `net.fetch` | high | Network request |
| `shell.openExternal` | medium | Open external link |
| `mcp.server.local` | high | Spawn a stdio MCP server |
| `mcp.server.remote` | high | Connect a remote HTTP MCP server |
| `background.service` | medium | Keep a resident service running |
| `bus.publish` | medium | Publish to declared bus topics |
| `bus.subscribe` | medium | Subscribe to declared bus patterns |

Themes, MCP servers, services, and bus topics are declared in the manifest, so
their permission is checked at validation time as well as at runtime — see
[13-plugin-permissions-matrix.md](13-plugin-permissions-matrix.md).

The three file permissions carry a range as well as a switch: `manifest.fs` says
which paths each mode may touch, and `manifest.net.domains` does the same for
egress. A file permission with no declared scope has no standing reach — every
access asks the user. The pre-scope names (`fs.read.workspace` and friends) still
load and are downgraded to the minimum safe equivalent (ADR 0088).

### Authorization timing
1. Show the declared permission list at install or upgrade review time
2. Only granted permissions are passed to the brokered runtime; missing grants
   fail the corresponding `pi.*` call
3. Users can revoke permissions on the plugin management page; a reload is
   required for a running plugin to observe the changed grant set

Out-of-scope filesystem calls and dangerous desktop-control operations use
host-owned per-call consent. Raw Node API access has no OS capability sandbox.

## 9. Command palette

The global command palette supports:

- Searching plugin commands
- Keyword triggers
- Case-insensitive substring matching over title, category, and keywords

Commands are merged into global search's Commands section. There is no
command-specific recently-used ranking, and category participates in matching
without grouping the display. See [09-plugin-command-palette.md](09-plugin-command-palette.md).

Interaction flow:

```text
User opens the command palette
 → types a keyword
 → matches a plugin command
 → executes the command handler
 → opens a panel or triggers an agent/tool
```

Shortcut (recommended):
- macOS: `Command+Shift+P` or custom
- support quick launcher invocation later

## 10. AgentTool plugin mechanism

After a plugin registers a tool:

1. PluginManager validates the schema and permissions
2. ToolHost wraps the tool
3. Every call first passes through permissions and audit
4. Actual execution lands in the plugin runtime
5. The result is normalized before being returned to the agent

The wrapping layer must add:
- timeout
- argument validation
- error normalization
- audit logging
- a disable switch

## 11. Plugin lifecycle

```text
discover → validate → install → enable → load → running
 ↘ disable → unload
 ↘ uninstall → purge
```

Hooks:
- `onInstall`
- `onLoad`
- `onEnable`
- `onDisable`
- `onUnload`
- `onUninstall`

**Implemented today:** the runtime (`apps/desktop/electron/main/plugin-runtime.ts`) invokes `onLoad` (when a plugin is loaded on load/enable) and `onUnload` (in the plugin process, before it is stopped, 5s budget); unloading tears down the plugin's registered commands and tools. The other hooks are historical plans, absent from the public `PluginModule` type and not fired.

**Planned:** once the full lifecycle lands, hooks fire in this order: install → enable → load → (running) → unload → disable → uninstall. See [05-plugin-lifecycle.md](05-plugin-lifecycle.md) for the detailed sequence.

Failure policy:
- load failure: mark error, do not affect host startup
- tool execution failure: return a tool error, do not crash the main process

## 12. Extensions UI

The app shell's dedicated **Extensions** destination owns everything a user adds
to the app. Do not duplicate any of it in Settings.

The Extensions destination has two tabs because it is a plugin surface:

| Tab | Contents |
|---|---|
| Installed | Plugins, grouped: needs attention, updates, active, disabled |
| Marketplace | Browse and install |

MCP, Skills, and Subagents are managed in the three independent Settings > Agent
pages. They are not duplicated in Extensions. Plugin features remain:
- Local install (choose directory / zip)
- Developer load (path)
- Activation scope (off / this project / everywhere)
- Uninstall
- View permissions
- View logs
- Open plugin directory

Status indicators:
- enabled
- disabled
- error
- dev-loaded

### 12.1 The activation-scope control

One control serves all three kinds (D192). It is a three-segment track ordered
by increasing reach — **Off → These projects → Everywhere** — so widening and
narrowing are the same gesture in opposite directions, plus a summary chip that
opens the project picker when the middle segment is active.

Rules the control encodes:
- Choosing "these projects" with nothing picked yet seeds the currently open
  project, so the common case is one click.
- Switching to "everywhere" or "off" keeps the project list, so going back
  restores it.
- A project already scoped but no longer in the recent list still appears in the
  picker, or the scope could never be undone.
- A project-scoped extension with an empty list warns instead of silently doing
  nothing.

### 12.2 MCP management in Settings > Agent

- The MCP page has independent global and selected-project columns rooted at
  `~/.agents/servers` and `<project>/.agents/servers`.
- Add and Edit reuse `McpEditorSheet`, including stdio/HTTP transport cards,
  environment/header rows, validation, duplicate checks, and Test connection.
- Enablement is app-local and project records shadow global records before the
  active runtime filters disabled rows.
- A previously advertised user MCP tool remains routable after transport loss
  or a saved connection edit. The next call re-handshakes the current saved
  server and validates the tool against its fresh list before dispatch; no
  additional `ToolSearch` is required. Unknown names cannot trigger discovery.
- Enablement and project scope are checked before and after recovery. Removing
  a server or disposing the runtime discards its remembered names; an obsolete
  in-flight handshake cannot restore them. Concurrent calls share a handshake.
- A failed recovery reports `UNAVAILABLE`. Session assembly does not repeatedly
  dial the failed server. Each turn retains the last tool declarations for that
  connection; a later explicit tool call retries the handshake
  and can recover without an edit or Test connection. Removed tools return
  `TOOL_NOT_FOUND`. Recovery never replays a failed `tools/call`, which may
  already have performed a mutation. An HTTP timeout, failed session repair, or
  proxy response of 502, 503, or 504 marks the connection failed. Cancelling
  a call releases its wait for recovery without stopping a shared handshake. If a settings probe fails during a business call,
  explicit recovery waits for that call to finish before replacing its client.
- Session assembly connects at most 16 active servers per workspace. Servers
  beyond that cap are excluded from that workspace's catalog, Composer commands,
  and tool dispatch. They report `skippedOverCap` so the Settings page explains
  why they produced no tools.
- Test connection uses the requested settings project, or the currently open
  project when no project is supplied. It retries that workspace and clears the
  same server's other idle failed workspace connections, so a successful test
  cannot leave later project sessions stuck on an earlier failure. Healthy
  connections in other projects, active tool calls, and ongoing handshakes are
  preserved. The returned test status describes the tested workspace.

- A Streamable HTTP request that actually carried the session id obtained by
  `initialize` and receives HTTP `404` invalidates that cached session. The
  client shares one fresh handshake and full catalog discovery across concurrent
  callers, within the original call deadline. A tool call still returns its
  original failure even if the replacement handshake fails. HTTP status alone
  cannot establish whether a proxy or handler failed after execution, so the
  client never resends it automatically. Later explicit
  calls reuse the repaired connection and validate against the fresh catalog.
  Cancellation, close, configuration changes, and narrowed scope stop recovery
  or prevent later dispatch. Already accepted calls on the retiring transport
  may finish without being replayed. Old replies, close callbacks, and settings
  probes cannot overwrite the replacement session. An expiry probe without a
  replacement reports `idle` and permits rediscovery. A session-bearing
  cancellation notification's `404` also retires the stale session without
  restarting the canceled call. Catalog assembly adopts background recovery
  completed after caller cancellation or timeout. Repeated
  failures do not recurse; a later explicit call can recover. Initial or
  stateless `404`, cross-origin requests without a forwarded session, other HTTP
  errors, network failures, timeouts, JSON-RPC errors, and tool errors do not
  trigger this session repair. A generic HTTP `404` after actual execution
  receives the same no-replay guarantee as a genuine session-expiry response.
- A configured `mcp-protocol-version` header override replaces the built-in
  version only on its configured origin. Cross-origin redirects keep the
  built-in protocol version and receive none of the configured headers or
  session id.
- Streamable HTTP `202 Accepted` acknowledgements for notifications and client
  responses are not JSON-RPC replies. Any acknowledgement body is discarded,
  including plain-text `Accepted`; ordinary request replies still follow the
  JSON/SSE parsing and response-size limits.
- A streamable-HTTP server may write its JSON-RPC reply and keep the SSE stream
  open afterwards — keep-alives, or a session it ends on its own schedule. Each
  `text/event-stream` event is dispatched as it arrives, so a handshake or a
  `tools/list` page completes on its reply instead of on the end of the stream.
  The request budget still bounds the exchange: a server that never replies
  still times out, and a stream left open past its request is aborted.
- A user-configured `http` server that still speaks the 2024-11-05 HTTP+SSE transport rejects
  the streamable initialize POST. When that POST fails with `400`, `404`, or
  `405`, the client follows the MCP backwards-compatibility path: it opens
  `GET <url>` as an event stream, waits for the `endpoint` event, and then
  POSTs every message to that endpoint while replies arrive on the stream. The
  endpoint must share the configured URL's origin because it receives the
  configured headers. Other statuses, including `401`, never fall back. A
  server that rejects both transports keeps the original streamable HTTP error,
  except that authentication and permission errors from the GET take precedence.
  The transport chosen by initialize is fixed for the session; closing the
  client aborts the stream even while the endpoint event is still pending, so a
  late endpoint cannot resurrect the connection, and a stream that ends closes
  the session. Invalid
  JSON or a non-object message on the legacy stream closes the session and
  fails pending calls immediately, without logging the response body.
- The MCP row shows “Authorization required” only when runtime status explicitly
  reports `authRequired`. Missing credentials, an untested connection, and
  non-authentication failures do not imply OAuth is required. A stored OAuth
  credential does not hide a subsequent authentication failure. Manual OAuth
  authorization remains available from the HTTP server menu.

### 12.3 Skills management in Settings > Agent

- The page lists bundled skills in a **Built-in skills** group above the
  user-owned global and project groups. Each bundled skill has a global
  enablement switch, enabled by default. The user can turn a bundled skill off
  without editing or removing its packaged document.
- A disabled bundled skill is omitted from the effective session catalog and
  Composer's `/skill:<id>` entries. A stale direct `Skill` load reports that
  the skill is disabled. The activation state lives in the separate
  `<data>/agent-capabilities/skill-builtins.json` file so scans of user-owned
  documents cannot prune it.
- Built-in skill activation controls the skill catalog and on-demand document
  loading only. It does not disable or unregister any agent tool associated
  with the skill; tool activation remains independent.
- The Skills page has independent global and selected-project columns rooted at
  `~/.agents/skills` and `<project>/.agents/skills`.
- Each column has a native single-file Import action and a folder Import action
  that can select multiple `<name>/SKILL.md` folders at once. The host imports
  selected folders independently, preserves sibling resources, and reports
  partial failures without undoing successful imports. The folder picker
  reopens at the parent of the last successfully imported source folder when
  that parent still exists; cancellation and all-failed batches leave that
  machine-local value unchanged.
- A `SKILL.md` import or scan uses the parent directory as the id when the
  frontmatter name is not an ASCII slug, and folded YAML descriptions still
  enter the catalog. A readable document is never dropped because its title is
  non-ASCII.
- The description is the catalog summary and the body is fetched only when the
  model invokes `Skill` (D174, D194).

## 13. Developer experience

Provide:

1. Plugin template: `npm create pi-desktop-plugin`
2. manifest schema validator
3. Developer hot reload (watch directory)
4. Example plugins:
 - Hello Panel
 - Workspace Greeter Tool
 - Clipboard Note

Local development flow:

```bash
# develop the plugin
cd plugins/hello
pnpm dev

# in PI-Desktop
Plugins → Load Development Plugin → choose directory
```

## 14. Relationship with the pi ecosystem

| Ecosystem object | Relationship |
|---|---|
| pi Skills | Can be distributed / managed by skill plugins |
| pi Extensions | A plugin contributes them as `contributes.agentExtensions` with the `agent.extension` grant; a pi CLI extension imports as a development plugin (D387 / D388, ADR 0214 / 0215, [16-trusted-extensions.md](16-trusted-extensions.md)) |
| MCP | A plugin declares MCP servers in `contributes.mcpServers`; their tools join the agent's tool set |
| Agent Tools | One of the most important plugin extension surfaces |

Principles:
- Do not exclude pi native capabilities
- But on the user side, call everything "plugins"

## 15. Security baseline (non-negotiable)

1. Plugins have no permissions by default
2. Plugins cannot directly access host renderer state
3. Plugins cannot read or write files outside the workspace by default
4. Plugin network capability is off by default
5. Plugin update / install requires integrity verification (signing later)
6. The host core process does not execute arbitrary Electron main code injected by a plugin

## 16. Phased rollout

### P0 (design first, can be prepared in parallel with M2/M3)
- manifest spec
- PluginManager skeleton
- local load / enable-disable
- command registration
- 1 example plugin

### P1
- plugin Panel UI
- permission-grant UX
- AgentTool registration and invocation
- plugin settings storage

### P2
- zip install
- plugin log center
- developer hot reload
- more official examples

### P3
- plugin marketplace
- signing and auto-update
- MCP plugin type
- background service plugins

## 17. MVP product strategy adjustment

The original MVP can hold off on opening a "full plugin marketplace", but should reserve:

- plugin directory
- manifest
- PluginManager interface
- at least one built-in / example plugin path

That is:

> **Have the plugin architecture first, then the plugin ecosystem.**

## 18. Acceptance (minimal usable plugin system)

1. Users can load a plugin from a local directory
2. Plugin commands appear in the command palette
3. Plugins can open their own panel page
4. Plugins can register a low-risk agent tool and invoke it successfully
5. Disabling a plugin immediately deactivates its commands and tools
6. A plugin crash does not cause the host to exit

## 19. Examples

Example plugin in the repo:

- `examples/plugins/hello`
