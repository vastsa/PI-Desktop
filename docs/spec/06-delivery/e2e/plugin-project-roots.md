# E2E: plugin project roots

1. Load a test plugin with both [required modes](../../07-plugins/plugin-project-roots.md). With no workspace, verify `workspace` rejects without creating files. Open a local project and confirm the process receives its root.
2. Cancel the native picker, then select the same directory twice. Expect `null`, then distinct IDs. Release one; the other remains valid. Direct panel calls and injected paths must fail.
3. Switch away and back. Only the workspace grant expires. Replace the chosen directory with a link and confirm `check` fails. Reload and confirm no prior ID resolves.
4. Remove either permission or change either mode to workspace scope. Confirm acquisition is denied without opening the picker.
