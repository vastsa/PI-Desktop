# 08. Component Spec

Refreshing provider settings preserves the active remote session's safe identity and capabilities when its Host is temporarily absent from the session inventory. Returned authoritative summaries still replace it. Remote filesystem paths never become a local workspace target, and missing inventory cannot turn denied remote controls into local defaults. (Refs #2370)

The renderer commits a project-filtered plugin view refresh only when it is the latest request and its project is still active. Older success or failure responses cannot replace or clear the current project's view catalog. This protects UI response ownership; it does not change service lifetime or desktop.control permissions. (Refs #2377)

Composer Stop completion owns only the session that requested it. Switching to another running session while Stop hydrates history must retain that session's Stop button, transcript and running flag. The original session clears its flag and releases the matching submitted draft. (Refs #1990)

A confirmed Native Pi or remote Stop updates its running flag before requesting source details. If that follow-up read fails, the session remains stopped and keeps its known transcript; the refresh error stays visible. A rejected Stop still retains running state. (Refs #1990)

Workspace file index Git queries settle at their deadline or output limit,
even when inherited child pipes do not close. Composer file search and the
Files index then use the existing bounded filesystem fallback (Refs #1731).

The Composer queue mirror accepts only the current read for each session. A newer queueChanged event invalidates earlier reads so an already delivered prompt cannot reappear. Reads in other sessions remain independent, and future refreshes still reconcile authoritative entries (Refs #1699).

A bounded session detail read must not overwrite an idle transcript cache changed while that read was pending. Keep its newer messages and history window together. Running sessions still merge unflushed live rows, and the requesting caller receives its own read response (Refs #2086).

Idle session model writes participate in the same per-session configuration
queue as running-turn changes. Rapid choices serialize; the newest queued
choice is applied after the in-flight write, rather than racing older replies.

A full transcript read may fill its session cache only when that cache has not
changed during the request. New streaming or edit snapshots retain ownership;
the caller still receives the requested history for its own action validation.

A rejected session Stop request retains the last known running state. A
transport failure is not confirmation of process settlement; successful Stop
and authoritative terminal events continue to clear the running indicator.

Live delegation reconstruction crosses system notices as well as steering
messages. An ordinary user prompt remains the run boundary. A running Task
behind a system notice must not become aborted on navigation (Refs #1990).

Screenshot-only Composer paste (image bytes without a native disk path) skips
native directory discovery and uses the existing bounded attachment writer.
Native files and folder-only or mixed file/folder selections keep the directory
metadata path. This removes the system-process wait from screenshot paste
(Refs #2086, #1366), without copying directory trees.

File Manager Git deadlines settle the command at the deadline even when child
output pipes remain open. A failed snapshot omits Git badges and does not block
directory listings or file previews indefinitely (Refs #1731).

### Copied directory references

Native folder paste adds compact cards in a wrapping row above the editable
text. Each card shows a folder icon, ellipsized name, localized Folder type,
full-path tooltip and accessible remove button. Since D693 (#2978) the card
wears the same outline as the composer nodes in the folder hue:
`data-kind="dir"`, a 5% fill and 42% inset ring of `--ds-chip-hue-dir`, the
folder icon in that hue, hover at 74%, keyboard focus at 55% and the remove
button's 18% fill; the two-line layout, reveal action and remove behavior are
unchanged. Short names use their natural
width. In mixed pastes, folders keep their selection order in the row and
regular files remain inline at the caret. A folder-only paste preserves the
selected text. The source draft/session owns pending results and newer edits
survive. A home paste cancels if
its workspace/session navigation changes before a durable owner is created. Directory-only clipboard
selections work even when Chromium provides no File object. Ordinary text/image/
file paste and the directory-drop open-project/insert-path choice remain.

Normal send and steering include escaped `<dir>absolute/path</dir>` markers and
one instruction: "The user provided these local directories for the current task.
Inspect their structure and read relevant files as needed to fulfill the request."
The user message shows folder cards above the text and omits those generated
markers and guidance. Clicking a card in a local session reveals the directory
in the system file manager. Removing a draft card removes its hint. Pasting
neither reads/copies a directory tree nor changes tool permissions. See
[directory reference ADR](../../adr/composer-pasted-directory-references.md).


> Layout and IA reference: [01-ui-ia.md](01-ui-ia.md)  
> Design tokens and foundations: [07-ui-design-system.md](07-ui-design-system.md)  
> Interaction behavior: [09-interaction-patterns.md](09-interaction-patterns.md)


> Shell layout is Codex-aligned: left thread sidebar (240–520px, default 275px), main transcript, floating bottom composer with runtime mode/permission/model controls, and a compact action-only top bar. Prefer neutral charcoal surfaces over blue-slate chrome.
>
> **Precedence rule**: where a metric or copy string below disagrees with a
> Codex parity decision in [decisions-log §D](../08-meta/decisions-log.md)
> (D034+), the decision log wins — it tracks the live gold captures. Known
> updated values: sidebar 240–520px (default 275px), toolbar 46px (not 44px),
> composer placeholder per D094/D066, home empty stack and bottom composer per
> D111/D204/D206,
> Projects index table per D066/D133, settings full-page shell per D063 with the
> compact eight-destination directory from D090/D133/D166, and retained path-keyed
> project groups per D093 (which preserves D088's Temporary/exact-path boundary
> while restoring scoped project and conversation organization actions), and
> product branding/icon contract per D094/D160.

## 1. AppShell

### 1.1 Purpose

Outer frame that positions Topbar, Sidebar, MainChat, and WorkPanel. Owns resize logic, responsive collapse, and theme class.

### 1.2 Anatomy

```text
+------------------+------------------------------+------------------+
| Sidebar          | MainChat                     | WorkPanel        |
| (240–520px / 48px) | (flex-1)                   | (≥244px / dynamic|
|                  |                              |  hidden)         |
+------------------+------------------------------+------------------+
| Titlebar row: 46px, traffic lights at {x:16,y:16} (D034/D070)      |
+--------------------------------------------------------------------+
```

### 1.3 States

| State | Behavior |
|---|---|
| Default | Sidebar expanded, work panel hidden |
| Narrow (<640px) | Sidebar auto-collapses to icon rail |
| Work panel open in a fixed client area | Work panel keeps its committed width while MainChat keeps its 450px hard floor; the expanded sidebar yields first when the budget is exhausted |
| Preview (maximize) | MainChat is unmounted and the work panel fills the client area beside the sidebar; a window-level chrome row keeps shell actions and native window controls available |
| Fullscreen | Topbar remains; sidebar toggle and artifact-driven panel stay available |

### 1.4 Interactions

- Sidebar toggle: keyboard shortcut + icon button in the expanded
  sidebar header; the button moves to the main titlebar while collapsed. The
  collapse and expand use a mounted-then-animated dock transition (entrance
  `sidebar-in`, exit `sidebar-out` keyframes) that mirrors the work-panel dock:
  the aside stays in the tree through the exit keyframe, then unmounts
  (`is-exiting` flag + `animationend` guard, with a timeout fallback).
  Entrance requires an explicit `is-entering` phase from a collapsed-to-expanded
  change on the presented main shell. Initial mounting and return from Settings
  restore the full retained layout directly. Entering Settings cancels either
  pending phase, including during rapid navigation; no hidden shell is kept
  mounted solely to suppress animation.
- Sidebar width: the expanded column is user-resizable from 240px to 520px
  (default 275px) via the right-edge handle. Dragging below 160px collapses
  the sidebar and preserves the preferred expanded width (ADR 0141 / ADR 0290).
- Work panel collapse: the sole control is the viewport-fixed toggle in the
  window's top-right corner, available on every non-Settings route whether the
  panel is open or closed. It does not sit in the work-panel content header.
  Opening and collapsing change only the shell's internal flex allocation; the
  native window bounds stay unchanged.
- Work panel preview: the header maximize action temporarily unmounts MainChat
  and expands the panel across the client area beside the sidebar. A window-level
  46px chrome row keeps New Task/sidebar and native window controls, with
  pointer passthrough and no drag/no-drag rectangle outside its controls.
  The panel header alone owns dragging in the preview pane; its border box
  excludes the shell action lane in both sidebar states on every platform.
  On macOS, collapsed-sidebar preview reserves 88px in windowed mode and 8px
  in fullscreen through the shared `--ds-window-lead-inset` token — the
  traffic-light cluster's right edge (76px, from `@pi-desktop/shared`) plus a
  12px gap. The main process uses that same shared geometry.
- Work panel resize: its inner left-edge handle changes the committed panel
  width in the renderer, so dragging left gives the panel more internal space
  and dragging right returns space to MainChat (§5.4)
- Window resize: native edges and corners on all platforms resize the fixed
  application window; Windows keeps Electron's frameless hit test without its
  painted thick-frame rim;
  they never resize or reserve the work panel. Responsive layout follows
  [07-ui-design-system.md](07-ui-design-system.md) §10.1

### 1.5 Accessibility

- Landmark roles: `<nav>` for sidebar, `<main>` for chat, `<aside>` for work panel, `<header>` for topbar
- Tab sequence: topbar → sidebar → main chat → work panel → composer

### 1.6 MVP constraints

- Sidebar width is user-resizable from 240px to 520px (default 275px) and
  remains independent from the collapsed icon-rail state; the work panel remains adjustable from its own divider
- The main pane renders one active transcript and one selected workspace while
  the sidebar may retain several project tabs/groups
- Sidebar and work-panel dock transitions animate their flex allocation as well
  as opacity/transform feedback, so MainChat reflows over the motion duration
  rather than jumping before the first painted frame.
- `AppShell` owns low-frequency shell/navigation state only. Streamed
  `messages`, active-turn rendering, inline chat errors, and active permission
  projection are subscribed inside a memoized `ChatSurface`, so a token update
  cannot rerender Sidebar, WorkPanel, window chrome, global dialogs, or toasts.
- Session selection exposes the destination row immediately, coalesces hover/
  focus prefetches, and keeps at most five recently visited transcripts in
  renderer memory. Transcript IO and required workspace alignment may run in
  parallel; navigation generations ensure that only the newest selection can
  project session, workspace, messages, and work-panel context.
- `ChatSurface` mounts one `SessionPane` per retained session, keyed by session
  id and bounded to three panes (the visible one plus the two most recent). Each
  pane owns its transcript DOM, scroll position, and mounted-row window for its
  lifetime, so a switch is a visibility swap rather than a rebuild. Inactive panes
  stay mounted but are hidden with `visibility: hidden` +
  `content-visibility: hidden` — never `display: none`, which would destroy the
  layout box and its scroll offset — and are `aria-hidden` and non-interactive.
  Eviction releases the DOM, not the renderer-lifetime reading bookmark. On
  return, restore the bookmarked message and its viewport offset, loading a
  bounded historical range when necessary without search focus/highlighting. If
  the message is already loaded but outside the mounted row window, first restore
  the saved absolute scroll offset; the bounded window can then grow as the user
  scrolls toward the anchor.
  Restored ranges continue automatically near the visible lower boundary, in
  bounded pages and without a Load later messages button. Appending a page must
  preserve the viewport; hidden panes must not initiate continuation. Do not
  merge a disjoint live tail across unread history. Once the range reaches the
  tail, canonical updates and new live rows resume without prepending older
  cached rows. Explicit search retains its separate manual paging behavior.
  Explicit disclosure choices and the mounted-window budget survive eviction;
  bookmarks do not persist across renderer/app restarts.
- A pane renders the store's live `messages` while its session is the active one
  and its retained snapshot otherwise, so no pane can show another session's rows.
  While a session is running, or still holds live rows the durable page has
  not caught up to, its renderer-owned live cache is the lower-water mark for
  revalidation: a durable `session.get` result may add newer completed rows
  but must not erase an in-flight or not-yet-flushed assistant/tool tail, and
  must keep live rows that the bounded page dropped in chronological order so
  the newest turn stays in the mounted trailing window (D317, D324). Deleting
  a session releases its pane, snapshot, and live cache.
- While a destination with no retained pane is resolving, `ChatSurface` keeps the
  visible pane on its own session, exposes `aria-busy`, and shows a 2px progress
  track; the destination pane is revealed only once it has committed. A warm
  destination is revealed with no busy affordance at all. Nothing is dimmed and no
  skeleton-to-transcript animation is inserted (ADR 0137).
- Settings, Plugins, and Scheduled are route-level lazy modules.
  Chat and shell chrome stay in the initial renderer bundle; first entry to a
  secondary destination shows a compact localized status indicator until its
  local chunk resolves.
- No status bar (deferred)

### 1.7 Platform application chrome

| Platform | Top-level chrome | Application menu |
|---|---|---|
| macOS | Native inset traffic lights at `{x:16,y:16}`; expanded sidebar Collapse control at right, with no logo/title; work-panel toggle is viewport-fixed at the window's top-right | System menu: PI-Desktop, File, Edit, View, Window, Help |
| Windows | Frameless 46px titlebar; sidebar actions at left; work-panel toggle then minimize/maximize/close stay viewport-fixed at the window's top-right | None inside the window |
| Linux | Frameless 46px titlebar; sidebar actions at left; work-panel toggle then minimize/maximize/close stay viewport-fixed at the window's top-right | None inside the window |

- macOS paints a **translucent** native window surface (ADR 0332): the native
  `vibrancy: "sidebar"` material with `visualEffectState: "followWindow"` behind
  a clear `#00000000` backing, without requesting a transparent native window
  (`transparent: false`). This preserves the default material while allowing
  normal window occlusion. `nativeTheme.themeSource` still follows the app theme
  preference (`system` / `light` / `dark` / plugin base), and a missing plugin
  theme falls back to `system`. Main and settings navigation share the
  `.sidebar-surface` material, alongside any rendered `.sidebar-rail`; the
  settings shell ancestry is transparent but its content pane and titlebar stay
  opaque. The renderer adds a thin theme tint
  (`--ds-sidebar-glass-tint`, 40% dark / 55% light) plus a top/bottom sheen.
  The dock carries no seam or hairline: the sidebar meets the opaque main pane
  flush, so the only edge cue is the tint's natural change against the pane.
  The material carries the blur, so the tint must stay thin — the sheen is what
  keeps the surface reading as glass rather than a painted panel.
  `.main-pane`, `.main-titlebar`, and `.conversation-topbar` remain opaque
  `bg-primary` surfaces, so vibrancy does not spread across the whole window.
  Windows/Linux retain their existing opaque background and frameless behavior.
- Settings → Appearance → Interface → **Translucent window** (macOS only) is on
  by default and turns the material off: an opaque window paints the host or
  plugin palette and leaves WindowServer's per-frame recomposition path, while
  the renderer keeps the same tint and sheen. The choice is read when the main
  window is created, so the row shows a restart hint until the app is
  relaunched. A translucent window owns its pixels — neither the
  `window.setBackgroundColor` IPC nor the post-creation background paint touches
  it, because a colour over the transparent backing flattens the material.
- The macOS system menu exposes New Task, Open Project, Settings, Command
  Palette, Sidebar, standard editing, zoom/fullscreen, window, Help, Logs, and
  Check for Updates actions. Windows/Linux expose equivalent product actions
  through in-app controls and keyboard shortcuts, with update checks in
  Settings -> Info.
- When Settings -> Info -> Developer mode is enabled, the macOS View menu
  additionally exposes the native developer-tools role. All platforms expose
  F12, and Windows/Linux also expose Ctrl+Shift+I; the commands and Settings
  Open console action are unavailable while the mode is disabled.
- Window buttons have localized tooltips and accessible names. The maximize
  glyph reflects the initial native state plus later maximize/unmaximize
  events. Each Windows/Linux button is an explicit non-drag pointer target so
  the surrounding titlebar drag region cannot consume minimize, maximize,
  restore, or close clicks. Their shared 112×46px control band is opaque
  `bg-primary`, preventing destination content from bleeding through the
  reserved titlebar surface. The band uses the same 1px `border-subtle` rule
  on its leading and bottom edges as the adjacent titlebar, completing one
  continuous chrome separator rather than introducing a stronger box seam.
- Minimize uses the platform's normal window model: Windows/Linux renderer and
  native-menu actions call native minimize and keep the taskbar entry, while
  the macOS traffic light/Window menu role remains tray-resident. Clicking a
  focused Windows taskbar button also uses native minimize; a second click
  restores/focuses the same window, while clicking a covered window brings it
  to the front. Tray activation restores and focuses tray-hidden windows; Quit
  exits quietly when idle. If work is active or uncertain, explicit Quit restores
  a hidden window and shows a themed confirmation with Cancel focused. Escape or a
  backdrop click cancels. If the main renderer is unavailable, a native warning
  is the bounded fallback before shutdown (D363). On macOS the tray uses a
  transparent monochrome template of the PI mark rather than the rounded
  application tile, so it remains readable in the menu bar.
- Windows/Linux do not render File/Edit/View/Window/Help in the titlebar and
  do not reserve left-side space for an application menubar. F10 and
  Shift+F10 remain available to focused content.
- macOS native commands that create or reload a window wait for the renderer's menu
  subscription acknowledgement instead of relying on a timing delay.
- Plugin panel windows use the same strict 46px drag-band metric on every
  platform. All three use a frameless window with one minimal fixed top-right
  capsule containing minimize, maximize/restore, and close. The capsule stays
  inside the 46px band; the band is not clickable outside the capsule, and
  development panels show a localized reminder. The host renders no title;
  the plugin owns its title, toolbar, and all other visible content. The
  transparent band supports light/dark page appearance and reduced motion,
  stays isolated from plugin styles in a closed Shadow DOM, and exposes
  `--pi-plugin-titlebar-height: 46px` for fixed/sticky plugin content.
  Plugin-owned toolbars may opt into `-webkit-app-region: drag` while their
  interactive controls use `no-drag`.

---

### Native tray session menu

The Main-owned native menu contains Open, non-empty Running/Unread/Pinned
sections, Reload interface, and Quit. Reload interface asks for confirmation
in a native dialog; it does not depend on renderer menu readiness.
Each section has a disabled localized heading, single-line
session rows up to the share allocated to that group, and View more only when
it overflows that share. Session rows are globally deduplicated before
truncation. View more expands session navigation;
session rows enter their original conversation. The menu follows active locale
changes and never marks a result read merely by opening. macOS single-click
opens the attached menu; Open and double-click restore/focus the window.
See [ADR tray-session-shortcuts](/adr/tray-session-shortcuts).

## 2. Topbar

### 2.1 Purpose

Global controls bar: the conversation's project breadcrumb, its task title, and
window actions. A local task title is editable in place. The active session's
Agent/PTC/Plan/Goal control and model selection belong to the Composer. (Settings is
reached from the command palette / application menu, not the top bar.)

### 2.2 Anatomy

```text
[☰ Sidebar] [Folder · Project / Task title]       [＋ New] [🔍 Search]
```

(Icons described functionally; actual render uses Lucide SVGs. The `[☰ Sidebar]`
toggle renders **only when the sidebar is collapsed**; when the sidebar is
expanded it owns that control, so the top bar does not duplicate it. The
`[🔍 Search]` control is the chrome search entry; the expanded sidebar header
does not duplicate it. Keyboard shortcuts and the application menu remain
available.)

The conversation-topbar New task and Search tooltips append the effective,
platform-formatted shortcut. A custom binding replaces the default; an
explicitly unbound shortcut is omitted. The accessible name remains the
localized action label.

The conversation top bar renders for the chat route only; Scheduled, Plugins,
and Settings keep the frameless drag band. It owns the project breadcrumb, the
task title, and window actions only. The crumb resolves from the active
session's project — a remote session's workspace label, a local session's
project path and naming preference — and is omitted for a temporary chat with
no project. Before the first prompt there is no session yet, so the active
workspace names the draft. The title follows the crumb after a `/` separator.
Its full text remains in the native tooltip as `Project · Task title`. The
Composer owns the Agent/PTC/Plan/Goal control and the combined model × reasoning
selection (§11).

The local task title is a rename trigger. Activating it swaps the heading for a
boxless inline editor seeded with the stored title; Enter or blur commits the
trimmed value through the existing session-rename path, Escape cancels, and an
in-flight IME composition owns both keys. Empty and unchanged drafts are
no-ops. Remote and scheduled-run transcripts render a plain title because their
titles are host-owned. The editor closes if the active session changes.

### 2.3 Layout

- Height: `--ds-toolbar-height` (46px; Codex toolbar rhythm, D034; supersedes
  the old 44px)
- Background: bg-primary for the conversation bar and every route-owned
  frameless drag band
- Border: border-subtle bottom on every route-owned titlebar surface
- The 46px frameless band uses `-webkit-app-region: drag` with `no-drag` on
  interactive controls. macOS reserves the left 88px for traffic lights when
  the sidebar is collapsed. Windows/Linux reserve the right 120px for native
  window controls (112px of hit targets plus an 8px visual buffer). The
  conversation titlebar follows the pane edges and keeps at least 8px
  between its action group and the viewport-fixed work-panel
  toggle, including during dock animations and on narrow windows. The open
  panel header ends its box before the native control band so its tab strip and
  `+` stay clear of the window controls.
  In preview mode the header's left border box starts after the shell actions
  plus an 8px gap, including expanded-sidebar New Task, on every platform.
  The left inset is 8px except collapsed-sidebar windowed macOS (88px through
  the shared lead-inset token). Fullscreen retains the action lane.
  Header-height background paint fills the excluded lane without an opaque
  overlay hiding tabs or panel actions.
  Resource close actions stay in their tabs so a second header `×` does not echo
  the native Windows close control (D357).
- Title cluster (project crumb, separator, task title) flexes to the remaining
  width after toolbar reservations (sidebar lead-in, action icons, work-panel
  toggle, and platform window controls). The crumb uses the 11px quiet text
  scale, the `/` separator uses `border-strong`, and the title uses the 12.5px
  medium scale. Project and title truncate with CSS ellipsis only when that
  width overflows; the full breadcrumb remains in the native tooltip. The right
  cluster (action icons) is `flex: 0 0 auto` and is never squeezed by a long
  title. The conversation surface keeps a `min-width` so its content is not
  crushed on narrow windows.
- macOS fullscreen resets the left reserve to 8px (mirrors the sidebar header).
- Sticky: `z-sticky`
- Items: left-aligned controls, right-aligned actions
- Shell consistency: the chat topbar, non-chat drag band, Settings drag band,
  sidebar header, work-panel header, and native window-control band all use
  `--ds-toolbar-height`. Windows/Linux keep the same `--ds-window-controls-width`
  for the viewport-fixed control band, independent of work-panel width (D357).
  The panel header uses a margin to end its box before the band because the
  native drag rectangle is the border box. The control band continues the
  titlebar's `border-subtle` bottom rule and uses the same token for its
  leading divider.
- Every chrome icon control is one 28px square (`--ds-work-panel-toggle-size`)
  with one transparent seat: the topbar's dock toggle, the viewport-fixed
  work-panel toggle, the preview/route-band lane actions, and the work-panel
  header's `+` and maximize/restore controls. A control matches its siblings
  instead of rendering at a size or on a surface of its own, so the icon alone
  carries it until the semantic hover wash paints a surface. The panel header's
  lane reserve is derived from that same control size rather than from a
  literal, and the toggle's open state is its glyph swap plus the engaged ink —
  no control in this family paints a filled or raised "on" pill.
  With the sidebar collapsed, Plugins and Scheduled render their sidebar/New Task
  actions inside `.main-titlebar`, not the preview-only
  `.window-chrome-row`. Both containers must share the same geometry, rest,
  hover, and disabled rules; route actions must not duplicate those declarations.
- Band reservation is platform-independent (D269). The band is opaque and
  absolutely positioned, so scrolling route content passes underneath it on
  every platform, macOS included. Every route surface that starts its own
  content at the top edge reserves the band: the transcript
  (`.thread-content`) and the destination-page frame (`.page-frame`, shared by
  Plugins and Scheduled) both pad by `--ds-toolbar-height`.
  Destination pages scroll in a route-owned content container separate from the
  chat transcript scroller; Composer-specific occlusion and follow behavior must
  not fade or hide destination rows at the bottom of the page.
  Without that reservation a page header renders behind the band and its title
  row is clipped. The plugin detail sheet reserves it too (D296): the sheet is
  mounted on the viewport overlay host, so its fixed layer is independent of
  the route scroller and the titlebar band.

### 2.4 States

| Element | Default | Running | Error | No workspace |
|---|---|---|---|---|
| Project crumb | folder glyph + session project name, quiet text scale | same | same | omitted for a temporary chat |
| Task title | session title (or untitled); local tasks are an inline rename trigger with ellipsis only on overflow; remote/scheduled titles are plain text | same | same | same |
| Task title editor | boxless input, focused and selected, capped at the shared title limit | same | toast on failed save; the previous title remains | same |
| New task / Search | icon buttons | same | same | same |
| Composer stop control | hidden | visible only when the running composer draft is empty | hidden | hidden |

### 2.5 Accessibility

- Every control is keyboard-reachable with Tab
- The title rename trigger is a real button whose accessible name is
  `Rename task {{title}}`; the inline editor is labelled with the task-name
  label. Enter commits, Escape cancels, blur commits, and IME composition
  suppresses both keys.
- Composer stop control has `aria-label="Stop generating"`
- The Composer renders no transcription or speech control; the host speech
  capability is reachable only from IPC and plugins (ADR 0291).
- The topbar does not render a separate running-state indicator; the Composer
  submit control and transcript working feedback remain the running-state cues.

### 2.6 MVP constraints

- No search field in topbar (deferred)
- Notification history is the bounded D117 inbox; scheduled reminders,
  durable permission-request history, and notification preferences remain out
  of scope. Interactive prompt notifications are native-only and do not enter
  the inbox.

---

## 3. Sidebar

### 3.1 Purpose

Scoped project and session navigation, management, and notification access. The
expanded sidebar shows a global `Pinned` section when pins exist, followed by
path-less history under `Sessions` and retained project tabs under `Projects`; the
collapsed state is an icon rail. Retained tabs are renderer presentation state,
not additional host workspaces.
The sidebar body is reserved for Pinned, Sessions, and Projects; the footer exposes the
Plugins and Scheduled destinations beside Settings. Scheduled uses a clock
action with a localized accessible name and active state. Projects is managed
through Settings → Project archive.

Section-level create and sort controls stay visually quiet at rest and reveal
when the owning Sessions or Projects toolbar is hovered or keyboard-focused.
Project-group `+` and overflow controls follow the same hover/focus treatment;
their hit areas remain in the layout so revealing them does not shift labels.

### 3.2 Anatomy

```text
Expanded (~275px, D034/D070):
+---------------------------+
| [lights]             [◧] |  macOS
| [π] PI-Desktop       [◧] |  Windows/Linux
| PINNED                   |
|   • Pinned task  project-A|
| SESSIONS         [msg+][↕]|
|   • Path-less session   ↕|
| PROJECTS            [dir+]|
| [v] project-A      [+] … |
|   • Project session      |
| project-B      [>] [+] … |
|                           |
| [⚙][plug][bell]          [version]|
+---------------------------+

Collapsed (48px):
+----+
| ──  |
| ses |
| ses |
| ──  |
| [⚙][plug][☾][bell] |
+----+
```

### 3.3 Typography

Primary left-rail chrome stays body-sized so destinations remain readable next
to the 14px chat body. Session and project/group titles use the adjacent compact
tier; weight, indentation, and disclosure icons preserve their hierarchy:

| Surface | Token | Notes |
|---|---|---|
| Footer action icons | `--text-base` (14px) | Settings, Extensions, notifications; left side of footer |
| Session / thread titles | `--text-md` (13px) | Compact list content |
| Project / group titles, empty copy | `--text-md` (13px) | Hierarchy comes from weight and indentation |
| Section labels (`PINNED`, `SESSIONS`, `PROJECTS`) | `--text-sm` (12px) | Uppercase secondary labels; global pin project context uses the same size |
| Footer profile name + profile menu items | `--text-base` (14px) | Identity cluster matches nav body |
| Footer status / version | `--text-sm` (12px) | Right-aligned build/version chip |

Do not render primary sidebar list content below `--text-md`. Keep row heights
(≈28–32px) so density stays WorkBuddy/Codex-like while primary actions remain
visually distinct from list content.

### 3.4 States

| State | Behavior |
|---|---|
| Expanded | Full session titles visible |
| Sidebar width | 240–520px (default 275px); drag below 160px collapses |
| Collapsed | Icon rail — hover shows tooltip with session title |
| Active session | Accent-blue outlined status ring plus active row background |
| Selecting session | Destination row receives the active treatment immediately while transcript/workspace resolution continues |
| Session in progress | Orange breathing dot; static under reduced motion |
| Session completed | Green check mark from the latest unread task notification when the row is not selected |
| Session failed | Red circled alert mark from the latest unread task notification when the row is not selected |
| Hover row | Project headers and all conversation rows share one full-row `--ds-bg-hover` surface, radius and transition; selected conversation fill takes precedence |
| Project session metadata | When Session time is enabled, the trailing slot shows the last-reply date at rest and replaces it with session actions on hover or keyboard focus, without a divider. Dates within seven calendar days are relative; older dates show localized month and day without a year |
| Current workspace | Project header shows the workspace dot, never a persistent selection fill; topbar follows that workspace; composer exposes no workspace identity |
| Navigation selection | Only the selected conversation on the chat page uses `--ds-bg-active`, including pinned and Recent rows (a project conversation shown in both Recent and its project marks both copies); folding its group never transfers selection to the header. No conversation or a non-chat page means no selected conversation row |
| Keyboard focus | The focused control keeps its visible outline; the project title stays transparent and independent action buttons retain their own hover feedback |
| Collapsed project | Header remains visible; unpinned child conversations are hidden; global pins remain visible |
| Archived row | Hidden by default; visible in the explicit archived view |
| No retained project | Compact Open project entry; Recent rows remain available |
| Empty group | Muted one-line empty state; group create action remains available |
| Default session title | New task/New chat (localized where applicable) until the first prompt, the user, or an installed title plugin sets one |
| First prompt title | A normalized 48-character prompt fallback appears immediately and is stored as a still-replaceable automatic title |
| Plugin-generated session title | Bundled Official Enhancements can replace that automatic title after the first completed turn. Titles are on by default; next-message suggestions, prompt enhancement, and AI memory are opt-in. The plugin settings panel preserves explicit choices. |
| Manual session title | User-defined title remains stable across refresh and renderer restart; automatic titles (local fallback or plugin) never overwrite it |
| Footer idle | Transparent 58px band; build and action controls remain visually quiet |
| Footer hover/focus | Only the targeted control receives the semantic hover/focus treatment |
| Profile menu open | Profile trigger is active; 280px menu opens 8px above the footer |

### 3.5 Interactions

- Click the project directory row (chevron, folder, label, or remaining
  disclosure hit area): activate its path when necessary, then toggle only
  that project's conversation group; retain the other project groups
- Click session: activate its bound project when necessary and switch the active
  session. A destination that still has a retained pane (warm switch) is revealed
  immediately with its own content and its own scroll position, so the first
  painted frame is already correct — no dim, no skeleton, no transcript remount.
  If that destination is still running or still holds a completed reply the
  durable page has not caught up to, the warm frame uses its latest
  renderer-owned live snapshot and later durable revalidation cannot roll the
  partial or just-finished reply back or move the newest user/assistant rows
  out of chronological order by appending a longer live history after the
  bounded durable page (D317, D324). A destination with no retained pane (cold switch) leaves
  the currently visible
  pane showing its own session until the destination commits; only a thin
  progress track marks the wait, and the composer stays non-interactive until the
  visible pane is the active session. No transcript is ever dimmed, and no stale
  transcript is relabeled with the destination session id. First activation of a
  session settles at its newest turn without flashing the transcript top; a
  revisited pane returns to the position the user left, and a pane still pinned
  re-anchors to the bottom (ADR 0137).
- Hovering a session row for 120ms or keyboard-focusing it starts one coalesced
  transcript prefetch. Selection reuses an in-flight or recent cached result,
  revalidates it in the background, and never waits for an older superseded
  session read before starting the latest read.
- On Windows/Linux, click the PI-Desktop brand to return the main pane to the
  chat home while preserving the active conversation and workspace; macOS
  intentionally omits this brand control from the sidebar header
- Click the footer Plugins icon immediately right of Settings to open the
  Extensions destination; while Plugins is active, click it again to go back
  one entry in the existing navigation history. If no previous entry exists,
  open chat instead. The pressed state reflects the current page and the
  localized label remains available on hover/focus.
- This shortcut reuses the existing Back action (also bound to `Cmd/Ctrl+[`),
  including its session selection and loading behavior. It does not skip
  Settings entries or track a separate return destination. Settings navigation
  is unchanged; its existing Back to app control opens chat. Both footer
  destination buttons report their active state to assistive technology.
- Reopening Plugins retains its Installed/Marketplace tab, both search inputs,
  and category filter in renderer memory. Detail/settings/permission dialogs,
  transient menus, and pending-operation UI are not retained. The page still
  unmounts normally, releasing listeners, and an operation already in flight
  still completes and reports through the normal toast channel; this is not a
  hidden live workbench or durable preference across application restart.
- Plugin detail, settings, permission-review, template, and install-progress
  surfaces are viewport-wide overlays. Their backdrops and surfaces mount on
  `#pi-desktop-overlays`, outside the route scroll container and sidebar
  stacking contexts, so an expanded sidebar cannot cover the surface or its
  close/cancel controls.
- The footer action group stays on the left and the build/version chip stays
  right-aligned; clicking the chip checks for updates or opens the available
  release in Settings
- Click Collapse sidebar at the right of the header row to collapse the sidebar.
  Global search opens from the conversation topbar, shortcuts, and application
  menu; the expanded sidebar header does not host a search control
- Drag the expanded sidebar's right edge to adjust its width. The main pane
  reflows continuously, the press position remains anchored, and the final
  width is saved on release. Focus the edge handle and use ArrowLeft/Right,
  Home, or End for keyboard resizing; Escape cancels an active pointer resize.
  During a drag, the frame and separator preview the width without updating
  the entire shell on every move. Only a maximized panel or one lending space
  to the sidebar needs live shared geometry. Cancelling restores both columns
  to their press-time widths, including borrowed space.
  Double-click the handle to restore the default 275px width, clamped by the
  live three-column budget so the reset never breaches the MainChat floor.
- Click the viewport-fixed work-panel toggle to reveal or hide the panel
  without deleting tabs; the work-panel header keeps its tab strip and fixed `+`
  menu, while each tab owns resource closing
- Click the `Projects` heading folder-plus action: open the Create project
  dialog. The dialog accepts an optional project name and one or more local
  folders, lists every selected folder with a remove action, and marks the
  first folder as Primary. The name field seeds from the picked source until
  the user types their own name: the first selected folder names a local pick
  and the repository name names a git checkout. Create falls back to the same
  derived name, so an empty name field never blocks creation. Creation makes
  one logical project group: the primary folder is activated and names the
  group, while every other selected folder is retained as a group root and is
  shown in Project archive details, not as an open project tab. Group chats,
  instructions, and memory use the same group identity. If a local selection
  contains exactly one root already used as a durable group's primary, Create
  reopens that group even if it was closed from the sidebar. A multi-folder
  selection can share additional roots. The host rejects a conflicting primary.
  The source selector offers This computer and Git repository. The git source
  swaps the folder list for a repository URL field and a clone destination row,
  then clones into the chosen folder before creating the project. The dialog follows
  the shell's neutral gray surfaces, with a 480px maximum width,
  `--radius-lg-plus` (18px) corners, and the shared `--ds-shadow-dialog`
  elevation. Its compact type hierarchy uses `--text-lg` for the title,
  `--text-base` for the name field, and `--text-sm-plus` or smaller for labels
  and metadata. The header and action row use the shared 18px dialog gutter,
  while distinct sections use a 16px gap and shared button/input metrics. One
  Create project title leads into an explicitly labeled filled name field and
  the workspace list with a softly filled Add folder action; the field does not
  repeat its label as placeholder text and uses the shared field well plus the
  accent-tinted focus ring, not an outline stroke. Edit project reuses the same
  surface, loads the host-owned group, allows the name and folders to be
  adjusted, and keeps the Primary folder first and non-removable. Every other
  folder row offers Set as Primary. Saving a valid promotion stores the selected
  folder first. If another project already uses it as primary, saving reports
  that project's name. A folder may be added as a secondary root even when it
  serves as another project's primary. A folder that is still its own standalone
  project with chats, memory, or scheduled work keeps them: its row is labeled as
  that project's primary folder, saving it as an additional folder and promoting
  it to this project's primary folder are both refused with a message naming it,
  while an empty folder saves normally. The same refusal covers a folder another
  project already uses as an additional folder: it has no primary owner of its
  own, so it must be promoted there first, and a folder several projects use that
  way refuses a third project the same way.
  Edit rows show other projects that
  register the folder. Before saving a new local secondary folder, the create
  and edit dialogs explain that project sessions can read and write there under
  their normal permission mode without a separate external-folder prompt.
  Reopening the editor shows the saved folder memberships. Detaching a root
  preserves its existing chats. When a single-root project's folder was moved
  externally and the old folder no longer exists, adding its replacement,
  promoting it, and removing the stale row in one save relocates the existing
  project instead of creating a replacement with orphaned chats. Saving the
  replacement next to the stale row first and removing the stale row in a
  later save relocates the same way. If the old folder still exists, the save
  is an ordinary swap and the old project keeps its chats; when the old folder
  owns no chats, the edited project follows the promoted primary in the sidebar,
  recent list, and active workspace instead of leaving a duplicate project
  behind (#3257). A non-empty
  independent project at the replacement path rejects the one-save repair
  unchanged and leaves the two-step repair on the ordinary detach. A remote
  project keeps its host-owned binding and shows no promotion action.
  Background session or run-status updates
  must preserve unsaved name, folder, and primary edits in the open editor.
  Git repository as equal filled tiles without strokes (D297); the active source
  uses a deeper tile, not a selected border. A repository URL reuses the clone
  rules of ADR 0247 and its checkout becomes the primary root of the same group.
  Repeated clicks on Add folder or the clone destination while a native folder
  picker is open are ignored; only one project folder picker can be active.
  The dialog does not add explanatory copy for durable memory or multi-selection.
  The surface has no outer stroke, section rules, footer divider, source-option
  stroke, field stroke, or dashed picker border. The action row stays fixed
  while the content scrolls; narrow
  windows retain a single column and reachable actions. Light and dark themes
  preserve readable filled surfaces and visible keyboard focus, and transitions
  respect reduced motion.
- Right-click the `Projects` heading or empty project-list chrome: open a
  single-item create menu that runs the same Create project dialog action
- Click project `+`: activate that project, then select its most recent empty
  session or create a durable empty session bound to its exact path
- Click the `Sessions` heading message-plus action: clear the workspace, then
  select the most recent empty temporary session or create a durable empty one
- Sessions and Projects heading actions reveal together when their toolbar is
  hovered or keyboard-focused; the controls remain keyboard-reachable while
  visually hidden at rest
- Right-click the `Sessions` heading or empty standalone-list chrome: open a
  single-item create menu that applies the same temporary-group reuse rule
- Project overflow: open folder, rename, pin/unpin, archive/restore, close
  retained tab. Project activation remains on the directory row rather than
  in its overflow menu. Rename edits the local display name only; open folder
  reveals the project directory in the system file manager for the selected
  project row.
- Conversation overflow: pin/unpin, archive/restore, Create branch, Copy
  conversation link, delete. Create branch is disabled while that conversation
  is running; success activates the independent child session and focuses the
  composer. Copy conversation link is offered to every reader (§20B). When
  developer mode is on, the menu also offers Copy conversation ID (clipboard)
  and Open session path (the session scratch directory in the system file
  manager).
- Pinned conversations appear once in a global section above Sessions and
  Projects, independent of project session dates, project collapse, retained
  tabs, and each project's ten-row history limit. Each pin shows its project
  display name (full path on hover), or Temporary space for a path-less conversation.
  The section is omitted when empty and scrolls within `min(233px, 30vh)` when
  needed. Its rows reuse normal selection, status, hover, and overflow actions.
- Pinning moves the existing row into that section; unpinning returns it to
  normal project or temporary history, subject to existing folding and closed
  tab visibility. Keyboard focus follows the relocated row's overflow control,
  or returns to the Sessions sort control if the row becomes hidden. Archived
  conversations and pins in archived projects stay hidden until Show archived
  is enabled. Closing a project does not remove its global pins.
- The `Sessions` toolbar places the sort button before the message-plus New Chat
  control. The sort menu and every other body-level sidebar menu remain
  content-sized and open 4px to the right of their trigger or pointer. Their
  left edge never flips to the trigger's left side; the surface has a viewport
  width cap for narrow windows. The sort choices remain Recently updated,
  Created date, Oldest first, and Name; the chosen session sort orders global
  pins internally without date headers. Pinned projects still precede unpinned
  projects within the project sort.
  Project rows have no reorder grip. Pressing the project title and moving
  8px starts a pointer reorder and selects the persisted `manual` project order without changing the session sort.
- When a session hover card is revealed for the active project, the renderer
  re-reads the host workspace metadata before displaying the card so an
  externally changed Git branch is current. This refresh does not activate a
  project or change the selected conversation; if the read is unavailable, the
  last cached branch remains usable.
- Collaboration creator and created-session links in the hover card show a
  localized running indicator only while the referenced session has an active
  runtime; non-running related sessions remain title-only.
- Project groups use compact vertical spacing so adjacent directories and
  conversation rows read as one dense navigation list rather than detached
  cards. Directory `+` and overflow actions remain hidden until hover or
  keyboard focus, without changing the directory label's position.
- Sidebar toggle: expanded-header icon + keyboard shortcut; the
  collapsed main titlebar retains an Expand sidebar icon; the work-panel
  toggle stays viewport-fixed in the window's top-right corner on every
  non-Settings route
- Click the local profile trigger: open or close the identity menu containing
  Settings, Logs, and Theme

### 3.6 Accessibility

- Projects and Sessions headings have localized names; each disclosure and
  create action has a scope-specific accessible name
- Under `lang=zh-CN`, section labels keep normal tracking and skip
  `text-transform: uppercase` so two-glyph labels are not letter-spaced apart
- Session groups use semantic `section` containers
- Active session: `aria-current="true"`
- Every visible session indicator has a localized accessible name and tooltip;
  color is reinforced by ring, dot, check, or alert geometry
- Project directory rows expose `aria-expanded` and `aria-controls`; menu
  check/radio items expose `aria-checked`
- Hover-hidden section and project actions remain in the tab order and reveal
  through `:focus-within`; keyboard focus never depends on pointer hover
- Each project title exposes `aria-grabbed` during a reorder drag and
  ArrowUp/ArrowDown keyboard reordering; there is no separate grip control
- Collapsed state: each icon has `aria-label` with session title
- Keyboard: arrow keys navigate session list
- Footer Settings, Plugins, and notification controls expose localized
  accessible names and visible focus treatment
- The profile trigger exposes `aria-haspopup="menu"` and its expanded state;
  the menu has a stable accessible relationship to the trigger
- The notification trigger has a localized accessible name containing the
  unread count, exposes `aria-expanded`/`aria-controls`, and never relies on
  the badge color alone
- Profile and notification popovers portal to `document.body` with fixed
  positioning so the main chat pane cannot paint over them; the Settings font
  picker menu uses the same body-level floating layer and clamps to the
  viewport. The work-panel `+` action is not a floating layer: it creates a
  New launcher tab in the panel body;
  the font list is windowed (fixed row heights with absolute positioning,
  overscan buffer, and an exact-offset scroll-into-view, mirroring the
  virtual-scroller pattern DBX uses for its data grid) so only the visible
  slice of a long system list is ever in the DOM, and the menu reposition
  handler ignores scrolls inside the list, keeping the picker responsive when
  opened and scrolled


### 3.7 Brand and icon contract

- The visible shell name is `PI-Desktop`; Codex is not used as the renderer
  identity.
- A control with no label states `.icon-btn-square`, which pins both axes to
  `--ds-control-size` (28px). `.icon-btn` on its own takes its width from its
  glyph plus 8px of side padding — right for a label-driven pill, wrong for a
  control that carries no label — which is why the sidebar collapse control, the
  conversation topbar toggle, and the composer's add/enhance/undo controls all
  render the same 28px square target as the topbar and work-panel actions
  instead of a wider-than-tall pill.
- `BrandLogo` imports the renderer-sized marks derived from the canonical
  masters through Vite: `src/assets/brand/logo-light.png` for light mode and
  `src/assets/brand/logo-dark.png` for dark mode (192x192, covering the 64 px
  splash at 3x; ADR 0125). The component subscribes to
  `document.documentElement[data-theme]` via a `MutationObserver` and swaps the
  source at runtime for the sidebar and startup splash without a reload. The
  empty-home hero uses `HomeMascotLogo` as a 100px eight-frame GIF. Light and
  dark themes each have a dedicated GIF plus still PNG. CSS follows
  `document.documentElement[data-theme]` without a reload; anything other than
  `light` uses the dark artwork. The mascot loops a processed wave with a
  short idle hold on the first frame. Playback is native to the GIF and does
  not change on pointer hover. Window blur, a hidden document or reduced
  motion selects the matching first-frame PNG. Playback resumes when the
  window is visible and focused with motion enabled.
  The expanded/collapsed sidebar remains 20px/18px and the
  startup splash 64px.
  Home and thread-docked composer prompt rows do not render a leading brand
  icon.
- Project and Temporary session creation controls render the dedicated
  message-plus session icon. Generic
  `IconPlus` remains reserved for adding non-session entities.
- Icons are decorative when a localized text label or accessible name is
  present; click, keyboard, and focus behavior remain unchanged. Every
  icon-only action must also expose that localized purpose on hover and focus:
  use the native `title` together with `aria-label`, or the existing themed
  `data-tip` pattern when a custom tooltip is required.
- The expanded sidebar brand is a localized button with a 20px logo and the
  shell name on Windows/Linux; pointer or keyboard activation navigates to the
  chat home. macOS hides this brand and right-aligns Collapse sidebar in the
  same 46px row as the native traffic lights. Fullscreen keeps the brand hidden
  while reclaiming the native-chrome padding.

### 3.8 MVP constraints

- Global search opens from the conversation topbar, keyboard shortcuts, and
  the application menu; the expanded sidebar header does not host a search
  control
- Project drag/manual reorder is renderer-local and changes presentation only;
  it never moves an on-disk directory or changes the host-selected workspace
- Project tabs do not create another host workspace or a second main pane

### 3.9 Project group contract

Each retained project is one labeled `section` keyed by normalized full path.
The header owns project-level controls; the child list owns conversation-level
controls.

| Element | Contract |
|---|---|
| Group root | localized project name; hover and keyboard focus expose the full path in a portaled tooltip plus an accessible description without changing row geometry |
| Directory disclosure | single full-row target with `aria-expanded` / `aria-controls`; may activate an inactive project before toggling, but never archives |
| Project pin | presentation priority only; no host row deletion/move |
| Project reorder | press-and-move on the title (8px), or ArrowUp/ArrowDown on that title, writes contiguous normalized-path order to sidebar preferences; accent insertion line; no visible grip |
| Project archive | omitted from default view; restorable from archived view |
| Project delete | the row-menu danger action always opens a confirmation dialog naming the project and session count; X, Cancel, Escape, and backdrop dismiss without changes; explicit confirmation asks the host first and stops the listed running sessions only when the refusal reports running work, then asks once more before removing the durable project row, owned sessions/transcripts, and project memory; the folder is never deleted; deleting a root of a stored multi-folder project group is refused until the root is detached through Edit project. Chats on a detached root remain available as a standalone project. A path the host no longer knows is still removed from the list. |
| Session delete in progress | After confirmation, each sidebar instance of the session displays a localized deleting label and disables its actions menu until the request settles. The same session cannot be submitted twice from the sidebar. |
| Project memory | row-menu editor reads and saves a compact list of titled or untitled memory cards for the exact project path; cards can be added, edited, and removed, the context is available in later chats, and it is never a higher-priority instruction |
| Session list | exact-path matches only; no basename grouping; the latest ten unpinned sessions appear initially without time-group headings, and Load more reveals the remaining history; when Session time is enabled, each project row shows the title and a localized last-reply age through seven calendar days or a month/day date afterward; hovering or focusing the row replaces that date with session actions in the same slot; collapsing the project clears the expanded-list state so the next expansion returns to the initial ten |
| Active group | exactly one group reflects the selected host workspace |
| Task state | In-progress, selected, completed, and failed indicators update by session without replacing the visible transcript; precedence is in-progress, selected, then terminal outcome |

### 3.10 Local profile footer contract

The expanded sidebar ends with a WorkBuddy-inspired local identity cluster.
It borrows the compact avatar-and-actions grammar without implying a cloud
account, subscription, or collaboration backend.

| Element | Contract |
|---|---|
| Footer band | `58px` high, transparent, no top separator; remains outside the scrollable project/session region |
| Profile trigger | `44px` high, flexible width, rounded hover target; opens the profile menu |
| User glyph | `30px` circular local-user glyph; decorative when the text label names the control |
| Identity copy | Primary `Custom`; secondary `Local profile` or localized `本地配置`; two lines truncate independently |
| Chevron | Trailing disclosure indicator; reflects the menu's open state without motion when reduced motion is requested |
| Profile menu | `280px` wide, bottom anchored `8px` above the footer; opaque elevated surface |
| Identity header | Repeats the glyph and two-line local identity; non-interactive |
| Menu actions | Divider, then Settings, Logs, and Theme in that order; Theme retains its current-value metadata |

---

## 4. MainChat

### 4.1 Purpose

Primary chat area containing ChatTranscript and Composer. Scrollable, focused
reading surface of the workstation.

### 4.2 Anatomy

```text
+--------------------------------------+
| ChatTranscript (scrollable, flex-1)  |
|   MessageBubble (user/assistant)     |
|   ToolCallCard                       |
|   TurnOutcomeCard (one Continue)     |
|   ReviewChangeCard · M App.tsx +8 −2 |
|   PermissionCard                     |
|   ...                                |
+--------------------------------------+
| Composer (docked in thread view;     |
| bottom-reserved on empty home, D204) |
+--------------------------------------+
```

#### Session context

The New / Search group in the conversation header has one **Session context**
entry for the visible eligible local message pane (also toggleable via the
configurable `toggleSessionContext` keyboard shortcut, default `Mod+Alt+B`).
There is no open-on-entry setting. Load bounded change and plugin snapshots
while closed, deferring the Git branch probe until the card is opened, and hide
the entry when there are no displayable groups; a branch alone is not content.
Historical content and native subagents make the entry available without
opening it. A new file snapshot or an explicitly refreshed plugin group with a
new row can open once per visit, without moving focus. If the window is
unfocused, an actively typed editor or non-empty composer draft is focused, a
modal is open, or the Work panel already shows Review or narrows the main pane
below 860px, indicate new content on the entry instead. Idle post-submit focus
in an empty composer does not suppress automatic reveal. Never replay a
suppressed reveal. A manual collapse blocks more automatic reveals for that
visit. Clearing all groups folds the surface. Keep manual retry on read
failures. Unchanged reopens reuse the latest snapshot, and bounded per-session
SWR display caching avoids blank flashes on session re-entry while keeping
plugin action grants disabled (`grantsCurrent: false`) until a fresh host read
confirms them; never dispatch a superseded plugin grant or reuse another
owner's data. The overlay sits 12px below the navigation (shifting clear of an
active `UpdateBanner`), 280–410px wide automatically using the true half-gutter
subject to available space, and supports leading-edge drag/keyboard resizing
(260–520px, persisted globally per card and double-click resettable to auto).
It does not move the transcript, composer or resize handles, and stays below
the docked composer. Only the toolbar toggle, shortcut, card Collapse chevron,
or opening a Work panel view when the main pane is narrower than 860px
dismisses it. Outside clicks, Escape, focus changes, and opening a detail or
wide Work panel view do not. Closing a detail dialog returns to its originating
control. Switching sessions or leaving chat discards the old owner's active
session surface, while transient Work panel maximize/restore preserves an
explicitly opened card.

The overlay is an opaque plate without backdrop blur, because it stays open
over a streaming, scrolling transcript, with symmetric GPU-composited entrance
and exit transitions (instant under `prefers-reduced-motion`). Rows the card
does not read (replies, prompts, unrelated tools, running `Write`/`Edit`/`Bash`
stream chunks, a delegate reply's streamed text) neither re-render the entry
nor re-read its sources; `Write`/`Edit` settlement re-reads changes, while
`Bash` settlement refreshes Git and plugin context without rescanning Review.

The header labels the session checkout's branch without a click action. The
host does not list commits; a compatible File Manager may contribute a history
preview for primary checkouts (suppressed for isolated worktrees and mid-flight
cross-project transitions so the header branch and commit list never disagree).
Its **All** opens Source Control → History, and a row opens the corresponding
commit in that view with an explicit open-request receipt. The session changes
group still opens native Review directly, and each file opens its recorded
snapshots.

Subagents are a live list of deduplicated delegations in the loaded transcript,
not lifecycle polls, the agent catalog or sibling sessions. The list grows to
five and a half rows, then scrolls in place, without an All action. A running
avatar has a rotating ring (static with reduced motion); terminal avatars
distinguish outcomes. Each row shows the model and the latest Task result's
effective thinking level. Long model names truncate before the level, and the
tooltip retains both. As in the delegate transcript, `off`, `omit` and unknown
or missing levels have no suffix. Elapsed time, cumulative tokens and average
output tokens per elapsed second cover the whole resumed chain when recorded;
missing measurements are not estimated. Each row opens that delegate's
transcript in the Work panel.

Session Orchestrator's collaboration group shows all returned sessions in place,
running first and in provider order within each status tier. It shows a count
instead of All. The list grows to five and a half rows before scrolling, with
session-branch icons, titles, relationship labels and status badges in place of
delegate avatars and runtime metrics. Selecting a row opens the linked session.

Nonempty groups are independently collapsible. Other groups preview three rows
by default (or the plugin's declared count). More / All is independent of
disclosure and stays available when collapsed. For plugin groups, **All** runs
the declared `onAction` directly; without an action, overflow opens a bounded
host list showing source, count, rows and available details and statuses. A
failed source does not remove its peers.

### 4.3 Layout

- Background: bg-primary
- Max content width: 760px default, user-resizable (D439); assistant rows follow the band. User plates stay `min(82%, 600px)`.
- Each process, activity group, delegation card, and single tool row spans the
  conversation band. Its activity header is a full-width row with an
  ellipsizing label and trailing caret, never a content-sized chip, so it
  follows the dragged width instead of its own text. Content inside a
  delegation node and its dock process is width-aware and wraps long task,
  path, command, and answer text.
- The transcript keeps one stable scrollbar gutter on the trailing edge. It
  never reserves a matching left gutter, so the minimap and first message do
  not leave a decorative blank strip beside the session.
- A failed TurnOutcomeCard without a structured assistant error exposes one
  primary **Continue** action and no regenerate action. It appends the current
  locale's continuation prompt to the same session and starts a new turn,
  preserving the failed turn and completed work in the transcript. When the
  failed turn already has a structured assistant error, that inline error card
  owns the summary, details, and **Continue** action; the TurnOutcomeCard is not
  rendered, so the same failure is not presented twice. Continue remains
  available after a terminal parent error (including HTTP 429) even if leftover
  subagents were still running; those delegates are aborted and must not leave
  the session `AGENT_BUSY` (D352).
- Scroll behavior: auto-scroll to bottom on new message while pinned; the first
  upward manual movement pauses auto-scroll without a snap-back; send / retry /
  regenerate re-pins and positions the latest content during the layout phase,
  before the next painted frame, then keeps following streamed content
- Follow release is gesture-gated: only scroll events preceded by a user
  scroll input (wheel / trackpad / touch / scrollbar / keyboard) release
  follow. Layout clamps that fire after a follow `scrollTo` — the composer
  collapses when the draft clears, indicator rows mount or unmount — are
  re-baselined and never cancel follow, so a pinned send stays at the latest
  turn even when the bottom reserve changes mid-turn
- Transcript and delegated scrollers cancel browser-owned smooth navigation
  only for input they own. Button Space activation, select keys and input
  consumed by a nested scroller do not request ancestor cancellation. Normal
  turn-completion prompt navigation retains its smooth motion when follow is
  released after starting it (interaction patterns §2.2).
- The tail runtime status owns one reserved lane. The transcript reserves the
  height of a single `Working…` / planning / run-activity row for the whole
  running turn, so the status appearing between two tool rows, or clearing when
  the model answers, cannot change the content height and move the rows the user
  is already reading. The lane stays reserved, empty, and invisible while a
  concrete row, a permission card, or the answer owns the tail; after the
  status clears the slot is still reserved, and an idle transcript renders no
  lane at all so its layout is unchanged
- Destination entry uses one short opacity/translate transition. Streaming
  updates occur inside the mounted surface and never replay this transition.
- A pane bounds its own first commit to the newest entries and mounts the
  remaining history on the next frame. Because the first commit belongs to one
  pane, it happens when that session is first opened, not on every switch back to
  it. Both commits must present the transcript at the same position, and the
  expansion re-anchors the bottom during its own layout phase; correcting a
  guessed height after paint is visible as the transcript jumping, so it is not
  permitted. A user who scrolls up during the bounded frame keeps that position,
  and the pane keeps it across later switches. When the first commit is bounded,
  an opaque skeleton veil covers the scroller from that same commit until the
  scroller geometry has held still for consecutive frames (600ms cap), then
  fades out; the composer stays visible and usable above it (D287).
- The transcript's bottom reserve is **height-aware**, not a fixed gap. The
  docked composer measures its real rendered height (it grows with multi-line
  drafts) and publishes it as the `--composer-dock-height` custom property on
  `:root`; `.thread-content` reserves `calc(var(--composer-dock-height) + 16px)`
  so the last message sits ~16px above the box and is never overlapped even as
  the draft grows. `.jump-latest-btn` and `.minimap-rail` anchor to the same
  variable so they stay just above the composer.

### Turn process and thinking display

One unified turn-process presentation projects each loaded assistant turn into a
single collapsible process disclosure plus its trailing answer. Reasoning, tools,
hosted searches and intermediate assistant text keep their transcript order inside
that disclosure. The trailing answer streams outside the process; later activity
can reclassify provisional answer text into the process without changing the
stored message. Assistant errors and stopped trailing partial answers also stay
outside it. User/system messages and compaction boundaries are unchanged.

An explicitly signed Responses `commentary` text is progress from its first
identified chunk. The answer and its Copy action exclude it; unmarked text
keeps its normal behavior. Reopened rows use matching provider replay lengths
and signatures, never a guess based on wording.

The disclosure owns every row the turn produced before its answer: ordinary
activity groups and `Bash` run rows alike. A turn therefore renders exactly one
top-level process disclosure, including a Bash-only turn; no run row is a sibling
of it, and a long turn collapses in one gesture. The answer, assistant errors,
stopped trailing partial text and pending action cards remain outside, reachable
without expanding the process. An untouched process closes on completion, leaving
the final answer; with no final text, the process header and those surfaces
remain. Liveness follows the turn's rows, not the transcript's tail position:
while the session runs, a turn whose rows are still streaming stays open and
reads as running even when a steering message or a system row renders after
it — both stay inside the run. An ordinary user message ends the run's
boundary, so a turn left streaming by an earlier crash keeps reading as an
unknown outcome.

Within the process, the `Transcript display` mode decides the grouping.
`fully-folded` (the default; absent or unknown values use it) forms ordinary
activity groups from contiguous tool/search/thinking segments between ordinary
assistant progress paragraphs, and keeps `Bash`/run aliases inside the group
around them. With **Topology**, a `Task` delegation keeps its own topology and
is not duplicated inside an ordinary group. With **Single rows**, each `Task`
becomes a compact card in the process. `command-first` keeps those groups but lifts every
`Bash`/run alias into a standalone row beside them: adjacent calls stay separate,
a row's detail stays closed until the user opens it, and a normal assistant
progress message or a command ends the current group. In both layouts, a group
header appears only when at least two items are visible under the current
thinking preference; a singleton uses its item disclosure directly, and hidden
thinking never creates an empty wrapper. Both modes render exactly one
top-level process disclosure and change neither what a tool received nor what is
stored.

An untouched group folds when it is no longer current and has no live work,
even while its turn continues. The current group and groups with running tools,
searches or delegations stay open by default. `Auto-fold finished thinking`
(`autoCollapseThinking`, on by default) keeps only streaming reasoning expanded.
It is nested under `Show thinking`; hiding it preserves its stored value. A group does not inherit
open state from its reasoning: folding a group hides expanded reasoning inside
it. Explicit user choices remain authoritative, and focus or text selection
in the group temporarily defers automatic folding. The group header
states what the group did: the actions it contains, joined with the locale's own
list wording and capped at three with "and more", followed by the call count as
its own non-truncating token (`搜索并读取文件 · 12 次操作`). Reasoning is named in
that sequence but never counted as an operation, and a reasoning-only group
counts steps instead. Failures are not repeated here: the tool row that failed
already reports them.

The turn disclosure header states the turn's outcome and carries only its bounded
metadata: status, recorded duration and direct tool/search count. It never echoes
the item it is working on, because a shell command or search query can be
arbitrarily long. It reads `Failed`, `Stopped`, `Running`, or `Finished`, with
failure outranking stop, stop outranking completion, and a live turn reporting
running. While running, stages a reader can sit in front of (compaction, recovery)
name themselves; a live reasoning step reads `Thinking`, and momentary stages read
as plain running. Elapsed time is omitted when the transcript recorded no timing
rather than shown as zero. Issue counts are not repeated at this level: a failed
turn is already named by its status. The header is a full-width row separated by
a 1px hairline; status, duration, tool count and the disclosure caret form one
left-aligned run, so the caret trails the metadata. Hovering strengthens the text
colour only and never paints a background. The disclosure and its group headers
share one left edge; a nested activity group keeps the released v0.20.1 hierarchy
below that header, indenting its child rows by 12px and keeping the group's
collapse rail in that gutter. The rail stays invisible at rest, shows a 2px bar on
hover or focus, and collapses the group when clicked. The outer turn fold adds no
extra hierarchy.

Except for `Auto-fold finished thinking`, no item payload opens itself: a tool,
hosted-search or plan call stays a header row until the user opens its
disclosure, including a Bash row, whose detail stays closed until the user opens
it. Groups stay open while their turn runs and fold once it settles, so a
settled process reads as a list of headings that each state composition and
count.
With `Show thinking` on, streaming Thinking rows start expanded and finished rows
follow `Auto-fold finished thinking` in every display mode. Each header shows a
single-line excerpt, and an expanded row also shows the full reasoning markdown.
The excerpt is a live status, not a summary: it claims the row's free width, so a
wide message column reads more of the newest reasoning than a narrow one instead
of stopping at a fixed character budget. A delta opens a 100 ms merge window, and
the newest reasoning in that window is the one shown; the text is then trimmed to
the width the row actually has, and a dropped start is marked with an ellipsis, so
resizing the column refits it. The excerpt rises once when it appears and stays
still between commits. When reasoning settles the header keeps the newest
reasoning without motion. While the reasoning streams, the `Thinking` label
carries a whole-word opacity pulse: the live cue does not depend on the
excerpt changing, and it stops when the reasoning settles or the row opens.
Opening the row hands the text to the body: the excerpt keeps its slot but is not
painted, so nothing repeats and the caret does not move.

With `Show thinking` off, the current reasoning row is a compact status with the
live excerpt and no disclosure control. Other reasoning rows stay mounted and
hidden while their process or activity group is open; a folded process or
activity group mounts no child rows. Tool rows remain available under their
normal disclosures. A process or activity group with no visible rows takes no
space. Turning the preference back on restores the hidden reasoning and its
disclosure choices.

Group, run row and item are independent controls. Closing an ancestor keeps
descendant choices and reopening restores them; closing the turn's disclosure hides
every row under it, and reopening restores the groups the user had opened. A
folded turn process, activity group or tool activity group keeps its header and
an empty body container but mounts no child rows; rows mount again while the
disclosure is open, the turn is live, or a search reveal opens it. A Write/Edit
row's diff choice is keyed by message and snapshot, so it survives that unmount
like any other descendant choice; the Review tab keeps its own. Opening
a parent never expands all children. An explicit choice belongs to its own level
alone and never pins an ancestor; reading protection is transient instead: while
focus or a selection is inside a level, an automatic close is deferred for that
level and its ancestors, and leaving the content hands control straight back to
the automatic default. Choices use stable turn/group/item identities and
remain while the retained session pane lives, including preference changes and row
remounts; pane eviction, deletion or renderer restart reapplies defaults rather
than persisting disclosure state to messages or settings.

Search/navigation reveals the turn process and the activity group that own the
named message, including levels the user had closed, and applies each reveal
request once. The levels open in the same commit as the request, so the search
finds its row already mounted. Item-level targeting is not
part of this change. Reasoning hidden by the preference stays hidden until the user
turns `Show thinking` on. Permission, question, plan/goal approval and other
pending action cards remain reachable outside a hidden process. See
[ADR turn-process-and-thinking-display](../../adr/turn-process-and-thinking-display.md).

### 4.4 States

| State | Behavior |
|---|---|
| Empty | Restrained hero + optional onboarding checklist in a scrollable content region, with a bottom-reserved home composer and no starter-card or contextual quick-action layer (D111/D204/D206). An open project underlines the project name, including before its first session exists; the control opens a searchable switcher of the sidebar's open projects, with clone-git-project and open-project actions. |
| Streaming | Auto-scroll follows while pinned; new tokens append |
| Active progress | Immediately after send, before the first assistant or tool event, a compact localized `Working…` status with elapsed time appears inline. Its model and subagent elapsed labels use the carried-unit format in §9.1. When the runtime names a quiet interval, that same row identifies starting, waiting for the model, preparing the next request, compacting context, recovering an empty response, retrying, or waiting for delegated work (with each running subagent's latest coarse action). It remains visible through thinking, tool execution, completed-tool gaps, and partial answers until the turn ends. Runtime phases take precedence over the Planning/Goal or Working fallback. Pending permissions, questions, and plan/goal approvals suppress the row; history reading never shows live status; no large generic progress card is rendered. The row lives in the reserved tail lane, so it appears and clears mid-turn without changing the transcript's content height. A retrying row remains compact at rest; hovering or focusing it reveals an error-styled tooltip with the localized error summary, stable code/HTTP status, and bounded provider message. The tooltip mixes the error tint over `--ds-bg-elevated-opaque` so transcript text does not show through. |
| Turn outcome | After a failed turn, a session-scoped recovery card summarizes the interruption and tool evidence. Completed turns use the existing transcript and message-scoped review rows without an extra success card; a completed turn that wrote workspace files also shows the per-turn changed-files summary below (D674). Failed turns can continue through one localized prompt without losing the transcript. |
| Session switch | A first-opened session paints at its latest record; a revisited pane paints at its own retained position. Bounded first commit and full-history expansion show the same position: no post-paint height correction may shift the visible rows, in either direction |
| Turn start (send / retry / regenerate) | Re-pins and positions the latest content before paint, even if the user had scrolled up; the later persisted user-message event does not flash the transcript at its top, and the composer collapse / indicator layout clamps during the send never release follow mode |
| Idle (after stream) | Auto-scroll unlocked; user can scroll freely. A completed turn the user was following ends with its prompt at the top of the viewport and jump-to-latest shown, unless the prompt was already in view (D676) |
| Message-scoped review snapshot | Each successful workspace Write/Edit renders as one tool-level review row (`ReviewChangeCard`) carrying that message's added/modified/deleted status and explicit addition/deletion totals. The row itself is the file header — Git-style status letter (`A`/`M`/`D`), path, addition/deletion counts, disclosure caret — with no separate generic tool row above it, so the file header appears exactly once. It keeps the tool-row rhythm with no card border, status rail, icon plate, or status pill; hover fill is the only row chrome, and a rolled-back change is struck through. Its hunks sit in the diff body directly beneath that header behind the row's expandable disclosure: every review row (inline and in the Review tab) is collapsed by default, and the user expands it on demand. The diff body's action row keeps hash-guarded rollback and adds Copy for the hunks. The card remains after a Git commit, never becomes a bottom/global entry, and does not leak into another session's transcript. |
| Per-turn changed files | A completed reply (same mount condition as the reply plugin slots, so never while streaming and never after a failed turn) whose turn recorded at least one workspace review change shows one read-only `TurnChangesCard` below its answer and above `entryExtra` blocks (D674). It is built only from that turn's message-owned review records: one row per path in first-touched order, counts summed across edits, status `D` when the turn ends by deleting the file, else `A` if any edit created it, else `M`; a file whose every edit was rolled back stays listed, struck through, with the state in its accessible name. The card starts collapsed: its full-width header remains visible with a disclosure chevron, `Changes this turn`, the file count, and the summed `+`/`−`. Clicking the header or activating it with Enter/Space toggles the file list and its Review link without opening Review; `aria-expanded` and `aria-controls` expose the state, and hidden details are not keyboard-focusable. Each turn retains its own explicit choice through the existing session-scoped transcript disclosure mechanism and uses the shared scroll anchor. When expanded, up to four files use relaxed 25px rows; more switch to dense 21px rows and add the directory count; rows past 12 fold into `+N more` plus a link that opens Review. The card is one `--ds-tile` surface with no border or rules. Clicking a row opens the originating session's Review tab, scrolls to that file's first recorded change, and expands its changes there — the card has no diff body or rollback of its own. A turn without workspace writes renders nothing. |

Focusing a file from the per-turn summary scrolls within the Review list.
The window chrome and conversation viewport stay in place.

### 4.5 Accessibility

- `role="log"` for transcript container
- `aria-live="polite"` on transcript for new message announcements
- Scroll-to-bottom button appears when user scrolls up during stream
- The review row (`ReviewChangeCard`) uses a native button with
  `aria-expanded` and `aria-controls` for its diff body; the group's left rail
  stays a separate control that collapses the surrounding activity group. Its
  localized accessible name includes the path, status, addition count, and
  deletion count — and the rolled-back state, which the row otherwise shows only
  as a strikethrough; the visible text and color are not the only status signal
  (the row carries a Git-style status letter).
- Empty-home task entry starts in the always-visible bottom composer. There is
  no starter-card or contextual quick-action layer between the hero and
  composer.
- The failed-turn recovery card is a labelled `role="status"` region with
  one explicit **Continue** action. It uses icon geometry plus text, never color
  alone. Continue sends the current locale's continuation prompt as a new user
  turn in the same session; no Regenerate action is present. Completed turns do
  not render this card.

### 4.6 MVP constraints

- No split-pane chat (single thread)
- No markdown editor preview split

---

## 5. WorkPanel

> Replaces the former ContextPanel overlay. The workspace/model/status
> summary it carried lives in the composer chips and Settings.

### 5.1 Purpose

Docked right work column for inspecting and steering the agent's workspace.
Launchable surfaces are the host-owned Review row and plugin views (ADR 0104),
including the vendored file manager `pi.file-manager` (project browsing and
editing) and bundled `pi.browser`
(work-panel browser chrome; the guest page stays host-owned, ADR 0170). File
resources are *artifact* surfaces: the host renders them, but the conversation
opens them, so they are absent from the launcher. There is no interactive
terminal surface; agent Bash output remains in the transcript.

### 5.2 Anatomy

```text
+---------------------------------------+
| [◫ App.tsx] [▤ Files]       | [+]     |  header, 46px
+---------------------------------------+
| scrollable tab strip        | fixed + |
|   x closes; middle click    | new page |
+---------------------------------------+
| Active resource body                  |
|  Review: recorded changes + diff      |
|  Browser: plugin chrome + host guest  |
|  File: viewer for a transcript file   |
|  Plugin view: the plugin's own page   |
|  no resource: empty state + tool list |
+---------------------------------------+
 ▌ active tab              • open, inactive
^ 10px transparent resize hit area on the left edge
```

The header is a horizontally scrollable `tablist`. Each open New launcher,
Review, file, or plugin view is one tab with an icon, an ellipsized label, and a
close button shown on hover, focus, or the active tab. Middle-click closes a
tab. The `+` button sits outside the scroller and remains visible when tabs
overflow. Clicking it creates and activates a unique New launcher tab. The
launcher body contains host-owned Review followed by every in-scope
`contributes.views` entry as buttons; Files and Browser are not hardcoded in
the renderer (ADR 0104). The header reserves a tokenized 44px right-side safe
lane for the viewport-fixed work-panel toggle: the 28px control, its 12px
viewport inset, and the header's own 4px control gap
(`--ds-work-panel-control-gap`). That one gap spaces the whole row — the tab
strip to the action group, `+` to maximize, and maximize to the viewport-fixed
toggle — so the three panel buttons read as one group instead of a rail behind
a divider. Because maximize sits between them, the `+` trigger still keeps a
distinct hit target with more than 24px of visual gap on every supported
platform. All three are the same control as every other chrome icon: 28px
square with a transparent seat, so the header reads as quiet icons rather than
filled squares. `+` and maximize take their geometry and hover wash from the
shared chrome-control group in `chrome.css`, not from a rule of their own, and
the viewport-fixed toggle's `aria-pressed` state changes ink and glyph only —
never a background or a raised shadow.

With no resource the body remains open and becomes a concise **New** launcher.
A File Manager tab seeded from another session of the same project is available
in the strip but does not select itself. Expanding a session with no prior
selection still shows the launcher; its first inactive tab remains reachable
by keyboard. Explicit selection is restored on later opens of that session.
An explicit New tab uses the same data-driven tool list, so selecting a row
replaces that launcher tab with the destination or activates the existing
singleton without duplicating it:

```text
+---------------------------------------+
|         [ ± Review         › ]        |
|         [ ◉ Browser        › ]        |  centered card list
|         [ ▤ File Manager   › ]        |
+---------------------------------------+
```

The body centers a single vertical stack of monochrome card buttons on both
axes, without repeating the New tab title. Cards are 46px high, 8px apart,
and fixed at the regular panel minimum minus two 10px insets (224px). Below
the regular minimum they shrink to preserve the insets. Each has an 18px
leading icon (file diff, globe, open folder, or the contributed icon / initial),
a single-line label and a decorative trailing chevron. Below 210px panel width
the chevron yields to the label. The group retains its accessible name.

When the stack outgrows the body, the list starts at the first card and scrolls
independently without shrinking hit targets (#2026). Symmetric stable gutters
keep the cards centered. A quiet, theme-aware thumb appears only on overflow,
even before hover. Long labels ellipsize without horizontal scrolling, and
wheel input at either end does not chain into the surrounding shell.

The Work panel's read-only file viewer wraps source text to the available
width, including long tokens without spaces. Original line breaks,
indentation, and line-link targets are preserved.

### 5.2.1 Light-theme surface

- Panel body uses quiet inset paper (`#fafafa`); the 46px header band and tool
  chrome (review toolbar, browser chrome, file viewer header) stay white
- The 46px header is a clipped tab strip plus a tight `+` trigger. Tabs keep a
  stable `92px–180px` width and a visible gap, so labels do not shrink into
  each other; only the strip scrolls when there are more tabs than the panel
  can show. The trigger is outside it and never scrolls away. A New launcher
  tab carries the concise **New** title and the same data-driven tool rows as
  the former entry point. Shortcut labels are rendered only for real bindings.
- Tab close uses a hover/focus/active `×` affordance and middle-click. The
  active tab uses the normal active fill, while overflow is handled by the
  strip rather than by a second resource list. Launcher rows use the same
  fast hover/focus feedback as other panel rows.
- Active tabs, file-tree rows, and diff headers ease hover fills with
  `--motion-duration-fast` / `--motion-ease-out`. The resize handle matches the
  sidebar: a 32px centered 2px grip that appears on direct hover/focus, with
  the solid accent reserved for keyboard focus and an in-progress drag
- Browser URL and empty-tool chrome share the light inset field treatment used
  by Settings controls (D148)
- Empty states inside individual tools, unlike the New launcher, use the
  proportions the rest of the app already uses (`.ext-empty`,
  `.projects-empty`): a 38px round tiled icon, a title at
  `--text-base-plus` / `--font-weight-medium-plus`, and muted `--text-md` copy.
  Copy wraps at 34ch rather than 48ch because the panel can be 244px wide. No
  hero art, cards, or marketing framing (design-system §14, D206)

### 5.2.2 File manager plugin surface

The vendored `pi.file-manager` view browses, opens, and edits the project
entirely inside the plugin's isolated page:

- The tree loads one directory at a time, keeps directories above files,
  preserves expanded folders, and shows per-file-type icons and file sizes
  without walking the whole workspace up front. Search (`fs.glob`-equivalent
  filename matching) lists hits without expanding the tree, and refresh
  disables itself while it reloads the root and the expanded folders.
  A complete local search may reuse watched filename metadata for up to
  30 seconds; unavailable or invalidated indexes fall back to scanning.
  File contents are not indexed. Directory rows can appear before Git badges.
- Filtering keeps matching descendants and their ancestors in the expanded
  tree. Local files support range selection, opening together and copying
  paths. Create and F2 rename use inline fields; Escape cancels. Quick Open
  (Ctrl/Cmd+P when delivered to the panel) is a short list, not a replacement
  for paged project search. Tabs support reordering, back/forward navigation
  and reopening a closed file from disk. Single-click preview is opt-in;
  editing pins the draft. Folder and toolbar motion respects reduced motion.
- Long session artifact views render only the visible window and nearby rows.
  Switching layouts keeps the selected snapshot and returning to Files keeps
  the document draft and selection.
- A row context menu is grouped and ordered as Open With, Create, Rename / Move /
  Delete, Copy Paths, file actions, and Refresh. Open With includes **Open in
  built-in Browser** for `.html`, `.htm`, and `.xhtml` files plus **Open with
  default app**; create actions remain available for files and directories,
  while rename, move, delete, copy, and file actions follow their applicable
  selection. The default-app action is disabled for directories, while editor
  choices remain available. The Browser action opens a new Browser resource tab
  and requires the bundled Browser plugin to be enabled. **Show in folder**
  remains a file action. The host refuses directory paths for file actions.
- Selecting a file opens a document tab in the viewer. Tabs retain independent
  drafts and reuse an existing tab for the same document. Save acts on that
  document, and closing a dirty tab asks whether to save, discard, or cancel.
  Viewers include syntax-highlighted editing, Markdown, image and media viewing,
  CSV/TSV tables with paging and sorting, a JSON tree, and read-only SQLite
  browsing with a SQL query box. The editor's CodeMirror find/replace fields
  and buttons use the plugin theme surfaces and foreground in both light and
  dark appearances. Binaries report that they cannot be previewed rather than
  being decoded, and every viewer names its own bound — 2 MiB for text, 8 MiB
  for images, 24 MiB for media, none for databases, whose bytes stay out of
  the page.
- The sidebar can be docked on the left or right (persisted per installation), and the activity rail sits in a compact horizontal bottom bar aligned with the docked side.
- Markdown Preview uses `react-markdown` and GitHub Flavored Markdown. Bare
  HTTP and HTTPS URLs and ordinary Markdown links open through the existing
  Host external-link permission. URLs in code remain literal. Raw HTML
  displays as text, and project-relative images still use scoped reads.
- The local Git sidebar shows changes, diffs and history. Repository setup,
  staging, commits, fetch, pull and push are explicit user actions; force push
  requires confirmation and a lease for the reviewed remote commit. Remote SSH
  workspaces remain read-only and do not run local Git.
- Saving is atomic and refuses to overwrite a file that changed on disk since it
  was opened until the user confirms. Loading, read failures, unsupported
  binaries, oversized files, empty folders, and folders that fail to load each
  have a distinct localized state. Initial reads can show skeletons that respect
  reduced motion, while a same-target refresh keeps the current content visible.
  A failed directory can be retried in place.
- The view chooses which folder of the open project it browses from a control in
  its own top-left area: the project's primary folder by default, its other
  folders after that in group order (ADR 0249), remembered per project and
  independently of what the app shows as the workspace. The switch is
  plugin-local — it changes neither the visible workspace, nor the agent's tool
  roots, nor a session's primary path, nor project instructions or memory
  (ADR 0263). Its own context-menu actions follow that choice: a file of a sibling
  folder is handed to the host as an absolute path, so opening it with the system
  default app or revealing it reaches the file in the folder being browsed
  (ADR 0264).
- The page follows `app.getAppearance` and `appearance:changed` for base theme
  and English/Simplified Chinese copy, and `workspace:changed` for the open
  project and its folder list. `workspace.get`, `app.getAppearance`,
  `fs.openDefault`, `fs.openInBrowser`, and `fs.reveal` are the only host channels it calls; its own
  reads and writes go through its host process, which keeps the jail of the one
  folder the view is browsing — never the whole group — refuses credential
  paths, and records writes to its own audit log (ADR 0241, ADR 0263).

- During a Browser session switch, Main hides the previous page immediately.
  A retained destination page is shown without reloading; a new destination
  stays hidden until its current main-frame navigation commits. Root lookup or load
  completion from a superseded request cannot navigate, reveal, or publish the
  old session as current. A session without a remembered preview stays empty;
  collapsing the panel hides presentation without canceling owned page work.
  Normal navigation within the same session retains that session's visible content.
  The address bar immediately shows loading feedback. A current main-frame commit
  reveals the page without waiting for images or subframes; those continue to
  drive the loading/stop control. A failed switch or one exceeding the 15-second
  main-frame wait shows a retryable error, with the old guest hidden. Superseded
  and cancelled requests cannot publish over the new navigation. The address
  bar accepts `file:` URLs and absolute paths to existing local files anywhere
  on the machine; a local file page may also navigate to other existing local
  files. Missing files, directories, remote file authorities, and unsupported
  schemes are rejected before loading. Relative paths remain rooted in the
  session workspace. BrowserPreview remains workspace-scoped.

- The Browser toolbar has a per-tab mute toggle next to Open externally. It is
  enabled while the tab has a live guest. A first load error without a guest
  leaves it disabled. Its label switches between Mute tab and
  Unmute tab with `aria-pressed` reflecting the state. The icon is emphasized
  while the page is playing audio, including while muted. Mute belongs to that
  tab only: switching tabs shows the destination tab's own state, a recreated
  guest keeps the choice, and closing the tab discards it. Only the shipped
  Browser toolbar can change this in-memory choice.

- Browser address input accepts HTTP(S) URLs and scheme-less web hosts. A
  `localhost` or dotted hostname followed by a numeric port (for example,
  `localhost:3000/index.html` or `example.com:8080`) is treated as an HTTP
  address rather than a custom URL scheme. Unsupported schemes remain blocked;
  explicit local-file navigation is not limited to the workspace. BrowserPreview
  continues to use the in-root file path gate.

- Opening an HTTP(S) link in the work panel creates an additional Browser
  resource tab instead of replacing the previous URL. Each tab owns a host-retained WebContents, address, title and navigation
  history. Switching hides/shows pages without reloading, preserving live form,
  scroll and JavaScript state. Hidden pages use background throttling. Closing
  tabs releases their page/CDP resources; no automatic suspension or restart DOM
  recovery is promised. Address-bar and
  ordinary in-page navigation stay in the current tab. Website new-window links
  follow Link open destination: another work-panel tab, or the system browser.
  A `window.open` request that specifies window features and targets an HTTP(S)
  URL opens a restricted child window in the same browser session, so a
  page-managed login popup receives a window handle it can observe and close;
  the child is sandboxed and context-isolated, allows HTTP(S) navigation only,
  and cannot open further in-app windows. Only a presented browser pane admits
  such a window, at most one at a time; the window is parented to the pane's
  app window and created hidden, then shown only after the opener confirms a
  fresh trusted user activation. It hides while the browser pane is hidden and
  closes when the opener navigates, the tab closes, or the pane is disposed.
  Plain `window.open` calls without window features keep the Link open
  destination routing.

- BrowserPreview creates and loads its host-owned page before requesting its
  side-panel resource tab; it never rewrites the prior tab. Background navigation
  runs immediately in the calling session's connected page. A blank tab stays empty.
- When the Browser toolbar becomes visible, it receives the selected tab's
  current state, including a preview that finished loading before attachment.
- The browser stays in the side panel. Collapsing it, switching conversations,
  navigating to Settings, unmounting chrome or reloading the shell does not stop
  a retained page or its AI operations. Main detaches presentation on shell reload
  and provides session-owned metadata to restore tabs without reopening the panel.
  AI connections do not follow presentation selection once established. Unknown
  or closed targets fail rather than borrowing the visible page. Explicit tab or
  session close, plugin disable, window destruction and app shutdown release pages.

- Main-frame same-document navigation (fragment links and History API routes) updates
  the browser address, history controls, and loading state without requiring a
  full document load. Subframe events and events from an invalidated session or
  replaced main frame must not publish browser state.

### 5.3 States

| State | Behavior |
|---|---|
| Closed (default) | Not rendered; startup has no retained tabs. The viewport-fixed toggle or `Cmd/Ctrl + J` reveals the active session's panel context without creating a tab. Inline review cards remain available in the transcript because they are message-scoped and do not require the work panel. |
| Open | Docked flex row right of the main pane; opened by an artifact, the viewport-fixed toggle, or `Cmd/Ctrl + J` at a committed preferred width of at least 244px (new-profile default 360px), capped by the live three-column budget. The toggle or `Cmd/Ctrl + J` again collapses it, retaining the session context. |
| Preview (maximize) | MainChat is unmounted and the panel fills the client area beside the sidebar. The mode is transient and restores the prior panel width and sidebar state when left. |
| Multiple artifacts | The header keeps a horizontally scrollable tab strip. The fixed `+` action creates a new launcher tab; its buttons open Review and all in-scope plugin views without duplicating open resource tabs. |
| Session switch | The destination session's retained open state, tabs, active tab, and Browser resource replace the previous session's panel context atomically; neither context is deleted |
| Resizing | The inner left divider follows anchored pointer delta or keyboard input for the panel target; pointer changes are frame-coalesced and committed in the renderer. Escape, pointer cancellation, or lost capture restores the prior panel width. Native window edges resize only the fixed application window on every platform. |
| No workspace | Each tab renders its own "open a project" empty state |
| Open with no resource | `Cmd/Ctrl + J` reveals the panel without creating a tab, so the body renders the New launcher. Clicking `+` creates an explicit, closable New tab with the same launcher rows. Activating a row from that tab replaces it with or selects the singleton view. Closing the final tab collapses the panel; reopening it shows the no-resource New launcher. |
| Constrained work area | The panel is capped by the shared three-column budget inside the existing client area; MainChat never drops below its 450px floor and the expanded sidebar yields at the threshold |
| New launcher active | The body hosts concise Review and plugin-view buttons. Each row replaces the launcher tab with its destination or activates the existing singleton; the page is independently closeable. |
| Plugin view active | The body hosts the plugin's own isolated page as a native `WebContentsView`, positioned from the measured surface rect. It remains visible at its full rect while the divider is being resized or a New launcher tab is created; creating a page never pushes the plugin body down or changes its bounds. Embedded plugin documents start with zero root/body margin and border and a transparent background, so the host panel and plugin theme own the visible surface edge. It is hidden whenever the tab is inactive, the panel is animating, or a panel-wide blocking overlay is open. While any plugin view is active, a tab context menu uses a native popup above the `WebContentsView`; this platform styling is required by native-view z-order, while labels, ordering, and enabled actions match the renderer menu. The menu anchor follows the pointer at the current app zoom. A full main-frame navigation of the host renderer, including reload, detaches the visible native view without closing its cached page; opening the tab again reattaches the same page. Same-document and child-frame navigations keep it attached. A view whose plugin is disabled, uninstalled, reloaded, or crashed is destroyed; the tab stays and re-opens the page on the next lifecycle event (ADR 0104) |
| Plugin out of scope | A view contributed by a plugin that is not active in the current project disappears from the New launcher when the project changes. Unlike contributed themes, which are one global setting and stay unfiltered, a view is scoped work |

### 5.4 Interactions

- Native plugin bounds follow the placeholder's complete viewport-relative
  rectangle after every renderer layout commit, not only after the placeholder
  changes size. Sidebar collapse/expand, preview mode, and ancestor transforms
  therefore cannot leave the host `WebContentsView` at an earlier horizontal
  position or expose an uncovered strip beside Browser or another plugin view.

- Trigger: file/URL references and BrowserPreview create/activate their
  resource tab in the originating session's runtime context. BrowserPreview
  events carry `sessionId`, and the renderer retains that session's preview
  path/URL as its Browser resource. Review is never triggered by a tool
  result: it opens only from the `+` launcher row or from the retained panel
  context the viewport-fixed toggle and `Cmd/Ctrl + J` reveal, so a successful
  workspace Write/Edit cannot open, activate, or resize the panel in any
  session.
  The plan/goal approval artifact still creates or activates a tab in its
  originating session, but the host picks its surface: the bundled file view when
  that view is launchable, otherwise the host file tab (D452). A remote session
  has no tab strip: the artifact routes to the remote workspace view's read-only
  file preview instead, gated by that session's `canReadWorkspace`
  capability (#2789).
  The viewport-fixed toggle and `Cmd/Ctrl + J` both toggle the active session's
  retained panel context: they reveal the panel without creating a resource and
  collapse the visible panel without deleting one. With no active session the
  toggle is disabled and the shortcut does nothing. Both are ignored while
  Settings is the active page.
  Background artifacts may update that retained context but never reveal it,
  resize the window, or change visible selection/focus. The transcript does
  not create a global Review changes launcher: each successful workspace
  Write/Edit renders only its own tool-level review row, and another session
  cannot render that card in its transcript. The per-turn changed-files card
  (D674) is scoped to one finished turn and opens Review only on a user
  click. Repeated resources deduplicate
  within the originating session.
- Review truth: host-core adds one bounded `details.review` record to each
  successful workspace Write/Edit result. The renderer reads that record from
  the owning transcript message, so status, counts, and hunks describe exactly
  what that row changed and remain available after a commit, restart, or
  workspace switch. The Review tab is the same session's chronological change
  history, not a current-worktree scan; it reuses the same message-owned cards
  as flat one-line rows under a borderless summary bar (`recorded N changes`
  plus the run's `+`/`−` totals), each collapsed by default until the user
  expands it. Its rollback action
  calls the host; the host compares the current content with the recorded
  post-tool hash and
  returns a conflict without overwriting later work.
- Header tabs: the strip is a `tablist` containing one `tab` for every open
  Review, file, or plugin view. Clicking a tab activates it; the active tab is
  scrolled into view. Its close button and middle-click close it, selecting the
  right neighbor and then the left. ArrowLeft/ArrowRight/Home/End move between
  tabs and Delete/Backspace closes the focused tab. Pressing and moving a tab
  by 8px starts reordering; dropping on either half of another tab inserts the
  source before or after it. Holding the pointer near either edge auto-scrolls
  the strip toward off-screen tabs. `Alt+ArrowLeft`/`Alt+ArrowRight` reorders
  the focused tab without changing its active state. The `+` trigger remains
  fixed beside the strip and creates a new launcher tab.
- Tab context menu: right-clicking a tab or invoking its context-menu key while
  focused opens a localized menu with Close Tab, Close Other Tabs, and Close All
  Tabs. Close Other Tabs keeps and activates the pointed-to tab and is disabled
  when it is the only tab. Close All Tabs releases Browser pages, empties the
  strip, and collapses the panel; reopening it shows the New launcher.
- New launcher: each `+` click creates a unique, active New tab. Its body uses
  the Review-plus-plugin tool list as buttons. Selecting a row replaces the
  launcher tab with that destination or activates its existing singleton.
  `Cmd/Ctrl + J` itself still creates nothing — it reveals the panel's current
  context, while `+` is the explicit new-page action.
  The "open a project" empty states carry no action button: opening a project
  resets the panel context and hides the panel, so the button would undo the
  surface that offered it (D224).
- Resource header: the 46px header shows the scrollable active tab and fixed
  `+` button. A subagent detail uses a back arrow in the header. Arrow keys,
  Home, End, and Escape operate the tablist; creating a launcher page never
  changes a native plugin surface's bounds.
- Tab close: closing an active tab selects its right neighbor, then its left;
  closing the last tab collapses the panel, and an explicit reopen shows the
  New launcher. The panel-level collapse control is the viewport-fixed shell
  toggle (not in the work-panel content header) and hides the panel without
  deleting the runtime tab set; a later artifact reopens it.
- Context change: selecting another session atomically projects that session's
  retained `{open, tabs, activeTabId, browserResource}` state. The previous
  session's context remains in renderer memory and is restored when selected
  again. A workspace selection with no active conversation hides the panel.
  Every context remains bound to its originating session/workspace, so relative
  file and Browser resources are never reinterpreted against another workspace.
- Resize: the inner left-edge handle changes the panel's committed width in the
  renderer. Moving it left grows the panel into MainChat's internal space until
  the shared budget is exhausted; when the 450px floor is reached the expanded
  sidebar collapses immediately, and moving it right gives that space back to
  MainChat. `ArrowLeft` / `ArrowRight`
  adjust the panel width in 16px steps (`Shift` uses 32px), and `Home` / `End`
  reach the current dynamic minimum and maximum. Pointer math is anchored to the press position
  and starting panel width, so grabbing the handle cannot jump the divider;
  moves are frame-coalesced. Escape, pointer cancellation, and lost capture
  restore the press-time panel width. The 10px hit area keeps a column-resize
  cursor and suppresses text selection during the gesture. A double-click on
  the divider restores the default 360px width, clamped by the same live
  minimum and three-column budget, so a reset never breaches the MainChat
  floor.
- Browser capture and resize: screenshots and raw `Page.captureScreenshot`
  calls serialize per retained browser page. While a capture is in flight,
  the page retains the latest requested bounds without changing its native
  viewport. Capture completion or failure applies those bounds if the page
  is visible; a hidden page receives them when shown again. Queued captures
  stay on their original page and fail if that guest was closed. Other pages
  remain independent, and resizing never triggers an extra screenshot.
- Persistence: all session contexts are renderer runtime state only. On app
  startup, open state, tabs, active-tab selection, file requests, and Browser
  resources reset; only the committed preferred `{width}` remains in
  localStorage `pi.desktop.workPanel`. Opening and collapsing never request a
  positive native reservation and never change native window bounds. The panel
  flexes inside the existing client area, so MainChat reflows beside it while
  retaining its 450px hard minimum; the expanded sidebar is the column that
  yields, and closing the panel restores a sidebar the layout collapsed.
  Background session artifacts never update the
  visible panel or window geometry.

### 5.5 Accessibility

- `<aside>` landmark. The header exposes a `role="tablist"` with one
  `role="tab"` per open New launcher or resource, `aria-selected`,
  `aria-controls`, roving `tabIndex`, and localized close buttons.
  ArrowLeft/ArrowRight/Home/End move through tabs; Delete/Backspace and
  middle-click close the focused tab. The `+` button is a direct action with a
  Right-click, Shift+F10, or the context-menu key on a focused tab opens a
  localized `role="menu"` with the shared arrow/Enter/Escape navigation.
  localized label and no popup state. A New tab's body is a labelled
  `role="tabpanel"` containing a labelled `role="group"` of ordinary buttons;
  the legacy no-tab reveal remains a plain labelled group. Each resource body
  remains a `role="tabpanel"`.
- Resize handle: focusable `role="separator"` with
  `aria-orientation="vertical"`, a localized label, dynamic
  `aria-valuemin` / `aria-valuemax` / `aria-valuenow`, visible focus, and
  Arrow/Home/End keyboard control. Escape cancels an active pointer gesture.
- Every resource close and the viewport-fixed panel toggle expose localized
  names. The toggle uses `aria-pressed` for open versus closed.

### 5.6 MVP constraints

- Tab content specs: Review has host-guarded rollback but no line comments;
  Browser is user-driven (no agent control); Files is read-only
- Single panel instance; no per-tab detach or split

### 5.7 Subagent task conversation

A topology node opens the selected delegate in the same right-side dock as the
work panel. The dock is an inset grouped side sheet: a sticky identity header,
the task description as a full-width card, and the delegate's live process.
It does not render separate Details or Output tabs.

- The selection is renderer-local and session-scoped: it stores only the
  `sessionId` and delegation id, then re-finds the current Task and its
  `parentToolCallId` rows from the live/retained transcript. The header and
  process therefore update as thinking, tool calls, and answer fragments stream
  in.
- The task description is the Task call's `task` argument, rendered as one
  selectable inset grouped card. The delegate's thinking, tool rows,
  and answer fragments reuse the same components and styling as the main
  conversation. Task/node titles, descriptions, and step summaries use the
  available width and wrap or clamp to multiple lines; long paths, commands,
  and tool summaries in the live process wrap inside the dock instead of
  becoming one-line ellipses. Reports and counters remain omitted from this
  compact surface.
- The dock has one scroll owner, the panel body. The scroll owner is
  keyboard-focusable and exposed as a polite `role="log"` so streamed rows
  remain discoverable without forcing focus changes. The live process is
  rendered in normal content flow without a nested `.subagent-run-rows`
  scrollbar, so a long process cannot create a second scrollbar or leave a long
  empty tail. The detail column and its process wrapper must opt out of flex
  min-content sizing, so long commands, paths, and tool summaries stay inside
  the committed panel width instead of expanding the side sheet beyond the
  client area.
  While pinned to the latest output, the panel body follows new process rows;
  a real upward gesture pauses follow and exposes the standard jump-to-latest
  control.
- The selected delegate uses a sticky identity header: a 36px avatar with a
  status dot, the agent name as the title, and the effective model plus a
  concrete non-`off` thinking level as a caption (for example, `GPT-5.6-Luna
  Max`). `off`, `omit`, and models without reasoning support add no suffix. A
  tinted status capsule and elapsed time sit on the same row, trailing the
  identity, and never wrap onto a second line; the name ellipsizes first. The
  same caption appears on every delegation topology node, and its accessible
  name and hover title contain the complete model/level label.
  The task is an inset grouped card
  under a **Task** section label, left-aligned and full-width, not a transcript
  bubble. The card shows at most four lines by default; longer tasks expose an
  inline Show more / Show less control with a disclosure chevron. The live
  process uses an **Activity** section label (it does not repeat the agent
  name), a trailing step count, and one subtle vertical timeline with no nested
  card, so unused panel space reads as one continuous work surface.
- A delegate that settles without completing explains why, because the process
  alone does not: a `Failed`, `Timed out`, or `Aborted` capsule with no reason
  is all a reader gets, and a delegate that dies before emitting a message row
  has no other carrier for its failure. When the delegation roster entry
  reports `error: { code, message }` (ADR 0089), the panel closes with an error
  card in the transcript's error visual language — the localized
  `errors.<code>` sentence when that code is registered and the localized
  `chat.subagentStatus.*` outcome otherwise, the stable code, and the raw
  message behind a Show details / Hide details disclosure with a copy action.
  The disclosure control sits in the card's heading so it stays reachable while
  the details are collapsed, and the card follows a **non-success** terminal
  outcome, so a completed or still-running delegate never shows one.
- The dock header identifies the view as **Subagent** and offers close and
  collapse controls. Closing returns to the previously selected work-panel
  resource, if any; `Cmd/Ctrl + J` hides the whole dock. Selecting another node
  replaces the task and process in place without changing panel width or the
  conversation scroll position.
- A session switch or leaving the chat route hides the selection. A stale or
  deleted delegation shows a localized unavailable state and never displays
  another session's rows.

## 6. SessionList

### 6.1 Purpose

List user sessions inside the sidebar: global pinned shortcuts, followed by
unpinned history for retained project tabs and path-less sessions.
Pin/archive/collapse state is a presentation over durable host
sessions, not a replacement persistence model.

A scheduled-task run's transcript is never part of this list: the run owns its
session (`task_runs.session_id`), the host reports that ownership as
`scheduledRun` on every session summary, and the Scheduled route is its entry
point. Global session search hides the same rows. Deleting the task releases the
transcript back into the ordinary lists (issue #1291).

### 6.2 Anatomy

Groups and session items:

```text
PINNED
           Pinned session title             project-name
[folder] current-project                         [+]
           Session title
[star] pinned-project                             [+]
           Session title
[folder] another-project                         [+]
           Session title
SESSIONS                                      [msg+][↕]
           Session title
```

Rows inside a project group are dated. The today bucket draws no header;
yesterday, the previous 7 days, the previous 14 days, and everything older each
draw a muted uppercase label above their rows, and only a bucket that holds rows
draws one:

```text
[folder] current-project                         [+]
           YESTERDAY
           Session title
           Session title
```

That label is an ordinary row of the list rhythm — no disclosure, no state, no
`aria-expanded` — unlike a project header, which is a real collapsible group.

Spacing ladder in the sidebar lists (`space-0.25` / `space-0.5` / `space-2` per
`04-ux/07-ui-design-system.md` §6.1):

| Relation | Gap |
|---|---|
| Row to row, including a date label and the load-more row | 1px |
| Project group header to its first row | 2px |
| Last row of an expanded group to the next group | 8px |
| Collapsed group to the next group | 1px |
| Section label to its first row | 2px |
| Sidebar section to sidebar section | 8px |

The 8px tail belongs to the expanded group itself, so the spacing is decided by
the preceding group alone: an expanded group is followed by 8px whether the next
group is expanded or collapsed, and a collapsed group is followed by 1px either
way.

The fold is one motion, not two. A collapsed group is a single grid row that
animates `1fr` → `0fr` over the 200ms normal duration, so every frame is a real
fraction of the group's measured height instead of a `max-height` clamp that
spends most of its curve above the content and then snaps. The rows are clipped
by an inner box with `min-height: 0`, never faded — opacity stays 1 for the whole
fold — and the 2px / 7px inset lives on the list inside that clip, so it travels
with the rows instead of holding the closed row open. Under
`prefers-reduced-motion: reduce` the fold keeps both endpoints and runs in a
near-zero duration. Local and remote project bodies become `aria-hidden` and
`inert` at the start of a fold. Keep children only for the running transition,
then unmount them. Initially folded groups and folds without motion have no
rows. Expanding or reversing restores the rows before the first open frame;
an obsolete transition must not unmount them.

Memoized session rows receive scalar display state and use current action
handlers. A catalog refresh reuses unchanged summaries by ID, including nested
fields and sidebar flags, and keeps the array when order and contents match.
Recent and project occurrences remain independent. While eligible rows are
visible, read collaboration data on activation, plugin changes, collaboration
events and worker settlement, not every session refresh. Filter the snapshot
by current eligibility.

### 6.3 States

| State | Appearance |
|---|---|
| Active | neutral-accent outlined ring, active bg highlight, text-primary |
| Inactive | bg-secondary, text-secondary |
| Hover (inactive) | bg-tertiary |
| In progress | warning-orange breathing dot; no motion under reduced-motion |
| Completed | success-green check mark |
| Failed | error-red circled alert mark |
| Pinned project | filled accent Star replaces the Folder glyph; ordered before unpinned projects within the selected sort |
| Pinned conversation | shown once in the global Pinned section, with project context and the selected session sort |
| Archived | omitted by default; shown only when archived view is enabled |

### 6.4 Interactions

- Click: activate session
- Project matching uses the normalized full project path, never only the folder
  basename.
- Unpinned sessions for retained paths appear beneath their corresponding
  project group. Global pins remain available when their project is collapsed
  or closed; all sessions for closed paths remain discoverable from Settings →
  Project archive.
- Selecting a temporary session clears the active workspace so session and
  tool context do not imply project access.
- Rename opens a modal title editor from the session overflow menu or a
  project-archive task row. The editor trims the value, limits it to 80
  Unicode code points, focuses the field on open, traps focus, and supports
  Escape to cancel. Saving updates the task label across the sidebar,
  topbar, project archive, and search without changing transcript or recent
  activity metadata.
- Pin/archive actions update renderer presentation metadata; delete remains
  the explicit durable host operation.
- Create branch snapshots the idle conversation's complete current transcript
  into an independent session. The child stays in the same project or
  standalone Sessions section and becomes active; later transcript/configuration changes
  do not affect the source. The action is disabled for a running source.
- Copy conversation ID writes the durable session id to the clipboard. Open
  session path opens `<data_dir>/scratch/<sessionId>/` in the system file
  manager, creating the directory if it does not exist yet. Both actions
  appear only while developer mode is on.
- Copy conversation link writes the `pi-desktop://session/<id>` reference to
  the clipboard without developer mode. Pasting it into another conversation's
  Composer draft sends a bounded excerpt of that conversation with the turn,
  and the user message then shows it as a chip (§20B).
- Selecting a conversation with a different project first activates that
  project's workspace. A running turn in the previously selected session is
  not aborted.
- Sidebar body-level menus opened from toolbar or row triggers remain
  content-sized and use the same fixed rule as right-click menus: open 4px to
  the anchor's right without flipping to the left. Their surface width is
  capped for narrow viewports. This includes the Sessions sort menu,
  session/project overflow menus, and section create menus.
- Keyboard: arrow up/down, Enter to select
- Rename: row menu or project-archive task action
- Delete: row menu

### 6.5 Accessibility

- Each group is a labeled `section`.
- Scope-specific create buttons expose localized `aria-label` values.
- Active rows expose the selected visual state and retain their full title in
  a tooltip.
- Archived state and every task status are announced rather than conveyed by
  color alone. The status slot also uses different geometry for selected, in
  progress, completed, and failed.

### 6.6 MVP constraints

- Search remains a local title filter; archive visibility and ordering are
  local view controls rather than host queries.
- Temporary means **not bound to a project**, not ephemeral storage; these
  sessions survive restart.
- The Recent sessions section lists every unpinned conversation from the
  temporary scope and from retained, non-archived projects, newest
  `updatedAt` first. A project conversation therefore appears both in Recent
  and in its project group, so it stays visible while that project is folded;
  a temporary conversation appears only in Recent. Recent opens with ten roots
  and appends ten more whenever the Load more row at its end scrolls into view
  (or is clicked). The section header (label first, trailing chevron) is always
  a fold control; a folded section renders no rows and reserves no height, and
  its sessions stay reachable from their project groups. Below the list a
  `role="separator"` handle resizes it by drag or ArrowUp/ArrowDown (one row per
  step); double-click, Home or Enter restores the 146px (five-row) default. Height
  (59–1600px) and fold are remembered in renderer-local storage
  (`pi.desktop.sidebarRecentSessions`), never in host settings. In Recent and
  each project, group eligible reciprocal creator/worker links before
  pagination: all children of
  a visible creator share its single slot, folded or expanded. Pinned, archived,
  orphaned, unverified and out-of-scope rows keep their independent behavior. With Projects
  shown, Recent sessions grows to its remembered height (five rows, 146px, by default), and both Recent and Pinned sessions
  shrink into independently scrolling lists when the sidebar runs out of room.
  The Projects list uses the remaining height and reserves room for a project
  header and one conversation row. When the minimum sizes exceed the
  available height, the sidebar body scrolls so Projects and Settings remain
  reachable. Resizing or changing zoom preserves the loaded rows. The list
  scrollbars use the same global 6px,
  trackless, transparent-at-rest rule as the conversation and work-panel
  scrollbars; the semantic-ink thumb appears when its list is hovered, focused,
  or scrolling and remains visible while dragging, so the independent regions
  stay available without becoming persistent visual rails.

  Project-bound rows in Recent keep their project label ahead of an
  ellipsizing session title, so long titles cannot consume the label's width.
  In both Recent and Pinned, the trailing scope label (project name or
  Temporary) shares the trailing `.thread-item-meta` slot with session actions:
  it sits flush at the right end of the row at rest like project-history dates,
  is capped at 40% of the row width, hides on hover, focus, or while the menu
  is open without shifting the title, and returns on window blur when the menu
  is closed. On no-hover devices the actions take precedence. Recent sizing
  applies only to unpinned project rows in Recent; pinned rows, path-less
  sessions, and rows inside project groups keep their existing layout and
  session semantics.

---

## 7. ChatTranscript

### 7.1 Purpose

Scrollable container rendering the ordered sequence of user messages, assistant
turns, lightweight tool activity rows, and permission cards for a session.
Provider-level assistant fragments separated by tool calls remain distinct in
storage but compose into one assistant turn until the next user message.

### 7.2 Anatomy

```text
+----+-------------------------------------+
|map | [User MessageBubble]                |
|rail| [Thinking disclosure]               |
|    | [Assistant Turn]                    |
|    |   [Assistant fragment]              |
|    |   [ToolCallRow]                     |
|    |   [PermissionCard] (interrupt)      |
|    |   [Assistant fragment (resume)]     |
|    |   [Meta + one action toolbar]       |
|    | [User MessageBubble]                |
|    | ...                                 |
+----+-------------------------------------+
```

### 7.3 States

| State | Behavior |
|---|---|
| Session activation | First activation re-pins and positions at the last record during layout, before the pane's first painted frame; a revisited pane restores its own retained scroll position instead |
| Session transition | A warm destination pane is revealed immediately with its retained content and position. If it is running or still holds a not-yet-flushed completed reply, its live renderer snapshot survives the durable revalidation read. A cold destination leaves the visible pane on its own session under a thin progress track until it commits; nothing is dimmed, hidden panes stay mounted and inert, and current stream updates are not deferred |
| Streaming | New tokens append; auto-scroll only while pinned to bottom |
| Turn start | Send / retry / regenerate re-pins follow mode and jumps to bottom |
| Turn completion | A completed turn the user followed scrolls its prompt to the top and releases follow mode; failed, aborted, short, and manually scrolled turns keep their position (D676) |
| Thinking-only streaming | Transcript opens; the latest thinking disclosure opens unless the user has taken it over; no empty answer bubble; the tail status continues to identify the running turn |
| Running fallback | Compact animated-dot Working row throughout the running turn when no specific runtime phase or planning state is known, including pauses after partial output or completed tools |
| Running planning | Compact animated-dot Planning / Goal row in that same slot throughout the planning turn; a runtime phase takes precedence, and pending user interaction or turn completion hides it. The Composer mode chip pulses |
| Idle | Scrollable; no auto-scroll |
| Permission pending | PermissionCard inserted inline; transcript continues after resolution |
| Context checkpoint | Existing transcript remains visible; compaction adds one divider row after the message it covers and one warning toast |
| Error | Error MessageBubble with actionable retry link |

### 7.4 Interactions

- Scroll: the first upward scroll movement immediately pauses auto-scroll,
  cancels pending follow work, and shows the "scroll to bottom" floating button;
  stream or resize updates cannot pull the viewport back down; send / retry /
  regenerate re-pins and jumps to bottom
- Hover message: its action row appears — Copy and the row's other per-turn
  actions.
- Assistant fragments emitted before and after tool calls compose into one
  `role="article"` turn. The turn exposes one trailing meta row and one action
  toolbar; Copy joins all contentful fragments in order, while Fork and
  Regenerate use the last contentful assistant message as the durable boundary.
  The toolbar mounts only when those actions are available: active turns and
  turns with assistant errors reserve no empty toolbar box. Running feedback
  stays adjacent to the last output instead of sitting below invisible buttons.
  Preserve the normal 14px assistant bottom padding and the runtime lane's
  full reserve (24px from a plain-text fragment to its status label at the
  default scale). User messages retain their real hover-action row and normal
  spacing, including before the first assistant output. Opacity hides those
  buttons without removing their space, so hover does not shift content.
- Toggle Thinking disclosure: expand/collapse reasoning independently from the
  final answer. The header shows the excerpt in either state. Streaming rows
  start expanded and finished rows follow `Auto-fold finished thinking`. The
  expanded content's left rule is a pointer and keyboard-focusable collapse
  control.
- Hover code block: copy button appears
- Click a transcript file reference with `:line[:column]`: resolve the file,
  then activate its source document in a compatible File Manager and reveal
  that line/column beside the editor's line-number gutter. The displayed link
  label may omit the position; the actual link destination remains authoritative.
  Repeated opens retain drafts and reveal the position again. Incompatible or
  unavailable plugins retain the host `file:` tab and its line-scroll fallback.
- Hover or focus a minimap marker: show the localized sender and a bounded
  plaintext preview of that user message; nearby markers magnify horizontally
  without reflowing the rail
- Click a minimap marker: smoothly scroll its message near the top of the
  transcript viewport
- Scroll the transcript: update the active minimap marker against an anchor
  near the upper third of the viewport
- Show the minimap rail only while the transcript overflows one page; if
  content fits the viewport, hide the rail even when two or more markers exist.
  Exception (D269): while earlier history is withheld above the mounted window or
  an older page is still on the host, the rail stays visible with its
  earlier-history continuation regardless of marker count and overflow
- Click the earlier-history continuation: run the same grow-then-fetch
  escalation as reaching the top. It is labeled and disabled while a page loads,
  never shows a message preview, and disappears once the whole history is loaded
  and mounted
- Center the minimap stack inside the unobstructed vertical span below the
  46px titlebar and above the docked composer. As marker count grows, compress
  marker pitch and spacing so every marker remains inside that span rather
  than entering the native window drag region
- Follow-scroll requests from stream events and content resize are coalesced to
  at most one pending animation frame. A new token cannot cancel and recreate
  already scheduled follow work.
- An upward manual scroll takes priority over a pending follow frame, including
  sub-threshold trackpad movement that remains close to the bottom. Downward
  scrolling re-pins only after the viewport returns within 48px of the bottom.
- Minimap content resize checks only overflow. Message-position measurement is
  reserved for scrolling, marker identity changes, and viewport resize, so a
  streamed content height update does not scan every message twice.
- Context compaction never removes, collapses, or replaces visible message
  rows. It adds one non-message divider row per compaction, anchored after the
  last message that checkpoint covers; the row ends whatever assistant turn it
  falls inside, and a row whose anchor no longer exists is not drawn. The
  `new_context` tool is a normal tool call and reaches the processing group like
  any other.

### 7.5 Accessibility

- `role="log"` container
- `aria-live="polite"` for new content announcements
- Each user message and composed assistant turn: `role="article"` with
  `aria-label` describing sender
- Thinking uses a button disclosure with `aria-expanded` and `aria-controls`;
  the localized label distinguishes Show thinking from Hide thinking, and the
  collapsed panel is hidden from accessibility and focus traversal
- The minimap is a localized navigation landmark; every marker is a button
  labeled with its message sender
- The marker nearest the reading position exposes `aria-current="true"` and
  keyboard focus opens the same preview available on pointer hover

### 7.5a Global session content search

- Closing search retains the query in memory and stops list derivation,
  command lookup and result loading. Reopening refreshes the results and
  starts at the first option. A late selection from a closed dialog or
  superseded query cannot navigate to a match or close the new dialog.
- The existing global search input matches session titles, project metadata,
  and indexed user/assistant message text across all host-visible sessions.
- Group matches by session, show the complete matching-message count, and
  preview up to two snippets with localized sender labels, timestamps, and
  literal keyword highlighting. Metadata matches have a distinct badge.
- Each body preview shows the sentence or line containing the first match,
  using Chinese/English sentence punctuation and line breaks as boundaries.
  Preserve the complete sentence when it fits 180 characters; longer sentences
  use an ellipsized window that always includes the entire query. Render the
  whole bounded preview with normal wrapping, including on narrow windows;
  line clamping must never hide the matching text. Matches have a clearly
  visible background highlight in both light and dark themes.
- Keep archived sessions hidden in empty-query recents and discoverable through
  an explicit query. Exclude deleted sessions. Body-bearing untitled sessions
  remain discoverable through their content.
- Load more continues host session pagination; a renderer's loaded sessions or
  the old 50-session/100-message limits cannot truncate discovery.
- Clicking a message snippet closes search, opens its original conversation,
  and scrolls to the clicked message's matching rendered text with a visible
  literal highlight. A heading with body matches selects its first snippet;
  metadata-only headings use ordinary session navigation. Mouse and keyboard
  must select the same target ID, including individual assistant fragments.
- Old targets load a bounded 60-line original `UiMessage` window centered on
  their stable ID. The selected message keeps complete text beyond the usual
  display cap. Render the same transcript, Markdown, message actions, and
  composer; do not open a separate reader. Preserve the live cache separately.
  Upward paging and Load later messages extend the reading window. The existing
  latest-message control and a new turn return to live output. Actions on an
  old message prepare canonical input before editing, retrying, or branching.
- Ordinary history and search use one retained-session reading view, shared
  with subagent details. A nested answer reveals its owning Task and opens the
  existing details dock at the answer, even when the parent is outside the page.
  Do not silently ignore targets that have no top-level transcript row.
- Hidden Markdown URLs, syntax, and file-chip paths map to their visible source
  owner. Highlight and scroll to that element when the raw query has no literal
  rendered text. Preserve normal Markdown and file/link interactions.
- Canonical changes with unchanged IDs must invalidate stale reading content.
  Preparing edit/retry/branch inputs must also account for partial history and
  display-limited text, even when the selected message is already visible.
- Release bottom following on a search jump. Brief layout corrections may keep
  the selected text visible, but stop on a real reading gesture. Composer focus
  must not move the transcript. A missing target reports failure without jumping
  to an unrelated message; stale requests must not override a newer target.
- Preserve the query in memory when closing/reopening search. Debounce queries
  and reject stale results and errors after a new query, closure, or navigation.
  Loading and failure states must not masquerade as an empty result.
- Keep page, settings, and command results available. Arrow keys and Enter
  navigate session headings, snippets, Load more, and the existing result
  types. IME composition Enter must not activate a result; Escape during
  composition must not close search, including events bubbling from its input.

### 7.6 MVP constraints

- Global search locates a matching message inside its original conversation
  (ADR session-content-search). An independent in-transcript find bar remains
  outside this scope.
- No inline message branching tree; regenerate variants remain linear per user
  root turn. Session-level Create branch produces an independent conversation
  row instead of adding tree chrome inside the transcript.
- The minimap renders when at least two eligible turn markers exist **and** the
  transcript content overflows one viewport (scrollHeight > clientHeight), or
  whenever earlier history remains unmounted or unloaded (D269).
  Each visible user message creates one marker; assistant and tool rows do
  not create markers, and a one-page transcript never shows the rail.
- Marker previews are capped at 280 source characters and are display-only
- Derived visible rows, minimap rows, and activity grouping share the immutable
  `messages` projection with the Composer context inspector. After warm-up, an
  ordinary same-shape delta updates indexed changed rows without rereading
  unchanged message bodies or rebuilding completed groups. This applies to the
  normal 100-row page and deliberately loaded full histories, and to foreground
  and background session caches. Shallow array copies
  remain permitted; cold loads and structural changes may rebuild the projection.
  Structural appends reuse cached content facts for unchanged immutable messages,
  including delegate answers, instead of rereading and trimming completed text.
- Completed rows and unchanged parts within a large active turn/activity group
  retain their render boundaries. Deferred presentation consumes one immutable
  projection snapshot. Older-row and child updates, terminal re-keying, Copy,
  disclosure state, minimap previews, session switching, and reader-owned scroll
  positions must remain fresh; performance reuse must not hide these changes.
  Event-to-DOM latency, long tasks, and heap samples are diagnostics, not a
  hardware-independent timing guarantee.

---

## 8. MessageBubble

### 8.1 Purpose

Single message render — either user (plaintext) or assistant (markdown streaming).

### 8.2 Anatomy

**User message:**

```text
+------------------------------------------+
| plaintext message content                |
|                    timestamp · edit icon  |
+------------------------------------------+
```

**Assistant message:**

```text
+------------------------------------------+
| [Thinking ▾]                             |
|   separate reasoning markdown (optional) |
| ──────────────────────────────────────── |
| [markdown rendered content]              |
|   code blocks: mono, bg-inset           |
|   inline code: mono, bg-inset           |
|                    timestamp             |
+------------------------------------------+
```

### 8.3 Layout

- Max content band: 760px default, user-resizable via dual edge handles
  (D439 / ADR 0277). Assistant, tool, decision, and structured assistant-error
  rows follow the band; error cards fill their message column without a second
  fixed width cap. User plates stay `min(82%, 600px)`.
- The live band is `min(pane - 2 × 24px gutter, preferred)`. Collapsing the
  sidebar no longer tightens a 640px ceiling; the outer pane stays fluid and
  the width transition follows the sidebar dock. The gutter is the shared
  `CHAT_CONTENT_WIDTH_GUTTER` (24px), published as
  `--chat-width-handle-gutter`, so the transcript, home stack, settle band and
  handles all stop short of the pane seams.
- Dual 16px hit-area handles sit on the band edges, always at least 24px inside
  the pane so they never overlap the sidebar / work-panel seam handles.
  Invisible at rest; hover or focus reveals a full-height dashed column track
  with a small three-dot grip capsule (2px dots, 2px gap) riding on it, cut from
  the track by a ring of `--ds-bg-primary`. Dragging fills the grip and track
  with `--ds-accent`, inverts the dots, and shows a width hint pill on the
  dragged side only. Double-click resets to 760px. Arrow keys step the width;
  Home restores the default; End fills the pane.

- User: right-aligned, theme-neutral soft plate (`color-mix` on primary ink,
  never a fixed accent tint), borderless, `radius-lg-plus` with a tighter
  bottom-right corner, capped at `min(82%, 600px)` so short prompts read as
  chat turns rather than full-width blocks. The plate shrinks to the
  prompt's max-content rather than stretching to that ceiling; inline file
  chips use a definite 240px name cap so a pasted file plus a short prompt
  stays compact. User body is plaintext with
  preserved hard newlines (`white-space: pre-wrap`);
  only trailing/leading composer trim is applied, never internal newline
  collapse. Serialized `@path` file references render as compact leaf-name
  chips matching the composer node (a badge carrying the file's extension
  monogram, or its family glyph, plus an ellipsized name, all in the node's
  fixed type hue — classification reads the leaf extension, image extensions
  included, plus an attachment's `kind`/`mimeType` when the reference travels
  as one; see `07-ui-design-system.md` §8.1; canonical path in the tooltip and
  accessible name). An image the draft named inline (`inlinePath`
  on the attachment) renders as the same compact image chip at that position in
  the body, so a sent message keeps the order the Composer showed. An image
  attachment without a recorded position continues the message text instead of
  heading it on a line of its own. Hovering or focusing the chip reveals the
  bounded data URL
  (`fs/readImageDataUrl`) in a read-only preview card above it (below it when
  the chip sits at the top), and an unresolved load leaves the chip alone. A
  referenced
  conversation (`kind: "session"`) renders as a chat-icon chip in the session
  hue, labeled with the shared reference label and the referenced title; the
  tooltip and accessible name come from the catalog, and activating it opens
  that conversation (§20B). Bare path tokens in message text recognize Unicode letters and
  digits. In user-message prose,
  these are candidates only: show a chip after the existing `fs/resolveRef`
  lookup confirms a real file. Pending, missing, or failed lookups preserve
  the exact original text, including `使用llama.cpp`. Explicit `@path` refs
  and structured attachments retain their existing chips without speculative
  lookup. At most 32 unique candidates per message are checked, with four
  concurrent lookups across visible rows; additional candidates remain text.
  Confirmation is scoped to the message text, workspace path, and session; changing
  any of these discards old results and cancels queued work. Newly created
  files are reconsidered when the message remounts or its scope changes, not
  by polling. Native Windows Markdown link destinations preserve single
  backslash separators before punctuation, including `.tmp` and `_reports`
  directory names. UNC destinations preserve both leading separators and
  subsequent path separators; doubled separators retain Markdown escape
  semantics.
  Non-ASCII filenames, spaces, and Windows drive/backslash paths
  remain whole candidates. An exact absolute path to an existing file outside
  the managed roots verifies like an in-root one (ADR 0339), dotfile folders
  such as `.ssh` included. Home paths stay plain. A Markdown link whose destination is an absolute path
  reaches the opener even without a file extension (`/etc/hosts`); the
  extension heuristic only decides which bare prose tokens become chips.
  Clicking a chip
   completes the reference through `pi-desktop/fs/resolveRef` — the whole open
   project is searched, its group's folders primary first (ADR 0263) — and opens
   local files in the bundled `pi.file-manager` work-panel view, including
   session-scratch, attachments and exact external absolute paths (ADR 0339).
   Unsupported or unavailable plugins retain the host `file:` fallback. The
   plugin's credential-path refusals remain visible without a host retry.
   Unpositioned project/scratch `.html`/`.htm` pages stay in the side browser;
   external HTML is source. A primary-folder file is addressed to the
   view as a project-relative path and a sibling-folder file as an absolute one,
   which is also how scratch and attachment files are addressed. An image
   attachment chip whose preview did not load resolves and opens the same
   way; a loaded one opens the transcript image viewer, whose Preview in the
   side panel action opens it as above. A chip whose reference
   matches nothing opens nothing and reports itself. The OS default application
   is no longer what this click does.
  HTTP(S) URLs remain inline text links. Bare URLs preserve balanced parentheses
  in paths, queries, and fragments; an unmatched closing parenthesis wrapping
  the URL in prose stays outside the link. Sentence punctuation immediately
  after a closing URL parenthesis stays outside as well; suffixes such as
  `(draft).html` remain part of the URL. Plain clicks — including markdown
  links, autolinked URLs, inline-code URLs, and remote images — follow the
  persisted Link open destination setting (Work panel browser by default, or
  the system default browser). Right-clicking a link opens a body-level
  context menu with Open in default browser, Open in work panel, and Copy
  link address. Modifier clicks (Ctrl/Cmd/Shift/Alt) continue to open
  externally. Long URL links wrap
  within the plate and keep logical-start alignment instead of inheriting the
  browser's centered button text. They stay part of the selectable message
  text: a drag across the plate selects the URL with its surrounding prose,
  and copying that selection keeps the URL, even though the link is a button
  and chrome buttons are otherwise unselectable.
- Assistant: transparent surface, left-aligned in the transcript column,
  markdown rendered at full content width. That row placement is physical.
  Inside the markdown, paragraphs, lists, headings, and blockquotes use
  `text-align: start` and a majority-script `dir`, so Arabic-only replies
  align to the right even under an inherited `text-align: left`. List
  containers carry the same `dir` so `padding-inline-start` gutters follow
  the list rather than the surrounding paragraph. Workspace file paths in
  that markdown are previewable:
  inline code, markdown links, and bare path tokens (with a known
  extension) complete and open like a chip against every folder of the open
  project (ADR 0263): the resolved file in the bundled
  `pi.file-manager` view (the host `file:` tab without it), a `.html`/`.htm`
  page of the primary folder in the side browser, and nothing plus a report when
  the reference matches no file. Windows absolute paths in Markdown links,
  definitions, local images and bare text retain separators before punctuation
  (e.g. `C:\Users\Alice\.pi-desktop\scratch\demo\report.md`). The visible
  path, click and file menu must agree even when two paths would otherwise
  decode to the same text. Ordinary prose escapes and image access rules are
  unchanged. Local markdown images render
  inline via the same contained data-URL channel, with a chip fallback.
  Each newly mounted message or generated-image gallery reads current bytes
  for mutable file paths, so later replies do not reuse stale images after an
  overwrite or deletion. Inline previews and their viewer share a bounded
  cache within that mounted scope; content-addressed attachment blobs may
  share across scopes. Already mounted images are not live file watchers.
  Inline images with local `file:///` or `file://localhost/` URLs use that
  channel too. The renderer converts the URL to a path before sanitization
  and never loads the file URL directly.
  Right-clicking a loaded inline image offers Copy image (PNG bytes on the
  system clipboard, reported by toast) and Download image (saved under the
  referenced file's name) before the file actions.
- Transcript image viewer: clicking a loaded local Markdown image, a remote
  `http(s)` Markdown image, or a loaded image attachment of a user message
  opens the same modal zoom viewer the image-generation card uses
  (`ImageViewer`, see `docs/spec/03-runtime/21-image-generation.md`). The
  viewer is a lightbox: the image floats, fitted without upscaling, over the
  dimmed and blurred conversation; its actions and close button float at the
  top right, previous/next at the side edges, and the caption (name and
  position) with the zoom controls at the bottom. A click anywhere outside
  the image and the controls closes the viewer; a click on the image does
  not. The image is a `role="button"` with its alt text (else its file name)
  as the accessible name; Enter or Space opens the viewer, Escape closes it,
  and focus returns to the image or attachment chip that opened it.
  Previous/next and the arrow keys cover the images of the same message in
  document order. A click on an image wrapped in a Markdown link opens the
  viewer without following that link. The gallery includes the inline images
  of one assistant message or the image attachments of one user message.
  A local image keeps every
  viewer action — Preview in the side panel (the previous click target),
  Show in folder, Copy image, Download, and Cmd/Ctrl+C. A remote image is
  displayed only: its toolbar offers Open in browser, which follows the
  configured link target exactly as the old click did, and no copy,
  download, or reveal, because the renderer CSP cannot fetch remote bytes
  and the main process does not fetch them either. A remote image is
  clickable only while the session may use local tools, as before. An
  image that did not load keeps its file chip, which still opens the file.
  Markdown outside a transcript message (file previews, plan history,
  delegate answers) keeps the direct open behavior.
  Unprefixed relative paths
  resolve from the workspace root; `./` and `../` resolve from the workspace
  root in chat, and from the viewed file's directory when previewing a
  markdown document in the files tab. Parent escapes stay inert.
- Thinking: separate lightweight disclosure above the answer with no card
  background or outer border. Its Sparkles/chevron trigger uses secondary text,
  and the expanded markdown is indented by a subtle theme-token left rule. It
  is never concatenated into answer markdown.
- User messages default to a six-line preview with a bottom fade and a
  centered text-and-chevron toggle. Within 1,024 UTF-16 units, measure at the
  rendered width and font and omit the toggle for six or fewer lines.
  For longer bodies, mount at most 1,024 units while folded and always offer
  expansion. Count the entire body across paragraphs, including extra length
  from resolved mention labels. Preserve surrogate pairs and avoid creating
  links from partial targets. Expansion and search reveal the full text.
  The choice stays local to the renderer. Selection covers mounted text.
  Message copy and editing retain their original full-text sources.
- Hover actions: quiet icon-only action chips under the bubble — Copy on idle
  assistant turns; Fork and Regenerate on completed assistant turns; Edit and
  Delete on user turns. A streaming assistant turn omits its Copy action until
  the response settles. Assistant rows expose neither Delete nor Edit. Chips
  render the glyph
  alone: the label is carried by `aria-label` plus a themed hover/focus
  tooltip 8px above the chip (compact raised shadow, not the composer glow),
  never as visible caption text (D137). Right-aligned
  for user turns, left-aligned for
  assistant turns; visible on hover/focus-within. Regenerate truncates the
  durable transcript to the nearest preceding user prompt and re-runs that turn
  in place; the discarded answer, following messages, and retained artifacts
  are removed and cannot be restored. Before the action runs, a confirmation
  dialog names that permanent loss and offers Cancel and Remove and continue.
  Right-clicking a user message or
  an assistant turn opens the same action vocabulary as a body-level
  pointer-anchored menu (Copy, Select text, and the row's own Edit / Delete /
  Regenerate / Branch items). Right-clicking empty transcript
  space, a system row, or a permission/outcome card opens a conversation
  menu: Copy conversation, Select conversation text, Scroll to top, Jump to
  latest. Quote, Annotate, and Open side chat stay retired (ADR 0268). A
  streaming or empty assistant turn that would produce no items opens
  nothing. Copy on a speaking-turn menu writes the live selection in that
  turn captured when the menu opened; a collapsed caret, or a selection
  outside the row, falls back to the whole turn. In the active local session,
  a non-empty selection inside a message bubble can also show items from
  opted-in plugin views. Items use the view's localized title and host-drawn
  icon. Choosing an item opens its work-panel view and gives it only the
  selected text and session ID.
  Copy conversation reads the complete session on demand, including unloaded
  history and untruncated message text, and preserves the visible in-flight
  tail. It does not change the reading window or scroll position. A failed
  read reports an error without copying partial history. Copying from the
  menu reports through the toast host because the surface closes as soon
  as the item runs.
  Fork creates and activates an independent session whose snapshot ends at the
  selected assistant response, requires an idle source, and leaves that
  source's transcript, live runtime, and provider cache state untouched (D134).
  Opening a user-message editor must hydrate canonical history before seeding the
  draft when the loaded transcript is partial or display-limited. Never seed an
  editable draft from clipped display text. Failed reads keep the editor closed
  and show an error; stale reads after navigation or a new turn cannot open it.
  Slash invocations still seed their original typed command.
  Edit belongs to the user turn: it swaps the prompt bubble for a focused
  composer-radius editor filled with `--ds-tile-deep` (the same 8% mix as a
  user bubble) so it stays distinct from the pane without an outer shadow.
  Transcript rows paint-contain and the scroller clips overflow, so a
  composer lift would be cut off at the plate edges (D297: in-flow surfaces
  use tone, not stroke). Focus paints an inset 2px accent ring. The textarea
  is unboxed inside that plate; localized Retry and Cancel sit in a 28px footer
  (Escape cancels, Cmd/Ctrl+Enter retries; both shortcuts are ignored during
  IME composition, preserving the draft; slash turns seed the typed
  `command` form so retrying re-expands the template). Opening it widens the
  user column to the assistant reading width and hides the action toolbar.
  Retry opens the same destructive-resend confirmation, then runs the
  Regenerate path with the current text in the same session, even when the
  text is unchanged; the replaced prompt and its whole answer tail are
  discarded permanently (D274).
- Tool-mediated assistant output uses one visual turn from the preceding user
  message to the next user message. Intermediate provider message boundaries
  remain visible as ordered markdown fragments around activity disclosures but
  do not create additional meta rows or action toolbars. The single Copy action
  copies all contentful fragments in order; Fork and Regenerate target the last
  contentful fragment so existing durable transcript semantics remain intact
  (D157).
- A visual request groups automatic BashOutput and TaskReport stages by explicit
  source, never by the nearest user message. Preserve the original stage order,
  errors, tools and final answer across intervening questions, checkpoints and
  pagination. Missing or mixed sources retain separate execution groups. Only
  waiting or active groups remain live. The request clock spans the earliest
  reliable start to the latest end including waits, not summed parallel work.
  Model throughput uses settled output over response time, deduplicated by
  physical operation. Prefer atomic timings, use non-overlapping complete
  rollups for missing timings and omit rates with incomplete coverage. Preserve
  legacy subscription attribution in both capsule and context inspector.
  Keep unattributed historical spend and unknown pricing.
- Assistant meta: optional model badge under the answer, followed immediately
  by the turn usage capsule whenever that completed visual turn has usage. A
  completed turn with only activity rows (reasoning or hosted search) or only
  filtered-out assistant replies that recorded usage or timing (such as a
  replay placeholder with empty text) and no prose still shows the meta row,
  using the turn's latest model and usage. The
  capsule always shows the turn's average generation speed and compact total
  tokens. Hover for 100 ms or focus to inspect the exact total. A 160 ms
  entrance rises from the capsule, with its lower edge anchored 8 px above
  the trigger. Cap height, scroll internally and keep the heading visible;
  prefer below only if less than 152 px is available above and below is larger.
  Group read, uncached and written tokens under input. Use all three for the
  cache-share bar. Split output only when reasoning is known. Preserve reported
  zeroes. The total is `input + output + cacheRead + cacheWrite` summed
  across the visual turn's assistant messages, including reasoning-only
  intermediate replies rendered as activity rows and filtered-out assistant
  replies carrying usage or timing (each message counted once); `output`
  already carries the
  reasoning tokens, so `reasoningTokens` is never added again, and subagent
  spend is not included (D103). The model-call row is a click toggled
  disclosure: hover never expands it, and activation opens or closes it
  (expanding in 150 ms, staying open until activated again). Show
  observed call count, elapsed request time, total output divided by total
  request time including wait, per-call speed extrema, first-token mean/range
  and stop-reason counts. Missing call data falls back to legacy capsule
  throughput, not invented samples. When pay-as-you-go requests in the turn have a price, the
  capsule appends the turn cost after the total and its accessible name ends
  with it; the popover then adds a cost row and a one-line explanation
  (provider-billed, catalog estimate, lower bound, or subscription). Turns with
  no price, or served only by a subscription account, show no inline cost. No
  meta row, and therefore no capsule, renders while the
  turn is streaming. The capsule's
  accessible name states the speed and total and that activating it shows the
  breakdown. The popover portals to the document body, clamps to the
  conversation pane, repositions on scroll, resize, and pane geometry, closes
  on pointer leave after 140 ms grace and 90 ms exit (unless the dialog or trigger has
  keyboard focus), Escape, or an outside pointer press, and disables its
  animations under reduced motion. The compact
  Codex-style context inspector lives in the composer right toolbar,
  immediately left of the model × reasoning chip, and always mirrors the
  newest assistant turn that reported usage (D347). Occupancy, remaining
  capacity and used/window counts use that turn's newest usage-bearing
  assistant message (the last model request), using
  `input + output + cacheRead + cacheWrite` (D355; `output` already carries the
  reasoning tokens, so `reasoningTokens` is never added again). They are not
  the sum of every model call in the visual tool-loop, and this last-request
  occupancy stays deliberately distinct from the capsule's turn aggregate. It
  is hidden until that usage exists. The trigger keeps a small capacity ring beside the
  percentage and omits the redundant `Context` label; the leading figure
  (ring arc, percentage, token label, popover heading, tooltip, and
  `aria-label`) follows `settings.contextUsageDisplay` — `"remaining"`
  (default) or `"used"` — so the ring fills by `remainingRatio` or
  `usedRatio` accordingly. Low capacity changes the semantic color based on
  actual remaining capacity regardless of display mode (`> 30 %` normal
  `--ds-accent`, `> 15 %` and `≤ 30 %` yellow `--ds-caution`, `> 10 %` and
  `≤ 15 %` orange `--ds-warning`, `≤ 10 %` red `--ds-error`), without making
  color the only signal. Do not show remaining-until-compaction counts or
  progress tick marks. Only for a reduced model window, mark the model chip
  and show the percentage, original ceiling and effective window in details.
  Show the trigger line for enabled built-in compaction strategies and warn
  when the next request is due for compaction. Uncapped details omit it.
  Clicking the trigger (or activating it from the keyboard) toggles a
  non-modal panel whose heading follows the same display-mode figure,
  followed by used/window counts, a capacity bar, turn total and speed, a cost
  row, and the elapsed session time. The cost row shows the newest turn's cost
  and the whole-session total; the session figure is read from Host
  (`session/usageCost`) only while the panel is open, refreshes in place when
  another request is billed, and never shows another session's figure. Cost
  wording is shared with the capsule: a provider-billed amount reads plainly,
  a catalog estimate is prefixed `≈`, a total that omits unpriced requests is
  prefixed `≥`, and usage on a subscription account (OAuth sign-in, or Kimi
  Coding) reads "Subscription" with its API-price equivalent in the tooltip and
  is never added to the pay-as-you-go amount. A scope with nothing to price is
  left out. Four compact timing rows show request-to-first-response wait,
  streamed model response time (thinking plus answer), top-level tool execution
  time, and the remaining "other" session time, each with its share of the
  session span. The shares are apportioned by largest remainder so the rows add
  up to 100%, and the session-total row shows `100%` beside its duration once
  earlier history has loaded and the rows close the split. The other-time row
  exists only for that closed split: while history is loading, or when the
  span carries no timing signal (zero elapsed time, or no timed provider wait,
  model response, or tool row), it is omitted and the total keeps no `100%`.
  Network/provider wait and streamed response are separate; parallel top-level
  tools count overlapping time once, and nested delegate timing is excluded. Older messages retain the
  existing response duration for the model row but cannot contribute request
  wait. A scope selector switches the shared token and call breakdown between
  the last request, visual turn and full session (default) without changing
  capacity. Session usage shares the timing history read, counts only settled
  parent messages and deduplicates physical operation IDs across pages.
  Pending history and initial cost reads use the localized loading label,
  not partial session totals. Failed history reads show unavailable. Tool usage is
  compressed into one aggregate row showing tool types, calls, and estimated
  tokens; per-tool rows, share bars, source badges, and the explanatory
  estimate note are intentionally omitted from the default view. Rows below
  the heading share one muted-label / tabular-value rhythm separated by
  spacing; the popover keeps its floating-layer edge and draws no inner
  section rules (D297). Generation speed is a completed-turn value in tokens
  per second and is not updated while a response is streaming. The
  context-window total uses the same effective model window as the agent
  sidecar: a published models.dev `limit.context` replaces a legacy 128k
  generic binding seed, while a non-default per-model Advanced value remains
  explicit. Unknown models use the provider's generic default window. The
  panel is portaled to the document body as a fixed viewport overlay, flips
  above or below the trigger, clamps its horizontal bounds to the
  conversation pane — the work panel's native browser/plugin surfaces
  composite above every renderer layer, so anything crossing the pane's
  right edge would be covered regardless of z-index (D357) — and
  repositions on scroll, window resize, or conversation-pane geometry
  changes (sidebar and work-panel toggle, resize, and entrance animation
  are observed through a pane `ResizeObserver`, since none of them emit
  resize or scroll events) so no clipping ancestor or native surface can
  hide it (D103, D184, D244, D347). When the active session has an
  installed context checkpoint,
  the panel adds one muted summary line for the compaction count and newest
  summary's estimated token cost; the transcript still shows one row per
  compaction (D203).
- Gap: 12px vertical padding between consecutive message rows (denser than
  consumer chat, closer to WorkBuddy task transcript); assistant turns add a
  little extra bottom air so a completed answer separates from the next prompt
- Font: text-base (14px) for body; text-sm (13px) mono for code
- Tool activity: tool-name classification selects a semantic 15px icon;
  `fork`, `fork_agent`, `fork_task`, and `fork_session` use the GitFork branch
  icon instead of the generic tool glyph.

### 8.3a Tool scripts

Group a `codemode` call and its `nestedParentToolCallId` children into one
keyboard-operable disclosure. Match within the same turn only. Leave orphaned
or ambiguous rows visible and keep `Task` lineage separate. Collapsed running
scripts show up to three recent tool names and, for Read/Edit/Write, the target
path. Do not preview arbitrary arguments, output or source. Show a pending
approval only for the matching request; the existing permission card owns it.
Keep counts for distinct confirmed file writes, failures and denials visible
after folding. A stop is not rollback: flag unsettled calls for verification.

Enter on the focused disclosure button toggles it. Keep `aria-expanded` in
sync with the visible content. Expand to show escaped source, normal child
tool or Review cards and script output. Search opens the parent for a matched
child. Preserve image placement, per-call audit records, usage and navigation
when grouping or streaming updates.

### 8.4 States

| State | Appearance |
|---|---|
| Streaming | transparent like a completed turn — no left rail, no reserved inset, no whole-turn `--ds-tile` (D323); content grows. The tile belongs only to a subagent/delegation card (D319) |
| Thinking streaming | disclosure open; answer bubble omitted until answer text exists |
| Complete | transparent full-width markdown; no streaming chrome |
| Error | Compact assistant error card in transcript; localized summary and stable code share one header with the details disclosure; details still opens to redacted provider response, provider/model IDs, and copy action; the card offers localized Continue and accessible Dismiss actions. Dismiss affects renderer-only visibility keyed by message id and preserves the original UiMessage/host transcript. Configuration failures show Open settings. The session-scoped failed-turn recovery card is a fallback for terminal failures without a structured assistant error, so both cards never render for one turn |

### 8.4a Context compaction row

Not a bubble: a full-width divider between transcript rows, drawn after the last
message its checkpoint covers.

- One centered label — how many times the session has compacted — with no
  hairline on either side (D297); the label and its vertical spacing alone
  mark the checkpoint.
- A second muted segment states the summary's estimated token cost, or that no
  summary was generated (the no-summary family).
- `--ds-text-muted` at `--text-2xs` with tabular numerals; the detail segment
  steps up to `--ds-text-secondary`. Margins match the transcript's row rhythm.
- A successful checkpoint with nonblank summary text adds a **View summary**
  button to the same line. A fallback, an unsummarized checkpoint, or a live
  mark whose text has not arrived stays a noninteractive separator. No native
  tooltip duplicates the summary.
- The interactive row is a labelled group. Its button exposes `aria-expanded`
  and `aria-controls`; the labelled panel is hidden until opened. The expanded
  header shows only available token cost, checkpoint time and provider/model.
- Render the read-only summary with the assistant Markdown styles, without
  running diagrams or embedded content. The borderless `--ds-tile` panel has
  `--radius-sm`, no transition, and its own scroll area capped at
  `min(50vh, 420px)`. There is no edit, regenerate or dedicated copy action.

### 8.5 Accessibility

- User: `aria-label="User message"`
- Assistant: `aria-label="Assistant message"`
- Thinking trigger exposes localized Show/Hide labels, `aria-expanded`, and an
  `aria-controls` relationship to the reasoning panel
- Context inspector trigger (composer toolbar) is keyboard focusable, exposes a
  localized remaining percentage and token count, carries `aria-haspopup="dialog"`,
  `aria-expanded`, and an `aria-controls` relationship to the panel, and opens
  the same compact summary on click or keyboard activation; Escape or a click
  outside closes it and returns focus to the trigger
- The inspector panel is portaled to the document body and positioned in
  viewport coordinates, but its horizontal clamp is the conversation pane: the
  work panel's native browser and plugin surfaces composite above every
  renderer layer, so a panel that reached the panel column would be covered
  whatever its z-index. When the pane is narrower than the panel, the popover
  narrows with the pane instead of crossing that edge.
- Timestamps: `aria-label` with full time string, visual shows relative time
- Right-click menus are `role="menu"` with `role="menuitem"` rows, arrow /
  Home / End navigation, Escape / Tab / outside-press / scroll-behind
  dismissal, and an accessible name (`chat.messageMenu` or
  `chat.conversationMenu`). Focus returns to whatever the right-click
  interrupted. While editing a user message, Copy uses the selected draft text
  (or the whole draft if the caret is collapsed), and Select message text selects
  the draft. Saved-message Edit and Delete actions are not offered
  until editing ends.

### 8.6 MVP constraints

- No message reactions
- No edit user message (deferred)
- Copy assistant answer excludes thinking text

### 8.7 Markdown & code rendering (implemented)

Renderer: `apps/desktop/src/components/Markdown.tsx` + `apps/desktop/src/lib/shiki.ts`
+ prose styles under `.prose-chat` / `.code-block` in `styles/prose.css`.

- **Streaming without jank**: runtime content chunks render directly, without a
  second renderer-side typewriter or animation-frame state loop. Source splits
  into top-level blocks via the same remark/GFM/math grammar used for rendering;
  raw source slices preserve CRLF and offsets. Each block renders through a
  memoized `<ReactMarkdown>`. While streaming only the tail block re-parses
  (incremental parsing from the last block boundary); an unclosed math fence
  retains its entire body in that tail, including blank lines. A Mermaid fence stays in the normal source-code presentation
  until its matching closing fence arrives; partial streamed diagrams never
  enter the diagram parser. Splitting is skipped entirely for a message that
  declares a link or footnote definition, wherever it sits: definitions resolve
  across the whole message, and footnotes also number, reuse and back-link
  across it, so the message renders as one parse context and gives up per-block
  memoization for as long as it streams.
- **Bounded large content**: transcript linkification uses one shared per-tree
  budget of 128 Ki UTF-16 code units, at most 512 file candidates and 256
  generated links; one file candidate is at most 512 code units, while URLs
  have their separate 16 Ki candidate limit. Exceeded ranges remain verbatim
  text, and each new conversion starts with a fresh budget. Markdown skips
  synchronous full-source formatting above 128 Ki code units. During streaming,
  an oversized unparsed tail stays verbatim while any trusted stable prefix
  remains formatted; a message above the full-source bound stays verbatim after
  streaming ends. The visible localized notice explains the display downgrade.
  Searchable/copyable source and source offsets continue to use the complete
  message. Smooth text release stops above 32 Ki code units. An unfocused or
  hidden window displays received text immediately, without the blinking
  cursor or intermediate reveal frames. Refocusing resumes smoothing only for
  new text; completion, errors and cancellation still flush immediately. Shiki returns to
  plain text before splitting when code exceeds 100,000 code units, 800 lines,
  or a 2,000-code-unit line; tool output uses the same guard. Tool text blocks
  longer than 32 Ki code units show one UTF-16-safe page at a time, with a
  possible extra code unit where needed to keep a surrogate pair together, and
  localized previous/next controls. A live output follows its latest page until
  the reader navigates away. The tool block's Copy action still copies the full
  result.
- **Plugins**: `remark-gfm` (tables, task lists, strikethrough, autolinks),
  `remark-cjk-friendly/parseOnly` (CJK emphasis adjacent to quotes, brackets
  and punctuation, including `这是**“重点”**。`, without rewriting source or
  changing literal code/escaped markers; shared by splitting and rendering),
  `remark-math` + `rehype-katex` (inline `$…$` or `\(…\)`, display `$$…$$`
  or `\[…\]`). Raw HTML is
  parsed by `rehype-raw`, normalized as described below and constrained by the extended
  `rehype-sanitize` default schema; only the renderer-owned audio/video/source
  additions and the `math-inline`/`math-display` classes on `code` (which keep
  TeX `\[…\]` in display layout) are admitted. KaTeX's Vite-inlined WOFF2 fonts
  are allowed by the renderer's `font-src 'self' data:` CSP directive.
- **Malformed HTML and rendering failures**: A raw name such as `<input.json>`
  or `<video#file>` is not a native control or media element. Recover the name
  from its parser offset, preserve bare placeholders as text, and move any
  children of actual HTML void elements immediately after them, in order.
  All resulting nodes still pass through the same sanitizer. Real GFM task
  checkboxes remain disabled and retain their checked state. If parsing or
  rendering still throws, only that Markdown instance shows a localized notice
  and the full, inert source with its original offsets. A changed source retries
  rich rendering without remounting healthy messages on each streaming update.
- **Copying a formula (D619)**: a selection that covers rendered math reaches
  the clipboard as the TeX it was written in — `$…$` inline, `$$…$$` on its own
  lines, each run widened past any run inside the formula the way a code span's
  fence is, so a formula carrying a literal `$` still reads whole. Inline stays
  the narrow run because an inline formula's TeX can carry a newline, and a
  `$$` run at the start of a line opens a flow block and swallows the
  paragraph. KaTeX paints every formula twice (a MathML tree and a visual one), so
  the platform's own copy wrote both renderings and never the source
  (issue #414). `lib/selection-tex.ts` reads the TeX back out of the MathML
  `annotation` and grows a cut that lands inside a formula to the whole formula;
  `hooks/use-copy-tex.ts` is the single document `copy` listener the shell owns,
  and the transcript's right-click Copy reads the same selection through the
  same module. Only the formulas are rewritten: the reduced clone is read back
  through `Selection.toString()`, the serializer a copy itself runs, and read
  inside the element the selection came from, so the cascade deciding that
  reading is the live one. The prose, lists, tables and code blocks that share
  the selection therefore read exactly as the platform already read them — the
  chrome a copy leaves behind included, whether `base.css` marks it
  `user-select: none` by selector or it is inert only by inheriting the shell's
  default. A selection with no formula in it is left to the platform entirely;
  nothing else is tested, because Chromium raises a copy inside the selection
  it derived the event from, so a whole selection reaches the clipboard as its
  source however deep in it the event was raised. The copy writes one flavour,
  `text/plain`: taking
  the event over drops the platform's `text/html` too, and none is written back
  — the reduced clone is app markup, so it would carry the `user-select: none`
  chrome the text reading drops, and carrying the rendering instead would paste
  every formula twice, KaTeX's stylesheet being the only thing that hides the
  MathML tree. A rich paste target falls back to the plain text.

  Math boundaries remain parseable after copying: touching inline fences get
  one separator, and every prose dollar in the copied text is escaped, together
  with backslash runs that would otherwise escape a fence.
  Annotation whitespace is preserved; widened multiline inline math uses a
  literal `<span>` wrapper to prevent a flow opener when pasted at column zero.
  TeX newlines are not flattened because they can terminate `%` comments.
  The wrapper is Markdown source in `text/plain`, not a `text/html` payload;
  compatibility with external editors that disallow inline HTML is not promised.
  Regression coverage checks both copy entry points and Markdown round trips
  for adjacent formulas, prose dollars on either side, formatting wrappers,
  line/block boundaries, padding, and multiline math including TeX comments.

- **Mermaid diagrams (D165)**: a completed `mermaid` fenced block in assistant
  answer prose renders through the official Mermaid package. The dependency is
  dynamically imported only when a diagram approaches the viewport; Mermaid's
  global theme configuration and render calls are serialized. Diagram source
  is capped at 20,000 characters and graph edges at 500. Strict security,
  protected configuration keys, disabled HTML labels/links, and a second
  DOMPurify SVG-profile pass precede insertion. Unsafe external/media elements,
  `foreignObject`, event-capable links, and URL attributes are removed. Invalid
  or oversized input falls back to a readable source view. The toolbar toggles
  diagram/source and copies the original source. Once rendering succeeds,
  **Copy diagram as SVG** writes a standalone SVG document as clipboard text,
  and **Export diagram as SVG** downloads `diagram.svg` with the same bytes.
  Both actions are disabled while rendering or when no valid SVG is available;
  failures show localized feedback. Export preserves the sanitized SVG,
  viewBox dimensions, and the preview's resolved fonts and colors. Variable-
  dependent CSS rules, inline styles, and presentation attributes are frozen
  from each rendered element's computed style, including nested fallbacks and
  subtree overrides. Only the detached export is modified. Source view hides
  but retains the SVG so copying there uses the same style context, without
  rerunning Mermaid or requiring new host permissions. These actions also appear in host Markdown
  file previews, including README files. Light/dark theme changes re-render the SVG. Thinking prose deliberately keeps `mermaid` fences as
  source code so a collapsed reasoning trace cannot start diagram layout.
- **Syntax highlighting**: Shiki singleton with the JavaScript regex engine
  (no wasm), themes `one-light`/`one-dark-pro` following `data-theme`.
  A coding-focused local catalog exposes 48 canonical grammars plus common
  aliases; each grammar lazy-loads on its first matching fence tag with a
  plain-mono fallback until ready. Tags outside that catalog remain readable
  plain text instead of pulling the full Shiki language distribution into the
  application. The canonical catalog is `astro`, `bat`, `c`, `cpp`, `csharp`,
  `css`, `dart`, `diff`, `docker`, `dotenv`, `go`, `graphql`, `groovy`, `hcl`,
  `html`, `ini`, `java`, `javascript`, `json`, `jsonc`, `jsonl`, `jsx`,
  `kotlin`, `lua`, `make`, `markdown`, `mdx`, `mermaid`, `nginx`, `php`,
  `powershell`, `prisma`, `proto`, `python`, `ruby`, `rust`, `scala`,
  `shellscript`, `sql`, `svelte`, `swift`, `terraform`, `toml`, `tsx`,
  `typescript`, `vue`, `xml`, and `yaml`. Streaming code re-tokenizes only
  changed lines by chaining GrammarState (per-line cache), so per-frame cost
  is constant regardless of block size.
- **Code block chrome**: `.code-block` single-surface card (radius-md-plus,
  no border since D297 — a `--ds-tile` plate; dark `#282c34`, light `#fafafa` — matching One Dark Pro /
  One Light editor bg). Header is transparent (language tag left, copy right);
  body `pre`/`code`/token spans have **no nested background**, so Shiki token
  colors sit on the one card surface. Body text at text-sm-plus /
  leading-relaxed with horizontal scroll and tab-size 2.
- **Prose**: calmer chat density — body at text-base / leading-prose with
  pretty wrapping; heading ramp h1 `text-xl` (no underline since D297) → h2
  `text-lg-plus` → h3 `text-lg` → h4 `text-base-plus` → h5/h6 `text-base`
  secondary; blockquotes are a soft `--ds-tile` plate with no rule (D297);
  hr is pure spacing; lists use quieter markers and flex task
  rows; inline code gets a soft gray tint and no border; tables drop cell
  borders for a `--ds-tile-deep` header and zebra `--ds-tile` rows and wrap
  in `.table-wrap` (rounded shell, header row, even-row wash, hover wash).
  The wrap and table fill the transcript width; cell text wraps
  (`overflow-wrap: anywhere`) so many columns or long tokens do not force a
  horizontal scrollbar. `overflow-x: auto` remains only for unbreakable
  content.
  Display math sits in a subtle inset plate. Thinking prose reuses the same
  hierarchy at text-sm-plus / secondary color.
- **Light theme**: paper-quiet surfaces — links use soft underlined ink
  (not hard black/blue), inline code `#f2f2f2`, fenced code cards use One
  Light `#fafafa` (no nested wash / drop shadow), blockquotes `#f6f6f6`,
  tables on white with `#f3f3f3` header / `#fafafa` zebra. Dark fenced code
  uses One Dark Pro `#282c34`.
- **Links**: plain click previews in the work panel; modified click keeps
  `target="_blank"` so main routes through `shell.openExternal` after the
  http(s)/mailto allowlist (D330); in-window navigation stays blocked.
- **Long transcript behavior**: `.thread-scroll` sets `overflow-anchor: none`
  (pinned-follow owns the scroll position) and paints an opaque
  `background: var(--ds-bg-primary)` on built-in solid themes (restoring
  `background: transparent` + `mask-image` when `[data-plugin-theme]` is
  active). `.message-row` and `.tool-activity-group` use
  `content-visibility: auto` with an intrinsic size so far-offscreen rows skip
  layout and paint, and offscreen Mermaid diagrams defer
  loading and layout until they approach the viewport.
- **Bounded first commit**: activating a session whose history exceeds the
  initial mount budget mounts only the newest entries in that commit, with a
  spacer holding the remaining scroll height, and expands to the steady-state
  window on the next frame. The gate is derived during render from the session
  being painted; deciding it from an effect instead makes the switch mount the
  whole history, discard it, and rebuild it. The bounded commit also raises the
  settle veil (D287): late row heights (Markdown, code blocks,
  `content-visibility` placeholders) are measured under it rather than painted.
- **Bounded mounted history**: the mounted history is a trailing window over the
  loaded history, not all of it. Reaching the top escalates in two stages —
  mount more of what is already loaded, and fetch an older page only once the
  window covers all of it. Both stages add height above the reading position, so
  both take the same pre-paint scroll anchor. The window resets per session, and
  the spacer stays scoped to the first commit: a permanent spacer under the
  steady-state window would make the user scroll a blank viewport to reach the
  growth trigger. `content-visibility` alone does not bound this cost — it skips
  layout and paint for offscreen rows while retaining their React trees, Markdown
  ASTs, and highlighting tokens.
- **Return to latest**: after a completed jump or manual scroll restores follow
  at the bottom of an idle pane, release offscreen history above the most recent
  60 history entries and the tail. A pane hidden while follow is pinned releases
  the same way without waiting for a reveal: it has no layout to measure, so the
  release relies on follow state and the mounted prefix rather than a bottom
  distance. Keep the expanded window while reading, restoring a bookmark,
  navigating, paging, streaming or holding an anchor, including while reading in
  a hidden pane. Selection, focus, editing, media and embedded controls in the
  entries being removed also keep them mounted. The retained entries keep their
  DOM identity. A reading bookmark for a pinned pane records the steady-state
  budget, so a grown window is never restored onto the live tail. The loaded
  messages and pagination cursor remain available for another ascent.
- **Minimap describes mounted rows**: the minimap resolves a click by finding the
  marker's `data-minimap-id` node inside the scroller, so its message markers are
  built from the mounted entries. Built from every loaded message while the window
  withholds older rows, it would draw dashes whose click target does not exist.
- **Withheld history is stated, not hidden** (D269): message dashes stay
  mounted-only, and everything above the window is represented by one dotted
  continuation control that triggers the same escalation. Without it the rail
  disappeared exactly when navigation was most needed — a bounded tail holding a
  single tool-heavy turn has fewer than two markers and often does not overflow.
- **History advances on boundary visibility** (D269): the top loading row is
  observed inside the scroller with the same near-top threshold the scroll handler
  uses. An underfilled tail page, a page whose fetched rows all land outside the
  mounted window, and a window transition can leave `scrollTop` untouched, so a
  scroll-only trigger could never fire again. A collapsed scroller and a pinned
  overflowing transcript whose `scrollTop` has been reset to 0 are not treated as
  "at the top", so opening or revealing a session cannot page back to the start.
- **Minimap hover cost**: dash magnification is applied by writing a custom
  property per dash, and dash centers are measured in a separate read-only pass.
  Reading a dash's geometry inside the same loop that writes to it forces one
  synchronous layout per dash on every hover frame. The measurement is refreshed
  when the marker set changes and whenever the rail's own box resizes: the rail's
  height derives from `--composer-dock-height`, which the composer republishes as
  its draft grows, so dashes move without a marker change or a window resize.

#### Markdown table actions

Every rendered Markdown table has its own compact toolbar: Copy as Markdown,
Download as CSV, and Expand table. Copy preserves inline Markdown and column
alignment and produces a standalone table even inside a quote or list. CSV
contains the displayed cell text, UTF-8 with BOM, quoted fields, and CRLF rows;
quotes and cell line breaks are escaped, and formula-leading nonnumeric cells
are exported as text. Clipboard failures produce an error toast.

The expanded view uses a modal dialog with the existing theme tokens, a scrollable
table with visible scrollbars whenever either axis overflows, opaque sticky
headers, and copy/download controls. Columns retain
readable minimum widths; narrow previews scroll horizontally instead of crushing
short labels. It follows streamed rows,
contains keyboard focus, closes with Escape or Close, and restores focus to its
trigger. Native work-panel surfaces remain hidden while the modal is open.
Tables retain their existing inline layout and link/file actions. No editing,
sorting, new settings, persistence, or host protocol is introduced.

---

## 9. ToolCallRow

### 9.1 Purpose

Lightweight inline disclosure row showing a semantic tool action, its primary
argument hint, status, and a readable rendering of the result. It follows D071
and is intentionally not an elevated card.

The turn's process is one disclosure. With `fully-folded` (the default), one
contiguous tool/search/thinking segment between ordinary progress paragraphs
becomes an ordinary processing group only when it has two or more visible items
under the current thinking preference, and `Bash`/run aliases stay inside their
group. With `command-first`, the groups remain but each `Bash`/run alias renders
as its own row beside them, and a progress message or command ends a group. A singleton uses its item disclosure directly, and Task topology
keeps its existing container. A Bash-only turn still has its one disclosure.
Current or still-running groups start open. Untouched settled groups fold
regardless of size or thinking visibility. No item payload opens itself, except the display mode's
Thinking default: a tool, hosted-search or plan row stays a header row until the
user opens it, whichever item of the group it is, including a Bash row whose
detail stays closed until opened.

The group header shows `Processing · 12s` while active or `Processed for 12s`
after completion, plus bounded item and issue counts. Expanding it reveals the
ordered activity rows and their independent result disclosures. A failed child
remains an error on its own ToolCallRow but does not make the group or whole turn
terminally failed; terminal agent errors remain owned by the assistant error or
TurnOutcomeCard surface. A user action on a group, item, or collapse rail claims
that level and its containing group without toggling them, so streaming and completion
never reverse the chosen state or close around focused/selected content.
Elapsed labels use compact automatically carried units: seconds below one
minute, minutes plus seconds below one hour, and hours plus minutes (and
seconds when non-zero) from one hour onward. Zero-value units are omitted, so
`90m` is rendered as `1h 30m`.

### 9.2 Anatomy

```text
[sparkle] Processing · 12s  3 steps                 [›]
          ├─ [file] Read /src/foo.ts        [›]
          ├─ [search] Searched TODO  24 matches   [›]
          └─ [terminal] Ran pnpm test  exit 1  • Failed  [copy] [›]
             3 passing
             1 failing
```

- The leading Lucide icon reflects the action type: file, folder, search,
  edit, terminal, web, or generic tool.
- A multi-item group header owns elapsed time plus item and issue counts and stays
  in the transcript after completion. Only current or still-running groups
  start open, independently of thinking visibility. A singleton has no group header.
- Tool/search payloads stay collapsed until the user opens them; no tool/search
  row auto-opens, so a final thinking item never selects an earlier tool. With
  `Show thinking` on, streaming reasoning starts expanded in every display mode
  and finished reasoning follows `Auto-fold finished thinking`.
- `Bash` and run rows are revealed by the turn's process disclosure. In
  `fully-folded` they sit inside their group; in `command-first` they sit at its
  top level beside the groups with adjacent rows separate. They are never
  siblings of the turn's process, and their details stay closed until opened.
- The processing group spans the full available assistant column, so expanded
  result details keep a usable width even when the header or payload is short.
- The visible label is a natural-language action (`Read`, `Ran`, `Searched`),
  not the raw function name. Running actions use the progressive form.
- The primary argument is a clamped single-line monospace hint.
- Result chips follow the hint: exit code (error hue), match/file counts,
  replacement count, Write byte size, Read line count plus its 1-based closed
  line range (`{lineCount},L{offset+1}-L{offset+lineCount}`), `truncated`, and
  `scratch`. Read uses `offset` and `lineCount` from the returned window rather
  than `fileBytes`; if those fields are unavailable, it omits the read-size
  chip instead of presenting the whole-file size as the amount read. A
  successful exit earns no chip — the row status already says so. The
  `truncated` chip follows `details.truncated` and therefore appears only when
  this result was cut short, not when a Read window of a longer file was filled
  (D306).
- Live activity remains in the processing group, its latest row, or the
  dedicated runtime indicator; no additional status capsule is rendered.
  Long paths remain in the row summary and are ellipsized.
- The disclosure chevron is quiet until hover/focus or expansion.
- A `run` row's head carries two more controls than the others, because its
  command lives only there (D226, §9.10): the outcome with a toned dot, and a
  copy control beside the chevron. That outcome comes from the exit code the
  shell reported, not from the status of the call that carried it (D227).

### 9.3 Expanded blocks

The expanded body is a list of labeled blocks, never a JSON dump (D192). The
pi-ai result envelope carries the structured payload in `details` and repeats it
as text for the model; only the structured half is rendered, so no byte appears
twice.

| Tool | Blocks |
|---|---|
| Read | `File content` — syntax highlighted from the file extension |
| Write | `Written content` — highlighted from the target extension |
| Edit | `Changes` — compact diff, only when no ReviewChangeCard owns one |
| Bash | `Output`, `Errors` (error hue), unframed and unlabelled (D227, §9.10); empty channels omitted. The command stays in the head; a PermissionCard, which has no head, still shows it as `Command` (shell) |
| Glob | `Files` — clickable workspace paths |
| Grep | `Matches` — grouped by file with a `line` gutter and clickable path headings for `outputMode: content`; a clickable path list for `filesWithMatches`; `path` → hit count fields for `count` |
| any host `notice` | `Note` — neutral, after the blocks it qualifies (search scoping, clipped long lines, Read window) |
| any failure | `Error` — message plus code, listed first |
| unmapped payload | scalar entries as label/value fields; long or multi-line strings as their own labeled block; nested objects as JSON |

- Arguments appear as an `Input` field block only when the result blocks did not
  already carry them, or for opaque tools (`use`, `fork`, `fetch`) whose
  arguments are the interesting part. The argument already shown as the row hint
  is not repeated, and a command withheld from the body never returns as one:
  a run that printed nothing opens on an empty body, not on its arguments.
- Every block exposes a compact copy action that copies the full payload, not
  the visible slice.

### 9.4 Layout

- Outer row: transparent, borderless, shadowless, approximately 24px high
- Icon: 15–16px; disclosure chevron: 12px
- Header gap: 4px; expanded tool-call details align with the row's own content
  start and do not add a second horizontal inset. The collapse rail remains
  available beside the expanded body. Thinking disclosures and subagent
  topology nodes retain their dedicated hierarchy insets.
- Chips: monospace `--text-2xs`, `--ds-tile-deep` fill (no border, D297), error hue for exit codes
- Code, file list, match list and field blocks: `font-mono text-sm`,
  independently copyable, capped at 260px with internal scrolling
- File-list paths are block-level, start-aligned rows (same box as Grep path
  headings). A full-width `<button>` must not justify the path's characters
  across the block.
- Diff blocks reuse the review card's `.diff-line` rails
- Only expanded content receives an inset surface and subtle border

### 9.5 States

| State | Header treatment | Expanded content |
|---|---|---|
| Running | Progressive action with readable text and a pulsing marker; a `run` row also shows its spinner and pulses the status dot beside `Working…` | The active multi-item group opens; no tool/search payload opens itself, except the display mode's Thinking default; live thinking follows its own indicator/disclosure policy |
| Success | Past-tense action + result chips; no green success badge, except a `run` row's dot and `Done` | Result blocks, then arguments if not already shown; group folding follows the settings and live activity rules above, and manual group and item choices are retained |
| Error | Past-tense action + compact danger status; details remain collapsed by default and open only on user request. A `run` row is in this state whenever its command exited nonzero, whatever the call reported (D227) | Error note first, then arguments |
| Denied | Muted `Denied` status; payload remains closed until requested | Permission result when available |

### 9.6 Interactions

- Click the row: expand/collapse only that result payload. Tool/search payloads
  start closed. No tool/search payload opens itself, so the row the user opens is
  the only expanded one; failed and denied rows behave the same. Thinking rows
  follow the display mode's default described above.
- A file path that a row or its result names is a link, not decoration: clicking
  the summary path of a `Read`, `Write`, `Edit`, or `fetch` row, or a path in a
  result's file list or match groups, completes the reference through the same
  opener a chat chip uses (`pi-desktop/fs/resolveRef`) and opens where it
  resolved — local project, scratch and attachment files prefer the bundled
  `pi.file-manager` view with source-position/MIME support and host fallback;
  unpositioned project/scratch HTML pages stay in the side browser (ADR 0262,
  ADR 0263). Such a click opens the file instead of toggling the row's
  disclosure, and a reference that matches nothing reports itself without
  opening a panel. A tool surface picks no destination of its own.
- Click the processing header: expand/collapse only that ordered activity list.
  Active groups stay open; untouched settled groups fold. Opening a group does not expand every item, and sibling
  groups remain independent.
- Click or keyboard-activate the left rule beside expanded thinking, tool details,
  delegated work, or processing steps: collapse that owning disclosure without
  changing adjacent expansion state. Item interaction also claims its containing
  group as user-owned without toggling it; automatic stream or completion
  transitions never reverse those states.
- A failed child row remains error-hued and reports its failure in the row header,
  but its payload is not auto-expanded. The containing group settles as
  `Processed for {elapsed}` with an issue count even when a later tool recovered.
  Expansion uses a short height/opacity transition and keeps collapsed content inert.
- Running updates replace the latest partial output in place. Bash's cumulative
  `details.output` partial result is rendered through the stdout channel, while
  the completed `details.stdout` value wins when both are present. Blocks are
  built on expansion only and unchanged rows are memoized, so collapsed rows do
  not parse or rerender on streaming ticks.
- Results are presented before arguments so the primary result has higher
  information priority.
- File paths and Grep hit headings open in the work panel when they resolve
  under the workspace root; paths outside it stay plain text.
- Host truncation markers remain visible and cannot be bypassed by expansion.
  Rendered lists and diffs are capped and report the hidden remainder.
- Syntax highlighting is skipped above 100 KB or 800 lines.

### 9.7 Accessibility

- `role="region"` with `aria-label="Tool call: {toolName}"`
- Status announced through localized `aria-label` text
- Expand/collapse: `aria-expanded` + `aria-controls`
- Expanded-content left-rule collapse controls are native buttons with a
  localized accessible name and a visible keyboard focus ring.
- Copy actions carry `aria-label="Copy {block label}"`
- Keyboard focus uses the standard inset focus ring

### 9.8 MVP constraints

- No word-level diff refinement; the Edit diff is line-based
- No cross-row activity grouping until turn boundaries are available to the
  transcript component

### 9.9 Delegation cards and fan-out topology (D201, D265, D268, D271, D302, D319, D323, ADR 0062)

With **Single rows**, one compact card per `Task` shows the avatar, status,
resolved model and description. The card opens the delegate's Work panel record
instead of expanding tool output inline. It remains after settlement; Stop is
available only while stoppable. Neither style attaches a bar to the composer.
Switching styles does not change tool history or the Work panel record.

With the default **Topology** style, a `Task` call is a delegation node, not a compact tool
row — one delegation reads the same as a fan-out (D265). The node names the
delegate it ran, taken from the rows it produced or, before any arrived, from
the call's own `agent` argument, and carries the call's short `description`. The
resolved model id is shown immediately after the delegate name, from the
structured `Task` result details.

The topology node is width-aware at every panel size. Its title may occupy up
to two lines, its description is clamped to two readable lines, and its step
summary can wrap rather than forcing the user to resize the divider. Complete
descriptions remain available through the node's accessible name/hover title;
the node and its live process never create horizontal overflow.

Topology connectors use actual card centers rather than fixed pixel offsets.
Per-card vertical stem segments join across the list gap and terminate at the
first/last branch. The narrow-layout incoming connector shares the stem's axis,
including a single-worker topology. Variable card heights do not leave dangling
stem tails or detached branches.

An accepted steering message creates a new visual reply without ending the
parent runtime turn. Earlier delegation cards in that running turn keep their
live status and Stop controls across steering replies and compaction dividers.
A new ordinary user turn, parent settlement, or history reading ends that live
projection; terminal Task snapshots still take precedence.

The lifecycle rows (`TaskWait`/`TaskList`/`TaskStop`) stay compact tool rows —
they are not topology nodes and must not inflate the subagent counts — but they
are presented as subagent rows rather than as generic tool calls (D269). A
lifecycle row is called with delegation ids, which read as bare UUIDs, so it
never summarizes from its own arguments:

```text
└─ [bot] Waited for subagents  2 subagents  explorer, fixer   Failed  [›]
   ├─ Notice
   │  ## explorer (d1) — completed …
   └─ Details
      explorer     completed · 3s · 6 turns
      fixer        failed
```

- **Its summary is the roster it reports on**, by agent name, read from
  `details.delegations[]` (`TaskWait`/`TaskList`) or `details.stopped[]`
  (`TaskStop`). A repeated agent is counted (`explorer ×2`) rather than listed
  twice, and a subagent count chip sits beside the label.
- **Its status badge rolls up that roster** using the same
  `chat.subagentStatus.*` vocabulary as a topology node: anything still running
  keeps the row running, a `failed`/`denied` member outranks a completed
  sibling, and otherwise a non-completed member (truncated, timed out, stopped)
  is surfaced ahead of `completed`.
- **Its label names the action on subagents**, not "Delegated": only `Task`
  delegates. The row carries the `delegate` bot icon in the subagent accent so
  it scans as belonging with the card it reports on.
- **Its body is the roster as a named table**, one line per subagent with status,
  runtime and turns, led by the joined reports as a notice — never the raw
  `delegations[]` JSON. A lifecycle row has no brief of its own, so the ids it
  was called with do not reappear as an argument block.

```text
[flow] Subagent completed   1 subagent · 1/1 finished · 40s        [›]
  ┌────────────────┐    ┌───────────────────────────────────────────┐
  │ (◎) Main agent │────│ [bot] code-reviewer  claude-sonnet-4-5 · Completed · 32s │
  │ Coordinating 1 │    │ check the store diff                      │
  │ delegated task │    │ 3 steps                                   │
  └────────────────┘    └───────────────────────────────────────────┘
```

Clicking a topology node opens a dedicated `subagent` tab in the work panel —
the same tab strip that hosts Review, files, and plugin views — instead of
expanding the transcript. Re-opening the same delegation activates its tab;
parallel delegates coexist as independent tabs. The tab renders the delegation
as a conversation:

```text
┌──────────────────────────────────────────────┐
│ [bot] [code-reviewer] [✕]  [bot] [explorer#2] [✕]   [+] ⤢ │
├──────────────────────────────────────────────┤
│                    ┌──────────────────────┐ │
│                    │ Review the changes   │ │
│                    │ in src/stores.       │ │
│                    └──────────────────────┘ │
│ ● Thinking …                                │
│ ● Read store.ts                             │
│ The store diff looks consistent. …          │
│                    ┌──────────────────────┐ │
│                    │ Now check the tests. │ │
│                    └──────────────────────┘ │
│ ● Edit composer.tsx                         │
├──────────────────────────────────────────────┤
│ [ Subagents are driven by the main agent… ] │
└──────────────────────────────────────────────┘
```

- Every `Task` call in the resume chain starts its own turn: the task prompt
  is a user bubble, followed by the shared assistant process and answer.
  Settings → Conversation controls the same two layouts, thinking visibility,
  and automatic folding as in MainChat. A turn has at most one outer process,
  activity groups where the selected layout allows them, and individual tool
  and thinking details. The final answer stays outside the process. Search
  reveals the matching levels; manual choices are scoped to each tab and session.
   Task bubbles and assistant replies reflow within the available panel width
   when resized or maximized. Short Task bubbles stay compact; longer Task
   prompts use the same six-line preview as user messages.
- The footer reuses the main composer shell with a localized read-only notice.
  The latest Task’s recorded model and thinking level are passive labels,
  omitted when unknown. There is no editor, send path, composer slot, or mode,
  permission, or model picker. A running delegate can still be stopped without
  stopping the parent or any other delegate.
- Tab labels carry the agent name captured when the tab opened, with a
  strip-order `#n` suffix when the same name occurs more than once; a
  localization fallback covers a delegate with no name.
- Tabs are never opened automatically when a delegate starts. They persist
  after the delegate settles until the user closes them and are scoped to
  their session like every other tab.
- The conversation is re-found from the session's live/retained messages, so
  streaming rows keep arriving in the open tab while the delegate runs.
- A delegation whose Task calls are missing renders a localized unavailable
  state. Delegation rows remain excluded from the parent turn stream and
  minimap.

- Runs are rebuilt from the message list on every render, so group memoization
  compares them by row identity and length rather than by object identity —
  otherwise a streaming delegate would freeze at its first row.
- Every `Task` call in an activity group becomes one full-width delegation card
  rather than a compact tool row, a lone delegation included (D265). Its header
  presents aggregate state, the number of subagents, the settled/total count and
  elapsed time; it keeps the standard disclosure caret. The aggregate state is
  count-aware, so a single delegation is not announced in the plural.
- **The card contains only those `Task` calls** (D319). Consecutive `Task`
  starts stay in one topology group so a fan-out still reads as one card.
  Parent thinking, workspace tools (`Read`/`Grep`/`Bash`/…), and lifecycle rows
  (`TaskWait`/`TaskList`/`TaskStop`) are a separate processing group — before
  the card, after it, or both — so the parent's own work is not painted as
  subagent work. The tile, the “Subagent working” header, and the topology
  canvas belong only to that Task group. The parent turn itself stays
  transparent while streaming — no whole-turn tile wrapping thinking, tools, or
  answer fragments (D323). The card keeps 16px inset from its
  tile edge so the graph and any leftover rows do not sit on the border.- Runs are rebuilt from the message list on every render, so group memoization
  compares them by row identity and length rather than by object identity —
  otherwise a streaming delegate would freeze at its first row.
- Every `Task` call in an activity group becomes one full-width delegation card
  rather than a compact tool row, a lone delegation included (D265). Its header
  presents aggregate state, the number of subagents, the settled/total count and
  elapsed time; it keeps the standard disclosure caret. The aggregate state is
  count-aware, so a single delegation is not announced in the plural.
- **The card contains only those `Task` calls** (D319). Consecutive `Task`
  starts stay in one topology group so a fan-out still reads as one card.
  Parent thinking, workspace tools (`Read`/`Grep`/`Bash`/…), and lifecycle rows
  (`TaskWait`/`TaskList`/`TaskStop`) are a separate processing group — before
  the card, after it, or both — so the parent's own work is not painted as
  subagent work. The tile, the “Subagent working” header, and the topology
  canvas belong only to that Task group. The parent turn itself stays
  transparent while streaming — no whole-turn tile wrapping thinking, tools, or
  answer fragments (D323). The card keeps 16px inset from its
  tile edge so the graph and any leftover rows do not sit on the border.
- A delegate's terminal Task snapshot updates its topology node, settled count,
  elapsed time, and open detail dock immediately, even while siblings or the
  parent remain active. A completed delegate is green and stops spinning.
  Terminal Task state takes precedence over older lifecycle polling snapshots
  that still say `running`; the same outcome survives transcript reload.
- A topology group stays live — open once, ticking elapsed, labelled working —
  while any of *its* delegates is still running, even when the parent has
  already moved on to a later processing group in the same turn. Elapsed time
  uses that card's own delegation `startedAt`/`completedAt`, not the immediate
  `Task` tool-call duration and not a later fan-out in the same turn. After
  the parent turn has ended, leftover `running` nodes reconstruct as
  `aborted` (the runtime aborts them at run end) unless a `TaskStop` row
  already marked them `stopped`. `TaskStop`'s `details.stopped[]` is a
  lifecycle status source, same as `TaskWait`/`TaskList` `delegations[]`; a
  snapshot that still says `running` is presented as `stopped`. A finished
  session therefore never keeps a live “Subagent working” card.
- The brief spawn window before a delegate settles is presented as a creating
  state rather than a generic running one. Because the parent `Task` returns
  its structured handle (`delegationId`, `startedAt`) only at its own
  `tool_end` (ADR 0089), a `Task` row that is `running` with no delegation
  payload is identified as still being created: its node and dock badge read
  `chat.subagentCreating` (“Starting subagent…”), the status icon pulses in
  the subagent accent, and the elapsed clock ticks from the call's own
  `createdAt` instead of waiting for the handle — so the creation phase never
  reads as stalled. Once the result arrives the node transitions to the normal
  `running` presentation and continues from its real `startedAt`.
- The expanded card renders a low-noise dotted canvas with one main-agent root
  connected to the `Task` nodes in parent-row order. The runtime exposes no
  delegate dependencies and forbids nested `Task`, so the renderer must not
  invent delegate-to-delegate edges or a downstream summary node.
- Each node shows the definition name, effective model id, short description,
  explicit outcome, runtime duration and step count. The duration uses the
  delegation registry's
  `startedAt`/`completedAt` timestamps (and ticks live while the node is
  running), not the immediate `Task` tool-call duration, and uses the same
  automatically carried `h`/`m`/`s` format as the processing-group header.
  Outcome prefers the
  structured `Task` result
  (`completed`, `truncated`, `timed_out`, `aborted`, `stopped`, `failed`) and falls back to transport
  state (`running`, `error`, `denied`, `success`). Clicking the node expands the
  existing brief/report/counters and nested rows; the report remains printed
  exactly once.
- Stop controls follow a clear three-tier scope:
  - **Single-item Stop** (TaskDock `Subagents`/`Tasks` rows, topology node, and
    `SubagentTranscriptTab`): stops only that subagent or Bash task and reports
    `stopped` automatically to the main AI.
  - **Group-header `Stop all subagents`** (topology card header): stops all
    running subagents for the current session without aborting the parent turn.
  - **Composer `Stop` vs `Stop all`**: `Stop` sends `agent.abort({ scope: "turn" })`
    (aborts only the main turn; running subagents, background Bash, and subagent
    permission prompts stay alive). Secondary `Stop all` appears only when the
    session has running subagents or background Bash tasks and sends
    `agent.abort({ scope: "all" })` (aborts the main turn, stops all running
    subagents and background Bash for the session, and suppresses all pending
    auto-deliveries).
  Pending cancellation disables duplicate submission and reads Stopping;
  terminal nodes have no Stop action. Existing output remains readable,
  including partial output from stopped delegates.
- A topology that first appears while the turn is active opens once so progress
  is visible, then closes when its activity settles if the user has not
  interacted with the card. Reloaded history remains collapsed by default. A
  user click on the card header or its collapse rail owns the card disclosure;
  later lifecycle updates never reverse that choice. The header and every node
  are keyboard disclosures with `aria-expanded`/`aria-controls`; status is
  written in text and reinforced visually rather than conveyed by color alone.
  At narrow chat widths the graph becomes a vertical flow without horizontal
  page overflow.

### 9.10 A run row's command lives in its head (D226)

A `run` row is the one row whose primary argument is the whole point of the
call. Its head already prints that command, so the body opens on the output
rather than on a `Command` block repeating what the reader just read. The two
things the body no longer offers move up into the head.

```text
└─ [terminal] Ran  pnpm test  exit 1   • Failed  [copy] [›]
   desktop test 648 tests
   1 failing: run head keeps its caret
```

- **The command appears once.** The body of a `run` row holds `Output`, `Errors`
  and any host `notice` — never the command. A PermissionCard has no head of its
  own, so it keeps showing the command it is asking about.
- **Copy sits beside the chevron** and yields the command as it was written,
  including newlines the one-line head hint had to squeeze out.
- **The body is the output, unframed** (D227). A `run` row's blocks drop their
  heading and their card — no border, no fill, no per-block copy button — so the
  expanded row reads like the terminal the text came from. The 260px height cap
  and its scroll stay: a long build must not bury the transcript. `Errors` keeps
  its tint, and each channel's name is carried for assistive technology in place
  of the heading that used to name it.
- **Streaming keeps one stdout channel.** While Bash is running, the renderer
  accepts the runtime's cumulative `details.output` partial result and presents
  it as stdout. The completed `details.stdout` value takes precedence when both
  fields are present, so the final result cannot regress to an older progress
  snapshot.
- **The outcome is what the command did, not what the call did** (D227). It is
  read from the exit code the shell reported: non-zero is `Failed` even when the
  tool call around it came back fine, and a killed shell that reports no code at
  all is `Failed` too. Tools that report no exit code fall back to the call's
  status; a row with neither states nothing rather than claiming `Done`.
- **The outcome is stated, success included**: a toned dot plus `Done`,
  `Failed`, `Denied`, or `Working…`. A `run` row shows no spinner; the running
  dot pulses instead, and holds still under `prefers-reduced-motion`. The label
  carries the meaning, so the dot's hue is never the only signal. A failing
  command opens its own row, whichever layer noticed the failure.
- Both new controls follow the chevron's quiet-until-needed rule: hidden at
  rest, revealed on row hover, on focus, and while the row is open. The status
  label is always visible — it is the outcome, not an affordance.
- The head is a flex row of three controls, so the hover fill belongs to the
  head rather than to the disclosure button inside it; a row that cannot expand
  takes no fill at all.
- The chevron is a pointer target beside the copy control and stays out of the
  reading order, because the head itself is already the keyboard disclosure. The
  visible status label doubles as the row's live region, so the outcome is
  announced once rather than twice.

---

## 10. PermissionCard

### 10.1 Purpose

Inline transcript card requesting user approval for a high-risk tool call. See
[03-permission-ux.md](03-permission-ux.md) for full policy.

### 10.2 Anatomy (inline card)

```text
+----------------------------------------------+
| ⚠ Permission Required                        |
| Tool: Write · Risk: high                     |
| Reason: Agent wants to modify a file         |
| ───────────────────────────                  |
| Args preview (redacted)                      |
| Workspace: /Users/dev/project                |
| ───────────────────────────                  |
| [Allow once] [Allow for session] [Deny]      |
+----------------------------------------------+
```

The redacted args preview uses the ToolCallRow block presentation (§9.3): a
command reads as shell, file content as code, everything else as label/value
fields. It is never a JSON dump.

### 10.3 Session scope

- The card renders after the originating session's latest activity group.
- Only the active session's pending request is mounted. Background requests
  stay in session-keyed renderer state without inserting content into the
  visible transcript or covering another destination.
- Different sessions may each hold one pending request. Resolution, cancellation,
  abort, tool completion, and session deletion clear only the matching
  request.
- A pending request remains visible when the user switches away and back; it
  has no countdown or expiry timestamp.

### 10.4 States

| State | Appearance | Actions |
|---|---|---|
| Pending | warning accent | Allow once / Allow session / Deny buttons active |
| Resolving | pending appearance retained | All three buttons disabled until the request settles |
| Allowed once | success border, "Allowed (once)" label | No actions |
| Allowed session | success border, "Allowed (session)" label | No actions |
| Denied | error border, "Denied" label | No actions |

### 10.5 Interactions

- Buttons: primary (Allow once), secondary (Allow session), danger (Deny)
- No countdown is shown; the card remains pending until an explicit decision or
  cancellation.
- A decision that fails to reach the Host keeps the card pending with its
  buttons re-enabled and shows the error, so the same request can be retried.
  If the Host reports the request no longer exists (`NOT_FOUND`), the card is
  removed without an error. AskTool cards follow the same rule, keeping their
  answer draft on a retriable failure; `ASKTOOL_NOT_FOUND` and `NOT_FOUND` mean
  the request is gone.
- The first action locks all buttons. Resolution errors use an error toast;
  successful or failed completion returns focus to the current composer.
- The originating session's composer cannot send during pending permission,
  while text remains editable (per [03-permission-ux.md](03-permission-ux.md) §7)
- Abort cancels pending permission

### 10.6 Accessibility

- `role="region"` with a localized accessible name; the static title supplies
  the polite live announcement without a per-second timer
- Buttons clearly labeled and reachable in normal transcript tab order; the
  card never traps or forcibly moves focus
- Countdown announced periodically (every 30s) or on request

### 10.7 MVP constraints

- Inline card only; no modal or backdrop fallback
- No "allow always" option (per [03-permission-ux.md](03-permission-ux.md))
- No risk-level customization

---

## 10A. ContractApprovalCard (Plan / Goal)

### 10A.1 Purpose

Inline approval surface for the exact Markdown bytes submitted by the same pi
Agent and preserved in a new immutable `.pi/<kind>/*.md` artifact. It is distinct
from `PermissionCard`: it approves a Plan or Goal → Agent transition and an explicit
execution permission mode, not an individual tool call.

### 10A.2 Content

The card renders the structured title and an opener for the exact
`.pi/<kind>/*.md` path; the opener prefers the bundled file view and falls back
to the host file tab when that view is not launchable (D452). Opening the
artifact reads the host-written file; renderer edits do not change the approved
bytes. The submitted question/description, status, validity/deadline, inline
Markdown, SHA-256, byte size, and revision/feedback controls are not rendered
card content.

Because the bundled file view can edit and save the file it opened (ADR 0241),
an artifact changed before Approve no longer matches the recorded hash: the host
fails that approval closed with `PLAN_ARTIFACT_HASH_MISMATCH` until the proposal
is rejected and resubmitted.

### 10A.3 Actions and states

| State | Actions | Contract |
|---|---|---|
| Pending | Approve, Reject | request is live and proposal/session/turn/tool-call/version scoped |
| Resolving | all actions disabled | retain the proposal until host result |
| Approved | no actions | same Agent continues in Agent with selected permission mode |
| Queued / Running | no actions | approved execution is active and tied to the same approval row |
| Rejected | no actions | run stops and session remains in its contract mode |
| Expired / Interrupted | no actions | failed closed; a new contract must be submitted unless approval already committed, in which case session remains Agent |

Approve opens the explicit Ask / Accept edits / Auto choice defaulting to the
effective mode of the proposal's owning Session (`inherit` resolves through the
global default, then Ask). Previous device-wide approval choices are ignored;
explicit menu choices still set execution permission. Reject carries no
permission mode. The renderer keeps the latest proposal/execution snapshot per
session only for the current renderer lifetime from live Host events, while only
a pending snapshot has actions or gates the Composer. Renderer reload calls
`plans.pending` and restores a still-pending row with its original deadline while
the host remains alive. It does not rehydrate rejected, expired,
approved/completed, or interrupted terminal cards; a terminal card may remain
visible and non-actionable only until reload. Startup recovery interrupts
pending/queued/running fields before serving RPC, restores no actionable stale
approval, and never replays execution. Pending unapproved work remains Plan and
already-approved interrupted execution remains Agent; the UI is not required to
present the interrupted terminal snapshot after restart.

### 10A.4 Accessibility

- The card is a session-scoped `region` with a localized plan title.
- Approval, reject, and abort controls have explicit labels and
  keyboard focus.
- The selected permission mode exposes radio semantics and its Plan/Goal Bash
  consequence is available in the accessible description.
- Resolution does not navigate to another session or take focus from a
  different session.

---

## 11. Composer

### 11.1 Purpose

Input area at the bottom of MainChat for composing and sending prompts. Supports
multi-line input, mode/permission context, abort, and a combined model ×
reasoning-level control.

### 11.2 Anatomy

```text
+----------------------------------------------------------+
| [Agent/PTC/Plan/Goal] [permission mode]     | [ring %] [model · reasoning ▾] |
| queued messages (optional; one row per item) | [⏹ Stop / → Send] (one submit slot) |
| textarea (auto-growing, 1 line → max 7)                         |
| placeholder: welcome → command/file hint → keyboard hint        |
| (advances only on page/session changes; native value stays accessible) |
+----------------------------------------------------------+
```

### 11.3 Layout

- Session-retained suggestions show the selected candidate in the empty
  placeholder. Optional previous / accept / next and independent regenerate
  actions use the existing left `composerControl` slot, never a second inline
  button row. The navigation buttons use labeled up/down chevron icons.
  A single candidate hides the arrows. Accept fills the draft
  without sending. Switching away and back restores an unhandled selection.
- When a `composerControl` slot is mounted and the two toolbar groups cannot
  fit side by side, move the right group to a trailing-aligned second line
  rather than clipping individual controls. Without slots the layout is unchanged.
- Height: compact one-line shell by default; textarea auto-grows through seven
  visible lines, then the textarea scrolls internally
- Workspace context: no project, Local, or branch rail is rendered or
  reserved above the shell in either home or thread-docked mode (D095)
- Background: one solid semantic composer surface; no internal gradient,
  background image, or decorative wash
- Elevation: 20px radius with the restrained soft shadow alone; the hairline
  stroke was removed in D297;
  the docked transcript fade is outside the composer shell
- The solid/near-opaque surface uses no `backdrop-filter`; focus-within adds a
  1px lift and token shadow without forcing transcript repaint through a blur
  layer.
- Border: border-default top
- Padding: px-4 py-3 inner textarea
- Font: text-sm for Agent, PTC, Plan, and Goal; mode changes semantics and tool
  controls, not the typography
- The Agent/PTC/Plan/Goal mode chip reserves the same width across modes (96px
  at default scale outside compact layout). Only the icons and label scale;
  padding and gaps stay fixed within each layout. The width fits "Agent" and
  "智能体" plus the caret. Its label stays single-line and ellipsizes if a locale
  exceeds that budget, so switching modes never reflows the adjacent Composer
  controls. The chip names the committed mode and opens one menu listing the
  four builtins, each a checked menu item; choosing one closes the menu and
  configures the active session. While the live turn is
  `planning`, the chip pulses on its icon (purple) instead of leaving a
  second status row parked above the composer; a staged mode choice still
  updates the chip immediately and does not start that pulse until the
  in-flight turn actually projects `planning`.
- The permission chip remains visible in Agent, PTC, Plan, and Goal for a stable
  toolbar rhythm. Agent, PTC, and Plan expose the effective selectable permission;
  Goal displays the localized Auto label as a disabled, non-opening chip.
  The label does not override the Host's stage and session policy.
  The permission menu stays 120px wide; its Chinese Composer short label for
  Accept edits is `允许编辑` / `允許編輯` so the option remains single-line
  beside its selection indicator.
- Accepted Goal input returns the mode chip to Agent, not the executing run.
  The run status bar remains visible and its controls target the Host run.
  A newer picker selection is not overwritten by a delayed send response;
  queued model/thinking/permission changes are retained.
- The durable Goal and its open Goal run share one compact composer row; the
  Goal's objective persists while the run badge reports current execution state,
  stage, rounds, elapsed time and error. A session without a Goal remains
  unchanged, and a non-Goal staged run retains its ordinary status bar. When no
  run is open, the row shows durable Goal status and cumulative usage. Null
  budget means unlimited; a zero token budget is exhausted.
- Expanded, the goal bar adds the full objective, the acceptance criteria when
  the goal has any, both budget limits, the usage so far, and one sentence that
  stays literal in every locale: completion evidence is self-reported by the
  model, the host only audits its structure, and that is not an independent
  verification.
- A final goal (`achieved` / `abandoned`) shows its status and Clear only, never
  an edit, pause or resume: the Host's status machine cannot reopen it. Clear
  asks for confirmation in the row before the goal is removed.
- Edit opens the inline editor for objective, acceptance criteria and budgets,
  saving against the displayed revision. Each newly claimed Goal turn receives
  the durable acceptance criteria. Editing acceptance invalidates completion
  evidence from a prior contract revision; conflicts offer Reload.
- Every goal control is keyboard reachable and named by a localized label; the
  details toggle carries `aria-expanded` and `aria-controls`, and no label is
  hard-coded.
- The mode-run status bar shows elapsed immediately after completed/max rounds.
  Show every nonzero day/hour/minute/second unit, or zero seconds; do not wrap
  days into a clock or pad unused units. Visible units are always `d`, `h`, `m`
  and `s`, with exactly one ASCII space between each number and its unit
  (for example, `1 d 2 h 3 m 4 s` or `0 s`), and a localized accessible elapsed
  label. Pause/wait/stop freeze the display; legacy rows start at zero.
  Metadata and actions may wrap as groups, never overlap or overflow.
- Resume, Pause, Edit and Remove use icon-only `TooltipButton` controls with
  Play, Pause, Pencil and Trash2 icons and localized tooltips/accessibility
  names. Existing availability, busy states and handlers remain unchanged;
  Stop, confirmations, approval and edit-form controls retain text labels.
- A model-reported `waiting/blocked` run uses the existing blocked badge and
  last-error text. It offers the same Resume icon instead of Pause; only that
  explicit user control resumes it. Success, infrastructure error and blocker
  reporting do not alter the elapsed format, layout or other state controls.
- Consecutive root `turnId` values create independent assistant conversation
  groups, including live streaming, background caches and restored history.
  Delegates stay under their Task; legacy messages without a turn id retain
  their existing grouping and autonomous turns add no synthetic user rows.
- The right toolbar owns the remaining-capacity context inspector (when the
  newest assistant turn has usage) immediately left of one combined model ×
  reasoning-level chip. Explicitly installed plugins may add user-invoked
  Composer text actions after it; there is no built-in prompt-enhancement
  action. The single Stop/Send submit slot follows plugin actions (D347). The inspector trigger shows the ring
  and percentage only. The chip shows Bot, the current model name, and the
  current canonical reasoning level value separated by `·`; `off` omits the
  level text. The canonical value is rendered as-is (`low`, `high`, `xhigh`,
  or `max`) and is not localized. A contributed text action uses its plugin
  title and shows a spinner while its callback runs. The callback receives only
  the draft and optional model key; the host strips and restores inline file
  reference tokens, including pasted image chips, around the transform.
- An active computer-use grant appears above the composer toolbar.
  The target, capture mode and remaining steps can flow as whole items while
  Stop keeps its own space at the end of the row. Inactive grants take no space.
- MainPane keeps its 450px minimum; a docked composer can be only 402px wide
  after gutters. Home and docked composers keep core actions on one row and
  ellipsize chip labels. Extra plugin actions, model-switch status and Stop All
  can reflow instead of overlapping. Folder-drop actions wrap as whole buttons.
- Composer stack width and interface font size both govern compaction. At
  640px or 47em the plan revision action uses its icon. At 560px or 36em the
  context ring drops its percentage and the model chip drops reasoning text.
  At 480px the model label cap tightens; at 450px or 28em the 32px trigger
  keeps the model glyph and any active Fast mark. The menu and accessible name
  retain the full selection. Each threshold applies when either limit is met.
- The combined chip opens one anchored menu above itself. The menu starts with
  only Model and Reasoning level entries, each showing its current value and a
  chevron. Selecting an entry replaces the menu contents in place with a back
  row and its submenu; selecting a model or level returns to the two-entry root
  without closing the popover. The menu is `min(300px, 100vw - 24px)`, uses the
  large radius/dialog shadow tokens, and enters with a short upward fade.
- The Model submenu establishes a clear provider → model hierarchy: sticky
  provider headings use the stronger `--text-md` section treatment, while
  indented model options use normal-weight `--text-sm` text. In zh-CN, provider
  headings remove uppercase transformation and wide tracking so localized labels
  remain readable.
- Width: Home and thread-docked composers share one `24px` horizontal gutter
  and a `768px` maximum content envelope. The left-edge conversation minimap
  is absolutely positioned outside that envelope, so its appearance or
  disappearance never changes the composer shell width.
- Visual parity: Home and thread-docked composers use the same
  `.composer-shell`, `.composer-input-wrap`, `.composer-input`, and
  `.composer-toolbar` spacing, minimum heights, theme surfaces, and controls.
  Only the parent placement and the localized placeholder copy differ between
  the empty home and a recorded conversation. In a recorded conversation,
  `.composer-dock-docked` keeps a transparent container background. On built-in
  solid themes, `.composer-dock-docked::before` paints a bottom gradient fade to
  `--ds-bg-primary` across the composer reserve so `.thread-scroll` avoids a
  full-viewport `mask-image` offscreen render pass during scrolling and
  streaming. When a plugin theme (`[data-plugin-theme]`) is active, the scrim
  hides and `.thread-scroll` masks its own content out across the trailing
  reserve so custom conversation surfaces stay visible behind the dock (issue
  #728, D624).
- Empty draft height: `.composer-input` uses `min-height: 3lh`, so an idle
  composer shows three lines of input before it grows with the draft.
- Draft cap scrolling: `.composer-input` caps at `max-height: 7lh` and scrolls
  (`overflow-y: auto`) once the draft passes the cap; the input scrolls the
  caret into view for typing, draft restore, history recall, prefill and
  multiline paste alike, including a caret on an empty last line, so the caret
  never rests outside the visible draft area (issue #3231).
- Scroll stability: The thread scrollport reserves one stable trailing gutter,
  so the transcript does not shift when overflow appears while the minimap
  does not create a matching blank strip on the left.
- Bottom-anchored: fixed at bottom of MainChat area
- Placeholder guidance is functional, not a welcome message. While the active
  session is idle, an empty composer rotates every four seconds through the
  resolved plugin-launcher shortcut, the launcher's purpose, and `/` commands
  plus `@` file references. Each change uses a vertical in/out motion; reduced
  motion keeps the copy change with near-zero duration. While the session is
  running, the placeholder shows TTFT immediately after the first assistant
  response. Until a TPS sample is available, it shows TTFT with a separate TPS
  measuring state; TPS then refreshes at most once per second. Streaming TPS is
  labeled as estimated when no exact provider output usage is available. The native
  `aria-placeholder` stays synchronized for assistive technology.
- Queue rows: while a session is running, each accepted prompt is held in a
  renderer-owned FIFO list above the shell. Rows show the visible prompt (or
  file-reference names), expose independent Remove and Send now actions, and
  increase the dock height measured by `--composer-dock-height`.

### 11.3a Session TodoDock

- The Composer stack places the shared TaskDock above the Goal bar and any
  mode-run or approval surface. Goal and TaskDock expand and collapse
  independently. Starting or pausing Goal does not reset the dock's tab,
  disclosure or completed-item filter. An empty checklist does not reserve
  layout space.
- The header keeps progress and current `in_progress` content left-aligned, and
  places an independent expand/collapse button at the right edge. Only that
  button toggles the list; the text area is not interactive. Its arrow points
  up while collapsed because the list opens upward from the Composer, then
  points down while expanded. The button provides a 36px square hit target,
  with its 18px arrow icon sized independently. The current task title truncates
  when space is limited.
  A checklist whose items are all cancelled has a clear cancelled label
  instead of a misleading `0/0 completed` count.
- The disclosure is keyboard accessible, does not take focus on updates, and
  resets closed when the active session changes. The expanded dock lists every
  ordered row and scrolls inside its own box (`max-height: min(280px, 30dvh)`,
  `overflow-y: auto`, `overscroll-behavior: contain`), so a long checklist stays
  readable without growing the Composer stack and reaching the list's end never
  scrolls the transcript behind it; that scrollport is keyboard reachable only
  while the disclosure is open. The list stays mounted while collapsed so
  opening and closing can animate with a bounded height/opacity transition;
  collapsed content is `aria-hidden` and reduced-motion users receive an
  immediate state change. A collapsed dock reserves only its header row: the
  list's inset is clipped, never laid out below the header.
  Expanded rows are a plain text list: a glyph status mark, then the task text.
  The mark is a glyph rather than a bordered box, so no row regains per-row
  chrome. Completed task text is struck through and muted; cancelled rows are
  muted; the in-progress row remains primary and medium-weight. Each status
  symbol has a localized accessible name, and each row renders plain text.
- Only the visible in-progress string pulses, using opacity alone: the
  header's current item when collapsed, the in-progress row when expanded.
  The mounted but hidden list must not animate the same text twice. Reduced
  motion leaves the primary text at full opacity.
- Renderer snapshots are keyed by session id. A `todos.changed` event with an
  older or equal revision is ignored. Session activation and host recovery
  re-read the authoritative snapshot, including already cached checklists; a
  failed initial read cannot permanently hide the dock after host recovery.
  Recovery is skipped for `remote:` and `native-pi:` sessions, which do not own
  a local Desktop checklist. Remote Todo parity requires an additive RACP
  contract.

### 11.4 States

| State | Appearance | Actions |
|---|---|---|
| Idle (no model) | textarea active, send button disabled + tooltip "Configure a model first" | Agent link remains available in model menu |
| Idle (ready) | textarea active; Send requires draft content | Send active when content exists |
| Home/new-session initialization | textarea and mode/model × reasoning/permission triggers remain available while the durable empty session is loading; the session row is already present and the first configuration selection applies to that session | Configure the session, then send |
| New session (reasoning model) | Combined model × reasoning chip shows the model and its binding default thinking level; an unmatched model starts at Off while keeping the manual ladder available | User may select any level enabled in the model binding, or any canonical level for an unmatched model |
| New session / switch while another session is running | textarea active, send button enabled for the destination session's own run state | Send active, Stop hidden unless the destination session itself is running with an empty draft |
| Running | draft and mode/permission remain editable for the next turn; Desktop model × reasoning saves immediately for the next normal request; the single submit slot shows Stop only with an empty draft | Send queues text or attachments; Stop when both are empty |
| Context checkpoint | Same as Running until checkpoint completion; intermediate `turn_end` does not reactivate controls. Failure stops the request without a fallback checkpoint. | Same single-slot Stop/Send behavior as Running |
| Permission pending | textarea disabled (per [03-permission-ux.md](03-permission-ux.md) §7) | Send disabled; Stop remains active whenever the running empty-draft condition is met |
| Plan / Goal / planning | textarea active while idle; contract badge and permission chip visible; mode chip pulses while the live turn projects `planning` | inspect, send, or submit a contract |
| Local Plan awaiting approval | Chat input accepts revision instructions when the displayed proposal matches the session's pending Plan. The card shows the title and artifact opener. Configuration controls stay locked. | Send revision request, approve, or reject. An empty composer keeps Stop available while the original turn finishes. |
| Legacy Goal or remote approval | Draft remains read-only while the approval is pending. | Approve or reject |
| Plan / queued or running | Agent badge remains selected; queue/running state is visible; draft and next-turn controls remain editable | Stop; Send queues the next prompt; no replay control |
| Plan / Goal / planning after rejected, expired, or interrupted proposal | contract chip remains visible and editable | send a later prompt; submit a new contract; no execution action |
| No workspace | textarea active, warning banner "No project — tools limited" | Send enabled |

### 11.5 Interactions

- Enter: send message when Enter-to-send is on; insert a newline when it is off
- Native file-system drop: while a file or folder is dragged over the Composer
  shell, prevent the browser default and show an accent outline without
  changing layout. Regular files are saved through the existing bounded
  session-scratch paste flow and appear as removable leaf-name chips in drop
  order. Folders are not traversed or copied; insert the complete native path
  at the caret as the literal `@<path>/` directory form. Mixed drops preserve
  item order and restore focus/caret after file materialization.
- Send clears the box before the host round trip (D287): the draft leaves the
  textarea in the frame Enter is pressed, so a slow host cannot make a send look
  ignored or let a second Enter queue the same prompt twice. If the store
  rejects the send, the draft (text and file references) returns to the box
  with the caret at its end, unless the user has typed something new, which
  wins; a rejected send for a session the user has since left restores into that
  session's draft slot. The send reads the textarea's live value. A send refused
  because the model is not configured or a paste is still saving shows a toast
  instead of doing nothing.
- The sent prompt is in the transcript in that same frame (D288): the renderer
  inserts the user row under an id it minted and the host echoes the durable
  row under the same id, replacing it in place. File references show under
  their source paths until the echo brings the session-scoped refs; a slash
  prompt shows its typed form until the echo brings the expanded body and
  command chip. A send that never reaches the host withdraws the row again.
  Revalidation and older-page prepends are idempotent by message id. If the
  renderer missed the persistence acknowledgement, re-entry may collapse only
  an exact, attachment-free optimistic prompt with a nearby durable echo; an
  older identical prompt cannot hide a newly sent row.
- Shift+Enter: newline in textarea. Cmd/Ctrl+Enter sends when Enter-to-send is off. IME composition and an open autocomplete menu still take precedence over send.
- Placeholder guidance: the initially rendered context starts on its welcome copy and remains
  unchanged while the page/session context, draft, focus, and IME state change.
  Switching between home/session views or active conversations advances to the
  next localized command/file or keyboard hint with an opacity fade; there is no
  timer, and clearing or sending a draft never changes the guidance.
- Escape: when textarea focused, clears input or blurs (not abort)
- Send while running: clears the current draft and appends one FIFO row to the
  active session's Host-owned queue when the draft has content. The row is sent
  as a new normal prompt only after the current run reaches `agent_end`; a
  different session's queue is not affected by switching sessions. Running with
  an empty draft changes this same submit slot to Stop. Clear the draft to
  expose the immediate-stop action.
- Queued row: the text, then move up, move down, Send now, edit, and remove.
  Move up/down swaps the row with its adjacent waiting neighbour and mirrors the
  Host's durable `position`; at the waiting-block boundary it is a no-op and
  never crosses into the promoted block. Edit removes the row and returns its
  captured draft — text plus inline file-reference chips — to the composer;
  after an app restart, when that in-memory draft is unavailable, restore the
  Host-stored content and image/file attachments without rewriting the content;
  while the input is non-empty (or holds attachments) the action is refused with
  a toast and nothing changes. Remove drops the row after Host acknowledgement.
- Send now: promotes the row to the end of the session's priority block, so a
  second Send now leaves behind the first instead of replacing it at the head.
  The Host delivers promoted input into the current turn through steering
  while background delegates keep running; it does not request `agent/stop`.
  The input joins at the next model-request boundary after the current tool
  batch settles. Refused input or an input with a different effective permission mode retains
  its durable queue entry until the next turn. With no active turn, a promoted
  prompt starts its turn immediately. In both paths the model request waits
  until two seconds after the last immediate input and safe tool settlement.
  Empty Alt+Enter promotes the first ordinary row, skipping promoted or
  uncertain rows; empty Enter does nothing. A draft always takes precedence.
  During a burst, anchor one waiting hint to the latest
  accepted message, not one per message or per transcript display group. If
  that message is not mounted yet, keep one unanchored waiting hint at the
  transcript tail instead of duplicating it, then move it to the row when present.
- The empty-composer shortcut can remember a promotion during admission and
  apply it once to that row's durable id. A pending row's controls stay locked: move
  up/down, Send now, edit, and remove are disabled. All five tooltips explain
  that it is saving; Send now also displays the localized Saving label. Direct edit/remove actions leave the pending row and draft
  unchanged; after admission, ordinary waiting-row actions become available.
- A promoted row fixes order: move up/down and edit are disabled with
  their tooltip and `aria-disabled` state intact, and the Send now button reads
  Waiting to send (`chat.sendNowPending`). Remove remains
  available until delivery and waits for Host acknowledgement. If delivery
  already started, show a conflict message directing the user to Stop.
  The row carries a distinct
  promoted surface so it is not mistaken for another waiting row.
- If delivery is uncertain, the row stays queued, Send now is disabled and
  reads Check before resending, and Remove remains available. The Host holds
  that session's queue until the row is removed. On attach, a matching
  server-minted steering message ID removes the promoted row; pre-v41 rows
  without one stay uncertain for manual confirmation.
- Stop: the single submit slot is shown only while a turn is running and the
  draft is empty. It stops the running turn and cancels pending permission.
  Before any
  assistant text, thinking, or tool row begins, it also removes the just-sent
  user row and restores the pre-serialization composer draft. Ordinary text
  returns to the textarea and file references return as leaf-name chips; their
  canonical paths never become textarea text. After a reply begins, Abort keeps
  the partial transcript and restores no draft.
  If the stop request itself fails, the turn stays running: its rows, Stop
  control and submitted draft are unchanged, an error toast is shown, and Stop
  can be retried. Permission cards whose denial the Host already settled are
  removed; the rest stay pending.
- Stop never clears queued prompts. Removing a row is explicit; the queue itself
  is Host-owned and durable (D386 / ADR 0213, ADR 0265), so a restart restores it
  in delivery order, held until the desktop attaches as the owner.
- `turn_end` is not an idle signal. Enter queues follow-ups through subsequent
  tool turns and checkpoint generation. During compaction, Alt+Enter queues
  priority input rather than steering until the checkpoint settles. The draft and runtime selectors stay editable
  and hold the latest next-turn choice. A manual-only checkpoint becomes idle
  on its matching `compaction_end`.
- Auto-grow: textarea measures wrapped visual lines, starts at one visible
  line, expands through seven lines, then scrolls internally; deleting content
  shrinks it back to one line
- Resize writes are idempotent (D264): an unchanged height performs no DOM
  write, so `--composer-dock-height` is not republished and the document's
  style is not invalidated while typing inside one row. The `height: auto`
  measurement probe is taken only when the box may need to shrink.
- Draft text and file-reference chips are retained in renderer memory per
  session (D301). The cache is module-scoped, not instance state, so a remount
  — empty-home ↔ docked, chat ↔ Settings/Plugins/other pages, or the window
  hiding and showing — restores the same slot. Switching sessions saves the
  source draft and restores the target draft. Restoring a composer in the same
  workspace must retain relative `@` file references as well as absolute scratch
  attachments; workspace-reference cleanup runs only when the workspace changes.
  An uncached target and every newly created session start empty. A pending paste
  retains the source draft's existing file references even if saving finishes
  after a session switch. The no-active-session home composer has
  its own slot. A successful send clears only the submitting session's slot,
  including when navigation occurs while the request is in flight, and
  deleting a session drops its slot. If the contenteditable DOM is wiped while
  the window is in the background, the next focus or visibility restore paints
  the cached value back.
- Text correction off (D145): composer textarea sets `spellCheck={false}`,
  `autoCorrect="off"`, and `autoCapitalize="off"` so browser/OS spelling and
  autocorrect never rewrite coding prompts
- Runtime chips keep descenders fully visible (D150): the model × reasoning,
  permission, and mode triggers in the Composer use compact line-height rather
  than `leading-none` under overflow. The Composer model label ellipsizes long
  IDs.
- Mode and permission changes update the active session immediately while idle;
  during a turn they retain the latest deferred next-turn choice. Switching
  into or out of PTC is idle-only: refuse the mode change without staging it,
  keep the current mode and draft, and prompt the user to stop or wait. Refreshing
  the session list, including from the command palette or provider refresh,
  preserves staged choices without masking fresh metadata. In the same mode,
  Desktop model and thinking changes save immediately through model-only
  configuration and take effect on the next normal request. The current request/retries and already-started
  tools continue. Show a compact `role=status` Queued label with the
  request-boundary tooltip until actual adapter dispatch. A local preparation
  failure for the matching queued selection shows the failed label with the
  error code in its tooltip while preserving the saved preference. Unknown delivery stays visible as unknown. Applied state
  removes the indicator. Late ACKs cannot restore a finalized, superseded or
  different turn. Model changes remove stale deferred model fields so policy
  flushes cannot overwrite the accepted selection. An optimistic selection must
  not reuse capabilities from the previous model. If the session snapshot has no
  usable thinking menu (`supportsReasoning: false` or a missing or empty level
  list), the Composer falls back to the thinking levels in the selected model's
  catalog entry or binding. Changing a level during a turn must not collapse
  the submenu to Off-only. An active pending Plan or Goal approval still disables these
  controls. Approval actions are the exception while awaiting approval. The
  Composer-left Agent/PTC/Plan/Goal chip is the sole mode
  control and opens the mode menu on click. The Composer-right
  model × reasoning chip owns both selections. Palette and Composer slash mode commands use the
  same active-session configuration path; after host confirmation resolves an
  approval, the approval surface is removed rather than remaining as a terminal
  action card.
- New Task reveals the empty home on the first frame, so the previous
  conversation does not linger while the durable row is created. The home
  composer may briefly have no `activeSessionId` during that create. Its idle
  mode, model × reasoning, and permission triggers remain enabled; once
  selected, the configuration applies directly to that session. A new task
  appears in the sidebar from the `session.create` summary before it carries
  input, and a running turn or pending approval still gates those controls.
- While the home composer has no active session, its Thinking trigger resolves
  capabilities from the exact model selected in the model menu (using the
  cached catalog record), not from that provider's default model. Selecting a
  model therefore updates the draft Composer's available levels and binding
  default thinking level immediately; the persisted session keeps the same
  exact-model capability after materialization.
- A new session whose inherited catalog-matched model supports reasoning starts
  with Thinking enabled at that model's stored default thinking level, clamped
  onto the enabled set. When the binding has no default, it falls back to the
  highest enabled level. An unmatched model starts at `off` unless its binding
  stores an explicit default, while the Composer keeps the canonical ladder
  available for manual opt-in. Published levels seed a new binding; an
  explicit binding can opt into a level the catalog omits. Reopening an
  existing session preserves its durable selection; explicitly switching to a
  different model applies that binding's default, while selecting the
  already-active model preserves a manually chosen level.
- The model menu lists only enabled, runnable providers with configured model
  bindings. Cached or freshly discovered rows may enrich those configured
  models, but unconfigured discovery results never appear in the conversation
  list; configured IDs remain visible when discovery is unavailable.
- Opening the combined menu starts model hydration before the Model submenu is
  entered. The first visible rows use cached metadata or configured bindings;
  live discovery updates them in the background without replacing a configured
  alias with the wire ID or a second visible name.
  A successful live discovery is not repeated until providers are reloaded. A
  failed one (thrown, or a fallback that reports a discovery error) keeps the
  rows already shown and is retried on a later open after a per-provider
  backoff (10 s, doubling to at most 5 min); callers waiting on the failed
  attempt do not each start another probe.
- The combined model × reasoning menu opens at `bottom: calc(100% + 8px)` with
  `role="menu"`. Its root has exactly two `role="menuitem"` entries and, when
  the menu lists more than one level, a drag slider with one labeled stop per
  level in the menu footer (D458, D685). The control is a segmented track:
  one label per stop inside a full-width n-column grid, and a raised pill
  (`--ds-raised`) one column wide, inset by a 2px gutter, under the selected
  label. Every label stays visible and ellipsizes inside its column. The range
  input overlays the track at full width, inset on both sides by half a column
  minus its invisible thumb radius, so the pill, the label and the native stop
  share one column center for every stop count. The selected label uses the
  primary ink at medium weight, the rest a muted token. Labels are clickable
  but not tab stops; the range input is the accessible control.
  Hovering a column brightens its label without moving the pill; leaving the
  control clears the preview without selecting or persisting a level.
  Clicks and keyboard changes move the pill over `--motion-duration-normal`
  (200ms); a new click retargets from the current visual position. Pressing
  the control scales the pill to 0.96; native pointer dragging bypasses all
  transitions.
  Only the requested levels are persisted, never interpolated animation
  positions. Pending selection is optimistic; failure restores the confirmed
  level, and stale completions cannot overwrite a newer choice. Reopening
  starts directly at the current level. Reduced motion disables travel.
  This replaces the earlier timer-driven settle pulse.
  The Model submenu has a search input and sticky provider headings, while
  the Reasoning level submenu starts with `Current model <model> supports
  these reasoning levels` and lists `omit` then the selected model binding's
  enabled levels as the classic radio rows. `omit` persists as the session
  thinking level and sends no provider thinking override (ADR 0295).
  Model-row reasoning badges use published reasoning metadata; vision badges
  use the effective image-input capability for the row's provider binding
  (`supportsImages` when explicitly set, published image input otherwise).
  Rows use `role="menuitemradio"`, `aria-checked`, active-row styling, and a
  trailing check. Selecting a concrete model, or a level from the radio list,
  persists the complete session config, clears model filtering, and returns
  to the root without dismissing the menu; slider and tick commits persist
  the last pending level while the menu stays where it is. Closing and
  reopening always starts at the root.
- The model/reasoning trigger shrinks within its toolbar slot. Switching
  reasoning labels, including `off`, must not move the menu horizontally when
  the toolbar bounds are unchanged. Long model names truncate within the
  trigger; the menu continues to follow its anchor on viewport changes.
  This positioning trigger does not scale on pointer press: its measured
  bounds stay stable while opening, including before the first selection
  and after closing and reopening the menu.
- Unknown Custom/OpenAI-compatible models remain at `off` until the user
  explicitly enables a level in Settings. The menu never auto-infers reasoning
  support; after an explicit binding selection it renders the configured level.
- Switching provider preserves an available level, otherwise uses the nearest
  supported level (upward first, then downward); a non-reasoning provider
  persists `off`.
- The combined menu closes on outside mousedown or Escape. In a submenu,
  Up/Down moves the highlighted row, Enter selects from the model search/list,
  and Left returns to the root.
- The permission chip remains visible beside the mode selector. Agent, PTC, and Plan
  show the effective Ask / Accept edits / Auto posture. Goal keeps the same
  geometry but is fixed to the localized Auto label and cannot open a menu.
  New Goal input starts a staged run rather than opening a proposal card.
  The control does not imply that Write/Edit/plugin tools are available.
- Legacy Goal approvals share the Plan surface (D198). The bar reads its copy from the
  proposal's `kind`, so a goal contract shows the matching approval label and
  artifact opener while the layout and Session-default permission split-button stay
  identical. The bar sits in the transparent composer dock, so it paints
  `--ds-bg-composer` with `--ds-shadow-composer` like queued prompt rows rather
  than the in-flow `--ds-tile` wash.

### 11.6 Accessibility

- `role="textbox"` with `aria-label="Message input"`
- Editable text controls never enable browser spellcheck or autocorrect (D145)
- Send button: `aria-label="Send message"`
- Stop button: `aria-label="Stop generating"`
- Queued prompt list: `aria-label="Queued messages"`; each row has an
  accessible Remove button and a Send now button.
- Native file-system drag-over highlights the complete Composer shell with an
  outline that does not change layout; dropping a folder leaves its complete
  path visible in the editable draft, and dropping regular files exposes the
  existing removable chip labels and full paths through their title and
  accessible name.
- Disabled send: `aria-disabled="true"` with tooltip explanation
- The combined model × reasoning chip exposes `aria-haspopup="menu"` and
  `aria-expanded`. Its root entries use `role="menuitem"`; model and reasoning
  rows use radio-menu semantics with `aria-checked="true"` on the selected row.
  Escape/outside click closes the menu; Up/Down, Enter, and Left provide list
  navigation and root return.

### 11.7 MVP constraints

- Clipboard representation selection precedes the rules below: non-whitespace
  `text/plain` takes precedence over accompanying `image/*` copies only when
  all files lack native paths. This keeps Word text editable. Native files,
  any non-image file, and image-only/whitespace-plus-image pastes remain
  attachments. Selected text uses the same large-paste threshold (ADR 0059).
- Pasting one or more OS clipboard files or images saves their bytes into the
  originating session's scratch directory and adds a compact leaf-name
  reference above the textarea. A text-only paste at or below the configured
  `largePasteThreshold` keeps the browser's native textarea behavior; a paste
  above it is saved as UTF-8 in the session's scratch `pasted/` directory and
  inserts an inline temporary-file token at the paste position (D197, D209,
  D262, ADR 0059, ADR 0070, ADR 0131). A session bound to a remote workspace,
  or a home draft that will materialize into one, keeps oversized text-only
  pastes as plain editor text instead, because its agent file tools run on the
  remote host and cannot read local scratch; this matches remote sessions,
  which never stage attachments
- The Composer `+` button opens one native file picker with no type-choice menu.
  While that picker or its import is in flight, repeated clicks are ignored so
  only one composer picker can be active at a time.
  The picker accepts regular files, and the importer classifies each selected
  item as an image or file from its MIME/extension metadata before copying it
  into the active session's scratch `pasted/` directory and adding its compact
  chip; the original absolute picker paths never enter the prompt. Native
  drag-and-drop additionally accepts regular files and folders: file bytes use
  the same bounded paste bridge, while folders remain visible as literal full
  paths and are never copied or traversed.
- The compact chips retain structured kind/name/MIME metadata while keeping
  the textarea free of binary data. The selected model's published record
  supplies the baseline, then the exact binding's `supportsImages` override
  controls effective dispatch. Absent or `null` follows the published value;
  `true` or `false` explicitly enables or disables image input. Eligible images
  become transient visual input when that effective capability is enabled;
  unknown/custom models without an explicit override, disabled image input, and
  oversized images use the existing canonical `@<path>` file-tool fallback.
  There are no visual previews in MVP.
- No voice-to-draft input. The opt-in Live Voice path below is separate from
  the Composer draft and does not restore the hidden Dictation entry.

### 11.7.1 Live Voice preparation, compact call bar, and details

Subject to the existing developer-mode and development-build gate, Live Voice
has four presentation states:

| State | Surface and allowed interaction |
|---|---|
| Disabled | No Live Voice or Live Work Composer icons. Enable only in Settings → Voice. |
| Enabled, idle | One Live Voice icon opens preparation, not a call. Show the exact selected provider and its readiness cause, one default-off bounded-context consent checkbox, and an explicit Start action. The panel carries no explanatory prose: only a blocking cause is stated, because a paragraph of text pushes Start out of reach. |
| Call in progress | One docked desktop widget window: Connecting with Cancel; connected with mute/unmute, End, and Details; Ending until Main and renderer cleanup both settle. |
| Details open | Deliberately opened transcript/provider/work inspection surface; dismissing it does not end the call. |

- The preparation popup uses shared controls and a localized accessible title.
  Opening or dismissing it must not prepare a call, request microphone access,
  initialize media, or contact a voice provider. Start is unavailable when the
  exact selected binding is not ready, even if another binding is ready; show
  the actual readiness cause and a Settings action instead of silently falling
  back to another account. Beyond that it carries no explanatory prose.
- Start defaults to muted and uses the current Composer session as the work
  target after Main validates it against the fresh multi-backend catalog. No
  per-call work-access checkbox or mandatory preselection is required. If there
  is no current session, start unbound and let the user list/select a target by
  voice. Voice target changes apply only to subsequent operations.
- Bounded session-context sharing remains a separate, unchecked call consent.
  It reads only the current target's bounded plain-text history and resets when
  the call ends; it does not grant work permissions or approve actions.
- The compact bar is its own frameless, transparent, always-on-top desktop
  window, not AppShell chrome. It joins every Space and floats above other
  applications, so a call stays visible and controllable while the user works
  elsewhere; in-app navigation cannot hide it, because it is not inside the app
  window at all. The window is dragged through the bar itself and sized to what
  the bar draws, and its placement is remembered and clamped to the work area,
  so a position saved on a wider display can never strand the controls. The
  status row and its controls stay on one row — a folded status line would read
  as two rows of chrome — so the bar reports the width it needs and the window
  grows to it.
- The widget is a view of the call, never its owner. Every press is forwarded to
  the main window, which owns the microphone, the media and the call-scoped
  work, and the resulting state returns through the same authoritative view the
  owner receives. A failure only the owner frame can observe — a refused mute, a
  playback retry that failed — is reported so the bar names it in place next to
  its verbatim `LIVE_*` code; the bar is the only call chrome the user sees. The
  same report carries whether the bound work session waits on a decision the user
  has to make in that session's own card, which the widget window cannot see.
- The main window draws no call bar. It keeps the details surface, which the
  widget's Details action opens after bringing that window forward, and it stays
  the frame that runs the actions. Feature disable hides the idle icon; the
  widget disappears once the call and its renderer cleanup settle. Late Main
  terminal events and renderer media release cannot briefly expose a second
  Start. Unconfirmed media release remains visible, cannot be dismissed into a
  reusable call slot, and suppresses another Start until restart.
- Details never opens automatically during startup or connection. It owns the
  bounded transient transcript (including an empty state), provider identity,
  current work target, per-operation targets, work actions and results. Target
  changes do not retarget existing operations. Close, outside press and Escape
  dismiss the surface only and restore focus to an available trigger. The bar
  remains usable, and dismissing Details never submits or stops work.
- When the bound work session is waiting on the user, the bar keeps a
  persistent waiting line and Details shows the pending request (the asktool
  question as bounded plain text, the tool awaiting permission, or the plan
  awaiting approval) with an action that opens the exact bound session and
  closes Details. Another session's request is never attributed to the bound
  session, and with no backend waiting evidence nothing is shown. These
  surfaces carry no decision: nothing in the bar or Details can answer or
  approve a permission, Plan, or AskTool request. The voice path may resolve
  the bound session's single open AskTool question by selecting among that
  question's own option labels; a permission or Plan/Goal approval is still
  only ever made here, in the desktop UI.
- The configurable toggle shortcut retains deliberate direct start from idle
  and end during a call. Direct start also defaults to the current Composer
  session and leaves bounded-context consent off. The startup-cancel shortcut
  only acts when no popup has consumed the key; Escape never ends a connected
  call.

See [Live Voice](../03-runtime/live-voice.md) and
[Live Work](../03-runtime/live-work-session.md) for the unchanged ownership,
permission, and call-scoped work contracts.

### 11.8 Slash commands, @ file references, and clipboard files (D123–D125, D197, D209, D262, D362, D397, ADR 0024, ADR 0059, ADR 0070, ADR 0131, ADR 0221, ADR 0222, ADR 0346)

The composer owns an inline autocomplete menu — one component serving two
modes. Focus never leaves the textarea (D125).

Anatomy:

```text
┌──────────────────────────────────────────────┐
│  group label (sticky)                        │
│  ▸ item title      argument-hint   descr.    │  ← kb-active row
│  ▸ item title                      descr.    │
│  …                                           │
│  ↑↓ select · Enter confirm · Esc close       │  ← hint bar (footer)
└──────────────────────────────────────────────┘
[ image.png × ] [ another-file.ts × ]           ← when references exist
[ composer textarea                            ]
```

- Anchored above the input, spanning the full composer width; same elevated
  surface recipe as the model menu (opaque elevated background, dialog
  shadow, subtle hairline, `--radius-lg`); max-height caps with internal
  scroll and `scrollIntoView(nearest)` keyboard follow.
- Slash mode (`/` typed at position 0, cursor inside the first token, no
  whitespace yet): the placeholder teaches `Type / for commands · @ for files`
  (localized in zh-CN), and groups appear in order — prompt templates (name +
  `argument-hint` ghost text + description, project source before
  user-global), app commands (builtin slash aliases), plugin commands,
  extension commands, connected MCP servers, then Skills.
  The core aliases remain `/new`, `/compact`, `/agent-mode`, `/ptc-mode`, `/plan-mode`, and
  `/goal-mode`; matched characters highlight in accent.
- Catalog discovery refreshes MCP records and initializes enabled in-scope
  servers through the existing runtime connection path, including on cold start.
  Failed handshakes retain the runtime's explicit retry policy.
- The MCP group exposes enabled user-configured servers that are ready, have
  tools, and are active in the current project. Rows contain a stable
  `/mcp:<URI-encoded-server-id>` and the display label. Individual tools also
  appear as `/mcp:<URI-encoded-server-id>:<URI-encoded-tool-name>`, searchable
  and selectable with the same keyboard and pointer interactions. Tool selections
  activate only that exact tool; server selections retain whole-server behavior.
  No connection addresses, credentials, or tool schemas enter the command
  catalog. Selecting a row only
  inserts text. At send (including steering), main revalidates availability
  against the session project and passes exact server IDs to the runtime.
  The runtime activates that server's currently available tools before the
  provider request, reusing deferred activation without ToolSearch's result
  limit. A short instruction identifies the selected server. Other active
  tools and all permission checks remain in place. The original draft remains
  the transcript's `command`. Activation does not force tool execution or
  guarantee model compliance. An unavailable selection fails with localized
  feedback before opening a turn or replacing history. Native Pi sessions do
  not support Desktop-managed MCP selections. Existing command aliases win
  collisions. See `docs/adr/composer-mcp-invocations.md`.
- Active Skill commands use `/skill:<id>` for builtin, plugin, and user Skills.
  Completion displays the Skill as a chip; sending resolves its explicit slash
  token to the unchanged Skill ID. Unprefixed names are not Skill aliases; existing app commands and
  prompt templates keep their names. Saved Skill mentions remain unchanged.
- A whitespace-delimited `/` later in the draft offers active Skills only.
  Completion replaces only the token under the cursor, so several Skills and
  ordinary text can coexist in one prompt.
- Command descriptions use the space left after the slash name and optional
  title/argument hints. A long description truncates before it can squeeze a
  short command name to an ellipsis, including in narrow composers. Names and
  hints can still truncate when they themselves exceed the available row width;
  neither command rows nor file rows overflow the menu.
- File mode (`@` token at cursor, boundary-preceded): rows persistently show
  the leaf file or directory name followed by the entry's complete
  workspace-relative path in a de-emphasized mono span; directories keep a
  trailing `/` on the leaf name and continue completion on accept, and the
  path span renders the raw `entry.path` without a trailing slash. The path
  span takes the row's remaining width and ellipsizes before the leaf name
  can, while the row tooltip and accessible name still carry the complete
  relative path. Accepting a completed file
  (Enter, Tab, or click) replaces the `@` token with an inline leaf-name chip
  at the caret — the same sentinel-backed chip as a pasted file — whose
  canonical value is the original `entry.path`; the menu closes and that Enter
  does not send. Enter or clicking a local directory creates the same removable
  folder card as pasting it. Tab or the row's browse button continues into
  that directory. Remote directories only support continuation.
  Entries come from `fs/index` (D124, D209, D362). In a multi-folder logical
  project group (ADR 0249), `fs/index` and `fs/search` cover every folder of
  the group: primary-folder entries remain workspace-relative, while
  non-primary entries carry a unique folder-prefixed display/search `path` and
  their native `absolutePath` so accepted file chips and directory cards
  unambiguously address the sibling folder.
  For a non-empty query over a complete local index, all matching paths are
  reachable by scrolling near the end of the list or navigating past its
  loaded tail with ArrowDown. New matches are appended in batches of at most
  50 file rows in the existing score order, without moving previously loaded
  files or changing the draft, focus, or file scope. The current-directory
  selection row appears once after the loaded files. During a batched query,
  it and any plugin completion rows occupy a separate bounded scroll region
  below the file list, so file scrolling cannot displace these actions. Up
  from the first row reaches the last action directly; Down past the last
  option continues loading file matches while any remain. Changing
  the query, token, workspace, or index resets the list to its first batch.
  When that index is capped, a typed query is also searched over the whole
  listing through `fs/search` once typing pauses, and the found rows merge
  with the local matches (D669). A truncation footnote appears while the list
  may be incomplete — the bare `@`, until the first search for the token
  answers, and when a search is itself capped or unavailable, as in remote
  sessions; without a workspace the menu shows an "open a project" empty state.
- `@agent` mentions (ADR 0346): in Agent and PTC the `@` menu lists an
  **Agents** group above the files — the catalog `Task` is built from, each
  row `@name` + description with the bot glyph — and the file rows gain a
  **Files** heading only beside it. Plan and Goal omit the group. An agent
  whose name matches a workspace-root entry is hidden, because that token
  belongs to the file. Accepting an agent inserts an atomic inline chip that
  serializes to `@name`, with a separating space before and after when a
  neighbor is not whitespace. At send, main rewrites a draft whose `@name`
  tokens name catalog subagents (Agent or PTC, no same-named root entry) into an
  explicit `Task` instruction followed by the unchanged draft; the typed text
  persists as `command` with `agentMentions` offsets, and the transcript chips
  each mention. Skill and agent mentions combine; a leading template or app
  command is not rewritten. Stop restores the typed `command`, never the
  rewritten `content`.
- Accepting a Skill inserts an atomic inline chip with its catalog title and an
  editable space for arguments; it serializes to `/skill:<id>`, not a file.
  Accepting other commands and browsing directories inserts text (`/name ` / `@dir/`);
  accepting a completed file inserts the inline chip rather than deleting the
  trigger. Immediately
  before dispatch, ordinary references serialize in stable order after the
  visible draft as complete `@path` text using D124's quoting. A generated
  large-paste token is resolved in place to its canonical scratch path exactly
  once; it is not also sent as a structured attachment or appended basename.
  Pasted OS file/image references continue to travel as structured attachments;
  main selects image blocks or path fallbacks from the exact model capability.
  Reference-only drafts are sendable. Builtin/plugin dispatch still bypasses
  the model-ready gate when no prompt text or file reference is sent.
- A `pi-desktop://session/<id>` link in the draft is the reference itself: no
  new trigger symbol joins file mentions and slash commands. The existing
  chip can reopen the conversation independently of excerpt availability.
  Main resolves same-group links and explicit Composer targets in other
  registered local groups (links or standalone UUIDs) into bounded excerpts
  (§20B). Unknown, self and remote targets do not grant cross-project reads.
- The Agent/PTC/Plan/Goal mode aliases can prefix a prompt in the same draft:
  `/agent-mode <prompt>`, `/ptc-mode <prompt>`, `/plan-mode <prompt>`, and `/goal-mode <prompt>` apply
  the mode first, then send `<prompt>` plus any serialized references through
  the normal prompt path so the user turn remains in the transcript.
  An alias-only mode command remains local. The composer is cleared only after
  the local action or prompt dispatch is accepted; a failed dispatch retains
  the complete visible draft and references for retry.
- Accepted prompt dispatch retains a renderer-only, session/turn-scoped
  structured undo snapshot while the turn remains unanswered. Smart Stop
  restores that snapshot in its original reference order instead of copying
  serialized message paths back into the textarea. Stop after reply start does
  not restore or duplicate the submitted draft.
- After the representation selection in §11.7, a file paste requires at least
  one `File`. The renderer transfers bounded file bytes, name, and MIME
  metadata to Electron main with the durable session id. Main validates the
  session, writes unique sanitized files under
  `<data_dir>/scratch/<sessionId>/pasted/`, and returns each UUID-backed
  absolute path with its sanitized original leaf name and kind. The composer
  displays the leaf name, keeps the structured reference in session-scoped
  transient state, and serializes its `@path` inline in the prompt text, at the
  position the chip held in the draft. Main stores
  image bytes under `attachments/<sha256>` and sends visual input only when the
  selected model's effective binding capability accepts images and the 10 MB
  inline bound is met; otherwise it appends a safe `@path` fallback. An image the
  draft named inline records that text on the attachment (`inlinePath`), which is
  what places the model-facing image block at the user's position and what the
  transcript and a restored session read back. SVG inputs
  (`image/svg+xml` or `.svg` extension) are always classified as files, never
  as model images, regardless of vision capability (see
  `03-runtime/svg-attachment-input.md`). Removing
  a chip does not delete
  scratch bytes. A text-only paste longer than `largePasteThreshold` (outside
  remote-workspace sessions, which keep it as plain text) follows the same
  bounded session bridge with generated `text/plain` UTF-8 bytes,
  inserts a sentinel-backed `pasted-text-*.txt` chip at the original selection,
  and keeps its canonical path mapping in the renderer draft. Clicking the chip
  or activating it with Enter/Space reads the bounded text file, replaces the
  sentinel with editable text at that position, removes the reference, and
  places the caret after the inserted content; a failed or unsupported read
  leaves the chip unchanged. The default threshold is 600 characters and is
  persisted in app settings. Pasting either files or oversized text counts as
  input, so the home composer materializes the startup-only home draft into a
  durable session before saving when no active session is available. The scratch
  lifecycle removes pasted files with the session and never dirties the
  workspace git tree.
- A `+` picker selection follows the same session ownership and chip flow: the
  renderer materializes a home draft when needed, sends a one-shot picker token
  through `composer/importFiles`, and keeps only the returned scratch
  references. The native file picker accepts regular files only; Electron main
  owns the selected paths and applies the same size limits before copying.
- Reference chips wrap within the prompt area, expose the canonical path in
  their tooltip and accessible name, and provide a focus-visible localized
  remove button that restores textarea focus. Duplicate leaf labels remain
  separate because identity and dispatch use the canonical path, not the name.
  Text/plain and `.txt` chips are also keyboard-focusable buttons: clicking or
  pressing Enter/Space expands their bounded contents into editable draft text;
  binary, image, oversized, or failed reads keep the chip. Ordinary files stay
  compact chips. Unsent images render as the same compact inline chip inside the
  editable draft, at the insertion point, with the image glyph and leaf name.
  Hovering one reveals a read-only preview card of its bounded data URL above
  the chip, or below it when the chip sits on the first line; moving the pointer
  away, typing, scrolling, resizing, or opening the modal dismisses the card,
  and the card never takes pointer events from the draft. A restored image
  reference without an inline token gains one, so a cache written before inline
  image chips, a restored queue entry, or a prefill still shows every image.
  Reference metadata survives text selection, editing, undo, and session
  switching; the chip's own remove button drops the attachment. Image-only
  drafts enable Send; a rejected send restores both text and attachments even
  when rejection precedes the next render. No separate explanatory
  vision-status row is rendered.
  Clicking an image chip or pressing Enter/Space on it opens a modal image
  preview, without
  sending the draft or changing the work-panel tabs. Inside the dark viewport,
  the image is horizontally and vertically centered, keeps its aspect ratio,
  and initially fits available space without upscaling small images. The
  preview supports zoom, fit reset, original-image download, and previous/next
  navigation across the draft's images. Dragging with the primary pointer or
  scrolling pans the image at any zoom; pointer capture keeps a drag continuous
  outside the image, and release/cancel ends it without dismissing the modal.
  A visible portion remains in bounds. Fit reset and switching images recenter
  the image; switching images also resets zoom. Escape,
  the close button, or a blank-area click dismisses it and restores the prior
  input focus/caret. Focus remains inside the modal, and native plugin surfaces
  are hidden while it is open. The remove button never opens or submits.
  Preview cards and the modal use the bounded, contained `fs/readImageDataUrl`
  bridge, including allowed scratch files when no project is open. Missing,
  unsupported, oversized, or undecodable images show a retry state and retain
  the draft. Session/project changes or removal of the selected attachment
  dismiss the preview; late reads cannot replace a newer image.
- Sent template invocations render in the transcript as a monospace command
  chip from the message's `command` field instead of the expanded body.
- Sent `@path` file references (quoted or unquoted) render as the same compact
  leaf-name chip as the draft. Clicking one completes the reference through
  `pi-desktop/fs/resolveRef` — against the whole open project, its group's
  folders primary first (ADR 0263) — and prefers the bundled `pi.file-manager`
  view for local project, scratch, attachment and exact external files. Compatible
  versions reveal positioned references in source mode with line numbers; older
  or unavailable views retain the host read-only fallback. Unpositioned project
  and scratch HTML pages stay in the side browser. A
  primary-folder file is addressed to the view as a project-relative path and a
  sibling-folder file as an absolute one, which is also how scratch and
  attachment files are addressed. A reference that matches no file opens nothing
  and reports itself. Right-clicking a transcript file reference offers Copy
  full path and Copy relative path on every surface that names it. Unpositioned
  `.html` and `.htm` references also offer an **Open with** submenu containing
  File Manager, built-in browser, and default browser. Each choice completes the
  reference first and opens that exact resolved file. In a session that may use
  local files, every reference also offers **Show in folder**, which reveals the
  same resolved file in the system file manager; a remote workspace keeps the
  copy actions only. A file outside the project has no relative path to copy
  and reports that fact.
  The OS default application is no longer what this click does. HTTP(S)
  URLs stay text links. Plain clicks follow the Link open destination setting,
  and right-clicking a URL exposes the same external, work-panel, and copy
  actions.
- States: keyboard-active row uses the shared `kb-active` treatment; empty
  query lists everything (slash) / recently indexed order (file); zero
  matches renders the localized empty row and the menu counts as closed for
  key handling.

---

## 12. Model selection

### 12.1 Purpose

Model selection is part of the Composer's combined model × reasoning menu in §11;
there is no separate top-bar model selector.

### 12.2 Anatomy

```text
[✨ model-name · reasoning level ▾]
```

### 12.3 States

| State | Appearance |
|---|---|
| Configured | shows the current model and reasoning level, clickable from the Composer |
| No provider | muted model text with a settings entry in the Composer menu |
| Running | Desktop-owned model selection saves for the next normal request; other engines retain their existing capabilities |
| Dropdown open | model and reasoning entries open in-place submenus |

### 12.4 Interactions

- Click: opens the Composer menu with model and reasoning entries
- Cached provider models are available on the first open after restart; opening
  the menu begins hydration before the Model submenu is entered, and a
  background refresh updates the list without clearing it first
- Select: switches model for current session
- On the home/new-session draft, selecting a model also updates the Composer's
  Thinking capability and level from that exact catalog model before the first
  message creates the session.
- Keyboard: up/down arrow in dropdown, Enter to select, Escape to close
- Long option labels may ellipsize inside the compact menu; each option renders
  one display name only, falling back to the model ID when no display name is
  available. The native hover tooltip exposes that complete display name
  without resizing or reflowing the menu; the model ID is not rendered as a
  second visible label. A configured model alias is applied from the persisted
  binding on both the initial and refreshed row. For an OAuth provider, the
  group heading uses its non-secret account label when present, so duplicate
  vendor accounts remain distinguishable without appending the label to a
  model row.
- Adjustable model rows expose the host context budget as a trailing scrub:
  at rest it displays only the effective budget (`1.05M`, or `750K` with the
  capped surface tint and bottom 2px progress track once reduced). On hover,
  focus, or active adjustment, the same compact fixed-width cell swaps
  in-place to the percentage (`100%` or `75%`) with zero row reflow, while
  the top HUD shows `75% · 750K / 1.05M` during adjustment. K labels stay
  whole and M labels keep two decimals. Horizontal drag moves 2.2 px per
  1% and paints an active row highlight; pointer commits coalesce per
  animation frame and flush on release, cancel, pointer-capture loss, or
  window blur. A rejected save restores the durable value and allows the
  next move to retry the same target during that drag. Wheel steps 1%,
  Shift+arrows step 5%, Home/End jump to the floor/100%, and double-click
  resets to 100%.

### 12.5 Accessibility

- The Composer model × reasoning chip exposes `aria-haspopup="menu"` and
  `aria-expanded`; its current value is announced via `aria-label`
- Model and reasoning rows: `role="menuitemradio"` with `aria-checked`

### 12.6 MVP constraints

- No model favorites/pinning
- No custom model creation from selector (use settings)
- Dropdown shows model bindings configured for enabled providers only;
  provider discovery enriches those rows but does not expose additional
  conversation models.

---

## 13. ProjectPicker

### 13.1 Purpose

Control in Topbar showing current workspace. Allows opening or clearing a project folder.

### 13.2 Anatomy

```text
[folder icon] /path/to/project   or   "No project"   [open button]
```

### 13.3 States

| State | Appearance |
|---|---|
| Active project | folder name shown, clickable path |
| No project | "No project" muted text + "Open folder" link |
| Opening | disabled, "Opening..." spinner |

### 13.4 Interactions

- Click path: opens system file dialog to select folder
- "Open folder": same action, explicit button
- "Clear project": explicit clear button

### 13.5 Accessibility

- Current project: `aria-label="Current project: /path/to/project"`
- "No project": `aria-label="No project open"`
- Open button: `aria-label="Open project folder"`

### 13.6 MVP constraints

- Project selection may activate a retained tab or add a new local project
  tab; the host still exposes one selected workspace
- No project status indicators beyond path display

---

## 14. StatusBar

### 14.1 Purpose

Optional bottom bar showing runtime status indicators. **Deferred from MVP** — mentioned in IA but not implemented in M1–M3.

### 14.2 MVP constraints

- Not implemented in MVP
- Status indicators (running/error/idle) shown in Topbar instead
- Future: separate spec when implemented

---

## 15. Empty states

### 15.1 Purpose

Guidance surfaces when key data is absent. Must always provide an **action link**, not just a message.

### 15.2 States

| Context | Message | Action |
|---|---|---|
| No sessions | "Start your first conversation" | "New Task" button → focus composer |
| No provider | "No model provider configured" | "Add provider" link → Settings → Agent → Providers |
| No project (Agent, PTC, Plan, or Goal) | "No project open — workspace tools unavailable" | "Open folder" button → ProjectPicker |
| Session empty (first message) | Contextual placeholder guidance (`chat.placeholder`, command/file hint, or keyboard hint) | N/A |
| Home empty (first message) | Contextual placeholder guidance (`chat.placeholderHome`, home command/file hint, or keyboard hint) | N/A |

### 15.3 Layout

- Chat home empty: single scrollable stack (hero → optional checklist) centered
  in MainChat, with a bottom-reserved composer sibling; task entry starts
  directly in that composer without a starter-card or quick-action layer. The
  underlined project name in a project hero is a switcher, not a folder
  picker; extra actions clone a git repository or open another local folder.
  Opening a project with no session yet shows that same project hero, so the
  empty home never hides which project a task would join.
- Other empty surfaces: text-xl heading + text-sm description + primary action
- Icon (48px Lucide / brand mark) above heading where applicable
- Background: bg-primary (transparent, not a card)

### 15.4 Accessibility

- Action buttons are keyboard-focusable
- `aria-label` on icon providing context description

### 15.5 MVP constraints

- No animated empty-state illustrations
- No product tour overlays (per [05-onboarding.md](05-onboarding.md) §2)

---

## 16. Command palette surface

### 16.1 Purpose

**Status: merged into the global search surface.** The command palette overlay was removed; its command list (built-in + plugin commands) now renders as the "Commands" section inside `SearchDialog` (opened with Cmd/Ctrl+K or Cmd/Ctrl+Shift+P). Defined in [04-builtin-commands.md](04-builtin-commands.md) and surfaced by the global search component spec.

### 16.2 Anatomy

```text
+----------------------------------------------+
| [search input]                               |
| ───────────────────────────                  |
| Results list (scrollable)                    |
|   Category: Session                          |
|     ▸ New Task                               |
|     ▸ Delete Current Session                 |
|   Category: Mode                             |
|     ▸ Switch to Plan                         |
|     ▸ Switch to Goal                         |
|     ▸ Switch to Agent                        |
|   Category: Turn                             |
|     ▸ Abort Active Turn                      |
| ...                                          |
+----------------------------------------------+
```

### 16.3 Layout

- Position: centered overlay, max-width 480px, max-height 360px
- Background: bg-elevated-opaque (elevated floating surface, consistent with `.dialog` / `.search-dialog`), radius-lg-plus, shadow-dialog
- Z-index: `z-command-palette` (60)
- Backdrop: semi-transparent bg-primary (0.5 opacity)

### 16.4 Interactions

- Search: filters commands by title and keywords
- Keyboard: arrow up/down navigate, Enter execute, Escape close
- Click: execute command

### 16.5 Accessibility

- The standalone palette overlay no longer exists; commands are part of the global search dialog (`role="dialog"`, `aria-label` from `nav.search`).
- The "Commands" section uses the same `role="listbox"` / `role="option"` semantics as the other search result groups.
- Search input auto-focused on open; arrow up/down navigate, Enter executes, Escape closes.

### 16.6 MVP constraints

- No sub-command nesting (flat list)
- No command history/recents
- Plugin commands appear alongside builtin commands

---

## 17. Toast

### 17.1 Purpose

Transient, non-blocking feedback for completed actions and failures that have no inline surface (background events, cross-page confirmations). One global stack — never per-page toast markup.

### 17.2 Anatomy

```text
                        ┌  toast-viewport (fixed safe-area top-center, z-toast) ┐
                        │  ┌──────────────────────────────────────┐ │
   newest, at anchor →  │  │ (✓)  Provider saved               ✕  │ │
                        │  ├──────────────────────────────────────┤ │
   oldest, pushed down →│  │ (i)  Message text                 ✕  │ │
                        │  └──────────────────────────────────────┘ │
                        └───────────────────────────────────────────┘
```

- `ToastHost` (in `components/Toast.tsx`) renders the stack; mounted once per shell branch in `App.tsx`
- Each card: 16px variant icon (semantic tint) · message · X dismiss button
- Surface: `bg-elevated-opaque` + 1px `border-subtle` + `shadow-dialog`, radius-md-plus — same floating family as menus; metrics in [07-ui-design-system.md §11.8](07-ui-design-system.md#118-toast)
- The host remains portaled to `document.body` for global stacking, but AppShell
  anchors its horizontal center and width to the live `.main-pane` bounds. A
  docked or resized work panel and a reopened sidebar therefore cannot be
  covered by the toast stack. Settings and any shell without a main-content
  anchor retain viewport-centered fallback placement.

### 17.3 API

State lives in the app store (`useAppStore`):

```ts
showToast(message: string, options?: {
  variant?: "info" | "success" | "warning" | "error"; // default "info"
  duration?: number; // ms; default 4000 (error 8000); 0 = sticky
});
dismissToast(id: number); // ToastHost internal / tests
```

### 17.4 Usage rules

| Rule | Detail |
|---|---|
| Variant semantics | `success` = a user action completed (saved, created, loaded). `error` = an operation failed (every `catch` path). `warning` = degraded/at-risk state that self-resolves. `info` = neutral notice (context echo, "not available yet"). |
| Errors always toast as `error` | `showToast(e instanceof Error ? e.message : String(e), { variant: "error" })` — never the default variant |
| No caller timers | Auto-dismiss is owned by the toast system; callers must not `setTimeout`-clear |
| i18n | Messages come from the i18n catalog (D073); raw host/provider error strings pass through unchanged |
| Not for blocking flows | A tool decision uses the inline PermissionCard, not a toast |
| Not for inline validation | Field-level errors render next to the field; message-bound provider failures render as assistant error messages in the transcript |
| Host-pushed toasts | Plugin/main-process toasts arrive via `api.onToast` and render as `info` |

### 17.5 Behavior

- Auto-dismiss 4s (error 8s, `duration: 0` sticky); hovering a card pauses its timer, leaving resumes with remaining time
- Stack caps at 4 — oldest drops first; re-raising an identical message+variant restarts the existing toast instead of stacking a twin
- Newest toast enters at the main-content safe area's top-center anchor (slide-down 200ms ease-out) pushing older cards down; exit is a 150ms ease-in fade
- Dismiss X always available; every card is an explicit non-drag pointer target
  so hover pause and dismissal remain interactive where the top-center stack
  overlaps frameless titlebar drag chrome
- Reduced motion keeps animations near-zero-duration so removal (bound to
  `animationend`) still fires

### 17.6 Accessibility

- Viewport is `aria-live="polite"`; `success`/`info` cards are `role="status"`, `warning`/`error` are `role="alert"`
- Dismiss button labeled with `toast.dismiss` catalog key
- Icons are `aria-hidden`; the variant is conveyed by the announced role, not color alone

### 17.7 MVP constraints

- No action buttons inside toasts (post-MVP; use the inline error banner for actionable errors)
- No progress/loading toasts — running state belongs to the working indicator
- No toast history surface

---

## 18. Inline import workbenches

### 18.1 Purpose

Model configuration, external skills, and MCP imports live in the Settings
pages that own the records they create. Settings does not provide a session
import destination; plugin session imports remain available through the plugin
API and keep their existing ownership and project-binding rules.

### 18.2 Shared anatomy

Each owning page has an import toggle. The toggle reveals an inline workbench
that remains mounted while closed, preserving a scan result and selection until
the scope changes or the user scans again.

```text
Models:    Providers                         [Import from other tools] [Add provider]
Skills:    [All | Global | Project] [Search] [Scan other tools] [New] [Market]
MCP:       [All | Global | Project] [Search] [Scan other tools] [Add] [Market]

[ ] Found 3 · 1 selected                         [Scan] [Import selected (1)]
CLAUDE CODE                                                            1
[ ] example-server     node                                  [stdio]
```

- Scanning is explicit; opening the panel never starts a scan.
- A successful scan replaces its candidates, clears the selection, and shows
  source groups expanded. Group headers disclose their rows and expose localized
  counts.
- Candidate rows are selectable tiles with source, identity, concise metadata,
  and any kind-specific badge. Secrets are never displayed.
- The toolbar and group checkboxes expose checked, unchecked, and indeterminate
  states. Import remains disabled until at least one candidate is selected.
- A scope change resets the Skills or MCP panel so candidates from one target
  cannot be imported into another by mistake.

### 18.3 Capability scope

- The destination is the current Global / Project filter. The All filter
  targets Global, matching the existing create action.
- Project scope requires a selected project. The import toggle is disabled when
  Project is selected without a project path.
- Project scans receive the selected path, and imports carry both the level and
  path through IPC to host-core. The same scope is used when preserving a
  source MCP server's disabled state.
- Skills keep their existing copy / link mode. A successful import refreshes
  the capability list and scan results.

### 18.4 Accessibility and responsive behavior

- The import toggle is a button with `aria-expanded` and `aria-controls`; its
  controlled panel is hidden when closed.
- Disclosure buttons expose `aria-expanded` and reference their group body with
  `aria-controls`.
- Global, group, and row checkboxes use the shared checkbox control and carry
  localized accessible names.
- Group labels and counts wrap within the available Settings content width;
  the toolbar actions wrap on narrow windows without horizontal page scrolling.

### 18.5 ModelConfigImportPanel

Models exposes model configuration scanning from the Providers section. Scan
candidates from Claude Code, Codex, OpenCode, Pi, and CC Switch. Rows show the
provider name, model count, host, source, and an API key / No API key badge; no
raw secret reaches the renderer. Stored API keys are saved through the host
secret store. OAuth and subscription logins are not copied. Re-importing an
equivalent provider (normalized URL, API style, and credential) is skipped;
different credentials at one endpoint remain separate providers. If no default
model exists after import, the first created provider becomes the default.

### 18.6 External skill import

Skills exposes its external scan from the page toolbar, alongside New and
Market. The scanner covers supported Claude and Pi skill stores. Candidate
rows show the name, description or source path, and file / folder shape. The
copy / link option stays in the workbench. Imported skills follow the selected
Global / Project scope and project path, then the list and scan results refresh.
The native file and folder import actions in the level groups remain available.

### 18.7 External MCP import

MCP exposes its external scan from the page toolbar, alongside Add and Market.
The scanner covers supported Claude Desktop, Claude Code, Cursor, Codex,
OpenCode, and ChatGPT Desktop stores. Candidate rows show a label, safe
metadata, source, and transport. URL metadata is reduced to its host so
userinfo, paths, and query credentials never render; environment and header
values are not shown. Imported servers follow the selected Global / Project
scope and project path. A disabled source server remains disabled after the
host write succeeds.

## 19. ProviderStudio (Settings → Agent)

### 19.1 Purpose
Modern model-configuration surface for adding OpenAI-compatible providers,
reviewing readiness, and managing connection/default behavior without a dense
form dump. Vendor-account identity and default-model editing live in the same
surface, while model metadata remains owned by models.dev and transport
compatibility remains owned by pi-ai.

### 19.2 Anatomy

Each AI service card can be dragged from its non-interactive surface. After a
small movement threshold, the card follows the pointer and surrounding cards
animate into the proposed slot. Dragging near the list edge scrolls it. Releasing
saves the previewed order; Escape, pointer cancellation, focus loss, unmount or
catalog changes cancel the drag. Buttons and form controls retain their actions.
There is no separate drag handle. A focused card accepts Up/Down to move one visible row. Saving blocks further
moves; a failed save shows an error and restores the accepted order. Late catalog
responses cannot restore an earlier order. Composer All models groups follow the persisted order. Sorting changes neither the selected
default nor provider configuration. OAuth accounts remain in their separate section.

1. **Model selection** — chat models are selected in the Composer. Its first
   menu has persistent search over a text-only source rail (Recent, then each
   provider) and the chosen source's models. A single marker slides between
   rail items, and the pane slides in from the direction of the move. A gear at
   the trailing edge of the search header ("Manage models") closes the menu
   and opens the Models settings destination. With a
   single source the rail is hidden and all models show directly.
   New chats inherit the last actually used available model. Only accepted
   message submission updates that preference; selection and reasoning changes
   alone do not count as usage.
   Existing chats keep their own binding. The fixed chat-default
   picker and service Make default action are absent. The independent image
   model row remains when image-generation candidates are configured.
2. **Vendor accounts** — account labels, configured models, Test connection,
   and Remove actions remain available through the shared service list and
   account editor. The first binding remains the provider compatibility default.
3. **Providers head** — section title + primary Add provider action; its
   button treatment matches Add account
4. **Dialogs** — both the vendor-account edit dialog and the provider dialog
   render the same model picker component (D270): the account dialog carries the
   account label plus that picker, and the provider dialog adds the connection
   fields (name, base URL, API style, API key). In both, the picker is a
   fixed-position searchable multi-select model picker with free-form custom
   model entry and a compact configuration list. Each selected model is a
   scannable row with its ID, source, capabilities, and token limits; the row
   expands in place to a compact sheet: optional alias (hint as a title
   tooltip), context window and max output as a two-column numeric pair
   without native spinners, seven thinking-level chips, a constrained
   default-thinking select on the thinking label row, and one wrapping row
   for attachment and delegation checkboxes. The seven thinking controls use
   the canonical values as-is and are not localized. Each numeric limit is
   followed by five compact preset chips based on representative models.dev
   limits (context: `200k` / `400k` / `1M` / `1Mi` / `1.05M`; output: `8Ki` /
   `64k` / `64Ki` / `128k` / `384Ki`). The compact labels distinguish decimal
   (`k`, `M`) and binary (`Ki`, `Mi`) counts; the tooltip shows the exact count.
   Clicking a chip writes its count into that input and pins only that limit.
   The input stays hand-editable, only an exact match highlights a chip, and
   the presets do not change catalog or generic defaults. The thinking label,
   optional catalog hint, and default selector sit above one compact,
   keyboard-operable
   grouped control that spans the pane; its seven options share the width
   equally and wrap only when the pane is narrow. The first row starts
   expanded and additional rows start collapsed so large model sets do not
   become a wall of repeated forms.
5. **Provider cards** — avatar initials, badges (default / secret state), host + first model, Test / Make default / Delete

### 19.3 States
| State | Presentation |
|---|---|
| Empty | Defaults shows No default; empty panels expose their primary add actions |
| Populated | Accounts and AI services list their rows; add/edit flows open modal dialogs |
| Account editor | The account label plus the shared model picker (D270): the account's models, per-model limits, and thinking levels are all editable here, with suggestions coming from the authenticated account's entitlements when available, free-form IDs still accepted, and the picker's fixed layers not changing dialog layout or getting clipped by dialog overflow |
| Default provider | Card gets subtle accent wash + default badge; Make default hidden |
| Secret missing | Warning badge "No API key"; test may fail closed |
| Busy row | Test/update/delete actions disabled for that card |

### 19.4 Interactions
- Add provider opens a modal dialog on a full-window overlay portaled to `#pi-desktop-overlays` on the document element (it can shrink below its 1040px preferred width). The chooser groups unconfigured API-key providers declared by loaded plugins under their optional category, searches their category / plugin / provider / endpoint / model labels, and shows the plugin name and endpoint on each tile. Selecting one opens a Host-owned key form for its existing provider row; saving uses the provider secret path and removes that row from the chooser. Category and provider metadata render as text. Focused credential fields keep their 2px accent ring fully visible: the scrolling body reserves that gutter instead of clipping the ring. Cancel/close resets fields and dismisses the dialog
- The model picker searches and toggles multiple models without using a native
  multiple select. Its portaled menu closes on outside press, Escape, scroll,
  and resize; model selection immediately adds or removes its configuration
  row. Configuration rows stay compact until expanded; expanding one row does
  not expand or collapse any other row.
- Model rows show the published context and output limits. A generic runtime
  fallback is not shown as a published limit; Settings displays an em dash
  until models.dev publishes a value or the user pins one in Advanced.
- The two model panes remain side by side when the viewport is wide enough,
  including short wide windows; their lists scroll inside the panes. They stack
  only when the viewport is too narrow for readable columns, and their lists
  remain reachable in that layout.
- The left-pane list header carries a checkbox that selects or clears every
  currently visible row. A search filter narrows which rows "all" means;
  already-chosen bindings keep their advanced overrides. The checkbox is
  checked when every visible row is chosen, unchecked when none are, and
  indeterminate when the visible set is mixed.
- The same header has a compact Fetch list action that re-probes the service
  immediately. It stays disabled when no discoverable endpoint is ready, while
  a probe is in flight, or while saving. Idle-with-a-valid-URL (the edit
  debounce) stays enabled so the action can skip that window. Current rows
  stay on screen until the live answer replaces them.
- The right-pane header carries its own search field that filters the
  configured models as the user types. It matches the model id, its alias, and
  the catalog display name case-insensitively, so a friendly name finds the id
  it stands for. The count beside the title still reports every configured
  model; a filter that matches nothing shows its own message rather than the
  "nothing chosen yet" one. A model that is added — by checkbox, select-all, or
  hand-typed id — keeps that field only while the filter still shows it; an
  emptied list drops the filter, so a new row never arrives out of view and no
  query is stranded in a field the user can no longer clear.
- Adding a custom model validates non-empty and duplicate IDs, adds it to the
  top-level option list, selects it, and applies 128,000 context / 8,192 max
  output / no thinking defaults. Removing its selection does not delete the
  custom option.
- Model IDs and names are selectable text inside the otherwise non-selectable
  shell. A click that carries a text selection does not toggle the row
  checkbox, so drag-to-copy and click-to-toggle coexist (ADR 0192).
- The alias is a display label only: a non-empty alias names the model in the
  composer chip and the picker, while the configuration row and the transcript
  badge keep the real ID. Clearing the field restores the catalog's published
  display name.
- Save creates or updates the provider with `models: ModelBinding[]`, stores
  the secret, sets the first configured model as the legacy/default model for
  older consumers, and refreshes the list
- Test connection calls `providers.testConnection` and toasts success/failure
- Edit account saves `oauthAccountLabel`, `defaultModelId`, and the full
  `models: ModelBinding[]` with explicit thinking selections through
  `providers.update`, exactly like the provider dialog; the account's default
  model remains the head binding, and when the account is the global default,
  its model selection updates with it
- Test connection on an account resolves that account's OAuth authorization and toasts success/failure
- Optional OAuth text prompts keep Continue enabled for an empty value and
  submit the trimmed value so vendor-defined defaults remain usable; secret and
  manual-code prompts still require non-empty input
- Context, output, thinking-level, and default-thinking edits persist per model
  through `providers.create` / `providers.update`; runtime callers continue to
  use the first configured model until multi-model conversation selection is
  implemented
- Make default updates `defaultProviderId` / `defaultModelId` only

### 19.5 Accessibility
- Segmented controls expose `aria-pressed`
- The discovered-list header checkbox has a localized accessible name
  (Select all / Deselect all) and an indeterminate state when only some
  visible rows are chosen
- Enter-to-send uses `role="switch"` + `aria-checked`
- Model configuration rows expose `aria-expanded` and reference their details
  with `aria-controls`; collapsed details are removed from the tab order
- Card actions keep visible text labels; thinking select has an accessible name
- Both model-list search fields carry a localized accessible name, and the
  chosen-list one is disabled while saving or when nothing is configured
- Empty regions and account actions expose localized labels

### 19.6 MVP constraints
- OpenAI-compatible path only in the provider composer (vendor marketplace deferred)
- No raw secret redisplay after save
- No catalog browser yet; custom model id remains first-class

---

## 20. NotificationInbox (D117)

Issue #2431 retired the sidebar bell. The popover design below describes the
former UI. Durable task outcomes feed session indicators and native task
notifications. The Dock and taskbar show the standard application icon.

### 20.1 Purpose

Expose the bounded, host-owned history of task completion and failure events
the user did not already see in the focused current chat, without turning
transient toasts into history. The inbox is local-only and durable across app
restarts.

### 20.2 Anatomy

```text
Sidebar footer                                        Popover (360px max)
[Bell (12)]  ->  [Notifications]       [All | Unread] [Mark all read] [Clear]
                 ------------------------------------------------------------
                 [unread dot] [check] Task completed              2m
                                      Session title
                 ------------------------------------------------------------
                              [x]     Task failed                  9m
                                      Session title · ERROR_CODE
```

- Trigger: 32px Lucide `Bell` icon button at the right of the expanded sidebar
  footer, replacing the former Help shortcut. The main titlebar has no
  duplicate. A compact badge renders `1`–`99` and `99+`; its accessible label
  retains the exact count (the durable store is capped at 200).
- Popover: width `min(360px, calc(100vw - 24px))`, opens above and to the right
  of the footer, and is no taller than the available window, with one internally
  scrollable row list.
- Header: localized title, `All` / `Unread` segmented filter, Lucide
  `CheckCheck` mark-all-read button, and Lucide `Trash2` clear button. Icon-only
  actions carry localized tooltips and accessible names.
- Row: unread dot, semantic completion/failure icon, localized event label,
  snapshotted session title, optional stable failure code, and localized
  relative time. Rows are dense `--radius-sm` tiles stacked with a 2px gap
  (D297), not cards and not hairline-separated.
- Display title/body are derived at render time from `kind`, `sessionTitle`,
  and optional `errorCode`; no localized title/body string is persisted.

### 20.3 States

| State | Behavior |
|---|---|
| No unread | Bell has no badge; Mark all read is disabled |
| Unread | Badge shows count; unread rows carry dot and stronger label weight |
| All empty | Centered compact “No notifications” empty state; list actions disabled |
| Unread empty | “You're all caught up”; All filter remains available |
| Loading/refresh | Preserve current rows and filter; disable mutations until refresh settles |
| Mutation failure | Keep the existing list and announce an error toast; do not optimistically lose rows |

### 20.4 Interactions

- Bell toggles the popover. Opening does not implicitly mark anything read.
- `All` shows the newest retained rows; `Unread` filters to `readAt == null`.
- Selecting a row first calls `notification.markRead`, closes the popover, then
  activates the row's durable session (including its project when applicable)
  and scrolls the transcript to its latest content. The successful read also
  dismisses the matching task-native banner before a late activation can
  surface it again.
- Restoring/focusing the app from its taskbar or Dock while an unread terminal
  outcome's session is already visible in the chat marks that session's
  matching durable notifications read; it does not mark outcomes belonging to
  other sessions.
- Mark all read is idempotent and preserves rows; it dismisses every outstanding
  task-native banner. Clear deletes every inbox row, dismisses all task-native
  banners, and leaves sessions, transcripts, and turns intact. Both actions
  include successful completions hidden from the former failure-only bell list.
- `notification.changed` updates the visible list and badge only for a new
  durable id. A duplicate id, or a delayed event for an acknowledged/cleared
  row, is ignored. Opening the
  popover also refreshes the bounded list from host-core. A
  `notification.activated` event from Electron follows the same session
  activation path as a row click.
- Completion/failure enters the durable inbox unless the main window is
  visible/focused and the exact finishing session is the current chat. A
  focused background session still enters the inbox without a native banner;
  an unfocused current session enters the inbox and receives a native banner.
  Clicking the banner restores/shows and focuses the main window before
  emitting `notification.activated` for the matching session.
- Aborted turns, interactive permission/ask/Plan prompts, scheduled reminders,
  and plugin notifications do not enter this inbox. Interactive prompts may
  use the source-aware native surface while the app is focused on a different
  session.

### 20.5 Accessibility

- Popover is a labelled, non-modal `role="dialog"`; the row collection is a
  semantic list and every row is one button with a complete localized name.
- Opening focuses the first unread row, otherwise the first row, otherwise the
  `All` filter. `ArrowUp` / `ArrowDown`, `Home`, and `End` move among rows;
  `Enter` / `Space` activate the focused row.
- `Tab` follows DOM order through filters, header actions, and rows without a
  focus trap. `Escape` or outside press closes the popover; Escape restores
  focus to the bell.
- Badge changes are announced through one polite status region using the exact
  unread count. Completion/failure meaning uses icon, text, and accessible
  name, never color alone.
- Native notification accessibility and activation semantics use the platform
  API; the renderer does not recreate native banners.

### 20.6 Constraints

- The list contains only `task.completed` and `task.failed` records produced
  from unseen terminal agent turns. Visible-current results and `aborted` turns
  are intentionally silent.
- At most 200 newest rows are retained globally. There is no pagination,
  scheduled notification source, durable permission-notification source,
  preferences page, notification permission prompt, or cloud sync. Interactive
  prompt banners are transient native surfaces outside the inbox.

---

## 20A. ScheduledWorkspace

### 20A.1 Purpose

Read and operate scheduled tasks: what each task did last, what it will do next,
and the transcript of any run — without leaving the route. See
[desktop automations](../../adr/scheduled-desktop-automations.md) and issue #1291.

### 20A.2 Anatomy

A task column beside the selected task's page:

```text
TASKS (2)                     │ Nightly dependency check   [Enabled] [Run now][Edit][Pause][Delete]
● Nightly dependency check    │ LAST RUN   Failed · 2 hours ago · 1m 12s
  Daily · 09:05               │ NEXT RUN   in 21 hours · Jan 3, 2026, 9:05 AM
  Failed · 2 hours ago · 1m12s│ CADENCE    Daily · 09:05
○ PR sweep           [Disabled]│ PROJECT   ~/project  PERMISSION Auto  MODEL custom / fixture
  Manual                      │ INSTRUCTION  Summarize the dependency state…   [Show full instruction]
  Not run yet                 │ RUN HISTORY (2)
                              │  Failed    Jan 2, 2026, 12:00 AM · 1m 12s · PROVIDER_ERROR
                              │  Completed Jan 1, 2026, 12:00 AM · 42s
                              │ RUN CONTENT
                              │  Completed · Jan 1, 2026 · 42s        [Open conversation]
                              │  USER       Summarize the dependency state…
                              │  ASSISTANT  Scheduled review complete.
```

Empty state with no tasks (loaded, no editor open, no error shown):

```text
                  (clock)
             No scheduled tasks
  Run recurring agent tasks while PI-Desktop is open.

  START FROM A TEMPLATE
  ┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
  │ Clean up         │  │ Weekly project   │  │ Daily GitHub     │
  │ worktrees weekly │  │ report           │  │ digest           │
  │ Weekly · 22:00   │  │ Weekly · 19:00   │  │ Daily · 09:00    │
  │ Lists this…      │  │ Collects this…   │  │ Summarizes new…  │
  │            Use → │  │            Use → │  │            Use → │
  └──────────────────┘  └──────────────────┘  └──────────────────┘
```

### 20A.3 States

| State | Appearance |
|---|---|
| Selected task | Accent-tinted raised tile with the shared raised shadow and a 2px accent bar on the leading edge, and one `aria-current="true"`. The tint matters in both themes: a plain raised fill is white on white in the light theme |
| Selected run | The same accent tint with the leading bar, one step lighter because the row sits inside a card |
| Running task | Warning-coloured dot in the row plus a `Running / awaiting input` badge |
| Paused task | `Disabled` chip; the row still reports its last outcome |
| Never run | `Not run yet` in the row's outcome line |
| Completed run | Success glyph, status, moment and duration |
| Failed run | Error glyph and the stable error code beside the moment |
| Running run | No duration yet; the status reads as running |
| Empty history | The history card states the task has no runs |
| No transcript | The run content card states the run stored no transcript |
| Read failure | The card reports the failure instead of showing an empty pane |
| Empty task list | Loaded, zero tasks, no error, no editor open: the empty panel plus a "Start from a template" heading and three template cards in a three-column grid (one column below 720px) |
| Error with empty list | Any displayed page error (task list, latest-run, or history reads alike) shows the error panel; template cards are not rendered, so the empty state never stacks over an error |
| Template opened | The create form opens prefilled with the template's title, instruction, cadence and schedule; project, permission, model and conversation mode keep their defaults; nothing is saved until Save task |

### 20A.4 Interaction

- Selecting a task moves the page; the previously selected run is released, and
  the first task is selected when none is.
- Selecting a run reads it in place through a bounded session read (60 newest
  messages, 20 000 characters per field) and moves the content card to it.
- The instruction is disclosed on demand and starts collapsed.
- Run now dispatches in the background, selects the run it admitted, and keeps
  the reader on the route.
- The conversation mode decides who owns a run's transcript: `perRun` opens a
  conversation for each run, and `reuse` continues the task's previous one while
  it still exists and still belongs to the same project and built-in mode.
  Otherwise open a new conversation; never resume an older matching run.
- The task form owns the page while it is open: the task column and the task
  page are not rendered, so the draft never competes with the page it came from.
- When the loaded task list is empty, three template cards sit beneath the empty
  panel. Each card is one `<button type="button">` with the template title,
  a cadence line generated from the template's own cadence and schedule
  (`Weekly · 22:00` style), a description clamped to three lines, and a
  `Use →` hint; hover uses the tile hover fill, `:focus-visible` shows the
  accent focus ring, and only the background transitions.
- Activating a template (click, Enter or Space) opens the create form with the
  template's title, instruction, cadence and schedule (hour, minute, weekdays)
  prefilled and focus on the title; the form remounts per template so the
  prefilled values follow the clicked card. No task is created until Save task,
  and project, permission, model and conversation mode keep their existing
  defaults. The cards are not rendered while loading, after a failed load, when
  any task exists, or while the editor is open.
- An interval task states a count with a minute or hour unit (5 minutes to 24
  hours, stored as minutes, refused outside that range). The value rides along
  with every armed cadence, so switching between a calendar and an interval
  loses neither, and the row reports the span instead of a clock.
- Ownership is derived, so the two windows are visible: the host keeps the newest
  100 runs per task and the page reads at most 200, and a run older than either
  leaves both the task's history and its transcript's `scheduledRun` marker. See
  [data storage](../03-runtime/04-data-storage.md) §4.11.
- Open conversation is the only action that leaves for the chat route. A
  scheduled run's conversation then shows a back row in the chat top bar,
  labelled with the route and, when the row's own origin is known, the task it
  belongs to; returning restores that task and that run, and steps back through
  the navigation history when this route is directly behind the conversation.
- Above 900px the task column sticks below the titlebar band; below it the
  column stacks above the page.
- Motion: colour and chevron transitions only, disabled under
  `prefers-reduced-motion`, including the running dot's pulse.


## 20B. Conversation references

### 20B.1 Purpose

Carry another conversation into a turn without retyping it. The
`pi-desktop://session/<id>` link is the whole interaction: a reader copies it
from the conversation overflow menu and pastes it into a Composer draft (issue
#1324, option B). Copy conversation ID stays the developer-mode identifier.

### 20B.2 Anatomy

```text
Conversation overflow                    Composer draft (unsent)
┌─────────────────────────────┐          ┌──────────────────────────────────┐
│ Pin conversation            │          │ continue from                    │
│ Create branch               │          │ [💬 Conversation · ab12cd34]     │
│ Copy conversation link      │          └──────────────────────────────────┘
│ Delete conversation         │
└─────────────────────────────┘          Sent user message
                                         ┌──────────────────────────────────┐
                                         │ continue from                    │
                                         │ [💬 Conversation · Nightly check]│
                                         └──────────────────────────────────┘
```

### 20B.3 States

| State | Appearance |
|---|---|
| Reference attached | The body link renders as a chat-icon chip named with the catalog's reference label and the referenced conversation's current title; the message shows no second block for it |
| Reference skipped | Nothing is attached; the body link still renders as that chip |
| Another local project | An explicitly submitted link uses the same chip and bounded excerpt without another confirmation. The chip alone does not prove that an excerpt was attached. |
| Self-reference | Dropped before any read, so the conversation itself is never a reference |
| Empty referenced conversation | The resolver attaches nothing and the message keeps the link |
| Chip activated | The referenced conversation becomes the active session |

### 20B.4 Interaction

- Copy conversation link writes `pi-desktop://session/<sessionId>` from the
  conversation overflow menu. The durable id is the reference; Copy
  conversation ID still exposes the bare id in developer mode.
- Sending a turn whose draft holds the link attaches a bounded excerpt of the
  referenced conversation: the 40 newest messages, 8 KB per field, 16 KB for
  the whole excerpt, newest last, and the count of earlier messages the bound
  cut. At most four links per message are resolved.
- The excerpt is stored on the message's attachment and quoted to the model as
  one `<session_reference name="…" session="…">` block, so later turns read the
  same reference and re-sending a message that still contains the link
  re-resolves it from that conversation's current content.
- Activating the chip opens the referenced conversation; the reference is a
  link, not a copy of that transcript.
- The chip names the conversation from its current title, so a rename — manual
  or the first-turn summary — follows through to every message that references
  it. The name recorded when the reference was made stays the fallback for a
  conversation this viewer no longer lists, and is the name the quoted block
  keeps for the model.
- The draft shows a pasted link as that chip, and the submitted text still
  carries the link: prose is never rewritten on the wire, and the attached
  excerpt is additive.
- Boundary: both chats must have a nonempty project path. Different local roots
  require the same current Host group (ADR 0249) or an explicit Composer target
  in another registered local group. An ordinary desktop user may also submit a
  standalone conversation UUID (case-insensitive). Explicit prose links after
  fenced code remain eligible even when examples fill the link limit.
  Self-links do not trigger a missing-excerpt warning. No additional prompt
  or new chip is required.
  Resubmitting a failed, cached or edited draft uses its current references,
  not a record of keystrokes. Restoring a queue automatically does not renew
  cross-project access; the model is told when the excerpt is unavailable.
  Internal messages cannot grant cross-project access. Self, missing, ambiguous
  roots and remote targets cannot create cross-project excerpts.
- User-message chips retain the draft's compact atomic outline, badge, label
  scale and 4px side margins, without the editing control. File and session
  markers are separated from adjoining words on send so they remain distinct.
  A mouse selection or Select All in the composer copies the selected text and
  node labels. Pasting back into that draft restores independent references;
  other apps and unrelated drafts receive plain text, not internal tokens.
  Skill and agent mentions keep their type icons and inline attachment order.
  A Skill uses its matching workspace and mode catalog title when available,
  otherwise its recorded ID. No catalog request is made for historical rows.
- In non-user prose a conversation reference is an inline run: it breaks
  with the line it sits on, so a reference too wide for the line continues on the
  next line and leaves the line it started on filled. Chromium never fragments a
  `<button>`, so this chip carries the button role and its Enter and Space
  behaviour on an activatable span.
- The chip carries the button role with a catalog-built accessible name and a
  tooltip naming the conversation it opens; it is keyboard-activatable and leaves
  the surrounding selectable message text intact.
- `pi-desktop://` is not yet an operating-system protocol handler; opening a
  link from outside the app is a separate change (issue #1324, option A). This
  section covers the in-app reference.
## 21. Acceptance criteria (all components)

1. All components use semantic color tokens from [07-ui-design-system.md](07-ui-design-system.md) — no raw hex
2. All interactive elements have visible focus rings (2px accent, offset 2px)
3. Layout shell metrics (46px titlebar row, ~275/48 sidebar, 280 context,
   compact composer with 1–7-line draft growth) match spec
4. Chat content band defaults to 760px and is user-resizable; user plates stay compact
5. ToolCallCard shows status, args preview, result preview, duration per [01-ui-ia.md](01-ui-ia.md) §5
6. PermissionCard shows tool name, risk, args, and three action buttons per [03-permission-ux.md](03-permission-ux.md)
7. Composer: Enter sends when Enter-to-send is on; when it is off, Cmd/Ctrl+Enter
   sends and Enter inserts a newline; Shift+Enter always inserts a newline;
   draft grows from one through seven visible lines then scrolls, and the single
   submit slot shows Send for a non-empty draft or an idle/empty draft, and Stop
   only for a running empty draft
8. Composer model × reasoning chip shows the provider/model pair; remains
   available for next-turn configuration during a stream; links to settings
   when unconfigured
9. Command palette opens at z-index 60, traps focus, supports keyboard navigation
10. Empty states always provide an actionable next step, not just a message
11. All components have correct ARIA roles and labels
12. Responsive collapse works at 800px and 640px breakpoints
13. Toasts stack top-center with variant icon + dismiss, auto-dismiss 4s/8s, pause on hover, and announce via `role="status"`/`role="alert"` per §17
14. Session import defaults to source grouping, offers project-path grouping, collapses all groups after scan/group changes, and exposes accessible group disclosure state per §18
15. Imported project paths materialize exactly once in the durable Projects index; path-less imports remain Temporary sessions and no filesystem directory is created
15a. Model-configuration import scans the same local stores independently, never sends secrets to the renderer, skips only equivalent providers (normalized endpoint, API style, and credential), preserves different credentials at one endpoint, and does not copy OAuth/subscription logins per §18.5
16. ProviderStudio shows compact defaults, vendor-account rows with edit/test/delete actions, add/edit dialogs, and AI service cards; secrets never render raw; every action remains keyboard reachable
17. Unread task outcomes appear on their session rows. A visible-current or
    aborted turn creates no durable notification.
18. The work panel opens and collapses as an in-flow right column without
    changing native window bounds; its inner divider resizes the panel target
    between 244px and the live budget, and cancelled divider gestures restore the prior
    panel width (ADR 0151)
19. Expanded sidebar session titles, project/group titles, and empty-state copy
    use the 13px compact token while primary sidebar actions remain at 14px


### Native deletion beside composer file chips

Deleting text before an inline file reference must not add a blank line or move
the chip to the next line. Keep native editing and undo/redo. Before a native
deletion, record the browser's target range and existing BR nodes; after input,
remove a newly created BR only when removing that exact node makes the draft
match the requested deletion. Never trim leading newlines or normalize all BRs.
Remember proven placeholder nodes weakly so native redo cannot restore them.
Explicit line breaks, IME composition, file references, and chip deletion retain
their normal behavior. Native undo of chip deletion restores its file-reference metadata
as well as its DOM, so submission and draft caching retain the path. Deleted
reference history is local to the current draft/workspace and is cleared on send;
pasting a private-use character alone must not restore an attachment. The input owns and disposes the native event listeners.

An empty last line keeps its own caret. Chromium drops the last break of a block:
a draft that ends in a newline paints no line of its own, and a caret left there
resolves to the line above and types the next keystroke there. The editor paints a
placeholder break — `<br data-composer-tail>` — after that newline, and every read,
index and caret path counts it as zero characters. The placeholder carries no
text, so it cannot be selected, copied or typed, never merges into a neighbouring
text node, and the draft string and its indices are unchanged; the end-of-draft
caret sits before the placeholder, on the empty line, and the placeholder is
inert after ordinary text. A terminal placeholder can remain as the browser's
undo anchor: undoing Backspace restores both the empty line and its caret.
At the draft end a single native edit inserts the real break and the layout
placeholder, so undo and redo cover both. Elsewhere Shift+Enter stays native;
plain Enter in multiline mode uses the same native line-break command instead
of introducing block wrappers with different caret offsets.

### Dialog long-text containment

Extension prompts keep the 420px rename-dialog width. Their heading column
can shrink beside the close button, full source paths wrap within that column,
and unbroken titles, labels, confirmation text and radio options wrap. Content
taller than the viewport scrolls inside the prompt, leaving actions reachable.
Input, selection, submission and dismissal semantics remain unchanged.

Project-delete descriptions and plugin dialog headings/outcomes also wrap long
project or plugin names instead of overflowing their existing widths. Project
instructions, memory and OAuth dialogs retain their existing bounded layouts.

## Round review reader

Local Review defaults to Last round (the latest modified user round). Its
scope dropdown also offers History, which reveals a separate user-round selector row,
independent of the chat's loaded message window. Transcript summary focus requests
carry their originating session; switching back to another conversation cannot
replay that request there or empty its file list beneath a populated history option.
Rounds without changes do not
replace Latest. Main and delegated Write/Edit evidence share a file list; actual
execution roots distinguish identically named files. Inline absolute labels and
Review file tooltips join relative paths using the recorded root's separator,
without rewriting snapshot paths or file-open requests. The file header opens all
of that file's recorded operations in order, without claiming a net diff.
The toolbar counts visible distinct root/path file groups, not operation records.
A file group appears only when its recorded additions or deletions are greater
than zero. Groups with both counters zero are hidden, including preview-limited
records, and excluded from the toolbar file count. This presentation filter does
not delete native evidence or omit operations from a retained file group.

Expanded file content has no fixed-height inner viewport or vertical scrollbar.
The outer Review scroll reserves its vertical scrollbar gutter before overflow
and owns vertical travel; the current file header sticks
below the toolbar within its file section. It is not reordered. A borderless ellipsis button after the summary totals opens a menu containing
only Word wrap and Context lines. Hovering Context lines opens a secondary
menu with 1/3/5 (first-use default 3); the choice is profile-wide, remembered
across sessions, panel reopening and application restarts. Invalid or missing
preferences use 3, and unavailable storage never blocks the current selection.
No context selector is shown in the main toolbar.
Toggle checks appear on the right. History options show date/time on the left
and Host-recorded added/deleted line totals on the right, before the check.
Totals count each successful native operation once, including delegated evidence,
and do not claim a net diff. Binary/truncated preview flags do not erase saved
valid counters; absent or unsafe totals show unknown instead of invented zeros.
The closed selector preserves the same left date/time and right green/red totals
before its arrow. File headings have no permanent button fill or border; their
file icon leads the row. A reserved disclosure slot immediately follows the
visible filename, including an ellipsized name, before the right-aligned statistics.
It appears on hover or keyboard focus, pointing right
when closed and down when open, without moving content. Filename and statistics
have a visible gap; execution roots are not rendered as extra diff rows.
A separate file ellipsis offers Open internally (disabled without the loaded
File Manager view; never auto-enables it), Open externally (OS default app),
and Open folder (system file manager, revealing the current file).
All three resolve the current exact file through session-aware authorized roots, not
a historical export or a same-named fallback. Stale session/project results are
discarded; lookup/open failures are visible without changing stored evidence.
Absolute and outside-root relative path labels use `.../basename`; full paths
remain in the title and stored evidence. Native review captures successful
approved Write/Edit mutations inside and outside the workspace, never Bash or
external-application changes. Outside snapshots do not grant rollback or general filesystem permissions.
Their file menu omits internal open and offers only external open and folder
reveal through explicit snapshot-bound user actions (ADR 0341). Other file-open
surfaces retain their existing authorization.

Both scope and historical round selectors reuse the shared native Select.
Review-only CSS opts into Chromium's customizable native picker: its base follows
the sidebar color, with a contrasting sidebar-derived selected fill (no system
blue). Only the first option's upper and last option's lower corners are rounded;
interior edges are square, including when an interior row is selected or hovered.
A single option has all four outer corners. The scope trigger is 24px high; the
round field stays 28px high. Both vertically center their text and arrow. Round
labels retain date/time and recorded counts with reserved arrow space. Native keyboard selection,
Escape dismissal and focus remain browser-owned. Shared primitives and the AI
Command shell selector are unchanged.
Only file action menus opt into compact density. Recorded operations have no
numbered title or dividing rule. One footer per file copies all its recorded
hunks or requests a Host-preflighted file rollback; chat's inline actions remain
unchanged. The copied sequence is not represented as a net diff.
Review headings and turn-summary file rows share compact 14px file-type glyphs
(Markdown, JSON, Python, code and document), while status stays in accessible
labels. Both Review ellipsis menus anchor to the trigger right edge, 4px below;
when space is insufficient they flip above and clamp within the viewport.
Pointer position within a button cannot move the menu. They remain body portals,
and ordinary right-click menus retain pointer placement.
Diff rows have one line-number gutter: deletions use old coordinates, additions
and context use new coordinates; EOF markers have no number. Numbered Review
rows omit the separate add/delete sign column but retain change backgrounds and
summary signs; chat inline rows are unchanged. Word wrap toggles wrapping without
introducing nested vertical scrolling. Unsupported
historical context has an explicit explanation and retains recorded evidence.
Expanded local Review hunks share the normal code block's syntax grammars,
selecting the language from the recorded file path. Each hunk highlights its old
and new sides independently using only recorded lines; context uses the new side.
For solid row backgrounds, only syntax colors below 4.5:1 are adjusted against
the composited context, added or deleted row. Open hunks remeasure when the
renderer reapplies its palette, including switches and edits to plugin themes
that keep the same light or dark mode. Diff backgrounds, line numbers,
copied patch text and normal code blocks stay intact. Headers, EOF markers and
unsupported or over-limit source remain plain text.
Syntax highlighting is on by default. Its checked menu item immediately below
Word wrap toggles the current expanded diff without closing it. The choice is
profile-wide and survives closing Review, switching sessions and renderer reload.
Remote Review retains its existing presentation. Chat inline review rows retain
their default layout and hash-guarded rollback; no Git or model behavior changes.

### Issue #2162 correction

Closing the connected Browser tab clears its connection. Subsequent session-only tools use that session's selected replacement page. Explicit closed targets fail; navigation never revives an invisible old tab. Verify close/reopen/snapshot/fill/click/navigate and final closure with `browser-background-session.test.mjs` and `BROWSER_CLOSE_CONNECTION_ONLY=1 node scripts/e2e-browser-background.mjs`.

### Issue #2164 correction

While a checkpoint estimate supplies context occupancy, use its recorded provider/model capacity, or the current exact session binding for legacy checkpoints. Keep historical request usage unchanged. Unknown capacity is marked approximate. Verify 20,619 / 1,000,000 = 2%, unknown routes, legacy records and usage after a newer request with `compaction-context-usage.test.mjs`.

### Fork activation selection ownership (#2086)

Activating a completed session fork clears the previous selectingSessionId together with its visible pane switch. A superseded fork only lists its durable child and does not clear a newer pending selection. This prevents stale switching UI from hiding the activated branch.

### File Manager mutation validation (#2184)

The bundled File Manager validates each create/rename name before filesystem writes. Valid names return canonical entry metadata after create, rename or move. Empty names, dot segments, separators, control characters, Windows-reserved names and trailing dots fail with INVALID_NAME. Existing destinations fail with EXISTS; containment and protected-path gates remain enforced.

### Remote plan artifact preview (#2789)

A remote session's plan/goal approval artifact and history-card artifact path open the remote workspace view's read-only file preview through the same `fsRead` channel the view already uses; the file-manager preference a local session would pick is downgraded to that preview, and tool, browser, subagent, and other plugin tabs stay closed. The history card's artifact button enables when the session has `canReadWorkspace` even though local tools are unavailable. Each request fires once; the preview is not restored after the panel closes or the session switches. Verify routing, background-session behavior, and the closed non-file tabs with `remote-plan-artifact.test.mjs`.

### Native Pi file references (#1853)

User-initiated file reads, directory listings, reference resolution and file search use the native session's sidecar-projected project path. Native identities never query Desktop session storage or fall back to the selected workspace. Missing/replaced sources fail closed. Existing local file containment and explicit external-file rules still apply; this grants no model tools or attachments. Native sessions have no Desktop scratch directory.

### File Manager line references

Select a saved range in the local File Manager's source editor. **Add to chat**
and copying then pasting into the Composer insert the same removable
`gpt.py (85:86)` chip. A single selected line displays as `gpt.py (85)`.
Only the file path and inclusive source line numbers enter the draft. Other
clipboard consumers still receive the original plain text. Unsaved edits allow
plain-text copy and suppress line references until the file is saved or reloaded.
At the four-reference limit, another paste shows the limit warning and inserts
the plain text instead of consuming it without changing the draft.
Selections longer than 4,000 lines or outside positive signed 32-bit line
coordinates use plain-text paste. Main applies the same workspace spelling
normalization as Composer (separators and trailing slash), while retaining
the lexical and real-path project containment checks.

At turn execution the Agent calls the existing Host Read for each distinct
range and adds its bounded result to the model request. Read uses the saved
file at execution time, including for queued sends. Source views with no
project file identity and clipboard data from another project use normal text
copy/paste. See [File Manager line references ADR](../../adr/file-manager-line-references.md).

With a compatible File Manager, drag a regular file from the local tree onto
the active session's Composer. The drop adds a removable whole-file card to
the current draft, preserving existing text. Sending remains a separate
action. Directories, symbolic links and remote files have no Composer drag.
An isolated worktree session does not accept a file from the project checkout.
Dragging within the tree continues to use the plugin's normal move behavior.

Line ranges coexist with native disk-file references in one prompt and input
history. Each attachment has one reference kind: line selections retain their
scoped Read path, while registered disk files retain metadata-only dispatch.
Combining `lineRange` and `localReference` on one attachment is invalid.
