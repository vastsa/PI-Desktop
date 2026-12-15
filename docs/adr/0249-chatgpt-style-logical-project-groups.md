# ADR 0249: ChatGPT-Style Logical Project Groups

- Status: Accepted
- Date: 2026-09-13
- Amends: ADR 0233, ADR 0234, ADR 0016

## Context

The first multi-folder flow selected several directories but treated every
directory after the first as an independent sidebar project, which is not the
ChatGPT Project meaning of one named container owning its chats, instructions,
memory, and sources. Host-core still exposes one visible workspace at a time, so
a logical group cannot be built by giving the renderer a multi-root security
policy.

## Decision

1. A project group is a host-owned logical identity with a display name, an
   ordered list of local folder roots, and a primary root, which is always the
   first selected folder.
2. Group records and group-level instructions and memory live in the host-owned
   `kv` extension boundary, and existing path projects stay readable as legacy
   single-root groups, so no database reset or migration is required.
3. Sessions keep their primary project path, and the runtime resolves group
   instructions and memory from it before launching the agent.
4. The sidebar and Project archive render one row per group; expanding it shows
   all roots and the group's sessions instead of opening extra project tabs.
5. The host keeps the primary root as the default visible workspace, and a tool
   request under another registered root is canonicalized against that root;
   group membership never grants arbitrary filesystem access.
6. **Edit project** changes the group name and root list through the additive
   `project.group.update` capability, which can promote a registered root to
   primary; the primary root stays first and cannot be removed, and detaching a
   root that has chats leaves those chats as a standalone project.
7. Group creation, editing, shared instruction editing, and shared memory
   editing are additive IPC capabilities, and path-scoped legacy APIs remain.

## Consequences

- A group behaves like one ChatGPT-style project, sharing chats, instructions,
  and memory across its roots.
- Existing projects keep their paths, sessions, transcripts, and presentation
  metadata.
- Selecting a group still switches the one visible host workspace, and the
  native picker stays local-only.

## Alternatives

- Keep additional folders as independent tabs: rejected, it loses the logical
  project relationship.
- Move multi-root execution into the renderer or sidecar: rejected, it bypasses
  the host-owned filesystem boundary.

## Amendment: Share local secondary roots

Project groups can register a folder that another group already uses. Primary
ownership remains exclusive. Transferring a folder when it is added would
silently shift sessions and context, while merging groups would require
reconciling their names, memory, and instructions.

A shared secondary root participates in its registering group's workspace
containment and Projects search and counts. Shared paths resolve sessions and
group context through the primary owner. An exclusive secondary keeps its
existing group context. Group deletion preserves secondary paths another group
still uses. This reuses the existing per-root containment checks and the stored
group records without changing the database schema.

Ownership can only be shared when a stored group already holds the folder as its
primary root. A folder that owns chats, memory, or scheduled work but has no
stored owner — a standalone project, or a folder that is only another group's
additional root — is refused as another project's additional root with
`CONFLICT` naming the project it belongs to: `INDEPENDENT_OWNER` or
`SECONDARY_WITHOUT_OWNER`. An empty folder owns nothing and can still be shared.
Creating a group from several folders, and upgrading a standalone project into a
group, remain the explicit merge path and still absorb the selected project's
chats.

Deleting the primary owner deletes its own chats, memory, and project record.
The shared folder stays with every group that registers it and resolves its
group context to a sole remaining member. A folder registered by several groups
with no primary owner carries no session context and attributes no chats: no
borrower lists them, while counts and search still see the folder. The host
refuses to create that state for a folder that owns data, so it only describes
records saved before this rule, and the folder has to become a primary folder to
regain context. Two spellings of one folder are one owner: ownership, membership,
and deletion compare an identity key built from the stored spelling, with a
Windows case fold only for a spelling that does not resolve right now (an offline
drive or share), so two case-distinct directories stay two projects and the
stored spelling is never rewritten.
