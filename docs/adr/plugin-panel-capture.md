# ADR: Capture a region of the invoking plugin surface

- Status: Proposed

## Context

A plugin needs the composited pixels of its live preview, including inline `srcdoc` content. DOM reconstruction may not match Chromium. A screen or window screenshot could include chat, other plugins or unrelated applications.

## Decision

Reserve `view.captureRegion` on the asynchronous panel bridge. Main checks the current top frame and visible native attachment, derives viewport geometry from the host, and calls `capturePage` only on the sender. Bound concurrent work and crop sizes. Inactive views and external frame trees fail rather than falling back to a wider capture.

## Consequences

The channel no longer reaches a plugin-defined async handler of the same name. Older hosts may forward it there; clients must validate the result and handle unavailability. Other channels retain their existing dispatch. See the [bridge supplement](../spec/07-plugins/plugin-panel-capture.md).
