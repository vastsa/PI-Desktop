# E2E acceptance design: shared secondary project roots

## Purpose

This document designs the executable end-to-end acceptance suite for PR #2847
("support sharing a secondary folder across projects while the primary folder
stays exclusive"). It answers three questions the existing tests cannot:

1. Do the ownership rules hold across a real process boundary, with a real
   `pi-desktop-host-core` binary, a real `pi.sqlite`, and real directories?
2. Does every piece of stored user content survive the schema upgrade, the
   downgrade refusal, and every delete path a shared folder participates in?
3. Do the desktop editor and the LAN WebUI show the same ownership the Host
   reports?

This file is the design only. No script, package entry or workflow step is
added by it. Scenario ids (`S1`…`S11`, `U1`, `L1`) are the contract the
implementation should keep, so a review comment can cite one id.

## Target under test

| Item | Value |
| --- | --- |
| PR / head | #2847, `80e229183d7629b42b5d1e36ea774550e87051eb`, branch `codex/shared-secondary-project-roots` |
| Base | latest `origin/main`; the PR head must contain it (`pnpm check:pr-base`) |
| Storage schema | v44 (`crates/host-core/src/db.rs`), upgrade from v43 keeps `pi.sqlite.v43.bak` |
| Ownership rules | `crates/host-core/src/db/project_ownership.rs`, `project_groups.rs`, `rpc/project_remove_rpc.rs` |
| Spec scenario | `docs/spec/06-delivery/e2e/tools-and-workspace.md` → `E2E-PROJECT-shared-secondary-roots` |
| Host RPC contract | `docs/spec/03-runtime/06-host-rpc-protocol.md` (Projects) |

The PR description still says schema v43 and `pi.sqlite.v42.bak`; the code,
`packages/shared/src/protocol.ts` and the specs are v44. Every assertion below
uses v44 and `pi.sqlite.v43.bak`.

## Layer split

| Layer | Harness | Proves | Needs Electron |
| --- | --- | --- | --- |
| Host contract | real host binary over stdio JSON-RPC, `node:sqlite` for rows | ownership rules, refusals, retention, migration, permission containment | no |
| Renderer probe | real React renderer in Electron with mocked IPC handlers | editor labels, access hint, refusal copy | yes |
| LAN browser | real desktop main + LAN server + page probe | phone attribution and archive admission | yes |

Not E2E, proved by existing unit or contract tests and therefore excluded here:
the `details.reason` → i18n key mapping, the Projects search/count model, the
Windows case-alias model, and the LAN archive-admission model.

## Harness inventory

| Need | Existing tool | Evidence |
| --- | --- | --- |
| Start the real host on an isolated data dir | `Host`, `resolveHostBinary` | `scripts/e2e/host.mjs:37-46`, `:63-88`; `host.call`, `host.restart`, `host.stop` |
| One temp data dir and workspace per scenario | `withScenario` | `scripts/e2e/fixture.mjs:6-23` |
| Seed or verify SQLite rows | `DatabaseSync` from `node:sqlite` | `scripts/e2e-legacy-goal-migration.mjs:6` |
| Historical binary for upgrade and downgrade | `PI_DESKTOP_LEGACY_HOST_BIN` | `scripts/e2e-legacy-goal-migration.mjs:155`, `:282-284` |
| RPC error assertions and failure text | `expectRpcError`, `shortJson`, `errorCodeOf` | `scripts/e2e/assert.mjs:1-46` |
| Create a session, open and close a turn | `createSession`, `beginTurn`, `endTurn` | `scripts/e2e/session.mjs:3-45` |
| Decorate session summaries with their project id | `withSessionProjectIds` | `packages/host-runtime/dist/index.js` |
| Renderer editor probe | Electron + mocked project-group IPC | `scripts/e2e-project-edit.mjs:46-93`, `scripts/e2e/project-edit.tsx:89-163` |
| LAN browser journey | LAN suite pattern | `apps/desktop/test/lan-webui-browser-user-path.e2e.mjs` |
| Schema constant | `SCHEMA_VERSION` | `packages/shared/dist/protocol.js` |

New shared helpers live in `scripts/e2e/project-shared-roots.mjs`:

- `folderSet(root)` — creates and returns the fixture folders listed in the next
  section.
- `snapshot(dataDir)` — reads the durable state a user can observe: `projects`
  rows, `sessions` ids with `project_id`, `kv` rows in the `projectMemory`,
  `projectGroupMemory`, `projectGroupInstructions` and `projectGroups`
  namespaces, and `scheduled_tasks` ids with `project_id` and
  `config_json.$.workspacePath`.
- `assertSame(before, after, label)` — deep equality of a snapshot slice, with
  a printed diff on failure.
- `hostBootFailure(binary, dataDir)` — runs a host binary against a data copy
  and returns `{ code, stderr }` for refusal assertions.

## Fixture baseline

Every host-level scenario starts from the same six real directories under the
scenario workspace: `owner-main`, `owner-private`, `borrower-main`,
`borrower-only`, `third-main`, `empty`. The baseline answer is always read back
through `project.groups.list`, `project.group.context`, `session.list`
(decorated by `withSessionProjectIds`) and SQLite, never from the mutation
response, so a rule that is reported but not persisted still fails the suite.

Fixture construction uses only public RPCs, except in `S9` and `S11` where a
historical database shape is the subject of the test.

## Server-side scenarios (L1)

### S1 — A shared secondary root joins the borrower without taking ownership

- Preconditions: groups `Owner = [owner-main, owner-private]` and
  `Borrower = [borrower-main]`; one session in `owner-main` with a memory entry
  and a manual scheduled task bound to `owner-main`.
- Steps: 1) `project.group.update` on `Borrower` with folders
  `[borrower-main, owner-main]`. 2) `project.group.context({ path: owner-main })`.
  3) `project.groups.list`. 4) `session.list` decorated with project ids.
