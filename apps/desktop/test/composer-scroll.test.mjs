import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [styles, editor] = await Promise.all([
  read("../src/styles/composer.css"),
  read("../src/features/chat/composer/editor.ts"),
]);

test("the bounded composer exposes overflow scrolling", () => {
  const inputRule = styles.match(/\.composer-input\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(inputRule, /max-height:\s*7lh;/);
  assert.match(inputRule, /overflow-y:\s*auto;/);
  assert.doesNotMatch(inputRule, /overflow-y:\s*hidden;/);
});

test("programmatic caret placement keeps the caret inside the editor", () => {
  assert.match(editor, /selection\.addRange\(range\);\s*scrollEditorCaretIntoView\(el, range\);/);
  assert.match(editor, /export function scrollEditorCaretIntoView\(el: HTMLElement, range: Range\): void/);
  assert.match(editor, /if \(caret\.top < editor\.top\)[\s\S]*?el\.scrollTop -=/);
  assert.match(editor, /else if \(caret\.bottom > editor\.bottom\)[\s\S]*?el\.scrollTop \+=/);
});
