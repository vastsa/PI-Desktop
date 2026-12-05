import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

// Defensive contract test for the shallow-boundary decision in
// git-history.js. File and command boundaries are stubbed, so the test
// verifies the state machine directly: every shallow request must attest to
// the validated snapshot at read time — the pinned descriptor must still
// yield the validated bytes and the live marker must still be the same file
// instance with the same content — and a reader that cannot attest to the
// snapshot fails closed with no commit detail (#2691 review). The attestation
// the command observes at execution time (`ctx.attested`) is what
// distinguishes a bound read from a read merely surrounded by two checks.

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

/**
 * Filesystem stub: `.git` looks ordinary; the shallow marker is scripted.
 * One marker snapshot per logical open: each snapshot carries its own inode
 * and content. A `null` snapshot means the marker is gone (post-unshallow
 * state). The handle returned by `open` is PINNED to its snapshot: re-reading
 * through the same handle always yields that snapshot's own bytes, exactly
 * like the pinned descriptor in production. `pinBroken` simulates a reader
 * that cannot attest to the snapshot it validated (its pinned re-read fails).
 */
const stubFs = ({ versions, pinBroken = false }) => {
  let opens = 0;
  const snapshot = () => versions[Math.min(opens, versions.length - 1)];
  const contentOf = snap => Buffer.from(snap.content, "utf8");
  const open = async markerPath => {
    if (!markerPath.endsWith("/.git/shallow")) throw new Error(`unexpected open: ${markerPath}`);
    const snap = snapshot();
    opens += 1;
    if (snap === null) { const e = new Error("no marker"); e.code = "ENOENT"; throw e; }
    const bytes = contentOf(snap);
    let reads = 0;
    return {
      stat: async () => fakeStat({ file: true, size: bytes.length, ino: snap.ino }),
      read: async (buffer, offset, length, position) => {
        // The open-time validation read succeeds; every later re-read through
        // the pinned handle fails, so the reader cannot attest to the snapshot.
        reads += 1;
        if (pinBroken && reads > 1) throw new Error("the pinned reader cannot attest to the snapshot");
        const p = position ?? 0;
        const n = Math.min(length, bytes.length - p);
        bytes.copy(buffer, offset, p, p + n);
        return { bytesRead: n };
      },
      close: async () => {},
    };
  };
  const lstat = async p => {
    if (p.endsWith("/.git/shallow")) {
      const snap = snapshot();
      if (snap === null) { const e = new Error("no marker"); e.code = "ENOENT"; throw e; }
      return fakeStat({ file: true, size: contentOf(snap).length, ino: snap.ino });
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
  // Snapshot of the attestation the command observed at execution time.
  const attested = [];
  // Attestations the adapter actually consumed (attest() awaited) per command.
  const consumed = [];
  const command = async (ctx, args, codes) => {
    calls.push(args);
    // Production adapter contract (main.js `panelCommand`, #2691): a command
    // that runs under an attestation must CONSUME it — re-attest the
    // validated snapshot before Git sees the repository — and decline
    // (`GIT_STALE`) when consumption cannot be proven. A stub that merely
    // records the property would verify presence, not consumption.
    if (ctx.attested) {
      if (!(await ctx.attested.attest())) {
        const error = new Error("the adapter cannot prove the read consumes the attested snapshot");
        error.code = "GIT_STALE";
        throw error;
      }
      consumed.push({ args, snapshot: ctx.attested });
    }
    attested.push(ctx.attested === undefined ? "absent" : ctx.attested);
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
  return { command, calls, attested, consumed };
};

const makeHandler = ({ versions, headOid = BOUNDARY, parentOid = "", pinBroken = false }) => {
  const fs = stubFs({ versions, pinBroken });
  const { command, calls, attested, consumed } = stubCommands({ headOid, parentOid });
  const history = createGitHistory({
    gitContext: async () => ({ root: ROOT, key: "k", nested: false }),
    panelCommand: command,
    gitFileAllowed: async () => true,
    fail: (code, message) => { const err = new Error(message); err.code = code; throw err; },
    fs,
  });
  return { history, calls, attested, consumed, fs };
};

const HEAD = "c".repeat(40);
const v = ino => ({ content: `${"9".repeat(40)}\n`, ino });
const stable = n => Array.from({ length: n }, () => v(10));

test("an unchanged shallow marker still rejects the boundary commit as incomplete", async () => {
  // The marker lists the boundary commit and reports the same OID set (and the
  // same descriptor identity) whenever the request attests to it: the boundary
  // decision runs as before.
  const marker = { content: `${BOUNDARY}\n`, ino: 10 };
  const { history } = makeHandler({ versions: [marker, marker, marker, marker] });
  const err = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_SHALLOW");
});

test("the production read path consumes the validated snapshot at execution time", async () => {
  // Every diff-path command must run under an attestation naming the validated
  // snapshot object, and the adapter contract must CONSUME it: the stub
  // re-attests at execution time (like the production `panelCommand`) and
  // records what it consumed, so the read is proven to describe the snapshot
  // whose OID set was validated at open time — not merely a property set on
  // the context, and not merely a marker that happened to match before and
  // after the call.
  const { history, calls, attested, consumed } = makeHandler({
    versions: stable(4),
    headOid: HEAD,
    parentOid: "9".repeat(40),
  });
  const result = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" });
  assert.equal(result.ok, true);
  const diff = calls.findIndex(args => args[0] === "diff-tree");
  assert.notEqual(diff, -1);
  const snapshot = attested[diff];
  assert.notEqual(snapshot, "absent", "the diff-tree read must run under an attestation");
  assert.equal(snapshot.oids.has("9".repeat(40)), true, "the attested snapshot is the validated one");
  assert.equal(snapshot.bytes.toString("utf8"), "9".repeat(40) + "\n");
  // Consumption, not presence: the adapter re-attested THIS snapshot just
  // before dispatching THIS command.
  const proof = consumed.find(({ args }) => args === calls[diff]);
  assert.ok(proof, "the production read contract must consume the attestation before dispatch");
  assert.equal(proof.snapshot, snapshot);
});

test("a reader that cannot attest to the snapshot gets no commit detail", async () => {
  // Fail closed: the pinned reader cannot prove its reads consume the
  // validated snapshot, so the shallow request returns no detail at all —
  // conservative refusal instead of trusting partial output.
  const { history, calls } = makeHandler({ versions: stable(2), pinBroken: true });
  const err = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
  assert.equal(calls.some(args => args[0] === "diff-tree"), false);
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
    { content: `${BOUNDARY}\n`, ino: 10 },
    { content: `${BOUNDARY}\n`, ino: 11 },
  ] });
  const err = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
});

