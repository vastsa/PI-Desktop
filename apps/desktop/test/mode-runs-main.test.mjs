import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createModeRunCoordinator, modeContinuationOrigin, modeContinuationRequest, MODE_CONTINUATION_CONTENT } =
  await import("../electron/main/runtime/mode-runs.ts");
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { registerModesIpc } = await import("../electron/main/ipc/modes-ipc.ts");
const { IPC } = await import("@pi-desktop/shared");
const { parseModeTurnNotice, parseModeLaunchParams } = await import("../../../packages/agent-runtime/src/modes/mode-params.ts");
const { applyStageExecution, toSidecarModeDefinition } = await import("../electron/main/runtime/mode-sidecar-definition.ts");

test("direct stages remove bindings without mutating the PTC catalog or legacy launches", () => {
  const scriptTools = [Object.freeze({ name: "lookup", ptcBinding: "lookup" })];
  const sidecarParams = { codemodeEnabled: true, pluginTools: scriptTools };
  const launch = { scriptTools, sidecarParams };
  const definition = { composition: {}, stages: [{ id: "read", execution: "direct" }, { id: "run", execution: "ptc" }, { id: "default" }] };
  applyStageExecution(launch, { ...definition, legacyPtc: true }, "read");
  applyStageExecution(launch, definition, "default");
  assert.equal(sidecarParams.pluginTools, scriptTools);
  assert.equal(sidecarParams.codemodeEnabled, true);
  applyStageExecution(launch, definition, "read");
  assert.deepEqual(sidecarParams, { pluginTools: [{ name: "lookup" }] });
  applyStageExecution(launch, definition, "run");
  assert.equal(sidecarParams.pluginTools, scriptTools);
  assert.equal(sidecarParams.codemodeEnabled, true);
});
const { MODE_STARTERS, workflowStarterDraft } = await import("../src/features/modes/mode-creation-templates.ts");

const staged = {
  version: 1,
  id: "feature",
  label: "Feature",
  description: "",
  permission: "agent",
  prompt: "",
  source: "user",
  artifacts: [],
  budget: { maxTurns: 20, maxTokens: null },
  returnTo: "agent",
  stages: [{ id: "build", prompt: "", permission: "agent", loop: true, onEnter: [], onCompaction: [], exit: [] }],
};

function run(overrides = {}) {
  return {
    id: "run1",
    sessionId: "s1",
    modeId: "feature",
    snapshotHash: "h",
    input: "build it",
    stageId: "build",
    state: "running",
    revision: 3,
    roundsCompleted: 0,
    tokensUsed: 0,
    maxTurns: 20,
    maxTokens: null,
    artifactPaths: {},
    createdAt: "t",
    updatedAt: "t",
    ...overrides,
  };
}

function fixture({ open = null, claim, hasPendingBackgroundWork, settle = { run: null, continue: false }, pendingReturn = null, catalogModes = null, featureReturnTo = "agent", reviewDefinition, ptcSnapshot } = {}) {
  const calls = [];
  const continuations = [];
  const aborts = [];
  const notices = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "modes.get") return { run: open, ...(params.includePtcSnapshot && ptcSnapshot ? { ptcSnapshot } : {}) };

      if (method === "modes.start" || method === "modes.claimTurn") {
        const answer = claim ?? { claimed: true, run: run({ activeTurnId: params.turnId }), enteredStage: method === "modes.start", definition: { ...staged, returnTo: featureReturnTo } };
        return answer.run?.modeId === "goal" ? { ...answer, goalAcceptance: "Tests pass", goalAcceptanceRevision: 2 } : answer;
      }
      if (method === "modes.startGoal") return { claimed: true, run: run({ modeId: "goal", activeTurnId: params.turnId }), enteredStage: true, definition: params.modeSnapshot };
      if (method === "modes.resetGoalInput") return { ok: true };
      if (method === "modes.settleTurn") return settle;
      if (method === "modes.control" || method === "modes.resolve" || method === "modes.update") return settle;
      if (method === "modes.settleReturn") {
        if (params.mode === undefined) return { pending: pendingReturn, applied: null };
        return { pending: null, applied: params.modeSnapshot ? params.mode : "agent" };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const catalog = {
    async assertEnabled() {},
    async definition(id) {
      if (catalogModes && !catalogModes.includes(id)) return undefined;
      if (id === "feature") return { ...staged, returnTo: featureReturnTo };
      if (id === "goal") return { ...staged, id: "goal", source: "builtin" };
      if (id === "review") return reviewDefinition ?? { ...staged, id: "review", stages: [] };
      return undefined;
    },
  };
  const coordinator = createModeRunCoordinator({
    getHost: () => host,
    catalog,
    hasPendingBackgroundWork,
    startContinuation: async (sessionId, origin, content) => {
      continuations.push({ sessionId, origin, content });
    },
    abortTurn: async (sessionId) => {
      aborts.push(sessionId);
    },
    notifyTurn: async (sessionId, turnId, notice) => {
      notices.push({ sessionId, turnId, ...notice });
    },
    logger: { app() {} },
    isQuitting: () => false,
  });
  return { coordinator, calls, continuations, aborts, notices };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("simple custom modes resolve their definition for prompt dispatch", async () => {
  const { coordinator } = fixture();
  assert.equal((await coordinator.definitionForPrompt("review")).id, "review");
  assert.equal((await coordinator.definitionForPrompt("review")).permission, "agent");
  await assert.rejects(coordinator.definitionForPrompt("missing"), { errorCode: "MODE_NOT_FOUND" });
});

test("Agent and Plan dispatch use builtin runtime instructions unless the user overrides them", async () => {
  const shipped = createModeRunCoordinator({
    catalog: { definition: async (id) => ({ ...staged, id, stages: [], source: "builtin" }) },
  });
  assert.equal(await shipped.definitionForPrompt("agent"), undefined);
  assert.equal(await shipped.definitionForPrompt("plan"), undefined);

  const override = { ...staged, id: "plan", stages: [], permission: "contract", prompt: "Plan my way.", source: "user" };
  const customized = createModeRunCoordinator({
    catalog: { definition: async (id) => (id === "plan" ? override : undefined) },
  });
  assert.equal(await customized.definitionForPrompt("plan"), override);
  assert.equal(await customized.definitionForPrompt("agent"), undefined);
});

test("a user turn in a simple mode claims nothing", async () => {
  const { coordinator, calls } = fixture();
  const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "review", content: "x", origin: "user" });
  assert.equal(prepared.definition.id, "review");
  assert.equal(prepared.modeTurn, undefined);
  assert.deepEqual(calls.map(call => call.method), ["modes.get"]);
});

