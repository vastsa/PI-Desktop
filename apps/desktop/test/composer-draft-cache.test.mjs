import {
  readComposerSource,
  readComposerModule,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  HOME_DRAFT_KEY,
  adoptHomeDraftForSession,
  bindRevisionDraft,
  captureComposerDraft,
  draftProposalId,
  deleteComposerDraft,
  draftKeyForSession,
  draftOwnerSessionId,
  flushScheduledHomeDraftAdopt,
  markComposerDraftEdited,
  pruneComposerDrafts,
  readComposerDraft,
  readComposerDraftRevision,
  resetComposerDraftCache,
  scheduleHomeDraftAdopt,
  snapshotComposerDraft,
  writeComposerDraft,
} from "../src/lib/composer-draft-cache.ts";

const composer = await readComposerSource();
const draftHook = await readComposerModule("hooks/useComposerDraft.ts");

test.afterEach(() => {
  resetComposerDraftCache();
});

test("draft keys isolate the home slot from a session id", () => {
  assert.equal(draftKeyForSession(null), HOME_DRAFT_KEY);
  assert.equal(draftKeyForSession(undefined), HOME_DRAFT_KEY);
  assert.equal(draftKeyForSession("sess-1"), "sess-1");
  assert.equal(draftOwnerSessionId(HOME_DRAFT_KEY), "");
  assert.equal(draftOwnerSessionId("sess-1"), "sess-1");
});

test("returning to a cached revision keeps its original proposal until the draft is cleared", () => {
  bindRevisionDraft("s1", "feedback", "p1");
  captureComposerDraft("s1", "feedback", []);
  bindRevisionDraft("s2", "other feedback", "p2");
  bindRevisionDraft("s1", "edited feedback", "replacement");
  assert.equal(draftProposalId("s1"), "p1");
  assert.equal(draftProposalId("s2"), "p2");
  bindRevisionDraft("s1", "");
  bindRevisionDraft("s1", "new feedback", "replacement");
  assert.equal(draftProposalId("s1"), "replacement");
  deleteComposerDraft("s1");
  pruneComposerDrafts([]);
  assert.equal(draftProposalId("s1"), undefined);
  assert.equal(draftProposalId("s2"), undefined);
});

test("draft revisions distinguish edit-and-restore and remain isolated by key", () => {
  const submitted = readComposerDraftRevision("session-a");
  const edited = markComposerDraftEdited("session-a");
  const restored = markComposerDraftEdited("session-a");
  const otherSession = readComposerDraftRevision("session-b");
  assert.notEqual(edited, submitted);
  assert.notEqual(restored, edited);
  assert.notEqual(otherSession, restored);
  assert.equal(readComposerDraftRevision("session-a"), restored);
});

test("prune and reset discard revision entries without reusing old versions", () => {
  const pruned = markComposerDraftEdited("pruned");
  pruneComposerDrafts([]);
  assert.notEqual(readComposerDraftRevision("pruned"), pruned);
  const reset = markComposerDraftEdited("reset");
  resetComposerDraftCache();
  assert.notEqual(readComposerDraftRevision("reset"), reset);
});

test("home snapshots keep file references owned by the empty session id", () => {
  const snapshot = snapshotComposerDraft(
    "see this",
    [
      { sessionId: "", path: "/tmp/a.txt", name: "a.txt", kind: "file", token: "\uE000" },
      { sessionId: "other", path: "/tmp/b.txt", name: "b.txt", kind: "file" },
    ],
    HOME_DRAFT_KEY,
  );
  assert.equal(snapshot.text, "see this");
  assert.deepEqual(snapshot.fileReferences, [
    { path: "/tmp/a.txt", name: "a.txt", kind: "file", token: "\uE000" },
  ]);
});

test("the module cache survives a Composer remount", () => {
  captureComposerDraft("sess-a", "draft A", [], "/project-a");
  captureComposerDraft(HOME_DRAFT_KEY, "home draft", [
    { sessionId: "", path: "/tmp/note.txt", name: "note.txt", kind: "file" },
  ], "/project-a");
  // A remount is just another reader of the same map.
  assert.equal(readComposerDraft("sess-a")?.text, "draft A");
  assert.equal(readComposerDraft("sess-a")?.workspacePath, "/project-a");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "home draft");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.fileReferences[0]?.name, "note.txt");
});

test("adopting a home draft preserves its workspace owner", () => {
  captureComposerDraft(HOME_DRAFT_KEY, "home draft", [
    { sessionId: "", path: "src/main.ts", name: "main.ts", kind: "file", token: "\uE000" },
  ], "/project-a");
  adoptHomeDraftForSession("sess-new");
  assert.equal(readComposerDraft("sess-new")?.workspacePath, "/project-a");
});

