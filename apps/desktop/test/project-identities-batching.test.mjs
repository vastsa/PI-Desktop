import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PROJECT_IDENTITY_MAX_INPUTS } = await import("@pi-desktop/shared");
const { IPC } = await import("@pi-desktop/shared");
const { resolveProjectIdentities } = await import("../src/lib/project-identities-ipc.ts");

/**
 * Round-6 review (#2664, ipc-request-budget): the renderer batching is
 * exercised as behavior, not source text. `resolveProjectIdentities` runs
 * against a stubbed preload bridge that records every invoke, so the batch
 * sizes, the sequential ordering, and the merged identity map are observable
 * — including an approved alias that only appears past the first batch.
 */

/** A preload bridge stand-in that answers every identity from `rows`. */
function makeBridge(rows) {
  const calls = [];
  return {
    calls,
    invoke: async (channel, payload) => {
      assert.equal(channel, IPC.invoke.projectIdentities);
      const rawPaths = payload?.rawPaths ?? [];
      calls.push(rawPaths);
      const identities = {};
      for (const raw of rawPaths) {
        const hit = rows.find((row) => row.spellings.includes(raw));
        identities[raw] = hit ? { id: hit.id, path: hit.path } : null;
      }
      return { ok: true, data: { identities } };
    },
  };
}

test("an input set at or under the cap is one request", async () => {
  const bridge = makeBridge([]);
  globalThis.window = { piDesktop: bridge };
  const inputs = Array.from({ length: PROJECT_IDENTITY_MAX_INPUTS }, (_, i) => `C:/p/${i}`);
  const { identities } = await resolveProjectIdentities(inputs);
  assert.equal(bridge.calls.length, 1);
  assert.deepEqual(bridge.calls[0], inputs);
  assert.equal(Object.keys(identities).length, PROJECT_IDENTITY_MAX_INPUTS);
});

test("an input set above the cap is batched into sequential requests of at most the cap", async () => {
  const bridge = makeBridge([]);
  globalThis.window = { piDesktop: bridge };
  const inputs = Array.from({ length: PROJECT_IDENTITY_MAX_INPUTS + 44 }, (_, i) => `C:/p/${i}`);
  const { identities } = await resolveProjectIdentities(inputs);
  // Every batch respects the handler's per-request budget, and the batches
  // together carry every input exactly once, in order.
  assert.equal(bridge.calls.length, 2);
  assert.ok(bridge.calls[0].length <= PROJECT_IDENTITY_MAX_INPUTS);
  assert.ok(bridge.calls[1].length <= PROJECT_IDENTITY_MAX_INPUTS);
  assert.equal(bridge.calls[0].length, PROJECT_IDENTITY_MAX_INPUTS);
  assert.equal(bridge.calls[1].length, 44);
  assert.deepEqual([...bridge.calls[0], ...bridge.calls[1]], inputs);
  assert.equal(Object.keys(identities).length, inputs.length);
});

test("an alias past the first batch resolves through a later batched request", async () => {
  // One approved project row; the alias spelling is only ever answered in a
  // request that carries it — the positive control for renderer batching
  // (#2664 review): the merged map confirms it to the same Host identity.
  const dir = "C:/SoftWare/AI";
  const alias = "C:/Software/AI";
  const bridge = makeBridge([{ id: 7, path: dir, spellings: [dir, alias] }]);
  globalThis.window = { piDesktop: bridge };
  const inputs = [
    ...Array.from({ length: PROJECT_IDENTITY_MAX_INPUTS }, (_, i) => `C:/filler/${i}`),
    alias,
  ];
  const { identities } = await resolveProjectIdentities(inputs);
  assert.equal(bridge.calls.length, 2);
  // The alias rode in the second batch and resolved to the Host identity —
  // the same id the canonical spelling carries wherever it was requested.
  assert.deepEqual(identities[alias], { id: 7, path: dir });
  assert.equal(identities[alias].id, 7);
});

test("a batched request that fails rejects the whole resolution", async () => {
  const calls = [];
  globalThis.window = {
    piDesktop: {
      invoke: async (channel, payload) => {
        calls.push(payload?.rawPaths ?? []);
        if (calls.length === 2) {
          return { ok: false, error: { code: "LIMIT_EXCEEDED", message: "boom" } };
        }
        return { ok: true, data: { identities: {} } };
      },
    },
  };
  const inputs = Array.from({ length: PROJECT_IDENTITY_MAX_INPUTS + 1 }, (_, i) => `C:/p/${i}`);
  await assert.rejects(resolveProjectIdentities(inputs), /boom/);
  assert.equal(calls.length, 2);
});
