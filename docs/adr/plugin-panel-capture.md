# DS-05: Capture a region of the invoking plugin surface

Status: Accepted (Q41, Q128)

A plugin needs the composited pixels of its live preview, including inline
`srcdoc` content. DOM reconstruction need not match Chromium rendering. A
screen or window screenshot could include chat, other plugins or unrelated
applications. A URL renderer, hidden browser or debugger would also grant
capabilities unrelated to cropping the current preview.

Reserve `view.captureRegion` on the existing asynchronous panel bridge after
sender authentication. Main checks the current top frame and visible native
attachment, derives viewport geometry from the host, and calls `capturePage`
only on the IPC sender. No new permission, SDK dependency, persistence or
plugin-process service is required. Native capture costs memory and encoding
time, so concurrent work and crop sizes are bounded. Inactive views and
external frame trees must fail rather than fall back to a wider capture.

The channel no longer reaches a plugin-defined async handler of the same
name. Older hosts may forward it there; clients must validate the result
and handle unavailability. Other channels retain their existing dispatch.
See the [bridge supplement](../spec/07-plugins/plugin-panel-capture.md).
