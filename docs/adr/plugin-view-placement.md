# Move an existing work-panel view between native parents

Status: Accepted

ADR 0104 caches live plugin pages, but removing a child from the main window only hides it. Reopening it via `ui.panel` would lose its DOM, undo history and unsaved state, and consume the plugin's only independent panel slot.

Move the original `WebContentsView` into a native framed shell instead. A view-only preload method uses sender-local IPC, not an extension-runtime call: the latter identifies the plugin, not the exact live page. Require both `ui.view` and `ui.panel` and a trusted gesture. Only one moved view per plugin is allowed. The shell has no plugin document of its own. This preserves the original bridge, egress filter, partition and sender identity. It costs a blank window renderer while detached, but keeps the child discoverable by existing `BrowserWindow` visibility checks. The browser guest and sidebar are excluded.

The work-panel tab remains the docking target. Closing the shell returns its child without overriding the renderer's current visibility decision. This does not persist state across plugin teardown or application restart.