- Assertions: the update succeeds; `Owner`'s stored record is unchanged;
  `Borrower` lists `owner-main` as a non-primary root; the context for
  `owner-main` names the `Owner` group and carries its instructions, memory and
  roots only; the session is still listed under the `Owner` project; the
  snapshot is unchanged except for the `Borrower` group record.
- Diagnostics: print both group records and the context payload.

### S2 — The refusal matrix, one sub-case per reason

Each sub-case is a separate host process so a leftover state cannot decide the
next result. Every refusal asserts `errorCode = CONFLICT`, `data.reason` and
`data.ownerName`, and asserts the snapshot is byte-identical to the snapshot
taken before the attempt.

| Sub-case | Construction | Expected |
| --- | --- | --- |
| S2a `INDEPENDENT_OWNER` | standalone project at `owner-main` (created by opening a session there, so a project row exists) owns a chat; `Borrower` edits to add it as an additional root | 1008 `CONFLICT`, `reason = INDEPENDENT_OWNER`, `ownerName` names the standalone project |
| S2b `SECONDARY_WITHOUT_OWNER` | two groups both register an empty folder as their additional root, then a chat is created there; a third group claims it as primary and then tries to add it as an additional root | `SECONDARY_WITHOUT_OWNER` naming one of the two groups; a group that already registers the folder may still promote it to primary, after which context names that group |
| S2c `SHARED_ROOT_IN_USE` | `Owner` holds `owner-main` as primary, `Borrower` borrows it; `Owner` drops or demotes `owner-main` (with `primary: owner-private`); then `Borrower` drops its secondary root first and `Owner` retries | refusal names `Borrower` until it drops the folder; the borrower dropping its own secondary root is allowed and moves nothing; after that the owner's edit succeeds and `owner-main`'s chats stay in `Owner` |
| S2d empty folder | empty `empty` folder added to `Borrower` and claimed as primary | both succeed; context resolves to the claiming group |

- Diagnostics: on mismatch print the attempted params, the wire error data and
  the diff between the two snapshots.

### S3 — Deleting the borrower keeps every owner artifact alive

- Preconditions: as S1, plus a session and a path-scoped memory entry on the
  shared `owner-main`, group instructions and group memory on the `Owner` group,
  and a manual scheduled task bound to `owner-main`; an exclusive secondary
  `borrower-only` with its own session, memory and task; one running turn on the
  owner's session opened with `beginTurn`.
- Steps: 1) snapshot. 2) `projects.remove({ path: borrower-main, deleteGroup:
  true })`. 3) re-read groups, context and sessions. 4) close the owner turn
  with `endTurn`.
