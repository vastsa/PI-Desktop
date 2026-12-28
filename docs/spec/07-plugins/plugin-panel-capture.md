# DS-05: Plugin API and IPC supplement — `view.captureRegion`

```js
const { dataUrl, width, height, source } = await window.pluginBridge.invoke(
  "view.captureRegion", { x: 12, y: 80, width: 320, height: 180 },
);
```

Only the authenticated top frame of a visible detached panel or attached
work-panel view may invoke this host channel. Widgets are excluded. The
current local file must match the first navigation entry's path. Descendant
frames must be inline (`about:srcdoc` or `about:blank`). No caller-selected
page, URL, script, permission, target ID or output path is accepted.

Pass exactly four safe integers in viewport CSS pixels, relative to the
sender's top left, not the screen or scrolled document. Origins are
nonnegative; dimensions are positive. The region must fit without clipping.
Main rounds zoomed edges to DIPs. Both rectangles must be nonempty and at
most 4096 per edge and 8,388,608 square units. At most one request per
sender and two overall may be in flight; starts per sender must be at least
250 ms apart. Excess calls reject without queuing.

Success returns `{ dataUrl: string, width: number, height: number, source:
"live" }` with a base64 PNG and requested CSS dimensions. Invalid inputs,
ineligible surfaces, empty images or lost authorization reject. A destroyed
sender retains the bridge's existing teardown behavior. Capture never falls
back to the parent window. No files are created.

[Decision](../../adr/plugin-panel-capture.md) · [E2E](../06-delivery/e2e/plugin-panel-capture.md)
