---
title: Session Experts
description: Understand Base Modes, Plan/Goal Tasks, and Session Experts in PI-Desktop.
---

# Session Experts

Session Experts let you summon specialized, versioned plugin assistants into a
local conversation without changing how you switch execution modes or run
structured tasks.

## Three independent concepts

Every local session combines three orthogonal choices:

| Concept | What it controls | When you can change it |
|---|---|---|
| **Base Mode** (`Agent` / `PTC`) | How ordinary turns execute tools (direct calls vs. JavaScript scripts in a sandbox) | Switch between turns in the Composer Base Mode selector (subject to the Expert's allowed modes) |
| **Task** (`Plan` / `Goal`) | Structured, host-managed workflow occupying the session's single task slot | Start via `+`, Command Palette (`Cmd/Ctrl + Shift + P` or `Cmd/Ctrl + K`), or `/plan` / `/goal`; mutually exclusive while active |
| **Session Expert** | Plugin-provided specialist with its own instructions, private tools/MCP/skills, saved state, and pre-completion checks | Pick on a New Task Draft before sending the first message; locked to that session afterwards |

## New Task Draft

When you open a new local task, it starts as a pure in-memory **New Task Draft**:

- Your typed text, chosen Base Mode, pending Task chip (`Plan` or `Goal`), and
  summoned Expert stay intact as you tweak options before sending.
- The session is persisted to disk only when you send the first message.
- If you quit the app before sending, the unsent draft is discarded cleanly.

## Summoning, inspecting, and clearing an Expert

1. Open the **`+`** drop-up menu at the bottom-left of the Composer.
2. Choose **Summon Expert** and pick an Expert from the list (only each enabled
   plugin's `latest` version appears for new tasks).
3. The selected Expert appears as a compact toolbar chip showing its avatar (or
   monogram fallback) and up to **5 characters** of its name. In narrow windows
   (`<= 560px`), only the avatar is shown at rest.
4. Hover over (or focus) the chip to open the **Expert Hover Card** with the
   full name, version, source plugin, lifecycle status (`Draft`, `Locked`,
   `Upgraded`, or `Unavailable`), description, and supported Base Modes.
5. **Before the first message:** hover the chip and click **`×`** (or select
   **None** in **`+` → Summon Expert**) to remove or swap the Expert.
6. **After the first message:** the Expert is permanently locked to the session
   so its private tools, state, and history stay consistent. Start a new task to
   use a different Expert.

## Starting Plan and Goal Tasks

You can activate a **Plan** or **Goal** task in any of three ways:

- Open the bottom-left **`+`** menu and choose **Plan** or **Goal**.
- Open the Command Palette (`Cmd/Ctrl + Shift + P`, or global search with `Cmd/Ctrl + K`) and run the corresponding task action.
- Type `/plan` or `/goal` anywhere in the Composer (followed by a space or picked
  from the autocomplete menu).

When activated, the task appears as a pinned **row-1, column-1 chip** in the
Composer while keeping your cursor at the exact position in your text. Press
`Backspace` next to the chip (or click its remove icon) to clear it before
sending.

The `/` command menu is streamlined to five built-in commands:

| Command | Action |
|---|---|
| `/plan` | Pin or toggle the Plan task chip |
| `/goal` | Pin or toggle the Goal task chip |
| `/new` | Start a new task draft |
| `/compact` | Compact conversation context |
| `/fast` | Toggle fast mode |

Task behavior highlights:

- **Exclusive task slot:** only one Task (`Plan` or `Goal`) may occupy a session
  at a time. Trying to start another while occupied is rejected with
  `TASK_SLOT_OCCUPIED`.
- **Plan revisions & external edits:** you can iterate on a Plan across multiple
  revisions before approving. If a `.pi/plan/*.md` file is edited outside the
  app before approval, PI-Desktop detects the hash mismatch
  (`PLAN_FILE_MODIFIED`) so you can review the updated bytes first.
- **Goal controls:** staged Goal runs can be paused, resumed, or terminated.
  Once a Goal completes or is terminated, the task slot opens again.

## Expert Confirmation Cards and loop protection

Some Experts verify outputs before finishing a reply, submitting a Plan draft,
or completing a Goal stage (`beforeTurnFinish`):

- When an Expert needs a business decision (separate from tool permission
  prompts and Plan approvals), it pauses the turn and renders an **Expert
  Confirmation Card** with a summary, optional preview file link, action
  buttons, and an optional note field when enabled.
- While a confirmation card is waiting, sending a **Steer** message is blocked
  (`EXPERT_CONFIRMATION_PENDING`). Resolve the card or stop the turn first.
- If the app restarts while a confirmation card is pending, it is restored as
  **interrupted** (grayed out and non-clickable).
- Experts normally control how many times they ask the model to revise within a
  turn. As a safety net against infinite loops, every **256** consecutive
  revisions triggers a **loop protection confirmation card** asking whether to
  continue or stop.

## Upgrades, disabling/uninstalling, forking, and surface limits

- **Smooth plugin upgrades:** when a plugin replaces its Expert version, older
  sessions automatically upgrade on the next message you send and show an
  upgrade notice in the Expert Hover Card.
- **Breaking plugin upgrades:** when a plugin keeps the previous version
  alongside `latest`, new tasks use `latest` while existing sessions continue
  running their original version.
- **Disabled or uninstalled plugins:** bound sessions show an **Unavailable**
  badge and banner (`EXPERT_UNAVAILABLE`) instead of silently dropping the
  Expert. Re-enabling or reinstalling the plugin restores the session.
- **Forking a session:** forking copies the bound Expert and its isolated state
  snapshot (`ctx.state`) into the new session, while resetting any active Plan
  or Goal task slot so the fork starts clean.
- **Surface limits in v1:** the LAN WebUI displays Expert sessions read-only
  (send messages and resolve confirmations on desktop). Remote workspaces do
  not support Session Experts yet, and Expert-bound sessions cannot be moved
  onto a remote workspace.

## Building your own Expert

Developers can package custom Session Experts as regular PI-Desktop plugins —
see [Plugin Development § 6.19 Session Experts](/plugin-development#_6-19-session-experts).
