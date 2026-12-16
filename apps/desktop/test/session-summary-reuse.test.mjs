import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { decorateSessions } = await import("../src/stores/helpers/store-helpers.ts");
const { sameSessionSummary } = await import("../src/lib/session-summary-equality.ts");

const summary = (id, extra = {}) => ({
  id,
  title: id,
  messageCount: 1,
  mode: "chat",
  thinkingLevel: "medium",
  permissionMode: "ask",
  updatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});

test("decorateSessions keeps the previous array and row object identities when nothing changed", () => {
  const first = decorateSessions([summary("a"), summary("b")], {});
  // A fresh list read builds equal objects; unchanged rows still reuse prior identities.
  const second = decorateSessions([summary("a"), summary("b")], {}, first);
  assert.equal(second, first);
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1]);
});

test("decorateSessions replaces only the row whose fields changed", () => {
  const first = decorateSessions([summary("a"), summary("b")], {});
  const second = decorateSessions([summary("a", { title: "renamed" }), summary("b")], {}, first);
  assert.notEqual(second, first);
  assert.notEqual(second[0], first[0]);
  assert.equal(second[0].title, "renamed");
  assert.equal(second[1], first[1]);
});

test("decorateSessions replaces rows whose pinned or archived decoration changed", () => {
  const first = decorateSessions([summary("a"), summary("b")], {});
  const pinned = decorateSessions([summary("a"), summary("b")], { a: { pinned: true } }, first);
  assert.notEqual(pinned, first);
  assert.equal(pinned[0].pinned, true);
  assert.notEqual(pinned[0], first[0]);
  assert.equal(pinned[1], first[1]);
  const archived = decorateSessions(
    [summary("a"), summary("b")],
    { a: { pinned: true }, b: { archived: true } },
    pinned,
  );
  assert.equal(archived[0], pinned[0]);
  assert.equal(archived[1].archived, true);
});

test("decorateSessions detects nested capability, worktree, and remote workspace changes", () => {
  const first = decorateSessions([summary("a", {
    remoteWorkspace: { hostKey: "host", path: "/remote" },
    capabilities: { canPrompt: true, canStop: true, canRefresh: true, canSteer: false },
    supportedThinkingLevels: ["low", "medium"],
    worktree: { branch: "feature", status: "active" },
  })], {});
  const same = decorateSessions([summary("a", {
    remoteWorkspace: { hostKey: "host", path: "/remote" },
    capabilities: { canPrompt: true, canStop: true, canRefresh: true, canSteer: false },
    supportedThinkingLevels: ["low", "medium"],
    worktree: { branch: "feature", status: "active" },
  })], {}, first);
  assert.equal(same, first);

  const cases = [
    { remoteWorkspace: { hostKey: "host", path: "/other" } },
    { capabilities: { canPrompt: true, canStop: true, canRefresh: true, canSteer: true } },
    { supportedThinkingLevels: ["low", "high"] },
    { worktree: { branch: "feature", status: "merged" } },
  ];
  for (const change of cases) {
    const next = decorateSessions([summary("a", {
      remoteWorkspace: { hostKey: "host", path: "/remote" },
      capabilities: { canPrompt: true, canStop: true, canRefresh: true, canSteer: false },
      supportedThinkingLevels: ["low", "medium"],
      worktree: { branch: "feature", status: "active" },
      ...change,
    })], {}, first);
    assert.notEqual(next, first, JSON.stringify(change));
    assert.notEqual(next[0], first[0], JSON.stringify(change));
  }
});

test("decorateSessions returns a new array for reordered or shortened lists while reusing rows", () => {
  const first = decorateSessions([summary("a"), summary("b")], {});
  const reordered = decorateSessions([summary("b"), summary("a")], {}, first);
  assert.notEqual(reordered, first);
  assert.equal(reordered[0], first[1]);
  assert.equal(reordered[1], first[0]);
  const shortened = decorateSessions([summary("a")], {}, first);
  assert.notEqual(shortened, first);
  assert.equal(shortened[0], first[0]);
});

test("sameSessionSummary compares nested arrays element by element", () => {
  const base = summary("a", { supportedThinkingLevels: ["low", "medium"] });
  assert.equal(sameSessionSummary(base, summary("a", { supportedThinkingLevels: ["low", "medium"] })), true);
  assert.equal(sameSessionSummary(base, summary("a", { supportedThinkingLevels: ["low", "high"] })), false);
  assert.equal(sameSessionSummary(base, summary("a", { supportedThinkingLevels: ["low"] })), false);
});
