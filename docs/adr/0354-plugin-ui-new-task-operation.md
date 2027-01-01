# ADR 0354: Plugin-only ui/newTask desktop-control operation

- Status: Accepted
- Date: 2026-12-22
- Related: ADR 0208, ADR 0237

## Context

A plugin with a user-facing surface (for example a floating toolbar) wants to
take the user to a fresh unsent task, the same action as the native New Task
menu command. `session/create` creates a durable unsent session through the
session IPC contract, which is not the same behavior: it does not reuse the
renderer's blank-task slot, project draft handling, or composer focus, and it
can be reached by generic callers.

## Decision

The reviewed `desktop.control` catalog gains the plugin-only write operation
`ui/newTask`. It takes no arguments, requires a trusted plugin context and
`desktop.control`, must be started directly from a trusted user gesture, and is
excluded from the external MCP catalog. A call without that gesture is refused
with `PERMISSION_DENIED` and stays focus-neutral. On success it
returns `{ ok: true }` after restoring and focusing the main window and
delivering the existing native `newTask` application-menu command to the
renderer. The wait for the main window is bounded and cancellable; a timeout
or cancellation returns `TIMEOUT`, or the caller's abort reason when that
reason is an `Error`, without restoring, focusing, or sending later. The
renderer's current `newTask` handler keeps ownership of
handler keeps ownership of
blank-task reuse, project draft handling, and composer focus. The operation
never creates a session or sends a message, and is not registered when the host
does not wire the native command.

## Consequences

- Authorized plugins can discover and invoke exactly one new UI action without
  receiving a general menu command channel or arbitrary IPC.
- Existing session creation, draft, and focus semantics are unchanged because
  the native command path is reused.
- The operation is additive and does not change persisted data or existing
  plugin APIs.

## Alternatives

- Expose a generic `ui/menuCommand(command)` operation: rejected because it
  would let plugins trigger arbitrary native menu actions.
- Reuse `session/create` from plugins: rejected because it bypasses the
  renderer's New Task handling and creates durable state.
- Hard-code a specific plugin or panel: rejected because the host contract must
  remain plugin-agnostic.
