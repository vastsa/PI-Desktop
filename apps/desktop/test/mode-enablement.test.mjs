import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IPC, modeRecipeSource } from "@pi-desktop/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { createModeRunCoordinator } = await import("../electron/main/runtime/mode-runs.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { registerModesIpc } = await import("../electron/main/ipc/modes-ipc.ts");
const { modeCommandAllowed, pickerModeCycle } = await import("../src/features/modes/mode-picker-model.ts");

async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "mode-switch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = [];
  const catalog = createModeCatalogService({ dir, composedBuiltins: true, onChanged: (next) => events.push(next) });
  await catalog.writeBundle("review", { source: modeRecipeSource("plan", { id: "review", label: "Review" }), prompt: "", agents: {} });
  const handlers = new Map();
  const registrar = { handle: (channel, fn) => handlers.set(channel, fn) };
  registerModesIpc({ registrar, catalog, runs: {} });
  return { dir, events, catalog, registrar, handlers, set: handlers.get(IPC.invoke.modesSetEnabled) };
}

test("IPC switches survive catalog restart, compose independently, and do not edit recipes", async (t) => {
  const { dir, catalog, events, set } = await fixture(t);
  const source = await catalog.read("review");
  assert.deepEqual(pickerModeCycle(await catalog.catalog()), ["agent", "ptc", "plan", "goal", "review"]);
  await set("ptc", false);
  assert.equal(modeCommandAllowed(events.at(-1), "builtin.mode.ptc"), false);
  await Promise.all([set("goal", false), set("review", false)]);
  const restart = createModeCatalogService({ dir, composedBuiltins: true });
  assert.deepEqual(pickerModeCycle(await restart.catalog()), ["agent", "plan"]);
  assert.deepEqual(await restart.read("review"), source);
  assert.deepEqual(pickerModeCycle(events.at(-1)), ["agent", "plan"]);
  assert.equal(modeCommandAllowed(events.at(-1), "builtin.mode.goal"), false);
  assert.equal(modeCommandAllowed(null, "builtin.mode.agent"), false);
  assert.equal(modeCommandAllowed(null, "builtin.session.new"), true);
  await assert.rejects(set("review", "false"), { errorCode: "INVALID_ARGUMENT" });
  await assert.rejects(set("../escape", true), { errorCode: "INVALID_ARGUMENT" });
  await assert.rejects(set("unknown", false), { errorCode: "MODE_NOT_FOUND" });
  await set("plan", false);
  await set("agent", false);
  assert.deepEqual(pickerModeCycle(await restart.catalog()), []);
  for (const id of ["agent", "ptc", "plan", "goal", "review"]) {
    await assert.rejects(restart.snapshotFor(id), { errorCode: "MODE_DISABLED" });
  }
  await set("plan", true);
  assert.equal(await restart.snapshotFor("plan"), undefined);
  assert.deepEqual(pickerModeCycle(await restart.catalog()), ["plan"]);
});

test("unreadable preference fails closed for its id, even with an older cached catalog", async (t) => {
  const { dir, catalog, set } = await fixture(t);
  await set("agent", true);
  await writeFile(join(dir, ".availability", "mode-agent.json"), "{}");
  await assert.rejects(catalog.snapshotFor("agent"), { errorCode: "MODE_PREFERENCE_INVALID" });
  const broken = await catalog.catalog();
  assert.deepEqual(pickerModeCycle(broken), ["ptc", "plan", "goal", "review"]);
  assert.ok(broken.diagnostics.some(d => d.modeId === "agent" && d.errors.includes("MODE_PREFERENCE_INVALID")));
  await assert.rejects(catalog.assertAvailability("agent"), { errorCode: "MODE_PREFERENCE_INVALID" });
  await set("agent", true);
  assert.equal((await catalog.catalog()).diagnostics.some(d => d.modeId === "agent"), false);
  assert.equal(await catalog.snapshotFor("agent"), undefined);
});

