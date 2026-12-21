import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { MAX_FILE_LINE_REFERENCES } = await import("@pi-desktop/shared");
const { createFileReference } = await import(
  "../src/features/chat/composer/editor.ts"
);
const {
  CHIP_PASTE_LINE_LIMIT,
  copyChipSelection,
  pasteChipSelection,
} = await import("../src/features/chat/composer/chip-clipboard.ts");

function clipboard() {
  const data = new Map();
  return {
    data,
    setData: (key, value) => data.set(key, value),
    getData: (key) => data.get(key) ?? "",
  };
}

test("selected chips copy readable labels and paste as independent references", () => {
  const transfer = clipboard();
  const source = createFileReference("src/editor.ts", "editor.ts", "s1", {
    token: "\ue123",
    lineRange: { start: 2, end: 4 },
  });
  const image = createFileReference("/private/photo.png", "photo.png", "s1", {
    kind: "image",
    token: "\ue124",
  });
  const text = `前${source.token}\n${image.token}后`;

  const copied = copyChipSelection(transfer, text, [image, source]);
  assert.equal(transfer.getData("text/plain"), "前editor.ts (2:4)\nphoto.png后");
  assert.doesNotMatch(
    [...transfer.data.values()].join(""),
    /private|src\/editor|[\ue000-\uf8ff]/,
  );

  const pasted = pasteChipSelection(
    transfer,
    copied,
    text,
    [source, image],
    { start: 1, end: text.length },
  );
  assert.deepEqual(
    pasted.references.map((reference) => reference.path),
    [source.path, image.path],
  );
  const [first, second] = pasted.references;
  assert.notEqual(first.id, source.id);
  assert.notEqual(first.token, source.token);
  assert.deepEqual(first.lineRange, source.lineRange);
  assert.equal(pasted.text, `前前${first.token}\n${second.token}后`);
  assert.equal(pasted.caret, pasted.text.length);
});

test("pasting at the caret keeps both the original and copied cards", () => {
  const transfer = clipboard();
  const source = createFileReference("src/editor.ts", "editor.ts", "s1", {
    token: "\ue123",
  });
  const text = `a${source.token}b`;
  const copied = copyChipSelection(transfer, text, [source]);
  const pasted = pasteChipSelection(
    transfer,
    copied,
    text,
    [source],
    { start: 0, end: 0 },
  );
  assert.deepEqual(
    pasted.references.map((reference) => reference.path),
    [source.path, source.path],
  );
  assert.notEqual(pasted.references[0].token, pasted.references[1].token);
  assert.equal(
    pasted.text,
    `a${pasted.references[0].token}ba${pasted.references[1].token}b`,
  );
  assert.equal(pasted.caret, 3);
});

test("stale clipboard text cannot restore a card", () => {
  const transfer = clipboard();
  const source = createFileReference("src/editor.ts", "editor.ts", "s1", {
    token: "\ue123",
  });
  const copied = copyChipSelection(transfer, `see ${source.token}`, [source]);
  transfer.setData("text/plain", "unrelated");
  assert.equal(
    pasteChipSelection(transfer, copied, "draft", [source], {
      start: 0,
      end: 0,
    }),
    null,
  );
  assert.equal(copyChipSelection(transfer, "plain", [source]), null);
  assert.equal(
    pasteChipSelection(transfer, null, "draft", [source], {
      start: 0,
      end: 0,
    }),
    null,
  );
});

test("pasting saved line references cannot exceed the existing limit", () => {
  const transfer = clipboard();
  const lineReference = createFileReference("src/editor.ts", "editor.ts", "s1", {
    token: "\ue123",
    lineRange: { start: 1, end: 2 },
  });
  const copied = copyChipSelection(transfer, lineReference.token, [lineReference]);
  const existing = Array.from(
    { length: MAX_FILE_LINE_REFERENCES },
    (_, index) =>
      createFileReference(`src/file-${index}.ts`, undefined, "s1", {
        token: String.fromCodePoint(0xe200 + index),
        lineRange: { start: 1, end: 2 },
      }),
  );
  const prefix = existing.map((reference) => reference.token).join("");
  assert.equal(
    pasteChipSelection(transfer, copied, prefix + lineReference.token, existing, {
      start: prefix.length,
      end: prefix.length + lineReference.token.length,
    }),
    CHIP_PASTE_LINE_LIMIT,
  );
});
