# 03. Tools and Permissions

> Decisions applied: D003, D004, D006, D013, D015, D093, D114, D115, D181, D186, D636,
> D189, D190, D195 (ADR 0057), D315, D384 (ADR 0211), ADR 0087

## 0. Frozen policy summary

### Parallel file batches

Read, Glob and Grep are parallel candidates. Write and Edit join them only
when the runtime negotiates version 1 of the actual local Host file-batch
protocol. Capability is fixed for that runtime/connection, including background
delegates. Legacy Hosts and remote workspaces retain Write/Edit as sequential,
so pi serializes any batch containing a write. No sidecar filesystem lookup is
used to classify a remote path.

Task-only fan-out is unchanged. Task mixed with any file tool remains a whole-
batch sequential boundary. Reads/searches ordered after a writable Task wait
for the delegate to settle; writes only wait for the Task call to return its
started notice. Bash, TodoWrite, unknown, plugin and MCP tools keep their
existing sequential policy. Only the selected builtin executor receives native
preparation and file-batch bindings; same-name dynamic tools remain sequential.

For an eligible parallel batch, preparation validates arguments and loads path
instructions in source order, then registers each file call with Host. A record
contains session/delegation, a fresh batch ID, the original ordinal, tool call
ID, tool name and normalized arguments. Host returns an opaque, single-use
ticket. Registration performs no file lookup, grants no permission and takes
no execution capacity. After preparation finishes, executors share one batch
seal operation before submitting `tools.execute` with their ticket. Sequential
batches do not register a partial batch. Tickets are bound to the exact call;
changed arguments, cross-owner use, replay and execution before sealing fail.
They are carried in asynchronous execution context, not a global call-ID map,
so independent delegates cannot overwrite each other's bindings.

Host first applies the existing mode and permission checks. Only approved calls
resolve trusted file resources through the session/delegation tool root and
existing external-path resolver. A pending approval holds neither an active
lease nor capacity. Until a potentially conflicting earlier call is classified
or terminal, a later same-batch call waits conservatively. Once both identities
are known, only conflicting predecessors enforce source order; predecessor
failure or denial does not cascade. There is no model source order across
independent batches/sessions, only active resource exclusion and queue fairness.

| Tool / target | Host resource declaration |
|---|---|
| Existing regular-file Read | shared object identity and resolved address |
| Existing regular-file Write / ordinary Edit | exclusive object identity and resolved address |
| Glob / Grep | shared across the Host file coordination domain |
| Missing target, unknown identity, unsupported filesystem | shared domain for a read; exclusive domain for a write |
| Edit MV / REM or a named CUT/PUT register | exclusive domain |
| Review rollback | exclusive domain, with the existing post-tool hash guard |

Unix identities use dev/ino from an open file on a supported local filesystem;
Windows uses volume serial plus FILE_ID_INFO on a local disk. The handle stays
alive while the identity is queued or active. Hard links and symbolic links
must conflict even with different basenames or roots. Roots determine permission
and address resolution, not separate namespaces for physical file IDs. File
names, file size, lexical keys and realpath alone cannot prove independence.
The global domain includes approved external paths. Two shared declarations do
not conflict. A domain declaration conflicts with every exclusive declaration;
otherwise equal object identities or resolved addresses conflict when either
side is exclusive. Unknown identity never falls back to presumed independence.

ToolBudget grants all resources and execution capacity together. Waiting for a
predecessor/resource does not occupy a capacity slot. Later conflicting calls
cannot bypass an exclusive resource waiter; an earlier source-order call can
bypass a later waiter from its own batch to avoid a queue/DAG deadlock. Existing
limits remain: 16 total, 8 reads, 2 writes and 4 per session. Within a session,
up to two writes may overlap only when both have validated batch tickets and
trusted local file identities, subject to the existing conflict checks. All
other mutations retain single-write admission and exclude coordinated writes
in both arrival orders. An older source-ready conservative mutation waiter
prevents later coordinated writes from continuously refilling that session;
unready successors and source-predecessor bypass retain the DAG exceptions.
The bounded admission wait still returns HOST_OVERLOADED after 30 seconds.
Audit/debug diagnostics record total admission wait and its initial reason
(source_order, resource or capacity); these are not disjoint duration segments.

Identity/address is revalidated under the granted lease before review snapshots
and in the actual blocking file task. A changed binding fails without writing
or automatic replay. Namespace changes and missing-target writes use an
exclusive domain fence. Snapshot, execution, Hashline state and final review
snapshot share the lease; later rollback also acquires it without holding the
AppState mutex while waiting. Cancelling an RPC future does not stop
spawn_blocking: the blocking task retains the permit until its body ends.
Unstarted calls are abandoned; a batch close cannot release active disk work.
Registry limits are 512 calls globally, 128 per batch and 32 MiB of retained
arguments plus provider tool-call ids. Host identifiers (`sessionId`,
`batchId`, `delegationId`) are non-empty and at most 256 bytes. The
provider-issued `toolCallId` is an opaque token: it must be non-empty and is
bounded separately at 64 KiB, so long composite ids (for example OpenAI
Responses `call_<id>|<item_id>`) still register. Unused metadata expires after
15 minutes; submitted/running calls are not expired through a pending
permission decision or disk operation.

Host resources replace sidecar PathMutex around calls on the supported path;
the legacy path retains its original locking. Existing permission, Hashline,
mutation-recovery and model result semantics remain in force. Parent/delegate
path instructions still mutate only their own prompt. pi submits tool results
in source order, irrespective of completion order. The guarantee covers file
tools and rollback coordinated by one Host process; arbitrary external writers,
Bash and another Host instance are not participants in this lease protocol.

See [ordered preparation](../../adr/parallel-read-batches.md) and
[Host file admission](../../adr/host-file-batch-admission.md).

| Topic | Decision |
|---|---|
| Default mode | Agent |
| Agent tools | Read / Glob / Grep / Write / Edit / Bash + Computer under an active scope grant + registered plugin tools + optional Jev classifier + optional `codemode` |
| PTC tools | Agent permissions; ordinary tasks run only through the `codemode` SDK (§2.3) |
| Plan tools | Read / Glob / Grep / BrowserPreview / Bash / SubmitPlan + plugin tools that declare plan-safe actions |
| Goal tools | Current stage policy plus run controls; the shipped `work` stage uses `agent`. No new Goal proposals. |
| Contract policy hard deny | Write / Edit / Computer / plugin tools without `planSafeActions` / unknown tools |
| Plugin `planSafeActions` | Non-empty array of `action` strings; under `contract` the runtime hides plugins without one, Host admits listed tools, plugin-runtime rejects any action outside the list (ADR 0211) |
| Local permission approval | No automatic deadline; explicit decision or cancellation required |
| allow-session scope | toolName |
| Bash style | non-interactive; selected host catalog shell with streamed output |
| Edit contract | line-anchored ops + whole-file `tag`; no `old_string`/`new_string` (ADR 0087) |
| asktool | interactive multi-question tool; no validity deadline; skipped answers become empty output fields |

## 1. Goal

Let the agent get things done, but stay under control by default.

## 2. MVP Built-in Tools

| Tool | Risk | Description |
|---|---|---|
| `Read` | low | Read files within the workspace; returns line-numbered content and a `[path#TAG]` header |
| `new_context` | low | Start a new context window at the next turn boundary; takes no parameters and changes no environment state |
| `Glob` | low | List files by pattern |
| `Grep` | low | Content search; uses system `rg` when installed, else in-process; mints a per-file `tag` |
| `BrowserPreview` | low | Open a workspace-relative preview in the bundled Browser plugin (fails if `pi.browser` is disabled) |
| `EnterPlanMode` | low | Move the same Agent from Agent or PTC to Plan after host validation |
| `SubmitPlan` | low | Preserve exact Markdown bytes in a new `.pi/plan/*.md` artifact and request approval |
| `CompleteStage` | run control | Report a claimed stage's outcome and submit declared artifacts to Host gates (§10.1) |
| `Write` | high | Create/overwrite files; returns the post-write `tag` |
| `Edit` | high | Modify files through line-anchored ops against a verified `tag` ([18](18-line-anchored-edit-contract.md)) |
| `Bash` | high | Execute commands |
| `Computer` | high | Inspect and operate the one native window or application the user granted; disabled without an active scope grant ([computer-use](computer-use.md), ADR 0342) |
| `asktool` | low | Ask one or more user questions and return the submitted answers as tool output |
| `TodoWrite` | low | Replace the current Agent session checklist; host validates and persists the full ordered snapshot |