test("the first user turn of a staged mode starts a run and carries the snapshot", async () => {
  const { coordinator, calls } = fixture();
  const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "build it", origin: "user" });
  assert.deepEqual(calls.map((call) => call.method), ["modes.get", "modes.start"]);
  assert.deepEqual(calls[1].params, { sessionId: "s1", input: "build it", turnId: "t1" });
  assert.equal(prepared.definition.id, "feature");
  assert.deepEqual(prepared.modeTurn, {
    runId: "run1",
    stageId: "build",
    origin: "user",
    enteredStage: true,
    input: "build it",
    artifactPaths: {},
  });
  assert.equal(coordinator.claimedTurns().get("t1").runId, "run1");
});

test("an open run is claimed with its revision, and a host turn without a run fails closed", async () => {
  const { coordinator, calls } = fixture({ open: run() });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "feature", content: "more", origin: "host" });
  assert.deepEqual(calls[1], {
    method: "modes.claimTurn",
    params: { sessionId: "s1", runId: "run1", expectedRevision: 3, turnId: "t2", origin: "host" },
  });
  const empty = fixture();
  await assert.rejects(
    empty.coordinator.prepareTurn({ sessionId: "s1", turnId: "t3", sessionMode: "feature", content: "x", origin: "host" }),
    { errorCode: "MODE_RUN_NOT_FOUND" },
  );
});

test("an open run keeps its snapshot when its catalog definition is removed or made simple", async () => {
  for (const catalogModes of [[], ["review"]]) {
    const snapshot = { ...staged, id: "review" };
    const { coordinator, calls } = fixture({
      open: run({ modeId: "review" }), catalogModes,
      claim: { claimed: true, run: run({ modeId: "review" }), enteredStage: false, definition: snapshot },
    });
    const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "review", content: "more", origin: "host" });
    assert.deepEqual(prepared.definition, snapshot);
    assert.equal(prepared.modeTurn.runId, "run1");
    assert.deepEqual(calls.map(call => call.method), ["modes.get", "modes.claimTurn"]);
  }
});

test("a saved ptc session uses its original policy and claims any existing stage before a user turn", async () => {
  const input = { sessionId: "s1", turnId: "t2", sessionMode: "ptc", content: "more", origin: "user" };
  const snapshot = { ...staged, id: "ptc" };
  const open = run({ modeId: "ptc" });
  const claim = { claimed: true, run: open, enteredStage: false, definition: snapshot };
  const resumed = fixture({ open, claim, ptcSnapshot: snapshot });
  const prepared = await resumed.coordinator.prepareTurn(input);
  assert.equal(prepared?.modeTurn?.runId, open.id);
  assert.deepEqual(prepared.definition, { ...snapshot, legacyPtc: true });
  const simple = { ...snapshot, permission: "contract", stages: [] };
  const saved = fixture({ ptcSnapshot: simple });
  assert.deepEqual(await saved.coordinator.prepareTurn(input), { definition: { ...simple, legacyPtc: true } });
  const starting = fixture({ ptcSnapshot: snapshot, claim });
  assert.equal((await starting.coordinator.prepareTurn(input)).definition.legacyPtc, true);
  assert.equal(starting.calls[1].method, "modes.start");
  const invalid = fixture({ ptcSnapshot: { ...simple, id: "agent" } });
  await assert.rejects(invalid.coordinator.prepareTurn(input), { errorCode: "MODE_SNAPSHOT_INVALID" });
  const fresh = fixture();
  assert.equal(await fresh.coordinator.prepareTurn(input), undefined);
  assert.equal(fresh.coordinator.claimedTurns().size, 0);
  const refused = fixture({ open, ptcSnapshot: snapshot, claim: { claimed: false, run: open } });
  await assert.rejects(refused.coordinator.prepareTurn(input), { errorCode: "MODE_CLAIM_REJECTED" });
});

test("a rejected claim runs a user turn plainly but refuses a continuation", async () => {
  const rejected = { claimed: false, run: null, enteredStage: false };
  const { coordinator } = fixture({ open: run({ activeTurnId: "other" }), claim: rejected });
  assert.equal(
    await coordinator.prepareTurn({ sessionId: "s1", turnId: "t4", sessionMode: "feature", content: "x", origin: "user" }),
    undefined,
  );
  await assert.rejects(
    coordinator.prepareTurn({ sessionId: "s1", turnId: "t5", sessionMode: "feature", content: "x", origin: "host" }),
    { errorCode: "MODE_CLAIM_REJECTED" },
  );
});

test("an accepted claim without its snapshot is abandoned instead of using an edited catalog", async () => {
  const { coordinator, calls } = fixture({
    open: run(), claim: { claimed: true, run: run(), enteredStage: false },
  });
  await assert.rejects(
    coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "feature", content: "more", origin: "user" }),
    { errorCode: "MODE_NOT_FOUND" },
  );
  assert.equal(coordinator.claimedTurns().size, 0);
  assert.equal(calls.at(-1).method, "modes.settleTurn");
  assert.equal(calls.at(-1).params.outcome, "aborted");
});

