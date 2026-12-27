import assert from "node:assert/strict";
import test from "node:test";
import { THEME_CSS_MAX_BYTES } from "@pi-desktop/plugin-sdk";
import { sanitizePreviewCss } from "../src/theme-preview/preview-css.ts";

const bytes = (css) => new TextEncoder().encode(css).length;

function cssOfBytes(target) {
  const prefix = ":root{}/*";
  const suffix = "*/";
  const remaining = target - bytes(prefix + suffix);
  const wide = Math.floor(remaining / 3);
  const css = `${prefix}${"字".repeat(wide)}${"a".repeat(remaining - wide * 3)}${suffix}`;
  assert.equal(bytes(css), target);
  return css;
}

test("standalone preview CSS accepts the exact SDK UTF-8 byte limit", () => {
  const css = cssOfBytes(THEME_CSS_MAX_BYTES);
  assert.ok(css.length < THEME_CSS_MAX_BYTES);
  assert.equal(sanitizePreviewCss(css), css);
});

test("standalone preview CSS rejects one UTF-8 byte past the SDK limit", () => {
  const css = cssOfBytes(THEME_CSS_MAX_BYTES + 1);
  assert.throws(() => sanitizePreviewCss(css), (error) => {
    assert.ok(error instanceof TypeError);
    assert.equal(error.message, `theme css exceeds ${THEME_CSS_MAX_BYTES} bytes (${THEME_CSS_MAX_BYTES + 1})`);
    return true;
  });
});

test("standalone preview CSS counts multi-byte characters as UTF-8 bytes", () => {
  const css = `:root{}/*${"字".repeat(Math.ceil(THEME_CSS_MAX_BYTES / 3))}*/`;
  assert.ok(css.length < THEME_CSS_MAX_BYTES);
  assert.ok(bytes(css) > THEME_CSS_MAX_BYTES);
  assert.throws(() => sanitizePreviewCss(css), /theme css exceeds/);
});
