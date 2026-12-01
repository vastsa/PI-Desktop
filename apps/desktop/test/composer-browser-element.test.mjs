import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { IPC, browserElementFileName, parseBrowserElementAttachment } from "@pi-desktop/shared";

// #2393: a Browser element the user sends from the work panel lands in the
// Composer of its session as an HTML file card followed by the note.

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const hookSource = read("../src/features/chat/composer/hooks/useComposerAttachments.ts");
const listenerSource = read("../src/features/chat/composer/browser-element-attachment.ts");

function extract(source, name) {
  const tree = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true);
  let result;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(tree).replace(/^export\s+/, "");
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) result = node.initializer?.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(result, name);
  return result;
}

const run = (code, environment) =>
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, environment);

const TOKEN = "\uE007";
const markup = "<!-- Picked element\nURL: http://localhost:5173/\nSelector: ul -->\n<ul><li>One</li></ul>\n";

function composer({ sessionId = "s1", text = "Fix this: ", inputBlocked = false, pasteFails = false, pause } = {}) {
  const editor = { textContent: text, focused: 0, focus() { this.focused += 1; } };
  const state = {
    activeSessionId: sessionId,
    activeProjectPath: "/synthetic/project",
    toasts: [],
    showToast(message, options) { state.toasts.push({ message, variant: options?.variant }); },
  };
  const pastes = [], drafts = [], applied = [], pasting = [];
  const environment = {
    module: { exports: {} }, TextEncoder, TextDecoder, browserElementFileName,
    Date: class extends Date { constructor() { super(2026, 11, 1, 18, 36, 20); } },
    draft: {
      ref: { current: editor },
      applyEditorDraft: (value, references, caret) => {
        editor.textContent = value;
        applied.push({ value, references, caret });
      },
    },
    useAppStore: { getState: () => state },
    activeSessionId: sessionId,
    draftKey: sessionId,
    isInputBlocked: inputBlocked,
    pluginDropTarget: { current: { activeSessionId: sessionId, draftKey: sessionId, isInputBlocked: inputBlocked } },
    t: (key) => ({ "chat.browserElementFileLabel": "界面选择" })[key] ?? key,
    setPasting: (value) => pasting.push(value),
    api: {
      pasteFiles: async (session, files) => {
        pastes.push({ session, files });
        if (pause) await pause;
        if (pasteFails) throw new Error("scratch is read-only");
        const [file] = files;
        return { files: [{ path: `/scratch/${session}/pasted/pasted-uuid-${file.name}`, name: file.name, kind: "file", mimeType: file.mimeType, size: file.data.byteLength }] };
      },
    },
    editorSelectionRange: () => ({ start: editor.textContent.length, end: editor.textContent.length }),
    readEditorValue: (target) => target.textContent,
    nextChipToken: () => TOKEN,
    isChipTokenChar: (char) => char.codePointAt(0) >= 0xe000 && char.codePointAt(0) <= 0xf8ff,
    snapshotReferences: () => [{ path: "/synthetic/project/README.md", name: "README.md", token: "\uE001" }],
    createFileReference: (path, name, owner, metadata) => ({ ...metadata, path, name, owner }),
    draftFileReference: (reference) => ({ path: reference.path, token: reference.token }),
    writeComposerDraft: (key, snapshot, project) => drafts.push({ key, snapshot, project }),
    showErrorToast: (error) => state.toasts.push({ message: error.message, variant: "error" }),
  };
  run(`module.exports = ${extract(hookSource, "attachBrowserElement")}`, environment);
  return { attach: environment.module.exports, editor, state, pastes, drafts, applied, pasting, environment };
}

