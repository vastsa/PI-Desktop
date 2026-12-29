# Plugin System

> Directory: `docs/spec/07-plugins`

Plugin authors should start with the task-oriented
[zero-to-one development guide](../../plugin-development.md). The documents in
this directory define the normative contracts and implementation boundaries.

| Document | Description |
|---|---|
| [01-plugin-system.md](01-plugin-system.md) | Plugin system overview |
| [02-plugin-manifest-schema.md](02-plugin-manifest-schema.md) | Manifest schema |
| [03-plugin-api.md](03-plugin-api.md) | Plugin API |
| [plugin-theme-trial.md](plugin-theme-trial.md) | Temporary theme selection and user confirmation |
| [Theme preview renderer](../../theme-preview-renderer.md) | Synthetic scenes, component catalog and inspection |
| [04-plugin-security.md](04-plugin-security.md) | Plugin security |
| [05-plugin-lifecycle.md](05-plugin-lifecycle.md) | Lifecycle |
| [06-plugin-packaging.md](06-plugin-packaging.md) | Packaging & installation |
| [07-plugin-marketplace.md](07-plugin-marketplace.md) | Plugin marketplace |
| [08-plugin-signing-updates.md](08-plugin-signing-updates.md) | Signing & updates |
| [09-plugin-command-palette.md](09-plugin-command-palette.md) | Command palette |
| [10-plugin-devex.md](10-plugin-devex.md) | Developer experience |
| [11-plugin-storage-isolation.md](11-plugin-storage-isolation.md) | Storage isolation |
| [12-plugin-ipc-and-host-services.md](12-plugin-ipc-and-host-services.md) | Host services & IPC |
| [13-plugin-permissions-matrix.md](13-plugin-permissions-matrix.md) | Permissions matrix |
| [14-plugin-roadmap.md](14-plugin-roadmap.md) | Plugin roadmap |
| [15-plugin-center.md](15-plugin-center.md) | Plugin center (publishing side) |
| [16-trusted-extensions.md](16-trusted-extensions.md) | Trusted extensions (in-sidecar extension surface) |
| [17-plugin-glossary.md](17-plugin-glossary.md) | English–Chinese plugin terminology and usage |
| [18-plugin-launcher.md](18-plugin-launcher.md) | Plugin launcher surface (`Alt+Space`), triggers, and local applications |
| [19-session-experts.md](19-session-experts.md) | Multi-version Session Experts, per-role grants, `ctx.state`, `beforeTurnFinish`, and `requestConfirmation` |

Editor plugins must check capabilities, not the displayed version alone.
The v0.25.2 release predates the editor APIs introduced in `1497c1b4e`;
development builds sharing its version may provide them. Do not advertise
that release as a supported minimum for `wideSplit`, `view.setPlacement`,
`fs.projectRoot`, session-bound reference submission, live canvas or trials.
Design Studio and Theme Studio target `>=0.26.0` as their first stable
host range. Verify the 0.26.0 release artifacts when available and align
the marketplace minimum with the manifests before publishing the plugins.

## Interactive theme authoring

The desktop owns the preview renderer, native surfaces and theme preference.
Theme Studio owns projects, revisions, canvas state and design transactions.
Its `studio.v2` and `studio.canvas.*` messages are plugin-private, not SDK APIs.

### Canvas and isolation

The `ui.theme` preview capabilities include `liveCanvas: { version: 1, url }`
on supporting hosts. The host enables `pi-theme-canvas://studio/index.html?themeCanvas=1`
in the author's partition. The editor embeds this page in a sandboxed iframe,
not a screenshot overlay. Design mode picks targets; interaction mode operates
the simulated app. Space-drag pans in design mode; interaction mode leaves Space
activation to the focused control. Viewport dimensions affect layout; zoom affects presentation.
The standalone preview uses the SDK's 256 KiB UTF-8 CSS limit. Because screenshots
return pixels to the plugin, preview assets must resolve inside the plugin's
installation or data directory. Registering an external image for display does
not grant permission to capture it.
The frame uses synthetic data, not a live session, workspace or agent runtime.
The model picker, slash skills, agent and file mentions, session change list
and usage inspector use local examples. Selecting an example never starts a
model, reads a project file or requests a real plugin's context cards.
While a non-empty stylesheet is active the frame uses the same plugin-theme
surface rules as an installed theme, including a transparent transcript, the
scroll mask and no opaque strip behind the composer. The frame-local marker
survives sample resets and does not install or select a host theme.

