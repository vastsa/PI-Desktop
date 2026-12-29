import assert from "node:assert/strict";
import test from "node:test";
import { browser, createLanServer, desktop } from "./helpers/lan-webui-fixture.mjs";

async function setup(t) {
  const fake = desktop();
  const server = createLanServer({
    handler: fake.workspace,
    assets: new Map([["/index.html", { type: "text/html", body: "<p>ok</p>" }]]),
  });
  const { port } = await server.start("127.0.0.1", 0);
  t.after(async () => {
    await server.stop();
    fake.workspace.dispose();
  });
  const origin = `http://127.0.0.1:${port}`;
  const phone = browser(origin);
  const { value: code } = server.issueCode();
  assert.equal((await phone.request("POST", "/pair", { code, label: "Phone" })).status, 200);
  await phone.signIn();
  return { ...fake, server, phone, origin };
}

test("a session's context projects branch, changed files and checklist without native paths", async (t) => {
  const { phone } = await setup(t);

  const response = await phone.request("GET", "/v1/sessions/s-a1/context");
  assert.equal(response.status, 200);
  assert.equal(response.body.branch, "feat/lan-webui-session-context");
  assert.equal(response.body.detached, false);
  assert.equal(response.body.failed, undefined);
  assert.equal(response.body.changes.total, 5);
  assert.deepEqual(response.body.changes.files, [
    { path: "apps/desktop/resources/lan-webui/context.js", root: "workspace", additions: 186, deletions: 0 },
    { path: "apps/desktop/resources/lan-webui/styles.css", root: "a", additions: 214, deletions: 2 },
    { path: ".../notes.md", root: "workspace", additions: 1, deletions: 0 },
    { path: "README.md", additions: 2, deletions: 1 },
    { path: "docs/spec/01-product/03-lan-webui-mvp.md", root: "workspace", additions: 5, deletions: 0 },
  ]);
  assert.equal(response.body.todos.done, 2);
  assert.equal(response.body.todos.total, 4, "a cancelled item is not part of the total");
  assert.deepEqual(response.body.todos.items.map((item) => item.status), [
    "completed", "completed", "in_progress", "pending", "cancelled",
  ]);
  const serialized = JSON.stringify(response.body);
  assert.equal(serialized.includes("snapshotIds"), false, "snapshot ids stay on the host");
  assert.equal(serialized.includes("/work/a"), false, "native roots are reduced to a name");
  assert.equal(serialized.includes("../outside"), false, "parent-escaping paths keep only the file name");
  assert.equal(serialized.includes("/secret/path"), false);
});

test("context reads require pairing and only resolve visible local sessions", async (t) => {
  const fake = desktop();
  const server = createLanServer({
    handler: fake.workspace,
    assets: new Map([["/index.html", { type: "text/html", body: "<p>ok</p>" }]]),
  });
  const { port } = await server.start("127.0.0.1", 0);
  t.after(async () => {
    await server.stop();
    fake.workspace.dispose();
  });
  const origin = `http://127.0.0.1:${port}`;
  const phone = browser(origin);
  assert.equal((await phone.request("GET", "/v1/sessions/s-a1/context")).status, 401);
  const { value: code } = server.issueCode();
  await phone.request("POST", "/pair", { code, label: "Phone" });
  await phone.signIn();

  assert.equal((await phone.request("GET", "/v1/sessions/s-ssh/context")).status, 404);
  assert.equal((await phone.request("GET", "/v1/sessions/s-ungrouped/context")).status, 404);
  assert.equal((await phone.request("GET", "/v1/sessions/unknown/context")).status, 404);

  // A visible read-only Plan session and a temporary conversation still load context.
  const plan = await phone.request("GET", "/v1/sessions/s-plan/context");
  assert.equal(plan.status, 200);
  assert.deepEqual(plan.body, { branch: null, detached: false, changes: { total: 0, files: [] }, todos: null });
  const temporary = await phone.request("GET", "/v1/sessions/s-tmp/context");
  assert.equal(temporary.status, 200);
  assert.deepEqual(temporary.body, { branch: null, detached: false, changes: { total: 0, files: [] }, todos: null });

  // A session with a file change but no checklist is not degraded.
  const beta = await phone.request("GET", "/v1/sessions/s-b1/context");
  assert.equal(beta.status, 200);
  assert.equal(beta.body.branch, "main");
  assert.equal(beta.body.changes.total, 1);
  assert.equal(beta.body.todos, null);
  assert.equal(beta.body.failed, undefined);
});

test("a failing context read degrades to a partial card, never a failed request", async (t) => {
  const { phone, host } = await setup(t);
  const call = host.call.bind(host);
  host.call = async (method, params) => {
    if (method === "review.sessionFiles") throw new Error("review index unavailable");
    return call(method, params);
  };
  const partial = await phone.request("GET", "/v1/sessions/s-a1/context");
  assert.equal(partial.status, 200);
  assert.equal(partial.body.failed, true);
  assert.equal(partial.body.branch, "feat/lan-webui-session-context");
  assert.deepEqual(partial.body.changes, { total: 0, files: [] });
  assert.equal(partial.body.todos.items.length, 5);

  host.call = async (method, params) => {
    if (method === "worktree.sessionContext") return { branch: null, head: "a".repeat(40) };
    if (method === "todos.get") throw new Error("checklist store unavailable");
    return call(method, params);
  };
  const detached = await phone.request("GET", "/v1/sessions/s-a1/context");
  assert.equal(detached.status, 200);
  assert.equal(detached.body.branch, null);
  assert.equal(detached.body.detached, true);
  assert.equal(detached.body.failed, true);
  assert.equal(detached.body.todos, null);
  assert.equal(detached.body.changes.total, 5);
});

test("context values are bounded and malformed rows are dropped", async (t) => {
  const { phone, host } = await setup(t);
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
  const response = await phone.request("GET", "/v1/sessions/s-a1/context");
  assert.equal(response.status, 200);
  assert.equal(response.body.branch.length, 121, "branch is clipped to 120 characters plus an ellipsis");
  assert.equal(response.body.detached, false);
  assert.equal(response.body.changes.total, 9, "the reported total survives a shorter page");
  assert.equal(response.body.changes.files.length, 1);
  assert.equal(response.body.changes.files[0].path.length, 501);
  assert.equal(response.body.changes.files[0].additions, 0);
  assert.equal(response.body.changes.files[0].deletions, 0);
  assert.equal("snapshotIds" in response.body.changes.files[0], false);
});

test("drive-relative paths and path-shaped roots keep only a safe name", async (t) => {
  const { phone, host } = await setup(t);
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
  const response = await phone.request("GET", "/v1/sessions/s-a1/context");
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.changes.files.map((file) => [file.path, file.root]), [
    [".../notes.md", "workspace"],
    [".../shared.md", "worktree"],
    ["src/app.ts", "secret"],
    ["src/lib.ts", "b"],
    ["src/win.ts", "project"],
    ["src/dots.ts", undefined],
  ]);
  const serialized = JSON.stringify(response.body);
  for (const leaked of ["C:", "server", "../secret", "a/b", "..\\\\", "share\\\\"]) {
    assert.equal(serialized.includes(leaked), false, `no native path fragment "${leaked}" leaves the host`);
  }
});
