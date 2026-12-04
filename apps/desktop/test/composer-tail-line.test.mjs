import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { readEditorValue } = await import("../src/features/chat/composer/editor.ts");

test("only real breaks contribute a newline to the draft", () => {
  // The Electron suite checks layout, native selection, input, undo and redo.
  // These nodes exercise only the conversion from editor content to draft text.
  const originalNode = globalThis.Node;
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  try {
    const text = { nodeType: Node.TEXT_NODE, nodeValue: "草稿" };
    const br = (placeholder) => ({
      nodeType: Node.ELEMENT_NODE,
      tagName: "BR",
      hasAttribute: (name) => placeholder && name === "data-composer-tail",
      classList: { contains: () => false },
    });
    const read = (...childNodes) => readEditorValue({ childNodes });
    assert.equal(read(br(true)), "");
    assert.equal(read(text, br(true)), "草稿");
    assert.equal(read(text, br(false), br(true)), "草稿\n");
    assert.equal(read(text, br(false), br(false), br(true)), "草稿\n\n");
  } finally {
    if (originalNode === undefined) delete globalThis.Node;
    else globalThis.Node = originalNode;
  }
});
