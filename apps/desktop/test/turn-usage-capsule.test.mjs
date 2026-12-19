import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const LOCALES = ["en", "zh-CN", "zh-TW", "tr", "de", "es", "fr", "ko", "pt-BR", "ru"];

const [capsule, shared, css, componentSpec, ...catalogs] = await Promise.all([
  read("../src/features/chat/transcript/TurnUsageCapsule.tsx"),
  read("../src/features/chat/transcript/shared.tsx"),
  read("../src/styles/messages.css"),
  read("../../../docs/spec/04-ux/08-component-spec.md"),
  ...LOCALES.map((locale) =>
    read(`../../../packages/i18n/src/locales/${locale}/index.ts`),
  ),
]);

test("MessageMeta places the capsule immediately after the model chip", () => {
  const modelChip = shared.indexOf("message-meta-chip model");
  const capsuleUsage = shared.indexOf("<TurnUsageCapsule");
  assert.ok(modelChip > -1, "the model chip is still rendered");
  assert.ok(capsuleUsage > modelChip, "the capsule follows the model chip");
  assert.match(
    shared,
    /message-meta-chip model[\s\S]{0,400}?<TurnUsageCapsule/,
  );
  assert.doesNotMatch(shared, /<TurnUsageCapsule[\s\S]{0,200}?message-meta-chip model/);
});

test("the capsule renders only from turn usage and replaces the legacy chip", () => {
  assert.match(shared, /turnUsageBreakdown\(usage\)\.totalTokens > 0/);
  assert.match(shared, /usage && showTurnUsage/);
  assert.match(shared, /responseOutputEstimated/);
  assert.match(shared, /estimated=\{responseOutputEstimated\}/);
  assert.match(capsule, /estimated\s*\?/);
  assert.match(capsule, /chat\.usageThroughputEstimated/);
  assert.match(shared, /const showThroughput = !usage && throughput !== undefined/);
  assert.match(shared, /showThroughput \? \(/);
  assert.match(shared, /!modelId && !showThroughput && !showTurnUsage/);
});

test("the capsule stays compact and the portaled overlay respects reduced motion", async () => {
  const styles = await read("../src/styles/usage-details.css");
  assert.match(capsule, /portalToBody\(popover\)/);
  assert.match(capsule, /aria-haspopup="dialog"/);
  assert.match(capsule, /chat\.usageTurnAria/);
  assert.match(css, /\.turn-usage-capsule \{[\s\S]*?font-variant-numeric: tabular-nums/);
  assert.match(styles, /\.turn-usage-popover \{[\s\S]*?position: fixed/);
  assert.match(styles, /background: var\(--ds-bg-elevated-opaque\)/);
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?transition: none;[\s\S]*?animation: none;/);
  assert.doesNotMatch(styles, /#[\da-f]{3,8}\b/i);
});

test("every locale adds the turn aria label and total label exactly once", () => {
  for (const [index, locale] of LOCALES.entries()) {
    const source = catalogs[index];
    assert.equal(
      (source.match(/"?usageTurnAria"?\s*:/g) ?? []).length,
      1,
      `${locale} defines usageTurnAria once`,
    );
    assert.equal(
      (source.match(/"?usageTotal"?\s*:/g) ?? []).length,
      1,
      `${locale} defines usageTotal once`,
    );
    assert.match(
      source,
      /"?usageTurnAria"?\s*:\s*"[^"]*\{\{speed\}\}[^"]*\{\{count\}\}[^"]*"/,
      `${locale} keeps speed and count placeholders`,
    );
  }
});

test("the component spec documents the capsule aggregate and its boundary", () => {
  assert.match(componentSpec, /turn usage capsule/i);
  assert.match(componentSpec, /summed\s+across the visual turn's assistant messages/);
  assert.match(componentSpec, /reasoning tokens/);
  assert.match(
    componentSpec,
    /last-request\s+occupancy stays deliberately distinct/,
  );
});
