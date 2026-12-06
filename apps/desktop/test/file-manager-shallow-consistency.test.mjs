import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

// #2691 review: the production adapter (`panelCommand`/`runGitCommand`) runs
// Git with an ordinary repository context and cannot pin the subprocess to the
// shallow marker snapshot validated at open time — Git derives its own shallow
// view from the LIVE marker at execution time, so a pre-dispatch attestation
// only proves what was observed before dispatch. A shallow repository must
// therefore return an EXPLICIT unavailable commit detail (GIT_SHALLOW) and
// collect nothing: no parent row, no merge-base, no diff, no patch. Complete
// repositories (no marker) have no snapshot to bind and keep the ordinary
// path; the positive controls for a genuine root commit and for a detail
// collected after unshallowing live here.

const require = createRequire(import.meta.url);
const NUL = String.fromCharCode(0);
const { createGitHistory } = require("../resources/plugins/pi.file-manager/git-history.js");

const BOUNDARY = "1".repeat(40);
const OTHER = "2".repeat(40);
const ROOT = "/repo";

const fakeStat = props => ({
  isSymbolicLink: () => !!props.symlink,
  isFile: () => !!props.file,
  isDirectory: () => !!props.dir,
  size: props.size ?? 0,
  dev: 1,
  ino: props.ino ?? 1,
});

/**
 * Filesystem stub: `.git` looks ordinary and the shallow marker is scripted.
 * `shallow: null` means a complete repository (no marker, post-unshallow).
 * `beyondRoot` marks a marker that is an out-of-repository symlink, which the
 * protected-path validation must reject from metadata alone. `open` and
 * `read` are recording spies: the presence-only reader must never call them
 * on the marker (#2691 review).
 */
const stubFs = ({ shallow = null, symlink = false } = {}) => {
  const markerBytes = shallow === null ? null : Buffer.from(`${shallow}\n`, "utf8");
  const opened = [];
  const open = async markerPath => {
    opened.push(markerPath);
    const error = new Error("the adapter must never open the shallow marker");
    error.code = "EACCES";
    throw error;
  };
  const lstat = async p => {
    if (p.endsWith("/.git/shallow")) {
      if (symlink) return fakeStat({ symlink: true, size: 41 });
      if (shallow === null) {
        const error = new Error("no marker");
        error.code = "ENOENT";
        throw error;
      }
      return fakeStat({ file: true, size: markerBytes.length, ino: 10 });
    }
    if (p === `${ROOT}/.git`) return fakeStat({ dir: true });
    if (p === ROOT) return fakeStat({ file: true });
    // Every other metadata path is absent: the layout guards must pass.
    return null;
  };
  const realpath = async p => p;
  return { open, lstat, realpath, opened };
};

/** Command boundary stub for the git invocations commitDetail performs. */
const stubCommands = ({ headOid, parentOid = "" }) => {
  const calls = [];
  const command = async (ctx, args, codes) => {
    calls.push(args);
    const sub = args[0];
    if (sub === "symbolic-ref") return { stdout: Buffer.from("refs/heads/main\n") };
    if (sub === "rev-parse") {
      if (args.includes("--show-toplevel")) return { stdout: Buffer.from(`${ROOT}\n`) };
      return { stdout: Buffer.from(`${headOid}\n`) };
    }
    if (sub === "merge-base") return { code: 0 };
    if (sub === "diff-tree") return { stdout: Buffer.from(`:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M${NUL}file.txt${NUL}`) };
    if (sub === "diff") return { stdout: Buffer.from(`diff --git a/file.txt b/file.txt\n@@ -1,2 +1,2 @@\n`) };
    if (sub === "cat-file") {
      if (args[1] === "-t") return { stdout: Buffer.from("blob\n") };
      if (args[1] === "-s") return { stdout: Buffer.from("12\n") };
      return { stdout: Buffer.from("hello\nworld\n") };
    }
    if (sub === "log") {
      // Minimal fields, -z separated; `parentOid` empties to a root commit.
      const row = [headOid, parentOid, "Author", "2026-01-01T00:00:00Z", "subject"].join(NUL);
      return { stdout: Buffer.from(row + NUL) };
    }
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  };
  return { command, calls };
};

