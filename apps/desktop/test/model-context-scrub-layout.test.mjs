import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { formatContextBudget } = await import("../src/lib/context-usage.ts");

const styles = await loadStyles();
const scrubSource = await readFile(
  new URL("../src/features/chat/composer/ModelContextScrub.tsx", import.meta.url),
  "utf8",
);

const cssBlock = (selector) =>
  styles.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`))?.[1] ?? "";

test("context budget labels keep K whole and M at two decimals", () => {
  assert.equal(formatContextBudget(128_000), "128K");
  assert.equal(formatContextBudget(131_100), "131K");
  assert.equal(formatContextBudget(900_000), "900K");
  assert.equal(formatContextBudget(1_000_000), "1.00M");
  assert.equal(formatContextBudget(1_048_576), "1.05M");
  assert.equal(formatContextBudget(1_500_000), "1.50M");
  assert.equal(formatContextBudget(999_600), "1.00M");
});

test("context scrub swaps rest and hover faces without reflowing the row", () => {
  assert.doesNotMatch(styles, /\.model-context-scrub:hover::before/);
  assert.doesNotMatch(styles, /content:\s*"↔"/);
  assert.match(
    styles,
    /\.model-context-scrub-value,\s*\.model-context-hud-value\s*\{[^}]*display:\s*inline-grid;[^}]*font-variant-numeric:\s*tabular-nums;/,
  );
  assert.match(
    styles,
    /\.model-context-scrub-value\s*>\s*\*,\s*\.model-context-hud-value\s*>\s*\*\s*\{[^}]*grid-area:\s*1\s*\/\s*1;/,
  );
  assert.match(styles, /\.model-context-scrub-hover\s*\{\s*visibility:\s*hidden;\s*\}/);
  assert.match(
    styles,
    /\.model-context-scrub:is\(:hover, :focus-visible, \[data-adjusting\]\) \.model-context-scrub-rest:not\(\.model-context-scrub-ghost\)\s*\{[^}]*visibility:\s*hidden;/,
  );
  assert.match(
    styles,
    /\.model-context-scrub:is\(:hover, :focus-visible, \[data-adjusting\]\) \.model-context-scrub-hover:not\(\.model-context-scrub-ghost\)\s*\{[^}]*visibility:\s*visible;/,
  );
  assert.match(styles, /\.model-context-scrub-ghost,[\s\S]*?visibility:\s*hidden;/);
  assert.match(styles, /\.model-context-total-ceiling\s*\{\s*text-decoration:\s*line-through;\s*\}/);
  const percent = cssBlock(".model-context-value-percent");
  assert.match(percent, /min-width:\s*4ch/);
  assert.match(percent, /text-align:\s*right/);
  assert.match(scrubSource, /model-context-scrub-rest/);
  assert.match(scrubSource, /model-context-scrub-hover/);
  assert.match(scrubSource, /<s className="model-context-total-ceiling">/);
  assert.match(scrubSource, /model-context-scrub-ghost/);
  assert.match(scrubSource, /formatContextBudget/);
  assert.match(scrubSource, /IconGauge/);
  assert.match(scrubSource, /data-dragging=/);
  assert.match(scrubSource, /\{percent\}%<\/span>[\s\S]*?model-context-scrub-hover/);
  assert.match(scrubSource, /requestAnimationFrame/);
  assert.match(scrubSource, /onPointerUp=/);
  assert.match(scrubSource, /onPointerCancel=/);
  assert.match(styles, /\.model-context-scrub\[data-dragging\][\s\S]*?cursor:\s*grabbing;/);
  assert.match(styles, /\.composer-model-row:has\(\.model-context-scrub\[data-dragging\]\)/);
});

test("context inspector numeric readouts keep fixed percentage slots", () => {
  for (const selector of [
    ".context-inspector-ring-value",
    ".context-inspector-heading-percent",
    ".context-inspector-window-percent",
  ]) {
    const block = cssBlock(selector);
    assert.match(block, /min-width:\s*4ch/, selector);
    assert.match(block, /text-align:\s*right/, selector);
  }
});