> Names may be fine-tuned during implementation, but semantics stay consistent.

### 2.1 Deferred ancillary tools (D185, ADR 0048)

The first Agent request includes `Read`, `Bash`, `Edit`, `Write`, `Glob`, and
`Grep`. Keeping workspace listing and content search in the initial schema
avoids a discovery round trip for routine project exploration (the amendment
to ADR 0048 records this change). Contract stages keep their inspection core.
`Skill` is deliberately not deferred: a `/skill:<skill-id>` invocation instructs the
model to call it, and a tool absent from the schema cannot be called at all, so
it ships with the first request whenever the skill catalog is non-empty (D404,
ADR 0230). The runtime still registers optional capabilities without sending
their full schemas up front:

- `BrowserPreview` (deferred in Agent; a direct control in PTC)
- `PluginCheck`, `PluginScaffold`, and `PluginPack`
- plugin-declared agent tools
- `JevClassify` when the user enables Jev and saves a TypeSafe API key

These tools appear in a bounded `# On-demand tools` catalog with compact
descriptions. The model calls the local `ToolSearch` tool with an exact name or
capability query; activated tools become callable in the next PTC script or,
outside PTC, on the next model turn.
Within one runtime, activation survives subsequent prompts; a catalog rebuild
prunes removed tools. PTC restores activation only for a matched declaration
snapshot, never from a previous Agent tool list or a nested audit row. Legacy
on-demand sessions can also restore successful activation evidence from the
effective session context: canonical `details.addedToolNames` on successful `ToolSearch`
results and the names of successful deferred-tool results. For compatibility,
historical `details.activated` and top-level `addedToolNames` markers are
accepted as well. Failed rows, interrupted or missing-result placeholders, and
assistant/user prose are ignored. Restored names must still be in the current
mode's deferred catalog. The host permission,
workspace/scratch containment, timeout, and audit rules do not change when a
tool is loaded. `ToolSearch` itself never executes a workspace operation and
never bypasses host-core policy.

`JevClassify` is available in Agent and through the PTC SDK, only when explicitly enabled in
Settings → Models, and only while its TypeSafe key is available. It is a
structured classifier call, not a chat model or workspace operation. The Agent
must supply its JSON state and typed questions; those values go directly to
TypeSafe when the tool is called. The tool validates JSON shape and bounds the
payload to 24 KiB, uses the pi-ai `jev-latest` classifier with a 45-second
timeout, and returns only structured answers and reported usage. Contract stages
never receive the tool. The settings disclosure warns users not to pass secrets
or personal information.

An explicit composer MCP selection carries exact server IDs to the runtime.
The current host-supplied catalog associates each MCP tool with its server ID;
selection activates all mode-allowed tools for that server before the request,
without a ToolSearch call or its result-count limit. An optional `mcpToolNames`
selection narrows activation to those exact catalog names, each owned by a
selected server. Unknown, differently owned or mode-denied requested tools fail;
there is no fallback to whole-server activation. Steering activates only
when the queued user message is consumed, before the next provider dispatch.
Unknown servers and selections with no mode-allowed tools fail explicitly.
In PTC, selection changes the next script's SDK, not the provider declarations.
Activation preserves other tools, follows existing session restoration, and
never bypasses execution permissions. Missing selection fields retain normal
on-demand discovery. Main rejects a selected MCP command without task text or
an attachment before opening or persisting a turn. See
`docs/adr/composer-mcp-invocations.md`.

### 2.2 Codemode (ADR codemode-sandbox-boundary)

PTC always declares `codemode`. Agent and custom modes or stages with Agent
permission honor the strictly boolean `AppSettings.codemodeEnabled` (off when
absent). The flag never enables scripts in Plan, Goal, Contract stages or a
saved legacy `ptc` definition. There is no longer a settings
switch for this legacy preference. Upgraded users with the flag set to `true`
can disable it once without changing the chosen mode. When enabled it is
declared with the first request. Its `code` runs
as the body of an async function in a QuickJS-WASI worker with no Node,
filesystem, network, timer, or module access.

- `tools.<name>(args)` reaches only the session's currently active tools: core
  tools plus tools activated through `ToolSearch`, allowed in the current mode.
  `ToolSearch`, `Skill`, `asktool`, mode/stage control, `new_context`, `Task`,
  `TaskWait`, `TaskList`, `TaskSend`, `TaskStop`, and `codemode` are never callable.
- `api(name, ...)` renders signatures for tools in that same set.
  `api({ query })` searches those tools. `ALL_TOOLS`, `searchTools()` and
  `describeTool()` remain available to scripts written for earlier versions.
  A script still uses ToolSearch before starting to activate on-demand tools.
- Every nested call runs through the same preparation, hooks and Host
  `tools.execute` path as a direct call. Permission modes, approval cards,
  denials, path rules, file admission, audit and mutation recovery are
  unchanged. For mutation recovery (ADR 0207), direct and scripted calls in
  one assistant message share one attempt per owner and target (an edit path
  or the shell patch bucket). A successful write resets that key and cancels
  its pending stop on the issuing reply, even across direct and scripted calls.
  Each nested call keeps its own result and execution batch.
  Read, Glob and Grep may overlap; other tools, including Write and
  Edit, run one at a time. A script that follows a writable `Task` in the same
  assistant message waits for that delegate before any nested call, as a direct
  read does. A failed nested call always rejects inside the script.
- Read, Glob, Grep, Write, Edit and Bash resolve to the Host's result object,
  and `api()` declares its type. Read's `content` is the file text of the lines
  read, with `\n` line endings and without the `[path#TAG]` header and line
  numbers. It keeps the final newline; for a last line without one the Host
  sets `finalNewline: false`. `tag` still anchors a later Edit. Problems found
  in a written visualization arrive as `notice` in Write's object. Any other
  result, such as an image note or text or JSON from an extension hook, and
  every plugin or MCP result without an output schema resolve to their text.
  The transcript and direct calls keep the numbered text.
- A scripted Write saves `content` as given, also when the text itself starts
  with a `[path#TAG]` line. The runtime wraps such text once so that the Host's
  markup removal restores it; direct calls keep that removal. `content` is
  text, not bytes: writing it back does not keep a BOM, UTF-16 or CRLF.
- Stop aborts the script and sends `tools.abort` for an in-flight nested Host
  call. A failed script lists the nested calls that already ran; their side
  effects are not undone. In both Agent scripts and PTC, nested denials carry
  `details.denied` and aborted errors carry `details.errorKind: "aborted"`.
  A stopped script with an unfinished child also requires outcome verification;
  neither case is an ordinary tool failure.
- Limits: 256 MiB VM heap, 64 KiB source, 120 s default and 600 s maximum
  deadline, 256 nested calls, 10 000 output tokens by default and 50 000 at
  most (`// @options:` first line), two sandbox workers per sidecar.
- `models.list()` returns allowlisted metadata only. `models.complete()` uses
  the session's own model binding, `models.classify()` uses Jev when enabled,
  and `models.generateImages()` is a nested `GenerateImages` call when that tool
  is callable. Each physical model request records its own identified usage.
- Nested calls are recorded as `<callId>/<n>` with `nestedParentToolCallId`;
  they never set `parentToolCallId` and never re-enter the model context.
  Delegates never inherit `codemode`.

### 2.3 PTC routing (ADR ptc-mode)

| Capability | Provider function | Script SDK |
|---|---|---|
| `codemode` | Always | Never |
| Read, Glob, Grep, Write, Edit, Bash | Never | Active from start |
| Other task tools, plugin registrations, both forms of MCP | Never | When activated |
| Skill, ToolSearch, asktool, new_context, delegation lifecycle and mode control | When applicable | Never |
| BrowserPreview, Computer and scheduled tasks | Under their existing gates | Never |

The model cannot invoke a hidden task function even by guessing its name. A
script cannot activate new tools. ToolSearch adds a bounded signature to its
result; the next script takes the current active snapshot. Recheck the original
registration immediately before dispatch, including after hooks and permission
waits. Both PTC and opt-in Agent-level scripts require the binding for plugin
and MCP calls. A missing binding blocks the nested call in the runtime;
ordinary direct Agent calls retain their existing dispatch path.
The internal `ptcBinding` travels with `tools.execute` and `plugins.execute`,
not in tool arguments, schemas or script metadata. A changed project, removed
registration or replaced MCP configuration invalidates the old binding. Keep
`pi.agent.registerTool`, the plan-safe gate, the plugin's Agent policy view,
and the host's actual permission, scope and audit checks. No blanket approval.

