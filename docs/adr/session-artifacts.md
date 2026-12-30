# ADR session-artifacts: Session-owned file versions and managed command outputs

- Status: Accepted
- Date: 2026-12-20
- Related: [Message-owned review snapshots](0043-message-owned-review-snapshots-and-rollback.md),
  [temporary sessions](0124-temporary-session-scratch-workspace.md),
  [background execution](async-background-task-and-subagent-scheduling.md)

## Context

The workspace index answers which files exist now. Review preserves evidence
for a tool edit and guarded rollback. Neither identifies the bytes a script
delivered three prompts ago. A working directory can be shared by multiple
sessions and by the user. Time proximity to a command does not prove authorship.

## Decision

Rust Host Core owns a separate, session-scoped version ledger and immutable
objects. An admitted local tool execution supplies the session, original turn
and call, never the currently selected tab or the turn active at exit. The
active transcript determines which rounds are visible. A user round with no
versions still counts. Nothing in the ledger grants filesystem access.

For automatic turns the owner is the root of the
[trusted request chain](request-lifecycle-across-automatic-turns.md). Main
passes that identity at admission. Host binds it to the physical turn only
for its lifetime, pinning it in each capture and registered Bash continuation.
This lets a daemon outlive Main's request wait without retaining an unbounded
turn history. Parsing tool results would give untrusted transcript content
authority over ownership; selecting the latest prompt would misattribute late
deliveries. Permissions, Review and billing still use the physical turn.

Native postimages must match the digest already established during Review
finalization. For scripts, give the command and its descendants an execution-
unique output directory. Collect actual files only at settlement, including
failed and stopped executions, with the outcome preserved. A managed output
is evidence of delivery into that directory, not process-level authorship.
Scratch remains for intermediate work. Explicit user destinations take
precedence over output guidance. Do not silently scan the workspace or home.

An explicit `Read` presentation reuses the existing local path admission
instead of adding another tool with its own authorization path. Mark these
versions as declared: the authorized file might predate the command. Do not
collect ordinary reads, infer writes from shell syntax or trust stdout.

There is no session, global or per-execution stored-byte quota. A single file
over 16 MiB keeps metadata with `tooLarge` instead of an object copy; the
Host never rejects a capture or deletes a retained version or its raw command
output merely for size. Locating an artifact reveals the original path while
that file exists, independently of size, `tooLarge`, digest or a missing
object. Managed command outputs stay under their Host-managed output
directory for every recorded version until that turn/version is pruned or
the session is deleted. Capture settlement and startup reconciliation remove
explicit credentials, symlinks, directory junctions and hard links without
following links. They preserve unrecorded regular files that may be incomplete,
failed or legacy outputs, and a complete successful settlement removes only its
own remaining unrecorded entries. Active executions remain protected for their
whole lifetime, including cross-turn background output not yet recorded; a
transcript rewrite that hides a turn prunes its versions and reclaims its
outputs after live executions settle.

The internal Host surface takes a session and opaque version IDs. The public
gateway derives the session from the host selection, checks permissions and
project scope, and rejects stale selection revisions. A plugin receives neither
database access nor a grant to the storage directory. The host owns the Save
As dialog and never overwrites an existing file. Revealing a file is not
authorization to read its current contents or its parent directory.

This amends [ADR 0348](0348-vendored-file-manager-declares-context-cards-and-link-opening.md):
the bundled File Manager declares two additional high-risk grants for the
selected session's file metadata and retained bytes. Its existing workspace
grant is insufficient because history can include deleted and external files.
Other plugins do not inherit the grants. The ledger does not grant transcript
access, and transcript grants do not confer artifact access.

## Consequences

The Host can return retained history after the live file changes without
turning audit data, Git state, Review rollback or path parsing into a second
source of truth. The cost is bounded additional storage and a schema upgrade.
Single-file safety limits and missing bytes are explicit, with no quota-driven
eviction. Opening an older profile
cannot reconstruct unsaved postimages. Unmanaged script writes, detached
descendants that write after settlement, and remote executions require other
evidence and are not attributed by this decision.
