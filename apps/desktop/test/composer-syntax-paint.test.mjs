import assert from "node:assert/strict";
import test from "node:test";
import {
  chipCharacterIndices,
  typedSyntaxRanges,
} from "../src/features/chat/composer/composer-syntax-paint.ts";

test("paints a typed leading /plan or /goal that has not become a chip", () => {
  assert.deepEqual(typedSyntaxRanges("/plan now", new Set()), [
    { start: 0, end: 5, kind: "task" },
  ]);
  assert.deepEqual(typedSyntaxRanges("/planning now", new Set()).filter((r) => r.kind === "task"), []);
  // A trailing-slash query alone is not a task.
  assert.deepEqual(typedSyntaxRanges("/plan", new Set()), [
    { start: 0, end: 5, kind: "task" },
  ]);
});

test("paints typed mentions, links and inline code with boundaries", () => {
  const ranges = typedSyntaxRanges("see @src/app.ts and https://example.com/x plus `x = 1`", new Set());
  const kinds = ranges.map((r) => r.kind);
  assert.ok(kinds.includes("mention"));
  assert.ok(kinds.includes("link"));
  assert.ok(kinds.includes("code"));
  const link = ranges.find((r) => r.kind === "link");
  assert.equal(link.start, 20);
  assert.equal(link.end, 41);
  // Email-style or mid-word @ stays unpainted.
  const solo = typedSyntaxRanges("mail me a@b", new Set());
  assert.deepEqual(solo.filter((r) => r.kind === "mention"), []);
});

test("quoted @ paths with spaces paint as one mention", () => {
  const closed = typedSyntaxRanges('open @"my notes/draft.md" now', new Set());
  assert.deepEqual(closed.filter((r) => r.kind === "mention"), [
    { start: 5, end: 25, kind: "mention" },
  ]);
  // formatFileInsert leaves the quote open while a directory completes.
  const open = typedSyntaxRanges('@"my dir/', new Set());
  assert.deepEqual(open.filter((r) => r.kind === "mention"), [
    { start: 0, end: 9, kind: "mention" },
  ]);
});

test("mentions and links inside inline code stay literal", () => {
  const ranges = typedSyntaxRanges(
    "see `@src/app.ts` and `https://x.dev` ok",
    new Set(),
  );
  assert.deepEqual(ranges.filter((r) => r.kind === "mention"), []);
  assert.deepEqual(ranges.filter((r) => r.kind === "link"), []);
  assert.equal(ranges.filter((r) => r.kind === "code").length, 2);
});

test("chip characters are never painted", () => {
  // A private-use chip character inside a quoted path drops that mention
  // entirely instead of splitting the paint across the chip glyph.
  const value = 'open @"a\uE000b/c.ts"';
  const chip = value.indexOf("\uE000");
  const ranges = typedSyntaxRanges(value, new Set([chip]));
  assert.deepEqual(ranges.filter((r) => r.kind === "mention"), []);
});

test("chipCharacterIndices only accepts private-use chip tokens at their index", () => {
  const value = "a \uE000 b";
  assert.deepEqual([...chipCharacterIndices(value, ["\uE000"])], [2]);
  assert.deepEqual([...chipCharacterIndices(value, ["x"])], []);
});
