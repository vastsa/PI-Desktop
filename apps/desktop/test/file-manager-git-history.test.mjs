import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const plugin = require("../resources/plugins/pi.file-manager/main.js");

test("File Manager refuses shallow history and retries with the real parent after fetching", async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-fm-history-")));
  const previousPi = globalThis.pi;
  t.after(async () => {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    await rm(scratch, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(scratch, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const source = join(scratch, "source");
  git(scratch, "init", "--quiet", "--initial-branch=main", source);
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.test");
  await writeFile(join(source, "README.md"), "initial\n");
  await writeFile(join(source, "unchanged.txt"), "unchanged\n");
  git(source, "add", "--", "README.md", "unchanged.txt");
  git(source, "commit", "--quiet", "-m", "Initial files");
  const parent = git(source, "rev-parse", "HEAD");
  await writeFile(join(source, "README.md"), "edited\n");
  git(source, "commit", "--quiet", "-am", "Edit README");
  const oid = git(source, "rev-parse", "HEAD");
  const clone = join(scratch, "clone");
  git(scratch, "clone", "--quiet", "--no-local", "--depth=1", source, clone);
  assert.equal(git(clone, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(git(clone, "rev-list", "--parents", "-1", oid), oid);

  globalThis.pi = { workspace: { get: async () => ({ path: clone }) } };
  const scope = { workspacePath: clone, rootPath: clone };
  const history = () => plugin.onPanelInvoke("fm.git.history", scope);
  const detail = (commit) => plugin.onPanelInvoke("fm.git.commitDetail", { ...scope, oid: commit, path: "README.md" });
  for (const response of [await history(), await detail(oid)]) {
    assert.equal(response.ok, false);
    assert.equal(response.code, "GIT_LAYOUT");
    assert.equal(response.commits, undefined);
    assert.equal(response.files, undefined);
    assert.equal(response.patch, undefined);
  }

  git(clone, "fetch", "--quiet", "--unshallow");
  const loaded = await history();
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  assert.deepEqual(loaded.commits.map((commit) => commit.oid), [oid, parent]);
  const retried = await detail(oid);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.parent, parent);
  assert.deepEqual(retried.files, [{ path: "README.md", status: "M" }]);
  assert.match(retried.patch.text, /^-initial\n\+edited$/m);

  const initial = await detail(parent);
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.equal(initial.parent, null);
  assert.deepEqual(initial.files, [
    { path: "README.md", status: "A" },
    { path: "unchanged.txt", status: "A" },
  ]);
});