For a missing or stale registration Main returns `TOOL_NOT_FOUND`. If a bound
plugin or MCP request arrives after its turn loses ownership, Main returns
`TOOL_TURN_CANCELLED` on the original execution id without dispatch. Recheck
the turn and project after MCP connection or recovery waits and immediately
before dispatch, not only when the request arrives. If the
turn loses ownership during execution, wait for the handler to settle and
return the same cancellation instead of forwarding its late result or error.
The runtime stops the matching turn even if the script catches the error, marks the child
cancelled and leaves a later turn alone. This applies to both script modes.

Changing the runtime mode or its definition cancels an active script and its
pending Host or model calls. Switching back does not revive it. A next-turn
Composer selection is not a runtime mode change. Desktop refuses to stage
switches into or out of PTC until the session is idle.

In both PTC and legacy Agent scripts, awaiting foreground `tools.Bash` waits
for completion or failure. The Host must not automatically turn that call into
a background job: later script steps may depend on its output. Explicit
`runInBackground` and the final direct Bash call in an Agent response keep
their normal behavior.

## 3. Common Tool Constraints

Every non-interactive workspace execution tool must have:

1. JSON schema / typebox parameter definition
2. timeout
3. workspace path validation
4. output truncation policy
5. trace id
6. structured results

`asktool` is the interactive exception: it has a typed request event, waits for
the renderer response without an expiry, and returns a bounded structured tool
result. Options may be plain strings or `{ label, description? }` objects; the
selected label remains the answer value. Stopping the turn resolves outstanding
questions as skipped.

Steering is not Stop. An invalidated pending approval is withdrawn, and a
late decision cannot dispatch the skipped operation. Even after approval the
Host checks admission before dispatch. Once claimed, tools settle normally.

A stop sends a typed `tools.abort` request for each in-flight call (ADR
tool-abort-abandons-host-call). Host-core registers cancellation before
permission evaluation, so a pending approval or queued admission is cancelled
instead of starting after Stop. `Bash` and `GenerateImages` use the existing
process cancellation path; the runtime waits up to 10s for the host to return
output collected before termination. Local `Read`, `Glob`, and `Grep` calls may
end the runtime's wait immediately and return `TOOL_ABORTED`; their results are
discarded. This local stop does not wait for the `tools.abort` acknowledgement;
late success or failure of either Host request cannot affect a subsequent turn.
A blocking filesystem worker may continue until it returns, but
these tools do not mutate the workspace. For a mutating, MCP, or plugin call
that has already started, the runtime waits for the host result before it
settles the turn, so Stop cannot hide a write or extension action that is still
running. Typed cancellation records include the tool name and cannot be
inherited by a different tool that reuses the call id.

`JevClassify` is an external provider operation rather than a workspace
execution tool. It validates its structured request, observes cancellation,
uses a bounded provider timeout, and returns typed classifier results; it has
no filesystem path or host-core workspace permission surface.

## 4. Path Rules

Native file and search tools enforce distinct path shapes (D208, ADR 0069):

- `Read.path` is an existing regular file. A directory returns
  `INVALID_ARGUMENT` with a structured `Glob` suggestion rather than a generic
  execution failure.
- `Glob.path` is a directory search root.
- `Grep.path` may be one file or a directory tree. A directly named file is
  searched without walking siblings, while `include` still filters its base
  name and every output budget remains unchanged. Grep prefers a user-installed
  `rg` on PATH (and the Unix login PATH) and falls back to the in-process
  searcher when `rg` is missing or fails (D315). The model-facing contract does
  not change.

Workspace-relative paths in tool results use `/` for platform separators.
On POSIX, a literal backslash in a filename remains a backslash so the result
can be passed back to `Read` or `Edit`; Windows path separators are normalized
to `/`.

Agent mode keeps `Glob`/`Grep` available from the first request. Other deferred
tools still follow the per-prompt activation and successful-context restoration
rules above; directory discovery can call `Glob` directly without a
`ToolSearch` round trip.

The runtime accepts one alias per canonical argument name and folds it away
before the host sees the call (D273):

| Tool | Canonical | Accepted alias |
|---|---|---|
| `Read` / `Write` / `Edit` / `BrowserPreview` | `path` | `file_path` |
| `Glob` / `Grep` | `pattern` | `query` |

Both spellings are optional in the schema and the runtime requires exactly one;
a call naming neither fails with `INVALID_ARGUMENT`. Several spellings with the
same value count as one argument. Spellings with different values fail with
`INVALID_ARGUMENT` before execution, and the message quotes every value, so
the runtime never silently picks one (D690). `Bash.timeout` accepts up to 100000000 in the schema so a
millisecond value validates: a value above the honoured 21,600-second ceiling
is read as milliseconds and converted to seconds, then clamped to 21,600
seconds (D273 / D329). In-range values, including 600 and 1800, are seconds.

- For a durable `sessionId`, `workspaceRoot` is resolved from that session's
  persisted project binding. A path-less temporary session instead binds its
  `workspaceRoot` to `<data_dir>/scratch/<sessionId>`. Neither root is read
  from the mutable active sidebar tab at execution time.
- All file paths are relative to the resolved `workspaceRoot` by default
- After normalization they must still reside within the workspace unless the
  call receives explicit outside-path permission
- `..` escapes and symlink escapes are outside-path requests, not implicit
  access
- An absolute path that reaches the workspace through a link (macOS `/var` for
  `/private/var`) is inside it: the real location decides, not the spelling
- Symlinks are resolved again immediately before execution, after permission
  approval, so approval cannot skip the canonicalization step
- Exception (D114): absolute paths inside the session scratch directory are a
  second legal root for `Read`/`Write`/`Edit` — see §4b. Both roots run the
  same lexical + symlink containment defense. `Read`/`Glob`/`Grep`/`Write`/`Edit`
  may address an explicit path outside both roots only through the permission
  policy below; a denied or unapproved request returns `TOOL_DENIED`.

### 4a. Explicit outside-path permission

An explicit `path` argument that resolves outside the session workspace and
scratch roots is a separate capability. The host checks it before the normal
low-risk auto-allow decision:

- `auto` allows the outside path without a card;
- `ask` and `accept-edits` emit the ordinary permission card;
- `allow-once` executes only the current call, while `allow-session` follows
  the existing per-tool session grant scope;
- denial or cancellation never executes the operation;
- relative `..` escapes and symlink escapes use the same rule as absolute
  paths;
- successful external `Read`/`Write`/`Edit` results carry `root: "external"`
  and an absolute canonical path; external `Glob`/`Grep` matches are absolute
  so the access remains visible in the transcript.

The exception applies only to the explicit path argument. It does not expand
the workspace root, Bash's working directory, or any implicit directory walk.

## Session artifacts: managed command outputs

For a local session turn, Bash exports `PI_OUTPUT_DIR` in the active shell's
path spelling. Each execution gets an independent directory under
`<data>/session-artifacts/<session>/outputs/<turn>/<execution>/`. It does not
replace the working directory, `PI_SCRATCH_DIR`, or any tool grant. Use it for
final non-project deliveries when the user did not request another path.
Remote workspaces, setup commands and mode gates do not receive this binding.
Failure to prepare storage does not prevent the command from running.

`<turn>` is the owning user round's runtime turn. For an automatic Bash or
TaskReport continuation, use the original request, not the physical turn or
the latest prompt. Pin the owner before execution. A successful process exit
or native write is not proof of archival: `artifactError` with code
`ARTIFACT_UNAVAILABLE` signals missing ownership or incomplete capture on an
otherwise successful result. Do not claim delivery from that result. A
settled background job exposes the same diagnostic in its snapshot; its
process state, exit code and output streams are unchanged.

