/**
 * #2978: draft nodes read by type. The chip is an outline tag whose hue names
 * the node's kind (tokens.css), a file wears its extension as the badge, and
 * the composer and the transcript classify a reference the same way.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { chipKind, chipMonogram, paintEditorValue } = await import(
  "../src/features/chat/composer/editor.ts"
);
const { chatNodeKind, chatNodeMonogram } = await import("../src/lib/chat-node-kind.ts");

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [tokens, composerStyles, messagesStyles, shared, directoryCard] = await Promise.all([
  read("../src/styles/tokens.css"),
  read("../src/styles/composer.css"),
  read("../src/styles/messages.css"),
  read("../src/features/chat/transcript/shared.tsx"),
  read("../src/features/chat/DirectoryReferenceCard.tsx"),
]);

const reference = (overrides = {}) => ({
  id: "composer-file-1",
  sessionId: "session-1",
  path: "/repo/editor.ts",
  name: "editor.ts",
  kind: "file",
  ...overrides,
});

test("mixed chip selections paste as independent references without exposing paths", async () => {
  const { copyChipSelection, pasteChipSelection } = await import("../src/features/chat/composer/chip-clipboard.ts");
  const data = new Map();
  const clipboard = { setData: (key, value) => data.set(key, value), getData: key => data.get(key) ?? "" };
  const source = reference({ id: "original", token: "\ue123", lineRange: { start: 2, end: 4 } });
  const image = reference({ token: "\ue124", kind: "image", name: "photo.png", path: "/private/photo.png" });
  const text = `前${source.token}\n${image.token}后`;
  const copied = copyChipSelection(clipboard, text, [image, source]);
  assert.equal(data.get("text/plain"), "前editor.ts (2:4)\nphoto.png后");
  assert.doesNotMatch([...data.values()].join(""), /private|repo|[\ue000-\uf8ff]/);
  const pasted = pasteChipSelection(clipboard, copied, text, [source, image], { start: 1, end: text.length });
  assert.deepEqual(pasted.references.map(item => item.path), [source.path, image.path]);
  const [first, second] = pasted.references;
  assert.notEqual(first.id, source.id);
  assert.notEqual(first.token, source.token);
  assert.deepEqual(first.lineRange, source.lineRange);
  assert.equal(pasted.text, `前前${first.token}\n${second.token}后`);
  assert.equal(pasted.caret, pasted.text.length);
  const prepend = pasteChipSelection(clipboard, copied, text, [source, image], { start: 0, end: 0 });
  assert.deepEqual(prepend.references.slice(2), [source, image]);
  assert.equal(new Set(prepend.references.map(item => item.token)).size, 4);
  assert.equal(pasteChipSelection(clipboard, null, text, [], { start: 0, end: 0 }), null);
  data.set("text/plain", "unrelated");
  assert.equal(pasteChipSelection(clipboard, copied, text, [], { start: 0, end: 0 }), null);
  assert.equal(copyChipSelection(clipboard, "plain", [source]), null);
});

test("draft nodes classify into the fixed type families", () => {
  assert.equal(chipKind(reference()), "code");
  assert.equal(chipKind(reference({ path: "/repo/README.md", name: "README.md" })), "file");
  assert.equal(chipKind(reference({ path: "/repo/docs", name: "docs", kind: "directory" })), "dir");
  assert.equal(chipKind(reference({ path: "/tmp/shot.png", name: "shot.png", kind: "image" })), "image");
  assert.equal(chipKind(reference({ name: "voice.mp3" })), "audio");
  assert.equal(chipKind(reference({ name: "demo.mp4" })), "video");
  assert.equal(chipKind(reference({ name: "assets.zip" })), "archive");
  assert.equal(chipKind(reference({ name: "q3-report.xlsx" })), "sheet");
  // Image extensions count on their own: a sent `@shot.png` has no kind.
  assert.equal(chipKind(reference({ name: "shot.png", kind: "file" })), "image");
  assert.equal(chipKind(reference({ name: "photo.JPG", kind: "file" })), "image");
  // SVG stays a file node, as the transcript has always drawn it.
  assert.equal(chipKind(reference({ name: "diagram.svg" })), "file");
  assert.equal(chipKind(reference({ path: "explorer", name: "explorer", kind: "agent" })), "agent");
  assert.equal(chipKind(reference({ path: "review", name: "review", kind: "skill" })), "skill");
  assert.equal(
    chipKind(reference({ path: "session-2", name: "修复登录卡死", kind: "session" })),
    "session",
  );
  assert.equal(
    chipKind(reference({ path: "", name: "draft-bridge", plugin: { kind: "mark", pluginId: "p", send: "" } })),
    "plugin",
  );
  assert.equal(
    chipKind(reference({ path: "", name: "fold", plugin: { kind: "fold", pluginId: "p", send: "", count: 2 } })),
    "fold",
  );
});

test("a positioned reference keeps the file's family and badge", () => {
  const ranged = reference({ lineRange: { start: 320, end: 470 } });
  assert.equal(chipKind(ranged), "code");
  assert.equal(chipMonogram(ranged), "TS");
});

test("file chips wear their extension, entities keep the family glyph", () => {
  assert.equal(chipMonogram(reference()), "TS");
  assert.equal(chipMonogram(reference({ name: "useComposerDraft.tsx" })), "TSX");
  assert.equal(chipMonogram(reference({ name: "release-notes.md" })), "MD");
  assert.equal(chipMonogram(reference({ name: "assets.zip" })), "ZIP");
  // Four letters keep their first three, the way the badge reads in the design.
  assert.equal(chipMonogram(reference({ name: "q3-report.xlsx" })), "XLS");
  // No extension, or one too long to abbreviate, leaves the family glyph in place.
  assert.equal(chipMonogram(reference({ name: "Makefile" })), null);
  assert.equal(chipMonogram(reference({ name: "App.svelte" })), null);
  // Identity nodes and media never wear an extension badge.
  assert.equal(chipMonogram(reference({ name: "explorer", kind: "agent" })), null);
  assert.equal(chipMonogram(reference({ name: "shot.png", kind: "image" })), null);
  // An image path without an attachment kind still reads as media, so it wears
  // the image glyph instead of a PNG badge.
  assert.equal(chipMonogram(reference({ name: "shot.png", kind: "file" })), null);
  assert.equal(chipMonogram(reference({ name: "voice.mp3" })), null);
});

test("composer and transcript classify one reference the same way", () => {
  // The transcript renders a plain `@path` reference from its leaf name alone
  // (`LinkifiedText` passes no kind or MIME type); a structured attachment adds
  // its `kind` and `mimeType`. Both shapes must agree with the draft for every
  // family the name can decide, and for attachments that carry a MIME type.
  const samples = [
    reference(),
    reference({ name: "report.html", path: "/repo/report.html" }),
    reference({ name: "clip.webm" }),
    reference({ name: "README.md", path: "/repo/README.md" }),
    reference({ path: "/tmp/shot.png", name: "shot.png", kind: "image" }),
    reference({ name: "photo.JPG", kind: "file" }),
    reference({ name: "assets.zip" }),
    reference({ name: "q3-report.xlsx" }),
    reference({ name: "voice.mp3" }),
    // SVG stays a file node, the way the transcript has always drawn it.
    reference({ name: "diagram.svg" }),
  ];
  for (const sample of samples) {
    const draft = chipKind(sample);
    // What LinkifiedText hands FileRefChip for a sent `@path`.
    const sentByName = chatNodeKind({ name: sample.name });
    assert.equal(sentByName, draft, `${sample.name} classified differently after send`);
    assert.equal(
      chatNodeMonogram(sentByName, sample.name),
      chipMonogram(sample),
      `${sample.name} badged differently after send`,
    );
    // What a sent attachment hands FileRefChip.
    const sentAttachment = chatNodeKind({
      kind: sample.kind,
      name: sample.name,
      mimeType: sample.mimeType,
    });
    assert.equal(sentAttachment, draft, `${sample.name} attachment classified differently`);
  }
  // Image paths keep the media family even when only the name reaches the chip.
  assert.equal(chatNodeKind({ name: "shot.png" }), "image");
  assert.equal(chatNodeKind({ name: "clip.webm" }), "video");
  assert.equal(chatNodeKind({ name: "report.html" }), "code");
  // A name whose family only its MIME type tells keeps that family while an
  // attachment carries the MIME type; the bare `@path` text left after send has
  // no MIME, so it falls back to the document family (documented in E2E-180).
  assert.equal(chipKind(reference({ name: "notes.unknown", mimeType: "text/javascript" })), "code");
  assert.equal(
    chatNodeKind({ kind: "file", name: "notes.unknown", mimeType: "text/javascript" }),
    "code",
  );
  assert.equal(chatNodeKind({ name: "notes.unknown" }), "file");
});

function fakeElement(tagName) {
  return {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    className: "",
    dataset: {},
    attrs: {},
    children: [],
    childNodes: [],
    title: "",
    textContent: "",
    innerHTML: "",
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    hasAttribute(name) {
      return name in this.attrs;
    },
    addEventListener() {},
    append(...items) {
      this.children.push(...items);
      this.childNodes.push(...items);
    },
    appendChild(node) {
      this.children.push(node);
      this.childNodes.push(node);
      return node;
    },
  };
}

test("painted chips carry their kind, extension badge and range suffix", () => {
  const container = {
    childNodes: [],
    replaceChildren() {
      this.childNodes = [];
    },
    appendChild(node) {
      this.childNodes.push(node);
      return node;
    },
  };
  globalThis.document = {
    createTextNode(text) {
      return { nodeType: 3, nodeValue: text };
    },
    createElement: fakeElement,
  };
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

  const codeRef = reference({ token: "\ue001", lineRange: { start: 320, end: 470 } });
  const skillRef = reference({
    token: "\ue002",
    path: "review",
    name: "review",
    kind: "skill",
  });
  const byToken = new Map([
    ["\ue001", codeRef],
    ["\ue002", skillRef],
  ]);
  const noop = () => {};
  paintEditorValue(
    container,
    "look \ue001 and \ue002",
    byToken,
    () => "Remove",
    noop,
    noop,
    noop,
    noop,
  );

  const chips = container.childNodes.filter((node) => node.className === "composer-chip");
  assert.equal(chips.length, 2);

  const [codeChip, skillChip] = chips;
  assert.equal(codeChip.dataset.kind, "code");
  const codeIcon = codeChip.children[0];
  assert.equal(codeIcon.className, "composer-chip-icon");
  assert.equal(codeIcon.dataset.mono, "TS");
  // The badge is painted from the attribute, never a text node a copy would carry.
  assert.equal(codeIcon.textContent, "");
  // The badge repeats the chip's aria-label, so assistive technology skips it.
  assert.equal(codeIcon.attrs["aria-hidden"], "true");
  const codeName = codeChip.children[1];
  assert.equal(codeName.textContent, "editor.ts");
  assert.equal(codeName.children[0].className, "composer-chip-extra");
  assert.equal(codeName.children[0].textContent, " (320:470)");

  assert.equal(skillChip.dataset.kind, "skill");
  const skillIcon = skillChip.children[0];
  assert.equal(skillIcon.dataset.mono, undefined);
  assert.match(skillIcon.innerHTML, /^<svg /);
  assert.equal(skillIcon.attrs["aria-hidden"], "true");
  assert.equal(skillChip.children[1].textContent, "review");
  assert.deepEqual(skillChip.children[1].children, []);
});

test("each node kind maps to one hue token defined for both themes", async () => {
  const hues = [
    "code",
    "doc",
    "dir",
    "media",
    "skill",
    "agent",
    "session",
    "archive",
    "sheet",
    "plugin",
  ];
  for (const hue of hues) {
    const definitions = tokens.match(new RegExp(`--ds-chip-hue-${hue}: #[0-9a-f]{6};`, "g"));
    assert.equal(definitions?.length, 2, `${hue} needs a dark and a light value`);
  }
  // The dark hue values are the design table's; light corrects them for white.
  assert.match(tokens, /--ds-chip-hue-code: #38bdf8;/);
  assert.match(tokens, /--ds-chip-hue-code: #0369a1;/);
  assert.match(tokens, /--ds-chip-hue-plugin: #e2e8f0;/);
  assert.match(tokens, /--ds-chip-hue-plugin: #334155;/);
});

test("the chip is the outline tag and maps every kind to its hue", () => {
  const start = composerStyles.indexOf(".composer-chip {");
  assert.notEqual(start, -1, "the composer chip rule is missing");
  const chip = composerStyles.slice(start, composerStyles.indexOf("}", start));
  assert.match(chip, /--chip-hue: var\(--ds-chip-hue-doc\);/);
  assert.match(chip, /height: 21px;/);
  assert.match(chip, /border-radius: var\(--radius-2xs\);/);
  assert.match(chip, /background: color-mix\(in oklab, var\(--chip-hue\) 5%, transparent\);/);
  assert.match(
    chip,
    /box-shadow: inset 0 0 0 1px color-mix\(in oklab, var\(--chip-hue\) 42%, transparent\);/,
  );
  assert.doesNotMatch(chip, /--ds-tile-deep/);

  const mappings = [
    ["dir", "dir"],
    ["code", "code"],
    ["archive", "archive"],
    ["sheet", "sheet"],
    ["skill", "skill"],
    ["agent", "agent"],
    ["session", "session"],
  ];
  for (const [kind, hue] of mappings) {
    assert.match(
      composerStyles,
      new RegExp(`\\.composer-chip\\[data-kind="${kind}"\\] \\{\\n  --chip-hue: var\\(--ds-chip-hue-${hue}\\);`),
    );
  }
  for (const kind of ["image", "audio", "video"]) {
    assert.match(composerStyles, new RegExp(`\\.composer-chip\\[data-kind="${kind}"\\]`));
  }
  assert.match(composerStyles, /--chip-hue: var\(--ds-chip-hue-media\);/);
  assert.match(composerStyles, /--chip-hue: var\(--ds-chip-hue-plugin\);/);

  // Hover, focus and the remove button all move within the node's own hue; the
  // plugin mark no longer rides the accent tint.
  assert.match(
    composerStyles,
    /\.composer-chip:hover \{\n  box-shadow: inset 0 0 0 1px color-mix\(in oklab, var\(--chip-hue\) 74%, transparent\);/,
  );
  // The ring stays on the keyboard path: a pointer click focuses a chip too, so
  // :focus-within would paint it for mouse users as well.
  assert.match(
    composerStyles,
    /\.composer-chip\[data-action="expand-text-reference"\]:focus-visible,\n\.composer-chip:focus-visible,\n\.composer-chip:has\(\.composer-chip-remove:focus-visible\) \{\n  outline: 2px solid color-mix\(in oklab, var\(--chip-hue\) 55%, transparent\);/,
  );
  assert.doesNotMatch(composerStyles, /\.composer-chip:focus-within/);
  assert.match(
    composerStyles,
    /\.composer-chip-remove:hover,\n\.composer-chip-remove:focus-visible \{\n  background: color-mix\(in oklab, var\(--chip-hue\) 18%, transparent\);\n  color: var\(--chip-hue\);/,
  );
  assert.doesNotMatch(composerStyles, /\.composer-chip\[data-plugin-mark\]/);
});

test("the badge, the range suffix and reduced motion are part of the tag", () => {
  assert.match(
    composerStyles,
    /\.composer-chip-icon \{[^}]*width: 16px;[^}]*color: var\(--chip-hue\);/,
  );
  assert.match(
    composerStyles,
    /\.composer-chip-icon\[data-mono\] \{[^}]*font-family: var\(--font-mono\);[^}]*font-size: var\(--text-4xs\);/,
  );
  assert.match(
    composerStyles,
    /\.composer-chip-icon\[data-mono\]::before \{\n  content: attr\(data-mono\);/,
  );
  assert.match(
    composerStyles,
    /\.composer-chip-extra \{[^}]*color: var\(--ds-text-muted\);[^}]*font-family: var\(--font-mono\);/,
  );
  assert.match(
    composerStyles,
    /@media \(prefers-reduced-motion: reduce\) \{\n  \.composer-chip,\n  \.composer-chip-remove \{\n    transition: none;/,
  );
});

test("sent-message chips classify and badge through the shared rules", () => {
  assert.match(
    shared,
    /import \{ chatNodeKind, chatNodeMonogram, localFileLabel, type ChatNodeKind \} from "\.\.\/\.\.\/\.\.\/lib\/chat-node-kind";/,
  );
  assert.match(shared, /const family = chatNodeKind\(\{ kind, name, mimeType \}\);/);
  assert.match(shared, /const monogram = chatNodeMonogram\(family, name\);/);
  assert.match(shared, /data-kind=\{family\}/);
  assert.match(shared, /data-mono=\{monogram \?\? undefined\}/);
  assert.match(shared, /\{monogram \? null : <Icon size=\{13\} \/>\}/);
  assert.match(shared, /data-kind="session"/);
  assert.match(composerStyles, /\.composer-chip \{[^}]*margin: 0 4px;[^}]*user-select: all;/);
  assert.doesNotMatch(messagesStyles, /\.message-row(?:\.user)? \.composer-chip[^{}]*\{[^}]*(?:font:|font-size:|height:|vertical-align:)/);
});

test("folder references paint the folder hue on their card", () => {
  // A folder never becomes a text chip: it keeps its two-line card above the
  // draft (and the message text) and wears the same outline in the folder hue.
  assert.match(directoryCard, /className="directory-reference-card" data-kind="dir"/);
  const start = composerStyles.indexOf(".directory-reference-card {");
  assert.notEqual(start, -1, "the folder card rule is missing");
  const card = composerStyles.slice(start, composerStyles.indexOf("}", start));
  assert.match(card, /--chip-hue: var\(--ds-chip-hue-dir\);/);
  assert.match(card, /background: color-mix\(in oklab, var\(--chip-hue\) 5%, transparent\);/);
  assert.match(
    card,
    /box-shadow: inset 0 0 0 1px color-mix\(in oklab, var\(--chip-hue\) 42%, transparent\);/,
  );
  assert.doesNotMatch(card, /border: 1px solid/);
  assert.match(
    composerStyles,
    /\.directory-reference-card:hover \{\n  box-shadow: inset 0 0 0 1px color-mix\(in oklab, var\(--chip-hue\) 74%, transparent\);/,
  );
  assert.match(
    composerStyles,
    /\.directory-reference-card:has\(:focus-visible\) \{\n  outline: 2px solid color-mix\(in oklab, var\(--chip-hue\) 55%, transparent\);/,
  );
  assert.match(
    composerStyles,
    /\.directory-reference-main > svg \{\n  flex: none;\n  color: var\(--chip-hue\);/,
  );
  assert.match(
    composerStyles,
    /\.directory-reference-remove\.btn:hover,\n\.directory-reference-remove\.btn:focus-visible \{\n  background: color-mix\(in oklab, var\(--chip-hue\) 18%, transparent\);\n  color: var\(--chip-hue\);/,
  );
  assert.match(
    composerStyles,
    /@media \(prefers-reduced-motion: reduce\) \{\n  \.directory-reference-card \{\n    transition: none;/,
  );
});
