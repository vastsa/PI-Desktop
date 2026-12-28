# 07. Process Model

## 1. Processes

MVP target topology:

```text
PI-Desktop.app
├── Electron Main
│   ├── Renderer (React UI)
│   ├── Rust host-core sidecar
│   └── Node pi agent sidecar
```

## 2. Ownership

| Process | Owns |
|---|---|
| Electron Main | window lifecycle, cross-platform tray integration, IPC fan-in/out, child process supervision, fixed-feed app update lifecycle |
| Renderer | UI only |
| Rust host-core | DB, tools, permissions, immutable Plan/Goal artifacts/`plan_approvals` execution fields, shell catalog, plugin host services, secrets adapters |
| Node pi sidecar | pi agent loop, provider streaming, tool-call planning |

## 3. Boot order

Boot begins with a single-instance lock. One data directory admits exactly one
app process: host-core owns `pi.sqlite` exclusively (D002), Electron main owns
the persistence outbox and the log tree beside it, and the tray, the global
launcher shortcut, and the updater are singletons of the running desktop. A
launch that does not take the lock quits before it creates a window, a tray, a
log line, or a child process; the instance that holds the lock restores and
focuses its main window from `second-instance`, recreating a window that was
closed or hidden into the tray, exactly as the tray's Show action does. The lock
is Electron's, so its scope is `userData` — derived from the application name,
which is therefore set before the request — rather than the data directory: a
run pointed at its own `PI_DESKTOP_DATA_DIR` (E2E harnesses, the capture rig, a
side-by-side profile) shares no database, outbox, or logs with the default
installation and stays launchable while one is running (D236, ADR 0094).

After taking the lock, packaged Windows ZIP and standalone EXE builds check
for opt-in storage beside the launcher (ADR 0354, D696). The ZIP uses the
executable directory. The standalone build uses the absolute wrapper path
from `PORTABLE_EXECUTABLE_FILE` or `PORTABLE_EXECUTABLE_DIR`, never the
temporary extraction directory. An explicit `PI_DESKTOP_DATA_DIR` bypasses
this selection. The lock stays in `userData`; Chromium `sessionData` is set
before any asynchronous portable relocation. Main publishes the selected
agent directories before importing application services, without replacing
explicit overrides or changing the user's home directory.

A development build is its own installation rather than a second process of
the same one: it runs under `PI-Desktop Dev` in the OS application-data root
and reads `~/.pi-desktop-dev`. `pnpm dev` therefore starts while a packaged app
holds its lock, and the two never share a database, an outbox, or a log tree
(D599, ADR 0094). An explicit `--user-data-dir` is honored instead, because the
E2E harnesses point a build at a throwaway profile with it.

