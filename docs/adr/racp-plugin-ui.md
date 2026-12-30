# ADR: Use plugin interfaces from a paired device

- Status: Accepted for implementation
- Date: 2026-12-30
- Decision: D696
- Related: [Unified control](racp-unified-control.md), [Embedded browser](racp-embedded-browser.md), [ADR 0104](0104-plugin-contributed-work-panel-views.md), [View scope](plugin-view-placement-and-scope.md), [Context cards](plugin-session-context-cards.md)

## Context

A plugin's view or panel is a web page in a sandbox of its own: a partition, an
egress allowlist and a bridge that knows the plugin by its web contents. Serving
that page to a phone would need all three again outside the Host, and a plugin's
files would leave the computer.

## Decision

1. **The page stays in the plugin's sandbox on the Host.** The client uses it through
   pictures and input, like the [embedded browser](racp-embedded-browser.md). The
   bridge, permissions, partition and egress policy are the ones Desktop applies.
2. **A device gets a page of its own**, laid out for its screen and never shown on the
   computer. It cannot disturb a page the user has open there, and does not follow
   Desktop's selected conversation. What the plugin stores is shared; what a page
   only holds in memory is not.
3. **A page belongs to the device that opened it.** It closes with the device, with the
   plugin, after two minutes unseen, or when a fifth page opens.
4. **A page cannot open a window** on the computer or on the device.
5. **Context cards and text actions are data**, so they are plain operations. A card
   action must come from the device's own last read.
6. **Everything requires `owner`**, because a plugin acts with grants the user gave it.
7. **`pluginRendererCall` belongs to the Desktop shell.** It serves plugin code that runs
   inside Desktop's renderer, which no client runs. As an operation it would call any
   method of any plugin, which the unified control ADR rules out.

## Consequences

- Every IPC channel is now covered, client-local, shell-only or retired. The pending
  list is empty and a new channel must be decided when it is added.
- A page that asks Desktop to dock, float or lay out its view is refused, because it is
  not on the screen. Consent dialogs of a plugin still appear on the computer.
- Drag and drop, hover, sound and file dialogs stay on the computer.

## Alternatives

- Serving plugin files to the client and relaying its bridge: smoother, but it repeats
  the sandbox in every client.
- Showing the page that is open on Desktop: rejected, it has the wrong size and two
  people would steer it at once.
