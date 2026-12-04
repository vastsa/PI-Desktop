import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

// Defensive contract test for the shallow-boundary decision in
// git-history.js. File and command boundaries are stubbed, so the test
// verifies the state machine directly: when the validated shallow metadata
// changes between the open-time read and the commit-detail decision, the
// request must fail closed with a safe error (GIT_STALE) instead of letting
// the boundary check and Git's parent lookup disagree (which would surface a
// `--root` diff mislabeling every file as added).

const require = createRequire(import.meta.url);
const NUL = String.fromCharCode(0);
const { createGitHistory } = require("../resources/plugins/pi.file-manager/git-history.js");

const BOUNDARY = "1".repeat(40);
const ROOT = "/repo";

const fakeStat = props => ({
  isSymbolicLink: () => !!props.symlink,
  isFile: () => !!props.file,
  isDirectory: () => !!props.dir,
  size: props.size ?? 0,
  dev: 1,
  ino: props.ino ?? 1,
});

/** Filesystem stub: `.git` looks ordinary; the shallow marker is scripted. */
const stubFs = ({ versions }) => {
  // One marker snapshot per logical read: lstat peeks the current snapshot,
  // open consumes it and advances. Each snapshot carries its own inode so
  // descriptor-identity changes can be scripted. A `null` snapshot means the
  // marker is gone (post-unshallow state).
  let opens = 0;
  const snapshot = () => versions[Math.min(opens, versions.length - 1)];
  const open = async markerPath => {
    if (!markerPath.endsWith("/.git/shallow")) throw new Error(`unexpected open: ${markerPath}`);
    const snap = snapshot();
    opens += 1;
    if (snap === null) { const e = new Error("no marker"); e.code = "ENOENT"; throw e; }
    const { content, ino } = snap;
    return {
      stat: async () => fakeStat({ file: true, size: content.length, ino }),
      read: async (buffer, offset, length) => {
        const bytes = Buffer.from(content, "utf8");
        const n = Math.min(length, bytes.length - offset);
        bytes.copy(buffer, offset, offset, offset + n);
        return { bytesRead: n };
      },
      close: async () => {},
    };
  };
  const lstat = async p => {
    if (p.endsWith("/.git/shallow")) {
      const snap = snapshot();
      if (snap === null) { const e = new Error("no marker"); e.code = "ENOENT"; throw e; }
      return fakeStat({ file: true, size: snap.content.length, ino: snap.ino });
    }
    if (p === `${ROOT}/.git`) return fakeStat({ dir: true });
    if (p === ROOT) return fakeStat({ file: true });
    // Every other metadata path is absent: the layout guards must pass.
    return null;
  };
  const realpath = async p => p;
  return { open, lstat, realpath, opens: () => opens };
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
      // Minimal fields, -z separated; `parentOid` empties to a boundary commit.
      const row = [headOid, parentOid, "Author", "2026-01-01T00:00:00Z", "subject"].join(NUL);
      return { stdout: Buffer.from(row + NUL) };
    }
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  };
  return { command, calls };
};

const makeHandler = ({ versions, headOid = BOUNDARY, parentOid = "" }) => {
  const fs = stubFs({ versions });
  const { command, calls } = stubCommands({ headOid, parentOid });
  const history = createGitHistory({
    gitContext: async () => ({ root: ROOT, key: "k", nested: false }),
    panelCommand: command,
    gitFileAllowed: async () => true,
    fail: (code, message) => { const err = new Error(message); err.code = code; throw err; },
    fs,
  });
  return { history, calls, fs };
};

test("an unchanged shallow marker still rejects the boundary commit as incomplete", async () => {
  // The marker reports the same OID set (and the same descriptor identity) at
  // open time and decision time: the boundary decision runs as before.
  const { history } = makeHandler({ versions: [
    { content: `${BOUNDARY}\n`, ino: 10 },
    { content: `${BOUNDARY}\n`, ino: 10 },
  ] });
  const err = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_SHALLOW");
});

test("shallow metadata that changes mid-request fails closed instead of diffing a moved boundary", async () => {
  // Open time: the marker lists only the boundary. By the time the parentless
  // commit is inspected, the marker lists another OID too — the validated
  // snapshot no longer describes the repository Git just read, so the request
  // must fail closed and never reach the `--root` diff decision.
  const { history, calls } = makeHandler({
    versions: [
      { content: `${BOUNDARY}\n`, ino: 10 },
      { content: `${BOUNDARY}\n${"2".repeat(40)}\n`, ino: 10 },
    ],
  });
  const err = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
  // Fail closed means exactly that: no `--root` diff of the boundary commit.
  assert.equal(calls.some(args => args[0] === "diff-tree"), false);
});

test("a replaced marker file with identical contents still fails closed", async () => {
  // The snapshot binds to the descriptor identity as well as the OID set: the
  // same OIDs through a different file instance are not the validated state.
  const { history } = makeHandler({ versions: [
    { content: `${BOUNDARY}\n`, ino: 10 },
    { content: `${BOUNDARY}\n`, ino: 11 },
  ] });
  // Same OID set through a different descriptor identity (inode 11).
  const err = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
});

test("a marker that disappears mid-request (unshallow) also fails closed", async () => {
  // Open time: a shallow snapshot exists. By decision time the marker is gone
  // (`git fetch --unshallow` removed it): the validated state no longer
  // describes the repository, so the request must fail closed. Git can now
  // resolve the full history, but the snapshot the request was authorized on
  // has changed — a stale refresh, not a diff against moved metadata.
  const { history } = makeHandler({ versions: [
    { content: `${BOUNDARY}\n`, ino: 10 },
    null,
  ] });
  const err = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
});


const HEAD = "c".repeat(40);
const v1 = { content: `${"9".repeat(40)}\n`, ino: 10 };
const v2 = { content: `${"9".repeat(40)}\n${"8".repeat(40)}\n`, ino: 10 };

test("an ordinary commit inside the boundary still returns its detail", async () => {
  // The marker is stable across every read of the request: the parent row,
  // raw diff and patch are all collected against one validated state and the
  // detail is returned as before.
  const { history } = makeHandler({
    versions: [v1, v1, v1, v1, v1, v1, v1, v1, v1, v1],
    headOid: HEAD,
    parentOid: "9".repeat(40),
  });
  const result = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" });
  assert.equal(result.ok, true);
  assert.equal(result.parent, "9".repeat(40));
  assert.equal(result.patch.kind, "text");
});

test("metadata that changes after the last Git read fails closed with no details", async () => {
  // Every Git read (parent row, diff-tree, cat-file) runs against the same
  // validated snapshot; the marker changes only AFTER the last command, at
  // the final state check. The result must not be returned: the detail was
  // authorized on metadata the repository no longer matches.
  const { history, calls } = makeHandler({
    versions: [v1, v1, v1, v1, v1, v1, v1, v1, v1, v2],
    headOid: HEAD,
    parentOid: "9".repeat(40),
  });
  const err = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
  // The commands did run (bound() verified the state before each one), but no
  // detail assembled across the change escapes the handler.
  assert.equal(calls.some(args => args[0] === "diff-tree"), true);
});
