import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const { api } = await import("../src/lib/api.ts");
const { promptAttachmentsFromDraft } = await import("../src/stores/helpers/store-helpers.ts");

const entry = id => ({ id, sessionId: "session", content: id, createdAt: "2026-11-10T00:00:00Z" });
function harness() {
  let state = { queuedPrompts: {}, activeSessionId: "session", deletingSessionIds: new Set(), sessions: [], showToast: assert.fail };
  const slice = createQueueSlice({ runtime: { sessionModeSelections: new Map() }, promptAttachmentsFromDraft,
    get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; } });
  state.refreshQueuedPrompts = slice.refreshQueuedPrompts;
  return { slice, state: () => state };
}

test("a late queue read cannot resurrect a prompt already delivered by a queue event", async t => {
  const h = harness();
  h.slice.applyQueueChanged({ sessionId: "session", entries: [entry("first"), entry("second")] });
  let finish;
  t.mock.method(api, "listQueuedPrompts", () => new Promise(resolve => { finish = resolve; }));
  const reading = h.slice.refreshQueuedPrompts("session");
  h.slice.applyQueueChanged({ sessionId: "session", entries: [entry("second")] });
  finish({ entries: [entry("first"), entry("second")] });
  await reading;
  assert.deepEqual(h.state().queuedPrompts.session.map(item => item.id), ["second"]);
});

test("the newest queue refresh wins when responses arrive in reverse order", async t => {
  const h = harness();
  const finishes = [];
  t.mock.method(api, "listQueuedPrompts", () => new Promise(resolve => { finishes.push(resolve); }));
  const oldRead = h.slice.refreshQueuedPrompts("session");
  const latest = h.slice.refreshQueuedPrompts("session");
  finishes[1]({ entries: [entry("latest")] });
  await latest;
  finishes[0]({ entries: [entry("old")] });
  await oldRead;
  assert.deepEqual(h.state().queuedPrompts.session.map(item => item.id), ["latest"]);
});

test("an event in a different session does not invalidate a successful read", async t => {
  const h = harness();
  let finish;
  t.mock.method(api, "listQueuedPrompts", () => new Promise(resolve => { finish = resolve; }));
  const reading = h.slice.refreshQueuedPrompts("session");
  h.slice.applyQueueChanged({ sessionId: "other", entries: [] });
  finish({ entries: [entry("saved")] });
  await reading;
  assert.equal(h.state().queuedPrompts.session[0].id, "saved");
});

test("editing a restored queued line selection keeps same-label text in the draft", async t => {
  const label = "/project/note.txt (2:3)";
  const typed = `\u{1F4CE} Mention ${label} here. Reference: `;
  const reference = { path: "/project/note.txt", name: "note.txt", kind: "file", token: "\uE040",
    lineRange: { start: 2, end: 3, mtimeMs: 1000, size: 18, selectionSha256: "a".repeat(64) } };
  let saved;
  t.mock.method(api, "queuePrompt", async (request) => (saved = { ...entry("saved"), ...structuredClone(request) }));
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [saved] }));
  t.mock.method(api, "removeQueuedPrompt", async () => {});
  const original = harness();
  assert.equal(await original.slice.enqueuePrompt(typed + label, { text: "  " + typed + reference.token, fileReferences: [reference] }), true);
  assert.equal(saved.attachments[0].lineLabelStart, typed.length);

  const reloaded = harness();
  await reloaded.slice.refreshQueuedPrompts("session");
  reloaded.slice.editQueuedPrompt("saved");
  const { text, fileReferences: [restored] } = reloaded.state().composerPrefill;
  assert.match(restored.token, /^[\uE000-\uF8FF]$/);
  assert.equal(text, typed + restored.token);
  assert.equal(text.replace(restored.token, ""), typed);
});

test("editing a legacy queue entry never guesses between repeated line labels", async t => {
  const label = "/project/note.txt (2:3)";
  const content = `Keep ${label} and ${label}.`;
  const saved = { ...entry("saved"), content, attachments: [{ path: "/project/note.txt", name: "note.txt", kind: "file",
    lineRange: { start: 2, end: 3, mtimeMs: 1000, size: 18, selectionSha256: "a".repeat(64) } }] };
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [saved] }));
  t.mock.method(api, "removeQueuedPrompt", async () => {});
  const reloaded = harness();
  await reloaded.slice.refreshQueuedPrompts("session");
  reloaded.slice.editQueuedPrompt("saved");
  const { text, fileReferences: [restored] } = reloaded.state().composerPrefill;
  assert.match(restored.token, /^[\uE000-\uF8FF]$/);
  assert.equal(text.replace(restored.token, "").trimEnd(), content);
});
