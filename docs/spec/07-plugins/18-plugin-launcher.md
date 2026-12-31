# 18. Plugin Launcher

> Status: Implemented for issue #2085 (rewrite of the global plugin launcher).
> Scope: the launcher surface, plugin trigger contributions, local-application
> discovery, and the IPC/security boundary around both.
> Related: [09-plugin-command-palette.md](09-plugin-command-palette.md),
> [02-plugin-manifest-schema.md](02-plugin-manifest-schema.md) §4,
> ADR [0034](../../adr/0034-merge-command-palette-into-global-search.md),
> ADR [0072](../../adr/0072-global-plugin-launcher.md),
> ADR [0080](../../adr/0080-prewarm-global-plugin-launcher.md),
> ADR [0090](../../adr/0090-user-configurable-close-behavior-close-to-tray.md),
> ADR [0343](../../adr/0343-plugin-launcher-local-apps.md).

## 1. Purpose and non-goals

The launcher is the app-wide "open something now" panel: one frameless,
always-on-top window that lists the panel plugins the user can open, the
applications installed on this machine, and the items they used or pinned last.
It is a *launcher*, not a search product.

In scope: opening a plugin panel, handing that panel the text the user typed,
and starting an installed application.

Out of scope: sessions, files, settings, commands. Those stay in the global
search dialog (`Cmd/Ctrl+K`) and in the command surface of
[09-plugin-command-palette.md](09-plugin-command-palette.md). §13 records the
split; the launcher never reads session or workspace data.

## 2. Entry point and window

- The accelerator is `Alt+Space` on Windows/Linux and `⌥+Space` on macOS. It is
  a configurable app keybinding (`openPluginLauncher`), so the user can rebind
  or disable it like any other shortcut.
- The window is created and prewarmed by the main process in
  `apps/desktop/electron/main/bootstrap/launcher.ts`: frameless,
  `alwaysOnTop`, unminimizable/unmaximizable, skipped from the taskbar, and (on
  macOS) joined to every Space above this app's own fullscreen window.
- Windows 11 build 22621 and later use native acrylic; macOS uses popover
  vibrancy. A theme tint covers the material. Unsupported platforms, forced
  colors and reduced-transparency mode use a solid surface.
- It loads the ordinary renderer bundle with `?surface=plugin-launcher`; the
  renderer picks that surface in `apps/desktop/src/main.tsx` and mounts only
  `PluginLauncher` (`apps/desktop/src/components/PluginLauncher.tsx`).
- Focus loss hides the panel. It is hidden, never destroyed, so reopening is
  immediate and a dragged size survives.

The window prewarm and macOS activation rules are unchanged from ADR 0080 and
ADR 0086.

## 3. Layout

The panel renders one search field at the top, a scrolling results region, and a
footer of keyboard hints. The search field carries the active `openPluginLauncher`
shortcut hint (defaulting to `⌥ Space` / `Alt + Space`, updating when rebound,
and hidden when unbound).

Grid geometry (`apps/desktop/src/lib/launcher-search.ts`):

| Region | Rows | Tiles | Header actions |
|---|---|---|---|
| `Recently used` (empty input) | 2 | 16 | `Show all {count} →` — `count` is the true number of remembered items; `All plugins →` — the full plugin list |
| `Pinned` (empty input) | 1 collapsed | 8 collapsed | Independent expand/collapse; `All plugins →` when recents are empty and plugins are installed |
| Matches (non-empty input) | 3 | 24 | `{count} more — keep typing to narrow it down` |
| All plugins (view) | — | every installed plugin | none |

Every row is eight columns; the column count does not change with the number of
results, so the grid does not reflow as the user types or resizes.

`Show all {count} →` sets an expanded view whose action becomes `Collapse`. The
pinned section renders nothing at all — not even its header — while the user has
no pins; it starts at one row and carries `All plugins →` only when `Recently used`
is empty so the full plugin grid remains reachable.

