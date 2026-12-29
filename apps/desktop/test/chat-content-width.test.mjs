import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const surfaceSource = await readFile(
  new URL("../src/components/ChatSurface.tsx", import.meta.url),
  "utf8",
);
const handleSource = await readFile(
  new URL("../src/components/ConversationWidthHandles.tsx", import.meta.url),
  "utf8",
);
const widthSource = await readFile(
  new URL("../../../packages/shared/src/chat-content-width.ts", import.meta.url),
  "utf8",
);
const styles = await loadStyles();
const threadContent =
  styles.match(/\.thread-content\s*\{\s*width:[\s\S]*?\}/)?.[0] ?? "";

test("chat surface mounts dual width handles with the track + grip markup", () => {
  assert.match(surfaceSource, /<ConversationWidthHandles \/>/);
  assert.match(handleSource, /data-testid=\{`chat-width-handle-\$\{side\}`\}/);
  assert.match(handleSource, /chatContentWidthFromDrag/);
  assert.match(handleSource, /DEFAULT_CHAT_CONTENT_MAX_WIDTH/);
  assert.match(handleSource, /onDoubleClick=\{onDoubleClick\}/);
  assert.match(handleSource, /nav\.resizeChatWidth/);
  assert.match(handleSource, /className="chat-width-handle-track"/);
  assert.match(handleSource, /className="chat-width-handle-grip"/);
  assert.equal(
    (handleSource.match(/className="chat-width-handle-dot"/g) ?? []).length,
    3,
  );
  assert.match(handleSource, /className="chat-width-handle-hint"/);
  assert.match(handleSource, /activeSide === side && "is-active"/);
});

