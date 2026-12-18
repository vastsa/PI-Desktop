import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  shouldMountTranscriptContent, hasStatefulTranscriptContent,
  TRANSCRIPT_CONTENT_ENTER_SCREENS, TRANSCRIPT_CONTENT_EXIT_SCREENS,
} = await import("../src/lib/transcript-content-window.ts");

test("structured Markdown retains lazy diagrams, plugin fences and table preview state", () => {
  for (const source of [
    "```mermaid\ngraph TD; A-->B\n```", "~~~custom-plugin\ninteractive\n~~~",
    "Name | Value\n--- | ---\nA | B", "| Name | Value |\n| :--- | ---: |\n| A | B |",
  ]) assert.equal(hasStatefulTranscriptContent(source), true, source);
  for (const source of ["A paragraph with **bold** and `inline code`.", "A | B is ordinary prose."])
    assert.equal(hasStatefulTranscriptContent(source), false, source);
});

const sample = (changes = {}) => ({
  inRange: false, width: 800, measuredHeight: 200, measuredWidth: 800,
  mounted: true, protected: false, ...changes,
});

test("measured content outside its buffer is released", () => {
  assert.equal(shouldMountTranscriptContent(sample()), false);
  assert.equal(shouldMountTranscriptContent(sample({ mounted: false })), false);
});

test("content inside its buffer stays or returns regardless of its measurement", () => {
  assert.equal(shouldMountTranscriptContent(sample({ inRange: true })), true);
  assert.equal(shouldMountTranscriptContent(sample({ inRange: true, mounted: false, measuredHeight: null })), true);
});

test("the entry buffer sits inside the exit buffer so a boundary cannot oscillate", () => {
  assert(TRANSCRIPT_CONTENT_ENTER_SCREENS < TRANSCRIPT_CONTENT_EXIT_SCREENS);
});

test("unknown, resized, or invalid geometry cannot become a stale placeholder", () => {
  for (const changes of [
    { measuredHeight: null }, { measuredWidth: null }, { width: null }, { width: 700 },
    { measuredHeight: NaN }, { measuredHeight: -1 }, { measuredWidth: Infinity },
    { width: 0 }, { width: NaN },
  ]) assert.equal(shouldMountTranscriptContent(sample(changes)), true, JSON.stringify(changes));
});

test("released content keeps its last placeholder across a width change", () => {
  assert.equal(shouldMountTranscriptContent(sample({ mounted: false, width: 700 })), false);
  assert.equal(shouldMountTranscriptContent(sample({ mounted: false, width: null })), false);
  // A measurement that cannot be a placeholder still renders.
  assert.equal(shouldMountTranscriptContent(sample({ mounted: false, measuredHeight: null })), true);
  assert.equal(shouldMountTranscriptContent(sample({ mounted: false, measuredWidth: Infinity })), true);
});

test("streaming, focused, selected, and navigation-owned content stays mounted", () => {
  assert.equal(shouldMountTranscriptContent(sample({ protected: true })), true);
  assert.equal(shouldMountTranscriptContent(sample({ protected: true, mounted: false })), true);
});

test("a viewport without layout keeps the current state", () => {
  assert.equal(shouldMountTranscriptContent(sample({ inRange: null })), true);
  assert.equal(shouldMountTranscriptContent(sample({ inRange: null, mounted: false })), false);
});
