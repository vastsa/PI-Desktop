# ADR: Browser element picks go to the Composer as HTML files

- Status: Accepted (issue #2393)
- Date: 2026-12-01
- Related: ADR 0059, ADR 0170, ADR 0268, ADR 0333, ADR
  file-manager-line-references

## Context

Describing a problem on a page in words is slow. The user wants to point at
an element in the work-panel Browser, say what is wrong with it, and hand
both to the agent. The bundled Browser chrome is a plugin view (ADR 0170).
It has no route to the Composer: `composer.suggest` (ADR 0333) is a
placeholder offer, and plugins have no draft write access. The guest page is
untrusted, and the chrome view is drawn below the guest, so it cannot overlay
the page.

## Decision

Main owns picking. The chrome asks Main to start Chromium's inspect mode
(`Overlay`) on the visible page. Main serializes the clicked element and its
descendants once, removes scripts and event-handler attributes, redacts
secret input values, and bounds the markup. The chrome receives only a
summary, and Main keeps the markup of the latest pick. The panel channels are
answered only for the bundled `pi.browser` chrome view that holds
`browser.cdp`. They are not a plugin API.

After a pick, Main focuses the chrome view so the user can type a note. Copy
writes the header comment, the note, and the markup to the clipboard. Send to
chat relays `{ sessionId, markup, note }` to the main window over a one-way
event. Main checks that the Browser page still belongs to the session where
the element was picked. The Composer of that session stores the markup as a
pasted `<date>_<time>_<label>.html` file in the session scratch (ADR 0059).
It inserts the file card at the caret, followed by the note as plain draft
text. If the Composer cannot accept input, it shows an error toast.

## Consequences

The user reviews and sends the draft. Sending does not start a turn. The
agent reads the file through normal attachment and tool paths. The note is
plain prompt text, not a structured annotation. This change does not restore
the annotations removed by ADR 0268. The file reaches the session scratch
only after a user gesture. Picking needs no new plugin permission or
clipboard grant. A third-party plugin gains neither the channels nor
Composer access.

Picking uses the main frame's inspect mode. Elements inside cross-origin
iframes may not be pickable. The markup has no screenshot or computed
styles. Those can be added beside the HTML file later without changing the
relay.

## Alternatives

- Inject a picker script into the page: page scripts could observe it and
  interfere with it, and Chromium already draws the DevTools highlight.
- Give `pi.browser` `clipboard.write` and a Composer write API: this widens
  the plugin surface for one bundled view and moves page markup through the
  view.
- Insert the markup inline in the draft: a large element would flood the
  prompt editor. A file card keeps the draft readable and the content
  attachable.
- Round-trip a result from the Composer like ADR 0333: the chrome would wait
  on renderer state. The relay is a user gesture, and a refusal is visible as
  a toast in the window the user is moved to.
