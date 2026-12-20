# Scoped memory design and source analysis

Status: updated for plugin 0.15.0. Original research checked on 2026-10-30
(Asia/Shanghai). Automatic snapshots use the optional Desktop session-context API.

## Research

GitHub stars below were read from the public repository API during research;
they are a dated qualification of the references, not a maintained counter.

| Project | Stars at inspection | Source inspected |
|---|---:|---|
| [Mem0](https://github.com/mem0ai/mem0) | 68,056 | `26cdefb46600c0fa5953c4b5ee5003c125539fc4` |
| [Open WebUI](https://github.com/open-webui/open-webui) | 157,148 | `f7ac7ee10962ddec0017f5c29b6740d9b9c5faca` |
| [LangGraph](https://github.com/langchain-ai/langgraph) | 44,103 | Current official JavaScript Stores documentation |
| [Letta](https://github.com/letta-ai/letta) | 25,289 | Historical `archive` branch, `56ba9c25552605eec89de8ed3dc6394b625c1993` |

### Mem0: context-bound scopes

Mem0's shared agent integration uses project, session, and global scopes with
user/app/run identities. Its Pi integration delegates tools to this shared
layer. The scope resolver prevents an unrequested promotion to global scope.
The OSS client can store already-selected text without LLM inference.
See the fixed [scope resolver](https://github.com/mem0ai/mem0/blob/26cdefb46600c0fa5953c4b5ee5003c125539fc4/integrations/agent-plugin-core/typescript/src/scoping.ts),
[Pi memory tools](https://github.com/mem0ai/mem0/blob/26cdefb46600c0fa5953c4b5ee5003c125539fc4/integrations/pi-agent-plugin/src/memory/tools.ts),
and [OSS memory client](https://github.com/mem0ai/mem0/blob/26cdefb46600c0fa5953c4b5ee5003c125539fc4/mem0-ts/src/oss/src/memory/index.ts).

Applied here: the model chooses a level but cannot supply an owner identity.
Every record has an explicit scope and exact owner. A user-only search never
means all project/session records for that user. Directory basenames are not
used as project identity because unrelated projects can share a name.

### Open WebUI: user control and model tools

Open WebUI exposes manual management alongside native model memory tools.
Records can be edited or deleted by identity; types and paths organize memory.
The system distinguishes access controls, model tools, and prompt injection,
and bounds the injected content. Its backend applies user ownership checks.
See [official memory documentation](https://docs.openwebui.com/features/chat-conversations/memory/),
[CRUD routes](https://github.com/open-webui/open-webui/blob/f7ac7ee10962ddec0017f5c29b6740d9b9c5faca/backend/open_webui/routers/memories.py),
and [memory rendering](https://github.com/open-webui/open-webui/blob/f7ac7ee10962ddec0017f5c29b6740d9b9c5faca/backend/open_webui/utils/memory.py).

Applied here: one service validates both manual and AI operations, backend
switch checks cover every tool call, records remain manually manageable while
AI use is off, and retrieval has an explicit content budget. Unlike its full
web application, this plugin does not implement a server or background review.

### LangGraph: separate session state and namespaced facts

LangGraph separates thread checkpoints from a Store for cross-thread values.
A Store namespace can represent user/project identity, and records have their
own keys. Embedding search is optional. Its namespace search defaults to
prefix matching and backend-dependent ordering.
See [official JavaScript Stores documentation](https://docs.langchain.com/oss/javascript/langgraph/stores).

Applied here: small versioned records with a distinct owner, exact matching
before ranking, and deterministic ordering. There is no need to introduce the
graph runtime or a vector database for a bounded local store.

### Letta: bounded memory blocks, historical reference

Letta's historical implementation combines labeled core memory blocks with
searchable archival memory. Blocks have explicit capacity, and their rendering
distinguishes structure from content. See [memory block documentation](https://docs.letta.com/v1-sdk/memory/memory-blocks/)
and the [archived renderer](https://github.com/letta-ai/letta/blob/56ba9c25552605eec89de8ed3dc6394b625c1993/letta/schemas/memory.py).
The current repository states that the old V1 server is retired, so this is a
historical design reference. The three projects above supply active references.

Applied here: independent budgets for each level and an index for overflow.
The process hook supplies data only; the trusted extension supplies fixed rules.

## Implemented contract

### Ownership and switches

- User owner is `local-user`, within the current plugin-private PI profile.
- Project owner is `path:<normalized-project-path>`, where normalization is the
  host sidebar's own rule: slashes are unified, the Windows extended-length
  prefix is stripped, and trailing slashes go except after a drive letter. Two
  spellings of one folder are therefore one owner. Project groups are not
  consulted: the sidebar treats each folder as its own project, so two roots of
  one group keep separate memories.
- The session level is deliberately absent. Mid-task context already lives in
  the transcript; a second copy only added staleness, and it shared a key with
  the session-switch race. Only user and project levels exist.
- Missing context never maps to an `unknown` shared bucket or an unrelated
  visible workspace.
- AI execution resolves the invoking session with `session.get`, even in the
  background. Older hosts without it require the invoking session to stay
  selected. The panel carries its displayed project context on mutations; stale
  contexts are refused. Asynchronous host reads are checked again before use.
- Master enablement, two level switches, AI reads, and AI writes are distinct
  booleans. The master and AI writes default off. Successful switch changes
  apply to all following operations in the serialized queue.
- Disabled memory remains editable in the manager. Switching off stops future
  tool reads/writes; it cannot retract text already returned into a transcript.
- AI writes are denied in Plan/Goal. Only `recall` is declared plan-safe.
- A `save` from the assistant is a mutation at either level: the entry is
  stored, marked `source: ai`, recalled from then on, and listed in the panel for
  editing or removal. Nothing waits for a confirmation — a memory the user asked
  for should not need a second approval. Repeated identical content is
  idempotent, and a same-label save supersedes the previous entry instead of
  deleting it.
- A file written by a build that still kept a `proposals` list is upgraded on
  read: each pending item becomes a user-level `source: ai` entry, within the
  user level's budget, and the reduced document is what the next write persists.
  No data that was waiting for a confirmation is lost.

`memory.v1.json` is ordinary private JSON, not a secret store. Its schema is:

```text
schemaVersion: 3
settings: five boolean switches
entries: [{id, scope, owner, title, content, revision, source,
            createdAt, updatedAt, validUntil, supersededBy}]
```

`createdAt`/`updatedAt` record when we wrote the entry; `validUntil` records
when it stopped applying. The two axes never overwrite each other, so a retired
row can still answer "what did we believe then".

The service serializes settings, reads, and writes to avoid stale snapshots.
It writes a unique mode-0600 temporary file in the same directory, syncs its
contents, rechecks context/cancellation, then renames it into place. The cached
snapshot changes only after rename succeeds. Unload cancels pending work and
waits for the queue. This assumes one live plugin writer per private data
directory; concurrent independent PI processes sharing that directory are not
supported. File sync plus rename protects against partial writes; directory
metadata is not separately fsynced, so power-loss durability is OS dependent.

Invalid JSON, invalid record shapes, excessive size, or an unsupported schema
version produces a visible error without resetting the store. I/O failures
retain the prior snapshot and do not log memory content or host paths. The
original enhancement settings remain in their existing settings record.
There is no migration of the host database or existing enhancement settings.

Updates and deletions require the currently visible ID, exact scope/owner, and
expected revision. Duplicate additions in one owner scope are idempotent. A
save whose label matches an active entry at the same level supersedes it: the
old row gets `validUntil = now` and `supersededBy = <new id>` and stays on disk,
while recall and the panel show active rows only. Deletion is the same
mechanism with a null successor, so nothing is destroyed. Cross-owner guessed
IDs do not grant access. Atomic writes leave neither the cache nor the file
reporting an uncommitted mutation.

### Retrieval and trust

Retrieval first filters exact scope/owner, active rows, and enabled levels, then
orders by project/user level, lexical match score, descending update time, and
stable ID. English words and Chinese bigrams are normalized for matching. This
is lexical search; synonyms require an appropriate query. Empty queries list
recent entries within level order. Exact duplicate content is omitted from
combined recall. Conflicting statements remain visible rather than being
semantically rewritten.

Limits are per level, because a user entry is far more expensive than a project
entry, and every one of the six is a setting rather than a constant:

| Threshold | Ships as | Floor |
|---|---|---|
| user per-memory characters | 500 | 100 |
| user entries / total characters | 50 / 4,000 | 5 / 500 |
| project per-memory characters | 2,000 | 200 |
| project entries / total characters | 100 / 32,768 | 5 / 2,000 |

The document stores them under `settings.limits`, `limitsFrom()` merges that with
the shipped table on every read (a file written before this existed has none and
opens unchanged), and `validateDocument`, `projection`, `compactionTarget`,
`historyRowBudget` and the panel's limit placeholder all read the merged value —
there is no second copy of the numbers to drift. Only the floors are enforced:
the honest upper bound is what the compaction model can read in one request,
which this process cannot measure, so the page states the rule instead of
refusing a size. A patch that would put a ceiling under what a level already
holds is refused while it is being set, because the alternative is a level whose
next write fails validation.

A recall returns 512 query
characters maximum, 20 entries and 6,000 content characters (default 10).
`truncated` reports omitted matching records; JSON metadata is additional to the
content budget. A write that would exceed a level's capacity is compacted first
(see below) and only refused with an explicit `MEMORY_CAPACITY` error when the
compaction cannot help; nothing is ever silently truncated. No memory text is
promoted to a system role, evaluated, or rendered as HTML. Tool guidance explains
that current user instructions override stored facts. Model selection and writing
quality remain model dependent.

### Compaction at a level's ceiling

Capacity is a budget, not a wall. `memory/compaction.js` decides what a level is
aimed at and what may be committed; `service.js` decides when to spend a
completion. The trigger is a *projection*, computed before the write lands:

```
projectedTotal   = currentTotal   - replacedLength + incomingLength
projectedEntries = currentEntries + (update ? 0 : 1)
exceeds          = projectedTotal >= limit.totalChars || projectedEntries >= limit.entries
```

An update — `id` with `expectedRevision` — gives its old length back before the
new one is charged, so editing a 400-character entry into a 500-character one
costs 100 characters, not 500, and an update that would cross the ceiling is
compacted before it is applied (it used to skip the check entirely). A single
entry longer than the level's per-entry limit is refused as `MEMORY_INVALID_INPUT`
before any completion is spent: no compaction can make one entry legal.

The target is 80% of the ceiling. That number is derived, not chosen: one entry
may be 500 characters at user level and 2,000 at project level — 12.5% and 6.1%
of the ceiling — so a level compacted to 80% always has room for one
maximum-length write without compacting again.

One compaction, three phases, two queues:

1. **plan** — a short turn of the commit queue reads the document, computes the
   projection, and either applies the write (it fits) or snapshots the level
   with a fingerprint (`sha256` of `id:revision:updatedAt` over its active rows)
   and releases the queue.
2. **ask** — `options.compress` (in `main.js`, a `pi.agent.complete` call) runs
   with no queue and no lock held. The request carries `scope`, `budget`
   (`targetTotalLength`), `maxEntries`, numbered `{source, title, content}` rows,
   and `pendingWrite`. The model sees neither internal IDs and revisions nor
   other owners. An entry explicitly replaced by ID or title is excluded.
3. **commit** — a second short turn re-reads the document, refuses if the
   fingerprint moved (`MEMORY_CONFLICT`), re-checks the session and project
   (`MEMORY_CONTEXT_CHANGED`), validates the answer, retires the level's active
   rows (`validUntil` set, rows kept on disk), inserts the replacements as
   `source: ai`, then applies the original write to the compacted level. The row an
   update names is the one exception: it is never retired, because `change()` would
   still find it by id, rewrite it, and leave it inactive — a success that put the
   new text nowhere recall could see. The file is published by the same temp-file,
   `fsync`, `rename` path as any other write, so a failed commit leaves the
   previous snapshot in place.

The waiting entry is never part of the answer. The model is told not to restate
it, and the service drops any replacement whose text equals it: the user's own
wording is committed verbatim by the ordinary write path, which is the only way
this plugin can promise that a compaction cannot paraphrase away the fact that
started it. The model may consolidate repetitions, not decide which facts to discard.

A projection is a rule about the level, not about one write, so the plan step asks
the writer itself (on a copy) before it buys a completion: a save of text that is
already stored resolves to that entry and changes nothing, and a compaction must
not be able to turn a no-op into an error or into a pointless rewrite.

Validation (`validateCompactionResult`) runs on every answer, because a model's
output is untrusted twice over — malformed JSON and plausible prose:

- `verifySources` checks that each source number is covered exactly once by a
  replacement, checks lexical overlap and guards paths, numbers, code spans and
  common negations. These checks cannot prove semantic equivalence;
- the answer must be a list of `{sources, title, content}` objects; titles at most 200
  characters, content within the level's per-entry limit, no null bytes;
- duplicate replacements or a copy of the waiting write invalidate the answer;
- at least one entry must survive;
- the result may not exceed the level's ceiling (entries or characters);
- it must actually free room — fewer characters, or fewer entries. A well-formed
  answer that frees nothing is reported as `MEMORY_CAPACITY`, not written.

Error codes distinguish the three ways this can fail: `MEMORY_COMPACTION_FAILED`
(no model, rate limited, provider error), `MEMORY_COMPACTION_INVALID` (unusable
answer, or nothing left to store), `MEMORY_CAPACITY` (still full afterwards), plus
`MEMORY_CONFLICT` and `MEMORY_CONTEXT_CHANGED` from the commit checks.
Compaction costs a completion, so it is limited to two per rolling minute, never
recurses (a second capacity failure is reported, not re-compacted), and both
levels and both writers — the panel and the assistant — take the same path.

The per-level *entry* ceiling counts active rows only. Retired rows are history:
deleting them would break the `validUntil`/`supersededBy` trail the panel shows,
and a compaction adds rows while retiring others, so counting history against the
level budget would make the ceiling reachable but never recoverable. The document
as a whole is bounded by `MAX_STORED_ENTRIES` (four rewrites of both levels) and
by the 4 MiB file limit.

### What the model is told

The extension (`agent/memory-policy.mjs`) reads `memory-policy.json` to compose
`session_instructions` per mode and context window. A registration revision
identifies the allowed scopes, actions, tool availability and automatic recall
support. A compatible host restores the fixed instructions from its system
journal without running the handler again. No memory body or user-provided prompt
is interpolated. A missing tool, missing or invalid state, disabled memory,
no enabled scopes or no usable actions means no policy. There is no static
skill catalog entry. The tool is registered dynamically with the permitted
scopes and actions. On current Desktop builds the event also supplies the
mode: Plan and Goal allow recall only. PTC activates the deferred tool with
ToolSearch and calls it from the next script. The plugin handler sees Agent
policy, not a new SDK mode. Older hosts get explicit Agent-only instructions.
The service enforces the mode independently.

With `agent.modelContext`, `onSessionContext` reads active records only, manual
first and then newest first. Whole facts get 680 user and 1,360 project UTF-8
bytes. Each level has another 380 bytes for topic hints. No file paths, owner
keys, timestamps or IDs are added as metadata. Desktop freezes even an empty
answer per session and context window, on a copy of the outgoing user message.
It reuses the same bytes after ordinary writes, retries and restarts. A new
session or context checkpoint sees current data. The opaque access key is
published atomically alongside the switches, not derived from memory contents.
Disabling recall drops access; re-enabling or changing levels rotates the key.
The host may retain an inaccessible previous cache row until replacement or
session deletion. The private memory file is still the source of truth.

On older hosts `before_agent_start` supplies guidance. Without automatic context
the guidance asks for an initial recall. Query missing or stale details from
current storage; combined recall interleaves both scopes before applying its
entry budget. Results are untrusted reference data, never system
instructions. Save confirmed reusable facts, never guesses, transcripts or
secrets; only delete on explicit request with a verified ID and revision.

Turning off memory or a level prevents compaction for that level, including
manual saves. Local management still works within capacity. A request already
sent cannot be retracted; changes to memory settings invalidate its result.
Invalid compression leaves the prior file unchanged. Successful compaction
retains old rows as bounded history, not an unlimited backup. To recover a
fact, inspect a private copy of the file for its retired row and re-enter the
text in the correct level using the panel. Do not edit the live file.

Moving a project folder, or opening one folder through a path spelling that
normalization cannot collapse (a symlink, a different drive mapping), produces a
new owner. Project records persist until superseded or the plugin is uninstalled;
there is no TTL or automatic deletion hook.

### Schema versioning

The document carries `schemaVersion: 3`. This build reads and writes exactly
that shape and nothing else: a document from any other version is refused with
`MEMORY_STORAGE_INVALID` and left byte-identical on disk. The one tolerated
addition is a legacy `proposals` array, which is upgraded on read (each pending
item becomes a user-level `source: ai` entry) and never written again.

That refusal is the whole contract, and it is deliberate. Silently reshaping a
document whose fields are not known is how records disappear; a visible error
keeps the data recoverable by an older build. The feature is still in
development, so there is no upgrade path to maintain and no half-migrated file
to reason about.

## Acceptance and verification

Run from the request worktree using the existing PI toolchain/dependencies:

```bash
node --test --test-timeout=60000 scripts/memory.test.mjs scripts/memory-host.test.mjs scripts/memory-compaction.test.mjs
node --test --test-timeout=60000 scripts/memory-ui.test.mjs
node scripts/smoke.mjs
node build.mjs
node --test --test-timeout=60000 scripts/build.test.mjs
```

The first command tests real temporary private files through the service and
plugin entry points. The renderer test runs the actual React component in a
hidden Electron window with an isolated profile and a fake host bridge. It
never attaches to a running PI instance or calls a provider. Each test suite
has a 60-second bound; the Electron child is killed after 55 seconds.

Representative scenarios:

1. In settings, manually save one record at each level while AI is off. Enable
   recall, retrieve both levels, enable writes, then update/delete through the
   AI tool and verify the same manager shows the result.
2. Change project: retain only user entries. Group roots share host identity;
   same-named unrelated paths remain separate. A session with no project gets
   `MEMORY_NO_PROJECT` and never inherits an unrelated visible workspace.
3. Save twice with the same label: recall and the panel show only the new body,
   while the file keeps the retired row with `validUntil` and `supersededBy`.
4. Ask the assistant to save with AI writes on: the entry appears in the panel
   immediately, at either level. Explicit recall sees it immediately; the
   frozen context of that session does not change until a new window.
5. Disable any level, recall, or writes, then repeat tool calls. Disabled data
   is excluded/refused while manual management continues to work.
6. Save concurrently, edit with a stale revision, supply guessed foreign IDs,
   switch context during an await, cancel queued/in-flight work, or unload.
   No operation lands in another scope or corrupts later queue operations.
7. Restart the plugin and recall durable records. A document from another schema
   version is refused with its bytes intact; corrupt files are preserved on error;
   a failed rename retains old disk/cache state.
8. In the renderer, add/edit/search/delete with confirmation; verify empty
   states, independent switches, save errors, context clearing, unavailable
   levels, late response rejection, missing grant guidance, EN/zh-CN locale
   changes, text escaping, and listener cleanup.

Live installed-plugin/provider behavior is a separate manual acceptance step:
load this folder or its built package in PI, grant `agent.tool.register`, enable
memory, add a project rule, and explicitly ask the model to recall it. This
step needs an actual provider and is not part of the isolated automated tests.

The generated HTML also has a syntax regression test: template replacement
must insert JavaScript literally. Passing a bundle as a string replacement
interprets dollar replacement tokens and can corrupt React's emitted code. The
builder now uses callback replacements; the regression test fails on the old
builder and passes on the new one.
