import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();
const toolbarSource = await readFile(
  new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
  "utf8",
);
const stopButtonSource = await readFile(
  new URL("../src/features/chat/transcript/SubagentStopButton.tsx", import.meta.url),
  "utf8",
);

/** Every `selector { body }` pair of the inlined stylesheet, in cascade order. */
const rules = [...styles.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  (match) => ({ selector: match[1].trim().replace(/\s+/g, " "), body: match[2] }),
);

/**
 * The left margin a declaration block sets, resolving the shorthand so a
 * `margin: 0 auto` or `margin: 4px 0 6px` cannot silently restate it. `null`
 * means the block leaves the left margin alone.
 */
function leftMargin(body) {
  const longhands = [
    /margin-left:\s*([^;]+);/.exec(body)?.[1],
    /margin-inline-start:\s*([^;]+);/.exec(body)?.[1],
  ].filter((value) => value !== undefined);
  if (longhands.length > 0) return normalize(longhands[longhands.length - 1]);
  const shorthand = /(?:^|[;\s])margin:\s*([^;]+);/.exec(body)?.[1];
  if (shorthand === undefined) return null;
  const parts = shorthand.trim().split(/\s+/);
  // 1-4 values: the left margin is the last of a four-value list, the second of
  // a two- or three-value list, and the only value otherwise.
  const left = parts.length === 4 ? parts[3] : parts.length > 1 ? parts[1] : parts[0];
  return normalize(left);
}

function normalize(value) {
  return value.replace(/!important/, "").trim().replace(/^0(px|%)$/, "0");
}

test("shared tool spinner still right-aligns in transcript rows", () => {
  // Scoped to the declaration itself: a cross-rule match would also accept a
  // later rule that repeats the margin for another element.
  const base = rules.find((rule) => rule.selector === ".tool-spinner");
  assert.notEqual(base, undefined, "missing .tool-spinner declaration");
  assert.equal(leftMargin(base.body), "auto");
});

test("centred circular composer controls keep the spinner centred (#2966)", () => {
  const reset = rules.find(
    (rule) => rule.selector === ".composer-plugin-transform-btn .tool-spinner, .stop-btn .tool-spinner",
  );
  assert.notEqual(reset, undefined, "missing spinner margin reset for centred composer controls");
  assert.equal(leftMargin(reset.body), "0");
});

test("no later rule re-applies the transcript margin inside the centred controls (#2966)", () => {
  assert.doesNotMatch(styles, /^@import\s+["']\.\//m, "a local @import was not inlined into the cascade");
  const scoped = rules.filter(
    (rule) =>
      rule.selector.includes(".tool-spinner") &&
      /\.composer-plugin-transform-btn|\.stop-btn/.test(rule.selector),
  );
  assert.ok(scoped.length > 0, "missing any spinner rule for the centred controls");
  const offenders = scoped
    .filter((rule) => {
      const margin = leftMargin(rule.body);
      return margin !== null && margin !== "0";
    })
    .map((rule) => rule.selector);
  assert.deepEqual(offenders, [], "a later rule overrides the centred-controls spinner margin");
});

test("composer transform button renders the shared spinner in its icon slot (#2966)", () => {
  assert.match(toolbarSource, /icon-btn icon-btn-square composer-plugin-transform-btn/);
  assert.match(
    toolbarSource,
    /isActive \? <span className="tool-spinner" aria-hidden="true" \/> : <IconSparkles/,
  );
});

test("the compact stop button renders the shared spinner while stopping (#2966)", () => {
  const start = stopButtonSource.indexOf("if (compact) {");
  const end = stopButtonSource.indexOf("\n  }\n", start);
  assert.ok(start >= 0 && end > start, "missing the compact stop button branch");
  const compact = stopButtonSource.slice(start, end);
  assert.match(compact, /className="stop-btn"/);
  assert.match(compact, /stoppingRequest \|\| stopping \? <span className="tool-spinner"/);
});
