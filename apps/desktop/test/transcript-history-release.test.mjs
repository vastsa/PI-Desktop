import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { TRANSCRIPT_WINDOW_MIN } = await import("../src/lib/transcript-window.ts");
const { prefixHoldsReaderState, shouldReleaseHistoryPrefix } = await import(
  "../src/lib/transcript-history-release.ts"
);

const MOUNTED = TRANSCRIPT_WINDOW_MIN + 20;

/**
 * The release decision only reads top-level rows, focus, selection, stateful
 * descendants, and row geometry; this stand-in reproduces those reads.
 */
function transcript({ held = null, prefixBottom = -10 } = {}) {
  const activeElement = held === "focus" ? {} : null;
  const rows = Array.from({ length: MOUNTED + 1 }, (_, index) => ({
    contains: (node) => index === 0 && held === "focus" && node === activeElement,
    querySelector: () => (index === 0 && held === "stateful" ? {} : null),
    getBoundingClientRect: () => ({
      bottom: index < MOUNTED - TRANSCRIPT_WINDOW_MIN ? prefixBottom : 0,
    }),
  }));
  const rowList = held === "selection" ? [rows[0], rows[0], ...rows.slice(1)] : rows;
  const selection = {
    isCollapsed: held !== "selection",
    containsNode: (node) => held === "selection" && node === rows[0],
  };
  return {
    ownerDocument: { activeElement, getSelection: () => selection },
    querySelectorAll: () => rowList,
  };
}

function scroller({ clientHeight = 600, scrollHeight = 1500, scrollTop = 900 } = {}) {
  return { clientHeight, scrollHeight, scrollTop, getBoundingClientRect: () => ({ top: 0 }) };
}

const base = {
  mounted: MOUNTED, paneVisible: true, isRunning: false, isFollowing: true, blockingOverlay: false,
};

test("a visible pinned pane releases history once the prefix is above the viewport", () => {
  const content = transcript();
  assert.equal(shouldReleaseHistoryPrefix({ ...base, scroller: scroller(), content }), true);
  assert.equal(shouldReleaseHistoryPrefix({
    ...base, scroller: scroller({ scrollTop: 400 }), content,
  }), false, "a pane above the bottom must not release");
  assert.equal(shouldReleaseHistoryPrefix({
    ...base, scroller: scroller(), content: transcript({ prefixBottom: 40 }),
  }), false, "a prefix still on screen must not release");
  assert.equal(shouldReleaseHistoryPrefix({
    ...base, blockingOverlay: true, scroller: scroller(), content,
  }), false, "a blocking overlay pauses the release");
});

test("a hidden pinned pane releases without geometry but keeps reader-held prefix", () => {
  const hidden = { clientHeight: 0, scrollHeight: 0, scrollTop: 0 };
  const run = (overrides = {}, content = transcript()) => shouldReleaseHistoryPrefix({
    ...base, paneVisible: false, scroller: scroller(hidden), content, ...overrides,
  });
  // A hidden pane reports no usable geometry; that must not block the release.
  assert.equal(run(), true);
  assert.equal(run({}, transcript({ held: "focus" })), false, "focused prefix content must survive");
  assert.equal(run({}, transcript({ held: "selection" })), false, "selected prefix content must survive");
  assert.equal(run({}, transcript({ held: "stateful" })), false, "stateful prefix content must survive");
  assert.equal(run({ isFollowing: false }), false, "a hidden reader parked in history keeps its window");
  assert.equal(run({ isRunning: true }), false, "a running hidden turn keeps its rows");
});

test("the steady-state floor has nothing to release", () => {
  assert.equal(shouldReleaseHistoryPrefix({
    ...base, mounted: TRANSCRIPT_WINDOW_MIN, paneVisible: false,
    scroller: scroller({ clientHeight: 0 }),
    content: { ownerDocument: { getSelection: () => null }, querySelectorAll: () => [] },
  }), false);
  assert.equal(prefixHoldsReaderState({ ownerDocument: { getSelection: () => null }, querySelectorAll: () => [] }, MOUNTED), true,
    "a row count that disagrees with the mounted window holds the window");
});
