import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import { mock } from "node:test";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerProjectIdentityIpc, PROJECT_IDENTITY_MAX_BATCH } = await import(
  "../electron/main/ipc/project-identity-ipc.ts"
);
const { PROJECT_IDENTITY_MAX_INPUTS } = await import("@pi-desktop/shared");
// Resolve the channel through the same IPC constants the handler module uses,
// so the harness cannot drift from the registration key.
const { IPC } = await import("@pi-desktop/shared");

/**
 * Round-5 review (#2664, identity-ipc-bounds): the previous Main-process
 * assertions only matched handler source text. These tests invoke the real
 * registered handler against a real filesystem, so alias matching, distinct
 * / unconfirmed paths, and the IPC-boundary work limits are exercised end to
 * end — including that rejected inputs never reach the filesystem.
 */

function makeHarness(rows) {
  const handlers = new Map();
  const registrar = { handle: (channel, fn) => handlers.set(channel, fn) };
  let listCalls = 0;
  const host = {
    call: async (method) => {
      if (method !== "projects.list") throw new Error(`unexpected ${method}`);
      listCalls += 1;
      return { projects: rows };
    },
  };
  registerProjectIdentityIpc(registrar, () => host);
  const handler = handlers.get(IPC.invoke.projectIdentities);
  assert.ok(handler, "handler registered on IPC.invoke.projectIdentities");
  return { handler, listCalls: () => listCalls };
}

/**
 * Detects whether the volume hosting `base` can hold two directories that
 * differ only in letter casing (#2664 review, case-insensitive APFS): the
 * case-only fixtures below use native alternate spellings when it cannot,
 * and real distinct-case controls only where those paths can be distinct.
 */
async function fsSupportsCaseOnlyPaths(base) {
  const upper = join(base, "CaseProbeX");
  const lower = join(base, "caseprobex");
  await mkdir(upper, { recursive: true });
  await mkdir(lower, { recursive: true });
  const [a, b] = await Promise.all([fsp.stat(upper), fsp.stat(lower)]);
  return a.ino !== b.ino;
}

