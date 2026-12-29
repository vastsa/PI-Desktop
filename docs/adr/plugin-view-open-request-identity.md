# ADR: Identify explicit plugin view open requests

- Status: Accepted
- Date: 2026-12-01
- Amends: [ADR 0262, decision 3](0262-chat-file-refs-open-in-the-file-view.md)
- Related: [ADR 0241](0241-vendored-updatable-file-view-plugin.md)

## Context

A retained work-panel tab describes a location, while a click asks a live view
to show that location now. A file manager can navigate or close its document
without changing the host's retained location. Deduplicating by path therefore
drops a second click on a plan artifact or chat file reference. Removing all
deduplication would instead replay old locations when tabs or sessions remount.

## Decision

Each explicit file-open action creates an opaque request id. The tab retains
both that request and its delivery receipt. Automatic plan display uses a stable
proposal-derived id; repeated checkpoint restoration does not replace a newer
explicit request. Delivery receipts belong to the tab's owning session and are
released with that tab/context, without a separate application-wide ledger.

The existing renderer-to-main `plugin/view/open` payload accepts an optional
`requestId`, a non-empty string of at most 256 characters. It accompanies a
location and conveys no authority. Existing plugin, sender, activation-scope,
placement and filesystem boundaries remain authoritative.

On cold creation, `piViewOpen` carries the path and `piViewOpenRequestId` carries
the optional id. A live view receives `view:open` with `{ path, requestId? }`.
Distinct ids deliver even when their paths match. A duplicate id is idempotent;
an absent id preserves the legacy path-based behavior. Browser chrome continues
to use its existing navigation contract.

The renderer confirms delivery only for the matching session, tab and request.
A late completion cannot consume its successor. A consumed request is omitted
when merely ensuring a retained surface exists, including A-to-B-to-A session
switches. Plugin recreation may restore the latest subject into a new page.
Loaded plugin pages are never reloaded to perform an open request. The plugin
owns document activation and preserves its existing unsaved-edit protections.

## Consequences

Old callers and plugins continue to work without the optional id. Repeated-open
behavior requires a receiver that understands it, so Desktop ships a rebuilt,
versioned File Manager with reproducible source patches and recorded hashes.
No database format, host RPC version, permission or plugin SDK method changes.
Transport deduplication belongs to the live page and receiver subscription and
is released when that owner is destroyed or unsubscribed. It has no finite
request-count window that would allow an old duplicate to execute again.

## Alternatives

- Reload the page on each click: loses plugin-owned drafts.
- Always resend the path: replays retained state during ordinary remounts and
  still leaves receivers that deduplicate by path unchanged.
- Change only the host or only the receiver: leaves another layer dropping the
  explicit click before the requested document can be displayed.

A renderer may set optional `restoreOnly: true` when ensuring a consumed tab
surface. Main validates this as a boolean. The retained location and request id
initialize a newly created page, but do not deliver a command to an existing
page. This prevents A-to-B-to-A navigation from replaying consumed requests.
