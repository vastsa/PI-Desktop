import assert from "node:assert/strict";
import test from "node:test";

import {
  fitThinkingExcerpt,
  settledThinkingExcerpt,
  tailThinkingExcerpt,
  THINKING_EXCERPT_WINDOW,
} from "../src/features/chat/transcript/thinking-excerpt.ts";

// A deterministic stand-in for the row's font: every code point is 10px wide.
const perCharacter = (text) => Array.from(text).length * 10;
const count = (text) => Array.from(text).length;

test("the candidate collapses whitespace and keeps the newest reasoning", () => {
  assert.deepEqual(tailThinkingExcerpt("first line\n\n  then\tthis "), {
    text: "first line then this",
    truncated: false,
  });
  const candidate = tailThinkingExcerpt(
    `${"早".repeat(40)}${"新".repeat(THINKING_EXCERPT_WINDOW)}`,
  );
  assert.equal(candidate.truncated, true);
  assert.equal(count(candidate.text), THINKING_EXCERPT_WINDOW);
  assert.ok(candidate.text.endsWith("新"));
  assert.ok(!candidate.text.includes("早"));
});

test("the excerpt window never splits a surrogate pair", () => {
  const candidate = tailThinkingExcerpt(`${"a".repeat(10)}${"🙂".repeat(THINKING_EXCERPT_WINDOW)}`);
  assert.equal(candidate.truncated, true);
  assert.ok(candidate.text.isWellFormed());
});

test("settled reasoning keeps its newest text", () => {
  assert.deepEqual(settledThinkingExcerpt("an early thought, the final thought"), {
    text: "an early thought, the final thought",
    truncated: false,
  });
});

test("fitting keeps the newest characters that fit the row width", () => {
  const candidate = { text: "0123456789", truncated: false };
  assert.equal(fitThinkingExcerpt(candidate, 100, perCharacter), "0123456789");
  assert.equal(fitThinkingExcerpt(candidate, 95, perCharacter), "…23456789");
  assert.equal(fitThinkingExcerpt(candidate, 25, perCharacter), "…9");
  assert.equal(fitThinkingExcerpt(candidate, 5, perCharacter), "");
});

test("a candidate cut to its window keeps the ellipsis even when it fits", () => {
  const candidate = { text: "0123456789", truncated: true };
  assert.equal(fitThinkingExcerpt(candidate, 500, perCharacter), "…0123456789");
  assert.equal(fitThinkingExcerpt(candidate, 45, perCharacter), "…789");
});

test("the fit reserves the safety width the row asks for", () => {
  const candidate = { text: "0123456789", truncated: false };
  assert.equal(fitThinkingExcerpt(candidate, 100, perCharacter, 10), "…23456789");
});

test("a wider row paints more of the newest reasoning than a narrow one", () => {
  const candidate = tailThinkingExcerpt("a".repeat(THINKING_EXCERPT_WINDOW));
  const narrow = fitThinkingExcerpt(candidate, 300, perCharacter);
  const wide = fitThinkingExcerpt(candidate, 900, perCharacter);
  assert.equal(count(narrow), 30);
  assert.equal(count(wide), 90);
  assert.ok(narrow.startsWith("…") && wide.startsWith("…"));
  assert.ok(wide.endsWith(narrow.slice(-8)));
});
