---
title: Programmatic tool calling
description: Use scripts for multi-step tasks while keeping normal approvals and a readable activity trail.
---

# Programmatic tool calling (PTC)

## Release note (unreleased)

Choose **PTC** in the Composer Base Mode selector. To start new sessions in
PTC, change **Settings → Behavior → Session defaults**. Existing defaults stay
as they are. Select **Agent** in the same selector to return to direct tool
calls. Switch into or out of PTC between turns. If a turn is running, wait for
it to finish or choose **Stop**, then switch again. A refused switch keeps
your draft and does not send or queue the prompt.

The retired `/ptc-mode` and `/agent-mode` slash commands have been removed;
switch Base Modes (`Agent` / `PTC`) via the Composer selector, and use
[Session Experts](/guide/session-experts) instead of custom modes.

If you previously enabled Codemode, Agent and custom modes or stages
with Agent permission can still use scripts alongside direct calls.
Choose **Settings → Behavior → Execution → Disable Agent scripts** to turn that
off. This one-way action disappears after use and does not change PTC or your
default mode. New profiles have no Codemode switch.

Try: “Find the five most frequent errors in the project logs. Return counts,
one representative line per error, and the names of any files you skipped.”
The model can write one short JavaScript program to read, group and filter the
data. Only the script's output needs to go back to the model. This is not a
privacy guarantee: a script can choose to return the data it reads.

Open **Tool script** to see its code, individual tool results and recorded file
changes. The permission prompt applies to the displayed action, not the whole
program. If you deny publishing after a file was saved, the file remains saved.
After Stop, inspect completed changes and verify any uncertain operation before
retrying it. For a single small read, Agent usually avoids the startup cost.

Plugins keep using `pi.agent.registerTool`. Enable the plugin or MCP server for
the current project as usual. The model uses ToolSearch to activate its tools
before the next script. If a plugin tool or saved MCP server changes during
approval, the script cannot use the replacement. Check completed actions
before retrying in a new turn. This also applies to legacy Agent scripts.
Skill instructions go directly to the model. User
questions, planning, delegation and device approvals stay outside scripts.
For example, `@explorer` delegates directly. The delegate uses its own tools,
not PTC. A file or folder named `explorer` in the project root takes precedence.
With memory writes enabled, the official Enhancements plugin can save a fact
through a PTC script. Plan and Goal still allow recall only.

To manage [scheduled tasks](automations.md), try “List this project's scheduled
tasks and change the daily review to 15:30.” These controls run outside the
script. A task does not inherit PTC from the conversation that created it:
new tasks default to Agent. A task explicitly saved as PTC runs ordinary work
through scripts even when it starts automatically.

The LAN WebUI shows PTC history read-only. Send messages, approve tool calls
and change the model on the desktop. Pairing a phone does not grant these rights.

## Upgrading and going back

Custom file-based modes (previously managed under **Settings → Modes**) are
retired in favor of plugin-packaged [Session Experts](/guide/session-experts).
Before upgrading from an older release that used custom modes or a mode named
`ptc`, quit Desktop and back up the entire data directory (including any custom
mode folders).

To migrate a legacy custom mode, package its instructions, skills, and tools
as a Session Expert plugin following
[Plugin Development § 6.19](/plugin-development#_6-19-session-experts).

The upgrade to database version 41 creates a verified `pi.sqlite.v40.bak`
before migrating version 40; this step also carries the Epoch 2 runtime
migration. The same upgrade still runs the PTC migration from version 39 and
keeps a `pi.sqlite.v39.bak`; upgrading from version 38 also keeps a separate
`pi.sqlite.v38.bak` before adding the context strategy cache. Later schema v42
and v43 upgrades each take a verified backup of the preceding database before
migrating. Schema v44 upgrades a stable v43 database that predates Epoch 2 with
a verified `pi.sqlite.v43.bak`, adding the Epoch 2 columns and tables and
archiving legacy task state; a database that already ran the v40-to-v41 Epoch 2
step is only stamped. These database copies are not full profile backups.
Older builds refuse the newer database, even if you change the default back
to Agent. To go back, quit Desktop, preserve the upgraded directory, and use
the older app with a **separate copy of the complete pre-upgrade backup**.
Later changes remain in the upgraded directory and require the newer app.
Do not edit SQLite, lower its version or overwrite the upgraded profile.
