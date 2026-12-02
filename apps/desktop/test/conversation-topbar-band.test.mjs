/**
 * Conversation topbar band coverage.
 *
 * The topbar's right edge is clamped one control-gap short of the
 * viewport-fixed work-panel toggle, and beneath that toggle the transcript
 * scrolls all the way to the window's top edge. The band therefore shifts
 * right over the toggle's corner strip (negative margin-right) and spends the
 * same width as padding-right, so the strip is painted and draggable while
 * every content edge stays where it was (issue #2713).
 *
 * These are source contracts over the effective stylesheet; a rendered-rectangle
 * check would need the layout E2E.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();

/** The declaration block of the first rule whose selector line matches. */
function block(selector) {
  const start = styles.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `${selector} rule is missing`);
  const open = styles.indexOf("{", start);
  return styles.slice(open + 1, styles.indexOf("}", open));
}

function declaration(blockSource, property) {
  // Declarations start after `;` or on their own line (a comment may sit
  // between), so anchoring on `;` alone would miss commented declarations.
  const match = blockSource.match(new RegExp(`[\\n;]\\s*${property}:\\s*([^;]+);`));
  assert.ok(match, `${property} declaration is missing`);
  return match[1].replace(/\s+/g, " ").trim();
}

/** First definition of a token in the cascade, e.g. `--ds-work-panel-toggle-inset: 12px`. */
function token(name) {
  const match = styles.match(new RegExp(`${name}:\\s*(\\d+)px`));
  assert.ok(match, `token ${name} is missing`);
  return Number(match[1]);
}

const topbar = block(".conversation-topbar");

test("the band shifts over the toggle's corner strip and spends the width as padding", () => {
  const margin = declaration(topbar, "margin-right");
  const padding = declaration(topbar, "padding-right");

  // The shift is the clamp's overshoot past the window's right-hand edge, so
  // the box lands exactly on the control lane (Windows/Linux) or the bare
  // window edge (macOS).
  // The stylesheet is prettier-formatted, so the spacing inside `calc(...)`
  // parentheses varies; the token sequence is the contract, not the spacing.
  const marginPattern = /^calc\(\s*-1\s*\*\s*\(\s*var\(--ds-work-panel-toggle-inset\)\s*\+\s*var\(--ds-work-panel-toggle-size\)\s*\+\s*8px\s*-\s*var\(--ct-inline-padding\)\s*\)\s*\)$/;
  assert.match(margin, marginPattern);
  const paddingPattern = /^calc\(\s*var\(--ds-work-panel-toggle-inset\)\s*\+\s*var\(--ds-work-panel-toggle-size\)\s*\+\s*8px\s*\)$/;
  assert.match(padding, paddingPattern);

  // Margin and padding must cancel, or the clamped action group and the title
  // would move relative to the pre-fix layout.
  const inline = Number(
    (topbar.match(/--ct-inline-padding:\s*(\d+)px/) ?? [])[1] ?? "0",
  );
  const inset = token("--ds-work-panel-toggle-inset");
  const size = token("--ds-work-panel-toggle-size");
  const shift = inset + size + 8 - inline;
  const paddingPx = inset + size + 8;
  assert.equal(paddingPx - shift, inline, "padding-right must re-spend the shift");
});

test("the shifted band edge reaches the control lane on Windows/Linux and the window edge on macOS", () => {
  const inset = token("--ds-work-panel-toggle-inset");
  const size = token("--ds-work-panel-toggle-size");
  const controls = token("--ds-window-controls-width");
  const inline = Number(
    (topbar.match(/--ct-inline-padding:\s*(\d+)px/) ?? [])[1] ?? "0",
  );
  const shift = inset + size + 8 - inline;

  // The clamp in the `right` declaration the shift is derived from.
  const right = declaration(topbar, "right");
  const rightPattern = /^max\(\s*anchor\(--main-pane right\)\s*,\s*calc\(\s*var\(--ds-work-panel-toggle-right\)\s*\+\s*var\(--ds-work-panel-toggle-size\)\s*\+\s*8px\s*-\s*var\(--ct-inline-padding\)\s*\)\s*\)$/;
  assert.match(right, rightPattern);

  // Windows/Linux: toggle-right = controls + inset, so
  // clamp − shift = controls. macOS: toggle-right = inset, so
  // clamp − shift = 0. Both identities hold only while the platform overrides
  // in chrome.css keep deriving toggle-right from these tokens.
  const winLinuxClamp = controls + inset + size + 8 - inline;
  assert.equal(winLinuxClamp - shift, controls, "Windows/Linux band must end at the control lane");
  const darwinClamp = inset + size + 8 - inline;
  assert.equal(darwinClamp - shift, 0, "macOS band must end at the window edge");

  // The identity this whole derivation rests on: the platform override makes
  // toggle-right exceed the control lane by exactly the toggle inset.
  const winRight = styles.match(
    /:root\[data-platform="win32"\],\n:root\[data-platform="linux"\] \{\n\s*--ds-work-panel-toggle-right: calc\(\n\s*var\(--ds-window-controls-width\) \+ var\(--ds-work-panel-toggle-inset\)\n\s*\);\n\}/,
  );
  assert.ok(winRight, "the win32/linux toggle-right override is missing");
});
