# 04. Data Storage (Schema v45)

Rust host-core targets SQLite schema **v45** (`PRAGMA user_version = 45`),
and the shared TypeScript schema constant mirrors it. The storage version is
independent of the IPC protocol version and the JSONL transcript format.
Schema v37 is a historical input, not the current target: official and
composed-mode builds used v37 through v40 for different layouts. The current Host
reconciles the actual tables, columns, and indexes before committing v45
(see [Schema migration history](#schema-migration-history)).

### Project path aliases (#2148)

The v27-to-v28 upgrade creates a verified database backup and atomically merges
case/separator spellings that native filesystem resolution identifies as the
same local directory. Prefer a row with sessions, then the latest last-opened
time and lowest id. Rebind every session and schedule before deleting duplicate
rows; retain pinned state, the earliest creation and latest opening timestamps,
and update the current project id. Transcript files are never rewritten or
deleted by this repair. Original path-keyed memory records remain intact; a
missing canonical memory record inherits the preferred row's value.

Upsert, listing and removal repeat this reconciliation for directories that
become available after startup. Missing directories retain their normalized
spelling until resolution proves an alias. Do not lowercase all Windows/macOS
paths: case-sensitive directories/volumes remain distinct, remote project ids
are opaque, and a retargeted symlink must not redirect stored ownership.
After reconciliation, removal prefers an exact stored path before filesystem
canonicalization. Existing busy checks and permanent-deletion confirmation apply
to the resulting unified project and all of its sessions.


### Lossless tool-image storage (#1868)

Transcript format 2 uses an optional storage-private `binaryStorage` version 1
envelope. Each recognized image/blob string appears once in its record; typed
JSON paths and exact text templates reconstruct the original structured result
and JSON mirror. Templates preserve key order, whitespace and escape spelling. Nested proven
mirrors share text references when their outer JSON string token has canonical
JSON spelling, as produced by `JSON.stringify`; other spellings stay literal.
Arbitrary narrative text is never inferred to be an image or a result mirror.
The public `UiMessage`, plugin card inputs, extension context, model history and
existing RPC request/response objects contain the complete decoded values.

Live transcripts, revisions, checkpoints, compaction tails and the Desktop
outbox share the lossless representation. A first append/update converts an
existing legacy file through a verified sibling temporary file and atomic
replacement. Reading alone never converts files. Conversion failure preserves
the original and propagates an error. Invalid references/unknown codec versions
are errors; restoration must not continue with an empty history.

New code reads both plain legacy records and encoded records. Database schema
26 is a version-only migration with a schema-25 backup: it stops older applications
from misreading a new encoded file. It does not alter user configuration or
rewrite transcripts at startup. Downgrading to an old application requires a
complete compatible backup, not merely swapping the SQLite file. No external
blob directory, new file cleanup lifecycle or lossy image transform is added.


## 0. Ownership decision

**Rust host-core owns SQLite exclusively (D002), and the transcript file
store with it (D119). Plan/Goal artifacts and queue records are also host-owned
(D189); shell defaults are host settings (D190).**

- Node pi sidecar does not open the DB or transcript files directly
- Electron main does not write DB or transcript files directly
- All persistent app data — sessions, settings, providers, scheduled tasks,
  artifacts, notifications, audit — goes through host RPC. (v1 violation
  fixed: scheduled tasks previously lived in an Electron-owned
  `scheduled-tasks.json`.)

## 1. Goals

Local-first, recoverable after restart, sensitive data isolated — plus, for
schema v7, v8, v11, and v14:

1. **Lossless transcripts** — store the runtime message shape (content blocks),
   not the UI projection; UI shapes are derived at the RPC boundary.
2. **SQLite is an index, not a payload store (D119)** — message content lives
   in one JSONL file per session (codex/claude-code style): human-readable,
   greppable, copyable, and the database stays small no matter how much is
   chatted.
3. **High performance** — O(1) file appends, covering indexes for every hot
   query, integer times, single-writer WAL, no JSON scans on hot paths, and
   bounded renderer transcript reads even when a session contains very large
   message content.
4. **Extensible without migrations** where cheap (block vocabulary, JSONL line
   types, kv namespaces, `config_json` columns), **with migrations** where
   structural (new entities), versioned by `PRAGMA user_version`.

Project groups use the existing `kv` extension boundary rather than a new
relational schema. The host stores one JSON record per group in the
`projectGroups` namespace, shared memory in `projectGroupMemory`, and shared
instructions in `projectGroupInstructions`. The record contains the stable group
id, display name, ordered canonical roots, primary root, timestamps, and optional
`detachedPaths`. Removed roots without sessions stay in `detachedPaths` so an old
path project record is not recreated as a standalone legacy group. A removed root
with sessions is omitted from `detachedPaths` and remains readable as a standalone
legacy group; removing a root from group membership never deletes sessions or files.
Existing path projects are projected as legacy single-root groups at read time;
their path-scoped memory and filesystem instructions remain readable.
Replacing the sole root of a legacy or stored single-root group is an explicit
project relocation, not a detach, only when the old root no longer exists on
disk. The host retains the original project id and updates its canonical path
in the same transaction as the group edit, moves the old path's
`projectMemory` key and bound scheduled-task `workspacePath`, and absorbs only
an empty target project row. Existing chats and scheduled tasks therefore
retain their owner. A target that already owns chats, tasks, or memory blocks
the edit without changing either project. When the old root still exists, the
edit is an ordinary swap: the old project keeps its chats, tasks, and memory
and stays readable as a standalone project. The two-step repair (#1869) is
covered too: after the replacement was first saved next to the missing root,
an edit that leaves only the replacement relocates the missing root's project
onto it when exactly one removed root is missing on disk and owns chats, tasks,
or memory and the replacement's project owns none; the stored group id is kept.
Otherwise, and for removed roots that still exist, multi-root detachment keeps
the existing standalone-project behavior.
5. **Plan/Goal checkpoints are immutable host artifacts** with recorded path,
   hash, and size; the existing approval row also carries execution fields.
   Startup interruption is the process-epoch fence and no work is replayed.

### Delegation settlement snapshots

A completed `Task` tool call may still describe a running delegate. A later
terminal snapshot with the same session, message/call ID and delegation ID
replaces only that tool result and its display text. Existing metadata, message
order and index identity are preserved, including namespaced IDs after a
cross-session tool-call collision. A stale running replay, another delegation's
result or a later terminal replay cannot overwrite the settled snapshot. Other
duplicate appends retain their existing idempotent behavior. No schema migration
or transcript format change is required.

## 2. File layout

### User-selected storage location (issue #1213)

Settings → System → Storage can select an empty directory on a different
volume. A selected directory contains `data/` (the complete host/application
profile) and `browser/` (Chromium default and persistent plugin/browser session
state). The existing default directories remain unchanged until the user
explicitly migrates. Project files outside the application profile are not moved.

The original Electron `userData` directory remains the installation identity,
single-instance lock, and owner-only `storage-location.json` bootstrap anchor.
Chromium `sessionData` follows `browser/`; this preserves existing localStorage,
cookies, IndexedDB and persistent partition state by copying the complete old
profile. An explicit `PI_DESKTOP_DATA_DIR` still overrides the default and disables
settings-driven maintenance, since such profiles opt out of the installation lock.
A managed relaunch discards only the environment root published for child services
through the internal `--pi-managed-storage` argument before reacquiring the lock.
The location is machine-local and never part of cloud configuration sync.

Migration is cold: the accepted settings action journals pending work, then uses
existing ordered shutdown to settle turns/outbox and stop writers. The next launch
points Chromium `sessionData` at a temporary directory, then opens only a
sandboxed, nonpersistent maintenance window before importing the application
composition root. The default session initializes with that first window, so it
must not be inside a profile the job is about to copy or clean. It inventories bytes/files, checks free space, streams
the copy, preserves permissions and internal/external links, and SHA-256 verifies
both source and copied files. An interrupted copy may be retried only with its
matching ownership marker; nonempty/unrelated destinations and overlapping roots
are rejected. The stable installation lock prevents competing managed launches.

Filesystem maintenance uses Electron's `original-fs`: archives such as `app.asar`
inside session scratch or downloaded applications remain physical files, not
virtual directories. Their bytes and adjacent `.asar.unpacked` directories migrate
unchanged. Windows links are classified in one batch by their reparse-point
kind, preserving junctions as junctions and symbolic links as symbolic links.
For a symbolic link whose target exists, the target's kind determines whether
it is recreated as a directory or file link; for dangling or unavailable
targets, the link's own directory attribute determines that type. Internal
targets are relocated without requiring them to exist.
Windows absolute link targets are lexically normalized before creation and
verification, so trailing separators from junctions do not cause false failures. Copy
failures include the source and destination paths in the existing local error
detail. They never skip an entry or publish the destination as the active profile.

Confirming a directory selected in Settings creates it when it does not exist,
including missing parent directories. Overlap checks run before creating anything.
A first-install data root may be absent together with its parents; validation
resolves the nearest existing ancestor without creating an unused old profile.
This does not recreate an unavailable custom storage volume during startup.

Rust's offline `--relocate-data <old-root> <copied-root>` mode owns structured
path relocation in the copied SQLite index, transcripts/revisions/checkpoints,
outbox, installed plugin registry and agent capability metadata. It does not boot
RPC, upgrade schemas, recover turns, or sweep scratch or visualizations. It changes only known
path-bearing fields under the old root. External projects, dev/builtin plugins,
narrative text, commands, source code, secrets, and arbitrary plugin-private formats
are preserved. Credentials and their machine key migrate as bytes with their
permissions. SQLite ownership stays exclusively in Rust.

Relocated project database paths and project-memory/instruction keys retain the
repository's normalized project-path spelling. In particular, Windows migration
must not turn slash-normalized lookup keys into mixed-separator keys that make
existing project memory appear empty after reopening the Host.

Only after validation/relocation succeeds is the flushed bootstrap pointer
atomically replaced. Errors keep the old profile active and visible in settings;
retrying the same destination uses the failed job's ownership identity. A crash
before publication leaves pending work to recopy from the source. An unavailable
selected volume refuses startup rather than creating a blank profile elsewhere.
If the managed installation's default data root is missing, startup pauses before
loading app services and offers two recovery choices: create a fresh default data
root or select an existing PI-Desktop storage root. The selected location must
contain `data/pi.sqlite` or be the data directory containing `pi.sqlite`; its
pointer is written only after validation. A sibling `browser/` directory is used
when present, otherwise the installation's current browser root is retained.
Dismissal exits without changing the pointer or creating a profile. Missing custom
roots and pending cache/backup maintenance continue to refuse startup. A queued
migration may resume with an absent default data root only when its browser root
still exists, preserving first-install migration. An explicit `PI_DESKTOP_DATA_DIR`
remains outside this recovery flow.
Original directories remain explicit backups. Deleting these requires a separate
settings confirmation after checking new-location functionality, including plugins
that may own absolute references the host cannot safely rewrite. Backup cleanup
preflights every root and protects active storage and bootstrap/lock files.
The stable anchor retains Chromium's Windows `lockfile` alongside `Singleton*`
and `storage-location.json`; these installation files are also excluded from
browser-profile copies. Cleanup never releases the live single-instance lock.
The exclusion applies only to the browser root, not same-named nested user files
or files inside the host data root.
Retry after a partially completed cleanup tolerates already-absent old roots,
then clears the backup list only after the remaining cleanup succeeds.

Cache cleanup is a separate confirmed cold-restart operation. Its filesystem
allowlist is `cache/`, `plugins/cache/download/`, `plugins/cache/backup/`,
`openable-attachments/`, and Chromium's Cache/Code Cache/GPU/shader cache
folders in the default profile and persistent partitions. Intermediate or leaf
symlinks cannot redirect cleanup, even within the same profile. It never clears
cookies/localStorage/IndexedDB, transcripts, attachments, secrets, scratch,
review snapshots, plugin code/data, models, configuration, or logs. Partial cleanup
failure remains observable, retains active roots, and can be retried.


A packaged installation keeps this tree in `~/.pi-desktop`. A development build
keeps the same tree in `~/.pi-desktop-dev`, because a shipped app and a
`pnpm dev` host are two installations that have to run at the same time (D599,
ADR 0094). `PI_DESKTOP_DATA_DIR` replaces either root outright and is resolved
to an absolute path before it reaches host-core as a child-process variable.

```text
~/.pi-desktop/
 ├── pi.sqlite            # index database (WAL: + -wal/-shm) — host-core only
 ├── pi.sqlite.v6.bak     # archived pre-v7 database (D119 breaking reset)
 ├── pi.sqlite.v8.bak     # exact readable backup before v8→v15 destructive work
 ├── pi.sqlite.v9.bak     # exact readable backup before v9→v15 destructive work
 ├── pi.sqlite.v10.bak    # exact readable backup before v10→v15 destructive work
 ├── pi.sqlite.v<n>.bak   # database-only migration backup, named for the source schema
 ├── sessions/            # transcript file store (D119) — host-core only
│    ├── <sessionId>.jsonl           # live transcript (header + messages)
│    ├── <sessionId>.jsonl.layout    # disposable, versioned byte-offset cache
│    ├── <sessionId>.revisions.jsonl # regenerate branches, append-only
 │    └── <sessionId>.inflight.json   # streaming reply checkpoint (D299), transient
 ├── secrets/             # encrypted secret blobs + .machine-key (unchanged)
 ├── config-sync/         # encrypted sync base/pending bundles — host-core only
 ├── attachments/         # content-addressed blobs (sha256 name), refs from messages
 ├── plugins/             # code + data + registry.json (unchanged, spec 07-11)
 ├── logs/                # NDJSON app/<category>, host/<category>, agent/<category> logs
 ├── cache/               # disposable caches
 ├── crash-dumps/         # local Crashpad minidumps (never uploaded; D602)
 ├── crash-dumps.json     # last-reported dump mtime (best-effort marker)
 ├── review-changes/<sessionId>/<snapshotId>/
 │    ├── before          # bounded pre-tool bytes, when reversible
 │    └── meta.json       # path, hashes, diff state, and ownership
 ├── scratch/<sessionId>/ # per-session agent temp files (D114), including
 │                        # composer pasted files under pasted/ and replayed/
 │                        # image fallbacks — deleted
 │                        # with the session; startup sweep removes orphans
 │                        # and stale dirs
 └── visualizations/<sessionId>/ # inline visualization .html fragments (D671) —
                          # deleted with the session; startup sweep removes
                          # orphans only, never by age
```

One database file keeps cross-entity writes transactional (e.g. session +
turn + artifact in one commit). The DB stores **no large payloads**: message

turn + artifact in one commit). The DB stores **no large payloads**: message
content lives in `sessions/`, attachments and tool outputs beyond the limits
of [16-tool-result-limits](16-tool-result-limits.md) live on disk, referenced
by path/hash.

### 1.3 Portable configuration sync

Host Core stores S3 configuration at `configSyncS3/config` in the key-value
store. Credentials and the vault key use existing encrypted secret storage.
`config-sync/s3/<state-id>/base.bin` stores shared and observed baselines;
`pending.bin` and local recovery points are also authenticated encrypted
bundles replaced through temp-file rename. Connection or mode changes create
a fresh state ID. The legacy `configSync` namespace, old credentials and old
files are preserved, not migrated or deleted. Remote immutable objects remain
indefinitely; only the mode-specific history index is capped at 30 revisions.
This does not change the SQLite schema or transcript retention.

### 2.0 Message-owned review snapshots (ADR 0043)

Successful authorized `Write`/`Edit` tool results, including scratch,
visualization and approved external paths, carry the bounded
`details.review` record described in [03-tools-and-permissions](03-tools-and-permissions.md).
The transcript JSONL is the durable index for the visible card; the previous
bytes and hashes live outside the workspace in
`review-changes/<sessionId>/<snapshotId>/`. The host removes a session's
snapshot directory with `session.delete` and sweeps directories whose session
no longer exists at startup. A snapshot is never inferred from Git, so a later
commit does not remove historical review evidence.

Review rollback state is persisted as a small append-only `tool_review_state`
line (`messageId`, `snapshotId`, `state`) in the live transcript. It changes no
message position, `seq`, `turn_id`, search text, or message count. Readers apply
the latest state for the matching tool message and snapshot after decoding the
selected messages, including bounded windows and nested-tool navigation.
Repeated acknowledgements of the same state append nothing. Resolving the
target scans cached message identities and decodes only its record; historical bodies
are not materialized as a session-wide `UiMessage` array.

The transcript layout separately indexes state-line offsets. Its disposable
disk-cache version is 3; older caches are rebuilt from the JSONL source. A
deliberate rewrite or revision archive stores the effective state in its message
payload, so no mutation log is needed to restore that payload. The snapshot's
own metadata continues to guard repeated rollback. Older app versions that
ignore this additive line type can show the previous card state until it is
folded into a rewritten message; they still enforce the snapshot rollback guard.
No SQLite schema or RPC contract changes are involved.

### 2.1 Transcript files (D119)

`sessions/<sessionId>.jsonl` — first line is a session header, then one line
per message; `seq` is implied by line order:

```jsonl
{"type":"session","schema":2,"sessionId":"0b0e…","createdAt":"2026-07-26T09:00:00.000Z"}
{"type":"message","id":"m1","role":"user","createdAt":"…","blocks":[{"type":"text","text":"…"}]}
{"type":"message","id":"m2","role":"tool","toolName":"Write","blocks":[{"type":"tool_call","callId":"c1","args":{},"result":{},"status":"success"}]}
{"type":"message","id":"m3","role":"assistant","createdAt":"…","blocks":[{"type":"thinking","text":"…"},{"type":"text","text":"…"}],"meta":{"usage":{},"modelId":"…"}}
{"type":"tool_review_state","messageId":"m2","snapshotId":"snapshot-1","state":"rolledBack"}
{"type":"compaction","id":"cp1","summary":"…","firstKeptMessageId":"m2","throughMessageId":"m3","tokensBefore":917000,"retainedTail":[…],"providerId":"…","modelId":"…","createdAt":"…"}
```

Internal system-state rows use role `system`, empty visible content, and optional
`meta.modelSystem = { version: 1, messageJson, beforeMessageId?, afterMessageId? }`.
`messageJson` is validated JSON text of a Pi system message with sections and tool
schema deltas; executable functions are excluded. JSON text preserves section and schema key
order across Rust storage; parsing for validation never reserializes it. Stable row IDs make retries
idempotent. The anchors restore logical model order when a user row was already
persisted before its preceding declaration; a surviving following anchor takes
precedence, then a preceding anchor, then the record's continuation position.
Forks remap surviving anchor IDs. Normal system notices remain visible; internal
model-state rows do not produce transcript bubbles or search text.

Assistant rows may carry `meta.providerReplay = { version: 1, blocks: [...] }`
(#1972). Each block is `{ type: "thinking", length, signature?, redacted? }` or
`{ type: "text", length, signature? }` in content order; `length` counts UTF-16
units of that block's text inside the row's concatenated `thinking` or answer
text, which are not duplicated here. The signatures are the provider replay
data pi-ai keeps on content blocks (Anthropic thinking signatures and redacted
payloads, Responses reasoning items and message ids, Gemini thought signatures,
Completions reasoning field names). The field is written only when a block
carries one, is never rendered or searched, and needs no migration; older
builds ignore it. When a runtime is rebuilt from the transcript, the row's
blocks are restored with their signatures so the replayed request matches the
live one and keeps the provider prompt cache. If the stored lengths no longer
add up to the row's text, or the reasoning text was cleaned on replay, the row
falls back to the plain thinking-and-text rebuild.

`meta.providerReplay.toolCalls = [{ id, signature }]` keeps the signature a
provider put on a function call (Gemini `thoughtSignature`), keyed by the tool
call id. The calls are rebuilt from their tool rows, which carry the same id,
and get their signature back; this does not depend on the text lengths. A
call-only reply that carries such signatures is persisted even though it has no
text. pi-ai still drops a signature whose row came from a different provider or
model. A row whose serialized replay data exceeds 64 KiB is stored without it
and uses the plain rebuild, so opaque payloads cannot grow the transcript
without bound.

Compaction details may include one `systemMessageJson` checkpoint. It replaces old
system updates in the retained tail and is restored before the summary. These
optional metadata fields use the existing JSONL/SQLite index and require no
schema migration. Old sessions remain readable; their first continuation records
a new baseline. Older app versions ignore the metadata and reconstruct their
usual current prompt, so downgrade does not promise the same cache prefix.

`sessions/<sessionId>.inflight.json` — the assistant reply currently
streaming in the session, as one `{ schema, sessionId, turnId, savedAt,
message }` object that host-core replaces atomically (temp + rename) on every
`session.saveInflightMessage` (D299). Electron main sends a checkpoint at most
every 1.5 s while `message_update` events carry visible text, so a quit or
crash mid-reply loses at most the last interval of output instead of the whole
reply. The file is transient: the final row's `session.appendMessage` with the
same id removes it; a `completed`/`error` turn end removes it only when that
id is already indexed (D327); and the boot sweep plus a sidecar-loss turn
end (`recoverInflight`) promote a leftover whose final row never landed —
as `complete` when the turn already completed, otherwise as an `aborted`
assistant message under its turn. It is never appended to, never read by the sidecar, and never
mirrored into SQLite; a late checkpoint for an id that is already indexed is
dropped. Delegate replies are not checkpointed.

`sessions/<sessionId>.revisions.jsonl` — append-only, one line per archived
regenerate branch; the *active* flag lives only in the DB index so switching
revisions never rewrites this file:

```jsonl
{"type":"revision","rootUserId":"u1","revisionIndex":1,"createdAt":"…","messages":[…message records…],"turns":{"<messageId>":"<turnId>"}}
{"type":"revision_live","rootUserId":"u2","revisionIndex":2,"createdAt":"…"}
```

A branch is the transcript suffix rooted at its user turn, so a branch that is
**still live** is byte-identical to content the transcript already stores. That
branch gets a `revision_live` line: identity only, no `messages` payload, with
the reader resolving the branch against the transcript. Storing the suffix
instead is what made this file grow quadratically — a measured session wrote
107 MB to hold 16 MB of unique content, because every finished turn rewrote a
tail that had grown since the turn before. `revision` stays the line for a
branch that has **left** the transcript, and it is the only line kind a legacy
file contains.

A reference line is constant-sized (99 bytes for a UUID family in a measured
session) and does not grow with the branch it names. It deliberately omits the
`turns` map a stored branch carries: that map exists for messages a restore has
to re-attach after they left the index, and a live branch's messages *are* the
session's index rows, so a restore reads their turns from the index. A copy here
would put one entry per branch message on every finished turn — measured at 197
bytes on the first turn and 1943 by the fortieth, which is the same quadratic
growth this line kind exists to remove.

Rules:

- `blocks` is the canonical block vocabulary (§4.7) — not the UiMessage
  projection. `meta` is the parsed metadata object (usage / modelId /
  providerId / status / error / revision fields).
- Timestamps in files are RFC3339 wire spellings (readability); the DB index
  keeps integer ms.
- Readers skip unknown `type` lines and a torn trailing line: new line kinds
  need no migration, and a crash mid-append cannot poison the file.
- A `revision_live` line is meaningful only while its branch is the live
  transcript suffix. Three writers keep that true: `archive_live_branch`
  (revision switch) and `archive_discarded_regenerate_branch` (regenerate,
  edit) each write the full `revision` line *before* the rewrite that stops
  holding the branch, and `archive_dropped_live_branches` — reached through
  `replace_messages` — does the same when a rewrite deletes the root turn
  itself (message delete, smart Stop). A branch that is no longer live
  therefore always ends with a stored payload, and a reader only ever resolves
  a reference for the branch that is live right now. A new path that drops a
  branch from the transcript without archiving it first would strand that
  branch's reference line.
- `compaction` is a model-context checkpoint, not a message — but it is
  rendered, as a divider row rather than a chat bubble (D203). Readers return
  every message unchanged and separately return **every** still-valid
  checkpoint, oldest first; the newest is the active one and the whole chain is
  what the transcript draws its rows from, so a checkpoint outlives the
  compaction that produced it. A record whose `throughMessageId` anchor no
  longer exists is dropped, per record, on read and on fork.
  `throughMessageId` is the durable transcript boundary;
  `firstKeptMessageId` and `retainedTail` reproduce the summary + applicable
  context after restart. By default `retainedTail` holds at most the latest user
  message for an active turn; a completed-turn checkpoint has an empty tail.
  `details.retainedTailShape = "codex-users-v1"` instead preserves an ordered,
  bounded list of text-only user messages before the summary in either mode. The
  `details.retainedTailMode` value (`active_turn` or `completed_turn`) preserves
  that boundary, while legacy records are normalized to their latest user
  message. When the bound model requires DeepSeek-style reasoning replay,
  `details.retainedReasoning` may hold a bounded list of prior thinking turns
  (text + thinking only) so post-compaction Completions requests can echo
  usable reasoning without restoring tool-call pairs (ADR 0256 / #296). Only
  completed turns are harvested: an `error`, `aborted`, or `deferred` assistant
  is left out, as it is from the rebuilt context. If the active message crossed the retention limit it is stored in
  marked, truncated form; the original message lines stay complete and
  authoritative for UI/diagnostics. Existing `details.fallback = "retained_tail"`
  records remain readable. Failed compactions append no checkpoint. `details` also
  carries the checkpoint generation and the compaction family, both opaque to
  the host.
- Writers append with flush + fsync (message durability ≈ WAL
  `synchronous=NORMAL`); full transcript rewrites (regenerate/edit, revision
  switch, import) go through a sibling temp file + atomic rename. A normal
  context checkpoint is one appended line and never rewrites visible messages.
  A rewrite carries forward every checkpoint that is still valid against the
  rewritten messages, not just the newest one.
- Ordering: the file is written **before** the DB index transaction. A crash
  between the two costs one derived index row — never content — and the next
  full rewrite self-heals; transcript reads dedupe repeated message ids
  keep-last.
- Transcript files are user data: removed only when their session is deleted,
  never by an age or orphan sweep (unlike `scratch/`).

## 3. Connection bootstrap

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;      -- durable enough under WAL; app-crash safe
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;       -- 16 MB page cache
PRAGMA trusted_schema = ON;       -- required by the FTS triggers (§4.8); the DB
                                  -- is app-owned at a fixed path, never an
                                  -- untrusted input, so schema trust is safe
PRAGMA auto_vacuum = INCREMENTAL; -- set at creation, before any table
```

- `PRAGMA user_version` is the schema authority; the current target is `45`.
  The v1 `meta` table is gone.
- host-core is the **single writer**; statements use `prepare_cached`; every
  multi-row write runs in one transaction.
- Boot maintenance runs before RPC service: one transaction marks every
  `plan_approvals` row with `status='pending'` as `interrupted` and every row
  with `execution_state IN ('queued', 'running')` as `interrupted`; it also
  aborts running turns and appends the recovery audit records. No process epoch
is serialized. An already-approved queued/running Plan/Goal interruption leaves
  `sessions.mode = 'agent'`. The transaction then proceeds to the normal
  `PRAGMA incremental_vacuum` and audit retention pruning (§9).

## 4. Schema

### 4.1 kv — namespaced configuration

Replaces v1 `settings` + `meta`, and hosts plugin settings (spec 07-11 §5).

```sql
CREATE TABLE kv (
  ns         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
) WITHOUT ROWID;
```

| ns | contents |
|---|---|
| `app` | the settings blob (`settings.get/set`), `currentProjectId`. Optional `networkProxy` (`mode`/`url`/`bypass`) is a JSON field in that blob: `url`/`bypass` survive a switch to System or Direct and are applied only in Custom mode (issue #1541); no schema version bump (D340) |
| `ui` | non-critical UI state the renderer asks the host to keep |
| `cache` | model-refresh stamps, recent model refs (spec 13 §3) |
| `plugin:<id>` | per-plugin settings; uninstall = `DELETE WHERE ns = ?` |
| `projectMemory` | durable user-authored context keyed by canonical project path; structured values contain `format: "entries-v1"`, visual `entries`, derived `content`, and `updatedAt` |

The app settings JSON optionally stores `showThinking` (boolean) for transcript
reasoning visibility. It is a portable application preference and synchronizes
across devices like the legacy field. Missing values fall back to the legacy
`thinkingDisplayMode` field (`compact` hides, `detailed`/unknown/absent shows),
which is retained only for persisted-settings compatibility and as that
fallback.

Settings reads omit `radialMenu`, `sidebarRunningRail`,
`sidebarRecentSessionsFoldable`, `autoCollapseSettledGroups`, `smoothStreaming`,
`scheduledTasksEnabled` and `recentSessionsPageSize`. Writes containing these keys or the retired `flat`
layout are rejected before mutation. Other saved fields survive upgrades;
no database schema change or eager rewrite is needed.

The app settings JSON also optionally stores `transcriptDisplayMode`
(`command-first` | `fully-folded`) for transcript process grouping:
`command-first` renders `Bash`/run rows
as standalone rows beside activity groups, and `fully-folded` keeps each command
inside the group around it. Missing, legacy `flat` or unknown values normalize to
`fully-folded` on settings reads and when capturing or applying synced settings. It is
a portable application preference and changes presentation only. The deprecated
`keepCommandsExpanded` boolean is retained only for persisted-settings
compatibility; it is no longer exposed in Settings and no longer read for
rendering. These additive display preferences neither rewrite stored reasoning
nor change the database schema.

The settings blob may still contain legacy prompt-enhancement keys from an
earlier release. They are retained for rollback and downgrade compatibility,
but the host no longer reads or writes them as active preferences. When the
user installs and grants the standalone `pi.prompt-enhancement` plugin, Electron
copies valid legacy values into that plugin's private settings once (see
`04-ux/12-prompt-enhancement.md`). The migration marker is also stored in the
plugin's private data directory; the host settings schema does not change.

New config domains (e.g. MCP servers) start as a namespace; they graduate to
tables only when they need relations or indexes.

#### Renderer review display preference

The native Review context-line choice is stored as `1`, `3` or `5` under
renderer localStorage key `pi.desktop.reviewContextLines`. It is shared across
conversations and projects in the same application profile, survives panel and
application reopening, and is not synchronized across devices. Missing, invalid
or unreadable values fall back to 3; failed writes do not block the current
view. Reading the preference does not rewrite storage. This presentation-only
key does not change database schemas, transcript evidence or saved context hunks.

#### Renderer sidebar preferences (D093)

Sidebar organization is non-authoritative presentation state. Main keeps an
atomic `sidebar-preferences.json` backup in the selected app data root;
renderer localStorage key `pi.desktop.sidebarPreferences` supplies first paint.
See [sidebar layout recovery](../../adr/sidebar-layout-recovery.md).

```ts
type SidebarPreferences = {
  sessionMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectMeta: Record<string, {
    pinned?: boolean;
    archived?: boolean;
    collapsed?: boolean;
    order?: number; // renderer-local manual order
  }>;
  projectSort: "recent" | "created" | "oldest" | "name" | "manual";
  sessionView: {
    sort: "recent" | "created" | "oldest" | "name" | "manual";
    archived: boolean;
  };
  openProjectPaths: string[];
};
```

- Project keys and retained paths use normalized full paths; session keys use
  durable session ids. Duplicate/slash-variant paths are discarded on load.
- `projectSort: "manual"` and `projectMeta[*].order` store renderer-local
  project presentation order. Dragging a project title or using ArrowUp
  and ArrowDown on that title writes contiguous order values for the visible normalized paths.
  Missing or invalid values fall back to stable path order; pinned and archived
  priority remains applied before manual order. Session `manual`/`order` remain
  compatibility fields and are not exposed by the sidebar.
- Restore the application backup before bootstrap persists the selected Project.
  Without a backup, migrate a valid legacy cache, including an explicitly empty
  tab list. Only if neither copy is valid, recover registered Projects from
  `projects.list`. Existing valid layouts never reopen intentionally closed tabs.
- An unreadable backup must not be replaced with empty startup state; a failed
  catalog read must not persist an empty recovery result. Writes are limited to
  2 MiB, flushed and atomically renamed through dedicated trusted-Main-frame IPC.
  Project/Session/Workspace authority remains with Rust. Offline storage
  relocation remaps internal retained paths and Project metadata keys while
  preserving external Projects and display labels.
- The record never contains transcript content, tool arguments, provider
  configuration, or secrets. Clearing it changes presentation only.
- `openProjectPaths` retains sidebar tabs. The selected workspace remains
  host-owned `kv(app, currentProjectId)` and is restored through
  `workspace.get`; the renderer does not persist a competing active path.

### 4.2 projects — places work happens

Replaces the v1 `workspace` singleton. Feeds the Settings Project archive index
(D066/D133), sidebar group-by-project (benchmark §3.8), and future per-project
defaults.

```sql
CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL
);
```

- Rows are auto-upserted by path whenever a workspace is opened, a session is
  created with a project path, or an import references one.
- Project paths are trimmed, separators are normalized to `/`, and trailing
  separators are removed before the unique-path upsert. Imports therefore
  materialize one durable logical project directory per distinct path.
- `projects.list` is the Project archive index source of truth. Renderer
  preferences may hide an archived project from the default sidebar, but cannot
  remove or hide its durable Projects-index row.
- A project row is a logical index entry. Import never creates an operating
  system directory: historical paths may be missing, remote, or read-only.
- The *current* visible workspace is `kv(app, currentProjectId)` — no singleton
  table, no partial-unique flag. Retained tabs do not add more current-project
  fields.
- Project memory is host-owned in `kv(ns='projectMemory', key=<canonical path>)`
  rather than renderer preferences. It is independent for every project path,
  capped at 32 KiB, and is loaded by Electron main when a project session
  starts. Visual entries are normalized and rendered to plain `content` for
  the runtime; legacy plain-text values remain readable and are shown as one
  untitled entry when opened in the editor. The runtime labels it as
  user-provided context so it cannot become a replacement for safety, tool, or
  collaboration rules.

### 4.3 providers

Same role as v1; `headers_json` + `compatibility_json` collapse into one
extensible `config_json` (shape per [12-provider-config-schema](12-provider-config-schema.md)).

```sql
CREATE TABLE providers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  vendor_key       TEXT NOT NULL DEFAULT 'custom',
  type             TEXT NOT NULL DEFAULT 'openai_compatible',
  protocol         TEXT NOT NULL DEFAULT 'openai_compatible',
  api_style        TEXT,
  auth_kind        TEXT NOT NULL DEFAULT 'api_key_and_base_url',
  base_url         TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  secret_ref       TEXT,
  default_model_id TEXT,
  config_json      TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  -- Owning plugin id for a row a plugin declared in `contributes.providers`
  -- (schema v17, ADR 0259). NULL is a user-owned row: the plugin refreshes its
  -- own fields on every load, while the user path may edit or delete only the
  -- rows it owns.
  owner_plugin_id  TEXT
);
CREATE INDEX idx_providers_owner ON providers(owner_plugin_id)
  WHERE owner_plugin_id IS NOT NULL;
```

### 4.4 models — catalog cache

Implements [13-model-catalog-and-selection](13-model-catalog-and-selection.md)
(v1's dead `provider_models` never did).

```sql
CREATE TABLE models (
  provider_id       TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'user',  -- bundled | discovered | user
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  context_window    INTEGER,
  reported_context_window INTEGER,
  max_output_tokens INTEGER,
  deprecated        INTEGER NOT NULL DEFAULT 0,
  discovery_state   TEXT CHECK (discovery_state IN ('published', 'unlisted')),
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
) WITHOUT ROWID;
```

Refresh (spec 13 §6/§9) upserts `discovered` rows and **never overwrites
`source='user'`** rows. Recent-model MRU stays in `kv(cache)` — it is a
bounded display list, not relational data.

Schema v34 adds nullable `models.reported_context_window` for a limit explicitly
reported by the endpoint. The backed-up migration preserves the display cache
and leaves the new field unknown until the next successful discovery refresh.

Schema v25 adds nullable `discovery_state`, distinct from metadata deprecation.
The v24 upgrade backs up first, adds the field transactionally, and marks
existing discovered rows as past publication evidence. User-owned rows remain
unknown. No provider configuration, credentials, sessions, or turns are changed.
Configured missing rows retain an `unlisted` marker across restart; an endpoint
change clears it. Older apps refuse the newer schema rather than interpreting
it incorrectly; rollback requires the pre-migration backup.

### 4.5 sessions

```sql
CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider_id TEXT,                            -- loose ref, see below
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',   -- Host-validated builtin or custom id
  title_source TEXT NOT NULL DEFAULT 'legacy'  -- legacy | default | manual | generated
               CHECK (title_source IN ('legacy', 'default', 'manual', 'generated')),
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  permission_mode TEXT NOT NULL DEFAULT 'inherit' -- D115: inherit follows settings
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  fast_mode   INTEGER NOT NULL DEFAULT 0       -- ADR 0334: session /fast switch
               CHECK (fast_mode IN (0, 1)),
  mode_snapshot_hash TEXT,                    -- nullable definition snapshot hash
  source      TEXT,                            -- import origin: claude-code | codex | opencode | pi
  deleted_at  INTEGER,                         -- plugin trash marker; null means active
  pinned      INTEGER NOT NULL DEFAULT 0,
  last_seq    INTEGER NOT NULL DEFAULT 0,      -- current message count / ordinal allocator
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_updated_id ON sessions(updated_at DESC, id DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;
```

Plugin imports add a host-owned origin sidecar. It is deliberately separate
from the core session identity and scopes every plugin read/write to the
`plugin_id` that created the row:

```sql
CREATE TABLE session_import_origins (
  plugin_id    TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  source_label TEXT,
  origin_json  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE(plugin_id, source_id, external_id)
);
CREATE INDEX idx_session_import_origins_plugin
  ON session_import_origins(plugin_id, source_id, created_at DESC);
```

- `provider_id`/`model_id` are **loose references** (no FK), like on `turns`:
  selection is `(providerId, modelId)` per spec 13 with custom ids always
  allowed, and built-in runtimes (e.g. `pi`) never exist in `providers`.
- `thinking_level` is the durable session selector. New and v2-migrated
  sessions default to `off`; capability resolution may clamp the effective
  request without rewriting the stored preference. Schema v19 adds `omit`
  (ADR 0295): send no thinking override. Existing rows keep their stored
  canonical values.

- `project_id` normalizes v1's free-text `project_path` (grouping, badges,
  hover-`+` new-session-in-project all become indexed lookups).
- `last_seq` is exposed as `SessionSummary.messageCount`. Appends allocate the
  next ordinal and full transcript rewrites reseat it to the current message
  count, so zero is the durable empty-session predicate.
- `title` is user-visible session metadata. The `session.rename` boundary trims
  and validates it to 1–80 Unicode code points before persisting it. A manual
  rename does not update `updated_at`, so changing a label cannot reorder
  recent activity; transcript rows, message count, and session state remain
  unchanged.
- `title_source` records `legacy`, `default`, `manual`, or `generated`. The
  v22→v23 migration leaves pre-existing titles as `legacy`; new session creation
  and manual rename write the corresponding source. `default` means "not chosen
  by the user and still replaceable": it covers a new session's placeholder and
  the deterministic
  first-prompt fallback, which host-core writes only while the stored title is
  still a recognized placeholder. A placeholder is recognized in every shipped
  locale, because the renderer writes its localized `chat.untitledTask` label
  when it creates a session; recognition trims and lowercases the stored title
  against the placeholder set. Schema v23 retains pre-existing v22 titles as
  `legacy` to protect them from automatic replacement, because historical
  sessions lack provenance to distinguish an untouched placeholder from a
  deliberate rename to the same text. Existing v23/v24 rows are not reclassified.
  The standalone title plugin can read first-turn text only while `default`,
  and writes using exact-title
  compare-and-set, so a manual rename wins a race.
- Import binds every non-empty normalized `projectPath` to `project_id`;
  path-less imports remain `NULL`. Re-importing a deterministic session id
  creates neither another session nor another project row.
- The schema `pinned` column is retained for project-index ordering and
  migration compatibility. D093 sidebar pin/archive/collapse state is the
  renderer preference overlay and does not require a schema migration. No
  `status` column: live running/waiting state is runtime truth, not durable
  truth; badge data comes from the latest `turns` row (§4.6) plus in-memory
  state.
- `source` + deterministic imported ids keep re-imports idempotent and let the
  UI badge imported sessions.
- `deleted_at` is a host timestamp used by the plugin `trash` operation. A
  trashed plugin session is hidden from normal session lists and plugin reads,
  but its transcript and origin remain until the owning plugin purges it. Core
  session deletion cascades the sidecar; purging also removes transcript files.
- `session_import_origins` stores the plugin/source/external idempotency key and
  the original `projectPath`, `modelId`, and `providerId` as history JSON. Those
  values never become active session bindings for plugin imports. A plugin may
  explicitly supply a host-created `projectId`; only that id becomes the active
  `project_id`, while the historical fields remain unchanged.
- `project_id` is also the tool-root authority for that session. Switching the
  visible workspace cannot redirect an in-flight or later tool call belonging
  to a different session.
- Forking a session copies its current active transcript into a new session
  row while retaining the exact `project_id`, provider/model, mode, thinking,
  and permission configuration. No parent/child column is stored: the result
  is an independent session, not a durable navigation tree.
- `mode_snapshot_hash` stores the session's selected definition snapshot, if
  any. An existing staged run keeps its own `mode_runs.snapshot_hash` even if
  the session selection changes.
- `mode` is the authoritative operating mode. `plan` and `goal` mean the same pi
  Agent is negotiating a contract of that kind; neither ever selects another
  runtime. A live `pending` row
  in `plan_approvals` projects `awaiting_approval`; `execution_state` values
  `queued`/`running` project post-approval execution. Otherwise a Plan or Goal
  session is `planning` when its
  Agent is active or ready. The row's `kind` is what tells the two apart, since
  the projected state is shared. Terminal approval rows are historical
  durable records, not renderer gates; reject, expiry, or pending interruption
  returns live planning to editable state. The renderer may retain the latest
  proposal/execution snapshot per session only for its current lifetime from
  live Host events; `plans.pending` rehydrates only pending rows.
- New sessions default to `agent`. Imported legacy `chat` values are normalized
  to `plan`; forked sessions copy the durable mode but never copy pending,
  queued, or running approval rows.
- A message-scoped fork copies only the canonical prefix through the selected
  message. Assistant Edit uses that child and records the original/edited
  response tails in the child's existing `message_revisions` store; the source
  transcript and source revisions are never rewritten.
- Forks copy existing referenced files from `scratch/<sourceId>/pasted/` to
  `scratch/<childId>/pasted/` and rewrite message/checkpoint paths before
  indexing. Source deletion cannot remove the child copies. Unreferenced files,
  later-message inputs outside a bounded fork, and other scratch outputs are
  excluded. Missing expired inputs stay missing; no cross-session read grant
  is added. Handled fork failures remove copied inputs and child transcripts.
- Forks copy only the `visualizations/<sourceId>/` fragments the copied
  transcript references into `visualizations/<childId>/` and rewrite those
  `::visualize` paths; unreferenced fragments stay behind. Cards always load
  from the owning session's directory, so deleting the source session does not
  affect the fork (D671).
  Reference identity is the source session and file name, independent of the
  old absolute data prefix, JSON escaping, or canonical alias spelling.
  Relocating the data directory before forking must retain those child copies.
  Cleanup and copying refuse redirected visualization base/session directories.

### 4.5a Derived context strategy cache (official v39, integrated v45)

The global choice lives only in the `app` settings blob. The v45 migration
preserves an existing official cache and otherwise creates the empty
`context_strategy_cache` table and invalidation triggers without modifying
transcripts. Its key is `(session_id, plugin_id, strategy_id, api_version)`;
`revision` is an opaque compare-and-swap token and `payload` is a bounded
JSON string map. A write must also match the captured transcript layout
lineage. A missing or unverifiable transcript cannot issue a strategy snapshot;
the first prompt persists history before projection. Appending messages to the
same transcript preserves the captured prefix; rewriting it invalidates
pending writes. Index rebuilds may evict derived
state. Deleting messages, changing a user message's text or changing roles
invalidates the session's cache. Session deletion cascades. A fork has its own
empty namespace. Disabling a plugin preserves the cache; uninstall clears it
before removing the registry entry, so a failed cleanup blocks uninstall.
Bundled plugins are rejected before eviction. Once removal starts, a later
registry save failure does not restore derived state: the registry may already
have changed, and a reinstall must not inherit the previous plugin's notes.

Canonical history replacements (including deletion, truncation and revision
switches) and unindexed replay repairs commit cache eviction before modifying
the transcript. Eviction failure prevents the rewrite. Index triggers remain
a backstop, not the sole guard: a crash or failed index transaction after the
file replacement must not resurrect state derived from removed content.

Manual compression sends staged state separately from the checkpoint. The
host validates ownership and revision under the session write lock, then holds
the SQLite write uncommitted until the transcript append has synced. An append
failure rolls back the cache. Each opaque revision includes the number of
checkpoint records in the append-only layout. A staged checkpoint write targets
the next generation. A read-only manual plan advances only its own matching
revision in the same transaction, without replacing the payload or reviving
an expired row. A crash after sync but before SQLite commit can leave the
previous row on disk, but reads treat mismatched generations as empty and
reject stale writes, even after restart. Other strategies' older cache entries
expire at the boundary. Only the transcript is authoritative.

### 4.6 turns — one row per agent run

The persistence half of [10-session-state-machine](10-session-state-machine.md)
(`turn_runs` in the old logical model), and the rollup point for usage/cost.

```sql
CREATE TABLE turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'running', -- running | completed | aborted | error
  provider_id   TEXT,                            -- snapshot at run time, no FK
  model_id      TEXT,                            -- snapshot at run time
  error_code    TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json    TEXT,                            -- full provider usage (cached breakdown, …)
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER,
  permission_ceiling TEXT CHECK (permission_ceiling IN ('ask', 'accept-edits', 'auto'))
);
CREATE INDEX idx_turns_session ON turns(session_id, started_at DESC);
CREATE INDEX idx_turns_ended_at ON turns(ended_at DESC);
```

`permission_ceiling` (schema v35) is the remote permission ceiling a turn was
admitted under (remote-control security §4.3), written by `session.beginTurn`
when its caller passes `permissionCeiling`. Every tool decision that names the
turn, or that names none while the turn is the session's running turn, uses the
stricter of the current session mode and this ceiling. The row keeps it after
the turn ends so delegated work started by the turn stays bound. NULL means no
ceiling. A ceiling that cannot be recorded ends the new turn with
`PERMISSION_CEILING_UNAVAILABLE` and the turn never runs.

### 4.6a plan_approvals — immutable checkpoint and execution fields (schema v11)

The host writes each submitted Markdown snapshot to a new unique file under the
proposal kind's directory: `<workspaceRoot>/.pi/plan/` for a plan and
`<workspaceRoot>/.pi/goal/` for a goal. The existing `plan_approvals` row stores
the kind, the structured title/question, artifact metadata, and post-approval
execution descriptor. The file path is relative to the session workspace and
always has the form `.pi/<kind>/<unique-name>.md`. One table serves both kinds
(D198), so the single-pending-approval invariant, the execution queue, and every
index are shared rather than duplicated.

```sql
CREATE TABLE plan_approvals (
  request_id               TEXT PRIMARY KEY,
  session_id               TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id                  TEXT NOT NULL,
  tool_call_id             TEXT NOT NULL UNIQUE,
  kind                     TEXT NOT NULL DEFAULT 'plan'
                             CHECK (kind IN ('plan', 'goal')),
  plan_json                TEXT NOT NULL, -- exact submitted Markdown snapshot
  title                    TEXT NOT NULL DEFAULT '',
  question                 TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected',
    'expired', 'interrupted'
  )),
  action                   TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
  target_permission_mode  TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
  feedback                 TEXT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  expires_at               INTEGER,
  resolved_at              INTEGER,
  error_code               TEXT,
  artifact_relative_path   TEXT,
  artifact_sha256          TEXT,
  artifact_size_bytes      INTEGER,
  version                  INTEGER NOT NULL DEFAULT 1,
  execution_id             TEXT UNIQUE,
  execution_state          TEXT CHECK (execution_state IN (
    'queued', 'running', 'completed', 'interrupted'
  ))
);
CREATE INDEX idx_plan_approvals_session
  ON plan_approvals(session_id, created_at DESC);