test("stale send, regenerate, queue, and explicit Goal reject before beginning a turn or replacing history/run", async (t) => {
  const { catalog, set, registrar, handlers } = await fixture(t);
  const calls = [];
  const host = { call(method) {
    calls.push(method);
    if (method === "settings.get") return {};
    if (method === "modes.get") return { run: null };
    if (method === "session.get" || method === "session.getMetadata") return { session: { id: "s", mode: "review" } };
    assert.fail(method);
  } };
  const activeTurns = new Map();
  const runs = createModeRunCoordinator({ catalog, getHost: () => host });
  registerAgentIpc({ registrar, getHost: () => host, getSidecar: () => ({}),
    modeRuns: runs, getAgentHostBridge: () => ({ queue: { push: () => assert.fail("queued disabled mode") } }),
    activeTurns, acquireSessionOperation: async () => () => {}, setNotificationViewingSessionId() {},
  });
  await set("review", false);
  await set("goal", false);
  for (const [channel, extra] of [[IPC.invoke.agentPrompt, {}], [IPC.invoke.agentPrompt, { truncateBefore: 0 }],
    [IPC.invoke.agentQueuePush, {}], [IPC.invoke.agentQueuePush, { startGoal: true }], [IPC.invoke.agentPrompt, { startGoal: true }]]) {
    await assert.rejects(handlers.get(channel)({ sessionId: "s", content: "new input", ...extra }), { errorCode: "MODE_DISABLED" });
  }
  activeTurns.set("s", "existing");
  await assert.rejects(handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content: "new objective", startGoal: true }), { errorCode: "MODE_DISABLED" });
  assert.deepEqual([...activeTurns], [["s", "existing"]]);
  assert.deepEqual(new Set(calls), new Set(["settings.get", "session.get", "modes.get", "session.getMetadata"]));
});

test("disable blocks a fresh user claim but leaves an existing Host run and its snapshot usable", async (t) => {
  const { catalog, set } = await fixture(t);
  const snapshot = await catalog.definition("review");
  const run = { id: "saved", modeId: "review", stageId: snapshot.stages[0].id, revision: 7, state: "running" };
  const calls = [];
  const host = { call(method) {
    calls.push(method);
    if (method === "modes.get") return { run };
    if (method === "modes.claimTurn") return { run, definition: snapshot, claimed: true, enteredStage: false };
    assert.fail(method);
  } };
  const runs = createModeRunCoordinator({ catalog, getHost: () => host });
  await set("review", false);
  const input = { sessionId: "s", turnId: "next", sessionMode: "review", content: "continue" };
  await assert.rejects(runs.prepareTurn({ ...input, origin: "user" }), { errorCode: "MODE_DISABLED" });
  assert.deepEqual(calls, []);
  const prepared = await runs.prepareTurn({ ...input, origin: "host" });
  assert.equal(prepared.definition, snapshot);
  assert.equal(prepared.modeTurn.runId, "saved");
  assert.deepEqual(calls, ["modes.get", "modes.claimTurn"]);
});

test("paired-host prompt and queue check the remote mode before sending, not a stale renderer selection", async (t) => {
  const { catalog, set } = await fixture(t);
  await set("plan", false);
  const { createRemoteBackend } = await import("../electron/main/remote/remote-backend.ts");
  const requests = [];
  const backend = createRemoteBackend({ hostKey: "h", assertModeEnabled: catalog.assertEnabled, client: {
    async request(method) {
      requests.push(method);
      if (method === "session/get") return { session: { mode: "plan" } };
      assert.fail(method);
    },
  } });
  for (const channel of [IPC.invoke.agentPrompt, IPC.invoke.agentQueuePush]) {
    await assert.rejects(backend.invoke(channel, [{ sessionId: "remote:h:s", content: "work", mode: "agent" }]), { errorCode: "MODE_DISABLED" });
  }
  assert.deepEqual(requests, ["session/get", "session/get"]);
});

test("local EnterPlanMode preserves the Host refusal; the same turn can still read", async (t) => {
  const { dir } = await fixture(t);
  const { modeEnablement } = await import("../electron/main/runtime/mode-enablement.ts");
  const { AgentSidecar } = await import("@pi-desktop/host-runtime");
  // Use the real reverse RPC boundary but a synthetic sidecar and a recording Host.
  const child = `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const m = JSON.parse(line);
    console.log(JSON.stringify(m.method ? { jsonrpc: '2.0', id: m.id, method: 'host.proxy', params: m.params }
      : { jsonrpc: '2.0', id: m.id, result: m.error ?? m.result }));
  })`;
  const sidecar = new AgentSidecar({ launch: { command: process.execPath, args: ["-e", child], cwd: tmpdir() },
    onStderr() {}, assertModeEnabled: modeEnablement(dir).assertEnabled });
  t.after(() => sidecar.dispose());
  const calls = [];
  sidecar.setHost({ onNotification: () => () => {}, onExit: () => () => {}, call: async (method, params) => { calls.push([method, params]); if (method === "plans.enter") throw new Error("PLAN_APPROVAL_STALE"); return { content: "fixture" }; } });
  const ids = { sessionId: "same", turnId: "agent-turn" };
  const denied = await sidecar.call("fixture", { method: "plans.enter", params: { ...ids, kind: "plan" } });
  assert.match(denied.message, /PLAN_APPROVAL_STALE/);
  const read = { ...ids, mode: "agent", toolName: "Read", args: { path: "example.txt" } };
  assert.deepEqual(await sidecar.call("fixture", { method: "tools.execute", params: read }), { content: "fixture" });
  assert.deepEqual(calls, [["plans.enter", { ...ids, kind: "plan" }], ["tools.execute", read]]);
});
