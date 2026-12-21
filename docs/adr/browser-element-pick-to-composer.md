# ADR: Browser element picks go to the Composer as HTML files

- Status: Accepted (issue #2393)
- Date: 2026-12-01
- Related: ADR 0059, ADR 0170, ADR 0268, ADR 0333, ADR
  file-manager-line-references

## Context

Describing a problem on a page in words is slow. The user wants to point at
an element in the work-panel Browser and hand it to the agent as a reference
in the message they are writing. The bundled Browser chrome is a plugin view (ADR 0170).
It has no route to the Composer: `composer.suggest` (ADR 0333) is a
placeholder offer, and plugins have no draft write access. The guest page is
untrusted, and the chrome view is drawn below the guest, so it cannot overlay
the page.

## Decision

Main owns picking. The chrome asks Main to start Chromium's inspect mode
(`Overlay`) on the visible page. The chrome waits for inspect mode before
inviting the click. Automated pointer input must not become a user's pick.
Main serializes the element in an isolated world in its document, with
bounded traversal and output. It omits active content, redacts credential
controls and strips URL credentials, queries and fragments. It does not
capture the computed accessibility tree: a name derived from a different
control can include its live value. The markup never passes through
the chrome view. The panel channels are answered only for the bundled
`pi.browser` chrome view that holds `browser.cdp`. They are not a plugin API.

Clicking the element is the user's choice to reference it, so a completed
pick adds it to the chat at once, with no second choice or confirmation.
Main opens a one-use message port to the main window. An eligible Composer
requests a localized file name. Main uses the existing pasted-file writer
to save the HTML in that session's scratch directory (ADR 0059). Only after
checking ownership and cancellation again does Main hand off the file for
insertion. This grant is the commit point. Before it, cancellation discards
the temporary file; after it, the Renderer rechecks the intended draft and
acknowledges insertion or refusal. A reload or destroyed Renderer loses its
in-memory draft, so unacknowledged files are discarded. A live Renderer
that misses the acknowledgement deadline can still own a reference, so
that case follows normal session scratch retention. The card is
the confirmation; the Browser shows failure if no insertion is confirmed.

## Consequences

The user writes the request and sends the draft. Adding does not start a
turn. The agent reads the file through normal attachment and tool paths. What
the user says about the element is ordinary prompt text in the Composer, not
a structured annotation. This change does not restore the annotations
removed by ADR 0268. The file reaches the session scratch only after the user
clicks an element in inspect mode. An unwanted card is removed like any other card.
This is a reference to page content, not a guarantee that arbitrary text
in the selected subtree contains no private data. The user reviews it before sending.
Picking needs no new plugin permission or clipboard grant. A third-party
plugin gains neither the channels nor Composer access.

Cross-origin iframes render in their own process, where the page's inspect
mode cannot reach. A pick therefore auto-attaches them (and frames nested in
them) through the guest's debugger, inspects each in its own session, reads
the clicked node in the session that reported it, and detaches them all when
it ends. The header names the frame's document URL, and the selector is
relative to that document. The markup has no screenshot or computed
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
- Write a note in the Browser chrome and send it with the element: the user
  would compose the request in a second editor beside the Composer, and the
  narrow chrome would take room from the page. The Composer already holds
  the draft, cards, and model choice.
- Ask for Add to chat or Copy after the pick, or confirm the add in the
  chrome: the click already says which element the user means, and a second
  step in the narrow chrome slows the common path. Copy was dropped; the
  markup is in the attached file. The issue's original sketch offered both.
- Round-trip a result from the Composer like ADR 0333: the chrome would wait
  on renderer state. The relay is a user gesture, and a refusal is visible as
  a toast in the window the user is moved to.
