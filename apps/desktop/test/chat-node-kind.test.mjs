import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { chatNodeKind, chatNodeMonogram } = await import(
  "../src/lib/chat-node-kind.ts"
);

test("chat nodes share one type family and extension badge", () => {
  const samples = [
    [{ name: "component.tsx" }, "code", "TSX"],
    [{ name: "README.md" }, "file", "MD"],
    [{ name: "assets.zip" }, "archive", "ZIP"],
    [{ name: "report.xlsx" }, "sheet", "XLS"],
    [{ name: "shot.png" }, "image", null],
    [{ name: "voice.mp3" }, "audio", null],
    [{ name: "demo.mp4" }, "video", null],
    [{ name: "docs", kind: "directory" }, "dir", null],
    [{ name: "explorer", kind: "agent" }, "agent", null],
    [{ name: "review", kind: "skill" }, "skill", null],
    [{ name: "Nightly review", kind: "session" }, "session", null],
    [{ name: "mark", plugin: { kind: "mark" } }, "plugin", null],
    [{ name: "2 folded", plugin: { kind: "fold" } }, "fold", null],
  ];

  for (const [input, family, monogram] of samples) {
    assert.equal(chatNodeKind(input), family, input.name);
    assert.equal(chatNodeMonogram(family, input.name), monogram, input.name);
  }
});

test("a saved file range keeps the file's family instead of becoming generic", () => {
  assert.equal(
    chatNodeKind({
      kind: "file",
      name: "editor.ts",
      mimeType: "text/typescript",
    }),
    "code",
  );
  assert.equal(chatNodeMonogram("code", "editor.ts"), "TS");
});
