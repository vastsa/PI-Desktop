---
title: Start here
description: A short orientation to the PI-Desktop product and its documentation.
---

# Start here

PI-Desktop is a local-first AI coding agent desktop client. The app keeps the
workspace, host process, agent runtime, and provider configuration visible and
inspectable while still making everyday coding work feel direct.

## Choose a path

| If you want to… | Start with |
|---|---|
| See what the app looks like | [Screens](/guide/screenshots) |
| Run recurring local tasks | [Scheduled tasks](/guide/automations) |
| Batch tool calls in a sandbox | [PTC mode](/guide/ptc) |
| Summon specialists & run Plan/Goal | [Session Experts](/guide/session-experts) |
| Add an MCP catalog and its key | [MCP market](/guide/mcp-market) |
| Understand what is shipped | [Product scope](/spec/01-product/01-product-scope) |
| Learn how the system fits together | [Architecture](/spec/02-architecture/01-architecture) |
| Trace a protocol or storage boundary | [Runtime specs](/spec/03-runtime/01-ipc-protocol) |
| Build an extension | [Plugin development](/plugin-development) |
| Understand why a decision exists | [ADR index](/adr/README) |
| Validate a user-visible change | [E2E test plan](/spec/06-delivery/04-e2e-test-plan) |

The Chinese entry follows this same path: [open the bilingual guide](/zh-CN/guide/)
to read the localized orientation and jump into the matching topic map.

## The mental model

```text
Renderer UI  →  Electron orchestration  →  Rust host core
      ↓                    ↓                       ↓
  transcript          pi Node sidecar          SQLite + processes
```

The renderer owns presentation. Electron main coordinates desktop capabilities:
window lifecycle, IPC routing, process supervision, the update client, and the
plugin, MCP-bridge, and optional loopback MCP-control services. The Rust host
owns tool execution and the workspace sandbox, the permission gateway, plugin
host services, RPC, and persistence. The pi sidecar owns the agent loop and
provider-facing model work.

## Adjust a model's context window

Open the model menu in the Composer and drag the size at the end of a model
row, or scroll over it. For example, set a 1000K model to 20% to use 200K.
Focus the size and use Left/Right for 1% steps (Shift for 5%), Home for the
minimum, or End to reset. Double-click also restores the full window.

The preference follows that model on that provider across sessions. Windows
of 128K or less stay unchanged. The usage ring updates immediately; reducing
the window can trigger automatic compaction before the next request, not in
the middle of a response. Check the ring details for the effective window.

## Keep a running task going through an outage

In **Settings → Agent Behavior**, enable **Retry until success** before
starting the task. Keep the app running. Eligible failures, including those
while automatically summarizing context, retry less often during long
outages. A provider can require a longer wait. **Retry policy** adds
provider-specific exceptions; it does not enable unlimited retries by itself.
Requests may incur charges until you press Stop. Hover or focus the countdown
for the last error. After stopping, open the logs folder from **About** and
look for `provider.retry.stopped` in `app/provider.log`.

## Working with the docs

The documentation is English-first at the source-of-truth level. The [中文入口](/zh-CN/)
provides the same information architecture and a complete translated companion
for every specification. Each Chinese page links back to its English source;
technical identifiers remain unchanged so search and cross-reference paths stay
stable. Use global search when you know a term, protocol method, or decision
number; use the sidebar when you are exploring a domain.

## Before you change a boundary

1. Read the relevant spec.
2. Check the linked ADRs and the decisions log.
3. Update the E2E scenario when behavior is user-visible or protocol-visible.
4. Run the narrowest useful validation, then record the result in the change.

See the [AI development workflow](/spec/06-delivery/03-ai-development-workflow)
and [change checklist](/spec/06-delivery/05-change-checklist) for the complete
repository rules.

## StepFun Plan

See [StepFun Plan setup](stepfun.md) for the subscription endpoint and model configuration.
