# ADR — Skip explicit quit confirmation when idle

## Status

Proposed. Amends D363.

## Context

An unconditional warning about interrupting work appears even when the user
only opened history. Tray Quit also brings a hidden window to the foreground.
The visible session alone cannot establish whether it is safe to exit.

## Decision

Electron Main skips the warning only after checking work across sessions and
verifying that the same Host and sidecar still report an idle application.
The sidecar reports activity in memory so checking native Pi turns needs
no history scan. A pending continuation counts as work even after its process
exits. A historical claim does not by itself count as work; an active
successor is detected by Main. If verification fails or exceeds one second, keep the
cancellable prompt. On Windows a focused secondary window also retains the
confirmation, even when the app reports idle.

## Consequences

Idle Quit no longer offers an undo step. Saving, shutdown order, update
restarts and window-close preferences are unchanged. There is no new setting
or migration.