CREATE INDEX idx_plan_approvals_pending
  ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX idx_plan_approvals_one_pending_session
  ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX idx_plan_approvals_execution_queue
  ON plan_approvals(execution_state, created_at DESC)
  WHERE execution_state IN ('queued', 'running');
CREATE INDEX idx_plan_approvals_execution_id
  ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;
```

`plan_json` is the exact Markdown snapshot kept for the approval/execution
record; it is not a canonical wrapper. `title` and `question` are separate
structured fields. Each artifact file is immutable and unique, so a later
Plan submission creates a new snapshot/approval row and never replaces an
earlier file. Goal rows here are legacy records, not the current staged runs.
Hash and byte size authenticate the file before approval, but the
approval UI may simply open the relative path.

Approval changes `status` to `approved`, sets `execution_id` and
`execution_state = 'queued'`, updates `sessions.mode` to `agent`, and stores
the explicit permission mode in one transaction. Reject/expiry leave the
session in its contract mode — Plan stays Plan and Goal stays Goal — and close
the active gate; a later prompt can create a new pending row. The new protocol
has no request-changes action; compatibility columns remain for older records.

At startup, before serving RPC, one transaction changes every `pending` row to
`interrupted` and every `queued` or `running` execution state to `interrupted`.
The associated running turn is aborted. There is no serialized process-epoch
column and no replay. A pending interruption leaves the session in its contract
mode, while an already-approved queued/running interruption leaves it Agent.
Renderer reload
within the same host can list the pending row and its original `expires_at`;
`plans.pending` returns no terminal rows, so rejected, expired, approved,
completed, and interrupted cards are not rehydrated.

Serves: mid-session model switches (Desktop next normal request, spec 13 §4), the
per-message cost chip's session rollup (benchmark §3.2), failed/aborted badges
(§3.8), and retry lineage.

### 4.6b turn_queue — Host-owned turn queue (introduced in schema v15)

```sql
CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  session_message_id TEXT,
  user_message_id TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  voice_origin_json TEXT,
  created_at       INTEGER NOT NULL,
  start_goal       INTEGER NOT NULL DEFAULT 0 CHECK (start_goal IN (0, 1)),
  queued_mode_id   TEXT,
  queued_staged    INTEGER,
  permission_ceiling TEXT CHECK (permission_ceiling IN ('ask', 'accept-edits', 'auto'))
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

