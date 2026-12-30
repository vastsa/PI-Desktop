# 05. Onboarding

## 1. Decision

First-run help is a short, skippable **startup guide** modal (§3). The former
inline chat-home checklist is removed so users are not guided twice
(issue #2431). The host-side onboarding state (`app.getOnboarding`) is still
read but no longer rendered.

## 2. Non-goals

- account signup
- cloud sync setup
- long product tour overlays

## 3. Startup guide

A modal shown when the shell first becomes interactive (after the boot
splash). Implementation: `features/startup/` (`app-overlay-model.ts` holds the
rules, `AppOverlayHost.tsx` owns presentation).

- **Audience**: users with a usable chat model (an enabled, credentialed
  provider with at least one non-image model) are *returning* users; everyone
  else is *new*, even with other configuration or data. Decided once per
  launch; configuring a model during the guide does not switch the audience.
  - *New*: **Model** → **Plugin launcher**.
  - *Returning*: **Plugin launcher** only.
- **Model step** embeds the same Models destination as Settings
  (`SettingsDestinationContent tab="agent"`). It is optional: *Set up later* /
  *Skip* move on without a model; the footer shows whether one is ready.
- **Plugin launcher step** is two columns. Left: the resolved
  `openPluginLauncher` binding as keycaps (user overrides respected), a status
  line, *Open plugin launcher* and *Change shortcut* (ends the guide and opens
  Settings → Shortcuts). Right: a static thumbnail of the launcher panel.
  Keycaps start dimmed and turn active once the user opens the launcher — Main
  forwards `pluginLauncher/event/shown` to the main window, and a matching
  keydown that reaches the window counts too. The step can be skipped.
- **Automatic guide shows once**: Skip, close, `Escape` or Finish marks
  `STARTUP_GUIDE_VERSION` done in renderer `localStorage`
  `pi.desktop.startupGuide` `{ completedVersion }`. Bumping the version shows
  it again. A blocked store degrades to showing the guide.
- **Replay**: Settings → About → *Startup guide* opens the guide for the
  user's current state. A replay never writes the completion marker. While it
  is up, Settings waits underneath and returns when the guide ends.
- Not shown in screenshot capture (`window.__PI_CAPTURE__`) or after
  automation calls `window.__PI_DESKTOP__.skipStartupOverlays()` (the shared
  E2E renderer client does this on connect); suppression records nothing as
  seen and also keeps the release cards off.

## 4. Release update cards

Release notes are a card group over the shell: a centered card with a narrow
rail on its right. It is a dialog — the scrim blocks the shell, Tab stays
inside, and native plugin views are hidden while it is up — but not a task
dialog: only the rail walks it or retires it. Copy is bundled per release under
`apps/desktop/src/features/updates/content/` — English is required and is the
baseline, and a locale without its own copy falls back to it.

- Off while `RELEASE_UPDATE_CARDS` is empty (the default) or the release has
  no cards. Its id is the release version.
- Shown at most once per release. The record is written when the cards are
  actually on screen, so a capture or automation run never marks them seen.
  State: `localStorage` `pi.desktop.announcement` `{ shownIds }` (bounded —
  the key the old announcement record used, so a release already announced is
  not repeated as cards after upgrading).
- One card at a time, in place: there is no stacked-card peek and no slide.
  The frame, the rail and the scrim stay put and only the content column fades,
  so stepping through cards never flashes the whole surface.
- Navigation: Up walks back (disabled on the first card) and Down walks
  forward; on the last card Down *is* Close. `ArrowUp`/`ArrowDown` do the same
  from inside the card and `Escape` closes only on the last card. There is no
  always-on close button, so a release cannot be retired before it was read.
- Card anatomy: category chip, title, two short paragraphs, the credit for the
  change (`implemented by @author · PR #nnnn`, both linking to GitHub or the
  plugin changelog), one preview of the real surface, and one destination. A
  preview is a 1:1 slice that runs that surface's own state machine — composer
  runtime metrics (and the stop form its send button takes while a turn runs),
  thinking excerpt, the goal bar above the composer, the sidebar's Recent
  sessions section, browser tab mute, file list, memory list, memory compaction
  — never an illustration.
- During 0.25.2 prereleases, About offers the upcoming stable 0.25.2 stack
  for manual preview only. Upcoming stacks neither launch nor consume a seen
  id. Starting with the stable build, normal once-per-release rules apply.
  The stable stack replaces the beta preview with five inert examples: Plan
  and Goal under +, find in conversation, session experts, per-model context
  limits and a scheduled task targeting an existing chat. Each plays once per
  visit and holds the result. Only the expert example pans between controls.
  Reduced motion goes directly to a result without a timer. No example takes
  focus, reads real conversation data or writes a preference.
- The 0.25.0-beta.5 stack shows turn usage, idle chat archiving, context
  compression, the preview program and Chrome sign-in import, in that order.
  These are inert examples, not current preferences. They never read Chrome
  profiles or change settings. The first action opens PR #2949; the others
  open Behavior, Chat, About and System settings respectively.
- The 0.25.0-beta.3 preference cards carry the shipped controls: Show
  thinking and Fold finished thinking on the reasoning card. They start at the
  current values, write the real setting when clicked (optimistically, rolled
  back if the save fails), and replay the slice — the preview and the app never
  disagree. The sidebar card carries a drag handle that resizes its own Recent
  sessions list in memory, like the sidebar it copies; it writes no setting. A
  slice that needs the room keeps one card height and trades description height
  for a taller stage.
- Destinations: Settings (a dialog above this one — the cards are unmounted
  while it is open and come back on the same card), a built-in page, a plugin
  page (navigating retires the cards), and `https://` links only for the system
  browser.
- Settings → About lists one row per shipped release — version number, how many
  cards it has, and *Open* — above the update-method row. Only releases that
  actually carry cards are listed, newest first, and at most five of them; a
  release marked upcoming says so on its row. Versions coexist: opening an older
  one does not consume the newer one, and any release can be opened again.
- Opening a row closes Settings first so the cards get the screen back. A replay
  opens the chosen release at its first card, never clears the seen record, and
  never re-arms the automatic show.

## 5. Modal priority and cooperation

The startup guide and the Settings dialog share one host and only one is
mounted: **guide > settings**. At launch the guide is decided first; a Settings
request made while it is open is kept and opens afterwards. The model
configuration inside the guide is part of the guide, not a Settings request.

The update cards are their own dialog and win nothing by being earlier: while
the startup guide or Settings is up, `AppOverlayHost` owns the screen, the cards
are not mounted at all, and they appear after that dialog closes — on the same
card they were on. That is why a first launch shows the guide first and the
cards second.
