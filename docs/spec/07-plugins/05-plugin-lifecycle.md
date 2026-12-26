# 05. Plugin Lifecycle

## 1. Goals

Define the complete state machine from discovery to uninstall, guaranteeing:

- Predictable behavior
- Recoverable failures
- Auditable start/stop
- Consistency with command palette / AgentTool registration

## 2. State machine

```text
discovered
 → validated
 → installed
 → enabled
 → loaded
 → running
 → load_error
 → disabled
 → install_error
 → invalid
```

### State descriptions

| State | Meaning |
|---|---|
| discovered | Plugin directory or package scanned |
| validated | manifest / file integrity passed |
| installed | Written to the installed directory and registered |
| enabled | Enabled by the user, allowed to load |
| loaded | Runtime loaded, contribution points registered |
| running | Has an active panel / background logic |
| disabled | Installed but turned off by the user |
| load_error | Load failed after enabling |
| install_error | Install failed |
| invalid | Validation failed, unusable |

## 3. Lifecycle hooks

Plugins without `main` (manifest §2.1) enter the loaded catalog without a
child process, desktop hooks or restart timer. They become ready after
registration. Reload, disable, unload and shutdown remove their contributions.
Agent extensions still run in the agent sidecar under the existing grants.
The desktop hooks below apply to plugins with `main`.

**Implemented today:** the runtime (`apps/desktop/electron/main/plugin-runtime.ts`) invokes `onLoad` (when a plugin is loaded on load/enable) and `onUnload` (dispatched into the plugin process on unload/disable/reload/app quit, 5s budget — 1.5s on quit — then the process is stopped); unloading tears down the plugin's registered commands and tools. The other lifecycle names below are proposals, not members of the current `PluginModule` type.

`onProviderOAuth` is a provider operation callback, not a lifecycle hook. The
host invokes it only for an enabled plugin's declared OAuth provider during
user sign-in or token refresh; it receives an abort signal for cancellation,
unload, and timeout.

**Planned:** once the full lifecycle lands, hooks fire in this order:

1. `onInstall` (once, only after a successful install)
2. `onEnable`
3. `onLoad`
4. runtime events
5. `onUnload`
6. `onDisable`
7. `onUninstall`

### Invocation constraints
- Module evaluation plus `onLoad`: 15s; `onUnload`: 5s, shortened to 1.5s on quit.
  These are host budgets, not manifest-configurable timeouts
- A hook exception must not crash the host
- If `onLoad` fails, enter `load_error` and automatically roll back the contribution points already registered

### Window UI lifetime

Only a ready, enabled plugin in scope contributes host-rendered controls.
Custom renderer entries also require the renderer grant. A deferred entry
waits for a claimed tool or language candidate in an active local pane, or a
user-typed trigger outside composition. The first demand starts one load per
eligible window generation. An import failure is not retried on each render.
Removing eligibility withdraws pending activation callbacks, registrations,
styles, layers, draft listeners and tracked scopes before renderer `onUnload`.
A later generation cannot be activated by the old one's queued callback.

Visible-only components unmount independently of their registration and may
remount without reloading the module. Removing the registration aborts its
shared component loader and prevents late results from replacing a new entry.
Empty transcript slots do not add per-message registry listeners. Disabling
draft observation must not allow an old generation to overwrite a changed
draft, including a change back to the same text.

## 3.1 Resident services

A service declared in `contributes.services` is driven by the host, not by the
plugin's own hooks, so its window is strictly inside the plugin's lifetime:

1. `onLoad` completes and contribution points are registered
2. For each declared service (at most 4 per plugin, gated on
   `background.service`), the broker calls `service.start` in the plugin process
   with a 5s budget. A start failure marks that one service `failed` and leaves
   the rest of the plugin loaded.
3. On unload / disable / reload, `service.stop` runs **before** `onUnload`, so
   the service is quiet while the plugin still has its API

Status per service is `starting` | `running` | `stopped` | `failed` plus a
restart count, readable over the plugin IPC surface and shown on the Plugins
page.

### Restart policy

The service lives in the plugin's host process, so a crash takes it with the
process. The supervisor then restarts the whole plugin:

- Backoff `1s, 2s, 4s, 8s, 16s`, capped at 30s
- At most 5 restarts; after that the plugin stays down in `failed` so the user
  sees the failure instead of a silent crash loop
- A process that survives 60s is considered healthy and the backoff resets to
  zero
- `autoRestart: false` on a service opts its plugin out of restarts entirely
- Restarts are skipped when the user re-enabled or removed the plugin while the
  backoff timer was pending

Manual enable / disable always wins over the supervisor: an explicit action
clears the pending timer and the attempt counter.

### Recovery after a main-process stall