`All plugins →` replaces the recent and pinned sections with one grid of every
installed **plugin** in the same results region; local applications are not
included. Recently opened plugins come first and the rest keep catalog order. The
grid stays scrollable once the window reaches its height cap, and every tile in
it can be opened with `Enter` or pinned. Typing returns to the hit view, and `Esc`
leaves the view before it dismisses the panel when `Recently used` or `Pinned`
has items. When both `Recently used` and `Pinned` are empty but launchable panel
plugins exist, the panel falls back to this grid directly instead of showing an
empty state.

While the input is non-empty the panel shows the hit view only: the total number
of matches is reported in the header action so a query that had to drop tiles
still says so, instead of silently truncating.

Empty states: `Loading apps and plugins…` while the catalog is loading, `Looking for
installed applications…` while the background application scan is still
running, a search prompt when no history or panel plugins are present,
and `No matching apps or plugins` for a query with no hit. A query with no hit — and a
panel with neither recents nor pins — offers `Browse the plugin market`, which
closes the panel, focuses the main window, and opens the plugin market page
(§12).

## 4. Tiles

Every tile shows the same two parts:

- the icon — a 40px slot preserving an application's native outline: an
  application's platform icon, or a monogram for a plugin and for an
  application whose icon could not be read; an `<img>` that fails to load falls
  back to the monogram instead of leaving a hole;
- the name, ellipsized when it does not fit, on a line of its own.

A tile does not explain why it matched, and it does not announce what kind of
item it is: plugin panels and installed applications render identically, so the
whole line under the icon belongs to the name and the grid reads as one set of
tools. The `title` tooltip still carries `name · type` (plus the executable name
for an application) and never the launcher payload. A plugin and an application
that share a name are therefore both listed rather than deduplicated.

Each tile carries a pin toggle in its corner (§8) with `aria-pressed` and the
`Pin to panel` / `Unpin` label. It is hidden until the tile is hovered, active,
or focused, stays visible on pinned items outside the pinned group, and is not part of the tab
order — the panel is driven from the search field.

## 5. Matching and ranking

Implemented in `apps/desktop/src/lib/launcher-search.ts` as pure functions over
the host catalog plus the local store.

Score order, best first:

1. whole-input declared trigger match (§6)
2. exact display or alternative name
3. exact executable (with or without `.exe`)
4. name or executable prefix
5. pinyin prefix
6. pinyin or word initials prefix
7. name or executable substring
8. pinyin / initials substring
9. bounded application abbreviation, starting at the first letter
10. description substring

The rank is internal: it orders the tiles and is never rendered, because a tile
has no detail line. A trigger match wins the whole item, so a plugin that matches
both by pattern and by name appears exactly once, ahead of every name match.

Ties break on recency (most recently opened first), then plugins before
applications, then name, then catalog order, so a given catalog and store always
produce the same order.

Text is normalized (case, full-width forms, separators) before comparison, and
pinyin plus pinyin initials come from `pinyin-pro`
(`apps/desktop/src/lib/launcher-text.ts`). `wx`, `weixin` and `微信` therefore
reach the same application, and `pi` finds a plugin named `PI-Desktop` by name
as well as by pinyin and initials.

## 6. Declared triggers

A plugin claims launcher input with `contributes.launcherTriggers` (manifest
contract: [02-plugin-manifest-schema.md](02-plugin-manifest-schema.md) §4).

Rules enforced on the declaration:

- the pattern is matched against the **whole trimmed input**, never `includes`;
  the match must cover the entire string (`match[0] === input`);
- input longer than `LAUNCHER_TRIGGER_INPUT_MAX_LENGTH` (256) is never matched,
  so pasted text costs one length check instead of a regex run;
- a pattern longer than 200 characters is never compiled;
- a pattern that does not compile is inert — it matches nothing and does not
  break the panel.

A trigger hit ranks above every name match. This is what lets a plugin declare an
arithmetic or command-like shape (`1+1`) without competing with every name that
merely contains `1`. The panel does not print the text the plugin will receive —
the payload travels with the open request only (§7).

