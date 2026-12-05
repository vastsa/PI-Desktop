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
// #2691 review: the production adapter cannot pin the Git subprocess to the
// validated shallow marker snapshot (Git consults the live marker at execution
// time), so a shallow repository returns an EXPLICIT unavailable commit detail
// and collects no diff at all; the real change appears once the clone is
// completed, and a genuine root commit in a complete repository keeps its
// `--root` diff.
test("shallow clone commit detail is explicitly unavailable and works after unshallowing", async t => {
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

    // Explicit unavailable means NO shallow detail is produced at all: even a
    // genuine root commit (a local orphan branch, parentless but not listed in
    // the marker) gets the same refusal, because the adapter cannot prove any
    // Git read consumed the validated snapshot. The positive control for
    // genuine roots runs in a complete repository below.
    await run("git", ["-C", shallow, "config", "user.email", "test@example.com"]);
    await run("git", ["-C", shallow, "config", "user.name", "Test"]);
    const branch = (await run("git", ["-C", shallow, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    await run("git", ["-C", shallow, "checkout", "-q", "--orphan", "fresh"]);
    await run("git", ["-C", shallow, "rm", "-rq", "--cached", "."]);
    await run("sh", ["-c", `printf 'new\\n' > new.txt && git add new.txt`], { cwd: shallow });
    await run("git", ["-C", shallow, "commit", "-qm", "orphan root"]);
    const rootOid = (await run("git", ["-C", shallow, "rev-parse", "HEAD"])).stdout.trim();
    const rootDetail = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: rootOid });
    assert.equal(rootDetail.ok, false, "a shallow repository produces no commit detail, genuine root included");
    assert.equal(rootDetail.code, "GIT_SHALLOW");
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

// Explicit unavailable for shallow repositories: with a validated marker in
// place, the detail path must not spawn any Git read that could describe
// another history (no merge-base, no parent-row log, no diff-tree, no patch
// reads), while the history list stays viewable.
test("a shallow commit detail spawns no boundary or diff read", async t => {
  const full = await mkdtemp(join(tmpdir(), "fm-shallow-nodiff-full-"));
  const shallow = await mkdtemp(join(tmpdir(), "fm-shallow-nodiff-clone-"));
  const entry = require.resolve("../resources/plugins/pi.file-manager/main.js");
  const previousPi = globalThis.pi;
  globalThis.pi = {
    workspace: { get: async () => ({ path: shallow }) },
    plugin: { getDataPath: async () => null, getSettings: async () => ({}) },
  };
  delete require.cache[entry];
  const plugin = require(entry);
  const childProcess = require("node:child_process");
  const realSpawn = childProcess.spawn;
  const readArgs = [];
  childProcess.spawn = (file, argv, ...rest) => {
    if (Array.isArray(argv)) readArgs.push(argv[0]);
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

    await plugin.onLoad();
    const payload = { workspacePath: shallow, rootPath: shallow };
    const history = await plugin.onPanelInvoke("fm.git.history", payload);
    assert.equal(history.ok, true, "the history list stays viewable for a shallow clone");

    const rejected = await plugin.onPanelInvoke("fm.git.commitDetail", { ...payload, oid: head });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "GIT_SHALLOW", "the detail is an explicit unavailable");
    for (const sub of ["merge-base", "log", "diff-tree", "cat-file", "diff"]) {
      assert.equal(readArgs.some(args => args[0] === sub), false, `no \`${sub}\` read runs for a shallow detail`);
    }
  } finally {
    await plugin.onUnload();
    globalThis.pi = previousPi;
    delete require.cache[entry];
    await rm(full, { recursive: true, force: true });
    await rm(shallow, { recursive: true, force: true });
  }
});
