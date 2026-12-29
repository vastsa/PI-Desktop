/**
 * #3231: the composer clips drafts past the 7-line cap, so a caret placed
 * below the fold must scroll the editable to itself, and the editable must
 * scroll at all instead of hiding the overflow.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

function loadFunctions(path, names, globals = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const tree = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true);
  const code = names
    .map(name => {
      const node = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
      assert.ok(node, name);
      return ts.transpileModule(node.getText(tree).replace(/^export\s+/, ""), {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText;
    })
    .join("\n");
  return vm.runInNewContext(`${code}\n({ ${names.join(", ")} });`, globals);
}

const editorTs = "../src/features/chat/composer/editor.ts";
const scrollGlobals = { Element: class Element {} };
const loadScroll = () => loadFunctions(editorTs, ["scrollCaretIntoEditor", "caretRect"], scrollGlobals).scrollCaretIntoEditor;

const composerStyles = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");

test("the composer input scrolls past its line cap instead of clipping it", () => {
  assert.match(composerStyles, /\.composer-input\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.doesNotMatch(composerStyles, /\.composer-input\s*\{[^}]*overflow-y:\s*hidden;/s);
});

test("a caret below or above the fold scrolls the editable to it", () => {
  const scroll = loadScroll();
  const box = () => ({ top: 100, bottom: 200 });
  const editor = (scrollTop = 0) => ({ scrollTop, getBoundingClientRect: box });
  const caret = (top, bottom) => ({
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top }),
  });

  const below = editor();
  scroll(below, caret(190, 210));
  assert.equal(below.scrollTop, 10);

  const above = editor(80);
  scroll(above, caret(60, 80));
  assert.equal(above.scrollTop, 40);

  const visible = editor(24);
  scroll(visible, caret(110, 130));
  assert.equal(visible.scrollTop, 24);
});

test("the editable scrolls whenever a caret is placed programmatically", () => {
  const editorSource = readFileSync(
    new URL("../src/features/chat/composer/editor.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    editorSource,
    /selection\.addRange\(range\);\s*\n\s*scrollCaretIntoEditor\(el, range\);/,
  );
});

test("an unrendered caret does not move the scroll position", () => {
  const scroll = loadScroll();
  const editor = { scrollTop: 12, getBoundingClientRect: () => ({ top: 100, bottom: 200 }) };
  const range = {
    getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }),
    getClientRects: () => [],
    endContainer: { childNodes: [] },
    endOffset: 0,
  };
  scroll(editor, range);
  assert.equal(editor.scrollTop, 12);
});

test("a caret before the tail placeholder scrolls to the line the placeholder paints", () => {
  class Placeholder extends scrollGlobals.Element {
    getBoundingClientRect() {
      return { top: 190, bottom: 210, height: 20 };
    }
  }
  const placeholder = new Placeholder();
  const scroll = loadScroll();
  const editor = { scrollTop: 0, getBoundingClientRect: () => ({ top: 100, bottom: 200 }) };
  scroll(editor, {
    getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }),
    getClientRects: () => [],
    endContainer: { childNodes: [placeholder] },
    endOffset: 0,
  });
  assert.equal(editor.scrollTop, 10);
});

test("a caret with client rects but a zero bounding rect scrolls to its first client rect", () => {
  const scroll = loadScroll();
  const editor = { scrollTop: 0, getBoundingClientRect: () => ({ top: 100, bottom: 200 }) };
  scroll(editor, {
    getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }),
    getClientRects: () => [{ top: 190, bottom: 210, height: 20 }],
    endContainer: { childNodes: [] },
    endOffset: 0,
  });
  assert.equal(editor.scrollTop, 10);
});