## 7. Payload delivery

Only the tile the user chose receives the input, exactly once:

```text
tile click / Enter
  → pluginOpenPanel({ pluginId, triggerId, payload })   (main)
  → panel page finishes loading
  → webContents.send("pi-plugin-panel-event:launcher:payload", { triggerId, payload })
  → window.pluginBridge.consumeLauncherPayload()        (page, once)
```

- `pi-desktop/pluginOpenPanel` accepts either the bare plugin id (every existing
  caller) or `{ pluginId, triggerId, payload }`; the object form only carries a
  payload when a trigger produced it, so a plugin can tell "the user summoned me
  with this text" from "the user just opened my panel".
- The event is sent after `loadURL` settles and before the window is shown, so
  it cannot race the document. A panel that was already open receives it too
  when the launcher re-targets it.
- `consumeLauncherPayload()` clears the stashed value; a second call returns
  `null`. A payload is never delivered to a second plugin and never replayed.
- Payloads longer than `LAUNCHER_PAYLOAD_MAX_LENGTH` (512) are dropped: the panel
  opens with no payload instead of failing the open.

## 8. Pins and recents

Per-item preferences live in the renderer's `localStorage` under
`pi.desktop.launcher.state` (`apps/desktop/src/lib/launcher-store.ts`). The first
read migrates the previous panel's `pi.desktop.pluginLaunchHistory` key so an
upgrade keeps the existing recency order.

| Item | Limit |
|---|---|
| Recents | one entry per item, capped at 60 |
| Pins | 64 (one row of eight by default, expandable independently of recents) |

Pinning is one click on the tile's pin toggle; the panel has no per-item menu.
There is no way to rename an item either: a tile shows the name the plugin or the
operating system declares.

Dragging a pin onto another pin moves it to that position in the saved order.
Partial scans hide unavailable apps without deleting their pins or history.
At capacity, the footer reports `All 64 pin slots are taken` and the row shakes once
(suppressed under `prefers-reduced-motion: reduce`). Unpinning frees the slot.

Every read is defensive: an unreadable record is dropped, stored ids are pruned
against the live catalog, and unknown fields written by an older or newer build —
for example the retired `aliases` map — are ignored and left in place, never
rewritten on read. A plugin that was disabled or uninstalled therefore disappears
from recents, pins, and matches. Hiding a plugin from the launcher is a
launcher-scope preference only — the plugin keeps loading and its commands keep
working.

The store is per renderer origin, which the launcher window and the main window
share, so pins written in one window are visible in the other through the
ordinary `storage` event.

## 9. Local applications

`apps/desktop/electron/main/local-apps.ts` discovers installed applications:

- Windows: bounded Start Menu `.lnk` discovery, local executable shortcuts
  directly on the user and public desktops, and packaged applications and
  local executable targets from AppsFolder.
  Prefer localized Shell and `desktop.ini` labels over filenames. Preserve
  original and duplicate names as search terms under the stable target ID.
  Fallback to Start Menu shortcuts if native discovery is unavailable.
- macOS: bundles under `/Applications`, `/System/Applications`, and their
  `Utilities` subdirectory.
- Linux: freedesktop `.desktop` entries under `/usr/share/applications`,
  `/usr/local/share/applications`, and `~/.local/share/applications`.

Scans are cached for five minutes. Windows keeps up to 4096 apps and fetches
icons only for visible tiles, with four concurrent lookups. Request a 96px
Shell icon, then fall back to a normal file icon or monogram. Cache at most
200 icons in memory and periodically trim the versioned shortcut PNG cache
to 512 files. Other platforms keep 600 entries and up to 200 icons with a
32 KiB data URL budget; macOS prefers 96px bundle thumbnails. Missing targets
are dropped. See [Windows Shell metadata](../../adr/windows-launcher-shell-metadata.md).