Collect regular, single-link files at actual process settlement, not when a
job ID is returned. The same owner follows an explicit background job or a
foreground command that yields. Preserve partial files as `failed` or `stopped`.
Do not follow symlinks, accept sensitive paths, or infer ownership from command
text, arbitrary workspace events or stdout. The walk is bounded to depth 12,
2,048 entries and 256 eligible files. Native changes use the existing authorized
Review path and postimage digest. No-op writes do not create another version.
For a requested command deliverable at another authorized local path, use
`Read({path, present:true})`. This opt-in operation captures text or binary
content instead of returning a text window. It returns `{presented:true,path}`
on registration, or `ARTIFACT_UNAVAILABLE` when unavailable. It uses the same
tool admission and path roots as Read, rejects automatic workspace-only
reads and protected material, and does not claim the caller created the file.
Ordinary reads never register a file. Scratch is not scanned.
See [storage limits](04-data-storage.md#410a-session-artifact-history).

## 4b. Session scratch directory (D114)

After durable session deletion, the Host detaches the session's scratch directory
from its original path. A blocking worker removes the detached tree outside the
shared Host state lock, one tree at a time. The scratch sweep schedules remaining
detached trees for cleanup after an interrupted run.

Temporary/intermediate files an agent produces (one-off scripts, downloaded
data, drafts) must not dirty the user's project or its git status. Each
session gets a scratch directory outside the workspace:

```text
<data_dir>/scratch/<sessionId>/
```

Native disk-file pastes retain main-registered live paths and byte sizes; they
do not copy or read file contents. Native image files within the import bounds
are the exception: they are copied into session scratch like picker imports so
vision models receive the image. Subsequent reads of referenced files use
normal tool permissions. See [local file references](../../adr/composer-local-file-references.md).

Generated clipboard files and images pasted into the composer are materialized by
Electron main below `<data_dir>/scratch/<sessionId>/pasted/` before their
paths and metadata are captured as transient composer references. At dispatch,
main validates the source against the session scratch/project roots. Images are
also copied into the content-addressed `<data_dir>/attachments/<sha256>` store;
the effective model capability applies the published image input plus the
configured binding's `supportsImages` override. Eligible images receive image
blocks when that effective capability is enabled, while unknown/custom models
without an explicit override, disabled image input, and oversized images
receive `@` fallback paths. They use the same session lifecycle as other
scratch data and do not enter the workspace, artifacts, or the persisted prompt
as binary content.

- **Addressing.** In a project session, the model addresses scratch by absolute
  path only; the path is advertised in the system prompt, relative tool paths
  resolve against the project workspace, and `Bash` exports
  `PI_SCRATCH_DIR`. POSIX shells, including Git Bash on Windows, receive the
  forward-slash path advertised in the prompt; PowerShell and cmd keep the
  native path spelling. In a temporary session, that same scratch directory is
  the session workspace root, so relative Read/Glob/Grep/Write/Edit/Bash paths
  work there without inheriting a project.
- **Containment.** `resolve_tool_path` checks an absolute path claimed by a
  contained root before the workspace, applying lexical `..` normalization
  and canonicalized-ancestor checks. A symlink planted inside scratch cannot
  reach the workspace or anywhere else.
- **Scoped delegation.** A local project `Task` may name an absolute scratch
  file or directory in `scope.write` ([ADR 0349](../../adr/0349-explicit-delegated-scratch-writes.md)).
  Workspace entries do not grant scratch access. A permitted creation can
  initialize the host-owned base and session directories, but not missing
  intermediate parents outside the grant. For example, authorize the `reports`
  directory to create `reports/out.md` when `reports` does not exist. An
  exact file grant is enough if its parent is the session root or already
  exists. A scoped `MV` requires both paths in scope and in the same root.
- **Permissions.** `Write`/`Edit` whose `path` is lexically inside the
  session's scratch root auto-allow without a permission card — they cannot
  touch the project. The lexical check only skips the prompt; execution still
  goes through the full resolver, so it is not an escape vector. The scratch
  auto-allow rule cannot override a contract denial of Write/Edit.
  A contract-mode Bash call may still create or mutate
  scratch data when its permission mode allows it.
- **Artifacts.** Successful scratch writes are not recorded in the
  `artifacts` table; artifact-driven file tabs represent workspace
  deliverables only, while the Files surface may still browse the active
  workspace. Tool results carry `root: "workspace" | "scratch"` to make this
  decision and the UI rendering explicit.
- **Tool coverage.** `Read`/`Write`/`Edit` use the workspace and scratch roots;
  `Glob`/`Grep` use the workspace root by default and may search an explicitly
  scoped scratch directory or an explicitly approved external directory. The
  model should use bounded native search tools instead of shell directory
  walks.
  `BrowserPreview` remains workspace-relative in v1. Its Main-process handler
  resolves the root from the originating durable session, and the renderer
  event carries `sessionId`; the selected foreground workspace is never used
  for a background preview.
- **Lifecycle.** Created lazily on the first `Write`/`Edit`/`Bash` or
  composer clipboard paste of a session. Deleted with `session.delete`. A
  startup sweep removes scratch dirs whose session no longer exists and dirs
  untouched for over 7 days (crash/force-quit fallback; no scheduled job
  needed).
- A project switch does not redirect or cancel a background session's tools;
  sessions A and B remain sandboxed to projects A and B respectively.
- A Temporary/path-less session uses only its own scratch directory as its
  workspace root, even if another project is visible or recently active. It
  never inherits that project. Plan and Goal still require a persisted project
  root, so this binding does not expand contract-mode execution. High-risk
  tools operate only inside the temporary session's scratch root.
- Legacy calls that do not resolve to a durable session may use the selected
  host workspace only during the compatibility window.
- A session lookup/storage error fails the tool request; it must never be
  treated as a missing legacy session or redirected to the selected workspace.

## 4b.1 Session visualization directory (D671)

Inline visualizations (ADR `gen-ui-inline-visualization`) are HTML fragments the
model writes for the transcript to render. They live in a third host-owned
root, separate from scratch so that scratch keeps its 7-day sweep while a
visualization lives as long as its session:

```text
<data_dir>/visualizations/<sessionId>/
```

- **Availability.** Local sessions only, and opt-in through
  `AppSettings.inlineVisualizations` (absent and `false` mean off). While it is
  off there is no directory, no prompt line, no `pi-desktop/visualize` skill in
  the catalog, `/` menu, or `Skill` tool, and the renderer strips reference
  lines without loading a card. A remote-workspace session gets none of it
  either.
- **Addressing.** Absolute paths only; the path is advertised in the system
  prompt next to the scratch directory. Relative paths never resolve here.
- **Containment.** Scratch and visualization roots are checked before the
  workspace, so a data directory inside a workspace remains controlled.
  The visualization base and session must be real directories, never
  symlink/junction redirects; canonical data-directory aliases are supported.
- **Content.** `Write`/`Edit` accept only a single-component file name ending in
  `.html`; anything else in this root fails with a tool error. `Read` is
  allowed.
- **Permissions.** `Write`/`Edit` inside the root auto-allow without a card,
  under the same conditions as scratch. Contract policy still denies Write/Edit
  here. Results carry `root: "visualization"`, are
  not recorded as artifacts. Successful Write/Edit operations retain bounded
  review evidence without granting rollback access outside the workspace.
- **Lifecycle.** Created lazily on the first write. Deleted with
  `session.delete`. The startup sweep removes only safe session directories
  whose session no longer exists; it never expires live cards by age or
  traverses a redirected visualization base.
- **Rendering.** A standalone `::visualize{"path":"<absolute path>","title":"…"}`
  line outside code blocks renders as an inline card after the turn completes.
  The renderer derives `pi-genui://session/<sessionId>/<file>` from the path
  suffix and never sends the absolute path to Main. Host Core reads only regular
  non-symlink fragments up to 2 MB using pinned native directory capabilities.
  Main validates the private byte response, rejects full documents, and wraps
  the fragment in a host shell with a strict CSP. The shell preloads the
  bundled D3 and the `viz` chart helpers before the fragment and drops a
  fragment's own pinned D3 tag. The guest runtime reports the first uncaught
  fragment script error to the card, which keeps the frame and shows a notice
  with the bounded message as plain text. A successful `Write` of an `.html`
  file directly in the session's visualization directory also gets a static
  check in its result: inline scripts are compiled without running, and
  literal element ids passed to `viz.render`, `viz.chart`, `getElementById`,
  or `querySelector("#…")` must exist; problems are listed so the model can fix
  them with one `Edit`.
  Both the iframe and the response CSP header enforce `sandbox allow-scripts`,
  so omitting the caller's sandbox cannot enable cross-session DOM reads.
  Unix uses relative `openat` and a nonblocking leaf; Windows uses relative
  `NtCreateFile` directory handles, rejects reparse entries, and keeps share
  restrictions as an additional defense. Attribute-only junction mutation or
  directory replacement/restoration cannot redirect serving to another session.
  Fetches, frames, forms, and remote assets are blocked. WebRTC ICE remains
  the explicitly documented v1 residual channel (see the ADR).

## 4c. Message-owned review snapshots and rollback

`Write` and `Edit` are the structured review boundary, regardless of whether
their approved target is in the workspace, scratch, visualization, or external
filesystem. After normal tool approval, host-core captures the previous file
before execution and adds bounded review evidence only on tool success:

```ts
type ReviewChange = {
  version: 1;
  snapshotId: string;
  messageId: string;
  path: string;
  operation: "write" | "edit" | "delete";
  status: "added" | "modified" | "deleted";
  state: "active" | "rolledBack";
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  binary?: boolean;
  truncated?: boolean;
  reversible: boolean;
};
```

- The renderer persists and displays this record with the tool message; it
  does not recompute Review from Git, `HEAD`, or the current dirty tree.
- Failed, denied, sensitive, and unresolvable writes have no `review` record.
  Bash and external applications are not capture sources. Workspace paths remain
  relative; other targets retain absolute identity and display as `.../basename`.
  Binary or oversized content may omit hunks. Non-workspace snapshots are
  readable evidence, not persistent path grants, and are non-reversible.
- Rollback is host-owned and hash-guarded. It restores the captured previous
  bytes, or removes a newly-created file, only when the current content still
  equals the post-tool hash. A later edit returns `conflict` without touching
  the file. A completed rollback invalidates the session's snapshot entries for
  that path, so the model cannot keep editing against a tag the rollback
  replaced.
- An `Edit` carrying `MV DEST` records two entries under one tool call — a
  source deletion and a destination creation — and rollback restores both or
  neither. `REM` records a deletion whose rollback restores the captured bytes.
  The hash guard uses the full digest, not the 16-bit `tag`.
- Review snapshot files live outside the workspace and are removed with their
  session; orphaned session directories are swept on host startup.

## 4d. Mutation ordering and edit recovery

`Write` and `Edit` are serialized within each session. Read/search tools may
continue in parallel, and different sessions may mutate different roots
concurrently, but a session never has two in-flight mutations. The host holds
the per-session mutation permit before consuming a global mutation slot, so a
queued mutation cannot reserve capacity while it waits for an earlier edit.

`Edit` names positions and supplies new content only; it never matches existing
text. Every call carries the whole-file `tag` minted by whichever tool last
displayed the content, and the host rejects a call whose tag does not hash the
live file or whose anchors reference lines this session never displayed. The full
contract — tag computation, the session snapshot store, the op grammar, block
resolution, registers, and drift recovery — is
[18-line-anchored-edit-contract](18-line-anchored-edit-contract.md); this section
keeps only the ordering and loop-guard rules. The agent mutation workflow is:

1. Edit the deliverable directly with `Edit` or `Write` when it is inside the
   advertised workspace.
2. If a dedicated worktree is outside that root, perform one guarded edit in
   that worktree with Bash and verify the resulting diff.
3. Classify a failed edit before recovering. For a stale tag or unseen lines,
   perform one fresh `Read` of the current target and regenerate the change once
   (a complete `EDIT_LINES_UNSEEN` reveal may be retried unchanged). For a
   deterministic syntax or range error such as `EDIT_PARSE_FAILED`, correct the
   operation payload directly; another `Read` does not repair malformed syntax.
   A body-bearing replacement must use a header such as `PUT 48.=48:`. After three
   counted failures on one path in a prompt (18-line-anchored-edit-contract §9.3),
   the third counted failed `Edit` for that path — or the third failed shell patch
   command (`apply_patch`, `git apply`, or `patch`) — returns a terminating tool
   result with an error-specific recovery hint, so the agent stops after reporting
   the exact mismatch. Do not hand-edit old unified-diff hunk headers or continue a
   repair loop.
4. Recovery counters are scoped to the parent turn or the individual delegate
   run. One delegate's failed mutation cannot terminate another delegate or the
   parent. A delegate that exhausts its budget returns a failed, resumable Task
   result while preserving any report text it already produced.
5. Keep mutations to one path sequential, even when read/search calls are
   issued in parallel.

An `EDIT_LINES_UNSEEN` rejection whose reveal was complete is exempt from step
3's re-read: the error already displayed the missing lines and merged them into
the session's provenance, so the same `tag` retried unchanged applies. That
retry is also the one grace `EDIT_LINES_UNSEEN` gets on the path, so a second
one does count toward the guard.

Serialization also protects the snapshot store, which both producers and `Edit`
mutate: without the per-session permit, a concurrent record could land between a
validation and its write.

## 4e. Isolated session worktrees (ADR 0329)

A session created with `isolated: true` in a git project owns a dedicated
worktree at `<data_dir>/worktrees/<project-key>/<id>` on branch
`pi-desktop/<id>`, created from the project's current `HEAD` (uncommitted
project changes are not copied; git-ignored files listed in
`.worktreeinclude` are, without following links). For such a session:

