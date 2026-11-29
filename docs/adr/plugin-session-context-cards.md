# ADR: Data-only plugin cards for local sessions

- Status: Implemented candidate
- Related: [host-rendered Settings surfaces](0287-host-rendered-plugin-scenic-settings-surfaces.md), [plugin session selection](0331-plugin-session-follow-and-work-panel-reveal.md)

## Context

A session can have plugin-owned records, such as tasks. Displaying a few text
rows and selecting a record should not require giving a plugin access to the
shell's renderer or giving the renderer control of a global command dispatcher.

## Decision

A dedicated low-risk grant, `ui.contextCards`, admits manifest groups and two
fixed operations in the existing plugin child process. The main window reads
all eligible groups for the selected local session with a single invocation.
Electron main owns validation, quotas, deadlines and the ephemeral mapping
from each returned group generation and row ID to the plugin's own message.
The shell owns rendering and sends identifiers only. No plugin UI code, HTML,
CSS, file paths, command names or arbitrary host payloads cross this surface.

## Alternatives

A renderer slot or plugin panel would ship code for a data display and would
need a broader grant. Forwarding arbitrary panel channels or commands would
also make a row's meaning depend on global dispatch. Fixed process callbacks
avoid both problems while reusing the existing process lifecycle and transport.

## Consequences

Reads are snapshots, not subscriptions. A hung or broken provider loses its
group, not its peers or the session. A refresh invalidates the old actions;
plugins can use ordinary, separately granted APIs inside their callbacks.
There is no change to persisted plugin data or to plugins that do not opt in.
