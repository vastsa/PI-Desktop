import assert from "node:assert/strict";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();

function rule(selectorPattern) {
  const block = styles.match(
    new RegExp(`${selectorPattern}\\s*\\{[\\s\\S]*?\\}`, "m"),
  )?.[0];
  assert.ok(block, `missing rule ${selectorPattern}`);
  return block;
}

test("Windows insets the transcript scrollbar off the native resize band", () => {
  const base = styles.match(/^\.thread-scroll \{([^}]*)\}/m)?.[1] ?? "";
  assert.ok(base);
  // Other platforms keep the scrollbar on the pane edge.
  assert.doesNotMatch(base, /border-right|padding-left/);
  // issue #3255: the win32 resize band covers the scrollbar's thumb.
  const win32 = rule(':root\\[data-platform="win32"\\] \\.thread-scroll');
  const inset = win32.match(/--thread-edge-resize-inset:\s*(\d+)px;/)?.[1];
  assert.ok(Number(inset) >= 8, `inset ${inset}px must clear a 4px band`);
  assert.match(
    win32,
    /border-right:\s*var\(--thread-edge-resize-inset\)\s+solid\s+transparent;/,
  );
  // The element box still spans the pane, so the inset strip keeps hovering
  // and wheeling the scroller; the same inset on the left keeps the content
  // box centered where the other platforms have it.
  assert.match(win32, /padding-left:\s*var\(--thread-edge-resize-inset\);/);
});

test("the Windows band compensation keeps the transcript column geometry", () => {
  const content = rule(':root\\[data-platform="win32"\\] \\.thread-content');
  const width = content.match(/width:\s*min\(([\s\S]*?)\);/)?.[1] ?? "";
  assert.ok(width);
  assert.match(width, /calc\(/);
  assert.match(width, /100% - 2 \* var\(--chat-width-handle-gutter, 24px\)/);
  // The inset is added back to the band so its width and content bounds match
  // the other platforms.
  assert.match(width, /\+\s*2 \* var\(--thread-edge-resize-inset, 0px\)/);
  assert.match(width, /var\(--chat-content-max-width\)/);
});