- the worktree replaces the project path as `workspaceRoot` for every rule in
  §4–§5, so file tools, Bash's working directory, review snapshots, and
  artifacts resolve inside it; it never falls back to the main checkout
  (a missing worktree fails with a `WORKTREE_*` error);
- `AGENTS.md` instructions are read from the worktree, while project identity
  (memory, skills, plugins, MCP, subagents) stays keyed to the project path;
- Bash receives `PI_PORT` (first port of a 10-port block in 41000–48999; a
  block is assigned only when all ten ports are free), `PI_PROJECT_ROOT`, and
  `PI_WORKTREE_ROOT`;
- the optional per-project setup command runs once in each new worktree, with
  the same variables, in the user's default command shell
  (`defaultCommandShell`, otherwise the platform default: Windows PowerShell on
  Windows, bash elsewhere). It is not translated between dialects, so on
  Windows it must use PowerShell syntax (`$env:PI_PORT`, `;` rather than
  `&&` on Windows PowerShell 5.1) unless a POSIX shell such as Git Bash is
  the configured default;
- git hooks and fsmonitor are disabled for host-run git commands in the
  worktree, and removal never follows links out of it;
- the registered worktree folder must be a real directory: if it (or a
  directory down to the project subdirectory) was replaced by a symbolic
  link or a Windows junction, it is treated as missing (`WORKTREE_MISSING`)
  and is never used as a tool root, merged, or synced, and deleting the
  session removes only the link, never its target.

The host's workspace diff collector applies the same Git hardening to every
repository it inspects, including non-isolated workspaces. Each host-started
Git command disables repository-configured hooks and `core.fsmonitor`, and
removes environment variables that can redirect Git to another repository or
inject command-scope configuration. Diff invocations also disable external diff
and text-conversion helpers.

Merging into the project is an explicit user action (preview, then merge with
the preview token); it syncs the project branch into the worktree and only
fast-forwards the project, so conflicts stay in the worktree. Deleting an
isolated session discards its worktree and branch.

## 5. Bash Rules

Host execution baseline:

- A project-bound session workspace is required
- Default cwd = the originating session's `workspaceRoot`
- Confirmation required by default
- Set a mandatory 60s timeout; accept a 1s–21,600s override (D329)
- A timeout returns `TOOL_TIMEOUT` with the effective `timeoutMs` budget and
  guidance to raise that budget or split the command
- Stream stdout and stderr separately, then return bounded final output
- Truncate large output without mixing the two streams
- No interactive TTY (MVP)
- A command that exits non-zero returns `ok: false`, `isError: true`, and
  `errorCode: TOOL_FAILED` while preserving its `exitCode`, stdout, and stderr
  in `content` so the agent can diagnose the command without blindly retrying.
- For a parent Agent's ordinary local Bash call at the end of a tool batch,
  wait up to 10s for the first response. If the command is still running and the
  session has background capacity, return a `running` snapshot with bounded
  output and a Bash job reference. The same process keeps an explicit timeout;
  the default budget extends to 30 minutes on yield. `delivery=on_settle` sends
  the terminal result back after the turn ends. `BashOutput` reads a snapshot
  and `BashStop` requests cancellation. Gates,
  patch commands, delegated calls, earlier calls in a batch, and native remote
  workspaces keep waiting for completion.
- `runInBackground: true` detaches the command from the turn: the call returns
  `backgroundTaskId` as soon as the shell starts, no timeout applies, and the
  process survives `tools.abort` and `agent.abort`. The host owns the process
  tree, reports it through the composer's shared container, and stops it on
  request or on app shutdown. Each stream keeps its last 256KB.
