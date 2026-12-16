---
title: Programmatic tool calling
description: Use scripts for multi-step tasks while keeping normal approvals and a readable activity trail.
---

# Programmatic tool calling (PTC)

## Release note (unreleased)

Choose **PTC** in the Composer or enter `/ptc-mode` before a prompt. To start
new sessions in PTC, change **Settings → Behavior → Session defaults**.
Existing defaults stay as they are. The former Codemode switch is no longer
shown. Use `/agent-mode` to return to direct tool calls.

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
before the next script. Skill instructions go directly to the model. User
questions, planning, delegation and device approvals stay outside scripts.