- Assertions: the response's `removedPaths` does not contain `owner-main`;
  the owner's project row, session id, memory entry, group instructions, group
  memory and task row are identical to the snapshot; the running turn still
  accepts `endTurn`; the `borrower-only` project row, session and memory are
  gone; its scheduled task row is paused (`enabled = 0`) and keeps its
  workspace path, because the product pauses a deleted project's tasks instead
  of deleting them; `owner-main` and `borrower-only` directories still exist on
  disk; `Borrower`'s group record is gone.
- Diagnostics: print the snapshot diff and `removedPaths`, plus the on-disk
  directory listing.

### S4 — Deleting the owner keeps the borrowing registration

- Preconditions: as S1; a second borrowing group `Third = [third-main,
  owner-main]`.
- Steps: 1) `projects.remove({ path: owner-main, deleteGroup: true })`. 2) read
  `project.groups.list` and `project.group.context({ path: owner-main })`.
  3) create a session in `owner-main`.
- Assertions: the owner's chats are gone with the owner; the `owner-main`
  directory still exists; both `Borrower` and `Third` still register
  `owner-main`; the context for `owner-main` is now ambiguous and therefore
  path-scoped (no group instructions or memory); the new session is created
  normally.
- Diagnostics: print both group records and the context payload.

### S5 — The shared root is granted alone, and only the permission mode changes

- Preconditions: as S1, with sessions in `Borrower` (`borrower-main`) and in
  `Third` (`third-main`), and no session in `owner-private`.
- Steps: for each of `owner-main` (shared), `owner-private` (owner-only) and
  `borrower-main` (own primary) evaluate `permissions.evaluate` with
  `{ sessionId, toolName: "Write", args: { path: <absolute file in that folder> } }`
  from the borrower's session.
- Assertions: `externalPathPermission` is `false` for `owner-main` and
  `borrower-main` and `true` for `owner-private`; `decision` follows the session
  permission mode for the granted roots instead of the external-path flow.
- Diagnostics: print each decision object.

### S6 — Session attribution in lists

- Steps: create sessions in `owner-main`, `borrower-main` and `owner-private`;
  list sessions through `withSessionProjectIds`; list projects.
- Assertions: the `owner-main` session appears under the `Owner` project only;
  no project entry claims it twice; the `owner-private` session stays under
  `Owner` and is not shared with `Borrower`.
- Note: the Projects search and count model itself is verified by the renderer
  unit tests; this scenario only proves the Host attribution the model reads.

## Migration and downgrade scenarios (L1)

### S7 — v43 → v44 keeps the backup and every row

- Preconditions: a v43 database produced by the historical binary
  (`PI_DESKTOP_LEGACY_HOST_BIN`) that already holds owner, borrower and
  exclusive secondary folders with sessions, memory, a manual scheduled task and
  a group record. The provenance is recorded by asserting the fixture's
  `PRAGMA user_version` is 43 before the new binary starts.
- Steps: 1) snapshot the v43 rows through `node:sqlite`. 2) open the new host on
  that data dir. 3) assert `PRAGMA user_version = 44`,
  `pi.sqlite.v43.bak` exists, its `user_version` is 43 and
  `PRAGMA integrity_check` returns `ok`. 4) compare the snapshot.
  5) stop and reopen, then assert the version is still 44 and that the backup
  file's content hash did not change.
- Assertions: every snapshot slice is identical across the upgrade; the backup
  is a valid v43 database; the second open performs no upgrade and does not
  rewrite the backup.
- Diagnostics: print the two snapshots, both `user_version` values, the backup
  path, its size and integrity result.

### S8 — A v43 binary refuses the v44 database without touching it

- Preconditions: the S7 upgraded database, copied with `VACUUM INTO` so the
  original stays pristine.
- Steps: 1) snapshot the copied rows. 2) start the historical binary on the
  copy. 3) snapshot again. 4) open the copy with the new binary.
- Assertions: the historical binary exits non-zero and its stderr matches
  `database schema version 44 is newer than supported 43`; the row snapshot
  (projects, sessions, tasks, kv) and `PRAGMA user_version = 44` are unchanged
  after the refusal (the file byte hash is not invariant, because SQLite
  rewrites its persistence header on open); the new binary still opens it with
  every row present.
