# Session context — release note

The upper-right card shows the active local checkout, recorded changes and Task delegations without moving the conversation. There is no open-on-entry setting; toggle it from the toolbar or with `Mod+Alt+B` (`toggleSessionContext`). Reopening the card reuses the previous snapshot, and a bounded per-session cache avoids blank flashes while keeping plugin actions disabled until a fresh host read confirms them. History lists keep only the short hash and subject; open a commit for its full details and diff.

The card stays open until you use its Collapse chevron, toolbar toggle, shortcut, or open a Work panel view when the main pane is narrower than 860px. Drag its leading edge (or use arrow keys) to resize between 260px and 520px, and double-click the handle to reset to automatic sizing. **Current session changes → All** opens the right-side Review tab directly; selecting a file opens its recorded changes. **Subagents → All** shows the total, counts by status, and each task's status and recorded model. Select a task to read its transcript.

Open an existing checkout file in File Manager. The bundled File Manager and Browser can prepare their interfaces after startup without opening a file or a web page.

Session Orchestrator can supply data-only groups and a one-level worker hierarchy. In Recent and Projects, a creator and its workers use one of the ten initial slots. Turning the plugin off restores ordinary rows without removing any sessions or native context.