- On Windows, descendant cleanup samples the current FILETIME before the
  process snapshot. A process created after Host startup but before that
  snapshot remains eligible for cleanup; Host creation time is not a snapshot
  watermark. Recycled PID, handle identity, child-first ordering and observable
  cleanup-error safeguards remain.
- **Background tasks belong to the session that started them.** The session id is
  fixed at spawn and never changes: switching, renaming, archiving, or restoring
  a session does not re-home its tasks. A session runs at most **10** concurrent
  background tasks; the refusal names that per-session limit. A separate
  process-wide ceiling guards the host against many sessions adding up, and it is
  reported as its own condition so the two causes stay distinguishable. A spawn
  is refused when the session no longer exists, so a task can never start in a
  session that would not be able to show it.
- Background output is drained before a terminal state is published, including
  output queued when the process exits or is stopped. UTF-8 characters split
  across pipe reads remain intact. Shutdown signals do not acquire output locks.
- **Todo, Subagents, and Background tasks share one flat 3-tab TaskDock** in
  the Composer, above the Goal and mode-run bars, Plan/Ask decision surfaces
  and the input. An open Goal run does not hide or reset the dock. The dock
  has a single header carrying progress summary, aggregated running count, the
  inline tab list (`Todo`, `Subagents`, `Tasks`), and the disclosure control;
  collapsing hides the panels (`hidden={collapsed}`) while keeping the tabs
  reachable. Keyboard navigation supports `ArrowLeft`, `ArrowRight`, `Home`, and
  `End` across tabs. Only the selected tab renders its panel, with zero nested
  cards. Tabs appear when at least two sides have content; a container with
  nothing to show renders nothing. `Todo` uses the shared monochrome vertical
  `TodoTimeline` (also synced in a collapsible `SessionContextCard` group
  without triggering `hasNewContext` auto-reveal), a flush progress bar, and a
  Hide completed toggle. `Subagents` lists live and settled subagents from the
  sidecar `SubagentScheduler`, opens/focuses the right-side WorkPanel tab on
  click, and offers Stop only for running items. `Tasks` expands one inline
  `184px` auto-scrolling output viewport (`role="log"`, pause-on-scroll-up with
  floating `Follow latest` button) reading incremental `stdoutOffset` /
  `stderrOffset` deltas with independent `stdoutReset` / `stderrReset` tracking.
  Log polling does not focus the preview, reopen a disclosure or move a reader
  back to the bottom. Same-job progress patches the owning row without walking
  unrelated history; a delivered terminal snapshot wins over late progress.
  No manual handoff ("send to AI") or "cancel continuation" controls exist;
  users only stop items or stop everything. Existing approval and Ask input
  gating is unchanged.
- **The displayed tab is per-session view state.** It remembers the user's own
  choice; a tab the container picked on its own never overwrites that choice. A
  remembered tab whose side has become empty falls back to the other side. The
  container gates on an active session that allows local tools, the same
  condition the todo dock already used.