- One row per prompt admitted behind an active turn (D375 / ADR 0213). The
  headless Agent Host module is the only writer through `session.queuePush`,
  `session.queueList`, `session.queueRemove`, `session.queuePrioritize`, and
  `session.queueReorder`; the store never starts a turn.
- `position` is per session and only grows, so a removed entry never
  reorders the rest. `principal` plus `idempotency_key` make a retried push
  return the same row; a reused key with a different `input_hash` fails with
  `IDEMPOTENCY_CONFLICT`. A session holds at most ten entries.
- `priority` (schema v18, ADR 0265) is `NULL` until the entry is promoted with
  "send now"; a promotion writes `MAX(priority) + 1` inside the session, so
  promoted entries are delivered first in click order and the remaining entries
  keep their `position` order. `queueReorder` swaps two adjacent non-promoted
  `position` values and refuses a promoted entry.
- `user_message_id` and `voice_origin_json` (schema v20) retain the stable
  user-message identity and optional Live Voice operation provenance across
  restart. They are metadata only: queue recovery still does not replay work.
- `queued_mode_id` and `queued_staged` preserve the selected mode ID and its
  stage-transition classification for Desktop input. Legacy rows remain null;
  no mode is inferred by migration. At most one staged input may wait per session.
- `attachments_json` keeps the prompt's attachment references; bytes stay in
  the session scratch or project root like any other prompt attachment.
