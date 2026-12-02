import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import test from "node:test";

const run = promisify(execFile);
const require = createRequire(import.meta.url);

// A shallow clone reports no parents at the boundary commit, so a naive
// `diff-tree --root` without a parent mislabels every existing file as added.
// The history panel must instead ask for the missing history and show the real
// change once the clone is completed.
test("shallow clone commit detail rejects the boundary commit and works after unshallowing", async t => {
  const full = await mkdtemp(join(tmpdir(), "fm-shallow-full-"));
  const shallow = await mkdtemp(join(tmpdir(), "fm-shallow-clone-"));
  const entry = require.resolve("../resources/plugins/pi.file-manager/main.js");
  const previousPi = globalThis.pi;
  globalThis.pi = {
    workspace: { get: async () => ({ path: shallow }) },
    plugin: { getDataPath: async () => null, getSettings: async () => ({}) },
  };
  delete require.cache[entry];
  const plugin = require(entry);
  try {
    await run("git", ["init", "-q", full]);
    await run("git", ["-C", full, "config", "user.email", "test@example.com"]);
    await run("git", ["-C", full, "config", "user.name", "Test"]);
    await run("sh", ["-c", `printf 'one\\n' > README.md && printf 'x\\n' > other.txt && git add README.md other.txt`], { cwd: full });
    await run("git", ["-C", full, "commit", "-qm", "init"]);
    await run("sh", ["-c", `printf 'two\\n' > README.md && git add README.md`], { cwd: full });
    await run("git", ["-C", full, "commit", "-qm", "second"]);
    await run("git", ["clone", "-q", "--depth=1", "--no-local", full, shallow]);
    const head = (await run("git", ["-C", shallow, "rev-parse", "HEAD"])).stdout.trim();

    await plugin.onLoad();
    const payload = { workspacePath: shallow, rootPath: shallow };
    const history = await plugin.onPanelInvoke("fm.git.history", payload);
    assert.equal(history.ok, true, "a shallow repository stays viewable");
    assert.equal(history.commits[0].oid, head);

    const rejected = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: head });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "GIT_SHALLOW");

    // A genuine root commit on a local orphan branch is parentless but complete even
    // while the repository stays shallow: the shallow marker lists only the original
    // boundary OID, so this commit must keep its real `--root` diff.
    const branch = (await run("git", ["-C", shallow, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    await run("git", ["-C", shallow, "config", "user.email", "test@example.com"]);
    await run("git", ["-C", shallow, "config", "user.name", "Test"]);
    await run("git", ["-C", shallow, "checkout", "-q", "--orphan", "fresh"]);
    await run("git", ["-C", shallow, "rm", "-rq", "--cached", "."]);
    await run("sh", ["-c", `printf 'new\\n' > new.txt && git add new.txt`], { cwd: shallow });
    await run("git", ["-C", shallow, "commit", "-qm", "orphan root"]);
    const rootOid = (await run("git", ["-C", shallow, "rev-parse", "HEAD"])).stdout.trim();
    const rootDetail = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: rootOid });
    assert.equal(rootDetail.ok, true, "a genuine root commit is not a shallow boundary");
    assert.deepEqual(rootDetail.files.map(file => ({ path: file.path, status: file.status })),
      [{ path: "new.txt", status: "A" }]);
    await run("sh", ["-c", "rm -f README.md other.txt"], { cwd: shallow });
    await run("git", ["-C", shallow, "checkout", "-q", branch]);
    await run("git", ["-C", shallow, "branch", "-qD", "fresh"]);

    await run("git", ["-C", shallow, "fetch", "--unshallow", "-q", "origin"]);
    const completed = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: head });
    assert.equal(completed.ok, true);
    assert.deepEqual(completed.files.map(file => ({ path: file.path, status: file.status })),
      [{ path: "README.md", status: "M" }]);
  } finally {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    delete require.cache[entry];
    await rm(full, { recursive: true, force: true });
    await rm(shallow, { recursive: true, force: true });
  }
});