- **A newly started task never steals the tab.** The tasks tab carries a count
  badge that mirrors the session's live work: it rises when a task starts and
  falls as tasks end, hiding at zero; entering a tab, collapsing the container,
  or switching to Todo never changes it (#2632). Clicking a tab while collapsed
  also expands the container, because otherwise the click would appear to do
  nothing.
- A finished background task leaves the container as soon as its end state
  arrives: the badge falls and the row goes, with no post-exit grace window.
  Only the row whose output preview is open stays on screen, so a log being read
  cannot vanish underneath it — and the auto tab rule never switches the panel
  away from an open read (#2632, #2634). The preview pin ends when its preview
  leaves the screen — collapse, or the panel on screen becoming Todo — unless
  the task still runs: a running task's preview survives the switch, so coming
  back to the tasks tab picks up the same read; a task that ends while hidden
  takes its pin with it, so a finished row cannot reappear later with no output
  on screen. The panel that resolves decides, not the remembered choice: a
  remembered Todo whose side emptied has already fallen back to Tasks, and a
  read opened there is a visible read that survives the task ending. A task
  that had already finished when the renderer first loaded is registry history
  and never appears.
- Background task rows are ordered newest-first by actual start time across
  all states, never by running state or random task IDs, so a newly started
  task appears at the top; the `Subagents` list and its newest-first start time
  order remain unchanged.
- **Removal is a view action with a live-task guard.** Only a terminal task
  (`exited`, `failed`, `stopped`) can be removed — in practice the expanded row
  of a task that just ended, the only ended row the container still shows; a
  running task — including one already sent a stop signal, which stays
  `running` until the supervisor settles it — refuses removal in the state
  layer, not merely by hiding the control. Removing the row closes the open
  preview. The host task, its output, and its id are untouched, so the record
  stays readable by id until the host's own retention drops it.
- **Deleting a session stops its running background tasks.** Archiving does not:
  archiving is a reversible marker, so killing its processes would be a
  destructive side effect. Deletion signals stop and returns — the deletion does
  not wait for a task to settle and does not fail when a task cannot be killed.
  A deleted session's stopped tasks appear in no container, because the session
  that would have showed them is gone.
- Only one output preview is open at a time. While its task runs, the Renderer
  refreshes incremental offsets at 500ms intervals (`OUTPUT_REFRESH_MS`) after
  the previous read settles; settling to a terminal state triggers one final
  incremental read without clearing or flashing accumulated output. Each stream
  retains up to 128 KiB locally, including initial and reset reads. Legacy
  snapshots without offsets keep the last 6,000 characters per stream.
  Collapsed outputs are not fetched. Late reads
  from a previous selection are ignored. Read/stop/remove failures are visible
  and stopping can be retried.

Shell catalog (D190) exposes the stable IDs `windows-powershell`, `windows-pwsh`,
`cmd`, `git-bash`, and `bash` where supported by the platform. The host persists
`defaultCommandShell`; if that persisted choice later becomes unavailable, the
effective catalog selection intentionally falls back to the first available
platform shell. A turn pins the effective shell ID and dialect. `Bash` remains
the tool/protocol name, and the request carries the pinned shell ID separately.
Host-core resolves the entry again before spawn and rejects a changed ID/dialect
with `COMMAND_SHELL_CHANGED`; settings writes reject unavailable or
wrong-platform IDs with `COMMAND_SHELL_INVALID`. No arbitrary executable path
or executable path hash is accepted as shell identity.

1. `PI_DESKTOP_BASH` env override (path to a bash executable)
2. Unix: well-known locations (`/bin/bash`, `/usr/bin/bash`, `/usr/local/bin/bash`, Homebrew), then PATH
3. Windows: `bash.exe` from Git for Windows — derived from the `git` on PATH, then standard install dirs, then PATH excluding the WSL launcher in `System32`

- Unix invokes `bash -lc` (login shell keeps profile PATH for Finder/Dock launches); Windows invokes `bash -c` with `CREATE_NO_WINDOW`. The hidden host-core runner that owns the command tree is created with `CREATE_NO_WINDOW` and, only when the job that contains the host grants `JOB_OBJECT_LIMIT_BREAKAWAY_OK`, with `CREATE_BREAKAWAY_FROM_JOB`; it is then assigned to its own kill-on-close Job Object. Requesting the breakaway from the host's own job keeps a launcher or policy Job around the Desktop process from becoming the runner's termination scope. When that job withholds `JOB_OBJECT_LIMIT_BREAKAWAY_OK`, the flag is omitted and the runner joins the host-owned job as a nested job, because `CreateProcess` fails with `ERROR_ACCESS_DENIED` for a breakaway the job forbids; the shell itself stays inside the host-owned job either way, so timeout and abort still terminate the complete command tree.
- On Unix, the Bash tool additionally probes the user's login shell for its
  PATH — `$SHELL` (fallback `/bin/zsh` → `/bin/bash` → `/bin/sh`) with
  `-lic 'printf %s "$PATH"'`, 5s-bounded, cached per process — and injects it
  into every subprocess. `bash -lc` alone sources only the *bash* profile; on
  macOS the default shell is zsh, so nvm/pnpm/Homebrew initialized in
  `~/.zshrc` / `~/.zprofile` would otherwise be invisible to agent commands.
  The probe is best-effort: missing shell, non-zero exit, or timeout fall back
  to the host PATH unchanged. Agent commands stay POSIX bash (D181 / ADR 0045).
  Electron main applies the same lookup to stdio MCP spawn (`uvx`/`npx` from
  the market) so a Finder/Dock launch can find them (D600 / issue #571).
- No bash bundled in the installer: Git for Windows is the Windows prerequisite (the app requires git anyway)
- Resolution failure returns stable `SHELL_NOT_FOUND` with install guidance
- Windows PowerShell and cmd use their native non-interactive invocation.
- PowerShell output passes through PowerShell's own formatter, so objects
  (tables, lists, hashtables, `Measure-Object` results) reach the agent as a
  console shows them, not as type names. Stderr lines from native commands are
  forwarded to stderr and do not fail the call by themselves: the call reports
  the native exit code. Any other PowerShell error fails the call with exit
  code 1.
- PowerShell 7 resolves `pwsh.exe` from `%ProgramFiles%\PowerShell\7` (or
  `ProgramW6432` when the host process is 32-bit), then PATH, which covers
  machine-scope, Store, user-scope, and portable installs. The PATH probe
  treats Microsoft Store / MSIX app-execution aliases under `WindowsApps`
  (`IO_REPARSE_TAG_APPEXECLINK`) as present executables, because winget's
  default PowerShell 7 layout is an `msixbundle` that does not create
  `%ProgramFiles%\PowerShell\7`. It shares the Windows PowerShell 5.1
  invocation contract and is never selected implicitly, so it cannot change an
  existing user's default shell. Resolution failure returns `SHELL_NOT_FOUND`
  naming the locations that were searched.
- Git Bash uses the discovered Git for Windows executable.
- Unix Bash uses an approved system Bash entry.
- User abort and timeout terminate the complete process tree before returning.

Initial denylist (extensible):

- Directly reading/writing sensitive paths outside the workspace
- Destructive operations without confirmation (policy governed by the permission layer)

## 6. Permission Model

### Risk Levels

| risk | Example | Default policy |
|---|---|---|
| low | Read/Glob/Grep inside the session roots | Auto-allow |
| medium | low-risk network/metadata | Confirm or allow by policy |
| high | Write/Edit/Bash | Confirm by default |

Tools from user-configured MCP servers (`mcp_<serverId>_<tool>`) are classified
`medium`, the same as a plugin tool without a valid declared risk. A risk level
self-declared by an MCP server is not trusted, unlike the risk in a plugin
manifest the user accepted. Under `ask` and `accept-edits` an MCP tool call
shows an approval card with reason "MCP server tool requires approval"; an
`allow-session` grant suppresses further prompts for that tool name in that
session (grants are in-memory only). `auto` auto-allows it under Agent policy;
the contract hard deny still applies (D640, ADR `mcp-tool-approval-risk`).

### Decision Types

- `allow-once`
- `allow-session`
- `deny`

May be added later:
- `allow-always-for-tool`
- `allow-always-for-command-pattern`

### Permission Modes (D115/D132)

How high-risk tool calls get approved is governed by a **permission mode**:

| Mode | Write/Edit | Bash / plugin tools |
|---|---|---|
| `ask` (default) | confirm | confirm |
| `accept-edits` | auto-allow | confirm |
| `auto` | auto-allow | auto-allow |

An explicit outside-workspace path is an exception to the low-risk row: it is
auto-allowed only in `auto`; `ask` and `accept-edits` both confirm it.

Resolution order per tool call (host-core `tools.execute`):

1. Session's persisted `permission_mode`, unless it is `inherit`
2. Global `defaultPermissionMode` from app settings (`ask` / `accept-edits` / `auto`)
3. `ask`

Rules:

- The session value is stored in `sessions.permission_mode`
  (`inherit | ask | accept-edits | auto`, default `inherit`, schema v5) and
  set via `session.configure` `permissionMode`.
- Plan's hard deny wins over every permission mode for Write/Edit and plugin
  tools that lack `planSafeActions`. `auto` cannot re-enable a hidden or denied tool.
- Low-risk tools (`Read`/`Glob`/`Grep`) inside the session roots auto-allow in
  every mode, as before.
- `BrowserPreview` is an explicit read-only UI inspection capability and is
  available in both operating modes.
- Plan retains the permission-mode selector. Bash is confirmed under `ask` and
  `accept-edits`, and is auto-allowed under `auto`; therefore Plan is planning
  intent, not a strict read-only security profile.
- `allow-session` grants continue to work under `ask` and stay scoped to the
  session; under `accept-edits`/`auto` they are simply never needed.
- Scratch-directory writes (D114) stay prompt-free in every mode.
- `Computer` is governed by its scope grant, not by the mode alone: creating a
  grant is always an explicit desktop-UI decision, `auto` never mints one, and
  no `allow-session` grant exists for it. Within an active grant, inspection
  auto-allows and input follows the grant's `confirm-each` (the only policy
  under `ask`) or `autonomous-in-scope` policy. Plan and Goal deny the tool
  outright ([computer-use](computer-use.md)).
- UI: Settings → Behavior → Session defaults sets the global policy. In Agent,
  PTC and Plan the Composer chip offers the three effective modes without an
  inherit entry. Choosing one stores an explicit session override. Inherited
  sessions resolve through the global setting until then. Goal shows a
  disabled Auto label, not a policy override; see §10 for claimed turns.
- Enforcement lives in host-core only; the sidecar/model is never told the
  mode and cannot influence it.

## 7. Permission Flow

```text
tool call
 → policy.evaluate()
 → allow? execute
 → need confirm? push to UI
 → deny? return tool error result
```

Permission confirmation:
- The local approval remains pending until Allow once, Allow for session, Deny,
  cancellation, or host/process shutdown. Tool-specific execution timeouts
  still apply after approval.

## 8. Tool Result Visibility to the Model

- Success result: given to the model
- Failure result: given to the model (with error info)
- User denial: give the model an explicit "user denied permission"
- Sensitive info: redact before persisting/displaying

## 9. Auditing

Each tool call records:

- sessionId
- turnId
- toolCallId
- toolName
- args hash / preview
- externalPathPermission classification when an explicit path is present
- decision
- duration
- success / error code

MVP may start by writing to SQLite or a log file.

Audit rows may retain the existing segmented timing fields for forensic
inspection: `prompted` (whether a permission card was shown),
`permissionWaitMs`, `durationMs` (the tool body), `overheadMs` (host
bookkeeping), and `totalMs`. Denied calls carry the same fields with a zero tool
body. These are structured audit fields; they are not emitted as process-log
timing lines. See [09. Logging and Observability](09-logging-and-observability.md)
for the current key-log policy.

## 10. Operating-mode matrix

A mode is a definition document (ADR mode-definitions). Its tool policy is one
of two levels, chosen by the definition (or the current stage of a staged run)
and resolved by host-core from the persisted definition snapshot, never from a
mode the runtime claims:

| Policy | Read/Glob/Grep | BrowserPreview | Write/Edit | Bash | Plugins |
|---|---|---|---|---|---|
| `agent` | allow | allow | permission policy | permission policy | registered risk policy |
| `contract` | allow | allow | deny | `ask`/`accept-edits`: confirm; `auto`: allow | plan-safe actions only |

Builtins: Agent and PTC use `agent`; Plan uses `contract`; Goal is a staged run whose
`work` stage uses `agent`. A legacy Goal session without a snapshot, and any
mode id the Host cannot resolve, falls back to `contract` (fail closed).

Prompt admission first claims an existing staged run through the Host and uses
its persisted snapshot without consulting the current catalog. Editing, removing,
or making the catalog definition simple does not change an existing run.
Without a claim, simple custom modes carry the current catalog definition to the
runtime. An unavailable mode closes the admission turn without persisting a user
message or invoking the sidecar. Entering Plan is available from Agent or PTC;
an inactive projection preserves PTC, Goal and custom-mode identity unless
a legacy Goal proposal was approved. Live approval and restoration of a pending
legacy proposal then show Agent; unrelated historical approvals do not rename
a newly selected staged Goal.
New Goal/custom sessions pass the catalog snapshot in the single Host creation
call. Host validation, snapshot storage and session insertion share a transaction;
a rejected snapshot or failed insert leaves neither an incomplete session nor
an orphan snapshot. Legacy callers without a snapshot keep their existing behavior.

### Notes
- `contract` hard-denies Write/Edit and plugin tools without `planSafeActions` before permission UI; a direct host
  call cannot bypass the matrix. Plugin tools that declare a non-empty list are admitted; the runner still rejects any action outside that list (ADR 0211).
- `agent` uses permission cards or the selected automatic policy for
  Write/Edit/Bash and registered plugin tools.
- `contract` Bash may mutate workspace or scratch state when the user selected Auto;
  the UI must make that tradeoff visible.
- `Computer` and scheduled-task tools are available only in the builtin Agent
  and PTC modes, never in a user-defined mode.
- Builtin Goal retains the session permission on its first and subsequent
  claimed turns, including Host continuation; `auto` is not downgraded.
  Other Host-started staged turns (loop continuation, `onFail.goto`) continue
  to evaluate `auto` as `accept-edits`. User and approval turns retain the
  session permission. Narrower turn ceilings and external-path checks remain.
- After Goal input resets to Agent, its active Host-owned claim still selects
  the run snapshot and stage policy. Ordinary Agent work does not inherit an
  unclaimed Goal. An explicit Plan selection retains contract hard denies.
- allow-session is remembered per toolName for the active session only
- Session grants follow `sessionId` across project-tab switches and are never
  inherited by another session or Temporary conversation

### 10.1 Plan control tools and stage completion

`new_context` is available in every mode and needs no confirmation: it only asks
the runtime to compact at the next turn boundary, which the host would do on its
own once the hard budget is reached (see
[02-agent-runtime](02-agent-runtime.md) §5.1). `SubmitPlan` is available only in
Plan and must be the only tool call in its assistant batch. It preserves the
exact Markdown bytes in a new unique artifact under `.pi/plan/*.md` through
host-core before creating one pending approval. `EnterPlanMode` is available
only in Agent or PTC and must be the only tool call in its batch. The host validates
the durable mode, the proposal kind, and the active-turn/configuration boundary
before any transition; the visible tool list is guidance, not the security
boundary.

`EnterGoalMode` and `SubmitGoal` are no longer offered. The host rejects new
Goal proposals with `PLAN_GOAL_ACTIVATION_DISABLED`; stored Goal approvals stay
readable and are never converted into autonomous authorization.

`CompleteStage { summary, artifacts? }` is offered only during a staged mode
run turn. The Host writes declared artifacts to their declared workspace paths
(a `contract` stage needs no Write permission for them), then evaluates the
stage exit gates in order. A `run` gate executes its exact definition command
through the normal Bash permission path (`modeGate` on `tools.execute`); the
Host rejects a gate call whose command, run, gate index or claim does not match.

### 10.2 Delegation and subagent tool scope (D201, ADR 0062)

`Task` and `TaskSend` require an agent-level turn and at least one subagent
definition. `TaskList` and `TaskStop` manage delegations even without a catalog.
PTC keeps the available controls direct. Completed reports are delivered without
a blocking `TaskWait`. Delegates use their own tool policy and do not inherit
the parent's script routing. Contract turns cannot delegate.

A definition declares the tools its delegate may call. By default those names
are drawn only from the seven working tools `Read`, `Glob`, `Grep`,
`BrowserPreview`, `Bash`, `Edit` and `Write`. A definition that declares none
gets `Read`, `Glob`, `Grep`; `tools: "*"` means all seven working tools. An
unrecognized name — including the withdrawn `A2A` and `Peer` tools (D326 /
ADR 0165) — is dropped with a parse warning.

A document may opt into the parent session's live tool catalog with
`tools: inherit` or `tools: [inherit, Bash]` (ADR 0246 / D415). At `Task` spawn
the runtime unions `toolCatalog` keys (including deferred plugin/MCP tools)
with any assignable extras, then drops `Task` / `TaskWait` / `TaskList` /
`TaskStop` / `TaskSend`, `EnterPlanMode`, `asktool`, `new_context`, `codemode`, and
`ToolSearch`. Builtins do not opt in. `inherit` is visible in the Markdown and
in Settings; host-core keeps the token so an inherit-only document still
loads. Plugin tools, `Skill`, and MCP tools are therefore available to a
delegate only through this opt-in, never by putting those names on the
assignable whitelist.

Without `tools: inherit`, a delegate's available tools are its definition's,
never its session's: it cannot gain a tool because the parent has it, and a
session cannot lend mutation rights to a read-only delegate. Delegate calls
are built by the session runtime and go through the same `tools.execute` path,
so path rules (§4), Bash rules (§5), permission modes (§6), the operating-mode
matrix (§10) and auditing (§9) apply unchanged — evaluated against the owning
session.

A **builtin or user** definition may additionally declare `permission: inherit
| ask | accept-edits | auto` (ADR 0089, default `inherit`). With the default
`inherit` (including all builtins), the sidecar attaches no override and the
delegate uses the session's effective permission mode. Thus a parent in `auto`
allows the delegate's explicit external paths without a second authorization
card. A project definition may not declare a scope: it arrives with the
repository, so its declaration is dropped at parse time with a warning and its
delegates resolve under the session's effective mode — cloning a repository
never grants it a permission upgrade. When an eligible builtin or user
explicitly declares a non-`inherit` scope, the sidecar attaches it to the
delegate's `tools.execute` calls and host-core resolves each call under that
mode instead of the session's effective permission mode. The scope is a
permission-mode override only: the contract modes' hard deny and the
external-path gate (§4.1) stay in force. `accept-edits` therefore auto-allows
`Write`/`Edit` inside the workspace and scratch roots, while external paths and
other tools retain their normal approval behavior.

Permission requests from a delegate carry the asking delegate's name, so the
card can say which delegate wants the call (see `04-ux/03-permission-ux.md`
§6a).
Session-scoped `allow-session` grants are still per `toolName` and per session:
one delegate's approval of `Bash` applies to the whole session, including the
parent and other delegates.

Inside an isolated session (§4e), a delegate whose tools include `Write` or
`Edit` runs in its own worktree, branched from the session worktree after the
session's pending edits are checkpointed; its `tools.execute` calls carry the
delegation chain id as `delegationId`, which re-roots path rules and Bash to
that worktree. A completed run is merged back with the same algorithm as
"Merge into project"; a conflict, failure, or stop keeps the delegate branch
and the report tells the parent to resume it. Read-only and Bash-only
delegates, and every delegate of a non-isolated session, share the owning
session's root unchanged.

## 11. Plugin Tools

Plugins can contribute tools via `agentTools`. Agent and PTC can discover
registered plugin tools. PTC invokes them through the SDK, not as provider
functions. Contract turns see only tools whose `planSafeActions` list is
non-empty (ADR 0211 / D384):

1. manifest declaration
2. user grants `agent.tool.register`
3. PluginManager registers them into the ToolHost
4. execution goes through the unified permission/audit/timeout wrapper

A plugin tool without `planSafeActions` is hidden under contract policy.
A direct attempt returns `PLUGIN_DISABLED_IN_PLAN` and is
audited as a contract-mode policy denial. When the list is present, host-core
admits the tool and the plugin-runtime rejects any `action` outside the list
with `PERMISSION_DENIED`. Missing or invalid plugin risk defaults to `medium`
for Agent and never grants contract-mode access by itself.

Naming:
- Internal full name: `plugin.<pluginId>.<toolName>`
- Name exposed to the model: forced prefix `plugin_<pluginIdSafe>_<toolName>` (D015) to avoid conflicts

## 12. Future Extensions

- MCP tools
- tool group toggles
- command allowlist / denylist
- dry-run mode
- apply patches after preview

## Image generation and editing

`GenerateImages` is a high-risk Agent-only capability, authorized by host-core
before the trusted desktop executes the request. Plan/Goal remain denied even
under Auto. See [image generation](21-image-generation.md) for cancellation,
limits and result semantics.


### Model access to background commands

In Agent mode the model lists, inspects and stops its session's background
Bash jobs through `BashList`, `BashOutput` and `BashStop`. The Host record is the
same record read by the desktop. Runtime supplies its bound session identity;
model arguments cannot select a different session. Host requires an existing
local Agent-mode session and resolves both read and stop by (sessionId, id).
Unknown and foreign IDs return the same NOT_FOUND error.

`BashOutput` returns a non-blocking snapshot. The bounded Host wait is not a
model tool and does not hold the global AppState lock. Terminal notification
follows output draining. Explicit stop reuses
the supervisor's process-tree cleanup and reports its actual settled outcome
or a still-running snapshot with stopRequested. The model's reads and desktop
reads do not consume each other's logs. Retention and Host restart still bound
how long a finished ID can be queried.

On macOS, if exit cleanup is denied after the Host successfully signalled the
group and reaped the child, it briefly checks whether the process group still
exists. Only a confirmed disappearance clears that denial.
