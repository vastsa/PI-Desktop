import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const styles = await loadStyles();
const toolbarSource = await readFile(
  new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
  "utf8",
);

test("shared tool spinner still right-aligns in transcript rows", () => {
  assert.match(styles, /\.tool-spinner\s*\{[\s\S]*?margin-left:\s*auto;/);
});

test("centred circular composer controls keep the spinner centred (#2966)", () => {
  const reset = styles.match(
    /\.composer-plugin-transform-btn \.tool-spinner,\s*\.stop-btn \.tool-spinner\s*\{([^}]*)\}/,
  );
  assert.notEqual(reset, null, "missing spinner margin reset for centred composer controls");
  assert.match(reset[1], /margin-left:\s*0;/);
});

test("composer transform button renders the shared spinner in its icon slot (#2966)", () => {
  assert.match(toolbarSource, /icon-btn icon-btn-square composer-plugin-transform-btn/);
  assert.match(
    toolbarSource,
    /isActive \? <span className="tool-spinner" aria-hidden="true" \/> : <IconSparkles/,
  );
});
