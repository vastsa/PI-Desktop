---
title: Programmatic tool calling
description: Use scripts for multi-step tasks while keeping normal approvals and a readable activity trail.
---

# Programmatic tool calling (PTC)

## Release note (unreleased)

Choose **PTC** in the Composer or enter `/ptc-mode` before a prompt. To start
new sessions in PTC, change **Settings → Behavior → Session defaults**.
Existing defaults stay as they are. Use `/agent-mode` to return to direct tool
calls. Switch into or out of PTC between turns. If a turn is running, wait for
it to finish or choose **Stop**, then switch again. A refused switch keeps
your draft and does not send or queue the prompt.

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

Before upgrading, quit Desktop and back up the entire data directory. If you
defined a custom mode named `ptc`, **also back up its folder separately**.
The database backup does not archive mode files. After upgrade, **Settings →
Modes** marks the old definition as reserved and shows the modes directory.
Desktop will not rename, overwrite or reset it. To edit the custom mode again:

1. Quit Desktop. Copy the entire `ptc/` folder, including prompts, skills and
   templates, to a safe location outside the modes directory. Keep this copy
   unchanged. Do not delete the original to clear the warning.
2. In the modes directory (normally `~/.pi/modes/`), rename `ptc/` to an unused
   name such as `my-ptc/`. Change `name: ptc` to `name: my-ptc` in `mode.yaml`
   or the `mode.md` frontmatter. Update references to the old name.
3. Reopen **Settings → Modes**. Check that `my-ptc` is available and still has
   your instructions and permissions. Use it for new custom-mode sessions.
   Renaming the folder does not redirect existing sessions.

For a new builtin prompt override use the PTC editor template and keep its
`builtinOverride: ptc` line. Do not add that marker to a legacy custom mode.

An existing session with its matching snapshot keeps its saved policy and
instructions. The old Codemode preference applied only to Agent, so a saved
custom `ptc` session keeps direct tools and does not gain the script tool.
If that session needs private roles or skills, finish the work before
renaming the mode. The original YAML bundle must still match the snapshot.
Moving or replacing it makes those resources unavailable in old sessions;
they do not silently switch to global roles or the new builtin's skills.
A session without a matching snapshot or run opens in
Plan instead of gaining write access. A new session requested by an extension
from a legacy `ptc` mode also starts in Plan. To use builtin PTC, switch away
from the old mode, then explicitly select PTC.

An existing workflow that returns to `ptc` now returns to Plan. If its saved
definition is damaged or the change would exceed 256 KiB, the upgrade stops
that run and opens the affected conversation in Plan unless you already
switched away. History and the original snapshot are preserved. Review the
mode file and any completed work before starting a new run.

In a mode file, change `returnTo: ptc` to `returnTo: my-ptc` for your renamed mode or
`returnTo: builtin:ptc` to select the new builtin. Start a new run to use the
edited definition. Old defaults and scheduled tasks with the previously
unsupported value `ptc` keep their effective Agent behavior. This also applies
when syncing, restoring an older configuration or importing a legacy
`scheduled-tasks.json` file. To share a PTC default,
upgrade both devices and select PTC on one of them.

The upgrade to database version 41 creates a verified `pi.sqlite.v40.bak`
before migrating version 40. The same upgrade still runs the PTC migration
from version 39 and keeps a `pi.sqlite.v39.bak`; upgrading from version 38
also keeps a separate `pi.sqlite.v38.bak` before adding the context strategy
cache. These database copies are not full profile backups.
Older builds refuse the newer database, even if you change the default back
to Agent. To go back, quit Desktop, preserve the upgraded directory, and use
the older app with a **separate copy of the complete pre-upgrade backup**.
Later changes remain in the upgraded directory and require the newer app.
Do not edit SQLite, lower its version or overwrite the upgraded profile.