- Diagnostics: print exit code, the matching stderr line and both snapshots.

### S9 — Historical shape probe: a standalone project's folder already borrowed

This is a blocker probe, not a regression gate. The shape is reachable on the
base version, because a group edit only refuses folders registered by another
stored group (`crates/host-core/src/db/project_groups.rs` in the base: a
standalone project resolves to a `legacy` group, which the old check excluded).

- Preconditions: built with `node:sqlite` directly — a `projects` row for
  `owner-main`, a session bound to it, and a `kv` `projectGroups` record for a
  group whose roots are `[borrower-main, owner-main]`.
- Steps: 1) start the new host on that data dir. 2) `projects.list` and
  `project.groups.list`. 3) `projects.remove({ path: borrower-main, deleteGroup:
  true })`. 4) re-read sessions and project rows at `owner-main`.
- Expected by the documented rule: step 3 preserves the owner's project row,
  session and memory, because another project still registers the folder.
- Observed on head `80e22918`: `list_project_groups` hides the standalone
  project whose path is already a root of a stored group, and the delete path
  computes `other_roots` from stored groups only, so `owner-main` reaches
  `target_paths` and its project row, sessions and memory are deleted. The
  probe asserts the documented outcome, so it fails until that is fixed; the
  failure message must print the deleted row ids.

### S10 — Config sync keeps distinct primary identities

- Preconditions: two isolated hosts plus a local S3 endpoint, following
  `scripts/e2e-config-sync-multidevice.mjs:24-50`; both register
  `owner-main`, one as primary and one as an additional root, with different
  instructions and memory.
- Steps: import the payload; change one host's primary folder; import again.
- Assertions: the two root identities stay distinct; no import creates a second
  group whose primary is an already owned folder; instructions and memory land
  on the group the identity names, not on the group that happens to own
  `paths[0]`.
- Diagnostics: print both group records, both identity maps and the imported
  payload summary.

### S11 — Windows-only alias probe

Optional, Windows runners only. Seed a `projects` row and a group root whose
spellings differ only by an extended-length prefix or drive-letter case, then
assert the folder is still treated as data-bearing for the S2 refusals. The
case-alias model itself stays covered by the renderer unit tests; this probe
only checks the Host's data-ownership lookup agrees with its identity key.

## Renderer scenario (L2)

### U1 — The three refusal messages and the editor labels

- Harness: the existing Electron probe (`scripts/e2e-project-edit.mjs` with
  `scripts/e2e/project-edit.tsx`). No host runs; the IPC handlers are the mock
  boundary.
- Steps: extend the mock `project-group/update` handler to answer, on three
  successive saves, `CONFLICT` with `details = { ownerName, reason }` for
  `INDEPENDENT_OWNER`, `SECONDARY_WITHOUT_OWNER` and `SHARED_ROOT_IN_USE`;
  after each save, read the toast text.
- Assertions: the visible toast equals the English locale strings for
  `project.secondaryFolderIndependentOwner`,
  `project.secondaryFolderNeedsPrimaryOwner` and
  `project.sharedRootStillOwnsChats` with the owner name interpolated; the
  primary-folder conflict path still names the owner; the editor membership
  labels and access hint assertions already in the probe keep passing.
- Why here and not in L1: the mapping from `details.reason` to copy is renderer
  code, already unit-tested; the probe is the only layer that proves the copy is
  rendered to the user.

## LAN scenario (L3)

### L1 — The phone lists and archives by primary owner

- Preconditions: real desktop main with two groups where `Borrower` borrows
  `owner-main`, sessions in both, project order in the catalog response
  reversed so the borrower is listed first.
- Steps: 1) open the LAN page. 2) inspect the project and conversation lists.
  3) archive the owner. 4) try sending to its conversation. 5) restore the
  owner and send. 6) archive the borrower instead and send to its own
  conversation.
- Assertions: the shared conversation is listed under the owner regardless of
  catalog order; sending to the owner is blocked only while the owner is
  archived, not while the borrower is; sending resumes after restore; the
  borrower's own conversation is unaffected by the owner's archive state.
- Diagnostics: print the page's visible list rows and the send control state.

