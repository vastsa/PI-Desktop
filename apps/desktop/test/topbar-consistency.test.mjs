import assert from "node:assert/strict";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const stylesSource = await loadStyles();

function styleBlock(selector) {
  return stylesSource.match(new RegExp(`(?:^|\\n)${selector} \\{[^}]*\\}`))?.[0] ?? "";
}

test("shell titlebar surfaces share the toolbar metric and borderless surface", () => {
  for (const selector of [
    "\\.main-titlebar",
    "\\.conversation-topbar",
  ]) {
    const block = styleBlock(selector);
    assert.match(block, /height:\s*var\(--ds-toolbar-height\);/);
    assert.match(block, /background:\s*var\(--ds-bg-primary\);/);
    assert.match(block, /border-bottom:\s*0;/);
  }
});

test("window chrome reserves the same titlebar height and native control band", () => {
  const controls = styleBlock("\\.window-controls");
  assert.match(controls, /height:\s*var\(--ds-toolbar-height\);/);
  assert.match(controls, /width:\s*var\(--ds-window-controls-width\);/);
  assert.match(stylesSource, /--ds-window-controls-width:\s*120px;/);
  assert.match(stylesSource, /--ds-toolbar-height:\s*46px;/);
});

test("conversation top bar paints the strip short of the window controls band", () => {
  // The right clamp keeps the action lane clear of the fixed toggle, which
  // would otherwise expose transcript rows scrolling underneath as clipped
  // text fragments next to the native-style controls (issue #2759).
  const filler = stylesSource.match(
    /\n\.app-shell:not\(:has\(\.work-panel\)\) \.conversation-topbar::after \{[^}]*\}/,
  )?.[0];
  assert.ok(filler, "expected a ::after strip filling the uncovered gap");
  assert.match(filler, /background:\s*var\(--ds-bg-primary\);/);
  assert.match(filler, /var\(--ds-window-controls-width\)/);
});

test("window control band draws no boundary of its own", () => {
  // D297: the band paints the titlebar tone and nothing else; no side seam.
  const controls = styleBlock("\\.window-controls");
  assert.doesNotMatch(controls, /border-bottom:/);
  assert.doesNotMatch(controls, /border-left/);
  assert.match(controls, /background:\s*var\(--ds-bg-primary\);/);
});

test("sidebar and work-panel headers use the shared toolbar metric", () => {
  assert.match(styleBlock("\\.sidebar-header"), /height:\s*var\(--ds-toolbar-height\);/);
  assert.match(styleBlock("\\.sidebar-header"), /flex:\s*0 0 var\(--ds-toolbar-height\);/);
  assert.match(styleBlock("\\.work-panel-header"), /height:\s*var\(--ds-toolbar-height\);/);
  // The Settings dialog has no titlebar band to clear.
  assert.match(styleBlock("\\.settings-content"), /padding:\s*28px 48px 48px 40px;/);
});