The renderer receives a display name, search names, an executable name if
known, a source tag, an optional icon, and an opaque
`app:<slug>` id — never a path. Opening a tile sends that id;
`pi-desktop/pluginLauncher/openApp` resolves it against the host's own scan and
re-checks that the target still exists before launching, so the surface cannot be
turned into "start any program I name".
ADR [0343](../../adr/0343-plugin-launcher-local-apps.md) records this decision.

## 10. Window size, position, and state

- The window is resizable between 800 and 1280 DIP wide and opens at 900. The
  floor is the narrowest width at which an eight-column row still leaves a 40px
  icon and a readable name in every cell; the maximum keeps eight tiles
  scannable.
- Height always fits the content. The renderer measures the search row, the
  natural height of the results content, the footer, and the panel padding and
  reports the total through `pi-desktop/pluginLauncher/contentHeight`; the host
  clamps it to 120–940 DIP and sets the content size, so the panel never opens
  with empty space and never clips a row.
- Width and position persist in `<data dir>/plugin-launcher-state.json`, written
  best-effort and debounced by the main process
  (`apps/desktop/electron/main/plugin-launcher-state.ts`). Height is not a user
  preference: a persisted height is only a starting point until the first
  measurement arrives.
- A remembered position is applied only when the whole panel still fits inside
  the work area it is opening on; otherwise the panel re-centres there.
- This is main-process shell state, following ADR
  [0090](../../adr/0090-user-configurable-close-behavior-close-to-tray.md) and
  `window-state.json`: no host-core schema, no migration, no user data.

## 11. Keyboard

| Key | Action |
|---|---|
| `↑` / `↓` | move one grid row |
| `←` / `→` | move one tile |
| `Enter` | open the active tile |
| `Esc` | leave the all-plugins view, otherwise close the panel |

While an IME composition is active (`event.isComposing` or `keyCode === 229`) no
key is acted on, so a Chinese IME's candidate Enter or arrow keys never open or
move a tile.

## 12. IPC and security boundary

| Channel | Direction | Notes |
|---|---|---|
| `pi-desktop/pluginLauncher/catalog` | renderer → main | plugins + applications + `appsScanning` and optional `appsIncomplete` |
| `pi-desktop/pluginLauncher/icon` | renderer → main | opaque app ID → PNG data URL or null |
| `pi-desktop/pluginLauncher/openApp` | renderer → main | opaque `app:<slug>` id only |
| `pi-desktop/pluginLauncher/contentHeight` | renderer → main | measured content height; finite positive numbers only, clamped to 120–940 DIP |
| `pi-desktop/pluginLauncher/openMarket` | renderer → main | hide the panel, focus the main window, open the plugin market page |
| `pi-desktop/pluginLauncher/dismiss` | renderer → main | hide the panel |
| `pi-desktop/pluginLauncher/toggle` | main → renderer | show/hide request |
| `pi-desktop/pluginLauncher/event/shown` | main → renderer | reset the panel for a fresh open |
| `pi-plugin-panel-event:launcher:payload` | main → panel page | §7 |

Every launcher handler verifies that the sender is the launcher window's own
`webContents`; any other sender is rejected with `PERMISSION_DENIED`. They are
main-only capabilities:

- no plugin bridge exposes these channels, and no application-launch API exists
  in the plugin runtime;
- the launcher window itself runs with `contextIsolation`, `sandbox`, and no
  Node integration, like every other renderer surface;
- `contentHeight` accepts only a finite positive number and clamps it into the
  supported range, so a compromised renderer can ask for a smaller or larger
  panel but never for a window the user cannot recover.

`openMarket` does not navigate the shell itself. It hides the panel and asks the
orchestrator for the `openPluginMarket` application-menu command, which brings
the main window forward and lands on the plugin market page
(`apps/desktop/electron/main/ipc/plugin-launcher-ipc.ts`,
`apps/desktop/src/features/app/useAppShellRuntime.tsx`).

The catalog contains only plugins that are enabled, `ready`, declare
`ui.panel`, and hold the `ui.panel` permission, so a disabled plugin cannot be
opened from here even if its id survives in local history.

## 13. Relationship to global search