## Coverage matrix against the spec scenario

| `E2E-PROJECT-shared-secondary-roots` expected clause | Scenario |
| --- | --- |
| Editor names the primary owner and other secondary project | U1 |
| Access hint appears for a pending secondary folder, clears when removed or promoted | U1 |
| Primary conflict names the owner; secondary save succeeds and reopens clean | U1, S2a, S1 |
| Independent project's folder is refused with a message naming it | S2a, U1 |
| Empty folder saves normally | S2d |
| Folder another project uses as an additional folder is refused until it becomes primary | S2b |
| Detaching or demoting a borrowed root is refused until the borrower drops it | S2c |
| Shared root allows in-place writes; an unrelated path follows the external-path flow | S5 |
| Older chat still resolves its sole group's instructions, memory and roots | S1 |
| Search and totals include the shared root, chat listed under its primary owner | S6 (Host attribution); model by renderer unit tests |
| Deleting the borrowing project preserves the owner's project, session and running turn | S3 |
| Deleting the owner removes its chats and leaves every borrower's registration | S4, S9 |
| Sync keeps distinct primary identities | S10 |
| The phone lists the chat under its owner and blocks sending while that owner is archived | L1 |
| A failed sidebar promotion identifies the owner | S2a, S2c, U1 |
| A case-distinct secondary never inherits the other spelling's private roots | S11 (Windows), renderer unit tests |

## Run book

Run from a worktree checked out at the PR head. Reuse the host environment
(`AGENTS.md` §5): link or point at the primary checkout's `node_modules` instead
of installing a second dependency tree, and point `CARGO_TARGET_DIR` at the
primary `target` directory so only `host-core` recompiles.

```bash
git worktree add -b test/e2e-project-shared-roots <path> 80e229183d7629b42b5d1e36ea774550e87051eb
cd <path>
pnpm build:js
CARGO_TARGET_DIR=<primary>/target cargo build -p host-core --locked
export PI_DESKTOP_HOST_BIN=<primary>/target/debug/pi-desktop-host-core
export PI_SCRATCH_DIR=<session scratch>
node scripts/e2e-project-shared-roots.mjs              # S1-S6 and S11 (Windows only)
node scripts/e2e-project-shared-root-migration.mjs     # S7, S8
node scripts/e2e-project-shared-root-probes.mjs        # S9 recorded probe
node scripts/e2e-project-shared-root-sync.mjs          # S10 recorded probe
node scripts/e2e-project-edit.mjs                       # U1
node --test apps/desktop/test/lan-webui-archive-admission.test.mjs  # L1 protocol level
```

For `S7` and `S8`, also point `PI_DESKTOP_LEGACY_HOST_BIN` at a v43 build of
`origin/main`; that build is the historical oracle and must come from the base
commit, never from the PR head.

`S10` is the one scenario that needs a second process pair and a local S3
endpoint; keep it in its own script so the default suite stays dependency-free.

## Determinism and budget

- No provider, no network, no paid API; the only external endpoint is the local
  S3 stub used by the config-sync suite.
- Every host starts on a `mkdtemp` data directory that is removed on exit;
  scenarios never share a data directory, including the S2 sub-cases.
- Scheduled tasks are created with `cadence: "manual"` so no timer can fire
  during an assertion.
- No `sleep`: synchronisation is the RPC response plus, where a write is
  asynchronous, a bounded poll on the persisted state.
- Budget: host start-up dominates; expect roughly 3-5 seconds per scenario and
  under a minute for S1-S6, S9 and S11 on Windows. `S7`/`S8` add one historical
  host start each. Any scenario exceeding 30 seconds fails with its current
  step name.

## CI wiring

The host binaries are already built in the `trusted-extensions-e2e` job
(`.github/workflows/ci.yml`, step "Build host-core") and that job runs host
scripts directly with `PI_SCRATCH_DIR` set. Add one step there:

```bash
node scripts/e2e-project-shared-roots.mjs
node scripts/e2e-project-shared-root-migration.mjs
```

