# ADR 0348: The vendored file manager declares context cards and link opening

- Status: Accepted (amends ADR 0241 §2)
- Date: 2026-12-08
- Related: [ADR 0241](0241-vendored-updatable-file-view-plugin.md) ·
  [ADR 0262](0262-chat-file-refs-open-in-the-file-view.md) ·
  [07-plugins/12-plugin-ipc-and-host-services](../spec/07-plugins/12-plugin-ipc-and-host-services.md)

## Context

ADR 0241 §2 fixed the bundled `pi.file-manager` view at `ui.view` plus
`fs.read` on root `workspace`, and stated that the shipped copy declares
nothing else. Upstream 0.14.0 adds two capabilities to the same view:

- a session context card listing the current branch's recent commits
  (`contributes.contextCards`, `ui.contextCards`, `pi.ui.revealView`), and
- opening `http(s)` / `mailto` links from the Markdown preview in the system
  browser (`shell.openExternal`). The previous behavior could only show the
  address, because the plugin had no permission to hand a URL to the host.

Both are ordinary public plugin capabilities: the host already exposes
`ui.contextCards` and a `shell.openExternal` service that validates the
permission, allows only `http(s)`/`mailto`, and writes an audit entry. Keeping
the bundled copy on the older permission set would either ship a stale
single-view plugin or force a fork, which ADR 0241 rejected.

## Decision

1. The bundled `pi.file-manager` declares `ui.view`, `ui.contextCards`,
   `fs.read` (root `workspace`, scope `**`) and `shell.openExternal`. This
   supersedes the permission sentence in ADR 0241 §2; the rest of that ADR
   stands.
2. `ui.contextCards` is scoped to reading the branch history the plugin
   already exposes in its own Source Control page. The host still owns card
   rendering, row limits, and the reveal target.
3. `shell.openExternal` is used only for links the preview has already
   validated, and the host re-validates the URL itself. The plugin view never
   navigates; a refused or unavailable host API degrades to showing the
   address.
4. The manifest's `safetyNotes` (both locales) must describe both capabilities
   and the credential exclusions that remain in force, and `UPSTREAM.md`
   records the source commit, patches, and checksums of the shipped copy.

## Consequences

- The permission prompt for the bundled plugin lists two medium-risk entries
  that were not there before; users can read the updated `safetyNotes` for what
  each one does.
- Upstream's own `views/` build is shipped again, so the vendoring step keeps
  replaying Desktop's two patches (filename validation and Git deadlines on the
  main process, host-open directory locations in the view) and rebuilds the
  view from the pinned source.
- A future upstream permission addition needs the same explicit review rather
  than silently riding along with a re-vendor.

## Alternatives considered

- Keep the bundled copy at the previous permission set and drop the two
  features: ships a view that differs from the published plugin and re-opens
  the "two capability levels from one plugin" problem ADR 0241 rejected.
- Replace `pi.file-manager` with a first-party view: discards an actively
  maintained plugin and moves editing into the host.
