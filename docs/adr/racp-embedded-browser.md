# ADR: Use the embedded browser from a paired device

- Status: Accepted for implementation
- Date: 2026-12-29
- Decision: D696
- Related: [Unified control](racp-unified-control.md), [ADR 0170](0170-work-panel-browser-as-bundled-plugin.md), [Retained pages](retained-browser-pages-per-tab.md), [Background lifecycle](browser-background-lifecycle.md)

## Context

The embedded browser is a native view on the computer. A phone cannot show that
view, and opening the same address on the phone gives another page, without the
sign-ins, form state or local server the Agent works with. Main already keeps each
page by session and tab, captures hidden pages and sends them trusted input.

## Decision

1. **The page stays on the Host; the client sees pictures and sends input.** No
   cookie, storage or document leaves the Host.
2. **The client asks for each picture.** `browser/getFrame` returns the page state
   and one JPEG, or no picture when the page still looks like the one named by
   `after`. A slow link therefore gets fewer pictures, never a growing queue, and
   nothing runs when no client looks. This needs no new stream kind.
3. **Input is a closed set**: tap, scroll, text and named keys. Positions are
   fractions of the picture, so a resized panel cannot shift a tap. There is no
   script, selector or DevTools operation.
4. **Every `browser/*` operation requires `owner`.** The pages carry the user's
   sign-ins, and an address may name a local file.
5. **Operations name a session and a tab** and never fall back to the page on
   screen. Navigating without a tab opens a new one, which Desktop shows too.
6. A Host without an embedded browser does not list these operations.

## Consequences

- Motion is a few pictures a second. Video, sound, drag gestures, hover, file
  dialogs and page dialogs stay on the computer.
- The picture has the size of the panel on the computer, so a page is not laid out
  again for a phone.
- Watching a page counts as use and keeps it loaded.

## Alternatives

- A CDP screencast pushed as a stream: smoother, but it needs flow control for each
  client and a visible, unthrottled page.
- Proxying the page to the phone: rejected. It would move sessions off the Host and
  break origins.
- Letting `controller` watch: rejected, because a picture can show a signed-in site
  or a local file.
