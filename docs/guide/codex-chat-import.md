# Import Codex chats

Open Settings → Chat → Import chats and choose Codex chats. Search for a chat or
project, select individual chats or entire groups, and enable the archive only
when you want to include archived chats. Imported archived chats retain their
archive status. An existing project folder can be selected as the destination.
The list shows user chats and omits internal Codex subagent runs.
Projects of selected, successfully imported chats open in the sidebar while
the current workspace stays active.

## PowerShell

On Windows, run `resources\Import-CodexChats.ps1` from the directory containing
`PI-Desktop.exe`. The script sends the selection to the local PI-Desktop app
and uses its current profile. It reads the local Codex chat history and imports
copies into PI-Desktop.

```powershell
# Preview active chats, with their original project paths and IDs.
$preview = & .\resources\Import-CodexChats.ps1
$preview.sessions | Format-Table externalId, title, projectPath, archived

# Preview a project and include its archived chats.
& .\resources\Import-CodexChats.ps1 -List -IncludeArchived -ProjectPath 'X:\Projects\Example'

# Import an individual chat by ID, including an archived chat if selected.
& .\resources\Import-CodexChats.ps1 -ChatId '019ba771-bc12-719a-820d-4c8ddbaa015f' -IncludeArchived

# Import one project, optionally targeting a different existing project.
& .\resources\Import-CodexChats.ps1 -Import -ProjectPath 'X:\Projects\Example' -TargetProjectPath 'D:\Projects\Example'
```

Use `-All` to import across projects, `-IncludeArchived` to include archived
chats, and `-AsJson` for JSON output. Import results include counts and one
entry for each selected chat. Attachment warnings include counts for missing
files, unsupported paths or formats, and read or write errors. The activity
log records batch counts for chats and attachments. The script emits the
result and reports an error when any chat fails. If a batch outlasts the
wait, it may still complete in the app. Set `-TimeoutSeconds` for longer batches.

Only existing local project folders are attached. A missing original folder
keeps the transcript accessible without a project, while an invalid explicit
destination is reported for that selection. Run the same import again to pick
up new chats and messages. The importer keeps the original Pi project mapping
for existing chats. It skips unchanged chats and appends messages when the
local transcript is an exact prefix of the selected Codex history.

If both conversations have continued independently, the importer keeps the
local conversation intact and creates a separate branch titled with the
`(Codex)` suffix. The branch includes the shared history. A later import
reuses that branch while its messages still match. Changes to earlier messages
or attachments can also create a branch. If Codex has a shorter matching
history, Pi keeps its remaining messages. Imports run only on request and
never write to Codex. Reopen an already displayed chat to reload its history.

Supported history includes messages, readable reasoning summaries, historical
model labels when available, recognized tool activity and recoverable images.
Encrypted provider-specific context and missing attachments cannot be restored.

When Codex recorded usage, PI-Desktop preserves the request total and displays
new input, cached input and output separately. The inspector uses the recorded
context window when available. It can recover that field for earlier imports
from the local Codex journal when the turn and request total match.

The session period shows the creation and last update dates. Network, model and
tool timings use measured values where available.