`U1` extends the `test:e2e:project-edit` probe inside the Electron job. L1's
protocol claims stay with
`apps/desktop/test/lan-webui-archive-admission.test.mjs`; a rendered phone page
scenario is deferred. `S11` is already a Windows-only gate inside
`scripts/e2e-project-shared-roots.mjs`, so non-Windows runners skip it. Only
`S9` and `S10` are recorded expected failures, each in its own script; their
scripts exit non-zero when a prepare or fixture step fails, so an environment
fault cannot be reported as a known gap, and exit non-zero once the probe
starts passing.

## Out of scope

- `verify:ui:*` suites, which run only when explicitly requested.
- Any live provider, paid API, production service or real user profile.
- A packaged installer or an upgrade path across Electron versions; the
  database upgrade is covered by the host binary pair and its backup file.
- Visual design of the editor; U1 asserts copy and labels, not layout.

## Status and next steps

Implemented and passing against PR head `80e22918`, with a host binary built
from the PR and a v43 host binary built from `origin/main`:

1. `scripts/e2e/project-shared-roots.mjs` helpers; S1, S2a-S2d, S3-S6 and S11
   in `scripts/e2e-project-shared-roots.mjs`
   (`pnpm test:e2e:project-shared-roots`): 10/10 pass on head `80e22918`.
2. S7-S8 in `scripts/e2e-project-shared-root-migration.mjs`
   (`pnpm test:e2e:project-shared-roots:migration`; needs
   `PI_DESKTOP_LEGACY_HOST_BIN`).
3. S9 as a recorded probe in `scripts/e2e-project-shared-root-probes.mjs`
   (`pnpm test:e2e:project-shared-roots:probes`). On head `80e22918` it reports
   `KNOWN-FAIL`: deleting the historical borrowing group deletes the standalone
   project's row at `owner-main` together with its chats.
4. S10 as a recorded probe in `scripts/e2e-project-shared-root-sync.mjs`
   (`pnpm test:e2e:project-shared-roots:sync`; loopback plus the local S3
   fixture). On head it reports `KNOWN-FAIL`: device B imports A's group under a
   new logical identity because the importing device never records the sender's
   identity, so B's next bundle treats A's original entities as deleted and,
   once approved on A, clears A's Owner instructions (and memory); A also ends
   up with three group mappings for two groups.
5. U1 in `scripts/e2e-project-edit.mjs` and `scripts/e2e/project-edit.tsx`
   (`pnpm test:e2e:project-edit`): the mock now injects one refusal per save
   and the probe asserts the three toast messages equal the English locale
   strings with the owner name interpolated (`refusalsVerified: 3`).
6. L1's protocol claims (listing attribution to the primary owner under a
   reversed catalog, owner-only archive BUSY, send blocked after the owner is
   archived, restore reopens sending) are already covered at the HTTP listener
   by `apps/desktop/test/lan-webui-archive-admission.test.mjs`. A
   rendered-phone-page L1 would duplicate those claims and is deferred.


Recorded probes exit zero while the gap is recorded and non-zero once the probe
starts passing, so a probe must be promoted into the gating suite when fixed.
Remaining: the CI step in `.github/workflows/ci.yml`.

Findings from implementation that corrected this design:

- S2c: `SHARED_ROOT_IN_USE` refuses the owner's detach or demotion; the
  borrower dropping its own secondary root first is allowed and moves nothing.
- S3: a scheduled task bound to a deleted project is paused (`enabled = 0`)
  and keeps its row and workspace path; the product does not delete task rows.
- S8: the database file's byte hash is not invariant across the refused open
  because SQLite rewrites its persistence header; the row snapshot and
  `PRAGMA user_version = 44` are the invariant.
- U1: `@pi-desktop/*` imports inside the Electron probe must resolve to this
  checkout's package sources; a linked worktree's `node_modules` otherwise
  bundles another checkout's stale `@pi-desktop/shared`.
- S11: the extended-length spelling still counts as data-bearing on head, so
  the probe passed immediately and was promoted into the S1-S6 suite; in a
  linked worktree its run needs the worktree's own workspace package builds
  (built locally; CI installations already have them).
- S10: a device that imports a synced project group must keep the sender's
  logical identity, otherwise its next bundle looks like a set of deletions and
  wipes the owner's instructions and memory on the original device.
- The PR spec scenario `E2E-PROJECT-shared-secondary-roots` Status line names
  the scripts and the HTTP-listener coverage above.
