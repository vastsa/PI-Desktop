import assert from "node:assert/strict";
import test from "node:test";
import { readTranscriptModule } from "./helpers/source-contracts.mjs";
import {
  captureTranscriptTextAnchor,
  isTranscriptTextAnchorInViewport,
  transcriptReaderMovement,
} from "../src/lib/transcript-reading-anchor.ts";

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `expected section between ${startMarker} and ${endMarker}`);
  return source.slice(start, end);
}

test("a mandatory shrink clamp is not reader displacement", () => {
  assert.equal(transcriptReaderMovement(800, 500, 1000, 500), 0);
  assert.equal(transcriptReaderMovement(800, 800, 1400, 500), 0);
});
test("reader movement in the clamped layout is still applied", () => {
  assert.equal(transcriptReaderMovement(800, 450, 1000, 500), -50);
  assert.equal(transcriptReaderMovement(500, 540, 1500, 500), 40);
});
test("viewport growth, underfill and fractional offsets retain legal geometry", () => {
  assert.equal(transcriptReaderMovement(800, 500, 1500, 1000), 0);
  assert.equal(transcriptReaderMovement(200, 0, 400, 500), 0);
  assert.equal(transcriptReaderMovement(800.25, 450.125, 1000, 500), -49.875);
});
test("own compensation is rebased before its queued scroll event", () => {
  assert.equal(transcriptReaderMovement(300, 300, 1000, 500), 0);
  assert.equal(transcriptReaderMovement(300, 260, 1000, 500), -40);
});

test("isTranscriptTextAnchorInViewport tracks cached line visibility without DOM queries", () => {
  assert.equal(isTranscriptTextAnchorInViewport({ offset: 40, height: 22 }, 800), true);
  assert.equal(isTranscriptTextAnchorInViewport({ offset: -21, height: 22 }, 800), true);
  assert.equal(isTranscriptTextAnchorInViewport({ offset: -22, height: 22 }, 800), false);
  assert.equal(isTranscriptTextAnchorInViewport({ offset: 799, height: 22 }, 800), true);
  assert.equal(isTranscriptTextAnchorInViewport({ offset: 800, height: 22 }, 800), false);
  assert.equal(isTranscriptTextAnchorInViewport({ offset: 40, height: 0 }, 800), false);
});

test("a non-text row skips viewport reads and anchors late prose when it becomes visible", (t) => {
  const previousDocument = globalThis.document;
  const previousNodeFilter = globalThis.NodeFilter;
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousNodeFilter === undefined) delete globalThis.NodeFilter;
    else globalThis.NodeFilter = previousNodeFilter;
  });
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  globalThis.document = {
    createTreeWalker: () => ({ nextNode: () => null }),
  };
  let blockTop = 910;
  const block = {
    dataset: { sourceStart: "10", sourceEnd: "42" },
    textContent: "Anchored paragraph",
    getBoundingClientRect: () => ({ top: blockTop, bottom: blockTop + 24, height: 24 }),
  };
  let reads = 0;
  const scroller = {
    getBoundingClientRect() {
      reads++;
      return { top: 100, bottom: 900, height: 800 };
    },
  };
  const blocks = [];
  const row = { querySelectorAll: () => blocks };
  for (let i = 0; i < 120; i++) {
    assert.equal(captureTranscriptTextAnchor(scroller, row), undefined);
  }
  assert.equal(reads, 0);
  assert.equal(captureTranscriptTextAnchor(scroller, null), undefined);
  assert.equal(reads, 0);

  blocks.push(block);
  assert.equal(captureTranscriptTextAnchor(scroller, row), undefined);
  blockTop = 145;
  const point = captureTranscriptTextAnchor(scroller, row);
  assert.equal(reads, 2);
  assert.equal(point.offset, 45);
  assert.equal(point.height, 24);
  assert.equal(point.sourceStart, "10");
  assert.equal(point.sourceEnd, "42");
});

test("history paging track advances cached geometry without per-scroll DOM reflows", async () => {
  const pagingSource = await readTranscriptModule("hooks/useTranscriptHistoryPaging.ts");
  const trackBody = sliceBetween(pagingSource, "const track = useCallback", "const restore = useCallback");
  assert.match(trackBody, /isTranscriptTextAnchorInViewport\(/);
  assert.doesNotMatch(trackBody, /resolveTranscriptTextAnchor\(/);
  const restoreBody = sliceBetween(pagingSource, "const restore = useCallback", "const run = useCallback");
  assert.match(restoreBody, /resolveTranscriptTextAnchor\(/);
});