`theme.canvas.v1` commands carry `action` and optional `data`; replies carry
`event` and `data`. The frame accepts commands from its parent; the editor checks
the frame source, origin and channel. The protocol serves the fixed entry and
allowed bundled assets, restricts `plugin-asset:` requests to the owner and sets
`connect-src 'none'`. See `apps/desktop/electron/main/theme-canvas-protocol.ts`
and `apps/desktop/src/theme-preview/live-frame.ts`. Missing live support calls
for an upgrade, not screenshot editing. Headless preview remains a separate path.

### Layout and session ownership

`pluginBridge.invoke("view.setLayout", { mode, width? })` extends `focus`,
`split` and `exit` with `edit` and `trial`. For docked
requests, main resolves the visible sender and current local session, checks
`ui.view`, project activation and the declared focus view instance, and rejects
stale or foreign senders. Only `edit` accepts a finite positive width. The shell
owns sizing and remembers manual editor widths separately from temporary trial
layout. Resizing another tab updates the regular panel preference, not the editor
width. A delayed `exit`, `split` or `focus` from the same session's editor releases
its layout without selecting it over the user's new tab. A dock shortcut is current
only while its plugin tab is selected in the open chat work panel. A layout
request alone neither registers nor selects a theme.

Use [view.setPlacement](plugin-view-placement.md) with `ui.panel` and `ui.view`
to move the live document between windows. `view:placement` reports `placement`.
Only a matching global focus view shares its lifetime with the independent panel.
The plugin's editor session restores UI preferences separately from per-canvas
simulation state. Multiple canvases can share a design without sharing a chat.

### AI collaboration and trials

`composer.suggest` offers a reference to user-selected design context, not a
send operation. The user decides whether to submit it. Theme Studio uses host
session and turn identity (`sessionId`, `turnId`) to bind scoped tool work to
a design, canvas and starting revision. Switching canvases does not retarget a
bound turn. Stopping ends work without implicitly undoing completed edits.
These are plugin transaction semantics, not general session storage guarantees.

Saving a draft does not select a theme. Theme Studio rejects AI trial requests
with `CONFIRMATION_REQUIRED`. For a user trial it validates and registers a
revision, then calls `pi.themes.trial`. Only Keep in the independent host guard
commits the preference. Revert, close or 15-second expiry restores the committed
preference. Never substitute a permanent switch if the method is absent. See
the [trial contract](plugin-theme-trial.md) for failure and disposal semantics.

### Development only

With the plugin renderer, desktop and host-core already built, run
`node scripts/dev-plugin.mjs ../pi-desktop-plugin-theme-studio ../pi-desktop-plugin-design-studio/dist/runtime`
from the host root, or supply just one directory. The launcher copies runtime files to `.pi-desktop-test/plugin-editors/`,
sets up isolated home, data and workspace directories, registers the snapshot
via `plugins.loadDev` and launches Electron with a separate profile. Append
`--seed-only` after the plugin path to skip Electron. Re-run after rebuilding;
this is a persistent test environment, not a source watcher. Plugin checkout
paths, test profiles and development registration must stay out of release builds.

Canvas and asset handlers are scoped to the authorized plugin load. Disposing
a headless renderer does not end an interactive editor. Unload removes both
handlers even if no preview exists; a later load must obtain permission anew.
Exercise enable, capabilities twice, dispose, disable, reload without `ui.theme`,
then re-grant and reopen the live editor in the same persistent partition.

## Read the code behind the contract

Use the [complete SDK index](../../plugin-development.md#13-complete-sdk-surface-and-source-map)
for every callable method and the permission matrix for its gate. The SDK,
installer, and runtime are independent enforcement layers; the guide calls out
known differences instead of treating a permissive parser as authorization.

| Area | Implementation evidence |
|---|---|
| Manifest, permission vocabulary, host API | `packages/plugin-sdk/src/index.ts` |
| Renderer slots, actions, drafts, attachments | `packages/plugin-sdk/src/renderer.ts`, `renderer-composer.ts` |
| File/network/theme/MCP rules | SDK policy helpers and their unit tests |
| Templates, checks, packing, submission preparation | `packages/plugin-devkit/src` and its tests |
| Install, registry, marketplace, ownership | `crates/host-core/src/plugins` |
| Broker dispatch, callbacks, cleanup, events | `apps/desktop/electron/main/plugin-runtime.ts`, `plugin-host-process.mjs` |
| Panel bridge and command search | `apps/desktop/electron/preload/plugin-panel.ts`, `apps/desktop/electron/main/ipc/market-ipc.ts` |
| Trusted extension subset | `packages/agent-runtime/src/extensions` and spec 16 |
| Representative host/user paths | `apps/desktop/test/plugin-*.test.mjs`, repository example plugins |

Lifecycle proposals, background-audio types without a device backend, signing
plans, and center-server architecture are explicitly distinguished from shipped
runtime APIs. Review pages under `docs/plugin-plan` may describe unimplemented
hooks; they are not an additional public API.
