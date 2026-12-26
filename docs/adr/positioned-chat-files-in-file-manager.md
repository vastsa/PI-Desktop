# ADR: Positioned conversation files open in File Manager

- Status: Accepted
- Date: 2026-12-08
- Amends: [ADR 0262](0262-chat-file-refs-open-in-the-file-view.md)
- Related: [ADR 0241](0241-vendored-updatable-file-view-plugin.md)

## Context

A conversation link such as `ProductCatalogService.java:311` bypasses File
Manager because the old plugin location accepts only a path. The host viewer
can scroll to that line but has no visible line-number gutter. A Markdown
link can hide its position behind a filename-only label, making two seemingly
identical links open different file surfaces. File Manager already owns source
editing, line numbers and independent document drafts.

## Decision

Local conversation files prefer the bundled File Manager, including positioned
references, host-selected external files, session scratch, attachments and
isolated worktree files. Main still resolves the reference first. Primary-root
files keep relative paths; sibling roots, worktrees and external files keep
their resolved absolute path. Opening a file grants no additional permission.

The private File Manager location protocol is `pi-file-open:v1:` followed by
`encodeURIComponent(JSON.stringify(request))`. Its fields are `version: 1`,
`path`, `requestId`, and optional `line`, `column`, `mimeType`. The complete
location is limited to 8192 characters. Line and column are positive safe
integers, column requires line, request ID is nonempty and at most 128
characters, MIME is nonempty and at most 255 characters, and paths cannot be
empty or contain NUL. Unknown protocol versions or malformed envelopes produce
a visible plugin error instead of becoming filesystem paths. Ordinary path
locations retain their existing meaning. New requests are used only for
position or MIME metadata, and each user click has a new request ID.

Desktop uses the active plugin registration, existing view/read grants,
activation scope and version to select the format. `0.14.0-pi.2` is the first
Desktop rebuild supporting it; later `0.14.0-pi.N` revisions retain the contract.
The re-vendored upstream `0.16.0-pi.1` line also implements the contract; other
release lines, including upstream builds without confirmed protocol support,
retain ordinary path opens and use the host viewer with a notice for positioned
or MIME-dependent requests. The new plugin continues accepting plain paths and
the preceding host request-ID metadata.

The existing opaque `location`, cold `piViewOpen` query and warm `view:open`
event carry the envelope without a generic Plugin SDK or IPC schema change.
The existing tab open intent identifies delivery; source location needs no
second persisted tab field. Loaded plugin pages are never reloaded to navigate.

After the requested document is ready, File Manager activates its existing tab
or opens one, shows source mode for a positioned request, clamps the position
to the current document, and scrolls the CodeMirror selection into view. The
request does not persist a new Markdown viewing preference. Repeated clicks
reveal the position again. Pending work is invalidated by newer opens or a
workspace change. Opening neither writes the file nor replaces dirty drafts.

Unavailable or incompatible plugins retain the host fallback. A file access
rejection from the plugin remains a rejection, without retrying through the
host to evade its policy. Credential path checks, project grants and remote
read-only rules remain effective. Unpositioned project/scratch HTML pages,
transcript image previews and remote workspaces retain their existing routes.

## Consequences

Conversation files share the established editor and line-number surface.
Desktop and the bundled plugin must ship and be tested together. Older
installed plugins remain usable with the established fallback; plugin builds
are traceable to the pinned source and generated source patch. The host viewer
remains a compatibility surface, not a second editor implementation.

## Validation

`file-manager-location.test.mjs` covers encoding, versions, grants and tab
retention. `scripts/e2e-file-ref-line-scroll.mjs` clicks production conversation
chips and filename-labelled Markdown links, including external targets and
legacy fallback. `file-manager-position-location-user-path.e2e.mjs` exercises
the shipped plugin view/main receiver, actual editor positioning and drafts.
The directory and theme journeys protect adjacent File Manager behavior.
