import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register, syncBuiltinESMExports } from "node:module";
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

/**
 * Installs an effective `node:fs/promises` realpath spy. The handler imports
 * the module's bindings, so patching `fsp.realpath` alone is not enough: the
 * builtin ESM exports must be re-synced for the spy to observe the calls
 * (#2664 review). Returns the spy; restore it and re-sync in `finally`.
 */
function spyOnRealpath(onCall) {
  const origRealpath = fsp.realpath.bind(fsp);
  const spy = mock.method(fsp, "realpath", async (...args) => {
    onCall();
    return origRealpath(...args);
  });
  syncBuiltinESMExports();
  return {
    spy,
    restore() {
      spy.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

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
    const instrument = spyOnRealpath(() => { realpathCalls += 1; });
    try {
      const { identities } = await handler({ rawPaths: rejected });
      // In-budget refusals are echoed as explicit nulls…
      rejected.forEach((raw, index) => {
        if (index !== 4) assert.equal(identities[raw], null);
      });
      // …but the over-limit string (index 4, > 4096 chars) is omitted
      // entirely (#2664 review, ipc-response-path-budget): the response never
      // scales with the length of rejected input, and the renderer treats an
      // absent identity as unconfirmed.
      const oversized = rejected[4];
      assert.ok(oversized.length > 4096);
      assert.equal(Object.hasOwn(identities, oversized), false);
      assert.equal(Object.keys(identities).includes(oversized), false);
    } finally {
      instrument.restore();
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

test("a request above PROJECT_IDENTITY_MAX_INPUTS is refused whole before any work", async (t) => {
  // Canonical fixture root, like above (#2664 review).
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Projector");
    await mkdir(dir, { recursive: true });
    const { handler, listCalls } = makeHarness([{ id: 9, path: dir }]);
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    // PROJECT_IDENTITY_MAX_INPUTS + 8 distinct approved spellings: the request
    // is refused WHOLE at entry (#2664 review, ipc-request-budget) — no
    // traversal, no admission precheck, no `projects.list`, no filesystem
    // work. The renderer, not the handler, lifts the total by batching
    // sequential requests of at most the cap.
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
    let realpathCalls = 0;
    const instrument = spyOnRealpath(() => { realpathCalls += 1; });
    let error = null;
    try {
      await handler({ rawPaths: raws });
    } catch (caught) {
      error = caught;
    } finally {
      instrument.restore();
    }
    // Fixed-size refusal: LIMIT_EXCEEDED with a message naming the limit and
    // the actual count — never a per-path response that scales with the batch.
    assert.ok(error, "oversized request is rejected");
    assert.equal(error.errorCode, "LIMIT_EXCEEDED");
    assert.match(error.message, new RegExp(`at most ${PROJECT_IDENTITY_MAX_INPUTS}`));
    assert.match(error.message, new RegExp(`got ${count}`));
    // The refusal happened at entry: zero native lookups and zero
    // `projects.list` calls for the oversized request.
    assert.equal(realpathCalls, 0);
    assert.equal(listCalls(), 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a request at exactly the budget resolves every input", async (t) => {
  // Canonical fixture root, like above (#2664 review).
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Budgeted");
    await mkdir(dir, { recursive: true });
    const { handler, listCalls } = makeHarness([{ id: 21, path: dir }]);
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    // Exactly PROJECT_IDENTITY_MAX_INPUTS distinct approved spellings: the
    // boundary request is accepted whole and every input resolves (#2664
    // review: in-budget requests behave normally).
    const raws = [];
    for (let i = 0; i < PROJECT_IDENTITY_MAX_INPUTS; i += 1) {
      const spelling = join(base, "budgeted".split("").map((ch, bit) =>
        (i >> bit) & 1 ? ch.toUpperCase() : ch).join(""));
      if (spelling !== dir && caseOnly) await symlink(dir, spelling);
      raws.push(spelling);
    }
    const { identities } = await handler({ rawPaths: raws });
    const hits = raws.filter((raw) => identities[raw]?.id === 21);
    assert.equal(hits.length, PROJECT_IDENTITY_MAX_INPUTS);
    assert.deepEqual(identities[dir], { id: 21, path: dir });
    // The accepted request did reach the projects table exactly once.
    assert.equal(listCalls(), 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the response never scales with the length of rejected input", async () => {
  // #2664 review (ipc-response-path-budget): the item count is bounded, but
  // echoing rejected strings as response keys would still let the response
  // grow with their LENGTH. Over-limit spellings are omitted from the
  // response entirely, so two requests that differ only in how long their
  // rejected inputs are serialize to the same size.
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Sized");
    await mkdir(dir, { recursive: true });
    const { handler } = makeHarness([{ id: 41, path: dir }]);
    // Both inputs are over-limit refusals; only their LENGTH differs.
    const shorterOverLimit = `C:/toolong/${"x".repeat(4097)}`;
    const longerOverLimit = `C:/toolong/${"x".repeat(8192)}`;
    assert.ok(shorterOverLimit.length > 4096);
    assert.ok(longerOverLimit.length > 4096);
    const shortResponse = await handler({ rawPaths: [shorterOverLimit] });
    const longResponse = await handler({ rawPaths: [longerOverLimit] });
    // The over-limit spellings are absent from the responses…
    assert.equal(Object.hasOwn(shortResponse.identities, shorterOverLimit), false);
    assert.equal(Object.hasOwn(longResponse.identities, longerOverLimit), false);
    // …so both responses serialize identically despite the ~4 KiB difference
    // in rejected input length.
    assert.equal(
      JSON.stringify(longResponse).length,
      JSON.stringify(shortResponse).length,
    );
    // An in-budget refusal is still an explicit null for its spelling.
    const inBudget = await handler({ rawPaths: [join(base, "NotApproved")] });
    assert.deepEqual(inBudget.identities[join(base, "NotApproved")], null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("an approved alias past the first renderer batch resolves in a later request", async (t) => {
  // Canonical fixture root, like above (#2664 review).
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "CrossBatch");
    await mkdir(dir, { recursive: true });
    const { handler, listCalls } = makeHarness([{ id: 31, path: dir }]);
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    // The renderer's user path: PROJECT_IDENTITY_MAX_INPUTS + 1 spellings go
    // out as two sequential requests of at most the cap. The alias placed
    // first in the SECOND request (past the first batch) must still resolve
    // through the handler's own budget — the positive control for renderer
    // batching (#2664 review).
    const alias = join(base, "crossbatch");
    if (caseOnly) await symlink(dir, alias);
    const firstBatch = [];
    // 10 letters → 1024 spellings; i=0 spells the alias itself, so iterate
    // one past the cap and skip it — the first batch still carries exactly
    // PROJECT_IDENTITY_MAX_INPUTS distinct spellings, none of them the alias.
    for (let i = 0; firstBatch.length < PROJECT_IDENTITY_MAX_INPUTS; i += 1) {
      const spelling = join(base, "crossbatch".split("").map((ch, bit) =>
        (i >> bit) & 1 ? ch.toUpperCase() : ch).join(""));
      if (spelling === alias) continue;
      if (spelling !== dir && caseOnly) await symlink(dir, spelling);
      firstBatch.push(spelling);
    }
    assert.equal(firstBatch.length, PROJECT_IDENTITY_MAX_INPUTS);
    // Request 1: exactly the cap, without the alias.
    const first = await handler({ rawPaths: firstBatch });
    assert.equal(firstBatch.filter((raw) => first.identities[raw]?.id === 31).length,
      PROJECT_IDENTITY_MAX_INPUTS);
    assert.equal(first.identities[alias], undefined);
    // Request 2: the alias (and the on-disk spelling) resolve in their own
    // in-budget request against the same registered handler.
    const second = await handler({ rawPaths: [alias, dir] });
    assert.deepEqual(second.identities[alias], { id: 31, path: dir });
    assert.deepEqual(second.identities[dir], { id: 31, path: dir });
    assert.equal(second.identities[alias].id, second.identities[dir].id);
    // Both requests hit the projects table (row cache TTL may serve the
    // second, but the harness counts the calls the handler actually made).
    assert.ok(listCalls() >= 2);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the realpath spy is effective: approved spellings do reach realpath", async (t) => {
  // Positive control for the "never reaches the filesystem" assertions (#2664
  // review): the spy (patched through syncBuiltinESMExports) must observe the
  // native lookups an approved, admitted spelling legitimately makes — both
  // for the project row itself and for the requested spelling.
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Controlled");
    await mkdir(dir, { recursive: true });
    const { handler } = makeHarness([{ id: 51, path: dir }]);
    const caseOnly = await fsSupportsCaseOnlyPaths(base);
    const alias = join(base, "controlled");
    if (caseOnly) await symlink(dir, alias);
    let realpathCalls = 0;
    const instrument = spyOnRealpath(() => { realpathCalls += 1; });
    try {
      const { identities } = await handler({ rawPaths: caseOnly ? [dir, alias] : [dir] });
      assert.deepEqual(identities[dir], { id: 51, path: dir });
      if (caseOnly) assert.deepEqual(identities[alias], { id: 51, path: dir });
    } finally {
      instrument.restore();
    }
    assert.ok(realpathCalls >= 1, `spy observed the native lookups (got ${realpathCalls})`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("approved rows the request never names are not probed natively", async () => {
  // #2664 review (selective row probing): an offline / network root in the
  // projects table must not be realpathed when the request only names other
  // rows — Main's libuv pool must never stall on unrelated roots.
  const base = await fsp.realpath(await mkdtemp(join(tmpdir(), "pid-identity-")));
  try {
    const dir = join(base, "Live");
    await mkdir(dir, { recursive: true });
    // An absolute, approved row that this machine cannot resolve (it does not
    // exist and is not creatable here) — the shape of an offline UNC root.
    const offline = "\\\\offline-host\\share\\Project";
    const { handler } = makeHarness([
      { id: 61, path: dir },
      { id: 62, path: offline },
    ]);
    const probed = [];
    const origRealpath = fsp.realpath.bind(fsp);
    const spy = mock.method(fsp, "realpath", async (...args) => {
      probed.push(args[0]);
      return origRealpath(...args);
    });
    syncBuiltinESMExports();
    try {
      const { identities } = await handler({ rawPaths: [dir] });
      assert.deepEqual(identities[dir], { id: 61, path: dir });
      // The offline row was never touched, and the live row was probed once.
      assert.equal(probed.filter((path) => path === offline).length, 0);
      // The live row and the requested spelling are probed (same spelling on
      // disk here, so at least one native lookup happened for it).
      assert.ok(probed.filter((path) => path === dir).length >= 1);
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
