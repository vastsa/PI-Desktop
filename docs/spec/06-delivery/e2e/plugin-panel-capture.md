# E2E-PLUGIN-panel-capture — Live preview isolation (DS-05)

Use an isolated Desktop profile and a plugin that paints a distinct preview
inside a visible panel and docked view. Keep unrelated synthetic content in
chat and a second plugin. No external service or screen access is needed.

1. Change the preview color and wait for paint. Invoke the [public bridge](../../07-plugins/plugin-panel-capture.md)
   from the top frame for a nonzero-offset region inside the preview. Decode
   the PNG, check its dimensions, expected colors and `source: "live"`.
2. Repeat after scrolling, with non-default zoom and on a scaled display.
   Verify the second color after another edit. No surrounding host pixels,
   chat text, other plugin or previous preview may appear.
3. Try an overflowing rectangle, an extra target ID, a child frame and a
   hidden tab. Expect no image. Overlap two requests from one sender; only
   one may succeed. A valid request must recover after the cooldown.
4. Verify an unrelated plugin-defined invoke still reaches its handler.
   Close during capture and verify no image reaches a replacement view.