test("settling a claimed turn reports tokens and starts the Host continuation", async () => {
  const { coordinator, calls, continuations } = fixture({ settle: { run: run(), continue: true } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.settleTurn("s1", "t1", {
    reason: "completed",
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 },
  });
  const settle = calls.find((call) => call.method === "modes.settleTurn");
  assert.deepEqual(settle.params, { sessionId: "s1", runId: "run1", turnId: "t1", tokens: 125, outcome: "completed" });
  await tick();
  assert.deepEqual(continuations, [{ sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT }]);
  // A second settlement of the same turn is a no-op.
  await coordinator.settleTurn("s1", "t1", { reason: "completed" });
  assert.equal(calls.filter((call) => call.method === "modes.settleTurn").length, 1);
});

for (const replaced of [false, true]) test(`background drain resumes only the deferred workflow (replaced: ${replaced})`, async () => {
  let running = true;
  const settled = run({ composition: {} });
  const open = { ...settled };
  const { coordinator, continuations } = fixture({ open, settle: { run: settled, continue: true },
    hasPendingBackgroundWork: async () => running });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.settleTurn("s1", "t1", { reason: "completed" });
  await tick();
  assert.equal(continuations.length, 0);
  running = false;
  if (replaced) open.id = "other";
  await coordinator.resumeIfDeferred("s1");
  await coordinator.resumeIfDeferred("s1");
  await tick();
  assert.equal(continuations.length, replaced ? 0 : 1);
});

test("an unclaimed turn settles nothing", async () => {
  const { coordinator, calls } = fixture({ settle: { run: null, continue: true } });
  await coordinator.settleTurn("s1", "unknown", { reason: "completed" });
  assert.equal(calls.some(call => call.method === "modes.settleTurn"), false);
});

test("a goal run the Host resumed is continued from the host", async () => {
  const { coordinator, calls, continuations } = fixture({ open: run({ modeId: "goal" }) });
  coordinator.continueResumedGoal("s1");
  await tick();
  assert.deepEqual(continuations, [{ sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT }]);
  assert.deepEqual(calls.map(c => c.method), ["modes.get"], "read the resumed owner without replaying resume");
});

test("stop aborts the claimed turn; approval continues with the approval origin", async () => {
  const { coordinator, aborts, continuations } = fixture({ settle: { run: run(), continue: true } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "stop" });
  assert.deepEqual(aborts, ["s1"]);
  await coordinator.resolve({ sessionId: "s1", runId: "run1", expectedRevision: 4, action: "approve" });
  await tick();
  assert.ok(continuations.every((entry) => entry.origin === "approval"));
});

test("pause closes out the claimed turn once, without aborting it", async () => {
  const { coordinator, aborts, notices } = fixture({ settle: { run: run({ state: "paused", revision: 4 }), continue: false } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "pause" });
  assert.deepEqual(aborts, []);
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "closeout" }]);
  // An unchanged (already paused) run sends no second notice.
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 4, action: "pause" });
  assert.equal(notices.length, 1);
});

test("pause without a claimed turn sends no notice", async () => {
  const { coordinator, notices } = fixture({ settle: { run: run({ state: "paused", revision: 4 }), continue: false } });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "pause" });
  assert.deepEqual(notices, []);
});

test("remove releases the claimed turn to the return mode instead of aborting it", async () => {
  const { coordinator, aborts, notices, continuations } = fixture({
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(aborts, []);
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "agent" }]);
  await tick();
  assert.deepEqual(continuations, []);
});

test("an edit is forwarded to the Host as is and starts no turn", async () => {
  const { coordinator, calls, continuations } = fixture({ settle: { run: run({ input: "new", revision: 4 }), continue: false } });
  const request = { sessionId: "s1", runId: "run1", expectedRevision: 3, input: "new", budget: { maxTurns: 5, maxTokens: null } };
  const result = await coordinator.update(request);
  assert.deepEqual(calls, [{ method: "modes.update", params: request }]);
  assert.equal(result.run.input, "new");
  await tick();
  assert.deepEqual(continuations, []);
});

test("continuation authority survives only on the registered object", () => {
  const request = modeContinuationRequest({ sessionId: "s1", content: "x" }, "host");
  assert.equal(modeContinuationOrigin(request), "host");
  assert.equal(modeContinuationOrigin(structuredClone(request)), undefined);
  assert.equal(modeContinuationOrigin(JSON.parse(JSON.stringify(request))), undefined);
});