- After a restart the module lists every entry, holds each session's queue
  until a controller attaches, and drains one entry after the active turn's
  terminal event. Deleting the session cascades to its entries.

**Session Todo checklist — schema v21**

```sql
CREATE TABLE session_todo (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0 AND position < 50),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, position)
);
```

`sessions.todo_revision` and `sessions.todo_updated_at` retain ordering metadata
even when the checklist is empty. A host transaction updates those fields,
deletes the prior rows, and inserts the normalized replacement. The revision
advances for every successful write, including a clear. A unique partial
`in_progress` index enforces the single active item invariant at the database
boundary. Forks begin with revision zero and no rows; session deletion cascades
the rows.

The row content is bounded at 500 Unicode scalar values, contains no NUL, and
is trimmed before storage. TodoWrite is the only writer; renderer and sidecar
code access this state through host RPC.

### 4.6c session collaboration ledger — Host-owned delivery state (schema v16; batching v36)

```sql
CREATE TABLE session_collaboration_links (
  session_id            TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  created_by_session_id TEXT NOT NULL,
  plugin_id             TEXT NOT NULL,
  created_at            INTEGER NOT NULL
);

CREATE TABLE session_collaboration_messages (
  id                    TEXT PRIMARY KEY,
  plugin_id             TEXT NOT NULL,
  source_session_id     TEXT NOT NULL,
  source_title          TEXT NOT NULL,
  target_session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target_title          TEXT NOT NULL,
  kind                  TEXT NOT NULL CHECK(kind IN ('task', 'message', 'completion')),
  content               TEXT NOT NULL,
  status                TEXT NOT NULL CHECK(status IN
    ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  notify_on_completion  INTEGER NOT NULL DEFAULT 0,
  turn_id               TEXT REFERENCES turns(id) ON DELETE SET NULL,
  reply_to_message_id   TEXT,
  idempotency_key       TEXT NOT NULL,
  remaining_hops        INTEGER NOT NULL,
  permission_ceiling    TEXT NOT NULL CHECK(permission_ceiling IN
    ('ask', 'accept-edits', 'auto')),
  result                TEXT,
  error                 TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE(plugin_id, source_session_id, idempotency_key)
);

CREATE TABLE completion_batch_members (
  arrival INTEGER PRIMARY KEY,
  receipt_id TEXT NOT NULL UNIQUE REFERENCES session_collaboration_messages(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_collaboration_single_turn ON session_collaboration_messages(turn_id)
  WHERE turn_id IS NOT NULL AND kind <> 'completion';
CREATE UNIQUE INDEX idx_session_collaboration_receipt
  ON session_collaboration_messages(reply_to_message_id)
  WHERE kind = 'completion';
```

- The ledger is the authoritative identity and lifecycle record for a
  plugin-mediated delivery. `source_session_id` and `target_session_id` are
  real durable Session IDs; titles are display snapshots only. `turn_id` is
  assigned when the target actually begins the delivery, not when a plugin
  creates the record.
  `source_session_id` deliberately has no foreign key, unlike
  `target_session_id`, which cascades, so a delivery record and its completion
  receipt outlive a deleted sender. Read projections therefore report such
  references with `available: false` instead of dropping the row.
- `turn_queue.session_message_id` binds a queued Agent Host admission to its
  ledger row or stable completion batch key. A retry with the same `(plugin_id, source_session_id,
  idempotency_key)` returns the original delivery; changing its target, body,
  kind, or callback flag fails with `IDEMPOTENCY_CONFLICT`.
- A callback is a `kind = 'completion'` row with
  `reply_to_message_id` pointing at the original delivery. The partial unique
  index and the host settlement transaction make callback creation
  at-most-once. Callback bodies contain a bounded result/error projection; the
  original target transcript remains the full source of truth.
  Compatible, unclaimed callbacks to the same target can share a queue entry
  and a turn. Membership records preserve each receipt's id and durable arrival
  order. The queue preview can change until the transaction that claims the
  batch; a later receipt cannot change already claimed input.
- The host snapshots the sender's effective permission ceiling and rejects a
  target whose current effective mode exceeds it. Autonomous chains decrement
  `remaining_hops`; completion rows cannot create another automatic callback.
- On startup, queued work that still has a `turn_queue` row remains held for
  the Agent Host controller. Running work and queued deliveries without a
  queue admission are marked `interrupted`; the startup fence never replays a
  turn without a new controller admission.
- Collaboration provenance is stored in the transcript line's `meta` as
  `sessionMessage` and is projected to the UI as `UiMessage.sessionMessage`.
  Host validation prevents forged, stripped, edited, or regenerated
  collaboration input from becoming ordinary human input. This metadata is
  additive and does not require a column in `messages`.

### 4.6d Mode runs and composed workflows

`mode_snapshots` stores immutable definition `json` keyed by its SHA-256
`hash`, with `created_at`. `mode_runs` owns each run's `session_id`,
`mode_id`, `snapshot_hash`, input, stage, state, revision, claim, and usage.
Relevant v43 fields and indexes:

- Keep `parked_goal` for existing Goal/Plan handoffs. New handoffs identify
  the owner by `parent_run_id`, not its mode name. `nested_kind` distinguishes
  a staged child, a temporary single-stage insertion and legacy handoffs.
  `resume_parent` records automatic yield, never a manual pause;
  `independent_input` separates dispatch from the current picker selection.
  The unique open-slot index allows a root, one staged child and a temporary
  single-stage insertion, not simultaneous execution. `pause_after_turn`
  retains its previous meaning for draining legacy claims.
- `mode_runs.stage_accounting_json` is nullable `TEXT`. It stores per-stage
  rounds, tokens, optional limits, and arrival information, plus the claim's
  source stage so tokens are attributed correctly even if routing changes the
  active stage before settlement.
- `mode_gate_results` is the per-run gate audit log. Rows store `stage_id`,
  `gate_index`, `action` (`require`, `run`, `ask`, `approve`, or `check`),
  nullable `passed`, bounded `evidence`, optional `tool_call_id`, and
  `created_at`. `idx_mode_gate_results_run` indexes `(run_id, id)`.

`mode_workflows.run_id` is both the primary key and a cascading reference to
`mode_runs.id`. Its fields are:

| Fields | Meaning |
|---|---|
| `request` | Immutable original request, up to 100,000 UTF-8 bytes; separate from the run's editable input/objective. |
| `start_required`, `start_artifact_id`, `start_artifact_revision` | Manual-start fence. The flag defaults to `0`; the artifact id and positive revision are both set for an approval-bound start, or both `NULL`. |
| `resume_at_ms`, `resume_note` | Optional run-owned appointment: a nonnegative integer epoch in milliseconds and an optional note of at most 2,000 characters. `idx_mode_workflows_due` indexes `(resume_at_ms, run_id)` where the time is not `NULL`. |
| `acceptance`, `acceptance_init_turn_id` | Nullable composed-objective criteria (up to 8,000 UTF-8 bytes) and the initial claim authorized to set them once. User edits clear that authorization. |
| `logical_rounds` | Integer flag (`0` or `1`, default `0`) selecting historical or logical workflow round accounting. |
| `gate_results_json` | Nullable `TEXT` for ordered gate progress while an approval is unresolved. It is consumed on resolution; the audit log is not used to reconstruct it. |

The workflow owns three cascading child tables:

- `mode_workflow_artifacts` keys immutable submissions by
  `(run_id, artifact_id, revision)` and stores the submitting `stage_id` and
  `turn_id`, `content` (up to 262,144 UTF-8 bytes), `decision`, and
  `created_at`. Decisions are `submitted`, `pending`, `approved`, `rejected`,
  or `expired`. Only a rejected row can carry `rejection_feedback` (1–4,096
  UTF-8 bytes) or `revision_stage_id`. Partial unique indexes allow one
  pending approval and one active revision-stage pointer per run.
- `mode_workflow_turns` keys claim history by `(run_id, turn_id)` so the Host
  can reject stale tool calls; `turn_id` also has its own index.
- `mode_workflow_handoffs` keys declared handoff text by `(run_id, turn_id)`
  and stores its positive `round` and `content` (1–8,192 UTF-8 bytes).

The private `modeOutputPublication.v1` journal in `kv` is keyed by run ID.
New records include optional filesystem identities in addition to paths,
nonces and digests. Permanent deletion atomically replaces outstanding
publication intents with `modeOutputDiscard.v1` cleanup records for registered
private files only. After commit and on startup the Host verifies ownership
before unlinking temporary and backup names. Cleanup never restores public
outputs or scans a workspace. It does not store artifact bodies.

### 4.6e session_goal_state — legacy session-level Goal checkpoints

`session_goal_state` is separate from both composed workflow state and the
retired `session_goals` history table. Its `session_id` is the primary key
and cascades on session deletion. `last_run_id` references `mode_runs.id`
and becomes `NULL` if that run is deleted.

- `objective` is required (1–8,000 characters); `acceptance` is optional
  (at most 8,000 characters). `revision` governs compare-and-swap writes and
  `acceptance_revision` tracks criteria changes; both default to `1`.
- `status` is `active`, `paused`, `achieved`, or `abandoned`. `max_turns` and
  `max_tokens` are optional; `turns_used`, `tokens_used`, and `elapsed_ms`
  default to `0`. `run_base_turns`, `run_base_tokens`, and
  `run_base_elapsed_ms` default to `0` and record the last checkpoint's
  counters for `last_run_id`, so later checkpoints count only new usage.
- `next_due_at` is the optional session Goal appointment (epoch ms), not
  `mode_workflows.resume_at_ms`. `last_note` is optional and bounded to 2,000
  characters. The row has `created_at` and `updated_at` timestamps, an index
  on `(status, updated_at DESC)`, and a partial index on non-null `next_due_at`.

New composed objectives store their state with the run and do not create a
second `session_goal_state` row.

### 4.7 messages — transcript index

The transcript itself is the per-session JSONL file (§2.1); this table is its
derived index: one row per message carrying ordering, promoted filter columns,
and the extracted plain text that feeds FTS. Tool calls are rows in the
stream (as today) with `text = NULL`.

```sql
CREATE TABLE messages (
  mid          INTEGER PRIMARY KEY,             -- stable rowid: FTS anchor, VACUUM-safe
  id           TEXT NOT NULL UNIQUE,            -- caller-facing uuid (optimistic UI); colliding provider toolCallIds remap to {sessionId}:{id} (D444)
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES turns(id) ON DELETE SET NULL,
  seq          INTEGER NOT NULL,                -- per-session ordinal
  role         TEXT NOT NULL,                   -- user | assistant | tool | system
  tool_name    TEXT,                            -- promoted for tool rows (filters, audit joins)
  is_error     INTEGER NOT NULL DEFAULT 0,
  text         TEXT,                            -- extracted plain text (search/preview); NULL for tool rows
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);
```