// The shallow metadata is a protected Git path: only an ordinary in-repository
// regular file may be read, bounded by a size cap. A symlinked or oversized
// marker is indirection and must be rejected from its metadata alone, before
// any read of its contents — the external target here never gets read, so the
// failure code is GIT_LAYOUT rather than the GIT_SHALLOW of a real boundary.
test("invalid shallow metadata is rejected without being read", async t => {
  const full = await mkdtemp(join(tmpdir(), "fm-shallow-full-"));
  const shallow = await mkdtemp(join(tmpdir(), "fm-shallow-clone-"));
  const outside = await mkdtemp(join(tmpdir(), "fm-shallow-outside-"));
  const entry = require.resolve("../resources/plugins/pi.file-manager/main.js");
  const previousPi = globalThis.pi;
  globalThis.pi = {
    workspace: { get: async () => ({ path: shallow }) },
    plugin: { getDataPath: async () => null, getSettings: async () => ({}) },
  };
  delete require.cache[entry];
  const plugin = require(entry);
  // Spy on child_process.spawn: every Git invocation goes through it, while
  // execFile (used by the setup helpers above) keeps its internal binding.
  const childProcess = require("node:child_process");
  const realSpawn = childProcess.spawn;
  let spawns = 0;
  childProcess.spawn = (...args) => { spawns += 1; return realSpawn(...args); };
  t.after(() => { childProcess.spawn = realSpawn; });
  try {
    await run("git", ["init", "-q", full]);
    await run("git", ["-C", full, "config", "user.email", "test@example.com"]);
    await run("git", ["-C", full, "config", "user.name", "Test"]);
    await run("sh", ["-c", `printf 'one\\n' > README.md && git add README.md`], { cwd: full });
    await run("git", ["-C", full, "commit", "-qm", "init"]);
    await run("git", ["clone", "-q", "--depth=1", "--no-local", full, shallow]);
    const head = (await run("git", ["-C", shallow, "rev-parse", "HEAD"])).stdout.trim();

    await plugin.onLoad();
    const payload = { workspacePath: shallow, rootPath: shallow };
    const marker = join(shallow, ".git", "shallow");

    // A symlinked marker pointing outside the repository is rejected as
    // indirection; the contents (which here list the boundary OID) are never read,
    // and no Git history command is dispatched at all.
    const target = join(outside, "shallow");
    await run("sh", ["-c", `printf '%s\\n' '${head}' > '${target}'`]);
    await run("sh", ["-c", `rm -f '${marker}' && ln -s '${target}' '${marker}'`]);
    spawns = 0;
    const linked = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: head });
    assert.equal(linked.ok, false);
    assert.equal(linked.code, "GIT_LAYOUT", "a symlinked shallow marker is not read");
    assert.equal(spawns, 0, "invalid shallow metadata is rejected before any Git command");

    // An oversized but well-formed marker exceeds the bounded-read cap: the
    // rejection comes from the size alone, before any read of its contents
    // and before any Git history command runs.
    await run("sh", ["-c", `rm -f '${marker}' && for i in $(seq 1 2000); do echo '${head}'; done > '${marker}'`]);
    spawns = 0;
    const oversized = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: head });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.code, "GIT_LAYOUT", "an oversized shallow marker is not read");
    assert.equal(spawns, 0, "invalid shallow metadata is rejected before any Git command");
  } finally {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    delete require.cache[entry];
    await rm(full, { recursive: true, force: true });
    await rm(shallow, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

// The diff collection itself is bound to the validated shallow snapshot: every
// Git command on the raw-diff and patch paths re-verifies the snapshot before
// it runs. A stub at the Git boundary replaces the marker just before the
// `diff-tree` dispatch, simulating a shallow-state change during diff
// collection: the request must fail closed with `GIT_STALE` and return no diff
// result at all, and the same commit must still produce its real diff once the
// marker matches the validated snapshot again.
test("a shallow snapshot change during diff collection returns no diff result", async t => {
  const full = await mkdtemp(join(tmpdir(), "fm-shallow-bound-full-"));
  const shallow = await mkdtemp(join(tmpdir(), "fm-shallow-bound-clone-"));
  const entry = require.resolve("../resources/plugins/pi.file-manager/main.js");
  const previousPi = globalThis.pi;
  globalThis.pi = {
    workspace: { get: async () => ({ path: shallow }) },
    plugin: { getDataPath: async () => null, getSettings: async () => ({}) },
  };
  delete require.cache[entry];
  const plugin = require(entry);
  const childProcess = require("node:child_process");
  const { writeFileSync, readFileSync } = require("node:fs");
  const realSpawn = childProcess.spawn;
  const payload = { workspacePath: shallow, rootPath: shallow };
  const marker = join(shallow, ".git", "shallow");
  let mutateBeforeDiffTree = null;
  childProcess.spawn = (file, argv, ...rest) => {
    if (mutateBeforeDiffTree && Array.isArray(argv) && argv.includes("diff-tree")) {
      mutateBeforeDiffTree();
      mutateBeforeDiffTree = null;
    }
    return realSpawn(file, argv, ...rest);
  };
  t.after(() => { childProcess.spawn = realSpawn; });
  try {
    await run("git", ["init", "-q", full]);
    await run("git", ["-C", full, "config", "user.email", "test@example.com"]);
    await run("git", ["-C", full, "config", "user.name", "Test"]);
    await run("sh", ["-c", `printf 'one\\n' > README.md && git add README.md`], { cwd: full });
    await run("git", ["-C", full, "commit", "-qm", "init"]);
    await run("git", ["clone", "-q", "--depth=1", "--no-local", full, shallow]);
    const head = (await run("git", ["-C", shallow, "rev-parse", "HEAD"])).stdout.trim();
    const original = readFileSync(marker, "utf8");

    await plugin.onLoad();
    // A genuine root commit takes the successful diff path: parentless but not
    // a listed boundary, so its `--root` diff is collected.
    await run("git", ["-C", shallow, "config", "user.email", "test@example.com"]);
    await run("git", ["-C", shallow, "config", "user.name", "Test"]);
    await run("git", ["-C", shallow, "checkout", "-q", "--orphan", "fresh"]);
    await run("git", ["-C", shallow, "rm", "-rq", "--cached", "."]);
    await run("sh", ["-c", `printf 'new\\n' > new.txt && git add new.txt`], { cwd: shallow });
    await run("git", ["-C", shallow, "commit", "-qm", "orphan root"]);
    const rootOid = (await run("git", ["-C", shallow, "rev-parse", "HEAD"])).stdout.trim();

    // Replace the marker (different contents and file instance) at the moment
    // the diff-tree command is about to run: the pre-command re-verification
    // must abort before the diff is collected.
    mutateBeforeDiffTree = () => writeFileSync(marker, `${rootOid}\n`);
    const interrupted = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: rootOid });
    assert.equal(interrupted.ok, false, "a mid-diff shallow change fails closed");
    assert.equal(interrupted.code, "GIT_STALE", "the request is refreshed, not served from a moved snapshot");
    assert.equal(interrupted.files, undefined, "no diff result is returned");
    assert.equal(interrupted.commit, undefined, "no commit detail is returned");

    // With the marker matching the validated snapshot again, the same request
    // returns the real diff: the successful diff path stays reachable.
    writeFileSync(marker, original);
    const completed = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: rootOid });
    assert.equal(completed.ok, true);
    assert.deepEqual(completed.files.map(file => ({ path: file.path, status: file.status })),
      [{ path: "new.txt", status: "A" }]);
  } finally {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    delete require.cache[entry];
    await rm(full, { recursive: true, force: true });
    await rm(shallow, { recursive: true, force: true });
  }
});