test("draft writes without workspace metadata retain the existing owner", () => {
  captureComposerDraft("sess-a", "draft A", [], "/project-a");
  writeComposerDraft("sess-a", { text: "draft A with an attachment", fileReferences: [] });
  assert.equal(readComposerDraft("sess-a")?.workspacePath, "/project-a");
});

test("pruning drops deleted sessions and keeps home plus the live key", () => {
  writeComposerDraft("gone", { text: "stale", fileReferences: [] });
  writeComposerDraft("kept", { text: "live", fileReferences: [] });
  writeComposerDraft(HOME_DRAFT_KEY, { text: "home", fileReferences: [] });
  pruneComposerDrafts([HOME_DRAFT_KEY, "kept"]);
  assert.equal(readComposerDraft("gone"), undefined);
  assert.equal(readComposerDraft("kept")?.text, "live");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "home");
});

test("deleting a slot does not clear a different session", () => {
  captureComposerDraft("a", "alpha", []);
  captureComposerDraft("b", "beta", []);
  deleteComposerDraft("a");
  assert.equal(readComposerDraft("a"), undefined);
  assert.equal(readComposerDraft("b")?.text, "beta");
});

test("adopting the home draft moves the live snapshot onto the created session", () => {
  captureComposerDraft(HOME_DRAFT_KEY, "typed during create", []);
  adoptHomeDraftForSession("sess-new");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY), undefined);
  assert.equal(readComposerDraft("sess-new")?.text, "typed during create");
  captureComposerDraft(HOME_DRAFT_KEY, "later home", []);
  writeComposerDraft("sess-new", { text: "already owned", fileReferences: [] });
  adoptHomeDraftForSession("sess-new");
  assert.equal(readComposerDraft("sess-new")?.text, "later home");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY), undefined);
});

test("flushing a scheduled adopt uses the Composer persist that rewrote home", () => {
  scheduleHomeDraftAdopt("sess-new");
  writeComposerDraft(HOME_DRAFT_KEY, {
    text: "typed after persist",
    fileReferences: [],
  });
  flushScheduledHomeDraftAdopt("other");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "typed after persist");
  flushScheduledHomeDraftAdopt("sess-new");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY), undefined);
  assert.equal(readComposerDraft("sess-new")?.text, "typed after persist");
  writeComposerDraft(HOME_DRAFT_KEY, { text: "stale home", fileReferences: [] });
  flushScheduledHomeDraftAdopt("sess-new");
  assert.equal(readComposerDraft("sess-new")?.text, "typed after persist");
  assert.equal(readComposerDraft(HOME_DRAFT_KEY)?.text, "stale home");
});

test("composer hydrates from the shared cache and persists across unmount and hidden windows", () => {
  assert.match(draftHook, /composer-draft-cache/);
  assert.match(composer, /readComposerDraft\(draftKey\)/);
  // Cached references are restored with their current presentation.
  assert.match(
    composer,
    /return restoreDraftAttachments\(initialDraft\?\.text \?\? "", references\)/,
  );
  assert.match(composer, /persistDraft\(draftKeyRef\.current\)/);
  assert.match(composer, /document\.visibilityState === "hidden"/);
  assert.match(composer, /window\.addEventListener\("blur", onWindowBlur\)/);
  assert.match(composer, /window\.addEventListener\("focus", onVisibility\)/);
  assert.match(composer, /paintCurrentDraft\(element, expected\)/);
  assert.match(composer, /const previousKey = draftKeyRef\.current/);
  assert.match(composer, /persistDraft\(previousKey, previousWorkspacePathRef\.current\)/);
  assert.match(composer, /flushScheduledHomeDraftAdopt\(draftKey\)/);
  assert.match(composer, /const nextDraft = readComposerDraft\(draftKey\)/);
  assert.match(composer, /setFileReferences\(nextDraftState\.references\)/);
  assert.doesNotMatch(composer, /new Map<string, ComposerDraftSnapshot>\(\)/);
  assert.doesNotMatch(composer, /draftCacheRef/);
});

test("composer handles home drafts, deleted sessions, and async sends by key", () => {
  assert.match(composer, /pruneComposerDrafts\(\[/);
  assert.match(composer, /HOME_DRAFT_KEY,/);
  assert.match(composer, /const clearDraftForKey = \(\s*key: string,\s*expectedRevision\?: number,\s*submitted\?: ComposerDraftSnapshot/);
  assert.match(composer, /deleteComposerDraft\(key\)/);
  assert.match(composer, /draftKeyForSession\(useAppStore\.getState\(\)\.activeSessionId\)/);
  assert.match(composer, /const submittedDraftKey = draftKey/);
  assert.match(composer, /clearDraftForKey\(submittedDraftKey, submittedDraftRevision, submittedDraft\)/);
  assert.match(composer, /readComposerDraftRevision\(key\) !== expectedRevision/);
  assert.doesNotMatch(composer, /if \(accepted\) clearDraft\(\);/);
});
