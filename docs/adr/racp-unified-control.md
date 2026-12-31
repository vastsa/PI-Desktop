# ADR: One RACP contract for browser, app and Desktop clients

- Status: Accepted
- Date: 2026-12-29
- Decision: D696
- Related: [ADR 0205](0205-remote-agent-control-boundary.md), [ADR 0285](0285-racp-ws-transport.md), [ADR 0327](0327-remote-host-version-realignment.md), [native secure channel](racp-native-secure-channel.md), [LAN permission parity](lan-webui-permission-parity.md), [Public WebUI](public-webui-reverse-proxy.md)

## Context

Three clients control a Host through two contracts. Desktop reaches `pi-host`
over `RACP-WS`; the LAN and Public WebUI use a private REST and SSE surface that
repeats session projection, approvals and idempotency. A phone app would add a
third. Each surface exposes a different subset, so a remote user must return to
the computer for providers, plugins, MCP, schedules and settings.

Electron Main already hosts `AgentHost`, and both sides already share the turn,
queue, approval and event model. What is missing is one operation catalog, a
Desktop listener, and an authorization model for full control.

## Decision

1. **One contract, version `1.1`.** Browser, app and Desktop clients all use
   `RACP-WS`. Changes are additive: a major bump would disconnect Desktops that
   share a running `pi-host` under ADR 0327. The WebUI's `/v1/*` REST and SSE
   surface is removed; an old page gets `410`. HTTP keeps static assets,
   sign-in, pairing and sign-out.
2. **No profiles.** The `v1` / `remote-host` split ends.
   `connection/initialize` returns `server.kind` and `operations`, the
   operations this Host can perform now. An operation a Host cannot perform is
   absent from the list and answers `CAPABILITY_UNAVAILABLE`. Clients read the
   list, never the Host kind. `remoteHostProfile` stays `true` for 1.0 clients.
3. **Desktop is a Host.** Main binds each operation explicitly to an existing
   handler, after `BackendRouter` so remote sessions keep their owner. There is
   no operation that takes a channel, method or tool name to run. Shared,
   Electron-free implementations live in `packages/host-runtime`.
4. **A device holds a set of roles.** `viewer`, `controller`,
   `controller + approver` and `owner` appear as View only, Operate, Operate and
   approve, and Full control. `approver` does not imply `controller`. Raising a session's permission mode
   needs `approver` as well, because Auto replaces approval.
5. **New devices default to `owner`.** This covers apps, LAN browsers and Public
   WebUI password sign-ins, and is a product owner decision. Existing devices
   move to the nearest role and become `owner` only when the user upgrades them. The user
   can lower or revoke any device.
6. **Full control means the Desktop user's authority, not more.** Desktop sets
   `remoteMaxPermissionMode: "auto"` and `applyCeilingToPairedDevices: true`, so
   every remote turn keeps a durable ceiling and the live Desktop policy.
   Plugin sandboxing, workspace containment and URL checks are unchanged.
7. **Secrets are write-only.** A client may set, replace, delete and test a
   provider secret. No result, event, error or log returns one.
8. **Mutations are deduplicated by the server core** on (device, operation,
   key). `session/archive` becomes a `controller` operation, because archiving
   is reversible organization.
9. **Every IPC channel is classified.** `packages/shared` registers each channel
   as bound, client-local, desktop-shell only or retired. A new unclassified
   channel fails CI, so it is decided when it is added.

### Channels outside the protocol

At `f6a86bb71` there are 374 invoke channels. Two groups never get an operation.

**Desktop shell only (38).** They act on this machine's windows, menus or native
views and have no meaning for another client:

- application and window: `appQuit`, `devtoolsToggle`, `windowControl`,
  `windowSetWorkPanelReservation`, `windowSetWorkPanelChatWidth`,
  `windowSetBackgroundColor`, `closeBehaviorGet`, `closeBehaviorSet`,
  `lifecycleDialogReady`, `lifecycleDialogRespond`, `startupAnimationStatus`;
- menus and tray: `menuRendererReady`, `nativeMenuAction`, `workPanelTabMenu`,
  `traySetSessionPreferences`;
- native view placement: `browserSetBounds`, `browserSetVisible`,
  `pluginViewSetBounds`, `pluginViewSetVisible`;
- launcher window: `pluginLauncherToggle`, `pluginLauncherDismiss`,
  `pluginLauncherCatalog`, `pluginLauncherOpenApp`,
  `pluginLauncherContentHeight`, `pluginLauncherOpenMarket`;
- floating voice widget: `liveVoiceWidgetAction`, `liveVoiceWidgetOwnerState`,
  `liveVoiceWidgetVisibility`;
- file choices made in a dialog here, whose operation takes an upload or a Host
  path instead: `mcpImport`, `pluginImportExtension`, `pluginInstallFromPath`,
  `pluginLoadDev`, `pluginLoadDevConfirm`, `pluginCreateFromTemplate`,
  `storageChoose`, `storageMigrate`, `subagentSkillPreview`;
- plugin code inside Desktop's own renderer: `pluginRendererCall`
  ([plugin UI](racp-plugin-ui.md)).

**Retired (6).** `modesWrite`, `modesDelete`, `modesCopy`, `modesBundleRead`,
`modesBundleWrite` and `modesBundleSettings` always fail with `MODES_RETIRED`
([session experts](session-experts-and-task-slots.md)).

A further 37 channels are client-local, such as opening a file manager or
recording from the microphone: each client uses its own platform.

## Consequences

- One implementation of projection, approvals, replay and idempotency replaces
  two, and a new client needs no new Host surface.
- **Accepted risk: a LAN browser is plaintext.** The page itself arrives over
  HTTP, so script-level encryption would prove nothing. Anyone who can read or
  alter that traffic can take the cookie and gain full control of Desktop,
  including running commands. The pairing dialog must say so. Users can lower
  the role, or use the app or an HTTPS site.
- **Accepted risk: the Public WebUI password grants full control.** Its strength,
  retry limits and session lifetime are now the only barrier for that profile.
- A stolen unlocked phone has full control until it is revoked, so revocation
  must close live connections and cancel queued turns at once.
- The [embedded browser](racp-embedded-browser.md), [live voice](racp-live-voice.md) and
  [plugin UI](racp-plugin-ui.md) have ADRs of their own. With them no channel is pending.
- `RACP-HTTP` has no planned client. Its mapping stays reserved.

## Alternatives

- Version `2.0`: rejected, it disconnects older clients for no wire benefit.
- A generic "invoke this channel" operation: rejected. It would turn every
  future IPC channel into remote surface without review.
- Default new devices to a limited role: safer, but the product owner chose full
  control so that a paired device can replace the Desktop UI without a second
  step on the computer.
- Keep REST for browsers: rejected, it preserves the duplicate implementation.
