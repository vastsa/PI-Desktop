import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { IPC, browserElementFileName, parseBrowserElementAttachment } from "@pi-desktop/shared";

// #2393: a Browser element the user adds from the work panel lands in the
// Composer of its session as an HTML file card at the caret.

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
    revision: 1, invalidated: false,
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
    largePasteAsFile: true,
    readComposerDraftRevision: () => state.revision,
    invalidateComposerTransforms: () => { state.invalidated = true; },
    pluginDropTarget: { current: { activeSessionId: sessionId, draftKey: sessionId, isInputBlocked: inputBlocked, largePasteAsFile: true } },
    t: (key) => ({ "chat.browserElementFileLabel": "界面选择" })[key] ?? key,
    setPasting: (value) => pasting.push(value),
    editorSelectionRange: () => ({ start: editor.textContent.length, end: editor.textContent.length }),
    readEditorValue: (target) => target.textContent,
    nextChipToken: () => TOKEN,
    snapshotReferences: () => [{ path: "/synthetic/project/README.md", name: "README.md", token: "\uE001" }],
    createFileReference: (path, name, owner, metadata) => ({ ...metadata, path, name, owner }),
    draftFileReference: (reference) => ({ path: reference.path, token: reference.token }),
    writeComposerDraft: (key, snapshot, project) => drafts.push({ key, snapshot, project }),
    showErrorToast: (error) => state.toasts.push({ message: error.message, variant: "error" }),
  };
  run(`module.exports = ${extract(hookSource, "attachBrowserElement")}`, environment);
  const attach = (attachment, live = () => true) => environment.module.exports(attachment, async name => {
    pastes.push(name);
    if (pause) await pause;
    if (pasteFails) throw new Error("scratch is read-only");
    return live() ? { path: `/scratch/${sessionId}/pasted/pasted-uuid-${name}`, name, kind: "file", mimeType: "text/html" } : null;
  });
  return { attach, editor, state, pastes, drafts, applied, pasting, environment };
}

test("an added element becomes an HTML file card at the caret", async () => {
  const c = composer();
  assert.equal(await c.attach({ sessionId: "s1", markup }), true);

  assert.deepEqual(c.pastes, ["2026-12-01_18-36-20_界面选择.html"]);
  assert.equal(c.state.invalidated, true);

  assert.equal(c.editor.textContent, `Fix this: ${TOKEN}`);
  const [{ references, caret }] = c.applied;
  assert.equal(caret, c.editor.textContent.length, "the caret lands after the card, ready for the request");
  assert.deepEqual(Array.from(references, (item) => item.token), ["\uE001", TOKEN], "existing cards are kept");
  assert.equal(references[1].path, "/scratch/s1/pasted/pasted-uuid-2026-12-01_18-36-20_界面选择.html");
  assert.equal(references[1].owner, "s1");
  assert.equal(c.drafts.length, 1, "the draft cache records the card");
  assert.equal(c.drafts[0].snapshot.text, c.editor.textContent);
  assert.equal(c.editor.focused, 1);
  assert.deepEqual(c.pasting, []);
  assert.deepEqual(c.state.toasts, []);
});

test("another session's element is ignored and a busy composer says so", async () => {
  const other = composer({ sessionId: "s2" });
  assert.equal(await other.attach({ sessionId: "s1", markup }), false);
  assert.deepEqual(other.pastes, []);
  assert.deepEqual(other.state.toasts, [], "the composer of the target session handles it");

  const busy = composer({ inputBlocked: true });
  await busy.attach({ sessionId: "s1", markup });
  assert.deepEqual(busy.pastes, []);
  assert.deepEqual(busy.state.toasts, [{ message: "chat.browserElementUnavailable", variant: "error" }]);
});

test("switching away while the file is stored drops the insert; a store failure is shown", async () => {
  let release;
  const c = composer({ pause: new Promise((resolve) => { release = resolve; }) });
  const pending = c.attach({ sessionId: "s1", markup });
  c.state.activeSessionId = "s2";
  release();
  assert.equal(await pending, false);
  assert.deepEqual(c.applied, []);
  assert.deepEqual(c.drafts, []);
  assert.deepEqual(c.pasting, []);

  const failed = composer({ pasteFails: true });
  assert.equal(await failed.attach({ sessionId: "s1", markup }), false);
  assert.deepEqual(failed.state.toasts, [{ message: "scratch is read-only", variant: "error" }]);
  assert.equal(failed.editor.textContent, "Fix this: ");
});

test("a remote workspace, a cancelled delivery or a newly blocked draft cannot accept a card", async () => {
  const remote = composer();
  remote.environment.largePasteAsFile = false;
  assert.equal(await remote.attach({ sessionId: "s1", markup }), false);
  assert.equal(remote.pastes.length, 0);
  for (const reason of ["cancel", "block", "edit"]) {
    let release;
    const target = composer({ pause: new Promise(resolve => { release = resolve; }) });
    let live = true;
    const pending = target.attach({ sessionId: "s1", markup }, () => live);
    if (reason === "block") target.environment.pluginDropTarget.current.isInputBlocked = true;
    else if (reason === "edit") target.state.revision++;
    else live = false;
    release();
    assert.equal(await pending, false);
    assert.equal(target.applied.length, 0);
  }
});

test("the Composer listens on the relay channel and drops malformed messages", () => {
  const listeners = new Map();
  const environment = {
    module: { exports: {} }, IPC, parseBrowserElementAttachment,
    window: { piDesktop: { onBrowserElement: listener => { listeners.set("pick", listener); return () => listeners.delete("pick"); } } },
  };
  run(`${extract(listenerSource, "onComposerBrowserElement")}\nmodule.exports = onComposerBrowserElement;`, environment);
  const received = [];
  const off = environment.module.exports((attachment) => received.push(attachment));
  const relay = listeners.get("pick");
  relay({ sessionId: "s1", markup: "" });
  relay({ sessionId: "../s1", markup });
  relay({ sessionId: "s1", markup });
  assert.deepEqual(received, [{ sessionId: "s1", markup }]);
  off();
  assert.equal(listeners.size, 0);

});