test("a saved Agent prompt override reaches sidecar validation and restore removes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-agent-prompt-override-"));
  try {
    const catalog = createModeCatalogService({ dir });
    const original = await catalog.read("agent");
    const promptLine = "Please keep answers concise.";
    const edited = `${original.source}\n${promptLine}\n`;
    assert.equal((await catalog.validate("agent", edited)).ok, true);
    await catalog.write("agent", edited);

    const coordinator = createModeRunCoordinator({
      catalog, getHost: () => null, startContinuation: async () => {}, abortTurn: async () => {},
      notifyTurn: async () => {}, logger: { app() {} }, isQuitting: () => false,
    });
    const selected = await coordinator.definitionForPrompt("agent");
    assert.equal(selected.source, "user");
    assert.ok(selected.prompt.includes(promptLine));
    const sidecarDefinition = toSidecarModeDefinition(selected);
    const launch = parseModeLaunchParams({ mode: "agent", modeDefinition: sidecarDefinition });
    assert.equal(launch.modeDefinition.prompt, selected.prompt);

    await catalog.remove("agent");
    assert.equal(await coordinator.definitionForPrompt("agent"), undefined);
    assert.equal(parseModeLaunchParams({ mode: "agent" }).modeDefinition, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PTC never edits or resets a pre-upgrade mode, including a bundle shadowing mode.md", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ptc-mode-upgrade-"));
  try {
    const catalog = createModeCatalogService({ dir });
    const shipped = await catalog.read("ptc");
    const folder = join(dir, "ptc");
    await mkdir(folder);
    const legacy = "---\nname: ptc\npermission: agent\n---\nLegacy instructions.";
    const manifest = "name: ptc\npromptFile: prompt.md\n";
    const bundle = { source: `builtinOverride: ptc\n${manifest}`, prompt: "New instructions.", agents: {} };
    await writeFile(join(folder, "mode.md"), legacy);
    for (const file of ["mode.md", "mode.yaml"]) {
      if (file === "mode.yaml") {
        await writeFile(join(folder, file), manifest);
        await writeFile(join(folder, "prompt.md"), "Old instructions.");
      }
      const state = await catalog.refresh();
      assert.equal(state.modes.find(mode => mode.reserved)?.filePath, join(folder, file));
      assert.equal((await catalog.definition("ptc")).source, "builtin");
      await assert.rejects(catalog.read("ptc"), /rename/i);
      await assert.rejects(catalog.write("ptc", shipped.source), /rename/i);
      await assert.rejects(catalog.writeBundle("ptc", bundle), /rename/i);
      await assert.rejects(catalog.remove("ptc"), /rename/i);
      assert.equal(await readFile(join(folder, "mode.md"), "utf8"), legacy);
    }
    assert.equal(await readFile(join(folder, "mode.yaml"), "utf8"), manifest);
    assert.equal(await readFile(join(folder, "prompt.md"), "utf8"), "Old instructions.");
    await rm(folder, { recursive: true });
    await catalog.write("ptc", `${shipped.source}\nAdded instructions.`);
    assert.match((await catalog.definition("ptc")).prompt, /Added instructions/);
    await catalog.remove("ptc");
    await assert.rejects(catalog.writeBundle("ptc", { ...bundle, source: manifest }), /builtinOverride/);
    await catalog.writeBundle("ptc", bundle);
    assert.equal((await catalog.definition("ptc")).prompt, bundle.prompt);
    await catalog.remove("ptc");
    assert.deepEqual(await catalog.read("ptc"), shipped);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the catalog reads, validates, writes and deletes user modes in its own directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const changes = [];
    const catalog = createModeCatalogService({ dir, onChanged: (next) => changes.push(next) });
    const initial = await catalog.catalog();
    assert.deepEqual(initial.modes.slice(0, 4).map((mode) => mode.id), ["agent", "ptc", "plan", "goal"]);
    assert.equal(initial.directory, dir);

    const source = "---\nname: review\nlabel: Review\npermission: contract\n---\nReview only.\n";
    assert.equal((await catalog.validate("review", source)).ok, true);
    const invalid = await catalog.validate("review", "---\nname: review\ntools: [Read]\n---\n");
    assert.equal(invalid.ok, false);
    // A builtin's folder only accepts that builtin, in its own shape.
    await assert.rejects(catalog.write("plan", source), { errorCode: "MODE_DEFINITION_INVALID" });
    await assert.rejects(catalog.write("review", "---\nname: review\npermission: auto\n---\n"), { errorCode: "MODE_DEFINITION_INVALID" });

    const written = await catalog.write("review", source);
    assert.ok(written.modes.some((mode) => mode.id === "review" && mode.available));
    assert.equal(await readFile(join(dir, "review", "mode.md"), "utf8"), source);
    assert.equal((await catalog.read("review")).source, source);
    assert.equal((await catalog.read("plan")).builtin, true);
    assert.equal((await catalog.snapshotFor("review")).permission, "contract");
    assert.equal(await catalog.snapshotFor("plan"), undefined);
    await assert.rejects(catalog.snapshotFor("missing"), { errorCode: "MODE_NOT_FOUND" });

    // Editing a builtin writes its override; deleting it restores the shipped one.
    const shippedGoal = (await catalog.read("goal")).source;
    const goal = shippedGoal.replace("maxTurns: 20", "maxTurns: 50");
    assert.equal((await catalog.validate("goal", goal)).ok, true);
    const customized = await catalog.write("goal", goal);
    assert.equal(await readFile(join(dir, "goal", "mode.md"), "utf8"), goal);
    assert.ok(customized.modes.some((mode) => mode.id === "goal" && mode.source === "builtin" && mode.customized));
    assert.deepEqual(await catalog.read("goal"), { id: "goal", source: goal, filePath: join(dir, "goal", "mode.md"), builtin: true });
    assert.equal((await catalog.snapshotFor("goal")).budget.maxTurns, 50);
    await catalog.remove("goal");
    assert.deepEqual(await catalog.read("goal"), { id: "goal", source: shippedGoal, builtin: true });
    assert.equal((await catalog.definition("goal")).source, "builtin");
    await assert.rejects(catalog.remove("goal"), { errorCode: "MODE_NOT_FOUND" });

    // A broken override is reported and the shipped builtin keeps running.
    await mkdir(join(dir, "goal"), { recursive: true });
    await writeFile(join(dir, "goal", "mode.md"), "---\nname: goal\n---\nmine\n");
    const refreshed = await catalog.refresh();
    assert.ok(refreshed.modes.some((mode) => mode.id === "goal" && mode.customized && mode.available));
    assert.ok(refreshed.diagnostics.some((item) => item.modeId === "goal" && item.errors.length > 0));
    assert.equal((await catalog.definition("goal")).source, "builtin");

    // Outside its own folder a builtin id is still reserved.
    await mkdir(join(dir, "shadow"), { recursive: true });
    await writeFile(join(dir, "shadow", "mode.md"), "---\nname: plan\n---\nmine\n");
    assert.ok((await catalog.refresh()).modes.some((mode) => mode.id === "plan" && mode.reserved));
    assert.equal(await catalog.snapshotFor("plan"), undefined);

    const removed = await catalog.remove("review");
    assert.ok(!removed.modes.some((mode) => mode.id === "review"));
    assert.ok(changes.length >= 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a closed run hands the session its existing return mode with a snapshot (#2204)", async () => {
  const { coordinator, calls } = fixture({ pendingReturn: "review" });
  assert.equal(await coordinator.settleReturn("s1", run({ state: "finished" })), true);
  const settles = calls.filter((call) => call.method === "modes.settleReturn");
  assert.equal(settles.length, 2);
  assert.equal(settles[1].params.mode, "review");
  assert.equal(settles[1].params.modeSnapshot.id, "review");
});

test("a deleted return mode is settled without a snapshot, so the Host falls back to agent (#2204)", async () => {
  const { coordinator, calls } = fixture({ pendingReturn: "review", catalogModes: ["feature"] });
  assert.equal(await coordinator.settleReturn("s1", run({ state: "stopped" })), true);
  const last = calls.filter((call) => call.method === "modes.settleReturn").at(-1);
  assert.deepEqual(last.params, { sessionId: "s1", runId: "run1", mode: "review" });
});

test("an open run or a settled session asks the Host nothing more (#2204)", async () => {
  const open = fixture({ pendingReturn: "review" });
  assert.equal(await open.coordinator.settleReturn("s1", run({ state: "paused" })), false);
  assert.deepEqual(open.calls, []);
  const settled = fixture();
  assert.equal(await settled.coordinator.settleReturn("s1", run({ state: "finished" })), false);
  assert.equal(settled.calls.length, 1);
});

test("remove uses the claimed return target even when the source file now points at builtin PTC", async () => {
  const { coordinator, notices } = fixture({
    open: run(), featureReturnTo: "ptc",
    claim: { claimed: true, run: run({ activeTurnId: "t1" }), definition: { ...staged, returnTo: "plan" } },
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "plan" }]);
});

test("remove releases the turn to agent when the return mode was deleted (#2204)", async () => {
  const { coordinator, notices } = fixture({
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
    catalogModes: ["feature"],
    featureReturnTo: "review",
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "agent" }]);
});