A plugin host exits with status `75` (EX_TEMPFAIL) after more than its allowed
unanswered heartbeat pings and writes a `parent unresponsive` diagnostic with
numeric counters to stderr (captured by the existing `plugin.stdio` audit
stream when delivered). The
parent may merely have been stalled, so status `75` is recoverable: when the
main process sees it, it reloads the plugin through the same bounded backoff
above regardless of resident services, `background.service`, or
`autoRestart`. A successful reload emits `pluginChanged` (`reason: "recover"`).
The "stopped unexpectedly" toast is deferred during recovery and appears only
when the restart limit is reached or a reload fails. Explicit disable, unload,
or app quit cancels pending backoff and in-flight reloads, kills any child
created after cancellation, and suppresses recovery. Other non-zero exit codes
keep the service-only supervision above. `plugin.crash` and the restart audit
entries carry `reason: "parent-unresponsive"` for this exit.
Development plugins keep their watcher and approved permission/file-scope
ceiling across recovery; a manifest that widens permissions/scope or changes
its plugin identity while the host was down is refused until reviewed from the
Plugins page. A missing plugin directory at reload time is recorded as a failed
`plugin.service.restart` (`NOT_FOUND`) and surfaces the deferred crash notice
rather than disappearing silently.
Cancellation, publication, teardown, and deregistration are bound to the
specific loaded instance (and its load epoch), never only the plugin id: a
cancelled recovery that later finishes must not publish MCP tools/clients or
clear contributions belonging to a newer generation re-enabled in the meantime.
MCP tools are published only after every declared server has settled and the
final cancellation check still passes. Manual enable/disable actions therefore
win even when they happen while a recovery is in flight.

### App quit

Quitting stops every plugin host **as a shutdown**, not as a crash. Each plugin
is marked as disposing and its pending restarts are cancelled before anything
else, then services stop and `onUnload` runs, in parallel across plugins.

This is what separates the two exits: a host process that dies without being
marked is reported as a crash, which means an error log, a "stopped
unexpectedly" toast, and a supervisor scheduling restarts into an app that is
closing. None of that may happen on a clean quit.

**A crash report carries the diagnosis.** The crash path reports the host
process's exit code because on Windows a hard fault (`0xC0000005` and friends,
which Electron hands over as a negative signed int) and a plugin's own
`process.exit(1)` are different bugs. The exit code reaches the load error, the
`failed` service state, the `plugin.crash` audit record and the `plugin` log
channel. Plugin stdout/stderr is not copied into the crash report because it
may contain workspace data or secrets. Nothing new is persisted, and no new
permission or API surface is involved.

The sequence is bounded — `onUnload` gets 1.5s per plugin and teardown 3s in
total, after which the children are killed outright. A plugin's cleanup must
never be the reason the app appears to hang on quit.

## 4. Enable / disable semantics

### enable
- Set state to enabled
- Attempt load
- Success: register commands / tools / skills / themes / MCP servers, then start
  resident services
- Failure: automatically fall back to disabled and surface the error to the user. This is frozen by D017 (enable→load failure auto-disables the plugin).

### disable
- Unregister commands / tools
- Close panel
- Stop resident services and disconnect MCP servers
- Cancel any pending restart backoff
- Call `onUnload`; `onDisable` is not invoked
- Persist as disabled

## 5. Startup recovery

On app startup:

1. Scan installed plugins
2. Read the enabled state
3. Load only enabled plugins
4. Skip a single failed plugin without affecting other plugins or the main app
5. Emit `pluginChanged` (`reason: "restore"`) once the pass is done, so the
   renderer re-reads a plugin list it may have fetched before the restore

## 6. Developer mode

`dev-loaded` plugins:

- Not copied to `installed`
- Reference the local path directly
- Can watch and hot reload
- Reload flow: `unload → validate → load`

On hot reload:
- Preserve plugin settings as much as possible
- Panel in-memory state is not guaranteed to be preserved

## 7. Contribution-point register/unregister transaction

An exception during initialization or contribution registration removes the
loaded entry and rolls back its registrations. Individual skipped contributions
and service failures retain their existing handling. A plugin without `main`
only takes the skill and agent extension steps before commit.

```text
begin
 register commands
 register tools
 register skills
 register agent extensions
 register themes
 register MCP servers (lazy connect)
 start resident services
 register declared shortcuts
commit
```

On mid-way failure:
```text
rollback all registrations from this plugin
```

Avoid a half-loaded state where "the command exists but the tool does not".

## 8. Audit events

Record at least:

- plugin.install
- plugin.uninstall
- plugin.enable
- plugin.disable
- plugin.load.success
- plugin.load.error
- plugin.unload
- plugin.crash
- plugin.service.start / plugin.service.stop
- plugin.service.restart / plugin.service.restart.scheduled
- plugin.services.skipped (missing permission or over the per-plugin cap)

Fields:
- pluginId
- version
- source (`installed` | `dev` | `marketplace`)
- ts
- errorCode?
- attempt? / delayMs? (service restarts)
- exitCode? (crash), exitCodeHex? (Windows hard fault)
- reason? (`parent-unresponsive` crash and recovery audit entries)

## 9. Uninstall strategy

Before uninstall:
1. disable + unload
2. No `onUninstall` callback is invoked in the current runtime
3. Delete installed files
4. Delete plugin-private data by default; no keep-data option is implemented

Default recommendation:
- Clean up settings/data on uninstall (D016: uninstall deletes plugin data by default)
- A keep-data option is a future proposal, not a current uninstall guarantee.
  Development source directories are not deleted; bundled plugin ids cannot be
  uninstalled and may be disabled instead