**Block vocabulary** (open set — new types need no migration; stored in the
transcript file's `blocks` array):

```ts
type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; callId: string; name: string; args: unknown;
      status: "ok" | "error" | "denied"; result?: unknown;
      completedAt?: string; durationMs?: number;
      toolUsage?: ToolTokenUsage }
  | { type: "attachment"; kind: "image" | "file" | "session"; name: string;
      ref: string /* attachments/<sha256>, absolute path, or session id */;
      mimeType?: string; size?: number;
      text?: string /* bounded referenced-conversation excerpt */ }
  | { type: "hostedSearch"; status: "searching" | "completed" | "failed";
      rounds: Array<{ id: string;
        status: "searching" | "completed" | "failed";
        kind?: "search" | "openPage" | "findInPage";
        query?: string; url?: string;
        sources: Array<{ url: string; title?: string }> }>;
      replay?: Array<{ type: "hostedSearch"; phase: string;
        blockId?: string; name?: string; input?: unknown;
        status?: string; isError?: boolean; wire?: unknown }> };
```

- Tool results are stored **post-truncation** (16-tool-result-limits); full
  raw output is not a storage concern.
- A user attachment block stores only kind, display name, MIME/size metadata,
  and a ref. Image bytes are content-addressed under `attachments/` before the
  turn is dispatched; transient base64 used to build a pi-ai
  image block never enters the transcript, database, or renderer message.
  Non-vision and oversized-image turns retain a safe scratch/project `@path`
  fallback for the model. Replayed content-store images use
  `scratch/<sessionId>/replayed/` when a path fallback is required. Images
  above the inline bound are hashed and copied with streaming file operations;
  startup and history hydration must not load the whole image into memory.
- A `kind: "session"` block is a conversation reference: it stores the session
  id it names, the display title, and the bounded excerpt quoted to the model,
  so a later turn reads the same reference instead of re-reading the referenced
  conversation. The excerpt bound, the same-project rule, and the
  `<session_reference>` prompt block belong to the reference contract
  (`04-ux/08-component-spec.md` §20B); the host stores exactly what it is given
  and never reads the referenced session to build one.
- Assistant thinking is stored only in `thinking` blocks inside the file. The
  derived `text` column contains final answer text, so transcript search and
  answer previews do not expose or mix reasoning.
- Per-response usage/model metadata rides in the file line's `meta` object;
  `turns` holds the summable rollup — no `json_each` at query time. Optional
  `providerWaitMs`, `modelStreamDurationMs`, response duration and estimated
  tool token footprints survive reload. Per-operation `modelCall` remains in
  `meta.usage` and the usage ledger. Missing fields require no backfill or
  schema migration.
- Ordering: `seq` is allocated O(1) inside the index transaction via
  `UPDATE sessions SET last_seq = last_seq + 1 … RETURNING last_seq`; the
  file's line order is the same ordering. `UNIQUE(session_id, seq)` doubles
  as the covering index for index scans; transcript *content* loads from the
  file, not this table.
- The index is derived state: losing a row (crash between file append and
  index commit) degrades search for that message until the next full rewrite,
  but never loses content.
- `mid` (explicit INTEGER PRIMARY KEY) pins rowids across `VACUUM`, which the
  FTS external-content mapping depends on; `id` stays the wire-format uuid.

### 4.7a Subagent attribution (D201, ADR 0062)

Rows a subagent produced are stored in the same transcript file and the same
index as the parent's; what marks them is two fields in the file line's `meta`
object, written by host-core when the sidecar sends them:

```ts
meta.parentToolCallId?: string  // the `Task` call that spawned the delegate
meta.agentName?: string         // the definition name, e.g. "code-reviewer"
```

No column, no table, no migration: attribution is metadata about a message, and
promoting it would buy a query nobody makes.

Both fields survive reload, which is what makes a restored session nest exactly
like a live one (`04-ux/08-component-spec.md` §9.9). Two consumers read them:

- The renderer groups attributed rows under their `Task` row and renders them
  one level in; the turn stream and the minimap never see them.
- The session runtime **excludes** attributed rows when it rebuilds model
  context on restore. The parent only ever saw the delegate's report, which is
  the `Task` tool result and is stored as such; replaying the delegate's own
  rows would both misrepresent the conversation and reintroduce the context cost
  delegation exists to avoid.

Retention and deletion treat them as ordinary rows: a deleted session takes its
delegate rows with it, and regenerate archives them with the branch they belong
to.

### 4.8 messages_fts — full-text search

The legacy `search.query` message search uses a trigram tokenizer for CJK and
substring matches; queries shorter than 3 chars fall back to `LIKE` on
`messages.text`. The desktop session search below reuses this index with a
Unicode-aware literal verification step.

Desktop session discovery (`search.sessions`) counts every matching indexed
user/assistant message before paginating by session. It excludes sessions with
`deleted_at` set and treats title/project matches separately from body counts.
FTS queries are quoted literals and all candidates are verified with a
host-owned Unicode lowercase literal predicate. Short queries and non-ASCII
case mappings use that predicate directly, preserving title search behavior
and keeping message retrieval consistent with renderer highlighting. `%`, `_`, quotes, and
backslashes are literal text. Snippets surround the match, including short CJK
queries, rather than always taking the start of the message. Context navigation
resolves stable IDs against physical JSONL positions, and displays canonical
JSONL text without modifying SQLite or the live transcript cache. See
[ADR session-content-search](../../adr/session-content-search.md).

```sql
CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content='messages', content_rowid='mid',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.mid, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(messages_fts, rowid, text)
        VALUES ('delete', old.mid, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
      SELECT 'delete', old.mid, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text)
      SELECT new.mid, new.text WHERE new.text IS NOT NULL;
  END;
```

Session titles are searched with a plain scan (sessions number in the
hundreds; no second FTS table). Index maintenance uses triggers rather than
application code so that **cascade deletes** (session → messages) clean the
index too; this is why `trusted_schema = ON` is part of the bootstrap. DDL
validated end-to-end (insert/update/delete/cascade + CJK trigram match) with
`sqlite3` 3.43+.

### 4.9 message_revisions — regenerate history index

Archives discarded regenerate branches so users can page previous variants
without stacking them in the live transcript (D105/D109). One row is one
linear branch rooted at a user turn; the branch **payload** lives in the
append-only `sessions/<id>.revisions.jsonl` (§2.1), keyed by
`(rootUserId, revisionIndex)`. A branch that is still live stores a reference
(`revision_live`) instead of a second copy of a transcript suffix the session
already has; see §2.1.

```sql
CREATE TABLE message_revisions (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_user_id    TEXT NOT NULL,            -- wire id of the root user message
  revision_index  INTEGER NOT NULL,         -- 1-based per (session, root)
  is_active       INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0, -- pager label, no payload parse
  created_at      INTEGER NOT NULL,
  UNIQUE (session_id, root_user_id, revision_index)
);
CREATE INDEX idx_message_revisions_root
  ON message_revisions(session_id, root_user_id, revision_index);
```

- Live transcript remains the active branch only (transcript file + index).
- Switching a pager entry reads the branch from the revisions file, rewrites
  the live transcript file, rebuilds index rows, and flips `is_active` —
  the revisions file itself is never rewritten.
- Cascade on `session_id` clears index rows; file deletion rides on session
  deletion.
- `root_user_id` is the stable regenerate-family key. Live rewritten user
  prompts may carry a new message `id`, but `meta.revisionRootId` keeps
  pointing at the original family so later regenerates append to one set.
- Root user `meta` also stores `revisionCount` / `activeRevision` for the
  transcript pager; those fields are presentation metadata, not a second source
  of truth for branch payloads.
- The branch that finished a turn is archived by `session.saveActiveRevision`,
  which reads the transcript, appends the revision line, and stamps the root's
  pager metadata inside one host call. The stamp rewrites only the root's own
  transcript line, and the file is re-read at write time, so an assistant or
  tool line appended by the persistence outbox in the meantime survives. A
  whole-transcript rewrite from a snapshot taken outside the host lock would
  delete it (ADR 0060).
- Electron acknowledges the stamped root with `user_message_persisted`, using
  the root's current message `id` as `optimisticMessageId`. This updates the
  pager only where that exact user row is already loaded: the active transcript,
  retained pane, and session cache. A root outside the current history window
  must not be appended after the latest reply. Archive completion is not a new
  user-message lifecycle event and does not change the loaded history boundary.
  If no projection exists, the acknowledgement leaves the cache absent and
  does not mark the session live, so later prefetch still loads durable history.
- A branch keeps growing after its archive: later prompts append to it and an
  error-ended turn never reaches `agent_end`. So every operation that discards
  the live branch first writes it back over the revision it belongs to (D307):
  `session.activateRevision` re-archives the live branch of the family from
  the durable transcript before the switch, `session.truncateFrom` archives the
  discarded tail on regenerate/retry (refreshing the stamped variant, or
  minting an inactive one), and `session.saveActiveRevision` refreshes an
  already-archived index instead of skipping it. The refresh is one more line
  in the append-only file (last record for `(rootUserId, revisionIndex)` wins)
  plus a `message_count` update. The variant named by the live root's
  `activeRevision` stamp is the one refreshed; a stamped variant with no index
  row yet (its turn failed before archive) is stored as its own new variant,
  never over a previous one.


### 4.10 artifacts — files a session produced

Backs the Artifacts surface (benchmark §3.7). v1 planned to derive this from
`audit_log`, but audit payloads never recorded file paths; an explicit
projection is precise, indexed, and survives audit pruning.

```sql
CREATE TABLE artifacts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,               -- absolute, workspace-resolved
  op         TEXT NOT NULL,               -- write | edit | delete
  turn_id    TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
) WITHOUT ROWID;
CREATE INDEX idx_artifacts_time ON artifacts(updated_at DESC);
```

Upserted by host-core in the same transaction as the `tool_execute` audit row
whenever Write/Edit (or a plugin tool declaring file effects) succeeds —
repeat edits update `op`/`updated_at`, keeping one row per file per session.
Writes into the session scratch directory (D114) or the session visualization
directory (D671) are excluded: artifacts list workspace deliverables only.

### 4.11 scheduled_tasks + task_runs — automations

Moves scheduled tasks out of Electron's `scheduled-tasks.json` (D002 fix) and
adds the run-history the Automations page needs (定时任务 / 运行记录 tabs).

```sql
CREATE TABLE scheduled_tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cadence     TEXT NOT NULL DEFAULT 'manual',  -- manual | hourly | interval | daily | weekly
  enabled     INTEGER NOT NULL DEFAULT 1,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',      -- mode, cron expr, model override, notify policy
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE task_runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, -- the run's transcript
  status     TEXT NOT NULL DEFAULT 'running',  -- running | completed | aborted | error
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX idx_task_runs ON task_runs(task_id, started_at DESC);
```

A run that spawns a session gets its transcript for free via `session_id`.
That transcript is identified as automation output by an `EXISTS` check against
`task_runs` that every session summary and search hit carries as `scheduledRun`.
The ownership is derived on read and never stored on the session row, so the
SessionList and session search hide the transcript while it has a run, and
deleting the task returns it to the ordinary lists instead of leaving it
unreachable (issue #1291).
`scheduled.listRuns` answers two shapes: one task's own history (`taskId`, at most
200 rows) and one newest run per task (`latestPerTask`, one row per task, never
combined with `taskId`). The task column reads the second shape. A global window
over `task_runs` can be filled by one busy task — retention keeps the last 100
runs *per task* — and would then report an idle task as never run, so the read
that feeds the column is per task rather than a shared window.
Retention keeps the newest 100 runs per task (`TASK_RUNS_KEEP`, applied on every
boot). Ownership is derived from those rows, so a pruned run takes two things
with it: the run leaves the task's history, and its session stops carrying
`scheduledRun`, which returns that transcript to the SessionList and to session
search. A task that runs faster than the kept window — an `interval` task from
five minutes up, an hourly task after roughly four days — reaches that boundary;
replacing the derived marker with a persistent origin is tracked with the rest
of issue #1291.
The task page also reads at most 200 runs per task, the bound
`scheduled.listRuns` enforces for a single task's history.
The existing JSON extension stores `schedule: {hour, minute, weekday}`,
`intervalMinutes` (5–1440; required by an `interval` cadence and read by no other
one, so a schedule that keeps the field keeps its value), `nextRunAt` (epoch
milliseconds), `workspacePath`, and `sessionMode` (`perRun` or `reuse`, absent
means `perRun`) for desktop automations.
Optional `weekdays` stores 1–7 unique integers in 0–6, overriding legacy
`weekday` for weekly schedules. Missing `weekdays` preserves the single-day
behavior. Invalid or empty selections are rejected before mutation. No table
migration is needed. Daily/weekly schedules use the host local timezone; hourly
and interval schedules count elapsed time from the moment they were armed:
hourly computes `nextRunAt = now + 3_600_000` and interval computes
`nextRunAt = now + intervalMinutes × 60_000`, both ignoring calendar fields.
An `interval` task whose schedule carries no `intervalMinutes` is refused rather
than saved unarmed. Absence of `schedule` leaves legacy tasks unarmed. No
physical schema change is made.
Task wire fields project `schedule`, RFC3339 `nextRunAt`, `workspacePath` and the
optional task-owned `permissionMode` plus paired `providerId`/`modelId` values.
These additive values stay in `config_json`; no physical migration is required.
Missing model fields retain run-time app-default resolution. Missing permission
keeps legacy behavior: Ask for automatic runs and inherited permission for Run now.
See [the automation ADR](../../adr/scheduled-desktop-automations.md) and
[ADR 0305](../../adr/0305-scheduled-task-execution-settings.md).

Tasks also persist optional `thinkingLevel` using the existing session values
(including `off` and `omit`). The full Composer model/reasoning picker and
controller are reused with a task-draft configuration callback. Both manual and
automatic runs apply the saved level. Missing or cleared levels retain the
legacy `off` behavior; no database migration is required.

Scheduled task `config_json.mode` is a durable operating-mode value. There is
intentionally no physical `scheduled_tasks.mode` column. The v7→v8
and v9/v10→v11 migration paths map legacy `chat` values to `plan`; new scheduled
tasks default to `agent`. Create and update accept explicit `ptc`. Importing
the old Electron JSON file after upgrade keeps the prior Agent fallback for
`ptc` in `mode` or `operatingMode`, including serialized task configuration.
The top-level wire `ScheduledTask.mode` is a normalized projection of this
JSON value. Manual and automatic dispatch use that mode for the run session.
With `sessionMode: "reuse"`, check only the most recent run. Its session must
still exist, belong to the same project and match the task's built-in mode.
A saved custom `ptc` snapshot or open legacy `ptc` run cannot serve as built-in
PTC. If reuse fails, open a fresh conversation without reconfiguring the old
one or searching older runs for a match.
A scheduled or unattended run whose mode is a contract mode (Plan or Goal) is
explicitly rejected before provider work, `.pi/<kind>/*.md` creation, approval,
or queue insertion with `PLAN_REQUIRES_INTERACTIVE_SESSION` — one shared code
for both kinds. It cannot display an approval card or auto-approve a proposal in
the background. The user must explicitly switch the task/session to Agent or PTC before
an unattended run can execute.

### 4.12 secrets_meta

Registry of which secrets exist (blob files are sha256-named and otherwise
unenumerable). `owner_kind/owner_id` generalizes v1's provider-only column for
future plugin/MCP secrets.

```sql
CREATE TABLE secrets_meta (
  secret_ref TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL DEFAULT 'provider',
  owner_id   TEXT,
  kind       TEXT NOT NULL DEFAULT 'api_key',
  backend    TEXT NOT NULL,                -- file_fallback (safe_storage reserved)
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
```

Secret *values* never enter the DB (D028/D031). The shipped backend is the
host-core file store: AES-256-GCM ciphertexts under `secrets/`, keyed by a
machine key that host-core generates once and keeps beside them as
`secrets/.machine-key` (owner-only file mode). host-core records
`file_fallback` for every write; the `safe_storage` value is reserved for an
OS keychain backend that neither host-core nor Electron main implements today,
so a same-user process that can read the data directory can also decrypt the
secrets.

### 4.13 audit_log

Append-only; now indexed and prunable. Integer autoincrement PK replaces v1's
random uuids (cheaper inserts, natural order).

```sql
CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,              -- tool_execute | tool_denied | …
  session_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);
CREATE INDEX idx_audit_session ON audit_log(session_id, ts)
  WHERE session_id IS NOT NULL;
```

### 4.14 notifications — durable local inbox (D117)

One row records one terminal agent-turn outcome that was not already visible in
the focused current chat. It stores structured source data only; renderer and
Electron derive localized title/body strings at the presentation boundary.

```sql
CREATE TABLE notifications (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL
                  CHECK (kind IN ('task.completed', 'task.failed')),
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  session_title TEXT NOT NULL,              -- snapshot at terminal transition
  turn_id       TEXT NOT NULL UNIQUE,       -- exactly one inbox row per turn
  error_code    TEXT,                       -- populated for task.failed when known
  created_at    INTEGER NOT NULL,
  read_at       INTEGER
);
CREATE INDEX idx_notifications_created
  ON notifications(created_at DESC);
CREATE INDEX idx_notifications_unread
  ON notifications(created_at DESC) WHERE read_at IS NULL;
```

- `session.endTurn` always updates the turn and, when `createNotification` is
  true, inserts `task.completed` for `completed` or `task.failed` for `error`
  in the **same transaction**. Electron passes false only when the main window
  is visible/focused and that exact session is the current chat. `aborted`
  never inserts a row.
- Repeating a terminal update cannot duplicate a notification because
  `turn_id` is unique. The RPC result includes the record only when this call
  inserted it; otherwise the `notification` field is omitted.
- `session_title` is the stable session-name snapshot at notification creation,
  not a localized notification title/body. An empty title remains valid and
  receives a localized “Untitled task” fallback only at presentation time.
- No title/body prose is stored. Permission requests, scheduled reminders,
  plugin notices, and aborted turns are not notification sources.
- After an insert, the same transaction prunes all but the newest 200 rows by
  `(created_at DESC, id DESC)`. This is a global cap; session deletion also
  cascades its rows.
- Mark-read updates are idempotent (`read_at` changes only from null), mark all
  read is one indexed update, and clear deletes notification rows only. None of
  these operations changes sessions, turns, or transcripts.

### Dropped from v1

| v1 table | v2 home |
|---|---|
| `meta` | `PRAGMA user_version` |
| `settings` | `kv(ns='app')` |
| `workspace` (singleton) | `projects` + `kv(app, currentProjectId)` |
| `plugins` (dead code) | `plugins/registry.json` stays authoritative (spec 07-11); plugin *settings* → `kv(ns='plugin:<id>')` |
| `provider_models` (dead code) | `models` |

## 5. Write paths (consistency)

Persistence points follow [10-session-state-machine](10-session-state-machine.md) §4;
streaming deltas never touch storage. Message writes are two steps in a fixed
order — **transcript file first, index transaction second** (§2.1): the file
is the source of truth, the index is derived and self-healing.

| event | file step | index/DB transaction |
|---|---|---|
| prompt accepted | append user message line | `last_seq` alloc (RETURNING) + index row + touch `sessions.updated_at`; then insert `turns(running)` |
| assistant/tool message end | append message line; remove the in-flight checkpoint when its id matches | validate optional `turnId` belongs to this session; if stale/missing, keep the message with a null turn link and emit a warning; otherwise insert the index row and touch session |
| stale-turn outbox replay after an index failure | update all existing transcript lines for the message id to the latest snapshot; do not append another line | rebuild deduplicated message rows and `last_seq` from transcript order in one transaction, preserving only valid same-session turn links; FTS triggers stay synchronized |
| streaming reply checkpoint (`session.saveInflightMessage`, D299) | atomically replace `<id>.inflight.json`; no-op for an empty message or an id already indexed | — |
| context checkpoint (`session.appendCompaction`) | append typed checkpoint line after its referenced message boundary | — (checkpoint is not searchable transcript content) |
| tool succeeded (Write/Edit) | — | upsert `artifacts` + `audit_log` row, same tx as result persistence |
| turn terminal via `session.endTurn` | `completed`/`error`: remove the in-flight checkpoint only when its id is already indexed; otherwise leave it for the outbox or boot (D327). `recoverInflight`: append the leftover as `complete` when the turn is `completed`, otherwise as `aborted`, when its final row never landed | update `turns`; for completed/error insert one notification and prune to 200 in the same tx; aborted inserts none; a promoted checkpoint gets an index row under the turn |
| plan/goal submission | host writes the exact Markdown bytes to a new unique `<workspaceRoot>/.pi/<kind>/*.md` file | insert one `plan_approvals(pending)` row with the kind, structured title/question, artifact path/hash/size, and expiry before emitting the approval request |
| plan/goal approval | verify the immutable artifact path/hash/size | atomically resolve `plan_approvals`, update `sessions.mode` and explicit `permission_mode`, and set `execution_state = 'queued'`; reject/expiry stay in the contract mode |
| transcript truncate / retry / edit (`session.truncateFrom`) | host-owned suffix cut: abort leftover running turn, archive discarded regenerate tail, atomic prefix rewrite (temp + rename); preserve only a checkpoint whose boundary remains | single tx via `replace_messages`: delete index rows, bulk reinsert carrying each surviving message's owning `turn_id`, reset `last_seq`; drop inflight checkpoint |
| message delete / unanswered smart Stop (`session.replaceMessages`) | atomic transcript rewrite (temp + rename); preserve only a checkpoint whose boundary remains | single tx: delete index rows, bulk reinsert carrying each surviving message's owning `turn_id`, reset `last_seq`; smart Stop keeps its structured composer snapshot only in renderer memory |

| session fork (`session.fork`) | write a new transcript with remapped message/tool-call ids; copy/remap the checkpoint only when its boundary is included | single tx: clone session configuration, insert child index rows, set `last_seq`; remove child file on failure |
| regenerate branch save | append revision line (with `revisionIndex`: a refresh line for that existing variant) | index row with `message_count` (+ `is_active` flip); a refresh only updates `message_count` |
| turn-completion branch archive (`session.saveActiveRevision`) | append a `revision_live` reference line — the branch is still live, so its payload is the transcript — then rewrite only the root user's transcript line for the pager stamp | index row with `message_count` (+ `is_active` flip); index rows for other messages untouched |
| revision switch | append a full `revision` line for the live branch's own variant (it is about to leave the transcript, so its reference is materialized), read the target branch, atomic transcript rewrite keeping checkpoints whose anchors survive | flip `is_active`, rebuild index rows carrying each surviving message's owning `turn_id`, reset `last_seq` |
| import | write transcript file | one tx per session: session row + index rows; on failure the file is removed |
| session delete | remove both session files after row delete | `DELETE FROM sessions` (cascades); Electron main drops that session's outbox entries (D318) |
| project delete (`projects.remove`) | remove each owned session's files after its row delete | one tx per session (`DELETE FROM sessions`, cascades) plus the project row and its `projectMemory` kv entry; the project folder on disk is never touched |
| orphaned session restore (boot / `session.appendMessage`, D318) | leave the live JSONL in place | reinsert the missing `sessions` row and rebuild index rows from the file; if the file is also gone, append inserts a stub row under the existing id so the outbox can drain |

Rules: user message durable (fsync'd file line) before the turn starts;
assistant/tool lines durable at their end events; the streaming assistant
reply is additionally checkpointed at most every 1.5 s (D299), and the
finished `message_end` snapshot is checkpointed before the outbox append
(D327), so a quit or crash mid-turn loses at most the last checkpoint
interval of the in-flight reply plus any tool rows still running. The boot
sweep promotes a leftover checkpoint whose final row never landed: as
`complete` when the turn already completed, otherwise as `aborted` under an
`aborted` turn. `completed`/`error` endTurn does not delete an unindexed
checkpoint. A user Stop does not touch the checkpoint, because the runtime's
own aborted final row is still on its way and removes it on arrival.
Checkpoint writes are serialized per session even across message settlement:
forgetting a pending snapshot does not cancel or release an already issued RPC.
Shutdown drains both pending snapshots and unfinished writes before disposing
the host. A final-message flush stays scoped to that message; later replies keep
the streaming throttle, and other sessions can save independently.
Electron handshake awaits the outbox drain before a cold `session.get`.
Renderer-side Stop never rewrites a transcript that has a
started reply (spec 01 §5.3); its only rewrite is the undo of an unanswered
prompt, computed from the full durable transcript merged with the live rows.
A checkpoint is installed into the live runtime only after its append succeeds;
therefore a failed/crashed checkpoint write leaves the previous full context or
previous checkpoint authoritative rather than creating a memory-only state.
An append failure after the file write leaves the transcript authoritative while
its derived index is repaired by the next rewrite or by replaying an unindexed
outbox message with a stale turn reference; repeated ids are deduped keep-last.

The renderer never needs the whole JSONL file to open a session. Its
`session.get` request may specify a zero-based exclusive `messageBefore`, a
positive `messageLimit`, and a positive `contentLimit`. Host-core returns only
that message window and applies the content cap only to the derived `UiMessage`
projection. The full transcript remains lossless on disk and the sidecar's
uncapped `session.get` path is unchanged for model context, edits, revisions,
and other host-owned mutations. The renderer opens with the newest window and
requests older windows on demand; the response's `messageStart` and
`hasMoreBefore` fields support backward paging. Search navigation additionally
uses `messageAround` to center a bounded original-message window on a stable ID,
plus exclusive physical `messageEnd` and `hasMoreAfter` for forward paging. Only
the explicitly selected user/assistant text bypasses the display cap. The
retained pane owns that reading window separately from live/model caches;
missing targets never fall back to a different message (ADR session-content-search).
A nested target additionally resolves its owning Task by tool-call ID and returns
that latest capped projection as `navigationParent`, without adding a physical
line to the bounded page. This is derived read-only context, not a new persisted
relationship or index. The renderer's unified reading view is shared by ordinary
history and search; it never becomes canonical mutation or model input.

A bounded window is served through a per-session **transcript layout**: the byte
offset of every message and compaction line, plus the file identity and complete
prefix length those offsets describe. Serving a window seeks to its first
selected line instead of parsing the history in front of it, so the common
cached read is proportional to the requested page. Consequences:

- A bounded tail page includes checkpoints appended after its last message,
  so reopening a just-compacted session returns the newest checkpoint and its
  context estimate. Middle pages retain the active checkpoint and only those
  within their message offsets; they do not load the complete chain (#2163).

- The layout is derived data, cached in memory and, when reliable file identity
  is available, in the sibling `<sessionId>.jsonl.layout` file. Unix uses the
  device and inode; Windows uses the volume serial number and file ID. If the
  filesystem cannot provide a reliable identity, the host skips the disk cache
  and scans the transcript normally.
- The disk cache has an explicit format version and validates its identity,
  checksum, counts, globally increasing in-range offsets, and the complete-line
  prefix before reuse. Missing, old, unknown, corrupt, or mismatched caches are
  ignored and rebuilt from the JSONL source. Cache read/write failures are
  diagnostic only and do not make the session unreadable.
- Format 3 additionally caches parsed message identities, with malformed rows
  retaining an unresolved identity for explicit validation on point reads.
  A cold scan parses each identity once; cached identity lookup reads only the
  selected message line and verifies its ID before returning its position.
- Reuse requires a matching identity and modification/change-time generation.
  Host-owned appends from that proven generation extend an in-memory prefix
  incrementally. A lagging disk cache or an unknown change forces a rescan,
  including an equal-length ID edit followed by append. A transcript rewrite
  invalidates both in-memory and disk layouts
  only after its atomic replacement succeeds; delete also removes both. Cache
  invalidation stays in transcript rewrite/delete ownership, not the generic
  atomic-swap helper used by unrelated files.
- A point read that finds an invalid indexed line boundary drops both cache
  layers, scans the complete transcript without consulting the disk cache, and
  retries once with message counts, page ranges, and message location recomputed
  from the rebuilt layout. Reads tolerate invalid UTF-8 within a complete line:
  parseable records use U+FFFD for the damaged bytes, while records that remain
  invalid JSON or do not match the record schema are skipped with a diagnostic.
  Physical message-line positions stay consistent across bounded reads. The
  transcript bytes are never rewritten; actual file I/O errors remain errors.
- New cache files use a nonnumeric version header that older parsers safely
  reject and rebuild. Downgrading to an older app preserves the transcript and
  database, though that app's own cache defect may recur. No database or
  transcript migration is involved.
- A torn trailing line (crash mid-append) is excluded from both the offsets and
  `file_len`, so a later refresh picks it up once the writer completes it.
- Line classification reads the `type` discriminator with a single depth-aware
  scan, never by parsing the line into a value. Only a **top-level** `type` key
  decides the kind: tool results and checkpoint details are open-ended JSON and
  may nest an object whose own `type` names a line kind. `type` is written
  **first** on every new line so the scan usually stops at the first key, and
  lines written before that ordering carry it after their payload and are read
  by the same scan.
- Window offsets are **physical message-line positions**, the same space the
  layout counts in. They are never clamped against the session index counter
  (`last_seq`), which is a deduplicated logical count: a file line whose index
  commit never landed leaves the counter permanently behind the file, and
  clamping to it cut the newest messages out of the tail.
- The compaction chain is always returned whole with any window, because the
  newest checkpoint drives model context regardless of which messages are
  visible.

A regenerate or edit-resend names its cut by **message identity**, not by a
count. The renderer holds a bounded, deduplicated, display-filtered view, so an
index into it is not a transcript position; the host resolves the named message
against its own transcript and rejects a boundary it cannot find rather than
truncating at a guessed position.

## 6. Performance notes

The renderer targets 20 transcript cache entries and budgets 16 MiB across
idle snapshots. The estimate counts UTF-16 text and nested tool data. The
renderer evicts the oldest reloadable pages with their paging metadata and
skips caching idle pages larger than the budget. Active, retained, running
and pending sessions keep their snapshots. Pending reads also keep their
snapshots so that concurrent edits remain detectable.

Idle live snapshots count toward the budget. Under pressure, check one local
session at a time using a content-limited Host read. Release only an unchanged,
still idle snapshot whose settled message IDs the same session covers in one
page. A Task can update its delegation result under the same message ID after
the tool call has returned. For these rows, reclamation and history hydration
require the matching, untruncated terminal payload, not just outer tool success.
Under pressure the proof read remains bounded; ambiguous or clipped results stay
live. A failed or incomplete check can retry on new pressure after 30 seconds.
Unconfirmed rows, including live snapshots beyond the Host's 1,000-row page
limit, may exceed the targets. No cache eviction changes durable history.

- Single writer + WAL: readers never block; no lock contention by design.
- All timestamps INTEGER Unix ms — smaller rows, integer compares, index-friendly.
- Hot queries and their indexes:
  - renderer transcript open → one sequential streaming read of the JSONL file
    for the requested window; only the bounded page and capped display values
    cross the host/Electron/renderer boundary
  - full transcript consumers → one sequential read of
    `sessions/<id>.jsonl` (no DB), retained for sidecar context and mutations
  - session list → `idx_sessions_updated_id(updated_at DESC, id DESC)`
  - group-by-project → `idx_sessions_project`
  - badges/cost rollup → `idx_turns_session` (latest turn per session)
  - global token history → `idx_turns_ended_at` (completed turns by end time)
  - artifacts by session → PK; global recent artifacts → `idx_artifacts_time`
  - run history → `idx_task_runs`
  - audit forensics/pruning → `idx_audit_session` / `idx_audit_ts`
  - notification inbox → `idx_notifications_created`; unread filter/count →
    `idx_notifications_unread`
- O(1) `seq` allocation; no `MAX()+1` scans anywhere.
- `prepare_cached` on all statements; batch inserts inside one tx (import,
  replace).
- JSON columns are read blind on hot paths (shipped to the renderer as-is);
  anything filtered or summed is a promoted column by rule.

## 7. Versioning, legacy reset, and migration safety

- Fresh databases initialize the complete v45 schema in one transaction, with
  no migration backup. A database with tables but no version is refused, as
  is a database newer than this Host supports.
- **v7 was a breaking reset (D119), not an in-place migration.** Opening a
  database stamped 1–6 attempts a WAL checkpoint, archives it as
  `pi.sqlite.v6.bak`, removes leftover `-wal`/`-shm` siblings, and now
  initializes a fresh v45 database. Sessions, providers, and settings from the
  old database are not imported. Preserve a separate copy of the complete old
  profile before opening it in a newer Host if manual recovery may be needed.
- Supported versions v7–v35 follow the historical in-place steps before the
  current upgrade. See [Schema migration history](#schema-migration-history) for
  supported inputs v36–v44 and their route to v45.
- **Schema v7 first reaches v8, then uses the guarded path.** The v7→v8
  migration is followed by the same guarded v8→v15 migration; schema-v9 and
  schema-v10 databases take the same guarded path and receive an exact readable
  `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak` before destructive work.
- **The historical v8-to-v11 core migration is in-place and transactional.** Before migration,
  host-core checkpoints the WAL, then creates the exact readable
  `pi.sqlite.v8.bak`; both happen before destructive work. Within one atomic
  transaction it:
  1. validates every `sessions.mode` value and maps `chat` to `plan`;
  2. parses the structured app settings value and maps its top-level
     `defaultMode: "chat"` to `"plan"`;
  3. parses each scheduled task's `config_json` and maps its top-level stored
     `mode: "chat"` to `"plan"`, leaving nested extension modes untouched;
  4. preserves/migrates the existing `plan_approvals` table and adds its
     artifact and execution fields/indexes;
  5. preserves transcripts, turns, revisions, projects, permissions, grants,
     providers, and scheduled task history;
  6. validates all new mode values as `plan | goal | agent`; and
  7. validates `defaultCommandShell` as a known current-platform catalog ID,
     retaining a valid ID that is temporarily unavailable so normal runtime
     fallback can select the first available shell; and
  8. adds `plan_approvals.kind` (`NOT NULL DEFAULT 'plan'`, checked against
     `plan | goal`) when the column is absent, probing `pragma_table_info`
     first so a v8 database that already created the table from the current DDL
     is not altered twice; existing rows are Plan contracts by definition, which
     is exactly the column default; and
  9. sets `PRAGMA user_version = 11` only after every change succeeds; the
     subsequent v14 migration adds the plugin-session ownership sidecar.
  A malformed app-settings value, malformed scheduled-task `config_json`,
  invalid session or top-level scheduled mode, unknown or wrong-platform
  `defaultCommandShell`, parse, constraint, or write failure fails closed,
  rolls back the transaction, and leaves the pre-migration schema
  authoritative; the backup
  remains available for recovery.
  Legacy `planApprovalPermissionMode` is removed from the app settings JSON
  during migration; all unrelated settings remain intact.

- **Schema v15 is additive.** It adds the `turn_queue` table and its two
  indexes (D386 / ADR 0213) so the Host-owned turn queue survives a restart;
  no existing row changes, and a `pi.sqlite.v14.bak` copy precedes the step.
- **Schema v16 is additive.** It adds the session collaboration link and
  delivery tables, their lifecycle indexes, and the nullable
  `turn_queue.session_message_id` binding (D409 / ADR 0239). Existing
  conversations, turns, queue entries, and plugin data remain valid. A
  `pi.sqlite.v15.bak` copy precedes the migration; boot recovery retains
  durable queued deliveries but never replays interrupted work automatically.
- **Schema v17 is additive.** It adds the nullable `providers.owner_plugin_id`
  ownership column and its partial index (ADR 0259), so a provider row a plugin
  declares in `contributes.providers` is distinguishable from a user-created one
  — every pre-v17 row keeps a NULL owner. A `pi.sqlite.v16.bak` copy precedes the
  step. The v15→v16 session-collaboration step now stamps `16` (its own version)
  instead of the latest schema constant, so a v15 file can walk both steps in one
  launch.
- **Schema v20 is additive.** It adds nullable `turn_queue.user_message_id`
  and `turn_queue.voice_origin_json`; existing queue rows remain valid and
  unset. The migration keeps a v19 backup, and queue entries remain held until
  the existing Agent Host controller attaches.
- **Schema v22 is additive.** It replaces `idx_sessions_updated` with
  `idx_sessions_updated_id(updated_at DESC, id DESC)` for session-list ordering.
  It changes no rows or persisted fields; a v21 backup precedes the migration.
- **Schema v23 is additive.** It adds `sessions.title_source` with default
  `legacy`. Pre-existing v22 titles remain `legacy`, safely protecting deliberate
  renames from automatic replacement. The migration keeps a v22 backup.
- **Schema v24 is additive.** It adds the `worktrees` registry and
  `projects.worktree_setup_command` for isolated sessions (ADR 0329). The
  migration keeps a v23 backup.
- **Schema v25 is additive.** It adds nullable `models.discovery_state` (§ 4).
  The migration keeps a v24 backup.
- **Schema v26 is additive.** It marks the storage-private lossless tool-image
  envelope (#1868). It is a version-only migration with a v25 backup: it stops
  older applications from misreading an encoded transcript file, without
  altering user configuration or rewriting transcripts at startup.
- **Schema v27 is additive.** It adds `sessions.fast_mode` (ADR 0334), the
  session `/fast` switch, defaulting to `0` for every existing session. Forks
  copy it; scheduled runs and delegated workers start at `0`. The migration
  keeps a v26 backup.
- **Schema v35 is additive.** It adds nullable `turns.permission_ceiling` and
  `turn_queue.permission_ceiling` (ADR turn-permission-ceiling). Existing turns
  keep NULL. A queue entry persisted before v35 recorded its admitted mode but
  not whether a ceiling bound it, so the migration uses that mode (`ask` for an
  unrecognized value) as its ceiling: a restored remote entry cannot start
  broader than it was admitted. The migration keeps a v34 backup.
- **Schema v36** records ordered completion batch membership and permits
  multiple completion receipts to share one turn. Migration backs up v35 and
  registers existing receipts as singletons without rewriting transcript text,
  changing queue identities, or replaying settled work.
- **Schema v38** creates or repairs `session_goal_state` on v36 and v37,
  including the acceptance revision and per-run usage baselines. The retired
  `session_goals` history remains separate.
- **Schema v39** adds the derived context strategy cache and invalidation
  triggers (§4.5a), keeping `pi.sqlite.v38.bak` before the upgrade.
- **Official schema v40** reserves `ptc` for programmatic tool calling. After a verified
  `pi.sqlite.v39.bak`, restore a missing session snapshot reference from an open
  `ptc` run where possible. Preserve matching `ptc` snapshots and their policy.
  In the same transaction, change other pre-existing `ptc` sessions to `plan` and
  clear their unusable references. For a snapshot with `returnTo: "ptc"`, store
  a new content-addressed copy with `returnTo: "plan"` and rebind the sessions
  and open runs that reference it. Preserve original rows and closed runs.
  Validate the source and replacement, including their content hashes and the
  256 KiB limit. If either is unusable, stop only open runs referencing that
  source with `MODE_SNAPSHOT_INVALID`. Clear claims, gates and running clocks
  without charging offline time, and pause a linked active Goal. Move sessions
  still using that definition to Plan, not sessions that have switched away.
  Log counts without snapshot contents. SQLite and backup errors are fatal.
  An unsupported `app.defaultMode` of `ptc` keeps its prior Agent fallback.
  In `scheduled_tasks.config_json`, replace an
  effective top-level `ptc` with its old fallback `agent` (`mode` takes precedence
  over `operatingMode`). Do not rewrite malformed configurations, nested fields
  or unrelated tasks. Leave supported defaults, other modes, transcripts
  and timestamps intact. On failure retain v39. Do not repeat this step on
  reopen: new builtin PTC rows deliberately have no snapshot. Older binaries
  reject v40; [rollback requires an earlier profile](../../guide/ptc.md#upgrading-and-going-back).
- **Schema v14 is additive.** It adds nullable `sessions.deleted_at`, the
  partial deletion index, and `session_import_origins`. Existing sessions stay
  active and have no origin rows. The migration runs in the same guarded
  transaction and leaves the pre-v14 backup until the new schema passes its
  integrity checks.

The `largePasteThreshold` app setting is additive JSON rather than a database
schema field. Host settings reads normalize a missing, malformed, or
out-of-range value to 600, and settings writes validate the integer range of
1–1,000,000. Existing databases therefore gain the default lazily without a
destructive migration or a second settings store.
- Plan and Goal artifacts are never reconstructed from transcript content. On
  startup,
  one transaction marks every `pending` approval and every `queued` or
  `running` execution state in `plan_approvals` as `interrupted`; associated
  running turns are marked `aborted` before RPC service begins. Pending
  sessions remain in their contract mode and already-approved queued/running
  sessions remain Agent. No approval response or execution from before the
  restart is accepted.
- The transcript file format carries its own `schema` field in the session
  header line; unknown line types are skipped, so additive file-format growth
  needs no reset.

## 8. Retention & maintenance

- audit_log: prune rows older than 90 days (configurable) at boot;
  `incremental_vacuum` afterwards.
- task_runs: keep last 100 per task (prune with the same boot pass).
- notifications: enforce the newest-200 global cap after every insert and at
  boot as a defensive repair; rows otherwise survive restart until cleared,
  pruned, or cascade-deleted with their session.
- transcript files: user data, never pruned or swept — removed only with
  their session (delete or scheduled-run cleanup). Orphan files (session row
  gone, file present) are preserved, not garbage-collected: the file is the
  source of truth and a future re-index can recover it.
- logs rotate at the file layer (D082); sessions are never auto-deleted.
- Attachment GC (later): sweep `attachments/` for hashes unreferenced by any
  transcript file.

## 9. Extensibility playbook

| need | mechanism | migration? |
|---|---|---|
| new message content kind (citations, diffs, voice) | new block `type` in the transcript file | no |
| new per-response metadata | `meta` key in the message line | no |
| new transcript line kind | new JSONL `type` (readers skip unknown) | no |
| new config domain (MCP servers, memories) | `kv` namespace | no |
| new provider/task knob | `config_json` key | no |
| new model capability | value in `capabilities_json` | no |
| new queryable/filterable field | promoted column | yes (additive) |
| new entity with relations (knowledge base, connectors) | new table | yes |

Rule of thumb: files/JSON for payloads the host merely stores and ships;
columns for anything the host filters, joins, sums, or indexes.

## 10. Secrets rules (unchanged)

1. The renderer never persists secrets
2. OS safeStorage remains the target primary backend; the shipped store is the
   encrypted-file backend (`file_fallback`) with its machine key beside the
   ciphertexts, and Settings must state that risk
3. Secret values never in SQLite; only `secrets_meta` bookkeeping
4. Exported sessions exclude secrets by default

## 11. Acceptance

1. Sessions and transcripts survive restart byte-identically (blocks, usage,
   tool results) — content reloads from `sessions/<id>.jsonl` with no
   UI-projection loss
2. Transcript load for a 5k-message session is one sequential file read; no
   message-content SQL on the hot path
3. Kill -9 during a running turn: boot marks the turn `aborted`, transcript
   intact up to the last fsync'd message line; a torn trailing line is
   skipped on read
4. Kill -9 between file append and index commit: the message still renders
   after restart; search misses it only until the next transcript rewrite
5. Opening a pre-v7 database archives it as `pi.sqlite.v6.bak` and starts a
   fresh v7 file; reopening the fresh file is a plain open
6. Scheduled tasks CRUD + run history round-trip through host RPC only
7. FTS finds CJK and ASCII substrings across sessions; deleting a session
   removes its index entries and both session files
8. Plugin uninstall clears `kv(plugin:<id>)` in one statement
9. Resetting sidebar preferences changes no `projects`, `sessions`, or
   transcript data; retained paths and organization choices survive a normal
   renderer restart when preferences are available
10. A tool call for session A resolves A's persisted project root even after
    the visible workspace switches to project B
11. A session's thinking level survives restart
12. Assistant thinking blocks round-trip independently from final answer text;
    the derived search text excludes thinking content
13. Regenerated assistant variants survive restart in
    `sessions/<id>.revisions.jsonl`; the live root user turn reloads with
    `revisionCount` / `activeRevision`, the pager can restore any archived
    branch, and switching branches never rewrites the revisions file. A branch
    that is still live is referenced, not copied, so repeated turns over one
    branch cost the file nothing; a branch that leaves the transcript is stored
    in full first, and a file written only by an older build still reads back
    message-for-message.
14. Completed and failed turns atomically create one durable notification;
    repeated terminal updates do not duplicate it, aborted turns create none,
    and the newest-200 cap survives restart
15. Notification list/unread, mark-read, mark-all-read, clear, and session
    cascade deletion use the documented indexes/transactions without changing
    turn or transcript data
16. Schema v7 first reaches v8 and then uses the guarded v8→v11 path. The
    v8→v11 migration is one atomic transaction with a WAL checkpoint and exact
    readable `pi.sqlite.v8.bak` before destructive work; schema v9 and v10
    receive `pi.sqlite.v9.bak` / `pi.sqlite.v10.bak`. Persisted session,
    app-default, and scheduled `chat`
    values map to `plan`, sessions/transcripts and `plan_approvals` artifact/
    execution fields survive, `plan_approvals.kind` is added with existing rows
    defaulting to `plan`, and malformed app settings/scheduled config,
    invalid modes, or invalid default shells fail closed with the pre-migration
    schema intact
17. SubmitPlan writes exact Markdown bytes to a unique `.pi/plan/*.md` file.
    Both new Plan and historical `.pi/goal/*.md` artifacts are recorded
    with SHA-256 and size; title/question stay structured and renderer reload
    retains only the pending row and original absolute deadline
18. Full process restart marks pending/queued/running approval rows interrupted,
    aborts associated turns, performs no replay, keeps pending sessions in their
    contract mode,
    keeps already-approved interrupted sessions Agent, and rejects stale responses
19. A scheduled or unattended Plan **or Goal** run fails before provider/artifact/
    queue work with `PLAN_REQUIRES_INTERACTIVE_SESSION`; no background path
    auto-approves either kind
20. Schema v14 plugin imports have host-generated session ids, one origin row per
    session, `(pluginId, source, externalId)` idempotency, no project or model
    binding unless an explicit host-created `projectId` is supplied,
    ownership-scoped reads/mutations, and recoverable trash before purge.
21. Schema v16 collaboration rows preserve source/target Session IDs and
    idempotency across retries, bind deliveries to their actual target turns,
    persist transcript provenance, create no duplicate completion callback,
    enforce permission ceilings and hop limits, retain queued work across a
    restart without replay, and cancel without deleting the target session.



## Active-turn steering transcript reservations

An accepted steering input is journaled through Electron's existing message
outbox with `meta.steering: true`, round-tripped as `UiMessage.steering`. Smart
Stop preserves that input even after renderer reload loses submission state.
If an assistant is still streaming, its provisional snapshot is queued
first to reserve its transcript position before the new user row. The host
stores the provisional row and an in-flight checkpoint, including an empty
reservation so crash recovery can settle it. Further stream checkpoints remain
valid while the indexed assistant has `status: streaming`.

`session.appendMessage` retains idempotent replay for completed messages. Its
narrow exception lets a terminal assistant replace an indexed streaming
assistant with the same session/message id. It updates exactly that transcript
line and search text, retaining sequence, owning turn and every other row.
Late partial snapshots and duplicate terminal snapshots cannot overwrite the
settled result. Recovery promotes the latest checkpoint in that same position.
The outbox likewise keeps a newer snapshot that replaces an append while its
host call is still pending. An optional `turnId` is retained only when the turn
exists and belongs to the target session; a missing or cross-session turn is
logged and omitted without rejecting or losing the message. If an older failed
append already wrote that message to JSONL, replay updates those lines and
rebuilds the deduplicated index in transcript order rather than appending again.
If `messages.id` already belongs to another session, the host remaps to
`{sessionId}:{id}` before any JSONL write; a replay of the original id is a
no-op against that remapped row. The outbox treats
`UNIQUE constraint failed: messages.id` as an ack and keeps draining (D444).
A permanently rejected append whose host error carries a `PERMISSION_DENIED:`
prefix is likewise dropped so the FIFO can continue; `PLUGIN_PERMISSION_DENIED`
and other host failures still pause while their retry budget lasts (D597). A
failure the outbox cannot classify is retried within the same host generation
on a bounded backoff (5s doubling to 60s) and quarantined after five
consecutive failures into `session-message-outbox.dead-letter.json` (newest 256
appends, oldest discarded first), carrying its payload, session id, timestamp,
and host error, so one unclassifiable head cannot starve every session's writes
(D656). A restarted host is a new generation and retries the head at once.
Quarantined appends are never replayed automatically, and `session.delete`
drops that session's quarantined appends too.
Before archiving, the outbox saves the rejection reason, timestamp, and a
unique transfer ID with the queued snapshot. It removes that snapshot only
after the dead-letter file has been replaced successfully. On restart, a
pending transfer finishes using the same ID, even without a host. A later
enqueue with the same message key remains independent.
Every outbox and dead-letter snapshot, including an empty array, is written
to its sibling temporary file before replacing the committed file by rename.
Interrupted writes leave the previous committed snapshot readable; a failed
replacement rejects the persistence operation instead of reporting success.
This prevents process termination during clearing from truncating recovery
files. Existing corrupt files still fail closed without rewriting their bytes.
When the 1024-entry cap remains
full after a flush attempt, enqueue logs the rejected key/session and rejects;
it does not report that entry as queued. Generic foreign-key errors are not
treated as acknowledgements. Steering into a claimed collaboration delivery
turn is extra human input: it must target that delivery's session, is exempt
from the delivery content/attachment contract, does not inherit the delivery
origin, and has any client-supplied `session_message` stripped. No schema
migration is required.

## 12. Native Pi session authority (ADR 0254)

Native Pi v3 sessions are a second, explicitly source-discriminated transcript
authority owned by the Node agent sidecar. They are never inserted into SQLite
and never copied to the Desktop transcript directory. `session.list` merges
their projections with Rust-owned Desktop summaries, and `session.get` routes
by the opaque `native-pi:` id.

Discovery always walks the Pi agent session root recursively
(`<agentDir>/sessions`, default `~/.pi/agent/sessions`). It also scans, without
recursion, each `sessionDir` the pinned coding-agent `SettingsManager` resolves:
an absolute or `~` value from global settings, and the merged global-plus-project
setting for each known local project. Session files in a subdirectory of a
configured `sessionDir` are ignored by that scan. A relative path resolves
from that project's working directory, not from the Desktop process cwd.
Remote project ids are skipped, and at most 500 local project paths are
considered. A configured directory whose real path is the default root, or
is inside it, is not scanned again. A file is listed only when its real
path stays inside the default root or one of those directories. A symlink
that escapes is omitted, and an in-directory symlink alias of a session
file is not a second row. A nested file under a custom `sessionDir` is
omitted when that directory is outside the default root. A `sessionDir` inside the default root is not scanned again, and
the recursive default walk can still list nested JSONL there. Detail, prompt,
and fork authorize a file against the default root, the session directories for
the current project list, and any session directory that already admitted a
file in this process, so a later empty project list does not revoke an open of
a session that was already discovered. A child fork is still published beside
its parent. A project Desktop
has not yet recorded does not contribute a relative `sessionDir`. An absolute
global `sessionDir` is scanned even when no project is known.

Discovery deduplicates native files that share the same JSONL `header.id`,
keeping the projection with the newest transcript `updatedAt`. The selected
file retains its path-derived opaque session id; duplicate files are not
rewritten or deleted, and their paths are omitted from the in-memory lookup
map for the current scan.

Detail reads take an immutable byte snapshot, parse it into an in-memory
`SessionManager`, and follow the current native branch. They must not call
persistent `SessionManager.open`, because that API may repair a missing newline
or rewrite an older format. Unknown/custom entries and unknown fields remain in
the source bytes; context-bearing custom messages and native compaction/tree
semantics are resolved by the pinned coding-agent SDK.

A native prompt opens the original file only after exact-v3, newline, cwd,
trust, saved-provider/auth, canonical-path, identity, and lease checks pass.
`AgentSession` and `SessionManager` append the native entries. Desktop host turn
and transcript append APIs are not invoked. Rename, delete, project move,
revision, Plan/Goal, collaboration, and queue operations remain unsupported
for native sessions in this slice. Forking is supported as described here and in
the runtime spec.

The 0.87.1 `context_edit` entry is part of the native v3 JSONL branch. It changes
only the SDK-built model projection by omitting or replacing a target message;
the original line and renderer history remain intact. It is not copied into the
Desktop transcript or SQLite, and needs no Desktop schema migration. The lease
guard covers `SessionManager.appendContextEdit` alongside the other native
append methods.

A native fork writes exactly one new v3 JSONL child in the parent's session
directory. Branch extraction runs against an in-memory manager over the parent
snapshot, then child title/parent saved model/thinking fallbacks are appended in
memory. Publication is a full write to an exclusive non-jsonl temporary file in
the same directory, followed by a same-directory hardlink to the final
`<timestamp>_<session-id>.jsonl` name. The staged file must still match the
captured device/inode/size/hash before the link, and the published child must
match that same identity and hash before the child detail is projected or
registered; a mismatch fails closed without returning a child. Cleanup removes
only files whose device/inode and content still match what this fork wrote
(complete files by size+hash, partial staging writes by byte prefix); foreign
files after a failed no-clobber link are never removed. The
parent file, its leaf, and any live runtime are never modified. The child header
carries `parentSession` with the canonical source path; that path stays inside
the sidecar.

The first slice has no projection cache or async scan bound; every list still
reads/parses complete files. Caching by canonical path/file identity/size/mtime
and bounded asynchronous scanning remain deferred performance work.

### Provider display order

`kv(ns="app", key="providers.order")` stores an ordered array of provider IDs.
Host-core owns updates through `providers.reorder`; missing metadata preserves
creation order, new IDs follow saved IDs, and deleted IDs are ignored. This
preference does not rewrite provider configuration or require a schema migration.

### Scheduled calendar provenance

The optional `config_json.calendarConfigured` boolean records explicit calendar
intent separately from the schedule object required by Hourly intervals.
Legacy Daily/Weekly rows with a saved schedule infer calendar intent; legacy
Hourly rows retain their fields but require explicit calendar confirmation
when converted. Known intent survives cadence changes and database reopen.
This additive JSON key needs no table or schema-version migration. Older
versions ignore the key and cannot enforce the new conversion guard.

## Physical operation usage ledger

Optional operation ID, origin, physical account/model and cost status augment
existing message/turn usage. `session.recordUsage` merges identities into the
existing turn `usage_json`; no schema migration or historical rewrite is needed.
Identified records are idempotent across event replay, outbox retries, tool results
and parent/subagent rollups. Legacy token-only rows remain readable and additive.
An unknown price is distinct from a known zero price; partial known costs remain
on the individual operations. Late usage targets its captured turn and does not
revive it or debit the currently active turn. Immediate nested parent and owning
Task remain separate optional transcript/event fields.

## Round review reader

New native review snapshots may include a bounded `contexts.json` containing
only 1/3/5-line context hunks and optional execution-root/context-availability
metadata. No complete after-image or full-file context cache is written. Existing `before` bytes
and post-tool hashes retain their rollback roles. Extended context never reads
current workspace bytes; legacy snapshots without the preview remain readable
and report that extended context is unavailable. No database schema change or
second capture store is introduced; normal session-owned cleanup applies.

Preview computation removes identical line prefixes/suffixes before allocating
its LCS matrix, then reattaches those equal lines to preserve original hunk
coordinates and finite context. The existing 512 KiB-per-image, 4000-total-lines
per side, 2,000,000-middle-cell, and context serialization caps are unchanged.
This affects new captures only; missing historical previews are not reconstructed
from current disk contents.


## User-defined mode runs (schema 29)

ADR `mode-definitions` adds one v28-to-v29 migration. It backs up the existing
database before adding `mode_snapshots`, `mode_runs`, `mode_gate_results` and
`sessions.mode_snapshot_hash`. Existing sessions and Plan approvals are retained.
Mode ids remain in `sessions.mode`; `chat` still normalizes to `plan`.

A run references an immutable definition snapshot, its current stage, revision,
claim, permission origin, budgets, token usage and completed-round count.
Gate results record the stage, action, outcome and bounded evidence. Before
the composed v38 candidate, the index allowed at most one open run per session;
v43 uses the identity-based index described in §4.6d. Startup clears stale claims
and pauses interrupted work without replaying it. Deleting a session cascades
its run records.

Host-started custom modes evaluate Auto as Accept edits; builtin Goal retains
the selected session permission. A run's original snapshot remains authoritative
even when its source file changes or its input preference returns to Agent.

### Active elapsed time and queued Goal intent (schema 30)

The backed-up, transactional v29-to-v30 migration adds `mode_runs.elapsed_ms`
(nonnegative safe integer, default 0), `mode_runs.active_since_ms` (nullable epoch
milliseconds), and `turn_queue.start_goal` (boolean integer, default 0).
Fresh databases use the same column definitions. Existing rows and queue order
are preserved; old timestamps are never interpreted as active work.

Run saves checkpoint the persisted clock under the same revision CAS. Running
time accumulates; waiting, pause, budget exhaustion, completion and stop freeze
it. Repeated settlement cannot charge twice. Startup pauses Running rows even
between claims, clears active intervals, keeps only checkpointed elapsed time,
and does not count offline time or replay execution.

`start_goal` is explicit new-Goal input intent, not an execution permission.
It round-trips with the existing queue identity and participates in idempotency;
legacy queue rows remain ordinary input. Restored work is still held until a
controller attaches. Replacement preserves old run accounting independently.

### Structured completion reports (schema 31)

A backed-up transactional v30-to-v31 migration adds nullable
`mode_runs.completion_report_json`. Fresh databases and upgrades through earlier
mode migrations use the same structure; an already-present column is retained.
Existing elapsed time, Goal queue intent, accounting and immutable snapshots
are preserved. The migration backup precedes the column and version stamp.
The existing wait-reason CHECK is widened transactionally by a lossless table
replacement. All columns, indexes, triggers and child gate rows are retained;
foreign keys are checked and enforcement restored, including on rollback.

The optional wire `completionReport` retains the last bounded model-submitted
criterion outcomes, evidence, remaining work and blocker reason. It is not an
independent verification of their truth. Missing legacy reports remain absent.
The report is saved under the existing run revision CAS with its gate/state
transition. A blocked report stores `waiting/blocked`, not `finished`; settlement
releases the claim without autonomous continuation. Startup retains that wait
and report rather than replaying work. A completed report never bypasses gates.

### Custom session mode identifiers (schema 32)

The backed-up transactional v31-to-v32 migration removes a retained builtin-only
`sessions.mode` CHECK so upgraded databases accept the same validated custom mode
ids as fresh databases. It preserves the actual table's other columns and checks,
all session data, indexes, triggers, views, and referencing child records. Foreign
keys are checked before commit; connection settings are restored on success or
rollback. An already-unconstrained table is not rebuilt, and reopening schema 32
does not repeat the migration. Earlier supported mode schemas upgrade through
their existing migrations first. Host mode-id, snapshot, and permission validation
is unchanged. Older binaries reject schema 32; rollback uses the retained
`pi.sqlite.v31.bak` rather than deleting user data.

### Retired independent Goal storage (schema 33)

Before the v32-to-v33 transaction, the Host verifies a `pi.sqlite.v32.bak`
backup. The transaction retires only the obsolete
`turn_execution_snapshot` trigger from the withdrawn independent Goal
implementation. Its `turn_execution`, `goal_turns`, and `session_goals` tables,
records, indexes, and other triggers remain intact; no new turns are written to
that archived execution ledger. A custom mode can then start and finish a turn
without being copied into its builtin-only mode CHECK.

That historical candidate also used schema 32. The new migration therefore
checks the actual sessions definition again and reuses the schema-32 repair
when its builtin-only CHECK remains. Already-unconstrained sessions are not
rebuilt. Foreign-key validation precedes commit, failures roll back both the
trigger retirement and any table replacement, and connection PRAGMAs are
restored on all exit paths. Earlier supported versions follow their existing
upgrade chain first. Reopening schema 33 does not repeat the repair or replace
the backup. Mode snapshots, permissions, and staged-run contracts are unchanged.
Older Host binaries reject schema 33; retain the compatible backup rather than
deleting application data or manually lowering the version marker.

### Schema migration history

The versions below identify when features appeared. They are **not** a chain of
intermediate stamps written by the current Host. For input v36–v44, the Host
backs up the schema it actually opened, reconciles both Goal and workflow
layouts by inspecting the schema, and commits directly to v45 in one transaction.
Input v41 also needs stage accounting, gate progress and nesting; v42 needs
nesting. All paths through v43 ensure the context cache and its triggers exist.

#### Schema v37 to v42 history

1. **v37 — two historical layouts.** Official v37 introduced
   `session_goal_state`, a durable session Goal independent of any one run.
   The composed-mode v37 candidate instead introduced `mode_workflows` and its
   artifact, turn, and handoff tables. It also widened `mode_gate_results.action`
   to `approve` and `check` alongside the older actions. A v37 stamp alone
   guarantees neither layout and does not imply v42 support.
2. **v38 — the layouts still diverged.** Official Goal storage supports the
   `run_base_*` usage checkpoints and `acceptance_revision`; missing columns
   on v37 get defaults of `0` and `1`, respectively. The composed v38 candidate
   added `parked_goal` and `pause_after_turn`, replacing
   `idx_mode_runs_one_open` with the two-slot unique index. Existing runs
   without either flag gain `0`; an existing parked Goal and its foreground
   Plan are preserved.
3. **v39 — two layouts.** Official builds added the context strategy cache.
   The composed candidate combined both Goal and workflow layouts, adding missing tables,
   indexes, and columns without inferring Goal or workflow rows from legacy
   runs. If the old gate action constraint needs widening, only the gate table
   is replaced, retaining IDs, outcomes, and evidence. It adds the run-owned
   `resume_at_ms` and `resume_note` fields and the partial due index. Migration
   keeps existing Goal rows and historical ledgers, run IDs, snapshots,
   budgets, Plan approval rows, and exact workflow decisions and revisions.
   It does not rewrite transcripts. Startup recovery is separate: it clears
   stale claims and composed appointments without replay, retains composed
   approval decisions, and still interrupts pending legacy `plan_approvals`
   as described in §3.
4. **v40 — composed-objective acceptance.** Adds `mode_workflows.acceptance`
   and `acceptance_init_turn_id`. Both are `NULL` where newly added for existing
   rows. Only a new objective's authorized initial claim can initialize the
   criteria once; user edits do not reopen that window.
5. **v41 — logical workflow rounds.** Adds `mode_workflows.logical_rounds`.
   Existing rows without the marker keep `0` and their historical counters and
   decisions. New composed runs set `1`, counting workflow boundaries separately
   from model-turn settlement and token usage.
6. **v42 — stage budgets and ordered gate progress.** Adds nullable
   `mode_runs.stage_accounting_json` and `mode_workflows.gate_results_json`.
   New ordered compositions initialize stage accounting and persist gate
   progress when waiting for approval. Existing runs are not backfilled with
   invented stage usage or verdicts; prior counters and decisions retain their
   meaning. The v41 upgrade leaves `pi.sqlite.v41.bak`.

#### Nested workflows and context storage

1. **v43 — nested workflow ownership and queued selection.** Preserve legacy
   parked Goal/Plan pairs without granting automatic resume. Add the fields in
   §§4.6b and 4.6d. Input v42 gets a `pi.sqlite.v42.bak` backup. Older Hosts
   refuse v43; use a compatible pre-upgrade profile for rollback.
2. **v44 — unified context and workflow storage.** Preserve the official v39
   cache and add missing workflow structures; upgrade composed databases through
   v43 without resetting run ownership, budgets, or queued selections.
3. **v45 — PTC and composed workflows.** Official v40 already migrated PTC;
   preserve its builtin sessions. Composed v40–v44 still need the legacy PTC
   safeguards. Identify the layout before adding missing workflow structures.

#### Migration backups and rollback

Before changing a v36–v44 database, the Host requires a successful truncating
WAL checkpoint, copies the database to a sibling temporary file, verifies the
source `user_version` and SQLite `integrity_check` on that copy, and installs
it as `pi.sqlite.v<source>.bak`. A busy WAL or backup failure stops the upgrade.
A schema transaction failure rolls back that transaction, not any earlier
committed migrations. The backup remains available; the Host does not restore
it automatically. The combined upgrade creates no backups for intermediate
schemas it did not write. A later attempt can replace the same source-version
backup.

An older Host rejects a database stamped above its supported version. For
downgrade or manual recovery, stop Desktop and all Host writers and preserve
the current profile before restoring into a separate location. Use a verified
pre-upgrade profile from the same point in time and compatible with the exact
older build: matching a v37, v38 or v39 stamp does not establish that the layout
matches. The `.bak` file contains only SQLite data, not transcript files or
their revisions, attachments, secrets, or other profile files. Do not simply
swap it into a newer profile or pair a restored database with the current
database's `-wal`/`-shm` files. Never lower `user_version` manually or delete
user data to bypass a failed upgrade.

See [composed modes](mode-composition.md) for workflow behavior.
