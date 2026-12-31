# ADR: Send LAN browser attachments with the chat turn

- Status: Accepted
- Date: 2026-11-29
- Related: [LAN WebUI](../spec/01-product/03-lan-webui-mvp.md), [Model-aware image transport](0101-model-aware-image-attachments.md)

> [Unified control](racp-unified-control.md) replaced the multipart endpoint with RACP
> `attachment/*` uploads made when the user sends. Files still stay in the
> browser until then, and an upload no turn uses expires.

## Context

People continuing a chat from another device cannot insert its local files as
Desktop references. Accepting a browser-supplied Desktop path would change the
filesystem authority of a paired client. Reserving independent upload slots
would also require another identity and orphan lifecycle for unsent drafts.

## Decision

Keep the files in the browser until the user sends the turn. Accept bounded
multipart uploads at the existing authenticated turn endpoint, distinct from
ordinary JSON messages. Main revalidates the paired device and eligible local
session and snapshots the supplied bytes into a private generated directory in
that session's existing scratch root, never into a project directory. It passes
only Main-owned attachment metadata to normal Agent Host admission. Validate
raster headers rather than trusting browser MIME; the existing Desktop
preparer applies image capability and size policy.

The network surface provides no path input, download, or file-management API.
Browser transcript and queue projections contain attachment names and sizes,
not bytes or paths. No changes to the permission ceiling, RACP, or the Host
storage schema are required.

## Consequences

Selecting or removing draft files creates nothing on Desktop. The ordinary
queue and transcript use the same attachment contract as local sends. A
known pre-admission failure discards its batch; an admitted or uncertain
batch uses the normal session scratch lifecycle. A full browser reload loses
unsent selections. Large or unsupported image formats can be attached as
ordinary files without trying to render them in the page.
