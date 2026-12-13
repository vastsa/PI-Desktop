import { readTranscriptModule } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const activityGroupSource = await readTranscriptModule("ActivityGroup.tsx");
const activityItemsSource = await readTranscriptModule("ActivityItems.tsx");
const assistantTurnSource = await readTranscriptModule("AssistantTurnBody.tsx");
const turnProcessSource = await readFile(
  new URL("../src/lib/turn-process.ts", import.meta.url),
  "utf8",
);

test("flat mode renders one outer process and no activity-group wrapper", () => {
  assert.match(assistantTurnSource, /resolveTranscriptDisplayMode/);
  assert.match(assistantTurnSource, /segmentTurnProcess\(process, displayMode\)/);
  assert.match(activityGroupSource, /displayMode === "flat"/);
  assert.match(activityGroupSource, /return <>\{renderedItems\}<\/>/);
  assert.match(turnProcessSource, /mode === "flat"/);
  assert.match(turnProcessSource, /parts: \[\.\.\.parts\]/);
});

test("command-first and fully-folded use distinct process segmentation", () => {
  assert.match(turnProcessSource, /mode === "fully-folded"/);
  assert.match(turnProcessSource, /coalesceProcessActivityParts\(parts\)/);
  assert.match(turnProcessSource, /isStandaloneRunActivity\(item\)/);
});

test("reasoning rows start open only while they are still streaming", () => {
  assert.doesNotMatch(activityGroupSource, /thinkingDefaultOpen/);
  assert.match(activityItemsSource, /<ThinkingRow[\s\S]*?\n\s*autoOpen=\{thinkingRowStartsOpen\(/);
});