const makeHandler = ({ shallow = null, symlink = false, headOid = BOUNDARY, parentOid = "" }) => {
  const fs = stubFs({ shallow, symlink });
  const { command, calls } = stubCommands({ headOid, parentOid });
  const history = createGitHistory({
    gitContext: async () => ({ root: ROOT, key: "k", nested: false }),
    panelCommand: command,
    gitFileAllowed: async () => true,
    fail: (code, message) => { const err = new Error(message); err.code = code; throw err; },
    fs,
  });
  return { history, calls, opened: fs.opened };
};

const HEAD = "c".repeat(40);

test("a shallow repository returns an explicit unavailable detail and collects no read", async () => {
  // A validated shallow marker means the adapter cannot prove Git consumed the
  // validated snapshot, so NO commit detail is produced — not even for a commit
  // the marker does not list. The refusal lands before any parent row, diff or
  // patch read, so nothing can describe another history.
  const { history, calls } = makeHandler({ shallow: BOUNDARY });
  for (const oid of [BOUNDARY, OTHER]) {
    const error = await history["fm.git.commitDetail"]({ oid, path: "file.txt" }).then(
      () => null,
      err => err,
    );
    assert.equal(error?.code, "GIT_SHALLOW");
  }
  for (const sub of ["log", "merge-base", "diff-tree", "cat-file", "diff"]) {
    assert.equal(calls.some(args => args[0] === sub), false, `no \`${sub}\` read runs for a shallow detail`);
  }
});

test("the adapter never opens or reads the shallow marker itself", async () => {
  // Presence-only (#2691 review): the pathname check and the metadata checks
  // are all the adapter needs — the parsed marker contents were unused, so
  // opening or reading the file would spend the protected-path budget on data
  // nothing consumes and could not prove the opened file was the validated
  // repository entry anyway. The stub's `open` throws, so any open attempt
  // fails the request; the marker is validated from `lstat` metadata alone.
  for (const shallow of [BOUNDARY, null]) {
    const { history, opened } = makeHandler({ shallow });
    const listed = await history["fm.git.history"]({});
    assert.equal(listed.ok, true);
    const detail = await history["fm.git.commitDetail"]({ oid: BOUNDARY, path: "file.txt" }).then(
      () => null,
      err => err,
    );
    assert.equal(detail === null || detail.code === "GIT_SHALLOW", true);
    assert.deepEqual(opened, [], "the adapter must never open the shallow marker");
  }
});

test("a shallow repository still lists its history", async () => {
  // Only commit DETAIL is unavailable; the history list stays viewable so the
  // user can see what needs `git fetch --unshallow`.
  const { history } = makeHandler({ shallow: BOUNDARY });
  const listed = await history["fm.git.history"]({});
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.commits.map(commit => commit.oid), [BOUNDARY]);
});

test("a genuine root commit in a complete repository keeps its --root diff (positive control)", async () => {
  // Parentless but in a repository with no shallow marker: nothing to bind, so
  // the `--root` diff is trustworthy and the ordinary path returns it.
  const { history, calls } = makeHandler({ headOid: HEAD });
  const result = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" });
  assert.equal(result.ok, true);
  assert.equal(result.parent, null);
  assert.deepEqual(result.files[0] && { path: result.files[0].path, status: result.files[0].status },
    { path: "file.txt", status: "M" });
  assert.equal(calls.some(args => args[0] === "diff-tree"), true);
});

test("after unshallowing the same commit returns its real detail (positive control)", async () => {
  // `git fetch --unshallow` removed the marker: the adapter opens a complete
  // repository next time, so the same request returns the parent row, diff and
  // patch exactly like any ordinary commit.
  const { history } = makeHandler({ shallow: null, headOid: HEAD, parentOid: "9".repeat(40) });
  const result = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" });
  assert.equal(result.ok, true);
  assert.equal(result.parent, "9".repeat(40));
  assert.equal(result.patch.kind, "text");
});

test("invalid shallow metadata is rejected before any Git command", async () => {
  // The marker is a protected path: an out-of-repository symlink is rejected
  // from its metadata alone, so no read of its contents and no Git history
  // command happens at all.
  const { history, calls } = makeHandler({ shallow: BOUNDARY, symlink: true });
  const error = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    err => err,
  );
  assert.equal(error?.code, "GIT_LAYOUT");
  assert.deepEqual(calls, [], "invalid shallow metadata is rejected before any Git command");
});