test("handles stay quiet at rest and show a dashed track with a three-dot grip on hover", () => {
  const base =
    styles.match(
      /\.chat-width-handle-track,\s*\.chat-width-handle-grip,\s*\.chat-width-handle-hint\s*\{[\s\S]*?\}/,
    )?.[0] ?? "";
  assert.match(base, /opacity:\s*0/);
  const track =
    styles.match(/\.chat-width-handle-track\s*\{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(track, /repeating-linear-gradient\(/);
  assert.match(track, /top:\s*0/);
  assert.match(track, /bottom:\s*0/);
  assert.match(track, /var\(--ds-text-primary\) 24%/);
  const grip =
    styles.match(/\.chat-width-handle-grip\s*\{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(grip, /padding:\s*5px 4px/);
  assert.match(grip, /gap:\s*2px/);
  assert.match(grip, /var\(--ds-bg-elevated-opaque\)/);
  assert.match(grip, /0 0 0 2px var\(--ds-bg-primary\)/);
  const dot =
    styles.match(/\.chat-width-handle-dot\s*\{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(dot, /width:\s*2px/);
  assert.match(dot, /height:\s*2px/);
  assert.match(
    styles,
    /\.chat-width-handle:hover \.chat-width-handle-track,\s*\.chat-width-handle:focus-visible \.chat-width-handle-track\s*\{\s*opacity:\s*0\.8/,
  );
  assert.match(
    styles,
    /\.chat-width-handle:hover \.chat-width-handle-grip,\s*\.chat-width-handle:focus-visible \.chat-width-handle-grip\s*\{[\s\S]*?opacity:\s*1/,
  );
  assert.doesNotMatch(styles, /\.chat-width-handle::before/);
});

test("dragging fills grip and track with the accent and hints only the dragged handle", () => {
  assert.match(
    styles,
    /\.chat-width-handle\.is-resizing \.chat-width-handle-grip,\s*\.chat-surface\[data-chat-resizing="true"\] \.chat-width-handle-grip\s*\{[\s\S]*?background:\s*var\(--ds-accent\)/,
  );
  assert.match(
    styles,
    /\.chat-width-handle\.is-resizing \.chat-width-handle-track,[\s\S]*?var\(--ds-accent\) 60%/,
  );
  assert.match(
    styles,
    /\.chat-width-handle\.is-resizing \.chat-width-handle-dot,\s*\.chat-surface\[data-chat-resizing="true"\] \.chat-width-handle-dot\s*\{\s*background:\s*var\(--ds-bg-primary\)/,
  );
  assert.match(
    styles,
    /\.chat-width-handle\.is-active \.chat-width-handle-hint\s*\{\s*opacity:\s*1/,
  );
  assert.match(handleSource, /setActiveSide\(side\)/);
  assert.match(handleSource, /setActiveSide\(null\)/);
});

test("the 24px gutter keeps the band and its handles clear of the pane seams", () => {
  assert.match(widthSource, /CHAT_CONTENT_WIDTH_GUTTER = 24/);
  assert.match(styles, /--chat-width-handle-gutter:\s*24px/);
  assert.match(styles, /--chat-width-handle-hit:\s*16px/);
  assert.match(
    styles,
    /\.chat-width-handle\s*\{[\s\S]*?width:\s*var\(--chat-width-handle-hit, 16px\)/,
  );
  assert.match(
    handleSource,
    /setProperty\(\s*"--chat-width-handle-gutter",\s*`\$\{CHAT_CONTENT_WIDTH_GUTTER\}px`,\s*\)/,
  );
  const gutterWidth =
    /calc\(100% - 2 \* var\(--chat-width-handle-gutter, 24px\)\)/;
  assert.match(threadContent, gutterWidth);
  for (const selector of [
    "transcript-settle-veil-band",
    "home-stack-inner",
  ]) {
    const block =
      styles.match(
        new RegExp(`^\\.${selector}\\s*\\{[\\s\\S]*?\\}`, "m"),
      )?.[0] ?? "";
    assert.match(block, gutterWidth);
  }
  const left =
    styles.match(/\.chat-width-handle-left\s*\{[\s\S]*?\}/)?.[0] ?? "";
  const right =
    styles.match(/\.chat-width-handle-right\s*\{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(left, gutterWidth);
  assert.match(right, gutterWidth);
  assert.doesNotMatch(styles, /max\(0px, calc\(\(100% - min\(100%/);
});

test("a squeezed pane keeps min(gutter-clamped 100%, preferred) and does not force 640px", () => {
  assert.match(styles, /--chat-content-max-width:\s*760px/);
  assert.doesNotMatch(
    styles,
    /\.app-shell\.sidebar-collapsed \.main-pane\s*\{[\s\S]*?--chat-content-max-width:\s*640px/,
  );
  assert.match(
    threadContent,
    /min\(\s*calc\(100% - 2 \* var\(--chat-width-handle-gutter, 24px\)\),\s*var\(--chat-content-max-width\)\s*\)/,
  );
});

test("pointerdown keeps click events so double-click reset can fire", () => {
  const down =
    handleSource.match(/const onPointerDown = useCallback\([\s\S]*?\n  \);/)?.[0] ??
    "";
  assert.match(down, /setPointerCapture/);
  assert.doesNotMatch(down, /preventDefault\(\)/);
});

test("dragging the width also scales the per-message prose width", () => {
  // The drag handler publishes the preferred width to every width consumer so
  // the message rows track the band (see applyPreferredWidth). Previously the
  // band widened while --chat-prose-max-width stayed frozen at the .main-pane
  // default of 760px.
  assert.match(
    handleSource,
    /setProperty\("--chat-content-max-width",\s*px\)/,
  );
  assert.match(
    handleSource,
    /setProperty\("--chat-composer-max-width",\s*px\)/,
  );
  assert.match(
    handleSource,
    /setProperty\("--chat-prose-max-width",\s*px\)/,
  );
  // The prose fallback must stay aligned with the banner default so a
  // non-dragged surface still renders both at the same width.
  assert.match(
    styles,
    /--chat-prose-max-width:\s*var\(--chat-content-max-width\)/,
  );
});