test("a sent element becomes an HTML file card at the caret followed by the note", async () => {
  const c = composer();
  await c.attach({ sessionId: "s1", markup, note: "Make the list\ntighter" });

  assert.equal(c.pastes.length, 1);
  const [{ session, files: [file] }] = c.pastes;
  assert.equal(session, "s1");
  assert.equal(file.name, "2026-12-01_18-36-20_界面选择.html");
  assert.equal(file.mimeType, "text/html");
  assert.equal(new TextDecoder().decode(file.data), markup, "the file holds exactly the relayed markup");

  assert.equal(c.editor.textContent, `Fix this: ${TOKEN} Make the list\ntighter`);
  const [{ references, caret }] = c.applied;
  assert.equal(caret, c.editor.textContent.length, "the caret lands after the note");
  assert.deepEqual(Array.from(references, (item) => item.token), ["\uE001", TOKEN], "existing cards are kept");
  assert.equal(references[1].path, "/scratch/s1/pasted/pasted-uuid-2026-12-01_18-36-20_界面选择.html");
  assert.equal(references[1].owner, "s1");
  assert.equal(c.drafts.length, 1, "the draft cache records the card");
  assert.equal(c.drafts[0].snapshot.text, c.editor.textContent);
  assert.equal(c.editor.focused, 1);
  assert.deepEqual(c.pasting, [true, false]);
  assert.deepEqual(c.state.toasts, []);
});

test("an empty note inserts only the card, and card characters in a note are dropped", async () => {
  const bare = composer({ text: "" });
  await bare.attach({ sessionId: "s1", markup, note: "" });
  assert.equal(bare.editor.textContent, TOKEN);

  const spoofed = composer({ text: "" });
  await spoofed.attach({ sessionId: "s1", markup, note: "see \uE001 here" });
  assert.equal(spoofed.editor.textContent, `${TOKEN} see  here`);
  assert.equal(spoofed.applied[0].references.length, 2, "the note cannot conjure a card");
});

test("another session's element is ignored and a busy composer says so", async () => {
  const other = composer({ sessionId: "s2" });
  await other.attach({ sessionId: "s1", markup, note: "" });
  assert.deepEqual(other.pastes, []);
  assert.deepEqual(other.state.toasts, [], "the composer of the target session handles it");

  const busy = composer({ inputBlocked: true });
  await busy.attach({ sessionId: "s1", markup, note: "x" });
  assert.deepEqual(busy.pastes, []);
  assert.deepEqual(busy.state.toasts, [{ message: "chat.browserElementUnavailable", variant: "error" }]);
});

test("switching away while the file is stored drops the insert; a store failure is shown", async () => {
  let release;
  const c = composer({ pause: new Promise((resolve) => { release = resolve; }) });
  const pending = c.attach({ sessionId: "s1", markup, note: "late" });
  c.state.activeSessionId = "s2";
  release();
  await pending;
  assert.deepEqual(c.applied, []);
  assert.deepEqual(c.drafts, []);
  assert.deepEqual(c.pasting, [true, false]);

  const failed = composer({ pasteFails: true });
  await failed.attach({ sessionId: "s1", markup, note: "" });
  assert.deepEqual(failed.state.toasts, [{ message: "scratch is read-only", variant: "error" }]);
  assert.equal(failed.editor.textContent, "Fix this: ");
});

test("the Composer listens on the relay channel and drops malformed messages", () => {
  const listeners = new Map();
  const environment = {
    module: { exports: {} }, IPC, parseBrowserElementAttachment,
    window: { piDesktop: { on: (channel, listener) => { listeners.set(channel, listener); return () => listeners.delete(channel); } } },
  };
  run(`${extract(listenerSource, "onComposerBrowserElement")}\nmodule.exports = onComposerBrowserElement;`, environment);
  const received = [];
  const off = environment.module.exports((attachment) => received.push(attachment));
  const relay = listeners.get(IPC.event.composerBrowserElement);
  relay({ sessionId: "s1", markup: "", note: "" });
  relay({ sessionId: "s1", markup, note: "ok" });
  assert.deepEqual(received, [{ sessionId: "s1", markup, note: "ok" }]);
  off();
  assert.equal(listeners.size, 0);

  assert.match(hookSource, /useEffect\(\(\) => onComposerBrowserElement\(attachment => void browserElementInput\.current\(attachment\)\), \[\]\)/,
    "the hook subscribes once and always runs the latest render's handler");
});
