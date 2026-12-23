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
group records; schema v45 records that sharing may exist, so a build that
predates sharing refuses the database instead of applying its own delete rules
to an owner's chats.

Ownership can only be shared when a stored group already holds the folder as its
primary root. A folder that owns chats, memory, or scheduled work but has no
stored owner is refused in every other entry point:

- registering it as another project's additional root, in an edit
  (`INDEPENDENT_OWNER` or `SECONDARY_WITHOUT_OWNER`) or a new group
  (`SECONDARY_WITHOUT_OWNER`), because the folder would move to the borrower or
  end up with no owner at all;
- claiming it as a primary root while another project uses it as an additional
  root (`SECONDARY_WITHOUT_OWNER`), because that project's deletion would then
  take the chats along;
- claiming a standalone project's folder as another existing group's primary
  root (`INDEPENDENT_OWNER`), because that folder is the project's primary root
  and the edit would move its chats into the group; creating a group or
  upgrading that project itself is the merge path that may absorb it;
- detaching it from the project that owns it, or demoting it from the primary
  root, while another project still registers it (`SHARED_ROOT_IN_USE`), because
  the borrower would inherit chats it does not own or the folder would end up
  with two members and no owner.

An empty folder owns nothing and can still be shared or claimed. Creating a
group from several standalone projects, and upgrading a standalone project into
a group, remain the explicit merge path and still absorb the selected project's
chats; both still refuse a folder that is only another group's additional root
(`SECONDARY_WITHOUT_OWNER`). A folder several groups use as an additional root
without a primary owner is refused the same way while it owns data: no other
group can claim it as primary or register it again, while a group that already
registers it may still promote it to primary.

Deleting the primary owner deletes its own chats, memory, and project record.
The shared folder stays with every group that registers it and resolves its
group context to a sole remaining member. A folder registered by several groups
with no primary owner carries no session context and attributes no chats: no
borrower lists them, while counts and search still see the folder. The host
refuses to create that state for a folder that owns data, so it only describes
records saved before this rule, and the folder has to become a primary folder to
regain context. A relocated owner folder keeps one identity: every project that
registered the old path follows it to the new path.

Ownership, membership, and deletion compare the normalized stored spelling:
separators, trailing slashes, and any Windows extended-length prefix
(`\\?\C:\`, `\\?\UNC\`) are unified and nothing else changes. Case is decided by
the filesystem — `canonicalize` returns the on-disk casing of a folder that
exists, so two spellings of one folder share a key while two case-sensitive
directories stay two projects. The key performs no filesystem probe, so an
ownership decision never blocks on an offline drive. A folder shared under a
different case while it is offline therefore keeps its own key and its own
registration: resolution prefers an exact registered spelling and folds case
only when no exact spelling exists (03-runtime/01-ipc-protocol.md).
