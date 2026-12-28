import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const styles = await readFile(new URL("../src/styles/composer.css", import.meta.url), "utf8");

test("the bounded composer exposes overflow scrolling", () => {
  const inputRule = styles.match(/\.composer-input\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(inputRule, /max-height:\s*7lh;/);
  assert.match(inputRule, /overflow-y:\s*auto;/);
  assert.doesNotMatch(inputRule, /overflow-y:\s*hidden;/);
});