test("a marker that disappears mid-request (unshallow) also fails closed", async () => {
  // Open time: a shallow snapshot exists. By decision time the marker is gone
  // (`git fetch --unshallow` removed it): the validated state no longer
  // describes the repository, so the request must fail closed.
  const { history } = makeHandler({ versions: [
    { content: `${BOUNDARY}\n`, ino: 10 },
    { content: `${BOUNDARY}\n`, ino: 10 },
    null,
  ] });
  const err = await history["fm.git.commitDetail"]({ oid: BOUNDARY }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
});

test("an ordinary commit inside the boundary still returns its detail", async () => {
  // The attestation holds across every read of the request: the parent row,
  // raw diff and patch are all collected against one validated state and the
  // detail is returned as before.
  const { history } = makeHandler({
    versions: stable(8),
    headOid: HEAD,
    parentOid: "9".repeat(40),
  });
  const result = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" });
  assert.equal(result.ok, true);
  assert.equal(result.parent, "9".repeat(40));
  assert.equal(result.patch.kind, "text");
});

test("metadata that changes after the last Git read fails closed with no details", async () => {
  // Every Git read (parent row, diff-tree, cat-file) runs attested against the
  // same validated snapshot; the marker changes only for the final state
  // check. The result must not be returned: the detail was authorized on
  // metadata the repository no longer matches.
  const { history, calls } = makeHandler({
    versions: [...stable(7), { content: `${"9".repeat(40)}\n${"8".repeat(40)}\n`, ino: 10 }],
    headOid: HEAD,
    parentOid: "9".repeat(40),
  });
  const err = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" }).then(
    () => null,
    error => error,
  );
  assert.equal(err?.code, "GIT_STALE");
  // The commands did run (each under its own attestation), but no detail
  // assembled across the change escapes the handler.
  assert.equal(calls.some(args => args[0] === "diff-tree"), true);
});

test("a genuine root commit outside the shallow boundary keeps its diff (positive control)", async () => {
  // Parentless but NOT listed in the marker: a complete root commit, so the
  // `--root` diff is trustworthy and the adapter consumes the attestation on
  // every diff-path read exactly as for an ordinary commit.
  const { history, calls, consumed } = makeHandler({
    versions: stable(8),
    headOid: HEAD,
    parentOid: "",
  });
  const result = await history["fm.git.commitDetail"]({ oid: HEAD, path: "file.txt" });
  assert.equal(result.ok, true);
  assert.equal(result.parent, null);
  assert.equal(result.files[0]?.path, "file.txt");
  const diff = calls.findIndex(args => args[0] === "diff-tree");
  assert.notEqual(diff, -1);
  assert.ok(consumed.some(({ args }) => args === calls[diff]));
});
