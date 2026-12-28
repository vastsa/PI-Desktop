# Live view and independent panel

1. In an isolated Electron profile open a plugin with `ui.view`, `ui.panel`, a work-panel entry and a different panel entry. Select its work tab. Find the plugin page by entry URL in `webContents.getAllWebContents()` and record its ID, an unsaved edit, selection and scroll position.
2. Click the plugin's detach control using trusted input. Locate the same ID in `BrowserWindow.getAllWindows()` via `contentView.children[].webContents.id`, not the shell's blank top-level document. Resize the shell and check the child fills its content bounds without a navigation.
3. Open the independent panel twice. Its top-level entry URL must identify one other live page. Close it; the moved view must remain live. Reopen it and click the moved view's dock control. Check the original ID, edit, selection and scroll in the main window; the panel remains open.
4. Move again, switch work tabs, then close the shell with native controls. Check that the other tab is not covered. Return to the original tab and verify the same page and `view:placement` transitions. Disable the plugin with both windows open and verify that neither child nor panel remains.

## Wide split

1. From a local conversation, open an opted-in view from its sidebar shortcut, launcher and reveal command. Verify the shell sidebar collapses, the editable chat remains at its 450 CSS pixel floor and the panel fills the remaining client area. Neither preview nor native fullscreen is active.
2. Resize the window. Resize the divider manually and reopen the sidebar. The user's choices must hold until switching tabs. An ordinary tab must retain the original panel preference. Returning to the opted-in tab or reopening the dock starts a new wide split.
3. Missing or unavailable targets and remote or absent conversations retain the original sidebar route. No plugin may target a sibling from another plugin.