1. Electron main starts (pre-ready startup applies `disable-renderer-accessibility` on all platforms; macOS keeps Chromium's default CVDisplayLink VSync because the `CADisplayLinkInBrowser` / `CADisplayLinkInGpu` features leave the main window frozen after the lid is reopened)
2. Load English locale defaults
3. Spawn Rust host-core
4. `app.handshake` with host-core
5. Spawn Node pi agent sidecar
6. Connect agent sidecar tool-bridge to host-core via main
7. Create main window / renderer
8. Renderer performs `app/getVersion` healthcheck through main

If the first `app.handshake` times out, Main disposes the failed child and
starts a fresh one once in the same launch. Shutdown and other startup errors
bypass this retry. If startup still fails, show the recovery surface. Before
a successful host boot serves RPC, host-core transactionally marks prior pending approvals and
queued/running `plan_approvals` execution states interrupted and aborts their
running turns. This internal process-epoch fence is not serialized or sent over
the protocol.

The renderer bootstrap has no timeout of its own, so the renderer watches its own
wait for the first state. At `STARTUP_SLOW_HINT_MS` (30s) the boot surface adds
logs, diagnostics, and quit without calling the boot a failure; at
`STARTUP_STALLED_MS` (180s) it becomes the recovery surface, which also offers a
retry. Both bounds sit above the main↔host RPC ceiling
(`DEFAULT_RPC_TIMEOUT_MS`, 130s), so a slow but successful boot is never reported
as a failure. The watchdog never cancels the startup it watches: a boot that
finishes replaces the surface with the shell, and the recovery surface replaces
the splash. The renderer-drawn window controls stay above that surface, so a
frameless Windows/Linux window can always be closed, and quitting from it goes
through the renderer quit channel (`pi-desktop/app/quit`), which runs the same
ordered shutdown as the Quit menu item.

After host-core is up, Electron main reads `AppSettings.networkProxy` and
applies it before spawning the agent sidecar (D340). Chromium sessions use
`session.setProxy`; main-process `fetch` is `net.fetch`. In System mode, the
sidecar provider dispatcher and host-core marketplace `curl` use an
authenticated, loopback-only SOCKS5 relay. Electron resolves each destination
with `session.defaultSession.resolveProxy`, including PAC rules and their
ordered fallbacks. The relay's random credential is runtime-only and is sent
over sidecar configuration / host RPC, never through process environment.
Custom URLs with userinfo keep credentials for Node and curl; Chromium is
pointed at a loopback SOCKS5 relay that injects them, because `proxyRules`
cannot carry userinfo (issue #490). host-core marketplace `curl` gets explicit
proxy arguments and does **not** inherit proxy env, so workspace Bash cannot
see proxy credentials. Direct mode bypasses the System relay. TLS certificate
verification remains enabled on every route.

Provider model-list and connection probes recover from Electron 43's exact
`net::ERR_SSL_CLIENT_AUTH_CERT_NEEDED` failure with one Node HTTPS metadata
attempt through the same authenticated relay and active Chromium proxy route.
The retry supplies no client certificate, retains the original cancellation
budget and manual redirect/origin checks, and validates the server certificate
and hostname with default plus OS CA roots. Mandatory client authentication
continues to fail. Other TLS errors, HTTP responses and cancelled requests do
not trigger this retry; agent turns and plugin requests are unaffected. See
[the metadata transport decision](../../adr/provider-metadata-client-certificate-retry.md).

Marketplace curl diagnostics prefer UTF-8 and fall back to the active Windows
ANSI code page before crossing the UTF-8 RPC boundary, so localized Schannel
errors remain readable instead of becoming replacement characters.

## 4. Crash policy

| Crash | Policy |
|---|---|
| Renderer crash | reload the current window after an unexpected renderer exit, unless the window is closing or the app is quitting; keep host/agent processes; same-host reload restores only live pending Plan/Goal approvals and their deadlines, not terminal cards. Five consecutive unexpected exits with no successful load in between stop the reloads: the first time, write `<userData>/renderer-crash-loop.json` and relaunch once without hardware acceleration through the confirmed-quit shutdown; when the marker already exists or cannot be written, show a localized dialog (open log folder / quit). While the marker exists, boot disables hardware acceleration before `ready`; a single renderer that stays loaded for 10 minutes clears it |
| Live renderer stall | Main probes the loaded, focused, visible main window every two seconds, with one outstanding probe. After ten seconds without a response or animation frame, offer a native choice to keep waiting (default) or reload the interface. Discard background time and long Main timer gaps. A late frame withdraws the automatic prompt; waiting suppresses reminders for a minute. Manual recovery in the native tray remains available when frame callbacks run but the screen stays frozen. Only explicit confirmation can terminate the current renderer; the existing exit handler reloads once without restarting Main, Host, or the agent. Warn about unsaved drafts. |
| Rust host crash | mark app degraded, interrupt pending/queued/running approval work, keep pending sessions in their contract mode (Plan or Goal) and already-approved sessions in Agent, attempt restart host, and fail active sessions closed |
| Node agent crash | abort active turns and live approval waiters/queue entries, keep pending sessions in their contract mode, preserve already-approved Agent mode in Rust, restart sidecar, and never replay an execution; the sidecar's stderr tail is classified at exit — a V8 heap-exhaustion banner settles each active turn on the shared process as `AGENT_SIDECAR_OOM`, any other unexpected exit as `AGENT_SIDECAR_CRASHED` (issues #1077, #3131) |
| Electron main crash | full app exit |

Crashpad is started local-only (`uploadToServer: false`) before `ready`, and
dumps are stored under `<data_dir>/crash-dumps` (D602) so a
`PI_DESKTOP_DATA_DIR` profile does not share dumps with another installation.
An unexpected renderer exit records its reason and exit code, then reloads the
current main window when it is still live. A clean renderer exit and an accepted
window close do not trigger recovery.
The next launch that holds the single-instance lock writes one diagnostics
line for dumps newer than `crash-dumps.json`. Crashpad records
Chromium-process crashes (main, renderer, GPU, utility); a renderer crash the
app already recovered still leaves a dump and is logged at warn. Host-core and
sidecar crashes stay on the supervisor path in this section and the `host` /
`agent` log channels.

Broken stdout/stderr (`EPIPE`/`EIO`) is not a main-process crash. Main ignores
those writes so a Linux AppImage or GUI launch without a live TTY keeps
supervising host/sidecar instead of showing Electron's uncaught exception
dialog.

A main-process JavaScript `uncaughtException` is also not an Electron main
crash (only a native main abort exits the app). Main installs its own
`uncaughtException` / `unhandledRejection` handlers, writes `app/runtime`
records, and keeps running. That suppresses Electron's default
"A JavaScript error occurred in the main process" dialog. Recoverable
network-stack throws include Chromium copying a non-Latin-1 HTTP header into
`Headers.set` (`TypeError: Cannot convert argument to a ByteString`), which
appears on Windows behind a system proxy or gateway that injects Unicode
header values. The next `net.fetch` or updater request must not re-open that
native dialog.

Linux packaged host-core is built on Ubuntu 22.04 and needs glibc 2.35 or newer
(Ubuntu 22.04, Debian 12, Fedora 36+). A lower glibc is a fatal host status,
not a restart loop: the UI names those releases instead of "Can't reach the
local service". The Linux tag job must not use a newer runner that would raise
the needed glibc.

Two more boot outcomes are named rather than left as a generic outage (D380):

- **Downgraded build.** host-core refuses a data directory whose SQLite schema
  is newer than the build supports (`database schema version N is newer than
  supported M` on stderr). Electron parses that line from the last stderr
  before exit, stops the restart loop on the first failure, and pushes
  `hostStatus` with `message: "DB_SCHEMA_TOO_NEW"` and both numbers. The banner
  tells the user to install the newer PI-Desktop that last opened this data.
  No data is migrated down.
- **Non-native build.** At boot Electron compares `process.arch` with the CPU
  (on macOS via `sysctl.proc_translated`, which is `1` only under Rosetta 2;
  elsewhere via `os.machine()`). A mismatch rides on the boot `hostStatus` as
  `archMismatch` even when boot succeeded, and the renderer shows a dismissible
  hint naming the build (Intel / Apple Silicon on macOS) and the matching
  download. An arm64 build on an Intel Mac never launches, so only the
  Intel-on-Apple-Silicon direction is detectable.

Windows packages target x64. The Windows host-core build uses the
`x86_64-pc-windows-msvc` target with `target-feature=+crt-static`, so the NSIS
package does not require a separately installed Visual C++ Redistributable to
start its local service. Windows 11 ARM64 systems run this x64 package through
the operating system's x64 emulation; native Windows ARM64 artifacts are not
currently published.

Supervision parameters (the transports, restart policy, and turn lifecycle are
`packages/host-runtime`, ADR 0284; Electron main adapts them and owns the
renderer-facing status):

- Child exit rejects all in-flight RPCs for that child immediately (no 130s timeout wait).
- Every RPC carries a finite transport deadline. Bash and desktop-dispatched
  (`plugin_*` / `mcp_*`) tools add the waits host-core can spend before it
  reports an outcome, and `agent.compact` adds the sidecar's own summary budget
  — its stream watchdog per attempt plus its retry backoff (**D614**, issue
  #795); everything else uses the 130s default. Never widen the default to cover
  a slow method: that also hides a genuinely lost reply on every other call.
- An NDJSON request line over 64 MiB is drained and answered with `LIMIT_EXCEEDED`; it does not end the stdin reader (ADR 0216). Electron rejects the same size before writing stdin (ADR 0217).
- The Windows Alt+Space hook retains only a weak stdout sender. After stdin EOF, serve drops the last strong sender and host-core exits. A leaked sender cannot block shutdown for more than 5 s (ADR 0217).

- Auto-restart with exponential backoff `0.5s → 1s → 2s` (cap 4s).
- At most **3 restarts per 2-minute window** per child; beyond that the app
  stays degraded and emits `hostStatus { ok: false, component, fatal: true }`.
- Restart supervision is single-flight per child. A host process has a unique
  generation; stale generation requests and notifications are rejected before
  they reach the current bridge.
- Host persistence appends are buffered in an Electron-main-owned outbox while
  the host is unavailable and flushed sequentially after a new handshake. A
  missing sessions row is restored from the live transcript (or created as a
  stub) before those appends apply; deleting a session drops its outbox
  entries (D318).
- Before replacing or activating a session transcript, Electron main fences
  persistence callbacks for that session and drains appends already queued for
  the old transcript. If the rewrite succeeds, events from turns that existed
  before the fence are discarded, including callbacks delivered while the
  rewrite was running. If the rewrite fails, callbacks buffered by the fence
  are replayed against the unchanged transcript.
- Host-core's stdin/stdout control path uses one dedicated OS thread per
  direction rather than Tokio's dynamic blocking pool. Transient pipe resource
  errors are retried; control-thread creation failures are surfaced as a boot
  error, so OS thread pressure cannot become an unhandled host panic. The
  login-shell PATH probe is best effort and falls back to the inherited PATH if
  its helper thread cannot be created.
- Renderer is notified on every transition via the `hostStatus` event:
  `{ ok, component?: "host" | "sidecar", restarting?, restarted?, fatal?, message? }`.
- Renderer notifications are best-effort. A disposed render frame — window
  closed while the app keeps running in the tray/Dock, or a teardown race where
  the frame dies before `webContents.isDestroyed()` flips — is dropped, never
  raised: supervision and restart proceed with no window attached.
- An unexpected sidecar exit is logged together with the sidecar's last stderr
  lines (ring-buffered in main), so a crash without a stack trace still leaves
  its final output in the report.
- Every rejection that only reports a gone transport — refused before it was
  sent, or in flight when the transport closed — carries
  `errorCode: HOST_UNAVAILABLE`, so a caller classifies routine teardown by code
  rather than by matching message text.
- Reads of host-owned registries that only add optional context to a launch or a
  panel (MCP servers, user skills, user subagents) check transport availability
  first and drop a `HOST_UNAVAILABLE` rejection quietly, degrading to empty. A
  dead transport during shutdown or between restarts is routine; logging it at
  `warn` files it under the same line as a registry that genuinely cannot be
  read.
- A renderer panel backed by a host-owned registry reloads on
  `hostStatus { ok: true }`, so a call that lost a race with teardown or a
  restart does not leave the panel showing a transport error for a registry that
  is fine.
- Intentional shutdown (quit/dispose) never triggers restart.

## 5. Shutdown order

After a confirmed quit, Electron Main synchronously records `app shutdown`
before the first awaited teardown step. A force-terminated process therefore
retains the lifecycle boundary whenever the local log write succeeds.

1. Reject new prompts
2. Flush the in-flight reply checkpoints, then abort active turns through the
   sidecar and wait, bounded (2 s total), for their aborted final rows to
   drain through the persistence outbox while host-core is still alive (D299).
   An idle quit still awaits the outbox. The next handshake awaits any
   leftover drain before the renderer can `session.get` (D327).
3. Interrupt pending/queued/running Plan and Goal work and reject late responses
4. Unload plugins
5. Stop Node agent sidecar
6. Drain terminal event writes (turn finalization and regenerate archival),
   checkpoints and the outbox while Rust host-core remains available, then
   flush/close its DB. Terminal writes use a bounded wait of 2 s; a timeout logs
   `quit before event persistence settled` and allows quit to proceed.
7. Stop Rust host
8. Dispose update polling
9. Close windows / exit

A quit that runs out of its budget logs `quit before streaming replies settled`
and proceeds; the next host boot promotes whatever checkpoint remains. An
unexpected sidecar exit takes the same recovery path immediately: the last
checkpoint of every running session is flushed and `session.endTurn` is asked
to `recoverInflight`, so the streamed text becomes the turn's `aborted` row
instead of vanishing with the process.

On an unexpected sidecar exit, Electron Main cancels the affected sessions'
extension prompts and plugin tools. After checkpoint recovery it records the
classified error as an assistant transcript row and publishes a terminal
renderer event for each turn that still owns its session. Foreground and
background sessions clear their running state and settle live tool rows.
Agent Host closes the turn as interrupted with the same error code before
queued work can resume. Turn finalization waits for the Host to acknowledge
the crash row. If the Host cannot accept the row, the persistence outbox
spools it before finalization releases the queue.

Minimizing the main window is a resident-shell action, not an application
shutdown. On Windows/Linux, explicit application minimize actions use the
native taskbar transition and keep the process alive; clicking the Windows
focused taskbar button uses the same transition and keeps the taskbar entry,
while clicking it again restores/focuses the same window. macOS native
minimize remains tray-resident. The tray owns restore/focus for tray-hidden
windows and an explicit Quit action. Quit from the tray, the existing close
path, or an update install still enters the normal shutdown sequence above;
destroying the tray happens during `before-quit` so shutdown cannot be
intercepted by a stale shell affordance.

`before-quit` starts a single decision for explicit Quit (D363). Main checks
all sessions for turns, finalization, queued session operations, claimed
executions, scheduled runs, dictation and live calls. If quiet, Main checks
Host `backgroundTasks.list` and sidecar `sidecar.health` concurrently. The
additive `busy` flag covers running runtimes, opening or active native Pi
turns, running subagents, pending and claimed-but-unacknowledged reports. Main
also tracks its own outstanding delivery batches and recovery work. Retained
idle runtimes do not count. Main checks local activity and backend identity
again after the replies. Only verified idle skips confirmation. Missing,
invalid or failed replies and a one-second timeout keep the warning. Cancel
leaves the app running. Only the shutdown
handler listens to `before-quit`. Long-lived main-process services that must
survive a cancelled quit — the scheduled-task runner and the voice service —
register through `onConfirmedQuit` (`electron/main/bootstrap/confirmed-quit.ts`)
and stop only once the quit is committed. A service that stopped from its own
`before-quit` listener stayed stopped after Cancel until the next restart
(issue #2048).

On macOS the app runs under the regular (foreground) activation policy for its
whole lifetime, so it is always listed in the Dock and Cmd+Tab: Main never
transforms the process type, and the always-on-top plugin launcher joins every
Space with `skipTransformProcessType` rather than by becoming an accessory app.
Because macOS only emits Electron's `activate` for a Dock reopen, Main also
restores a tray-hidden window from `did-become-active` when no window is
visible, which covers Cmd+Tab and App Exposé without pulling the main window in
front of the launcher or a plugin panel (ADR 0086).

`updates/install` invokes Electron's quit-and-install path only after an update
reaches `downloaded`. Electron still emits `before-quit`, so the normal
sidecar/host shutdown sequence runs before the updater replaces the app.

For Windows NSIS installs, `PI_DESKTOP_UPDATE_CACHE_DIR` may override the
electron-updater cache base with an absolute, writable directory. The packaged
`app-update.yml` remains authoritative for the cache subdirectory name. On first
startup after relocation, Main adopts the differential installer and block map
from the legacy `%LOCALAPPDATA%` cache, preserves any staged update, then removes
the old cache directory only when empty. Unknown files and an already-populated
destination are preserved rather than overwritten or recursively deleted. When
the update feed confirms the running version is current, Main removes only the
`pending/` download staging directory; differential baselines stay available for
the next small update. Do not point the override at an installation directory
that requires elevation to write.

The download-and-install path remains owned by Electron Main. The installer itself
still creates `installer.exe` in `%LOCALAPPDATA%`; relocation adopts that copy on
the next launch rather than changing the NSIS installer or writing into
`Program Files` (issue #1098).

## 6. Dev vs release

### Dev
- Electron via electron-vite
- Rust via `cargo run` binary path
- Node via system Node (`>= 22.19`)
- `desktop` `predev` rebuilds every workspace dependency in topological order
  (`shared`, `i18n`, `plugin-sdk`, and `agent-runtime`) before host-core and
  Electron startup; Electron must never compile against or load stale ignored
  package artifacts from an earlier source revision
- Electron 43+ no longer installs its binary during `pnpm install`;
  `scripts/dev-electron.mjs` resolves the development host through the
  `electron` package entry, which downloads and extracts the binary on demand
  at first dev boot
- On macOS, `scripts/dev-electron.mjs` copies both tray icon assets into the
  branded bundle's `Contents/Resources`, matching Electron's packaged resource
  lookup used by the development process.

### Release
- package Electron app
- ship Rust host binary in resources (`Resources/bin/pi-desktop-host-core`)
- agent sidecar runs the bundled `agent-runtime/sidecar.js` on the Electron
  binary itself with `ELECTRON_RUN_AS_NODE=1` — no separate Node runtime is
  shipped (resolves **D008**)
- `Resources/agent-runtime/sidecar.js` is the sidecar's only independent
  release entry. ASAR does not carry a second complete
  `@pi-desktop/agent-runtime` package tree; Electron Main may inline the
  pure-JS helpers it calls without changing process or protocol ownership
- renderer dependencies ship through Vite output rather than duplicate raw
  package trees; no interactive PTY native module is packaged
- packaged builds use the Main-owned update controller, a persisted per-install
  `updatePreference`, and a persisted per-install `updateChannel`. Automatic
  mode keeps the existing in-app download/install flow on supported packages;
  Manual mode checks the selected channel without starting downloads or
  installing on quit, and reminds once per available version. `stable` keeps
  `allowPrerelease = false` against GitHub's latest published release; `beta`
  allows prereleases with an explicit `beta` provider channel, which needs a
  channel name and falls back to the release's `latest*.yml` feed. Both channels
  set `allowDowngrade = false` after the assignment, because electron-updater's
  channel setter enables downgrades and Host data does not migrate backwards.
  once per available version. Switching to Manual cancels an in-flight
  automatic download, including one whose check result arrives after the
  preference changes, without dismissing the version. Switching back to
  Automatic waits for cancellation cleanup before downloading that same
  version again. Cancellation also aborts the active HTTP request, including
  a redirected download. The pinned `builder-util-runtime@9.7.0` patch wires
  its existing cancellation callback to the request's abort operation; remove
  it once an upstream dependency version provides that behavior.
  Defaults are Automatic for Windows NSIS, packaged macOS,
  and Linux AppImage. Windows ZIP and portable EXE builds report no automatic
  install support, even with a stored Automatic preference. They can check for
  updates and open Releases but cannot download or install NSIS. The saved
  preference remains intact for installed copies. Preference and last-reminded version use the
  existing host-owned app settings JSON; neither is included in portable
  configuration sync.

## 7. Remote target topology (post-MVP)

Remote control does not add a public listener to Rust host-core or the current
renderer IPC surface. The target Agent Host is a headless module
(`packages/agent-host`) that owns session and turn admission, the turn queue,
the approval broker, and the event log, supervised beside the Node pi sidecar
and Rust host-core, with an authenticated RACP server above it (D374). The
first remote deployment (D375) runs that module as a headless `pi-host` on a
remote machine, bound to loopback and reached from the desktop through an SSH
port forward. The unscheduled Gateway topology would add an outbound Host
link; the Gateway routes authenticated clients and never owns workspace
state.

The detailed topology, ownership, and migration boundary are specified in
[`02-architecture/05-remote-agent-control.md`](../02-architecture/05-remote-agent-control.md).
The current four-process local topology and shutdown order remain unchanged
until a post-MVP implementation milestone explicitly amends this section.

## 8. Acceptance

1. Clean boot path documented and scriptable
2. Host crash does not silently continue tool execution
3. Agent crash does not corrupt SQLite
4. A host crash does not create a persistence error storm or replay a completed
   message twice.
5. Host/sidecar crash never turns a pending Plan or Goal approval into Agent
   execution;
   restart recovery leaves it interrupted and the durable session in its
   contract mode
6. A queued/running execution that was already approved is interrupted without
   replay and its durable session remains Agent
7. Bash timeout/abort shuts down the complete child process tree


### Native tray session projection

The tray service keeps Running, Unread, and Pinned groups current independently
of renderer visibility or lifetime. Host remains authoritative for sessions and
notifications; root agent events describe running state. Renderer mirrors only
organization preferences through a main-window-only IPC. Read requests are
coalesced; obsolete Host results cannot repopulate the menu, failures clear
shortcuts, and quitting prevents further publication. A closed window retains
only the last organization copy, which is replaced after renderer bootstrap.
Menu command readiness is acknowledged after bootstrap's initial navigation,
so a tray click cannot be overwritten by the startup draft or pending-plan
selection. See [ADR tray-session-shortcuts](/adr/tray-session-shortcuts).