The command palette was merged into global search (ADR 0034); that decision
stands and is unchanged by this surface. The launcher is a separate window with
a separate purpose:

| Surface | Shortcut | Content |
|---|---|---|
| Global search | `Cmd/Ctrl+K` | sessions, files, settings, commands |
| Plugin launcher | `Alt+Space` / `⌥+Space` | panel plugins, installed applications, recents/pins |

The command palette spec
([09-plugin-command-palette.md](09-plugin-command-palette.md)) keeps describing
the command list inside global search; this document describes the launcher.

## 14. Implementation map

| Concern | Evidence |
|---|---|
| Window, accelerator, bounds persistence, prewarm | `apps/desktop/electron/main/bootstrap/launcher.ts` |
| Bounds parsing/clamping (pure) | `apps/desktop/electron/main/plugin-launcher-state.ts`, `apps/desktop/test/plugin-launcher-state.test.mjs` |
| Catalog, `openApp`, `contentHeight`, `openMarket` IPC, sender check, trigger sanitizing | `apps/desktop/electron/main/ipc/plugin-launcher-ipc.ts` |
| Application discovery, icon budget and icon cache | `apps/desktop/electron/main/local-apps.ts`, `local-apps-platform.ts`, `local-app-parse.ts`, `apps/desktop/test/local-apps.test.mjs` |
| Matching, ranking, sections, all-plugins view | `apps/desktop/src/lib/launcher-search.ts`, `apps/desktop/test/launcher-search.test.mjs` |
| Pins, recents, migration | `apps/desktop/src/lib/launcher-store.ts`, `apps/desktop/test/launcher-store.test.mjs` |
| Content height arithmetic and clamping (pure) | `apps/desktop/src/lib/launcher-height.ts`, `apps/desktop/electron/main/plugin-launcher-state.ts`, `apps/desktop/test/plugin-launcher-height.test.mjs` |
| Surface rendering and keyboard | `apps/desktop/src/components/PluginLauncher.tsx`, `apps/desktop/src/lib/launcher-view.ts`, `apps/desktop/src/components/launcher/LauncherTileButton.tsx`, `apps/desktop/src/styles/plugin-launcher.css`, `apps/desktop/test/plugin-launcher-view.test.mjs` |
| Payload transport | `apps/desktop/electron/main/plugin-panel-host.ts`, `apps/desktop/electron/preload/plugin-panel.ts` |
| Trigger validation (host) | `crates/host-core/src/plugins/validation/launcher_triggers.rs` |
| Shared contract | `packages/shared/src/types/launcher.ts` |

## 15. Acceptance

1. Opening the launcher with an empty input shows `Recently used` (two rows) and,
   when the user has pins, `Pinned` (one row) with eight tiles per row; the
   recents header reports the real number of remembered items.
2. A plugin that declares a trigger receives the typed input as the first tile,
   appears exactly once, and its panel shows the same text.
3. `wx`, `weixin`, and `微信` all reach the same application.
4. A plugin and an application with the same name both appear as separate tiles.
5. `pi` finds PI-Desktop by name, and the same item through pinyin and
   initials.
6. Dragging the window wider keeps eight columns per row and survives a restart;
   the height always matches what the panel renders.
7. A query with more than 24 matches does not grow the window past its cap; the
   header reports the dropped count and asks the user to keep typing.
8. Disabling or uninstalling a plugin removes it from recents, pins, and
   matches without leaving a broken tile.
9. A 500-character pasted input neither hangs the panel nor matches a trigger.
10. A pinned application is still pinned after a restart.
11. Pinning nine items enables expansion. Reordering survives reopening.
    A sixty-fifth pin reports capacity without evicting another item.
12. `All plugins →` lists every installed plugin (no applications), keeps
    recently used plugins first, and `Esc` returns to the previous view.
13. A query with no hit offers `Browse the plugin market`, which closes the panel
    and opens the plugin market page in the main window.
14. A tile never shows a second text line, and no surface in the launcher can
    rename a plugin or an application.