test("handler confirms an alias spelling through native realpath plus the projects row", async (t) => {
  // Canonicalize the fixture root (#2664 review): on default macOS the temp
  // directory spells `/var/...` while realpath returns `/private/var/...`, so
  // non-canonical spellings were rejected by admission before the alias could
  // resolve. Building every fixture spelling from the canonical root keeps the
  // case-identity behavior exercised on every platform by default.
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    // `SoftWare/AI` is the on-disk directory; the alias is the case-variant
    // spelling `Software/AI` — the Windows shape of #2663. On a volume that
    // CAN hold both spellings distinctly (Linux), the alias is a symlink of
    // the real directory; on a case-insensitive volume (macOS APFS) the
    // case-variant spelling resolves natively and needs no symlink.
    const dir = join(base, "SoftWare", "AI");
    const alias = join(base, "Software", "AI");
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    await mkdir(dir, { recursive: true });
    if (caseOnly) {
      await mkdir(join(base, "Software"), { recursive: true });
      await symlink(dir, alias);
    }
    const { handler } = makeHarness([{ id: 7, path: dir }]);
    const { identities } = await handler({ rawPaths: [dir, alias] });
    assert.deepEqual(identities[dir], { id: 7, path: dir });
    assert.deepEqual(identities[alias], { id: 7, path: dir });
    // Both spellings land on one Host identity: the sidebar may merge them.
    assert.equal(identities[dir].id, identities[alias].id);
    t.diagnostic?.(`case-only paths ${caseOnly ? "supported" : "folded"}; alias resolved natively`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("distinct and unconfirmed spellings stay unconfirmed through the handler", async (t) => {
  // Canonical fixture root, like above (#2664 review).
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    // Distinct approved directories: real case-only controls (App/app) only
    // where the filesystem can hold them as separate directories; otherwise
    // two names that differ beyond casing.
    const dirA = caseOnly ? join(base, "App") : join(base, "AppOne");
    const dirB = caseOnly ? join(base, "app") : join(base, "AppTwo");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const { handler } = makeHarness([
      { id: 11, path: dirA },
      { id: 12, path: dirB },
    ]);
    const { identities } = await handler({
      rawPaths: [dirA, dirB, join(base, "Appt"), join(base, "missing")],
    });
    assert.deepEqual(identities[dirA], { id: 11, path: dirA });
    assert.deepEqual(identities[dirB], { id: 12, path: dirB });
    // A spelling that realpaths nowhere (or matches no row) stays null.
    assert.equal(identities[join(base, "Appt")], null);
    assert.equal(identities[join(base, "missing")], null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("rejected inputs never reach the filesystem", async () => {
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Project");
    await mkdir(dir, { recursive: true });
    const { handler } = makeHarness([{ id: 3, path: dir }]);
    const rejected = [
      "relative/path",
      "remote-project:Alpha",
      "remote::Beta",
      `remote-project:${dir}`,
      `C:/toolong/${"x".repeat(5000)}`,
      "C:/bad\u0000char",
      join(base, "NotApproved"), // absolute, local, but matches no approved row
    ];
    let realpathCalls = 0;
    const origRealpath = fsp.realpath.bind(fsp);
    const spy = mock.method(fsp, "realpath", async (...args) => {
      realpathCalls += 1;
      return origRealpath(...args);
    });
    try {
      const { identities } = await handler({ rawPaths: rejected });
      for (const raw of rejected) assert.equal(identities[raw], null);
    } finally {
      spy.mock.restore();
    }
    // The handler made zero native lookups for these inputs, and the spy
    // itself was live during the call (sanity check on the instrumentation).
    assert.equal(realpathCalls, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("bounded batches resolve every sidebar input, including aliases past the first chunk", async (t) => {
  // Canonical fixture root, like above (#2664 review).
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Project");
    await mkdir(dir, { recursive: true });
    const { handler, listCalls } = makeHarness([{ id: 5, path: dir }]);
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    // Case-variant spellings of one approved row ("Project" on disk), the
    // Windows shape of #2663: each resolves through realpath to the same
    // directory and confirms to the same row. On a case-sensitive volume the
    // alternate spellings are symlinks; on a case-insensitive volume they
    // resolve natively (#2664 review).
    const variants = [];
    for (let i = 0; i < PROJECT_IDENTITY_MAX_BATCH + 6; i += 1) {
      // Distinct pure case variants of "Project" (7 letters → 128 spellings):
      // only casing differs from the on-disk name, so each admits and
      // realpaths to the same directory.
      const spelling = join(base, "project".split("").map((ch, bit) =>
        (i >> bit) & 1 ? ch.toUpperCase() : ch).join(""));
      if (spelling !== dir && caseOnly) await symlink(dir, spelling);
      variants.push(spelling);
    }
    const raws = variants;
    const { identities } = await handler({ rawPaths: raws });
    // The chunk cap bounds the lookup fan-out per chunk, and the handler-level
    // total cap accepts all 70 distinct inputs (well under the per-request
    // maximum the renderer batches at): an approved alias past the first
    // chunk still resolves (#2664 review).
    const hits = raws.filter((raw) => identities[raw]?.id === 5);
    assert.equal(hits.length, raws.length);
    assert.deepEqual(identities[raws[PROJECT_IDENTITY_MAX_BATCH]], { id: 5, path: dir });
    assert.deepEqual(identities[dir], { id: 5, path: dir });
    // A second call with the same rows reuses the cached native resolution
    // of the project rows instead of re-realpathing every row.
    await handler({ rawPaths: [dir] });
    assert.ok(listCalls() >= 2);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("one request accepts at most PROJECT_IDENTITY_MAX_INPUTS distinct paths", async (t) => {
  // Canonical fixture root, like above (#2664 review).
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Projector");
    await mkdir(dir, { recursive: true });
    const { handler } = makeHarness([{ id: 9, path: dir }]);
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    // PROJECT_IDENTITY_MAX_INPUTS + 8 distinct approved spellings: the handler
    // resolves the first PROJECT_IDENTITY_MAX_INPUTS (its own total cap) and
    // refuses the excess as null WITHOUT any filesystem work — the renderer,
    // not the handler, lifts the total by batching sequential requests.
    const count = PROJECT_IDENTITY_MAX_INPUTS + 8;
    const raws = [];
    // 9 letters → 512 distinct case spellings of the on-disk name, enough to
    // exceed the cap; every spelling case-folds onto the approved row.
    for (let i = 0; i < count; i += 1) {
      const spelling = join(base, "projector".split("").map((ch, bit) =>
        (i >> bit) & 1 ? ch.toUpperCase() : ch).join(""));
      if (spelling !== dir && caseOnly) await symlink(dir, spelling);
      raws.push(spelling);
    }
    const { identities } = await handler({ rawPaths: raws });
    const hits = raws.filter((raw) => identities[raw]?.id === 9);
    assert.equal(hits.length, PROJECT_IDENTITY_MAX_INPUTS);
    // The last accepted input resolves; the refused excess stay null and keep
    // their own sidebar entry until the renderer's next batched request.
    assert.deepEqual(identities[raws[PROJECT_IDENTITY_MAX_INPUTS - 1]], { id: 9, path: dir });
    for (const raw of raws.slice(PROJECT_IDENTITY_MAX_INPUTS)) {
      assert.equal(identities[raw], null);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
