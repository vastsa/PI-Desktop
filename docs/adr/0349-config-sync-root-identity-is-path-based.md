# ADR 0349: Config-sync project-root identity is path-based, not position-based

- Status: Accepted for implementation (amends ADR 0300; fixes issue #2932)
- Date: 2026-12-15
- Related: [ADR 0300](0300-host-owned-encrypted-portable-configuration-sync.md) ·
  [03-runtime/22-config-sync](../spec/03-runtime/22-config-sync.md)

## Context

ADR 0300 states that "Project groups use the portable group identity plus
ordered root position, so absolute folder paths never become cross-device
identity." Deriving a root's logical identity from its ordered position in
the group makes that identity change whenever roots are promoted, reordered,
added, or removed. The same folder then receives a new identity, the old one
disappears from the snapshot and produces a tombstone, and a receiving device
that resolves the tombstone (or a live entity) through
`paths[position]` writes or clears the configuration of the folder that now
occupies that position — a different folder. Shared secondary roots made the
same flaw reachable through cross-group moves as well.

## Decision

1. A project-group root's logical identity is a stable hash of its canonical
   folder path. It depends neither on ordered position nor on the owning
   group, so promotion, reordering, secondary-root changes, and shared-root
   migration between groups never renumber a folder. The originating device
   derives it; receiving devices bind it to their local folder through
   explicit per-root mappings, which are recorded when a group mapping is
   created from a staged bundle.
2. `projectRootPosition` remains in payloads as a display and legacy hint
   only. Applying a root-bound entity resolves its folder by explicit
   per-root mapping, then by a mapped folder whose canonical path hashes to
   the received identity, then — for legacy bundles only — by a root identity
   that is provably the old group-plus-position derivation. An unmapped
   current identity defers as mapping-required instead of being routed by
   position.
3. Legacy position-derived identities in the acknowledged baseline, observed
   projection, local capture, and remote revision are rewritten to current
   identities before merging whenever the correspondence is provable locally
   (unique content match, or an explicit per-root mapping for the mapped
   folder of that slot). Ambiguous roots are not guessed; they keep legacy
   handling until a peer captures them with current identities.
4. This supersedes only the identity sentence in ADR 0300. Group identity,
   mapping overlays, approval, encryption, and merge semantics are unchanged.

## Consequences

- Reordering or promoting roots produces no identity changes, no tombstones,
  and no cross-folder writes; tombstones for current identities clear only
  the mapped folder's own instructions/memory.
- Mixed-version fleets keep working through the legacy derivation, but an
  older build still routes by position, so devices should upgrade before
  relying on reordered groups.
- A root folder moved to a different absolute path on the originating device
  is a new identity and needs a fresh mapping on receivers, exactly like a
  newly added root.