test("remove releases the active turn to a YAML return mode without discarding the Host snapshot", async () => {
  const bundle = { subagents: [], includeGlobalSubagents: false, disabledSkills: [] };
  const expected = { ...staged, id: "review", permission: "contract", prompt: "Review only.", stages: [] };
  const reviewDefinition = { ...expected, bundle };
  const stopped = run({ state: "stopped", revision: 4, finishedAt: "t" });
  const { coordinator, calls, notices } = fixture({
    settle: { run: stopped, continue: false }, featureReturnTo: "review", pendingReturn: "review", reviewDefinition,
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(parseModeTurnNotice(notices[0]), {
    turnId: "t1", runId: "run1", action: "release", mode: "review", modeDefinition: expected,
  });
  assert.equal(await coordinator.settleReturn("s1", stopped), true);
  assert.deepEqual(calls.at(-1).params.modeSnapshot, reviewDefinition);
});

test("a user mode whose name differs from its directory is read, saved and deleted in place (#2202)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const source = "---\nname: review\nlabel: Review\npermission: contract\n---\nReview only.\n";
    await mkdir(join(dir, "my-review", "templates"), { recursive: true });
    await writeFile(join(dir, "my-review", "mode.md"), source);
    await writeFile(join(dir, "my-review", "templates", "notes.md"), "notes\n");
    const catalog = createModeCatalogService({ dir });

    const read = await catalog.read("review");
    assert.equal(read.source, source);
    assert.equal(read.filePath, join(dir, "my-review", "mode.md"));

    const edited = source.replace("Review only.", "Review twice.");
    assert.equal((await catalog.validate("review", edited)).ok, true);
    const written = await catalog.write("review", edited);
    assert.equal(await readFile(join(dir, "my-review", "mode.md"), "utf8"), edited);
    assert.equal(await readdir(dir).then((names) => names.join(",")), "my-review");
    assert.deepEqual(
      written.modes.filter((mode) => mode.id === "review").map((mode) => mode.available),
      [true],
    );

    const removed = await catalog.remove("review");
    assert.ok(!removed.modes.some((mode) => mode.id === "review"));
    assert.deepEqual(await readdir(join(dir, "my-review")), ["templates"]);
    assert.equal(await readFile(join(dir, "my-review", "templates", "notes.md"), "utf8"), "notes\n");
    await assert.rejects(catalog.remove("review"), { errorCode: "MODE_NOT_FOUND" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a new mode id never overwrites another mode that lives in that directory (#2202)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const other = "---\nname: other\npermission: contract\n---\nOther.\n";
    await mkdir(join(dir, "review"), { recursive: true });
    await writeFile(join(dir, "review", "mode.md"), other);
    const catalog = createModeCatalogService({ dir });

    const source = "---\nname: review\npermission: contract\n---\nReview.\n";
    assert.equal((await catalog.validate("review", source)).ok, false);
    await assert.rejects(catalog.write("review", source), { errorCode: "MODE_DEFINITION_INVALID" });
    assert.equal(await readFile(join(dir, "review", "mode.md"), "utf8"), other);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the catalog channel rescans the directory and announces the change (#2203)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-modes-"));
  try {
    const changes = [];
    const catalog = createModeCatalogService({ dir, onChanged: (next) => changes.push(next) });
    const handlers = new Map();
    registerModesIpc({ registrar: { handle: (channel, fn) => handlers.set(channel, fn) }, catalog, runs: {} });
    const readCatalog = () => handlers.get(IPC.invoke.modesCatalog)();
    const write = async (name, label) => {
      await mkdir(join(dir, name), { recursive: true });
      await writeFile(join(dir, name, "mode.md"), `---\nname: ${name}\nlabel: ${label}\npermission: contract\n---\nx\n`);
    };
    await write("review", "First");
    assert.equal((await readCatalog()).modes.find((mode) => mode.id === "review")?.label, "First");

    await write("review", "Second");
    await write("debug", "Debug");
    const rescanned = await readCatalog();
    assert.equal(rescanned.modes.find((mode) => mode.id === "review")?.label, "Second");
    assert.ok(rescanned.modes.some((mode) => mode.id === "debug"));
    assert.equal((await catalog.definition("debug"))?.label, "Debug");
    assert.equal(changes.at(-1), rescanned);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Host Goal continuation claims its snapshot after the input mode returns to Agent", async () => {
  const goal = run({ modeId: "goal" });
  const f = fixture({ open: goal, claim: { claimed: true, run: goal, enteredStage: false, definition: { ...staged, id: "goal" }, goalAcceptance: "Tests pass", goalAcceptanceRevision: 2 } });
  const prepared = await f.coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "agent", content: "continue", origin: "host" });
  assert.equal(prepared.definition.id, "goal");
  assert.equal(prepared.modeTurn.goalAcceptance, "Tests pass");
  assert.equal(prepared.modeTurn.goalAcceptanceRevision, 2);
  assert.equal(prepared.modeTurn.runId, "run1");
  assert.ok(f.calls.some(call => call.method === "modes.claimTurn"));
  assert.equal(f.calls.at(-1).method, "modes.claimTurn");
  assert.equal(f.calls.some(call => call.method === "goals.get"), false);
});

test("an explicit second Goal starts a new run instead of claiming the previous one", async () => {
  const f = fixture({ open: run({ modeId: "goal" }) });
  await f.coordinator.prepareTurn({ sessionId: "s1", turnId: "new", sessionMode: "agent", content: "second goal", origin: "user", startGoal: true });
  assert.ok(f.calls.some(call => call.method === "modes.control" && call.params.action === "stop"));
  assert.ok(f.calls.some(call => call.method === "modes.startGoal" && call.params.input === "second goal"));
  assert.equal(f.calls.some(call => call.method === "modes.claimTurn"), false);
});

test("ordinary queued input cannot acquire Goal identity from a later input selection", async () => {
  const f = fixture({ open: run({ modeId: "goal" }) });
  assert.equal(await f.coordinator.prepareTurn({ sessionId: "s1", turnId: "plain", sessionMode: "goal", content: "ordinary", origin: "user", startGoal: false }), undefined);
  assert.equal(f.calls.length, 0);
});

test("Goal startup validates user intent without granting runtime origin", async () => {
  const { goalStartRequested } = await import("../electron/main/runtime/goal-start.ts");
  assert.equal(goalStartRequested({ content: "normal" }), false);
  assert.equal(goalStartRequested({ content: "objective", startGoal: true }), true);
  for (const input of [{ content: "x", startGoal: "true" }, { content: " ", startGoal: true }, { content: "中".repeat(40_000), startGoal: true }, { content: "x", startGoal: true, sessionMessageId: "delegated" }]) {
    assert.throws(() => goalStartRequested(input), { errorCode: "INVALID_ARGUMENT" });
  }
});

test("composed refused claims do not fall back and successful claims forward frozen inputs", async () => {
  const composition = { entry: "build", objective: true, ui: { icon: "terminal", overlays: [] } };
  const blocked = run({ composition, state: "waiting", workflowDecision: { kind: "start" } });
  const input = { sessionId: "s1", turnId: "next", sessionMode: "feature", content: "start anyway", origin: "user" };
  const denied = fixture({ open: blocked, claim: { claimed: false, run: blocked } });
  await assert.rejects(denied.coordinator.prepareTurn(input), { errorCode: "MODE_CLAIM_REJECTED" });
  assert.equal(denied.coordinator.claimedTurns().size, 0);
  const stageUsage = { roundsCompleted: 1, tokensUsed: 50, maxTurns: 4, maxTokens: null, arrival: "onPass" };
  const ready = run({ composition, roundsCompleted: 2, tokensUsed: 100, stageUsage });
  const workflowInputs = { objective: "frozen", approved: { plan: { artifactId: "plan", revision: 2, content: "immutable" } } };
  const issued = fixture({ open: ready, claim: { claimed: true, definition: { ...staged, version: 2, composition }, run: ready, enteredStage: true, workflowInputs } });
  const value = await issued.coordinator.prepareTurn({ ...input, origin: "approval" });
  assert.deepEqual(value.modeTurn.workflowInputs, workflowInputs);
  assert.deepEqual(value.modeTurn.workflowBudget, { roundsCompleted: 2, tokensUsed: 100, maxTurns: 20, maxTokens: null, stageUsage });
});

test("workflow IPC preserves approval revision, validates review identity and separates start", async () => {
  const handlers = new Map();
  const seen = [];
  registerModesIpc({
    registrar: { handle: (channel, fn) => handlers.set(channel, fn) }, catalog: {},
    runs: {
      resolve: async (request) => { seen.push(request); return { continue: request.action === "start" }; },
      reviewArtifact: async (request) => { seen.push(request); return { artifact: { artifactId: "plan", revision: request.artifactRevision, content: "exact" } }; },
    },
  });
  const identity = { sessionId: "s1", runId: "run1" };
  const decide = handlers.get(IPC.invoke.modesRunResolve);
  const review = handlers.get(IPC.invoke.modesRunReviewArtifact);
  assert.equal((await review({ ...identity, artifactRevision: 2 })).artifact.content, "exact");
  assert.equal((await decide({ ...identity, expectedRevision: 4, action: "approve", artifactRevision: 2 })).continue, false);
  assert.equal((await decide({ ...identity, expectedRevision: 5, action: "start" })).continue, true);
  assert.equal((await decide({ ...identity, expectedRevision: 5, action: "start", artifactRevision: 2 })).continue, true);
  await assert.rejects(decide({ ...identity, expectedRevision: 5, action: "start", artifactRevision: 0 }), { errorCode: "INVALID_ARGUMENT" });
  assert.deepEqual(seen.map((request) => request.artifactRevision), [2, 2, undefined, 2]);
  const rejection = { ...identity, expectedRevision: 4, action: "reject", artifactRevision: 2, feedback: "Narrow scope" };
  assert.equal((await decide(rejection)).continue, false);
  assert.deepEqual(seen.at(-1), rejection);
  for (const invalid of [
    { ...rejection, action: "approve" }, { ...rejection, artifactRevision: undefined },
    { ...rejection, feedback: 7 }, { ...rejection, feedback: "界".repeat(1366) },
  ]) await assert.rejects(decide(invalid), { errorCode: "INVALID_ARGUMENT" });
});

test("settlement forwards the visible handoff only for normal completion", async () => {
  const input = { sessionId: "s1", turnId: "next", sessionMode: "feature", content: "request", origin: "user" };
  for (const reason of ["completed", "aborted"]) {
    const { coordinator, calls } = fixture();
    await coordinator.prepareTurn(input);
    await coordinator.settleTurn("s1", "next", { reason, workflowHandoff: "visible reply" });
    const settle = calls.find((entry) => entry.method === "modes.settleTurn");
    assert.equal(settle.params.handoff, reason === "completed" ? "visible reply" : undefined);
  }
});

test("all workflow starters save as versioned bundles and reopen without rewriting the source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-starters-"));
  const catalog = createModeCatalogService({ dir });
  try {
    for (const starter of MODE_STARTERS) {
      const id = "starter-" + starter;
      const draft = workflowStarterDraft(starter, { id, label: "Label " + starter, description: "A starter", prompt: "Keep task boundaries." });
      const saved = await catalog.writeBundle(id, draft);
      const entry = saved.modes.find((mode) => mode.id === id);
      assert.equal(entry.available, true, JSON.stringify(saved.diagnostics));
      const definition = await catalog.definition(id);
      assert.equal(definition.version, 2);
      assert.equal(entry.icon, definition.composition.ui.icon);
      assert.equal((await catalog.readBundle(id)).source, draft.source);
    }
    await catalog.copy("starter-plan", "copy-plan");
    const original = await catalog.definition("starter-plan");
    const copied = await catalog.definition("copy-plan");
    assert.equal(copied.id, "copy-plan");
    assert.deepEqual(copied.stages, original.stages);
    assert.equal(await readFile(join(dir, "starter-plan", "mode.yaml"), "utf8"), (await catalog.readBundle("starter-plan")).source);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy compatibility preview is read-only, and versioned saves cannot replace either legacy format", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mode-compat-"));
  const catalog = createModeCatalogService({ dir });
  const stages = [
    "stages:", "  review:", "    loop: true", "    exit:",
    "      - run: echo check", "        onFail: {retries: 2, goto: review}", "      - ask: user",
  ].join("\n");
  try {
    const md = "---\nname: legacy-md\n" + stages + "\n---\nReview first.\n";
    const yaml = "name: previous-yaml\npromptFile: prompt.md\n" + stages + "\n";
    await catalog.write("legacy-md", md);
    await catalog.writeBundle("previous-yaml", { source: yaml, prompt: "Original prompt.\n", agents: {} });
    for (const [id, source, filename] of [["legacy-md", md, "mode.md"], ["previous-yaml", yaml, "mode.yaml"]]) {
      const preview = await catalog.validate(id, source);
      assert.equal(preview.ok, true, JSON.stringify(preview));
      assert.deepEqual(preview.legacyCompatibility, [
        { path: "stages.review.loop", issue: "loop" },
        { path: "stages.review.exit[0].run", issue: "run" },
        { path: "stages.review.exit[0].onFail", issue: "retry" },
        { path: "stages.review.exit[1].ask", issue: "ask" },
      ]);
      const replacement = workflowStarterDraft("agent", { id, label: id, description: "", prompt: "New work." });
      await assert.rejects(catalog.writeBundle(id, replacement), /separate mode/);
      assert.equal(await readFile(join(dir, id, filename), "utf8"), source);
      assert.equal((await catalog.definition(id)).version, 1);
    }
    assert.equal(await readFile(join(dir, "previous-yaml", "prompt.md"), "utf8"), "Original prompt.\n");
    const id = "independent-copy";
    const versioned = workflowStarterDraft("agent", { id, label: id, description: "", prompt: "New work." });
    await catalog.writeBundle(id, versioned);
    assert.equal((await catalog.definition(id)).version, 2);
    assert.equal((await catalog.validate(id, versioned.source)).legacyCompatibility, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a workflow without promptFile saves and copies its first private subagent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mode-no-prompt-"));
  const catalog = createModeCatalogService({ dir });
  try {
    const path = "agents/reader.agent.md";
    const agent = "---\nname: reader\ndescription: Review files.\ntools: [Read]\n---\nRead the request.\n";
    const source = "version: 1\nid: promptless\nui: {icon: search}\nentry: review\n"
      + "subagents: [agents/reader.agent.md]\nstages:\n  review:\n    permission: inspect\n    prompt: Review the evidence.\n";
    await catalog.writeBundle("promptless", { source, prompt: "", agents: { [path]: agent } });
    await catalog.copy("promptless", "promptless-copy");
    assert.deepEqual((await catalog.readBundle("promptless-copy")).agents, { [path]: agent });
    const original = (await catalog.definition("promptless")).bundle;
    const copied = (await catalog.definition("promptless-copy")).bundle;
    assert.deepEqual(copied, { ...original, subagents: original.subagents.map((entry) => ({
      ...entry, filePath: join(dir, "promptless-copy", path),
    })) });
    assert.equal(await readFile(join(dir, "promptless", "mode.yaml"), "utf8"), source);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Plan input beside a parked Goal must start a new composed claim, never an ordinary turn", async () => {
  const plan = { ...staged, id: "plan", source: "builtin", composition: {}, budget: { maxTurns: 2, maxTokens: null } };
  const goal = run({ id: "goal-id", modeId: "goal", state: "paused", roundsCompleted: 7, maxTurns: 12 });
  let open = goal;
  let claimed = true;
  const coordinator = createModeRunCoordinator({ catalog: { definition: async () => plan, assertEnabled: async () => {} },
    getHost: () => ({ call: async (method, params) => {
      if (method === "modes.get") return { run: open };
      assert.equal(method, "modes.start");
      assert.equal(params.input, "draft");
      assert.equal(params.modeSnapshot, plan);
      return { claimed, run: run({ id: "plan-id", modeId: "plan", roundsCompleted: 0, maxTurns: 2 }), workflowInputs: {} };
    } }) });
  const input = { sessionId: "s1", turnId: "new", sessionMode: "plan", content: "draft", origin: "user" };
  const prepared = await coordinator.prepareTurn(input);
  assert.equal(prepared.modeTurn.runId, "plan-id");
  assert.deepEqual(prepared.modeTurn.workflowBudget, { roundsCompleted: 0, maxTurns: 2, tokensUsed: 0, maxTokens: null });
  claimed = false;
  await assert.rejects(coordinator.prepareTurn(input), { errorCode: "MODE_CLAIM_REJECTED" });
  open = { ...goal, activeTurnId: "old" };
  await assert.rejects(coordinator.prepareTurn(input), { errorCode: "MODE_RUN_ACTIVE" });
});

test("resuming the parked Goal waits beyond abort acknowledgement for the displaced Plan's settlement", async () => {
  const settled = Promise.withResolvers();
  const calls = [];
  const goal = run({ id: "kept-goal", modeId: "goal", roundsCompleted: 7 });
  const host = { call: async (method, request) => {
    if (method === "modes.get") return { run: goal };
    assert.equal(method, "modes.control");
    assert.equal(request.runId, goal.id);
    return { run: goal, continue: true, interruptTurnId: "durable-plan" };
  } };
  const coordinator = createModeRunCoordinator({ getHost: () => host, isQuitting: () => false,
  abortTurn: async (...args) => calls.push(["abort", ...args]),
  waitForTurnSettlement: async (id, turn) => { calls.push(["settle", id, turn]); await settled.promise; },
  startContinuation: async (...args) => calls.push(["continue", ...args]) });
  const resuming = coordinator.control({ sessionId: "s1", runId: goal.id, expectedRevision: 9, action: "resume" });
  await tick();
  assert.deepEqual(calls, [["abort", "s1", "durable-plan"], ["settle", "s1", "durable-plan"]]);
  settled.resolve();
  assert.equal((await resuming).run.roundsCompleted, 7);
  await tick();
  assert.deepEqual(calls.slice(2), [["continue", "s1", "approval", MODE_CONTINUATION_CONTENT]]);
});

for (const modeId of ["plan", "aaa"]) test(`a decided ${modeId} offers queued dialogue before claiming the exact destination`, async () => {
  for (const branch of ["approve", "reject", "start"]) {
    const stageId = branch === "reject" ? "draft" : "implement";
    const resolved = run({ modeId, stageId, composition: {}, revision: 4 });
    const decision = branch === "start" ? "start" : "approval";
    let current = run({ modeId, stageId: "draft", composition: {}, state: "waiting", workflowDecision: { kind: decision } });
    let scheduled = Promise.withResolvers();
    const calls = [];
    const coordinator = createModeRunCoordinator({
      getHost: () => ({ async call(method, params) {
        calls.push([method, params]);
        if (method === "modes.get") return { run: current, hasStageTransition: true };
        if (method === "modes.resolve") return { run: current = resolved, continue: true, stageTransition: true };
        assert.fail(`unexpected ${method}`);
      } }),
      startContinuation: async (...args) => scheduled.resolve(args),
      isQuitting: () => false,
    });
    assert.equal(await coordinator.queuedTurnDisposition("s1", true), "hold");
    await coordinator.resolve({ sessionId: "s1", runId: current.id, expectedRevision: 3, action: branch, artifactRevision: 1 });
    assert.deepEqual(await scheduled.promise, ["s1", "approval", MODE_CONTINUATION_CONTENT, true]);
    assert.equal(await coordinator.queuedTurnDisposition("s1", false), "hold");
    assert.equal(await coordinator.queuedTurnDisposition("s1", true), "interlude");
    await coordinator.registerPlanInterlude("s1", "queued-dialogue");
    assert.equal(await coordinator.queuedTurnDisposition("s1", true), "interlude");
    current = { ...current, revision: current.revision + 1, maxTurns: 50 };
    assert.equal(await coordinator.queuedTurnDisposition("s1", true), "interlude", "a budget edit must not lose the stage boundary");
    scheduled = Promise.withResolvers();
    await coordinator.settleTurn("s1", "queued-dialogue", { reason: "completed", usage: { inputTokens: 20, outputTokens: 10 } });
    assert.deepEqual(await scheduled.promise, ["s1", "approval", MODE_CONTINUATION_CONTENT, true]);
    assert.equal(calls.filter(([method]) => method === "modes.resolve").length, 1);
    assert.deepEqual([current.id, current.stageId, current.roundsCompleted, current.tokensUsed], ["run1", stageId, 0, 0]);
    current = { ...current, revision: 5, state: "paused" };
    await assert.rejects(coordinator.registerPlanInterlude("s1", "stale-dialogue"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
  }
});

test("a terminal approval holds the queue without a stage destination", async () => {
  const current = run({ modeId: "single", composition: {}, state: "waiting", workflowDecision: { kind: "approval" } });
  const coordinator = createModeRunCoordinator({
    getHost: () => ({ call: async () => ({ run: current }) }),
  });
  assert.equal(await coordinator.queuedTurnDisposition("s1", true), "hold");
});

test("an authorized stage holds the queue before Main receives the decision result", async () => {
  const ready = run({ modeId: "aaa", stageId: "implement", composition: {} });
  const decisionReply = Promise.withResolvers();
  const coordinator = createModeRunCoordinator({
    getHost: () => ({ call: async (method) => method === "modes.resolve" ? decisionReply.promise : { run: ready, hasStageTransition: true } }),
    startContinuation: async () => {}, isQuitting: () => false,
  });
  const resolving = coordinator.resolve({ sessionId: "s1", runId: ready.id, expectedRevision: 2, action: "approve", artifactRevision: 1 });
  const disposition = await coordinator.queuedTurnDisposition("s1", true);
  decisionReply.resolve({ run: ready, continue: true, stageTransition: true });
  await resolving;
  assert.equal(disposition, "hold");
  assert.equal(await coordinator.queuedTurnDisposition("s1", true), "interlude");
});

test("a terminal decision releases the held queue without starting a stage", async () => {
  const finished = run({ modeId: "aaa", composition: {}, state: "finished" });
  const woke = [];
  const coordinator = createModeRunCoordinator({
    getHost: () => ({ call: async () => ({ run: finished, continue: false }) }),
    wakeQueue: (sessionId) => woke.push(sessionId),
    startContinuation: async () => assert.fail("terminal decision must not launch a stage"),
    isQuitting: () => false,
  });
  await coordinator.resolve({ sessionId: "s1", runId: finished.id, expectedRevision: 3, action: "approve", artifactRevision: 1 });
  assert.deepEqual(woke, ["s1"]);
});

test("background completion cannot claim a paused or unrelated workflow", async () => {
  for (const state of ["paused", "running", "waiting"]) {
    const current = run({ modeId: "agent", state, composition: {}, input: "Task B" });
    const calls = [];
    const coordinator = createModeRunCoordinator({
      catalog: { assertEnabled: async () => {}, definition: async () => ({ ...staged, id: "agent", source: "builtin", composition: {} }) },
      getHost: () => ({ call: async method => {
        calls.push(method);
        return method === "modes.get" ? { run: current } : { claimed: false };
      } }),
    });
    await assert.rejects(coordinator.prepareTurn({ sessionId: "s1", turnId: "result-A", sessionMode: "agent",
      origin: "user", content: "Background result", background: true }), { errorCode: "AGENT_BUSY" });
    assert.deepEqual(calls, ["modes.get"]);
  }
});

for (const reason of ["aborted", "error"]) test(`a queued reply ending in ${reason} requires explicit Start, not automatic implementation`, async () => {
  let current = run({ modeId: "plan", stageId: "implement", composition: {} });
  const scheduled = Promise.withResolvers();
  const deferred = [];
  const coordinator = createModeRunCoordinator({
    getHost: () => ({ async call(method, params) {
      if (method === "modes.get") return { run: current };
      if (method === "modes.resolve") return { run: current, continue: true, stageTransition: true };
      if (method === "modes.deferInterlude") {
        deferred.push(params);
        current = { ...current, state: "waiting", workflowDecision: { kind: "start" } };
        return { run: current, continue: false };
      }
      assert.fail(method);
    } }),
    startContinuation: async () => scheduled.resolve(), isQuitting: () => false,
  });
  await coordinator.resolve({ sessionId: "s1", runId: current.id, action: "approve", expectedRevision: 2, artifactRevision: 1 });
  await scheduled.promise;
  await coordinator.registerPlanInterlude("s1", "reply");
  await coordinator.settleTurn("s1", "reply", { reason });
  assert.deepEqual(deferred, [{ sessionId: "s1", runId: current.id, expectedRevision: 3, stageId: "implement" }]);
  assert.equal(await coordinator.queuedTurnDisposition("s1", true), "hold");
});

for (const action of ["stop", "remove"]) test(`${action} releases a queue held by a now-closed approval`, async () => {
  const wakes = [];
  const coordinator = createModeRunCoordinator({
    getHost: () => ({ call: async () => ({ run: run({ state: "stopped", composition: {} }), continue: false }) }),
    isQuitting: () => false, wakeQueue: sessionId => wakes.push(sessionId),
  });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 2, action });
  assert.deepEqual(wakes, ["s1"]);
});
