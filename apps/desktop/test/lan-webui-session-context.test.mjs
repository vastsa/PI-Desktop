import assert from "node:assert/strict";
import test from "node:test";
import { browser, webui } from "./helpers/lan-webui-fixture.mjs";

async function setup(t) {
  const fixture = await webui(t);
  const phone = await (await fixture.pair()).connect();
  return { ...fixture, context: (sessionId) => phone.call("session/context", { sessionId }) };
}

test("a session's context projects branch, changed files and checklist without native paths", async (t) => {
  const { context } = await setup(t);

  const response = await context("s-a1");
  assert.equal(response.branch, "feat/lan-webui-session-context");
  assert.equal(response.detached, false);
  assert.equal(response.failed, undefined);
  assert.equal(response.changes.total, 5);
  assert.deepEqual(response.changes.files, [
    { path: "apps/desktop/resources/lan-webui/context.js", root: "workspace", additions: 186, deletions: 0 },
    { path: "apps/desktop/resources/lan-webui/styles.css", root: "a", additions: 214, deletions: 2 },
    { path: ".../notes.md", root: "workspace", additions: 1, deletions: 0 },
    { path: "README.md", additions: 2, deletions: 1 },
    { path: "docs/spec/01-product/03-lan-webui-mvp.md", root: "workspace", additions: 5, deletions: 0 },
  ]);
  assert.equal(response.todos.done, 2);
  assert.equal(response.todos.total, 4, "a cancelled item is not part of the total");
  assert.deepEqual(response.todos.items.map((item) => item.status), [
    "completed", "completed", "in_progress", "pending", "cancelled",
  ]);
  const serialized = JSON.stringify(response);
  assert.equal(serialized.includes("snapshotIds"), false, "snapshot ids stay on the host");
  assert.equal(serialized.includes("/work/a"), false, "native roots are reduced to a name");
  assert.equal(serialized.includes("../outside"), false, "parent-escaping paths keep only the file name");
  assert.equal(serialized.includes("/secret/path"), false);
});

test("context reads require pairing and only resolve visible local sessions", async (t) => {
  const { context, origin } = await setup(t);
  assert.equal((await browser(origin).request("GET", "/session")).status, 401);

  await assert.rejects(context("s-ssh"), { code: "NOT_FOUND" });
  await assert.rejects(context("s-ungrouped"), { code: "NOT_FOUND" });
  await assert.rejects(context("unknown"), { code: "NOT_FOUND" });

  // A visible read-only Plan session and a temporary conversation still load context.
  const plan = await context("s-plan");
  assert.deepEqual(plan, { branch: null, detached: false, changes: { total: 0, files: [] }, todos: null });
  const temporary = await context("s-tmp");
  assert.deepEqual(temporary, { branch: null, detached: false, changes: { total: 0, files: [] }, todos: null });

  // A session with a file change but no checklist is not degraded.
  const beta = await context("s-b1");
  assert.equal(beta.branch, "main");
  assert.equal(beta.changes.total, 1);
  assert.equal(beta.todos, null);
  assert.equal(beta.failed, undefined);
});

test("a failing context read degrades to a partial card, never a failed request", async (t) => {
  const { context, host } = await setup(t);
  const call = host.call.bind(host);
  host.call = async (method, params) => {
    if (method === "review.sessionFiles") throw new Error("review index unavailable");
    return call(method, params);
  };
  const partial = await context("s-a1");
  assert.equal(partial.failed, true);
  assert.equal(partial.branch, "feat/lan-webui-session-context");
  assert.deepEqual(partial.changes, { total: 0, files: [] });
  assert.equal(partial.todos.items.length, 5);

  host.call = async (method, params) => {
    if (method === "worktree.sessionContext") return { branch: null, head: "a".repeat(40) };
    if (method === "todos.get") throw new Error("checklist store unavailable");
    return call(method, params);
  };
  const detached = await context("s-a1");
  assert.equal(detached.branch, null);
  assert.equal(detached.detached, true);
  assert.equal(detached.failed, true);
  assert.equal(detached.todos, null);
  assert.equal(detached.changes.total, 5);
});

test("context values are bounded and malformed rows are dropped", async (t) => {
  const { context, host } = await setup(t);
  const call = host.call.bind(host);
  host.call = async (method, params) => {
    if (method === "review.sessionFiles") {
      return { total: 9, files: [
        { path: "", additions: 1, deletions: 1 },
        { path: 42 },
        { path: `${"deep/".repeat(140)}file.ts`, root: "workspace", additions: -5, deletions: "2", snapshotIds: ["s1"] },
      ] };
    }
    if (method === "worktree.sessionContext") return { branch: `feature/${"x".repeat(400)}`, head: "abc123" };
    return call(method, params);
  };
  const response = await context("s-a1");
  assert.equal(response.branch.length, 121, "branch is clipped to 120 characters plus an ellipsis");
  assert.equal(response.detached, false);
  assert.equal(response.changes.total, 9, "the reported total survives a shorter page");
  assert.equal(response.changes.files.length, 1);
  assert.equal(response.changes.files[0].path.length, 501);
  assert.equal(response.changes.files[0].additions, 0);
  assert.equal(response.changes.files[0].deletions, 0);
  assert.equal("snapshotIds" in response.changes.files[0], false);
});

test("drive-relative paths and path-shaped roots keep only a safe name", async (t) => {
  const { context, host } = await setup(t);
  const call = host.call.bind(host);
  host.call = async (method, params) => {
    if (method === "review.sessionFiles") {
      return { total: 6, files: [
        { path: "C:..\\secret\\notes.md", root: "workspace", additions: 1, deletions: 0 },
        { path: "\\\\server\\share\\shared.md", root: "worktree", additions: 2, deletions: 0 },
        { path: "src/app.ts", root: "../secret", additions: 3, deletions: 1 },
        { path: "src/lib.ts", root: "a/b", additions: 4, deletions: 0 },
        { path: "src/win.ts", root: "C:\\work\\project", additions: 5, deletions: 0 },
        { path: "src/dots.ts", root: "..", additions: 6, deletions: 0 },
      ] };
    }
    return call(method, params);
  };
  const response = await context("s-a1");
  assert.deepEqual(response.changes.files.map((file) => [file.path, file.root]), [
    [".../notes.md", "workspace"],
    [".../shared.md", "worktree"],
    ["src/app.ts", "secret"],
    ["src/lib.ts", "b"],
    ["src/win.ts", "project"],
    ["src/dots.ts", undefined],
  ]);
  const serialized = JSON.stringify(response);
  for (const leaked of ["C:", "server", "../secret", "a/b", "..\\\\", "share\\\\"]) {
    assert.equal(serialized.includes(leaked), false, `no native path fragment "${leaked}" leaves the host`);
  }
});
