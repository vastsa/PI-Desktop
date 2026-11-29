# Session context — release note

The message pane can now show the session checkout's Git branch and commits, recorded file changes, and Task subagents in one native context card. Open a row to inspect its history, review its changes, or follow a delegation. A narrower pane uses an icon and popover instead of taking space from the conversation. No plugin is required for these four groups.

Plugins can request `ui.contextCards` to contribute data-only groups to the active session. Session Orchestrator can also opt into a one-level worker hierarchy in the sidebar. Turning the plugin off restores the flat session list and removes its collaboration group; the native context remains available.
